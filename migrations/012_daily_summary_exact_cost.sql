-- =============================================================================
-- Migration 012: daily_cost_summary from the exact cost
-- =============================================================================
-- The view of migration 006 added up cost_cents, which is rounded down for each
-- event, so many calls under one cent added up to 0. It now adds up
-- cost_microcents and rounds down once. The columns there were keep their names,
-- types and units; total_cost_microcents is new, for adding rows up.
--
-- A materialized view cannot be altered, so it is made again, and filled as of
-- now. Grants on it and indexes added to it are lost. If another view is built on
-- it, this migration stops with an error and changes nothing: drop that view, run
-- the migrations, and make it again.
-- =============================================================================

DROP MATERIALIZED VIEW IF EXISTS daily_cost_summary;

CREATE MATERIALIZED VIEW daily_cost_summary AS
SELECT
    date_trunc('day', created_at) AS day,
    project_id,
    agent_id,
    model,
    event_type,
    COUNT(*)                  AS event_count,
    div(SUM(cost_microcents), 1000000)::bigint AS total_cost_cents,
    SUM(input_tokens)         AS total_input_tokens,
    SUM(output_tokens)        AS total_output_tokens,
    SUM(cache_read_tokens)    AS total_cache_read_tokens,
    AVG(latency_ms)           AS avg_latency_ms,
    SUM(cost_microcents)      AS total_cost_microcents
FROM cost_events
GROUP BY 1, 2, 3, 4, 5;

CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_summary_pk ON daily_cost_summary (
    day, project_id, agent_id, model, event_type
);
