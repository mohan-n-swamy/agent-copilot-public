// =============================================================
// Scoring & Fuzzy Matching — extracted from Package Optimizer v6
//
// LEARNINGS:
// - NEVER filter short words — IgA, D3, B12, Na are significant
// - Exact word matching > substring: ".includes()" causes "women" matching "men"
// - sw.startsWith(tw) was REMOVED — caused false positives (e.g., "iga".startsWith("ig"))
// - Only allow tw.startsWith(sw) for >=3 char search words
// - Immunoglobulin protection: short abbreviations (<=4 chars like "iga")
//   only match if fully contained in longer string, not via prefix
// =============================================================

import type { Test, Package, MatchScore, ScoredMatch } from './types.js';
import { normalizeParam } from './normalize.js';

/**
 * Calculate match score between search term and target name.
 * Higher score = better match. Returns null if no meaningful match.
 *
 * SCALABLE: This single function handles all matching logic.
 * To improve matching globally, improve this function.
 */
export function calculateMatchScore(searchTerm: string, targetName: string): MatchScore | null {
  const searchLower = searchTerm.toLowerCase().trim();
  const targetLower = targetName.toLowerCase();

  // Split into words — KEEP ALL including short ones (IgA, D3, B12, Na, K)
  const searchWords = searchLower.split(/[\s\-\(\)\/,]+/).filter(w => w.length >= 1);
  const targetWords = targetLower.split(/[\s\-\(\)\/,]+/).filter(w => w.length >= 1);

  if (searchWords.length === 0) return null;

  // EXACT FULL MATCH (highest priority)
  if (searchLower === targetLower) {
    return { score: 1000, type: 'exact', allMatched: true };
  }

  // TARGET STARTS WITH SEARCH
  if (targetLower.startsWith(searchLower)) {
    return { score: 900, type: 'startsWith', allMatched: true };
  }

  // TARGET CONTAINS SEARCH (as substring)
  if (targetLower.includes(searchLower)) {
    return { score: 800 - targetLower.length, type: 'contains', allMatched: true };
  }

  // WORD-LEVEL MATCHING
  let exactWordMatches = 0;
  let startsWithMatches = 0;
  const partialMatches = 0;

  searchWords.forEach(sw => {
    // Exact word match (highest)
    if (targetWords.includes(sw)) {
      exactWordMatches++;
    }
    // Target word starts with search word (e.g., "immuno" matches "immunoglobulin")
    // Require search word to be at least 3 chars to avoid false positives
    // REMOVED: sw.startsWith(tw) — caused false positives
    // e.g., "iga".startsWith("ig") would wrongly match tests with "ig" in them
    else if (targetWords.some(tw => tw.startsWith(sw) && sw.length >= 3)) {
      startsWithMatches++;
    }
  });

  const totalMatches = exactWordMatches + startsWithMatches + partialMatches;
  const allMatched = totalMatches >= searchWords.length;

  if (totalMatches === 0) return null;

  // Score formula: exact matches weighted highest
  // Penalize longer names (more specific match = shorter name)
  // FIX #15: allMatched bonus should account for specificity. If the target has many
  // more words than the search (e.g., search="vitamin d" but target="Vitamin D Gold"),
  // the target is MORE SPECIFIC, not equally matched. Only give full bonus if word-count gap is small.
  const wordCountGap = Math.max(0, targetWords.length - searchWords.length);
  const specificitySuppression = Math.min(200, wordCountGap * 30); // -30 per extra word, capped at -200
  const allMatchedBonus = allMatched ? Math.max(0, 200 - specificitySuppression) : 0;

  const score = (exactWordMatches * 100) + (startsWithMatches * 50) + (partialMatches * 25)
                + allMatchedBonus - (targetLower.length * 0.5);

  return {
    score,
    type: 'wordMatch',
    allMatched,
    exactWordMatches,
    startsWithMatches,
    partialMatches,
  };
}

/**
 * Find best matches from a list of items using fuzzy matching.
 */
export function findBestMatches(
  searchTerm: string,
  items: (Test | Package)[],
  filterFn: ((item: Test | Package) => boolean) | null = null,
  limit: number = 5,
): ScoredMatch[] {
  const results: ScoredMatch[] = [];

  items.forEach(item => {
    if (filterFn && !filterFn(item)) return;

    const matchInfo = calculateMatchScore(searchTerm, item.name);
    if (matchInfo && matchInfo.score > 0) {
      results.push({ item, score: matchInfo.score, matchInfo });
    }
  });

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

/**
 * Simple Levenshtein distance for typo tolerance.
 */
function levenshteinDistance(a: string, b: string): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const matrix: number[][] = [];
  for (let i = 0; i <= b.length; i++) {
    matrix[i] = [i];
  }
  for (let j = 0; j <= a.length; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      if (b.charAt(i - 1) === a.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1,
        );
      }
    }
  }
  return matrix[b.length][a.length];
}

// Common short medical abbreviations used in semanticallyMatch
const SHORT_ABBREVS = new Set([
  'rbc', 'wbc', 'pcv', 'mcv', 'mch', 'mchc', 'rdw', 'mpv', 'pdw',
  'esr', 'hb', 'hgb', 'plt', 'tlc', 'dlc', 'aec',
  'hdl', 'ldl', 'vldl', 'tsh', 'ft3', 'ft4', 't3', 't4',
  'alp', 'alt', 'ast', 'bun', 'ggt', 'crp',
  'na', 'k', 'cl', 'ca', 'mg', 'fe',
]);

/**
 * Methodology suffix tokens (in their post-normalizeParam form: lowercase,
 * no whitespace or punctuation). Two parameters that differ in methodology
 * are clinically distinct tests and must NEVER be matched via contains /
 * substring / Levenshtein. Exact equality is still allowed.
 *
 * Why this exists: "Dengue NS1 Antigen" (ELISA lab assay) was being covered
 * by "Dengue NS1 Antigen Rapid" (point-of-care card test) because one string
 * contained the other and the length diff was within 30%. Clinically these
 * have different sensitivity and cannot be substituted for each other.
 *
 * Order matters: longer tokens first so endsWith() matches them before their
 * prefixes (e.g., 'rtpcr' before 'pcr', 'eclia' before 'clia').
 */
const METHODOLOGY_SUFFIXES: string[] = [
  'reversetranscriptasepcr',
  'realtimepcr',
  'rtpcr',
  'eclia',
  'cmia',
  'clia',
  'elisa',
  'microscopy',
  'culture',
  'smear',
  'rapid',
  'ifa',
  'eia',
  'pcr',
  'rdt',
  'ict',
];

/**
 * Return the methodology token that a normalized param ends with, or null.
 * Guards against the param being only the methodology word itself.
 */
export function extractMethodology(normalizedParam: string): string | null {
  for (const m of METHODOLOGY_SUFFIXES) {
    if (normalizedParam.length > m.length && normalizedParam.endsWith(m)) {
      return m;
    }
  }
  return null;
}

/**
 * Clinically-distinct variant families: tests that share a long stem but differ
 * by a SHORT discriminator the fuzzy/Levenshtein path would wrongly collapse.
 * Each family lists its distinct markers. If two params carry markers from the
 * SAME family but DIFFERENT markers, they are different tests (never cover each
 * other) — see the guard in semanticallyMatch. Order matters: longer/more-
 * specific markers first so e.g. "igg" isn't matched as a prefix of nothing.
 *
 * Mirrors the methodology guard. Add a family here when a fuzzy false-match drops
 * a distinct test (proven via /optimize + the per-family unit tests).
 */
const VARIANT_FAMILIES: Array<{ family: string; markers: string[] }> = [
  // Immunoglobulins — IgA / IgG / IgM / IgE are DIFFERENT tests (CLAUDE.md).
  { family: 'immunoglobulin', markers: ['iga', 'igg', 'igm', 'ige'] },
];

/** Return {family, marker} when a normalized param belongs to a variant family, else null. */
export function extractVariantMarker(normalizedParam: string): { family: string; marker: string } | null {
  for (const f of VARIANT_FAMILIES) {
    if (!normalizedParam.includes(f.family)) continue;
    for (const marker of f.markers) {
      // marker must appear as the trailing discriminator (e.g. "...iga"), not the
      // family stem itself. immunoglobulin+iga = "immunoglobuliniga".
      if (normalizedParam.endsWith(marker)) {
        return { family: f.family, marker };
      }
    }
  }
  return null;
}

/**
 * Smart fuzzy matching — STRICT to avoid false positives.
 *
 * Used in the optimizer to match required params against candidate params.
 * This function appears TWICE in the monolith (lines 3785 and 5060) — identical logic.
 *
 * LEARNINGS:
 * - Short abbreviations (<=4 chars like "iga") use contained-match guard,
 *   not prefix match, to prevent IgA from matching IgG
 * - Levenshtein only for similar-length strings (both >=6 chars, diff <=2)
 * - Contains check requires <=30% length difference and min 8 chars
 */
// Memoized — this is the coverage predicate for every (required param ×
// candidate param) pair across greedy + package path + recursion; ~500K calls
// per heavy /optimize. Pure function of its args; cap guards growth.
const matchCache = new Map<string, boolean>();
const MATCH_CACHE_MAX = 200_000;

export function semanticallyMatch(required: string, candidate: string): boolean {
  if (required === candidate) return true;
  const key = required + '\u0000' + candidate;
  const hit = matchCache.get(key);
  if (hit !== undefined) return hit;
  const result = computeSemanticallyMatch(required, candidate);
  if (matchCache.size >= MATCH_CACHE_MAX) matchCache.clear();
  matchCache.set(key, result);
  return result;
}

// ============================================================
// bookedCovers — booking-check coverage predicate
// ============================================================
// Does a BOOKED test / package-constituent name cover a REQUESTED test name?
// Shared by the /booking-check diff (single-patient, multi-patient, and
// per-patient paths) — previously each carried a naive 4-char substring
// fallback that false-OK'd clinically different specimens: booked "LFT Urine"
// covered an "LFT" ask, "Calcium (Urine)" covered "Calcium" (2026-07-02
// accuracy audit; false-OK is the worst failure for an error-prevention tool).
//
// Order matters:
// 1. specimen guard FIRST — a urine/stool/csf test never covers a serum ask
//    (and vice versa), through EVERY later path including semanticallyMatch's
//    boundary-contains (which would re-admit "calciumurine" ⊇ "calcium").
// 2. substring — kept for the legit short-form case: agent-notepad "cbc" must
//    cover the verbose canonical "Complete Blood Count (CBC)".
// 3. semanticallyMatch — full guard stack (methodology, variant family,
//    digit discriminator, clinical qualifiers) for everything else.
const SPECIMEN_RE = /(urine|stool|csf|saliva|sputum|semen|swab)/;

// Generic words that must never cover (or be covered) via the loose
// substring/token paths — "test" would otherwise cover "Testosterone Total".
const GENERIC_WORDS = new Set(['test', 'tests', 'profile', 'panel', 'checkup', 'package', 'screen', 'screening', 'basic', 'advanced', 'blood', 'serum', 'total']);

// Clinical-variant veto for the loose paths (adversarial-verify catch,
// 2026-07-02): the raw substring fired BEFORE semanticallyMatch's guards, so
// generic "Vitamin D" in a package covered a "Vitamin D3" ask (different
// metabolite). Two vetoes, mirroring semanticallyMatch's own logic:
// - digit discriminator: same string once digits are removed but different
//   digit runs (vitamind3 vs vitamind, b12 vs b2) = clinically distinct;
// - variant-family marker present on ONE side or DIFFERING (d3 vs total,
//   iga vs igg) = distinct. One-sided is deliberate: covering a specific
//   variant with a generic name is the false-OK this tool exists to prevent
//   (flagging it instead is the fail-safe direction).
function variantVeto(n: string, b: string): boolean {
  if (n.replace(/[0-9]/g, '') === b.replace(/[0-9]/g, '') &&
      (n.match(/[0-9]+/g) || []).join(',') !== (b.match(/[0-9]+/g) || []).join(',')) {
    return true;
  }
  const nv = extractVariantMarker(n);
  const bv = extractVariantMarker(b);
  if (nv && bv) return nv.family === bv.family && nv.marker !== bv.marker;
  return Boolean((nv && b.includes(nv.family)) || (bv && n.includes(bv.family)));
}

// A sodium therapeutic-drug level is not an electrolyte sodium measurement.
// The catalog currently misspells the test "Sodium Valporic Acid"; accept both
// spellings in this terminal veto. Generic prefix matching otherwise makes the
// KFT atom "Sodium" cover the whole drug name.
function sodiumValproateVeto(aRaw: string, bRaw: string): boolean {
  const strip = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const a = strip(aRaw);
  const b = strip(bRaw);
  const isDrugLevel = (s: string) => s.includes('sodium') && /valpro|valpor/.test(s);
  return (a === 'sodium' && isDrugLevel(b)) || (b === 'sodium' && isDrugLevel(a));
}

export function bookedCovers(requiredRaw: string, bookedRaw: string): boolean {
  const strip = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const n = strip(requiredRaw);
  const b = strip(bookedRaw);
  if (!n || !b) return false;
  const nSpec = (n.match(SPECIMEN_RE) || [])[1] || '';
  const bSpec = (b.match(SPECIMEN_RE) || [])[1] || '';
  if (nSpec !== bSpec) return false; // different specimen = different test, always
  if (b === n) return true;
  // TERMINAL vetoes — semanticallyMatch itself passes vitamind3≈vitamind and
  // profile≈lipidprofile (pre-existing gaps in its guards), so falling through
  // to it after a veto would re-admit exactly the false-OK being blocked.
  if (GENERIC_WORDS.has(n) || GENERIC_WORDS.has(b)) return false;
  if (sodiumValproateVeto(n, b)) return false;
  if (variantVeto(n, b)) return false;
  // Word-token equality — short abbreviations (cbc, lft, kft: 3 chars, under
  // the substring gate) appear as standalone tokens in verbose canonicals
  // ("Complete Blood Count (CBC)"). Exact-token is safe where substring isn't;
  // ≥3 keeps 1-2 char fragments (K, Ca) from token-matching unrelated names.
  const tokens = (s: string) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // Word-order permutation — "Total T3" ≡ "T3 - Total" (catalog panel params
  // vs canonical test names use both orders; reconciliation dig 2026-07-03).
  // Same token MULTISET = same test; order carries no clinical meaning in
  // catalog names. Runs AFTER the specimen + generic + variant vetoes above,
  // so a permuted-but-clinically-distinct pair is already rejected.
  //
  // RATIO EXCEPTION (adversarial-verify 2026-07-03): for a RATIO test, operand
  // ORDER is the analyte — "BUN/Creatinine" ≠ "Creatinine/BUN" (reciprocals),
  // "Cholesterol:HDL" ≠ "HDL:Cholesterol". A raw multiset match would false-OK
  // them. No reversed pair exists in today's catalog, but bookedCovers is a
  // shared LIVE-booking primitive — guard by construction, don't rely on the
  // catalog staying clean. Skip permutation when either name is ratio-shaped
  // (has a ':'/'/' operator or a 'ratio' token); such names must match by the
  // stricter rules below or not at all.
  const ratioShaped = (s: string) => /[:/]/.test(s) || /\bratio\b/i.test(s);
  if (!ratioShaped(requiredRaw) && !ratioShaped(bookedRaw)) {
    const nTok = tokens(requiredRaw);
    const bTok = tokens(bookedRaw);
    if (nTok.length >= 2 && nTok.length === bTok.length &&
        [...nTok].sort().join('|') === [...bTok].sort().join('|')) return true;
  }
  if (n.length >= 3 && !GENERIC_WORDS.has(n) && tokens(bookedRaw).includes(n)) return true;
  if (b.length >= 3 && !GENERIC_WORDS.has(b) && tokens(requiredRaw).includes(b)) return true;
  if (b.length >= 4 && n.length >= 4 && !GENERIC_WORDS.has(n) && !GENERIC_WORDS.has(b) &&
      (b.includes(n) || n.includes(b))) return true;
  return semanticallyMatch(requiredRaw, bookedRaw);
}

// ============================================================
// panelAwareCovers — booking-check coverage with panel expansion
// ============================================================
// bookedCovers is name↔name; it cannot see that a PANEL ask is satisfied by
// its constituent ATOMS. Live 2026-07-03 (BLR1000226 et al.): a booked
// "Full Body Checkup" expands to ~100 atomic params (SGPT, creatinine, TSH…)
// yet detected "Liver Function Test (LFT)" / "KFT" / "TFT" / "CBC" were
// flagged missing every 25s poll — the dominant false-mismatch class in the
// daily report (LFT 241×, KFT 240×, CBC 217×).
//
// This wrapper adds ONE panel hop on the REQUIRED side: if no booked name
// covers the ask directly, and the ask resolves to a catalog panel (≥2
// params), it is covered only when EVERY param is covered by some booked
// name (probed live: LFT 12/12, KFT 11/11, TFT 3/3, CBC 24/24 vs Full Body;
// Dengue Rapid w/ CBC 0/4 → correctly still flags). ALL-params is the
// fail-safe threshold — partial coverage keeps flagging; false-OK is the
// worst failure for an error-prevention tool.
//
// A param may itself be a nested panel (Dengue's "Complete Blood Count
// (CBC)" param) — recurse one level via `seen` (cycle-safe), so a booked
// order carrying CBC atoms covers that nested param too.
export function panelAwareCovers(
  requiredRaw: string,
  booked: string[],
  panelParams: Map<string, string[]>,
  seen?: Set<string>,
): boolean {
  if (booked.some(b => bookedCovers(requiredRaw, String(b)))) return true;
  const key = String(requiredRaw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!key || (seen && seen.has(key))) return false;
  const params = panelParams.get(key);
  if (!params || params.length < 2) return false;
  const nextSeen = seen ? new Set(seen) : new Set<string>();
  nextSeen.add(key);
  return params.every(p => panelAwareCovers(String(p), booked, panelParams, nextSeen));
}

function computeSemanticallyMatch(required: string, candidate: string): boolean {
  // Pre-normalization check for SHORT_ABBREVS on original forms
  // This must happen BEFORE synonym expansion, else 't4'→'thyroxine' and 't4total' won't be caught
  const reqOrig = required.toLowerCase().trim();
  const candOrig = candidate.toLowerCase().trim();

  // Terminal clinical distinction: therapeutic Sodium Valproate/Valporic Acid
  // levels are not covered by the generic Sodium electrolyte inside KFT.
  if (sodiumValproateVeto(reqOrig, candOrig)) return false;

  // Handle short abbreviations specially — prevent clinical-qualifier collisions & coincidental substrings
  // "rbc" should match "rbccount" ✓; "t4" should NOT match "ft4" ✗ (different tests)
  // "ca" should NOT match "carbohydrateantigen199" ✗ (coincidental substring)
  if (SHORT_ABBREVS.has(reqOrig) || SHORT_ABBREVS.has(candOrig)) {
    const shorter = reqOrig.length < candOrig.length ? reqOrig : candOrig;
    const longer = reqOrig.length < candOrig.length ? candOrig : reqOrig;

    if (longer.includes(shorter)) {
      const idx = longer.indexOf(shorter);
      const before = longer.slice(0, idx);
      const after = longer.slice(idx + shorter.length);

      // REJECT if a single clinical-qualifier letter precedes the abbrev
      // e.g., 'f' in 'ft4' (Free T4 ≠ Total T4), 't' in 'tca' (theoretical)
      // This catches the FALSE-POSITIVE collisions at the source
      if (before.length === 1 && /^[a-z]$/.test(before) && shorter.length >= 2) {
        // Single-letter prefix on 2+ char abbrev is a clinical qualifier
        return false;
      }

      // Check if abbrev is surrounded by safe qualifiers (medical context)
      // This allows 't4' + 'total' → 't4total' ✓, but blocks 'ca' → 'carbohydrateantigen199' ✗
      const safeQualifiers = new Set([
        'count', 'level', 'test', 'ratio', 'percentage', 'percent',
        'total', 'serum', 'plasma', 'blood', 'absolute', 'random', 'fasting', 'estimated'
      ]);

      const beforeOk = before.length === 0 || safeQualifiers.has(before) || before.length <= 2;
      const afterOk = after.length === 0 || safeQualifiers.has(after) || after.length <= 2;

      if (beforeOk && afterOk) {
        // Safe context around the abbrev, allow the match
        // Examples: 'rbc' + 'count', 't4' + 'total', 'serum' + 't4', 'na' + 'serum', 'k' + 'potassium'
        return true;
      }

      // If context is not safe, check length ratio — but only reject if BOTH conditions fail:
      // 1. Bad ratio (much longer than abbrev), AND
      // 2. The longer string does NOT start/end with the abbrev (which would indicate prefix/suffix context)
      // This allows 'na' → 'sodium' (starts with abbrev) but rejects 'ca' → 'carbohydrateantigen199' (middle substring)
      if (shorter.length <= 2 && longer.length > shorter.length * 3) {
        // Risky ratio, but check if the abbrev is at a boundary (start or end of string)
        const isPrefix = longer.startsWith(shorter);
        const isSuffix = longer.endsWith(shorter);
        if (!isPrefix && !isSuffix) {
          // Not at a boundary, likely coincidental → reject
          return false;
        }
        // At a boundary, allow (will be checked by contains below anyway)
      }
      // Fall through to contains/Levenshtein checks
    }
  }

  // Now normalize and continue with the rest of the matching logic
  const reqNorm = normalizeParam(required);
  const candNorm = normalizeParam(candidate);

  if (reqNorm === candNorm) return true;

  // Methodology guard — Rapid / ELISA / PCR / CLIA etc. are clinically distinct
  // and must never be matched via contains/substring. If either side has a
  // methodology suffix and the other has a different one (or none), block the
  // match entirely. Exact equality above is unaffected.
  const reqMethod = extractMethodology(reqNorm);
  const candMethod = extractMethodology(candNorm);
  if (reqMethod !== candMethod) return false;

  // Distinct-variant guard — clinically-distinct tests that share a long stem but
  // differ only by a SHORT discriminator token must NEVER cover each other, even
  // though Levenshtein/contains below would treat the 1-char difference as a typo.
  // Proven bug 2026-06-17: "immunoglobuliniga" vs "immunoglobulinigg" = distance 1,
  // maxAllowed 1 → false-match → optimizer dropped IgA + IgM as "covered by IgG"
  // (per CLAUDE.md, IgA/IgG/IgE/IgM are DIFFERENT tests). Same class: Vitamin D
  // variants (D Total / D3 / D 1,25). If both sides carry a variant marker from the
  // same family but the markers DIFFER, block — mirror of the methodology guard.
  const reqVar = extractVariantMarker(reqNorm);
  const candVar = extractVariantMarker(candNorm);
  if (reqVar && candVar && reqVar.family === candVar.family && reqVar.marker !== candVar.marker) {
    return false;
  }

  // CLINICAL QUALIFIER CHECK (post-normalization)
  // After synonym expansion, detect if one normalized form has a clinical-qualifier prefix
  // e.g., 'freethyroxine' vs 'thyroxine' (free = qualifier), 'serumcalcium' vs 'calcium'
  // These are different tests despite being related
  const clinicalQualifierPrefixes = new Set([
    'free', 'total', 'serum', 'plasma', 'blood', 'absolute', 'random',
    'fasting', 'estimated', 'direct', 'indirect', 'conjugated', 'unconjugated', 'bound'
  ]);

  for (const qualifier of clinicalQualifierPrefixes) {
    const reqStartsWith = reqNorm.startsWith(qualifier);
    const candStartsWith = candNorm.startsWith(qualifier);
    // If only one has the qualifier prefix, they're different tests
    if (reqStartsWith !== candStartsWith) {
      return false;
    }
  }

  // Extract significant parts (stripped of common prefixes/suffixes)
  // FIX #13: Medical abbreviations (2-3 chars like AEC, IgA, etc.) are clinically meaningful
  // and must not be filtered out. Only filter true noise (single chars).
  const extractWords = (param: string): string[] => {
    const stripped = param
      .replace(/^(serum|plasma|blood|total|absolute|random|fasting|estimated)/g, '')
      .replace(/(count|level|test|ratio|percentage|percent)$/g, '');
    // Keep both full and stripped forms, but apply conservative length filter:
    // - Full form: always kept
    // - Stripped form: kept if >= 2 chars (preserves medical abbreviations like AEC, IgA, TSH)
    const result: string[] = [param];
    if (stripped !== param && stripped.length >= 2) {
      result.push(stripped);
    }
    return result.filter(w => w.length >= 1);
  };

  const reqWords = extractWords(reqNorm);
  const candWords = extractWords(candNorm);

  // Check if any significant word matches EXACTLY
  for (const rw of reqWords) {
    for (const cw of candWords) {
      if (rw === cw) return true;

      // DIGIT-DISCRIMINATOR GUARD (2026-06-18) — two words that differ only in a
      // DIGIT are clinically DISTINCT, never a typo: t3free ↔ t4free (Free T3 vs
      // Free T4), d2 ↔ d3 (Vitamin D2 vs D3), b9 ↔ b12. Levenshtein below would
      // treat the 1-char digit swap as a typo and false-match (proven bug: FT4
      // booked T3-Free). If the two words are identical after removing digits BUT
      // their digit-sequences differ, block. Mirror of the variant-marker guard.
      if (rw.replace(/[0-9]/g, '') === cw.replace(/[0-9]/g, '') &&
          (rw.match(/[0-9]+/g) || []).join() !== (cw.match(/[0-9]+/g) || []).join()) {
        continue; // distinct digit-discriminated tests — do not Levenshtein-match
      }

      // Levenshtein for typos — relative threshold (max 10% of string length)
      // Absolute distance ≤ 2 is too loose: vitaminb12 ↔ vitamind2 = distance 2 but different tests
      if (Math.abs(rw.length - cw.length) <= 2 && rw.length >= 6 && cw.length >= 6) {
        const distance = levenshteinDistance(rw, cw);
        const maxAllowed = Math.max(1, Math.floor(Math.max(rw.length, cw.length) * 0.10));
        if (distance <= maxAllowed) return true;
      }
    }
  }

  // Contains check: two paths
  const lenDiff = Math.abs(reqNorm.length - candNorm.length);
  const maxLen = Math.max(reqNorm.length, candNorm.length);
  const minLen = Math.min(reqNorm.length, candNorm.length);

  // Path 1: WORD-BOUNDARY prefix/suffix match (looser length gate for genuine boundary cases)
  // e.g., 'potassium' (9) vs 'potassiumstandalone' (19) — perfect prefix, allow despite length diff
  // Gate: minimum 6 chars each, length diff <= 20 (word boundary matches have bounded trailing stuff)
  if (minLen >= 6 && lenDiff <= 20) {
    if (
      (reqNorm.startsWith(candNorm) && candNorm.length >= minLen) ||
      (candNorm.startsWith(reqNorm) && reqNorm.length >= minLen) ||
      (reqNorm.endsWith(candNorm) && candNorm.length >= minLen) ||
      (candNorm.endsWith(reqNorm) && reqNorm.length >= minLen)
    ) {
      return true;
    }
  }

  // Path 2: Generic substring contains (original strict gate)
  // length diff must be <= 30% of max, minimum 8 chars
  if (minLen >= 8 && lenDiff <= Math.ceil(maxLen * 0.30)) {
    if (reqNorm.includes(candNorm) || candNorm.includes(reqNorm)) {
      return true;
    }
  }

  return false;
}
