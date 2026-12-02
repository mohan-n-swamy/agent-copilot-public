// =============================================================
// Param canonicalization — extracted from reference-resolver.ts
// (manufacturing hardening 2026-07-01, Part 4).
//
// Clusters raw CatalogService param names by normalized form and picks a
// deterministic canonical per cluster. Pure functions — no module-level
// mutable state here; reference-resolver.ts owns the state and calls these
// to compute new values, exactly preserving the original inline behavior.
// =============================================================

import { generateSearchVariants } from './normalize.js';

// --- Param clustering abbreviations (mirrors Python build script) ---
export const PARAM_ABBREV_MAP: Record<string, string> = {
  mpv: 'mean platelet volume',
  mcv: 'mean corpuscular volume',
  mch: 'mean corpuscular hemoglobin',
  mchc: 'mean corpuscular hemoglobin concentration',
  rdw: 'red cell distribution width',
  esr: 'erythrocyte sedimentation rate',
  hb: 'hemoglobin',
  plt: 'platelet',
  tc: 'total wbc count',
  tgl: 'triglyceride',
};

export function normalizeParamForClustering(p: string): string {
  let s = p.trim();
  // Strip parenthetical
  s = s.replace(/\([^)]*\)/g, '').trim();
  // Strip abbreviation prefix: "Hb - Haemoglobin" → "Haemoglobin"
  // BUT NOT when the prefix carries a DIGIT — that's a discriminator, not a
  // redundant abbreviation. "T3 - Free" / "T4 - Free" must NOT both collapse to
  // "free" (clustered → T4-Free's param rewritten to T3-Free → FT4 booked T3).
  // This is the runtime twin of the same fix in build-reference-table.py
  // (2026-06-18). Preserves T3/T4, D2/D3, 17-Hydroxy, 5-HIAA, PR3.
  {
    const m = s.match(/^([A-Za-z0-9]{1,5})\s*[-–—]\s*/);
    if (m && !/[0-9]/.test(m[1])) s = s.slice(m[0].length).trim();
  }
  // Strip trailing "/ ABBR"
  s = s.replace(/\s*\/\s*[A-Za-z0-9]{1,5}$/, '').trim();
  s = s.toLowerCase();
  // British → American
  s = s.replace(/haem/g, 'hem');
  // Expand abbreviations
  const stripped = s.replace(/[^a-z0-9]/g, '');
  if (PARAM_ABBREV_MAP[stripped]) s = PARAM_ABBREV_MAP[stripped];
  // Strip non-alphanum
  s = s.replace(/[^a-z0-9]/g, '');
  // Strip trailing plural (not 'ss')
  if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  // Strip trailing 'count' / 'level'
  s = s.replace(/(count|level)$/, '');
  return s;
}

/**
 * Cluster raw param names by normalized form, pick shortest as canonical
 * per cluster. Pure — returns the map, does not mutate any shared state.
 */
export function buildParamCanonMap(allRawParams: Set<string>): { paramCanonMap: Map<string, string>; clustered: number } {
  const normToRaws = new Map<string, Set<string>>();
  for (const raw of allRawParams) {
    const norm = normalizeParamForClustering(raw);
    if (!norm) continue;
    if (!normToRaws.has(norm)) normToRaws.set(norm, new Set());
    normToRaws.get(norm)!.add(raw);
  }

  const paramCanonMap = new Map<string, string>();
  let clustered = 0;
  for (const [, raws] of normToRaws) {
    const sorted = [...raws].sort((a, b) => a.length - b.length || a.toLowerCase().localeCompare(b.toLowerCase()));
    const canonical = sorted[0];
    for (const raw of raws) {
      paramCanonMap.set(raw, canonical);
    }
    if (raws.size > 1) clustered++;
  }
  return { paramCanonMap, clustered };
}

/**
 * Build the param-alias index (variant → canonical param) from a set of
 * canonical params, respecting existing test-name aliases (which win on
 * conflict) — same priority rule as the original inline code.
 */
export function buildParamAliasIndex(
  canonicalParams: Set<string>,
  aliasToCanonical: Map<string, string>,
): Map<string, string> {
  const newParamAliases = new Map<string, string>();
  for (const p of canonicalParams) {
    const variants = generateSearchVariants(p.toLowerCase().trim());
    for (const v of variants) {
      if (v.length <= 1) continue;
      if (aliasToCanonical.has(v)) continue; // canonical aliases take priority
      if (!newParamAliases.has(v)) {
        newParamAliases.set(v, p);
      } else if (newParamAliases.get(v) !== p) {
        newParamAliases.delete(v); // conflict → drop
      }
    }
  }
  return newParamAliases;
}
