-- Migration 083: Non-destructive supporting indexes for global search, date presets, and multi-filter sorting.
-- Safe and idempotent (IF NOT EXISTS only; touches zero data rows).

CREATE INDEX IF NOT EXISTS idx_indent_headers_date_id
  ON purchase_indent_headers (indent_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_indent_headers_status_date
  ON purchase_indent_headers (status, indent_date DESC);

CREATE INDEX IF NOT EXISTS idx_po_headers_date_id
  ON purchase_order_headers (po_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_po_headers_status_date
  ON purchase_order_headers (status, po_date DESC);

CREATE INDEX IF NOT EXISTS idx_grn_headers_date_id
  ON grn_headers (grn_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_stock_ledger_txn_date_id
  ON stock_ledger (txn_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_direct_issue_headers_date_id
  ON direct_issue_headers (issue_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_id
  ON audit_logs (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read_created
  ON notifications (target_user_id, is_read, created_at DESC);
