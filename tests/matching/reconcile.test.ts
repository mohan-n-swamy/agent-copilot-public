// reconcile() — optimizer-vs-booked coverage (reconciliation dig 2026-07-03).
// Upgraded from raw lowercase string equality to panelAwareCovers + dedupe;
// these pin the two adversarial-verify findings (denominator dedupe, direction).
import { describe, it, expect } from 'vitest';
import { reconcile } from '../../src/server/analytics/reconciliation.js';

// LFT panel expansion, mirrors live catalog shape (subset).
const MAP = new Map<string, string[]>([
  ['liverfunctiontestlft', ['SGOT / AST', 'Alanine Amino Transferase (ALT/SGPT)', 'Bilirubin Total']],
]);

describe('reconcile — coverage semantics', () => {
  it('word-order + qualifier noise is NOT a miss (TSH vs TSH (Abbot), Total T3 vs T3 - Total)', () => {
    const r = reconcile(['Thyroid Stimulating Hormone (TSH)', 'Total T3'],
                        ['Thyroid Stimulating Hormone - TSH (Abbot)', 'T3 - Total']);
    expect(r.missing).toEqual([]);
    expect(r.matchRate).toBe(100);
  });
  it('bullet-prefixed CRM name is NOT a miss ("- Lipid Profile" vs "Lipid Profile")', () => {
    const r = reconcile(['Lipid Profile'], ['- Lipid Profile']);
    expect(r.missing).toEqual([]);
  });
  it('genuinely unbooked test IS a miss', () => {
    const r = reconcile(['Complete Blood Count (CBC)'], ['Homocysteine (HCY)']);
    expect(r.missing).toEqual(['Homocysteine (HCY)']);
    expect(r.matchRate).toBe(0);
  });
  it('booked LFT panel covered by recommended atoms (panel-aware, with map)', () => {
    const r = reconcile(['SGOT / AST', 'Alanine Amino Transferase (ALT/SGPT)', 'Bilirubin Total'],
                        ['Liver Function Test (LFT)'], MAP);
    expect(r.missing).toEqual([]);
  });
  it('booked ATOM covered by recommended PACKAGE (covering-side expansion, 2026-07-04)', () => {
    // panelAwareCovers hops only the required side; without covering-side
    // expansion a booked atom vs a recommended package always false-missed.
    const r = reconcile(['Liver Function Test (LFT)'], ['SGOT / AST'], MAP);
    expect(r.missing).toEqual([]); // LFT panel-hop still works (required side)
    const r2 = reconcile(['Liver Function Test (LFT)'], ['Bilirubin Total'], MAP);
    expect(r2.missing).toEqual([]); // recommended LFT covers booked atom via expansion
  });
  it('booked SUBSET covered by recommended SUPERSET (CBC booked, CBP recommended)', () => {
    const M2 = new Map<string, string[]>([
      ['completebloodcountcbc', ['Haemoglobin', 'Total Leucocyte Count', 'Platelet Count']],
      ['completehaemogramcbp', ['Haemoglobin', 'Total Leucocyte Count', 'Platelet Count', 'Peripheral Smear', 'ESR']],
    ]);
    // NOTE arg order: reconcile(optimizerTests, bookedTests) — first arg is
    // the RECOMMENDED list. booked CBP when CBC recommended:
    const r = reconcile(['Complete Blood Count (CBC)'], ['Complete Haemogram (CBP)'], M2);
    // CBP's smear+ESR aren't covered by recommended CBC → genuinely missing
    // (the ATTRIBUTION layer reclassifies it superset-upsell, not reconcile)
    expect(r.missing).toEqual(['Complete Haemogram (CBP)']);
    // reverse: booked CBC when CBP recommended — CBP covers CBC entirely
    const r2 = reconcile(['Complete Haemogram (CBP)'], ['Complete Blood Count (CBC)'], M2);
    expect(r2.missing).toEqual([]); // booked CBC IS covered by recommended CBP
    expect(r2.extra).toEqual(['Complete Haemogram (CBP)']); // recommended more than booked — true extra
  });
});

describe('reconcile — denominator dedupe (adversarial 2026-07-03)', () => {
  it('duplicate booked names count ONCE in matchRate denominator', () => {
    // 2 distinct booked tests, one listed twice; 1 missing → 1/2 = 50%, not 1/3.
    const r = reconcile(['Complete Blood Count (CBC)'],
                        ['Complete Blood Count (CBC)', 'Complete Blood Count (CBC)', 'Homocysteine (HCY)']);
    expect(r.matchRate).toBe(50);
    expect(r.missing).toEqual(['Homocysteine (HCY)']);
  });
  it('empty booked list → 100% (nothing to reconcile), no crash', () => {
    expect(reconcile(['CBC'], []).matchRate).toBe(100);
  });
});
