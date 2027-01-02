# Audit Event Forwarder

The audit forwarder sends economics audit events (cost, budget, anomaly, routing) to a governance audit-ingest receiver (a separate service, for example the receiver shipped with the Bulletproof governance plugin). Events are buffered in memory and spooled to disk for at-least-once delivery; mount a volume at the spool directory to keep the spool when the container is recreated (see [Storage](#storage-the-spool-directory)).

**The forwarder is OFF by default.** Set `AUDIT_FORWARDER_ENABLED=true` to turn it on. While it is off, the API creates no spool directory, starts no timers and makes no network requests, and `GET /economics/health` reports `audit_forwarder: {"enabled": false, "reason": "disabled (...)"}`.

## Configuration

| Environment Variable | Default | Purpose |
|---|---|---|
| `AUDIT_FORWARDER_ENABLED` | `false` | Master switch. Everything below applies only when it is `true`. |
| `GOVERNANCE_AUDIT_INGEST_URL` | `http://localhost:8127/v1/audit/events` | Receiver endpoint URL; must be `http://` or `https://`, otherwise delivery stays disabled. From a container, point it at the host, e.g. `http://host.docker.internal:8127/v1/audit/events` with `extra_hosts: ["host.docker.internal:host-gateway"]`. |
| `GOVERNANCE_AUDIT_INGEST_HMAC_SECRET` | (empty) | Shared HMAC key for signing requests |
| `GOVERNANCE_AUDIT_INGEST_KEY_ID` | `economics-api` | Producer identity (sent in `X-Audit-Key-Id` header) |
| `AUDIT_SPOOL_DIR` | `/var/lib/economics-audit/spool` | Spool directory (in the container's filesystem unless you mount a volume there; see [Storage](#storage-the-spool-directory)) |
| `GOVERNANCE_AUDIT_INGEST_TIMEOUT_MS` | `2000` | HTTP request timeout (milliseconds) |
| `AUDIT_REPLAY_INTERVAL_MS` | `15000` | Spool replay base interval (milliseconds) |

All other constants are hardcoded: batch size 200, flush delay 100 ms (from first buffered event), base replay interval 15 s (doubled on failure), maximum backoff 300 s, spool cap 100 MiB, rejected/ cap 100 MiB.

## Architecture

Events flow through three stages:

### 1. In-Memory Buffer

When `emit(event)` is called:
- Event is buffered in memory
- UUID `event_id` is generated and returned immediately
- `agent_id`, `tool_name`, `task_id` and `target_agent_id` longer than 256 characters are replaced by their first 128 characters, `...sha256:` and the SHA-256 of the full value
- Flush is scheduled 100 ms after the first unflushed event (`config.auditWriteBatchMs`, hardcoded in `src/config.ts`; no environment override)

### 2. Flush to Receiver or Spool

When the buffer flushes:

| Response | Action |
|---|---|
| **2xx** | Per-event `results`: `inserted`/`duplicate` are done, `rejected` events go to `rejected/` with the receiver's reason, events missing from `results` stay pending (`incomplete_response`). A body without a `results` array keeps the whole chunk pending (`bad_response`). |
| **401, 403, 404** | Authorization/endpoint errors; batch spooled; retried with backoff. |
| **413** | The chunk is bisected and each half re-posted (no pre-sizing is done before sending). A single-event 413 is moved to `rejected/` with reason `http_413: payload too large`. |
| **422** | The receiver refused the whole chunk: every event in it is moved to `rejected/` with reason `http_422: <error>` (not a per-event result inside a 200). |
| **429** | Rate-limited; batch spooled; backoff per `Retry-After` header. |
| **5xx** | Server error; batch spooled; retried with backoff. |
| **Network timeout** | No response within `GOVERNANCE_AUDIT_INGEST_TIMEOUT_MS`; batch spooled. |

Spooled batches are written to `<spool>/spool-<epochms>-<6-hex-random>.jsonl` (atomic rename).

### 3. Spool Replay

On each replay tick the spool files are walked **oldest first** until the first file that does not fully resolve:
- A spool file that is not a regular file (a symlink is never followed) or is larger than the spool cap is not read, sent or deleted; it is reported on stderr (`spool file <name> not read`)
- Each line must match the event schema (exactly the 10 wire keys, UUID `event_id` and `audit_session_id`, parseable `timestamp`, an `economics.*` `event_type`, a known `outcome`, a JSON-object `detail` of at most 16,384 bytes); a line that does not is moved to `rejected/` as `corrupt_spool_line`, and only the 10 wire keys of a valid line are sent
- Each file is posted in chunks of 200 events
- Fully resolved (acknowledged or moved to `rejected/`): file deleted, next file
- Partly resolved: the file is rewritten with only the still-unacknowledged events, the backoff doubles, and the walk stops
- Nothing resolved (429, 5xx, 401/403/404, timeout, network error): the file is left as is, the backoff doubles, and the walk stops

Backoff strategy: the first replay delay is the base interval (15 s); after a failure it doubles (30, 60, 120, 240, then capped at 300 s). It resets to the base interval once a tick deletes at least one file. A 429 additionally holds all sending until its `Retry-After` has passed.

## Event Types

The forwarder sends events with `economics.*` event types:

```
ECONOMICS_COST_EVENT           = "economics.cost_event"
ECONOMICS_BUDGET_WARNING       = "economics.budget_warning"
ECONOMICS_BUDGET_BREACH        = "economics.budget_breach"
ECONOMICS_BUDGET_ENFORCEMENT   = "economics.budget_enforcement"
ECONOMICS_ANOMALY_DETECTED     = "economics.anomaly_detected"
ECONOMICS_MODEL_ROUTED         = "economics.model_routed"
ECONOMICS_CHARGEBACK_GENERATED = "economics.chargeback_generated"
```

A threshold alert is sent once per threshold and month: `economics.budget_warning` for the
lowest threshold, `economics.budget_breach` for the next two and `economics.budget_enforcement`
for the highest. A call refused because of an agent's limit gives
`economics.budget_enforcement` with `action_taken: "refused"`, each time.

The API service does not emit `economics.chargeback_generated` today: its emitter
(`ChargebackEngine`) is library code that no request path runs.

## Health / Monitoring

The forwarder exports status in the container health endpoint (port 8097):

```
GET http://127.0.0.1:8097/economics/health
{
  "status": "ok",
  "service": "agent-economics",
  "audit_forwarder": {
    "enabled": true,
    "key_id": "economics-api",
    "pending_buffer": 5,
    "spool_files": 2,
    "spool_bytes": 45678,
    "rejected_files": 0,
    "last_success_at": "2026-10-07T17:12:30.456+00:00",
    "last_error": null,
    "last_error_at": null
  }
}
```

**Fields:**

- **`enabled`:** true if the forwarder is switched on AND both an ingest secret and an `http(s)` endpoint URL are configured.
- **`key_id`:** The producer identity (`economics-api`).
- **`pending_buffer`:** Events in the in-memory buffer waiting to flush.
- **`spool_files`:** Count of queued batches in the spool directory.
- **`spool_bytes`:** Total bytes of all spool files.
- **`rejected_files`:** Count of permanently rejected batches in `rejected/`.
- **`last_success_at`:** Timestamp of the last successful POST (full chunk acknowledged).
- **`last_error`:** Last error. Possible values: `rate_limited`, `timeout`, `network: <details>`, `http_<status>`, `bad_response`, `incomplete_response`.
- **`last_error_at`:** When the error occurred.

## Storage: the spool directory

The spool is `AUDIT_SPOOL_DIR` (default `/var/lib/economics-audit/spool`). The image creates
that directory, owned by `node`, but declares no volume, and the shipped `compose.yaml` mounts
none: the spool is in the container's own filesystem. It survives a restart of the same
container (`docker compose restart`) but is lost when the container is recreated (a new
release image, `docker compose up -d` after a pin change, `docker compose down`). To keep it across those, mount a
named volume at the spool path, for example in a `compose.override.yaml`:

```yaml
services:
  economics-api:
    volumes:
      - economics-audit-spool:/var/lib/economics-audit/spool
volumes:
  economics-audit-spool:
```

A fresh named volume takes the directory's `node` ownership, so the API can write to it.
The layout:

```
/var/lib/economics-audit/spool/
├── spool-<ms>-<hex>.jsonl      # Pending POST batches (oldest first)
├── spool-<ms>-<hex>.jsonl
├── rejected/
│   ├── rejected-<ms>.jsonl      # Permanently rejected events
│   └── rejected-<ms>.jsonl
└── ...
```

**Size limits:** Main spool cap 100 MiB (read-only from code). `rejected/` directory also cap 100 MiB (separate).

When spool exceeds capacity, pending events are written to stderr (one JSON object per line) and NOT spooled:
```
[audit-forwarder] SPOOL_FULL {"event_id":"...","event_type":"...","detail":{...}}
```

Those events are **dropped** from delivery: they exist only in the container log and are not retried. Restore the receiver so the spool drains below the cap.

## Disabling Delivery

To switch the forwarder off entirely, leave `AUDIT_FORWARDER_ENABLED` unset or `false` (the default): nothing is buffered, spooled or sent.

With the forwarder switched on but `GOVERNANCE_AUDIT_INGEST_HMAC_SECRET` empty or unset:

- Forwarder disabled (status `enabled: false`)
- Events are still buffered and flushed to spool
- No HTTP requests attempted
- Status shows `"last_error": null` (not an error state when disabled)
- Every spool replay cycle, `last_error` remains null; no error is recorded

To re-enable, set the secret and restart. Pending events in the spool are retried.

## Error Responses and Handling

All responses from the receiver have documented meanings:

| Code | Reason | Action |
|---|---|---|
| 2xx | Accepted | `inserted`/`duplicate` events are done; `rejected` events move to `rejected/`; events missing from `results` stay pending |
| 413 | Batch too large | Bisect in half; retry each half. Single-event 413 → `rejected/` |
| 422 | Schema error | Move entire chunk to `rejected/`; log reason |
| 429 | Rate-limited | Spool; hold all sending until `Retry-After` has passed (parsed value capped at 1 hour; the doubling backoff itself is capped at 300 s, and the next replay waits for the longer of the two) |
| 401, 403, 404 | Auth / not found | Spool; retry with backoff |
| 5xx | Server error | Spool; retry with backoff |
| Network error / timeout | Connection failed | Spool; retry with backoff |

**Receiver contract:** see the audit-ingest receiver documentation of your governance deployment (in the Bulletproof governance plugin: `docs/audit-ingest-receiver.md`) for rate limits, event age windows, and per-field validation.

## Integration with Governance

Once an event batch is successfully POSTed (HTTP 2xx), the receiver writes each event to its governance audit database (for the Bulletproof governance plugin, `state/audit.db` under the plugin's data directory) in a single transaction. The forwarder does not read back; it relies on the per-event `results` in the 2xx body as confirmation.

For visibility into what the receiver accepted vs. rejected, check the response body:

```json
{
  "accepted": 100,
  "inserted": 95,
  "duplicates": 2,
  "rejected": 3,
  "results": [
    {"index": 0, "event_id": "...", "status": "inserted"},
    {"index": 1, "event_id": "...", "status": "duplicate"},
    {"index": 2, "event_id": "...", "status": "rejected", "reason": "stale_event"}
  ]
}
```

Retry is per event: after a partial result only the unacknowledged events are kept (the spool file is rewritten with them), and a file leaves the spool once every event in it is acknowledged or moved to `rejected/`.

## Monitoring Spool Depth

These commands are for the `compose.yaml` stack, run from the repository directory. For a
container started with `docker run --name economics-api` ([INSTALL.md](INSTALL.md)), replace
`docker compose exec` with `docker exec`.

```bash
# Check pending queues
docker compose exec economics-api ls -lh /var/lib/economics-audit/spool/
docker compose exec economics-api du -sh /var/lib/economics-audit/spool/

# Check rejected batches
docker compose exec economics-api ls -l /var/lib/economics-audit/spool/rejected/ 2>/dev/null || echo "No rejections"

# Health check
curl -s http://127.0.0.1:8097/economics/health | jq .audit_forwarder   # from the host; port 8097 is published to loopback
```

## Troubleshooting

**`enabled: false` in health endpoint:**

If the status has `"reason": "disabled (...)"`, the forwarder is switched off: set `AUDIT_FORWARDER_ENABLED=true` and restart. Otherwise:
```bash
# Check if secret and URL are both configured
docker compose exec economics-api sh -c 'printf "secret_set: %d url_set: %d\n" "$([ -n "$GOVERNANCE_AUDIT_INGEST_HMAC_SECRET" ] && echo 1 || echo 0)" "$([ -n "$GOVERNANCE_AUDIT_INGEST_URL" ] && echo 1 || echo 0)"'

# Both must be non-empty. If either is empty, set in compose .env or vault and restart.
```

**Growing `spool_files` / `spool_bytes`:**
```bash
# Receiver may be unreachable or rate-limiting
curl http://127.0.0.1:8127/v1/audit/health  # check receiver status

# If 429, increase rate limits in receiver config (GOVERNANCE_AUDIT_INGEST_*)

# If last_error starts with "network:", verify the receiver process is running
# under whatever supervisor you use for it (launchd, systemd, a container).
```

**Rejected files accumulating:**
```bash
# Check the reason
docker compose exec economics-api sh -c 'tail /var/lib/economics-audit/spool/rejected/rejected-*.jsonl'

# Common: events older than receiver's max age (default 7 days)
# Fix: reduce the age of events being emitted, or increase GOVERNANCE_AUDIT_INGEST_MAX_AGE_SEC
```

**Spool full (100 MB exceeded):**
```
[audit-forwarder] SPOOL_FULL {"event_id":"...","event_type":"...","detail":{...}}
```
Events past the cap are written to stderr and are not retried. The 100 MiB cap is the `maxSpoolBytes` constructor default in `src/audit/audit-bus-bridge.ts` (no environment override); restore the receiver so the spool drains, or reduce event emission until it recovers.
