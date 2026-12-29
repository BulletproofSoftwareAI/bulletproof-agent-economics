// =============================================================================
// Redis counters, 2026-11 release round.
//   - Project budget spend is kept per calendar month (UTC), matching the
//     monthly cost_ledger the dashboard shows. It used to be one INCRBY key with
//     no TTL and no reset, so a capped project stayed "over budget" forever.
//   - /economics/live `events_per_minute` counts the current minute. It used to
//     read a counter that only ever grew (events since Redis was last flushed).
// Uses an in-memory Redis stand-in and fixed system times (no sleeps).
// =============================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { fakeAddSpend, fakeResetSpend } from './fake-spend-script.js';

const store = new Map<string, string>();
const ttl = new Map<string, number>();

/** What the server answers to the first command of a pipeline: ioredis hands it back, it does not throw. */
let firstError: Error | null = null;
function makePipeline() {
  const ops: Array<() => void> = [];
  const p = {
    incrby(key: string, n: number) { ops.push(() => store.set(key, String(parseInt(store.get(key) ?? '0', 10) + n))); return p; },
    eval(script: string, _n: number, spent: string, rest: string, micro: number, seconds: number) { ops.push(() => fakeAddSpend(script, store, spent, rest, micro, seconds, ttl)); return p; },
    expire(key: string, seconds: number) { ops.push(() => ttl.set(key, seconds)); return p; },
    zadd() { return p; },
    publish() { return p; },
    async exec() { for (const op of ops) op(); return ops.map((_op, i) => [i === 0 ? firstError : null, null]); },
  };
  return p;
}

const fakeRedis = {
  pipeline: () => makePipeline(),
  async get(key: string) { return store.get(key) ?? null; },
  async mget(...keys: string[]) { return keys.map((k) => store.get(k) ?? null); },
  async set(key: string, v: string) { store.set(key, v); return 'OK'; },
  async eval(script: string, _n: number, spent: string, rest: string, seconds: number) { fakeResetSpend(script, store, spent, rest, seconds, ttl); },
  async zrangebyscore() { return []; },
  async zremrangebyscore() { return 0; },
};

/** The month as a database in UTC gives it. */
const thisMonth = () => [{ month: new Date().toISOString().slice(0, 7) }];

vi.mock('../../redis.js', () => ({ getRedis: () => fakeRedis }));
vi.mock('../../database.js', () => ({
  transaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn({ query: vi.fn(async () => ({ rows: thisMonth() })) })),
  query: vi.fn(async (sql: string) => ({ rows: /AS month/.test(sql) ? thisMonth() : [] })),
}));
vi.mock('../event-router-emitter.js', () => ({ emitCostRecorded: vi.fn(async () => {}) }));

const { MeteringEngine } = await import('../metering-engine.js');
const { getProjectBudget, resetProjectBudgetSpend, setProjectBudgetCap } = await import('../../budget/budget-state.js');
const { default: liveRouter } = await import('../../api/routes/live.js');
const { config } = await import('../../config.js');

function event(project: string) {
  return {
    event_type: 'llm_call' as const,
    agent_id: 'agent-1',
    session_id: 'session-1',
    project_id: project,
    model: 'claude-sonnet',
    input_tokens: 1_000_000,
    output_tokens: 0,
    latency_ms: 1,
    routed_tier: 'sonnet' as const,
  };
}

beforeEach(() => {
  store.clear();
  ttl.clear();
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('project budget spend is per calendar month', () => {
  it('counts this month only, so a new month starts at 0', async () => {
    const engine = new MeteringEngine();
    await setProjectBudgetCap('p1', 1000);

    vi.setSystemTime(new Date('2026-10-20T12:00:00Z'));
    await engine.recordCostEvent(event('p1'));
    const october = await getProjectBudget('p1');
    expect(october.spent_cents).toBeGreaterThan(0);
    expect(october.cap_cents).toBe(1000);

    vi.setSystemTime(new Date('2026-11-01T00:00:01Z'));
    const november = await getProjectBudget('p1');
    expect(november.spent_cents).toBe(0);
    expect(november.cap_cents).toBe(1000);
  });

  it('adds up calls under one cent, on top of a counter that was already running', async () => {
    vi.setSystemTime(new Date('2026-10-20T12:00:00Z'));
    await setProjectBudgetCap('p4', 1000);
    store.set('budget:project:p4:2026-10:spent_cents', '500');
    const engine = new MeteringEngine();
    for (let i = 0; i < 200; i++) { // 0.255 cents each
      await engine.recordCostEvent({ ...event('p4'), routed_tier: 'haiku', input_tokens: 750, output_tokens: 360 });
    }
    expect(await getProjectBudget('p4')).toEqual({ spent_cents: 551, cap_cents: 1000, pct_used: 55 });
  });

  it('the spend in Redis takes the month that the ledger gave the event', async () => {
    vi.setSystemTime(new Date('2026-12-31T23:59:59.900Z'));
    const ledger: unknown[][] = [];
    const { transaction } = await import('../../database.js');
    vi.mocked(transaction).mockImplementationOnce(async (fn) => {
      const month = await fn({ query: async (sql: string, params: unknown[]) => {
        if (/INTO cost_ledger/.test(sql)) ledger.push(params);
        return { rows: [{ month: '2026-12' }] };
      } } as never);
      vi.setSystemTime(new Date('2027-01-01T00:00:00.100Z')); // stored; the counters follow
      return month as never;
    });
    await new MeteringEngine().recordCostEvent(event('p6'));
    expect(ledger.length).toBeGreaterThan(0);
    for (const params of ledger) expect(params).toContain('2026-12-31T23:59:59.900Z');
    expect([...store.keys()].filter((k) => k.startsWith('budget:project:p6:')).sort())
      .toEqual(['budget:project:p6:2026-12:spent_cents', 'budget:project:p6:2026-12:spent_rest_microcents']);
  });

  it('a spend update that Redis refuses is logged, and the stored event stands', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await new MeteringEngine().recordCostEvent(event('p7'));
      expect(log).not.toHaveBeenCalled();
      firstError = new Error("NOPERM this user has no permissions to run the 'eval' command");
      await expect(new MeteringEngine().recordCostEvent(event('p7'))).resolves.toMatchObject({ project_id: 'p7' });
      expect(log.mock.calls).toEqual([[expect.stringContaining('[metering] Redis update failed'), expect.stringContaining('NOPERM')]]);
    } finally {
      firstError = null;
      log.mockRestore();
    }
  });

  it('a reset clears the spend and the part of a cent in one step', async () => {
    vi.setSystemTime(new Date('2026-10-20T12:00:00Z'));
    const engine = new MeteringEngine();
    const call = { ...event('p5'), routed_tier: 'haiku' as const, input_tokens: 750, output_tokens: 360 };
    for (let i = 0; i < 7; i++) await engine.recordCostEvent(call); // 1.785 cents
    await resetProjectBudgetSpend('p5');
    for (let i = 0; i < 3; i++) await engine.recordCostEvent(call); // 0.765
    expect((await getProjectBudget('p5')).spent_cents).toBe(0);
  });

  it('gives the monthly spend key a TTL so old months expire', async () => {
    vi.setSystemTime(new Date('2026-10-20T12:00:00Z'));
    await new MeteringEngine().recordCostEvent(event('p2'));
    const spendKeys = [...store.keys()].filter((k) => k.startsWith('budget:project:p2:') && k.endsWith(':spent_cents'));
    expect(spendKeys.length).toBe(1);
    expect(ttl.get(spendKeys[0])).toBeGreaterThan(31 * 86400);
  });
});

describe('/economics/live events_per_minute', () => {
  function app() {
    const a = express();
    a.use('/economics', liveRouter);
    return a;
  }
  function viewer(): string {
    return jwt.sign({ sub: 'v', role: 'viewer' }, config.jwtSecret, {
      algorithm: 'HS256', issuer: config.jwtIssuer, expiresIn: 60,
    });
  }

  it('reports events recorded in the current minute, not a lifetime total', async () => {
    const engine = new MeteringEngine();
    vi.setSystemTime(new Date('2026-11-04T10:00:10Z'));
    await engine.recordCostEvent(event('p3'));
    await engine.recordCostEvent(event('p3'));
    vi.setSystemTime(new Date('2026-11-04T10:00:50Z'));
    let res = await request(app()).get('/economics/live').set('Authorization', `Bearer ${viewer()}`);
    expect(res.status).toBe(200);
    expect(res.body.events_per_minute).toBe(2);

    vi.setSystemTime(new Date('2026-11-04T10:05:00Z'));
    await engine.recordCostEvent(event('p3'));
    res = await request(app()).get('/economics/live').set('Authorization', `Bearer ${viewer()}`);
    expect(res.body.events_per_minute).toBe(1);
  });
});
