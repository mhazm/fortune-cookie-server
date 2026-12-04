/**
 * One-time migration utility: offloads legacy embedded `routePath` arrays from
 * MongoDB `jobhistories` documents into Cloudflare R2 (`job/<jobId>`), then
 * unsets `routePath` from MongoDB to reclaim storage & WiredTiger RAM cache.
 *
 * SAFETY: Runs in `--dry-run` mode by default (ZERO writes to MongoDB or R2).
 * Pass `--execute` explicitly to perform the migration.
 *
 * Usage:
 *   node scripts/migrate-routepaths-to-r2.mjs               # Dry-run preview
 *   node scripts/migrate-routepaths-to-r2.mjs --execute     # Upload to R2 + $unset routePath
 *   node scripts/migrate-routepaths-to-r2.mjs --execute --limit=50
 */
import "dotenv/config";
import { MongoClient } from "mongodb";
import {
  encodeRoutePayload,
  getR2RouteConfig,
  uploadJobRouteToR2,
} from "../src/utils/r2RouteStorage.js";

function parseArgs(argv) {
  const args = {
    execute: false,
    limit: 0,
    batchConcurrency: 5,
  };

  for (const token of argv) {
    if (token === "--execute") args.execute = true;
    else if (token.startsWith("--limit=")) {
      const parsed = Number(token.slice("--limit=".length));
      if (Number.isFinite(parsed) && parsed > 0) args.limit = Math.floor(parsed);
    } else if (token.startsWith("--concurrency=")) {
      const parsed = Number(token.slice("--concurrency=".length));
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 20) {
        args.batchConcurrency = Math.floor(parsed);
      }
    }
  }

  return args;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(2)} ${units[idx]}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mongoUri = process.env.MONGO_URI;

  if (!mongoUri) {
    console.error("ERROR: MONGO_URI is not set in environment.");
    process.exit(1);
  }

  const r2Cfg = getR2RouteConfig();
  if (args.execute && !r2Cfg.configured) {
    console.error(
      "ERROR: R2 route storage env vars (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_ROUTES_BUCKET, R2_ROUTES_PUBLIC_URL) must be configured before running with --execute."
    );
    process.exit(1);
  }

  console.log(
    `[Migrate RoutePaths] Mode: ${args.execute ? "EXECUTE (WRITE)" : "DRY-RUN (READ-ONLY)"}`
  );
  console.log(
    `[Migrate RoutePaths] Target R2 Public Base: ${r2Cfg.publicBaseUrl || "(not set)"} (Bucket: ${r2Cfg.bucket || "(not set)"})`
  );

  const client = new MongoClient(mongoUri);
  await client.connect();

  try {
    const db = client.db();
    const col = db.collection("jobhistories");

    // Only migrate finished/canceled jobs that still carry an embedded routePath field.
    const filter = {
      jobStatus: { $ne: "ONGOING" },
      routePath: { $exists: true },
    };

    const totalMatching = await col.countDocuments(filter);
    console.log(
      `[Migrate RoutePaths] Found ${totalMatching} non-ONGOING jobhistories docs containing legacy routePath.`
    );

    if (totalMatching === 0) {
      console.log("[Migrate RoutePaths] Nothing to migrate. MongoDB is already clean!");
      return;
    }

    let cursor = col.find(filter, {
      projection: { _id: 1, jobId: 1, gameId: 1, jobStatus: 1, routePath: 1, routePathUrl: 1 },
    });
    if (args.limit > 0) {
      cursor = cursor.limit(args.limit);
    }

    let processed = 0;
    let uploadedCount = 0;
    let emptyClearedCount = 0;
    let failedCount = 0;
    let totalRawBytes = 0;
    let totalGzipBytes = 0;
    let totalPoints = 0;

    const queue = [];

    const processDoc = async (doc) => {
      const jobId = String(doc.jobId || doc._id);
      const gameId = String(doc.gameId || "1");
      const rawRoute = Array.isArray(doc.routePath) ? doc.routePath : [];
      const encoded = encodeRoutePayload({ jobId, gameId, points: rawRoute });

      totalRawBytes += encoded.rawBytes;
      totalGzipBytes += encoded.gzipBytes;
      totalPoints += encoded.pointsCount;
      processed++;

      if (!args.execute) {
        if (encoded.pointsCount > 0) uploadedCount++;
        else emptyClearedCount++;
        return;
      }

      if (encoded.pointsCount === 0) {
        await col.updateOne(
          { _id: doc._id },
          {
            $set: { routePointsCount: 0 },
            $unset: { routePath: "" },
          }
        );
        emptyClearedCount++;
        return;
      }

      const uploadRes = await uploadJobRouteToR2(
        { jobId, gameId, points: rawRoute },
        { timeoutMs: 10000 }
      );

      if (!uploadRes.uploaded || !uploadRes.routePathUrl) {
        failedCount++;
        console.warn(
          `[Migrate RoutePaths] Skipped MongoDB $unset for Job #${jobId} because R2 upload failed (${uploadRes.reason}).`
        );
        return;
      }

      await col.updateOne(
        { _id: doc._id },
        {
          $set: {
            routePathUrl: uploadRes.routePathUrl,
            routePointsCount: uploadRes.pointsCount,
          },
          $unset: { routePath: "" },
        }
      );
      uploadedCount++;
    };

    for await (const doc of cursor) {
      const task = processDoc(doc);
      queue.push(task);

      if (queue.length >= args.batchConcurrency) {
        await Promise.all(queue.splice(0, queue.length));
        if (processed % 50 === 0) {
          console.log(
            `[Migrate RoutePaths] Progress: ${processed}/${args.limit || totalMatching} docs (uploaded=${uploadedCount}, emptyCleared=${emptyClearedCount}, failed=${failedCount})`
          );
        }
      }
    }

    if (queue.length > 0) {
      await Promise.all(queue);
    }

    console.log("\n=== Migration Summary ===");
    console.log(`Mode             : ${args.execute ? "EXECUTE" : "DRY-RUN"}`);
    console.log(`Processed docs   : ${processed}`);
    console.log(`With route pts   : ${uploadedCount}`);
    console.log(`Empty cleared    : ${emptyClearedCount}`);
    console.log(`Failed uploads   : ${failedCount}`);
    console.log(`Total points     : ${totalPoints.toLocaleString()}`);
    console.log(`Est. JSON freed  : ${formatBytes(totalRawBytes)} (BSON in MongoDB is typically ~1.5x larger)`);
    console.log(`Total R2 gzipped : ${formatBytes(totalGzipBytes)}`);

    if (!args.execute) {
      console.log(
        "\nDry-run complete. Re-run with `--execute` to upload to R2 and remove `routePath` from MongoDB."
      );
    }
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error("[Migrate RoutePaths] Fatal error:", err);
  process.exit(1);
});
