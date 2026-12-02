// attributeMisses — cart-edit attribution buckets (spec cart-edit-attribution).
// The daily report's copilot-error headline must count ONLY defect candidates;
// human decisions (manual add, decline, superset upsell) attribute out.
import { describe, it, expect } from 'vitest';
import { attributeMisses, dedupeCartEdits } from '../../src/server/services/miss-attribution.js';

// CBP ⊇ CBC (live-probed 2026-07-04: 26 vs 24 params; trimmed here)
const MAP = new Map<string, string[]>([
  ['completebloodcountcbc', ['Haemoglobin', 'Total Leucocyte Count', 'Platelet Count']],
  ['completehaemogramcbp', ['Haemoglobin', 'Total Leucocyte Count', 'Platelet Count', 'Peripheral Smear', 'Erythrocyte Sedimentation Rate (ESR)']],
]);
const E = (action: 'add' | 'remove', test: string) => ({ action, test });

describe('attributeMisses — buckets', () => {
  it('manual-add + copilot HAD surfaced it → humanEdit (genuine human re-add)', () => {
    const r = attributeMisses(['Homocysteine (HCY)'], [], [E('add', 'Homocysteine (HCY)')], MAP,
      ['Homocysteine (HCY)']); // copilotSurfaced
    expect(r.humanEdit).toEqual(['Homocysteine (HCY)']);
    expect(r.defectCandidates).toEqual([]);
  });
  it('CRITICAL (adversarial 2026-07-04): manual-add of a test copilot NEVER surfaced → defect, NOT humanEdit', () => {
    // the agent patched an extraction miss — copilot should have caught it
    const r = attributeMisses(['Homocysteine (HCY)'], [], [E('add', 'Homocysteine (HCY)')], MAP,
      []); // copilot surfaced nothing
    expect(r.humanEdit).toEqual([]);
    expect(r.defectCandidates).toEqual(['Homocysteine (HCY)']);
  });
  it('manual-add matches name VARIANT via panelAwareCovers, not string equality', () => {
    const r = attributeMisses(['Thyroid Stimulating Hormone - TSH (Abbot)'], [], [E('add', 'TSH')], MAP,
      ['Thyroid Stimulating Hormone - TSH (Abbot)']);
    expect(r.humanEdit.length).toBe(1);
  });
  it('no signal → defectCandidate (the headline bucket)', () => {
    const r = attributeMisses(['Homocysteine (HCY)'], [], [], MAP);
    expect(r.defectCandidates).toEqual(['Homocysteine (HCY)']);
  });
  it('booked SUPERSET of a recommended test → supersetUpsell (CBP when CBC recommended)', () => {
    const r = attributeMisses(['Complete Haemogram (CBP)'], ['Complete Blood Count (CBC)'], [], MAP);
    expect(r.supersetUpsell).toEqual(['Complete Haemogram (CBP)']);
    expect(r.defectCandidates).toEqual([]);
  });
  it('DIRECTION GUARD: booked subset when superset recommended is NOT upsell — stays defect candidate', () => {
    // booked CBC, recommended CBP: customer got LESS. (Note: reconcile()'s
    // covering-side expansion prevents this pair from reaching missing[] at
    // all in production; this pins the attribution fn's own guard.)
    const r = attributeMisses(['Complete Blood Count (CBC)'], ['Complete Haemogram (CBP)'], [], MAP);
    expect(r.supersetUpsell).toEqual([]);
    expect(r.defectCandidates).toEqual(['Complete Blood Count (CBC)']);
  });
  it('manual-remove → agentDeclined for extras', () => {
    const r = attributeMisses([], ['Lipid Profile'], [E('remove', 'Lipid Profile')], MAP);
    expect(r.agentDeclined).toEqual(['Lipid Profile']);
    expect(r.unknownExtras).toEqual([]);
  });
  it('extra with no removal signal → unknownExtras (never guessed)', () => {
    const r = attributeMisses([], ['Lipid Profile'], [], MAP);
    expect(r.unknownExtras).toEqual(['Lipid Profile']);
  });
  it('human-edit wins over superset check (attribution order) when copilot surfaced it', () => {
    const r = attributeMisses(['Complete Haemogram (CBP)'], ['Complete Blood Count (CBC)'], [E('add', 'Complete Haemogram (CBP)')], MAP,
      ['Complete Haemogram (CBP)']);
    expect(r.humanEdit).toEqual(['Complete Haemogram (CBP)']);
    expect(r.supersetUpsell).toEqual([]);
  });
  it('bullet-prefixed CRM names clean before matching', () => {
    const r = attributeMisses(['- Homocysteine (HCY)'], [], [E('add', 'Homocysteine (HCY)')], MAP,
      ['Homocysteine (HCY)']);
    expect(r.humanEdit).toEqual(['Homocysteine (HCY)']);
  });
  it('empty expansion map disables superset detection — miss stays a defect candidate (fail-safe)', () => {
    const r = attributeMisses(['Complete Haemogram (CBP)'], ['Complete Blood Count (CBC)'], [], new Map());
    expect(r.supersetUpsell).toEqual([]);
    expect(r.defectCandidates).toEqual(['Complete Haemogram (CBP)']);
  });
  it('buckets partition: every input lands in exactly one bucket', () => {
    const r = attributeMisses(
      ['Complete Haemogram (CBP)', 'Homocysteine (HCY)', 'Sodium'],
      ['Complete Blood Count (CBC)', 'Lipid Profile'],
      [E('add', 'Sodium'), E('remove', 'Lipid Profile')], MAP,
      ['Sodium']); // copilot surfaced Sodium → the Sodium add is a genuine human edit
    const missBuckets = r.humanEdit.length + r.supersetUpsell.length + r.defectCandidates.length;
    const extraBuckets = r.agentDeclined.length + r.unknownExtras.length;
    expect(missBuckets).toBe(3);
    expect(extraBuckets).toBe(2);
    expect(r.humanEdit).toEqual(['Sodium']);          // surfaced + added
    expect(r.supersetUpsell).toEqual(['Complete Haemogram (CBP)']);
    expect(r.defectCandidates).toEqual(['Homocysteine (HCY)']); // neither added nor superset
  });
});

describe('dedupeCartEdits — MV3 re-fire noise', () => {
  it('SW-restart full-list re-fire collapses to one signal per (action, test)', () => {
    const events = [E('add', 'Sodium'), E('add', 'Sodium'), E('add', 'sodium'), E('remove', 'Sodium')];
    const d = dedupeCartEdits(events);
    expect(d.length).toBe(2); // one add, one remove
  });
  it('malformed events dropped', () => {
    const d = dedupeCartEdits([{ action: 'add', test: '' } as any, { action: 'nope', test: 'X' } as any]);
    expect(d.length).toBe(0);
  });
});
