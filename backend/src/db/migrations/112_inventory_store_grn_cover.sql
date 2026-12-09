-- 112 (p7/inv, 3-Dec-2026): ERP GRN receipts of the General and RM workbooks are COVERED by the Store GRN master.
--
-- General 'GRN Register (Store Inward Entry)' and RM 'GRN Inward' are array formulas over the store GRN master
-- ("Store GRN 2026-27" 'GRN'). The inventory sheet writer can never write them; an ERP GRN reaches them when the
-- Store GRN writer (fms-writeback, migration 105, fms_writeback.enabled) puts the GRN on the master. Until now
-- such an entry waited as NEEDS_DECISION / TAB_NOT_WRITABLE: noise for a person, nothing to decide. With
-- inventory_sheet_writeback.store_grn_covers ON (switched on together with fms_writeback.enabled) it waits as
-- COVERED_BY_STORE_GRN. Either way the ERP keeps counting the receipt (erp-pending.ts) until the inventory sync
-- finds the GRN number, item and quantity in the mirror tab (erp-rows.ts, confirmed_via GRN_NO).
ALTER TABLE inventory_sheet_outbox DROP CONSTRAINT IF EXISTS inventory_sheet_outbox_status_check;
ALTER TABLE inventory_sheet_outbox ADD CONSTRAINT inventory_sheet_outbox_status_check
  CHECK (status IN ('PENDING', 'SYNCING', 'CONFIRMED', 'FAILED', 'NEEDS_DECISION', 'COVERED_BY_STORE_GRN'));

INSERT INTO app_settings (key, value, description) VALUES
  ('inventory_sheet_writeback.store_grn_covers', 'false'::jsonb,
   'ERP GRN receipts of the General and RM workbooks reach their GRN mirror tabs through the Store GRN master (fms_writeback). ON: they wait as COVERED_BY_STORE_GRN instead of needing a decision. Switch on together with fms_writeback.enabled.')
ON CONFLICT (key) DO NOTHING;
