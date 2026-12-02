/**
 * LLM-based test extraction from conversation text.
 *
 * Option B: Full catalog in prompt. Haiku selects from real catalog items.
 * Cost: ~$0.007/call with Haiku (cheaper than Sonnet without catalog).
 *
 * Resolver arbitration (2026-06-12): the LLM's catalog pick is NOT the final
 * word. For every test it also returns the customer's verbatim words
 * (raw_terms); when those words hit an exact curated alias in the
 * reference-resolver, the resolver's canonical overrides the LLM pick.
 * See arbitrateWithResolver below.
 */

import { resolveTerm } from '../matching/reference-resolver.js';

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';

/**
 * Resolver arbitration — born from the VDRL→TPAB incident (conv
 * 100000000000001, 2026-06-12): customer asked "VDRL", Haiku picked
 * "Anti Treponema Pallidum (TPAB) antibody" ₹2000; the curated alias layer
 * (CUSTOM_ALIASES + reference-table seeds) says VDRL → Rapid Syphilis
 * IgG/IgM ₹350, but extraction bypassed it by emitting catalog names
 * directly. Same incident also overrode the locked D3 product decision.
 *
 * Rule: when the customer's RAW words resolve to an exact alias hit
 * ('matched'), that canonical wins over the LLM's pick — curated business
 * mappings are deliberate and price-sensitive. 'param_match' (the
 * known-flaky bare-abbreviation fallback, see CLAUDE.md gotchas) and
 * 'unmatched' NEVER override. Length mismatch between arrays (Haiku schema
 * drift) arbitrates only the aligned prefix — graceful no-op beyond it.
 */
export function arbitrateWithResolver(
  testNames: string[],
  rawTerms: string[],
): { names: string[]; overrides: Array<{ raw: string; llm: string; resolver: string }> } {
  const names = testNames.slice();
  const overrides: Array<{ raw: string; llm: string; resolver: string }> = [];
  const n = Math.min(names.length, rawTerms.length);
  for (let i = 0; i < n; i++) {
    const rawT = String(rawTerms[i] ?? '').trim();
    if (!rawT) continue;
    // Customers (and Haiku's raw_terms) append filler: "vit d3 test",
    // "vdrl blood test". Aliases are seeded without it (live miss observed
    // 2026-06-12: 'vit d3 test' → unmatched while 'vit d3' is a curated
    // alias). Try verbatim first, then with filler words stripped.
    const stripped = rawT.replace(/\b(blood\s+)?(test|tests|checkup)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    const candidates = stripped && stripped !== rawT ? [rawT, stripped] : [rawT];
    try {
      for (const cand of candidates) {
        const r = resolveTerm(cand);
        if (r.status !== 'matched' || !r.canonical) continue;
        if (r.canonical.trim().toLowerCase() !== names[i].trim().toLowerCase()) {
          overrides.push({ raw: rawT, llm: names[i], resolver: r.canonical });
          names[i] = r.canonical;
        }
        break; // first alias hit decides — matched-same is a deliberate no-op
      }
    } catch {
      // Resolver not loaded (cold boot edge) — keep the LLM pick.
    }
  }
  return { names, overrides };
}

// Agent/system messages that mark the END of a prior request — the booking is
// done or the ticket was closed/reopened, so everything BEFORE is a previous
// session whose tests must NOT leak into the current extraction.
const BOOKING_CONFIRM_PATTERN =
  /\b(booked|order placed|order id|order has been placed|payment received|payment confirmed|appointment scheduled|slot (?:is )?(?:confirmed|booked)|booking confirmed|successfully booked)\b/i;
// Freshchat conversation lifecycle events (arrive as actorType 'system', or as
// agent text on reopen). A resolve/reopen is an unambiguous session boundary.
const RESOLVE_REOPEN_PATTERN =
  /\b(resolved by|conversation (?:was )?(?:marked )?resolved|conversation (?:was )?reopened|reopened by|marked as resolved|ticket (?:resolved|reopened))\b/i;

// No-boundary fallback: never dump full history. A fresh ask rarely spans more
// than this many turns; older messages are previous sessions.
const MAX_FALLBACK_MESSAGES = 25;

/**
 * Trim a message list to the CURRENT request, cutting at the last session
 * boundary so a reopened/old chat's tests can't leak into extraction.
 *
 * Algorithm (scans the WHOLE history, not a fixed time window):
 *   1. Walk backwards for the LAST boundary marker — an agent booking
 *      confirmation OR a resolve/reopen event in message text. Everything at
 *      or before it belongs to a previous request. Cut to messages strictly
 *      AFTER it.
 *   2. No text marker, but the conversation `status` hint says reopened/new
 *      (Freshchat tracks resolve/reopen on the CONVERSATION object's `status`
 *      field — new/assigned/resolved/reopened — NOT as a guaranteed system
 *      message; per developers.freshchat.com/api). A reopen means every prior
 *      turn is a closed ticket, so cut to the trailing customer block (the
 *      reopen ask).
 *   3. Otherwise cap to the last MAX_FALLBACK_MESSAGES. Never return full
 *      history (the old failure mode: a stale reopened chat dumped every prior
 *      test into the LLM).
 *
 * `statusHint` is the conversation-level status from getConversationStatus();
 * pass undefined when unavailable (DOM-scraped extraction with no convo id) —
 * the trim degrades to text+last-N, never blocks on it.
 *
 * The LLM segmentation prompt is the backstop for finer nuance within the
 * cut window (e.g. mid-confirmation chatter). Code makes the hard cut.
 *
 * Exposed for reuse by /api/process-conversation so serviceability detection
 * uses the same session window as LLM test extraction.
 */
// Same-day continuity window (CPL-03). When an agent re-engages a customer who
// chatted earlier the same day (a returning customer, a reconnected dropped
// chat), the boundary cut hides the earlier asks — the panel treats it as first
// contact. The window policy feeds the last WINDOW_MS of THIS conversation to
// extraction so the agent has continuity. Anti-bleed is preserved differently:
// tests confirmed-booked EARLIER in the window are returned in `bookedInWindow`
// so the cart can exclude them (no double-booking) while still showing them.
// 12h chosen per chunk:10146 ('48h too wide → bleed; tighten to 12h').
const SESSION_WINDOW_MS = 12 * 60 * 60 * 1000;

function toMs(ts: string | number | undefined): number | null {
  if (ts == null) return null;
  let n: number;
  if (typeof ts === 'number') {
    n = ts;
  } else if (/^\d+$/.test(ts.trim())) {
    // Digit-only string (epoch seconds or ms) — Date.parse would treat "1719..."
    // as a year and mis-parse. Number() keeps it as an epoch. (Codex #2)
    n = Number(ts.trim());
  } else {
    n = Date.parse(ts);
  }
  if (Number.isNaN(n)) return null;
  // Freshchat timestamps are seconds in some payloads, ms in others. Normalize:
  // anything below year-2001-in-ms (~1e12) is treated as seconds.
  return n < 1e12 ? n * 1000 : n;
}

export function trimToCurrentSession<
  T extends { text?: string; timestamp?: string | number; isAgent?: boolean; actorType?: string },
>(
  messages: T[],
  statusHint?: string,
  opts?: { purpose?: 'cart' | 'verify'; windowMs?: number },
): {
  recent: T[];
  strategy: 'booking-confirm' | 'booking-confirm-verify' | 'resolve-reopen' | 'status-reopen' | 'last-n-fallback' | 'same-day-window';
  /** Messages BEFORE an in-window booking confirmation — the asks already booked
   *  earlier in the window. Only populated by the same-day-window path. The cart
   *  consumer extracts these tests too and tags them alreadyBooked (CPL-03). */
  bookedInWindow?: T[];
  /** Messages AFTER the last in-window booking confirmation — the live ask. A
   *  test re-asked here must NOT be excluded from the cart even if it was booked
   *  earlier (Codex #1). When there's no in-window booking this is the full
   *  window. */
  liveInWindow?: T[];
} {
  if (!messages || messages.length === 0) {
    return { recent: [], strategy: 'last-n-fallback' };
  }

  // CPL-03 same-day window: feed the last `windowMs` of the conversation rather
  // than cutting at the last boundary. Used by the cart path when same-day
  // continuity is wanted. Falls back to the boundary algorithm if timestamps are
  // missing (can't window without them).
  if (opts?.windowMs && opts.windowMs > 0) {
    const last = messages[messages.length - 1];
    const lastMs = toMs(last.timestamp);
    if (lastMs != null) {
      const cutoff = lastMs - opts.windowMs;
      // Walk backward from the newest message, keeping the contiguous run whose
      // parseable timestamps are all inside the window. A null/unparseable
      // timestamp BREAKS the run (conservative — an undated old message must not
      // leak into the window, Codex #3). This drops ambiguous-dated messages at
      // the old edge; the live ask (newest, always dated by Freshchat) is kept.
      let startIdx = messages.length;
      for (let i = messages.length - 1; i >= 0; i--) {
        const ms = toMs(messages[i].timestamp);
        if (ms == null) break;        // ambiguous → stop, don't leak older context
        if (ms < cutoff) break;        // older than the window
        startIdx = i;                  // in-window, keep
      }
      // Edge: if the very newest message has no parseable timestamp, startIdx
      // stays at messages.length (empty). Guard: fall back to the boundary path
      // rather than return an empty window.
      if (startIdx >= messages.length) {
        // no datable in-window message → can't window; use boundary algorithm
        return trimToCurrentSession(messages, statusHint, { purpose: opts?.purpose });
      }
      const windowed = messages.slice(startIdx);
      // Split at the LAST in-window booking confirmation: everything up to and
      // including it is "already booked context"; everything AFTER is the live
      // ask. The route excludes from the cart only tests that are in the booked
      // slice AND NOT re-asked in the live slice (Codex #1 — a legitimate re-ask
      // after a prior booking must still reach the cart).
      let lastConfirmIdx = -1;
      for (let i = windowed.length - 1; i >= 0; i--) {
        const m = windowed[i];
        const isAgentMsg = m.isAgent === true || m.actorType === 'agent';
        if (isAgentMsg && BOOKING_CONFIRM_PATTERN.test(m.text || '')) { lastConfirmIdx = i; break; }
      }
      const bookedInWindow = lastConfirmIdx >= 0 ? windowed.slice(0, lastConfirmIdx + 1) : [];
      const liveInWindow = lastConfirmIdx >= 0 ? windowed.slice(lastConfirmIdx + 1) : windowed;
      return { recent: windowed, strategy: 'same-day-window', bookedInWindow, liveInWindow };
    }
    // No usable timestamps → fall through to the boundary algorithm below.
  }

  // Boundary policy differs by consumer:
  //   'cart'   (sidepanel, DEFAULT): the agent must SEE what the customer asked,
  //            even on a booked-and-closed chat. So a booking-confirm cut ONLY
  //            fires when a genuine NEW customer ask follows it (a fresh request
  //            replaces the booked one). If nothing new follows (book→close), do
  //            NOT cut to the post-booking sliver — that strands the panel at
  //            "0 tests" and feeds the LLM one stray line like "9 is fine" → it
  //            gives up. Fall through to last-N so the booked request (e.g. ApoB)
  //            still shows. Decision 2a (2026-06-16): show booked tests in the
  //            panel; re-optimizing them is acceptable.
  //   'verify' (post-booking check): recover the request that LED TO the booking
  //            (block between the previous boundary and this confirmation), to
  //            diff vs the OMS/CRM order — never [] and never prior closed bookings.
  const purpose = opts?.purpose ?? 'cart';

  const isCustomerMsg = (m: T) =>
    !(m.isAgent === true || m.actorType === 'agent' || m.actorType === 'system');

  // Discriminator: post-booking customer messages that are genuine NEW REQUESTS
  // vs trailing acknowledgement/logistics chatter. Fail-safe bias: when unsure,
  // show tests (fall through to last-N) rather than stranding the panel.
  const isGenuineNewRequest = (text: string): boolean => {
    const trimmed = (text || '').trim();
    const words = trimmed.split(/\s+/).filter(w => w.length > 0);

    // Check for EXPLICIT test keywords first (these override word-count rule).
    // Test keyword list covers test names and test-domain verbs.
    const hasExplicitTest = /\b(test|profile|check|screening|panel|hba1c|cbc|vitamin|thyroid|lipid|kidney|liver|sugar|crp|fever|viral|dengue|malaria|std|hiv|covid|antibody|antigen|fbs|pbs|ppbs|glucose|hormone|cancer|marker|count|protein)\b/i.test(trimmed);
    if (hasExplicitTest) {
      // If a test name appears, it's almost always a genuine new request,
      // regardless of word count. "HbA1c", "CBC plus vitamin D" are both clear.
      return true;
    }

    // Check for action verbs that signal "in addition to / new request".
    // Specific test-request verbs: "also", "add", "include", "want", "need", "book".
    // Exclude too-generic verbs like "do", "can", "could" (appear in logistics chatter).
    const hasActionVerb = /\b(also|add|more|additional|another|again|plus|include|want|need|book|provide)\b/i.test(trimmed);

    // Gate 1: ultra-short with no test/action signals = chatter
    if (words.length <= 2) {
      // 1–2 words is almost certainly chatter: "yes", "ok", "thanks", "9", "is ok"
      return false;
    }

    // Gate 2: 3+ words requires action verb to be a genuine new request.
    // "9 is fine" (3 words, no verb) → chatter (stay in last-N, show booked tests)
    // "Add PPBS too" (3 words, "Add" verb) → genuine request (cut)
    // "I also need HbA1c" (4 words, "also" verb) → genuine request (cut)
    // "What time do I come" (5 words, no request verb) → chatter (stay in last-N)
    return hasActionVerb;
  };

  // Walk backwards for the last boundary marker. Resolve/reopen and booking
  // confirmations both end a request; whichever is latest wins.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const text = m.text || '';
    const isSystem = m.actorType === 'system';
    const isAgentMsg = m.isAgent === true || m.actorType === 'agent';

    if ((isSystem || isAgentMsg) && RESOLVE_REOPEN_PATTERN.test(text)) {
      const after = messages.slice(i + 1);
      // A GENUINE new customer ask after the resolve/reopen is the current
      // request — cut to it (preserves anti-leak: a reopened OLD chat's prior
      // tests must not survive). Same discriminator as booking-confirm so
      // trailing chatter ("ok", "thanks") doesn't count as a new ask.
      const newAskAfter = after.some(m => isCustomerMsg(m) && isGenuineNewRequest(m.text || ''));
      if (newAskAfter) {
        return { recent: after, strategy: 'resolve-reopen' };
      }
      // enquiry/chat→close: the resolve marker is the LAST meaningful message
      // (customer enquired, agent closed an idle chat) so slice(i+1) is empty
      // or pure chatter. The OLD unconditional cut returned slice(i+1)=[] and
      // stranded the panel at 0 tests on exactly the closed chats an agent
      // reviews. But a NAIVE fall-through to last-N would re-leak a PRIOR
      // session's tests on a short chat (workflow-caught 2026-06-17: a resolved
      // request from before this enquiry could reappear). So instead recover the
      // block BETWEEN the previous boundary and THIS resolve marker — the
      // request that this resolve is closing. For a single-session enquiry
      // (CUSTOMER_A: no prior boundary) prevR=-1 → from start → the enquired test
      // shows (DETECTED>0). For a prior-booking-then-resolve chat, prevR points
      // at that booking → only the post-booking enquiry is in-window, the old
      // booked tests are CUT (anti-leak preserved). Same block for cart+verify:
      // cart shows it, verify diffs it vs the OMS/CRM order — never [], never an
      // earlier closed request.
      let prevR = -1;
      for (let j = i - 1; j >= 0; j--) {
        const pm = messages[j];
        const pIsAgent = pm.isAgent === true || pm.actorType === 'agent';
        const pIsSystem = pm.actorType === 'system';
        const pText = pm.text || '';
        if (((pIsSystem || pIsAgent) && RESOLVE_REOPEN_PATTERN.test(pText)) ||
            (pIsAgent && BOOKING_CONFIRM_PATTERN.test(pText))) {
          prevR = j;
          break;
        }
      }
      return {
        recent: messages.slice(prevR + 1, i + 1),
        strategy: purpose === 'cart' ? 'resolve-reopen' : 'booking-confirm-verify',
      };
    }
    // Only AGENT confirmations count — a customer typing "booked it elsewhere"
    // is not a system boundary.
    if (isAgentMsg && BOOKING_CONFIRM_PATTERN.test(text)) {
      const after = messages.slice(i + 1);
      // Check if any customer message after the booking is a GENUINE new request
      // (not just any customer message, which would catch "9 is fine" chatter).
      // Discriminator: word count + test/action keywords. Fail-safe: unidentified
      // messages fall through to last-N, showing the booked tests.
      const newAskAfter = after.some(m => isCustomerMsg(m) && isGenuineNewRequest(m.text || ''));
      // A genuine NEW customer ask after the booking → cut to it (both modes):
      // the new ask is the current request, the booked one is done.
      if (newAskAfter) {
        return { recent: after, strategy: 'booking-confirm' };
      }
      // book→close (no new customer ask after the confirmation):
      if (purpose === 'cart') {
        // Don't strand the panel — fall through to last-N (break the walk) so
        // the booked request still shows. (2a)
        break;
      }
      // verify: recover the request that LED TO this booking. Scan back to the
      // PREVIOUS boundary so only the just-booked request is in-window — never
      // an earlier closed booking (the multi-booking false-positive trap).
      let prev = -1;
      for (let j = i - 1; j >= 0; j--) {
        const pm = messages[j];
        const pIsAgent = pm.isAgent === true || pm.actorType === 'agent';
        const pIsSystem = pm.actorType === 'system';
        const pText = pm.text || '';
        if (((pIsSystem || pIsAgent) && RESOLVE_REOPEN_PATTERN.test(pText)) ||
            (pIsAgent && BOOKING_CONFIRM_PATTERN.test(pText))) {
          prev = j;
          break;
        }
      }
      return { recent: messages.slice(prev + 1, i + 1), strategy: 'booking-confirm-verify' };
    }
  }

  // No text marker — but the conversation status says reopened/new. The reopen
  // ask is the trailing run of customer messages; cut to it. (status is
  // conversation-level with no index, so the trailing customer block is the
  // best available cut point.)
  const status = (statusHint || '').toLowerCase();
  if (status === 'reopened' || status === 'new') {
    let cut = messages.length;
    for (let i = messages.length - 1; i >= 0; i--) {
      const isCustomer = !(messages[i].isAgent === true || messages[i].actorType === 'agent' || messages[i].actorType === 'system');
      if (isCustomer) cut = i;
      else break;
    }
    if (cut < messages.length) {
      return { recent: messages.slice(cut), strategy: 'status-reopen' };
    }
  }

  // No boundary — cap to the last N rather than dumping the whole transcript.
  const start = Math.max(0, messages.length - MAX_FALLBACK_MESSAGES);
  return { recent: messages.slice(start), strategy: 'last-n-fallback' };
}

// Build the extraction prompt as TWO cache blocks for two-breakpoint prompt caching:
//   block1 = stable preamble + core catalog (intersection across all cities)
//   block2 = per-city delta + post-catalog rules
// Both are sent with cache_control: ephemeral. Block 1 stays warm across every
// city; block 2 stays warm per city. Concatenated (block1 + block2) the result
// is identical to the legacy single-block prompt. See catalog-cache.ts →
// ensureCoreAndCityDeltas() for the catalog split.
// Exported for cache-prewarm.ts — the prewarm request must produce
// byte-identical blocks or it writes a useless parallel cache entry.
export function buildExtractionPromptBlocks(coreItems: string[], deltaItems: string[]): { block1: string; block2: string } {
  // Sorted copies — the Anthropic prompt cache keys on exact bytes; Set/
  // Promise.all iteration order upstream could silently reorder the lists
  // and force a full cache rewrite with identical content.
  const coreList = [...coreItems].sort().join('\n');
  const deltaList = [...deltaItems].sort().join('\n');

  const block1 = `You are the memory for an NorthstarOps sales agent. The agent handles multiple customer chats simultaneously. Your job: find what the customer wants RIGHT NOW.

<critical_rule>
FOCUS ON THE CUSTOMER'S MOST RECENT REQUEST ONLY.

Customers reuse the same chat for multiple bookings across hours or days.
Compare each message's timestamp against the CURRENT TIME provided in the user
message. Use this to identify the LATEST request — the one closest to now.

A PREVIOUS REQUEST (ignore completely — do NOT return these tests) is one where:
- The agent confirmed a booking ("booked", "order placed", "confirmed",
  "your order ID is", "payment received", "appointment scheduled")
- The conversation was marked resolved/closed and then reopened for a NEW ask
  ("marked resolved", "conversation reopened", "closing this chat") — anything
  the customer requested BEFORE that resolve belongs to the closed session
- The customer and agent moved on to appointment/collection logistics
- There is a significant time gap followed by a new greeting or new ask

A CURRENT REQUEST (extract these) is the conversation AFTER the last
booking confirmation or conversation restart. If the customer says "hi"
or starts a new topic after a gap, everything before that is old.

When in doubt, ask: "Is this test part of what the customer needs NOW,
or was it already handled?" If already handled → skip.
</critical_rule>

<media_context>
Messages may contain markers like [Customer shared an image] or
[Customer shared a voice note]. These are informational only — you cannot
see the image or hear the audio. Do NOT infer test names from these markers.
Only extract tests from actual text content in the conversation.
</media_context>

<catalog>
${coreList}`;

  const deltaPart = deltaList ? `\n${deltaList}` : '';
  const block2 = `${deltaPart}
</catalog>

<matching_strategy>
Match each test the customer discussed to one catalog item. Follow this priority:
1. EXACT MATCH: A catalog item name appears verbatim in the conversation → use it. Many tests have similar names — pick the one matching the exact words used.
2. ABBREVIATION: Map short forms to catalog items (e.g., "cbc" → "Complete Blood Count (CBC)", "vitamin d3" → look for the vitamin D test in catalog, "cue" or "complete urine examination" or "urine routine" → "Urine Complete Analysis", "widal" or "widal test" → "Widal Test (Tube Method)").
3. NO MATCH: Cannot map to any catalog item → put in declined_tests with a note.

<output_format_rules>
STRICT: Return the catalog name VERBATIM. Do NOT add prefixes, labels, or categories.
WRONG: "PACKAGE: Full Body Checkup - Comprehensive"
RIGHT: "Full Body Checkup - Comprehensive"

WRONG: "TEST: Complete Blood Count"
RIGHT: "Complete Blood Count (CBC)"

STRICT: Return ONE test per array entry. Do NOT combine multiple tests into one string.
WRONG: "Rapid Syphilis IgG IgM" (3 concepts in one entry)
RIGHT: Three separate entries — "Syphilis IgG (Rapid)", "Syphilis IgM (Rapid)" — each as its own array item, chosen from catalog.

WRONG: "CBC, LFT, KFT"
RIGHT: Three entries — "Complete Blood Count (CBC)", "Liver Function Test (LFT)", "Kidney Function Test (KFT)".

If the catalog does NOT contain a separate entry for a combined name, split it into the individual components that DO exist in the catalog.
</output_format_rules>

<example>
Conversation says: "Dengue Profile (Rapid) - ₹990"
CORRECT: "Dengue Profile (Rapid)" — exact catalog match
WRONG: "Dengue IgM Antibody ELISA" — different test, similar name
WRONG: "PACKAGE: Dengue Profile (Rapid)" — prefix leaked
</example>

<package_contents_rule>
When a message lists a test/package name followed by its CONTENTS (a bulleted
or line-separated breakdown like "Tests included: • Liver Function Test •
Colour • Appearance • pH • Specific gravity • Pus cells ..."), that breakdown
DESCRIBES the package — it is NOT a list of separate requests.
Extract ONLY the package/test name being offered or discussed. NEVER extract
the component lines (lab parameters like Colour, Appearance, Volume, pH,
Specific gravity, Protein, Ketone bodies, Urobilinogen, Pus cells, Epithelial
cells, casts, crystals — these are report parameters, not bookable tests).
Example: "Urine Complete Analysis - ₹180" followed by 20 parameter bullets →
extract "Urine Complete Analysis" only.
</package_contents_rule>

Return ONLY names from the catalog above. If a name does not appear in the catalog, it is wrong — recheck.
When in doubt, include the test — the optimizer handles deduplication downstream.
</matching_strategy>

<classification>
Classify each test based on what the CUSTOMER said:
- IF customer agreed ("yes", "ok", "book it", "proceed", "let's go with this") → confirmed
- IF customer asked about a test ("what is the price?", "do you have X?", "is X available?") but has not confirmed → enquiry
- IF test was mentioned but customer has not acknowledged it → suggested
- IF customer refused ("no", "not needed", "remove it") OR test not in catalog → declined_notes (free text with a short reason)
- DEFAULT: If unclear, use enquiry.

NEVER DROP A NAMED TEST. If the customer clearly named a test they wanted
("i am looking for X", "I need X", "want X") it MUST appear in some bucket —
even when they later went silent ("will update you shortly"), did not confirm,
or the chat was closed/resolved without a booking. An enquired-but-unconfirmed
test on a closed chat is "enquiry", NOT omitted. The agent reviewing a closed
chat needs to see what the customer asked for. The ONLY reason to omit a named
test is that it belongs to a PREVIOUS resolved session (see critical_rule) or
the customer explicitly refused it (→ declined_notes). Going quiet ≠ refusal.
</classification>

<patients>
When multiple patients are mentioned ("my father", "2nd patient", a new name+age), create separate entries for each.
Assign tests to the patient they were discussed under:
- Tests mentioned BEFORE a second patient is introduced belong to the FIRST patient.
- Tests mentioned AFTER "2nd patient" or a new name+age belong to that NEW patient.
- Do NOT duplicate tests across patients unless the conversation explicitly says both need the same test.
- If the agent later quotes a COMBINED price list for all patients, do NOT reassign those tests to every patient. Keep the original per-patient assignment from the conversation flow.
- Copy the customer's current collection address VERBATIM into address and its
  6-digit postal code into pincode. Never infer either. A corrected/later
  address replaces an earlier one. Leave blank when the customer gave none.
</patients>

<quantity>
The customer may ask for a HEADCOUNT of identical, unnamed bookings instead of
naming each person — e.g. "cost for 2 persons for essential package", "book
this for 3 of us", "same package for all 4 in my family". No 2nd/3rd name was
given, so this is still ONE patient entry, not multiple. Set that entry's
"quantity" to the stated headcount (integer, default 1 if not mentioned).
Do NOT set quantity > 1 just because a package covers multiple test types —
quantity is PEOPLE count, not test count. If distinct names/ages ARE given
for each person, use separate patient entries (quantity 1 each) instead —
quantity is only for the unnamed-headcount case.
</quantity>

If the conversation contains no tests at all, return empty arrays — do not infer.

Output JSON. Write each catalog test name ONCE in the top-level "tests" array;
patients reference tests by zero-based INDEX into that array. This keeps the
output short — do NOT repeat full test names inside patient entries.
Also output "raw_terms": for EVERY entry in "tests", the word(s) the CUSTOMER
actually typed that you mapped to that catalog item — verbatim from the
conversation, NOT the catalog name (e.g. customer typed "VDRL" and you chose
a syphilis test → that raw_terms entry is "VDRL"). Same length, same order
as "tests". If the conversation already used the exact catalog name, repeat it.
{
  "tests": ["<verbatim catalog name>", "<verbatim catalog name>"],
  "raw_terms": ["<customer's words for tests[0]>", "<customer's words for tests[1]>"],
  "patients": [{
    "name": "",
    "phone": "",
    "age": "",
    "gender": "",
    "address": "",
    "pincode": "",
    "confirmed": [0, 1],
    "suggested": [],
    "enquiry": [],
    "declined_notes": [],
    "quantity": 1
  }],
  "notes": ""
}
Example: both husband and wife want CBC and LFT →
"tests": ["Complete Blood Count (CBC)", "Liver Function Test (LFT)"],
patient 1 "confirmed": [0, 1], patient 2 "confirmed": [0, 1], both "quantity": 1.
Example: "cost for 2 persons for essential package", no names given →
ONE patient entry, "confirmed": [<essential package index>], "quantity": 2.`;

  return { block1, block2 };
}

interface ExtractionResult {
  patients: Array<{
    name: string;
    phone?: string;
    age?: string;
    gender?: string;
    address?: string;
    pincode?: string;
    confirmed_tests: string[];
    suggested_tests: string[];
    enquiry_tests: string[];
    declined_tests: string[];
    // Unnamed-headcount multiplier (Class 6, 2026-07-10 manufacture run).
    // Default 1. See <quantity> prompt block — set only when the customer
    // asks for N identical bookings without naming each person.
    quantity?: number;
  }>;
  notes?: string;
}

export async function extractTestsFromConversation(
  messages: Array<{ isAgent: boolean; text: string; hasImage?: boolean; hasAudio?: boolean; actorType?: string; timestamp?: string | number }>,
  catalog?: { core: string[]; delta: string[] },
  opts?: { conversationStatus?: string; purpose?: 'cart' | 'verify'; windowMs?: number },
): Promise<{ tests: string[]; structured: ExtractionResult | null; perPatient: Array<{ name: string; phone?: string; age?: string; gender?: string; tests: string[] }>; alreadyBookedTests?: string[]; error?: string }> {
  if (!ANTHROPIC_API_KEY) {
    console.warn('[llm-extraction] No ANTHROPIC_API_KEY, falling back to empty');
    // error field lets the UI distinguish "service unavailable, retry" from a
    // legitimate "no tests in this chat" — both used to return the same empty
    // shape, so a service outage looked like a clean empty extraction.
    return { tests: [], structured: null, perPatient: [], error: 'extraction_unavailable' };
  }

  // Session trim: cut at last booking-confirm / resolve-reopen boundary so a
  // reopened or old chat's tests don't leak into extraction (shared helper).
  // conversationStatus (if fetched) lets a Freshchat reopen be detected even
  // when no boundary text exists.
  const { recent: recentMessages, strategy: sessionStrategy, bookedInWindow, liveInWindow } = trimToCurrentSession(
    messages,
    opts?.conversationStatus,
    { purpose: opts?.purpose ?? 'cart', windowMs: opts?.windowMs },
  );

  // SELF-FEEDING-LOOP GUARD: drop agent-copilot's own summary messages from
  // the transcript before feeding it to the LLM. Those summaries expand
  // package contents (e.g. CBC → "MCV, MCH, MCHC, +19 more") for customer
  // transparency. If they re-enter the LLM input on a subsequent OPTIMIZE,
  // the LLM extracts each sub-param as a standalone test, none of them
  // resolve to canonicals, and the sidepanel lights up with red rows for
  // tests the customer never asked for. Match on the structural headers
  // generated in services/customer-message.ts so this stays robust if the
  // wording around them changes. Only stripped from AGENT messages —
  // never strip a customer message even if the customer copy-pastes a
  // summary back (we still want to honor what the customer asks for).
  const isCopilotSummary = (text: string): boolean => {
    if (!text) return false;
    return (
      /\bYour Tests\b\s*\|\s*\bBooked As\b\s*\|\s*\bPrice\b/i.test(text) ||
      /\bTest\/Package\b\s*\|\s*\bPrice\b\s*\|\s*\bIncludes\b/i.test(text) ||
      /📋\s*Booking Details:/i.test(text) ||
      /Here'?s your test summary:/i.test(text)
    );
  };

  // Format conversation for Claude — text only (media flagged as markers)
  const transcript = recentMessages
    .filter(m => (m.text && m.text.trim().length > 0) || m.hasImage || m.hasAudio)
    .filter(m => !(m.isAgent && isCopilotSummary(m.text || '')))
    .map((m: any) => {
      const role = m.actorType === 'system' ? 'SYSTEM' : m.isAgent ? 'AGENT' : 'CUSTOMER';
      const ts = m.timestamp ? new Date(m.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      let line = m.text || '';
      if (m.hasImage && !m.isAgent) line += (line ? ' ' : '') + '[Customer shared an image]';
      if (m.hasAudio && !m.isAgent) line += (line ? ' ' : '') + '[Customer shared a voice note]';
      return ts ? `[${ts}] ${role}: ${line}` : `${role}: ${line}`;
    })
    .join('\n');

  console.log(`[llm-extraction] Trimmed via ${sessionStrategy}: ${recentMessages.length}/${messages.length} messages`);

  if (transcript.length < 5) return { tests: [], structured: null, perPatient: [] };

  // Build TWO cache blocks: stable preamble+core (block 1) + per-city delta+rules (block 2).
  // Block 1 is shared across all cities; block 2 is shared across all calls within the same city.
  const hasCatalog = catalog && (catalog.core.length > 0 || catalog.delta.length > 0);
  const { block1, block2 } = hasCatalog
    ? buildExtractionPromptBlocks(catalog!.core, catalog!.delta)
    : buildExtractionPromptBlocks(['(catalog not available — return test names as written)'], []);

  const coreLen = catalog?.core.length || 0;
  const deltaLen = catalog?.delta.length || 0;
  console.log(`[llm-extraction] Transcript: ${transcript.length} chars, catalog: core=${coreLen} delta=${deltaLen}`);

  // Per-call dynamic header — kept OUT of the cached system blocks so the cache
  // key stays stable across calls. Catalog + rules are cached server-side
  // (5-min TTL); on a hit, that ~15-20k-token block costs ~10%.
  const nowIST = new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
  const userContent = `CURRENT TIME: ${nowIST} IST\n\n${transcript}`;

  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: {
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        // Haiku 4.5: closed-set extraction against in-prompt catalog — 3x
        // cheaper + faster than Sonnet, accuracy holds for selection tasks.
        // No `thinking` param — off by default, extraction needs none.
        model: 'claude-haiku-4-5',
        // 1536 (was 1024): raw_terms parallel array adds ~10-30 short strings
        // of output on large carts — headroom so the JSON never truncates.
        max_tokens: 1536,
        system: [
          // 1h cache TTL (write 2x vs 1.25x for 5m, reads 0.1x) — agent traffic
          // is sparse per city; 5m TTL meant most calls paid a fresh cache
          // write on the ~15-20k catalog block. Pairs with CATALOG_TTL=60min:
          // a catalog rebuild changes these bytes and invalidates the cache.
          { type: 'text', text: block1, cache_control: { type: 'ephemeral', ttl: '1h' } },
          { type: 'text', text: block2, cache_control: { type: 'ephemeral', ttl: '1h' } },
        ],
        messages: [{ role: 'user', content: userContent }],
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.error('[llm-extraction] API error:', resp.status, errText.substring(0, 300));
      return { tests: [], structured: null, perPatient: [], error: 'extraction_service_error' };
    }

    const data: any = await resp.json();
    const text = data.content?.[0]?.text || '';
    const u = data.usage || {};
    const inputT = u.input_tokens ?? 0;
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const cacheWrite = u.cache_creation_input_tokens ?? 0;
    const outputT = u.output_tokens ?? 0;
    const cacheHit = cacheRead > 0 ? `HIT(${cacheRead})` : cacheWrite > 0 ? `WRITE(${cacheWrite})` : 'MISS';
    console.log(`[llm-extraction] tokens: in=${inputT} out=${outputT} cache=${cacheHit}`);
    console.log('[llm-extraction] Raw LLM response:', text.substring(0, 500));

    // Parse JSON from response
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.warn('[llm-extraction] No JSON in response:', text.substring(0, 200));
      return { tests: [], structured: null, perPatient: [] };
    }

    const raw: any = JSON.parse(jsonMatch[0]);

    // Indexed output shape (slim-v2): top-level "tests" holds each catalog
    // name ONCE; patients reference zero-based indices. Halves output tokens
    // on multi-patient carts (names no longer repeated per patient).
    // resolveRefs tolerates both forms: a number is an index into testNames
    // (out-of-range → dropped), a string is used verbatim (legacy fallback —
    // Haiku occasionally ignores schema changes right after a prompt update).
    const testNames: string[] = Array.isArray(raw.tests)
      ? raw.tests.map((t: any) => String(t).trim()).filter((t: string) => t.length > 0)
      : [];

    // Resolver arbitration: customer's raw words beat the LLM's catalog pick
    // when they hit an exact curated alias. Mutate testNames in place BEFORE
    // resolveRefs so patient index references pick up the corrected names.
    // raw_terms missing/misaligned (schema drift) degrades to a no-op.
    const rawTerms: string[] = Array.isArray(raw.raw_terms)
      ? raw.raw_terms.map((t: any) => String(t ?? '').trim())
      : [];
    const arb = arbitrateWithResolver(testNames, rawTerms);
    for (const o of arb.overrides) {
      console.log(`[llm-extraction] resolver-override: customer said "${o.raw}", LLM picked "${o.llm}" → curated alias "${o.resolver}"`);
    }
    arb.names.forEach((n, i) => { testNames[i] = n; });

    const resolveRefs = (arr: any): string[] => {
      if (!Array.isArray(arr)) return [];
      const out: string[] = [];
      for (const e of arr) {
        if (typeof e === 'number') {
          if (Number.isInteger(e) && e >= 0 && e < testNames.length) {
            out.push(testNames[e]);
          } else {
            // An out-of-range index means the LLM referenced a test we can't
            // resolve — a SILENT medical-test drop. Never swallow it quietly:
            // log loud so schema drift / truncation is caught, not masked as a
            // clean extraction. (deferred finding #F)
            console.warn(`[llm-extraction] DROPPED out-of-range test index ${e} (testNames has ${testNames.length}) — possible LLM schema drift / output truncation`);
          }
        } else if (typeof e === 'string' && e.trim().length > 0) {
          out.push(e.trim());
        }
      }
      return out;
    };

    // Reconstruct the legacy ExtractionResult shape — downstream code
    // (per-patient optimization, sidepanel patients payload) is untouched.
    const parsed: ExtractionResult = {
      patients: (raw.patients || []).map((p: any) => ({
        name: p.name || '',
        phone: p.phone,
        age: p.age,
        gender: p.gender,
        address: p.address,
        pincode: p.pincode,
        confirmed_tests: resolveRefs(p.confirmed ?? p.confirmed_tests),
        suggested_tests: resolveRefs(p.suggested ?? p.suggested_tests),
        enquiry_tests: resolveRefs(p.enquiry ?? p.enquiry_tests),
        declined_tests: resolveRefs(p.declined_notes ?? p.declined_tests),
        // Ceiling at 10: adversarial-verify (2026-07-10) flagged the LLM
        // could misread a test-count ("42 tests included") or a stray
        // number as headcount with no bounds check. No real single-booking
        // party exceeds ~10; anything higher is almost certainly a
        // misclassification, so it's clamped back to the safe default.
        quantity: Number.isFinite(p.quantity) && p.quantity >= 1 && p.quantity <= 10 ? Math.floor(p.quantity) : 1,
      })),
      notes: raw.notes,
    };

    // Collect ALL tests mentioned in the conversation — agent decides confirmation manually
    const allTests: string[] = [];
    for (const patient of parsed.patients || []) {
      allTests.push(...(patient.confirmed_tests || []));
      allTests.push(...(patient.enquiry_tests || []));
      allTests.push(...(patient.suggested_tests || []));
    }

    // Trust the LLM output — no post-processing splitting
    // Catalog names can contain commas (e.g., "Vitamin D, Total") so never split on comma
    const unique = [...new Set(allTests.map(t => t.trim()).filter(t => t.length > 0))];
    console.log('[llm-extraction] Extracted:', unique.join(', '));

    // Build per-patient test lists (all categories — agent decides confirmation)
    const perPatient = (parsed.patients || []).map(p => {
      const ptTests = [...(p.confirmed_tests || []), ...(p.enquiry_tests || []), ...(p.suggested_tests || [])];
      return {
        name: p.name || '',
        phone: p.phone,
        age: p.age,
        gender: p.gender,
        address: p.address,
        pincode: p.pincode,
        confirmed_tests: (p.confirmed_tests || []).map(t => t.trim()).filter(t => t.length > 0),
        tests: [...new Set(ptTests.map(t => t.trim()).filter(t => t.length > 0))],
        // Same ceiling as the legacy path above — see comment there.
        quantity: (typeof p.quantity === 'number' && Number.isFinite(p.quantity) && p.quantity >= 1 && p.quantity <= 10)
          ? Math.floor(p.quantity) : 1,
      };
    }).filter(p => p.tests.length > 0);

    console.log('[llm-extraction] Patients:', perPatient.length, perPatient.map(p => `${p.name || 'unnamed'}(${p.tests.length})`).join(', '));

    // CPL-03: tests confirmed-booked EARLIER in the 12h window. Deterministic, no
    // extra network call (the user's slow-Windows / slow-internet segment can't
    // afford a 2nd LLM round-trip): a test counts as already-booked if its
    // extracted name appears verbatim (case-insensitive) in the booked-portion
    // transcript text. The cart consumer drops these from the total but still
    // shows them tagged. Conservative: if a name can't be matched to the booked
    // portion it stays in the live cart (fails toward charging, never toward a
    // silent drop of a wanted test).
    let alreadyBookedTests: string[] | undefined;
    if (bookedInWindow && bookedInWindow.length > 0) {
      const bookedText = bookedInWindow.map(m => (m.text || '')).join(' · ').toLowerCase();
      // A test re-asked in the LIVE slice (after the booking) is a genuine new
      // request — never exclude it, even if the same name was booked earlier
      // (Codex #1: customer re-asks 'Vitamin D' at noon after a 9am booking).
      const liveText = (liveInWindow || [])
        .filter(m => !(m.isAgent === true || m.actorType === 'agent')) // customer asks only
        .map(m => (m.text || '')).join(' · ').toLowerCase();
      alreadyBookedTests = unique.filter(t => {
        const n = t.trim().toLowerCase();
        return n.length > 1 && bookedText.includes(n) && !liveText.includes(n);
      });
      if (alreadyBookedTests.length) {
        console.log('[llm-extraction] CPL-03 already-booked in window (excluded from cart):', alreadyBookedTests.join(', '));
      }
    }

    return { tests: unique, structured: parsed, perPatient, alreadyBookedTests };
  } catch (err) {
    console.error('[llm-extraction] Failed:', err);
    return { tests: [], structured: null, perPatient: [], error: 'extraction_failed' };
  }
}
