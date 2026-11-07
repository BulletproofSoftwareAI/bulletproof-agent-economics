# Technical and Operational Report: Bulletproof Agent Economics

> **Corrected for 1.1.1.** This briefing was generated with the slide deck
> (`bulletproof-agent-economics-deck.pdf`) and the video (`system-overview.mp4`)
> and has since been corrected against the code. The deck and the video were
> not regenerated and still describe features the service does not have: alert
> delivery by Slack / email / webhook, budget enforcement that blocks, throttles
> or downgrades, budget inheritance, ROI calculation and a SQLite audit bus.
> Where they disagree with this text or with `docs/`, the text is right.

### 1. System Overview and Core Capabilities
The `bulletproof-agent-economics` service is a TypeScript service for cost metering, budget monitoring, model-tier recommendation and chargeback in multi-agent AI systems. It gives visibility into AI spend through an authoritative PostgreSQL ledger complemented by real-time Redis counters. Budget checks are advisory: they report, they do not stop agents.

| Capability | Description |
| :--- | :--- |
| **Metering** | Records metered actions (`llm_call`, `tool_use`, etc.) as integer cents in an authoritative ledger. |
| **Budget Monitoring** | A monthly cap per project, compared after each cost event with graduated thresholds (Monitor, Warn, Throttle, Pause) and reported over the WebSocket and audit bus. |
| **Model Routing** | Uses a heuristic classifier to recommend the most cost-effective tier (e.g., Haiku vs. Opus). |
| **Chargeback** | Generates reports by project, agent, department or organization (JSON or CSV). |
| **Anomaly Detection** | Flags cost events exceeding a rolling 7-day per-agent baseline by a set multiplier. |

Not implemented in the service: alert delivery (Slack, email, webhook), ROI calculation, budget inheritance, per-agent caps and automatic downgrade (see `docs/ADMINISTRATOR.md`, "Not implemented").

---

### 2. Technical Architecture and Data Strategy
The architecture employs a dual-database strategy to reconcile absolute data integrity with high-concurrency performance requirements.

**Database Roles and Migration Strategy**
*   **PostgreSQL (Authoritative Ledger):** Serves as the source of truth. Schema integrity is maintained through sequentially applied migrations:
    *   **001_cost_events.sql & 008_correlation_id.sql:** Manages raw metered actions and untrusted correlation IDs.
    *   **002_cost_ledger.sql:** Materializes running totals per scope for high-speed retrieval.
    *   **003_budget_configs.sql:** Stores budget caps (thresholds and inheritance fields are stored but not applied).
    *   **004_chargeback_reports.sql & 005_roi_calculations.sql:** Tables for stored reports and ROI rows (the service writes neither).
    *   **006_daily_summary_view.sql:** Provides the `daily_cost_summary` materialized view for aggregated reporting.
    *   **007_router_tiers.sql** and **010_open_routed_tier.sql:** Router-tier support; since 010, `routed_tier` accepts any tier in the pricing table.
*   **Redis (Real-time Operations):** Facilitates high-frequency state management:
    *   Live counters for events in the current minute and active-agent tracking (15-minute window).
    *   Monthly project spend, compared with the project cap after each event.
    *   Anomaly detection baseline sorted sets for instant comparison.

**Reliability and Integration**
The **MeteringEngine** is optimized for mission-critical paths, targeting a sub-100 ms overhead. The authoritative `cost_events` insert is transactional, updating the `cost_ledger` aggregates within the same atomic operation to prevent data drift. 

External integrations are strictly non-blocking:
*   **Event Router:** Dispatches `cost.recorded` emissions with a 500ms timeout bound, authenticated with `EVENT_ROUTER_TOKEN` (nothing is sent without it).
*   **Governance audit forwarder (optional, off by default):** Sends economics audit events over HMAC-signed HTTP to a separate audit-ingest receiver, with an on-disk spool.

---

### 3. Budget Monitoring
After each cost event, the month's spend for the project is compared with its cap. The result is reported, not enforced: the event is already recorded and no request is blocked.

| Threshold | Reported action | What happens |
| :--- | :--- | :--- |
| 60% | `ALLOW` (monitor) | `budget_update` on the WebSocket, audit event. |
| 80% | `DOWNGRADE` | Same, naming a cheaper tier; nothing switches tiers. |
| 90% | `THROTTLE` | Same; nothing is throttled. |
| 100% | `BLOCK` | Same; nothing is blocked. |

Thresholds come from environment variables and apply to every project.

---

### 4. Model Routing and Pricing Framework
The service supports 13 tiers, with pricing standardized as **integer cents per 1M tokens**. 

**Supported Tiers and Conventions:**
*   **Standard:** Haiku, Sonnet, Opus, Fable, Gemini-Flash, Gemini-Pro, Codex, AGY.
*   **Local/Media:** Ollama-Local, Edge-TTS, ElevenLabs (per character), Veo (per second of video).
*   **Specialty Mapping:** `nano-banana-pro` maps to 1024 tokens per image.

Prices are defaults: check them against your invoices and override them with `ECONOMICS_PRICING_FILE` or `PRICING_<TIER>_*` (see `docs/PRICING.md`).

**Heuristic Complexity Classifier**
The `/economics/route` endpoint analyzes task metadata—including token estimates, file counts, tool-call frequency, and "reasoning need"—to recommend a tier. For image, video, or TTS intents, the response includes a `media` field specifying the modality and relevant tier (e.g., `veo` for video).

---

### 5. Security Posture and Administrative Configuration
Security is baked into the infrastructure layer, utilizing non-privileged execution and strict validation.

**Authentication and Authorization**
The system mandates **JWT HS256** for every route except `/economics/health`. The advisory `/economics/route` accepts any role, viewer included.
*   **Validation:** All tokens must contain a `sub`, a `role` (`admin` | `viewer`), and the expected issuer: `ECONOMICS_JWT_ISSUER=agent-economics`.
*   **Production Safeguard:** If `ECONOMICS_JWT_SECRET` is missing with `NODE_ENV=production`, the service refuses to start. Outside production, authenticated routes return HTTP 500 and the WebSocket is refused.
*   **CORS:** Restricted to the dashboard origin and `localhost:3000`.

**Core Environment Variables**
| Section | Variable | Purpose |
| :--- | :--- | :--- |
| **Core** | `DATABASE_URL` | PostgreSQL connection string (Authoritative). |
| **Auth** | `ECONOMICS_JWT_SECRET` | Required HS256 secret for production environments. |
| **Auth** | `ECONOMICS_JWT_ISSUER` | Must be set to `agent-economics`. |
| **Anomaly** | `ANOMALY_MULTIPLIER_THRESHOLD` | Threshold (default 10x) for anomaly reports. |

**Container Security**
The 1.1.0 container images scan with **0 critical and 0 high** vulnerabilities (Trivy, 2026-10-29; see `docs/SECURITY-ACCEPTED-RISK.md`). Both the API/Migrations and Dashboard containers run as non-root users:
*   **API/Migrations:** `node:22-alpine` (Running as `node`).
*   **Dashboard:** `nginxinc/nginx-unprivileged:alpine` (Running as `nginx`, UID 101).

---

### 6. Anomaly Detection and Operational Monitoring
Operational risks are identified by comparing real-time spend against a 7-day rolling baseline (`ANOMALY_BASELINE_WINDOW_DAYS`). An event is flagged if it exceeds the baseline by the `ANOMALY_MULTIPLIER_THRESHOLD` (10x default).

**Operational Specifics**
*   **Materialized View:** The `daily_cost_summary` view requires an external schedule (e.g., Cron) for `REFRESH MATERIALIZED VIEW` operations; the service does not auto-refresh this view.
*   **Heartbeat Handling:** Presence heartbeats (`claude-code-hook-presence`) are recorded as activity to maintain agent visibility but **never** create a cost event row, ensuring anomaly and budget baselines remain untainted.

**Dashboard Components**
1.  **Cost Rate Indicator:** Real-time cents/hour based on a 15-minute window.
2.  **Spend vs. Budget:** Progress bars with color-coded threshold status.
3.  **Trend Chart:** Up to 90 days of history with a 14-day projection (daily mean ± standard deviation).
4.  **Routing Feed:** Log of recent heuristic decisions and modality mapping.
5.  **Alert Feed:** WebSocket-streamed budget updates, anomalies and cost events.

---

### 7. API and Integration Reference

#### REST Endpoints
*   **Projects:** `GET /projects/:id` (Ledger), `PUT /projects/:id/budget` (**Admin**, Rate-limited: 20/min).
*   **Agents:** `GET /agents/:id/session` (Session cost), `GET /agents/:id/ledger` (12-period history).
*   **Routing:** `POST /economics/route` (Advisory), `POST /economics/routing/override` (**Admin**, Rate-limited: 10/min).
*   **Anomalies:** `GET /anomalies`, `POST /anomalies/:id/resolve` (**Admin**).
*   **System:** `POST /economics/events` (**Admin** - Manual cost ingest).

#### WebSocket Stream
Real-time events are available at `ws://<host>:8097/economics/stream`.
*   **Authentication:** The `Authorization: Bearer <token>` header must be present on the **initial upgrade request**. Query string tokens are not accepted.
*   **Broadcasts:** `cost_event`, `budget_update`, `anomaly_alert` and `routing_decision` (`cache_savings` is defined but not sent in practice).

#### Chargeback
Chargeback data is available in JSON and CSV formats via `/chargeback/export` (CSV cells are quoted and formula-safe). `GET /economics/roi/:feature_id` only reads `roi_calculations`, which the service never writes.