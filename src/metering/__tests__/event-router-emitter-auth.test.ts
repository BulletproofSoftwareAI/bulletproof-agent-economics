// =============================================================================
// event-router-emitter-auth.test.ts — cost.recorded emission must authenticate
//
// bulletproof-event-router 1.1.0 refuses every request without its shared
// token (401, or 503 when the router has no token configured). The emitter
// used to POST with no credentials, so every emission was refused and the
// refusal swallowed. These tests pin:
//   - EVENT_ROUTER_TOKEN is sent as `Authorization: Bearer <token>`;
//   - with no token the emitter makes no request (and says so once);
//   - an empty EVENT_ROUTER_URL switches emission off;
//   - a refused emission (non-2xx) is logged, not silently dropped.
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';

const input = {
  correlation_id: null,
  agent_id: 'agent-1',
  session_id: 'session-1',
  project_id: 'project-1',
  cost_cents: 3,
  model: 'claude-sonnet',
  routed_tier: 'sonnet',
  input_tokens: 10,
  output_tokens: 5,
};

async function loadEmitter(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) vi.stubEnv(k, undefined as unknown as string);
    else vi.stubEnv(k, v);
  }
  return import('../event-router-emitter.js');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Event Router emitter authentication', () => {
  it('sends EVENT_ROUTER_TOKEN as an Authorization bearer header', async () => {
    const token = randomBytes(16).toString('hex');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    vi.stubGlobal('fetch', fetchMock);
    const { emitCostRecorded } = await loadEmitter({
      EVENT_ROUTER_URL: 'http://127.0.0.1:9',
      EVENT_ROUTER_TOKEN: token,
    });

    await emitCostRecorded(input);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9/events');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
  });

  it('makes no request without a token, and warns once', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { emitCostRecorded } = await loadEmitter({
      EVENT_ROUTER_URL: 'http://127.0.0.1:9',
      EVENT_ROUTER_TOKEN: '',
    });

    await emitCostRecorded(input);
    await emitCostRecorded(input);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('EVENT_ROUTER_TOKEN');
  });

  it('an empty EVENT_ROUTER_URL switches emission off', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { emitCostRecorded } = await loadEmitter({
      EVENT_ROUTER_URL: '',
      EVENT_ROUTER_TOKEN: randomBytes(16).toString('hex'),
    });

    await emitCostRecorded(input);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('logs a refused emission instead of dropping it silently', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { emitCostRecorded } = await loadEmitter({
      EVENT_ROUTER_URL: 'http://127.0.0.1:9',
      EVENT_ROUTER_TOKEN: randomBytes(16).toString('hex'),
    });

    await emitCostRecorded(input);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('401'))).toBe(true);
  });
});
