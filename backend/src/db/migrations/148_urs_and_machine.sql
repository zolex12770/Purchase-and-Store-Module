-- ============================================================================
-- 148 - URS (User Requirement Specification) for new items, and the machine on indent and PO lines
--       (owner directive 5-Dec-2026 "URS SYSTEM IMPLEMENTATION").
--
-- URS is part of the indent (or of a Direct PO): one URS per indent line, or per Direct-PO line, never
-- a separate transaction. It records two supplier quotations, the final supplier and negotiated rate,
-- the technical specification, the purpose ("priority") ticks, the purchase type, the machine, and
-- placeholders for the HOD / G.M / M.D signatures that are signed BY HAND on the printed URS: there is no
-- electronic G.M / M.D approval anywhere.
--
-- Machine on lines: the Machine Master (lookups category MACHINE, parent = its DEPARTMENT). The line keeps
-- the machine id plus a snapshot of its number and department as they were when chosen, so later renames
-- in the Machine sheet do not rewrite what was printed. All columns are nullable: nothing existing changes.
--
-- The URS number is URS/<id, 5 digits>, derived from the never-reused id.
-- A URS change re-queues the indent's Purchase FMS write-back (column L = URS link, M = status).
-- Rollback: deploy/windows/rollback-148.sql (refuses while any URS exists or any line has a machine).
-- ============================================================================

-- 1. Machine on indent lines and PO lines.
ALTER TABLE purchase_indent_lines ADD COLUMN IF NOT EXISTS machine_id BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL;
ALTER TABLE purchase_indent_lines ADD COLUMN IF NOT EXISTS machine_no TEXT NULL;
ALTER TABLE purchase_indent_lines ADD COLUMN IF NOT EXISTS machine_department_id BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL;
ALTER TABLE purchase_order_lines  ADD COLUMN IF NOT EXISTS machine_id BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL;
ALTER TABLE purchase_order_lines  ADD COLUMN IF NOT EXISTS machine_no TEXT NULL;
ALTER TABLE purchase_order_lines  ADD COLUMN IF NOT EXISTS machine_department_id BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ix_indent_lines_machine ON purchase_indent_lines (machine_id) WHERE machine_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_po_lines_machine ON purchase_order_lines (machine_id) WHERE machine_id IS NOT NULL;

-- 2. URS forms.
CREATE TABLE IF NOT EXISTS urs_forms (
  id                      BIGSERIAL PRIMARY KEY,
  urs_no                  TEXT GENERATED ALWAYS AS ('URS/' || lpad(id::text, 5, '0')) STORED,
  -- exactly one link: an indent line, or a Direct-PO line
  indent_id               BIGINT NULL REFERENCES purchase_indent_headers (id) ON DELETE CASCADE,
  indent_line_id          BIGINT NULL REFERENCES purchase_indent_lines (id) ON DELETE CASCADE,
  po_id                   BIGINT NULL REFERENCES purchase_order_headers (id) ON DELETE CASCADE,
  po_line_id              BIGINT NULL REFERENCES purchase_order_lines (id) ON DELETE CASCADE,
  item_id                 BIGINT NOT NULL REFERENCES items (id) ON DELETE RESTRICT,
  item_code               TEXT NOT NULL,
  item_description        TEXT NOT NULL,
  -- A. supplier quotations, kept separately from the final choice
  supplier1_id            BIGINT NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
  supplier1_rate          NUMERIC(18, 4) NULL,
  supplier1_uom_id        BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL,
  supplier1_quotation     TEXT NOT NULL DEFAULT '',
  supplier2_id            BIGINT NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
  supplier2_rate          NUMERIC(18, 4) NULL,
  supplier2_uom_id        BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL,
  supplier2_quotation     TEXT NOT NULL DEFAULT '',
  final_supplier_id       BIGINT NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
  final_rate              NUMERIC(18, 4) NULL,
  -- B. technical specification
  technical_specification TEXT NOT NULL DEFAULT '',
  required_specification  TEXT NOT NULL DEFAULT '',
  technical_remarks       TEXT NOT NULL DEFAULT '',
  additional_details      TEXT NOT NULL DEFAULT '',
  -- C. purpose / priority (several may be ticked)
  priority_breakdown      BOOLEAN NOT NULL DEFAULT FALSE,
  priority_pm             BOOLEAN NOT NULL DEFAULT FALSE,
  priority_stock          BOOLEAN NOT NULL DEFAULT FALSE,
  priority_improvement    BOOLEAN NOT NULL DEFAULT FALSE,
  priority_red_tag        BOOLEAN NOT NULL DEFAULT FALSE,
  priority_project        BOOLEAN NOT NULL DEFAULT FALSE,
  -- D. purchase type
  purchase_type           TEXT NOT NULL DEFAULT 'NEW_PURCHASE',
  -- machine (snapshot as chosen)
  machine_id              BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL,
  machine_no              TEXT NULL,
  machine_department_id   BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL,
  -- E. manual signature placeholders (signed by hand on the printed URS; never set by the system)
  hod_signature           TEXT NOT NULL DEFAULT '',
  gm_signature            TEXT NOT NULL DEFAULT '',
  md_signature            TEXT NOT NULL DEFAULT '',
  remarks                 TEXT NOT NULL DEFAULT '',
  -- the ERP link that opens this URS and its PDF (written to Purchase FMS column L)
  pdf_url                 TEXT NULL,
  created_by              BIGINT NULL REFERENCES users (id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by              BIGINT NULL REFERENCES users (id) ON DELETE SET NULL,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_urs_link CHECK (
    (indent_line_id IS NOT NULL AND indent_id IS NOT NULL AND po_line_id IS NULL AND po_id IS NULL)
    OR (po_line_id IS NOT NULL AND po_id IS NOT NULL AND indent_line_id IS NULL AND indent_id IS NULL)),
  CONSTRAINT chk_urs_purchase_type CHECK (purchase_type IN ('NEW_PURCHASE', 'JOB_WORK')),
  CONSTRAINT chk_urs_rates CHECK (
    (supplier1_rate IS NULL OR supplier1_rate >= 0) AND (supplier2_rate IS NULL OR supplier2_rate >= 0)
    AND (final_rate IS NULL OR final_rate >= 0)),
  CONSTRAINT chk_urs_rate_has_supplier CHECK (
    (supplier1_rate IS NULL OR supplier1_id IS NOT NULL) AND (supplier2_rate IS NULL OR supplier2_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_urs_indent_line ON urs_forms (indent_line_id) WHERE indent_line_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_urs_po_line ON urs_forms (po_line_id) WHERE po_line_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_urs_indent ON urs_forms (indent_id) WHERE indent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_urs_po ON urs_forms (po_id) WHERE po_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_urs_item ON urs_forms (item_id);
CREATE INDEX IF NOT EXISTS ix_urs_machine ON urs_forms (machine_id) WHERE machine_id IS NOT NULL;

COMMENT ON TABLE urs_forms IS 'URS (User Requirement Specification) of one indent line or one Direct-PO line (migration 148). G.M / M.D sign the printed URS by hand.';

-- 3. A URS change re-queues the indent's Purchase FMS write-back (columns L/M). The enqueue function
--    itself skips sheet-owned indents, business imports and history restores.
CREATE OR REPLACE FUNCTION trg_urs_fms_writeback()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.indent_id IS NOT NULL THEN
    PERFORM fms_writeback_enqueue('INDENT', OLD.indent_id);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.indent_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.indent_id IS DISTINCT FROM OLD.indent_id) THEN
    PERFORM fms_writeback_enqueue('INDENT', NEW.indent_id);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_urs_fms_writeback ON urs_forms;
CREATE TRIGGER trg_urs_fms_writeback AFTER INSERT OR UPDATE OR DELETE ON urs_forms
  FOR EACH ROW EXECUTE FUNCTION trg_urs_fms_writeback();

-- 4. The URS is a printable soft-copy document like the others (print register).
ALTER TABLE document_prints DROP CONSTRAINT IF EXISTS document_prints_doc_type_check;
ALTER TABLE document_prints ADD CONSTRAINT document_prints_doc_type_check
  CHECK (doc_type IN ('INDENT', 'PO', 'GRN', 'REQUISITION', 'ISSUE_SLIP', 'URS'));

-- 5. Switch: a line whose item has never been indented, ordered or received needs a URS before the indent
--    is submitted for approval (and before a Direct PO with such an item is issued). ON for a database that
--    already holds indents (the live ERP); a brand-new empty database (test suites, a fresh install) gets no row,
--    which reads as OFF, so it can be switched on deliberately once its item history exists.
INSERT INTO app_settings (key, value, description)
SELECT 'urs.required_for_new_items', 'true'::jsonb,
       'URS (migration 148): an item with no earlier indent, purchase order or receipt needs a URS before its indent is submitted / its Direct PO is issued.'
 WHERE EXISTS (SELECT 1 FROM purchase_indent_headers)
ON CONFLICT (key) DO NOTHING;
