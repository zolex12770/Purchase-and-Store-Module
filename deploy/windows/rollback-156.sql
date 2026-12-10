-- Rollback for migration 156_urs_require_source.sql
BEGIN;
ALTER TABLE items DROP COLUMN IF EXISTS urs_require_source;
COMMIT;
