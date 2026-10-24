-- ============================================================================
-- 039 — Supplier Optional Fields and GRN Line QC Required
--
-- 1. Adds optional GST Return Type, Account Group, and Quality Person details
--    to the suppliers table.
-- 2. Adds optional qc_required flag to grn_lines.
-- ============================================================================

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS gst_return_type TEXT,
  ADD COLUMN IF NOT EXISTS account_group TEXT,
  ADD COLUMN IF NOT EXISTS quality_person_name TEXT,
  ADD COLUMN IF NOT EXISTS quality_person_mobile TEXT,
  ADD COLUMN IF NOT EXISTS quality_person_email TEXT;

ALTER TABLE suppliers
  ALTER COLUMN gst_return_type DROP NOT NULL,
  ALTER COLUMN account_group DROP NOT NULL,
  ALTER COLUMN quality_person_name DROP NOT NULL,
  ALTER COLUMN quality_person_mobile DROP NOT NULL,
  ALTER COLUMN quality_person_email DROP NOT NULL;

ALTER TABLE grn_lines
  ADD COLUMN IF NOT EXISTS qc_required BOOLEAN;

-- Drop nonneg check on items to allow inventory physical count reconciliation
-- of negative book balances (e.g. -0.05 live stock reconciled to 0.00).
ALTER TABLE items DROP CONSTRAINT IF EXISTS chk_items_live_stock_nonneg;

