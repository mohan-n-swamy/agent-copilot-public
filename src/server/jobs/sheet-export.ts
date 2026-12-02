// =============================================================
// Nightly Sheet Export Job
//
// Mirrors newly written JSONL rows to Google Sheets for audit and
// non-dev access. JSONL on disk is the authoritative source; the
// sheet is a read-only downstream copy refreshed once a day.
//
// Cursor file (data/sheet-export-cursor.json) remembers the last
// exported timestamp per log file so the job is idempotent and
// resumes cleanly after restarts or failures.
//
// Runs at 03:00 IST daily, scheduled from src/server/jobs/scheduler.ts.
// =============================================================

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { google } from 'googleapis';
import { DATA_DIR, readLog, dedupeOptimizeLog } from '../utils/helpers.js';

const SHEET_ID = process.env.IS_REF_SHEET_ID || '';
const ANALYTICS_TAB = process.env.ANALYTICS_SHEET_TAB || '_analytics';
const RECON_TAB = process.env.RECONCILIATION_SHEET_TAB || '_reconciliation';
const CURSOR_FILE = join(DATA_DIR, 'sheet-export-cursor.json');

interface ExportCursor {
  [logFile: string]: string; // ISO timestamp of the last exported row
}

interface ExportSummary {
  eventsExported: number;
  optimizationsExported: number;
  reconciliationsExported: number;
  errors: string[];
}

interface DailyReportErrorRow {
  conversationId: string;
  freshchatLink: string;
  errorType: string;
  agent: string;
  requestId: string;
  detail: string;
}

function readCursor(): ExportCursor {
  if (!existsSync(CURSOR_FILE)) return {};
  try {
    return JSON.parse(readFileSync(CURSOR_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function writeCursor(cursor: ExportCursor): void {
  try {
    writeFileSync(CURSOR_FILE, JSON.stringify(cursor, null, 2));
  } catch (err) {
    console.error('[sheet-export] Failed to write cursor:', err);
  }
}

function getSheetsClient() {
  const credPath = process.env.GOOGLE_SHEETS_CREDENTIALS;
  const credJson = process.env.GOOGLE_SHEETS_CREDENTIALS_JSON;

  let credentials: any;
  if (credJson) {
    credentials = JSON.parse(Buffer.from(credJson, 'base64').toString());
  } else if (credPath) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    credentials = require(credPath);
  } else {
    return null;
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

async function appendRows(
  sheets: ReturnType<typeof getSheetsClient>,
  tab: string,
  columnRange: string,
  rows: any[][],
): Promise<void> {
  if (!sheets || !SHEET_ID || rows.length === 0) return;
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `'${tab}'!${columnRange}`,
    valueInputOption: 'RAW',
    requestBody: { values: rows },
  });
}

async function ensureTab(sheets: ReturnType<typeof getSheetsClient>, tab: string): Promise<void> {
  if (!sheets || !SHEET_ID) return;
  try {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: tab } } }] },
    });
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (!msg.toLowerCase().includes('already exists')) throw err;
  }
}

export async function exportDailyReportErrorsToSheet(
  errors: DailyReportErrorRow[],
  tab: string,
): Promise<boolean> {
  const sheets = getSheetsClient();
  if (!sheets || !SHEET_ID) {
    console.log('[sheet-export] Sheets credentials/ID missing, skipping daily report errors');
    return false;
  }

  await ensureTab(sheets, tab);
  const header = [['conversationId', 'freshchatLink', 'errorType', 'agent', 'requestId', 'detail']];
  const rows = errors.map(e => [
    e.conversationId,
    e.freshchatLink,
    e.errorType,
    e.agent,
    e.requestId,
    e.detail,
  ]);
  await appendRows(sheets, tab, 'A:F', [...header, ...rows]);
  console.log(`[sheet-export] daily-report-errors tab=${tab} rows=${rows.length}`);
  return true;
}

export async function runNightlySheetExport(): Promise<ExportSummary> {
  const summary: ExportSummary = {
    eventsExported: 0,
    optimizationsExported: 0,
    reconciliationsExported: 0,
    errors: [],
  };

  const sheets = getSheetsClient();
  if (!sheets || !SHEET_ID) {
    console.log('[sheet-export] Sheets credentials/ID missing, skipping');
    return summary;
  }

  const cursor = readCursor();

  // --- Events ---
  try {
    const eventsCursor = cursor['events-log.jsonl']
      ? new Date(cursor['events-log.jsonl'])
      : undefined;
    const events = readLog<{
      ts: string;
      conversationId: string;
      event: string;
      agentEmail?: string | null;
      city?: string;
      [k: string]: any;
    }>('events-log.jsonl', eventsCursor);

    if (events.length > 0) {
      const rows = events.map(e => [
        e.ts,
        e.agentEmail || '',
        e.conversationId,
        e.event,
        e.city || '',
        JSON.stringify({
          clientTs: e.clientTs,
          pipelineMs: e.pipelineMs,
          cartTotal: e.cartTotal,
          itemCount: e.itemCount,
          savedAmount: e.savedAmount,
          messageCount: e.messageCount,
          extractedCount: e.extractedCount,
          hasErrors: e.hasErrors,
          level: e.level,
          query: e.query,
        }),
      ]);

      await appendRows(sheets, ANALYTICS_TAB, 'A:F', rows);
      summary.eventsExported = rows.length;
      cursor['events-log.jsonl'] = events[events.length - 1].ts;
    }
  } catch (err: any) {
    summary.errors.push(`events: ${err.message}`);
  }

  // --- Optimizations (append to same analytics tab with an optimize prefix) ---
  try {
    const optCursor = cursor['optimize-log.jsonl']
      ? new Date(cursor['optimize-log.jsonl'])
      : undefined;
    const rawOptimizations = readLog<{
      ts: string;
      city?: string;
      agentEmail?: string | null;
      conversationId?: string | null;
      inputCount?: number;
      resolvedCount?: number;
      cartTotal?: number;
      savedAmount?: number;
      itemCount?: number;
      hasErrors?: boolean;
      unresolvedTests?: string[];
      unavailableTests?: string[];
    }>('optimize-log.jsonl', optCursor);
    // Dedup by conversationId, keep latest (manufacturing hardening
    // 2026-07-01, Part 2) — the audit sheet was the last undeduped reader;
    // per explicit decision, one consistent number everywhere beats a raw
    // per-keystroke audit trail. dedupeOptimizeLog does NOT preserve
    // chronological order (Map-then-concat), so re-sort by ts before export
    // — the cursor-advance below assumes the LAST array element has the max
    // ts, which only holds on a sorted array.
    const optimizations = dedupeOptimizeLog(rawOptimizations)
      .sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());

    if (optimizations.length > 0) {
      const rows = optimizations.map(o => [
        o.ts,
        o.agentEmail || '',
        o.conversationId || '',
        'optimize',
        o.city || '',
        JSON.stringify({
          inputCount: o.inputCount,
          resolvedCount: o.resolvedCount,
          cartTotal: o.cartTotal,
          savedAmount: o.savedAmount,
          itemCount: o.itemCount,
          hasErrors: o.hasErrors,
          unresolvedCount: o.unresolvedTests?.length || 0,
          unavailableCount: o.unavailableTests?.length || 0,
        }),
      ]);

      await appendRows(sheets, ANALYTICS_TAB, 'A:F', rows);
      summary.optimizationsExported = rows.length;
      cursor['optimize-log.jsonl'] = optimizations[optimizations.length - 1].ts;
    }
  } catch (err: any) {
    summary.errors.push(`optimize: ${err.message}`);
  }

  // --- Reconciliations ---
  try {
    const reconCursor = cursor['reconciliation.jsonl']
      ? new Date(cursor['reconciliation.jsonl'])
      : undefined;
    const reconciliations = readLog<{
      ts: string;
      status: string;
      phone?: string;
      agentEmail?: string | null;
      city?: string;
      matchRate?: number;
      missing?: string[];
      extra?: string[];
      recommendedTests?: string[];
      bookedTests?: string[];
    }>('reconciliation.jsonl', reconCursor);

    if (reconciliations.length > 0) {
      const rows = reconciliations
        .filter(r => r.status === 'matched')
        .map(r => [
          r.ts,
          r.agentEmail || '',
          r.phone || '',
          r.city || '',
          r.matchRate ?? '',
          (r.recommendedTests || []).join('; '),
          (r.bookedTests || []).join('; '),
          (r.missing || []).join('; '),
          (r.extra || []).join('; '),
        ]);

      await appendRows(sheets, RECON_TAB, 'A:I', rows);
      summary.reconciliationsExported = rows.length;
      cursor['reconciliation.jsonl'] = reconciliations[reconciliations.length - 1].ts;
    }
  } catch (err: any) {
    summary.errors.push(`reconciliation: ${err.message}`);
  }

  writeCursor(cursor);
  console.log(`[sheet-export] events=${summary.eventsExported} optimize=${summary.optimizationsExported} recon=${summary.reconciliationsExported} errors=${summary.errors.length}`);
  return summary;
}
