// =============================================================================
// src/api/middleware/auth.ts — JWT authentication
// Security: HS256 only, reject "none" algorithm, validate issuer, 1-hour expiry
// =============================================================================

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../../config.js';

export interface AuthPayload {
  sub: string;
  role: 'admin' | 'viewer';
  iss: string;
  iat: number;
  exp: number;
}

/**
 * True only when the operator explicitly opted into running without a JWT
 * secret (ECONOMICS_AUTH_DEV_BYPASS=true) AND NODE_ENV is not production.
 * NODE_ENV is read at call time so a production process can never honour it.
 */
export function devAuthBypassActive(): boolean {
  return !config.jwtSecret && config.authDevBypass && process.env.NODE_ENV !== 'production';
}

/** Outcome of checking a request's credentials, without sending a response. */
export type AuthResult =
  | { ok: true; user: AuthPayload }
  | { ok: false; status: 401 | 500; error: string };

/**
 * Checks the request's credentials from its headers only (it never reads the
 * body) and reports the outcome without sending a response. authMiddleware
 * sends the refusal; the cost-event ingest gate (routes/events.ts) uses the
 * outcome to decide which rate limit applies before any body is read.
 *
 * Validates the Bearer token from the Authorization header: HS256 only (so
 * "none" and every other algorithm is rejected), issuer checked.
 *
 * Fails closed: with no JWT secret every request is refused, unless the
 * development-only bypass is active (see devAuthBypassActive). An unset
 * NODE_ENV is NOT treated as development — that default previously handed an
 * admin identity to every caller of a container started without a secret.
 */
export function authenticate(req: Request): AuthResult {
  // No secret and no explicit development bypass — refuse to serve
  if (!config.jwtSecret && !devAuthBypassActive()) {
    return { ok: false, status: 500, error: 'Server misconfiguration: JWT secret not set' };
  }

  // Explicit development bypass: no secret configured, local dev identity.
  // Read-only viewer, the same as on the WebSocket: an unauthenticated caller
  // must never reach admin-only routes (budget changes, routing overrides),
  // even in development. Admin work needs a real secret and an admin token.
  if (devAuthBypassActive()) {
    return {
      ok: true,
      user: {
        sub: 'dev-user',
        role: 'viewer',
        iss: config.jwtIssuer,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
    };
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, error: 'Missing or invalid Authorization header' };
  }

  const token = authHeader.slice(7);

  try {
    // Only allow HS256, reject "none" and other algorithms.
    // maxAge is configurable via ECONOMICS_JWT_MAX_AGE; when explicitly set to
    // empty/null/disabled, the token's own exp claim governs expiry (allowing
    // long-lived service tokens for trusted local deployments).
    const verifyOptions: jwt.VerifyOptions = {
      algorithms: ['HS256'],
      issuer: config.jwtIssuer,
    };
    if (config.jwtMaxAge && config.jwtMaxAge.toLowerCase() !== 'disabled') {
      verifyOptions.maxAge = config.jwtMaxAge;
    }
    const decoded = jwt.verify(token, config.jwtSecret, verifyOptions) as AuthPayload;

    return { ok: true, user: decoded };
  } catch (err) {
    const message = err instanceof jwt.TokenExpiredError
      ? 'Token expired'
      : err instanceof jwt.JsonWebTokenError
        ? 'Invalid token'
        : 'Authentication failed';
    return { ok: false, status: 401, error: message };
  }
}

/**
 * JWT authentication middleware: authenticate(), then either sets req.user and
 * continues or sends the refusal (401, or 500 when no JWT secret is set).
 */
export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const result = authenticate(req);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  (req as Request & { user?: AuthPayload }).user = result.user;
  next();
}

/**
 * Admin-only middleware. Must come after authMiddleware.
 */
export function adminOnly(req: Request, res: Response, next: NextFunction): void {
  const user = (req as Request & { user?: AuthPayload }).user;
  if (!user || user.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  next();
}

/**
 * Generate a JWT token (for testing and initial setup).
 */
export function generateToken(sub: string, role: 'admin' | 'viewer' = 'viewer'): string {
  if (!config.jwtSecret) {
    throw new Error('JWT secret not configured');
  }
  return jwt.sign(
    { sub, role },
    config.jwtSecret,
    {
      algorithm: 'HS256',
      issuer: config.jwtIssuer,
      expiresIn: config.jwtExpirySeconds,
    },
  );
}
