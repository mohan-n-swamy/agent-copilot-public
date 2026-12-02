// =============================================================
// Reference Data Routes — IS reference sheet tabs for the web
// dashboard. Guide/FAQ search removed in slim-v2 (DPMO focus).
// =============================================================

import { Router, type Request, type Response } from 'express';
import { readTabAsObjects, listTabs } from '../services/sheets-client.js';
import { logToFile } from '../utils/helpers.js';
import { REF_SHEET_ID } from '../services/catalog-cache.js';

const router = Router();

// ============================================================
// GET /api/ref-data — list available reference data tabs
// ============================================================
router.get('/ref-data', async (_req: Request, res: Response) => {
  try {
    if (!REF_SHEET_ID) return res.status(500).json({ error: 'IS_REF_SHEET_ID not configured' });
    const tabs = await listTabs(REF_SHEET_ID);
    // Filter out internal tabs (prefixed with _)
    const publicTabs = tabs.filter(t => !t.startsWith('_'));
    res.json({ tabs: publicTabs });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/ref-data/:tabName — get rows from a reference tab
// ============================================================
router.get('/ref-data/:tabName', async (req: Request, res: Response) => {
  try {
    if (!REF_SHEET_ID) return res.status(500).json({ error: 'IS_REF_SHEET_ID not configured' });
    const tabName = String(req.params.tabName);
    const rows = await readTabAsObjects(REF_SHEET_ID, tabName);
    logToFile('ref-data-log.jsonl', { tab: tabName });
    res.json({ tab: tabName, rows, count: rows.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
