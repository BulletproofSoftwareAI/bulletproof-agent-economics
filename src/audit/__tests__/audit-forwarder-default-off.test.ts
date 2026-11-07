// =============================================================================
// The governance audit forwarder (REQ-OBS-005) is OFF unless
// AUDIT_FORWARDER_ENABLED=true. It needs a separate audit-ingest receiver, so a
// fresh install must not create a spool, start timers or make network calls.
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import express from 'express';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

async function load(env: Record<string, string>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const { config } = await import('../../config.js');
  const server = await import('../../api/server.js');
  const health = await import('../../api/routes/health.js');
  return { config, server, health };
}

describe('audit forwarder default', () => {
  it('is disabled when AUDIT_FORWARDER_ENABLED is unset', async () => {
    const { config } = await load({ AUDIT_FORWARDER_ENABLED: '' });
    expect(config.auditForwarderEnabled).toBe(false);
  });

  it('when disabled: no bridge, no spool directory, no fetch, health reports enabled:false', async () => {
    const spoolRoot = mkdtempSync(join(tmpdir(), 'ae-off-'));
    const spoolDir = join(spoolRoot, 'spool');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { server, health } = await load({ AUDIT_FORWARDER_ENABLED: '', AUDIT_SPOOL_DIR: spoolDir });
      const bridge = server.createAuditBridge();
      expect(bridge).toBeUndefined();

      // The emitters accept a missing bridge.
      const wired = server.wireAuditedSystems(bridge, () => {});
      expect((wired.modelRouter as unknown as { auditBridge: unknown }).auditBridge).toBeNull();

      expect(existsSync(spoolDir)).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      const app = express();
      app.use('/economics', health.default);
      const res = await request(app).get('/economics/health');
      expect(res.status).toBe(200);
      expect(res.body.audit_forwarder.enabled).toBe(false);
      expect(res.body.audit_forwarder.reason).toMatch(/AUDIT_FORWARDER_ENABLED/);
    } finally {
      rmSync(spoolRoot, { recursive: true, force: true });
    }
  });

  it('when enabled: a bridge is created and its status is on /economics/health', async () => {
    const spoolRoot = mkdtempSync(join(tmpdir(), 'ae-on-'));
    const spoolDir = join(spoolRoot, 'spool');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { server, health } = await load({
      AUDIT_FORWARDER_ENABLED: 'true',
      AUDIT_SPOOL_DIR: spoolDir,
      GOVERNANCE_AUDIT_INGEST_URL: 'http://127.0.0.1:9/v1/audit/events',
    });
    const bridge = server.createAuditBridge();
    try {
      expect(bridge).toBeDefined();
      expect(existsSync(join(spoolDir, 'rejected'))).toBe(true);
      const app = express();
      app.use('/economics', health.default);
      const res = await request(app).get('/economics/health');
      expect(res.body.audit_forwarder).toHaveProperty('spool_files');
      expect(res.body.audit_forwarder).toHaveProperty('key_id', 'economics-api');
    } finally {
      bridge?.close();
      rmSync(spoolRoot, { recursive: true, force: true });
    }
  });

  it('the default ingest URL is localhost, not a deployment-specific host', async () => {
    const { config } = await load({ GOVERNANCE_AUDIT_INGEST_URL: '' });
    expect(new URL(config.auditIngestUrl).hostname).toBe('localhost');
  });
});
