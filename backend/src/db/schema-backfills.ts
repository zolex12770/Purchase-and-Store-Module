/**
 * The data backfills of migrations 047 and 048, for a restore of a backup taken before them.
 *
 * A migration backfills the rows that exist when it runs. A backup taken before it holds rows
 * without the new columns: restored as they are, every record the Google sync made would come back
 * VERIFIED (the column default), no document would be on the exception register, and run #4856's
 * GRNs would no longer be tied to it. db/restore.ts therefore runs these statements again after
 * such a restore, chosen by which columns and tables the backup lacks.
 *
 * Each statement is the migration's own, word for word (tests/supplier-mapping-schema.test.ts
 * checks that every one of them appears in its migration file), and each is idempotent.
 */

/** 047: a record the sync made, or the store re-import's placeholder, is UNVERIFIED. */
export const BACKFILL_047_SUPPLIER_CLASSIFICATION: readonly string[] = [
  `UPDATE suppliers
   SET origin = CASE WHEN lower(btrim(supplier_name)) = 'general supplier' THEN 'SYNC_BLANK' ELSE 'SYNC_UNMATCHED' END,
       verification_status = 'UNVERIFIED'
 WHERE supplier_code ~ '^SUP_[A-Z0-9]{6}$' AND origin = 'MASTER' AND verification_status = 'VERIFIED'`,
  `UPDATE suppliers
   SET origin = 'IMPORT_PLACEHOLDER', verification_status = 'UNVERIFIED'
 WHERE supplier_code = 'SUP-UNSPECIFIED' AND origin = 'MASTER' AND verification_status = 'VERIFIED'`,
];

/** 047: the supplier cell a sync-made record was made from, on its POs. */
export const BACKFILL_047_PO_SOURCE_VALUE = `UPDATE purchase_order_headers h
   SET supplier_source_value = CASE WHEN s.origin = 'SYNC_BLANK' THEN '' ELSE s.supplier_name END
  FROM suppliers s
 WHERE s.id = h.supplier_id AND s.origin IN ('SYNC_UNMATCHED', 'SYNC_BLANK') AND h.supplier_source_value IS NULL`;

/** 047: the same, on its GRNs. */
export const BACKFILL_047_GRN_SOURCE_VALUE = `UPDATE grn_headers h
   SET supplier_source_value = CASE WHEN s.origin = 'SYNC_BLANK' THEN '' ELSE s.supplier_name END
  FROM suppliers s
 WHERE s.id = h.supplier_id AND s.origin IN ('SYNC_UNMATCHED', 'SYNC_BLANK') AND h.supplier_source_value IS NULL`;

/** 047: one OPEN register row per PO and per GRN on an UNVERIFIED supplier. */
export const BACKFILL_047_REGISTER_SEED: readonly string[] = [
  `INSERT INTO supplier_mapping_exceptions
       (document_type, po_id, document_no, original_supplier_id, original_supplier_code, original_supplier_name,
        source_value, reason, assessment, detected_by)
SELECT 'PO', h.id, h.po_no, s.id, s.supplier_code, s.supplier_name, h.supplier_source_value,
       CASE WHEN s.origin IN ('SYNC_BLANK', 'IMPORT_PLACEHOLDER') THEN 'PLACEHOLDER_SUPPLIER' ELSE 'NO_MASTER_MATCH' END,
       'SUPPLIER_MAPPING_UNVERIFIED', 'MIGRATION'
  FROM purchase_order_headers h
  JOIN suppliers s ON s.id = h.supplier_id
 WHERE s.verification_status = 'UNVERIFIED'
   AND NOT EXISTS (SELECT 1 FROM supplier_mapping_exceptions e WHERE e.po_id = h.id AND e.status = 'OPEN')
 ORDER BY h.id`,
  `INSERT INTO supplier_mapping_exceptions
       (document_type, grn_id, document_no, original_supplier_id, original_supplier_code, original_supplier_name,
        source_value, reason, assessment, detected_by)
SELECT 'GRN', g.id, g.grn_no, s.id, s.supplier_code, s.supplier_name, g.supplier_source_value,
       CASE WHEN s.origin IN ('SYNC_BLANK', 'IMPORT_PLACEHOLDER') THEN 'PLACEHOLDER_SUPPLIER' ELSE 'NO_MASTER_MATCH' END,
       'SUPPLIER_MAPPING_UNVERIFIED', 'MIGRATION'
  FROM grn_headers g
  JOIN suppliers s ON s.id = g.supplier_id
 WHERE s.verification_status = 'UNVERIFIED'
   AND NOT EXISTS (SELECT 1 FROM supplier_mapping_exceptions e WHERE e.grn_id = g.id AND e.status = 'OPEN')
 ORDER BY g.id`,
];

/** 048: run #4856's GRN headers, items and suppliers (a no-op on any other database). */
export const BACKFILL_048_RUN_4856 = {
  grn_headers: `UPDATE grn_headers g
   SET source_job_id = j.id
  FROM google_sync_jobs j
 WHERE j.id = 4856 AND j.trigger_source = 'MANUAL' AND j.rows_inserted > 0
   AND j.started_at >= TIMESTAMPTZ '2026-11-23 00:00:00+00' AND j.started_at < TIMESTAMPTZ '2026-11-24 00:00:00+00'
   AND j.finished_at IS NOT NULL
   AND g.source_job_id IS NULL AND g.created_by IS NULL
   AND g.created_at BETWEEN j.started_at AND j.finished_at`,
  items: `UPDATE items i
   SET source_job_id = j.id
  FROM google_sync_jobs j
 WHERE j.id = 4856 AND j.trigger_source = 'MANUAL' AND j.rows_inserted > 0
   AND j.started_at >= TIMESTAMPTZ '2026-11-23 00:00:00+00' AND j.started_at < TIMESTAMPTZ '2026-11-24 00:00:00+00'
   AND j.finished_at IS NOT NULL
   AND i.source_job_id IS NULL AND i.created_by IS NULL
   AND i.created_at BETWEEN j.started_at AND j.finished_at`,
  suppliers: `UPDATE suppliers s
   SET source_job_id = j.id
  FROM google_sync_jobs j
 WHERE j.id = 4856 AND j.trigger_source = 'MANUAL' AND j.rows_inserted > 0
   AND j.started_at >= TIMESTAMPTZ '2026-11-23 00:00:00+00' AND j.started_at < TIMESTAMPTZ '2026-11-24 00:00:00+00'
   AND j.finished_at IS NOT NULL
   AND s.source_job_id IS NULL AND s.created_by IS NULL
   AND s.created_at BETWEEN j.started_at AND j.finished_at`,
} as const;

/** 048: the GRN tab mode, when the restored settings do not hold it. */
export const BACKFILL_048_GRN_MODE = `INSERT INTO app_settings (key, value, description)
VALUES ('google_sync.grn_mode', '"INGEST"'::jsonb,
        'Store GRN tab: INGEST imports a store GRN the ERP lacks as a posted GRN (with every check); RECONCILE only compares the tab with the ERP and reports differences.')
ON CONFLICT (key) DO NOTHING`;

/** Every statement with the migration it comes from (used by the test that keeps both copies equal). */
export const ALL_BACKFILLS: ReadonlyArray<{ migration: string; sql: string }> = [
  ...BACKFILL_047_SUPPLIER_CLASSIFICATION.map((sql) => ({ migration: '047_supplier_mapping', sql })),
  { migration: '047_supplier_mapping', sql: BACKFILL_047_PO_SOURCE_VALUE },
  { migration: '047_supplier_mapping', sql: BACKFILL_047_GRN_SOURCE_VALUE },
  ...BACKFILL_047_REGISTER_SEED.map((sql) => ({ migration: '047_supplier_mapping', sql })),
  ...Object.values(BACKFILL_048_RUN_4856).map((sql) => ({ migration: '048_grn_sync_provenance', sql })),
  { migration: '048_grn_sync_provenance', sql: BACKFILL_048_GRN_MODE },
];
