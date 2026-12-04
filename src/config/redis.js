import Redis from "ioredis";
import dotenv from "dotenv";

dotenv.config();

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

let redisClient = null;
let isRedisConnected = false;
let hasLoggedDisconnect = false;

// In-Memory Fallback Map when Redis is unreachable / disabled
const memoryStore = new Map();
const memoryKeyExpiry = new Map();

/**
 * Initializes Redis connection with auto-reconnection and in-memory fallback.
 */
export function initRedis() {
  if (redisClient) return redisClient;

  try {
    redisClient = new Redis(REDIS_URL, {
      connectTimeout: 5000,
      maxRetriesPerRequest: 1,
      retryStrategy(times) {
        // Exponential backoff up to 30s
        return Math.min(times * 1000, 30000);
      },
      lazyConnect: false,
      enableOfflineQueue: false,
    });

    redisClient.on("connect", () => {
      isRedisConnected = true;
      hasLoggedDisconnect = false;
      console.log(`[Redis] Connected successfully to ${REDIS_URL.replace(/:[^:]*@/, ":***@")}`);
    });

    redisClient.on("ready", () => {
      isRedisConnected = true;
    });

    redisClient.on("error", (err) => {
      isRedisConnected = false;
      if (!hasLoggedDisconnect) {
        console.warn(`[Redis] Connection warning: ${err.message}. Falling back to In-Memory Map store.`);
        hasLoggedDisconnect = true;
      }
    });

    redisClient.on("close", () => {
      isRedisConnected = false;
    });

    redisClient.on("reconnecting", () => {
      // Reconnecting silently
    });
  } catch (err) {
    isRedisConnected = false;
    console.warn(`[Redis] Init error (${err.message}). Using In-Memory Map store.`);
  }

  // Periodic cleanup for memory fallback store (every 30 seconds)
  setInterval(() => {
    const now = Date.now();
    for (const [key, exp] of memoryKeyExpiry.entries()) {
      if (exp <= now) {
        memoryStore.delete(key);
        memoryKeyExpiry.delete(key);
      }
    }
  }, 30000).unref();

  return redisClient;
}

export function isRedisReady() {
  return isRedisConnected && redisClient && redisClient.status === "ready";
}

/**
 * Saves live telemetry data with a TTL.
 * Uses Redis if available, otherwise transparently falls back to In-Memory Map.
 *
 * @param {string} driverKey e.g. "1:863959415702028318"
 * @param {object} telemetryData
 * @param {number} ttlSeconds Default 30s
 */
export async function setLiveTelemetry(driverKey, telemetryData, ttlSeconds = 30) {
  const jsonStr = JSON.stringify(telemetryData);

  if (isRedisReady()) {
    try {
      const pipeline = redisClient.pipeline();
      pipeline.set(`fleet:live:${driverKey}`, jsonStr, "EX", ttlSeconds);
      pipeline.sadd("fleet:active_drivers", driverKey);
      await pipeline.exec();
      return true;
    } catch (err) {
      // Fallback to in-memory on error
    }
  }

  // Fallback to memory
  const exp = Date.now() + ttlSeconds * 1000;
  memoryStore.set(`fleet:live:${driverKey}`, telemetryData);
  memoryKeyExpiry.set(`fleet:live:${driverKey}`, exp);
  return true;
}

/**
 * Retrieves all currently active live fleet telemetry objects.
 * Cleans up expired drivers automatically.
 */
export async function getAllLiveTelemetry() {
  const results = [];
  const now = Date.now();

  if (isRedisReady()) {
    try {
      const driverKeys = await redisClient.smembers("fleet:active_drivers");
      if (driverKeys && driverKeys.length > 0) {
        const pipeline = redisClient.pipeline();
        for (const k of driverKeys) {
          pipeline.get(`fleet:live:${k}`);
        }
        const replies = await pipeline.exec();
        const expiredKeys = [];

        replies.forEach(([err, rawVal], idx) => {
          const k = driverKeys[idx];
          if (!err && rawVal) {
            try {
              results.push(JSON.parse(rawVal));
            } catch {}
          } else {
            expiredKeys.push(k);
          }
        });

        if (expiredKeys.length > 0) {
          await redisClient.srem("fleet:active_drivers", ...expiredKeys);
        }
        return results;
      }
      return results;
    } catch (err) {
      // Fallback to memory on error
    }
  }

  // Memory fallback retrieval
  for (const [key, data] of memoryStore.entries()) {
    if (key.startsWith("fleet:live:")) {
      const exp = memoryKeyExpiry.get(key) || 0;
      if (exp > now) {
        results.push(data);
      } else {
        memoryStore.delete(key);
        memoryKeyExpiry.delete(key);
      }
    }
  }

  return results;
}

/**
 * Atomically records a one-time request nonce to block replay attacks.
 * Returns true if the nonce is fresh and accepted, false if it was already used.
 */
export async function consumeSecurityNonce(nonce, ttlSeconds = 180) {
  const key = `sec:nonce:${nonce}`;
  if (isRedisReady()) {
    try {
      const result = await redisClient.set(key, "1", "EX", ttlSeconds, "NX");
      return result === "OK";
    } catch {
      // Fallback to memory store on Redis transient failure
    }
  }

  const now = Date.now();
  const existingExp = memoryKeyExpiry.get(key) || 0;
  if (memoryStore.has(key) && existingExp > now) {
    return false;
  }

  memoryStore.set(key, "1");
  memoryKeyExpiry.set(key, now + ttlSeconds * 1000);
  return true;
}

/**
 * Fixed-window rate limiter backed by Redis or in-memory fallback.
 * Returns { allowed, count, remaining }.
 */
export async function checkRateLimit(bucketKey, maxHits = 60, windowSeconds = 60) {
  const key = `sec:rl:${bucketKey}`;
  if (isRedisReady()) {
    try {
      const count = await redisClient.incr(key);
      if (count === 1) {
        await redisClient.expire(key, windowSeconds);
      }
      return {
        allowed: count <= maxHits,
        count,
        remaining: Math.max(0, maxHits - count),
      };
    } catch {
      // Fallback to memory store
    }
  }

  const now = Date.now();
  const existingExp = memoryKeyExpiry.get(key) || 0;
  let count = 1;
  if (memoryStore.has(key) && existingExp > now) {
    count = Number(memoryStore.get(key) || 0) + 1;
  } else {
    memoryKeyExpiry.set(key, now + windowSeconds * 1000);
  }
  memoryStore.set(key, count);
  return {
    allowed: count <= maxHits,
    count,
    remaining: Math.max(0, maxHits - count),
  };
}

/**
 * Generic JSON cache getter (Redis primary, in-memory fallback).
 */
export async function getCacheJson(key) {
  if (isRedisReady()) {
    try {
      const raw = await redisClient.get(key);
      if (raw) {
        return JSON.parse(raw);
      }
      return null;
    } catch {
      // Fallback to memory
    }
  }

  const now = Date.now();
  const exp = memoryKeyExpiry.get(key) || 0;
  if (memoryStore.has(key) && exp > now) {
    return memoryStore.get(key);
  }
  if (memoryStore.has(key)) {
    memoryStore.delete(key);
    memoryKeyExpiry.delete(key);
  }
  return null;
}

/**
 * Generic JSON cache setter with TTL in seconds (Redis primary, in-memory fallback).
 */
export async function setCacheJson(key, value, ttlSeconds = 30) {
  if (isRedisReady()) {
    try {
      await redisClient.set(key, JSON.stringify(value), "EX", ttlSeconds);
      return true;
    } catch {
      // Fallback to memory
    }
  }

  memoryStore.set(key, value);
  memoryKeyExpiry.set(key, Date.now() + ttlSeconds * 1000);
  return true;
}

/**
 * Deletes one or more cache keys from Redis and memory fallback.
 */
export async function deleteCacheKeys(keys) {
  const list = Array.isArray(keys) ? keys.filter(Boolean) : [keys].filter(Boolean);
  if (list.length === 0) return;

  for (const k of list) {
    memoryStore.delete(k);
    memoryKeyExpiry.delete(k);
  }

  if (isRedisReady()) {
    try {
      await redisClient.del(...list);
    } catch {
      // Ignore transient Redis error
    }
  }
}

/**
 * Invalidates all cached /api/tracker/me variants for a driver after any state mutation.
 */
export async function invalidateDriverMeCache(userIdStr) {
  if (!userIdStr) return;
  await deleteCacheKeys([
    `cache:me:${userIdStr}:all`,
    `cache:me:${userIdStr}:1`,
    `cache:me:${userIdStr}:2`,
  ]);
}

/**
 * Throttles MongoDB Atlas `users.updateOne` heartbeat writes to at most once per `throttleSeconds`
 * per device, while flushing immediately whenever the active game or clientType changes.
 */
export async function shouldFlushDeviceHeartbeat(
  userIdStr,
  deviceId,
  activeGame,
  clientType,
  throttleSeconds = 60
) {
  const key = `hb:dev:${userIdStr}:${deviceId || "default"}`;
  const stateSig = `${clientType || "companion"}:${activeGame || "idle"}`;

  if (isRedisReady()) {
    try {
      const prev = await redisClient.get(key);
      if (prev === stateSig) {
        return false;
      }
      await redisClient.set(key, stateSig, "EX", throttleSeconds);
      return true;
    } catch {
      // Fallback to memory
    }
  }

  const now = Date.now();
  const exp = memoryKeyExpiry.get(key) || 0;
  if (memoryStore.has(key) && exp > now && memoryStore.get(key) === stateSig) {
    return false;
  }
  memoryStore.set(key, stateSig);
  memoryKeyExpiry.set(key, now + throttleSeconds * 1000);
  return true;
}

/**
 * Legacy 7-day Redis checkpoint persistence (`cp:job:<jobId>`) has been deprecated in favor of
 * the Local-First Encrypted Job Vault + HMAC Hash Chain (`NSMJOB1`).
 * Keeping lightweight no-op/cleanup exports for backward compatibility so Redis AOF can be disabled.
 */
export async function getJobCheckpointState(_jobId) {
  return null;
}

export async function saveJobCheckpointState(_jobId, _stateObj, _ttlSeconds = 0) {
  return false;
}

export async function deleteJobCheckpointState(jobId) {
  if (!jobId) return;
  await deleteCacheKeys([`cp:job:${String(jobId)}`, `spd:job:${String(jobId)}`]);
}

/**
 * Lightweight ephemeral live-speed monitor state (~150 bytes, 24h TTL, ZERO routePath).
 * Safe to run with Redis AOF disabled (in-memory volatile cache).
 * Key: `spd:job:<jobId>`
 */
export async function getLiveSpeedMonitorState(jobId) {
  if (!jobId) return null;
  return getCacheJson(`spd:job:${String(jobId)}`);
}

export async function saveLiveSpeedMonitorState(jobId, stateObj, ttlSeconds = 86400) {
  if (!jobId || !stateObj) return false;
  return setCacheJson(`spd:job:${String(jobId)}`, stateObj, ttlSeconds);
}

export async function deleteLiveSpeedMonitorState(jobId) {
  if (!jobId) return;
  await deleteCacheKeys(`spd:job:${String(jobId)}`);
}

/**
 * Retrieves live telemetry for a single driver across ETS2 ("1") and ATS ("2").
 * Returns the freshest active packet or null if offline.
 */
export async function getLiveTelemetryByDriver(discordId) {
  if (!discordId) return null;
  const id = String(discordId);
  const keys = [`fleet:live:1:${id}`, `fleet:live:2:${id}`];

  if (isRedisReady()) {
    try {
      const values = await redisClient.mget(...keys);
      const parsed = [];
      for (const raw of values || []) {
        if (!raw) continue;
        try {
          parsed.push(JSON.parse(raw));
        } catch {}
      }
      if (parsed.length === 0) return null;
      parsed.sort(
        (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
      );
      return parsed[0];
    } catch {
      // Fallback to memory
    }
  }

  const now = Date.now();
  const parsed = [];
  for (const k of keys) {
    const exp = memoryKeyExpiry.get(k) || 0;
    if (memoryStore.has(k) && exp > now) {
      parsed.push(memoryStore.get(k));
    }
  }
  if (parsed.length === 0) return null;
  parsed.sort(
    (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
  );
  return parsed[0];
}

/**
 * Stores a driver's last-known presence & location in Redis (default TTL 7 days).
 * Key: `driver:last_presence:<discordId>`
 */
export async function setDriverLastPresence(discordId, presenceObj, ttlSeconds = 604800) {
  if (!discordId || !presenceObj) return false;
  return setCacheJson(`driver:last_presence:${String(discordId)}`, presenceObj, ttlSeconds);
}

/**
 * Retrieves a driver's last-known presence & location from Redis.
 */
export async function getDriverLastPresence(discordId) {
  if (!discordId) return null;
  return getCacheJson(`driver:last_presence:${String(discordId)}`);
}

/**
 * Batch fetches live telemetry + last presence for multiple Discord IDs in one Redis MGET roundtrip.
 * Returns a plain object keyed by discordId: `{ [id]: { live, lastPresence } }`.
 */
export async function getBatchDriverPresence(discordIds = []) {
  const uniqueIds = [...new Set((discordIds || []).map((id) => String(id || "").trim()).filter(Boolean))].slice(0, 100);
  const result = {};
  if (uniqueIds.length === 0) return result;

  if (isRedisReady()) {
    try {
      const keys = [];
      for (const id of uniqueIds) {
        keys.push(`fleet:live:1:${id}`, `fleet:live:2:${id}`, `driver:last_presence:${id}`);
      }
      const rawValues = await redisClient.mget(...keys);

      for (let i = 0; i < uniqueIds.length; i++) {
        const id = uniqueIds[i];
        const live1Raw = rawValues[i * 3];
        const live2Raw = rawValues[i * 3 + 1];
        const lastRaw = rawValues[i * 3 + 2];

        const liveCandidates = [];
        for (const r of [live1Raw, live2Raw]) {
          if (!r) continue;
          try {
            liveCandidates.push(JSON.parse(r));
          } catch {}
        }
        liveCandidates.sort(
          (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
        );

        let lastPresence = null;
        if (lastRaw) {
          try {
            lastPresence = JSON.parse(lastRaw);
          } catch {}
        }

        result[id] = {
          live: liveCandidates[0] || null,
          lastPresence,
        };
      }
      return result;
    } catch {
      // Fallback to memory
    }
  }

  for (const id of uniqueIds) {
    const [live, lastPresence] = await Promise.all([
      getLiveTelemetryByDriver(id),
      getDriverLastPresence(id),
    ]);
    result[id] = { live, lastPresence };
  }
  return result;
}

