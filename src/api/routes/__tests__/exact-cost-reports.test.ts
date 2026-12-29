// =============================================================================
// exact-cost-reports.test.ts — the figures the service works out itself, from the
// micro-cent sums Postgres returns: rounded once, and without a detour over floats.
// Postgres and Redis are mocked. The queries themselves run in
// src/metering/__tests__/sub-cent-spend.test.ts.
// =============================================================================

import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

/** The rows of the next queries that read cost_events, in order. */
let costRows: Record<string, unknown>[][] = [];
const query = vi.fn(async (sql: string, _params?: unknown[]) => ({
  rows: /FROM cost_events/.test(sql) && /SUM\(/.test(sql) ? costRows.shift() ?? [] : [],
}));
vi.mock('../../../database.js', () => ({ query, transaction: vi.fn() }));
vi.mock('../../../redis.js', () => ({
  getRedis: () => ({ get: async () => null, zrangebyscore: async () => [], zremrangebyscore: async () => 0 }),
}));

const { default: trends } = await import('../trends.js');
const { default: live } = await import('../live.js');
const { default: chargeback } = await import('../chargeback.js');
const { generateReport } = await import('../../../chargeback/report-generator.js');
const { config } = await import('../../../config.js');

const app = express().use('/economics', trends, live, chargeback);
const token = jwt.sign({ sub: 'v', role: 'viewer' }, config.jwtSecret, {
  algorithm: 'HS256', issuer: config.jwtIssuer, expiresIn: 600,
});
const get = async (path: string) => {
  const res = await request(app).get(path).set('Authorization', `Bearer ${token}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
};
/** One day of /trends as Postgres returns it. */
const day = (micro: string) => ({
  date: '2026-10-20', cost_cents: String(BigInt(micro) / 1_000_000n), cost_microcents: micro, events: '3',
});

beforeEach(() => {
  costRows = [];
  query.mockClear();
});

describe('GET /economics/trends forecast', () => {
  it('projects the exact cost of each day and rounds down once', async () => {
    costRows = [[day('765000'), day('765000'), day('765000')]];
    const { history, forecast } = (await get('/economics/trends')).body;
    expect(history[0]).toEqual({ date: '2026-10-20', cost_cents: 0, events: 3 });
    expect(forecast).toEqual({
      horizon_days: 14, projected_total_cents: 10, confidence_low_cents: 10, confidence_high_cents: 10, // 10.71
      burn_rate_cents_per_day: 0,
    });
  });

  it('rounds each end of the band once', async () => {
    costRows = [[day('255000'), day('510000'), day('765000')]];
    const { forecast } = (await get('/economics/trends')).body;
    // 7.14 with a band of 2.9149: from 4.2251 to 10.0549
    expect(forecast).toMatchObject({ projected_total_cents: 7, confidence_low_cents: 4, confidence_high_cents: 10 });
  });

  it('has no band for equal days, however large', async () => {
    costRows = [Array.from({ length: 3 }, () => day('9007199254740993000000'))];
    const { forecast } = (await get('/economics/trends')).body;
    expect(forecast.confidence_low_cents).toBe(forecast.projected_total_cents);
    expect(forecast.confidence_high_cents).toBe(forecast.projected_total_cents);
  });

  it('gives whole cents their mean and spread', async () => {
    costRows = [[day('100000000'), day('200000000'), day('300000000')]];
    const { forecast } = (await get('/economics/trends')).body;
    // mean 200, standard deviation 81.6496...
    expect(forecast).toEqual({
      horizon_days: 14, projected_total_cents: 2800, confidence_low_cents: 1656, confidence_high_cents: 3943,
      burn_rate_cents_per_day: 200,
    });
  });
});

describe('GET /economics/live cost rate', () => {
  it.each([
    ['10737418200124999', 42949672800], // 42949672800.499996
    ['10737418200125000', 42949672801], // exactly one half: up
    ['51000000', 204],
    ['0', 0],
  ])('%s micro-cents in 15 minutes', async (micro, rate) => {
    costRows = [[{ window_cost_microcents: micro }]];
    expect((await get('/economics/live')).body.cost_rate_cents_per_hour).toBe(rate);
  });
});

describe('chargeback export', () => {
  const row = {
    project_id: 'p', agent_id: 'a', model: 'm', cost_cents: '0', events: '3', input_tokens: '9', output_tokens: '9',
    cost_microcents: '765000', report_total_cost_cents: '1',
  };

  it('has the exact cost of each row and the total of the export, after the columns there were', async () => {
    costRows = [[row, row], [row, row]];
    expect((await get('/economics/chargeback/export?format=csv')).text.split('\n')).toEqual([
      'project_id,agent_id,model,cost_cents,events,input_tokens,output_tokens,cost_microcents,report_total_cost_cents',
      '"p","a","m","0","3","9","9","765000","1"',
      '"p","a","m","0","3","9","9","765000","1"',
    ]);
    expect((await get('/economics/chargeback/export')).body).toEqual([row, row]);
  });
});

describe('stored chargeback report', () => {
  it('reads totals and models in one query, so that both are of the same moment', async () => {
    const part = (scope_id: string, model: string, cost_microcents: string) =>
      ({ scope_id, model, cost_microcents, total_events: '3', total_input_tokens: '30', total_output_tokens: '6' });
    costRows = [[part('small', 'm1', '1700000'), part('big', 'm1', '1765000'), part('big', 'm2', '765000')]];
    const report = await generateReport('2026-10-01', '2026-10-31', 'project');
    expect(query.mock.calls.filter(([sql]) => /FROM cost_events/.test(sql))).toHaveLength(1);
    expect(report.line_items).toEqual([
      { scope_type: 'project', scope_id: 'big', scope_name: 'big', total_cost_cents: 2, total_events: 6,
        total_input_tokens: 60, total_output_tokens: 12, model_breakdown: { m1: 1, m2: 0 } }, // 2.53
      { scope_type: 'project', scope_id: 'small', scope_name: 'small', total_cost_cents: 1, total_events: 3,
        total_input_tokens: 30, total_output_tokens: 6, model_breakdown: { m1: 1 } }, // 1.7
    ]);
    expect(report.summary).toEqual({ total_cost_cents: 4, total_events: 9, total_savings_cents: 0 }); // 4.23
  });
});
