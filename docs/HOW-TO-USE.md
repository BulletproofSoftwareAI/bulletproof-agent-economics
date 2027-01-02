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
| `GET` | `/economics/projects/:id/budget` | token | Budget, current spend and the last 20 alerts. |
| `PUT` | `/economics/projects/:id/budget` | **admin** | Set the project's monthly budget cap. The body has `cap_cents` only. Rate-limited (20/min). |

```bash
curl -s -X PUT http://localhost:8097/economics/projects/proj-42/budget \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"cap_cents":500000}'
```

`cap_cents` must be a positive integer (anything else gets 400). The cap applies
to the current calendar month (UTC). The fields earlier versions stored without
applying them (`period_type`, `inheritance_strategy`, `agent_weights`,
`threshold_*_pct`, `alert_channels` and the channel addresses) get 400 with their names.

### Agents

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/agents/:id/session` | token | Current (or `?session_id=`) session cost for an agent. |
| `GET` | `/economics/agents/:id/ledger` | token | Last 12 ledger periods for an agent. |
| `GET` | `/economics/agents/:id/budget` | token | The agent's limit with this month's figures (`limit` is `null` without one) and the last 20 alerts. |
| `PUT` | `/economics/agents/:id/budget` | **admin** | Set the agent's monthly limit: `{ "cap_cents": 2000 }`. Rate-limited (20/min). |
| `DELETE` | `/economics/agents/:id/budget` | **admin** | Remove the limit (404 if there is none). Rate-limited (20/min). |
| `POST` | `/economics/agents/:id/reservations` | **admin** | Ask before a call. Make the call only when the answer has `"allowed": true`. |
| `DELETE` | `/economics/agents/:id/reservations/:reservation_id` | **admin** | The call was not made: give the amount back (404 if the reservation is not open). |

#### Keep an agent within its limit

1. Before the call, ask with the tier, the input tokens and the most output tokens the call may use:

```bash
curl -s -X POST http://localhost:8097/economics/agents/builder-1/reservations \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"routed_tier":"sonnet","input_tokens":12000,"max_output_tokens":4000}'
# -> 201 { "allowed": true, "reservation_id": "...", "expires_at": "...", "limit": { ... } }
```

| Answer | Meaning |
|--------|---------|
| 201, `allowed: true` | The estimated cost is reserved for 60 minutes. |
| 200, `allowed: true`, `reservation_id: null` | The agent has no limit. |
| 409, `allowed: false` | The limit does not cover this call. |
| 400, `allowed: false` | The request is not valid. |
| 503, `allowed: false` | The limit cannot be checked. Do not make the call. |

Treat every other answer, and no answer, as a refusal too.

2. After the call, send its cost event with the `reservation_id`. The actual cost then takes the
   place of the estimate. If the call was not made, delete the reservation.

`limit` has the figures before this request: `period`, `cap_cents`, `spent_cents`,
`reserved_cents` and `pct_used`. What a limit does not cover is in
[ADMINISTRATOR.md](ADMINISTRATOR.md#limits-per-agent).

### Trends & forecast

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/trends` | token | Daily cost history + a 14-day projection (daily mean × 14, band ± standard deviation × 14). `?days=` (max 90), `?project_id=`. |

### Chargeback

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/economics/chargeback` | token | Chargeback line items for a period. `?start=`, `?end=` (YYYY-MM-DD), `?scope=project\|agent\|department\|organization`. |
| `GET` | `/economics/chargeback/export` | token | Same data as download. `?format=json\|csv`. CSV cells are quoted, and a cell that starts with `=`, `+`, `-`, `@`, tab or CR gets a leading `'` so a spreadsheet does not run it. `cost_cents` is rounded down per row; `cost_microcents` is the exact cost (1 cent = 1,000,000), and `report_total_cost_cents` is the total of the whole export, the same on every row (do not add it up). |

Chargeback counts every `cost_events` row, so the zero-cost rows written by
`/economics/route` previews (project `routing-preview`) appear as line items with
0 cost and add to `total_events`. So do the `manual-override` rows an earlier
version may have written.

```bash
curl -s "http://localhost:8097/economics/chargeback/export?format=csv&start=2026-07-01&end=2026-07-31" \
  -H "Authorization: Bearer $TOKEN" -o chargeback.csv
```

### Routing

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/economics/route` | token¹ | Advisory routing recommendation for a task (does not record a cost). |
| `GET` | `/economics/routing/history` | token | Routing decision log. `?limit=` (max 200). |

¹ `/economics/route` takes a token with **any role, viewer included**, by design.
It is an advisory lookup: it returns a recommendation and binds no agent to it,
so a per-prompt hook can call it with a least-privilege viewer token. Each call writes one zero-cost `routing-preview` row to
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
budgets, agent limits, ledger, chargeback, trends) add up the exact cost and are rounded down once. The hourly
rate of `/economics/live` comes from the exact cost too and is rounded to the nearest cent (a half goes
up). So the total of a report can be higher than the sum of its lines. The response does not carry a budget
decision; thresholds are reported as [alerts](ADMINISTRATOR.md#alerts).

`reservation_id` (optional) closes the reservation made for this call; anything but a UUID gets 400.
If no open reservation of this agent has the id, the cost is still recorded and the API logs a
warning; the response does not show it. A presence heartbeat does not close a reservation.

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

`budget_update` messages are filtered by project, or by agent for an agent's limit, and
`anomaly_alert` / `routing_decision` by agent; `cost_event` by both. Without a subscription, or
for a list you did not send, a client receives everything.

Broadcast message types: `cost_event` (each recorded cost event), `budget_update`,
`anomaly_alert` and `routing_decision` (each `/economics/route` call).

`budget_update` comes after each cost event of a capped project with the current figures, and then
`threshold_pct` and `threshold_action` are `null`. An alert is a `budget_update` in which both are
set (`MONITOR`, `WARN`, `THROTTLE` or `BLOCK`); it comes once per threshold and month.
`scope_type` is `project` or `agent`, and `scope_id` its id.

## Dashboard

The Vite/React dashboard (served on port 8080 in Docker) polls `/economics/live`
and `/economics/trends` and subscribes to the WebSocket stream. It renders:

- **Cost Rate Indicator** — live cents/hour + active agents.
- **Spend vs Budget** — per-project bars with threshold coloring.
- **Trend Chart** — daily history with forecast band.
- **Routing Feed** — recent routing decisions.
- **Alert Feed** — budget alerts and anomalies streamed over WebSocket.

A green/red dot in the header reflects the live WebSocket connection state.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
