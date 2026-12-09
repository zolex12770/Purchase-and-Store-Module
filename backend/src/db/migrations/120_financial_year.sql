-- 120_financial_year.sql
-- Indian financial year (1 April - 31 March, label 'YYYY-YY') of Indent / PO / GRN headers.
-- The company's registers restart their numbers every 1 April, so a document number is unique
-- per (financial_year, number), not globally: Z/RM/00275 of 26-Feb-2026 (FY 2025-26) and
-- Z/RM/00275 of 13-Nov-2026 (FY 2026-27) are two different purchase orders.
-- Design: scratchpad ref/fy-design.md (lead, 3-Dec-2026), section 1.
--
-- * plain column filled at INSERT from the document date by a BEFORE INSERT trigger when the
--   writer does not give it, and CHECK (financial_year = FY of the document date): a date edit
--   across 1 April is refused (the number belongs to its year's register);
-- * the global UNIQUE (number) becomes UNIQUE (financial_year, number);
-- * permanent counters in document_sequences become per FY (period_key '<prefix>|<FY>');
-- * tombstones of permanently deleted documents carry the FY (NULL = written before 120 = any FY).
-- Backward compatible: numbers, ids and every existing relationship are unchanged; only the 27
-- indents and 23 POs dated before 1-Apr-2026 (3-Dec data) get a value other than the default.

CREATE OR REPLACE FUNCTION zolex_fy_label(d date) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $fn$
  SELECT s::text || '-' || lpad(((s + 1) % 100)::text, 2, '0')
    FROM (SELECT extract(year FROM d)::int - CASE WHEN extract(month FROM d) < 4 THEN 1 ELSE 0 END AS s) x
$fn$;

CREATE OR REPLACE FUNCTION zolex_fy_start(fy text) RETURNS date
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $fn$ SELECT make_date(substring(fy FROM 1 FOR 4)::int, 4, 1) $fn$;

CREATE OR REPLACE FUNCTION zolex_fy_end(fy text) RETURNS date
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $fn$ SELECT make_date(substring(fy FROM 1 FOR 4)::int + 1, 3, 31) $fn$;

-- BEFORE INSERT: a writer that does not name the FY gets the FY of the document date
-- (TG_ARGV[0] = the date column).
CREATE OR REPLACE FUNCTION zolex_doc_fy_fill() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.financial_year IS NULL THEN
    NEW.financial_year := zolex_fy_label((to_jsonb(NEW) ->> TG_ARGV[0])::date);
  END IF;
  RETURN NEW;
END $fn$;

-- A constant default adds the column without rewriting the table and without firing any row
-- trigger (replica outbox 017/019, document history 069, FMS write-back 105) for the existing
-- rows; only rows of another FY are UPDATEd below.
ALTER TABLE purchase_indent_headers ADD COLUMN IF NOT EXISTS financial_year TEXT NOT NULL DEFAULT '2026-27';
ALTER TABLE purchase_order_headers  ADD COLUMN IF NOT EXISTS financial_year TEXT NOT NULL DEFAULT '2026-27';
ALTER TABLE grn_headers             ADD COLUMN IF NOT EXISTS financial_year TEXT NOT NULL DEFAULT '2026-27';
ALTER TABLE purchase_indent_headers ALTER COLUMN financial_year DROP DEFAULT;
ALTER TABLE purchase_order_headers  ALTER COLUMN financial_year DROP DEFAULT;
ALTER TABLE grn_headers             ALTER COLUMN financial_year DROP DEFAULT;

-- 069: the history triggers skip this backfill (it is not a business edit). financial_year is
-- not a column the FMS write-back trigger (105) watches, so nothing is queued for the sheets.
SET LOCAL zolex.history_restore = 'on';
UPDATE purchase_indent_headers SET financial_year = zolex_fy_label(indent_date)
 WHERE financial_year IS DISTINCT FROM zolex_fy_label(indent_date);
UPDATE purchase_order_headers SET financial_year = zolex_fy_label(po_date)
 WHERE financial_year IS DISTINCT FROM zolex_fy_label(po_date);
UPDATE grn_headers SET financial_year = zolex_fy_label(grn_date)
 WHERE financial_year IS DISTINCT FROM zolex_fy_label(grn_date);
SET LOCAL zolex.history_restore = '';

DROP TRIGGER IF EXISTS trg_indent_fy ON purchase_indent_headers;
CREATE TRIGGER trg_indent_fy BEFORE INSERT ON purchase_indent_headers
  FOR EACH ROW EXECUTE FUNCTION zolex_doc_fy_fill('indent_date');
DROP TRIGGER IF EXISTS trg_po_fy ON purchase_order_headers;
CREATE TRIGGER trg_po_fy BEFORE INSERT ON purchase_order_headers
  FOR EACH ROW EXECUTE FUNCTION zolex_doc_fy_fill('po_date');
DROP TRIGGER IF EXISTS trg_grn_fy ON grn_headers;
CREATE TRIGGER trg_grn_fy BEFORE INSERT ON grn_headers
  FOR EACH ROW EXECUTE FUNCTION zolex_doc_fy_fill('grn_date');

ALTER TABLE purchase_indent_headers DROP CONSTRAINT IF EXISTS chk_indent_fy;
ALTER TABLE purchase_indent_headers ADD CONSTRAINT chk_indent_fy CHECK (financial_year = zolex_fy_label(indent_date));
ALTER TABLE purchase_order_headers  DROP CONSTRAINT IF EXISTS chk_po_fy;
ALTER TABLE purchase_order_headers  ADD CONSTRAINT chk_po_fy CHECK (financial_year = zolex_fy_label(po_date));
ALTER TABLE grn_headers             DROP CONSTRAINT IF EXISTS chk_grn_fy;
ALTER TABLE grn_headers             ADD CONSTRAINT chk_grn_fy CHECK (financial_year = zolex_fy_label(grn_date));

-- The global UNIQUE (003: uq_indent_no / uq_po_no / uq_grn_no) becomes UNIQUE per FY.
ALTER TABLE purchase_indent_headers DROP CONSTRAINT IF EXISTS uq_indent_no;
ALTER TABLE purchase_indent_headers DROP CONSTRAINT IF EXISTS uq_indent_fy_no;
ALTER TABLE purchase_indent_headers ADD CONSTRAINT uq_indent_fy_no UNIQUE (financial_year, indent_no);
ALTER TABLE purchase_order_headers  DROP CONSTRAINT IF EXISTS uq_po_no;
ALTER TABLE purchase_order_headers  DROP CONSTRAINT IF EXISTS uq_po_fy_no;
ALTER TABLE purchase_order_headers  ADD CONSTRAINT uq_po_fy_no UNIQUE (financial_year, po_no);
ALTER TABLE grn_headers             DROP CONSTRAINT IF EXISTS uq_grn_no;
ALTER TABLE grn_headers             DROP CONSTRAINT IF EXISTS uq_grn_fy_no;
ALTER TABLE grn_headers             ADD CONSTRAINT uq_grn_fy_no UNIQUE (financial_year, grn_no);
-- Number-only lookups (search by number, sheet matching) lost the index the old UNIQUE gave them.
CREATE INDEX IF NOT EXISTS idx_indent_no    ON purchase_indent_headers (indent_no);
CREATE INDEX IF NOT EXISTS idx_po_no        ON purchase_order_headers (po_no);
CREATE INDEX IF NOT EXISTS idx_grn_no_upper ON grn_headers (upper(grn_no));
CREATE INDEX IF NOT EXISTS idx_indent_fy_no_norm ON purchase_indent_headers (financial_year, upper(btrim(indent_no)));
CREATE INDEX IF NOT EXISTS idx_po_fy_no_norm     ON purchase_order_headers (financial_year, upper(btrim(po_no)));
CREATE INDEX IF NOT EXISTS idx_grn_fy_no_norm    ON grn_headers (financial_year, upper(btrim(grn_no)));

-- Permanent-series counters become per FY: period_key '<prefix>' -> '<prefix>|<FY>'. The current
-- FY's counter starts above the highest number of THAT FY; the old counter is kept as a floor only
-- when the series has no document of an older FY (ZI/RM/ next 280 had been pushed up by FY 2025-26
-- numbers). Daily series (period_key = YYYYMMDD) are untouched. Idempotent: old rows are removed.
WITH cur AS (SELECT zolex_fy_label((now() AT TIME ZONE 'Asia/Kolkata')::date) AS fy),
perm AS (
  SELECT s.doc_type, s.prefix, s.padding, s.next_value FROM document_sequences s
   WHERE s.doc_type IN ('INDENT', 'PO', 'GRN') AND s.period_key = s.prefix AND s.period_key !~ '^[0-9]{8}$'),
nums AS (
  SELECT 'INDENT'::text AS doc_type, upper(btrim(indent_no)) AS no, financial_year FROM purchase_indent_headers
  UNION ALL SELECT 'PO', upper(btrim(po_no)), financial_year FROM purchase_order_headers
  UNION ALL SELECT 'GRN', upper(btrim(grn_no)), financial_year FROM grn_headers),
agg AS (
  SELECT p.doc_type, p.prefix, p.padding, p.next_value,
         COALESCE(MAX(CASE WHEN n.financial_year = (SELECT fy FROM cur)
                           THEN CAST(substring(n.no FROM length(p.prefix) + 1) AS NUMERIC) END), 0) AS max_cur,
         COALESCE(bool_or(n.financial_year < (SELECT fy FROM cur)), FALSE) AS has_older
    FROM perm p
    LEFT JOIN nums n ON n.doc_type = p.doc_type AND left(n.no, length(p.prefix)) = upper(p.prefix)
                    AND substring(n.no FROM length(p.prefix) + 1) ~ '^[0-9]+$'
   GROUP BY p.doc_type, p.prefix, p.padding, p.next_value)
INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value)
SELECT a.doc_type, a.prefix || '|' || (SELECT fy FROM cur), a.prefix, a.padding,
       GREATEST(a.max_cur::int + 1, CASE WHEN a.has_older THEN 1 ELSE a.next_value END)
  FROM agg a
ON CONFLICT (doc_type, period_key) DO NOTHING;
DELETE FROM document_sequences s
 WHERE s.doc_type IN ('INDENT', 'PO', 'GRN') AND s.period_key = s.prefix AND s.period_key !~ '^[0-9]{8}$';

-- Tombstones (108) are per FY. NULL = any FY.
ALTER TABLE IF EXISTS deleted_document_tombstones ADD COLUMN IF NOT EXISTS financial_year TEXT;
-- Tombstones written before this migration take the FY of the deleted header, read from the full snapshot the
-- permanent delete stored in its audit row (audit_logs.before_data.tables.<header table>[0].<date column>; a DATE
-- was serialised by JSON as a UTC instant, e.g. 2026-03-31T18:30:00.000Z = 1-Apr-2026 IST, hence the IST
-- conversion). Without a readable snapshot a tombstone stays NULL (any FY), as before. On the 3-Dec data this scopes
-- the 10 genuine sheet indents deleted with allow_reimport = FALSE (ZI/SS/1126 ...) to their own FY, so a later
-- year's document with the same number is not skipped by the importer.
UPDATE deleted_document_tombstones t
   SET financial_year = zolex_fy_label((s.d::timestamptz AT TIME ZONE 'Asia/Kolkata')::date)
  FROM (
    SELECT t2.id,
           a.before_data -> 'tables'
             -> (CASE t2.doc_type WHEN 'INDENT' THEN 'purchase_indent_headers'
                                  WHEN 'PO' THEN 'purchase_order_headers'
                                  ELSE 'grn_headers' END)
             -> 0
             ->> (CASE t2.doc_type WHEN 'INDENT' THEN 'indent_date' WHEN 'PO' THEN 'po_date' ELSE 'grn_date' END) AS d
      FROM deleted_document_tombstones t2
      JOIN audit_logs a ON a.id = t2.audit_log_id
     WHERE t2.financial_year IS NULL AND t2.doc_type IN ('INDENT', 'PO', 'GRN')
  ) s
 WHERE s.id = t.id AND s.d ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}';
-- Fallback for snapshots written before the audit fix of this release (core/audit.ts stored every Date as {}, so the
-- snapshots of the 3-Dec deletes have no date): a tombstone whose series (number without its trailing digits, e.g.
-- 'ZI/SS/') has live documents in exactly ONE financial year, which is also the FY the tombstone was written in, takes
-- that FY. A series with documents in several FYs (RM on 3-Dec) or with no live document left stays NULL (any FY).
UPDATE deleted_document_tombstones t
   SET financial_year = s.fy
  FROM (
    SELECT t2.id, MIN(h.financial_year) AS fy
      FROM deleted_document_tombstones t2
      JOIN (
        SELECT 'INDENT'::text AS doc_type, upper(btrim(indent_no)) AS no, financial_year FROM purchase_indent_headers
        UNION ALL SELECT 'PO', upper(btrim(po_no)), financial_year FROM purchase_order_headers
        UNION ALL SELECT 'GRN', upper(btrim(grn_no)), financial_year FROM grn_headers
      ) h ON h.doc_type = t2.doc_type
         AND regexp_replace(h.no, '[0-9]+$', '') = regexp_replace(t2.doc_no_norm, '[0-9]+$', '')
     WHERE t2.financial_year IS NULL AND t2.doc_type IN ('INDENT', 'PO', 'GRN')
     GROUP BY t2.id, t2.deleted_at
    HAVING COUNT(DISTINCT h.financial_year) = 1
       AND MIN(h.financial_year) = zolex_fy_label((t2.deleted_at AT TIME ZONE 'Asia/Kolkata')::date)
  ) s
 WHERE s.id = t.id;
