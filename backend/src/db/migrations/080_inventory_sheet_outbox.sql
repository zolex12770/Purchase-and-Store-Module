-- ============================================================================
-- 080 — ERP stock movements written to the five inventory workbooks.
--
-- Owner, 2-Dec-2026: "whatever is issued or whatever GRN is made, its live stock must be updated in
-- all Google Sheets, Excel, SQL, every database where the item is linked".
--
-- The workbooks compute live stock with their own formulas over their register tabs, so the ERP
-- adds ONE ROW per movement line to the register the formula sums (typed columns only; never a
-- formula cell, never a new column), marked "ERP-<doc no>/<line>" in an existing text column.
--
-- This table is the durable outbox. A row is written IN THE SAME TRANSACTION as the ERP stock
-- movement (requisition issue and reversal, direct issue and cancellation, physical-count
-- adjustment and reversal, receipt / cancellation / correction of a GRN created in the ERP,
-- movements entered on the inventory screens): one row per movement line, MLN splits included.
--   PENDING         waiting for the writer (modules/inventory-writeback); routed to a workbook
--                   and tab by the writer, never inside the movement's transaction;
--   SYNCING         being written; written_at is set once the row is on the sheet and read back,
--                   then it waits for the next inventory sync;
--   CONFIRMED       the inventory sync read the marked row and the sheet counts it (only then does
--                   the sync stop adding the movement to the sheet figure: erp-pending.ts);
--   FAILED          retried with backoff;
--   NEEDS_DECISION  a person decides (decision_code): the item is in several workbooks, in none,
--                   in another unit, the target is a formula tab (RM 'GRN Inward', General 'GRN
--                   Register', FG 'Inward FG '), the sheet did not count the row, ...
-- Nothing is written while inventory_sheet_writeback.enabled is OFF (the default): the owner
-- switches it on, per workbook, after confirming. Rows on the sheets are never edited or deleted.
-- ============================================================================

CREATE TABLE IF NOT EXISTS inventory_sheet_outbox (
  id               BIGSERIAL PRIMARY KEY,
  -- <doc type>:<doc no>:<line> (+ ':REV' for a reversal, ':CORR' for a GRN correction, '#n' when
  -- the same line moves twice in one document).
  movement_key     TEXT        NOT NULL,
  movement_type    TEXT        NOT NULL CHECK (movement_type IN (
                     'REQ_ISSUE', 'REQ_ISSUE_REVERSAL', 'DIRECT_ISSUE', 'DIRECT_ISSUE_REVERSAL',
                     'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT_REVERSAL', 'GRN_RECEIPT', 'GRN_REVERSAL',
                     'GRN_CORRECTION', 'INVENTORY_MOVEMENT', 'INVENTORY_REVERSAL')),
  -- The movement a reversal or correction undoes; it is written only after that one is on the sheet.
  reverses_id      BIGINT      REFERENCES inventory_sheet_outbox (id) ON DELETE SET NULL,
  item_id          BIGINT      REFERENCES items (id) ON DELETE SET NULL,
  item_code        TEXT        NOT NULL,
  item_name        TEXT        NOT NULL DEFAULT '',
  uom              TEXT,
  -- + adds to stock, - takes out (the sum of the line's ledger rows).
  signed_qty       NUMERIC(18, 4) NOT NULL,
  -- stock_ledger.reference_type / reference_no of the movement (the sync matches on them).
  doc_type         TEXT        NOT NULL,
  doc_id           BIGINT,
  doc_no           TEXT        NOT NULL,
  line_ref         TEXT        NOT NULL,
  doc_date         DATE        NOT NULL,
  -- What the row says besides the quantity (issue type, department, findings, reason ...).
  details          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  -- Written into an existing text column of the target row; the sync recognises the row by it.
  marker           TEXT        NOT NULL,
  -- Routing (by the writer): the workbook and tab, and the spreadsheet and row actually written.
  category         TEXT        CHECK (category IN ('RM', 'FG', 'TRADING', 'WIP', 'GENERAL')),
  tab              TEXT,
  spreadsheet_id   TEXT,
  sheet_row        INT,
  status           TEXT        NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING', 'SYNCING', 'CONFIRMED', 'FAILED', 'NEEDS_DECISION')),
  decision_code    TEXT,
  attempts         INT         NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error       TEXT,
  -- Read-back evidence: the cells written and the item's live stock before and after.
  verify           JSONB,
  enqueued_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  routed_at        TIMESTAMPTZ,
  started_at       TIMESTAMPTZ,
  written_at       TIMESTAMPTZ,
  confirmed_at     TIMESTAMPTZ,
  confirmed_run_id TEXT,
  -- MARKER (the sync read the marked row) or GRN_NO (a store GRN register row carries the GRN number).
  confirmed_via    TEXT,
  created_by       BIGINT      REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT uq_inventory_sheet_outbox_key UNIQUE (movement_key),
  CONSTRAINT uq_inventory_sheet_outbox_marker UNIQUE (marker)
);
CREATE INDEX IF NOT EXISTS idx_inventory_sheet_outbox_due ON inventory_sheet_outbox (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_inventory_sheet_outbox_doc ON inventory_sheet_outbox (upper(item_code), doc_no);
CREATE INDEX IF NOT EXISTS idx_inventory_sheet_outbox_tab ON inventory_sheet_outbox (category, tab, status);

-- The production switch (OFF) and one switch per workbook (all OFF): enabled only after the owner
-- confirms. Changed by a system administrator in Settings; every change is audited there.
INSERT INTO app_settings (key, value, description) VALUES
  ('inventory_sheet_writeback.enabled', 'false'::jsonb,
   'Write ERP stock movements (issues, reversals, adjustments, ERP GRN receipts) as marked rows into the five inventory workbooks. OFF until the owner confirms; movements are recorded and listed meanwhile.'),
  ('inventory_sheet_writeback.categories', '{"GENERAL": false, "RM": false, "TRADING": false, "FG": false, "WIP": false}'::jsonb,
   'Per workbook: whether ERP stock movements are written to it (only while inventory_sheet_writeback.enabled is ON).')
ON CONFLICT (key) DO NOTHING;

-- The ERP movements recorded since the 25-Nov-2026 cutover that the sheets do not show (the ones
-- the inventory sync keeps since a8ec4f2, e.g. ISS-20261201-0001 ST0127 -100): one entry per
-- document and item, so they are written once the switch is on. Documents whose movements cancel
-- out (issued and reversed) are left out, as the sync leaves them out. Routed by the writer.
INSERT INTO inventory_sheet_outbox (movement_key, movement_type, item_id, item_code, item_name, uom, signed_qty,
                                    doc_type, doc_id, doc_no, line_ref, doc_date, details, marker, created_by)
SELECT d.ref_type || ':' || d.ref || ':' || d.line_ref,
       CASE
         WHEN d.types = 'REQUISITION_ISSUE' THEN 'REQ_ISSUE'
         WHEN d.types = 'REQUISITION_REVERSAL' THEN 'REQ_ISSUE_REVERSAL'
         WHEN d.types = 'DIRECT_ISSUE' THEN 'DIRECT_ISSUE'
         WHEN d.types = 'DIRECT_ISSUE_REVERSAL' THEN 'DIRECT_ISSUE_REVERSAL'
         WHEN d.types = 'STOCK_ADJUSTMENT' THEN 'STOCK_ADJUSTMENT'
         WHEN d.types = 'STOCK_ADJUSTMENT_REVERSAL' THEN 'STOCK_ADJUSTMENT_REVERSAL'
         WHEN d.types = 'GRN_INWARD' THEN 'GRN_RECEIPT'
         WHEN d.types LIKE 'GRN%' THEN 'GRN_CORRECTION'
         WHEN d.types = 'INVENTORY_REVERSAL' THEN 'INVENTORY_REVERSAL'
         ELSE 'INVENTORY_MOVEMENT'
       END,
       d.item_id, i.item_code, i.item_description, u.code, d.qty,
       d.ref_type, d.ref_id, d.ref, d.line_ref, d.txn_date,
       jsonb_build_object('backfilled', TRUE, 'ledgerTypes', d.types),
       'ERP-' || d.ref || '/' || d.line_ref, d.created_by
  FROM (
    SELECT l.item_id, l.reference_type AS ref_type, l.reference_no AS ref, MIN(l.reference_id) AS ref_id,
           string_agg(DISTINCT l.txn_type, ',') AS types, SUM(l.inward_qty - l.outward_qty) AS qty,
           MIN(l.txn_date) AS txn_date, MIN(l.created_by) AS created_by,
           row_number() OVER (PARTITION BY l.reference_no ORDER BY MIN(l.id))::text AS line_ref
      FROM stock_ledger l
     WHERE l.created_at >= TIMESTAMPTZ '2026-11-25T00:00:00+05:30'
       AND l.location IS DISTINCT FROM 'Ledger-only void: stock already excluded by the sheet'
       AND (l.txn_type IN ('REQUISITION_ISSUE', 'REQUISITION_REVERSAL', 'DIRECT_ISSUE', 'DIRECT_ISSUE_REVERSAL',
                           'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT_REVERSAL',
                           'INVENTORY_IN', 'INVENTORY_OUT', 'INVENTORY_ADJUST', 'INVENTORY_REVERSAL')
            OR (l.txn_type IN ('GRN_INWARD', 'GRN_REVERSAL') AND l.reference_type = 'GRN'
                AND EXISTS (SELECT 1 FROM grn_headers h WHERE h.id = l.reference_id AND h.created_by IS NOT NULL)))
     GROUP BY l.item_id, l.reference_type, l.reference_no
    HAVING abs(SUM(l.inward_qty - l.outward_qty)) >= 0.00005
  ) d
  JOIN items i ON i.id = d.item_id
  LEFT JOIN lookups u ON u.id = i.uom_id
ON CONFLICT DO NOTHING;
