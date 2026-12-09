-- ============================================================================
-- Rollback for migration 154_sub_main_group_parent_backfill.sql
-- Restores lookups.parent_id for rows backfilled by migration 154 and drops
-- the backfill log table without altering any items or other lookups.
-- ============================================================================

BEGIN;

UPDATE lookups l
   SET parent_id = b.old_parent_id,
       updated_at = now()
  FROM sub_main_group_parent_backfill_log b
 WHERE l.id = b.lookup_id
   AND l.parent_id IS NOT DISTINCT FROM b.new_parent_id;

DROP TABLE IF EXISTS sub_main_group_parent_backfill_log;

DELETE FROM schema_migrations WHERE version = '154_sub_main_group_parent_backfill';

COMMIT;
