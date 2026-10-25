-- 043_gstin_taxpayer_type_text.sql: the taxpayer type as long as the GST system writes it.
-- Non-resident registrations come back as "Non-Resident Online Services Provider and/or
-- Non-Resident Online Money Gaming Supplier" (86 characters), which VARCHAR(50) could not hold.
-- VARCHAR -> TEXT keeps every row as it is (no rewrite, no data change), and a build without this
-- migration reads the column the same way.

ALTER TABLE gstin_lookup_records ALTER COLUMN taxpayer_type TYPE TEXT;
