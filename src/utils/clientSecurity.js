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

/**
 * Computes lowercase HMAC-SHA256 hex digest using the shared compiled client HMAC key.
 */
export function computeClientHmacHex(message, keyBuffer) {
  return crypto
    .createHmac("sha256", keyBuffer || getHmacKeyBuffer())
    .update(String(message || ""), "utf8")
    .digest("hex");
}

function timingSafeHexEqual(hexA, hexB) {
  const a = String(hexA || "").trim().toLowerCase();
  const b = String(hexB || "").trim().toLowerCase();
  if (!SHA256_HEX_REGEX.test(a) || !SHA256_HEX_REGEX.test(b)) {
    return false;
  }
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies the tamper-evident HMAC Hash Chain (`journalProof`) generated locally by
 * `NismaraTracker.dll` during an offline or online trip.
 *
 * Canonical chain specification (shared identically with C++ LocalJobVault):
 *   Genesis (seq = 0):
 *     HMAC(key, "chain:v1:start|" + clientJobUuid + "|" + tokenSha256 + "|" + gameId + "|" +
 *               sourceCity + "|" + destinationCity + "|" + cargoId + "|" + startedAtSec + "|" + startMonoMs)
 *   Checkpoint (seq = 1..k):
 *     HMAC(key, "chain:v1:cp|" + prevHash + "|" + seq + "|" + monoDeltaMs + "|" + drivenKm10 + "|" +
 *               fuelL10 + "|" + maxSpd + "|" + dmgVeh + "|" + dmgTrl + "|" + dmgCrg + "|" + finesCount + "|" + hcDisq)
 *   Terminal (complete | cancel):
 *     HMAC(key, "chain:v1:end|" + lastHash + "|" + endEvent + "|" + endedAtSec + "|" + totalMonoMs + "|" +
 *               finalKm10 + "|" + finalFuelL10 + "|" + finalMaxSpd + "|" + finalDmgVeh + "|" +
 *               finalDmgTrl + "|" + finalDmgCrg + "|" + finalFinesCount + "|" + finalHcDisq)
 */
export function verifyOfflineJobChain(journalProof, payload, token, keyBuffer) {
  if (!journalProof || typeof journalProof !== "object") {
    return { ok: false, error: "Missing journalProof object." };
  }

  const version = Number(journalProof.version || 0);
  if (version !== 1) {
    return { ok: false, error: `Unsupported journalProof version: ${version}` };
  }

  const clientJobUuid = String(payload?.clientJobUuid || journalProof.clientJobUuid || "").trim();
  if (!clientJobUuid || clientJobUuid.length < 8 || clientJobUuid.length > 64) {
    return { ok: false, error: "Invalid or missing clientJobUuid." };
  }
  if (journalProof.clientJobUuid && String(journalProof.clientJobUuid).trim() !== clientJobUuid) {
    return { ok: false, error: "Mismatched clientJobUuid between payload and journalProof." };
  }

  const rawGameId = String(payload?.gameId ?? journalProof.gameId ?? "1").toLowerCase();
  const gameId = rawGameId === "2" || rawGameId === "ats" || rawGameId === "amtrucks" ? "2" : "1";
  const sourceCity = String(payload?.sourceCity || "");
  const destinationCity = String(payload?.destinationCity || "");
  const cargoId = String(payload?.cargoId || "");

  const startedAtSec = Math.trunc(Number(journalProof.startedAtSec || 0));
  const startMonoMs = Math.trunc(Number(journalProof.startMonoMs || 0));
  const endedAtSec = Math.trunc(Number(journalProof.endedAtSec || 0));
  const totalMonoMs = Math.trunc(Number(journalProof.totalMonoMs || 0));
  const endEvent = String(journalProof.endEvent || payload?.endEvent || "").trim().toLowerCase();

  if (endEvent !== "complete" && endEvent !== "cancel") {
    return { ok: false, error: `Invalid terminal endEvent: ${endEvent}` };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(startedAtSec) || startedAtSec < 1700000000) {
    return { ok: false, error: "Invalid startedAtSec timestamp." };
  }
  if (!Number.isFinite(endedAtSec) || endedAtSec < startedAtSec - 60) {
    return { ok: false, error: "endedAtSec precedes startedAtSec." };
  }
  if (endedAtSec > nowSec + 300) {
    return { ok: false, error: "endedAtSec is in the future." };
  }
  if (!Number.isFinite(totalMonoMs) || totalMonoMs < 0) {
    return { ok: false, error: "Invalid totalMonoMs." };
  }

  const tokenSha256 = sha256Hex(Buffer.from(String(token || ""), "utf8"));
  const genesisMsg = [
    "chain:v1:start",
    clientJobUuid,
    tokenSha256,
    gameId,
    sourceCity,
    destinationCity,
    cargoId,
    String(startedAtSec),
    String(startMonoMs),
  ].join("|");
  const expectedGenesis = computeClientHmacHex(genesisMsg, keyBuffer);

  if (!timingSafeHexEqual(expectedGenesis, journalProof.genesisHash)) {
    return { ok: false, error: "Genesis hash verification failed (tampered metadata or token mismatch)." };
  }

  const segments = Array.isArray(journalProof.segments) ? journalProof.segments : [];
  if (segments.length > 50000) {
    return { ok: false, error: "Excessive journalProof segment count." };
  }

  let prevHash = expectedGenesis;
  let prevMonoDeltaMs = 0;
  let prevKm10 = 0;
  let prevFuel10 = 0;
  let prevMaxSpd = 0;
  let prevDmgVeh = 0;
  let prevDmgTrl = 0;
  let prevDmgCrg = 0;
  let prevFinesCount = 0;
  let prevHcDisq = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || typeof seg !== "object") {
      return { ok: false, error: `Malformed segment at index ${i}.` };
    }
    const seq = Math.trunc(Number(seg.seq));
    const monoDeltaMs = Math.trunc(Number(seg.monoDeltaMs));
    const drivenKm10 = Math.trunc(Number(seg.drivenKm10));
    const fuelL10 = Math.trunc(Number(seg.fuelL10));
    const maxSpd = Math.trunc(Number(seg.maxSpd));
    const dmgVeh = Math.trunc(Number(seg.dmgVeh));
    const dmgTrl = Math.trunc(Number(seg.dmgTrl));
    const dmgCrg = Math.trunc(Number(seg.dmgCrg));
    const finesCount = Math.trunc(Number(seg.finesCount));
    const hcDisq = seg.hcDisq ? 1 : 0;

    if (seq !== i + 1) {
      return { ok: false, error: `Non-sequential segment seq=${seq} at index ${i}.` };
    }
    if (
      monoDeltaMs < prevMonoDeltaMs ||
      drivenKm10 < prevKm10 ||
      fuelL10 < prevFuel10 ||
      maxSpd < prevMaxSpd ||
      dmgVeh < prevDmgVeh ||
      dmgTrl < prevDmgTrl ||
      dmgCrg < prevDmgCrg ||
      finesCount < prevFinesCount ||
      hcDisq < prevHcDisq
    ) {
      return { ok: false, error: `Monotonicity violation at segment seq=${seq}.` };
    }

    const cpMsg = [
      "chain:v1:cp",
      prevHash,
      String(seq),
      String(monoDeltaMs),
      String(drivenKm10),
      String(fuelL10),
      String(maxSpd),
      String(dmgVeh),
      String(dmgTrl),
      String(dmgCrg),
      String(finesCount),
      String(hcDisq),
    ].join("|");
    const expectedSegHash = computeClientHmacHex(cpMsg, keyBuffer);
    if (!timingSafeHexEqual(expectedSegHash, seg.hash)) {
      return { ok: false, error: `Hash chain verification failed at segment seq=${seq}.` };
    }

    prevHash = expectedSegHash;
    prevMonoDeltaMs = monoDeltaMs;
    prevKm10 = drivenKm10;
    prevFuel10 = fuelL10;
    prevMaxSpd = maxSpd;
    prevDmgVeh = dmgVeh;
    prevDmgTrl = dmgTrl;
    prevDmgCrg = dmgCrg;
    prevFinesCount = finesCount;
    prevHcDisq = hcDisq;
  }

  // Bind final payload fields to terminal hash
  const finalKm10 = Math.round(Number(payload?.distanceKm || 0) * 10);
  const finalFuelL10 = Math.round(Number(payload?.fuelUsedL || 0) * 10);
  const finalMaxSpd = Math.round(Number(payload?.maxSpeedKmh || 0));
  const finalDmgVeh = Math.round(Number(payload?.vehicleDamagePct || 0));
  const finalDmgTrl = Math.round(Number(payload?.trailerDamagePct || 0));
  const finalDmgCrg = Math.round(Number(payload?.cargoDamagePct || 0));
  const finalFinesCount = Array.isArray(payload?.fines) ? payload.fines.length : 0;
  const finalHcDisq = Boolean(payload?.hardcoreDisqualifiedDuringTrip || payload?.hardcoreDisqualified)
    ? 1
    : 0;

  if (
    totalMonoMs < prevMonoDeltaMs ||
    finalKm10 < prevKm10 ||
    finalFuelL10 < prevFuel10 ||
    finalMaxSpd < prevMaxSpd ||
    finalDmgVeh < prevDmgVeh ||
    finalDmgTrl < prevDmgTrl ||
    finalDmgCrg < prevDmgCrg ||
    finalFinesCount < prevFinesCount ||
    finalHcDisq < prevHcDisq
  ) {
    return { ok: false, error: "Final payload metrics regressed below recorded checkpoint high-water mark." };
  }

  const endMsg = [
    "chain:v1:end",
    prevHash,
    endEvent,
    String(endedAtSec),
    String(totalMonoMs),
    String(finalKm10),
    String(finalFuelL10),
    String(finalMaxSpd),
    String(finalDmgVeh),
    String(finalDmgTrl),
    String(finalDmgCrg),
    String(finalFinesCount),
    String(finalHcDisq),
  ].join("|");
  const expectedTerminal = computeClientHmacHex(endMsg, keyBuffer);

  if (!timingSafeHexEqual(expectedTerminal, journalProof.terminalHash)) {
    return { ok: false, error: "Terminal hash verification failed (final payload tampered)." };
  }

  return {
    ok: true,
    clientJobUuid,
    endEvent,
    startedAtSec,
    endedAtSec,
    totalMonoMs,
    segmentsCount: segments.length,
  };
}
