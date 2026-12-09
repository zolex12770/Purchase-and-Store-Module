-- ============================================================================
-- 056_permissions_matrix_and_notifications.sql
-- Supports:
-- 1. Granular User-wise Permission Overrides (Direct Grants & Restrictions)
-- 2. Enterprise Persistent Notifications System with Category, Severity & Read State
-- ============================================================================

-- 1. User Permission Overrides (SRS §17, §18)
CREATE TABLE IF NOT EXISTS user_permission_overrides (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  permission_id BIGINT      NOT NULL REFERENCES permissions (id) ON DELETE CASCADE,
  override_type TEXT        NOT NULL CHECK (override_type IN ('GRANT', 'RESTRICT')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by    BIGINT      REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE (user_id, permission_id)
);

CREATE INDEX IF NOT EXISTS idx_user_perm_overrides_user ON user_permission_overrides (user_id);
CREATE INDEX IF NOT EXISTS idx_user_perm_overrides_perm ON user_permission_overrides (permission_id);

-- 2. Notifications System (Requirement 7.8)
CREATE TABLE IF NOT EXISTS notifications (
  id             BIGSERIAL PRIMARY KEY,
  category       TEXT        NOT NULL DEFAULT 'PURCHASE', -- PURCHASE, STORE, JOB_WORK, QC, SECURITY, SYSTEM
  severity       TEXT        NOT NULL DEFAULT 'INFO',     -- INFO, WARNING, URGENT, CRITICAL
  title          TEXT        NOT NULL,
  message        TEXT        NOT NULL,
  link           TEXT,
  entity_type    TEXT,
  entity_id      TEXT,
  target_role    TEXT,
  target_user_id BIGINT      REFERENCES users (id) ON DELETE CASCADE,
  is_read        BOOLEAN     NOT NULL DEFAULT FALSE,
  read_at        TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications (target_user_id, is_read, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_category ON notifications (category);
