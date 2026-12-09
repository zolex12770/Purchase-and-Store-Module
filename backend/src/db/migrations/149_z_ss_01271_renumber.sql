-- 149: PO number Z/SS/01271 belongs to the Google Sheet's purchase order (owner decision, 7-Dec-2026).
--
-- On 30-Nov-2026 the purchase team issued Z/SS/01271 in the Google Sheet (Purchase Order tab, Sr No 6969):
-- indent ZI/SS/1125, TRLY004 "Front Axis Shaft - Battery Operator material Handling M/C", 1 NOS @ 1500,
-- AUTOMOTIVE MACHINERY MANUFACTURER, PO date 30-Nov-2026. On 1-Dec-2026 11:57 the ERP, which did not know the
-- sheet's numbers yet (migration 143 added that check on 4-Dec), issued the same number to its PO #6291:
-- SHREE GANESH PRINTERS, ST0465 / ST0466 / ST0467, 5 each @ 350, from indent ZI/SS/1127, received on GRN
-- ZG/SS/1590. Every sync run since has refused the sheet's row (PO_NUMBER_ISSUED_BY_ERP: the importer never
-- merges two documents under one number), so the ERP showed the Shree Ganesh order under Z/SS/01271 and never
-- held the sheet's order; indent ZI/SS/1125 stayed "pending for PO".
--
-- Owner decision (7-Dec-2026): the sheet's PO keeps Z/SS/01271 (issued first). The ERP's PO #6291 gets the next
-- free number of the series by the rules of nextPermanentDocumentNumber (domain/numbering.ts): at or above the
-- FY 2026-27 counter and above the highest Z/SS number of the FY (compared numerically), never a number that a
-- PO of that FY or the Google Sheet (sheet_document_numbers) already uses, written with the series' width.
-- Unchanged: its lines, indent links, GRN ZG/SS/1590 and its stock (all keyed by id), the audit log and the
-- document history (append-only; the history trigger records the renumbering), the print log (the copies
-- printed before carry Z/SS/01271). Its remarks say "Formerly Z/SS/01271". The next sync run imports the
-- sheet's row as Z/SS/01271.
--
-- Google Sheets: the store's GRN register rows of ZG/SS/1590 (written by the ERP on 3-Dec-2026 with P.O No
-- Z/SS/01271, as on the printed PO and the supplier's challan) are left as they are: this renumbering does not
-- queue the FMS write-back (its Store GRN row key holds the P.O No, so a rewrite would blank those rows and write
-- them again further down). The business sheet's Purchase Order tab receives PO #6291 under its new number: its
-- write-back job, refused since 5-Dec with NUMBER_COLLISION, is retried exactly as "Retry failed" does.
--
-- Guarded and idempotent: only the document matching every fact above is changed; anywhere else (a fresh or
-- test database, a second run) nothing changes. Rollback: deploy/windows/rollback-149.sql (it refuses once the
-- sheet's PO Z/SS/01271 has been imported).

ALTER TABLE purchase_order_headers DISABLE TRIGGER trg_fms_writeback;

DO $$
DECLARE
  v_fy      CONSTANT TEXT := '2026-27';
  v_prefix  CONSTANT TEXT := 'Z/SS/';
  v_key     CONSTANT TEXT := 'Z/SS/|2026-27';
  v_old     CONSTANT TEXT := 'Z/SS/01271';
  v_po      RECORD;
  v_padding INTEGER;
  v_next    INTEGER;
  v_max     NUMERIC;
  v_value   NUMERIC;
  v_tries   INTEGER := 0;
  v_new     TEXT;
  v_remarks TEXT;
  v_retried INTEGER;
BEGIN
  SELECT h.id, h.po_no, h.remarks, h.status
    INTO v_po
    FROM purchase_order_headers h
    JOIN suppliers s ON s.id = h.supplier_id
   WHERE h.id = 6291 AND h.po_no = v_old AND h.financial_year = v_fy AND h.po_date = DATE '2026-12-01'
     AND h.created_by = 22 AND upper(btrim(s.supplier_name)) = 'SHREE GANESH PRINTERS'
     AND (SELECT string_agg(upper(btrim(l.item_code)), ',' ORDER BY upper(btrim(l.item_code)))
            FROM purchase_order_lines l WHERE l.po_id = h.id) = 'ST0465,ST0466,ST0467';
  IF NOT FOUND THEN
    RAISE NOTICE '149: PO #6291 Z/SS/01271 (SHREE GANESH PRINTERS, 01-Dec-2026) is not in this database: nothing changed';
    RETURN;
  END IF;

  -- The series' width, read over every FY (numbering.ts seriesPadding; 5 for every PO series).
  SELECT length(substring(po_no FROM length(v_prefix) + 1)) INTO v_padding
    FROM purchase_order_headers
   WHERE po_no LIKE v_prefix || '%' AND po_no ~ '^Z/SS/[0-9]+$'
   GROUP BY 1 ORDER BY count(*) DESC, 1 DESC LIMIT 1;
  v_padding := COALESCE(NULLIF(v_padding, 0), 5);

  -- The FY counter, under its row lock (numbering.ts nextPermanentDocumentNumber).
  INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value)
  VALUES ('PO', v_key, v_prefix, v_padding, 1)
  ON CONFLICT (doc_type, period_key) DO NOTHING;
  SELECT next_value INTO v_next FROM document_sequences WHERE doc_type = 'PO' AND period_key = v_key FOR UPDATE;
  SELECT max(CASE WHEN upper(btrim(po_no)) ~ '^Z/SS/[0-9]+$' THEN CAST(substring(upper(btrim(po_no)) FROM 6) AS NUMERIC) END)
    INTO v_max
    FROM purchase_order_headers WHERE financial_year = v_fy;
  v_value := greatest(COALESCE(v_next, 1), COALESCE(v_max, 0) + 1, 1);
  -- Step over every number a PO of the FY or the Google Sheet already uses (numbering.ts permanentNumberTaken).
  LOOP
    EXIT WHEN NOT EXISTS (
        SELECT 1 FROM purchase_order_headers
         WHERE financial_year = v_fy
           AND CASE WHEN upper(btrim(po_no)) ~ '^Z/SS/[0-9]+$' THEN CAST(substring(upper(btrim(po_no)) FROM 6) AS NUMERIC) END = v_value)
      AND NOT EXISTS (
        SELECT 1 FROM sheet_document_numbers s
         WHERE s.doc_type = 'PO' AND s.financial_year = v_fy
           AND CASE WHEN upper(btrim(s.doc_no)) ~ '^Z/SS/[0-9]+$' THEN CAST(substring(upper(btrim(s.doc_no)) FROM 6) AS NUMERIC) END = v_value);
    v_tries := v_tries + 1;
    IF v_tries >= 200 THEN
      RAISE EXCEPTION '149: no free Z/SS number of FY % found in 200 tries from %: nothing changed', v_fy, v_value - 199;
    END IF;
    v_value := v_value + 1;
  END LOOP;
  v_new := v_prefix || lpad(v_value::text, v_padding, '0');
  UPDATE document_sequences SET next_value = (v_value + 1)::integer, padding = v_padding, updated_at = now()
   WHERE doc_type = 'PO' AND period_key = v_key;

  -- The business-sheet write-back job refused with NUMBER_COLLISION is due again ("Retry failed").
  UPDATE sheet_writeback_queue SET attempts = 0, next_attempt_at = now()
   WHERE tab = 'Purchase Order' AND record_key = v_po.id::text AND status = 'FAILED';
  GET DIAGNOSTICS v_retried = ROW_COUNT;

  v_remarks := concat_ws(' | ', NULLIF(btrim(v_po.remarks), ''),
    'Formerly Z/SS/01271 (renumbered 07-Dec-2026; copies printed before show Z/SS/01271)');
  UPDATE purchase_order_headers SET po_no = v_new, remarks = v_remarks, updated_at = now()
   WHERE id = v_po.id AND po_no = v_old;
  -- Stored copies of the number keyed to this document (as sheet-doc-reconcile.ts releaseErpNumber keeps them).
  UPDATE store_grn_link_holds SET po_no = v_new WHERE po_id = v_po.id AND po_no = v_old;
  UPDATE supplier_mapping_exceptions SET document_no = v_new WHERE po_id = v_po.id AND document_no = v_old;

  INSERT INTO audit_logs (actor_name, action, entity, entity_id, entity_label, before_data, after_data, source, result, message)
  VALUES ('migration 149', 'UPDATE', 'purchase_order', v_po.id::text, v_new,
          jsonb_build_object('poNo', v_old, 'remarks', v_po.remarks, 'status', v_po.status, 'sequenceNextValue', v_next),
          jsonb_build_object('poNo', v_new, 'remarks', v_remarks, 'status', v_po.status, 'sequenceNextValue', v_value + 1,
                             'sheetWritebackRetried', v_retried, 'fmsWritebackQueued', false),
          'SYSTEM', 'SUCCESS',
          'PO Z/SS/01271 (#' || v_po.id || ', SHREE GANESH PRINTERS, 01-Dec-2026: ST0465 / ST0466 / ST0467 from ZI/SS/1127, GRN ZG/SS/1590) '
          || 'renumbered ' || v_new || ' by the owner''s decision of 07-Dec-2026: the purchase team issued Z/SS/01271 on 30-Nov-2026 in '
          || 'the Google Sheet (Purchase Order tab, Sr No 6969: ZI/SS/1125, TRLY004, 1 NOS @ 1500, AUTOMOTIVE MACHINERY MANUFACTURER) '
          || 'before the ERP issued it on 01-Dec-2026. Lines, indent links, GRN, stock and history are unchanged; the next sync run '
          || 'imports the sheet''s PO as Z/SS/01271.');
  RAISE NOTICE '149: PO #% Z/SS/01271 renumbered %', v_po.id, v_new;
END $$;

ALTER TABLE purchase_order_headers ENABLE TRIGGER trg_fms_writeback;
