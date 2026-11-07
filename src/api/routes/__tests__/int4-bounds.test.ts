// =============================================================================
// POST /economics/events: counts fit the INTEGER columns (fix round 2).
// cost_events.input_tokens, output_tokens, cache_read_tokens and latency_ms are
// INTEGER (int4, migrations/001_cost_events.sql). The route accepted any safe
// integer, so 2147483648 reached metering and then failed the INSERT with 500.
// It is now a 400 before metering. A computed cost beyond the cost_cents column
// (CostOutOfRangeError from the engine) is also a 400, not a 500.
// Metering is mocked; Postgres and Redis are never reached.
// =============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

vi.mock('../../../database.js', () => ({ query: vi.fn(async () => ({ rows: [] })), transaction: vi.fn() }));

const { default: eventsRouter, setMeteringEngine } = await import('../events.js');
const { CostOutOfRangeError } = await import('../../../metering/metering-engine.js');
const { authMiddleware } = await import('../../middleware/auth.js');
const { config } = await import('../../../config.js');
type MeteringEngineType = Parameters<typeof setMeteringEngine>[0];

const recordCostEvent = vi.fn(async (_input: unknown) => ({ event_id: 'evt-1', cost_cents: 3 }));
setMeteringEngine({ recordCostEvent } as unknown as MeteringEngineType);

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
  model: 'example-model', routed_tier: 'sonnet', event_type: 'llm_call',
  input_tokens: 10, output_tokens: 5,
};

beforeEach(() => {
  recordCostEvent.mockClear();
});

describe('count fields are bounded by the INTEGER columns', () => {
  for (const field of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'latency_ms']) {
    for (const value of [2_147_483_648, '2147483648', 9_007_199_254_740_991]) {
      it(`refuses ${field}=${JSON.stringify(value)} with 400 and never meters it`, async () => {
        const res = await request(buildApp())
          .post('/economics/events')
          .set('Authorization', `Bearer ${adminToken()}`)
          .send({ ...base, [field]: value });
        expect(res.status).toBe(400);
        expect(res.body.error).toContain(field);
        expect(recordCostEvent).not.toHaveBeenCalled();
      });
    }

    it(`accepts ${field}=2147483647`, async () => {
      const res = await request(buildApp())
        .post('/economics/events')
        .set('Authorization', `Bearer ${adminToken()}`)
        .send({ ...base, [field]: 2_147_483_647 });
      expect(res.status).toBe(201);
      expect(recordCostEvent).toHaveBeenCalledTimes(1);
    });
  }
});

describe('a cost beyond the cost_cents column', () => {
  it('is a 400 with the reason, not a 500', async () => {
    recordCostEvent.mockRejectedValueOnce(new CostOutOfRangeError('cost_cents 4000000000 exceeds 2147483647'));
    const res = await request(buildApp())
      .post('/economics/events')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send(base);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('cost_cents');
  });

  it('other metering failures stay 500', async () => {
    recordCostEvent.mockRejectedValueOnce(new Error('db down'));
    const res = await request(buildApp())
      .post('/economics/events')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send(base);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Failed to record event');
  });
});
