-- ============================================================================
-- 153 — Accurate PO balance (voided/rejected GRNs excluded), Item URS Require,
--       and optional reason constraints.
--
-- Reversible by deploy/windows/rollback-153.sql.
--
-- 1. items.urs_require BOOLEAN NOT NULL DEFAULT FALSE (Item Master Column V:
--    "URS Require"). Replaces the department-based URS gate across all depts.
-- 2. v_po_line_balance:
--    - Excludes voided GRN lines (gl.voided_at IS NULL) so removed/voided
--      receipts never count against ordered quantity.
--    - Counts actual accepted quantity from POSTED GRNs:
--      COALESCE(gl.accepted_qty, GREATEST(gl.grn_qty - COALESCE(gl.rejected_qty, 0), 0))
--      so rejected / QC_FAILED quantities stay pending until replaced.
--    Preserves exact columns, order and types of migration 068.
-- 3. Relaxes mandatory reason CHECK constraints so forms/actions can save
--    without a reason while still persisting & auditing reasons when entered.
-- ============================================================================

-- 1. Item Master URS Require flag (Column V) ---------------------------------
ALTER TABLE items ADD COLUMN IF NOT EXISTS urs_require BOOLEAN NOT NULL DEFAULT FALSE;

-- 2. Accurate PO line balance view -------------------------------------------
CREATE OR REPLACE VIEW v_po_line_balance AS
SELECT
    pol.id                              AS po_line_id,
    pol.po_id,
    poh.po_no,
    poh.po_date,
    poh.status                          AS po_status,
    poh.po_type_id,
    poh.supplier_id,
    poh.currency_code,
    poh.source_mode,
    pol.line_no,
    pol.item_id,
    pol.item_code,
    pol.item_description,
    pol.uom_id,
    pol.item_specification,
    pol.rate,
    pol.discount_pct,
    pol.final_rate,
    pol.amount,
    pol.po_qty,
    pol.is_closed,
    pol.delivery_date,
    COALESCE(g.received_qty, 0)::NUMERIC(18, 4)                            AS received_qty,
    (CASE WHEN pol.is_closed THEN 0
          ELSE GREATEST(pol.po_qty - COALESCE(g.received_qty, 0), 0) END)::NUMERIC(18, 4)
                                                                           AS pending_grn_qty,
    round(COALESCE(g.received_qty, 0) * pol.final_rate, 2)::NUMERIC(18, 2) AS received_amount,
    (CASE WHEN pol.is_closed THEN 0
          ELSE round(GREATEST(pol.po_qty - COALESCE(g.received_qty, 0), 0) * pol.final_rate, 2) END)::NUMERIC(18, 2)
                                                                           AS pending_amount,
    (poh.status NOT IN ('CANCELLED', 'SHORT_CLOSED')
       AND pol.is_closed = FALSE
       AND (pol.po_qty - COALESCE(g.received_qty, 0)) > 0)                 AS is_receivable,
    CASE
      WHEN pol.is_closed                                          THEN 'CLOSED'
      WHEN COALESCE(g.received_qty, 0) <= 0                       THEN 'AWAITING_RECEIPT'
      WHEN COALESCE(g.received_qty, 0) >= pol.po_qty              THEN 'COMPLETED'
      ELSE 'PARTIALLY_RECEIVED'
    END                                                                    AS line_status,
    (poh.po_date + INTERVAL '0 day')                                       AS ordered_on,
    (CURRENT_DATE - poh.po_date)::INT                                      AS age_days,
    pol.gst_pct,
    pol.gst_amount,
    poh.indent_type_id,
    -- Still to be received: an issued, open order (OPEN or PARTIALLY_RECEIVED), a
    -- line not closed, quantity outstanding.
    (CASE WHEN poh.status IN ('OPEN', 'PARTIALLY_RECEIVED')
               AND pol.is_closed = FALSE
               AND (pol.po_qty - COALESCE(g.received_qty, 0)) > 0
          THEN pol.po_qty - COALESCE(g.received_qty, 0)
          ELSE 0 END)::NUMERIC(18, 4)                                      AS open_pending_qty,
    (CASE WHEN poh.status IN ('OPEN', 'PARTIALLY_RECEIVED')
               AND pol.is_closed = FALSE
               AND (pol.po_qty - COALESCE(g.received_qty, 0)) > 0
          THEN round((pol.po_qty - COALESCE(g.received_qty, 0)) * pol.final_rate, 2)
          ELSE 0 END)::NUMERIC(18, 2)                                      AS open_pending_amount
FROM purchase_order_lines pol
JOIN purchase_order_headers poh ON poh.id = pol.po_id
LEFT JOIN (
    SELECT gl.po_line_id,
           SUM(COALESCE(gl.accepted_qty, GREATEST(gl.grn_qty - COALESCE(gl.rejected_qty, 0), 0))) AS received_qty
    FROM grn_lines gl
    JOIN grn_headers gh ON gh.id = gl.grn_id
    WHERE gh.status = 'POSTED'
      AND gl.voided_at IS NULL
    GROUP BY gl.po_line_id
) g ON g.po_line_id = pol.id;

-- 3. Make reason fields optional while preserving structural invariants ------
ALTER TABLE purchase_indent_headers   DROP CONSTRAINT IF EXISTS chk_indent_rejection_reason;
ALTER TABLE purchase_indent_lines     DROP CONSTRAINT IF EXISTS chk_indent_line_rejection_reason;
ALTER TABLE purchase_order_headers    DROP CONSTRAINT IF EXISTS chk_po_close_reason;
ALTER TABLE purchase_order_terms_revisions DROP CONSTRAINT IF EXISTS chk_po_terms_amendment_reason;
ALTER TABLE grn_headers               DROP CONSTRAINT IF EXISTS chk_grn_cancel_reason;
ALTER TABLE grn_lines                 DROP CONSTRAINT IF EXISTS chk_grn_line_void;
ALTER TABLE grn_lines                 ADD CONSTRAINT chk_grn_line_void CHECK (voided_at IS NULL OR grn_qty = 0);
ALTER TABLE requisition_headers       DROP CONSTRAINT IF EXISTS chk_requisition_rejection_reason;
ALTER TABLE requisition_headers       DROP CONSTRAINT IF EXISTS chk_requisition_cancel_reason;
ALTER TABLE requisition_issues        DROP CONSTRAINT IF EXISTS chk_requisition_issue_reversal_reason;
ALTER TABLE requisition_lines         DROP CONSTRAINT IF EXISTS chk_requisition_short_close;
ALTER TABLE supplier_mapping_exceptions DROP CONSTRAINT IF EXISTS chk_sme_dismiss_note;
ALTER TABLE user_permission_overrides DROP CONSTRAINT IF EXISTS chk_user_permission_overrides_reason;
