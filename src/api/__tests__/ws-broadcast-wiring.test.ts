// =============================================================================
// WebSocket broadcast wiring (wireAuditedSystems), 2026-11 release round.
//   - `cost_event` is broadcast for every metered event (the dashboard Alert
//     Feed listens for it; nothing used to send it);
//   - `routing_decision` is broadcast for every /economics/route decision;
//   - broadcasts carry the project / agent id, so a client's
//     `{type:'subscribe', projects, agents}` filter actually applies.
// Postgres and Redis are mocked; nothing here opens a network connection.
// =============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import jwt from 'jsonwebtoken';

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
    zrangebyscore: async () => [],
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

const { wireAuditedSystems } = await import('../server.js');
const { WebSocketManager } = await import('../websocket.js');
const { config } = await import('../../config.js');

type Call = { message: { type: string; data: Record<string, unknown> }; projectId?: string; agentId?: string };
let calls: Call[] = [];
const broadcast = (message: unknown, projectId?: string, agentId?: string) => {
  calls.push({ message: message as Call['message'], projectId, agentId });
};

const meterInput = {
  event_type: 'llm_call' as const,
  agent_id: 'agent-7',
  session_id: 'session-7',
  project_id: 'project-7',
  model: 'claude-sonnet',
  input_tokens: 1000,
  output_tokens: 10,
  latency_ms: 1,
  routed_tier: 'sonnet' as const,
};

beforeEach(() => {
  calls = [];
});

describe('wireAuditedSystems broadcasts', () => {
  it('broadcasts cost_event for a metered event, tagged with its project and agent', async () => {
    const { meteringEngine } = wireAuditedSystems(undefined, broadcast);
    await meteringEngine.recordCostEvent(meterInput);
    const cost = calls.find((c) => c.message.type === 'cost_event');
    expect(cost).toBeDefined();
    expect(cost!.message.data.project_id).toBe('project-7');
    expect(cost!.projectId).toBe('project-7');
    expect(cost!.agentId).toBe('agent-7');
  });

  it('tags budget_update with the project id (90% of cap in the mocked Redis)', async () => {
    const { meteringEngine } = wireAuditedSystems(undefined, broadcast);
    await meteringEngine.recordCostEvent(meterInput);
    const budget = calls.find((c) => c.message.type === 'budget_update');
    expect(budget).toBeDefined();
    expect(budget!.projectId).toBe('project-7');
    expect(budget!.message.data).toMatchObject({
      scope_type: 'project', project_id: 'project-7', pct_used: 90, threshold_action: null, // no alert claimed
    });
  });

  it('broadcasts routing_decision for /economics/route decisions, tagged with the agent', async () => {
    const { modelRouter } = wireAuditedSystems(undefined, broadcast);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await modelRouter.routeTask({ taskDescription: 'fix a typo', agentId: 'agent-9' });
    const routed = calls.find((c) => c.message.type === 'routing_decision');
    expect(routed).toBeDefined();
    expect(routed!.agentId).toBe('agent-9');
    expect(routed!.message.data.agent_id).toBe('agent-9');
  });
});

describe('subscription filters apply end to end', () => {
  it('a client subscribed to another project does not receive this project\'s cost_event', async () => {
    const httpServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const ws = new WebSocketManager();
    ws.attach(httpServer);
    const { port } = httpServer.address() as AddressInfo;
    const tok = jwt.sign({ sub: 'viewer-1', role: 'viewer' }, config.jwtSecret, {
      algorithm: 'HS256', issuer: config.jwtIssuer, expiresIn: 60,
    });

    // Resolves once the server has stored the client's filter: frames are
    // processed in order, so the pong to a ping sent after the subscribe
    // message proves the subscribe handler already ran.
    const open = (projects: string[]) => new Promise<{ client: WebSocket; got: string[]; next: (type: string) => Promise<void> }>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/economics/stream`, { headers: { Authorization: `Bearer ${tok}` } });
      const got: string[] = [];
      const waiters: Array<{ type: string; done: () => void }> = [];
      const next = (type: string) => new Promise<void>((done) => {
        if (got.includes(type)) done(); else waiters.push({ type, done });
      });
      client.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string };
        if (msg.type === 'connected') {
          client.send(JSON.stringify({ type: 'subscribe', projects }));
          client.once('pong', () => resolve({ client, got, next }));
          client.ping();
          return;
        }
        got.push(msg.type);
        for (const w of waiters.filter((x) => x.type === msg.type)) w.done();
      });
      client.on('error', reject);
    });

    try {
      const other = await open(['some-other-project']);
      const mine = await open(['project-7']);
      const { meteringEngine } = wireAuditedSystems(undefined, (m, p, a) => ws.broadcast(m, p, a));
      await meteringEngine.recordCostEvent(meterInput);
      await mine.next('cost_event');
      // An unfiltered sentinel sent afterwards reaches every client in order,
      // so once `other` has it, any cost_event for it would already be there.
      ws.broadcast({ type: 'anomaly_alert', data: { agent_id: 'sentinel', cost_cents: 0, baseline_avg_cents: 0, multiplier: 0 } });
      await other.next('anomaly_alert');
      expect(mine.got).toContain('cost_event');
      expect(other.got).not.toContain('cost_event');
      other.client.close();
      mine.client.close();
    } finally {
      ws.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
