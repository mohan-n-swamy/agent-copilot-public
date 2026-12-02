// =============================================================
// Catalog expansion map — shared builder
//
// normalized catalog name → cleaned constituent names, consumed by
// panelAwareCovers (matching/scoring.ts) on both sides of a coverage
// diff. Extracted from routes/events.ts (2026-07-03) so the nightly
// reconciliation job uses the SAME expansion the booking-check route
// uses — one source, no drift (same discipline as dedupeOptimizeLog).
// =============================================================

import { ensureCatalog } from './catalog-cache.js';

// CRM/CatalogService names arrive with a literal "- " bullet prefix sometimes
// (observed live 2026-06-12: "- Lipid Profile"); strip for map values.
const cleanName = (s: string) => s.replace(/^[-•\s]+/, '').trim();
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Build a map of normalized catalog names → cleaned constituent names.
 * Covers BOTH packages (allParams/tests[]) AND panel-type tests
 * (params: LFT→12, KFT→11, TFT→3, CBC→24 — probed live 2026-07-03).
 * Panel tests matter in BOTH directions: a booked panel test must cover
 * its detected atoms, and a detected/booked panel must be satisfiable by
 * a package's atoms (the LFT/KFT/TFT/CBC false-mismatch class).
 */
export function buildCatalogExpansionMap(
  catalog: { tests?: any[]; packages?: any[] } | null | undefined,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const test of (catalog?.tests || [])) {
    const testNormName = norm(String(test.name || ''));
    if (!testNormName) continue;
    if (Array.isArray(test.params) && test.params.length > 0) {
      const paramNames = new Set<string>();
      for (const param of test.params) {
        const cleaned = cleanName(String(param));
        if (cleaned) paramNames.add(cleaned);
      }
      if (paramNames.size > 0) {
        map.set(testNormName, Array.from(paramNames));
      }
    }
  }
  // Prefer allParams (complete list) over tests[] array when available
  for (const pkg of (catalog?.packages || [])) {
    const pkgNormName = norm(String(pkg.name || ''));
    if (!pkgNormName) continue;
    const testNames = new Set<string>();
    // PRIORITY: allParams is the canonical list of all constituent parameters
    // It's more complete and accurate than tests[].name for expansion
    if (Array.isArray(pkg.allParams) && pkg.allParams.length > 0) {
      for (const param of pkg.allParams) {
        const cleaned = cleanName(String(param));
        if (cleaned) testNames.add(cleaned);
      }
    } else if (Array.isArray(pkg.tests)) {
      // Fallback: use tests[].name if allParams is empty
      for (const test of pkg.tests) {
        const cleaned = cleanName(String(test.name || ''));
        if (cleaned) testNames.add(cleaned);
      }
    }
    if (testNames.size > 0) {
      map.set(pkgNormName, Array.from(testNames));
    }
  }
  return map;
}

// Memoize the built map keyed by city + catalog.timestamp, so repeated
// callers against the SAME still-fresh catalog (the extension's ~25s
// active poll, the 4-ID/3-phone fan-out within one booking-check call,
// or a nightly-reconcile run's per-entry loop) reuse the map instead of
// re-walking every package each time. A real catalog refresh changes
// .timestamp, so this can never serve data staler than ensureCatalog's
// own 60min TTL already allows. (Manufacturing hardening 2026-07-01,
// Part 7c — moved here 2026-07-03.)
const expansionMemo = new Map<string, Map<string, string[]>>();

export async function getCatalogExpansionMap(city: string): Promise<Map<string, string[]>> {
  const catalog: any = await ensureCatalog(String(city));
  const memoKey = `${city}:${catalog?.timestamp ?? 0}`;
  const cached = expansionMemo.get(memoKey);
  if (cached) return cached;
  const map = buildCatalogExpansionMap(catalog);
  // Bound the memo — one entry per (city, catalog-refresh); cities are a
  // small fixed set (~5) so this never meaningfully grows.
  if (expansionMemo.size > 20) expansionMemo.clear();
  expansionMemo.set(memoKey, map);
  if (map.size > 0) {
    console.log(`[catalog-expansion] Built ${map.size}-entry expansion map (city=${city})`);
  }
  return map;
}
