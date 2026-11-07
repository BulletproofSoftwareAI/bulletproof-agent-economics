// =============================================================================
// AE-11b (T8, REQ-OBS-005): RUNTIME wiring of the audit forwarder.
// AE-11 pins which source files call auditBridge.emit; it cannot tell whether
// the production composition root actually hands those emitters the bridge.
// This test builds the real composition root (wireAuditedSystems + createApp),
// asserts every production emitter holds the SAME non-null AuditBusBridge, and
// drives a real HTTP request through the production app until the resulting
// audit event reaches a stub E-2 receiver.
//
// Scope: the 5 emitters that have a production caller. GracefulDegradation,
// ChargebackEngine and CacheInvalidator have no production caller (they are
// only re-exported from src/index.ts); see the T8 remediation report.
// =============================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

// The route logs a preview row to Postgres before emitting; that write is
// non-fatal by design. Fail it immediately instead of waiting on a connect timeout.
vi.mock('../../database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../database.js')>();
  return {
    ...actual,
    query: vi.fn(async () => {
      throw new Error('database offline (AE-11b)');
    }),
  };
});

import { AuditBusBridge, type WireAuditEvent } from '../audit-bus-bridge.js';
import { createApp, wireAuditedSystems } from '../../api/server.js';
import { config } from '../../config.js';
import { ECONOMICS_EVENT_TYPES } from '../../types.js';

const TEST_KEY = randomBytes(24).toString('hex');
const TEST_URL = 'http://127.0.0.1:9/v1/audit/events';

/** Stub E-2 receiver: records every delivered event and answers per the E-2 contract. */
function makeE2Stub() {
  const received: WireAuditEvent[] = [];
  const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const events = (JSON.parse(String(init?.body ?? '')) as { events: WireAuditEvent[] }).events;
    received.push(...events);
    const results = events.map((e, index) => ({ index, event_id: e.event_id, status: 'inserted' }));
    return new Response(
      JSON.stringify({ accepted: events.length, inserted: events.length, duplicates: 0, rejected: 0, results }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  return { received, fetchImpl: fetchImpl as unknown as typeof fetch };
}

function authHeader(): Record<string, string> {
  if (!config.jwtSecret) return {};
  const token = jwt.sign({ sub: 'ae-11b', role: 'admin' }, config.jwtSecret, {
    algorithm: 'HS256',
    issuer: config.jwtIssuer,
    expiresIn: 300,
  });
  return { Authorization: `Bearer ${token}` };
}

describe('AE-11b audit bridge runtime wiring', () => {
  let spoolDir: string;
  let bridge: AuditBusBridge;
  let stub: ReturnType<typeof makeE2Stub>;

  beforeEach(() => {
    spoolDir = mkdtempSync(join(tmpdir(), 'ae11b-'));
    stub = makeE2Stub();
    bridge = new AuditBusBridge({
      ingestUrl: TEST_URL,
      secret: TEST_KEY,
      spoolDir,
      batchIntervalMs: 1,
      fetchImpl: stub.fetchImpl,
    });
  });

  afterEach(() => {
    bridge.close();
    rmSync(spoolDir, { recursive: true, force: true });
  });

  it('hands the same non-null bridge to every production emitter', () => {
    const wired = wireAuditedSystems(bridge, () => {});
    const emitters = {
      tokenOptimizer: wired.tokenOptimizer,
      anomalyDetector: wired.anomalyDetector,
      budgetController: wired.budgetController,
      meteringEngine: wired.meteringEngine,
      modelRouter: wired.modelRouter,
    };
    for (const [name, emitter] of Object.entries(emitters)) {
      const held = (emitter as unknown as { auditBridge: AuditBusBridge | null }).auditBridge;
      expect(held, name).not.toBeNull();
      expect(held, name).toBe(bridge);
    }
  });

  it('delivers a model-routing event from POST /economics/route to the E-2 receiver', async () => {
    wireAuditedSystems(bridge, () => {});
    const app = createApp();

    const res = await request(app)
      .post('/economics/route')
      .set(authHeader())
      .send({ taskDescription: 'fix a typo in the README', agentId: 'ae-11b-agent' });
    expect(res.status).toBe(200);

    await bridge.flush();

    const routed = stub.received.filter(
      (e) => e.event_type === ECONOMICS_EVENT_TYPES.MODEL_ROUTED && e.agent_id === 'ae-11b-agent',
    );
    expect(routed).toHaveLength(1);
    expect(routed[0].detail).toMatchObject({ selected_tier: res.body.model_tier });
  });
});
