import { connectDB } from "../config/db.js";
import { checkRateLimit } from "../config/redis.js";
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

/**
 * Middleware to authenticate requests from NismaraTracker plugin & Nismara Companion
 * using `Authorization: Bearer <trackerToken>` or `x-tracker-token` header,
 * enforced client HMAC-SHA256 request signing + replay nonce protection, and rate limiting.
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
    }

    const user = await db.collection("users").findOne({ trackerToken: token });

    if (!user) {
      await checkRateLimit(`authfail:${clientIp}`, 25, 60);
      return res.status(401).json({
        success: false,
        error: "Invalid Nismara Tracker token. Verify your token in Dashboard -> Settings.",
      });
    }

    // Update tracker telemetry heartbeat metadata asynchronously
    db.collection("users")
      .updateOne(
        { _id: user._id },
        {
          $set: {
            trackerLastSync: new Date(),
            trackerVersion: clientVersion,
          },
        }
      )
      .catch(() => {});

    req.driverUser = user;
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

