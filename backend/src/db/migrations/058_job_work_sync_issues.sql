-- ============================================================================
-- 058_job_work_sync_issues (p2-sec, 2026-11-28; audit JW-D11)
-- The Job Work sheet ingest records the rows it refuses (an impossible or blank required date,
-- a database failure of the whole sheet) in google_sync_errors, with the tab, row and column, so
-- they are listed with every other sync issue. It is not a business-sheet sync run and writes no
-- google_sync_jobs row (the business-sync health checks read that table), so such an issue names
-- no job. Idempotent: dropping NOT NULL from a column that has none is a no-op.
-- ============================================================================
ALTER TABLE google_sync_errors ALTER COLUMN job_id DROP NOT NULL;
