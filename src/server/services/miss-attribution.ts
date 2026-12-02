// =============================================================
// Miss attribution — cart-edit-attribution spec (2026-07-04)
//
// Splits reconciliation misses (booked test copilot didn't recommend)
// and extras (recommended but not booked) into attribution buckets so
// the daily report's copilot-error headline counts only what the
// copilot actually owns. Pure function — all I/O stays in callers.
// =============================================================

import { panelAwareCovers } from '../matching/scoring.js';

export interface CartEditEvent {
  conversationId?: string | null;
  action: 'add' | 'remove';
  test: string;
}

export interface MissAttribution {
  // A miss the agent ADDED via notepad AND that copilot HAD already surfaced
  // (in detectedTests) — the agent re-added a test copilot got right, so this
  // is a genuine human action, not a copilot defect. Requires the copilot
  // to have surfaced it: a notepad-add for a test copilot NEVER surfaced is
  // an extraction MISS the agent patched — that stays a defect (below).
  humanEdit: string[];
  supersetUpsell: string[];   // booked test whose catalog params ⊇ a recommended test's params (CBP⊇CBC class) — upsell, approved by Mohan 2026-07-04
  defectCandidates: string[]; // unattributed miss OR a notepad-add copilot never surfaced (extraction miss) — the copilot-error headline counts THESE
  agentDeclined: string[];    // recommended-not-booked test the agent manually REMOVED — deliberate decline
  unknownExtras: string[];    // recommended-not-booked with no removal signal — not yet attributable
}

const norm = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const clean = (s: string) => String(s || '').replace(/^[-•\s]+/, '').trim();

/**
 * Dedupe cart-edit events by (action, normalized test) — MV3 service-worker
 * eviction re-fires the whole notepad as adds on restart, so raw event rows
 * over-count. One signal per (action, test) is all attribution needs.
 */
export function dedupeCartEdits(events: CartEditEvent[]): CartEditEvent[] {
  const seen = new Set<string>();
  const out: CartEditEvent[] = [];
  for (const e of events) {
    if (!e || (e.action !== 'add' && e.action !== 'remove') || !e.test) continue;
    const k = `${e.action}:${norm(e.test)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

/**
 * Attribute one reconciled booking's misses/extras.
 *
 * @param missing  booked-not-recommended test names (recon `missing`)
 * @param extra    recommended-not-booked test names (recon `extra`)
 * @param cartEdits cart_edit events for THIS conversation (any order; deduped here)
 * @param expansionMap catalog expansion (normalized name → constituent params);
 *        pass an empty Map when unavailable — superset detection then disables
 *        (fail-safe: a miss stays a defect candidate, never silently excused)
 */
export function attributeMisses(
  missing: string[],
  extra: string[],
  cartEdits: CartEditEvent[],
  expansionMap: Map<string, string[]>,
  // What copilot actually SURFACED for this booking (the /booking-check
  // detectedTests union). Distinguishes a genuine human addition (agent
  // re-added a test copilot already had) from an extraction MISS the agent
  // patched (copilot never surfaced it → still a defect). Default empty =
  // fail-safe: with no proof copilot surfaced it, a notepad-add cannot
  // exonerate the miss (adversarial-verify 2026-07-04, critical finding).
  copilotSurfaced: string[] = [],
): MissAttribution {
  const edits = dedupeCartEdits(cartEdits);
  const adds = edits.filter(e => e.action === 'add').map(e => clean(e.test));
  const removes = edits.filter(e => e.action === 'remove').map(e => clean(e.test));
  const surfaced = copilotSurfaced.map(clean);

  const out: MissAttribution = {
    humanEdit: [], supersetUpsell: [], defectCandidates: [], agentDeclined: [], unknownExtras: [],
  };

  for (const raw of missing) {
    const m = clean(raw);
    if (!m) continue;
    // Human edit ONLY when BOTH: (1) the agent typed it into the notepad AND
    // (2) copilot HAD surfaced it (it's in detectedTests). A notepad-add for
    // a test copilot never surfaced is an extraction miss the agent patched —
    // that must NOT be excused; it falls through to defectCandidates below.
    // Matching via panelAwareCovers throughout (never string equality).
    const agentAdded = adds.length > 0 && panelAwareCovers(m, adds, expansionMap);
    const copilotHadIt = surfaced.length > 0 && panelAwareCovers(m, surfaced, expansionMap);
    if (agentAdded && copilotHadIt) {
      out.humanEdit.push(m);
      continue;
    }
    // Superset upsell: the BOOKED test's params cover some recommended test
    // entirely (booked CBP when CBC recommended). Direction guard is
    // structural: we only ever expand the BOOKED (missed) side here — a
    // booked SUBSET of a recommended panel can't pass because its params
    // can't cover the recommended test's name.
    const params = expansionMap.get(norm(m));
    if (params && params.length >= 2 &&
        extra.some(rec => panelAwareCovers(clean(rec), params, expansionMap))) {
      out.supersetUpsell.push(m);
      continue;
    }
    out.defectCandidates.push(m);
  }

  for (const raw of extra) {
    const e = clean(raw);
    if (!e) continue;
    if (removes.length > 0 && panelAwareCovers(e, removes, expansionMap)) {
      out.agentDeclined.push(e);
    } else {
      out.unknownExtras.push(e);
    }
  }

  return out;
}
