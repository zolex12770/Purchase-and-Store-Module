-- 066_job_work_ref_codes_units.sql (package p3-jw, 2026-11-30)
--
-- Additive and idempotent: no existing row is changed by this migration. Existing records are
-- changed only by the dry-run-first, audited admin actions of the Job Work module
-- (POST /job-work/admin/ref-codes/backfill, POST /job-work/admin/supplier-links).
--
--   1. Job Work reference codes. One permanent code per outward line (conversion challan, FMS
--      line, RGP line), unique across Job Work (jw_ref_codes.code_key is UNIQUE over all three
--      modules), never re-used: a cancelled code keeps its row with status CANCELLED, and minted
--      codes come from a sequence that only moves forward (restore.ts realigns it). Existing
--      valid identifiers are reused as they are: a conversion challan number (one line per
--      challan, the number the sheet's inward rows quote), an FMS / RGP line's unique code.
--      Minted codes: JWREF-<6-digit serial><Luhn check digit>, e.g. JWREF-0000018.
--   2. Base unit + item-specific conversion factors. An item's base unit is its existing UOM
--      (items.uom_id, unchanged) unless an authorised user sets one in item_base_units.
--      item_uom_conversions: "1 <base unit> = <factor> <uom>" per item (e.g. 1 PCS = 2 KG), with
--      an append-only history. Quantities are never converted without such a factor: there is no
--      universal factor, and KG and NOS/PCS are never treated as the same unit.
--   3. Snapshot columns on the movement rows: the entered quantity + unit are kept as entered;
--      base_qty / base_uom / uom_factor record the conversion used when the ERP posted the row.
--   4. Requested By as a user id (the text column is kept), ERP close / reopen / cancel state
--      (erp_status) with an append-only event log, and the supplier link provenance.
--   5. Balance views rebuilt: same columns as 059 plus ref_code, the reconciliation (base) unit,
--      receipts that cannot be converted (counted, never subtracted), erp_status and the
--      document-level status (doc_status over every line of the same challan / DC / gate pass). Every column the replica mirror and the reports read keeps its name.
--   6. Settings for the reference-code exporter (default OFF, no target spreadsheet).

-- ── helpers ─────────────────────────────────────────────────────────────────────────────────────
-- Unit synonyms only (spelling of the same unit). Count units: NOS = NO = PCS = QTY (the sheets
-- write "Qty" for a count); weight: KG = KGS = KILOGRAM. Anything else is its own unit. A code
-- without a letter (a date or a number typed into the UOM column) is no unit at all (NULL).
CREATE OR REPLACE FUNCTION jw_norm_uom(u TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT CASE
    WHEN u IS NULL OR btrim(u) = '' THEN NULL
    WHEN upper(regexp_replace(btrim(u), '[.[:space:]]+$', '')) IN ('KG', 'KGS', 'KILOGRAM', 'KILOGRAMS', 'KILO', 'KILOS') THEN 'KG'
    WHEN upper(regexp_replace(btrim(u), '[.[:space:]]+$', '')) IN ('NOS', 'NO', 'NUMBER', 'NUMBERS', 'PCS', 'PC', 'PIECE', 'PIECES', 'QTY', 'QUANTITY') THEN 'NOS'
    WHEN upper(btrim(u)) !~ '[A-Z]' THEN NULL
    ELSE upper(regexp_replace(btrim(u), '[.[:space:]]+$', ''))
  END
$fn$;

-- An item of the master by id, or by its exact code (codes are unique, uq_items_code).
CREATE OR REPLACE FUNCTION jw_item_id_of(p_id BIGINT, p_code TEXT) RETURNS BIGINT
LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE(
    p_id,
    (SELECT i.id FROM items i
      WHERE p_code IS NOT NULL AND btrim(p_code) <> ''
        AND upper(i.item_code) = upper(btrim(p_code)) AND i.deleted_at IS NULL
      LIMIT 1))
$fn$;

-- ── 2. Base units and conversion factors ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS item_base_units (
  item_id BIGINT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  base_uom VARCHAR(30) NOT NULL,
  reason TEXT NOT NULL,
  set_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  set_by_name VARCHAR(255),
  set_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS item_uom_conversions (
  id BIGSERIAL PRIMARY KEY,
  item_id BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  uom VARCHAR(30) NOT NULL,              -- the other unit (normalised, e.g. KG)
  base_uom VARCHAR(30) NOT NULL,         -- the item's base unit the factor was set against
  factor NUMERIC(18, 6) NOT NULL,        -- 1 <base_uom> = <factor> <uom>
  active BOOLEAN NOT NULL DEFAULT TRUE,
  remarks TEXT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_item_uom_conv_factor CHECK (factor > 0 AND factor <= 1000000),
  CONSTRAINT chk_item_uom_conv_units CHECK (upper(uom) <> upper(base_uom))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_item_uom_conv_active ON item_uom_conversions (item_id, upper(uom)) WHERE active;
CREATE INDEX IF NOT EXISTS idx_item_uom_conv_item ON item_uom_conversions (item_id);

-- Every change of a factor or of a base unit, never updated or deleted by the application.
CREATE TABLE IF NOT EXISTS item_uom_conversion_history (
  id BIGSERIAL PRIMARY KEY,
  conversion_id BIGINT,
  item_id BIGINT NOT NULL,
  item_code VARCHAR(100),
  action VARCHAR(20) NOT NULL,
  uom VARCHAR(30),
  base_uom VARCHAR(30),
  old_factor NUMERIC(18, 6),
  new_factor NUMERIC(18, 6),
  old_base_uom VARCHAR(30),
  new_base_uom VARCHAR(30),
  reason TEXT NOT NULL,
  changed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  changed_by_name VARCHAR(255),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_item_uom_hist_action CHECK (action IN ('CREATE', 'UPDATE', 'DEACTIVATE', 'BASE_UNIT'))
);
CREATE INDEX IF NOT EXISTS idx_item_uom_hist_item ON item_uom_conversion_history (item_id, changed_at DESC);

-- The base unit of an item: the authorised override, else the item's own UOM (unchanged).
CREATE OR REPLACE FUNCTION jw_item_base_uom(p_item_id BIGINT) RETURNS TEXT
LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE(
    (SELECT jw_norm_uom(b.base_uom) FROM item_base_units b WHERE b.item_id = p_item_id),
    (SELECT jw_norm_uom(u.code) FROM items i JOIN lookups u ON u.id = i.uom_id WHERE i.id = p_item_id))
$fn$;

-- p_qty of p_from converted into p_to for an item, or NULL when no valid factor allows it.
-- Same unit (after synonyms) needs no factor and no item.
CREATE OR REPLACE FUNCTION jw_convert_qty(p_item_id BIGINT, p_qty NUMERIC, p_from TEXT, p_to TEXT) RETURNS NUMERIC
LANGUAGE plpgsql STABLE AS $fn$
DECLARE
  f TEXT := jw_norm_uom(p_from);
  t TEXT := jw_norm_uom(p_to);
  base TEXT;
  k_from NUMERIC;
  k_to NUMERIC;
  qb NUMERIC;
BEGIN
  IF p_qty IS NULL OR f IS NULL OR t IS NULL THEN RETURN NULL; END IF;
  IF f = t THEN RETURN p_qty; END IF;
  IF p_item_id IS NULL THEN RETURN NULL; END IF;
  base := jw_item_base_uom(p_item_id);
  IF base IS NULL THEN RETURN NULL; END IF;
  IF f = base THEN
    qb := p_qty;
  ELSE
    SELECT c.factor INTO k_from FROM item_uom_conversions c
     WHERE c.item_id = p_item_id AND c.active AND jw_norm_uom(c.uom) = f AND jw_norm_uom(c.base_uom) = base LIMIT 1;
    IF k_from IS NULL OR k_from <= 0 THEN RETURN NULL; END IF;
    qb := p_qty / k_from;
  END IF;
  IF t = base THEN RETURN round(qb, 4); END IF;
  SELECT c.factor INTO k_to FROM item_uom_conversions c
   WHERE c.item_id = p_item_id AND c.active AND jw_norm_uom(c.uom) = t AND jw_norm_uom(c.base_uom) = base LIMIT 1;
  IF k_to IS NULL OR k_to <= 0 THEN RETURN NULL; END IF;
  RETURN round(qb * k_to, 4);
END
$fn$;

-- ── 1. Reference codes ──────────────────────────────────────────────────────────────────────────
CREATE SEQUENCE IF NOT EXISTS jw_ref_code_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS jw_ref_codes (
  id BIGSERIAL PRIMARY KEY,
  code VARCHAR(60) NOT NULL,
  code_key VARCHAR(60) NOT NULL,           -- upper(trim(code)): one code, whatever the case
  module VARCHAR(20) NOT NULL,             -- conversion | fms | rgp
  record_id BIGINT NOT NULL,               -- the outward row in that module's table
  origin VARCHAR(20) NOT NULL,             -- CHALLAN_NO | LINE_CODE (reused) | MINTED
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  cancelled_at TIMESTAMPTZ,
  cancelled_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason TEXT,
  exported_at TIMESTAMPTZ,                 -- appended to the reference-code export tab (exporter)
  export_target VARCHAR(200),
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_jw_ref_codes_key UNIQUE (code_key),
  CONSTRAINT uq_jw_ref_codes_record UNIQUE (module, record_id),
  CONSTRAINT chk_jw_ref_codes_module CHECK (module IN ('conversion', 'fms', 'rgp')),
  CONSTRAINT chk_jw_ref_codes_origin CHECK (origin IN ('CHALLAN_NO', 'LINE_CODE', 'MINTED')),
  CONSTRAINT chk_jw_ref_codes_status CHECK (status IN ('ACTIVE', 'CANCELLED')),
  CONSTRAINT chk_jw_ref_codes_key CHECK (code_key = upper(btrim(code)))
);
CREATE INDEX IF NOT EXISTS idx_jw_ref_codes_export ON jw_ref_codes (exported_at) WHERE exported_at IS NULL;

ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS ref_code VARCHAR(60);
ALTER TABLE jw_fms_outward        ADD COLUMN IF NOT EXISTS ref_code VARCHAR(60);
ALTER TABLE jw_gate_pass_outward  ADD COLUMN IF NOT EXISTS ref_code VARCHAR(60);
CREATE UNIQUE INDEX IF NOT EXISTS uq_jw_conv_out_ref_code ON jw_conversion_outward (upper(ref_code)) WHERE ref_code IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_jw_fms_out_ref_code ON jw_fms_outward (upper(ref_code)) WHERE ref_code IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_jw_gp_out_ref_code ON jw_gate_pass_outward (upper(ref_code)) WHERE ref_code IS NOT NULL;

-- ── 3. Base-unit snapshots (entered qty + unit stay in the existing columns) ─────────────────────
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS base_uom VARCHAR(30);
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS base_qty NUMERIC(18, 4);
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS uom_factor NUMERIC(18, 6);
ALTER TABLE jw_conversion_inward  ADD COLUMN IF NOT EXISTS base_uom VARCHAR(30);
ALTER TABLE jw_conversion_inward  ADD COLUMN IF NOT EXISTS base_qty NUMERIC(18, 4);
ALTER TABLE jw_conversion_inward  ADD COLUMN IF NOT EXISTS uom_factor NUMERIC(18, 6);
ALTER TABLE jw_conversion_inward  ADD COLUMN IF NOT EXISTS ref_code VARCHAR(60);
ALTER TABLE jw_conversion_inward  ADD COLUMN IF NOT EXISTS override_note TEXT;
ALTER TABLE jw_fms_inward         ADD COLUMN IF NOT EXISTS entered_qty NUMERIC(18, 4);
ALTER TABLE jw_fms_inward         ADD COLUMN IF NOT EXISTS entered_uom VARCHAR(30);
ALTER TABLE jw_fms_inward         ADD COLUMN IF NOT EXISTS uom_factor NUMERIC(18, 6);
ALTER TABLE jw_fms_inward         ADD COLUMN IF NOT EXISTS ref_code VARCHAR(60);
ALTER TABLE jw_gate_pass_inward   ADD COLUMN IF NOT EXISTS entered_qty NUMERIC(18, 4);
ALTER TABLE jw_gate_pass_inward   ADD COLUMN IF NOT EXISTS entered_uom VARCHAR(30);
ALTER TABLE jw_gate_pass_inward   ADD COLUMN IF NOT EXISTS uom_factor NUMERIC(18, 6);
ALTER TABLE jw_gate_pass_inward   ADD COLUMN IF NOT EXISTS ref_code VARCHAR(60);

-- ── 4. Requested By (user id; the text stays), ERP status, supplier link provenance ─────────────
ALTER TABLE jw_fms_outward        ADD COLUMN IF NOT EXISTS requested_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS requested_by VARCHAR(100);
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS requested_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE jw_gate_pass_outward  ADD COLUMN IF NOT EXISTS requested_by VARCHAR(100);
ALTER TABLE jw_gate_pass_outward  ADD COLUMN IF NOT EXISTS requested_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;

-- erp_status: NULL (follow the receipts and the sheet), CLOSED (short-closed in the ERP with a
-- reason), REOPENED (reopened in the ERP with a reason: the sheet's Completed/Closed is not
-- honoured, a line fully received stays complete), CANCELLED (an ERP line with no receipt).
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS erp_status VARCHAR(20);
ALTER TABLE jw_fms_outward        ADD COLUMN IF NOT EXISTS erp_status VARCHAR(20);
ALTER TABLE jw_gate_pass_outward  ADD COLUMN IF NOT EXISTS erp_status VARCHAR(20);
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS supplier_link_method VARCHAR(30);
ALTER TABLE jw_fms_outward        ADD COLUMN IF NOT EXISTS supplier_link_method VARCHAR(30);
ALTER TABLE jw_gate_pass_outward  ADD COLUMN IF NOT EXISTS supplier_link_method VARCHAR(30);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_conv_out_erp_status') THEN
    ALTER TABLE jw_conversion_outward ADD CONSTRAINT chk_jw_conv_out_erp_status CHECK (erp_status IS NULL OR erp_status IN ('CLOSED', 'REOPENED', 'CANCELLED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_fms_out_erp_status') THEN
    ALTER TABLE jw_fms_outward ADD CONSTRAINT chk_jw_fms_out_erp_status CHECK (erp_status IS NULL OR erp_status IN ('CLOSED', 'REOPENED', 'CANCELLED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_gp_out_erp_status') THEN
    ALTER TABLE jw_gate_pass_outward ADD CONSTRAINT chk_jw_gp_out_erp_status CHECK (erp_status IS NULL OR erp_status IN ('CLOSED', 'REOPENED', 'CANCELLED'));
  END IF;
END $$;

-- DC Type of an outward: which challan it travels under. NULL on sheet rows = the module's default
-- (conversion / FMS: JOB_WORK_ANNEXURE_II, RGP: RETURNABLE_GATE_PASS), see job-work/dc-types.ts.
ALTER TABLE jw_conversion_outward ADD COLUMN IF NOT EXISTS dc_type VARCHAR(30);
ALTER TABLE jw_fms_outward        ADD COLUMN IF NOT EXISTS dc_type VARCHAR(30);
ALTER TABLE jw_gate_pass_outward  ADD COLUMN IF NOT EXISTS dc_type VARCHAR(30);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_conv_out_dc_type') THEN
    ALTER TABLE jw_conversion_outward ADD CONSTRAINT chk_jw_conv_out_dc_type CHECK (dc_type IS NULL OR dc_type IN ('JOB_WORK_ANNEXURE_II', 'JOB_WORK_DC'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_fms_out_dc_type') THEN
    ALTER TABLE jw_fms_outward ADD CONSTRAINT chk_jw_fms_out_dc_type CHECK (dc_type IS NULL OR dc_type IN ('JOB_WORK_ANNEXURE_II', 'JOB_WORK_DC'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_jw_gp_out_dc_type') THEN
    ALTER TABLE jw_gate_pass_outward ADD CONSTRAINT chk_jw_gp_out_dc_type CHECK (dc_type IS NULL OR dc_type IN ('RETURNABLE_GATE_PASS', 'JOB_WORK_ANNEXURE_II'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS jw_status_events (
  id BIGSERIAL PRIMARY KEY,
  module VARCHAR(20) NOT NULL,
  record_id BIGINT NOT NULL,
  ref_code VARCHAR(60),
  action VARCHAR(20) NOT NULL,
  reason TEXT NOT NULL,
  status_before VARCHAR(40),
  status_after VARCHAR(40),
  pending_base NUMERIC(18, 4),
  base_uom VARCHAR(30),
  actor_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  actor_name VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_jw_status_events_module CHECK (module IN ('conversion', 'fms', 'rgp')),
  CONSTRAINT chk_jw_status_events_action CHECK (action IN ('CLOSE', 'REOPEN', 'CANCEL'))
);
CREATE INDEX IF NOT EXISTS idx_jw_status_events_record ON jw_status_events (module, record_id, created_at DESC);

-- ── 5. Balance views ────────────────────────────────────────────────────────────────────────────
DROP VIEW IF EXISTS v_jw_annexure_register;
DROP VIEW IF EXISTS v_jw_conversion_balance CASCADE;
-- Reconciled in the line's base unit (base_uom): base_sent_qty - base_received_qty. The columns
-- the mirror and the reports read (outward_qty, total_received_qty, pending_qty, process_loss) stay
-- in the unit the challan was entered in (uom): 1 base unit = uom_factor entered units (1 when the
-- same unit). A receipt in another unit counts only through a valid factor of its item; a receipt
-- that cannot be converted is never subtracted: it is counted in unconverted_receipts.
CREATE VIEW v_jw_conversion_balance AS
SELECT
  b.*,
  CASE WHEN b.is_closed THEN 0 ELSE GREATEST(b.outward_qty - b.total_received_qty, 0) END AS pending_qty,
  CASE WHEN b.is_closed AND b.erp_status IS DISTINCT FROM 'CANCELLED' AND b.unconverted_receipts = 0
       THEN GREATEST(b.outward_qty - b.total_received_qty, 0) ELSE 0 END AS process_loss,
  -- Kept for the replica mirror (same meaning as process_loss).
  CASE WHEN b.is_closed AND b.erp_status IS DISTINCT FROM 'CANCELLED' AND b.unconverted_receipts = 0
       THEN GREATEST(b.outward_qty - b.total_received_qty, 0) ELSE 0 END AS burning_loss,
  CASE WHEN b.is_closed THEN 0 ELSE GREATEST(b.base_sent_qty - b.base_received_qty, 0) END AS pending_base_qty,
  CASE
    WHEN b.erp_status = 'CANCELLED' THEN 'Cancelled'
    WHEN b.erp_status = 'CLOSED' THEN 'Closed'
    WHEN b.erp_status IS DISTINCT FROM 'REOPENED' AND lower(COALESCE(b.sheet_status, '')) = 'closed' THEN 'Closed'
    WHEN b.fully_received THEN 'Completed'
    WHEN b.erp_status IS DISTINCT FROM 'REOPENED' AND lower(COALESCE(b.sheet_status, '')) IN ('completed', 'complete') THEN 'Completed'
    WHEN b.base_received_qty <= 0 THEN 'Open'
    ELSE 'Partially Received'
  END AS computed_status,
  -- Document level (one line per conversion challan).
  CASE WHEN b.is_closed THEN 'Completed' WHEN b.base_received_qty > 0 THEN 'Partially Received' ELSE 'Open' END AS doc_status,
  1 AS doc_lines,
  CASE WHEN b.is_closed THEN 1 ELSE 0 END AS doc_closed_lines
FROM (
  SELECT
    c.*,
    (COALESCE(c.erp_status, '') IN ('CLOSED', 'CANCELLED')
      OR (c.erp_status IS DISTINCT FROM 'REOPENED' AND lower(COALESCE(c.sheet_status, '')) IN ('closed', 'completed', 'complete'))
      OR c.fully_received) AS is_closed,
    (c.outward_qty - c.total_received_qty) AS balance_qty
  FROM (
    SELECT
      o.id, o.challan_no, o.outward_date, o.supplier_id, o.vendor_name, o.category,
      o.process_category, o.item_id, o.item_code, o.item_name, o.outward_qty, o.uom,
      o.month, o.remarks, o.email_sent, o.custom_ref, o.source,
      o.status AS sheet_status,
      round(COALESCE(i.base_received, 0) * COALESCE(o.uom_factor, 1), 4) AS total_received_qty,
      COALESCE(o.base_qty, o.outward_qty) AS base_sent_qty,
      COALESCE(i.base_received, 0) AS base_received_qty,
      (COALESCE(i.base_received, 0) >= COALESCE(o.base_qty, o.outward_qty) AND COALESCE(i.base_received, 0) > 0) AS fully_received,
      (CURRENT_DATE - o.outward_date) AS elapsed_days,
      COALESCE(i.inward_count, 0) AS inward_count,
      i.last_receipt_date,
      o.created_at, o.updated_at,
      o.ref_code, o.erp_status, o.requested_by, o.requested_by_user_id, o.dc_type,
      COALESCE(o.base_uom, jw_norm_uom(o.uom)) AS base_uom,
      COALESCE(o.uom_factor, 1) AS uom_factor,
      COALESCE(i.unconverted_receipts, 0) AS unconverted_receipts,
      i.unconverted_detail,
      o.challan_no AS doc_no
    FROM jw_conversion_outward o
    LEFT JOIN LATERAL (
      SELECT SUM(x.in_base) AS base_received, COUNT(*)::int AS inward_count,
             MAX(x.receipt_date) AS last_receipt_date,
             COUNT(*) FILTER (WHERE x.in_base IS NULL)::int AS unconverted_receipts,
             string_agg(CASE WHEN x.in_base IS NULL THEN x.receipt_no || ': ' || trim_scale(x.received_qty)::text || ' ' || COALESCE(x.uom, '?') END, '; ') AS unconverted_detail
        FROM (
          SELECT r.receipt_no, r.receipt_date, r.received_qty, r.uom,
                 CASE
                   WHEN r.base_qty IS NOT NULL AND jw_norm_uom(r.base_uom) = COALESCE(o.base_uom, jw_norm_uom(o.uom)) THEN r.base_qty
                   WHEN jw_norm_uom(r.uom) = COALESCE(o.base_uom, jw_norm_uom(o.uom)) THEN r.received_qty
                   ELSE jw_convert_qty(
                     COALESCE(jw_item_id_of(r.item_id, r.item_code),
                              CASE WHEN COALESCE(btrim(r.item_code), '') = '' OR upper(btrim(r.item_code)) = upper(btrim(COALESCE(o.item_code, '')))
                                   THEN jw_item_id_of(o.item_id, o.item_code) END),
                     r.received_qty, r.uom, COALESCE(o.base_uom, jw_norm_uom(o.uom)))
                 END AS in_base
            FROM jw_conversion_inward r
           WHERE r.challan_no = o.challan_no
        ) x
    ) i ON TRUE
  ) c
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
    WHEN b.erp_status = 'CANCELLED' THEN 'Cancelled'
    WHEN b.erp_status = 'CLOSED' THEN 'Closed'
    WHEN b.erp_status IS DISTINCT FROM 'REOPENED' AND lower(COALESCE(b.sheet_status, '')) = 'closed' THEN 'Closed'
    WHEN b.is_closed THEN 'Completed'
    WHEN b.total_received_qty <= 0 AND b.total_received_weight <= 0 THEN 'Open'
    ELSE 'Partially Received'
  END AS computed_status,
  -- Document level: the DC is Completed when every line is closed.
  CASE WHEN bool_and(b.is_closed) OVER w THEN 'Completed'
       WHEN bool_or(b.is_closed OR b.total_received_qty > 0 OR b.total_received_weight > 0) OVER w THEN 'Partially Received'
       ELSE 'Open' END AS doc_status,
  COUNT(*) OVER w AS doc_lines,
  COUNT(*) FILTER (WHERE b.is_closed) OVER w AS doc_closed_lines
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
    (COALESCE(f.erp_status, '') IN ('CLOSED', 'CANCELLED')
      OR (f.erp_status IS DISTINCT FROM 'REOPENED' AND lower(COALESCE(f.status, '')) IN ('closed', 'completed', 'complete'))
      OR (COALESCE(f.qty_nos, 0) > 0 AND COALESCE(i.total_received_qty, 0) >= f.qty_nos)
      OR (COALESCE(f.weight_kg, 0) > 0 AND COALESCE(i.total_received_weight, 0) >= f.weight_kg)) AS is_closed,
    (CURRENT_DATE - COALESCE(f.issue_actual_date, f.entry_date)) AS elapsed_days,
    COALESCE(i.inward_count, 0) AS inward_count,
    i.last_receipt_date,
    f.created_at, f.updated_at,
    f.ref_code, f.erp_status, f.requested_by_user_id, f.dc_type,
    f.dc_no AS doc_no
  FROM jw_fms_outward f
  LEFT JOIN (
    SELECT unique_code, SUM(received_qty) AS total_received_qty, SUM(net_weight) AS total_received_weight,
           COUNT(id)::int AS inward_count, MAX(receipt_date) AS last_receipt_date
      FROM jw_fms_inward
     GROUP BY unique_code
  ) i ON f.unique_code = i.unique_code
) b
WINDOW w AS (PARTITION BY b.doc_no);

DROP VIEW IF EXISTS v_jw_gate_pass_balance CASCADE;
CREATE VIEW v_jw_gate_pass_balance AS
SELECT
  b.*,
  CASE WHEN b.is_closed THEN 0 ELSE GREATEST(b.issue_qty - b.inward_qty, 0) END AS pending_qty,
  CASE WHEN b.is_closed THEN 'Close' ELSE 'Open' END AS computed_closure_status,
  CASE
    WHEN b.erp_status = 'CANCELLED' THEN 'Cancelled'
    WHEN b.erp_status = 'CLOSED' THEN 'Closed'
    WHEN b.is_closed THEN 'Completed'
    WHEN b.inward_qty <= 0 THEN 'Open'
    ELSE 'Partially Received'
  END AS computed_status,
  -- Document level: the gate pass is Completed when every line is closed.
  CASE WHEN bool_and(b.is_closed) OVER w THEN 'Completed'
       WHEN bool_or(b.is_closed OR b.inward_qty > 0) OVER w THEN 'Partially Received'
       ELSE 'Open' END AS doc_status,
  COUNT(*) OVER w AS doc_lines,
  COUNT(*) FILTER (WHERE b.is_closed) OVER w AS doc_closed_lines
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
    (COALESCE(g.erp_status, '') IN ('CLOSED', 'CANCELLED')
      OR (g.erp_status IS DISTINCT FROM 'REOPENED' AND lower(COALESCE(g.closure_status, '')) LIKE 'clos%')
      OR (g.issue_qty - COALESCE(i.inward_qty, 0)) <= 0) AS is_closed,
    (CURRENT_DATE - COALESCE(g.gate_pass_issue_date, g.item_entry_date)) AS elapsed_days,
    g.lead_time,
    i.max_date,
    COALESCE(i.inward_count, 0) AS inward_count,
    g.created_at, g.updated_at,
    g.ref_code, g.erp_status, g.requested_by, g.requested_by_user_id, g.dc_type,
    jw_norm_uom(g.uom) AS base_uom,
    g.gate_pass_no AS doc_no
  FROM jw_gate_pass_outward g
  LEFT JOIN (
    SELECT unique_code, SUM(receive_qty) AS inward_qty, COUNT(id)::int AS inward_count,
           MAX(receive_date) AS max_date
      FROM jw_gate_pass_inward
     GROUP BY unique_code
  ) i ON g.unique_code = i.unique_code
) b
WINDOW w AS (PARTITION BY b.doc_no);

-- Annexure-II register (059) with the reference code; the job worker's GSTIN, state and address
-- come only from the linked supplier record.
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
         c.computed_status AS status, c.is_closed, c.source, c.elapsed_days,
         c.ref_code, NULLIF(TRIM(s.state), '') AS job_worker_state, NULLIF(TRIM(s.address), '') AS job_worker_address
    FROM v_jw_conversion_balance c LEFT JOIN suppliers s ON s.id = c.supplier_id
  UNION ALL
  SELECT 'fms', f.id, f.unique_code, f.dc_no,
         f.supplier_id, COALESCE(s.supplier_name, f.vendor_name), NULLIF(TRIM(s.gst_no), ''),
         f.item_code, f.item_name, f.basis_uom,
         CASE WHEN f.basis_uom = 'Kg' THEN f.weight_kg ELSE f.qty_nos END,
         CASE WHEN f.basis_uom = 'Kg' THEN f.total_received_weight ELSE f.total_received_qty END,
         f.outstanding,
         COALESCE(f.issue_actual_date, f.entry_date), f.last_receipt_date,
         f.computed_status, f.is_closed, f.source, f.elapsed_days,
         f.ref_code, NULLIF(TRIM(s.state), ''), NULLIF(TRIM(s.address), '')
    FROM v_jw_fms_balance f LEFT JOIN suppliers s ON s.id = f.supplier_id
  UNION ALL
  SELECT 'rgp', g.id, g.unique_code, g.gate_pass_no,
         g.supplier_id, COALESCE(s.supplier_name, g.supplier_name), NULLIF(TRIM(s.gst_no), ''),
         g.item_code, g.item_description, g.uom,
         g.issue_qty, g.inward_qty, g.pending_qty,
         COALESCE(g.gate_pass_issue_date, g.item_entry_date), g.max_date,
         g.computed_closure_status, g.is_closed, g.source, g.elapsed_days,
         g.ref_code, NULLIF(TRIM(s.state), ''), NULLIF(TRIM(s.address), '')
    FROM v_jw_gate_pass_balance g LEFT JOIN suppliers s ON s.id = g.supplier_id
) x
LEFT JOIN jw_annexure_verifications v ON v.module = x.module AND v.record_id = x.record_id;

-- ── 6. Settings ─────────────────────────────────────────────────────────────────────────────────
INSERT INTO app_settings (key, value, description) VALUES
  ('jobwork.ref_code_export.enabled', 'false', 'Append new Job Work reference codes to the export tab of jobwork.ref_code_export.spreadsheet_id. OFF by default; it never edits the users'' working tabs.'),
  ('jobwork.ref_code_export.spreadsheet_id', '""', 'Spreadsheet that receives the reference-code export tab (blank = none). Prove it on the TEST spreadsheet first.'),
  ('jobwork.ref_code_export.tab', '"ERP JW Reference Codes"', 'Name of the export tab (created when missing, rows are only ever appended).'),
  ('jobwork.ref_code_export.allow_working_sheets', 'false', 'true only with the owner''s approval: lets the exporter add its tab to one of the four Job Work spreadsheets the ERP reads (the users'' working sheets). The working tabs are never written.')
ON CONFLICT (key) DO NOTHING;
