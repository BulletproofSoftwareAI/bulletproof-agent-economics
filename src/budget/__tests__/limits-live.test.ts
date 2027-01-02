// =============================================================================
// Limits and alerts against a real Postgres: locking, the primary key of
// budget_alerts and settlement inside the cost row's transaction.
// Runs only when TEST_DATABASE_URL is set (a disposable server). Everything
// happens in a new schema, which is removed afterwards.
// =============================================================================

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const MIGRATIONS_DIR = join(resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..'), 'migrations');
const LIVE_DB = process.env.TEST_DATABASE_URL;

vi.mock('../../redis.js', () => {
  const pipeline: Record<string, unknown> = { exec: async () => [] };
  for (const op of ['incrby', 'eval', 'expire', 'zadd', 'publish']) pipeline[op] = () => pipeline;
  return { getRedis: () => ({ pipeline: () => pipeline, mget: async () => [null, null] }) };
});
vi.mock('../../metering/event-router-emitter.js', () => ({
  emitCostRecorded: vi.fn(async () => {}),
  emitBudgetAlert: vi.fn(async () => {}),
}));

describe.skipIf(!LIVE_DB)('limits per agent, live Postgres (env-gated)', () => {
  const schema = `limits_test_${randomBytes(6).toString('hex')}`;
  let admin: pg.Client;
  let limit: typeof import('../agent-limit.js');
  let alerts: typeof import('../budget-alerts.js');
  let database: typeof import('../../database.js');
  let engine: InstanceType<typeof import('../../metering/metering-engine.js').MeteringEngine>;

  const CENT = 1_000_000;
  /** Sonnet, 5,000 input tokens: one cent. */
  const event = (agent: string, over: Record<string, unknown> = {}) => ({
    event_type: 'llm_call' as const, agent_id: agent, session_id: 's', project_id: 'p', model: 'm',
    input_tokens: 5000, output_tokens: 0, latency_ms: 1, routed_tier: 'sonnet' as const, ...over,
  });

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: LIVE_DB });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema}`);
    for (const f of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      await admin.query(sql);
      if (f >= '014') await admin.query(sql); // idempotent
    }
    const url = new URL(LIVE_DB!);
    // A stricter default than usual: limits and alerts must not depend on it.
    url.searchParams.set('options', `-c search_path=${schema} -c default_transaction_isolation=repeatable\\ read`);
    process.env.DATABASE_URL = url.toString();
    database = await import('../../database.js');
    limit = await import('../agent-limit.js');
    alerts = await import('../budget-alerts.js');
    engine = new (await import('../../metering/metering-engine.js')).MeteringEngine();
  });

  afterAll(async () => {
    await database?.getPool().end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('40 requests at the same time cannot pass a limit of 10 calls', async () => {
    await limit.setAgentLimit('a', 10, 'test');
    const results = await Promise.all(Array.from({ length: 40 }, () => limit.reserveAgentCost('a', CENT)));
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect(await limit.getAgentLimit('a')).toMatchObject({ cap_cents: 10, spent_cents: 0, reserved_cents: 10 });
  });

  it('a cost event turns its reservation into spend, and another agent cannot settle it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await limit.setAgentLimit('b', 2, 'test');
    const { reservation_id } = await limit.reserveAgentCost('b', 2 * CENT);
    await engine.recordCostEvent(event('other', { reservation_id }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect((await limit.reserveAgentCost('b', CENT)).allowed).toBe(false);
    await engine.recordCostEvent(event('b', { reservation_id })); // it cost one cent, not two
    expect(await limit.getAgentLimit('b')).toMatchObject({ spent_cents: 1, reserved_cents: 0, pct_used: 50 });
    expect((await limit.reserveAgentCost('b', CENT)).allowed).toBe(true);
    expect((await limit.reserveAgentCost('b', 1)).allowed).toBe(false);
    warn.mockRestore();
  });

  it('a reservation stops counting when it expires or is released', async () => {
    await limit.setAgentLimit('c', 1, 'test');
    const first = await limit.reserveAgentCost('c', CENT);
    expect((await limit.reserveAgentCost('c', CENT)).allowed).toBe(false);
    expect(await limit.releaseReservation(first.reservation_id!, 'c')).toBe(true);
    await limit.reserveAgentCost('c', CENT);
    await admin.query(`UPDATE agent_cost_reservations SET expires_at = NOW() - INTERVAL '1 second' WHERE agent_id = 'c'`);
    expect((await limit.reserveAgentCost('c', CENT)).allowed).toBe(true);
  });

  it('a removed limit no longer applies, and can be set again', async () => {
    await limit.setAgentLimit('d', 1, 'test');
    expect(await limit.removeAgentLimit('d')).toBe(true);
    expect(await limit.removeAgentLimit('d')).toBe(false);
    expect(await limit.reserveAgentCost('d', 50 * CENT)).toMatchObject({ allowed: true, limit: null });
    await limit.setAgentLimit('d', 1, 'test');
    expect((await limit.reserveAgentCost('d', 50 * CENT)).allowed).toBe(false);
  });

  it('of requests at the same time one gets each alert', async () => {
    const claims = await Promise.all(
      Array.from({ length: 20 }, () => alerts.claimBudgetAlerts('agent', 'a', '2026-12', 10, 9, [60, 80, 90])));
    expect(claims.flat().sort()).toEqual([60, 80, 90]);
    expect(await alerts.claimBudgetAlerts('agent', 'a', '2026-12', 11, 9, [60])).toEqual([60]);
    expect(await alerts.listBudgetAlerts('agent', 'a')).toHaveLength(4);
  });
});
