import express from "express";
import { authTracker } from "../middleware/authTracker.js";
import {
  getCacheJson,
  setCacheJson,
  getJobCheckpointState,
} from "../config/redis.js";
import { cleanPublicSpeedCompliance } from "../services/jobProcessor.js";

const router = express.Router();
const NISMARA_GUILD_ID = process.env.NISMARA_GUILD_ID || "863959415702028318";

/**
 * GET & POST /api/tracker/me
 * Returns the authenticated driver's profile, real NC balance (`currencies`),
 * points (`points`), personal garage (`garages`), and full fleet roster (`fleets`).
 * Backed by short-lived Redis cache (invalidated on any job/points mutation) to protect MongoDB Atlas.
 */
const handleMeRequest = async (req, res) => {
  try {
    const user = req.driverUser;
    const db = req.db;
    const now = new Date();

    const rawGameId = String(req.body?.gameId || req.headers["x-game-id"] || req.query?.gameId || "").toLowerCase();
    const mappedGameId =
      rawGameId === "ats" || rawGameId === "amtrucks" || rawGameId === "2"
        ? "2"
        : rawGameId === "eut2" || rawGameId === "ets2" || rawGameId === "1"
        ? "1"
        : "";

    const cacheKey = `cache:me:${String(user._id)}:${mappedGameId || "all"}`;
    const forceFresh = String(req.query?.fresh || "") === "1";
    if (!forceFresh) {
      const cachedPayload = await getCacheJson(cacheKey);
      if (cachedPayload) {
        return res.json(cachedPayload);
      }
    }

    const ongoingFilter = {
      guildId: NISMARA_GUILD_ID,
      driverId: String(user.discordId),
      jobStatus: "ONGOING",
    };
    if (mappedGameId) {
      ongoingFilter.gameId = mappedGameId;
    }

    const guildCacheKey = `cache:guildsettings:${NISMARA_GUILD_ID}`;
    const cachedGuildSettings = await getCacheJson(guildCacheKey);

    const [currencyDoc, pointsDoc, garageDoc, fleetDocs, ongoingJobDoc, fetchedGuildSettingsDoc, lastCompletedJobDoc] = await Promise.all([
      user.discordId
        ? db.collection("currencies").findOne({
            userId: String(user.discordId),
            guildId: NISMARA_GUILD_ID,
          })
        : Promise.resolve(null),
      user.discordId
        ? db.collection("points").findOne({
            userId: String(user.discordId),
            guildId: NISMARA_GUILD_ID,
          })
        : Promise.resolve(null),
      user.discordId
        ? db.collection("garages").findOne({
            $or: [{ discordId: String(user.discordId) }, { userId: user._id }],
          })
        : Promise.resolve(null),
      db
        .collection("fleets")
        .aggregate([
          {
            $match: {
              $or: [{ driver: user._id }, { owner: user._id }],
            },
          },
          {
            $lookup: {
              from: "fleetstores",
              localField: "model",
              foreignField: "_id",
              as: "modelInfo",
            },
          },
          {
            $unwind: {
              path: "$modelInfo",
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $lookup: {
              from: "fleetbrands",
              localField: "modelInfo.brand",
              foreignField: "_id",
              as: "brandInfo",
            },
          },
          {
            $unwind: {
              path: "$brandInfo",
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $sort: { id: 1 },
          },
        ])
        .toArray(),
      user.discordId
        ? db.collection("jobhistories").findOne(ongoingFilter, {
            sort: { createdAt: -1 },
            projection: { routePath: 0 },
          })
        : Promise.resolve(null),
      cachedGuildSettings
        ? Promise.resolve(cachedGuildSettings)
        : db.collection("guildsettings").findOne({ guildId: NISMARA_GUILD_ID }),
      user.discordId
        ? db.collection("jobhistories").findOne(
            {
              guildId: NISMARA_GUILD_ID,
              driverId: String(user.discordId),
              jobStatus: "COMPLETED",
            },
            {
              sort: { completedAt: -1, createdAt: -1 },
              projection: { routePath: 0 },
            }
          )
        : Promise.resolve(null),
    ]);

    const guildSettingsDoc = cachedGuildSettings || fetchedGuildSettingsDoc;
    if (!cachedGuildSettings && fetchedGuildSettingsDoc) {
      setCacheJson(guildCacheKey, fetchedGuildSettingsDoc, 300).catch(() => {});
    }

    // Hydrate fresher Redis checkpoint onto ongoingJobDoc if available
    let effectiveOngoingCheckpoint = ongoingJobDoc?.checkpoint || null;
    let effectiveHardcoreDisqualified = Boolean(ongoingJobDoc?.hardcoreDisqualified);
    let effectiveHardcoreReason = ongoingJobDoc?.hardcoreDisqualifyReason || "";
    if (ongoingJobDoc?.jobId) {
      const redisCp = await getJobCheckpointState(ongoingJobDoc.jobId);
      if (redisCp) {
        const mongoSavedMs = ongoingJobDoc.checkpoint?.savedAt
          ? new Date(ongoingJobDoc.checkpoint.savedAt).getTime()
          : 0;
        const redisSavedMs = redisCp.savedAt ? new Date(redisCp.savedAt).getTime() : 0;
        if (redisSavedMs >= mongoSavedMs || !effectiveOngoingCheckpoint) {
          effectiveOngoingCheckpoint = redisCp;
        }
        if (redisCp.hardcoreDisqualified) {
          effectiveHardcoreDisqualified = true;
          effectiveHardcoreReason = effectiveHardcoreReason || redisCp.hardcoreDisqualifyReason || "";
        }
      }
    }

    const actualNC =
      currencyDoc && typeof currencyDoc.totalNC === "number"
        ? currencyDoc.totalNC
        : user.nc ?? 0;

    const actualPoints =
      pointsDoc && typeof pointsDoc.totalPoints === "number"
        ? pointsDoc.totalPoints
        : 0;

    const insuranceActive = Boolean(
      user.insurance?.status &&
        (!user.insurance?.expiredAt || new Date(user.insurance.expiredAt) > now)
    );

    const nismaraPlusActive = Boolean(
      user.nismaraplus?.status &&
        (!user.nismaraplus?.expiredAt || new Date(user.nismaraplus.expiredAt) > now)
    );

    const basePointPrice = guildSettingsDoc?.pointPrice || 3000;
    const discountBooster = Boolean(user.isBooster) ? 500 : 0;
    const discountNismaraPlus = nismaraPlusActive ? 500 : 0;
    const totalDiscount = discountBooster + discountNismaraPlus;
    const finalPointPrice = Math.max(0, basePointPrice - totalDiscount);

    const safeboxStock = typeof garageDoc?.safeboxStock === "number" ? garageDoc.safeboxStock : 0;
    const safeboxLevel = typeof garageDoc?.safeboxLevel === "number" ? garageDoc.safeboxLevel : 1;
    const maxPenaltyTickets = 10 + (safeboxLevel - 1) * 5;

    const ncBoostActive = Boolean(
      user.ncBoost?.active &&
        (!user.ncBoost?.expiredAt || new Date(user.ncBoost.expiredAt) > now)
    );

    const topManagerActive = Boolean(
      user.topManager?.status &&
        (!user.topManager?.expiredAt || new Date(user.topManager.expiredAt) > now)
    );

    const responsePayload = {
      success: true,
      serverTime: now.toISOString(),
      discordRpcClientId: (process.env.DISCORD_CLIENT_ID || "").trim(),
      driver: {
        id: String(user._id),
        name: user.name || "Unknown Driver",
        email: user.email || "",
        image: user.image || "",
        bannerUrl: user.bannerUrl || "",
        backgroundUrl: user.backgroundUrl || "",
        discordId: user.discordId || "",
        discordRole: user.discordRole || "member",
        steamId: user.steamId || "",
        truckyId: user.truckyId ?? 0,
        truckersmpId: user.truckersmpId || "",

        level: user.level ?? 1,
        xp: user.xp ?? 0,
        nc: actualNC,
        totalNC: actualNC,
        totalNc: actualNC,
        points: actualPoints,
        penaltyPoints: actualPoints,
        pointPrice: basePointPrice,
        discountBooster,
        discountNismaraPlus,
        totalDiscount,
        finalPointPrice,
        safeboxTickets: safeboxStock,
        safeboxLevel,
        maxPenaltyTickets,
        joinedConvoy: user.joinedConvoy ?? 0,

        truckyRole: user.truckyRole || "Driver",
        truckyRoleColor: user.truckyRoleColor || "#efbf04",
        truckyRank: user.truckyRank || "Rookie",
        truckyRankColor: user.truckyRankColor || "#8e24aa",
        truckyColor: user.truckyColor || "#efbf04",

        isDriver: Boolean(user.isDriver),
        isOnLeave: Boolean(user.isOnLeave),
        isBooster: Boolean(user.isBooster),
        isGuildMember: Boolean(user.isGuildMember),
        isTmpDriver: Boolean(user.isTmpDriver),
        isHaulmpDriver: Boolean(user.isHaulmpDriver),
        isBestEmployeeETS2: Boolean(user.isBestEmployeeETS2),
        isBestEmployeeATS: Boolean(user.isBestEmployeeATS),

        insurance: {
          status: insuranceActive,
          rating: user.insurance?.rating ?? 0,
          startedAt: user.insurance?.startedAt
            ? new Date(user.insurance.startedAt).toISOString()
            : null,
          expiredAt: user.insurance?.expiredAt
            ? new Date(user.insurance.expiredAt).toISOString()
            : null,
        },
        nismaraplus: {
          status: nismaraPlusActive,
          startedAt: user.nismaraplus?.startedAt
            ? new Date(user.nismaraplus.startedAt).toISOString()
            : null,
          expiredAt: user.nismaraplus?.expiredAt
            ? new Date(user.nismaraplus.expiredAt).toISOString()
            : null,
          lastClaimAt: user.nismaraplus?.lastClaimAt
            ? new Date(user.nismaraplus.lastClaimAt).toISOString()
            : null,
        },
        ncBoost: {
          active: ncBoostActive,
          multiplier: user.ncBoost?.multiplier ?? 0,
          voucherTitle: user.ncBoost?.voucherTitle || "",
          voucherCode: user.ncBoost?.voucherCode || "",
          startedAt: user.ncBoost?.startedAt
            ? new Date(user.ncBoost.startedAt).toISOString()
            : null,
          expiredAt: user.ncBoost?.expiredAt
            ? new Date(user.ncBoost.expiredAt).toISOString()
            : null,
        },
        topManager: {
          status: topManagerActive,
          month: user.topManager?.month || "",
          awardedAt: user.topManager?.awardedAt
            ? new Date(user.topManager.awardedAt).toISOString()
            : null,
          expiredAt: user.topManager?.expiredAt
            ? new Date(user.topManager.expiredAt).toISOString()
            : null,
        },

        garage: garageDoc
          ? {
              id: String(garageDoc._id),
              status: garageDoc.status || "operational",
              fleetSlot: garageDoc.fleetSlot ?? 1,
              fleetSlotUsed: garageDoc.fleetSlotUsed ?? 0,
              fleetSlotLevel: garageDoc.fleetSlotLevel ?? garageDoc.fleetSlot ?? 1,
              fuelCapacity: garageDoc.fuelCapacity ?? 2000,
              fuelStock: garageDoc.fuelStock ?? 0,
              fuelTankLevel:
                garageDoc.fuelTankLevel ??
                Math.max(1, Math.round(((garageDoc.fuelCapacity ?? 2000) - 1000) / 1000)),
              safeboxLevel: safeboxLevel,
              safeboxStock: safeboxStock,
              maxPenaltyTickets: maxPenaltyTickets,
              operational_cost: garageDoc.operational_cost ?? 0,
              operationalCost: garageDoc.operational_cost ?? 0,
              fleet_operational_cost: garageDoc.fleet_operational_cost ?? 0,
              fleetOperationalCost: garageDoc.fleet_operational_cost ?? 0,
              fuel_operational_cost: garageDoc.fuel_operational_cost ?? 0,
              fuelOperationalCost: garageDoc.fuel_operational_cost ?? 0,
              safebox_operational_cost: garageDoc.safebox_operational_cost ?? 0,
              safeboxOperationalCost: garageDoc.safebox_operational_cost ?? 0,
              next_payment_date: garageDoc.next_payment_date
                ? new Date(garageDoc.next_payment_date).toISOString()
                : "",
              nextPaymentDate: garageDoc.next_payment_date
                ? new Date(garageDoc.next_payment_date).toISOString()
                : "",
            }
          : null,

        fleets: (fleetDocs || []).map((f) => ({
          id: f.id || "",
          mongoId: String(f._id),
          fleetNumber: f.fleet_number || "",
          fleetName: f.fleet_name || "",
          customName: f.customName || f.custom_name || "",
          customImage: f.customImage || f.custom_image || "",
          gameId: String(f.modelInfo?.game_id ?? f.game_id ?? "1"),
          odometer: f.odometer ?? 0,
          wheels: f.wheels || "4x2",
          status: f.status || "active",
          hasInsurance: Boolean(f.has_insurance),
          maintenanceNeeded: Boolean(f.maintenance_needed),
          maintenance_needed: Boolean(f.maintenance_needed),
          maintenanceStartDate: f.maintenance_start_date
            ? new Date(f.maintenance_start_date).toISOString()
            : "",
          maintenance_start_date: f.maintenance_start_date
            ? new Date(f.maintenance_start_date).toISOString()
            : "",
          maintenanceEndDate: f.maintenance_end_date
            ? new Date(f.maintenance_end_date).toISOString()
            : "",
          maintenance_end_date: f.maintenance_end_date
            ? new Date(f.maintenance_end_date).toISOString()
            : "",
          jobsCount: f.jobs_count ?? 0,
          jobs_count: f.jobs_count ?? 0,
          totalRevenue: f.total_revenue ?? 0,
          total_revenue: f.total_revenue ?? 0,
          totalFuelUsed: f.total_fuel_used ?? 0,
          total_fuel_used: f.total_fuel_used ?? 0,
          totalDamageCost: f.total_damage_cost ?? 0,
          total_damage_cost: f.total_damage_cost ?? 0,
          isAssignedDriver: String(f.driver) === String(user._id),
          inGameId: f.modelInfo?.in_game_id || "",
          modelName: f.modelInfo?.name || "",
          modelType: f.modelInfo?.type || "truck",
          photoUrl: f.customImage || f.modelInfo?.photo_url || "",
          brandName: f.brandInfo?.name || "",
          wear: {
            unfixEngine: f.wear?.unfix_engine ?? 0,
            unfixTransmission: f.wear?.unfix_transmission ?? 0,
            unfixBrakes: f.wear?.unfix_brakes ?? 0,
            unfixTires: f.wear?.unfix_tires ?? 0,
          },
          maintenance: {
            engine: f.maintenance?.engine ?? 50000,
            tires: f.maintenance?.tires ?? 20000,
            transmission: f.maintenance?.transmission ?? 70000,
            brakes: f.maintenance?.brakes ?? 35000,
          },
          lastMaintenance: {
            engine: f.last_maintenance?.engine ?? 0,
            tires: f.last_maintenance?.tires ?? 0,
            transmission: f.last_maintenance?.transmission ?? 0,
            brakes: f.last_maintenance?.brakes ?? 0,
          },
          last_maintenance: {
            engine: f.last_maintenance?.engine ?? 0,
            tires: f.last_maintenance?.tires ?? 0,
            transmission: f.last_maintenance?.transmission ?? 0,
            brakes: f.last_maintenance?.brakes ?? 0,
          },
        })),

        ongoingJob: ongoingJobDoc
          ? {
              jobId: String(ongoingJobDoc.jobId),
              tracker: ongoingJobDoc.tracker || "Trucky",
              jobCategory: ongoingJobDoc.jobCategory || "truck",
              totalPassengers: ongoingJobDoc.totalPassengers ?? 0,
              stops: Array.isArray(ongoingJobDoc.stops) ? ongoingJobDoc.stops : [],
              gameId: String(ongoingJobDoc.gameId || (ongoingJobDoc.game?.includes("American") ? "2" : "1")),
              game: ongoingJobDoc.game || (ongoingJobDoc.gameId === "2" ? "American Truck Simulator" : "Euro Truck Simulator 2"),
              gameMode: ongoingJobDoc.gameMode || "sp",
              lockedCargoPrice: ongoingJobDoc.lockedCargoPrice ?? 1.5,
              isSpecialContract: Boolean(ongoingJobDoc.isSpecialContract),
              sourceCity: ongoingJobDoc.sourceCity || "",
              destinationCity: ongoingJobDoc.destinationCity || "",
              cargoName: ongoingJobDoc.cargoName || "",
              isHardcoreEligibleAtStart: ongoingJobDoc.isHardcoreEligibleAtStart ?? true,
              hardcoreDisqualified: effectiveHardcoreDisqualified,
              hardcoreDisqualifyReason: effectiveHardcoreReason,
              checkpoint: effectiveOngoingCheckpoint
                ? {
                    jobCategory: effectiveOngoingCheckpoint.jobCategory || ongoingJobDoc.jobCategory || "truck",
                    currentStage: effectiveOngoingCheckpoint.currentStage ?? 0,
                    stops: Array.isArray(effectiveOngoingCheckpoint.stops) ? effectiveOngoingCheckpoint.stops : [],
                    passengerSatisfaction: effectiveOngoingCheckpoint.passengerSatisfaction ?? 100,
                    minPassengerSatisfaction: effectiveOngoingCheckpoint.minPassengerSatisfaction ?? 100,
                    averageSpeedKmh: effectiveOngoingCheckpoint.averageSpeedKmh ?? 0,
                    speedCompliance: cleanPublicSpeedCompliance(effectiveOngoingCheckpoint.speedCompliance),
                    comfort: effectiveOngoingCheckpoint.comfort || null,
                    drivenDistanceKm: effectiveOngoingCheckpoint.drivenDistanceKm ?? 0,
                    fuelUsedLiters: effectiveOngoingCheckpoint.fuelUsedLiters ?? 0,
                    maxSpeedKmh: effectiveOngoingCheckpoint.maxSpeedKmh ?? 0,
                    fines: effectiveOngoingCheckpoint.fines || [],
                    accumVehicleDamage: effectiveOngoingCheckpoint.accumVehicleDamage ?? 0,
                    accumTrailerDamage: effectiveOngoingCheckpoint.accumTrailerDamage ?? 0,
                    accumCargoDamage: effectiveOngoingCheckpoint.accumCargoDamage ?? 0,
                    durationSeconds: effectiveOngoingCheckpoint.durationSeconds ?? 0,
                    lastPosX: effectiveOngoingCheckpoint.lastPosX ?? 0,
                    lastPosY: effectiveOngoingCheckpoint.lastPosY ?? 0,
                    lastPosZ: effectiveOngoingCheckpoint.lastPosZ ?? 0,
                    hardcoreDisqualified: Boolean(effectiveOngoingCheckpoint.hardcoreDisqualified || effectiveHardcoreDisqualified),
                    hardcoreDisqualifyReason: effectiveOngoingCheckpoint.hardcoreDisqualifyReason || effectiveHardcoreReason || "",
                    savedAt: effectiveOngoingCheckpoint.savedAt
                      ? new Date(effectiveOngoingCheckpoint.savedAt).toISOString()
                      : null,
                  }
                : null,
            }
          : null,

        lastCompletedJob: lastCompletedJobDoc
          ? {
              jobId: String(lastCompletedJobDoc.jobId),
              tracker: lastCompletedJobDoc.tracker || "Trucky",
              jobCategory: lastCompletedJobDoc.jobCategory || "truck",
              totalPassengers: lastCompletedJobDoc.totalPassengers ?? 0,
              passengerSatisfaction: lastCompletedJobDoc.passengerSatisfaction ?? null,
              stops: Array.isArray(lastCompletedJobDoc.stops) ? lastCompletedJobDoc.stops : [],
              game: lastCompletedJobDoc.game || (lastCompletedJobDoc.gameId === "2" ? "American Truck Simulator" : "Euro Truck Simulator 2"),
              sourceCity: lastCompletedJobDoc.sourceCity || "",
              destinationCity: lastCompletedJobDoc.destinationCity || "",
              cargoName: lastCompletedJobDoc.cargoName || "",
              distanceKm: Math.round(lastCompletedJobDoc.distanceKm ?? lastCompletedJobDoc.checkpoint?.drivenDistanceKm ?? 0),
              revenue: lastCompletedJobDoc.revenue ?? 0,
              damagePercentage: parseFloat(
                (
                  Math.max(
                    lastCompletedJobDoc.checkpoint?.accumVehicleDamage ?? 0,
                    lastCompletedJobDoc.checkpoint?.accumTrailerDamage ?? 0,
                    lastCompletedJobDoc.checkpoint?.accumCargoDamage ?? 0
                  ) * 100
                ).toFixed(1)
              ),
              completedAt: lastCompletedJobDoc.completedAt
                ? new Date(lastCompletedJobDoc.completedAt).toISOString()
                : null,
            }
          : null,
      },
    };

    const cacheTtlSec = req.method === "GET" ? 25 : 10;
    setCacheJson(cacheKey, responsePayload, cacheTtlSec).catch(() => {});
    return res.json(responsePayload);
  } catch (err) {
    console.error("[/api/tracker/me Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Internal server error while fetching driver profile.",
    });
  }
};

router.get("/me", authTracker, handleMeRequest);
router.post("/me", authTracker, handleMeRequest);

export default router;
