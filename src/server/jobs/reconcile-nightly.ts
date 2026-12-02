// =============================================================
// Nightly Reconciliation Job
//
// Walks yesterday's optimize-log entries and, for each entry with a
// phone number, asks CRM for the customer's order history and finds
// the booking that falls within ±6h of the optimize event. Diffs the
// optimizer's recommendation against the actual booking and writes a
// reconciliation row to data/reconciliation.jsonl.
//
// Runs at 02:00 IST daily, scheduled from src/server/jobs/scheduler.ts.
// =============================================================

import { readLog, logToFile, istISOString, dedupeOptimizeLog } from '../utils/helpers.js';
import { reconcile, logReconciliation } from '../analytics/reconciliation.js';
import { getOrderList, type OrderSummary } from '../services/crm-client.js';
import { getCatalogExpansionMap } from '../services/catalog-expansion.js';

interface OptimizeEntry {
  ts: string;
  city?: string;
  agentEmail?: string | null;
  phone?: string | null;
  conversationId?: string | null;
  inputTests?: string[];
  recommendedTests?: string[];
  cartTotal?: number;
  hasErrors?: boolean;
}

const MATCH_WINDOW_MS = 6 * 60 * 60 * 1000; // ±6h

export interface NightlyReconcileSummary {
  window: { fromIST: string; toIST: string };
  scanned: number;
  skippedNoPhone: number;
  skippedNoMatch: number;
  reconciled: number;
  avgMatchRate: number;
  worstAgent: { email: string; avgMatchRate: number } | null;
  topMissedTests: Array<{ test: string; count: number }>;
}

function istWindowForYesterday(): { start: Date; end: Date; fromIST: string; toIST: string } {
  // IST = UTC+5:30. "Yesterday" = the IST calendar day before today.
  const now = new Date();
  const istNow = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  const yesterdayIstMidnight = new Date(Date.UTC(
    istNow.getUTCFullYear(),
    istNow.getUTCMonth(),
    istNow.getUTCDate() - 1,
    0, 0, 0, 0,
  ));
  // Convert back to wall-clock UTC by subtracting the IST offset
  const start = new Date(yesterdayIstMidnight.getTime() - 5.5 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const fmt = (d: Date) =>
    d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return { start, end, fromIST: fmt(start), toIST: fmt(end) };
}

// CRM returns createdAt as "DD-MM-YYYY hh:mm:ss AM/PM" (e.g. "17-06-2026 06:21:14 PM").
// JS `new Date()` CANNOT parse this (returns Invalid Date) — which silently made
// EVERY order unmatchable → reconciliation stuck at 0% match (root cause found
// 2026-06-18: not a window/join bug, a date-parse bug). Parse it explicitly to
// an IST wall-clock instant (CRM timestamps are IST).
function parseCrmDate(s: string): number {
  const m = String(s || '').match(
    /^(\d{2})-(\d{2})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)$/i,
  );
  if (!m) {
    // Fallback: maybe a future CRM change emits ISO — try native parse.
    const native = new Date(s).getTime();
    return Number.isNaN(native) ? NaN : native;
  }
  let [, dd, mm, yyyy, hh, min, ss, ap] = m;
  let hour = parseInt(hh, 10) % 12;
  if (/pm/i.test(ap)) hour += 12;
  // Build as a UTC instant for IST wall-clock (IST = UTC+5:30).
  const utcMs = Date.UTC(+yyyy, +mm - 1, +dd, hour, +min, +ss) - 5.5 * 60 * 60 * 1000;
  return utcMs;
}

function findMatchingOrder(orders: OrderSummary[], optimizeTs: Date): OrderSummary | null {
  let best: { order: OrderSummary; gap: number } | null = null;
  for (const o of orders) {
    if (!o.createdAt) continue;
    const orderTs = parseCrmDate(o.createdAt);
    if (Number.isNaN(orderTs)) continue;
    const gap = Math.abs(orderTs - optimizeTs.getTime());
    if (gap > MATCH_WINDOW_MS) continue;
    if (!best || gap < best.gap) best = { order: o, gap };
  }
  return best ? best.order : null;
}

export async function runNightlyReconciliation(): Promise<NightlyReconcileSummary> {
  const { start, end, fromIST, toIST } = istWindowForYesterday();

  const allEntries = readLog<OptimizeEntry>('optimize-log.jsonl', start);
  // Filter to entries strictly inside the IST yesterday window
  const windowEntries = allEntries.filter(e => {
    const ts = new Date(e.ts).getTime();
    return ts >= start.getTime() && ts < end.getTime();
  });
  // Dedup by conversationId, keep latest (manufacturing hardening 2026-07-01,
  // Part 2). Without this, a conversation with N per-keystroke /optimize
  // re-runs was reconciled N times against the same CRM order — inflating
  // `scanned`/`reconciled` counts and letting an early, since-superseded
  // draft cart's mismatch count stand in for the actual final recommendation
  // the agent booked from. Same dedup rule as every other optimize-log
  // reader (see helpers.ts dedupeOptimizeLog).
  const entries = dedupeOptimizeLog(windowEntries);

  let scanned = 0;
  let skippedNoPhone = 0;
  let skippedNoMatch = 0;
  let reconciled = 0;

  const matchRates: number[] = [];
  const agentRates = new Map<string, number[]>();
  const missedCounts = new Map<string, number>();

  // Per-city catalog expansion maps, fetched once per city (2026-07-03).
  // Lets reconcile() use the same panel-aware + specimen-guarded coverage the
  // live booking-check uses, instead of raw string equality that false-flagged
  // "TSH" vs "TSH (Abbot)" and "Total T3" vs "T3 - Total".
  const expansionByCity = new Map<string, Map<string, string[]>>();
  const expansionForCity = async (city: string | undefined): Promise<Map<string, string[]> | undefined> => {
    const c = (city || '').trim();
    if (!c) return undefined; // no city → fall back to direct-name reconcile
    if (!expansionByCity.has(c)) {
      try {
        expansionByCity.set(c, await getCatalogExpansionMap(c));
      } catch (err: any) {
        console.warn(`[reconcile-nightly] expansion map fetch failed (city=${c}):`, err?.message);
        expansionByCity.set(c, new Map()); // cache the failure — don't retry per entry
      }
    }
    return expansionByCity.get(c);
  };

  for (const e of entries) {
    scanned++;

    if (!e.phone) {
      skippedNoPhone++;
      continue;
    }

    // Use recommendedTests (the optimizer's actual output) when available,
    // falling back to inputTests (what the agent asked for).
    const recommended = e.recommendedTests && e.recommendedTests.length > 0
      ? e.recommendedTests
      : (e.inputTests || []);
    if (recommended.length === 0) {
      skippedNoMatch++;
      continue;
    }

    let orders: OrderSummary[] = [];
    try {
      orders = await getOrderList(e.phone);
    } catch (err: any) {
      console.warn(`[reconcile-nightly] CRM fetch failed for ${e.phone}:`, err.message);
      continue;
    }

    const match = findMatchingOrder(orders, new Date(e.ts));
    if (!match) {
      skippedNoMatch++;
      // Log the miss so we can distinguish "agent didn't book" from
      // "reconciliation job skipped due to no data"
      logToFile('reconciliation.jsonl', {
        reconciledAt: istISOString(),
        status: 'no_matching_order',
        optimizeTs: e.ts,
        phone: e.phone,
        agentEmail: e.agentEmail || null,
        conversationId: e.conversationId || null,
        city: e.city || null,
        recommendedTests: recommended,
      });
      continue;
    }

    const r = reconcile(recommended, match.tests, await expansionForCity(e.city));
    reconciled++;
    matchRates.push(r.matchRate);

    const agentKey = e.agentEmail || 'anonymous';
    const existing = agentRates.get(agentKey) || [];
    existing.push(r.matchRate);
    agentRates.set(agentKey, existing);

    for (const m of r.missing) {
      const key = m.toLowerCase().trim();
      missedCounts.set(key, (missedCounts.get(key) || 0) + 1);
    }

    // Mirror to the existing reconciliation sheet via logReconciliation,
    // and keep a full JSONL row locally for the reports pipeline.
    await logReconciliation({
      timestamp: istISOString(),
      phone: e.phone,
      city: e.city || '',
      optimizerTests: recommended,
      bookedTests: match.tests,
      matchRate: r.matchRate,
      missingFromOptimizer: r.missing,
      extraInOptimizer: r.extra,
    });

    logToFile('reconciliation.jsonl', {
      reconciledAt: istISOString(),
      status: 'matched',
      optimizeTs: e.ts,
      phone: e.phone,
      agentEmail: e.agentEmail || null,
      conversationId: e.conversationId || null,
      city: e.city || null,
      recommendedTests: recommended,
      bookedTests: match.tests,
      matchRate: r.matchRate,
      missing: r.missing,
      extra: r.extra,
      orderId: match.requestId,
      orderStatus: match.status,
      bookedAmount: match.totalAmount,
      recommendedAmount: e.cartTotal || 0,
    });
  }

  const avgMatchRate = matchRates.length > 0
    ? Math.round(matchRates.reduce((s, x) => s + x, 0) / matchRates.length)
    : 0;

  let worstAgent: { email: string; avgMatchRate: number } | null = null;
  for (const [email, rates] of agentRates) {
    if (rates.length < 3) continue; // Need >=3 data points to name/shame
    const avg = Math.round(rates.reduce((s, x) => s + x, 0) / rates.length);
    if (!worstAgent || avg < worstAgent.avgMatchRate) {
      worstAgent = { email, avgMatchRate: avg };
    }
  }

  const topMissedTests = [...missedCounts.entries()]
    .map(([test, count]) => ({ test, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const summary: NightlyReconcileSummary = {
    window: { fromIST, toIST },
    scanned,
    skippedNoPhone,
    skippedNoMatch,
    reconciled,
    avgMatchRate,
    worstAgent,
    topMissedTests,
  };

  // Persist the summary so /report/daily can pick it up
  logToFile('reconciliation-summary.jsonl', summary);

  console.log(`[reconcile-nightly] ${fromIST} → ${toIST}: scanned=${scanned} reconciled=${reconciled} avgMatch=${avgMatchRate}%`);
  return summary;
}
