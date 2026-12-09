-- 152: Re-queue Purchase FMS write-back when an indent header or line's department_id changes.
-- Keeping department_id in the watched column list ensures moving an indent line into
-- or out of the Maintenance department updates Purchase FMS columns L (URS link) / M (status).

CREATE OR REPLACE FUNCTION trg_fms_writeback() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rec RECORD; o JSONB; n JSONB; cols TEXT[]; dep_cols TEXT[]; dtype TEXT; did BIGINT; did_old BIGINT; pcol TEXT;
BEGIN
  IF current_setting('zolex.history_restore', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    o := to_jsonb(OLD); n := to_jsonb(NEW);
    CASE TG_TABLE_NAME
      WHEN 'purchase_indent_headers' THEN
        IF fms_writeback_changed(o, n, ARRAY['indent_no','indent_date']) THEN
          PERFORM fms_writeback_enqueue_written('PO', ARRAY(
            SELECT DISTINCT pl.po_id FROM po_indent_sources s JOIN purchase_order_lines pl ON pl.id = s.po_line_id WHERE s.indent_id = (n ->> 'id')::bigint));
        END IF;
      WHEN 'purchase_indent_lines' THEN
        IF fms_writeback_changed(o, n, ARRAY['item_description']) THEN
          PERFORM fms_writeback_enqueue_written('PO', ARRAY(
            SELECT DISTINCT pl.po_id FROM po_indent_sources s JOIN purchase_order_lines pl ON pl.id = s.po_line_id WHERE s.indent_line_id = (n ->> 'id')::bigint));
        END IF;
      WHEN 'purchase_order_headers' THEN
        IF fms_writeback_changed(o, n, ARRAY['po_no','po_date']) THEN
          PERFORM fms_writeback_enqueue_written('GRN', ARRAY(
            SELECT DISTINCT gl.grn_id FROM grn_lines gl JOIN purchase_order_lines pl ON pl.id = gl.po_line_id WHERE pl.po_id = (n ->> 'id')::bigint));
        END IF;
      WHEN 'purchase_order_lines' THEN
        IF fms_writeback_changed(o, n, ARRAY['po_qty']) THEN
          PERFORM fms_writeback_enqueue_written('GRN', ARRAY(SELECT DISTINCT gl.grn_id FROM grn_lines gl WHERE gl.po_line_id = (n ->> 'id')::bigint));
        END IF;
      WHEN 'suppliers' THEN
        IF fms_writeback_changed(o, n, ARRAY['supplier_name']) THEN
          PERFORM fms_writeback_enqueue_written('PO', ARRAY(SELECT id FROM purchase_order_headers WHERE supplier_id = (n ->> 'id')::bigint));
          PERFORM fms_writeback_enqueue_written('GRN', ARRAY(SELECT id FROM grn_headers WHERE supplier_id = (n ->> 'id')::bigint));
        END IF;
        RETURN NULL;
      WHEN 'items' THEN
        IF fms_writeback_changed(o, n, ARRAY['main_group_id']) THEN
          PERFORM fms_writeback_enqueue_written('GRN', ARRAY(SELECT DISTINCT grn_id FROM grn_lines WHERE item_id = (n ->> 'id')::bigint));
        END IF;
        RETURN NULL;
      ELSE NULL;
    END CASE;
  END IF;
  IF TG_TABLE_NAME IN ('suppliers', 'items') THEN RETURN NULL; END IF;
  IF current_setting('zolex.business_import', true) = 'on' THEN RETURN NULL; END IF;
  CASE TG_TABLE_NAME
    WHEN 'purchase_indent_headers' THEN
      dtype := 'INDENT'; did := rec.id;
      cols := ARRAY['indent_no','indent_date','status','department_id','requester_user_id','requester_name','requested_by_user_id','created_by'];
    WHEN 'purchase_indent_lines' THEN
      dtype := 'INDENT'; did := rec.indent_id; pcol := 'indent_id';
      cols := ARRAY['indent_id','line_no','item_id','item_code','item_description','indent_qty','approved_qty','uom_id','approval_status','is_closed','department_id'];
    WHEN 'purchase_order_headers' THEN
      dtype := 'PO'; did := rec.id;
      cols := ARRAY['po_no','po_date','supplier_id','status','created_by'];
    WHEN 'purchase_order_lines' THEN
      dtype := 'PO'; did := rec.po_id; pcol := 'po_id';
      cols := ARRAY['po_id','line_no','item_id','item_code','item_description','po_qty','rate','discount_pct','uom_id'];
    WHEN 'po_indent_sources' THEN
      dtype := 'PO'; did := (SELECT l.po_id FROM purchase_order_lines l WHERE l.id = rec.po_line_id);
      cols := ARRAY['po_line_id','indent_line_id','indent_id','consumed_qty'];
    WHEN 'grn_headers' THEN
      dtype := 'GRN'; did := rec.id;
      cols := ARRAY['grn_no','grn_date','po_id','supplier_id','invoice_no','invoice_date','challan_no','challan_date','status','created_by'];
    WHEN 'grn_lines' THEN
      dtype := 'GRN'; did := rec.grn_id; pcol := 'grn_id';
      cols := ARRAY['grn_id','line_no','po_line_id','item_id','item_code','item_description','grn_qty','rate','uom_id'];
    ELSE RETURN NULL;
  END CASE;
  IF TG_OP = 'UPDATE' THEN
    IF NOT fms_writeback_changed(o, n, cols) THEN RETURN NULL; END IF;
    IF pcol IS NOT NULL AND (o ->> pcol) IS DISTINCT FROM (n ->> pcol) THEN did_old := (o ->> pcol)::bigint; END IF;
  END IF;
  PERFORM fms_writeback_enqueue(dtype, did);
  IF did_old IS NOT NULL THEN PERFORM fms_writeback_enqueue(dtype, did_old); END IF;
  RETURN NULL;
END;
$$;
