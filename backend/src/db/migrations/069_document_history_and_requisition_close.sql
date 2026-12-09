-- ============================================================================
-- 069 — Document History (append-only) and requisition line short-close
--
-- Additive and idempotent: one new table with its guards, history triggers on
-- the document tables, four new requisition_lines columns, a widened requisition
-- status CHECK (CLOSED) and the two requisition balance views restated with the
-- new columns appended at the end. No existing row is changed and NO history row
-- is written for anything that happened before this migration ran: history is
-- complete from the moment 069 is applied, and earlier events exist only in the
-- audit log (audit_logs), which the History screen says.
--
-- 1. document_history: one row per document- or line-level event (create, edit,
--    submit, approve, reject, return, close, short-close, reopen, cancel,
--    reverse, issue, receive, post, complete, delete, status change) with the
--    previous and new status, the previous and new quantity where one applies,
--    the user who acted, the requester, the reason and the source
--    (ERP / GOOGLE_SHEET / GOOGLE_DB / AUTOMATED / SYSTEM).
--
--    Who acted and where from come from transaction-local settings that the
--    backend sets when a transaction starts (db/index.ts withTransaction):
--      zolex.actor_user_id, zolex.actor_name, zolex.history_source,
--      zolex.history_reason (optional).
--    The Google replica's own import already sets zolex.sync_source =
--    'GOOGLE_IMPORT'; a change without any of them is recorded as SYSTEM.
--
--    Append-only, enforced here and not only in the API:
--      * UPDATE and DELETE are refused by a BEFORE trigger, TRUNCATE by a
--        statement trigger;
--      * an INSERT is accepted only from the history triggers themselves
--        (pg_trigger_depth() >= 2), so no API, script or sheet import can write a
--        fabricated entry;
--      * the one exception is a backup restore, which replaces the whole
--        database inside one transaction and sets zolex.history_restore = 'on'
--        for that transaction only (db/restore.ts). While it is on, the
--        document triggers record nothing either: re-inserting restored
--        documents is not an event.
--
-- 2. Requisition close logic (docs/CLOSE_LOGIC_REQUISITION.md):
--    requisition_lines.short_closed_qty / _at / _by / short_close_reason. A
--    short-closed line has nothing pending; the requisition is complete (CLOSED)
--    once every line is fully issued or short-closed and at least one was
--    short-closed (FULLY_ISSUED when every line was issued in full). Reopening a
--    line clears the four columns; history keeps both events.
-- ============================================================================

-- ── 1. The table ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS document_history (
  id                  BIGSERIAL PRIMARY KEY,
  occurred_at         TIMESTAMPTZ   NOT NULL DEFAULT clock_timestamp(),
  module              TEXT          NOT NULL,
  document_type       TEXT          NOT NULL,
  document_id         BIGINT,
  document_no         TEXT,
  related_document_no TEXT,
  level               TEXT          NOT NULL,
  line_id             BIGINT,
  line_no             INTEGER,
  line_ref            TEXT,
  item_code           TEXT,
  item_description    TEXT,
  action              TEXT          NOT NULL,
  previous_status     TEXT,
  new_status          TEXT,
  qty_label           TEXT,
  previous_qty        NUMERIC(18, 4),
  new_qty             NUMERIC(18, 4),
  actor_user_id       BIGINT,
  actor_name          TEXT          NOT NULL,
  requested_by        TEXT,
  reason              TEXT,
  source              TEXT          NOT NULL,
  table_name          TEXT          NOT NULL,
  row_id              BIGINT,
  changed_fields      TEXT[],
  txid                BIGINT        NOT NULL DEFAULT txid_current(),
  CONSTRAINT chk_document_history_level CHECK (level IN ('DOCUMENT', 'LINE'))
);

CREATE INDEX IF NOT EXISTS idx_document_history_time    ON document_history (occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_document_history_module  ON document_history (module, occurred_at DESC);
-- text_pattern_ops: the document and item filters are exact or prefix matches (LIKE 'RN-18%'),
-- which these indexes answer without reading the table.
CREATE INDEX IF NOT EXISTS idx_document_history_doc     ON document_history (document_no text_pattern_ops);
CREATE INDEX IF NOT EXISTS idx_document_history_related ON document_history (related_document_no text_pattern_ops) WHERE related_document_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_document_history_item    ON document_history (item_code text_pattern_ops) WHERE item_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_document_history_actor   ON document_history (actor_user_id, occurred_at DESC) WHERE actor_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_document_history_row     ON document_history (table_name, row_id);

-- When the history starts is schema_migrations.applied_at of this migration (not a
-- backup table, so a restore never moves it); the History screen states it.

-- ── 2. Append-only guards ────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION zolex_history_maintenance() RETURNS boolean
LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE(current_setting('zolex.history_restore', TRUE), '') = 'on'
$fn$;

CREATE OR REPLACE FUNCTION document_history_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF zolex_history_maintenance() THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Depth 1 is this guard on a direct INSERT; a history trigger's INSERT arrives at depth 2.
    IF pg_trigger_depth() >= 2 THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Document history is written only by the database''s own history triggers.'
      USING ERRCODE = '42501';
  END IF;
  RAISE EXCEPTION 'Document history is append-only: % is not allowed.', TG_OP
    USING ERRCODE = '42501';
END $fn$;

CREATE OR REPLACE FUNCTION document_history_no_truncate() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  RAISE EXCEPTION 'Document history is append-only: TRUNCATE is not allowed.' USING ERRCODE = '42501';
END $fn$;

DROP TRIGGER IF EXISTS trg_document_history_guard ON document_history;
CREATE TRIGGER trg_document_history_guard
  BEFORE INSERT OR UPDATE OR DELETE ON document_history
  FOR EACH ROW EXECUTE FUNCTION document_history_guard();

DROP TRIGGER IF EXISTS trg_document_history_no_truncate ON document_history;
CREATE TRIGGER trg_document_history_no_truncate
  BEFORE TRUNCATE ON document_history
  FOR EACH STATEMENT EXECUTE FUNCTION document_history_no_truncate();

-- ── 3. The recorder and its helpers ──────────────────────────────────────────

CREATE OR REPLACE FUNCTION zolex_history_add(
  p_module text, p_doc_type text, p_doc_id bigint, p_doc_no text, p_related_no text,
  p_level text, p_line_id bigint, p_line_no integer, p_line_ref text,
  p_item_code text, p_item_desc text, p_action text,
  p_prev_status text, p_new_status text,
  p_qty_label text, p_prev_qty numeric, p_new_qty numeric,
  p_requested_by text, p_row_reason text,
  p_table text, p_row_id bigint, p_fields text[],
  p_source_override text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  v_uid    bigint;
  v_name   text;
  v_src    text;
  v_reason text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN; END IF;
  v_uid  := NULLIF(current_setting('zolex.actor_user_id', TRUE), '')::bigint;
  v_name := NULLIF(current_setting('zolex.actor_name', TRUE), '');
  -- Where the change came from, most specific first: a row that says so itself (a Job Work row
  -- imported from its sheet), then the Google replica's own import (SET LOCAL zolex.sync_source =
  -- 'GOOGLE_IMPORT', even when an administrator started it), then the session, else SYSTEM.
  v_src := COALESCE(
    p_source_override,
    CASE WHEN current_setting('zolex.sync_source', TRUE) = 'GOOGLE_IMPORT' THEN 'GOOGLE_DB' END,
    NULLIF(current_setting('zolex.history_source', TRUE), ''),
    'SYSTEM');
  IF v_name IS NULL AND v_uid IS NOT NULL THEN
    SELECT u.employee_name INTO v_name FROM users u WHERE u.id = v_uid;
  END IF;
  v_reason := COALESCE(NULLIF(btrim(current_setting('zolex.history_reason', TRUE)), ''), NULLIF(btrim(p_row_reason), ''));

  INSERT INTO document_history (
    module, document_type, document_id, document_no, related_document_no,
    level, line_id, line_no, line_ref, item_code, item_description, action,
    previous_status, new_status, qty_label, previous_qty, new_qty,
    actor_user_id, actor_name, requested_by, reason, source, table_name, row_id, changed_fields
  ) VALUES (
    p_module, p_doc_type, p_doc_id, p_doc_no, NULLIF(p_related_no, ''),
    p_level, p_line_id, p_line_no, p_line_ref, NULLIF(p_item_code, ''), NULLIF(p_item_desc, ''), p_action,
    p_prev_status, p_new_status, p_qty_label, p_prev_qty, p_new_qty,
    v_uid, COALESCE(v_name, 'SYSTEM'), NULLIF(btrim(p_requested_by), ''), v_reason, v_src, p_table, p_row_id,
    CASE WHEN cardinality(p_fields) > 0 THEN p_fields END
  );
END $fn$;

-- What a status change is, as an action. A change no rule names is STATUS_CHANGE.
CREATE OR REPLACE FUNCTION zolex_history_status_action(p_prev text, p_next text) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE
    WHEN p_prev IS NULL THEN 'CREATE'
    WHEN upper(p_next) = 'APPROVED' AND upper(p_prev) IN ('PENDING_APPROVAL', 'DRAFT', 'SUBMITTED') THEN 'APPROVE'
    WHEN upper(p_next) = 'REJECTED' THEN 'REJECT'
    WHEN upper(p_next) = 'RETURNED' THEN 'RETURN'
    WHEN upper(p_next) = 'CANCELLED' THEN 'CANCEL'
    WHEN upper(p_next) = 'REVERSED' THEN 'REVERSE'
    WHEN upper(p_next) IN ('CLOSED', 'CLOSE', 'SHORT_CLOSED') THEN 'CLOSE'
    WHEN upper(p_next) IN ('COMPLETED', 'COMPLETE') THEN 'COMPLETE'
    WHEN upper(p_prev) IN ('CLOSED', 'CLOSE', 'SHORT_CLOSED', 'COMPLETED', 'COMPLETE', 'CANCELLED', 'REJECTED')
      OR upper(p_next) = 'DRAFT' THEN 'REOPEN'
    WHEN upper(p_next) = 'PENDING_APPROVAL' THEN 'SUBMIT'
    WHEN upper(p_next) IN ('PARTIALLY_ISSUED', 'FULLY_ISSUED', 'ISSUED')
      AND upper(p_prev) NOT IN ('PARTIALLY_ISSUED', 'FULLY_ISSUED') THEN 'ISSUE'
    WHEN upper(p_next) = 'FULLY_ISSUED' THEN 'ISSUE'
    WHEN upper(p_next) = 'OPEN' AND upper(p_prev) = 'DRAFT' THEN 'ISSUE'
    WHEN upper(p_next) IN ('PARTIALLY_RECEIVED', 'RECEIVED') AND upper(p_prev) IN ('OPEN', 'DRAFT') THEN 'RECEIVE'
    WHEN upper(p_next) = 'POSTED' THEN 'POST'
    ELSE 'STATUS_CHANGE'
  END
$fn$;

-- The business columns that changed (bookkeeping columns ignored); empty when none did.
CREATE OR REPLACE FUNCTION zolex_history_changed(p_old jsonb, p_new jsonb, p_ignore text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT COALESCE(array_agg(n.key ORDER BY n.key), ARRAY[]::text[])
    FROM jsonb_each(p_new - p_ignore) n
   WHERE (p_old -> n.key) IS DISTINCT FROM n.value
$fn$;

-- ── 4. Document triggers ─────────────────────────────────────────────────────
-- Each records one event per row change that means something; an UPDATE that
-- changes only bookkeeping (updated_at/updated_by, the status recompute writing
-- the same status) records nothing.

-- Purchase Indent header
CREATE OR REPLACE FUNCTION dh_indent_header() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r purchase_indent_headers; v_fields text[]; v_action text; v_req text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'CREATE';
  ELSE
    r := NEW;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_action := zolex_history_status_action(OLD.status, NEW.status);
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'updated_by', 'created_at', 'seed_tag']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  SELECT u.employee_name INTO v_req FROM users u WHERE u.id = r.requested_by_user_id;
  PERFORM zolex_history_add('INDENT', 'Purchase Indent', r.id, r.indent_no, NULL, 'DOCUMENT', NULL, NULL, NULL, NULL, NULL,
    v_action, CASE WHEN TG_OP <> 'INSERT' THEN OLD.status END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.status END,
    NULL, NULL, NULL, v_req,
    CASE r.status WHEN 'REJECTED' THEN r.rejection_reason WHEN 'CLOSED' THEN r.close_reason WHEN 'CANCELLED' THEN r.close_reason END,
    TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Purchase Indent line
CREATE OR REPLACE FUNCTION dh_indent_line() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r purchase_indent_lines; v_fields text[]; v_action text; v_no text; v_req text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'CREATE';
  ELSE
    r := NEW;
    IF NEW.is_closed IS DISTINCT FROM OLD.is_closed THEN
      v_action := CASE WHEN NEW.is_closed THEN 'CLOSE' ELSE 'REOPEN' END;
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'created_at']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  SELECT h.indent_no, u.employee_name INTO v_no, v_req
    FROM purchase_indent_headers h LEFT JOIN users u ON u.id = h.requested_by_user_id WHERE h.id = r.indent_id;
  PERFORM zolex_history_add('INDENT', 'Purchase Indent', r.indent_id, v_no, NULL, 'LINE', r.id, r.line_no,
    COALESCE(v_no, '') || '/' || r.line_no, r.item_code, r.item_description, v_action,
    CASE WHEN TG_OP <> 'INSERT' THEN CASE WHEN OLD.is_closed THEN 'CLOSED' ELSE 'OPEN' END END,
    CASE WHEN TG_OP <> 'DELETE' THEN CASE WHEN NEW.is_closed THEN 'CLOSED' ELSE 'OPEN' END END,
    'Indent Qty', CASE WHEN TG_OP <> 'INSERT' THEN OLD.indent_qty END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.indent_qty END,
    v_req, CASE WHEN r.is_closed THEN r.closed_reason END, TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Purchase Order header
CREATE OR REPLACE FUNCTION dh_po_header() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r purchase_order_headers; v_fields text[]; v_action text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'CREATE';
  ELSE
    r := NEW;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_action := zolex_history_status_action(OLD.status, NEW.status);
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'updated_by', 'created_at', 'seed_tag']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  PERFORM zolex_history_add('PO', 'Purchase Order', r.id, r.po_no, NULL, 'DOCUMENT', NULL, NULL, NULL, NULL, NULL,
    v_action, CASE WHEN TG_OP <> 'INSERT' THEN OLD.status END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.status END,
    NULL, NULL, NULL, NULL,
    CASE WHEN r.status IN ('SHORT_CLOSED', 'CANCELLED') THEN r.close_reason END,
    TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Purchase Order line
CREATE OR REPLACE FUNCTION dh_po_line() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r purchase_order_lines; v_fields text[]; v_action text; v_no text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'CREATE';
  ELSE
    r := NEW;
    IF NEW.is_closed IS DISTINCT FROM OLD.is_closed THEN
      v_action := CASE WHEN NEW.is_closed THEN 'CLOSE' ELSE 'REOPEN' END;
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'created_at']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  SELECT h.po_no INTO v_no FROM purchase_order_headers h WHERE h.id = r.po_id;
  PERFORM zolex_history_add('PO', 'Purchase Order', r.po_id, v_no, NULL, 'LINE', r.id, r.line_no,
    COALESCE(v_no, '') || '/' || r.line_no, r.item_code, r.item_description, v_action,
    CASE WHEN TG_OP <> 'INSERT' THEN CASE WHEN OLD.is_closed THEN 'CLOSED' ELSE 'OPEN' END END,
    CASE WHEN TG_OP <> 'DELETE' THEN CASE WHEN NEW.is_closed THEN 'CLOSED' ELSE 'OPEN' END END,
    'PO Qty', CASE WHEN TG_OP <> 'INSERT' THEN OLD.po_qty END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.po_qty END,
    NULL, CASE WHEN r.is_closed THEN r.closed_reason END, TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- GRN header
CREATE OR REPLACE FUNCTION dh_grn_header() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r grn_headers; v_fields text[]; v_action text; v_po text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := CASE WHEN NEW.status = 'POSTED' THEN 'RECEIVE' ELSE 'CREATE' END;
  ELSE
    r := NEW;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_action := CASE WHEN NEW.status = 'POSTED' THEN 'RECEIVE' ELSE zolex_history_status_action(OLD.status, NEW.status) END;
    ELSIF NEW.qc_status IS DISTINCT FROM OLD.qc_status THEN
      v_action := 'QC_DECISION';
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'updated_by', 'created_at', 'seed_tag']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  SELECT p.po_no INTO v_po FROM purchase_order_headers p WHERE p.id = r.po_id;
  PERFORM zolex_history_add('GRN', 'GRN', r.id, r.grn_no, v_po, 'DOCUMENT', NULL, NULL, NULL, NULL, NULL,
    v_action,
    CASE WHEN TG_OP = 'INSERT' THEN NULL WHEN v_action = 'QC_DECISION' THEN 'QC ' || OLD.qc_status ELSE OLD.status END,
    CASE WHEN TG_OP = 'DELETE' THEN NULL WHEN v_action = 'QC_DECISION' THEN 'QC ' || NEW.qc_status ELSE NEW.status END,
    NULL, NULL, NULL, NULL,
    CASE WHEN r.status = 'CANCELLED' THEN r.cancel_reason END,
    TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- GRN line
CREATE OR REPLACE FUNCTION dh_grn_line() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r grn_lines; v_fields text[]; v_action text; v_no text; v_po text; v_label text; v_prev numeric; v_new numeric;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  v_label := 'GRN Qty';
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE'; v_prev := OLD.grn_qty;
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'RECEIVE'; v_new := NEW.grn_qty;
  ELSE
    r := NEW;
    IF NEW.accepted_qty IS DISTINCT FROM OLD.accepted_qty OR NEW.rejected_qty IS DISTINCT FROM OLD.rejected_qty THEN
      v_action := 'QC_DECISION'; v_label := 'Accepted Qty'; v_prev := OLD.accepted_qty; v_new := NEW.accepted_qty;
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'created_at']);
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'created_at']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT'; v_prev := OLD.grn_qty; v_new := NEW.grn_qty;
    END IF;
  END IF;
  SELECT g.grn_no, p.po_no INTO v_no, v_po
    FROM grn_headers g LEFT JOIN purchase_order_headers p ON p.id = g.po_id WHERE g.id = r.grn_id;
  PERFORM zolex_history_add('GRN', 'GRN', r.grn_id, v_no, v_po, 'LINE', r.id, r.line_no,
    COALESCE(v_no, '') || '/' || r.line_no, r.item_code, r.item_description, v_action,
    NULL, NULL, v_label, v_prev, v_new, NULL, NULL, TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Requisition header
CREATE OR REPLACE FUNCTION dh_requisition_header() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r requisition_headers; v_fields text[]; v_action text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'CREATE';
  ELSE
    r := NEW;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_action := zolex_history_status_action(OLD.status, NEW.status);
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'updated_by', 'created_at']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  PERFORM zolex_history_add('REQUISITION', 'Requisition', r.id, r.requisition_no, NULL, 'DOCUMENT', NULL, NULL, NULL, NULL, NULL,
    v_action, CASE WHEN TG_OP <> 'INSERT' THEN OLD.status END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.status END,
    NULL, NULL, NULL,
    CASE WHEN r.employee_code IS NOT NULL AND r.employee_code <> '' THEN r.employee_name || ' (' || r.employee_code || ')' ELSE r.employee_name END,
    CASE WHEN r.status IN ('REJECTED', 'RETURNED') THEN r.hod_decision_reason WHEN r.status IN ('CANCELLED', 'CLOSED') THEN r.close_reason END,
    TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- ── 5. Requisition line short-close (columns first: the line trigger reads them) ──

ALTER TABLE requisition_lines ADD COLUMN IF NOT EXISTS short_closed_qty   NUMERIC(18, 4);
ALTER TABLE requisition_lines ADD COLUMN IF NOT EXISTS short_closed_at    TIMESTAMPTZ;
ALTER TABLE requisition_lines ADD COLUMN IF NOT EXISTS short_closed_by    BIGINT REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE requisition_lines ADD COLUMN IF NOT EXISTS short_close_reason TEXT;
ALTER TABLE requisition_lines DROP CONSTRAINT IF EXISTS chk_requisition_short_close;
ALTER TABLE requisition_lines ADD CONSTRAINT chk_requisition_short_close CHECK (
  short_closed_at IS NULL OR (short_close_reason IS NOT NULL AND length(btrim(short_close_reason)) > 0));

-- Who received the material of an issue slip (Employee / Requested By on the Issue form). NULL on
-- slips issued before 069: they show the requisition's own requester, as before.
ALTER TABLE requisition_issues ADD COLUMN IF NOT EXISTS received_by_user_id BIGINT REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE requisition_issues ADD COLUMN IF NOT EXISTS received_by_code    TEXT;
ALTER TABLE requisition_issues ADD COLUMN IF NOT EXISTS received_by_name    TEXT;

ALTER TABLE requisition_headers DROP CONSTRAINT IF EXISTS chk_requisition_status;
ALTER TABLE requisition_headers ADD CONSTRAINT chk_requisition_status CHECK (status IN (
  'DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'RETURNED',
  'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED', 'CANCELLED'));

-- Requisition line
CREATE OR REPLACE FUNCTION dh_requisition_line() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r requisition_lines; v_fields text[]; v_action text; v_no text; v_req text; v_label text;
        v_prev numeric; v_new numeric; v_ps text; v_ns text; v_reason text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  v_label := 'Requested Qty';
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE'; v_prev := OLD.requested_qty;
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'CREATE'; v_new := NEW.requested_qty;
  ELSE
    r := NEW;
    IF NEW.short_closed_at IS DISTINCT FROM OLD.short_closed_at THEN
      IF NEW.short_closed_at IS NOT NULL THEN
        v_action := 'SHORT_CLOSE'; v_ps := 'OPEN'; v_ns := 'SHORT_CLOSED'; v_reason := NEW.short_close_reason;
        v_label := 'Short-closed Qty'; v_new := NEW.short_closed_qty;
      ELSE
        v_action := 'REOPEN'; v_ps := 'SHORT_CLOSED'; v_ns := 'OPEN';
        v_label := 'Short-closed Qty'; v_prev := OLD.short_closed_qty; v_new := 0;
      END IF;
    ELSIF NEW.approved_qty IS DISTINCT FROM OLD.approved_qty THEN
      v_action := CASE WHEN NEW.approved_qty IS NULL THEN 'EDIT' ELSE 'APPROVE' END;
      v_label := 'Approved Qty'; v_prev := OLD.approved_qty; v_new := NEW.approved_qty; v_reason := NULLIF(NEW.approval_note, '');
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'created_at']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT'; v_prev := OLD.requested_qty; v_new := NEW.requested_qty;
    END IF;
  END IF;
  SELECT h.requisition_no,
         CASE WHEN h.employee_code IS NOT NULL AND h.employee_code <> '' THEN h.employee_name || ' (' || h.employee_code || ')' ELSE h.employee_name END
    INTO v_no, v_req
    FROM requisition_headers h WHERE h.id = r.requisition_id;
  PERFORM zolex_history_add('REQUISITION', 'Requisition', r.requisition_id, v_no, NULL, 'LINE', r.id, r.line_no,
    COALESCE(v_no, '') || '/' || r.line_no, r.item_code, r.item_description, v_action,
    v_ps, v_ns, v_label, v_prev, v_new, v_req, v_reason, TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Requisition issue slip (header)
CREATE OR REPLACE FUNCTION dh_requisition_issue() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r requisition_issues; v_action text; v_no text; v_req text; v_fields text[];
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'ISSUE';
  ELSE
    r := NEW;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_action := zolex_history_status_action(OLD.status, NEW.status);
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['created_at']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  SELECT h.requisition_no,
         CASE WHEN h.employee_code IS NOT NULL AND h.employee_code <> '' THEN h.employee_name || ' (' || h.employee_code || ')' ELSE h.employee_name END
    INTO v_no, v_req
    FROM requisition_headers h WHERE h.id = r.requisition_id;
  PERFORM zolex_history_add('REQUISITION_ISSUE', 'Requisition Issue Slip', r.id, r.issue_slip_no, v_no, 'DOCUMENT',
    NULL, NULL, NULL, NULL, NULL, v_action,
    CASE WHEN TG_OP <> 'INSERT' THEN OLD.status END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.status END,
    NULL, NULL, NULL,
    -- Requested By stays the requisition's requester; who collected the material is said in the comments.
    v_req,
    CASE WHEN r.status = 'REVERSED' THEN r.reversal_reason
         WHEN NULLIF(r.received_by_name, '') IS NOT NULL THEN 'Received by ' || r.received_by_name || COALESCE(' (' || NULLIF(r.received_by_code, '') || ')', '') END,
    TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Requisition issue slip line (quantities live here; a reversal is recorded on the slip)
CREATE OR REPLACE FUNCTION dh_requisition_issue_line() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r requisition_issue_lines; v_action text; v_slip text; v_req_no text; v_line_no integer;
        v_code text; v_desc text; v_req text; v_fields text[];
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'ISSUE';
  ELSE
    r := NEW;
    v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['created_at']);
    IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
    v_action := 'EDIT';
  END IF;
  SELECT ri.issue_slip_no, h.requisition_no,
         CASE WHEN h.employee_code IS NOT NULL AND h.employee_code <> '' THEN h.employee_name || ' (' || h.employee_code || ')' ELSE h.employee_name END
    INTO v_slip, v_req_no, v_req
    FROM requisition_issues ri LEFT JOIN requisition_headers h ON h.id = ri.requisition_id
   WHERE ri.id = r.requisition_issue_id;
  SELECT rl.line_no, rl.item_code, rl.item_description INTO v_line_no, v_code, v_desc
    FROM requisition_lines rl WHERE rl.id = r.requisition_line_id;
  PERFORM zolex_history_add('REQUISITION_ISSUE', 'Requisition Issue Slip', r.requisition_issue_id, v_slip, v_req_no, 'LINE',
    r.id, v_line_no, COALESCE(v_req_no, '') || '/' || COALESCE(v_line_no::text, ''), v_code, v_desc, v_action,
    NULL, NULL, 'Issue Qty', CASE WHEN TG_OP <> 'INSERT' THEN OLD.issue_qty END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.issue_qty END,
    v_req, NULLIF(r.remarks, ''), TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Direct issue (header)
CREATE OR REPLACE FUNCTION dh_direct_issue() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r direct_issue_headers; v_action text; v_fields text[];
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'ISSUE';
  ELSE
    r := NEW;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_action := zolex_history_status_action(OLD.status, NEW.status);
    ELSE
      v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['updated_at', 'created_at']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  PERFORM zolex_history_add('DIRECT_ISSUE', 'Direct Issue', r.id, r.issue_no, NULL, 'DOCUMENT', NULL, NULL, NULL, NULL, NULL,
    v_action, CASE WHEN TG_OP <> 'INSERT' THEN OLD.status END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.status END,
    'Total Qty', CASE WHEN TG_OP = 'UPDATE' THEN OLD.total_qty END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.total_qty END,
    CASE WHEN r.recipient_employee_code IS NOT NULL AND r.recipient_employee_code <> '' THEN r.recipient_name || ' (' || r.recipient_employee_code || ')' ELSE r.recipient_name END,
    CASE WHEN r.status = 'CANCELLED' THEN r.cancel_reason ELSE NULLIF(r.purpose, '') END,
    TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Direct issue line
CREATE OR REPLACE FUNCTION dh_direct_issue_line() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE r direct_issue_lines; v_action text; v_no text; v_req text; v_fields text[];
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; v_action := 'DELETE';
  ELSIF TG_OP = 'INSERT' THEN r := NEW; v_action := 'ISSUE';
  ELSE
    r := NEW;
    v_fields := zolex_history_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['created_at']);
    IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
    v_action := 'EDIT';
  END IF;
  SELECT h.issue_no,
         CASE WHEN h.recipient_employee_code IS NOT NULL AND h.recipient_employee_code <> '' THEN h.recipient_name || ' (' || h.recipient_employee_code || ')' ELSE h.recipient_name END
    INTO v_no, v_req
    FROM direct_issue_headers h WHERE h.id = r.direct_issue_id;
  PERFORM zolex_history_add('DIRECT_ISSUE', 'Direct Issue', r.direct_issue_id, v_no, NULL, 'LINE', r.id, r.line_no,
    COALESCE(v_no, '') || '/' || r.line_no, r.item_code, r.item_description, v_action, NULL, NULL,
    'Issue Qty', CASE WHEN TG_OP <> 'INSERT' THEN OLD.issue_qty END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.issue_qty END,
    v_req, NULLIF(r.remarks, ''), TG_TABLE_NAME, r.id, v_fields);
  RETURN NULL;
END $fn$;

-- Job Work registers (one row = one item entry of a challan / DC / gate pass). Generic over
-- the six tables through to_jsonb, so a column the Job Work package adds never breaks it.
-- TG_ARGV: 0 document type, 1 number column, 2 status column ('' = none), 3 quantity column,
--          4 quantity label, 5 entry action on INSERT (ISSUE / RECEIVE), 6 related number column ('' = none),
--          7 requester column ('' = none)
CREATE OR REPLACE FUNCTION dh_job_work() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE j jsonb; o jsonb; v_action text; v_fields text[]; v_ps text; v_ns text;
BEGIN
  IF zolex_history_maintenance() THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN j := to_jsonb(OLD); ELSE j := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' THEN o := to_jsonb(OLD); END IF;
  IF TG_OP = 'INSERT' THEN v_action := TG_ARGV[5];
  ELSIF TG_OP = 'DELETE' THEN v_action := 'DELETE';
  ELSE
    IF TG_ARGV[2] <> '' AND (o ->> TG_ARGV[2]) IS DISTINCT FROM (j ->> TG_ARGV[2]) THEN
      v_action := zolex_history_status_action(o ->> TG_ARGV[2], j ->> TG_ARGV[2]);
      v_ps := o ->> TG_ARGV[2]; v_ns := j ->> TG_ARGV[2];
    ELSE
      v_fields := zolex_history_changed(o, j, ARRAY['updated_at', 'created_at']);
      IF cardinality(v_fields) = 0 THEN RETURN NULL; END IF;
      v_action := 'EDIT';
    END IF;
  END IF;
  IF TG_OP <> 'UPDATE' AND TG_ARGV[2] <> '' THEN
    IF TG_OP = 'INSERT' THEN v_ns := j ->> TG_ARGV[2]; ELSE v_ps := j ->> TG_ARGV[2]; END IF;
  END IF;
  PERFORM zolex_history_add('JOB_WORK', TG_ARGV[0], (j ->> 'id')::bigint, j ->> TG_ARGV[1],
    CASE WHEN TG_ARGV[6] <> '' THEN j ->> TG_ARGV[6] END, 'LINE', (j ->> 'id')::bigint, NULL,
    COALESCE(j ->> 'unique_code', j ->> 'receipt_no', j ->> 'sr_no'),
    j ->> 'item_code', COALESCE(j ->> 'item_name', j ->> 'item_description'), v_action, v_ps, v_ns,
    TG_ARGV[4],
    CASE WHEN TG_OP = 'UPDATE' THEN NULLIF(o ->> TG_ARGV[3], '')::numeric WHEN TG_OP = 'DELETE' THEN NULLIF(j ->> TG_ARGV[3], '')::numeric END,
    CASE WHEN TG_OP <> 'DELETE' THEN NULLIF(j ->> TG_ARGV[3], '')::numeric END,
    CASE WHEN TG_ARGV[7] <> '' THEN j ->> TG_ARGV[7] END,
    NULLIF(COALESCE(j ->> 'remarks', ''), ''), TG_TABLE_NAME, (j ->> 'id')::bigint, v_fields,
    CASE WHEN TG_OP = 'INSERT' AND upper(COALESCE(j ->> 'source', '')) = 'SHEET' THEN 'GOOGLE_SHEET' END);
  RETURN NULL;
END $fn$;

-- ── 6. Attach ────────────────────────────────────────────────────────────────

DROP TRIGGER IF EXISTS trg_dh_indent_header ON purchase_indent_headers;
CREATE TRIGGER trg_dh_indent_header AFTER INSERT OR UPDATE OR DELETE ON purchase_indent_headers
  FOR EACH ROW EXECUTE FUNCTION dh_indent_header();
DROP TRIGGER IF EXISTS trg_dh_indent_line ON purchase_indent_lines;
CREATE TRIGGER trg_dh_indent_line AFTER INSERT OR UPDATE OR DELETE ON purchase_indent_lines
  FOR EACH ROW EXECUTE FUNCTION dh_indent_line();
DROP TRIGGER IF EXISTS trg_dh_po_header ON purchase_order_headers;
CREATE TRIGGER trg_dh_po_header AFTER INSERT OR UPDATE OR DELETE ON purchase_order_headers
  FOR EACH ROW EXECUTE FUNCTION dh_po_header();
DROP TRIGGER IF EXISTS trg_dh_po_line ON purchase_order_lines;
CREATE TRIGGER trg_dh_po_line AFTER INSERT OR UPDATE OR DELETE ON purchase_order_lines
  FOR EACH ROW EXECUTE FUNCTION dh_po_line();
DROP TRIGGER IF EXISTS trg_dh_grn_header ON grn_headers;
CREATE TRIGGER trg_dh_grn_header AFTER INSERT OR UPDATE OR DELETE ON grn_headers
  FOR EACH ROW EXECUTE FUNCTION dh_grn_header();
DROP TRIGGER IF EXISTS trg_dh_grn_line ON grn_lines;
CREATE TRIGGER trg_dh_grn_line AFTER INSERT OR UPDATE OR DELETE ON grn_lines
  FOR EACH ROW EXECUTE FUNCTION dh_grn_line();
DROP TRIGGER IF EXISTS trg_dh_requisition_header ON requisition_headers;
CREATE TRIGGER trg_dh_requisition_header AFTER INSERT OR UPDATE OR DELETE ON requisition_headers
  FOR EACH ROW EXECUTE FUNCTION dh_requisition_header();
DROP TRIGGER IF EXISTS trg_dh_requisition_line ON requisition_lines;
CREATE TRIGGER trg_dh_requisition_line AFTER INSERT OR UPDATE OR DELETE ON requisition_lines
  FOR EACH ROW EXECUTE FUNCTION dh_requisition_line();
DROP TRIGGER IF EXISTS trg_dh_requisition_issue ON requisition_issues;
CREATE TRIGGER trg_dh_requisition_issue AFTER INSERT OR UPDATE OR DELETE ON requisition_issues
  FOR EACH ROW EXECUTE FUNCTION dh_requisition_issue();
DROP TRIGGER IF EXISTS trg_dh_requisition_issue_line ON requisition_issue_lines;
CREATE TRIGGER trg_dh_requisition_issue_line AFTER INSERT OR UPDATE OR DELETE ON requisition_issue_lines
  FOR EACH ROW EXECUTE FUNCTION dh_requisition_issue_line();
DROP TRIGGER IF EXISTS trg_dh_direct_issue ON direct_issue_headers;
CREATE TRIGGER trg_dh_direct_issue AFTER INSERT OR UPDATE OR DELETE ON direct_issue_headers
  FOR EACH ROW EXECUTE FUNCTION dh_direct_issue();
DROP TRIGGER IF EXISTS trg_dh_direct_issue_line ON direct_issue_lines;
CREATE TRIGGER trg_dh_direct_issue_line AFTER INSERT OR UPDATE OR DELETE ON direct_issue_lines
  FOR EACH ROW EXECUTE FUNCTION dh_direct_issue_line();

DROP TRIGGER IF EXISTS trg_dh_jw_fms_outward ON jw_fms_outward;
CREATE TRIGGER trg_dh_jw_fms_outward AFTER INSERT OR UPDATE OR DELETE ON jw_fms_outward
  FOR EACH ROW EXECUTE FUNCTION dh_job_work('Job Work FMS Outward', 'dc_no', 'status', 'qty_nos', 'Outward Qty', 'ISSUE', 'unique_code', 'requested_by');
DROP TRIGGER IF EXISTS trg_dh_jw_fms_inward ON jw_fms_inward;
CREATE TRIGGER trg_dh_jw_fms_inward AFTER INSERT OR UPDATE OR DELETE ON jw_fms_inward
  FOR EACH ROW EXECUTE FUNCTION dh_job_work('Job Work FMS Inward', 'receipt_no', '', 'received_qty', 'Received Qty', 'RECEIVE', 'delivery_challan_no', '');
DROP TRIGGER IF EXISTS trg_dh_jw_conversion_outward ON jw_conversion_outward;
CREATE TRIGGER trg_dh_jw_conversion_outward AFTER INSERT OR UPDATE OR DELETE ON jw_conversion_outward
  FOR EACH ROW EXECUTE FUNCTION dh_job_work('Job Work Conversion Outward', 'challan_no', 'status', 'outward_qty', 'Outward Qty', 'ISSUE', '', '');
DROP TRIGGER IF EXISTS trg_dh_jw_conversion_inward ON jw_conversion_inward;
CREATE TRIGGER trg_dh_jw_conversion_inward AFTER INSERT OR UPDATE OR DELETE ON jw_conversion_inward
  FOR EACH ROW EXECUTE FUNCTION dh_job_work('Job Work Conversion Inward', 'receipt_no', '', 'received_qty', 'Received Qty', 'RECEIVE', 'challan_no', '');
DROP TRIGGER IF EXISTS trg_dh_jw_gate_pass_outward ON jw_gate_pass_outward;
CREATE TRIGGER trg_dh_jw_gate_pass_outward AFTER INSERT OR UPDATE OR DELETE ON jw_gate_pass_outward
  FOR EACH ROW EXECUTE FUNCTION dh_job_work('Returnable Gate Pass Outward', 'gate_pass_no', 'closure_status', 'issue_qty', 'Issue Qty', 'ISSUE', '', '');
DROP TRIGGER IF EXISTS trg_dh_jw_gate_pass_inward ON jw_gate_pass_inward;
CREATE TRIGGER trg_dh_jw_gate_pass_inward AFTER INSERT OR UPDATE OR DELETE ON jw_gate_pass_inward
  FOR EACH ROW EXECUTE FUNCTION dh_job_work('Returnable Gate Pass Inward', 'receipt_no', '', 'receive_qty', 'Received Qty', 'RECEIVE', 'gate_pass_no', '');

-- ── 7. Requisition balance views with short-close ────────────────────────────
-- Every existing column keeps its name, type and position (migration 036); the
-- short-close columns are appended. CLOSED joins the approved family, a
-- short-closed line has nothing pending and reads SHORT_CLOSED (unless it was
-- issued in full anyway), and the header's store status reads CLOSED.

CREATE OR REPLACE VIEW v_requisition_line_balance AS
SELECT
    rl.id                                AS requisition_line_id,
    rl.requisition_id,
    rh.requisition_no,
    rh.requisition_date,
    rh.status                            AS requisition_status,
    rh.department_id,
    rh.hod_user_id,
    rh.requester_user_id,
    rl.line_no,
    rl.item_id,
    rl.item_code,
    rl.item_description,
    rl.main_group_name,
    rl.uom_id,
    rl.requested_qty,
    COALESCE(iss.issued_qty, 0)::NUMERIC(18, 4)  AS issued_qty,
    CASE
      WHEN rh.status IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED') AND rl.short_closed_at IS NULL
        THEN GREATEST(COALESCE(rl.approved_qty, rl.requested_qty) - COALESCE(iss.issued_qty, 0), 0)
      ELSE 0
    END::NUMERIC(18, 4)                                                        AS pending_qty,
    GREATEST(COALESCE(iss.issued_qty, 0) - COALESCE(rl.approved_qty, rl.requested_qty), 0)::NUMERIC(18, 4) AS excess_qty,
    CASE
      WHEN rh.status NOT IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED') THEN rh.status
      WHEN COALESCE(rl.approved_qty, rl.requested_qty) <= 0
           AND COALESCE(iss.issued_qty, 0) <= 0                                THEN 'NOT_APPROVED'
      WHEN COALESCE(iss.issued_qty, 0) >= COALESCE(rl.approved_qty, rl.requested_qty) THEN 'FULLY_ISSUED'
      WHEN rl.short_closed_at IS NOT NULL                                      THEN 'SHORT_CLOSED'
      WHEN COALESCE(iss.issued_qty, 0) <= 0                                    THEN 'PENDING'
      ELSE 'PARTIALLY_ISSUED'
    END                                                                        AS line_status,
    iss.issue_count::INT                                                       AS issue_count,
    iss.last_issue_date,
    (CASE
      WHEN rh.status IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED')
        THEN COALESCE(rl.approved_qty, rl.requested_qty)
      ELSE rl.approved_qty
    END)::NUMERIC(18, 4)                                                       AS approved_qty,
    rl.short_closed_qty,
    rl.short_closed_at,
    rl.short_closed_by,
    rl.short_close_reason
FROM requisition_lines rl
JOIN requisition_headers rh ON rh.id = rl.requisition_id
LEFT JOIN (
  SELECT ril.requisition_line_id, SUM(ril.issue_qty) AS issued_qty,
         COUNT(*) AS issue_count, MAX(ril.created_at) AS last_issue_date
    FROM requisition_issue_lines ril
    JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
   WHERE ri.status = 'POSTED'
   GROUP BY ril.requisition_line_id
) iss ON iss.requisition_line_id = rl.id;

CREATE OR REPLACE VIEW v_requisition_header_balance AS
SELECT
    rh.id                                              AS requisition_id,
    rh.requisition_no,
    rh.status,
    rh.requisition_date,
    COUNT(b.requisition_line_id)::INT                  AS line_count,
    COALESCE(SUM(b.requested_qty), 0)::NUMERIC(18, 4)  AS total_requested_qty,
    COALESCE(SUM(b.issued_qty), 0)::NUMERIC(18, 4)     AS total_issued_qty,
    COALESCE(SUM(b.pending_qty), 0)::NUMERIC(18, 4)    AS total_pending_qty,
    COALESCE(SUM(b.excess_qty), 0)::NUMERIC(18, 4)     AS total_excess_qty,
    CASE
      WHEN rh.status IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED') THEN 'APPROVED'
      WHEN rh.status = 'REJECTED' THEN 'REJECTED'
      WHEN rh.status = 'RETURNED' THEN 'RETURNED'
      WHEN rh.status = 'PENDING_APPROVAL' AND rh.hod_user_id IS NULL THEN 'NO_HOD'
      WHEN rh.status IN ('DRAFT', 'PENDING_APPROVAL') THEN 'PENDING'
      WHEN rh.status = 'CANCELLED' THEN
        CASE
          WHEN rh.hod_decided_at IS NULL THEN 'PENDING'
          WHEN rh.hod_decision_reason IS NULL THEN 'APPROVED'
          ELSE 'REJECTED'
        END
      ELSE 'PENDING'
    END                                                                        AS hod_status,
    CASE
      WHEN rh.status NOT IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED') THEN 'NOTHING_TO_ISSUE'
      WHEN rh.status = 'CLOSED' THEN 'CLOSED'
      WHEN COUNT(b.requisition_line_id) > 0
           AND COALESCE(SUM(b.pending_qty), 0) <= 0
        THEN 'ISSUED'
      ELSE 'PENDING'
    END                                                                        AS store_status,
    SUM(b.approved_qty)::NUMERIC(18, 4)                AS total_approved_qty,
    COUNT(b.short_closed_at)::INT                      AS short_closed_lines,
    COALESCE(SUM(b.short_closed_qty), 0)::NUMERIC(18, 4) AS total_short_closed_qty
FROM requisition_headers rh
LEFT JOIN v_requisition_line_balance b ON b.requisition_id = rh.id
GROUP BY rh.id, rh.requisition_no, rh.status, rh.requisition_date,
         rh.hod_decided_at, rh.hod_decision_reason, rh.hod_user_id;
