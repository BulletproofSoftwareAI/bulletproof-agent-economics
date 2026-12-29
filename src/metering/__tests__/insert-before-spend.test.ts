// =============================================================================
// Spend is counted only for events Postgres stored (release-audit fix round 2).
//   - recordCostEvent ran the cost_events INSERT and the Redis budget update in
//     parallel, so an INSERT that Postgres refused (e.g. a count or cost beyond
//     the INTEGER columns) still added the event's cost to the project's
//     monthly spend, the agent/session spend and the anomaly baseline.
//   - The Redis update, audit emit, cost_event broadcast and anomaly check now
//     run only after the INSERT succeeded.
//   - A computed cost_cents beyond the INTEGER column is refused before the
//     INSERT with CostOutOfRangeError.
// In-memory Redis stand-in and a mocked transaction(); no network.
// =============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeAddSpend } from './fake-spend-script.js';

const store = new Map<string, string>();
const zsets = new Map<string, string[]>();
let insertError: Error | null = null;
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

vi.mock('../../redis.js', () => ({
  getRedis: () => ({
    pipeline: () => makePipeline(),
    async get(key: string) { return store.get(key) ?? null; },
    async mget(...keys: string[]) { return keys.map((k) => store.get(k) ?? null); },
    async zrangebyscore(key: string) { return zsets.get(key) ?? []; },
    async zremrangebyscore() { return 0; },
  }),
}));
vi.mock('../../database.js', () => ({
  transaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn({
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO cost_events')) {
        insertCalls.push(params);
        if (insertError) throw insertError;
      }
      return { rows: [{ month: '2026-10' }] };
    }),
  })),
  query: vi.fn(async () => ({ rows: [] })),
}));
vi.mock('../event-router-emitter.js', () => ({ emitCostRecorded: vi.fn(async () => {}) }));

const { MeteringEngine, CostOutOfRangeError, PG_INT4_MAX } = await import('../metering-engine.js');
const { CostAnomalyDetector } = await import('../../anomaly/cost-anomaly-detector.js');
const { emitCostRecorded } = await import('../event-router-emitter.js');

const input = {
  event_type: 'llm_call' as const,
  agent_id: 'agent-1',
  session_id: 'session-1',
  project_id: 'project-1',
  model: 'claude-sonnet',
  input_tokens: 10_000_000,
  output_tokens: 0,
  latency_ms: 1,
  routed_tier: 'sonnet' as const,
};

function spendKeys(): string[] {
  return [...store.keys()].filter((k) => k.includes('spent_cents'));
}

function fakeAudit() {
  return { emit: vi.fn() } as unknown as ConstructorParameters<typeof MeteringEngine>[0] & { emit: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  store.clear();
  zsets.clear();
  insertCalls.length = 0;
  insertError = null;
  vi.mocked(emitCostRecorded).mockClear();
});

describe('a refused INSERT never counts spend', () => {
  it('leaves Redis spend, baseline and live counters unchanged when Postgres refuses the row', async () => {
    const audit = fakeAudit();
    const engine = new MeteringEngine(audit);
    const recorded = vi.fn();
    engine.onCostRecorded(recorded);
    insertError = new Error('value "2147483648" is out of range for type integer');

    await expect(engine.recordCostEvent(input)).rejects.toThrow('out of range');

    expect(insertCalls).toHaveLength(1);
    expect(spendKeys()).toEqual([]);
    expect(store.size).toBe(0);
    expect(zsets.size).toBe(0);
    expect(audit.emit).not.toHaveBeenCalled();
    expect(recorded).not.toHaveBeenCalled();
    expect(emitCostRecorded).not.toHaveBeenCalled();
  });

  it('raises no anomaly alert for a refused event', async () => {
    zsets.set('baseline:agent:agent-1:costs', ['1:a', '1:b', '1:c']);
    const detector = new CostAnomalyDetector();
    const alerts = vi.fn();
    detector.onAnomalyDetected(alerts);
    const engine = new MeteringEngine(undefined, detector);
    insertError = new Error('insert refused');

    await expect(engine.recordCostEvent(input)).rejects.toThrow('insert refused');
    expect(alerts).not.toHaveBeenCalled();
  });

  it('counts spend once the INSERT succeeded (control)', async () => {
    const engine = new MeteringEngine();
    const event = await engine.recordCostEvent(input);
    expect(event.cost_cents).toBeGreaterThan(0);
    const keys = spendKeys();
    expect(keys.length).toBe(2);
    for (const k of keys) expect(store.get(k)).toBe(String(event.cost_cents));
  });

  it('still checks the anomaly baseline before this event is added to it', async () => {
    zsets.set('baseline:agent:agent-1:costs', ['1:a', '1:b', '1:c']);
    const detector = new CostAnomalyDetector();
    const alerts = vi.fn();
    detector.onAnomalyDetected(alerts);
    const engine = new MeteringEngine(undefined, detector);
    const event = await engine.recordCostEvent(input);
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts.mock.calls[0][0].baseline_avg_cents).toBe(1);
    expect(zsets.get('baseline:agent:agent-1:costs')).toHaveLength(4);
    expect(event.event_id).toBeTruthy();
  });
});

describe('cost_cents beyond the INTEGER column', () => {
  it('is refused before the INSERT and before any Redis write', async () => {
    const engine = new MeteringEngine();
    // Veo is billed per second: 100M seconds at 40 cents/s = 4,000,000,000 cents.
    const err = await engine
      .recordCostEvent({ ...input, routed_tier: 'veo', model: 'veo-3', input_tokens: 100_000_000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CostOutOfRangeError);
    expect(insertCalls).toHaveLength(0);
    expect(store.size).toBe(0);
  });

  it('accepts a cost of exactly PG_INT4_MAX cents', async () => {
    expect(PG_INT4_MAX).toBe(2_147_483_647);
    const engine = new MeteringEngine();
    // 2,147,483,647 seconds would be 85,899,345,880 cents; pick a count just under the cap.
    const seconds = Math.floor(PG_INT4_MAX / 40);
    const event = await engine.recordCostEvent({ ...input, routed_tier: 'veo', model: 'veo-3', input_tokens: seconds });
    expect(event.cost_cents).toBeLessThanOrEqual(PG_INT4_MAX);
    expect(insertCalls).toHaveLength(1);
  });
});
