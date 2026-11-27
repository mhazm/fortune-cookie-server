import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CITIES_PATH = path.join(__dirname, "../data/cities.json");

let citiesData = { ets2: [], ats: [] };
try {
  const raw = fs.readFileSync(CITIES_PATH, "utf-8");
  citiesData = JSON.parse(raw);
} catch (err) {
  console.warn("[CityLocator] Failed to load cities.json:", err.message);
}

const IN_CITY_RADIUS_M = 1500;
const AROUND_CITY_RADIUS_M = 7500;

/**
 * Returns the in-memory list of known SCS cities for the given gameId ("1" = ETS2, "2" = ATS).
 */
export function getCitiesByGame(gameId) {
  const isAts = String(gameId) === "2" || String(gameId).toLowerCase() === "ats";
  return isAts ? citiesData.ats || [] : citiesData.ets2 || [];
}

/**
 * Finds the nearest known SCS city for the given gameId ("1" = ETS2, "2" = ATS)
 * and world coordinates (x, z in meters).
 */
export function findNearestCity(gameId, x, z) {
  const numX = Number(x);
  const numZ = Number(z);
  if (!Number.isFinite(numX) || !Number.isFinite(numZ) || (numX === 0 && numZ === 0)) {
    return null;
  }

  const isAts = String(gameId) === "2" || String(gameId).toLowerCase() === "ats";
  const list = isAts ? citiesData.ats || [] : citiesData.ets2 || [];
  if (list.length === 0) return null;

  let best = null;
  let bestDistSq = Infinity;

  for (const city of list) {
    const dx = numX - city.x;
    const dz = numZ - city.z;
    const distSq = dx * dx + dz * dz;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      best = city;
    }
  }

  if (!best) return null;
  return {
    id: best.id,
    name: best.name,
    country: best.country,
    distanceMeters: Math.round(Math.sqrt(bestDistSq)),
  };
}

/**
 * Resolves a human-friendly live location label & last-known city string from coordinates
 * and optional active job route context (sourceCity / destinationCity for map mods like Indonesia/ProMods).
 */
export function resolveLocationLabel(gameId, x, z, routeContext = {}) {
  const isAts = String(gameId) === "2" || String(gameId).toLowerCase() === "ats";
  const gameShort = isAts ? "ATS" : "ETS2";
  const sourceCity = String(routeContext?.sourceCity || "").trim();
  const destinationCity = String(routeContext?.destinationCity || "").trim();

  const nearest = findNearestCity(gameId, x, z);

  if (nearest && nearest.distanceMeters <= IN_CITY_RADIUS_M) {
    const cityDisplay = nearest.country ? `${nearest.name}, ${nearest.country}` : nearest.name;
    return {
      nearestCity: nearest.name,
      nearestCountry: nearest.country || "",
      distanceMeters: nearest.distanceMeters,
      locationLabel: `Driving in ${nearest.name}`,
      lastLocation: cityDisplay,
    };
  }

  if (nearest && nearest.distanceMeters <= AROUND_CITY_RADIUS_M) {
    const cityDisplay = nearest.country ? `${nearest.name}, ${nearest.country}` : nearest.name;
    return {
      nearestCity: nearest.name,
      nearestCountry: nearest.country || "",
      distanceMeters: nearest.distanceMeters,
      locationLabel: `Driving around ${nearest.name}`,
      lastLocation: cityDisplay,
    };
  }

  // Fallback for custom map mods (e.g. Indonesian maps, ProMods far edges) or far highway segments
  if (sourceCity && destinationCity) {
    return {
      nearestCity: null,
      nearestCountry: "",
      distanceMeters: nearest ? nearest.distanceMeters : null,
      locationLabel: `On Route: ${sourceCity} → ${destinationCity}`,
      lastLocation: `${sourceCity} → ${destinationCity}`,
    };
  }

  if (sourceCity) {
    return {
      nearestCity: sourceCity,
      nearestCountry: "",
      distanceMeters: nearest ? nearest.distanceMeters : null,
      locationLabel: `Driving around ${sourceCity}`,
      lastLocation: sourceCity,
    };
  }

  return {
    nearestCity: null,
    nearestCountry: "",
    distanceMeters: nearest ? nearest.distanceMeters : null,
    locationLabel: `Driving in ${gameShort}`,
    lastLocation: gameShort,
  };
}
