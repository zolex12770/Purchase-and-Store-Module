-- ============================================================================
-- 071 — Requisition Fresh Reset & Indent Requirement Setting
--
-- 1. Requisition Fresh Start:
--    Deletes all historical requisition headers, lines, approvals, and issues.
--    Requisition starts from zero directly in ERP as single source of truth.
-- 2. Resets Requisition document numbering counters.
-- 3. Adds 'purchasing.indent_required' to app_settings with default 'REQUIRED'.
-- ============================================================================

-- 1. Requisition Fresh Reset
SET LOCAL zolex.history_restore = 'on';

DELETE FROM requisition_issue_lines;
DELETE FROM requisition_issues;
DELETE FROM requisition_approvals;
DELETE FROM requisition_lines;
DELETE FROM requisition_headers;
DELETE FROM document_history WHERE module IN ('REQUISITION', 'REQUISITION_ISSUE');
DELETE FROM document_sequences WHERE doc_type IN ('REQUISITION', 'ISSUE_SLIP');

-- 2. Indent Requirement Setting
INSERT INTO app_settings (key, value, description)
VALUES ('purchasing.indent_required', '"REQUIRED"'::jsonb,
        'Indent requirement before Purchase Order creation. REQUIRED: PO creation must be backed by an approved indent. NOT_REQUIRED: direct POs are permitted.')
ON CONFLICT (key) DO UPDATE
  SET description = EXCLUDED.description;
