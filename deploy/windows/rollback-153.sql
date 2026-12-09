-- ============================================================================
-- Rollback for migration 153_po_balance_and_item_urs.sql
-- Restores v_po_line_balance to migration 068, drops items.urs_require,
-- and restores prior reason CHECK constraints as NOT VALID where historical
-- optional-reason rows might exist.
-- ============================================================================

BEGIN;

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
    SELECT gl.po_line_id, SUM(gl.grn_qty) AS received_qty
    FROM grn_lines gl
    JOIN grn_headers gh ON gh.id = gl.grn_id
    WHERE gh.status = 'POSTED'
    GROUP BY gl.po_line_id
) g ON g.po_line_id = pol.id;

ALTER TABLE items DROP COLUMN IF EXISTS urs_require;

ALTER TABLE purchase_indent_headers DROP CONSTRAINT IF EXISTS chk_indent_rejection_reason;
ALTER TABLE purchase_indent_headers ADD CONSTRAINT chk_indent_rejection_reason CHECK (
  status <> 'REJECTED' OR (rejection_reason IS NOT NULL AND length(trim(rejection_reason)) > 0)
) NOT VALID;

ALTER TABLE purchase_indent_lines DROP CONSTRAINT IF EXISTS chk_indent_line_rejection_reason;
ALTER TABLE purchase_indent_lines ADD CONSTRAINT chk_indent_line_rejection_reason CHECK (
  approval_status IS DISTINCT FROM 'REJECTED' OR (approval_reason IS NOT NULL AND length(btrim(approval_reason)) > 0)
) NOT VALID;

ALTER TABLE purchase_order_headers DROP CONSTRAINT IF EXISTS chk_po_close_reason;
ALTER TABLE purchase_order_headers ADD CONSTRAINT chk_po_close_reason CHECK (
  status <> 'SHORT_CLOSED' OR (close_reason IS NOT NULL AND length(trim(close_reason)) > 0)
) NOT VALID;

ALTER TABLE purchase_order_terms_revisions DROP CONSTRAINT IF EXISTS chk_po_terms_amendment_reason;
ALTER TABLE purchase_order_terms_revisions ADD CONSTRAINT chk_po_terms_amendment_reason CHECK (
  kind <> 'AMENDMENT' OR length(btrim(reason)) > 0
) NOT VALID;

ALTER TABLE grn_headers DROP CONSTRAINT IF EXISTS chk_grn_cancel_reason;
ALTER TABLE grn_headers ADD CONSTRAINT chk_grn_cancel_reason CHECK (
  status <> 'CANCELLED' OR (cancel_reason IS NOT NULL AND length(trim(cancel_reason)) > 0)
) NOT VALID;

ALTER TABLE grn_lines DROP CONSTRAINT IF EXISTS chk_grn_line_void;
ALTER TABLE grn_lines ADD CONSTRAINT chk_grn_line_void CHECK (
  voided_at IS NULL OR (grn_qty = 0 AND void_reason IS NOT NULL AND length(btrim(void_reason)) > 0)
) NOT VALID;

ALTER TABLE requisition_headers DROP CONSTRAINT IF EXISTS chk_requisition_rejection_reason;
ALTER TABLE requisition_headers ADD CONSTRAINT chk_requisition_rejection_reason CHECK (
  status NOT IN ('REJECTED', 'RETURNED') OR (hod_decision_reason IS NOT NULL AND length(trim(hod_decision_reason)) > 0)
) NOT VALID;

ALTER TABLE requisition_headers DROP CONSTRAINT IF EXISTS chk_requisition_cancel_reason;
ALTER TABLE requisition_headers ADD CONSTRAINT chk_requisition_cancel_reason CHECK (
  status <> 'CANCELLED' OR (close_reason IS NOT NULL AND length(trim(close_reason)) > 0)
) NOT VALID;

ALTER TABLE requisition_issues DROP CONSTRAINT IF EXISTS chk_requisition_issue_reversal_reason;
ALTER TABLE requisition_issues ADD CONSTRAINT chk_requisition_issue_reversal_reason CHECK (
  status <> 'REVERSED' OR length(trim(reversal_reason)) > 0
) NOT VALID;

ALTER TABLE requisition_lines DROP CONSTRAINT IF EXISTS chk_requisition_short_close;
ALTER TABLE requisition_lines ADD CONSTRAINT chk_requisition_short_close CHECK (
  short_closed_at IS NULL OR (short_close_reason IS NOT NULL AND length(btrim(short_close_reason)) > 0)
) NOT VALID;

ALTER TABLE supplier_mapping_exceptions DROP CONSTRAINT IF EXISTS chk_sme_dismiss_note;
ALTER TABLE supplier_mapping_exceptions ADD CONSTRAINT chk_sme_dismiss_note CHECK (
  status <> 'DISMISSED' OR length(btrim(resolution_note)) > 0
) NOT VALID;

ALTER TABLE user_permission_overrides DROP CONSTRAINT IF EXISTS chk_user_permission_overrides_reason;
ALTER TABLE user_permission_overrides ADD CONSTRAINT chk_user_permission_overrides_reason CHECK (
  length(btrim(reason)) > 0
) NOT VALID;

DELETE FROM schema_migrations WHERE version = '153_po_balance_and_item_urs';

COMMIT;
