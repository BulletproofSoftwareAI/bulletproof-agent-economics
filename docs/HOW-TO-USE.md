# How to use — bulletproof-agent-economics

All routes are mounted under the **`/economics`** prefix on the API port
(default `8097`), except `GET /health`. Every route except the two health routes requires a JWT bearer
token; some write routes additionally require the `admin` role. See
[ADMINISTRATOR.md](ADMINISTRATOR.md) for the auth model and token minting.

```
Authorization: Bearer <jwt>
```

> Without `ECONOMICS_JWT_SECRET` the API fails closed (HTTP 500, WebSocket
> refused). For local development only, `ECONOMICS_AUTH_DEV_BYPASS=true` (never
> honoured when `NODE_ENV=production`) runs requests as a read-only dev
> **viewer** over both HTTP and the WebSocket stream; admin-only routes return
> 403.

## REST endpoints

### Health

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/health` | none | Health in the shared `health/v1` shape, plus version. |
| `GET` | `/economics/health` | none | The same answer at the older path. |

```bash
curl -s http://localhost:8097/health
```

The answer follows the suite's `health/v1` contract (`contracts/health-v1.md` in
bulletproof-marketplace): `contract`, `name` (`agent-economics`), `version`, `status`
(`ok`, `degraded` or `down`) and `checks`. It is built from in-process state; the route
itself queries nothing.

| Check | Required | Status |
|-------|----------|--------|
| `database` | yes | `down` with the error code (for example `ECONNREFUSED` or `57P01`) after a query or the pool failed to reach Postgres; `ok` again after the next query that succeeds. Request-level SQL errors (a constraint, a bad value) do not count. |
| `audit_forwarder` | no | `off` when the forwarder is not enabled; `degraded` when its last error is newer than its last success; else `ok`. |

HTTP 200 for `ok` and `degraded`, 503 for `down`, with `Cache-Control: no-store`.
The older fields stay: `service`, `timestamp` and `audit_forwarder` (the forwarder's
full status). Before health/v1 the route always answered 200; it now answers 503 while
the `database` check is `down`, and with the 1.2.0 image the compose healthcheck then reports
the container unhealthy. The route does not ask the database itself, so an outage can show late.

### Live metrics (dashboard feed)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/live` | token | Cost rate, active agents, per-project spend vs. budget, recent events. |

`cost_rate_cents_per_hour` is computed from real spend in a trailing window
(`COST_RATE_WINDOW_MINUTES`, default 15) and extrapolated hourly. `active_agents`
are agents seen within `ACTIVE_AGENT_WINDOW_MINUTES` (default 15).
`events_per_minute` is the number of events recorded in the current clock
minute (presence heartbeats included).

### Projects & budgets

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/projects/:id` | token | Project cost ledger + per-agent breakdown + current budget. |
| `GET` | `/economics/projects/:id/budget` | token | Budget config + current spend. |
| `PUT` | `/economics/projects/:id/budget` | **admin** | Upsert the project's monthly budget cap. Also stores thresholds, period type, inheritance strategy and alert channels, which have no effect ([not implemented](ADMINISTRATOR.md#not-implemented)). Rate-limited (20/min). |

```bash
curl -s -X PUT http://localhost:8097/economics/projects/proj-42/budget \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"cap_cents":500000,"period_type":"monthly","threshold_warn_pct":80}'
```

`cap_cents` must be a positive integer (anything else gets 400). The cap applies
to the current calendar month (UTC). Stored defaults if omitted:
`period_type=monthly`, `inheritance_strategy=POOL`, thresholds `60/80/90/100`,
`alert_channels=["slack"]`.

### Agents

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/agents/:id/session` | token | Current (or `?session_id=`) session cost for an agent. |
| `GET` | `/economics/agents/:id/ledger` | token | Last 12 ledger periods for an agent. |

### Trends & forecast

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/trends` | token | Daily cost history + a 14-day projection (daily mean × 14, band ± standard deviation × 14). `?days=` (max 90), `?project_id=`. |

### Chargeback & ROI

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/chargeback` | token | Chargeback line items for a period. `?start=`, `?end=` (YYYY-MM-DD), `?scope=project\|agent\|department\|organization`. |
| `GET` | `/economics/chargeback/export` | token | Same data as download. `?format=json\|csv`. CSV cells are quoted, and a cell that starts with `=`, `+`, `-`, `@`, tab or CR gets a leading `'` so a spreadsheet does not run it. `cost_cents` is rounded down per row; `cost_microcents` is the exact cost (1 cent = 1,000,000), and `report_total_cost_cents` is the total of the whole export, the same on every row (do not add it up). |
| `GET` | `/economics/roi/:feature_id` | token | Reads `roi_calculations` for a feature (404 if none). The service never writes that table, so this is 404 unless you insert rows yourself. |

Chargeback counts every `cost_events` row, so the zero-cost rows written by
`/economics/route` previews (project `routing-preview`) and routing overrides
(project `manual-override`) appear as line items with 0 cost and add to
`total_events`.

```bash
curl -s "http://localhost:8097/economics/chargeback/export?format=csv&start=2026-07-01&end=2026-07-31" \
  -H "Authorization: Bearer $TOKEN" -o chargeback.csv
```

### Routing

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/economics/route` | token¹ | Advisory routing recommendation for a task (does not record a cost). |
| `GET` | `/economics/routing/history` | token | Routing decision log. `?limit=` (max 200). |
| `POST` | `/economics/routing/override` | **admin** | Record a manual tier choice for an agent in the routing history (a zero-cost `manual-override` row). It does not change later `/economics/route` recommendations and emits no audit event. Rate-limited (10/min). |

¹ `/economics/route` takes a token with **any role, viewer included**, by design.
It is an advisory lookup: it returns a recommendation and binds no agent to it,
so a per-prompt hook can call it with a least-privilege viewer token. Recording
a manual override is `POST /economics/routing/override`, which stays
admin-only. Each call writes one zero-cost `routing-preview` row to
`cost_events` (when the database is reachable), which the routing history
reads, and counts against the per-IP rate limit. Those rows also appear in
chargeback, `GET /economics/anomalies` baselines and, when it is an agent's
latest row, as its "current session" in `/economics/agents/:id/session`.

```bash
curl -s -X POST http://localhost:8097/economics/route \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"taskDescription":"refactor the auth module across 30 files","agentId":"builder-1","fileCount":30}'
# -> { model_tier, model_id, rationale, estimated_cost_cents, confidence, signals_used, media }
```

The response also carries a `media` field: if the task description matches an
image / video / TTS intent, it returns `{ modality, tier }`
(`nano-banana-pro` / `veo` / `elevenlabs`).

### Cache

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/cache/stats` | token | Per-layer cache statistics from the TokenOptimizer. No request path uses a cache layer, so every figure is 0. |

### Anomalies

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/anomalies` | token | Cost events in the last 24 h that cost at least `ANOMALY_MULTIPLIER_THRESHOLD` (default 10) times the agent's average over the preceding `ANOMALY_BASELINE_WINDOW_DAYS` (default 7). An agent with no earlier events, or a zero average, is never listed. |
| `POST` | `/economics/anomalies/:id/resolve` | **admin** | Mark an anomaly investigated (`{ "resolution": "..." }`). |

### Cost-event ingest

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/economics/events` | **admin** | Record a cost event. Delegates to the MeteringEngine (DB + Redis + audit + anomaly/budget checks). Rate-limited per token subject (`RATE_LIMIT_INGEST_PER_MINUTE`, default 1200/min); refused requests (401/403) are also limited per client IP (`RATE_LIMIT_PER_MINUTE`), which never blocks a valid admin token. Body limit 64 KB, parsed only after the token is accepted. |

```bash
curl -s -X POST http://localhost:8097/economics/events \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{
    "event_type":"llm_call","agent_id":"builder-1","session_id":"s-1",
    "project_id":"proj-42","model":"claude-sonnet-5","routed_tier":"sonnet",
    "input_tokens":12000,"output_tokens":3000,"cache_read_tokens":0,"latency_ms":1800
  }'
# -> 201 { "recorded": true, "event_id": "...", "cost_cents": 5 }
# (sonnet: 12000 x 200 + 3000 x 1000 = 5,400,000 micro-cents, floored to 5 cents)
```

Required string fields: `agent_id`, `session_id`, `project_id`, `model`,
`routed_tier`. `event_type` defaults to `tool_use`. `routed_tier` must be a tier
in the loaded pricing table (the 13 built-ins plus any added by
`ECONOMICS_PRICING_FILE`); `event_type` one of `llm_call | tool_use |
external_api | cache_hit`. `input_tokens`, `output_tokens`, `cache_read_tokens`
and `latency_ms` (default 0) must be integers from 0 to 2,147,483,647, or the
request gets 400; so does an event whose computed cost exceeds 2,147,483,647 cents,
however large, and nothing is recorded for it. Costs are always integer cents:
an event's `cost_cents` is rounded down, so a call under one cent shows 0. Totals (project
budgets, ledger, chargeback, ROI, trends) add up the exact cost and are rounded down once. The hourly
rate of `/economics/live` comes from the exact cost too and is rounded to the nearest cent (a half goes
up), and an ROI ratio is worked out from it before any rounding. So the total of a report can be higher than the sum of its lines. The response does not carry a budget
decision; budget checks are reported over the WebSocket only.

## WebSocket stream

On the API's own host, connect to `ws://127.0.0.1:8097/economics/stream`. The
API listens on loopback only by default and has no TLS of its own, so a
**remote client connects through a TLS reverse proxy** at
`wss://<proxy-host>/economics/stream`, never to `ws://<host>:8097`; see
[ADMINISTRATOR.md, Network exposure and TLS](ADMINISTRATOR.md#network-exposure-and-tls)
for Caddy and nginx examples. **Auth is via the
`Authorization: Bearer <token>` header on the upgrade request** (not a query
string), so the token never lands in access logs. On connect you receive a
`connected` message.

Subscribe to filter by project/agent:

```json
{ "type": "subscribe", "projects": ["proj-42"], "agents": ["builder-1"] }
```

`budget_update` messages are filtered by project and `anomaly_alert` /
`routing_decision` by agent; `cost_event` by both. Without a subscription, or
for a list you did not send, a client receives everything.

Broadcast message types: `cost_event` (each recorded cost event),
`budget_update` (after each cost event of a capped project), `anomaly_alert`,
`routing_decision` (each `/economics/route` call) and `cache_savings` (defined,
but not sent in practice: no request uses a cache layer).

## Dashboard

The Vite/React dashboard (served on port 8080 in Docker) polls `/economics/live`
and `/economics/trends` and subscribes to the WebSocket stream. It renders:

- **Cost Rate Indicator** — live cents/hour + active agents.
- **Spend vs Budget** — per-project bars with threshold coloring.
- **Trend Chart** — daily history with forecast band.
- **Routing Feed** — recent routing decisions.
- **Alert Feed** — budget/anomaly/cost events streamed over WebSocket.

A green/red dot in the header reflects the live WebSocket connection state.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
