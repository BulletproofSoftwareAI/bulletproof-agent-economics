// =============================================================================
// src/budget/budget-state.ts — Redis-backed budget tracking
// Atomic operations for concurrent budget checks.
// =============================================================================

import { query } from '../database.js';
import { getRedis } from '../redis.js';

/** The current month (YYYY-MM) as the ledger has it: in the time zone of the database session. */
export async function currentMonth(): Promise<string> {
  const { rows } = await query<{ month: string }>(`SELECT to_char(NOW(), 'YYYY-MM') AS month`);
  return rows[0].month;
}

/**
 * Redis key for a project's spend in one calendar month (YYYY-MM).
 * Project caps are monthly, like the cost_ledger the dashboard reads; one key
 * per month means a new month starts at 0. The key used to be a single
 * lifetime counter with no TTL and no reset.
 */
export function projectSpendKey(projectId: string, month: string): string {
  return `budget:project:${projectId}:${month}:spent_cents`;
}

/** Monthly spend keys outlive their month by about a month, then expire. */
export const PROJECT_SPEND_TTL_SECONDS = 62 * 86400;

/**
 * Key beside a `...:spent_cents` key for the part of a cent not counted there
 * yet, in micro-cents (1 cent = 1,000,000) and always less than one cent. The
 * `spent_cents` keys stay in cents, so a counter that is already running means
 * the same as before.
 */
export function spendRestKey(spentKey: string): string {
  return `${spentKey.replace(/:spent_cents$/, '')}:spent_rest_microcents`;
}

/**
 * Add an exact cost to the rest and move every full cent to the spend, as one
 * step. Lua that the Redis server runs; amounts are passed as ARGV, never put
 * into the script. ARGV: micro-cents to add, TTL in seconds for both keys.
 */
export const ADD_SPEND_SCRIPT = `
  local rest = tonumber(redis.call('GET', KEYS[2]) or '0') + tonumber(ARGV[1])
  local cents = math.floor(rest / 1000000)
  redis.call('INCRBY', KEYS[1], string.format('%.0f', cents))
  redis.call('SET', KEYS[2], string.format('%.0f', rest - cents * 1000000))
  redis.call('EXPIRE', KEYS[1], ARGV[2])
  redis.call('EXPIRE', KEYS[2], ARGV[2])
`;

/** Clear both keys as one step: an event counts wholly before the reset or wholly after it. ARGV: TTL in seconds. */
export const RESET_SPEND_SCRIPT = `
  redis.call('SET', KEYS[1], '0', 'EX', ARGV[1])
  redis.call('DEL', KEYS[2])
`;

export interface BudgetSnapshot {
  spent_cents: number;
  cap_cents: number;
  pct_used: number;
}

/**
 * Get current budget state for a project from Redis.
 */
export async function getProjectBudget(projectId: string): Promise<BudgetSnapshot> {
  const redis = getRedis();
  const [spentRaw, capRaw] = await redis.mget(
    projectSpendKey(projectId, await currentMonth()),
    `budget:project:${projectId}:cap_cents`,
  );
  const spent = parseInt(spentRaw ?? '0', 10);
  const cap = parseInt(capRaw ?? '0', 10);
  const pct = cap > 0 ? Math.floor((spent * 100) / cap) : 0;
  return { spent_cents: spent, cap_cents: cap, pct_used: pct };
}

/**
 * Get current budget state for an agent session from Redis.
 */
export async function getAgentSessionBudget(
  agentId: string,
  sessionId: string,
): Promise<BudgetSnapshot> {
  const redis = getRedis();
  const [spentRaw, capRaw] = await redis.mget(
    `budget:agent:${agentId}:session:${sessionId}:spent_cents`,
    `budget:agent:${agentId}:session:${sessionId}:cap_cents`,
  );
  const spent = parseInt(spentRaw ?? '0', 10);
  const cap = parseInt(capRaw ?? '0', 10);
  const pct = cap > 0 ? Math.floor((spent * 100) / cap) : 0;
  return { spent_cents: spent, cap_cents: cap, pct_used: pct };
}

/**
 * Set budget cap for a project in Redis.
 */
export async function setProjectBudgetCap(
  projectId: string,
  capCents: number,
): Promise<void> {
  const redis = getRedis();
  await redis.set(`budget:project:${projectId}:cap_cents`, capCents.toString());
}

/**
 * Set budget cap for an agent session in Redis.
 */
export async function setAgentSessionBudgetCap(
  agentId: string,
  sessionId: string,
  capCents: number,
): Promise<void> {
  const redis = getRedis();
  await redis.set(
    `budget:agent:${agentId}:session:${sessionId}:cap_cents`,
    capCents.toString(),
  );
}

/**
 * Reset the current month's budget spend for a project. Month boundaries need
 * no reset: each month has its own key (projectSpendKey).
 */
export async function resetProjectBudgetSpend(projectId: string): Promise<void> {
  const spent = projectSpendKey(projectId, await currentMonth());
  await getRedis().eval(RESET_SPEND_SCRIPT, 2, spent, spendRestKey(spent), PROJECT_SPEND_TTL_SECONDS);
}

/**
 * Atomic increment and check via Lua script to prevent race conditions.
 * Returns the new budget snapshot after increment.
 *
 * Note: redis.eval is used here specifically for executing a Lua script
 * on the Redis server — this is standard Redis Lua scripting, not
 * JavaScript code evaluation.
 */
export async function atomicIncrementAndCheck(
  spentKey: string,
  capKey: string,
  incrementCents: number,
): Promise<BudgetSnapshot> {
  const redis = getRedis();

  // Redis Lua script for atomic check-and-increment
  const luaScript = `
    local spent_key = KEYS[1]
    local cap_key = KEYS[2]
    local increment = tonumber(ARGV[1])

    local current_spent = tonumber(redis.call('GET', spent_key) or '0')
    local cap = tonumber(redis.call('GET', cap_key) or '0')

    local new_spent = current_spent + increment
    redis.call('SET', spent_key, tostring(new_spent))

    local pct = 0
    if cap > 0 then
      pct = math.floor((new_spent * 100) / cap)
    end

    return {new_spent, cap, pct}
  `;

  // Redis eval executes a Lua script server-side (not JS eval)
  const result = (await redis.eval(
    luaScript,
    2,
    spentKey,
    capKey,
    incrementCents.toString(),
  )) as number[];

  return {
    spent_cents: result[0],
    cap_cents: result[1],
    pct_used: result[2],
  };
}
