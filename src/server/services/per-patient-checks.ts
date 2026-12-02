// ============================================================
// Per-patient booking verdicts (multi-patient: one OMS order, 2+ people)
// ============================================================
// A CRM order can carry multiple patients ("Alex Rivera, Sam Rivera")
// while the OMS form scrape sends only one name. The single-match verdict then
// collapsed a 2-patient booking to "both verified or both not" (user report
// 2026-06-17). This emits a verdict PER booked patient: match each booked name
// to its chat patient by EXACT normalized equality (I0 — no fuzzy/substring for
// medical records) and diff that patient's confirmed_tests vs that order's tests.
//
// Standalone (no route/auth deps) so it is unit-testable in isolation.
// (matching/ is equally dependency-free, so the bookedCovers import keeps that.)

import { bookedCovers } from '../matching/scoring.js';

export interface PerPatientCheck {
  name: string;
  ok: boolean;
  missing: string[];
  nameMatched: boolean;
  /** the chat patient's gender (shown on the line; CRM has no per-patient gender to diff against). */
  gender?: string;
  /** false when the matched chat patient had NO extracted tests (can't verify). */
  extracted?: boolean;
  /** true when 2+ chat patients share this normalized name (ambiguous → can't safely verify). */
  ambiguousName?: boolean;
  /** demographic mismatches (age/gender/name) attributed to THIS patient, not floating order-level. */
  demoMismatches?: string[];
  reason?: string;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function computePerPatientChecks(
  ordersByPatientName: Map<string, string[]>,
  perPatient: Array<{ name?: string; confirmed_tests?: string[]; tests?: string[]; gender?: string }>,
  /**
   * Demographic mismatches already computed for the OMS-form patient, keyed by
   * that patient's name. On a multi-patient booking the OMS form carries only ONE
   * patient's age/gender, so demo checks only exist for that patient — attach them
   * to that patient's verdict instead of floating them order-level with no name.
   */
  demoMismatchesByName?: Map<string, string[]>,
  /**
   * Coverage predicate: does ANY booked name cover the required test? Default
   * is bookedCovers name↔name. The events route injects panelAwareCovers so a
   * detected panel (LFT/KFT/TFT/CBC) is satisfied by a booked package's atomic
   * params (2026-07-03) — kept injectable so this service stays catalog-free.
   */
  coversFn?: (required: string, booked: string[]) => boolean,
): PerPatientCheck[] {
  const covers = coversFn || ((required: string, booked: string[]) =>
    booked.some(b => bookedCovers(required, String(b))));
  return Array.from(ordersByPatientName.entries()).map(([orderName, orderTests]) => {
    const demoForThis = demoMismatchesByName?.get(norm(String(orderName || '')));
    const orderNorm = norm(String(orderName || ''));
    // Collect ALL chat patients whose normalized name equals the booked name.
    // workflow-caught (2026-06-17): a bare .find() returns the FIRST match, so two
    // chat patients that normalize the same ("Ravi Kumar" / "Ravikumar") would
    // diff the 2nd booked patient against the 1st's tests → wrong cross-patient
    // verdict. Medical safety: if 2+ chat patients collide on the booked name we
    // CANNOT safely pick one — flag ambiguous for human review, never guess.
    const matches = perPatient.filter(p => {
      const pNorm = norm(String(p.name || ''));
      return !!pNorm && !!orderNorm && pNorm === orderNorm;
    });
    if (matches.length === 0) {
      return {
        name: orderName, ok: false, missing: [], nameMatched: false,
        reason: 'booked name does not match any chat patient — verify name',
      };
    }
    if (matches.length > 1) {
      return {
        name: orderName, ok: false, missing: [], nameMatched: true, ambiguousName: true,
        reason: 'multiple chat patients share this name — verify which one this booking is for',
      };
    }
    const chatPt = matches[0];
    const chatTests: string[] = (chatPt.confirmed_tests && chatPt.confirmed_tests.length > 0)
      ? chatPt.confirmed_tests
      : (chatPt.tests || []);
    // workflow-caught (2026-06-17): if the matched patient had NO extracted tests,
    // chatTests=[] → missing=[] → ok:true would show a FALSE green ("matches") for
    // a patient nothing was extracted for. Surface "no tests extracted" instead.
    if (chatTests.length === 0) {
      return {
        name: orderName, ok: false, missing: [], nameMatched: true, extracted: false,
        reason: 'no tests extracted for this patient — cannot verify booking',
      };
    }
    const missing = chatTests.filter(t => {
      const n = norm(String(t));
      if (!n) return false;
      // covers: specimen-guarded coverage (naive substring false-OK'd
      // cross-specimen hits — same fix as the flat booking-check diffs);
      // panel-aware when the route injects it (see coversFn doc above).
      return !covers(String(t), (orderTests || []).map(String));
    });
    const hasDemo = !!(demoForThis && demoForThis.length);
    const gender = chatPt.gender ? String(chatPt.gender) : undefined;
    return {
      name: orderName,
      ok: missing.length === 0 && !hasDemo,  // demographic mismatch also fails this patient
      missing,
      nameMatched: true,        // matched by EXACT name → name is confirmed for this patient
      extracted: true,
      ...(gender ? { gender } : {}),
      ...(hasDemo ? { demoMismatches: demoForThis } : {}),
    };
  });
}
