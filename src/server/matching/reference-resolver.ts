// =============================================================
// Reference Table Resolver — single-lookup test resolution
//
// Replaces the 5-priority multi-layer resolver with a
// deterministic lookup against pre-built indexes:
//
// 1. Alias → Canonical (1:1, from sheet seeds + variants)
// 2. Param Alias → Raw Param Name (1:1, fallback for sub-parameters)
//
// Resolution flow:
//   input → alias lookup → canonical → params → requiredParams
//   input → param alias fallback → param name → requiredParams
//   input → UNMATCHED
//
// All aliases are 1:1. No ambiguity. No confidence gates.
//
// Manufacturing hardening (2026-07-01, Part 4): this file used to be 850
// lines / 5 separate responsibilities in one place — git archaeology found
// it had 59+ commits (~15% of the entire repo's history), the classic
// restructure-over-patch trigger. Split into focused modules; THIS FILE
// stays the public entry point (all 6 external consumers import from
// 'reference-resolver.js' — 3 of them bypass the index.ts barrel entirely,
// so keeping this path stable was the lower-risk choice over renaming).
// It now owns: the mutable in-memory index state, loadReferenceData
// (orchestrates the alias-building passes below), and the public
// resolveTerm/resolveTerms API. Everything else moved out:
//   - resolver-types.ts      — ReferenceEntry/CityAvailability/ResolveResult,
//                              detectInputMethodology, stripMethodologyFromName
//   - custom-aliases.ts      — the CUSTOM_ALIASES data table (pure data)
//   - alias-index-builder.ts — bare-root + qualifier-stripped alias derivation
//   - param-canonicalizer.ts — param clustering/canonicalization
// Behavior-preserving: every function below produces byte-identical output
// to the pre-split version for the same input — this is a decomposition,
// not a rewrite. Verified by: tsc clean + full 225-test suite unchanged +
// known-cases.json unchanged.
// =============================================================

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { generateSearchVariants, MEDICAL_SYNONYMS } from './normalize.js';
import { CUSTOM_ALIASES } from './custom-aliases.js';
import { buildBareRootAliases, buildQualifierStrippedAliases } from './alias-index-builder.js';
import { buildParamCanonMap, buildParamAliasIndex } from './param-canonicalizer.js';
import type { ReferenceEntry, CityAvailability, ResolveResult } from './resolver-types.js';
import { detectInputMethodology, stripMethodologyFromName } from './resolver-types.js';

// Re-exported for backward compatibility — every pre-split consumer of these
// names imported them from THIS file path; moving the definitions to
// resolver-types.ts must not break a single one of them.
export type { ReferenceEntry, CityAvailability, ResolveResult };
export { detectInputMethodology, stripMethodologyFromName };
export { generateQualifierStrippedAliases } from './alias-index-builder.js';

// Resolve credentials directory: check CATALOG_DATA_PATH (parent dir),
// then /app/credentials (Docker mount), then deploy/credentials (local dev).
const DATA_DIR = process.env.CATALOG_DATA_PATH
  ? join(process.env.CATALOG_DATA_PATH, '..')
  : existsSync(join('/app', 'credentials', 'reference-table.json'))
    ? join('/app', 'credentials')
    : join(process.cwd(), 'deploy', 'credentials');

// --- In-memory indexes ---

let referenceTable: ReferenceEntry[] = [];
let cityAvailability: Record<string, CityAvailability> = {};
let aliasToCanonical: Map<string, string> = new Map();          // alias → canonical
let canonicalToEntry: Map<string, ReferenceEntry> = new Map();  // canonical → entry
let paramAliasToName: Map<string, string> = new Map();          // param variant → raw param name
let loaded = false;

// --- Load ---

export function loadReferenceData(): void {
  const refPath = join(DATA_DIR, 'reference-table.json');
  const availPath = join(DATA_DIR, 'city-availability.json');
  const paramPath = join(DATA_DIR, 'param-alias-index.json');

  if (!existsSync(refPath)) {
    console.warn('[reference-resolver] reference-table.json not found at', refPath);
    return;
  }

  referenceTable = JSON.parse(readFileSync(refPath, 'utf-8'));
  if (existsSync(availPath)) {
    cityAvailability = JSON.parse(readFileSync(availPath, 'utf-8'));
  }
  if (existsSync(paramPath)) {
    const paramIndex: Record<string, string> = JSON.parse(readFileSync(paramPath, 'utf-8'));
    paramAliasToName = new Map(Object.entries(paramIndex));
  }

  // Build alias → canonical index
  aliasToCanonical = new Map();
  canonicalToEntry = new Map();

  for (const entry of referenceTable) {
    canonicalToEntry.set(entry.canonical, entry);
    // Union pre-baked variants with runtime-generated ones from seeds.
    // Runtime regen picks up any improvements to generateSearchVariants
    // (e.g., slash handling added in this session) without needing to
    // rebuild reference-table.json from the Python build script.
    const allVariants = new Set<string>(entry.searchVariants || []);
    for (const seed of entry.seeds || []) {
      for (const v of generateSearchVariants(seed)) allVariants.add(v);
    }
    // Also include the canonical itself as a seed source
    for (const v of generateSearchVariants(entry.canonical)) allVariants.add(v);
    for (const variant of allVariants) {
      aliasToCanonical.set(variant, entry.canonical);
    }
  }

  // Build canonical param set — all unique params from the reference table
  // Used by normalizeParamToCanonical() to fix raw CatalogService params
  _canonicalParams = new Set<string>();
  _paramNormMap = new Map<string, string>();
  for (const entry of referenceTable) {
    for (const p of entry.parameters) {
      _canonicalParams.add(p);
      // Map lowercase-stripped → canonical
      const norm = p.toLowerCase().replace(/[^a-z0-9]/g, '');
      _paramNormMap.set(norm, p);
    }
  }

  // Expand param alias index: auto-register every canonical param with its
  // search variants. The offline build script only indexes params that get
  // clustered (multi-variant), leaving ~320 of 788 canonical params without
  // aliases. This runtime expansion fills the gap so requests like
  // "Syphilis IgG" or "Apolipoprotein A1" resolve via param_match instead
  // of going to the Unresolved bucket.
  let paramAutoAdded = 0;
  for (const p of _canonicalParams) {
    const variants = generateSearchVariants(p.toLowerCase().trim());
    for (const v of variants) {
      if (v.length < 3) continue; // skip tiny tokens (avoid false aliasing)
      if (aliasToCanonical.has(v)) continue; // canonical test aliases win
      if (!paramAliasToName.has(v)) {
        paramAliasToName.set(v, p);
        paramAutoAdded++;
      }
    }
  }

  // Bare-form aliases (alias-index-builder.ts) — for any
  // stripMethodologyFromName(canonical) root shared by ≥2 canonical tests,
  // register the BARE root as an alias. Prevents "Anti ds DNA antibody" and
  // "Dengue Profile" from appearing in the Unresolved bucket.
  const bareRoot = buildBareRootAliases(referenceTable, aliasToCanonical);
  for (const [v, target] of bareRoot.additions) aliasToCanonical.set(v, target);
  const bareAliasesAdded = bareRoot.bareAliasesAdded;

  // Auto-strip qualifier aliases (alias-index-builder.ts) — "Kidney Function
  // Test" resolves even though the seeded canonical carries a qualifier
  // suffix ("... with Electrolytes (KFT / RFT)").
  const qualifierResult = buildQualifierStrippedAliases(referenceTable, aliasToCanonical, canonicalToEntry);
  for (const [v, target] of qualifierResult.additions) aliasToCanonical.set(v, target);
  const qualifierAliasesAdded = qualifierResult.qualifierAliasesAdded;
  const qualifierConflicts = qualifierResult.qualifierConflicts;

  // Apply custom alias overrides — forceful source-controlled mappings
  // that survive build-script regeneration of reference-table.json.
  // Each key is expanded via generateSearchVariants so "vitamin d3"
  // automatically covers "vit d3", "vitamind3", "vitamin-d-3", etc.
  let customAliasCount = 0;
  for (const [raw, canonical] of Object.entries(CUSTOM_ALIASES)) {
    if (!canonicalToEntry.has(canonical)) {
      console.warn(`[reference-resolver] CUSTOM_ALIASES target missing: ${canonical}`);
      continue;
    }
    for (const v of generateSearchVariants(raw)) {
      if (v.length < 3) continue;
      aliasToCanonical.set(v, canonical); // forceful override
      customAliasCount++;
    }
  }

  loaded = true;
  console.log(`[reference-resolver] Loaded: ${referenceTable.length} entries, ${aliasToCanonical.size} aliases (+${bareAliasesAdded} bare-root, +${qualifierAliasesAdded} qualifier-stripped, ${qualifierConflicts} qualifier conflicts dropped, +${customAliasCount} custom), ${paramAliasToName.size} param aliases (+${paramAutoAdded} auto), ${_canonicalParams.size} canonical params`);
}

let _canonicalParams = new Set<string>();
let _paramNormMap = new Map<string, string>(); // lowercased-stripped → canonical param

/**
 * Classify a catalog name as 'package' | 'test' | 'unknown' (not in the reference
 * table). Used by reporting to exclude package-level booking misses from the
 * copilot-error rate: a customer booking a package copilot didn't recommend is a
 * human/upsell choice, not a copilot defect — whereas a missed INDIVIDUAL test
 * (or an unknown name copilot's catalog lacks) IS copilot-side. Reuses the
 * already-loaded canonicalToEntry map (no extra file read).
 */
export function getCanonicalType(name: string): 'package' | 'test' | 'unknown' {
  if (!loaded) loadReferenceData();
  const key = String(name || '').trim();
  const entry = canonicalToEntry.get(key)
    || canonicalToEntry.get(aliasToCanonical.get(key.toLowerCase()) || '');
  return entry ? (entry.type === 'package' ? 'package' : 'test') : 'unknown';
}

/**
 * Normalize a raw CatalogService param name to its canonical form from the reference table.
 * Returns the canonical form if found, otherwise returns the input unchanged.
 */
export function normalizeParamToCanonical(rawParam: string): string {
  if (!loaded) loadReferenceData();
  // Exact match
  if (_canonicalParams.has(rawParam)) return rawParam;
  // Normalized match
  const norm = rawParam.toLowerCase().replace(/[^a-z0-9]/g, '');
  return _paramNormMap.get(norm) || rawParam;
}

export function isLoaded(): boolean {
  return loaded;
}

/**
 * Rebuild param canonical map from fresh CatalogService data.
 * Called automatically when catalog cache refreshes.
 *
 * Clusters raw param names by normalized form, picks shortest as canonical,
 * updates the in-memory reference table entries and param indexes.
 *
 * DESIGN NOTE (#25): Hot-canonicalization is in-memory, NO DISK WRITE back to
 * reference-table.json. This avoids collision with the Python build script but
 * means canonical mappings are ephemeral — a server restart redoes the clustering.
 * This is intentional: reference-table.json is the source of truth (externally built);
 * runtime canonicalization is a derived, non-durable layer.
 */
let lastRebuildSig = '';

export function rebuildParamCanonicalization(
  allTests: Array<{ name: string; params?: string[] }>,
  allPackages: Array<{ name: string; allParams?: string[]; tests?: Array<{ name: string; params?: string[] }> }>,
): void {
  if (!loaded) loadReferenceData();

  // Collect all raw params
  const allRawParams = new Set<string>();
  for (const t of allTests) {
    for (const p of (t.params || [])) allRawParams.add(p);
  }
  for (const pkg of allPackages) {
    for (const p of (pkg.allParams || [])) allRawParams.add(p);
  }

  // Idempotence guard — catalog refresh fires this once per city (5 in a
  // burst on TTL expiry) with near-identical input. Same input → same
  // output; skip redundant full rebuilds.
  const sig = allRawParams.size + ':' + [...allRawParams].sort().join('').length;
  if (sig === lastRebuildSig) return;
  lastRebuildSig = sig;

  // Cluster by normalized form (param-canonicalizer.ts)
  const { paramCanonMap, clustered } = buildParamCanonMap(allRawParams);

  // Update reference table entries with canonical params
  for (const entry of referenceTable) {
    entry.parameters = [...new Set(entry.parameters.map(p => paramCanonMap.get(p) || p))];
  }

  // Rebuild canonical param indexes
  _canonicalParams = new Set<string>();
  _paramNormMap = new Map<string, string>();
  for (const entry of referenceTable) {
    for (const p of entry.parameters) {
      _canonicalParams.add(p);
      const norm = p.toLowerCase().replace(/[^a-z0-9]/g, '');
      _paramNormMap.set(norm, p);
    }
  }

  // Rebuild param alias index (param-canonicalizer.ts)
  paramAliasToName = buildParamAliasIndex(_canonicalParams, aliasToCanonical);

  // NO disk write (slim-v2). The runtime used to overwrite the git-tracked
  // reference-table.json + param-alias-index.json on every catalog refresh:
  // prod state diverged from the repo, git pull on the VPS could clobber
  // mid-flight state, and a known-good resolver was unreproducible. The
  // committed JSON is immutable input; rebuilt state lives in memory only
  // and regenerates identically from the catalog on boot.
  // STALENESS NOTE: hot patches (param remaps) applied at runtime are ephemeral —
  // server restart or redeploy reverts them until reference-table.json is rebuilt
  // by the Python build script. (#25)
  console.log(`[reference-resolver] Rebuilt in-memory: ${clustered} param clusters, ${_canonicalParams.size} canonical params, ${paramAliasToName.size} param aliases`);
}

// --- Resolve ---

/**
 * Resolve a single input term against the reference table.
 *
 * 1. Try alias → canonical lookup
 * 2. If miss, try param alias → param name fallback
 * 3. If miss, UNMATCHED
 *
 * City filter applied if cityCode provided.
 */
export function resolveTerm(input: string, cityCode?: string): ResolveResult {
  if (!loaded) loadReferenceData();

  const lower = input.toLowerCase().trim();
  if (!lower) return { input, status: 'unmatched', params: [], inputMethod: null };

  // Detect methodology in the raw input — propagated to the optimizer so
  // Rapid/ELISA/PCR etc. queries do not cross-match other methodologies.
  const inputMethod = detectInputMethodology(input);

  // Generate all variants of the input
  const variants = generateSearchVariants(lower);

  // Apply medical-synonym expansion to the variant set. MEDICAL_SYNONYMS maps
  // clinical abbreviations to their canonical param form (ft3 -> freetriiodothyronine,
  // sgot -> aspartateaminotransferase, mcv -> meancorpuscularvolume, ...). This is
  // the SAME map normalizeParam uses on the param-matching side; consulting it here
  // too lets a bare abbreviation (FT3, T3, SGOT) resolve instead of falling through
  // to unmatched. The synonym value is a normalized param form, so it can hit either
  // aliasToCanonical (if a test is named that) or paramAliasToName (param_match).
  for (const v of variants) {
    const stripped = v.replace(/[\s\-\/]+/g, '');
    const syn = MEDICAL_SYNONYMS[stripped];
    if (syn) {
      for (const sv of generateSearchVariants(syn)) variants.push(sv);
    }
  }

  // --- Step 1: Alias → Canonical ---
  let canonical: string | undefined;
  for (const v of variants) {
    canonical = aliasToCanonical.get(v);
    if (canonical) break;
  }

  if (canonical) {
    const entry = canonicalToEntry.get(canonical);
    if (!entry) return { input, status: 'unmatched', params: [], inputMethod };

    // FIX #16: Deterministic city-availability distinction.
    // If the test exists in the reference table but the requested city has no price entry,
    // mark as not_in_city (test is known, just not available here).
    // If the test doesn't exist in the table at all, that's unmatched (caught above).
    if (cityCode) {
      const avail = cityAvailability[canonical];
      if (!avail || !avail.cities[cityCode]) {
        // Test is in the catalog but not available in this city
        return {
          input,
          status: 'not_in_city',
          canonical: entry.canonical,
          omsName: entry.omsName,
          type: entry.type,
          params: [],
          inputMethod,
        };
      }
    }

    const price = cityCode
      ? cityAvailability[canonical]?.cities[cityCode]?.price
      : undefined;

    return {
      input,
      status: 'matched',
      canonical: entry.canonical,
      omsName: entry.omsName,
      type: entry.type,
      params: entry.parameters,
      price,
      inputMethod,
    };
  }

  // --- Step 2: Param Alias → Param Name ---
  let paramName: string | undefined;
  for (const v of variants) {
    paramName = paramAliasToName.get(v);
    if (paramName) break;
  }

  if (paramName) {
    return {
      input,
      status: 'param_match',
      params: [paramName],
      paramName,
      inputMethod,
    };
  }

  // --- Step 3: Unmatched ---
  return { input, status: 'unmatched', params: [], inputMethod };
}

/**
 * Resolve multiple input terms. Returns resolved array + required params union
 * plus the union of methodology tokens detected in the inputs.
 */
export function resolveTerms(
  inputs: string[],
  cityCode?: string,
): {
  resolved: ResolveResult[];
  requiredParams: string[];
  requiredMethods: Set<string>;
  unmatched: string[];
  notInCity: string[];
} {
  const resolved: ResolveResult[] = [];
  const requiredParams = new Set<string>();
  const requiredMethods = new Set<string>();
  const unmatched: string[] = [];
  const notInCity: string[] = [];

  for (const input of inputs) {
    // Exact compound rule from agent feedback: bare "Sugar" means the common
    // fasting + post-prandial pair. Keep this exact; qualified phrases such as
    // "random blood sugar", "fasting sugar", and "post sugar" retain their
    // own 1:1 clinical meaning and must never inherit PPBS accidentally.
    const lookupTerms = input.toLowerCase().trim() === 'sugar'
      ? ['Fasting Blood Sugar (FBS)', 'Post Prandial Blood Sugar (PPBS)']
      : [input];

    for (const lookupTerm of lookupTerms) {
      const result = resolveTerm(lookupTerm, cityCode);
      if (lookupTerms.length > 1) {
        result.input = input;
        result.resolutionKey = `${input}::${lookupTerm}`;
        result.compoundTarget = lookupTerm;
      }
      resolved.push(result);
      if (result.inputMethod) requiredMethods.add(result.inputMethod);

      switch (result.status) {
        case 'matched':
          result.params.forEach(p => requiredParams.add(p));
          break;
        case 'param_match':
          result.params.forEach(p => requiredParams.add(p));
          break;
        case 'not_in_city':
          notInCity.push(lookupTerms.length > 1 ? `${input}::${lookupTerm}` : input);
          break;
        case 'unmatched':
          unmatched.push(lookupTerms.length > 1 ? `${input}::${lookupTerm}` : input);
          break;
      }
    }
  }

  return {
    resolved,
    requiredParams: Array.from(requiredParams),
    requiredMethods,
    unmatched,
    notInCity,
  };
}
