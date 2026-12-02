/**
 * Intelligence Reports — Phase 5 + Phase 6
 *
 * 1. Demand Heatmap: test × city × week matrix
 * 2. Non-Conversion Analysis: reason breakdown routed to teams
 * 3. Agent Effectiveness: per-agent conversion rate
 * 4. Monthly Marketing Intelligence: comprehensive aggregation
 * 5. Signal Routing (Phase 6): automated alerts to team leads
 */

import { existsSync, readFileSync, writeFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { readDedupedOptimizeLog } from '../utils/helpers.js';

const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || '';
const DATA_DIR = join(process.cwd(), 'data');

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
  unresolvedTests?: string[];
  unavailableTests?: string[];
  hasErrors?: boolean;
  itemCount?: number;
  inputs?: string[];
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
  agentId?: string;
  agentName?: string;
}

interface EventEntry {
  ts: string;
  conversationId: string;
  event: string;
  agentId?: string;
  agentName?: string;
  [key: string]: any;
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

function weekKey(ts: string): string {
  const d = new Date(ts);
  // ISO week: Monday-based
  const jan1 = new Date(d.getFullYear(), 0, 1);
  const days = Math.floor((d.getTime() - jan1.getTime()) / 86400000);
  const week = Math.ceil((days + jan1.getDay() + 1) / 7);
  return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// 1. Demand Heatmap — test × city × week
// ---------------------------------------------------------------------------

export interface DemandHeatmap {
  period: { from: string; to: string };
  weeks: string[];
  cities: string[];
  heatmap: Array<{
    test: string;
    total: number;
    byCityWeek: Record<string, Record<string, number>>;  // city → week → count
  }>;
  topByCity: Record<string, Array<{ test: string; count: number }>>;
}

export function generateDemandHeatmap(since?: Date): DemandHeatmap {
  const sinceDate = since || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const now = new Date();

  // Deduped by conversationId (manufacturing hardening 2026-07-01, Part 2) —
  // see helpers.ts readDedupedOptimizeLog.
  const optimizations = readDedupedOptimizeLog<OptimizeEntry>(sinceDate);
  const outcomes = readJsonl<OutcomeEntry>('outcome-log.jsonl', sinceDate);

  // Collect test mentions from both logs
  const testCityWeek = new Map<string, Map<string, Map<string, number>>>();
  const allWeeks = new Set<string>();
  const allCities = new Set<string>();

  function record(test: string, city: string, ts: string) {
    const t = test.toLowerCase().trim();
    if (t.length <= 1) return;
    const c = city || 'unknown';
    const w = weekKey(ts);
    allWeeks.add(w);
    allCities.add(c);

    if (!testCityWeek.has(t)) testCityWeek.set(t, new Map());
    const cityMap = testCityWeek.get(t)!;
    if (!cityMap.has(c)) cityMap.set(c, new Map());
    const weekMap = cityMap.get(c)!;
    weekMap.set(w, (weekMap.get(w) || 0) + 1);
  }

  // From outcome log (has extracted test names)
  for (const o of outcomes) {
    if (o.extracted) {
      for (const t of o.extracted) record(t, o.city, o.ts);
    }
  }

  // From optimize log (unresolved = demand gap)
  for (const o of optimizations) {
    if (o.inputs) {
      for (const t of o.inputs) record(t, o.city, o.ts);
    }
  }

  const weeks = [...allWeeks].sort();
  const cities = [...allCities].sort();

  // Build heatmap sorted by total demand
  const heatmap = [...testCityWeek.entries()]
    .map(([test, cityMap]) => {
      let total = 0;
      const byCityWeek: Record<string, Record<string, number>> = {};
      for (const [city, weekMap] of cityMap) {
        byCityWeek[city] = {};
        for (const [week, count] of weekMap) {
          byCityWeek[city][week] = count;
          total += count;
        }
      }
      return { test, total, byCityWeek };
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, 50);

  // Top tests per city
  const topByCity: Record<string, Array<{ test: string; count: number }>> = {};
  for (const city of cities) {
    const testCounts = new Map<string, number>();
    for (const [test, cityMap] of testCityWeek) {
      const weekMap = cityMap.get(city);
      if (weekMap) {
        let sum = 0;
        for (const c of weekMap.values()) sum += c;
        testCounts.set(test, sum);
      }
    }
    topByCity[city] = [...testCounts.entries()]
      .map(([test, count]) => ({ test, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 15);
  }

  return {
    period: {
      from: sinceDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      to: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    },
    weeks,
    cities,
    heatmap,
    topByCity,
  };
}

// ---------------------------------------------------------------------------
// 2. Non-Conversion Analysis — reasons routed to business teams
// ---------------------------------------------------------------------------

export interface NonConversionAnalysis {
  period: { from: string; to: string };
  totalNotBooked: number;
  reasons: Array<{
    reason: string;
    count: number;
    pct: number;
    routeTo: string;       // which team should act on this
    actionable: string;    // what they should do
    byCityBreakdown: Record<string, number>;
    trend: 'up' | 'down' | 'stable';
  }>;
  cityHotspots: Array<{
    city: string;
    notBookedCount: number;
    topReason: string;
    conversionRate: number;
  }>;
}

const REASON_ROUTING: Record<string, { team: string; action: string }> = {
  price: { team: 'Pricing', action: 'Review city-specific pricing, check competitor rates' },
  availability: { team: 'Operations/Lab Ops', action: 'Expand test availability, add capacity in affected cities' },
  convenience: { team: 'Logistics', action: 'Review home collection coverage, slot availability' },
  not_offered: { team: 'Product/Catalog', action: 'Evaluate adding requested tests/packages to catalog' },
  browsing: { team: 'Marketing', action: 'Nurture sequence for undecided customers, retargeting' },
  competitor: { team: 'Strategy', action: 'Competitive analysis — which competitors, which cities, which tests' },
  trust: { team: 'Marketing', action: 'Trust-building content, methodology transparency, certifications' },
  other: { team: 'IS Team Lead', action: 'Review and reclassify — may indicate missing reason category' },
};

export function generateNonConversionAnalysis(since?: Date): NonConversionAnalysis {
  const sinceDate = since || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const now = new Date();

  const outcomes = readJsonl<OutcomeEntry>('outcome-log.jsonl', sinceDate);
  const notBooked = outcomes.filter(o => o.outcome === 'not_booked');
  const booked = outcomes.filter(o => o.outcome === 'booked');

  // Reason breakdown
  const reasonData = new Map<string, { count: number; cities: Map<string, number> }>();
  for (const o of notBooked) {
    const r = o.reason || 'unspecified';
    if (!reasonData.has(r)) reasonData.set(r, { count: 0, cities: new Map() });
    const d = reasonData.get(r)!;
    d.count++;
    d.cities.set(o.city, (d.cities.get(o.city) || 0) + 1);
  }

  // Simple trend: compare first half vs second half of period
  const midpoint = new Date((sinceDate.getTime() + now.getTime()) / 2);
  const firstHalf = notBooked.filter(o => new Date(o.ts) < midpoint);
  const secondHalf = notBooked.filter(o => new Date(o.ts) >= midpoint);

  function trendFor(reason: string): 'up' | 'down' | 'stable' {
    const first = firstHalf.filter(o => (o.reason || 'unspecified') === reason).length;
    const second = secondHalf.filter(o => (o.reason || 'unspecified') === reason).length;
    if (second > first * 1.2) return 'up';
    if (second < first * 0.8) return 'down';
    return 'stable';
  }

  const reasons = [...reasonData.entries()]
    .map(([reason, d]) => {
      const routing = REASON_ROUTING[reason] || REASON_ROUTING.other;
      const byCityBreakdown: Record<string, number> = {};
      for (const [city, count] of d.cities) byCityBreakdown[city] = count;
      return {
        reason,
        count: d.count,
        pct: notBooked.length > 0 ? Math.round((d.count / notBooked.length) * 100) : 0,
        routeTo: routing.team,
        actionable: routing.action,
        byCityBreakdown,
        trend: trendFor(reason),
      };
    })
    .sort((a, b) => b.count - a.count);

  // City hotspots
  const cityStats = new Map<string, { nb: number; b: number; topReason: string; topCount: number }>();
  for (const o of outcomes) {
    const c = o.city || 'unknown';
    if (!cityStats.has(c)) cityStats.set(c, { nb: 0, b: 0, topReason: '', topCount: 0 });
    const s = cityStats.get(c)!;
    if (o.outcome === 'booked') s.b++;
    else s.nb++;
  }
  // Find top reason per city
  for (const o of notBooked) {
    const c = o.city || 'unknown';
    const s = cityStats.get(c)!;
    // Simple: just track most common reason
    const r = o.reason || 'unspecified';
    const reasonCount = notBooked.filter(x => x.city === o.city && (x.reason || 'unspecified') === r).length;
    if (reasonCount > s.topCount) { s.topReason = r; s.topCount = reasonCount; }
  }

  const cityHotspots = [...cityStats.entries()]
    .map(([city, s]) => ({
      city,
      notBookedCount: s.nb,
      topReason: s.topReason || 'n/a',
      conversionRate: (s.b + s.nb) > 0 ? Math.round((s.b / (s.b + s.nb)) * 100) : 0,
    }))
    .sort((a, b) => b.notBookedCount - a.notBookedCount);

  return {
    period: {
      from: sinceDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      to: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    },
    totalNotBooked: notBooked.length,
    reasons,
    cityHotspots,
  };
}

// ---------------------------------------------------------------------------
// 3. Agent Effectiveness — per-agent conversion rate
// ---------------------------------------------------------------------------

export interface AgentEffectiveness {
  period: { from: string; to: string };
  agents: Array<{
    agentId: string;
    agentName: string;
    totalConversations: number;
    booked: number;
    notBooked: number;
    conversionRate: number;
    avgCart: number;
    totalRevenue: number;
    topReasons: Array<{ reason: string; count: number }>;
    citySplit: Record<string, number>;
  }>;
  teamTotals: {
    totalConversations: number;
    booked: number;
    conversionRate: number;
    avgCart: number;
  };
}

export function generateAgentEffectiveness(since?: Date): AgentEffectiveness {
  const sinceDate = since || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const now = new Date();

  const outcomes = readJsonl<OutcomeEntry>('outcome-log.jsonl', sinceDate);
  const events = readJsonl<EventEntry>('events-log.jsonl', sinceDate);

  // Build agent map from events (conversation_opened carries agentId)
  const convAgent = new Map<string, { id: string; name: string }>();
  for (const e of events) {
    if (e.agentId && e.conversationId) {
      convAgent.set(e.conversationId, { id: e.agentId, name: e.agentName || e.agentId });
    }
  }

  // Also check outcome entries for agent info
  for (const o of outcomes) {
    if (o.agentId && o.conversationId) {
      convAgent.set(o.conversationId, { id: o.agentId, name: o.agentName || o.agentId });
    }
  }

  // Aggregate per agent
  const agentData = new Map<string, {
    name: string;
    booked: number;
    notBooked: number;
    cartSum: number;
    reasons: Map<string, number>;
    cities: Map<string, number>;
  }>();

  for (const o of outcomes) {
    const agent = convAgent.get(o.conversationId);
    const agentId = agent?.id || 'unknown';
    const agentName = agent?.name || 'Unknown Agent';

    if (!agentData.has(agentId)) {
      agentData.set(agentId, {
        name: agentName,
        booked: 0,
        notBooked: 0,
        cartSum: 0,
        reasons: new Map(),
        cities: new Map(),
      });
    }

    const d = agentData.get(agentId)!;
    if (o.outcome === 'booked') {
      d.booked++;
      d.cartSum += o.cartTotal || 0;
    } else {
      d.notBooked++;
      if (o.reason) d.reasons.set(o.reason, (d.reasons.get(o.reason) || 0) + 1);
    }
    d.cities.set(o.city || 'unknown', (d.cities.get(o.city || 'unknown') || 0) + 1);
  }

  const agents = [...agentData.entries()]
    .map(([agentId, d]) => {
      const total = d.booked + d.notBooked;
      const topReasons = [...d.reasons.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);
      const citySplit: Record<string, number> = {};
      for (const [city, count] of d.cities) citySplit[city] = count;

      return {
        agentId,
        agentName: d.name,
        totalConversations: total,
        booked: d.booked,
        notBooked: d.notBooked,
        conversionRate: total > 0 ? Math.round((d.booked / total) * 100) : 0,
        avgCart: d.booked > 0 ? Math.round(d.cartSum / d.booked) : 0,
        totalRevenue: d.cartSum,
        topReasons,
        citySplit,
      };
    })
    .sort((a, b) => b.totalConversations - a.totalConversations);

  const teamBooked = agents.reduce((s, a) => s + a.booked, 0);
  const teamTotal = agents.reduce((s, a) => s + a.totalConversations, 0);
  const teamCartSum = agents.reduce((s, a) => s + a.totalRevenue, 0);

  return {
    period: {
      from: sinceDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      to: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    },
    agents,
    teamTotals: {
      totalConversations: teamTotal,
      booked: teamBooked,
      conversionRate: teamTotal > 0 ? Math.round((teamBooked / teamTotal) * 100) : 0,
      avgCart: teamBooked > 0 ? Math.round(teamCartSum / teamBooked) : 0,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Monthly Marketing Intelligence Report
// ---------------------------------------------------------------------------

export interface MonthlyIntelligence {
  period: { from: string; to: string; month: string };
  demandHeatmap: DemandHeatmap;
  nonConversion: NonConversionAnalysis;
  agentEffectiveness: AgentEffectiveness;
  catalogGaps: {
    notFound: Array<{ test: string; count: number; cities: string[] }>;
    notAvailable: Array<{ test: string; count: number; cities: string[] }>;
  };
  priceSensitivity: {
    avgCartBooked: number;
    avgCartNotBooked: number;
    priceDropoffThreshold: number;
    citySensitivity: Array<{ city: string; avgBooked: number; avgNotBooked: number; gap: number }>;
  };
  weekOverWeek: {
    weeks: Array<{
      week: string;
      optimizations: number;
      booked: number;
      notBooked: number;
      conversionRate: number;
    }>;
  };
}

export function generateMonthlyIntelligence(since?: Date): MonthlyIntelligence {
  const sinceDate = since || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const now = new Date();
  const month = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: 'long' });

  const heatmap = generateDemandHeatmap(sinceDate);
  const nonConversion = generateNonConversionAnalysis(sinceDate);
  const agentEff = generateAgentEffectiveness(sinceDate);

  // Deduped by conversationId (manufacturing hardening 2026-07-01, Part 2) —
  // see helpers.ts readDedupedOptimizeLog.
  const optimizations = readDedupedOptimizeLog<OptimizeEntry>(sinceDate);
  const outcomes = readJsonl<OutcomeEntry>('outcome-log.jsonl', sinceDate);

  // Catalog gaps — aggregate unresolved and unavailable
  const notFoundMap = new Map<string, { count: number; cities: Set<string> }>();
  const notAvailMap = new Map<string, { count: number; cities: Set<string> }>();
  for (const o of optimizations) {
    for (const t of o.unresolvedTests || []) {
      const k = t.toLowerCase().trim();
      if (!notFoundMap.has(k)) notFoundMap.set(k, { count: 0, cities: new Set() });
      const d = notFoundMap.get(k)!;
      d.count++;
      d.cities.add(o.city);
    }
    for (const t of o.unavailableTests || []) {
      const k = t.toLowerCase().trim();
      if (!notAvailMap.has(k)) notAvailMap.set(k, { count: 0, cities: new Set() });
      const d = notAvailMap.get(k)!;
      d.count++;
      d.cities.add(o.city);
    }
  }

  const notFound = [...notFoundMap.entries()]
    .map(([test, d]) => ({ test, count: d.count, cities: [...d.cities] }))
    .sort((a, b) => b.count - a.count).slice(0, 20);
  const notAvailable = [...notAvailMap.entries()]
    .map(([test, d]) => ({ test, count: d.count, cities: [...d.cities] }))
    .sort((a, b) => b.count - a.count).slice(0, 20);

  // Price sensitivity
  const bookedOutcomes = outcomes.filter(o => o.outcome === 'booked' && o.cartTotal > 0);
  const notBookedOutcomes = outcomes.filter(o => o.outcome === 'not_booked' && o.cartTotal > 0);
  const avgCartBooked = bookedOutcomes.length > 0
    ? Math.round(bookedOutcomes.reduce((s, o) => s + o.cartTotal, 0) / bookedOutcomes.length) : 0;
  const avgCartNotBooked = notBookedOutcomes.length > 0
    ? Math.round(notBookedOutcomes.reduce((s, o) => s + o.cartTotal, 0) / notBookedOutcomes.length) : 0;

  // City sensitivity
  const cityPriceData = new Map<string, { bookedSum: number; bookedN: number; nbSum: number; nbN: number }>();
  for (const o of outcomes) {
    if (o.cartTotal <= 0) continue;
    const c = o.city || 'unknown';
    if (!cityPriceData.has(c)) cityPriceData.set(c, { bookedSum: 0, bookedN: 0, nbSum: 0, nbN: 0 });
    const d = cityPriceData.get(c)!;
    if (o.outcome === 'booked') { d.bookedSum += o.cartTotal; d.bookedN++; }
    else { d.nbSum += o.cartTotal; d.nbN++; }
  }
  const citySensitivity = [...cityPriceData.entries()]
    .map(([city, d]) => {
      const avgB = d.bookedN > 0 ? Math.round(d.bookedSum / d.bookedN) : 0;
      const avgNB = d.nbN > 0 ? Math.round(d.nbSum / d.nbN) : 0;
      return { city, avgBooked: avgB, avgNotBooked: avgNB, gap: avgNB - avgB };
    })
    .sort((a, b) => b.gap - a.gap);

  // Week over week
  const weekData = new Map<string, { opt: number; b: number; nb: number }>();
  for (const o of optimizations) {
    const w = weekKey(o.ts);
    if (!weekData.has(w)) weekData.set(w, { opt: 0, b: 0, nb: 0 });
    weekData.get(w)!.opt++;
  }
  for (const o of outcomes) {
    const w = weekKey(o.ts);
    if (!weekData.has(w)) weekData.set(w, { opt: 0, b: 0, nb: 0 });
    const d = weekData.get(w)!;
    if (o.outcome === 'booked') d.b++;
    else d.nb++;
  }
  const weeks = [...weekData.entries()]
    .map(([week, d]) => ({
      week,
      optimizations: d.opt,
      booked: d.b,
      notBooked: d.nb,
      conversionRate: (d.b + d.nb) > 0 ? Math.round((d.b / (d.b + d.nb)) * 100) : 0,
    }))
    .sort((a, b) => a.week.localeCompare(b.week));

  return {
    period: {
      from: sinceDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      to: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      month,
    },
    demandHeatmap: heatmap,
    nonConversion: nonConversion,
    agentEffectiveness: agentEff,
    catalogGaps: { notFound, notAvailable },
    priceSensitivity: {
      avgCartBooked,
      avgCartNotBooked,
      priceDropoffThreshold: avgCartNotBooked,
      citySensitivity,
    },
    weekOverWeek: { weeks },
  };
}

// ---------------------------------------------------------------------------
// 5. Phase 6 — Signal Routing to Team Leads via Slack
// ---------------------------------------------------------------------------

interface SignalRoute {
  channel: string;   // Slack channel or DM
  signals: string[];
}

const SIGNAL_ROUTES: Record<string, SignalRoute> = {
  pricing: { channel: '#pricing-alerts', signals: ['price'] },
  operations: { channel: '#ops-alerts', signals: ['availability', 'convenience'] },
  product: { channel: '#product-alerts', signals: ['not_offered'] },
  marketing: { channel: '#marketing-alerts', signals: ['browsing', 'trust'] },
  strategy: { channel: '#strategy-alerts', signals: ['competitor'] },
};

function buildSignalBlocks(analysis: NonConversionAnalysis, heatmap: DemandHeatmap): Record<string, any[]> {
  const routedBlocks: Record<string, any[]> = {};

  for (const [team, route] of Object.entries(SIGNAL_ROUTES)) {
    const relevantReasons = analysis.reasons.filter(r => route.signals.includes(r.reason));
    if (relevantReasons.length === 0) continue;

    const blocks: any[] = [];
    blocks.push({
      type: 'header',
      text: { type: 'plain_text', text: `IS Intelligence Signal — ${team.toUpperCase()}` },
    });
    blocks.push({ type: 'divider' });

    for (const r of relevantReasons) {
      const trendEmoji = r.trend === 'up' ? '📈' : r.trend === 'down' ? '📉' : '➡️';
      const cities = Object.entries(r.byCityBreakdown)
        .sort(([, a], [, b]) => b - a)
        .map(([city, count]) => `${city}: ${count}`)
        .join(', ');

      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*${r.reason.toUpperCase()}* — ${r.count} lost bookings (${r.pct}%) ${trendEmoji}\n`
            + `Cities: ${cities}\n`
            + `Action: ${r.actionable}`,
        },
      });
    }

    // Add top demand gaps for product team
    if (team === 'product' && heatmap.heatmap.length > 0) {
      blocks.push({ type: 'divider' });
      const topDemand = heatmap.heatmap.slice(0, 10)
        .map((t, i) => `${i + 1}. ${t.test} (${t.total}x)`)
        .join('\n');
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: `*Top Demand This Period*\n${topDemand}` },
      });
    }

    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `Agent Copilot — ${analysis.period.from} to ${analysis.period.to}` }],
    });

    routedBlocks[team] = blocks;
  }

  return routedBlocks;
}

export async function routeSignals(since?: Date): Promise<{
  analysis: NonConversionAnalysis;
  heatmap: DemandHeatmap;
  routed: Record<string, boolean>;
}> {
  const analysis = generateNonConversionAnalysis(since);
  const heatmap = generateDemandHeatmap(since);
  const signalBlocks = buildSignalBlocks(analysis, heatmap);
  const routed: Record<string, boolean> = {};

  for (const [team, blocks] of Object.entries(signalBlocks)) {
    const channel = SIGNAL_ROUTES[team]?.channel || '#copilot-alerts';
    routed[team] = await postToSlack(channel, blocks);
  }

  // Save signal report
  try {
    const reportFile = join(DATA_DIR, `signals-${analysis.period.to}.json`);
    writeFileSync(reportFile, JSON.stringify({ analysis, routed }, null, 2));
  } catch { /* non-critical */ }

  return { analysis, heatmap, routed };
}

async function postToSlack(channel: string, blocks: any[]): Promise<boolean> {
  if (!SLACK_BOT_TOKEN) {
    console.warn(`[signals] SLACK_BOT_TOKEN not set, skipping ${channel}`);
    return false;
  }

  try {
    const resp = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SLACK_BOT_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ channel, blocks, text: 'IS Intelligence Signal' }),
    });
    const data: any = await resp.json();
    if (!data.ok) {
      console.error(`[signals] Slack error (${channel}):`, data.error);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[signals] Slack post failed (${channel}):`, err);
    return false;
  }
}
