import { describe, it, expect } from 'vitest';
import { deriveOutcomes } from '../../src/server/services/outcome-derivation.js';

const manual = (conversationId: string, outcome: 'booked' | 'not_booked', opts: { ts?: string; reason?: string; city?: string } = {}) => ({
  ts: opts.ts || '2026-07-10T10:00:00+05:30',
  conversationId,
  outcome,
  reason: opts.reason,
  city: opts.city,
});

const check = (conversationId: string | null, requestId = 'BLR123') => ({
  ts: '2026-07-10T11:00:00+05:30',
  conversationId,
  requestId,
});

const recon = (conversationId: string | null, status = 'matched', city: string | null = 'BLR') => ({
  ts: '2026-07-11T02:00:00+05:30',
  status,
  conversationId,
  city,
});

describe('deriveOutcomes', () => {
  it('booking-check row alone → booked (auto)', () => {
    const d = deriveOutcomes([], [check('c1')], []);
    expect(d.get('c1')).toMatchObject({ outcome: 'booked', source: 'booking_check' });
  });

  it('booking-check chatCity flows through as city (writer logs chatCity, not city)', () => {
    const d = deriveOutcomes([], [{ ...check('c1'), chatCity: 'NOA' }], []);
    expect(d.get('c1')!.city).toBe('NOA');
  });

  it('reconciliation matched row alone → booked (auto)', () => {
    const d = deriveOutcomes([], [], [recon('c1')]);
    expect(d.get('c1')).toMatchObject({ outcome: 'booked', source: 'reconciliation', city: 'BLR' });
  });

  it('reconciliation no_matching_order row → no outcome (untracked, never not_booked)', () => {
    const d = deriveOutcomes([], [], [recon('c1', 'no_matching_order')]);
    expect(d.has('c1')).toBe(false);
  });

  it('booking-check outranks reconciliation for same conversation', () => {
    const d = deriveOutcomes([], [check('c1')], [recon('c1')]);
    expect(d.get('c1')!.source).toBe('booking_check');
    expect(d.size).toBe(1); // one row per conversation — no double count
  });

  it('manual tag outranks both auto signals', () => {
    const d = deriveOutcomes(
      [manual('c1', 'not_booked', { reason: 'price', city: 'HYD' })],
      [check('c1')],
      [recon('c1')],
    );
    expect(d.get('c1')).toMatchObject({ outcome: 'not_booked', source: 'manual', reason: 'price', city: 'HYD' });
    expect(d.size).toBe(1);
  });

  it('latest manual row wins when a conversation is re-tagged', () => {
    const d = deriveOutcomes(
      [
        manual('c1', 'not_booked', { ts: '2026-07-10T10:00:00+05:30', reason: 'price' }),
        manual('c1', 'booked', { ts: '2026-07-10T12:00:00+05:30' }),
      ],
      [], [],
    );
    expect(d.get('c1')).toMatchObject({ outcome: 'booked', source: 'manual' });
  });

  it('rows with no conversationId are ignored — cannot attribute', () => {
    const d = deriveOutcomes([], [check(null)], [recon(null)]);
    expect(d.size).toBe(0);
  });

  it('independent conversations derive independently', () => {
    const d = deriveOutcomes(
      [manual('c1', 'booked')],
      [check('c2')],
      [recon('c3')],
    );
    expect(d.get('c1')!.source).toBe('manual');
    expect(d.get('c2')!.source).toBe('booking_check');
    expect(d.get('c3')!.source).toBe('reconciliation');
    expect(d.size).toBe(3);
  });
});
