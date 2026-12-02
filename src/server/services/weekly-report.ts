/**
 * Weekly Intelligence Report — Phase 5 Analytics
 *
 * Aggregates from optimize-log.jsonl + outcome-log.jsonl:
 * 1. Conversion funnel (chats → recommendations → bookings)
 * 2. Non-conversion reasons breakdown by city
 * 3. Top requested tests and demand trends
 * 4. Latent demand (NOT FOUND / NOT AVAILABLE tests)
 * 5. City distribution and cart metrics
 *
 * Posts to #copilot-alerts Slack channel.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { readDedupedOptimizeLog, readLog, dedupeBookingCheckLog } from '../utils/helpers.js';
import { deriveOutcomes, type ManualOutcomeRow, type BookingCheckRow, type ReconciliationRow } from './outcome-derivation.js';

const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || '';
const SLACK_CHANNEL = process.env.SLACK_CHANNEL || '#copilot-alerts';
const DATA_DIR = join(process.cwd(), 'data');
const OPTIMIZE_LOG = join(DATA_DIR, 'optimize-log.jsonl');
const OUTCOME_LOG = join(DATA_DIR, 'outcome-log.jsonl');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface OptimizeEntry {
  ts: string;
  city: string;
  conversationId?: string | null;
  inputCount: number;
  resolvedCount: number;
  cartTotal: number;
  usedGreedy?: boolean;
  savedAmount?: number;
}

interface OutcomeEntry {
  ts: string;
  conversationId: string;
  outcome: 'booked' | 'not_booked';
  reason?: string;
  city: string;
  extractedCount: number;
  extracted?: string[];
  itemCount: number;
  cartTotal: number;
}

export interface WeeklyReport {
  period: { from: string; to: string };
  funnel: {
    totalOptimizations: number;
    totalOutcomes: number;
    booked: number;
    bookedManual: number;
    bookedAuto: number;
    notBooked: number;
    untracked: number;
    coveragePct: number;
    conversionRate: number;
  };
  nonConversionReasons: Array<{ reason: string; count: number; pct: number }>;
  cityBreakdown: Array<{
    city: string;
    optimizations: number;
    booked: number;
    notBooked: number;
    conversionRate: number;
    avgCart: number;
  }>;
  topTests: Array<{ test: string; count: number }>;
  demandGaps: Array<{ test: string; count: number; type: 'not_found' | 'not_available' }>;
  savings: {
    totalSaved: number;
    greedyUsedPct: number;
    avgCart: number;
  };
}

// ---------------------------------------------------------------------------
// Data readers
// ---------------------------------------------------------------------------

function readJsonl<T>(file: string, since?: Date): T[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean);
  return lines
    .map(l => { try { return JSON.parse(l) as T; } catch { return null; } })
    .filter((x): x is T => x !== null)
    .filter(x => !since || new Date((x as any).ts) >= since);
}

// ---------------------------------------------------------------------------
// Report generation
// ---------------------------------------------------------------------------

export function generateWeeklyReport(since?: Date): WeeklyReport {
  const sinceDate = since || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const now = new Date();

  // Deduped by conversationId (manufacturing hardening 2026-07-01, Part 2) —
  // see helpers.ts readDedupedOptimizeLog.
  const optimizations = readDedupedOptimizeLog<OptimizeEntry>(sinceDate);
  const outcomes = readJsonl<OutcomeEntry>(OUTCOME_LOG, sinceDate);

  // --- Derived outcomes (manual > booking-check > reconciliation) ---
  // Auto signals close the manual-tagging gap (2026-07-13 report: 47 tagged
  // of 1062 opts). See outcome-derivation.ts for precedence + why not_booked
  // is never auto-inferred.
  // Auto signals attribute only to THIS window's optimizations: a
  // booking-check/recon row inside the window can reference a conversation
  // optimized before it (recon runs nightly, so its ts lags the chat by up to
  // a day) — without this gate those bleed across week boundaries.
  const windowConvs = new Set(
    optimizations.map(o => o.conversationId).filter((c): c is string => Boolean(c)),
  );
  const bookingChecks = dedupeBookingCheckLog(
    readLog<BookingCheckRow & { found?: boolean; outsideWindow?: boolean }>('booking-check-log.jsonl', sinceDate),
  ).filter(b => b.conversationId && windowConvs.has(b.conversationId));
  const reconRows = readLog<ReconciliationRow>('reconciliation.jsonl', sinceDate)
    .filter(r => r.conversationId && windowConvs.has(r.conversationId));
  const derived = deriveOutcomes(outcomes as ManualOutcomeRow[], bookingChecks, reconRows);

  // --- Funnel ---
  const derivedRows = [...derived.values()];
  const bookedManual = derivedRows.filter(d => d.outcome === 'booked' && d.source === 'manual').length;
  const bookedAuto = derivedRows.filter(d => d.outcome === 'booked' && d.source !== 'manual').length;
  const booked = bookedManual + bookedAuto;
  const notBooked = derivedRows.filter(d => d.outcome === 'not_booked').length;
  const knownOutcomes = booked + notBooked;
  const conversionRate = knownOutcomes > 0 ? Math.round((booked / knownOutcomes) * 100) : 0;
  // Optimize rows without a conversationId can never be outcome-attributed —
  // they stay in the denominator (and in untracked) deliberately: "we don't
  // know" is the truthful bucket, so coverage% honestly caps below 100 while
  // such rows exist.
  const untracked = Math.max(0, optimizations.length - knownOutcomes);
  const coveragePct = optimizations.length > 0 ? Math.round((knownOutcomes / optimizations.length) * 100) : 0;

  // --- Non-conversion reasons (manual-only by construction: derived rows
  // carry a reason only when source === 'manual') ---
  const reasonCounts = new Map<string, number>();
  for (const d of derivedRows) {
    if (d.outcome === 'not_booked' && d.reason) {
      reasonCounts.set(d.reason, (reasonCounts.get(d.reason) || 0) + 1);
    }
  }
  const nonConversionReasons = [...reasonCounts.entries()]
    .map(([reason, count]) => ({
      reason,
      count,
      pct: notBooked > 0 ? Math.round((count / notBooked) * 100) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  // --- City breakdown ---
  const cityOptMap = new Map<string, { opt: number; booked: number; notBooked: number; cartSum: number }>();
  for (const o of optimizations) {
    const c = cityOptMap.get(o.city) || { opt: 0, booked: 0, notBooked: 0, cartSum: 0 };
    c.opt++;
    c.cartSum += o.cartTotal || 0;
    cityOptMap.set(o.city, c);
  }
  // City per derived outcome: the row's own city (manual tag / recon) when
  // present, else the optimization's city for that conversation (booking-check
  // rows carry no city).
  const convCity = new Map<string, string>();
  for (const o of optimizations) {
    if (o.conversationId && o.city) convCity.set(o.conversationId, o.city);
  }
  for (const d of derivedRows) {
    const city = d.city || convCity.get(d.conversationId) || 'unknown';
    const c = cityOptMap.get(city) || { opt: 0, booked: 0, notBooked: 0, cartSum: 0 };
    if (d.outcome === 'booked') c.booked++;
    else c.notBooked++;
    cityOptMap.set(city, c);
  }
  const cityBreakdown = [...cityOptMap.entries()]
    .map(([city, d]) => ({
      city,
      optimizations: d.opt,
      booked: d.booked,
      notBooked: d.notBooked,
      conversionRate: (d.booked + d.notBooked) > 0 ? Math.round((d.booked / (d.booked + d.notBooked)) * 100) : 0,
      avgCart: d.opt > 0 ? Math.round(d.cartSum / d.opt) : 0,
    }))
    .sort((a, b) => b.optimizations - a.optimizations);

  // --- Top tests ---
  const testCounts = new Map<string, number>();
  for (const o of outcomes) {
    if (o.extracted) {
      for (const t of o.extracted) {
        const key = t.toLowerCase().trim();
        if (key.length > 1) testCounts.set(key, (testCounts.get(key) || 0) + 1);
      }
    }
  }
  const topTests = [...testCounts.entries()]
    .map(([test, count]) => ({ test, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  // --- Demand gaps (from optimize log — tests that didn't resolve) ---
  // These are logged when inputCount > resolvedCount
  const gapTests = new Map<string, { count: number; type: 'not_found' | 'not_available' }>();
  // We'd need the actual unresolved test names — for now aggregate from outcome extracted
  // vs optimization resolved count difference
  const demandGaps = [...gapTests.entries()]
    .map(([test, d]) => ({ test, ...d }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  // --- Savings ---
  const greedyCount = optimizations.filter(o => o.usedGreedy).length;
  const totalSaved = optimizations.reduce((s, o) => s + (o.savedAmount || 0), 0);
  const avgCart = optimizations.length > 0
    ? Math.round(optimizations.reduce((s, o) => s + o.cartTotal, 0) / optimizations.length)
    : 0;

  return {
    period: {
      from: sinceDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      to: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    },
    funnel: {
      totalOptimizations: optimizations.length,
      totalOutcomes: knownOutcomes,
      booked,
      bookedManual,
      bookedAuto,
      notBooked,
      untracked,
      coveragePct,
      conversionRate,
    },
    nonConversionReasons,
    cityBreakdown,
    topTests,
    demandGaps,
    savings: {
      totalSaved,
      greedyUsedPct: optimizations.length > 0 ? Math.round((greedyCount / optimizations.length) * 100) : 0,
      avgCart,
    },
  };
}

// ---------------------------------------------------------------------------
// Slack blocks
// ---------------------------------------------------------------------------

function buildSlackBlocks(report: WeeklyReport): any[] {
  const blocks: any[] = [];

  blocks.push({
    type: 'header',
    text: { type: 'plain_text', text: `IS Weekly Intelligence — ${report.period.from} to ${report.period.to}` },
  });

  // Funnel
  blocks.push({ type: 'divider' });
  const f = report.funnel;
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: '*Conversion Funnel*\n'
        + `Optimizations: *${f.totalOptimizations}*  |  `
        + `Outcomes known: *${f.totalOutcomes}* (${f.coveragePct}% coverage)\n`
        + `Booked: *${f.booked}* (${f.bookedAuto} auto + ${f.bookedManual} manual)  |  `
        + `Not Booked: *${f.notBooked}*  |  Untracked: *${f.untracked}*\n`
        + `Conversion (known outcomes): *${f.conversionRate}%*`,
    },
  });

  // Non-conversion reasons
  if (report.nonConversionReasons.length > 0) {
    const reasons = report.nonConversionReasons.slice(0, 5)
      .map(r => `• ${r.reason}: ${r.count} (${r.pct}%)`)
      .join('\n');
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Non-Conversion Reasons*\n${reasons}` },
    });
  }

  // City breakdown
  blocks.push({ type: 'divider' });
  if (report.cityBreakdown.length > 0) {
    const cities = report.cityBreakdown.slice(0, 6)
      .map(c => `*${c.city}*: ${c.optimizations} opts, ${c.conversionRate}% conv, avg ₹${c.avgCart.toLocaleString('en-IN')}`)
      .join('\n');
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*City Breakdown*\n${cities}` },
    });
  }

  // Top tests
  if (report.topTests.length > 0) {
    blocks.push({ type: 'divider' });
    const tests = report.topTests.slice(0, 10)
      .map((t, i) => `${i + 1}. ${t.test} (${t.count}x)`)
      .join('\n');
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Top Requested Tests*\n${tests}` },
    });
  }

  // Savings
  blocks.push({ type: 'divider' });
  const s = report.savings;
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: '*Optimizer Performance*\n'
        + `Avg Cart: *₹${s.avgCart.toLocaleString('en-IN')}*  |  `
        + `Total Saved: *₹${s.totalSaved.toLocaleString('en-IN')}*  |  `
        + `Greedy Used: *${s.greedyUsedPct}%*`,
    },
  });

  // Footer
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: 'Agent Copilot Weekly Intelligence Report' }],
  });

  return blocks;
}

// ---------------------------------------------------------------------------
// Post to Slack
// ---------------------------------------------------------------------------

async function postToSlack(blocks: any[]): Promise<boolean> {
  if (!SLACK_BOT_TOKEN) {
    console.warn('[weekly-report] SLACK_BOT_TOKEN not set, skipping');
    return false;
  }

  try {
    const resp = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SLACK_BOT_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        channel: SLACK_CHANNEL,
        blocks,
        text: 'IS Weekly Intelligence Report',
      }),
    });

    const data: any = await resp.json();
    if (!data.ok) {
      console.error('[weekly-report] Slack error:', data.error);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[weekly-report] Slack post failed:', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Main: generate and post
// ---------------------------------------------------------------------------

export async function sendWeeklyReport(since?: Date): Promise<{ report: WeeklyReport; slackSent: boolean }> {
  const report = generateWeeklyReport(since);
  const blocks = buildSlackBlocks(report);
  const slackSent = await postToSlack(blocks);

  // Save report
  try {
    const reportFile = join(DATA_DIR, `weekly-${report.period.to}.json`);
    writeFileSync(reportFile, JSON.stringify(report, null, 2));
  } catch { /* non-critical */ }

  return { report, slackSent };
}

// ---------------------------------------------------------------------------
// Demand Gaps — standalone for on-demand queries
// ---------------------------------------------------------------------------

export function getDemandGaps(since?: Date): {
  period: { from: string; to: string };
  totalOptimizations: number;
  gapRate: number;
  gaps: Array<{ test: string; count: number; cities: string[] }>;
} {
  const sinceDate = since || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const now = new Date();

  // Deduped by conversationId (manufacturing hardening 2026-07-01, Part 2) —
  // see helpers.ts readDedupedOptimizeLog.
  const optimizations = readDedupedOptimizeLog<OptimizeEntry>(sinceDate);
  const withGaps = optimizations.filter(o => o.resolvedCount < o.inputCount);

  // For detailed gaps we need the outcome log which has extracted test names
  const outcomes = readJsonl<OutcomeEntry>(OUTCOME_LOG, sinceDate);
  const testCityMap = new Map<string, Set<string>>();
  const testCountMap = new Map<string, number>();

  // Track all extracted tests to find which are common
  for (const o of outcomes) {
    if (o.extracted) {
      for (const t of o.extracted) {
        const key = t.toLowerCase().trim();
        if (key.length <= 1) continue;
        testCountMap.set(key, (testCountMap.get(key) || 0) + 1);
        if (!testCityMap.has(key)) testCityMap.set(key, new Set());
        testCityMap.get(key)!.add(o.city || 'unknown');
      }
    }
  }

  const gaps = [...testCountMap.entries()]
    .map(([test, count]) => ({
      test,
      count,
      cities: [...(testCityMap.get(test) || [])],
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 30);

  return {
    period: {
      from: sinceDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      to: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    },
    totalOptimizations: optimizations.length,
    gapRate: optimizations.length > 0 ? Math.round((withGaps.length / optimizations.length) * 100) : 0,
    gaps,
  };
}
