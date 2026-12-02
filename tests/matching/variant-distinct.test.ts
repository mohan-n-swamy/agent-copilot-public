import { describe, it, expect } from 'vitest';
import { semanticallyMatch, extractVariantMarker } from '../../src/server/matching/scoring';

// Proven bug 2026-06-17 (live /optimize): input [IgA,IgG,IgM,IgE] → cart had only
// [IgG, IgE], IgA+IgM dropped as "covered by IgG". Root cause: the Levenshtein
// typo-path treated "immunoglobuliniga" vs "immunoglobulinigg" (distance 1) as a
// typo. Per CLAUDE.md, IgA/IgG/IgE/IgM are DIFFERENT tests. These guard the fix.

describe('variant-distinct guard (immunoglobulins never cover each other)', () => {
  it('IgA / IgG / IgM / IgE full canonical names are all mutually DISTINCT', () => {
    const names = [
      'Immunoglobulin IgA',
      'Immunoglobulin IgG',
      'Immunoglobulin IgM',
      'Immunoglobulin E (Total IgE)',
    ];
    for (let i = 0; i < names.length; i++) {
      for (let j = 0; j < names.length; j++) {
        if (i === j) continue;
        expect(semanticallyMatch(names[i], names[j]),
          `${names[i]} must NOT match ${names[j]}`).toBe(false);
      }
    }
  });

  it('extractVariantMarker identifies the immunoglobulin family + marker', () => {
    expect(extractVariantMarker('immunoglobuliniga')).toEqual({ family: 'immunoglobulin', marker: 'iga' });
    expect(extractVariantMarker('immunoglobulinigg')).toEqual({ family: 'immunoglobulin', marker: 'igg' });
    expect(extractVariantMarker('completebloodcount')).toBeNull();
  });

  it('REGRESSION: legit typo/spelling variants STILL match (guard not too broad)', () => {
    expect(semanticallyMatch('Haemoglobin', 'Hemoglobin')).toBe(true);
    expect(semanticallyMatch('Complete Blood Count (CBC)', 'Complete Blood Count (CBC)')).toBe(true);
  });

  it('same immunoglobulin (IgA == IgA) still matches', () => {
    expect(semanticallyMatch('Immunoglobulin IgA', 'Immunoglobulin IgA')).toBe(true);
  });

  // Proven bug 2026-06-17: "Dengue Profile (Rapid)" vs "Dengue profile (ELISA)"
  // both stripped parens → both normalized "dengueprofile" → exact-match → optimizer
  // dropped Rapid as covered-by-ELISA. Fix: methodology parens survive normalization.
  it('methodology in parens is DISTINCT (Rapid ≠ ELISA, not dropped as covered)', () => {
    expect(semanticallyMatch('Dengue Profile (Rapid)', 'Dengue profile (ELISA)')).toBe(false);
    expect(semanticallyMatch('Dengue NS1 Antigen', 'Dengue NS1 Antigen Rapid')).toBe(false);
  });

  it('REGRESSION: non-methodology parens still strip (Vitamin D (Total) == Vitamin D Total)', () => {
    expect(semanticallyMatch('Vitamin D (Total)', 'Vitamin D Total')).toBe(true);
    // identical strings incl. a methodology paren still match
    expect(semanticallyMatch('Dengue Profile (Rapid)', 'Dengue Profile (Rapid)')).toBe(true);
  });
});
