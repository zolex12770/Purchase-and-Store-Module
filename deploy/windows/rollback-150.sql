-- ROLLBACK of migration 150 (order currency with an exchange-rate snapshot per PO, exchange rates, a second
-- supplier contact person, the Vendor 1 / Vendor 2 / Final Vendor of PO lines).
-- Run ONLY on purpose, with the backend stopped (pm2 stop zolex-purchase-backend), on a database at schema 150, as ONE
-- transaction:  node deploy/windows/run-sql-file.mjs <data folder> deploy/windows/rollback-150.sql
-- then roll the backend back to its previous build (deploy/windows/rollback-backend.ps1) before starting it again.
-- REFUSES (and changes nothing) while any exchange rate or rate change was saved, any PO keeps an exchange rate,
-- any supplier has contact details or a second contact person, or any PO line names a vendor: dropping them would
-- lose business data. Restore the pre-150 data copy instead in that case.
BEGIN;
DO $$
DECLARE n_rates INTEGER; n_hist INTEGER; n_po INTEGER; n_sup INTEGER; n_lines INTEGER;
BEGIN
  SELECT count(*) INTO n_rates FROM currency_rates;
  SELECT count(*) INTO n_hist FROM currency_rate_history;
  SELECT count(*) INTO n_po FROM purchase_order_headers WHERE exchange_rate IS NOT NULL OR exchange_rate_at IS NOT NULL;
  SELECT count(*) INTO n_sup FROM suppliers
   WHERE contact_person_designation <> '' OR contact_person_mobile <> '' OR contact_person_email <> ''
      OR contact_person2 <> '' OR contact_person2_designation <> '' OR contact_person2_mobile <> '' OR contact_person2_email <> '';
  SELECT count(*) INTO n_lines FROM purchase_order_lines
   WHERE vendor1_supplier_id IS NOT NULL OR vendor2_supplier_id IS NOT NULL OR final_vendor_supplier_id IS NOT NULL;
  IF n_rates + n_hist + n_po + n_sup + n_lines > 0 THEN
    RAISE EXCEPTION 'rollback-150 refused: % exchange rate(s), % rate change(s), % PO(s) with an exchange rate, % supplier(s) with contact details, % PO line(s) with a vendor exist. Restore the pre-150 data copy instead.', n_rates, n_hist, n_po, n_sup, n_lines;
  END IF;
END $$;

ALTER TABLE purchase_order_lines DROP COLUMN IF EXISTS final_vendor_supplier_id;
ALTER TABLE purchase_order_lines DROP COLUMN IF EXISTS vendor2_supplier_id;
ALTER TABLE purchase_order_lines DROP COLUMN IF EXISTS vendor1_supplier_id;

ALTER TABLE suppliers DROP COLUMN IF EXISTS contact_person2_email;
ALTER TABLE suppliers DROP COLUMN IF EXISTS contact_person2_mobile;
ALTER TABLE suppliers DROP COLUMN IF EXISTS contact_person2_designation;
ALTER TABLE suppliers DROP COLUMN IF EXISTS contact_person2;
ALTER TABLE suppliers DROP COLUMN IF EXISTS contact_person_email;
ALTER TABLE suppliers DROP COLUMN IF EXISTS contact_person_mobile;
ALTER TABLE suppliers DROP COLUMN IF EXISTS contact_person_designation;

DROP TRIGGER IF EXISTS po_exchange_rate_fixed ON purchase_order_headers;
DROP FUNCTION IF EXISTS trg_po_exchange_rate_fixed();
ALTER TABLE purchase_order_headers DROP CONSTRAINT IF EXISTS chk_po_exchange_rate;
ALTER TABLE purchase_order_headers DROP COLUMN IF EXISTS exchange_rate_at;
ALTER TABLE purchase_order_headers DROP COLUMN IF EXISTS exchange_rate;

DROP TABLE IF EXISTS currency_rate_history;
DROP TABLE IF EXISTS currency_rates;

DELETE FROM schema_migrations WHERE version = '150_currency_contacts_vendors';
COMMIT;
