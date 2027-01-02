-- =============================================================================
-- Migration 014: limits per agent, and alerts that are sent once
-- =============================================================================
-- budget_configs (scope_type 'agent') holds the monthly limit of an agent.
-- `enabled` switches a limit off without deleting its row.
--
-- agent_cost_reservations holds the estimated cost of a call an agent asked for
-- and has not reported yet. It counts against the limit until the call's cost
-- event settles it or it expires.
--
-- budget_alerts holds one row per alert. The primary key is what makes an alert
-- go out once per threshold and month, also with several requests at a time. The
-- cap is part of it: a changed cap has new thresholds.
--
-- The materialized view daily_cost_summary is dropped: nothing in this service
-- read it. It held no figure of its own, all of them are in cost_events. If
-- another view is built on it, this migration stops with an error: drop that
-- view and run the migrations again.
--
-- No other table, column or row is removed.
-- =============================================================================

ALTER TABLE budget_configs ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS agent_cost_reservations (
    reservation_id      UUID PRIMARY KEY,
    agent_id            VARCHAR(100) NOT NULL,
    reserved_microcents BIGINT NOT NULL CHECK (reserved_microcents >= 0),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at          TIMESTAMPTZ NOT NULL,
    settled_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_reservations_open ON agent_cost_reservations (agent_id, expires_at)
    WHERE settled_at IS NULL;

CREATE TABLE IF NOT EXISTS budget_alerts (
    scope_type      VARCHAR(20) NOT NULL CHECK (scope_type IN ('project', 'agent')),
    scope_id        VARCHAR(100) NOT NULL,
    period          CHAR(7) NOT NULL,           -- YYYY-MM
    cap_cents       BIGINT NOT NULL,
    threshold_pct   INTEGER NOT NULL,
    spent_cents     BIGINT NOT NULL,            -- when the alert was sent
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_type, scope_id, period, cap_cents, threshold_pct)
);

DROP MATERIALIZED VIEW IF EXISTS daily_cost_summary;
