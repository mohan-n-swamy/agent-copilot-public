import { describe, it, expect } from 'vitest';
import { applyHeadcountQuantity } from '../../src/server/matching/quantity';

// Class 6 (2026-07-10 manufacture run) — adversarial-verify found this path
// had ZERO test coverage despite being money-path logic. These cases pin
// the 3 concrete bugs the adversary reproduced.

describe('applyHeadcountQuantity', () => {
  it('scales cartTotal/originalTotal/savedAmount and recomputes grandTotal for unnamed headcount', () => {
    const result = { cartTotal: 1000, originalTotal: 1200, savedAmount: 200, collectionCharge: 100, grandTotal: 1100 };
    const { qty, result: out } = applyHeadcountQuantity([{ quantity: 2 }], result);
    expect(qty).toBe(2);
    expect(out?.cartTotal).toBe(2000);
    expect(out?.originalTotal).toBe(2400);
    expect(out?.savedAmount).toBe(400);
    expect(out?.grandTotal).toBe(2100); // 2000 + 100 flat fee, not 2x'd
  });

  it('recomputes grandTotal even when collectionCharge is missing/falsy (adversary CRITICAL finding)', () => {
    const result = { cartTotal: 1000, collectionCharge: undefined, grandTotal: 1000 };
    const { result: out } = applyHeadcountQuantity([{ quantity: 2 }], result as any);
    // Previously: grandTotal stayed 1000 (unscaled) because the recompute was
    // gated on `typeof collectionCharge === 'number'`. Now unconditional.
    expect(out?.grandTotal).toBe(2000);
  });

  it('does NOT scale a named individual with a stray quantity field (adversary CRITICAL finding)', () => {
    const result = { cartTotal: 500, grandTotal: 650 };
    const { qty, result: out, droppedNamedQuantity } = applyHeadcountQuantity(
      [{ name: 'Raj', quantity: 2 }],
      result,
    );
    expect(qty).toBe(1);
    expect(out?.cartTotal).toBe(500); // unscaled
    expect(droppedNamedQuantity).toEqual({ name: 'Raj', quantity: 2 });
  });

  it('is a no-op for multi-patient bookings (qty only applies to single unnamed patient)', () => {
    const result = { cartTotal: 500 };
    const { qty, result: out } = applyHeadcountQuantity(
      [{ name: 'John', quantity: 1 }, { name: 'Wife', quantity: 2 }],
      result,
    );
    expect(qty).toBe(1);
    expect(out?.cartTotal).toBe(500);
  });

  it('is a no-op when quantity is 1 or absent', () => {
    const result = { cartTotal: 500 };
    expect(applyHeadcountQuantity([{}], result).result?.cartTotal).toBe(500);
    expect(applyHeadcountQuantity([{ quantity: 1 }], result).result?.cartTotal).toBe(500);
  });
});
