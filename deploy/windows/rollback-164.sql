-- Rollback for migration 164: Auto Reorder Indent + Imported Items columns.

-- Restore original watched fields in trg_sheet_writeback_items
CREATE OR REPLACE FUNCTION trg_sheet_writeback_items() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  f TEXT; fields TEXT[] := '{}'; old_v JSONB := '{}'::jsonb; o JSONB; n JSONB;
  watched CONSTANT TEXT[] := ARRAY['item_code','item_name','item_description','item_specification','main_group_id',
    'sub_main_group_id','uom_id','rack_id','hsn_code','qc_required','department_id','cost_centre_id','min_stock',
    'max_stock','gst_rate','lead_time_days'];
BEGIN
  IF current_setting('zolex.business_import', true) = 'on' OR current_setting('zolex.history_restore', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
  IF NEW.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM sheet_writeback_enqueue('Item Master', NEW.id::text, NEW.item_code, ARRAY['*'], '{}'::jsonb);
    RETURN NULL;
  END IF;
  o := to_jsonb(OLD); n := to_jsonb(NEW);
  FOREACH f IN ARRAY watched LOOP
    IF (o -> f) IS DISTINCT FROM (n -> f) THEN
      fields := fields || f;
      old_v := old_v || jsonb_build_object(f, o -> f);
    END IF;
  END LOOP;
  IF array_length(fields, 1) IS NOT NULL THEN
    PERFORM sheet_writeback_enqueue('Item Master', NEW.id::text, NEW.item_code, fields, old_v);
  END IF;
  RETURN NULL;
END;
$$;

ALTER TABLE auto_indents DROP CONSTRAINT IF EXISTS chk_auto_indent_suggested_qty;
DELETE FROM auto_indents WHERE status = 'NEEDS_CONFIG' OR suggested_qty <= 0;
ALTER TABLE auto_indents ADD CONSTRAINT chk_auto_indent_suggested_qty CHECK (suggested_qty > 0);
ALTER TABLE auto_indents DROP CONSTRAINT IF EXISTS chk_auto_indent_status;
ALTER TABLE auto_indents ADD CONSTRAINT chk_auto_indent_status CHECK (
  status IN ('SUGGESTED', 'PENDING_APPROVAL', 'STORE_APPROVED', 'PURCHASE_APPROVED', 'APPROVED', 'REJECTED', 'ORDERED', 'CONVERTED')
);
ALTER TABLE auto_indents
  DROP COLUMN IF EXISTS config_issue,
  DROP COLUMN IF EXISTS indent_type_name,
  DROP COLUMN IF EXISTS indent_type_id;

ALTER TABLE purchase_indent_lines DROP CONSTRAINT IF EXISTS chk_indent_line_source;
ALTER TABLE purchase_indent_lines
  DROP COLUMN IF EXISTS auto_generated_at,
  DROP COLUMN IF EXISTS trigger_reason,
  DROP COLUMN IF EXISTS trigger_pipeline_qty,
  DROP COLUMN IF EXISTS trigger_max_stock,
  DROP COLUMN IF EXISTS trigger_reorder_level,
  DROP COLUMN IF EXISTS trigger_available_stock,
  DROP COLUMN IF EXISTS line_source;

DROP INDEX IF EXISTS idx_indent_source;
ALTER TABLE purchase_indent_headers DROP CONSTRAINT IF EXISTS chk_indent_source;
ALTER TABLE purchase_indent_headers
  DROP COLUMN IF EXISTS auto_trigger_event,
  DROP COLUMN IF EXISTS indent_source;

DROP INDEX IF EXISTS idx_items_imported_status;
ALTER TABLE items DROP CONSTRAINT IF EXISTS chk_items_imported_status;
ALTER TABLE items
  DROP COLUMN IF EXISTS imported_notes,
  DROP COLUMN IF EXISTS imported_source,
  DROP COLUMN IF EXISTS imported_status,
  DROP COLUMN IF EXISTS is_imported;

DELETE FROM schema_migrations WHERE version = '164_reorder_indent_and_imported_items';
