// =============================================================
// Search Routes — Test search and package search
//
// Both routes resolve via the deterministic reference-resolver
// (reference-table.json). The legacy 5-priority resolver.ts has
// been removed — its fuzzy fallbacks caused specialty tests like
// "dengue profile (elisa)" to resolve to unrelated matches like
// "Iron Profile" because the SPECIALTY_KEYWORDS guard blanket-
// blocked condition tests from every fallback layer.
// =============================================================

import { Router, type Request, type Response } from 'express';
import { resolveTerm } from '../matching/reference-resolver.js';
import { searchCatalog } from '../services/catalog-client.js';
import { logToFile } from '../utils/helpers.js';
import { ensureCatalog } from '../services/catalog-cache.js';

const router = Router();

// ============================================================
// GET /api/search?q=vitamin+d&city=BLR
// Used by the web dashboard debug UI (src/web/index.html).
// Returns best-match test/package via reference-resolver plus
// CatalogService supplementary results for exploration.
// ============================================================
router.get('/search', async (req: Request, res: Response) => {
  try {
    const query = (req.query.q as string || '').trim();
    const cityCode = (req.query.city as string || 'BLR').toUpperCase();

    if (!query) return res.status(400).json({ error: 'Query required' });

    const catalog = await ensureCatalog(cityCode);
    const refResult = resolveTerm(query, cityCode);
    const catalogResults = await searchCatalog(query, cityCode).catch(() => []);

    let testMatch: { id: number | string; name: string; price: number; params?: string[] } | null = null;
    let pkgMatch: { id: number | string; name: string; price: number } | null = null;

    if (refResult.status === 'matched' && refResult.canonical) {
      const canonicalLower = refResult.canonical.toLowerCase();
      if (refResult.type === 'test') {
        // Look up live OMS catalog entry for price/id (reference-table price may differ)
        const catalogHit = catalog.tests.find(t => t.name.toLowerCase() === canonicalLower);
        testMatch = catalogHit
          ? { id: catalogHit.id, name: catalogHit.name, price: catalogHit.price, params: catalogHit.params }
          : { id: refResult.canonical, name: refResult.canonical, price: refResult.price ?? 0, params: refResult.params };
      } else if (refResult.type === 'package') {
        const catalogHit = catalog.packages.find(p => p.name.toLowerCase() === canonicalLower);
        pkgMatch = catalogHit
          ? { id: catalogHit.id, name: catalogHit.name, price: catalogHit.price }
          : { id: refResult.canonical, name: refResult.canonical, price: refResult.price ?? 0 };
      }
    }

    logToFile('catalog-search-log.jsonl', {
      city: cityCode,
      query,
      matchedTest: testMatch?.name || null,
      matchedPackage: pkgMatch?.name || null,
    });

    res.json({
      test: testMatch,
      package: pkgMatch,
      catalog: catalogResults.slice(0, 10),
    });
  } catch (err: any) {
    console.error('Search error:', err);
    res.status(500).json({ error: err.message });
  }
});


export default router;
