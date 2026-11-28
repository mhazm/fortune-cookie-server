import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { connectDB } from "./src/config/db.js";
import meRoutes from "./src/routes/me.routes.js";
import jobsRoutes from "./src/routes/jobs.routes.js";
import pointsRoutes from "./src/routes/points.routes.js";
import updaterRoutes from "./src/routes/updater.routes.js";
import eventsRoutes from "./src/routes/events.routes.js";
import newsRoutes from "./src/routes/news.routes.js";
import changelogRoutes from "./src/routes/changelog.routes.js";
import telemetryRoutes from "./src/routes/telemetry.routes.js";
import authRoutes from "./src/routes/auth.routes.js";
import { initRedis } from "./src/config/redis.js";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3100);

// Trust reverse proxy headers (Cloudflare / Nginx X-Forwarded-For / X-Forwarded-Proto)
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use(
  cors({
    origin: "*",
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "x-tracker-token",
      "x-plugin-version",
      "x-tracker-version",
      "x-game-id",
      "x-steam-id",
      "x-nismara-client",
      "x-nismara-device-id",
      "x-nismara-device-name",
      "x-nismara-device-os",
      "x-nismara-game",
      "x-nismara-timestamp",
      "x-nismara-nonce",
      "x-nismara-signature",
    ],
  })
);
app.use(
  express.json({
    limit: "2mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Lightweight API Request Logger (never logs sensitive token substrings)
app.use((req, _res, next) => {
  if (req.url.startsWith("/api/")) {
    const hasAuth = Boolean(req.headers["x-tracker-token"] || req.headers["authorization"]);
    const clientTag = String(req.headers["x-nismara-client"] || "unsigned").slice(0, 32);
    console.log(`[HTTP API] ${req.method} ${req.url} (Auth: ${hasAuth ? "yes" : "no"}, Client: ${clientTag})`);
  }
  next();
});

// Health check endpoint
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "nismara-tracker-server",
    timestamp: new Date().toISOString(),
  });
});

// Mount Tracker API routes
app.use("/api/tracker/auth", authRoutes);
app.use("/api/tracker", meRoutes);
app.use("/api/tracker", jobsRoutes);
app.use("/api/tracker", telemetryRoutes);
app.use("/api/tracker/points", pointsRoutes);
app.use("/api/tracker", updaterRoutes);
app.use("/api/tracker/events", eventsRoutes);
app.use("/api/tracker/news", newsRoutes);
app.use("/api/tracker/articles", newsRoutes);
app.use("/api/tracker/changelog", changelogRoutes);

async function bootstrap() {
  try {
    await connectDB();
    initRedis();
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`=========================================================`);
      console.log(`🚀 Nismara Tracker Server running on http://localhost:${PORT}`);
      console.log(`   - GET  http://localhost:${PORT}/api/tracker/me`);
      console.log(`   - POST http://localhost:${PORT}/api/tracker/jobs/start`);
      console.log(`   - POST http://localhost:${PORT}/api/tracker/jobs/checkpoint`);
      console.log(`   - POST http://localhost:${PORT}/api/tracker/jobs/complete`);
      console.log(`   - POST http://localhost:${PORT}/api/tracker/jobs/cancel`);
      console.log(`   - POST http://localhost:${PORT}/api/tracker/telemetry/live`);
      console.log(`   - GET  http://localhost:${PORT}/api/tracker/telemetry/live-map`);
      console.log(`   - POST http://localhost:${PORT}/api/tracker/points/pay`);
      console.log(`   - POST http://localhost:${PORT}/api/tracker/points/use-ticket`);
      console.log(`=========================================================`);
    });
  } catch (err) {
    console.error("[Bootstrap Fatal Error]:", err);
    process.exit(1);
  }
}

bootstrap();

