// =============================================================
// Engineering Review: Matching Regression Tests (MR-01 to MR-29)
//
// Tests the matching engine against the 29 regression cases from
// Package Optimizer's test-cases.json. These represent real bugs
// and edge cases found in production.
//
// NOTE: These tests run against TEST_ABBREVIATIONS (local fallback)
// since we don't have OMS API data in tests. They verify the
// resolution hierarchy works correctly for abbreviations and
// compound terms.
// =============================================================

import { describe, it, expect } from 'vitest';
import {
  TEST_ABBREVIATIONS,
  CHEMICAL_SYMBOLS,
  CSV_OVERRIDES,
} from '../../src/server/matching/constants.js';
import { generateSearchVariants, normalizeParam } from '../../src/server/matching/normalize.js';
import { semanticallyMatch, calculateMatchScore } from '../../src/server/matching/scoring.js';

describe('Matching Regression Tests (MR-01 to MR-29)', () => {
  // Helper: check if any variant of input maps to expected in abbreviations
  function resolves(input: string, expectedSubstring: string): boolean {
    const variants = generateSearchVariants(input.toLowerCase().trim());
    for (const v of variants) {
      const mapped = TEST_ABBREVIATIONS[v];
      if (mapped && mapped.toLowerCase().includes(expectedSubstring.toLowerCase())) {
        return true;
      }
    }
    return false;
  }

  function mappedTo(input: string): string | null {
    const variants = generateSearchVariants(input.toLowerCase().trim());
    for (const v of variants) {
      if (TEST_ABBREVIATIONS[v]) return TEST_ABBREVIATIONS[v];
    }
    return null;
  }

  // MR-01: anti tg → Anti Thyroglobulin
  it('MR-01: "anti tg" should match Anti Thyroglobulin', () => {
    expect(resolves('anti tg', 'Thyroglobulin')).toBe(true);
    const mapped = mappedTo('anti tg');
    expect(mapped).not.toContain('TPO');
  });

  // MR-02: immunoglobulin iga → IgA, NOT IgG
  it('MR-02: "immunoglobulin iga" should match IgA, not IgG/IgE', () => {
    const mapped = mappedTo('immunoglobulin iga');
    expect(mapped).toBe('Immunoglobulin IgA');
  });

  // MR-03: vit d3 → Vitamin D Gold
  it('MR-03: "vit d3" should match Vitamin D Gold', () => {
    expect(resolves('vit d3', 'Vitamin D Gold')).toBe(true);
  });

  // MR-04: vitamin d 1,25 → 1,25-Dihydroxy
  it('MR-04: "vitamin d 1,25" should match 1,25-Dihydroxy', () => {
    expect(resolves('vitamin d 1,25', '1,25-Dihydroxy')).toBe(true);
  });

  // MR-05: cbp → Complete Haemogram (CBP)
  it('MR-05: "cbp" should match Complete Haemogram', () => {
    expect(resolves('cbp', 'Haemogram')).toBe(true);
  });

  // MR-06: lft → Liver Function Test
  it('MR-06: "lft" should match Liver Function Test', () => {
    expect(resolves('lft', 'Liver Function Test')).toBe(true);
  });

  // MR-07: kft → Kidney Function Test
  it('MR-07: "kft" should match Kidney Function Test', () => {
    expect(resolves('kft', 'Kidney Function Test')).toBe(true);
  });

  // MR-08: tft → Thyroid Function Test
  it('MR-08: "tft" should match Thyroid Function Test', () => {
    expect(resolves('tft', 'Thyroid Function Test')).toBe(true);
  });

  // MR-09: hba1c → Glycosylated Haemoglobin
  it('MR-09: "hba1c" should match Glycosylated Haemoglobin', () => {
    expect(resolves('hba1c', 'Glycosylated Haemoglobin')).toBe(true);
  });

  // MR-10: vitamin b12 → Vitamin B12, NOT Vitamin D
  it('MR-10: "vitamin b12" should match Vitamin B12, not Vitamin D', () => {
    const mapped = mappedTo('vitamin b12');
    expect(mapped).toBe('Vitamin B12');
  });

  // MR-11: esr
  it('MR-11: "esr" should resolve (short abbreviation kept)', () => {
    expect(resolves('esr', 'ESR')).toBe(true);
  });

  // MR-12: crp
  it('MR-12: "crp" should resolve to C-Reactive Protein', () => {
    expect(resolves('crp', 'C-Reactive Protein')).toBe(true);
  });

  // MR-13: na → Sodium (chemical symbol)
  it('MR-13: "na" should map to Sodium via chemical symbols', () => {
    expect(CHEMICAL_SYMBOLS['na']).toBe('Sodium');
    // Also in abbreviations
    expect(TEST_ABBREVIATIONS['na']).toBe('Sodium');
  });

  // MR-14: tsh
  it('MR-14: "tsh" should resolve', () => {
    expect(resolves('tsh', 'TSH')).toBe(true);
  });

  // MR-15: ft3 → T3 - Free
  it('MR-15: "ft3" should match Free T3', () => {
    expect(mappedTo('ft3')).toBe('T3 - Free');
  });

  // MR-16: ft4 → Free T4
  it('MR-16: "ft4" should match Free T4', () => {
    expect(mappedTo('ft4')).toBe('Free T4 (FT4)');
  });

  // MR-20: ige → IgE only
  it('MR-20: "ige" should match IgE, not IgG or IgA', () => {
    expect(mappedTo('ige')).toBe('Immunoglobulin E (Total IgE)');
  });

  // MR-21: igg → IgG only
  it('MR-21: "igg" should match IgG, not IgA or IgE', () => {
    expect(mappedTo('igg')).toBe('Immunoglobulin IgG');
  });

  // MR-22: Lipid Profile Advanced
  it('MR-22: "lipid profile advanced" should match advanced variant', () => {
    expect(resolves('lipid profile advanced', 'Advanced')).toBe(true);
  });

  // MR-23: protein should NOT return CRP/HSCRP
  it('MR-23: "protein" should map to Total Protein, not CRP', () => {
    expect(mappedTo('protein')).toBe('Total Protein');
  });

  // MR-24: HCV
  it('MR-24: "hcv" should match Hepatitis C', () => {
    expect(resolves('hcv', 'Hepatitis C')).toBe(true);
  });

  // MR-25: FSH → individual FSH
  it('MR-25: "fsh" should match FSH (individual test)', () => {
    expect(mappedTo('fsh')).toBe('FSH');
  });

  // MR-26: RA factor
  it('MR-26: "ra factor" should match Rheumatoid Factor', () => {
    expect(resolves('ra factor', 'Rheumatoid Factor')).toBe(true);
  });

  // MR-27: ca125
  it('MR-27: "ca125" should match Cancer Antigen 125', () => {
    expect(resolves('ca125', 'Cancer Antigen 125')).toBe(true);
  });

  // MR-28: fasting sugar → FBS
  it('MR-28: "fasting sugar" should match FBS, not Urine Sugar', () => {
    const mapped = mappedTo('fasting sugar');
    expect(mapped).toBe('Fasting Blood Sugar (FBS)');
  });

  // MR-29: vitamin d → Vitamin D (total), not Gold. Canonical name in the
  // reference table drifted 'Vitamin D' → 'Vitamin D, Total' (same test);
  // assert the intent, not the exact label (updated 2026-06-10).
  it('MR-29: "vitamin d" should match Vitamin D (total), not Gold', () => {
    const mapped = mappedTo('vitamin d');
    expect(mapped).toMatch(/^Vitamin D(, Total)?$/);
    expect(mapped).not.toContain('Gold');
    expect(mapped).not.toContain('1,25');
  });
});

describe('Variant Generation', () => {
  it('generates all space/hyphen variants for "vitamin b12"', () => {
    const variants = generateSearchVariants('vitamin b12');
    expect(variants).toContain('vitamin b12');
    expect(variants).toContain('vitaminb12');
    expect(variants).toContain('vitamin-b12');
    expect(variants).toContain('vitamin b 12');
  });

  it('generates all variants for "hba1c"', () => {
    const variants = generateSearchVariants('hba1c');
    expect(variants).toContain('hba1c');
    expect(variants).toContain('hba 1c');  // letter-number boundary
    expect(variants).toContain('hba 1 c'); // number-letter boundary too
    // Note: "hb a1c" is a letter-letter split that generateSearchVariants
    // doesn't produce — that's why it's in TEST_ABBREVIATIONS as a separate entry
  });

  it('generates variants for "anti tg"', () => {
    const variants = generateSearchVariants('anti tg');
    expect(variants).toContain('anti tg');
    expect(variants).toContain('antitg');
    expect(variants).toContain('anti-tg');
  });
});

describe('Semantic Matching', () => {
  it('matches normalized synonyms (pcv = hematocrit)', () => {
    expect(semanticallyMatch('pcv', 'hematocrit')).toBe(true);
  });

  it('matches exact params', () => {
    expect(semanticallyMatch('hemoglobin', 'hemoglobin')).toBe(true);
  });

  it('matches haem/hem spelling variants', () => {
    expect(semanticallyMatch('haemoglobin', 'hemoglobin')).toBe(true);
  });

  it('matches short abbreviations in longer strings', () => {
    expect(semanticallyMatch('rbc', 'rbccount')).toBe(true);
    expect(semanticallyMatch('wbc', 'totalwbc')).toBe(true);
  });

  it('does NOT match unrelated short abbreviations', () => {
    // This tests that the matching isn't too loose
    expect(semanticallyMatch('sodium', 'potassium')).toBe(false);
  });
});

describe('CSV Overrides', () => {
  it('D3 variants all map to Vitamin D Gold', () => {
    expect(CSV_OVERRIDES['d3']).toContain('Vitamin D Gold');
    expect(CSV_OVERRIDES['vit d3']).toContain('Vitamin D Gold');
    expect(CSV_OVERRIDES['vitamin d3']).toContain('Vitamin D Gold');
    expect(CSV_OVERRIDES['cholecalciferol']).toContain('Vitamin D Gold');
  });
});

// =============================================================
// Auto-strip qualifier aliases (load-time helper)
//
// Pure-function tests for generateQualifierStrippedAliases — the helper
// that auto-derives shortened aliases at reference-load time so the
// resolver can match common shortenings without manual entries. This
// is the fix for the "Kidney Function Test → KFT/RFT canonical" gap.
// =============================================================
import { generateQualifierStrippedAliases } from '../../src/server/matching/reference-resolver.js';

describe('Auto-strip qualifier aliases', () => {
  it('AS-01: drops trailing parenthetical', () => {
    expect(generateQualifierStrippedAliases('Liver Function Test (LFT)'))
      .toContain('Liver Function Test');
  });

  it('AS-02: drops " - <variant>" suffix', () => {
    expect(generateQualifierStrippedAliases('Full Body Checkup - Basic'))
      .toContain('Full Body Checkup');
  });

  it('AS-03: drops " with <qualifier>" tail', () => {
    expect(generateQualifierStrippedAliases('Kidney Function Test with Electrolytes (KFT / RFT)'))
      .toContain('Kidney Function Test');
  });

  it('AS-04: combination strip (parenthetical + with-tail)', () => {
    const out = generateQualifierStrippedAliases('Kidney Function Test with Electrolytes (KFT / RFT)');
    expect(out).toContain('Kidney Function Test with Electrolytes');
    expect(out).toContain('Kidney Function Test');
  });

  it('AS-05: leaves single-word names alone', () => {
    expect(generateQualifierStrippedAliases('CBC')).toEqual([]);
  });

  it('AS-06: never returns the canonical itself', () => {
    const c = 'Liver Function Test (LFT)';
    expect(generateQualifierStrippedAliases(c)).not.toContain(c);
  });
});
