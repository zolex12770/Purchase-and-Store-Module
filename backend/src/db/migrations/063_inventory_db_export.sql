-- ============================================================================
-- 063 — Inventory Database spreadsheet: export bookkeeping (ERP -> Google Sheets)
--
-- Additive and idempotent. No business table is changed.
--
-- The "Inventory Database" spreadsheet is ERP-OWNED: the ERP writes it in the format of
-- the five inventory workbooks and reads it back only to VERIFY what it wrote. Nothing in
-- it is ever read back into stock (that would be a third stock path and double-post).
-- These tables describe the SPREADSHEET, not the business: which tab holds which ERP row
-- at which sheet row, what was written, and what failed. They are not in backups
-- (db/restore.ts NOT_BACKED_UP): after a restore the next run compares the restored ERP
-- with what the sheet holds and corrects the sheet.
--
-- 1. inventory_db_state    one row: target spreadsheet, schedule/back-off, last run figures.
-- 2. inventory_db_tabs     one row per exported tab: sheet id, rows, fingerprint, verification.
-- 3. inventory_db_rows     the row index: (tab, ERP key) -> sheet row number + content digest.
--                          A key is held at most once per tab, so one ERP record can never
--                          be written to two rows (no double posting in the sheet).
-- 4. inventory_db_failures dead letters: a tab/operation that failed, with attempts, until
--                          it succeeds again or an administrator retries it.
-- ============================================================================

CREATE TABLE IF NOT EXISTS inventory_db_state (
  id                       INTEGER PRIMARY KEY DEFAULT 1,
  spreadsheet_id           TEXT,
  full_export_requested_at TIMESTAMPTZ,
  full_export_requested_by BIGINT REFERENCES users (id) ON DELETE SET NULL,
  full_export_started_at   TIMESTAMPTZ,
  last_full_export_at      TIMESTAMPTZ,
  deep_verify_requested_at TIMESTAMPTZ,
  run_requested_at         TIMESTAMPTZ,
  last_attempt_at          TIMESTAMPTZ,
  last_success_at          TIMESTAMPTZ,
  last_verified_at         TIMESTAMPTZ,
  last_error               TEXT,
  consecutive_failures     INTEGER     NOT NULL DEFAULT 0,
  next_attempt_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_run                 JSONB,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_inventory_db_state_singleton CHECK (id = 1)
);
INSERT INTO inventory_db_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS inventory_db_tabs (
  tab_key         TEXT PRIMARY KEY,
  title           TEXT        NOT NULL,
  sheet_id        BIGINT,
  formatted_at    TIMESTAMPTZ,
  data_rows       INTEGER     NOT NULL DEFAULT 0,
  fingerprint     TEXT,
  erp_rows        INTEGER,
  sheet_rows      INTEGER,
  verify_status   TEXT,
  verify_note     TEXT,
  verified_at     TIMESTAMPTZ,
  last_written_at TIMESTAMPTZ,
  rows_written    INTEGER     NOT NULL DEFAULT 0,
  needs_rewrite   BOOLEAN     NOT NULL DEFAULT FALSE,
  last_error      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS inventory_db_rows (
  tab_key TEXT    NOT NULL,
  row_key TEXT    NOT NULL,
  row_no  INTEGER NOT NULL,
  digest  TEXT    NOT NULL,
  PRIMARY KEY (tab_key, row_key)
);
CREATE INDEX IF NOT EXISTS idx_inventory_db_rows_position ON inventory_db_rows (tab_key, row_no);

CREATE TABLE IF NOT EXISTS inventory_db_failures (
  id              BIGSERIAL PRIMARY KEY,
  tab_key         TEXT,
  operation       TEXT        NOT NULL,
  error           TEXT        NOT NULL,
  attempts        INTEGER     NOT NULL DEFAULT 1,
  first_failed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_failed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,
  resolution      TEXT
);
CREATE INDEX IF NOT EXISTS idx_inventory_db_failures_open ON inventory_db_failures (tab_key) WHERE resolved_at IS NULL;
