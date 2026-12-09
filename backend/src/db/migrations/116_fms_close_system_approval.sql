-- ============================================================================
-- 116 - System default approval authority for Purchase FMS CLOSE (owner directive 3-Dec-2026)
--
-- A line the owner closed in Purchase FMS (column BE = CLOSE) counts as HOD-approved. No user made
-- that decision, so it is recorded with NO user and the authority SYSTEM_DEFAULT (never a fake HOD):
--   purchase_indent_lines.approval_authority  may be SYSTEM_DEFAULT
--   indent_approvals.authority                may be SYSTEM_DEFAULT
-- The existing value lists are extended in place (read from the catalogue), so values another
-- migration added are kept. No row is changed. Idempotent.
-- ============================================================================
DO $$
DECLARE
  c RECORD;
  def TEXT;
BEGIN
  FOR c IN
    SELECT con.oid, con.conname, rel.relname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
     WHERE (rel.relname = 'purchase_indent_lines' AND con.conname = 'chk_indent_line_approval_authority')
        OR (rel.relname = 'indent_approvals' AND con.conname = 'chk_indent_approval_authority')
  LOOP
    def := pg_get_constraintdef(c.oid);
    IF position('SYSTEM_DEFAULT' IN def) = 0 AND position(']' IN def) > 0 THEN
      def := regexp_replace(def, '\]', ', ''SYSTEM_DEFAULT''::text]');
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', c.relname, c.conname);
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I %s', c.relname, c.conname, def);
    END IF;
  END LOOP;
END $$;
