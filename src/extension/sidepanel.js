// =============================================================
// Support AI Agent Copilot — Side Panel v3.2
//
// Workflow-ordered information hierarchy:
// 1. Customer name + controls
// 2. Patient tabs (multi-patient) + demographics
// 3. Media nudge (voice/image → ask to type)
// 4. Detected tests + unresolved
// 5. Customer message + SEND SUMMARY
// 6. Book These (optimizer results)
// 7. OMS Booking Check
// 9. Messages (conversation)
// 10. Outcome + extras
// =============================================================

(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const API_BASE = 'http://localhost:3002';

  // --- DOM refs ---
  const statusDot = $('#statusDot');
  const customerNameEl = $('#customerName');
  const convIdEl = $('#convId');
  const replyModeEl = $('#replyMode');
  const citySelect = $('#citySelect');
  const btnOptimize = $('#btnOptimize');
  const btnCopyOMS = $('#btnCopyOMS');
  const loadingEl = $('#loading');
  const resultsEl = $('#results');
  const emptyState = $('#emptyState');
  const totalPriceEl = $('#totalPrice');
  const savingsEl = $('#savings');
  const qualityBody = $('#qualityBody');
  const selectedBody = $('#selectedBody');
  const selectedCountEl = $('#selectedCount');
  const methodOptionsSection = $('#methodOptionsSection');
  const methodOptionsBody = $('#methodOptionsBody');
  const methodOptionsCountEl = $('#methodOptionsCount');
  const coveredSection = $('#coveredSection');
  const coveredBody = $('#coveredBody');
  const coveredCountEl = $('#coveredCount');
  const unavailableSection = $('#unavailableSection');
  const unavailableBody = $('#unavailableBody');
  const unavailableCountEl = $('#unavailableCount');
  const unmatchedSection = $('#unmatchedSection');
  const unmatchedBody = $('#unmatchedBody');
  const unmatchedCountEl = $('#unmatchedCount');
  const demographicsSection = $('#demographicsSection');
  const demographicsBody = $('#demographicsBody');
  const outcomeReason = $('#outcomeReason');
  const outcomeReasonSelect = $('#outcomeReasonSelect');
  const btnSubmitOutcome = $('#btnSubmitOutcome');
  const outcomeConfirm = $('#outcomeConfirm');
  const propsSection = $('#propsSection');
  const propsBody = $('#propsBody');
  const msgCountEl = $('#msgCount');
  const msgBody = $('#msgBody');

  // OMS clear button
  const btnClearOms = $('#btnClearOms');

  // Critical strip (sticky warning aggregate — audit 2026-06-12 §4)
  const critStrip = $('#critStrip');
  const critText = $('#critText');
  const critAckBtn = $('#critAckBtn');
  // convId → signature of the warning set the agent acknowledged. A new or
  // changed warning produces a new signature and re-arms the strip.
  const warnAck = new Map();

  // Patient tabs
  const patientTabsSection = $('#patientTabsSection');
  const patientTabsBar = $('#patientTabsBar');

  // Patient demographics in customer message
  const patientDemographicsPreview = $('#patientDemographicsPreview');

  let currentState = null;
  let currentConversationId = null;
  // Agent identity (from background AUTH_STATUS). Sent in /optimize bodies because
  // the SameSite=Lax auth cookie is stripped on the extension's cross-site fetch,
  // so the server's JWT path sees no user — body agentEmail is the fallback the
  // server trusts when no valid cookie. Without this, optimize-log is ~99%
  // anonymous and per-agent reporting is blind.
  let currentAgentEmail = null;
  let activePatientIdx = 0; // Track which patient tab is selected

  // --- Notepad (agent free-text test entry) ---
  // Per-conversation map: convId → { text: string, applied: bool }
  // Persisted in chrome.storage.local under key `notepad_${convId}` so it
  // survives sidepanel close, OMS navigation, and service-worker restarts.
  const notepadInput = $('#notepadInput');
  const btnNotepadOptimize = $('#btnNotepadOptimize');
  const btnNotepadClear = $('#btnNotepadClear');
  const notepadStatusEl = $('#notepadStatus');
  const notepadCountEl = $('#notepadCount');
  const hdrVersionEl = $('#hdrVersion');
  // Per-convo: have we already applied the notepad on top of the latest LLM
  // pipeline result? If yes, when a fresh OPTIMIZE_COMPLETE arrives (e.g. new
  // chat msg triggered the auto pipeline), we transparently re-merge so the
  // notepad-added tests don't disappear under the agent.
  const notepadApplied = new Map();

  // --- Safe DOM helpers (no innerHTML) ---
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  // replaceChildren() empties the node in ONE layout pass; the old
  // while/removeChild loop forced a reflow per child — on a weak Windows box a
  // 200-node clear was ~200 reflows (~1.5s). Called before every render. (CPL-01)
  function clear(c) { if (c) c.replaceChildren(); }

  function setConnected(on) { statusDot.className = 'status-dot' + (on ? ' connected' : ''); }

  function updateContext(state) {
    if (!state) return;
    customerNameEl.textContent = state.customerName || 'Unknown';
    convIdEl.textContent = state.conversationId ? '#' + state.conversationId.slice(-6) : '\u2014';
    const mode = state.replyMode || 'reply';
    replyModeEl.textContent = mode === 'private-note' ? 'Note' : 'Reply';
    replyModeEl.className = 'ctx-mode ' + mode;
    const city = state.detectedCity || state.city;
    if (city && city !== '' && citySelect.value !== city) citySelect.value = city;
  }

  function updateOptimizeButtonState() {
    const hasCity = citySelect.value && citySelect.value !== '';
    if (btnOptimize.disabled !== !hasCity) {
      btnOptimize.disabled = !hasCity;
      btnOptimize.style.opacity = hasCity ? '1' : '0.5';
      btnOptimize.style.cursor = hasCity ? 'pointer' : 'not-allowed';
      btnOptimize.title = hasCity ? 'Run optimizer' : 'Select a city to continue';
    }
  }

  // --- ALERTS: Customer-named package bonus warnings ---
  // The optimizer bypasses the 20% bonus rule for packages the customer
  // explicitly named. When a bypassed package has a high bonus % (>30 single
  // or >30 combined across stacked requested packages), the server attaches
  // a warning so the agent can confirm with the customer instead of silently
  // shipping unwanted extras.
  function renderNamedPackageWarnings(warnings) {
    const section = document.getElementById('namedPackageWarningSection');
    const body = document.getElementById('namedPackageWarningBody');
    if (!section || !body) return;
    if (!warnings || !warnings.length) {
      section.style.display = 'none';
      return;
    }
    section.style.display = '';
    clear(body);
    warnings.forEach(msg => {
      const card = el('div', 'alert alert--yellow');
      card.appendChild(el('span', 'alert-icon', '\u26A0\uFE0F'));
      const text = el('div', 'alert-text');
      text.appendChild(el('strong', '', 'Confirm extras with customer'));
      const detail = el('div', '');
      detail.textContent = msg;
      detail.style.cssText = 'font-size:10px;margin-top:2px;opacity:0.9;';
      text.appendChild(detail);
      card.appendChild(text);
      body.appendChild(card);
    });
  }

  // --- ALERTS: Demographics ---
  function renderDemographics(demographics, warnings, patients) {
    const hasPatients = patients && patients.length > 0;
    const hasDemographics = demographics && demographics.source !== 'unknown';
    const hasWarnings = warnings && warnings.length > 0;
    if (!hasDemographics && !hasWarnings && !hasPatients) {
      demographicsSection.style.display = 'none'; return;
    }
    demographicsSection.style.display = '';
    clear(demographicsBody);

    // Show patient info from LLM extraction
    if (hasPatients) {
      patients.forEach((p, i) => {
        const parts = [];
        if (p.name) parts.push(p.name);
        if (p.gender) parts.push(p.gender);
        if (p.age) parts.push(p.age + ' yrs');
        if (p.phone) parts.push(p.phone);
        if (p.address) parts.push(p.address);
        const label = patients.length > 1 ? 'Patient ' + (i + 1) + ': ' : '';
        const div = el('div', 'alert alert--blue');
        div.appendChild(el('span', 'alert-icon', '\uD83D\uDC64'));
        div.appendChild(el('div', 'alert-text', label + parts.join(' \u2022 ')));
        demographicsBody.appendChild(div);
        // Show tests per patient if multiple patients
        if (patients.length > 1) {
          const tests = [...(p.confirmed_tests || []), ...(p.enquiry_tests || [])];
          if (tests.length > 0) {
            const testDiv = el('div', 'alert alert--blue');
            testDiv.style.cssText = 'margin-top:2px;padding:4px 8px;font-size:11px;';
            testDiv.textContent = 'Tests: ' + tests.join(', ');
            demographicsBody.appendChild(testDiv);
          }
        }
      });
    } else if (hasDemographics) {
      const parts = [];
      if (demographics.gender) parts.push(demographics.gender.charAt(0).toUpperCase() + demographics.gender.slice(1));
      if (demographics.age) parts.push(demographics.age + ' yrs');
      const div = el('div', 'alert alert--blue');
      div.appendChild(el('span', 'alert-icon', '\uD83D\uDC64'));
      div.appendChild(el('div', 'alert-text', parts.join(' \u2022 ') + ' (' + demographics.source + ')'));
      demographicsBody.appendChild(div);
    }

    if (hasWarnings) warnings.forEach(w => {
      const cls = w.severity === 'error' ? 'alert alert--red' : 'alert alert--yellow';
      const icon = w.severity === 'error' ? '\u26D4' : '\u26A0\uFE0F';
      const div = el('div', cls);
      div.appendChild(el('span', 'alert-icon', icon));
      div.appendChild(el('div', 'alert-text', w.issue));
      demographicsBody.appendChild(div);
    });
  }

  // --- MEDIA NUDGE ---
  const mediaSection = $('#mediaSection');
  const mediaBody = $('#mediaBody');

  function renderMedia(media, loading) {
    clear(mediaBody);
    if (loading) {
      mediaSection.style.display = '';
      const msg = el('div', 'alert alert--blue');
      msg.appendChild(el('span', 'alert-icon', '\u23F3'));
      msg.appendChild(el('div', 'alert-text', 'Checking for voice/image attachments...'));
      mediaBody.appendChild(msg);
      return;
    }
    if (!media || !media.length) {
      mediaSection.style.display = 'none';
      return;
    }
    // Show nudge: voice/image detected, ask customer to type tests
    mediaSection.style.display = '';
    const hasVoice = media.some(m => m.type === 'voice');
    const hasImage = media.some(m => m.type === 'image');
    const types = [hasVoice ? 'voice message' : '', hasImage ? 'prescription image' : ''].filter(Boolean).join(' and ');

    const nudge = el('div', 'alert alert--yellow');
    nudge.appendChild(el('span', 'alert-icon', '\u26A0\uFE0F'));
    const nudgeText = el('div', 'alert-text');
    nudgeText.appendChild(el('strong', '', types.charAt(0).toUpperCase() + types.slice(1) + ' detected'));
    const detail = el('div', '');
    detail.textContent = 'Please type the test names from the ' + types + ' into the chat so the optimizer can pick them up.';
    detail.style.cssText = 'font-size:10px;margin-top:2px;opacity:0.9;';
    nudgeText.appendChild(detail);
    nudge.appendChild(nudgeText);
    mediaBody.appendChild(nudge);
  }

  // --- PATIENT TABS (multi-patient) ---
  function renderPatientTabs(perPatientResults) {
    if (!perPatientResults || perPatientResults.length <= 1) {
      patientTabsSection.style.display = 'none';
      activePatientIdx = 0;
      return;
    }
    patientTabsSection.style.display = '';
    clear(patientTabsBar);

    perPatientResults.forEach((pr, idx) => {
      const patient = pr.patient || {};
      const ptResult = pr.result || {};
      const name = patient.name || 'Patient ' + (idx + 1);
      const label = name + ' (\u20B9' + (ptResult.cartTotal || 0).toLocaleString('en-IN') + ')';
      const tab = el('button', '', label);
      tab.title = 'Switch to ' + name + '\u2019s cart and details. Notepad lines without a name prefix go to the active patient.';
      tab.style.cssText = 'flex:1;padding:8px 6px;border:none;border-radius:5px;cursor:pointer;font-family:var(--font-data);font-size:11px;font-weight:700;transition:all 0.15s;';
      tab.style.background = idx === activePatientIdx ? 'var(--orange)' : 'var(--bg-3)';
      tab.style.color = idx === activePatientIdx ? '#fff' : 'var(--t2)';

      tab.addEventListener('click', () => {
        activePatientIdx = idx;
        // Re-render everything for selected patient
        renderPatientTabs(perPatientResults);
        renderResults(currentState.optimizeResult, perPatientResults);
      });

      patientTabsBar.appendChild(tab);
    });
  }

  // --- Patient demographics above customer message ---
  function renderPatientDemographicsPreview() {
    clear(patientDemographicsPreview);
    const patients = currentState?.patients || [];
    const perPatient = currentState?.perPatientResults || [];

    // Determine which patient(s) to show
    let patientsToShow = [];
    if (perPatient.length > 1) {
      // Multi-patient: show selected patient
      const pr = perPatient[activePatientIdx];
      if (pr?.patient) patientsToShow = [pr.patient];
    } else if (patients.length > 0) {
      patientsToShow = patients;
    }

    if (!patientsToShow.length) return;

    patientsToShow.forEach(p => {
      const row = el('div', '');
      row.style.cssText = 'padding:4px 8px;background:var(--bg-2);border-radius:4px;margin-bottom:4px;font-size:11px;border-left:2px solid var(--blue);';
      const parts = [];
      if (p.name) parts.push(p.name);
      if (p.gender) parts.push(p.gender);
      if (p.age) parts.push(p.age + ' yrs');
      if (p.phone) parts.push(p.phone);
      if (p.address) parts.push(p.address);
      row.appendChild(el('span', '', '\uD83D\uDC64 ' + parts.join(' \u2022 ')));
      patientDemographicsPreview.appendChild(row);
    });
  }

  // --- OPTIMIZER RESULTS ---
  function renderResults(api, perPatientResults) {
    if (!api || api.error) {
      resultsEl.style.display = 'none';
      if (api?.error) showError(api.error);
      return;
    }
    resultsEl.style.display = '';
    emptyState.style.display = 'none';

    // Per-patient tabs (if multiple patients)
    const hasMultiPatient = perPatientResults && perPatientResults.length > 1;

    // Render patient tabs at top
    renderPatientTabs(perPatientResults);

    if (hasMultiPatient) {
      // Show selected patient's results
      const pr = perPatientResults[activePatientIdx] || perPatientResults[0];
      const ptResult = pr.result || {};
      const ptItems = ptResult.result?.items || [];

      // Show combined total in totals bar — use grandTotal (subtotal + ₹150 collection when cart < ₹350)
      // so the header matches the customer-facing total. Fallback to cartTotal for backward compat.
      const combinedTotal = perPatientResults.reduce((sum, p) => sum + (p.result?.grandTotal ?? p.result?.cartTotal ?? 0), 0);
      totalPriceEl.textContent = '\u20B9' + combinedTotal.toLocaleString('en-IN');
      savingsEl.textContent = perPatientResults.length + ' patients \u2022 showing: ' + (pr.patient?.name || 'Patient ' + (activePatientIdx + 1));

      selectedCountEl.textContent = ptItems.length;
      clear(selectedBody);

      // Patient info line
      const patient = pr.patient || {};
      const infoLine = el('div', '');
      infoLine.style.cssText = 'padding:6px 10px;font-size:10px;color:var(--t2);display:flex;justify-content:space-between;align-items:center;';
      const details = [];
      if (patient.name) details.push(patient.name);
      if (patient.age) details.push(patient.age + ' yrs');
      if (patient.gender) details.push(patient.gender);
      if (patient.phone) details.push(patient.phone);
      infoLine.appendChild(el('span', '', '\uD83D\uDC64 ' + details.join(' \u2022 ')));
      // Copy all button
      const copyAll = el('button', '', 'COPY ALL');
      copyAll.style.cssText = 'background:var(--bg-3);border:1px solid var(--border);border-radius:4px;color:var(--t2);font-size:9px;font-weight:600;padding:3px 8px;cursor:pointer;';
      const allNames = ptItems.map(i => i.name).join('\n');
      const copyText = (patient.name || 'Patient ' + (activePatientIdx + 1)) + '\n' + allNames;
      copyAll.addEventListener('click', (e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(copyText).then(() => {
          copyAll.textContent = '\u2713 COPIED';
          setTimeout(() => { copyAll.textContent = 'COPY ALL'; }, 1500);
        });
      });
      infoLine.appendChild(copyAll);
      selectedBody.appendChild(infoLine);

      renderBookItems(ptItems, selectedBody);

      // Use selected patient's api for sections — pass patient context so
      // Rule 3 pick handler knows which patient's tests to rewrite
      renderResultSections(ptResult, { isMultiPatient: true, patientIdx: activePatientIdx });
    } else {
      // Prefer grandTotal (subtotal + ₹150 home-collection charge for carts < ₹350)
      // so the header matches the customer-facing total. Fallback for older payloads.
      const displayTotal = (api.grandTotal ?? api.cartTotal) || 0;
      totalPriceEl.textContent = '\u20B9' + displayTotal.toLocaleString('en-IN');
      const saved = api.savedAmount || 0;
      const chargeNote = (api.collectionCharge || 0) > 0
        ? '+ \u20B9' + api.collectionCharge.toLocaleString('en-IN') + ' collection'
        : '';
      const savedNote = saved > 0 ? 'Save \u20B9' + saved.toLocaleString('en-IN') : '';
      savingsEl.textContent = [chargeNote, savedNote].filter(Boolean).join(' \u2022 ');

      const items = api.result?.items || [];
      selectedCountEl.textContent = items.length;
      clear(selectedBody);
      renderBookItems(items, selectedBody);
      renderResultSections(api);
    }
  }

  // CHOOSE METHOD — Rule 3: render methodology-neutral variants
  function renderMethodOptions(methodOptions, patientContext) {
    clear(methodOptionsBody);
    if (!methodOptions || methodOptions.length === 0) {
      methodOptionsSection.style.display = 'none';
      return;
    }
    methodOptionsSection.style.display = '';
    methodOptionsCountEl.textContent = methodOptions.length;

    methodOptions.forEach(mo => {
      const group = el('div', '');
      group.style.cssText = 'padding:8px 10px;border-bottom:1px solid var(--border);';

      const head = el('div', '');
      head.style.cssText = 'font-size:11px;font-weight:700;color:var(--t1);margin-bottom:4px;';
      head.textContent = mo.canonical;
      group.appendChild(head);

      const sub = el('div', '');
      sub.style.cssText = 'font-size:10px;color:var(--t3);margin-bottom:6px;';
      sub.textContent = 'Ask customer which method they want, then click to add:';
      group.appendChild(sub);

      mo.variants.forEach(v => {
        const btn = el('button', '');
        btn.style.cssText = 'display:flex;justify-content:space-between;align-items:center;width:100%;background:var(--bg-2);border:1px solid var(--border);border-radius:4px;padding:6px 8px;margin-bottom:4px;cursor:pointer;text-align:left;font-size:11px;color:var(--t1);transition:background 0.15s;';
        btn.onmouseover = () => { btn.style.background = 'var(--bg-3)'; };
        btn.onmouseout = () => { btn.style.background = 'var(--bg-2)'; };

        const name = el('span', '');
        name.textContent = v.name;
        btn.appendChild(name);

        const price = el('span', '');
        price.style.cssText = 'font-weight:700;color:var(--orange);';
        price.textContent = '\u20B9' + v.price;
        btn.appendChild(price);

        btn.addEventListener('click', () => pickMethodVariant(mo, v, btn, patientContext));
        group.appendChild(btn);
      });

      methodOptionsBody.appendChild(group);
    });
  }

  // Pick handler: replace the neutral input with the picked variant's
  // full canonical name, then POST /api/optimize to get a fresh result.
  // SEND SUMMARY reads the customerMessage from this fresh result, so
  // finalized picks flow through to the customer automatically.
  //
  // Single-patient mode : reads currentState.extracted, updates currentState.optimizeResult
  // Multi-patient mode  : reads perPatientResults[idx].patient.tests, updates that patient's .result
  async function pickMethodVariant(methodOption, variant, btnEl, patientContext) {
    const isMulti = !!(patientContext && patientContext.isMultiPatient);
    let origTests, gender, city;

    if (isMulti) {
      const pr = currentState?.perPatientResults?.[patientContext.patientIdx];
      if (!pr) {
        showError('Cannot pick method — patient context lost');
        return;
      }
      origTests = (pr.patient?.tests || []).slice();
      gender = pr.patient?.gender;
      city = pr.result?.city || citySelect.value || currentState?.city;
    } else {
      origTests = (currentState?.extracted || []).slice();
      gender = currentState?.patientGender;
      city = citySelect.value || currentState?.city;
    }

    if (!city || city === '') {
      showError('Select a city to pick method');
      return;
    }

    if (origTests.length === 0) {
      showError('Cannot pick method — no extracted tests in state');
      return;
    }

    // Replace the neutral input name with the picked variant name
    const idx = origTests.findIndex(t =>
      t.toLowerCase() === methodOption.input.toLowerCase(),
    );
    if (idx >= 0) {
      origTests[idx] = variant.name;
    } else {
      // Input not found in extracted list (e.g., resolved from canonical only)
      origTests.push(variant.name);
    }

    // Visual loading state on button
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.style.opacity = '0.6';
      btnEl.textContent = 'Adding ' + variant.name + '...';
    }

    try {
      const resp = await fetch(API_BASE + '/api/optimize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          tests: origTests,
          city,
          gender,
          phone: currentState?.phone || null,
          conversationId: currentConversationId,
          agentEmail: currentAgentEmail,
        }),
      });
      if (!resp.ok) throw new Error('optimize failed: ' + resp.status);
      const fresh = await resp.json();

      if (isMulti) {
        // Update only this patient's entry; other patients stay untouched
        const pr = currentState.perPatientResults[patientContext.patientIdx];
        pr.result = fresh;
        if (pr.patient) pr.patient.tests = origTests;
      } else {
        currentState.optimizeResult = fresh;
        currentState.extracted = origTests;
      }

      // Re-render — passes perPatientResults to preserve multi-patient tabs
      renderResults(
        currentState.optimizeResult,
        currentState.perPatientResults,
      );
    } catch (err) {
      console.error('[pickMethodVariant] failed:', err);
      showError('Failed to pick method: ' + (err.message || err));
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.style.opacity = '1';
        btnEl.textContent = variant.name;
      }
    }
  }

  // Quality chips
  function renderQualityChips(api) {
    clear(qualityBody);
    if (api.quality) {
      const q = api.quality;
      if (q.resolutionRate != null) {
        const c = q.resolutionRate >= 95 ? 'green' : q.resolutionRate >= 80 ? 'yellow' : 'red';
        const chip = el('span', 'metric', q.resolvedCount + '/' + q.inputCount + ' resolved');
        chip.style.background = 'var(--' + c + '-dim)';
        chip.style.color = 'var(--' + c + ')';
        qualityBody.appendChild(chip);
      }
      if (q.usedGreedy) {
        const chip = el('span', 'metric', 'OPTIMIZED');
        chip.style.background = 'var(--green-dim)';
        chip.style.color = 'var(--green)';
        qualityBody.appendChild(chip);
      }
    }
  }

  // Render individual book items into a container
  function renderBookItems(items, container) {
    items.forEach(item => {
      const card = el('div', 'card' + (item.matchType === 'package' ? ' card--blue' : ''));
      card.style.cursor = 'pointer';
      card.title = 'Click to copy';
      const row = el('div', 'card-row');
      row.appendChild(el('span', 'card-name', item.name || 'Unknown'));
      row.appendChild(el('span', 'card-price', '\u20B9' + (item.price || 0).toLocaleString('en-IN')));
      card.appendChild(row);
      const tags = el('div', 'card-tags');
      tags.appendChild(el('span', 'tag ' + (item.matchType === 'package' ? 'tag-pkg' : 'tag-test'), item.matchType === 'package' ? 'PKG' : 'TEST'));
      if (item.bonusPercent > 0) tags.appendChild(el('span', 'tag tag-bonus', item.bonusPercent + '% bonus'));
      const cpBtn = el('span', 'tag', '\u2398 COPY');
      cpBtn.style.cssText = 'cursor:pointer;background:var(--bg-3);color:var(--t2);font-size:9px;';
      tags.appendChild(cpBtn);
      card.appendChild(tags);
      card.addEventListener('click', () => {
        navigator.clipboard.writeText(item.name).then(() => {
          cpBtn.textContent = '\u2713 COPIED';
          cpBtn.style.color = 'var(--green)';
          setTimeout(() => { cpBtn.textContent = '\u2398 COPY'; cpBtn.style.color = 'var(--t2)'; }, 1500);
        });
      });
      container.appendChild(card);
    });
  }

  // --- REMAINING RESULT SECTIONS ---
  function renderResultSections(api, patientContext) {
    // Quality chips
    renderQualityChips(api);

    // CHOOSE METHOD — Rule 3 methodology clarification
    renderMethodOptions(api.methodOptions || [], patientContext);

    // ALREADY INCLUDED
    clear(coveredBody);
    const covered = api.coveredByOther || [];
    coveredSection.style.display = covered.length > 0 ? '' : 'none';
    coveredCountEl.textContent = covered.length;
    covered.forEach(c => {
      const card = el('div', 'card card--green');
      card.appendChild(el('span', 'card-name', c.requested));
      const meta = el('div', 'card-meta', '\u2192 ' + c.matchedAs + ' \u2022 in ' + c.includedIn);
      meta.style.color = 'var(--green)';
      card.appendChild(meta);
      coveredBody.appendChild(card);
    });

    // NOT AVAILABLE
    clear(unavailableBody);
    const unavail = api.unavailableTests || [];
    unavailableSection.style.display = unavail.length > 0 ? '' : 'none';
    unavailableCountEl.textContent = unavail.length;
    unavail.forEach(t => {
      const card = el('div', 'card card--red');
      card.appendChild(el('span', 'card-name', t.originalName || t.name));
      card.appendChild(el('div', 'card-meta', t.reason === 'not_found' ? 'Not in catalog' : 'Not available in city'));
      unavailableBody.appendChild(card);
    });

    // UNMATCHED (now standalone section outside results div)
    clear(unmatchedBody);
    const unresolved = (api.resolved || []).filter(r => !r.resolved);
    const allUnmatched = [...unresolved.map(r => r.input), ...(api.result?.uncoveredParams || [])];
    unmatchedSection.style.display = allUnmatched.length > 0 ? '' : 'none';
    unmatchedCountEl.textContent = allUnmatched.length;
    allUnmatched.forEach(t => {
      const card = el('div', 'card card--red');
      const n = el('span', 'card-name', t);
      n.style.color = 'var(--red)';
      card.appendChild(n);
      unmatchedBody.appendChild(card);
    });

    // Customer message preview (combined L2+L3)
    const cmSection = $('#customerMessageSection');
    const cmPreview = $('#customerMessagePreview');
    const combinedMsg = buildCombinedMessage();
    if (combinedMsg && cmSection && cmPreview) {
      renderPatientDemographicsPreview();
      cmPreview.textContent = combinedMsg;
      cmSection.style.display = '';
    } else if (cmSection) {
      cmSection.style.display = 'none';
    }

  }

  // --- OMS Booking Validation ---
  let lastOmsCheckSig = '';
  function renderOmsValidation(omsBooking, optimizeResult) {
    const section = $('#omsValidationSection');
    const body = $('#omsValidationBody');
    const badge = $('#omsValidationBadge');
    const head = section?.querySelector('.sec-head');
    if (!section || !body) return;

    section.style.display = ''; // Always visible
    clear(body);

    // A verdict belongs to one OMS request only. Background clears stale state,
    // but the side panel can briefly render an older broadcast while the new
    // request is arriving. Never let that old green badge survive here.
    const currentBookingCheck = () => {
      const check = currentState?.bookingCheck;
      if (!check) return null;
      if (omsBooking?.requestId &&
          String(check.requestId || '') !== String(omsBooking.requestId)) return null;
      return check;
    };

    // CRM-verified post-booking block (authoritative — order pulled from
    // the system of record once a request ID appeared in chat).
    const appendBookingCheck = () => {
      const bc = currentBookingCheck();
      if (!bc) return 0;
      // Non-verdict states (no `ok` field). Rendered distinctly so the agent can
      // never mistake "check failed / nothing found yet" for "verified OK" —
      // these used to be console-only and the stale prior verdict kept showing.
      if (bc.error) {
        const wrap = el('div', '', '');
        wrap.style.cssText = 'padding:6px 10px;border-radius:4px;margin-bottom:6px;border-left:3px solid #ffc107;background:var(--bg-2);';
        const title = el('div', '', '⚠️ COULD NOT VERIFY booking' + (bc.requestId ? ' — ' + bc.requestId : ''));
        title.style.cssText = 'font-size:11px;font-weight:700;color:#b8860b;margin-bottom:2px;';
        wrap.appendChild(title);
        const followup = bc.retryable === false
          ? 'manual review required; do NOT assume the order is correct.'
          : 'retrying automatically; do NOT assume the order is correct.';
        const row = el('div', '', bc.error + ' — ' + followup);
        row.style.cssText = 'font-size:11px;color:var(--t2);';
        wrap.appendChild(row);
        body.appendChild(wrap);
        return 1;
      }
      if (bc.found === false) {
        const wrap = el('div', '', '');
        wrap.style.cssText = 'padding:6px 10px;border-radius:4px;margin-bottom:6px;border-left:3px solid #6c757d;background:var(--bg-2);';
        const row = el('div', '', '⏳ Booking not verified yet — no matching current order found under this number; still checking.');
        row.style.cssText = 'font-size:11px;color:var(--t2);';
        wrap.appendChild(row);
        body.appendChild(wrap);
        return 0;
      }
      const verdict = bc.verdict || (bc.ok === false ? 'red' : null);
      if (!verdict) {
        const wrap = el('div', '', '');
        wrap.style.cssText = 'padding:6px 10px;border-radius:4px;margin-bottom:6px;border-left:3px solid #ffc107;background:var(--bg-2);';
        const row = el('div', '', '\u26A0\uFE0F CRM evidence incomplete \u2014 manual review required; do NOT assume the order is correct.');
        row.style.cssText = 'font-size:11px;color:#b8860b;font-weight:600;';
        wrap.appendChild(row);
        body.appendChild(wrap);
        return 0;
      }
      const palette = verdict === 'green'
        ? { color: '#28a745', icon: '\u2705' }
        : verdict === 'yellow'
          ? { color: '#b8860b', icon: '\u26A0\uFE0F' }
          : { color: '#dc3545', icon: '\u{1F6A8}' };
      const wrap = el('div', '', '');
      wrap.style.cssText = 'padding:6px 10px;border-radius:4px;margin-bottom:6px;border-left:3px solid ' + palette.color + ';background:var(--bg-2);';
      const title = el('div', '', palette.icon + ' CRM ' + verdict.toUpperCase() + ' \u2014 ' + bc.requestId + (bc.status ? ' \u2022 ' + bc.status : ''));
      title.style.cssText = 'font-size:11px;font-weight:700;color:' + palette.color + ';margin-bottom:2px;';
      wrap.appendChild(title);
      // Multi-patient (one OMS order covering 2+ people): show a verdict line PER
      // patient instead of one collapsed message. Each line is the booked patient
      // matched to chat by exact name + that patient's missing tests. Without this
      // a 2-patient order showed the same verdict for both (bug 2026-06-17).
      const ppc = Array.isArray(bc.perPatientChecks) ? bc.perPatientChecks : null;
      if (ppc && ppc.length) {
        ppc.forEach(p => {
          const good = p.ok && p.nameMatched;
          const icon = good ? '\u2705' : '\u26a0\ufe0f';
          // Name label \u2014 append gender when extracted, so the agent sees name + gender
          // per patient (e.g. "Alex Rivera (M)"). Name itself is confirmed by the
          // exact-name match that produced this verdict.
          const genderTag = p.gender ? ' (' + String(p.gender).charAt(0).toUpperCase() + ')' : '';
          const label = p.name + genderTag;
          // Detail: human-verify reason for non-diff states; else the missing tests
          // (shown SEPARATELY per patient \u2014 a test missed on ONE patient surfaces on
          // that patient's line only); else "matches".
          const parts = [];
          if (p.reason) parts.push(p.reason);
          else if (p.missing && p.missing.length) parts.push('missing: ' + p.missing.join(', '));
          (p.demoMismatches || []).forEach(d => parts.push(d));
          const detail = parts.length ? parts.join('; ') : 'name + tests match chat request';
          const row = el('div', '', icon + ' ' + label + ' \u2014 ' + detail);
          row.style.cssText = 'font-size:11px;font-weight:600;color:' + (good ? '#28a745' : '#dc3545') + ';';
          wrap.appendChild(row);
        });
      } else if (verdict === 'green') {
        const okRow = el('div', '', 'Booked order matches the chat request (' + (bc.bookedTests?.length || 0) + ' tests)');
        okRow.style.cssText = 'font-size:11px;color:var(--t2);';
        wrap.appendChild(okRow);
      }
      // Flat rows: shown as the single-patient verdict, OR as union detail when
      // per-patient is present (demoMismatches still surface order-level issues).
      if (!ppc) {
        (bc.missingFromBooking || []).forEach(t => {
          const row = el('div', '', '\u2717 Asked in chat, NOT in booked order: ' + t);
          row.style.cssText = 'font-size:11px;color:#dc3545;font-weight:600;';
          wrap.appendChild(row);
        });
      }
      // Order-level demo mismatches. When per-patient verdicts are present, the
      // ones already attributed to a patient line are skipped here to avoid
      // double-showing; only un-attributed order-level demos render.
      const shownPerPatient = new Set();
      if (ppc) ppc.forEach(p => (p.demoMismatches || []).forEach(d => shownPerPatient.add(d)));
      (bc.demoMismatches || []).forEach(w => {
        if (shownPerPatient.has(w)) return;
        const row = el('div', '', '\u2717 ' + w);
        row.style.cssText = 'font-size:11px;color:#dc3545;font-weight:600;';
        wrap.appendChild(row);
      });
      // Half-loaded OMS form → demographics were never compared; a green verdict
      // must not read as "identity checked" (server sets identityUnverified).
      if (bc.identityUnverified) {
        const row = el('div', '', '⚠️ Patient identity NOT verified — OMS form was incomplete when scraped; confirm name/age/gender manually');
        row.style.cssText = 'font-size:11px;color:#b8860b;font-weight:600;';
        wrap.appendChild(row);
      }
      if (bc.addressCheck?.status === 'mismatch') {
        const row = el('div', '', '\u2717 Collection address mismatch' +
          (bc.addressCheck.expectedPincode && bc.addressCheck.bookedPincode
            ? ': chat ' + bc.addressCheck.expectedPincode + ', OMS ' + bc.addressCheck.bookedPincode
            : ''));
        row.style.cssText = 'font-size:11px;color:#dc3545;font-weight:600;';
        wrap.appendChild(row);
      }
      if (bc.optimizationAdherence?.status === 'missed') {
        const row = el('div', '', '\u26A0\uFE0F Customer needs covered, but optimizer recommendation was not followed');
        row.style.cssText = 'font-size:11px;color:#b8860b;font-weight:600;';
        wrap.appendChild(row);
        (bc.optimizationAdherence.missingRecommendations || []).forEach(item => {
          const detail = el('div', '', 'Recommended surface not booked: ' + item.name);
          detail.style.cssText = 'font-size:11px;color:var(--t2);padding-left:12px;';
          wrap.appendChild(detail);
        });
      }
      body.appendChild(wrap);
      const ppcIssues = ppc ? ppc.filter(p => !(p.ok && p.nameMatched)).length : (bc.missingFromBooking?.length || 0);
      const orphanDemos = ppc
        ? (bc.demoMismatches || []).filter(w => !shownPerPatient.has(w)).length
        : (bc.demoMismatches?.length || 0);
      const addressIssues = bc.addressCheck?.status === 'mismatch' ? 1 : 0;
      return ppcIssues + orphanDemos + addressIssues;
    };

    // Not checked yet — show waiting state (CRM block still renders if present)
    if (!omsBooking) {
      const bcIssues = appendBookingCheck();
      const bc = currentBookingCheck();
      // bc without an `ok` field is a non-verdict marker (error / not-found-yet)
      // \u2014 amber '!' or neutral '\u2014', never the red mismatch styling.
      const verdict = bc?.verdict || (bc?.ok === false ? 'red' : null);
      const bcVerdict = verdict === 'green' || verdict === 'yellow' || verdict === 'red';
      badge.textContent = verdict === 'green' ? '\u2713' : (verdict === 'yellow' ? '!' : (verdict === 'red' ? String(Math.max(1, bcIssues)) : (bc?.error ? '!' : '\u2014')));
      badge.style.background = '#fff';
      badge.style.color = verdict === 'green' ? '#28a745' : (verdict === 'red' ? '#dc3545' : (verdict === 'yellow' || bc?.error ? '#b8860b' : 'var(--t3)'));
      if (head) head.style.background = verdict === 'green' ? '#28a745' : (verdict === 'red' ? '#dc3545' : (verdict === 'yellow' || bc?.error ? '#ffc107' : '#6c757d'));
      btnClearOms.style.display = 'none';
      if (!bc) {
        const msg = el('div', '', 'Not checked yet \u2014 open the booking on OMS, or paste the request ID in chat');
        msg.style.cssText = 'color:var(--t3);font-size:11px;padding:8px 10px;text-align:center;';
        body.appendChild(msg);
      }
      if (currentState) currentState._critOmsIssues = 0;
      updateCritStrip();
      return;
    }

    const crmIssueCount = appendBookingCheck();
    const bookingCheck = currentBookingCheck();

    btnClearOms.style.display = '';

    // Collect all booked items from OMS
    const bookedItems = [];
    (omsBooking.packages || []).forEach(p => bookedItems.push({ name: p.name, type: 'package', tests: p.tests }));
    (omsBooking.individualTests || []).forEach(t => bookedItems.push({ name: t, type: 'test' }));

    // Collect recommended items from optimizer
    const recommendedItems = (optimizeResult?.result?.items || []).map(i => i.name);

    // Normalize for comparison
    const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const bookedNames = bookedItems.map(i => norm(i.name));
    const recNames = recommendedItems.map(n => norm(n));
    // Every booked surface incl. package sub-tests — a chat-detected test
    // covered by a booked package's sub-test counts as booked.
    const bookedAllNorm = new Set(bookedNames);
    (omsBooking.packages || []).forEach(p => (p.tests || []).forEach(t => bookedAllNorm.add(norm(t))));

    // Find matches, missing, and extra
    const matched = [];
    const missingFromBooking = [];
    const extraInBooking = [];

    recommendedItems.forEach(name => {
      if (bookedNames.includes(norm(name))) {
        matched.push(name);
      } else {
        missingFromBooking.push(name);
      }
    });

    bookedItems.forEach(item => {
      if (!recNames.includes(norm(item.name))) {
        extraInBooking.push(item.name);
      }
    });

    // Resolve the OMS patient before using that context for the customer-ask
    // diff. These declarations previously lived below their first read, so the
    // temporal dead zone crashed every non-null OMS render.
    let matchedChatPatient = null;
    const patients = currentState?.patients || [];
    if (patients.length > 1) {
      const omsPhone = (omsBooking.contact || '').replace(/\D/g, '').slice(-10);
      const omsNorm = norm((omsBooking.name || ''));
      matchedChatPatient = patients.find(p => {
        const patPhone = (p.phone || '').replace(/\D/g, '').slice(-10);
        if (omsPhone && patPhone && omsPhone === patPhone) return true;
        // I0: Exact normalized equality only — no substring matching for medical names.
        const patNorm = norm((p.name || ''));
        return patNorm && omsNorm && patNorm === omsNorm;
      });
    } else if (patients.length === 1) {
      matchedChatPatient = patients[0];
    } else {
      matchedChatPatient = currentState?.demographics
        ? { gender: currentState.demographics.gender, age: currentState.demographics.age }
        : null;
    }

    // DPMO #22 baseline fix: also diff against what the CUSTOMER asked for
    // (detected tests), not just the optimizer cart. If extraction resolved a
    // test the optimizer later dropped, comparing only against the cart says
    // "all matched" while the customer's ask is missing from the booking.
    // For multi-patient, use the MATCHED patient's confirmed tests; for single, use the union.
    let detectedTests = [];
    if (patients.length > 1 && matchedChatPatient) {
      // Multi-patient: use matched patient's confirmed tests only.
      // Fallback to tests for backward compat when extraction didn't split confirmed vs enquiry/suggested.
      detectedTests = (matchedChatPatient.confirmed_tests?.length > 0)
        ? matchedChatPatient.confirmed_tests
        : (matchedChatPatient.tests || []);
    } else {
      // Single-patient or fallback: use the union (backward compat)
      detectedTests = currentState?.extracted || [];
    }

    const missingFromChat = detectedTests.filter(t => {
      const n = norm(t);
      if (!n) return false;
      if (bookedAllNorm.has(n)) return false;
      // substring tolerance for display-name drift ("CBC" vs "Complete Blood Count (CBC)")
      return ![...bookedAllNorm].some(b => b.length >= 4 && n.length >= 4 && (b.includes(n) || n.includes(b)));
    });

    // DPMO #23: age/gender diff — scraped from OMS but previously never compared.
    // For multi-patient, match OMS patient to extracted chat patient FIRST, then compare.
    // For single-patient, use singular currentState.demographics (backward compat).
    const demoWarnings = [];

    if (matchedChatPatient && matchedChatPatient.gender && matchedChatPatient.age) {
      const omsGender = (omsBooking.gender || '').trim().toLowerCase();
      const detGender = (matchedChatPatient.gender || '').trim().toLowerCase();
      if (omsGender && detGender && omsGender[0] !== detGender[0]) {
        demoWarnings.push('Gender mismatch: chat says "' + matchedChatPatient.gender + '" but OMS booking is "' + omsBooking.gender + '"');
      }
      const omsAge = parseInt(omsBooking.age, 10);
      const detAge = parseInt(matchedChatPatient.age, 10);
      if (!isNaN(omsAge) && !isNaN(detAge) && Math.abs(omsAge - detAge) > 2) {
        demoWarnings.push('Age mismatch: chat says ' + detAge + ' yrs but OMS booking is ' + omsAge + ' yrs');
      }
    }

    // Name mismatch is a local OMS issue too. It previously rendered a red row
    // after the band was already painted green and was absent from issueCount.
    let chatName = null;
    if (patients.length > 1 && matchedChatPatient) {
      chatName = matchedChatPatient.name;
    } else if (patients.length === 1 && patients[0].name) {
      chatName = patients[0].name;
    } else {
      chatName = currentState?.domContext?.customerName;
    }
    const normChatName = chatName ? norm(chatName) : '';
    const normOmsName = omsBooking.name ? norm(omsBooking.name) : '';
    const hasNameMismatch = Boolean(normChatName && normOmsName && normChatName !== normOmsName);

    // Medical/customer-need mismatches are RED. Optimizer surface differences
    // (for example package recommended, same constituent tests booked) are a
    // separate YELLOW optimization miss and must never be counted as harm.
    const hardIssueCount = missingFromChat.length + demoWarnings.length + (hasNameMismatch ? 1 : 0);
    const optimizationIssueCount = missingFromBooking.length + extraInBooking.length;
    const issueCount = hardIssueCount + optimizationIssueCount;
    const serverVerdict = bookingCheck?.verdict || (bookingCheck?.ok === false ? 'red' : null);
    const isRed = serverVerdict === 'red' || hardIssueCount > 0;
    const isYellow = !isRed && (serverVerdict === 'yellow' ||
      (serverVerdict === 'green' && optimizationIssueCount > 0));
    const isGreen = serverVerdict === 'green' && !isYellow && hardIssueCount === 0;
    const displayIssueCount = hardIssueCount + (serverVerdict === 'red' ? Math.max(1, crmIssueCount) : 0);

    // Green requires BOTH local-clear and an authoritative CRM ok:true verdict.
    // Missing/error/in-flight CRM states stay amber; they are never implicit OK.
    if (head) {
      head.style.background = isGreen ? '#28a745' : (isRed ? '#dc3545' : '#ffc107');
    }
    badge.textContent = isGreen ? '\u2713' : (isRed ? String(Math.max(1, displayIssueCount)) : '!');
    badge.style.background = '#fff';
    badge.style.color = isGreen ? '#28a745' : (isRed ? '#dc3545' : '#b8860b');

    // Patient info + request ID
    const patientDiv = el('div', '', '');
    patientDiv.style.cssText = 'padding:8px 10px;background:var(--bg-2);border-radius:4px;margin-bottom:6px;font-size:11px;';
    const patientName = el('b', '', omsBooking.name || 'Unknown');
    patientDiv.appendChild(patientName);
    const details = [omsBooking.gender, omsBooking.age ? omsBooking.age + ' yrs' : '', omsBooking.amount].filter(Boolean).join(' \u2022 ');
    if (details) { patientDiv.appendChild(document.createTextNode(' \u2022 ' + details)); }
    if (omsBooking.requestId || omsBooking.orderId) {
      const ids = [omsBooking.requestId, omsBooking.orderId].filter(Boolean).join(' / ');
      const reqId = el('span', '', ' \u2022 ' + ids);
      reqId.style.cssText = 'color:var(--blue);font-weight:600;';
      patientDiv.appendChild(reqId);
    }
    body.appendChild(patientDiv);

    // Name mismatch warning (cross-contamination guard).
    if (hasNameMismatch) {
      // I0: Exact normalized equality only for medical names (no substring matching).
      // This catches typos like "Anapurna" vs "worker_node VK" and flags them RED.
      const warn = el('div', '', '\u26A0\uFE0F Name mismatch: chat is "' + chatName + '" but OMS booking is "' + omsBooking.name + '"');
      warn.style.cssText = 'font-size:11px;color:#dc3545;font-weight:600;padding:4px 10px;background:#fff3f3;border-radius:4px;margin-bottom:4px;';
      body.appendChild(warn);
    }

    // Demographics mismatch warnings (DPMO #23)
    demoWarnings.forEach(w => {
      const warn = el('div', '', '\u26A0\uFE0F ' + w);
      warn.style.cssText = 'font-size:11px;color:#dc3545;font-weight:600;padding:4px 10px;background:#fff3f3;border-radius:4px;margin-bottom:4px;';
      body.appendChild(warn);
    });

    // Matched items
    if (matched.length > 0) {
      const matchHead = el('div', '', '\u2705 Matched (' + matched.length + ')');
      matchHead.style.cssText = 'font-size:11px;font-weight:600;color:#28a745;padding:4px 10px;';
      body.appendChild(matchHead);
      matched.forEach(name => {
        const row = el('div', '', name);
        row.style.cssText = 'font-size:11px;padding:2px 10px 2px 20px;color:var(--t2);';
        body.appendChild(row);
      });
    }

    // Recommendation surface missing from booking. This is optimization
    // adherence (YELLOW), not customer-need coverage (RED).
    if (missingFromBooking.length > 0) {
      const missHead = el('div', '', '\u26A0\uFE0F Recommendation not followed in OMS (' + missingFromBooking.length + ')');
      missHead.style.cssText = 'font-size:11px;font-weight:600;color:#b8860b;padding:4px 10px;margin-top:4px;';
      body.appendChild(missHead);
      missingFromBooking.forEach(name => {
        const row = el('div', '', name);
        row.style.cssText = 'font-size:11px;padding:2px 10px 2px 20px;color:var(--t2);';
        body.appendChild(row);
      });
    }

    // Booked via a different surface than recommended. Still YELLOW unless a
    // requested constituent is actually absent (rendered separately below).
    if (extraInBooking.length > 0) {
      const extraHead = el('div', '', '\u2795 Booked differently from recommendation (' + extraInBooking.length + ')');
      extraHead.style.cssText = 'font-size:11px;font-weight:600;color:#b8860b;padding:4px 10px;margin-top:4px;';
      body.appendChild(extraHead);
      extraInBooking.forEach(name => {
        const row = el('div', '', name);
        row.style.cssText = 'font-size:11px;padding:2px 10px 2px 20px;color:var(--t2);';
        body.appendChild(row);
      });
    }

    // In chat but not booked (DPMO #22 \u2014 customer asked, agent omitted)
    if (missingFromChat.length > 0) {
      const chatHead = el('div', '', '\u{1F6A8} Asked in chat but NOT booked (' + missingFromChat.length + ')');
      chatHead.style.cssText = 'font-size:11px;font-weight:700;color:#dc3545;padding:4px 10px;margin-top:4px;';
      body.appendChild(chatHead);
      missingFromChat.forEach(name => {
        const row = el('div', '', name);
        row.style.cssText = 'font-size:11px;padding:2px 10px 2px 20px;color:#dc3545;font-weight:600;';
        body.appendChild(row);
      });
    }

    // All-good language is reserved for an authoritative CRM pass.
    if (isGreen) {
      const allGood = el('div', '', '\u2705 CRM verified: requested items booked correctly');
      allGood.style.cssText = 'font-size:12px;font-weight:600;color:#28a745;padding:8px 10px;text-align:center;';
      body.appendChild(allGood);
    } else if (isYellow) {
      const optimizedDifferently = el('div', '', '\u26A0\uFE0F Customer needs covered; optimizer recommendation not followed');
      optimizedDifferently.style.cssText = 'font-size:12px;font-weight:600;color:#b8860b;padding:8px 10px;text-align:center;';
      body.appendChild(optimizedDifferently);
    } else if (hardIssueCount === 0 && !serverVerdict) {
      const awaiting = el('div', '', '\u26A0\uFE0F Local cart checks clear; CRM verification still required');
      awaiting.style.cssText = 'font-size:12px;font-weight:600;color:#b8860b;padding:8px 10px;text-align:center;';
      body.appendChild(awaiting);
    }

    // Interception measurement (DPMO target: 50% interception at booking).
    // One event per distinct check result \u2014 this is the datum that makes the
    // interception rate computable server-side.
    // Feed the sticky critical strip — OMS-diff issues for this render.
    // updateCritStrip() itself runs AFTER lastOmsCheckSig updates below so
    // the ack signature is computed against the current check, not the prior.
    if (currentState) currentState._critOmsIssues = isRed ? Math.max(1, hardIssueCount, crmIssueCount) : 0;

    const checkSig = currentConversationId + '|' + (serverVerdict || 'pending') + '|' + issueCount + '|' + missingFromChat.length + '|' + demoWarnings.length + '|' + missingFromBooking.length + '|' + extraInBooking.length;
    if (checkSig !== lastOmsCheckSig) {
      lastOmsCheckSig = checkSig;
      fetch(API_BASE + '/api/events', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({
          conversationId: currentConversationId,
          event: 'oms_check',
          metadata: {
            auto: !!omsBooking.auto,
            issueCount,
            hardIssueCount,
            optimizationIssueCount,
            verdict: serverVerdict,
            missingFromBooking: missingFromBooking.length,
            extraInBooking: extraInBooking.length,
            missingFromChat: missingFromChat.length,
            demoMismatches: demoWarnings.length,
            clientTs: new Date().toISOString(),
          },
        }),
      }).catch(() => {});
    }

    updateCritStrip();
  }

  // --- Clear OMS Check ---
  btnClearOms.addEventListener('click', () => {
    if (currentState) currentState.omsBooking = null;
    // Also clear in background state
    if (currentConversationId) {
      chrome.runtime.sendMessage({ type: 'CLEAR_OMS_BOOKING', payload: { conversationId: currentConversationId } });
    }
    renderOmsValidation(null, currentState?.optimizeResult);
  });

  // --- Send to Chat ---
  function sendToChat(text, btn) {
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'SENDING...';
    console.log('[sidepanel] sendToChat:', text.substring(0, 80));
    chrome.runtime.sendMessage(
      { type: 'SEND_TO_CHAT', payload: { text } },
      (resp) => {
        console.log('[sidepanel] sendToChat response:', resp);
        if (resp?.success) {
          btn.textContent = '\u2713 SENT';
          btn.classList.add('copied');
          fetch(API_BASE + '/api/events', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ conversationId: currentConversationId, event: 'send_to_chat', metadata: { level: btn.dataset.level, clientTs: new Date().toISOString() } }),
          }).catch(() => {});
        } else {
          navigator.clipboard.writeText(text).then(() => {
            btn.textContent = '\u2713 COPIED \u2014 Ctrl+V to paste';
            btn.classList.add('copied');
          }).catch(() => {
            btn.textContent = '\u2717 Failed';
          });
        }
        setTimeout(() => { btn.textContent = origText; btn.classList.remove('copied'); btn.disabled = false; }, 4000);
      },
    );
  }

  // Build combined customer message (single or multi-patient)
  function buildCombinedMessage() {
    const perPatient = currentState?.perPatientResults || [];
    if (perPatient.length > 1) {
      const sections = [];
      let grandTotal = 0;
      let grandSaved = 0;
      for (const pr of perPatient) {
        const patient = pr.patient || {};
        const result = pr.result || {};
        const cm = result.customerMessage;
        const name = patient.name || 'Patient';
        const details = [patient.age ? patient.age + ' yrs' : '', patient.gender || ''].filter(Boolean).join(', ');
        const header = details ? '\uD83D\uDC64 ' + name + ' (' + details + ')' : '\uD83D\uDC64 ' + name;
        grandTotal += result.cartTotal || 0;
        grandSaved += result.savedAmount || 0;
        if (cm?.l2 && cm?.l3) {
          sections.push(header + '\n' + cm.l2 + '\n\n' + cm.l3);
        } else if (cm?.l2) {
          sections.push(header + '\n' + cm.l2);
        } else {
          sections.push(header + '\nNo tests for this patient.');
        }
      }
      let combined = sections.join('\n\n\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\n\n');
      combined += '\n\n\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\n';
      combined += 'Grand Total: \u20B9' + grandTotal.toLocaleString('en-IN');
      if (grandSaved > 0) combined += ' (You save \u20B9' + grandSaved.toLocaleString('en-IN') + ')';
      combined += '\n\nReply YES to confirm.';
      return combined;
    }
    const cm = currentState?.optimizeResult?.customerMessage;
    if (!cm) return null;
    if (cm.l2 && cm.l3) return cm.l2 + '\n\n' + cm.l3;
    return cm.l2 || null;
  }

  // Send Summary
  btnCopyOMS.addEventListener('click', () => {
    const msg = buildCombinedMessage();
    console.log('[sidepanel] Send Summary clicked, message:', msg ? msg.substring(0, 80) : 'null');
    if (!msg) { showError('No summary available \u2014 run Optimize first'); return; }
    sendToChat(msg, btnCopyOMS);
  });

  btnCopyOMS.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const msg = buildCombinedMessage();
    if (!msg) return;
    navigator.clipboard.writeText(msg).then(() => {
      btnCopyOMS.textContent = 'COPIED';
      btnCopyOMS.classList.add('copied');
      setTimeout(() => { btnCopyOMS.textContent = 'SEND SUMMARY'; btnCopyOMS.classList.remove('copied'); }, 1500);
    });
  });

  // --- Buttons ---
  btnOptimize.addEventListener('click', () => {
    if (!currentConversationId) return;
    // Fail loud if city not selected
    if (!citySelect.value || citySelect.value === '') {
      showError('Select a city to continue');
      return;
    }
    btnOptimize.disabled = true;
    btnOptimize.textContent = 'PROCESSING...';
    btnOptimize.style.opacity = '0.6';
    chrome.runtime.sendMessage({ type: 'SIDEPANEL_OPTIMIZE', payload: { conversationId: currentConversationId, city: citySelect.value } }, () => {});
  });

  citySelect.addEventListener('change', () => {
    updateOptimizeButtonState();
    if (currentConversationId) chrome.runtime.sendMessage({ type: 'SIDEPANEL_SET_CITY', payload: { conversationId: currentConversationId, city: citySelect.value } });
  });

  function renderProperties(props) {
    if (!props || !Object.keys(props).length) { propsSection.style.display = 'none'; return; }
    propsSection.style.display = ''; clear(propsBody);
    Object.entries(props).forEach(([k, v]) => { propsBody.appendChild(el('span', 'prop-label', k)); propsBody.appendChild(el('span', 'prop-value', v || '\u2014')); });
  }

  function renderMessageCount(msgs) {
    msgCountEl.textContent = msgs?.length || 0;
    clear(msgBody);
    if (!msgs || !msgs.length) return;
    const customerMsgs = msgs.filter(m => !m.isAgent && m.text && m.text.trim().length > 0);
    msgCountEl.textContent = customerMsgs.length;
    customerMsgs.forEach(m => {
      const div = el('div', 'msg customer');
      const text = (m.text || '').substring(0, 150);
      div.textContent = text + (m.text && m.text.length > 150 ? '...' : '');
      msgBody.appendChild(div);
    });
  }

  function showError(msg) {
    const div = el('div', 'alert alert--red');
    div.appendChild(el('span', 'alert-icon', '\u26A0\uFE0F'));
    div.appendChild(el('div', 'alert-text', msg));
    loadingEl.parentNode.insertBefore(div, loadingEl.nextSibling);
    setTimeout(() => div.remove(), 6000);
  }

  // --- CRITICAL STRIP (sticky warning aggregate) ---
  // Aggregates the three DPMO warning sources \u2014 pipeline demographic
  // mismatches, OMS booking diff, CRM post-booking check \u2014 into one
  // sticky strip that stays on screen while the agent scrolls. The 11px
  // section alerts whispered next to the BOOK THESE banner; this shouts.
  // ACKNOWLEDGE logs a warning_ack event (interception measurement) and
  // mutes the strip until the warning set changes. Never blocks actions.
  function updateCritStrip() {
    if (!critStrip) return;
    const demo = currentState?.demographicWarnings || [];
    const omsIssues = currentState?._critOmsIssues || 0;
    const bc = currentState?.bookingCheck;
    const bcIssues = bc && bc.ok === false
      ? Math.max(1, (bc.missingFromBooking?.length || 0) + (bc.demoMismatches?.length || 0))
      : 0;
    const count = demo.length + omsIssues + bcIssues;
    if (!count) { critStrip.style.display = 'none'; return; }

    const sig = JSON.stringify([demo.map(w => w.issue), omsIssues, lastOmsCheckSig, bc?.requestId, bc?.ok]);
    const acked = warnAck.get(currentConversationId) === sig;
    const parts = [];
    if (demo.length) parts.push(demo.length + ' demographic');
    if (omsIssues) parts.push(omsIssues + ' OMS booking');
    if (bcIssues) parts.push(bcIssues + ' CRM check');
    const noun = count === 1 ? ' warning needs' : ' warnings need';
    critText.textContent = acked
      ? '\u2713 ' + count + ' warning' + (count === 1 ? '' : 's') + ' acknowledged \u2014 tap to review'
      : count + noun + ' attention: ' + parts.join(' + ');
    critStrip.classList.toggle('acked', acked);
    critAckBtn.style.display = acked ? 'none' : '';

    const wasHidden = critStrip.style.display !== 'flex';
    critStrip.style.display = 'flex';
    critStrip.dataset.sig = sig;
    critStrip.dataset.counts = JSON.stringify({ demo: demo.length, oms: omsIssues, crm: bcIssues });
    if (wasHidden && !acked) {
      critStrip.classList.remove('crit-live');
      void critStrip.offsetWidth; // restart the pulse animation
      critStrip.classList.add('crit-live');
    }
  }

  critAckBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const sig = critStrip.dataset.sig || '';
    if (currentConversationId) warnAck.set(currentConversationId, sig);
    let counts = {};
    try { counts = JSON.parse(critStrip.dataset.counts || '{}'); } catch { /* ignore */ }
    fetch(API_BASE + '/api/events', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
      body: JSON.stringify({
        conversationId: currentConversationId,
        event: 'warning_ack',
        metadata: { ...counts, clientTs: new Date().toISOString() },
      }),
    }).catch(() => {});
    updateCritStrip();
  });

  critStrip.addEventListener('click', () => {
    // Jump to the first section that holds an active warning
    const hasOmsOrCrm = (currentState?._critOmsIssues || 0) > 0 ||
      (currentState?.bookingCheck && currentState.bookingCheck.ok === false);
    const target = hasOmsOrCrm ? $('#omsValidationSection') : demographicsSection;
    (target || demographicsSection)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // --- Extracted Tests Display ---
  const extractedSection = $('#extractedSection');
  const extractedBody = $('#extractedBody');
  const extractedCountEl = $('#extractedCount');

  function renderExtracted(extracted, loading, error) {
    extractedSection.style.display = '';
    clear(extractedBody);
    if (loading) {
      extractedCountEl.textContent = '...';
      const msg = el('div', '', 'Processing conversation...');
      msg.style.cssText = 'color:var(--t3);font-size:11px;padding:4px 0;';
      extractedBody.appendChild(msg);
      return;
    }
    if (error) {
      extractedCountEl.textContent = '!';
      const errMsg = typeof error === 'string' ? error : 'Processing failed \u2014 try clicking Optimize again';
      const msg = el('div', '', errMsg);
      msg.style.cssText = 'color:var(--yellow);font-size:11px;padding:4px 0;';
      extractedBody.appendChild(msg);
      return;
    }
    if (!extracted || !extracted.length) {
      extractedCountEl.textContent = '0';
      const msg = el('div', '', 'No tests found in conversation yet');
      msg.style.cssText = 'color:var(--t3);font-size:11px;padding:4px 0;';
      extractedBody.appendChild(msg);
      return;
    }
    extractedCountEl.textContent = extracted.length;
    extracted.forEach(t => {
      const chip = el('span', 'metric');
      chip.textContent = t;
      chip.style.marginRight = '3px';
      chip.style.marginBottom = '2px';
      chip.style.display = 'inline-block';
      extractedBody.appendChild(chip);
    });
  }

  // --- Apply state ---
  function applyState(state) {
    if (!state) return;
    const ctx = state.domContext || {};
    updateContext({ customerName: ctx.customerName || state.customerName, conversationId: state.conversationId, replyMode: ctx.replyMode || 'reply', city: state.city, detectedCity: ctx.detectedCity || state.city });
    updateOptimizeButtonState();
    renderMessageCount(state.messages);
    renderProperties(ctx.customProperties);
    renderNamedPackageWarnings(state.optimizeResult?.customerNamedPackageWarnings);
    renderDemographics(state.demographics, state.demographicWarnings, state.patients);
    renderExtracted(state.extracted, state.loading, state.error);
    renderMedia(state.media, state.mediaLoading);
    if (state.loading) {
      resultsEl.style.display = 'none';
    } else if (state.optimizeResult && state.extracted && state.extracted.length > 0) {
      renderResults(state.optimizeResult, state.perPatientResults);
    } else {
      resultsEl.style.display = 'none';
    }
    renderOmsValidation(state.omsBooking || null, state.optimizeResult);
    updateCritStrip();
  }

  // Unified UI reset: called on every conversation switch before applying
  // the new state. Nulls stale result fields on currentState AND hides/clears
  // every DOM section that renders them. Before this existed, switching
  // conversations flashed the previous conversation's cart while the new
  // state loaded — because applyState() still saw stale fields in memory.
  function resetConversationUI() {
    activePatientIdx = 0;
    if (currentState) {
      currentState.optimizeResult = null;
      currentState.perPatientResults = [];
      currentState.extracted = [];
      currentState.serviceability = [];
      currentState.media = [];
      currentState.demographics = null;
      currentState.demographicWarnings = [];
      currentState.orders = [];
      currentState.patients = [];
      currentState.omsBooking = null;
      currentState.error = null;
    }
    resultsEl.style.display = 'none';
    emptyState.style.display = 'none';
    clear(selectedBody); clear(coveredBody); clear(unavailableBody); clear(unmatchedBody);
    clear(methodOptionsBody); methodOptionsSection.style.display = 'none';
    totalPriceEl.textContent = '\u2014'; savingsEl.textContent = '';
    const cmSection = $('#customerMessageSection'); if (cmSection) cmSection.style.display = 'none';
    patientTabsSection.style.display = 'none';
    // Hide customer-named-package warning so a stale warning from the
    // previous conversation doesn't linger before the new state arrives.
    const npwSection = document.getElementById('namedPackageWarningSection');
    const npwBody = document.getElementById('namedPackageWarningBody');
    if (npwSection) npwSection.style.display = 'none';
    if (npwBody) clear(npwBody);
    loadingEl.style.display = 'none';
    if (critStrip) critStrip.style.display = 'none';
  }

  // --- Background message listener ---
  chrome.runtime.onMessage.addListener((msg) => {
    const convId = msg.payload?.conversationId;
    if (msg.type === 'CONVERSATION_CHANGED') {
      const isSwitch = convId !== currentConversationId;
      currentConversationId = convId;
      currentState = msg.payload.state;
      if (isSwitch) {
        resetConversationUI();
        loadNotepadForConversation(convId);
      }
      renderOmsValidation(currentState?.omsBooking || null, currentState?.optimizeResult);
      applyState(currentState);
      updateOptimizeButtonState();
      setConnected(true);
    }
    // Partial updates: only message count + context changed. Avoid the full
    // applyState() re-render (15+ sections) — those renders are expensive and
    // caused visible jank whenever new messages arrived in Freshchat.
    if (msg.type === 'MESSAGES_UPDATED' && convId === currentConversationId) {
      currentState = msg.payload.state;
      renderMessageCount(currentState.messages);
    }
    if (msg.type === 'CONTEXT_UPDATED' && convId === currentConversationId) {
      currentState = msg.payload.state;
      const ctx = currentState.domContext || {};
      updateContext({
        customerName: ctx.customerName || currentState.customerName,
        conversationId: currentState.conversationId,
        replyMode: ctx.replyMode || 'reply',
        city: currentState.city,
        detectedCity: ctx.detectedCity || currentState.city,
      });
      updateOptimizeButtonState();
      renderProperties(ctx.customProperties);
      renderMessageCount(currentState.messages);
    }
    if (msg.type === 'EXTRACTION_COMPLETE' && convId === currentConversationId) {
      // Phase 1 (streaming UI): detected tests + demographics render now,
      // ~1.5s before the optimizer cart arrives. Spinner swaps to an inline
      // optimizing hint so the agent can start reading immediately.
      currentState = msg.payload.state;
      renderDemographics(currentState.demographics, [], currentState.patients);
      renderExtracted(currentState.extracted, false, false);
      renderMedia(currentState.media, false);
      loadingEl.style.display = 'none';
      btnOptimize.textContent = 'OPTIMIZING\u2026';
    }
    if (msg.type === 'OPTIMIZE_COMPLETE' && convId === currentConversationId) {
      currentState = msg.payload.state;
      renderNamedPackageWarnings(currentState.optimizeResult?.customerNamedPackageWarnings);
      renderDemographics(currentState.demographics, currentState.demographicWarnings, currentState.patients);
      renderExtracted(currentState.extracted, false, false);
      renderMedia(currentState.media, false);
      renderResults(currentState.optimizeResult, currentState.perPatientResults);
      updateCritStrip();
      loadingEl.style.display = 'none';
      btnOptimize.disabled = false;
      btnOptimize.textContent = '\u21BB RE-RUN';
      btnOptimize.style.opacity = '1';
      // Sticky notepad: if agent had previously merged notepad tests on top
      // of the prior pipeline result, the fresh auto-run from background just
      // wiped them off the cart. Re-merge silently so the cart stays correct
      // until the agent explicitly clears the notepad.
      if (notepadApplied.get(convId) && notepadInput.value.trim()) {
        applyNotepadToOptimizer({ silent: true }).catch(() => {});
      }
      // Refresh status line — known-patient list may have changed after
      // a fresh extraction (new patients detected), so the routing preview
      // and any "unknown name" warnings need to recompute.
      updateNotepadStatus();
    }
    if (msg.type === 'OMS_BOOKING' && convId === currentConversationId) {
      currentState.omsBooking = msg.payload.omsBooking;
      renderOmsValidation(currentState.omsBooking, currentState.optimizeResult);
    }
    if (msg.type === 'BOOKING_CHECK' && convId === currentConversationId) {
      currentState.bookingCheck = msg.payload.bookingCheck;
      renderOmsValidation(currentState.omsBooking, currentState.optimizeResult);
    }
    if (msg.type === 'LOADING' && convId === currentConversationId) {
      const isLoading = msg.payload.loading;
      loadingEl.style.display = isLoading ? '' : 'none';
      if (isLoading) {
        if (currentState) currentState.error = null;
        renderExtracted(null, true, false);
        clearTimeout(window._loadingTimeout);
        // Two-stage watchdog (adversarial-verify catch: worst legit chain is
        // extract 30s + retry 30s + optimize 30s + retry 30s \u2248 122s \u2014 a single
        // 75s hard-fail false-fired mid-pipeline and the agent re-ran it,
        // duplicating LLM calls). 75s: reassure, keep waiting. 150s: hard fail.
        clearTimeout(window._loadingSoftTimeout);
        window._loadingSoftTimeout = setTimeout(() => {
          const label = loadingEl.querySelector('span') || loadingEl;
          try { label.textContent = 'Still working \u2014 slow connection, hang tight\u2026'; } catch (_) {}
        }, 75000);
        window._loadingTimeout = setTimeout(() => {
          clearTimeout(window._loadingSoftTimeout);
          loadingEl.style.display = 'none';
          if (currentState?.extracted?.length) renderExtracted(currentState.extracted, false, false);
          else renderExtracted(null, false, 'Pipeline timed out \u2014 slow connection? Try again');
        }, 150000);
      } else {
        clearTimeout(window._loadingTimeout);
        clearTimeout(window._loadingSoftTimeout);
        // Failure path where neither OPTIMIZE_COMPLETE nor ERROR fired (e.g.
        // signed-out agent: /conversation 401s, DOM fallback empty, pipeline
        // exits without results). Don't leave the button stuck on PROCESSING.
        if (btnOptimize.disabled) {
          btnOptimize.disabled = false;
          btnOptimize.textContent = '\u21BB RE-RUN';
          btnOptimize.style.opacity = '1';
          if (currentState?.extracted?.length) renderExtracted(currentState.extracted, false, false);
          else if (!currentState?.error) renderExtracted(null, false, false);
        }
      }
    }
    if (msg.type === 'AUTH_STATUS') {
      applyAuthStatus(msg.payload?.authStatus);
      if (msg.payload && 'agentEmail' in msg.payload) {
        currentAgentEmail = msg.payload.agentEmail || null;
      }
    }
    if (msg.type === 'ERROR' && convId === currentConversationId) {
      renderExtracted(null, false, msg.payload.error);
      loadingEl.style.display = 'none';
      btnOptimize.disabled = false;
      btnOptimize.textContent = '\u21BB RE-RUN';
      btnOptimize.style.opacity = '1';
    }
  });

  // --- Outcome ---
  let selectedOutcome = null;
  document.querySelectorAll('.outcome-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.outcome-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active'); selectedOutcome = btn.dataset.outcome;
      if (selectedOutcome === 'not_booked') outcomeReason.style.display = '';
      else { outcomeReason.style.display = 'none'; submitOutcome(selectedOutcome, null); }
    });
  });
  btnSubmitOutcome.addEventListener('click', () => { if (outcomeReasonSelect.value) submitOutcome(selectedOutcome, outcomeReasonSelect.value); });

  async function submitOutcome(outcome, reason) {
    if (!currentConversationId) return;
    // City should always be set by this point, but validate just in case
    const city = citySelect.value || currentState?.city;
    if (!city || city === '') {
      showError('City not set');
      return;
    }
    try {
      await fetch(API_BASE + '/api/outcome', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          conversationId: currentConversationId,
          outcome,
          reason,
          city,
          phone: currentState?.phone || null,
          extracted: currentState?.extracted || [],
          itemCount: currentState?.optimizeResult?.result?.items?.length || 0,
          cartTotal: currentState?.optimizeResult?.cartTotal || 0,
        }),
      });
      outcomeConfirm.style.display = ''; outcomeReason.style.display = 'none';
      setTimeout(() => { outcomeConfirm.style.display = 'none'; }, 3000);
    } catch (err) { console.warn('Outcome submit failed:', err); }
  }

  // --- Notepad: parse, persist, apply ---
  // Free-text test entry for cases where LLM extraction misses tests
  // (voice/image messages). Persists per conversation in chrome.storage.local
  // so it survives sidepanel close, OMS navigation, and SW restarts.

  function parseNotepad(text, knownPatientNames) {
    const result = { perPatient: new Map(), unassigned: [], unmatched: [] };
    if (!text) return result;

    const nameLookup = new Map();
    (knownPatientNames || []).forEach(n => {
      if (n && n.trim()) nameLookup.set(n.trim().toLowerCase(), n);
    });

    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      let prefix = null, body = line;
      const colonIdx = line.indexOf(':');
      if (colonIdx > 0 && colonIdx < 40) {
        const candidate = line.slice(0, colonIdx).trim();
        // Only treat the prefix as a patient name if it's short, no commas,
        // and ≤3 whitespace-separated words. Otherwise it's probably a
        // free-text note like "Note: doctor said also CBC".
        if (candidate && !candidate.includes(',') && candidate.split(/\s+/).length <= 3) {
          prefix = candidate;
          body = line.slice(colonIdx + 1);
        }
      }

      const tests = body.split(/[,;]+/).map(s => s.trim()).filter(Boolean);
      if (!tests.length) continue;

      if (prefix) {
        const lc = prefix.toLowerCase();
        let matched = nameLookup.get(lc);
        if (!matched) {
          for (const [key, canonical] of nameLookup) {
            if (key.startsWith(lc) || lc.startsWith(key) || key.includes(lc)) {
              matched = canonical;
              break;
            }
          }
        }
        if (matched) {
          if (!result.perPatient.has(matched)) result.perPatient.set(matched, []);
          result.perPatient.get(matched).push(...tests);
        } else {
          if (!result.unmatched.includes(prefix)) result.unmatched.push(prefix);
          // Tests under an unrecognized name fall through to active patient
          result.unassigned.push(...tests);
        }
      } else {
        result.unassigned.push(...tests);
      }
    }
    return result;
  }

  function dedupeTests(tests) {
    const seen = new Set();
    const out = [];
    for (const t of tests) {
      const trimmed = (t || '').trim();
      const key = trimmed.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  }

  function getKnownPatientNames() {
    const fromPP = (currentState?.perPatientResults || []).map(pr => pr.patient?.name).filter(Boolean);
    const fromPatients = (currentState?.patients || []).map(p => p.name).filter(Boolean);
    return [...new Set([...fromPP, ...fromPatients])];
  }

  // CPL-02: push the notepad's parsed test names to background.js so booking-check
  // verifies against them even if the agent never clicks RE-OPTIMIZE. Notepad feeds
  // the cart on explicit apply (unchanged), but verification must always know what
  // the agent noted — a detection-missed test the agent typed + booked should still
  // be diffable against the CRM order. Fire-and-forget; background unions + dedups.
  // Debounced so a burst of keystrokes collapses to ONE message (Codex #5):
  // each NOTEPAD_TESTS_UPDATED with an existing OMS booking re-runs booking-check,
  // so per-keystroke firing would stack racing verdict recomputes. 600ms after the
  // agent stops typing is responsive enough and fires at most once per pause.
  let notepadSyncTimer = null;
  function syncNotepadToBackground(parsed) {
    if (!currentConversationId) return;
    const names = [
      ...parsed.unassigned,
      ...[...parsed.perPatient.values()].flat(),
    ];
    const convId = currentConversationId;
    if (notepadSyncTimer) clearTimeout(notepadSyncTimer);
    notepadSyncTimer = setTimeout(() => {
      notepadSyncTimer = null;
      try {
        chrome.runtime.sendMessage({
          type: 'NOTEPAD_TESTS_UPDATED',
          payload: { conversationId: convId, tests: names },
        });
      } catch (_) { /* background may be asleep; next pipeline run re-syncs */ }
    }, 600);
  }

  function updateNotepadStatus() {
    const text = notepadInput.value;
    const knownNames = getKnownPatientNames();
    const parsed = parseNotepad(text, knownNames);
    const namedCount = [...parsed.perPatient.values()].reduce((n, arr) => n + arr.length, 0);
    const totalTests = namedCount + parsed.unassigned.length;
    notepadCountEl.textContent = String(totalTests);
    syncNotepadToBackground(parsed);

    const bits = [];
    if (totalTests === 0) {
      bits.push('Type tests above, then click RE-OPTIMIZE.');
    } else {
      bits.push(totalTests + ' test' + (totalTests === 1 ? '' : 's'));
      const matched = [...parsed.perPatient.keys()];
      if (matched.length) bits.push('routed to: ' + matched.join(', '));
      if (parsed.unassigned.length) {
        const target = knownNames.length > 1
          ? (currentState?.perPatientResults?.[activePatientIdx]?.patient?.name || 'active patient')
          : (knownNames[0] || 'patient');
        bits.push(parsed.unassigned.length + ' \u2192 ' + target);
      }
    }
    if (parsed.unmatched.length) {
      bits.push('\u26A0 unknown name: ' + parsed.unmatched.join(', '));
    }
    notepadStatusEl.textContent = bits.join(' \u00B7 ');
    notepadStatusEl.style.color = parsed.unmatched.length ? 'var(--yellow)' : 'var(--t3)';
  }

  function setNotepadDirty(dirty) {
    btnNotepadOptimize.disabled = !dirty;
    btnNotepadOptimize.style.opacity = dirty ? '1' : '0.4';
    btnNotepadOptimize.style.cursor = dirty ? 'pointer' : 'not-allowed';
  }

  function persistNotepad(convId, text, applied) {
    if (!convId) return;
    const key = 'notepad_' + convId;
    chrome.storage.local.set({ [key]: { text: text || '', applied: !!applied, ts: Date.now() } });
  }

  function loadNotepadForConversation(convId) {
    notepadInput.value = '';
    notepadStatusEl.textContent = '';
    notepadCountEl.textContent = '0';
    setNotepadDirty(false);
    if (!convId) return;
    const key = 'notepad_' + convId;
    chrome.storage.local.get([key], (stored) => {
      const entry = stored?.[key];
      if (entry && entry.text) {
        notepadInput.value = entry.text;
        notepadApplied.set(convId, !!entry.applied);
        updateNotepadStatus();
        // If text exists but was never applied, button should be live.
        setNotepadDirty(!entry.applied);
      } else {
        notepadApplied.delete(convId);
      }
    });
  }

  // Apply notepad on top of the latest optimizer result.
  // - Manual mode (silent:false): triggered by RE-OPTIMIZE button.
  // - Sticky mode (silent:true): triggered after a fresh pipeline run when
  //   notepad was previously applied — keeps notepad-added tests on cart
  //   instead of having the LLM auto-run silently wipe them.
  async function applyNotepadToOptimizer(opts) {
    if (!currentConversationId) return;
    const text = notepadInput.value;
    if (!text.trim()) return;
    const isSilent = !!opts?.silent;
    const knownNames = getKnownPatientNames();
    const parsed = parseNotepad(text, knownNames);

    const allParsed = [...parsed.unassigned, ...[...parsed.perPatient.values()].flat()];
    if (!allParsed.length) return;

    const isMulti = !!(currentState?.perPatientResults && currentState.perPatientResults.length > 1);
    const city = citySelect.value || currentState?.city;
    const phone = currentState?.phone || null;

    if (!city || city === '') {
      showError('Select a city to apply notepad');
      return;
    }

    if (!isSilent) {
      btnNotepadOptimize.disabled = true;
      btnNotepadOptimize.textContent = 'OPTIMIZING\u2026';
      btnNotepadOptimize.style.opacity = '0.6';
    }

    try {
      if (isMulti) {
        const promises = currentState.perPatientResults.map((pr, idx) => {
          const patientName = pr.patient?.name;
          let extras = parsed.perPatient.get(patientName) ? parsed.perPatient.get(patientName).slice() : [];
          // Active patient absorbs unassigned + tests from unrecognized-name lines
          if (idx === activePatientIdx) extras = extras.concat(parsed.unassigned);
          if (!extras.length) return Promise.resolve(null);
          const merged = dedupeTests([...(pr.patient?.tests || []), ...extras]);
          return fetch(API_BASE + '/api/optimize', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ tests: merged, city, gender: pr.patient?.gender, phone, conversationId: currentConversationId, agentEmail: currentAgentEmail }),
          }).then(r => r.ok ? r.json() : null).then(fresh => ({ idx, fresh, merged }));
        });
        const settled = await Promise.all(promises);
        for (const item of settled) {
          if (!item || !item.fresh) continue;
          const pr = currentState.perPatientResults[item.idx];
          pr.result = item.fresh;
          if (pr.patient) pr.patient.tests = item.merged;
        }
      } else {
        const merged = dedupeTests([...(currentState?.extracted || []), ...allParsed]);
        const resp = await fetch(API_BASE + '/api/optimize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ tests: merged, city, gender: currentState?.patientGender, phone, conversationId: currentConversationId, agentEmail: currentAgentEmail }),
        });
        if (!resp.ok) throw new Error('optimize ' + resp.status);
        const fresh = await resp.json();
        currentState.optimizeResult = fresh;
        currentState.extracted = merged;
      }

      notepadApplied.set(currentConversationId, true);
      persistNotepad(currentConversationId, text, true);
      renderResults(currentState.optimizeResult, currentState.perPatientResults);
      renderExtracted(currentState.extracted, false, false);

      fetch(API_BASE + '/api/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          conversationId: currentConversationId,
          event: isSilent ? 'notepad_reapplied' : 'notepad_optimize',
          metadata: {
            testCount: allParsed.length,
            patientCount: parsed.perPatient.size,
            unmatched: parsed.unmatched,
            silent: isSilent,
            clientTs: new Date().toISOString(),
          },
        }),
      }).catch(() => {});
    } catch (err) {
      console.warn('[copilot] notepad optimize failed:', err);
      if (!isSilent) showError('Notepad optimize failed: ' + err.message);
    } finally {
      if (!isSilent) {
        btnNotepadOptimize.textContent = 'RE-OPTIMIZE WITH NOTES';
        setNotepadDirty(false);
      }
    }
  }

  // Wire notepad events
  notepadInput.addEventListener('input', () => {
    persistNotepad(currentConversationId, notepadInput.value, false);
    if (currentConversationId) notepadApplied.set(currentConversationId, false);
    updateNotepadStatus();
    setNotepadDirty(notepadInput.value.trim().length > 0);
  });
  btnNotepadOptimize.addEventListener('click', () => applyNotepadToOptimizer({ silent: false }));
  btnNotepadClear.addEventListener('click', () => {
    notepadInput.value = '';
    if (currentConversationId) {
      notepadApplied.delete(currentConversationId);
      persistNotepad(currentConversationId, '', false);
    }
    updateNotepadStatus();
    setNotepadDirty(false);
  });

  // Display extension version pulled from manifest — agents/support can read
  // this to confirm what build they're running before reporting issues.
  let installedVersion = '0.0.0';
  try {
    if (chrome?.runtime?.getManifest) {
      installedVersion = chrome.runtime.getManifest().version || '0.0.0';
      if (hdrVersionEl) hdrVersionEl.textContent = 'v' + installedVersion;
    }
  } catch { /* ignore */ }

  // ── Update banner ─────────────────────────────────────────────────
  // Polls /api/extension-version. When server's latest > installed, shows
  // a non-blocking banner above the header. UI stays usable so agents
  // aren't locked out of their copilot mid-chat. Agent can dismiss for
  // the current latest-version; banner re-shows automatically if an even
  // newer version ships. Replaces the fullscreen blocker (4.1.0 → 4.1.3
  // 2026-04-28) that broke team trust.
  function compareVersions(a, b) {
    // Returns >0 if a>b, <0 if a<b, 0 if equal. Pads shorter to length.
    const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const da = pa[i] || 0;
      const db = pb[i] || 0;
      if (da !== db) return da - db;
    }
    return 0;
  }

  const DISMISS_KEY = 'copilotUpdateDismissed';
  function getDismissedVersion() {
    try { return localStorage.getItem(DISMISS_KEY) || ''; } catch { return ''; }
  }
  function setDismissedVersion(v) {
    try { localStorage.setItem(DISMISS_KEY, v); } catch { /* private mode */ }
  }

  async function checkForExtensionUpdate() {
    try {
      const resp = await fetch(API_BASE + '/api/extension-version', { credentials: 'omit' });
      if (!resp.ok) return;
      const data = await resp.json();
      const latest = data?.version;
      if (!latest) return;
      const banner = document.getElementById('updateBanner');
      if (!banner) return;
      const isOlder = compareVersions(latest, installedVersion) > 0;
      const dismissed = getDismissedVersion();
      // Re-show if a newer version than the one the agent dismissed has shipped.
      const isNewerThanDismissed = !dismissed || compareVersions(latest, dismissed) > 0;
      if (isOlder && isNewerThanDismissed) {
        const yours = document.getElementById('nudgeYourVersion');
        const ltst = document.getElementById('nudgeLatestVersion');
        if (yours) yours.textContent = installedVersion;
        if (ltst) ltst.textContent = latest;
        banner.dataset.latest = latest;
        banner.style.display = 'flex';
      } else {
        banner.style.display = 'none';
      }
    } catch { /* network blip — try again later */ }
  }

  const nudgeDismissBtn = document.getElementById('nudgeDismiss');
  if (nudgeDismissBtn) nudgeDismissBtn.addEventListener('click', () => {
    const banner = document.getElementById('updateBanner');
    if (!banner) return;
    const latest = banner.dataset.latest || '';
    if (latest) setDismissedVersion(latest);
    banner.style.display = 'none';
  });

  // Initial check on sidepanel open + every 5 min thereafter. Cheap GET,
  // single int comparison — won't drag on agent's chat.
  checkForExtensionUpdate();
  setInterval(checkForExtensionUpdate, 5 * 60 * 1000);

  // ── Sign-in banner (Task #10) ─────────────────────────────────────
  // Server enforces auth (T-108): without a app.example.org session,
  // /conversation 401s and the pipeline silently degrades to nothing —
  // the agent just saw PROCESSING forever. Banner names the fix.
  // Tri-state from background: 'authenticated' hides, 'unauthenticated'
  // shows, 'unknown' (server unreachable) leaves the banner as-is so a
  // network blip doesn't false-alarm signed-in agents.
  const signinBanner = document.getElementById('signinBanner');
  let authRecheckTimer = null;

  function applyAuthStatus(status) {
    if (!signinBanner) return;
    if (status === 'authenticated') {
      signinBanner.style.display = 'none';
      if (authRecheckTimer) { clearInterval(authRecheckTimer); authRecheckTimer = null; }
    } else if (status === 'unauthenticated') {
      signinBanner.style.display = 'flex';
      // Poll every 20s while visible so the banner disappears on its own
      // shortly after the agent signs in on the web app — no manual refresh.
      if (!authRecheckTimer) {
        authRecheckTimer = setInterval(() => {
          chrome.runtime.sendMessage({ type: 'SIDEPANEL_GET_AUTH' }, (resp) => {
            if (resp) { applyAuthStatus(resp.authStatus); currentAgentEmail = resp.agentEmail || null; }
          });
        }, 20 * 1000);
      }
    }
    // 'unknown' → no change
  }

  // Check on sidepanel open (background re-validates against /auth/me).
  chrome.runtime.sendMessage({ type: 'SIDEPANEL_GET_AUTH' }, (resp) => {
    if (resp) { applyAuthStatus(resp.authStatus); currentAgentEmail = resp.agentEmail || null; }
  });

  // --- Init ---
  // One-shot: ask background for the currently active conversation and
  // render whatever cached state we have. No polling — background pushes
  // CONVERSATION_CHANGED / OPTIMIZE_COMPLETE / MESSAGES_UPDATED events
  // when anything actually changes. This replaces two old intervals
  // (4s result-poll + 5s conversation cross-check) that burned cycles
  // even when nothing was happening.
  function requestConversation(attempt = 0) {
    chrome.runtime.sendMessage({ type: 'SIDEPANEL_REQUEST_MESSAGES', payload: {} }, (resp) => {
      // SW cold-start on slow machines drops the first ask (lastError /
      // undefined resp) — retry twice before declaring disconnected, else the
      // panel opens dead until some push event happens to arrive.
      if (chrome.runtime.lastError || !resp) {
        if (attempt < 2) { setTimeout(() => requestConversation(attempt + 1), 1000 * (attempt + 1)); return; }
        setConnected(false);
        return;
      }
      if (resp && !resp.error && resp.conversationId) {
        const isNewConversation = resp.conversationId !== currentConversationId;
        currentConversationId = resp.conversationId;
        updateContext(resp);
        if (resp.customProperties) renderProperties(resp.customProperties);
        if (resp.messages) renderMessageCount(resp.messages);
        setConnected(true); emptyState.style.display = 'none';

        if (isNewConversation) {
          resetConversationUI();
          loadNotepadForConversation(currentConversationId);
        }

        // Pull cached state once; background will push updates via events.
        chrome.runtime.sendMessage({
          type: 'SIDEPANEL_GET_STATE',
          payload: { conversationId: currentConversationId },
        }, (stateResp) => {
          if (stateResp?.state) {
            currentState = stateResp.state;
            applyState(currentState);
          }
        });
      } else setConnected(false);
    });
  }

  requestConversation();
})();
