// =============================================================
// Auth Middleware — Google OAuth token verification
//
// Flow:
// 1. Frontend uses Google Sign-In (GSI) to get ID token
// 2. Frontend POSTs token to /api/auth/google
// 3. Server verifies with Google, checks domain, issues JWT cookie
// 4. Subsequent requests validated via JWT cookie
// =============================================================

import { type Request, type Response, type NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { logToFile } from '../utils/helpers.js';

// No fallback in any NODE_ENV — a known secret means forgeable tokens
// (spec 001 SC-007). Set JWT_SECRET in .env for local dev.
const JWT_SECRET = process.env.JWT_SECRET || (() => { throw new Error('JWT_SECRET env var is required (no fallback in any NODE_ENV)'); })();
const JWT_EXPIRY_SECONDS = 7 * 24 * 60 * 60; // 7 days
const ALLOWED_DOMAIN = 'ops.example.org';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || '';

export interface AuthUser {
  email: string;
  name: string;
  picture: string;
}

/**
 * Verify Google ID token using Google's tokeninfo endpoint.
 * Simpler than using the googleapis library — one HTTP call.
 */
export async function verifyGoogleToken(idToken: string): Promise<AuthUser | null> {
  try {
    const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${idToken}`);
    if (!response.ok) return null;

    const payload: any = await response.json();

    // Verify audience matches our client ID (if configured)
    if (GOOGLE_CLIENT_ID && payload.aud !== GOOGLE_CLIENT_ID) {
      console.warn('Token audience mismatch:', payload.aud);
      return null;
    }

    // Verify email is verified
    if (payload.email_verified !== 'true' && payload.email_verified !== true) {
      return null;
    }

    return {
      email: payload.email,
      name: payload.name || payload.email.split('@')[0],
      picture: payload.picture || '',
    };
  } catch (err) {
    console.error('Google token verification failed:', err);
    return null;
  }
}

/**
 * Issue a JWT cookie for an authenticated user.
 */
export function issueToken(res: Response, user: AuthUser): string {
  const token = jwt.sign({ ...user }, JWT_SECRET, { expiresIn: JWT_EXPIRY_SECONDS });
  res.cookie('copilot_token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  });
  return token;
}

/**
 * Auth middleware — validates JWT cookie.
 * Attach user to req.user if valid, 401 if not.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = req.cookies?.copilot_token;
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const user = jwt.verify(token, JWT_SECRET) as AuthUser;

    // Verify domain
    if (!user.email.endsWith(`@${ALLOWED_DOMAIN}`)) {
      res.status(403).json({ error: `Only @${ALLOWED_DOMAIN} accounts allowed` });
      return;
    }

    (req as any).user = user;
    next();
  } catch (err) {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

/**
 * Optional auth — attaches user if token present, continues either way.
 * Use for endpoints that work for both authenticated and anonymous users.
 */
export function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = req.cookies?.copilot_token;
  if (token) {
    try {
      (req as any).user = jwt.verify(token, JWT_SECRET) as AuthUser;
    } catch {
      // Invalid token — continue without user
    }
  }
  next();
}

// ============================================================
// Auth Phase B (T-108, FR-002) — ENFORCE auth on sensitive endpoints.
// Phase A (T-104) measured anonymous traffic via anonymous-hits.jsonl;
// flipped to blocking in slim-v2. Blocked hits still log (audit trail).
// Extension passes the JWT cookie on every call (credentials:'include');
// an unauthenticated GET /conversation/:id falls back to DOM messages
// client-side, so enforcement does not break the pipeline.
// ============================================================

// Path prefixes (relative to the /api mount) that expose customer data or
// trigger jobs.
const SENSITIVE_PREFIXES = [
  '/reconcile',
  '/orders',
  '/conversation/', // GET /conversation/:id only — NOT /process-conversation
  '/booking-check', // CRM + Freshchat medical-order verification
  '/report/',
  '/jobs/',
];

function hasValidToken(req: Request): boolean {
  const token = req.cookies?.copilot_token;
  if (!token) return false;
  try {
    jwt.verify(token, JWT_SECRET);
    return true;
  } catch {
    return false;
  }
}

/**
 * Router-level middleware: a sensitive endpoint hit without a valid JWT
 * cookie is logged to data/anonymous-hits.jsonl AND rejected with 401.
 */
export function logAnonymousAccess(req: Request, res: Response, next: NextFunction): void {
  const path = req.path;
  const sensitive = SENSITIVE_PREFIXES.some(p =>
    p.endsWith('/') ? path.startsWith(p) : path === p || path.startsWith(`${p}/`),
  );
  if (sensitive && !hasValidToken(req)) {
    const xff = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
    logToFile('anonymous-hits.jsonl', {
      method: req.method,
      path,
      ip: xff || req.socket?.remoteAddress || 'unknown',
      ua: (req.headers['user-agent'] as string | undefined)?.slice(0, 200) || '',
      hadCookie: Boolean(req.cookies?.copilot_token),
      blocked: true,
    });
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  next();
}

export { ALLOWED_DOMAIN, GOOGLE_CLIENT_ID };
