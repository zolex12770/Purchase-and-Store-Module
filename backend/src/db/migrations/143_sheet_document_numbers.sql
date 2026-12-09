-- ============================================================================
-- 143 — Numbers the Google Sheets already use (owner addendum, 2026-12-04).
--
-- The ERP issued PO Z/SS/01271 on 1-Dec while the Purchase FMS already used that number for
-- another PO (ZI/SS/1125's), which the sync was holding back: the numbering looked only at the
-- ERP's own tables. Every sync run now records the Indent / PO / GRN numbers its tabs list, per
-- financial year, and the numbering (domain/numbering.ts permanentNumberTaken) never issues one.
-- ============================================================================

CREATE TABLE IF NOT EXISTS sheet_document_numbers (
  doc_type       TEXT        NOT NULL CHECK (doc_type IN ('INDENT', 'PO', 'GRN')),
  financial_year TEXT        NOT NULL,
  doc_no         TEXT        NOT NULL,              -- upper case, trimmed
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_job_id    BIGINT,
  PRIMARY KEY (doc_type, financial_year, doc_no)
);
