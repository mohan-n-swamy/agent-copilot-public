import { describe, it, expect } from 'vitest';
import { trimToCurrentSession } from '../../src/server/services/llm-extraction';

// CPL-03: the cart path feeds the last 12h of the conversation (not just the
// post-boundary slice) so a returning customer keeps continuity, while tests
// booked earlier in the window are split out so the cart can exclude them.
const HOUR = 60 * 60 * 1000;
const WINDOW = 12 * HOUR;

function msg(text: string, hoursAgo: number, isAgent = false) {
  // timestamps in ms; latest message anchors the window
  return { text, isAgent, timestamp: Date.parse('2026-06-23T18:00:00Z') - hoursAgo * HOUR };
}

describe('CPL-03 same-day 12h window', () => {
  it('feeds messages within the 12h window, drops older ones', () => {
    const messages = [
      msg('old ask CBC', 20),           // outside 12h
      msg('Book Vitamin D', 6),         // inside
      msg('also add TSH', 2),           // inside
    ];
    const { recent, strategy } = trimToCurrentSession(messages, undefined, { windowMs: WINDOW });
    expect(strategy).toBe('same-day-window');
    expect(recent.map(m => m.text)).toEqual(['Book Vitamin D', 'also add TSH']);
  });

  it('splits already-booked (before an in-window booking confirmation) from the live ask', () => {
    const messages = [
      msg('I want Vitamin D', 5),
      msg('Your order has been placed for Vitamin D', 4, true), // agent confirm (matches BOOKING_CONFIRM_PATTERN)
      msg('also add TSH now', 1),                               // new ask AFTER booking
    ];
    const { recent, bookedInWindow } = trimToCurrentSession(messages, undefined, { windowMs: WINDOW });
    // full window still fed for continuity
    expect(recent.length).toBe(3);
    // booked portion = up to and including the confirmation
    expect(bookedInWindow?.map(m => m.text)).toEqual([
      'I want Vitamin D',
      'Your order has been placed for Vitamin D',
    ]);
  });

  it('no in-window booking → bookedInWindow empty, whole window is live', () => {
    const messages = [msg('CBC', 3), msg('and LFT', 1)];
    const { recent, bookedInWindow } = trimToCurrentSession(messages, undefined, { windowMs: WINDOW });
    expect(recent.length).toBe(2);
    expect(bookedInWindow).toEqual([]);
  });

  it('without windowMs the boundary algorithm is unchanged (no regression)', () => {
    const messages = [msg('CBC', 3), msg('and LFT', 1)];
    const { strategy } = trimToCurrentSession(messages, undefined, { purpose: 'cart' });
    // boundary path returns one of the non-window strategies
    expect(strategy).not.toBe('same-day-window');
  });

  it('missing timestamps → falls back to boundary algorithm (cannot window)', () => {
    const messages = [
      { text: 'CBC', isAgent: false },
      { text: 'LFT', isAgent: false },
    ];
    const { strategy } = trimToCurrentSession(messages, undefined, { windowMs: WINDOW });
    expect(strategy).not.toBe('same-day-window');
  });

  // Codex-found regressions in the first cut, now guarded:

  it('liveInWindow holds the post-booking ask; a re-asked test is NOT already-booked (Codex #1)', () => {
    const messages = [
      msg('I want Vitamin D', 5),
      msg('Your order has been placed for Vitamin D', 4, true), // booking
      msg('please also redo Vitamin D today', 1),               // legit re-ask AFTER booking
    ];
    const { liveInWindow } = trimToCurrentSession(messages, undefined, { windowMs: WINDOW });
    expect(liveInWindow?.map(m => m.text)).toEqual(['please also redo Vitamin D today']);
    // the route excludes a booked test only if it's NOT in liveInWindow customer text;
    // here 'vitamin d' IS re-asked live → must remain bookable.
    const liveText = (liveInWindow || []).filter(m => !m.isAgent).map(m => m.text!.toLowerCase()).join(' ');
    expect(liveText.includes('vitamin d')).toBe(true);
  });

  it('numeric-string epoch-seconds timestamps window correctly (Codex #2)', () => {
    const base = Math.floor(Date.parse('2026-06-23T18:00:00Z') / 1000); // seconds
    const messages = [
      { text: 'old CBC', isAgent: false, timestamp: String(base - 20 * 3600) }, // 20h ago, outside
      { text: 'TSH now', isAgent: false, timestamp: String(base - 1 * 3600) },  // 1h ago, inside
    ];
    const { recent, strategy } = trimToCurrentSession(messages, undefined, { windowMs: WINDOW });
    expect(strategy).toBe('same-day-window');
    expect(recent.map(m => m.text)).toEqual(['TSH now']);
  });

  it('null-timestamp at the OLD end does NOT leak into the window (Codex #3)', () => {
    const messages = [
      { text: 'undated old ask', isAgent: false },                  // null ts, before window
      msg('current CBC', 2),                                        // in window
    ];
    const { recent } = trimToCurrentSession(messages, undefined, { windowMs: WINDOW });
    // the undated old message must be dropped (it precedes the in-window run)
    expect(recent.map(m => m.text)).toEqual(['current CBC']);
  });
});
