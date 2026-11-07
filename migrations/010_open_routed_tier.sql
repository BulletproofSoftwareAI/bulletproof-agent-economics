-- =============================================================================
-- Migration 010: routed_tier is validated by the pricing table, not the schema
-- =============================================================================
-- Until now cost_events.routed_tier carried a CHECK allowlist of the 13
-- built-in tiers (migration 007). The pricing table is now data-driven
-- (ECONOMICS_PRICING_FILE, docs/PRICING.md): an operator can add tiers for the
-- models they actually run, and the API accepts any tier present in the
-- loaded table. A fixed SQL allowlist would reject those inserts.
--
-- The API remains the gate (POST /economics/events and
-- /economics/routing/override return 400 for a tier not in the table). The
-- database keeps a shape check so a bad writer cannot store arbitrary text.
-- Widening only: every row valid under 007 stays valid. Idempotent.
-- =============================================================================

ALTER TABLE cost_events
    DROP CONSTRAINT IF EXISTS cost_events_routed_tier_check;

ALTER TABLE cost_events
    ADD CONSTRAINT cost_events_routed_tier_check
    CHECK (routed_tier ~ '^[a-z0-9][a-z0-9._-]{0,49}$');
