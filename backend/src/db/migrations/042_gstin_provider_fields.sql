-- 042_gstin_provider_fields.sql: fields that GSTIN providers return (or the portal shows) which
-- the register could not keep, and the provider's request id. Nullable additions only: existing
-- rows keep every value, and a build without this migration ignores the columns.
--   core_business_activity  "Nature of Core Business Activity" (portal; entered by a person today)
--   einvoice_status         e-invoice enabled: YES / NO, as returned (GSTN einvoiceStatus)
--   filing_frequency        return filing frequency, as returned (ClearTax filingFreq)
--   gst_last_updated        when the GST system last updated the registration (GSTN lstupdt)
--   source_reference        the provider's request id of the fetch the record was saved from

ALTER TABLE gstin_lookup_records ADD COLUMN IF NOT EXISTS core_business_activity TEXT;
ALTER TABLE gstin_lookup_records ADD COLUMN IF NOT EXISTS einvoice_status VARCHAR(20);
ALTER TABLE gstin_lookup_records ADD COLUMN IF NOT EXISTS filing_frequency VARCHAR(40);
ALTER TABLE gstin_lookup_records ADD COLUMN IF NOT EXISTS gst_last_updated DATE;
ALTER TABLE gstin_lookup_records ADD COLUMN IF NOT EXISTS source_reference VARCHAR(120);
