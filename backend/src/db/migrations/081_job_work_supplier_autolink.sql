-- Migration 081: Auto-link Job Work outward records to exact unique VERIFIED Supplier Master entries.
-- Fixes historical sheet-imported rows (such as RATNACHINTAMANI METALLOYS PVT. LTD / PVT. LTD.)
-- whose vendor name matches an active VERIFIED MASTER supplier (direct or via verified merge)
-- so Annexure-II and Delivery Challan documents print without manual re-linking.

WITH resolved AS (
  SELECT s.id,
         rtrim(supplier_name_key(s.supplier_name), '.') AS norm_key
    FROM suppliers s
   WHERE s.deleted_at IS NULL
     AND s.origin = 'MASTER'
     AND s.verification_status = 'VERIFIED'
     AND s.merged_into_supplier_id IS NULL
  UNION ALL
  SELECT m.id,
         rtrim(supplier_name_key(s.supplier_name), '.') AS norm_key
    FROM suppliers s
    JOIN suppliers m ON m.id = s.merged_into_supplier_id
   WHERE s.deleted_at IS NULL
     AND s.merged_into_supplier_id IS NOT NULL
     AND m.deleted_at IS NULL
     AND m.origin = 'MASTER'
     AND m.verification_status = 'VERIFIED'
     AND m.merged_into_supplier_id IS NULL
),
uniq AS (
  SELECT norm_key, MIN(id) AS supplier_id
    FROM resolved
   WHERE norm_key <> ''
   GROUP BY norm_key
  HAVING COUNT(DISTINCT id) = 1
)
UPDATE jw_conversion_outward o
   SET supplier_id = u.supplier_id,
       supplier_link_method = 'EXACT_NAME',
       updated_at = NOW()
  FROM uniq u
 WHERE o.supplier_id IS NULL
   AND rtrim(supplier_name_key(o.vendor_name), '.') = u.norm_key;

WITH resolved AS (
  SELECT s.id,
         rtrim(supplier_name_key(s.supplier_name), '.') AS norm_key
    FROM suppliers s
   WHERE s.deleted_at IS NULL
     AND s.origin = 'MASTER'
     AND s.verification_status = 'VERIFIED'
     AND s.merged_into_supplier_id IS NULL
  UNION ALL
  SELECT m.id,
         rtrim(supplier_name_key(s.supplier_name), '.') AS norm_key
    FROM suppliers s
    JOIN suppliers m ON m.id = s.merged_into_supplier_id
   WHERE s.deleted_at IS NULL
     AND s.merged_into_supplier_id IS NOT NULL
     AND m.deleted_at IS NULL
     AND m.origin = 'MASTER'
     AND m.verification_status = 'VERIFIED'
     AND m.merged_into_supplier_id IS NULL
),
uniq AS (
  SELECT norm_key, MIN(id) AS supplier_id
    FROM resolved
   WHERE norm_key <> ''
   GROUP BY norm_key
  HAVING COUNT(DISTINCT id) = 1
)
UPDATE jw_fms_outward o
   SET supplier_id = u.supplier_id,
       supplier_link_method = 'EXACT_NAME',
       updated_at = NOW()
  FROM uniq u
 WHERE o.supplier_id IS NULL
   AND rtrim(supplier_name_key(o.vendor_name), '.') = u.norm_key;

WITH resolved AS (
  SELECT s.id,
         rtrim(supplier_name_key(s.supplier_name), '.') AS norm_key
    FROM suppliers s
   WHERE s.deleted_at IS NULL
     AND s.origin = 'MASTER'
     AND s.verification_status = 'VERIFIED'
     AND s.merged_into_supplier_id IS NULL
  UNION ALL
  SELECT m.id,
         rtrim(supplier_name_key(s.supplier_name), '.') AS norm_key
    FROM suppliers s
    JOIN suppliers m ON m.id = s.merged_into_supplier_id
   WHERE s.deleted_at IS NULL
     AND s.merged_into_supplier_id IS NOT NULL
     AND m.deleted_at IS NULL
     AND m.origin = 'MASTER'
     AND m.verification_status = 'VERIFIED'
     AND m.merged_into_supplier_id IS NULL
),
uniq AS (
  SELECT norm_key, MIN(id) AS supplier_id
    FROM resolved
   WHERE norm_key <> ''
   GROUP BY norm_key
  HAVING COUNT(DISTINCT id) = 1
)
UPDATE jw_gate_pass_outward o
   SET supplier_id = u.supplier_id,
       supplier_link_method = 'EXACT_NAME',
       updated_at = NOW()
  FROM uniq u
 WHERE o.supplier_id IS NULL
   AND rtrim(supplier_name_key(o.supplier_name), '.') = u.norm_key;
