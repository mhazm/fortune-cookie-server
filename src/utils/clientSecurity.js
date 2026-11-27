import crypto from "crypto";
import { consumeSecurityNonce } from "../config/redis.js";

// 256-bit default HMAC signing key shared only with compiled Nismara C++ & Rust clients.
// Can be overridden in production .env via TRACKER_HMAC_SECRET (must match compiled clients).
const DEFAULT_HMAC_KEY_HEX = [
  "4e912cf7831a6bd4",
  "55e80f39a274c61d",
  "983eb56147da098c",
  "f2136abd7044ec25",
].join("");

const NONCE_REGEX = /^[a-f0-9]{16,64}$/i;
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;
const ALLOWED_CLIENT_PREFIXES = ["nismara-plugin/", "nismara-companion/"];

function getHmacKeyBuffer() {
  const envSecret = (process.env.TRACKER_HMAC_SECRET || "").trim();
  if (envSecret.length > 0) {
    return Buffer.from(envSecret, "utf8");
  }
  return Buffer.from(DEFAULT_HMAC_KEY_HEX, "hex");
}

/**
 * Computes lowercase SHA-256 hex digest of raw request bytes.
 */
export function sha256Hex(rawBuffer) {
  return crypto
    .createHash("sha256")
    .update(rawBuffer && rawBuffer.length > 0 ? rawBuffer : Buffer.alloc(0))
    .digest("hex");
}

/**
 * Computes lowercase HMAC-SHA256 hex signature over the canonical request payload:
 *   METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\nTOKEN
 */
export function computeClientSignature({
  method,
  path,
  timestamp,
  nonce,
  bodySha256Hex,
  token,
  keyBuffer,
}) {
  const canonical = `${method}\n${path}\n${timestamp}\n${nonce}\n${bodySha256Hex}\n${token}`;
  return crypto
    .createHmac("sha256", keyBuffer || getHmacKeyBuffer())
    .update(canonical, "utf8")
    .digest("hex");
}

/**
 * Extracts normalized URL path without query string (e.g., "/api/tracker/me").
 */
export function getCanonicalRequestPath(req) {
  const raw = req.originalUrl || req.url || req.path || "/";
  const qIdx = raw.indexOf("?");
  return qIdx >= 0 ? raw.slice(0, qIdx) : raw;
}

/**
 * Verifies client authenticity using HMAC-SHA256 signature, bounded timestamp window,
 * allowed client header, and atomic single-use nonce replay protection.
 */
export async function verifyClientRequestSignature(req, token) {
  const clientTag = String(req.headers["x-nismara-client"] || "").trim().toLowerCase();
  const timestampStr = String(req.headers["x-nismara-timestamp"] || "").trim();
  const nonce = String(req.headers["x-nismara-nonce"] || "").trim().toLowerCase();
  const providedSig = String(req.headers["x-nismara-signature"] || "").trim().toLowerCase();

  if (!clientTag || !timestampStr || !nonce || !providedSig) {
    return {
      ok: false,
      status: 401,
      errorCode: "MISSING_CLIENT_SIGNATURE",
      error: "Unauthorized client request: missing client integrity headers.",
    };
  }

  const clientAllowed = ALLOWED_CLIENT_PREFIXES.some((prefix) => clientTag.startsWith(prefix));
  if (!clientAllowed) {
    return {
      ok: false,
      status: 403,
      errorCode: "UNTRUSTED_CLIENT",
      error: "Untrusted client application.",
    };
  }

  if (!/^\d{9,13}$/.test(timestampStr)) {
    return {
      ok: false,
      status: 401,
      errorCode: "INVALID_TIMESTAMP",
      error: "Invalid request timestamp format.",
    };
  }

  const tsSec = Number(timestampStr);
  const nowSec = Math.floor(Date.now() / 1000);
  const maxSkewSec = Math.max(30, Number(process.env.SIGNATURE_MAX_SKEW_SEC || 120));
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > maxSkewSec) {
    return {
      ok: false,
      status: 401,
      errorCode: "EXPIRED_REQUEST",
      error: "Request timestamp expired. Check your system clock synchronization.",
    };
  }

  if (!NONCE_REGEX.test(nonce)) {
    return {
      ok: false,
      status: 401,
      errorCode: "INVALID_NONCE",
      error: "Invalid request nonce format.",
    };
  }

  if (!SHA256_HEX_REGEX.test(providedSig)) {
    return {
      ok: false,
      status: 401,
      errorCode: "INVALID_SIGNATURE",
      error: "Malformed client signature.",
    };
  }

  const rawBuf = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0);
  const bodySha256Hex = sha256Hex(rawBuf);
  const method = String(req.method || "GET").toUpperCase();
  const canonicalPath = getCanonicalRequestPath(req);

  const expectedSig = computeClientSignature({
    method,
    path: canonicalPath,
    timestamp: timestampStr,
    nonce,
    bodySha256Hex,
    token,
  });

  const expectedBuf = Buffer.from(expectedSig, "hex");
  const providedBuf = Buffer.from(providedSig, "hex");
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return {
      ok: false,
      status: 403,
      errorCode: "INVALID_SIGNATURE",
      error: "Client signature verification failed.",
    };
  }

  // Consume nonce ONLY after cryptographic signature passes so unauthenticated floods
  // cannot pollute the nonce replay store.
  const freshNonce = await consumeSecurityNonce(nonce, maxSkewSec + 60);
  if (!freshNonce) {
    return {
      ok: false,
      status: 403,
      errorCode: "REPLAY_DETECTED",
      error: "Duplicate request nonce detected (replay rejected).",
    };
  }

  return { ok: true, clientTag };
}
