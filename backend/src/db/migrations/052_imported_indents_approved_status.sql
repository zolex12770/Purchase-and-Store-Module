-- ============================================================================
-- 052 — Imported Indents Approved Status & Indent Type Backfill
--
-- 1. Historical and imported indents from Google Sheets (created_by IS NULL)
--    represent approved factory demands. If they are currently PENDING_APPROVAL,
--    set their status to APPROVED and approved_at to indent_date so their unfulfilled
--    lines become immediately eligible for Purchase Order creation in v_indent_line_balance.
--
-- 2. Backfill items.indent_type_id for unmapped items (indent_type_id IS NULL)
--    using authoritative business mappings (inventory_category & main_group).
-- ============================================================================

-- 1. Approve imported indents
UPDATE purchase_indent_headers
   SET status = 'APPROVED',
       approved_at = COALESCE(approved_at, indent_date::timestamp)
 WHERE created_by IS NULL
   AND status = 'PENDING_APPROVAL';

-- 2. Backfill Raw Material items (inventory_category = 'RM')
UPDATE items
   SET indent_type_id = (
     SELECT id FROM lookups
      WHERE category = 'INDENT_TYPE'
        AND (code ILIKE '%RAW_MATERIAL%' OR name ILIKE '%RAW MATERIAL%')
        AND deleted_at IS NULL
      LIMIT 1
   ),
   updated_at = now()
 WHERE indent_type_id IS NULL
   AND inventory_category = 'RM';

-- 3. Backfill Trading items (inventory_category = 'TRADING')
UPDATE items
   SET indent_type_id = (
     SELECT id FROM lookups
      WHERE category = 'INDENT_TYPE'
        AND (code ILIKE '%TRADING%' OR name ILIKE '%TRADING%')
        AND deleted_at IS NULL
      LIMIT 1
   ),
   updated_at = now()
 WHERE indent_type_id IS NULL
   AND inventory_category = 'TRADING';

-- 4. Backfill Semi-Finished / WIP items (inventory_category = 'WIP')
UPDATE items
   SET indent_type_id = (
     SELECT id FROM lookups
      WHERE category = 'INDENT_TYPE'
        AND (code ILIKE '%SEMI_FINISHED%' OR code ILIKE '%WIP%' OR name ILIKE '%SEMI FINISHED%')
        AND deleted_at IS NULL
      LIMIT 1
   ),
   updated_at = now()
 WHERE indent_type_id IS NULL
   AND inventory_category = 'WIP';

-- 5. Backfill Packing items
UPDATE items i
   SET indent_type_id = (
     SELECT id FROM lookups
      WHERE category = 'INDENT_TYPE'
        AND (code ILIKE '%PACKING%' OR name ILIKE '%PACKING%')
        AND deleted_at IS NULL
      LIMIT 1
   ),
   updated_at = now()
  FROM lookups mg
 WHERE i.indent_type_id IS NULL
   AND mg.id = i.main_group_id
   AND (
     lower(mg.name) IN ('label', 'box', 'bag', 'wooden pallet', 'cap', 'ld plain bag', 'corrugated box', 'tape', 'stretch film', 'volte box', 'jar')
     OR lower(i.item_description) LIKE '%packing%'
     OR lower(i.item_description) LIKE '%corrugated%'
     OR lower(i.item_description) LIKE '%box%'
     OR lower(i.item_description) LIKE '%bag%'
     OR lower(i.item_description) LIKE '%pallet%'
     OR lower(i.item_description) LIKE '%label%'
     OR lower(i.item_description) LIKE '%tape%'
   );

-- 6. Backfill Chemical items
UPDATE items i
   SET indent_type_id = (
     SELECT id FROM lookups
      WHERE category = 'INDENT_TYPE'
        AND (code ILIKE '%CHEMICAL%' OR name ILIKE '%CHEMICAL%')
        AND deleted_at IS NULL
      LIMIT 1
   ),
   updated_at = now()
  FROM lookups mg
 WHERE i.indent_type_id IS NULL
   AND mg.id = i.main_group_id
   AND (
     lower(mg.name) LIKE '%chemical%'
     OR lower(mg.name) LIKE '%oil%'
     OR lower(i.item_description) LIKE '%chemical%'
     OR lower(i.item_description) LIKE '%acid%'
     OR lower(i.item_description) LIKE '%thinner%'
     OR lower(i.item_description) LIKE '%oil%'
     OR lower(i.item_description) LIKE '%lubricant%'
     OR lower(i.item_description) LIKE '%grease%'
   );

-- 7. Backfill Capital Goods items
UPDATE items i
   SET indent_type_id = (
     SELECT id FROM lookups
      WHERE category = 'INDENT_TYPE'
        AND (code ILIKE '%CAPITAL%' OR name ILIKE '%CAPITAL%')
        AND deleted_at IS NULL
      LIMIT 1
   ),
   updated_at = now()
  FROM lookups mg
 WHERE i.indent_type_id IS NULL
   AND mg.id = i.main_group_id
   AND (
     lower(mg.name) LIKE '%die%'
     OR lower(mg.name) LIKE '%machine%'
     OR lower(mg.name) LIKE '%it division%'
     OR lower(i.item_description) LIKE '%machine%'
     OR lower(i.item_description) LIKE '%equipment%'
   );

-- 8. Backfill Consumable / General Store items
UPDATE items i
   SET indent_type_id = (
     SELECT id FROM lookups
      WHERE category = 'INDENT_TYPE'
        AND (code ILIKE '%CONSUMABLE%' OR name ILIKE '%CONSUMABLE%' OR code ILIKE '%STORES%')
        AND deleted_at IS NULL
      LIMIT 1
   ),
   updated_at = now()
  FROM lookups mg
 WHERE i.indent_type_id IS NULL
   AND i.inventory_category = 'GENERAL'
   AND mg.id = i.main_group_id
   AND NOT (
     lower(mg.name) IN ('label', 'box', 'bag', 'wooden pallet', 'cap', 'ld plain bag', 'corrugated box', 'tape', 'stretch film', 'volte box', 'jar')
     OR lower(i.item_description) LIKE '%corrugated box%'
     OR lower(i.item_description) LIKE '%wooden pallet%'
   );
