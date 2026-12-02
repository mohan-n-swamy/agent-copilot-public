// =============================================================
// Daily Report v2 — Autonomous Verify + Adoption + Error Drill-down
// =============================================================

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { dedupeBookingCheckLog, readDedupedOptimizeLog } from '../utils/helpers.js';
import { exportDailyReportErrorsToSheet } from '../jobs/sheet-export.js';

const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || '';
const SLACK_CHANNEL = process.env.SLACK_CHANNEL || '#copilot-alerts';
const DATA_DIR = join(process.cwd(), 'data');
const PIPELINE_LOG = join(DATA_DIR, 'pipeline-log.jsonl');
const BOOKING_CHECK_LOG = join(DATA_DIR, 'booking-check-log.jsonl');
const EVENTS_LOG = join(DATA_DIR, 'events-log.jsonl');
const FRESHCHAT_BASE = 'https://example.freshchat.com/a/000000000000000/inbox/0/0/conversation';

const FRESH_STATUSES = new Set(['requested', 'confirmed']);
const LATE_LIFECYCLE_STATUSES = new Set([
  'sample_received_in_lab',
  'delivering_sample_to_lab',
  'collection_in_process',
  'completed',
  'reports_ready_payment_not_completed',
  'partial_reports_ready',
]);
const DEMO_UNVERIFIABLE_MARKER = 'perpatient[] not provided';

interface SlackPostResult {
  ok: boolean;
  ts?: string;
}

async function postToSlack(blocks: any[], threadTs?: string): Promise<SlackPostResult> {
  if (!SLACK_BOT_TOKEN) {
    console.warn('[daily-report] SLACK_BOT_TOKEN not set, skipping');
    return { ok: false };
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
        thread_ts: threadTs,
        text: 'Agent Copilot Daily Report',
      }),
    });

    const data: any = await resp.json();
    if (!data.ok) {
      console.error('[daily-report] Slack error:', data.error);
      return { ok: false };
    }
    return { ok: true, ts: data.ts };
  } catch (err) {
    console.error('[daily-report] Slack post failed:', err);
    return { ok: false };
  }
}

export interface PipelineEntry {
  ts: string;
  conversationId?: string | null;
  agentEmail?: string | null;
  testsExtracted?: number;
}

export interface BookingCheckEntry {
  ts: string;
  conversationId?: string | null;
  agentEmail?: string | null;
  requestId?: string | null;
  status?: string | null;
  chatCity?: string | null;
  detectedTests?: string[];
  missingFromBooking?: string[];
  demoMismatches?: string[];
  found?: boolean;
  outsideWindow?: boolean;
  bookedCount?: number;
}

export interface OptimizeEntry {
  ts: string;
  conversationId?: string | null;
  agentEmail?: string | null;
}

export interface EventEntry {
  ts: string;
  conversationId?: string | null;
  agentEmail?: string | null;
  event?: string | null;
}

export interface OrderFunnel {
  loaded: number;
  orders: number;
  detected: number;
  fetched: number;
  readable: number;
  verified: number;
  verifiedRate: number;
}

export interface DemoFunnel {
  checked: number;
  matched: number;
  realMismatch: number;
  demoUnverifiable: number;
  mismatchKinds: Record<string, number>;
}

export interface FailureBucket {
  type: string;
  label: string;
  count: number;
}

export interface AdoptionAgentRow {
  agentEmail: string;
  loaded: number;
  interacted: number;
  passive: number;
}

export interface ErrorDrillDownRow {
  conversationId: string;
  freshchatLink: string;
  errorType: string;
  agent: string;
  requestId: string;
  detail: string;
}

export interface DailyReport {
  date: string;
  autonomousVerify: {
    orderFunnel: OrderFunnel;
    demoFunnel: DemoFunnel;
    failureBuckets: FailureBucket[];
  };
  adoption: {
    loadedChats: number;
    agents: number;
    passiveChats: number;
    rows: AdoptionAgentRow[];
    lowSignal: AdoptionAgentRow[];
  };
  errorDrillDown: {
    rows: ErrorDrillDownRow[];
    topRows: ErrorDrillDownRow[];
    sheetTab: string;
  };
}

function readJsonl<T>(file: string, since?: Date): T[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean);
  return lines
    .map(l => { try { return JSON.parse(l) as T; } catch { return null; } })
    .filter((x): x is T => x !== null)
    .filter(x => !since || new Date((x as any).ts) >= since);
}

function pct(num: number, den: number): number {
  return den > 0 ? Math.round((num / den) * 100) : 0;
}

// Freshchat conversation IDs are numeric. Strip anything else so a malformed or
// hostile log value can't inject into a Slack <url|text> link or the URL path
// (security review 2026-07-08: output/URL injection via untrusted log data).
export function sanitizeConvId(conversationId: unknown): string {
  return String(conversationId ?? '').replace(/[^0-9]/g, '');
}

// Neutralize Slack mrkdwn control chars in free-text pulled from logs (test
// names, agent emails, demo-mismatch strings) before interpolating into a
// message. Slack requires &, <, > escaped; we also drop | which delimits links.
export function escapeSlack(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '/');
}

function freshchatLink(conversationId: string): string {
  const id = sanitizeConvId(conversationId);
  return id ? `${FRESHCHAT_BASE}/${id}` : '';
}

function isRealAgent(email?: string | null): email is string {
  return Boolean(email && !email.toLowerCase().includes('probe'));
}

export function isFreshBooking(row: Pick<BookingCheckEntry, 'status'>): boolean {
  const status = String(row.status || '').toLowerCase();
  return FRESH_STATUSES.has(status);
}

export function isLateLifecycleBooking(row: Pick<BookingCheckEntry, 'status'>): boolean {
  const status = String(row.status || '').toLowerCase();
  return LATE_LIFECYCLE_STATUSES.has(status);
}

export function splitDemoMismatches(mismatches?: unknown[]): { real: string[]; unverifiable: string[] } {
  // Defensive: log rows can carry demoMismatches: [null] / objects from a bad
  // client or old extension version — coerce to string so one malformed row can't
  // crash the whole report (Codex adversarial finding #6, 2026-07-08).
  const values = (mismatches || []).map(m => (typeof m === 'string' ? m : String(m ?? ''))).filter(Boolean);
  return {
    real: values.filter(m => !m.toLowerCase().includes(DEMO_UNVERIFIABLE_MARKER)),
    unverifiable: values.filter(m => m.toLowerCase().includes(DEMO_UNVERIFIABLE_MARKER)),
  };
}

function demoKind(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes('name')) return 'name';
  if (lower.includes('age')) return 'age';
  if (lower.includes('gender')) return 'gender';
  return 'other';
}

function hasDetected(row: BookingCheckEntry): boolean {
  return (row.detectedTests || []).length > 0;
}

function hasFetched(row: BookingCheckEntry): boolean {
  return (row.bookedCount || 0) > 0;
}

function isReadable(row: BookingCheckEntry): boolean {
  return hasFetched(row) && Array.isArray(row.missingFromBooking);
}

function isVerified(row: BookingCheckEntry): boolean {
  // A booking is "verified correct" only if copilot ACTUALLY DETECTED tests to
  // compare against. Without detection there is nothing to verify — a hollow
  // (detectedTests:[]) booking with an empty missingFromBooking is NOT a pass,
  // it's the "detected nothing" failure. (Codex adversarial finding #1, P1.)
  return hasDetected(row) && isReadable(row) && (row.missingFromBooking || []).length === 0;
}

export function computeOrderFunnel(
  pipelineRows: PipelineEntry[],
  freshBookings: BookingCheckEntry[],
): OrderFunnel {
  const loaded = new Set(
    pipelineRows
      .filter(p => (p.testsExtracted || 0) > 0)
      .map(p => p.conversationId)
      .filter((id): id is string => Boolean(id)),
  ).size;
  const orders = freshBookings.length;
  const detected = freshBookings.filter(hasDetected).length;
  const fetched = freshBookings.filter(hasFetched).length;
  const readable = freshBookings.filter(isReadable).length;
  const verified = freshBookings.filter(isVerified).length;
  return { loaded, orders, detected, fetched, readable, verified, verifiedRate: pct(verified, orders) };
}

export function computeDemoFunnel(freshBookings: BookingCheckEntry[]): DemoFunnel {
  const mismatchKinds: Record<string, number> = {};
  let realMismatch = 0;
  let demoUnverifiable = 0;
  let matched = 0;

  // Categories are MUTUALLY EXCLUSIVE — each row counts in exactly one bucket so
  // realMismatch + demoUnverifiable + matched == checked (Codex finding #2, P1).
  // Priority: a real name/age/gender mismatch outranks the multi-patient
  // could-not-check marker outranks a clean match.
  for (const row of freshBookings) {
    const split = splitDemoMismatches(row.demoMismatches);
    if (split.real.length > 0) {
      realMismatch++;
      for (const m of split.real) {
        const kind = demoKind(m);
        mismatchKinds[kind] = (mismatchKinds[kind] || 0) + 1;
      }
    } else if (split.unverifiable.length > 0) {
      demoUnverifiable++;
    } else {
      matched++;
    }
  }

  return {
    checked: freshBookings.length,
    matched,
    realMismatch,
    demoUnverifiable,
    mismatchKinds,
  };
}

export function computeFailureBuckets(freshBookings: BookingCheckEntry[]): FailureBucket[] {
  const counts = new Map<string, { label: string; count: number }>();
  const bump = (type: string, label: string) => {
    const prev = counts.get(type) || { label, count: 0 };
    prev.count++;
    counts.set(type, prev);
  };

  for (const row of freshBookings) {
    const realDemo = splitDemoMismatches(row.demoMismatches).real;
    if (!hasDetected(row)) bump('order_not_detected', 'Order placed, copilot detected nothing');
    if (hasDetected(row) && !hasFetched(row)) bump('crm_fetch_failed', 'Detected order, CRM fetched 0 booked tests');
    if (hasFetched(row) && !isReadable(row)) bump('crm_parse_failed', 'CRM order fetched but tests not readable');
    if ((row.missingFromBooking || []).length > 0 && hasFetched(row)) bump('test_mismatch', 'Booked tests missing from copilot output');
    if (realDemo.length > 0) bump('demo_mismatch', 'Real demographic mismatch');
  }

  return [...counts.entries()]
    .map(([type, value]) => ({ type, label: value.label, count: value.count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export function computeAdoption(
  pipelineRows: PipelineEntry[],
  optimizeRows: OptimizeEntry[],
  eventRows: EventEntry[],
): DailyReport['adoption'] {
  const loadedByAgent = new Map<string, Set<string>>();
  for (const row of pipelineRows) {
    if (!isRealAgent(row.agentEmail) || !row.conversationId) continue;
    const set = loadedByAgent.get(row.agentEmail) || new Set<string>();
    set.add(row.conversationId);
    loadedByAgent.set(row.agentEmail, set);
  }

  const interactedByAgent = new Map<string, Set<string>>();
  const markInteracted = (agentEmail?: string | null, conversationId?: string | null) => {
    if (!isRealAgent(agentEmail) || !conversationId) return;
    const set = interactedByAgent.get(agentEmail) || new Set<string>();
    set.add(conversationId);
    interactedByAgent.set(agentEmail, set);
  };

  for (const row of optimizeRows) markInteracted(row.agentEmail, row.conversationId);
  for (const row of eventRows) {
    const event = String(row.event || '').toLowerCase();
    if (event === 'cart_edit' || event.includes('oms')) markInteracted(row.agentEmail, row.conversationId);
  }

  const rows = [...loadedByAgent.entries()].map(([agentEmail, loadedSet]) => {
    const interactedSet = interactedByAgent.get(agentEmail) || new Set<string>();
    const loaded = loadedSet.size;
    const interacted = [...interactedSet].filter(id => loadedSet.has(id)).length;
    return { agentEmail, loaded, interacted, passive: Math.max(0, loaded - interacted) };
  }).sort((a, b) => b.loaded - a.loaded || a.agentEmail.localeCompare(b.agentEmail));

  const ranked = rows.filter(r => r.loaded >= 3 || r.interacted >= 3);
  const lowSignal = rows.filter(r => r.loaded < 3 && r.interacted < 3);
  return {
    loadedChats: rows.reduce((s, r) => s + r.loaded, 0),
    agents: rows.length,
    passiveChats: rows.reduce((s, r) => s + r.passive, 0),
    rows: ranked,
    lowSignal,
  };
}

export function buildErrorDrillDownRows(freshBookings: BookingCheckEntry[]): ErrorDrillDownRow[] {
  const rows: ErrorDrillDownRow[] = [];
  const add = (row: BookingCheckEntry, errorType: string, detail: string) => {
    const conversationId = row.conversationId || '';
    rows.push({
      conversationId,
      freshchatLink: conversationId ? freshchatLink(conversationId) : '',
      errorType,
      agent: row.agentEmail || '',
      requestId: row.requestId || '',
      detail,
    });
  };

  for (const row of freshBookings) {
    if (!hasDetected(row)) add(row, 'ORDER_NOT_DETECTED', `detectedTests empty; bookedCount=${row.bookedCount || 0}`);
    if (hasDetected(row) && !hasFetched(row)) add(row, 'CRM_FETCH_FAILED', 'detected order but bookedCount=0');
    if (hasFetched(row) && !isReadable(row)) add(row, 'CRM_PARSE_FAILED', 'bookedCount>0 but missingFromBooking absent');
    if (hasFetched(row) && (row.missingFromBooking || []).length > 0) {
      add(row, 'TEST_MISMATCH', `MISS: ${(row.missingFromBooking || []).join(', ')}`);
    }
    const realDemo = splitDemoMismatches(row.demoMismatches).real;
    for (const mismatch of realDemo) add(row, 'DEMO_MISMATCH', mismatch);
  }

  // Dedup identical rows (poll re-emits) but keep DISTINCT bookings. Key includes
  // requestId so two different orders in the same chat aren't collapsed, and
  // falls back to requestId when conversationId is null so unrelated null-conv
  // errors don't merge. (Codex findings #3 + #4, P2.)
  const seen = new Set<string>();
  return rows.filter(r => {
    const key = `${r.conversationId || ''}|${r.requestId || ''}|${r.errorType}|${r.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function generateReport(since?: Date): Promise<DailyReport> {
  const sinceDate = since || new Date(Date.now() - 24 * 60 * 60 * 1000);
  const date = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

  const pipelineRows = readJsonl<PipelineEntry>(PIPELINE_LOG, sinceDate);
  const bookingRows = dedupeBookingCheckLog(readJsonl<BookingCheckEntry>(BOOKING_CHECK_LOG, sinceDate));
  const freshBookings = bookingRows.filter(isFreshBooking);
  const optimizations = readDedupedOptimizeLog<OptimizeEntry>(sinceDate);
  const eventRows = readJsonl<EventEntry>(EVENTS_LOG, sinceDate);
  const errorRows = buildErrorDrillDownRows(freshBookings);

  return {
    date,
    autonomousVerify: {
      orderFunnel: computeOrderFunnel(pipelineRows, freshBookings),
      demoFunnel: computeDemoFunnel(freshBookings),
      failureBuckets: computeFailureBuckets(freshBookings),
    },
    adoption: computeAdoption(pipelineRows, optimizations, eventRows),
    errorDrillDown: {
      rows: errorRows,
      topRows: errorRows.slice(0, 10),
      sheetTab: `errors-${date}`,
    },
  };
}

function buildSlackBlocks(report: DailyReport): any[] {
  const o = report.autonomousVerify.orderFunnel;
  const d = report.autonomousVerify.demoFunnel;
  const kindText = ['name', 'age', 'gender', 'other']
    .filter(k => d.mismatchKinds[k])
    .map(k => `${k} ${d.mismatchKinds[k]}`)
    .join(' · ') || 'none';
  const buckets = report.autonomousVerify.failureBuckets.length > 0
    ? report.autonomousVerify.failureBuckets.map(b => `• ${b.label}: *${b.count}*`).join('\n')
    : '_No fresh-booking failures._';

  // Inline mismatch list — the genuine copilot errors (test + demo mismatches),
  // each with conversationId + clickable chat link, IN the main report so they
  // can be reviewed without opening the thread/Sheet (Mohan 2026-07-08).
  // ORDER_NOT_DETECTED is excluded here (can be 100s — stays in bucket count +
  // Sheet); only actionable mismatches are surfaced inline.
  const reviewRows = report.errorDrillDown.rows.filter(
    r => r.errorType === 'TEST_MISMATCH' || r.errorType === 'DEMO_MISMATCH',
  );
  const INLINE_CAP = 15;
  const mismatchLines = reviewRows.slice(0, INLINE_CAP).map(r => {
    const tag = r.errorType === 'DEMO_MISMATCH' ? '👤' : '🔬';
    const rawWho = r.agent ? (r.agent.includes('@') ? r.agent.slice(0, r.agent.indexOf('@')) : r.agent) : '';
    const who = rawWho ? ` · ${escapeSlack(rawWho)}` : '';
    const cid = sanitizeConvId(r.conversationId);
    // freshchatLink is already sanitized-numeric; label text still escaped.
    const link = r.freshchatLink ? `<${r.freshchatLink}|${cid || 'chat'}>` : (cid || 'no-id');
    return `${tag} ${link}${who} — ${escapeSlack(r.detail)}`;
  });
  const overflow = reviewRows.length > INLINE_CAP
    ? `\n_…+${reviewRows.length - INLINE_CAP} more in the thread + Sheet (${report.errorDrillDown.sheetTab})._`
    : '';
  const mismatchBlock = reviewRows.length > 0
    ? `*Mismatches to review* (click the ID to open the chat)\n${mismatchLines.join('\n')}${overflow}`
    : '*Mismatches to review*\n_None — every fresh booking matched._';

  return [
    { type: 'header', text: { type: 'plain_text', text: `Daily Report v2 — ${report.date}` } },
    { type: 'divider' },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Autonomous Verify*\n*${o.verified} / ${o.orders} fresh orders auto-verified correct = ${o.verifiedRate}%* (target 100%)\n`
          + `Chats copilot loaded in: *${o.loaded}*\n`
          + `Fresh orders placed in-window: *${o.orders}*\n`
          + `  • copilot detected the tests: *${o.detected}*  (${o.orders ? Math.round(100 * o.detected / o.orders) : 0}%)\n`
          + `  • CRM order fetched: *${o.fetched}*  ·  tests readable: *${o.readable}*\n`
          + `  • VERIFIED correct: *${o.verified}*\n`
          + `_Detection (copilot-side) and CRM fetch are independent checks, not a chain — a booking can be fetched yet have no copilot detection (that gap is the top failure bucket)._`,
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Demographic verify*\nBookings demo-checked: *${d.checked}*\n`
          + `✓ matched: *${d.matched}*\n`
          + `⚠ REAL mismatch: *${d.realMismatch}* (${kindText})\n`
          + `⊘ couldn't check: *${d.demoUnverifiable}* (multi-patient, no per-patient data — not counted as mismatch)`,
      },
    },
    { type: 'section', text: { type: 'mrkdwn', text: `*Named failure buckets*\n${buckets}` } },
    { type: 'divider' },
    { type: 'section', text: { type: 'mrkdwn', text: mismatchBlock } },
    {
      type: 'context',
      elements: [{
        type: 'mrkdwn',
        text: '_Fresh only: requested/confirmed. Late-lifecycle checks excluded. Demo plumbing string perPatient[] not provided is counted only as could-not-check._',
      }],
    },
  ];
}

function buildAdoptionBlocks(report: DailyReport): any[] {
  const rows = report.adoption.rows;
  const pad = (value: string, width: number) => value.length >= width ? value.slice(0, width) : value + ' '.repeat(width - value.length);
  const short = (email: string) => email.includes('@') ? email.slice(0, email.indexOf('@')) : email;
  const table = rows.length > 0
    ? [
        `${pad('agent', 24)} ${pad('chats', 5)} ${pad('interacted', 10)} ${pad('passive', 7)}`,
        `${'-'.repeat(24)} ${'-'.repeat(5)} ${'-'.repeat(10)} ${'-'.repeat(7)}`,
        ...rows.map(r => `${pad(short(r.agentEmail), 24)} ${pad(String(r.loaded), 5)} ${pad(String(r.interacted), 10)} ${pad(String(r.passive), 7)}`),
      ].join('\n')
    : 'No real-agent loaded chats today.';
  const lowSignal = report.adoption.lowSignal.length > 0
    ? `Below threshold (n<3): ${report.adoption.lowSignal.map(r => `${short(r.agentEmail)}(${r.loaded}/${r.interacted})`).join(', ')}`
    : 'No below-threshold agents.';

  return [
    { type: 'header', text: { type: 'plain_text', text: `Usage & Adoption — ${report.date}` } },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `Loaded in *${report.adoption.loadedChats}* chats across *${report.adoption.agents}* agents.\n`
          + `*${report.adoption.passiveChats}* chats loaded but never touched.`,
      },
    },
    { type: 'section', text: { type: 'mrkdwn', text: `\`\`\`\n${table}\n\`\`\`` } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: lowSignal }] },
    { type: 'context', elements: [{ type: 'mrkdwn', text: '_interacted = optimize re-run or cart_edit/OMS event. Null and probe agents excluded. oms%/outc% removed._' }] },
  ];
}

function buildErrorThreadBlocks(report: DailyReport): any[] {
  const rows = report.errorDrillDown.topRows;
  const text = rows.length > 0
    ? rows.map(r => `• *${escapeSlack(r.errorType)}* · ${escapeSlack(r.requestId || 'no-request')} · ${escapeSlack(r.agent || 'no-agent')}\n${escapeSlack(r.detail)}\n${r.freshchatLink}`).join('\n')
    : '_No fresh errors to review._';

  return [
    { type: 'header', text: { type: 'plain_text', text: `Errors to Review — ${report.date}` } },
    { type: 'section', text: { type: 'mrkdwn', text } },
    {
      type: 'context',
      elements: [{
        type: 'mrkdwn',
        text: `Top ${rows.length} shown here. Full ${report.errorDrillDown.rows.length} rows written to Google Sheet tab ${report.errorDrillDown.sheetTab}.`,
      }],
    },
  ];
}

export async function sendDailyReport(since?: Date): Promise<{
  report: DailyReport;
  slackSent: boolean;
  agentSlackSent: boolean;
  threadSlackSent: boolean;
  sheetExported: boolean;
}> {
  const report = await generateReport(since);
  const mainPost = await postToSlack(buildSlackBlocks(report));
  const adoptionPost = await postToSlack(buildAdoptionBlocks(report));
  const threadPost = mainPost.ts
    ? await postToSlack(buildErrorThreadBlocks(report), mainPost.ts)
    : { ok: false };

  let sheetExported = false;
  try {
    sheetExported = await exportDailyReportErrorsToSheet(report.errorDrillDown.rows, report.errorDrillDown.sheetTab);
  } catch (err) {
    console.error('[daily-report] error drill-down sheet export failed:', err);
  }

  const reportFile = join(DATA_DIR, `report-${report.date}.json`);
  try {
    writeFileSync(reportFile, JSON.stringify(report, null, 2));
  } catch { /* non-critical */ }

  return {
    report,
    slackSent: mainPost.ok,
    agentSlackSent: adoptionPost.ok,
    threadSlackSent: threadPost.ok,
    sheetExported,
  };
}
