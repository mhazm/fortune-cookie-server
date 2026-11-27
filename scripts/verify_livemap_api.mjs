import assert from "node:assert/strict";
import { getCitiesByGame } from "../src/utils/cityLocator.js";

// 1. Verify in-memory cities endpoint data for ETS2 & ATS
const ets2Cities = getCitiesByGame("1");
const atsCities = getCitiesByGame("2");
assert.ok(ets2Cities.length > 50, `Expected >50 ETS2 cities, got ${ets2Cities.length}`);
assert.ok(atsCities.length > 20, `Expected >20 ATS cities, got ${atsCities.length}`);

for (const sample of [ets2Cities[0], atsCities[0]]) {
  assert.ok(typeof sample.name === "string" && sample.name.length > 0);
  assert.ok(typeof sample.x === "number" && Number.isFinite(sample.x));
  assert.ok(typeof sample.z === "number" && Number.isFinite(sample.z));
}

// 2. Verify live-map route module imports cleanly without syntax/runtime errors
const telemetryRouterMod = await import("../src/routes/telemetry.routes.js");
assert.ok(telemetryRouterMod.default, "telemetry.routes.js should export Express router");

console.log(
  `[PASS] verify_livemap_api.mjs — ETS2 cities: ${ets2Cities.length}, ATS cities: ${atsCities.length}, telemetry router loaded cleanly.`
);
