// =============================================================
// Google Sheets Abbreviation Loader
//
// Loads test abbreviations from Google Sheet (source of truth)
// Sheet ID: YOUR_GOOGLE_SHEET_ID
// Service Account: sheets-reader@example-project.iam.gserviceaccount.com
//
// CSV_OVERRIDES are applied AFTER loading to fix known wrong API aliases.
// Normalized variants (no spaces, with hyphens) are auto-generated.
//
// LEARNING: Google Sheet abbreviations are MORE RELIABLE than hardcoded
// TEST_ABBREVIATIONS because they come from real doctor prescription patterns.
// =============================================================

import { google } from 'googleapis';
import { readFileSync, existsSync } from 'fs';
import type { AbbreviationMap } from './types.js';
import { CSV_OVERRIDES } from './constants.js';

const SHEET_ID = process.env.ABBREVIATIONS_SHEET_ID || 'YOUR_GOOGLE_SHEET_ID';

/**
 * Load abbreviations from Google Sheet via service account.
 * Returns a map of abbreviation → API test name.
 *
 * The sheet is expected to have columns:
 * - Column A: Abbreviation/alias (what doctors write)
 * - Column B: API test name (what OMS expects)
 */
export async function loadAbbreviationsFromSheet(
  credentialsJson?: string,
): Promise<AbbreviationMap> {
  const abbreviations: AbbreviationMap = {};

  try {
    // Authenticate with service account
    let credentials: any;
    if (credentialsJson) {
      credentials = JSON.parse(credentialsJson);
    } else if (process.env.GOOGLE_SHEETS_CREDENTIALS_JSON) {
      // Base64-encoded JSON (from ops_host bot pattern)
      credentials = JSON.parse(Buffer.from(process.env.GOOGLE_SHEETS_CREDENTIALS_JSON, 'base64').toString());
    } else if (process.env.GOOGLE_SHEETS_CREDENTIALS && existsSync(process.env.GOOGLE_SHEETS_CREDENTIALS)) {
      // File path to credentials JSON
      credentials = JSON.parse(readFileSync(process.env.GOOGLE_SHEETS_CREDENTIALS, 'utf-8'));
    } else {
      throw new Error('No Google Sheets credentials configured');
    }

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    });

    const sheets = google.sheets({ version: 'v4', auth });

    // Read all rows from the first sheet
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: 'A:B',
    });

    const rows = response.data.values;
    if (!rows || rows.length === 0) {
      console.warn('No data found in abbreviations sheet');
      return abbreviations;
    }

    // Skip header row, process each abbreviation
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.length < 2) continue;

      const abbrev = row[0]?.toString().trim();
      const testName = row[1]?.toString().trim();

      if (!abbrev || !testName) continue;

      const abbrevLower = abbrev.toLowerCase();
      abbreviations[abbrevLower] = testName;

      // Auto-generate normalized variants
      const noSpaces = abbrevLower.replace(/\s+/g, '');
      const withHyphen = abbrevLower.replace(/\s+/g, '-');
      if (noSpaces !== abbrevLower) abbreviations[noSpaces] = testName;
      if (withHyphen !== abbrevLower) abbreviations[withHyphen] = testName;
    }

    console.log(`Loaded ${Object.keys(abbreviations).length} abbreviations from Google Sheet`);

    // Apply CSV_OVERRIDES on top (these fix known wrong API aliases)
    for (const [key, value] of Object.entries(CSV_OVERRIDES)) {
      abbreviations[key] = value;
    }
    console.log(`Applied ${Object.keys(CSV_OVERRIDES).length} overrides`);

  } catch (error) {
    console.error('Error loading abbreviations from sheet:', error);
    // Fall through — caller should use TEST_ABBREVIATIONS as fallback
  }

  return abbreviations;
}
