-- ROLLBACK of migration 148 (URS forms, machine on indent / PO lines).
-- Run ONLY on purpose, with the backend stopped (pm2 stop zolex-purchase-backend), on a database at schema 148, as ONE
-- transaction:  node deploy/windows/run-sql-file.mjs <data folder> deploy/windows/rollback-148.sql
-- then roll the backend back to its previous build (deploy/windows/rollback-backend.ps1) before starting it again.
-- REFUSES (and changes nothing) while any URS exists, any indent / PO line carries a machine, or a URS was printed:
-- dropping them would lose business data. Restore the pre-148 data copy instead in that case.
BEGIN;
DO $$
DECLARE n_urs INTEGER; n_il INTEGER; n_pl INTEGER; n_pr INTEGER;
BEGIN
  SELECT count(*) INTO n_urs FROM urs_forms;
  SELECT count(*) INTO n_il FROM purchase_indent_lines WHERE machine_id IS NOT NULL OR machine_no IS NOT NULL;
  SELECT count(*) INTO n_pl FROM purchase_order_lines WHERE machine_id IS NOT NULL OR machine_no IS NOT NULL;
  SELECT count(*) INTO n_pr FROM document_prints WHERE doc_type = 'URS';
  IF n_urs + n_il + n_pl + n_pr > 0 THEN
    RAISE EXCEPTION 'rollback-148 refused: % URS form(s), % indent line(s) and % PO line(s) with a machine, % URS print record(s) exist. Restore the pre-148 data copy instead.', n_urs, n_il, n_pl, n_pr;
  END IF;
END $$;

DELETE FROM app_settings WHERE key = 'urs.required_for_new_items';
ALTER TABLE document_prints DROP CONSTRAINT IF EXISTS document_prints_doc_type_check;
ALTER TABLE document_prints ADD CONSTRAINT document_prints_doc_type_check
  CHECK (doc_type IN ('INDENT', 'PO', 'GRN', 'REQUISITION', 'ISSUE_SLIP'));

DROP TRIGGER IF EXISTS trg_urs_fms_writeback ON urs_forms;
DROP FUNCTION IF EXISTS trg_urs_fms_writeback();
DROP TABLE IF EXISTS urs_forms;

DROP INDEX IF EXISTS ix_indent_lines_machine;
DROP INDEX IF EXISTS ix_po_lines_machine;
ALTER TABLE purchase_order_lines  DROP COLUMN IF EXISTS machine_department_id;
ALTER TABLE purchase_order_lines  DROP COLUMN IF EXISTS machine_no;
ALTER TABLE purchase_order_lines  DROP COLUMN IF EXISTS machine_id;
ALTER TABLE purchase_indent_lines DROP COLUMN IF EXISTS machine_department_id;
ALTER TABLE purchase_indent_lines DROP COLUMN IF EXISTS machine_no;
ALTER TABLE purchase_indent_lines DROP COLUMN IF EXISTS machine_id;

DELETE FROM schema_migrations WHERE version = '148_urs_and_machine';
COMMIT;
