-- ============================================================================
-- 056 — Per-user permission overrides (p2-rbac): GRANT or DENY one permission for one user,
-- always with a reason and an author. Effective rights = (active roles' permissions ∪ GRANT)
-- − DENY; a DENY always wins; a Super Admin holds everything.
--
-- Reconciled 2026-11-28 with 056_permissions_matrix_and_notifications (built in place on
-- production the same day), which sorts first and already creates user_permission_overrides
-- with override_type GRANT|RESTRICT and no reason. Whatever exists is converted to the one
-- model the application uses: effect GRANT|DENY (RESTRICT -> DENY) with a mandatory reason.
-- Written as plain, re-runnable SQL: it is correct for an empty database and for that table.
-- ============================================================================

CREATE TABLE IF NOT EXISTS user_permission_overrides (
  id            BIGSERIAL   PRIMARY KEY,
  user_id       BIGINT      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  permission_id BIGINT      NOT NULL REFERENCES permissions (id) ON DELETE CASCADE,
  effect        TEXT,
  reason        TEXT,
  created_by    BIGINT      REFERENCES users (id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, permission_id)
);

-- Columns of the one model (no-ops when the table was created just above).
ALTER TABLE user_permission_overrides ADD COLUMN IF NOT EXISTS effect TEXT;
ALTER TABLE user_permission_overrides ADD COLUMN IF NOT EXISTS reason TEXT;
-- Present only when the table came from 056_permissions_matrix_and_notifications; added here
-- (as nullable) so the conversion below reads it either way, then dropped.
ALTER TABLE user_permission_overrides ADD COLUMN IF NOT EXISTS override_type TEXT;

UPDATE user_permission_overrides
   SET effect = CASE WHEN upper(btrim(override_type)) = 'RESTRICT' THEN 'DENY' ELSE 'GRANT' END
 WHERE effect IS NULL;
UPDATE user_permission_overrides
   SET reason = 'Recorded on the 2026-11-28 user permissions screen, before a reason was required'
 WHERE reason IS NULL OR btrim(reason) = '';

-- Dropping the column also drops the GRANT/RESTRICT check that referred to it.
ALTER TABLE user_permission_overrides DROP COLUMN IF EXISTS override_type;
ALTER TABLE user_permission_overrides ALTER COLUMN effect SET NOT NULL;
ALTER TABLE user_permission_overrides ALTER COLUMN reason SET NOT NULL;
ALTER TABLE user_permission_overrides DROP CONSTRAINT IF EXISTS chk_user_permission_overrides_effect;
ALTER TABLE user_permission_overrides ADD CONSTRAINT chk_user_permission_overrides_effect CHECK (effect IN ('GRANT', 'DENY'));
ALTER TABLE user_permission_overrides DROP CONSTRAINT IF EXISTS chk_user_permission_overrides_reason;
ALTER TABLE user_permission_overrides ADD CONSTRAINT chk_user_permission_overrides_reason CHECK (length(btrim(reason)) > 0);

CREATE INDEX IF NOT EXISTS idx_user_permission_overrides_user ON user_permission_overrides (user_id);
CREATE INDEX IF NOT EXISTS idx_user_permission_overrides_permission ON user_permission_overrides (permission_id);
