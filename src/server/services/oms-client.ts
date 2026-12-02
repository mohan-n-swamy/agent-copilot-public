// =============================================================
// Catalog Client — loads test/package data from CatalogService flat table
//
// Data source: catalog-data.json (built by scripts/fetch-catalog.py)
// Fallback: live CatalogService API (public, no auth)
//
// Flat table is per-city, pre-filtered to status=1 only.
// =============================================================

import { readFileSync, existsSync } from 'fs';
import type { Test, Package } from '../matching/types.js';

const CATALOG_URL = process.env.CATALOG_API_URL || 'https://catalog.ops.example.org/api/v3/search/aggregated';
const DATA_PATH = process.env.CATALOG_DATA_PATH || process.env.OMS_DATA_PATH || '/app/credentials/catalog-data.json';

/**
 * Load catalog from pre-fetched catalog-data.json (per-city flat table).
 * All entries are already status=1 and isPatientAvailable.
 */
function loadFromFile(cityCode: string): { tests: Test[]; packages: Package[] } | null {
  if (!existsSync(DATA_PATH)) return null;

  try {
    const raw = JSON.parse(readFileSync(DATA_PATH, 'utf-8'));
    const cityData = raw.cities?.[cityCode];
    if (!cityData) return null;

    const tests: Test[] = (cityData.tests || []).map((t: any) => ({
      id: t.id,
      name: t.name,
      price: t.price || 0,
      params: t.params || [],
      aliases: t.aliases || [],
      isPatientAvailable: true,  // pre-filtered
      isActive: true,            // pre-filtered
      tat: t.tat,
      cityCode,
      gender: t.gender || 'both',
    }));

    const packages: Package[] = (cityData.packages || []).map((p: any) => ({
      id: p.id,
      name: p.name,
      price: p.price || 0,
      allParams: p.allParams || [],
      tests: (p.tests || []).map((t: any) => ({
        name: t.name,
        params: t.params || [],
      })),
      aliases: [],
      isPatientAvailable: true,  // pre-filtered
      isActive: true,            // pre-filtered
      tat: p.tat,
      cityCode,
      gender: p.gender || 'both',
    }));

    console.log(`Loaded ${tests.length} tests, ${packages.length} packages for ${cityCode} from ${DATA_PATH}`);
    return { tests, packages };
  } catch (err) {
    console.error('Failed to load CatalogService data from file:', err);
    return null;
  }
}

/**
 * Fetch catalog from live CatalogService API (fallback when no local file).
 * Filters to status=1 only.
 */
async function fetchFromCatalog(cityCode: string): Promise<{ tests: Test[]; packages: Package[] }> {
  const url = `${CATALOG_URL}?query=a&city_code=${cityCode}&limit=1000`;
  // Retry transient blips (same [500ms, 1500ms] ladder as catalog-client) — a
  // single 5xx here previously meant an empty catalog for the whole request
  // path ("mysteriously empty extraction" class).
  const RETRY_DELAYS_MS = [500, 1500];
  let response: globalThis.Response | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (response.ok) break;
      if (attempt >= RETRY_DELAYS_MS.length) {
        throw new Error(`CatalogService API error: ${response.status} ${response.statusText}`);
      }
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length) throw err;
    }
    await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[attempt]));
  }
  const data: any = await response.json();

  const tests: Test[] = (data.tests || [])
    .filter((t: any) => t.status === 1)
    .map((t: any) => ({
      id: t.catalogTestId || t.id,
      name: t.testName || '',
      price: t.consumerPrice || 0,
      params: t.groupTests || [],
      aliases: t.testAlias || [],
      isPatientAvailable: true,
      isActive: true,
      tat: t.appTatInformation?.tat_string || t.labTatString || '',
      cityCode,
      gender: t.genderDescription || 'both',
    }));

  const packages: Package[] = (data.packages || [])
    .filter((p: any) => p.status === 1)
    .map((p: any) => {
      const testsMeta = Array.isArray(p.testsMetadata) ? p.testsMetadata
        : typeof p.testsMetadata === 'string' ? JSON.parse(p.testsMetadata || '[]')
        : [];
      const subTests = testsMeta.map((tm: any) => ({
        name: tm.testName || '',
        params: tm.groupTests || [],
      }));
      return {
        id: p.catalogPackageId || p.id,
        name: p.packageName || '',
        price: p.consumerPrice || 0,
        allParams: testsMeta.flatMap((tm: any) => tm.groupTests || []),
        tests: subTests,
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
        tat: p.appTatInformation?.tat_string || p.labTatString || '',
        cityCode,
        gender: p.genderDescription || 'both',
      };
    });

  console.log(`Fetched ${tests.length} tests, ${packages.length} packages for ${cityCode} from CatalogService API`);
  return { tests, packages };
}

/**
 * Get catalog for a city.
 * Tries local catalog-data.json first, falls back to live CatalogService API.
 */
export async function fetchCatalog(cityCode: string): Promise<{ tests: Test[]; packages: Package[] }> {
  const fromFile = loadFromFile(cityCode);
  if (fromFile && fromFile.tests.length > 0) {
    return fromFile;
  }
  return fetchFromCatalog(cityCode);
}
