-- ============================================================================
-- 035 — Idempotency keys: one answer per form submission
--
-- Additive only: one new table. No business record is touched.
--
-- A create or post that the client sends again — a double click that got
-- past the screen, the "Try again" after the 90-second client time limit
-- while the server had in fact committed, a re-send after a lost answer —
-- ran the handler twice: two purchase orders from the same indent quantity,
-- two GRNs for one delivery (only a GRN with an invoice number had a duplicate
-- check), two direct issues, two stock movements. Only the requisition issue
-- (expectedIssuedQty) and the stock count (expectedSystemQty) refused a repeat,
-- and both answered it with an error although the first had succeeded.
--
-- A client that sends the header Idempotency-Key (a UUID it makes once per form
-- submission and reuses on every retry of that submission) to a route that
-- opts in (core/idempotency.ts) gets exactly one run per key: the first request
-- runs and its status and JSON answer are kept here; a repeat with the same key
-- and the same body gets that answer again without running anything. The key
-- is the user's own: (user_id, idempotency_key) is unique, so two users never
-- share an answer. A request without the header behaves exactly as before.
--
-- state:
--   IN_PROGRESS  claimed; the first request is still running
--   DONE         it answered 2xx; status_code and response_json are replayed
--   UNCERTAIN    it saved something and then failed (or the server stopped
--                mid-request): a repeat is refused, never run again
-- A request that failed without saving anything leaves no row, so a retry with
-- the same key runs normally.
--
-- Rows live 24 hours: the maintenance check (backup-scheduler.ts) deletes older
-- ones. Not in the backup (db/restore.ts BACKUP_TABLES): they are answers in
-- flight, not records, and a restore must not replay answers naming documents
-- the restored data may not hold. ON DELETE CASCADE lets a restore (which
-- deletes every user first) and a user's hard delete clear them.
-- ============================================================================

CREATE TABLE IF NOT EXISTS idempotency_keys (
  id               BIGSERIAL    PRIMARY KEY,
  user_id          BIGINT       NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  idempotency_key  TEXT         NOT NULL,
  method           TEXT         NOT NULL,
  route_path       TEXT         NOT NULL,
  body_hash        TEXT         NOT NULL,
  state            TEXT         NOT NULL DEFAULT 'IN_PROGRESS',
  status_code      INTEGER,
  response_json    JSONB,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ,
  CONSTRAINT uq_idempotency_keys_user_key UNIQUE (user_id, idempotency_key),
  CONSTRAINT chk_idempotency_keys_state CHECK (state IN ('IN_PROGRESS', 'DONE', 'UNCERTAIN'))
);

-- The 24-hour purge reads by age.
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created ON idempotency_keys (created_at);
