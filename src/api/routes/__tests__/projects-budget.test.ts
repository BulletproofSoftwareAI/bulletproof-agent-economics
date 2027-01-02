// =============================================================================
// GET /economics/projects/:id/budget must never return alerting credentials.
//
// budget_configs can still hold a webhook_secret and a slack_webhook_url from an
// older version (the columns of migration 003 stay), and this endpoint is readable by any authenticated caller, viewers included.
// A `SELECT *` here handed those credentials to every viewer. The database is
// simulated with real column projection, so the assertion is on what a caller
// would actually receive, not just on the SQL text.
// =============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';

// Fixture values are generated per run (EXAMPLE- prefix), never literals.
const FIXTURE_CREDENTIAL = `EXAMPLE-${randomBytes(8).toString('hex')}`;
const FIXTURE_HOOK_URL = `https://hooks.example.com/services/EXAMPLE/${randomBytes(4).toString('hex')}`;

const FULL_ROW: Record<string, unknown> = {
  id: 'b-1',
  scope_type: 'project',
  scope_id: 'proj-1',
  cap_cents: 10_000,
  period_type: 'monthly',
  threshold_monitor_pct: 60,
  threshold_warn_pct: 80,
  threshold_throttle_pct: 90,
  threshold_pause_pct: 100,
  inheritance_strategy: 'POOL',
  agent_weights: null,
  alert_channels: ['slack', 'webhook'],
  email_recipients: [],
  slack_webhook_url: FIXTURE_HOOK_URL,
  webhook_url: 'https://alerts.example.com/hook',
  webhook_secret: FIXTURE_CREDENTIAL,
  created_by: 'admin',
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
};

const seenSql: string[] = [];

/** Minimal projection: honours `SELECT *` or an explicit column list. */
function project(sql: string): Record<string, unknown> {
  const m = /SELECT\s+([\s\S]+?)\s+FROM\s+budget_configs/i.exec(sql);
  if (!m) throw new Error(`unexpected SQL in test: ${sql}`);
  const list = m[1].trim();
  if (list === '*') return { ...FULL_ROW };
  const out: Record<string, unknown> = {};
  for (const col of list.split(',').map((c) => c.trim())) {
    if (!(col in FULL_ROW)) throw new Error(`unknown column ${col}`);
    out[col] = FULL_ROW[col];
  }
  return out;
}

vi.mock('../../../database.js', () => ({
  query: vi.fn(async (sql: string) => {
    seenSql.push(sql);
    if (!/SELECT[\s\S]+budget_configs/.test(sql)) return { rows: [], rowCount: 1 };
    return { rows: [project(sql)], rowCount: 1 };
  }),
}));

vi.mock('../../../budget/budget-state.js', () => ({
  getProjectBudget: vi.fn(async () => ({ spent_cents: 1234, cap_cents: 10_000 })),
  setProjectBudgetCap: vi.fn(),
}));

const { default: projectsRouter } = await import('../projects.js');
const { config } = await import('../../../config.js');

function viewerToken(role = 'viewer'): string {
  return jwt.sign({ sub: 'user-1', role }, config.jwtSecret, {
    algorithm: 'HS256',
    issuer: config.jwtIssuer,
    expiresIn: 60,
  });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/economics', projectsRouter);
  return app;
}

describe('GET /economics/projects/:id/budget (credential exposure)', () => {
  beforeEach(() => {
    seenSql.length = 0;
  });

  it('runs with a JWT secret configured (test precondition)', () => {
    expect(config.jwtSecret.length).toBeGreaterThan(0);
  });

  it('returns the budget config to a viewer WITHOUT webhook_secret or slack_webhook_url', async () => {
    const res = await request(buildApp())
      .get('/economics/projects/proj-1/budget')
      .set('Authorization', `Bearer ${viewerToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.config).toBeTruthy();
    expect(res.body.config.cap_cents).toBe(10_000);
    expect(res.body.config).not.toHaveProperty('webhook_secret');
    expect(res.body.config).not.toHaveProperty('slack_webhook_url');
    expect(res.body.config).not.toHaveProperty('webhook_url');
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(FIXTURE_CREDENTIAL);
    expect(raw).not.toContain(FIXTURE_HOOK_URL);
  });

  it('never issues a wildcard select against budget_configs', async () => {
    await request(buildApp())
      .get('/economics/projects/proj-1/budget')
      .set('Authorization', `Bearer ${viewerToken()}`);
    const budgetSql = seenSql.filter((s) => /FROM\s+budget_configs/i.test(s));
    expect(budgetSql.length).toBe(1);
    expect(budgetSql[0]).not.toMatch(/SELECT\s+\*/i);
  });
});

describe('PUT /economics/projects/:id/budget', () => {
  const put = (body: Record<string, unknown>) => request(buildApp())
    .put('/economics/projects/proj-1/budget')
    .set('Authorization', `Bearer ${viewerToken('admin')}`)
    .send(body);

  beforeEach(() => {
    seenSql.length = 0;
  });

  it.each([
    'period_type', 'inheritance_strategy', 'agent_weights', 'threshold_monitor_pct', 'threshold_warn_pct',
    'threshold_throttle_pct', 'threshold_pause_pct', 'alert_channels', 'slack_webhook_url', 'email_recipients',
    'webhook_url', 'webhook_secret',
  ])('refuses %s, which has no effect, and stores nothing', async (field) => {
    const res = await put({ cap_cents: 500, [field]: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(field);
    expect(seenSql).toEqual([]);
  });

  it('stores a cap', async () => {
    expect((await put({ cap_cents: 500 })).status).toBe(200);
    expect(seenSql.some((sql) => /INSERT INTO budget_configs/.test(sql))).toBe(true);
  });
});
