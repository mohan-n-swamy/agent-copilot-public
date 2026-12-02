// =============================================================
// semanticallyMatch collision + coverage regression (audit 2026-06-16, #2/#3).
//
// Two opposing failure modes were confirmed live and fixed in the SHORT_ABBREVS
// branch of semanticallyMatch:
//   FALSE-POSITIVE (medical error): a short abbrev matched a DIFFERENT test
//     because the longer string only added a clinical-qualifier letter
//     (t4 -> ft4, where f = Free; Total T4 != Free T4) or a coincidental
//     substring (ca -> carbohydrateantigen199; Calcium != CA 19-9).
//   FALSE-NEGATIVE (coverage gap): a param was a whole-word prefix of a test
//     name but the contains length-gate rejected it (potassium ->
//     potassiumstandalone).
//
// Medical-safety principle: a false collision is worse than a coverage gap.
// These assertions lock both directions.
// =============================================================
import { describe, it, expect } from 'vitest';
import { semanticallyMatch } from '../../src/server/matching/scoring.js';

describe('semanticallyMatch — collisions must NOT match (medical safety)', () => {
  it('T4 (Total) does not match FT4 (Free) — different tests', () => {
    expect(semanticallyMatch('t4', 'ft4')).toBe(false);
    expect(semanticallyMatch('ft4', 't4')).toBe(false);
  });
  it('T3 does not match FT3', () => {
    expect(semanticallyMatch('t3', 'ft3')).toBe(false);
    expect(semanticallyMatch('ft3', 't3')).toBe(false);
  });
  it('Ca (Calcium element) does not match CA 19-9 (tumour marker)', () => {
    expect(semanticallyMatch('ca', 'carbohydrateantigen199')).toBe(false);
  });
});

describe('semanticallyMatch — genuine coverage must match', () => {
  it('param is a whole-word prefix of the test name', () => {
    expect(semanticallyMatch('potassium', 'potassiumstandalone')).toBe(true);
    expect(semanticallyMatch('sodium', 'sodiumserumquantitative')).toBe(true);
  });
  it('genuine short-abbrev cases still work', () => {
    expect(semanticallyMatch('rbc', 'rbccount')).toBe(true);
    expect(semanticallyMatch('t4', 'serumt4')).toBe(true);
    expect(semanticallyMatch('t4', 't4total')).toBe(true);
  });
});
