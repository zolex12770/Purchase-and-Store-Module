-- ============================================================================
-- 105 — ERP -> "Purchase FMS" / "Store GRN" dual write (owner directive 2-Dec-2026, priority 3:
-- "every create/edit/update/approve/cancel/complete in the app must update the corresponding Google
-- Sheet ... update existing rows, do not duplicate; preserve row/record identity; retry failed writes
-- safely; prevent duplicate writes").
--
-- The business sheet's Purchase Indent / Purchase Order / GRN tabs are IMPORTRANGE mirrors of two
-- other spreadsheets: "Purchase FMS (2026-2027)" (tabs 'Purchase FMS' and 'PO DATA') and
-- "Store GRN 2026-27" (tab 'GRN'). The writer (modules/fms-writeback) writes ERP-issued documents
-- into THOSE spreadsheets, as a projection of the document's current state.
--
-- 1. fms_writeback_queue: one open job per (document type, document id). Every change of an
--    ERP-issued document (header created_by NOT NULL) is recorded by the triggers below, in the
--    same transaction as the change; repeated events coalesce into the open job. Sheet-owned
--    documents (created_by NULL: they came from the sheet) are never queued, nor are the changes
--    the business-sheet import (zolex.business_import) or a restore (zolex.history_restore) makes.
-- 2. fms_writeback_rows: the rows/cells the ERP wrote, per document and tab. A line removed from a
--    document clears only what the ERP wrote; a cancelled document is marked only where the ERP
--    wrote it (rows the purchase / store teams typed are never cleared or marked).
-- 3. Settings: the writer ships DISABLED (fms_writeback.enabled = false): jobs stay PENDING and
--    are written once the owner switches it on (after sharing both spreadsheets with the service
--    account as Editor).
-- ============================================================================

CREATE TABLE IF NOT EXISTS fms_writeback_queue (
  id              BIGSERIAL PRIMARY KEY,
  doc_type        TEXT        NOT NULL CHECK (doc_type IN ('INDENT', 'PO', 'GRN')),
  doc_id          BIGINT      NOT NULL,
  -- the document number when the job was recorded (a deleted document's job still names it)
  doc_no          TEXT,
  status          TEXT        NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING', 'DONE', 'FAILED', 'SKIPPED')),
  -- how many changes were coalesced into this job
  events          INT         NOT NULL DEFAULT 1,
  attempts        INT         NOT NULL DEFAULT 0,
  last_error      TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  enqueued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at      TIMESTAMPTZ,
  done_at         TIMESTAMPTZ,
  -- what the pass did: rows, cells written, notes
  result          JSONB
);
-- One open (PENDING or FAILED) job per document: a new change merges into it.
CREATE UNIQUE INDEX IF NOT EXISTS uq_fms_writeback_open
  ON fms_writeback_queue (doc_type, doc_id) WHERE status IN ('PENDING', 'FAILED');
CREATE INDEX IF NOT EXISTS idx_fms_writeback_due ON fms_writeback_queue (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_fms_writeback_doc ON fms_writeback_queue (doc_type, doc_id, id DESC);

CREATE TABLE IF NOT EXISTS fms_writeback_rows (
  id          BIGSERIAL PRIMARY KEY,
  doc_type    TEXT        NOT NULL CHECK (doc_type IN ('INDENT', 'PO', 'GRN')),
  doc_id      BIGINT      NOT NULL,
  tab         TEXT        NOT NULL,             -- FMS | PO_DATA | STORE_GRN
  row_key     TEXT        NOT NULL,             -- the row's key cells joined, '#' occurrence
  cells       JSONB       NOT NULL DEFAULT '{}'::jsonb,  -- column letter -> what the ERP wrote
  sheet_row   INT,                              -- where it was last seen (rows can move)
  state       TEXT        NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'CANCELLED', 'CLEARED')),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_fms_writeback_row UNIQUE (doc_type, doc_id, tab, row_key)
);

-- Inserts or merges the open job of a document (no checks: callers decide).
CREATE OR REPLACE FUNCTION fms_writeback_queue_job(p_type TEXT, p_id BIGINT, p_no TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO fms_writeback_queue (doc_type, doc_id, doc_no)
  VALUES (p_type, p_id, p_no)
  ON CONFLICT (doc_type, doc_id) WHERE status IN ('PENDING', 'FAILED')
  DO UPDATE SET
    status          = 'PENDING',
    events          = fms_writeback_queue.events + 1,
    attempts        = 0,
    doc_no          = COALESCE(EXCLUDED.doc_no, fms_writeback_queue.doc_no),
    next_attempt_at = now(),
    enqueued_at     = now();
END;
$$;

CREATE OR REPLACE FUNCTION fms_writeback_enqueue(p_type TEXT, p_id BIGINT)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  v_by BIGINT; v_no TEXT; v_found BOOLEAN := FALSE;
BEGIN
  IF p_id IS NULL THEN RETURN; END IF;
  IF current_setting('zolex.business_import', true) = 'on' OR current_setting('zolex.history_restore', true) = 'on' THEN RETURN; END IF;
  IF p_type = 'INDENT' THEN
    SELECT created_by, indent_no, TRUE INTO v_by, v_no, v_found FROM purchase_indent_headers WHERE id = p_id;
  ELSIF p_type = 'PO' THEN
    SELECT created_by, po_no, TRUE INTO v_by, v_no, v_found FROM purchase_order_headers WHERE id = p_id;
  ELSIF p_type = 'GRN' THEN
    SELECT created_by, grn_no, TRUE INTO v_by, v_no, v_found FROM grn_headers WHERE id = p_id;
  END IF;
  -- a sheet-owned document (created_by NULL) is never written back; a deleted one only when the
  -- ERP wrote rows for it (its lines are then cleared)
  IF NOT COALESCE(v_found, FALSE) THEN
    IF NOT EXISTS (SELECT 1 FROM fms_writeback_rows WHERE doc_type = p_type AND doc_id = p_id) THEN RETURN; END IF;
  ELSIF v_by IS NULL THEN
    RETURN;
  END IF;
  PERFORM fms_writeback_queue_job(p_type, p_id, v_no);
END;
$$;

-- A document whose rows show values of ANOTHER record (a PO's GRNs show its PO no/date/qty; a PO's
-- PO DATA rows show its indents' no/date/description; POs and GRNs show the supplier name; GRNs the
-- item's main group): when that record changes, the documents the ERP already wrote are queued
-- again (one not written yet is written with the current values anyway). Also during the business
-- import: a sheet-owned indent's description edited in the sheet must reach the ERP PO drawn from it
-- (only ERP-written documents are queued, never a sheet-owned one).
CREATE OR REPLACE FUNCTION fms_writeback_enqueue_written(p_type TEXT, p_ids BIGINT[])
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE r RECORD;
BEGIN
  IF current_setting('zolex.history_restore', true) = 'on' OR p_ids IS NULL THEN RETURN; END IF;
  FOR r IN
    SELECT DISTINCT w.doc_id FROM fms_writeback_rows w
     WHERE w.doc_type = p_type AND w.doc_id = ANY (p_ids) AND w.state <> 'CLEARED'
  LOOP
    PERFORM fms_writeback_queue_job(p_type, r.doc_id, CASE p_type
      WHEN 'PO'  THEN (SELECT po_no FROM purchase_order_headers WHERE id = r.doc_id)
      WHEN 'GRN' THEN (SELECT grn_no FROM grn_headers WHERE id = r.doc_id)
      ELSE (SELECT indent_no FROM purchase_indent_headers WHERE id = r.doc_id) END);
  END LOOP;
END;
$$;

-- Whether any of the watched columns differs between OLD and NEW.
CREATE OR REPLACE FUNCTION fms_writeback_changed(o JSONB, n JSONB, cols TEXT[])
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE f TEXT;
BEGIN
  FOREACH f IN ARRAY cols LOOP
    IF (o -> f) IS DISTINCT FROM (n -> f) THEN RETURN TRUE; END IF;
  END LOOP;
  RETURN FALSE;
END;
$$;

-- One trigger function for the seven document tables. Only the columns the sheets carry are
-- watched, so bookkeeping updates (balances, updated_at, print counters ...) do not queue jobs.
CREATE OR REPLACE FUNCTION trg_fms_writeback() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rec RECORD; o JSONB; n JSONB; cols TEXT[]; dep_cols TEXT[]; dtype TEXT; did BIGINT; did_old BIGINT; pcol TEXT;
BEGIN
  IF current_setting('zolex.history_restore', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  -- dependent documents: only on UPDATE of the columns they show (see fms_writeback_enqueue_written)
  IF TG_OP = 'UPDATE' THEN
    o := to_jsonb(OLD); n := to_jsonb(NEW);
    CASE TG_TABLE_NAME
      WHEN 'purchase_indent_headers' THEN
        IF fms_writeback_changed(o, n, ARRAY['indent_no','indent_date']) THEN
          PERFORM fms_writeback_enqueue_written('PO', ARRAY(
            SELECT DISTINCT pl.po_id FROM po_indent_sources s JOIN purchase_order_lines pl ON pl.id = s.po_line_id WHERE s.indent_id = (n ->> 'id')::bigint));
        END IF;
      WHEN 'purchase_indent_lines' THEN
        IF fms_writeback_changed(o, n, ARRAY['item_description']) THEN
          PERFORM fms_writeback_enqueue_written('PO', ARRAY(
            SELECT DISTINCT pl.po_id FROM po_indent_sources s JOIN purchase_order_lines pl ON pl.id = s.po_line_id WHERE s.indent_line_id = (n ->> 'id')::bigint));
        END IF;
      WHEN 'purchase_order_headers' THEN
        IF fms_writeback_changed(o, n, ARRAY['po_no','po_date']) THEN
          PERFORM fms_writeback_enqueue_written('GRN', ARRAY(
            SELECT DISTINCT gl.grn_id FROM grn_lines gl JOIN purchase_order_lines pl ON pl.id = gl.po_line_id WHERE pl.po_id = (n ->> 'id')::bigint));
        END IF;
      WHEN 'purchase_order_lines' THEN
        IF fms_writeback_changed(o, n, ARRAY['po_qty']) THEN
          PERFORM fms_writeback_enqueue_written('GRN', ARRAY(SELECT DISTINCT gl.grn_id FROM grn_lines gl WHERE gl.po_line_id = (n ->> 'id')::bigint));
        END IF;
      WHEN 'suppliers' THEN
        IF fms_writeback_changed(o, n, ARRAY['supplier_name']) THEN
          PERFORM fms_writeback_enqueue_written('PO', ARRAY(SELECT id FROM purchase_order_headers WHERE supplier_id = (n ->> 'id')::bigint));
          PERFORM fms_writeback_enqueue_written('GRN', ARRAY(SELECT id FROM grn_headers WHERE supplier_id = (n ->> 'id')::bigint));
        END IF;
        RETURN NULL;
      WHEN 'items' THEN
        IF fms_writeback_changed(o, n, ARRAY['main_group_id']) THEN
          PERFORM fms_writeback_enqueue_written('GRN', ARRAY(SELECT DISTINCT grn_id FROM grn_lines WHERE item_id = (n ->> 'id')::bigint));
        END IF;
        RETURN NULL;
      ELSE NULL;
    END CASE;
  END IF;
  IF TG_TABLE_NAME IN ('suppliers', 'items') THEN RETURN NULL; END IF;
  IF current_setting('zolex.business_import', true) = 'on' THEN RETURN NULL; END IF;
  CASE TG_TABLE_NAME
    WHEN 'purchase_indent_headers' THEN
      dtype := 'INDENT'; did := rec.id;
      cols := ARRAY['indent_no','indent_date','status','requester_user_id','requester_name','requested_by_user_id','created_by'];
    WHEN 'purchase_indent_lines' THEN
      dtype := 'INDENT'; did := rec.indent_id; pcol := 'indent_id';
      cols := ARRAY['indent_id','line_no','item_id','item_code','item_description','indent_qty','approved_qty','uom_id','approval_status','is_closed'];
    WHEN 'purchase_order_headers' THEN
      dtype := 'PO'; did := rec.id;
      cols := ARRAY['po_no','po_date','supplier_id','status','created_by'];
    WHEN 'purchase_order_lines' THEN
      dtype := 'PO'; did := rec.po_id; pcol := 'po_id';
      cols := ARRAY['po_id','line_no','item_id','item_code','item_description','po_qty','rate','discount_pct','uom_id'];
    WHEN 'po_indent_sources' THEN
      dtype := 'PO'; did := (SELECT l.po_id FROM purchase_order_lines l WHERE l.id = rec.po_line_id);
      cols := ARRAY['po_line_id','indent_line_id','indent_id','consumed_qty'];
    WHEN 'grn_headers' THEN
      dtype := 'GRN'; did := rec.id;
      cols := ARRAY['grn_no','grn_date','po_id','supplier_id','invoice_no','invoice_date','challan_no','challan_date','status','created_by'];
    WHEN 'grn_lines' THEN
      dtype := 'GRN'; did := rec.grn_id; pcol := 'grn_id';
      cols := ARRAY['grn_id','line_no','po_line_id','item_id','item_code','item_description','grn_qty','rate','uom_id'];
    ELSE RETURN NULL;
  END CASE;
  IF TG_OP = 'UPDATE' THEN
    IF NOT fms_writeback_changed(o, n, cols) THEN RETURN NULL; END IF;
    -- a line moved to another document: both documents change (read through JSONB: a record
    -- field that the table does not have would fail even in an untaken branch of one expression)
    IF pcol IS NOT NULL AND (o ->> pcol) IS DISTINCT FROM (n ->> pcol) THEN did_old := (o ->> pcol)::bigint; END IF;
  END IF;
  PERFORM fms_writeback_enqueue(dtype, did);
  IF did_old IS NOT NULL THEN PERFORM fms_writeback_enqueue(dtype, did_old); END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_fms_writeback ON purchase_indent_headers;
CREATE TRIGGER trg_fms_writeback AFTER INSERT OR UPDATE OR DELETE ON purchase_indent_headers
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();
DROP TRIGGER IF EXISTS trg_fms_writeback ON purchase_indent_lines;
CREATE TRIGGER trg_fms_writeback AFTER INSERT OR UPDATE OR DELETE ON purchase_indent_lines
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();
DROP TRIGGER IF EXISTS trg_fms_writeback ON purchase_order_headers;
CREATE TRIGGER trg_fms_writeback AFTER INSERT OR UPDATE OR DELETE ON purchase_order_headers
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();
DROP TRIGGER IF EXISTS trg_fms_writeback ON purchase_order_lines;
CREATE TRIGGER trg_fms_writeback AFTER INSERT OR UPDATE OR DELETE ON purchase_order_lines
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();
DROP TRIGGER IF EXISTS trg_fms_writeback ON po_indent_sources;
CREATE TRIGGER trg_fms_writeback AFTER INSERT OR UPDATE OR DELETE ON po_indent_sources
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();
DROP TRIGGER IF EXISTS trg_fms_writeback ON grn_headers;
CREATE TRIGGER trg_fms_writeback AFTER INSERT OR UPDATE OR DELETE ON grn_headers
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();
DROP TRIGGER IF EXISTS trg_fms_writeback ON grn_lines;
CREATE TRIGGER trg_fms_writeback AFTER INSERT OR UPDATE OR DELETE ON grn_lines
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();
-- masters: only renames that written documents show (supplier name, item main group)
DROP TRIGGER IF EXISTS trg_fms_writeback ON suppliers;
CREATE TRIGGER trg_fms_writeback AFTER UPDATE OF supplier_name ON suppliers
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();
DROP TRIGGER IF EXISTS trg_fms_writeback ON items;
CREATE TRIGGER trg_fms_writeback AFTER UPDATE OF main_group_id ON items
  FOR EACH ROW EXECUTE FUNCTION trg_fms_writeback();

-- Settings. The spreadsheet ids default to the LIVE files; nothing is written while disabled.
INSERT INTO app_settings (key, value, description)
VALUES
  ('fms_writeback.enabled', 'false'::jsonb,
   'ERP -> Purchase FMS / Store GRN dual write (migration 105). OFF until the owner shares both spreadsheets with the service account as Editor and switches it on.'),
  ('fms_writeback.config', jsonb_build_object(
     'fmsSpreadsheetId',      '1JwwwW0zdlEjyQBBq6DOxIMgxEQf8MzUxtjJhuz0tNl4',
     'storeGrnSpreadsheetId', '1Lu8YKP4I6V1hPwTsyoS03_xUV2D83ol3QkXlr9uiS9Y',
     'fmsTab',                'Purchase FMS',
     'poDataTab',             'PO DATA',
     'storeGrnTab',           'GRN',
     'fmsStatusColumn',       'BE',
     'storeGrnStatusColumn',  'AE',
     'cancelMarker',          'CANCELLED IN ERP'),
   'Targets of the Purchase FMS / Store GRN dual write: spreadsheet ids, tab names, the column that receives the cancellation marker.')
ON CONFLICT (key) DO NOTHING;
