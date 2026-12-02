// =============================================================
// UUID Interceptor — runs in MAIN world (page context)
//
// Manifest V3 "world": "MAIN" bypasses CSP restrictions.
// Extracts conversation UUID (alias) from Freshchat's Ember
// data store, which is always available and reliable.
//
// Communicates back to content.js (ISOLATED world) via
// window.postMessage, which crosses the world boundary.
//
// Why Ember store instead of XHR interception:
// Freshchat pre-caches conversation data when the sidebar loads.
// By the time an agent clicks a conversation, the internal API
// endpoint (conversation/fetch) returns 204 No Content. The UUID
// only exists in the Ember route model's pivotConversations[0].alias.
// =============================================================

(function() {
  'use strict';

  // -----------------------------------------------------------
  // Perf instrumentation (opt-in via localStorage.copilotPerf='1').
  // Off by default — zero overhead. When on, writes performance.mark
  // entries + a structured event log on `window.__copilotPerf` that
  // can be dumped via __copilotPerfDump() from any console.
  // -----------------------------------------------------------
  const PERF_ON = (() => {
    try { return localStorage.getItem('copilotPerf') === '1'; } catch (_) { return false; }
  })();
  if (PERF_ON) {
    if (!window.__copilotPerf) window.__copilotPerf = { events: [], pushStateCount: 0, replaceStateCount: 0 };
    window.__copilotPerfDump = function() {
      const rows = window.__copilotPerf.events.map(e => ({
        ms: e.t.toFixed(1),
        from: e.from,
        name: e.name,
        meta: e.meta || '',
      }));
      console.log('[copilot-perf] pushState calls during boot:', window.__copilotPerf.pushStateCount,
                  ' replaceState calls:', window.__copilotPerf.replaceStateCount);
      console.table(rows);
      return rows;
    };
  }
  function perfMark(name, meta) {
    if (!PERF_ON) return;
    try { performance.mark('copilot:interceptor:' + name); } catch (_) {}
    window.__copilotPerf.events.push({ t: performance.now(), from: 'interceptor', name, meta });
  }

  perfMark('scriptLoaded');
  console.log('[copilot-interceptor] MAIN world script loaded');

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let lastPostedUuid = null;
  let lastPostedConvId = null;
  let firstUuidPosted = false;
  let emberFirstDetected = false;

  // -----------------------------------------------------------
  // Primary: Extract UUID from Freshchat's Ember data store
  // Path: Ember → hotline-frontend → container →
  //   route:web.inbox.type.conversation → currentModel →
  //   pivotConversations[0].alias
  // -----------------------------------------------------------
  // Diag mode (opt-in via localStorage.copilotDebug='1'). When on, logs
  // every pivot the Ember model carries, the URL's numericId, and which
  // pivot we picked. Used to root-cause the same-customer reassignment
  // bug (older chat at pivot[0] while URL is on the newer chat).
  const DEBUG_ON = (() => {
    try { return localStorage.getItem('copilotDebug') === '1'; } catch (_) { return false; }
  })();
  function dbg(label, payload) {
    if (!DEBUG_ON) return;
    try { console.log('[copilot-debug:interceptor]', label, payload); } catch (_) {}
  }

  function getUrlNumericId() {
    try {
      const m = window.location.pathname.match(/conversation\/(\d+)/);
      return m ? m[1] : null;
    } catch (_) { return null; }
  }

  function getUuidFromEmber() {
    try {
      if (typeof Ember === 'undefined' || !Ember.Namespace) return null;
      if (!emberFirstDetected) { emberFirstDetected = true; perfMark('emberFirstDetected'); }

      // Cache the hotline-frontend app reference — it's stable once Ember
      // boots, so re-scanning Ember.Namespace.NAMESPACES on every poll tick
      // (every 500ms during boot, when pushState thrash fires this often) is
      // wasted main-thread work during Freshchat's critical render window.
      //
      // Invalidation must be STRICT: during Freshchat boot/reboot an OLD app
      // lingers in NAMESPACES with __container__ still truthy but isDestroying
      // /isDestroyed set. A weak `!__container__` check kept that zombie app
      // and looked routes up against it mid-teardown, which raced Freshchat's
      // own init (the appStatus crash TrainingLead hit on Windows — slower boot timing
      // loses the race the Mac wins). Re-scan unless the cached app is fully
      // live: has a container, not destroyed/destroying, AND still the app
      // Ember itself holds in NAMESPACES (catches a swap to a new boot's app).
      let app = getUuidFromEmber._appCache;
      const cacheLive = app && app.__container__ && !app.isDestroyed &&
        !app.isDestroying && (Ember.Namespace.NAMESPACES || []).indexOf(app) !== -1;
      if (!cacheLive) {
        getUuidFromEmber._appCache = null;
        const namespaces = Ember.Namespace.NAMESPACES;
        if (!namespaces || !namespaces.find) return null;
        app = namespaces.find(n => {
          try {
            return n.toString() === 'hotline-frontend' && n.__container__ &&
              !n.isDestroyed && !n.isDestroying;
          } catch (_) { return false; }
        });
        if (!app || !app.__container__) return null;
        getUuidFromEmber._appCache = app;
      }

      let route;
      try { route = app.__container__.lookup('route:web.inbox.type.conversation'); } catch (_) { return null; }
      if (!route) return null;

      let model;
      try { model = route.currentModel; } catch (_) { return null; }
      if (!model) return null;

      let pivots;
      try { pivots = model.pivotConversations; } catch (_) { return null; }
      if (!pivots || !pivots.length) return null;

      const len = pivots.length || (pivots.get && pivots.get('length')) || 0;
      const urlNumeric = getUrlNumericId();

      if (DEBUG_ON) {
        const all = [];
        for (let i = 0; i < len; i++) {
          const p = pivots.objectAt ? pivots.objectAt(i) : pivots[i];
          if (p) all.push({ idx: i, alias: p.alias, conversationId: String(p.conversationId), updatedTime: p.updatedTime });
        }
        const p0 = pivots.objectAt ? pivots.objectAt(0) : pivots[0];
        const p0Id = p0 ? String(p0.conversationId) : null;
        dbg('pivotConversations', { url: urlNumeric, pivot0_matches_url: p0Id === urlNumeric, count: len, all });
      }

      // FIX (2026-04-28): pick the pivot whose conversationId matches the
      // URL — not pivot[0]. Verified bug from Sanket→Trapti screenshot:
      // when an agent moves on to a new conversation, Freshchat's Ember
      // model keeps the previous chat at pivotConversations[0]. We were
      // posting the OLD conversation's UUID for the URL's numericId, so
      // /api/conversation/{old-uuid} returned the previous customer's
      // messages and the copilot displayed Trapti's tests on Sanket's
      // chat. URL-match-first picks the pivot the agent is actually on.
      // Falls back to pivot[0] if no pivot matches the URL (defensive,
      // preserves legacy behavior on edge cases).
      let conv = null;
      if (urlNumeric) {
        for (let i = 0; i < len; i++) {
          const p = pivots.objectAt ? pivots.objectAt(i) : pivots[i];
          if (p && String(p.conversationId) === urlNumeric) { conv = p; break; }
        }
      }
      if (!conv) conv = pivots.objectAt ? pivots.objectAt(0) : pivots[0];
      if (!conv) return null;

      const alias = conv.alias;
      const convId = conv.conversationId;

      // If picked pivot still doesn't match URL, that means Freshchat's
      // Ember model hasn't transitioned yet — refuse to post a stale
      // mapping that would route fetchMessages to the wrong UUID. Better
      // to wait one more poll cycle than show the previous customer's data.
      if (urlNumeric && String(convId) !== urlNumeric) {
        if (DEBUG_ON) dbg('refused stale pivot', { urlNumeric, pivotConvId: String(convId) });
        return null;
      }

      if (alias && UUID_RE.test(alias)) {
        return { uuid: alias, numericId: String(convId) };
      }
    } catch (e) {
      // Only warn once per unique error to avoid console spam
      if (e.message !== getUuidFromEmber._lastErr) {
        getUuidFromEmber._lastErr = e.message;
        console.warn('[copilot-interceptor] Ember lookup failed:', e.message);
      }
    }
    return null;
  }
  getUuidFromEmber._lastErr = null;
  getUuidFromEmber._appCache = null;

  // Post UUID to content script via window.postMessage
  function postUuid(uuid, numericId) {
    // Deduplicate: don't re-post the same UUID for the same conversation
    if (uuid === lastPostedUuid && numericId === lastPostedConvId) return;
    lastPostedUuid = uuid;
    lastPostedConvId = numericId;

    if (!firstUuidPosted) { firstUuidPosted = true; perfMark('firstUuidPosted', uuid); }
    window.postMessage({
      type: '__COPILOT_UUID__',
      uuid,
      numericId,
    }, '*');
  }

  // -----------------------------------------------------------
  // Poll for UUID — Ember model updates on route transitions.
  // Fast poll (500ms) until a UUID is captured for the current conv,
  // then slow poll (2000ms) as a cheap watchdog for route changes.
  // This replaces the continuous 500ms polling that was running forever.
  // -----------------------------------------------------------
  function pollForUuid() {
    const result = getUuidFromEmber();
    if (result) {
      postUuid(result.uuid, result.numericId);
    }
    return result;
  }

  const FAST_POLL_MS = 500;
  const IDLE_POLL_MS = 2000;
  const MAX_FAST_POLLS = 60; // 30s of fast polling max; then fall to idle
  let pollTimer = null;
  let fastPollCount = 0;
  let currentIntervalMs = FAST_POLL_MS;

  function schedulePoll(intervalMs) {
    if (pollTimer) clearInterval(pollTimer);
    currentIntervalMs = intervalMs;
    pollTimer = setInterval(tick, intervalMs);
  }

  function tick() {
    const result = pollForUuid();
    // If we have a UUID for the current conversation, switch to idle cadence.
    if (result && currentIntervalMs === FAST_POLL_MS) {
      schedulePoll(IDLE_POLL_MS);
      return;
    }
    // If conversation changed (numericId differs from last posted) — kick
    // back to fast poll briefly so we capture the new UUID quickly.
    if (result && result.numericId !== lastPostedConvId && currentIntervalMs !== FAST_POLL_MS) {
      fastPollCount = 0;
      schedulePoll(FAST_POLL_MS);
      return;
    }
    if (currentIntervalMs === FAST_POLL_MS) {
      fastPollCount++;
      if (fastPollCount > MAX_FAST_POLLS) {
        schedulePoll(IDLE_POLL_MS);
      }
    }
  }

  schedulePoll(FAST_POLL_MS);
  // Also poll immediately in case Ember is already loaded
  pollForUuid();

  // CPL-01 (weak-Windows CPU/battery): stop the poll entirely while the tab is
  // hidden — a backgrounded Freshchat tab has no UI to keep in sync, so the
  // setInterval is pure waste (measurably costly on a 4GB i3). Resume on
  // visibility with a fresh fast-poll so a returning agent gets the UUID quickly.
  try {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      } else if (!pollTimer) {
        fastPollCount = 0;
        schedulePoll(FAST_POLL_MS);
        pollForUuid();
      }
    });
  } catch (_) { /* visibility API unavailable — keep polling */ }

  // -----------------------------------------------------------
  // Route-change detection — patch history API in MAIN world.
  // The page's Ember router calls history.pushState here. Content
  // scripts in the ISOLATED world can't see those calls, so we
  // dispatch a CustomEvent on window that crosses the world
  // boundary (DOM events are shared). Replaces the 500ms URL poll.
  // -----------------------------------------------------------
  try {
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;

    function notifyUrlChange() {
      try {
        window.dispatchEvent(new Event('copilot:urlchange'));
      } catch (_) {}
      // On route change, re-check UUID quickly (Ember model will update)
      fastPollCount = 0;
      schedulePoll(FAST_POLL_MS);
    }

    history.pushState = function(...args) {
      const result = originalPushState.apply(this, args);
      if (PERF_ON) window.__copilotPerf.pushStateCount++;
      notifyUrlChange();
      return result;
    };
    history.replaceState = function(...args) {
      const result = originalReplaceState.apply(this, args);
      if (PERF_ON) window.__copilotPerf.replaceStateCount++;
      notifyUrlChange();
      return result;
    };

    window.addEventListener('popstate', notifyUrlChange);
  } catch (e) {
    console.warn('[copilot-interceptor] history patch failed:', e.message);
  }
})();
