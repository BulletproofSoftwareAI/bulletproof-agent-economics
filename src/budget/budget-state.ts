// =============================================================================
// src/budget/budget-state.ts — Redis-backed budget tracking
// Atomic operations for concurrent budget checks.
// =============================================================================

import { getRedis } from '../redis.js';

/**
 * Redis key for a project's spend in the current calendar month (UTC).
 * Project caps are monthly, like the cost_ledger the dashboard reads; one key
 * per month means a new month starts at 0. The key used to be a single
 * lifetime counter with no TTL and no reset.
 */
export function projectSpendKey(projectId: string, now: Date = new Date()): string {
  const month = now.toISOString().slice(0, 7); // YYYY-MM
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
    projectSpendKey(projectId),
    `budget:project:${projectId}:cap_cents`,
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
 * Reset the current month's budget spend for a project. Month boundaries need
 * no reset: each month has its own key (projectSpendKey).
 */
export async function resetProjectBudgetSpend(projectId: string): Promise<void> {
  const spent = projectSpendKey(projectId);
  await getRedis().eval(RESET_SPEND_SCRIPT, 2, spent, spendRestKey(spent), PROJECT_SPEND_TTL_SECONDS);
}
