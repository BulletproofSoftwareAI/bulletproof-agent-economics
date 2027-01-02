// =============================================================================
// POST /economics/events — Public ingest endpoint for cost events.
// Delegates to MeteringEngine.recordCostEvent() which handles DB + Redis + audit.
// =============================================================================

import { Router, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { CostOutOfRangeError, MeteringEngine, PG_INT4_MAX } from '../../metering/metering-engine.js';
import type { MeterCallInput } from '../../metering/metering-engine.js';
import type { CostEventType, PricingTier } from '../../types.js';
import { isKnownTier, knownTiers } from '../../metering/pricing-registry.js';
import { isUuid } from '../../budget/agent-limit.js';
import { adminOnly, authenticate, type AuthPayload } from '../middleware/auth.js';

const router = Router();

/**
 * The ingest path relative to the /economics mount, matched the way Express
 * matches the router's own '/events' route: case-insensitive, with an optional
 * trailing slash. (Express 5 does not let the mount absorb an extra slash:
 * `/economics//events` arrives as `//events`, which neither this pattern nor
 * the router matches.)
 */
const INGEST_PATH = /^\/events\/?$/i;

/**
 * True for POST /economics/events in every spelling Express routes to the
 * events router. server.ts uses this ONE predicate for both decisions: to keep
 * ingest out of the per-IP limiter (every local agent posts from the same
 * address, and a shared 120/min bucket dropped cost events) and to send ingest
 * through ingestAuthGate. The events router is mounted only behind that gate,
 * so no spelling can skip the per-IP limiter without also meeting the gate.
 */
export function isIngestRequest(req: Request): boolean {
  return req.method === 'POST' && INGEST_PATH.test(req.path);
}

/**
 * Largest cost-event body ingest accepts. A cost event is a few hundred bytes;
 * server.ts parses the ingest body only after the token is verified, and never
 * more than this.
 */
export const INGEST_BODY_LIMIT = '64kb';

/**
 * Per-IP limit on refused ingest requests: RATE_LIMIT_PER_MINUTE (default 120)
 * a minute. Only ingestAuthGate calls it, and only for a request it is about to
 * refuse (missing, bad or expired token: 401; non-admin token: 403), so every
 * request that reaches it counts. Requests with a valid admin token never reach
 * it, so they are never blocked by other clients' refusals.
 */
export const ingestRefusalRateLimit = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 120),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'rate limit exceeded' },
});

/**
 * First middleware on POST /economics/events (server.ts mounts it before the
 * body parser). It checks the token from the headers only, then:
 * - valid admin token: sets req.user and continues to the body parser and the
 *   events router (adminOnly, then the per-subject ingest limit). The per-IP
 *   refusal limiter is not consulted, so a flood of bad tokens from the same
 *   address (every local agent posts from 127.0.0.1) cannot block it.
 * - anything else: the per-IP refusal limiter counts it and answers 429 once the
 *   address is over budget, otherwise the refusal is sent (401, or 403 for a
 *   valid non-admin token). The body is never read or parsed.
 * A server with no JWT secret answers 500 (misconfiguration), as authMiddleware does.
 */
export function ingestAuthGate(req: Request, res: Response, next: NextFunction): void {
  const result = authenticate(req);
  if (result.ok && result.user.role === 'admin') {
    (req as Request & { user?: AuthPayload }).user = result.user;
    next();
    return;
  }
  if (!result.ok && result.status === 500) {
    res.status(500).json({ error: result.error });
    return;
  }
  const status = result.ok ? 403 : result.status;
  const error = result.ok ? 'Admin access required' : result.error;
  void ingestRefusalRateLimit(req, res, (err?: unknown) => {
    if (err) {
      next(err);
      return;
    }
    res.status(status).json({ error });
  });
}

/**
 * Ingest rate limit: RATE_LIMIT_INGEST_PER_MINUTE (default 1200) per token
 * subject per minute. It runs after ingestAuthGate and adminOnly, so the key is
 * a verified identity. Callers without a valid admin token are refused (401/403)
 * by ingestAuthGate before they reach this limiter or the database;
 * ingestRefusalRateLimit counts them instead.
 */
const ingestRateLimit = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.RATE_LIMIT_INGEST_PER_MINUTE ?? 1200),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'rate limit exceeded' },
  keyGenerator: (req) => `sub:${(req as Request & { user?: AuthPayload }).user?.sub ?? ''}`,
});
let metering = new MeteringEngine();

/**
 * REQ-057: allow server.ts to inject a MeteringEngine wired with the shared
 * AuditBusBridge, CostAnomalyDetector, and BudgetController instances, so
 * /economics/events (the real ingest path used by agent CLI wrappers and the
 * Claude Code hook) actually triggers anomaly/budget checks and WebSocket
 * alerts — not just the module-local instance with no dependencies.
 */
export function setMeteringEngine(engine: MeteringEngine): void {
  metering = engine;
}

const VALID_TYPES = new Set<CostEventType>([
  'llm_call', 'tool_use', 'external_api', 'cache_hit',
]);

router.post('/events', adminOnly, ingestRateLimit, async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const required = ['agent_id', 'session_id', 'project_id', 'model', 'routed_tier'];
    for (const k of required) {
      if (!body[k] || typeof body[k] !== 'string') {
        res.status(400).json({ error: `Missing or invalid field: ${k}` });
        return;
      }
    }
    // Valid tiers come from the effective pricing table (built-ins plus any
    // added through ECONOMICS_PRICING_FILE), not a hardcoded list.
    const routedTier = body.routed_tier as PricingTier;
    if (!isKnownTier(routedTier)) {
      res.status(400).json({ error: `Invalid routed_tier; must be one of: ${knownTiers().join(', ')}` });
      return;
    }
    const eventType = (body.event_type ?? 'tool_use') as CostEventType;
    if (!VALID_TYPES.has(eventType)) {
      res.status(400).json({ error: `Invalid event_type; must be one of: ${[...VALID_TYPES].join(', ')}` });
      return;
    }

    // Counts must be integers 0..2147483647 (numeric strings accepted): the
    // cost_events columns are INTEGER (int4). Checked here so a malformed or
    // oversized value is a 400 and never reaches metering.
    const counts: Record<string, number> = {};
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'latency_ms']) {
      const raw = body[k] ?? 0;
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      if (!Number.isSafeInteger(n) || n < 0 || n > PG_INT4_MAX) {
        res.status(400).json({ error: `Invalid field: ${k} must be an integer from 0 to ${PG_INT4_MAX}` });
        return;
      }
      counts[k] = n;
    }

    // Refused rather than ignored: an unsettled reservation keeps counting against the limit.
    if (body.reservation_id !== undefined && !isUuid(body.reservation_id)) {
      res.status(400).json({ error: 'Invalid field: reservation_id must be a UUID' });
      return;
    }

    const input: MeterCallInput = {
      event_type: eventType,
      agent_id: body.agent_id as string,
      session_id: body.session_id as string,
      project_id: body.project_id as string,
      feature_id: typeof body.feature_id === 'string' ? body.feature_id : undefined,
      department_id: typeof body.department_id === 'string' ? body.department_id : undefined,
      organization_id: typeof body.organization_id === 'string' ? body.organization_id : undefined,
      model: body.model as string,
      input_tokens: counts.input_tokens,
      output_tokens: counts.output_tokens,
      cache_read_tokens: counts.cache_read_tokens,
      latency_ms: counts.latency_ms,
      routed_tier: routedTier,
      manual_override: !!body.manual_override,
      override_by: typeof body.override_by === 'string' ? body.override_by : undefined,
      reservation_id: body.reservation_id,
    };
    const event = await metering.recordCostEvent(input);
    res.status(201).json({ recorded: true, event_id: event.event_id, cost_cents: event.cost_cents });
  } catch (err) {
    if (err instanceof CostOutOfRangeError) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({
      error: 'Failed to record event',
      ...(process.env.NODE_ENV !== 'production' && { detail: (err as Error).message }),
    });
  }
});

export default router;
