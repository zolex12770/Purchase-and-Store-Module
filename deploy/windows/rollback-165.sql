-- Rollback for migration 165_qc_stock_integrity.sql
DROP INDEX IF EXISTS idx_qc_stock_recon_item;
DROP TABLE IF EXISTS qc_stock_reconciliation_log;

ALTER TABLE inventory_items
  DROP COLUMN IF EXISTS qc_pending_qty,
  DROP COLUMN IF EXISTS qc_rework_qty,
  DROP COLUMN IF EXISTS qc_hold_qty,
  DROP COLUMN IF EXISTS qc_rejected_qty,
  DROP COLUMN IF EXISTS qc_excluded_qty;

DROP INDEX IF EXISTS idx_inv_txn_ref_doc_upper;
DROP INDEX IF EXISTS idx_inv_txn_qc_excl;
ALTER TABLE inventory_transactions
  DROP COLUMN IF EXISTS qc_inspection_id,
  DROP COLUMN IF EXISTS qc_status_ref,
  DROP COLUMN IF EXISTS qc_excluded_qty;

ALTER TABLE qc_inspections
  DROP COLUMN IF EXISTS rtv_notes,
  DROP COLUMN IF EXISTS rtv_reference,
  DROP COLUMN IF EXISTS rtv_by,
  DROP COLUMN IF EXISTS rtv_at,
  DROP COLUMN IF EXISTS returned_to_vendor_qty;

DELETE FROM schema_migrations WHERE version = '165_qc_stock_integrity';
