// =============================================================
// Normalization & Variant Generation — extracted from Package Optimizer v6
//
// LEARNINGS:
// - NEVER filter w.length > 2 — IgA, D3, B12, Na are significant medical terms
// - generateSearchVariants() is the FIX for space/hyphen sensitivity (V5.4)
//   "vitamin b12", "vitamin b 12", "vitaminb12", "vitamin-b-12" all must work
// - Fix at ALGORITHM level, not by adding individual mappings (V5.4 principle)
// - British→American spelling normalization: haem→hem, colour→color
// =============================================================

import type { AbbreviationMap } from './types.js';

// ============================================================
// MEDICAL SYNONYMS — TRUE synonyms (same measurement, different names)
// ============================================================
// Exported so the resolver can apply the SAME synonym knowledge on the
// alias-lookup path that normalizeParam applies on the param-matching path.
// Without this, a synonym known here (e.g. ft3 -> freetriiodothyronine) was
// invisible to resolveTerm, so bare abbreviations like FT3/T3/FT4 fell through
// to unmatched (knowledge-in-one-layer-only bug).
export const MEDICAL_SYNONYMS: Record<string, string> = {
  'pcv': 'hematocrit',
  'packedcellvolume': 'hematocrit',
  'hct': 'hematocrit',
  'hgb': 'hemoglobin',
  'hg': 'hemoglobin',
  'hb': 'hemoglobin',
  'plt': 'platelet',
  'platelets': 'platelet',
  'plateletcount': 'platelet',
  'tlc': 'wbc',
  'totalleukocytecount': 'wbc',
  'whitebloodcellcount': 'wbc',
  'whitecellcount': 'wbc',
  'leucocyte': 'leukocyte',
  'leucocytes': 'leukocyte',
  'lymphocytecount': 'lymphocyte',
  'monocytecount': 'monocyte',
  'basophilcount': 'basophil',
  'eosinophilcount': 'eosinophil',
  'neutrophilcount': 'neutrophil',
  'erythrocyte': 'rbc',
  'erythrocytes': 'rbc',
  'redbloodcellcount': 'rbc',
  'redcellcount': 'rbc',
  // CBC abbreviation expansions (CatalogService uses abbreviations in package sub-tests)
  'mpv': 'meanplateletvolume',
  'rdw': 'redcelldistributionwidth',
  'mcv': 'meancorpuscularvolume',
  'mch': 'meancorpuscularhemoglobin',
  'mchc': 'meancorpuscularhemoglobinconcentration',
  'esr': 'erythrocytesedimentationrate',
  'aec': 'absoluteeosinophilcount',
  'alc': 'absolutelymphocytecount',
  'anc': 'absoluteneutrophilcount',
  'sgot': 'aspartateaminotransferase',
  'ast': 'aspartateaminotransferase',
  'sgpt': 'alanineaminotransferase',
  'alt': 'alanineaminotransferase',
  'ggt': 'gammaglutamyltransferase',
  'bun': 'bloodureanitrogen',
  'gfr': 'glomerularfiltrationrate',
  'egfr': 'glomerularfiltrationrate',
  'estimatedglomerularfiltrationrate': 'glomerularfiltrationrate',
  'tsh': 'thyroidstimulatinghormone',
  't3': 'triiodothyronine',
  't4': 'thyroxine',
  'ft3': 'freetriiodothyronine',
  'ft4': 'freethyroxine',
  'na': 'sodium',
  'k': 'potassium',
  'hba1c': 'glycosylatedhemoglobin',
  'fbs': 'fastingbloodsugar',
  'bloodsugar': 'fastingbloodsugar',
  'ppbs': 'postprandialbloodsugar',
  'crp': 'creactiveprotein',
  'hscrp': 'highsensitivitycreactiveprotein',
  'tibc': 'totalironbindingcapacity',
  'uibc': 'unsaturatedironbindingcapacity',
  'ldl': 'lowdensitylipoprotein',
  'hdl': 'highdensitylipoprotein',
  'vldl': 'verylowdensitylipoprotein',
  'psa': 'prostatespecificantigen',
  'amh': 'antimullerianhormone',
  'fsh': 'folliclestimulatinghormone',
  'lh': 'luteinizinghormone',
};

/**
 * Normalize a parameter name for comparison.
 * Handles: parenthetical abbreviations, leading abbreviation prefixes,
 * British/American spelling, medical synonyms, plurals.
 *
 * Goal: "AEC-Absolute Eosinophil Count" and "Absolute Eosinophil Count (AEC)"
 * must both normalize to the same string.
 */
// Memoized — called ~500K times per heavy /optimize (catalog params repeat
// across candidates and recursion levels); 8 regex passes each unmemoized.
// Cap prevents unbounded growth from pathological inputs.
const normalizeCache = new Map<string, string>();
const NORMALIZE_CACHE_MAX = 50_000;

export function normalizeParam(p: string): string {
  if (!p) return '';
  const hit = normalizeCache.get(p);
  if (hit !== undefined) return hit;
  const result = computeNormalizeParam(p);
  if (normalizeCache.size >= NORMALIZE_CACHE_MAX) normalizeCache.clear();
  normalizeCache.set(p, result);
  return result;
}

// Methodology tokens are clinically distinct (Rapid ≠ ELISA ≠ PCR) and MUST
// survive normalization so the methodology guard in scoring.semanticallyMatch can
// block cross-method coverage. Proven bug 2026-06-17: "Dengue Profile (Rapid)"
// and "Dengue profile (ELISA)" both stripped their parens → both normalized to
// "dengueprofile" → exact-match → optimizer dropped Rapid as covered-by-ELISA.
// Kept in sync with scoring.METHODOLOGY_SUFFIXES (duplicated to avoid a cross-
// module import cycle; both are short, stable clinical lists).
const METHODOLOGY_PAREN_TOKENS = new Set([
  'rapid', 'elisa', 'pcr', 'rtpcr', 'realtimepcr', 'reversetranscriptasepcr',
  'eclia', 'cmia', 'clia', 'microscopy', 'culture', 'smear', 'ifa', 'eia', 'rdt', 'ict',
]);

function computeNormalizeParam(p: string): string {

  // Step 1: Strip parenthetical content — "(RBC count)", "(AEC)", "(TC)" etc. —
  // EXCEPT a parenthetical that is purely a methodology token (Rapid/ELISA/PCR…):
  // preserve it as a trailing suffix so two methods don't collapse to the same norm.
  let cleaned = p.replace(/\(([^)]*)\)/g, (_m, inner) => {
    const tok = String(inner).toLowerCase().replace(/[^a-z0-9]/g, '');
    return METHODOLOGY_PAREN_TOKENS.has(tok) ? ' ' + tok : '';
  }).trim();

  // Step 2: Strip abbreviation prefixes before full names
  // Only strip ALL-LETTER prefixes (no digits). This preserves test identifiers
  // like T3, T4, B12, D3, 17-OH that are the meaningful part of the param name.
  // "SGOT / AST - Aspartate..." → all-caps, any spacing around dash
  cleaned = cleaned.replace(/^(?:[A-Z]{1,5}\s*\/\s*)*[A-Z]{1,5}\s*[-–—]\s*/, '').trim();
  // "Hb - Haemoglobin" → mixed-case, but requires spaces around dash (unlike "Gamma-Glutamyl")
  cleaned = cleaned.replace(/^[A-Za-z]{1,5}\s+[-–—]\s+/, '').trim();
  // "AEC-Absolute Eosinophil Count" → abbreviation directly attached with hyphen
  cleaned = cleaned.replace(/^[A-Z]{2,5}-(?=[A-Z][a-z])/, '').trim();

  // Step 3: Strip trailing "/ ABBR" (e.g. "Alanine AminoTransferase/ ALT")
  cleaned = cleaned.replace(/\s*\/\s*[A-Z0-9]{1,5}$/i, '').trim();

  // Step 3: Lowercase, strip non-alphanum, British→American
  let norm = cleaned.toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/haem/g, 'hem')
    .replace(/colour/g, 'color')
    .replace(/behaviour/g, 'behavior');

  // Step 4: Strip trailing 's' for plural (but not 'ss' like "stress")
  if (norm.length > 3 && norm.endsWith('s') && !norm.endsWith('ss')) {
    norm = norm.slice(0, -1);
  }

  // Step 5: Handle compound names — simplify to base term
  // BUT don't simplify "platelethematocrit" (that's a different measurement)
  if (norm.startsWith('hematocrit') && norm !== 'hematocrit' && !norm.startsWith('platelethematocrit')) {
    norm = 'hematocrit';
  }
  if (norm.startsWith('hemoglobin') && norm !== 'hemoglobin') {
    norm = 'hemoglobin';
  }
  if (norm.startsWith('plateletcount') || norm === 'platelet') {
    norm = 'platelet';
  }

  // Step 6: Apply medical synonyms
  if (MEDICAL_SYNONYMS[norm]) {
    norm = MEDICAL_SYNONYMS[norm];
  }
  return norm;
}

/**
 * CRITICAL FOR HEALTHCARE: Generate ALL possible space/hyphen/case variants of a search term.
 *
 * This ensures "vitamin b 12", "vitaminb12", "vitamin-b-12" etc. all match correctly.
 * This is the V5.4 fix — fix at algorithm level, not by adding individual mappings.
 *
 * LEARNING: This function is the reason we don't need to manually add every
 * space/hyphen variant to TEST_ABBREVIATIONS. Used by reference-resolver
 * (at build time to pre-compute searchVariants) and by the legacy resolver's
 * runtime matching (now removed).
 */
export function generateSearchVariants(term: string): string[] {
  const lower = term.toLowerCase().trim();
  const variants = new Set<string>();

  // Original
  variants.add(lower);

  // No spaces/hyphens/slashes at all — strip everything
  variants.add(lower.replace(/[\s\-\/]+/g, ''));

  // All separators (space, hyphen, slash) converted to hyphens
  variants.add(lower.replace(/[\s\/]+/g, '-'));

  // All separators converted to spaces
  variants.add(lower.replace(/[\-\/]+/g, ' '));

  // Slash specifically converted to space (e.g., "APO-A1/APO-B Ratio" → "APO-A1 APO-B Ratio")
  variants.add(lower.replace(/\//g, ' '));

  // Slash specifically converted to nothing (e.g., "APO-A1/APO-B" → "APO-A1APO-B")
  variants.add(lower.replace(/\//g, ''));

  // Normalized (single spaces, any separator collapsed)
  variants.add(lower.replace(/[\s\-\/]+/g, ' ').trim());

  // Handle alphanumeric boundaries (vitamin b12 -> vitaminb12, vitamin b 12, etc.)
  // Add space between letter and number: "b12" -> "b 12"
  const withSpaceBeforeNum = lower.replace(/([a-z])(\d)/gi, '$1 $2');
  variants.add(withSpaceBeforeNum);
  variants.add(withSpaceBeforeNum.replace(/\s+/g, ''));
  variants.add(withSpaceBeforeNum.replace(/\s+/g, '-'));

  // Remove space between letter and number: "b 12" -> "b12"
  const noSpaceBeforeNum = lower.replace(/([a-z])\s+(\d)/gi, '$1$2');
  variants.add(noSpaceBeforeNum);
  variants.add(noSpaceBeforeNum.replace(/\s+/g, ''));
  variants.add(noSpaceBeforeNum.replace(/\s+/g, '-'));

  // Handle number-letter boundaries: "a1c" -> "a 1 c", "a1 c"
  const withSpaceAfterNum = lower.replace(/(\d)([a-z])/gi, '$1 $2');
  variants.add(withSpaceAfterNum);
  variants.add(withSpaceAfterNum.replace(/\s+/g, ''));

  // Combination: spaces around all numbers
  const spacedNums = lower.replace(/([a-z])(\d)/gi, '$1 $2').replace(/(\d)([a-z])/gi, '$1 $2');
  variants.add(spacedNums);
  variants.add(spacedNums.replace(/\s+/g, '-'));

  // No spaces around numbers
  const noSpacedNums = lower.replace(/([a-z])\s*(\d)/gi, '$1$2').replace(/(\d)\s*([a-z])/gi, '$1$2');
  variants.add(noSpacedNums);

  // Remove empty variants
  variants.delete('');

  return Array.from(variants);
}

