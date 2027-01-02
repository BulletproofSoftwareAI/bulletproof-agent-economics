# Changelog

All notable changes to this project are documented here. Versions follow
[semver](https://semver.org); `package.json` is the single version source and
`GET /health` reports it.

## 2.0.0 — 2027-01-02

An agent can have a monthly limit that is checked before a call, and a budget threshold sends one
alert. Settings, routes and exports that had no effect are removed: read "Before you upgrade" first.

### Before you upgrade
- **`PUT /economics/projects/:id/budget` accepts `cap_cents` only.** `period_type`,
  `inheritance_strategy`, `agent_weights`, `threshold_*_pct`, `alert_channels` and the channel
  addresses now get 400. They were stored and never applied; take them out of your requests. Stored
  values stay in the database and are not read.
- **Back up, then run the migrations before you start the new version.** Migration 014 adds two tables
  and a column, and drops the view `daily_cost_summary`. Its figures can be computed from `cost_events`.
  No other data is removed. With Docker Compose, in the folder of `compose.yaml`:

  ```bash
  # 1. Check: what depends on daily_cost_summary? Every view or function listed stops the migration.
  docker compose exec -T postgres psql -U economics -d agent_economics -c "SELECT DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid) AS depends_on_it FROM pg_depend d WHERE d.deptype = 'n' AND (d.refobjid = to_regclass('daily_cost_summary') OR d.refobjid IN (SELECT unnest(ARRAY[oid, typarray]) FROM pg_type WHERE typrelid = to_regclass('daily_cost_summary'))) AND d.objid NOT IN (SELECT oid FROM pg_rewrite WHERE ev_class = to_regclass('daily_cost_summary'));"
  # 2. Keep the present compose file, stop the API, back up.
  cp compose.yaml compose.before-upgrade.yaml
  docker compose stop economics-api
  docker compose exec -T postgres pg_dump -U economics -Fc agent_economics > before-upgrade.dump
  # 3. Get the new release, then migrate and start.
  git pull
  grep image: compose.yaml   # the three bulletproof-agent-economics lines must name the new version
  docker compose pull
  docker compose run --rm migrations
  docker compose up -d --wait
  ```

  **Stop before `docker compose pull` if the `image:` lines still name 1.2.1.** `compose.yaml` names the
  new images only once they are published and pinned; until then these steps start 1.2.1 again.
  If you run the dashboard, write `docker compose --profile dashboard` for `docker compose` in the
  `pull` and `up` commands, also on the way back. Without it the dashboard stays at its old version.
  On a tag checkout, run `git switch main` before `git pull`.

  Save the definition of each view or function that is listed and drop it before step 3. If you miss
  one, nothing is lost: the migration stops, undoes its changes, and passes once that object is dropped.
  Without Docker, and for the details: `docs/ADMINISTRATOR.md`, "Upgrade, and back to 1.2.1".
- **The way back to 1.2.1** needs no restore: `docker compose stop economics-api`, then
  `docker compose -f compose.before-upgrade.yaml up -d --wait`. 1.2.1 ignores what migration 014 added.
  **Limits per agent stop applying**: 1.2.1 has no reservation route, so it answers 404 and refuses
  nothing. The new alerts stop too. `compose.before-upgrade.yaml` starts the version it names; copied at tag
  v1.2.1, that is 1.2.0. Until you upgrade again, use `-f compose.before-upgrade.yaml` in every command.
- **If you import this package as a library**, read "Removed from the library" below.
  `checkBudget()` with more than the project id, and `BudgetController.onEvent()`, now fail with a
  `TypeError`. `checkBudget()` also needs Postgres with migration 014 once a threshold is reached.
- **If you read `threshold_action` from `budget_update` messages:** it is now set once per threshold and
  month, not in every message, and `DOWNGRADE` is now `WARN`. The audit events for thresholds also come
  once. `project_id` is missing in messages about an agent's limit.
- **Projects already over a threshold** get their alerts for this month with the next cost event.
- **A limit for an agent that is already in `budget_configs`** (`scope_type` `agent`), which no route
  could write, applies from now on to callers that ask.
- Delete these variables from your settings; they are no longer read: `QDRANT_URL`, `OLLAMA_URL`,
  `CACHE_TTL_*`, `CACHE_SEMANTIC_SIMILARITY_THRESHOLD`, `ROI_*` and `ALERT_*`.

### Added
- **Limits per agent.** `PUT`, `GET` and `DELETE /economics/agents/:id/budget` manage a monthly limit.
  `POST /economics/agents/:id/reservations` reserves the estimated cost before a call and refuses when
  the limit does not cover it or cannot be checked. A cost event with the `reservation_id` puts the
  actual cost in its place. Only calls that are asked for are covered; see `docs/ADMINISTRATOR.md`,
  "Limits per agent".
- **Alerts, once per threshold and month**, for project budgets and agent limits: on the WebSocket, in
  the audit events, and as `budget.threshold` at the Event Router. `GET .../budget` lists the last 20.

### Removed
- Routes: `POST /economics/routing/override`, `GET /economics/roi/:feature_id` and
  `GET /economics/cache/stats`. Overrides changed no recommendation, and the other two had no figures.
- The WebSocket message `cache_savings`, the audit event `economics.cache_savings`, `total_savings_cents`
  in chargeback reports, `cache_hit_rate` in `GET /economics/live` (both always 0), the withdrawn budget
  fields in `GET /economics/projects/:id/budget`, and the view `daily_cost_summary`.
- The dependencies `nodemailer` and `uuid`.

### Removed from the library
For code that imports the package (`src/index.ts`). Each line says what it did and what to use instead.

Changed methods of classes that stay:
- **`BudgetController.checkBudget(projectId, agentId, sessionId, currentTier, budgetConfig)`** takes
  `projectId` only. `budgetConfig` set the thresholds for one call; `agentId` and `sessionId` chose the
  session cap when the project had none; `currentTier` gave the cheaper tier in `downgrade_to`. Any of
  them now gives a `TypeError`, so that no check passes without them. Instead: `BUDGET_THRESHOLD_*_PCT`
  for the whole service, or compare `threshold_pct` in the result (the percentage spent) with your own
  threshold; `setAgentLimit` and `reserveAgentCost` for an agent; choose the cheaper tier yourself on `WARN`.
- **`BudgetController.checkBudget(projectId)` now also uses Postgres.** In 1.2.1 it read Redis only. Now
  each call for a project at or over a threshold (the lowest is 60% by default) writes to `budget_alerts`,
  which migration 014 creates. If Postgres cannot be reached or the table is missing, the call fails with
  the database error and returns no decision. Set `DATABASE_URL`, run the migrations, and handle the
  error: do not take it for `ALLOW`.
- **`BudgetController.recordSpend(projectId, agentId, sessionId, costCents)`** added an amount to the
  project's spend of the month in Redis and returned the new figures. Instead:
  `MeteringEngine.recordCostEvent`, which stores the event and adds its cost; then `checkBudget(projectId)`
  for the figures. Do not add the amount a second time.
- **`BudgetController.onEvent(handler)`** called the handler with the result of every check. It now gives
  a `TypeError`. Instead: `onBudgetUpdate(handler)`, whose handler gets other fields: `scope_type`
  and `scope_id` instead of `project_id`, `threshold_action` instead of `action`, and no `remaining_cents` or `anomaly`.
  `threshold_pct` was the percentage spent and is now the threshold reached; the percentage is in
  `pct_used`. Change `action === 'BLOCK'` to `threshold_action === 'BLOCK'`, which comes once per month
  and cap. There is no call for a project without a cap. Audit events for thresholds come once as well.
- **`ModelRouter.overrideRoute({ agentId, taskDescription, overrideTier, overrideBy, rationale })`**
  returned a decision for the tier you named and wrote it to the routing history and the audit events. It
  changed no later recommendation. Instead: use your tier, and send it in the cost event as `routed_tier`
  with `manual_override: true` and `override_by`. The rationale has no field there.
- **`ChargebackEngine.computeFeatureROI(featureId, projectId, storyPoints)`** compared a feature's cost
  with an estimate of manual work and stored the result; **`getProjectROI(projectId)`** listed the
  results. Instead: take the cost of the feature from `cost_events` (`feature_id`) and calculate with your
  own rate. Stored rows stay in `roi_calculations`.

Exports that are gone:
- `computeCacheSavingsCents(tokens, tier, tokenType)`: the price of tokens not sent. Instead:
  `estimateCostCents(tokens, 0, tier)` for input, `estimateCostCents(0, tokens, tier)` for output.
- `distributebudget(capCents, agentIds, strategy, weights)`: split a cap among agents, equally, by weight
  or as a pool; it stored nothing. Instead: calculate the shares and set each with `setAgentLimit`.
- `GracefulDegradation` (`handleExhaustion`, `resumeFromCheckpoint`, `getQueuedTasks`): kept the open
  tasks of a stopped session in Redis, checkpoints for 24 hours. No replacement: keep them in your
  orchestrator. Read back what you still need before you upgrade.
- `TokenOptimizer` (`checkPromptCache`, `storePromptCache`, `checkFileCache`, `checkToolCache`,
  `storeToolCache`, `checkSemanticCache`, `checkContextCompression`, `onSavings`, `getStats`,
  `getCumulativeSavingsCents`): looked up earlier results in Redis and Qdrant and counted the savings. No
  replacement: use the prompt cache of your model provider, and send `cache_read_tokens` in the cost event.
- `CacheInvalidator` (`onGitCommit`): deleted the file cache of an old commit. Not needed without the cache.
- `AlertDispatcher` (`dispatch`): sent a message to Slack, email or a webhook. Instead: `budget.threshold`
  at the Event Router, `onBudgetUpdate`, or your own sender.

Types:
- Gone with the above: `BudgetConfig`, `InheritanceStrategy`, `CacheLayer`, `CacheHit`, `CacheMiss`,
  `ROICalculation`, `Alert`, `AlertSeverity`, `AlertChannel`.
- `BudgetDecision`: no `downgrade_to`, and the action `DOWNGRADE` is `WARN`.
- `ChargebackReport`: no `total_savings_cents`. `LiveMetrics`: no `cache_hit_rate`. Both were always 0.
- `ECONOMICS_EVENT_TYPES.CACHE_SAVINGS` and its `EconomicsEventType`, and the `cache_savings` member of
  `WSMessage`: the service never sent it. In `budget_update`, `project_id` can be missing and
  `threshold_action` can be `null`.

### Changed
- The dashboard's alert feed shows budget alerts and anomalies, not every cost event.
- `ioredis` 6.1.1 → 6.2.0, the Redis client behind the live counters.
- The images are built on a newer `node:26-alpine` (Node 26.15.1).
- **`compose.yaml` starts the 1.2.1 images** until the 2.0.0 images are published and pinned. In the 1.2.1 tag it still
  starts 1.2.0, whose API has `ws` 8.23.2 with CVE-2026-162250 and CVE-2026-162251. To upgrade an existing install,
  follow "Before you upgrade" above.
- **Each release attaches a compose file that starts exactly that release**,
  `bulletproof-agent-economics-docker-compose.yml`, pinned by digest and listed in the checksum file. The `compose.yaml` inside
  a tag names the release before it. See docs/INSTALL.md. It names the API, migrations and dashboard images. Nothing to do for an existing install.

## 1.2.1 — 2026-12-31

### Security
- **`ws` 8.23.2 → 8.23.4**, the library behind the live metrics feed. It corrects CVE-2026-162250 and
  CVE-2026-162251, both rated HIGH.

### Changed

- **New overview picture, briefing and slide deck.** They describe 1.2.0 (before: 1.1.6). The video is still the one for 1.1.6.
- `compose.yaml` pulls the 1.2.0 images. It names them until the 1.2.1 images are published and pinned.

### Fixed
- Audit events sent again from the spool carry their time as an ISO time. A date in another form, which can hold a
  comment of any length, was sent as it stood in the spool file.
- Pull requests to main that change only `src/`, `migrations/` or `tsconfig.json`, which did not start it before, now
  get the dry run that builds and scans the images. All three are copied into the images.
- `docs/INSTALL.md` and the comments in the `Dockerfile` name the base image in use, `node:26-alpine`.

## 1.2.0 — 2026-12-29

Calls that cost less than one cent now count in the ledger, the budgets and the reports, and
`GET /health` answers in the suite's `health/v1` shape. Three database migrations (011 to 013):
read "Before you upgrade" first.

### Before you upgrade
- **Stop every API instance of the earlier version, run the migrations, then start the new ones.**
  Do not run both versions at the same time: what an earlier version rounds away is missing from the
  ledger and the budgets. Migration 012 makes the `daily_cost_summary` view again; grants, indexes
  and views you added to it need attention first. See `docs/ADMINISTRATOR.md`, "Calls under one cent".
- **The Redis account needs `EVAL`.** The project spend is now updated by a script. If your account's
  commands are restricted, allow it first; otherwise the budget spend stays where it is.

### Added
- The chargeback export has two more columns at the end: `cost_microcents`, the exact cost of the
  row, and `report_total_cost_cents`, the total of the export, the same on every row.
- `daily_cost_summary` has one more column, `total_cost_microcents` (migration 012).
- **`GET /health` in the suite's `health/v1` shape** (bulletproof-marketplace
  `contracts/health-v1.md`). The catalog already names `/health` for this service; until now
  only `/economics/health` existed. Both paths give the same answer: `contract`, `name`,
  `version`, `status` and `checks` (`database`, required; `audit_forwarder`, optional), with
  `Cache-Control: no-store`. Built from in-process state: the database check reports the last
  connection-level failure a query saw (its error code only), cleared by the next query that
  succeeds; the route itself queries nothing. Conformance tests in
  `src/api/routes/__tests__/health-v1.test.ts`.

### Changed
- **Health answers 503 after a query or the connection pool failed to reach the database**, until a
  query succeeds again (it always answered 200). The route does not ask the database itself, so an
  outage can show late. With the 1.2.0 image the compose healthcheck then reports the container
  unhealthy. The older fields (`service`, `timestamp`, `audit_forwarder`) are kept; `status` keeps
  its `ok` value when healthy and can now also be `degraded` or `down`.
- The startup log names `GET /health`.
- `cost_ledger` rows in API answers have one more field, `cost_rest_microcents` (migration 011).
- **`helmet` 8.3.0 → 9.0.0** (#80), a major version. The security headers this service sends are
  the same: both versions gave identical headers with the options in `src/api/server.ts`.
- **Runtime dependencies:** `express-rate-limit` 8.7.5 → 8.7.6 (#87), `ioredis` 6.1.0 → 6.1.1
  (#78), `nodemailer` 10.6.1 → 10.6.5 (#76), `ws` 8.23.1 → 8.23.2 (#88) and the transitive
  `semver` 7.7.4 → 7.8.6 (#84). `npm audit --omit=dev` reports 0 vulnerabilities at the root and
  in `src/dashboard` (2026-12-29).
- `compose.yaml` pulls the 1.1.8 images (#75). It names them until the 1.2.0 images are published
  and pinned.
- Development dependencies: `@types/node` 22.20.8 (#90); dashboard `vite` 8.4.2 (#77) and
  `@vitejs/plugin-react` 6.3.1 (#79).

### Fixed
- **Many calls under one cent now count.** Each call was rounded down to whole cents before it was
  added to the ledger, the project budget and the reports, so 200 calls of 0.255 cents added up to 0.
  They now add up to 51 cents: totals are summed from the exact cost and rounded down once. Field
  names and units are the same. Existing ledger rows, Redis counters and caps keep their values;
  what was rounded away before is not added to them. Budgets of projects with many small calls rise
  faster than before and can reach their thresholds. The trends forecast, the live cost rate and
  `daily_cost_summary` use the exact cost too. What still counts whole cents per event is listed in
  `docs/ADMINISTRATOR.md`, "Calls under one cent".
- The ROI ratio is worked out from the exact cost, not from whole cents: a feature that cost less than
  one cent had a ratio of 0. `roi_calculations.roi_ratio` could not hold a ratio of 10,000 or more,
  which a feature that cost a few cents reaches (migration 013).
- A budget or live update that Redis refuses is logged. It was dropped without a word.
- A stored chargeback report reads its totals and its models in one query. An event recorded in
  between could be in one and not in the other.
- The README said `compose.yaml` pins the images of the release you pulled. At a release's own tag
  it does not, and the README now says so.

### CI
- **`.github/workflows/release-notes.yml`** keeps the release pages in step with this file: a pull
  request with a new version needs a dated section here (#93).
- Pull requests that change only docs or media skip the builds and tests (#83).
- CodeQL Action v4.39.5 → v4.39.7 (#86), `actions/setup-node` 7.1.0 → 7.2.0 (#71).

### Documentation
- The compose health check in the docs matches the 1.1.8 images, and the media are dated (#92). The
  README infographic is regenerated (#82).
- `docs/SBOM.md` and `docs/agent-economics.cyclonedx.json` regenerated for 1.2.0; the `/health`
  example in `docs/INSTALL.md` reads 1.2.0.

## 1.1.8 — 2026-12-11

Security hardening (loopback by default, a constrained audit-forwarder spool), Express 5 and
Node 26 base images, and the first release built, scanned and signed by the organisation's shared
release workflow.

### Security
- **Audit forwarder: untrusted data on both sides of the spool is constrained** (CodeQL
  `js/http-to-file-access`, `js/file-access-to-http`). Identifier fields that come from API
  requests (`agent_id`, `tool_name`, `task_id`, `target_agent_id`) are bounded to 256 characters
  (a longer value keeps its first 128 characters plus its SHA-256) before they are spooled or
  sent, and a receiver-supplied rejection reason is bounded to 200 characters before it is
  written to `rejected/`. Spool replay no longer follows symlinks or reads a file larger than the
  spool cap, validates every line against the E-2 event schema (a non-conforming line goes to
  `rejected/` as `corrupt_spool_line`) and sends only the 10 wire keys. Delivery now requires an
  `http://` or `https://` ingest URL. `docs/audit-forwarder.md` describes the checks.
- **The API listens on loopback by default** (Code Hardener closure item 5, operator ruling
  "Loopback + TLS docs", 2026-11-29). The API and its WebSocket are clear text and every client
  sends a bearer token, but the server listened on all interfaces and the docs sent remote
  clients to `ws://<host>:8097`. It now binds `127.0.0.1` unless the new `ECONOMICS_BIND_HOST`
  names another address. The value must be an IP address or `localhost`, or the API refuses to
  start. The startup log names the bound address, and a non-loopback address logs a clear-text
  warning. The API image (`Dockerfile`) and `compose.yaml` set `ECONOMICS_BIND_HOST=0.0.0.0`
  inside the container, so published ports keep working; compose still publishes on
  `127.0.0.1` only, and `docs/INSTALL.md`'s `docker run` example now does too
  (`-p 127.0.0.1:8097:8097`).
- **Docs: TLS for remote clients.** `docs/ADMINISTRATOR.md` gains "Network exposure and TLS"
  with Caddy and nginx reverse-proxy examples (`https://`, `wss://`). `docs/HOW-TO-USE.md` no
  longer tells remote clients to use `ws://<host>:8097`. `README.md` and `.env.example` list
  `ECONOMICS_BIND_HOST`.

### Changed
- **Express 4.22.1 → 5.3.0** (#66). Express 5 no longer lets the `/economics` mount absorb an
  extra slash, so `POST /economics//events` (and `//events/`) now gets 404 where Express 4 routed
  it to ingest. The ingest rate limit and auth are unchanged: a spelling that is not ingest goes
  through the per-IP limiter and the auth middleware like any other route, and a new test checks
  that a valid admin token posting to any such spelling records nothing.
- **Runtime dependencies:** `express-rate-limit` 8.6.0 → 8.7.5 (#48), `ioredis` 6.0.0 → 6.1.0
  (#63), `nodemailer` 10.4.0 → 10.6.1 (#45), `pg` 8.22.0 → 8.23.1 (#62), `ws` 8.21.1 → 8.23.1
  (#25, #64). `npm audit --omit=dev` reports 0 vulnerabilities at the root and in
  `src/dashboard` (2026-12-11).
- **Base images: `node:22-alpine` → `node:26-alpine`**, digest-pinned, for the API and
  migrations images (#37) and the dashboard's build stage (#36).
- **`compose.yaml` pulls the published release images by digest** instead of building them
  (#50). It names the 1.1.7 images until the 1.1.8 images are published and repinned.
- Development dependencies: `vitest` 4 → 5.1.2 (#47), `supertest` 7.3.2 (#68), `@types/node`
  22.20.7 (#69), `@types/uuid` 11 (#30), `@types/ws` (#25), `@types/pg` (#62); dashboard
  `vite` 8.4.0 (#35), `@vitejs/plugin-react` (#24), `@types/react` (#46).

### Added
- **`.github/workflows/release.yml`**: a published release builds the `api`, `migrations` and
  `dashboard` images for `linux/amd64` and `linux/arm64`, scans each with trivy (a fixable HIGH
  or CRITICAL fails the release), pushes them to GHCR as
  `bulletproof-agent-economics-{api,dashboard,migrations}`, signs them keyless with cosign and
  attaches an SPDX SBOM and per-image checksums, through the shared `tool-release` workflow (#73).
  A pull request that changes an image's inputs gets a dry run.

### CI
- **Dependabot no longer holds `github/codeql-action/upload-sarif`.** The hold from #23
  existed because `scorecard.yml`'s `analysis` job could not run while the repository was
  private. Since #54 that job runs on `main` with upload-sarif v4.39.3 and passes, so
  Dependabot bumps to the action are tested again.
- CodeQL Action v3 → v4.39.5, pinned by commit (#54 moved to v4.39.3, #67 to v4.39.5);
  `codeql-action` bumps are grouped and `@types/node` is held at Node 22 in Dependabot (#65). `ossf/scorecard-action` 2.5.0 →
  2.6.0 (#40).

### Documentation
- The docs match the code (#51): the audit spool has no volume by default, the current image
  scan, `compose exec`.
- `docs/SBOM.md` and `docs/agent-economics.cyclonedx.json` regenerated for 1.1.8; `/economics/health`
  examples read 1.1.8.

## 1.1.7 — 2026-11-28

A standalone compose install and dev-only dependency updates. No runtime dependency changed.

### Added
- **`compose.yaml`: the standalone install** (#42). It starts Postgres (pgvector pg16) and
  Redis (Valkey), both pinned by digest and kept on the stack's network, runs the
  `migrations` target once, then the API on `127.0.0.1:${ECONOMICS_PORT:-8097}` and, under the
  `dashboard` profile, the dashboard on `127.0.0.1:${DASHBOARD_PORT:-8098}`. No
  `container_name`, so it runs next to other stacks. `.env.example` gains
  `ECONOMICS_DB_PASSWORD` and `ECONOMICS_DASHBOARD_TOKEN` (empty). The README links the
  suite's shared port table.

### Changed
- `tsx` 4.21.0 → 4.23.15 (dev-only, #28).
- README: the repository is public and the suite's v1.0.0 is published (#43); the NotebookLM
  media set is regenerated for the suite's v1.0.0 (#44).

### Security
- **`vitest` 3.2.7 → 4.1.12 at the root** (dev-only), with the `@vitest/*` packages; tinypool
  is removed from the lock file (vitest 4 does not use it). Closes tinypool
  GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr (critical) and @vitest/mocker / vitest
  GHSA-82fw-gwwq-j7x9 and GHSA-qxg6-89mg-rqv8 (moderate), the dev-only risk accepted in
  1.1.4. See [SECURITY.md](SECURITY.md#accepted-dev-only-risk-2026-11-05).
- **CI test command:** vitest 4 removed `poolOptions`, so
  `--poolOptions.forks.singleFork=true` becomes `--maxWorkers=1` in
  `.github/workflows/ci.yml` and `docs/INSTALL.md`. Test totals in CI are unchanged:
  333 passed, 7 skipped.

## 1.1.6 — 2026-11-14

The Low finding assigned to this repository in the 2026-11-13 triage of the 2026-11-10
security review, the missing positive test of the dashboard token proxy, and a
dependency round that moves the dashboard to vite 8 and react 19.

### Behaviour changes that can break an existing setup
- **Logged routing decisions keep only the start of the task description.**
  `routing_signals.task_description` in new `cost_events` rows written by
  `/economics/route` (and by `ModelRouter.overrideRoute`) holds at most 100 characters
  plus `…`. Anything that read the full prompt back from
  `GET /economics/routing/history`, `GET /economics/live` (`recent_events`) or the
  `routing_decision` WebSocket message now gets the shortened text. The dashboard
  Routing Feed already cut the text at 100 characters, so it shows the same thing.
  Rows written before this change are not rewritten: they keep the full text until
  they are deleted.

### Security
- **Triage row 24: `POST /economics/route` stored the raw prompt text** (#22).
  `taskDescription` went into `cost_events.routing_signals` and was broadcast on the
  WebSocket, and `GET /economics/routing/history` and `GET /economics/live` serve the
  stored row to every authenticated reader. `src/router/model-router.ts` now keeps the
  first 100 characters followed by `…` in the stored row and in the `routing_decision`
  broadcast. Routing still reads the whole text, and the HTTP caller still gets its own
  text back in the response. **Not changed:** `POST /economics/events` accepts a
  caller-supplied `routing_signals` object and stores it as sent, and the first 100
  characters of a prompt are still stored and shown.

### Dependencies
- **`nodemailer` 10.2.1 → 10.4.0** (runtime) (#6).
- **Dashboard: `d3` 7.9.0 → 7.9.2** (#15).
- **Dashboard: `vite` 6.4.5 → 8.3.5, `@vitejs/plugin-react` 4.7.0 → 6.1.2, `react` and
  `react-dom` 18.3.x → 19.3.1, `@types/react` and `@types/react-dom` 18.3.x → 19.3.0**
  (#20), taken together because each fails `npm ci` on its own with `ERESOLVE`. vite and
  plugin-react are the newest versions that were at least 14 days old. 102 packages
  leave the dashboard's lock file and 30 enter it. vite 8 no longer depends on esbuild,
  so the `esbuild` entry under `overrides` no longer matches anything; it is left in
  place.
- `npm audit --omit=dev` (root): 0 vulnerabilities on 2026-11-14. The SBOM
  ([docs/SBOM.md](docs/SBOM.md), `docs/agent-economics.cyclonedx.json`) is regenerated:
  81 runtime components, as in 1.1.5.

### CI
- **CI runs on the organisation's self-hosted runner when the repository variable
  `BP_RUNNER_LINUX` is set** (#19), with the GitHub-hosted image as the fallback;
  deleting the variable returns CI to GitHub-hosted runners. Only `runs-on` lines and
  comments change. The analysis jobs (CodeQL, Scorecard) stay GitHub-hosted and are
  skipped while the repository is private.
- **New job `dashboard-proxy`** (#21) on GitHub-hosted `ubuntu-24.04` installs nginx
  with apt and runs the proxy test below with `DASHBOARD_PROXY_TEST_REQUIRED=1`, which
  turns a skip into a failure. The `test` job also collects that file and skips it; that
  skip is not a pass.
- **Dependabot holds `github/codeql-action/upload-sarif`** (#23). The action is used
  only by `scorecard.yml`'s `analysis` job, which is skipped while the repository is
  private, so no run can exercise a bump. Whether Dependabot honours the exact name is
  confirmed only when it next runs and does not reopen the bump.

### Tests
- `src/api/__tests__/dashboard-proxy-token-injection.test.ts` (#21) starts a real nginx
  on the template from `src/dashboard/Dockerfile` in front of a recording HTTP server:
  an allowed `GET /economics/summary` reaches the upstream with the configured token, a
  spoofed `Authorization` header does not survive, and a `POST` gets 403 and never
  reaches the upstream. This is the positive test the 1.1.5 entry listed as missing.
  Not covered: the foreign-`Origin` 403 and the unknown-`Host` 444, the pinned
  `nginxinc/nginx-unprivileged:alpine` image (the test uses the distribution's nginx),
  and a WebSocket upgrade through the proxy.
- `src/router/__tests__/routing-log-description.test.ts` (#22), 6 tests: the stored row
  and the broadcast hold only the first 100 characters.

## 1.1.5 — 2026-11-10

Fixes from the 2026-11-10 security review, CI that covers the compiler and the
dashboard, and a dependency round.

### Behaviour changes that can break an existing setup
- **The dashboard image answers only to its own host names.** nginx serves the names
  in the new `ECONOMICS_DASHBOARD_SERVER_NAME` (default `localhost 127.0.0.1 [::1]`)
  and closes the connection without a reply for any other `Host`. A dashboard reached
  under another name (a LAN address, a DNS name, a reverse proxy that passes its own
  `Host`) stops answering until that name is listed, for example
  `-e ECONOMICS_DASHBOARD_SERVER_NAME="dash.internal"`.
- **The dashboard's `/economics` proxy is read-only.** Only `GET` and `HEAD` pass (a
  WebSocket upgrade is a `GET`); every other method gets 403. The dashboard itself only
  reads. Anything else that sent writes through the dashboard port, relying on the
  token nginx adds, must call the API directly with its own token.
- **The dashboard's `/economics` proxy checks `Origin`.** A request that carries an
  `Origin` header gets 403 unless the host (and port) in it equals the request's
  `Host`. A reverse proxy in front of the dashboard that rewrites `Host` but leaves
  `Origin` alone trips this.
- **The API's WebSocket checks `Origin`.** An upgrade of `/economics/stream` whose
  `Origin` is not on the CORS allowlist (`http://localhost:$DASHBOARD_PORT`,
  `http://localhost:3000`) gets 403 before any credential is read. The list cannot be
  configured beyond `DASHBOARD_PORT`. Clients that send no `Origin` (scripts, services)
  are unaffected and still have to authenticate. A browser page on any other origin
  that connected straight to the API's WebSocket is now refused; connect through the
  dashboard image's proxy, which checks the origin itself and does not forward it.
- **ioredis 6 negotiates RESP3 by default** (ioredis 5 used RESP2). See Dependencies
  for what was and was not checked. A Redis Cluster, Sentinel, or a TLS/ACL proxy in
  front of `REDIS_URL` should be smoke-tested before upgrading.

### Security
Findings from the 2026-11-10 organisation security review.

- **WebSocket upgrades check `Origin`.** WebSockets are not covered by CORS, so a web
  page on any site could open `/economics/stream` through a proxy that adds the
  `Authorization` header (the dashboard image's nginx does) and read live cost events.
  `WebSocketManager` now refuses an `Origin` outside the allowlist with 403. The REST
  CORS configuration and this check read one list, `config.allowedOrigins`; the CORS
  origins themselves are unchanged.
- **The dashboard's token-injecting proxy is limited** (`src/dashboard/Dockerfile`):
  `GET`/`HEAD` only, same-host `Origin`, and a `server_name` restriction with a default
  server that drops unknown hosts, which stops a DNS-rebinding page from reaching the
  proxy. `Origin` is not forwarded to the API. **Verified only in part:** the nginx
  configuration validates and refused requests were probed, but an allowed request
  reaching the API with the token injected was not confirmed end to end, and no
  automated test covers the nginx configuration.
- **Install guide publishes the dashboard on loopback** (`-p 127.0.0.1:8080:8080`) and
  explains why: whoever can reach the port needs no credential of their own.

### Dependencies
- **`ioredis` 5.10.1 → 6.0.0** (runtime, major). Requires Node 20+ (this package
  requires 22+) and uses RESP3 by default. The test suite mocks Redis, so a probe with
  the client options of `src/redis.ts` ran every command shape the service uses against
  real servers: on Redis 7 the replies of 5.10.1 and 6.0.0 were identical, and on
  Redis 5 (no RESP3) 6.0.0 still connected and returned identical replies. **Not
  tested:** Redis Cluster, Sentinel, a TLS/ACL-proxied managed Redis.
  `lodash.defaults`, `lodash.isarguments` and `redis-parser` leave the runtime tree;
  `@ioredis/commands` moves 1.5.1 → 2.0.0 and `cluster-key-slot` 1.1.2 → 1.1.1.
- **`helmet` 8.1.0 → 8.3.0** and **`uuid` 14.0.1 → 14.0.3** (runtime).
- **`typescript` 5.9.3 → 7.0.2** (dev/build only, root and `src/dashboard`). TypeScript
  7 is the native compiler and installs a per-platform `@typescript/typescript-*`
  package. `tsc --noEmit` and the `tsc` build pass on Node 22 for the root package, and
  `tsc --noEmit` and `vite build` pass for the dashboard; CI now runs all four. The
  review on the upgrade reported the 51 emitted `.js` files byte-identical to the
  5.9.3 output, with two `.d.ts` files differing only in quote style; that comparison
  was not repeated for this release.
- **GitHub Actions:** `actions/checkout` 4.4.0 → 7.0.1, `actions/setup-node` 4.4.0 →
  7.1.0, `ossf/scorecard-action` 2.4.0 → 2.5.0, all pinned by commit SHA.
- `npm audit --omit=dev` (root) and `npm audit` (dashboard): 0 vulnerabilities on
  2026-11-10. The SBOM ([docs/SBOM.md](docs/SBOM.md),
  `docs/agent-economics.cyclonedx.json`) is regenerated: 81 runtime components, was 84.

### CI
- **CI typechecks and builds, and covers the dashboard.** Until now the workflow ran
  only the root `npm ci` and vitest, which transpiles with esbuild and never
  type-checks, and nothing installed or built `src/dashboard`. Two Dependabot pull
  requests for the dashboard showed green while `npm ci` in `src/dashboard` failed with
  `ERESOLVE`. The `test` job now also runs `npm run typecheck` and `npm run build`; a
  new `dashboard` job runs `npm ci`, `npm run typecheck` and `npm run build` in
  `src/dashboard` (it has no test suite). Both use Node 22, as the Dockerfiles do, and
  have a 15-minute timeout. `src/dashboard/package.json` gains the `typecheck` script
  (`tsc --noEmit`). Still not in CI: the Docker image builds, and a typecheck of the
  root test files (`tsconfig.json` excludes `**/__tests__/**`).
- **CodeQL no longer fails where code scanning is unavailable.** A `gate` job asks the
  API whether the repository is private; while it is (and the repository variable
  `CODEQL_ON_PRIVATE` is not `true`) the analysis is skipped, not failed. **CodeQL
  therefore does not analyse this repository at the moment**; it starts by itself when
  the repository is public.
- **OpenSSF Scorecard: action v2.5.0 and the same gate** (`SCORECARD_ON_PRIVATE`).
  v2.4.0 pulled its image from gcr.io, which no longer serves it (the known issue
  listed under 1.1.4); from v2.4.3 the image comes from ghcr.io. The workflow is green
  again because the gate skips the analysis; **v2.5.0 itself has not yet run in this
  repository.**

### Docs
- Repository links point at the `BulletproofSoftwareAI` organisation.

### Accepted risk
- **vitest 3.2.7 at the root stays**, unchanged from 1.1.4 (dev-only; 1 moderate and 2
  critical advisories in `npm audit`, 0 with `--omit=dev`). The acceptance still expires
  on 2026-11-16. See [SECURITY.md](SECURITY.md#accepted-dev-only-risk-2026-11-05).

### Tests
- `src/api/__tests__/ws-origin-check.test.ts`, a real HTTP server and a real `ws`
  client: a foreign `Origin` is refused with and without a valid token, an `Origin`
  that only shares a prefix with an allowed one is refused, every allowlisted `Origin`
  is accepted, and a client without `Origin` is accepted with a token and gets 401
  without one.

## 1.1.4 — 2026-11-05

Known issue found after release:

- **OpenSSF Scorecard does not run.** Pulling `gcr.io/openssf/scorecard-action:v2.4.0` fails with a registry billing error on the OpenSSF side ("This API method requires billing to be enabled"), so the Scorecard workflow ends red. Nothing in this repository is involved.

Dependency round: dev/build-only advisories.

### Security
- **Dashboard build lock** (`src/dashboard/package-lock.json`, lockfile only, via
  `npm audit fix --package-lock-only --before=2026-10-22`, no `--force`): `vite` 6.4.3 →
  6.4.5 (high: launch-editor GHSA-698v-4r3x-3vcv, GHSA-r825-w8mm-5pxw,
  GHSA-587h-7wmj-h5pm; Vite GHSA-9jrq-w75r-8gcw, GHSA-rq7h-c2jc-7f22), `nanoid` 3.3.16 →
  3.3.20 (high, GHSA-2v37-7h3g-55p8), `source-map-js` 1.2.1 → 1.2.2 (high,
  GHSA-68fv-2mgg-jv7q), `browserslist` 4.28.4 → 4.29.4 (high, GHSA-c83g-rgw3-j3cx,
  GHSA-73wf-gq98-2v4g), `baseline-browser-mapping` 2.10.40 → 2.11.30 (moderate,
  GHSA-w5vr-8v7q-w6rv), with `caniuse-lite`, `electron-to-chromium`, `node-releases` and
  `update-browserslist-db` moved alongside. All are dashboard devDependencies (the image
  serves the built static files). Every version taken was published at least 14 days
  earlier. Dashboard `npm audit`: 5 (1 moderate, 4 high) → 0; `npx tsc --noEmit` and
  `vite build` pass.

### Accepted risk
- **vitest 3.2.7 at the root stays** (tinypool critical GHSA-5gmw-xhrv-c9v3 /
  GHSA-85c8-ppgw-ccpr; @vitest/mocker moderate GHSA-82fw-gwwq-j7x9 /
  GHSA-qxg6-89mg-rqv8; dev-only, `npm audit --omit=dev` is 0). Every fix is a vitest
  major. vitest 4.1.12 breaks the CI test command (`--poolOptions` was removed) and 13
  tests under its equivalent flags, and every vitest 4 or 5 release needs the same port.
  The acceptance expires on 2026-11-16. Reason and scope in [SECURITY.md](SECURITY.md#accepted-dev-only-risk-2026-11-05).

## 1.1.3 — 2026-11-04

Fix round 3 after an independent re-verify of 1.1.2.

### Fixed
- **Every cost above 2,147,483,647 cents is a 400.** 1.1.2 promised that, but
  `computeCostMicroCents` runs before the cost_cents check and threw a plain
  `Error` once the micro-cent total passed 2^53-1, which `POST /economics/events`
  answered with 500. With built-in prices that was `veo` from 225,179,982 units,
  a count the route accepts. It now throws `CostOutOfRangeError` (a
  `RangeError`), so the route answers 400 with the reason; as before, no row is
  written and no Redis spend is counted. `CostOutOfRangeError` is now defined in
  `src/metering/cost-calculator.ts` and still exported from `metering-engine.ts`.

### Corrected
- The 1.1.2 entry below ("an event whose computed cost exceeds 2,147,483,647
  cents is a 400") was true only up to 2^53-1 micro-cents; from 1.1.3 it holds
  for any cost.

### Tests
- `src/api/routes/__tests__/cost-out-of-range.test.ts`, through the real
  engine and route: exactly 2,147,483,647 cents is stored, exactly
  2,147,483,648 cents is a 400; veo at 53,687,091 / 53,687,092 / 225,179,981 /
  225,179,982 / 300,000,000 / 2,147,483,647 units; every count at its maximum;
  and a `Number.MAX_SAFE_INTEGER` count.

## 1.1.2 — 2026-11-04

Fix round 2 after an independent re-verify of 1.1.1.

### Fixed
- **A refused event no longer counts toward budget spend.** `recordCostEvent`
  ran the `cost_events` INSERT and the Redis update in parallel, so when
  Postgres refused the row (for example a count beyond the `INTEGER` columns)
  the project's monthly spend, the agent/session spend and the anomaly baseline
  still counted it. The INSERT now runs first; the anomaly check, Redis update,
  audit emit and `cost_event` broadcast run only after it succeeded.
- **Counts are bounded by the `INTEGER` columns.** `POST /economics/events`
  accepted any safe integer for `input_tokens`, `output_tokens`,
  `cache_read_tokens` and `latency_ms`; 2147483648 reached metering and failed
  the INSERT with 500. Values above 2,147,483,647 are now a 400 before
  metering, and an event whose computed cost exceeds 2,147,483,647 cents is a
  400 (`CostOutOfRangeError`) before anything is written.

### Tests
- The production WebSocket path is covered: `startServer()` passes the project
  and agent id to `WebSocketManager.broadcast`, and `anomaly_alert` carries the
  agent id (two lines no test caught before).

### Documentation
- `package.json` and the CycloneDX SBOM describe budget *monitoring*, not
  enforcement. docs/SBOM.md no longer lists Qdrant and Ollama as optional
  integrations (only unused cache code reads their URLs). ADMINISTRATOR and
  HOW-TO-USE state the count and cost bounds and the INSERT-first order.

## 1.1.1 — 2026-11-04

Fixes from a release claim audit, plus documentation corrected to what the
service does.

### Fixed
- **Event Router emission authenticates.** bulletproof-event-router 1.1+
  refuses `POST /events` without its shared token, and the emitter sent none,
  so every `cost.recorded` event was refused and the refusal swallowed. Set
  `EVENT_ROUTER_TOKEN`; it is sent as `Authorization: Bearer`. Without a token
  nothing is sent (one warning at the first cost event). An empty
  `EVENT_ROUTER_URL` now switches emission off. Refused or failed emissions are
  logged (at most once a minute) instead of silently dropped.
- **Chargeback CSV export quotes every cell** and prefixes cells starting with
  `=`, `+`, `-`, `@`, tab or CR with `'`. Commas, quotes or newlines in
  `agent_id` / `project_id` / `model` used to shift columns, and a leading `=`
  was a spreadsheet formula.
- **Project budget spend resets each month.** The Redis spend counter was one
  lifetime key with no TTL, so a capped project stayed over budget forever.
  Spend is now kept per calendar month (UTC) with a TTL. On upgrade the current
  month's counter starts empty.
- **`POST /economics/events` refuses malformed numbers with 400.** Token counts
  and `latency_ms` must be non-negative integers. A NaN latency used to update
  Redis spend and the anomaly baseline, then fail the INSERT with 500.
  `PUT /projects/:id/budget` refuses a fractional `cap_cents` with 400 (was 500).
- **Route rate limiters no longer share one counter**: budget `PUT`s used up the
  routing-override limit.
- **`GET /economics/anomalies` uses `ANOMALY_MULTIPLIER_THRESHOLD` and
  `ANOMALY_BASELINE_WINDOW_DAYS`** (it hard-coded 10× and 7 days), compares
  with `>=`, and never flags an agent with no baseline or a zero average, like
  the live detector.
- **`events_per_minute` on `/economics/live` counts the current minute.** It
  read a counter that only ever grew.
- **WebSocket**: `cost_event` is now broadcast for each recorded event (the
  dashboard Alert Feed waited for it and nothing sent it), `routing_decision`
  for each `/economics/route` call, and broadcasts carry the project / agent id
  so `subscribe` filters apply.
- Library code the service does not run: the webhook alert channel refuses to
  send with an empty `ALERT_WEBHOOK_SECRET` (an empty-key HMAC is forgeable),
  and the email channel HTML-escapes alert text.
- `route.test.ts` no longer connects to a Postgres on the default URL.
- Dashboard `tsc` passes (`vite/client` types).

### Documentation
- Budget "enforcement" is documented as what it is: advisory monitoring of a
  monthly project cap. Alert delivery, per-project thresholds, budget periods
  and inheritance, per-agent caps, auto-downgrade, routing overrides that take
  effect, ROI and the token-optimizer caches are listed under
  [Not implemented](docs/ADMINISTRATOR.md#not-implemented).
- `QDRANT_URL`, `OLLAMA_URL`, `ALERT_*` and `ROI_*` are documented as read only
  by unused library code; the dead `sqliteBusyTimeoutMs` setting is removed.
- Corrected: the ingest example's cost (5 cents, not 81), the tier rule, the
  trends projection, the 429 bodies of the two admin limiters, the dashboard
  `docker run` (it needs a shared network and an API container named
  `economics-api`, and a long-lived viewer token), the test prerequisites, and
  the pricing-date claim. `media/system-overview.md` is corrected and says the
  deck and video still carry the old claims.
- Removed internal references from comments and the "Confidential" footer from
  the scan report PDF. Dependabot also watches the dashboard, Docker base
  images and GitHub Actions.

## 1.1.0 — 2026-10-29

### Added
- **Governance audit forwarder over HTTP** (REQ-OBS-005). Audit events go to a
  separate audit-ingest receiver with HMAC request signing, at-least-once
  delivery, an on-disk JSONL spool with replay and backoff, and a `rejected/`
  area for permanently refused events. Every production emitter (metering,
  budget, anomaly, token optimizer, model router) shares one bridge.
  **Off by default** — set `AUDIT_FORWARDER_ENABLED=true`. See
  [docs/audit-forwarder.md](docs/audit-forwarder.md).
- `GET /economics/health` now includes an `audit_forwarder` status block and
  reports the real package version.
- **Data-driven pricing table.** `ECONOMICS_PRICING_FILE` (JSON) can change
  any built-in price and add tiers for models this project does not ship.
  `PRICING_<TIER>_*` env overrides now work for any tier. The table is
  validated at startup. See [docs/PRICING.md](docs/PRICING.md) and
  [pricing.example.json](pricing.example.json).
- `POST /economics/events` and `POST /economics/routing/override` accept any
  tier in the loaded pricing table, and still return 400 for a tier the table
  does not know (now covered by route tests).
- **Cost-event ingest has its own rate limit.** `POST /economics/events` is no
  longer counted in the per-IP `/economics` limit (`RATE_LIMIT_PER_MINUTE`,
  120/min), which all local agents share and which could drop cost events
  with 429 under normal load. Ingest is limited per verified token subject
  instead: `RATE_LIMIT_INGEST_PER_MINUTE`, default 1200/min, checked after
  authentication. Refused ingest requests (401/403) are limited per client
  IP (`RATE_LIMIT_PER_MINUTE`, 120/min, counting only refusals), so a flood of
  missing, bad or viewer tokens gets 429. The token is checked first, so a
  request with a valid admin token is never counted by, or blocked by, that
  per-IP limit: one agent with a stale token cannot block the others on the
  same address. Refused requests are answered without reading or parsing the
  body, and the ingest body limit is 64 KB (other routes keep 1 MB). Every
  other route keeps the per-IP limit.
- Migration `010_open_routed_tier.sql`: `cost_events.routed_tier` is checked
  by name format instead of a fixed 13-tier allowlist.

### Changed (security)
- **Auth fails closed without a JWT secret.** Previously, with
  `ECONOMICS_JWT_SECRET` unset and `NODE_ENV` not `production` (including an
  unset `NODE_ENV`), HTTP requests ran as a dev admin and every WebSocket
  client got an admin identity. Now both refuse. A development-only bypass,
  `ECONOMICS_AUTH_DEV_BYPASS=true`, is ignored in production, and grants a
  read-only **viewer** over HTTP and the WebSocket, never admin: admin-only
  routes (budget changes, routing overrides, anomaly resolution, event
  ingest) return 403 under it.
- With `NODE_ENV=production` the API refuses to start without a JWT secret,
  and `DATABASE_URL` is required (no fallback).
- The API Docker image sets `NODE_ENV=production`.
- API, migrations and dashboard-build images move from `node:20-alpine`
  (end of life) to `node:22-alpine` (Node 22 LTS), still digest-pinned. This
  matches `package.json` `engines.node >= 22`; the image build no longer
  prints `EBADENGINE`.
- The api and migrations runtime images no longer contain a package
  manager: npm, npx, corepack and yarn from the node base image are removed
  (npm's own dependencies carried 11 HIGH findings), and OS packages are
  upgraded at build. The dashboard image moves to a current
  `nginx-unprivileged` digest and runs `apk upgrade`. All three images now
  scan with 0 critical / 0 high ([docs/SECURITY-ACCEPTED-RISK.md](docs/SECURITY-ACCEPTED-RISK.md)).
  If you exec into a container to run `npm`, use a build stage instead.
- The development `DATABASE_URL` fallback no longer embeds a username and
  password (`postgresql://localhost:5432/agent_economics`; libpq `PGUSER` /
  `PGPASSWORD` apply).
- Runtime dependencies upgraded to clear every `npm audit --omit=dev`
  finding (was 1 critical, 3 high, 2 moderate; now 0): `express`
  transitives `proxy-addr` 2.0.8, `body-parser` 1.20.9, `qs` 6.17.0; `ip-address`
  10.7.5 (via `express-rate-limit`), `nodemailer` 9 → 10.2.1 (ships its own
  types; `@types/nodemailer` removed), `zod` 3 → 4.6.7. Pricing-file
  validation messages now use zod 4 wording.
- **Every spelling of the ingest path gets the ingest limits.** One predicate
  now decides both "skip the per-IP limit" and "go through the token gate",
  and the events router is reachable only behind that gate. Before, a
  request to `POST /economics//events` (double slash) skipped the per-IP
  limit and the token gate, and was refused 403 with no rate limit at all.
  `/economics/events/`, `/Economics/events` and `//events` now behave exactly
  like the canonical path (a valid admin token is accepted and not counted
  per IP). Spellings Express does not route to ingest (`///events`, encoded
  `%2F` or `%65`) get the per-IP limit, or 404 before any work.
- **The per-IP limit runs before any body parsing, on every path.** The 1 MB
  JSON parser used to run ahead of any limit on paths outside `/economics`
  (`POST /nope`, `//economics/events`, `/economics%2Fevents`), so each
  unauthenticated request cost a full 1 MB parse with no limit. The per-IP
  limiter (`RATE_LIMIT_PER_MINUTE`) now counts every request except
  cost-event ingest, and the 1 MB parser is mounted on `/economics` only,
  behind it: unknown paths outside `/economics` are never parsed and get 404,
  then 429 once the address is over budget. They share the address's
  `/economics` bucket. Ingest limits are unchanged.
- `docker build` contexts now exclude `.git`, `node_modules`, `dist`, every
  `.env*` file, coverage and test output, local databases and logs, and
  scratch/worktree directories (new `.dockerignore` at the root and in
  `src/dashboard`). The dashboard build stage copies its whole context, so a
  local `.env` could previously reach that stage.
- Kept from 1.0.x: `GET /projects/:id/budget` lists columns explicitly so
  `webhook_secret` / `slack_webhook_url` are never returned; strict CSP and
  `/economics` rate limiting (`RATE_LIMIT_PER_MINUTE`, default 120).

### Removed
- The SQLite governance audit bus (`AUDIT_DB_PATH`) and the `better-sqlite3`
  dependency. The images no longer install a C++ toolchain.

### Upgrading from 1.0.x
1. Run migrations (`npm run migrate`, or the `migrations` image) — adds 010.
2. If you ran without `ECONOMICS_JWT_SECRET` in development, set it, or set
   `ECONOMICS_AUTH_DEV_BYPASS=true` for local development only.
3. If you relied on the default `DATABASE_URL` credentials, set
   `DATABASE_URL` (or `PGUSER`/`PGPASSWORD`) explicitly.
4. `AUDIT_DB_PATH` is ignored. To keep sending audit events, run an
   audit-ingest receiver and set `AUDIT_FORWARDER_ENABLED=true`,
   `GOVERNANCE_AUDIT_INGEST_URL`, `GOVERNANCE_AUDIT_INGEST_HMAC_SECRET`.
   Mount a volume at `/var/lib/economics-audit` for the spool. An existing
   volume created by an image that ran as root must be made writable by the
   `node` user (UID 1000).
5. Existing `PRICING_<TIER>_*` variables keep working.
6. If you raised `RATE_LIMIT_PER_MINUTE` only so that event ingest would not
   hit 429, you can lower it again; tune ingest with
   `RATE_LIMIT_INGEST_PER_MINUTE` instead. `RATE_LIMIT_PER_MINUTE` also caps
   refused ingest requests (401/403) per address.
7. `POST /economics/events` now answers 413 for bodies over 64 KB. Cost events
   are a few hundred bytes; a client that batches or pads events must stay
   under that.

### Docs
- `POST /economics/route` was documented as needing no token; it has always
  required one. Docs now say it takes any role, viewer included, by design
  (an advisory lookup; forcing a tier stays admin-only on
  `/routing/override`), and a test pins that role contract.
- `docs/SBOM.md` and `docs/agent-economics.cyclonedx.json` regenerated for
  1.1.0 with `npm sbom` (CycloneDX 1.5, 84 runtime components, all permissive
  licenses). The previous file was a 1.0.x Trivy export that still listed
  `better-sqlite3`.

## 1.0.0 — 2026-07

Initial public release: metering, budget enforcement, model routing,
chargeback/ROI, anomaly detection, dashboard.
