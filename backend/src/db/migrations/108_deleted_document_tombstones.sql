-- Migration 108: tombstones of permanently deleted documents (owner directive 3-Dec-2026, item 7).
--
-- Every Admin permanent delete (modules/admin/permanent-delete.ts) writes one row here, in the same
-- transaction as the delete, for EVERY deleted document — ERP-issued or sheet-imported. The 15-minute
-- sheet importer skips a sheet document only when a tombstone with the same type and number exists AND
-- the sheet document's item codes overlap item_codes, so deleting a cancelled ERP test document (other
-- items) still lets the genuine sheet document with that number import. Not unique on purpose: a number
-- may be deleted more than once. The full JSON snapshot of the deleted rows is the audit_logs row
-- audit_log_id names.
--
-- doc_type: 'INDENT' | 'PO' | 'GRN' | 'REQUISITION' | 'REQUISITION_ISSUE' | 'DIRECT_ISSUE'
--           | 'QC_INSPECTION' | 'AUTO_INDENT'
-- doc_no_norm: upper(btrim(doc_no)), set by the app; item_codes: upper(btrim(item_code)) of the
-- deleted lines, each code once; was_sheet_owned: the header's created_by was NULL when it was deleted.
-- allow_reimport: TRUE only for an Admin's "test data" delete (body allowReimport: true): the document was
-- test data and its number belongs to a genuine sheet document, so the importer IGNORES this tombstone
-- (the audit snapshot is written all the same). Every other delete keeps FALSE.

CREATE TABLE IF NOT EXISTS deleted_document_tombstones (
  id BIGSERIAL PRIMARY KEY,
  doc_type TEXT NOT NULL,
  doc_no TEXT NOT NULL,
  doc_no_norm TEXT NOT NULL,
  item_codes TEXT[] NOT NULL DEFAULT '{}',
  was_sheet_owned BOOLEAN NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_by BIGINT,
  audit_log_id BIGINT,
  reason TEXT,
  allow_reimport BOOLEAN NOT NULL DEFAULT false
);
-- A database that ran an earlier draft of this migration (test copies only) gets the column too.
ALTER TABLE deleted_document_tombstones ADD COLUMN IF NOT EXISTS allow_reimport BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS deleted_document_tombstones_lookup ON deleted_document_tombstones (doc_type, doc_no_norm);
