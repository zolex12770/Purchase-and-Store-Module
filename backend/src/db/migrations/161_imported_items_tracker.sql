-- ============================================================================
-- 161 — Imported Items Inventory Movement, History & Monthly Trend Tracker
--
-- Independent module scoped strictly to the Imported Items Master spreadsheet
-- (`1VuzbT5gJ1_X9OdXcecEp8EcFYMioYAjUHCYUVNPlnL0` -> 'Imported items' gid=0).
-- Tracks verified inward (Purchase C1/C2 priority 1 -> Inventory fallback),
-- outward, and adjustment transactions, monthly trends, honest stock
-- completeness, manual Min/Max/Reorder levels (preserved across syncs),
-- and reconciliation exceptions.
-- ============================================================================

CREATE TABLE IF NOT EXISTS imported_item_master (
  id                       BIGSERIAL PRIMARY KEY,
  item_code_norm           TEXT NOT NULL UNIQUE,
  item_code                TEXT NOT NULL,
  item_name                TEXT NOT NULL,
  item_specification       TEXT NOT NULL DEFAULT '',
  category                 TEXT NOT NULL DEFAULT '',
  grn_type                 TEXT NOT NULL DEFAULT '',
  uom                      TEXT NOT NULL DEFAULT '',
  country                  TEXT NOT NULL DEFAULT '',
  lead_time                TEXT NOT NULL DEFAULT '',
  source_row_number        INTEGER,
  source_live_stock        NUMERIC(18, 4),
  source_min_stock         NUMERIC(18, 4),
  source_reorder_level     NUMERIC(18, 4),
  erp_item_id              BIGINT REFERENCES items(id) ON DELETE SET NULL,
  inv_category             TEXT,
  opening_stock            NUMERIC(18, 4),
  opening_effective_date   DATE,
  inv_live_stock           NUMERIC(18, 4),
  latest_available_stock   NUMERIC(18, 4),
  stock_completeness_status TEXT NOT NULL DEFAULT 'Incomplete Stock History',
  matched_in_purchase      BOOLEAN NOT NULL DEFAULT FALSE,
  matched_in_inventory     BOOLEAN NOT NULL DEFAULT FALSE,
  used_inventory_fallback  BOOLEAN NOT NULL DEFAULT FALSE,
  avg_monthly_consumption  NUMERIC(18, 4),
  last_3m_consumption      NUMERIC(18, 4),
  last_6m_consumption      NUMERIC(18, 4),
  last_12m_consumption     NUMERIC(18, 4),
  max_monthly_consumption  NUMERIC(18, 4),
  min_monthly_consumption  NUMERIC(18, 4),
  last_inward_date         DATE,
  last_outward_date        DATE,
  last_purchase_qty        NUMERIC(18, 4),
  suggested_min_level      NUMERIC(18, 4),
  suggested_max_level      NUMERIC(18, 4),
  suggested_reorder_level  NUMERIC(18, 4),
  suggestion_note          TEXT NOT NULL DEFAULT '',
  -- Manual planning fields: preserved across all refreshes/syncs
  manual_min_level         NUMERIC(18, 4),
  manual_max_level         NUMERIC(18, 4),
  manual_reorder_level     NUMERIC(18, 4),
  manual_remarks           TEXT NOT NULL DEFAULT '',
  manual_updated_by        BIGINT,
  manual_updated_by_name   TEXT,
  manual_updated_at        TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS imported_item_transactions (
  id                 BIGSERIAL PRIMARY KEY,
  txn_key            TEXT NOT NULL UNIQUE,
  item_code_norm     TEXT NOT NULL,
  item_code          TEXT NOT NULL,
  item_name          TEXT NOT NULL,
  uom                TEXT NOT NULL DEFAULT '',
  txn_date           DATE,
  txn_month          TEXT NOT NULL DEFAULT '',
  txn_type           TEXT NOT NULL CHECK (txn_type IN ('INWARD', 'OUTWARD', 'ADJUSTMENT')),
  inward_qty         NUMERIC(18, 4) NOT NULL DEFAULT 0,
  outward_qty        NUMERIC(18, 4) NOT NULL DEFAULT 0,
  adjustment_qty     NUMERIC(18, 4) NOT NULL DEFAULT 0,
  net_movement       NUMERIC(18, 4) NOT NULL DEFAULT 0,
  po_no              TEXT NOT NULL DEFAULT '',
  grn_no             TEXT NOT NULL DEFAULT '',
  issue_ref          TEXT NOT NULL DEFAULT '',
  supplier_name      TEXT NOT NULL DEFAULT '',
  department_purpose TEXT NOT NULL DEFAULT '',
  rate               NUMERIC(18, 4),
  purchase_value     NUMERIC(18, 2),
  source_sheet       TEXT NOT NULL,
  source_tab         TEXT NOT NULL,
  source_record_ref  TEXT NOT NULL,
  priority_tier      SMALLINT NOT NULL DEFAULT 1,
  data_quality_note  TEXT NOT NULL DEFAULT '',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_imp_txns_item_date
  ON imported_item_transactions(item_code_norm, txn_date DESC NULLS LAST, id ASC);

CREATE INDEX IF NOT EXISTS idx_imp_txns_month
  ON imported_item_transactions(txn_month, txn_type);

CREATE TABLE IF NOT EXISTS imported_item_monthly_trends (
  id                      BIGSERIAL PRIMARY KEY,
  item_code_norm          TEXT NOT NULL,
  item_code               TEXT NOT NULL,
  item_name               TEXT NOT NULL,
  uom                     TEXT NOT NULL DEFAULT '',
  month_key               TEXT NOT NULL,
  opening_stock           NUMERIC(18, 4),
  total_inward            NUMERIC(18, 4) NOT NULL DEFAULT 0,
  total_outward           NUMERIC(18, 4) NOT NULL DEFAULT 0,
  total_adjustment        NUMERIC(18, 4) NOT NULL DEFAULT 0,
  net_movement            NUMERIC(18, 4) NOT NULL DEFAULT 0,
  closing_stock           NUMERIC(18, 4),
  inward_count            INTEGER NOT NULL DEFAULT 0,
  outward_count           INTEGER NOT NULL DEFAULT 0,
  purchase_value          NUMERIC(18, 2) NOT NULL DEFAULT 0,
  avg_monthly_consumption NUMERIC(18, 4),
  completeness_status     TEXT NOT NULL DEFAULT 'Incomplete Stock History',
  UNIQUE (item_code_norm, month_key)
);

CREATE INDEX IF NOT EXISTS idx_imp_trends_month
  ON imported_item_monthly_trends(month_key DESC, item_code_norm);

CREATE TABLE IF NOT EXISTS imported_item_exceptions (
  id           BIGSERIAL PRIMARY KEY,
  exception_type TEXT NOT NULL,
  severity     TEXT NOT NULL DEFAULT 'WARNING',
  item_code    TEXT NOT NULL DEFAULT '',
  item_name    TEXT NOT NULL DEFAULT '',
  source_sheet TEXT NOT NULL DEFAULT '',
  source_tab   TEXT NOT NULL DEFAULT '',
  source_ref   TEXT NOT NULL DEFAULT '',
  details      TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_imp_exc_type_code
  ON imported_item_exceptions(exception_type, item_code);

CREATE TABLE IF NOT EXISTS imported_item_sync_state (
  id                      INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_sync_started_at    TIMESTAMPTZ,
  last_sync_completed_at  TIMESTAMPTZ,
  last_sync_status        TEXT NOT NULL DEFAULT 'NEVER',
  last_sync_error         TEXT,
  last_sheet_write_at     TIMESTAMPTZ,
  summary_json            JSONB NOT NULL DEFAULT '{}'::jsonb
);

INSERT INTO imported_item_sync_state (id, last_sync_status)
VALUES (1, 'NEVER')
ON CONFLICT (id) DO NOTHING;
