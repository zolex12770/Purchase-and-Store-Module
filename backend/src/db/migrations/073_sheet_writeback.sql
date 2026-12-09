-- ============================================================================
-- 073 — ERP -> business Google Sheet write-back (owner, 2026-12-01: "any change in the system
-- must change in the database AND the Google Sheet").
--
-- A durable outbox. Triggers record WHICH ERP record changed (and which sheet-relevant fields,
-- with their previous values); the worker (modules/sheet-writeback) writes that record's row in
-- its business-sheet tab — updating the matching row in place, appending a new one, never
-- clearing or deleting rows, never touching formula columns — reads it back, and only then marks
-- it SYNCED. A failed write stays FAILED with its error and is retried with backoff.
--
-- Only tabs that hold plain values are written: Requisition, Item Master (value columns),
-- Supplier Master, Cost Center. Purchase Indent / Purchase Order / GRN / User Master / Machine in
-- the business sheet are IMPORTRANGE/QUERY mirrors of other spreadsheets: writing a cell there
-- would break the mirror, so no trigger feeds them.
--
-- Changes the business-sheet IMPORT makes are not echoed back (the import sets
-- zolex.business_import = 'on' in its transactions): the sheet already holds them. A database
-- RESTORE (zolex.history_restore = 'on') is not written either: it must never mass-overwrite the sheet.
-- ============================================================================

CREATE TABLE IF NOT EXISTS sheet_writeback_queue (
  id              BIGSERIAL PRIMARY KEY,
  tab             TEXT        NOT NULL,
  record_key      TEXT        NOT NULL,
  -- Human label for the record (requisition no, item code, supplier code, cost centre name), kept
  -- so a deleted record's rows can still be found.
  record_label    TEXT,
  -- Sheet-relevant fields the ERP change touched; '*' = the whole row (new record, requisition).
  changed_fields  TEXT[]      NOT NULL DEFAULT '{}',
  -- The fields' values before the first unsynced change (raw ERP values), for conflict detection.
  old_values      JSONB       NOT NULL DEFAULT '{}'::jsonb,
  status          TEXT        NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING', 'SYNCING', 'SYNCED', 'FAILED')),
  attempts        INT         NOT NULL DEFAULT 0,
  last_error      TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  enqueued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at      TIMESTAMPTZ,
  synced_at       TIMESTAMPTZ,
  sheet_rows      INT[],
  cells_written   INT,
  verified        BOOLEAN,
  conflicts       JSONB
);
-- One PENDING entry per record and tab: a second change merges into it. (A FAILED entry may sit
-- next to a newer PENDING one; the worker writes each record once per pass and settles both.)
CREATE UNIQUE INDEX IF NOT EXISTS uq_sheet_writeback_pending
  ON sheet_writeback_queue (tab, record_key) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_sheet_writeback_due ON sheet_writeback_queue (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_sheet_writeback_tab_record ON sheet_writeback_queue (tab, record_key, id DESC);

-- Per-tab write-back switch, next to the per-tab import switch (is_enabled). A tab is written only
-- while BOTH are on and Live Sync (google_sync.enabled) is on.
ALTER TABLE google_sheet_mappings ADD COLUMN IF NOT EXISTS writeback_enabled BOOLEAN NOT NULL DEFAULT FALSE;
-- The Requisition tab was already written on every change (by requisition/google-sheets.ts, which
-- cleared and rewrote it); it keeps being written, now row by row.
UPDATE google_sheet_mappings SET writeback_enabled = TRUE WHERE sheet_name = 'Requisition';

-- Records (or merges into) the open entry for one record.
CREATE OR REPLACE FUNCTION sheet_writeback_enqueue(p_tab TEXT, p_key TEXT, p_label TEXT, p_fields TEXT[], p_old JSONB)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sheet_writeback_queue (tab, record_key, record_label, changed_fields, old_values)
  VALUES (p_tab, p_key, p_label, p_fields, COALESCE(p_old, '{}'::jsonb))
  ON CONFLICT (tab, record_key) WHERE status = 'PENDING'
  DO UPDATE SET
    changed_fields  = ARRAY(SELECT DISTINCT unnest(sheet_writeback_queue.changed_fields || EXCLUDED.changed_fields)),
    -- the OLDEST unsynced value of a field wins (it is what the sheet still shows)
    old_values      = EXCLUDED.old_values || sheet_writeback_queue.old_values,
    record_label    = COALESCE(EXCLUDED.record_label, sheet_writeback_queue.record_label),
    next_attempt_at = now(),
    enqueued_at     = now();
END;
$$;

-- Item Master: only the fields the tab carries as plain values. Stock-quantity and other
-- bookkeeping updates (live_stock_qty, updated_at ...) never enqueue.
CREATE OR REPLACE FUNCTION trg_sheet_writeback_items() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  f TEXT; fields TEXT[] := '{}'; old_v JSONB := '{}'::jsonb; o JSONB; n JSONB;
  watched CONSTANT TEXT[] := ARRAY['item_code','item_name','item_description','item_specification','main_group_id',
    'sub_main_group_id','uom_id','rack_id','hsn_code','qc_required','department_id','cost_centre_id','min_stock',
    'max_stock','gst_rate','lead_time_days'];
BEGIN
  IF current_setting('zolex.business_import', true) = 'on' OR current_setting('zolex.history_restore', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;  -- items are soft-deleted; a sheet row is never removed
  IF NEW.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM sheet_writeback_enqueue('Item Master', NEW.id::text, NEW.item_code, ARRAY['*'], '{}'::jsonb);
    RETURN NULL;
  END IF;
  o := to_jsonb(OLD); n := to_jsonb(NEW);
  FOREACH f IN ARRAY watched LOOP
    IF (o -> f) IS DISTINCT FROM (n -> f) THEN
      fields := fields || f;
      old_v := old_v || jsonb_build_object(f, o -> f);
    END IF;
  END LOOP;
  IF array_length(fields, 1) IS NULL THEN RETURN NULL; END IF;
  PERFORM sheet_writeback_enqueue('Item Master', NEW.id::text, NEW.item_code, fields, old_v);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sheet_writeback ON items;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE ON items
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_items();

-- Supplier Master.
CREATE OR REPLACE FUNCTION trg_sheet_writeback_suppliers() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  f TEXT; fields TEXT[] := '{}'; old_v JSONB := '{}'::jsonb; o JSONB; n JSONB;
  watched CONSTANT TEXT[] := ARRAY['supplier_code','supplier_name','address','city','state','country','mobile_no',
    'email','gst_no','payment_terms','currency_code','pin_code','contact_person'];
BEGIN
  IF current_setting('zolex.business_import', true) = 'on' OR current_setting('zolex.history_restore', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  IF NEW.deleted_at IS NOT NULL OR NEW.merged_into_supplier_id IS NOT NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM sheet_writeback_enqueue('Supplier Master', NEW.id::text, NEW.supplier_code, ARRAY['*'], '{}'::jsonb);
    RETURN NULL;
  END IF;
  o := to_jsonb(OLD); n := to_jsonb(NEW);
  FOREACH f IN ARRAY watched LOOP
    IF (o -> f) IS DISTINCT FROM (n -> f) THEN
      fields := fields || f;
      old_v := old_v || jsonb_build_object(f, o -> f);
    END IF;
  END LOOP;
  IF array_length(fields, 1) IS NULL THEN RETURN NULL; END IF;
  PERFORM sheet_writeback_enqueue('Supplier Master', NEW.id::text, NEW.supplier_code, fields, old_v);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sheet_writeback ON suppliers;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE ON suppliers
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_suppliers();

-- Cost Center: a new or renamed COST_CENTRE value.
CREATE OR REPLACE FUNCTION trg_sheet_writeback_cost_centre() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('zolex.business_import', true) = 'on' OR current_setting('zolex.history_restore', true) = 'on' THEN RETURN NULL; END IF;
  IF NEW.category <> 'COST_CENTRE' OR NEW.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM sheet_writeback_enqueue('Cost Center', NEW.id::text, NEW.name, ARRAY['*'], '{}'::jsonb);
  ELSIF OLD.name IS DISTINCT FROM NEW.name THEN
    PERFORM sheet_writeback_enqueue('Cost Center', NEW.id::text, NEW.name, ARRAY['name'], jsonb_build_object('name', OLD.name));
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sheet_writeback ON lookups;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE ON lookups
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_cost_centre();

-- Requisition: any change to a requisition, its lines, approvals or issues rewrites that
-- requisition's rows (the ERP owns requisitions since migration 071).
CREATE OR REPLACE FUNCTION trg_sheet_writeback_requisition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rid BIGINT; rec RECORD;
BEGIN
  IF current_setting('zolex.business_import', true) = 'on' OR current_setting('zolex.history_restore', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  IF TG_TABLE_NAME = 'requisition_headers' THEN
    rid := rec.id;
    PERFORM sheet_writeback_enqueue('Requisition', rid::text, rec.requisition_no, ARRAY['*'], '{}'::jsonb);
    RETURN NULL;
  ELSIF TG_TABLE_NAME IN ('requisition_lines', 'requisition_approvals', 'requisition_issues') THEN
    rid := rec.requisition_id;
  ELSIF TG_TABLE_NAME = 'requisition_issue_lines' THEN
    SELECT l.requisition_id INTO rid FROM requisition_lines l WHERE l.id = rec.requisition_line_id;
  END IF;
  IF rid IS NULL THEN RETURN NULL; END IF;
  PERFORM sheet_writeback_enqueue('Requisition', rid::text,
    (SELECT h.requisition_no FROM requisition_headers h WHERE h.id = rid), ARRAY['*'], '{}'::jsonb);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sheet_writeback ON requisition_headers;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON requisition_headers
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_requisition();
DROP TRIGGER IF EXISTS trg_sheet_writeback ON requisition_lines;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON requisition_lines
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_requisition();
DROP TRIGGER IF EXISTS trg_sheet_writeback ON requisition_approvals;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON requisition_approvals
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_requisition();
DROP TRIGGER IF EXISTS trg_sheet_writeback ON requisition_issues;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON requisition_issues
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_requisition();
DROP TRIGGER IF EXISTS trg_sheet_writeback ON requisition_issue_lines;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON requisition_issue_lines
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_requisition();

-- The requisitions that exist now are written once (row by row, matching the rows already there).
INSERT INTO sheet_writeback_queue (tab, record_key, record_label, changed_fields)
SELECT 'Requisition', h.id::text, h.requisition_no, ARRAY['*'] FROM requisition_headers h
ON CONFLICT DO NOTHING;
