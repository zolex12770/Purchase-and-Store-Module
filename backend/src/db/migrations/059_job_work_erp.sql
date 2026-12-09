-- 059_job_work_erp.sql (package p2-jw, 2026-11-28)
--
-- Job Work becomes usable from the ERP without disturbing the Google Sheets ingest:
--
--   1. `source` on the six jw_* tables: 'SHEET' (default; every row the ingest writes) or
--      'ERP' (created through the ERP forms). ERP numbers come from document_sequences with
--      their own prefixes (app_settings jobwork.numbering.*), so they never collide with the
--      sheet series (JW-0001.., DC-001.., RGO-0001.., RGI-001..). The ingest (sync-engine.ts,
--      owned by another package) must never update a row whose source is 'ERP'.
--   2. Quantity CHECKs for ERP rows (quantities > 0 / >= 0). Sheet rows are left as the sheet
--      has them: a negative correction typed into a sheet must not abort the ingest; rejecting
--      such rows belongs to the ingest's own validation.
--   3. Balance views rebuilt with the corrected rules (audit JW-D03/D05/D06/D07):
--        - the sheet's own Completed / Closed status is honoured;
--        - process loss only for completed/closed challans; material still at the job worker
--          is reported separately as pending ("in process");
--        - a closed row has no outstanding balance (so it is never overdue);
--        - FMS jobs returned by weight complete on weight; the outstanding is reported in the
--          unit the job is reconciled in (basis_uom);
--        - age is counted from the dispatch date when the sheet has one.
--      Every column the replica mirror reads keeps its name.
--   4. jw_annexure_verifications: the 'verified' flag, verifier and remarks of an Annexure-II
--      register row (module + record id). Added to BACKUP_TABLES (restore.ts, p2-jw block).
--   5. Settings: numbering prefixes, overdue days (default 30, the dashboard label reads it),
--      receipt tolerance (default 0 %: an inward can never exceed the outward balance).

-- ── 1. Source column ─────────────────────────────────────────────────────────
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'SHEET';
ALTER TABLE jw_conversion_inward  ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'SHEET';
ALTER TABLE jw_fms_outward        ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'SHEET';
ALTER TABLE jw_fms_inward         ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'SHEET';
ALTER TABLE jw_gate_pass_outward  ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'SHEET';
ALTER TABLE jw_gate_pass_inward   ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'SHEET';

-- Expected return date of an RGP line / FMS line created in the ERP (optional).
ALTER TABLE jw_gate_pass_outward ADD COLUMN IF NOT EXISTS expected_return_date DATE;
ALTER TABLE jw_fms_outward       ADD COLUMN IF NOT EXISTS expected_return_date DATE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_conv_out_source') THEN
    ALTER TABLE jw_conversion_outward ADD CONSTRAINT chk_jw_conv_out_source CHECK (source IN ('SHEET', 'ERP'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_conv_in_source') THEN
    ALTER TABLE jw_conversion_inward ADD CONSTRAINT chk_jw_conv_in_source CHECK (source IN ('SHEET', 'ERP'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_fms_out_source') THEN
    ALTER TABLE jw_fms_outward ADD CONSTRAINT chk_jw_fms_out_source CHECK (source IN ('SHEET', 'ERP'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_fms_in_source') THEN
    ALTER TABLE jw_fms_inward ADD CONSTRAINT chk_jw_fms_in_source CHECK (source IN ('SHEET', 'ERP'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_gp_out_source') THEN
    ALTER TABLE jw_gate_pass_outward ADD CONSTRAINT chk_jw_gp_out_source CHECK (source IN ('SHEET', 'ERP'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_gp_in_source') THEN
    ALTER TABLE jw_gate_pass_inward ADD CONSTRAINT chk_jw_gp_in_source CHECK (source IN ('SHEET', 'ERP'));
  END IF;

  -- ── 2. Quantity checks for ERP rows ──────────────────────────────────────
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_conv_out_qty_erp') THEN
    ALTER TABLE jw_conversion_outward ADD CONSTRAINT chk_jw_conv_out_qty_erp
      CHECK (source <> 'ERP' OR outward_qty > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_conv_in_qty_erp') THEN
    ALTER TABLE jw_conversion_inward ADD CONSTRAINT chk_jw_conv_in_qty_erp
      CHECK (source <> 'ERP' OR received_qty > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_fms_out_qty_erp') THEN
    ALTER TABLE jw_fms_outward ADD CONSTRAINT chk_jw_fms_out_qty_erp
      CHECK (source <> 'ERP' OR (COALESCE(qty_nos, 0) >= 0 AND COALESCE(weight_kg, 0) >= 0
                                  AND (COALESCE(qty_nos, 0) > 0 OR COALESCE(weight_kg, 0) > 0)));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_fms_in_qty_erp') THEN
    ALTER TABLE jw_fms_inward ADD CONSTRAINT chk_jw_fms_in_qty_erp
      CHECK (source <> 'ERP' OR (COALESCE(received_qty, 0) >= 0 AND COALESCE(net_weight, 0) >= 0
                                  AND (COALESCE(received_qty, 0) > 0 OR COALESCE(net_weight, 0) > 0)));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_gp_out_qty_erp') THEN
    ALTER TABLE jw_gate_pass_outward ADD CONSTRAINT chk_jw_gp_out_qty_erp
      CHECK (source <> 'ERP' OR issue_qty > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_gp_in_qty_erp') THEN
    ALTER TABLE jw_gate_pass_inward ADD CONSTRAINT chk_jw_gp_in_qty_erp
      CHECK (source <> 'ERP' OR receive_qty > 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_jw_conv_out_source ON jw_conversion_outward (source);
CREATE INDEX IF NOT EXISTS idx_jw_fms_out_source ON jw_fms_outward (source);
CREATE INDEX IF NOT EXISTS idx_jw_gp_out_source ON jw_gate_pass_outward (source);

-- ── 3. Balance views ─────────────────────────────────────────────────────────
DROP VIEW IF EXISTS v_jw_conversion_balance CASCADE;
CREATE VIEW v_jw_conversion_balance AS
SELECT
  b.*,
  CASE WHEN b.is_closed THEN 0 ELSE GREATEST(b.outward_qty - b.total_received_qty, 0) END AS pending_qty,
  CASE WHEN b.is_closed THEN GREATEST(b.outward_qty - b.total_received_qty, 0) ELSE 0 END AS process_loss,
  -- Kept for the replica mirror (same meaning as process_loss now).
  CASE WHEN b.is_closed THEN GREATEST(b.outward_qty - b.total_received_qty, 0) ELSE 0 END AS burning_loss,
  CASE
    WHEN lower(COALESCE(b.sheet_status, '')) = 'closed' THEN 'Closed'
    WHEN lower(COALESCE(b.sheet_status, '')) IN ('completed', 'complete') THEN 'Completed'
    WHEN b.total_received_qty <= 0 THEN 'Open'
    WHEN b.total_received_qty >= b.outward_qty THEN 'Completed'
    ELSE 'Partially Received'
  END AS computed_status
FROM (
  SELECT
    o.id, o.challan_no, o.outward_date, o.supplier_id, o.vendor_name, o.category,
    o.process_category, o.item_id, o.item_code, o.item_name, o.outward_qty, o.uom,
    o.month, o.remarks, o.email_sent, o.custom_ref, o.source,
    o.status AS sheet_status,
    COALESCE(i.total_received_qty, 0) AS total_received_qty,
    (o.outward_qty - COALESCE(i.total_received_qty, 0)) AS balance_qty,
    (lower(COALESCE(o.status, '')) IN ('closed', 'completed', 'complete')
      OR COALESCE(i.total_received_qty, 0) >= o.outward_qty AND COALESCE(i.total_received_qty, 0) > 0) AS is_closed,
    (CURRENT_DATE - o.outward_date) AS elapsed_days,
    COALESCE(i.inward_count, 0) AS inward_count,
    i.last_receipt_date,
    o.created_at, o.updated_at
  FROM jw_conversion_outward o
  LEFT JOIN (
    SELECT challan_no, SUM(received_qty) AS total_received_qty, COUNT(id)::int AS inward_count,
           MAX(receipt_date) AS last_receipt_date
      FROM jw_conversion_inward
     GROUP BY challan_no
  ) i ON o.challan_no = i.challan_no
) b;

DROP VIEW IF EXISTS v_jw_fms_balance CASCADE;
CREATE VIEW v_jw_fms_balance AS
SELECT
  b.*,
  CASE WHEN b.is_closed THEN 0 ELSE GREATEST(b.qty_nos - b.total_received_qty, 0) END AS pending_qty,
  CASE WHEN b.is_closed THEN 0 ELSE GREATEST(b.weight_kg - b.total_received_weight, 0) END AS pending_weight,
  -- Outstanding in the unit the job is reconciled in.
  CASE
    WHEN b.is_closed THEN 0
    WHEN b.basis_uom = 'Kg' THEN GREATEST(b.weight_kg - b.total_received_weight, 0)
    ELSE GREATEST(b.qty_nos - b.total_received_qty, 0)
  END AS outstanding,
  CASE
    WHEN lower(COALESCE(b.sheet_status, '')) = 'closed' THEN 'Closed'
    WHEN b.is_closed THEN 'Completed'
    WHEN b.total_received_qty <= 0 AND b.total_received_weight <= 0 THEN 'Open'
    ELSE 'Partially Received'
  END AS computed_status
FROM (
  SELECT
    f.id, f.dc_no, f.unique_code, f.sr_no, f.entry_date, f.requested_by, f.department,
    f.group_name, f.process_name, f.item_id, f.item_code, f.item_name, f.item_details,
    COALESCE(f.qty_nos, 0) AS qty_nos,
    COALESCE(f.weight_kg, 0) AS weight_kg,
    f.material_type, f.drawing_required, f.drawing_plan_date, f.drawing_actual_date,
    f.drawing_link, f.drawing_status, f.purchase_plan_date, f.purchase_actual_date,
    f.supplier_id, f.vendor_name, f.vendor_status, f.transport_details, f.issue_plan_date,
    f.issue_actual_date, f.physical_qty, f.physical_kg, f.issued_by, f.delivery_challan_no,
    f.issue_remarks, f.issue_status, f.item_verification, f.verification_remarks,
    f.expected_return_date, f.source,
    f.status AS sheet_status,
    COALESCE(i.total_received_qty, 0) AS total_received_qty,
    COALESCE(i.total_received_weight, 0) AS total_received_weight,
    CASE
      WHEN COALESCE(f.qty_nos, 0) > 0 AND NOT (COALESCE(i.total_received_qty, 0) = 0
           AND COALESCE(i.total_received_weight, 0) > 0 AND COALESCE(f.weight_kg, 0) > 0) THEN 'Nos'
      WHEN COALESCE(f.weight_kg, 0) > 0 THEN 'Kg'
      ELSE 'Nos'
    END AS basis_uom,
    (lower(COALESCE(f.status, '')) IN ('closed', 'completed', 'complete')
      OR (COALESCE(f.qty_nos, 0) > 0 AND COALESCE(i.total_received_qty, 0) >= f.qty_nos)
      OR (COALESCE(f.weight_kg, 0) > 0 AND COALESCE(i.total_received_weight, 0) >= f.weight_kg)) AS is_closed,
    (CURRENT_DATE - COALESCE(f.issue_actual_date, f.entry_date)) AS elapsed_days,
    COALESCE(i.inward_count, 0) AS inward_count,
    i.last_receipt_date,
    f.created_at, f.updated_at
  FROM jw_fms_outward f
  LEFT JOIN (
    SELECT unique_code, SUM(received_qty) AS total_received_qty, SUM(net_weight) AS total_received_weight,
           COUNT(id)::int AS inward_count, MAX(receipt_date) AS last_receipt_date
      FROM jw_fms_inward
     GROUP BY unique_code
  ) i ON f.unique_code = i.unique_code
) b;

DROP VIEW IF EXISTS v_jw_gate_pass_balance CASCADE;
CREATE VIEW v_jw_gate_pass_balance AS
SELECT
  b.*,
  CASE WHEN b.is_closed THEN 0 ELSE GREATEST(b.issue_qty - b.inward_qty, 0) END AS pending_qty,
  CASE WHEN b.is_closed THEN 'Close' ELSE 'Open' END AS computed_closure_status
FROM (
  SELECT
    g.id, g.gate_pass_no, g.sr_no, g.unique_code, g.item_entry_date, g.item_id, g.item_code,
    g.item_description, g.item_details, g.issue_qty, g.uom, g.department_name,
    g.purpose_remarks, g.plan_date, g.actual_date, g.supplier_id, g.supplier_name,
    g.transport_details, g.gate_pass_issue_date, g.qty_verification, g.item_qty_verification,
    g.remarks, g.issue_status, g.expected_return_date, g.source,
    g.closure_status AS sheet_closure_status,
    COALESCE(i.inward_qty, 0) AS inward_qty,
    (g.issue_qty - COALESCE(i.inward_qty, 0)) AS balance_qty,
    (lower(COALESCE(g.closure_status, '')) LIKE 'clos%'
      OR (g.issue_qty - COALESCE(i.inward_qty, 0)) <= 0) AS is_closed,
    (CURRENT_DATE - COALESCE(g.gate_pass_issue_date, g.item_entry_date)) AS elapsed_days,
    g.lead_time,
    i.max_date,
    COALESCE(i.inward_count, 0) AS inward_count,
    g.created_at, g.updated_at
  FROM jw_gate_pass_outward g
  LEFT JOIN (
    SELECT unique_code, SUM(receive_qty) AS inward_qty, COUNT(id)::int AS inward_count,
           MAX(receive_date) AS max_date
      FROM jw_gate_pass_inward
     GROUP BY unique_code
  ) i ON g.unique_code = i.unique_code
) b;

-- ── 4. Annexure-II verification flags ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS jw_annexure_verifications (
  id BIGSERIAL PRIMARY KEY,
  module VARCHAR(20) NOT NULL,          -- conversion | fms | rgp
  record_id BIGINT NOT NULL,            -- id of the outward row in that module's table
  record_ref VARCHAR(80) NOT NULL,      -- challan / DC unique code / RGP unique code (kept for the audit trail)
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  remarks TEXT,
  verified_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  verified_by_name VARCHAR(255),
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_jw_annexure_verification UNIQUE (module, record_id),
  CONSTRAINT chk_jw_annexure_module CHECK (module IN ('conversion', 'fms', 'rgp'))
);

-- ── 5. Settings ──────────────────────────────────────────────────────────────
INSERT INTO app_settings (key, value, description) VALUES
  ('jobwork.numbering.conversion', '"JWC-E"', 'Prefix of ERP-created Conversion & Moulding challans (series per financial year; never the sheet''s JW- series).'),
  ('jobwork.numbering.conversion_inward', '"JWR-E"', 'Prefix of ERP-recorded Conversion & Moulding receipts.'),
  ('jobwork.numbering.fms', '"FMS-E"', 'Prefix of ERP-created outsourced process (FMS) delivery challans (never the sheet''s DC- series).'),
  ('jobwork.numbering.fms_inward', '"FMR-E"', 'Prefix of ERP-recorded FMS receipts.'),
  ('jobwork.numbering.rgp', '"RGP-E"', 'Prefix of ERP-created returnable gate passes (never the sheet''s RGO- series).'),
  ('jobwork.numbering.rgp_inward', '"RGR-E"', 'Prefix of ERP-recorded gate pass returns (never the sheet''s RGI- series).'),
  ('jobwork.overdue_days', '30', 'A job work line still open with an outstanding balance is overdue after this many days from dispatch.'),
  ('jobwork.receipt_tolerance_pct', '0', 'How far (in % of the outward quantity) an inward may exceed the outward balance. 0 = never.')
ON CONFLICT (key) DO NOTHING;

-- ── 6. Annexure-II register (derived; nothing is copied) ─────────────────────
-- One row per movement sent to a job worker: a conversion challan, an FMS line or an RGP line.
-- The job worker's GSTIN comes only from the linked supplier record.
DROP VIEW IF EXISTS v_jw_annexure_register;
CREATE VIEW v_jw_annexure_register AS
SELECT x.*,
       COALESCE(v.verified, FALSE) AS verified,
       v.remarks AS verification_remarks,
       v.verified_by_name,
       v.verified_at
FROM (
  SELECT 'conversion'::text AS module, c.id AS record_id, c.challan_no AS ref, c.challan_no AS doc_no,
         c.supplier_id, COALESCE(s.supplier_name, c.vendor_name) AS job_worker, NULLIF(TRIM(s.gst_no), '') AS job_worker_gstin,
         c.item_code, c.item_name, c.uom,
         c.outward_qty AS qty_sent, c.total_received_qty AS qty_received, c.pending_qty AS outstanding,
         c.outward_date AS dispatch_date, c.last_receipt_date AS receipt_date,
         c.computed_status AS status, c.is_closed, c.source, c.elapsed_days
    FROM v_jw_conversion_balance c LEFT JOIN suppliers s ON s.id = c.supplier_id
  UNION ALL
  SELECT 'fms', f.id, f.unique_code, f.dc_no,
         f.supplier_id, COALESCE(s.supplier_name, f.vendor_name), NULLIF(TRIM(s.gst_no), ''),
         f.item_code, f.item_name, f.basis_uom,
         CASE WHEN f.basis_uom = 'Kg' THEN f.weight_kg ELSE f.qty_nos END,
         CASE WHEN f.basis_uom = 'Kg' THEN f.total_received_weight ELSE f.total_received_qty END,
         f.outstanding,
         COALESCE(f.issue_actual_date, f.entry_date), f.last_receipt_date,
         f.computed_status, f.is_closed, f.source, f.elapsed_days
    FROM v_jw_fms_balance f LEFT JOIN suppliers s ON s.id = f.supplier_id
  UNION ALL
  SELECT 'rgp', g.id, g.unique_code, g.gate_pass_no,
         g.supplier_id, COALESCE(s.supplier_name, g.supplier_name), NULLIF(TRIM(s.gst_no), ''),
         g.item_code, g.item_description, g.uom,
         g.issue_qty, g.inward_qty, g.pending_qty,
         COALESCE(g.gate_pass_issue_date, g.item_entry_date), g.max_date,
         g.computed_closure_status, g.is_closed, g.source, g.elapsed_days
    FROM v_jw_gate_pass_balance g LEFT JOIN suppliers s ON s.id = g.supplier_id
) x
LEFT JOIN jw_annexure_verifications v ON v.module = x.module AND v.record_id = x.record_id;
