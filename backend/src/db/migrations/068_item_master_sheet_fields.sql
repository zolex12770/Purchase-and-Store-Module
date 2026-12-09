-- ============================================================================
-- 068 — Item Master: the sheet's own fields (Item Name, Rack ID, Lead Time), and where an
--       item's Indent Type came from. (Written as 062 on 29-Nov, never applied anywhere;
--       renumbered 068 on 30-Nov.)
--
-- The live Item Master tab (business spreadsheet, tab "Item Master") carries an
-- "Item Name" (filled on all 3,213 rows on 2026-11-29) and a "Rack ID" (1,702 rows)
-- that the ERP never stored: the item API answered item_name with the description
-- and rack_id with ''. Both are stored here and filled by the Item Master sync.
--
-- indent_type_source records where items.indent_type_id came from:
--   SHEET   the Item Master tab's "Indent Type" cell (set by the sync or by the audited
--           indent-type backfill);
--   MANUAL  an ERP user set it on the item (POST/PUT /items);
--   NULL    no source recorded. With an indent type this is a value set before the
--           source was recorded. On 2026-11-29, 2,723 of the 3,191 active items held a
--           type their sheet row does not give: migration 052 guessed them from
--           description keywords and inventory categories ("Bearing 32214 Taper Roller"
--           -> PACKING because of "tape", "Coil Spring" -> CHEMICAL because of "oil").
--           Nothing here rewrites them: the indent-type
--           backfill (POST /items/sheet-reconciliation/indent-type-backfill/*) replaces
--           them with the sheet's own value only after a dry run and an explicit
--           confirmation, and records every change below.
--
-- lead_time_days: the tab's "Lead Time" column (T, added by the owner; on 2026-11-30 the
-- header is there and no row is filled). Whole days from PO date to the expected receipt.
-- NULL = no lead time recorded (never 0 by default: 0 would claim same-day delivery).
-- The sync fills it only from a valid sheet cell; a blank or invalid cell never clears it.
-- It is the ITEM's lead time; no supplier-specific lead time exists in the ERP (the
-- precedence for a GRN due date is in docs/CLOSE_LOGIC_GRN.md).
--
-- Additive and idempotent: new columns with constant defaults, new tables. No row of
-- items is updated here (an UPDATE would queue every item for the replica export).
-- ============================================================================

ALTER TABLE items ADD COLUMN IF NOT EXISTS item_name TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN IF NOT EXISTS rack_id TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN IF NOT EXISTS lead_time_days INTEGER
  CONSTRAINT items_lead_time_days_chk CHECK (lead_time_days IS NULL OR (lead_time_days >= 0 AND lead_time_days <= 3650));
ALTER TABLE items ADD COLUMN IF NOT EXISTS indent_type_source TEXT
  CONSTRAINT items_indent_type_source_chk CHECK (indent_type_source IS NULL OR indent_type_source IN ('SHEET', 'MANUAL'));

-- One row per applied indent-type backfill: what was read, who confirmed it, what it did.
CREATE TABLE IF NOT EXISTS item_indent_type_backfills (
  id                 BIGSERIAL PRIMARY KEY,
  applied_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user_id      BIGINT REFERENCES users(id),
  actor_employee_id  TEXT,
  actor_name         TEXT,
  source_kind        TEXT NOT NULL CHECK (source_kind IN ('GOOGLE_SHEET', 'SNAPSHOT', 'INJECTED')),
  source_label       TEXT NOT NULL DEFAULT '',
  source_sha256      TEXT NOT NULL DEFAULT '',
  sheet_rows         INTEGER NOT NULL DEFAULT 0,
  fingerprint        TEXT NOT NULL,
  set_from_sheet     INTEGER NOT NULL DEFAULT 0,
  cleared            INTEGER NOT NULL DEFAULT 0,
  confirmed          INTEGER NOT NULL DEFAULT 0,
  summary            JSONB NOT NULL DEFAULT '{}'::jsonb,
  reverted_at        TIMESTAMPTZ,
  reverted_by        BIGINT REFERENCES users(id),
  reverted_items     INTEGER
);

-- Every item a backfill changed, with its value before and after (the audit trail and
-- what a reversal would need).
CREATE TABLE IF NOT EXISTS item_indent_type_backfill_lines (
  id                     BIGSERIAL PRIMARY KEY,
  backfill_id            BIGINT NOT NULL REFERENCES item_indent_type_backfills(id) ON DELETE CASCADE,
  item_id                BIGINT NOT NULL REFERENCES items(id),
  item_code              TEXT NOT NULL,
  action                 TEXT NOT NULL CHECK (action IN ('SET_FROM_SHEET', 'CLEAR_UNSOURCED', 'CONFIRM_SHEET')),
  before_indent_type_id  BIGINT,
  before_indent_type     TEXT,
  before_source          TEXT,
  after_indent_type_id   BIGINT,
  after_indent_type      TEXT,
  after_source           TEXT,
  sheet_row              INTEGER
);

CREATE INDEX IF NOT EXISTS idx_item_indent_type_backfill_lines_run ON item_indent_type_backfill_lines (backfill_id);
CREATE INDEX IF NOT EXISTS idx_item_indent_type_backfill_lines_item ON item_indent_type_backfill_lines (item_id);

-- ── GRN close / QC (fork C) ──────────────────────────────────────────────────
-- (p3-items, owner requirements 4 and 5, 2026-11-30; rules in docs/CLOSE_LOGIC_GRN.md.)
--
-- 1. A GRN line's quality check follows its item's Item Master setting (items.qc_required;
--    domain/grn-qc-rule.ts). Receiving an item that needs QC WITHOUT inspection is a waiver
--    only a user holding qc.approve may give, with a reason, kept here and audited.
ALTER TABLE grn_lines ADD COLUMN IF NOT EXISTS qc_override_reason TEXT;
ALTER TABLE grn_lines ADD COLUMN IF NOT EXISTS qc_override_by BIGINT REFERENCES users (id) ON DELETE SET NULL;

-- 2. Closing the rest of a PO line for receipt (POST /grn/po-lines/:id/close-receipt; reopen
--    with /reopen-receipt). purchase_order_lines.is_closed and closed_reason (migration 003)
--    existed with no code setting them (all 6,826 lines open, no reason, on 2026-11-30); the
--    reason goes into closed_reason, who closed it and when into the two columns below, and
--    every close and reopen into the audit trail.
ALTER TABLE purchase_order_lines ADD COLUMN IF NOT EXISTS receipt_closed_at TIMESTAMPTZ;
ALTER TABLE purchase_order_lines ADD COLUMN IF NOT EXISTS receipt_closed_by BIGINT REFERENCES users (id) ON DELETE SET NULL;

-- 3. A closed line has nothing left to receive. pending_grn_qty / pending_amount counted the
--    closed balance as still pending, so v_po_header_balance never derived COMPLETED for an
--    order whose open lines were all received and the rest closed. Same view as migration
--    031 (same columns, order and types) except those two columns; open_pending_* already
--    treated a closed line as nothing pending. No line is closed today, so no figure changes.
CREATE OR REPLACE VIEW v_po_line_balance AS
SELECT
    pol.id                              AS po_line_id,
    pol.po_id,
    poh.po_no,
    poh.po_date,
    poh.status                          AS po_status,
    poh.po_type_id,
    poh.supplier_id,
    poh.currency_code,
    poh.source_mode,
    pol.line_no,
    pol.item_id,
    pol.item_code,
    pol.item_description,
    pol.uom_id,
    pol.item_specification,
    pol.rate,
    pol.discount_pct,
    pol.final_rate,
    pol.amount,
    pol.po_qty,
    pol.is_closed,
    pol.delivery_date,
    COALESCE(g.received_qty, 0)::NUMERIC(18, 4)                            AS received_qty,
    (CASE WHEN pol.is_closed THEN 0
          ELSE GREATEST(pol.po_qty - COALESCE(g.received_qty, 0), 0) END)::NUMERIC(18, 4)
                                                                           AS pending_grn_qty,
    round(COALESCE(g.received_qty, 0) * pol.final_rate, 2)::NUMERIC(18, 2) AS received_amount,
    (CASE WHEN pol.is_closed THEN 0
          ELSE round(GREATEST(pol.po_qty - COALESCE(g.received_qty, 0), 0) * pol.final_rate, 2) END)::NUMERIC(18, 2)
                                                                           AS pending_amount,
    (poh.status NOT IN ('CANCELLED', 'SHORT_CLOSED')
       AND pol.is_closed = FALSE
       AND (pol.po_qty - COALESCE(g.received_qty, 0)) > 0)                 AS is_receivable,
    CASE
      WHEN pol.is_closed                                          THEN 'CLOSED'
      WHEN COALESCE(g.received_qty, 0) <= 0                       THEN 'AWAITING_RECEIPT'
      WHEN COALESCE(g.received_qty, 0) >= pol.po_qty              THEN 'COMPLETED'
      ELSE 'PARTIALLY_RECEIVED'
    END                                                                    AS line_status,
    (poh.po_date + INTERVAL '0 day')                                       AS ordered_on,
    (CURRENT_DATE - poh.po_date)::INT                                      AS age_days,
    pol.gst_pct,
    pol.gst_amount,
    poh.indent_type_id,
    -- Still to be received: an issued, open order (OPEN or PARTIALLY_RECEIVED), a
    -- line not closed, quantity outstanding. The same rule as pendingLineSql.
    (CASE WHEN poh.status IN ('OPEN', 'PARTIALLY_RECEIVED')
               AND pol.is_closed = FALSE
               AND (pol.po_qty - COALESCE(g.received_qty, 0)) > 0
          THEN pol.po_qty - COALESCE(g.received_qty, 0)
          ELSE 0 END)::NUMERIC(18, 4)                                      AS open_pending_qty,
    (CASE WHEN poh.status IN ('OPEN', 'PARTIALLY_RECEIVED')
               AND pol.is_closed = FALSE
               AND (pol.po_qty - COALESCE(g.received_qty, 0)) > 0
          THEN round((pol.po_qty - COALESCE(g.received_qty, 0)) * pol.final_rate, 2)
          ELSE 0 END)::NUMERIC(18, 2)                                      AS open_pending_amount
FROM purchase_order_lines pol
JOIN purchase_order_headers poh ON poh.id = pol.po_id
LEFT JOIN (
    SELECT gl.po_line_id, SUM(gl.grn_qty) AS received_qty
    FROM grn_lines gl
    JOIN grn_headers gh ON gh.id = gl.grn_id
    WHERE gh.status = 'POSTED'
    GROUP BY gl.po_line_id
) g ON g.po_line_id = pol.id;
