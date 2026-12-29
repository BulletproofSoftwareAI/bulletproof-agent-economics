# Overview — bulletproof-agent-economics

**Cost metering, budget monitoring, model routing, and chargeback for multi-agent systems.**

`bulletproof-agent-economics` is a TypeScript service that tracks what your AI
agents cost, reports spend against monthly project budgets, recommends the most
cost-effective model tier for a task, and produces chargeback reports. It is
backed by **PostgreSQL**
(authoritative ledger) and **Redis** (live counters), exposes a **REST API +
WebSocket** on port `8097`, and ships a **Vite/React dashboard**.

## What it does

| Capability | Summary |
|-----------|---------|
| **Metering** | Every metered action (`llm_call`, `tool_use`, `external_api`, `cache_hit`) becomes one row in `cost_events` — tokens × model pricing, in **integer cents** plus the exact cost in micro-cents. Totals add up the exact cost and round down once, so many calls under a cent count. Ledger aggregates roll up per agent / session / project / feature / department / organization. |
| **Budget monitoring** | A monthly cap per project, compared after each cost event with graduated thresholds (monitor / warn / throttle / pause). The resulting action (`ALLOW`, `DOWNGRADE`, `THROTTLE`, `BLOCK`) is reported over the WebSocket and the audit bus; it is advisory and blocks nothing. |
| **Model routing** | Heuristic complexity classifier recommends a model tier (haiku / sonnet / opus and others) by estimated tokens, file count, tool-call count, diff size, and reasoning need. Manual overrides are recorded in the routing history (they do not change later recommendations). |
| **Chargeback** | Chargeback reports per project / agent / department / organization for a date range (JSON or CSV). |
| **Anomaly detection** | Flags cost events that exceed a rolling per-agent baseline by a configurable multiplier (default 10×). |
| **Dashboard** | Live spend-vs-budget, cost-rate indicator, trend chart with projection, routing feed, and alert feed — fed by REST polling + a WebSocket stream. |

Not implemented in the service: alert delivery (Slack / email / webhook),
per-feature ROI, per-agent caps, budget inheritance and periods other than
monthly, automatic downgrade, and the token-optimizer caches. The full list is
in [ADMINISTRATOR.md](ADMINISTRATOR.md#not-implemented).

## Architecture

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

- **PostgreSQL** is the source of truth: `cost_events` (raw), `cost_ledger`
  (materialized running totals), `budget_configs`, `chargeback_reports`,
  `roi_calculations`, and a `daily_cost_summary` materialized view.
- **Redis** holds live counters used by the dashboard: active-agent sorted set,
  events in the current minute, monthly project spend, per-session spend, and
  the anomaly baseline sorted set.
- The **Event Router** emission (`cost.recorded`) is truly fire-and-forget and
  bounded by a timeout — a slow or down router never blocks the authoritative
  Postgres write or the sub-100 ms metering overhead target. It is sent only
  when `EVENT_ROUTER_TOKEN` is set (bulletproof-event-router 1.1+ requires it).
- The optional **audit forwarder** (off by default, `AUDIT_FORWARDER_ENABLED`)
  sends economics audit events (`economics.cost_event`,
  `economics.model_routed`, etc.) over HMAC-signed HTTP to a separate
  audit-ingest receiver, with an on-disk spool for at-least-once delivery.
  See [audit-forwarder.md](audit-forwarder.md).

## Model tiers

The router understands 13 built-in tiers spanning Claude, Google, and
local/CLI/media providers. Pricing is stored in **integer cents per 1M units**
and is data-driven: change any price, or add tiers for the models you run,
with a JSON pricing file or env overrides — see [PRICING.md](PRICING.md).
Built-in tiers:

`haiku`, `sonnet`, `opus`, `fable`, `ollama-local`, `codex`, `agy`,
`gemini-flash`, `gemini-pro`, `nano-banana-pro` (per-image),
`veo` (per-second video), `elevenlabs` (per-character), `edge-tts`.

Non-token providers map their natural billing unit onto the token schema by
convention (e.g. `nano-banana-pro` = 1024 "tokens" per image; `veo` = seconds).
See [`src/types.ts`](../src/types.ts) `MODEL_PRICING` for the default rates.

## Where to go next

- [INSTALL.md](INSTALL.md) — run it locally or via Docker.
- [HOW-TO-USE.md](HOW-TO-USE.md) — the REST/WebSocket API and the dashboard.
- [ADMINISTRATOR.md](ADMINISTRATOR.md) — configuration, auth, budgets, ops.
- [SBOM.md](SBOM.md) — software bill of materials.
- [scan/scan-report.md](scan/scan-report.md) — security scan results.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
