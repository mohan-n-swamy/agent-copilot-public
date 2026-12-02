// bookedCovers — booking-check coverage predicate (2026-07-02 accuracy fix).
// Guards the false-OK class the naive 4-char substring allowed: a booked test
// of a DIFFERENT specimen covering the asked test ("LFT Urine" ⊇ "LFT"), while
// preserving the legit short-form coverage the substring existed for
// (notepad "cbc" ⊇ "Complete Blood Count (CBC)").
import { describe, it, expect } from 'vitest';
import { bookedCovers } from '../../src/server/matching/scoring.js';

describe('bookedCovers — specimen guard (false-OK class)', () => {
  it('booked "LFT Urine" does NOT cover asked "LFT"', () => {
    expect(bookedCovers('LFT', 'LFT Urine')).toBe(false);
  });
  it('booked "Calcium (Urine)" does NOT cover asked "Calcium"', () => {
    expect(bookedCovers('Calcium', 'Calcium (Urine)')).toBe(false);
  });
  it('booked "Calcium" does NOT cover asked "Urine Calcium" (reverse direction)', () => {
    expect(bookedCovers('Urine Calcium', 'Calcium')).toBe(false);
  });
  it('booked "Urine Albumin Creatinine Ratio" does NOT cover asked "Creatinine" (serum implied)', () => {
    expect(bookedCovers('Creatinine', 'Urine Albumin Creatinine Ratio')).toBe(false);
  });
  it('same-specimen urine tests still cover: "Urine Routine" ⊆ "Urine Routine Examination"', () => {
    expect(bookedCovers('Urine Routine', 'Urine Routine Examination')).toBe(true);
  });
});

describe('bookedCovers — legit coverage preserved (no new false-MISMATCH noise)', () => {
  it('exact match covers', () => {
    expect(bookedCovers('Complete Blood Count (CBC)', 'Complete Blood Count (CBC)')).toBe(true);
  });
  it('notepad short form "cbc" is covered by booked "Complete Blood Count (CBC)"', () => {
    expect(bookedCovers('cbc', 'Complete Blood Count (CBC)')).toBe(true);
  });
  it('case/punctuation differences cover: "Vitamin B12" vs "VITAMIN B-12"', () => {
    expect(bookedCovers('Vitamin B12', 'VITAMIN B-12')).toBe(true);
  });
  it('booked package constituent verbose form covers the short ask: "HbA1c" ⊆ "HbA1c (Glycosylated Hemoglobin)"', () => {
    expect(bookedCovers('HbA1c', 'HbA1c (Glycosylated Hemoglobin)')).toBe(true);
  });
});

describe('bookedCovers — variant veto on loose paths (adversarial-verify catch 2026-07-02)', () => {
  it('generic "Vitamin D" param does NOT cover a "Vitamin D3" ask (different metabolite)', () => {
    expect(bookedCovers('Vitamin D3', 'Vitamin D')).toBe(false);
  });
  it('digit discriminator holds through the substring path: B12 vs B2', () => {
    expect(bookedCovers('Vitamin B12', 'Vitamin B2')).toBe(false);
  });
  it('generic words never cover: "test" vs "Testosterone Total"', () => {
    expect(bookedCovers('test', 'Testosterone Total')).toBe(false);
  });
  it('generic words never cover: "profile" vs "Lipid Profile"', () => {
    expect(bookedCovers('profile', 'Lipid Profile')).toBe(false);
  });
  it('package param "Vitamin D" still covers a "Vitamin D Total" ask (25-OH Total IS the generic)', () => {
    expect(bookedCovers('Vitamin D Total', 'Vitamin D')).toBe(true);
  });
});

describe('bookedCovers — word-order permutation (reconciliation dig 2026-07-03)', () => {
  // Catalog panel params and canonical test names use both orders: package
  // param "Total T3" vs standalone test "T3 - Total". Same token multiset =
  // same test; the false-flag showed as recurring TFT/T3/T4 recon misses.
  it('"Total T3" ≡ "T3 - Total"', () => {
    expect(bookedCovers('Total T3', 'T3 - Total')).toBe(true);
    expect(bookedCovers('T3 - Total', 'Total T3')).toBe(true);
  });
  it('"Total T4" ≡ "T4 - Total"', () => {
    expect(bookedCovers('Total T4', 'T4 - Total')).toBe(true);
  });
  // The veto guards must still fire BEFORE permutation — a permuted pair that
  // differs by a clinical discriminator is NOT the same test.
  it('permutation does NOT override the variant veto: "T3 - Free" ≠ "Free T4"', () => {
    expect(bookedCovers('T3 - Free', 'Free T4')).toBe(false); // different token multiset anyway
  });
  it('permutation does NOT collapse a digit discriminator: "B12 Vitamin" ≠ "B2 Vitamin"', () => {
    expect(bookedCovers('B12 Vitamin', 'B2 Vitamin')).toBe(false);
  });
  it('permutation does NOT cross specimens: "Sodium Urine" ≠ "Urine ... " guard already; "Serum Sodium" vs "Sodium Serum"', () => {
    expect(bookedCovers('Serum Sodium', 'Sodium Serum')).toBe(true); // same test, reordered
  });
  it('single-token names are NOT permutation-matched (length>=2 guard): "Sodium" vs "Potassium"', () => {
    expect(bookedCovers('Sodium', 'Potassium')).toBe(false);
  });
});

describe('bookedCovers — RATIO operand-order is NOT permutable (adversarial 2026-07-03)', () => {
  // A ratio's operand ORDER is the analyte: A/B and B/A are reciprocals,
  // clinically different results. The permutation rule must NOT collapse them.
  // No reversed pair is in today's catalog, but bookedCovers is a shared LIVE
  // booking-verification primitive — these pin the guard by construction.
  it('"BUN Creatinine Ratio" ≠ "Creatinine BUN Ratio"', () => {
    expect(bookedCovers('BUN Creatinine Ratio', 'Creatinine BUN Ratio')).toBe(false);
  });
  it('"Albumin Globulin Ratio" ≠ "Globulin Albumin Ratio"', () => {
    expect(bookedCovers('Albumin Globulin Ratio', 'Globulin Albumin Ratio')).toBe(false);
  });
  it('"Cholesterol:HDL" ≠ "HDL:Cholesterol" (colon operator)', () => {
    expect(bookedCovers('Cholesterol:HDL', 'HDL:Cholesterol')).toBe(false);
  });
  it('"LDL/HDL" ≠ "HDL/LDL" (slash operator)', () => {
    expect(bookedCovers('LDL/HDL', 'HDL/LDL')).toBe(false);
  });
  // Non-ratio permutations still work (the guard is scoped to ratio-shaped names)
  it('non-ratio permutation still covers: "Total T3" ≡ "T3 - Total"', () => {
    expect(bookedCovers('Total T3', 'T3 - Total')).toBe(true);
  });
});

describe('bookedCovers — clinical-distinct guards inherited from semanticallyMatch', () => {
  it('booked IgG does NOT cover asked IgA (immunoglobulin family)', () => {
    expect(bookedCovers('Immunoglobulin IgA', 'Immunoglobulin IgG')).toBe(false);
  });
  it('booked Free T4 does NOT cover asked Free T3 (digit discriminator)', () => {
    expect(bookedCovers('Free T3', 'Free T4')).toBe(false);
  });
  it('empty / blank never covers', () => {
    expect(bookedCovers('', 'CBC')).toBe(false);
    expect(bookedCovers('CBC', '')).toBe(false);
  });
});
