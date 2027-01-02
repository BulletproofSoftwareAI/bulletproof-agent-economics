# bulletproof-agent-economics

**Cost metering, budget monitoring, model routing, and chargeback for multi-agent systems.**

![bulletproof-agent-economics — overview](docs/media/infographic.png)

*A project budget is reported, not enforced. The limit of an agent refuses a call only when the caller asks first (see below). There are no Slack or email messages and no ROI figures.*

`bulletproof-agent-economics` tracks what your agents cost, reports spend against
monthly project budgets, refuses calls over an agent's monthly limit when asked before
the call, recommends the most cost-effective model tier for a task,
and produces chargeback reports.
It's a TypeScript service backed by Postgres + Redis, with a dashboard.

## What it does

- **Metering** — records per-request cost events (tokens × model pricing) into a
  cost ledger.
- **Budget monitoring** — a monthly spend cap per project. After each cost event
  the service compares the month's spend with the cap. It is advisory: no call is
  blocked or throttled.
- **Limits per agent** — a monthly limit for one agent. The caller asks before a call
  (`POST /economics/agents/:id/reservations`) and is refused when the limit does not
  cover it, or when the limit cannot be checked. It covers only calls that are asked for.
- **Alerts** — one event per threshold and month, for a project budget and for an
  agent's limit: on the WebSocket, in the audit events and as `budget.threshold` at the
  Event Router.
- **Model routing** — recommends a model tier for a task by capability + cost
  (`POST /economics/route`, advisory).
- **Chargeback** — chargeback reports (JSON or CSV) per project, agent,
  department or organization.
- **Anomaly detection** — flags a cost event that is a multiple of the agent's
  rolling baseline (WebSocket `anomaly_alert` and `GET /economics/anomalies`).
- **Dashboard** — a Vite/React UI over the metrics.

What the limits and alerts do not cover:
[docs/ADMINISTRATOR.md](docs/ADMINISTRATOR.md#limits-per-agent).

## Run it

### With Docker Compose (brings its own Postgres and Redis)

```bash
git clone https://github.com/BulletproofSoftwareAI/bulletproof-agent-economics.git
cd bulletproof-agent-economics
cp .env.example .env
sed -i.bak -e "s/^ECONOMICS_DB_PASSWORD=.*/ECONOMICS_DB_PASSWORD=$(openssl rand -hex 24)/" \
           -e "s/^ECONOMICS_JWT_SECRET=.*/ECONOMICS_JWT_SECRET=$(openssl rand -hex 32)/" .env && rm .env.bak
docker compose up -d --wait
curl -s http://127.0.0.1:8097/economics/health
# {"status":"ok","service":"agent-economics","version":"...",...}
```

[`compose.yaml`](compose.yaml) starts Postgres (pgvector/pg16) and Redis (Valkey), both pinned
by digest and reachable only inside the stack, runs the SQL migrations once, then starts the API
on `127.0.0.1:8097`. Set `ECONOMICS_PORT` in `.env` to publish it on another host port.
`docker compose down` stops it; `docker compose down -v` also deletes the data volumes.

Dashboard (optional): mint a viewer token, put it in `.env`, start the `dashboard` profile, then
open <http://localhost:8098> (`DASHBOARD_PORT` moves it):

```bash
token=$(docker compose exec -T economics-api node --input-type=module -e \
  "const m = await import('/app/dist/api/middleware/auth.js'); console.log(m.generateToken('dashboard', 'viewer'))")
sed -i.bak "s/^ECONOMICS_DASHBOARD_TOKEN=.*/ECONOMICS_DASHBOARD_TOKEN=$token/" .env && rm .env.bak
docker compose --profile dashboard up -d --wait
```

The token lasts one hour (see [docs/INSTALL.md](docs/INSTALL.md#dashboard-image) for a longer-lived one).

Ports follow the suite's shared table:
[bulletproof-marketplace/PORTS.md](https://github.com/BulletproofSoftwareAI/bulletproof-marketplace/blob/main/PORTS.md)
(agent-economics owns 8097 for the API and 8098 for the dashboard).

### From source (bring your own Postgres and Redis)

```bash
npm install
cp .env.example .env          # then edit: DATABASE_URL, REDIS_URL, ECONOMICS_JWT_SECRET
npm run build                 # compile TypeScript
node --env-file=.env dist/run-migrations.js   # apply SQL migrations
node --env-file=.env dist/api/server.js       # API on ECONOMICS_PORT (default 8097)
```

The app reads only its process environment; it never opens `.env` itself.
`node --env-file=.env` (built into Node 22) loads the file into the environment.
`npm run migrate` and `npm start` do the same work but need the variables
already exported in your shell. With Docker, pass `--env-file .env` to
`docker run` (see [docs/INSTALL.md](docs/INSTALL.md)).

Postgres and Redis are required on this path — see `.env.example` for the
connection strings and `migrations/` for the schema.

## Configuration

Everything is env-driven — see [`.env.example`](.env.example):

| Var | Purpose |
|-----|---------|
| `DATABASE_URL` | Postgres connection |
| `REDIS_URL` | Redis connection |
| `ECONOMICS_PORT` | API port (default 8097) |
| `ECONOMICS_BIND_HOST` | Listen address, default `127.0.0.1` (loopback only; the Docker image and `compose.yaml` set `0.0.0.0` inside the container). The API has no TLS: remote clients go through a TLS reverse proxy ([docs/ADMINISTRATOR.md](docs/ADMINISTRATOR.md#network-exposure-and-tls)) |
| `DASHBOARD_PORT` | Dashboard dev-server port, used only to build the allowed browser origin for CORS and the WebSocket upgrade (the Docker dashboard image listens on 8080) |
| `ECONOMICS_JWT_SECRET` | JWT signing secret. Without it the API fails closed (and refuses to start with `NODE_ENV=production`) |
| `ECONOMICS_AUTH_DEV_BYPASS` | Development only: run without a secret (ignored in production) |
| `ECONOMICS_PRICING_FILE` | Optional JSON pricing table — change prices, add your own model tiers ([docs/PRICING.md](docs/PRICING.md)) |
| `AUDIT_FORWARDER_ENABLED` | Optional, default `false`: forward audit events to an audit-ingest receiver ([docs/audit-forwarder.md](docs/audit-forwarder.md)) |
| `EVENT_ROUTER_URL` / `EVENT_ROUTER_TOKEN` | Optional: send a `cost.recorded` event to an event router after each cost event. Sent only when `EVENT_ROUTER_TOKEN` is set (bulletproof-event-router 1.1+ refuses requests without it). Set `EVENT_ROUTER_URL` to an empty value to switch emission off |
| `RATE_LIMIT_PER_MINUTE` / `RATE_LIMIT_INGEST_PER_MINUTE` | Per-IP and per-token-subject request limits ([docs/ADMINISTRATOR.md](docs/ADMINISTRATOR.md)) |

Releases are versioned (semver, `package.json` is the single version source)
and listed in [CHANGELOG.md](CHANGELOG.md). To update: stop every running API instance, pull the new
release, run `npm ci && npm run build && npm run migrate`, then start. With Docker Compose, run
`docker compose stop economics-api`, pull the new release and run `docker compose up -d --wait`:
`compose.yaml` runs the `migrations` job before the API. Back up first: the full commands, and the way
back, are in [docs/ADMINISTRATOR.md](docs/ADMINISTRATOR.md#upgrade-and-back-to-121). Migrations are idempotent and tracked. `compose.yaml` pins images by digest, which exists only
after a release is published. At a release's own tag it therefore names older images (1.2.0 at tag
`v1.2.1`) or builds from the source (`v1.1.7`); `main` names the new ones once they are pinned
there. Every release after 1.2.1 attaches a compose file that starts exactly its own images
([docs/INSTALL.md](docs/INSTALL.md#docker-compose)). The `image:` lines show which version you get.

Pairs with [bulletproof-event-router](https://github.com/BulletproofSoftwareAI/bulletproof-event-router)
and [bulletproof-metrics-engine](https://github.com/BulletproofSoftwareAI/bulletproof-metrics-engine),
but runs standalone.

## Development

```bash
npm install
npx tsc --noEmit     # typecheck
npx vitest run       # tests
```

## Documentation

- [docs/OVERVIEW.md](docs/OVERVIEW.md) — what it is and how it fits together.
- [docs/INSTALL.md](docs/INSTALL.md) — local + Docker setup.
- [docs/HOW-TO-USE.md](docs/HOW-TO-USE.md) — the REST/WebSocket API and dashboard.
- [docs/ADMINISTRATOR.md](docs/ADMINISTRATOR.md) — configuration, auth, budgets, ops.
- [docs/PRICING.md](docs/PRICING.md) — the pricing table and how to update it.
- [docs/audit-forwarder.md](docs/audit-forwarder.md) — optional governance audit forwarder.
- [docs/SBOM.md](docs/SBOM.md) — software bill of materials.
- [docs/SECURITY-ACCEPTED-RISK.md](docs/SECURITY-ACCEPTED-RISK.md) — container image scan for 2.0.0
  (Trivy, 2027-01-01, linux/amd64 and linux/arm64): api, migrations and dashboard images,
  0 critical / 0 high, nothing accepted.
- [docs/scan/scan-report.md](docs/scan/scan-report.md) — source-code scan report (Code Hardener,
  2026-07-24, 1.0.x tree; not re-run for 1.1.0).

## Media

Overview media lives in [`media/`](media/): a slide deck,
an explainer video, and a briefing document. The overview infographic is in
[`docs/media/`](docs/media/). The infographic, deck and briefing describe 1.2.0;
the video still describes 1.1.6.

## License

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
