This document describes bulletproof-agent-economics 1.1.6 in Bulletproof suite v1.0.0, released 2026-11-28, public at github.com/BulletproofSoftwareAI/bulletproof-agent-economics, open for anyone to install.

---

# Executive Summary

**bulletproof-agent-economics** is a specialized TypeScript service designed to deliver cost metering, advisory budget monitoring, model routing recommendations, anomaly detection, and chargeback reporting for multi-agent artificial intelligence systems. Operating within the Bulletproof suite (version `v1.0.0`, released 2026-11-28), the repository is fully open-source, public under the Apache-2.0 license, and available for public installation.

The system acts as a central financial control plane for AI workload management. It processes raw token counts and model execution metrics, converts them into strict integer-cent financial entries in an authoritative PostgreSQL cost ledger, maintains high-performance real-time telemetry in Redis, and streams live metrics to a custom React/Vite operational dashboard. 

Version `1.1.6` (released 2026-11-14) stabilizes security, dependency, and routing components. Crucially, it remediates a privacy issue by truncating logged task descriptions to 100 characters in database logs and WebSocket broadcasts, upgrades the dashboard to React 19 and Vite 8, and introduces a full reverse-proxy integration test suite for the dashboard container.

---

# Detailed Analysis of Key Themes

## 1. System Overview & Core Purpose

`bulletproof-agent-economics` tracks the financial consumption of multi-agent AI ecosystems. It captures per-request actions across multiple modalities (LLM completions, tool executions, external API calls, and cache hits), applies data-driven pricing rules, and maintains audit-ready ledger aggregates across projects, agents, sessions, departments, and organizations.

### Key Functional Capabilities
* **Cost Metering:** Computes sub-cent model usage into integer micro-cents, truncating to exact integer-cent ledger entries.
* **Advisory Budget Monitoring:** Monitors monthly project spending against defined financial caps. When spending crosses established percentage thresholds (60%, 80%, 90%, 100%), the system broadcasts status notifications (`ALLOW`, `DOWNGRADE`, `THROTTLE`, `BLOCK`) over WebSockets and the governance audit bus.
* **Advisory Model Routing:** Evaluates incoming task parameters (such as token estimates, file counts, diff sizes, and tool calls) to recommend optimal model tiers based on cost and capability.
* **Chargeback & Export:** Generates consolidated consumption reports downloadable in standard JSON or sanitized, formula-injection-safe CSV formats.
* **Anomaly Detection:** Tracks per-agent historical baselines over a rolling window and flags spending spikes exceeding configurable baseline multipliers.
* **Operational Dashboard:** Provides real-time visual tracking of spend-versus-budget progress, hourly cost rates, live agent counts, routing histories, and WebSocket alert streams.

### Explicit Scope Exclusions (Not Implemented in Service)
Several features mentioned in legacy decks or exported as un-instantiated library code are **not implemented** in the active API service:
* Automated action enforcement (the API does not block, throttle, or auto-downgrade traffic).
* Alert delivery integrations (no native Slack, email, or direct external webhook dispatching from the server).
* Per-agent, per-session, daily, or weekly budget caps (all caps are monthly per project).
* Budget inheritance strategies (`EQUAL`, `WEIGHTED`, `POOL`).
* Return-on-Investment (ROI) calculations (`GET /economics/roi/:feature_id` returns 404 unless manually populated).
* Active token-optimizer caching (cache stats report 0 savings).

---

## 2. System Architecture & Component Interaction

The service relies on a dual-database pattern combining PostgreSQL for long-term consistency and Redis for live operational performance.

```
                 ┌─────────────────────────────────────────────┐
 cost events ──► │  Express API (port 8097)  /economics/*       │
 (POST /events)  │  ┌──────────────┐  ┌─────────────────────┐   │
                 │  │ MeteringEngine│─►│ AnomalyDetector      │  │
                 │  └──────┬───────┘  │ BudgetController      │  │
                 │         │          └─────────┬───────────┘   │
                 │         ▼                    ▼                │
                 │   Postgres (ledger)    WebSocket /stream ────┼──► Dashboard
                 │   Redis (live counters)                      │
                 │         │                                    │
                 │         └──► Event Router (best-effort emit)  │
                 │         └──► Audit forwarder (optional, HTTP) │
                 └─────────────────────────────────────────────┘
```

### Architectural Subsystems
1. **Express API Server (Port 8097):** Exposes JSON endpoints under the `/economics` path and hosts the WebSocket stream endpoint at `/economics/stream`.
2. **PostgreSQL Database:** The authoritative source of truth. Stores granular `cost_events`, running summary balances in `cost_ledger`, `budget_configs`, `chargeback_reports`, `roi_calculations`, and the `daily_cost_summary` materialized view.
3. **Redis Store:** Serves high-throughput live operations. Tracks active agents in sorted sets, tallies current-minute event rates, maintains calendar-month spending counters per project, and stores rolling anomaly detection baselines.
4. **Governance Audit Forwarder (Optional):** An asynchronous HTTP worker (`AUDIT_FORWARDER_ENABLED=true`) that signs economics events with HMAC signatures and transmits them to a governance audit-ingest endpoint. It features an on-disk JSONL spool for retries across restarts.
5. **Event Router Bridge (Optional):** Fires best-effort `cost.recorded` HTTP POST events to `EVENT_ROUTER_URL` when `EVENT_ROUTER_TOKEN` is configured.

---

## 3. Design, Safety, & Reliability Properties

`bulletproof-agent-economics` enforces strict architectural boundaries to guarantee financial accuracy, memory stability, and container safety.

### Integer Financial Calculation & Range Bounding
* **Zero Floating-Point Drift:** Money is computed and stored exclusively as integer micro-cents and integer cents. Floating-point arithmetic is avoided in cost calculations.
* **Strict Column Limits:** Input counts (`input_tokens`, `output_tokens`, `cache_read_tokens`, `latency_ms`) are validated to non-negative integers not exceeding `2,147,483,647` (the PostgreSQL `INTEGER` ceiling).
* **Cost Overflow Protection:** If a calculated event cost exceeds `2,147,483,647` cents, the engine throws `CostOutOfRangeError` (a `RangeError`) and immediately returns an HTTP 400 Bad Request response. No database row is created, and Redis spend counters are untouched.

### Transactional Integrity & Execution Ordering
To eliminate budget skew caused by failed database transactions, processing follows a strict sequence:
1. The PostgreSQL `cost_events` row insertion and `cost_ledger` aggregate updates run first inside a single transaction.
2. Only after the database commit succeeds does the system execute Redis spend counter increments, anomaly baseline updating, audit event dispatch, and WebSocket event broadcasting.
3. If PostgreSQL rejects a row, zero downstream side effects occur.

### Rate Limiting & Denial-of-Service Defense
* **Global Request Limiter (`RATE_LIMIT_PER_MINUTE`, Default 120/min):** Evaluated at the IP level prior to body parsing. Applies across `/economics/*` routes and unknown paths.
* **Cost Ingest Limiter (`RATE_LIMIT_INGEST_PER_MINUTE`, Default 1200/min):** Applied to `POST /economics/events` based on the authenticated JWT token subject (`sub`). This design prevents multiple agent instances originating behind a single NAT/IP address from exhausting standard rate limits.
* **Refused Ingest Protection:** Failed authentication attempts (401/403) on the ingest endpoint are separately rate-limited at 120/min per IP. Token validation occurs *before* reading or parsing body payloads, enforcing a strict 64 KB payload cap for ingest calls (compared to 1 MB for other REST paths).
* **Admin Mutation Limits:** Dedicated in-memory limiters guard key admin endpoints: `PUT /projects/:id/budget` (20/min) and `POST /routing/override` (10/min).

### Container Security & Least Privilege
* All production Docker containers run without root privileges (`node` user for API/Migrations, `nginx` UID 101 for the Dashboard).
* Package managers (`npm`, `npx`, `corepack`, `yarn`) are stripped from the API/migrations runtime image stages, eliminating vulnerabilities in build tooling.
* Container security scans (Trivy) report **0 Critical / 0 High** findings across all official runtime images.

---

## 4. Installation & Deployment Setup

### System Prerequisites
* **Node.js:** Version `≥ 22` (`engines.node` requirement).
* **PostgreSQL:** Version 12+ recommended for storage of transactions and ledger data.
* **Redis:** Version 5+ supported (ioredis 6 client negotiates RESP3 on Redis 7+ and falls back to RESP2 on Redis 5).

### Local Source Setup
```bash
git clone https://github.com/BulletproofSoftwareAI/bulletproof-agent-economics.git
cd bulletproof-agent-economics
npm install

cp .env.example .env
# Required environment edits: DATABASE_URL, REDIS_URL, ECONOMICS_JWT_SECRET

npm run build                                  # Compiles TypeScript to dist/
node --env-file=.env dist/run-migrations.js    # Applies SQL migrations idempotently
node --env-file=.env dist/api/server.js        # Launches API on port 8097
```

### Docker Container Deployment
Production deployment uses a multi-stage Docker build producing separate runtime targets:

```bash
# 1. Run database migrations to completion
docker build --target migrations -t agent-economics-migrate .
docker run --rm --env-file .env agent-economics-migrate

# 2. Launch the primary API service
docker build --target api -t agent-economics-api .
docker run --rm --env-file .env -p 8097:8097 agent-economics-api

# 3. Launch the operational Dashboard UI
docker network create economics
docker run -d --name economics-api --network economics --env-file .env agent-economics-api

cd src/dashboard
docker build -t agent-economics-dashboard .
docker run --rm --network economics \
  -e ECONOMICS_DASHBOARD_TOKEN=<jwt> \
  -p 127.0.0.1:8080:8080 \
  agent-economics-dashboard
```

---

## 5. API Usage, WebSocket Streaming, & Dashboard Integration

### Authentication Model
Except for `GET /economics/health`, all HTTP routes and the WebSocket stream mandate JSON Web Tokens signed via **HS256**. The API fails closed (returns HTTP 500 or prevents process startup under `NODE_ENV=production`) if `ECONOMICS_JWT_SECRET` is omitted. 

For local non-production development only, setting `ECONOMICS_AUTH_DEV_BYPASS=true` permits unauthenticated access mapped to a read-only **viewer** role. Admin endpoints (`PUT budget`, `POST routing/override`, `POST anomalies/resolve`, `POST events`) return HTTP 403 under this bypass.

### REST Endpoint Reference

| Method | Path | Required Role | Summary & Notes |
| :--- | :--- | :--- | :--- |
| `GET` | `/economics/health` | Unauthenticated | Service status, package version (`1.1.6`), and audit forwarder state. |
| `GET` | `/economics/live` | Viewer / Admin | Real-time spend rates, active agent counts, and project spending bars. |
| `GET` | `/economics/projects/:id` | Viewer / Admin | Project ledger totals, breakdown by agent, and active budget settings. |
| `GET` | `/economics/projects/:id/budget` | Viewer / Admin | Active project budget cap and month-to-date spending. |
| `PUT` | `/economics/projects/:id/budget` | **Admin** | Upserts monthly budget `cap_cents` (must be a positive integer). |
| `GET` | `/economics/agents/:id/session` | Viewer / Admin | Session spend ledger for a designated agent ID. |
| `GET` | `/economics/trends` | Viewer / Admin | Historical daily spend metrics + 14-day projection band. |
| `GET` | `/economics/chargeback` | Viewer / Admin | Line-item consumption reports for specified scopes and date ranges. |
| `GET` | `/economics/chargeback/export` | Viewer / Admin | Downloads CSV/JSON chargeback files. Prefixes formula cells with `'`. |
| `POST` | `/economics/route` | Viewer / Admin | Advisory task router. Evaluates prompt metadata to suggest model tiers. |
| `GET` | `/economics/routing/history` | Viewer / Admin | Logs recent routing classification calls (truncated descriptions). |
| `POST` | `/economics/routing/override` | **Admin** | Logs a zero-cost manual tier override event to routing history. |
| `GET` | `/economics/anomalies` | Viewer / Admin | Returns events costing $\ge N\times$ the agent's rolling baseline. |
| `POST` | `/economics/anomalies/:id/resolve` | **Admin** | Marks an identified spending anomaly as investigated. |
| `POST` | `/economics/events` | **Admin** | Primary metering ingest endpoint. Calculates cost and records event. |

### Ingest Payload Example (`POST /economics/events`)
```json
{
  "event_type": "llm_call",
  "agent_id": "builder-1",
  "session_id": "s-1",
  "project_id": "proj-42",
  "model": "claude-sonnet-5",
  "routed_tier": "sonnet",
  "input_tokens": 12000,
  "output_tokens": 3000,
  "cache_read_tokens": 0,
  "latency_ms": 1800
}
```
*Response (HTTP 201 Created):*
```json
{
  "recorded": true,
  "event_id": "c1f7a01d-...",
  "cost_cents": 5
}
```

### WebSocket Streaming Protocol
Clients open connections to `ws://localhost:8097/economics/stream` passing authentication via the standard HTTP header (`Authorization: Bearer <jwt>`). 

Clients filter message feeds by transmitting a subscription frame:
```json
{
  "type": "subscribe",
  "projects": ["proj-42"],
  "agents": ["builder-1"]
}
```
Broadcast event types include `cost_event`, `budget_update`, `anomaly_alert`, and `routing_decision`.

### Dashboard Architecture & Token Injection Proxy
The React/Vite dashboard runs inside an Nginx reverse-proxy image listening on port `8080`. To simplify dashboard deployment:
1. Nginx accepts requests on port `8080` and proxies `/economics` to the API server at `http://economics-api:8097`.
2. Nginx automatically injects the configured `ECONOMICS_DASHBOARD_TOKEN` into proxied request headers.
3. **Proxy Security Policy:** The proxy strictly limits traffic to `GET` and `HEAD` methods (plus WebSocket upgrades). Any attempt to issue `POST`, `PUT`, or `DELETE` requests through port 8080 returns an HTTP 403 Forbidden error.
4. Nginx verifies that any incoming `Origin` header matches the host name and checks `ECONOMICS_DASHBOARD_SERVER_NAME` (defaulting to `localhost 127.0.0.1 [::1]`), dropping unknown `Host` headers without a reply.

---

## 6. Configuration & Operations Administration

### Environment Variable Matrix

| Variable Name | Default Value | Description & Administrative Impact |
| :--- | :--- | :--- |
| `DATABASE_URL` | `postgresql://localhost:5432/agent_economics` | Postgres connection string. **Mandatory in production.** |
| `REDIS_URL` | `redis://localhost:6379` | Redis instance connection string. |
| `ECONOMICS_PORT` | `8097` | Primary REST API and WebSocket port. |
| `DASHBOARD_PORT` | `8098` | Dashboard dev-server port (used to build CORS allowlists). |
| `ECONOMICS_JWT_SECRET` | *(empty)* | HMAC-SHA256 secret. Required for production operation. |
| `ECONOMICS_PRICING_FILE` | *(empty)* | Path to external custom JSON model pricing schema. |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per-IP limit for general API routes and refused ingest requests. |
| `RATE_LIMIT_INGEST_PER_MINUTE` | `1200` | Per-token-subject ingest limit for `POST /economics/events`. |
| `ANOMALY_MULTIPLIER_THRESHOLD` | `10` | Baseline multiplier used to flag anomalous cost events. |
| `ANOMALY_BASELINE_WINDOW_DAYS` | `7` | Rolling window length in days for agent baseline tracking. |
| `AUDIT_FORWARDER_ENABLED` | `false` | Master switch for the asynchronous HTTP audit forwarder. |
| `GOVERNANCE_AUDIT_INGEST_URL` | `http://localhost:8127/v1/audit/events` | Target URL for external governance audit ingestion. |
| `GOVERNANCE_AUDIT_INGEST_HMAC_SECRET` | *(empty)* | Shared secret key used to compute request HMAC signatures. |
| `EVENT_ROUTER_URL` | `http://localhost:8085` | URL for fire-and-forget event emissions. Empty disables it. |
| `EVENT_ROUTER_TOKEN` | *(empty)* | Bearer token for event router calls. Required for emission. |

### Model Pricing Management
Pricing rates are calculated in integer **cents per 1,000,000 units**. The application computes the active pricing table at startup using a three-tier hierarchy (later steps override earlier settings):
1. **Built-in Defaults:** Covers 13 default model tiers (`haiku`, `sonnet`, `opus`, `fable`, `gemini-flash`, `gemini-pro`, `nano-banana-pro`, `veo`, `elevenlabs`, `ollama-local`, `edge-tts`, `codex`, `agy`).
2. **JSON Pricing File (`ECONOMICS_PRICING_FILE`):** Loads custom rates or adds new tiers.
3. **Environment Overrides:** Tier-specific variables such as `PRICING_SONNET_INPUT=200` and `PRICING_SONNET_OUTPUT=1000`.

Converting vendor pricing to service format:
$$\text{Cents Per Million} = \text{Price Per Million Dollars} \times 100$$
*(Example: $\$2.50 / \text{1M tokens} \rightarrow 250\text{ cents per million}*).

### Audit Forwarder Spooling & Replay Dynamics
When `AUDIT_FORWARDER_ENABLED=true`, events buffer in memory and flush to the ingest receiver. If the external receiver is unreachable or fails:
* Events write to disk files named `/var/lib/economics-audit/spool/spool-<epochms>-<hex>.jsonl`.
* On each replay tick (every 15 seconds), files are processed oldest first in 200-event chunks.
* Upon failure, retry delays double exponentially (15s, 30s, 60s, 120s, 240s, capped at 300s).
* The main spool directory and the `rejected/` directory are each subject to a hard **100 MiB size cap**. If the spool reaches 100 MiB, new audit events are written directly to `stderr` as single-line JSON (`[audit-forwarder] SPOOL_FULL`) and dropped from HTTP delivery to preserve process memory.

---

## 7. Version History & What Is New in Version 1.1.6

### Historical Release Progression
* **1.0.0 (2026-07):** Initial public release introducing core metering, basic budget monitoring, routing heuristics, chargeback reporting, and the initial dashboard.
* **1.1.0 (2026-10-29):** Added the HTTP Governance Audit Forwarder, dynamic JSON pricing file support, distinct rate limiting for ingest endpoints, auth fail-closed enforcement, and upgraded container runtimes to Node 22 Alpine.
* **1.1.1 (2026-11-04):** Resolved event router authentication token issues, sanitized CSV chargeback exports against formula injection, reset Redis spending counters on monthly calendar boundaries (UTC), fixed budget rate-limiter sharing, and corrected documentation discrepancies.
* **1.1.2 & 1.1.3 (2026-11-04):** Enforced integer column bounds (`2,147,483,647`), corrected database transaction execution order, introduced `CostOutOfRangeError` (HTTP 400), and fixed 500 errors on high token count calculations.
* **1.1.4 (2026-11-05):** Security update clearing high-severity advisories across dashboard dependencies (`vite`, `nanoid`, `browserslist`).
* **1.1.5 (2026-11-10):** Hardened security by restricting dashboard Nginx proxy Host/Origin names, limiting proxied requests to read-only `GET`/`HEAD` calls, adding WebSocket origin validation, and upgrading `ioredis` to v6 (RESP3 negotiation).

### Detailed Breakdown of Version 1.1.6 (2026-11-14)

#### 1. Security & Privacy Fixes (Triage Row 24 / Issue #22)
* **Prompt Data Truncation:** `POST /economics/route` previously stored full user task descriptions inside `cost_events.routing_signals` and broadcast them over WebSockets. In 1.1.6, `src/router/model-router.ts` truncates `task_description` to the **first 100 characters followed by `…`** in both persistent database storage and WebSocket broadcasts.
* **Backward Compatibility:** Existing historical database rows are preserved as written; only new rows written after upgrading to 1.1.6 reflect the 100-character truncation. The HTTP caller still receives its full prompt metadata in the immediate route choice response.

#### 2. Test Suite Additions (Issue #21)
* **Dashboard Proxy Integration Test:** Added `src/api/__tests__/dashboard-proxy-token-injection.test.ts`. Spins up an active Nginx instance using the configuration template from `src/dashboard/Dockerfile` in front of a mock backend. Confirms end-to-end that valid `GET` requests pass with injected tokens, spoofed client headers are stripped, and write requests (`POST`) are rejected with HTTP 403.

#### 3. Dependency Modernization
* **Runtime:** Upgraded `nodemailer` from `10.2.1` to `10.4.0`.
* **Dashboard Engine:** Major upgrade of dashboard build tooling:
  * `d3`: `7.9.0` $\rightarrow$ `7.9.2`.
  * `vite`: `6.4.5` $\rightarrow$ `8.3.5`.
  * `@vitejs/plugin-react`: `4.7.0` $\rightarrow$ `6.1.2`.
  * `react` & `react-dom`: `18.3.x` $\rightarrow$ `19.3.1`.
  * `@types/react` & `@types/react-dom`: `18.3.x` $\rightarrow$ `19.3.0`.
* **Vulnerabilities:** Clean build status (`0 vulnerabilities` reported across 81 production components via `npm audit --omit=dev`).

#### 4. Continuous Integration Improvements
* **Runner Selection:** Added support for self-hosted Linux runners when the repository variable `BP_RUNNER_LINUX` is defined, falling back to GitHub-hosted runners when absent.
* **Proxy Test Job:** Created a dedicated `dashboard-proxy` CI job running on `ubuntu-24.04` with `DASHBOARD_PROXY_TEST_REQUIRED=1` to enforce Nginx proxy validation.

---

# Important Quotes with Context

### 1. On Integer Financial Precision
> *"Every cost event is priced from a pricing table: integer cents per 1M units for input, output and cache-read, keyed by a tier name. Money is never computed in floating point."*
* **Context:** Located in `docs/PRICING.md`. Emphasizes the software's foundational financial design requirement: preventing floating-point rounding errors in multi-agent financial auditing by enforcing integer calculations across the engine.

### 2. On Advisory Budget Monitoring
> *"Budget threshold monitoring is advisory: no call is blocked, throttled or downgraded."*
* **Context:** Excerpted from `README.md` and `docs/ADMINISTRATOR.md`. Corrects misleading claims in earlier marketing media by clarifying that while the service calculates thresholds and emits alerts, it never blocks operational API calls.

### 3. On Ingest Rate Limiting Architecture
> *"The ingest token is checked before the request body is read or parsed: a refused request (401/403/429) is answered without parsing its body. The ingest body is also capped at 64 KB."*
* **Context:** Found in `docs/ADMINISTRATOR.md`. Explains how the service defends itself against Denial-of-Service attacks targeting high-volume metering ingest points.

### 4. On Prompt Privacy in Version 1.1.6
> *"routing_signals.task_description in new cost_events rows written by /economics/route (and by ModelRouter.overrideRoute) holds at most 100 characters plus …. Anything that read the full prompt back from GET /economics/routing/history, GET /economics/live (recent_events) or the routing_decision WebSocket message now gets the shortened text."*
* **Context:** From `CHANGELOG.md` under version `1.1.6`. Details the security remediation that prevents full user prompt text from being exposed to downstream log readers or WebSocket subscribers.

### 5. On Security Fail-Closed Authentication
> *"Auth fails closed without a JWT secret. Previously, with ECONOMICS_JWT_SECRET unset and NODE_ENV not production... HTTP requests ran as a dev admin and every WebSocket client got an admin identity. Now both refuse."*
* **Context:** Documented in `CHANGELOG.md` (version 1.1.0 release notes). Highlights the security overhaul that prevents accidental deployment of unauthenticated administrative access.

---

# Actionable Insights

### 1. Immediate Upgrade & Maintenance Actions
* **Upgrade to Version 1.1.6:** Deploy `bulletproof-agent-economics` version `1.1.6` (shipped in Bulletproof suite `v1.0.0`) to apply prompt data truncation and secure dashboard dependencies.
* **Run Database Migrations:** Apply idempotent SQL migrations (`node --env-file=.env dist/run-migrations.js` or the `migrations` Docker container target) to ensure schema migration `010_open_routed_tier.sql` is active, allowing arbitrary pricing tiers.

### 2. Security & Operations Best Practices
* **Enforce JWT Production Configuration:** Ensure `ECONOMICS_JWT_SECRET` is set to a secure string and `NODE_ENV=production` is assigned in runtime environments. Do not rely on `ECONOMICS_AUTH_DEV_BYPASS`.
* **Configure Dashboard Proxy Token Scoping:** When deploying the Vite dashboard container, assign it a JWT token carrying the **viewer** role. Because the dashboard's internal Nginx proxy injects this token automatically into proxied HTTP requests, using an admin token would expose administrative capabilities to any network user who can access the dashboard port (`8080`).
* **Deploy Local Loopback Bindings:** Bind the dashboard container port specifically to loopback interfaces (`-p 127.0.0.1:8080:8080`) unless protected behind an authenticating reverse proxy.

### 3. Financial & Integration Setup
* **Audit Default Prices Against Invoices:** Built-in pricing rates reflect historical provider defaults. Administrators should generate a custom `pricing.json` file, set `ECONOMICS_PRICING_FILE`, and define exact pricing based on vendor contracts.
* **Configure Ingest Rate Limits:** Tuning ingest throughput should be handled via `RATE_LIMIT_INGEST_PER_MINUTE` (keyed per token subject), allowing `RATE_LIMIT_PER_MINUTE` to remain set at lower values to safeguard general API endpoints.
* **Materialized View Refresh Schedule:** Set up a cron job or scheduled worker to periodically execute `REFRESH MATERIALIZED VIEW daily_cost_summary;` in PostgreSQL, as the service does not refresh this reporting view automatically.
* **Enable Governance Audit Spooling:** To preserve audit logs across system restarts, set `AUDIT_FORWARDER_ENABLED=true`, provide `GOVERNANCE_AUDIT_INGEST_HMAC_SECRET`, and mount a dedicated, persistent Docker volume at `/var/lib/economics-audit/spool`.