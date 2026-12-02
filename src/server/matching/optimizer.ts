// =============================================================
// Set Cover Optimizer — extracted from Package Optimizer v6
//
// Algorithm:
// PACKAGE = Set of Tests, TEST = Set of Parameters, PARAM = Atomic unit
// COVERED = REQUIRED ∩ CANDIDATE (intersection)
// EXTRA = CANDIDATE - REQUIRED (difference)
// UNCOVERED = REQUIRED - CANDIDATE (what still needs to be ordered)
// Bonus% = |EXTRA| / |CANDIDATE| × 100
//
// BUSINESS RULES:
// - 20% Bonus Rule: reject candidates >20% bonus (too many unwanted extras)
// - 1500 Rule: cart <₹1500 + has packages + user didn't request → re-run tests-only
// - Recursive Coverage: Expand → Filter → Greedy select → Recurse on remaining
// - Status Flags: isPatientAvailable AND isActive must both be true
//
// LEARNINGS:
// - Track ALL candidates (including high-bonus) for fallback messaging
// - Sort: lowest bonus% first, then most coverage, then lowest price
// - semanticallyMatch is DUPLICATED (used in both optimizer and traceback)
//   — now imported from scoring.ts
//
// PERFORMANCE (2026-06-12 behavior-preserving refactor):
// - Coverage is precomputed ONCE per optimize call into an index:
//     reqArr[i]                  = normalized required param at index i
//     itemMatchedReqIdx[item][c] = Set of reqArr indices candParam c matches
//   The greedy loop + recursion then operate on a shrinking remainingIdx
//   (Set<number>) — covered / extra / uncovered are derived by index
//   intersection instead of re-running the semanticallyMatch double loops at
//   every recursion level for every candidate. semanticallyMatch is invoked
//   only during the one-time precompute (|candParams| × |reqArr| per item),
//   not |recursionDepth| × |candidates| × … as before.
// - Output is byte-identical to the previous implementation: same selected
//   items, same order, same covered/uncovered/extra string arrays, same
//   rounded bonus, same highBonusOptions, same recursion shape. The index is
//   just a faster way to compute the SAME sets — see optimizer.test.ts and
//   the /tmp/opt-*.json before/after diff used to verify the refactor.
// =============================================================

import type {
  Test,
  Package,
  OptimizerResult,
  OptimizerResultItem,
  HighBonusOption,
  OptimizerCandidate,
} from './types.js';
import { normalizeParam } from './normalize.js';
import { semanticallyMatch } from './scoring.js';
import { detectInputMethodology } from './reference-resolver.js';

/**
 * Check whether a test/package should be excluded because its name contains
 * a methodology token that does not appear in the required-methods set.
 *
 * Policy:
 *   - If requiredMethods is empty → allow everything (old behavior)
 *   - If a candidate name has NO methodology → allow (permissive: packages
 *     like "Dengue Screening" that cover multiple conditions without naming
 *     a specific method should still be considered)
 *   - If a candidate name HAS a methodology AND it's not in requiredMethods
 *     → reject (e.g., user asked for ELISA, reject "Dengue Profile (Rapid)")
 */
function isMethodologyBlocked(
  candidateName: string,
  requiredMethods: Set<string>,
): boolean {
  if (requiredMethods.size === 0) return false;
  const candMethod = detectInputMethodology(candidateName);
  if (!candMethod) return false; // no methodology in name → allow
  return !requiredMethods.has(candMethod);
}

// ----------------------------------------------------------------------------
// Precomputed coverage index (built ONCE per top-level findOptimalCombination
// call). All coverage math during greedy + recursion is index arithmetic over
// this structure — semanticallyMatch is NOT re-run per recursion level.
// ----------------------------------------------------------------------------
interface IndexedItem {
  item: Test | Package;
  type: 'test' | 'package';
  price: number;
  /** Normalized candidate params, in original order (the order `extra` walks). */
  candParams: string[];
  /** candParams.length, cached for the bonus denominator. */
  candCount: number;
  /**
   * For each candParam (same index as candParams), the set of reqArr indices
   * it semanticallyMatch-es. Empty set ⇒ this candParam is always "extra".
   */
  matchedReqIdxPerCand: Set<number>[];
}

interface CoverageIndex {
  /** Normalized required params, dedup, in iteration order (== old [...requiredSet]). */
  reqArr: string[];
  /** Indexed catalog items that cover ≥1 required param (others are dropped early). */
  items: IndexedItem[];
  /**
   * The FULL test list (orderable or not — exactly what the old code passed as
   * `availableTests`), used by the testNameMatches special case. The index
   * `items` drop tests that cover no params, but a test whose NAME matches a
   * required param must still be findable here — so we keep the unfiltered list.
   * Filtered (id-excluded) on recursion, mirroring the old
   * `availableTests.filter(t => t.id !== best.id)`.
   */
  allTests: Test[];
}

function buildCoverageIndex(
  reqArr: string[],
  availableTests: Test[],
  availablePackages: Package[],
  requiredMethods: Set<string>,
): CoverageIndex {
  const items: IndexedItem[] = [];

  const indexOne = (
    rawItem: Test | Package,
    type: 'test' | 'package',
    rawParams: string[] | undefined,
  ): void => {
    if (!rawItem.isPatientAvailable || !rawItem.isActive) return;
    if (isMethodologyBlocked(rawItem.name, requiredMethods)) return;
    const candParams = (rawParams || []).map(normalizeParam);
    if (candParams.length === 0) return;

    const matchedReqIdxPerCand: Set<number>[] = new Array(candParams.length);
    let coversAny = false;
    for (let c = 0; c < candParams.length; c++) {
      const cp = candParams[c];
      const matched = new Set<number>();
      for (let i = 0; i < reqArr.length; i++) {
        if (semanticallyMatch(reqArr[i], cp)) matched.add(i);
      }
      matchedReqIdxPerCand[c] = matched;
      if (matched.size > 0) coversAny = true;
    }
    if (!coversAny) return; // mirrors old "if (covered.length === 0) return"

    items.push({
      item: rawItem,
      type,
      price: rawItem.price || 0,
      candParams,
      candCount: candParams.length,
      matchedReqIdxPerCand,
    });
  };

  // Order matters for sort-tie stability: tests first, then packages — matches
  // the old build order (availableTests.forEach then availablePackages.forEach).
  for (const t of availableTests) indexOne(t, 'test', t.params);
  for (const p of availablePackages) indexOne(p, 'package', (p as Package).allParams);

  return { reqArr, items, allTests: availableTests };
}

/**
 * Derive a full OptimizerCandidate (covered/extra/uncovered/bonus) for an
 * indexed item against the CURRENT remaining required-index set.
 *
 * Byte-for-byte equivalent to the old per-level recomputation:
 *   covered   = reqArr indices in `remaining` that some candParam matches,
 *               iterated in reqArr order  (== old [...requiredSet].filter(...))
 *   extra     = candParams whose matched-req-indices are all OUTSIDE `remaining`,
 *               iterated in candParam order
 *   uncovered = reqArr indices in `remaining` that NO candParam matches,
 *               iterated in reqArr order
 *   bonus     = extra.length / candCount * 100
 */
function deriveCandidate(
  idx: IndexedItem,
  remaining: Set<number>,
  reqArr: string[],
): OptimizerCandidate {
  // Which req indices does this item cover within `remaining`?
  const coveredIdx = new Set<number>();
  for (const cand of idx.matchedReqIdxPerCand) {
    for (const ri of cand) {
      if (remaining.has(ri)) coveredIdx.add(ri);
    }
  }

  const covered: string[] = [];
  const uncovered: string[] = [];
  // Walk reqArr in order, only the still-remaining indices (== filtering the
  // current requiredSet, whose iteration order is reqArr order — see header).
  for (let i = 0; i < reqArr.length; i++) {
    if (!remaining.has(i)) continue;
    if (coveredIdx.has(i)) covered.push(reqArr[i]);
    else uncovered.push(reqArr[i]);
  }

  // extra: candParams matching no remaining req index (walk candParam order).
  const extra: string[] = [];
  for (let c = 0; c < idx.candParams.length; c++) {
    const matched = idx.matchedReqIdxPerCand[c];
    let hitsRemaining = false;
    for (const ri of matched) {
      if (remaining.has(ri)) { hitsRemaining = true; break; }
    }
    if (!hitsRemaining) extra.push(idx.candParams[c]);
  }

  const bonusPercent = idx.candCount > 0 ? (extra.length / idx.candCount) * 100 : 0;

  return {
    item: idx.item,
    type: idx.type,
    covered,
    uncovered,
    extra,
    bonusPercent: Math.round(bonusPercent),
    price: idx.price,
    // carried for the float-precision gate (old code compared the unrounded
    // bonusPercent against 20 BEFORE rounding for display)
    _bonusRaw: bonusPercent,
    _coveredIdx: coveredIdx,
  } as OptimizerCandidate & { _bonusRaw: number; _coveredIdx: Set<number> };
}

/**
 * Find the optimal combination of tests and packages to cover all required parameters.
 * Uses greedy set-cover with 20% bonus threshold and recursive fallback.
 *
 * @param requiredMethods optional set of methodology tokens the customer
 *        explicitly asked for (from resolveTerms). Candidates whose name
 *        has a conflicting methodology are rejected. Propagated into recursion.
 * @param requestedPackageIds optional set of package IDs the customer explicitly
 *        named ("I want the Full Body Checkup"). Those packages bypass the 20%
 *        bonus rejection AND get a sort preference: synthetic bonus=0 plus a
 *        20% effective-price discount. Net effect: a customer-named package
 *        wins ties and near-ties (within ~20% of the cheapest alternative)
 *        instead of being silently dropped because of bonus tests.
 *        Propagated into recursion so the bias holds for the remaining-cover
 *        passes too.
 */
export function findOptimalCombination(
  requiredParams: string[],
  availableTests: Test[],
  availablePackages: Package[],
  requiredMethods: Set<string> = new Set(),
  requestedPackageIds: Set<number | string> = new Set(),
): OptimizerResult {
  if (!requiredParams || requiredParams.length === 0) {
    return { items: [], uncoveredParams: [], highBonusOptions: [] };
  }

  // reqArr == old `[...requiredSet]`: normalized, dedup, insertion order.
  const reqArr = [...new Set(requiredParams.map(normalizeParam))];

  const index = buildCoverageIndex(reqArr, availableTests, availablePackages, requiredMethods);

  // Drive greedy + recursion off shrinking index sets (no per-level rebuild).
  return solveFromIndex(
    index,
    new Set(reqArr.map((_, i) => i)),
    requiredMethods,
    requestedPackageIds,
  );
}

/**
 * The greedy + recursive core, operating purely on the precomputed index and a
 * shrinking remainingIdx. Each level:
 *   1. derive candidates against `remaining`
 *   2. inject testNameMatches (name-of-test == a required param)
 *   3. apply the 20% bonus gate (with requested-package bypass)
 *   4. sort, pick best, recurse on best.uncovered
 * Behavior matches the old recursion exactly (verified by before/after diff).
 */
function solveFromIndex(
  index: CoverageIndex,
  remaining: Set<number>,
  requiredMethods: Set<string>,
  requestedPackageIds: Set<number | string>,
): OptimizerResult {
  const { reqArr } = index;
  if (remaining.size === 0) {
    return { items: [], uncoveredParams: [], highBonusOptions: [] };
  }

  type IdxCandidate = OptimizerCandidate & { _bonusRaw: number; _coveredIdx: Set<number> };

  const candidates: IdxCandidate[] = [];
  const allPossibleCandidates: IdxCandidate[] = [];

  // SPECIAL CASE: required param matches a test NAME exactly.
  // Only orderable+active tests (Status Flags). Dedup by id. Each name-matched
  // test credits ONLY its matched param (covered=[that param]), bonus forced 0.
  //
  // NOTE (behavior-preserving): this mirrors the old testNameMatches block. The
  // name match is required-param-vs-test-name (semanticallyMatch), independent
  // of the coverage index (which is candParam-based). We compute it directly
  // over the still-remaining req params — same as the old per-level recompute.
  const testNameMatches: IdxCandidate[] = [];
  const seenNameMatchIds = new Set<number | string>();
  // remaining req params in reqArr order (== old [...requiredSet])
  const remainingReqParams: string[] = [];
  for (let i = 0; i < reqArr.length; i++) if (remaining.has(i)) remainingReqParams.push(reqArr[i]);

  for (const normReqParam of remainingReqParams) {
    // All orderable tests whose NAME matches the required param. semanticallyMatch
    // is intentionally permissive (substring/fuzzy), so for "Calcium" it matches
    // BOTH "Calcium" (serum) AND "Calcium, 24 hrs Urine" (different specimen!).
    // A bare .find() returned the FIRST — the urine variant could win and the cart
    // showed the wrong specimen (bug 2026-06-17: Serum Calcium / Serum Mg → 24hr
    // urine item). Fix: prefer the EXACT normalized-name match when one exists, so
    // an exactly-named serum test always beats a substring-only urine variant.
    // Falls back to first match (legacy behavior) when no exact-name test exists.
    const nameMatches = index.allTests.filter(t =>
      t.isPatientAvailable && t.isActive &&
      !isMethodologyBlocked(t.name, requiredMethods) &&
      semanticallyMatch(normReqParam, normalizeParam(t.name)),
    );
    const matchingTest = nameMatches.find(t => normalizeParam(t.name) === normReqParam)
      || nameMatches[0];
    if (matchingTest && !seenNameMatchIds.has(matchingTest.id)) {
      seenNameMatchIds.add(matchingTest.id);
      const cand: IdxCandidate = {
        item: matchingTest,
        type: 'test',
        covered: [normReqParam],
        uncovered: remainingReqParams.filter(p => !semanticallyMatch(p, normReqParam)),
        extra: (matchingTest.params || []).map(normalizeParam).filter(p => !semanticallyMatch(p, normReqParam)),
        bonusPercent: 0,
        price: matchingTest.price || 0,
        _bonusRaw: 0,
        _coveredIdx: new Set<number>(), // not used for name matches (uncovered carried explicitly)
      } as IdxCandidate;
      testNameMatches.push(cand);
    }
  }

  // Derive test + package candidates from the index against `remaining`.
  for (const idxItem of index.items) {
    const cand = deriveCandidate(idxItem, remaining, reqArr) as IdxCandidate;
    if (cand.covered.length === 0) continue; // covers nothing remaining → drop

    if (idxItem.type === 'test') {
      if (cand._bonusRaw <= 20) candidates.push(cand);
      allPossibleCandidates.push(cand);
    } else {
      // package: 20% gate, bypassed for customer-named packages
      if (cand._bonusRaw <= 20 || requestedPackageIds.has(idxItem.item.id)) {
        candidates.push(cand);
      }
      allPossibleCandidates.push(cand);
    }
  }

  // Add direct test name matches (to BOTH lists, as the old code did).
  candidates.push(...testNameMatches);
  allPossibleCandidates.push(...testNameMatches);

  if (candidates.length === 0) {
    if (allPossibleCandidates.length > 0) {
      return {
        items: [],
        uncoveredParams: remainingReqParams,
        highBonusOptions: allPossibleCandidates.map(c => ({
          id: c.item.id,
          name: c.item.name,
          price: c.price,
          matchType: c.type,
          bonusPercent: c.bonusPercent,
          coveredParams: c.covered,
        })),
      };
    }
    return { items: [], uncoveredParams: remainingReqParams, highBonusOptions: [] };
  }

  // Sort: lowest bonus% → most coverage → lowest price (customer-named package
  // soft-pin: synthetic bonus 0 + 20% price discount for sort keys only).
  const sortBonus = (c: IdxCandidate) =>
    requestedPackageIds.has(c.item.id) ? 0 : c.bonusPercent;
  const sortPrice = (c: IdxCandidate) =>
    requestedPackageIds.has(c.item.id) ? c.price / 1.2 : c.price;

  candidates.sort((a, b) => {
    const aB = sortBonus(a);
    const bB = sortBonus(b);
    if (aB !== bB) return aB - bB;
    if (a.covered.length !== b.covered.length) return b.covered.length - a.covered.length;
    const priceDiff = sortPrice(a) - sortPrice(b);
    if (priceDiff !== 0) return priceDiff;
    // Stable tie-breaker: when bonus, coverage, AND price all tie, fall back to
    // a deterministic id order so the same cart never flips packages between runs
    // (latent — not observed live, but removes the last input-order dependence).
    return String(a.item.id).localeCompare(String(b.item.id));
  });

  const best = candidates[0];
  const resultItems: OptimizerResultItem[] = [{
    id: best.item.id,
    name: best.item.name,
    price: best.price,
    strikeOffPrice: best.item.strikeOffPrice,
    params: (best.item as Test).params,
    allParams: (best.item as Package).allParams,
    matchType: best.type,
    bonusPercent: best.bonusPercent,
    coveredParams: best.covered,
    uncoveredParams: best.uncovered,
  }];

  let finalUncoveredParams: string[] = [];
  let finalHighBonusOptions: HighBonusOption[] = [];

  // ADDITIVE FIX: surface cost-competitive high-bonus packages alongside greedy selection.
  // At this level, collect high-bonus packages (rejected by 20% gate) to surface later.
  // They will be filtered by total cost after recursion completes.
  const candidateCostCompetitiveHighBonus: HighBonusOption[] = [];
  for (const candidate of allPossibleCandidates) {
    // Only packages, not tests
    if (candidate.type !== 'package') continue;
    // Already selected or doesn't exist
    if (candidate.item.id === best.item.id) continue;
    // Must have been rejected by the 20% bonus gate (not in candidates)
    const wasRejected = !candidates.some(c => c.item.id === candidate.item.id);
    if (!wasRejected) continue;

    candidateCostCompetitiveHighBonus.push({
      id: candidate.item.id,
      name: candidate.item.name,
      price: candidate.price,
      matchType: candidate.type,
      bonusPercent: candidate.bonusPercent,
      coveredParams: candidate.covered,
    });
  }

  // Add the high-bonus candidates to the result (will be filtered by total cost below).
  finalHighBonusOptions.push(...candidateCostCompetitiveHighBonus);

  // Recursive coverage for remaining uncovered params.
  if (best.uncovered.length > 0) {
    // Compute the next remaining index set: drop everything the chosen item
    // covered, AND drop the chosen item from the candidate pool.
    //
    // For index-derived candidates, best._coveredIdx is exactly the set of
    // reqArr indices this item covered within `remaining`. For testNameMatches
    // (_coveredIdx empty), we instead drop the single matched param by string —
    // mirroring the old recursion which passed best.uncovered (= remaining
    // minus the matched param) as the new required set.
    const nextRemaining = new Set<number>(remaining);
    if (best._coveredIdx.size > 0) {
      for (const ri of best._coveredIdx) nextRemaining.delete(ri);
    } else {
      // name-match path: best.covered === [matchedParam]; remove every
      // remaining index whose param is NOT in best.uncovered (i.e. the ones
      // semanticallyMatch-ing the matched param — same as the old filter).
      const uncoveredSet = new Set(best.uncovered);
      for (const i of [...nextRemaining]) {
        if (!uncoveredSet.has(reqArr[i])) nextRemaining.delete(i);
      }
    }

    const additional = solveFromIndex(
      filterIndexExcludingId(index, best.item.id),
      nextRemaining,
      requiredMethods,
      requestedPackageIds,
    );

    resultItems.push(...additional.items);
    finalUncoveredParams = additional.uncoveredParams || [];
    // Merge recursion's highBonusOptions (don't replace; preserve cost-competitive packages found at this level)
    finalHighBonusOptions.push(...(additional.highBonusOptions || []));
  }

  // ADDITIVE FIX continued: now that we have the full result, compute total cost and re-filter
  // high-bonus options to only those cheaper than (or equal to) the total selected cost
  const totalSelectedCost = resultItems.reduce((sum, item) => sum + item.price, 0);
  finalHighBonusOptions = finalHighBonusOptions.filter(opt => opt.price <= totalSelectedCost);

  return {
    items: resultItems,
    uncoveredParams: finalUncoveredParams,
    highBonusOptions: finalHighBonusOptions,
  };
}

// ----------------------------------------------------------------------------
// Recursion helpers — return views/clones of the index with one item removed,
// replacing the old `availableTests.filter(t => t.id !== best.id)` (which forced
// a full candidate rebuild from scratch). Here we only drop one entry; coverage
// is already precomputed, so no semanticallyMatch is re-run.
// ----------------------------------------------------------------------------
function filterIndexExcludingId(index: CoverageIndex, excludeId: number | string): CoverageIndex {
  return {
    reqArr: index.reqArr,
    items: index.items.filter(it => it.item.id !== excludeId),
    // Old code filtered BOTH the candidate test list AND the name-match pool
    // (they were the same array) by id on recursion. Mirror that here so a test
    // already picked can't be re-selected via the name-match path either.
    allTests: index.allTests.filter(t => t.id !== excludeId),
  };
}
