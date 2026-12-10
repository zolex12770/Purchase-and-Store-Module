-- Migration 156:
--   Track whether Item Master `urs_require` (Column V) was set explicitly via ERP UI ('MANUAL')
--   or synced from Google Sheet ('SHEET'), so background sheet syncs with a blank or stale Col V
--   never flip an ERP-enabled `urs_require = TRUE` back to FALSE.
--
-- Reversible rollback:
--   ALTER TABLE items DROP COLUMN IF EXISTS urs_require_source;

ALTER TABLE items ADD COLUMN IF NOT EXISTS urs_require_source TEXT;

UPDATE items
   SET urs_require_source = 'MANUAL'
 WHERE urs_require = TRUE AND urs_require_source IS NULL;
