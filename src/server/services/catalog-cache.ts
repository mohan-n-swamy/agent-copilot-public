// =============================================================
// Shared catalog cache and abbreviation loading
// Used by search, conversation, and optimize routes
// =============================================================

import {
  buildConditionPackagesWatchlist,
  loadAbbreviationsFromSheet,
  TEST_ABBREVIATIONS,
  type Test,
  type Package,
  type AbbreviationMap,
  type WatchlistEntry,
} from '../matching/index.js';
import { fetchCatalog } from '../services/oms-client.js';
import { searchCatalogTests } from '../services/catalog-client.js';
import { normalizeParamToCanonical, rebuildParamCanonicalization } from '../matching/reference-resolver.js';

// In-memory state per city
const catalogCache = new Map<string, {
  tests: Test[];
  packages: Package[];
  watchlist: WatchlistEntry[];
  timestamp: number;
}>();

let csvAbbreviations: AbbreviationMap = {};
let abbreviationsLoaded = false;
let sheetLoadOk = false;
let sheetLoadError: string | null = null;
let sheetMergedCount = 0;

// 60 min — aligned with the 1h LLM prompt-cache TTL (llm-extraction.ts):
// every catalog refresh rebuilds the cached prompt block and invalidates
// the Anthropic cache, so refreshing faster than the prompt TTL wastes both.
// DESIGN NOTE (#23): This 60min TTL is one of three alias-source cadences
// (catalog-cache: 60min, CUSTOM_ALIASES code-level: permanent, Sheets: 5min).
// Divergence is intentional — resolver is fast-path in-memory; catalog owns refresh.
const CATALOG_TTL = 60 * 60 * 1000;

export const REF_SHEET_ID = process.env.IS_REF_SHEET_ID || '';

export async function ensureAbbreviations(): Promise<AbbreviationMap> {
  if (!abbreviationsLoaded) {
    // Start with fallback (437 entries — comprehensive variant coverage)
    csvAbbreviations = { ...TEST_ABBREVIATIONS };
    try {
      // Merge sheet abbreviations ON TOP (sheet is source of truth, overrides fallback)
      const sheetAbbrevs = await loadAbbreviationsFromSheet();
      const sheetCount = Object.keys(sheetAbbrevs).length;
      Object.assign(csvAbbreviations, sheetAbbrevs);
      sheetLoadOk = true;
      sheetMergedCount = sheetCount;
      sheetLoadError = null;
      console.log(`Merged ${sheetCount} sheet + ${Object.keys(TEST_ABBREVIATIONS).length} fallback = ${Object.keys(csvAbbreviations).length} total abbreviations`);
    } catch (err) {
      sheetLoadOk = false;
      sheetMergedCount = 0;
      sheetLoadError = (err as Error).message || String(err);
      console.error('\n!!!  ABBREVIATIONS SHEET LOAD FAILED — MATCHING DEGRADED  !!!');
      console.error('Fallback-only mode. Service account on /app/credentials/google-credentials.json');
      console.error('may have lost Editor access to sheet 1EXAMPLE_SHEET_ID_00000000000000000000000000');
      console.error('See wiki/agent-copilot.md → Production Runbook → Google Sheets abbreviations');
      console.error('Error:', sheetLoadError);
      console.error('!!!\n');
    }
    abbreviationsLoaded = true;
  }
  return csvAbbreviations;
}

export async function ensureCatalog(cityCode: string) {
  const cached = catalogCache.get(cityCode);
  if (cached && Date.now() - cached.timestamp < CATALOG_TTL) {
    return cached;
  }

  console.log(`Fetching OMS catalog for ${cityCode}...`);
  const { tests, packages } = await fetchCatalog(cityCode);
  const watchlist = buildConditionPackagesWatchlist(packages);

  // Enrich OMS tests with CatalogService aliases (non-blocking — don't fail if CatalogService is down)
  try {
    await enrichWithCatalogAliases(tests, cityCode);
  } catch (err) {
    console.warn('CatalogService alias enrichment failed (non-critical):', err);
  }

  // Rebuild param canonicalization from fresh CatalogService data
  // This clusters raw param names and updates the reference table + indexes
  rebuildParamCanonicalization(tests, packages);

  // Apply canonical param names to this catalog load
  for (const t of tests) {
    if (t.params) t.params = t.params.map(normalizeParamToCanonical);
  }
  for (const p of packages) {
    if (p.allParams) p.allParams = p.allParams.map(normalizeParamToCanonical);
    if (p.tests) {
      for (const st of p.tests) {
        if (st.params) st.params = st.params.map(normalizeParamToCanonical);
      }
    }
  }

  const entry = { tests, packages, watchlist, timestamp: Date.now() };
  catalogCache.set(cityCode, entry);
  console.log(`Loaded ${tests.length} tests, ${packages.length} packages for ${cityCode}`);
  return entry;
}

/**
 * Only show a strike-off (MRP) price when it's a REAL discount (> price).
 * Pulled out of enrichWithCatalogAliases so this decision has a unit test —
 * the enclosing function is async + hits the network, not worth mocking for
 * one comparison. Rejects 0/absent (CatalogService default) and equal/lower values
 * (would render a fake "was ₹X" on par or already-marked-up pricing).
 */
export function shouldShowStrikeOff(strikeOffPrice: number, price: number): boolean {
  return strikeOffPrice > 0 && strikeOffPrice > price;
}

/**
 * Enrich OMS test objects with data from CatalogService.
 * CatalogService provides per-city: consumerPrice, labTatString, testAlias, groupTests.
 * OMS file only has global price — CatalogService is the source of truth for city pricing.
 */
async function enrichWithCatalogAliases(tests: Test[], cityCode: string): Promise<void> {
  // Fetch top CatalogService results — returns popular tests with aliases, prices, TAT
  const catalogTests = await searchCatalogTests('', cityCode).catch(() => []);
  if (catalogTests.length === 0) return;

  // Build lookup by CatalogService test ID
  const catalogById = new Map(catalogTests.map(ct => [ct.id, ct]));

  let enrichedAliases = 0;
  let enrichedPrices = 0;
  for (const test of tests) {
    const ct = catalogById.get(Number(test.id));
    if (!ct) continue;

    // Update price from CatalogService (city-specific consumer price)
    if (ct.price > 0 && ct.price !== test.price) {
      test.price = ct.price;
      enrichedPrices++;
    }

    // Carry strikeOffPrice through — CatalogService has it, catalog build never copied
    // it (data-loss gap, feedback 2026-07-09). Live-verified 2026-07-10 via
    // curl against catalog.ops.example.org: raw field IS 'strikeOffPrice'
    // (CBC/BLR: strikeOffPrice=550, consumerPrice=480). Gate logic pulled out
    // to shouldShowStrikeOff() below so it has a regression test — see
    // tests/services/catalog-cache-strikeoff.test.ts.
    if (shouldShowStrikeOff(ct.strikeOffPrice, test.price)) {
      test.strikeOffPrice = ct.strikeOffPrice;
    }

    // Update TAT from CatalogService (city-specific customer TAT string)
    if (ct.tatString) {
      test.tat = ct.tatString;
    }

    // Merge aliases — CAREFUL: CatalogService aliases can be shared across tests
    // (e.g., "FSH" is alias for both FSH and Prolactin in CatalogService)
    // Only inject aliases that are:
    //   1. Not already in the abbreviation maps
    //   2. Longer than 4 chars (short ones collide: "Na", "LH", "FSH")
    //   3. Not duplicates within this test
    if (ct.aliases.length > 0) {
      const existing = new Set((test.aliases || []).map(a => a.toLowerCase()));
      const newAliases = ct.aliases.filter(a => {
        const al = a.toLowerCase();
        if (existing.has(al)) return false;
        if (al.length <= 4) return false; // Short aliases cause collisions
        return true;
      });
      if (newAliases.length > 0) {
        test.aliases = [...(test.aliases || []), ...newAliases];
        enrichedAliases++;
      }
    }

    // Fill empty params from CatalogService groupTests
    if ((!test.params || test.params.length === 0) && ct.params.length > 0) {
      test.params = ct.params;
    }
  }

  console.log(`CatalogService enrichment: ${enrichedPrices} prices updated, ${enrichedAliases} aliases added for ${cityCode}`);
}

// =============================================================
// Superset catalog — all cities merged, deduplicated by name
// Used for city-agnostic LLM extraction and one-time embedding
// =============================================================
let supersetCache: { names: string[]; timestamp: number } | null = null;
const SUPERSET_TTL = 60 * 60 * 1000; // 1 hour

const ALL_CITY_CODES = ['BLR', 'DEL', 'NOA', 'HYD', 'MUM'];

export async function ensureSupersetCatalogNames(): Promise<string[]> {
  if (supersetCache && Date.now() - supersetCache.timestamp < SUPERSET_TTL) {
    return supersetCache.names;
  }

  console.log('[superset] Building city-agnostic catalog...');
  const testNames = new Set<string>();
  const packageNames = new Set<string>();

  // Fetch all cities in parallel — sequential loop was wasting ~2s on TTL expiry
  const results = await Promise.all(
    ALL_CITY_CODES.map(async (city) => {
      try {
        return { city, data: await fetchCatalog(city) };
      } catch (err) {
        console.warn(`[superset] Failed to load ${city} (non-critical):`, err);
        return { city, data: null };
      }
    }),
  );
  for (const { data } of results) {
    if (!data) continue;
    for (const t of data.tests) {
      if (t.isPatientAvailable && t.isActive) testNames.add(`TEST: ${t.name}`);
    }
    for (const p of data.packages) {
      if (p.isPatientAvailable && p.isActive) packageNames.add(`PACKAGE: ${p.name}`);
    }
  }

  const names = [...testNames, ...packageNames];
  supersetCache = { names, timestamp: Date.now() };
  console.log(`[superset] ${testNames.size} tests + ${packageNames.size} packages across ${ALL_CITY_CODES.length} cities`);
  return names;
}

// =============================================================
// Core + per-city deltas — for LLM prompt-cache fragmentation.
// Core (intersection across all cities) is stable → cached forever.
// Per-city deltas are small → cached per city, breakpoint #2.
// =============================================================
let coreDeltaCache: {
  core: string[];
  byCity: Record<string, string[]>;
  timestamp: number;
} | null = null;

export async function ensureCoreAndCityDeltas(): Promise<{
  core: string[];
  byCity: Record<string, string[]>;
}> {
  if (coreDeltaCache && Date.now() - coreDeltaCache.timestamp < SUPERSET_TTL) {
    return { core: coreDeltaCache.core, byCity: coreDeltaCache.byCity };
  }

  console.log('[catalog-split] Building core + city deltas...');

  // Per-city name sets (with TEST:/PACKAGE: prefix, matching superset format)
  const cityNames: Record<string, Set<string>> = {};
  await Promise.all(
    ALL_CITY_CODES.map(async (city) => {
      cityNames[city] = new Set<string>();
      try {
        const data = await fetchCatalog(city);
        for (const t of data.tests) {
          if (t.isPatientAvailable && t.isActive) cityNames[city].add(`TEST: ${t.name}`);
        }
        for (const p of data.packages) {
          if (p.isPatientAvailable && p.isActive) cityNames[city].add(`PACKAGE: ${p.name}`);
        }
      } catch (err) {
        console.warn(`[catalog-split] Failed to load ${city} (non-critical):`, err);
      }
    }),
  );

  // Intersection across all cities that loaded
  const loaded = ALL_CITY_CODES.filter((c) => cityNames[c].size > 0);
  if (loaded.length === 0) {
    coreDeltaCache = { core: [], byCity: {}, timestamp: Date.now() };
    return { core: [], byCity: {} };
  }
  const intersection = new Set<string>(cityNames[loaded[0]]);
  for (const c of loaded.slice(1)) {
    for (const name of intersection) {
      if (!cityNames[c].has(name)) intersection.delete(name);
    }
  }

  // Per-city delta = items in this city but NOT in intersection
  const byCity: Record<string, string[]> = {};
  for (const c of ALL_CITY_CODES) {
    const set = cityNames[c];
    if (!set || set.size === 0) {
      byCity[c] = [];
      continue;
    }
    const delta: string[] = [];
    for (const name of set) {
      if (!intersection.has(name)) delta.push(name);
    }
    byCity[c] = delta;
  }

  const core = [...intersection];
  coreDeltaCache = { core, byCity, timestamp: Date.now() };
  console.log(
    `[catalog-split] core=${core.length}, deltas=` +
      Object.entries(byCity).map(([c, d]) => `${c}:${d.length}`).join(' '),
  );
  return { core, byCity };
}

export function resetAbbreviations() {
  abbreviationsLoaded = false;
  sheetLoadOk = false;
  sheetLoadError = null;
  sheetMergedCount = 0;
}

/**
 * Report abbreviations load state for /api/health.
 * Returns degraded=true when we attempted a sheet load and it failed.
 */
export function getAbbreviationsStatus() {
  return {
    loaded: abbreviationsLoaded,
    sheetOk: sheetLoadOk,
    sheetError: sheetLoadError,
    sheetCount: sheetMergedCount,
    fallbackCount: Object.keys(TEST_ABBREVIATIONS).length,
    totalCount: Object.keys(csvAbbreviations).length,
    degraded: abbreviationsLoaded && !sheetLoadOk,
  };
}
