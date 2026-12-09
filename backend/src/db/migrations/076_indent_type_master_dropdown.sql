-- Owner, 2026-12-01: the Indent Type dropdown shows the Supporting Master "Indent Type" list (active
-- entries). The Item Master sync used to switch on the item categories it files items under (e.g.
-- "Tools & Dies", "Trading Material"); those are switched off again here (never deleted: items and
-- documents keep showing them). Only sync-made entries that active items carry and no indent uses.
WITH cats AS (
  SELECT l.id, l.code, l.name
    FROM lookups l
   WHERE l.category = 'INDENT_TYPE' AND l.deleted_at IS NULL AND l.is_active = TRUE
     AND COALESCE(l.extra->>'seed', '') = 'google-sync'
     AND EXISTS (SELECT 1 FROM items i WHERE i.indent_type_id = l.id AND i.deleted_at IS NULL AND i.is_active = TRUE)
     AND NOT EXISTS (SELECT 1 FROM purchase_indent_headers h WHERE h.indent_type_id = l.id)
), off AS (
  UPDATE lookups l SET is_active = FALSE, updated_at = now() FROM cats WHERE l.id = cats.id
  RETURNING l.id, l.code, l.name
)
INSERT INTO audit_logs (action, entity, entity_id, entity_label, before_data, after_data, source, message)
SELECT 'UPDATE', 'lookup', off.id::text, off.name, '{"is_active": true}'::jsonb, '{"is_active": false}'::jsonb, 'SYSTEM',
       'Migration 076: Item Master category removed from the Indent Type dropdown (Supporting Master list only)'
  FROM off;
