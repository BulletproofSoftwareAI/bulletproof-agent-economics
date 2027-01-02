// =============================================================================
// src/budget/agent-limit.ts — monthly limit per agent, checked before the call
// A caller reserves the estimated cost of a call first. The reservation is
// refused when it would take the agent over its limit. Limit, spend and
// reservations are all read from Postgres: a lost Redis key can never look like
// "no limit", and any failed read throws, which the route answers with a refusal.
// =============================================================================

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { query, transaction } from '../database.js';

const MICROCENTS_PER_CENT = 1_000_000n;

/** A reservation nobody settles stops counting after this time. */
export const RESERVATION_TTL_MINUTES = 60;

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export interface AgentLimitStatus {
  /** Month of the figures, YYYY-MM. */
  period: string;
  cap_cents: number;
  /** Recorded cost this month, rounded down. */
  spent_cents: number;
  /** Estimated cost of calls not reported yet, rounded up. */
  reserved_cents: number;
  pct_used: number;
}

export interface AgentReservation {
  allowed: boolean;
  /** Set when a limit applies and the call is allowed. */
  reservation_id: string | null;
  expires_at: string | null;
  /** The figures before this reservation; null when the agent has no limit. */
  limit: AgentLimitStatus | null;
}

interface LimitRow {
  period: string;
  cap_cents: string;
  spent_microcents: string;
  reserved_microcents: string;
}

// One statement, so that a cost event committed meanwhile is seen wholly (its
// cost counted, its reservation settled) or not at all.
const LIMIT_SQL = `
  SELECT to_char(date_trunc('month', NOW()), 'YYYY-MM') AS period,
         bc.cap_cents::text AS cap_cents,
         COALESCE((
           SELECT SUM(cl.total_cost_cents::numeric * 1000000 + cl.cost_rest_microcents)
             FROM cost_ledger cl
            WHERE cl.scope_type = 'agent' AND cl.scope_id = bc.scope_id
              AND cl.period_start = date_trunc('month', NOW())
         ), 0)::text AS spent_microcents,
         COALESCE((
           SELECT SUM(r.reserved_microcents)
             FROM agent_cost_reservations r
            WHERE r.agent_id = bc.scope_id AND r.settled_at IS NULL AND r.expires_at > NOW()
         ), 0)::text AS reserved_microcents
    FROM budget_configs bc
   WHERE bc.scope_type = 'agent' AND bc.scope_id = $1 AND bc.enabled`;

function toStatus(row: LimitRow): AgentLimitStatus {
  const cap = BigInt(row.cap_cents);
  const spent = BigInt(row.spent_microcents) / MICROCENTS_PER_CENT;
  const reserved = (BigInt(row.reserved_microcents) + MICROCENTS_PER_CENT - 1n) / MICROCENTS_PER_CENT;
  return {
    period: row.period,
    cap_cents: Number(cap),
    spent_cents: Number(spent),
    reserved_cents: Number(reserved),
    pct_used: Number((spent * 100n) / cap),
  };
}

/** The agent's limit with this month's figures, or null when it has none. */
export async function getAgentLimit(agentId: string): Promise<AgentLimitStatus | null> {
  const { rows } = await query<LimitRow>(LIMIT_SQL, [agentId]);
  return rows[0] ? toStatus(rows[0]) : null;
}

export async function setAgentLimit(agentId: string, capCents: number, createdBy: string): Promise<void> {
  await query(
    `INSERT INTO budget_configs (scope_type, scope_id, cap_cents, created_by)
     VALUES ('agent', $1, $2, $3)
     ON CONFLICT (scope_type, scope_id)
     DO UPDATE SET cap_cents = $2, enabled = TRUE, updated_at = NOW()`,
    [agentId, capCents, createdBy],
  );
}

/** Switch the limit off. False when the agent had none. */
export async function removeAgentLimit(agentId: string): Promise<boolean> {
  const result = await query(
    `UPDATE budget_configs SET enabled = FALSE, updated_at = NOW()
      WHERE scope_type = 'agent' AND scope_id = $1 AND enabled`,
    [agentId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Ask for a call of an estimated cost. The lock on the limit's row makes
 * requests for the same agent wait for each other, so each one sees the
 * reservations before it and two can never share the last part of a limit.
 */
export async function reserveAgentCost(agentId: string, estimateMicroCents: number): Promise<AgentReservation> {
  const estimate = BigInt(Math.ceil(estimateMicroCents));
  return transaction(async (client: pg.PoolClient) => {
    // After the lock, LIMIT_SQL must see what the request before committed. That
    // holds at this level only, so it does not depend on the server's default.
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await client.query(
      `SELECT 1 FROM budget_configs
        WHERE scope_type = 'agent' AND scope_id = $1 AND enabled FOR UPDATE`,
      [agentId],
    );
    const { rows } = await client.query<LimitRow>(LIMIT_SQL, [agentId]);
    const row = rows[0];
    if (!row) return { allowed: true, reservation_id: null, expires_at: null, limit: null };

    const limit = toStatus(row);
    const committed = BigInt(row.spent_microcents) + BigInt(row.reserved_microcents);
    if (committed + estimate > BigInt(row.cap_cents) * MICROCENTS_PER_CENT) {
      return { allowed: false, reservation_id: null, expires_at: null, limit };
    }
    const reservationId = randomUUID();
    const inserted = await client.query<{ expires_at: Date }>(
      `INSERT INTO agent_cost_reservations (reservation_id, agent_id, reserved_microcents, expires_at)
       VALUES ($1, $2, $3, NOW() + make_interval(mins => $4))
       RETURNING expires_at`,
      [reservationId, agentId, estimate.toString(), RESERVATION_TTL_MINUTES],
    );
    return {
      allowed: true,
      reservation_id: reservationId,
      expires_at: new Date(inserted.rows[0].expires_at).toISOString(),
      limit,
    };
  });
}

const SETTLE_SQL = `
  UPDATE agent_cost_reservations SET settled_at = NOW()
   WHERE reservation_id = $1 AND agent_id = $2 AND settled_at IS NULL`;

/**
 * Close a reservation inside the transaction that records the call's cost.
 * False when there is no open one with this id for this agent.
 */
export async function settleReservation(
  client: pg.PoolClient,
  reservationId: string,
  agentId: string,
): Promise<boolean> {
  return ((await client.query(SETTLE_SQL, [reservationId, agentId])).rowCount ?? 0) > 0;
}

/** Close the reservation of a call that did not happen. False when none was open. */
export async function releaseReservation(reservationId: string, agentId: string): Promise<boolean> {
  return ((await query(SETTLE_SQL, [reservationId, agentId])).rowCount ?? 0) > 0;
}
