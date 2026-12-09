-- Backfills lookups.parent_id for SUB_MAIN_GROUP lookups whose existing Item Master
-- records unambiguously belong to a single MAIN_GROUP, while leaving multi-parent
-- sub-groups (shared across 2+ main groups) with parent_id = NULL so every main
-- group continues to see them cleanly without hiding any relationship.
--
-- Reversible via deploy/windows/rollback-154.sql using sub_main_group_parent_backfill_log.

CREATE TABLE IF NOT EXISTS sub_main_group_parent_backfill_log (
  lookup_id     BIGINT PRIMARY KEY,
  old_parent_id BIGINT,
  new_parent_id BIGINT NOT NULL,
  backfilled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

WITH unambiguous AS (
  SELECT i.sub_main_group_id AS lookup_id,
         MIN(i.main_group_id) AS main_group_id
    FROM items i
    JOIN lookups l ON l.id = i.sub_main_group_id
   WHERE i.deleted_at IS NULL
     AND i.main_group_id IS NOT NULL
     AND i.sub_main_group_id IS NOT NULL
     AND l.category = 'SUB_MAIN_GROUP'
     AND l.deleted_at IS NULL
     AND l.parent_id IS NULL
   GROUP BY i.sub_main_group_id
  HAVING COUNT(DISTINCT i.main_group_id) = 1
),
recorded AS (
  INSERT INTO sub_main_group_parent_backfill_log (lookup_id, old_parent_id, new_parent_id)
  SELECT u.lookup_id, NULL::bigint, u.main_group_id
    FROM unambiguous u
  ON CONFLICT (lookup_id) DO NOTHING
  RETURNING lookup_id, new_parent_id
)
UPDATE lookups l
   SET parent_id = r.new_parent_id,
       updated_at = now()
  FROM recorded r
 WHERE l.id = r.lookup_id
   AND l.parent_id IS NULL;
