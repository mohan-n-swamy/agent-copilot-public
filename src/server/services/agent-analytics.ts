/**
 * Agent Performance Analytics — Phase 5
 *
 * Aggregates events-log.jsonl + optimize-log.jsonl into:
 * 1. Tool metrics: success rate, error rate, resolution rate
 * 2. Demand gaps: what customers ask for that we can't provide
 * 3. AHT breakdown: time-to-first-result, pipeline time, total handle time
 * 4. Workflow analysis: which steps agents use, where they spend time
 * 5. Quality scoring: per-conversation quality indicators
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { dedupeOptimizeLog } from '../utils/helpers.js';

const DATA_DIR = join(process.cwd(), 'data');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface EventEntry {
  ts: string;
  conversationId: string;
  event: string;
  [key: string]: any;
}

interface OptimizeEntry {
  ts: string;
  city: string;
  agentEmail?: string | null;
  phone?: string | null;
  conversationId?: string | null;
  inputCount: number;
  resolvedCount: number;
  cartTotal: number;
  usedGreedy?: boolean;
  savedAmount?: number;
  itemCount?: number;
  recommendedTests?: string[];
  unresolvedTests?: string[];
  unavailableTests?: string[];
  hasErrors?: boolean;
}

export interface AgentPerformanceReport {
  period: { from: string; to: string };

  toolMetrics: {
    totalOptimizations: number;
    successRate: number;       // % with zero errors
    errorRate: number;         // % with any error (unresolved or unavailable)
    avgResolutionRate: number; // avg % of inputs resolved
    avgItemCount: number;
  };

  demandGaps: {
    unresolvedTests: Array<{ test: string; count: number }>;  // NOT FOUND
    unavailableTests: Array<{ test: string; count: number }>; // NOT AVAILABLE in city
    totalGapConversations: number;
    gapRate: number;
  };

  timing: {
    avgPipelineMs: number;
    p50PipelineMs: number;
    p95PipelineMs: number;
    avgTimeToFirstResult: number; // conversation_opened → pipeline_complete
  };

  workflow: {
    totalConversations: number;
    copyForOmsRate: number;    // % of conversations where agent copied for OMS
    omsCheckRate: number;      // % of conversations with an OMS booking check
    avgOmsChecks: number;      // avg booking checks per conversation
    outcomeTagRate: number;    // % of conversations with outcome tagged
  };

  cityBreakdown: Array<{
    city: string;
    count: number;
    successRate: number;
    avgCart: number;
    errorRate: number;
  }>;

  // Per-agent rollup — enabled by agentEmail stamping on events + optimize logs
  agentBreakdown: Array<{
    agentEmail: string;
    optimizations: number;
    conversations: number;
    successRate: number;
    errorRate: number;
    avgCart: number;
    totalSavings: number;
    copyForOmsRate: number;
    outcomeTagRate: number;
    avgTimeToFirstResultMs: number;
  }>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readJsonl<T>(file: string, since?: Date): T[] {
  const filePath = join(DATA_DIR, file);
  if (!existsSync(filePath)) return [];
  const lines = readFileSync(filePath, 'utf-8').trim().split('\n').filter(Boolean);
  return lines
    .map(l => { try { return JSON.parse(l) as T; } catch { return null; } })
    .filter((x): x is T => x !== null)
    .filter(x => !since || new Date((x as any).ts) >= since);
}

function percentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

// ---------------------------------------------------------------------------
// Report generation
// ---------------------------------------------------------------------------

export function generateAgentPerformance(since?: Date): AgentPerformanceReport {
  const sinceDate = since || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const now = new Date();

  const events = readJsonl<EventEntry>('events-log.jsonl', sinceDate);
  const optimizations = readJsonl<OptimizeEntry>('optimize-log.jsonl', sinceDate);

  // Dedup by conversationId, keeping the LATEST row per conversation. The
  // optimize-log has one row PER /optimize call — inflated ~500× by per-keystroke
  // sidepanel re-runs (chunk:41151). Summing cartTotal/savedAmount over the raw
  // rows double-counts the same cart many times → inflated avgCart, savings,
  // city revenue. Money/aggregate metrics MUST use this deduped list; rows with
  // no conversationId (legacy/anon) are kept as-is (each is its own bucket).
  // Canonical algorithm lives in helpers.ts dedupeOptimizeLog — every other
  // optimize-log reader in the codebase now uses it too (manufacturing
  // hardening 2026-07-01, Part 2); this was the ORIGINAL correct
  // implementation, folded into the shared helper rather than duplicated.
  const optimizationsDistinct: OptimizeEntry[] = dedupeOptimizeLog(optimizations);

  // --- Tool Metrics ---
  const withErrors = optimizations.filter(o => o.hasErrors);
  const successRate = optimizations.length > 0
    ? Math.round(((optimizations.length - withErrors.length) / optimizations.length) * 100) : 0;
  const errorRate = optimizations.length > 0
    ? Math.round((withErrors.length / optimizations.length) * 100) : 0;
  const avgResRate = optimizations.length > 0
    ? Math.round(optimizations.reduce((s, o) => s + (o.resolvedCount / Math.max(o.inputCount, 1)), 0) / optimizations.length * 100) : 0;
  const avgItemCount = optimizations.length > 0
    ? Math.round(optimizations.reduce((s, o) => s + (o.itemCount || 0), 0) / optimizations.length * 10) / 10 : 0;

  // --- Demand Gaps ---
  const unresolvedMap = new Map<string, number>();
  const unavailableMap = new Map<string, number>();
  let gapConversations = 0;

  for (const o of optimizations) {
    const hasGap = (o.unresolvedTests?.length || 0) > 0 || (o.unavailableTests?.length || 0) > 0;
    if (hasGap) gapConversations++;

    for (const t of o.unresolvedTests || []) {
      const key = t.toLowerCase().trim();
      unresolvedMap.set(key, (unresolvedMap.get(key) || 0) + 1);
    }
    for (const t of o.unavailableTests || []) {
      const key = t.toLowerCase().trim();
      unavailableMap.set(key, (unavailableMap.get(key) || 0) + 1);
    }
  }

  const unresolvedTests = [...unresolvedMap.entries()]
    .map(([test, count]) => ({ test, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const unavailableTests = [...unavailableMap.entries()]
    .map(([test, count]) => ({ test, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  // --- Timing ---
  // Group events by conversationId
  const convEvents = new Map<string, EventEntry[]>();
  for (const e of events) {
    if (!convEvents.has(e.conversationId)) convEvents.set(e.conversationId, []);
    convEvents.get(e.conversationId)!.push(e);
  }

  const pipelineTimes: number[] = [];
  const timeToFirstResult: number[] = [];

  for (const [, evts] of convEvents) {
    // Pipeline timing from event metadata
    const pipelineComplete = evts.find(e => e.event === 'pipeline_complete');
    if (pipelineComplete?.pipelineMs) {
      pipelineTimes.push(pipelineComplete.pipelineMs);
    }

    // Time from conversation_opened to pipeline_complete
    const opened = evts.find(e => e.event === 'conversation_opened');
    if (opened && pipelineComplete) {
      const openedTs = new Date(opened.clientTs || opened.ts).getTime();
      const completeTs = new Date(pipelineComplete.clientTs || pipelineComplete.ts).getTime();
      const diff = completeTs - openedTs;
      if (diff > 0 && diff < 300000) { // < 5 minutes (filter outliers)
        timeToFirstResult.push(diff);
      }
    }
  }

  // --- Workflow ---
  const totalConversations = convEvents.size;
  let copyOmsCount = 0;
  let omsCheckCount = 0;
  let totalOmsChecks = 0;
  let outcomeCount = 0;

  for (const [, evts] of convEvents) {
    if (evts.some(e => e.event === 'copy_for_oms')) copyOmsCount++;
    const checks = evts.filter(e => e.event === 'oms_check' || e.event === 'oms_booking');
    if (checks.length > 0) omsCheckCount++;
    totalOmsChecks += checks.length;
    if (evts.some(e => e.event === 'outcome_tagged')) outcomeCount++;
  }

  // --- City Breakdown ---
  // Use the deduped list so cartSum (→ avgCart) reflects distinct conversations,
  // not per-keystroke re-runs of the same cart.
  const cityMap = new Map<string, { count: number; errors: number; cartSum: number }>();
  for (const o of optimizationsDistinct) {
    const c = cityMap.get(o.city) || { count: 0, errors: 0, cartSum: 0 };
    c.count++;
    if (o.hasErrors) c.errors++;
    c.cartSum += o.cartTotal || 0;
    cityMap.set(o.city, c);
  }

  const cityBreakdown = [...cityMap.entries()]
    .map(([city, d]) => ({
      city,
      count: d.count,
      successRate: d.count > 0 ? Math.round(((d.count - d.errors) / d.count) * 100) : 0,
      avgCart: d.count > 0 ? Math.round(d.cartSum / d.count) : 0,
      errorRate: d.count > 0 ? Math.round((d.errors / d.count) * 100) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  // --- Per-agent breakdown (Gap 1 wiring) ---
  // Groups optimize-log by agentEmail, joins with events-log (also keyed by
  // agentEmail) to derive TTFR, copy-rate, and outcome-rate per person.
  interface AgentAgg {
    optimizations: number;
    errors: number;
    cartSum: number;
    savings: number;
    conversationIds: Set<string>;
  }
  // Deduped: cartSum/savings must not double-count per-keystroke re-runs of the
  // same conversation's cart. `optimizations` here becomes the distinct-
  // conversation count (the honest denominator, consistent with the daily-report
  // distinctConversations fix), so avgCart = cartSum/optimizations stays correct.
  const agentMap = new Map<string, AgentAgg>();
  for (const o of optimizationsDistinct) {
    const key = o.agentEmail || 'anonymous';
    const a = agentMap.get(key) || {
      optimizations: 0,
      errors: 0,
      cartSum: 0,
      savings: 0,
      conversationIds: new Set<string>(),
    };
    a.optimizations++;
    if (o.hasErrors) a.errors++;
    a.cartSum += o.cartTotal || 0;
    a.savings += o.savedAmount || 0;
    if (o.conversationId) a.conversationIds.add(o.conversationId);
    agentMap.set(key, a);
  }

  // Per-agent event bucket (conversations, copy-rate, outcome-rate, TTFR)
  const agentEventBucket = new Map<string, {
    conversationIds: Set<string>;
    copyForOmsConvs: Set<string>;
    outcomeConvs: Set<string>;
    timeToFirstResultMs: number[];
  }>();

  for (const [convId, evts] of convEvents) {
    const sample = evts.find(e => e.agentEmail) || evts[0];
    const key = (sample as any)?.agentEmail || 'anonymous';
    const bucket = agentEventBucket.get(key) || {
      conversationIds: new Set<string>(),
      copyForOmsConvs: new Set<string>(),
      outcomeConvs: new Set<string>(),
      timeToFirstResultMs: [] as number[],
    };
    bucket.conversationIds.add(convId);
    if (evts.some(e => e.event === 'copy_for_oms')) bucket.copyForOmsConvs.add(convId);
    if (evts.some(e => e.event === 'outcome_tagged')) bucket.outcomeConvs.add(convId);

    const opened = evts.find(e => e.event === 'conversation_opened');
    const pc = evts.find(e => e.event === 'pipeline_complete');
    if (opened && pc) {
      const ot = new Date(opened.clientTs || opened.ts).getTime();
      const ct = new Date(pc.clientTs || pc.ts).getTime();
      const diff = ct - ot;
      if (diff > 0 && diff < 300000) bucket.timeToFirstResultMs.push(diff);
    }
    agentEventBucket.set(key, bucket);
  }

  const agentBreakdown = [...agentMap.entries()]
    .map(([email, a]) => {
      const bucket = agentEventBucket.get(email);
      const convCount = bucket?.conversationIds.size || a.conversationIds.size;
      const copyRate = convCount > 0 && bucket
        ? Math.round((bucket.copyForOmsConvs.size / convCount) * 100) : 0;
      const outcomeRate = convCount > 0 && bucket
        ? Math.round((bucket.outcomeConvs.size / convCount) * 100) : 0;
      const avgTTFR = bucket && bucket.timeToFirstResultMs.length > 0
        ? Math.round(bucket.timeToFirstResultMs.reduce((s, t) => s + t, 0) / bucket.timeToFirstResultMs.length)
        : 0;

      return {
        agentEmail: email,
        optimizations: a.optimizations,
        conversations: convCount,
        successRate: a.optimizations > 0
          ? Math.round(((a.optimizations - a.errors) / a.optimizations) * 100) : 0,
        errorRate: a.optimizations > 0
          ? Math.round((a.errors / a.optimizations) * 100) : 0,
        avgCart: a.optimizations > 0 ? Math.round(a.cartSum / a.optimizations) : 0,
        totalSavings: Math.round(a.savings),
        copyForOmsRate: copyRate,
        outcomeTagRate: outcomeRate,
        avgTimeToFirstResultMs: avgTTFR,
      };
    })
    .sort((a, b) => b.optimizations - a.optimizations);

  return {
    period: {
      from: sinceDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      to: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    },
    toolMetrics: {
      totalOptimizations: optimizations.length,
      successRate,
      errorRate,
      avgResolutionRate: avgResRate,
      avgItemCount,
    },
    demandGaps: {
      unresolvedTests,
      unavailableTests,
      totalGapConversations: gapConversations,
      gapRate: optimizations.length > 0 ? Math.round((gapConversations / optimizations.length) * 100) : 0,
    },
    timing: {
      avgPipelineMs: pipelineTimes.length > 0 ? Math.round(pipelineTimes.reduce((s, t) => s + t, 0) / pipelineTimes.length) : 0,
      p50PipelineMs: percentile(pipelineTimes, 50),
      p95PipelineMs: percentile(pipelineTimes, 95),
      avgTimeToFirstResult: timeToFirstResult.length > 0
        ? Math.round(timeToFirstResult.reduce((s, t) => s + t, 0) / timeToFirstResult.length) : 0,
    },
    workflow: {
      totalConversations,
      copyForOmsRate: totalConversations > 0 ? Math.round((copyOmsCount / totalConversations) * 100) : 0,
      omsCheckRate: totalConversations > 0 ? Math.round((omsCheckCount / totalConversations) * 100) : 0,
      avgOmsChecks: totalConversations > 0 ? Math.round((totalOmsChecks / totalConversations) * 10) / 10 : 0,
      outcomeTagRate: totalConversations > 0 ? Math.round((outcomeCount / totalConversations) * 100) : 0,
    },
    cityBreakdown,
    agentBreakdown,
  };
}
