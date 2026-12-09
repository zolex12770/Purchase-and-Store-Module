-- Allow text and numeric values in grn_lines.package_count
-- (e.g. '10', '10 BOXES', '5 BUNDLES', '2 PALLETS', 'AS PER PACKING')
-- while preserving all existing numeric counts cleanly formatted.
ALTER TABLE grn_lines DROP CONSTRAINT IF EXISTS chk_grn_package_count_nonneg;

ALTER TABLE grn_lines
  ALTER COLUMN package_count TYPE TEXT
  USING CASE
    WHEN package_count IS NULL THEN NULL
    ELSE regexp_replace(regexp_replace(package_count::text, '(\.\d*?[1-9])0+$', '\1'), '\.0+$', '')
  END;
