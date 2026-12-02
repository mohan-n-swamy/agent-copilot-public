// =============================================================
// Auth Routes — Google OAuth login, JWT, auth check
// =============================================================

import { Router, type Request, type Response } from 'express';
import { verifyGoogleToken, issueToken, optionalAuth, ALLOWED_DOMAIN, GOOGLE_CLIENT_ID } from '../middleware/auth.js';

const router = Router();

// POST /api/auth/google — exchange Google ID token for JWT cookie
router.post('/auth/google', async (req: Request, res: Response) => {
  try {
    const { idToken } = req.body;
    if (!idToken) return res.status(400).json({ error: 'idToken required' });

    const user = await verifyGoogleToken(idToken);
    if (!user) return res.status(401).json({ error: 'Invalid Google token' });

    // Domain restriction
    if (!user.email.endsWith(`@${ALLOWED_DOMAIN}`)) {
      return res.status(403).json({ error: `Only @${ALLOWED_DOMAIN} accounts allowed` });
    }

    issueToken(res, user);
    res.json({ user });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/auth/me — get current user from JWT cookie
router.get('/auth/me', optionalAuth, (req: Request, res: Response) => {
  const user = (req as any).user;
  if (user) {
    res.json({ authenticated: true, user });
  } else {
    res.json({ authenticated: false, clientId: GOOGLE_CLIENT_ID });
  }
});

// POST /api/auth/logout — clear JWT cookie
router.post('/auth/logout', (_req: Request, res: Response) => {
  res.clearCookie('copilot_token');
  res.json({ ok: true });
});

export default router;
