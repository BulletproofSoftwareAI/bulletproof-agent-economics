// =============================================================================
// src/budget/budget-alerts.ts — which alerts are due, each of them once
// =============================================================================

import type { BudgetScope } from '../types.js';
import { query, transaction } from '../database.js';

export interface BudgetAlertRecord {
  period: string;
  cap_cents: number;
  threshold_pct: number;
  spent_cents: number;
  created_at: string;
}

/**
 * Claim the alerts for the thresholds that are reached, and return the ones not
 * claimed before. The primary key of budget_alerts decides, so of several
 * requests at the same time exactly one gets each alert.
 */
export async function claimBudgetAlerts(
  scopeType: BudgetScope,
  scopeId: string,
  period: string,
  capCents: number,
  spentCents: number,
  thresholds: number[],
): Promise<number[]> {
  if (thresholds.length === 0) return [];
  const { rows } = await transaction(async (client) => {
    // At a stricter level a request that loses the race gets an error, not "no row".
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    return client.query<{ threshold_pct: number }>(
      `INSERT INTO budget_alerts (scope_type, scope_id, period, cap_cents, spent_cents, threshold_pct)
       SELECT $1, $2, $3, $4::bigint, $5::bigint, t FROM unnest($6::int[]) AS t
       ON CONFLICT DO NOTHING
       RETURNING threshold_pct`,
      [scopeType, scopeId, period, capCents, spentCents, thresholds],
    );
  });
  return rows.map((r) => r.threshold_pct).sort((a, b) => a - b);
}

interface AlertRow {
  period: string;
  cap_cents: string;
  threshold_pct: number;
  spent_cents: string;
  created_at: Date;
}

/** The last 20 alerts of a project or agent, newest first. */
export async function listBudgetAlerts(scopeType: BudgetScope, scopeId: string): Promise<BudgetAlertRecord[]> {
  const { rows } = await query<AlertRow>(
    `SELECT period, cap_cents, threshold_pct, spent_cents, created_at
       FROM budget_alerts
      WHERE scope_type = $1 AND scope_id = $2
      ORDER BY created_at DESC, threshold_pct DESC
      LIMIT 20`,
    [scopeType, scopeId],
  );
  return rows.map((r) => ({
    period: r.period,
    cap_cents: Number(r.cap_cents),
    threshold_pct: r.threshold_pct,
    spent_cents: Number(r.spent_cents),
    created_at: new Date(r.created_at).toISOString(),
  }));
}
