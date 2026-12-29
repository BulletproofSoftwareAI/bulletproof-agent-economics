// =============================================================================
// Route fixes, 2026-11 release round.
//   - chargeback CSV export quotes every field and defuses spreadsheet formulas;
//   - POST /economics/events refuses malformed numbers with 400 before metering
//     (a NaN latency used to reach the parallel Redis update and then fail the
//     INSERT, leaving Redis spend/baseline counting an event that was refused);
//   - PUT /projects/:id/budget refuses a fractional cap_cents with 400;
//   - each rateLimit() call has its own counter (budget PUTs used to consume
//     the routing-override budget);
//   - GET /economics/anomalies uses ANOMALY_MULTIPLIER_THRESHOLD and
//     ANOMALY_BASELINE_WINDOW_DAYS instead of a hard-coded 10x / 7 days.
// Postgres is mocked; nothing here opens a network connection.
// =============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

let queryRows: Record<string, unknown>[] = [];
const dbQuery = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: queryRows, rowCount: queryRows.length }));
vi.mock('../../../database.js', () => ({
  query: dbQuery,
  transaction: vi.fn(),
}));
vi.mock('../../../budget/budget-state.js', () => ({
  getProjectBudget: vi.fn(async () => ({ spent_cents: 0, cap_cents: 0, pct_used: 0 })),
  setProjectBudgetCap: vi.fn(async () => {}),
}));

const { default: eventsRouter, setMeteringEngine } = await import('../events.js');
const { default: chargebackRouter } = await import('../chargeback.js');
const { default: projectsRouter } = await import('../projects.js');
const { default: anomaliesRouter } = await import('../anomalies.js');
const { authMiddleware } = await import('../../middleware/auth.js');
const { rateLimit } = await import('../../middleware/rate-limit.js');
const { config } = await import('../../../config.js');
type MeteringEngineType = Parameters<typeof setMeteringEngine>[0];

const recordCostEvent = vi.fn(async () => ({ event_id: 'evt-1', cost_cents: 3 }));
setMeteringEngine({ recordCostEvent } as unknown as MeteringEngineType);

function token(role: 'admin' | 'viewer'): string {
  return jwt.sign({ sub: `${role}-1`, role }, config.jwtSecret, {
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
  app.use('/economics', chargebackRouter);
  app.use('/economics', projectsRouter);
  app.use('/economics', anomaliesRouter);
  return app;
}

beforeEach(() => {
  queryRows = [];
  dbQuery.mockClear();
  recordCostEvent.mockClear();
});

/** Minimal RFC 4180 parser: enough to prove the export round-trips. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  row.push(field);
  rows.push(row);
  return rows;
}

describe('GET /economics/chargeback/export?format=csv', () => {
  it('quotes fields so commas, quotes and newlines stay inside their cell', async () => {
    queryRows = [{
      project_id: 'proj,with,commas', agent_id: 'agent "quoted"', model: 'line\nbreak',
      cost_cents: '12', events: '3', input_tokens: '100', output_tokens: '50',
      cost_microcents: '12000000', report_total_cost_cents: '12',
    }];
    const res = await request(buildApp())
      .get('/economics/chargeback/export?format=csv&start=2026-01-01&end=2026-01-31')
      .set('Authorization', `Bearer ${token('viewer')}`);
    expect(res.status).toBe(200);
    const rows = parseCsv(res.text);
    expect(rows[0]).toEqual(['project_id', 'agent_id', 'model', 'cost_cents', 'events', 'input_tokens', 'output_tokens',
      'cost_microcents', 'report_total_cost_cents']);
    expect(rows[1]).toEqual(['proj,with,commas', 'agent "quoted"', 'line\nbreak', '12', '3', '100', '50', '12000000', '12']);
  });

  it('prefixes cells that a spreadsheet would run as a formula', async () => {
    queryRows = ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '\tTAB', '\rCR'].map((v) => ({
      project_id: v, agent_id: 'a', model: 'm',
      cost_cents: '1', events: '1', input_tokens: '1', output_tokens: '1',
    }));
    const res = await request(buildApp())
      .get('/economics/chargeback/export?format=csv&start=2026-01-01&end=2026-01-31')
      .set('Authorization', `Bearer ${token('viewer')}`);
    expect(res.status).toBe(200);
    const cells = parseCsv(res.text).slice(1).map((r) => r[0]);
    expect(cells.length).toBe(6);
    for (const cell of cells) {
      expect(cell.startsWith("'")).toBe(true);
    }
  });
});

describe('POST /economics/events numeric validation', () => {
  const base = {
    agent_id: 'agent-1', session_id: 'session-1', project_id: 'project-1',
    model: 'example-model', routed_tier: 'sonnet', event_type: 'llm_call',
    input_tokens: 10, output_tokens: 5,
  };
  for (const [field, value] of [
    ['latency_ms', 'abc'],
    ['latency_ms', -1],
    ['input_tokens', -10],
    ['output_tokens', 1.5],
    ['cache_read_tokens', 'NaN'],
  ] as const) {
    it(`refuses ${field}=${JSON.stringify(value)} with 400 and never meters it`, async () => {
      const res = await request(buildApp())
        .post('/economics/events')
        .set('Authorization', `Bearer ${token('admin')}`)
        .send({ ...base, [field]: value });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain(field);
      expect(recordCostEvent).not.toHaveBeenCalled();
    });
  }

  it('still accepts a well-formed event (and numeric strings)', async () => {
    const res = await request(buildApp())
      .post('/economics/events')
      .set('Authorization', `Bearer ${token('admin')}`)
      .send({ ...base, input_tokens: '10', latency_ms: 42 });
    expect(res.status).toBe(201);
    expect(recordCostEvent).toHaveBeenCalledTimes(1);
  });
});

describe('PUT /economics/projects/:id/budget cap_cents', () => {
  it('refuses a fractional cap with 400 (it used to reach the BIGINT column and 500)', async () => {
    const res = await request(buildApp())
      .put('/economics/projects/p1/budget')
      .set('Authorization', `Bearer ${token('admin')}`)
      .send({ cap_cents: 1.5 });
    expect(res.status).toBe(400);
    expect(dbQuery).not.toHaveBeenCalled();
  });
});

describe('rateLimit() factory', () => {
  it('gives each limiter its own counter', async () => {
    const app = express();
    // Mirrors the routes: PUT budget is rateLimit(20), POST override rateLimit(10).
    app.get('/budget', rateLimit(20, 60_000), (_req, res) => { res.send('a'); });
    app.get('/override', rateLimit(2, 60_000), (_req, res) => { res.send('b'); });
    for (let i = 0; i < 5; i++) expect((await request(app).get('/budget')).status).toBe(200);
    // Five budget calls must not use up the override limiter's budget of 2.
    expect((await request(app).get('/override')).status).toBe(200);
    expect((await request(app).get('/override')).status).toBe(200);
    expect((await request(app).get('/override')).status).toBe(429);
  });
});

describe('GET /economics/anomalies', () => {
  it('binds the configured multiplier and baseline window, compared with >=', async () => {
    const res = await request(buildApp())
      .get('/economics/anomalies')
      .set('Authorization', `Bearer ${token('viewer')}`);
    expect(res.status).toBe(200);
    const [sql, params] = dbQuery.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([config.anomalyMultiplierThreshold, config.anomalyBaselineWindowDays]);
    expect(sql).toMatch(/cost_cents\s*>=/);
    expect(sql).not.toMatch(/\*\s*10\b/);
    expect(sql).not.toContain("'7 days'");
  });
});
