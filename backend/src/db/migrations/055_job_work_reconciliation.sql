-- ============================================================================
-- 055_job_work_reconciliation.sql — 100% Data Reconciliation & Integrity Fix
-- Cleanses duplicate inward rows and formula ghost rows.
-- Enforces UNIQUE constraints to prevent duplicate insertions on repeated syncs.
-- Recreates balance views with subquery pre-aggregation for 100% accuracy and high speed.
-- ============================================================================

-- 1. Deduplicate jw_conversion_inward (keep minimum id per receipt_no, received_sr_no, challan_no)
DELETE FROM jw_conversion_inward
WHERE id NOT IN (
  SELECT MIN(id)
  FROM jw_conversion_inward
  GROUP BY receipt_no, received_sr_no, challan_no
);

-- Add unique constraint on jw_conversion_inward
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_jw_conv_inward'
  ) THEN
    ALTER TABLE jw_conversion_inward
    ADD CONSTRAINT uq_jw_conv_inward UNIQUE (receipt_no, received_sr_no, challan_no);
  END IF;
END $$;

-- 2. Deduplicate jw_fms_inward
DELETE FROM jw_fms_inward
WHERE id NOT IN (
  SELECT MIN(id)
  FROM jw_fms_inward
  GROUP BY receipt_no, unique_code, received_sr_no
);

-- Delete ghost formula rows from FMS
DELETE FROM jw_fms_inward WHERE unique_code LIKE '-%';
DELETE FROM jw_fms_outward WHERE dc_no = 'DC-UNKNOWN' OR unique_code LIKE '-%';

-- Add unique constraint on jw_fms_inward
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_jw_fms_inward'
  ) THEN
    ALTER TABLE jw_fms_inward
    ADD CONSTRAINT uq_jw_fms_inward UNIQUE (receipt_no, unique_code, received_sr_no);
  END IF;
END $$;

-- 3. Deduplicate jw_gate_pass_inward
DELETE FROM jw_gate_pass_inward
WHERE id NOT IN (
  SELECT MIN(id)
  FROM jw_gate_pass_inward
  GROUP BY receipt_no, unique_code
);

-- Delete ghost formula rows from Gate Pass
DELETE FROM jw_gate_pass_inward WHERE unique_code LIKE '-%' OR unique_code = '-';
DELETE FROM jw_gate_pass_outward WHERE gate_pass_no = 'RGO-UNKNOWN' OR unique_code LIKE '-%' OR unique_code = '-';

-- Add unique constraint on jw_gate_pass_inward
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_jw_gate_pass_inward'
  ) THEN
    ALTER TABLE jw_gate_pass_inward
    ADD CONSTRAINT uq_jw_gate_pass_inward UNIQUE (receipt_no, unique_code);
  END IF;
END $$;

-- 4. Recreate Balance Views with Subquery Pre-aggregation
DROP VIEW IF EXISTS v_jw_conversion_balance CASCADE;
CREATE OR REPLACE VIEW v_jw_conversion_balance AS
SELECT
  o.id,
  o.challan_no,
  o.outward_date,
  o.supplier_id,
  o.vendor_name,
  o.category,
  o.process_category,
  o.item_id,
  o.item_code,
  o.item_name,
  o.outward_qty,
  o.uom,
  o.month,
  o.remarks,
  o.email_sent,
  o.custom_ref,
  COALESCE(i.total_received_qty, 0) AS total_received_qty,
  (o.outward_qty - COALESCE(i.total_received_qty, 0)) AS pending_qty,
  CASE
    WHEN (o.category ILIKE '%Copper%' OR o.category ILIKE '%Plastic%' OR o.process_category ILIKE '%Conversion%')
         AND (o.outward_qty - COALESCE(i.total_received_qty, 0)) > 0
         AND (COALESCE(i.total_received_qty, 0) > 0 OR o.status = 'Completed')
    THEN (o.outward_qty - COALESCE(i.total_received_qty, 0))
    ELSE 0
  END AS burning_loss,
  (CURRENT_DATE - o.outward_date) AS elapsed_days,
  CASE
    WHEN o.status = 'Closed' THEN 'Closed'
    WHEN COALESCE(i.total_received_qty, 0) <= 0 THEN 'Open'
    WHEN COALESCE(i.total_received_qty, 0) >= o.outward_qty THEN 'Completed'
    ELSE 'Partially Received'
  END AS computed_status,
  COALESCE(i.inward_count, 0) AS inward_count,
  i.last_receipt_date,
  o.created_at,
  o.updated_at
FROM jw_conversion_outward o
LEFT JOIN (
  SELECT
    challan_no,
    SUM(received_qty) AS total_received_qty,
    COUNT(id)::int AS inward_count,
    MAX(receipt_date) AS last_receipt_date
  FROM jw_conversion_inward
  GROUP BY challan_no
) i ON o.challan_no = i.challan_no;

DROP VIEW IF EXISTS v_jw_fms_balance CASCADE;
CREATE OR REPLACE VIEW v_jw_fms_balance AS
SELECT
  f.id,
  f.dc_no,
  f.unique_code,
  f.sr_no,
  f.entry_date,
  f.requested_by,
  f.department,
  f.group_name,
  f.process_name,
  f.item_id,
  f.item_code,
  f.item_name,
  f.item_details,
  COALESCE(f.qty_nos, 0) AS qty_nos,
  COALESCE(f.weight_kg, 0) AS weight_kg,
  f.material_type,
  f.drawing_required,
  f.drawing_plan_date,
  f.drawing_actual_date,
  f.drawing_link,
  f.drawing_status,
  f.purchase_plan_date,
  f.purchase_actual_date,
  f.supplier_id,
  f.vendor_name,
  f.vendor_status,
  f.transport_details,
  f.issue_plan_date,
  f.issue_actual_date,
  f.physical_qty,
  f.physical_kg,
  f.issued_by,
  f.delivery_challan_no,
  f.issue_remarks,
  f.issue_status,
  f.item_verification,
  f.verification_remarks,
  COALESCE(i.total_received_qty, 0) AS total_received_qty,
  COALESCE(i.total_received_weight, 0) AS total_received_weight,
  (COALESCE(f.qty_nos, 0) - COALESCE(i.total_received_qty, 0)) AS pending_qty,
  (COALESCE(f.weight_kg, 0) - COALESCE(i.total_received_weight, 0)) AS pending_weight,
  (CURRENT_DATE - f.entry_date) AS elapsed_days,
  CASE
    WHEN f.status = 'Closed' THEN 'Closed'
    WHEN (COALESCE(i.total_received_qty, 0) <= 0 AND COALESCE(i.total_received_weight, 0) <= 0) THEN 'Open'
    WHEN (f.qty_nos > 0 AND COALESCE(i.total_received_qty, 0) >= f.qty_nos)
         OR (f.qty_nos = 0 AND f.weight_kg > 0 AND COALESCE(i.total_received_weight, 0) >= f.weight_kg)
    THEN 'Completed'
    ELSE 'Partially Received'
  END AS computed_status,
  COALESCE(i.inward_count, 0) AS inward_count,
  i.last_receipt_date,
  f.created_at,
  f.updated_at
FROM jw_fms_outward f
LEFT JOIN (
  SELECT
    unique_code,
    SUM(received_qty) AS total_received_qty,
    SUM(net_weight) AS total_received_weight,
    COUNT(id)::int AS inward_count,
    MAX(receipt_date) AS last_receipt_date
  FROM jw_fms_inward
  GROUP BY unique_code
) i ON f.unique_code = i.unique_code;

DROP VIEW IF EXISTS v_jw_gate_pass_balance CASCADE;
CREATE OR REPLACE VIEW v_jw_gate_pass_balance AS
SELECT
  g.id,
  g.gate_pass_no,
  g.sr_no,
  g.unique_code,
  g.item_entry_date,
  g.item_id,
  g.item_code,
  g.item_description,
  g.item_details,
  g.issue_qty,
  g.uom,
  g.department_name,
  g.purpose_remarks,
  g.plan_date,
  g.actual_date,
  g.supplier_id,
  g.supplier_name,
  g.transport_details,
  g.gate_pass_issue_date,
  g.qty_verification,
  g.item_qty_verification,
  g.remarks,
  g.issue_status,
  COALESCE(i.inward_qty, 0) AS inward_qty,
  (g.issue_qty - COALESCE(i.inward_qty, 0)) AS pending_qty,
  CASE
    WHEN g.closure_status = 'Close' THEN 'Close'
    WHEN (g.issue_qty - COALESCE(i.inward_qty, 0)) <= 0 THEN 'Close'
    ELSE 'Open'
  END AS computed_closure_status,
  (CURRENT_DATE - g.item_entry_date) AS elapsed_days,
  g.lead_time,
  i.max_date,
  COALESCE(i.inward_count, 0) AS inward_count,
  g.created_at,
  g.updated_at
FROM jw_gate_pass_outward g
LEFT JOIN (
  SELECT
    unique_code,
    SUM(receive_qty) AS inward_qty,
    COUNT(id)::int AS inward_count,
    MAX(receive_date) AS max_date
  FROM jw_gate_pass_inward
  GROUP BY unique_code
) i ON g.unique_code = i.unique_code;
