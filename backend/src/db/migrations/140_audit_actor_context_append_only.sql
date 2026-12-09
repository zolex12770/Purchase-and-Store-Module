-- ============================================================================
-- 140 — Audit history: who acted in which role and department, and append-only
--       (owner directive 2026-12-04, item 4 "complete user activity and audit history").
--
-- 1. actor_roles / actor_department: stamped on every new audit row from the acting
--    user's roles and department AT THE TIME of the action (a later role or department
--    change does not rewrite history). Filled by a BEFORE INSERT trigger, so every one
--    of the existing audit writers (core/audit.ts and the SQL inserts) records them
--    without a code change. Rows written before this migration keep NULL (unknown then).
-- 2. audit_logs is append-only: UPDATE, DELETE and TRUNCATE are refused. Exceptions:
--    * a backup restore (db/restore.ts), which replaces the whole database inside one
--      transaction with zolex.history_restore = 'on' (the switch migration 069 gave
--      Document History); purify's opt-in audit purge sets it too;
--    * removing a user sets actor_user_id to NULL (ON DELETE SET NULL); the row keeps the
--      actor's name and employee id, and nothing else in it may change.
-- ============================================================================

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_roles TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_department TEXT;

CREATE OR REPLACE FUNCTION audit_logs_stamp_actor() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF zolex_history_maintenance() OR NEW.actor_user_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.actor_roles IS NULL THEN
    SELECT string_agg(r.name, ', ' ORDER BY r.name) INTO NEW.actor_roles
      FROM user_roles ur JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = NEW.actor_user_id;
  END IF;
  IF NEW.actor_department IS NULL THEN
    SELECT l.name INTO NEW.actor_department
      FROM users u JOIN lookups l ON l.id = u.department_id
     WHERE u.id = NEW.actor_user_id;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION audit_logs_append_only() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF zolex_history_maintenance() THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.actor_user_id IS NULL AND OLD.actor_user_id IS NOT NULL
     AND (to_jsonb(NEW) - 'actor_user_id') = (to_jsonb(OLD) - 'actor_user_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The audit history is permanent: % of audit records is not allowed.', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

DROP TRIGGER IF EXISTS trg_audit_logs_stamp_actor ON audit_logs;
CREATE TRIGGER trg_audit_logs_stamp_actor
  BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_logs_stamp_actor();

DROP TRIGGER IF EXISTS trg_audit_logs_append_only ON audit_logs;
CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_logs_append_only();

DROP TRIGGER IF EXISTS trg_audit_logs_no_truncate ON audit_logs;
CREATE TRIGGER trg_audit_logs_no_truncate
  BEFORE TRUNCATE ON audit_logs FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_append_only();

CREATE INDEX IF NOT EXISTS idx_audit_entity_label ON audit_logs (entity_label);
