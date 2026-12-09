-- ROLLBACK of migration 147 (amend after approval: indent.adjust / po.adjust / grn.adjust, voided GRN lines).
-- Run ONLY on purpose, with the backend stopped (pm2 stop zolex-purchase-backend), on a database at schema 147, as ONE
-- transaction:  node deploy/windows/run-sql-file.mjs <data folder> deploy/windows/rollback-147.sql
-- then roll the backend back to its previous build (deploy/windows/rollback-backend.ps1) before starting it again.
-- REFUSES (and changes nothing) while any GRN line is voided: the old CHECK (grn_qty > 0) cannot hold such a line.
-- Amendments already saved stay as they are (they are ordinary edits of the documents); only the rights go.
BEGIN;
DO $$
DECLARE n INTEGER;
BEGIN
  SELECT count(*) INTO n FROM grn_lines WHERE voided_at IS NOT NULL;
  IF n > 0 THEN
    RAISE EXCEPTION 'rollback-147 refused: % GRN line(s) were removed by an amendment (voided_at set). Restore the pre-147 data copy instead.', n;
  END IF;
END $$;

DELETE FROM role_permissions
 WHERE permission_id IN (SELECT id FROM permissions WHERE code IN ('indent.adjust', 'po.adjust', 'grn.adjust'));
DELETE FROM user_permission_overrides
 WHERE permission_id IN (SELECT id FROM permissions WHERE code IN ('indent.adjust', 'po.adjust', 'grn.adjust'));
DELETE FROM permissions WHERE code IN ('indent.adjust', 'po.adjust', 'grn.adjust');

DROP INDEX IF EXISTS ix_grn_lines_voided;
ALTER TABLE grn_lines DROP CONSTRAINT IF EXISTS chk_grn_line_void;
ALTER TABLE grn_lines DROP CONSTRAINT IF EXISTS chk_grn_qty;
ALTER TABLE grn_lines ADD CONSTRAINT chk_grn_qty CHECK (grn_qty > 0);
ALTER TABLE grn_lines DROP COLUMN IF EXISTS void_reason;
ALTER TABLE grn_lines DROP COLUMN IF EXISTS voided_by;
ALTER TABLE grn_lines DROP COLUMN IF EXISTS voided_at;

DELETE FROM schema_migrations WHERE version = '147_document_amend';
COMMIT;
