-- ROLLBACK of migration 146 (indent category fill + ZG/SM/0005 unlink + Purchase Indent/Order write-back).
-- Run ONLY on purpose, with the backend stopped (pm2 stop zolex-purchase-backend), on a database at schema 146, as ONE
-- transaction:  node deploy\windows\run-sql-file.mjs C:\Users\Saurabh.kumar\ZolexERP\data deploy\windows\rollback-146.sql
-- then roll the backend back to its previous build (deploy\windows\rollback-backend.ps1) before starting it again. Restores exactly the values migration 146 / the post-sync fill changed, and only where
-- the value is still the one they set (a later human change is kept). Rows already appended to the Google Sheet stay
-- there (remove them by hand if needed: they are the ERP's own documents of 1-5 Dec 2026).
BEGIN;
SELECT set_config('zolex.business_import', 'on', true);

-- 1. Write-back of the two tabs off, triggers and pending entries removed.
UPDATE google_sheet_mappings SET writeback_enabled = FALSE WHERE sheet_name IN ('Purchase Indent', 'Purchase Order');
DROP TRIGGER IF EXISTS trg_sheet_writeback ON purchase_indent_headers;
DROP TRIGGER IF EXISTS trg_sheet_writeback ON purchase_indent_lines;
DROP TRIGGER IF EXISTS trg_sheet_writeback ON purchase_order_headers;
DROP TRIGGER IF EXISTS trg_sheet_writeback ON purchase_order_lines;
DROP FUNCTION IF EXISTS trg_sheet_writeback_docs();
DELETE FROM sheet_writeback_queue WHERE tab IN ('Purchase Indent', 'Purchase Order') AND status <> 'SYNCED';

-- 2. Indent Types back to what they were before the first fill, where a document still holds the value of its
--    LAST fill (one row per document; a later change by a person is kept).
CREATE TEMP TABLE rb146_fill ON COMMIT DROP AS
  SELECT doc_type, doc_id,
         (array_agg(new_type_id ORDER BY id DESC))[1] AS last_new,
         (array_agg(old_type_id ORDER BY id ASC))[1] AS first_old
    FROM indent_type_fill_log GROUP BY doc_type, doc_id;
UPDATE purchase_indent_headers d SET indent_type_id = f.first_old, updated_at = now()
  FROM rb146_fill f WHERE f.doc_type = 'INDENT' AND f.doc_id = d.id AND d.indent_type_id = f.last_new;
UPDATE purchase_order_headers d SET indent_type_id = f.first_old, updated_at = now()
  FROM rb146_fill f WHERE f.doc_type = 'PO' AND f.doc_id = d.id AND d.indent_type_id = f.last_new;
UPDATE grn_headers d SET indent_type_id = f.first_old, updated_at = now()
  FROM rb146_fill f WHERE f.doc_type = 'GRN' AND f.doc_id = d.id AND d.indent_type_id = f.last_new;
UPDATE items d SET indent_type_id = f.first_old, updated_at = now()
  FROM rb146_fill f WHERE f.doc_type = 'ITEM' AND f.doc_id = d.id AND d.indent_type_id = f.last_new;

-- 3. ZG/SM/0005 re-linked to the PO lines (and its stock-ledger row) recorded in its migration-146 audit entry.
UPDATE grn_lines gl SET po_line_id = (x->>'poLineId')::bigint, updated_at = now()
  FROM audit_logs a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.before_data->'lines') = 'array' THEN a.before_data->'lines' ELSE '[]'::jsonb END) x
 WHERE a.actor_name = 'migration 146' AND a.entity = 'grn' AND a.before_data ? 'lines'
   AND gl.id = (x->>'grnLineId')::bigint AND gl.po_line_id IS NULL;
UPDATE stock_ledger s SET po_line_id = (x->>'poLineId')::bigint
  FROM audit_logs a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.before_data->'ledger') = 'array' THEN a.before_data->'ledger' ELSE '[]'::jsonb END) x
 WHERE a.actor_name = 'migration 146' AND a.entity = 'grn' AND a.before_data ? 'lines'
   AND s.id = (x->>'ledgerId')::bigint AND s.po_line_id IS NULL;
UPDATE grn_headers h SET po_id = (a.before_data->>'poId')::bigint, updated_at = now()
  FROM audit_logs a
 WHERE a.actor_name = 'migration 146' AND a.entity = 'grn' AND a.before_data ? 'lines'
   AND h.id = a.entity_id::bigint AND h.po_id IS NULL;

-- 4. Functions (the sync engine of 146 calls zolex_fill_indent_categories: roll the backend back to dist-prev too).
DROP FUNCTION IF EXISTS zolex_fill_indent_categories(text);
DELETE FROM schema_migrations WHERE version = '146_indent_category_fill';
SELECT set_config('zolex.business_import', 'off', true);
COMMIT;
