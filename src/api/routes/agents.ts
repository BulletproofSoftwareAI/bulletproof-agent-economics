// =============================================================================
// Agent cost endpoints, and the monthly limit of an agent
// REQ-040
// =============================================================================

import { Router, type Request } from 'express';
import { query } from '../../database.js';
import { authMiddleware, adminOnly, type AuthPayload } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rate-limit.js';
import {
  getAgentLimit,
  isUuid,
  releaseReservation,
  removeAgentLimit,
  reserveAgentCost,
  setAgentLimit,
} from '../../budget/agent-limit.js';
import { listBudgetAlerts } from '../../budget/budget-alerts.js';
import type { BudgetController } from '../../budget/budget-controller.js';
import { computeCostMicroCents, getPricing } from '../../metering/cost-calculator.js';
import { PG_INT4_MAX } from '../../metering/metering-engine.js';
import { isKnownTier, knownTiers } from '../../metering/pricing-registry.js';

const router = Router();

/** Set by server.ts: the controller with the shared audit bridge. */
let budgetController: BudgetController | null = null;

export function setBudgetController(controller: BudgetController): void {
  budgetController = controller;
}

const errorText = (err: unknown): string =>
  process.env.NODE_ENV === 'production' ? 'Internal server error' : (err as Error).message;

// GET /economics/agents/:id/session — Current session cost for agent
router.get('/agents/:id/session', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const sessionId = (req.query.session_id as string) ?? null;

    let sql = `SELECT
        COALESCE(div(SUM(cost_microcents), 1000000)::bigint, 0) as total_cost_cents,
        COUNT(*) as total_events,
        COALESCE(SUM(input_tokens), 0) as total_input_tokens,
        COALESCE(SUM(output_tokens), 0) as total_output_tokens,
        MAX(created_at) as last_event_at
       FROM cost_events
       WHERE agent_id = $1`;
    const params: unknown[] = [id];

    if (sessionId) {
      sql += ' AND session_id = $2';
      params.push(sessionId);
    } else {
      // Get most recent session
      sql += ` AND session_id = (
        SELECT session_id FROM cost_events WHERE agent_id = $1
        ORDER BY created_at DESC LIMIT 1
      )`;
    }

    const result = await query(sql, params);
    res.json({
      agent_id: id,
      session_id: sessionId,
      ...result.rows[0],
    });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : (err as Error).message });
  }
});

// GET /economics/agents/:id/ledger — Full cost ledger for agent
router.get('/agents/:id/ledger', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await query(
      `SELECT * FROM cost_ledger
       WHERE scope_type = 'agent' AND scope_id = $1
       ORDER BY period_start DESC
       LIMIT 12`,
      [id],
    );
    res.json({ agent_id: id, ledger: result.rows });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : (err as Error).message });
  }
});

// GET /economics/agents/:id/budget — Limit with this month's figures, and its alerts
router.get('/agents/:id/budget', authMiddleware, async (req, res) => {
  try {
    const id = req.params.id as string;
    res.json({ agent_id: id, limit: await getAgentLimit(id), alerts: await listBudgetAlerts('agent', id) });
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

// PUT /economics/agents/:id/budget — Set the monthly limit
router.put('/agents/:id/budget', authMiddleware, adminOnly, rateLimit(20, 60000), async (req, res) => {
  try {
    const id = req.params.id as string;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(body).filter((field) => field !== 'cap_cents');
    if (unknown.length > 0) {
      res.status(400).json({ error: `Not supported: ${unknown.join(', ')} (a limit has cap_cents only)` });
      return;
    }
    const capCents = body.cap_cents;
    if (typeof capCents !== 'number' || !Number.isSafeInteger(capCents) || capCents <= 0) {
      res.status(400).json({ error: 'cap_cents must be a positive integer' });
      return;
    }
    const user = (req as Request & { user?: AuthPayload }).user;
    await setAgentLimit(id, capCents, (user?.sub ?? 'admin').slice(0, 100));
    res.json({ status: 'ok', agent_id: id, cap_cents: capCents });
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

// DELETE /economics/agents/:id/budget — Remove the limit
router.delete('/agents/:id/budget', authMiddleware, adminOnly, rateLimit(20, 60000), async (req, res) => {
  try {
    const id = req.params.id as string;
    if (!(await removeAgentLimit(id))) {
      res.status(404).json({ error: 'No limit for this agent' });
      return;
    }
    res.json({ status: 'ok', agent_id: id });
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

// POST /economics/agents/:id/reservations — Ask before a call. Only `allowed: true`
// means that the call may be made.
router.post('/agents/:id/reservations', authMiddleware, adminOnly, async (req, res) => {
  const id = req.params.id as string;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const tier = body.routed_tier;
  if (typeof tier !== 'string' || !isKnownTier(tier)) {
    res.status(400).json({ allowed: false, error: `Invalid routed_tier; must be one of: ${knownTiers().join(', ')}` });
    return;
  }
  const isCount = (n: unknown, min: number): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= PG_INT4_MAX;
  const { input_tokens: inputTokens, max_output_tokens: maxOutputTokens } = body;
  // At least 1: an estimate without output would let a call through for its input alone.
  if (!isCount(inputTokens, 0) || !isCount(maxOutputTokens, 1)) {
    res.status(400).json({
      allowed: false,
      error: `input_tokens (from 0) and max_output_tokens (from 1) must be integers up to ${PG_INT4_MAX}`,
    });
    return;
  }
  try {
    const estimate = computeCostMicroCents(inputTokens, maxOutputTokens, 0, getPricing(tier));
    const result = await reserveAgentCost(id, estimate);
    if (!result.allowed) {
      if (result.limit) budgetController?.recordRefusal(id, result.limit);
      res.status(409).json({ ...result, error: 'The limit of this agent does not cover this call' });
      return;
    }
    res.status(result.reservation_id ? 201 : 200).json(result);
  } catch (err) {
    // The limit could not be checked: refuse.
    console.error('[agents] limit check failed, call refused:', (err as Error).message);
    res.status(503).json({ allowed: false, error: 'The limit of this agent cannot be checked now' });
  }
});

// DELETE /economics/agents/:id/reservations/:reservation_id — The call was not made
router.delete('/agents/:id/reservations/:reservation_id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const reservationId = req.params.reservation_id as string;
    if (!isUuid(reservationId) || !(await releaseReservation(reservationId, req.params.id as string))) {
      res.status(404).json({ error: 'No open reservation with this id for this agent' });
      return;
    }
    res.json({ status: 'ok', reservation_id: reservationId });
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

export default router;
