-- Rollback for migration 158_qc_pending_po_logbook_fms.sql
DROP TABLE IF EXISTS inward_fms_history;
DROP TABLE IF EXISTS inward_material_fms;
DROP TABLE IF EXISTS qc_inward_logbook_trips;
DROP TABLE IF EXISTS qc_inward_logbook;

DELETE FROM app_settings WHERE key = 'qc.fms.sample_retention_days';

-- Restore v_po_header_balance (from 049) & v_po_line_balance (from 153)
DROP VIEW IF EXISTS v_po_header_balance;
DROP VIEW IF EXISTS v_po_line_balance;
-- Note: Re-run migrations 049 (v_po_header_balance) and 153 (v_po_line_balance) if rolling back completely.

ALTER TABLE qc_inspections
  DROP COLUMN IF EXISTS hold_qty,
  DROP COLUMN IF EXISTS rework_qty,
  DROP COLUMN IF EXISTS inspection_report_url,
  DROP COLUMN IF EXISTS issue_description,
  DROP COLUMN IF EXISTS abnormality_notes,
  DROP COLUMN IF EXISTS material_type;

ALTER TABLE grn_lines
  DROP COLUMN IF EXISTS replacement_for_qc_id,
  DROP COLUMN IF EXISTS tc_availability;
