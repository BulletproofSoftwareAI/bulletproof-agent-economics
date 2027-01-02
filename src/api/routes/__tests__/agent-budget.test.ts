// =============================================================================
// The limit of an agent, over the real app: a call is refused before its cost
// arises, and it is refused when the limit cannot be checked.
// Postgres is replaced by a small stand-in that answers the queries of
// agent-limit.ts; row locking itself is tested in budget/__tests__/limits-live.test.ts.
// =============================================================================

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

interface Reservation { id: string; agent: string; amount: bigint; open: boolean }
const db = {
  caps: new Map<string, number>(),
  spent: 0n, // micro-cents
  reservations: [] as Reservation[],
  failOn: null as RegExp | null,
};

async function answer(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
  if (db.failOn?.test(sql)) throw new Error('connection refused');
  const agent = String(params[0]);
  if (/INSERT INTO budget_configs/.test(sql)) {
    db.caps.set(agent, Number(params[1]));
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE budget_configs SET enabled = FALSE/.test(sql)) return { rows: [], rowCount: db.caps.delete(agent) ? 1 : 0 };
  if (/INSERT INTO agent_cost_reservations/.test(sql)) {
    db.reservations.push({ id: String(params[0]), agent: String(params[1]), amount: BigInt(String(params[2])), open: true });
    return { rows: [{ expires_at: new Date(Date.now() + 3_600_000) }], rowCount: 1 };
  }
  if (/UPDATE agent_cost_reservations/.test(sql)) {
    const mine = db.reservations.find((r) => r.id === params[0] && r.agent === params[1] && r.open);
    if (mine) mine.open = false;
    return { rows: [], rowCount: mine ? 1 : 0 };
  }
  if (/AS cap_cents/.test(sql)) {
    const cap = db.caps.get(agent);
    if (cap === undefined) return { rows: [], rowCount: 0 };
    const reserved = db.reservations.filter((r) => r.agent === agent && r.open).reduce((sum, r) => sum + r.amount, 0n);
    return {
      rows: [{ period: '2026-12', cap_cents: String(cap), spent_microcents: String(db.spent), reserved_microcents: String(reserved) }],
      rowCount: 1,
    };
  }
  return { rows: [], rowCount: 0 };
}

vi.mock('../../../database.js', () => ({
  query: vi.fn(answer),
  transaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn({ query: answer })),
}));

const { createApp } = await import('../../server.js');
const { setBudgetController } = await import('../agents.js');
const { setMeteringEngine } = await import('../events.js');
const { config } = await import('../../../config.js');

const recordRefusal = vi.fn();
setBudgetController({ recordRefusal } as unknown as Parameters<typeof setBudgetController>[0]);

const bearer = (role: string) =>
  `Bearer ${jwt.sign({ sub: 'user-1', role }, config.jwtSecret, { algorithm: 'HS256', issuer: config.jwtIssuer, expiresIn: 60 })}`;
const app = createApp();
const call = (method: 'get' | 'put' | 'post' | 'delete', path: string, body?: object, role = 'admin') =>
  request(app)[method](`/economics/agents/agent-1/${path}`).set('Authorization', bearer(role)).send(body);

/** One million input tokens and one output token. */
const ASK = { routed_tier: 'haiku', input_tokens: 1_000_000, max_output_tokens: 1 };
const { computeCostMicroCents, getPricing } = await import('../../../metering/cost-calculator.js');
const ASK_MICRO = computeCostMicroCents(1_000_000, 1, 0, getPricing('haiku'));
const ASK_CENTS = Math.ceil(ASK_MICRO / 1_000_000);

beforeEach(() => {
  db.caps.clear();
  db.spent = 0n;
  db.reservations = [];
  db.failOn = null;
  recordRefusal.mockClear();
});

describe('POST /economics/agents/:id/reservations', () => {
  it('allows calls until the limit is used up, then refuses', async () => {
    db.caps.set('agent-1', 2 * ASK_CENTS);
    const first = await call('post', 'reservations', ASK);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ allowed: true, limit: { cap_cents: 2 * ASK_CENTS, reserved_cents: 0 } });
    expect((await call('post', 'reservations', ASK)).body.allowed).toBe(true);

    const third = await call('post', 'reservations', ASK);
    expect(third.status).toBe(409);
    expect(third.body).toMatchObject({ allowed: false, reservation_id: null });
    expect(db.reservations).toHaveLength(2);
    expect(recordRefusal).toHaveBeenCalledTimes(1);
  });

  it('counts recorded cost, and permits a call that reaches the limit exactly', async () => {
    db.caps.set('agent-1', ASK_CENTS);
    db.spent = BigInt(ASK_CENTS) * 1_000_000n - BigInt(ASK_MICRO);
    expect((await call('post', 'reservations', ASK)).status).toBe(201);
    db.reservations = [];
    db.spent += 1n;
    expect((await call('post', 'reservations', ASK)).status).toBe(409);
  });

  it('allows an agent without a limit and reserves nothing', async () => {
    const res = await call('post', 'reservations', ASK);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ allowed: true, reservation_id: null, expires_at: null, limit: null });
    expect(db.reservations).toEqual([]);
  });

  it.each([
    ['the limit', /FOR UPDATE/],
    ['the spend', /cost_ledger/],
    ['the reservation', /INSERT INTO agent_cost_reservations/],
  ])('refuses when %s cannot be read or written', async (_what, failOn) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.caps.set('agent-1', 1_000_000);
    db.failOn = failOn;
    const res = await call('post', 'reservations', ASK);
    expect(res.status).toBe(503);
    expect(res.body.allowed).toBe(false);
  });

  it.each([
    { ...ASK, routed_tier: 'no-such-tier' },
    { ...ASK, routed_tier: '__proto__' },
    { ...ASK, input_tokens: -1 },
    { ...ASK, max_output_tokens: 0 },
    { ...ASK, max_output_tokens: '10' },
    {},
  ])('refuses a malformed request %j', async (body) => {
    const res = await call('post', 'reservations', body);
    expect(res.status).toBe(400);
    expect(res.body.allowed).toBe(false);
  });

  it('gives the amount back when the call was not made, once', async () => {
    db.caps.set('agent-1', ASK_CENTS);
    const { reservation_id: id } = (await call('post', 'reservations', ASK)).body;
    expect((await call('post', 'reservations', ASK)).status).toBe(409);
    expect((await call('delete', `reservations/${id}`)).status).toBe(200);
    expect((await call('delete', `reservations/${id}`)).status).toBe(404);
    expect((await call('delete', 'reservations/not-a-uuid')).status).toBe(404);
    expect((await call('post', 'reservations', ASK)).status).toBe(201);
  });
});

describe('/economics/agents/:id/budget', () => {
  it('sets, shows and removes the limit', async () => {
    expect((await call('put', 'budget', { cap_cents: 500 })).status).toBe(200);
    expect((await call('get', 'budget', undefined, 'viewer')).body)
      .toMatchObject({ agent_id: 'agent-1', limit: { cap_cents: 500, spent_cents: 0 }, alerts: [] });
    expect((await call('delete', 'budget')).status).toBe(200);
    expect((await call('delete', 'budget')).status).toBe(404);
    expect((await call('get', 'budget')).body.limit).toBeNull();
  });

  it.each([{}, { cap_cents: 0 }, { cap_cents: 1.5 }, { cap_cents: '500' }, { cap_cents: 500, period_type: 'daily' }])(
    'refuses %j', async (body) => {
      expect((await call('put', 'budget', body)).status).toBe(400);
      expect(db.caps.size).toBe(0);
    });

  it('a viewer can change nothing', async () => {
    db.caps.set('agent-1', 500);
    expect((await call('put', 'budget', { cap_cents: 900 }, 'viewer')).status).toBe(403);
    expect((await call('delete', 'budget', undefined, 'viewer')).status).toBe(403);
    expect((await call('post', 'reservations', ASK, 'viewer')).status).toBe(403);
    expect((await call('delete', 'reservations/00000000-0000-4000-8000-000000000000', undefined, 'viewer')).status).toBe(403);
    expect(db.caps.get('agent-1')).toBe(500);
  });
});

describe('POST /economics/events with reservation_id', () => {
  const event = {
    agent_id: 'agent-1', session_id: 's', project_id: 'p', model: 'm', routed_tier: 'haiku',
    event_type: 'llm_call', input_tokens: 10, output_tokens: 5,
  };
  const recordCostEvent = vi.fn(async (_input: unknown) => ({ event_id: 'e', cost_cents: 0 }));
  const post = (body: object) =>
    request(app).post('/economics/events').set('Authorization', bearer('admin')).send(body);

  beforeEach(() => {
    recordCostEvent.mockClear();
    setMeteringEngine({ recordCostEvent } as unknown as Parameters<typeof setMeteringEngine>[0]);
  });

  it('hands the id on, and refuses one that is not a UUID', async () => {
    const reservation_id = '00000000-0000-4000-8000-000000000000';
    expect((await post({ ...event, reservation_id })).status).toBe(201);
    expect(recordCostEvent.mock.calls[0][0]).toMatchObject({ reservation_id });
    expect((await post({ ...event, reservation_id: 'x' })).status).toBe(400);
    expect(recordCostEvent).toHaveBeenCalledTimes(1);
  });
});
