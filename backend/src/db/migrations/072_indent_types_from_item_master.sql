-- ============================================================================
-- 072 — Indent Types come from the Item Master (owner, 2026-12-01)
--
-- The Indent Type dropdown showed the GRN names of the "Indent / PO / GRN Type" tab
-- ("RAW MATERIAL GOODS RECEIPT NOTE" ...): the sync read that tab's Indent Type column into
-- INDENT_TYPE and switched every other type off on each run. Separately, the Item Master's
-- "Indent Type" column is a VLOOKUP over an IMPORTRANGE; read while Google was still loading it
-- (or for a code the lookup does not find) it shows "Loading..." / "#N/A (...)", and the sync
-- stored that text: 1,455 INDENT_TYPE rows named after error messages, 3,040 active items filed
-- under them (production backup 2026-12-01 09:11 IST). The code (engine.ts, p4-itype) no longer
-- does either. This migration repairs the data:
--
--   1. Items filed under an error/placeholder Indent Type become unclassified (NULL). The value
--      they had was never a type. The next Item Master sync files every item whose cell holds a
--      real type under it. Before-values: one audit_logs row (item id, code, old type).
--   2. INDENT_TYPE / MAIN_GROUP rows named after a sheet error / placeholder are soft-deleted when
--      no item, indent, PO, GRN or sub-group references them; any other such row is switched off.
--   3. INDENT_TYPE agrees with the Item Master: types active items carry are switched on;
--      sync-made / demo types no active item carries are switched off (never deleted —
--      documents that carry them still show them). Admin-made types are left as they are.
-- Idempotent: a second run finds nothing to change.
-- ============================================================================

-- 1. Unclassify items filed under an error / placeholder Indent Type, keeping the before-values.
WITH junk AS (
  SELECT id FROM lookups
   WHERE category = 'INDENT_TYPE'
     AND (name ~* '^#(N/A|REF!|VALUE!|NAME\?|DIV/0!|NUM!|NULL!|ERROR!|SPILL!|CALC!)' OR name ~* '^loading(\.\.\.|…)')
), hit AS (
  SELECT i.id, i.item_code, i.is_active, l.name AS old_name, i.indent_type_source AS old_source
    FROM items i JOIN lookups l ON l.id = i.indent_type_id
   WHERE i.indent_type_id IN (SELECT id FROM junk)
), logged AS (
  INSERT INTO audit_logs (actor_name, action, entity, entity_label, before_data, after_data, source, result, message)
  SELECT 'migration 072', 'UPDATE', 'items', 'Indent Type from sheet error values',
         jsonb_build_object('items', jsonb_agg(jsonb_build_object(
           'id', id, 'code', item_code, 'active', is_active,
           'indentType', left(old_name, 80), 'source', old_source) ORDER BY id)),
         jsonb_build_object('indentType', NULL, 'count', count(*)),
         'SYSTEM', 'SUCCESS',
         count(*) || ' item(s) were filed under an Indent Type that was a sheet error or "Loading..." placeholder ' ||
         '(' || count(*) FILTER (WHERE is_active) || ' active). They are now unclassified until the Item Master tab names a real Indent Type.'
    FROM hit
  HAVING count(*) > 0
  RETURNING id
)
UPDATE items i
   SET indent_type_id = NULL, indent_type_source = NULL, updated_at = now()
  FROM hit
 WHERE i.id = hit.id;

-- 2. Master rows named after a sheet error / placeholder: soft-delete when unreferenced, else switch off.
-- (Only INDENT_TYPE and MAIN_GROUP, whose every reference is checked below; any other category's
-- error-named row — e.g. one UOM "#REF!" — is only switched off by the next statement.)
UPDATE lookups l
   SET deleted_at = now(), is_active = FALSE, updated_at = now()
 WHERE l.deleted_at IS NULL AND l.category IN ('INDENT_TYPE', 'MAIN_GROUP')
   AND (l.name ~* '^#(N/A|REF!|VALUE!|NAME\?|DIV/0!|NUM!|NULL!|ERROR!|SPILL!|CALC!)' OR l.name ~* '^loading(\.\.\.|…)')
   AND NOT EXISTS (SELECT 1 FROM items i WHERE l.id IN (i.indent_type_id, i.item_type_id, i.department_id, i.cost_centre_id,
                                                       i.main_group_id, i.sub_main_group_id, i.uom_id))
   AND NOT EXISTS (SELECT 1 FROM purchase_indent_headers h WHERE l.id IN (h.indent_type_id, h.department_id, h.cost_centre_id))
   AND NOT EXISTS (SELECT 1 FROM purchase_order_headers p WHERE l.id IN (p.indent_type_id, p.po_type_id))
   AND NOT EXISTS (SELECT 1 FROM grn_headers g WHERE l.id IN (g.indent_type_id, g.grn_type_id))
   AND NOT EXISTS (SELECT 1 FROM lookups c WHERE c.parent_id = l.id AND c.deleted_at IS NULL);

UPDATE lookups
   SET is_active = FALSE, updated_at = now()
 WHERE deleted_at IS NULL AND is_active = TRUE
   AND (name ~* '^#(N/A|REF!|VALUE!|NAME\?|DIV/0!|NUM!|NULL!|ERROR!|SPILL!|CALC!)' OR name ~* '^loading(\.\.\.|…)');

-- 3. INDENT_TYPE activity follows the Item Master (same rule as reconcileIndentTypesFromItems).
UPDATE lookups SET is_active = TRUE, updated_at = now()
 WHERE category = 'INDENT_TYPE' AND deleted_at IS NULL AND is_active = FALSE
   AND id IN (SELECT DISTINCT indent_type_id FROM items
               WHERE deleted_at IS NULL AND is_active = TRUE AND indent_type_id IS NOT NULL);

UPDATE lookups SET is_active = FALSE, updated_at = now()
 WHERE category = 'INDENT_TYPE' AND deleted_at IS NULL AND is_active = TRUE
   AND COALESCE(extra->>'seed', '') IN ('demo', 'google-sync')
   AND id NOT IN (SELECT DISTINCT indent_type_id FROM items
                   WHERE deleted_at IS NULL AND is_active = TRUE AND indent_type_id IS NOT NULL);
