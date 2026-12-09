-- ============================================================================
-- 151 — Pending never counts cancelled or closed work; one OVERDUE rule
--       (owner directive 8-Dec-2026, p17/dash)
--
-- Views and one function only: no business row is read for writing, none is changed.
--
--   1. zolex_ist_today(): today's business date in India. The database session runs in
--      Etc/GMT-5, so CURRENT_DATE is still the previous day from 00:00 to 00:30 IST.
--   2. v_indent_line_balance is restated with the same columns, and
--        overdue           now means: the line's work is still pending (open_pending_qty > 0)
--                          and its target date (due_date) is before today in India. A draft,
--                          a cancelled, rejected or closed indent, and a closed or rejected
--                          line, are never overdue (067 flagged a DRAFT line overdue and read
--                          the line's own date only, against CURRENT_DATE).
--      and these appended:
--        open_pending_qty  the quantity still to be put on a purchase order on a LIVE line:
--                          the indent submitted (PENDING_APPROVAL) or APPROVED, the line not
--                          closed (no close flag, no close reason: the importer's FMS_CLOSE)
--                          and neither rejected nor cancelled; an approved line counts its
--                          approved quantity less what valid purchase orders hold, a line
--                          waiting for its HOD its indent quantity less that. 0 otherwise.
--        due_date          the line's required-by date, else the indent's expected date.
--      pending_qty and pending_po_qty keep their meaning: the Google Purchase Indent export,
--      the FMS close and the sheet reconciliation read them.
--   3. v_indent_header_balance.total_pending_qty adds up open_pending_qty, so a cancelled,
--      rejected, draft or closed indent, and a closed or rejected line, add nothing to an
--      indent's Pending Qty (it added up indent qty less ordered on every line);
--      total_pending_po_qty adds up the approved lines' open_pending_qty (it counted a closed
--      line's approved remainder too), total_awaiting_approval_qty the lines waiting for the
--      HOD on a submitted or approved indent only; appended: overdue_line_count.
--   4. v_po_line_due (new): a purchase-order line's GRN due date and where it comes from,
--      the rule of domain/grn-due.ts and the GRN Due report: the line's expected date, else
--      the PO's expected date, else PO date + the item's lead time. A PO line is OVERDUE when
--      it is still to be received (v_po_line_balance.open_pending_qty > 0) and its due date
--      is before zolex_ist_today() (domain/pending.ts poLineOverdueSql).
-- Idempotent: CREATE OR REPLACE throughout. Rollback: deploy/windows/rollback-151.sql.
-- ============================================================================

-- 1. Today in India ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION zolex_ist_today() RETURNS DATE
  LANGUAGE sql STABLE
  AS $$ SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date $$;

-- 2. Indent line balance (067's columns in 067's order, then the new ones) -----------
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
    -- 151: still pending and its target date passed (India).
    (op.due_date IS NOT NULL AND op.due_date < zolex_ist_today() AND op.open_pending_qty > 0)
                                                                              AS overdue,
    -- 151 ------------------------------------------------------------------------
    op.open_pending_qty,
    op.due_date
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
) src ON src.indent_line_id = il.id
CROSS JOIN LATERAL (
    SELECT (CASE
              WHEN ih.status IN ('APPROVED', 'PENDING_APPROVAL')
                   AND il.is_closed = FALSE
                   AND NULLIF(btrim(il.closed_reason), '') IS NULL
                   AND ap.approval_state IN ('APPROVED', 'PENDING_HOD')
              THEN GREATEST((CASE WHEN ap.approval_state = 'APPROVED' THEN ap.approved_qty ELSE il.indent_qty END)
                            - COALESCE(src.ordered_qty, 0), 0)
              ELSE 0
            END)::NUMERIC(18, 4)                                  AS open_pending_qty,
           COALESCE(il.required_by_date, ih.required_by_date)     AS due_date
) op;

-- 3. Indent header rollup (067's columns in 067's order, then the new one) ------------
CREATE OR REPLACE VIEW v_indent_header_balance AS
SELECT
    ih.id                                             AS indent_id,
    ih.indent_no,
    ih.status,
    ih.indent_date,
    COUNT(b.indent_line_id)::INT                      AS line_count,
    COALESCE(SUM(b.indent_qty), 0)::NUMERIC(18, 4)    AS total_indent_qty,
    COALESCE(SUM(b.ordered_qty), 0)::NUMERIC(18, 4)   AS total_ordered_qty,
    -- 151: live lines only (open_pending_qty); a cancelled or closed indent pends nothing.
    COALESCE(SUM(b.open_pending_qty), 0)::NUMERIC(18, 4) AS total_pending_qty,
    COALESCE(SUM(b.estimated_value), 0)::NUMERIC(18, 2) AS total_estimated_value,
    COUNT(*) FILTER (WHERE b.is_eligible_for_po)::INT AS eligible_line_count,
    COALESCE(SUM(b.approved_qty), 0)::NUMERIC(18, 4)          AS total_approved_qty,
    -- 151: an approved line's quantity still to order on a live line (a closed line pends nothing).
    COALESCE(SUM(b.open_pending_qty) FILTER (WHERE b.approval_state = 'APPROVED'), 0)::NUMERIC(18, 4)
                                                              AS total_pending_po_qty,
    -- 151: lines waiting for the HOD on a live indent only.
    COALESCE(SUM(b.awaiting_approval_qty) FILTER (WHERE b.indent_status IN ('APPROVED', 'PENDING_APPROVAL')), 0)::NUMERIC(18, 4)
                                                              AS total_awaiting_approval_qty,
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
    END                                                           AS approval_state,
    -- 151 ------------------------------------------------------------------------
    COUNT(*) FILTER (WHERE b.overdue)::INT                        AS overdue_line_count
FROM purchase_indent_headers ih
LEFT JOIN v_indent_line_balance b ON b.indent_id = ih.id
GROUP BY ih.id, ih.indent_no, ih.status, ih.indent_date;

-- 4. Purchase-order line GRN due date (domain/grn-due.ts) ---------------------------
CREATE OR REPLACE VIEW v_po_line_due AS
SELECT
    pol.id                                                                    AS po_line_id,
    pol.po_id,
    COALESCE(pol.delivery_date, poh.delivery_date, poh.po_date + i.lead_time_days) AS due_date,
    CASE WHEN pol.delivery_date IS NOT NULL THEN 'PO_LINE_EXPECTED_DATE'
         WHEN poh.delivery_date IS NOT NULL THEN 'PO_EXPECTED_DATE'
         WHEN i.lead_time_days IS NOT NULL  THEN 'ITEM_LEAD_TIME'
         ELSE 'NONE' END                                                      AS due_date_source
FROM purchase_order_lines pol
JOIN purchase_order_headers poh ON poh.id = pol.po_id
LEFT JOIN items i ON i.id = pol.item_id;
