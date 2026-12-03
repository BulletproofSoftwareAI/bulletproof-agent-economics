// =============================================================================
// Cost-event ingest (POST /economics/events) has its own rate limit.
//
// Every local agent posts cost events from the same address, so the per-IP
// /economics limit (RATE_LIMIT_PER_MINUTE, default 120) used to drop events
// under normal load. Ingest is now outside that bucket and limited per verified
// token subject instead (RATE_LIMIT_INGEST_PER_MINUTE, default 1200). The token
// is checked from the headers before the body is read: refused requests
// (401/403) are counted per IP (RATE_LIMIT_PER_MINUTE) and their body is never
// parsed, while valid admin tokens skip that per-IP count, so one client's bad
// tokens never block another's events. These tests drive the real createApp()
// with a stub metering engine (no database).
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'node:http';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const servers: Server[] = [];

async function startApp(env: { perIp?: string; ingest?: string } = {}) {
  vi.resetModules();
  // undefined removes the variable, so the default applies.
  vi.stubEnv('RATE_LIMIT_PER_MINUTE', env.perIp);
  vi.stubEnv('RATE_LIMIT_INGEST_PER_MINUTE', env.ingest);
  const { createApp } = await import('../server.js');
  const events = await import('../routes/events.js');
  const { config } = await import('../../config.js');
  const { knownTiers } = await import('../../metering/pricing-registry.js');
  const recordCostEvent = vi.fn(async () => ({ event_id: 'evt-1', cost_cents: 1 }));
  events.setMeteringEngine({ recordCostEvent } as unknown as Parameters<typeof events.setMeteringEngine>[0]);

  const server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  servers.push(server);

  const token = (sub: string, role: 'admin' | 'viewer' = 'admin') => jwt.sign({ sub, role }, config.jwtSecret, {
    algorithm: 'HS256',
    issuer: config.jwtIssuer,
    expiresIn: 60,
  });
  // Right shape, wrong key: fails signature verification (401).
  const badToken = jwt.sign({ sub: 'attacker', role: 'admin' }, 'not-the-server-secret', {
    algorithm: 'HS256',
    issuer: config.jwtIssuer,
    expiresIn: 60,
  });
  const body = {
    agent_id: 'agent-1',
    session_id: 'session-1',
    project_id: 'project-1',
    model: 'example-model',
    routed_tier: knownTiers()[0],
  };
  const ingest = (sub = 'agent-host-a') =>
    request(server).post('/economics/events').set('Authorization', `Bearer ${token(sub)}`).send(body);
  const other = () => request(server).get('/economics/projects/p1');
  const ingestWith = (authorization: string, payload: unknown = body) =>
    request(server).post('/economics/events').set('Authorization', authorization).send(payload as object);
  const badIngest = (payload: unknown = body) => ingestWith(`Bearer ${badToken}`, payload);
  const viewerIngest = () => ingestWith(`Bearer ${token('viewer-1', 'viewer')}`);
  const adminAuth = (sub = 'agent-host-a') => `Bearer ${token(sub)}`;
  return { server, ingest, other, body, recordCostEvent, badIngest, viewerIngest, ingestWith, adminAuth, badToken };
}

async function statuses(n: number, send: () => request.Test): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await send()).status);
  return out;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe('POST /economics/events rate limit', () => {
  it('is not counted against, or blocked by, the per-IP limit', async () => {
    const app = await startApp({ perIp: '3' });
    // Ingest well past the per-IP limit: every event is recorded.
    expect(await statuses(6, () => app.ingest())).toEqual([201, 201, 201, 201, 201, 201]);
    expect(app.recordCostEvent).toHaveBeenCalledTimes(6);
    // The per-IP bucket is untouched by ingest, then exhausted by other routes.
    expect(await statuses(4, app.other)).toEqual([401, 401, 401, 429]);
    // An exhausted per-IP bucket does not block ingest.
    expect((await app.ingest()).status).toBe(201);
  });

  it('limits each token subject to RATE_LIMIT_INGEST_PER_MINUTE', async () => {
    const app = await startApp({ ingest: '3' });
    expect(await statuses(3, () => app.ingest('agent-host-a'))).toEqual([201, 201, 201]);
    const over = await app.ingest('agent-host-a');
    expect(over.status).toBe(429);
    expect(over.body).toEqual({ error: 'rate limit exceeded' });
    expect(over.headers['ratelimit-policy']).toBe('3;w=60');
    expect(app.recordCostEvent).toHaveBeenCalledTimes(3);
    // A different token subject has its own bucket.
    expect((await app.ingest('agent-host-b')).status).toBe(201);
  });

  it('defaults to 1200 events a minute per token subject', async () => {
    const app = await startApp();
    const res = await app.ingest();
    expect(res.status).toBe(201);
    expect(res.headers['ratelimit-policy']).toBe('1200;w=60');
  });

  it('refuses ingest without a valid token before the per-subject limiter or the metering engine', async () => {
    const app = await startApp({ ingest: '1' });
    const noToken = await statuses(3, () => request(app.server).post('/economics/events').send(app.body));
    expect(noToken).toEqual([401, 401, 401]);
    expect(app.recordCostEvent).not.toHaveBeenCalled();
    // Refused requests did not use up the token's ingest budget.
    expect((await app.ingest()).status).toBe(201);
  });

  it('cuts off bad-token ingest from one IP after RATE_LIMIT_PER_MINUTE refusals (default 120)', async () => {
    const app = await startApp();
    const res = await statuses(130, () => app.badIngest());
    expect(res.slice(0, 120)).toEqual(Array(120).fill(401));
    expect(res.slice(120)).toEqual(Array(10).fill(429));
    expect(res[120]).toBe(429);
    expect(app.recordCostEvent).not.toHaveBeenCalled();
  });

  it('never 429s a valid-token request because of other clients\' refusals from the same IP', async () => {
    const app = await startApp();
    // 130 bad tokens from 127.0.0.1: the address is over its refusal budget.
    const bad = await statuses(130, () => app.badIngest());
    expect(bad.filter((s) => s === 429)).toHaveLength(10);
    // A valid admin token from the same address is still accepted...
    const ok = await app.ingest();
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ recorded: true });
    // ...and still gets validation errors, not 429.
    const invalid = await app.ingestWith(app.adminAuth(), { ...app.body, routed_tier: 'no-such-tier' });
    expect(invalid.status).toBe(400);
    // Many valid requests in a row while the address stays over budget.
    expect((await statuses(50, () => app.ingest())).filter((s) => s !== 201)).toEqual([]);
    expect(app.recordCostEvent).toHaveBeenCalledTimes(51);
    // The address is still over budget for bad tokens.
    expect((await app.badIngest()).status).toBe(429);
  });

  it('counts missing-token (401) and viewer-token (403) refusals in the same per-IP bucket', async () => {
    const app = await startApp({ perIp: '4' });
    const noToken = () => request(app.server).post('/economics/events').send(app.body);
    expect(await statuses(2, noToken)).toEqual([401, 401]);
    expect(await statuses(2, app.viewerIngest)).toEqual([403, 403]);
    // Over the limit: refused callers get 429...
    expect((await app.viewerIngest()).status).toBe(429);
    expect((await noToken()).status).toBe(429);
    expect(app.recordCostEvent).not.toHaveBeenCalled();
    // ...but a valid admin token from the same address is not blocked.
    expect((await app.ingest()).status).toBe(201);
  });

  it('does not throttle an authenticated agent at 300 events a minute', async () => {
    const app = await startApp();
    const res = await statuses(300, () => app.ingest());
    expect(res.filter((s) => s !== 201)).toEqual([]);
    expect(app.recordCostEvent).toHaveBeenCalledTimes(300);
    // Accepted events did not use up the refusal budget: 120 bad tokens still get 401 first.
    const bad = await statuses(121, () => app.badIngest());
    expect(bad.slice(0, 120)).toEqual(Array(120).fill(401));
    expect(bad[120]).toBe(429);
  });

  it('checks the token before parsing the body', async () => {
    const app = await startApp();
    const malformed = (authorization?: string) => {
      const req = request(app.server).post('/economics/events').set('Content-Type', 'application/json');
      if (authorization) req.set('Authorization', authorization);
      return req.send('{"not": json');
    };
    // No token / bad token: refused on the token (401). Had the body been parsed
    // first, the malformed JSON would have produced 400.
    expect((await malformed()).status).toBe(401);
    expect((await malformed(`Bearer ${app.badToken}`)).status).toBe(401);
    // A valid token gets as far as the parser, which rejects the body.
    expect((await malformed(app.adminAuth())).status).toBe(400);
    expect(app.recordCostEvent).not.toHaveBeenCalled();
  });

  it('never parses the body of a refused request, under or over the refusal budget', async () => {
    const app = await startApp({ perIp: '3' });
    const parse = vi.spyOn(JSON, 'parse');
    const malformed = (authorization?: string) => {
      const req = request(app.server).post('/economics/events').set('Content-Type', 'application/json');
      if (authorization) req.set('Authorization', authorization);
      return req.send('{"not": json');
    };
    const refused = [
      (await malformed()).status,
      (await malformed(`Bearer ${app.badToken}`)).status,
      (await malformed(`Bearer ${app.badToken}`)).status,
      (await malformed(`Bearer ${app.badToken}`)).status,
      (await malformed()).status,
    ];
    // 401 until the budget is used, then 429; never 400 (which parsing would give).
    expect(refused).toEqual([401, 401, 401, 429, 429]);
    // The server never handed a request body to JSON.parse. (The test's own HTTP
    // client parses the JSON responses, so only body-shaped calls are counted.)
    const bodyParses = parse.mock.calls.filter(([text]) => String(text).includes('"not"'));
    expect(bodyParses).toEqual([]);
    // Control: a valid token over the same address reaches the parser (400).
    expect((await malformed(app.adminAuth())).status).toBe(400);
    expect(parse.mock.calls.filter(([text]) => String(text).includes('"not"')).length).toBeGreaterThan(0);
    parse.mockRestore();
  });

  it('caps the ingest body at 64 KB', async () => {
    const app = await startApp();
    const big = { ...app.body, padding: 'x'.repeat(200 * 1024) };
    expect((await app.ingestWith(app.adminAuth(), big)).status).toBe(413);
    expect((await app.ingestWith(app.adminAuth(), { ...app.body, padding: 'x'.repeat(1024) })).status).toBe(201);
    expect(app.recordCostEvent).toHaveBeenCalledTimes(1);
  });

  it('keeps the per-IP limit on every other /economics route', async () => {
    const app = await startApp({ perIp: '2', ingest: '100' });
    expect(await statuses(3, app.other)).toEqual([401, 401, 429]);
    const health = await request(app.server).get('/economics/health');
    expect(health.status).toBe(429);
  });
});

// Every spelling of the ingest path that Express routes to the events router
// must go through the same limits as the canonical one. A review found that
// `/economics//events` skipped both: the per-IP limiter's skip and the token gate
// decided "is this ingest" with two different matchers, so 20,000 bad-token
// requests got 403 and none got 429. One predicate now decides both.
describe('POST /economics/events path variants', () => {
  // Express matches '/events' case-insensitively with an optional trailing slash.
  // Express 5 no longer lets the '/economics' mount absorb an extra slash, so
  // '/economics//events' is not routed to ingest (Express 4 routed it).
  const routedToIngest = [
    '/economics/events/',
    '/Economics/events',
    '/ECONOMICS/EVENTS/',
  ];
  // Spellings Express does not route to the events router.
  const notIngest = [
    '/economics//events',
    '/economics//events/',
    '/economics///events',
    '/economics/%65vents',
    '/economics/%2Fevents',
    '/economics/events%2F',
  ];

  for (const path of [...routedToIngest, ...notIngest]) {
    it(`limits bad-token requests to ${path}`, async () => {
      const app = await startApp({ perIp: '3' });
      const send = () => request(app.server).post(path).set('Authorization', `Bearer ${app.badToken}`).send(app.body);
      expect(await statuses(5, send)).toEqual([401, 401, 401, 429, 429]);
      expect(app.recordCostEvent).not.toHaveBeenCalled();
    });
  }

  for (const path of routedToIngest) {
    it(`treats a valid admin token on ${path} exactly like the canonical path`, async () => {
      const app = await startApp({ perIp: '3' });
      const send = () => request(app.server).post(path).set('Authorization', app.adminAuth()).send(app.body);
      // Accepted, and not counted against the per-IP limit (3)...
      expect(await statuses(5, send)).toEqual([201, 201, 201, 201, 201]);
      expect(app.recordCostEvent).toHaveBeenCalledTimes(5);
      // ...which is still untouched for the other routes.
      expect(await statuses(4, app.other)).toEqual([401, 401, 401, 429]);
    });

    it(`checks the token before parsing the body on ${path}`, async () => {
      const app = await startApp();
      const malformed = (authorization: string) =>
        request(app.server).post(path).set('Content-Type', 'application/json')
          .set('Authorization', authorization).send('{"not": json');
      expect((await malformed(`Bearer ${app.badToken}`)).status).toBe(401);
      expect((await malformed(app.adminAuth())).status).toBe(400);
    });
  }

  for (const path of notIngest) {
    it(`never records a valid admin event posted to ${path}`, async () => {
      const app = await startApp();
      const res = await request(app.server).post(path).set('Authorization', app.adminAuth()).send(app.body);
      expect(res.status).toBe(404);
      expect(app.recordCostEvent).not.toHaveBeenCalled();
    });
  }

  it('rejects an encoded slash after the mount with 404 before any work, under the per-IP limit', async () => {
    const app = await startApp({ perIp: '3' });
    const send = () => request(app.server).post('/economics%2Fevents')
      .set('Authorization', `Bearer ${app.badToken}`).send(app.body);
    // Outside the /economics mount, so no router answers (404); since the
    // limiter-ordering fix the per-IP limiter counts it too.
    expect(await statuses(5, send)).toEqual([404, 404, 404, 429, 429]);
    expect(app.recordCostEvent).not.toHaveBeenCalled();
  });
});
