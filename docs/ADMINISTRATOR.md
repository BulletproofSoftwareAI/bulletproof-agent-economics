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
headers. Three admin routes have their own in-memory per-IP limiters
(`PUT /projects/:id/budget`, `PUT /agents/:id/budget` and
`DELETE /agents/:id/budget`, 20/min each, each with its own counter); over those the answer is `429`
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
  `PUT /projects/:id/budget`, `PUT` and `DELETE /agents/:id/budget`,
  `POST /agents/:id/reservations`, `DELETE /agents/:id/reservations/:reservation_id`,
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
- `GET /projects/:id/budget` returns an explicit column list: alerting
  credentials an earlier version may have stored (`webhook_secret`,
  `slack_webhook_url`) are never sent to callers.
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
thresholds (the same for every project and every agent limit):

| Var | Default | `threshold_action` of the alert |
|-----|---------|-----------------|
| `BUDGET_THRESHOLD_MONITOR_PCT` | `60` | `MONITOR` |
| `BUDGET_THRESHOLD_WARN_PCT` | `80` | `WARN` |
| `BUDGET_THRESHOLD_THROTTLE_PCT` | `90` | `THROTTLE` |
| `BUDGET_THRESHOLD_PAUSE_PCT` | `100` | `BLOCK` |

For a project these are **advice**. The event that crossed the threshold has
already been recorded, and no call is blocked or throttled. To refuse calls, set a
[limit per agent](#limits-per-agent). See
[`src/budget/budget-controller.ts`](../src/budget/budget-controller.ts).

Upgrading from 1.1.0: spend used to be one lifetime counter per project. From
1.1.1 the current month's counter starts empty at upgrade time, so spend
recorded earlier in the same month is not counted toward the cap. The
`cost_ledger` table and `/economics/live` (which read Postgres) are unaffected.

### Limits per agent

`PUT /economics/agents/:id/budget` sets a monthly limit for one agent. Before a call, the
caller asks `POST /economics/agents/:id/reservations`; how to do it is in
[HOW-TO-USE.md](HOW-TO-USE.md#keep-an-agent-within-its-limit). The estimated cost is reserved, and
the request is refused when recorded cost, open reservations and this estimate together pass the
limit. Requests for the same agent at the same time wait for each other, so they cannot share the
last part of a limit. Limit, spend and reservations are read from Postgres; when that fails, the
answer is 503 with `allowed: false`.

Setting a limit counts what the agent has already spent this month. The month is the calendar month
of the database's time zone. The figures are computed from your price table, for comparison: they are
not a bill.

A limit does not cover:

- **Calls nobody asks for.** The service is not between the agent and the model. A caller that does
  not ask, or goes on after a refusal, is not stopped. Its cost events still count.
- **Cost above the estimate.** Cache reads are not in the estimate, and a call that uses more than it
  asked for is recorded in full, so the spend can pass the limit by that much.
- **Calls longer than 60 minutes.** The reservation then no longer counts, until the cost event comes.
- **Cost events without the `reservation_id`.** The cost counts, and so does the reservation until it
  expires, so the agent is refused too early.
- **Other agent names.** The limit belongs to the id in the request. An agent without a limit is
  allowed.

Reservation requests count against the per-IP limit (`RATE_LIMIT_PER_MINUTE`, default 120). Over it
the answer is 429, which a caller must treat as a refusal. Raise it if many agents share one address.

### Alerts

When a project budget or an agent's limit reaches a threshold for the first time in a month, one
alert goes out:

- to WebSocket clients, as a `budget_update` with `threshold_pct` and `threshold_action` set;
- to the audit events;
- to the Event Router, as category `budget`, type `threshold`, if `EVENT_ROUTER_TOKEN` is set. Its
  payload has `scope_type`, `scope_id`, `period`, `threshold_pct`, `threshold_action`, `spent_cents`,
  `cap_cents` and `pct_used`.

It is sent once, also with several requests at a time or after a restart. A new month starts again, and
so does a cap that was not used before in that month. Going back to an earlier cap does not: after a
change from 10 to 40 and back to 10, the thresholds already reported at 10 are not reported again that
month. If one event passes several thresholds, each has its alert.

- The Event Router gets one attempt. A failure is logged as an error and the alert is not sent again.
  `GET .../budget` lists the last 20 alerts of a project or agent, sent or not.
- Alerts follow a recorded cost event. If the database fails at that moment, the error is logged and
  the alert comes with the next cost event.
- The alert at 100% may never come for an agent, because calls are refused before the spend gets there.
  Each refusal is an audit event (`economics.budget_enforcement`, `action_taken: "refused"`).
- The service sends no Slack or email messages itself.

### Anomaly detection

| Var | Default | Purpose |
|-----|---------|---------|
| `ANOMALY_MULTIPLIER_THRESHOLD` | `10` | Flag events ≥ N× the rolling baseline (live WebSocket check and `GET /economics/anomalies`). |
| `ANOMALY_BASELINE_WINDOW_DAYS` | `7` | Baseline window. |

An agent with no baseline, or a zero average, is never flagged. A flagged event
is reported (WebSocket `anomaly_alert`, audit event); the `auto_pause` action in
the message is a label, and nothing is paused. `GET /economics/anomalies`
averages over every `cost_events` row, including the zero-cost rows that
`/economics/route` previews write (see
[HOW-TO-USE.md](HOW-TO-USE.md#routing)), which lowers an agent's baseline.

### Model pricing

The pricing table is data-driven: built-in defaults (`src/types.ts`), then an
optional JSON file (`ECONOMICS_PRICING_FILE`) that can change prices and **add
your own tiers**, then `PRICING_<TIER>_INPUT/OUTPUT/CACHE` env overrides
(integer **cents per 1M units**). Non-token providers use unit conventions:
`nano-banana-pro` (per image ≈ 1024 units), `veo` (per second),
`elevenlabs` (per character). How to update prices: [PRICING.md](PRICING.md).

### Optional integrations (best-effort, non-blocking)

| Var | Default | Purpose |
|-----|---------|---------|
| `EVENT_ROUTER_URL` | `http://localhost:8085` | Fire-and-forget emission of `cost.recorded` and `budget.threshold` (`POST <url>/events`). An empty value switches emission off. |
| `EVENT_ROUTER_TOKEN` | *(empty)* | The event router's shared token, sent as `Authorization: Bearer`. bulletproof-event-router 1.1+ refuses requests without it, so with no token nothing is sent (one warning is logged at the first cost event). Keep it in your secret store. |
| `EVENT_ROUTER_EMIT_TIMEOUT_MS` | `500` | Bounds the emit so it never adds latency to the metering write. A refused or failed emit is logged (at most once a minute) and never fails the cost write. |

## Operations

### Migrations

`npm run migrate` runs `migrations/*.sql` in filename order and is idempotent
(each uses `CREATE TABLE IF NOT EXISTS` / `CREATE ... IF NOT EXISTS`). A
migration-tracking table records applied migrations. In Docker, use the
`migrations` build target.

### Upgrade, and back to 1.2.1

Check first. Migration 014 drops the view `daily_cost_summary`, and stops if another object in the
database depends on it: a view built on it, or for example a function declared
`RETURNS SETOF daily_cost_summary`. This lists them (no row: nothing stops it):

```sql
SELECT DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid) AS depends_on_it
FROM pg_depend d
WHERE d.deptype = 'n'
  AND (d.refobjid = to_regclass('daily_cost_summary')
    OR d.refobjid IN (SELECT unnest(ARRAY[oid, typarray]) FROM pg_type
                      WHERE typrelid = to_regclass('daily_cost_summary')))
  AND d.objid NOT IN (SELECT oid FROM pg_rewrite WHERE ev_class = to_regclass('daily_cost_summary'));
```

A view is listed as `rule _RETURN on view <name>`. For each object, save its definition
(`SELECT pg_get_viewdef('<view>'::regclass, true);` or
`SELECT pg_get_functiondef('<function>(<argument types>)'::regprocedure);`), drop it, and make it again on
`cost_events` after the upgrade. If you miss one, nothing is lost: 014 stops with `cannot drop
materialized view daily_cost_summary because other objects depend on it`, undoes its own changes, and
passes once that object is dropped. Not listed are functions that only name the view in a body written as
text, and reports outside the database: they do not stop 014, and fail after the upgrade.

With Docker Compose, in the folder of `compose.yaml`:

```bash
docker compose exec postgres psql -U economics -d agent_economics    # run the check above, then \q
cp compose.yaml compose.before-upgrade.yaml                          # for the way back
docker compose stop economics-api
docker compose exec -T postgres pg_dump -U economics -Fc agent_economics > before-upgrade.dump
git pull                                                             # the new release
docker compose pull
docker compose run --rm migrations                                   # ends with "All migrations applied successfully."
docker compose up -d --wait
```

From source, with `DATABASE_URL` also set in the shell:

```bash
psql "$DATABASE_URL"                                                 # run the check above, then \q
# stop every API instance, then:
pg_dump -Fc -d "$DATABASE_URL" > before-upgrade.dump
git pull
npm ci && npm run build
node --env-file=.env dist/run-migrations.js                          # ends with "All migrations applied successfully."
node --env-file=.env dist/api/server.js
```

Before `docker compose pull`, look at the `image:` lines of `compose.yaml`: they must name the new version.
If you run the dashboard, write `docker compose --profile dashboard` for `docker compose` in the `pull` and
`up` commands, also on the way back. Without it the dashboard stays at its old version.
On a tag checkout, run `git switch main` before `git pull`.
Look at the dump before you go on: it must not be empty. Redis is not in it, and the migrations do not
touch Redis. If a migration stops, its own changes are undone and the earlier ones stay. Correct the
cause and run the migrations again, or go back.

**Back to 1.2.1.** Stop every API instance, then start 1.2.1 on the same database:

```bash
# Docker Compose
docker compose stop economics-api
docker compose -f compose.before-upgrade.yaml up -d --wait
# From source
git checkout v1.2.1 && npm ci && npm run build && node --env-file=.env dist/api/server.js
```

`compose.before-upgrade.yaml` starts the version it names; copied at tag v1.2.1, that is 1.2.0. Until you
upgrade again, use `-f compose.before-upgrade.yaml` in every command: `compose.yaml` names the new version.

- **Limits per agent stop applying.** 1.2.1 has no reservation route and answers 404. A caller that goes
  on after a 404 is no longer held to any limit; one that treats it as a refusal stays stopped. The limits
  stay stored and apply again after the next upgrade.
- Alerts of budget thresholds are no longer sent or stored.
- The tables and the column of migration 014 stay and do no harm. `daily_cost_summary` stays away;
  1.2.1 does not read it. If you need it, run the SQL of `migrations/012_daily_summary_exact_cost.sql`, and
  drop the view again before you upgrade.
- The backup is for a damaged database only. Restoring it loses every cost event since:
  `docker compose exec -T postgres pg_restore -U economics -d agent_economics --clean --if-exists -1 < before-upgrade.dump`.
  Restore between the two commands above, while the API is stopped. First drop the views you made on
  these tables after the backup. If one is left, the restore stops with `cannot drop table
  public.cost_events because other objects depend on it` and changes nothing. Redis is not set back, so
  this month's project spend still includes the lost events. `budget_alerts` and
  `agent_cost_reservations` stay, so an alert already sent this month for the same cap is not sent again.

### Tables that grow

Nothing deletes old rows of `agent_cost_reservations` and `budget_alerts`:

- `agent_cost_reservations`: one row for each allowed reservation of an agent with a limit, about 120
  bytes with its indexes (12 MB for 100,000 calls). Refusals, agents without a limit and cost events
  add none.
- `budget_alerts`: at most four rows for each project or agent, month and cap, about 210 bytes each.

To clean up, run this by hand, for example once a year. It deletes only reservations of earlier months
that are settled or expired, and alerts older than the previous month:

```sql
BEGIN;
DELETE FROM agent_cost_reservations
WHERE created_at < date_trunc('month', NOW())
  AND (settled_at IS NOT NULL OR expires_at < NOW());
DELETE FROM budget_alerts
WHERE period < to_char(NOW() - INTERVAL '1 month', 'YYYY-MM');
COMMIT;
```

The previous month of alerts is kept because a project's month is in UTC and an agent's in the time zone
of the database: an alert that is deleted in its own month would be sent again. Deleted alerts are missing
from the list in `GET .../budget`. Spend and limits do not change: they come from `cost_ledger`. If the
cost event of a deleted, expired reservation still comes, it is recorded and a warning is logged.

### Calls under one cent

`cost_events.cost_microcents` holds the exact cost (1 cent = 1,000,000 micro-cents). Every total is
in whole cents, rounded down once:

- `cost_ledger.total_cost_cents` and `budget_spent_cents` stay in cents. `cost_rest_microcents`
  (migration 011) is the part of a cent not yet in them. The API returns it with the ledger row.
- In Redis, `econ:budget:project:<id>:<YYYY-MM>:spent_cents` stays in cents, and
  `...:spent_rest_microcents` beside it holds the part of a cent.
- Chargeback, trends and their forecast, the live cost rate and the agent and project views sum
  `cost_microcents`. An agent's limit is checked against the exact cost.
- Do not add up rounded rows: each has lost up to one cent. The chargeback export has the exact cost
  of each row as well (`cost_microcents`), and the total in `report_total_cost_cents`.

Upgrade from 1.1.x: stop every API instance of the earlier version, run the migrations, then start the new
ones. Do not run both versions at the same time, so no rolling upgrade: an earlier version rounds
each call down before it adds it to the ledger and the Redis counters, and that part is not added
later. With the one API of `compose.yaml`, `docker compose stop economics-api` before
`docker compose up -d` does this. All commands, with the backup and the check for views that stop
migrations 012 and 014: [Upgrade, and back to 1.2.1](#upgrade-and-back-to-121).

Ledger rows, Redis
counters and caps keep their values and their unit. Ledger rows and counters do not get back what
earlier versions rounded away, so for the month of the upgrade the ledger can be lower than
chargeback, which reads the exact cost of each event since migration 009. Budgets of projects with
many small calls now rise faster and can reach their thresholds. To go back
to an earlier version, stop every new instance first; it reads and adds whole cents, and the
migrations can stay. A spend reset there does not clear the part of a cent in Redis: if you upgrade
again in the same month, the project budget can count up to one cent from before that reset.

Still in whole cents per event: the anomaly check (an agent whose calls all cost less than one cent
has a baseline of 0 and is never reported), and the `cost_cents` in
audit and event-router messages. The low and high bounds of the trends forecast are an estimate, worked
out in floating point: at or very near a whole cent they can be one cent off.

### Reliability characteristics

- The authoritative `cost_events` INSERT is transactional and updates
  `cost_ledger` aggregates for every scope in the same transaction.
- `CLAUDE_CORRELATION_ID` is treated as untrusted: non-UUID values are coerced
  to `null` so they can never abort the cost write.
- A presence-heartbeat sentinel model (`claude-code-hook-presence`) is recorded
  as activity only — it never creates a `cost_events` row, keeping the anomaly
  and budget baselines clean.
- Metering targets < 100 ms overhead; a warning logs if exceeded.
- Rate limits: `PUT /projects/:id/budget`, `PUT /agents/:id/budget` and
  `DELETE /agents/:id/budget` 20/min each (in-memory, per client IP, a separate
  counter for each route).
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
- Container images for 2.0.0 (Trivy, 2027-01-01, linux/amd64 and linux/arm64):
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
- `express-unvalidated-params` medium findings correspond to route params that
  are consumed via **parameterized SQL** (`$1`/`$2`) — not string interpolation.
  See [scan/scan-report.md](scan/scan-report.md) for the residual-findings
  rationale.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
