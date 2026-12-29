-- =============================================================================
-- Migration 013: roi_calculations.roi_ratio holds the ratio of a small AI cost
-- =============================================================================
-- NUMERIC(8,4) ends at 9999.9999. A feature whose calls cost one cent in all, now
-- that calls under one cent are added up, has a ratio of 60000 for one story
-- point at the default rates, and could not be stored. Four decimals as before;
-- the new range covers every BIGINT manual cost over one cent. Existing values
-- stay as they are.
-- =============================================================================

ALTER TABLE roi_calculations ALTER COLUMN roi_ratio TYPE NUMERIC(23,4);
