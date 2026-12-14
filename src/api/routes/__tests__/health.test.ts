// =============================================================================
// GET /economics/health tests (AE-12, T8, E-4)
// =============================================================================

import { describe, it, expect } from 'vitest';
import request from 'supertest';
import express from 'express';
import healthRouter, { setAuditStatusProvider } from '../health.js';

function buildApp() {
  const app = express();
  app.use('/economics', healthRouter);
  return app;
}

describe('GET /economics/health', () => {
  const app = buildApp();

  it('AE-12: reports audit_forwarder before and after a status provider is set; 200 while the database is up', async () => {
    const before = await request(app).get('/economics/health');
    expect(before.status).toBe(200);
    expect(before.body.status).toBe('ok');
    expect(before.body.audit_forwarder).toEqual({ enabled: false, reason: 'not initialized' });

    const status = {
      enabled: true,
      key_id: 'economics-api',
      pending_buffer: 0,
      spool_files: 2,
      spool_bytes: 512,
      rejected_files: 0,
      last_success_at: null,
      last_error: 'http_503',
      last_error_at: '2026-10-07T00:00:00.000Z',
    };
    setAuditStatusProvider(() => status);
    const after = await request(app).get('/economics/health');
    expect(after.status).toBe(200);
    expect(after.body.audit_forwarder).toEqual(status);
  });

  it('stays 200 when the provider throws', async () => {
    setAuditStatusProvider(() => {
      throw new Error('boom');
    });
    const res = await request(app).get('/economics/health');
    expect(res.status).toBe(200);
    expect(res.body.audit_forwarder).toEqual({ enabled: false, reason: 'status unavailable' });
  });
});
