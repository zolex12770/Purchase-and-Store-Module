-- ============================================================================
-- 037 — GRN: Label-wise quantity allocation (custom distribution per label)
--
-- Additive: adds label_allocations JSONB to grn_lines.
-- NULL indicates standard equal distribution across label_count (distributeQty).
-- When configured, stores an array of quantity strings e.g. ["20.0000", "20.0000", ...].
-- ============================================================================

ALTER TABLE grn_lines
  ADD COLUMN IF NOT EXISTS label_allocations JSONB DEFAULT NULL;
