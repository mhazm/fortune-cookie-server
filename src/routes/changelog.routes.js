import { Router } from "express";
import { connectDB } from "../config/db.js";
import { getCacheJson, setCacheJson } from "../config/redis.js";

const router = Router();

const VALID_PRODUCTS = new Set(["web", "natasya", "tracker"]);

function normalizeVersion(raw) {
  return String(raw || "")
    .trim()
    .replace(/^v/i, "")
    .replace(/\s+/g, "");
}

function compareSemverDesc(versionA, versionB) {
  const parse = (v) => {
    const clean = normalizeVersion(v);
    const [core, pre = ""] = clean.split("-");
    const parts = core.split(".").map((n) => parseInt(n, 10) || 0);
    return {
      major: parts[0] || 0,
      minor: parts[1] || 0,
      patch: parts[2] || 0,
      pre,
    };
  };

  const a = parse(versionA);
  const b = parse(versionB);

  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;

  if (!a.pre && b.pre) return -1;
  if (a.pre && !b.pre) return 1;
  return b.pre.localeCompare(a.pre);
}

function sortEntriesDesc(entries) {
  return [...entries].sort((a, b) => {
    const verDiff = compareSemverDesc(a.version, b.version);
    if (verDiff !== 0) return verDiff;
    return new Date(b.releaseDate).getTime() - new Date(a.releaseDate).getTime();
  });
}

/**
 * GET /api/tracker/changelog
 * Reads published changelog entries directly from MongoDB `changelogs` collection
 * grouped by product: `web` (Website Transport), `natasya` (Bot Natasya), `tracker` (Nismara Companion).
 * Cached in Redis for 120s (pass `?fresh=1` to bypass cache).
 */
router.get("/", async (req, res) => {
  try {
    const productParam = String(req.query?.product || "all").trim().toLowerCase();
    const isFiltered = productParam && productParam !== "all";
    if (isFiltered && !VALID_PRODUCTS.has(productParam)) {
      return res.status(400).json({
        success: false,
        error: "Kategori produk changelog tidak valid.",
      });
    }

    const cacheKey = `cache:changelog:feed:${isFiltered ? productParam : "all"}`;
    if (String(req.query?.fresh || "") !== "1") {
      const cached = await getCacheJson(cacheKey);
      if (cached) {
        return res.json(cached);
      }
    }

    const db = await connectDB();
    const filter = { status: "published" };
    if (isFiltered) {
      filter.product = productParam;
    }

    const docs = await db
      .collection("changelogs")
      .find(filter)
      .sort({ releaseDate: -1, createdAt: -1 })
      .limit(150)
      .toArray();

    const serialized = docs.map((doc) => ({
      _id: String(doc._id),
      product: doc.product,
      version: doc.version || "0.0.0",
      title: doc.title || "",
      summary: doc.summary || "",
      releaseDate: doc.releaseDate
        ? new Date(doc.releaseDate).toISOString()
        : new Date().toISOString(),
      status: doc.status || "published",
      sections: {
        added: Array.isArray(doc.sections?.added) ? doc.sections.added : [],
        improved: Array.isArray(doc.sections?.improved) ? doc.sections.improved : [],
        fixed: Array.isArray(doc.sections?.fixed) ? doc.sections.fixed : [],
      },
      articleUrl: doc.articleUrl || null,
      highlightFeatureUrl: doc.highlightFeatureUrl || null,
      highlightFeatureLabel: doc.highlightFeatureLabel || null,
      publishedAt: doc.publishedAt ? new Date(doc.publishedAt).toISOString() : null,
    }));

    const grouped = {
      web: [],
      natasya: [],
      tracker: [],
    };

    for (const item of serialized) {
      if (grouped[item.product]) {
        grouped[item.product].push(item);
      }
    }

    grouped.web = sortEntriesDesc(grouped.web);
    grouped.natasya = sortEntriesDesc(grouped.natasya);
    grouped.tracker = sortEntriesDesc(grouped.tracker);

    const payload = {
      success: true,
      entries: sortEntriesDesc(serialized),
      entriesByProduct: grouped,
      counts: {
        web: grouped.web.length,
        natasya: grouped.natasya.length,
        tracker: grouped.tracker.length,
      },
      fetchedAt: new Date().toISOString(),
    };

    await setCacheJson(cacheKey, payload, 120);
    return res.json(payload);
  } catch (err) {
    console.error("[GET /api/tracker/changelog Error]:", err);
    return res.status(500).json({
      success: false,
      error: "Gagal memuat catatan perubahan dari database.",
    });
  }
});

export default router;
