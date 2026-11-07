// =============================================================================
// The per-IP limiter runs before the body parser on every path.
//
// A review found that the global 1 MB JSON parser ran ahead of any rate limit
// on paths outside the /economics mount (`POST /nope`, `//economics/events`,
// `/economics%2Fevents`): each unauthenticated request cost a full 1 MB parse,
// with no limit at all. Now the per-IP limiter (RATE_LIMIT_PER_MINUTE) is the
// first thing every non-ingest request meets, and the 1 MB parser is mounted on
// /economics only, behind it. Paths outside /economics are never parsed; paths
// inside it are parsed only while the address is within its budget.
//
// "Not parsed" is proven by counting JSON.parse calls on the request body (each
// body carries a marker the test's own HTTP client never sees in a response).
// These tests drive the real createApp() with a stub metering engine.
// Floods use a raw keep-alive client: a server that answers before reading a
// 1 MB upload resets a non-keep-alive connection mid-write (EPIPE/ECONNRESET),
// while on a keep-alive connection it discards the unread body and answers.
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const MARKER = 'UNKNOWN-PATH-BODY-MARKER';
// Valid JSON just under the 1 MB parser limit, so a parser in front of the
// limiter would read and JSON.parse every byte of it.
const ONE_MB_BODY = JSON.stringify({ marker: MARKER, pad: 'x'.repeat(1_000_000) });

const servers: Server[] = [];
const agents: http.Agent[] = [];
let parseSpy: ReturnType<typeof vi.spyOn> | undefined;

async function startApp(perIp?: string) {
  vi.resetModules();
  vi.stubEnv('RATE_LIMIT_PER_MINUTE', perIp);
  const { createApp } = await import('../server.js');
  const events = await import('../routes/events.js');
  const { config } = await import('../../config.js');
  const { knownTiers } = await import('../../metering/pricing-registry.js');
  const recordCostEvent = vi.fn(async () => ({ event_id: 'evt-1', cost_cents: 1 }));
  events.setMeteringEngine({ recordCostEvent } as unknown as Parameters<typeof events.setMeteringEngine>[0]);

  const server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  servers.push(server);

  const adminAuth = `Bearer ${jwt.sign({ sub: 'agent-host-a', role: 'admin' }, config.jwtSecret, {
    algorithm: 'HS256',
    issuer: config.jwtIssuer,
    expiresIn: 60,
  })}`;
  const badAuth = `Bearer ${jwt.sign({ sub: 'attacker', role: 'admin' }, 'not-the-server-secret', {
    algorithm: 'HS256',
    issuer: config.jwtIssuer,
    expiresIn: 60,
  })}`;
  const event = {
    agent_id: 'agent-1',
    session_id: 'session-1',
    project_id: 'project-1',
    model: 'example-model',
    routed_tier: knownTiers()[0],
  };
  const port = (server.address() as AddressInfo).port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  /** POSTs `body` to the raw request-target `path` with a bad token; resolves to the status. */
  const flood = (path: string, body = ONE_MB_BODY) => new Promise<number>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path,
      agent,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: badAuth,
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(body);
  });
  const ingest = () => request(server).post('/economics/events').set('Authorization', adminAuth).send(event);

  parseSpy = vi.spyOn(JSON, 'parse');
  /** How many times the server handed a flood body to JSON.parse. */
  const bodyParses = () => parseSpy!.mock.calls.filter(([text]) => String(text).includes(MARKER)).length;
  return { server, flood, ingest, bodyParses, recordCostEvent };
}

async function statuses(n: number, send: () => PromiseLike<number | { status: number }>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = await send();
    out.push(typeof r === 'number' ? r : r.status);
  }
  return out;
}

afterEach(async () => {
  parseSpy?.mockRestore();
  parseSpy = undefined;
  agents.splice(0).forEach((a) => a.destroy());
  vi.unstubAllEnvs();
  vi.resetModules();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe('per-IP limit ahead of the body parser', () => {
  // Paths the /economics mount does not match: no router answers them.
  const outsideMount = ['/nope', '/', '//economics/events', '/economics%2Fevents'];

  for (const path of outsideMount) {
    it(`limits a 1 MB flood to ${path} (429) and never parses a body`, async () => {
      const app = await startApp('3');
      const res = await statuses(10, () => app.flood(path));
      expect(res).toEqual([404, 404, 404, 429, 429, 429, 429, 429, 429, 429]);
      expect(app.bodyParses()).toBe(0);
      expect(app.recordCostEvent).not.toHaveBeenCalled();
    });
  }

  it('answers a malformed 1 MB body outside /economics with 404/429, never the parser\'s 400', async () => {
    const app = await startApp('2');
    const malformed = `{"marker": "${MARKER}", "pad": "${'x'.repeat(1_000_000)}`;
    expect(await statuses(4, () => app.flood('/nope', malformed))).toEqual([404, 404, 429, 429]);
    expect(app.bodyParses()).toBe(0);
  });

  it('stops parsing unknown /economics paths once the address is over budget', async () => {
    const app = await startApp('3');
    // In budget: limiter, then parser, then auth refuses the bad token (401).
    // Over budget: the limiter answers 429 before the parser runs.
    const res = await statuses(10, () => app.flood('/economics/nope'));
    expect(res).toEqual([401, 401, 401, 429, 429, 429, 429, 429, 429, 429]);
    expect(app.bodyParses()).toBe(3);
  });

  it('counts unknown paths in the same per-IP bucket as /economics', async () => {
    const app = await startApp('3');
    expect(await statuses(3, () => app.flood('/nope'))).toEqual([404, 404, 404]);
    expect((await request(app.server).get('/economics/projects/p1')).status).toBe(429);
  });

  it('never blocks a valid admin ingest token, even after an unknown-path flood exhausted the address', async () => {
    const app = await startApp('3');
    await statuses(10, () => app.flood('/nope'));
    expect((await statuses(20, app.ingest)).filter((s) => s !== 201)).toEqual([]);
    expect(app.recordCostEvent).toHaveBeenCalledTimes(20);
  });
});
