// =============================================================================
// Auth fails closed when no JWT secret is configured (HTTP + WebSocket).
//
// Regression guard for the WebSocket admin fallback: verifyClient used to hand
// every client a `dev-user` ADMIN identity whenever ECONOMICS_JWT_SECRET was
// unset, and only NODE_ENV=production refused it. An unset NODE_ENV (the
// default for `node dist/api/server.js` and for a container) is not production.
//
// Each case re-imports config + the modules under test with its own env, since
// config is read once at import.
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { WebSocket } from 'ws';

interface Env {
  secret?: string;
  bypass?: string;
  nodeEnv?: string;
}

async function loadModules(env: Env) {
  vi.resetModules();
  vi.stubEnv('ECONOMICS_JWT_SECRET', env.secret ?? '');
  vi.stubEnv('ECONOMICS_AUTH_DEV_BYPASS', env.bypass ?? '');
  vi.stubEnv('NODE_ENV', env.nodeEnv ?? 'test');
  // Production config requires DATABASE_URL; nothing here connects to it.
  vi.stubEnv('DATABASE_URL', 'postgresql://localhost:5432/auth_test_unused');
  const ws = await import('../websocket.js');
  const auth = await import('../middleware/auth.js');
  const { config } = await import('../../config.js');
  const server = await import('../server.js');
  return { ws, auth, config, server };
}

type Mods = Awaited<ReturnType<typeof loadModules>>;

/** Starts a WebSocketManager on an ephemeral 127.0.0.1 port. */
async function startWs(mods: Mods) {
  const httpServer: Server = createServer();
  const manager = new mods.ws.WebSocketManager();
  manager.attach(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  const close = async () => {
    manager.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };
  return { manager, port, close };
}

type Outcome =
  | { kind: 'open'; firstMessage: { type: string; data: { user: string } } }
  | { kind: 'refused'; status: number };

function connect(port: number, headers: Record<string, string> = {}): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/economics/stream`, { headers });
    client.on('unexpected-response', (_req, res) => {
      resolve({ kind: 'refused', status: res.statusCode ?? 0 });
      client.terminate();
    });
    client.on('message', (data) => {
      resolve({ kind: 'open', firstMessage: JSON.parse(data.toString()) });
      client.close();
    });
    client.on('error', (err) => {
      if (!/Unexpected server response/.test(err.message)) reject(err);
    });
  });
}

function connectedRoles(manager: unknown): string[] {
  const clients = (manager as { clients: Set<{ user: { role: string } }> }).clients;
  return [...clients].map((c) => c.user.role);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('WebSocket auth without a JWT secret', () => {
  it('refuses the upgrade by default (NODE_ENV unset/test, no bypass) — never grants admin', async () => {
    const mods = await loadModules({ nodeEnv: 'test' });
    expect(mods.config.jwtSecret).toBe('');
    const ws = await startWs(mods);
    try {
      const outcome = await connect(ws.port);
      expect(outcome).toEqual({ kind: 'refused', status: 500 });
      expect(connectedRoles(ws.manager)).toEqual([]);
    } finally {
      await ws.close();
    }
  });

  it('refuses the upgrade in production even when the dev bypass is set', async () => {
    const mods = await loadModules({ nodeEnv: 'production', bypass: 'true' });
    const ws = await startWs(mods);
    try {
      expect(await connect(ws.port)).toEqual({ kind: 'refused', status: 500 });
    } finally {
      await ws.close();
    }
  });

  it('with the explicit dev bypass, connects as a read-only VIEWER, not admin', async () => {
    const mods = await loadModules({ nodeEnv: 'development', bypass: 'true' });
    const ws = await startWs(mods);
    try {
      const outcome = await connect(ws.port);
      expect(outcome.kind).toBe('open');
      if (outcome.kind === 'open') expect(outcome.firstMessage.data.user).toBe('dev-user');
      // The server-side identity of the connected client.
      const roles = connectedRoles(ws.manager);
      expect(roles).toEqual(['viewer']);
      expect(roles).not.toContain('admin');
    } finally {
      await ws.close();
    }
  });
});

describe('WebSocket auth with a JWT secret (unchanged behaviour)', () => {
  const secret = 'ws-test-' + Math.random().toString(36).slice(2);

  it('rejects a missing token and accepts a valid HS256 token with its own role', async () => {
    const mods = await loadModules({ secret });
    const ws = await startWs(mods);
    try {
      expect(await connect(ws.port)).toEqual({ kind: 'refused', status: 401 });
      const token = jwt.sign({ sub: 'alice', role: 'viewer' }, secret, {
        algorithm: 'HS256',
        issuer: mods.config.jwtIssuer,
        expiresIn: 60,
      });
      const outcome = await connect(ws.port, { Authorization: `Bearer ${token}` });
      expect(outcome.kind).toBe('open');
      if (outcome.kind === 'open') expect(outcome.firstMessage.data.user).toBe('alice');
    } finally {
      await ws.close();
    }
  });
});

describe('HTTP authMiddleware without a JWT secret', () => {
  function buildApp(mods: Mods) {
    const app = express();
    app.get('/whoami', mods.auth.authMiddleware, (req, res) => {
      res.json((req as typeof req & { user?: unknown }).user ?? null);
    });
    return app;
  }

  it('refuses by default (no bypass) instead of granting a dev admin', async () => {
    const mods = await loadModules({ nodeEnv: 'test' });
    const res = await request(buildApp(mods)).get('/whoami');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/JWT secret not set/);
  });

  it('refuses an unset NODE_ENV too (the container default)', async () => {
    const mods = await loadModules({ nodeEnv: '' });
    const res = await request(buildApp(mods)).get('/whoami');
    expect(res.status).toBe(500);
  });

  it('refuses in production even with the bypass set', async () => {
    const mods = await loadModules({ nodeEnv: 'production', bypass: 'true' });
    const res = await request(buildApp(mods)).get('/whoami');
    expect(res.status).toBe(500);
  });

  it('serves the dev identity only with the explicit bypass outside production', async () => {
    const mods = await loadModules({ nodeEnv: 'development', bypass: 'true' });
    const res = await request(buildApp(mods)).get('/whoami');
    expect(res.status).toBe(200);
    expect(res.body.sub).toBe('dev-user');
    // Same identity as the WebSocket: read-only viewer, never admin.
    expect(res.body.role).toBe('viewer');
  });
});

describe('HTTP dev bypass on the real app routes', () => {
  // The database is replaced so no request can reach a real Postgres: a
  // refused admin route must be refused by auth, before any query runs.
  const queryMock = vi.fn(async () => {
    throw new Error('test database: not available');
  });

  async function loadWithDb(env: Env) {
    vi.doMock('../../database.js', () => ({
      query: queryMock,
      transaction: vi.fn(),
      getPool: vi.fn(),
      closePool: vi.fn(),
    }));
    return loadModules(env);
  }

  afterEach(() => {
    vi.doUnmock('../../database.js');
    queryMock.mockClear();
  });

  it('refuses an admin-only route (PUT budget) with 403 under the dev bypass', async () => {
    const mods = await loadWithDb({ nodeEnv: 'development', bypass: 'true' });
    const res = await request(mods.server.createApp())
      .put('/economics/projects/p1/budget')
      .send({ cap_cents: 1 });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Admin access required/);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('still lets the dev bypass through to a read route (auth passes, the handler runs)', async () => {
    const mods = await loadWithDb({ nodeEnv: 'development', bypass: 'true' });
    const res = await request(mods.server.createApp()).get('/economics/projects/p1/budget');
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
    expect(queryMock).toHaveBeenCalled();
  });
});

describe('startup auth posture', () => {
  it('refuses to start in production without a JWT secret', async () => {
    const mods = await loadModules({ nodeEnv: 'production', bypass: 'true' });
    expect(() => mods.server.assertAuthConfigured()).toThrow(/ECONOMICS_JWT_SECRET is required/);
  });

  it('starts (with a warning) outside production', async () => {
    const mods = await loadModules({ nodeEnv: 'development' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => mods.server.assertAuthConfigured()).not.toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
