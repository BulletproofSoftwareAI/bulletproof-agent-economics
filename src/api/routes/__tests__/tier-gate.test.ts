// =============================================================================
// API tier gate: POST /economics/events and POST /economics/routing/override
// accept only tiers in the effective pricing table.
//
// Migration 010 replaced the SQL tier allowlist with a format check, so these
// route checks (isKnownTier) are what keeps an unknown tier out of cost_events.
// A tier the pricing table does not know must get 400 and must never reach the
// metering engine or the database; a known tier must go through.
// =============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

const dbQuery = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [], rowCount: 1 }));
vi.mock('../../../database.js', () => ({
  query: dbQuery,
  transaction: vi.fn(),
}));

const { default: eventsRouter, setMeteringEngine } = await import('../events.js');
const { default: routingRouter } = await import('../routing.js');
const { authMiddleware } = await import('../../middleware/auth.js');
const { knownTiers } = await import('../../../metering/pricing-registry.js');
const { config } = await import('../../../config.js');
type MeteringEngineType = Parameters<typeof setMeteringEngine>[0];

const recordCostEvent = vi.fn(async () => ({ event_id: 'evt-1', cost_cents: 3 }));
setMeteringEngine({ recordCostEvent } as unknown as MeteringEngineType);

const UNKNOWN_TIER = 'tier-not-in-pricing-table';
// Keys every plain object inherits. A tier check written as `tier in table`
// (instead of an own-property check) would accept them; migration 010's format
// check admits "constructor" and "toString" too.
const INHERITED_KEYS = ['constructor', '__proto__', 'toString', 'hasOwnProperty'];

function adminToken(): string {
  return jwt.sign({ sub: 'admin-1', role: 'admin' }, config.jwtSecret, {
    algorithm: 'HS256',
    issuer: config.jwtIssuer,
    expiresIn: 60,
  });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/economics', authMiddleware);
  app.use('/economics', eventsRouter);
  app.use('/economics', routingRouter);
  return app;
}

function eventBody(tier: string) {
  return {
    agent_id: 'agent-1',
    session_id: 'session-1',
    project_id: 'project-1',
    model: 'example-model',
    routed_tier: tier,
    event_type: 'llm_call',
    input_tokens: 10,
    output_tokens: 5,
  };
}

beforeEach(() => {
  recordCostEvent.mockClear();
  dbQuery.mockClear();
});

describe('tier gate preconditions', () => {
  it('the pricing table has tiers and does not know the test tier', () => {
    expect(knownTiers().length).toBeGreaterThan(0);
    expect(knownTiers()).not.toContain(UNKNOWN_TIER);
    for (const key of INHERITED_KEYS) expect(knownTiers()).not.toContain(key);
  });
});

describe('POST /economics/events tier gate', () => {
  it('rejects a tier missing from the pricing table with 400 and records nothing', async () => {
    const res = await request(buildApp())
      .post('/economics/events')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send(eventBody(UNKNOWN_TIER));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^Invalid routed_tier; must be one of: /);
    expect(recordCostEvent).not.toHaveBeenCalled();
  });

  it.each(INHERITED_KEYS)('rejects the inherited object key %j as a tier', async (tier) => {
    const res = await request(buildApp())
      .post('/economics/events')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send(eventBody(tier));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^Invalid routed_tier; must be one of: /);
    expect(recordCostEvent).not.toHaveBeenCalled();
  });

  it('accepts every tier in the pricing table', async () => {
    for (const tier of knownTiers()) {
      recordCostEvent.mockClear();
      const res = await request(buildApp())
        .post('/economics/events')
        .set('Authorization', `Bearer ${adminToken()}`)
        .send(eventBody(tier));
      expect(res.status, `tier ${tier}`).toBe(201);
      expect(recordCostEvent).toHaveBeenCalledTimes(1);
      expect(recordCostEvent.mock.calls[0]?.[0]).toMatchObject({ routed_tier: tier });
    }
  });
});

describe('POST /economics/routing/override tier gate', () => {
  function override(tier: string) {
    return request(buildApp())
      .post('/economics/routing/override')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ agent_id: 'agent-1', override_tier: tier, rationale: 'tier gate test' });
  }

  it('rejects a tier missing from the pricing table with 400 and writes nothing', async () => {
    const res = await override(UNKNOWN_TIER);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^override_tier must be one of: /);
    expect(dbQuery).not.toHaveBeenCalled();
  });

  it.each(INHERITED_KEYS)('rejects the inherited object key %j as a tier', async (tier) => {
    const res = await override(tier);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^override_tier must be one of: /);
    expect(dbQuery).not.toHaveBeenCalled();
  });

  it('accepts a tier in the pricing table and records the override', async () => {
    const tier = knownTiers()[0];
    const res = await override(tier);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', override_tier: tier });
    expect(dbQuery).toHaveBeenCalledTimes(1);
    expect(dbQuery.mock.calls[0]?.[1]).toContain(tier);
  });
});
