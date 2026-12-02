// =============================================================
// Shared types + methodology detection — extracted from
// reference-resolver.ts (manufacturing hardening 2026-07-01, Part 4).
//
// These are leaf definitions with no dependency on the rest of the
// resolver — split out first to break what would otherwise be a circular
// import between reference-resolver.ts and alias-index-builder.ts (which
// needs stripMethodologyFromName to build bare-root aliases).
// =============================================================

export interface ReferenceEntry {
  canonical: string;
  omsName: string;
  type: 'test' | 'package';
  seeds: string[];
  searchVariants: string[];
  parameters: string[];
  subTests?: string[];
  gender: string;
}

export interface CityAvailability {
  type: 'test' | 'package';
  cities: Record<string, {
    price: number;
    tat: string;
    gender: string;
    fasting?: boolean;
    totalTestsPrice?: number;
    numTests?: number;
    numParams?: number;
  }>;
}

export interface ResolveResult {
  input: string;
  /** Unique internal key when one user input expands to multiple canonicals. */
  resolutionKey?: string;
  /** Canonical lookup term used for one branch of a compound expansion. */
  compoundTarget?: string;
  status: 'matched' | 'param_match' | 'not_in_city' | 'unmatched';
  canonical?: string;
  omsName?: string;
  type?: 'test' | 'package';
  params: string[];
  paramName?: string;  // for param_match: the raw parameter name
  price?: number;
  /**
   * Methodology detected in the raw input (elisa, rapid, pcr, rtpcr, clia, ...)
   * or null if the input did not name a method. Used downstream by the
   * optimizer to reject candidates whose name has a conflicting methodology.
   */
  inputMethod?: string | null;
}

// --- Methodology detection (raw input) ---
//
// These patterns detect methodology words in the LLM-extracted test name
// BEFORE normalization. They are intentionally ordered longest-first so that
// "rt-pcr" is caught as 'rtpcr' rather than 'pcr'.
//
// The canonical tokens here must match the METHODOLOGY_SUFFIXES used in
// scoring.ts:extractMethodology() so the two layers stay in sync.
const INPUT_METHODOLOGY_PATTERNS: Array<{ canonical: string; pattern: RegExp }> = [
  { canonical: 'rtpcr',  pattern: /\breverse\s+transcriptase\s+pcr\b/i },
  { canonical: 'rtpcr',  pattern: /\breal[\s-]*time[\s-]*pcr\b/i },
  { canonical: 'rtpcr',  pattern: /\brt[\s-]*pcr\b/i },
  { canonical: 'eclia',  pattern: /\beclia\b/i },
  { canonical: 'cmia',   pattern: /\bcmia\b/i },
  { canonical: 'clia',   pattern: /\bclia\b/i },
  { canonical: 'elisa',  pattern: /\belisa\b/i },
  { canonical: 'elisa',  pattern: /\beia\b/i },           // enzyme immunoassay = ELISA
  { canonical: 'rapid',  pattern: /\brapid\b/i },
  { canonical: 'rapid',  pattern: /\brdt\b/i },           // rapid diagnostic test
  { canonical: 'rapid',  pattern: /\bict\b/i },           // immunochromatographic test
  { canonical: 'ifa',    pattern: /\bifa\b/i },
  { canonical: 'culture', pattern: /\bculture\b/i },
  { canonical: 'microscopy', pattern: /\bmicroscopy\b/i },
  { canonical: 'smear',  pattern: /\bsmear\b/i },
  { canonical: 'pcr',    pattern: /\bpcr\b/i },            // must be LAST (rtpcr/realtime handled above)
];

/**
 * Detect a methodology token in raw user input (before normalization).
 * Returns the canonical token (elisa, rapid, rtpcr, ...) or null.
 */
export function detectInputMethodology(input: string): string | null {
  for (const { canonical, pattern } of INPUT_METHODOLOGY_PATTERNS) {
    if (pattern.test(input)) return canonical;
  }
  return null;
}

/**
 * Strip methodology suffix from a test/package name so method variants
 * of the same clinical test share a root string. Used by Rule 3 to group
 * variants like "Dengue Profile (Rapid)" and "Dengue profile (ELISA)"
 * under the shared root "dengue profile".
 *
 * Handles:
 *   - "(Rapid)", "(ELISA)", "(Slide Method)", "(Tube Method)" parentheticals
 *   - " Rapid", " ELISA", " PCR" trailing words
 *   - Case-insensitive comparison (returns lowercased trimmed root)
 */
export function stripMethodologyFromName(name: string): string {
  let s = name;
  // Parenthetical suffix: "(Rapid)", "(Slide Method)", "(EIA)"
  s = s.replace(/\s*\([^)]*\)\s*$/, '').trim();
  // Trailing method words
  const trailing = [
    'reverse transcriptase pcr', 'real time pcr', 'real-time pcr', 'rt-pcr', 'rt pcr',
    'rtpcr', 'eclia', 'cmia', 'clia', 'elisa', 'microscopy', 'culture', 'smear',
    'rapid', 'ifa', 'eia', 'pcr', 'rdt', 'ict',
  ];
  for (const m of trailing) {
    const re = new RegExp(`\\s+${m.replace(/[-\s]/g, '[-\\s]?')}\\s*$`, 'i');
    s = s.replace(re, '').trim();
  }
  return s.toLowerCase().trim();
}
