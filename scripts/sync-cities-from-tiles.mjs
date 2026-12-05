#!/usr/bin/env node
/**
 * Regenerates `src/data/cities.json` from exported SCS map-tiles metadata
 * (`Cities.json` + `Countries.json` for ETS2 and ATS).
 *
 * Usage:
 *   node scripts/sync-cities-from-tiles.mjs [mapTilesRootDir]
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_MAP_TILES_DIR = path.resolve(__dirname, "../../map-tiles");
const mapTilesDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : DEFAULT_MAP_TILES_DIR;
const outputPath = path.resolve(__dirname, "../src/data/cities.json");

function normalizeKey(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/ł/g, "l")
    .replace(/ø/g, "o")
    .replace(/đ/g, "d")
    .replace(/ß/g, "ss")
    .replace(/æ/g, "ae")
    .replace(/œ/g, "oe")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function buildGameCities(gameKey) {
  const citiesFile = path.join(mapTilesDir, gameKey, "Cities.json");
  const countriesFile = path.join(mapTilesDir, gameKey, "Countries.json");

  if (!fs.existsSync(citiesFile) || !fs.existsSync(countriesFile)) {
    throw new Error(`Missing map-tiles JSON for ${gameKey} in ${mapTilesDir}`);
  }

  const rawCities = JSON.parse(fs.readFileSync(citiesFile, "utf-8"));
  const rawCountries = JSON.parse(fs.readFileSync(countriesFile, "utf-8"));

  const countryById = new Map();
  const countryBySlug = new Map();
  for (const c of rawCountries) {
    const enCountry = String(
      c?.LocalizedNames?.en_us ||
        c?.LocalizedNames?.en_gb ||
        c?.Name ||
        ""
    ).trim();
    if (c?.CountryId !== undefined) {
      countryById.set(c.CountryId, enCountry);
    }
    if (enCountry) {
      countryBySlug.set(normalizeKey(enCountry), enCountry);
    }
  }

  // First pass: count duplicate city slugs so same-name US cities (e.g. Kansas City KS/MO)
  // get disambiguated unique IDs.
  const slugCounts = new Map();
  const seenExactCoord = new Set();
  const prepared = [];

  for (const raw of rawCities) {
    const x = Number(raw?.X);
    const z = Number(raw?.Y); // SCS 2D map-tiles Y corresponds to 3D world Z
    const enName = String(
      raw?.LocalizedNames?.en_gb ||
        raw?.LocalizedNames?.en_us ||
        raw?.Name ||
        ""
    ).trim();
    if (!enName || !Number.isFinite(x) || !Number.isFinite(z)) continue;

    const country =
      countryById.get(raw?.CountryId) ||
      countryBySlug.get(normalizeKey(raw?.Country)) ||
      String(raw?.Country || "").trim();

    // Deduplicate identical (name, country, rounded coords) entries from SCS map exports (e.g. Lewiston, Idaho)
    const exactKey = `${normalizeKey(enName)}|${normalizeKey(country)}|${Math.round(x)}|${Math.round(z)}`;
    if (seenExactCoord.has(exactKey)) continue;
    seenExactCoord.add(exactKey);

    const baseSlug = normalizeKey(enName);
    slugCounts.set(baseSlug, (slugCounts.get(baseSlug) || 0) + 1);

    // Collect distinct alternative / localized names (e.g. München, Nürnberg, Praha, Köln)
    // so the server recognizes official cities regardless of player game language.
    const primaryNorm = normalizeKey(enName);
    const seenAliasNorms = new Set([primaryNorm]);
    const aliases = [];

    const addAlias = (candidate) => {
      const clean = String(candidate || "").trim();
      if (!clean) return;
      // Keep aliases that are either Latin-script distinct forms or exact non-Latin localized strings
      const norm = normalizeKey(clean);
      const key = norm || clean.toLowerCase();
      if (seenAliasNorms.has(key)) return;
      seenAliasNorms.add(key);
      aliases.push(clean);
    };

    addAlias(raw?.Name);
    if (raw?.LocalizedNames && typeof raw.LocalizedNames === "object") {
      // Prioritize commonly used game locales first
      const preferredLocales = [
        "en_us",
        "en_gb",
        "de_de",
        "fr_fr",
        "pl_pl",
        "cs_cz",
        "it_it",
        "es_es",
        "nl_nl",
        "sv_se",
        "no_no",
        "da_dk",
        "fi_fi",
        "hu_hu",
        "ro_ro",
        "hr_hr",
        "sk_sk",
        "sl_sl",
        "tr_tr",
        "pt_pt",
        "pt_br",
        "lt_lt",
        "lv_lv",
        "et_ee",
        "sr_sp",
        "vi_vn",
        "ru_ru",
        "uk_uk",
        "bg_bg",
        "el_gr",
      ];
      for (const loc of preferredLocales) {
        addAlias(raw.LocalizedNames[loc]);
      }
      for (const val of Object.values(raw.LocalizedNames)) {
        addAlias(val);
      }
    }

    prepared.push({
      baseSlug,
      name: enName,
      country,
      x: Math.round(x),
      z: Math.round(z),
      aliases,
    });
  }

  const usedIds = new Set();
  const result = prepared.map((item) => {
    let id = item.baseSlug;
    if ((slugCounts.get(item.baseSlug) || 0) > 1 && item.country) {
      id = `${item.baseSlug}_${normalizeKey(item.country)}`;
    }
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}_${suffix}`)) suffix++;
      id = `${id}_${suffix}`;
    }
    usedIds.add(id);

    const entry = {
      id,
      name: item.name,
      country: item.country,
      x: item.x,
      z: item.z,
    };
    if (item.aliases.length > 0) {
      entry.aliases = item.aliases;
    }
    return entry;
  });

  result.sort((a, b) => a.id.localeCompare(b.id));
  return result;
}

const ets2 = buildGameCities("ets2");
const ats = buildGameCities("ats");

const payload = { ets2, ats };
const jsonText = JSON.stringify(payload, null, 2) + "\n";
fs.writeFileSync(outputPath, jsonText, "utf-8");

console.log(
  `[sync-cities] Wrote ${outputPath} (${(Buffer.byteLength(jsonText) / 1024).toFixed(1)} KB): ETS2=${ets2.length}, ATS=${ats.length}`
);
