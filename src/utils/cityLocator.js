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

function normalizeCityKey(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  // Strip optional ", Country" or " (State)" suffix if ever appended
  const base = s.split(",")[0].replace(/\s*\([^)]*\)\s*$/, "").trim();
  const latin = base
    .toLowerCase()
    .replace(/ł/g, "l")
    .replace(/ø/g, "o")
    .replace(/đ/g, "d")
    .replace(/ß/g, "ss")
    .replace(/æ/g, "ae")
    .replace(/œ/g, "oe")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return latin || base.toLowerCase();
}

function buildOfficialCityIndex(list = []) {
  const nameSet = new Set();
  const publicList = [];

  for (const city of list) {
    if (!city || !city.name) continue;
    publicList.push({
      id: city.id,
      name: city.name,
      country: city.country || "",
      x: Number(city.x),
      z: Number(city.z),
    });

    const primaryKey = normalizeCityKey(city.name);
    if (primaryKey) nameSet.add(primaryKey);
    if (city.id) nameSet.add(normalizeCityKey(String(city.id).replace(/_/g, " ")));
    if (Array.isArray(city.aliases)) {
      for (const alias of city.aliases) {
        const k = normalizeCityKey(alias);
        if (k) nameSet.add(k);
      }
    }
  }

  return { nameSet, publicList };
}

const ets2Index = buildOfficialCityIndex(citiesData.ets2);
const atsIndex = buildOfficialCityIndex(citiesData.ats);

function getGameIndex(gameId) {
  const isAts = String(gameId) === "2" || String(gameId).toLowerCase() === "ats";
  return isAts ? atsIndex : ets2Index;
}

/**
 * Returns true if the given city name matches an official ETS2/ATS city
 * (including localized names & diacritic-insensitive variants).
 */
export function isKnownOfficialCity(gameId, cityName) {
  const key = normalizeCityKey(cityName);
  if (!key) return false;
  return getGameIndex(gameId).nameSet.has(key);
}

/**
 * Returns the in-memory list of known SCS cities for the given gameId ("1" = ETS2, "2" = ATS).
 * Strips internal alias arrays so the public `/telemetry/cities` payload stays lightweight.
 */
export function getCitiesByGame(gameId) {
  return getGameIndex(gameId).publicList;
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

  const list = getGameIndex(gameId).publicList;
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
 * and optional active job route context (sourceCity / destinationCity / mapId for custom maps).
 */
export function resolveLocationLabel(gameId, x, z, routeContext = {}) {
  const isAts = String(gameId) === "2" || String(gameId).toLowerCase() === "ats";
  const gameShort = isAts ? "ATS" : "ETS2";
  const sourceCity = String(routeContext?.sourceCity || "").trim();
  const destinationCity = String(routeContext?.destinationCity || "").trim();
  const mapId = String(routeContext?.mapId || "").trim().toLowerCase();
  const mapName = String(routeContext?.mapName || "").trim();
  const mapDisplay = mapName || gameShort;

  // Custom-Map Guard:
  // 1) Explicit non-vanilla mapId (e.g. "indonesia", "jrr", "icm"), OR
  // 2) Active job whose origin & destination are both unknown in official ETS2/ATS cities
  //    (prevents standalone maps reusing coordinates near (0,0) from falsely matching Europe/US cities).
  const isExplicitCustomMap =
    Boolean(mapId) && mapId !== "ets2" && mapId !== "ats";
  const hasRouteContext = Boolean(sourceCity || destinationCity);
  const isUnknownCustomRoute =
    hasRouteContext &&
    !(sourceCity && isKnownOfficialCity(gameId, sourceCity)) &&
    !(destinationCity && isKnownOfficialCity(gameId, destinationCity));

  if (isExplicitCustomMap || isUnknownCustomRoute) {
    if (sourceCity && destinationCity) {
      return {
        nearestCity: null,
        nearestCountry: "",
        distanceMeters: null,
        isCustomMap: true,
        locationLabel: `On Route: ${sourceCity} → ${destinationCity}`,
        lastLocation: `${sourceCity} → ${destinationCity}`,
      };
    }
    if (sourceCity || destinationCity) {
      const city = sourceCity || destinationCity;
      return {
        nearestCity: city,
        nearestCountry: "",
        distanceMeters: null,
        isCustomMap: true,
        locationLabel: `Driving around ${city}`,
        lastLocation: city,
      };
    }
    return {
      nearestCity: null,
      nearestCountry: "",
      distanceMeters: null,
      isCustomMap: true,
      locationLabel: `Driving in ${mapDisplay}`,
      lastLocation: mapDisplay,
    };
  }

  const nearest = findNearestCity(gameId, x, z);

  if (nearest && nearest.distanceMeters <= IN_CITY_RADIUS_M) {
    const cityDisplay = nearest.country ? `${nearest.name}, ${nearest.country}` : nearest.name;
    return {
      nearestCity: nearest.name,
      nearestCountry: nearest.country || "",
      distanceMeters: nearest.distanceMeters,
      isCustomMap: false,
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
      isCustomMap: false,
      locationLabel: `Driving around ${nearest.name}`,
      lastLocation: cityDisplay,
    };
  }

  // Fallback for add-on map edges (e.g. ProMods Iceland/Middle East) or long highway stretches
  if (sourceCity && destinationCity) {
    return {
      nearestCity: null,
      nearestCountry: "",
      distanceMeters: nearest ? nearest.distanceMeters : null,
      isCustomMap: false,
      locationLabel: `On Route: ${sourceCity} → ${destinationCity}`,
      lastLocation: `${sourceCity} → ${destinationCity}`,
    };
  }

  if (sourceCity) {
    return {
      nearestCity: sourceCity,
      nearestCountry: "",
      distanceMeters: nearest ? nearest.distanceMeters : null,
      isCustomMap: false,
      locationLabel: `Driving around ${sourceCity}`,
      lastLocation: sourceCity,
    };
  }

  return {
    nearestCity: null,
    nearestCountry: "",
    distanceMeters: nearest ? nearest.distanceMeters : null,
    isCustomMap: false,
    locationLabel: `Driving in ${gameShort}`,
    lastLocation: gameShort,
  };
}
