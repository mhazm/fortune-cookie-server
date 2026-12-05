/**
 * Lightweight cached resolver that identifies which HaulMP server
 * ("Europe 1", "Traffic 1", "Events", etc.) a live driver is connected to
 * using HaulMP's public map API (`map.haulmp.com/api/servers` & `/api/live?server=<id>`).
 *
 * - Zero polling when no HaulMP drivers are online.
 * - Coalesced in-flight refreshes (15s TTL for player snapshots, 60s TTL for server list).
 * - Non-blocking: never slows down or fails `POST /api/tracker/telemetry/live`.
 */

const SERVERS_URL = "https://map.haulmp.com/api/servers";
const LIVE_URL_BASE = "https://map.haulmp.com/api/live?server=";
const SERVERS_TTL_MS = 60_000;
const SNAPSHOT_TTL_MS = 15_000;
const DRIVER_CACHE_TTL_MS = 120_000;
const FETCH_TIMEOUT_MS = 3_000;

let cachedServers = [];
let serversFetchedAt = 0;

/** @type {Array<{ id: string, name: string, players: Array<{ x: number, z: number, speed: number, name: string }> }>} */
let cachedSnapshots = [];
let snapshotsFetchedAt = 0;
let refreshInFlight = null;

/** @type {Map<string, { serverName: string, matchedAt: number }>} */
const driverServerCache = new Map();

function normalizeNameToken(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

async function fetchJsonWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function refreshHaulMpSnapshots() {
  const now = Date.now();
  if (now - serversFetchedAt > SERVERS_TTL_MS || cachedServers.length === 0) {
    const srvList = await fetchJsonWithTimeout(SERVERS_URL);
    if (Array.isArray(srvList) && srvList.length > 0) {
      cachedServers = srvList
        .filter((s) => s && s.id && s.name && s.online !== false)
        .map((s) => ({ id: String(s.id), name: String(s.name).trim() }));
      serversFetchedAt = now;
    }
  }

  if (cachedServers.length === 0) {
    return;
  }

  const results = await Promise.all(
    cachedServers.map(async (srv) => {
      const payload = await fetchJsonWithTimeout(
        `${LIVE_URL_BASE}${encodeURIComponent(srv.id)}`
      );
      const players = Array.isArray(payload?.players) ? payload.players : [];
      return {
        id: srv.id,
        name: srv.name,
        players,
      };
    })
  );

  const nonEmpty = results.filter((r) => r.players.length > 0);
  if (nonEmpty.length > 0) {
    cachedSnapshots = nonEmpty;
    snapshotsFetchedAt = Date.now();
  }
}

function triggerBackgroundRefreshIfStale() {
  const now = Date.now();
  if (now - snapshotsFetchedAt < SNAPSHOT_TTL_MS && cachedSnapshots.length > 0) {
    return null;
  }
  if (!refreshInFlight) {
    refreshInFlight = refreshHaulMpSnapshots()
      .catch(() => {})
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

function matchDriverInSnapshots({ driverName, x, z, speed }) {
  if (!Number.isFinite(x) || !Number.isFinite(z) || (Math.abs(x) < 1 && Math.abs(z) < 1)) {
    return null;
  }

  const targetNameToken = normalizeNameToken(driverName);
  const spd = Number.isFinite(speed) ? speed : 0;

  let bestServerName = null;
  let bestScore = Infinity;

  for (const snap of cachedSnapshots) {
    for (const p of snap.players) {
      const px = Number(p?.x);
      const pz = Number(p?.z);
      if (!Number.isFinite(px) || !Number.isFinite(pz)) continue;

      const dx = px - x;
      const dz = pz - z;
      if (Math.abs(dx) > 350 || Math.abs(dz) > 350) continue;

      const dist = Math.hypot(dx, dz);
      if (dist > 350) continue;

      let score = dist;
      const pSpd = Number(p?.speed);
      if (Number.isFinite(pSpd)) {
        const spdDiff = Math.abs(pSpd - spd);
        if (spdDiff <= 12) score -= 25;
        else if (spdDiff > 45) score += 60;
      }

      if (targetNameToken.length >= 3) {
        const pToken = normalizeNameToken(p?.name);
        if (pToken && (pToken.includes(targetNameToken) || targetNameToken.includes(pToken))) {
          score -= 180;
        }
      }

      if (score < bestScore) {
        bestScore = score;
        bestServerName = snap.name;
      }
    }
  }

  // Require confident proximity match (within ~250m or strong name+position match)
  return bestScore <= 220 ? bestServerName : null;
}

/**
 * Resolves the HaulMP server name (e.g. "Europe 1", "Traffic 1", "Events") for a live driver.
 */
export async function resolveHaulMpServerName({ discordId, driverName, x, z, speed }) {
  const now = Date.now();
  const id = String(discordId || "");

  // Trigger refresh when stale; await only on cold start (when we have zero snapshots yet)
  const pending = triggerBackgroundRefreshIfStale();
  if (cachedSnapshots.length === 0 && pending) {
    await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  }

  const matched = matchDriverInSnapshots({ driverName, x, z, speed });
  if (matched) {
    if (id) {
      driverServerCache.set(id, { serverName: matched, matchedAt: now });
    }
    return matched;
  }

  if (id) {
    const prev = driverServerCache.get(id);
    if (prev && now - prev.matchedAt <= DRIVER_CACHE_TTL_MS) {
      return prev.serverName;
    }
  }

  return null;
}
