// =============================================================================
// WebSocket filter ids on the production path (release-audit fix round 2).
// ws-broadcast-wiring.test.ts drives wireAuditedSystems() with its own
// broadcast lambda, so two production lines had no test:
//   - startServer() must hand the project / agent id through to
//     WebSocketManager.broadcast (it used to call broadcast(message) only, so a
//     client's subscribe filter never applied);
//   - anomaly_alert must be tagged with the event's agent id.
// node:http and the WebSocket manager are replaced with fakes (nothing binds a
// port); Postgres and Redis are mocked.
// =============================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

type Call = { type: string; projectId?: string; agentId?: string };
const wsCalls: Call[] = [];
let captured: { recordCostEvent: (i: typeof meterInput) => Promise<unknown> } | null = null;

function makePipeline() {
  const p = {
    incrby: () => p, eval: () => p, expire: () => p, zadd: () => p, publish: () => p,
    exec: async () => [],
  };
  return p;
}

vi.mock('../../redis.js', () => ({
  getRedis: () => ({
    pipeline: makePipeline,
    mget: async () => ['900', '1000'],
    get: async () => null,
    // Three 1-cent baseline points: a 3000-cent event is a 3000x anomaly.
    zrangebyscore: async (key: string) => (key.startsWith('baseline:agent:') ? ['1:a', '1:b', '1:c'] : []),
    zcard: async () => 0,
    zremrangebyscore: async () => 0,
  }),
}));
vi.mock('../../database.js', () => ({
  transaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn({ query: vi.fn(async () => ({ rows: [] })) })),
  query: vi.fn(async () => ({ rows: [] })),
}));
vi.mock('../../metering/event-router-emitter.js', () => ({
  emitCostRecorded: vi.fn(async () => {}),
  emitBudgetAlert: vi.fn(async () => {}),
}));
vi.mock('../websocket.js', () => ({
  WebSocketManager: class {
    attach(): void {}
    close(): void {}
    broadcast(message: { type: string }, projectId?: string, agentId?: string): void {
      wsCalls.push({ type: message.type, projectId, agentId });
    }
  },
}));
vi.mock('../routes/events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routes/events.js')>();
  return {
    ...actual,
    setMeteringEngine: (engine: unknown) => {
      captured = engine as typeof captured;
      actual.setMeteringEngine(engine as never);
    },
  };
});
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  const fake = () => Object.assign(new EventEmitter(), {
    listen: vi.fn(),
    close: vi.fn((cb?: () => void) => cb?.()),
    address: () => null,
  });
  return { ...actual, default: actual, createServer: fake };
});

const meterInput = {
  event_type: 'llm_call' as const,
  agent_id: 'agent-7',
  session_id: 'session-7',
  project_id: 'project-7',
  model: 'claude-sonnet',
  input_tokens: 10_000_000,
  output_tokens: 0,
  latency_ms: 1,
  routed_tier: 'sonnet' as const,
};

let signalListeners: { term: Function[]; int: Function[] };

beforeEach(() => {
  wsCalls.length = 0;
  captured = null;
  signalListeners = { term: process.listeners('SIGTERM'), int: process.listeners('SIGINT') };
  vi.stubEnv('AUDIT_FORWARDER_ENABLED', 'false');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  // startServer() registers SIGTERM/SIGINT shutdown handlers; drop ours.
  for (const fn of process.listeners('SIGTERM')) {
    if (!signalListeners.term.includes(fn)) process.removeListener('SIGTERM', fn as never);
  }
  for (const fn of process.listeners('SIGINT')) {
    if (!signalListeners.int.includes(fn)) process.removeListener('SIGINT', fn as never);
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('startServer() passes filter ids to WebSocketManager.broadcast', () => {
  it('tags cost_event, budget_update and anomaly_alert with their project / agent', async () => {
    const { startServer } = await import('../server.js');
    await startServer();
    expect(captured).not.toBeNull();
    await captured!.recordCostEvent(meterInput);

    const cost = wsCalls.find((c) => c.type === 'cost_event');
    expect(cost).toEqual({ type: 'cost_event', projectId: 'project-7', agentId: 'agent-7' });

    const budget = wsCalls.find((c) => c.type === 'budget_update');
    expect(budget?.projectId).toBe('project-7');

    const anomaly = wsCalls.find((c) => c.type === 'anomaly_alert');
    expect(anomaly).toEqual({ type: 'anomaly_alert', projectId: undefined, agentId: 'agent-7' });
  });
});

describe('wireAuditedSystems anomaly_alert', () => {
  it('is tagged with the anomalous event\'s agent id', async () => {
    const { wireAuditedSystems } = await import('../server.js');
    const calls: Call[] = [];
    const { meteringEngine } = wireAuditedSystems(undefined, (message, projectId, agentId) => {
      calls.push({ type: (message as { type: string }).type, projectId, agentId });
    });
    await meteringEngine.recordCostEvent(meterInput);
    const anomaly = calls.find((c) => c.type === 'anomaly_alert');
    expect(anomaly).toBeDefined();
    expect(anomaly!.agentId).toBe('agent-7');
  });
});
