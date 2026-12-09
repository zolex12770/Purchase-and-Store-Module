-- ============================================================================
-- 130 — the sheet writers and the financial year (p8/writers, 3-Dec-2026). Idempotent.
--
-- "Purchase FMS (2026-2027)" and "Store GRN 2026-27" are per-FY files, and the document numbers
-- restart every 1 April (migration 120): a document of another FY written into them would collide
-- with this year's numbers. And 'PO DATA' (an APPEND tab) fills its grid: the writer refused every
-- new PO with "No empty row left in 'PO DATA'".
--
-- 1. fms_writeback_rows.spreadsheet_id: the spreadsheet each row was written to. A document whose
--    rows are in one file never moves to another (modules/fms-writeback/fy.ts): it FAILS without a
--    write when fms_writeback.config would now send it elsewhere. The rows written before this
--    migration are in the files the config names now (Store GRN tab -> storeGrnSpreadsheetId, the
--    two Purchase FMS tabs -> fmsSpreadsheetId; defaults: the live files).
-- 2. fms_writeback.config gains, when absent: financialYear ('2026-27', the FY of the live files;
--    a document of any other FY is SKIPPED, reason OTHER_FY), previousFiles ([]: the files of
--    earlier FYs, written for their own year's documents after a rollover) and maxAppendRows (50:
--    rows one pass may add at the bottom of a full 'PO DATA'; 0 = never). Keys present are kept.
-- 3. inventory_sheet_writeback.financial_year ('2026-27'): an inventory movement dated in another
--    FY waits as NEEDS_DECISION / OTHER_FY instead of being written (modules/inventory-writeback).
-- 4. The jobs that FAILED because 'PO DATA' was full are queued again (attempts reset): the writer
--    now adds the rows they need.
-- ============================================================================

ALTER TABLE fms_writeback_rows ADD COLUMN IF NOT EXISTS spreadsheet_id TEXT;

UPDATE fms_writeback_rows
   SET spreadsheet_id = CASE WHEN tab = 'STORE_GRN'
     THEN COALESCE((SELECT NULLIF(btrim(value ->> 'storeGrnSpreadsheetId'), '') FROM app_settings WHERE key = 'fms_writeback.config'),
                   '1Lu8YKP4I6V1hPwTsyoS03_xUV2D83ol3QkXlr9uiS9Y')
     ELSE COALESCE((SELECT NULLIF(btrim(value ->> 'fmsSpreadsheetId'), '') FROM app_settings WHERE key = 'fms_writeback.config'),
                   '1JwwwW0zdlEjyQBBq6DOxIMgxEQf8MzUxtjJhuz0tNl4')
   END
 WHERE spreadsheet_id IS NULL;

-- the new keys' defaults, only where absent (the stored values win on the right of ||)
UPDATE app_settings
   SET value = jsonb_build_object('financialYear', '2026-27', 'previousFiles', '[]'::jsonb, 'maxAppendRows', 50) || value
 WHERE key = 'fms_writeback.config'
   AND jsonb_typeof(value) = 'object'
   AND NOT (value ?& ARRAY['financialYear', 'previousFiles', 'maxAppendRows']);

INSERT INTO app_settings (key, value, description) VALUES
  ('inventory_sheet_writeback.financial_year', '"2026-27"'::jsonb,
   'The financial year the inventory workbooks hold (YYYY-YY). An ERP movement dated in another FY is never written: it waits as NEEDS_DECISION / OTHER_FY.')
ON CONFLICT (key) DO NOTHING;

-- 'PO DATA' was full: these jobs can be written now
UPDATE fms_writeback_queue
   SET status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = NULL
 WHERE status = 'FAILED'
   AND last_error LIKE 'No empty row left in%';
