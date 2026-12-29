// =============================================================================
// Audit forwarder tests (T8, REQ-OBS-005, REQ-OBS-010, C-3, C-4)
// The receiver is the host audit-ingest service (E-2). These tests run the
// forwarder against an injected fetch stub that implements the E-2 response
// contract, plus one real node:http server on 127.0.0.1:0 (AE-01).
// =============================================================================

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AuditBusBridge,
  computeSignature,
  type AuditForwarderOptions,
  type WireAuditEvent,
} from '../audit-bus-bridge.js';
import { ECONOMICS_EVENT_TYPES, type EconomicsAuditEvent } from '../../types.js';

// Shared HMAC test vector (architecture-spec §4). Computed with:
// python3 -c 'import hmac,hashlib;print(hmac.new(b"obs-test-vector-secret",
//   b"1760000000." + b"{\"events\":[]}", hashlib.sha256).hexdigest())'
const VECTOR_SECRET = 'obs-test-vector-secret';
const VECTOR_TS = '1760000000';
const VECTOR_BODY = '{"events":[]}';
const VECTOR_HEX = 'b829c3e971973928b56a3c4edcfebaa45c1aa9aeb4cedec5a45facae062838c5';

// Per-run random signing key of receiver-valid length (48 hex chars >= 32, C-5).
const TEST_KEY = randomBytes(24).toString('hex');
const TEST_URL = 'http://127.0.0.1:9/v1/audit/events';

type ResultStatus = 'inserted' | 'duplicate' | 'rejected';

interface StubCall {
  url: string;
  headers: Record<string, string>;
  body: string;
  events: WireAuditEvent[];
}

/** Builds an E-2 200 response body for the given events. */
function e2Response(
  events: WireAuditEvent[],
  statusFor: (e: WireAuditEvent, i: number) => { status: ResultStatus; reason?: string } = () => ({
    status: 'inserted',
  }),
): Record<string, unknown> {
  const results = events.map((e, index) => ({ index, event_id: e.event_id, ...statusFor(e, index) }));
  return {
    accepted: events.length,
    inserted: results.filter((r) => r.status === 'inserted').length,
    duplicates: results.filter((r) => r.status === 'duplicate').length,
    rejected: results.filter((r) => r.status === 'rejected').length,
    results,
  };
}

/**
 * Creates a fetch stub. `respond` receives the parsed events of each call and
 * returns a Response (or throws to simulate a network error).
 */
function makeFetchStub(respond: (events: WireAuditEvent[], callIndex: number) => Response | Promise<Response>) {
  const calls: StubCall[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const events = (JSON.parse(body) as { events: WireAuditEvent[] }).events;
    calls.push({ url: String(input), headers, body, events });
    return respond(events, calls.length - 1);
  });
  return { fn, calls, fetchImpl: fn as unknown as typeof fetch };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const okStub = () => makeFetchStub((events) => jsonResponse(200, e2Response(events)));

function sampleEvent(overrides: Partial<EconomicsAuditEvent> = {}): EconomicsAuditEvent {
  return {
    event_type: ECONOMICS_EVENT_TYPES.COST_EVENT,
    agent_id: 'test-agent',
    session_id: 'session-abc',
    detail: { model: 'claude-sonnet-5', cost_cents: 1 },
    outcome: 'info',
    ...overrides,
  };
}

function spoolFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^spool-\d+-[0-9a-f]{6}\.jsonl$/.test(f)).sort();
}

function readJsonl<T = Record<string, unknown>>(file: string): T[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as T);
}

function rejectedRecords(dir: string): Array<{ reason: string; event: WireAuditEvent }> {
  const rdir = join(dir, 'rejected');
  if (!existsSync(rdir)) return [];
  return readdirSync(rdir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readJsonl<{ reason: string; event: WireAuditEvent }>(join(rdir, f)));
}

describe('AuditBusBridge (HTTP forwarder)', () => {
  let spoolDir: string;
  let bridge: AuditBusBridge | null;

  const make = (opts: AuditForwarderOptions): AuditBusBridge => {
    bridge = new AuditBusBridge({
      ingestUrl: TEST_URL,
      secret: TEST_KEY,
      keyId: 'economics-api',
      spoolDir,
      batchIntervalMs: 60_000, // tests flush explicitly
      replayIntervalMs: 60_000,
      ...opts,
    });
    return bridge;
  };

  beforeEach(() => {
    spoolDir = join(mkdtempSync(join(tmpdir(), 'audit-fwd-')), 'spool');
    bridge = null;
  });

  afterEach(() => {
    bridge?.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(join(spoolDir, '..'), { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // AE-01: real HTTP server, headers and signature
  // ---------------------------------------------------------------------------
  describe('AE-01 signing over a real HTTP server', () => {
    let server: Server;
    let received: { headers: IncomingHttpHeaders; body: string; method?: string; url?: string }[];

    beforeEach(async () => {
      received = [];
      server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          received.push({ headers: req.headers, body, method: req.method, url: req.url });
          const events = (JSON.parse(body) as { events: WireAuditEvent[] }).events;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(e2Response(events)));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('sends the E-2 auth headers with a valid HMAC over ts + "." + raw body', async () => {
      const { port } = server.address() as AddressInfo;
      const b = make({ ingestUrl: `http://127.0.0.1:${port}/v1/audit/events`, fetchImpl: undefined });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      b.init();
      const id = b.emit(sampleEvent());
      await b.flush();

      expect(received).toHaveLength(1);
      const r = received[0];
      expect(r.method).toBe('POST');
      expect(r.url).toBe('/v1/audit/events');
      expect(r.headers['content-type']).toBe('application/json');
      expect(r.headers['content-length']).toBe(String(Buffer.byteLength(r.body)));
      expect(r.headers['x-audit-key-id']).toBe('economics-api');
      const ts = String(r.headers['x-audit-timestamp']);
      expect(ts).toMatch(/^\d{10}$/);
      expect(Math.abs(Number(ts) - Date.now() / 1000)).toBeLessThan(5);
      const expected = createHmac('sha256', TEST_KEY).update(`${ts}.`).update(r.body).digest('hex');
      expect(r.headers['x-audit-signature']).toBe(`sha256=${expected}`);

      const sent = (JSON.parse(r.body) as { events: WireAuditEvent[] }).events;
      expect(sent).toHaveLength(1);
      expect(sent[0].event_id).toBe(id);
      expect(Object.keys(sent[0]).sort()).toEqual(
        [
          'agent_id',
          'audit_session_id',
          'detail',
          'event_id',
          'event_type',
          'outcome',
          'target_agent_id',
          'task_id',
          'timestamp',
          'tool_name',
        ].sort(),
      );
      expect(b.getStatus().last_success_at).toEqual(expect.any(String));
      expect(spoolFiles(spoolDir)).toEqual([]);
    });

    it('matches the shared cross-repo test vector', () => {
      expect(computeSignature(VECTOR_SECRET, VECTOR_TS, VECTOR_BODY)).toBe(VECTOR_HEX);
      const b = make({ secret: VECTOR_SECRET });
      expect(b.sign(VECTOR_TS, VECTOR_BODY)).toBe(VECTOR_HEX);
    });
  });

  // ---------------------------------------------------------------------------
  // Wire mapping (§5.2)
  // ---------------------------------------------------------------------------
  describe('toWire mapping', () => {
    it('defaults agent_id, merges session_id into detail and nulls absent optional fields', async () => {
      const stub = okStub();
      const b = make({ fetchImpl: stub.fetchImpl });
      b.emit(sampleEvent({ agent_id: '', session_id: 's-1', detail: { a: 1 } }));
      b.emit(
        sampleEvent({
          session_id: 's-2',
          detail: { session_id: 'kept' },
          task_id: 't1',
          tool_name: 'tool',
          target_agent_id: 'x',
        }),
      );
      await b.flush();

      const [w1, w2] = stub.calls[0].events;
      expect(w1.agent_id).toBe('economics-api');
      expect(w1.detail).toEqual({ a: 1, session_id: 's-1' });
      expect(w1.tool_name).toBeNull();
      expect(w1.task_id).toBeNull();
      expect(w1.target_agent_id).toBeNull();
      expect(w1.event_type).toBe('economics.cost_event');
      expect(w1.outcome).toBe('info');
      expect(w1.event_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(new Date(w1.timestamp).toISOString()).toBe(w1.timestamp);
      expect(w1.audit_session_id).toBe(w2.audit_session_id);
      expect(w2.detail).toEqual({ session_id: 'kept' });
      expect(w2.task_id).toBe('t1');
      expect(w2.tool_name).toBe('tool');
      expect(w2.target_agent_id).toBe('x');
    });

    it('replaces a detail over 16384 serialized bytes with a truncation marker', async () => {
      const stub = okStub();
      const b = make({ fetchImpl: stub.fetchImpl });
      const big = { blob: 'x'.repeat(20_000) };
      b.emit(sampleEvent({ session_id: undefined, detail: big }));
      await b.flush();
      const serialized = JSON.stringify(big);
      expect(stub.calls[0].events[0].detail).toEqual({
        _truncated: true,
        sha256: createHash('sha256').update(serialized).digest('hex'),
        bytes: Buffer.byteLength(serialized),
      });
    });
  });

  // ---------------------------------------------------------------------------
  // AE-02: chunking
  // ---------------------------------------------------------------------------
  it('AE-02: 450 emits are posted as 3 chunks of 200, 200 and 50', async () => {
    const stub = okStub();
    const b = make({ fetchImpl: stub.fetchImpl });
    const ids = new Set<string>();
    for (let i = 0; i < 450; i++) ids.add(b.emit(sampleEvent({ detail: { i } })));
    await b.flush();
    expect(stub.calls.map((c) => c.events.length)).toEqual([200, 200, 50]);
    const sentIds = stub.calls.flatMap((c) => c.events.map((e) => e.event_id));
    expect(new Set(sentIds)).toEqual(ids);
    expect(spoolFiles(spoolDir)).toEqual([]);
    expect(b.getStatus().pending_buffer).toBe(0);
  });

  it('flushes automatically after batchIntervalMs', async () => {
    const stub = okStub();
    const b = make({ fetchImpl: stub.fetchImpl, batchIntervalMs: 5 });
    b.emit(sampleEvent());
    await vi.waitFor(() => expect(stub.calls).toHaveLength(1));
  });

  // ---------------------------------------------------------------------------
  // AE-03 / AE-04: spool and replay
  // ---------------------------------------------------------------------------
  it('AE-03: a 503 leaves one spool file holding the events and sets lastError', async () => {
    const stub = makeFetchStub(() => jsonResponse(503, { error: 'busy' }));
    const b = make({ fetchImpl: stub.fetchImpl });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    b.init();
    const ids = [b.emit(sampleEvent()), b.emit(sampleEvent())];
    await b.flush();

    const files = spoolFiles(spoolDir);
    expect(files).toHaveLength(1);
    expect(readdirSync(spoolDir).some((f) => f.endsWith('.tmp'))).toBe(false);
    expect(readJsonl<WireAuditEvent>(join(spoolDir, files[0])).map((e) => e.event_id)).toEqual(ids);
    const st = b.getStatus();
    expect(st.last_error).toBe('http_503');
    expect(st.last_error_at).toEqual(expect.any(String));
    expect(st.spool_files).toBe(1);
    expect(st.spool_bytes).toBe(statSync(join(spoolDir, files[0])).size);
  });

  it('AE-03b: a network error and a timeout are both spooled with lastError set', async () => {
    const netStub = makeFetchStub(() => {
      throw new TypeError('fetch failed');
    });
    const b = make({ fetchImpl: netStub.fetchImpl });
    b.emit(sampleEvent());
    await b.flush();
    expect(spoolFiles(spoolDir)).toHaveLength(1);
    expect(String(b.getStatus().last_error)).toContain('network');

    const hang = vi.fn(
      (_u: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const b2 = new AuditBusBridge({
      ingestUrl: TEST_URL,
      secret: TEST_KEY,
      spoolDir,
      timeoutMs: 20,
      fetchImpl: hang as unknown as typeof fetch,
    });
    b2.emit(sampleEvent());
    await b2.flush();
    expect(b2.getStatus().last_error).toBe('timeout');
    expect(spoolFiles(spoolDir)).toHaveLength(2);
    b2.close();
  });

  it('AE-04: after a 503 then a 200, replaySpool() posts the spooled events and removes the file', async () => {
    let status = 503;
    const stub = makeFetchStub((events) =>
      status === 200 ? jsonResponse(200, e2Response(events)) : jsonResponse(status, { error: 'x' }),
    );
    const b = make({ fetchImpl: stub.fetchImpl });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    b.init();
    const ids = [b.emit(sampleEvent()), b.emit(sampleEvent()), b.emit(sampleEvent())];
    await b.flush();
    expect(spoolFiles(spoolDir)).toHaveLength(1);

    status = 200;
    const delivered = await b.replaySpool();
    expect(delivered).toBe(3);
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[1].events.map((e) => e.event_id)).toEqual(ids);
    expect(spoolFiles(spoolDir)).toEqual([]);
    expect(b.getStatus().last_success_at).toEqual(expect.any(String));
  });

  it('replays the oldest spool file first and stops at the first failure', async () => {
    let failNext = true;
    const stub = makeFetchStub((events) => {
      if (failNext) return jsonResponse(500, { error: 'x' });
      return jsonResponse(200, e2Response(events));
    });
    const b = make({ fetchImpl: stub.fetchImpl });
    const first = b.emit(sampleEvent());
    await b.flush();
    await new Promise((r) => setTimeout(r, 3));
    const second = b.emit(sampleEvent());
    await b.flush();
    expect(spoolFiles(spoolDir)).toHaveLength(2);

    // Still failing: nothing is removed, only one attempt is made.
    stub.fn.mockClear();
    expect(await b.replaySpool()).toBe(0);
    expect(stub.fn).toHaveBeenCalledTimes(1);
    expect(stub.calls.at(-1)?.events[0].event_id).toBe(first);
    expect(spoolFiles(spoolDir)).toHaveLength(2);

    failNext = false;
    expect(await b.replaySpool()).toBe(2);
    const order = stub.calls.slice(-2).map((c) => c.events[0].event_id);
    expect(order).toEqual([first, second]);
    expect(spoolFiles(spoolDir)).toEqual([]);
  });

  it('a partially delivered spool file keeps only the undelivered events', async () => {
    let calls = 0;
    const stub = makeFetchStub((events) => {
      calls += 1;
      // Call 1: flush fails. Call 2: replay chunk 1 succeeds. Call 3: chunk 2 fails.
      if (calls === 1 || calls === 3) return jsonResponse(502, { error: 'x' });
      return jsonResponse(200, e2Response(events));
    });
    const b = make({ fetchImpl: stub.fetchImpl });
    const ids: string[] = [];
    for (let i = 0; i < 250; i++) ids.push(b.emit(sampleEvent({ detail: { i } })));
    await b.flush();
    expect(await b.replaySpool()).toBe(200);
    const files = spoolFiles(spoolDir);
    expect(files).toHaveLength(1);
    expect(readJsonl<WireAuditEvent>(join(spoolDir, files[0])).map((e) => e.event_id)).toEqual(ids.slice(200));
  });

  it('replay timer backs off exponentially up to maxBackoffMs and resets on success', async () => {
    vi.useFakeTimers();
    let ok = false;
    const stub = makeFetchStub((events) =>
      ok ? jsonResponse(200, e2Response(events)) : jsonResponse(502, { error: 'x' }),
    );
    const b = make({ fetchImpl: stub.fetchImpl, replayIntervalMs: 1000, maxBackoffMs: 4000 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    b.init();
    b.emit(sampleEvent());
    await b.flush(); // fails -> spooled
    stub.fn.mockClear();

    const callsAfter = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      return stub.fn.mock.calls.length;
    };
    expect(await callsAfter(1000)).toBe(1); // t=1000 fail, next in 2000
    expect(await callsAfter(1999)).toBe(1);
    expect(await callsAfter(1)).toBe(2); // t=3000 fail, next in 4000
    expect(await callsAfter(3999)).toBe(2);
    expect(await callsAfter(1)).toBe(3); // t=7000 fail, capped at 4000
    expect(await callsAfter(4000)).toBe(4); // t=11000 (cap holds)
    ok = true;
    expect(await callsAfter(4000)).toBe(5); // t=15000 succeeds, file removed
    expect(spoolFiles(spoolDir)).toEqual([]);
    // Reset: a new spool file is retried after the base interval again.
    ok = false;
    b.emit(sampleEvent());
    await b.flush();
    stub.fn.mockClear();
    ok = true;
    expect(await callsAfter(1000)).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // AE-05 / AE-15: per-event rejections
  // ---------------------------------------------------------------------------
  it('AE-05: a rejected result goes to rejected/*.jsonl with its reason; inserted and duplicate are done', async () => {
    const stub = makeFetchStub((events) =>
      jsonResponse(
        200,
        e2Response(events, (_e, i) =>
          i === 0
            ? { status: 'inserted' }
            : i === 1
              ? { status: 'duplicate' }
              : { status: 'rejected', reason: 'unknown_field: foo' },
        ),
      ),
    );
    const b = make({ fetchImpl: stub.fetchImpl });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    b.init();
    const ids = [b.emit(sampleEvent()), b.emit(sampleEvent()), b.emit(sampleEvent())];
    await b.flush();
    const rej = rejectedRecords(spoolDir);
    expect(rej).toHaveLength(1);
    expect(rej[0].reason).toBe('unknown_field: foo');
    expect(rej[0].event.event_id).toBe(ids[2]);
    expect(readdirSync(join(spoolDir, 'rejected'))[0]).toMatch(/^rejected-\d+\.jsonl$/);
    expect(spoolFiles(spoolDir)).toEqual([]);
    expect(b.getStatus().rejected_files).toBe(1);
  });

  it('AE-15 (C-4): a stale_event rejection lands in rejected/, not in the spool', async () => {
    const stub = makeFetchStub((events) =>
      jsonResponse(200, e2Response(events, () => ({ status: 'rejected', reason: 'stale_event' }))),
    );
    const b = make({ fetchImpl: stub.fetchImpl });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    b.init();
    const id = b.emit(sampleEvent());
    await b.flush();
    const rej = rejectedRecords(spoolDir);
    expect(rej).toHaveLength(1);
    expect(rej[0]).toMatchObject({ reason: 'stale_event', event: { event_id: id } });
    expect(spoolFiles(spoolDir)).toEqual([]);
  });

  it('a 2xx without a usable results array is retried via the spool (at-least-once)', async () => {
    const stub = makeFetchStub(() => new Response('not json', { status: 200 }));
    const b = make({ fetchImpl: stub.fetchImpl });
    b.emit(sampleEvent());
    await b.flush();
    expect(spoolFiles(spoolDir)).toHaveLength(1);
    expect(b.getStatus().last_error).toBe('bad_response');
  });

  it('a 422 sends the whole chunk to rejected/', async () => {
    const stub = makeFetchStub(() => jsonResponse(422, { error: 'events must be a non-empty list' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = make({ fetchImpl: stub.fetchImpl });
    b.emit(sampleEvent());
    b.emit(sampleEvent());
    await b.flush();
    const rej = rejectedRecords(spoolDir);
    expect(rej).toHaveLength(2);
    expect(rej[0].reason).toContain('http_422');
    expect(spoolFiles(spoolDir)).toEqual([]);
  });

  it('401 and 404 are spooled (never dropped)', async () => {
    for (const status of [401, 404]) {
      const stub = makeFetchStub(() => jsonResponse(status, { error: 'unauthorized' }));
      const b = make({ fetchImpl: stub.fetchImpl });
      b.emit(sampleEvent());
      await b.flush();
      expect(b.getStatus().last_error).toBe(`http_${status}`);
      b.close();
    }
    expect(spoolFiles(spoolDir)).toHaveLength(2);
    expect(rejectedRecords(spoolDir)).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // AE-06 / AE-07: close and disabled mode
  // ---------------------------------------------------------------------------
  it('AE-06: close() spools 3 buffered events synchronously without any fetch', () => {
    const stub = okStub();
    const b = make({ fetchImpl: stub.fetchImpl, batchIntervalMs: 5 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    b.init();
    const ids = [b.emit(sampleEvent()), b.emit(sampleEvent()), b.emit(sampleEvent())];
    b.close();
    bridge = null;
    const files = spoolFiles(spoolDir);
    expect(files).toHaveLength(1);
    expect(readJsonl<WireAuditEvent>(join(spoolDir, files[0])).map((e) => e.event_id)).toEqual(ids);
    expect(stub.fn).toHaveBeenCalledTimes(0);
  });

  it('close() also spools events of a flush still in flight (at-least-once)', async () => {
    let release: (r: Response) => void = () => {};
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const b = make({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const id = b.emit(sampleEvent());
    const pending = b.flush();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    b.close();
    bridge = null;
    const files = spoolFiles(spoolDir);
    expect(files).toHaveLength(1);
    expect(readJsonl<WireAuditEvent>(join(spoolDir, files[0]))[0].event_id).toBe(id);
    release(jsonResponse(503, { error: 'x' }));
    await pending;
    // The failed in-flight chunk is not spooled a second time after close().
    expect(spoolFiles(spoolDir)).toHaveLength(1);
  });

  it('emit() after close() goes straight to the spool', () => {
    const stub = okStub();
    const b = make({ fetchImpl: stub.fetchImpl });
    b.close();
    const id = b.emit(sampleEvent());
    const files = spoolFiles(spoolDir);
    expect(files).toHaveLength(1);
    expect(readJsonl<WireAuditEvent>(join(spoolDir, files[0]))[0].event_id).toBe(id);
    expect(stub.fn).toHaveBeenCalledTimes(0);
  });

  it('AE-07: an empty secret disables delivery: spooled, no fetch, enabled=false', async () => {
    const stub = okStub();
    const b = make({ secret: '', fetchImpl: stub.fetchImpl });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    b.init();
    b.emit(sampleEvent());
    await b.flush();
    expect(await b.replaySpool()).toBe(0);
    expect(b.getStatus().enabled).toBe(false);
    expect(spoolFiles(spoolDir)).toHaveLength(1);
    expect(stub.fn).toHaveBeenCalledTimes(0);
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      '[audit-forwarder] enabled=false key_id=economics-api url=',
    );
  });

  it('init() logs one line, strips URL credentials and never logs the signing key', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = make({ ingestUrl: 'http://user:pw@127.0.0.1:9/v1/audit/events' });
    b.init();
    const lines = log.mock.calls.map((c) => c.map(String).join(' '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      '[audit-forwarder] enabled=true key_id=economics-api url=http://127.0.0.1:9/v1/audit/events',
    );
    const all = [...lines, ...err.mock.calls.map((c) => c.map(String).join(' '))].join('\n');
    expect(all).not.toContain(TEST_KEY);
    expect(all).not.toContain('pw@');
    expect(existsSync(join(spoolDir, 'rejected'))).toBe(true);
  });

  it('getStatus() exposes exactly the E-4 fields', () => {
    const b = make({});
    expect(Object.keys(b.getStatus()).sort()).toEqual(
      [
        'enabled',
        'key_id',
        'last_error',
        'last_error_at',
        'last_success_at',
        'pending_buffer',
        'rejected_files',
        'spool_bytes',
        'spool_files',
      ].sort(),
    );
  });

  // ---------------------------------------------------------------------------
  // AE-08: 413 split
  // ---------------------------------------------------------------------------
  it('AE-08: a 413 on a 2-event chunk is retried as two 1-event POSTs', async () => {
    const stub = makeFetchStub((events) =>
      events.length > 1 ? jsonResponse(413, { error: 'too large' }) : jsonResponse(200, e2Response(events)),
    );
    const b = make({ fetchImpl: stub.fetchImpl });
    b.emit(sampleEvent());
    b.emit(sampleEvent());
    await b.flush();
    expect(stub.calls.map((c) => c.events.length)).toEqual([2, 1, 1]);
    expect(spoolFiles(spoolDir)).toEqual([]);
    expect(rejectedRecords(spoolDir)).toEqual([]);
  });

  it('a single event that still gets 413 goes to rejected/', async () => {
    const stub = makeFetchStub(() => jsonResponse(413, { error: 'too large' }));
    const b = make({ fetchImpl: stub.fetchImpl });
    b.emit(sampleEvent());
    await b.flush();
    const rej = rejectedRecords(spoolDir);
    expect(rej).toHaveLength(1);
    expect(rej[0].reason).toContain('413');
    expect(spoolFiles(spoolDir)).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // AE-09: bounded spool
  // ---------------------------------------------------------------------------
  it('AE-09: past maxSpoolBytes events go to stderr as SPOOL_FULL instead of disk', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const b = make({ secret: '', maxSpoolBytes: 10 });
    const id = b.emit(sampleEvent());
    await b.flush();
    const out = stderr.mock.calls.map((c) => String(c[0])).join('');
    const line = out.split('\n').find((l) => l.startsWith('[audit-forwarder] SPOOL_FULL '));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice('[audit-forwarder] SPOOL_FULL '.length)).event_id).toBe(id);
    expect(spoolFiles(spoolDir)).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // AE-14 (C-3): 429 + Retry-After
  // ---------------------------------------------------------------------------
  it('AE-14 (C-3): a 429 spools, sets rate_limited and holds replay for Retry-After seconds', async () => {
    vi.useFakeTimers();
    let limited = true;
    const stub = makeFetchStub((events) =>
      limited
        ? jsonResponse(429, { error: 'rate limited' }, { 'Retry-After': '30' })
        : jsonResponse(200, e2Response(events)),
    );
    const b = make({ fetchImpl: stub.fetchImpl, replayIntervalMs: 1000 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    b.init();
    b.emit(sampleEvent());
    await b.flush();
    expect(spoolFiles(spoolDir)).toHaveLength(1);
    expect(b.getStatus().last_error).toBe('rate_limited');

    limited = false;
    stub.fn.mockClear();
    // Neither the replay timer nor an explicit replay may call the receiver early.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(await b.replaySpool()).toBe(0);
    // A new emit during the window is spooled, not posted.
    b.emit(sampleEvent());
    await b.flush();
    expect(stub.fn).toHaveBeenCalledTimes(0);
    expect(spoolFiles(spoolDir)).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_001);
    await b.replaySpool();
    expect(stub.fn).toHaveBeenCalled();
    expect(spoolFiles(spoolDir)).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Untrusted data on both sides of the spool
  // ---------------------------------------------------------------------------
  describe('untrusted data constraints', () => {
    /** A spool line exactly as toWire() produces it. */
    const wireLine = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      event_id: randomUUID(),
      timestamp: new Date().toISOString(),
      audit_session_id: randomUUID(),
      event_type: 'economics.cost_event',
      agent_id: 'spooled-agent',
      tool_name: null,
      task_id: null,
      target_agent_id: null,
      detail: { cost_cents: 1 },
      outcome: 'info',
      ...overrides,
    });

    const writeSpoolLines = (lines: unknown[], name = 'spool-1-abcdef.jsonl'): string => {
      mkdirSync(spoolDir, { recursive: true });
      const path = join(spoolDir, name);
      writeFileSync(path, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
      return path;
    };

    it('sends the time of a spooled event as an ISO time, whatever text the date was written in', async () => {
      const written = `Tue, 29 Dec 2026 10:00:00 GMT (${'x'.repeat(5_000)})`;
      expect(Number.isNaN(Date.parse(written))).toBe(false);
      writeSpoolLines([wireLine({ timestamp: written })]);
      const stub = okStub();
      const b = make({ fetchImpl: stub.fetchImpl });
      await b.replaySpool();
      expect(stub.calls[0].events[0].timestamp).toBe('2026-12-29T10:00:00.000Z');
    });

    it('bounds over-long request identifiers before they are sent or spooled', async () => {
      const longAgent = 'a'.repeat(5_000);
      const longTool = 't'.repeat(300);
      const expected = (v: string) =>
        `${v.slice(0, 128)}...sha256:${createHash('sha256').update(v).digest('hex')}`;

      const stub = okStub();
      const b = make({ fetchImpl: stub.fetchImpl });
      b.emit(sampleEvent({ agent_id: longAgent, tool_name: longTool, task_id: 'short-task' }));
      await b.flush();
      const sent = stub.calls[0].events[0];
      expect(sent.agent_id).toBe(expected(longAgent));
      expect(sent.agent_id.length).toBeLessThanOrEqual(256);
      expect(sent.tool_name).toBe(expected(longTool));
      expect(sent.task_id).toBe('short-task');

      const down = makeFetchStub(() => jsonResponse(503, { error: 'down' }));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const b2 = make({ fetchImpl: down.fetchImpl });
      b2.emit(sampleEvent({ agent_id: longAgent }));
      await b2.flush();
      const [file] = spoolFiles(spoolDir);
      const [spooled] = readJsonl<WireAuditEvent>(join(spoolDir, file));
      expect(spooled.agent_id).toBe(expected(longAgent));
      expect(readFileSync(join(spoolDir, file), 'utf8')).not.toContain(longAgent);
    });

    it('never splits a surrogate pair when bounding an identifier', async () => {
      const stub = okStub();
      const b = make({ fetchImpl: stub.fetchImpl });
      b.emit(sampleEvent({ agent_id: 'a'.repeat(127) + '\u{1F600}'.repeat(200) }));
      await b.flush();
      const sent = stub.calls[0].events[0].agent_id;
      expect(sent.startsWith('a'.repeat(127) + '...sha256:')).toBe(true);
      expect(sent.isWellFormed()).toBe(true);
    });

    it('bounds a receiver-supplied rejection reason before it is written to rejected/', async () => {
      const stub = makeFetchStub((events) =>
        jsonResponse(200, e2Response(events, () => ({ status: 'rejected', reason: 'r'.repeat(10_000) }))),
      );
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const b = make({ fetchImpl: stub.fetchImpl });
      b.emit(sampleEvent());
      await b.flush();
      const rej = rejectedRecords(spoolDir);
      expect(rej).toHaveLength(1);
      expect(rej[0].reason).toBe('r'.repeat(200));
    });

    it('replays only spool lines that pass the event schema, and only their 10 wire keys', async () => {
      const valid = wireLine();
      const invalid = [
        wireLine({ extra: 'not-a-wire-key' }),
        wireLine({ event_id: 'not-a-uuid' }),
        wireLine({ event_type: 'security.unrelated' }),
        wireLine({ outcome: 'ok' }),
        wireLine({ agent_id: 42 }),
        wireLine({ detail: ['array'] }),
        wireLine({ detail: { blob: 'x'.repeat(20_000) } }),
        '["not","an","object"]',
        'not json',
      ];
      writeSpoolLines([valid, ...invalid]);
      const stub = okStub();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const b = make({ fetchImpl: stub.fetchImpl });

      expect(await b.replaySpool()).toBe(1);
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0].events).toEqual([valid]);
      expect(stub.calls[0].body).not.toContain('not-a-wire-key');
      const rej = rejectedRecords(spoolDir);
      expect(rej).toHaveLength(invalid.length);
      expect(new Set(rej.map((r) => r.reason))).toEqual(new Set(['corrupt_spool_line']));
      expect(spoolFiles(spoolDir)).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')(
      'does not follow a symlink in the spool directory (the target is never sent)',
      async () => {
        const outside = join(spoolDir, '..', 'outside.jsonl');
        writeFileSync(outside, JSON.stringify(wireLine({ agent_id: 'from-outside' })) + '\n');
        mkdirSync(spoolDir, { recursive: true });
        const link = join(spoolDir, 'spool-1-abcdef.jsonl');
        symlinkSync(outside, link);
        const stub = okStub();
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const b = make({ fetchImpl: stub.fetchImpl });

        expect(await b.replaySpool()).toBe(0);
        expect(stub.fn).toHaveBeenCalledTimes(0);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(readFileSync(outside, 'utf8')).toContain('from-outside');
        expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
          '[audit-forwarder] spool file spool-1-abcdef.jsonl not read',
        );
      },
    );

    it('does not read a spool file larger than the spool cap', async () => {
      const path = writeSpoolLines([wireLine({ detail: { pad: 'x'.repeat(2_000) } })]);
      const stub = okStub();
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const b = make({ fetchImpl: stub.fetchImpl, maxSpoolBytes: 1_024 });

      expect(await b.replaySpool()).toBe(0);
      expect(stub.fn).toHaveBeenCalledTimes(0);
      expect(existsSync(path)).toBe(true);
      expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'not a regular file within the spool cap',
      );
    });

    it('delivers only to an http(s) ingest URL', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const ingestUrl of ['file:///etc/passwd', 'ftp://127.0.0.1/audit', 'not a url', '']) {
        const stub = okStub();
        const b = make({ ingestUrl, fetchImpl: stub.fetchImpl });
        expect(b.enabled).toBe(false);
        b.emit(sampleEvent());
        await b.flush();
        expect(await b.replaySpool()).toBe(0);
        expect(stub.fn).toHaveBeenCalledTimes(0);
        b.close();
      }
      expect(make({ ingestUrl: 'https://audit.example.test/v1/audit/events' }).enabled).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // AE-10: no better-sqlite3 anywhere in non-test source
  // ---------------------------------------------------------------------------
  it('AE-10: no non-test .ts file under src/ references better-sqlite3', () => {
    const srcRoot = join(__dirname, '..', '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name === '__tests__' || name === 'node_modules') continue;
          walk(p);
        } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
          if (readFileSync(p, 'utf8').includes('better-sqlite3')) offenders.push(p);
        }
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual([]);
  });
});
