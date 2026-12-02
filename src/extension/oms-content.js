// =============================================================
// OMS Content Script — runs on oms.ops.example.org
//
// Scrapes booking data from the OMS form and sends to the
// Agent Copilot background script for validation against
// the optimizer recommendation.
//
// DOM selectors copied from the OMS Validator extension (battle-tested).
// =============================================================

(function () {
  'use strict';

  console.log('[copilot-oms] OMS content script loaded');

  function firstFieldValue(selectors) {
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      const value = node?.value ?? node?.textContent ?? node?.innerText;
      if (value && String(value).trim()) return String(value).trim();
    }
    return '';
  }

  function extractBookingData() {
    // Request ID + Order ID from URL: /request/BLR1000671/order/ORD1000943
    let requestId = '';
    let orderId = '';
    const reqMatch = window.location.href.match(/\/request\/([A-Za-z0-9]+)/);
    const orderMatch = window.location.href.match(/\/order\/([A-Za-z0-9]+)/);
    if (reqMatch) requestId = reqMatch[1];
    if (orderMatch) orderId = orderMatch[1];

    // Patient details
    const name = document.querySelector('#patientName')?.value?.trim() || 'Unknown';
    const contact = document.querySelector('#patientNumber')?.value?.trim() || '';
    const age = document.querySelector('.age-input')?.value?.trim() || '';
    const gender = document.querySelector('#patientGender .Select__single-value')?.innerText?.trim() || '';
    // Collection address is part of the actual OMS booking state. Explicit
    // selectors first; broad name/data-testid fallbacks tolerate React form
    // revisions while staying scoped to address/pincode-labelled controls.
    const address = firstFieldValue([
      '#patientAddress', '#collectionAddress', '#address',
      'textarea[name="address"]', 'textarea[name*="address" i]',
      'input[name="address"]', 'input[name*="address" i]',
      '[data-testid*="address" i] textarea', '[data-testid*="address" i] input',
    ]);
    const pincode = firstFieldValue([
      '#patientPincode', '#collectionPincode', '#pincode', '#pinCode',
      'input[name="pincode"]', 'input[name*="pincode" i]', 'input[name*="postal" i]',
      '[data-testid*="pincode" i] input', '[data-testid*="postal" i] input',
    ]).match(/\b\d{6}\b/)?.[0] || address.match(/\b\d{6}\b/)?.[0] || '';

    // Amount
    const amount = document.querySelector('.amount')?.innerText?.trim() || '';

    // Packages with sub-tests
    const packages = [];
    document.querySelectorAll('.packaged-items').forEach(pkg => {
      const packageName = pkg.querySelector('.packaged-items-name')?.innerText.trim() || 'Package';
      const tests = [];
      pkg.querySelectorAll('.test-item__input input[value]').forEach(input => {
        const val = input.getAttribute('value');
        if (val && val.trim() && val !== 'on') {
          tests.push(val.trim());
        }
      });
      if (tests.length) {
        packages.push({ name: packageName, tests });
      }
    });

    // Individual tests (not inside packages, not deleted)
    const individualTests = [];
    document.querySelectorAll('.test-item-container').forEach(test => {
      if (test.closest('.packaged-items')) return;
      if (test.classList.contains('deleted')) return;
      const input = test.querySelector('.test-item__input input[value]');
      const val = input?.getAttribute('value');
      if (val && val.trim() && val !== 'on') {
        individualTests.push(val.trim());
      }
    });

    return { name, contact, age, gender, address, pincode, amount, packages, individualTests, requestId, orderId };
  }

  // ── Auto-send: push booking state to the copilot whenever the OMS form
  //    changes (slim-v2). The manual button remains as a fallback, but
  //    interception must not depend on the agent remembering to click —
  //    the unclicked path was a zero-interception hole for DPMO #22/#23.
  let lastSentHash = '';
  let inFlightHash = '';
  let queuedAutoSend = null;
  let retryHash = '';
  let retryCount = 0;
  let exhaustedHash = '';
  let retryTimer = null;
  let ackTimer = null;
  let inFlightAttempt = 0;
  let nextAttempt = 0;
  let autoTimer = null;
  const MAX_AUTO_RETRIES = 3;
  const AUTO_ACK_TIMEOUT_MS = 20_000;

  function bookingHash(d) {
    const contact = String(d.contact || '').replace(/\D/g, '').slice(-10);
    return [d.name, contact, d.age, d.gender, d.address, d.pincode, d.amount,
      d.packages.map(p => p.name + ':' + p.tests.join(',')).join('|'),
      d.individualTests.join('|'), d.requestId, d.orderId].join('~');
  }

  function clearRetryState(hash) {
    if (hash && retryHash && retryHash !== hash) return;
    retryHash = '';
    retryCount = 0;
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function flushQueuedAutoSend() {
    const queued = queuedAutoSend;
    queuedAutoSend = null;
    if (!queued || queued.hash === lastSentHash || queued.hash === exhaustedHash) return;
    sendAutoBooking(queued.data, queued.hash);
  }

  function scheduleAutoRetry(hash) {
    if (hash !== retryHash) {
      clearRetryState();
      retryHash = hash;
      retryCount = 0;
    }
    if (retryCount >= MAX_AUTO_RETRIES) {
      exhaustedHash = hash;
      clearRetryState(hash);
      return;
    }
    retryCount += 1;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      autoSend();
    }, 1000 * (2 ** (retryCount - 1)));
  }

  function sendAutoBooking(data, hash) {
    if (inFlightHash || hash === lastSentHash || hash === exhaustedHash) return;
    if (retryHash && retryHash !== hash) clearRetryState();
    inFlightHash = hash;
    const attempt = ++nextAttempt;
    inFlightAttempt = attempt;
    data.auto = true;

    const finishAttempt = (failed) => {
      // The acknowledgement watchdog may already have advanced to a retry.
      // A late callback from that old attempt must not mutate current state.
      if (inFlightAttempt !== attempt) return;
      inFlightAttempt = 0;
      inFlightHash = '';
      clearTimeout(ackTimer);
      ackTimer = null;
      if (!failed) {
        lastSentHash = hash;
        exhaustedHash = '';
        clearRetryState(hash);
        flushQueuedAutoSend();
        return;
      }
      // A newer form state supersedes this failed attempt. Send only the latest
      // snapshot; never let an old callback cancel or overwrite its retry.
      if (queuedAutoSend && queuedAutoSend.hash !== hash) {
        clearRetryState(hash);
        flushQueuedAutoSend();
        return;
      }
      scheduleAutoRetry(hash);
    };

    ackTimer = setTimeout(() => finishAttempt(true), AUTO_ACK_TIMEOUT_MS);
    try {
      chrome.runtime.sendMessage({ type: 'OMS_BOOKING', payload: data }, (resp) => {
        const runtimeError = chrome.runtime.lastError;
        finishAttempt(Boolean(runtimeError) || !resp?.ok);
      });
    } catch (_) {
      finishAttempt(true);
    }
  }

  function autoSend() {
    const data = extractBookingData();
    // Skip empty scrapes (form not rendered yet) and unchanged/exhausted state.
    if (!data.packages.length && !data.individualTests.length && data.name === 'Unknown') return;
    const hash = bookingHash(data);
    if (inFlightHash) {
      // Queue exactly the latest unsatisfied form state. If the form reverts to
      // the in-flight/already-acked state, discard a now-stale queued snapshot.
      queuedAutoSend = (hash !== inFlightHash && hash !== lastSentHash && hash !== exhaustedHash)
        ? { data, hash }
        : null;
      return;
    }
    if (hash === lastSentHash || hash === exhaustedHash) return;
    sendAutoBooking(data, hash);
  }

  function startAutoWatch() {
    if (startAutoWatch.started) return;
    startAutoWatch.started = true;
    const observer = new MutationObserver(() => {
      clearTimeout(autoTimer);
      autoTimer = setTimeout(autoSend, 2000); // debounce: settle after edits
    });
    observer.observe(document.body, { childList: true, subtree: true });
    // Initial push once the React form has rendered
    setTimeout(autoSend, 2500);

    // Final flush at the moment that matters: agent pressing a confirm/
    // book/save/submit button. Capture phase so we scrape BEFORE React
    // mutates the form away. We can't know "finished" otherwise — the
    // continuous sends cover during-booking, this covers the last state.
    document.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('button, [role="button"], input[type="submit"]');
      if (!btn) return;
      const label = (btn.innerText || btn.value || '').trim().toLowerCase();
      if (/confirm|book|save|submit|place order|proceed/.test(label)) {
        clearTimeout(autoTimer);
        autoSend();
      }
    }, true);
  }

  function createButton() {
    if (document.getElementById('copilot-oms-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'copilot-oms-btn';
    btn.innerText = 'Send to Optimizer';

    Object.assign(btn.style, {
      position: 'fixed',
      bottom: '20px',
      right: '20px',
      zIndex: 999999,
      padding: '10px 15px',
      background: '#ff6b00',
      color: '#fff',
      border: 'none',
      borderRadius: '8px',
      cursor: 'pointer',
      fontSize: '14px',
      fontWeight: '600',
      boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
    });

    btn.onclick = () => {
      const data = extractBookingData();
      console.log('[copilot-oms] Extracted booking data:', data);

      chrome.runtime.sendMessage({
        type: 'OMS_BOOKING',
        payload: data,
      }, (resp) => {
        if (resp?.ok) {
          btn.innerText = 'Sent ✅';
          btn.style.background = '#28a745';
        } else {
          btn.innerText = 'Sent (no active chat)';
          btn.style.background = '#6c757d';
        }
        setTimeout(() => {
          btn.innerText = 'Send to Optimizer';
          btn.style.background = '#ff6b00';
        }, 3000);
      });
    };

    document.body.appendChild(btn);
  }

  // Wait for OMS page to load fully (React app takes a moment)
  window.addEventListener('load', () => {
    setTimeout(createButton, 1500);
    startAutoWatch();
  });

  // Also try immediately in case page is already loaded
  if (document.readyState === 'complete') {
    setTimeout(createButton, 1500);
    startAutoWatch();
  }
})();
