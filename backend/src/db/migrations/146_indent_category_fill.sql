-- p12 (owner directive 5-Dec-2026 "INDENT TYPE - FIX EVERYWHERE"): the Indent Type of indents, POs and GRNs.
--
-- The ERP's Indent Type is the CATEGORY of the "Indent / PO / GRN Type" master tab and the Item Master's
-- column L (Packing Material / Raw Material / STORES & SPARES ... PURCHASE INDENT: the active INDENT_TYPE
-- lookups). It picks the document's number series (ZI/PM, Z/PM, ZG/PM ...) and the items the indent form
-- offers. Documents imported from the Google Sheet carry instead the Purchase FMS column K value
-- (Consumable / Non Consumable / New Requirement / Trading: inactive lookups, the FMS's own classification)
-- or nothing: on 5-Dec-2026 2,188 of 2,220 indents, 2,451 POs and ~3,400 GRNs of FY 2026-27 had no
-- category, so they showed no type under any Indent Type filter and in the type columns.
--
-- zolex_fill_indent_categories() gives a document WITHOUT an active category one, only from evidence:
--   1. its number series, where a series belongs to exactly one category (CG CM OM PM RM SM TM TD: the
--      numbering issues these series by category, domain/numbering.ts SERIES_WORDS);
--   2. its current type, when that is a GRN/PO-type spelling of a category ("RAW MATERIAL GOODS RECEIPT
--      NOTE", "General Items" ...);
--   3. for a PO: the one category of every indent it draws on; for a GRN: the category of its PO(s);
--   4. the one category EVERY item of the document has in the Item Master (an item without one: no evidence).
-- The SS series is shared by four categories (Stores & Spares, General Item, Electrical, Maintenance
-- Spares): an SS document only takes one of those four. No evidence, or evidence naming several
-- categories: the document keeps what it has (never a default). A document that already has a category,
-- or that the fill already typed once (indent_type_fill_log), is never changed. Every change is logged
-- (indent_type_fill_log, old and new) and audited.
-- A CATEGORY (p12 review): one of the twelve column-L categories of 5-Dec-2026, whether or not the column-L
-- alignment has it switched on at the moment, or any other active Indent Type except the FMS's own words
-- (Consumable / Non Consumable / New Requirement / Trading), which are never a category.
-- The Google sync calls the function after each run, so documents imported later are classified too.
--
-- Also (same directive, data corrections with source evidence):
--   * 62 items carried a GRN/PO-type name as Indent Type ("TRADING MATERIAL  GOODS RECEIPT NOTE",
--     "RAW MATERIAL GOODS RECEIPT NOTE", "SEMI FINISHED MATERIAL GRN", "General Items"): under no category
--     and not "unclassified", they could not be picked on any indent. They take the category of that name.
--   * GRN ZG/SM/0005 (3-Apr-2026) was linked to Z/SM/00039 of FY 2026-27 (dated 1-Sep-2026); the store
--     register names Z/SM/00039 dated 20-Feb-2026 (FY 2025-26), which the ERP does not hold. Since p8 the
--     sync never links a receipt to a later FY's PO of the same number (GRN_PO_IN_OTHER_FY): unlinked the same
--     way (stock quantities and the GRN itself unchanged; its stock-ledger row's PO link goes with it; the PO line
--     is fully received either way).

CREATE TABLE IF NOT EXISTS indent_type_fill_log (
  id             BIGSERIAL PRIMARY KEY,
  doc_type       TEXT NOT NULL CHECK (doc_type IN ('INDENT', 'PO', 'GRN', 'ITEM')),
  doc_id         BIGINT NOT NULL,
  doc_no         TEXT NOT NULL,
  financial_year TEXT,
  old_type_id    BIGINT,
  old_type_name  TEXT,
  new_type_id    BIGINT NOT NULL,
  new_type_name  TEXT NOT NULL,
  evidence       TEXT NOT NULL,
  source         TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_indent_type_fill_log_doc ON indent_type_fill_log (doc_type, doc_id);

-- The Indent Type with this name (spaces collapsed, case ignored; an active one first), or NULL.
CREATE OR REPLACE FUNCTION zolex_indent_category_id(p_name TEXT) RETURNS BIGINT LANGUAGE sql STABLE AS $$
  SELECT id::bigint FROM lookups
   WHERE category = 'INDENT_TYPE' AND deleted_at IS NULL
     AND upper(regexp_replace(btrim(name), '\s+', ' ', 'g')) = upper(regexp_replace(btrim(p_name), '\s+', ' ', 'g'))
   ORDER BY is_active DESC, id LIMIT 1
$$;

-- A category: one of the twelve column-L categories (switched on or not), or another ACTIVE Indent Type that
-- is not an FMS word. The column-L alignment switches types on and off as the Item Master changes: that never
-- makes a document's category a candidate for re-typing, and an FMS word switched on never becomes one.
CREATE OR REPLACE FUNCTION zolex_is_indent_category(p_id BIGINT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT p_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM lookups l CROSS JOIN LATERAL (SELECT upper(regexp_replace(btrim(l.name), '\s+', ' ', 'g')) AS k) n
     WHERE l.id = p_id AND l.category = 'INDENT_TYPE' AND l.deleted_at IS NULL
       AND n.k NOT IN ('CONSUMABLE', 'NON CONSUMABLE', 'NEW REQUIREMENT', 'TRADING')
       AND (l.is_active OR n.k IN ('CAPITAL GOODS PURCHASE INDENT', 'CHEMICAL MATERIAL PURCHASE INDENT',
            'ELECTRICAL MATERIAL PURCHASE INDENT', 'GENERAL ITEM PURCHASE INDENT', 'MAINTENANCE SPARES PURCHASE INDENT',
            'OTHER MATERIAL PURCHASE INDENT', 'PACKING MATERIAL PURCHASE INDENT', 'RAW MATERIAL PURCHASE INDENT',
            'SEMI FINISHED MATERIAL PURCHASE INDENT', 'STORES & SPARES PURCHASE INDENT', 'TOOLS & DIES PURCHASE INDENT',
            'TRADING MATERIAL PURCHASE INDENT')))
$$;

-- The four categories that share the SS series.
CREATE OR REPLACE FUNCTION zolex_is_ss_category(p_id BIGINT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM lookups WHERE id = p_id AND category = 'INDENT_TYPE' AND deleted_at IS NULL
       AND upper(regexp_replace(btrim(name), '\s+', ' ', 'g')) IN ('STORES & SPARES PURCHASE INDENT',
           'GENERAL ITEM PURCHASE INDENT', 'ELECTRICAL MATERIAL PURCHASE INDENT', 'MAINTENANCE SPARES PURCHASE INDENT'))
$$;

-- The series token of an indent / PO / GRN number (ZI/PM/0012, Z/PM/00012, ZG/PM/0012 -> PM).
CREATE OR REPLACE FUNCTION zolex_doc_series(p_no TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT substring(upper(btrim(p_no)) from '^Z[IG]?/([A-Z]{2})/')
$$;

-- The category a series belongs to when it belongs to exactly one (SS and others: NULL).
CREATE OR REPLACE FUNCTION zolex_indent_category_for_series(p_no TEXT) RETURNS BIGINT LANGUAGE sql STABLE AS $$
  SELECT zolex_indent_category_id(CASE zolex_doc_series(p_no)
    WHEN 'CG' THEN 'CAPITAL GOODS PURCHASE INDENT'
    WHEN 'CM' THEN 'Chemical Material Purchase Indent'
    WHEN 'OM' THEN 'OTHER MATERIAL PURCHASE INDENT'
    WHEN 'PM' THEN 'Packing Material Purchase Indent'
    WHEN 'RM' THEN 'Raw Material Purchase Indent'
    WHEN 'SM' THEN 'SEMI FINISHED MATERIAL PURCHASE INDENT'
    WHEN 'TM' THEN 'Trading Material Purchase Indent'
    WHEN 'TD' THEN 'TOOLS & DIES PURCHASE INDENT'
  END)
$$;

-- The category a GRN/PO-type spelling names ("RAW MATERIAL GOODS RECEIPT NOTE" -> Raw Material Purchase Indent).
-- The FMS classification (Consumable / Non Consumable / New Requirement / Trading) names no category: NULL.
CREATE OR REPLACE FUNCTION zolex_indent_category_for_alias(p_type_id BIGINT) RETURNS BIGINT LANGUAGE sql STABLE AS $$
  SELECT zolex_indent_category_id(CASE upper(regexp_replace(btrim(l.name), '\s+', ' ', 'g'))
    WHEN 'TRADING MATERIAL GOODS RECEIPT NOTE' THEN 'Trading Material Purchase Indent'
    WHEN 'TRADING MATERIAL' THEN 'Trading Material Purchase Indent'
    WHEN 'RAW MATERIAL GOODS RECEIPT NOTE' THEN 'Raw Material Purchase Indent'
    WHEN 'SEMI FINISHED MATERIAL GRN' THEN 'SEMI FINISHED MATERIAL PURCHASE INDENT'
    WHEN 'GENERAL ITEMS' THEN 'General Item Purchase Indent'
    WHEN 'GENERAL ITEM' THEN 'General Item Purchase Indent'
    WHEN 'STORES & SPARES GOODS RECEIPT NOTE' THEN 'STORES & SPARES PURCHASE INDENT'
    WHEN 'CHEMICAL GOODS RECEIPT NOTE' THEN 'Chemical Material Purchase Indent'
    WHEN 'PACKING MATERIALS GOODS RECEIPT NOTE' THEN 'Packing Material Purchase Indent'
    WHEN 'PACKAGING ITEM PURCHASE INDENT' THEN 'Packing Material Purchase Indent'
    WHEN 'OTHER MATERIALS GOODS RECEIPT NOTE' THEN 'OTHER MATERIAL PURCHASE INDENT'
    WHEN 'CAPITAL GOODS RECEIPT NOTE' THEN 'CAPITAL GOODS PURCHASE INDENT'
    WHEN 'TOOLS & DIES GOODS RECEIPT NOTE' THEN 'TOOLS & DIES PURCHASE INDENT'
    WHEN 'ELECTRICAL MATERIAL' THEN 'Electrical Material Purchase Indent'
  END)
    FROM lookups l WHERE l.id = p_type_id
$$;

CREATE OR REPLACE FUNCTION zolex_fill_indent_categories(p_source TEXT) RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE
  n_ind INTEGER := 0; n_po INTEGER := 0; n_grn INTEGER := 0;
BEGIN
  -- 1. Indents.
  WITH cand AS (
    SELECT h.id, h.indent_no, h.financial_year, h.indent_type_id AS old_id, zolex_doc_series(h.indent_no) AS tok
      FROM purchase_indent_headers h
     WHERE NOT zolex_is_indent_category(h.indent_type_id)
       AND NOT EXISTS (SELECT 1 FROM indent_type_fill_log f WHERE f.doc_type = 'INDENT' AND f.doc_id = h.id)
  ), item_types AS (
    SELECT c.id, array_agg(DISTINCT i.indent_type_id) FILTER (WHERE zolex_is_indent_category(i.indent_type_id)) AS types,
           bool_and(zolex_is_indent_category(i.indent_type_id)) AS all_typed
      FROM cand c JOIN purchase_indent_lines l ON l.indent_id = c.id LEFT JOIN items i ON i.id = l.item_id
     GROUP BY c.id
  ), ev AS (
    SELECT c.*, zolex_indent_category_for_series(c.indent_no) AS by_series,
           (SELECT a FROM (SELECT zolex_indent_category_for_alias(c.old_id) AS a) x
             WHERE a IS NOT NULL AND (c.tok IS DISTINCT FROM 'SS' OR zolex_is_ss_category(a))) AS by_alias,
           CASE WHEN t.all_typed AND cardinality(t.types) = 1 AND (c.tok IS DISTINCT FROM 'SS' OR zolex_is_ss_category(t.types[1]))
                THEN t.types[1] END AS by_items
      FROM cand c LEFT JOIN item_types t ON t.id = c.id
  ), dec AS (
    SELECT ev.*, COALESCE(by_series, by_alias, by_items) AS new_id,
           CASE WHEN by_series IS NOT NULL THEN 'number series ' || tok
                WHEN by_alias IS NOT NULL THEN 'type name'
                ELSE 'every item of the indent (Item Master)' END AS evidence
      FROM ev WHERE COALESCE(by_series, by_alias, by_items) IS NOT NULL
  ), upd AS (
    UPDATE purchase_indent_headers h SET indent_type_id = d.new_id, updated_at = now()
      FROM dec d WHERE h.id = d.id
    RETURNING h.id
  ), lg AS (
    INSERT INTO indent_type_fill_log (doc_type, doc_id, doc_no, financial_year, old_type_id, old_type_name, new_type_id, new_type_name, evidence, source)
    SELECT 'INDENT', d.id, d.indent_no, d.financial_year, d.old_id, o.name, d.new_id, n.name, d.evidence, p_source
      FROM dec d LEFT JOIN lookups o ON o.id = d.old_id JOIN lookups n ON n.id = d.new_id
    RETURNING doc_id, doc_no, old_type_name, new_type_name, evidence
  ), au AS (
    INSERT INTO audit_logs (actor_name, action, entity, entity_id, entity_label, before_data, after_data, source, result, message)
    SELECT p_source, 'UPDATE', 'purchase_indent', lg.doc_id::text, lg.doc_no,
           jsonb_build_object('indentType', lg.old_type_name), jsonb_build_object('indentType', lg.new_type_name),
           'SYSTEM', 'SUCCESS', 'Indent Type set from ' || lg.evidence || ': ' || COALESCE(lg.old_type_name, 'none') || ' -> ' || lg.new_type_name
      FROM lg
    RETURNING 1
  )
  SELECT count(*) INTO n_ind FROM au;

  -- 2. Purchase orders (after the indents, whose categories they may follow).
  WITH cand AS (
    SELECT p.id, p.po_no, p.financial_year, p.indent_type_id AS old_id, zolex_doc_series(p.po_no) AS tok
      FROM purchase_order_headers p
     WHERE NOT zolex_is_indent_category(p.indent_type_id)
       AND NOT EXISTS (SELECT 1 FROM indent_type_fill_log f WHERE f.doc_type = 'PO' AND f.doc_id = p.id)
  ), ind_types AS (
    SELECT c.id, array_agg(DISTINCT ih.indent_type_id) AS types, bool_and(zolex_is_indent_category(ih.indent_type_id)) AS all_typed
      FROM cand c JOIN purchase_order_lines pl ON pl.po_id = c.id
      JOIN po_indent_sources s ON s.po_line_id = pl.id
      JOIN purchase_indent_headers ih ON ih.id = s.indent_id
     GROUP BY c.id
  ), item_types AS (
    SELECT c.id, array_agg(DISTINCT i.indent_type_id) FILTER (WHERE zolex_is_indent_category(i.indent_type_id)) AS types,
           bool_and(zolex_is_indent_category(i.indent_type_id)) AS all_typed
      FROM cand c JOIN purchase_order_lines pl ON pl.po_id = c.id LEFT JOIN items i ON i.id = pl.item_id
     GROUP BY c.id
  ), ev AS (
    SELECT c.*, zolex_indent_category_for_series(c.po_no) AS by_series,
           (SELECT a FROM (SELECT zolex_indent_category_for_alias(c.old_id) AS a) x
             WHERE a IS NOT NULL AND (c.tok IS DISTINCT FROM 'SS' OR zolex_is_ss_category(a))) AS by_alias,
           CASE WHEN it.all_typed AND cardinality(it.types) = 1 AND (c.tok IS DISTINCT FROM 'SS' OR zolex_is_ss_category(it.types[1]))
                THEN it.types[1] END AS by_indents,
           CASE WHEN t.all_typed AND cardinality(t.types) = 1 AND (c.tok IS DISTINCT FROM 'SS' OR zolex_is_ss_category(t.types[1]))
                THEN t.types[1] END AS by_items
      FROM cand c LEFT JOIN ind_types it ON it.id = c.id LEFT JOIN item_types t ON t.id = c.id
  ), dec AS (
    SELECT ev.*, COALESCE(by_series, by_alias, by_indents, by_items) AS new_id,
           CASE WHEN by_series IS NOT NULL THEN 'number series ' || tok
                WHEN by_alias IS NOT NULL THEN 'type name'
                WHEN by_indents IS NOT NULL THEN 'every indent the PO draws on'
                ELSE 'every item of the PO (Item Master)' END AS evidence
      FROM ev WHERE COALESCE(by_series, by_alias, by_indents, by_items) IS NOT NULL
  ), upd AS (
    UPDATE purchase_order_headers p SET indent_type_id = d.new_id, updated_at = now()
      FROM dec d WHERE p.id = d.id
    RETURNING p.id
  ), lg AS (
    INSERT INTO indent_type_fill_log (doc_type, doc_id, doc_no, financial_year, old_type_id, old_type_name, new_type_id, new_type_name, evidence, source)
    SELECT 'PO', d.id, d.po_no, d.financial_year, d.old_id, o.name, d.new_id, n.name, d.evidence, p_source
      FROM dec d LEFT JOIN lookups o ON o.id = d.old_id JOIN lookups n ON n.id = d.new_id
    RETURNING doc_id, doc_no, old_type_name, new_type_name, evidence
  ), au AS (
    INSERT INTO audit_logs (actor_name, action, entity, entity_id, entity_label, before_data, after_data, source, result, message)
    SELECT p_source, 'UPDATE', 'purchase_order', lg.doc_id::text, lg.doc_no,
           jsonb_build_object('indentType', lg.old_type_name), jsonb_build_object('indentType', lg.new_type_name),
           'SYSTEM', 'SUCCESS', 'Indent Type set from ' || lg.evidence || ': ' || COALESCE(lg.old_type_name, 'none') || ' -> ' || lg.new_type_name
      FROM lg
    RETURNING 1
  )
  SELECT count(*) INTO n_po FROM au;

  -- 3. GRNs (after the POs).
  WITH cand AS (
    SELECT g.id, g.grn_no, g.financial_year, g.indent_type_id AS old_id, g.po_id, zolex_doc_series(g.grn_no) AS tok
      FROM grn_headers g
     WHERE NOT zolex_is_indent_category(g.indent_type_id)
       AND NOT EXISTS (SELECT 1 FROM indent_type_fill_log f WHERE f.doc_type = 'GRN' AND f.doc_id = g.id)
  ), po_types AS (
    SELECT c.id, array_agg(DISTINCT p.indent_type_id) AS types, bool_and(zolex_is_indent_category(p.indent_type_id)) AS all_typed
      FROM cand c
      JOIN LATERAL (
        SELECT c.po_id AS po_id WHERE c.po_id IS NOT NULL
        UNION SELECT pl.po_id FROM grn_lines gl JOIN purchase_order_lines pl ON pl.id = gl.po_line_id WHERE gl.grn_id = c.id
      ) x ON TRUE
      JOIN purchase_order_headers p ON p.id = x.po_id
     GROUP BY c.id
  ), item_types AS (
    SELECT c.id, array_agg(DISTINCT i.indent_type_id) FILTER (WHERE zolex_is_indent_category(i.indent_type_id)) AS types,
           bool_and(zolex_is_indent_category(i.indent_type_id)) AS all_typed
      FROM cand c JOIN grn_lines gl ON gl.grn_id = c.id LEFT JOIN items i ON i.id = gl.item_id
     GROUP BY c.id
  ), ev AS (
    SELECT c.*, zolex_indent_category_for_series(c.grn_no) AS by_series,
           (SELECT a FROM (SELECT zolex_indent_category_for_alias(c.old_id) AS a) x
             WHERE a IS NOT NULL AND (c.tok IS DISTINCT FROM 'SS' OR zolex_is_ss_category(a))) AS by_alias,
           CASE WHEN pt.all_typed AND cardinality(pt.types) = 1 AND (c.tok IS DISTINCT FROM 'SS' OR zolex_is_ss_category(pt.types[1]))
                THEN pt.types[1] END AS by_po,
           CASE WHEN t.all_typed AND cardinality(t.types) = 1 AND (c.tok IS DISTINCT FROM 'SS' OR zolex_is_ss_category(t.types[1]))
                THEN t.types[1] END AS by_items
      FROM cand c LEFT JOIN po_types pt ON pt.id = c.id LEFT JOIN item_types t ON t.id = c.id
  ), dec AS (
    SELECT ev.*, COALESCE(by_series, by_alias, by_po, by_items) AS new_id,
           CASE WHEN by_series IS NOT NULL THEN 'number series ' || tok
                WHEN by_alias IS NOT NULL THEN 'type name'
                WHEN by_po IS NOT NULL THEN 'its purchase order(s)'
                ELSE 'every item of the GRN (Item Master)' END AS evidence
      FROM ev WHERE COALESCE(by_series, by_alias, by_po, by_items) IS NOT NULL
  ), upd AS (
    UPDATE grn_headers g SET indent_type_id = d.new_id, updated_at = now()
      FROM dec d WHERE g.id = d.id
    RETURNING g.id
  ), lg AS (
    INSERT INTO indent_type_fill_log (doc_type, doc_id, doc_no, financial_year, old_type_id, old_type_name, new_type_id, new_type_name, evidence, source)
    SELECT 'GRN', d.id, d.grn_no, d.financial_year, d.old_id, o.name, d.new_id, n.name, d.evidence, p_source
      FROM dec d LEFT JOIN lookups o ON o.id = d.old_id JOIN lookups n ON n.id = d.new_id
    RETURNING doc_id, doc_no, old_type_name, new_type_name, evidence
  ), au AS (
    INSERT INTO audit_logs (actor_name, action, entity, entity_id, entity_label, before_data, after_data, source, result, message)
    SELECT p_source, 'UPDATE', 'grn', lg.doc_id::text, lg.doc_no,
           jsonb_build_object('indentType', lg.old_type_name), jsonb_build_object('indentType', lg.new_type_name),
           'SYSTEM', 'SUCCESS', 'Indent Type set from ' || lg.evidence || ': ' || COALESCE(lg.old_type_name, 'none') || ' -> ' || lg.new_type_name
      FROM lg
    RETURNING 1
  )
  SELECT count(*) INTO n_grn FROM au;

  RETURN n_ind + n_po + n_grn;
END;
$$;

-- Items named with a GRN/PO-type spelling of a category. Not echoed to the business sheet's Item Master
-- (none of them is on it): the sheet write-back skips this transaction.
SELECT set_config('zolex.business_import', 'on', true);
WITH fix AS (
  SELECT i.id, i.item_code, i.indent_type_id AS old_id, zolex_indent_category_for_alias(i.indent_type_id) AS new_id
    FROM items i
   WHERE i.deleted_at IS NULL AND i.indent_type_id IS NOT NULL AND NOT zolex_is_indent_category(i.indent_type_id)
     AND zolex_indent_category_for_alias(i.indent_type_id) IS NOT NULL
), upd AS (
  UPDATE items i SET indent_type_id = f.new_id, updated_at = now() FROM fix f WHERE i.id = f.id RETURNING i.id
), lg AS (
  INSERT INTO indent_type_fill_log (doc_type, doc_id, doc_no, financial_year, old_type_id, old_type_name, new_type_id, new_type_name, evidence, source)
  SELECT 'ITEM', f.id, f.item_code, NULL, f.old_id, o.name, f.new_id, n.name, 'type name', 'migration 146'
    FROM fix f JOIN lookups o ON o.id = f.old_id JOIN lookups n ON n.id = f.new_id
  RETURNING doc_id, doc_no, old_type_name, new_type_name
)
INSERT INTO audit_logs (actor_name, action, entity, entity_id, entity_label, before_data, after_data, source, result, message)
SELECT 'migration 146', 'UPDATE', 'item', lg.doc_id::text, lg.doc_no,
       jsonb_build_object('indentType', lg.old_type_name), jsonb_build_object('indentType', lg.new_type_name),
       'SYSTEM', 'SUCCESS', 'Indent Type: "' || lg.old_type_name || '" is a GRN/PO-type name of the category ' || lg.new_type_name
  FROM lg;
SELECT set_config('zolex.business_import', 'off', true);

-- GRN ZG/SM/0005 of FY 2026-27: the store register's PO is Z/SM/00039 of 20-Feb-2026 (FY 2025-26).
WITH g AS (
  SELECT h.id, h.grn_no, h.po_id AS old_po_id FROM grn_headers h
    JOIN purchase_order_headers p ON p.id = h.po_id
   WHERE h.grn_no = 'ZG/SM/0005' AND h.financial_year = '2026-27' AND h.grn_date = DATE '2026-04-03'
     AND p.po_no = 'Z/SM/00039' AND p.po_date = DATE '2026-09-01'
), old AS (
  SELECT gl.id AS grn_line_id, gl.po_line_id
    FROM grn_lines gl JOIN g ON gl.grn_id = g.id
    JOIN purchase_order_lines pl ON pl.id = gl.po_line_id JOIN purchase_order_headers p ON p.id = pl.po_id
   WHERE p.po_no = 'Z/SM/00039' AND p.po_date = DATE '2026-09-01'
), l AS (
  UPDATE grn_lines gl SET po_line_id = NULL, updated_at = now() FROM old WHERE gl.id = old.grn_line_id RETURNING gl.id
), sl AS (
  UPDATE stock_ledger s SET po_line_id = NULL FROM old
   WHERE s.grn_line_id = old.grn_line_id AND s.po_line_id = old.po_line_id
  RETURNING s.id, old.po_line_id AS old_po_line_id
), h AS (
  UPDATE grn_headers h SET po_id = NULL, updated_at = now() FROM g WHERE h.id = g.id RETURNING h.id, h.grn_no
)
INSERT INTO audit_logs (actor_name, action, entity, entity_id, entity_label, before_data, after_data, source, result, message)
SELECT 'migration 146', 'UPDATE', 'grn', h.id::text, h.grn_no,
       -- the old links, for the rollback (deploy/windows/rollback-146.sql)
       jsonb_build_object('po', 'Z/SM/00039 (FY 2026-27, 01-Sep-2026)', 'poId', g.old_po_id, 'linesUnlinked', (SELECT count(*) FROM l),
                          'lines', (SELECT jsonb_agg(jsonb_build_object('grnLineId', o.grn_line_id, 'poLineId', o.po_line_id)) FROM old o),
                          'ledger', (SELECT jsonb_agg(jsonb_build_object('ledgerId', x.id, 'poLineId', x.old_po_line_id)) FROM sl x)),
       jsonb_build_object('po', NULL),
       'SYSTEM', 'SUCCESS',
       'GRN of 03-Apr-2026 unlinked from Z/SM/00039 of FY 2026-27 (dated 01-Sep-2026): the store register names Z/SM/00039 of 20-Feb-2026 (FY 2025-26), a PO the ERP does not hold'
  FROM h JOIN g ON g.id = h.id;

SELECT zolex_fill_indent_categories('migration 146');

-- ── Purchase Indent / Purchase Order tabs of the business sheet (sheet-writeback planners) ──────
-- The tabs stopped receiving documents when they were turned from IMPORTRANGE copies into values
-- (about 2-Dec-2026). The ERP's own indents and POs are written to them from now on: a missing line
-- is appended; only rows the writer appended are ever written again (see planners.ts planDocLines).
CREATE OR REPLACE FUNCTION trg_sheet_writeback_docs() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rec RECORD; did BIGINT; dno TEXT;
BEGIN
  IF current_setting('zolex.business_import', true) = 'on' OR current_setting('zolex.history_restore', true) = 'on' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  IF TG_TABLE_NAME = 'purchase_indent_headers' THEN
    IF rec.created_by IS NOT NULL THEN
      PERFORM sheet_writeback_enqueue('Purchase Indent', rec.id::text, rec.indent_no, ARRAY['*'], '{}'::jsonb);
    END IF;
  ELSIF TG_TABLE_NAME = 'purchase_indent_lines' THEN
    SELECT h.id, h.indent_no INTO did, dno FROM purchase_indent_headers h WHERE h.id = rec.indent_id AND h.created_by IS NOT NULL;
    IF did IS NOT NULL THEN PERFORM sheet_writeback_enqueue('Purchase Indent', did::text, dno, ARRAY['*'], '{}'::jsonb); END IF;
  ELSIF TG_TABLE_NAME = 'purchase_order_headers' THEN
    IF rec.created_by IS NOT NULL THEN
      PERFORM sheet_writeback_enqueue('Purchase Order', rec.id::text, rec.po_no, ARRAY['*'], '{}'::jsonb);
    END IF;
  ELSIF TG_TABLE_NAME = 'purchase_order_lines' THEN
    SELECT h.id, h.po_no INTO did, dno FROM purchase_order_headers h WHERE h.id = rec.po_id AND h.created_by IS NOT NULL;
    IF did IS NOT NULL THEN PERFORM sheet_writeback_enqueue('Purchase Order', did::text, dno, ARRAY['*'], '{}'::jsonb); END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sheet_writeback ON purchase_indent_headers;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON purchase_indent_headers
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_docs();
DROP TRIGGER IF EXISTS trg_sheet_writeback ON purchase_indent_lines;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON purchase_indent_lines
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_docs();
DROP TRIGGER IF EXISTS trg_sheet_writeback ON purchase_order_headers;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON purchase_order_headers
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_docs();
DROP TRIGGER IF EXISTS trg_sheet_writeback ON purchase_order_lines;
CREATE TRIGGER trg_sheet_writeback AFTER INSERT OR UPDATE OR DELETE ON purchase_order_lines
  FOR EACH ROW EXECUTE FUNCTION trg_sheet_writeback_docs();

UPDATE google_sheet_mappings SET writeback_enabled = TRUE WHERE sheet_name IN ('Purchase Indent', 'Purchase Order');

-- The ERP's own documents of FY 2026-27 are written once now (the worker appends what the tabs lack).
INSERT INTO sheet_writeback_queue (tab, record_key, record_label, changed_fields)
SELECT 'Purchase Indent', h.id::text, h.indent_no, ARRAY['*'] FROM purchase_indent_headers h
 WHERE h.created_by IS NOT NULL AND h.financial_year = '2026-27'
ON CONFLICT DO NOTHING;
INSERT INTO sheet_writeback_queue (tab, record_key, record_label, changed_fields)
SELECT 'Purchase Order', h.id::text, h.po_no, ARRAY['*'] FROM purchase_order_headers h
 WHERE h.created_by IS NOT NULL AND h.financial_year = '2026-27'
ON CONFLICT DO NOTHING;
