-- ============================================================================
-- 077 — Indent Type from Item Master column L; a PO's type is its indents' type
--       (owner directive, 2026-12-01 evening)
--
-- Supersedes the effect of 076 (which ran and stays as it is). Nothing is deleted and nothing is
-- guessed; every change is in audit_logs (actor 'migration 077').
--
--   1. purchase_order_headers.indent_type_id (never written by the ERP until now): set where the
--      PO is traceable to exactly ONE Indent Type — every indent its lines draw from carries a
--      type, and it is the same one — or, for a PO with no source indent, where its po_type_id
--      points at an INDENT_TYPE row (an earlier fallback stored one there). po_type_id stays as
--      it is (legacy, read-only).
--   2. grn_headers.indent_type_id: set where every PO of the lines it receives carries an Indent
--      Type, and it is the same one.
--      POs and GRNs that cannot be traced to one type stay NULL and are listed in one audit row
--      (mixed types with their names; untraceable ones; Direct GRNs only counted).
--   3. Supporting Master INDENT_TYPE is aligned with column L as the ERP last read it: entries an
--      active item carries from the sheet (indent_type_source = 'SHEET') are switched ON, every
--      other entry OFF (admin-made ones too), one audit row per change. Skipped when no item
--      carries a sheet type (nothing to align with). The first Item Master sync after this
--      migration applies the current column L, with its guard (google-sync engine).
--   4. PO_TYPE: no data change (retired from Supporting Masters; legacy ids stay readable).
-- Idempotent: a second run finds nothing to change and writes no further audit row.
-- ============================================================================

-- 1. POs: the one Indent Type of their source indents.
WITH src AS (
  SELECT p.id,
         count(pis.indent_id) AS n_sources,
         count(pis.indent_id) FILTER (WHERE ih.indent_type_id IS NULL) AS n_untyped,
         count(DISTINCT ih.indent_type_id) AS n_types,
         min(ih.indent_type_id) AS src_type,
         (SELECT pt.id FROM lookups pt WHERE pt.id = p.po_type_id AND pt.category = 'INDENT_TYPE') AS pt_type
    FROM purchase_order_headers p
    LEFT JOIN purchase_order_lines pol ON pol.po_id = p.id
    LEFT JOIN po_indent_sources pis ON pis.po_line_id = pol.id
    LEFT JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
   WHERE p.indent_type_id IS NULL
   GROUP BY p.id, p.po_type_id
), pick AS (
  SELECT id, CASE WHEN n_types = 1 AND n_untyped = 0 THEN src_type WHEN n_sources = 0 THEN pt_type END AS type_id
    FROM src
), upd AS (
  UPDATE purchase_order_headers p
     SET indent_type_id = pick.type_id, updated_at = now()
    FROM pick
   WHERE p.id = pick.id AND pick.type_id IS NOT NULL
  RETURNING p.id
)
INSERT INTO audit_logs (actor_name, action, entity, entity_label, before_data, after_data, source, result, message)
SELECT 'migration 077', 'UPDATE', 'purchase_order', 'Indent Type of purchase orders',
       jsonb_build_object('indentTypeId', NULL),
       jsonb_build_object('count', count(*), 'ids', jsonb_agg(id ORDER BY id)),
       'SYSTEM', 'SUCCESS',
       count(*) || ' purchase order(s) now carry the Indent Type of the indents they were raised from ' ||
       '(one type each). To undo: set indent_type_id = NULL for the ids listed.'
  FROM upd
HAVING count(*) > 0;

-- 2. GRNs: the one Indent Type of the POs they receive against.
WITH g AS (
  SELECT gh.id, count(DISTINCT p.indent_type_id) AS n_types,
         count(gl.id) FILTER (WHERE p.indent_type_id IS NULL) AS n_untyped,
         min(p.indent_type_id) AS type_id
    FROM grn_headers gh
    JOIN grn_lines gl ON gl.grn_id = gh.id
    JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
    JOIN purchase_order_headers p ON p.id = pol.po_id
   WHERE gh.indent_type_id IS NULL
   GROUP BY gh.id
), upd AS (
  UPDATE grn_headers gh
     SET indent_type_id = g.type_id, updated_at = now()
    FROM g
   WHERE gh.id = g.id AND g.n_types = 1 AND g.n_untyped = 0
  RETURNING gh.id
)
INSERT INTO audit_logs (actor_name, action, entity, entity_label, before_data, after_data, source, result, message)
SELECT 'migration 077', 'UPDATE', 'grn', 'Indent Type of GRNs',
       jsonb_build_object('indentTypeId', NULL),
       jsonb_build_object('count', count(*), 'ids', jsonb_agg(id ORDER BY id)),
       'SYSTEM', 'SUCCESS',
       count(*) || ' GRN(s) now carry the Indent Type of the purchase order(s) they receive against. ' ||
       'To undo: set indent_type_id = NULL for the ids listed.'
  FROM upd
HAVING count(*) > 0;

-- The POs and GRNs left without a type, once: never guessed, listed for the owner.
WITH po AS (
  SELECT p.po_no, count(DISTINCT ih.indent_type_id) AS n_types,
         string_agg(DISTINCT l.name, ', ' ORDER BY l.name) AS types
    FROM purchase_order_headers p
    LEFT JOIN purchase_order_lines pol ON pol.po_id = p.id
    LEFT JOIN po_indent_sources pis ON pis.po_line_id = pol.id
    LEFT JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
    LEFT JOIN lookups l ON l.id = ih.indent_type_id
   WHERE p.indent_type_id IS NULL
   GROUP BY p.id, p.po_no
), grn AS (
  SELECT gh.grn_no, count(gl.po_line_id) AS po_lines, count(DISTINCT p.indent_type_id) AS n_types,
         string_agg(DISTINCT l.name, ', ' ORDER BY l.name) AS types
    FROM grn_headers gh
    LEFT JOIN grn_lines gl ON gl.grn_id = gh.id
    LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
    LEFT JOIN purchase_order_headers p ON p.id = pol.po_id
    LEFT JOIN lookups l ON l.id = p.indent_type_id
   WHERE gh.indent_type_id IS NULL
   GROUP BY gh.id, gh.grn_no
), listing AS (
  SELECT jsonb_build_object(
           -- indents (POs) of two or more Indent Types
           'posMixed', (SELECT COALESCE(jsonb_agg(jsonb_build_object('poNo', po_no, 'types', types) ORDER BY po_no), '[]'::jsonb) FROM po WHERE n_types > 1),
           -- no source indent, or a source indent without a type
           'posUntraceable', (SELECT COALESCE(jsonb_agg(po_no ORDER BY po_no), '[]'::jsonb) FROM po WHERE n_types <= 1),
           'grnsMixed', (SELECT COALESCE(jsonb_agg(jsonb_build_object('grnNo', grn_no, 'types', types) ORDER BY grn_no), '[]'::jsonb) FROM grn WHERE n_types > 1),
           'grnsUntraceable', (SELECT COALESCE(jsonb_agg(grn_no ORDER BY grn_no), '[]'::jsonb) FROM grn WHERE n_types <= 1 AND po_lines > 0),
           'directGrns', (SELECT count(*) FROM grn WHERE po_lines = 0)
         ) AS data,
         (SELECT count(*) FROM po) AS pos, (SELECT count(*) FROM grn WHERE po_lines > 0) AS grns
)
INSERT INTO audit_logs (actor_name, action, entity, entity_label, after_data, source, result, message)
SELECT 'migration 077', 'UPDATE', 'purchase_order', 'Indent Type not traceable', listing.data, 'SYSTEM', 'PARTIAL',
       listing.pos || ' purchase order(s) and ' || listing.grns || ' PO-based GRN(s) could not be traced to exactly one ' ||
       'Indent Type (indents of several types, no source indent, or a source without a type): they keep no Indent ' ||
       'Type and show their legacy PO type, if any.'
  FROM listing
 WHERE (listing.pos > 0 OR listing.grns > 0)
   AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.actor_name = 'migration 077' AND a.entity_label = 'Indent Type not traceable');

-- 3. Supporting Master INDENT_TYPE = the types column L gives active items (as the ERP last read it).
WITH carried AS (
  SELECT DISTINCT i.indent_type_id AS id
    FROM items i JOIN lookups l ON l.id = i.indent_type_id
   WHERE i.deleted_at IS NULL AND i.is_active = TRUE AND i.indent_type_source = 'SHEET'
     AND l.category = 'INDENT_TYPE' AND l.deleted_at IS NULL AND btrim(l.name) <> ''
     AND NOT (l.name ~* '^#(N/A|REF!|VALUE!|NAME\?|DIV/0!|NUM!|NULL!|ERROR!|SPILL!|CALC!)' OR l.name ~* '^loading(\.\.\.|…)')
), flip AS (
  UPDATE lookups l
     SET is_active = (l.id IN (SELECT id FROM carried)), updated_at = now()
   WHERE l.category = 'INDENT_TYPE' AND l.deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM carried)
     AND l.is_active IS DISTINCT FROM (l.id IN (SELECT id FROM carried))
  RETURNING l.id, l.name, l.is_active
)
INSERT INTO audit_logs (actor_name, action, entity, entity_id, entity_label, before_data, after_data, source, result, message)
SELECT 'migration 077', 'UPDATE', 'lookup', flip.id::text, 'Indent Type: ' || flip.name,
       jsonb_build_object('is_active', NOT flip.is_active), jsonb_build_object('is_active', flip.is_active),
       'SYSTEM', 'SUCCESS',
       CASE WHEN flip.is_active
            THEN 'Migration 077: switched on — Item Master column L (as the ERP last read it) gives active items this Indent Type.'
            ELSE 'Migration 077: switched off — Item Master column L (as the ERP last read it) gives no active item this Indent Type (kept for the documents that carry it).'
       END
  FROM flip;
