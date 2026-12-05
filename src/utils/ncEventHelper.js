/**
 * ESM port of Silvia's ncEventHelper.js:
 * - Multi-event evaluation (picks highest totalMultiplier)
 * - Division filter (all | truck | coach)
 * - Tiered Driving Score Grade A/S extra boost gated by Real Miles
 */

export function isRealMilesStatsType(statsType) {
  if (!statsType || typeof statsType !== "string") return false;
  const normalized = statsType.toLowerCase().trim();
  if (!normalized) return false;
  if (normalized.includes("invalid") || normalized.includes("race")) {
    return false;
  }
  return normalized.includes("real");
}

export function matchesEventGameMode(eventType, rawGameMode) {
  if (!eventType || eventType === "all") return true;

  const evType = String(eventType).toLowerCase().replace(/\s+/g, "");
  const gm = String(rawGameMode || "sp")
    .toLowerCase()
    .replace(/\s+/g, "");

  if (evType === "truckersmp" || evType === "tmp") {
    return gm === "truckersmp" || gm === "tmp";
  }
  if (evType === "haulmp") {
    return gm === "haulmp";
  }
  if (evType === "singleplayer" || evType === "sp") {
    return gm === "sp" || gm === "singleplayer";
  }
  if (evType === "convoy") {
    return gm === "convoy";
  }
  return evType === gm;
}

export function matchesEventCategory(eventCategory, jobCategoryOrIsCoach) {
  const cat = String(eventCategory || "all").toLowerCase();
  if (cat === "all") return true;
  const resolved =
    typeof jobCategoryOrIsCoach === "string"
      ? jobCategoryOrIsCoach.toLowerCase()
      : jobCategoryOrIsCoach
      ? "coach"
      : "truck";
  if (cat === "coach") return resolved === "coach";
  if (cat === "car" || cat === "road_trip") return resolved === "car";
  if (cat === "truck") return resolved === "truck";
  return true;
}

export function evaluateNcEventForJob(
  events,
  { gameId, gameMode, isCoach, jobCategory, statsType, drivingScore }
) {
  if (!Array.isArray(events) || events.length === 0) return null;

  const isRealMiles = isRealMilesStatsType(statsType);
  const resolvedCategory = jobCategory || (isCoach ? "coach" : "truck");
  const isRankedActive = drivingScore?.status === "active";
  const driverGrade = isRankedActive
    ? String(drivingScore?.grade || "").toUpperCase()
    : null;

  let best = null;

  for (const ev of events) {
    if (!ev) continue;

    if (ev.gameId && ev.gameId !== "all" && String(ev.gameId) !== String(gameId)) {
      continue;
    }
    if (!matchesEventGameMode(ev.type, gameMode)) {
      continue;
    }
    if (!matchesEventCategory(ev.jobCategory, resolvedCategory)) {
      continue;
    }

    const baseMultiplier = Math.max(0, Number(ev.multiplier || 0));
    const dsBonus = ev.drivingScoreBonus || {};
    const bonusEnabled = Boolean(dsBonus.enabled);
    const requireRealMiles =
      dsBonus.requireRealMiles !== undefined
        ? Boolean(dsBonus.requireRealMiles)
        : true;
    const gradeABonus = Math.max(0, Number(dsBonus.gradeABonus ?? 0.1));
    const gradeSBonus = Math.max(0, Number(dsBonus.gradeSBonus ?? 0.2));

    let extraMultiplier = 0;
    let appliedGrade = null;
    let forfeitedByRaceMiles = false;
    let forfeitedGrade = null;

    const potentialBonus =
      driverGrade === "S"
        ? gradeSBonus
        : driverGrade === "A"
        ? gradeABonus
        : 0;

    if (bonusEnabled && potentialBonus > 0) {
      if (requireRealMiles && !isRealMiles) {
        forfeitedByRaceMiles = true;
        forfeitedGrade = driverGrade;
      } else {
        extraMultiplier = potentialBonus;
        appliedGrade = driverGrade;
      }
    }

    const totalMultiplier = Number((baseMultiplier + extraMultiplier).toFixed(4));

    if (
      !best ||
      totalMultiplier > best.totalMultiplier ||
      (totalMultiplier === best.totalMultiplier && baseMultiplier > best.baseMultiplier)
    ) {
      best = {
        event: ev,
        baseMultiplier,
        extraMultiplier,
        totalMultiplier,
        appliedGrade,
        forfeitedByRaceMiles,
        forfeitedGrade,
        isRealMiles,
      };
    }
  }

  return best;
}
