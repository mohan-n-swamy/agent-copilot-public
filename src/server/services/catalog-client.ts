// =============================================================
// CatalogService API Client — public test/package catalog search
// No auth required. Returns tests + packages with aliases and params.
//
// Response structure (from /api/v3/search/aggregated):
//   { tests: [...], packages: [...], panels: [...], packages_count, logisticTat }
//
// Test fields: id, catalogTestId, testName, consumerPrice, groupTests,
//              testAlias, status, numberOfParameters, cityCode, ...
//
// Package fields: id, name, price, tests (sub-array with groupTests), ...
// =============================================================

const BASE_URL = process.env.CATALOG_API_URL || 'https://catalog.ops.example.org/api/v3/search/aggregated';

// Manufacturing hardening (2026-07-01, Part 6). Root cause of the matching
// engine's documented non-determinism (niche tests like Dengue Rapid
// flickering in/out of "unavailable" — memory: project_silent_drop_unavailable):
// a single 15s-timeout fetch with zero retry, silently swallowed by every
// caller's `.catch(() => [])`. A slow CatalogService response THAT SECOND produced
// an empty result for that entire catalog-refresh cycle — not a resolution
// bug, a network-latency race. Five prior fix attempts targeted the wrong
// layer (the resolver/alias code) because the symptom looked like a matching
// bug. This does NOT change the calling contract — callers still get [] on
// total failure — it only reduces how OFTEN that happens.
const CATALOG_RETRY_DELAYS_MS = [500, 1500];

// Exposed so a week of prod logs can prove the retry is actually recovering
// cases that used to silently fail outright — this is explicitly named in
// the hardening plan as NOT provable from code review alone (field-nondeterminism
// class of bug); the counter is the honest mechanism for finding out.
export const catalogRetryStats = { attempts: 0, retrySuccesses: 0, totalFailures: 0 };

async function fetchWithRetry(url: string): Promise<Response | null> {
  const delays = [0, ...CATALOG_RETRY_DELAYS_MS];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await new Promise(r => setTimeout(r, delays[i]));
    catalogRetryStats.attempts++;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (response.ok) {
        if (i > 0) catalogRetryStats.retrySuccesses++;
        return response;
      }
      // Non-2xx: retry only if attempts remain (a persistent 4xx won't heal,
      // but we can't cheaply distinguish that from a transient 5xx/proxy blip).
    } catch {
      // Network error / timeout — same retry policy as a non-2xx.
    }
  }
  catalogRetryStats.totalFailures++;
  return null;
}

export interface CatalogTest {
  id: number;
  name: string;
  price: number;
  strikeOffPrice: number;
  params: string[];
  aliases: string[];
  numberOfParameters: number;
  tatString: string;
  cityCode: string;
}

export interface CatalogPackage {
  id: number;
  name: string;
  price: number;
  tests: { name: string; params: string[] }[];
  allParams: string[];
}

export interface CatalogResult {
  name: string;
  type: 'test' | 'package';
  price: number;
  params: string[];
  aliases: string[];
}

/**
 * Search CatalogService catalog — returns parsed tests and packages.
 */
export async function searchCatalog(query: string, cityCode: string = 'BLR'): Promise<CatalogResult[]> {
  const url = `${BASE_URL}?query=${encodeURIComponent(query)}&city_code=${cityCode}`;
  const response = await fetchWithRetry(url);
  if (!response) return [];

  const data: any = await response.json();
  const results: CatalogResult[] = [];

  // Parse tests
  for (const t of (data.tests || [])) {
    results.push({
      name: t.testName || t.name || '',
      type: 'test',
      price: t.consumerPrice || t.price || 0,
      params: Array.isArray(t.groupTests) ? t.groupTests : [],
      aliases: Array.isArray(t.testAlias) ? t.testAlias : [],
    });
  }

  // Parse packages
  for (const p of (data.packages || [])) {
    const allParams: string[] = [];
    const tests: { name: string; params: string[] }[] = [];
    for (const pt of (p.tests || [])) {
      const subParams = Array.isArray(pt.groupTests) ? pt.groupTests : [];
      tests.push({ name: pt.testName || pt.name || '', params: subParams });
      allParams.push(...subParams);
    }
    results.push({
      name: p.name || p.packageName || '',
      type: 'package',
      price: p.consumerPrice || p.price || 0,
      params: allParams,
      aliases: [],
    });
  }

  return results;
}

/**
 * Search CatalogService and return full parsed test objects (for enriching OMS data).
 */
export async function searchCatalogTests(query: string, cityCode: string = 'BLR'): Promise<CatalogTest[]> {
  const url = `${BASE_URL}?query=${encodeURIComponent(query)}&city_code=${cityCode}`;
  const response = await fetchWithRetry(url);
  if (!response) return [];

  const data: any = await response.json();
  return (data.tests || []).map((t: any) => ({
    id: t.catalogTestId || t.id,
    name: t.testName || t.name || '',
    price: t.consumerPrice || t.price || 0,
    strikeOffPrice: t.strikeOffPrice || 0,
    params: Array.isArray(t.groupTests) ? t.groupTests : [],
    aliases: Array.isArray(t.testAlias) ? t.testAlias : [],
    numberOfParameters: t.numberOfParameters || 0,
    tatString: t.appTatInformation?.tat_string || t.labTatString || '',
    cityCode: t.cityCode || cityCode,
  }));
}
