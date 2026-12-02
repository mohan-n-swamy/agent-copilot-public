// =============================================================
// Support AI Agent Copilot — Background Service Worker (v2)
//
// Architecture:
// 1. Content script watches URL for conversation switches
// 2. On switch: background fetches full conversation via Freshchat API
// 3. Server extracts tests + optimizes in one call
// 4. Results cached per conversation, only re-process on new messages
// 5. Side panel receives updates automatically
// =============================================================

const API_BASE = 'http://localhost:3002/api';
// const API_BASE = 'http://localhost:3002/api'; // dev

// -----------------------------------------------------------
// fetchWithTimeout — every API call in this file goes through this.
// The field fleet is slow Windows on low-bandwidth internet: a raw fetch()
// can hang for minutes, which leaves state.loading=true, makes every later
// pipeline run early-return, and pins the panel on PROCESSING with no error
// (CPL-03). AbortController caps the wait; retries absorb transient drops.
// Only pure read/compute calls pass retries>0 — /extract, /optimize-extracted,
// /booking-check, /conversation are idempotent server-side. /events is not
// retried (would double-count analytics).
// -----------------------------------------------------------
async function fetchWithTimeout(url, opts = {}, timeoutMs = 20000, retries = 0) {
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...opts, signal: ctrl.signal });
    } catch (err) {
      if (attempt >= retries) {
        if (err && err.name === 'AbortError') {
          throw new Error(`Network timeout (${Math.round(timeoutMs / 1000)}s) — slow connection?`);
        }
        throw err;
      }
      // brief linear backoff before the retry (1s, 2s, ...)
      await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
}

const CACHE_TTL = 24 * 60 * 60 * 1000; // 24h
const POLL_INTERVAL = 15000; // Check for new messages every 15s
const CITY_MAP = {
  bangalore: 'BLR', delhi: 'DEL', mumbai: 'MUM',
  hyderabad: 'HYD', chennai: 'CHE', kolkata: 'KOL',
  pune: 'PUN', ahmedabad: 'AHM',
};

// Per-conversation state
const cache = new Map();
let activeConversationId = null;
let pollTimer = null;
const FRESHCHAT_TAB_URLS = [
  '*://NorthstarOps.freshchat.com/*',
  '*://NorthstarOps.freshchat.com/*',
];
const ACTIVE_FRESHCHAT_TAB_KEY = 'activeFreshchatTab';
const PENDING_OMS_BOOKING_KEY = 'pendingOmsBooking';
let activeFreshchatTab = null;
let latestActivatedTabId = null;

// Booking-check active poll (Mohan, 2026-06-24). The booking is created DURING
// the live chat. We "keep looking until a request lands": while a chat is open
// and no in-window verdict is locked yet, re-run booking-check on a timer so the
// moment a request created in the last 30 min appears, it gets verified. The
// server gates each candidate to the 30-min window, so old request IDs a
// customer pasted in chat never lock the poll. Stops on verdict or after the
// window elapses (no point polling past 30 min).
//
// Manufacturing hardening (2026-07-01, Part 7b): setInterval died silently
// whenever Chrome evicted the MV3 service worker (idle ~30s+) — the poll
// would just stop with no user-visible signal, and the booking might never
// get verified even though a fresh request landed. chrome.alarms survives
// eviction (Chrome persists the alarm and re-wakes the service worker to
// fire it), at the cost of Chrome's enforced ~1-minute minimum period —
// slower cadence (60s vs 25s) but it can no longer silently die. 30-min
// window / 60s ≈ 30 checks, still plenty of chances to catch a fresh
// booking. requires "alarms" permission (manifest.json, bumped to 5.0.24).
//
// Alarm NAME encodes the conversationId + start timestamp so state is fully
// recoverable from the alarm itself after a service-worker restart — we
// don't rely on any in-memory variable surviving eviction, which was the
// exact class of bug this fix closes.
const BOOKING_POLL_ALARM_PREFIX = 'bookingPoll:';
const BOOKING_POLL_MAX_MS = 30 * 60 * 1000;

function bookingPollAlarmName(conversationId, startedAt) {
  return `${BOOKING_POLL_ALARM_PREFIX}${conversationId}:${startedAt}`;
}

function parseBookingPollAlarmName(name) {
  if (!name.startsWith(BOOKING_POLL_ALARM_PREFIX)) return null;
  const rest = name.slice(BOOKING_POLL_ALARM_PREFIX.length);
  const idx = rest.lastIndexOf(':');
  if (idx === -1) return null;
  const conversationId = rest.slice(0, idx);
  const startedAt = Number(rest.slice(idx + 1));
  if (!conversationId || Number.isNaN(startedAt)) return null;
  return { conversationId, startedAt };
}

async function stopBookingPoll(conversationId) {
  if (!conversationId) return;
  const alarms = await chrome.alarms.getAll();
  for (const alarm of alarms) {
    const parsed = parseBookingPollAlarmName(alarm.name);
    if (parsed && parsed.conversationId === conversationId) {
      chrome.alarms.clear(alarm.name);
    }
  }
}

async function startBookingPoll(conversationId) {
  if (!conversationId) return;
  // Restart cleanly when the active conversation changes, or if a poll for
  // this same conversation is somehow already running (don't double-fire).
  const existing = await chrome.alarms.getAll();
  for (const alarm of existing) {
    const parsed = parseBookingPollAlarmName(alarm.name);
    if (!parsed) continue;
    if (parsed.conversationId === conversationId) return; // already polling this one
    chrome.alarms.clear(alarm.name); // stale poll for a different conversation
  }
  chrome.alarms.create(bookingPollAlarmName(conversationId, Date.now()), {
    periodInMinutes: 1,
  });
}

// Single listener for every booking-poll alarm — chrome.alarms fires this
// even after a service-worker restart, which is the whole point.
chrome.alarms.onAlarm.addListener((alarm) => {
  const parsed = parseBookingPollAlarmName(alarm.name);
  if (!parsed) return; // not ours (or a different alarm feature)
  handleBookingPollTick(alarm.name, parsed).catch((e) => {
    console.warn('[copilot] booking-poll tick failed (alarm kept for retry):', e.message);
  });
});

// The alarm surviving service-worker eviction is the whole point — but cache
// and activeConversationId are in-memory and DON'T survive. The old handler
// read that wiped state and cleared the alarm, killing the poll exactly when
// the alarm had done its job of waking us (common on slow Windows: SW is
// evicted within ~30s idle). Recover live state from the Freshchat tab first;
// only a GENUINE mismatch (agent moved to another chat) or expiry clears.
async function handleBookingPollTick(alarmName, { conversationId, startedAt }) {
  if (Date.now() - startedAt > BOOKING_POLL_MAX_MS) {
    chrome.alarms.clear(alarmName);
    return;
  }
  if (!activeConversationId) {
    // SW was evicted — re-resolve + hydrate one live snapshot instead of
    // doing two full scroll-load GET_CONVERSATION calls on a slow machine.
    const live = await resolveActiveConversationFromFreshchat(conversationId);
    if (live) activeConversationId = live;
  }
  if (activeConversationId && conversationId !== activeConversationId) {
    chrome.alarms.clear(alarmName); // agent genuinely moved on
    return;
  }
  let state = cache.get(conversationId);
  if (!state || !Array.isArray(state.messages) || state.messages.length === 0) {
    // Rebuild post-eviction state from the live DOM: messages carry the
    // request IDs, contactPhone drives the CRM lookup. A persisted OMS booking
    // creates a cache entry during startup, so "cache exists" alone does not
    // mean the transcript/UUID survived eviction.
    const snap = await getLiveConversationSnapshot(conversationId);
    if (!snap || String(snap.conversationId) !== String(conversationId)) return; // tab not ready — retry next tick
    state = getState(conversationId);
    hydrateStateFromSnapshot(state, snap);
  }
  if (state.bookingCheck?.ok !== undefined ||
      (state.bookingCheck?.verificationUnavailable && state.bookingCheck?.retryable === false)) {
    chrome.alarms.clear(alarmName); // verdict reached — poll done
    return;
  }
  // force: drop the cached null verdict so a freshly-landed request is re-scanned.
  await runBookingCheck(conversationId, state, state.messages || [], { force: true });
}

function rememberFreshchatTab(tabId, conversationId, observedAt = Date.now()) {
  if (!Number.isInteger(tabId) || !conversationId) return;
  if (activeFreshchatTab?.rememberedAt > observedAt) return;
  activeFreshchatTab = {
    tabId,
    conversationId: String(conversationId),
    rememberedAt: observedAt,
  };
  if (!chrome.storage?.session) return;
  chrome.storage.session.set({ [ACTIVE_FRESHCHAT_TAB_KEY]: activeFreshchatTab }, () => {
    // Read lastError inside the callback to prevent an unchecked-error warning.
    void chrome.runtime.lastError;
  });
}

function getRememberedFreshchatTab() {
  if (activeFreshchatTab) return Promise.resolve(activeFreshchatTab);
  if (!chrome.storage?.session) return Promise.resolve(null);
  return new Promise((resolve) => {
    chrome.storage.session.get([ACTIVE_FRESHCHAT_TAB_KEY], (stored) => {
      if (chrome.runtime.lastError) { resolve(null); return; }
      const remembered = stored?.[ACTIVE_FRESHCHAT_TAB_KEY] || null;
      if (remembered?.tabId != null && remembered?.conversationId) {
        activeFreshchatTab = remembered;
      }
      resolve(activeFreshchatTab);
    });
  });
}

function persistOmsBooking(conversationId, omsBooking) {
  if (!chrome.storage?.session || !conversationId || !omsBooking?.requestId) return;
  chrome.storage.session.set({
    [PENDING_OMS_BOOKING_KEY]: { conversationId: String(conversationId), omsBooking },
  }, () => { void chrome.runtime.lastError; });
}

function clearPersistedOmsBooking(conversationId = null) {
  if (!chrome.storage?.session) return;
  chrome.storage.session.get([PENDING_OMS_BOOKING_KEY], (stored) => {
    if (chrome.runtime.lastError) return;
    const pending = stored?.[PENDING_OMS_BOOKING_KEY];
    if (conversationId && String(pending?.conversationId) !== String(conversationId)) return;
    chrome.storage.session.remove(PENDING_OMS_BOOKING_KEY, () => { void chrome.runtime.lastError; });
  });
}

function restorePersistedOmsBooking() {
  if (!chrome.storage?.session) return Promise.resolve(null);
  return new Promise((resolve) => {
    chrome.storage.session.get([PENDING_OMS_BOOKING_KEY], (stored) => {
      if (chrome.runtime.lastError) { resolve(null); return; }
      const pending = stored?.[PENDING_OMS_BOOKING_KEY] || null;
      if (pending?.conversationId && pending?.omsBooking?.requestId) {
        const conversationId = String(pending.conversationId);
        const state = getState(conversationId);
        if (!state.omsBooking) state.omsBooking = pending.omsBooking;
        // Side panel running beside OMS asks for the active state without a
        // conversation id. Restore that pointer too; restoring only the cache
        // left the persisted booking unreachable after worker eviction.
        if (!activeConversationId) activeConversationId = conversationId;
      }
      resolve(pending);
    });
  });
}

function queryFreshchatTabs() {
  return new Promise((resolve) => {
    chrome.tabs.query({ url: FRESHCHAT_TAB_URLS }, (tabs) => {
      if (chrome.runtime.lastError) { resolve([]); return; }
      resolve(Array.isArray(tabs) ? tabs : []);
    });
  });
}

function conversationIdFromTab(tab) {
  const match = String(tab?.url || '').match(/conversation\/(\d+)/);
  return match ? match[1] : null;
}

// Address the exact Freshchat tab that last announced a conversation. If the
// service worker lost that pointer and more than one Freshchat tab exists, fail
// closed: choosing tabs[0] can attach an OMS booking to the wrong patient.
async function getFreshchatTargetTab(expectedConversationId = null) {
  const [tabs, remembered] = await Promise.all([
    queryFreshchatTabs(),
    getRememberedFreshchatTab(),
  ]);
  if (!tabs.length) return null;

  const expected = expectedConversationId == null ? null : String(expectedConversationId);
  if (expected) {
    const exact = tabs.filter(tab => conversationIdFromTab(tab) === expected);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1 && remembered) {
      return exact.find(tab => tab.id === remembered.tabId) || null;
    }
    return null;
  }

  if (remembered) {
    const rememberedTab = tabs.find(tab => tab.id === remembered.tabId);
    if (rememberedTab &&
        conversationIdFromTab(rememberedTab) === String(remembered.conversationId)) {
      return rememberedTab;
    }
  }
  return tabs.length === 1 ? tabs[0] : null;
}

// Full conversation snapshot from the content script (messages + phone +
// uuid). 15s cap: GET_CONVERSATION runs the scroll-load extraction, which
// takes seconds on a long chat / slow machine — but must never hang the poll.
async function getLiveConversationSnapshot(expectedConversationId = null) {
  const tab = await getFreshchatTargetTab(expectedConversationId);
  if (!tab) return null;
  const requestedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      resolve(null);
    }, 15000);
    chrome.tabs.sendMessage(tab.id, { type: 'GET_CONVERSATION' }, (resp) => {
      const runtimeError = chrome.runtime.lastError;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (runtimeError || !resp?.conversationId) { resolve(null); return; }
      if (expectedConversationId != null &&
          String(resp.conversationId) !== String(expectedConversationId)) {
        resolve(null);
        return;
      }
      rememberFreshchatTab(tab.id, resp.conversationId, requestedAt);
      resolve(resp);
    });
  });
}

// Cached optimization results older than this are considered stale and are
// scrubbed from CONVERSATION_CHANGED broadcasts so the sidepanel doesn't
// flash yesterday's cart while fresh data loads. Short enough that normal
// same-session navigation still shows cached results instantly.
const STALE_RESULT_TTL_MS = 60 * 1000;

// Minimum gap between auto-runs per conversation. The server-side pipeline
// also has PROCESS_COOLDOWN_MS=30s; this is defense-in-depth for the
// extension-side trigger so noisy URL/DOM events can't spam LLM calls.
const AUTO_RUN_MIN_GAP_MS = 30 * 1000;

// Minimum customer-message count before auto-run is allowed. Empty or
// single-ping conversations aren't worth spending an LLM call on.
const AUTO_RUN_MIN_MESSAGES = 2;

// Returns a shallow copy of state with stale result fields cleared when
// the cached optimization is older than STALE_RESULT_TTL_MS. Lets us reuse
// the same broadcastToSidePanel wire format without mutating the real cache.
function stateForBroadcast(state) {
  if (!state) return state;
  const stale = !state.lastOptimized || (Date.now() - state.lastOptimized > STALE_RESULT_TTL_MS);
  if (!stale) return state;
  return {
    ...state,
    optimizeResult: null,
    perPatientResults: [],
    extracted: [],
    serviceability: [],
    media: [],
    demographics: null,
    demographicWarnings: [],
    orders: [],
    // A pending OMS request is authoritative live verification state and is
    // persisted specifically to survive MV3 eviction. Never stale-scrub it
    // together with an old optimizer cart.
    omsBooking: state.omsBooking,
  };
}

// Decide whether to auto-run the pipeline after a conversation switch or
// DOM update. Guards against: already-loading, recent run, cached run
// covering the same message count, and too-short conversations.
function shouldAutoRun(state) {
  if (!state) return false;
  if (state.loading) return false;
  if (!state.messages || state.messages.length < AUTO_RUN_MIN_MESSAGES) return false;
  const customerMsgs = state.messages.filter(m => !m.isAgent).length;
  if (customerMsgs < 1) return false;
  if (state.lastOptimized && Date.now() - state.lastOptimized < AUTO_RUN_MIN_GAP_MS) {
    // Already ran recently. Only re-run if materially more messages arrived.
    if (state.lastExtractedAt && state.messages.length <= state.lastExtractedAt) return false;
  }
  return true;
}

// -----------------------------------------------------------
// Agent identity — pulled from /api/auth/me on the copilot domain.
// The JWT cookie is set by the web app sign-in flow. This extension
// inherits it via host_permissions for app.example.org.
// -----------------------------------------------------------
let agentEmail = null;
let agentName = null;
// Tri-state so the sidepanel can tell "not signed in" (show banner) apart
// from "server unreachable" (don't false-alarm): 'authenticated' |
// 'unauthenticated' | 'unknown'. Task #10: without this, a signed-out agent
// saw infinite PROCESSING — /conversation 401'd, DOM fallback was empty, and
// no error ever surfaced.
let authStatus = 'unknown';

function broadcastAuthStatus() {
  broadcastToSidePanel({ type: 'AUTH_STATUS', payload: { authStatus, agentEmail, agentName } });
}

async function refreshAgentIdentity() {
  try {
    const resp = await fetchWithTimeout(`${API_BASE}/auth/me`, { credentials: 'include' }, 10000, 1);
    if (!resp.ok) {
      agentEmail = null;
      agentName = null;
      authStatus = (resp.status === 401 || resp.status === 403) ? 'unauthenticated' : 'unknown';
      broadcastAuthStatus();
      return;
    }
    const data = await resp.json();
    if (data?.authenticated && data.user?.email) {
      agentEmail = data.user.email;
      agentName = data.user.name || null;
      authStatus = 'authenticated';
      chrome.storage.local.set({ agentEmail, agentName });
    } else {
      agentEmail = null;
      agentName = null;
      authStatus = 'unauthenticated';
      chrome.storage.local.remove(['agentEmail', 'agentName']);
    }
    broadcastAuthStatus();
  } catch {
    // Offline / CORS — can't distinguish signed-out from server-down, so keep
    // the last known status instead of flashing the sign-in banner on a blip.
    broadcastAuthStatus();
  }
}

// Warm cache from storage (instant) then refresh from server (authoritative)
chrome.storage.local.get(['agentEmail', 'agentName'], (stored) => {
  if (stored?.agentEmail) {
    agentEmail = stored.agentEmail;
    agentName = stored.agentName || null;
  }
  refreshAgentIdentity();
});
// Re-check identity every 15 minutes in case the agent signs in/out on the web app
setInterval(refreshAgentIdentity, 15 * 60 * 1000);

// -----------------------------------------------------------
// State management
// -----------------------------------------------------------
// Map: numeric conversation ID → Freshchat API UUID
const uuidMap = {};
const CONVERSATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validConversationUuid(conversationId, candidate) {
  const value = String(candidate || '').trim();
  const numericId = String(conversationId || '').trim();
  if (!value || /^\d+$/.test(value) || (numericId && value === numericId)) return null;
  if (!CONVERSATION_UUID_RE.test(value)) return null;
  return value;
}

function storeConversationUuid(conversationId, candidate) {
  const uuid = validConversationUuid(conversationId, candidate);
  if (!uuid) return null;
  uuidMap[conversationId] = uuid;
  const state = getState(conversationId);
  state.conversationUuid = uuid;
  return uuid;
}

function conversationUuidFor(conversationId, state = null) {
  const fromMap = validConversationUuid(conversationId, uuidMap[conversationId]);
  if (fromMap) return fromMap;
  const fromState = validConversationUuid(conversationId, state?.conversationUuid);
  if (fromState) return fromState;
  delete uuidMap[conversationId];
  if (state) state.conversationUuid = null;
  return null;
}

function getState(conversationId) {
  if (!cache.has(conversationId)) {
    cache.set(conversationId, {
      conversationId,
      conversationUuid: validConversationUuid(conversationId, uuidMap[conversationId]),
      messages: [],         // Full messages from Freshchat API
      domContext: null,      // Customer name, properties, reply mode from DOM
      extracted: [],         // Test names extracted by server
      notepadTests: [],      // Test names the agent typed into the sidepanel notepad
                             // (CPL-02). Fed into booking-check verification so a
                             // test detection missed — but the agent noted + booked —
                             // is still diffed against the CRM order. Set via the
                             // NOTEPAD_TESTS_UPDATED message; survives pipeline re-runs
                             // (the LLM pass overwrites `extracted`, never this).
      bookingCheckSeq: 0,    // Monotonic call counter (manufacturing hardening
                             // 2026-07-01, Part 3). The active poll (~25s) and the
                             // notepad-edit handler can both call runBookingCheck()
                             // concurrently for the same conversation — with no
                             // ordering guarantee, an OLDER poll call finishing AFTER
                             // a newer notepad-triggered call could silently clobber
                             // the fresher verdict with a stale one missing the
                             // just-added test, and no later poll tick would ever
                             // self-correct it (dedup-by-requestId blocks re-verify
                             // once bookingCheck.ok is set). Each call captures the
                             // seq value at entry; only the call whose captured value
                             // still matches state.bookingCheckSeq at write-time may
                             // write the result — a newer call bumps the counter,
                             // so any older in-flight call's write is a silent no-op
                             // instead of a clobber.
      optimizeResult: null,  // Optimizer output
      serviceability: [],    // Pincode/coordinate serviceability results
      media: [],             // Voice transcriptions, image processing
      pipeline: null,        // Pipeline metadata (timing, counts)
      demographics: null,    // Detected gender/age
      demographicWarnings: [], // Test-demographics mismatches
      orders: [],             // CRM order history
      phone: null,            // Detected phone number
      lastExtractedAt: 0,     // Message count at last LLM extraction (for incremental)
      city: null,             // NO DEFAULT — must be set or auto-detected from messages
      messageCount: 0,
      lastFetched: 0,
      lastOptimized: 0,
      loading: false,
      error: null,
    });
  }
  // Update UUID if we got a new one
  const state = cache.get(conversationId);
  const mappedUuid = validConversationUuid(conversationId, uuidMap[conversationId]);
  if (mappedUuid && !validConversationUuid(conversationId, state.conversationUuid)) {
    state.conversationUuid = mappedUuid;
  }
  return state;
}

// Rehydrate the OMS request eagerly after an MV3 service-worker restart. The
// persisted booking-poll alarm then has both its conversation id and pending
// request, instead of rebuilding a chat state that forgot the actual order.
restorePersistedOmsBooking().catch(() => {});

function hydrateStateFromSnapshot(state, snap) {
  if (!state || !snap) return;
  // Empty/partial DOM snapshots are common while Freshchat is still rendering.
  // Never erase a known transcript with that transient state.
  if (Array.isArray(snap.messages) && snap.messages.length > 0) {
    state.messages = snap.messages;
    state.messageCount = snap.messages.length;
  }
  state.phone = snap.contactPhone || extractPhoneFromProperties(snap.customProperties) || state.phone;
  // Keep messages out of domContext. Chrome runtime messaging JSON-serializes
  // this state; retaining the full snapshot here sent the transcript twice.
  state.domContext = {
    customerName: snap.customerName,
    customProperties: snap.customProperties,
    replyMode: snap.replyMode,
    detectedCity: snap.detectedCity,
  };
  if (snap.detectedCity) state.city = snap.detectedCity;
  storeConversationUuid(state.conversationId, snap.conversationUuid);
}

function cleanupOldState() {
  const now = Date.now();
  for (const [id, state] of cache) {
    if (now - state.lastFetched > CACHE_TTL) cache.delete(id);
  }
}
setInterval(cleanupOldState, 60 * 60 * 1000);

// -----------------------------------------------------------
// Event tracking — agent workflow timeline
// -----------------------------------------------------------
function trackEvent(conversationId, event, metadata = {}) {
  const payload = {
    conversationId,
    event,
    metadata: {
      ...metadata,
      clientTs: new Date().toISOString(),
      // Client-side hint; server verifies via JWT cookie and overrides
      // this value if a session exists. Useful only for anonymous fallback
      // so reports can still bucket by best-effort identity.
      agentEmail: agentEmail || undefined,
    },
  };
  // Fire-and-forget — don't block workflow. credentials:'include' forwards
  // the JWT cookie so the server can stamp the verified agent email.
  fetchWithTimeout(`${API_BASE}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(payload),
  }, 10000, 0).catch(() => {});
}

// -----------------------------------------------------------
// API calls
// -----------------------------------------------------------
async function fetchMessages(conversationId) {
  // Freshchat API needs the UUID. We refuse to call it with a numeric id
  // because (a) the server would 4xx anyway and (b) the noisy 4xx makes it
  // harder to spot real failures in the logs. When no UUID is mapped, throw
  // a sentinel so processConversation falls cleanly through to DOM messages
  // — which are scoped to the active conversation pane.
  const state = getState(conversationId);
  const uuid = conversationUuidFor(conversationId, state);
  if (!uuid) {
    console.warn('[copilot] fetchMessages: no UUID mapped yet, skipping API', { conversationId });
    throw new Error('NO_UUID_MAPPED');
  }
  const resp = await fetchWithTimeout(`${API_BASE}/conversation/${uuid}`, { credentials: 'include' }, 20000, 1);
  if (!resp.ok) {
    console.warn('[copilot] fetchMessages failed', { conversationId, uuid, status: resp.status });
    throw new Error(`Fetch messages: ${resp.status}`);
  }
  return resp.json();
}

// Two-phase pipeline (slim-v2 streaming UI). Phase 1 returns extraction +
// demographics fast (~2s); phase 2 runs the optimizer (~1-1.5s more). The
// side panel renders detected tests as soon as phase 1 lands.
async function extractAPI(messages, cityCode, phone, conversationId, purpose) {
  const body = { messages, city: cityCode };
  if (phone) body.phone = phone;
  if (conversationId) body.conversationId = conversationId;
  // 'verify' recovers the just-booked request on a book→close chat (sidepanel
  // 'cart' extraction returns [] there by design). Used by booking-check only.
  if (purpose) body.purpose = purpose;
  const resp = await fetchWithTimeout(`${API_BASE}/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(body),
  }, 30000, 1);
  if (!resp.ok) throw new Error(`Extract: ${resp.status}`);
  return resp.json();
}

async function optimizeExtractedAPI(extractData, phone, conversationId) {
  const body = {
    extracted: extractData.extracted || [],
    perPatient: extractData.perPatient || [],
    demographics: extractData.demographics,
    city: extractData.city,
    messageCount: extractData.messageCount,
    extractStartedAt: extractData.extractStartedAt,
  };
  if (phone) body.phone = phone;
  if (conversationId) body.conversationId = conversationId;
  const resp = await fetchWithTimeout(`${API_BASE}/optimize-extracted`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(body),
  }, 30000, 1);
  if (!resp.ok) throw new Error(`Optimize: ${resp.status}`);
  return resp.json();
}

// -----------------------------------------------------------
// Core flow: fetch messages → extract → optimize → broadcast
// -----------------------------------------------------------
const PROCESS_COOLDOWN_MS = 30000; // Don't re-process within 30s unless forced

async function processConversation(conversationId, force = false) {
  const state = getState(conversationId);
  if (state.loading) return; // Already processing

  // Cooldown: skip non-forced calls if we processed recently
  if (!force && state.lastOptimized && (Date.now() - state.lastOptimized < PROCESS_COOLDOWN_MS)) {
    return;
  }

  try {
    state.loading = true;
    state.error = null;
    // On a forced ↻ RE-RUN, drop any cached booking-check verdict so it
    // re-fetches from the server. runBookingCheck() dedups on a stored result
    // for the same requestId (see its early-return), which otherwise pins a
    // STALE verdict in the panel even after the server logic was fixed — the
    // agent would keep seeing old false warnings until a full panel reload.
    if (force) state.bookingCheck = null;
    state.stepTimings = {};
    state.stepTimings.started = Date.now();
    trackEvent(conversationId, 'pipeline_started', { city: state.city, force });
    broadcastToSidePanel({ type: 'LOADING', payload: { conversationId, loading: true } });

    // 1. Fetch full messages from Freshchat API
    let messages = state.messages;
    let newMessages = false;

    // CPL-01 (slow-internet): skip the Freshchat fetch entirely on a rapid
    // re-visit (A→B→A) when we fetched this conversation <8s ago and the call
    // isn't forced. The fetch is a multi-page round-trip (50 msgs/page) — on a
    // high-RTT connection it dominates the revisit cost even though the pipeline
    // itself is already gated on messageCount change. Two safety nets keep this
    // from ever serving stale chat: (1) a DOM-observed new message resets
    // lastFetched=0 (so the next process fetches), (2) an 8s window is short
    // enough that genuine rapid toggling collapses but a human reading the chat
    // always re-fetches. Kept conservative after Codex flagged a 30s window as
    // too wide for a live-chat tool.
    const FETCH_FRESHNESS_MS = 8_000;
    const fetchIsFresh = !force
      && state.lastFetched
      && (Date.now() - state.lastFetched) < FETCH_FRESHNESS_MS
      && Array.isArray(state.messages) && state.messages.length > 0;

    try {
      if (fetchIsFresh) {
        messages = state.messages; // reuse cached; newMessages stays false → pipeline skipped
        // Field-measurable proof of the slow-internet win: count fetches saved.
        // Read in the service-worker console: `globalThis.__copilotPerf` (CPL-01).
        globalThis.__copilotPerf ??= { fetchesSaved: 0, fetchesMade: 0 };
        globalThis.__copilotPerf.fetchesSaved++;
      } else {
        globalThis.__copilotPerf ??= { fetchesSaved: 0, fetchesMade: 0 };
        globalThis.__copilotPerf.fetchesMade++;
      const data = await fetchMessages(conversationId);
      if (data.messages && data.messages.length > 0) {
        newMessages = data.messages.length !== state.messageCount;
        if (newMessages || force) {
          messages = data.messages;
          state.messages = messages;
          state.messageCount = messages.length;
          state.lastFetched = Date.now();
        } else {
          // count unchanged → stamp freshness so the next rapid revisit skips the fetch
          state.lastFetched = Date.now();
        }
      }
      } // end else (not fresh)
    } catch (apiErr) {
      console.warn('[copilot] Freshchat API fetch failed, using DOM messages:', apiErr.message);
      // Fallback: always try DOM messages when API fails
      const domMessages = await getDomMessages(conversationId);
      if (domMessages && domMessages.length > 0) {
        newMessages = domMessages.length !== state.messageCount;
        if (newMessages || force) {
          messages = domMessages;
          state.messages = messages;
          state.messageCount = messages.length;
          state.lastFetched = Date.now();
        }
      }
    }

    // Detect city from messages
    const detectedCity = detectCityFromMessages(messages);
    if (detectedCity) state.city = detectedCity;

    // Broadcast messages update
    broadcastToSidePanel({
      type: 'MESSAGES_UPDATED',
      payload: { conversationId, state },
    });

    // 2. Process: voice STT → serviceability → extract → optimize
    if ((newMessages || force) && messages.length > 0) {
      // FAIL LOUD: city is required, no default. If missing after detection attempt,
      // throw so the sidepanel can show "Select city to continue" prompt.
      if (!state.city) {
        throw new Error('city_required');
      }

      const cityCode = CITY_MAP[state.city.toLowerCase()] || state.city;
      // Extract phone from DOM custom properties if available
      const domPhone = extractPhoneFromProperties(state.domContext?.customProperties);

      // ── PHASE 1: extraction — render detected tests immediately ──
      const ext = await extractAPI(messages, cityCode, domPhone || state.phone, conversationId);
      state.extracted = ext.extracted || [];
      state.lastExtractedAt = messages.length;
      state.media = ext.media || [];
      state.demographics = ext.demographics || null;
      state.patients = ext.patients || [];
      state.serviceability = [];
      state.orders = [];
      state.phone = domPhone || state.phone;
      // Distinguish "extraction service is down, retry" from "genuinely no
      // tests in this chat" — backend ships extractionError (conversation.ts
      // extractPhase), but until now nothing on the frontend read it, so
      // both cases rendered as an identical empty state. sidepanel.js's
      // renderExtracted() already has a distinct error branch (yellow,
      // "processing failed") wired to state.error via applyState() — it
      // was just never populated from this response (manufacturing
      // hardening 2026-07-01, Part 1). A real extraction (even zero tests)
      // clears any stale error from a prior failed attempt.
      state.error = ext.extractionError
        ? 'Extraction service unavailable — retry in a moment'
        : null;
      broadcastToSidePanel({
        type: 'EXTRACTION_COMPLETE',
        payload: { conversationId, state },
      });

      // ── PHASE 2: optimizer ──
      const opt = await optimizeExtractedAPI(ext, domPhone || state.phone, conversationId);
      const result = {
        extracted: state.extracted,
        optimizeResult: opt.optimizeResult || null,
        perPatientResults: opt.perPatientResults || [],
        serviceability: [],
        media: state.media,
        demographicWarnings: opt.demographicWarnings || [],
      };
      state.optimizeResult = result.optimizeResult;
      state.perPatientResults = result.perPatientResults;
      state.demographicWarnings = result.demographicWarnings;
      state.lastOptimized = Date.now();

      state.stepTimings.pipelineComplete = Date.now();
      const pipelineMs = state.stepTimings.pipelineComplete - state.stepTimings.started;
      const itemCount = result.optimizeResult?.result?.items?.length || 0;
      const hasErrors = (result.optimizeResult?.unavailableTests?.length || 0) > 0;
      const unresolvedCount = (result.optimizeResult?.resolved || []).filter(r => !r.resolved).length;

      console.log('[copilot] Pipeline complete', conversationId,
        '| messages:', messages.length,
        '| extracted:', result.extracted.length,
        '| items:', itemCount,
        '| perPatient:', (result.perPatientResults || []).length,
        '| svc:', result.serviceability.length,
        '| media:', result.media.length,
        '| time:', pipelineMs + 'ms');

      trackEvent(conversationId, 'pipeline_complete', {
        messageCount: messages.length,
        extractedCount: result.extracted.length,
        itemCount,
        cartTotal: result.optimizeResult?.cartTotal || 0,
        savedAmount: result.optimizeResult?.savedAmount || 0,
        serviceabilityChecks: result.serviceability.length,
        mediaProcessed: result.media.length,
        pipelineMs,
        hasErrors,
        unresolvedCount,
        city: state.city,
      });

      broadcastToSidePanel({
        type: 'OPTIMIZE_COMPLETE',
        payload: { conversationId, state },
      });

      // Post-booking verification (slim-v2): when a request ID appears in
      // the chat (agents paste it after booking), fetch the ACTUAL order
      // from CRM and diff against what the chat asked for. Authoritative —
      // catches what DOM scraping can't (booking edited later, wrong patient).
      runBookingCheck(conversationId, state, messages).catch(() => {});
    }
  } catch (err) {
    console.error('[copilot] processConversation failed:', err);
    // Distinguish city_required from other errors so sidepanel can show a helpful prompt
    const isUserActionRequired = err.message === 'city_required';
    const errorMsg = isUserActionRequired
      ? 'Select a city to run the optimizer'
      : err.message;
    state.error = errorMsg;
    trackEvent(conversationId, 'error', { error: err.message, city: state.city, userActionRequired: isUserActionRequired });
    broadcastToSidePanel({
      type: 'ERROR',
      payload: { conversationId, error: errorMsg, userActionRequired: isUserActionRequired },
    });
  } finally {
    state.loading = false;
    broadcastToSidePanel({ type: 'LOADING', payload: { conversationId, loading: false } });
  }
}

// ── Post-booking verification ─────────────────────────────────────
// Scan agent messages for an OMS request ID (e.g. BLR1000671), then ask
// the server to pull the actual order from CRM and diff it against the
// chat-detected tests + demographics. Deduped per (conversation, requestId).
const REQUEST_ID_RE = /\b([A-Z]{3}\d{6,8})\b/g;

// Match OMS-scraped patient to extracted chat patients by phone or exact name match.
// Multi-patient booking: phone is first match (exact last-10), else exact normalized name match (I0).
// Single patient: trivial match. No match: null (fallback to union in server).
// Per fb precedent: CRM has no per-order phone, so OMS→chat is the critical link.
// I0: All name matching is exact normalized equality — no fuzzy/substring for medical records.
function matchOmsPatient(omsBooking, patients) {
  if (!omsBooking || !patients || patients.length === 0) return null;
  // Single patient = trivial match
  if (patients.length === 1) return patients[0];

  // Multi-patient: PHONE first (exact last-10 digits)
  const omsContact = String(omsBooking.contact || '').replace(/[^0-9]/g, '').slice(-10);
  if (omsContact && /^[6-9]\d{9}$/.test(omsContact)) {
    const byPhone = patients.find(p => {
      const pPhone = String(p.phone || '').replace(/[^0-9]/g, '').slice(-10);
      return pPhone === omsContact;
    });
    if (byPhone) return byPhone;
  }

  // Fallback: EXACT NAME (exact normalized equality, case-insensitive, strip non-alnum)
  // I0: No fuzzy/substring matching for medical names — exact match only.
  // No exact match => return null (caller falls back to single-patient state safely).
  const omsName = String(omsBooking.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (omsName) {
    const normalized = patients
      .map(p => ({
        patient: p,
        norm: String(p.name || '').toLowerCase().replace(/[^a-z0-9]/g, ''),
      }))
      .filter(x => x.norm && x.norm === omsName); // I0: exact equality only

    if (normalized.length === 1) return normalized[0].patient; // Exactly one match
    // I0: 0 matches = no match found, 2+ matches = ambiguous, both return null
    // to trigger server-side fallback (no guessing on medical names)
  }

  return null; // No match
}

async function runBookingCheck(conversationId, state, messages, opts = {}) {
  // Sequence guard (manufacturing hardening 2026-07-01, Part 3) — see the
  // bookingCheckSeq field comment in the state factory for the race this
  // closes. Capture-then-bump at entry so every concurrent caller (poll tick,
  // notepad handler, OMS-send trigger) gets a distinct, increasing token;
  // only the call whose token is still the latest at write-time may write.
  const mySeq = ++state.bookingCheckSeq;
  // force drops any cached verdict so a freshly-landed request is re-scanned
  // (used by the active booking-poll).
  if (opts.force) state.bookingCheck = null;
  // Candidate request IDs, newest first. The OMS page URL is authoritative
  // when the agent has the booking open; chat IDs only count from the last
  // 12h — long-lived chats are full of historical bot confirmations ("Your
  // order BLR1000293 is confirmed... March") and an unbounded scan rendered
  // CRM verdicts about months-old orders. Several IDs are kept because the
  // newest may still be a stale (completed/cancelled) order the server tells
  // us to skip. Messages without timestamps (DOM fallback) are not filtered.
  const ID_WINDOW_MS = 12 * 60 * 60 * 1000;
  const idCutoff = Date.now() - ID_WINDOW_MS;
  const ids = [];
  if (state.omsBooking?.requestId) ids.push(state.omsBooking.requestId);
  for (let i = (messages || []).length - 1; i >= 0 && ids.length < 4; i--) {
    const msg = messages[i];
    const ts = msg?.timestamp ? new Date(msg.timestamp).getTime() : null;
    if (ts && ts < idCutoff) break; // chronological — everything earlier is older still
    const text = msg?.text || msg?.content || '';
    const m = String(text).match(REQUEST_ID_RE) || [];
    for (let j = m.length - 1; j >= 0; j--) {
      if (!ids.includes(m[j])) ids.push(m[j]);
    }
  }
  if (!ids.length) return;
  const authoritativeRequestId = state.omsBooking?.requestId || ids[0];
  if (state.bookingCheck?.requestId &&
      String(state.bookingCheck.requestId) !== String(authoritativeRequestId)) {
    state.bookingCheck = null; // stale verdict belongs to a previous OMS request
  }
  if (state.bookingCheck?.ok !== undefined &&
      String(state.bookingCheck.requestId) === String(authoritativeRequestId)) return;

  // book→close gap: the sidepanel ('cart') extraction returns [] on a chat that
  // was booked then closed (booking-confirm is the last meaningful message), so
  // state.extracted is empty here — booking-check would receive detectedTests:[]
  // and silently verify nothing on exactly the chats that most need it. Recover
  // the just-booked request with a 'verify'-purpose extraction. Only when empty:
  // a populated cart already holds the current request.
  let detectedTests = state.extracted || [];
  let perPatient = state.patients || [];
  if (!detectedTests.length && Array.isArray(messages) && messages.length) {
    try {
      const v = await extractAPI(messages, state.city, state.phone, conversationId, 'verify');
      if (v && Array.isArray(v.extracted) && v.extracted.length) {
        detectedTests = v.extracted;
        perPatient = v.patients || perPatient;
      }
    } catch (e) {
      // best-effort; fall through with empty — but say so, silent was the bug class
      console.warn('[copilot] verify-extract failed (booking-check will run with empty detected set):', e.message);
    }
  }

  // CPL-02: union the agent's notepad tests into the verification set. Detection
  // can miss a test the customer named on a call / in an image; the agent types it
  // into the notepad. Without this, booking-check is blind to it — it can't flag
  // the test as missing if the agent forgets to book it. Notepad is additive only
  // (never removes a detected test) and case-insensitively deduped against detected.
  if (Array.isArray(state.notepadTests) && state.notepadTests.length) {
    const seen = new Set(detectedTests.map(t => String(t).trim().toLowerCase()));
    for (const t of state.notepadTests) {
      const key = String(t).trim().toLowerCase();
      if (key && !seen.has(key)) { seen.add(key); detectedTests = [...detectedTests, t]; }
    }
  }

  const latestCustomerPincode = (messages || []).slice().reverse().find(message => {
    if (message?.isAgent || message?.actorType === 'agent') return false;
    return /\b\d{6}\b/.test(String(message?.text || message?.content || ''));
  });
  const expectedPincode = String(latestCustomerPincode?.text || latestCustomerPincode?.content || '')
    .match(/\b\d{6}\b/)?.[0] || '';

  const recommendationGroups = (() => {
    const patientResults = Array.isArray(state.perPatientResults) ? state.perPatientResults : [];
    const groups = patientResults.map(entry => ({
      patientName: entry?.patient?.name || null,
      items: (entry?.result?.result?.items || []).map(item => ({
        name: item.name,
        matchType: item.matchType,
      })),
    })).filter(group => group.items.length > 0);
    if (groups.length > 0) return groups;
    const items = (state.optimizeResult?.result?.items || []).map(item => ({
      name: item.name,
      matchType: item.matchType,
    }));
    return items.length > 0 ? [{ patientName: null, items }] : [];
  })();

  const conversationUuid = conversationUuidFor(conversationId, state);
  const hasPerPatientEvidence = Array.isArray(perPatient) && perPatient.some(patient =>
    (Array.isArray(patient?.confirmed_tests) && patient.confirmed_tests.length > 0) ||
    (Array.isArray(patient?.tests) && patient.tests.length > 0));
  if (!detectedTests.length && !hasPerPatientEvidence && !conversationUuid) {
    // Interceptor mapping can arrive after the DOM snapshot on slow Windows.
    // Keep this state retryable; UUID_MAPPED immediately reruns the check.
    if (state.bookingCheckSeq === mySeq) {
      const pendingUuid = {
        verificationUnavailable: true,
        error: 'Freshchat conversation reference still loading',
        reason: 'conversation_uuid_pending',
        retryable: true,
        requestId: ids[0],
        checkedAt: Date.now(),
      };
      state.bookingCheck = pendingUuid;
      broadcastToSidePanel({ type: 'BOOKING_CHECK', payload: { conversationId, bookingCheck: pendingUuid } });
    }
    return;
  }

  // Candidate phones, in trust order:
  //   1. the number ON the OMS booking form (it IS the booking's number —
  //      covers "book it on my husband's number" even when never typed in chat;
  //      the OMS api-key resolver path is dead upstream, this scrape is ours)
  //   2. the chat's contact-card number
  //   3. any phone the LLM extracted from the conversation text
  // The CRM lookup is keyed by (phone, requestId); we try each until one
  // finds the order. found:false responses are inconclusive, not mismatches.
  const candidates = [state.omsBooking?.contact, state.phone, ...(state.patients || []).map(p => p && p.phone)]
    .map(p => String(p || '').replace(/[^0-9]/g, '').slice(-10))
    .filter(p => /^[6-9]\d{9}$/.test(p));
  const phones = [...new Set(candidates)];
  if (!phones.length) return;

  // Collect every qualifying check, then pick the LATEST by createdOn. The
  // server gates each request to the 30-min booking window (an old request ID
  // a customer pasted in chat returns found:false here and drops out); when
  // more than one fresh request qualifies, the most recently created is the
  // booking the agent is making now.
  //
  // Manufacturing hardening (2026-07-01, Part 7a): the per-ID phone chain
  // (early-break once a phone matches, or once an ID is found stale) still
  // runs sequentially — those breaks are a real optimization, not just
  // style, so a phone match for ID#1 correctly skips the remaining phones
  // for ID#1. But different IDs are INDEPENDENT — nothing about checking
  // ID#2 depends on ID#1's outcome — so they now run in parallel instead of
  // one-after-another. Up to 4 IDs x 3 phones sequential (~12 x ~300ms =
  // ~3.6s) becomes up to 4 concurrent chains of up to 3 sequential phones
  // each (~3 x ~300ms = ~900ms worst case, ~300ms typical since most IDs
  // match on the first phone).
  let best = null;
  try {
    const checkOneId = async (requestId) => {
      let httpError = null;
      let inconclusive = false;
      for (const phone of phones) {
        // Build omsDemographics from OMS form scrape (I5: name from OMS + chat + CRM)
        const omsDemographics = state.omsBooking ? {
          name: state.omsBooking.name,
          age: state.omsBooking.age,
          gender: state.omsBooking.gender,
          phone: state.omsBooking.contact,
        } : undefined;

        // Multi-patient matching (I2, I3, I4, I5, I6): Match OMS→chat by phone/name,
        // extract that patient's demographics for server's per-patient verification.
        // Falls back to single-patient or union path if no match (I7 inconclusive).
        const matchedPatient = matchOmsPatient(state.omsBooking, state.patients || []);
        const singularDemographics = state.demographics ? {
          name: state.demographics.name || state.domContext?.customerName,
          age: state.demographics.age,
          gender: state.demographics.gender,
          phone: state.phone,
        } : undefined;
        const chatDemographics = matchedPatient ? {
          name: matchedPatient.name,
          age: matchedPatient.age,
          gender: matchedPatient.gender,
          phone: matchedPatient.phone,
        } : singularDemographics;
        const addressPatient = matchedPatient || (Array.isArray(state.patients) && state.patients.length === 1
          ? state.patients[0]
          : null);

        const resp = await fetchWithTimeout(`${API_BASE}/booking-check`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            requestId,
            phone,
            city: state.city,  // Track-3: pass chat city for comparison vs booked-city (requestId prefix)
            detectedTests, // verify-recovered on book→close (else state.extracted)
            perPatient,
            omsDemographics,
            chatDemographics, // NEW: per-patient chat extraction demographics
            demographics: state.demographics || undefined,
            conversationId,
            // Freshchat URL id is numeric and only useful for links/analytics.
            // Its REST API requires the UUID captured by interceptor/content.
            conversationUuid,
            recommendations: recommendationGroups,
            addressEvidence: {
              expectedAddress: addressPatient?.address || null,
              expectedPincode: addressPatient?.pincode || expectedPincode || null,
              bookedAddress: state.omsBooking?.address || null,
              bookedPincode: state.omsBooking?.pincode || null,
            },
          }),
        });
        if (!resp.ok) {
          httpError ||= new Error(`Booking verification service returned ${resp.status} for ${requestId}`);
          continue;
        }
        const check = await resp.json();
        if (check.found === false) {
          if (check.outsideWindow) {
            // This ID is proven old, not merely pending. Stop trying other
            // phones for it and allow the next candidate request ID.
            return { check: null, error: null, inconclusive: false };
          }
          inconclusive = true;
          continue; // no order under this number — try next phone
        }
        if (check.stale) {
          // completed/cancelled = a PAST order, not the booking being made —
          // skip the whole ID (same order regardless of phone), try the next.
          console.log('[copilot] booking-check', requestId, 'stale (' + check.status + ') — skipping old order');
          return { check: null, error: null, inconclusive: false };
        }
        console.log('[copilot] booking-check', requestId, 'phone:', phone, check.ok ? 'OK' : 'MISMATCH', 'createdOn:', check.createdOn);
        return { check, error: null, inconclusive: false }; // same order regardless of phone — got it, stop this ID's chain
      }
      return { check: null, error: httpError, inconclusive };
    };
    const results = await Promise.all(ids.map(checkOneId));
    // IDs are ordered newest-first, with the open OMS request authoritative.
    // Never let an older successful ID paint green when that first ID failed.
    if (results[0]?.error) throw results[0].error;
    if (results[0]?.inconclusive) {
      console.log('[copilot] newest/OMS request is not verifiable yet — older candidates suppressed');
      if (state.bookingCheckSeq === mySeq) {
        const pending = { found: false, requestId: ids[0], checkedAt: Date.now() };
        state.bookingCheck = pending;
        broadcastToSidePanel({ type: 'BOOKING_CHECK', payload: { conversationId, bookingCheck: pending } });
      }
      return;
    }
    // Keep the LATEST by createdOn across all candidate IDs rather than
    // returning on the first — unchanged semantics, now comparing results
    // gathered in parallel instead of accumulated sequentially.
    for (const result of results) {
      const check = result.check;
      if (!check) continue;
      const bestMs = best?.createdOn ? new Date(best.createdOn).getTime() : -Infinity;
      const checkMs = check.createdOn ? new Date(check.createdOn).getTime() : -Infinity;
      if (!best || checkMs > bestMs) best = check;
    }
    if (best) {
      // Sequence guard: a newer call (notepad edit, another poll tick) may
      // have started and already bumped bookingCheckSeq while THIS call's
      // network round-trips were in flight. If so, our result is computed
      // from a test set that's already stale — drop it silently rather than
      // clobbering whatever the newer call writes (or already wrote).
      if (state.bookingCheckSeq !== mySeq) {
        console.log('[copilot] booking-check superseded — a newer check started while this one was in flight, discarding stale result');
        return;
      }
      state.bookingCheck = best;
      broadcastToSidePanel({ type: 'BOOKING_CHECK', payload: { conversationId, bookingCheck: best } });
      return;
    }
    // With no usable result, any candidate HTTP failure keeps the whole check
    // inconclusive rather than collapsing it into neutral "not found yet".
    const anyHttpError = results.find(result => result.error)?.error;
    if (anyHttpError) throw anyHttpError;
    console.log('[copilot] booking-check inconclusive —', ids.length, 'id(s) x', phones.length, 'phone(s), no current in-window order found');
    // Fail loud, not silent (CPL-03): the agent must be able to tell "verified
    // OK" from "nothing verified yet". No `ok` field → the dedup guard and the
    // poll's stop-condition both ignore this marker, so retries continue.
    if (state.bookingCheckSeq === mySeq) {
      const pending = { found: false, requestId: ids[0], checkedAt: Date.now() };
      state.bookingCheck = pending;
      broadcastToSidePanel({ type: 'BOOKING_CHECK', payload: { conversationId, bookingCheck: pending } });
    }
  } catch (err) {
    console.warn('[copilot] booking-check failed:', err.message);
    // Network/timeout failure must surface as COULD NOT VERIFY in the panel —
    // console-only left agents assuming a booking was verified when the check
    // never completed (worst failure mode for an error-prevention tool).
    if (state.bookingCheckSeq === mySeq) {
      const failed = { error: err.message || 'network error', retryable: true, requestId: ids[0], checkedAt: Date.now() };
      state.bookingCheck = failed;
      broadcastToSidePanel({ type: 'BOOKING_CHECK', payload: { conversationId, bookingCheck: failed } });
    }
  }
}

// Fallback: get messages from content script DOM
async function getDomMessages(conversationId = activeConversationId) {
  const snap = await getLiveConversationSnapshot(conversationId);
  return Array.isArray(snap?.messages) && snap.messages.length > 0
    ? snap.messages
    : null;
}

// Extract phone number from Freshchat custom properties
function extractPhoneFromProperties(props) {
  if (!props || typeof props !== 'object') return null;
  const phoneRegex = /\b[6-9]\d{9}\b/;
  // Check common property names first
  for (const key of ['phone', 'mobile', 'phone_number', 'mobile_number', 'contact']) {
    const val = props[key];
    if (val) {
      const clean = String(val).replace(/[^0-9]/g, '').slice(-10);
      if (phoneRegex.test(clean)) return clean;
    }
  }
  // Scan all property values
  for (const val of Object.values(props)) {
    if (val) {
      const match = String(val).match(phoneRegex);
      if (match) return match[0];
    }
  }
  return null;
}

// Detect city from pincode or city name in messages.
// LAST-MENTION-WINS (2026-07-10, Class 3 manufacture fix, feedback batch
// 2026-07-09): previously first-match-wins over `messages` (oldest-first
// array) — a customer opening with "I'm in Delhi" then correcting with a
// Noida pincode later in the SAME chat stuck on Delhi forever, because the
// scan returned on the first hit. Real-world root cause of the
// Noida-defaulted-to-Delhi feedback row (verified via call-order trace:
// this function's result is the LAST write to state.city per update cycle —
// see background.js processConversation() — so it, not content.js's
// detectCity(), is the live path). Iterate newest-first so a later
// correction overrides an earlier mention.
// City set restricted to server ALL_CITY_CODES (catalog-cache.ts) — verified
// 2026-07-10 that only BLR/DEL/NOA/HYD/MUM have a built catalog server-side;
// CHE/KOL/PUN/AHM have NEITHER a catalog NOR a VALID_CITIES entry. Detecting
// them here would either 400 (requireCity) or worse, 500 downstream on a
// missing catalog — strictly worse than falling through to "no city
// detected" UX. Re-add here ONLY together with a server catalog-cache.ts
// ALL_CITY_CODES + conversation.ts VALID_CITIES expansion in the SAME PR.
function detectCityFromMessages(messages) {
  const PINCODE_MAP = {
    '560': 'BLR', '110': 'DEL', '120': 'DEL', '121': 'DEL',
    '122': 'DEL', '201': 'NOA', '202': 'NOA', '400': 'MUM',
    '401': 'MUM', '500': 'HYD', '501': 'HYD',
  };
  const CITY_NAMES = {
    'bangalore': 'BLR', 'bengaluru': 'BLR', 'blr': 'BLR',
    'delhi': 'DEL', 'new delhi': 'DEL', 'gurgaon': 'DEL', 'gurugram': 'DEL',
    'noida': 'NOA',
    'mumbai': 'MUM', 'bombay': 'MUM',
    'hyderabad': 'HYD', 'hyd': 'HYD',
  };
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.isAgent) continue;
    const text = (msg.text || '').toLowerCase();
    // Check pincode first
    const pincodeMatch = text.match(/\b(\d{6})\b/);
    if (pincodeMatch) {
      const city = PINCODE_MAP[pincodeMatch[1].substring(0, 3)];
      if (city) return city;
    }
    // Check city names
    for (const [name, city] of Object.entries(CITY_NAMES)) {
      if (new RegExp('\\b' + name + '\\b', 'i').test(text)) return city;
    }
  }
  return null;
}

// -----------------------------------------------------------
// Polling disabled — processing is now manual (Refresh / Optimize buttons)
// -----------------------------------------------------------
function startPolling(_conversationId) {
  // No-op: kept for call-site compatibility
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// -----------------------------------------------------------
// Message handlers
// -----------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const { type, payload } = msg;

  // Content script: UUID mapped from Ember data store (primary method)
  // The interceptor reads the alias field from Freshchat's Ember route model,
  // which is always available and reliable.
  if (type === 'UUID_MAPPED') {
    const { conversationId, conversationUuid } = payload;
    if (conversationId) {
      const convId = String(conversationId);
      const state = getState(convId);
      const hadUuid = !!conversationUuidFor(convId, state);
      const uuid = storeConversationUuid(convId, conversationUuid);
      if (uuid) {
        console.log('[copilot] UUID mapped:', convId, '→', uuid);
        if (!hadUuid && state.bookingCheck?.reason === 'conversation_uuid_pending') {
          state.bookingCheck = null;
          startBookingPoll(convId).catch(() => {});
          runBookingCheck(convId, state, state.messages || [], { force: true }).catch(() => {});
        }
      } else if (conversationUuid) {
        console.warn('[copilot] rejected invalid/numeric conversation UUID:', conversationUuid);
      }
    }
    return;
  }

  // Content script: conversation detected or switched
  if (type === 'CONTENT_SCRIPT_READY' || type === 'CONVERSATION_SWITCH') {
    const convId = String(payload.conversationId || '');
    if (!convId) return;
    // Background Freshchat tabs can emit lifecycle events too. Do not let one
    // silently replace the agent's selected conversation after an SW restart.
    if (sender.tab?.active === false && activeConversationId !== convId) {
      storeConversationUuid(convId, payload.conversationUuid);
      return;
    }

    activeConversationId = convId;
    rememberFreshchatTab(sender.tab?.id, convId);

    // Keep looking for the live booking: poll until a request created in the
    // last 30 min lands and gets verified (server gates the window).
    startBookingPoll(convId);

    // Store UUID mapping if provided by content script
    const mappedUuid = storeConversationUuid(convId, payload.conversationUuid);
    if (mappedUuid) console.log('[copilot] UUID mapped:', convId, '→', mappedUuid);

    console.log('[copilot] Active conversation:', convId, uuidMap[convId] ? `(uuid: ${uuidMap[convId]})` : '(no uuid yet)');
    trackEvent(convId, 'conversation_opened', {
      hasUuid: !!uuidMap[convId],
      customerName: payload.customerName,
      city: payload.detectedCity,
    });

    // Store DOM context (name, properties, reply mode)
    const state = getState(convId);
    if (payload.customerName || payload.customProperties) {
      state.domContext = {
        customerName: payload.customerName,
        customProperties: payload.customProperties,
        replyMode: payload.replyMode,
        detectedCity: payload.detectedCity,
      };
      if (payload.detectedCity) state.city = payload.detectedCity;
    }

    // Notify side panel immediately with whatever we have, scrubbing
    // stale optimization results so the previous conversation's cart
    // doesn't flash briefly on switch.
    broadcastToSidePanel({
      type: 'CONVERSATION_CHANGED',
      payload: { conversationId: convId, state: stateForBroadcast(state) },
    });
    // Auto-run is deferred to CONVERSATION_UPDATE, which arrives once the
    // content script has extracted DOM messages — without messages there's
    // nothing for the LLM to extract.
    return;
  }

  // Content script: DOM context update (new messages appeared in DOM)
  if (type === 'CONVERSATION_UPDATE') {
    const convId = String(payload.conversationId || '');
    if (!convId) return;
    if (sender.tab?.active !== false || activeConversationId === convId) {
      rememberFreshchatTab(sender.tab?.id, convId);
    }
    // Store UUID mapping
    storeConversationUuid(convId, payload.conversationUuid);
    const state = getState(convId);
    state.domContext = {
      customerName: payload.customerName,
      customProperties: payload.customProperties,
      replyMode: payload.replyMode,
      detectedCity: payload.detectedCity,
    };
    if (payload.detectedCity) state.city = payload.detectedCity;
    // Phone: custom properties first (rare), else the contact-card scrape.
    // Without this, state.phone stayed null and booking-check never fired.
    const updPhone = extractPhoneFromProperties(payload.customProperties) || payload.contactPhone;
    if (updPhone) state.phone = updPhone;

    // Capture new messages whenever DOM has more than we've seen
    if (payload.messages && payload.messages.length > state.messageCount) {
      state.messages = payload.messages;
      state.messageCount = payload.messages.length;
      // A real new message arrived via the DOM observer — invalidate the fetch
      // freshness stamp so processConversation does a true Freshchat fetch (which
      // may carry messages the DOM didn't, e.g. agent acted on another tab) and
      // never serves stale data behind the 30s freshness guard. (Codex #4)
      state.lastFetched = 0;
    }

    broadcastToSidePanel({
      type: 'CONTEXT_UPDATED',
      payload: { conversationId: convId, state: stateForBroadcast(state) },
    });

    // Auto-run pipeline: with messages now in hand and guards satisfied,
    // kick off processConversation. Agent no longer needs to click RE-RUN
    // on every conversation switch — the manual button stays for forced
    // re-runs (e.g. after more messages arrive or city change).
    if (convId === activeConversationId && shouldAutoRun(state)) {
      processConversation(convId, false).catch(err => {
        console.warn('[copilot] auto-run failed:', err?.message);
      });
    }
    return;
  }

  // Side panel: auth status (re-checks the server, then answers). Used on
  // sidepanel open and by the banner's recheck poll after the agent signs in.
  if (type === 'SIDEPANEL_GET_AUTH') {
    refreshAgentIdentity().then(() => {
      sendResponse({ authStatus, agentEmail, agentName });
    });
    return true; // async sendResponse
  }

  // Side panel: get current state
  if (type === 'SIDEPANEL_GET_STATE') {
    const convId = payload?.conversationId || activeConversationId;
    // Same stale-scrub as broadcasts so a freshly-opened sidepanel doesn't
    // render an old cart from a conversation the agent last touched hours ago.
    const state = convId ? stateForBroadcast(getState(convId)) : null;
    sendResponse({ state, activeConversationId });
    return true;
  }

  // Side panel: agent's notepad test names changed (CPL-02). Persist them on the
  // background state so runBookingCheck() can union them into the verification set.
  // Detection misses a test the customer named on a call / in an image → the agent
  // types it into the notepad → without this the booking-check never knew the test
  // was wanted and couldn't flag it missing. If a booking already exists, re-verify
  // now so the verdict reflects the edit immediately.
  if (type === 'NOTEPAD_TESTS_UPDATED') {
    const convId = payload?.conversationId || activeConversationId;
    if (!convId) { sendResponse?.({ ok: false }); return; }
    const state = getState(convId);
    const tests = Array.isArray(payload?.tests)
      ? payload.tests.map(t => String(t).trim()).filter(Boolean)
      : [];
    // Cart-edit attribution (spec cart-edit-attribution, 2026-07-04): the
    // notepad is agent-typed by definition, so every diff here is a MANUAL
    // cart edit. Log add/remove per test so the daily report can attribute a
    // booked-not-recommended miss to human-edit instead of copilot-defect.
    // Fire-and-forget via trackEvent; MV3 SW eviction can wipe the previous
    // list and re-fire the full notepad as adds — the report-side reader
    // dedupes by (conversationId, action, test), so that's noise, not error.
    try {
      const prevList = Array.isArray(state.notepadTests) ? state.notepadTests : [];
      const prevSet = new Set(prevList.map(t => t.toLowerCase()));
      const nextSet = new Set(tests.map(t => t.toLowerCase()));
      const reqId = state.omsBooking?.requestId || undefined;
      for (const t of tests) {
        if (!prevSet.has(t.toLowerCase())) trackEvent(convId, 'cart_edit', { action: 'add', test: t, requestId: reqId });
      }
      for (const t of prevList) {
        if (!nextSet.has(t.toLowerCase())) trackEvent(convId, 'cart_edit', { action: 'remove', test: t, requestId: reqId });
      }
    } catch (_) { /* attribution logging must never block the verify path */ }
    state.notepadTests = tests;
    if (state.omsBooking?.requestId) {
      state.bookingCheck = null; // drop cached verdict so the re-run recomputes
      runBookingCheck(convId, state, state.messages).catch(() => {});
    }
    sendResponse?.({ ok: true, count: tests.length });
    return;
  }

  // OMS: booking data scraped from OMS page
  if (type === 'OMS_BOOKING') {
    // Guard (audit #2): reject an OMS payload with no request ID. A malformed
    // OMS URL (e.g. /request//order/...) leaves requestId empty; storing it would
    // push "" into the booking-check id list and fire a doomed CRM lookup with an
    // empty ID. No request ID = nothing to verify.
    if (!payload?.requestId || !String(payload.requestId).trim()) {
      console.warn('[copilot] OMS booking received with empty requestId — ignoring');
      sendResponse({ ok: false, error: 'No request ID on OMS form' });
      return;
    }
    // activeConversationId is an in-memory global set by the Freshchat tab.
    // The OMS page lives in a DIFFERENT tab, and the MV3 service worker is
    // evicted after ~30s idle — so by the time the agent books on OMS the
    // global is often null even though the Freshchat chat is still open. That
    // was the "Sent (no active chat)" bug. Recover the active conversation
    // from the live Freshchat tab (same mechanism SIDEPANEL_REQUEST_MESSAGES
    // uses) before giving up.
    if (activeConversationId) {
      storeOmsBooking(activeConversationId, payload);
      sendResponse({ ok: true });
      return;
    }
    resolveActiveConversationFromFreshchat().then((convId) => {
      if (!convId) {
        console.warn('[copilot] OMS booking received but no active conversation (no open Freshchat tab/conversation)');
        sendResponse({ ok: false, error: 'No active conversation' });
        return;
      }
      // Attach the booking to the conversation the live Freshchat tab reports
      // (convId) — that IS the source of truth at resolve time. Only adopt it as
      // the global activeConversationId if nothing else set it while we awaited
      // (audit #3): a CONVERSATION_SWITCH that fired during the async resolve must
      // NOT be clobbered, or a later booking could attach to the wrong chat.
      if (!activeConversationId) activeConversationId = convId;
      console.log('[copilot] OMS booking recovered active conversation from Freshchat tab:', convId);
      storeOmsBooking(convId, payload);
      sendResponse({ ok: true });
    });
    return true; // async sendResponse
  }

  // Side panel: clear OMS booking (for re-checking)
  if (type === 'CLEAR_OMS_BOOKING') {
    const convId = payload?.conversationId;
    if (convId && cache.has(convId)) {
      cache.get(convId).omsBooking = null;
      cache.get(convId).bookingCheck = null;
    }
    clearPersistedOmsBooking(convId);
    return;
  }

  // Side panel: force re-optimize (e.g., after city change)
  if (type === 'SIDEPANEL_OPTIMIZE') {
    const state = getState(payload.conversationId);
    if (payload.city) state.city = payload.city;
    processConversation(payload.conversationId, true);
    sendResponse({ ok: true });
    return true;
  }

  // Side panel: change city
  if (type === 'SIDEPANEL_SET_CITY') {
    const state = getState(payload.conversationId);
    state.city = payload.city;
    // Re-optimize with new city
    processConversation(payload.conversationId, true);
    sendResponse({ state });
    return true;
  }

  // Side panel: send message to Freshchat reply box
  if (type === 'SEND_TO_CHAT') {
    getFreshchatTargetTab(activeConversationId).then((tab) => {
      if (!tab) {
        sendResponse({ success: false, error: 'Freshchat tab is missing or ambiguous' });
        return;
      }
      chrome.tabs.sendMessage(tab.id, { type: 'SEND_TO_CHAT', text: payload.text }, (resp) => {
        if (chrome.runtime.lastError) {
          sendResponse({ success: false, error: 'Freshchat tab did not respond' });
          return;
        }
        sendResponse(resp || { success: false, error: 'No response from content script' });
      });
    });
    return true;
  }

  // Side panel: request DOM context refresh
  if (type === 'SIDEPANEL_REQUEST_MESSAGES') {
    getLiveConversationSnapshot(activeConversationId).then((resp) => {
      if (!resp?.conversationId) {
        sendResponse({ error: 'Freshchat tab is missing, ambiguous, or has no conversation' });
        return;
      }
      const convId = String(resp.conversationId);
      activeConversationId = convId;
      const state = getState(convId);
      hydrateStateFromSnapshot(state, resp);
      // Don't auto-process — agent clicks Optimize when ready.
      sendResponse(resp);
    });
    return true;
  }
});

// Refresh state.messages from Freshchat (API, DOM fallback) — the same pattern
// processConversation uses (lines ~307-331), extracted so the OMS-send path can
// reuse it. Best-effort: on total failure, state.messages is left as-is and the
// caller proceeds with whatever it had (no worse than before).
async function refreshMessages(convId, state) {
  try {
    const data = await fetchMessages(convId);
    if (data.messages && data.messages.length > 0) {
      state.messages = data.messages;
      state.messageCount = data.messages.length;
      state.lastFetched = Date.now();
      return;
    }
  } catch (apiErr) {
    console.warn('[copilot] refreshMessages API fetch failed, trying DOM:', apiErr.message);
  }
  try {
    const domMessages = await getDomMessages(convId);
    if (domMessages && domMessages.length > 0) {
      state.messages = domMessages;
      state.messageCount = domMessages.length;
      state.lastFetched = Date.now();
    }
  } catch (_) { /* leave state.messages as-is */ }
}

// -----------------------------------------------------------
// OMS booking — store + side effects (shared by the immediate and the
// recovered-conversation paths so both behave identically).
// -----------------------------------------------------------
function storeOmsBooking(convId, payload) {
  const state = getState(convId);
  state.omsBooking = payload;
  persistOmsBooking(convId, payload);
  console.log('[copilot] OMS booking received for', convId, ':', payload.name, payload.packages?.length, 'pkgs,', payload.individualTests?.length, 'tests');
  // An OMS "Send to Optimizer" is an EXPLICIT re-check signal — the agent just
  // looked at the booking form. Drop any cached verdict so runBookingCheck()
  // doesn't early-return on its dedup guard (state.bookingCheck for the same
  // requestId). Without this, after the first check the panel never re-verifies
  // a re-send — the "not checking on OMS send" bug. The booking may also have
  // changed since the last check, so a fresh fetch is always correct here.
  // Every OMS snapshot is an explicit new verification request. Clear even a
  // different requestId: retaining an old ok:true lets the previous patient's
  // green verdict survive while the new CRM call is still pending.
  state.bookingCheck = null;
  // The OMS form just gave us the booking's own phone + request ID — (re)run
  // the CRM verify. Refresh state.messages FIRST: the agent was on the OMS tab,
  // so the chat may have advanced since the last processConversation; a stale
  // window would make the 'verify' extraction trim to the wrong booking boundary
  // and flag a false mismatch (review wjbli1oz3 FIX#1). Best-effort — on refresh
  // failure we proceed with the existing window (no worse than before).
  refreshMessages(convId, state)
    .then(() => runBookingCheck(convId, state, state.messages))
    .catch(() => {});
  trackEvent(convId, 'oms_booking', {
    patientName: payload.name,
    packageCount: payload.packages?.length || 0,
    testCount: payload.individualTests?.length || 0,
    amount: payload.amount,
  });
  broadcastToSidePanel({
    type: 'OMS_BOOKING',
    payload: { conversationId: convId, omsBooking: payload },
  });
}

// Ask the open Freshchat tab which conversation is active. Recovers
// activeConversationId after an MV3 service-worker eviction (when the OMS tab
// fires OMS_BOOKING but the in-memory global was wiped). Resolves to the
// conversationId string, or null if no Freshchat tab / conversation.
async function resolveActiveConversationFromFreshchat(expectedConversationId = null) {
  const snap = await getLiveConversationSnapshot(expectedConversationId);
  if (!snap?.conversationId) return null;

  const convId = String(snap.conversationId);
  const state = getState(convId);
  hydrateStateFromSnapshot(state, snap);
  return convId;
}

// -----------------------------------------------------------
// Broadcast to side panel (ignore if not open)
// -----------------------------------------------------------
function broadcastToSidePanel(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

// -----------------------------------------------------------
// Side panel config
// -----------------------------------------------------------
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!tab.url) return;
  const isFreshchat = tab.url.includes('freshchat.com');
  // OMS included (field feedback 2026-07-02): the panel vanished the moment an
  // agent moved to OMS to book — exactly when they need the cart + booking
  // check beside the form — and looked like "extension lost my data" on the
  // way back. Panel state is keyed to the active Freshchat conversation in the
  // background, so it renders the same conversation from the OMS tab.
  const isOms = tab.url.includes('oms.ops.example.org');
  chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: isFreshchat || isOms });

  // Auto-detect conversation from URL changes (backup for tabs.onUpdated)
  if (isFreshchat && info.url) {
    const match = info.url.match(/conversation\/(\d+)/);
    if (match && tab.active) rememberFreshchatTab(tabId, match[1]);
    if (match && tab.active && match[1] !== activeConversationId) {
      console.log('[copilot] tabs.onUpdated detected switch:', match[1]);
      activeConversationId = match[1];
      const state = getState(match[1]);
      broadcastToSidePanel({
        type: 'CONVERSATION_CHANGED',
        payload: { conversationId: match[1], state: stateForBroadcast(state) },
      });
    }
  }
});

// Switching between already-loaded Freshchat tabs does not change either URL,
// so onUpdated/content URL observers stay silent. Track tab activation itself;
// this exact tab id survives in storage.session across MV3 worker eviction and
// prevents a later OMS send from binding to another open patient's chat.
chrome.tabs.onActivated.addListener(({ tabId }) => {
  latestActivatedTabId = tabId;
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError) return;
    if (latestActivatedTabId !== tabId) return;
    const convId = conversationIdFromTab(tab);
    if (!convId) return; // OMS/other tab: retain the last active Freshchat tab.
    activeConversationId = convId;
    rememberFreshchatTab(tabId, convId);
    startBookingPoll(convId).catch(() => {});
    const state = getState(convId);
    broadcastToSidePanel({
      type: 'CONVERSATION_CHANGED',
      payload: { conversationId: convId, state: stateForBroadcast(state) },
    });
  });
});
