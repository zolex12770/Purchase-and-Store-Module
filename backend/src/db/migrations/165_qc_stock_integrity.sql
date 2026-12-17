-- ============================================================================
-- 165 — QC Stock Integrity & Breakdown Synchronization
--       Ensures ONLY QC-accepted valid inward contributes to usable Live Stock,
--       adds explicit REWORK status support, supplier return (RTV) tracking,
--       sheet GRN_INWARD QC exclusion columns, and historical reconciliation audit log.
--       Reversible via deploy/windows/rollback-165.sql.
-- ============================================================================

-- 1. Support explicit REWORK status in qc_inspections & grn_headers ----------
ALTER TABLE qc_inspections DROP CONSTRAINT IF EXISTS chk_qc_status;
ALTER TABLE qc_inspections ADD CONSTRAINT chk_qc_status CHECK (
  status IN (
    'PENDING_QC', 'QC_IN_PROGRESS', 'QC_PASSED', 'ACCEPTED_WITH_DEVIATION',
    'QC_FAILED', 'ON_HOLD', 'REWORK', 'CANCELLED'
  )
);

ALTER TABLE grn_headers DROP CONSTRAINT IF EXISTS chk_grn_qc_status;
ALTER TABLE grn_headers ADD CONSTRAINT chk_grn_qc_status CHECK (
  qc_status IN (
    'NOT_APPLICABLE', 'PENDING_QC', 'QC_IN_PROGRESS', 'QC_PASSED', 'QC_FAILED',
    'ACCEPTED_WITH_DEVIATION', 'ON_HOLD', 'REWORK', 'CANCELLED'
  )
);

-- 2. Extend stock_ledger txn_type for audit correction & RTV -----------------
ALTER TABLE stock_ledger DROP CONSTRAINT IF EXISTS chk_stock_ledger_type;
ALTER TABLE stock_ledger ADD CONSTRAINT chk_stock_ledger_type CHECK (
  txn_type IN (
    'GRN_INWARD', 'GRN_REVERSAL',
    'REQUISITION_ISSUE', 'REQUISITION_REVERSAL',
    'DIRECT_ISSUE', 'DIRECT_ISSUE_REVERSAL',
    'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT_REVERSAL',
    'INVENTORY_IN', 'INVENTORY_OUT', 'INVENTORY_ADJUST', 'INVENTORY_REVERSAL',
    'SHEET_SYNC', 'STOCK_ALIGNMENT',
    'NRGP_OUTWARD', 'NRGP_REVERSAL',
    'LOSS_DESTRUCTION', 'LOSS_DESTRUCTION_REVERSAL',
    'QC_REJECTION_CORRECTION', 'SUPPLIER_RETURN'
  )
);

-- 3. Supplier return (RTV) & rework tracking on qc_inspections ---------------
ALTER TABLE qc_inspections
  ADD COLUMN IF NOT EXISTS returned_to_vendor_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rtv_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rtv_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS rtv_reference TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS rtv_notes TEXT NOT NULL DEFAULT '';

-- 4. Sheet GRN_INWARD QC exclusion annotations on inventory_transactions -----
ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS qc_excluded_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS qc_status_ref TEXT,
  ADD COLUMN IF NOT EXISTS qc_inspection_id BIGINT REFERENCES qc_inspections(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_inv_txn_qc_excl
  ON inventory_transactions (category, item_code)
  WHERE qc_excluded_qty > 0;

CREATE INDEX IF NOT EXISTS idx_inv_txn_ref_doc_upper
  ON inventory_transactions (upper(btrim(reference_doc_no)))
  WHERE origin = 'SHEET' AND status = 'POSTED' AND reference_doc_no IS NOT NULL;

-- 5. Per-category item QC exclusion & quarantine buckets on inventory_items --
ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS qc_excluded_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS qc_rejected_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS qc_hold_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS qc_rework_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS qc_pending_qty NUMERIC(18, 4) NOT NULL DEFAULT 0;

-- 6. Historical reconciliation audit log -------------------------------------
CREATE TABLE IF NOT EXISTS qc_stock_reconciliation_log (
  id                BIGSERIAL PRIMARY KEY,
  run_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  item_id           BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  item_code         TEXT NOT NULL,
  grn_id            BIGINT REFERENCES grn_headers(id) ON DELETE SET NULL,
  grn_no            TEXT,
  before_live_stock NUMERIC(18, 4) NOT NULL,
  after_live_stock  NUMERIC(18, 4) NOT NULL,
  excluded_qty      NUMERIC(18, 4) NOT NULL,
  qc_status         TEXT,
  reason            TEXT NOT NULL DEFAULT '',
  created_by        BIGINT REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_qc_stock_recon_item
  ON qc_stock_reconciliation_log (item_id, run_at DESC);
