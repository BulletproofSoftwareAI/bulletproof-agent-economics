-- =============================================================================
-- Migration 013: roi_calculations.roi_ratio holds the ratio of a small AI cost
-- =============================================================================
-- NUMERIC(8,4) ends at 9999.9999. The ratio is now worked out from the exact
-- cost, and a feature with one call of 0.255 cents has a ratio of 235294.1176
-- for one story point at the default rates. Four decimals as before; the new
-- range covers every BIGINT manual cost over one micro-cent. Existing values
-- stay as they are.
-- =============================================================================

ALTER TABLE roi_calculations ALTER COLUMN roi_ratio TYPE NUMERIC(29,4);
