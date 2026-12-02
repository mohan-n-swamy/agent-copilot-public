// =============================================================
// Reconciliation — tracks optimizer accuracy vs actual bookings
//
// Compares what the optimizer recommended vs what was actually
// booked in OMS, to measure matching accuracy over time.
// =============================================================

import { google } from 'googleapis';
import { panelAwareCovers } from '../matching/scoring.js';

const SHEET_ID = process.env.IS_REF_SHEET_ID || '';
const RECON_TAB = process.env.RECONCILIATION_SHEET_TAB || '_reconciliation';

const cleanReconName = (s: string) => String(s || '').replace(/^[-•\s]+/, '').trim();

export interface ReconciliationEntry {
  timestamp: string;
  phone: string;
  city: string;
  optimizerTests: string[];
  bookedTests: string[];
  matchRate: number; // 0-100%
  missingFromOptimizer: string[];
  extraInOptimizer: string[];
}

/**
 * Compare optimizer recommendation vs actual booking.
 */
export function reconcile(
  optimizerTests: string[],
  bookedTests: string[],
  // Catalog expansion map (normalized name → constituents). When supplied
  // (nightly job passes the per-city map), coverage is panel-aware +
  // specimen/variant-guarded — the SAME predicate the live booking-check uses
  // — instead of raw lowercase string equality. Optional so unit tests and any
  // callers without a catalog still get the (weaker) direct-name behavior.
  expansionMap?: Map<string, string[]>,
): { matchRate: number; missing: string[]; extra: string[] } {
  const map = expansionMap || new Map<string, string[]>();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  // Dedupe by normalized name — matchRate must count DISTINCT tests, not raw
  // rows. The pre-2026-07-03 code used bookSet.size (a Set); preserving that
  // baseline keeps historical matchRate numbers comparable (adversarial-verify
  // finding: Set.size → array.length silently inflated the denominator when a
  // CRM order listed the same test twice).
  const dedupe = (list: string[]) => {
    const seen = new Set<string>(); const out: string[] = [];
    for (const raw of list) { const c = cleanReconName(raw); const k = norm(c); if (k && !seen.has(k)) { seen.add(k); out.push(c); } }
    return out;
  };
  const opt = dedupe(optimizerTests);
  const booked = dedupe(bookedTests);

  // Pre-expand the COVERING side (2026-07-04): panelAwareCovers hops panels
  // only on the REQUIRED side, so a booked atom vs a recommended PACKAGE
  // ("Insulin - Fasting" booked, "Full Body" recommended) — and a booked
  // subset vs a recommended superset (CBC booked, CBP recommended) — would
  // false-miss unless the covering list also carries its constituents. Same
  // move events.ts makes when it expands booked packages into bookedTests.
  const expandCovering = (list: string[]) => {
    const out = [...list];
    for (const t of list) {
      const c = map.get(norm(t));
      if (c) out.push(...c);
    }
    return out;
  };
  const optCovering = expandCovering(opt);
  const bookedCovering = expandCovering(booked);

  // A booked test is "missing" only if the recommendation covers neither it
  // directly nor via panel expansion (booked panel satisfied by recommended
  // atoms, or recommended package satisfying a booked atom). Raw string
  // equality flagged "TSH" vs "TSH (Abbot)" and "Total T3" vs "T3 - Total" as
  // misses — the recurring recon top-misses (reconciliation dig 2026-07-03).
  const missing = booked.filter(bt => !panelAwareCovers(bt, optCovering, map));
  // extra = recommended but not booked (upsell / agent-declined). Direction:
  // "is this recommended test covered by what the customer booked?" — a booked
  // package covering the recommended atom correctly suppresses it from extra.
  const extra = opt.filter(ot => !panelAwareCovers(ot, bookedCovering, map));

  const totalRelevant = booked.length; // distinct booked tests (deduped above)
  const matched = totalRelevant - missing.length;
  const matchRate = totalRelevant > 0 ? Math.round((matched / totalRelevant) * 100) : 100;

  return { matchRate, missing, extra };
}

/**
 * Log a reconciliation entry to Google Sheets.
 */
export async function logReconciliation(entry: ReconciliationEntry): Promise<void> {
  try {
    const credPath = process.env.GOOGLE_SHEETS_CREDENTIALS;
    const credJson = process.env.GOOGLE_SHEETS_CREDENTIALS_JSON;

    let credentials: any;
    if (credJson) {
      credentials = JSON.parse(Buffer.from(credJson, 'base64').toString());
    } else if (credPath) {
      credentials = require(credPath);
    } else {
      console.log(`[recon] ${entry.matchRate}% match | missing: ${entry.missingFromOptimizer.join(', ')} | extra: ${entry.extraInOptimizer.join(', ')}`);
      return;
    }

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    const sheets = google.sheets({ version: 'v4', auth });

    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `'${RECON_TAB}'!A:H`,
      valueInputOption: 'RAW',
      requestBody: {
        values: [[
          entry.timestamp,
          entry.phone,
          entry.city,
          entry.optimizerTests.join('; '),
          entry.bookedTests.join('; '),
          entry.matchRate,
          entry.missingFromOptimizer.join('; '),
          entry.extraInOptimizer.join('; '),
        ]],
      },
    });
  } catch (err) {
    console.error('Failed to log reconciliation:', err);
  }
}
