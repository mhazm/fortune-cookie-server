import { getNextJobId } from "../config/db.js";
import {
  isCoachJob,
  getCoachCargoKey,
  mapJobStops,
  calcTotalPassengers,
  computePunctuality,
  matchesCoachContract,
} from "../utils/coachHelper.js";
import { evaluateNcEventForJob } from "../utils/ncEventHelper.js";
import { recalculateAndSaveDrivingScore } from "../utils/drivingScore.js";

const NISMARA_GUILD_ID = process.env.NISMARA_GUILD_ID || "863959415702028318";
const SYSTEM_MANAGER_ID = "NISMARA_TRACKER_SYSTEM";
const CANCEL_PENALTY_POINTS = 5;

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
 * Classifies trip speed into Real Miles, Race Miles, Invalid Stats (or Coaches equivalents).
 * Honors 20s Race Miles / 10s Invalid Stats cooldown flags from NismaraTracker when provided:
 * - Truck ETS2: Real <= 100 km/h, Race > 100 km/h (>20s), Invalid > 180 km/h (>10s)
 * - Truck ATS:  Real <= 130 km/h, Race > 130 km/h (>20s), Invalid > 180 km/h (>10s)
 * - Coaches:    Real <= 110 km/h, Race > 110 km/h (>20s), Invalid > 180 km/h (>10s)
 */
export function getSpeedCategory(
  maxSpeedKmh,
  gameId,
  jobCategory = "truck",
  speedCompliance = null
) {
  const isCoach = String(jobCategory || "truck").toLowerCase() === "coach";
  const realLabel = isCoach ? "Coaches Real Miles" : "Real Miles";
  const raceLabel = isCoach ? "Coaches Race Miles" : "Race Miles";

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
    (String(gameId) === "2" ||
      String(gameId).toLowerCase() === "ats" ||
      String(gameId).toLowerCase() === "amtrucks");
  const realLimit = isCoach ? 110.0 : isAts ? 130.0 : 100.0;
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

function formatMarketType(rawMarket, isCoach = false) {
  if (!rawMarket || typeof rawMarket !== "string") {
    return isCoach ? "Bus Company Job" : "Freight Market";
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
  if (low === "quick_job" || low === "quick job") {
    return isCoach ? "Bus Quick Job" : "Quick Job";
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
function evaluateHardcore(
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
  const passengerSatisfaction = Number(options.passengerSatisfaction ?? 100);
  const punctualityRate = Number(options.punctualityRate ?? 100);
  const isLate = Boolean(payload.isLate);
  const autoParkUsed = Boolean(payload.autoParkUsed);
  const warpDetected = Boolean(payload.warpDetected);
  const hasForbiddenMods = Boolean(payload.hasForbiddenMods);
  const restOverdueMin = Number(payload.restOverdueMinutes || 0);
  const speedingSec = Number(payload.speedingSeconds || 0);
  const hcSettings = payload.hardcoreSettings || {};

  // Check mandatory profile settings at finish (8 for Coach, 9 for Truck)
  const settingsValidAtFinish = Boolean(
    hcSettings.trafficOk &&
      hcSettings.fatigueOk &&
      hcSettings.policeOk &&
      hcSettings.parkingOk &&
      hcSettings.roadEventsOk &&
      hcSettings.rainProbOk &&
      (isCoach || hcSettings.advancedCouplingOk) &&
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
      isCoach
        ? "Game Profile Settings Incomplete at Finish (8 Required)"
        : "Game Profile Settings Incomplete at Finish (9 Required)"
    );
  }
  if (!isCoach && autoParkUsed) reasons.push("Auto Park / Auto Load Used");
  if (warpDetected) reasons.push("Warping / Speedhack Detected");
  if (km < 250) reasons.push("Distance < 250 km");
  if (!isCoach && massTons <= 0) reasons.push("Cargo Mass is 0");
  if (isCoach && passengerSatisfaction < 60) {
    reasons.push(`Passenger Satisfaction < 60% (${passengerSatisfaction.toFixed(1)}%)`);
  }
  if (fuelUsedL <= 0) reasons.push("Fuel Used is 0");
  const expectedRealLabel = isCoach ? "Coaches Real Miles" : "Real Miles";
  if (statsType !== expectedRealLabel) {
    const isAts =
      !isCoach &&
      (String(driverJob?.gameId || payload.gameId) === "2" ||
        String(driverJob?.game || "").includes("American"));
    const speedLimitStr = isCoach
      ? "110 km/h (20s grace)"
      : isAts
      ? "80 mph / 130 km/h (20s grace)"
      : "100 km/h (20s grace)";
    reasons.push(`Speed exceeded Real Miles (${statsType} > ${speedLimitStr})`);
  }
  if (isRepetitiveRoute) reasons.push("Repetitive Route within 24h");

  const isEligible = reasons.length === 0;

  let distStars = 0;
  if (km >= 1250) distStars = 5;
  else if (km >= 1000) distStars = 4;
  else if (km >= 750) distStars = 3;
  else if (km >= 500) distStars = 2;
  else if (km >= 250) distStars = 1;

  let massStars = 0;
  if (isCoach) {
    if (passengerSatisfaction >= 95) massStars = 5;
    else if (passengerSatisfaction >= 88) massStars = 4;
    else if (passengerSatisfaction >= 78) massStars = 3;
    else if (passengerSatisfaction >= 65) massStars = 2;
    else if (passengerSatisfaction >= 50) massStars = 1;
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
    : Math.max(vehicleDmg, trailerDmg, cargoDmg);
  let dmgStars = 0;
  if (maxDmgPct === 0) dmgStars = 5;
  else if (maxDmgPct <= 10) dmgStars = 4;
  else if (maxDmgPct <= 20) dmgStars = 3;
  else if (maxDmgPct <= 30) dmgStars = 2;
  else if (maxDmgPct <= 40) dmgStars = 1;

  const lPer100km = km > 0 ? (fuelUsedL / km) * 100 : 38;
  const idealFuel =
    isCoach
      ? 32.0
      : payload.gameId === "2" || payload.gameId === "ats"
      ? 42.0
      : 38.0;
  const fuelStarsRaw = 5.0 - (lPer100km - idealFuel) / idealFuel;
  const fuelStars = Math.min(5, Math.max(0, Math.round(fuelStarsRaw)));

  let finesStars = 0;
  if (finesCount === 0) finesStars = 5;
  else if (finesCount === 1) finesStars = 4;
  else if (finesCount === 2) finesStars = 3;
  else if (finesCount === 3) finesStars = 2;
  else if (finesCount === 4) finesStars = 1;

  let totalStars = Math.round(
    (distStars + massStars + dmgStars + fuelStars + finesStars) / 5.0
  );

  if (isLate) totalStars = Math.max(0, totalStars - 2);
  if (restOverdueMin > 30) totalStars = Math.max(0, totalStars - 2);
  if (statsType !== expectedRealLabel || !isEligible) {
    totalStars = 0;
  }

  let hp = 0;
  if (isEligible) {
    const distanceBonus = 0.4 * km;
    const secondaryBonus = isCoach
      ? 0.5 * passengerSatisfaction + 0.25 * punctualityRate
      : 0.35 * massTons;
    const fuelCost = 0.4 * lPer100km;
    const damageCost = 1.0 * maxDmgPct;
    const finesCost = 5.0 * finesCount;

    let baseBonus = distanceBonus + secondaryBonus;

    if (isLate) baseBonus *= 0.5;
    if (restOverdueMin > 30) baseBonus *= 0.5;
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
      ...(isCoach ? { passengerSatisfaction, punctualityRate } : {}),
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

  const isCoach = isCoachJob({
    jobCategory: payload.jobCategory,
    marketType: payload.marketType,
    cargoId: payload.cargoId,
  });
  const jobCategory = isCoach ? "coach" : "truck";
  const marketType = formatMarketType(payload.marketType, isCoach);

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

  // Check if driver already has an ONGOING job in this game
  const existingOngoing = await db.collection("jobhistories").findOne({
    guildId: NISMARA_GUILD_ID,
    driverId: discordId,
    gameId: gameId,
    jobStatus: "ONGOING",
  });

  if (existingOngoing) {
    const existingIsCoach = existingOngoing.jobCategory === "coach";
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
          existingOngoing.marketType === marketType &&
          existingOngoing.sourceCity === sourceCity &&
          existingOngoing.destinationCity === destinationCity &&
          existingStopsLen === stops.length &&
          Number(existingOngoing.totalPassengers || 0) === totalPassengers;
      }
    } else if (!isCoach && !existingIsCoach) {
      isSameOngoing =
        existingOngoing.sourceCity === sourceCity &&
        existingOngoing.destinationCity === destinationCity &&
        existingOngoing.cargoId === cargoId;
    }

    if (isSameOngoing) {
      return {
        resumed: true,
        jobId: String(existingOngoing.jobId),
        gameId: String(existingOngoing.gameId || gameId),
        game: existingOngoing.game || gameName,
        jobCategory: existingOngoing.jobCategory || jobCategory,
        totalPassengers: existingOngoing.totalPassengers || totalPassengers,
        stops: existingOngoing.stops || stops,
        lockedCargoPrice: existingOngoing.lockedCargoPrice ?? (isCoach ? 2.0 : 1.5),
        isSpecialContract: Boolean(existingOngoing.isSpecialContract),
        gameMode: existingOngoing.gameMode || gameMode,
        isHardcoreEligibleAtStart: existingOngoing.isHardcoreEligibleAtStart ?? true,
        hardcoreDisqualified: Boolean(existingOngoing.hardcoreDisqualified),
        hardcoreDisqualifyReason: existingOngoing.hardcoreDisqualifyReason || null,
        checkpoint: existingOngoing.checkpoint || null,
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
      }
    );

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
      (isCoach || hcSettings.advancedCouplingOk) &&
      hcSettings.fuelSimOk &&
      hcSettings.airBrakeOk
  );

  const startDisqualifyReasons = [];
  if (hasForbiddenMods) startDisqualifyReasons.push("Forbidden Mod Detected at Job Start");
  if (!settingsValidAtStart) {
    startDisqualifyReasons.push(
      isCoach
        ? "Game Profile Settings Incomplete at Job Start (8 Required)"
        : "Game Profile Settings Incomplete at Job Start (9 Required)"
    );
  }

  const isHardcoreEligibleAtStart = startDisqualifyReasons.length === 0;

  const newJobDoc = {
    guildId: NISMARA_GUILD_ID,
    jobId: jobId,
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
    fleetNumber: fleetDataObj.fleet_number,
    isHardcoreEligibleAtStart: isHardcoreEligibleAtStart,
    hardcoreDisqualifyReason: isHardcoreEligibleAtStart
      ? null
      : startDisqualifyReasons.join("; "),
  };
}

/**
 * 2. COMPLETE JOB (`POST /api/tracker/jobs/complete`)
 */
export async function processJobComplete(db, user, payload) {
  const discordId = String(user.discordId || "");
  const truckyId = String(user.truckyId || "0");
  const gameId = normalizeGameId(payload.gameId);
  const reqJobId = payload.jobId ? String(payload.jobId) : "";

  // Find target ONGOING job (by jobId if known, else latest ONGOING job for this driver + gameId)
  const filter = {
    guildId: NISMARA_GUILD_ID,
    driverId: discordId,
    gameId: gameId,
    jobStatus: "ONGOING",
  };
  if (reqJobId) {
    filter.jobId = reqJobId;
  }

  const lockId = `tracker-${process.pid}-${Date.now()}`;
  const now = new Date();
  const lockExpiry = new Date(Date.now() - 5 * 60 * 1000);

  const jobLockResult = await db.collection("jobhistories").findOneAndUpdate(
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

  const driverJob = jobLockResult?.value || jobLockResult;
  if (!driverJob || driverJob.lockId !== lockId) {
    throw new Error("No active ONGOING job found or job is already being processed.");
  }

  const jobId = String(driverJob.jobId);
  const gameMode = normalizeGameMode(
    payload.gameMode || driverJob.gameMode || "sp"
  );
  const isMultiplayer = gameMode === "truckersmp" || gameMode === "haulmp";

  const rawDrivenKm = Math.max(
    1,
    Math.round(Number(payload.distanceKm || driverJob.checkpoint?.drivenDistanceKm || driverJob.plannedDistanceKm || 1))
  );
  const plannedKm = Math.max(
    0,
    Math.round(Number(driverJob.plannedDistanceKm || payload.plannedDistanceKm || 0))
  );
  const distanceCapMultiplier = Number(process.env.DISTANCE_CAP_MULTIPLIER || 1.25);
  const maxAllowedKm = plannedKm > 0 ? Math.max(1, Math.round(plannedKm * distanceCapMultiplier)) : rawDrivenKm;
  const km = plannedKm > 0 ? Math.min(rawDrivenKm, maxAllowedKm) : rawDrivenKm;
  const durationSeconds = Math.max(
    1,
    Math.round(Number(payload.durationSeconds || driverJob.checkpoint?.durationSeconds || 0))
  );
  const fuelUsedL = Math.max(
    0,
    Number(payload.fuelUsedL ?? driverJob.checkpoint?.fuelUsedLiters ?? 0)
  );
  const maxSpeedKmh = Math.max(
    Number(payload.maxSpeedKmh || 0),
    Number(driverJob.checkpoint?.maxSpeedKmh || 0)
  );

  // Damage percentages (0 - 100)
  const chkVehicleDmg = driverJob.checkpoint?.accumVehicleDamage
    ? Math.round(driverJob.checkpoint.accumVehicleDamage * 100)
    : 0;
  const chkTrailerDmg = driverJob.checkpoint?.accumTrailerDamage
    ? Math.round(driverJob.checkpoint.accumTrailerDamage * 100)
    : 0;
  const chkCargoDmg = driverJob.checkpoint?.accumCargoDamage
    ? Math.round(driverJob.checkpoint.accumCargoDamage * 100)
    : 0;

  const vehicleDmg = Math.max(0, Math.round(Number(payload.vehicleDamagePct ?? chkVehicleDmg)));
  const trailerDmg = Math.max(0, Math.round(Number(payload.trailerDamagePct ?? chkTrailerDmg)));
  const cargoDmg = Math.max(0, Math.round(Number(payload.cargoDamagePct ?? chkCargoDmg)));

  // Estimated repair costs for service calculation (matching Trucky scale)
  const rawVehicleDmgCost = Number(payload.vehicleDamageCost ?? vehicleDmg * 250);
  const rawTrailerDmgCost = Number(payload.trailerDamageCost ?? trailerDmg * 180);
  const rawCargoDmgCost = Number(payload.cargoDamageCost ?? cargoDmg * 300);

  const cost = { rent: 0, rentShare: 0, service: 0, fuel: 0, fines: 0, total: 0 };
  const isCoach = isCoachJob({
    jobCategory: payload.jobCategory || driverJob.jobCategory,
    marketType: driverJob.marketType,
    cargoId: driverJob.cargoId,
  });
  const jobCategory = isCoach ? "coach" : "truck";

  const rawStops = Array.isArray(payload.stops) && payload.stops.length > 0
    ? payload.stops
    : Array.isArray(driverJob.checkpoint?.stops) && driverJob.checkpoint.stops.length > 0
    ? driverJob.checkpoint.stops
    : driverJob.stops;
  const stops = isCoach ? mapJobStops(rawStops) : [];
  const totalPassengers = isCoach
    ? calcTotalPassengers(stops) || Number(payload.totalPassengers || driverJob.totalPassengers || 0)
    : 0;
  const passengerSatisfaction = isCoach
    ? Math.max(0, Math.min(100, Number(payload.passengerSatisfaction ?? driverJob.checkpoint?.passengerSatisfaction ?? 100)))
    : null;
  const minPassengerSatisfaction = isCoach
    ? Math.max(0, Math.min(100, Number(payload.minPassengerSatisfaction ?? driverJob.checkpoint?.minPassengerSatisfaction ?? passengerSatisfaction)))
    : null;
  const punctuality = isCoach ? computePunctuality(stops) : null;
  const comfort = payload.comfort || driverJob.checkpoint?.comfort || null;
  const speedCompliance = payload.speedCompliance || driverJob.checkpoint?.speedCompliance || null;
  const averageSpeedKmh = Math.round(
    Number(payload.averageSpeedKmh ?? driverJob.checkpoint?.averageSpeedKmh ?? 0)
  );
  const discount = { nismaraplus: 0, insurance: 0, total: 0 };
  const reward = {
    base: 0,
    special: 0,
    hardcore: 0,
    event: 0,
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
      new Date(user.nismaraplus.expiredAt) > now
  );
  const hasInsurance = Boolean(
    user.insurance?.status &&
      user.insurance?.expiredAt &&
      new Date(user.insurance.expiredAt) > now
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
      const engineWearAdd = (km / 180000) * 100;
      const tiresWearAdd = (km / 80000) * 100;
      const transWearAdd = (km / 240000) * 100;
      const brakesWearAdd = (km / 105000) * 100;

      await db.collection("fleets").findOneAndUpdate(
        { _id: usedFleet._id, status: "active" },
        [
          {
            $set: {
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

  // Fuel Cost (Deduct from Garage first, buy remainder from Market)
  let marketFuelPricePerL = 0;
  if (fuelUsedL > 0) {
    const latestFuelPrice = await db
      .collection("fuelprices")
      .findOne({}, { sort: { timestamp: -1 } });
    marketFuelPricePerL = latestFuelPrice?.price ?? 1.0;

    let fuelRemainingNeeded = Math.round(fuelUsedL);
    const userGarage = await db.collection("garages").findOne({
      $or: [{ discordId }, { userId: user._id }],
    });

    if (userGarage && (userGarage.fuelStock || 0) > 0) {
      const fuelFromGarage = Math.min(fuelRemainingNeeded, userGarage.fuelStock);
      await db.collection("garages").updateOne(
        { _id: userGarage._id },
        { $inc: { fuelStock: -fuelFromGarage } }
      );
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

    cost.fuel = Math.round(fuelRemainingNeeded * marketFuelPricePerL);
  }

  // Traffic Fines Cost (`amount / 2`)
  const finesEvents = [];
  if (Array.isArray(payload.fines) && payload.fines.length > 0) {
    const finesMap = {};
    for (const fine of payload.fines) {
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

  // Anti-Repetitive Route check (same driver, same source & destination in last 24 hours)
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentJobSameRoute = await db.collection("jobhistories").findOne({
    driverId: discordId,
    sourceCity: driverJob.sourceCity,
    destinationCity: driverJob.destinationCity,
    jobCategory: jobCategory,
    status: "completed",
    completedAt: { $gte: twentyFourHoursAgo },
  });
  const isRepetitiveRoute = Boolean(recentJobSameRoute);

  const massTons = isCoach ? 0 : Number(driverJob.cargoMass || payload.cargoMassTons || 0);
  const finesCount = finesEvents.length;
  const effTrailerDmg = isCoach ? 0 : trailerDmg;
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
      passengerSatisfaction: passengerSatisfaction ?? 100,
      punctualityRate: punctuality?.punctualityRate ?? 100,
    }
  );

  // =========================================================================
  // REWARD CALCULATOR (NC, Special Contracts, Multi-Event, RentShare & Taxes)
  // =========================================================================
  const cargoPrice = Number(driverJob.lockedCargoPrice || (isCoach ? 2.0 : 1.5));
  const cargoRevenue = Math.round(km * cargoPrice);
  const rewardKm = Math.round(km * 0.2);
  const rewardJob = Math.round(rewardKm + cargoRevenue);

  let isSpecialContract = Boolean(driverJob.isSpecialContract);
  if (isCoach) {
    const activeCoachContract = await db.collection("contracts").findOne({
      guildId: NISMARA_GUILD_ID,
      gameId: gameId,
      contractCategory: "coach",
      isActive: true,
    });
    if (activeCoachContract) {
      if (!isSpecialContract) {
        const check = matchesCoachContract(
          {
            sourceCity: driverJob.sourceCity,
            destinationCity: driverJob.destinationCity,
            marketType: driverJob.marketType,
          },
          stops,
          activeCoachContract
        );
        if (check.matched) isSpecialContract = true;
      }
      const minPax = Number(activeCoachContract.minPassengers || 0);
      if (isSpecialContract && minPax > 0 && totalPassengers < minPax) {
        isSpecialContract = false;
      }
    }
  }

  if (isSpecialContract) {
    reward.special = Math.round(rewardJob * 2);
    await db.collection("specialcontracthistories").insertOne({
      guildId: NISMARA_GUILD_ID,
      driverId: discordId,
      jobId,
      gameId,
      contractCategory: jobCategory,
      destination: isCoach ? driverJob.destinationCity : driverJob.destinationCompany,
      source: isCoach ? driverJob.sourceCity : driverJob.sourceCompany,
      distanceKm: km,
      ncEarned: reward.special,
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

  // Active NC Event Multiplier (Silvia multi-event + division + Driving Score Grade A/S parity)
  const activeEvents = await db
    .collection("ncevents")
    .find({
      guildId: NISMARA_GUILD_ID,
      isActive: true,
      endAt: { $gt: now },
    })
    .toArray();

  let isActiveEvent = false;
  if (activeEvents.length > 0) {
    const evaluation = evaluateNcEventForJob(activeEvents, {
      gameId,
      gameMode,
      isCoach,
      statsType,
      drivingScore: user.drivingScore || null,
    });

    if (evaluation) {
      const { event: matchedEvent, totalMultiplier, gradeBonusAmount: rawGradeBonus } = evaluation;
      isActiveEvent = true;
      reward.event = Math.round(rewardJob * totalMultiplier);
      const baseEventAmount = Math.round(rewardJob * evaluation.baseMultiplier);
      const gradeBonusAmount = Math.max(0, reward.event - baseEventAmount);

      const partUpd = await db.collection("ncevents").updateOne(
        { _id: matchedEvent._id, "participants.discordId": discordId },
        {
          $inc: {
            "participants.$.totalEarned": reward.event,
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
                totalEarned: reward.event,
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

  // Individual User NC Boost Voucher
  let userBoostMultiplier = 0;
  if (
    user.ncBoost?.active &&
    user.ncBoost?.expiredAt &&
    new Date(user.ncBoost.expiredAt) > now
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

  if (user.isBooster) {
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
      reward.hardcore +
      reward.event +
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
  xp.booster = user.isBooster ? Math.round(km * 0.2) : 0;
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

    await db.collection("points").findOneAndUpdate(
      { guildId: NISMARA_GUILD_ID, userId: discordId },
      { $inc: { totalPoints: penalty.total } },
      { upsert: true }
    );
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

  pushHistory(
    isSpecialContract ? reward.special : reward.base,
    "earn",
    isSpecialContract ? `Special Contract Job #${jobId}` : `Standard Job #${jobId}`
  );
  pushHistory(reward.hardcore, "earn", `Hardcore mode bonus - Job #${jobId}`);
  pushHistory(reward.event, "earn", `NC Boost Event bonus - Job #${jobId}`);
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
    statsType === "Invalid Stats" ||
    Number(payload.speedingSeconds || 0) > 0;

  await db.collection("jobhistories").updateOne(
    { _id: driverJob._id },
    {
      $set: {
        tracker: "Nismara",
        gameId: gameId,
        game: gameName,
        gameMode: gameMode,
        statsType: statsType,
        jobCategory: jobCategory,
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
        routePath: (function () {
          const existingPath = Array.isArray(driverJob.routePath) ? driverJob.routePath : [];
          const newPoints = Array.isArray(payload.newRoutePoints)
            ? payload.newRoutePoints
            : Array.isArray(payload.routePath)
            ? payload.routePath
            : [];
          const combined = existingPath.concat(newPoints);
          if (combined.length > 15000) return combined.slice(-15000);
          return combined;
        })(),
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
        ncCost: cost,
        tax: {
          rate: taxRate,
          amount: taxAmount,
        },
        fines_events: finesEvents,
        discount: discount,
        xp: xp,
        maintenance_penalty: maintenancePenaltyAmount,
        penalty: penalty,
        completedAt: now,
        updatedAt: now,
      },
      $unset: { lockId: "", lockedAt: "" },
    }
  );

  // Update Special Contract progress if applicable (separated by contractCategory like Silvia)
  if (isSpecialContract) {
    const categoryFilter = isCoach
      ? { contractCategory: "coach" }
      : { $or: [{ contractCategory: "truck" }, { contractCategory: { $exists: false } }] };
    const incPayload = {
      completedContracts: 1,
      totalNCEarned: reward.total,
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
            "contributors.$.totalNC": reward.total,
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
                totalNC: reward.total,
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

  // Recalculate Driving Score (Silvia Opsi B Hybrid parity)
  let drivingScore = null;
  try {
    drivingScore = await recalculateAndSaveDrivingScore(db, discordId);
  } catch (dsErr) {
    console.error("[Driving Score Error]:", dsErr.message);
  }

  console.log(
    `[Job Complete] Job #${jobId} (${jobCategory}) COMPLETED by ${user.name} (${discordId}) | ${km} km | Mode: ${gameMode} | Stats: ${statsType} | Net Revenue: ${rewardTotal} NC | XP: +${xp.total} | Hardcore: ${hcEval.isEligible ? "YES (+" + hcEval.hardcorePoints + " HP)" : "NO"}`
  );

  return {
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
    fleetNumber: fleetDataObj.fleet_number,
    isHardcore: hcEval.isEligible,
    hardcoreEligible: hcEval.isEligible,
    isHardcoreEligibleAtStart: driverJob.isHardcoreEligibleAtStart ?? true,
    hardcoreDisqualifiedDuringTrip: Boolean(payload.hardcoreDisqualifiedDuringTrip),
    hardcorePoints: hcEval.hardcorePoints,
    deliveryStars: hcEval.deliveryRating.totalStars,
    deliveryRating: hcEval.deliveryRating,
    hardcoreDisqualifyReason: hcEval.disqualifyReason,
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
    },
    { returnDocument: "after", sort: { createdAt: -1 } }
  );

  const canceledJob = res?.value || res;
  if (!canceledJob) {
    return { canceled: false, message: "No active ONGOING job found to cancel." };
  }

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

  return {
    canceled: true,
    jobId: String(canceledJob.jobId),
    penaltyPointsAdded: CANCEL_PENALTY_POINTS,
  };
}

/**
 * Processes periodic / event-based job checkpointing.
 * Stores progress in `jobhistories.checkpoint` and appends sampled route coordinates to `routePath`.
 */
export async function processJobCheckpoint(db, user, payload) {
  const discordId = String(user.discordId || "");
  const gameId = normalizeGameId(payload.gameId);
  const reqJobId = payload.jobId ? String(payload.jobId) : "";

  const filter = {
    guildId: NISMARA_GUILD_ID,
    driverId: discordId,
    gameId: gameId,
    jobStatus: "ONGOING",
  };
  if (reqJobId) {
    filter.jobId = reqJobId;
  }

  const ongoingJob = await db
    .collection("jobhistories")
    .findOne(filter, { sort: { createdAt: -1 } });

  if (!ongoingJob) {
    return {
      saved: false,
      message: "No active ONGOING job found for checkpoint.",
    };
  }

  const now = new Date();
  const isCoach = (payload.jobCategory || ongoingJob.jobCategory) === "coach";
  const mappedStops =
    isCoach && Array.isArray(payload.stops) && payload.stops.length > 0
      ? mapJobStops(payload.stops)
      : ongoingJob.stops || [];

  const checkpointData = {
    jobCategory: isCoach ? "coach" : ongoingJob.jobCategory || "truck",
    currentStage: Number(payload.currentStage ?? ongoingJob.checkpoint?.currentStage ?? 0),
    stops: mappedStops,
    passengerSatisfaction: Number(
      payload.passengerSatisfaction ?? ongoingJob.checkpoint?.passengerSatisfaction ?? 100
    ),
    minPassengerSatisfaction: Number(
      payload.minPassengerSatisfaction ?? ongoingJob.checkpoint?.minPassengerSatisfaction ?? 100
    ),
    averageSpeedKmh: Math.round(
      Number(payload.averageSpeedKmh ?? ongoingJob.checkpoint?.averageSpeedKmh ?? 0)
    ),
    speedCompliance:
      payload.speedCompliance || ongoingJob.checkpoint?.speedCompliance || null,
    comfort: payload.comfort || ongoingJob.checkpoint?.comfort || null,
    drivenDistanceKm: Math.max(0, Number(payload.drivenDistanceKm || 0)),
    fuelUsedLiters: Math.max(0, Number(payload.fuelUsedLiters || 0)),
    maxSpeedKmh: Math.max(
      Number(payload.maxSpeedKmh || 0),
      Number(ongoingJob.checkpoint?.maxSpeedKmh || 0)
    ),
    fines: Array.isArray(payload.fines) ? payload.fines : ongoingJob.checkpoint?.fines || [],
    accumVehicleDamage: Math.max(0, Number(payload.accumVehicleDamage || 0)),
    accumTrailerDamage: Math.max(0, Number(payload.accumTrailerDamage || 0)),
    accumCargoDamage: Math.max(0, Number(payload.accumCargoDamage || 0)),
    durationSeconds: Math.max(0, Math.round(Number(payload.durationSeconds || 0))),
    lastPosX: Number(payload.lastPosX || 0),
    lastPosY: Number(payload.lastPosY || 0),
    lastPosZ: Number(payload.lastPosZ || 0),
    hardcoreDisqualified: Boolean(payload.hardcoreDisqualified || ongoingJob.hardcoreDisqualified),
    hardcoreDisqualifyReason:
      payload.hardcoreDisqualifyReason || ongoingJob.hardcoreDisqualifyReason || "",
    savedAt: now,
  };

  const updateDoc = {
    $set: {
      tracker: ongoingJob.tracker || "Nismara",
      checkpoint: checkpointData,
      updatedAt: now,
      ...(isCoach && mappedStops.length > 0 ? { stops: mappedStops } : {}),
    },
  };

  // If driver was disqualified in this session, flag it on the ongoing job
  if (payload.hardcoreDisqualified && !ongoingJob.hardcoreDisqualified) {
    updateDoc.$set.hardcoreDisqualified = true;
    updateDoc.$set.hardcoreDisqualifyReason =
      payload.hardcoreDisqualifyReason || "Disqualified during driving";
  }

  // Append new route breadcrumbs if provided
  if (Array.isArray(payload.newRoutePoints) && payload.newRoutePoints.length > 0) {
    const sanitizedPoints = payload.newRoutePoints
      .filter((pt) => pt && typeof pt.x === "number" && typeof pt.z === "number")
      .map((pt) => ({
        x: Math.round(pt.x),
        z: Math.round(pt.z),
        spd: Math.round(pt.spd || 0),
      }));

    if (sanitizedPoints.length > 0) {
      updateDoc.$push = {
        routePath: {
          $each: sanitizedPoints,
          $slice: -15000,
        },
      };
    }
  }

  await db.collection("jobhistories").updateOne({ _id: ongoingJob._id }, updateDoc);

  return {
    saved: true,
    jobId: String(ongoingJob.jobId),
    savedAt: now.toISOString(),
  };
}


