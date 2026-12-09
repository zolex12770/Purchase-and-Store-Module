-- 145: ERP -> "P.O Data" register write-back (owner addendum 2026-12-04, item 1).
-- Every POSTED GRN line of the configured financial year is kept in the tab "P.O Data" of the Final
-- Supplier Sheet: rows found by (GRN No., Item Code / Item Description) are corrected in place,
-- missing lines are added below the register, rows the ERP does not know and the sheet's own
-- formula / manual columns are never touched. No identity table is needed: the key is in the sheet.
-- A cell that already holds a value different from the ERP is never overwritten: it is reported
-- (GET /api/v1/po-data-writeback/status -> lastRun.conflictsByColumn) for review.
INSERT INTO app_settings (key, value, description)
VALUES
  ('po_data_writeback.enabled', 'true'::jsonb,
   'ERP -> P.O Data register write-back (migration 145): every 15 minutes, read back and verified after each write. ON: the real write test on a copy (4-Dec-2026) read back every written cell correctly and changed no other cell.'),
  ('po_data_writeback.config', jsonb_build_object(
     'spreadsheetId',   '1i6EpG-XYGHDnAw3Vdg-tF3QQmL9iYvXAtGwspStxV5E',
     'tab',             'P.O Data',
     'financialYear',   '2026-27',
     'intervalMinutes', 15,
     'maxCellUpdates',  30000,
     'maxAppendRows',   3000),
   'Target of the P.O Data write-back (migration 145).')
ON CONFLICT (key) DO NOTHING;
