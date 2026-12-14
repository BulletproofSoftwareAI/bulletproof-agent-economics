// =============================================================================
// GET /health — health/v1 conformance (bulletproof-marketplace contracts/health-v1.md)
// =============================================================================

import { afterEach, describe, it, expect } from 'vitest';
import request from 'supertest';
import express from 'express';
import healthRouter, { setAuditStatusProvider, overallStatus } from '../health.js';
import { connectionErrorCode, noteDatabaseError, noteDatabaseSuccess } from '../../../database.js';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SNAKE = /^[a-z][a-z0-9_]*$/;
// A detail may hold counts, versions and error class names only: no URL, host, path,
// address, token or user content.
const LEAKS = /:\/\/|(?:^|\s)\/[A-Za-z]|\\|@|token|secret|password|EXAMPLE-|\d+\.\d+\.\d+\.\d+/i;
const STATUSES = ['ok', 'degraded', 'down'];
const CHECK_STATUSES = ['ok', 'degraded', 'down', 'off'];

function assertHealthV1(res: request.Response): void {
  const body = res.body;
  expect(res.headers['content-type']).toMatch(/application\/json/);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(body.contract).toBe('health/v1');
  expect(body.name).toBe('agent-economics');
  expect(body.version).toMatch(SEMVER);
  expect(STATUSES).toContain(body.status);
  expect(Array.isArray(body.checks)).toBe(true);
  const names = new Set<string>();
  for (const c of body.checks) {
    expect(Object.keys(c).sort()).toEqual(['detail', 'name', 'status']);
    expect(c.name).toMatch(SNAKE);
    expect(names.has(c.name)).toBe(false);
    names.add(c.name);
    expect(CHECK_STATUSES).toContain(c.status);
    expect(typeof c.detail).toBe('string');
    expect(c.detail).not.toMatch(LEAKS);
  }
  expect(body.status).toBe(overallStatus(body.checks));
  expect(res.status).toBe(body.status === 'down' ? 503 : 200);
}

function buildApp() {
  const app = express();
  app.use('/', healthRouter);
  app.use('/economics', healthRouter);
  return app;
}

const enabledStatus = (over: Record<string, unknown>) => ({
  enabled: true,
  key_id: 'economics-api',
  pending_buffer: 1,
  spool_files: 2,
  spool_bytes: 512,
  rejected_files: 0,
  last_success_at: null,
  last_error: null,
  last_error_at: null,
  ...over,
});

describe('GET /health (health/v1)', () => {
  const app = buildApp();

  afterEach(() => {
    noteDatabaseSuccess();
    setAuditStatusProvider(() => ({ enabled: false, reason: 'not initialized' }));
  });

  it('answers at the contract path and the older path, with the older fields kept', async () => {
    const root = await request(app).get('/health');
    const old = await request(app).get('/economics/health');
    for (const res of [root, old]) {
      assertHealthV1(res);
      expect(res.body.status).toBe('ok');
      expect(res.body.service).toBe('agent-economics');
      expect(typeof res.body.timestamp).toBe('string');
      expect(res.body).toHaveProperty('audit_forwarder');
    }
    expect(root.body.checks).toEqual(old.body.checks);
  });

  it('database is ok and the forwarder off by default', async () => {
    const res = await request(app).get('/health');
    assertHealthV1(res);
    const byName = Object.fromEntries(res.body.checks.map((c: { name: string }) => [c.name, c]));
    expect(byName.database.status).toBe('ok');
    expect(byName.audit_forwarder.status).toBe('off');
  });

  it('a connection failure makes the database down and the answer 503, with the code only', async () => {
    noteDatabaseError(Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), { code: 'ECONNREFUSED' }));
    const res = await request(app).get('/health');
    assertHealthV1(res);
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('down');
    const db = res.body.checks.find((c: { name: string }) => c.name === 'database');
    expect(db).toEqual({ name: 'database', status: 'down', detail: 'ECONNREFUSED' });
  });

  it('the next successful query clears it', async () => {
    noteDatabaseError({ code: '57P01' });
    expect((await request(app).get('/health')).status).toBe(503);
    noteDatabaseSuccess();
    const res = await request(app).get('/health');
    assertHealthV1(res);
    expect(res.body.status).toBe('ok');
  });

  it('a request-level SQL error is not a connection failure', async () => {
    noteDatabaseError({ code: '23505' }); // unique_violation
    noteDatabaseError({ code: '22P02' }); // invalid_text_representation
    noteDatabaseError(new Error('syntax error'));
    const res = await request(app).get('/health');
    assertHealthV1(res);
    expect(res.body.status).toBe('ok');
  });

  it('classifies connection errors by code', () => {
    expect(connectionErrorCode({ code: '08006' })).toBe('08006');
    expect(connectionErrorCode({ code: '53300' })).toBe('53300');
    expect(connectionErrorCode({ code: 'ETIMEDOUT' })).toBe('ETIMEDOUT');
    expect(connectionErrorCode(new Error('Connection terminated unexpectedly'))).toBe('Error');
    expect(connectionErrorCode({ code: '42P01' })).toBeNull();
    expect(connectionErrorCode(null)).toBeNull();
  });

  it('a failing audit forwarder is degraded, not down, and the answer stays 200', async () => {
    setAuditStatusProvider(() => enabledStatus({ last_error: 'http_503', last_error_at: '2026-10-07T00:00:00.000Z' }));
    const res = await request(app).get('/health');
    assertHealthV1(res);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    const fwd = res.body.checks.find((c: { name: string }) => c.name === 'audit_forwarder');
    expect(fwd).toEqual({ name: 'audit_forwarder', status: 'degraded', detail: 'last forward failed; 3 pending' });
  });

  it('a forwarder that recovered after its last error is ok', async () => {
    setAuditStatusProvider(() =>
      enabledStatus({
        last_error: 'http_503',
        last_error_at: '2026-10-07T00:00:00.000Z',
        last_success_at: '2026-10-07T00:01:00.000Z',
      }),
    );
    const res = await request(app).get('/health');
    assertHealthV1(res);
    expect(res.body.status).toBe('ok');
  });

  it('down outranks degraded', async () => {
    setAuditStatusProvider(() => enabledStatus({ last_error: 'http_503', last_error_at: '2026-10-07T00:00:00.000Z' }));
    noteDatabaseError({ code: 'ECONNRESET' });
    const res = await request(app).get('/health');
    assertHealthV1(res);
    expect(res.body.status).toBe('down');
  });

  it('overallStatus ignores off', () => {
    expect(overallStatus([])).toBe('ok');
    expect(overallStatus([{ name: 'a', status: 'off', detail: '' }])).toBe('ok');
    expect(
      overallStatus([
        { name: 'a', status: 'degraded', detail: '' },
        { name: 'b', status: 'off', detail: '' },
      ]),
    ).toBe('degraded');
  });
});
