-- ============================================================================
-- 057_auth_security.sql — password management and two-factor authentication (p2-auth)
--
--   password_history       previous password hashes of each account, for reuse prevention
--                          (setting auth.password_history_count). Filled by a trigger on
--                          users.password_hash, so every route that sets a password (change,
--                          reset link, administrator reset, temporary password, import, the
--                          recovery CLI) records the hash it replaces.
--   password_reset_tokens  one-time password reset links an administrator creates. Only the
--                          HMAC of the token is stored; a link expires after 30 minutes and
--                          works once.
--   user_two_factor        TOTP enrolment per account. The secret is stored encrypted
--                          (AES-256-GCM, auth/two-factor-crypto.ts), never in clear.
--   user_recovery_codes    single-use recovery codes, stored hashed.
--   login_challenges       the second sign-in step: a short-lived, single-use challenge the
--                          client presents with the code.
--
-- Settings (app_settings): auth.password_history_count (5), auth.password_max_age_days
-- (0 = passwords never expire) and auth.2fa_required_roles ([] = 2FA is never forced).
-- Every statement is idempotent.
-- ============================================================================

-- Session-bound access tokens: a refresh now rotates the refresh token on the SAME session row
-- (so the access token's sid survives it). The token it replaced is kept for a short grace
-- period, so two tabs refreshing at once share the session instead of one being signed out.
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS previous_token_hash TEXT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS rotated_at TIMESTAMPTZ;
-- The session's random access key, AES-256-GCM encrypted (auth/totp.ts sealString). Every access
-- token carries the key itself (sk), so naming a live session id is not enough: session ids are
-- sequential and could be guessed by someone holding the signing secret. Every refresh of the
-- session (any tab) signs its tokens with the same key.
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS access_key_enc TEXT;
CREATE INDEX IF NOT EXISTS idx_user_sessions_previous_hash
  ON user_sessions (previous_token_hash) WHERE previous_token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS password_history (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  password_hash TEXT        NOT NULL,
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_password_history_user ON password_history (user_id, changed_at DESC);

-- Records the hash a password change replaces, and keeps the newest 24 per account.
CREATE OR REPLACE FUNCTION auth_record_password_history() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD.password_hash IS NOT NULL AND OLD.password_hash <> '' THEN
    INSERT INTO password_history (user_id, password_hash) VALUES (OLD.id, OLD.password_hash);
    DELETE FROM password_history
     WHERE user_id = OLD.id
       AND id NOT IN (SELECT id FROM password_history WHERE user_id = OLD.id ORDER BY changed_at DESC, id DESC LIMIT 24);
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_users_password_history ON users;
CREATE TRIGGER trg_users_password_history
  AFTER UPDATE OF password_hash ON users
  FOR EACH ROW
  WHEN (OLD.password_hash IS DISTINCT FROM NEW.password_hash)
  EXECUTE FUNCTION auth_record_password_history();

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash TEXT        NOT NULL UNIQUE,
  created_by BIGINT      REFERENCES users (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_open
  ON password_reset_tokens (user_id) WHERE used_at IS NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS user_two_factor (
  user_id            BIGINT      PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  method             TEXT        NOT NULL DEFAULT 'TOTP',
  secret_enc         TEXT,
  pending_secret_enc TEXT,
  enabled            BOOLEAN     NOT NULL DEFAULT FALSE,
  enrolled_at        TIMESTAMPTZ,
  last_verified_at   TIMESTAMPTZ,
  last_used_step     BIGINT,
  failed_attempts    INTEGER     NOT NULL DEFAULT 0,
  locked_until       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_two_factor_method CHECK (method IN ('TOTP')),
  CONSTRAINT chk_user_two_factor_enabled_secret CHECK (NOT enabled OR secret_enc IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  TEXT        NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_recovery_codes_user ON user_recovery_codes (user_id) WHERE used_at IS NULL;

CREATE TABLE IF NOT EXISTS login_challenges (
  id             BIGSERIAL PRIMARY KEY,
  user_id        BIGINT      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  challenge_hash TEXT        NOT NULL UNIQUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL,
  attempts       INTEGER     NOT NULL DEFAULT 0,
  used_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_login_challenges_user ON login_challenges (user_id);
CREATE INDEX IF NOT EXISTS idx_login_challenges_expiry ON login_challenges (expires_at);

INSERT INTO app_settings (key, value, description) VALUES
  ('auth.password_history_count', '5'::jsonb,
   'How many of an account''s most recent passwords (the current one included) a new password must differ from. 0 or 1 refuses only the current password.'),
  ('auth.password_max_age_days', '0'::jsonb,
   'Days after which a password expires and must be changed at the next sign-in. 0 turns expiry off.'),
  ('auth.2fa_required_roles', '[]'::jsonb,
   'Role codes (for example ["SUPER_ADMIN"]) whose users must enrol in two-factor authentication before they can use the ERP. Empty: never forced.')
ON CONFLICT (key) DO NOTHING;
