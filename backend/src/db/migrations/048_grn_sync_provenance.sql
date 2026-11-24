-- ============================================================================
-- 048 — Which sync run made a GRN, an item or a supplier (Release 1, package WP0)
--
-- Sync run #4856 (MANUAL, 2026-11-23 06:21:58-06:22:36 UTC, GRN tab) created 589 posted GRN
-- headers, 65 items and 2 suppliers. Nothing tied them to the run except their remarks and
-- creation time, so a report or a repair of that run could not name them reliably.
--
--   1. grn_headers.source_job_id, items.source_job_id, suppliers.source_job_id: the run that
--      created the row (NULL = made in the ERP, or before this was recorded).
--   2. grn_lines.source_row_number: the store GRN sheet row a line was made from (rows start at
--      2, under the header row). Not backfilled: sheet rows move, and the run did not record them.
--   3. A guarded backfill for run #4856 only. It does nothing on a database where that job is not
--      the MANUAL run of 2026-11-23 that inserted rows (a fresh database, a test database).
--   4. The setting google_sync.grn_mode (owner default D-A): INGEST, as production has worked
--      since 2026-11-23; RECONCILE compares the store GRN tab with the ERP and only reports.
--
-- The backfill statements are repeated, word for word, in db/schema-backfills.ts, which a restore
-- of a backup taken before this migration runs again.
-- ============================================================================

ALTER TABLE grn_headers ADD COLUMN source_job_id BIGINT NULL REFERENCES google_sync_jobs (id) ON DELETE SET NULL;
ALTER TABLE grn_lines   ADD COLUMN source_row_number INTEGER NULL;
ALTER TABLE grn_lines   ADD CONSTRAINT chk_grn_lines_source_row CHECK (source_row_number IS NULL OR source_row_number >= 2);
ALTER TABLE items       ADD COLUMN source_job_id BIGINT NULL REFERENCES google_sync_jobs (id) ON DELETE SET NULL;
ALTER TABLE suppliers   ADD COLUMN source_job_id BIGINT NULL REFERENCES google_sync_jobs (id) ON DELETE SET NULL;

CREATE INDEX ix_grn_headers_source_job ON grn_headers (source_job_id) WHERE source_job_id IS NOT NULL;
CREATE INDEX ix_items_source_job ON items (source_job_id) WHERE source_job_id IS NOT NULL;
CREATE INDEX ix_suppliers_source_job ON suppliers (source_job_id) WHERE source_job_id IS NOT NULL;

-- Run #4856 only. Expected on 2026-11-24: 589 headers, 65 items, 2 suppliers.
UPDATE grn_headers g
   SET source_job_id = j.id
  FROM google_sync_jobs j
 WHERE j.id = 4856 AND j.trigger_source = 'MANUAL' AND j.rows_inserted > 0
   AND j.started_at >= TIMESTAMPTZ '2026-11-23 00:00:00+00' AND j.started_at < TIMESTAMPTZ '2026-11-24 00:00:00+00'
   AND j.finished_at IS NOT NULL
   AND g.source_job_id IS NULL AND g.created_by IS NULL
   AND g.created_at BETWEEN j.started_at AND j.finished_at;

UPDATE items i
   SET source_job_id = j.id
  FROM google_sync_jobs j
 WHERE j.id = 4856 AND j.trigger_source = 'MANUAL' AND j.rows_inserted > 0
   AND j.started_at >= TIMESTAMPTZ '2026-11-23 00:00:00+00' AND j.started_at < TIMESTAMPTZ '2026-11-24 00:00:00+00'
   AND j.finished_at IS NOT NULL
   AND i.source_job_id IS NULL AND i.created_by IS NULL
   AND i.created_at BETWEEN j.started_at AND j.finished_at;

UPDATE suppliers s
   SET source_job_id = j.id
  FROM google_sync_jobs j
 WHERE j.id = 4856 AND j.trigger_source = 'MANUAL' AND j.rows_inserted > 0
   AND j.started_at >= TIMESTAMPTZ '2026-11-23 00:00:00+00' AND j.started_at < TIMESTAMPTZ '2026-11-24 00:00:00+00'
   AND j.finished_at IS NOT NULL
   AND s.source_job_id IS NULL AND s.created_by IS NULL
   AND s.created_at BETWEEN j.started_at AND j.finished_at;

INSERT INTO app_settings (key, value, description)
VALUES ('google_sync.grn_mode', '"INGEST"'::jsonb,
        'Store GRN tab: INGEST imports a store GRN the ERP lacks as a posted GRN (with every check); RECONCILE only compares the tab with the ERP and reports differences.')
ON CONFLICT (key) DO NOTHING;
