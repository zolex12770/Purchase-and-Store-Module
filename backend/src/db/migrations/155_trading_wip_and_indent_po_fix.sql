-- Migration 155:
--   1. Reclassifies Trading Material items & stock (e.g. PB00-10, PB30 and ZG/TM/ GRN movements)
--      out of WIP inventory into TRADING without duplicating or losing stock quantities.
--   2. Rebalances over-allocated multi-line same-item po_indent_sources (e.g. ZI/SS/1112, ZI/AI/01125)
--      while preserving total PO line quantities, and closes APPROVED indents whose open lines are 0.
--
-- Fully reversible via deploy/windows/rollback-155.sql using p20_remediation_log.

CREATE TABLE IF NOT EXISTS p20_remediation_log (
  id          BIGSERIAL PRIMARY KEY,
  entity      TEXT NOT NULL,
  pk_id       BIGINT NOT NULL,
  old_data    JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── 1. Trading Material vs WIP Inventory ────────────────────────────────────

DO $$
DECLARE
  v_trading_type_id BIGINT;
  v_trading_sheet_id TEXT;
BEGIN
  SELECT id INTO v_trading_type_id
    FROM lookups
   WHERE category = 'ITEM_TYPE' AND deleted_at IS NULL
     AND lower(name) IN ('trading material', 'trading')
   ORDER BY CASE WHEN lower(name) = 'trading material' THEN 0 ELSE 1 END, id
   LIMIT 1;

  SELECT COALESCE(
           NULLIF(MAX(source_spreadsheet_id), ''),
           NULLIF((SELECT MAX(spreadsheet_id) FROM inventory_sheet_outbox WHERE category = 'TRADING' AND spreadsheet_id IS NOT NULL), '')
         )
    INTO v_trading_sheet_id
    FROM inventory_items
   WHERE category = 'TRADING' AND deleted_at IS NULL;

  -- Log & fix active items that are clearly Trading Material (PB00-10, PB30, Trading item/indent types, or WIP items with active ZG/TM/ GRNs)
  WITH tm_targets AS (
    SELECT i.id, i.inventory_category, i.item_type_id
      FROM items i
      LEFT JOIN lookups it ON it.id = i.item_type_id
      LEFT JOIN lookups idt ON idt.id = i.indent_type_id
     WHERE i.deleted_at IS NULL
       AND (
         upper(i.item_code) IN ('PB00-10', 'PB30')
         OR COALESCE(it.name, '') ~* '\yTRADING\y'
         OR COALESCE(idt.name, '') ~* '\yTRADING\y'
         OR (
           i.inventory_category = 'WIP'
           AND EXISTS (
             SELECT 1
               FROM grn_lines gl
               JOIN grn_headers gh ON gh.id = gl.grn_id
              WHERE gl.item_id = i.id
                AND COALESCE(gh.status, '') <> 'CANCELLED'
                AND gh.grn_no ~* '^Z[GI]?/TM/'
           )
         )
       )
       AND (
         i.inventory_category IS DISTINCT FROM 'TRADING'
         OR (i.item_type_id IS NULL AND v_trading_type_id IS NOT NULL)
       )
  ),
  logged AS (
    INSERT INTO p20_remediation_log (entity, pk_id, old_data)
    SELECT 'items', t.id,
           jsonb_build_object('inventory_category', t.inventory_category, 'item_type_id', t.item_type_id)
      FROM tm_targets t
     WHERE NOT EXISTS (SELECT 1 FROM p20_remediation_log l WHERE l.entity = 'items' AND l.pk_id = t.id)
    RETURNING pk_id
  )
  UPDATE items i
     SET inventory_category = 'TRADING',
         item_type_id = COALESCE(i.item_type_id, CASE WHEN upper(i.item_code) IN ('PB00-10', 'PB30') OR i.inventory_category = 'WIP' THEN v_trading_type_id ELSE i.item_type_id END),
         updated_at = now()
    FROM tm_targets t
   WHERE i.id = t.id;

  -- Log & move Trading Material inventory_items out of WIP into TRADING (only when no active TRADING row already exists for that code)
  WITH wip_tm AS (
    SELECT ii.id, ii.category, ii.source_spreadsheet_id, ii.source_tab, ii.source_row_index, ii.recon_note
      FROM inventory_items ii
      LEFT JOIN items i ON i.id = ii.item_id
     WHERE ii.deleted_at IS NULL
       AND ii.category = 'WIP'
       AND (
         upper(ii.item_code) IN ('PB00-10', 'PB30')
         OR i.inventory_category = 'TRADING'
         OR EXISTS (
           SELECT 1
             FROM grn_lines gl
             JOIN grn_headers gh ON gh.id = gl.grn_id
            WHERE gl.item_id = ii.item_id
              AND COALESCE(gh.status, '') <> 'CANCELLED'
              AND gh.grn_no ~* '^Z[GI]?/TM/'
         )
       )
       AND NOT EXISTS (
         SELECT 1 FROM inventory_items other
          WHERE other.deleted_at IS NULL
            AND other.category = 'TRADING'
            AND upper(other.item_code) = upper(ii.item_code)
       )
  ),
  logged_inv AS (
    INSERT INTO p20_remediation_log (entity, pk_id, old_data)
    SELECT 'inventory_items', w.id,
           jsonb_build_object(
             'category', w.category,
             'source_spreadsheet_id', w.source_spreadsheet_id,
             'source_tab', w.source_tab,
             'source_row_index', w.source_row_index,
             'recon_note', w.recon_note
           )
      FROM wip_tm w
     WHERE NOT EXISTS (SELECT 1 FROM p20_remediation_log l WHERE l.entity = 'inventory_items' AND l.pk_id = w.id)
    RETURNING pk_id
  )
  UPDATE inventory_items ii
     SET category = 'TRADING',
         source_spreadsheet_id = COALESCE(v_trading_sheet_id, ii.source_spreadsheet_id),
         source_tab = NULL,
         source_row_index = NULL,
         recon_note = COALESCE(ii.recon_note, 'Reclassified from WIP to TRADING (Migration 155)'),
         updated_at = now()
    FROM wip_tm w
   WHERE ii.id = w.id;

  -- Log & fix inventory_sheet_outbox rows for ZG/TM/ GRNs & PB00-10/PB30 that were tagged WIP or unassigned NULL
  WITH ob_targets AS (
    SELECT o.id, o.category, o.tab, o.spreadsheet_id
      FROM inventory_sheet_outbox o
     WHERE (
         o.doc_no ~* '^Z[GI]?/TM/'
         OR upper(o.item_code) IN ('PB00-10', 'PB30')
       )
       AND (o.category = 'WIP' OR o.category IS NULL)
  ),
  logged_ob AS (
    INSERT INTO p20_remediation_log (entity, pk_id, old_data)
    SELECT 'inventory_sheet_outbox', o.id,
           jsonb_build_object('category', o.category, 'tab', o.tab, 'spreadsheet_id', o.spreadsheet_id)
      FROM ob_targets o
     WHERE NOT EXISTS (SELECT 1 FROM p20_remediation_log l WHERE l.entity = 'inventory_sheet_outbox' AND l.pk_id = o.id)
    RETURNING pk_id
  )
  UPDATE inventory_sheet_outbox o
     SET category = 'TRADING',
         tab = CASE WHEN t.tab = 'Inward WIP' OR t.tab IS NULL THEN 'Inward Trading' ELSE t.tab END,
         spreadsheet_id = COALESCE(v_trading_sheet_id, o.spreadsheet_id)
    FROM ob_targets t
   WHERE o.id = t.id;
END $$;

-- ── 2. Rebalance over-consumed multi-line indent sources & close completed indents ──

DO $$
DECLARE
  v_grp RECORD;
  v_po RECORD;
  v_line RECORD;
  v_left NUMERIC;
  v_take NUMERIC;
  v_first_line_id BIGINT;
  v_ind_ids BIGINT[];
  v_rem NUMERIC[];
  v_idx INT;
  v_ind RECORD;
  v_open_count INT;
  v_line_count INT;
BEGIN
  PERFORM set_config('zolex.po_excess_confirmed', 'on', true);

  FOR v_grp IN
    SELECT l.indent_id, l.item_id
      FROM purchase_indent_lines l
      JOIN purchase_indent_headers h ON h.id = l.indent_id
      JOIN v_indent_line_balance v ON v.indent_line_id = l.id
     WHERE h.status IN ('APPROVED', 'CLOSED')
     GROUP BY l.indent_id, l.item_id
    HAVING COUNT(*) > 1
       AND bool_or(v.ordered_qty > v.indent_qty + 0.0005)
       AND bool_or(v.pending_po_qty > 0.0005 AND NOT v.is_closed AND v.approval_state <> 'REJECTED')
  LOOP
    SELECT array_agg(l.id ORDER BY l.line_no, l.id),
           array_agg(GREATEST(v.indent_qty, 0)::numeric ORDER BY l.line_no, l.id)
      INTO v_ind_ids, v_rem
      FROM purchase_indent_lines l
      JOIN v_indent_line_balance v ON v.indent_line_id = l.id
     WHERE l.indent_id = v_grp.indent_id AND l.item_id = v_grp.item_id
       AND NOT l.is_closed AND v.approval_state <> 'REJECTED';

    IF v_ind_ids IS NULL OR array_length(v_ind_ids, 1) < 2 THEN
      CONTINUE;
    END IF;
    v_first_line_id := v_ind_ids[1];

    -- Snapshot and remove current non-cancelled po_indent_sources rows for this group
    INSERT INTO p20_remediation_log (entity, pk_id, old_data)
    SELECT 'po_indent_sources_deleted', pis.id,
           jsonb_build_object(
             'po_line_id', pis.po_line_id,
             'indent_line_id', pis.indent_line_id,
             'indent_id', pis.indent_id,
             'consumed_qty', pis.consumed_qty
           )
      FROM po_indent_sources pis
      JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
      JOIN purchase_order_headers poh ON poh.id = pol.po_id
     WHERE pis.indent_line_id = ANY(v_ind_ids)
       AND COALESCE(poh.status, '') <> 'CANCELLED';

    -- Re-insert cleanly per PO line across sibling indent lines while conserving total PO qty
    FOR v_po IN
      SELECT pis.po_line_id, SUM(pis.consumed_qty)::numeric AS total_qty
        FROM po_indent_sources pis
        JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
        JOIN purchase_order_headers poh ON poh.id = pol.po_id
       WHERE pis.indent_line_id = ANY(v_ind_ids)
         AND COALESCE(poh.status, '') <> 'CANCELLED'
       GROUP BY pis.po_line_id
       ORDER BY pis.po_line_id
    LOOP
      DELETE FROM po_indent_sources
       WHERE po_line_id = v_po.po_line_id
         AND indent_line_id = ANY(v_ind_ids);

      v_left := v_po.total_qty;
      FOR v_idx IN 1..array_length(v_ind_ids, 1) LOOP
        EXIT WHEN v_left <= 0.0005;
        IF v_rem[v_idx] <= 0.0005 THEN
          CONTINUE;
        END IF;
        v_take := ROUND(LEAST(v_left, v_rem[v_idx]), 4);
        INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
        VALUES (v_po.po_line_id, v_ind_ids[v_idx], v_grp.indent_id, v_take)
        RETURNING id INTO v_line;
        INSERT INTO p20_remediation_log (entity, pk_id, old_data)
        VALUES ('po_indent_sources_inserted', v_line.id, jsonb_build_object('po_line_id', v_po.po_line_id, 'indent_line_id', v_ind_ids[v_idx]));
        v_rem[v_idx] := v_rem[v_idx] - v_take;
        v_left := v_left - v_take;
      END LOOP;

      IF v_left > 0.0005 THEN
        INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
        VALUES (v_po.po_line_id, v_first_line_id, v_grp.indent_id, ROUND(v_left, 4))
        ON CONFLICT (po_line_id, indent_line_id)
        DO UPDATE SET consumed_qty = po_indent_sources.consumed_qty + EXCLUDED.consumed_qty
        RETURNING id INTO v_line;
        INSERT INTO p20_remediation_log (entity, pk_id, old_data)
        VALUES ('po_indent_sources_inserted', v_line.id, jsonb_build_object('po_line_id', v_po.po_line_id, 'indent_line_id', v_first_line_id))
        ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END LOOP;

  -- Close APPROVED indents whose every line is now complete (open_line_count = 0, line_count > 0)
  FOR v_ind IN
    SELECT h.id, h.status, h.closed_at, h.close_reason, b.open_line_count, b.line_count
      FROM purchase_indent_headers h
      JOIN v_indent_header_balance b ON b.indent_id = h.id
     WHERE h.status = 'APPROVED'
       AND b.line_count > 0
       AND b.open_line_count = 0
  LOOP
    INSERT INTO p20_remediation_log (entity, pk_id, old_data)
    SELECT 'purchase_indent_headers', v_ind.id,
           jsonb_build_object('status', v_ind.status, 'closed_at', v_ind.closed_at, 'close_reason', v_ind.close_reason)
     WHERE NOT EXISTS (
       SELECT 1 FROM p20_remediation_log l WHERE l.entity = 'purchase_indent_headers' AND l.pk_id = v_ind.id
     );

    UPDATE purchase_indent_headers
       SET status = 'CLOSED',
           closed_at = now(),
           close_reason = COALESCE(close_reason, 'All lines complete'),
           updated_at = now()
     WHERE id = v_ind.id;
  END LOOP;
END $$;
