-- =============================================================================
-- Migration 014: cost_ledger months begin at midnight UTC
-- =============================================================================
-- The month of a ledger row was that of the database session's time zone. It is
-- now the month of the event in UTC, like the spend in Redis. In a database whose
-- time zone is UTC (compose.yaml) this changes nothing. In another one, the start
-- of each existing month moves to midnight UTC of the same month, so the running
-- month goes on in its row. The figures stay as they are.
-- =============================================================================

UPDATE cost_ledger
SET period_start = period_start::timestamp AT TIME ZONE 'UTC'
WHERE period_start = date_trunc('month', period_start)
  AND period_start <> date_trunc('month', period_start, 'UTC');
