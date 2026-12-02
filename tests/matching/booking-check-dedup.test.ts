// dedupeBookingCheckLog — booking-check metrics count BOOKINGS, not poll rows
// (2026-07-03 fix). Prod 2026-07-01/02: 7319 log rows = ~100 bookings; the
// daily report published "3105 checks (482 mismatches)" where the true figure
// was 80 distinct mismatched bookings — one booking (BLR1000226) contributed
// 246 rows (164 found:false fan-out ghosts + 82 rechecks of the same verdict).
// Same lesson as dedupeOptimizeLog (manufacturing hardening Part 2): every
// metric reader goes through the ONE shared function; this test imports the
// real thing.
import { describe, it, expect } from 'vitest';
import { dedupeBookingCheckLog } from '../../src/server/utils/helpers.js';

interface Row {
  ts: string; requestId?: string | null; found?: boolean; outsideWindow?: boolean;
  bookedCount?: number; missingFromBooking?: string[]; demoMismatches?: string[];
}

describe('dedupeBookingCheckLog — rows → distinct bookings', () => {
  it('keeps ONE row per requestId — the latest (verdict = end state)', () => {
    const rows: Row[] = [
      { ts: '2026-07-01T10:55:00+05:30', requestId: 'BLR1', bookedCount: 100, missingFromBooking: ['LFT'] },
      { ts: '2026-07-01T11:27:00+05:30', requestId: 'BLR1', bookedCount: 100, missingFromBooking: [] }, // later, clean
      { ts: '2026-07-01T12:00:00+05:30', requestId: 'BLR2', bookedCount: 2, missingFromBooking: ['TSH'] },
    ];
    const d = dedupeBookingCheckLog(rows);
    expect(d.length).toBe(2);
    expect(d.find(r => r.requestId === 'BLR1')!.missingFromBooking).toEqual([]);
  });

  it('drops found:false probe ghosts (the 4056/7319 fan-out rows)', () => {
    const rows: Row[] = [
      { ts: '2026-07-01T10:53:16+05:30', requestId: 'BLR1', found: false },
      { ts: '2026-07-01T10:55:16+05:30', requestId: 'BLR1', bookedCount: 100, missingFromBooking: ['LFT'] },
    ];
    const d = dedupeBookingCheckLog(rows);
    expect(d.length).toBe(1);
    expect(d[0].found).toBeUndefined();
  });

  it('drops outsideWindow rows (stale-pasted-ID guard, 3263/7319)', () => {
    const rows: Row[] = [
      { ts: '2026-07-01T08:14:43+05:30', requestId: 'BLR_OLD', found: false, outsideWindow: true },
      { ts: '2026-07-01T09:00:00+05:30', requestId: 'BLR2', bookedCount: 1 },
    ];
    const d = dedupeBookingCheckLog(rows);
    expect(d.length).toBe(1);
    expect(d[0].requestId).toBe('BLR2');
  });

  it('one booking rechecked 246× counts ONCE (the BLR1000226 case)', () => {
    const rows: Row[] = [];
    for (let i = 0; i < 164; i++) rows.push({ ts: `2026-07-01T10:${String(53 + (i % 6)).padStart(2, '0')}:00+05:30`, requestId: 'BLR1000226', found: false });
    for (let i = 0; i < 82; i++) rows.push({ ts: `2026-07-01T11:${String(i % 60).padStart(2, '0')}:00+05:30`, requestId: 'BLR1000226', bookedCount: 100, missingFromBooking: ['LFT'] });
    const d = dedupeBookingCheckLog(rows);
    expect(d.length).toBe(1);
  });

  it('rows without requestId are dropped (no keyable booking)', () => {
    const rows: Row[] = [{ ts: '2026-07-01T10:00:00+05:30', bookedCount: 1 }];
    expect(dedupeBookingCheckLog(rows).length).toBe(0);
  });

  it('out-of-order timestamps still keep the latest', () => {
    const rows: Row[] = [
      { ts: '2026-07-01T12:00:00+05:30', requestId: 'R', bookedCount: 5, missingFromBooking: [] },
      { ts: '2026-07-01T10:00:00+05:30', requestId: 'R', bookedCount: 0, missingFromBooking: ['X'] },
    ];
    const d = dedupeBookingCheckLog(rows);
    expect(d[0].bookedCount).toBe(5);
  });
});
