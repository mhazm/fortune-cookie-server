import crypto from "crypto";
import mongoose from "mongoose";
import { connectDB } from "../config/db.js";
import {
  checkRateLimit,
  getCacheJson,
  setCacheJson,
  shouldFlushDeviceHeartbeat,
  getDriverLastPresence,
  setDriverLastPresence,
} from "../config/redis.js";
import { verifyClientRequestSignature } from "../utils/clientSecurity.js";

function parseSemVer(v) {
  const clean = String(v || "0.0.0").replace(/^v/i, "").trim();
  const parts = clean.split(".").map((n) => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

function isVersionOutdated(clientVer, minVer) {
  const [cMaj, cMin, cPat] = parseSemVer(clientVer);
  const [mMaj, mMin, mPat] = parseSemVer(minVer);
  if (cMaj < mMaj) return true;
  if (cMaj > mMaj) return false;
  if (cMin < mMin) return true;
  if (cMin > mMin) return false;
  return cPat < mPat;
}

function normalizeGameName(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  if (s === "eut2" || s === "ets2" || s === "1" || s.includes("euro truck")) {
    return "Euro Truck Simulator 2";
  }
  if (s === "amtrucks" || s === "ats" || s === "2" || s.includes("american truck")) {
    return "American Truck Simulator";
  }
  return null;
}

function sanitizeDeviceString(raw, maxLen = 64) {
  return String(raw || "")
    .replace(/[^\x20-\x7E]/g, "")
    .trim()
    .slice(0, maxLen);
}

/**
 * Middleware to authenticate requests from NismaraTracker plugin & Nismara Companion
 * using `Authorization: Bearer <trackerToken>` or `x-tracker-token` header,
 * enforced client HMAC-SHA256 request signing + replay nonce protection, device tracking/revocation, and rate limiting.
 */
export async function authTracker(req, res, next) {
  try {
    const cfIp = String(req.headers["cf-connecting-ip"] || "").trim();
    const clientIp = cfIp || req.ip || req.socket?.remoteAddress || "unknown";
    const rate = await checkRateLimit(`ip:${clientIp}`, 180, 60);
    if (!rate.allowed) {
      return res.status(429).json({
        success: false,
        errorCode: "RATE_LIMITED",
        error: "Too many requests. Please slow down.",
      });
    }

    const db = await connectDB();

    const minVersion = (process.env.MIN_TRACKER_VERSION || "1.0.4").trim();
    const clientVersion = (
      req.headers["x-tracker-version"] ||
      req.headers["x-plugin-version"] ||
      "1.0.0"
    ).trim();

    // Check mandatory minimum client version
    if (isVersionOutdated(clientVersion, minVersion)) {
      return res.status(426).json({
        success: false,
        errorCode: "OUTDATED_VERSION",
        clientVersion,
        minVersion,
        error: `Versi Nismara Tracker Anda (${clientVersion}) usang. Versi minimum adalah v${minVersion}. Silakan buka Nismara Companion untuk memperbarui ke versi terbaru.`,
      });
    }

    const authHeader = req.headers["authorization"] || "";
    let token = "";
    if (authHeader.toLowerCase().startsWith("bearer ")) {
      token = authHeader.slice(7).trim();
    } else if (req.headers["x-tracker-token"]) {
      token = String(req.headers["x-tracker-token"]).trim();
    } else if (req.body?.token || req.body?.driverToken) {
      token = String(req.body.token || req.body.driverToken).trim();
    }

    if (token.length < 16) {
      await checkRateLimit(`authfail:${clientIp}`, 25, 60);
      return res.status(401).json({
        success: false,
        error: "Invalid or missing Nismara Tracker token. Generate a token in Dashboard -> Settings.",
      });
    }

    // Enforce HMAC-SHA256 client integrity signature + single-use nonce (anti-curl / anti-Postman)
    const requireSignature = process.env.REQUIRE_CLIENT_SIGNATURE !== "false";
    let clientTag = sanitizeDeviceString(req.headers["x-nismara-client"], 64).toLowerCase();
    if (requireSignature) {
      const sigResult = await verifyClientRequestSignature(req, token);
      if (!sigResult.ok) {
        const failRate = await checkRateLimit(`authfail:${clientIp}`, 25, 60);
        if (!failRate.allowed) {
          return res.status(429).json({
            success: false,
            errorCode: "TOO_MANY_AUTH_FAILURES",
            error: "Too many unauthorized attempts. Temporarily blocked.",
          });
        }
        return res.status(sigResult.status).json({
          success: false,
          errorCode: sigResult.errorCode,
          error: sigResult.error,
        });
      }
      clientTag = sigResult.clientTag;
    }

    // Lookup authenticated user via short-lived Redis cache (15s TTL) to shield MongoDB Atlas
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex").slice(0, 32);
    const authCacheKey = `auth:user:${tokenHash}`;
    let user = await getCacheJson(authCacheKey);
    if (user && user._id) {
      try {
        user._id = new mongoose.Types.ObjectId(String(user._id));
      } catch {
        user = null;
      }
    }

    if (!user) {
      user = await db.collection("users").findOne({ trackerToken: token });
      if (user) {
        await setCacheJson(authCacheKey, user, 15);
      }
    }

    if (!user) {
      await checkRateLimit(`authfail:${clientIp}`, 25, 60);
      return res.status(401).json({
        success: false,
        error: "Invalid Nismara Tracker token. Verify your token in Dashboard -> Settings.",
      });
    }

    const deviceId = sanitizeDeviceString(req.headers["x-nismara-device-id"], 64).toLowerCase();
    const deviceName = sanitizeDeviceString(req.headers["x-nismara-device-name"], 64) || "Unknown PC";
    const deviceOs = sanitizeDeviceString(req.headers["x-nismara-device-os"], 32) || "Windows";
    const clientType = clientTag.startsWith("nismara-plugin/") ? "plugin" : "companion";

    // Detect live game connection from X-Nismara-Game, X-Game-Id, or plugin payload
    const headerGame = normalizeGameName(req.headers["x-nismara-game"]);
    const fallbackGame =
      clientType === "plugin"
        ? normalizeGameName(req.headers["x-game-id"] || req.body?.gameId)
        : null;
    const activeGame = headerGame || fallbackGame;

    // Enforce per-device revocation from Dashboard -> Tracker
    const existingDevices = Array.isArray(user.trackerDevices) ? user.trackerDevices : [];
    let isKnownDevice = false;
    if (deviceId) {
      const matched = existingDevices.find((d) => d && d.deviceId === deviceId);
      isKnownDevice = Boolean(matched);
      if (matched && matched.revoked === true) {
        return res.status(403).json({
          success: false,
          errorCode: "DEVICE_REVOKED",
          error:
            "Akses perangkat ini telah dicabut melalui Dashboard Nismara. Silakan izinkan kembali perangkat atau buat token baru.",
        });
      }
    }

    // Throttle MongoDB Atlas heartbeat writes (max 1x / 30 min per device, or immediately on new device / game state change)
    const throttleHit = await shouldFlushDeviceHeartbeat(
      String(user._id),
      deviceId || "default",
      activeGame || "",
      clientType,
      1800
    );
    const shouldFlushDb = throttleHit || (Boolean(deviceId) && !isKnownDevice);

    // Lightly refresh Redis lastOnlineAt (without overwriting in-game lastLocation/game)
    if (user.discordId) {
      const dId = String(user.discordId);
      getDriverLastPresence(dId)
        .then((prev) => {
          const updatedPresence = {
            ...(prev || {}),
            discordId: dId,
            driverName: user.name || prev?.driverName || "Driver",
            lastOnlineAt: new Date().toISOString(),
          };
          if (activeGame && !prev?.game) {
            updatedPresence.game = activeGame;
          }
          return setDriverLastPresence(dId, updatedPresence, 604800);
        })
        .catch(() => {});
    }

    if (shouldFlushDb) {
      const now = new Date();
      const userUpdateSet = {
        trackerLastSync: now,
        trackerVersion: clientVersion,
      };
      if (activeGame) {
        userUpdateSet.trackerLastGame = activeGame;
        userUpdateSet.trackerLastInGameSync = now;
      }

      if (deviceId) {
        const updatedDevices = existingDevices
          .filter((d) => d && typeof d.deviceId === "string" && d.deviceId.length > 0)
          .map((d) => ({ ...d }));
        const idx = updatedDevices.findIndex((d) => d.deviceId === deviceId);

        if (idx >= 0) {
          const prev = updatedDevices[idx];
          updatedDevices[idx] = {
            ...prev,
            deviceName: deviceName !== "Unknown PC" ? deviceName : prev.deviceName || "Unknown PC",
            platform: deviceOs || prev.platform || "Windows",
            clientType,
            clientVersion,
            lastSyncAt: now,
            lastGame: activeGame || prev.lastGame || null,
            activeGame: activeGame || null,
            lastInGameSyncAt: activeGame ? now : prev.lastInGameSyncAt || null,
          };
        } else {
          updatedDevices.unshift({
            deviceId,
            deviceName,
            platform: deviceOs,
            clientType,
            clientVersion,
            lastGame: activeGame || null,
            activeGame: activeGame || null,
            lastInGameSyncAt: activeGame ? now : null,
            firstSeenAt: now,
            lastSyncAt: now,
            revoked: false,
            revokedAt: null,
          });
        }

        updatedDevices.sort(
          (a, b) => new Date(b.lastSyncAt || 0).getTime() - new Date(a.lastSyncAt || 0).getTime()
        );
        userUpdateSet.trackerDevices = updatedDevices.slice(0, 15);
      }

      db.collection("users")
        .updateOne({ _id: user._id }, { $set: userUpdateSet })
        .catch(() => {});

      const updatedUserForCache = { ...user, ...userUpdateSet };
      setCacheJson(authCacheKey, updatedUserForCache, 15).catch(() => {});
    }

    const gameLog = activeGame ? ` | Game: ${activeGame}` : "";
    console.log(
      `[TRACKER AUTH] ${req.method} ${req.originalUrl} | Driver: ${user.name || user.discordId} | Device: ${deviceName} (${deviceOs}) | Client: ${clientTag || clientVersion}${gameLog}`
    );

    req.driverUser = user;
    req.trackerToken = token;
    req.db = db;
    next();
  } catch (err) {
    console.error("[AuthTracker Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Internal server error during tracker authentication.",
    });
  }
}

