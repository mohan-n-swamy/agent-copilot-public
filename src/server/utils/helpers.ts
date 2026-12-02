// =============================================================
// Shared utility functions for route handlers
// =============================================================

import { appendFile, existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';

export const DATA_DIR = join(process.cwd(), 'data');

export function ensureDataDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}

export function istNow(): string {
  return new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }).replace(',', '');
}

export function istISOString(): string {
  // ISO format but in IST: 2026-04-04T13:30:00+05:30
  const d = new Date();
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().replace('Z', '+05:30');
}

// Analytics writes must never fail the agent request, but they must also never
// fail silently — a full disk or bad mount kills reconciliation + reports
// invisibly (spec 001 SC-005). Loud path: console.error + rate-limited Slack.
const writeFailureAlertedAt = new Map<string, number>();
const WRITE_FAILURE_ALERT_INTERVAL_MS = 10 * 60 * 1000;

function alertWriteFailure(filename: string, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[logToFile] WRITE FAILED ${filename}: ${msg}`);
  const last = writeFailureAlertedAt.get(filename) || 0;
  if (Date.now() - last < WRITE_FAILURE_ALERT_INTERVAL_MS) return;
  writeFailureAlertedAt.set(filename, Date.now());
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) return;
  // Fire-and-forget — alerting must not block or fail the request path
  fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel: process.env.SLACK_CHANNEL || '#copilot-alerts',
      text: `:rotating_light: copilot analytics write FAILED for \`${filename}\`: ${msg} — events are being dropped. Check disk/mount on the VPS.`,
    }),
  }).catch(() => { /* alert channel down — console.error above already fired */ });
}

export function logToFile(filename: string, entry: Record<string, any>) {
  // Fire-and-forget async append — analytics must never block the request
  // path (slim-v2: appendFileSync added 5-50ms per request, worse on slow disk).
  // O_APPEND keeps single-line writes whole; ts field preserves event order.
  try {
    ensureDataDir();
    appendFile(join(DATA_DIR, filename), JSON.stringify({ ts: istISOString(), ...entry }) + '\n', (err) => {
      if (err) alertWriteFailure(filename, err);
    });
  } catch (err) {
    alertWriteFailure(filename, err);
  }
}

export function readLog<T>(file: string, since?: Date): T[] {
  const fp = join(DATA_DIR, file);
  if (!existsSync(fp)) return [];
  const entries = readFileSync(fp, 'utf-8').trim().split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l) as T; } catch { return null; } })
    .filter((x): x is T => x !== null);
  if (since) {
    return entries.filter(x => new Date((x as any).ts) >= since);
  }
  return entries;
}

// Canonical deduped reader for optimize-log.jsonl. The log has ONE ROW PER
// /optimize CALL — inflated ~500x by per-keystroke sidepanel re-runs — so any
// consumer that sums/counts raw rows (cartTotal, avgCart, demand counts,
// row-count-as-conversation-count) silently produces a number ~500x off from
// a consumer that dedupes. Before this fix (manufacturing hardening
// 2026-07-01, Part 2), agent-analytics.ts + reports.ts deduped locally while
// daily-report.ts, weekly-report.ts, intelligence-reports.ts,
// reconcile-nightly.ts, and sheet-export.ts all read raw — same metric name,
// same date range, ~500x different values depending which endpoint you hit
// (confirmed by adversarial-verify Workflow, 2026-07-01). Every reader of
// optimize-log.jsonl MUST go through this function — including sheet-export,
// per explicit decision to have one consistent number everywhere rather than
// a raw-audit-trail exception.
//
// Dedup rule: by conversationId, keep the LATEST row (by ts) per conversation.
// Rows with no conversationId (legacy/anonymous traffic) are kept as their
// own individual buckets — each anonymous call is presumed distinct, since
// there's no key to collapse duplicates on.
export function dedupeOptimizeLog<T extends { ts: string; conversationId?: string | null }>(
  rows: T[],
): T[] {
  const byConv = new Map<string, T>();
  const noConv: T[] = [];
  for (const row of rows) {
    if (!row.conversationId) { noConv.push(row); continue; }
    const prev = byConv.get(row.conversationId);
    if (!prev || new Date(row.ts).getTime() >= new Date(prev.ts).getTime()) {
      byConv.set(row.conversationId, row);
    }
  }
  return [...byConv.values(), ...noConv];
}

// Convenience wrapper: read + dedupe optimize-log.jsonl in one call. Use this
// instead of `readLog('optimize-log.jsonl', since)` directly for any report,
// job, or export that computes a money/count metric from it.
export function readDedupedOptimizeLog<T extends { ts: string; conversationId?: string | null }>(
  since?: Date,
): T[] {
  return dedupeOptimizeLog(readLog<T>('optimize-log.jsonl', since));
}

// Booking-check log → distinct BOOKINGS (2026-07-03). The raw log is one row
// per 25s extension poll × per fan-out probe: 2026-07-01/02 prod had 7319 rows
// for ~100 bookings (BLR1000226 alone = 246 rows). Any metric computed on raw
// rows counts one booking's verdict up to ~250×. Sibling of dedupeOptimizeLog
// above — every booking-check metric reader must go through this one function.
// Drops probe ghosts (found:false — no order seen) and stale-order rows
// (outsideWindow — >30min guard), keeps the LATEST row per requestId: a
// booking's verdict is its end state, not one vote per poll.
export function dedupeBookingCheckLog<T extends {
  ts: string; requestId?: string | null; found?: boolean; outsideWindow?: boolean;
}>(rows: T[]): T[] {
  const byRequest = new Map<string, T>();
  for (const row of rows) {
    if (row.found === false || row.outsideWindow) continue;
    if (!row.requestId) continue;
    const prev = byRequest.get(row.requestId);
    if (!prev || new Date(row.ts).getTime() >= new Date(prev.ts).getTime()) {
      byRequest.set(row.requestId, row);
    }
  }
  return [...byRequest.values()];
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
