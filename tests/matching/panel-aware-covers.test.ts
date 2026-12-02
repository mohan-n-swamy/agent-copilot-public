// panelAwareCovers — required-side panel expansion (2026-07-03 fix).
// Live defect: a booked "Full Body Checkup" expands to ~100 atomic params yet
// detected "LFT"/"KFT"/"TFT"/"CBC" were flagged missing (bookedCovers is
// name↔name; a panel ask never token-matches its constituent atoms). This
// generated the dominant false-mismatch class in the daily report — LFT 241×,
// KFT 240×, CBC 217× per day, one booking (BLR1000226) red-flagged every 25s
// poll for 32 min. Threshold is ALL-params (fail-safe): partial coverage
// keeps flagging, false-OK is the worst failure for an error-prevention tool.
import { describe, it, expect } from 'vitest';
import { panelAwareCovers } from '../../src/server/matching/scoring.js';

// Mirrors the live catalog shape probed 2026-07-03 (BLR: LFT 12 params
// all-covered by Full Body Complete; Dengue Rapid 0/4 covered). Trimmed here.
const EXPANSION = new Map<string, string[]>([
  // panel-type TEST: LFT → atoms (subset for test brevity)
  ['liverfunctiontestlft', ['SGOT / AST - Aspartate AminoTransferase', 'Alanine Amino Transferase (ALT/SGPT)', 'Bilirubin Total']],
  ['thyroidfunctiontesttft', ['Total T3', 'Total T4', 'TSH']],
  // panel with a NESTED panel param (live: Dengue Rapid w/ CBC carries a
  // "Complete Blood Count (CBC)" param which is itself a panel)
  ['dengueprofilerapidwithcbc', ['Dengue IgG Antibody Rapid', 'Dengue IgM Antibody Rapid', 'Dengue NS1 Antigen Rapid', 'Complete Blood Count (CBC)']],
  ['completebloodcountcbc', ['Haemoglobin', 'Total Leucocyte Count', 'Platelet Count']],
  // degenerate single-param entry — must NOT be treated as a panel
  ['singleparamtest', ['Some Atom']],
  // adversarial: self-referencing entry — recursion must terminate
  ['cyclicpanel', ['Cyclic Panel', 'Other Atom']],
]);

const FULL_BODY_ATOMS = [
  'SGOT / AST - Aspartate AminoTransferase', 'Alanine Amino Transferase (ALT/SGPT)', 'Bilirubin Total',
  'Total T3', 'Total T4', 'TSH',
  'Haemoglobin', 'Total Leucocyte Count', 'Platelet Count',
  'Creatinine', 'Blood Urea Nitrogen (BUN)',
];

describe('panelAwareCovers — panel ask vs booked atoms (the BLR1000226 class)', () => {
  it('detected LFT covered by booked package atoms (was the live false-miss)', () => {
    expect(panelAwareCovers('Liver Function Test (LFT)', FULL_BODY_ATOMS, EXPANSION)).toBe(true);
  });
  it('detected TFT covered by booked T3/T4/TSH atoms', () => {
    expect(panelAwareCovers('Thyroid Function Test (TFT)', FULL_BODY_ATOMS, EXPANSION)).toBe(true);
  });
  it('PARTIAL panel coverage still flags (fail-safe threshold = ALL params)', () => {
    const missingT4 = FULL_BODY_ATOMS.filter(a => a !== 'Total T4');
    expect(panelAwareCovers('Thyroid Function Test (TFT)', missingT4, EXPANSION)).toBe(false);
  });
  it('Dengue Rapid NOT covered by Full Body (dengue params absent) — real catch preserved', () => {
    expect(panelAwareCovers('Dengue Profile - Rapid with CBC', FULL_BODY_ATOMS, EXPANSION)).toBe(false);
  });
});

describe('panelAwareCovers — direct coverage unchanged (atom↔atom, bookedCovers path)', () => {
  it('exact atom match still covers', () => {
    expect(panelAwareCovers('TSH', FULL_BODY_ATOMS, EXPANSION)).toBe(true);
  });
  it('unknown test with no panel entry still flags', () => {
    expect(panelAwareCovers('Homocysteine (HCY)', FULL_BODY_ATOMS, EXPANSION)).toBe(false);
  });
});

describe('panelAwareCovers — hardening (adversarial cases)', () => {
  it('nested panel param resolves one hop down (Dengue covered when dengue atoms + CBC atoms booked)', () => {
    const dengueBooked = ['Dengue IgG Antibody Rapid', 'Dengue IgM Antibody Rapid', 'Dengue NS1 Antigen Rapid',
      'Haemoglobin', 'Total Leucocyte Count', 'Platelet Count'];
    expect(panelAwareCovers('Dengue Profile - Rapid with CBC', dengueBooked, EXPANSION)).toBe(true);
  });
  it('single-param map entry is NOT a panel (no trivial expansion match)', () => {
    expect(panelAwareCovers('Single Param Test', ['Unrelated Booked Thing'], EXPANSION)).toBe(false);
  });
  it('cyclic expansion terminates and does not false-OK', () => {
    expect(panelAwareCovers('Cyclic Panel', ['Nothing Relevant'], EXPANSION)).toBe(false);
  });
  it('empty booked list flags everything', () => {
    expect(panelAwareCovers('Liver Function Test (LFT)', [], EXPANSION)).toBe(false);
  });
  it('empty expansion map degrades to plain bookedCovers behavior', () => {
    expect(panelAwareCovers('TSH', ['TSH'], new Map())).toBe(true);
    expect(panelAwareCovers('Liver Function Test (LFT)', FULL_BODY_ATOMS, new Map())).toBe(false);
  });
});

describe('panelAwareCovers — cross-specimen (adversarial finding 2026-07-03)', () => {
  // Specimen-qualified panels (Urine/Stool Complete Analysis) carry GENERIC
  // param names (Colour, pH, Appearance) with no specimen word, so bookedCovers'
  // specimen guard can't see the specimen at param level. Safety today rests on
  // the ALL-params threshold + each panel's DISTINCTIVE params (Volume/Specific
  // gravity vs Consistency/Mucus). These pins are the drift canary: if catalog
  // params converge until one specimen's panel covers another, these fail.
  // Param sets = live BLR catalog snapshot 2026-07-03 (probed, not invented).
  const URINE_PARAMS = ['Colour', 'Appearance', 'Volume', 'pH', 'Specific gravity', 'Pus cells', 'Epithelial cells', 'Granular casts', 'Hyaline casts'];
  const STOOL_PARAMS = ['Consistency', 'Color', 'Mucus', 'Blood', 'pH'];
  const SPEC_MAP = new Map<string, string[]>([
    ['urinecompleteanalysis', URINE_PARAMS],
    ['stoolcompleteanalysis', STOOL_PARAMS],
  ]);
  it('booked STOOL params do NOT cover detected Urine Complete Analysis', () => {
    expect(panelAwareCovers('Urine Complete Analysis', STOOL_PARAMS, SPEC_MAP)).toBe(false);
  });
  it('booked URINE params do NOT cover detected Stool Complete Analysis', () => {
    expect(panelAwareCovers('Stool Complete Analysis', URINE_PARAMS, SPEC_MAP)).toBe(false);
  });
  it('booked full-body atoms (which INCLUDE the urine section) DO cover Urine Complete Analysis', () => {
    // intended: kills the "Urine 126×/day" false-flag for Full Body bookings
    const fbAtoms = [...URINE_PARAMS, 'TSH', 'Creatinine', 'Haemoglobin'];
    expect(panelAwareCovers('Urine Complete Analysis', fbAtoms, SPEC_MAP)).toBe(true);
  });
});
