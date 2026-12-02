import { describe, it, expect } from 'vitest';
import { dedupeOptimizeLog } from '../../src/server/utils/helpers.js';

// Deferred-finding fix (reports.ts / agent-analytics.ts): the optimize-log has
// one row PER /optimize call — inflated ~500× by per-keystroke sidepanel re-runs
// (chunk:41151). Summing cartTotal/savedAmount/revenue over the raw rows counts
// the same conversation's cart many times → inflated metrics. The fix dedups by
// conversationId (latest row wins) before any money aggregation.
//
// Manufacturing hardening (2026-07-01, Part 2): this test now imports the REAL
// shared dedupeOptimizeLog from helpers.ts instead of a local copy — adversarial
// verification found daily-report.ts, weekly-report.ts, intelligence-reports.ts,
// reconcile-nightly.ts, and sheet-export.ts were all reading the RAW log while
// only agent-analytics.ts/reports.ts deduped, causing the same metric name to
// differ ~500x depending which endpoint was queried. All 7 readers now go
// through this one function — testing the real thing, not a parallel copy that
// could silently drift from it.

interface Row { ts: string; conversationId?: string | null; cartTotal?: number; savedAmount?: number; }

describe('analytics dedup-by-conversationId (metric inflation fix)', () => {
  it('keeps one row per conversation — the LATEST', () => {
    const rows: Row[] = [
      { ts: '2026-06-23T10:00:00Z', conversationId: 'C1', cartTotal: 500, savedAmount: 100 },
      { ts: '2026-06-23T10:00:05Z', conversationId: 'C1', cartTotal: 700, savedAmount: 150 }, // re-run, latest
      { ts: '2026-06-23T11:00:00Z', conversationId: 'C2', cartTotal: 300, savedAmount: 50 },
    ];
    const d = dedupeOptimizeLog(rows);
    expect(d.length).toBe(2);
    expect(d.find(r => r.conversationId === 'C1')!.cartTotal).toBe(700); // latest, not 500
  });

  it('totalSaved is NOT inflated by per-keystroke re-runs', () => {
    // same conversation optimized 500 times (per-keystroke) + one other conversation
    const rows: Row[] = [];
    for (let i = 0; i < 500; i++) {
      rows.push({ ts: `2026-06-23T10:00:${String(i % 60).padStart(2, '0')}Z`, conversationId: 'C1', cartTotal: 700, savedAmount: 150 });
    }
    rows.push({ ts: '2026-06-23T12:00:00Z', conversationId: 'C2', cartTotal: 300, savedAmount: 50 });

    const rawTotalSaved = rows.reduce((s, o) => s + (o.savedAmount || 0), 0);
    const dedupedTotalSaved = dedupeOptimizeLog(rows).reduce((s, o) => s + (o.savedAmount || 0), 0);

    expect(rawTotalSaved).toBe(500 * 150 + 50);   // 75050 — the inflated bug value
    expect(dedupedTotalSaved).toBe(150 + 50);       // 200 — the correct value
  });

  it('rows without conversationId are each their own bucket (not collapsed)', () => {
    const rows: Row[] = [
      { ts: '2026-06-23T10:00:00Z', conversationId: null, cartTotal: 100, savedAmount: 10 },
      { ts: '2026-06-23T10:00:01Z', cartTotal: 200, savedAmount: 20 },
    ];
    const d = dedupeOptimizeLog(rows);
    expect(d.length).toBe(2); // both anon rows preserved
    expect(d.reduce((s, o) => s + (o.savedAmount || 0), 0)).toBe(30);
  });
});
