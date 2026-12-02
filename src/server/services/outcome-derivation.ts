/**
 * Outcome Derivation — auto-tag booking outcomes from existing signals.
 *
 * Problem: outcome-log.jsonl is written ONLY by the manual sidepanel tag
 * (POST /api/outcome). Weekly report 2026-07-13: 47 tagged of 1062
 * optimizations (4.4%) — conversion numbers stood on the manual slice.
 *
 * Fix: derive outcomes at report time from three sources, in precedence order.
 * No new log writes — pure read-side derivation.
 *
 *   1. manual        outcome-log.jsonl row (latest per conversation).
 *                    Only source of not_booked + reason — a human knows why
 *                    a customer declined; no auto signal does.
 *   2. booking_check booking-check-log.jsonl row for the conversation
 *                    (deduped via dedupeBookingCheckLog: found, in-window,
 *                    latest per requestId). Row existence = CRM order found
 *                    during the chat — even verdict 'red' (content mismatch)
 *                    means the customer BOOKED. → booked (auto).
 *   3. reconciliation reconciliation.jsonl row with status 'matched' for the
 *                    conversation (nightly job already did the phone→CRM
 *                    order match within its own time window). → booked (auto).
 *   4. none          → untracked. NEVER inferred as not_booked — absence of
 *                    a booking signal is not evidence the customer was lost
 *                    (they may book later, on another phone, or offline).
 */

export interface ManualOutcomeRow {
  ts: string;
  conversationId: string;
  outcome: 'booked' | 'not_booked';
  reason?: string | null;
  city?: string;
}

export interface BookingCheckRow {
  ts: string;
  conversationId?: string | null;
  requestId?: string | null;
  chatCity?: string | null; // writer logs city as chatCity (events.ts), not city
}

export interface ReconciliationRow {
  ts: string;
  status?: string;
  conversationId?: string | null;
  city?: string | null;
}

export type OutcomeSource = 'manual' | 'booking_check' | 'reconciliation';

export interface DerivedOutcome {
  conversationId: string;
  outcome: 'booked' | 'not_booked';
  source: OutcomeSource;
  reason: string | null; // manual rows only
  city: string | null;
}

/**
 * Derive one outcome per conversation. Inputs must already be deduped where
 * a dedupe rule exists (booking-check rows via dedupeBookingCheckLog).
 * Returns a map keyed by conversationId — one row per conversation, so a
 * manually-tagged conversation with an auto signal counts exactly once.
 */
export function deriveOutcomes(
  manualOutcomes: ManualOutcomeRow[],
  bookingChecks: BookingCheckRow[],
  reconciliations: ReconciliationRow[],
): Map<string, DerivedOutcome> {
  const derived = new Map<string, DerivedOutcome>();

  // Tier 3 first, tiers above overwrite — cheapest way to express precedence.
  for (const r of reconciliations) {
    if (r.status !== 'matched' || !r.conversationId) continue;
    derived.set(r.conversationId, {
      conversationId: r.conversationId,
      outcome: 'booked',
      source: 'reconciliation',
      reason: null,
      city: r.city || null,
    });
  }

  for (const b of bookingChecks) {
    if (!b.conversationId) continue;
    derived.set(b.conversationId, {
      conversationId: b.conversationId,
      outcome: 'booked',
      source: 'booking_check',
      reason: null,
      city: b.chatCity || null,
    });
  }

  // Manual wins always — latest manual row per conversation.
  const latestManual = new Map<string, ManualOutcomeRow>();
  for (const m of manualOutcomes) {
    if (!m.conversationId) continue;
    const prev = latestManual.get(m.conversationId);
    if (!prev || new Date(m.ts).getTime() >= new Date(prev.ts).getTime()) {
      latestManual.set(m.conversationId, m);
    }
  }
  for (const m of latestManual.values()) {
    derived.set(m.conversationId, {
      conversationId: m.conversationId,
      outcome: m.outcome,
      source: 'manual',
      reason: m.reason || null,
      city: m.city || null,
    });
  }

  return derived;
}
