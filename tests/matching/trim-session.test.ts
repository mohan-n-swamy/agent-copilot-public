// =============================================================
// trimToCurrentSession — session-boundary regression suite
//
// Guards the "old chats leak as tests-needed" bug. The trimmer must cut the
// transcript at the last booking-confirm / resolve-reopen boundary so a
// reopened or multi-booking chat never feeds a previous request's tests into
// extraction. Never dumps full history.
// =============================================================

import { describe, it, expect } from 'vitest';
import { trimToCurrentSession } from '../../src/server/services/llm-extraction.js';

type Msg = { text: string; isAgent?: boolean; actorType?: string; timestamp?: string };

const cust = (text: string): Msg => ({ text, isAgent: false, actorType: 'user' });
const agent = (text: string): Msg => ({ text, isAgent: true, actorType: 'agent' });
const sys = (text: string): Msg => ({ text, actorType: 'system' });

describe('trimToCurrentSession — anti-leak', () => {
  it('cuts at agent booking confirmation — previous tests dropped', () => {
    const msgs = [
      cust('Need CBC and Vitamin D'),
      agent('Sure, booking CBC + Vit D'),
      agent('Your order has been placed, order ID 12345'),
      cust('Now I also want HbA1c'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('booking-confirm');
    expect(recent).toHaveLength(1);
    expect(recent[0].text).toContain('HbA1c');
    // CBC / Vit D must NOT survive the cut
    expect(recent.some(m => /CBC|Vitamin D/.test(m.text))).toBe(false);
  });

  it('cuts at resolve/reopen system event — reopened old chat does not leak', () => {
    const msgs = [
      cust('Thyroid panel please'),
      agent('Booked thyroid'),
      sys('Conversation was marked resolved'),
      sys('Conversation reopened'),
      cust('I need a Lipid Profile now'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('resolve-reopen');
    expect(recent.some(m => /Thyroid/.test(m.text))).toBe(false);
    expect(recent.some(m => /Lipid/.test(m.text))).toBe(true);
  });

  it('enquiry→close: resolve marker is LAST → enquired test SHOWS, single session (task #10)', () => {
    // LIVE REPRO (conv 1000000000000005 CUSTOMER_A): customer enquires, agent closes
    // an idle chat, "marked resolved" is the final message. The old unconditional
    // resolve-reopen cut returned slice(i+1)=[] → LLM got an empty window → 0 tests.
    // Now: recover the block between the prior boundary (none here → start) and
    // the resolve marker, so the enquired test is visible (DETECTED>0).
    const msgs = [
      cust('i am looking Full Body Checkup - Advanced in Bangalore'),
      agent('I can help you with the Full Body Checkup - Advanced. Would you like to proceed with the booking?'),
      cust('will update you shortly'),
      agent("Since you seem to be away, I'm closing this chat."),
      sys('Conversation was marked resolved by Agent Six'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('resolve-reopen');
    // the enquired test must survive so the agent sees what the customer wanted
    expect(recent.some(m => /Full Body Checkup/i.test(m.text))).toBe(true);
    expect(recent.length).toBeGreaterThan(0);
  });

  it('[ANTI-LEAK] resolve marker is LAST but a PRIOR booking exists → old booked tests CUT', () => {
    // workflow-caught 2026-06-17: the enquiry→close fix must NOT re-leak a prior
    // session's booked tests on a short chat. Here the customer booked Thyroid
    // (confirmed), THEN enquired Lipid, THEN the chat was resolved. The window
    // must contain the post-booking enquiry (Lipid) but NOT the pre-booking
    // Thyroid — the booking-confirm is the prior boundary.
    const msgs = [
      cust('Thyroid panel please'),
      agent('Your order has been placed, order ID 999'),
      cust('also Lipid Profile'),
      agent('Noted'),
      sys('Conversation was marked resolved'),
    ];
    const { recent } = trimToCurrentSession(msgs);
    expect(recent.some(m => /Lipid/i.test(m.text))).toBe(true);   // current enquiry shows
    expect(recent.some(m => /Thyroid/i.test(m.text))).toBe(false); // prior booked test CUT
  });

  it('[ANTI-LEAK] reopened old chat: prior booked tests do NOT leak via resolve fallback', () => {
    // Pure-prior-request chat that got resolved, then ONLY chatter — the prior
    // booked request must NOT survive into the window.
    const msgs = [
      cust('Need Lipid Profile'),
      agent('Your order has been placed, order ID 111'),
      sys('Conversation was marked resolved'),
      cust('ok'),
      cust('thanks'),
    ];
    const { recent } = trimToCurrentSession(msgs);
    // booking-confirm is the prior boundary → Lipid is pre-boundary → CUT
    expect(recent.some(m => /Lipid/i.test(m.text))).toBe(false);
  });

  it('resolve→verify: recovers the request that led to the resolve (book→close)', () => {
    const msgs = [
      cust('Need CBC and Vitamin D'),
      agent('Sure, booking CBC + Vit D'),
      sys('Conversation was marked resolved'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs, undefined, { purpose: 'verify' });
    expect(strategy).toBe('booking-confirm-verify');
    expect(recent.some(m => /CBC/.test(m.text))).toBe(true);
    expect(recent.some(m => /Vitamin D/.test(m.text))).toBe(true);
  });

  it('[ANTI-LEAK] verify resolve→close with NO prior boundary: single enquiry, no history leak', () => {
    // prevR=-1 path: only one session, slice from start — correct (nothing prior
    // to leak). Guards the prevR=-1 verify branch the workflow flagged.
    const msgs = [
      cust('i am looking Full Body Checkup - Advanced'),
      agent('Would you like to proceed?'),
      cust('will update you shortly'),
      sys('Conversation was marked resolved'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs, undefined, { purpose: 'verify' });
    expect(strategy).toBe('booking-confirm-verify');
    expect(recent.some(m => /Full Body Checkup/i.test(m.text))).toBe(true);
  });

  it('latest boundary wins when multiple exist (two same-day bookings)', () => {
    const msgs = [
      cust('Booking 1: CBC'),
      agent('CBC booked, order placed'),
      cust('Booking 2: FBS'),
      agent('FBS order has been placed'),
      cust('Add PPBS too'),
    ];
    const { recent } = trimToCurrentSession(msgs);
    // Only the ask after the LAST confirmation survives
    expect(recent.map(m => m.text)).toEqual(['Add PPBS too']);
  });

  it('no boundary → caps to last N, never full history', () => {
    const msgs = Array.from({ length: 60 }, (_, i) => cust(`msg ${i}`));
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('last-n-fallback');
    expect(recent.length).toBeLessThanOrEqual(25);
    expect(recent.length).toBeLessThan(msgs.length);
    expect(recent[recent.length - 1].text).toBe('msg 59');
  });

  it('customer "booked elsewhere" is NOT a boundary (agent-only confirm)', () => {
    const msgs = [
      cust('I already booked CBC elsewhere but still need Vitamin D'),
      cust('and B12'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('last-n-fallback');
    expect(recent).toHaveLength(2); // nothing cut — no agent/system boundary
  });

  it('status=reopened with no text marker → cuts to trailing customer block', () => {
    const msgs = [
      cust('Old: CBC'),
      agent('here is your CBC report'), // no booking-confirm phrase
      cust('Hi, I need a Lipid Profile'),
      cust('and Vitamin D'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs, 'reopened');
    expect(strategy).toBe('status-reopen');
    expect(recent.map(m => m.text)).toEqual(['Hi, I need a Lipid Profile', 'and Vitamin D']);
    expect(recent.some(m => /CBC/.test(m.text))).toBe(false);
  });

  it('status=resolved (closed, not reopened) → no status cut, falls to last-N', () => {
    const msgs = [cust('Old: CBC'), agent('report sent'), cust('thanks')];
    const { strategy } = trimToCurrentSession(msgs, 'resolved');
    expect(strategy).toBe('last-n-fallback');
  });

  it('text booking-confirm beats status hint (marker is more precise)', () => {
    const msgs = [
      cust('CBC'),
      agent('CBC order has been placed'),
      cust('now HbA1c'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs, 'reopened');
    expect(strategy).toBe('booking-confirm');
    expect(recent.map(m => m.text)).toEqual(['now HbA1c']);
  });

  it('undefined status hint degrades cleanly (DOM-scraped, no convo id)', () => {
    const msgs = Array.from({ length: 40 }, (_, i) => cust(`m${i}`));
    const { strategy, recent } = trimToCurrentSession(msgs, undefined);
    expect(strategy).toBe('last-n-fallback');
    expect(recent.length).toBeLessThanOrEqual(25);
  });

  it('empty list is safe', () => {
    expect(trimToCurrentSession([]).recent).toEqual([]);
  });

  it('LIVE REPRO (conv 100006 ApoB): booked chat ending in "9 is fine" still shows the test', () => {
    // The exact shape that produced "Trimmed via booking-confirm: 1/6, 19 chars,
    // LLM: too brief, No JSON → 0" in prod. cart must now keep ApoB visible.
    const msgs = [
      agent('Hi, Agent One here.'),
      cust("Let's only do Apolipoprotein B (Apo-B) - 650 - 6 hours"),
      cust('For both me and my wife'),
      agent('Patient Name: Alex Rivera, Age 30, Gender M'),
      agent('Your order has been placed, order ID BLR1000001'),
      cust('9 is fine'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('last-n-fallback');
    expect(recent.some(m => /Apolipoprotein/i.test(m.text))).toBe(true);
  });

  it('cart book→close: falls through to last-N so the booked ask still SHOWS (2a)', () => {
    // book→close with no new customer ask after the confirmation. cart mode must
    // NOT cut to the post-booking sliver (that strands the panel at 0 tests and
    // feeds the LLM a stray line → it gives up). Show the booked request so the
    // agent sees what was booked. Decision 2a (2026-06-16).
    const msgs = [cust('Need CBC'), agent('Done, order has been placed')];
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('last-n-fallback');
    expect(recent.some(m => /CBC/.test(m.text))).toBe(true); // booked ask visible
  });

  // ── Discriminator tests: chatter vs genuine new request ───────────────────
  describe('post-booking discriminator: chatter vs genuine new request', () => {
    it('1–3 word replies (chatter) → fall through to last-N', () => {
      // Ultra-short confirmations: "9", "ok", "yes", "thanks", "sounds good"
      // These are NOT new test requests — they're logistics confirmations.
      const testCases = [
        { reply: '9', desc: 'bare number (slot choice)' },
        { reply: 'ok', desc: 'single-word confirm' },
        { reply: 'yes', desc: 'single-word confirm' },
        { reply: 'thanks', desc: 'single-word gratitude' },
        { reply: 'sounds good', desc: 'two-word confirm' },
        { reply: 'that\'s fine', desc: 'three-word confirm' },
        { reply: 'is ok', desc: 'two-word confirm' },
      ];
      testCases.forEach(({ reply, desc }) => {
        const msgs = [
          cust('Need CBC'),
          agent('CBC booked, order ID 123'),
          cust(reply),
        ];
        const { recent, strategy } = trimToCurrentSession(msgs);
        expect(strategy).toBe('last-n-fallback', `Failed for: "${reply}" (${desc})`);
        // Booked test must still be visible
        expect(recent.some(m => /CBC/.test(m.text))).toBe(true, `CBC lost for: "${reply}"`);
      });
    });

    it('4+ words with test keyword → DOES cut (genuine new request)', () => {
      const msgs = [
        cust('Need CBC'),
        agent('CBC booked, order ID 123'),
        cust('Now I also want HbA1c'), // 5 words + "want" (action verb)
      ];
      const { recent, strategy } = trimToCurrentSession(msgs);
      expect(strategy).toBe('booking-confirm');
      expect(recent.map(m => m.text)).toEqual(['Now I also want HbA1c']);
      // CBC must NOT survive the cut
      expect(recent.some(m => /CBC/.test(m.text))).toBe(false);
    });

    it('4+ words with action verb "also" → DOES cut', () => {
      const msgs = [
        cust('Need CBC'),
        agent('CBC booked, order ID 123'),
        cust('Can I also add Lipid Profile'), // 6 words + "also" + "add"
      ];
      const { recent, strategy } = trimToCurrentSession(msgs);
      expect(strategy).toBe('booking-confirm');
      expect(recent.some(m => /Lipid/.test(m.text))).toBe(true);
    });

    it('4+ words with test keyword "need" → DOES cut', () => {
      const msgs = [
        cust('Need CBC'),
        agent('CBC booked, order ID 123'),
        cust('I need Thyroid Panel now'), // 5 words + "need" + "Thyroid"
      ];
      const { recent, strategy } = trimToCurrentSession(msgs);
      expect(strategy).toBe('booking-confirm');
      expect(recent.some(m => /Thyroid/.test(m.text))).toBe(true);
    });

    it('4+ words but NO test/action keyword → falls through (ambiguous/safe)', () => {
      const msgs = [
        cust('Need CBC'),
        agent('CBC booked, order ID 123'),
        cust('What time do I come for it'), // 6 words, logistics question, no test keyword
      ];
      const { recent, strategy } = trimToCurrentSession(msgs);
      expect(strategy).toBe('last-n-fallback');
      expect(recent.some(m => /CBC/.test(m.text))).toBe(true); // Safe: show booked test
    });

    it('address / contact confirmation (4+ words, no test keyword) → falls through', () => {
      const msgs = [
        cust('Need CBC'),
        agent('CBC booked, order ID 123'),
        cust('My address is 123 Main Street'), // 6 words, no test keyword
      ];
      const { recent, strategy } = trimToCurrentSession(msgs);
      expect(strategy).toBe('last-n-fallback');
      expect(recent.some(m => /CBC/.test(m.text))).toBe(true); // Safe: show booked test
    });
  });

  // ── purpose:'verify' — booking-check needs the just-booked tests back ──────
  describe('purpose:verify (post-booking verification)', () => {
    it('book→close: recovers the request that LED TO the booking', () => {
      const msgs = [cust('Need CBC and Vitamin D'), agent('Sure, booking CBC + Vit D'), agent('Your order been placed, order ID 12345')];
      const { recent, strategy } = trimToCurrentSession(msgs, undefined, { purpose: 'verify' });
      expect(strategy).toBe('booking-confirm-verify');
      // the booked ask is recovered (so booking-check can diff vs OMS order)
      expect(recent.some(m => /CBC/.test(m.text))).toBe(true);
      expect(recent.some(m => /Vitamin D/.test(m.text))).toBe(true);
    });

    it('multi-booking book→close: recovers ONLY the just-booked request, not the prior closed one', () => {
      const msgs = [
        cust('Booking 1: CBC'), agent('CBC order placed'),
        cust('Booking 2: FBS'), agent('FBS order placed'),
      ];
      const { recent, strategy } = trimToCurrentSession(msgs, undefined, { purpose: 'verify' });
      expect(strategy).toBe('booking-confirm-verify');
      // current request (FBS) recovered…
      expect(recent.some(m => /FBS/.test(m.text))).toBe(true);
      // …the EARLIER closed booking (CBC) must NOT leak (false-positive trap)
      expect(recent.some(m => /CBC/.test(m.text))).toBe(false);
    });

    it('verify with new ask after booking → behaves like cart (new ask is current request)', () => {
      const msgs = [cust('Need CBC'), agent('Done, order placed'), cust('Now I also want HbA1c')];
      const { recent, strategy } = trimToCurrentSession(msgs, undefined, { purpose: 'verify' });
      expect(strategy).toBe('booking-confirm');
      expect(recent.map(m => m.text)).toEqual(['Now I also want HbA1c']);
    });
  });

  // ── cart-mode book→close shows tests (2a); new-ask still cuts ─────────────
  it('cart: multi-booking closed → falls through to last-N, booked asks SHOW (2a)', () => {
    const msgs = [
      cust('Booking 1: CBC'), agent('CBC order placed'),
      cust('Booking 2: FBS'), agent('FBS order placed'),
    ];
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('last-n-fallback');
    // both booked asks visible (agent sees what was booked; re-optimize is OK per 2a)
    expect(recent.some(m => /CBC/.test(m.text))).toBe(true);
    expect(recent.some(m => /FBS/.test(m.text))).toBe(true);
  });

  it('cart: booking then genuine new ask → only the new ask', () => {
    const msgs = [cust('Booking 1: CBC'), agent('CBC order placed'), cust('Now I also need HbA1c')];
    const { recent, strategy } = trimToCurrentSession(msgs);
    expect(strategy).toBe('booking-confirm');
    expect(recent.map(m => m.text)).toEqual(['Now I also need HbA1c']);
  });

  // ── BUG HYPOTHESIS: second booking with NO chat confirmation ──────────────
  // Scenario: Agent books FBS on OMS form WITHOUT pasting confirmation in Freshchat.
  // When OMS-SEND fires verify-trim with state.messages (which includes CBC confirm
  // but not FBS confirm), the algorithm might:
  // 1. Find CBC confirm (latest agent marker text)
  // 2. Check if there's a customer msg AFTER CBC confirm → YES (Booking 2: FBS)
  // 3. Return slice(CBC+1) → includes FBS request
  // 4. LLM extraction sees [Booking 1: CBC (confirm), Booking 2: FBS (request)]
  // 5. Returns [CBC, FBS] even though only FBS was booked on OMS
  // Expected: verify-trim should return ONLY FBS (the unconfirmed request).
  it('[REGRESSION] verify: second booking with NO chat confirmation must not include prior confirm', () => {
    const msgs = [
      cust('Booking 1: CBC'),
      agent('CBC order placed, order ID ABC123'), // ← First booking CONFIRMED
      cust('Booking 2: FBS'),
      // NOTE: FBS is NEVER confirmed in chat — agent only filled OMS form, never typed confirmation
      // This simulates: agent on OMS tab, fills form, clicks "Send to Optimizer"
      // but the message "FBS order placed" never appeared in Freshchat
    ];
    const { recent, strategy } = trimToCurrentSession(msgs, undefined, { purpose: 'verify' });

    // With NO booking-confirm for FBS, the trim should fall back to last-n-fallback
    // OR it should handle the "customer msg after agent confirm" case.
    // Either way, it MUST NOT include both the CBC confirm AND the FBS request.
    const hasCBC = recent.some(m => /CBC|order placed/.test(m.text));
    const hasFBS = recent.some(m => /Booking 2: FBS|FBS/.test(m.text));

    // The bug would show: hasCBC=true AND hasFBS=true
    // Correct behavior: hasFBS=true AND hasCBC=false (only the unconfirmed request)
    if (hasCBC && hasFBS) {
      throw new Error(
        'BUG CONFIRMED: verify-trim returned both CBC confirm and FBS request. ' +
        'This causes false-positive booking-check mismatches when FBS was booked on OMS but only FBS is expected.'
      );
    }

    // Acceptable outcomes:
    // 1. hasFBS=true, hasCBC=false (trim found the boundary correctly)
    // 2. Both empty (last-n-fallback returned < 2 messages, e.g. strategy='last-n-fallback')
    expect(hasFBS || recent.length < 2).toBe(true);
  });
});
