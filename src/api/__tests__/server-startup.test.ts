// =============================================================================
// startServer() runs its fail-fast checks before it serves anything.
//
// assertAuthConfigured() and getPricingTable() each have unit tests, but a
// regression that stopped startServer() from CALLING them would still pass
// those. These tests drive startServer() itself. node:http is replaced with a
// fake server so nothing binds a port: a refused start must reject before
// listen() is reached, and a valid configuration must reach listen() once.
// =============================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface StartEnv {
  nodeEnv: string;
  secret?: string;
  pricingFile?: string;
}

const listen = vi.fn();

function fakeServer() {
  return Object.assign(new EventEmitter(), {
    listen,
    close: vi.fn((cb?: () => void) => cb?.()),
    address: () => null,
  });
}

let dir: string;
let signalListeners: { term: Function[]; int: Function[] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ae-startup-'));
  signalListeners = {
    term: process.listeners('SIGTERM'),
    int: process.listeners('SIGINT'),
  };
  listen.mockClear();
});

afterEach(() => {
  // startServer() registers SIGTERM/SIGINT shutdown handlers; drop ours.
  for (const fn of process.listeners('SIGTERM')) {
    if (!signalListeners.term.includes(fn)) process.removeListener('SIGTERM', fn as never);
  }
  for (const fn of process.listeners('SIGINT')) {
    if (!signalListeners.int.includes(fn)) process.removeListener('SIGINT', fn as never);
  }
  rmSync(dir, { recursive: true, force: true });
  vi.doUnmock('node:http');
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadServer(env: StartEnv) {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', env.nodeEnv);
  vi.stubEnv('ECONOMICS_JWT_SECRET', env.secret ?? '');
  vi.stubEnv('ECONOMICS_AUTH_DEV_BYPASS', '');
  vi.stubEnv('ECONOMICS_PRICING_FILE', env.pricingFile ?? '');
  vi.stubEnv('AUDIT_FORWARDER_ENABLED', 'false');
  // Production config requires DATABASE_URL; the pool is lazy and never used here.
  vi.stubEnv('DATABASE_URL', 'postgresql://localhost:5432/startup_test_unused');
  vi.doMock('node:http', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:http')>();
    return { ...actual, default: actual, createServer: () => fakeServer() };
  });
  return import('../server.js');
}

function writePricing(body: unknown): string {
  const p = join(dir, 'pricing.json');
  writeFileSync(p, JSON.stringify(body));
  return p;
}

describe('startServer() fail-fast wiring', () => {
  it('refuses to start in production without a JWT secret (assertAuthConfigured is called)', async () => {
    const server = await loadServer({ nodeEnv: 'production' });
    await expect(server.startServer()).rejects.toThrow(/ECONOMICS_JWT_SECRET is required/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('refuses to start with an invalid pricing file (getPricingTable is called)', async () => {
    const pricingFile = writePricing({
      tiers: { 'custom-tier': { input_cents_per_million: -1, bogus: 1 } },
    });
    const server = await loadServer({ nodeEnv: 'production', secret: 'startup-test-secret', pricingFile });
    await expect(server.startServer()).rejects.toThrow(/ECONOMICS_PRICING_FILE is invalid/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('starts (reaches listen) with a secret and a valid custom-tier pricing file', async () => {
    const pricingFile = writePricing({
      tiers: { 'custom-tier': { input_cents_per_million: 100, output_cents_per_million: 200 } },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const server = await loadServer({ nodeEnv: 'production', secret: 'startup-test-secret', pricingFile });
      await expect(server.startServer()).resolves.toBeUndefined();
      expect(listen).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});
