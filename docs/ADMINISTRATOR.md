# Administrator guide — bulletproof-agent-economics

## Configuration

Everything is env-driven. Full reference: [`.env.example`](../.env.example) and
[`src/config.ts`](../src/config.ts) (which holds the safe defaults). Highlights:

### Core

| Var | Default | Purpose |
|-----|---------|---------|
| `DATABASE_URL` | `postgresql://localhost:5432/agent_economics` (no credentials; supply `PGUSER`/`PGPASSWORD` or a full URL) | Authoritative cost ledger. **Required when `NODE_ENV=production`** (no fallback). |
| `REDIS_URL` | `redis://localhost:6379` | Live counters + pub/sub. |
| `ECONOMICS_PORT` | `8097` | API + WebSocket port. |
| `ECONOMICS_BIND_HOST` | `127.0.0.1` | Listen address: an IP address or `localhost`; anything else stops the API at startup. Loopback only by default. Any other address logs a clear-text warning at startup. The Docker image and `compose.yaml` set `0.0.0.0` inside the container. See [Network exposure and TLS](#network-exposure-and-tls). |
| `DASHBOARD_PORT` | `8098` | Dashboard dev-server port; used only to build the allowed browser origin for CORS and the WebSocket upgrade. The Docker dashboard image listens on 8080. |
| `ECONOMICS_PRICING_FILE` | *(empty)* | Optional JSON pricing table. See [PRICING.md](PRICING.md). |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per-client-IP request limit on every request except `POST /economics/events`: all `/economics/*` routes and unknown paths share one bucket per address, counted before any body is parsed. On `POST /economics/events` the same number limits **refused** requests (401/403) per client IP; requests with a valid admin token are not counted or blocked by it. |
| `RATE_LIMIT_INGEST_PER_MINUTE` | `1200` | Cost-event ingest (`POST /economics/events`) limit per verified token subject. |

**Rate limits.** All local agents post cost events from the same address, so a
per-IP bucket on every request would make busy sessions hit 429 and lose cost
events. Ingest therefore has two limits of its own:

1. **Refused requests, per client IP.** The token is checked first, from the
   headers. Requests that would be refused with 401 (missing, bad or expired
   token) or 403 (valid token without the admin role) count against
   `RATE_LIMIT_PER_MINUTE` for that address; once the address is over it they
   get 429 instead, until the window resets. Requests with a valid admin token
   are never counted and never blocked by this limit, so one agent with a stale
   token cannot stop the other agents on the same address from recording cost
   events.
2. **Accepted requests, per token subject, after authentication.** Keyed by the
   `sub` of the verified admin token (`RATE_LIMIT_INGEST_PER_MINUTE`). Give each
   agent host its own token subject if you want separate ingest budgets.

The ingest token is checked **before** the request body is read or parsed: a
refused request (401/403/429) is answered without parsing its body. The ingest
body is also capped at 64 KB (a cost event is a few hundred bytes).
Every other request meets the per-IP limiter first, before any body parsing.
Only `/economics/*` routes parse JSON bodies (up to 1 MB); a path outside
`/economics` is never parsed and gets 404, or 429 once the address is over
budget.
Over these limits the API answers `429`
`{"error":"rate limit exceeded"}` with `RateLimit` / `RateLimit-Policy`
headers. Two admin routes have their own in-memory per-IP limiters
(`PUT /projects/:id/budget` 20/min, `POST /routing/override` 10/min, each with
its own counter); over those the answer is `429`
`{"error":"Too many requests","retry_after_ms":…}` with `X-RateLimit-Remaining`
/ `X-RateLimit-Reset` headers. The API does not set `trust proxy`, so behind a
reverse proxy all clients share the proxy's address for the per-IP limit, and a
client that sends `X-Forwarded-For` or `Forwarded` makes express-rate-limit log
`ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` / `ERR_ERL_FORWARDED_HEADER` warnings
(the request is still served and limited by its socket address).

### Network exposure and TLS

The API and its WebSocket speak plain HTTP and `ws://`; the server has no TLS of
its own. Every client sends a bearer token, so the API **listens on loopback
only by default** (`ECONOMICS_BIND_HOST=127.0.0.1`): only clients on the same
host can reach it, at `http://127.0.0.1:8097` and
`ws://127.0.0.1:8097/economics/stream`.

- **Docker / compose.** Loopback inside a container would make a published port
  unreachable, so the API image sets `ECONOMICS_BIND_HOST=0.0.0.0` and
  `compose.yaml` sets it too. Exposure is decided by the port mapping:
  `compose.yaml` publishes `127.0.0.1:8097:8097`, so the port is still reachable
  from the host's loopback only. Publish it the same way with `docker run`
  (`-p 127.0.0.1:8097:8097`).
- **Another address.** `ECONOMICS_BIND_HOST=0.0.0.0` (or `::`, or one interface's
  address) listens on the network. The startup log names the bound address, and
  any non-loopback address also logs
  `[server] WARNING: listening on non-loopback address … without TLS`. A value
  that is not an IP address or `localhost` stops the API at startup with
  `Invalid ECONOMICS_BIND_HOST`.

**Remote clients: put a TLS reverse proxy in front.** Keep the API on loopback
and let a proxy on the same host take `https://` and `wss://` from the network
and forward them to `127.0.0.1:8097`. Remote clients then use
`https://economics.example.com/economics/...` and
`wss://economics.example.com/economics/stream`, and never `ws://<host>:8097`.
Both proxies below pass the WebSocket upgrade, which carries the
`Authorization: Bearer` header.

Caddy (gets and renews a certificate for the name by itself; WebSocket
upgrades are proxied without extra settings):

```caddyfile
economics.example.com {
	reverse_proxy 127.0.0.1:8097
}
```

nginx (bring your own certificate):

```nginx
map $http_upgrade $connection_upgrade { default upgrade; "" close; }

server {
  listen 443 ssl;
  server_name economics.example.com;
  ssl_certificate     /etc/ssl/economics/fullchain.pem;
  ssl_certificate_key /etc/ssl/economics/privkey.pem;

  location /economics/ {
    proxy_pass http://127.0.0.1:8097;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 86400s;   # the stream stays open
  }
}
```

Behind a proxy every client shares the proxy's address for the per-IP rate
limits (see the rate-limit notes above). The proxy changes nothing about the
WebSocket `Origin` check: a browser page must still come from an allowed origin
(`http://localhost:<DASHBOARD_PORT>` or `http://localhost:3000`), and
non-browser clients, which send no `Origin`, are unaffected.

### Governance audit forwarder (optional, off by default)

The API can forward every economics audit event over HTTP (HMAC-signed) to a
separate audit-ingest receiver. It is **off unless `AUDIT_FORWARDER_ENABLED=true`**;
when off, nothing is spooled, no timers run and no request is made, and
`GET /economics/health` reports `audit_forwarder.enabled: false`. Contract,
spool behaviour and troubleshooting: [audit-forwarder.md](audit-forwarder.md).

| Var | Default | Purpose |
|-----|---------|---------|
| `AUDIT_FORWARDER_ENABLED` | `false` | Master switch. |
| `GOVERNANCE_AUDIT_INGEST_URL` | `http://localhost:8127/v1/audit/events` | Receiver endpoint (E-2). |
| `GOVERNANCE_AUDIT_INGEST_KEY_ID` | `economics-api` | `X-Audit-Key-Id` header. |
| `GOVERNANCE_AUDIT_INGEST_HMAC_SECRET` | *(empty)* | Shared HMAC secret. Empty = events stay in the spool. Keep it in your secret store. |
| `AUDIT_SPOOL_DIR` | `/var/lib/economics-audit/spool` | At-least-once spool. The shipped `compose.yaml` mounts no volume here, so the spool is lost when the container is recreated; mount one to keep it ([audit-forwarder.md](audit-forwarder.md#storage-the-spool-directory)). |
| `GOVERNANCE_AUDIT_INGEST_TIMEOUT_MS` | `2000` | Per-request timeout. |
| `AUDIT_REPLAY_INTERVAL_MS` | `15000` | Spool replay base interval. |

### Authentication

| Var | Default | Purpose |
|-----|---------|---------|
| `ECONOMICS_JWT_SECRET` | *(empty)* | **Required in production.** HS256 signing secret. |
| `ECONOMICS_JWT_ISSUER` | `agent-economics` | Expected `iss` claim. |
| `ECONOMICS_JWT_MAX_AGE` | `1h` | Token max age. Set to `disabled` to honor the token's own `exp` (long-lived service tokens). |

Auth model ([`src/api/middleware/auth.ts`](../src/api/middleware/auth.ts)):

- **HS256 only.** The `none` algorithm and all others are rejected. Issuer is
  validated.
- Tokens carry `sub` and `role` (`admin` | `viewer`). Admin-only routes:
  `PUT /projects/:id/budget`, `POST /routing/override`,
  `POST /anomalies/:id/resolve`, `POST /events`. `POST /route` (the advisory
  routing lookup) is deliberately open to viewer tokens; see
  [HOW-TO-USE.md](HOW-TO-USE.md#routing).
- **Fails closed without a JWT secret.** With `ECONOMICS_JWT_SECRET` empty,
  every authenticated route returns HTTP 500 and the WebSocket upgrade is
  refused. With `NODE_ENV=production` (set in the Docker image) the API refuses
  to start at all.
- **Development bypass (opt-in):** `ECONOMICS_AUTH_DEV_BYPASS=true` with no
  secret and `NODE_ENV` not `production` runs HTTP requests and WebSocket
  clients as a synthetic dev **viewer**. Admin-only routes return 403 under the
  bypass; for admin work set `ECONOMICS_JWT_SECRET` and use an admin token.
  It is ignored in production. Do not deploy this way.
- `GET /projects/:id/budget` returns an explicit column list: the stored
  alerting credentials (`webhook_secret`, `slack_webhook_url`) are never sent to
  callers.
- WebSocket upgrades authenticate via the `Authorization` header (not a query
  string).

Mint a token with the exported helper (`generateToken(sub, role)` in
`src/api/middleware/auth.ts`) or any HS256 signer using `ECONOMICS_JWT_SECRET`
and issuer `agent-economics`.

### Budget thresholds (monitoring only)

A project cap is set with `PUT /economics/projects/:id/budget` and applies to
the project's spend in the current calendar month (UTC). Spend is counted in
Redis, one key per month, so a new month starts at 0. After each cost event is
recorded, the service compares the month's spend with the cap using these
thresholds (the same for every project):

| Var | Default | Reported action at/above |
|-----|---------|-----------------|
| `BUDGET_THRESHOLD_MONITOR_PCT` | `60` | `ALLOW` (monitor) |
| `BUDGET_THRESHOLD_WARN_PCT` | `80` | `DOWNGRADE` |
| `BUDGET_THRESHOLD_THROTTLE_PCT` | `90` | `THROTTLE` |
| `BUDGET_THRESHOLD_PAUSE_PCT` | `100` | `BLOCK` |

The action is **advisory**. It is broadcast to WebSocket clients as
`budget_update` (`threshold_action`) and written to the audit bus. The event
that crossed the threshold has already been recorded, nothing is blocked,
throttled or downgraded, and `POST /economics/events` does not return the
action. See [`src/budget/budget-controller.ts`](../src/budget/budget-controller.ts).

Upgrading from 1.1.0: spend used to be one lifetime counter per project. From
1.1.1 the current month's counter starts empty at upgrade time, so spend
recorded earlier in the same month is not counted toward the cap. The
`cost_ledger` table and `/economics/live` (which read Postgres) are unaffected.

### Not implemented

These appear in the schema, the request bodies or the exported library code,
but the API service does not do them:

- **Alerts.** No Slack, email or webhook alert is ever sent. `AlertDispatcher`
  (and its channels) is exported from `src/index.ts` for library use, but the
  service never constructs one, so the `ALERT_*` variables have no effect on the
  API. If you use the class yourself: the webhook channel refuses to send when
  `ALERT_WEBHOOK_SECRET` is empty, and the email channel HTML-escapes alert text.
- **Per-project thresholds.** `threshold_*_pct` in the `PUT` body are stored
  and returned, but the thresholds above (env) apply to every project.
- **Budget periods and inheritance.** `period_type` (`daily`, `weekly`,
  `monthly`, `session`), `inheritance_strategy` (`EQUAL`, `WEIGHTED`, `POOL`)
  and `agent_weights` are stored and never read; every cap is monthly.
- **Per-agent or per-session caps.** There is no route to set one.
- **Automatic tier downgrade.** The `DOWNGRADE` decision names a cheaper tier
  (`opus → sonnet → haiku`, `gemini-pro → gemini-flash`), but nothing acts on it.
- **Routing overrides.** `POST /economics/routing/override` records a row in
  the routing history; it does not change later `/economics/route`
  recommendations and emits no audit event.
- **ROI.** `GET /economics/roi/:feature_id` reads `roi_calculations`, which the
  service never writes, so it returns 404 unless you insert rows yourself.
  `daily_cost_summary` has no endpoint.
- **Token-optimizer caches.** No request uses a cache layer, so
  `GET /economics/cache/stats` reports zeros and no `cache_savings` message is
  sent in practice. `QDRANT_URL` and `OLLAMA_URL` are read only by that unused
  cache code.

### Anomaly detection

| Var | Default | Purpose |
|-----|---------|---------|
| `ANOMALY_MULTIPLIER_THRESHOLD` | `10` | Flag events ≥ N× the rolling baseline (live WebSocket check and `GET /economics/anomalies`). |
| `ANOMALY_BASELINE_WINDOW_DAYS` | `7` | Baseline window. |

An agent with no baseline, or a zero average, is never flagged. A flagged event
is reported (WebSocket `anomaly_alert`, audit event); the `auto_pause` action in
the message is a label, and nothing is paused. `GET /economics/anomalies`
averages over every `cost_events` row, including the zero-cost rows that
`/economics/route` previews and routing overrides write (see
[HOW-TO-USE.md](HOW-TO-USE.md#routing)), which lowers an agent's baseline.

### Model pricing

The pricing table is data-driven: built-in defaults (`src/types.ts`), then an
optional JSON file (`ECONOMICS_PRICING_FILE`) that can change prices and **add
your own tiers**, then `PRICING_<TIER>_INPUT/OUTPUT/CACHE` env overrides
(integer **cents per 1M units**). Non-token providers use unit conventions:
`nano-banana-pro` (per image ≈ 1024 units), `veo` (per second),
`elevenlabs` (per character). How to update prices: [PRICING.md](PRICING.md).

### Alert channels (library only)

`ALERT_SLACK_WEBHOOK_URL`, `ALERT_EMAIL_SMTP_HOST` / `_PORT` / `_FROM` /
`_RECIPIENTS`, `ALERT_WEBHOOK_URL` / `_SECRET` are read only by the exported
`AlertDispatcher` class. The API service does not use it and sends no alerts
(see [Not implemented](#not-implemented)).

### Optional integrations (best-effort, non-blocking)

| Var | Default | Purpose |
|-----|---------|---------|
| `EVENT_ROUTER_URL` | `http://localhost:8085` | Fire-and-forget `cost.recorded` emission (`POST <url>/events`). An empty value switches emission off. |
| `EVENT_ROUTER_TOKEN` | *(empty)* | The event router's shared token, sent as `Authorization: Bearer`. bulletproof-event-router 1.1+ refuses requests without it, so with no token nothing is sent (one warning is logged at the first cost event). Keep it in your secret store. |
| `EVENT_ROUTER_EMIT_TIMEOUT_MS` | `500` | Bounds the emit so it never adds latency to the metering write. A refused or failed emit is logged (at most once a minute) and never fails the cost write. |

## Operations

### Migrations

`npm run migrate` runs `migrations/*.sql` in filename order and is idempotent
(each uses `CREATE TABLE IF NOT EXISTS` / `CREATE ... IF NOT EXISTS`). A
migration-tracking table records applied migrations. In Docker, use the
`migrations` build target.

### Calls under one cent

`cost_events.cost_microcents` holds the exact cost (1 cent = 1,000,000 micro-cents). Every total is
in whole cents, rounded down once:

- `cost_ledger.total_cost_cents` and `budget_spent_cents` stay in cents. `cost_rest_microcents`
  (migration 011) is the part of a cent not yet in them. The API returns it with the ledger row.
- In Redis, `econ:budget:project:<id>:<YYYY-MM>:spent_cents` stays in cents, and
  `...:spent_rest_microcents` beside it holds the part of a cent.
- Chargeback, ROI, trends and their forecast, the live cost rate, the agent and project views and
  `daily_cost_summary` (migration 012) sum `cost_microcents`.
- Do not add up rounded rows: each has lost up to one cent. The chargeback export and
  `daily_cost_summary` have the exact cost of each row as well (`cost_microcents`,
  `total_cost_microcents`), and the export has the total in `report_total_cost_cents`.

Upgrade: stop every API instance of the earlier version, run the migrations, then start the new
ones. Do not run both versions at the same time, so no rolling upgrade: an earlier version rounds
each call down before it adds it to the ledger and the Redis counters, and that part is not added
later. With the one API of `compose.yaml`, `docker compose stop economics-api` before
`docker compose up -d` does this. Migration 012 makes `daily_cost_summary` again and fills it: give
your own grants and indexes on it again. If a view of yours is built on it, the migration stops and
changes nothing; drop that view first and make it again afterwards.

Ledger rows, Redis
counters and caps keep their values and their unit. Ledger rows and counters do not get back what
earlier versions rounded away, so for the month of the upgrade the ledger can be lower than
chargeback, which reads the exact cost of each event since migration 009. Budgets of projects with
many small calls now rise faster and can reach their thresholds. To go back
to an earlier version, stop every new instance first; it reads and adds whole cents, and the
migrations can stay. A spend reset there does not clear the part of a cent in Redis: if you upgrade
again in the same month, the project budget can count up to one cent from before that reset.

Still in whole cents per event: the anomaly check (an agent whose calls all cost less than one cent
has a baseline of 0 and is never reported), the agent session counter in Redis, and the `cost_cents` in
audit and event-router messages. The low and high bounds of the trends forecast are an estimate, worked
out in floating point: at or very near a whole cent they can be one cent off.

### Materialized view

`daily_cost_summary` (migrations 006 and 012) aggregates daily cost per project / agent /
model / event-type. Refresh it on your own schedule
(`REFRESH MATERIALIZED VIEW daily_cost_summary;`) — the service does not refresh
it automatically.

### Reliability characteristics

- The authoritative `cost_events` INSERT is transactional and updates
  `cost_ledger` aggregates for every scope in the same transaction.
- `CLAUDE_CORRELATION_ID` is treated as untrusted: non-UUID values are coerced
  to `null` so they can never abort the cost write.
- A presence-heartbeat sentinel model (`claude-code-hook-presence`) is recorded
  as activity only — it never creates a `cost_events` row, keeping the anomaly
  and budget baselines clean.
- Metering targets < 100 ms overhead; a warning logs if exceeded.
- Rate limits: `PUT /projects/:id/budget` 20/min, `POST /routing/override`
  10/min (in-memory, per client IP, a separate counter for each route).
- `POST /economics/events` refuses (400) token counts and `latency_ms` that are
  not integers from 0 to 2,147,483,647 (the `INTEGER` column range), and an
  event whose computed cost exceeds 2,147,483,647 cents, however large
  (`CostOutOfRangeError`, body `{"error": "<reason>"}`), before anything is
  written: no `cost_events` row, no Redis spend. With the built-in prices only
  `veo` (40 cents a unit) can reach that, from 53,687,092 units; an operator
  price set through `ECONOMICS_PRICING_FILE` or `PRICING_<TIER>_*` can too.
- Redis must let the service's account run `EVAL`: the project spend is updated by a script. When
  Redis refuses an update, the event stays stored and the API still answers 201, but the budget
  spend and the live figures are too low from then on. The API logs
  `[metering] Redis update failed (non-fatal; ...)` with the reason for each such event. The ledger
  in Postgres is complete; the missing spend is not added to Redis later.
- Redis spend, the anomaly baseline, the audit emit and the WebSocket
  `cost_event` follow the `cost_events` INSERT: an event Postgres refuses is not
  counted anywhere.
- A JSON body that does not parse gets Express's default `400`, and the parse
  error with its stack trace is written to stderr.

### Security posture

- `helmet` security headers; CORS restricted to the dashboard origin and
  `localhost:3000`.
- Request body limit 1 MB; 64 KB on `POST /economics/events`, whose body is
  parsed only after an admin token is verified (refused requests are never
  parsed).
- Error responses hide internal detail when `NODE_ENV=production`.
- Both container images run as **non-root** (`node` for API/migrations,
  `nginx`/UID 101 for the dashboard).
- Container images for 1.1.8 (Trivy, 2026-12-11, linux/amd64 and linux/arm64):
  **0 critical / 0 high** in the api, migrations and dashboard images, nothing
  accepted. See
  [SECURITY-ACCEPTED-RISK.md](SECURITY-ACCEPTED-RISK.md).
- Source-code scan (Code Hardener, 2026-07-24, 1.0.x tree; not re-run for
  1.1.0): 0 critical / 0 high, no secrets detected. See
  [scan/scan-report.md](scan/scan-report.md).

## Known items for review

- **Default prices age.** Some built-in rates carry the date they were
  checked (sonnet, nano-banana-pro, fable); the others carry no source or date.
  Confirm every rate against your invoices and override via
  [PRICING.md](PRICING.md).
- The `daily_cost_summary` materialized view requires an external refresh
  schedule.
- `express-unvalidated-params` medium findings correspond to route params that
  are consumed via **parameterized SQL** (`$1`/`$2`) — not string interpolation.
  See [scan/scan-report.md](scan/scan-report.md) for the residual-findings
  rationale.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
