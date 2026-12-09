-- ============================================================================
-- 064 — Google replica: sheet rows Google refused, kept for retry
--
-- A drain sends every changed row of every tab as one batched write. Before this
-- migration, one row Google refused (a cell over its 50,000-character limit, say)
-- failed that whole batch on every tick, and the replica made no progress at all
-- — a poison message. The drain now isolates such a row, writes the others, and
-- parks the refused row HERE with Google's own error text, where the replica
-- panel lists it with a Retry action. Nothing is lost: a parked row is re-rendered
-- from SQL when it is retried, and a successful write removes it.
--
-- Bookkeeping only (like google_db_rows): no business transaction reads or writes
-- it, and it is not part of a backup. Additive and idempotent.
-- ============================================================================

CREATE TABLE IF NOT EXISTS google_db_failed_rows (
  sheet_name      TEXT        NOT NULL,
  row_key         TEXT        NOT NULL,
  error           TEXT        NOT NULL,
  attempts        INTEGER     NOT NULL DEFAULT 1,
  first_failed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_failed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (sheet_name, row_key)
);

CREATE INDEX IF NOT EXISTS idx_google_db_failed_rows_retry
  ON google_db_failed_rows (last_failed_at);

-- ============================================================================
-- 064 (cont.) — A sign-in is not a business change
--
-- Measured on production 29-Nov 11:05 IST: right after full export #100 left
-- every tab equal to SQL, one sign-in (users.last_login_at) enqueued a `users`
-- change; that user is the requester/HOD of more than 200 requisitions, so the
-- drain's fan-out guard handed Requisition and History & Audit to a background
-- export, which CLEARED both tabs and rewrote them from SQL.
--
-- None of the columns below appears on any tab (views/masters.ts builds User
-- Master without them by construction, and every other tab shows only a user's
-- name / code), so an UPDATE that changes only them cannot change any sheet row.
-- They are written by sign-in, failed sign-in, lockout and password changes.
--
-- Identical to 019's function except for that list: `updated_at`/`updated_by`
-- are still ignored on every table, everything else still enqueues, and the key,
-- operation and source are built exactly as before. CREATE OR REPLACE keeps the
-- existing triggers bound to it, so nothing else changes.
-- ============================================================================

CREATE OR REPLACE FUNCTION google_db_enqueue() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  rec      jsonb;
  key_text text := '';
  col      text;
  first    boolean := TRUE;
  ignored  text[] := ARRAY['updated_at', 'updated_by'];
BEGIN
  -- An UPDATE whose only difference is bookkeeping is not a business change.
  -- `updated_at` and `updated_by` are ignored on every table (019). On `users`
  -- the sign-in / lockout / password bookkeeping is ignored as well: no tab shows
  -- it. Everything else still enqueues — `live_stock_qty` in particular is
  -- business data shown on Item Master, so a stock movement is a change even
  -- though no human typed it.
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'users' THEN
      ignored := ignored || ARRAY[
        'last_login_at', 'failed_login_count', 'locked_until',
        'password_hash', 'password_changed_at', 'must_change_password'
      ];
    END IF;
    IF (to_jsonb(OLD) - ignored) = (to_jsonb(NEW) - ignored) THEN
      RETURN NULL;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN rec := to_jsonb(OLD); ELSE rec := to_jsonb(NEW); END IF;

  FOREACH col IN ARRAY TG_ARGV LOOP
    IF NOT first THEN key_text := key_text || chr(31); END IF;
    key_text := key_text || COALESCE(rec ->> col, '');
    first := FALSE;
  END LOOP;

  INSERT INTO google_db_outbox (table_name, row_key, operation, source)
  VALUES (
    TG_TABLE_NAME,
    key_text,
    CASE WHEN TG_OP = 'DELETE' THEN 'DELETE' ELSE 'UPSERT' END,
    COALESCE(NULLIF(current_setting('zolex.sync_source', TRUE), ''), 'SQL')
  )
  ON CONFLICT (table_name, row_key) WHERE processed_at IS NULL DO NOTHING;

  RETURN NULL;
END $fn$;
