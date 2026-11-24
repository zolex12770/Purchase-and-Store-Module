-- ============================================================================
-- 049 — Purchase order fields and tax (Release 2, package WP-PO)
--
--   1. purchase_order_headers
--        additional_expected_date  an optional second / revised delivery date. It never replaces
--                                  delivery_date (the Expected Date), which stays as it is.
--        freight_gst_pct, packing_gst_pct, insurance_gst_pct
--                                  each charge's own GST %. DEFAULT 0, so every existing order keeps
--                                  its grand total to the paisa; the application fills the Support
--                                  Master default (tax.default_gst_pct) on NEW orders only.
--        tax_type, supplier_state_code, place_of_supply_state_code
--                                  INTRA (CGST + SGST) or INTER (IGST), snapshotted when an order is
--                                  saved in the ERP (domain/gst.ts). NULL = not determined: existing
--                                  orders, and every order while the company GSTIN is not set. The
--                                  total GST is the same either way; only the split needs it.
--   2. purchase_order_lines
--        hsn_code, hsn_source      the HSN the line was ordered under, a snapshot. The print read the
--                                  item master live, so a later master (or sheet) change rewrote the
--                                  HSN of every old order. hsn_source ITEM_MASTER | MANUAL.
--        gst_source                where the line's GST % came from: ITEM_MASTER (the item's own GST
--                                  rate), SUPPORT_MASTER (tax.default_gst_pct), MANUAL (typed by the
--                                  user). NULL = not recorded (history, sheet imports).
--   3. One-time HSN snapshot of the existing lines: exactly the HSN their print shows today, where the
--      item's HSN is a valid 4-8 digit code. A 10-digit (or otherwise invalid) item HSN is left blank:
--      it is reported, never guessed.
--   4. Setting tax.default_gst_pct = 18 (Supporting Masters).
--   5. v_po_header_balance restated from 031 (every column kept in its place, grand_total's formula
--      extended by the charges' GST, which is 0 on every existing order) with the tax figures appended.
--
-- The Expected Date is made mandatory by the routes (purchase-order/routes.ts), not by a constraint:
-- sheet-imported orders carry no date and some old ERP orders have none, and the status recomputes
-- that GRN posting runs on them must keep working. Nothing is fabricated for them.
--
-- The HSN statement and the setting are repeated, word for word, in db/schema-backfills.ts: a restore
-- of a backup taken before this migration runs them again.
-- ============================================================================

-- 1. Header.
ALTER TABLE purchase_order_headers
  ADD COLUMN IF NOT EXISTS additional_expected_date DATE,
  ADD COLUMN IF NOT EXISTS freight_gst_pct   NUMERIC(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS packing_gst_pct   NUMERIC(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS insurance_gst_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_type TEXT,
  ADD COLUMN IF NOT EXISTS supplier_state_code TEXT,
  ADD COLUMN IF NOT EXISTS place_of_supply_state_code TEXT;

ALTER TABLE purchase_order_headers
  ADD CONSTRAINT chk_po_additional_expected_date
    CHECK (additional_expected_date IS NULL OR additional_expected_date >= po_date),
  ADD CONSTRAINT chk_po_freight_gst_pct   CHECK (freight_gst_pct   >= 0 AND freight_gst_pct   <= 100),
  ADD CONSTRAINT chk_po_packing_gst_pct   CHECK (packing_gst_pct   >= 0 AND packing_gst_pct   <= 100),
  ADD CONSTRAINT chk_po_insurance_gst_pct CHECK (insurance_gst_pct >= 0 AND insurance_gst_pct <= 100),
  ADD CONSTRAINT chk_po_tax_type CHECK (tax_type IS NULL OR tax_type IN ('INTRA', 'INTER')),
  ADD CONSTRAINT chk_po_supplier_state_code
    CHECK (supplier_state_code IS NULL OR supplier_state_code ~ '^[0-9]{2}$'),
  ADD CONSTRAINT chk_po_pos_state_code
    CHECK (place_of_supply_state_code IS NULL OR place_of_supply_state_code ~ '^[0-9]{2}$'),
  ADD CONSTRAINT chk_po_tax_type_codes
    CHECK (tax_type IS NULL OR (supplier_state_code IS NOT NULL AND place_of_supply_state_code IS NOT NULL));

-- 2. Lines.
ALTER TABLE purchase_order_lines
  ADD COLUMN IF NOT EXISTS hsn_code   TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS hsn_source TEXT,
  ADD COLUMN IF NOT EXISTS gst_source TEXT;

ALTER TABLE purchase_order_lines
  ADD CONSTRAINT chk_po_line_hsn CHECK (hsn_code = '' OR hsn_code ~ '^[0-9]{4,8}$'),
  ADD CONSTRAINT chk_po_line_hsn_source CHECK (
    (hsn_code = '' AND hsn_source IS NULL) OR (hsn_code <> '' AND hsn_source IN ('ITEM_MASTER', 'MANUAL'))),
  ADD CONSTRAINT chk_po_line_gst_source
    CHECK (gst_source IS NULL OR gst_source IN ('ITEM_MASTER', 'SUPPORT_MASTER', 'MANUAL'));

-- 3. The HSN snapshot. The Google DB replica does not show a line's HSN, so this change is not
-- queued for it (4,106 lines on the 2026-11-24 copy would otherwise all be re-sent): the replica
-- trigger is paused for this one statement only.
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_google_db_sync'
               AND tgrelid = 'purchase_order_lines'::regclass) THEN
    EXECUTE 'ALTER TABLE purchase_order_lines DISABLE TRIGGER trg_google_db_sync';
  END IF;
END $do$;

UPDATE purchase_order_lines l
   SET hsn_code = btrim(i.hsn_code), hsn_source = 'ITEM_MASTER'
  FROM items i
 WHERE i.id = l.item_id AND btrim(i.hsn_code) ~ '^[0-9]{4,8}$' AND l.hsn_code = '';

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_google_db_sync'
               AND tgrelid = 'purchase_order_lines'::regclass) THEN
    EXECUTE 'ALTER TABLE purchase_order_lines ENABLE TRIGGER trg_google_db_sync';
  END IF;
END $do$;

-- 4. The Support Master default GST %.
INSERT INTO app_settings (key, value, description)
VALUES ('tax.default_gst_pct', '18'::jsonb,
        'Default GST % (Supporting Masters). Fills a GST field when the item has no GST rate of its own. Saved documents keep the rate they were saved with.')
ON CONFLICT (key) DO NOTHING;

-- 5. v_po_header_balance, restated from 031 with every column in place. grand_total adds each
-- charge's GST (0 on every existing order: the GST % columns default to 0). Appended:
--   additional_expected_date, freight/packing/insurance_gst_pct, their GST amounts and sum,
--   taxable_amount (lines + freight + packing + insurance), total_tax_amount (line GST + charges GST),
--   tax_type and the CGST / SGST / IGST split. Each taxable row (a line, a charge) splits on its own:
--   CGST = round(GST / 2, 2), SGST = GST - CGST, so CGST + SGST = the GST exactly; INTER puts it all
--   on IGST; an undetermined tax type leaves the three NULL (the total GST is still correct).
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
      -- 049: each charge's own GST, on its rounded amount.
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
    -- ── appended by 049 ──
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
      ) END::NUMERIC(18, 2)                             AS igst_amount
FROM purchase_order_headers poh
LEFT JOIN v_po_line_balance b ON b.po_id = poh.id
GROUP BY poh.id, poh.po_no, poh.po_date, poh.status, poh.supplier_id,
         poh.po_type_id, poh.source_mode, poh.currency_code,
         poh.discount_mode, poh.discount_value, poh.freight_mode, poh.freight_value,
         poh.packing_mode, poh.packing_value, poh.insurance_mode, poh.insurance_value,
         poh.indent_type_id,
         poh.additional_expected_date, poh.freight_gst_pct, poh.packing_gst_pct, poh.insurance_gst_pct,
         poh.tax_type, poh.supplier_state_code, poh.place_of_supply_state_code;
