import express from "express";
import { authTracker } from "../middleware/authTracker.js";
import {
  setLiveTelemetry,
  getAllLiveTelemetry,
  getLiveTelemetryByDriver,
  setDriverLastPresence,
  getDriverLastPresence,
  getBatchDriverPresence,
  getLiveSpeedMonitorState,
  saveLiveSpeedMonitorState,
} from "../config/redis.js";
import { resolveLocationLabel, getCitiesByGame } from "../utils/cityLocator.js";
import { evaluateServerLiveSpeedSample } from "../services/jobProcessor.js";
import { resolveHaulMpServerName } from "../services/haulmpServerResolver.js";

function sanitizeServerName(serverType, rawServerName) {
  const typeLower = String(serverType || "").trim().toLowerCase();
  let name = String(rawServerName || "").trim();
  if (!name) return null;

  // Strip raw socket IP/port suffixes like " [12.34.56.78:9999]"
  name = name.replace(/\s*\[\d{1,3}(?:\.\d{1,3}){3}:\d+(?:,\s*[^\]]+)?\]\s*$/i, "").trim();
  // Strip any leading bracket tags like "[Global] [11:35:38] "
  name = name.replace(/^(?:\[[^\]]+\]\s*)+/, "").trim();
  // Strip TruckersMP log prefixes like "Connecting to Simulation 1 server..."
  name = name.replace(/^(?:connected|connecting)\s+to\s+/i, "").trim();
  // Strip trailing " server..." or trailing dots
  name = name.replace(/\s+server(?:\.{1,3})?$/i, "").replace(/\.{1,3}$/, "").trim();

  if (!name) return null;
  // Reject bare IP:port endpoints (e.g. "51.210.228.154:42703")
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(name)) {
    return null;
  }

  const lower = name.toLowerCase();

  // Never repeat the platform name or generic fallback descriptions
  if (
    lower === typeLower ||
    lower === "haulmp" ||
    lower === "truckersmp" ||
    lower === "a truckersmp" ||
    lower === "truckersmp network" ||
    lower === "singleplayer" ||
    lower === "offline / standard career" ||
    lower === "official convoy multiplayer" ||
    lower === "truckersmp server"
  ) {
    return null;
  }

  return name;
}

const router = express.Router();

function formatGameFullName(gameId) {
  return String(gameId) === "2" ? "American Truck Simulator" : "Euro Truck Simulator 2";
}

function sanitizeMapId(raw, gameId) {
  const fallback = String(gameId) === "2" ? "ats" : "ets2";
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32);
  return cleaned || fallback;
}

// Maps that have a rendered livemap canvas. Anything else still shows up as
// an online driver, but only as presence text (e.g. a map mod).
const SUPPORTED_LIVE_MAP_IDS = new Set(
  String(process.env.SUPPORTED_LIVE_MAP_IDS || "ets2,ats")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

function sanitizeMapLabel(raw, fallback) {
  const cleaned = String(raw || "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, 64);
  return cleaned || fallback;
}

function resolveDriverMapId(packet) {
  return packet?.mapId || (String(packet?.gameId) === "2" ? "ats" : "ets2");
}

function isSupportedLiveMap(mapId) {
  return SUPPORTED_LIVE_MAP_IDS.has(String(mapId || "").toLowerCase());
}

function formatPresenceResponse(discordId, live, lastPresence) {
  const id = String(discordId || "");
  if (live) {
    const serverType = live.serverType || "Singleplayer";
    const statusLabel = `Online — ${serverType}`;
    const locationLabel = live.locationLabel || (live.nearestCity ? `Driving around ${live.nearestCity}` : `Driving in ${live.gameId === "2" ? "ATS" : "ETS2"}`);
    const lastLocation = live.lastLocation || lastPresence?.lastLocation || live.nearestCity || null;

    return {
      discordId: id,
      online: true,
      inGame: true,
      statusLabel,
      gameId: String(live.gameId || "1"),
      game: formatGameFullName(live.gameId),
      serverType,
      serverName: live.serverName || null,
      mapId: live.mapId || null,
      mapName: live.mapName || null,
      isSupportedMap: live.isSupportedMap !== false,
      nearestCity: live.nearestCity || null,
      locationLabel,
      lastLocation,
      lastOnlineAt: live.updatedAt || new Date().toISOString(),
      speed: Number(live.speed || 0),
      isPaused: Boolean(live.isPaused),
      fleetNumber: live.fleetNumber || null,
      jobSummary: live.jobSummary || null,
    };
  }

  return {
    discordId: id,
    online: false,
    inGame: false,
    statusLabel: "Offline",
    gameId: lastPresence?.gameId || null,
    game: lastPresence?.game || null,
    serverType: lastPresence?.serverType || null,
    serverName: lastPresence?.serverName || null,
    mapId: lastPresence?.mapId || null,
    mapName: lastPresence?.mapName || null,
    isSupportedMap: lastPresence?.isSupportedMap ?? null,
    nearestCity: lastPresence?.nearestCity || null,
    locationLabel: lastPresence?.lastLocation ? `Last Location: ${lastPresence.lastLocation}` : null,
    lastLocation: lastPresence?.lastLocation || null,
    lastOnlineAt: lastPresence?.lastOnlineAt || null,
    speed: 0,
    isPaused: false,
    fleetNumber: lastPresence?.fleetNumber || null,
    jobSummary: null,
  };
}

/**
 * POST /api/tracker/telemetry/live
 * In-game plugin sends live position every ~4 seconds.
 * - Saved in Redis with 30s TTL (`fleet:live:<gameId>:<discordId>`)
 * - Updates persistent last presence in Redis with 7d TTL (`driver:last_presence:<discordId>`)
 * - Runs independent server-side speed cooldown anti-cheat tracker inside `cp:job:<jobId>`
 * Zero MongoDB queries/writes.
 */
router.post("/telemetry/live", authTracker, async (req, res) => {
  try {
    const user = req.driverUser;
    const body = req.body || {};
    const now = new Date();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();

    const rawGameId = String(body.gameId || req.headers["x-game-id"] || "1").toLowerCase();
    const gameId =
      rawGameId === "2" || rawGameId === "ats" || rawGameId === "amtrucks"
        ? "2"
        : "1";

    const discordId = String(user.discordId || "");
    const driverKey = `${gameId}:${discordId}`;

    const x = Number(body.x || 0);
    const y = Number(body.y || 0);
    const z = Number(body.z || 0);
    const speed = Number(body.speed || 0);
    const isPaused = Boolean(body.isPaused);
    const rawCat = String(body.jobCategory || "truck").toLowerCase();
    const jobCategory =
      rawCat === "coach" ? "coach" : rawCat === "car" ? "car" : "truck";
    const jobId = body.jobId ? String(body.jobId).trim() : "";
    const serverType = String(body.serverType || "Singleplayer").trim() || "Singleplayer";
    let serverName = sanitizeServerName(serverType, body.serverName);
    if (!serverName && serverType.toLowerCase().includes("haulmp")) {
      serverName = await resolveHaulMpServerName({
        discordId,
        driverName: user.name || "",
        x,
        z,
        speed,
      });
    }
    const sourceCity = body.sourceCity ? String(body.sourceCity).trim() : "";
    const destinationCity = body.destinationCity ? String(body.destinationCity).trim() : "";
    const cargoName = body.cargoName ? String(body.cargoName).trim() : "";
    const plannedDistanceKm = Number(body.plannedDistanceKm || 0);
    const remainingDistanceKm = Number(body.remainingDistanceKm || 0);

    const mapId = sanitizeMapId(body.mapId, gameId);
    const mapName = sanitizeMapLabel(
      body.mapName,
      mapId === "ats" ? "ATS" : mapId === "ets2" ? "ETS2" : mapId
    );
    const isSupportedMap = isSupportedLiveMap(mapId);
    const loc = resolveLocationLabel(gameId, x, z, {
      sourceCity,
      destinationCity,
      mapId,
      mapName,
    });

    const jobSummary =
      jobId || (sourceCity && destinationCity)
        ? {
            jobId: jobId || null,
            sourceCity: sourceCity || null,
            destinationCity: destinationCity || null,
            cargoName: cargoName || null,
            jobCategory,
            plannedDistanceKm: Math.round(plannedDistanceKm),
            remainingDistanceKm: Math.round(remainingDistanceKm),
          }
        : null;

    const telemetryPacket = {
      discordId,
      truckyId: user.truckyId ? String(user.truckyId) : null,
      driverName: user.name || "Driver",
      avatar: user.image || null,
      truckyRank: user.truckyRank || "Driver",
      truckyRankColor: user.truckyRankColor || "#8e24aa",
      gameId,
      game: formatGameFullName(gameId),
      mapId,
      mapName,
      isSupportedMap,
      fleetNumber: body.fleetNumber || null,
      jobCategory,
      vehicleType:
        body.vehicleType ||
        (jobCategory === "coach"
          ? "bus"
          : jobCategory === "car"
          ? "car"
          : "truck"),
      passengerSatisfaction:
        body.passengerSatisfaction !== undefined ? Number(body.passengerSatisfaction) : null,
      x,
      y,
      z,
      speed,
      heading: Number(body.heading || 0),
      gear: Number(body.gear || 0),
      drivenDistanceKm: Number(body.drivenDistanceKm || 0),
      isPaused,
      serverType,
      serverName,
      nearestCity: loc.nearestCity,
      locationLabel: loc.locationLabel,
      lastLocation: loc.lastLocation,
      jobSummary,
      updatedAt: nowIso,
    };

    // Persist live telemetry (35s TTL — 3.5x safety margin for 10s AFK/Paused heartbeat)
    await setLiveTelemetry(driverKey, telemetryPacket, 35);

    // Update last-known presence (7-day TTL), keeping previous specific city if current fallback is generic
    const prevPresence = await getDriverLastPresence(discordId);
    const isGenericLoc = loc.lastLocation === "ETS2" || loc.lastLocation === "ATS";
    const bestLastLocation =
      !isGenericLoc && loc.lastLocation
        ? loc.lastLocation
        : prevPresence?.lastLocation || loc.lastLocation;

    await setDriverLastPresence(
      discordId,
      {
        discordId,
        driverName: user.name || "Driver",
        gameId,
        game: formatGameFullName(gameId),
        serverType,
        serverName,
        mapId,
        mapName,
        isSupportedMap,
        nearestCity: loc.nearestCity || prevPresence?.nearestCity || null,
        locationLabel: loc.locationLabel,
        lastLocation: bestLastLocation,
        fleetNumber: body.fleetNumber || prevPresence?.fleetNumber || null,
        lastOnlineAt: nowIso,
      },
      604800
    );

    // Lightweight ephemeral live speed monitor (~150 bytes, 24h TTL, ZERO routePath / AOF not required)
    if (jobId) {
      const prevSpd = (await getLiveSpeedMonitorState(jobId)) || {
        driverId: discordId,
        maxSpeedKmh: 0,
        speedCompliance: null,
      };
      if (String(prevSpd.driverId || "") === discordId) {
        const updatedSpd = evaluateServerLiveSpeedSample(prevSpd, {
          speedKmh: speed,
          gameId,
          jobCategory,
          isPaused,
          nowMs,
        });
        await saveLiveSpeedMonitorState(
          jobId,
          {
            driverId: discordId,
            maxSpeedKmh: updatedSpd.maxSpeedKmh || 0,
            speedCompliance: updatedSpd.speedCompliance || null,
          },
          86400
        );
      }
    }

    return res.json({
      success: true,
      timestamp: nowIso,
      locationLabel: loc.locationLabel,
      nearestCity: loc.nearestCity,
    });
  } catch (err) {
    console.error("[POST /api/tracker/telemetry/live Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to record live telemetry.",
    });
  }
});

/**
 * GET /api/tracker/telemetry/presence?discordIds=id1,id2,...
 * Public read-only batch presence lookup backed 100% by Redis (0 MongoDB queries).
 */
router.get("/telemetry/presence", async (req, res) => {
  try {
    const rawIds = String(req.query.discordIds || "").trim();
    if (!rawIds) {
      return res.json({ success: true, data: {} });
    }

    const ids = rawIds
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 100);

    const batch = await getBatchDriverPresence(ids);
    const data = {};
    for (const id of ids) {
      const entry = batch[id] || { live: null, lastPresence: null };
      data[id] = formatPresenceResponse(id, entry.live, entry.lastPresence);
    }

    return res.json({
      success: true,
      count: Object.keys(data).length,
      data,
    });
  } catch (err) {
    console.error("[GET /api/tracker/telemetry/presence Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch driver presence.",
    });
  }
});

/**
 * GET /api/tracker/telemetry/presence/:discordId
 * Public read-only single driver presence lookup backed 100% by Redis (0 MongoDB queries).
 */
router.get("/telemetry/presence/:discordId", async (req, res) => {
  try {
    const discordId = String(req.params.discordId || "").trim();
    if (!discordId) {
      return res.status(400).json({ success: false, error: "Missing discordId." });
    }

    const [live, lastPresence] = await Promise.all([
      getLiveTelemetryByDriver(discordId),
      getDriverLastPresence(discordId),
    ]);

    return res.json({
      success: true,
      data: formatPresenceResponse(discordId, live, lastPresence),
    });
  } catch (err) {
    console.error("[GET /api/tracker/telemetry/presence/:discordId Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch driver presence.",
    });
  }
});

/**
 * GET /api/tracker/telemetry/cities?gameId=1|2
 * Public read-only SCS city coordinates served from memory (0 DB queries).
 */
router.get("/telemetry/cities", (req, res) => {
  const rawGameId = String(req.query.gameId || "1").toLowerCase();
  const gameId =
    rawGameId === "2" || rawGameId === "ats" || rawGameId === "amtrucks"
      ? "2"
      : "1";
  const cities = getCitiesByGame(gameId);
  res.setHeader("Cache-Control", "public, max-age=3600");
  return res.json({
    success: true,
    gameId,
    count: cities.length,
    data: cities,
  });
});

// Collapse simultaneous live-map reads from multiple viewers into a single
// Redis pipeline per second. PM2 runs a single instance, so an in-process cache
// is enough; Redis remains the source of truth and keeps the per-driver TTLs.
let liveSnapshotCache = { at: 0, drivers: [] };
async function getLiveSnapshotCached() {
  const now = Date.now();
  if (now - liveSnapshotCache.at < 1000) {
    return liveSnapshotCache.drivers;
  }
  const drivers = await getAllLiveTelemetry();
  liveSnapshotCache = { at: now, drivers };
  return drivers;
}

/**
 * GET /api/tracker/telemetry/live-map
 * Retrieves all currently active drivers for nismara-logistics web live map.
 * Supports optional filtering by `?gameId=1|2` and/or `?mapId=ets2|ats|<mod>`.
 * Public, read-only snapshot: safe to cache for a couple of seconds at the edge.
 */
router.get("/telemetry/live-map", async (req, res) => {
  try {
    const rawGameId = String(req.query.gameId || "").toLowerCase();
    const filterGameId =
      rawGameId === "2" || rawGameId === "ats" || rawGameId === "amtrucks"
        ? "2"
        : rawGameId === "1" || rawGameId === "ets2" || rawGameId === "eut2"
        ? "1"
        : null;

    const rawMapId = String(req.query.mapId || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")
      .slice(0, 32);

    let activeDrivers = await getLiveSnapshotCached();

    // Count drivers per map BEFORE filtering so the web map switcher badges
    // stay accurate even when the client requests only one map.
    const mapCounts = {};
    for (const d of activeDrivers) {
      const driverMapId = resolveDriverMapId(d);
      mapCounts[driverMapId] = (mapCounts[driverMapId] || 0) + 1;
    }

    if (filterGameId) {
      activeDrivers = activeDrivers.filter((d) => String(d.gameId) === filterGameId);
    }

    // Drivers on maps without a livemap canvas (map mods) are still online.
    // Return them separately so the web drawer can list them without a marker.
    let offMap = [];
    if (rawMapId) {
      offMap = activeDrivers.filter((d) => {
        const driverMapId = resolveDriverMapId(d);
        return driverMapId !== rawMapId && !isSupportedLiveMap(driverMapId);
      });
      activeDrivers = activeDrivers.filter((d) => resolveDriverMapId(d) === rawMapId);
    }

    // 1-2s edge/browser cache: the payload is already ~3s old from the sender,
    // so this absorbs bursts of viewers without a noticeable freshness cost.
    res.setHeader("Cache-Control", "public, max-age=1, stale-while-revalidate=2");
    res.setHeader("CDN-Cache-Control", "max-age=2");
    res.setHeader("Cloudflare-CDN-Cache-Control", "max-age=2");
    return res.json({
      success: true,
      serverTime: new Date().toISOString(),
      count: activeDrivers.length,
      mapCounts,
      offMap,
      data: activeDrivers,
    });
  } catch (err) {
    console.error("[GET /api/tracker/telemetry/live-map Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch live fleet map data.",
    });
  }
});

export default router;
