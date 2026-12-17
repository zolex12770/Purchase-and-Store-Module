-- ============================================================================
-- 164 — Automatic Reorder Level Indent Generation + Imported Items Identification
--       Additive, non-destructive columns & constraints.
--       Reversible via deploy/windows/rollback-164.sql.
-- ============================================================================

-- 1. Item Master Imported Items columns (Column X) ------------------------------
ALTER TABLE items
  ADD COLUMN IF NOT EXISTS is_imported BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS imported_status TEXT NOT NULL DEFAULT 'NO',
  ADD COLUMN IF NOT EXISTS imported_source TEXT,
  ADD COLUMN IF NOT EXISTS imported_notes TEXT NOT NULL DEFAULT '';

ALTER TABLE items DROP CONSTRAINT IF EXISTS chk_items_imported_status;
ALTER TABLE items ADD CONSTRAINT chk_items_imported_status
  CHECK (imported_status IN ('YES', 'NO', 'VERIFICATION_REQUIRED'));

CREATE INDEX IF NOT EXISTS idx_items_imported_status
  ON items (imported_status) WHERE deleted_at IS NULL;

-- 2. Indent source identification & item-wise trigger metadata -----------------
ALTER TABLE purchase_indent_headers
  ADD COLUMN IF NOT EXISTS indent_source TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS auto_trigger_event TEXT NOT NULL DEFAULT '';

ALTER TABLE purchase_indent_headers DROP CONSTRAINT IF EXISTS chk_indent_source;
ALTER TABLE purchase_indent_headers ADD CONSTRAINT chk_indent_source
  CHECK (indent_source IN ('MANUAL', 'AUTO_REORDER'));

CREATE INDEX IF NOT EXISTS idx_indent_source ON purchase_indent_headers (indent_source);

ALTER TABLE purchase_indent_lines
  ADD COLUMN IF NOT EXISTS line_source TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS trigger_available_stock NUMERIC(18, 4),
  ADD COLUMN IF NOT EXISTS trigger_reorder_level NUMERIC(18, 4),
  ADD COLUMN IF NOT EXISTS trigger_max_stock NUMERIC(18, 4),
  ADD COLUMN IF NOT EXISTS trigger_pipeline_qty NUMERIC(18, 4),
  ADD COLUMN IF NOT EXISTS trigger_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS auto_generated_at TIMESTAMPTZ;

ALTER TABLE purchase_indent_lines DROP CONSTRAINT IF EXISTS chk_indent_line_source;
ALTER TABLE purchase_indent_lines ADD CONSTRAINT chk_indent_line_source
  CHECK (line_source IN ('MANUAL', 'AUTO_REORDER'));

-- 3. Auto-Indent tracking & configuration exception flags ----------------------
ALTER TABLE auto_indents
  ADD COLUMN IF NOT EXISTS indent_type_id BIGINT REFERENCES lookups(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS indent_type_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS config_issue TEXT NOT NULL DEFAULT '';

ALTER TABLE auto_indents DROP CONSTRAINT IF EXISTS chk_auto_indent_status;
ALTER TABLE auto_indents ADD CONSTRAINT chk_auto_indent_status CHECK (
  status IN (
    'SUGGESTED', 'PENDING_APPROVAL', 'STORE_APPROVED', 'PURCHASE_APPROVED',
    'APPROVED', 'REJECTED', 'ORDERED', 'CONVERTED', 'NEEDS_CONFIG'
  )
);

ALTER TABLE auto_indents DROP CONSTRAINT IF EXISTS chk_auto_indent_suggested_qty;
ALTER TABLE auto_indents ADD CONSTRAINT chk_auto_indent_suggested_qty CHECK (suggested_qty >= 0);

-- 4. Sheet mapping & writeback trigger for Imported Items (Col X) / Reorder (Col W)
UPDATE google_sheet_mappings
   SET column_map = column_map || '[{"field":"is_imported","headers":["Imported Items","Imported Item","Imported"]}]'::jsonb,
       updated_at = now()
 WHERE sheet_name = 'Item Master'
   AND NOT EXISTS (
     SELECT 1 FROM jsonb_array_elements(column_map) elem WHERE elem->>'field' = 'is_imported'
   );

CREATE OR REPLACE FUNCTION trg_sheet_writeback_items() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  f TEXT; fields TEXT[] := '{}'; old_v JSONB := '{}'::jsonb; o JSONB; n JSONB;
  watched CONSTANT TEXT[] := ARRAY[
    'item_code','item_name','item_description','item_specification','main_group_id',
    'sub_main_group_id','uom_id','rack_id','hsn_code','qc_required','department_id',
    'cost_centre_id','min_stock','max_stock','gst_rate','lead_time_days',
    'urs_require','reorder_level','is_imported'
  ];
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
