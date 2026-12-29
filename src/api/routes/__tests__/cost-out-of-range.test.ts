// =============================================================================
// POST /economics/events: every cost above 2,147,483,647 cents is a 400
// (release-audit fix round 3).
//   - cost_events.cost_cents is INTEGER (int4). The engine refused a cost above
//     PG_INT4_MAX with CostOutOfRangeError (400), but computeCostMicroCents ran
//     first and threw a plain Error once the micro-cent total passed 2^53-1, so
//     the route answered 500. With built-in pricing that is veo from 225,179,982
//     units (40 cents each), a count the route accepts.
//   - computeCostMicroCents now throws CostOutOfRangeError too.
// Real MeteringEngine and route; in-memory Redis stand-in and a mocked
// transaction(), so no network. Asserts no INSERT and no Redis spend.
// =============================================================================

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { fakeAddSpend } from '../../../metering/__tests__/fake-spend-script.js';

const store = new Map<string, string>();
const zsets = new Map<string, string[]>();
const insertCalls: unknown[][] = [];

function makePipeline() {
  const ops: Array<() => void> = [];
  const p = {
    incrby(key: string, n: number) { ops.push(() => store.set(key, String(parseInt(store.get(key) ?? '0', 10) + n))); return p; },
    eval(script: string, _n: number, spent: string, rest: string, micro: number, seconds: number) { ops.push(() => fakeAddSpend(script, store, spent, rest, micro, seconds)); return p; },
    expire() { return p; },
    zadd(key: string, _score: string, member: string) { ops.push(() => zsets.set(key, [...(zsets.get(key) ?? []), member])); return p; },
    publish() { return p; },
    async exec() { for (const op of ops) op(); return []; },
  };
  return p;
}

vi.mock('../../../redis.js', () => ({
  getRedis: () => ({
    pipeline: () => makePipeline(),
    async get(key: string) { return store.get(key) ?? null; },
    async mget(...keys: string[]) { return keys.map((k) => store.get(k) ?? null); },
    async zrangebyscore(key: string) { return zsets.get(key) ?? []; },
    async zremrangebyscore() { return 0; },
  }),
}));
vi.mock('../../../database.js', () => ({
  transaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn({
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO cost_events')) insertCalls.push(params);
      return { rows: [{ month: '2026-10' }] };
    }),
  })),
  query: vi.fn(async () => ({ rows: [] })),
}));
vi.mock('../../../metering/event-router-emitter.js', () => ({ emitCostRecorded: vi.fn(async () => {}) }));

const { default: eventsRouter, setMeteringEngine } = await import('../events.js');
const { MeteringEngine, CostOutOfRangeError, PG_INT4_MAX } = await import('../../../metering/metering-engine.js');
const { computeCostMicroCents, computeCostCents } = await import('../../../metering/cost-calculator.js');
const { resetPricingTable } = await import('../../../metering/pricing-registry.js');
const { MODEL_PRICING } = await import('../../../types.js');
const { authMiddleware } = await import('../../middleware/auth.js');
const { config } = await import('../../../config.js');
type MeteringEngineType = Parameters<typeof setMeteringEngine>[0];

setMeteringEngine(new MeteringEngine() as unknown as MeteringEngineType);

function adminToken(): string {
  return jwt.sign({ sub: 'admin-1', role: 'admin' }, config.jwtSecret, {
    algorithm: 'HS256', issuer: config.jwtIssuer, expiresIn: 60,
  });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/economics', authMiddleware);
  app.use('/economics', eventsRouter);
  return app;
}

const base = {
  agent_id: 'agent-1', session_id: 'session-1', project_id: 'project-1',
  model: 'example-model', event_type: 'llm_call',
};

function post(body: Record<string, unknown>) {
  return request(buildApp())
    .post('/economics/events')
    .set('Authorization', `Bearer ${adminToken()}`)
    .send({ ...base, ...body });
}

function expectNothingWritten() {
  expect(insertCalls).toHaveLength(0);
  expect(store.size).toBe(0);
  expect(zsets.size).toBe(0);
}

beforeEach(() => {
  store.clear();
  zsets.clear();
  insertCalls.length = 0;
});

describe('exactly at the cost_cents limit (1 cent per unit)', () => {
  // A haiku rate of 1,000,000 micro-cents (1 cent) per input and output unit,
  // set through the documented PRICING_<TIER>_* overrides, makes the cost in
  // cents equal the unit count, so both sides of the limit are reachable.
  const saved = { input: process.env.PRICING_HAIKU_INPUT, output: process.env.PRICING_HAIKU_OUTPUT };
  beforeAll(() => {
    process.env.PRICING_HAIKU_INPUT = '1000000';
    process.env.PRICING_HAIKU_OUTPUT = '1000000';
    resetPricingTable();
  });
  afterAll(() => {
    for (const [k, v] of [['PRICING_HAIKU_INPUT', saved.input], ['PRICING_HAIKU_OUTPUT', saved.output]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetPricingTable();
  });

  it('accepts a cost of exactly 2,147,483,647 cents and stores it', async () => {
    const res = await post({ routed_tier: 'haiku', input_tokens: PG_INT4_MAX, output_tokens: 0 });
    expect(res.status).toBe(201);
    expect(res.body.cost_cents).toBe(2_147_483_647);
    expect(insertCalls).toHaveLength(1);
    const spend = [...store.entries()].filter(([k]) => k.includes('spent_cents'));
    expect(spend.length).toBeGreaterThan(0);
    for (const [, v] of spend) expect(v).toBe('2147483647');
  });

  it('refuses a cost of exactly 2,147,483,648 cents with 400 and writes nothing', async () => {
    const res = await post({ routed_tier: 'haiku', input_tokens: PG_INT4_MAX, output_tokens: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('2147483648');
    expectNothingWritten();
  });
});

describe('veo (40 cents per unit), counts the route accepts', () => {
  it('53,687,091 units = 2,147,483,640 cents is stored', async () => {
    const res = await post({ routed_tier: 'veo', input_tokens: 53_687_091 });
    expect(res.status).toBe(201);
    expect(res.body.cost_cents).toBe(2_147_483_640);
  });

  for (const units of [53_687_092, 225_179_981]) {
    it(`${units} units (cost fits a safe integer of micro-cents) is a 400`, async () => {
      const res = await post({ routed_tier: 'veo', input_tokens: units });
      expect(res.status).toBe(400);
      expectNothingWritten();
    });
  }

  for (const units of [225_179_982, 300_000_000, PG_INT4_MAX]) {
    it(`${units} units (micro-cents past 2^53-1) is a 400, not a 500`, async () => {
      const res = await post({ routed_tier: 'veo', input_tokens: units });
      expect(res.status).toBe(400);
      expect(res.body.error).not.toBe('Failed to record event');
      expectNothingWritten();
    });
  }

  it('every count at its maximum on veo is a 400', async () => {
    const res = await post({
      routed_tier: 'veo', input_tokens: PG_INT4_MAX, output_tokens: PG_INT4_MAX,
      cache_read_tokens: PG_INT4_MAX, latency_ms: PG_INT4_MAX,
    });
    expect(res.status).toBe(400);
    expectNothingWritten();
  });
});

describe('computeCostMicroCents beyond the safe-integer range', () => {
  afterEach(() => resetPricingTable());

  it('throws CostOutOfRangeError (a RangeError), not a plain Error', () => {
    for (const [i, o, c] of [[225_179_982, 0, 0], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]]) {
      let err: unknown;
      try { computeCostMicroCents(i, o, c, MODEL_PRICING.veo); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(CostOutOfRangeError);
      expect(err).toBeInstanceOf(RangeError);
    }
    expect(() => computeCostCents(Number.MAX_SAFE_INTEGER, 0, 0, MODEL_PRICING.opus)).toThrow(CostOutOfRangeError);
  });

  it('the engine refuses an extreme count before the INSERT', async () => {
    const engine = new MeteringEngine();
    const err = await engine.recordCostEvent({
      ...base, event_type: 'llm_call', routed_tier: 'opus',
      input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: Number.MAX_SAFE_INTEGER, latency_ms: 1,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CostOutOfRangeError);
    expectNothingWritten();
  });

  it('a safe micro-cent total is still exact (control)', () => {
    expect(computeCostMicroCents(225_179_981, 0, 0, MODEL_PRICING.veo)).toBe(225_179_981 * 40_000_000);
  });
});
