// ============================================================
// Headcount-quantity price scaling (Class 6, 2026-07-10 manufacture run)
// ============================================================
// Pure, dependency-free — unit-testable without pulling in the Express
// route module (which requires JWT_SECRET at import time via auth
// middleware). Money-path logic; rigor requires one runnable check.
//
// "cost for 2 persons for essential package" with no 2nd name given
// extracts as ONE perPatient entry with quantity=2. Scale the single-cart
// price fields so the agent quotes N-person cost, not 1. Scoped to price
// fields only — items[]/coverage/params stay a single-person cart (that's
// what OMS booking-form fill reads; multiplying items would double-book
// tests per person, which is wrong — a quantity>1 quote is "same cart,
// N times", not "N carts").
//
// Guard: only applies to the UNNAMED-headcount case (no name on the single
// patient). If the LLM extracted a quantity onto a NAMED individual ("Raj
// wants CBC" mis-tagged quantity:2), that's an extraction error, not a
// headcount — scaling it would silently double a single person's price.
// Adversarial-verify (2026-07-10) confirmed this as a real risk.
export function applyHeadcountQuantity(
  perPatient: Array<{ name?: string; quantity?: number }>,
  optimizeResult: Record<string, any> | null,
): { qty: number; result: Record<string, any> | null; droppedNamedQuantity: { name: string; quantity: number } | null } {
  const singlePatient = perPatient.length === 1 ? perPatient[0] : null;
  const qty = singlePatient && !singlePatient.name ? (singlePatient.quantity ?? 1) : 1;
  let droppedNamedQuantity: { name: string; quantity: number } | null = null;

  if (qty > 1 && optimizeResult) {
    for (const field of ['cartTotal', 'originalTotal', 'savedAmount']) {
      if (typeof optimizeResult[field] === 'number') optimizeResult[field] = optimizeResult[field] * qty;
    }
    // grandTotal recompute is unconditional on cartTotal — previously gated
    // on collectionCharge also being a number, which meant a missing/falsy
    // collectionCharge (0, undefined) silently left grandTotal at its
    // pre-scale value while cartTotal was already scaled (2x-3x mismatch,
    // caught by adversarial-verify 2026-07-10). collectionCharge is a flat
    // per-VISIT fee, added once, unscaled, defaulting to 0.
    if (typeof optimizeResult.cartTotal === 'number') {
      optimizeResult.grandTotal = optimizeResult.cartTotal + (optimizeResult.collectionCharge ?? 0);
    }
    optimizeResult.quantity = qty;
  } else if (singlePatient?.quantity && singlePatient.quantity > 1 && singlePatient.name) {
    droppedNamedQuantity = { name: singlePatient.name, quantity: singlePatient.quantity };
  }

  return { qty, result: optimizeResult, droppedNamedQuantity };
}
