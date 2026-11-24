-- ============================================================================
-- 051 — Table layouts saved per signed-in user (Release 2, package WP-COLS)
--
-- Every list and item-line table can be customised: columns shown or hidden, their order,
-- their widths and the row density. Until now DataTable kept that in the browser's
-- localStorage (zx.cols.* / zx.widths.* / zx.density.*): per PC, not per user, so on a shared
-- office PC one user's layout followed the next, and a new PC or a cleared browser lost it.
--
--   user_table_preferences: one row per (user, table key). `prefs` is the layout document the
--   client writes ({ v: 1, order, hidden, widths, density }); the API validates it strictly and
--   only ever reads or writes the signed-in user's own rows (modules/me/routes.ts).
--
-- UI state, not business data: not audited, not in backups (db/restore.ts NOT_BACKED_UP; a
-- restore's DELETE FROM users removes the rows through the cascade, and tables fall back to their
-- default layout), not mirrored to Google Sheets. Nothing existing changes.
-- ============================================================================

CREATE TABLE IF NOT EXISTS user_table_preferences (
  user_id    BIGINT      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  table_key  TEXT        NOT NULL CHECK (table_key ~ '^[a-z0-9][a-z0-9._-]{0,79}$'),
  prefs      JSONB       NOT NULL CHECK (jsonb_typeof(prefs) = 'object' AND octet_length(prefs::text) <= 16384),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, table_key)
);
