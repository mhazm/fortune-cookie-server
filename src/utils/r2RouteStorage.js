import crypto from "crypto";
import zlib from "zlib";

const MAX_ROUTE_POINTS = 15000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 5000;
const DEFAULT_PUBLIC_BASE_URL = "https://routes.nismara.web.id";

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function sanitizeJobIdForKey(jobId) {
  return String(jobId ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "");
}

export function getR2RouteConfig(env = process.env) {
  const accountId = String(env.R2_ACCOUNT_ID || "").trim();
  const accessKeyId = String(env.R2_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(env.R2_SECRET_ACCESS_KEY || "").trim();
  const bucket = String(env.R2_ROUTES_BUCKET || "").trim();
  const publicBaseUrl = String(
    env.R2_ROUTES_PUBLIC_URL || DEFAULT_PUBLIC_BASE_URL
  )
    .trim()
    .replace(/\/+$/, "");

  const configured = Boolean(
    accountId && accessKeyId && secretAccessKey && bucket && publicBaseUrl
  );

  return {
    configured,
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    publicBaseUrl,
  };
}

export function isR2RouteStorageConfigured(env = process.env) {
  return getR2RouteConfig(env).configured;
}

export function getR2RouteKey(jobId) {
  const safeId = sanitizeJobIdForKey(jobId);
  if (!safeId) return "";
  return `job/${safeId}`;
}

export function getR2RoutePublicUrl(jobId, env = process.env) {
  const key = getR2RouteKey(jobId);
  if (!key) return null;
  const { publicBaseUrl } = getR2RouteConfig(env);
  if (!publicBaseUrl) return null;
  return `${publicBaseUrl}/${key}`;
}

/**
 * Converts route points (either `{ x, z, spd }` objects or `[x, z, spd]` tuples)
 * into compact rounded `[x, z, spd]` tuples ready for gzip storage.
 */
export function normalizeRoutePointsToTuples(rawPoints) {
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) return [];
  const tuples = [];

  for (let i = 0; i < rawPoints.length && tuples.length < MAX_ROUTE_POINTS; i++) {
    const pt = rawPoints[i];
    if (!pt) continue;

    let rawX;
    let rawZ;
    let rawSpd;

    if (Array.isArray(pt)) {
      rawX = Number(pt[0]);
      rawZ = Number(pt[1]);
      rawSpd = Number(pt[2] ?? 0);
    } else if (typeof pt === "object") {
      rawX = Number(pt.x);
      rawZ = Number(pt.z);
      rawSpd = Number(pt.spd ?? pt.speed ?? 0);
    } else {
      continue;
    }

    if (!Number.isFinite(rawX) || !Number.isFinite(rawZ)) continue;

    const x = Math.round(rawX * 10) / 10;
    const z = Math.round(rawZ * 10) / 10;
    const spd = Number.isFinite(rawSpd)
      ? Math.max(0, Math.min(400, Math.round(rawSpd)))
      : 0;

    tuples.push([x, z, spd]);
  }

  // Strip leading stationary spawn teleport(s) before truck begins driving
  let startIdx = 0;
  while (tuples.length - startIdx >= 2) {
    const p0 = tuples[startIdx];
    const p1 = tuples[startIdx + 1];
    const jumpDist = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    if (p0[2] <= 2 && p1[2] <= 2 && jumpDist > 1500) {
      startIdx++;
    } else {
      break;
    }
  }
  let cleaned = startIdx > 0 ? tuples.slice(startIdx) : tuples;

  // Strip full-route prefix replays (`[A..M, A..Z]` or `[A..Z, A..Z, A..Z]`)
  if (cleaned.length >= 4) {
    const s0 = cleaned[0];
    const s1 = cleaned[1];
    const splits = [0];
    for (let i = 2; i < cleaned.length; i++) {
      const prev = cleaned[i - 1];
      const cur = cleaned[i];
      if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) <= 1000) continue;
      const match0 = Math.hypot(cur[0] - s0[0], cur[1] - s0[1]) <= 50;
      const match1 =
        i + 1 < cleaned.length
          ? Math.hypot(cleaned[i + 1][0] - s1[0], cleaned[i + 1][1] - s1[1]) <= 50
          : false;
      if (match0 && match1) {
        splits.push(i);
      }
    }
    if (splits.length > 1) {
      let best = [];
      for (let k = 0; k < splits.length; k++) {
        const seg = cleaned.slice(
          splits[k],
          k + 1 < splits.length ? splits[k + 1] : cleaned.length
        );
        if (seg.length >= best.length) best = seg;
      }
      cleaned = best;
    }
  }

  return cleaned;
}

/**
 * Encodes route points into a gzip-compressed JSON buffer.
 */
export function encodeRoutePayload({ jobId, gameId, points }) {
  const safeJobId = sanitizeJobIdForKey(jobId);
  const tuples = normalizeRoutePointsToTuples(points);

  const document = {
    v: 1,
    jobId: safeJobId,
    gameId: String(gameId || "1"),
    points: tuples,
  };

  const jsonBuffer = Buffer.from(JSON.stringify(document), "utf8");
  const gzipBuffer = zlib.gzipSync(jsonBuffer, { level: 6 });

  return {
    pointsCount: tuples.length,
    rawBytes: jsonBuffer.length,
    gzipBytes: gzipBuffer.length,
    gzipBuffer,
  };
}

/**
 * Builds AWS Signature Version 4 signed PUT request parameters for Cloudflare R2.
 */
export function signR2PutRequest({
  accountId,
  accessKeyId,
  secretAccessKey,
  bucket,
  key,
  bodyBuffer,
  contentType = "application/json; charset=utf-8",
  contentEncoding = "gzip",
  cacheControl = "public, max-age=31536000, immutable",
  nowDate = new Date(),
}) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const encodedBucket = encodeRfc3986(bucket);
  const encodedKey = key
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
  const canonicalUri = `/${encodedBucket}/${encodedKey}`;
  const url = `https://${host}${canonicalUri}`;

  const isoBasic = nowDate
    .toISOString()
    .replace(/[:-]|\.\d{3}/g, "");
  const amzDate = isoBasic; // YYYYMMDDTHHMMSSZ
  const dateStamp = isoBasic.slice(0, 8); // YYYYMMDD
  const region = "auto";
  const service = "s3";

  const payloadHash = sha256Hex(bodyBuffer);

  const canonicalHeadersMap = {
    "cache-control": cacheControl,
    "content-encoding": contentEncoding,
    "content-type": contentType,
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };

  const signedHeaderNames = Object.keys(canonicalHeadersMap).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${canonicalHeadersMap[name]}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    "PUT",
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = crypto
    .createHmac("sha256", kSigning)
    .update(stringToSign)
    .digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url,
    headers: {
      "Cache-Control": cacheControl,
      "Content-Encoding": contentEncoding,
      "Content-Type": contentType,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      Authorization: authorization,
    },
  };
}

/**
 * Uploads a job's routePath to Cloudflare R2 at `job/<jobId>` (`https://routes.nismara.web.id/job/<jobId>`).
 * Non-fatal by design: never throws so job completion & driver rewards always succeed.
 */
export async function uploadJobRouteToR2(
  { jobId, gameId, points },
  options = {}
) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(options.timeoutMs || DEFAULT_UPLOAD_TIMEOUT_MS);

  const safeJobId = sanitizeJobIdForKey(jobId);
  if (!safeJobId) {
    return { uploaded: false, reason: "INVALID_JOB_ID", routePathUrl: null, pointsCount: 0 };
  }

  const encoded = encodeRoutePayload({ jobId: safeJobId, gameId, points });
  if (encoded.pointsCount === 0) {
    return { uploaded: false, reason: "EMPTY_ROUTE", routePathUrl: null, pointsCount: 0 };
  }

  const cfg = getR2RouteConfig(env);
  if (!cfg.configured) {
    console.warn(
      `[R2 Route] Skipped upload for Job #${safeJobId} (${encoded.pointsCount} pts): R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_ROUTES_BUCKET not configured.`
    );
    return {
      uploaded: false,
      reason: "R2_NOT_CONFIGURED",
      routePathUrl: null,
      pointsCount: encoded.pointsCount,
    };
  }

  const key = getR2RouteKey(safeJobId);
  const publicUrl = `${cfg.publicBaseUrl}/${key}`;

  try {
    const signed = signR2PutRequest({
      accountId: cfg.accountId,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      bucket: cfg.bucket,
      key,
      bodyBuffer: encoded.gzipBuffer,
    });

    const response = await fetchImpl(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: encoded.gzipBuffer,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      console.warn(
        `[R2 Route] Upload failed for Job #${safeJobId} (HTTP ${response.status}): ${errBody.slice(0, 200)}`
      );
      return {
        uploaded: false,
        reason: `HTTP_${response.status}`,
        routePathUrl: null,
        pointsCount: encoded.pointsCount,
      };
    }

    return {
      uploaded: true,
      key,
      routePathUrl: publicUrl,
      pointsCount: encoded.pointsCount,
      rawBytes: encoded.rawBytes,
      gzipBytes: encoded.gzipBytes,
    };
  } catch (err) {
    console.warn(
      `[R2 Route] Upload error for Job #${safeJobId}: ${err?.message || String(err)}`
    );
    return {
      uploaded: false,
      reason: "NETWORK_ERROR",
      routePathUrl: null,
      pointsCount: encoded.pointsCount,
    };
  }
}
