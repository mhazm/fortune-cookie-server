/**
 * Helper utilities for ETS2 DLC Coaches (Bus Company Job, Bus Tourist Job, Bus Quick Job).
 * ESM port of Silvia's coachHelper.js with extended punctuality & satisfaction metrics.
 */

export const COACH_MARKETS = ["bus_company_job", "bus_tourist_job", "bus_quick_job"];
export const COACH_CARGO_IDS = ["Passengers", "bus_company_job", "bus_tourist_job"];
export const ROAD_TRIP_MARKETS = ["dispatch_job", "dispatch job", "car_quick_job", "car quick job"];

/**
 * Determines whether a job payload or JobHistory DB document is an ATS Road Trip (car_job).
 * @param {Object} job
 * @returns {boolean}
 */
export function isRoadTripJob(job) {
  if (!job) return false;
  const cat = String(job.jobCategory || job.job_category || "").toLowerCase();
  if (cat === "car" || cat === "road_trip" || cat === "roadtrip") return true;

  const market = String(job.market || job.marketType || "").toLowerCase();
  const statsType = String(job.stats_type || job.statsType || "").toLowerCase();

  return (
    ROAD_TRIP_MARKETS.includes(market) ||
    market.startsWith("car_") ||
    statsType.startsWith("road trip") ||
    statsType.startsWith("road_trip")
  );
}

/**
 * Resolves the canonical job category: `"coach" | "car" | "truck"`.
 * @param {Object} job
 * @returns {"coach" | "car" | "truck"}
 */
export function resolveJobCategory(job) {
  if (isCoachJob(job)) return "coach";
  if (isRoadTripJob(job)) return "car";
  return "truck";
}

/**
 * Determines whether a job payload or JobHistory DB document is a Coach/Bus job.
 * @param {Object} job
 * @returns {boolean}
 */
export function isCoachJob(job) {
  if (!job) return false;
  if (job.jobCategory === "coach" || job.job_category === "coach") return true;

  const market = String(job.market || job.marketType || "").toLowerCase();
  const statsType = String(job.stats_type || job.statsType || "").toLowerCase();
  const cargoId = String(job.cargo_id || job.cargoId || "");

  return (
    market.startsWith("bus_") ||
    market.startsWith("bus ") ||
    market.includes("coach") ||
    market === "company_job" ||
    market === "tourist_job" ||
    statsType.startsWith("coaches_") ||
    statsType.startsWith("coaches ") ||
    COACH_CARGO_IDS.includes(cargoId)
  );
}

/**
 * Resolves the Cargo collection `in_game_id` key for Coach jobs so that
 * `bus_company_job` (Intercity Transit) and `bus_tourist_job` (Tourist Charter)
 * have independent fluctuating fares in `/coach-terminal`.
 * @param {Object} job
 * @returns {string}
 */
export function getCoachCargoKey(job) {
  const market = String(job?.market || job?.marketType || "").toLowerCase();
  if (market === "bus_tourist_job" || market === "bus tourist job" || market === "tourist_job") {
    return "bus_tourist_job";
  }
  return "bus_company_job";
}

/**
 * Formats a human-readable label for the Coach market type.
 * @param {string} key
 * @returns {string}
 */
export function getCoachMarketDisplayName(key) {
  if (key === "bus_tourist_job") return "Tourist Charter (Bus Tourist Job)";
  return "Intercity Transit (Bus Company Job)";
}

/**
 * Maps `stops` from tracker payload into a normalized schema-safe array for MongoDB,
 * preserving both Silvia's core fields and Nismara punctuality/satisfaction extensions.
 * @param {Array} stops
 * @returns {Array}
 */
export function mapJobStops(stops) {
  if (!Array.isArray(stops) || stops.length === 0) return [];

  return stops.map((s, index) => {
    const mapped = {
      progressive: typeof s.progressive === "number" ? s.progressive : index,
      isLastStop: Boolean(s.is_last_stop ?? s.isLastStop ?? index === stops.length - 1),
      inGameId: s.in_game_id || s.inGameId || null,
      name: s.name || "Unknown Stop",
      type: s.type || "city",
      typeName: s.type_name || s.typeName || "City",
      passengersIn: Number(s.passengers_in ?? s.passengersIn ?? 0),
      passengersOut: Number(s.passengers_out ?? s.passengersOut ?? 0),
      drivenDistanceKm: Number(
        s.driven_distance_km ?? s.driven_distance ?? s.drivenDistanceKm ?? 0
      ),
      plannedDistanceKm: Number(
        s.planned_distance_km ?? s.planned_distance ?? s.plannedDistanceKm ?? 0
      ),
      inGameTimeEnd: s.in_game_time_end ?? s.inGameTimeEnd ?? null,
      realTimeEnd: s.real_time_end || s.realTimeEnd || null,
    };

    if (s.departurePlanned !== undefined && s.departurePlanned !== null) {
      mapped.departurePlanned = Number(s.departurePlanned);
    }
    if (s.departureActual !== undefined && s.departureActual !== null) {
      mapped.departureActual = Number(s.departureActual);
    }
    if (s.arrivalPlanned !== undefined && s.arrivalPlanned !== null) {
      mapped.arrivalPlanned = Number(s.arrivalPlanned);
    }
    if (s.arrivalActual !== undefined && s.arrivalActual !== null) {
      mapped.arrivalActual = Number(s.arrivalActual);
    }
    if (typeof s.delayMinutes === "number") {
      mapped.delayMinutes = s.delayMinutes;
    }
    if (typeof s.onTime === "boolean") {
      mapped.onTime = s.onTime;
    }
    if (typeof s.satisfactionAtStop === "number" && s.satisfactionAtStop >= 0) {
      mapped.satisfactionAtStop = s.satisfactionAtStop;
    }

    return mapped;
  });
}

/**
 * Calculates total passengers boarded across all stops.
 * @param {Array} stops
 * @returns {number}
 */
export function calcTotalPassengers(stops) {
  if (!Array.isArray(stops) || stops.length === 0) return 0;
  return stops.reduce(
    (sum, s) => sum + Number(s.passengersIn ?? s.passengers_in ?? 0),
    0
  );
}

/**
 * Computes punctuality summary across destination stops (index >= 1 with schedule data).
 * @param {Array} stops
 * @returns {{ totalScheduledStops: number, onTimeStops: number, lateStops: number, totalDelayMinutes: number, punctualityRate: number }}
 */
export function computePunctuality(stops) {
  if (!Array.isArray(stops) || stops.length <= 1) {
    return {
      totalScheduledStops: 0,
      onTimeStops: 0,
      lateStops: 0,
      totalDelayMinutes: 0,
      punctualityRate: 100,
    };
  }

  let totalScheduledStops = 0;
  let onTimeStops = 0;
  let lateStops = 0;
  let totalDelayMinutes = 0;

  for (let i = 1; i < stops.length; i++) {
    const st = stops[i];
    if (!st) continue;
    const hasSchedule =
      (typeof st.arrivalPlanned === "number" && st.arrivalPlanned > 0) ||
      typeof st.onTime === "boolean";
    if (!hasSchedule) continue;

    totalScheduledStops++;
    const delay = Number(st.delayMinutes || 0);
    if (delay > 0 || st.onTime === false) {
      lateStops++;
      if (delay > 0) totalDelayMinutes += delay;
    } else {
      onTimeStops++;
    }
  }

  const punctualityRate =
    totalScheduledStops > 0
      ? Math.round((onTimeStops / totalScheduledStops) * 1000) / 10
      : 100;

  return {
    totalScheduledStops,
    onTimeStops,
    lateStops,
    totalDelayMinutes,
    punctualityRate,
  };
}

/**
 * Checks whether a Coach job qualifies for an active Special Contract of category 'coach'.
 * Matches coachMarketFilter + sourceCity, destinationCity, or any stop in stops[] against targetCities[].
 * @param {Object} job
 * @param {Array} mappedStops
 * @param {Object} contract
 * @returns {{ matched: boolean, matchedCity: string | null }}
 */
export function matchesCoachContract(job, mappedStops, contract) {
  if (!contract || contract.contractCategory !== "coach") {
    return { matched: false, matchedCity: null };
  }

  const filter = contract.coachMarketFilter || "all";
  const coachKey = getCoachCargoKey(job);
  if (filter === "company" && coachKey !== "bus_company_job") {
    return { matched: false, matchedCity: null };
  }
  if (filter === "tourist" && coachKey !== "bus_tourist_job") {
    return { matched: false, matchedCity: null };
  }

  const targetCities = Array.isArray(contract.targetCities)
    ? contract.targetCities.map((c) => String(c || "").trim()).filter(Boolean)
    : [];
  if (targetCities.length === 0) {
    return { matched: false, matchedCity: null };
  }

  const targetMap = new Map(
    targetCities.map((city) => [city.toLowerCase(), city])
  );

  const candidates = [
    job?.source_city_name || job?.sourceCity || "",
    job?.destination_city_name || job?.destinationCity || "",
    ...(Array.isArray(mappedStops) ? mappedStops.map((s) => s?.name || "") : []),
  ]
    .map((s) => String(s || "").trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    const hit = targetMap.get(candidate.toLowerCase());
    if (hit) {
      return { matched: true, matchedCity: hit };
    }
  }

  return { matched: false, matchedCity: null };
}
