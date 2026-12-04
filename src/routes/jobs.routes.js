import express from "express";
import { authTracker } from "../middleware/authTracker.js";
import { invalidateDriverMeCache } from "../config/redis.js";
import {
  processJobStart,
  processJobComplete,
  processJobCancel,
  processJobCheckpoint,
  processOfflineJobSync,
} from "../services/jobProcessor.js";

const router = express.Router();

/**
 * POST /api/tracker/jobs/start
 * Records a new ONGOING job in `jobhistories`, locks cargo price, and updates cargo demand.
 */
router.post("/jobs/start", authTracker, async (req, res) => {
  try {
    const result = await processJobStart(req.db, req.driverUser, req.body || {});
    await invalidateDriverMeCache(String(req.driverUser._id));
    return res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    console.error("[POST /api/tracker/jobs/start Error]:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to record job start.",
    });
  }
});

/**
 * POST /api/tracker/jobs/complete
 * Finalizes an ONGOING job in `jobhistories` (`COMPLETED`), calculates NC rewards,
 * expenses (service, fuel, rent, fines), penalties, XP, fleet wear, and updates wallet.
 */
router.post("/jobs/complete", authTracker, async (req, res) => {
  try {
    const result = await processJobComplete(req.db, req.driverUser, req.body || {});
    await invalidateDriverMeCache(String(req.driverUser._id));
    return res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    console.error("[POST /api/tracker/jobs/complete Error]:", err);
    return res.status(400).json({
      success: false,
      error: err.message || "Failed to complete job.",
    });
  }
});

/**
 * POST /api/tracker/jobs/checkpoint
 * Saves mid-job progress (driven distance, fuel, damage, coordinates, breadcrumb points)
 * to prevent data loss on crashes or quit-and-resume.
 */
router.post("/jobs/checkpoint", authTracker, async (req, res) => {
  try {
    const result = await processJobCheckpoint(req.db, req.driverUser, req.body || {});
    await invalidateDriverMeCache(String(req.driverUser._id));
    return res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    console.error("[POST /api/tracker/jobs/checkpoint Error]:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to save job checkpoint.",
    });
  }
});

/**
 * POST /api/tracker/jobs/cancel
 * Marks the driver's ONGOING job as `CANCELED` and applies the 5-point cancel penalty.
 */
router.post("/jobs/cancel", authTracker, async (req, res) => {
  try {
    const result = await processJobCancel(req.db, req.driverUser, req.body || {});
    await invalidateDriverMeCache(String(req.driverUser._id));
    return res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    console.error("[POST /api/tracker/jobs/cancel Error]:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to cancel job.",
    });
  }
});

/**
 * POST /api/tracker/jobs/sync-offline
 * Verifies locally recorded HMAC Hash Chain (`journalProof`) and processes a completed
 * or canceled job from the client Write-Ahead Outbox (idempotent by `clientJobUuid`).
 */
router.post("/jobs/sync-offline", authTracker, async (req, res) => {
  try {
    const result = await processOfflineJobSync(
      req.db,
      req.driverUser,
      req.body || {},
      req.trackerToken || ""
    );
    await invalidateDriverMeCache(String(req.driverUser._id));
    return res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    const statusCode = Number(err.statusCode || 400);
    console.error("[POST /api/tracker/jobs/sync-offline Error]:", err.message || err);
    return res.status(statusCode).json({
      success: false,
      ...(err.errorCode ? { errorCode: err.errorCode } : {}),
      error: err.message || "Failed to sync offline job.",
    });
  }
});

export default router;

