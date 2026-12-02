// =============================================================
// Support AI Agent Copilot — Express API Server
// =============================================================

import './env.js';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { join } from 'path';
import apiRoutes from './routes/api.js';
import { startScheduler } from './jobs/scheduler.js';

const app = express();
const PORT = parseInt(process.env.PORT || '3002', 10);

// Middleware
app.use(cors({
  origin: (origin, callback) => {
    const allowed = [
      'http://localhost:3002',
      'http://localhost:3002',
    ];
    // Allow Chrome extension origins (chrome-extension://*)
    if (!origin || allowed.includes(origin) || origin.startsWith('chrome-extension://')) {
      callback(null, true);
    } else if (process.env.NODE_ENV !== 'production') {
      callback(null, true); // allow all in dev
    } else {
      callback(new Error('CORS blocked'));
    }
  },
  credentials: true,
}));
app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());

// Health probe — used by the watchdog cron to detect hung/dead server.
// Mounted before static + /api so it's reachable even if those misbehave.
const STARTED_AT = new Date();
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    uptime_s: Math.round(process.uptime()),
    started_at: STARTED_AT.toISOString(),
    env: process.env.NODE_ENV || 'development',
  });
});

// Static files — serve src/web/ at root (dashboard.html, etc.)
app.use(express.static(join(__dirname, '..', 'web')));

// Routes
app.use('/api', apiRoutes);

// Start
app.listen(PORT, async () => {
  console.log(`Agent Copilot API running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`Dashboard: http://localhost:${PORT}/dashboard.html`);
  startScheduler();

  // Force abbreviations sheet load at boot so the ERROR banner fires in
  // startup logs instead of lazily on first agent request. If the load fails
  // the service stays up (fallback-only mode) and /api/health reports
  // status:"degraded" so monitoring can alert.
  try {
    const { ensureAbbreviations } = await import('./services/catalog-cache.js');
    await ensureAbbreviations();
  } catch (err) {
    console.error('[boot] ensureAbbreviations threw unexpectedly:', err);
  }

  // Prompt-cache prewarm (task #11): warm the per-city extraction prompt
  // cache at boot + keep it warm through working hours, so the first
  // conversation of the day doesn't pay the ~+1.5s catalog+cache-write cost.
  try {
    const { startCachePrewarm } = await import('./services/cache-prewarm.js');
    startCachePrewarm();
  } catch (err) {
    console.error('[boot] cache prewarm failed to start:', err);
  }
});

export default app;
