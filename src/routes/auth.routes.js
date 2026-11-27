import crypto from "crypto";
import express from "express";
import { connectDB } from "../config/db.js";
import {
  checkRateLimit,
  getCacheJson,
  setCacheJson,
  deleteCacheKeys,
  invalidateDriverMeCache,
} from "../config/redis.js";
import { verifyClientRequestSignature } from "../utils/clientSecurity.js";

const router = express.Router();
const DISCORD_INVITE_URL = "https://link.nismara.web.id/discord";
const SESSION_ID_REGEX = /^[a-f0-9]{32,64}$/i;

function sanitizeDeviceString(raw, maxLen = 64) {
  return String(raw || "")
    .replace(/[^\x20-\x7E]/g, "")
    .trim()
    .slice(0, maxLen);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getPublicBaseUrl(req) {
  const configured = (process.env.PUBLIC_TRACKER_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  const proto = req.headers["x-forwarded-proto"]
    ? String(req.headers["x-forwarded-proto"]).split(",")[0].trim()
    : req.protocol || "https";
  const host = req.get("host") || "companion.nismara.web.id";
  return `${proto}://${host}`;
}

function getDiscordRedirectUri(req) {
  const configured = (process.env.DISCORD_REDIRECT_URI || "").trim();
  if (configured) return configured;
  return `${getPublicBaseUrl(req)}/api/tracker/auth/discord/callback`;
}

export function generateTrackerTokenString() {
  const part = () => crypto.randomBytes(3).toString("hex").toUpperCase();
  return `NSM-${part()}-${part()}-${part()}-${part()}`;
}

/**
 * Resolves a Discord OAuth user against MongoDB `users`.
 * Enforces strict `isDriver === true`, preserves existing `trackerToken` (never breaks other PCs),
 * auto-generates a new `NSM-...` token if none exists, and auto-unrevokes the current device on re-login.
 */
export async function resolveDiscordLoginForUser(db, discordUser, deviceMeta = {}) {
  const discordId = String(discordUser?.id || "").trim();
  if (!discordId) {
    return {
      ok: false,
      errorCode: "INVALID_DISCORD_USER",
      message: "Gagal membaca identitas akun Discord.",
    };
  }

  const usersCol = db.collection("users");
  const user = await usersCol.findOne({ discordId });

  if (!user || user.isDriver !== true) {
    return {
      ok: false,
      errorCode: "NOT_DRIVER",
      discordInviteUrl: DISCORD_INVITE_URL,
      message:
        "Akun Discord Anda belum terdaftar sebagai Driver resmi Nismara Transport. Bergabunglah ke server Discord kami untuk mendaftar menjadi driver.",
    };
  }

  const now = new Date();
  let trackerToken =
    typeof user.trackerToken === "string" && user.trackerToken.trim().length >= 16
      ? user.trackerToken.trim()
      : "";
  const updateSet = {};
  let generatedNewToken = false;

  if (!trackerToken) {
    trackerToken = generateTrackerTokenString();
    updateSet.trackerToken = trackerToken;
    generatedNewToken = true;
  }

  const cleanDeviceId = sanitizeDeviceString(deviceMeta.deviceId, 64).toLowerCase();
  const cleanDeviceName = sanitizeDeviceString(deviceMeta.deviceName, 64) || "Unknown PC";
  const cleanDeviceOs = sanitizeDeviceString(deviceMeta.deviceOs, 32) || "Windows";

  if (cleanDeviceId) {
    const existingDevices = Array.isArray(user.trackerDevices)
      ? user.trackerDevices.filter((d) => d && typeof d.deviceId === "string" && d.deviceId.length > 0)
      : [];
    const idx = existingDevices.findIndex((d) => d.deviceId === cleanDeviceId);

    if (idx >= 0) {
      const prev = existingDevices[idx];
      if (prev.revoked === true) {
        const updatedDevices = existingDevices.map((d, i) =>
          i === idx
            ? {
                ...d,
                deviceName: cleanDeviceName !== "Unknown PC" ? cleanDeviceName : d.deviceName,
                platform: cleanDeviceOs || d.platform || "Windows",
                revoked: false,
                revokedAt: null,
                lastSyncAt: now,
              }
            : d
        );
        updateSet.trackerDevices = updatedDevices;
      }
    } else {
      const updatedDevices = [
        {
          deviceId: cleanDeviceId,
          deviceName: cleanDeviceName,
          platform: cleanDeviceOs,
          clientType: "companion",
          clientVersion: sanitizeDeviceString(deviceMeta.clientVersion, 32) || "1.0.4-beta",
          lastGame: null,
          activeGame: null,
          lastInGameSyncAt: null,
          firstSeenAt: now,
          lastSyncAt: now,
          revoked: false,
          revokedAt: null,
        },
        ...existingDevices,
      ].slice(0, 15);
      updateSet.trackerDevices = updatedDevices;
    }
  }

  if (Object.keys(updateSet).length > 0) {
    updateSet.updatedAt = now;
    await usersCol.updateOne({ _id: user._id }, { $set: updateSet });

    const tokenHash = crypto.createHash("sha256").update(trackerToken).digest("hex").slice(0, 32);
    await deleteCacheKeys(`auth:user:${tokenHash}`);
    await invalidateDriverMeCache(String(user._id));
  }

  return {
    ok: true,
    trackerToken,
    generatedNewToken,
    driverName: user.name || discordUser.global_name || discordUser.username || "Driver",
    discordId,
  };
}

function renderOAuthPage({ title, heading, message, status = "success", ctaLabel = "", ctaUrl = "" }) {
  const accent =
    status === "success"
      ? { ring: "#10b981", bg: "rgba(16,185,129,0.12)", icon: "✓", badge: "LOGIN BERHASIL" }
      : status === "rejected"
      ? { ring: "#f59e0b", bg: "rgba(245,158,11,0.12)", icon: "!", badge: "KHUSUS DRIVER NISMARA" }
      : { ring: "#f43f5e", bg: "rgba(244,63,94,0.12)", icon: "✕", badge: "AUTENTIKASI GAGAL" };

  const ctaHtml =
    ctaLabel && ctaUrl
      ? `<a href="${escapeHtml(ctaUrl)}" style="display:inline-flex;align-items:center;justify-content:center;gap:8px;margin-top:24px;padding:12px 24px;border-radius:12px;background:#5865F2;color:#ffffff;font-weight:700;font-size:14px;text-decoration:none;box-shadow:0 8px 24px rgba(88,101,242,0.35);">${escapeHtml(ctaLabel)}</a>`
      : "";

  const closeHint =
    status === "success"
      ? `<p style="margin-top:20px;font-size:12px;color:#64748b;">Anda dapat menutup tab browser ini sekarang dan kembali ke aplikasi Nismara Companion.</p>`
      : "";

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} — Nismara Transport</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at top,#0f172a,#050811 70%);color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:24px;">
  <div style="width:100%;max-width:460px;background:rgba(15,23,42,0.88);border:1px solid rgba(148,163,184,0.16);border-radius:24px;padding:36px 32px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,0.55);backdrop-filter:blur(16px);">
    <div style="width:64px;height:64px;margin:0 auto 20px;border-radius:18px;background:${accent.bg};border:1px solid ${accent.ring}55;color:${accent.ring};font-size:28px;font-weight:800;display:flex;align-items:center;justify-content:center;">
      ${accent.icon}
    </div>
    <div style="display:inline-block;padding:4px 12px;border-radius:999px;background:${accent.bg};border:1px solid ${accent.ring}44;color:${accent.ring};font-size:11px;font-weight:700;letter-spacing:0.08em;margin-bottom:14px;">
      ${accent.badge}
    </div>
    <h1 style="margin:0 0 10px;font-size:22px;font-weight:800;color:#ffffff;">${escapeHtml(heading)}</h1>
    <p style="margin:0;font-size:14px;line-height:1.6;color:#94a3b8;">${escapeHtml(message)}</p>
    ${ctaHtml}
    ${closeHint}
  </div>
</body>
</html>`;
}

/**
 * POST /api/tracker/auth/discord/init
 * Initiates a Discord OAuth2 login session for Nismara Companion (HMAC-signed).
 */
router.post("/discord/init", async (req, res) => {
  try {
    const cfIp = String(req.headers["cf-connecting-ip"] || "").trim();
    const clientIp = cfIp || req.ip || req.socket?.remoteAddress || "unknown";
    const rate = await checkRateLimit(`oauth_init:${clientIp}`, 30, 60);
    if (!rate.allowed) {
      return res.status(429).json({
        success: false,
        errorCode: "RATE_LIMITED",
        error: "Terlalu banyak percobaan login. Silakan tunggu sebentar.",
      });
    }

    const requireSignature = process.env.REQUIRE_CLIENT_SIGNATURE !== "false";
    if (requireSignature) {
      const sig = await verifyClientRequestSignature(req, "");
      if (!sig.ok) {
        return res.status(sig.status).json({
          success: false,
          errorCode: sig.errorCode,
          error: sig.error,
        });
      }
    }

    const clientId = (process.env.DISCORD_CLIENT_ID || "").trim();
    const clientSecret = (process.env.DISCORD_CLIENT_SECRET || "").trim();
    if (!clientId || !clientSecret) {
      return res.status(503).json({
        success: false,
        errorCode: "DISCORD_OAUTH_NOT_CONFIGURED",
        error: "Discord OAuth belum dikonfigurasi pada server.",
      });
    }

    const sessionId = crypto.randomBytes(24).toString("hex");
    const deviceId = sanitizeDeviceString(req.headers["x-nismara-device-id"], 64).toLowerCase();
    const deviceName = sanitizeDeviceString(req.headers["x-nismara-device-name"], 64) || "Unknown PC";
    const deviceOs = sanitizeDeviceString(req.headers["x-nismara-device-os"], 32) || "Windows";
    const clientVersion = sanitizeDeviceString(req.headers["x-plugin-version"] || req.headers["x-tracker-version"], 32) || "1.0.4-beta";

    await setCacheJson(
      `auth:oauth:${sessionId}`,
      {
        status: "pending",
        deviceId,
        deviceName,
        deviceOs,
        clientVersion,
        createdAt: Date.now(),
      },
      300
    );

    const authUrl = `${getPublicBaseUrl(req)}/api/tracker/auth/discord/start?s=${sessionId}`;
    return res.json({
      success: true,
      sessionId,
      authUrl,
      expiresInSec: 300,
    });
  } catch (err) {
    console.error("[POST /api/tracker/auth/discord/init Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Gagal memulai sesi login Discord.",
    });
  }
});

/**
 * GET /api/tracker/auth/discord/start?s=<sessionId>
 * Redirects the user's browser to Discord OAuth2 authorization page.
 */
router.get("/discord/start", async (req, res) => {
  try {
    const sessionId = String(req.query.s || "").trim();
    if (!SESSION_ID_REGEX.test(sessionId)) {
      return res.status(400).send(
        renderOAuthPage({
          title: "Sesi Tidak Valid",
          heading: "Sesi Login Tidak Valid",
          message: "Tautan login tidak valid. Silakan klik ulang tombol Login with Discord di Nismara Companion.",
          status: "error",
        })
      );
    }

    const sess = await getCacheJson(`auth:oauth:${sessionId}`);
    if (!sess || sess.status !== "pending") {
      return res.status(410).send(
        renderOAuthPage({
          title: "Sesi Kedaluwarsa",
          heading: "Sesi Login Kedaluwarsa",
          message: "Sesi login ini sudah tidak berlaku. Silakan kembali ke Nismara Companion dan klik Login with Discord lagi.",
          status: "error",
        })
      );
    }

    const clientId = (process.env.DISCORD_CLIENT_ID || "").trim();
    if (!clientId) {
      return res.status(503).send(
        renderOAuthPage({
          title: "Konfigurasi Server",
          heading: "Discord Login Belum Aktif",
          message: "Server belum mengonfigurasi DISCORD_CLIENT_ID.",
          status: "error",
        })
      );
    }

    const redirectUri = getDiscordRedirectUri(req);
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: "identify",
      state: sessionId,
    });

    return res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
  } catch (err) {
    console.error("[GET /api/tracker/auth/discord/start Error]:", err);
    return res.status(500).send(
      renderOAuthPage({
        title: "Terjadi Kesalahan",
        heading: "Gagal Menghubungkan ke Discord",
        message: "Terjadi kesalahan internal saat memulai otorisasi Discord.",
        status: "error",
      })
    );
  }
});

/**
 * GET /api/tracker/auth/discord/callback
 * Handles Discord OAuth2 callback, verifies `isDriver === true`, issues/preserves `trackerToken`,
 * and stores one-time handoff payload in Redis for Nismara Companion.
 */
router.get("/discord/callback", async (req, res) => {
  try {
    const state = String(req.query.state || "").trim();
    const code = String(req.query.code || "").trim();
    const oauthError = String(req.query.error || "").trim();

    if (!SESSION_ID_REGEX.test(state)) {
      return res.status(400).send(
        renderOAuthPage({
          title: "Sesi Tidak Valid",
          heading: "Permintaan Tidak Valid",
          message: "Parameter sesi OAuth tidak valid.",
          status: "error",
        })
      );
    }

    const cacheKey = `auth:oauth:${state}`;
    const sess = await getCacheJson(cacheKey);
    if (!sess || sess.status !== "pending") {
      return res.status(410).send(
        renderOAuthPage({
          title: "Sesi Kedaluwarsa",
          heading: "Sesi Login Kedaluwarsa",
          message: "Sesi login sudah berakhir atau sudah digunakan. Silakan coba login ulang dari Nismara Companion.",
          status: "error",
        })
      );
    }

    if (oauthError || !code) {
      await setCacheJson(cacheKey, { ...sess, status: "cancelled" }, 60);
      return res.status(200).send(
        renderOAuthPage({
          title: "Login Dibatalkan",
          heading: "Login Discord Dibatalkan",
          message: "Anda membatalkan otorisasi Discord. Anda dapat menutup tab ini.",
          status: "error",
        })
      );
    }

    const clientId = (process.env.DISCORD_CLIENT_ID || "").trim();
    const clientSecret = (process.env.DISCORD_CLIENT_SECRET || "").trim();
    const redirectUri = getDiscordRedirectUri(req);

    const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text().catch(() => "");
      console.error("[Discord OAuth Token Exchange Failed]:", tokenRes.status, errText);
      await setCacheJson(cacheKey, { ...sess, status: "failed" }, 60);
      return res.status(502).send(
        renderOAuthPage({
          title: "Gagal Otorisasi",
          heading: "Gagal Memverifikasi Kode Discord",
          message: "Discord menolak penukaran kode otorisasi. Silakan coba login ulang dari Nismara Companion.",
          status: "error",
        })
      );
    }

    const tokenJson = await tokenRes.json();
    const userRes = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });

    if (!userRes.ok) {
      await setCacheJson(cacheKey, { ...sess, status: "failed" }, 60);
      return res.status(502).send(
        renderOAuthPage({
          title: "Gagal Mengambil Profil",
          heading: "Gagal Membaca Profil Discord",
          message: "Tidak dapat membaca profil akun Discord Anda. Silakan coba lagi.",
          status: "error",
        })
      );
    }

    const discordUser = await userRes.json();
    const db = await connectDB();
    const loginResult = await resolveDiscordLoginForUser(db, discordUser, sess);

    if (!loginResult.ok) {
      await setCacheJson(
        cacheKey,
        {
          ...sess,
          status: "rejected",
          errorCode: loginResult.errorCode || "NOT_DRIVER",
          discordInviteUrl: DISCORD_INVITE_URL,
          message: loginResult.message,
        },
        60
      );

      return res.status(403).send(
        renderOAuthPage({
          title: "Akses Ditolak",
          heading: "Khusus Driver Nismara Transport",
          message:
            "Akun Discord Anda belum terdaftar sebagai driver aktif Nismara Transport. Bergabunglah ke server Discord kami terlebih dahulu untuk mendaftar menjadi driver!",
          status: "rejected",
          ctaLabel: "Gabung Discord Nismara Transport",
          ctaUrl: DISCORD_INVITE_URL,
        })
      );
    }

    await setCacheJson(
      cacheKey,
      {
        ...sess,
        status: "completed",
        trackerToken: loginResult.trackerToken,
        driverName: loginResult.driverName,
        discordId: loginResult.discordId,
      },
      60
    );

    console.log(
      `[Discord OAuth] Login OK | Driver: ${loginResult.driverName} (${loginResult.discordId}) | Device: ${sess.deviceName} | NewToken: ${loginResult.generatedNewToken ? "YES" : "NO"}`
    );

    return res.status(200).send(
      renderOAuthPage({
        title: "Login Berhasil",
        heading: `Selamat Datang, ${loginResult.driverName}!`,
        message:
          "Akun Discord Anda berhasil dihubungkan ke Nismara Companion & plugin in-game ETS2/ATS secara otomatis.",
        status: "success",
      })
    );
  } catch (err) {
    console.error("[GET /api/tracker/auth/discord/callback Error]:", err);
    return res.status(500).send(
      renderOAuthPage({
        title: "Terjadi Kesalahan",
        heading: "Kesalahan Server",
        message: "Terjadi kendala saat memproses login Discord. Silakan coba beberapa saat lagi.",
        status: "error",
      })
    );
  }
});

/**
 * POST /api/tracker/auth/discord/poll
 * Single-use handoff endpoint polled by Nismara Companion (HMAC-signed + device-bound).
 */
router.post("/discord/poll", async (req, res) => {
  try {
    const requireSignature = process.env.REQUIRE_CLIENT_SIGNATURE !== "false";
    if (requireSignature) {
      const sig = await verifyClientRequestSignature(req, "");
      if (!sig.ok) {
        return res.status(sig.status).json({
          success: false,
          errorCode: sig.errorCode,
          error: sig.error,
        });
      }
    }

    const sessionId = String(req.body?.sessionId || "").trim();
    if (!SESSION_ID_REGEX.test(sessionId)) {
      return res.status(400).json({
        success: false,
        error: "Invalid sessionId.",
      });
    }

    const cacheKey = `auth:oauth:${sessionId}`;
    const sess = await getCacheJson(cacheKey);
    if (!sess) {
      return res.json({ success: true, status: "expired" });
    }

    const reqDeviceId = sanitizeDeviceString(req.headers["x-nismara-device-id"], 64).toLowerCase();
    if (sess.deviceId && reqDeviceId && sess.deviceId !== reqDeviceId) {
      return res.status(403).json({
        success: false,
        errorCode: "DEVICE_MISMATCH",
        error: "Session belongs to another device.",
      });
    }

    if (sess.status === "pending") {
      return res.json({ success: true, status: "pending" });
    }

    // Consume key immediately so any terminal state (especially token) is strictly single-use
    await deleteCacheKeys(cacheKey);

    if (sess.status === "completed" && sess.trackerToken) {
      return res.json({
        success: true,
        status: "completed",
        token: sess.trackerToken,
        driverName: sess.driverName || "Driver",
        discordId: sess.discordId || "",
      });
    }

    if (sess.status === "rejected") {
      return res.json({
        success: true,
        status: "rejected",
        errorCode: sess.errorCode || "NOT_DRIVER",
        discordInviteUrl: sess.discordInviteUrl || DISCORD_INVITE_URL,
        message:
          sess.message ||
          "Akun Discord Anda belum terdaftar sebagai driver Nismara Transport.",
      });
    }

    return res.json({
      success: true,
      status: sess.status || "failed",
    });
  } catch (err) {
    console.error("[POST /api/tracker/auth/discord/poll Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to poll Discord login status.",
    });
  }
});

export default router;
