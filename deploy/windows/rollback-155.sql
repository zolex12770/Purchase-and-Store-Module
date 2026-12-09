-- ============================================================================
-- Rollback for migration 155_trading_wip_and_indent_po_fix.sql
-- Restores items, inventory_items, inventory_sheet_outbox, po_indent_sources,
-- and purchase_indent_headers from p20_remediation_log without losing data.
-- ============================================================================

BEGIN;

-- 1. Restore closed indents back to APPROVED
UPDATE purchase_indent_headers h
   SET status = (l.old_data->>'status'),
       closed_at = (l.old_data->>'closed_at')::timestamptz,
       close_reason = NULLIF(l.old_data->>'close_reason', ''),
       updated_at = now()
  FROM p20_remediation_log l
 WHERE l.entity = 'purchase_indent_headers'
   AND h.id = l.pk_id;

-- 2. Restore original po_indent_sources links
DELETE FROM po_indent_sources
 WHERE id IN (
   SELECT DISTINCT pk_id FROM p20_remediation_log WHERE entity = 'po_indent_sources_inserted'
 );

INSERT INTO po_indent_sources (id, po_line_id, indent_line_id, indent_id, consumed_qty)
SELECT l.pk_id,
       (l.old_data->>'po_line_id')::bigint,
       (l.old_data->>'indent_line_id')::bigint,
       (l.old_data->>'indent_id')::bigint,
       (l.old_data->>'consumed_qty')::numeric
  FROM p20_remediation_log l
 WHERE l.entity = 'po_indent_sources_deleted'
ON CONFLICT (po_line_id, indent_line_id) DO UPDATE
   SET consumed_qty = EXCLUDED.consumed_qty;

-- 3. Restore inventory_sheet_outbox category / tab / spreadsheet_id
UPDATE inventory_sheet_outbox o
   SET category = NULLIF(l.old_data->>'category', ''),
       tab = NULLIF(l.old_data->>'tab', ''),
       spreadsheet_id = NULLIF(l.old_data->>'spreadsheet_id', '')
  FROM p20_remediation_log l
 WHERE l.entity = 'inventory_sheet_outbox'
   AND o.id = l.pk_id;

-- 4. Restore inventory_items category / source tab & row
UPDATE inventory_items ii
   SET category = (l.old_data->>'category'),
       source_spreadsheet_id = NULLIF(l.old_data->>'source_spreadsheet_id', ''),
       source_tab = NULLIF(l.old_data->>'source_tab', ''),
       source_row_index = CASE WHEN l.old_data->>'source_row_index' IS NULL OR l.old_data->>'source_row_index' = '' THEN NULL ELSE (l.old_data->>'source_row_index')::int END,
       recon_note = NULLIF(l.old_data->>'recon_note', ''),
       updated_at = now()
  FROM p20_remediation_log l
 WHERE l.entity = 'inventory_items'
   AND ii.id = l.pk_id;

-- 5. Restore items.inventory_category / item_type_id
UPDATE items i
   SET inventory_category = (l.old_data->>'inventory_category'),
       item_type_id = CASE WHEN l.old_data->>'item_type_id' IS NULL OR l.old_data->>'item_type_id' = '' THEN NULL ELSE (l.old_data->>'item_type_id')::bigint END,
       updated_at = now()
  FROM p20_remediation_log l
 WHERE l.entity = 'items'
   AND i.id = l.pk_id;

DROP TABLE IF EXISTS p20_remediation_log;

DELETE FROM schema_migrations WHERE version = '155_trading_wip_and_indent_po_fix';

COMMIT;
