// =============================================================================
// src/audit/audit-bus-bridge.ts — governance audit forwarder over HTTP
// REQ-055: Governance audit bus integration for all cost events
// REQ-OBS-005 (T8): economics-api no longer opens the governance audit.db. Every
// event is forwarded to the single host-side writer (audit-ingest receiver,
// endpoint contract E-2 `POST /v1/audit/events`) with HMAC request signing.
//
// Delivery is at-least-once: events are buffered in memory, posted in chunks of
// at most 200, and any chunk that is not acknowledged is written to a JSONL
// spool on disk and replayed on a timer with exponential backoff. The receiver
// de-duplicates on `event_id` (the idempotency key), so a resend is harmless.
// Permanent per-event rejections (for example `stale_event`, C-4) are kept in
// `<spoolDir>/rejected/` for inspection and are never retried. A 429 (C-3)
// holds all traffic to the receiver for at least the `Retry-After` period.
//
// Untrusted data on both sides of the spool is constrained: identifier fields
// taken from API requests are length-bounded before they are spooled or sent,
// a receiver-supplied rejection reason is length-bounded before it is written
// to rejected/, and a spool file is forwarded only if it is a regular file
// (never a symlink) within the spool cap whose every line passes the E-2 event
// schema; only the 10 wire keys of a valid line are sent. Delivery requires an
// http(s) ingest URL.
// =============================================================================

import { randomUUID, createHmac, createHash } from 'node:crypto';
import {
  mkdirSync,
  writeFileSync,
  renameSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  statSync,
  appendFileSync,
  openSync,
  fstatSync,
  closeSync,
  constants as fsConstants,
} from 'node:fs';
import { basename, join } from 'node:path';
import { config } from '../config.js';
import { ECONOMICS_EVENT_TYPES, type EconomicsAuditEvent } from '../types.js';

const LOG_PREFIX = '[audit-forwarder]';
/** E-2: at most 200 events per request. */
const MAX_CHUNK_EVENTS = 200;
/** E-2: serialized `detail` may be at most 16,384 bytes. */
const MAX_DETAIL_BYTES = 16_384;
/** Upper bound on a single Retry-After hold, so a bad header cannot stall delivery for days. */
const MAX_RETRY_AFTER_MS = 3_600_000;
/** Longest raw line kept when a corrupt spool line is moved to rejected/. */
const MAX_CORRUPT_LINE_CHARS = 4_096;
const SPOOL_FILE_RE = /^spool-(\d+)-[0-9a-f]{6}\.jsonl$/;
/** Longest identifier (agent_id, tool_name, task_id, target_agent_id) kept verbatim. */
const MAX_ID_CHARS = 256;
/** Characters of an over-long identifier kept in front of its SHA-256. */
const ID_PREFIX_CHARS = 128;
/** Longest receiver-supplied rejection reason written to rejected/. */
const MAX_REASON_CHARS = 200;
/** The E-2 top-level keys (C-8): a spooled line with any other key is not forwarded. */
const WIRE_KEYS: ReadonlySet<string> = new Set([
  'event_id',
  'timestamp',
  'audit_session_id',
  'event_type',
  'agent_id',
  'tool_name',
  'task_id',
  'target_agent_id',
  'detail',
  'outcome',
]);
const WIRE_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(ECONOMICS_EVENT_TYPES));
const WIRE_OUTCOMES: ReadonlySet<string> = new Set(['allow', 'deny', 'warn', 'error', 'info']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AuditForwarderOptions {
  /** E-2 endpoint. Default `config.auditIngestUrl`. */
  ingestUrl?: string;
  /** HMAC secret for this producer key. Empty disables delivery (events are spooled). */
  secret?: string;
  /** Value of `X-Audit-Key-Id`. Default `economics-api`. */
  keyId?: string;
  /** Spool directory (a Docker named volume in production). */
  spoolDir?: string;
  /** Delay between the first buffered emit and the flush. Default 100 ms. */
  batchIntervalMs?: number;
  /** Per-request timeout. Default 2000 ms. */
  timeoutMs?: number;
  /** Base interval of the spool replay timer. Default 15000 ms. */
  replayIntervalMs?: number;
  /** Cap of the doubling replay backoff. Default 300000 ms. */
  maxBackoffMs?: number;
  /** Cap on total bytes in the spool (and, separately, in rejected/). Default 100 MiB. */
  maxSpoolBytes?: number;
  /** Injected fetch (tests). Default: global fetch. */
  fetchImpl?: typeof fetch;
}

/** One event in the E-2 request body. Exactly the 10 allowed top-level keys (C-8). */
export interface WireAuditEvent {
  event_id: string;
  timestamp: string;
  audit_session_id: string;
  event_type: string;
  agent_id: string;
  tool_name: string | null;
  task_id: string | null;
  target_agent_id: string | null;
  detail: Record<string, unknown> | null;
  outcome: string;
}

/** `getStatus()` payload, surfaced as `audit_forwarder` on GET /economics/health (E-4). */
export interface AuditForwarderStatus {
  [key: string]: unknown;
  enabled: boolean;
  key_id: string;
  pending_buffer: number;
  spool_files: number;
  spool_bytes: number;
  rejected_files: number;
  last_success_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
}

interface RejectedRecord {
  reason: string;
  event?: WireAuditEvent;
  raw?: string;
}

interface DeliveryResult {
  /** Events that were not acknowledged and must be retried. */
  failed: WireAuditEvent[];
  /** Events resolved by the receiver (inserted, duplicate or permanently rejected). */
  resolved: number;
}

type PostOutcome =
  | { kind: 'response'; status: number; body: string; retryAfter: string | null }
  | { kind: 'error'; error: string };

/** HMAC-SHA256 over `"<ts>." + body`, lowercase hex (architecture-spec §4). */
export function computeSignature(secret: string, ts: string, body: string): string {
  return createHmac('sha256', secret).update(`${ts}.`).update(body).digest('hex');
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: { code?: unknown } }).cause;
    const code = cause && typeof cause.code === 'string' ? ` (${cause.code})` : '';
    return `${err.message}${code}`;
  }
  return String(err);
}

/** Removes credentials from a URL before it is logged. */
function redactUrl(url: string): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return '<invalid url>';
  }
}

/** Parses `Retry-After` (delta-seconds or HTTP-date) into milliseconds. */
function parseRetryAfterMs(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS);
}

/** True for an absolute http: or https: URL, the only schemes the forwarder posts to. */
function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Bounds an identifier to MAX_ID_CHARS. A longer value keeps its first
 * ID_PREFIX_CHARS characters (never splitting a surrogate pair) followed by the
 * SHA-256 of the full value, so distinct long values stay distinguishable.
 */
function boundId(value: string): string {
  if (value.length <= MAX_ID_CHARS) return value;
  let prefix = value.slice(0, ID_PREFIX_CHARS);
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
  return `${prefix}...sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A nullable identifier from the spool: null stays null, a string is bounded, anything else is invalid. */
function optionalId(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? boundId(value) : undefined;
}

/**
 * Validates one spooled line against the E-2 event schema and returns a fresh
 * event holding only the 10 wire keys, or null if the line does not conform.
 */
function parseWireEvent(value: unknown): WireAuditEvent | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== WIRE_KEYS.size || !keys.every((k) => WIRE_KEYS.has(k))) return null;
  const v = value;
  if (typeof v.event_id !== 'string' || !UUID_RE.test(v.event_id)) return null;
  if (typeof v.timestamp !== 'string' || Number.isNaN(Date.parse(v.timestamp))) return null;
  if (typeof v.audit_session_id !== 'string' || !UUID_RE.test(v.audit_session_id)) return null;
  if (typeof v.event_type !== 'string' || !WIRE_EVENT_TYPES.has(v.event_type)) return null;
  if (typeof v.agent_id !== 'string' || v.agent_id === '') return null;
  if (typeof v.outcome !== 'string' || !WIRE_OUTCOMES.has(v.outcome)) return null;
  const toolName = optionalId(v.tool_name);
  const taskId = optionalId(v.task_id);
  const targetAgentId = optionalId(v.target_agent_id);
  if (toolName === undefined || taskId === undefined || targetAgentId === undefined) return null;
  let detail: Record<string, unknown> | null = null;
  if (v.detail !== null) {
    if (!isPlainObject(v.detail)) return null;
    if (Buffer.byteLength(JSON.stringify(v.detail)) > MAX_DETAIL_BYTES) return null;
    detail = v.detail;
  }
  return {
    event_id: v.event_id,
    timestamp: new Date(v.timestamp).toISOString(),
    audit_session_id: v.audit_session_id,
    event_type: v.event_type,
    agent_id: boundId(v.agent_id),
    tool_name: toolName,
    task_id: taskId,
    target_agent_id: targetAgentId,
    detail,
    outcome: v.outcome,
  };
}

export class AuditBusBridge {
  private readonly ingestUrl: string;
  private readonly secret: string;
  private readonly keyId: string;
  private readonly spoolDir: string;
  private readonly rejectedDir: string;
  private readonly batchIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly replayIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxSpoolBytes: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly sessionId: string = randomUUID();

  private buffer: WireAuditEvent[] = [];
  /** Events taken from the buffer by the running flush and not yet resolved. */
  private inDelivery: WireAuditEvent[] = [];
  private inFlight: Promise<void> = Promise.resolve();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private replayTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private backoffMs: number;
  /** Epoch ms before which no request may be sent (429 Retry-After, C-3). */
  private notBefore = 0;
  private lastSuccessAt: string | null = null;
  private lastError: string | null = null;
  private lastErrorAt: string | null = null;
  private failing = false;

  constructor(opts: AuditForwarderOptions = {}) {
    this.ingestUrl = opts.ingestUrl ?? config.auditIngestUrl;
    this.secret = opts.secret ?? config.auditIngestSecret;
    this.keyId = opts.keyId ?? config.auditIngestKeyId;
    this.spoolDir = opts.spoolDir ?? config.auditSpoolDir;
    this.rejectedDir = join(this.spoolDir, 'rejected');
    this.batchIntervalMs = opts.batchIntervalMs ?? config.auditWriteBatchMs;
    this.timeoutMs = opts.timeoutMs ?? config.auditIngestTimeoutMs;
    this.replayIntervalMs = opts.replayIntervalMs ?? config.auditReplayIntervalMs;
    this.maxBackoffMs = opts.maxBackoffMs ?? 300_000;
    this.maxSpoolBytes = opts.maxSpoolBytes ?? 104_857_600;
    this.fetchImpl = opts.fetchImpl;
    this.backoffMs = this.replayIntervalMs;
  }

  /** Delivery is enabled only when both the secret and an http(s) endpoint are configured. */
  get enabled(): boolean {
    return this.secret.length > 0 && isHttpUrl(this.ingestUrl);
  }

  /** Creates the spool directories, starts the replay timer and logs the configuration. */
  init(): void {
    try {
      mkdirSync(this.rejectedDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      console.error(`${LOG_PREFIX} spool directory unavailable: ${errorMessage(err)}`);
    }
    this.scheduleReplay(this.replayIntervalMs);
    console.log(
      `${LOG_PREFIX} enabled=${this.enabled} key_id=${this.keyId} url=${redactUrl(this.ingestUrl)}`,
    );
  }

  /** Buffers an event for delivery and returns its event_id (UUID v4). */
  emit(event: EconomicsAuditEvent): string {
    const wire = this.toWire(event);
    if (this.closed) {
      this.writeSpool([wire]);
      return wire.event_id;
    }
    this.buffer.push(wire);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, this.batchIntervalMs);
    }
    return wire.event_id;
  }

  /** `sha256` HMAC of `"<ts>." + body` with this producer's secret. */
  sign(ts: string, body: string): string {
    return computeSignature(this.secret, ts, body);
  }

  /**
   * Sends everything buffered. Serialized with other flushes and replays.
   * Never rejects: undelivered events end up in the spool.
   */
  flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const run = this.inFlight.then(() => this.drainBuffer());
    this.inFlight = run.catch((err) => {
      console.error(`${LOG_PREFIX} flush failed: ${errorMessage(err)}`);
    });
    return this.inFlight;
  }

  /**
   * Re-sends spooled events, oldest file first. Returns the number of events
   * resolved by the receiver. Stops at the first failure.
   */
  replaySpool(): Promise<number> {
    const run = this.inFlight.then(() => this.drainSpool());
    this.inFlight = run.then(
      () => undefined,
      () => undefined,
    );
    return run.catch((err) => {
      console.error(`${LOG_PREFIX} replay failed: ${errorMessage(err)}`);
      return 0;
    });
  }

  /** Synchronous shutdown: stops timers and spools every unresolved event. No network. */
  close(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.replayTimer) {
      clearTimeout(this.replayTimer);
      this.replayTimer = null;
    }
    if (this.closed) return;
    this.closed = true;
    const pending = [...this.inDelivery, ...this.buffer];
    this.inDelivery = [];
    this.buffer = [];
    this.writeSpool(pending);
  }

  getStatus(): AuditForwarderStatus {
    let spoolFiles = 0;
    let spoolBytes = 0;
    let rejectedFiles = 0;
    try {
      for (const name of this.listSpool()) {
        spoolFiles += 1;
        spoolBytes += statSync(join(this.spoolDir, name)).size;
      }
    } catch {
      // Spool directory missing or unreadable: report what was counted.
    }
    try {
      rejectedFiles = readdirSync(this.rejectedDir).filter((f) => f.endsWith('.jsonl')).length;
    } catch {
      rejectedFiles = 0;
    }
    return {
      enabled: this.enabled,
      key_id: this.keyId,
      pending_buffer: this.buffer.length + this.inDelivery.length,
      spool_files: spoolFiles,
      spool_bytes: spoolBytes,
      rejected_files: rejectedFiles,
      last_success_at: this.lastSuccessAt,
      last_error: this.lastError,
      last_error_at: this.lastErrorAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Wire mapping (architecture-spec §5.2)
  // ---------------------------------------------------------------------------

  private toWire(event: EconomicsAuditEvent): WireAuditEvent {
    let detail: Record<string, unknown> = { ...event.detail };
    if (event.session_id && !Object.prototype.hasOwnProperty.call(detail, 'session_id')) {
      detail.session_id = event.session_id;
    }
    try {
      const serialized = JSON.stringify(detail);
      const bytes = Buffer.byteLength(serialized);
      if (bytes > MAX_DETAIL_BYTES) {
        detail = {
          _truncated: true,
          sha256: createHash('sha256').update(serialized).digest('hex'),
          bytes,
        };
      }
    } catch (err) {
      detail = { _unserializable: true, error: errorMessage(err) };
    }
    return {
      event_id: randomUUID(),
      timestamp: new Date().toISOString(),
      audit_session_id: this.sessionId,
      event_type: event.event_type,
      agent_id: boundId(event.agent_id || 'economics-api'),
      tool_name: event.tool_name == null ? null : boundId(event.tool_name),
      task_id: event.task_id == null ? null : boundId(event.task_id),
      target_agent_id: event.target_agent_id == null ? null : boundId(event.target_agent_id),
      detail,
      outcome: event.outcome,
    };
  }

  // ---------------------------------------------------------------------------
  // Delivery
  // ---------------------------------------------------------------------------

  private async drainBuffer(): Promise<void> {
    if (this.closed || this.buffer.length === 0) return;
    const events = this.buffer;
    this.buffer = [];

    if (!this.enabled || Date.now() < this.notBefore) {
      this.writeSpool(events);
      return;
    }

    this.inDelivery = events;
    try {
      const { failed } = await this.deliverAll(events, true);
      // After close() the unresolved events were already spooled synchronously.
      if (failed.length > 0 && !this.closed) this.writeSpool(failed);
    } finally {
      this.inDelivery = [];
    }
  }

  private async drainSpool(): Promise<number> {
    if (!this.enabled || this.closed || Date.now() < this.notBefore) return 0;
    let resolved = 0;
    let delivered = false;
    for (const name of this.listSpool()) {
      const path = join(this.spoolDir, name);
      const events = this.readSpoolFile(path);
      if (events === null) continue; // removed concurrently
      if (events.length === 0) {
        unlinkSync(path);
        continue;
      }
      const result = await this.deliverAll(events, false);
      resolved += result.resolved;
      if (result.failed.length > 0) {
        if (result.resolved > 0) this.replaceSpoolFile(path, result.failed);
        this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
        return resolved;
      }
      unlinkSync(path);
      delivered = true;
    }
    if (delivered) this.backoffMs = this.replayIntervalMs;
    return resolved;
  }

  /** Posts events in chunks of 200, stopping at the first unacknowledged chunk. */
  private async deliverAll(events: WireAuditEvent[], track: boolean): Promise<DeliveryResult> {
    let resolved = 0;
    for (let i = 0; i < events.length; i += MAX_CHUNK_EVENTS) {
      if (track) this.inDelivery = events.slice(i);
      if (this.closed || Date.now() < this.notBefore) {
        return { failed: events.slice(i), resolved };
      }
      const chunk = events.slice(i, i + MAX_CHUNK_EVENTS);
      const result = await this.deliverChunk(chunk);
      resolved += result.resolved;
      if (result.failed.length > 0) {
        return { failed: [...result.failed, ...events.slice(i + MAX_CHUNK_EVENTS)], resolved };
      }
    }
    return { failed: [], resolved };
  }

  /** Posts one chunk and applies the E-2 response table (REQ-OBS-005). */
  private async deliverChunk(chunk: WireAuditEvent[]): Promise<DeliveryResult> {
    const outcome = await this.post(chunk);
    if (outcome.kind === 'error') {
      this.recordError(outcome.error);
      return { failed: chunk, resolved: 0 };
    }

    const { status } = outcome;
    if (status >= 200 && status < 300) return this.applyResults(chunk, outcome.body);

    if (status === 413) {
      if (chunk.length === 1) {
        this.writeRejected([{ reason: 'http_413: payload too large', event: chunk[0] }]);
        return { failed: [], resolved: 1 };
      }
      const mid = Math.ceil(chunk.length / 2);
      const first = await this.deliverChunk(chunk.slice(0, mid));
      if (first.failed.length > 0) {
        return { failed: [...first.failed, ...chunk.slice(mid)], resolved: first.resolved };
      }
      const second = await this.deliverChunk(chunk.slice(mid));
      return { failed: second.failed, resolved: first.resolved + second.resolved };
    }

    if (status === 422) {
      const message = this.responseError(outcome.body);
      const reason = message ? `http_422: ${message}` : 'http_422';
      console.error(`${LOG_PREFIX} receiver refused a chunk of ${chunk.length} event(s): ${reason}`);
      this.writeRejected(chunk.map((event) => ({ reason, event })));
      return { failed: [], resolved: chunk.length };
    }

    if (status === 429) {
      const holdMs = parseRetryAfterMs(outcome.retryAfter) ?? this.replayIntervalMs;
      this.notBefore = Math.max(this.notBefore, Date.now() + holdMs);
      this.recordError('rate_limited');
      return { failed: chunk, resolved: 0 };
    }

    this.recordError(`http_${status}`);
    return { failed: chunk, resolved: 0 };
  }

  /** Handles a 2xx body: inserted/duplicate are done, rejected goes to rejected/. */
  private applyResults(chunk: WireAuditEvent[], body: string): DeliveryResult {
    let results: unknown;
    try {
      results = (JSON.parse(body) as { results?: unknown }).results;
    } catch {
      results = undefined;
    }
    if (!Array.isArray(results)) {
      this.recordError('bad_response');
      return { failed: chunk, resolved: 0 };
    }

    const byId = new Map<string, { status?: unknown; reason?: unknown }>();
    for (const r of results) {
      if (r && typeof r === 'object' && typeof (r as { event_id?: unknown }).event_id === 'string') {
        byId.set((r as { event_id: string }).event_id, r as { status?: unknown; reason?: unknown });
      }
    }

    const failed: WireAuditEvent[] = [];
    const rejected: RejectedRecord[] = [];
    for (const event of chunk) {
      const r = byId.get(event.event_id);
      if (r && (r.status === 'inserted' || r.status === 'duplicate')) continue;
      if (r && r.status === 'rejected') {
        const reason =
          typeof r.reason === 'string' && r.reason ? r.reason.slice(0, MAX_REASON_CHARS) : 'rejected';
        rejected.push({ reason, event });
        continue;
      }
      failed.push(event);
    }

    if (rejected.length > 0) this.writeRejected(rejected);
    if (failed.length > 0) {
      this.recordError('incomplete_response');
    } else {
      this.recordSuccess();
    }
    return { failed, resolved: chunk.length - failed.length };
  }

  private async post(chunk: WireAuditEvent[]): Promise<PostOutcome> {
    const body = JSON.stringify({ events: chunk });
    const ts = Math.floor(Date.now() / 1000).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const doFetch = this.fetchImpl ?? globalThis.fetch;
    try {
      const res = await doFetch(this.ingestUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Audit-Key-Id': this.keyId,
          'X-Audit-Timestamp': ts,
          'X-Audit-Signature': `sha256=${this.sign(ts, body)}`,
        },
        body,
        signal: controller.signal,
      });
      const text = await res.text();
      return { kind: 'response', status: res.status, body: text, retryAfter: res.headers.get('retry-after') };
    } catch (err) {
      return { kind: 'error', error: controller.signal.aborted ? 'timeout' : `network: ${errorMessage(err)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  private responseError(body: string): string {
    try {
      const parsed = JSON.parse(body) as { error?: unknown };
      return typeof parsed.error === 'string' ? parsed.error.slice(0, 200) : '';
    } catch {
      return '';
    }
  }

  private recordError(error: string): void {
    if (!this.failing || this.lastError !== error) {
      console.error(`${LOG_PREFIX} delivery failed: ${error}; events kept in the spool`);
    }
    this.failing = true;
    this.lastError = error;
    this.lastErrorAt = new Date().toISOString();
  }

  private recordSuccess(): void {
    if (this.failing) console.log(`${LOG_PREFIX} delivery restored`);
    this.failing = false;
    this.lastSuccessAt = new Date().toISOString();
  }

  // ---------------------------------------------------------------------------
  // Replay timer
  // ---------------------------------------------------------------------------

  private scheduleReplay(delayMs: number): void {
    if (this.closed) return;
    if (this.replayTimer) clearTimeout(this.replayTimer);
    this.replayTimer = setTimeout(() => {
      this.replayTimer = null;
      void this.replaySpool().then(() => {
        const holdMs = this.notBefore - Date.now();
        this.scheduleReplay(Math.max(this.backoffMs, holdMs));
      });
    }, delayMs);
    this.replayTimer.unref();
  }

  // ---------------------------------------------------------------------------
  // Spool (JSONL files; tmp then rename)
  // ---------------------------------------------------------------------------

  /** Spool file names, oldest first. */
  private listSpool(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.spoolDir);
    } catch {
      return []; // nothing spooled yet
    }
    return names
      .filter((f) => SPOOL_FILE_RE.test(f))
      .sort((a, b) => {
        const ta = Number(SPOOL_FILE_RE.exec(a)?.[1] ?? 0);
        const tb = Number(SPOOL_FILE_RE.exec(b)?.[1] ?? 0);
        return ta - tb || a.localeCompare(b);
      });
  }

  private dirBytes(dir: string, match: (name: string) => boolean): number {
    let total = 0;
    try {
      for (const name of readdirSync(dir)) {
        if (match(name)) total += statSync(join(dir, name)).size;
      }
    } catch {
      return 0;
    }
    return total;
  }

  private writeSpool(events: WireAuditEvent[]): void {
    if (events.length === 0) return;
    const data = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    try {
      mkdirSync(this.spoolDir, { recursive: true, mode: 0o700 });
      const used = this.dirBytes(this.spoolDir, (n) => SPOOL_FILE_RE.test(n));
      if (used + Buffer.byteLength(data) > this.maxSpoolBytes) {
        this.spillToStderr('SPOOL_FULL', events);
        return;
      }
      const suffix = randomUUID().replace(/-/g, '').slice(0, 6);
      const finalPath = join(this.spoolDir, `spool-${Date.now()}-${suffix}.jsonl`);
      const tmpPath = `${finalPath}.tmp`;
      writeFileSync(tmpPath, data, { mode: 0o600 });
      renameSync(tmpPath, finalPath);
    } catch (err) {
      console.error(`${LOG_PREFIX} spool write failed: ${errorMessage(err)}`);
      this.spillToStderr('SPOOL_WRITE_FAILED', events);
    }
  }

  /** Rewrites a partially delivered spool file with only its undelivered events. */
  private replaceSpoolFile(path: string, events: WireAuditEvent[]): void {
    const tmpPath = `${path}.tmp`;
    try {
      writeFileSync(tmpPath, events.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
      renameSync(tmpPath, path);
    } catch (err) {
      // The original file still holds every event, so nothing is lost; the
      // already-delivered ones are resent and de-duplicated by the receiver.
      console.error(`${LOG_PREFIX} spool rewrite failed: ${errorMessage(err)}`);
    }
  }

  /**
   * Reads a spool file. Lines that fail the event schema are moved to rejected/.
   * Null if the file is gone, or is not a regular file within the spool cap
   * (a symlink is never followed); such a file is left in place and not sent.
   */
  private readSpoolFile(path: string): WireAuditEvent[] | null {
    let fd: number;
    try {
      fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`${LOG_PREFIX} spool file ${basename(path)} not read: ${errorMessage(err)}`);
      }
      return null;
    }
    let text: string;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > this.maxSpoolBytes) {
        console.error(
          `${LOG_PREFIX} spool file ${basename(path)} not read: not a regular file within the spool cap`,
        );
        return null;
      }
      text = readFileSync(fd, 'utf8');
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
    const events: WireAuditEvent[] = [];
    const corrupt: RejectedRecord[] = [];
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const event = parseWireEvent(JSON.parse(line));
        if (event) {
          events.push(event);
          continue;
        }
      } catch {
        // fall through to corrupt
      }
      corrupt.push({ reason: 'corrupt_spool_line', raw: line.slice(0, MAX_CORRUPT_LINE_CHARS) });
    }
    if (corrupt.length > 0) this.writeRejected(corrupt);
    return events;
  }

  private writeRejected(records: RejectedRecord[]): void {
    if (records.length === 0) return;
    const rejectedAt = new Date().toISOString();
    const data =
      records.map((r) => JSON.stringify({ rejected_at: rejectedAt, ...r })).join('\n') + '\n';
    const reasons = [...new Set(records.map((r) => r.reason))].join(', ');
    console.error(`${LOG_PREFIX} ${records.length} event(s) rejected by the receiver: ${reasons}`);
    try {
      mkdirSync(this.rejectedDir, { recursive: true, mode: 0o700 });
      const used = this.dirBytes(this.rejectedDir, (n) => n.endsWith('.jsonl'));
      if (used + Buffer.byteLength(data) > this.maxSpoolBytes) {
        this.spillToStderr('SPOOL_FULL', records);
        return;
      }
      appendFileSync(join(this.rejectedDir, `rejected-${Date.now()}.jsonl`), data, { mode: 0o600 });
    } catch (err) {
      console.error(`${LOG_PREFIX} rejected write failed: ${errorMessage(err)}`);
      this.spillToStderr('SPOOL_WRITE_FAILED', records);
    }
  }

  /** Last resort when the disk cannot take the events: keep them in the container log. */
  private spillToStderr(tag: string, items: unknown[]): void {
    for (const item of items) {
      process.stderr.write(`${LOG_PREFIX} ${tag} ${JSON.stringify(item)}\n`);
    }
  }
}
