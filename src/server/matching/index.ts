// Matching Engine — barrel exports

// Types
export type {
  Test,
  Package,
  MatchResult,
  MatchScore,
  ScoredMatch,
  OptimizerResult,
  OptimizerResultItem,
  HighBonusOption,
  OptimizerCandidate,
  WatchlistEntry,
  PackageWarningInfo,
  UnavailableTest,
  CoverageCategory,
  AbbreviationMap,
  ConditionSeverity,
  ConditionCategory,
  ConditionMatch,
} from './types.js';

// Constants (used by search routes, catalog-cache, condition-filter)
export {
  CONDITION_KEYWORDS,
  EXCLUDED_PACKAGES,
  SPECIALTY_KEYWORDS,
  CHEMICAL_SYMBOLS,
  CSV_OVERRIDES,
  TEST_ABBREVIATIONS,
  KNOWN_MULTIWORD_TERMS,
} from './constants.js';

// Normalization (normalizeParam used by optimizer + /optimize route)
export {
  normalizeParam,
  generateSearchVariants,
} from './normalize.js';

// Scoring (semanticallyMatch used by optimizer, calculateMatchScore by search)
export {
  calculateMatchScore,
  findBestMatches,
  semanticallyMatch,
  bookedCovers,
  panelAwareCovers,
} from './scoring.js';

// Condition filtering
export {
  buildConditionPackagesWatchlist,
  getPackageConditionInfo,
  isPackageExcluded,
} from './condition-filter.js';

// Resolution (reference-table based — replaced legacy 5-priority resolver)
export {
  resolveTerm,
  resolveTerms,
  loadReferenceData,
  isLoaded as isReferenceLoaded,
} from './reference-resolver.js';

// Optimization
export { findOptimalCombination } from './optimizer.js';

// Product package-selection policy
export {
  chooseCartPath,
  PACKAGE_PREMIUM_THRESHOLD,
  PROACTIVE_PACKAGE_MIN_INDIVIDUAL_TOTAL,
} from './package-policy.js';

// Sheets loader
export { loadAbbreviationsFromSheet } from './sheets-loader.js';
