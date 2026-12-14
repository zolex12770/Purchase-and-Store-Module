-- ============================================================================
-- 160 — Item-Wise Vendor Selection Register & Reliable Outbox Sync
--
-- Tracks ERP application-originated vendor selections (URS + PO line vendor
-- selections, excluding external sheet-imported POs where created_by IS NULL)
-- so historical backfill and live incremental updates sync idempotently to
-- Google Sheets tab "Item-Wise Vendor Selection Register".
-- ============================================================================

CREATE TABLE IF NOT EXISTS vendor_selection_register (
  id                  BIGSERIAL PRIMARY KEY,
  erp_ref_id          TEXT NOT NULL UNIQUE,
  source_type         TEXT NOT NULL CHECK (source_type IN ('URS', 'PO_LINE')),
  urs_id              BIGINT,
  urs_no              TEXT,
  indent_id           BIGINT,
  indent_line_id      BIGINT,
  po_id               BIGINT,
  po_line_id          BIGINT,
  request_ref         TEXT NOT NULL DEFAULT '',
  item_id             BIGINT NOT NULL,
  item_code           TEXT NOT NULL,
  item_name           TEXT NOT NULL,
  item_specification  TEXT NOT NULL DEFAULT '',
  uom_code            TEXT NOT NULL DEFAULT '',
  vendor_entries      JSONB NOT NULL DEFAULT '[]'::jsonb,
  selection_date      DATE,
  selected_by_user_id BIGINT,
  selected_by_name    TEXT NOT NULL DEFAULT '',
  selection_status    TEXT NOT NULL DEFAULT '',
  sync_status         TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_status IN ('PENDING', 'SYNCED', 'FAILED')),
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_attempt_at     TIMESTAMPTZ,
  last_error          TEXT,
  sheet_row           INTEGER,
  last_synced_at      TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vendor_sel_reg_sync
  ON vendor_selection_register(sync_status, next_attempt_at NULLS FIRST, id ASC)
  WHERE sync_status IN ('PENDING', 'FAILED');

CREATE INDEX IF NOT EXISTS idx_vendor_sel_reg_urs
  ON vendor_selection_register(urs_id)
  WHERE urs_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vendor_sel_reg_po_line
  ON vendor_selection_register(po_line_id)
  WHERE po_line_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vendor_sel_reg_indent_line
  ON vendor_selection_register(indent_line_id)
  WHERE indent_line_id IS NOT NULL;
