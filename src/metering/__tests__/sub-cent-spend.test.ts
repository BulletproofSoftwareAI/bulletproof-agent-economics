// =============================================================================
// sub-cent-spend.test.ts — many calls under one cent add up in the ledger, the
// budget spend and the reports; figures from before migration 011 keep their value.
//   1. Static (always runs): no query adds up the floored cost_cents.
//   2. Live (guarded): runs only when both TEST_DATABASE_URL and TEST_REDIS_URL are
//      set (disposable servers). Everything happens in a new schema and under
//      random ids. The schema and the keys are removed afterwards.
// =============================================================================

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import pg from 'pg';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const MIGRATIONS_DIR = join(ROOT, 'migrations');
const MIGRATION_011 = '011_ledger_microcents_rest.sql';

describe('sums of cost', () => {
  it('no query in src adds up the floored cost_cents', () => {
    const wrong = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf-8' })
      .filter((f) => f.endsWith('.ts') && !/dashboard|__tests__|node_modules/.test(f))
      .filter((f) => /SUM\(\s*(\w+\.)?cost_cents/i.test(readFileSync(join(ROOT, 'src', f), 'utf-8')));
    expect(wrong).toEqual([]);
  });

  it('neither does the daily summary, as the last migration defines it', () => {
    const last = readdirSync(MIGRATIONS_DIR).sort().map((f) => readFileSync(join(MIGRATIONS_DIR, f), 'utf-8'))
      .filter((sql) => /CREATE MATERIALIZED VIEW[\w\s]* daily_cost_summary/i.test(sql)).at(-1);
    expect(last).toMatch(/SUM\(\s*cost_microcents/i);
    expect(last).not.toMatch(/SUM\(\s*cost_cents/i);
  });
});

const LIVE_DB = process.env.TEST_DATABASE_URL;
const LIVE_REDIS = process.env.TEST_REDIS_URL;

describe.skipIf(!LIVE_DB || !LIVE_REDIS)('calls under one cent, live Postgres and Redis (env-gated)', () => {
  const id = randomBytes(6).toString('hex');
  const schema = `subcent_test_${id}`;
  const project = `p-${id}`;
  let admin: pg.Client;
  let metering: typeof import('../metering-engine.js');
  let budget: typeof import('../../budget/budget-state.js');
  let redisModule: typeof import('../../redis.js');
  let database: typeof import('../../database.js');
  let app: express.Express;
  let token: string;

  /** Haiku, 750 in + 360 out = 255,000 micro-cents = 0.255 cents. */
  const call = (over: Record<string, unknown> = {}) => ({
    event_type: 'llm_call' as const, agent_id: `a-${id}`, session_id: `s-${id}`, project_id: project,
    feature_id: `f-${id}`, model: 'small', input_tokens: 750, output_tokens: 360, latency_ms: 1,
    routed_tier: 'haiku' as const, ...over,
  });
  const record = async (n: number, over: Record<string, unknown> = {}) => {
    const engine = new metering.MeteringEngine();
    for (let i = 0; i < n; i += 10) { // ten at a time: concurrent updates of the same rows and keys
      await Promise.all(Array.from({ length: Math.min(10, n - i) }, () => engine.recordCostEvent(call(over))));
    }
  };
  const ledger = async (scope: string, scopeId: string) =>
    (await admin.query(
      `SELECT total_cost_cents::text AS total, budget_spent_cents::text AS spent, total_events AS events,
              to_jsonb(cost_ledger) ->> 'cost_rest_microcents' AS rest
         FROM cost_ledger WHERE scope_type = $1 AND scope_id = $2`, [scope, scopeId])).rows[0];
  const get = async (path: string) => {
    const res = await request(app).get(path).set('Authorization', `Bearer ${token}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res;
  };

  beforeAll(async () => {
    const url = new URL(LIVE_DB!);
    admin = new pg.Client({ connectionString: LIVE_DB });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema}`);
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files.filter((name) => name < '011')) await admin.query(readFileSync(join(MIGRATIONS_DIR, f), 'utf-8'));

    url.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    process.env.REDIS_URL = LIVE_REDIS;
    const { config } = await import('../../config.js');
    metering = await import('../metering-engine.js');
    budget = await import('../../budget/budget-state.js');
    redisModule = await import('../../redis.js');
    database = await import('../../database.js');

    // The state an older version left behind: whole cents in the ledger and in Redis.
    await admin.query(
      `INSERT INTO cost_ledger (scope_type, scope_id, total_cost_cents, total_events, budget_spent_cents, period_start)
       VALUES ('project', $1, 500, 9, 500, date_trunc('month', NOW()))`, [project]);
    await redisModule.getRedis().set(budget.projectSpendKey(project), '500');
    await budget.setProjectBudgetCap(project, 1000);

    for (const f of files.filter((name) => name >= '011')) {
      const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      await admin.query(sql);
      await admin.query(sql); // idempotent
    }

    app = express();
    for (const route of ['chargeback', 'agents', 'projects', 'trends', 'live']) {
      app.use('/economics', (await import(`../../api/routes/${route}.ts`)).default);
    }
    token = jwt.sign({ sub: 'v', role: 'viewer' }, config.jwtSecret, {
      algorithm: 'HS256', issuer: config.jwtIssuer, expiresIn: 600,
    });
  });

  afterAll(async () => {
    const redis = redisModule?.getRedis();
    if (redis) {
      const prefix = redis.options.keyPrefix ?? '';
      const mine = (await redis.keys(`${prefix}*${id}*`)).map((k) => k.slice(prefix.length));
      if (mine.length) await redis.del(...mine);
      await redisModule.closeRedis();
    }
    await database?.getPool().end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('the upgrade leaves older figures as they were', async () => {
    expect(await ledger('project', project)).toMatchObject({ total: '500', spent: '500', events: 9 });
    expect(await budget.getProjectBudget(project)).toEqual({ spent_cents: 500, cap_cents: 1000, pct_used: 50 });
  });

  it('200 calls of 0.255 cents add 51 cents to the older figures', async () => {
    await record(199);
    // 50.745 cents: rounded down, and the rest is kept
    expect(await ledger('project', project)).toMatchObject({ total: '550', spent: '550', rest: '745000' });
    await record(1);
    expect(await ledger('project', project)).toEqual({ total: '551', spent: '551', events: 209, rest: '0' });
    for (const [scope, scopeId] of [['agent', `a-${id}`], ['session', `s-${id}`], ['feature', `f-${id}`]]) {
      expect(await ledger(scope, scopeId), scope).toEqual({ total: '51', spent: '51', events: 200, rest: '0' });
    }
    expect(await budget.getProjectBudget(project)).toEqual({ spent_cents: 551, cap_cents: 1000, pct_used: 55 });
    const key = budget.projectSpendKey(project);
    expect(await redisModule.getRedis().ttl(key)).toBeGreaterThan(31 * 86400);
  });

  it('every report gives the 51 cents, in cents and under the same names', async () => {
    const report = (await get('/economics/chargeback')).body;
    expect(report.line_items).toHaveLength(1);
    expect(report.line_items[0]).toMatchObject({ total_cost_cents: 51, total_events: 200, model_breakdown: { small: 51 } });
    expect(report.summary.total_cost_cents).toBe(51);
    expect((await get('/economics/chargeback/export')).body[0])
      .toMatchObject({ cost_cents: '51', cost_microcents: '51000000', report_total_cost_cents: '51' });
    expect((await get('/economics/chargeback/export?format=csv')).text).toMatch(/"small","51","200",.*"51000000","51"$/);
    expect((await get(`/economics/agents/a-${id}/session`)).body.total_cost_cents).toBe('51');
    expect((await get(`/economics/projects/${project}`)).body.agent_breakdown[0].total_cost_cents).toBe('51');
    expect((await get('/economics/trends')).body.history[0].cost_cents).toBe(51);
    expect((await get('/economics/live')).body.cost_rate_cents_per_hour).toBe(51 * 4); // 15-minute window
    expect((await new metering.MeteringEngine().getAgentSessionCost(`a-${id}`, `s-${id}`)).total_cost_cents).toBe(51);
    const { generateReport } = await import('../../chargeback/report-generator.js');
    const today = new Date().toISOString().slice(0, 10);
    const stored = await generateReport(today, today, 'project');
    expect(stored.line_items[0]).toMatchObject({ total_cost_cents: 51, model_breakdown: { small: 51 } });
    expect(stored.summary.total_cost_cents).toBe(51);
    const { computeROI } = await import('../../chargeback/roi-calculator.js');
    expect((await computeROI(`f-${id}`, project, 1)).ai_cost_cents).toBe(51);
    await admin.query('REFRESH MATERIALIZED VIEW daily_cost_summary');
    expect((await admin.query('SELECT total_cost_cents, total_cost_microcents, event_count FROM daily_cost_summary')).rows)
      .toEqual([{ total_cost_cents: '51', total_cost_microcents: '51000000', event_count: '200' }]);
  });

  it('stores the ROI of a feature that cost one cent', async () => {
    const roi = { project_id: `${project}-roi`, feature_id: `g-${id}`, agent_id: `g-${id}` };
    await record(4, roi); // 1.02 cents
    const { computeROI, getProjectROI } = await import('../../chargeback/roi-calculator.js');
    expect((await computeROI(roi.feature_id, roi.project_id, 1)).roi_ratio).toBe(58_823.5294); // 60000 / 1.02
    expect((await getProjectROI(roi.project_id))[0]).toMatchObject({ ai_cost_cents: 1, roi_ratio: 58_823.5294 });
    await computeROI(roi.feature_id, roi.project_id, 99_999.9); // the most story points the table holds
    await admin.query('DELETE FROM cost_events WHERE feature_id = $1', [roi.feature_id]);
  });

  it('an event counts in the month of its own UTC time, whatever the time zone of the database session', async () => {
    const late = { project_id: `${project}-late`, agent_id: `late-${id}` };
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-31T23:59:59Z') });
    try {
      await record(1, late);
    } finally {
      vi.useRealTimers();
    }
    const { rows } = await admin.query(
      `SELECT period_start FROM cost_ledger WHERE scope_type = 'project' AND scope_id = $1`, [late.project_id]);
    expect(rows.map((r) => r.period_start.toISOString())).toEqual(['2026-01-01T00:00:00.000Z']);
    await admin.query('DELETE FROM cost_events WHERE project_id = $1', [late.project_id]);
  });

  it('migration 014 moves the months of a database in another time zone to UTC, once', async () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '014_ledger_period_utc.sql'), 'utf-8');
    const periods = async () => (await admin.query(
      `SELECT total_cost_cents, period_start FROM cost_ledger WHERE scope_id = $1 ORDER BY period_start`, [`tz-${id}`],
    )).rows.map((r) => [r.total_cost_cents, r.period_start.toISOString()]);
    for (const [zone, start] of [['America/New_York', '2026-10-01 00:00-04'], ['Asia/Tokyo', '2026-11-01 00:00+09'], ['UTC', '2026-12-01 00:00Z']]) {
      await admin.query(
        `INSERT INTO cost_ledger (scope_type, scope_id, total_cost_cents, period_start) VALUES ('project', $1, 7, $2)`,
        [`tz-${id}`, start]);
      try {
        await admin.query(`SET TIME ZONE '${zone}'`);
        await admin.query(sql);
        await admin.query(sql);
      } finally {
        await admin.query('RESET TIME ZONE');
      }
    }
    expect(await periods()).toEqual([
      ['7', '2026-10-01T00:00:00.000Z'], ['7', '2026-11-01T00:00:00.000Z'], ['7', '2026-12-01T00:00:00.000Z'],
    ]);
  });

  it('the total of a report is rounded once, not once per line', async () => {
    for (const n of [1, 2, 3]) await record(3, { project_id: `${project}-${n}`, agent_id: `b-${id}` }); // 3 x 0.765 cents
    const report = (await get('/economics/chargeback')).body;
    const lines = report.line_items.map((l: { total_cost_cents: number }) => l.total_cost_cents);
    expect(lines).toEqual([51, 0, 0, 0]);
    expect(report.summary.total_cost_cents).toBe(53); // 51 + 2.295
    const rows = (await get('/economics/chargeback/export')).body;
    expect(rows.map((r: Record<string, string>) => [r.cost_cents, r.cost_microcents, r.report_total_cost_cents]))
      .toEqual([['51', '51000000', '53'], ['0', '765000', '53'], ['0', '765000', '53'], ['0', '765000', '53']]);
  });

  it('holds the largest cost an event can have, and the next small one', async () => {
    const big = { project_id: `${project}-big`, agent_id: `c-${id}`, session_id: `t-${id}` };
    await record(2, { ...big, routed_tier: 'veo', input_tokens: 53_687_091, output_tokens: 0 });
    await record(4, big);
    const cents = 2 * 53_687_091 * 40 + 1; // 4 x 0.255 = 1.02
    expect(await ledger('project', big.project_id)).toMatchObject({ total: String(cents), rest: '20000' });
    expect((await budget.getProjectBudget(big.project_id)).spent_cents).toBe(cents);
  });

  // One after the other. At the same time is not supported: what an older version rounds away
  // stays out of the ledger and the counters (docs/ADMINISTRATOR.md, "Calls under one cent").
  it('whole cents an older version added in between are kept', async () => {
    const old = `${project}-old`;
    await record(4, { project_id: old, agent_id: `d-${id}` }); // 1.02 cents
    await redisModule.getRedis().incrby(budget.projectSpendKey(old), 5);
    await admin.query(
      `UPDATE cost_ledger SET total_cost_cents = total_cost_cents + 5, budget_spent_cents = budget_spent_cents + 5
        WHERE scope_type = 'project' AND scope_id = $1`, [old]);
    await record(4, { project_id: old, agent_id: `d-${id}` }); // 2.04 cents in all
    expect(await ledger('project', old)).toMatchObject({ total: '7', spent: '7', rest: '40000' });
    expect((await budget.getProjectBudget(old)).spent_cents).toBe(7);
  });

  it('a reset of the project spend also clears the part of a cent', async () => {
    const reset = `${project}-reset`;
    await record(3, { project_id: reset, agent_id: `e-${id}` }); // 0.765
    await budget.resetProjectBudgetSpend(reset);
    await record(3, { project_id: reset, agent_id: `e-${id}` });
    expect((await budget.getProjectBudget(reset)).spent_cents).toBe(0);
  });
});
