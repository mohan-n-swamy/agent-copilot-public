// =============================================================
// Google Sheets Client — fetches IS Guide Book reference data
// Reuses service account from ops_host freshchat-bot deployment
// Sheet: IS_REF_SHEET_ID (Inside Sales Guide Book — 10 tabs)
// =============================================================

import { google, type sheets_v4 } from 'googleapis';

let sheetsClient: sheets_v4.Sheets | null = null;
const cache = new Map<string, { data: any; timestamp: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
// DESIGN NOTE (#23): Sheets layer refreshes every 5min (sourced from agents).
// Divergence from catalog-cache (60min) and CUSTOM_ALIASES (permanent code-level)
// is intentional — each layer owns its refresh cadence. (#23)

function getSheets(): sheets_v4.Sheets {
  if (sheetsClient) return sheetsClient;

  const credPath = process.env.GOOGLE_SHEETS_CREDENTIALS;
  const credJson = process.env.GOOGLE_SHEETS_CREDENTIALS_JSON;

  let credentials: any;
  if (credJson) {
    credentials = JSON.parse(Buffer.from(credJson, 'base64').toString());
  } else if (credPath) {
    credentials = require(credPath);
  } else {
    throw new Error('GOOGLE_SHEETS_CREDENTIALS or GOOGLE_SHEETS_CREDENTIALS_JSON required');
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });

  sheetsClient = google.sheets({ version: 'v4', auth });
  return sheetsClient;
}

/**
 * Read rows from a Google Sheet tab with caching.
 */
export async function readSheet(sheetId: string, range: string): Promise<any[][]> {
  const cacheKey = `${sheetId}:${range}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }

  const sheets = getSheets();
  // 10s cap: a hung Google Sheets API call otherwise blocks abbreviation/guide
  // loads indefinitely, and the first agent request behind it waits with it.
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range,
  }, { timeout: 10_000 });

  const rows = response.data.values || [];
  cache.set(cacheKey, { data: rows, timestamp: Date.now() });
  return rows;
}

/**
 * List all tab names in a spreadsheet.
 */
export async function listTabs(sheetId: string): Promise<string[]> {
  const sheets = getSheets();
  const response = await sheets.spreadsheets.get({
    spreadsheetId: sheetId,
    fields: 'sheets.properties.title',
  }, { timeout: 10_000 });

  return (response.data.sheets || []).map(s => s.properties?.title || '');
}

/**
 * Read a tab as objects (first row = headers).
 */
export async function readTabAsObjects(sheetId: string, tabName: string): Promise<Record<string, string>[]> {
  const rows = await readSheet(sheetId, `'${tabName}'`);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h: string) => h?.toString().trim() || '');
  return rows.slice(1).map(row => {
    const obj: Record<string, string> = {};
    headers.forEach((header: string, i: number) => {
      obj[header] = row[i]?.toString().trim() || '';
    });
    return obj;
  });
}

export function clearCache(): void {
  cache.clear();
}
