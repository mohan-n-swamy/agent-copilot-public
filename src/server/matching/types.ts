// =============================================================
// Matching Engine Types — extracted from Package Optimizer v6
// =============================================================

export interface Test {
  id: number | string;
  name: string;
  price: number;
  /** pre-discount MRP from CatalogService, when higher than price (0/absent = no discount to show). */
  strikeOffPrice?: number;
  params: string[];
  aliases?: string[];
  isPatientAvailable: boolean;
  isActive: boolean;
  tat?: string;
  cityCode?: string;
  gender?: 'both' | 'male' | 'female';
}

export interface Package {
  id: number | string;
  name: string;
  price: number;
  /** pre-discount MRP from CatalogService, when higher than price (0/absent = no discount to show). */
  strikeOffPrice?: number;
  allParams: string[];
  tests?: { name: string; params: string[] }[];
  aliases?: string[];
  isPatientAvailable: boolean;
  isActive: boolean;
  tat?: string;
  cityCode?: string;
  gender?: 'both' | 'male' | 'female';
}

export interface MatchResult {
  id: number | string;
  name: string;
  price: number;
  params?: string[];
  allParams?: string[];
  aliases?: string[];
  originalName: string;
  isPackage: boolean;
  isPatientAvailable: boolean;
  isActive: boolean;
}

export interface MatchScore {
  score: number;
  type: 'exact' | 'startsWith' | 'contains' | 'wordMatch';
  allMatched: boolean;
  exactWordMatches?: number;
  startsWithMatches?: number;
  partialMatches?: number;
}

export interface ScoredMatch {
  item: Test | Package;
  score: number;
  matchInfo: MatchScore;
}

export type CandidateType = 'test' | 'package';

export interface OptimizerCandidate {
  item: Test | Package;
  type: CandidateType;
  covered: string[];
  uncovered: string[];
  extra: string[];
  bonusPercent: number;
  price: number;
}

export interface OptimizerResult {
  items: OptimizerResultItem[];
  uncoveredParams: string[];
  highBonusOptions: HighBonusOption[];
}

export interface OptimizerResultItem {
  id: number | string;
  name: string;
  price: number;
  /** pre-discount MRP, when higher than price — display-only, never used in matching/optimizer math. */
  strikeOffPrice?: number;
  params?: string[];
  allParams?: string[];
  matchType: CandidateType;
  bonusPercent: number;
  coveredParams: string[];
  uncoveredParams?: string[];
}

export interface HighBonusOption {
  id: number | string;
  name: string;
  price: number;
  matchType: CandidateType;
  bonusPercent: number;
  coveredParams: string[];
}

export type ConditionSeverity = 'high' | 'medium' | 'low' | 'info';
export type ConditionCategory = 'disease' | 'condition' | 'demographic' | 'premium';

export interface ConditionMatch {
  keyword: string;
  category: ConditionCategory;
  severity: ConditionSeverity;
}

export interface WatchlistEntry {
  packageId: number | string;
  packageName: string;
  conditions: ConditionMatch[];
  primaryCondition: ConditionMatch;
  warningMessage: string;
}

export interface PackageWarningInfo {
  packageName: string;
  warningMessage: string;
  severity: ConditionSeverity;
  category: ConditionCategory;
  condition: string;
}

// LEARNING: unavailableTests contains objects, NOT strings (Mistake #2 from CORE_LOGIC_AND_LEARNINGS.md)
export interface UnavailableTest {
  name: string;
  originalName: string;
  reason: 'not_found' | 'not_available' | 'not_covered';
}

// Coverage categories — LEARNING: NOT FOUND and NOT COVERED are DIFFERENT (Mistake #4)
// NOT FOUND = test doesn't exist in catalog at all
// NOT COVERED = test exists as parameter but not standalone orderable
export type CoverageCategory = 'COVERED' | 'COVERED_BY_OTHER' | 'NOT_COVERED' | 'NOT_AVAILABLE' | 'NOT_FOUND';

export interface AbbreviationMap {
  [key: string]: string;
}
