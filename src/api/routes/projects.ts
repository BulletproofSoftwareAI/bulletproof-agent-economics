// =============================================================================
// Project cost and budget endpoints
// REQ-041, REQ-043
// =============================================================================

import { Router } from 'express';
import { query } from '../../database.js';
import { authMiddleware, adminOnly } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { setProjectBudgetCap, getProjectBudget } from '../../budget/budget-state.js';
import { listBudgetAlerts } from '../../budget/budget-alerts.js';

const router = Router();

const WITHDRAWN_FIELDS = [
  'period_type', 'inheritance_strategy', 'agent_weights',
  'threshold_monitor_pct', 'threshold_warn_pct', 'threshold_throttle_pct', 'threshold_pause_pct',
  'alert_channels', 'slack_webhook_url', 'email_recipients', 'webhook_url', 'webhook_secret',
];

// GET /economics/projects/:id — Project cost breakdown
router.get('/projects/:id', authMiddleware, async (req, res) => {
  try {
    const id = req.params.id as string;
    const ledgerResult = await query(
      `SELECT * FROM cost_ledger
       WHERE scope_type = 'project' AND scope_id = $1
         AND period_start = date_trunc('month', NOW())`,
      [id],
    );

    const agentsResult = await query(
      `SELECT agent_id, div(SUM(cost_microcents), 1000000)::bigint as total_cost_cents, COUNT(*) as total_events
       FROM cost_events
       WHERE project_id = $1 AND created_at >= date_trunc('month', NOW())
       GROUP BY agent_id
       ORDER BY total_cost_cents DESC`,
      [id],
    );

    const budget = await getProjectBudget(id);

    res.json({
      project_id: id,
      ledger: ledgerResult.rows[0] ?? null,
      agent_breakdown: agentsResult.rows,
      budget,
    });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : (err as Error).message });
  }
});

// GET /economics/projects/:id/budget — Budget config + current spend
router.get('/projects/:id/budget', authMiddleware, async (req, res) => {
  try {
    const id = req.params.id as string;
    // Columns are listed explicitly rather than SELECT *: budget_configs can
    // still hold webhook credentials from an older version, and this endpoint is
    // readable by any authenticated caller, viewers included.
    const configResult = await query(
      `SELECT id, scope_type, scope_id, cap_cents, created_by, created_at, updated_at
         FROM budget_configs
        WHERE scope_type = 'project' AND scope_id = $1`,
      [id],
    );
    const budget = await getProjectBudget(id);

    res.json({
      config: configResult.rows[0] ?? null,
      current: budget,
      alerts: await listBudgetAlerts('project', id),
    });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : (err as Error).message });
  }
});

// PUT /economics/projects/:id/budget — Update budget configuration
router.put('/projects/:id/budget', authMiddleware, adminOnly, rateLimit(20, 60000), async (req, res) => {
  try {
    const id = req.params.id as string;
    const body = (req.body ?? {}) as Record<string, unknown>;

    // Settings older versions stored without applying them. Refused, so that no
    // caller goes on believing that they have an effect.
    const withdrawn = WITHDRAWN_FIELDS.filter((field) => body[field] !== undefined);
    if (withdrawn.length > 0) {
      res.status(400).json({ error: `Not supported: ${withdrawn.join(', ')} (a budget has cap_cents only)` });
      return;
    }

    const capCents = body.cap_cents;
    if (typeof capCents !== 'number' || !Number.isSafeInteger(capCents) || capCents <= 0) {
      res.status(400).json({ error: 'cap_cents must be a positive integer' });
      return;
    }

    await query(
      `INSERT INTO budget_configs (scope_type, scope_id, cap_cents, created_by)
       VALUES ('project', $1, $2, 'api-user')
       ON CONFLICT (scope_type, scope_id)
       DO UPDATE SET cap_cents = $2, updated_at = NOW()`,
      [id, capCents],
    );

    // Update Redis budget cap
    await setProjectBudgetCap(id, capCents);

    res.json({ status: 'ok', project_id: id, cap_cents: capCents });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : (err as Error).message });
  }
});

export default router;
