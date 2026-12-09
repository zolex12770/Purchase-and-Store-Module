-- ROLLBACK of migration 149 (PO #6291 of SHREE GANESH PRINTERS renumbered from Z/SS/01271).
-- Run ONLY on purpose, with the backend stopped (pm2 stop zolex-purchase-backend), on a database at schema 149, as ONE
-- transaction:  node deploy/windows/run-sql-file.mjs <data folder> deploy/windows/rollback-149.sql
-- then roll the backend back to its previous build (deploy/windows/rollback-backend.ps1) before starting it again.
-- REFUSES (and changes nothing) once Z/SS/01271 of FY 2026-27 is held by another PO (the sync imported the Google
-- Sheet's PO): the number cannot be given back then; restore the pre-149 data copy instead, or keep 149.
-- Rows that the business-sheet write-back appended for PO #6291 under its new number stay in that sheet: review them.
BEGIN;
ALTER TABLE purchase_order_headers DISABLE TRIGGER trg_fms_writeback;
DO $$
DECLARE
  a RECORD;
  v_cur TEXT;
  n INTEGER;
BEGIN
  SELECT al.before_data, al.after_data INTO a
    FROM audit_logs al
   WHERE al.actor_name = 'migration 149' AND al.entity = 'purchase_order' AND al.entity_id = '6291'
   ORDER BY al.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE NOTICE 'rollback-149: migration 149 renumbered nothing in this database';
    RETURN;
  END IF;
  SELECT count(*) INTO n FROM purchase_order_headers
   WHERE financial_year = '2026-27' AND upper(btrim(po_no)) = 'Z/SS/01271';
  IF n > 0 THEN
    RAISE EXCEPTION 'rollback-149 refused: Z/SS/01271 of FY 2026-27 is held by % PO(s) now (the Google Sheet''s PO was imported). Restore the pre-149 data copy instead.', n;
  END IF;
  SELECT po_no INTO v_cur FROM purchase_order_headers WHERE id = 6291;
  IF v_cur IS DISTINCT FROM (a.after_data ->> 'poNo') THEN
    RAISE EXCEPTION 'rollback-149 refused: PO #6291 is numbered % now, not % as migration 149 left it.', v_cur, a.after_data ->> 'poNo';
  END IF;
  UPDATE purchase_order_headers SET po_no = 'Z/SS/01271', remarks = a.before_data ->> 'remarks', updated_at = now() WHERE id = 6291;
  UPDATE store_grn_link_holds SET po_no = 'Z/SS/01271' WHERE po_id = 6291 AND po_no = v_cur;
  UPDATE supplier_mapping_exceptions SET document_no = 'Z/SS/01271' WHERE po_id = 6291 AND document_no = v_cur;
  -- the counter goes back only when no number was issued after the renumbering
  UPDATE document_sequences SET next_value = (a.before_data ->> 'sequenceNextValue')::integer, updated_at = now()
   WHERE doc_type = 'PO' AND period_key = 'Z/SS/|2026-27'
     AND next_value = (a.after_data ->> 'sequenceNextValue')::integer
     AND (a.before_data ->> 'sequenceNextValue') IS NOT NULL;
  INSERT INTO audit_logs (actor_name, action, entity, entity_id, entity_label, before_data, after_data, source, result, message)
  VALUES ('rollback-149', 'UPDATE', 'purchase_order', '6291', 'Z/SS/01271',
          jsonb_build_object('poNo', v_cur), jsonb_build_object('poNo', 'Z/SS/01271'), 'SYSTEM', 'SUCCESS',
          'Rollback of migration 149: PO #6291 (SHREE GANESH PRINTERS) is numbered Z/SS/01271 again (was ' || v_cur || ').');
END $$;
ALTER TABLE purchase_order_headers ENABLE TRIGGER trg_fms_writeback;
DELETE FROM schema_migrations WHERE version = '149_z_ss_01271_renumber';
COMMIT;
