// =============================================================================
// WebSocket upgrade Origin check (security review 2026-11-10).
// WebSockets are not subject to CORS, so a page on any site could open
// /economics/stream through a proxy that adds the Authorization header (the
// dashboard image's nginx does). The upgrade must refuse an Origin that is not
// in the REST CORS allowlist, and still serve clients that send no Origin.
// A real HTTP server on an ephemeral loopback port, a real ws client.
// =============================================================================

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import jwt from 'jsonwebtoken';
import { config } from '../../config.js';
import { WebSocketManager } from '../websocket.js';

let server: http.Server;
let manager: WebSocketManager;
let url: string;

function token(): string {
  return jwt.sign({ sub: 'viewer-1', role: 'viewer' }, config.jwtSecret, {
    algorithm: 'HS256',
    issuer: config.jwtIssuer,
    expiresIn: '5m',
  });
}

/** Resolves with 'open' or with the HTTP status of a refused upgrade. */
function connect(headers: Record<string, string>): Promise<'open' | number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => {
      ws.close();
      resolve('open');
    });
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.on('error', (err) => {
      // 'unexpected-response' already resolved for refused upgrades.
      if (!/Unexpected server response/.test(String(err))) reject(err);
    });
  });
}

beforeAll(async () => {
  server = http.createServer();
  manager = new WebSocketManager();
  manager.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/economics/stream`;
});

afterAll(async () => {
  manager.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('WebSocket upgrade Origin check', () => {
  it('refuses a foreign Origin even with a valid token', async () => {
    const result = await connect({
      Authorization: `Bearer ${token()}`,
      Origin: 'https://attacker.example',
    });
    expect(result).toBe(403);
  });

  it('refuses a foreign Origin before looking at credentials', async () => {
    expect(await connect({ Origin: 'https://attacker.example' })).toBe(403);
  });

  it('refuses an Origin that only shares a prefix with an allowed one', async () => {
    const result = await connect({
      Authorization: `Bearer ${token()}`,
      Origin: `${config.allowedOrigins[0]}.attacker.example`,
    });
    expect(result).toBe(403);
  });

  it('accepts every Origin in the REST CORS allowlist', async () => {
    expect(config.allowedOrigins.length).toBeGreaterThan(0);
    for (const origin of config.allowedOrigins) {
      const result = await connect({ Authorization: `Bearer ${token()}`, Origin: origin });
      expect(result).toBe('open');
    }
  });

  it('accepts an authenticated client that sends no Origin (non-browser)', async () => {
    expect(await connect({ Authorization: `Bearer ${token()}` })).toBe('open');
  });

  it('still requires authentication when no Origin is sent', async () => {
    expect(await connect({})).toBe(401);
  });
});
