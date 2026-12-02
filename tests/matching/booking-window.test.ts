import { describe, it, expect } from 'vitest';
import { isWithinBookingWindow } from '../../src/server/services/crm-client.js';

// 30-min booking window (Mohan, 2026-06-24). The booking is created DURING the
// live chat, so a fresh order's created_on ≈ now. A customer can paste an OLD
// request ID in chat; that order is hours/days old and must NOT lock the
// booking-check. This gate is the mechanism that drops it.

const NOW = new Date('2026-06-24T10:00:00.000Z').getTime();
const WINDOW = 30 * 60 * 1000;

// CRM emits IST wall-clock "DD-MM-YYYY HH:MM:SS AM/PM". Build one at an offset
// from NOW so the cases are anchor-relative, not hardcoded clock strings.
function crmDateAtOffset(offsetMs: number): string {
  const d = new Date(NOW + offsetMs);
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000); // shift to IST wall-clock
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = ist.getUTCFullYear();
  const HH = String(ist.getUTCHours()).padStart(2, '0');
  const MM = String(ist.getUTCMinutes()).padStart(2, '0');
  const SS = String(ist.getUTCSeconds()).padStart(2, '0');
  return `${dd}-${mm}-${yyyy} ${HH}:${MM}:${SS}`;
}

describe('isWithinBookingWindow — 30-min live-booking gate', () => {
  it('order created just now → in window', () => {
    expect(isWithinBookingWindow(crmDateAtOffset(0), WINDOW, NOW)).toBe(true);
  });

  it('order created 5 min ago → in window', () => {
    expect(isWithinBookingWindow(crmDateAtOffset(-5 * 60 * 1000), WINDOW, NOW)).toBe(true);
  });

  it('order created 29 min ago → in window (just inside)', () => {
    expect(isWithinBookingWindow(crmDateAtOffset(-29 * 60 * 1000), WINDOW, NOW)).toBe(true);
  });

  it('order created 31 min ago → OUT of window (old pasted ID drops)', () => {
    expect(isWithinBookingWindow(crmDateAtOffset(-31 * 60 * 1000), WINDOW, NOW)).toBe(false);
  });

  it('order created hours ago → OUT (the bug this fixes)', () => {
    expect(isWithinBookingWindow(crmDateAtOffset(-6 * 60 * 60 * 1000), WINDOW, NOW)).toBe(false);
  });

  it('order created days ago (old request customer mentioned) → OUT', () => {
    expect(isWithinBookingWindow(crmDateAtOffset(-3 * 24 * 60 * 60 * 1000), WINDOW, NOW)).toBe(false);
  });

  it('missing created_on → OUT (fail-closed, do not verify undated order)', () => {
    expect(isWithinBookingWindow(null, WINDOW, NOW)).toBe(false);
    expect(isWithinBookingWindow(undefined, WINDOW, NOW)).toBe(false);
    expect(isWithinBookingWindow('', WINDOW, NOW)).toBe(false);
  });

  it('unparseable created_on → OUT (fail-closed)', () => {
    expect(isWithinBookingWindow('not-a-date', WINDOW, NOW)).toBe(false);
  });

  it('clock-skew tolerance: order timestamp slightly in the future → in window', () => {
    expect(isWithinBookingWindow(crmDateAtOffset(2 * 60 * 1000), WINDOW, NOW)).toBe(true);
  });
});
