-- ROLLBACK of migration 151 (pending excludes cancelled/closed, overdue rule, v_po_line_due, zolex_ist_today).
-- Run ONLY on purpose, with the backend stopped (pm2 stop zolex-purchase-backend), as ONE transaction:
--   node deploy/windows/run-sql-file.mjs <data folder> deploy/windows/rollback-151.sql
-- Views and one function only: no business rows are modified. Restores migration 067's view definitions.
BEGIN;

DROP VIEW IF EXISTS v_po_unapproved_indent_sources;
DROP VIEW IF EXISTS v_indent_header_balance;
DROP VIEW IF EXISTS v_indent_line_balance;
DROP VIEW IF EXISTS v_po_line_due;
DROP FUNCTION IF EXISTS zolex_ist_today();

CREATE OR REPLACE VIEW v_indent_line_balance AS
SELECT
    il.id                              AS indent_line_id,
    il.indent_id,
    ih.indent_no,
    ih.indent_date,
    ih.status                          AS indent_status,
    ih.indent_type_id,
    ih.suggested_supplier_id,
    ih.requested_by_user_id,
    il.line_no,
    il.item_id,
    il.item_code,
    il.item_description,
    il.uom_id,
    il.item_specification,
    COALESCE(il.department_id, ih.department_id)   AS department_id,
    COALESCE(il.cost_centre_id, ih.cost_centre_id) AS cost_centre_id,
    il.estimated_rate,
    il.required_by_date,
    il.is_closed,
    il.indent_qty,
    COALESCE(src.ordered_qty, 0)::NUMERIC(18, 4)   AS ordered_qty,
    GREATEST(il.indent_qty - COALESCE(src.ordered_qty, 0), 0)::NUMERIC(18, 4) AS pending_qty,
    (ap.approval_state = 'APPROVED'
       AND ih.status IN ('APPROVED', 'PENDING_APPROVAL')
       AND il.is_closed = FALSE
       AND (ap.approved_qty - COALESCE(src.ordered_qty, 0)) > 0)              AS is_eligible_for_po,
    CASE
      WHEN il.is_closed                                        THEN 'CLOSED'
      WHEN COALESCE(src.ordered_qty, 0) <= 0                   THEN 'OPEN'
      WHEN COALESCE(src.ordered_qty, 0) >= il.indent_qty       THEN 'FULLY_ORDERED'
      ELSE 'PARTIALLY_ORDERED'
    END                                                                       AS line_status,
    (il.indent_qty * COALESCE(il.estimated_rate, 0))::NUMERIC(18, 2)          AS estimated_value,
    ap.approval_state,
    ap.approved_qty::NUMERIC(18, 4)                                           AS approved_qty,
    GREATEST(ap.approved_qty - COALESCE(src.ordered_qty, 0), 0)::NUMERIC(18, 4) AS pending_po_qty,
    (CASE WHEN ap.approval_state = 'PENDING_HOD' AND NOT il.is_closed THEN il.indent_qty ELSE 0 END)::NUMERIC(18, 4)
                                                                              AS awaiting_approval_qty,
    CASE
      WHEN COALESCE(src.ordered_qty, 0) <= 0 THEN 'NOT_ORDERED'
      WHEN COALESCE(src.ordered_qty, 0) >= (CASE WHEN ap.approval_state = 'APPROVED' THEN ap.approved_qty ELSE il.indent_qty END)
        THEN 'FULLY_ORDERED'
      ELSE 'PARTIALLY_ORDERED'
    END                                                                       AS order_status,
    CASE
      WHEN il.approval_source = 'SHEET_VERIFIED' AND il.approval_status = 'APPROVED' THEN 'SHEET_VERIFIED'
      WHEN il.approval_status IN ('APPROVED', 'REJECTED') AND il.approval_decided_at IS NOT NULL THEN 'LINE_DECISION'
      WHEN il.approval_status IS NULL AND ih.approved_by IS NOT NULL THEN 'ERP_DECISION'
      WHEN il.approval_status IS NULL AND ih.status IN ('APPROVED', 'CLOSED')
           AND ih.created_by IS NULL AND ih.approved_by IS NULL THEN 'UNVERIFIED_IMPORT'
      WHEN il.approval_status = 'PENDING_HOD' AND ih.created_by IS NULL THEN 'UNVERIFIED_IMPORT'
      ELSE 'NONE'
    END                                                                       AS approval_evidence,
    (il.is_closed
       OR ap.approval_state IN ('REJECTED', 'CANCELLED')
       OR (ap.approval_state = 'APPROVED' AND COALESCE(src.ordered_qty, 0) >= ap.approved_qty))
                                                                              AS line_complete,
    (il.required_by_date IS NOT NULL AND il.required_by_date < CURRENT_DATE
       AND NOT il.is_closed
       AND ap.approval_state NOT IN ('REJECTED', 'CANCELLED')
       AND (CASE WHEN ap.approval_state = 'APPROVED' THEN ap.approved_qty ELSE il.indent_qty END)
           - COALESCE(src.ordered_qty, 0) > 0)                                AS overdue
FROM purchase_indent_lines il
JOIN purchase_indent_headers ih ON ih.id = il.indent_id
CROSS JOIN LATERAL (
    SELECT st.approval_state,
           CASE WHEN st.approval_state = 'APPROVED' THEN COALESCE(il.approved_qty, il.indent_qty) ELSE 0 END AS approved_qty
      FROM (SELECT CASE
                     WHEN ih.status = 'CANCELLED'                  THEN 'CANCELLED'
                     WHEN ih.status = 'REJECTED'                   THEN 'REJECTED'
                     WHEN ih.status = 'DRAFT'                      THEN 'DRAFT'
                     WHEN il.approval_status IS NOT NULL           THEN il.approval_status
                     WHEN ih.status IN ('APPROVED', 'CLOSED')      THEN 'APPROVED'
                     ELSE 'PENDING_HOD'
                   END AS approval_state) st
) ap
LEFT JOIN (
    SELECT pis.indent_line_id, SUM(pis.consumed_qty) AS ordered_qty
    FROM po_indent_sources pis
    JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
    JOIN purchase_order_headers poh ON poh.id = pol.po_id
    WHERE poh.status <> 'CANCELLED'
    GROUP BY pis.indent_line_id
) src ON src.indent_line_id = il.id;

CREATE OR REPLACE VIEW v_indent_header_balance AS
SELECT
    ih.id                                             AS indent_id,
    ih.indent_no,
    ih.status,
    ih.indent_date,
    COUNT(b.indent_line_id)::INT                      AS line_count,
    COALESCE(SUM(b.indent_qty), 0)::NUMERIC(18, 4)    AS total_indent_qty,
    COALESCE(SUM(b.ordered_qty), 0)::NUMERIC(18, 4)   AS total_ordered_qty,
    COALESCE(SUM(b.pending_qty), 0)::NUMERIC(18, 4)   AS total_pending_qty,
    COALESCE(SUM(b.estimated_value), 0)::NUMERIC(18, 2) AS total_estimated_value,
    COUNT(*) FILTER (WHERE b.is_eligible_for_po)::INT AS eligible_line_count,
    COALESCE(SUM(b.approved_qty), 0)::NUMERIC(18, 4)          AS total_approved_qty,
    COALESCE(SUM(b.pending_po_qty), 0)::NUMERIC(18, 4)        AS total_pending_po_qty,
    COALESCE(SUM(b.awaiting_approval_qty), 0)::NUMERIC(18, 4) AS total_awaiting_approval_qty,
    COUNT(*) FILTER (WHERE b.approval_state = 'PENDING_HOD' AND NOT b.is_closed)::INT AS pending_hod_line_count,
    COUNT(*) FILTER (WHERE b.approval_state = 'APPROVED')::INT    AS approved_line_count,
    COUNT(*) FILTER (WHERE b.approval_state = 'REJECTED')::INT    AS rejected_line_count,
    COUNT(*) FILTER (WHERE b.is_closed)::INT                      AS closed_line_count,
    COUNT(*) FILTER (WHERE b.indent_line_id IS NOT NULL AND NOT b.line_complete)::INT AS open_line_count,
    CASE
      WHEN ih.status IN ('DRAFT', 'CANCELLED', 'REJECTED') THEN ih.status
      WHEN COUNT(b.indent_line_id) = 0 THEN ih.status
      WHEN COUNT(*) FILTER (WHERE b.approval_state = 'PENDING_HOD' AND NOT b.is_closed) = 0 THEN
        CASE WHEN COUNT(*) FILTER (WHERE b.approval_state = 'APPROVED') = 0 THEN 'REJECTED' ELSE 'APPROVED' END
      WHEN COUNT(*) FILTER (WHERE b.approval_state = 'PENDING_HOD' AND NOT b.is_closed) = COUNT(*) FILTER (WHERE NOT b.is_closed)
        THEN 'PENDING_HOD'
      ELSE 'PARTIALLY_PENDING'
    END                                                           AS approval_state
FROM purchase_indent_headers ih
LEFT JOIN v_indent_line_balance b ON b.indent_id = ih.id
GROUP BY ih.id, ih.indent_no, ih.status, ih.indent_date;

CREATE OR REPLACE VIEW v_po_unapproved_indent_sources AS
SELECT
    pis.id                     AS source_id,
    pis.po_line_id,
    pol.po_id,
    poh.po_no,
    poh.po_date,
    poh.status                 AS po_status,
    poh.supplier_id,
    (poh.created_by IS NULL)   AS from_sheet,
    pol.line_no                AS po_line_no,
    pis.indent_line_id,
    pis.indent_id,
    v.indent_no,
    v.line_no,
    v.item_code,
    v.item_description,
    pis.consumed_qty,
    v.indent_qty,
    v.approved_qty,
    v.ordered_qty,
    v.approval_state,
    v.approval_evidence,
    CASE WHEN v.approval_state <> 'APPROVED' THEN 'INDENT_LINE_NOT_APPROVED' ELSE 'EXCEEDS_APPROVED_QTY' END AS exception_code
FROM po_indent_sources pis
JOIN purchase_order_lines pol   ON pol.id = pis.po_line_id
JOIN purchase_order_headers poh ON poh.id = pol.po_id AND poh.status <> 'CANCELLED'
JOIN v_indent_line_balance v    ON v.indent_line_id = pis.indent_line_id
JOIN purchase_indent_lines il   ON il.id = pis.indent_line_id
WHERE v.approval_state <> 'APPROVED'
   OR (il.approval_status = 'APPROVED' AND v.ordered_qty > v.approved_qty);

DELETE FROM schema_migrations WHERE version = '151_pending_overdue_uom';
COMMIT;
