-- ============================================================================
-- 060_document_prints.sql — print register of the soft-copy documents (p2-docs)
--
-- One row per printed document (Purchase Indent, Purchase Order, GRN,
-- Requisition Slip, Material Issue Slip): how many copies were printed or
-- downloaded as PDF, and who printed the first and the latest one. The
-- documents read it to mark every copy after the first as a REPRINT. Each
-- print is also written to audit_logs (action PRINT) with its copy number.
--
-- doc_id is the id of the document's header row in its own table
-- (purchase_indent_headers, purchase_order_headers, grn_headers,
-- requisition_headers, requisition_issues); doc_no is kept so the register
-- still reads on its own. The printers' names are stored next to their user
-- ids, so a restore that blanks a user still shows who printed.
-- ============================================================================

CREATE TABLE IF NOT EXISTS document_prints (
  id                     BIGSERIAL PRIMARY KEY,
  doc_type               TEXT NOT NULL CHECK (doc_type IN ('INDENT', 'PO', 'GRN', 'REQUISITION', 'ISSUE_SLIP')),
  doc_id                 BIGINT NOT NULL,
  doc_no                 TEXT NOT NULL,
  print_count            INTEGER NOT NULL DEFAULT 0 CHECK (print_count >= 0),
  first_printed_at       TIMESTAMPTZ,
  first_printed_by       BIGINT REFERENCES users(id) ON DELETE SET NULL,
  first_printed_by_name  TEXT,
  last_printed_at        TIMESTAMPTZ,
  last_printed_by        BIGINT REFERENCES users(id) ON DELETE SET NULL,
  last_printed_by_name   TEXT,
  last_channel           TEXT CHECK (last_channel IN ('PRINT', 'PDF')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_document_prints UNIQUE (doc_type, doc_id)
);

CREATE INDEX IF NOT EXISTS idx_document_prints_doc_no ON document_prints (doc_type, doc_no);
