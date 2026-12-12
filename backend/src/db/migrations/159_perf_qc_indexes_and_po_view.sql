-- ============================================================================
-- 159 — Performance & Recovery Fix:
--   1. Add missing hot indexes for QC inspections, GRN lines, Logbook sorting,
--      and Inward Material FMS sorting.
--   2. Replace LEFT JOIN LATERAL in `v_po_line_balance` with pre-aggregated
--      DISTINCT ON hash-join subquery (100x+ faster under PO/Dashboard/Writeback).
--   3. Refresh planner statistics (ANALYZE).
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_qc_inspections_grn_line
  ON qc_inspections(grn_line_id, id DESC)
  WHERE status <> 'CANCELLED' AND grn_line_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_grn_lines_posted_po_line
  ON grn_lines(po_line_id)
  WHERE voided_at IS NULL AND po_line_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_logbook_sort_date
  ON qc_inward_logbook((COALESCE(total_qty_received_date, po_date)) DESC NULLS LAST, id DESC);

CREATE INDEX IF NOT EXISTS idx_fms_grn_date_sort
  ON inward_material_fms(grn_date DESC NULLS LAST, id DESC);

CREATE INDEX IF NOT EXISTS idx_fms_pending_sort
  ON inward_material_fms(overall_status, pending_with_role, grn_date DESC NULLS LAST);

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
          ELSE 0 END)::NUMERIC(18, 2)                                      AS open_pending_amount,
    COALESCE(g.gross_received_qty, 0)::NUMERIC(18, 4)                      AS gross_received_qty,
    COALESCE(g.qc_accepted_qty, 0)::NUMERIC(18, 4)                         AS qc_accepted_qty,
    COALESCE(g.qc_rejected_qty, 0)::NUMERIC(18, 4)                         AS qc_rejected_qty,
    COALESCE(g.qc_hold_qty, 0)::NUMERIC(18, 4)                             AS qc_hold_qty,
    COALESCE(g.qc_pending_qty, 0)::NUMERIC(18, 4)                          AS qc_pending_qty,
    COALESCE(g.replacement_received_qty, 0)::NUMERIC(18, 4)                AS replacement_received_qty
FROM purchase_order_lines pol
JOIN purchase_order_headers poh ON poh.id = pol.po_id
LEFT JOIN (
    SELECT gl.po_line_id,
           SUM(gl.grn_qty) AS gross_received_qty,
           SUM(
             CASE
               WHEN q.qc_id IS NOT NULL THEN
                 CASE
                   WHEN q.qc_status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(q.accepted_qty, 0)
                   WHEN q.qc_status = 'QC_FAILED' THEN 0
                   WHEN q.qc_status = 'ON_HOLD' THEN COALESCE(q.accepted_qty, 0)
                   ELSE COALESCE(gl.accepted_qty, GREATEST(gl.grn_qty - COALESCE(q.rejected_qty, 0), 0))
                 END
               ELSE COALESCE(gl.accepted_qty, GREATEST(gl.grn_qty - COALESCE(gl.rejected_qty, 0), 0))
             END
           ) AS received_qty,
           SUM(
             CASE
               WHEN q.qc_id IS NOT NULL THEN
                 CASE
                   WHEN q.qc_status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(q.accepted_qty, 0)
                   ELSE 0
                 END
               ELSE COALESCE(gl.accepted_qty, GREATEST(gl.grn_qty - COALESCE(gl.rejected_qty, 0), 0))
             END
           ) AS qc_accepted_qty,
           SUM(
             CASE
               WHEN q.qc_id IS NOT NULL THEN
                 CASE
                   WHEN q.qc_status = 'QC_FAILED' THEN GREATEST(COALESCE(q.rejected_qty, 0), gl.grn_qty)
                   ELSE COALESCE(q.rejected_qty, COALESCE(gl.rejected_qty, 0))
                 END
               ELSE COALESCE(gl.rejected_qty, 0)
             END
           ) AS qc_rejected_qty,
           SUM(
             CASE
               WHEN q.qc_id IS NOT NULL AND q.qc_status = 'ON_HOLD'
                 THEN GREATEST(gl.grn_qty - COALESCE(q.accepted_qty, 0) - COALESCE(q.rejected_qty, 0), 0)
               ELSE 0
             END
           ) AS qc_hold_qty,
           SUM(
             CASE
               WHEN q.qc_id IS NOT NULL AND q.qc_status IN ('PENDING_QC', 'QC_IN_PROGRESS')
                 THEN gl.grn_qty
               ELSE 0
             END
           ) AS qc_pending_qty,
           SUM(
             CASE
               WHEN gl.replacement_for_qc_id IS NOT NULL THEN
                 CASE
                   WHEN q.qc_id IS NOT NULL THEN
                     CASE
                       WHEN q.qc_status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(q.accepted_qty, 0)
                       WHEN q.qc_status = 'QC_FAILED' THEN 0
                       WHEN q.qc_status = 'ON_HOLD' THEN COALESCE(q.accepted_qty, 0)
                       ELSE gl.grn_qty
                     END
                   ELSE COALESCE(gl.accepted_qty, GREATEST(gl.grn_qty - COALESCE(gl.rejected_qty, 0), 0))
                 END
               ELSE 0
             END
           ) AS replacement_received_qty
    FROM grn_lines gl
    JOIN grn_headers gh ON gh.id = gl.grn_id
    LEFT JOIN (
      SELECT DISTINCT ON (qi.grn_line_id)
             qi.grn_line_id, qi.id AS qc_id, qi.status AS qc_status, qi.accepted_qty, qi.rejected_qty
        FROM qc_inspections qi
       WHERE qi.status <> 'CANCELLED' AND qi.grn_line_id IS NOT NULL
       ORDER BY qi.grn_line_id, qi.id DESC
    ) q ON q.grn_line_id = gl.id
    WHERE gh.status = 'POSTED'
      AND gl.voided_at IS NULL
      AND gl.po_line_id IS NOT NULL
    GROUP BY gl.po_line_id
) g ON g.po_line_id = pol.id;

ANALYZE qc_inspections;
ANALYZE grn_lines;
ANALYZE purchase_order_lines;
ANALYZE purchase_order_headers;
ANALYZE qc_inward_logbook;
ANALYZE qc_inward_logbook_trips;
ANALYZE inward_material_fms;
