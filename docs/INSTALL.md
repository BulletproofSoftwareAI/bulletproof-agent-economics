# Install — bulletproof-agent-economics

## Prerequisites

- **Node.js ≥ 22** (`engines.node` in `package.json`).
- **PostgreSQL** — the authoritative cost ledger.
- **Redis** — live counters and pub/sub for the WebSocket stream.
- No native build toolchain is needed: there are no native dependencies.

Optional integration (degrades gracefully if absent): an Event Router
(`EVENT_ROUTER_URL` plus `EVENT_ROUTER_TOKEN`; nothing is sent without the
token). `QDRANT_URL` and `OLLAMA_URL` are read only by unused cache code and
need not be set.

## Local (from source)

```bash
git clone https://github.com/bulletproofsoftware-ai/bulletproof-agent-economics.git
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
[server] Agent Economics API listening on port 8097
[server] WebSocket at ws://localhost:8097/economics/stream
[server] Health check: http://localhost:8097/economics/health
```

Verify:

```bash
curl -s http://localhost:8097/economics/health
# {"status":"ok","service":"agent-economics","version":"1.1.4","timestamp":"...",
#  "audit_forwarder":{"enabled":false,"reason":"disabled (set AUDIT_FORWARDER_ENABLED=true to forward audit events)"}}
```

> `/economics/health` is the only unauthenticated route. See
> [ADMINISTRATOR.md](ADMINISTRATOR.md) for the auth model.

### Development mode

```bash
npm run dev            # tsx watch src/api/server.ts (auto-reload)
npx tsc --noEmit       # typecheck
npx vitest run         # tests
```

> **Test runner note:** in CI this project runs vitest single-fork to avoid a
> tinypool worker crash:
> `npx vitest run --pool=forks --poolOptions.forks.singleFork=true --dangerouslyIgnoreUnhandledErrors`.
> The live-Postgres migration tests (008, 010) are skipped unless
> `TEST_DATABASE_URL` points at a disposable database that already has every
> migration applied (`DATABASE_URL=<that database> npm run migrate` first); on
> an empty database the 008 test fails. The Event Router integration test is
> skipped unless `EVENT_ROUTER_URL` is set.

## Docker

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
docker run --rm --env-file .env -p 8097:8097 agent-economics-api
```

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
docker run --rm --network economics -e ECONOMICS_DASHBOARD_TOKEN=<jwt> -p 8080:8080 agent-economics-dashboard
# open http://localhost:8080
```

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
| API / migrations | `node:22-alpine` | `node` (non-root) |
| Dashboard | `nginxinc/nginx-unprivileged:alpine` | `nginx` / UID 101 |

## Database schema

Migrations live in [`migrations/`](../migrations) and are applied in filename
order by `npm run migrate`:

| File | Creates |
|------|---------|
| `001_cost_events.sql` | `cost_events` — raw metered actions |
| `002_cost_ledger.sql` | `cost_ledger` — running totals per scope |
| `003_budget_configs.sql` | `budget_configs` — budget caps + thresholds |
| `004_chargeback_reports.sql` | `chargeback_reports` |
| `005_roi_calculations.sql` | `roi_calculations` |
| `006_daily_summary_view.sql` | `daily_cost_summary` materialized view |
| `007_router_tiers.sql` | router-tier support |
| `008_correlation_id.sql` | `cost_events.correlation_id` |
| `009_cost_microcents.sql` | `cost_events.cost_microcents` — exact sub-cent cost |
| `010_open_routed_tier.sql` | `routed_tier` accepts any tier in the pricing table (format check) |

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
