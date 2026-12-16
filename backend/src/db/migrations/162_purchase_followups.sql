-- ============================================================================
-- 162 — Automated Purchase Follow-Ups & Follow Up Sheet Sync
--       Additive, non-destructive tables and nullable supplier lead-time field.
-- ============================================================================

ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS default_lead_time_days INT NULL;

CREATE TABLE IF NOT EXISTS po_followups (
  id                          BIGSERIAL PRIMARY KEY,
  po_id                       BIGINT NOT NULL REFERENCES purchase_order_headers(id) ON DELETE CASCADE,
  po_line_id                  BIGINT NOT NULL UNIQUE REFERENCES purchase_order_lines(id) ON DELETE CASCADE,
  lead_time_days              INT NULL,
  lead_time_source            TEXT NULL,
  original_expected_date      DATE NULL,
  current_target_date         DATE NULL,
  last_followup_date          DATE NULL,
  next_followup_date          DATE NULL,
  last_contacted              BOOLEAN NULL,
  last_supplier_response      TEXT NULL,
  last_remarks                TEXT NULL,
  followup_owner_user_id      BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  followup_owner_name         TEXT NULL,
  sheet_row_number            INT NULL,
  sheet_key                   TEXT NULL,
  manual_sheet_remarks        TEXT NULL,
  manual_sheet_tentative_date TEXT NULL,
  erp_written_p               TEXT NULL,
  erp_written_q               TEXT NULL,
  erp_written_r               TEXT NULL,
  sheet_sync_status           TEXT NOT NULL DEFAULT 'PENDING',
  sheet_last_synced_at        TIMESTAMPTZ NULL,
  sheet_last_error            TEXT NULL,
  sheet_retry_count           INT NOT NULL DEFAULT 0,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_po_followups_po_id ON po_followups(po_id);
CREATE INDEX IF NOT EXISTS idx_po_followups_target_date ON po_followups(current_target_date);
CREATE INDEX IF NOT EXISTS idx_po_followups_next_date ON po_followups(next_followup_date);
CREATE INDEX IF NOT EXISTS idx_po_followups_sync_status ON po_followups(sheet_sync_status);

CREATE TABLE IF NOT EXISTS po_followup_target_revisions (
  id              BIGSERIAL PRIMARY KEY,
  followup_id     BIGINT NOT NULL REFERENCES po_followups(id) ON DELETE CASCADE,
  po_id           BIGINT NOT NULL,
  po_line_id      BIGINT NOT NULL,
  old_target_date DATE NULL,
  new_target_date DATE NOT NULL,
  reason          TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT 'ERP',
  changed_by      BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  changed_by_name TEXT NULL,
  changed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_po_followup_rev_line ON po_followup_target_revisions(po_line_id, id DESC);

CREATE TABLE IF NOT EXISTS po_followup_logs (
  id                       BIGSERIAL PRIMARY KEY,
  followup_id              BIGINT NOT NULL REFERENCES po_followups(id) ON DELETE CASCADE,
  po_id                    BIGINT NOT NULL,
  po_line_id               BIGINT NOT NULL,
  followup_date            DATE NOT NULL,
  contacted                BOOLEAN NOT NULL DEFAULT TRUE,
  supplier_response        TEXT NULL,
  revised_commitment_date  DATE NULL,
  remarks                  TEXT NULL,
  next_followup_date       DATE NULL,
  owner_user_id            BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  owner_name               TEXT NULL,
  created_by               BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_po_followup_logs_line ON po_followup_logs(po_line_id, followup_date DESC, id DESC);

CREATE TABLE IF NOT EXISTS po_followup_alert_acks (
  id              BIGSERIAL PRIMARY KEY,
  user_id         BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followup_id     BIGINT NOT NULL REFERENCES po_followups(id) ON DELETE CASCADE,
  target_date     DATE NULL,
  reminder_stage  TEXT NOT NULL,
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_po_followup_ack_unique
  ON po_followup_alert_acks(user_id, followup_id, (COALESCE(target_date, DATE '1900-01-01')), reminder_stage);

CREATE TABLE IF NOT EXISTS po_followup_sync_runs (
  id                BIGSERIAL PRIMARY KEY,
  mode              TEXT NOT NULL,
  status            TEXT NOT NULL,
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at       TIMESTAMPTZ NULL,
  reconciled_count  INT NOT NULL DEFAULT 0,
  backfilled_count  INT NOT NULL DEFAULT 0,
  updated_count     INT NOT NULL DEFAULT 0,
  unmatched_count   INT NOT NULL DEFAULT 0,
  error_count       INT NOT NULL DEFAULT 0,
  error_message     TEXT NULL,
  details_json      JSONB NULL
);
