-- =============================================================================
-- Migration 011: cost_ledger carries the part of a cent it has not counted yet
-- =============================================================================
-- Until now each event was floored to whole cents before it was added to
-- total_cost_cents and budget_spent_cents, so many calls under one cent added
-- up to 0. The exact figure per event is in cost_events.cost_microcents
-- (migration 009).
--
-- ADDITIVE. total_cost_cents and budget_spent_cents stay in cents, and rows
-- written before this migration keep their values. The new column holds what is
-- left over in micro-cents (1 cent = 1,000,000), always less than one cent:
-- each event is added to it, and every full cent moves to the two totals.
-- Older rows start at 0, so what they lost before is not made up for.
-- =============================================================================

ALTER TABLE cost_ledger
    ADD COLUMN IF NOT EXISTS cost_rest_microcents INTEGER NOT NULL DEFAULT 0
    CHECK (cost_rest_microcents >= 0 AND cost_rest_microcents < 1000000);

COMMENT ON COLUMN cost_ledger.cost_rest_microcents IS
    'Micro-cents (1 cent = 1,000,000) spent but not yet a full cent in total_cost_cents and budget_spent_cents.';
