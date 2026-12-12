-- ============================================================================
-- 158 — QC Rejection -> Pending PO, New Inward Material Logbook (QC), and
--       Inward Material FMS (11-step inward QC & supplier return workflow).
--
-- Reversible by deploy/windows/rollback-158.sql.
-- ============================================================================

-- 1. Columns on GRN lines & QC inspections ------------------------------------
ALTER TABLE grn_lines
  ADD COLUMN IF NOT EXISTS replacement_for_qc_id BIGINT REFERENCES qc_inspections(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS tc_availability TEXT NOT NULL DEFAULT '';

ALTER TABLE qc_inspections
  ADD COLUMN IF NOT EXISTS hold_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rework_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inspection_report_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS issue_description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS abnormality_notes TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS material_type TEXT NOT NULL DEFAULT '';

-- Configurable retention window (default 3 months = 90 days)
INSERT INTO app_settings (key, value, description)
VALUES ('qc.fms.sample_retention_days', '90', 'Default QC sample retention period in days before disposal (Step 11 Inward Material FMS).')
ON CONFLICT (key) DO NOTHING;

-- 2. Accurate PO line balance view with QC breakdown --------------------------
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
    LEFT JOIN LATERAL (
      SELECT qi.id AS qc_id, qi.status AS qc_status, qi.accepted_qty, qi.rejected_qty
        FROM qc_inspections qi
       WHERE qi.grn_line_id = gl.id
         AND qi.status <> 'CANCELLED'
       ORDER BY qi.id DESC
       LIMIT 1
    ) q ON TRUE
    WHERE gh.status = 'POSTED'
      AND gl.voided_at IS NULL
      AND gl.po_line_id IS NOT NULL
    GROUP BY gl.po_line_id
) g ON g.po_line_id = pol.id;

-- 3. PO header balance view (preserve 049 columns + append QC summary) --------
CREATE OR REPLACE VIEW v_po_header_balance AS
SELECT
    poh.id                                              AS po_id,
    poh.po_no,
    poh.po_date,
    poh.status,
    poh.supplier_id,
    poh.po_type_id,
    poh.source_mode,
    poh.currency_code,
    COUNT(b.po_line_id)::INT                            AS line_count,
    COALESCE(SUM(b.po_qty), 0)::NUMERIC(18, 4)          AS total_po_qty,
    COALESCE(SUM(b.received_qty), 0)::NUMERIC(18, 4)    AS total_received_qty,
    COALESCE(SUM(b.open_pending_qty), 0)::NUMERIC(18, 4) AS total_pending_qty,
    COALESCE(SUM(b.amount), 0)::NUMERIC(18, 2)          AS total_amount,
    COALESCE(SUM(b.received_amount), 0)::NUMERIC(18, 2) AS received_amount,
    COALESCE(SUM(b.open_pending_amount), 0)::NUMERIC(18, 2) AS pending_amount,
    COUNT(*) FILTER (WHERE b.is_receivable)::INT        AS receivable_line_count,
    CASE
      WHEN poh.status IN ('DRAFT', 'CANCELLED', 'SHORT_CLOSED') THEN poh.status
      WHEN COALESCE(SUM(b.pending_grn_qty), 0) <= 0
           AND COUNT(b.po_line_id) > 0                          THEN 'COMPLETED'
      WHEN COALESCE(SUM(b.received_qty), 0) > 0                 THEN 'PARTIALLY_RECEIVED'
      ELSE 'OPEN'
    END                                                 AS derived_status,
    (CURRENT_DATE - poh.po_date)::INT                   AS age_days,
    COALESCE(SUM(b.gst_amount), 0)::NUMERIC(18, 2)      AS total_gst_amount,
    CASE WHEN poh.discount_mode = 'PERCENTAGE'
         THEN round(COALESCE(SUM(b.amount), 0) * poh.discount_value / 100, 2)
         ELSE poh.discount_value END::NUMERIC(18, 2)    AS discount_amount,
    CASE WHEN poh.freight_mode = 'PERCENTAGE'
         THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
         ELSE poh.freight_value END::NUMERIC(18, 2)     AS freight_amount,
    CASE WHEN poh.packing_mode = 'PERCENTAGE'
         THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
         ELSE poh.packing_value END::NUMERIC(18, 2)     AS packing_amount,
    CASE WHEN poh.insurance_mode = 'PERCENTAGE'
         THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
         ELSE poh.insurance_value END::NUMERIC(18, 2)   AS insurance_amount,
    ( COALESCE(SUM(b.amount), 0)
      + COALESCE(SUM(b.gst_amount), 0)
      - (CASE WHEN poh.discount_mode = 'PERCENTAGE'
              THEN round(COALESCE(SUM(b.amount), 0) * poh.discount_value / 100, 2)
              ELSE poh.discount_value END)
      + (CASE WHEN poh.freight_mode = 'PERCENTAGE'
              THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
              ELSE poh.freight_value END)
      + (CASE WHEN poh.packing_mode = 'PERCENTAGE'
              THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
              ELSE poh.packing_value END)
      + (CASE WHEN poh.insurance_mode = 'PERCENTAGE'
              THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
              ELSE poh.insurance_value END)
      + round(round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                         THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                         ELSE poh.freight_value END, 2) * poh.freight_gst_pct / 100, 2)
      + round(round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                         THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                         ELSE poh.packing_value END, 2) * poh.packing_gst_pct / 100, 2)
      + round(round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                         THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                         ELSE poh.insurance_value END, 2) * poh.insurance_gst_pct / 100, 2)
    )::NUMERIC(18, 2)                                   AS grand_total,
    poh.indent_type_id,
    poh.additional_expected_date,
    poh.freight_gst_pct,
    poh.packing_gst_pct,
    poh.insurance_gst_pct,
    round(round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                     THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                     ELSE poh.freight_value END, 2) * poh.freight_gst_pct / 100, 2)::NUMERIC(18, 2)
                                                        AS freight_gst_amount,
    round(round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                     THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                     ELSE poh.packing_value END, 2) * poh.packing_gst_pct / 100, 2)::NUMERIC(18, 2)
                                                        AS packing_gst_amount,
    round(round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                     THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                     ELSE poh.insurance_value END, 2) * poh.insurance_gst_pct / 100, 2)::NUMERIC(18, 2)
                                                        AS insurance_gst_amount,
    ( round(round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                       THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                       ELSE poh.freight_value END, 2) * poh.freight_gst_pct / 100, 2)
      + round(round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                         THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                         ELSE poh.packing_value END, 2) * poh.packing_gst_pct / 100, 2)
      + round(round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                         THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                         ELSE poh.insurance_value END, 2) * poh.insurance_gst_pct / 100, 2)
    )::NUMERIC(18, 2)                                   AS charges_gst_amount,
    ( COALESCE(SUM(b.amount), 0)
      + round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                   THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                   ELSE poh.freight_value END, 2)
      + round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                   THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                   ELSE poh.packing_value END, 2)
      + round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                   THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                   ELSE poh.insurance_value END, 2)
    )::NUMERIC(18, 2)                                   AS taxable_amount,
    ( COALESCE(SUM(b.gst_amount), 0)
      + round(round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                         THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                         ELSE poh.freight_value END, 2) * poh.freight_gst_pct / 100, 2)
      + round(round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                         THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                         ELSE poh.packing_value END, 2) * poh.packing_gst_pct / 100, 2)
      + round(round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                         THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                         ELSE poh.insurance_value END, 2) * poh.insurance_gst_pct / 100, 2)
    )::NUMERIC(18, 2)                                   AS total_tax_amount,
    poh.tax_type,
    poh.supplier_state_code,
    poh.place_of_supply_state_code,
    CASE WHEN poh.tax_type = 'INTRA' THEN (
        COALESCE(SUM(round(b.gst_amount / 2, 2)), 0)
        + round(round(round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                                 THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                                 ELSE poh.freight_value END, 2) * poh.freight_gst_pct / 100, 2) / 2, 2)
        + round(round(round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                                 THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                                 ELSE poh.packing_value END, 2) * poh.packing_gst_pct / 100, 2) / 2, 2)
        + round(round(round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                                 THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                                 ELSE poh.insurance_value END, 2) * poh.insurance_gst_pct / 100, 2) / 2, 2)
      ) END::NUMERIC(18, 2)                             AS cgst_amount,
    CASE WHEN poh.tax_type = 'INTRA' THEN (
        COALESCE(SUM(b.gst_amount - round(b.gst_amount / 2, 2)), 0)
        + (round(round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                            THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                            ELSE poh.freight_value END, 2) * poh.freight_gst_pct / 100, 2)
           - round(round(round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                                    THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                                    ELSE poh.freight_value END, 2) * poh.freight_gst_pct / 100, 2) / 2, 2))
        + (round(round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                            THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                            ELSE poh.packing_value END, 2) * poh.packing_gst_pct / 100, 2)
           - round(round(round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                                    THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                                    ELSE poh.packing_value END, 2) * poh.packing_gst_pct / 100, 2) / 2, 2))
        + (round(round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                            THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                            ELSE poh.insurance_value END, 2) * poh.insurance_gst_pct / 100, 2)
           - round(round(round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                                    THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                                    ELSE poh.insurance_value END, 2) * poh.insurance_gst_pct / 100, 2) / 2, 2))
      ) END::NUMERIC(18, 2)                             AS sgst_amount,
    CASE WHEN poh.tax_type = 'INTER' THEN (
        COALESCE(SUM(b.gst_amount), 0)
        + round(round(CASE WHEN poh.freight_mode = 'PERCENTAGE'
                           THEN round(COALESCE(SUM(b.amount), 0) * poh.freight_value / 100, 2)
                           ELSE poh.freight_value END, 2) * poh.freight_gst_pct / 100, 2)
        + round(round(CASE WHEN poh.packing_mode = 'PERCENTAGE'
                           THEN round(COALESCE(SUM(b.amount), 0) * poh.packing_value / 100, 2)
                           ELSE poh.packing_value END, 2) * poh.packing_gst_pct / 100, 2)
        + round(round(CASE WHEN poh.insurance_mode = 'PERCENTAGE'
                           THEN round(COALESCE(SUM(b.amount), 0) * poh.insurance_value / 100, 2)
                           ELSE poh.insurance_value END, 2) * poh.insurance_gst_pct / 100, 2)
      ) END::NUMERIC(18, 2)                             AS igst_amount,
    COALESCE(SUM(b.gross_received_qty), 0)::NUMERIC(18, 4)        AS gross_received_qty,
    COALESCE(SUM(b.qc_accepted_qty), 0)::NUMERIC(18, 4)           AS qc_accepted_qty,
    COALESCE(SUM(b.qc_rejected_qty), 0)::NUMERIC(18, 4)           AS qc_rejected_qty,
    COALESCE(SUM(b.qc_hold_qty), 0)::NUMERIC(18, 4)               AS qc_hold_qty,
    COALESCE(SUM(b.qc_pending_qty), 0)::NUMERIC(18, 4)            AS qc_pending_qty,
    COALESCE(SUM(b.replacement_received_qty), 0)::NUMERIC(18, 4)  AS replacement_received_qty
FROM purchase_order_headers poh
LEFT JOIN v_po_line_balance b ON b.po_id = poh.id
GROUP BY poh.id, poh.po_no, poh.po_date, poh.status, poh.supplier_id,
         poh.po_type_id, poh.source_mode, poh.currency_code,
         poh.discount_mode, poh.discount_value, poh.freight_mode, poh.freight_value,
         poh.packing_mode, poh.packing_value, poh.insurance_mode, poh.insurance_value,
         poh.indent_type_id,
         poh.additional_expected_date, poh.freight_gst_pct, poh.packing_gst_pct, poh.insurance_gst_pct,
         poh.tax_type, poh.supplier_state_code, poh.place_of_supply_state_code;

-- Sync existing live PO statuses against corrected derived_status
UPDATE purchase_order_headers poh
   SET status = b.derived_status,
       updated_at = now()
  FROM v_po_header_balance b
 WHERE b.po_id = poh.id
   AND poh.status IN ('OPEN', 'PARTIALLY_RECEIVED', 'COMPLETED')
   AND poh.status <> b.derived_status;

-- 4. New Inward Material Logbook (QC) tables ----------------------------------
CREATE TABLE IF NOT EXISTS qc_inward_logbook (
  id                     BIGSERIAL PRIMARY KEY,
  source_tag             TEXT NOT NULL DEFAULT '',
  source_row_no          INTEGER,
  source_origin          TEXT NOT NULL DEFAULT 'ERP',
  material_type          TEXT NOT NULL DEFAULT '',
  po_id                  BIGINT REFERENCES purchase_order_headers(id) ON DELETE SET NULL,
  po_line_id             BIGINT REFERENCES purchase_order_lines(id) ON DELETE SET NULL,
  po_no                  TEXT NOT NULL DEFAULT '',
  po_date                DATE,
  inspection_date        DATE,
  supplier_id            BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  supplier_name          TEXT NOT NULL DEFAULT '',
  customer_name          TEXT NOT NULL DEFAULT '-',
  item_id                BIGINT REFERENCES items(id) ON DELETE SET NULL,
  item_code              TEXT NOT NULL DEFAULT '',
  item_name              TEXT NOT NULL DEFAULT '',
  po_qty                 NUMERIC(18, 4) NOT NULL DEFAULT 0,
  uom_code               TEXT NOT NULL DEFAULT '',
  invoice_no             TEXT NOT NULL DEFAULT '',
  expected_delivery_date DATE,
  total_qty_received_date DATE,
  delivery_delay_days    INTEGER,
  otd_score_pct          NUMERIC(8, 2),
  total_received_qty     NUMERIC(18, 4) NOT NULL DEFAULT 0,
  pending_qty            NUMERIC(18, 4) NOT NULL DEFAULT 0,
  pending_qty_pct        NUMERIC(8, 2),
  qty_score_pct          NUMERIC(8, 2),
  rejected_rework_qty    NUMERIC(18, 4) NOT NULL DEFAULT 0,
  hold_qty               NUMERIC(18, 4) NOT NULL DEFAULT 0,
  acceptable_qty         NUMERIC(18, 4) NOT NULL DEFAULT 0,
  rejected_ppm           NUMERIC(18, 2),
  rejection_pct          NUMERIC(8, 4),
  quality_score_pct      NUMERIC(8, 2),
  overall_score_pct      NUMERIC(8, 2),
  quality_status         TEXT NOT NULL DEFAULT '',
  issue_remarks          TEXT NOT NULL DEFAULT '',
  month_code             TEXT NOT NULL DEFAULT '',
  sheet_otd_score_pct    NUMERIC(8, 2),
  sheet_qty_score_pct    NUMERIC(8, 2),
  sheet_quality_score_pct NUMERIC(8, 2),
  sheet_overall_score_pct NUMERIC(8, 2),
  sheet_pending_raw      TEXT,
  score_reconciled_diff  BOOLEAN NOT NULL DEFAULT FALSE,
  raw_sheet_json         JSONB,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_logbook_origin CHECK (source_origin IN ('GOOGLE_SHEET', 'ERP'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_logbook_sheet_row
  ON qc_inward_logbook(source_row_no)
  WHERE source_origin = 'GOOGLE_SHEET' AND source_row_no IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_logbook_erp_po_line
  ON qc_inward_logbook(po_line_id)
  WHERE source_origin = 'ERP' AND po_line_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_logbook_po_item ON qc_inward_logbook(po_no, item_code);
CREATE INDEX IF NOT EXISTS idx_logbook_month ON qc_inward_logbook(month_code DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_logbook_supplier ON qc_inward_logbook(supplier_name);
CREATE INDEX IF NOT EXISTS idx_logbook_status ON qc_inward_logbook(quality_status);

CREATE TABLE IF NOT EXISTS qc_inward_logbook_trips (
  id                     BIGSERIAL PRIMARY KEY,
  logbook_id             BIGINT NOT NULL REFERENCES qc_inward_logbook(id) ON DELETE CASCADE,
  trip_no                INTEGER NOT NULL,
  grn_id                 BIGINT REFERENCES grn_headers(id) ON DELETE SET NULL,
  grn_line_id            BIGINT REFERENCES grn_lines(id) ON DELETE SET NULL,
  qc_inspection_id       BIGINT REFERENCES qc_inspections(id) ON DELETE SET NULL,
  grn_no                 TEXT NOT NULL DEFAULT '',
  invoice_no             TEXT NOT NULL DEFAULT '',
  received_date          DATE,
  received_qty           NUMERIC(18, 4) NOT NULL DEFAULT 0,
  accepted_qty           NUMERIC(18, 4) NOT NULL DEFAULT 0,
  rejected_qty           NUMERIC(18, 4) NOT NULL DEFAULT 0,
  hold_qty               NUMERIC(18, 4) NOT NULL DEFAULT 0,
  inspection_date        DATE,
  quality_status         TEXT NOT NULL DEFAULT '',
  issue_remarks          TEXT NOT NULL DEFAULT '',
  expected_delivery_date DATE,
  delivery_delay_days    INTEGER,
  otd_score_pct          NUMERIC(8, 2),
  cum_received_qty       NUMERIC(18, 4) NOT NULL DEFAULT 0,
  cum_accepted_qty       NUMERIC(18, 4) NOT NULL DEFAULT 0,
  pending_after_trip_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
  pending_after_trip_pct NUMERIC(8, 2),
  qty_score_pct          NUMERIC(8, 2),
  rejected_ppm           NUMERIC(18, 2),
  rejection_pct          NUMERIC(8, 4),
  quality_score_pct      NUMERIC(8, 2),
  overall_score_pct      NUMERIC(8, 2),
  month_code             TEXT NOT NULL DEFAULT '',
  source_origin          TEXT NOT NULL DEFAULT 'ERP',
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (logbook_id, trip_no)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_logbook_trip_grn_line
  ON qc_inward_logbook_trips(grn_line_id)
  WHERE grn_line_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_logbook_trip_qc
  ON qc_inward_logbook_trips(qc_inspection_id)
  WHERE qc_inspection_id IS NOT NULL;

-- 5. Inward Material FMS (11-step workflow) tables --------------------------
CREATE TABLE IF NOT EXISTS inward_material_fms (
  id                              BIGSERIAL PRIMARY KEY,
  source_sno                      TEXT NOT NULL DEFAULT '',
  source_row_no                   INTEGER,
  source_origin                   TEXT NOT NULL DEFAULT 'ERP',
  month_label                     TEXT NOT NULL DEFAULT '',
  week_label                      TEXT NOT NULL DEFAULT '',
  material_type                   TEXT NOT NULL DEFAULT '',
  grn_id                          BIGINT REFERENCES grn_headers(id) ON DELETE SET NULL,
  grn_line_id                     BIGINT REFERENCES grn_lines(id) ON DELETE SET NULL,
  qc_inspection_id                BIGINT REFERENCES qc_inspections(id) ON DELETE SET NULL,
  po_id                           BIGINT REFERENCES purchase_order_headers(id) ON DELETE SET NULL,
  po_line_id                      BIGINT REFERENCES purchase_order_lines(id) ON DELETE SET NULL,
  grn_no                          TEXT NOT NULL DEFAULT '',
  grn_date                        DATE,
  supplier_id                     BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  supplier_name                   TEXT NOT NULL DEFAULT '',
  bill_no                         TEXT NOT NULL DEFAULT '',
  bill_date                       DATE,
  item_id                         BIGINT REFERENCES items(id) ON DELETE SET NULL,
  item_code                       TEXT NOT NULL DEFAULT '',
  item_name                       TEXT NOT NULL DEFAULT '',
  po_no                           TEXT NOT NULL DEFAULT '',
  po_date                         DATE,
  main_group                      TEXT NOT NULL DEFAULT '',
  order_qty                       NUMERIC(18, 4) NOT NULL DEFAULT 0,
  uom_code                        TEXT NOT NULL DEFAULT '',
  base_qty                        NUMERIC(18, 4) NOT NULL DEFAULT 0,
  rate                            NUMERIC(18, 4) NOT NULL DEFAULT 0,
  received_qty                    NUMERIC(18, 4) NOT NULL DEFAULT 0,

  -- Step 01: Store Inward & GRN + TC Availability
  tc_availability                 TEXT NOT NULL DEFAULT 'PENDING',
  step1_completed_at              TIMESTAMPTZ,
  step1_by                        BIGINT REFERENCES users(id) ON DELETE SET NULL,

  -- Step 02: Submit Sample to QC (Store -> SQD)
  sample_submitted_at             TIMESTAMPTZ,
  sample_submitted_by_id          BIGINT REFERENCES users(id) ON DELETE SET NULL,
  sample_submitted_by_name        TEXT NOT NULL DEFAULT '',
  sample_received_by_qc_id        BIGINT REFERENCES users(id) ON DELETE SET NULL,
  sample_received_by_qc_name      TEXT NOT NULL DEFAULT '',
  step2_status                    TEXT NOT NULL DEFAULT 'PENDING',

  -- Step 03: Test Certificate Verification (Quality/SQD)
  tc_received_separately_at       TIMESTAMPTZ,
  tc_verification_status          TEXT NOT NULL DEFAULT 'PENDING',
  tc_abnormality_desc             TEXT NOT NULL DEFAULT '',
  step3_completed_at              TIMESTAMPTZ,
  step3_by                        BIGINT REFERENCES users(id) ON DELETE SET NULL,

  -- Step 04: QC Sample Testing & Inspection (Quality/SQD)
  qc_inspected_at                 TIMESTAMPTZ,
  inspection_report_url           TEXT NOT NULL DEFAULT '',
  qc_result                       TEXT NOT NULL DEFAULT 'PENDING',
  qc_accepted_qty                 NUMERIC(18, 4) NOT NULL DEFAULT 0,
  qc_rejected_qty                 NUMERIC(18, 4) NOT NULL DEFAULT 0,
  qc_hold_qty                     NUMERIC(18, 4) NOT NULL DEFAULT 0,
  step4_by                        BIGINT REFERENCES users(id) ON DELETE SET NULL,

  -- Step 05: Abnormality Recording (Quality/SQD)
  abnormality_status              TEXT NOT NULL DEFAULT 'PENDING',
  abnormality_desc                TEXT NOT NULL DEFAULT '',
  abnormality_recorded_at         TIMESTAMPTZ,
  abnormality_by                  BIGINT REFERENCES users(id) ON DELETE SET NULL,

  -- Step 06: Deviation Management (Quality/SQD & Quality Manager)
  deviation_status                TEXT NOT NULL DEFAULT 'PENDING',
  deviation_submitted_at          TIMESTAMPTZ,
  deviation_decided_at            TIMESTAMPTZ,
  deviation_decided_by            BIGINT REFERENCES users(id) ON DELETE SET NULL,
  deviation_reject_reason         TEXT NOT NULL DEFAULT '',
  deviation_doc_url               TEXT NOT NULL DEFAULT '',

  -- Step 07: Final Material Status in ERP (ACCEPT / HOLD / REJECT)
  erp_final_status                TEXT NOT NULL DEFAULT 'PENDING',
  erp_final_updated_at            TIMESTAMPTZ,
  erp_final_by                    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  erp_final_by_name               TEXT NOT NULL DEFAULT '',

  -- Step 08: Vehicle Arrangement for Rejected Material (Purchase)
  vehicle_status                  TEXT NOT NULL DEFAULT 'NOT_APPLICABLE',
  vehicle_no                      TEXT NOT NULL DEFAULT '',
  vehicle_expected_arrival_at     TIMESTAMPTZ,
  step8_by                        BIGINT REFERENCES users(id) ON DELETE SET NULL,
  step8_updated_at                TIMESTAMPTZ,

  -- Step 09: Return Invoice (Purchase & Accounts)
  return_invoice_no               TEXT NOT NULL DEFAULT '',
  return_invoice_at               TIMESTAMPTZ,
  invoice_shared_to_store_status  TEXT NOT NULL DEFAULT 'NOT_APPLICABLE',
  invoice_shared_at               TIMESTAMPTZ,
  step9_by                        BIGINT REFERENCES users(id) ON DELETE SET NULL,

  -- Step 10: Material Return to Supplier (Store)
  material_returned_at            TIMESTAMPTZ,
  return_dispatch_status          TEXT NOT NULL DEFAULT 'NOT_APPLICABLE',
  returned_qty                    NUMERIC(18, 4) NOT NULL DEFAULT 0,
  return_challan_no               TEXT NOT NULL DEFAULT '',
  step10_by                       BIGINT REFERENCES users(id) ON DELETE SET NULL,

  -- Step 11: Sample Retention / Disposal (Quality/SQD)
  sample_retention_date           DATE,
  retention_days                  INTEGER NOT NULL DEFAULT 90,
  actual_disposal_date            DATE,
  disposal_status                 TEXT NOT NULL DEFAULT 'PENDING',
  disposal_remarks                TEXT NOT NULL DEFAULT '',
  step11_by                       BIGINT REFERENCES users(id) ON DELETE SET NULL,

  -- Workflow Summary / SLA Routing
  current_step                    INTEGER NOT NULL DEFAULT 2,
  pending_with_role               TEXT NOT NULL DEFAULT 'STORE',
  overall_status                  TEXT NOT NULL DEFAULT 'PENDING',
  sla_due_at                      TIMESTAMPTZ,
  raw_sheet_json                  JSONB,
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_fms_origin CHECK (source_origin IN ('GOOGLE_SHEET', 'ERP'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fms_sheet_row
  ON inward_material_fms(source_row_no)
  WHERE source_origin = 'GOOGLE_SHEET' AND source_row_no IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_fms_grn_line
  ON inward_material_fms(grn_line_id)
  WHERE grn_line_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fms_status ON inward_material_fms(overall_status, pending_with_role);
CREATE INDEX IF NOT EXISTS idx_fms_grn_no ON inward_material_fms(grn_no);
CREATE INDEX IF NOT EXISTS idx_fms_po_no ON inward_material_fms(po_no);

CREATE TABLE IF NOT EXISTS inward_fms_history (
  id             BIGSERIAL PRIMARY KEY,
  fms_id         BIGINT NOT NULL REFERENCES inward_material_fms(id) ON DELETE CASCADE,
  step_no        INTEGER NOT NULL,
  action         TEXT NOT NULL,
  actor_user_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,
  actor_name     TEXT NOT NULL DEFAULT '',
  actor_role     TEXT NOT NULL DEFAULT '',
  before_json    JSONB,
  after_json     JSONB,
  remarks        TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fms_history_fms_id ON inward_fms_history(fms_id, id DESC);
