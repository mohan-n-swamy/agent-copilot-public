// =============================================================
// Events Routes — Event logging, outcome, reconciliation, orders
// =============================================================

import { Router, type Request, type Response } from 'express';
import { getOrderList, getOrderDetail, isOrderStale, isWithinBookingWindow, parsePatientOrders, type OrderSummary } from '../services/crm-client.js';
import { parseCRMDate } from '../services/crm-date.js';
import { reconcile, logReconciliation } from '../analytics/reconciliation.js';
import { logToFile } from '../utils/helpers.js';
import { optionalAuth } from '../middleware/auth.js';
import { computePerPatientChecks } from '../services/per-patient-checks.js';
import { getCatalogExpansionMap } from '../services/catalog-expansion.js';
import { bookedCovers, panelAwareCovers } from '../matching/index.js';
import { recoverBookingDetectedTests, type DetectedSource } from '../services/booking-reextract.js';
import {
  classifyBookingVerdict,
  evaluateAddressEvidence,
  evaluateOptimizationAdherence,
  type BookedSurfaceGroup,
} from '../services/booking-verdict.js';

const router = Router();

// Catalog expansion map (normalized name → constituents) + its memo moved to
// services/catalog-expansion.ts (2026-07-03) — shared with reconcile-nightly.

// forceRefresh throttle for the booking-check list fallback (2026-07-04).
// One cache-bypassing CRM refetch per (phone, requestId) per interval — a
// booking whose list entry stays sku-less must not force a CRM call on every
// 25s poll. 3min ≈ 10 forced calls worst-case over a 30-min verify window.
const FORCE_REFRESH_MIN_INTERVAL_MS = 3 * 60 * 1000;
const lastForceRefreshAt = new Map<string, number>();
function canForceRefresh(key: string): boolean {
  const now = Date.now();
  const last = lastForceRefreshAt.get(key) || 0;
  if (now - last < FORCE_REFRESH_MIN_INTERVAL_MS) return false;
  // Bound the map — entries are only useful within a verify window
  if (lastForceRefreshAt.size > 1000) lastForceRefreshAt.clear();
  lastForceRefreshAt.set(key, now);
  return true;
}

// ============================================================
// City validation helper — extract booked city from request ID
// ============================================================
// Request IDs are prefixed with city code: HYD1000540 = Hyderabad,
// BLR1000657 = Bangalore, DEL/MUM/NOA likewise.
export function cityFromRequestId(requestId: string | null | undefined): string | null {
  if (!requestId || typeof requestId !== 'string') return null;
  const prefix = String(requestId).toUpperCase().slice(0, 3);
  // Validate it's a known city code
  if (/^(BLR|DEL|NOA|HYD|MUM)$/.test(prefix)) {
    return prefix;
  }
  return null;
}

// Every event, outcome, and reconcile endpoint is auth-aware. When a JWT
// cookie is present, the server stamps the verified agent email onto the
// log line; clients cannot spoof it by passing agentEmail in the body.
function resolveAgentEmail(req: Request): string | null {
  const user = (req as any).user as { email: string } | undefined;
  if (user?.email) return user.email;
  // Self-calls from the same server process (e.g. /process-conversation →
  // /optimize) pass agentEmail through the body. Trust it only when no
  // JWT is present.
  const bodyEmail = (req.body && typeof req.body.agentEmail === 'string')
    ? req.body.agentEmail
    : null;
  return bodyEmail;
}

// ============================================================
// POST /api/events — workflow event tracking for agent performance analytics
//
// Events track the agent workflow timeline:
// conversation_opened, pipeline_started, pipeline_complete, first_result_shown,
// copy_for_oms, guide_search, city_changed, outcome_tagged, error
//
// This powers: AHT, time-to-first-result, step timing, error rate
// ============================================================
router.post('/events', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { conversationId, event, metadata } = req.body;
    if (!conversationId || !event) {
      return res.status(400).json({ error: 'conversationId and event required' });
    }

    const agentEmail = resolveAgentEmail(req);

    logToFile('events-log.jsonl', {
      conversationId,
      event,
      agentEmail,
      ...metadata,
      // Server-side agentEmail is authoritative — reassign after spread so
      // it wins over any metadata.agentEmail coming from the client body.
      ...(agentEmail ? { agentEmail } : {}),
    });

    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/events/batch — batch event submission (for buffered sends)
// ============================================================
router.post('/events/batch', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { events } = req.body;
    if (!events || !Array.isArray(events)) {
      return res.status(400).json({ error: 'events array required' });
    }

    const agentEmail = resolveAgentEmail(req);

    for (const evt of events) {
      if (evt.conversationId && evt.event) {
        logToFile('events-log.jsonl', {
          conversationId: evt.conversationId,
          event: evt.event,
          ...evt.metadata,
          ...(agentEmail ? { agentEmail } : {}),
        });
      }
    }

    res.json({ ok: true, count: events.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/outcome — log chat outcome (Booked / Not Booked + reason)
// Called by Chrome extension when agent tags conversation result.
// Logged to JSONL for Phase 5 analytics (conversion funnel, non-conversion reasons).
// ============================================================
router.post('/outcome', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { conversationId, outcome, reason, city, extracted, itemCount, cartTotal, phone } = req.body;
    if (!conversationId || !outcome) {
      return res.status(400).json({ error: 'conversationId and outcome required' });
    }

    const agentEmail = resolveAgentEmail(req);

    // REQUIREMENT: city is MANDATORY. No fallback to 'unknown'.
    // Extension must derive city from chat context before sending outcome.
    if (!city || typeof city !== 'string') {
      return res.status(400).json({ error: 'city required' });
    }

    logToFile('outcome-log.jsonl', {
      conversationId,
      agentEmail,
      outcome,          // 'booked' | 'not_booked'
      reason: reason || null,  // price, availability, convenience, etc.
      city: city,  // REQUIRED — no default
      phone: phone || null,
      extractedCount: extracted?.length || 0,
      extracted: (extracted || []).slice(0, 10), // cap at 10 for log size
      itemCount: itemCount || 0,
      cartTotal: cartTotal || 0,
    });

    console.log(`[outcome] ${conversationId}: ${outcome}${reason ? ` (${reason})` : ''} | ${city} | ₹${cartTotal}${agentEmail ? ` | ${agentEmail}` : ''}`);
    res.json({ ok: true });
  } catch (err: any) {
    console.error('Outcome error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/reconcile?phone=XXXXXXXXXX — post-booking reconciliation
// Compares optimizer recommendation vs CRM actual booking.
// Flags: missed tests, extra tests, price differences.
// ============================================================
router.get('/reconcile', async (req: Request, res: Response) => {
  try {
    const phone = String(req.query.phone || '');
    if (!phone) return res.status(400).json({ error: 'phone required' });

    const orders = await getOrderList(phone);
    if (!orders || orders.length === 0) {
      return res.json({ phone, orders: [], reconciliation: null, message: 'No orders found' });
    }

    // Get the most recent order
    const latest = orders[0];
    const bookedTests = (latest.tests || []).map((t: string) =>
      t.toLowerCase().trim()
    ).filter(Boolean);

    res.json({
      phone,
      latestOrder: {
        orderId: latest.requestId,
        status: latest.status,
        bookedTests,
        testCount: bookedTests.length,
        totalAmount: latest.totalAmount || 0,
        orderDate: latest.createdAt,
      },
      orderCount: orders.length,
    });
  } catch (err: any) {
    console.error('Reconcile error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/reconcile — compare optimizer vs actual booking
// Body: { phone, city, optimizerTests: [...], bookedTests: [...] }
// ============================================================
router.post('/reconcile', async (req: Request, res: Response) => {
  try {
    const { phone, city, optimizerTests, bookedTests } = req.body;
    if (!optimizerTests || !bookedTests) {
      return res.status(400).json({ error: 'optimizerTests and bookedTests arrays required' });
    }

    const result = reconcile(optimizerTests, bookedTests);

    // REQUIREMENT: city is MANDATORY. No fallback to empty string.
    // Extension must derive city from chat context or booking request ID.
    if (!city || typeof city !== 'string') {
      return res.status(400).json({ error: 'city required' });
    }

    await logReconciliation({
      timestamp: new Date().toISOString(),
      phone: phone || '',
      city: city,  // REQUIRED — no default
      optimizerTests,
      bookedTests,
      matchRate: result.matchRate,
      missingFromOptimizer: result.missing,
      extraInOptimizer: result.extra,
    });

    res.json({
      matchRate: result.matchRate,
      missing: result.missing,
      extra: result.extra,
      verdict: result.matchRate >= 95 ? 'excellent'
             : result.matchRate >= 80 ? 'good'
             : result.matchRate >= 50 ? 'needs_improvement'
             : 'poor',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/orders?phone=9876543210 — customer order history
// ============================================================
router.get('/orders', async (req: Request, res: Response) => {
  try {
    const phone = String(req.query.phone || '');
    if (!phone) return res.status(400).json({ error: 'phone required' });
    const orders = await getOrderList(phone);
    res.json({ orders });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/booking-check — authoritative post-booking verification
// (slim-v2). When a request ID surfaces (agent pastes it in chat, or
// scraped from the OMS URL), fetch the ACTUAL booked order from CRM
// and diff against what the conversation asked for. DOM scraping
// validates during booking; this verifies after, from the system of
// record. DPMO #22/#23 final gate. Multi-patient support: server is
// the single verdict source. OMS scrape + matched chat patient details
// are compared server-side to produce a unified verdict.
// Body: { requestId, phone, detectedTests: string[],
//         omsDemographics?: { name?, age?, gender? },
//         chatDemographics?: { name?, age?, gender? },
//         demographics?: { age?, gender? }, conversationId? }
// ============================================================
router.post('/booking-check', optionalAuth, async (req: Request, res: Response) => {
  try {
    const {
      requestId,
      phone,
      detectedTests: requestDetectedTests,
      perPatient,
      omsDemographics,
      chatDemographics,
      demographics,
      conversationId,
      conversationUuid,
      city: chatCity,
      recommendations,
      addressEvidence,
    } = req.body || {};
    if (!requestId || !phone) return res.status(400).json({ error: 'requestId and phone required' });
    let detectedTests: string[] = Array.isArray(requestDetectedTests)
      ? requestDetectedTests
          .filter((test: unknown): test is string => typeof test === 'string' && test.trim().length > 0)
          .map((test: string) => test.trim())
      : [];
    let detectedSource: DetectedSource = detectedTests.length > 0 ? 'extension' : 'none';

    const detail = await getOrderDetail(String(phone), String(requestId));
    // Real shape (freshchat-bot CRMRequestDetailResponse — same API):
    //   { registered, customer, request: { data: CRMRequestData } }
    // CRMRequestData.orders[]: { order_status, patient_name,
    //   tests: [{test_name}], packages: [{package_name, total_tests}] }
    // NOTE: the CRM detail carries NO patient age/gender — the demographic
    // diff below only fires when some future shape provides them; the
    // OMS page-scrape path remains the demographics gate.
    const d = detail?.request?.data || detail?.data || detail || {};

    // "No order for this (phone, requestId) pair" is NOT a mismatch — it's
    // inconclusive (customer often books under a different number than the
    // chat's WhatsApp number). Without this gate an unregistered phone came
    // back as bookedTests=[] → every chat ask flagged missing → false red
    // verdict. found:false tells the client to try its next candidate phone.
    const found = Boolean(
      detail?.registered !== false &&
      (detail?.request?.has_request !== false) &&
      (d.request_id || d.request_status || (Array.isArray(d.orders) && d.orders.length)),
    );
    if (!found) {
      logToFile('booking-check-log.jsonl', {
        conversationId: conversationId || null,
        agentEmail: resolveAgentEmail(req),
        requestId,
        found: false,
        detectedSource,
      });
      return res.json({ requestId, found: false });
    }

    const effectiveCity = chatCity ? String(chatCity) : cityFromRequestId(String(requestId));
    // `perPatient` is structured extension evidence. When the flat union is
    // absent, consume the same confirmed-tests-first fallback used by the
    // per-patient verifier. Merely noticing that evidence without feeding it
    // into the single-patient diff produced a hollow green: TSH in perPatient,
    // CBC in CRM, flat detectedTests=[] => missing=[] => ok:true.
    if (detectedTests.length === 0 && Array.isArray(perPatient)) {
      const seen = new Set<string>();
      for (const patient of perPatient) {
        const confirmed = Array.isArray(patient?.confirmed_tests)
          ? patient.confirmed_tests.filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
          : [];
        const fallback = Array.isArray(patient?.tests)
          ? patient.tests.filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
          : [];
        for (const test of (confirmed.length > 0 ? confirmed : fallback)) {
          const cleaned = test.trim();
          const key = cleaned.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            detectedTests.push(cleaned);
          }
        }
      }
    }
    const recoveredDetection = await recoverBookingDetectedTests({
      requestId: String(requestId),
      phone: String(phone),
      // Numeric Freshchat URL ids are analytics/link keys only. The Freshchat
      // REST API requires its UUID/alias; mixing the two produced live 400s.
      conversationUuid: conversationUuid ? String(conversationUuid) : null,
      detectedTests,
      city: effectiveCity,
    });
    detectedTests = recoveredDetection.detectedTests;
    detectedSource = recoveredDetection.detectedSource;
    const verificationUnavailable = detectedTests.length === 0;

    let bookedTests: string[] = [];
    // CRM test_name values arrive with a literal "- " bullet prefix
    // (observed live 2026-06-12: "- Lipid Profile"); strip for display/logs.
    const cleanName = (s: string) => s.replace(/^[-•\s]+/, '').trim();
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

    // Load catalog to expand packages/panel-tests into constituent names
    // (FIX #1: package expansion; 2026-07-03: shared builder — same map the
    // nightly reconciliation uses, see services/catalog-expansion.ts).
    // Guard: if no city, skip expansion gracefully (don't crash on package names alone).
    let packageNameToTests = new Map<string, string[]>();
    if (effectiveCity) {
      try {
        packageNameToTests = await getCatalogExpansionMap(effectiveCity);
      } catch (err) {
        // Catalog load failed — proceed without package expansion (FIX #1: graceful degradation)
        console.warn(`[booking-check] Failed to load catalog for package expansion (city=${effectiveCity}):`, err);
      }
    }

    // Build a map of patient_name → booked tests/packages (I10: per-patient tracking).
    // This lets us match CRM orders to extracted patients by name and diff per-patient.
    const ordersByPatientName = new Map<string, string[]>();
    // Also collect orders as objects for multi-patient matching.
    // Keep rawOrders reference for staleness check (I8: needs order_status + created_on).
    type CrmOrder = { patient_name: string; tests: string[] };
    const crmOrdersArray: CrmOrder[] = [];
    const rawOrders = Array.isArray(d.orders) ? d.orders : [];
    const bookedSurfaceGroups: BookedSurfaceGroup[] = [];

    for (const o of rawOrders) {
      const patientName = o?.patient_name ? cleanName(String(o.patient_name)) : '';
      const orderTests: string[] = [];
      const surfaceItems: string[] = [];

      for (const t of (o?.tests ?? [])) {
        const name = t?.test_name || t?.name;
        if (name && typeof name === 'string') {
          const cleaned = cleanName(name);
          surfaceItems.push(cleaned);
          orderTests.push(cleaned);
          bookedTests.push(cleaned);
          // Panel-type tests expand too (2026-07-03): a booked "Thyroid
          // Function Test (TFT)" must cover a detected "TSH". Same map as
          // packages; quiet on misses — most individual tests are atoms
          // with no params entry, that's normal.
          const constituents = packageNameToTests.get(norm(cleaned));
          if (constituents && constituents.length > 0) {
            for (const c of constituents) {
              bookedTests.push(c);
              orderTests.push(c);
            }
          }
        }
      }
      // FIX #1: Expand packages into their constituent tests (not just the package name itself)
      for (const p of (o?.packages ?? [])) {
        const name = p?.package_name || p?.name;
        if (name && typeof name === 'string') {
          const cleaned = cleanName(name);
          surfaceItems.push(cleaned);
          orderTests.push(cleaned);
          bookedTests.push(cleaned);
          // Expand package to its constituent tests for the diff check
          const pkgNormName = norm(cleaned);
          const constituentTests = packageNameToTests.get(pkgNormName);
          if (constituentTests && constituentTests.length > 0) {
            // Add constituent tests to BOTH bookedTests and orderTests
            // so they won't be flagged as missing in per-patient diff checks
            // NOTE: constituentTests are already normalized; we add them as-is
            // because later all tests in bookedTests will be normalized uniformly
            for (const testName of constituentTests) {
              bookedTests.push(testName);
              orderTests.push(testName);
            }
            console.log(`[booking-check] Expanded package "${cleaned}" (norm="${pkgNormName}") to ${constituentTests.length} tests: ${constituentTests.slice(0, 3).join(', ')}${constituentTests.length > 3 ? '...' : ''}`);
          } else {
            console.warn(`[booking-check] Package "${cleaned}" (norm="${pkgNormName}") NOT found in catalog expansion map (size=${packageNameToTests.size}). If map is empty, catalog loading may have failed.`);
          }
        }
      }

      // Store per-patient tests keyed by patient_name (I10).
      if (patientName && orderTests.length > 0) {
        ordersByPatientName.set(patientName, orderTests);
        crmOrdersArray.push({ patient_name: patientName, tests: orderTests });
      }
      if (surfaceItems.length > 0) {
        bookedSurfaceGroups.push({ patientName: patientName || null, items: surfaceItems });
      }
    }
    // Legacy defensive fallback for any container drift
    const collect = (arr: any) => {
      if (!Array.isArray(arr)) return;
      for (const t of arr) {
        const name = typeof t === 'string' ? t : (t?.name || t?.test_name || t?.title);
        if (name && typeof name === 'string') bookedTests.push(name.trim());
        if (Array.isArray(t?.tests)) collect(t.tests);
      }
    };
    if (bookedTests.length === 0) { collect(d.tests); collect(d.items); collect(d.order_items); }

    // Fresh bookings: request-detail's orders[].tests/packages stay EMPTY
    // until samples are collected (the detail endpoint is report-centric —
    // probed live 2026-06-12 on a just-confirmed order). request-list,
    // however, carries orders[].skus immediately. Fall back to it so the
    // verify works at the moment that matters: right after booking.
    // The list item ALSO carries created_on — and it is the ONLY source that
    // dates a request: request-detail (CRMRequestData) has no created_on at
    // ANY level (types match freshchat-bot's CRMRequestData, same API;
    // log-verified 2026-07-15: every check row since the 30-min window
    // shipped was outsideWindow with createdOn null, because the window read
    // created_on from the detail response where it never exists). So the
    // lookup runs on EVERY check, not only the sku fallback.
    let listSummary: OrderSummary | undefined;
    try {
      let summaries = await getOrderList(String(phone));
      listSummary = summaries.find(o => String(o.requestId) === String(requestId));
      // Stale-cache guard (2026-07-04): the list cache is usually populated
      // by PRE-booking conversation fetches, so a just-created booking is
      // absent (or sku-less) in it for the full 10-min TTL — longer than
      // most verify-poll windows. If the cached list has nothing for THIS
      // requestId, that absence is exactly the staleness signature: refetch
      // once, bypassing the cache.
      // Throttled per (phone, requestId): a booking whose list entry stays
      // legitimately sku-less would otherwise force a CRM call on EVERY 25s
      // poll (~72/booking over the 30-min window; adversarial-verify
      // 2026-07-04 + the 2026-07-01 hardening pass both flagged CRM
      // rate-limit lockout on this exact fan-out path).
      // Refresh when the item is MISSING (dating + skus both need it), or
      // when it is sku-less AND the sku fallback still needs it. A present
      // but sku-less item already dates the request — no refetch for that.
      if ((!listSummary || ((listSummary.tests ?? []).length === 0 && bookedTests.length === 0))
          && canForceRefresh(`${String(phone)}:${String(requestId)}`)) {
        summaries = await getOrderList(String(phone), { forceRefresh: true });
        listSummary = summaries.find(o => String(o.requestId) === String(requestId));
      }
    } catch (listErr: any) {
      // Fail-closed downstream (undated → outsideWindow), but never silently:
      // list-endpoint failures are the one input that can re-open the
      // 2026-07-15 outage class, so they must be visible in ops logs.
      console.warn('[booking-check] request-list lookup failed:', listErr?.message || listErr);
    }

    if (bookedTests.length === 0) {
      for (const t of (listSummary?.tests ?? [])) {
        if (t && typeof t === 'string') {
          const cleaned = cleanName(t);
          bookedTests.push(cleaned);
          if (bookedSurfaceGroups.length === 0) {
            bookedSurfaceGroups.push({ patientName: null, items: [] });
          }
          bookedSurfaceGroups[0].items.push(cleaned);
        }
      }
    }

    const status = d.request_status ?? d.status ?? d.order_status ?? null;

    // ──────────────────────────────────────────────────────────────────
    // PER-PATIENT MATCHING (I2, I3, I4, I5, I6, I10)
    // ──────────────────────────────────────────────────────────────────
    // Extracted patients: Array<{ name, age, gender, confirmed_tests[] }>.
    // CRM orders: Array<{ patient_name, tests[], packages[] }>.
    // Match key: CRM order's patient_name → extracted patient by name.
    // Then diff per-patient confirmed_tests vs matched CRM order's tests.

    // Build normalized extracted patient map: norm(name) → patient object
    const extractedByNorm = new Map<string, any>();
    if (Array.isArray(detectedTests) && detectedTests.length > 0) {
      // detectedTests is a flat union (backward compat). For proper per-patient
      // matching, we need the structured extraction result. For now, build a
      // synthetic patient map from what client sends. The real fix is for
      // background.js to send structured.patients[]. Interim: fall back to legacy
      // single-patient (demographics field) when structured is not available.
      // floor: when structured.patients[] arrives in req.body, use it directly
      // instead of synthetic map (confirm with design review before shipping).
    }

    const demoMismatches: string[] = [];
    // Half-loaded OMS form (name scraped as "Unknown") — demographic checks get
    // skipped in the branches below; recorded here so the verdict can carry an
    // explicit identityUnverified flag instead of implying identity was checked.
    const isOmsIncompleteGlobal = !!(omsDemographics?.name &&
      String(omsDemographics.name).toLowerCase().trim() === 'unknown');
    let bookedName: string | null = null;
    let bookedAge: any = null;
    let bookedGender: any = null;
    let missingFromBooking: string[] = [];
    // Multi-patient: demographic mismatches the OMS form yields belong to ONE
    // patient (the open form). Capture them keyed by that patient's name so the
    // per-patient verdict can attribute them instead of floating order-level with
    // no patient context (incomplete-fix from the per-patient verdict change).
    const demoMismatchesByName = new Map<string, string[]>();

    // SINGLE-PATIENT PATH (I1: no regression to legacy behavior)
    if (ordersByPatientName.size === 1 && (!Array.isArray(d.orders) || d.orders.length === 1)) {
      // Single order: compare the one patient directly.
      const [crmPatientName, crmTests] = Array.from(ordersByPatientName.entries())[0];
      bookedName = crmPatientName;
      bookedAge = d.patient_age ?? d.age ?? d.patient?.age ?? null;
      bookedGender = d.patient_gender ?? d.gender ?? d.patient?.gender ?? null;

      // Diff: detected vs booked (for the one patient) — panelAwareCovers:
      // bookedCovers (specimen-guarded, replaced the naive substring) plus one
      // panel hop so a detected LFT/KFT/TFT/CBC is satisfied by a booked
      // package's atomic params (the dominant false-mismatch class, 2026-07-03).
      missingFromBooking = (Array.isArray(detectedTests) ? detectedTests : [])
        .filter((t: string) => {
          const n = norm(String(t));
          if (!n) return false;
          return !panelAwareCovers(String(t), crmTests.map(String), packageNameToTests);
        });

      // Demographics mismatch (I4: age/gender from OMS + chat ONLY, never from CRM)
      // CRM has NO per-order age/gender per freshchat-bot audit (src/types/api-responses.ts:50-108).
      // FIX #2: Skip OMS demographic checks if OMS name is "Unknown" (half-loaded form from DOM scrape)
      const isOmsIncomplete = omsDemographics?.name &&
        String(omsDemographics.name).toLowerCase().trim() === 'unknown';

      if (omsDemographics && chatDemographics && !isOmsIncomplete) {
        // Gender: first-letter compare (M/Male, F/Female)
        if (omsDemographics.gender && chatDemographics.gender) {
          const a = String(omsDemographics.gender).trim().toLowerCase();
          const b = String(chatDemographics.gender).trim().toLowerCase();
          if (a && b && a[0] !== b[0]) {
            demoMismatches.push(`Gender: OMS "${omsDemographics.gender}" vs chat "${chatDemographics.gender}"`);
          }
        }
        // Age: absolute difference > 2 is a mismatch
        if (omsDemographics.age && chatDemographics.age) {
          const a = parseInt(String(omsDemographics.age), 10);
          const b = parseInt(String(chatDemographics.age), 10);
          if (!isNaN(a) && !isNaN(b) && Math.abs(a - b) > 2) {
            demoMismatches.push(`Age: OMS ${a} vs chat ${b}`);
          }
        }
        // Name: normalized EXACT equality (I0: no substring/fuzzy matches for medical names)
        if (omsDemographics.name && chatDemographics.name) {
          const omsNorm = norm(omsDemographics.name);
          const chatNorm = norm(chatDemographics.name);
          if (omsNorm && chatNorm && omsNorm !== chatNorm) {
            demoMismatches.push(`Name: OMS "${omsDemographics.name}" vs chat "${chatDemographics.name}"`);
          }
        }
      } else if (isOmsIncomplete) {
        // FIX #2: OMS form not fully loaded (name is "Unknown") — don't flag name mismatch on incomplete data
        console.log(`[booking-check] Skipping OMS demographic comparison — OMS form incomplete (name="Unknown")`);
      }
      // I4: age/gender comparison REQUIRES both OMS + chat sources. Skip fallback to CRM
      // (CRM has zero demographics data per freshchat-bot audit).

      // CRM name cross-check: bookedName vs matched chat patient's name (I0: exact equality only for medical names)
      const chatName = chatDemographics?.name || demographics?.name;
      if (bookedName && chatName) {
        const bookedNorm = norm(String(bookedName));
        const chatNorm = norm(String(chatName));
        if (bookedNorm && chatNorm && bookedNorm !== chatNorm) {
          if (!demoMismatches.some(m => m.includes('Name:'))) {
            demoMismatches.push(`Name: CRM booked "${bookedName}" vs chat "${chatName}"`);
          }
        }
      }
    } else if (ordersByPatientName.size > 1) {
      // MULTI-PATIENT PATH (I2, I3, I6) — match OMS→chat, then diff against matched CRM order
      // fb precedent (freshchat-bot/src/types/api-responses.ts:50-108): CRM has NO per-order phone,
      // NO age/gender. I0: Match by patient_name EXACT normalized equality (no fuzzy/substring).
      // OMS patient matched to chat by phone (last-10 exact), then exact name match. I4: age/gender from OMS+chat only.
      if (!perPatient || perPatient.length === 0) {
        // No per-patient data: incomplete multi-patient verification (flag as incomplete)
        bookedName = detail?.customer?.customer_name ?? null;
        console.log(
          '[booking-check] multi-patient order detected (ordersByPatientName.size=' +
          ordersByPatientName.size +
          ') but client did not send perPatient[] — per-patient verification incomplete.'
        );
        // panelAwareCovers (2026-07-03) replaces the naive substring diff this
        // path still carried — same specimen-guarded + panel-hop predicate as
        // the single-patient path, so the 65-events/day incomplete-multi bucket
        // stops false-flagging panels covered by booked package atoms.
        missingFromBooking = (Array.isArray(detectedTests) ? detectedTests : [])
          .filter((t: string) => {
            const n = norm(String(t));
            if (!n) return false;
            return !panelAwareCovers(String(t), bookedTests.map(String), packageNameToTests);
          });
        demoMismatches.push('Multi-patient order: perPatient[] not provided — verification incomplete');
      } else {
        // Multi-patient with data: match OMS→chat by phone or name, then compare against matched CRM order
        const omsPhone = omsDemographics?.phone || '';
        const omsPhoneShort = String(omsPhone).replace(/[^0-9]/g, '').slice(-10);

        // FIX #2: Skip OMS name matching if OMS form is incomplete ("Unknown" name)
        const isOmsIncompleteMulti = omsDemographics?.name &&
          String(omsDemographics.name).toLowerCase().trim() === 'unknown';

        // Find matching chat patient by phone (last-10 exact) or exact name match (I0: medical safety)
        let matchedPatient: any = null;
        if (omsPhoneShort && /^[6-9]\d{9}$/.test(omsPhoneShort)) {
          matchedPatient = perPatient.find((p: any) => {
            const pPhone = String(p.phone || '').replace(/[^0-9]/g, '').slice(-10);
            return pPhone === omsPhoneShort;
          });
        }
        // FIX #2: Only match by name if OMS form is complete (not "Unknown")
        if (!matchedPatient && omsDemographics?.name && !isOmsIncompleteMulti) {
          const omsNorm = norm(omsDemographics.name);
          matchedPatient = perPatient.find((p: any) => {
            const pNorm = norm(String(p.name || ''));
            // I0: exact equality only for medical names (no substring/fuzzy match)
            return omsNorm && pNorm && omsNorm === pNorm;
          });
        }

        // Match CRM order to patient by patient_name (I0: exact normalized equality only)
        const targetNameNorm = norm(omsDemographics?.name || matchedPatient?.name || '');
        let matchedOrder = crmOrdersArray.find(o => {
          const oNorm = norm(o.patient_name || '');
          // I0: exact equality only for medical names (no substring/fuzzy match)
          return oNorm && targetNameNorm && oNorm === targetNameNorm;
        });
        // I10: fallback to first order only if exactly ONE order exists and no exact name match
        if (!matchedOrder && crmOrdersArray.length === 1) {
          matchedOrder = crmOrdersArray[0];
        }

        bookedName = matchedOrder?.patient_name || null;

        let bookedTestsForOrder: string[] = [];

        // I0/I5: no CRM order matched the patient by EXACT name. With >1 order this is
        // the real cause (the booked name differs from the chat/OMS name — e.g. a typo
        // "worker_node VK" vs CRM "Anapurna"), NOT "tests missing". Name the real cause so
        // the agent checks the NAME, not re-adds tests. Skip the test-diff (no order to diff).
        if (!matchedOrder) {
          // Suppress this floating order-level "no match" when per-patient verdicts
          // will be shown (multi-patient + chat patients present): each booked patient
          // gets its own ✅/⚠️ line via computePerPatientChecks, so an order-level
          // "chat/OMS 'Unknown' vs both names" ✗ is redundant noise that CONTRADICTS
          // the per-patient ✅s (live 2026-06-17: both patients ✅ but a red ✗ below).
          // The mismatch only fires here because the OMS form name scraped as
          // "Unknown" — the per-patient name match (exact, in computePerPatientChecks)
          // is the authoritative check. Keep the flag only when there are NO
          // per-patient verdicts to carry it.
          const willHavePerPatient = ordersByPatientName.size > 1 && Array.isArray(perPatient) && perPatient.length > 0;
          if (!willHavePerPatient) {
            const askedName = omsDemographics?.name || matchedPatient?.name || '(unknown)';
            const crmNames = crmOrdersArray.map(o => o.patient_name).filter(Boolean).join(', ') || '(none)';
            demoMismatches.push(
              `Name does not match any booked patient — verify: chat/OMS "${askedName}" vs CRM order name(s) "${crmNames}"`
            );
          }
        } else {
          // I6: Compare MATCHED patient's confirmed_tests vs matched CRM order (not union).
          // matchedPatient comes from perPatient[] extraction; it has confirmed_tests for that patient.
          // Fallback to tests for backward compat when extraction didn't split confirmed vs enquiry/suggested.
          const chatTestsForPatient = (matchedPatient?.confirmed_tests?.length > 0)
            ? matchedPatient.confirmed_tests
            : (matchedPatient?.tests || []);
          bookedTestsForOrder = matchedOrder?.tests || [];
          missingFromBooking = chatTestsForPatient
            .filter((t: string) => {
              const n = norm(String(t));
              if (!n) return false;
              // panelAwareCovers (2026-07-03): panel asks satisfied by booked atoms
              return !panelAwareCovers(String(t), bookedTestsForOrder.map(String), packageNameToTests);
            });

          // I3: Detect wrong-patient booking. Missing tests from matched patient's confirmed_tests
          // in the matched CRM order indicates wrong patient booked.
          if (missingFromBooking.length > 0) {
            const testList = missingFromBooking.slice(0, 3).join(', ');
            demoMismatches.push(
              `Wrong patient booked: matched patient has confirmed tests not in CRM order: ${testList}${missingFromBooking.length > 3 ? ' +' + (missingFromBooking.length - 3) + ' more' : ''}`
            );
          }
        }

        // Snapshot so the demographic mismatches pushed below (all pertain to the
        // OMS-matched patient) can be attributed to that patient in perPatientChecks.
        const demoStartIdx = demoMismatches.length;
        // I4: age/gender from OMS + matched chat only (never from CRM)
        if (omsDemographics && matchedPatient) {
          if (omsDemographics.gender && matchedPatient.gender) {
            const a = String(omsDemographics.gender).trim().toLowerCase();
            const b = String(matchedPatient.gender).trim().toLowerCase();
            if (a && b && a[0] !== b[0]) {
              demoMismatches.push(`Wrong patient booked: Gender OMS "${omsDemographics.gender}" vs chat "${matchedPatient.gender}"`);
            }
          }
          if (omsDemographics.age && matchedPatient.age) {
            const a = parseInt(String(omsDemographics.age), 10);
            const b = parseInt(String(matchedPatient.age), 10);
            if (!isNaN(a) && !isNaN(b) && Math.abs(a - b) > 2) {
              demoMismatches.push(`Wrong patient booked: Age OMS ${a} vs chat ${b}`);
            }
          }
        }

        // I5: three-source name triangulation (OMS + chat + CRM order, I0: exact normalized equality only, medical safety)
        // ANY mismatch (typo "Anapurna" vs "worker_node VK") gets one RED flag per edge.
        // Deduplication: track which edges already flagged so we don't spam the UI with 3 copies of the same typo.
        // FIX #2: Skip OMS edges if OMS form is incomplete ("Unknown" name)
        const nameChecks = [];
        if (omsDemographics?.name && matchedPatient?.name && !isOmsIncompleteMulti) {
          const omsNorm = norm(omsDemographics.name);
          const chatNorm = norm(matchedPatient.name);
          if (omsNorm && chatNorm && omsNorm !== chatNorm) {
            nameChecks.push({
              edge: 'OMS↔chat',
              val1: omsDemographics.name,
              val2: matchedPatient.name,
            });
          }
        }
        if (matchedOrder?.patient_name && !isOmsIncompleteMulti) {
          const crmNorm = norm(matchedOrder.patient_name);
          // OMS ↔ CRM check (skip if OMS incomplete)
          const omsNorm = norm(omsDemographics?.name || '');
          if (crmNorm && omsNorm && crmNorm !== omsNorm) {
            nameChecks.push({
              edge: 'CRM↔OMS',
              val1: matchedOrder.patient_name,
              val2: omsDemographics?.name,
            });
          }
          // chat ↔ CRM check (critical third edge of the triangle)
          const chatNorm = norm(matchedPatient?.name || '');
          if (chatNorm && crmNorm && crmNorm !== chatNorm) {
            nameChecks.push({
              edge: 'CRM↔chat',
              val1: matchedOrder.patient_name,
              val2: matchedPatient?.name,
            });
          }
        }
        // Push ONE consolidated message if any mismatch found; list all three edges
        if (nameChecks.length > 0 && !demoMismatches.some(m => m.includes('Name:'))) {
          const edges = nameChecks.map(c => `${c.edge} "${c.val1}" vs "${c.val2}"`).join(' | ');
          demoMismatches.push(`Wrong patient booked: Name mismatch detected: ${edges}`);
        }

        // Attribute the demographic mismatches just pushed (all for matchedPatient)
        // to that patient's name, so perPatientChecks can show them on the right
        // patient's line instead of floating order-level.
        const newDemos = demoMismatches.slice(demoStartIdx);
        if (newDemos.length && matchedPatient?.name) {
          const key = String(matchedPatient.name).toLowerCase().replace(/[^a-z0-9]/g, '');
          demoMismatchesByName.set(key, (demoMismatchesByName.get(key) || []).concat(newDemos));
        }

        // I2: Multi-patient CORRECT booking → GREEN (no false mismatch)
        // I3: Multi-patient WRONG-patient booking → RED (wrong tests or demographics)
        bookedTests = bookedTestsForOrder;
      }
    } else {
      // No orders or no tests found: fallback to legacy single approach
      bookedName = detail?.customer?.customer_name ?? null;
      const bookedNorm = bookedTests.map(norm);
      missingFromBooking = (Array.isArray(detectedTests) ? detectedTests : [])
        .filter((t: string) => {
          const n = norm(String(t));
          if (!n) return false;
          return !bookedNorm.some(b => b === n || (b.length >= 4 && n.length >= 4 && (b.includes(n) || n.includes(b))));
        });
    }

    // ──────────────────────────────────────────────────────────────────
    // PER-PATIENT VERDICTS (multi-patient, one OMS order covering 2+ people)
    // ──────────────────────────────────────────────────────────────────
    // The single-match logic above produces ONE verdict (for the patient on the
    // open OMS form), which collapsed a 2-patient booking to "both verified or
    // both not" (user report 2026-06-17). Real prod data: a CRM order can carry
    // multiple patients ("Alex Rivera, Sam Rivera") while the OMS scrape
    // sends only one name. So ALSO emit a verdict PER booked patient — match each
    // CRM order to its chat patient by EXACT normalized name (I0, medical safety)
    // and diff that patient's confirmed_tests vs that order's tests. The agent
    // sees each patient's status at once instead of one collapsed message.
    const perPatientChecks = (ordersByPatientName.size > 1 && Array.isArray(perPatient) && perPatient.length > 0)
      ? computePerPatientChecks(ordersByPatientName, perPatient, demoMismatchesByName,
          (required, booked) => panelAwareCovers(required, booked, packageNameToTests))
      : undefined;

    const firstPresentString = (candidates: Array<[unknown, string]>): string | null => {
      for (const [container, key] of candidates) {
        if (!container || typeof container !== 'object' || !(key in container)) continue;
        const value = (container as Record<string, unknown>)[key];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
      }
      return null;
    };
    // CRM deployments differ here. Probe only fields that actually exist so an
    // absent optional address path cannot crash strict response-shape clients.
    const crmAddress = firstPresentString([
      [d, 'collection_address'], [d, 'customer_address'], [d, 'address'],
      [d, 'address_line'], [d, 'address_line_1'],
    ]);
    const crmPincodeRaw = firstPresentString([
      [d, 'pincode'], [d, 'pin_code'], [d, 'postal_code'], [d, 'zipcode'],
    ]);
    const crmPincode = crmPincodeRaw?.match(/\b\d{6}\b/)?.[0] || null;
    const addressCheck = evaluateAddressEvidence({
      ...(addressEvidence && typeof addressEvidence === 'object' ? addressEvidence : {}),
      bookedAddress: crmAddress || addressEvidence?.bookedAddress || null,
      bookedPincode: crmPincode || addressEvidence?.bookedPincode || null,
    });
    const optimizationAdherence = evaluateOptimizationAdherence(
      Array.isArray(recommendations) ? recommendations : undefined,
      bookedSurfaceGroups,
      bookedCovers,
    );
    const needMissing = perPatientChecks
      ? perPatientChecks.flatMap(check => check.missing || [])
      : missingFromBooking;
    const bookedEvidenceAvailable = bookedTests.length > 0;
    const needCoverage = {
      status: (verificationUnavailable || !bookedEvidenceAvailable) ? 'unavailable' as const
        : (needMissing.length > 0 ? 'missed' as const : 'met' as const),
      requiredTests: detectedTests,
      missingTests: needMissing,
    };
    const completeDemographics = (value: any): boolean => Boolean(
      value && String(value.name || '').trim() && String(value.age || '').trim() && String(value.gender || '').trim()
    );
    // A clean diff is not proof that patient identity was checked. The booking
    // can turn GREEN only when both chat and OMS supplied name + age + gender.
    // One OMS form supplies demographics for only one patient. Per-patient
    // test/name checks do not prove age/gender for every patient, so a
    // multi-patient booking cannot inherit a global GREEN from that one form.
    const duplicatePatientAllocationUnverifiable = rawOrders.length > 1 &&
      ordersByPatientName.size < rawOrders.length;
    const multiPatientIdentityUnverified = ordersByPatientName.size > 1 ||
      duplicatePatientAllocationUnverifiable;
    const identityUnverified = multiPatientIdentityUnverified || isOmsIncompleteGlobal ||
      !completeDemographics(omsDemographics) || !completeDemographics(chatDemographics);
    const classified = classifyBookingVerdict({
      needEvidenceAvailable: !verificationUnavailable && bookedEvidenceAvailable,
      needEvidenceReason: verificationUnavailable
        ? recoveredDetection.verificationReason
        : 'booked_surface_evidence_unavailable',
      missingNeeds: needMissing,
      demographicMismatches: demoMismatches,
      perPatientChecks,
      identityUnverified,
      addressCheck,
      optimizationAdherence,
    });
    const verdictUnavailable = classified.verificationUnavailable === true;

    // CRM creation time identifies when the booking was actually placed.
    // Log time is only when a poll happened; using it as the T8 deployment
    // boundary can relabel a pre-deploy booking as post-deploy.
    // request-list is the authoritative (and in practice ONLY) source of
    // created_on — the detail-response reads below have never matched on the
    // live API and stay only as defense against a future shape change.
    const rawCreatedOn =
      listSummary?.createdAt ||
      rawOrders[0]?.created_on || rawOrders[0]?.createdOn ||
      d?.created_on || d?.createdOn || null;
    const createdIso = parseCRMDate(rawCreatedOn);

    // NOTE: the verdict row is logged AFTER the 30-min window gate below —
    // an outside-window (old, pasted) booking must leave ONLY its
    // found:false/outsideWindow row. Logging the verdict first let the old
    // booking's verdict row survive dedupeBookingCheckLog (which drops only
    // found:false/outsideWindow rows), so reports counted a months-old order
    // as this chat's verified booking (adversarial-verify 2026-07-15).

    // ──────────────────────────────────────────────────────────────────
    // CITY MISMATCH WARNING (yellow-level advisory, not hard mismatch)
    // ──────────────────────────────────────────────────────────────────
    // Derive the booked city from the request ID prefix (HYD/BLR/DEL/MUM/NOA).
    // If the chat city was provided AND differs from booked city, add a YELLOW
    // warning (advisory, not red mismatch — booking may legitimately be cross-city).
    let cityWarning: string | null = null;
    if (chatCity) {
      const bookedCity = cityFromRequestId(requestId);
      if (bookedCity && chatCity.toUpperCase() !== bookedCity) {
        cityWarning = `Booking city ${bookedCity} differs from chat city ${chatCity.toUpperCase()} — verify prices`;
      }
    }

    // A completed/cancelled order is a PAST order — verifying a fresh booking
    // against it produces a verdict about the wrong order (chats are full of
    // historical confirmation messages). Client skips stale and tries the
    // next candidate request ID. (Domain rule from Mohan, 2026-06-12.)
    // I8: Age-aware stale rule: cancelled always; completed>30d; any>90d.
    // Mechanism: isOrderStale() from crm-client.ts (vendored from fb/src/pipeline/enrichment.ts:75-78)
    // For multi-patient, check the matched order's staleness; for single/fallback, check the entire request.
    let stale = false;
    if (ordersByPatientName.size > 1 && rawOrders.length > 0) {
      // Multi-patient: check matched order staleness (if a match was found).
      // I8: Must use rawOrders (not crmOrdersArray) — isOrderStale() needs order_status + created_on.
      // I0: exact equality only for medical names (no substring/fuzzy match)
      let matchedRawOrder = rawOrders.find((o: any) => {
        const oNorm = norm(String(o?.patient_name || ''));
        const bNorm = norm(String(bookedName || ''));
        return oNorm && bNorm && oNorm === bNorm;
      });
      // I10: fallback to first order only if exactly ONE order exists
      if (!matchedRawOrder && rawOrders.length === 1) {
        matchedRawOrder = rawOrders[0];
      }
      if (matchedRawOrder) {
        stale = isOrderStale(matchedRawOrder);
      }
    } else {
      // Single-patient or fallback: check full request
      stale = isOrderStale(d);
    }

    // ──────────────────────────────────────────────────────────────────
    // 30-MIN BOOKING WINDOW (Mohan, 2026-06-24)
    // ──────────────────────────────────────────────────────────────────
    // A customer can paste an OLD request ID in chat ("my last order was
    // BLR1000293"). The extension scrapes it and would verify a months-old
    // order instead of the booking being made now. Gate: the request is the
    // live booking only if it was CREATED within the last 30 min. The order
    // is created DURING the live chat, so a fresh booking's created_on ≈ now;
    // an old pasted ID is hours/days back and drops out here.
    //
    // Outside the window → silent skip (found:false, outsideWindow:true) so
    // the client falls through to its next candidate and shows nothing —
    // same handling as a missing order. createdOn is returned so the client
    // can pick the LATEST when several candidates qualify.
    // created_on lives on the CRM order (same field isOrderStale reads), with
    // the request-detail root as a fallback. rawOrders[0] is the booking's
    // order; for multi-patient all orders share one request created_on.
    if (!isWithinBookingWindow(rawCreatedOn)) {
      logToFile('booking-check-log.jsonl', {
        conversationId: conversationId || null,
        agentEmail: resolveAgentEmail(req),
        requestId,
        found: false,
        outsideWindow: true,
        detectedSource,
        verificationUnavailable: verdictUnavailable,
        verificationError: verdictUnavailable
          ? (recoveredDetection.verificationError || 'Required verification evidence is unavailable')
          : undefined,
        verificationReason: verdictUnavailable
          ? (classified.verificationReason || recoveredDetection.verificationReason)
          : undefined,
        createdOn: createdIso,
        ageMin: createdIso ? Math.round((Date.now() - new Date(createdIso).getTime()) / 60000) : null,
      });
      return res.json({ requestId, found: false, outsideWindow: true, createdOn: createdIso });
    }

    // Verdict row — logged only for a booking that passed the window gate,
    // so every verdict row is a LIVE booking dated by bookingCreatedOn
    // (never null past this line; T8 measures on exactly these rows).
    logToFile('booking-check-log.jsonl', {
      conversationId: conversationId || null,
      agentEmail: resolveAgentEmail(req),
      requestId,
      bookingCreatedOn: createdIso,
      chatCity: chatCity || null,  // City from the chat/extension (for audit trail)
      detectedSource,
      verificationUnavailable: verdictUnavailable,
      verificationError: verdictUnavailable
        ? (recoveredDetection.verificationError || 'Required verification evidence is unavailable')
        : undefined,
      verificationReason: verdictUnavailable
        ? (classified.verificationReason || recoveredDetection.verificationReason)
        : undefined,
      needCoverage,
      optimizationAdherence,
      addressCheck,
      verdict: classified.verdict,
      bookedCount: bookedTests.length,
      // What copilot surfaced for this chat (the extraction union). Recorded
      // so cart-edit attribution can tell an agent RE-adding a test copilot
      // already caught (genuine human edit) from an agent PATCHING an
      // extraction miss copilot never surfaced (still a defect). 2026-07-04.
      detectedTests: Array.isArray(detectedTests) ? detectedTests : [],
      missingFromBooking,
      demoMismatches,
      perPatientChecks: perPatientChecks || undefined,
      status,
    });

    const response: Record<string, unknown> = {
      requestId,
      found: true,
      stale,
      status,
      createdOn: createdIso,
      bookedTests,
      bookedName,
      bookedAge,
      bookedGender,
      missingFromBooking,
      demoMismatches,
      perPatientChecks,
      cityWarning,
      // OMS form scraped name="Unknown" (half-loaded form) → demographic checks
      // were skipped, so an ok:true verdict does NOT confirm patient identity.
      // Surfaced explicitly so the panel can say "identity not verified" instead
      // of letting green imply it was (2026-07-02 accuracy audit, finding 5).
      identityUnverified,
      needCoverage,
      optimizationAdherence,
      addressCheck,
    };
    if (classified.verificationUnavailable) {
      // No requested-test evidence means no verdict. Omit `ok` so the extension
      // cannot render a hollow green and its poller can follow retryability.
      response.verificationUnavailable = true;
      response.error = recoveredDetection.verificationError || 'Required verification evidence is unavailable';
      response.verificationReason = classified.verificationReason ||
        recoveredDetection.verificationReason || 'verification_evidence_unavailable';
      response.retryable = recoveredDetection.retryable === true || !verificationUnavailable;
    } else {
      response.verdict = classified.verdict;
      response.ok = classified.ok;
    }
    res.json(response);
  } catch (err: any) {
    console.error('[booking-check] failed:', err.message);
    res.status(502).json({ error: 'CRM lookup failed: ' + err.message });
  }
});

export default router;
