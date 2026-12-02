// =============================================================
// Reports Routes — All reporting and analytics endpoints
// =============================================================

import { Router, type Request, type Response } from 'express';
import { sendDailyReport } from '../services/daily-report.js';
import { readLog, DATA_DIR } from '../utils/helpers.js';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const router = Router();

// ============================================================
// POST /api/report/daily — generate and push daily report to Slack
// ============================================================
router.post('/report/daily', async (_req: Request, res: Response) => {
  try {
    const { report, slackSent, agentSlackSent } = await sendDailyReport();
    res.json({ report, slackSent, agentSlackSent });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/report/daily — get report without sending to Slack
router.get('/report/daily', async (_req: Request, res: Response) => {
  try {
    const { generateReport } = await import('../services/daily-report.js');
    const report = await generateReport();
    res.json(report);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/report/weekly — generate + post weekly intelligence report to Slack
// ============================================================
router.post('/report/weekly', async (req: Request, res: Response) => {
  try {
    const { sendWeeklyReport } = await import('../services/weekly-report.js');
    const days = parseInt(String(req.query.days || '7'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const { report, slackSent } = await sendWeeklyReport(since);
    res.json({ report, slackSent });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/weekly — generate report without posting to Slack
// ============================================================
router.get('/report/weekly', async (req: Request, res: Response) => {
  try {
    const { generateWeeklyReport } = await import('../services/weekly-report.js');
    const days = parseInt(String(req.query.days || '7'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const report = generateWeeklyReport(since);
    res.json(report);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/demand-gaps — top unfulfilled test requests
// ============================================================
router.get('/report/demand-gaps', async (req: Request, res: Response) => {
  try {
    const { getDemandGaps } = await import('../services/weekly-report.js');
    const days = parseInt(String(req.query.days || '7'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const gaps = getDemandGaps(since);
    res.json(gaps);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/agent-performance — comprehensive agent analytics
// Tool success/error rate, demand gaps, AHT, workflow analysis
// ============================================================
router.get('/report/agent-performance', async (req: Request, res: Response) => {
  try {
    const { generateAgentPerformance } = await import('../services/agent-analytics.js');
    const days = parseInt(String(req.query.days || '7'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const report = generateAgentPerformance(since);
    res.json(report);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/demand-heatmap — test × city × week matrix
// ============================================================
router.get('/report/demand-heatmap', async (req: Request, res: Response) => {
  try {
    const { generateDemandHeatmap } = await import('../services/intelligence-reports.js');
    const days = parseInt(String(req.query.days || '30'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    res.json(generateDemandHeatmap(since));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/non-conversion — reason analysis with team routing
// ============================================================
router.get('/report/non-conversion', async (req: Request, res: Response) => {
  try {
    const { generateNonConversionAnalysis } = await import('../services/intelligence-reports.js');
    const days = parseInt(String(req.query.days || '30'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    res.json(generateNonConversionAnalysis(since));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/agent-effectiveness — per-agent conversion rates
// ============================================================
router.get('/report/agent-effectiveness', async (req: Request, res: Response) => {
  try {
    const { generateAgentEffectiveness } = await import('../services/intelligence-reports.js');
    const days = parseInt(String(req.query.days || '30'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    res.json(generateAgentEffectiveness(since));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/monthly-intelligence — comprehensive monthly report
// ============================================================
router.get('/report/monthly-intelligence', async (req: Request, res: Response) => {
  try {
    const { generateMonthlyIntelligence } = await import('../services/intelligence-reports.js');
    const days = parseInt(String(req.query.days || '30'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    res.json(generateMonthlyIntelligence(since));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/jobs/reconcile-nightly — manually trigger nightly reconcile
// (the cron fires at 02:00 IST; this lets ops re-run for a specific day)
// ============================================================
router.post('/jobs/reconcile-nightly', async (_req: Request, res: Response) => {
  try {
    const { runNightlyReconciliation } = await import('../jobs/reconcile-nightly.js');
    const summary = await runNightlyReconciliation();
    res.json(summary);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/jobs/sheet-export — manually trigger sheet export
// ============================================================
router.post('/jobs/sheet-export', async (_req: Request, res: Response) => {
  try {
    const { runNightlySheetExport } = await import('../jobs/sheet-export.js');
    const summary = await runNightlySheetExport();
    res.json(summary);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// POST /api/report/route-signals — Phase 6: send signals to team Slack channels
// ============================================================
router.post('/report/route-signals', async (req: Request, res: Response) => {
  try {
    const { routeSignals } = await import('../services/intelligence-reports.js');
    const days = parseInt(String(req.body?.days || '7'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const result = await routeSignals(since);
    res.json({ ok: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/funnel — top-of-funnel analysis
// How many enquiries, how many sales, conversion at each stage
// ============================================================
router.get('/report/funnel', async (req: Request, res: Response) => {
  try {
    const days = parseInt(String(req.query.days || '30'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const events = readLog<{ ts: string; conversationId: string; event: string; [k: string]: any }>('events-log.jsonl', since);
    const optimizations = readLog<{ ts: string; conversationId?: string; city: string; inputCount: number; resolvedCount: number; cartTotal: number; savedAmount?: number; itemCount?: number }>('optimize-log.jsonl', since);
    const outcomes = readLog<{ ts: string; conversationId: string; outcome: string; reason?: string; city: string; cartTotal: number }>('outcome-log.jsonl', since);

    // Dedup by conversationId (latest row wins). Both logs are append-only with
    // duplicate rows per conversation — optimize-log is inflated ~500× by
    // per-keystroke re-runs (chunk:41151); outcome-log gets a fresh row on every
    // re-tag/correction. Money sums (totalSaved, revenue) MUST use the deduped
    // lists or the same cart is counted many times. Rows without conversationId
    // are kept as their own bucket.
    const dedupByConv = <T extends { ts: string; conversationId?: string | null }>(rows: T[]): T[] => {
      const byConv = new Map<string, T>();
      const noConv: T[] = [];
      for (const r of rows) {
        if (!r.conversationId) { noConv.push(r); continue; }
        const prev = byConv.get(r.conversationId);
        if (!prev || new Date(r.ts).getTime() >= new Date(prev.ts).getTime()) byConv.set(r.conversationId, r);
      }
      return [...byConv.values(), ...noConv];
    };
    const optimizationsDistinct = dedupByConv(optimizations);
    const outcomesDistinct = dedupByConv(outcomes);

    // Stage 1: Conversations opened (top of funnel)
    const convOpened = new Set(events.filter(e => e.event === 'conversation_opened').map(e => e.conversationId));

    // Stage 2: Pipeline started (agent engaged with tool)
    const pipelineStarted = new Set(events.filter(e => e.event === 'pipeline_started').map(e => e.conversationId));

    // Stage 3: Optimization run
    const optimized = new Set(events.filter(e => e.event === 'pipeline_complete').map(e => e.conversationId));

    // Stage 4: Copy for OMS (agent prepared booking)
    const copiedForOMS = new Set(events.filter(e => e.event === 'copy_for_oms').map(e => e.conversationId));

    // Stage 5: Outcome tagged
    const outcomeTagged = new Set(outcomes.map(o => o.conversationId));
    const bookedConvs = new Set(outcomes.filter(o => o.outcome === 'booked').map(o => o.conversationId));
    const notBookedConvs = new Set(outcomes.filter(o => o.outcome === 'not_booked').map(o => o.conversationId));

    // Non-sales (conversations where no optimization was run — likely enquiry only)
    const enquiryOnly = new Set([...convOpened].filter(id => !optimized.has(id)));

    // Revenue
    const bookedOutcomes = outcomesDistinct.filter(o => o.outcome === 'booked');
    const totalRevenue = bookedOutcomes.reduce((s, o) => s + (o.cartTotal || 0), 0);

    // Non-conversion reasons
    const reasonCounts: Record<string, number> = {};
    for (const o of outcomes) {
      if (o.outcome === 'not_booked' && o.reason) {
        reasonCounts[o.reason] = (reasonCounts[o.reason] || 0) + 1;
      }
    }

    // City breakdown
    const cityFunnel: Record<string, { opened: number; optimized: number; booked: number; notBooked: number; revenue: number }> = {};
    // Revenue must not double-count a conversation re-tagged 'booked' multiple
    // times → accumulate over the deduped outcomes (latest row per conversation).
    // booked/notBooked counts stay on the raw stream (they count tag events).
    const revenueByCity = new Map<string, number>();
    for (const o of outcomesDistinct) {
      if (o.outcome === 'booked') {
        const c = o.city || 'unknown';
        revenueByCity.set(c, (revenueByCity.get(c) || 0) + (o.cartTotal || 0));
      }
    }
    for (const o of outcomes) {
      const c = o.city || 'unknown';
      if (!cityFunnel[c]) cityFunnel[c] = { opened: 0, optimized: 0, booked: 0, notBooked: 0, revenue: 0 };
      if (o.outcome === 'booked') cityFunnel[c].booked++;
      else cityFunnel[c].notBooked++;
    }
    for (const [c, rev] of revenueByCity) {
      if (!cityFunnel[c]) cityFunnel[c] = { opened: 0, optimized: 0, booked: 0, notBooked: 0, revenue: 0 };
      cityFunnel[c].revenue = rev;
    }

    const total = Math.max(convOpened.size, optimizations.length, outcomes.length, 1);

    res.json({
      period: {
        from: since.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
        to: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
        days,
      },
      funnel: {
        conversationsOpened: convOpened.size,
        enquiryOnly: enquiryOnly.size,
        pipelineStarted: pipelineStarted.size,
        optimizationsRun: optimized.size || optimizations.length,
        copiedForOMS: copiedForOMS.size,
        outcomeTagged: outcomeTagged.size,
        booked: bookedConvs.size,
        notBooked: notBookedConvs.size,
      },
      conversionRates: {
        openedToOptimized: convOpened.size > 0 ? Math.round(((optimized.size || optimizations.length) / convOpened.size) * 100) : 0,
        optimizedToCopied: optimized.size > 0 ? Math.round((copiedForOMS.size / (optimized.size || optimizations.length)) * 100) : 0,
        copiedToBooked: copiedForOMS.size > 0 ? Math.round((bookedConvs.size / copiedForOMS.size) * 100) : 0,
        overallConversion: convOpened.size > 0 ? Math.round((bookedConvs.size / convOpened.size) * 100) : 0,
        tagRate: convOpened.size > 0 ? Math.round((outcomeTagged.size / convOpened.size) * 100) : 0,
      },
      revenue: {
        total: totalRevenue,
        avgBookingValue: bookedConvs.size > 0 ? Math.round(totalRevenue / bookedConvs.size) : 0,
        totalOptimizations: optimizations.length,
        totalSaved: optimizationsDistinct.reduce((s, o) => s + (o.savedAmount || 0), 0),
      },
      nonConversionReasons: Object.entries(reasonCounts)
        .map(([reason, count]) => ({ reason, count, pct: notBookedConvs.size > 0 ? Math.round((count / notBookedConvs.size) * 100) : 0 }))
        .sort((a, b) => b.count - a.count),
      cityBreakdown: Object.entries(cityFunnel)
        .map(([city, d]) => ({
          city,
          ...d,
          conversionRate: (d.booked + d.notBooked) > 0 ? Math.round((d.booked / (d.booked + d.notBooked)) * 100) : 0,
        }))
        .sort((a, b) => (b.booked + b.notBooked) - (a.booked + a.notBooked)),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/report/time-motion — agent workflow time & motion study
// What agents spend time on, where bottlenecks are
// ============================================================
router.get('/report/time-motion', async (req: Request, res: Response) => {
  try {
    const days = parseInt(String(req.query.days || '7'), 10);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const events = readLog<{ ts: string; conversationId: string; event: string; clientTs?: string; pipelineMs?: number; metadata?: any; [k: string]: any }>('events-log.jsonl', since);

    // Group events by conversation
    const convEvents = new Map<string, Array<{ event: string; ts: number; meta?: any }>>();
    for (const e of events) {
      if (!convEvents.has(e.conversationId)) convEvents.set(e.conversationId, []);
      convEvents.get(e.conversationId)!.push({
        event: e.event,
        ts: new Date(e.clientTs || e.ts).getTime(),
        meta: e.metadata || e,
      });
    }

    // Activity counts
    const activityCounts: Record<string, number> = {};
    for (const e of events) {
      activityCounts[e.event] = (activityCounts[e.event] || 0) + 1;
    }

    // Per-conversation timing analysis
    const conversationTimings: Array<{
      id: string;
      totalDurationMs: number;
      events: number;
      phases: Record<string, number>;
    }> = [];

    const phaseTimings = new Map<string, number[]>(); // phase → durations[]

    for (const [convId, evts] of convEvents) {
      if (evts.length < 2) continue;
      const sorted = evts.sort((a, b) => a.ts - b.ts);
      const totalMs = sorted[sorted.length - 1].ts - sorted[0].ts;
      if (totalMs <= 0 || totalMs > 3600000) continue; // skip outliers (>1hr)

      const phases: Record<string, number> = {};

      // Measure time between key events
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const curr = sorted[i];
        const gap = curr.ts - prev.ts;
        const phaseName = `${prev.event} → ${curr.event}`;
        phases[phaseName] = gap;

        if (!phaseTimings.has(phaseName)) phaseTimings.set(phaseName, []);
        phaseTimings.get(phaseName)!.push(gap);
      }

      conversationTimings.push({ id: convId, totalDurationMs: totalMs, events: sorted.length, phases });
    }

    // Aggregate phase timings
    const phaseStats = [...phaseTimings.entries()]
      .filter(([, durations]) => durations.length >= 2) // need at least 2 data points
      .map(([phase, durations]) => {
        const sorted = [...durations].sort((a, b) => a - b);
        const avg = Math.round(sorted.reduce((s, d) => s + d, 0) / sorted.length);
        const p50 = sorted[Math.floor(sorted.length * 0.5)];
        const p95 = sorted[Math.floor(sorted.length * 0.95)];
        return { phase, count: sorted.length, avgMs: avg, p50Ms: p50, p95Ms: p95 };
      })
      .sort((a, b) => b.avgMs - a.avgMs);

    // Time spent on each activity type
    const activityTime: Record<string, { count: number; totalTimeAfterMs: number }> = {};
    for (const [, evts] of convEvents) {
      const sorted = evts.sort((a, b) => a.ts - b.ts);
      for (let i = 0; i < sorted.length; i++) {
        const e = sorted[i];
        const timeAfter = i < sorted.length - 1 ? sorted[i + 1].ts - e.ts : 0;
        if (!activityTime[e.event]) activityTime[e.event] = { count: 0, totalTimeAfterMs: 0 };
        activityTime[e.event].count++;
        activityTime[e.event].totalTimeAfterMs += timeAfter;
      }
    }

    const activities = Object.entries(activityTime)
      .map(([event, d]) => ({
        event,
        count: d.count,
        avgTimeAfterMs: d.count > 0 ? Math.round(d.totalTimeAfterMs / d.count) : 0,
        totalTimeMs: d.totalTimeAfterMs,
      }))
      .sort((a, b) => b.totalTimeMs - a.totalTimeMs);

    // Session duration stats
    const durations = conversationTimings.map(c => c.totalDurationMs).sort((a, b) => a - b);
    const avgDuration = durations.length > 0 ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length) : 0;

    res.json({
      period: {
        from: since.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
        to: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
        days,
      },
      summary: {
        totalConversations: convEvents.size,
        totalEvents: events.length,
        avgSessionDurationMs: avgDuration,
        avgSessionDurationMin: Math.round(avgDuration / 60000 * 10) / 10,
        medianSessionDurationMs: durations.length > 0 ? durations[Math.floor(durations.length / 2)] : 0,
      },
      activityBreakdown: activities,
      phaseTimings: phaseStats,
      bottlenecks: phaseStats.slice(0, 5).map(p => ({
        phase: p.phase,
        avgMs: p.avgMs,
        avgSec: Math.round(p.avgMs / 100) / 10,
        suggestion: p.avgMs > 30000 ? 'Agent spending significant time here — automation opportunity'
          : p.avgMs > 10000 ? 'Moderate time — consider UX improvement'
          : 'Reasonable',
      })),
      eventCounts: Object.entries(activityCounts)
        .map(([event, count]) => ({ event, count }))
        .sort((a, b) => b.count - a.count),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
