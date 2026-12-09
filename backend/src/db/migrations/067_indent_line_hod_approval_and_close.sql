-- ============================================================================
-- 067 — Indent line HOD approval, approved-quantity ordering, line close/reopen,
--       Requested By (owner rules of 2026-11-30, p3/flow)
--
-- Schema, views and grants only. NO existing business row is rewritten here:
-- moving the sheet-imported lines that carry no verifiable approval to "Pending HOD
-- Approval" is a separate, dry-run-first, audited admin action
-- (modules/admin/indent-approval-correction.ts) that the deployer runs.
--
--   1. purchase_indent_lines gains a LINE-level HOD decision. NULL = the line follows its
--      indent's own decision (every ERP indent, and every row that exists today), so no
--      line changes meaning when this migration runs:
--        approval_status  PENDING_HOD | APPROVED | REJECTED  (NULL = follows the header)
--        approved_qty     the quantity the HOD approved (NULL = the whole indent qty)
--        approval_decided_by / _at / _reason / _authority / _source (who, when, why, how)
--      An APPROVED line must carry the decision's time and authority, a REJECTED one its
--      reason: the database itself refuses an approval nobody made.
--      Line close metadata: closed_at / closed_by beside the existing is_closed / closed_reason.
--   2. indent_line_approvals: the line decision history (approve, reject, mark pending,
--      short-close, reopen), one row per act, with the actor snapshot.
--   3. Requested By: purchase_indent_headers / purchase_order_headers gain requester_user_id
--      (a user, picked with the shared RequesterSelect) and requester_name (the name as it was
--      recorded: the user's name, or the sheet's "Requested By" text when it matches no user).
--      requested_by_user_id ("Raised by", the signed-in creator) is unchanged.
--   4. v_indent_line_balance is restated with the same columns first and these appended:
--        approval_state        DRAFT | PENDING_HOD | APPROVED | REJECTED | CANCELLED
--        approved_qty          approved quantity (0 unless approval_state = APPROVED)
--        pending_po_qty        MAX(0, approved_qty - ordered_qty)  (the owner's Pending PO Qty)
--        awaiting_approval_qty indent qty while the line waits for its HOD
--        order_status          NOT_ORDERED | PARTIALLY_ORDERED | FULLY_ORDERED
--        approval_evidence     ERP_DECISION | LINE_DECISION | SHEET_VERIFIED | UNVERIFIED_IMPORT | NONE
--        line_complete         nothing more is expected of the line (closed, rejected,
--                              cancelled, or its approved quantity fully on purchase orders)
--        overdue               required date passed with pending quantity
--      is_eligible_for_po now means: HOD-approved (line or header), open, approved quantity
--      not yet fully on purchase orders, document not cancelled/rejected/draft.
--      pending_qty keeps its meaning (indent qty not yet on a PO), so every existing report
--      and KPI keeps its figures.
--   5. v_indent_header_balance appends the approved / pending-PO totals and line counts.
--   6. v_po_unapproved_indent_sources: purchase-order lines drawing on indent lines that are
--      not HOD-approved, or beyond the approved quantity of a line-level decision (the
--      exception list purchase users see; sheet POs are imported, never dropped).
--   7. A deferred constraint trigger refuses an ERP purchase order (created_by set) whose
--      indent draw would put a line above its approved quantity: the row lock in
--      domain/quantities.ts serialises concurrent POs, this is the database backstop.
-- Idempotent: IF NOT EXISTS / OR REPLACE / guarded DO blocks throughout.
-- ============================================================================

-- 1. Line-level HOD decision + close metadata ---------------------------------
ALTER TABLE purchase_indent_lines
  ADD COLUMN IF NOT EXISTS approval_status      TEXT NULL,
  ADD COLUMN IF NOT EXISTS approved_qty         NUMERIC(18, 4) NULL,
  ADD COLUMN IF NOT EXISTS approval_decided_by  BIGINT NULL REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approval_decided_at  TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS approval_reason      TEXT NULL,
  ADD COLUMN IF NOT EXISTS approval_authority   TEXT NULL,
  ADD COLUMN IF NOT EXISTS approval_source      TEXT NULL,
  ADD COLUMN IF NOT EXISTS closed_at            TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS closed_by            BIGINT NULL REFERENCES users (id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_indent_line_approval_status') THEN
    ALTER TABLE purchase_indent_lines ADD CONSTRAINT chk_indent_line_approval_status CHECK (
      approval_status IS NULL OR approval_status IN ('PENDING_HOD', 'APPROVED', 'REJECTED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_indent_line_approved_qty') THEN
    ALTER TABLE purchase_indent_lines ADD CONSTRAINT chk_indent_line_approved_qty CHECK (
      approved_qty IS NULL OR (approved_qty > 0 AND approved_qty <= indent_qty));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_indent_line_approval_made') THEN
    ALTER TABLE purchase_indent_lines ADD CONSTRAINT chk_indent_line_approval_made CHECK (
      approval_status IS DISTINCT FROM 'APPROVED'
      OR (approval_decided_at IS NOT NULL AND approval_authority IS NOT NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_indent_line_rejection_reason') THEN
    ALTER TABLE purchase_indent_lines ADD CONSTRAINT chk_indent_line_rejection_reason CHECK (
      approval_status IS DISTINCT FROM 'REJECTED'
      OR (approval_reason IS NOT NULL AND length(btrim(approval_reason)) > 0));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_indent_line_approval_authority') THEN
    ALTER TABLE purchase_indent_lines ADD CONSTRAINT chk_indent_line_approval_authority CHECK (
      approval_authority IS NULL OR approval_authority IN ('DEPARTMENT_HOD', 'PURCHASE_HOD', 'SUPER_ADMIN'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS ix_indent_lines_approval_pending
  ON purchase_indent_lines (indent_id) WHERE approval_status = 'PENDING_HOD';

-- 2. Line decision history ------------------------------------------------------
CREATE TABLE IF NOT EXISTS indent_line_approvals (
  id                 BIGSERIAL PRIMARY KEY,
  indent_line_id     BIGINT      NOT NULL REFERENCES purchase_indent_lines (id) ON DELETE CASCADE,
  indent_id          BIGINT      NOT NULL REFERENCES purchase_indent_headers (id) ON DELETE CASCADE,
  action             TEXT        NOT NULL,
  from_state         TEXT        NULL,
  to_state           TEXT        NULL,
  qty                NUMERIC(18, 4) NULL,
  reason             TEXT        NULL,
  actor_user_id      BIGINT      NULL REFERENCES users (id) ON DELETE SET NULL,
  actor_employee_id  TEXT        NULL,
  actor_name         TEXT        NULL,
  actor_roles        TEXT[]      NOT NULL DEFAULT '{}',
  authority          TEXT        NULL,
  source             TEXT        NOT NULL DEFAULT 'API',
  run_id             TEXT        NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_indent_line_approval_action CHECK (action IN
    ('MARK_PENDING', 'APPROVE', 'REJECT', 'SHORT_CLOSE', 'REOPEN')),
  CONSTRAINT chk_indent_line_approval_source CHECK (source IN ('API', 'CORRECTION', 'GOOGLE_SYNC'))
);
CREATE INDEX IF NOT EXISTS ix_indent_line_approvals_line ON indent_line_approvals (indent_line_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_indent_line_approvals_indent ON indent_line_approvals (indent_id, created_at DESC);

-- 3. Requested By ----------------------------------------------------------------
ALTER TABLE purchase_indent_headers
  ADD COLUMN IF NOT EXISTS requester_user_id BIGINT NULL REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS requester_name    TEXT NULL;
ALTER TABLE purchase_order_headers
  ADD COLUMN IF NOT EXISTS requester_user_id BIGINT NULL REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS requester_name    TEXT NULL;
CREATE INDEX IF NOT EXISTS ix_indent_requester_user ON purchase_indent_headers (requester_user_id) WHERE requester_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_po_requester_user ON purchase_order_headers (requester_user_id) WHERE requester_user_id IS NOT NULL;

-- 4. Indent line balance (same leading columns as 005, new ones appended) --------
CREATE OR REPLACE VIEW v_indent_line_balance AS
SELECT
    il.id                              AS indent_line_id,
    il.indent_id,
    ih.indent_no,
    ih.indent_date,
    ih.status                          AS indent_status,
    ih.indent_type_id,
    ih.suggested_supplier_id,
    ih.requested_by_user_id,
    il.line_no,
    il.item_id,
    il.item_code,
    il.item_description,
    il.uom_id,
    il.item_specification,
    COALESCE(il.department_id, ih.department_id)   AS department_id,
    COALESCE(il.cost_centre_id, ih.cost_centre_id) AS cost_centre_id,
    il.estimated_rate,
    il.required_by_date,
    il.is_closed,
    il.indent_qty,
    COALESCE(src.ordered_qty, 0)::NUMERIC(18, 4)   AS ordered_qty,
    GREATEST(il.indent_qty - COALESCE(src.ordered_qty, 0), 0)::NUMERIC(18, 4) AS pending_qty,
    (ap.approval_state = 'APPROVED'
       AND ih.status IN ('APPROVED', 'PENDING_APPROVAL')
       AND il.is_closed = FALSE
       AND (ap.approved_qty - COALESCE(src.ordered_qty, 0)) > 0)              AS is_eligible_for_po,
    CASE
      WHEN il.is_closed                                        THEN 'CLOSED'
      WHEN COALESCE(src.ordered_qty, 0) <= 0                   THEN 'OPEN'
      WHEN COALESCE(src.ordered_qty, 0) >= il.indent_qty       THEN 'FULLY_ORDERED'
      ELSE 'PARTIALLY_ORDERED'
    END                                                                       AS line_status,
    (il.indent_qty * COALESCE(il.estimated_rate, 0))::NUMERIC(18, 2)          AS estimated_value,
    -- 067 ------------------------------------------------------------------------
    ap.approval_state,
    ap.approved_qty::NUMERIC(18, 4)                                           AS approved_qty,
    GREATEST(ap.approved_qty - COALESCE(src.ordered_qty, 0), 0)::NUMERIC(18, 4) AS pending_po_qty,
    (CASE WHEN ap.approval_state = 'PENDING_HOD' AND NOT il.is_closed THEN il.indent_qty ELSE 0 END)::NUMERIC(18, 4)
                                                                              AS awaiting_approval_qty,
    CASE
      WHEN COALESCE(src.ordered_qty, 0) <= 0 THEN 'NOT_ORDERED'
      WHEN COALESCE(src.ordered_qty, 0) >= (CASE WHEN ap.approval_state = 'APPROVED' THEN ap.approved_qty ELSE il.indent_qty END)
        THEN 'FULLY_ORDERED'
      ELSE 'PARTIALLY_ORDERED'
    END                                                                       AS order_status,
    CASE
      WHEN il.approval_source = 'SHEET_VERIFIED' AND il.approval_status = 'APPROVED' THEN 'SHEET_VERIFIED'
      WHEN il.approval_status IN ('APPROVED', 'REJECTED') AND il.approval_decided_at IS NOT NULL THEN 'LINE_DECISION'
      WHEN il.approval_status IS NULL AND ih.approved_by IS NOT NULL THEN 'ERP_DECISION'
      WHEN il.approval_status IS NULL AND ih.status IN ('APPROVED', 'CLOSED')
           AND ih.created_by IS NULL AND ih.approved_by IS NULL THEN 'UNVERIFIED_IMPORT'
      WHEN il.approval_status = 'PENDING_HOD' AND ih.created_by IS NULL THEN 'UNVERIFIED_IMPORT'
      ELSE 'NONE'
    END                                                                       AS approval_evidence,
    (il.is_closed
       OR ap.approval_state IN ('REJECTED', 'CANCELLED')
       OR (ap.approval_state = 'APPROVED' AND COALESCE(src.ordered_qty, 0) >= ap.approved_qty))
                                                                              AS line_complete,
    (il.required_by_date IS NOT NULL AND il.required_by_date < CURRENT_DATE
       AND NOT il.is_closed
       AND ap.approval_state NOT IN ('REJECTED', 'CANCELLED')
       AND (CASE WHEN ap.approval_state = 'APPROVED' THEN ap.approved_qty ELSE il.indent_qty END)
           - COALESCE(src.ordered_qty, 0) > 0)                                AS overdue
FROM purchase_indent_lines il
JOIN purchase_indent_headers ih ON ih.id = il.indent_id
CROSS JOIN LATERAL (
    SELECT st.approval_state,
           CASE WHEN st.approval_state = 'APPROVED' THEN COALESCE(il.approved_qty, il.indent_qty) ELSE 0 END AS approved_qty
      FROM (SELECT CASE
                     WHEN ih.status = 'CANCELLED'                  THEN 'CANCELLED'
                     WHEN ih.status = 'REJECTED'                   THEN 'REJECTED'
                     WHEN ih.status = 'DRAFT'                      THEN 'DRAFT'
                     WHEN il.approval_status IS NOT NULL           THEN il.approval_status
                     WHEN ih.status IN ('APPROVED', 'CLOSED')      THEN 'APPROVED'
                     ELSE 'PENDING_HOD'
                   END AS approval_state) st
) ap
LEFT JOIN (
    SELECT pis.indent_line_id, SUM(pis.consumed_qty) AS ordered_qty
    FROM po_indent_sources pis
    JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
    JOIN purchase_order_headers poh ON poh.id = pol.po_id
    WHERE poh.status <> 'CANCELLED'
    GROUP BY pis.indent_line_id
) src ON src.indent_line_id = il.id;

-- 5. Indent header rollup (same leading columns as 005, new ones appended) -------
CREATE OR REPLACE VIEW v_indent_header_balance AS
SELECT
    ih.id                                             AS indent_id,
    ih.indent_no,
    ih.status,
    ih.indent_date,
    COUNT(b.indent_line_id)::INT                      AS line_count,
    COALESCE(SUM(b.indent_qty), 0)::NUMERIC(18, 4)    AS total_indent_qty,
    COALESCE(SUM(b.ordered_qty), 0)::NUMERIC(18, 4)   AS total_ordered_qty,
    COALESCE(SUM(b.pending_qty), 0)::NUMERIC(18, 4)   AS total_pending_qty,
    COALESCE(SUM(b.estimated_value), 0)::NUMERIC(18, 2) AS total_estimated_value,
    COUNT(*) FILTER (WHERE b.is_eligible_for_po)::INT AS eligible_line_count,
    -- 067 ------------------------------------------------------------------------
    COALESCE(SUM(b.approved_qty), 0)::NUMERIC(18, 4)          AS total_approved_qty,
    COALESCE(SUM(b.pending_po_qty), 0)::NUMERIC(18, 4)        AS total_pending_po_qty,
    COALESCE(SUM(b.awaiting_approval_qty), 0)::NUMERIC(18, 4) AS total_awaiting_approval_qty,
    COUNT(*) FILTER (WHERE b.approval_state = 'PENDING_HOD' AND NOT b.is_closed)::INT AS pending_hod_line_count,
    COUNT(*) FILTER (WHERE b.approval_state = 'APPROVED')::INT    AS approved_line_count,
    COUNT(*) FILTER (WHERE b.approval_state = 'REJECTED')::INT    AS rejected_line_count,
    COUNT(*) FILTER (WHERE b.is_closed)::INT                      AS closed_line_count,
    COUNT(*) FILTER (WHERE b.indent_line_id IS NOT NULL AND NOT b.line_complete)::INT AS open_line_count,
    CASE
      WHEN ih.status IN ('DRAFT', 'CANCELLED', 'REJECTED') THEN ih.status
      WHEN COUNT(b.indent_line_id) = 0 THEN ih.status
      WHEN COUNT(*) FILTER (WHERE b.approval_state = 'PENDING_HOD' AND NOT b.is_closed) = 0 THEN
        CASE WHEN COUNT(*) FILTER (WHERE b.approval_state = 'APPROVED') = 0 THEN 'REJECTED' ELSE 'APPROVED' END
      WHEN COUNT(*) FILTER (WHERE b.approval_state = 'PENDING_HOD' AND NOT b.is_closed) = COUNT(*) FILTER (WHERE NOT b.is_closed)
        THEN 'PENDING_HOD'
      ELSE 'PARTIALLY_PENDING'
    END                                                           AS approval_state
FROM purchase_indent_headers ih
LEFT JOIN v_indent_line_balance b ON b.indent_id = ih.id
GROUP BY ih.id, ih.indent_no, ih.status, ih.indent_date;

-- 6. Exception list: PO lines drawing on unapproved indent quantity --------------
CREATE OR REPLACE VIEW v_po_unapproved_indent_sources AS
SELECT
    pis.id                     AS source_id,
    pis.po_line_id,
    pol.po_id,
    poh.po_no,
    poh.po_date,
    poh.status                 AS po_status,
    poh.supplier_id,
    (poh.created_by IS NULL)   AS from_sheet,
    pol.line_no                AS po_line_no,
    pis.indent_line_id,
    pis.indent_id,
    v.indent_no,
    v.line_no,
    v.item_code,
    v.item_description,
    pis.consumed_qty,
    v.indent_qty,
    v.approved_qty,
    v.ordered_qty,
    v.approval_state,
    v.approval_evidence,
    CASE WHEN v.approval_state <> 'APPROVED' THEN 'INDENT_LINE_NOT_APPROVED' ELSE 'EXCEEDS_APPROVED_QTY' END AS exception_code
FROM po_indent_sources pis
JOIN purchase_order_lines pol   ON pol.id = pis.po_line_id
JOIN purchase_order_headers poh ON poh.id = pol.po_id AND poh.status <> 'CANCELLED'
JOIN v_indent_line_balance v    ON v.indent_line_id = pis.indent_line_id
JOIN purchase_indent_lines il   ON il.id = pis.indent_line_id
WHERE v.approval_state <> 'APPROVED'
   OR (il.approval_status = 'APPROVED' AND v.ordered_qty > v.approved_qty);

-- 7. Database backstop against over-ordering by an ERP purchase order -------------
CREATE OR REPLACE FUNCTION fn_po_source_within_approved() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  erp_po    BOOLEAN;
  po_status TEXT;
  bal       RECORD;
BEGIN
  SELECT (poh.created_by IS NOT NULL), poh.status INTO erp_po, po_status
    FROM purchase_order_lines pol JOIN purchase_order_headers poh ON poh.id = pol.po_id
   WHERE pol.id = NEW.po_line_id;
  IF erp_po IS NOT TRUE OR po_status = 'CANCELLED' THEN
    RETURN NULL;
  END IF;
  SELECT indent_no, line_no, approval_state, approved_qty, ordered_qty INTO bal
    FROM v_indent_line_balance WHERE indent_line_id = NEW.indent_line_id;
  IF bal.approval_state IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION 'Indent % line % is not HOD-approved (%): it cannot be ordered.', bal.indent_no, bal.line_no, bal.approval_state
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_po_source_within_approved';
  END IF;
  IF bal.ordered_qty > bal.approved_qty THEN
    RAISE EXCEPTION 'Indent % line % would be ordered % against an approved % .', bal.indent_no, bal.line_no, bal.ordered_qty, bal.approved_qty
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_po_source_within_approved';
  END IF;
  RETURN NULL;
END
$fn$;

DROP TRIGGER IF EXISTS trg_po_source_within_approved ON po_indent_sources;
CREATE CONSTRAINT TRIGGER trg_po_source_within_approved
  AFTER INSERT OR UPDATE OF consumed_qty, indent_line_id ON po_indent_sources
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION fn_po_source_within_approved();
