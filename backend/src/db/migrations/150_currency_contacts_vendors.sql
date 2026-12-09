-- ============================================================================
-- 150 - Order currency with an exchange-rate snapshot per PO, a second supplier contact person, and the
--       optional Vendor 1 / Vendor 2 / Final Vendor of each PO line (owner directive 8-Dec-2026).
--
-- Money stays in INR everywhere it is stored (lines, charges, taxes, totals, Google Sheets). A PO in a foreign
-- currency keeps, from the moment it is created, the rate of that currency in INR (exchange_rate = INR for one
-- unit, e.g. USD 95.000000). The PO prints and downloads in its currency by dividing the INR figures by that
-- snapshot. Admins keep the current rates in currency_rates; a change applies to POs created afterwards only
-- (the trigger below keeps a PO's currency and rate once the rate is set). INR POs keep exchange_rate NULL.
--
-- Everything added is nullable or has an empty default: no existing row changes.
-- Rollback: deploy/windows/rollback-150.sql (refuses once a rate, a PO snapshot, a second contact or a line
-- vendor exists).
-- ============================================================================

-- 1. Current exchange rates (INR for one unit of the currency), kept by admins.
CREATE TABLE IF NOT EXISTS currency_rates (
  currency_code TEXT          PRIMARY KEY,
  rate_to_inr   NUMERIC(18,6) NOT NULL,
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by    BIGINT        NULL REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT chk_currency_rates_code CHECK (currency_code ~ '^[A-Z]{3}$' AND currency_code <> 'INR'),
  CONSTRAINT chk_currency_rates_rate CHECK (rate_to_inr > 0)
);

-- Every change of a rate (old -> new; new NULL = removed), for the audit trail.
CREATE TABLE IF NOT EXISTS currency_rate_history (
  id            BIGSERIAL     PRIMARY KEY,
  currency_code TEXT          NOT NULL,
  old_rate      NUMERIC(18,6) NULL,
  new_rate      NUMERIC(18,6) NULL,
  changed_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  changed_by    BIGINT        NULL REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_currency_rate_history_code ON currency_rate_history (currency_code, changed_at DESC);

-- 2. The PO's exchange-rate snapshot.
ALTER TABLE purchase_order_headers ADD COLUMN IF NOT EXISTS exchange_rate    NUMERIC(18,6) NULL;
ALTER TABLE purchase_order_headers ADD COLUMN IF NOT EXISTS exchange_rate_at TIMESTAMPTZ   NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_po_exchange_rate') THEN
    ALTER TABLE purchase_order_headers
      ADD CONSTRAINT chk_po_exchange_rate CHECK (exchange_rate IS NULL OR exchange_rate > 0);
  END IF;
END $$;

-- Once a PO has its snapshot, its currency and rate never change (a rate change applies to later POs only).
CREATE OR REPLACE FUNCTION trg_po_exchange_rate_fixed() RETURNS trigger AS $$
BEGIN
  IF OLD.exchange_rate IS NOT NULL
     AND (NEW.exchange_rate IS DISTINCT FROM OLD.exchange_rate OR NEW.currency_code IS DISTINCT FROM OLD.currency_code) THEN
    RAISE EXCEPTION 'Purchase order % keeps its currency % at the exchange rate % fixed when it was created',
      OLD.po_no, OLD.currency_code, OLD.exchange_rate
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS po_exchange_rate_fixed ON purchase_order_headers;
CREATE TRIGGER po_exchange_rate_fixed
  BEFORE UPDATE OF exchange_rate, currency_code ON purchase_order_headers
  FOR EACH ROW EXECUTE FUNCTION trg_po_exchange_rate_fixed();

-- 3. Contact person details: contact_person stays the first contact's name (the Supplier sheet column).
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_person_designation  TEXT NOT NULL DEFAULT '';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_person_mobile       TEXT NOT NULL DEFAULT '';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_person_email        TEXT NOT NULL DEFAULT '';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_person2             TEXT NOT NULL DEFAULT '';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_person2_designation TEXT NOT NULL DEFAULT '';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_person2_mobile      TEXT NOT NULL DEFAULT '';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_person2_email       TEXT NOT NULL DEFAULT '';

-- 4. Optional comparison vendors of a PO line (none is required; the PO's supplier stays the order's supplier).
ALTER TABLE purchase_order_lines ADD COLUMN IF NOT EXISTS vendor1_supplier_id      BIGINT NULL REFERENCES suppliers (id) ON DELETE SET NULL;
ALTER TABLE purchase_order_lines ADD COLUMN IF NOT EXISTS vendor2_supplier_id      BIGINT NULL REFERENCES suppliers (id) ON DELETE SET NULL;
ALTER TABLE purchase_order_lines ADD COLUMN IF NOT EXISTS final_vendor_supplier_id BIGINT NULL REFERENCES suppliers (id) ON DELETE SET NULL;
