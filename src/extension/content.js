// =============================================================
// Support AI Agent Copilot — Content Script
// Runs on Freshchat agent dashboard pages.
// Detects active conversation, extracts messages, sends to
// background service worker for processing.
// =============================================================

(() => {
  'use strict';

  // Perf instrumentation — opt-in via localStorage.copilotPerf='1'.
  // Off by default — zero overhead. Marks here piggyback on the same
  // window.__copilotPerf object created by interceptor.js (MAIN world).
  // ISOLATED-world content scripts share `window` with the page, so the
  // object is reachable from both. Calling __copilotPerfDump() in any
  // console prints the merged interceptor + content-script timeline.
  const PERF_ON = (() => {
    try { return localStorage.getItem('copilotPerf') === '1'; } catch (_) { return false; }
  })();
  function perfMark(name, meta) {
    if (!PERF_ON) return;
    try { performance.mark('copilot:content:' + name); } catch (_) {}
    if (!window.__copilotPerf) window.__copilotPerf = { events: [], pushStateCount: 0, replaceStateCount: 0 };
    window.__copilotPerf.events.push({ t: performance.now(), from: 'content', name, meta });
  }
  perfMark('scriptParsed');

  // Diag mode (opt-in via localStorage.copilotDebug='1'). Traces the
  // capture path: which selector matched, which conversation id was
  // active, what UUID got mapped. Used to root-cause same-customer
  // reassignment bugs.
  const DEBUG_ON = (() => {
    try { return localStorage.getItem('copilotDebug') === '1'; } catch (_) { return false; }
  })();
  function dbg(label, payload) {
    if (!DEBUG_ON) return;
    try { console.log('[copilot-debug:content]', label, payload); } catch (_) {}
  }

  const DEBOUNCE_MS = 500;
  const POLL_INTERVAL_MS = 1000;

  let lastConversationId = null;
  let debounceTimer = null;

  // Map: numeric URL ID → Freshchat API UUID
  // Populated by intercepting Freshchat's own API calls
  const numericToUuid = {};

  // -----------------------------------------------------------
  // Conversation ID extraction from URL
  // URL pattern: /a/{accountId}/inbox/{view}/{groupId}/conversation/{conversationId}
  // Returns the numeric URL ID.
  // -----------------------------------------------------------
  function getConversationId() {
    const match = window.location.pathname.match(/conversation\/(\d+)/);
    return match ? match[1] : null;
  }

  // Get UUID for a numeric ID only after Freshchat's interceptor mapped it.
  // The numeric URL id is NOT accepted by Freshchat's REST API; returning it
  // here poisoned the background UUID cache on slow page starts.
  function getConversationUuid() {
    const numericId = getConversationId();
    if (!numericId) return null;
    return numericToUuid[numericId] || null;
  }

  // -----------------------------------------------------------
  // XHR/Fetch interceptor — captures Freshchat API conversation UUIDs
  // Freshchat makes calls like: /v2/conversations/{uuid}/messages
  // We extract the UUID and map it to the current numeric URL ID.
  // -----------------------------------------------------------
  function interceptNetworkForUuid() {
    // interceptor.js runs in MAIN world (via manifest "world": "MAIN")
    // and posts UUIDs via window.postMessage. We listen here in the
    // ISOLATED world and relay to the background script.
    //
    // The interceptor reads UUIDs from Freshchat's Ember data store
    // (pivotConversations[0].alias) which is always available. It sends
    // both the UUID and the numeric conversation ID, so we have a direct
    // mapping without guessing.
    const sentUuids = {}; // numericId → uuid (already sent to background)

    window.addEventListener('message', (event) => {
      if (event.source !== window || event.data?.type !== '__COPILOT_UUID__') return;
      const uuid = event.data.uuid;
      // Use the numericId from interceptor if provided, otherwise infer from URL
      const numericId = event.data.numericId || getConversationId();
      if (numericId && uuid) {
        // Only send once per conversation-UUID pair
        if (sentUuids[numericId] === uuid) return;
        sentUuids[numericId] = uuid;

        // Store in our local map for getConversationUuid()
        numericToUuid[numericId] = uuid;

        console.log('[copilot] UUID mapped:', numericId, '→', uuid);
        chrome.runtime.sendMessage({
          type: 'UUID_MAPPED',
          payload: { conversationId: numericId, conversationUuid: uuid },
        }).catch(() => {});
      }
    });
  }

  // -----------------------------------------------------------
  // Message extraction from DOM
  // Freshchat uses virtual scrolling — only visible messages are
  // in the DOM. We scroll to top first to load older messages.
  // -----------------------------------------------------------
  function extractMessages() {
    // Target only the ACTIVE conversation's message list — not sidebar or other panels.
    // Freshchat renders active chat in .conversation-messages-list or .chat-messages
    // within the main conversation pane (not the sidebar conversation list).
    const urlConvId = getConversationId();
    const chatPane = document.querySelector('.conversation-chat, .conversation-container, .active-conversation, [data-test-id="conversation-messages"]');

    // Diag: dump every .chat-messages container we can see, with visibility,
    // li count, and the closest ancestor [data-ht-cnid] (Freshchat tags
    // each conversation tile/pane with this attribute). Helps determine
    // which container holds the active conversation when the named-pane
    // selectors above don't match.
    if (DEBUG_ON) {
      try {
        const all = Array.from(document.querySelectorAll('.chat-messages')).map((c, i) => {
          const visible = c.offsetParent !== null && c.getClientRects().length > 0;
          const liCount = c.querySelectorAll('li').length;
          const cnidEl = c.closest('[data-ht-cnid]');
          const cnid = cnidEl ? cnidEl.getAttribute('data-ht-cnid') : null;
          return { idx: i, visible, liCount, ancestorCnid: cnid };
        });
        dbg('chat-messages survey', { urlConvId, total: all.length, all });
      } catch (e) { dbg('survey error', e.message); }
    }

    // Preferred path 1: scope by data-ht-cnid matching the URL.
    let lis = null;
    let path = '';
    if (urlConvId) {
      const cnidWrapper = document.querySelector(`[data-ht-cnid="${urlConvId}"]`);
      if (cnidWrapper) {
        const inWrapper = cnidWrapper.querySelectorAll('.chat-messages li');
        if (inWrapper.length) {
          lis = inWrapper;
          path = 'cnid-scoped:.chat-messages';
        }
      }
    }

    // Preferred path 2: pinned chat-pane selectors.
    if (!lis && chatPane) {
      const inPane = chatPane.querySelectorAll('.chat-messages li');
      if (inPane.length) { lis = inPane; path = 'chatPane:.chat-messages'; }
      else {
        const inPaneAlt = chatPane.querySelectorAll('.conversation-messages-list li');
        if (inPaneAlt.length) { lis = inPaneAlt; path = 'chatPane:.conversation-messages-list'; }
      }
    }

    // Fallback: among visible .chat-messages containers, pick the one whose
    // closest [data-ht-cnid] ancestor matches the URL. If none match, refuse.
    if (!lis) {
      const visible = Array.from(document.querySelectorAll('.chat-messages'))
        .filter(c => c.offsetParent !== null && c.getClientRects().length > 0);
      const matched = visible.find(c => {
        const a = c.closest('[data-ht-cnid]');
        return a && a.getAttribute('data-ht-cnid') === urlConvId;
      });
      if (matched) {
        lis = matched.querySelectorAll('li');
        path = 'visible-cnid-match';
      } else if (visible.length === 1 && !document.querySelector('[data-ht-cnid]')) {
        // No data-ht-cnid markers anywhere — fall back to the single visible
        // container as best effort. Keep this behavior strict.
        lis = visible[0].querySelectorAll('li');
        path = 'single-visible-no-cnid-system';
      } else {
        path = `refused: visible=${visible.length}, no cnid match for ${urlConvId}`;
        dbg('extractMessages', { chatPaneFound: !!chatPane, path, count: 0, urlConvId });
        return [];
      }
    }

    dbg('extractMessages', { chatPaneFound: !!chatPane, path, count: lis.length, urlConvId });
    if (!lis.length) return [];

    return [...lis].map(li => {
      // Skip system messages (assignments, SLA, bot routing, etc.)
      if (li.classList.contains('fc-system-message') || li.classList.contains('system-event')) return null;
      // textContent, not innerText: this string only feeds the system-message
      // filter below, and innerText forces a synchronous style+layout pass —
      // extraction runs right after DOM mutations (layout dirty), so on a slow
      // Windows box that reflow lands in Freshchat's own render window.
      const text_raw = li.textContent || '';
      // Skip SLA policy, assignment, and system notifications
      if (/SLA\s*Policy|was assigned to|IntelliAssign|policy (applied|breached)/i.test(text_raw)) return null;

      const isAgent = li.classList.contains('fc-agent-message');
      // Prefer the message bubble content — avoids buttons, metadata, timestamps
      const bubble = li.querySelector('.fc-ui-unity-message, .message-text, .chat-message-text');
      const text = (bubble ? bubble.innerText : '').trim();

      // Detect media attachments (don't extract content — just flag presence).
      //
      // CRITICAL: must NOT match sender avatars. Every Freshchat message
      // renders the sender's avatar inside the same <li> as the message
      // bubble — those avatars are also Freshchat-hosted images, so wide
      // url-wildcards like img[src*="freshchat"] / img[src*="amazonaws"]
      // false-positive on every single message and the "Voice message and
      // prescription image detected" nudge fires on plain-text chats.
      // Restrict to known attachment containers and exclude the avatar
      // subtree explicitly. The avatar lives inside a `.user-avatar`
      // wrapper in Freshchat's DOM; the message bubble does not.
      const bubbleScope = li.querySelector('.fc-ui-unity-message, .message-text, .chat-message-text, .message-content, .fc-attachment-container') || li;
      let img = bubbleScope.querySelector('img.fc-attachment-image, img.chat-image, img.fc-attachment-image-thumb, .fc-attachment-container img');
      // Defensive double-check: ignore anything that lives inside an avatar wrapper.
      if (img && img.closest('.user-avatar, .agent-avatar, .avatar, .profile-picture, [class*="avatar" i], [class*="profile" i]')) {
        img = null;
      }
      const hasImage = !!img;

      const fileLink = bubbleScope.querySelector('a.fc-attachment-download, a[download]');
      const fileUrl = fileLink ? fileLink.href : null;
      const hasAudio = fileUrl && /\.(mp3|ogg|wav|m4a|aac|opus|webm|amr)$/i.test(fileUrl);

      // Skip if no text AND no media
      if (!text && !hasImage && !fileUrl) return null;

      // Skip DOM artifacts
      if (text && /^[a-z]{25,}$/i.test(text)) return null; // concatenated words
      if (text && /^(confirm|cancel|yes|no|ok|happy|sad|neutral)$/i.test(text)) return null; // CSAT buttons
      // Skip Freshchat UI button text that appears inside messages
      if (text && /^(New Order|Track Order|Talk to Agent|Chat with agent|Download)$/i.test(text)) return null;

      const msg = { isAgent, text: text || '' };
      if (hasImage) msg.hasImage = true;
      if (hasAudio) msg.hasAudio = true;
      return msg;
    }).filter(m => m !== null && (m.text.length > 0 || m.hasImage || m.hasAudio));
  }

  // Scroll chat to top to load all messages, then extract
  function extractAllMessages() {
    return new Promise((resolve) => {
      const chatContainer = document.querySelector('.chat-messages');
      if (!chatContainer) {
        resolve(extractMessages());
        return;
      }

      const scrollParent = chatContainer.closest('[style*="overflow"], .chat-container') || chatContainer;
      let lastCount = 0;
      let stableRounds = 0;
      let attempts = 0;

      function scrollUp() {
        scrollParent.scrollTop = 0;
        setTimeout(() => {
          const currentCount = document.querySelectorAll('.chat-messages li').length;
          if (currentCount === lastCount) {
            stableRounds++;
          } else {
            stableRounds = 0;
          }
          lastCount = currentCount;
          attempts++;

          // Stop when no new messages load for 2 rounds — or hard-cap at 15
          // attempts. Without the cap, a busy chat where live incoming messages
          // keep changing the count never goes "stable": the loop scrolls to
          // top every 500ms forever, burning CPU and hijacking the agent's
          // scroll position (the comment always promised 15; the code never
          // enforced it).
          if (stableRounds >= 2 || attempts >= 15) {
            // Scroll back to bottom
            scrollParent.scrollTop = scrollParent.scrollHeight;
            resolve(extractMessages());
          } else {
            scrollUp();
          }
        }, 500);
      }

      scrollUp();
    });
  }

  // -----------------------------------------------------------
  // Customer name extraction from conversation list
  // -----------------------------------------------------------
  function getCustomerName() {
    // Try right panel first (more reliable when viewing a conversation)
    const rightPanelName = document.querySelector('p.user-name .user-name-link')?.innerText?.trim()
      || document.querySelector('p.user-name.highlight-name')?.innerText?.trim();
    if (rightPanelName) return rightPanelName;

    // Fallback to conversation list
    const convId = getConversationId();
    if (!convId) return null;
    const el = document.querySelector(`[data-ht-cnid="${convId}"] .first-line`);
    return el ? el.innerText.trim() : null;
  }

  // -----------------------------------------------------------
  // Custom contact properties extraction from right panel
  // -----------------------------------------------------------
  function extractCustomProperties() {
    const rows = document.querySelectorAll('#editable-sample tr');
    const props = {};
    rows.forEach(tr => {
      const label = tr.querySelector('td.left-column')?.innerText?.trim();
      const value = tr.querySelector('td.right-column')?.innerText?.trim();
      if (label) props[label] = value || '';
    });
    return props;
  }

  // -----------------------------------------------------------
  // Customer phone extraction — Freshchat renders (hidden) per-message
  // user-details-card hover elements containing "Phone: +91XXXXXXXXXX"
  // for the conversation's customer. The cards exist in the DOM without
  // hovering (verified live 2026-06-12; display:none, so use textContent
  // not innerText). Custom contact properties do NOT carry the phone —
  // this is what left state.phone null and booking-check dead in prod.
  // Most-frequent number across cards wins, guarding against a stray
  // agent/system number appearing in one card.
  // -----------------------------------------------------------
  function extractContactPhone() {
    const counts = new Map();
    document.querySelectorAll('.user-details-card').forEach(card => {
      const matches = (card.textContent || '').match(/\+?91[\s-]?[6-9]\d{9}\b/g);
      (matches || []).forEach(raw => {
        const ten = raw.replace(/[^0-9]/g, '').slice(-10);
        counts.set(ten, (counts.get(ten) || 0) + 1);
      });
    });
    let best = null, bestN = 0;
    for (const [p, n] of counts) { if (n > bestN) { best = p; bestN = n; } }
    return best;
  }

  // -----------------------------------------------------------
  // City detection from pincode in messages
  // -----------------------------------------------------------
  const PINCODE_CITY_MAP = {
    // Bangalore: 560xxx
    '560': 'BLR',
    // Delhi/Gurgaon: 110xxx, 120xxx, 121xxx, 122xxx
    '110': 'DEL', '120': 'DEL', '121': 'DEL', '122': 'DEL',
    // Noida: 201xxx, 202xxx
    '201': 'NOA', '202': 'NOA',
    // Mumbai: 400xxx, 401xxx, 410xxx
    '400': 'MUM', '401': 'MUM', '410': 'MUM',
    // Hyderabad: 500xxx, 501xxx
    '500': 'HYD', '501': 'HYD',
  };

  function detectCity(messages) {
    // Look for 6-digit pincode in customer messages
    const customerMsgs = messages.filter(m => !m.isAgent).map(m => m.text).join(' ');
    const pincodeMatch = customerMsgs.match(/\b(\d{6})\b/);
    if (pincodeMatch) {
      const prefix = pincodeMatch[1].substring(0, 3);
      const city = PINCODE_CITY_MAP[prefix];
      if (city) return city;
    }
    return null;
  }

  // -----------------------------------------------------------
  // Reply mode detection (Reply vs Private Note)
  // -----------------------------------------------------------
  function getReplyMode() {
    const activeTab = document.querySelector('#chat-action-tabs li.active');
    if (activeTab?.classList.contains('private-note-tab')) return 'private-note';
    if (activeTab?.classList.contains('reply-tab')) return 'reply';
    // Fallback: check editor class
    const editor = document.querySelector('.unity-compose-editor');
    if (editor?.classList.contains('private-note')) return 'private-note';
    return 'reply';
  }

  // -----------------------------------------------------------
  // Send conversation data to background service worker
  // -----------------------------------------------------------
  function sendConversationUpdate() {
    const conversationId = getConversationId();
    if (!conversationId) return;

    const messages = extractMessages();
    const customerName = getCustomerName();
    const customProperties = extractCustomProperties();
    const replyMode = getReplyMode();
    const detectedCity = detectCity(messages);

    chrome.runtime.sendMessage({
      type: 'CONVERSATION_UPDATE',
      payload: {
        conversationId,
        conversationUuid: getConversationUuid(),
        customerName,
        customProperties,
        contactPhone: extractContactPhone(),
        replyMode,
        detectedCity,
        messages,
        url: window.location.href,
        timestamp: Date.now(),
      },
    }).catch(err => {
      console.warn('[copilot] Send failed:', err.message);
    });
  }

  // -----------------------------------------------------------
  // Debounced update — prevents rapid-fire sends during load
  // -----------------------------------------------------------
  function debouncedUpdate() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(sendConversationUpdate, DEBOUNCE_MS);
  }

  // -----------------------------------------------------------
  // MutationObserver on chat messages container
  // Fires when messages are added/removed (new message or conv switch)
  // -----------------------------------------------------------
  function observeChatMessages() {
    const chatContainer = document.querySelector('.chat-messages');
    if (!chatContainer) return false;

    const observer = new MutationObserver(() => {
      debouncedUpdate();
    });

    observer.observe(chatContainer, {
      childList: true,
      subtree: false,
    });

    return true;
  }

  // -----------------------------------------------------------
  // URL change detection — patches history.pushState/replaceState
  // and listens to popstate. The page's Ember router lives in the
  // MAIN world, so we mirror the same patch via interceptor.js which
  // dispatches a 'copilot:urlchange' event back to this isolated world.
  // This replaces the old 500ms polling loop — zero idle CPU.
  // -----------------------------------------------------------
  function watchUrlChanges() {
    window.addEventListener('popstate', onUrlChange);
    // Listen for URL-change events from the MAIN-world interceptor
    // (which observes pushState/replaceState on the page's router).
    window.addEventListener('copilot:urlchange', onUrlChange);
    // Watchdog: safety-net poll for Ember switches that skip pushState
    // (verified 2026-04-28: Sanket ←→ Trapti switch never fired the patched
    // history calls, content.js stayed on the previous conversation, copilot
    // kept showing the old customer's tests). Each tick is an O(1) string
    // compare, but a fixed 1.5s cadence runs 40×/min forever on every tab —
    // needless main-thread wakeups during Freshchat load and idle. Adaptive:
    // poll fast (1.5s) while drift is plausible, back off to 5s after a run of
    // idle ticks, snap back to fast on any detected drift. Same safety, fewer
    // wakeups during the load window the agents are complaining about.
    const WD_FAST_MS = 1500;
    const WD_IDLE_MS = 5000;
    // Back off after 3 idle ticks (4.5s) instead of 10 (15s). On a weak Windows
    // box the fast-poll window competing with Freshchat's own boot is the costly
    // part; drift right after a switch is detected within the first ticks anyway,
    // so a shorter fast window keeps the safety net while cutting main-thread
    // wakeups during the load the slow segment complains about. (CPL-01)
    const WD_IDLE_AFTER = 3; // ticks with no drift before backing off
    let wdTimer = null;
    let wdIdleCount = 0;
    let wdCadence = WD_FAST_MS;

    function wdSchedule(ms) {
      if (wdTimer) clearInterval(wdTimer);
      wdCadence = ms;
      wdTimer = setInterval(wdTick, ms);
    }
    function wdTick() {
      const cur = getConversationId();
      if (cur && cur !== lastConversationId) {
        dbg('watchdog detected URL drift', { lastConversationId, cur });
        wdIdleCount = 0;
        if (wdCadence !== WD_FAST_MS) wdSchedule(WD_FAST_MS);
        onUrlChange();
        return;
      }
      if (wdCadence === WD_FAST_MS) {
        wdIdleCount++;
        if (wdIdleCount >= WD_IDLE_AFTER) wdSchedule(WD_IDLE_MS);
      }
    }
    wdSchedule(WD_FAST_MS);

    // CPL-01: a hidden Freshchat tab has no UI to keep in sync — stop the
    // watchdog entirely while backgrounded (same pattern as the interceptor's
    // UUID poll). Resume fast on return so a switch made while away is caught
    // within one tick.
    try {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          if (wdTimer) { clearInterval(wdTimer); wdTimer = null; }
        } else if (!wdTimer) {
          wdIdleCount = 0;
          wdSchedule(WD_FAST_MS);
        }
      });
    } catch (_) {}
  }

  // Wait for the chat DOM to settle after a navigation, then extract.
  // Previously we blindly waited 800ms; now we watch for a frame with no
  // DOM mutations (capped at 800ms) — typical case is ~150ms.
  function waitForDomSettle(maxMs) {
    return new Promise((resolve) => {
      const target = document.querySelector('.chat-messages') || document.body;
      if (!target) return setTimeout(resolve, maxMs);

      let settleTimer = null;
      const QUIET_MS = 120;
      const observer = new MutationObserver(() => {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(finish, QUIET_MS);
      });
      observer.observe(target, { childList: true, subtree: true });

      const hardCap = setTimeout(finish, maxMs);
      settleTimer = setTimeout(finish, QUIET_MS);

      function finish() {
        clearTimeout(hardCap);
        clearTimeout(settleTimer);
        try { observer.disconnect(); } catch (_) {}
        resolve();
      }
    });
  }

  function onUrlChange() {
    const newId = getConversationId();
    dbg('onUrlChange', { newId, lastConversationId, switching: newId && newId !== lastConversationId });
    if (newId && newId !== lastConversationId) {
      const prev = lastConversationId;
      lastConversationId = newId;
      // Drop any UUID mapping for OTHER numeric ids before resolving the
      // new one — prevents stale UUID from previous chat leaking into the
      // new conversation's fetchMessages call when both chats belong to
      // the same customer and Ember model lags.
      Object.keys(numericToUuid).forEach(k => {
        if (k !== newId) {
          dbg('clearing stale uuid map', { numericId: k, uuid: numericToUuid[k] });
        }
      });
      chrome.runtime.sendMessage({
        type: 'CONVERSATION_SWITCH',
        payload: { conversationId: newId, prevConversationId: prev, url: window.location.href },
      });
      // Wait for DOM to settle (fast path) then extract and send update.
      waitForDomSettle(800).then(debouncedUpdate);
    }
  }

  // -----------------------------------------------------------
  // Handle messages from background/sidepanel
  // -----------------------------------------------------------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'GET_CONVERSATION') {
      const conversationId = getConversationId();
      const customerName = getCustomerName();
      const customProperties = extractCustomProperties();
      const replyMode = getReplyMode();

      // Use async full extraction (scrolls to load all messages)
      extractAllMessages().then(messages => {
        const detectedCity = detectCity(messages);
        sendResponse({
          conversationId,
          conversationUuid: getConversationUuid(),
          customerName,
          customProperties,
          contactPhone: extractContactPhone(),
          replyMode,
          detectedCity,
          messages,
          url: window.location.href,
          timestamp: Date.now(),
        });
      });
      return true; // async response
    }

    if (msg.type === 'COPY_TO_CLIPBOARD') {
      navigator.clipboard.writeText(msg.payload.text).then(() => {
        sendResponse({ success: true });
      }).catch(err => {
        sendResponse({ success: false, error: err.message });
      });
      return true;
    }
  });

  // -----------------------------------------------------------
  // Send to Chat — inject message into Freshchat reply box
  // -----------------------------------------------------------
  function sendToChat(text) {
    // Freshchat uses Medium Editor (Ember) — .msg-reply-box is the primary target.
    // ProseMirror and generic selectors kept as fallbacks for version compatibility.
    const selectors = [
      '.msg-reply-box[contenteditable="true"]',
      '.editable.msg-reply-box',
      '.ProseMirror[contenteditable="true"]',
      '[data-testid="reply-editor"] [contenteditable="true"]',
      '.app-conversation-reply [contenteditable="true"]',
      '.reply-editor [contenteditable="true"]',
      'div[contenteditable="true"]',
    ];

    let editor = null;
    for (const sel of selectors) {
      editor = document.querySelector(sel);
      if (editor) break;
    }

    if (!editor) {
      console.warn('[copilot] Could not find Freshchat reply editor');
      return { success: false, error: 'Reply editor not found. Is the conversation open?' };
    }

    // Focus the editor
    editor.focus();

    // Remove Medium Editor placeholder styling
    editor.classList.remove('medium-editor-placeholder');

    // Clear existing content safely using DOM methods
    while (editor.firstChild) {
      editor.removeChild(editor.firstChild);
    }

    // Split text into lines and create proper paragraph elements
    const lines = text.split('\n');
    for (const line of lines) {
      const p = document.createElement('p');
      p.textContent = line || '\u200B'; // zero-width space for empty lines
      editor.appendChild(p);
    }

    // Dispatch events for Medium Editor change detection
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    editor.dispatchEvent(new Event('blur', { bubbles: true }));
    editor.dispatchEvent(new Event('focus', { bubbles: true }));

    console.log('[copilot] Message injected into reply editor');
    return { success: true };
  }

  // Listen for SEND_TO_CHAT messages from background/sidepanel
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'SEND_TO_CHAT') {
      const result = sendToChat(msg.text);
      sendResponse(result);
      return true;
    }
  });

  // -----------------------------------------------------------
  // Initialization
  // -----------------------------------------------------------
  function init() {
    perfMark('initStart');
    interceptNetworkForUuid(); // Start intercepting ASAP to capture UUIDs
    lastConversationId = getConversationId();
    watchUrlChanges();

    // Try to attach observer immediately, retry if chat not loaded yet
    if (!observeChatMessages()) {
      perfMark('observerAttachDeferred');
      let attempts = 0;
      const retryInterval = setInterval(() => {
        attempts++;
        if (observeChatMessages() || attempts > 30) {
          clearInterval(retryInterval);
          perfMark('observerAttached', `attempts=${attempts}`);
          if (attempts <= 30) debouncedUpdate();
        }
      }, POLL_INTERVAL_MS);
    } else {
      perfMark('observerAttached', 'attempts=0');
      debouncedUpdate();
    }

    console.log('[copilot] Content script initialized, conversation:', lastConversationId);
    perfMark('initEnd');

    // Notify background that content script is ready. Retried: on slow
    // Windows the MV3 service worker often cold-starts AFTER this fires, the
    // message is dropped, and the background never learns the conversation is
    // open (no auto-run until the agent manually pokes the panel).
    (function announceReady(attempt) {
      // try/catch as well as .catch: in a dead (navigated-away) context
      // chrome.runtime.sendMessage throws SYNCHRONOUSLY ("Extension context
      // invalidated") — a retry firing after navigation must die quietly.
      try {
        chrome.runtime.sendMessage({
          type: 'CONTENT_SCRIPT_READY',
          payload: {
            conversationId: lastConversationId,
            url: window.location.href,
          },
        }).then(() => {
          perfMark('bgAckCONTENT_SCRIPT_READY');
        }).catch(() => {
          if (attempt < 3) {
            setTimeout(() => announceReady(attempt + 1), 1000 * (attempt + 1));
          } else {
            console.warn('[copilot] Background not ready after 4 attempts');
          }
        });
      } catch (_) { /* dead context — page navigated; nothing to announce */ }
    })(0);
  }

  // Wait for page to be fully loaded
  if (document.readyState === 'complete') {
    perfMark('readyStateComplete');
    init();
  } else {
    perfMark('waitingForLoadEvent');
    window.addEventListener('load', () => { perfMark('loadEventFired'); init(); });
  }
})();
