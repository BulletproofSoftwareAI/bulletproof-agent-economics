// =============================================================================
// /economics rate limit: 120 requests per minute per client by default.
//
// Every /economics route reaches Postgres, so the limiter is what stops one
// caller from exhausting the pool. These tests drive the real createApp():
// the 121st request in a window gets 429, the counter resets when the window
// ends, and RATE_LIMIT_PER_MINUTE overrides the default. Requests carry no
// token, so they stop at auth (401) and never reach a database.
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'node:http';
import request from 'supertest';

const servers: Server[] = [];

async function startApp(limit?: string) {
  vi.resetModules();
  // undefined removes the variable, so the default applies.
  vi.stubEnv('RATE_LIMIT_PER_MINUTE', limit);
  const { createApp } = await import('../server.js');
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  servers.push(server);
  return server;
}

/** Sends `n` requests in sequence and returns their status codes. */
async function hit(server: Server, n: number): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) {
    const res = await request(server).get('/economics/projects/p1');
    statuses.push(res.status);
  }
  return statuses;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe('/economics rate limit', () => {
  it('allows 120 requests a minute by default and refuses the 121st with 429', async () => {
    const server = await startApp();
    const first = await hit(server, 120);
    expect(first.filter((s) => s === 429)).toEqual([]);
    expect(first.every((s) => s === 401)).toBe(true);

    const over = await request(server).get('/economics/projects/p1');
    expect(over.status).toBe(429);
    expect(over.body).toEqual({ error: 'rate limit exceeded' });
    expect(over.headers['ratelimit-policy']).toBe('120;w=60');
  });

  it('resets the counter when the one-minute window ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-29T12:00:00Z'));
    const server = await startApp();
    await hit(server, 120);
    expect((await request(server).get('/economics/projects/p1')).status).toBe(429);

    vi.setSystemTime(new Date('2026-10-29T12:01:01Z'));
    const after = await request(server).get('/economics/projects/p1');
    expect(after.status).toBe(401);
  });

  it('honours RATE_LIMIT_PER_MINUTE', async () => {
    const server = await startApp('3');
    expect(await hit(server, 4)).toEqual([401, 401, 401, 429]);
  });
});
