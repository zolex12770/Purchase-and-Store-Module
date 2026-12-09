-- ============================================================================
-- 115 - Purchase FMS column BE "Pending Order" = CLOSE (owner directive 3-Dec-2026, p7/close)
--
-- The owner: a Purchase FMS row whose column BE says CLOSE is an indent line that is closed by
-- default (never shown in Indent Pending for PO) and counts as HOD-approved. The worker in
-- modules/fms-close reads the FMS (read only) and short-closes those indent lines the same way the
-- ERP's own line short-close does. NO record is deleted.
--
-- Settings only. Nothing runs until fms_close.enabled is switched on (after deploy verification):
--   fms_close.enabled         OFF: the 15-minute worker does nothing (run-now / dry run still work).
--   fms_close.spreadsheet_id  the Purchase FMS spreadsheet read (FMS_CLOSE_SPREADSHEET_ID overrides it).
--   fms_close.last_run        the last run's summary (written by the worker, shown on the Sync page).
-- Idempotent.
-- ============================================================================
INSERT INTO app_settings (key, value, description) VALUES
  ('fms_close.enabled', 'false'::jsonb,
   'Every 15 minutes, close the indent lines marked CLOSE in Purchase FMS column BE ("Pending Order") and count them as HOD-approved (reopened when CLOSE is removed). OFF until enabled after deploy verification.'),
  ('fms_close.spreadsheet_id', '"1JwwwW0zdlEjyQBBq6DOxIMgxEQf8MzUxtjJhuz0tNl4"'::jsonb,
   'The Purchase FMS spreadsheet read (read only) for column BE = CLOSE.'),
  ('fms_close.last_run', 'null'::jsonb,
   'Summary of the last Purchase FMS CLOSE run (written by the worker).')
ON CONFLICT (key) DO NOTHING;
