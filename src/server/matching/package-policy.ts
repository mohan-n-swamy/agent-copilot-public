// =============================================================
// Package path selection policy
//
// Product decision (Mohan, 2026-07-08): when the requested individual tests
// cost below Rs 5,000, do not proactively replace them with a bigger package
// for a small premium. A package may still win when it is actually cheaper.
// At/above Rs 5,000, the existing Rs 200 proactive-package tolerance applies.
// A customer-named package keeps that tolerance regardless of cart value.
// =============================================================

export const PROACTIVE_PACKAGE_MIN_INDIVIDUAL_TOTAL = 5000;
export const PACKAGE_PREMIUM_THRESHOLD = 200;

export type CartPathChoice = 'package-path' | 'greedy' | 'direct';

export type CartPathPolicyInput = {
  /** Best explicit package + remaining-items path; null when none qualifies. */
  bestPackageTotal: number | null;
  /** Greedy cart including mandatory direct-add items. */
  greedyTotal: number;
  /** Whether the greedy cart itself contains any package. */
  greedyHasPackage: boolean;
  /** Exact requested-item path; null when no direct path can be built. */
  individualTotal: number | null;
  customerRequestedPackage: boolean;
};

/** Pure policy decision so price-boundary behavior is testable without a server/catalog. */
export function chooseCartPath(input: CartPathPolicyInput): CartPathChoice {
  const individualTotal = input.individualTotal == null
    ? Number.POSITIVE_INFINITY
    : input.individualTotal;
  const greedyNonPackageTotal = input.greedyHasPackage
    ? Number.POSITIVE_INFINITY
    : input.greedyTotal;
  const cheapestNonPackage = Math.min(individualTotal, greedyNonPackageTotal);
  const premiumAllowed = input.customerRequestedPackage ||
    individualTotal >= PROACTIVE_PACKAGE_MIN_INDIVIDUAL_TOTAL;

  if (input.bestPackageTotal != null) {
    const delta = input.bestPackageTotal - cheapestNonPackage;
    if (delta <= 0 || (premiumAllowed && delta <= PACKAGE_PREMIUM_THRESHOLD)) {
      return 'package-path';
    }
  }

  if (input.greedyHasPackage) {
    const delta = input.greedyTotal - cheapestNonPackage;
    if (delta <= 0 || (premiumAllowed && delta <= PACKAGE_PREMIUM_THRESHOLD)) {
      return 'greedy';
    }
    // A direct path normally exists for canonical test inputs. Defensive: if
    // neither direct nor package-path exists, retain the only buildable cart.
    return Number.isFinite(individualTotal) ? 'direct' : 'greedy';
  }

  if (!Number.isFinite(individualTotal) || input.greedyTotal <= individualTotal) {
    return 'greedy';
  }
  return 'direct';
}
