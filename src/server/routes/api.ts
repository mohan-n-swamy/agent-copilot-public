// =============================================================
// API Routes — Main router that mounts all sub-routers
//
// Split from monolithic api.ts into:
//   auth.ts         — Google OAuth login, JWT, auth check
//   search.ts       — Test search and package search
//   conversation.ts — Conversation processing, extraction, optimization
//   reports.ts      — All reporting endpoints
//   guide.ts        — Guide search, reference data
//   events.ts       — Event logging, outcome, reconciliation, orders
// =============================================================

import { Router, type Request, type Response } from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import authRouter from './auth.js';
import searchRouter from './search.js';
import conversationRouter from './conversation.js';
import reportsRouter from './reports.js';
import guideRouter from './guide.js';
import eventsRouter from './events.js';
import { logAnonymousAccess } from '../middleware/auth.js';
import { getAbbreviationsStatus } from '../services/catalog-cache.js';

const router = Router();

// ============================================================
// Latest extension version — read once at boot from the manifest
// shipped into the image. The Dockerfile copies src/extension/manifest.json
// to /app/extension/manifest.json so this stays in lockstep with whatever
// build is deployed. Bump manifest → redeploy → all agents nudged.
// Falls back to '0.0.0' if the file is missing (e.g. local dev without
// the deploy copy step), which means agents are never nudged in dev.
// ============================================================
let LATEST_EXT_VERSION = '0.0.0';
try {
  // Prefer the deploy-copied path, fall back to repo-relative for local dev.
  const candidates = [
    '/app/extension/manifest.json',
    join(process.cwd(), 'src/extension/manifest.json'),
  ];
  for (const path of candidates) {
    try {
      const raw = readFileSync(path, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.version) {
        LATEST_EXT_VERSION = parsed.version;
        console.log(`[api] Latest extension version pinned to ${LATEST_EXT_VERSION} from ${path}`);
        break;
      }
    } catch { /* try next */ }
  }
} catch { /* leave default */ }

// ============================================================
// GET /api/health
// Reports "degraded" (HTTP 200) when the abbreviations sheet load failed —
// service still serves requests from the fallback dictionary, but matching
// accuracy is reduced. Monitoring can parse `status` for alerting. Keeping
// HTTP 200 so existing watchdog + deploy-gate scripts don't flip.
// ============================================================
router.get('/health', (_req: Request, res: Response) => {
  const abbreviations = getAbbreviationsStatus();
  res.json({
    status: abbreviations.degraded ? 'degraded' : 'ok',
    commit: process.env.GIT_SHA || 'unknown',
    timestamp: new Date().toISOString(),
    abbreviations,
  });
});

// ============================================================
// GET /api/extension-version
// Returns the latest expected extension version. The sidepanel polls this
// and shows a blocking nudge when the agent's installed manifest is older.
// ============================================================
router.get('/extension-version', (_req: Request, res: Response) => {
  res.json({ version: LATEST_EXT_VERSION });
});

// Auth Phase A (spec 001 T-104): measure anonymous traffic on sensitive
// endpoints before enforcing auth (T-108). Logs to data/anonymous-hits.jsonl.
router.use(logAnonymousAccess);

// Mount sub-routers
router.use('/', authRouter);
router.use('/', searchRouter);
router.use('/', conversationRouter);
router.use('/', reportsRouter);
router.use('/', guideRouter);
router.use('/', eventsRouter);

export default router;
