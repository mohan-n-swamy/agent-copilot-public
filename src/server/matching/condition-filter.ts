// =============================================================
// Condition Filter & Watchlist — extracted from Package Optimizer v6
//
// LEARNINGS:
// - Condition packages detected DYNAMICALLY by scanning API packages (not hardcoded)
// - Categories: diseases (RED/high), conditions (YELLOW/medium),
//   demographic (BLUE/low), premium (GREY/info)
// - Excluded by default, allowed if customer EXPLICITLY requests the condition
// - Not the same as high-bonus — a cancer screening package may have LOW bonus but still excluded
// - EXACT matching only for package names to avoid "women" matching "men" (V5.3 bug)
// =============================================================

import type {
  Package,
  ConditionMatch,
  ConditionCategory,
  ConditionSeverity,
  WatchlistEntry,
  PackageWarningInfo,
} from './types.js';
import { CONDITION_KEYWORDS, EXCLUDED_PACKAGES } from './constants.js';

/**
 * Scan API packages and build watchlist of condition-specific packages.
 * Called after API data is loaded.
 */
export function buildConditionPackagesWatchlist(packages: Package[]): WatchlistEntry[] {
  const watchlist: WatchlistEntry[] = [];

  const categoryOrder: ConditionCategory[] = ['disease', 'condition', 'demographic', 'premium'];
  const severityMap: Record<ConditionCategory, ConditionSeverity> = {
    disease: 'high',
    condition: 'medium',
    demographic: 'low',
    premium: 'info',
  };

  packages.forEach(pkg => {
    const pkgLower = pkg.name.toLowerCase();
    const matchedConditions: ConditionMatch[] = [];

    for (const category of categoryOrder) {
      CONDITION_KEYWORDS[category].forEach(keyword => {
        if (pkgLower.includes(keyword)) {
          matchedConditions.push({
            keyword,
            category,
            severity: severityMap[category],
          });
        }
      });
    }

    if (matchedConditions.length > 0) {
      const severityOrder: Record<ConditionSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 };
      const primaryCondition = matchedConditions.sort(
        (a, b) => severityOrder[a.severity] - severityOrder[b.severity],
      )[0];

      watchlist.push({
        packageId: pkg.id,
        packageName: pkg.name,
        conditions: matchedConditions,
        primaryCondition,
        warningMessage: getConditionWarning(primaryCondition, pkg.name),
      });
    }
  });

  return watchlist;
}

/**
 * Generate warning message for condition-specific package.
 */
export function getConditionWarning(condition: ConditionMatch, _packageName: string): string {
  switch (condition.category) {
    case 'disease':
      return `This package is specifically for ${condition.keyword.toUpperCase()} screening. Only recommend if customer explicitly requested.`;
    case 'condition':
      return `This package is for patients with ${condition.keyword}. Confirm customer has this condition before recommending.`;
    case 'demographic':
      return `This package is designed for ${condition.keyword}. Verify customer matches this demographic.`;
    case 'premium':
      return `This is a comprehensive ${condition.keyword} package. Customer should explicitly request this type.`;
    default:
      return `Condition-specific package. Verify with customer before recommending.`;
  }
}

/**
 * Check if a package is in the condition watchlist.
 * Returns the watchlist entry if found, null otherwise.
 *
 * LEARNING (V5.3): Uses EXACT matching only to avoid "women" matching "men"
 */
export function getPackageConditionInfo(
  packageName: string,
  watchlist: WatchlistEntry[],
): WatchlistEntry | undefined {
  const pkgLower = packageName.toLowerCase();
  return watchlist.find(w => w.packageName.toLowerCase() === pkgLower);
}

/**
 * Check if user's search term explicitly mentions a condition.
 */
export function detectExplicitConditionRequest(searchTerm: string): string[] {
  const searchLower = searchTerm.toLowerCase();
  const matchedConditions: string[] = [];

  const allKeywords = [
    ...CONDITION_KEYWORDS.disease,
    ...CONDITION_KEYWORDS.condition,
    ...CONDITION_KEYWORDS.demographic,
    ...CONDITION_KEYWORDS.premium,
  ];

  allKeywords.forEach(keyword => {
    if (searchLower.includes(keyword)) {
      matchedConditions.push(keyword);
    }
  });

  return matchedConditions;
}

/**
 * Check if a package should be excluded from auto-recommendation.
 * Uses both dynamic watchlist (from API) and static EXCLUDED_PACKAGES.
 *
 * @param packageName - Name of the package to check
 * @param watchlist - Dynamic watchlist built from API packages
 * @param explicitlyRequested - Array of terms user explicitly asked for
 * @returns true if package should be excluded, false if allowed
 */
export function isPackageExcluded(
  packageName: string,
  watchlist: WatchlistEntry[],
  explicitlyRequested: string[] = [],
): boolean {
  if (!packageName) return false;
  const lower = packageName.toLowerCase();

  const conditionInfo = getPackageConditionInfo(packageName, watchlist);

  // If user explicitly requested this condition/package, allow it through
  if (explicitlyRequested.length > 0) {
    const userRequestedConditions = explicitlyRequested.flatMap(req =>
      detectExplicitConditionRequest(req),
    );

    // If user mentioned any condition that matches this package, allow it
    if (conditionInfo && conditionInfo.conditions) {
      const packageConditions = conditionInfo.conditions.map(c => c.keyword.toLowerCase());
      const hasMatchingCondition = userRequestedConditions.some(userCond =>
        packageConditions.some(pkgCond =>
          pkgCond.includes(userCond) || userCond.includes(pkgCond),
        ),
      );
      if (hasMatchingCondition) {
        return false; // Not excluded — user asked for this condition
      }
    }

    // Also check if user's request matches the package name (normalized — strip dashes, spaces)
    const pkgNorm = lower.replace(/[^a-z0-9]/g, '');
    if (explicitlyRequested.some(req => {
      const reqNorm = req.toLowerCase().replace(/[^a-z0-9]/g, '');
      return pkgNorm === reqNorm || pkgNorm.includes(reqNorm) || reqNorm.includes(pkgNorm);
    })) {
      return false; // Not excluded — user asked for it by name
    }
  }

  // If in dynamic watchlist, exclude
  if (conditionInfo) {
    return true;
  }

  // Fallback to static EXCLUDED_PACKAGES list
  return EXCLUDED_PACKAGES.some(term => lower.includes(term));
}

/**
 * Get condition info for displaying in "Other Options" with warning.
 */
function getPackageWarningInfo(
  packageName: string,
  watchlist: WatchlistEntry[],
): PackageWarningInfo | null {
  const conditionInfo = getPackageConditionInfo(packageName, watchlist);
  if (!conditionInfo) return null;

  return {
    packageName,
    warningMessage: conditionInfo.warningMessage,
    severity: conditionInfo.primaryCondition.severity,
    category: conditionInfo.primaryCondition.category,
    condition: conditionInfo.primaryCondition.keyword,
  };
}
