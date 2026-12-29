// =============================================================================
// month-boundary.test.ts — one month for each event: in the ledger, the Redis
// spend, the project page and chargeback, and in rows an earlier version wrote.
// Runs only when both TEST_DATABASE_URL (with every migration applied) and
// TEST_REDIS_URL are set. Use disposable servers: it leaves its rows and keys there,
// and a schema (month_test_...) with only the clock of the test: a NOW() that the
// search path finds first.
// =============================================================================

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import pg from 'pg';

const LIVE_DB = process.env.TEST_DATABASE_URL;
const LIVE_REDIS = process.env.TEST_REDIS_URL;

/** The ledger statement of version 1.1.8. */
const OLD_WRITER = `
  INSERT INTO cost_ledger (
    scope_type, scope_id, parent_scope_id,
    total_cost_cents, total_input_tokens, total_output_tokens,
    total_cache_read_tokens, total_events, budget_spent_cents,
    period_start, updated_at
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $4, date_trunc('month', NOW()), NOW())
  ON CONFLICT (scope_type, scope_id, period_start)
  DO UPDATE SET
    total_cost_cents = cost_ledger.total_cost_cents + $4,
    total_input_tokens = cost_ledger.total_input_tokens + $5,
    total_output_tokens = cost_ledger.total_output_tokens + $6,
    total_cache_read_tokens = cost_ledger.total_cache_read_tokens + $7,
    total_events = cost_ledger.total_events + 1,
    budget_spent_cents = cost_ledger.budget_spent_cents + $4,
    updated_at = NOW()`;

describe.skipIf(!LIVE_DB || !LIVE_REDIS).each([
  ['UTC', '2026-11-01T00:00:00Z'],
  ['America/New_York', '2026-11-01T04:00:00Z'],
  ['Asia/Tokyo', '2026-10-31T15:00:00Z'],
])('the month of an event, database session in %s (env-gated)', (zone, november) => {
  const id = randomBytes(6).toString('hex');
  const schema = `month_test_${id}`;
  const at = (seconds: number) => new Date(Date.parse(november) + seconds * 1000);
  let admin: pg.Client;
  let metering: typeof import('../metering-engine.js');
  let redisModule: typeof import('../../redis.js');
  let database: typeof import('../../database.js');
  let config: typeof import('../../config.js').config;
  let app: express.Express;

  /** Sets the time of the database and of the service. */
  const setTime = async (now: Date) => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    await admin.query('UPDATE test_clock SET t = $1', [now]);
  };
  /** Haiku, 20,000 in = 2 cents. */
  const call = (project: string) => ({
    event_type: 'llm_call' as const, agent_id: `a-${id}`, session_id: `s-${id}`, project_id: project,
    model: 'small', input_tokens: 20_000, output_tokens: 0, latency_ms: 1, routed_tier: 'haiku' as const,
  });
  const get = async (path: string) => {
    const token = jwt.sign({ sub: 'v', role: 'viewer' }, config.jwtSecret, {
      algorithm: 'HS256', issuer: config.jwtIssuer, expiresIn: 600,
    });
    const res = await request(app).get(path).set('Authorization', `Bearer ${token}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const cents = async (month: string, last: number, project: string) =>
    (await get(`/economics/chargeback?start=${month}-01&end=${month}-${last}`)).line_items
      .find((l: { scope_id: string }) => l.scope_id === project)?.total_cost_cents ?? 0;
  /** What each place has for a project: cents per month, and the project page as of now. */
  const places = async (project: string) => {
    const ledger = await database.query(
      `SELECT to_char(period_start, 'YYYY-MM-DD HH24:MI') AS month, total_cost_cents::int AS cents
         FROM cost_ledger WHERE scope_type = 'project' AND scope_id = $1 ORDER BY 1`, [project]);
    const redis = redisModule.getRedis();
    const prefix = redis.options.keyPrefix ?? '';
    const keys = (await redis.keys(`${prefix}budget:project:${project}:*:spent_cents`)).map((k) => k.slice(prefix.length)).sort();
    const page = await get(`/economics/projects/${project}`);
    return {
      ledger: Object.fromEntries(ledger.rows.map((r) => [r.month, r.cents])),
      redis: Object.fromEntries(await Promise.all(keys.map(async (k) => [k.split(':')[3], Number(await redis.get(k))]))),
      chargeback: { '2026-10': await cents('2026-10', 31, project), '2026-11': await cents('2026-11', 30, project) },
      page: [Number(page.ledger?.total_cost_cents ?? 0), Number(page.agent_breakdown[0]?.total_cost_cents ?? 0), page.budget.spent_cents],
    };
  };

  beforeAll(async () => {
    const url = new URL(LIVE_DB!);
    url.searchParams.set('options', `-c search_path=${schema},public,pg_catalog -c timezone=${zone}`);
    admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query('CREATE TABLE test_clock AS SELECT pg_catalog.now() AS t');
    await admin.query(`CREATE FUNCTION ${schema}.now() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT t FROM ${schema}.test_clock'`);

    vi.resetModules();
    process.env.DATABASE_URL = url.toString();
    process.env.REDIS_URL = LIVE_REDIS;
    ({ config } = await import('../../config.js'));
    metering = await import('../metering-engine.js');
    redisModule = await import('../../redis.js');
    database = await import('../../database.js');
    app = express();
    for (const route of ['chargeback', 'projects']) {
      app.use('/economics', (await import(`../../api/routes/${route}.ts`)).default);
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await redisModule?.closeRedis();
    await database?.getPool().end();
    await admin?.end();
  });

  it('is the same in every place, just before and just after the month begins', async () => {
    const project = `p-${id}`;
    const engine = new metering.MeteringEngine();
    await setTime(at(-1));
    await engine.recordCostEvent(call(project));
    expect(await places(project)).toEqual({
      ledger: { '2026-10-01 00:00': 2 }, redis: { '2026-10': 2 }, chargeback: { '2026-10': 2, '2026-11': 0 }, page: [2, 2, 2],
    });
    await setTime(at(1));
    expect((await places(project)).page).toEqual([0, 0, 0]); // a new month
    await engine.recordCostEvent(call(project));
    await engine.recordCostEvent(call(project));
    expect(await places(project)).toEqual({
      ledger: { '2026-10-01 00:00': 2, '2026-11-01 00:00': 4 }, redis: { '2026-10': 2, '2026-11': 4 },
      chargeback: { '2026-10': 2, '2026-11': 4 }, page: [4, 4, 4],
    });
  });

  it('is that of the event when it is stored after the month has ended', async () => {
    const project = `late-${id}`;
    await setTime(at(1)); // the database is there already
    vi.setSystemTime(at(-1));
    const stored = new metering.MeteringEngine().recordCostEvent(call(project)); // has its time now
    vi.setSystemTime(at(1));
    await stored;
    expect(await places(project)).toEqual({
      ledger: { '2026-10-01 00:00': 2 }, redis: { '2026-10': 2 }, chargeback: { '2026-10': 2, '2026-11': 0 }, page: [0, 0, 0],
    });
  });

  it('continues the row and the counter of an earlier version, and that version goes on with them', async () => {
    const project = `old-${id}`;
    const old = () => database.query(OLD_WRITER, ['project', project, null, 7, 1, 1, 0]);
    await setTime(at(-86400));
    await old();
    await redisModule.getRedis().set(`budget:project:${project}:2026-10:spent_cents`, '7');
    await new metering.MeteringEngine().recordCostEvent(call(project));
    await old(); // after going back
    const { ledger, redis } = await places(project);
    expect({ ledger, redis }).toEqual({ ledger: { '2026-10-01 00:00': 16 }, redis: { '2026-10': 9 } });
  });
});
