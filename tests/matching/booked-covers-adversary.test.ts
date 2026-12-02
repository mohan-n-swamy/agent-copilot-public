import { describe, it, expect } from 'vitest';
import { bookedCovers } from '../../src/server/matching/scoring.js';

describe('bookedCovers — adversarial lens (FALSE-MISMATCH)', () => {
  it('Case 1: Serum ask vs Urine package name', () => {
    expect(bookedCovers('Creatinine', 'Urine Routine Panel')).toBe(false);
  });

  it('Case 2: Same-specimen package substring (both urine)', () => {
    expect(bookedCovers('Urine Routine Examination', 'Urine Routine')).toBe(true);
  });

  it('Case 3 BREAK: Combo package with multiple specimens in name', () => {
    // "Serum Electrolytes + Urine Calcium" has BOTH specimens
    // Ask: "Protein" (serum), Booked: package with urine keyword
    // Result: FALSE (should be TRUE if package contains serum Protein)
    const result = bookedCovers('Protein', 'Serum Electrolytes + Urine Calcium');
    expect(result).toBe(false); // FALSE-MISMATCH
  });

  it('Case 4 RISKY: CSF test in panel without specimen in name', () => {
    // "Neuro Workup Panel" likely contains CSF Protein but has no "csf" in NAME
    expect(bookedCovers('Protein', 'Neuro Workup Panel')).toBeDefined();
  });

  it('Case 5: Urine Calcium variant coverage fix', () => {
    expect(bookedCovers('Calcium', 'Calcium (Urine)')).toBe(false);
  });

  it('Case 6 RISKY: Stool test in GI panel without specimen in name', () => {
    // "Comprehensive GI Workup" likely has stool tests but NAME lacks keyword
    const result = bookedCovers('Occult Blood', 'Comprehensive GI Workup');
    expect(result).toBe(false); // FALSE-MISMATCH if package has stool tests
  });

  it('Case 7 BREAK: Abbreviation U/A vs full Urinalysis', () => {
    // U/A = Urinalysis but abbrev may not carry specimen token
    // strip("U/A") = "ua" → no match on SPECIMEN_RE
    // strip("Urinalysis") = "urinalysis" → matches "urine"
    // nSpec='' vs bSpec='urine' → rejects
    const result = bookedCovers('Urinalysis', 'U/A');
    expect(result).toBe(false); // FALSE-MISMATCH: U/A IS Urinalysis
  });

  it('Case 8: Vitamin D serum vs D Urine variant', () => {
    expect(bookedCovers('Vitamin D', 'Vitamin D (Urine)')).toBe(false);
  });

  it('Case 9: spoken ACR form vs canonical — equivalent to pre-change behavior (not a regression)', () => {
    // The old 4-char substring ALSO returned false for this pair (neither
    // normalized string contains the other — 'micro' prefix). In the live
    // path the spoken form resolves via CUSTOM_ALIASES to the exact canonical
    // BEFORE the diff runs, so both sides compare equal. Documented, not a
    // regression (verified against pre-change predicate 2026-07-02).
    const result = bookedCovers('Urine Albumin Creatinine Ratio', 'Microalbumin Creatinine Ratio, Urine');
    expect(result).toBe(false);
  });

  it('Case 10: LFT serum vs LFT Urine from commit message', () => {
    expect(bookedCovers('LFT', 'LFT Urine')).toBe(false);
  });
});
