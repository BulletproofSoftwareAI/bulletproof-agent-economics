-- ---------------------------------------------------------------------------
-- Migration 009: cost_microcents — stop silently discarding sub-cent spend
--
-- WHY
--   cost_events.cost_cents is INTEGER, and computeCostCents() divides with
--   BigInt (`totalMicroCents / BigInt(1_000_000)`), which TRUNCATES. Every event
--   costing less than one cent therefore recorded 0 and the money vanished.
--
--   Example workloads that priced to 0 before this migration:
--     claude-haiku-4-5   750 in + 360 out  = 0.255 cents per event -> 0
--     eleven_v3          650 chars         = 0.195 cents per event -> 0
--   Real events carrying real token counts were pricing to exactly $0.00.
--
-- APPROACH
--   ADDITIVE. cost_cents keeps its existing meaning and value so every current
--   reader, view and dashboard keeps working unchanged. cost_microcents carries
--   the exact figure; aggregates should sum THIS column and divide once at the
--   end, which is what makes many sub-cent events add up correctly.
--
--   Backfill uses cost_cents * 1_000_000. That is the best available value and
--   is exact for every row whose true cost was >= 1 cent; rows that were
--   truncated to 0 are NOT recoverable (the token counts survive, but the
--   pricing table has since changed, so recomputing them would invent history).
--   Those rows stay 0 and remain understated. Only new events are exact.
-- ---------------------------------------------------------------------------

ALTER TABLE cost_events
    ADD COLUMN IF NOT EXISTS cost_microcents BIGINT NOT NULL DEFAULT 0
    CHECK (cost_microcents >= 0);

UPDATE cost_events
   SET cost_microcents = cost_cents::BIGINT * 1000000
 WHERE cost_microcents = 0
   AND cost_cents > 0;

COMMENT ON COLUMN cost_events.cost_microcents IS
    'Exact cost in micro-cents (1 cent = 1,000,000). Authoritative. cost_cents is the floored legacy value kept for backward compatibility; sum THIS column for aggregates.';

CREATE INDEX IF NOT EXISTS idx_cost_events_microcents
    ON cost_events (created_at DESC)
    WHERE cost_microcents > 0;
