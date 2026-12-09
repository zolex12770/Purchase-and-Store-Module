-- ============================================================================
-- 054_job_work_module.sql — Comprehensive Job Work Module (Phase 1)
-- Supports Conversion & Moulding, Outsourced Process Management (FMS),
-- Returnable Gate Pass, Document Generation (ANNEXURE-II), and Live Balance Views.
-- ============================================================================

-- 1. Sequences for Auto-generating Numbers
CREATE SEQUENCE IF NOT EXISTS jw_conversion_challan_seq START WITH 100 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS jw_fms_dc_seq START WITH 100 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS jw_gate_pass_seq START WITH 100 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS jw_gate_pass_inward_seq START WITH 100 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS jw_annexure_ii_seq START WITH 100 INCREMENT BY 1;

-- 2. Subtab 1: Conversion & Moulding
CREATE TABLE IF NOT EXISTS jw_conversion_outward (
  id BIGSERIAL PRIMARY KEY,
  challan_no VARCHAR(60) NOT NULL UNIQUE,
  outward_date DATE NOT NULL,
  supplier_id BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  vendor_name VARCHAR(255) NOT NULL,
  category VARCHAR(100) NOT NULL DEFAULT 'Conversion Job Work',
  process_category VARCHAR(100),
  item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
  item_code VARCHAR(100),
  item_name VARCHAR(255) NOT NULL,
  outward_qty NUMERIC(14, 4) NOT NULL DEFAULT 0,
  uom VARCHAR(30) NOT NULL DEFAULT 'Kg',
  status VARCHAR(30) NOT NULL DEFAULT 'Open', -- Open, Partially Received, Completed, Closed
  month VARCHAR(30),
  remarks TEXT,
  email_sent BOOLEAN NOT NULL DEFAULT FALSE,
  custom_ref VARCHAR(100),
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS jw_conversion_inward (
  id BIGSERIAL PRIMARY KEY,
  outward_id BIGINT REFERENCES jw_conversion_outward(id) ON DELETE CASCADE,
  challan_no VARCHAR(60) NOT NULL,
  received_sr_no INT,
  receipt_no VARCHAR(60) NOT NULL,
  receipt_date DATE NOT NULL,
  invoice_no VARCHAR(100),
  supplier_id BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  vendor_name VARCHAR(255) NOT NULL,
  item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
  item_code VARCHAR(100),
  item_name VARCHAR(255) NOT NULL,
  received_qty NUMERIC(14, 4) NOT NULL DEFAULT 0,
  uom VARCHAR(30) NOT NULL DEFAULT 'Kg',
  outward_date_ref VARCHAR(60),
  lead_time INT,
  month VARCHAR(30),
  rm_test_cert_status VARCHAR(50),
  qc_required BOOLEAN NOT NULL DEFAULT FALSE,
  remarks TEXT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexing for Conversion & Moulding
CREATE INDEX IF NOT EXISTS idx_jw_conv_out_challan ON jw_conversion_outward (challan_no);
CREATE INDEX IF NOT EXISTS idx_jw_conv_out_vendor ON jw_conversion_outward (vendor_name);
CREATE INDEX IF NOT EXISTS idx_jw_conv_out_date ON jw_conversion_outward (outward_date DESC);
CREATE INDEX IF NOT EXISTS idx_jw_conv_in_challan ON jw_conversion_inward (challan_no);
CREATE INDEX IF NOT EXISTS idx_jw_conv_in_outward_id ON jw_conversion_inward (outward_id);

-- Conversion Balance View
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
  COALESCE(SUM(i.received_qty), 0) AS total_received_qty,
  (o.outward_qty - COALESCE(SUM(i.received_qty), 0)) AS pending_qty,
  CASE
    WHEN (o.category ILIKE '%Copper%' OR o.category ILIKE '%Plastic%' OR o.process_category ILIKE '%Conversion%')
         AND (o.outward_qty - COALESCE(SUM(i.received_qty), 0)) > 0
         AND (COALESCE(SUM(i.received_qty), 0) > 0 OR o.status = 'Completed')
    THEN (o.outward_qty - COALESCE(SUM(i.received_qty), 0))
    ELSE 0
  END AS burning_loss,
  (CURRENT_DATE - o.outward_date) AS elapsed_days,
  CASE
    WHEN o.status = 'Closed' THEN 'Closed'
    WHEN COALESCE(SUM(i.received_qty), 0) <= 0 THEN 'Open'
    WHEN COALESCE(SUM(i.received_qty), 0) >= o.outward_qty THEN 'Completed'
    ELSE 'Partially Received'
  END AS computed_status,
  COUNT(i.id) AS inward_count,
  MAX(i.receipt_date) AS last_receipt_date,
  o.created_at,
  o.updated_at
FROM jw_conversion_outward o
LEFT JOIN jw_conversion_inward i ON o.challan_no = i.challan_no
GROUP BY o.id, o.challan_no, o.outward_date, o.supplier_id, o.vendor_name,
         o.category, o.process_category, o.item_id, o.item_code, o.item_name,
         o.outward_qty, o.uom, o.status, o.month, o.remarks, o.email_sent, o.custom_ref,
         o.created_at, o.updated_at;


-- 3. Subtab 2: Outsourced Process Management (FMS)
CREATE TABLE IF NOT EXISTS jw_fms_outward (
  id BIGSERIAL PRIMARY KEY,
  dc_no VARCHAR(60) NOT NULL,
  unique_code VARCHAR(60) NOT NULL UNIQUE,
  sr_no INT NOT NULL DEFAULT 1,
  entry_date DATE NOT NULL,
  requested_by VARCHAR(100),
  department VARCHAR(100),
  group_name VARCHAR(100),
  process_name VARCHAR(100),
  item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
  item_code VARCHAR(100),
  item_name VARCHAR(255) NOT NULL,
  item_details TEXT,
  qty_nos NUMERIC(14, 4) DEFAULT 0,
  weight_kg NUMERIC(14, 4) DEFAULT 0,
  material_type VARCHAR(100),
  drawing_required BOOLEAN NOT NULL DEFAULT FALSE,
  drawing_plan_date DATE,
  drawing_actual_date DATE,
  drawing_link TEXT,
  drawing_status VARCHAR(50) NOT NULL DEFAULT 'Completed',
  purchase_plan_date DATE,
  purchase_actual_date DATE,
  supplier_id BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  vendor_name VARCHAR(255),
  vendor_status VARCHAR(50) NOT NULL DEFAULT 'Completed',
  transport_details TEXT,
  issue_plan_date DATE,
  issue_actual_date DATE,
  physical_qty NUMERIC(14, 4),
  physical_kg NUMERIC(14, 4),
  issued_by VARCHAR(100),
  delivery_challan_no VARCHAR(60),
  issue_remarks TEXT,
  issue_status VARCHAR(50) NOT NULL DEFAULT 'Completed',
  item_verification VARCHAR(50) DEFAULT 'Yes',
  verification_remarks TEXT,
  status VARCHAR(50) NOT NULL DEFAULT 'Open', -- Open, In Progress, Partially Received, Completed, Closed
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS jw_fms_inward (
  id BIGSERIAL PRIMARY KEY,
  fms_outward_id BIGINT REFERENCES jw_fms_outward(id) ON DELETE CASCADE,
  unique_code VARCHAR(60) NOT NULL,
  received_sr_no INT,
  receipt_no VARCHAR(60) NOT NULL,
  receipt_date DATE NOT NULL,
  invoice_no VARCHAR(100),
  supplier_id BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  vendor_name VARCHAR(255),
  delivery_challan_no VARCHAR(60),
  item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
  item_code VARCHAR(100),
  item_name VARCHAR(255) NOT NULL,
  received_qty NUMERIC(14, 4) DEFAULT 0,
  net_weight NUMERIC(14, 4) DEFAULT 0,
  uom VARCHAR(30) DEFAULT 'Qty',
  amount NUMERIC(14, 2) DEFAULT 0,
  remarks TEXT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexing for FMS
CREATE INDEX IF NOT EXISTS idx_jw_fms_out_dc_no ON jw_fms_outward (dc_no);
CREATE INDEX IF NOT EXISTS idx_jw_fms_out_unique_code ON jw_fms_outward (unique_code);
CREATE INDEX IF NOT EXISTS idx_jw_fms_out_vendor ON jw_fms_outward (vendor_name);
CREATE INDEX IF NOT EXISTS idx_jw_fms_out_date ON jw_fms_outward (entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_jw_fms_in_unique_code ON jw_fms_inward (unique_code);
CREATE INDEX IF NOT EXISTS idx_jw_fms_in_dc_no ON jw_fms_inward (delivery_challan_no);

-- FMS Balance View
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
  COALESCE(SUM(i.received_qty), 0) AS total_received_qty,
  COALESCE(SUM(i.net_weight), 0) AS total_received_weight,
  (COALESCE(f.qty_nos, 0) - COALESCE(SUM(i.received_qty), 0)) AS pending_qty,
  (COALESCE(f.weight_kg, 0) - COALESCE(SUM(i.net_weight), 0)) AS pending_weight,
  (CURRENT_DATE - f.entry_date) AS elapsed_days,
  CASE
    WHEN f.status = 'Closed' THEN 'Closed'
    WHEN (COALESCE(SUM(i.received_qty), 0) <= 0 AND COALESCE(SUM(i.net_weight), 0) <= 0) THEN 'Open'
    WHEN (f.qty_nos > 0 AND COALESCE(SUM(i.received_qty), 0) >= f.qty_nos)
         OR (f.qty_nos = 0 AND f.weight_kg > 0 AND COALESCE(SUM(i.net_weight), 0) >= f.weight_kg)
    THEN 'Completed'
    ELSE 'Partially Received'
  END AS computed_status,
  COUNT(i.id) AS inward_count,
  MAX(i.receipt_date) AS last_receipt_date,
  f.created_at,
  f.updated_at
FROM jw_fms_outward f
LEFT JOIN jw_fms_inward i ON f.unique_code = i.unique_code
GROUP BY f.id, f.dc_no, f.unique_code, f.sr_no, f.entry_date, f.requested_by,
         f.department, f.group_name, f.process_name, f.item_id, f.item_code,
         f.item_name, f.item_details, f.qty_nos, f.weight_kg, f.material_type,
         f.drawing_required, f.drawing_plan_date, f.drawing_actual_date, f.drawing_link,
         f.drawing_status, f.purchase_plan_date, f.purchase_actual_date, f.supplier_id,
         f.vendor_name, f.vendor_status, f.transport_details, f.issue_plan_date,
         f.issue_actual_date, f.physical_qty, f.physical_kg, f.issued_by,
         f.delivery_challan_no, f.issue_remarks, f.issue_status, f.item_verification,
         f.verification_remarks, f.status, f.created_at, f.updated_at;


-- 4. Subtab 3: Returnable Gate Pass
CREATE TABLE IF NOT EXISTS jw_gate_pass_outward (
  id BIGSERIAL PRIMARY KEY,
  gate_pass_no VARCHAR(60) NOT NULL,
  sr_no INT NOT NULL DEFAULT 1,
  unique_code VARCHAR(60) NOT NULL UNIQUE,
  item_entry_date DATE NOT NULL,
  item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
  item_code VARCHAR(100),
  item_description VARCHAR(255) NOT NULL,
  item_details TEXT,
  issue_qty NUMERIC(14, 4) NOT NULL DEFAULT 1,
  uom VARCHAR(30) NOT NULL DEFAULT 'Nos',
  department_name VARCHAR(100),
  purpose_remarks TEXT,
  plan_date DATE,
  actual_date DATE,
  supplier_id BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  supplier_name VARCHAR(255),
  transport_details TEXT,
  gate_pass_issue_date DATE,
  qty_verification NUMERIC(14, 4),
  item_qty_verification NUMERIC(14, 4),
  remarks TEXT,
  issue_status VARCHAR(50) NOT NULL DEFAULT 'Open',
  closure_status VARCHAR(50) NOT NULL DEFAULT 'Open', -- Open, Close
  lead_time INT,
  max_date DATE,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS jw_gate_pass_inward (
  id BIGSERIAL PRIMARY KEY,
  gate_pass_outward_id BIGINT REFERENCES jw_gate_pass_outward(id) ON DELETE CASCADE,
  unique_code VARCHAR(60) NOT NULL,
  receipt_no VARCHAR(60) NOT NULL, -- Ref No / RGI-XXXX
  receive_date DATE NOT NULL,
  invoice_no VARCHAR(100),
  supplier_id BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  supplier_name VARCHAR(255),
  gate_pass_no VARCHAR(60),
  item_description VARCHAR(255),
  receive_qty NUMERIC(14, 4) NOT NULL DEFAULT 0,
  remarks TEXT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexing for Returnable Gate Pass
CREATE INDEX IF NOT EXISTS idx_jw_gp_out_gp_no ON jw_gate_pass_outward (gate_pass_no);
CREATE INDEX IF NOT EXISTS idx_jw_gp_out_unique_code ON jw_gate_pass_outward (unique_code);
CREATE INDEX IF NOT EXISTS idx_jw_gp_out_supplier ON jw_gate_pass_outward (supplier_name);
CREATE INDEX IF NOT EXISTS idx_jw_gp_out_date ON jw_gate_pass_outward (item_entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_jw_gp_in_unique_code ON jw_gate_pass_inward (unique_code);
CREATE INDEX IF NOT EXISTS idx_jw_gp_in_receipt_no ON jw_gate_pass_inward (receipt_no);

-- Gate Pass Balance View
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
  COALESCE(SUM(i.receive_qty), 0) AS inward_qty,
  (g.issue_qty - COALESCE(SUM(i.receive_qty), 0)) AS pending_qty,
  CASE
    WHEN g.closure_status = 'Close' THEN 'Close'
    WHEN (g.issue_qty - COALESCE(SUM(i.receive_qty), 0)) <= 0 THEN 'Close'
    ELSE 'Open'
  END AS computed_closure_status,
  (CURRENT_DATE - g.item_entry_date) AS elapsed_days,
  g.lead_time,
  MAX(i.receive_date) AS max_date,
  COUNT(i.id) AS inward_count,
  g.created_at,
  g.updated_at
FROM jw_gate_pass_outward g
LEFT JOIN jw_gate_pass_inward i ON g.unique_code = i.unique_code
GROUP BY g.id, g.gate_pass_no, g.sr_no, g.unique_code, g.item_entry_date,
         g.item_id, g.item_code, g.item_description, g.item_details, g.issue_qty,
         g.uom, g.department_name, g.purpose_remarks, g.plan_date, g.actual_date,
         g.supplier_id, g.supplier_name, g.transport_details, g.gate_pass_issue_date,
         g.qty_verification, g.item_qty_verification, g.remarks, g.issue_status,
         g.closure_status, g.lead_time, g.created_at, g.updated_at;


-- 5. Seed Permissions & Role Grants
INSERT INTO permissions (code, module, action, label, description, sort_order)
VALUES
  ('job_work.view', 'job_work', 'view', 'View Job Work', 'View Job Work orders, inward receipts, balances, and reports.', 180),
  ('job_work.create', 'job_work', 'create', 'Create Job Work', 'Create Job Work outward challans, FMS requests and Gate Passes.', 181),
  ('job_work.edit', 'job_work', 'edit', 'Edit Job Work', 'Edit draft or open Job Work records.', 182),
  ('job_work.approve', 'job_work', 'approve', 'Approve Job Work Stages', 'Approve stages in Outsourced FMS and Returnable Gate Pass.', 183),
  ('job_work.issue', 'job_work', 'issue', 'Record Inward Receipts', 'Record inward receipts, verify weights and reconcile loss.', 184),
  ('job_work.print', 'job_work', 'print', 'Print Job Work Documents', 'Print and download Delivery Challan and Annexure-II documents.', 185),
  ('job_work.export', 'job_work', 'export', 'Export Job Work', 'Export Job Work registers and audit trails to CSV/Excel.', 186),
  ('job_work.admin', 'job_work', 'admin', 'Job Work Administration', 'Manage Job Work Google Sheets sync and advanced configurations.', 187)
ON CONFLICT (code) DO UPDATE
  SET module = EXCLUDED.module, action = EXCLUDED.action,
      label = EXCLUDED.label, description = EXCLUDED.description,
      sort_order = EXCLUDED.sort_order;

-- Grant permissions to default roles: SUPER_ADMIN, PURCHASE_HEAD, STORE_USER
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('SUPER_ADMIN', 'ADMIN', 'PURCHASE_HEAD', 'PURCHASE_USER', 'STORE_USER', 'STORE_HEAD')
  AND p.module = 'job_work'
ON CONFLICT DO NOTHING;
