// =============================================================
// Conversation Routes — Processing, extraction, optimization
// =============================================================

import { Router, type Request, type Response } from 'express';
import {
  findOptimalCombination,
  isPackageExcluded,
  getPackageConditionInfo,
  normalizeParam,
  semanticallyMatch,
  bookedCovers,
  chooseCartPath,
  PACKAGE_PREMIUM_THRESHOLD,
} from '../matching/index.js';
import {
  resolveTerms,
  loadReferenceData,
  isLoaded as isRefLoaded,
  detectInputMethodology,
  stripMethodologyFromName,
} from '../matching/reference-resolver.js';
import { getConversationMessages } from '../services/freshchat-client.js';
import { optionalAuth } from '../middleware/auth.js';
import { detectDemographics, validateDemographics } from '../services/demographics.js';
import { generateCustomerMessage } from '../services/customer-message.js';
import { logToFile } from '../utils/helpers.js';
import { ensureAbbreviations, ensureCatalog } from '../services/catalog-cache.js';
import { applyHeadcountQuantity } from '../matching/quantity.js';

const router = Router();

// ============================================================
// City validation helper — required for all city-sensitive endpoints
// ============================================================
// Known valid cities from catalog-cache.ts: BLR, DEL, NOA, HYD, MUM
const VALID_CITIES = new Set(['BLR', 'DEL', 'NOA', 'HYD', 'MUM']);

function requireCity(city: unknown): string {
  if (!city || typeof city !== 'string') {
    throw new Error('city required');
  }
  const cityUpper = city.toUpperCase();
  if (!VALID_CITIES.has(cityUpper)) {
    throw new Error(`city must be one of: ${Array.from(VALID_CITIES).sort().join(', ')}`);
  }
  return cityUpper;
}

// --- Conversation segmentation ---
// Freshchat conversations can span multiple bookings. A returning customer
// starts a new request with a greeting ("hi", "hello"). We only want to
// extract tests from the LATEST request segment.
// No manual segmentation — send the full conversation to the LLM with
// system events (resolved, assigned) as context markers. The LLM understands
// conversation flow and will focus on the current active request naturally.

// ============================================================
// GET /api/conversation/:id — fetch full conversation from Freshchat API
// Used by Chrome extension to get all messages (DOM only has visible ones)
// ============================================================
router.get('/conversation/:id', async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    if (!id) return res.status(400).json({ error: 'conversation ID required' });

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    console.log(`[conversation] GET /conversation/${id} (${isUuid ? 'UUID' : 'NUMERIC'})`);

    const messages = await getConversationMessages(id);
    console.log(`[conversation] Fetched ${messages.length} messages for ${id}`);
    res.json({ conversationId: id, messages, messageCount: messages.length });
  } catch (err: any) {
    console.error(`[conversation] Fetch FAILED for ${req.params.id}:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// Internal self-call to /api/optimize with a hard timeout. Node fetch has NO
// default timeout — a hung optimizer would freeze every agent's pipeline
// request forever (spec 001 SC-008). On timeout/error: null result, pipeline
// degrades per-patient instead of hanging.
const OPTIMIZE_TIMEOUT_MS = 15_000;
// Returns the optimizer JSON on success, or a {__optimizeFailed} sentinel on
// timeout / network error / non-200 — so callers can tell a genuine failure
// (show "optimization timed out, retry") apart from a successful-but-empty cart.
// A bare null used to conflate the two → a timed-out patient's cart silently
// vanished with only a server log. (deferred finding #G)
async function callOptimizeInternal(body: Record<string, unknown>): Promise<any | null> {
  try {
    const resp = await fetch(`http://localhost:${process.env.PORT || 3002}/api/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(OPTIMIZE_TIMEOUT_MS),
    });
    if (!resp.ok) {
      console.error('[pipeline] internal /optimize non-200:', resp.status);
      return { __optimizeFailed: 'error' };
    }
    return await resp.json();
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'TimeoutError';
    console.error('[pipeline] internal /optimize call failed:', err instanceof Error ? err.message : err);
    return { __optimizeFailed: isTimeout ? 'timeout' : 'error' };
  }
}

// ============================================================
// POST /api/process-conversation — unified pre-processing pipeline
//
// Input:  { messages: [{isAgent, text, fileUrl?, imageUrl?}], city: "BLR" }
// Pipeline: voice STT → serviceability → test extraction → optimization
// Output: { enriched messages, serviceability, extracted tests, optimizer result }
//
// REQUIREMENT: city is REQUIRED. Extension must source a real city before calling.
// No silent defaults to BLR — fail-loud on missing city.
// ============================================================
// ── Two-phase pipeline helpers (slim-v2 streaming UI) ────────────
// Phase 1 (extractPhase): media flags + LLM extraction + demographics —
// everything the side panel can usefully show BEFORE optimization.
// Phase 2 (optimizePhase): optimizer runs + demographic validation +
// pipeline-log. /process-conversation composes both (back-compat);
// the extension calls /extract then /optimize-extracted so detected
// tests render ~1.5s before optimizer cards.

export async function extractPhase(body: any): Promise<any> {
  const { messages } = body;
  const cityCode = requireCity(body.city);
  const startTime = Date.now();

  // ── LAYER 1: Media detection (flag only — no downloading or processing) ──
    const enrichedMessages: Array<{
      isAgent: boolean;
      text: string;
      timestamp?: string;
      actorType?: string;
      hasImage?: boolean;
      hasAudio?: boolean;
    }> = [];

    const mediaResults: Array<{
      index: number;
      type: 'voice' | 'image';
      url?: string;
    }> = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const enriched: (typeof enrichedMessages)[0] = {
        isAgent: !!msg.isAgent,
        text: msg.text || '',
        timestamp: msg.timestamp,
        actorType: msg.actorType,
      };

      // Detect audio/voice attachments (don't download or transcribe)
      // workflow-caught (2026-07-10): extension's msg.hasAudio/hasImage flags are
      // DOM-render-time snapshots — stale by the time this reaches the LLM (post
      // gone, upload failed, cached-but-vanished). Trusting the raw boolean caused
      // false "[Customer shared an image]" markers on plain-text messages. Fix:
      // require an actual resolved URL/data, never the bare flag alone.
      const fileUrl = msg.fileUrl || msg.audioUrl;
      const fileIsImage = fileUrl && /\.(jpg|jpeg|png|gif|webp|bmp|tiff?|svg|pdf|heic|heif)$/i.test(fileUrl);
      const audioUrl = fileIsImage ? undefined : fileUrl;
      if (audioUrl && !msg.isAgent) {
        enriched.hasAudio = true;
        mediaResults.push({ index: i, type: 'voice', url: audioUrl });
      }

      // Detect image attachments (don't download or process)
      const imageUrl = msg.imageUrl || (fileIsImage ? fileUrl : undefined);
      if ((msg.imageBase64 || imageUrl) && !msg.isAgent) {
        enriched.hasImage = true;
        mediaResults.push({ index: i, type: 'image', url: imageUrl });
      }

      enrichedMessages.push(enriched);
    }

    // ── LAYER 3: Test extraction (LLM) + optimization ──────────────
    // LLM gets catalog split into core (intersection across cities) + per-city
    // delta. Two prompt-cache breakpoints: block 1 (preamble + core) stays warm
    // across every city; block 2 (delta + rules) stays warm per city. Optimizer
    // still gets city-specific catalog for availability + pricing.
    const { ensureCoreAndCityDeltas } = await import('../services/catalog-cache.js');
    // Fetch conversation status in parallel with catalog loads (no added
    // latency) — lets the session trim detect a Freshchat reopen even when the
    // transcript has no boundary text. Fail-soft: null when no convo id / error.
    const convoId = body.conversationId as string | undefined;
    const { getConversationStatus } = await import('../services/freshchat-client.js');
    const [, catalog, catalogSplit, conversationStatus] = await Promise.all([
      ensureAbbreviations(),
      ensureCatalog(cityCode),
      ensureCoreAndCityDeltas(),
      convoId ? getConversationStatus(convoId) : Promise.resolve(null),
    ]);
    const cityDelta = catalogSplit.byCity[cityCode] || [];

    // LLM extraction — two-block cached prompt
    const { extractTestsFromConversation } = await import('../services/llm-extraction.js');
    // purpose: 'verify' (post-booking check) recovers the just-booked request
    // on a book→close chat so booking-check can diff vs the OMS order; default
    // 'cart' (sidepanel) keeps the hard boundary so booked tests aren't re-carted.
    const purpose = body.purpose === 'verify' ? 'verify' : 'cart';
    // CPL-03 same-day continuity: the cart path feeds the last 12h of the
    // conversation (not just the post-boundary slice) so a returning customer /
    // reconnected dropped chat keeps context. Tests booked earlier in that window
    // come back as `alreadyBookedTests` and are excluded from the cart below — the
    // anti-bleed guarantee is preserved (no double-booking) without hiding history.
    // The verify path keeps its boundary scan (windowMs omitted) untouched.
    const SAME_DAY_WINDOW_MS = 12 * 60 * 60 * 1000;
    const llmResult = await extractTestsFromConversation(
      enrichedMessages,
      { core: catalogSplit.core, delta: cityDelta },
      {
        conversationStatus: conversationStatus ?? undefined,
        purpose,
        windowMs: purpose === 'cart' ? SAME_DAY_WINDOW_MS : undefined,
      },
    );
    const alreadyBookedSet = new Set(
      (llmResult.alreadyBookedTests || []).map(t => t.trim().toLowerCase()),
    );
    // Exclude already-booked tests from the cart inputs (kept in the response for
    // display so the agent sees them, just not re-charged). Conservative: only
    // drops an exact-name match against the booked-window text.
    const extractedTests = alreadyBookedSet.size
      ? llmResult.tests.filter(t => !alreadyBookedSet.has(t.trim().toLowerCase()))
      : llmResult.tests;
    // Multi-patient orders optimize each patient's p.tests directly — they must
    // get the SAME already-booked exclusion or a booked test leaks back into a
    // per-patient cart (Codex re-review #NEW). Drop empty-tests patients only if
    // they had tests before (don't synthesize a phantom patient).
    const rawPerPatient = llmResult.perPatient || [];
    const perPatient = alreadyBookedSet.size
      ? rawPerPatient
          .map(p => ({
            ...p,
            tests: (p.tests || []).filter(t => !alreadyBookedSet.has(t.trim().toLowerCase())),
          }))
          // A patient whose tests were ALL already-booked has nothing left to
          // cart — drop the row so it doesn't render an empty/result:null patient
          // (Codex re-review). Patients that legitimately had no tests to begin
          // with are preserved (they were already [] before filtering).
          .filter((p, i) => p.tests.length > 0 || (rawPerPatient[i].tests || []).length === 0)
      : rawPerPatient;
    console.log(`[pipeline] ${messages.length} msgs → ${mediaResults.length} media, ${extractedTests.length} tests, ${perPatient.length} patients (${Date.now() - startTime}ms)`);

    const demographics = detectDemographics(enrichedMessages, body.properties);

    return {
    cityCode,
    startTime,
    messageCount: messages.length,
    mediaResults,
    extractedTests,
    perPatient,
    structured: llmResult.structured,
    demographics,
    // Surfaced so the sidepanel can distinguish a service outage (retry) from a
    // legitimately empty extraction. Undefined on success / clean-empty.
    extractionError: llmResult.error,
  };
}

interface OptimizePhaseInput {
  cityCode: string;
  extractedTests: string[];
  perPatient: Array<{ name: string; phone?: string; age?: string; gender?: string; address?: string; pincode?: string; confirmed_tests?: string[]; tests: string[]; quantity?: number }>;
  demographics: any;
  agentEmail: string | null;
  phone: string | null;
  conversationId: string | null;
  messageCount: number;
  extractStartTime?: number;
}

async function optimizePhase(input: OptimizePhaseInput) {
  const { cityCode, extractedTests, perPatient, demographics } = input;
  const startTime = input.extractStartTime ?? Date.now();

  // Run optimizer — per patient if multiple, single if one
  let optimizeResult: any = null;
  let perPatientResults: any[] = [];

  // Self-call context threaded through internal /optimize so optimize-log
  // inherits agent + phone + conversation attribution from this pipeline.
  const selfCallContext = {
    agentEmail: input.agentEmail,
    phone: input.phone,
    conversationId: input.conversationId,
  };

  // Unwrap the callOptimizeInternal sentinel: a {__optimizeFailed} object is a
  // timeout/error, NOT a valid cart. Returns {result, error} per call — NO shared
  // mutable state, so parallel per-patient runs can't cross-tag each other's
  // clean nulls (Codex #3). result:null + error lets the sidepanel show
  // "optimization timed out — retry" instead of an empty cart. (deferred #G)
  const unwrap = (r: any): { result: any; error?: string } => {
    if (r && r.__optimizeFailed) return { result: null, error: r.__optimizeFailed };
    return { result: r };
  };
  let optimizeError: string | undefined;

  if (perPatient.length > 1) {
    // Multiple patients: optimize each separately. The merged
    // (backward-compat) run fires IN PARALLEL with the per-patient runs.
    const patientOptPromises = perPatient.map(async (p) => {
      if (p.tests.length === 0) return { patient: p, result: null };
      const u = unwrap(await callOptimizeInternal({ tests: p.tests, city: cityCode, gender: p.gender, ...selfCallContext }));
      return { patient: p, result: u.result, optimizeError: u.error };
    });
    const mergedPromise = extractedTests.length > 0
      ? callOptimizeInternal({ tests: extractedTests, city: cityCode, ...selfCallContext })
      : Promise.resolve(null);
    const [patientResults, merged] = await Promise.all([
      Promise.all(patientOptPromises),
      mergedPromise,
    ]);
    perPatientResults = patientResults;
    const mu = unwrap(merged);
    if (mu.result) optimizeResult = mu.result;
    // Top-level flag = first per-patient (or merged) failure, for a panel banner.
    optimizeError = patientResults.find(r => r.optimizeError)?.optimizeError || mu.error;
  } else if (extractedTests.length > 0) {
    // Single patient or no patient info: optimize all together
    const u = unwrap(await callOptimizeInternal({ tests: extractedTests, city: cityCode, ...selfCallContext }));
    if (u.result) optimizeResult = u.result;
    optimizeError = u.error;

    // Class 6 (2026-07-10 manufacture run): unnamed-headcount multiplier —
    // "cost for 2 persons for essential package" with no 2nd name given
    // extracts as ONE perPatient entry with quantity=2. Scoped to price
    // fields only — items[]/coverage/params stay a single-person cart
    // (that's what OMS booking-form fill reads; multiplying items would
    // double-book tests per person). See matching/quantity.ts for the full
    // rationale + adversarial-verify hardening notes.
    const { result: scaledResult, droppedNamedQuantity } = applyHeadcountQuantity(perPatient, optimizeResult);
    optimizeResult = scaledResult;
    if (droppedNamedQuantity) {
      logToFile('pipeline-log.jsonl', {
        conversationId: input.conversationId,
        event: 'quantity_dropped_named_patient',
        patientName: droppedNamedQuantity.name,
        droppedQuantity: droppedNamedQuantity.quantity,
      });
    }
  }

  // ── LAYER 4: Demographics validation against the cart ────────────
  const demographicWarnings = optimizeResult?.result?.items
    ? validateDemographics(optimizeResult.result.items, demographics)
    : [];

  // DPMO measurement: persist what the 3 core features fired.
  logToFile('pipeline-log.jsonl', {
    conversationId: input.conversationId,
    agentEmail: input.agentEmail,
    city: cityCode,
    messageCount: input.messageCount,
    testsExtracted: extractedTests.length,
    demographicWarningCount: demographicWarnings.length,
    demographicWarnings: demographicWarnings.length > 0 ? demographicWarnings : undefined,
    methodOptionCount: optimizeResult?.methodOptions?.length || 0,
    uncoveredCount: optimizeResult?.uncoveredParams?.length || 0,
    processingTimeMs: Date.now() - startTime,
  });

  return { optimizeResult, perPatientResults, demographicWarnings, optimizeError };
}

router.post('/process-conversation', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { messages, conversationId: bodyConvId } = req.body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages array required' });
    }
    if (!req.body.city) {
      return res.status(400).json({ error: 'city required' });
    }
    const pipelineUser = (req as any).user as { email: string } | undefined;
    const agentEmail = pipelineUser?.email || (req.body.agentEmail as string | undefined) || null;

    const e = await extractPhase(req.body);
    const o = await optimizePhase({
      cityCode: e.cityCode,
      extractedTests: e.extractedTests,
      perPatient: e.perPatient,
      demographics: e.demographics,
      agentEmail,
      phone: (req.body.phone as string | undefined) || null,
      conversationId: bodyConvId || null,
      messageCount: e.messageCount,
      extractStartTime: e.startTime,
    });

    res.json({
      pipeline: {
        messageCount: e.messageCount,
        mediaProcessed: e.mediaResults.length,
        serviceabilityChecks: 0,
        testsExtracted: e.extractedTests.length,
        demographicWarnings: o.demographicWarnings.length,
        ordersFetched: 0,
        processingTimeMs: Date.now() - e.startTime,
      },
      media: e.mediaResults,
      serviceability: [],
      demographics: e.demographics.source !== 'unknown' ? e.demographics : undefined,
      demographicWarnings: o.demographicWarnings.length > 0 ? o.demographicWarnings : undefined,
      patients: e.structured?.patients || [],
      orders: [],
      phone: undefined,
      extracted: e.extractedTests,
      optimizeResult: o.optimizeResult,
      perPatientResults: o.perPatientResults.length > 0 ? o.perPatientResults : undefined,
      city: e.cityCode,
      extractionError: e.extractionError,
      optimizeError: o.optimizeError,
    });
  } catch (err: any) {
    console.error('Pipeline error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/extract — phase 1 only (slim-v2 streaming UI).
// Media flags + LLM extraction + demographics. The extension renders
// these immediately, then calls /optimize-extracted for the cart.
// ============================================================
router.post('/extract', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { messages } = req.body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages array required' });
    }
    if (!req.body.city) {
      return res.status(400).json({ error: 'city required' });
    }
    const e = await extractPhase(req.body);
    res.json({
      media: e.mediaResults,
      demographics: e.demographics.source !== 'unknown' ? e.demographics : undefined,
      patients: e.structured?.patients || [],
      extracted: e.extractedTests,
      perPatient: e.perPatient,
      city: e.cityCode,
      extractionError: e.extractionError,
      messageCount: e.messageCount,
      extractMs: Date.now() - e.startTime,
      extractStartedAt: e.startTime,
    });
  } catch (err: any) {
    console.error('Extract error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/optimize-extracted — phase 2 (slim-v2 streaming UI).
// Body: output of /extract (+ phone/conversationId). Runs the
// optimizer + demographic validation + pipeline-log.
// ============================================================
router.post('/optimize-extracted', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { extracted, perPatient, city, demographics, conversationId, phone, messageCount, extractStartedAt } = req.body;
    if (!Array.isArray(extracted)) {
      return res.status(400).json({ error: 'extracted array required' });
    }
    if (!city) {
      return res.status(400).json({ error: 'city required' });
    }
    const pipelineUser = (req as any).user as { email: string } | undefined;
    const agentEmail = pipelineUser?.email || (req.body.agentEmail as string | undefined) || null;

    const o = await optimizePhase({
      cityCode: requireCity(city),
      extractedTests: extracted,
      perPatient: Array.isArray(perPatient) ? perPatient : [],
      demographics: demographics || { source: 'unknown' },
      agentEmail,
      phone: (phone as string | undefined) || null,
      conversationId: conversationId || null,
      messageCount: messageCount || 0,
      extractStartTime: typeof extractStartedAt === 'number' ? extractStartedAt : undefined,
    });

    res.json({
      demographicWarnings: o.demographicWarnings.length > 0 ? o.demographicWarnings : undefined,
      optimizeResult: o.optimizeResult,
      perPatientResults: o.perPatientResults.length > 0 ? o.perPatientResults : undefined,
      city: requireCity(city),
      optimizeError: o.optimizeError,
    });
  } catch (err: any) {
    console.error('Optimize-extracted error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/optimize { tests: ["cbc", "lft", "vitamin d"], city: "BLR" }
//
// V6 PARITY: Full greedy set-cover optimizer
// 1. Resolve each input to OMS test/package name + params
// 2. Union ALL params into a deduplicated "need" set
// 3. Run greedy optimizer on full param set (tests + non-excluded packages)
// 4. Compare greedy result cost vs direct items cost → pick cheaper
// 5. Apply 1500 rule (packages in low-value cart → re-run tests-only)
// 6. Traceback: map optimal items to original requests → coveredByOther
// 7. Collect condition-specific options + high-bonus options for display
// ============================================================
router.post('/optimize', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { tests: inputTests, gender: patientGender } = req.body;
    if (!inputTests || !Array.isArray(inputTests) || inputTests.length === 0) {
      return res.status(400).json({ error: 'tests array required' });
    }
    if (!req.body.city) {
      return res.status(400).json({ error: 'city required' });
    }

    const cityCode = requireCity(req.body.city);
    const [abbrevs, rawCatalog] = await Promise.all([
      ensureAbbreviations(),
      ensureCatalog(cityCode),
    ]);

    // Filter catalog by patient gender (exclude gender-specific items for the wrong gender)
    const genderFilter = (item: { gender?: string }) => {
      if (!patientGender || !item.gender) return true;
      const ig = item.gender.toLowerCase();
      if (ig === 'both' || ig === '') return true;
      return ig === patientGender.toLowerCase();
    };
    // PriorityPass subscription is no longer sold to new customers — strip from
    // optimiser catalog so it can never be suggested. Existing subscribers are
    // handled out-of-band (not via agent-copilot).
    const isPriorityPassPackage = (item: { id?: number | string; name?: string }) =>
      String(item.id ?? '') === '5738' || /\bpriority\s*pass\b/i.test(item.name ?? '');
    const catalog = {
      ...rawCatalog,
      tests: rawCatalog.tests.filter(genderFilter),
      packages: rawCatalog.packages.filter(genderFilter).filter(p => !isPriorityPassPackage(p)),
    };

    // ── STEP 1: Resolve each input via Reference Table ──────────────
    // Single lookup: alias → canonical → params
    // Fallback: param alias → raw param name → requiredParams
    // No confidence gates, no embedding fallback, deterministic 1:1
    if (!isRefLoaded()) loadReferenceData();

    const normalizedInputs = inputTests.map((raw: string) =>
      raw.replace(/[\/\\]/g, ' ').replace(/\s+/g, ' ').trim()
    );

    const { resolved: refResolved, requiredParams: refParams, requiredMethods: refMethods, unmatched: refUnmatched, notInCity: refNotInCity } =
      resolveTerms(normalizedInputs, cityCode);

    // Build downstream-compatible data structures
    const requestToParams: Record<string, {
      apiName: string;
      params: string[];
      itemType: 'test' | 'package' | 'not_found';
      matchedId?: string | number;
      matchedPrice?: number;
      matchedParams?: string[];
    }> = {};

    const unavailableTests: Array<{ name: string; originalName: string; reason: string }> = [];
    const resolvedTests: { input: string; resolved: string | null; params: string[]; direct: boolean }[] = [];
    const allRequiredParams = new Set<string>();
    let userRequestedPackage = false;
    // Packages the customer explicitly named (e.g. "I want Full Body Checkup").
    // Passed into the optimizer so they bypass the 20% bonus rejection and
    // get a soft sort preference. Tracked by ID so package-path evaluation
    // and warning computation can both reference them.
    const requestedPackageIds = new Set<number | string>();

    for (const r of refResolved) {
      const requestKey = r.resolutionKey || r.input;
      switch (r.status) {
        case 'matched': {
          // Canonical match — use params from reference table, price from city availability
          const params = r.params.map(normalizeParam);

          // Find the catalog entry for ID and exact price
          const catalogTest = catalog.tests.find(t => t.name === r.canonical);
          const catalogPkg = catalog.packages.find(p => p.name === r.canonical);
          const catalogEntry = catalogTest || catalogPkg;

          // SELF-PARAM LEAF TEST → book EXACTLY this test, do NOT route through
          // param-coverage. Bug 2026-06-17: "Serum Calcium" resolves to canonical
          // "Calcium" whose reference param is also "Calcium". Adding that param to
          // the required set let the greedy optimizer cover it with ANY same-param
          // test — and "Calcium, 24 hrs Urine" (different specimen, ₹240) undercut
          // the serum "Calcium" (₹270) and won. When the resolved canonical IS a
          // bookable single-test whose only param is itself, the agent asked for
          // THAT test by name — direct-add it (no param-coverage substitution).
          // Class fix: also covers "Serum Mg" → Magnesium-urine and any serum/urine
          // (or other specimen/variant) pair that shares a self-referential param.
          const isSelfParamLeaf =
            r.type === 'test' &&
            !!catalogTest &&
            params.length === 1 &&
            params[0] === normalizeParam(r.canonical!);

          if (!isSelfParamLeaf) {
            params.forEach(p => allRequiredParams.add(p));
          }

          if (r.type === 'package') {
            userRequestedPackage = true;
            if (catalogEntry?.id != null) requestedPackageIds.add(catalogEntry.id);
          }

          requestToParams[requestKey] = {
            apiName: r.omsName!,
            // Empty params for a self-param leaf → it falls into directAddItems
            // (the params.length === 0 path below) and books the exact catalog test.
            params: isSelfParamLeaf ? [] : params,
            itemType: r.type || 'test',
            matchedId: catalogEntry?.id,
            matchedPrice: r.price ?? catalogEntry?.price ?? 0,
            matchedParams: r.params,
          };
          resolvedTests.push({ input: r.input, resolved: r.omsName!, params: r.params, direct: true });
          break;
        }
        case 'param_match': {
          // Sub-parameter match — add param directly to required set
          const params = r.params.map(normalizeParam);
          params.forEach(p => allRequiredParams.add(p));
          requestToParams[requestKey] = {
            apiName: r.paramName || r.input,
            params,
            itemType: 'test',
          };
          resolvedTests.push({ input: r.input, resolved: r.paramName || r.input, params: r.params, direct: false });
          break;
        }
        case 'not_in_city': {
          unavailableTests.push({ name: r.input, originalName: r.omsName || r.input, reason: 'not_in_city' });
          resolvedTests.push({ input: r.input, resolved: r.omsName || null, params: [], direct: false });
          break;
        }
        case 'unmatched': {
          unavailableTests.push({ name: r.input, originalName: r.input, reason: 'not_found' });
          resolvedTests.push({ input: r.input, resolved: null, params: [], direct: false });
          break;
        }
      }
    }

    // Items with NO params must be added directly to the cart (can't be set-covered)
    // Dedup by matchedId: requestToParams is keyed by RAW input, so the same
    // self-param-leaf test (e.g. "Calcium" + "Serum Calcium" → id 31) arrives once
    // per distinct spoken form. Without this guard each form pushes the same id,
    // inflating the mandatory direct-add amount used in greedy path comparison.
    // finalItems is id-deduped downstream, but path selection must use the same
    // one-line-per-ID baseline. CPL-04.
    const directAddItems: Array<{ id: string | number; name: string; price: number; itemType: 'test' | 'package' }> = [];
    const seenDirectAddIds = new Set<number | string>();
    for (const [, data] of Object.entries(requestToParams)) {
      if (data.params.length === 0 && data.matchedId != null) {
        if (seenDirectAddIds.has(data.matchedId)) continue;
        seenDirectAddIds.add(data.matchedId);
        directAddItems.push({ id: data.matchedId, name: data.apiName, price: data.matchedPrice || 0, itemType: data.itemType === 'package' ? 'package' : 'test' });
      }
    }

    const requiredParamsArray = [...allRequiredParams];
    console.log(`[optimize] ${inputTests.length} inputs → ${Object.keys(requestToParams).length} resolved, ${requiredParamsArray.length} unique params, ${directAddItems.length} direct-add`);
    for (const r of refResolved) {
      if (r.status === 'matched' || r.status === 'param_match') {
        console.log(`[optimize] "${r.input}" → ${r.canonical || r.paramName} (${r.status}, ${r.params.length} params)`);
      } else {
        console.log(`[optimize] "${r.input}" → ${r.status.toUpperCase()}`);
      }
    }

    // ── Rule 3 (pre-optimizer): detect methodology-neutral tests with
    //    multiple catalog variants. Computed here so it's available in
    //    the early-return path AND can be refined against finalItems later.
    type MethodVariant = {
      id: number | string;
      name: string;
      price: number;
      method: string;
      params: string[];
    };
    type MethodOption = {
      input: string;
      canonical: string;
      variants: MethodVariant[];
    };
    let methodOptions: MethodOption[] = [];
    {
      const seenRoots = new Set<string>();
      for (const r of refResolved) {
        if (r.inputMethod) continue; // customer named a method

        let root: string;
        let displayInput: string;
        let canonicalForDisplay: string;
        if (r.status === 'matched' && r.type === 'test' && r.canonical) {
          root = stripMethodologyFromName(r.canonical);
          displayInput = r.input;
          canonicalForDisplay = r.canonical;
        } else if (r.status === 'param_match' && r.paramName) {
          // Input resolved to a parameter (used inside some test). If the
          // param name happens to be the root of multiple methodology
          // variants in the catalog, surface them.
          root = stripMethodologyFromName(r.paramName);
          displayInput = r.input;
          canonicalForDisplay = r.paramName;
        } else if (r.status === 'unmatched') {
          root = stripMethodologyFromName(r.input);
          displayInput = r.input;
          canonicalForDisplay = r.input;
        } else {
          continue;
        }

        if (!root || seenRoots.has(root)) continue;
        seenRoots.add(root);

        const variantTests = catalog.tests.filter(t =>
          t.isPatientAvailable && t.isActive &&
          stripMethodologyFromName(t.name) === root,
        );
        if (variantTests.length < 2) continue;

        methodOptions.push({
          input: displayInput,
          canonical: canonicalForDisplay,
          variants: variantTests.map(v => ({
            id: v.id,
            name: v.name,
            price: v.price,
            method: detectInputMethodology(v.name) || 'default',
            params: v.params || [],
          })).sort((a, b) => a.price - b.price),
        });
      }
    }

    if (requiredParamsArray.length === 0 && directAddItems.length === 0) {
      // Pre-return dedupe: when ALL inputs failed (not_in_city or not_found),
      // we exit here without going through STEP 6a-2. Apply the same dedupe
      // inline so the early-return path doesn't ship duplicate Not Available
      // rows for the same canonical (e.g. "KFT" + "RFT" both pointing to
      // "Kidney Function Test with Electrolytes (KFT / RFT)").
      const seen = new Set<string>();
      for (let i = unavailableTests.length - 1; i >= 0; i--) {
        const key = (unavailableTests[i].originalName || unavailableTests[i].name || '').toLowerCase().trim();
        if (!key) continue;
        if (seen.has(key)) unavailableTests.splice(i, 1);
        else seen.add(key);
      }
      // Silent-drop net (early-return twin of the main-path net): the main
      // coverageMap net runs AFTER this return, so a resolved input that reaches
      // the early-return yet sits in NO bucket (not unavailable, not a method
      // choice) would vanish here. Defensive: surface it as not_bookable. Exact
      // normalized-name dedup — never double-flags an already-surfaced test.
      {
        const normE = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const unavailN = new Set(unavailableTests.map(u => normE(u.originalName || u.name)));
        const methodN = new Set((methodOptions || []).flatMap(mo => [normE(mo.input), normE(mo.canonical)]));
        for (const rt of resolvedTests) {
          if (!rt.resolved) continue;
          const rn = normE(String(rt.resolved));
          const inN = normE(rt.input);
          if (!rn) continue;
          if (unavailN.has(rn) || unavailN.has(inN)) continue;
          if (methodN.has(rn) || methodN.has(inN)) continue;
          unavailableTests.push({ name: String(rt.resolved), originalName: String(rt.resolved), reason: 'not_bookable' });
          unavailN.add(rn);
        }
      }
      return res.json({
        resolved: resolvedTests,
        result: { items: [], uncoveredParams: [], highBonusOptions: [] },
        cartTotal: 0,
        city: cityCode,
        unavailableTests,
        coveredByOther: [],
        conditionSpecificOptions: [],
        methodOptions,
        savedAmount: 0,
        quality: { resolutionRate: 0, inputCount: inputTests.length, resolvedCount: 0, uncoveredCount: 0, itemCount: 0 },
      });
    }

    // ── STEP 2: Build direct items total (baseline cost) ─────────────
    // What would it cost to just add each resolved item individually?
    // Includes both tests AND user-requested packages so the cost
    // comparison doesn't artificially favor "direct" by dropping packages.
    const directItemsById = new Map<string | number, { name: string; price: number; params: string[]; itemType: 'test' | 'package' }>();
    for (const [, data] of Object.entries(requestToParams)) {
      if (data.matchedId != null) {
        if (!directItemsById.has(data.matchedId)) {
          directItemsById.set(data.matchedId, {
            name: data.apiName,
            price: data.matchedPrice || 0,
            params: data.matchedParams || [],
            itemType: data.itemType === 'package' ? 'package' : 'test',
          });
        }
      }
    }
    // Intra-direct coverage dedup (field bug 2026-07-02): an explicitly
    // requested package and its constituent tests ALL land here as "direct"
    // items — the direct branch then billed Calcium + ESR alongside Full Body
    // Checkup - Essential (whose allParams contain both), and the inflated
    // directTotal skewed the path comparison toward that bloated cart. Drop
    // any direct item whose every param is covered by a DIFFERENT direct
    // package's allParams; dropped items are not silently lost — STEP 6's
    // traceback reports them in coveredByOther ("included in <package>").
    {
      const pkgEntries = [...directItemsById.entries()].filter(([, t]) => t.itemType === 'package');
      if (pkgEntries.length > 0) {
        const pkgAllParams = new Map(pkgEntries.map(([id, t]) => {
          const cat = catalog.packages.find(p => p.id === id || p.name === t.name);
          return [id, ((cat?.allParams || t.params || []) as string[]).map(normalizeParam)] as const;
        }));
        for (const [id, t] of [...directItemsById.entries()]) {
          const own = (t.params && t.params.length ? t.params : [t.name]).map(normalizeParam);
          // bookedCovers, not raw semanticallyMatch: its variant veto blocks
          // deleting a requested "Vitamin D3" because the package carries the
          // generic "Vitamin D" param (adversarial-verify catch 2026-07-02).
          const covered = pkgEntries.some(([pid]) => pid !== id &&
            own.every(rp => (pkgAllParams.get(pid) || []).some(ip => bookedCovers(rp, ip))));
          if (covered) directItemsById.delete(id);
        }
      }
    }
    const directTotal = [...directItemsById.values()].reduce((sum, t) => sum + t.price, 0);

    // ── STEP 3: Run greedy optimizer on FULL param set ───────────────
    // Separate packages: allowed vs condition-excluded
    const allowedPackages = catalog.packages.filter(
      p => !isPackageExcluded(p.name, catalog.watchlist, inputTests),
    );
    const conditionExcludedPackages = catalog.packages.filter(
      p => p.isPatientAvailable && p.isActive && isPackageExcluded(p.name, catalog.watchlist, inputTests),
    );

    let optResult = findOptimalCombination(requiredParamsArray, catalog.tests, allowedPackages, refMethods, requestedPackageIds);
    let optimalItems = optResult.items || [];
    let uncoveredParams = optResult.uncoveredParams || [];
    let highBonusOptions = optResult.highBonusOptions || [];

    // ── STEP 4: (reserved) ──────────────────────────────────────────
    // The legacy ₹1500 rule (re-run tests-only when cart <1500 with packages)
    // has moved to a post-optimizer fallback after finalItems is built.
    // See the "₹1500 fallback" block below — it replaces the entire cart
    // with direct-booking lines when the optimized total is ≤1500.

    // ── STEP 5: Compare greedy vs direct vs PACKAGE PATH → pick cheapest ──
    const greedyTotal = optimalItems.reduce((sum, item) => sum + (item.price || 0), 0);

    // PACKAGE PATH: For each active package, calculate package + remaining uncovered tests.
    // This catches cases where a package (e.g., Essential ₹1599) is cheaper than individual tests
    // even though the 20% bonus rule filtered it from greedy set cover.
    let bestPackagePath: { pkg: any; remaining: any[]; total: number; coveredDirectAddIds: Set<string | number> } | null = null;
    // Package path: include greedy-allowed + premium-excluded (Full Body, Executive, etc.)
    // Still exclude disease and demographic packages (children, women, men) unless user matches
    const premiumExcluded = conditionExcludedPackages.filter(pkg => {
      const entry = catalog.watchlist.find(w => w.packageName.toLowerCase() === pkg.name.toLowerCase());
      return entry && entry.primaryCondition.category === 'premium';
    });
    const packagePathCandidates = [...allowedPackages, ...premiumExcluded];
    console.log(`[optimize] Evaluating ${packagePathCandidates.length} package path candidates (${allowedPackages.length} greedy-allowed + ${premiumExcluded.length} premium)`);
    for (const pkg of packagePathCandidates) {
      // Already filtered above — no need to re-check
      const pkgParamsNorm = (pkg.allParams || []).map(normalizeParam);
      // How many required params does this package cover? Use semanticallyMatch for fuzzy matching
      const covered = requiredParamsArray.filter(p => pkgParamsNorm.some(pp => semanticallyMatch(p, pp)));
      if (covered.length < 2) continue; // Must cover at least 2 required params

      // Remaining uncovered params after this package
      const coveredSet = new Set(covered);
      const uncoveredAfterPkg = requiredParamsArray.filter(p => !coveredSet.has(p));

      // Fast path: if package covers everything, no remaining to calculate
      let remaining: any[] = [];
      if (uncoveredAfterPkg.length > 0 && uncoveredAfterPkg.length <= 20) {
        // Only run recursive optimizer for small remaining sets (≤20 params)
        // Large remaining sets mean this package is a poor fit — skip expensive recursion
        const remainingResult = findOptimalCombination(
          uncoveredAfterPkg,
          catalog.tests,
          allowedPackages.filter(p => p.id !== pkg.id),
          refMethods,
          requestedPackageIds,
        );
        remaining = remainingResult.items;
      } else if (uncoveredAfterPkg.length > 20) {
        // Estimate remaining cost from direct test prices (fast, no recursion)
        for (const [, data] of Object.entries(requestToParams)) {
          if (data.params.length === 0) continue;
          const anyUncovered = data.params.some(p => !coveredSet.has(p));
          if (anyUncovered && data.matchedId != null) {
            remaining.push({ id: data.matchedId, name: data.apiName, price: data.matchedPrice || 0, matchType: data.itemType === 'package' ? 'package' : 'test' });
          }
        }
      }

      // Check if this package includes any direct-add items (0-param tests like B12, Ferritin)
      const pkgTestNames = new Set((pkg.tests || []).map((t: any) => t.name?.toLowerCase()));
      const coveredDirectAdds = directAddItems.filter(da => pkgTestNames.has(da.name.toLowerCase()));
      const savedFromDirectAdds = coveredDirectAdds.reduce((s, da) => s + da.price, 0);

      const pathTotal = pkg.price + remaining.reduce((s: number, r: any) => s + (r.price || 0), 0)
        + directAddItems.reduce((s, da) => s + da.price, 0) - savedFromDirectAdds;

      if (covered.length >= 2 && pkg.name.toLowerCase().includes('essential')) {
        console.log(`[optimize] ESSENTIAL debug: ${pkg.name} ₹${pkg.price}, covers ${covered.length}/${requiredParamsArray.length} params, ${coveredDirectAdds.length} direct-adds (${coveredDirectAdds.map(d=>d.name).join(',')}), path ₹${pathTotal}`);
      }
      if (covered.length >= 3) {
        console.log(`[optimize] Package candidate: ${pkg.name} ₹${pkg.price}, covers ${covered.length} params, ${coveredDirectAdds.length} direct-adds saved ₹${savedFromDirectAdds}, path total ₹${pathTotal}`);
      }
      // Unrounded for the cap check — rounding let 20.01-20.49% bonus slip
      // past the >20 gate while the greedy layer (float compare) rejected
      // the same candidate. Rounded copy kept for display only.
      const pkgBonusRaw = pkgParamsNorm.length > 0
        ? ((pkgParamsNorm.length - covered.length) / pkgParamsNorm.length) * 100
        : 0;
      const pkgBonusPercent = Math.round(pkgBonusRaw);

      // Package path: 20% bonus cap enforced. A 30-param package that covers
      // 1 requested test is 96% bonus — rejected even if cheaper. The customer
      // asked for 1 thing; bundling 29 extras is overkill and creates sample
      // collection overhead + customer confusion. This matches the greedy
      // optimizer's bonus rule and overrides the previous "cost decides" policy.
      // EXCEPTION: if the customer explicitly named this package, the cap
      // is bypassed — they asked for it, surface it. Soft-pin still applies
      // downstream (it has to win on cost vs alternatives).
      const isRequestedPkg = requestedPackageIds.has(pkg.id);
      if (pkgBonusRaw > 20 && !isRequestedPkg) {
        if (covered.length >= 3) {
          console.log(`[optimize] Package rejected on 20% bonus cap: ${pkg.name} (${pkgBonusPercent}% bonus)`);
        }
        continue;
      }
      if (pkgBonusRaw > 20 && isRequestedPkg) {
        console.log(`[optimize] Package bonus cap bypassed (customer-requested): ${pkg.name} (${pkgBonusPercent}% bonus)`);
      }

      if (!bestPackagePath || pathTotal < bestPackagePath.total) {
        bestPackagePath = {
          pkg: {
            id: pkg.id, name: pkg.name, price: pkg.price,
            params: pkg.allParams || [], matchType: 'package' as const,
            bonusPercent: pkgBonusPercent,
            coveredParams: covered,
          },
          remaining,
          total: pathTotal,
          coveredDirectAddIds: new Set(coveredDirectAdds.map(da => da.id)),
        };
      }
    }

    // Pick the cart path under the documented package policy. Below ₹5K of
    // requested individual tests, a proactive package wins ONLY when actually
    // cheaper. At/above ₹5K (or when customer named a package), the existing
    // ₹200 tolerance remains. The individual baseline is `directTotal` alone:
    // directItemsById already includes 0-param/direct-add tests, so adding
    // directAddItems again double-counted D/B12 and made packages look cheaper.
    let finalItems: any[];
    let usedGreedy: boolean;
    let selectedPackagePath = false;
    const directTotal2 = directTotal; // baseline

    const directAddTotalForGreedy = directAddItems.reduce((s, da) => s + da.price, 0);
    const greedyPlusDirectAdds = greedyTotal + directAddTotalForGreedy;
    const greedyHasPackage = optimalItems.some(item => item.matchType === 'package');
    const pathChoice = chooseCartPath({
      bestPackageTotal: bestPackagePath?.total ?? null,
      greedyTotal: greedyPlusDirectAdds,
      greedyHasPackage,
      individualTotal: directItemsById.size > 0 ? directTotal2 : null,
      customerRequestedPackage: requestedPackageIds.size > 0,
    });

    const buildDirectPathItems = () => [...directItemsById.entries()].map(([id, t]) => {
      // For packages, look up allParams from catalog so traceback has full coverage data
      const catalogPkg = t.itemType === 'package'
        ? catalog.packages.find(p => p.id === id || p.name === t.name)
        : undefined;
      return {
        id,
        name: t.name,
        price: t.price,
        params: t.params,
        allParams: catalogPkg?.allParams,
        matchType: t.itemType as 'test' | 'package',
        bonusPercent: 0,
        coveredParams: t.params.map(normalizeParam),
      };
    });

    if (pathChoice === 'package-path' && bestPackagePath) {
      // Package path wins: either cheaper, or within ₹200 and more comprehensive
      const nonPackageBaseline = greedyHasPackage
        ? directTotal2
        : Math.min(greedyPlusDirectAdds, directTotal2);
      const premium = bestPackagePath.total - nonPackageBaseline;
      finalItems = [bestPackagePath.pkg, ...bestPackagePath.remaining];
      usedGreedy = false;
      selectedPackagePath = true;
      if (premium > 0) {
        console.log(`[optimize] Package path wins (₹${premium} premium within ₹${PACKAGE_PREMIUM_THRESHOLD} threshold): ${bestPackagePath.pkg.name} ₹${bestPackagePath.total} vs individual ₹${nonPackageBaseline}`);
      } else {
        console.log(`[optimize] Package path wins: ${bestPackagePath.pkg.name} ₹${bestPackagePath.total} < greedy+direct ₹${greedyPlusDirectAdds}`);
      }
    } else if (pathChoice === 'greedy') {
      finalItems = optimalItems;
      usedGreedy = true;
    } else {
      // Direct items are cheaper — use them
      finalItems = buildDirectPathItems();
      usedGreedy = false;
    }

    // Add direct-add items (tests with no params — standalone, can't be set-covered)
    // Skip items already covered by a package path
    const pkgCoveredIds = selectedPackagePath
      ? (bestPackagePath?.coveredDirectAddIds || new Set<string | number>())
      : new Set<string | number>();
    for (const da of directAddItems) {
      // Skip if already in finalItems or covered by package
      if (finalItems.some(item => item.id === da.id || item.name === da.name)) continue;
      if (pkgCoveredIds.has(da.id)) continue;
      // Covered-by-selected-item guard (field bug 2026-07-02): when every
      // request resolves exact (params come back empty), allRequiredParams is
      // empty → the package path never runs → pkgCoveredIds is empty — so
      // tests already INSIDE an explicitly-requested package (Calcium + ESR in
      // Full Body Checkup - Essential) were added as PAID line items. Same
      // coverage semantics as STEP 6; the skipped item is not silently
      // dropped — STEP 6's traceback then reports it in coveredByOther
      // ("included in <package>") because it's no longer a direct match.
      const daNorm = normalizeParam(da.name);
      const coveredByExisting = finalItems.some(item =>
        ((item.allParams || item.params || []) as string[])
          .some(ip => bookedCovers(daNorm, normalizeParam(ip))));
      if (coveredByExisting) continue;
      finalItems.push({
        id: da.id,
        name: da.name,
        price: da.price,
        params: [],
        matchType: da.itemType as 'test' | 'package',
        bonusPercent: 0,
        coveredParams: [],
      });
    }

    // ── Recompute uncoveredParams against finalItems ─────────────────
    // The greedy optResult at line 614 may have picked a different combo
    // than what won (greedy vs bestPackagePath vs direct). Its
    // uncoveredParams reflects greedy's leftovers, not the cart's. When
    // finalItems contains a package whose allParams covers what greedy
    // missed (e.g. FBC-Essential), the response was reporting "uncovered"
    // params that are in fact covered by the chosen package — surfacing
    // as 16 fake red rows of CBC + LFT sub-params in the sidepanel.
    // Recompute against the actual finalItems' coverage union here so
    // the response matches the cart.
    {
      // Recompute uncovered params against finalItems' coverage union.
      // CRITICAL FIX (#11/#12): don't blanket-add item.name as a pseudo-param.
      // Instead: a required param is covered if (a) some item lists it in params,
      // OR (b) some item's NAME semantically matches that specific required param.
      // This prevents false "uncovered" for direct-add 0-param tests (e.g. a test
      // named "Potassium Standalone" with params=[] must still cover required "potassium").
      const getItemCoverage = (item: any): string[] => {
        const coverage: string[] = [];
        const itemParamsRaw = (item.allParams || item.params || []) as string[];
        for (const p of itemParamsRaw) {
          coverage.push(normalizeParam(p));
        }
        // Only add item.name if it's a 0-param item (the genuine "test name IS the param" case).
        // Multi-param items (packages) have their params listed; name is descriptive only.
        if (item.name && itemParamsRaw.length === 0) {
          coverage.push(normalizeParam(item.name));
        }
        return coverage;
      };

      uncoveredParams = requiredParamsArray.filter(rp => {
        // For each required param, check if ANY item's coverage (params + name-if-0-param) matches it.
        const rpNorm = normalizeParam(rp);
        return !finalItems.some(item => {
          const itemCoverage = getItemCoverage(item);
          return itemCoverage.some(cp => semanticallyMatch(rpNorm, cp));
        });
      });
    }

    // ── ₹1500 fallback (business rule, CLAUDE.md): cart ≤ 1500 AND cart
    //    contains a package AND the user didn't explicitly request one →
    //    re-run tests-only (each resolved input as its own line at direct
    //    price). Guards (slim-v2 fix): previously fired on ANY cart ≤1500,
    //    which could replace a cheap package with MORE expensive individual
    //    lines, and silently dropped param_match inputs without a matchedId.
    // ────────────────────────────────────────────────────────────────
    const preFallbackTotal = finalItems.reduce((sum, item) => sum + (item.price || 0), 0);
    const cartHasPackage = finalItems.some(item => item.matchType === 'package');
    const userAskedForPackage = requestedPackageIds.size > 0;
    if (preFallbackTotal > 0 && preFallbackTotal <= 1500 && cartHasPackage && !userAskedForPackage) {
      const directLineItems: any[] = [];
      const seenIds = new Set<number | string>();
      let droppedUnbookable = false;
      for (const [, data] of Object.entries(requestToParams)) {
        if (data.matchedId == null) { droppedUnbookable = true; continue; }
        if (seenIds.has(data.matchedId)) continue;
        seenIds.add(data.matchedId);
        directLineItems.push({
          id: data.matchedId,
          name: data.apiName,
          price: data.matchedPrice || 0,
          params: data.matchedParams || [],
          matchType: data.itemType === 'package' ? 'package' : 'test',
          bonusPercent: 0,
          coveredParams: (data.matchedParams || []).map(normalizeParam),
        });
      }
      const directTotal = directLineItems.reduce((sum, item) => sum + (item.price || 0), 0);

      // FIX #17: Only replace if the direct path still covers the same params.
      // Compute coverage of the direct items before deciding to swap.
      const getDirectCoverageUnion = (): Set<string> => {
        const coverage = new Set<string>();
        for (const item of directLineItems) {
          const itemParamsRaw = (item.params || []) as string[];
          for (const p of itemParamsRaw) {
            coverage.add(normalizeParam(p));
          }
          if (item.name && itemParamsRaw.length === 0) {
            coverage.add(normalizeParam(item.name));
          }
        }
        return coverage;
      };

      const directCoverage = getDirectCoverageUnion();
      const packageCoverage = new Set<string>();
      for (const item of finalItems) {
        if (item.matchType === 'package') {
          const itemParamsRaw = (item.params || []) as string[];
          for (const p of itemParamsRaw) {
            packageCoverage.add(normalizeParam(p));
          }
        }
      }

      // Only replace when (a) direct rebuild doesn't raise price,
      // (b) doesn't drop unbookable inputs, AND
      // (c) covers >= the same params the package covered (#17).
      // Also: FIX #18 — don't swap a customer-named package (userAskedForThisPackage).
      const packageCoverageOk = [...packageCoverage].every(pc =>
        [...directCoverage].some(dc => semanticallyMatch(pc, dc))
      );
      const custRequestedPackageInCart = [...requestedPackageIds].some(id =>
        finalItems.some(item => item.id === id && item.matchType === 'package')
      );

      if (directLineItems.length > 0 && directTotal <= preFallbackTotal && !droppedUnbookable && packageCoverageOk && !custRequestedPackageInCart) {
        console.log(`[optimize] ₹1500 fallback: cart ₹${preFallbackTotal} ≤ 1500 with package, replacing with direct lines ₹${directTotal}`);
        finalItems = directLineItems;
        // Recompute uncovered against the replacement cart (same logic as
        // the recompute block above, with the FIX #11/#12 applied).
        const getItemCoverageForDirect = (item: any): string[] => {
          const coverage: string[] = [];
          const itemParamsRaw = (item.params || []) as string[];
          for (const p of itemParamsRaw) {
            coverage.push(normalizeParam(p));
          }
          // Only add item.name if it's a 0-param item.
          if (item.name && itemParamsRaw.length === 0) {
            coverage.push(normalizeParam(item.name));
          }
          return coverage;
        };

        uncoveredParams = requiredParamsArray.filter(rp => {
          const rpNorm = normalizeParam(rp);
          return !directLineItems.some(item => {
            const itemCoverage = getItemCoverageForDirect(item);
            return itemCoverage.some(cp => semanticallyMatch(rpNorm, cp));
          });
        });
        highBonusOptions = [];
      } else {
        console.log(`[optimize] ₹1500 fallback skipped: direct rebuild ₹${directTotal} > optimized ₹${preFallbackTotal} or coverage loss`);
      }
    }

    // ── Rule 3 (post-optimizer refinement): ────────────────────────
    // methodOptions was built pre-optimizer against the catalog. Now that
    // finalItems is known, drop any entry whose test is already covered by
    // a picked PACKAGE (package wins — no panel needed), and remove any
    // auto-picked standalone variant from the cart (no default — agent
    // must explicitly choose via the panel).
    const methodOptionRemoveIds = new Set<number | string>();
    methodOptions = methodOptions.filter(mo => {
      const root = stripMethodologyFromName(mo.canonical);
      const coveredByPackage = finalItems.some(item => {
        if (item.matchType !== 'package') return false;
        const pkg = catalog.packages.find(p => p.id === item.id);
        if (!pkg?.tests) return false;
        return pkg.tests.some(st => stripMethodologyFromName(st.name) === root);
      });
      if (coveredByPackage) return false;
      const pickedVariant = finalItems.find(item =>
        item.matchType === 'test' && mo.variants.some(v => v.id === item.id),
      );
      if (pickedVariant) methodOptionRemoveIds.add(pickedVariant.id);
      return true;
    });
    if (methodOptionRemoveIds.size > 0) {
      finalItems = finalItems.filter(item => !methodOptionRemoveIds.has(item.id));
    }

    const finalCartTotal = finalItems.reduce((sum, item) => sum + (item.price || 0), 0);
    // directTotal already contains every resolved direct item, including the
    // 0-param/direct-add rows. Adding directAddItems again fabricated savings
    // (D + B12 at ₹1,980 displayed ₹1,980 "saved" on an unchanged cart).
    const savedAmount = Math.max(0, directTotal - finalCartTotal);

    // Home-collection charge: orders under ₹350 pay a flat ₹150 collection fee.
    // agent-copilot only serves B2C, so no B2B exemption check is needed here.
    // cartTotal stays as the item subtotal (used by analytics/reports); grandTotal
    // is what the customer actually pays and is what the UI/customer-message show.
    const COLLECTION_CHARGE_THRESHOLD = 350;
    const COLLECTION_CHARGE_AMOUNT = 150;
    const collectionCharge = finalCartTotal > 0 && finalCartTotal < COLLECTION_CHARGE_THRESHOLD
      ? COLLECTION_CHARGE_AMOUNT
      : 0;
    const grandTotal = finalCartTotal + collectionCharge;

    // ── STEP 6: Traceback — coveredByOther ───────────────────────────
    // For each original request, check if its params are covered by a DIFFERENT
    // optimal item (e.g., urine covered by KFT package)
    const coveredByOther: Array<{
      requested: string;
      matchedAs: string;
      includedIn: string;
      coveragePercent: number;
    }> = [];

    for (const [reqKey, reqData] of Object.entries(requestToParams)) {
      const reqName = reqKey.includes('::') ? reqKey.split('::')[0] : reqKey;
      // Use params if available, otherwise fall back to the API name as a pseudo-param
      const reqParamsNorm = reqData.params.length > 0
        ? reqData.params
        : [normalizeParam(reqData.apiName)];

      // Check if this request's API name is already a direct item in finalItems
      const isDirectMatch = finalItems.some(item => item.name === reqData.apiName);
      if (isDirectMatch) continue;

      // Check coverage by other items
      const coveredParams = new Set<string>();
      const coveringNames: string[] = [];

      for (const item of finalItems) {
        // Build item's param set: explicit params + item name as pseudo-param
        const itemParams = [
          ...((item.params || item.allParams || []) as string[]).map(normalizeParam),
          normalizeParam(item.name),
        ];
        const coveredByThis = reqParamsNorm.filter(rp =>
          !coveredParams.has(rp) && itemParams.some(ip => semanticallyMatch(rp, ip)),
        );
        coveredByThis.forEach(p => coveredParams.add(p));
        if (coveredByThis.length > 0) coveringNames.push(item.name);
      }

      const coveragePercent = reqParamsNorm.length > 0
        ? Math.round((coveredParams.size / reqParamsNorm.length) * 100) : 0;

      if (coveragePercent >= 95) {
        coveredByOther.push({
          requested: reqName,
          matchedAs: reqData.apiName,
          includedIn: coveringNames.join(' + '),
          coveragePercent,
        });
      }
    }

    // ── STEP 6a: Rescue unresolved inputs covered by a finalItem's params ──
    // LLM extraction sometimes returns CBC sub-params (Mean Corpuscular Volume,
    // Monocyte, MPV, RDW, …) as separate line-items. Those inputs fail the
    // reference-resolver (they're params, not test canonicals) and land in
    // unavailableTests as 'not_found'. If the parent test (e.g. CBC) is already
    // in finalItems and lists the param, the customer IS covered — don't shout
    // "Not available" at the agent. Move the input to coveredByOther and
    // promote its resolvedTests entry so the sidepanel stops flagging it.
    const rescuedInputs = new Set<string>();
    for (let i = unavailableTests.length - 1; i >= 0; i--) {
      const u = unavailableTests[i];
      if (u.reason !== 'not_found') continue;
      const normInput = normalizeParam(u.originalName);
      if (!normInput) continue;

      const coveringNames: string[] = [];
      for (const item of finalItems) {
        const itemParams = [
          ...(((item.params || item.allParams || []) as string[]).map(normalizeParam)),
          normalizeParam(item.name),
        ];
        if (itemParams.some(ip => ip && semanticallyMatch(normInput, ip))) {
          coveringNames.push(item.name);
        }
      }

      if (coveringNames.length > 0) {
        coveredByOther.push({
          requested: u.originalName,
          matchedAs: u.originalName,
          includedIn: coveringNames.join(' + '),
          coveragePercent: 100,
        });
        unavailableTests.splice(i, 1);
        rescuedInputs.add(u.originalName);
      }
    }

    if (rescuedInputs.size > 0) {
      for (const rt of resolvedTests) {
        if (rt.resolved !== null) continue;
        if (!rescuedInputs.has(rt.input)) continue;
        const coveringName = coveredByOther.find(c => c.requested === rt.input)?.includedIn;
        if (coveringName) rt.resolved = `covered by ${coveringName}`;
      }
    }

    // ── STEP 6a-2: Dedupe unavailableTests by canonical originalName ──
    // When the LLM extracts the same test under two surface names (e.g.
    // "KFT" and "Kidney Function Test"), both resolve to the same canonical
    // and both push to unavailableTests. Without dedupe, the sidepanel's
    // "Not Available" section shows the same test twice. Keep the first
    // entry and drop subsequent duplicates so the agent sees one row per
    // genuinely-unavailable canonical.
    {
      const seenUnavailable = new Set<string>();
      for (let i = unavailableTests.length - 1; i >= 0; i--) {
        const key = (unavailableTests[i].originalName || unavailableTests[i].name || '').toLowerCase().trim();
        if (!key) continue;
        if (seenUnavailable.has(key)) {
          unavailableTests.splice(i, 1);
        } else {
          seenUnavailable.add(key);
        }
      }
    }

    // ── STEP 6b: Coverage Map — trace each input to its cart item ────
    // "You asked for X → resolved to Y → included in Z"
    const coverageMap: Array<{
      input: string;
      resolvedTo: string;
      includedIn: string;
      coveredBy: 'package' | 'test' | 'uncovered';
    }> = [];

    for (const r of resolvedTests) {
      if (!r.resolved) {
        coverageMap.push({ input: r.input, resolvedTo: '', includedIn: '', coveredBy: 'uncovered' });
        continue;
      }
      const resolvedName = r.resolved;
      const reqParamsNorm = (r.params || []).map(normalizeParam);
      // If no params, use the resolved name as a pseudo-param
      const searchParams = reqParamsNorm.length > 0 ? reqParamsNorm : [normalizeParam(resolvedName)];

      // Find which cart item covers this input's params
      // FIX #19: apply the same item-name-coverage logic as Stage-6 recompute (#11/#12).
      // Only include item.name in coverage if it's a 0-param item (the test-name-IS-param case).
      let bestCover = '';
      let bestCoverType: 'package' | 'test' = 'test';
      let bestCoverCount = 0;

      for (const item of finalItems) {
        const itemParamsRaw = (item.params || item.allParams || []) as string[];
        const itemParamsNorm = itemParamsRaw.map(normalizeParam);
        // Only add item.name to coverage if it's a 0-param item (genuine test-name-IS-param case).
        if (item.name && itemParamsRaw.length === 0) {
          itemParamsNorm.push(normalizeParam(item.name));
        }
        const coverCount = searchParams.filter(sp =>
          itemParamsNorm.some(ip => semanticallyMatch(sp, ip)),
        ).length;
        if (coverCount > bestCoverCount) {
          bestCoverCount = coverCount;
          bestCover = item.name;
          bestCoverType = item.matchType || 'test';
        }
      }

      if (bestCover) {
        coverageMap.push({
          input: r.input,
          resolvedTo: resolvedName,
          includedIn: bestCover,
          coveredBy: bestCoverType,
        });
      } else {
        // Input resolved but not covered by any cart item — skip from coverage map
        // (e.g., agent-suggested packages the customer didn't confirm)
        coverageMap.push({ input: r.input, resolvedTo: resolvedName, includedIn: '', coveredBy: 'uncovered' });
      }
    }

    // ── SILENT-DROP NET (root-cause fix, read+adversarially-verified 2026-06-18) ──
    // A requested test can RESOLVE (matched/param_match) yet land in NO cart item
    // (its param maps to no orderable catalog item in the city — e.g. "Anti ds DNA
    // antibody (IFA)"→param "(EIA)" which nothing covers in BLR) AND never hit the
    // not_in_city/not_found branches → it VANISHED: not in items, not in unavailable.
    // coverageMap is the authoritative signal — it already classified every resolved
    // input via semanticallyMatch; an entry that is `uncovered` with a real
    // resolvedTo is a silent drop. Surface it as not_bookable so the agent always
    // sees every requested test accounted for (booked · method-choice · unavailable).
    //
    // Why coverageMap (not bucket-membership): the 6 reverted attempts used loose
    // substring matching across buckets → false-accounting (a drop matched a booked
    // param substring → silently passed). Here we reuse the EXACT coverage
    // classification already computed, and guard with EXACT normalized-name dedup —
    // no substring matching, no false-green, no false-red.
    {
      const norm = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const unavailNorms = new Set(
        unavailableTests.map(u => norm(u.originalName || u.name)),
      );
      // Tests offered as a methodology choice are accounted for (the agent picks one).
      const methodOptNorms = new Set(
        (methodOptions || []).flatMap(mo => [norm(mo.input), norm(mo.canonical)]),
      );
      for (const cm of coverageMap) {
        if (cm.coveredBy !== 'uncovered') continue;       // covered by a cart item → fine
        if (!cm.resolvedTo) continue;                     // unresolved → already not_found path
        const rn = norm(cm.resolvedTo);
        const inN = norm(cm.input);
        if (!rn) continue;
        if (unavailNorms.has(rn) || unavailNorms.has(inN)) continue;   // already surfaced
        if (methodOptNorms.has(rn) || methodOptNorms.has(inN)) continue; // method choice
        unavailableTests.push({
          name: cm.resolvedTo,
          originalName: cm.resolvedTo,
          reason: 'not_bookable',
        });
        unavailNorms.add(rn);
      }
    }

    // ── STEP 7: Condition-specific options ───────────────────────────
    // Packages excluded by condition filter but that COULD cover required params
    const conditionSpecificOptions: Array<{
      name: string;
      price: number;
      matchType: string;
      coveredParams: string[];
      bonusPercent: number;
      conditionInfo: any;
    }> = [];

    for (const pkg of conditionExcludedPackages) {
      const pkgParams = (pkg.allParams || []).map(normalizeParam);
      if (pkgParams.length === 0) continue;

      const covered = requiredParamsArray.filter(rp =>
        pkgParams.some(pp => semanticallyMatch(rp, pp)),
      );
      if (covered.length === 0) continue;

      const extra = pkgParams.filter(pp =>
        !requiredParamsArray.some(rp => semanticallyMatch(rp, pp)),
      );
      const bonusPercent = pkgParams.length > 0 ? Math.round((extra.length / pkgParams.length) * 100) : 0;
      if (bonusPercent > 20) continue; // 20% bonus rule applies here too

      conditionSpecificOptions.push({
        name: pkg.name,
        price: pkg.price || 0,
        matchType: 'package',
        coveredParams: covered,
        bonusPercent,
        conditionInfo: getPackageConditionInfo(pkg.name, catalog.watchlist),
      });
    }

    conditionSpecificOptions.sort((a, b) => {
      if (b.coveredParams.length !== a.coveredParams.length) return b.coveredParams.length - a.coveredParams.length;
      return a.bonusPercent - b.bonusPercent;
    });

    // ── Analytics & response ─────────────────────────────────────────
    const unresolvedNames = resolvedTests.filter(r => !r.resolved).map(r => r.input);
    const unavailableNames = unavailableTests.map(t => t.originalName || t.name);

    // Prefer verified JWT user; fall back to body for trusted self-calls from
    // /process-conversation (localhost). External clients without a cookie
    // get null — reconciliation skips entries without an agentEmail.
    const reqUser = (req as any).user as { email: string } | undefined;
    const agentEmail = reqUser?.email || (req.body.agentEmail as string | undefined) || null;
    const phone = (req.body.phone as string | undefined) || null;
    const conversationId = (req.body.conversationId as string | undefined) || null;

    logToFile('optimize-log.jsonl', {
      city: cityCode,
      agentEmail,
      phone,
      conversationId,
      inputTests,
      inputCount: inputTests.length,
      resolvedCount: resolvedTests.filter(r => r.resolved).length,
      cartTotal: finalCartTotal,
      usedGreedy,
      savedAmount,
      itemCount: finalItems.length,
      // Final recommended test names — used by nightly reconciliation
      recommendedTests: finalItems.map((it: any) => it.name),
      // Demand gap tracking — what customers want that we can't provide
      unresolvedTests: unresolvedNames.length > 0 ? unresolvedNames : undefined,
      unavailableTests: unavailableNames.length > 0 ? unavailableNames : undefined,
      // Error rate tracking
      hasErrors: unresolvedNames.length > 0 || unavailableNames.length > 0,
      // DPMO feature counters (variant disambiguation + coverage gaps)
      methodOptionCount: methodOptions.length,
      uncoveredCount: uncoveredParams.length,
    });

    const resolutionRate = resolvedTests.length > 0
      ? Math.round((resolvedTests.filter(r => r.resolved).length / resolvedTests.length) * 100)
      : 0;

    // ── STEP 9: Generate customer message ───────────────────────────
    // Copy-friendly message the agent sends to the customer
    const customerMessage = generateCustomerMessage(
      finalItems, coverageMap, coveredByOther, unavailableTests,
      finalCartTotal, savedAmount, catalog, req.body.appointment,
      collectionCharge,
    );

    // ── STEP 9b: Customer-named package warnings ────────────────────
    // When the customer literally names a package, we bypass the 20%
    // bonus rejection so it makes it to the cart. The cost is that
    // they may now be paying for tests they didn't ask for. Surface
    // a warning to the agent if the bonus is meaningful (>30% on a
    // single requested package, or combined >30% across multiple
    // requested packages stacked together) so the agent can confirm
    // with the customer rather than silently up-selling.
    const customerNamedPackageWarnings: string[] = [];
    if (requestedPackageIds.size > 0) {
      const requestedInCart = (finalItems as any[]).filter(it =>
        it && it.matchType === 'package' && requestedPackageIds.has(it.id),
      );
      // Single-package warning
      for (const it of requestedInCart) {
        const total = (it.allParams || it.params || []).length;
        const covered = (it.coveredParams || []).length;
        const extras = Math.max(0, total - covered);
        const bonusPct = total > 0 ? Math.round((extras / total) * 100) : 0;
        if (bonusPct > 30) {
          customerNamedPackageWarnings.push(
            `${it.name}: ${bonusPct}% extra tests beyond what was requested. Confirm with customer that the extras are wanted.`,
          );
        }
      }
      // Combined-bonus warning when 2+ requested packages stack
      if (requestedInCart.length >= 2) {
        const totalParams = requestedInCart.reduce(
          (s, it) => s + ((it.allParams || it.params || []).length), 0,
        );
        const totalCovered = requestedInCart.reduce(
          (s, it) => s + ((it.coveredParams || []).length), 0,
        );
        const combinedExtras = Math.max(0, totalParams - totalCovered);
        const combinedBonus = totalParams > 0
          ? Math.round((combinedExtras / totalParams) * 100)
          : 0;
        if (combinedBonus > 30) {
          customerNamedPackageWarnings.push(
            `Combined: customer-requested packages have ${combinedBonus}% extra tests in total. Worth a quick check.`,
          );
        }
      }
    }

    res.json({
      resolved: resolvedTests,
      result: {
        items: finalItems,
        uncoveredParams,
        highBonusOptions,
      },
      customerMessage,
      cartTotal: finalCartTotal,
      collectionCharge,
      grandTotal,
      city: cityCode,
      savedAmount,
      originalTotal: directTotal,
      coverageMap,
      coveredByOther,
      conditionSpecificOptions,
      methodOptions,
      unavailableTests,
      customerNamedPackageWarnings,
      quality: {
        resolutionRate,
        inputCount: inputTests.length,
        resolvedCount: resolvedTests.filter(r => r.resolved).length,
        uncoveredCount: uncoveredParams.length,
        itemCount: finalItems.length,
        usedGreedy,
      },
    });
  } catch (err: any) {
    console.error('Optimize error:', err);
    res.status(500).json({ error: err.message });
  }
});


// ============================================================
// POST /api/abbreviations/reload — force reload from sheet
// ============================================================
router.post('/abbreviations/reload', async (_req: Request, res: Response) => {
  try {
    const { resetAbbreviations } = await import('../services/catalog-cache.js');
    resetAbbreviations();
    const abbrevs = await ensureAbbreviations();
    res.json({ count: Object.keys(abbrevs).length, reloaded: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/metrics/baseline — baseline quality metrics
// ============================================================
router.get('/metrics/baseline', async (req: Request, res: Response) => {
  try {
    if (!req.query.city) {
      return res.status(400).json({ error: 'city required' });
    }
    const cityCode = requireCity(req.query.city);
    const [abbrevs, catalog] = await Promise.all([
      ensureAbbreviations(),
      ensureCatalog(cityCode),
    ]);

    const { TEST_ABBREVIATIONS } = await import('../matching/index.js');

    const activeTests = catalog.tests.filter(t => t.isPatientAvailable && t.isActive);
    const activePackages = catalog.packages.filter(p => p.isPatientAvailable && p.isActive);
    const conditionPackages = catalog.watchlist.length;

    res.json({
      city: cityCode,
      timestamp: new Date().toISOString(),
      catalog: {
        totalTests: catalog.tests.length,
        activeTests: activeTests.length,
        totalPackages: catalog.packages.length,
        activePackages: activePackages.length,
        conditionPackages,
      },
      abbreviations: {
        sheetCount: Object.keys(abbrevs).length,
        fallbackCount: Object.keys(TEST_ABBREVIATIONS).length,
        source: 'google_sheet',
      },
      // These are the KPIs to track daily:
      kpis: {
        description: 'Track these daily to measure impact',
        metrics: [
          { name: 'resolution_rate', unit: '%', baseline: null, description: '% of input tests successfully matched to API names' },
          { name: 'coverage_rate', unit: '%', baseline: null, description: '% of parameters covered by optimizer output' },
          { name: 'reconciliation_match_rate', unit: '%', baseline: null, description: '% match between optimizer recommendation and actual OMS booking' },
          { name: 'avg_optimize_time_ms', unit: 'ms', baseline: null, description: 'Time from input to optimizer result' },
          { name: 'cross_contamination_count', unit: 'count', baseline: null, description: 'Wrong customer tests booked (target: 0)' },
          { name: 'missed_test_count', unit: 'count', baseline: null, description: 'Tests in chat but not in booking' },
          { name: 'copy_for_oms_usage', unit: '%', baseline: null, description: '% of optimizations where Copy for OMS was used' },
          { name: 'searches_per_optimization', unit: 'count', baseline: null, description: 'Avg guide book searches per optimization session' },
        ],
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
