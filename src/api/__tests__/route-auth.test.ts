// =============================================================================
// POST /economics/route: who may call it.
//
// /route is the advisory routing lookup a UserPromptSubmit hook calls on every
// prompt. It returns a recommendation and changes nothing an agent is bound by:
// forcing a tier is POST /economics/routing/override, which is admin-only.
// /route is therefore open to any authenticated role, viewer included, so the
// per-prompt hook can run on a least-privilege viewer token instead of an admin
// token that could also change budgets and override routing. It is not open to
// anonymous callers (it sits behind authMiddleware), and it keeps the per-IP
// limit. These tests pin that role contract on the real createApp().
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'node:http';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const servers: Server[] = [];

async function startApp() {
  vi.resetModules();
  const { createApp } = await import('../server.js');
  const route = await import('../routes/route.js');
  const { config } = await import('../../config.js');
  const routeTask = vi.fn(async () => ({
    model_tier: 'example-tier',
    model_id: 'example-model',
    rationale: 'stub',
    estimated_cost_cents: 0,
    signals_used: {},
    confidence: 1,
  }));
  route.setModelRouter({ routeTask } as unknown as Parameters<typeof route.setModelRouter>[0]);

  const server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  servers.push(server);

  const sign = (role: string, secret = config.jwtSecret) =>
    jwt.sign({ sub: `${role}-1`, role }, secret, { algorithm: 'HS256', issuer: config.jwtIssuer, expiresIn: 60 });
  const body = { taskDescription: 'fix a typo in the README', agentId: 'agent-1' };
  const post = (authorization?: string) => {
    const req = request(server).post('/economics/route');
    if (authorization) req.set('Authorization', authorization);
    return req.send(body);
  };
  return { server, post, sign, routeTask };
}

afterEach(async () => {
  vi.resetModules();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe('POST /economics/route role contract', () => {
  it('refuses a caller with no token or a bad token (401)', async () => {
    const app = await startApp();
    expect((await app.post()).status).toBe(401);
    expect((await app.post(`Bearer ${app.sign('admin', 'not-the-server-secret')}`)).status).toBe(401);
    expect(app.routeTask).not.toHaveBeenCalled();
  });

  it('answers a viewer token (advisory lookup, not admin-only)', async () => {
    const app = await startApp();
    const res = await app.post(`Bearer ${app.sign('viewer')}`);
    expect(res.status).toBe(200);
    expect(res.body.model_tier).toBe('example-tier');
    expect(app.routeTask).toHaveBeenCalledTimes(1);
  });

  it('answers an admin token', async () => {
    const app = await startApp();
    expect((await app.post(`Bearer ${app.sign('admin')}`)).status).toBe(200);
  });

  it('keeps POST /economics/routing/override admin-only (viewer gets 403)', async () => {
    const app = await startApp();
    const res = await request(app.server)
      .post('/economics/routing/override')
      .set('Authorization', `Bearer ${app.sign('viewer')}`)
      .send({ agent_id: 'agent-1', override_tier: 'example-tier', rationale: 'test' });
    expect(res.status).toBe(403);
  });
});
