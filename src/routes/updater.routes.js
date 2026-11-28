import express from "express";

const router = express.Router();

const getReleasesBaseUrl = () =>
  (process.env.RELEASES_BASE_URL || "https://releases.nismara.web.id").trim().replace(/\/+$/, "");

/**
 * @route GET /api/tracker/version
 * @desc Public version requirements check endpoint for clients & companions
 */
router.get("/version", (_req, res) => {
  const minVersion = process.env.MIN_TRACKER_VERSION || "1.0.4";
  const latestVersion = process.env.LATEST_TRACKER_VERSION || "1.0.4-beta";
  const releasesBaseUrl = getReleasesBaseUrl();
  res.json({
    success: true,
    minVersion,
    latestVersion,
    manifestUrl: `${releasesBaseUrl}/latest.json`,
    downloadUrl: `${releasesBaseUrl}/latest/Nismara-Companion-Setup.exe`,
  });
});

/**
 * @route GET /api/tracker/update.json
 * @desc Tauri v2 Auto-Updater Manifest Redirect -> Cloudflare R2
 */
router.get("/update.json", (_req, res) => {
  const releasesBaseUrl = getReleasesBaseUrl();
  res.redirect(302, `${releasesBaseUrl}/latest.json`);
});

export default router;

