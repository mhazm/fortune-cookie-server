import { getNextJobId } from "../config/db.js";
import {
  getJobCheckpointState,
  deleteJobCheckpointState,
  getLiveSpeedMonitorState,
  deleteLiveSpeedMonitorState,
  deleteCacheKeys,
  invalidateDriverMeCache,
} from "../config/redis.js";
import { verifyOfflineJobChain } from "../utils/clientSecurity.js";
import { uploadJobRouteToR2 } from "../utils/r2RouteStorage.js";
import {
  isCoachJob,
  isRoadTripJob,
  resolveJobCategory,
  getCoachCargoKey,
  mapJobStops,
  calcTotalPassengers,
  computePunctuality,
  matchesCoachContract,
} from "../utils/coachHelper.js";
import {
  evaluateNcEventForJob,
  isRealMilesStatsType,
} from "../utils/ncEventHelper.js";
import { recalculateAndSaveDrivingScore } from "../utils/drivingScore.js";
import {
  notifyJobStarted,
  notifyJobCompleted,
  notifyJobCanceled,
  checkIsDiscordBooster,
  sendUserDM,
} from "./discordNotifier.js";

const NISMARA_GUILD_ID = process.env.NISMARA_GUILD_ID || "863959415702028318";
const WEB_URL = (process.env.WEB_URL || "https://transport.nismara.web.id").replace(/\/+$/, "");
const SYSTEM_MANAGER_ID = "NISMARA_TRACKER_SYSTEM";
const CANCEL_PENALTY_POINTS = 5;
const MONGO_CHECKPOINT_BACKUP_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes (only while ONGOING)
const MAX_ROUTE_PATH_POINTS = 15000;
const MAX_INCIDENT_EVENTS = 200;

/**
 * Sanitizes trip incident events (`collision` & `fined`) into the exact shape
 * expected by `nismara-logistics/components/IncidentLogs.tsx`.
 */
export function sanitizeIncidentEvents(rawIncidents) {
  if (!Array.isArray(rawIncidents) || rawIncidents.length === 0) return [];
  const out = [];
  for (const ev of rawIncidents) {
    if (!ev || typeof ev !== "object") continue;
    if (out.length >= MAX_INCIDENT_EVENTS) break;
    const rawType = String(ev.event_type || ev.type || "").trim().toLowerCase();
    const rawTime = ev.created_at || ev.timestamp || new Date().toISOString();
    const parsedTime = new Date(rawTime);
    const createdAt = Number.isNaN(parsedTime.getTime())
      ? new Date().toISOString()
      : parsedTime.toISOString();
    const x = Number.isFinite(Number(ev.x)) ? Math.round(Number(ev.x)) : 0;
    const z = Number.isFinite(Number(ev.z)) ? Math.round(Number(ev.z)) : 0;

    if (rawType === "collision") {
      const dmg = ev.attributes?.damage || ev.damage || {};
      const chassisDamage = Math.max(0, Math.round(Number(dmg.chassisDamage || 0) * 10) / 10);
      const trailersDamage = Math.max(0, Math.round(Number(dmg.trailersDamage || 0) * 10) / 10);
      const cargoDamage = Math.max(0, Math.round(Number(dmg.cargoDamage || 0) * 10) / 10);
      const totalDamageDifference = Math.max(
        0,
        Math.round(
          Number(
            dmg.totalDamageDifference ??
              chassisDamage + trailersDamage + cargoDamage
          ) * 10
        ) / 10
      );
      if (totalDamageDifference <= 0) continue;
      out.push({
        event_type: "collision",
        created_at: createdAt,
        x,
        z,
        attributes: {
          damage: {
            totalDamageDifference,
            chassisDamage,
            trailersDamage,
            cargoDamage,
          },
        },
      });
    } else if (rawType === "fined") {
      const attrs = ev.attributes || {};
      const offence = String(attrs.offence || ev.offence || "police_fine")
        .trim()
        .slice(0, 64);
      const amount = Math.max(0, Math.round(Number(attrs.amount ?? ev.amount ?? 0)));
      if (amount <= 0) continue;
      out.push({
        event_type: "fined",
        created_at: createdAt,
        x,
        z,
        attributes: {
          offence,
          amount,
        },
      });
    }
  }
  return out;
}

/**
 * Sanitizes route coordinates while preserving the exact `{ x, z, spd }` format
 * expected by existing map renderers.
 */
export function sanitizeRoutePoints(points) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const out = [];
  for (const pt of points) {
    if (!pt || typeof pt.x !== "number" || typeof pt.z !== "number") continue;
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.z)) continue;
    out.push({
      x: Math.round(pt.x),
      z: Math.round(pt.z),
      spd: Math.round(Number(pt.spd || 0)),
    });
  }
  return out;
}

/**
 * Cleans two known route recording anomalies without touching genuine ferry crossings:
 * 1) Leading stationary spawn teleports (pts[0] and pts[1] both <= 2 km/h with > 1,500m jump)
 * 2) Full-route prefix replays appended onto an earlier copy (`[A..M, A..Z]` or `[A..Z, A..Z, A..Z]`)
 */
export function cleanRoutePoints(rawPoints) {
  let pts = sanitizeRoutePoints(rawPoints);
  if (pts.length < 2) return pts;

  // 1) Trim leading stationary spawn teleport(s) before truck begins driving
  while (pts.length >= 2) {
    const p0 = pts[0];
    const p1 = pts[1];
    const jumpDist = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    if (p0.spd <= 2 && p1.spd <= 2 && jumpDist > 1500) {
      pts = pts.slice(1);
    } else {
      break;
    }
  }

  if (pts.length < 4) return pts;

  // 2) Detect full-route restarts (sudden >1,000m jump back onto pts[0..1])
  const start0 = pts[0];
  const start1 = pts[1];
  const splitIndices = [0];

  for (let i = 2; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const jumpFromPrev = Math.hypot(cur.x - prev.x, cur.z - prev.z);
    if (jumpFromPrev <= 1000) continue;

    const matchStart0 = Math.hypot(cur.x - start0.x, cur.z - start0.z) <= 50;
    const matchStart1 =
      i + 1 < pts.length
        ? Math.hypot(pts[i + 1].x - start1.x, pts[i + 1].z - start1.z) <= 50
        : false;

    if (matchStart0 && matchStart1) {
      splitIndices.push(i);
    }
  }

  if (splitIndices.length > 1) {
    let bestSegment = [];
    for (let s = 0; s < splitIndices.length; s++) {
      const from = splitIndices[s];
      const to = s + 1 < splitIndices.length ? splitIndices[s + 1] : pts.length;
      const seg = pts.slice(from, to);
      // Prefer longest segment; on tie prefer the latest (most complete) copy
      if (seg.length >= bestSegment.length) {
        bestSegment = seg;
      }
    }
    pts = bestSegment;
  }

  return pts;
}

/**
 * Merges two routePath arrays of `{ x, z, spd }`, preventing full-route duplication,
 * skipping consecutive duplicate (x, z) points, and capping to MAX_ROUTE_PATH_POINTS.
 */
export function mergeRoutePaths(existingPath, incomingPoints) {
  const base = sanitizeRoutePoints(existingPath);
  const next = sanitizeRoutePoints(incomingPoints);
  if (next.length === 0) {
    const cleanedBase = cleanRoutePoints(base);
    return cleanedBase.length > MAX_ROUTE_PATH_POINTS
      ? cleanedBase.slice(-MAX_ROUTE_PATH_POINTS)
      : cleanedBase;
  }
  if (base.length === 0) {
    const cleanedNext = cleanRoutePoints(next);
    return cleanedNext.length > MAX_ROUTE_PATH_POINTS
      ? cleanedNext.slice(-MAX_ROUTE_PATH_POINTS)
      : cleanedNext;
  }

  // If `next` starts at the exact same origin prefix as `base`, `next` is a full route
  // snapshot (not an incremental delta) — replace instead of appending to prevent Finish->Start loops.
  if (
    base.length >= 2 &&
    next.length >= 2 &&
    Math.hypot(next[0].x - base[0].x, next[0].z - base[0].z) <= 50 &&
    Math.hypot(next[1].x - base[1].x, next[1].z - base[1].z) <= 50
  ) {
    const chosen = next.length >= base.length ? next : base;
    const cleaned = cleanRoutePoints(chosen);
    return cleaned.length > MAX_ROUTE_PATH_POINTS
      ? cleaned.slice(-MAX_ROUTE_PATH_POINTS)
      : cleaned;
  }

  const combined = base.slice();
  for (const pt of next) {
    const prev = combined.length > 0 ? combined[combined.length - 1] : null;
    if (prev && prev.x === pt.x && prev.z === pt.z) continue;
    combined.push(pt);
  }
  const cleaned = cleanRoutePoints(combined);
  if (cleaned.length > MAX_ROUTE_PATH_POINTS) {
    return cleaned.slice(-MAX_ROUTE_PATH_POINTS);
  }
  return cleaned;
}

/**
 * Monotonically merges `speedCompliance` objects using one-way anti-cheat latches.
 * Once `sustainedRaceMiles` or `sustainedInvalidStats` becomes true, it can NEVER be reverted.
 */
export function mergeSpeedComplianceMonotonic(prevSc, nextSc) {
  if (!prevSc && !nextSc) return null;
  const p = prevSc && typeof prevSc === "object" ? prevSc : {};
  const n = nextSc && typeof nextSc === "object" ? nextSc : {};

  return {
    sustainedRaceMiles: Boolean(p.sustainedRaceMiles || n.sustainedRaceMiles),
    sustainedInvalidStats: Boolean(p.sustainedInvalidStats || n.sustainedInvalidStats),
    maxRaceStreakSec: Math.max(Number(p.maxRaceStreakSec || 0), Number(n.maxRaceStreakSec || 0)),
    maxInvalidStreakSec: Math.max(
      Number(p.maxInvalidStreakSec || 0),
      Number(n.maxInvalidStreakSec || 0)
    ),
    totalOverRaceSec: Math.max(Number(p.totalOverRaceSec || 0), Number(n.totalOverRaceSec || 0)),
    totalOverInvalidSec: Math.max(
      Number(p.totalOverInvalidSec || 0),
      Number(n.totalOverInvalidSec || 0)
    ),
    // Server-side independent live speed monitor internal fields (preserved across merges)
    ...(p._srvRaceStartMs !== undefined ? { _srvRaceStartMs: p._srvRaceStartMs } : {}),
    ...(p._srvInvalidStartMs !== undefined ? { _srvInvalidStartMs: p._srvInvalidStartMs } : {}),
    ...(p._srvLastSampleMs !== undefined ? { _srvLastSampleMs: p._srvLastSampleMs } : {}),
  };
}

/**
 * Strips internal `_srv*` tracking properties before returning or storing `speedCompliance` in MongoDB.
 */
export function cleanPublicSpeedCompliance(sc) {
  if (!sc || typeof sc !== "object") return null;
  return {
    sustainedRaceMiles: Boolean(sc.sustainedRaceMiles),
    sustainedInvalidStats: Boolean(sc.sustainedInvalidStats),
    maxRaceStreakSec: Math.round(Number(sc.maxRaceStreakSec || 0) * 10) / 10,
    maxInvalidStreakSec: Math.round(Number(sc.maxInvalidStreakSec || 0) * 10) / 10,
    totalOverRaceSec: Math.round(Number(sc.totalOverRaceSec || 0) * 10) / 10,
    totalOverInvalidSec: Math.round(Number(sc.totalOverInvalidSec || 0) * 10) / 10,
  };
}

/**
 * Monotonically merges traffic fines so previously recorded fines can never be removed by client tampering.
 * Preserves repeated identical offences (e.g. two speeding tickets of the same amount).
 */
export function mergeFinesMonotonic(prevFines, incomingFines) {
  const prev = Array.isArray(prevFines) ? prevFines.filter((f) => f && Number(f.amount || 0) > 0) : [];
  const next = Array.isArray(incomingFines) ? incomingFines.filter((f) => f && Number(f.amount || 0) > 0) : [];

  if (prev.length === 0) return next;
  if (next.length === 0) return prev;

  const groupByOffence = (arr) => {
    const map = new Map();
    for (const item of arr) {
      const key = String(item.offence || "police_fine");
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({ offence: key, amount: Number(item.amount || 0) });
    }
    return map;
  };

  const prevMap = groupByOffence(prev);
  const nextMap = groupByOffence(next);
  const merged = [];
  const allKeys = new Set([...prevMap.keys(), ...nextMap.keys()]);

  for (const key of allKeys) {
    const pList = prevMap.get(key) || [];
    const nList = nextMap.get(key) || [];
    const pSum = pList.reduce((acc, f) => acc + f.amount, 0);
    const nSum = nList.reduce((acc, f) => acc + f.amount, 0);

    // Choose whichever list has greater total fine amount (or more offences if equal)
    if (nSum > pSum || (nSum === pSum && nList.length >= pList.length)) {
      merged.push(...nList);
    } else {
      merged.push(...pList);
    }
  }
  return merged;
}

/**
 * Monotonically merges G-Force comfort telemetry so harsh maneuvers cannot be erased across restarts.
 */
function mergeComfortMonotonic(prevComfort, incComfort) {
  if (!prevComfort && !incComfort) return null;
  const p = prevComfort && typeof prevComfort === "object" ? prevComfort : {};
  const n = incComfort && typeof incComfort === "object" ? incComfort : {};

  const pScore = Number(p.comfortScore ?? p.score ?? 100);
  const nScore = Number(n.comfortScore ?? n.score ?? 100);
  const minScore = Math.max(
    0,
    Math.min(
      100,
      Math.min(
        Number.isFinite(pScore) ? pScore : 100,
        Number.isFinite(nScore) ? nScore : 100
      )
    )
  );
  const roundedScore = Math.round(minScore * 10) / 10;

  return {
    comfortScore: roundedScore,
    score: roundedScore,
    maxLateralG: Math.round(Math.max(Number(p.maxLateralG || 0), Number(n.maxLateralG || 0)) * 100) / 100,
    maxBrakingG: Math.round(Math.max(Number(p.maxBrakingG || 0), Number(n.maxBrakingG || 0)) * 100) / 100,
    harshBrakingCount: Math.max(Number(p.harshBrakingCount || 0), Number(n.harshBrakingCount || 0)),
    sharpTurnCount: Math.max(Number(p.sharpTurnCount || 0), Number(n.sharpTurnCount || 0)),
    hardAccelCount: Math.max(Number(p.hardAccelCount || 0), Number(n.hardAccelCount || 0)),
  };
}

/**
 * Monotonically merges an incoming checkpoint payload into the previous authoritative checkpoint state.
 * Enforces one-way high-water marks (anti-cheat latch) for speed, damage, distance, fuel, fines,
 * hardcore disqualification, and passenger satisfaction floor.
 */
export function mergeCheckpointMonotonic(prevState, incomingPayload, meta = {}) {
  const prev = prevState && typeof prevState === "object" ? prevState : {};
  const inc = incomingPayload && typeof incomingPayload === "object" ? incomingPayload : {};
  const nowIso = meta.nowIso || new Date().toISOString();

  const rawCat = String(
    inc.jobCategory || prev.jobCategory || meta.jobCategory || "truck"
  ).toLowerCase();
  const jobCategory =
    rawCat === "coach" ? "coach" : rawCat === "car" ? "car" : "truck";
  const isCoach = jobCategory === "coach";

  const incomingStops =
    isCoach && Array.isArray(inc.stops) && inc.stops.length > 0
      ? mapJobStops(inc.stops)
      : null;
  const stops = incomingStops || (Array.isArray(prev.stops) ? prev.stops : meta.stops || []);

  const prevSat = Number(prev.passengerSatisfaction ?? 100);
  const incSat =
    inc.passengerSatisfaction !== undefined && inc.passengerSatisfaction !== null
      ? Math.max(0, Math.min(100, Number(inc.passengerSatisfaction)))
      : prevSat;

  const prevMinSat = Number(prev.minPassengerSatisfaction ?? prevSat ?? 100);
  const incMinCandidate =
    inc.minPassengerSatisfaction !== undefined && inc.minPassengerSatisfaction !== null
      ? Math.max(0, Math.min(100, Number(inc.minPassengerSatisfaction)))
      : incSat;
  const minPassengerSatisfaction = Math.max(0, Math.min(100, Math.min(prevMinSat, incMinCandidate)));

  const hardcoreDisqualified = Boolean(
    prev.hardcoreDisqualified ||
      inc.hardcoreDisqualified ||
      inc.hardcoreDisqualifiedDuringTrip ||
      meta.hardcoreDisqualified
  );
  const hardcoreDisqualifyReason =
    prev.hardcoreDisqualifyReason ||
    inc.hardcoreDisqualifyReason ||
    meta.hardcoreDisqualifyReason ||
    (hardcoreDisqualified ? "Disqualified during driving" : "");

  const incomingRoutePoints = Array.isArray(inc.newRoutePoints)
    ? inc.newRoutePoints
    : Array.isArray(inc.routePath)
    ? inc.routePath
    : [];

  const mergedRoutePath = mergeRoutePaths(prev.routePath || [], incomingRoutePoints);

  return {
    jobId: String(meta.jobId || prev.jobId || inc.jobId || ""),
    driverId: String(meta.driverId || prev.driverId || ""),
    gameId: String(meta.gameId || prev.gameId || "1"),
    jobCategory,
    currentStage: Math.max(
      Number(prev.currentStage ?? 0),
      Number(inc.currentStage ?? prev.currentStage ?? 0)
    ),
    stops,
    passengerSatisfaction: incSat,
    minPassengerSatisfaction,
    averageSpeedKmh: Math.round(
      Number(inc.averageSpeedKmh ?? prev.averageSpeedKmh ?? 0)
    ),
    speedCompliance: mergeSpeedComplianceMonotonic(prev.speedCompliance, inc.speedCompliance),
    comfort: mergeComfortMonotonic(prev.comfort, inc.comfort),
    drivenDistanceKm: Math.max(
      0,
      Number(prev.drivenDistanceKm || 0),
      Number(inc.drivenDistanceKm ?? inc.distanceKm ?? 0)
    ),
    fuelUsedLiters: Math.max(
      0,
      Number(prev.fuelUsedLiters || 0),
      Number(inc.fuelUsedLiters ?? inc.fuelUsedL ?? 0)
    ),
    maxSpeedKmh: Math.max(
      0,
      Number(prev.maxSpeedKmh || 0),
      Number(inc.maxSpeedKmh || 0)
    ),
    fines: mergeFinesMonotonic(prev.fines, inc.fines),
    accumVehicleDamage: Math.max(
      0,
      Number(prev.accumVehicleDamage || 0),
      Number(inc.accumVehicleDamage || 0)
    ),
    accumTrailerDamage: Math.max(
      0,
      Number(prev.accumTrailerDamage || 0),
      Number(inc.accumTrailerDamage || 0)
    ),
    accumCargoDamage: Math.max(
      0,
      Number(prev.accumCargoDamage || 0),
      Number(inc.accumCargoDamage || 0)
    ),
    durationSeconds: Math.max(
      0,
      Math.round(Number(prev.durationSeconds || 0)),
      Math.round(Number(inc.durationSeconds || 0))
    ),
    lastPosX: Number(inc.lastPosX ?? prev.lastPosX ?? 0),
    lastPosY: Number(inc.lastPosY ?? prev.lastPosY ?? 0),
    lastPosZ: Number(inc.lastPosZ ?? prev.lastPosZ ?? 0),
    hardcoreDisqualified,
    hardcoreDisqualifyReason,
    routePath: mergedRoutePath,
    startedAtMs: Number(prev.startedAtMs || meta.startedAtMs || Date.now()),
    lastMongoBackupAt: Number(prev.lastMongoBackupAt || meta.lastMongoBackupAt || 0),
    savedAt: nowIso,
  };
}

/**
 * Independent server-side speed cooldown evaluator executed on every `/api/tracker/telemetry/live` ping.
 * Prevents client-side tampering from bypassing Race Miles (20s grace) or Invalid Stats (10s grace).
 */
export function evaluateServerLiveSpeedSample(
  prevState,
  { speedKmh = 0, gameId = "1", jobCategory = "truck", isPaused = false, nowMs = Date.now() }
) {
  const prev = prevState && typeof prevState === "object" ? { ...prevState } : {};
  const spd = Math.max(0, Number(speedKmh || 0));
  const rawCat = String(jobCategory || prev.jobCategory || "truck").toLowerCase();
  const isCoach = rawCat === "coach";
  const isCar = rawCat === "car";
  const isAts = String(gameId || prev.gameId || "1") === "2";

  const raceLimit = isCar ? 140 : isCoach ? 110 : isAts ? 130 : 100;
  const invalidLimit = 180;

  const sc = mergeSpeedComplianceMonotonic(prev.speedCompliance, null) || {
    sustainedRaceMiles: false,
    sustainedInvalidStats: false,
    maxRaceStreakSec: 0,
    maxInvalidStreakSec: 0,
    totalOverRaceSec: 0,
    totalOverInvalidSec: 0,
  };

  const prevSampleMs = Number(sc._srvLastSampleMs || 0);
  const deltaSec = prevSampleMs > 0 ? Math.max(0, (nowMs - prevSampleMs) / 1000) : 0;
  const gapTooLarge = prevSampleMs > 0 && deltaSec > 30;

  if (!isPaused) {
    if (spd > raceLimit) {
      if (!sc._srvRaceStartMs || gapTooLarge) {
        sc._srvRaceStartMs = nowMs;
      } else {
        const streakSec = (nowMs - sc._srvRaceStartMs) / 1000;
        sc.maxRaceStreakSec = Math.max(sc.maxRaceStreakSec, streakSec);
        sc.totalOverRaceSec += deltaSec;
        if (streakSec >= 20) {
          sc.sustainedRaceMiles = true;
        }
      }
    } else {
      sc._srvRaceStartMs = null;
    }

    if (spd > invalidLimit) {
      if (!sc._srvInvalidStartMs || gapTooLarge) {
        sc._srvInvalidStartMs = nowMs;
      } else {
        const streakSec = (nowMs - sc._srvInvalidStartMs) / 1000;
        sc.maxInvalidStreakSec = Math.max(sc.maxInvalidStreakSec, streakSec);
        sc.totalOverInvalidSec += deltaSec;
        if (streakSec >= 10) {
          sc.sustainedInvalidStats = true;
        }
      }
    } else {
      sc._srvInvalidStartMs = null;
    }
  }

  sc._srvLastSampleMs = nowMs;

  return {
    ...prev,
    maxSpeedKmh: Math.max(Number(prev.maxSpeedKmh || 0), spd),
    speedCompliance: sc,
  };
}

function mapGameName(gameId) {
  const g = String(gameId || "").toLowerCase();
  if (g === "2" || g === "ats" || g === "amtrucks" || g.includes("american")) {
    return "American Truck Simulator";
  }
  return "Euro Truck Simulator 2";
}

function normalizeGameId(gameId) {
  const g = String(gameId || "").toLowerCase();
  if (g === "2" || g === "ats" || g === "amtrucks" || g.includes("american")) {
    return "2";
  }
  return "1";
}

/**
 * Classifies trip speed into Real Miles, Race Miles, Invalid Stats (including Coaches & ATS Road Trip).
 * Honors 20s Race Miles / 10s Invalid Stats cooldown flags from NismaraTracker when provided:
 * - Truck ETS2:     Real <= 100 km/h, Race > 100 km/h (>20s), Invalid > 180 km/h (>10s)
 * - Truck ATS:      Real <= 130 km/h, Race > 130 km/h (>20s), Invalid > 180 km/h (>10s)
 * - Coaches:        Real <= 110 km/h, Race > 110 km/h (>20s), Invalid > 180 km/h (>10s)
 * - Road Trip ATS:  Real <= 140 km/h (87 mph), Race > 140 km/h (>20s), Invalid > 180 km/h (112 mph, >10s)
 */
export function getSpeedCategory(
  maxSpeedKmh,
  gameId,
  jobCategory = "truck",
  speedCompliance = null
) {
  const cat = String(jobCategory || "truck").toLowerCase();
  const isCoach = cat === "coach";
  const isCar = cat === "car";
  const realLabel = isCar
    ? "Road Trip Real Miles"
    : isCoach
    ? "Coaches Real Miles"
    : "Real Miles";
  const raceLabel = isCar
    ? "Road Trip Race Miles"
    : isCoach
    ? "Coaches Race Miles"
    : "Race Miles";

  if (speedCompliance && typeof speedCompliance === "object") {
    if (Boolean(speedCompliance.sustainedInvalidStats)) {
      return "Invalid Stats";
    }
    if (Boolean(speedCompliance.sustainedRaceMiles)) {
      return raceLabel;
    }
    return realLabel;
  }

  const isAts =
    !isCoach &&
    !isCar &&
    (String(gameId) === "2" ||
      String(gameId).toLowerCase() === "ats" ||
      String(gameId).toLowerCase() === "amtrucks");
  const realLimit = isCar ? 140.0 : isCoach ? 110.0 : isAts ? 130.0 : 100.0;
  const invalidLimit = 180.0;

  if (maxSpeedKmh > invalidLimit) {
    return "Invalid Stats";
  }
  if (maxSpeedKmh > realLimit) {
    return raceLabel;
  }
  return realLabel;
}

function normalizeGameMode(serverMode) {
  const s = String(serverMode || "sp").toLowerCase();
  if (s.includes("truckersmp") || s === "tmp") return "truckersmp";
  if (s.includes("haulmp")) return "haulmp";
  return "sp";
}

function formatMarketType(rawMarket, isCoach = false, isCar = false) {
  if (!rawMarket || typeof rawMarket !== "string") {
    return isCoach ? "Bus Company Job" : isCar ? "Dispatch Job" : "Freight Market";
  }
  const low = rawMarket.toLowerCase();
  if (low === "bus_company_job" || low === "bus company job" || low === "company_job") {
    return "Bus Company Job";
  }
  if (low === "bus_tourist_job" || low === "bus tourist job" || low === "tourist_job") {
    return "Bus Tourist Job";
  }
  if (low === "bus_quick_job" || low === "bus quick job") {
    return "Bus Quick Job";
  }
  if (low === "dispatch_job" || low === "dispatch job") {
    return "Dispatch Job";
  }
  if (low === "car_quick_job" || low === "car quick job") {
    return "Car Quick Job";
  }
  if (low === "quick_job" || low === "quick job") {
    return isCoach ? "Bus Quick Job" : isCar ? "Car Quick Job" : "Quick Job";
  }
  if (low === "freight_market" || low === "freight market") return "Freight Market";
  if (low === "cargo_market" || low === "cargo market") return "Cargo Market";
  if (low === "external_contracts" || low === "external contracts") return "External Contracts";
  if (low === "external_market" || low === "external market") return "External Market";
  return rawMarket
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function formatOffenceName(offence) {
  if (!offence || typeof offence !== "string") return "Tidak diketahui";
  const map = {
    red_signal: "Melanggar lampu merah",
    no_lights: "Lampu tidak dinyalakan",
    speeding: "Melampaui batas kecepatan",
    parking: "Parkir tidak benar",
    overload: "Kelebihan muatan",
    overtaking: "Menyalip sembarangan",
    fatigue: "Mengemudi dalam keadaan lelah",
    crash: "Kecelakaan lalu lintas",
    late_delivery: "Pengiriman terlambat",
    toll_violation: "Pelanggaran tol",
    police_fine: "Ditilang polisi",
    wrong_way: "Salah lajur jalan",
  };
  if (map[offence]) return map[offence];
  return offence
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function calcVehiclePenaltySp(dmg) {
  if (dmg < 11) return 0;
  return 1 + Math.floor((dmg - 10) / 5);
}

function calcTrailerPenaltySp(dmg) {
  if (dmg < 8) return 0;
  return 1 + Math.floor((dmg - 7) / 7);
}

function calcCargoPenaltySp(dmg) {
  if (dmg < 6) return 0;
  return 1 + Math.floor((dmg - 5) / 5);
}

function calcTmpMpPenalty(dmg, step) {
  if (dmg < step) return 0;
  return Math.floor(dmg / step);
}

function calcDistancePenalty(distanceKm) {
  if (distanceKm < 151) return 1;
  return 0;
}

function calcSpeedPenalty(statsType) {
  const low = String(statsType || "").toLowerCase();
  if (low === "invalid stats" || low === "invalid_stats") return 5;
  if (
    low === "race miles" ||
    low === "race_miles" ||
    low === "coaches race miles" ||
    low === "coaches_race_miles" ||
    low.endsWith("race miles") ||
    low.endsWith("_race_miles")
  ) {
    return 2;
  }
  return 0;
}

/**
 * Hardcore Mode Simulation Evaluator, Hardcore Points (HP) & 5-Star Delivery Rating
 * Supports both Freight Truck (9 cvars + mass) and ETS2 Coaches (8 cvars + satisfaction + punctuality).
 */
export function evaluateHardcore(
  payload,
  driverJob,
  km,
  massTons,
  fuelUsedL,
  vehicleDmg,
  trailerDmg,
  cargoDmg,
  statsType,
  durationSec,
  finesCount,
  isRepetitiveRoute,
  options = {}
) {
  const isCoach = Boolean(options.isCoach);
  const isCar = Boolean(options.isCar);
  const noTrailerMode = isCoach || isCar;
  const passengerSatisfaction = Number(options.passengerSatisfaction ?? 100);
  const punctualityRate = Number(options.punctualityRate ?? 100);
  const comfortScore = Math.max(0, Math.min(100, Number(options.comfortScore ?? 100)));
  const coachServiceScore = isCoach
    ? Math.round((0.7 * passengerSatisfaction + 0.3 * comfortScore) * 10) / 10
    : null;
  const harshGForcePenalty = isCoach && comfortScore < 50;
  const isLate = Boolean(payload.isLate);
  const autoParkUsed = Boolean(payload.autoParkUsed);
  const warpDetected = Boolean(payload.warpDetected);
  const hasForbiddenMods = Boolean(payload.hasForbiddenMods);
  const restOverdueMin = Number(payload.restOverdueMinutes || 0);
  const speedingSec = Number(payload.speedingSeconds || 0);
  const hcSettings = payload.hardcoreSettings || {};

  // Check mandatory profile settings at finish (8 for Coach/Road Trip, 9 for Truck)
  const settingsValidAtFinish = Boolean(
    hcSettings.trafficOk &&
      hcSettings.fatigueOk &&
      hcSettings.policeOk &&
      hcSettings.parkingOk &&
      hcSettings.roadEventsOk &&
      hcSettings.rainProbOk &&
      (noTrailerMode || hcSettings.advancedCouplingOk) &&
      hcSettings.fuelSimOk &&
      hcSettings.airBrakeOk
  );

  const reasons = [];

  if (driverJob && driverJob.isHardcoreEligibleAtStart === false) {
    reasons.push(
      driverJob.hardcoreDisqualifyReason ||
        "Not Eligible for Hardcore at Job Start (Settings Incomplete or Mod Active)"
    );
  }

  if (Boolean(payload.hardcoreDisqualifiedDuringTrip)) {
    reasons.push(
      payload.hardcoreMidTripReason ||
        "Hardcore Disqualified During Trip (Settings Tampered or Violation)"
    );
  } else if (driverJob && driverJob.hardcoreDisqualified) {
    reasons.push(
      driverJob.hardcoreDisqualifyReason || "Hardcore Disqualified During Trip"
    );
  }

  if (hasForbiddenMods) reasons.push("Forbidden Mod Detected");
  if (!settingsValidAtFinish) {
    reasons.push(
      noTrailerMode
        ? "Game Profile Settings Incomplete at Finish (8 Required)"
        : "Game Profile Settings Incomplete at Finish (9 Required)"
    );
  }
  if (!noTrailerMode && autoParkUsed) reasons.push("Auto Park / Auto Load Used");
  if (warpDetected) reasons.push("Warping / Speedhack Detected");
  if (km < 250) reasons.push("Distance < 250 km");
  if (!noTrailerMode && massTons <= 0) reasons.push("Cargo Mass is 0");
  if (isCoach && passengerSatisfaction < 60) {
    reasons.push(`Passenger Satisfaction < 60% (${passengerSatisfaction.toFixed(1)}%)`);
  }
  if (fuelUsedL <= 0) reasons.push("Fuel Used is 0");
  const expectedRealLabel = isCar
    ? "Road Trip Real Miles"
    : isCoach
    ? "Coaches Real Miles"
    : "Real Miles";
  if (statsType !== expectedRealLabel) {
    const isAts =
      !isCoach &&
      !isCar &&
      (String(driverJob?.gameId || payload.gameId) === "2" ||
        String(driverJob?.game || "").includes("American"));
    const speedLimitStr = isCar
      ? "87 mph / 140 km/h (20s grace)"
      : isCoach
      ? "110 km/h (20s grace)"
      : isAts
      ? "80 mph / 130 km/h (20s grace)"
      : "100 km/h (20s grace)";
    reasons.push(`Speed exceeded Real Miles (${statsType} > ${speedLimitStr})`);
  }
  if (isRepetitiveRoute) reasons.push("Repetitive Route within 24h");

  let isEligible = reasons.length === 0;

  let distStars = 0;
  if (km >= 1250) distStars = 5;
  else if (km >= 1000) distStars = 4;
  else if (km >= 750) distStars = 3;
  else if (km >= 500) distStars = 2;
  else if (km >= 250) distStars = 1;

  let massStars = 0;
  if (isCoach) {
    if (coachServiceScore >= 95) massStars = 5;
    else if (coachServiceScore >= 88) massStars = 4;
    else if (coachServiceScore >= 78) massStars = 3;
    else if (coachServiceScore >= 65) massStars = 2;
    else if (coachServiceScore >= 50) massStars = 1;
  } else if (isCar) {
    if (comfortScore >= 95) massStars = 5;
    else if (comfortScore >= 85) massStars = 4;
    else if (comfortScore >= 75) massStars = 3;
    else if (comfortScore >= 60) massStars = 2;
    else if (comfortScore >= 45) massStars = 1;
  } else {
    if (massTons >= 30) massStars = 5;
    else if (massTons >= 25) massStars = 4;
    else if (massTons >= 20) massStars = 3;
    else if (massTons >= 15) massStars = 2;
    else if (massTons >= 10) massStars = 1;
  }

  let punctualityStars = 5;
  if (isCoach) {
    if (punctualityRate >= 95) punctualityStars = 5;
    else if (punctualityRate >= 85) punctualityStars = 4;
    else if (punctualityRate >= 70) punctualityStars = 3;
    else if (punctualityRate >= 50) punctualityStars = 2;
    else punctualityStars = 1;
  }

  const maxDmgPct = isCoach
    ? vehicleDmg
    : isCar
    ? Math.max(vehicleDmg, cargoDmg)
    : Math.max(vehicleDmg, trailerDmg, cargoDmg);
  let dmgStars = 0;
  if (maxDmgPct === 0) dmgStars = 5;
  else if (maxDmgPct <= 10) dmgStars = 4;
  else if (maxDmgPct <= 20) dmgStars = 3;
  else if (maxDmgPct <= 30) dmgStars = 2;
  else if (maxDmgPct <= 40) dmgStars = 1;

  const lPer100km = km > 0 ? (fuelUsedL / km) * 100 : isCar ? 12 : 38;
  const idealFuel =
    isCar
      ? 12.0
      : isCoach
      ? 32.0
      : payload.gameId === "2" || payload.gameId === "ats"
      ? 42.0
      : 38.0;
  const fuelStarsRaw = 5.0 - (lPer100km - idealFuel) / idealFuel;
  const fuelStars =
    Math.round(Math.min(5, Math.max(0, fuelStarsRaw)) * 100) / 100;

  let finesStars = 0;
  if (finesCount === 0) finesStars = 5;
  else if (finesCount === 1) finesStars = 4;
  else if (finesCount === 2) finesStars = 3;
  else if (finesCount === 3) finesStars = 2;
  else if (finesCount === 4) finesStars = 1;

  let totalStars =
    Math.round(
      ((distStars + massStars + dmgStars + fuelStars + finesStars) / 5.0) * 100
    ) / 100;

  // Tiered fatigue penalty (in-game rest overdue minutes):
  // <= 30m: 0 | 31-60m: 0 stars, -15% HP | 61-120m: -1 star, -30% HP | >120m: -2 stars, -50% HP
  const restStarPenalty =
    restOverdueMin > 120 ? 2 : restOverdueMin > 60 ? 1 : 0;
  const restHpMult =
    restOverdueMin > 120
      ? 0.5
      : restOverdueMin > 60
      ? 0.7
      : restOverdueMin > 30
      ? 0.85
      : 1.0;

  if (isLate) totalStars = Math.max(0, Math.round((totalStars - 2) * 100) / 100);
  if (restStarPenalty > 0) {
    totalStars = Math.max(0, Math.round((totalStars - restStarPenalty) * 100) / 100);
  }
  if (harshGForcePenalty) {
    totalStars = Math.max(0, Math.round((totalStars - 1) * 100) / 100);
  }
  if (isEligible && totalStars <= 0) {
    isEligible = false;
    reasons.push("Final Hardcore Rating is 0 Stars");
  }
  if (statsType !== expectedRealLabel || !isEligible) {
    totalStars = 0;
  }

  let hp = 0;
  if (isEligible) {
    const distanceBonus = 0.4 * km;
    const secondaryBonus = isCoach
      ? 0.35 * passengerSatisfaction + 0.25 * punctualityRate + 0.15 * comfortScore
      : isCar
      ? 0.15 * comfortScore
      : 0.35 * massTons;
    const fuelCost = 0.4 * lPer100km;
    const damageCost = 1.0 * maxDmgPct;
    const finesCost = 5.0 * finesCount;

    let baseBonus = distanceBonus + secondaryBonus;

    if (isLate) baseBonus *= 0.5;
    if (restHpMult < 1.0) baseBonus *= restHpMult;
    const allowedSpeedingSec = 0.1 * durationSec;
    if (speedingSec > allowedSpeedingSec) {
      const excessMinutes = Math.ceil((speedingSec - allowedSpeedingSec) / 60);
      const speedPenaltyPct = Math.min(1.0, excessMinutes * 0.05);
      baseBonus *= 1.0 - speedPenaltyPct;
    }

    hp = Math.max(0, Math.round(baseBonus - fuelCost - damageCost - finesCost));
  }

  return {
    isEligible,
    disqualifyReason: reasons.join("; "),
    hardcorePoints: hp,
    deliveryRating: {
      distanceStars: distStars,
      massStars: massStars,
      satisfactionStars: isCoach ? massStars : undefined,
      comfortStars: isCar ? massStars : undefined,
      punctualityStars: isCoach ? punctualityStars : undefined,
      damageStars: dmgStars,
      fuelStars: fuelStars,
      finesStars: finesStars,
      totalStars: totalStars,
    },
    hardcoreStats: {
      fuelEconomyL100: Math.round(lPer100km * 10) / 10,
      speedingSeconds: speedingSec,
      restOverdueMinutes: restOverdueMin,
      isLate,
      maxDamagePct: maxDmgPct,
      comfortScore: Math.round(comfortScore * 10) / 10,
      ...(isCoach
        ? {
            passengerSatisfaction,
            punctualityRate,
            coachServiceScore,
            harshGForcePenalty,
          }
        : {}),
    },
  };
}

/**
 * Helper to resolve the driver's matched Fleet document from MongoDB `fleets`
 */
async function resolveDriverFleet(db, user, fleetNumber, vehicleInGameId, gameIdStr) {
  const userFleets = await db
    .collection("fleets")
    .aggregate([
      { $match: { driver: user._id } },
      {
        $lookup: {
          from: "fleetstores",
          localField: "model",
          foreignField: "_id",
          as: "modelInfo",
        },
      },
      { $unwind: { path: "$modelInfo", preserveNullAndEmptyArrays: true } },
    ])
    .toArray();

  if (!userFleets.length) return null;

  // 1. Exact fleetNumber match if provided by NismaraTracker.dll
  if (fleetNumber) {
    const byNum = userFleets.find(
      (f) => f.fleet_number && f.fleet_number.toLowerCase() === String(fleetNumber).toLowerCase()
    );
    if (byNum) return byNum;
  }

  // 2. Match by in_game_id (prioritize status === 'active')
  if (vehicleInGameId) {
    let byId = userFleets.find(
      (f) => f.modelInfo?.in_game_id === vehicleInGameId && f.status === "active"
    );
    if (!byId) {
      byId = userFleets.find((f) => f.modelInfo?.in_game_id === vehicleInGameId);
    }
    if (byId) return byId;

    // 3. Mod Vehicle Fallback
    const isKnownStoreModel = await db
      .collection("fleetstores")
      .findOne({ in_game_id: vehicleInGameId });
    if (!isKnownStoreModel) {
      const genericId =
        gameIdStr === "2" ? "vehicle.generic.mod.ats" : "vehicle.generic.mod.ets2";
      let modFleet = userFleets.find(
        (f) => f.modelInfo?.in_game_id === genericId && f.status === "active"
      );
      if (!modFleet) {
        modFleet = userFleets.find((f) => f.modelInfo?.in_game_id === genericId);
      }
      if (modFleet) return modFleet;
    }
  }

  return null;
}

/**
 * 1. START JOB (`POST /api/tracker/jobs/start`)
 */
export async function processJobStart(db, user, payload) {
  const discordId = String(user.discordId || "");
  const truckyId = String(user.truckyId || "0");
  const gameId = normalizeGameId(payload.gameId);
  const gameName = mapGameName(gameId);
  const gameMode = normalizeGameMode(payload.gameMode);

  const jobCategory = resolveJobCategory({
    jobCategory: payload.jobCategory,
    marketType: payload.marketType,
    cargoId: payload.cargoId,
  });
  const isCoach = jobCategory === "coach";
  const isCar = jobCategory === "car";
  const marketType = formatMarketType(payload.marketType, isCoach, isCar);

  const stops = isCoach ? mapJobStops(payload.stops) : [];
  const totalPassengers = isCoach
    ? calcTotalPassengers(stops) || Math.round(Number(payload.totalPassengers || 0))
    : 0;
  const coachRouteFingerprint = String(payload.coachRouteFingerprint || "");

  const sourceCity = String(payload.sourceCity || stops[0]?.name || "Unknown");
  const destinationCity = String(
    payload.destinationCity || stops[stops.length - 1]?.name || "Unknown"
  );
  const sourceCompany = String(
    payload.sourceCompany || (isCoach ? stops[0]?.typeName || "City" : "Unknown")
  );
  const destinationCompany = String(
    payload.destinationCompany ||
      (isCoach ? stops[stops.length - 1]?.typeName || "City" : "Unknown")
  );
  const cargoId = isCoach ? "Passengers" : String(payload.cargoId || "unknown_cargo");
  const cargoName = isCoach ? "Passengers" : String(payload.cargoName || "Freight Cargo");
  const cargoMassTons = isCoach ? 0 : Math.round(Number(payload.cargoMassTons || 0));
  const plannedDistanceKm = Math.round(Number(payload.plannedDistanceKm || 0));

  const vehicleBrand = String(payload.vehicleBrand || "Unknown");
  const vehicleModel = String(payload.vehicleModel || (isCoach ? "Coach" : "Truck"));
  const vehicleInGameId = String(payload.vehicleInGameId || "");
  const requestedFleetNumber = String(payload.fleetNumber || "");
  const clientJobUuid = String(payload.clientJobUuid || "").trim().slice(0, 64);

  // Idempotency fast-path by clientJobUuid (if client retried /jobs/start)
  if (clientJobUuid) {
    const existingByUuid = await db.collection("jobhistories").findOne({
      guildId: NISMARA_GUILD_ID,
      driverId: discordId,
      clientJobUuid,
    });
    if (existingByUuid) {
      return {
        resumed: true,
        jobId: String(existingByUuid.jobId),
        clientJobUuid,
        gameId: String(existingByUuid.gameId || gameId),
        game: existingByUuid.game || gameName,
        jobCategory: existingByUuid.jobCategory || jobCategory,
        totalPassengers: existingByUuid.totalPassengers || totalPassengers,
        stops: existingByUuid.stops || stops,
        lockedCargoPrice: existingByUuid.lockedCargoPrice ?? (isCoach ? 2.0 : 1.5),
        isSpecialContract: Boolean(existingByUuid.isSpecialContract),
        gameMode: existingByUuid.gameMode || gameMode,
        fleetNumber: existingByUuid.fleet_data?.fleet_number || "",
        isHardcoreEligibleAtStart: existingByUuid.isHardcoreEligibleAtStart ?? true,
        hardcoreDisqualified: Boolean(existingByUuid.hardcoreDisqualified),
        hardcoreDisqualifyReason: existingByUuid.hardcoreDisqualifyReason || "",
        checkpoint: existingByUuid.checkpoint || null,
      };
    }
  }

  // Check if driver already has an ONGOING job in this game
  let autoCanceledJob = null;
  const existingOngoing = await db.collection("jobhistories").findOne({
    guildId: NISMARA_GUILD_ID,
    driverId: discordId,
    gameId: gameId,
    jobStatus: "ONGOING",
  });

  if (existingOngoing) {
    const existingIsCoach = existingOngoing.jobCategory === "coach";
    const existingIsTrucky = existingOngoing.tracker !== "Nismara";
    const normStr = (v) => String(v || "").trim().toLowerCase();
    const sameRouteCities =
      normStr(existingOngoing.sourceCity) === normStr(sourceCity) &&
      normStr(existingOngoing.destinationCity) === normStr(destinationCity) &&
      normStr(sourceCity).length > 0;
    const startedAgeMs = Math.abs(
      Date.now() - new Date(existingOngoing.startedAt || existingOngoing.createdAt || 0).getTime()
    );
    const samePlannedDist =
      plannedDistanceKm > 0 &&
      Number(existingOngoing.plannedDistanceKm || 0) > 0 &&
      Math.abs(Number(existingOngoing.plannedDistanceKm) - plannedDistanceKm) <= 10;

    let isSameOngoing = false;

    if (isCoach && existingIsCoach) {
      if (
        coachRouteFingerprint &&
        existingOngoing.coachRouteFingerprint &&
        coachRouteFingerprint === existingOngoing.coachRouteFingerprint
      ) {
        isSameOngoing = true;
      } else {
        const existingStopsLen = Array.isArray(existingOngoing.stops)
          ? existingOngoing.stops.length
          : 0;
        isSameOngoing =
          sameRouteCities &&
          ((existingOngoing.marketType === marketType &&
            existingStopsLen === stops.length &&
            Number(existingOngoing.totalPassengers || 0) === totalPassengers) ||
            (existingIsTrucky && startedAgeMs <= 30 * 60 * 1000));
      }
    } else if (!isCoach && !existingIsCoach) {
      isSameOngoing =
        (sameRouteCities && normStr(existingOngoing.cargoId) === normStr(cargoId)) ||
        // Combo Nismara + Trucky: Trucky created the jobId a few seconds earlier (cargoId/encoding may differ)
        (existingIsTrucky &&
          startedAgeMs <= 30 * 60 * 1000 &&
          (sameRouteCities || samePlannedDist));
    }

    if (isSameOngoing) {
      // If Trucky created this ONGOING job first, adopt its jobId under Nismara Companion
      // so Silvia yields on completion (zero double payout, zero false cancel penalty).
      const adoptSet = {};
      if (existingIsTrucky) {
        adoptSet.tracker = "Nismara";
        adoptSet.adoptedFromTrucky = true;
      }
      if (clientJobUuid && !existingOngoing.clientJobUuid) {
        adoptSet.clientJobUuid = clientJobUuid;
      }
      if (Object.keys(adoptSet).length > 0) {
        adoptSet.updatedAt = new Date();
        await db.collection("jobhistories").updateOne(
          { _id: existingOngoing._id },
          { $set: adoptSet }
        );
        if (existingIsTrucky) {
          console.log(
            `[Job Start] Adopted Trucky ONGOING Job #${existingOngoing.jobId} under Nismara Companion for driver ${discordId}`
          );
        }
      }

      const redisCp = await getJobCheckpointState(existingOngoing.jobId);
      const mergedResumeCp = redisCp
        ? mergeCheckpointMonotonic(
            existingOngoing.checkpoint
              ? { ...existingOngoing.checkpoint, routePath: existingOngoing.routePath || [] }
              : null,
            redisCp,
            {
              jobId: existingOngoing.jobId,
              driverId: discordId,
              gameId: String(existingOngoing.gameId || gameId),
              jobCategory: existingOngoing.jobCategory || jobCategory,
              stops: existingOngoing.stops || stops,
              hardcoreDisqualified: existingOngoing.hardcoreDisqualified,
              hardcoreDisqualifyReason: existingOngoing.hardcoreDisqualifyReason,
            }
          )
        : existingOngoing.checkpoint || null;

      return {
        resumed: true,
        jobId: String(existingOngoing.jobId),
        gameId: String(existingOngoing.gameId || gameId),
        game: existingOngoing.game || gameName,
        jobCategory: existingOngoing.jobCategory || jobCategory,
        totalPassengers: existingOngoing.totalPassengers || totalPassengers,
        stops: mergedResumeCp?.stops?.length ? mergedResumeCp.stops : existingOngoing.stops || stops,
        lockedCargoPrice: existingOngoing.lockedCargoPrice ?? (isCoach ? 2.0 : 1.5),
        isSpecialContract: Boolean(existingOngoing.isSpecialContract),
        gameMode: existingOngoing.gameMode || gameMode,
        isHardcoreEligibleAtStart: existingOngoing.isHardcoreEligibleAtStart ?? true,
        hardcoreDisqualified: Boolean(
          existingOngoing.hardcoreDisqualified || mergedResumeCp?.hardcoreDisqualified
        ),
        hardcoreDisqualifyReason:
          existingOngoing.hardcoreDisqualifyReason ||
          mergedResumeCp?.hardcoreDisqualifyReason ||
          "",
        checkpoint: mergedResumeCp
          ? {
              ...mergedResumeCp,
              speedCompliance: cleanPublicSpeedCompliance(mergedResumeCp.speedCompliance),
              routePath: undefined,
            }
          : null,
      };
    }

    // Otherwise, driver started a NEW job without finishing the previous one -> Cancel old job + Penalty!
    await db.collection("jobhistories").updateOne(
      { _id: existingOngoing._id },
      {
        $set: {
          jobStatus: "CANCELED",
          status: "completed",
          completedAt: new Date(),
          updatedAt: new Date(),
          error: "START_NEW_JOB",
          cancelPenaltyApplied: true,
        },
        $unset: { routePath: "" },
      }
    );
    await deleteJobCheckpointState(existingOngoing.jobId);

    if (!existingOngoing.cancelPenaltyApplied) {
      await db.collection("pointhistories").insertOne({
        guildId: NISMARA_GUILD_ID,
        userId: discordId,
        points: CANCEL_PENALTY_POINTS,
        managerId: SYSTEM_MANAGER_ID,
        type: "add",
        reason: `[Job: ${existingOngoing.jobId}] Cancel Job Penalty (Started new job)`,
        createdAt: new Date(),
      });

      await db.collection("points").findOneAndUpdate(
        { guildId: NISMARA_GUILD_ID, userId: discordId },
        { $inc: { totalPoints: CANCEL_PENALTY_POINTS } },
        { upsert: true }
      );
      autoCanceledJob = {
        jobId: String(existingOngoing.jobId),
        penaltyPoints: CANCEL_PENALTY_POINTS,
      };
    }
  }

  // Generate new sequential auto-increment jobId ("1", "2", "3", ...)
  const jobId = await getNextJobId();
  const gameIdNum = Number(gameId);

  // Lookup or auto-register Cargo & update market demand (Silvia Coach Cargo Key parity)
  const cargoLookupId = isCoach ? getCoachCargoKey({ marketType }) : cargoId;
  let cargo = await db.collection("cargos").findOne({
    in_game_id: cargoLookupId,
    $or: [{ game_id: gameIdNum }, { game_id: gameId }],
  });

  if (!cargo && isCoach) {
    cargo = await db.collection("cargos").findOne({
      in_game_id: "Passengers",
      $or: [{ game_id: gameIdNum }, { game_id: gameId }],
    });
  }

  if (!cargo) {
    const defaultPrice = isCoach ? 2.0 : 1.5;
    const nextCargoId = String(Date.now());
    const newCargoDoc = {
      id: nextCargoId,
      name: isCoach ? marketType : cargoName,
      in_game_id: cargoLookupId,
      game_id: gameIdNum,
      mass: cargoMassTons * 1000,
      volume: 1,
      price_per_km: defaultPrice,
      price_per_km_with_market_change: defaultPrice,
      market_demand: 0,
      job_count: 1,
      enabled: !isCoach,
      category: isCoach ? "coach" : "cargo",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const insertRes = await db.collection("cargos").insertOne(newCargoDoc);
    cargo = { ...newCargoDoc, _id: insertRes.insertedId };
  }

  const lockedCargoPrice =
    cargo.price_per_km_with_market_change ?? cargo.price_per_km ?? (isCoach ? 2.0 : 1.5);

  // Update cargo market demand (-5 per job started, down to -50)
  const oldDemand = cargo.market_demand || 0;
  const newDemand = Math.max(-50, oldDemand - 5);
  const basePrice = cargo.price_per_km || (isCoach ? 2.0 : 1.5);
  const newPriceWithMarket =
    Math.round((basePrice + basePrice * (newDemand / 100)) * 100) / 100;

  if (oldDemand !== newDemand || lockedCargoPrice !== newPriceWithMarket) {
    await db.collection("cargomarkethistories").insertOne({
      cargo_id: cargo._id,
      in_game_id: cargo.in_game_id,
      old_market_demand: oldDemand,
      new_market_demand: newDemand,
      old_price: lockedCargoPrice,
      new_price: newPriceWithMarket,
      timestamp: new Date(),
    });
  }

  await db.collection("cargos").updateOne(
    { _id: cargo._id },
    {
      $inc: { job_count: 1 },
      $set: {
        market_demand: newDemand,
        price_per_km_with_market_change: newPriceWithMarket,
        updatedAt: new Date(),
      },
    }
  );

  // Check Special Contract (Truck vs Coach separated per contractCategory like Silvia)
  let isSpecialContract = false;
  if (isCoach) {
    const activeCoachContract = await db.collection("contracts").findOne({
      guildId: NISMARA_GUILD_ID,
      gameId: gameId,
      contractCategory: "coach",
      isActive: true,
    });
    if (activeCoachContract) {
      const check = matchesCoachContract(
        { sourceCity, destinationCity, marketType },
        stops,
        activeCoachContract
      );
      if (check.matched) {
        isSpecialContract = true;
      }
    }
  } else {
    const activeContract = await db.collection("contracts").findOne({
      guildId: NISMARA_GUILD_ID,
      gameId: gameId,
      isActive: true,
      $or: [{ contractCategory: "truck" }, { contractCategory: { $exists: false } }],
    });

    if (activeContract && activeContract.companyName) {
      const targetCompany = activeContract.companyName.toLowerCase();
      if (
        sourceCompany.toLowerCase() === targetCompany ||
        destinationCompany.toLowerCase() === targetCompany
      ) {
        isSpecialContract = true;
      }
    }
  }

  // Resolve Fleet Data at job start
  const matchedFleet = await resolveDriverFleet(
    db,
    user,
    requestedFleetNumber,
    vehicleInGameId,
    gameId
  );

  const fleetDataObj = matchedFleet
    ? {
        fleet_id: matchedFleet._id,
        fleet_number: matchedFleet.fleet_number || null,
        fleet_name: matchedFleet.modelInfo?.name || matchedFleet.fleet_name || null,
        in_game_id: matchedFleet.modelInfo?.in_game_id || vehicleInGameId || null,
      }
    : {
        fleet_id: null,
        fleet_number: null,
        fleet_name: null,
        in_game_id: null,
      };

  const now = new Date();
  const hcSettings = payload.hardcoreSettings || {};
  const hasForbiddenMods = Boolean(payload.hasForbiddenMods);
  const settingsValidAtStart = Boolean(
    hcSettings.trafficOk &&
      hcSettings.fatigueOk &&
      hcSettings.policeOk &&
      hcSettings.parkingOk &&
      hcSettings.roadEventsOk &&
      hcSettings.rainProbOk &&
      (isCoach || isCar || hcSettings.advancedCouplingOk) &&
      hcSettings.fuelSimOk &&
      hcSettings.airBrakeOk
  );

  const startDisqualifyReasons = [];
  if (hasForbiddenMods) startDisqualifyReasons.push("Forbidden Mod Detected at Job Start");
  if (!settingsValidAtStart) {
    startDisqualifyReasons.push(
      isCoach || isCar
        ? "Game Profile Settings Incomplete at Job Start (8 Required)"
        : "Game Profile Settings Incomplete at Job Start (9 Required)"
    );
  }

  const isHardcoreEligibleAtStart = startDisqualifyReasons.length === 0;

  const newJobDoc = {
    guildId: NISMARA_GUILD_ID,
    jobId: jobId,
    ...(clientJobUuid ? { clientJobUuid } : {}),
    driverId: discordId,
    truckyId: truckyId,
    gameId: gameId,
    tracker: "Nismara",
    status: "ongoing",
    jobStatus: "ONGOING",
    game: gameName,
    gameMode: gameMode,
    marketType: marketType,
    jobCategory: jobCategory,
    totalPassengers: totalPassengers,
    stops: stops,
    coachRouteFingerprint: coachRouteFingerprint || null,
    sourceCity: sourceCity,
    destinationCity: destinationCity,
    sourceCompany: sourceCompany,
    destinationCompany: destinationCompany,
    cargoId: cargoId,
    cargoName: cargoName,
    cargoMass: cargoMassTons,
    plannedDistanceKm: plannedDistanceKm,
    startedAt: now,
    vehicle: {
      brand: vehicleBrand,
      model: vehicleModel,
    },
    fleet_data: fleetDataObj,
    vehicleId: matchedFleet ? String(matchedFleet.id || matchedFleet._id) : null,
    vehicleRentCost: 0,
    rentPricePerKm: 0,
    rentShareRate: 0,
    marketFuelPricePerL: 0,
    isHardcore: false,
    hardcoreRating: 0,
    isHardcoreEligibleAtStart: isHardcoreEligibleAtStart,
    hardcoreDisqualified: !isHardcoreEligibleAtStart,
    hardcoreDisqualifyReason: isHardcoreEligibleAtStart
      ? null
      : startDisqualifyReasons.join("; "),
    hardcoreSettingsAtStart: hcSettings,
    hasForbiddenModsAtStart: hasForbiddenMods,
    lateDelivery: false,
    maxSpeedKmh: 0,
    averageSpeedKmh: 0,
    speeding: false,
    totalSpeedingTime: 0,
    autoPark: false,
    ncCost: {
      rentShare: 0,
    },
    discount: {
      nismaraplus: 0,
      insurance: 0,
      total: 0,
    },
    maintenance_penalty: 0,
    isSpecialContract: isSpecialContract,
    cancelPenaltyApplied: false,
    fines_events: [],
    lockedCargoPrice: lockedCargoPrice,
    createdAt: now,
    updatedAt: now,
    __v: 0,
  };

  await db.collection("jobhistories").insertOne(newJobDoc);

  console.log(
    `[Job Start] Job #${jobId} (${jobCategory}) started by ${user.name} (${discordId}) | ${sourceCity} -> ${destinationCity} | Mode: ${gameMode} | Fleet: ${fleetDataObj.fleet_number || "Rental/None"} | Hardcore at Start: ${isHardcoreEligibleAtStart ? "YES" : "NO (" + startDisqualifyReasons.join("; ") + ")"}`
  );

  // Fire-and-forget Discord DM (Delivery Order / Passenger Manifest PDF) & Special Contract notification
  notifyJobStarted(db, {
    user,
    jobId,
    game: gameName,
    gameMode,
    jobCategory,
    marketType,
    isSpecialContract,
    sourceCity,
    destinationCity,
    sourceCompany,
    destinationCompany,
    cargoName,
    cargoMass: cargoMassTons,
    plannedDistanceKm,
    stops,
    totalPassengers,
    vehicleBrand,
    vehicleModel,
    fleetNumber: fleetDataObj.fleet_number || "",
    startedAt: now,
    isHardcoreEligibleAtStart,
    hardcoreDisqualifyReason: isHardcoreEligibleAtStart ? "" : startDisqualifyReasons.join("; "),
    autoCanceledJob,
  }).catch((err) => console.error("[Discord Notify Start Error]:", err.message));

  return {
    resumed: false,
    jobId: jobId,
    gameId: gameId,
    game: gameName,
    tracker: "Nismara",
    jobCategory: jobCategory,
    totalPassengers: totalPassengers,
    stops: stops,
    lockedCargoPrice: lockedCargoPrice,
    isSpecialContract: isSpecialContract,
    gameMode: gameMode,
    fleetNumber: fleetDataObj.fleet_number || "",
    isHardcoreEligibleAtStart: isHardcoreEligibleAtStart,
    hardcoreDisqualifyReason: isHardcoreEligibleAtStart
      ? ""
      : startDisqualifyReasons.join("; "),
  };
}

/**
 * 2. COMPLETE JOB (`POST /api/tracker/jobs/complete`)
 */
export async function processJobComplete(db, user, payload) {
  const discordId = String(user.discordId || "");
  const gameId = normalizeGameId(payload.gameId);
  const reqJobId = payload.jobId ? String(payload.jobId) : "";
  const clientJobUuid = String(payload.clientJobUuid || "").trim().slice(0, 64);

  // Idempotency fast-path if clientJobUuid already finalized
  if (clientJobUuid) {
    const existingByUuid = await db.collection("jobhistories").findOne({
      guildId: NISMARA_GUILD_ID,
      driverId: discordId,
      clientJobUuid,
      jobStatus: "COMPLETED",
    });
    if (existingByUuid) {
      return {
        alreadySynced: true,
        jobId: String(existingByUuid.jobId),
        tracker: "Nismara",
        jobCategory: existingByUuid.jobCategory || "truck",
        gameId: String(existingByUuid.gameId || gameId),
        game: existingByUuid.game || mapGameName(gameId),
        gameMode: existingByUuid.gameMode || "sp",
        statsType: existingByUuid.statsType || "Real Miles",
        distanceKm: Number(existingByUuid.distanceKm || 0),
        durationSeconds: Number(existingByUuid.durationSeconds || 0),
        revenue: Number(existingByUuid.revenue || 0),
        nc: existingByUuid.nc || {},
        ncCost: existingByUuid.ncCost || {},
        xp: existingByUuid.xp || {},
        penalty: existingByUuid.penalty || {},
        fleetNumber: existingByUuid.fleet_data?.fleet_number || "",
        isHardcore: Boolean(existingByUuid.isHardcore),
        hardcoreEligible: Boolean(existingByUuid.isHardcore),
        hardcorePoints: Number(existingByUuid.hardcorePoints || 0),
        deliveryStars: Number(existingByUuid.hardcoreRating || 0),
        hardcoreDisqualifyReason: existingByUuid.hardcoreDisqualifyReason || "",
      };
    }
  }

  // Find target ONGOING job (by clientJobUuid, jobId, or latest ONGOING job for this driver + gameId)
  const filter = {
    guildId: NISMARA_GUILD_ID,
    driverId: discordId,
    gameId: gameId,
    jobStatus: "ONGOING",
  };
  if (clientJobUuid) {
    filter.clientJobUuid = clientJobUuid;
  } else if (reqJobId) {
    filter.jobId = reqJobId;
  }

  const lockId = `tracker-${process.pid}-${Date.now()}`;
  const now = new Date();
  const lockExpiry = new Date(Date.now() - 5 * 60 * 1000);

  let jobLockResult = await db.collection("jobhistories").findOneAndUpdate(
    {
      ...filter,
      $or: [
        { status: "ongoing" },
        { status: "failed" },
        { status: "processing", lockedAt: { $lt: lockExpiry } },
      ],
    },
    {
      $set: {
        status: "processing",
        lockId: lockId,
        lockedAt: now,
      },
    },
    { returnDocument: "after", sort: { createdAt: -1 } }
  );

  // Fallback if clientJobUuid was not stamped on an older ONGOING doc
  if (!(jobLockResult?.value || jobLockResult) && clientJobUuid && reqJobId) {
    jobLockResult = await db.collection("jobhistories").findOneAndUpdate(
      {
        guildId: NISMARA_GUILD_ID,
        driverId: discordId,
        gameId: gameId,
        jobId: reqJobId,
        jobStatus: "ONGOING",
        $or: [
          { status: "ongoing" },
          { status: "failed" },
          { status: "processing", lockedAt: { $lt: lockExpiry } },
        ],
      },
      {
        $set: {
          status: "processing",
          lockId: lockId,
          lockedAt: now,
          clientJobUuid,
        },
      },
      { returnDocument: "after", sort: { createdAt: -1 } }
    );
  }

  const driverJob = jobLockResult?.value || jobLockResult;
  if (!driverJob || driverJob.lockId !== lockId) {
    throw new Error("No active ONGOING job found or job is already being processed.");
  }

  return finalizeDriverJob(db, user, driverJob, payload, {
    evaluationDate: now,
    offlineSynced: false,
    syncedAt: null,
  });
}

/**
 * Shared atomic job finalization pipeline used by both `/jobs/complete` (online)
 * and `/jobs/sync-offline` (Local-First Write-Ahead Outbox).
 */
async function finalizeDriverJob(db, user, driverJob, payload, options = {}) {
  const discordId = String(user.discordId || "");
  const truckyId = String(user.truckyId || "0");
  const gameId = normalizeGameId(payload.gameId || driverJob.gameId);
  const gameName = mapGameName(gameId);
  const now = new Date();
  const evalDate = options.evaluationDate instanceof Date && !Number.isNaN(options.evaluationDate.getTime())
    ? options.evaluationDate
    : now;
  const offlineSynced = Boolean(options.offlineSynced);
  const syncedAt = offlineSynced ? options.syncedAt || now : null;

  const jobId = String(driverJob.jobId);
  const gameMode = normalizeGameMode(
    payload.gameMode || driverJob.gameMode || "sp"
  );
  const isMultiplayer = gameMode === "truckersmp" || gameMode === "haulmp";
  const jobCategoryPrelim = resolveJobCategory({
    jobCategory: payload.jobCategory || driverJob.jobCategory,
    marketType: payload.marketType || driverJob.marketType,
    cargoId: driverJob.cargoId,
    statsType: driverJob.statsType,
  });
  const isCoachPrelim = jobCategoryPrelim === "coach";
  const isCarPrelim = jobCategoryPrelim === "car";

  // Merge lightweight ephemeral Redis live-speed monitor (if available) + MongoDB checkpoint
  const liveSpdState = await getLiveSpeedMonitorState(jobId);
  const mongoBaseCp = driverJob.checkpoint
    ? { ...driverJob.checkpoint, routePath: driverJob.routePath || [] }
    : { routePath: driverJob.routePath || [] };
  const authCp = mergeCheckpointMonotonic(
    mongoBaseCp,
    liveSpdState && String(liveSpdState.driverId || "") === discordId
      ? {
          maxSpeedKmh: liveSpdState.maxSpeedKmh || 0,
          speedCompliance: liveSpdState.speedCompliance || null,
        }
      : {},
    {
      jobId,
      driverId: discordId,
      gameId,
      jobCategory: isCoachPrelim ? "coach" : isCarPrelim ? "car" : "truck",
      stops: driverJob.stops || [],
      hardcoreDisqualified: driverJob.hardcoreDisqualified,
      hardcoreDisqualifyReason: driverJob.hardcoreDisqualifyReason,
      startedAtMs: driverJob.startedAt ? new Date(driverJob.startedAt).getTime() : evalDate.getTime(),
    }
  );

  // Ensure downstream evaluateHardcore sees the authoritative latched state
  if (authCp.hardcoreDisqualified) {
    driverJob.hardcoreDisqualified = true;
    driverJob.hardcoreDisqualifyReason =
      driverJob.hardcoreDisqualifyReason || authCp.hardcoreDisqualifyReason || "Disqualified during driving";
  }
  driverJob.checkpoint = authCp;

  const rawDrivenKm = Math.max(
    1,
    Math.round(
      Math.max(
        Number(payload.distanceKm || 0),
        Number(authCp.drivenDistanceKm || 0)
      ) || Number(driverJob.plannedDistanceKm || 1)
    )
  );
  const plannedKm = Math.max(
    0,
    Math.round(Number(driverJob.plannedDistanceKm || payload.plannedDistanceKm || 0))
  );
  const distanceCapMultiplier = Number(process.env.DISTANCE_CAP_MULTIPLIER || 1.25);
  const durationSeconds = Math.max(
    1,
    Math.round(
      Math.max(
        Number(payload.durationSeconds || 0),
        Number(authCp.durationSeconds || 0)
      )
    )
  );
  const elapsedRealSec = Math.max(
    durationSeconds,
    Math.round((evalDate.getTime() - new Date(driverJob.startedAt || evalDate).getTime()) / 1000)
  );
  const maxAllowedKm =
    plannedKm > 0
      ? Math.max(1, Math.round(plannedKm * distanceCapMultiplier))
      : Math.max(100, Math.round(elapsedRealSec * 1.2));
  const km = Math.min(rawDrivenKm, maxAllowedKm);
  const fuelUsedL = Math.max(
    0,
    Number(payload.fuelUsedL ?? 0),
    Number(authCp.fuelUsedLiters ?? 0)
  );
  const maxSpeedKmh = Math.max(
    Number(payload.maxSpeedKmh || 0),
    Number(authCp.maxSpeedKmh || 0)
  );

  // Damage percentages (0 - 100) — monotonic high-water mark so client cannot lower recorded damage
  const chkVehicleDmg = authCp.accumVehicleDamage
    ? Math.round(authCp.accumVehicleDamage * 100)
    : 0;
  const chkTrailerDmg = authCp.accumTrailerDamage
    ? Math.round(authCp.accumTrailerDamage * 100)
    : 0;
  const chkCargoDmg = authCp.accumCargoDamage
    ? Math.round(authCp.accumCargoDamage * 100)
    : 0;

  const vehicleDmg = Math.max(0, Math.round(Number(payload.vehicleDamagePct ?? 0)), chkVehicleDmg);
  const trailerDmg = Math.max(0, Math.round(Number(payload.trailerDamagePct ?? 0)), chkTrailerDmg);
  const cargoDmg = Math.max(0, Math.round(Number(payload.cargoDamagePct ?? 0)), chkCargoDmg);

  // Estimated repair costs for service calculation (matching Trucky scale)
  const rawVehicleDmgCost = Number(payload.vehicleDamageCost ?? vehicleDmg * 250);
  const rawTrailerDmgCost = Number(payload.trailerDamageCost ?? trailerDmg * 180);
  const rawCargoDmgCost = Number(payload.cargoDamageCost ?? cargoDmg * 300);

  const cost = { rent: 0, rentShare: 0, service: 0, fuel: 0, fines: 0, total: 0 };
  const isCoach = isCoachPrelim;
  const isCar = isCarPrelim;
  const jobCategory = isCoach ? "coach" : isCar ? "car" : "truck";

  const rawStops = Array.isArray(payload.stops) && payload.stops.length > 0
    ? payload.stops
    : Array.isArray(authCp.stops) && authCp.stops.length > 0
    ? authCp.stops
    : driverJob.stops;
  const stops = isCoach ? mapJobStops(rawStops) : [];
  const totalPassengers = isCoach
    ? calcTotalPassengers(stops) || Number(payload.totalPassengers || driverJob.totalPassengers || 0)
    : 0;
  const passengerSatisfaction = isCoach
    ? Math.max(0, Math.min(100, Number(payload.passengerSatisfaction ?? authCp.passengerSatisfaction ?? 100)))
    : null;
  const minPassengerSatisfaction = isCoach
    ? Math.max(
        0,
        Math.min(
          100,
          Math.min(
            Number(payload.minPassengerSatisfaction ?? passengerSatisfaction ?? 100),
            Number(authCp.minPassengerSatisfaction ?? 100)
          )
        )
      )
    : null;
  const punctuality = isCoach ? computePunctuality(stops) : null;
  const comfort = mergeComfortMonotonic(authCp.comfort, payload.comfort);
  const comfortScore = comfort ? Number(comfort.comfortScore ?? comfort.score ?? 100) : 100;
  const speedCompliance = cleanPublicSpeedCompliance(
    mergeSpeedComplianceMonotonic(authCp.speedCompliance, payload.speedCompliance)
  );
  const averageSpeedKmh = Math.round(
    Number(payload.averageSpeedKmh ?? authCp.averageSpeedKmh ?? 0)
  );
  const discount = { nismaraplus: 0, insurance: 0, total: 0 };
  const reward = {
    base: 0,
    special: 0,
    specialDrivingScore: 0,
    hardcore: 0,
    event: 0,
    eventDrivingScore: 0,
    userBoost: 0,
    booster: 0,
    nismaraplus: 0,
    truckersmp: 0,
    haulmp: 0,
    total: 0,
  };
  const xp = {
    base: 0,
    special: 0,
    hardcore: 0,
    event: 0,
    booster: 0,
    nismaraplus: 0,
    total: 0,
  };
  const penalty = {
    vehicle: 0,
    trailer: 0,
    cargo: 0,
    speed: 0,
    distance: 0,
    total: 0,
  };

  // =========================================================================
  // 1. EXPENSE CALCULATOR (Service, Discounts, Fleet Wear/Rent, Fuel, Fines)
  // =========================================================================
  const dmgDivisor = isMultiplayer ? 10 : 2;
  const cargoDamageCost = Math.round(rawCargoDmgCost / dmgDivisor) || 0;
  const vehicleDamageCost = Math.round(rawVehicleDmgCost / dmgDivisor) || 0;
  const trailerDamageCost = Math.round(rawTrailerDmgCost / dmgDivisor) || 0;
  cost.service = Math.round(cargoDamageCost + vehicleDamageCost + trailerDamageCost);

  const hasNismaraPlus = Boolean(
    user.nismaraplus?.status &&
      user.nismaraplus?.expiredAt &&
      new Date(user.nismaraplus.expiredAt) > evalDate
  );
  const hasInsurance = Boolean(
    user.insurance?.status &&
      user.insurance?.expiredAt &&
      new Date(user.insurance.expiredAt) > evalDate
  );

  if (hasNismaraPlus) {
    discount.nismaraplus = Math.round(cost.service * 0.3);
  }
  if (hasInsurance) {
    discount.insurance = Math.round(cost.service * 0.3);
  }
  discount.total = Math.round(discount.nismaraplus + discount.insurance);

  if (discount.insurance > 0) {
    await db.collection("insuranceclaimhistories").insertOne({
      guildId: NISMARA_GUILD_ID,
      discordId,
      truckyId,
      jobId,
      realCost: cost.service,
      claimAmount: discount.insurance,
      claimReason: "Insurance Damage Cost",
      createdAt: now,
    });
  }

  // Fleet / Vehicle Rent & Wear Update
  const usedFleet = await resolveDriverFleet(
    db,
    user,
    payload.fleetNumber || driverJob.fleet_data?.fleet_number || "",
    payload.vehicleInGameId || driverJob.fleet_data?.in_game_id || "",
    gameId
  );

  let vehicleStatus = "Rental";
  let rentPricePerKm = 0;
  let isFleetMaintenancePenalty = false;
  let fleetDataObj = driverJob.fleet_data || {
    fleet_id: null,
    fleet_number: null,
    fleet_name: null,
    in_game_id: null,
  };

  if (usedFleet) {
    vehicleStatus = "Owned";
    fleetDataObj = {
      fleet_id: usedFleet._id,
      fleet_number: usedFleet.fleet_number,
      fleet_name: usedFleet.modelInfo?.name || usedFleet.fleet_name,
      in_game_id: usedFleet.modelInfo?.in_game_id || payload.vehicleInGameId || null,
    };

    if (["need_maintenance", "onservice"].includes(usedFleet.status)) {
      isFleetMaintenancePenalty = true;
      rentPricePerKm = 0.5;
      cost.rent = Math.round(km * rentPricePerKm);
    } else if (usedFleet.status === "active") {
      // Wear D1 (Silvia parity): Tires 80k, Brakes 105k, Engine 180k, Transmission 240k km (100%)
      // + Storing Unit v1.7.0 parity: persist `lastLocation` on active owned fleet after completion
      const engineWearAdd = (km / 180000) * 100;
      const tiresWearAdd = (km / 80000) * 100;
      const transWearAdd = (km / 240000) * 100;
      const brakesWearAdd = (km / 105000) * 100;

      const destCityName = driverJob.destinationCity
        ? String(driverJob.destinationCity).trim()
        : null;
      const destCityId = payload.destinationCityId
        ? String(payload.destinationCityId).trim().toLowerCase()
        : null;
      const locationUpdate =
        destCityName && destCityName !== "Unknown"
          ? {
              lastLocation: {
                cityName: destCityName,
                cityInGameId: destCityId,
                country: null,
                dlc: null,
                jobId: String(jobId),
                updatedAt: evalDate,
                source: "job_completed",
              },
            }
          : {};

      await db.collection("fleets").findOneAndUpdate(
        { _id: usedFleet._id, status: "active" },
        [
          {
            $set: {
              ...locationUpdate,
              odometer: { $add: [{ $ifNull: ["$odometer", 0] }, km] },
              "wear.unfix_engine": {
                $min: [100, { $add: [{ $ifNull: ["$wear.unfix_engine", 0] }, engineWearAdd] }],
              },
              "wear.unfix_tires": {
                $min: [100, { $add: [{ $ifNull: ["$wear.unfix_tires", 0] }, tiresWearAdd] }],
              },
              "wear.unfix_transmission": {
                $min: [100, { $add: [{ $ifNull: ["$wear.unfix_transmission", 0] }, transWearAdd] }],
              },
              "wear.unfix_brakes": {
                $min: [100, { $add: [{ $ifNull: ["$wear.unfix_brakes", 0] }, brakesWearAdd] }],
              },
              updatedAt: now,
            },
          },
          {
            $set: {
              maintenance_needed: {
                $or: [
                  { $gte: ["$odometer", { $ifNull: ["$maintenance.engine", 45000] }] },
                  { $gte: ["$odometer", { $ifNull: ["$maintenance.tires", 20000] }] },
                  { $gte: ["$odometer", { $ifNull: ["$maintenance.transmission", 60000] }] },
                  { $gte: ["$odometer", { $ifNull: ["$maintenance.brakes", 35000] }] },
                  { $gte: [{ $ifNull: ["$wear.unfix_engine", 0] }, 100] },
                  { $gte: [{ $ifNull: ["$wear.unfix_tires", 0] }, 100] },
                  { $gte: [{ $ifNull: ["$wear.unfix_transmission", 0] }, 100] },
                  { $gte: [{ $ifNull: ["$wear.unfix_brakes", 0] }, 100] },
                ],
              },
            },
          },
          {
            $set: {
              status: {
                $cond: {
                  if: "$maintenance_needed",
                  then: "need_maintenance",
                  else: "$status",
                },
              },
            },
          },
        ]
      );
    }
  } else if (driverJob.marketType === "Quick Job" || driverJob.marketType === "Bus Quick Job") {
    vehicleStatus = "Rental";
    rentPricePerKm = 0.3;
    cost.rent = Math.round(km * rentPricePerKm);
  } else {
    vehicleStatus = "Company";
    rentPricePerKm = 0.2;
    cost.rent = Math.round(km * rentPricePerKm);
  }

  // Fuel Cost (Atomic deduct from Garage first, buy remainder from Market)
  let marketFuelPricePerL = 0;
  let fuelReport = null;
  if (fuelUsedL > 0) {
    const latestFuelPrice = await db
      .collection("fuelprices")
      .findOne({}, { sort: { timestamp: -1 } });
    if (latestFuelPrice?.price !== undefined && latestFuelPrice?.price !== null) {
      marketFuelPricePerL = Number(latestFuelPrice.price);
    } else {
      const guildSettings = await db
        .collection("guildsettings")
        .findOne({ guildId: NISMARA_GUILD_ID });
      marketFuelPricePerL = Number(guildSettings?.fuelPrice || 0.4);
    }

    let fuelFromGarage = 0;
    let remainingGarageFuel = 0;
    let fuelRemainingNeeded = Math.round(fuelUsedL);

    const beforeGarageRes = await db.collection("garages").findOneAndUpdate(
      {
        $or: [{ discordId }, { userId: user._id }],
        fuelStock: { $gt: 0 },
      },
      [
        {
          $set: {
            fuelStock: {
              $max: [
                0,
                {
                  $subtract: [{ $ifNull: ["$fuelStock", 0] }, fuelRemainingNeeded],
                },
              ],
            },
          },
        },
      ],
      { returnDocument: "before" }
    );
    const beforeGarage =
      beforeGarageRes?.value !== undefined ? beforeGarageRes.value : beforeGarageRes;

    if (beforeGarage && Number(beforeGarage.fuelStock || 0) > 0) {
      const prevStock = Number(beforeGarage.fuelStock || 0);
      fuelFromGarage = Math.min(fuelRemainingNeeded, prevStock);
      remainingGarageFuel = Math.max(0, Math.round(prevStock - fuelFromGarage));
      fuelRemainingNeeded -= fuelFromGarage;

      await db.collection("fuelusagehistories").insertOne({
        discordId,
        jobId,
        source: driverJob.sourceCity,
        destination: driverJob.destinationCity,
        fuelConsumed: fuelFromGarage,
        createdAt: now,
      });
    }

    const fuelBoughtFromMarket = fuelRemainingNeeded;
    cost.fuel = Math.round(fuelBoughtFromMarket * marketFuelPricePerL);
    fuelReport = {
      fuelUsedL,
      fuelFromGarage,
      remainingGarageFuel,
      fuelBoughtFromMarket,
      marketFuelPricePerL,
      fuelCost: cost.fuel,
    };
  }

  // Traffic Fines Cost (`amount / 2`) — merged monotonically with Redis authoritative fines
  const mergedFines = mergeFinesMonotonic(authCp.fines, payload.fines);
  const finesEvents = [];
  if (mergedFines.length > 0) {
    const finesMap = {};
    for (const fine of mergedFines) {
      const offKey = String(fine.offence || "police_fine");
      const adjAmt = Math.round(Number(fine.amount || 0) / 2);
      if (adjAmt > 0) {
        finesMap[offKey] = (finesMap[offKey] || 0) + adjAmt;
        cost.fines += adjAmt;
      }
    }
    for (const [offKey, amt] of Object.entries(finesMap)) {
      finesEvents.push({
        offenceName: formatOffenceName(offKey),
        amount: amt,
      });
    }
  }

  cost.total = Math.max(
    0,
    Math.round(cost.rent + cost.service + cost.fuel + cost.fines - discount.total)
  );

  // =========================================================================
  // 2. SPEED CLASSIFICATION & HARDCORE SIMULATION EVALUATION
  // =========================================================================
  const statsType = getSpeedCategory(maxSpeedKmh, gameId, jobCategory, speedCompliance);

  // Anti-Repetitive Route check (same driver, same source & destination in last 24 hours relative to evalDate)
  const twentyFourHoursAgo = new Date(evalDate.getTime() - 24 * 60 * 60 * 1000);
  const recentJobSameRoute = await db.collection("jobhistories").findOne(
    {
      _id: { $ne: driverJob._id },
      driverId: discordId,
      sourceCity: driverJob.sourceCity,
      destinationCity: driverJob.destinationCity,
      jobCategory: jobCategory,
      status: "completed",
      completedAt: { $gte: twentyFourHoursAgo, $lte: evalDate },
    },
    { projection: { _id: 1 } }
  );
  const isRepetitiveRoute = Boolean(recentJobSameRoute);

  const massTons = isCoach || isCar ? 0 : Number(driverJob.cargoMass || payload.cargoMassTons || 0);
  const finesCount = finesEvents.length;
  const effTrailerDmg = isCoach || isCar ? 0 : trailerDmg;
  const effCargoDmg = isCoach ? 0 : cargoDmg;
  const hcEval = evaluateHardcore(
    payload,
    driverJob,
    km,
    massTons,
    fuelUsedL,
    vehicleDmg,
    effTrailerDmg,
    effCargoDmg,
    statsType,
    durationSeconds,
    finesCount,
    isRepetitiveRoute,
    {
      isCoach,
      isCar,
      passengerSatisfaction: passengerSatisfaction ?? 100,
      punctualityRate: punctuality?.punctualityRate ?? 100,
      comfortScore,
    }
  );

  // =========================================================================
  // REWARD CALCULATOR (NC, Special Contracts, Multi-Event, RentShare & Taxes)
  // =========================================================================
  const cargoPrice = Number(driverJob.lockedCargoPrice || (isCoach ? 2.0 : 1.5));
  const cargoRevenue = Math.round(km * cargoPrice);
  const rewardKm = Math.round(km * 0.2);
  const rewardJob = Math.round(rewardKm + cargoRevenue);

  const scCategoryFilter = isCoach
    ? { contractCategory: "coach" }
    : { $or: [{ contractCategory: "truck" }, { contractCategory: { $exists: false } }] };

  const activeContractDoc = await db.collection("contracts").findOne({
    guildId: NISMARA_GUILD_ID,
    gameId: gameId,
    isActive: true,
    ...scCategoryFilter,
  });

  let isSpecialContract = Boolean(driverJob.isSpecialContract);
  if (isCoach && activeContractDoc) {
    if (!isSpecialContract) {
      const check = matchesCoachContract(
        {
          sourceCity: driverJob.sourceCity,
          destinationCity: driverJob.destinationCity,
          marketType: driverJob.marketType,
        },
        stops,
        activeContractDoc
      );
      if (check.matched) isSpecialContract = true;
    }
    const minPax = Number(activeContractDoc.minPassengers || 0);
    if (isSpecialContract && minPax > 0 && totalPassengers < minPax) {
      isSpecialContract = false;
    }
  }

  let specialContractMeta = null;
  if (isSpecialContract) {
    // Silvia v1.5.1 + v1.6.1 parity: Special Contract 2x + separated Driving Score Grade A/S bonus
    const dsBonus = activeContractDoc?.drivingScoreBonus || {};
    const bonusEnabled = dsBonus.enabled !== undefined ? Boolean(dsBonus.enabled) : true;
    const requireRealMiles =
      dsBonus.requireRealMiles !== undefined ? Boolean(dsBonus.requireRealMiles) : true;
    const gradeABonus = Math.max(0, Number(dsBonus.gradeABonus ?? 0.1));
    const gradeSBonus = Math.max(0, Number(dsBonus.gradeSBonus ?? 0.2));

    const isRealMiles = isRealMilesStatsType(statsType);
    const isRankedActive = user.drivingScore?.status === "active";
    const driverGrade = isRankedActive
      ? String(user.drivingScore?.grade || "").toUpperCase()
      : null;

    let extraMultiplier = 0;
    let appliedGrade = null;
    let forfeitedByRaceMiles = false;
    let forfeitedGrade = null;

    const potentialBonus =
      driverGrade === "S" ? gradeSBonus : driverGrade === "A" ? gradeABonus : 0;

    if (bonusEnabled && potentialBonus > 0) {
      if (requireRealMiles && !isRealMiles) {
        forfeitedByRaceMiles = true;
        forfeitedGrade = driverGrade;
      } else {
        extraMultiplier = potentialBonus;
        appliedGrade = driverGrade;
      }
    }

    const baseMultiplier = 2;
    const totalMultiplier = Number((baseMultiplier + extraMultiplier).toFixed(4));
    const baseSpecialAmount = Math.round(rewardJob * baseMultiplier);
    const totalSpecialAmount = Math.round(rewardJob * totalMultiplier);
    const gradeBonusAmount = Math.max(0, totalSpecialAmount - baseSpecialAmount);

    reward.special = baseSpecialAmount;
    reward.specialDrivingScore = gradeBonusAmount;
    specialContractMeta = {
      contractName: activeContractDoc?.contractName || null,
      baseMultiplier,
      extraMultiplier,
      totalMultiplier,
      appliedGrade,
      forfeitedByRaceMiles,
      forfeitedGrade,
      baseSpecialAmount,
      gradeBonusAmount,
    };

    await db.collection("specialcontracthistories").insertOne({
      guildId: NISMARA_GUILD_ID,
      driverId: discordId,
      jobId,
      gameId,
      contractCategory: jobCategory,
      destination: isCoach ? driverJob.destinationCity : driverJob.destinationCompany,
      source: isCoach ? driverJob.sourceCity : driverJob.sourceCompany,
      distanceKm: km,
      ncEarned: totalSpecialAmount,
      revenue: Number(payload.inGameRevenue || 0),
      cargoName: isCoach ? driverJob.marketType : driverJob.cargoName,
      cargoMass: isCoach ? 0 : driverJob.cargoMass,
      totalPassengers: isCoach ? totalPassengers : 0,
      rating: hcEval.deliveryRating.totalStars,
      completedAt: now,
    });
  } else {
    reward.base = Math.round(rewardJob);
  }

  // Hardcore Bonus calculation (Silvia parity: >=4 -> 1.0, >=3 -> 0.6, >=2 -> 0.4, else 0.2)
  const isHardcore = hcEval.isEligible;
  const hardcoreRating = hcEval.deliveryRating.totalStars;
  if (isHardcore) {
    let bonusMult = 0.2;
    if (hardcoreRating >= 4) bonusMult = 1.0;
    else if (hardcoreRating >= 3) bonusMult = 0.6;
    else if (hardcoreRating >= 2) bonusMult = 0.4;
    reward.hardcore = Math.round(rewardJob * bonusMult);
  }

  // Active NC Event Multiplier (evaluated against original `evalDate` so offline sync cannot hoard jobs into a future event)
  const eventFilter = offlineSynced
    ? {
        guildId: NISMARA_GUILD_ID,
        endAt: { $gt: evalDate },
        $or: [
          { startAt: { $exists: false } },
          { startAt: null },
          { startAt: { $lte: evalDate } },
        ],
      }
    : {
        guildId: NISMARA_GUILD_ID,
        isActive: true,
        endAt: { $gt: evalDate },
        $or: [
          { startAt: { $exists: false } },
          { startAt: null },
          { startAt: { $lte: evalDate } },
        ],
      };
  const activeEvents = await db.collection("ncevents").find(eventFilter).toArray();

  let isActiveEvent = false;
  let eventBoostMeta = null;
  if (activeEvents.length > 0) {
    const evaluation = evaluateNcEventForJob(activeEvents, {
      gameId,
      gameMode,
      isCoach,
      jobCategory,
      statsType,
      drivingScore: user.drivingScore || null,
    });

    if (evaluation) {
      const {
        event: matchedEvent,
        baseMultiplier,
        extraMultiplier,
        totalMultiplier,
        appliedGrade,
        forfeitedByRaceMiles,
        forfeitedGrade,
        gradeBonusAmount: rawGradeBonus,
      } = evaluation;
      isActiveEvent = true;
      const baseEventAmount = Math.round(rewardJob * baseMultiplier);
      const totalEventAmount = Math.round(rewardJob * totalMultiplier);
      const gradeBonusAmount = Math.max(0, totalEventAmount - baseEventAmount);
      reward.event = baseEventAmount;
      reward.eventDrivingScore = gradeBonusAmount;
      eventBoostMeta = {
        eventId: matchedEvent._id,
        eventName: matchedEvent.nameEvent,
        jobCategory: matchedEvent.jobCategory || "all",
        baseMultiplier,
        extraMultiplier,
        totalMultiplier,
        appliedGrade,
        forfeitedByRaceMiles,
        forfeitedGrade,
        baseEventAmount,
        gradeBonusAmount,
      };

      const partUpd = await db.collection("ncevents").updateOne(
        { _id: matchedEvent._id, "participants.discordId": discordId },
        {
          $inc: {
            "participants.$.totalEarned": totalEventAmount,
            "participants.$.jobsCount": 1,
            "participants.$.gradeBonusEarned": gradeBonusAmount,
          },
        }
      );
      if (partUpd.matchedCount === 0) {
        await db.collection("ncevents").updateOne(
          { _id: matchedEvent._id, "participants.discordId": { $ne: discordId } },
          {
            $push: {
              participants: {
                discordId,
                totalEarned: totalEventAmount,
                jobsCount: 1,
                gradeBonusEarned: gradeBonusAmount,
                joinedAt: now,
              },
            },
          }
        );
      }
      void rawGradeBonus;
    }
  }

  // Individual User NC Boost Voucher (evaluated against `evalDate`)
  let userBoostMultiplier = 0;
  if (
    user.ncBoost?.active &&
    user.ncBoost?.expiredAt &&
    new Date(user.ncBoost.expiredAt) > evalDate
  ) {
    userBoostMultiplier = Number(user.ncBoost.multiplier || 0);
    if (userBoostMultiplier > 0) {
      reward.userBoost = Math.round(rewardJob * userBoostMultiplier);
    }
  }

  // Distance Tier Bonus for Booster & Nismara+
  let distTierBonus = 0;
  if (km > 5000) distTierBonus = 600;
  else if (km > 4000) distTierBonus = 500;
  else if (km > 3000) distTierBonus = 400;
  else if (km > 2000) distTierBonus = 300;
  else if (km > 1000) distTierBonus = 200;
  else if (km > 150) distTierBonus = 100;

  const isDriverBooster = await checkIsDiscordBooster(discordId, user.isBooster);
  if (isDriverBooster) {
    reward.booster = Math.round(rewardJob * 0.3 + distTierBonus);
  }
  if (hasNismaraPlus) {
    reward.nismaraplus = Math.round(rewardJob * 0.3 + distTierBonus);
  }

  // TruckersMP & HaulMP Server Bonuses
  if (user.isTmpDriver && gameMode === "truckersmp") {
    const tmpMult =
      vehicleDmg < 11 && trailerDmg < 8 && cargoDmg < 6 ? 1.0 : 0.5;
    reward.truckersmp = Math.round(rewardJob * tmpMult);
  }
  if (user.isHaulmpDriver && gameMode === "haulmp") {
    const haulMult =
      vehicleDmg < 11 && trailerDmg < 8 && cargoDmg < 6 ? 1.0 : 0.5;
    reward.haulmp = Math.round(rewardJob * haulMult);
  }

  // Subtotal & Progressive Tax
  const subTotal = Math.round(
    reward.base +
      reward.special +
      (reward.specialDrivingScore || 0) +
      reward.hardcore +
      reward.event +
      (reward.eventDrivingScore || 0) +
      reward.userBoost +
      reward.truckersmp +
      reward.haulmp
  );

  let taxRate = 0.05;
  if (subTotal >= 30000) taxRate = 0.2;
  else if (subTotal >= 20000) taxRate = 0.15;
  else if (subTotal >= 10000) taxRate = 0.1;
  else if (subTotal >= 5000) taxRate = 0.07;

  const taxAmount = Math.round(subTotal * taxRate);
  const afterTax = subTotal - taxAmount;

  // Vehicle Owner Revenue Share (Silvia parity: Rental 25%, Company 20% of afterTax; Owned 0%)
  let rentShareRate = 0;
  if (vehicleStatus === "Rental") {
    rentShareRate = 0.25;
  } else if (vehicleStatus === "Company") {
    rentShareRate = 0.2;
  }
  cost.rentShare = rentShareRate > 0 ? Math.round(afterTax * rentShareRate) : 0;
  if (cost.rentShare > 0) {
    cost.total = Math.max(
      0,
      Math.round(
        (cost.rent || 0) +
          cost.rentShare +
          (cost.service || 0) +
          (cost.fuel || 0) +
          (cost.fines || 0) -
          (discount.total || 0)
      )
    );
  }

  reward.total = Math.round(afterTax + reward.booster + reward.nismaraplus);

  let maintenancePenaltyAmount = 0;
  if (isFleetMaintenancePenalty) {
    maintenancePenaltyAmount = Math.round(reward.total * 0.5);
    reward.total -= maintenancePenaltyAmount;
  }

  const rewardTotal = Math.round(reward.total - cost.total);

  // =========================================================================
  // 3. PENALTY & XP CALCULATOR
  // =========================================================================
  xp.base = Math.round(km * 0.5);
  xp.hardcore = reward.hardcore > 0 ? Math.round(km * 0.5) : 0;
  xp.special = isSpecialContract ? Math.round(km * 0.3) : 0;
  xp.event = isActiveEvent ? Math.round(km * 0.2) : 0;
  xp.booster = isDriverBooster ? Math.round(km * 0.2) : 0;
  xp.nismaraplus = hasNismaraPlus ? Math.round(km * 0.2) : 0;
  xp.total =
    xp.base +
    xp.hardcore +
    xp.special +
    xp.event +
    xp.booster +
    xp.nismaraplus;

  penalty.distance = calcDistancePenalty(km);
  penalty.speed = calcSpeedPenalty(statsType);

  if (isMultiplayer) {
    penalty.vehicle = calcTmpMpPenalty(vehicleDmg, 21);
    penalty.trailer = isCoach ? 0 : calcTmpMpPenalty(trailerDmg, 15);
    penalty.cargo = isCoach ? 0 : calcTmpMpPenalty(cargoDmg, 11);
  } else {
    penalty.vehicle = calcVehiclePenaltySp(vehicleDmg);
    penalty.trailer = isCoach ? 0 : calcTrailerPenaltySp(trailerDmg);
    penalty.cargo = isCoach ? 0 : calcCargoPenaltySp(cargoDmg);
  }

  penalty.total =
    penalty.vehicle +
    penalty.trailer +
    penalty.cargo +
    penalty.speed +
    penalty.distance;

  let totalPointsBefore = 0;
  let currentPenaltyPoints = 0;
  const existingPointsDoc = await db.collection("points").findOne({
    guildId: NISMARA_GUILD_ID,
    userId: discordId,
  });
  totalPointsBefore = Number(existingPointsDoc?.totalPoints || 0);
  currentPenaltyPoints = totalPointsBefore;

  if (penalty.total > 0) {
    await db.collection("pointhistories").insertOne({
      guildId: NISMARA_GUILD_ID,
      userId: discordId,
      points: penalty.total,
      managerId: SYSTEM_MANAGER_ID,
      type: "add",
      reason: `[Job: ${jobId}] Penalty`,
      createdAt: now,
    });

    const updatedPtsRes = await db.collection("points").findOneAndUpdate(
      { guildId: NISMARA_GUILD_ID, userId: discordId },
      { $inc: { totalPoints: penalty.total } },
      { upsert: true, returnDocument: "after" }
    );
    const updatedPtsDoc = updatedPtsRes?.value || updatedPtsRes;
    currentPenaltyPoints = Number(updatedPtsDoc?.totalPoints ?? totalPointsBefore + penalty.total);
  }

  // =========================================================================
  // 4. DATABASE UPDATER (Currency, CurrencyHistory, JobHistory, Contracts, User XP)
  // =========================================================================
  const updatedCurrencyRes = await db.collection("currencies").findOneAndUpdate(
    { guildId: NISMARA_GUILD_ID, userId: discordId },
    { $inc: { totalNC: rewardTotal } },
    { upsert: true, returnDocument: "after" }
  );
  const newCurrencyDoc = updatedCurrencyRes?.value || updatedCurrencyRes;
  const newTotalNC = newCurrencyDoc?.totalNC ?? 0;

  const historyRecords = [];
  const pushHistory = (amount, type, reason) => {
    if (amount > 0) {
      historyRecords.push({
        guildId: NISMARA_GUILD_ID,
        userId: discordId,
        amount,
        managerId: SYSTEM_MANAGER_ID,
        type,
        reason,
        createdAt: now,
      });
    }
  };

  if (reward.base > 0 || reward.special > 0) {
    let primaryReason = `Standard Job #${jobId}`;
    if (isSpecialContract) {
      if (specialContractMeta?.forfeitedByRaceMiles) {
        primaryReason = `Special Contract (2x, Bonus Driving Score Grade ${specialContractMeta.forfeitedGrade} tidak aktif: Race Miles) - Job #${jobId}`;
      } else {
        primaryReason = `Special Contract (2x) - Job #${jobId}`;
      }
    }
    pushHistory(isSpecialContract ? reward.special : reward.base, "earn", primaryReason);
  }
  if (reward.specialDrivingScore > 0) {
    const scGrade = specialContractMeta?.appliedGrade || "";
    const scExtraPct = Math.round((specialContractMeta?.extraMultiplier || 0) * 100);
    const scGradeLabel = scGrade ? `Grade ${scGrade} (+${scExtraPct}%) ` : "";
    pushHistory(
      reward.specialDrivingScore,
      "earn",
      `Bonus Driving Score ${scGradeLabel}Special Contract - Job #${jobId}`
    );
  }
  pushHistory(reward.hardcore, "earn", `Hardcore mode bonus - Job #${jobId}`);
  if (reward.event > 0) {
    let eventReason = `NC Boost Event bonus - Job #${jobId}`;
    if (eventBoostMeta) {
      const basePct = Math.round(eventBoostMeta.baseMultiplier * 100);
      if (eventBoostMeta.forfeitedByRaceMiles) {
        eventReason = `NC Boost Event (+${basePct}%, Bonus Driving Score Grade ${eventBoostMeta.forfeitedGrade} tidak aktif: Race Miles) - Job #${jobId}`;
      } else {
        eventReason = `NC Boost Event (+${basePct}%) - Job #${jobId}`;
      }
    }
    pushHistory(reward.event, "earn", eventReason);
  }
  if (reward.eventDrivingScore > 0) {
    const evGrade = eventBoostMeta?.appliedGrade || "";
    const evExtraPct = Math.round((eventBoostMeta?.extraMultiplier || 0) * 100);
    const evGradeLabel = evGrade ? `Grade ${evGrade} (+${evExtraPct}%) ` : "";
    pushHistory(
      reward.eventDrivingScore,
      "earn",
      `Bonus Driving Score ${evGradeLabel}NC Boost Event - Job #${jobId}`
    );
  }
  pushHistory(
    reward.userBoost,
    "earn",
    `Personal NC Boost bonus (x${userBoostMultiplier}) - Job #${jobId}`
  );
  pushHistory(reward.booster, "earn", `Server Booster bonus - Job #${jobId}`);
  pushHistory(reward.nismaraplus, "earn", `Nismara Plus bonus - Job #${jobId}`);
  pushHistory(reward.truckersmp, "earn", `TruckersMP bonus - Job #${jobId}`);
  pushHistory(reward.haulmp, "earn", `HaulMP bonus - Job #${jobId}`);
  pushHistory(cost.rent, "spend", `Vehicle Rental Cost - Job #${jobId}`);
  if (cost.rentShare > 0) {
    const sharePct = Math.round((rentShareRate || 0.25) * 100);
    pushHistory(
      cost.rentShare,
      "spend",
      `Vehicle Owner Revenue Share (${sharePct}%) - Job #${jobId}`
    );
  }
  pushHistory(cost.service, "spend", `Vehicle Service Cost - Job #${jobId}`);
  pushHistory(cost.fuel, "spend", `Fuel Cost - Job #${jobId}`);
  pushHistory(cost.fines, "spend", `Traffic Fines Cost - Job #${jobId}`);
  pushHistory(
    maintenancePenaltyAmount,
    "spend",
    `Vehicle Maintenance Penalty - Job #${jobId}`
  );
  pushHistory(
    taxAmount,
    "spend",
    `Income Tax (${(taxRate * 100).toFixed(0)}%) - Job #${jobId}`
  );

  if (historyRecords.length > 0) {
    await db.collection("currencyhistories").insertMany(historyRecords);
  }

  // Finalize `jobhistories` document
  const speedingFlag =
    statsType === "Race Miles" ||
    statsType === "Coaches Race Miles" ||
    statsType === "Road Trip Race Miles" ||
    statsType === "Invalid Stats" ||
    Number(payload.speedingSeconds || 0) > 0;

  const sanitizedIncidents = sanitizeIncidentEvents(payload.incidents);

  // Offload routePath to Cloudflare R2 (`https://routes.nismara.web.id/job/<jobId>`)
  // so MongoDB `jobhistories` stores zero coordinate arrays. Non-fatal if R2 is unavailable.
  const finalRoutePath = (function () {
    const basePath =
      Array.isArray(authCp.routePath) && authCp.routePath.length > 0
        ? authCp.routePath
        : Array.isArray(driverJob.routePath)
        ? driverJob.routePath
        : [];
    const newPoints = Array.isArray(payload.newRoutePoints)
      ? payload.newRoutePoints
      : Array.isArray(payload.routePath)
      ? payload.routePath
      : [];
    return mergeRoutePaths(basePath, newPoints);
  })();

  const routeUpload =
    finalRoutePath.length > 0
      ? await uploadJobRouteToR2({
          jobId,
          gameId,
          points: finalRoutePath,
        })
      : { uploaded: false, routePathUrl: null, pointsCount: 0 };

  const finalVehicleBrand =
    String(payload.vehicleBrand || driverJob.vehicle?.brand || "").trim() || "Unknown";
  const finalVehicleModel =
    String(payload.vehicleModel || driverJob.vehicle?.model || "").trim() ||
    (isCoach ? "Coach" : jobCategory === "car" ? "Car" : "Truck");

  await db.collection("jobhistories").updateOne(
    { _id: driverJob._id },
    {
      $set: {
        tracker: "Nismara",
        ...(offlineSynced ? { offlineSynced: true, syncedAt } : {}),
        gameId: gameId,
        game: gameName,
        gameMode: gameMode,
        statsType: statsType,
        jobCategory: jobCategory,
        vehicle: {
          brand: finalVehicleBrand,
          model: finalVehicleModel,
        },
        totalPassengers: totalPassengers,
        stops: stops,
        ...(isCoach
          ? {
              passengerSatisfaction,
              minPassengerSatisfaction,
              punctuality,
            }
          : {}),
        ...(comfort ? { comfort } : {}),
        ...(speedCompliance ? { speedCompliance } : {}),
        lateDelivery: Boolean(payload.isLate),
        maxSpeedKmh: Math.round(maxSpeedKmh),
        averageSpeedKmh: averageSpeedKmh,
        speeding: speedingFlag,
        totalSpeedingTime: Math.round(Number(payload.speedingSeconds || 0)),
        autoPark: Boolean(payload.autoParkUsed),
        jobStatus: "COMPLETED",
        status: "completed",
        distanceKm: km,
        durationSeconds: durationSeconds,
        fuelUsedL: Math.round(fuelUsedL * 10) / 10,
        revenue: rewardTotal,
        isHardcore: hcEval.isEligible,
        hardcoreRating: hcEval.deliveryRating.totalStars,
        hardcorePoints: hcEval.hardcorePoints,
        isHardcoreEligibleAtStart: driverJob.isHardcoreEligibleAtStart ?? true,
        hardcoreDisqualifiedDuringTrip: Boolean(
          payload.hardcoreDisqualifiedDuringTrip ||
            driverJob.hardcoreDisqualified ||
            driverJob.checkpoint?.hardcoreDisqualified
        ),
        deliveryRating: hcEval.deliveryRating,
        hardcoreDisqualifyReason: hcEval.disqualifyReason,
        hardcoreStats: hcEval.hardcoreStats,
        ...(payload.hardcoreSettings && typeof payload.hardcoreSettings === "object"
          ? { hardcoreSettingsAtFinish: payload.hardcoreSettings }
          : {}),
        hasForbiddenModsAtFinish: Boolean(payload.hasForbiddenMods),
        routePathUrl: routeUpload.uploaded ? routeUpload.routePathUrl : null,
        routePointsCount: routeUpload.pointsCount || 0,
        damage: {
          vehicle: vehicleDmg,
          trailer: effTrailerDmg,
          cargo: effCargoDmg,
        },
        vehicleStatus: vehicleStatus,
        fleet_data: fleetDataObj,
        rentPricePerKm: rentPricePerKm,
        rentShareRate: rentShareRate,
        marketFuelPricePerL: marketFuelPricePerL,
        nc: reward,
        drivingScoreBonusMeta: {
          specialGrade: specialContractMeta?.appliedGrade || null,
          specialPercent: specialContractMeta?.extraMultiplier
            ? Math.round(specialContractMeta.extraMultiplier * 100)
            : 0,
          specialForfeitedGrade: specialContractMeta?.forfeitedByRaceMiles
            ? specialContractMeta.forfeitedGrade || null
            : null,
          eventGrade: eventBoostMeta?.appliedGrade || null,
          eventPercent: eventBoostMeta?.extraMultiplier
            ? Math.round(eventBoostMeta.extraMultiplier * 100)
            : 0,
          eventForfeitedGrade: eventBoostMeta?.forfeitedByRaceMiles
            ? eventBoostMeta.forfeitedGrade || null
            : null,
        },
        ncCost: cost,
        tax: {
          rate: taxRate,
          amount: taxAmount,
        },
        fines_events: finesEvents,
        incidents: sanitizedIncidents,
        discount: discount,
        xp: xp,
        maintenance_penalty: maintenancePenaltyAmount,
        penalty: penalty,
        completedAt: evalDate,
        updatedAt: now,
      },
      $unset: { lockId: "", lockedAt: "", routePath: "" },
    }
  );

  // Clean up ephemeral Redis live speed monitor after final commit to MongoDB Atlas
  await deleteJobCheckpointState(jobId);
  await deleteLiveSpeedMonitorState(jobId);

  // Update Special Contract progress if applicable (Silvia v1.6.1 fair leaderboard parity:
  // use pure Special Contract NC = Base 2x + Driving Score Contract Bonus, excluding Nismara+/Booster/Hardcore/Event)
  if (isSpecialContract) {
    const categoryFilter = isCoach
      ? { contractCategory: "coach" }
      : { $or: [{ contractCategory: "truck" }, { contractCategory: { $exists: false } }] };
    const contractFairNc =
      Number(reward.special || 0) + Number(reward.specialDrivingScore || 0);
    const incPayload = {
      completedContracts: 1,
      totalNCEarned: contractFairNc,
      totalDistance: km,
      totalMass: isCoach ? 0 : driverJob.cargoMass || 0,
      totalPassengers: isCoach ? totalPassengers : 0,
    };
    const upd = await db.collection("contracts").updateOne(
      { guildId: NISMARA_GUILD_ID, gameId: gameId, isActive: true, ...categoryFilter },
      { $inc: incPayload }
    );
    if (upd.matchedCount > 0) {
      const contribUpd = await db.collection("contracts").updateOne(
        {
          guildId: NISMARA_GUILD_ID,
          gameId: gameId,
          isActive: true,
          ...categoryFilter,
          "contributors.driverId": discordId,
        },
        {
          $inc: {
            "contributors.$.jobs": 1,
            "contributors.$.totalNC": contractFairNc,
            "contributors.$.totalDistance": km,
            "contributors.$.totalMass": isCoach ? 0 : driverJob.cargoMass || 0,
            "contributors.$.totalPassengers": isCoach ? totalPassengers : 0,
          },
        }
      );
      if (contribUpd.modifiedCount === 0) {
        await db.collection("contracts").updateOne(
          { guildId: NISMARA_GUILD_ID, gameId: gameId, isActive: true, ...categoryFilter },
          {
            $push: {
              contributors: {
                driverId: discordId,
                jobs: 1,
                totalNC: contractFairNc,
                totalDistance: km,
                totalMass: isCoach ? 0 : driverJob.cargoMass || 0,
                totalPassengers: isCoach ? totalPassengers : 0,
              },
            },
          }
        );
      }
    }
  }

  // Update User XP, Level, and Hardcore Points
  const newUserXp = (user.xp || 0) + xp.total;
  const newUserLevel = Math.floor(Math.sqrt(newUserXp / 500)) + 1;
  const newHardcorePoints = (user.hardcorePoints || 0) + hcEval.hardcorePoints;
  await db.collection("users").updateOne(
    { _id: user._id },
    {
      $set: {
        xp: newUserXp,
        level: newUserLevel,
        hardcorePoints: newHardcorePoints,
        updatedAt: now,
      },
    }
  );

  // Invalidate NextAuth Website session cache & Companion /me cache so XP/Level/NC/Fuel reflect immediately
  await Promise.all([
    deleteCacheKeys([`session:profile:${String(user._id)}`, `session:profile:${discordId}`]),
    invalidateDriverMeCache(String(user._id)),
  ]).catch(() => {});

  // Recalculate Driving Score (Silvia Opsi B Hybrid parity)
  let drivingScore = null;
  try {
    drivingScore = await recalculateAndSaveDrivingScore(db, discordId);
  } catch (dsErr) {
    console.error("[Driving Score Error]:", dsErr.message);
  }

  // Award Season Pass (Nismara Pass) XP via Website internal endpoint
  let seasonPass = null;
  const nismaraSecretApi = String(process.env.NISMARA_SECRET_API || "").trim();
  if (xp.total > 0 && nismaraSecretApi) {
    try {
      const passRes = await fetch(`${WEB_URL}/api/season-pass/add-xp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-bot-secret": nismaraSecretApi,
        },
        body: JSON.stringify({
          discordId,
          xpAmount: xp.total,
          reason: `Job #${jobId} (${km} km)`,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (passRes.ok) {
        const passData = await passRes.json().catch(() => null);
        if (passData?.success && passData?.data) {
          seasonPass = passData.data;
        }
      } else {
        console.warn(`[Season Pass] HTTP ${passRes.status} while awarding XP for Job #${jobId}`);
      }
    } catch (spErr) {
      console.error("[Season Pass Error]:", spErr.message);
    }
  }

  // Storing Unit DM Reminder (Silvia v1.7.0 parity, non-blocking):
  // if this jobId is linked to an in-transit Storing Unit maintenance order, DM the assigned crew
  try {
    const storingOrder = await db.collection("fleetmaintenanceorders").findOne({
      $or: [
        { "storing.truckyJobId": String(jobId) },
        { "storing.jobId": String(jobId) },
      ],
      status: "storing_in_transit",
    });
    if (storingOrder?.storing?.claimedByDiscordId) {
      const crewDiscordId = String(storingOrder.storing.claimedByDiscordId);
      const spk = storingOrder.storing.spkNumber || String(storingOrder._id);
      const dest = storingOrder.storing.dispatchToCity || driverJob.destinationCity || "-";
      await sendUserDM(crewDiscordId, {
        content:
          `Pengiriman Storing **${spk}** (Job \`#${jobId}\` tujuan **${dest}**) telah selesai!\n` +
          `Silakan buka Portal Divisi Storing Unit untuk menekan tombol **Konfirmasi Sudah Sampai**, mencairkan upah Anda, dan memulai pengerjaan servis armada:\n` +
          `${WEB_URL}/dashboard/storing`,
      }).catch(() => {});
    }
  } catch (storingErr) {
    console.error("[Storing Unit DM Reminder Error]:", storingErr.message);
  }

  console.log(
    `[Job Complete] Job #${jobId} (${jobCategory}) COMPLETED by ${user.name} (${discordId}) | ${km} km | Mode: ${gameMode} | Stats: ${statsType} | Net Revenue: ${rewardTotal} NC | XP: +${xp.total} | Hardcore: ${hcEval.isEligible ? "YES (+" + hcEval.hardcorePoints + " HP)" : "NO"}`
  );

  // Fire-and-forget Discord DM (Manifest Job / Passenger Report PDF), Manager Log, Special Contract & SP Warnings
  notifyJobCompleted(db, {
    user,
    jobId,
    game: gameName,
    gameMode,
    jobCategory,
    marketType: driverJob.marketType || (isCoach ? "Bus Company Job" : "Freight Market"),
    isSpecialContract,
    sourceCity: driverJob.sourceCity || "Unknown",
    destinationCity: driverJob.destinationCity || "Unknown",
    sourceCompany: driverJob.sourceCompany || "-",
    destinationCompany: driverJob.destinationCompany || "-",
    cargoName: driverJob.cargoName || (isCoach ? "Passengers" : "Freight Cargo"),
    cargoMass: massTons,
    stops,
    totalPassengers,
    passengerSatisfaction,
    punctualityRate: punctuality?.punctualityRate ?? 100,
    distanceKm: km,
    durationSeconds,
    fuelUsedL,
    maxSpeedKmh,
    averageSpeedKmh,
    statsType,
    lateDelivery: Boolean(payload.isLate),
    vehicleBrand: finalVehicleBrand,
    vehicleModel: finalVehicleModel,
    fleetNumber: fleetDataObj.fleet_number || "",
    vehicleDamagePct: vehicleDmg,
    trailerDamagePct: effTrailerDmg,
    cargoDamagePct: effCargoDmg,
    reward,
    cost,
    discount,
    tax: { rate: taxRate, amount: taxAmount },
    rewardTotal,
    newTotalNC,
    xp,
    penalty,
    finesEvents,
    maintenancePenaltyAmount,
    rentShareRate,
    userBoostMultiplier,
    isHardcore: hcEval.isEligible,
    hardcorePoints: hcEval.hardcorePoints,
    deliveryStars: hcEval.deliveryRating.totalStars,
    drivingScore,
    totalPointsBefore,
    currentPenaltyPoints,
    fuelReport,
    specialContractMeta,
    eventBoostMeta,
    seasonPass,
    completedAt: evalDate,
  }).catch((err) => console.error("[Discord Notify Complete Error]:", err.message));

  return {
    synced: true,
    offlineSynced,
    jobId,
    tracker: "Nismara",
    jobCategory,
    gameId,
    game: gameName,
    gameMode,
    statsType,
    totalPassengers,
    passengerSatisfaction,
    minPassengerSatisfaction,
    punctuality,
    comfort,
    speedCompliance,
    drivingScore,
    distanceKm: km,
    durationSeconds,
    revenue: rewardTotal,
    newTotalNC,
    newLevel: newUserLevel,
    nc: reward,
    ncCost: cost,
    rentShareRate,
    discount,
    tax: { rate: taxRate, amount: taxAmount },
    xp,
    penalty,
    fleetNumber: fleetDataObj.fleet_number || "",
    isHardcore: hcEval.isEligible,
    hardcoreEligible: hcEval.isEligible,
    isHardcoreEligibleAtStart: driverJob.isHardcoreEligibleAtStart ?? true,
    hardcoreDisqualifiedDuringTrip: Boolean(payload.hardcoreDisqualifiedDuringTrip),
    hardcorePoints: hcEval.hardcorePoints,
    deliveryStars: hcEval.deliveryRating.totalStars,
    deliveryRating: hcEval.deliveryRating,
    hardcoreDisqualifyReason: hcEval.disqualifyReason || "",
  };
}

/**
 * 3. CANCEL JOB (`POST /api/tracker/jobs/cancel`)
 */
export async function processJobCancel(db, user, payload) {
  const discordId = String(user.discordId || "");
  const gameId = normalizeGameId(payload.gameId);
  const reqJobId = payload.jobId ? String(payload.jobId) : "";

  const filter = {
    guildId: NISMARA_GUILD_ID,
    driverId: discordId,
    gameId: gameId,
    jobStatus: "ONGOING",
    cancelPenaltyApplied: false,
  };
  if (reqJobId) {
    filter.jobId = reqJobId;
  }

  const now = new Date();
  const res = await db.collection("jobhistories").findOneAndUpdate(
    filter,
    {
      $set: {
        jobStatus: "CANCELED",
        status: "completed",
        completedAt: now,
        updatedAt: now,
        error: "CANCELED_BY_DRIVER",
        cancelPenaltyApplied: true,
      },
      $unset: { routePath: "" },
    },
    { returnDocument: "after", sort: { createdAt: -1 } }
  );

  const canceledJob = res?.value || res;
  if (!canceledJob) {
    return { canceled: false, message: "No active ONGOING job found to cancel." };
  }

  await deleteJobCheckpointState(canceledJob.jobId);

  await db.collection("pointhistories").insertOne({
    guildId: NISMARA_GUILD_ID,
    userId: discordId,
    points: CANCEL_PENALTY_POINTS,
    managerId: SYSTEM_MANAGER_ID,
    type: "add",
    reason: `[Job: ${canceledJob.jobId}] Cancel Job Penalty`,
    createdAt: now,
  });

  await db.collection("points").findOneAndUpdate(
    { guildId: NISMARA_GUILD_ID, userId: discordId },
    { $inc: { totalPoints: CANCEL_PENALTY_POINTS } },
    { upsert: true }
  );

  console.log(
    `[Job Cancel] Job #${canceledJob.jobId} CANCELED by ${user.name} (${discordId}) -> +${CANCEL_PENALTY_POINTS} Penalty Points`
  );

  notifyJobCanceled(db, {
    discordId,
    jobId: String(canceledJob.jobId),
    points: CANCEL_PENALTY_POINTS,
    reason: `Pinalti Pembatalan Pekerjaan: Job #${canceledJob.jobId} dibatalkan sebelum selesai.`,
  }).catch((err) => console.error("[Discord Notify Cancel Error]:", err.message));

  return {
    canceled: true,
    jobId: String(canceledJob.jobId),
    penaltyPointsAdded: CANCEL_PENALTY_POINTS,
  };
}

/**
 * Processes periodic / event-based job checkpointing using a Redis-First architecture.
 * - Normal checkpoints (every ~60s): 100% handled in Redis (`cp:job:<jobId>`, 7d TTL) with
 *   monotonic anti-cheat high-water latches (0 MongoDB writes).
 * - Safety backup to MongoDB Atlas: ONLY executed while a driver is actively ONGOING a job
 *   when `payload.emergency === true` OR >= 15 minutes have elapsed since the last MongoDB backup.
 */
export async function processJobCheckpoint(db, user, payload) {
  const discordId = String(user.discordId || "");
  const gameId = normalizeGameId(payload.gameId);
  const reqJobId = payload.jobId ? String(payload.jobId) : "";

  const now = new Date();
  const nowMs = now.getTime();

  // Fast path: check Redis authoritative state first (0 MongoDB reads)
  let prevState = reqJobId ? await getJobCheckpointState(reqJobId) : null;
  if (
    prevState &&
    (String(prevState.driverId || "") !== discordId || String(prevState.gameId || "") !== gameId)
  ) {
    prevState = null;
  }

  let ongoingJob = null;
  if (!prevState) {
    const filter = {
      guildId: NISMARA_GUILD_ID,
      driverId: discordId,
      gameId: gameId,
      jobStatus: "ONGOING",
    };
    if (reqJobId) {
      filter.jobId = reqJobId;
    }

    ongoingJob = await db
      .collection("jobhistories")
      .findOne(filter, { sort: { createdAt: -1 } });

    if (!ongoingJob) {
      return {
        saved: false,
        message: "No active ONGOING job found for checkpoint.",
      };
    }

    // Check if Redis already had state under resolved jobId
    const resolvedRedis = await getJobCheckpointState(ongoingJob.jobId);
    const mongoBase = ongoingJob.checkpoint
      ? { ...ongoingJob.checkpoint, routePath: ongoingJob.routePath || [] }
      : { routePath: ongoingJob.routePath || [] };

    prevState = mergeCheckpointMonotonic(mongoBase, resolvedRedis || {}, {
      jobId: String(ongoingJob.jobId),
      driverId: discordId,
      gameId: String(ongoingJob.gameId || gameId),
      jobCategory: ongoingJob.jobCategory || "truck",
      stops: ongoingJob.stops || [],
      hardcoreDisqualified: ongoingJob.hardcoreDisqualified,
      hardcoreDisqualifyReason: ongoingJob.hardcoreDisqualifyReason,
      startedAtMs: ongoingJob.startedAt ? new Date(ongoingJob.startedAt).getTime() : nowMs,
      lastMongoBackupAt: ongoingJob.updatedAt
        ? new Date(ongoingJob.updatedAt).getTime()
        : ongoingJob.startedAt
        ? new Date(ongoingJob.startedAt).getTime()
        : nowMs,
    });
  }

  const resolvedJobId = String(prevState.jobId || ongoingJob?.jobId || reqJobId);
  const merged = mergeCheckpointMonotonic(prevState, payload, {
    jobId: resolvedJobId,
    driverId: discordId,
    gameId,
    nowIso: now.toISOString(),
  });

  // Safety backup to MongoDB Atlas ONLY while ONGOING and (>= 15 min elapsed OR emergency flush)
  const lastBackupMs = Number(merged.lastMongoBackupAt || merged.startedAtMs || 0);
  const isEmergency = Boolean(payload.emergency);
  const shouldBackupMongo =
    isEmergency || (lastBackupMs > 0 && nowMs - lastBackupMs >= MONGO_CHECKPOINT_BACKUP_INTERVAL_MS);

  let backedUpToMongo = false;
  if (shouldBackupMongo) {
    const publicCheckpoint = {
      jobCategory: merged.jobCategory,
      currentStage: merged.currentStage,
      stops: merged.stops,
      passengerSatisfaction: merged.passengerSatisfaction,
      minPassengerSatisfaction: merged.minPassengerSatisfaction,
      averageSpeedKmh: merged.averageSpeedKmh,
      speedCompliance: cleanPublicSpeedCompliance(merged.speedCompliance),
      comfort: merged.comfort,
      drivenDistanceKm: merged.drivenDistanceKm,
      fuelUsedLiters: merged.fuelUsedLiters,
      maxSpeedKmh: merged.maxSpeedKmh,
      fines: merged.fines,
      accumVehicleDamage: merged.accumVehicleDamage,
      accumTrailerDamage: merged.accumTrailerDamage,
      accumCargoDamage: merged.accumCargoDamage,
      durationSeconds: merged.durationSeconds,
      lastPosX: merged.lastPosX,
      lastPosY: merged.lastPosY,
      lastPosZ: merged.lastPosZ,
      hardcoreDisqualified: merged.hardcoreDisqualified,
      hardcoreDisqualifyReason: merged.hardcoreDisqualifyReason,
      savedAt: now,
    };

    const backupSet = {
      tracker: "Nismara",
      checkpoint: publicCheckpoint,
      routePath: merged.routePath,
      updatedAt: now,
      ...(merged.jobCategory === "coach" && merged.stops.length > 0 ? { stops: merged.stops } : {}),
      ...(merged.hardcoreDisqualified
        ? {
            hardcoreDisqualified: true,
            hardcoreDisqualifyReason:
              merged.hardcoreDisqualifyReason || "Disqualified during driving",
          }
        : {}),
    };

    await db.collection("jobhistories").updateOne(
      {
        guildId: NISMARA_GUILD_ID,
        driverId: discordId,
        jobId: resolvedJobId,
        jobStatus: "ONGOING",
      },
      { $set: backupSet }
    );

    merged.lastMongoBackupAt = nowMs;
    backedUpToMongo = true;
  }

  return {
    saved: true,
    storage: backedUpToMongo ? "mongo_backup" : "noop_local_first",
    jobId: resolvedJobId,
    savedAt: now.toISOString(),
  };
}

/**
 * 5. SYNC OFFLINE / WRITE-AHEAD OUTBOX JOB (`POST /api/tracker/jobs/sync-offline`)
 * Verifies the client's HMAC Hash Chain (`journalProof`), enforces atomic `clientJobUuid`
 * idempotency (0% risk of double NC/XP/wear/DM), evaluates historical events/boosts against
 * original `completedAt`, and runs the full completion or cancellation pipeline.
 */
export async function processOfflineJobSync(db, user, payload, token) {
  const discordId = String(user.discordId || "");
  const truckyId = String(user.truckyId || "0");
  const clientJobUuid = String(payload.clientJobUuid || payload.journalProof?.clientJobUuid || "")
    .trim()
    .slice(0, 64);

  if (!clientJobUuid || clientJobUuid.length < 8) {
    const err = new Error("Missing or invalid clientJobUuid for offline job sync.");
    err.statusCode = 400;
    err.errorCode = "MISSING_CLIENT_JOB_UUID";
    throw err;
  }

  // 1. Idempotency fast-path: if already COMPLETED or CANCELED, return safe success immediately
  const existingFinal = await db.collection("jobhistories").findOne({
    guildId: NISMARA_GUILD_ID,
    driverId: discordId,
    clientJobUuid,
    jobStatus: { $in: ["COMPLETED", "CANCELED"] },
  });
  if (existingFinal) {
    return {
      synced: true,
      alreadySynced: true,
      offlineSynced: Boolean(existingFinal.offlineSynced),
      jobId: String(existingFinal.jobId),
      clientJobUuid,
      jobStatus: existingFinal.jobStatus,
      canceled: existingFinal.jobStatus === "CANCELED",
      distanceKm: Number(existingFinal.distanceKm || 0),
      revenue: Number(existingFinal.revenue || 0),
      isHardcore: Boolean(existingFinal.isHardcore),
      hardcorePoints: Number(existingFinal.hardcorePoints || 0),
      deliveryStars: Number(existingFinal.hardcoreRating || 0),
      fleetNumber: existingFinal.fleet_data?.fleet_number || "",
      hardcoreDisqualifyReason: existingFinal.hardcoreDisqualifyReason || "",
    };
  }

  // 2. Cryptographic Hash Chain Verification (`journalProof`)
  const proofCheck = verifyOfflineJobChain(payload.journalProof, payload, token);
  if (!proofCheck.ok) {
    const err = new Error(proofCheck.error || "Invalid offline job proof.");
    err.statusCode = 403;
    err.errorCode = "INVALID_JOB_PROOF";
    throw err;
  }

  const now = new Date();
  const startedAtDate = new Date(proofCheck.startedAtSec * 1000);
  const rawCompletedAt = new Date(proofCheck.endedAtSec * 1000);
  const completedAtDate = rawCompletedAt > now ? now : rawCompletedAt;

  // 3. Plausibility guard (account for ETS2/ATS ~1:19–1:20 map scale: 180 km/h = ~3,600 in-game km/real-hour)
  // Reject physically impossible instant teleportation (> 5,000 in-game km per real-world hour over > 200 km)
  const rawDistKm = Number(payload.distanceKm || 0);
  const rawDurSec = Math.max(
    1,
    Math.round(Number(payload.durationSeconds || Math.floor(proofCheck.totalMonoMs / 1000) || 1))
  );
  if (proofCheck.endEvent === "complete" && rawDistKm > 200) {
    const inGameKmPerRealHour = (rawDistKm / rawDurSec) * 3600;
    if (inGameKmPerRealHour > 5000) {
      const err = new Error(
        `Offline job plausibility failed: ${Math.round(inGameKmPerRealHour)} in-game km/real-hour over ${Math.round(rawDistKm)} km.`
      );
      err.statusCode = 403;
      err.errorCode = "INVALID_JOB_PROOF";
      throw err;
    }
  }

  const gameId = normalizeGameId(payload.gameId);
  const gameName = mapGameName(gameId);
  const gameMode = normalizeGameMode(payload.gameMode);
  const jobCategory = resolveJobCategory({
    jobCategory: payload.jobCategory,
    marketType: payload.marketType,
    cargoId: payload.cargoId,
  });
  const isCoach = jobCategory === "coach";
  const isCar = jobCategory === "car";
  const marketType = formatMarketType(payload.marketType, isCoach, isCar);
  const stops = isCoach ? mapJobStops(payload.stops) : [];
  const totalPassengers = isCoach
    ? calcTotalPassengers(stops) || Math.round(Number(payload.totalPassengers || 0))
    : 0;
  const coachRouteFingerprint = String(payload.coachRouteFingerprint || "");

  const sourceCity = String(payload.sourceCity || stops[0]?.name || "Unknown");
  const destinationCity = String(
    payload.destinationCity || stops[stops.length - 1]?.name || "Unknown"
  );
  const sourceCompany = String(
    payload.sourceCompany || (isCoach ? stops[0]?.typeName || "City" : "Unknown")
  );
  const destinationCompany = String(
    payload.destinationCompany ||
      (isCoach ? stops[stops.length - 1]?.typeName || "City" : "Unknown")
  );
  const cargoId = isCoach ? "Passengers" : String(payload.cargoId || "unknown_cargo");
  const cargoName = isCoach ? "Passengers" : String(payload.cargoName || "Freight Cargo");
  const cargoMassTons = isCoach ? 0 : Math.round(Number(payload.cargoMassTons || 0));
  const plannedDistanceKm = Math.round(Number(payload.plannedDistanceKm || 0));
  const vehicleBrand = String(payload.vehicleBrand || "Unknown");
  const vehicleModel = String(payload.vehicleModel || (isCoach ? "Coach" : "Truck"));
  const vehicleInGameId = String(payload.vehicleInGameId || "");
  const requestedFleetNumber = String(payload.fleetNumber || "");

  const lockId = `offline-sync-${process.pid}-${Date.now()}`;
  const lockExpiry = new Date(Date.now() - 5 * 60 * 1000);

  // 4. Try to atomically claim an existing ONGOING document (driver was online at Start, offline at Finish)
  let driverJob = null;
  const existingLockByUuid = await db.collection("jobhistories").findOneAndUpdate(
    {
      guildId: NISMARA_GUILD_ID,
      driverId: discordId,
      clientJobUuid,
      jobStatus: "ONGOING",
      $or: [
        { status: "ongoing" },
        { status: "failed" },
        { status: "processing", lockedAt: { $lt: lockExpiry } },
      ],
    },
    {
      $set: {
        status: "processing",
        lockId,
        lockedAt: now,
      },
    },
    { returnDocument: "after" }
  );
  driverJob = existingLockByUuid?.value || existingLockByUuid;

  if (!driverJob && payload.jobId) {
    const existingLockByJobId = await db.collection("jobhistories").findOneAndUpdate(
      {
        guildId: NISMARA_GUILD_ID,
        driverId: discordId,
        gameId,
        jobId: String(payload.jobId),
        jobStatus: "ONGOING",
        $or: [
          { status: "ongoing" },
          { status: "failed" },
          { status: "processing", lockedAt: { $lt: lockExpiry } },
        ],
      },
      {
        $set: {
          status: "processing",
          tracker: "Nismara",
          lockId,
          lockedAt: now,
          clientJobUuid,
        },
      },
      { returnDocument: "after" }
    );
    driverJob = existingLockByJobId?.value || existingLockByJobId;
  }

  // 4b. Combo Nismara + Trucky offline safety:
  //     - If Trucky already COMPLETED this exact trip while Nismara was offline, avoid double payout.
  //     - If Trucky has an ONGOING doc for the same route/time, adopt it instead of inserting a duplicate.
  if (!driverJob) {
    const windowStart = new Date(startedAtDate.getTime() - 30 * 60 * 1000);
    const windowEnd = new Date(startedAtDate.getTime() + 30 * 60 * 1000);
    const normCity = (v) => String(v || "").trim().toLowerCase();

    const truckyCandidates = await db
      .collection("jobhistories")
      .find({
        guildId: NISMARA_GUILD_ID,
        driverId: discordId,
        gameId,
        tracker: { $ne: "Nismara" },
        startedAt: { $gte: windowStart, $lte: windowEnd },
      })
      .sort({ startedAt: -1 })
      .limit(5)
      .toArray();

    const matchedTrucky = truckyCandidates.find(
      (c) =>
        normCity(c.sourceCity) === normCity(sourceCity) &&
        normCity(c.destinationCity) === normCity(destinationCity)
    );

    if (matchedTrucky && matchedTrucky.jobStatus === "COMPLETED") {
      console.log(
        `[Offline Sync] Skipping duplicate: Trucky already COMPLETED Job #${matchedTrucky.jobId} for driver ${discordId}`
      );
      return {
        synced: true,
        alreadySynced: true,
        offlineSynced: true,
        jobId: String(matchedTrucky.jobId),
        clientJobUuid,
        jobStatus: "COMPLETED",
        canceled: false,
        revenue: Number(matchedTrucky.revenue || 0),
      };
    }

    if (matchedTrucky && matchedTrucky.jobStatus === "ONGOING") {
      const adoptedRes = await db.collection("jobhistories").findOneAndUpdate(
        {
          _id: matchedTrucky._id,
          jobStatus: "ONGOING",
          $or: [
            { status: "ongoing" },
            { status: "failed" },
            { status: "processing", lockedAt: { $lt: lockExpiry } },
          ],
        },
        {
          $set: {
            status: "processing",
            tracker: "Nismara",
            adoptedFromTrucky: true,
            lockId,
            lockedAt: now,
            clientJobUuid,
          },
        },
        { returnDocument: "after" }
      );
      driverJob = adoptedRes?.value || adoptedRes;
      if (driverJob) {
        console.log(
          `[Offline Sync] Adopted Trucky ONGOING Job #${driverJob.jobId} under Nismara Companion for driver ${discordId}`
        );
      }
    }
  }

  // 5. If 100% offline from Start to Finish, create the locked jobhistories document atomically
  if (!driverJob) {
    const jobId = await getNextJobId();
    const gameIdNum = Number(gameId);
    const cargoLookupId = isCoach ? getCoachCargoKey({ marketType }) : cargoId;

    let cargo = await db.collection("cargos").findOne({
      in_game_id: cargoLookupId,
      $or: [{ game_id: gameIdNum }, { game_id: gameId }],
    });
    if (!cargo && isCoach) {
      cargo = await db.collection("cargos").findOne({
        in_game_id: "Passengers",
        $or: [{ game_id: gameIdNum }, { game_id: gameId }],
      });
    }
    if (!cargo) {
      const defaultPrice = isCoach ? 2.0 : 1.5;
      const newCargoDoc = {
        id: String(Date.now()),
        name: isCoach ? marketType : cargoName,
        in_game_id: cargoLookupId,
        game_id: gameIdNum,
        mass: cargoMassTons * 1000,
        volume: 1,
        price_per_km: defaultPrice,
        price_per_km_with_market_change: defaultPrice,
        market_demand: 0,
        job_count: 1,
        enabled: !isCoach,
        category: isCoach ? "coach" : "cargo",
        createdAt: startedAtDate,
        updatedAt: now,
      };
      const insertCargoRes = await db.collection("cargos").insertOne(newCargoDoc);
      cargo = { ...newCargoDoc, _id: insertCargoRes.insertedId };
    }

    const lockedCargoPrice =
      cargo.price_per_km_with_market_change ?? cargo.price_per_km ?? (isCoach ? 2.0 : 1.5);

    // Check Special Contract
    let isSpecialContract = false;
    if (isCoach) {
      const activeCoachContract = await db.collection("contracts").findOne({
        guildId: NISMARA_GUILD_ID,
        gameId,
        contractCategory: "coach",
        isActive: true,
      });
      if (activeCoachContract) {
        const check = matchesCoachContract(
          { sourceCity, destinationCity, marketType },
          stops,
          activeCoachContract
        );
        if (check.matched) isSpecialContract = true;
      }
    } else {
      const activeContract = await db.collection("contracts").findOne({
        guildId: NISMARA_GUILD_ID,
        gameId,
        isActive: true,
        $or: [{ contractCategory: "truck" }, { contractCategory: { $exists: false } }],
      });
      if (activeContract && activeContract.companyName) {
        const targetCompany = activeContract.companyName.toLowerCase();
        if (
          sourceCompany.toLowerCase() === targetCompany ||
          destinationCompany.toLowerCase() === targetCompany
        ) {
          isSpecialContract = true;
        }
      }
    }

    const matchedFleet = await resolveDriverFleet(
      db,
      user,
      requestedFleetNumber,
      vehicleInGameId,
      gameId
    );
    const fleetDataObj = matchedFleet
      ? {
          fleet_id: matchedFleet._id,
          fleet_number: matchedFleet.fleet_number || null,
          fleet_name: matchedFleet.modelInfo?.name || matchedFleet.fleet_name || null,
          in_game_id: matchedFleet.modelInfo?.in_game_id || vehicleInGameId || null,
        }
      : {
          fleet_id: null,
          fleet_number: null,
          fleet_name: null,
          in_game_id: null,
        };

    const hcSettings = payload.hardcoreSettings || {};
    const hasForbiddenMods = Boolean(payload.hasForbiddenMods);
    const settingsValidAtStart = Boolean(
      hcSettings.trafficOk &&
        hcSettings.fatigueOk &&
        hcSettings.policeOk &&
        hcSettings.parkingOk &&
        hcSettings.roadEventsOk &&
        hcSettings.rainProbOk &&
        (isCoach || isCar || hcSettings.advancedCouplingOk) &&
        hcSettings.fuelSimOk &&
        hcSettings.airBrakeOk
    );
    const startDisqualifyReasons = [];
    if (hasForbiddenMods) startDisqualifyReasons.push("Forbidden Mod Detected at Job Start");
    if (!settingsValidAtStart) {
      startDisqualifyReasons.push(
        isCoach || isCar
          ? "Game Profile Settings Incomplete at Job Start (8 Required)"
          : "Game Profile Settings Incomplete at Job Start (9 Required)"
      );
    }
    const isHardcoreEligibleAtStart = startDisqualifyReasons.length === 0;

    const newOfflineDoc = {
      guildId: NISMARA_GUILD_ID,
      jobId,
      clientJobUuid,
      driverId: discordId,
      truckyId,
      gameId,
      tracker: "Nismara",
      offlineSynced: true,
      syncedAt: now,
      status: "processing",
      lockId,
      lockedAt: now,
      jobStatus: "ONGOING",
      game: gameName,
      gameMode,
      marketType,
      jobCategory,
      totalPassengers,
      stops,
      coachRouteFingerprint: coachRouteFingerprint || null,
      sourceCity,
      destinationCity,
      sourceCompany,
      destinationCompany,
      cargoId,
      cargoName,
      cargoMass: cargoMassTons,
      plannedDistanceKm,
      startedAt: startedAtDate,
      vehicle: { brand: vehicleBrand, model: vehicleModel },
      fleet_data: fleetDataObj,
      vehicleId: matchedFleet ? String(matchedFleet.id || matchedFleet._id) : null,
      vehicleRentCost: 0,
      rentPricePerKm: 0,
      rentShareRate: 0,
      marketFuelPricePerL: 0,
      isHardcore: false,
      hardcoreRating: 0,
      isHardcoreEligibleAtStart,
      hardcoreDisqualified: !isHardcoreEligibleAtStart,
      hardcoreDisqualifyReason: isHardcoreEligibleAtStart
        ? null
        : startDisqualifyReasons.join("; "),
      hardcoreSettingsAtStart: hcSettings,
      hasForbiddenModsAtStart: hasForbiddenMods,
      lateDelivery: false,
      maxSpeedKmh: 0,
      averageSpeedKmh: 0,
      speeding: false,
      totalSpeedingTime: 0,
      autoPark: false,
      ncCost: { rentShare: 0 },
      discount: { nismaraplus: 0, insurance: 0, total: 0 },
      maintenance_penalty: 0,
      isSpecialContract,
      cancelPenaltyApplied: false,
      fines_events: [],
      incidents: [],
      lockedCargoPrice,
      createdAt: startedAtDate,
      updatedAt: now,
      __v: 0,
    };

    try {
      const insertRes = await db.collection("jobhistories").insertOne(newOfflineDoc);
      driverJob = { ...newOfflineDoc, _id: insertRes.insertedId };
    } catch (insertErr) {
      // Handle simultaneous millisecond duplicate race on unique clientJobUuid index
      if (insertErr?.code === 11000) {
        const dup = await db.collection("jobhistories").findOne({
          guildId: NISMARA_GUILD_ID,
          driverId: discordId,
          clientJobUuid,
        });
        if (dup && ["COMPLETED", "CANCELED"].includes(dup.jobStatus)) {
          return {
            synced: true,
            alreadySynced: true,
            offlineSynced: true,
            jobId: String(dup.jobId),
            clientJobUuid,
            jobStatus: dup.jobStatus,
            canceled: dup.jobStatus === "CANCELED",
            revenue: Number(dup.revenue || 0),
          };
        }
        const err = new Error("Offline job is currently being synced by another request.");
        err.statusCode = 409;
        err.errorCode = "SYNC_IN_PROGRESS";
        throw err;
      }
      throw insertErr;
    }
  }

  // 6. Terminal Branch A: CANCELED
  if (proofCheck.endEvent === "cancel") {
    const cancelRes = await db.collection("jobhistories").findOneAndUpdate(
      { _id: driverJob._id, lockId, cancelPenaltyApplied: { $ne: true } },
      {
        $set: {
          jobStatus: "CANCELED",
          status: "completed",
          offlineSynced: true,
          syncedAt: now,
          completedAt: completedAtDate,
          updatedAt: now,
          error: "CANCELED_BY_DRIVER",
          cancelPenaltyApplied: true,
          incidents: sanitizeIncidentEvents(payload.incidents),
        },
        $unset: { lockId: "", lockedAt: "" },
      },
      { returnDocument: "after" }
    );
    const canceledDoc = cancelRes?.value || cancelRes;
    if (!canceledDoc) {
      return {
        synced: true,
        alreadySynced: true,
        canceled: true,
        jobId: String(driverJob.jobId),
        clientJobUuid,
      };
    }

    await deleteJobCheckpointState(canceledDoc.jobId);
    await deleteLiveSpeedMonitorState(canceledDoc.jobId);

    await db.collection("pointhistories").insertOne({
      guildId: NISMARA_GUILD_ID,
      userId: discordId,
      points: CANCEL_PENALTY_POINTS,
      managerId: SYSTEM_MANAGER_ID,
      type: "add",
      reason: `[Job: ${canceledDoc.jobId}] Cancel Job Penalty (Offline Sync)`,
      createdAt: completedAtDate,
    });
    await db.collection("points").findOneAndUpdate(
      { guildId: NISMARA_GUILD_ID, userId: discordId },
      { $inc: { totalPoints: CANCEL_PENALTY_POINTS } },
      { upsert: true }
    );

    notifyJobCanceled(db, {
      discordId,
      jobId: String(canceledDoc.jobId),
      points: CANCEL_PENALTY_POINTS,
      reason: `Pinalti Pembatalan Pekerjaan: Job #${canceledDoc.jobId} dibatalkan sebelum selesai.`,
    }).catch((err) => console.error("[Discord Notify Offline Cancel Error]:", err.message));

    return {
      synced: true,
      offlineSynced: true,
      canceled: true,
      jobId: String(canceledDoc.jobId),
      clientJobUuid,
      penaltyPointsAdded: CANCEL_PENALTY_POINTS,
    };
  }

  // 7. Terminal Branch B: COMPLETED -> Full economy, Hardcore, Incidents, DM & PDF pipeline
  return finalizeDriverJob(db, user, driverJob, payload, {
    evaluationDate: completedAtDate,
    offlineSynced: true,
    syncedAt: now,
  });
}


