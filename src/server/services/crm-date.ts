/**
 * CRM date parser.
 *
 * Vendored from: freshchat-bot/src/utils/crm-date.ts:101-156
 * (cite: fb commit history shows IST handling since 2026-01-15)
 *
 * CRM returns timestamps in two formats:
 *   1. ISO:                "2026-04-10T17:07:32Z"                 ← parses natively
 *   2. DD-MM-YYYY + 12h:   "10-04-2026 05:30:00 PM"               ← V8 misparses as MM-DD
 *
 * Format (2) is catastrophically wrong with `new Date()`:
 *   new Date("10-04-2026 05:30:00 PM")
 *     → Sun Oct 04 2026 17:30:00 GMT+0530  (WRONG — V8 reads DD-MM as MM-DD)
 *
 * This silently poisons every downstream time comparison: "scheduled today"
 * becomes "scheduled 6 months away", "in 1 hour" becomes "in 177 days", TAT
 * overdue checks never fire, and the LLM sometimes echoes the wrong date back
 * to the customer ("your order from 4 October" for an April 10 booking).
 *
 * This module provides a single `parseCRMDate()` that accepts either format
 * and returns an ISO string (so downstream `new Date()` calls Just Work) or
 * `null` when the input is empty/malformed.
 *
 * Fields that need this parser (all CRM request-detail timestamps except
 * `tests[].report_tat` which is already ISO):
 *   - task_details[].scheduled_on
 *   - task_details[].specialist_assignment_by
 *   - first_report_tat / last_report_tat / next_report_tat (request + per-order)
 *   - created_on (from request-list)
 */

/** IST offset in minutes (+5:30). CRM times are wall-clock IST. */
const IST_OFFSET_MIN = 5 * 60 + 30;

/** Match "DD-MM-YYYY HH:MM:SS AM/PM" with flexible whitespace. */
const CRM_DD_MM_YYYY_12H = /^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i;

/** Match "DD-MM-YYYY HH:MM:SS" (24-hour, no AM/PM). */
const CRM_DD_MM_YYYY_24H = /^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/** Match "DD-MM-YYYY" (date only, no time). */
const CRM_DD_MM_YYYY_DATE = /^(\d{1,2})-(\d{1,2})-(\d{4})$/;

/**
 * Convert IST wall-clock components to an ISO UTC string.
 * Does NOT use local-time `Date` construction (which would apply the host
 * machine's timezone instead of IST).
 */
function istToIsoUtc(
  year: number,
  month: number, // 1-12
  day: number,
  hour24: number,
  minute: number,
  second: number
): string | null {
  // Validate component ranges
  if (
    year < 1900 || year > 2100 ||
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour24 < 0 || hour24 > 23 ||
    minute < 0 || minute > 59 ||
    second < 0 || second > 59
  ) {
    return null;
  }

  // Build UTC time from IST wall-clock by subtracting the IST offset.
  // Date.UTC returns ms-since-epoch if the wall-clock were UTC; we then
  // shift back by IST_OFFSET_MIN to get the real UTC instant.
  const asUtcMs = Date.UTC(year, month - 1, day, hour24, minute, second);
  if (isNaN(asUtcMs)) return null;
  const realUtcMs = asUtcMs - IST_OFFSET_MIN * 60 * 1000;

  const d = new Date(realUtcMs);
  if (isNaN(d.getTime())) return null;

  // Final sanity check: reconstructing the IST day must match the input.
  // Rejects inputs like "31-02-2026" (31 Feb) that Date.UTC silently normalizes.
  const istRecon = new Date(realUtcMs + IST_OFFSET_MIN * 60 * 1000);
  if (
    istRecon.getUTCFullYear() !== year ||
    istRecon.getUTCMonth() !== month - 1 ||
    istRecon.getUTCDate() !== day
  ) {
    return null;
  }

  return d.toISOString();
}

/**
 * Parse a CRM timestamp string into an ISO-8601 UTC string.
 *
 * Accepts:
 *   - ISO strings (passed through after validation)
 *   - "DD-MM-YYYY HH:MM:SS AM/PM"   (IST wall-clock, 12-hour)
 *   - "DD-MM-YYYY HH:MM:SS"          (IST wall-clock, 24-hour)
 *   - "DD-MM-YYYY"                    (IST date, midnight)
 *
 * Returns `null` for empty/whitespace/unparseable input.
 */
export function parseCRMDate(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Try 12-hour DD-MM-YYYY first (most common CRM format)
  const m12 = trimmed.match(CRM_DD_MM_YYYY_12H);
  if (m12) {
    const day = parseInt(m12[1], 10);
    const month = parseInt(m12[2], 10);
    const year = parseInt(m12[3], 10);
    let hour = parseInt(m12[4], 10);
    const minute = parseInt(m12[5], 10);
    const second = m12[6] ? parseInt(m12[6], 10) : 0;
    const meridiem = m12[7].toUpperCase();

    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'PM' && hour !== 12) hour += 12;
    if (meridiem === 'AM' && hour === 12) hour = 0;

    return istToIsoUtc(year, month, day, hour, minute, second);
  }

  // 24-hour DD-MM-YYYY
  const m24 = trimmed.match(CRM_DD_MM_YYYY_24H);
  if (m24) {
    const day = parseInt(m24[1], 10);
    const month = parseInt(m24[2], 10);
    const year = parseInt(m24[3], 10);
    const hour = parseInt(m24[4], 10);
    const minute = parseInt(m24[5], 10);
    const second = m24[6] ? parseInt(m24[6], 10) : 0;
    return istToIsoUtc(year, month, day, hour, minute, second);
  }

  // Date-only DD-MM-YYYY (midnight IST)
  const mDate = trimmed.match(CRM_DD_MM_YYYY_DATE);
  if (mDate) {
    const day = parseInt(mDate[1], 10);
    const month = parseInt(mDate[2], 10);
    const year = parseInt(mDate[3], 10);
    return istToIsoUtc(year, month, day, 0, 0, 0);
  }

  // Fall back to native parser for ISO and other RFC-compliant formats.
  // We only accept these if V8 returns a valid Date AND the input looks
  // ISO-shaped (contains a 'T' or a 'Z' or '+'). Never trust V8 on bare
  // DD-MM-YYYY strings.
  const looksISO = /T|Z|[+-]\d{2}:?\d{2}$/.test(trimmed);
  if (looksISO) {
    const d = new Date(trimmed);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  return null;
}
