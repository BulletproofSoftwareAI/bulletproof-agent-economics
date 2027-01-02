# Install — bulletproof-agent-economics

## Prerequisites

- **Node.js ≥ 22** (`engines.node` in `package.json`).
- **PostgreSQL** — the authoritative cost ledger.
- **Redis** — live counters and pub/sub for the WebSocket stream. An account with restricted
  commands needs `EVAL` as well.
- No native build toolchain is needed: there are no native dependencies.

Optional integration (degrades gracefully if absent): an Event Router
(`EVENT_ROUTER_URL` plus `EVENT_ROUTER_TOKEN`; nothing is sent without the
token).

## Local (from source)

```bash
git clone https://github.com/BulletproofSoftwareAI/bulletproof-agent-economics.git
cd bulletproof-agent-economics
npm install

cp .env.example .env
# Edit .env — set DATABASE_URL, REDIS_URL, and ECONOMICS_JWT_SECRET.

npm run build                                  # tsc -> dist/
node --env-file=.env dist/run-migrations.js    # apply migrations/*.sql in order (idempotent)
node --env-file=.env dist/api/server.js        # API on ECONOMICS_PORT (default 8097)
```

The app reads only its process environment and never opens `.env` by itself;
`--env-file=.env` is what loads the file. `npm run migrate` and `npm start`
run the same code but see only variables already exported in your shell.

On start you should see:

```
[server] Agent Economics API listening on 127.0.0.1:8097
[server] WebSocket at ws://127.0.0.1:8097/economics/stream
[server] Health check: http://127.0.0.1:8097/health
```

The API listens on loopback only unless `ECONOMICS_BIND_HOST` names another
address. It has no TLS of its own: remote clients reach it through a TLS reverse
proxy (`https://`, `wss://`); see
[ADMINISTRATOR.md, Network exposure and TLS](ADMINISTRATOR.md#network-exposure-and-tls).

Verify:

```bash
curl -s http://localhost:8097/health
# {"service":"agent-economics","timestamp":"...",
#  "audit_forwarder":{"enabled":false,"reason":"disabled (set AUDIT_FORWARDER_ENABLED=true to forward audit events)"},
#  "contract":"health/v1","name":"agent-economics","version":"2.0.0","status":"ok",
#  "checks":[{"name":"database","status":"ok","detail":"no connection error seen"},
#            {"name":"audit_forwarder","status":"off","detail":"not configured"}]}
```

> `GET /health` and `GET /economics/health` (the same answer at the older path) are
> the only unauthenticated routes. See [ADMINISTRATOR.md](ADMINISTRATOR.md) for the
> auth model, and [HOW-TO-USE.md, Health](HOW-TO-USE.md#health) for the fields.

### Development mode

```bash
npm run dev            # tsx watch src/api/server.ts (auto-reload)
npx tsc --noEmit       # typecheck
npx vitest run         # tests
```

> **Test runner note:** in CI this project runs vitest single-fork to avoid a
> tinypool worker crash:
> `npx vitest run --pool=forks --maxWorkers=1 --dangerouslyIgnoreUnhandledErrors`.
> The live-Postgres tests (migrations 008 and 010, and `limits-live`) are skipped unless
> `TEST_DATABASE_URL` points at a disposable database that already has every
> migration applied (`DATABASE_URL=<that database> npm run migrate` first); on
> an empty database the 008 test fails. The sub-cent spend test also needs
> `TEST_REDIS_URL`, a disposable Redis or Valkey. The spend script test needs only that: run it
> after any change to a Redis script in `src/budget/budget-state.ts`. The Event Router
> integration test is skipped unless `EVENT_ROUTER_URL` is set.

## Docker

### Docker Compose

[`compose.yaml`](../compose.yaml) runs the published images with their own Postgres and Redis; the README has
the [commands](../README.md#with-docker-compose-brings-its-own-postgres-and-redis).

The `compose.yaml` inside a release tag names the image of the release before it, because an image
digest exists only after the release. Every release after 1.2.1 therefore attaches
`bulletproof-agent-economics-docker-compose.yml`: the same file, set to exactly that release's
images (API, migrations and dashboard). To install one release, check out its tag and put that file in place of `compose.yaml`.
Set `v` to the release, newer than 1.2.1. On macOS, write `shasum -a 256` for `sha256sum`:

```bash
v=X.Y.Z
base=https://github.com/BulletproofSoftwareAI/bulletproof-agent-economics/releases/download/v$v
curl -fsSLO "$base/bulletproof-agent-economics-docker-compose.yml"
curl -fsSLO "$base/bulletproof-agent-economics-api.SHA256SUMS"
sha256sum -c --ignore-missing bulletproof-agent-economics-api.SHA256SUMS &&
  mv bulletproof-agent-economics-docker-compose.yml compose.yaml &&
  docker compose up -d --wait
```

The release publishes the dashboard and migrations images first, then checks `compose.yaml` before it
pushes the API image. If that check fails, those two images may already be published, without an API
image or a compose file for that version.

### Build the images

The root [`Dockerfile`](../Dockerfile) is multi-stage and produces two runtime
targets, both running as the non-root `node` user. Dependencies are installed
and compiled in build stages; the runtime images carry `node`, `node_modules`
and `dist` only (no npm, npx, corepack or yarn), with OS packages upgraded at
build time:

- `migrations` — runs the SQL migrations (`node dist/run-migrations.js`).
- `api` — runs the API server on port `8097` (`node dist/api/server.js`). The
  image sets `NODE_ENV=production`, so `ECONOMICS_JWT_SECRET` and
  `DATABASE_URL` must be set or the API refuses to start.

```bash
# Build and run migrations once, then start the API.
docker build --target migrations -t agent-economics-migrate .
docker run --rm --env-file .env agent-economics-migrate

docker build --target api -t agent-economics-api .
docker run --rm --env-file .env -p 127.0.0.1:8097:8097 agent-economics-api
```

The image sets `ECONOMICS_BIND_HOST=0.0.0.0`, so the API listens on every
container interface and the `-p` mapping decides who can reach it. Publish it on
the host's loopback, as above; a plain `-p 8097:8097` would serve clear-text
bearer tokens on every host interface.

### Dashboard image

[`src/dashboard/Dockerfile`](../src/dashboard/Dockerfile) builds the Vite/React
UI and serves it with **nginx-unprivileged** (non-root, UID 101), listening on
**port 8080**. nginx reverse-proxies `/economics` to `http://economics-api:8097`
and auto-injects a `Bearer` token from `ECONOMICS_DASHBOARD_TOKEN`. The upstream
name is fixed and is resolved through Docker's embedded DNS (`127.0.0.11`),
which exists only on a user-defined network, so the API container must be named
`economics-api` and share a user-defined network with the dashboard:

```bash
docker network create economics
docker run -d --name economics-api --network economics --env-file .env agent-economics-api

cd src/dashboard
docker build -t agent-economics-dashboard .
docker run --rm --network economics -e ECONOMICS_DASHBOARD_TOKEN=<jwt> -p 127.0.0.1:8080:8080 agent-economics-dashboard
# open http://localhost:8080
```

Publish the dashboard on loopback (`127.0.0.1:8080:8080`), as above. nginx adds
the token to every request it proxies, so whoever can reach the port needs no
credential of their own. Three limits are built into the image:

- The `/economics` proxy passes only `GET`/`HEAD` (which includes the WebSocket
  upgrade). Any other method gets 403, so the injected token never authorises a
  write, even if it is an admin token.
- A request that carries an `Origin` header must come from the dashboard's own
  host; anything else gets 403. This stops another web page from opening
  `/economics/stream` through the proxy.
- nginx answers only to the host names in `ECONOMICS_DASHBOARD_SERVER_NAME`
  (default `localhost 127.0.0.1 [::1]`) and drops requests for any other `Host`.
  To serve the dashboard under another name, pass for example
  `-e ECONOMICS_DASHBOARD_SERVER_NAME="dash.internal"`.

Browsers that connect to the API's WebSocket directly (not through this proxy)
must send an `Origin` on the API's CORS allowlist
(`http://localhost:$DASHBOARD_PORT`, `http://localhost:3000`); other origins get
403. Clients that send no `Origin` header, such as scripts, are unaffected.

The token must outlive the container. `generateToken` mints 1-hour tokens and
`ECONOMICS_JWT_MAX_AGE` defaults to `1h`, so the dashboard gets 401 after an
hour unless you mint a long-lived token and set `ECONOMICS_JWT_MAX_AGE=disabled`
on the API (the token's own `exp` then applies). Anyone who can reach port 8080
acts with this token, so give the dashboard a **viewer** token.

> The dashboard container listens on **8080** (nginx-unprivileged default), not
> 80. Map your host port accordingly. The nginx config uses Docker's embedded
> DNS resolver so it survives an `economics-api` container recreation without a
> restart.

## Base images

| Image | Base | Runtime user |
|-------|------|--------------|
| API / migrations | `node:26-alpine` | `node` (non-root) |
| Dashboard | `nginxinc/nginx-unprivileged:alpine` | `nginx` / UID 101 |

## Database schema

Migrations live in [`migrations/`](../migrations) and are applied in filename
order by `npm run migrate`:

| File | Creates |
|------|---------|
| `001_cost_events.sql` | `cost_events` — raw metered actions |
| `002_cost_ledger.sql` | `cost_ledger` — running totals per scope |
| `003_budget_configs.sql` | `budget_configs` — project caps and agent limits |
| `004_chargeback_reports.sql` | `chargeback_reports` |
| `005_roi_calculations.sql` | `roi_calculations` (no longer used) |
| `006_daily_summary_view.sql` | `daily_cost_summary` materialized view (dropped by 014) |
| `007_router_tiers.sql` | router-tier support |
| `008_correlation_id.sql` | `cost_events.correlation_id` |
| `009_cost_microcents.sql` | `cost_events.cost_microcents` — exact sub-cent cost |
| `010_open_routed_tier.sql` | `routed_tier` accepts any tier in the pricing table (format check) |
| `011_ledger_microcents_rest.sql` | `cost_ledger.cost_rest_microcents` — the part of a cent not yet in the totals |
| `012_daily_summary_exact_cost.sql` | `daily_cost_summary` from the exact cost (dropped by 014) |
| `013_roi_ratio_range.sql` | wider `roi_calculations.roi_ratio` |
| `014_agent_limits_and_alerts.sql` | `agent_cost_reservations`, `budget_alerts`, `budget_configs.enabled`; drops `daily_cost_summary` |

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
