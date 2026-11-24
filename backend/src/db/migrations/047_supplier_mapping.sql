-- ============================================================================
-- 047 — Supplier mapping integrity (Release 1, package WP0)
--
-- Measured on the backup of 2026-11-24 03:33 UTC (schema 046): 74 supplier records are not
-- Supplier Master records, and 232 POs + 301 GRNs sit on them, all shown as ordinary suppliers:
--   * 73 records the Google sync made from a sheet cell it could not match (code SUP_ + 6
--     random characters), one of them 'General Supplier', made for blank cells;
--   * 1 placeholder of the one-off store re-import, SUP-UNSPECIFIED "Unspecified / Direct
--     Store Inward" (242 posted GRNs).
--
-- This migration only CLASSIFIES and REGISTERS. It changes no document's supplier, deletes
-- nothing and makes no proposal (owner default D-E): corrections are made later, one by one or
-- through the audited bulk action, by a user holding supplier.approve.
--
--   1. suppliers: origin + verification status, the alias link of a merged record.
--   2. purchase_order_headers / grn_headers: the supplier cell as the sheet gave it.
--   3. supplier_mapping_exceptions: the register of documents whose supplier is not verified.
--   4. Two SQL helpers that normalise supplier names, shared by the sync and the scan.
--
-- The right supplier.approve is NOT granted here: it is new to the catalogue
-- (auth/permissions.ts), and seedRoles grants a brand-new code to the existing roles that list
-- it by default (SUPER_ADMIN, PURCHASE_HEAD) at the next start.
--
-- The backfill statements below are repeated, word for word, in db/schema-backfills.ts: a
-- restore of a backup taken before this migration runs them again, so the records the sync made
-- never come back VERIFIED (tests/supplier-mapping-schema.test.ts checks both copies agree).
-- ============================================================================

-- 4. Name keys. supplier_name_key: trim, collapse inner whitespace (no-break space included),
-- uppercase; two names with the same key are the same name. supplier_loose_key also drops M/S,
-- the company-form words (PVT/PRIVATE, LTD/LIMITED, CO, ...), a trailing "(n)" and every
-- character that is not a letter or digit: names with the same loose key are only CANDIDATES,
-- never a match. The TypeScript twins are in modules/google-sync/supplier-resolver.ts.
CREATE OR REPLACE FUNCTION supplier_name_key(name TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT upper(btrim(regexp_replace(COALESCE(name, ''), '[[:space:] ]+', ' ', 'g')))
$fn$;

CREATE OR REPLACE FUNCTION supplier_loose_key(name TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT regexp_replace(
           regexp_replace(
             regexp_replace(
               regexp_replace(supplier_name_key(name), '^M/S\.?[[:space:]]*', ''),
               '\m(PRIVATE|PVT|LIMITED|LTD|CO|COMPANY|AND|THE|INDIA|LLP|CORPORATION|CORP)\M', '', 'g'),
             '\([0-9]+\)$', ''),
           '[^A-Z0-9]', '', 'g')
$fn$;

-- 1. suppliers. ADD COLUMN with a DEFAULT rewrites no row through the replica trigger.
ALTER TABLE suppliers
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'MASTER',
  ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'VERIFIED',
  ADD COLUMN merged_into_supplier_id BIGINT NULL,
  ADD COLUMN verified_at TIMESTAMPTZ NULL,
  ADD COLUMN verified_by BIGINT NULL REFERENCES users (id) ON DELETE SET NULL;

-- A merged record points at another supplier record. A restore inserts the suppliers so that a
-- merged record always follows the record it points at (db/restore.ts orderSelfReferences).
ALTER TABLE suppliers
  ADD CONSTRAINT fk_suppliers_merged_into FOREIGN KEY (merged_into_supplier_id) REFERENCES suppliers (id),
  ADD CONSTRAINT chk_suppliers_origin
    CHECK (origin IN ('MASTER', 'SYNC_UNMATCHED', 'SYNC_BLANK', 'IMPORT_PLACEHOLDER')),
  ADD CONSTRAINT chk_suppliers_verification
    CHECK (verification_status IN ('VERIFIED', 'UNVERIFIED', 'MERGED')),
  ADD CONSTRAINT chk_suppliers_merged_target
    CHECK ((verification_status = 'MERGED') = (merged_into_supplier_id IS NOT NULL)),
  ADD CONSTRAINT chk_suppliers_merged_inactive
    CHECK (verification_status <> 'MERGED' OR is_active = FALSE),
  ADD CONSTRAINT chk_suppliers_merged_not_self
    CHECK (merged_into_supplier_id IS NULL OR merged_into_supplier_id <> id);

CREATE INDEX ix_suppliers_unverified ON suppliers (verification_status, origin) WHERE verification_status <> 'VERIFIED';
CREATE INDEX ix_suppliers_name_key ON suppliers (supplier_name_key(supplier_name)) WHERE deleted_at IS NULL;

-- Backfill: deterministic, from the database alone (no sheet is read). Expected on 2026-11-24: 74 rows.
UPDATE suppliers
   SET origin = CASE WHEN lower(btrim(supplier_name)) = 'general supplier' THEN 'SYNC_BLANK' ELSE 'SYNC_UNMATCHED' END,
       verification_status = 'UNVERIFIED'
 WHERE supplier_code ~ '^SUP_[A-Z0-9]{6}$' AND origin = 'MASTER' AND verification_status = 'VERIFIED';

UPDATE suppliers
   SET origin = 'IMPORT_PLACEHOLDER', verification_status = 'UNVERIFIED'
 WHERE supplier_code = 'SUP-UNSPECIFIED' AND origin = 'MASTER' AND verification_status = 'VERIFIED';

-- 2. The supplier cell as the source gave it. NULL = entered in the ERP, or not recorded.
ALTER TABLE purchase_order_headers ADD COLUMN supplier_source_value TEXT NULL;
ALTER TABLE grn_headers            ADD COLUMN supplier_source_value TEXT NULL;

-- A record the sync made from a cell IS that cell ('' for General Supplier, made for blank
-- cells). The store re-import did not record what the cell held for SUP-UNSPECIFIED: those
-- documents keep NULL ("not recorded") rather than a value nobody saw.
UPDATE purchase_order_headers h
   SET supplier_source_value = CASE WHEN s.origin = 'SYNC_BLANK' THEN '' ELSE s.supplier_name END
  FROM suppliers s
 WHERE s.id = h.supplier_id AND s.origin IN ('SYNC_UNMATCHED', 'SYNC_BLANK') AND h.supplier_source_value IS NULL;

UPDATE grn_headers h
   SET supplier_source_value = CASE WHEN s.origin = 'SYNC_BLANK' THEN '' ELSE s.supplier_name END
  FROM suppliers s
 WHERE s.id = h.supplier_id AND s.origin IN ('SYNC_UNMATCHED', 'SYNC_BLANK') AND h.supplier_source_value IS NULL;

-- 3. The register. One OPEN row per document at most; a resolved row is history and is never
-- reopened (a later finding on the same document opens a new row).
CREATE TABLE supplier_mapping_exceptions (
  id                     BIGSERIAL PRIMARY KEY,
  document_type          TEXT        NOT NULL,
  po_id                  BIGINT      NULL REFERENCES purchase_order_headers (id) ON DELETE RESTRICT,
  grn_id                 BIGINT      NULL REFERENCES grn_headers (id) ON DELETE RESTRICT,
  document_no            TEXT        NOT NULL,
  original_supplier_id   BIGINT      NOT NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
  original_supplier_code TEXT        NOT NULL,
  original_supplier_name TEXT        NOT NULL,
  source_value           TEXT        NULL,                           -- the cell as read; NULL = not recorded
  source_ref             JSONB       NOT NULL DEFAULT '{}'::jsonb,   -- {sheet, rows: [...], jobId, readAt}
  reason                 TEXT        NOT NULL,
  assessment             TEXT        NOT NULL,
  evidence               JSONB       NOT NULL DEFAULT '[]'::jsonb,
  proposed_supplier_id   BIGINT      NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
  status                 TEXT        NOT NULL DEFAULT 'OPEN',
  resolved_supplier_id   BIGINT      NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
  resolution_note        TEXT        NOT NULL DEFAULT '',
  resolved_by            BIGINT      NULL REFERENCES users (id) ON DELETE SET NULL,
  resolved_at            TIMESTAMPTZ NULL,
  detected_by            TEXT        NOT NULL DEFAULT 'SCAN',
  first_seen_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_sme_document_type CHECK (document_type IN ('PO', 'GRN')),
  CONSTRAINT chk_sme_document CHECK (
    (document_type = 'PO'  AND po_id  IS NOT NULL AND grn_id IS NULL) OR
    (document_type = 'GRN' AND grn_id IS NOT NULL AND po_id  IS NULL)),
  CONSTRAINT chk_sme_reason CHECK (reason IN
    ('BLANK_SOURCE', 'NO_MASTER_MATCH', 'PLACEHOLDER_SUPPLIER', 'SOURCE_CHANGED', 'DOCUMENT_DISAGREES')),
  CONSTRAINT chk_sme_assessment CHECK (assessment IN
    ('PROPOSED_STRONG', 'PROPOSED_SINGLE_SOURCE', 'CONFLICTING_EVIDENCE', 'SUPPLIER_MAPPING_UNVERIFIED')),
  CONSTRAINT chk_sme_evidence_array CHECK (jsonb_typeof(evidence) = 'array'),
  CONSTRAINT chk_sme_status CHECK (status IN ('OPEN', 'CORRECTED', 'CONFIRMED_NEW', 'DISMISSED')),
  -- resolved_at is set exactly when the row is resolved. resolved_by is blank while OPEN; a
  -- resolved row keeps it unless that user account is later deleted (ON DELETE SET NULL).
  CONSTRAINT chk_sme_resolved_at CHECK ((status = 'OPEN') = (resolved_at IS NULL)),
  CONSTRAINT chk_sme_resolved_by_open CHECK (status <> 'OPEN' OR resolved_by IS NULL),
  CONSTRAINT chk_sme_resolved_supplier CHECK (
    status NOT IN ('CORRECTED', 'CONFIRMED_NEW') OR resolved_supplier_id IS NOT NULL),
  CONSTRAINT chk_sme_dismiss_note CHECK (status <> 'DISMISSED' OR length(btrim(resolution_note)) > 0),
  CONSTRAINT chk_sme_detected_by CHECK (detected_by IN ('SCAN', 'SYNC', 'MIGRATION'))
);
CREATE UNIQUE INDEX uq_sme_open_po  ON supplier_mapping_exceptions (po_id)  WHERE status = 'OPEN' AND po_id  IS NOT NULL;
CREATE UNIQUE INDEX uq_sme_open_grn ON supplier_mapping_exceptions (grn_id) WHERE status = 'OPEN' AND grn_id IS NOT NULL;
CREATE INDEX ix_sme_status ON supplier_mapping_exceptions (status, assessment);
CREATE INDEX ix_sme_original_supplier ON supplier_mapping_exceptions (original_supplier_id);
CREATE INDEX ix_sme_po ON supplier_mapping_exceptions (po_id) WHERE po_id IS NOT NULL;
CREATE INDEX ix_sme_grn ON supplier_mapping_exceptions (grn_id) WHERE grn_id IS NOT NULL;

-- Seed: one OPEN row per PO and per GRN on an UNVERIFIED supplier, from the database alone (the
-- scan adds evidence and proposals later). Expected on 2026-11-24: 232 PO + 301 GRN rows.
INSERT INTO supplier_mapping_exceptions
       (document_type, po_id, document_no, original_supplier_id, original_supplier_code, original_supplier_name,
        source_value, reason, assessment, detected_by)
SELECT 'PO', h.id, h.po_no, s.id, s.supplier_code, s.supplier_name, h.supplier_source_value,
       CASE WHEN s.origin IN ('SYNC_BLANK', 'IMPORT_PLACEHOLDER') THEN 'PLACEHOLDER_SUPPLIER' ELSE 'NO_MASTER_MATCH' END,
       'SUPPLIER_MAPPING_UNVERIFIED', 'MIGRATION'
  FROM purchase_order_headers h
  JOIN suppliers s ON s.id = h.supplier_id
 WHERE s.verification_status = 'UNVERIFIED'
   AND NOT EXISTS (SELECT 1 FROM supplier_mapping_exceptions e WHERE e.po_id = h.id AND e.status = 'OPEN')
 ORDER BY h.id;

INSERT INTO supplier_mapping_exceptions
       (document_type, grn_id, document_no, original_supplier_id, original_supplier_code, original_supplier_name,
        source_value, reason, assessment, detected_by)
SELECT 'GRN', g.id, g.grn_no, s.id, s.supplier_code, s.supplier_name, g.supplier_source_value,
       CASE WHEN s.origin IN ('SYNC_BLANK', 'IMPORT_PLACEHOLDER') THEN 'PLACEHOLDER_SUPPLIER' ELSE 'NO_MASTER_MATCH' END,
       'SUPPLIER_MAPPING_UNVERIFIED', 'MIGRATION'
  FROM grn_headers g
  JOIN suppliers s ON s.id = g.supplier_id
 WHERE s.verification_status = 'UNVERIFIED'
   AND NOT EXISTS (SELECT 1 FROM supplier_mapping_exceptions e WHERE e.grn_id = g.id AND e.status = 'OPEN')
 ORDER BY g.id;
