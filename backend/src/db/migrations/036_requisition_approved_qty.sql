-- ============================================================================
-- 036 — Requisition: an approved quantity of its own; pending only once approved
--
-- Additive: new columns, a widened CHECK and restated views. The only record
-- written is the backfill in step 4, which the owner's brief asks for.
--
-- An HOD could edit a requisition before approving it, and the edit replaced the
-- employee's lines: the requested quantity was overwritten and nothing kept the
-- original (probe REQ-F2, 2026-10-18). No screen, slip or API showed an approved
-- quantity (REQ-F3). And every quantity still "pending" counted requisitions
-- nobody had approved: a rejected one read Store Pending with Pending 10
-- (REQ-F4), the Current Pending Qty tile added rejected, cancelled and waiting
-- requisitions to the approved ones (REQ-F5; on the 2026-10-17 copy 939,268
-- units waiting for approval and 45 cancelled on top of 727,413 approved), and a
-- requisition returned for correction read HOD Pending in the lists (REQ-F6).
--
-- 1. requisition_lines.approved_qty: the HOD's decision, NULL until the HOD
--    approves. It equals requested_qty unless the HOD changed it, which needs a
--    reason (approval_note). approved_by / approved_at say who decided and when.
--    requested_qty stays the employee's own figure: after submission only the
--    requester's correction of a returned requisition changes it (routes.ts).
-- 2. requisition_issue_lines.approved_qty_snapshot: the approved quantity a slip
--    was issued against, as the slip already keeps the requested one. NULL on
--    slips issued before this migration, which were all issued against the full
--    request; the slip then reads requested_qty_snapshot.
-- 3. requisition_approvals may record ROUTE: an administrator sent a waiting
--    requisition to its department's newly set HOD (with a confirmation).
-- 4. Backfill: approved_qty = requested_qty for the lines of requisitions already
--    APPROVED, PARTIALLY_ISSUED or FULLY_ISSUED (their HOD approved the whole
--    requisition), stamped with that decision's who and when; nothing else.
--    A restore of an older backup brings such lines back without an approved
--    quantity, so the views read requested_qty where it is missing on an approved
--    requisition: the same figure this backfill writes.
-- 5. v_requisition_line_balance: pending_qty = approved - issued (never below 0)
--    on an approved, partly or fully issued requisition, and 0 on any other
--    (draft, waiting, returned, rejected, cancelled); excess_qty = issued beyond
--    the approved quantity; line_status says NOT_APPROVED for a line approved at
--    0, and the requisition's own status on a requisition that is not approved.
--    approved_qty is added at the end; every other column keeps its name, type
--    and position, so the header view and every screen, export and report built
--    on it stay valid.
-- 6. v_requisition_header_balance: hod_status RETURNED for a requisition back
--    with its requester and NO_HOD for one waiting with no approver (its
--    department has no HOD); store_status PENDING / ISSUED only on an approved
--    requisition and NOTHING_TO_ISSUE on any other; total_approved_qty added at
--    the end.
-- ============================================================================

ALTER TABLE requisition_lines ADD COLUMN IF NOT EXISTS approved_qty NUMERIC(18, 4);
ALTER TABLE requisition_lines ADD COLUMN IF NOT EXISTS approved_by BIGINT REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE requisition_lines ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE requisition_lines ADD COLUMN IF NOT EXISTS approval_note TEXT NOT NULL DEFAULT '';
ALTER TABLE requisition_lines DROP CONSTRAINT IF EXISTS chk_requisition_approved_qty;
ALTER TABLE requisition_lines ADD CONSTRAINT chk_requisition_approved_qty CHECK (approved_qty IS NULL OR approved_qty >= 0);

ALTER TABLE requisition_issue_lines ADD COLUMN IF NOT EXISTS approved_qty_snapshot NUMERIC(18, 4);

ALTER TABLE requisition_approvals DROP CONSTRAINT IF EXISTS chk_requisition_approval_action;
ALTER TABLE requisition_approvals ADD CONSTRAINT chk_requisition_approval_action CHECK (action IN
  ('SUBMIT', 'APPROVE', 'REJECT', 'RETURN', 'REOPEN', 'CANCEL', 'ROUTE'));

UPDATE requisition_lines rl
   SET approved_qty = rl.requested_qty,
       approved_by  = rh.hod_decided_by,
       approved_at  = rh.hod_decided_at
  FROM requisition_headers rh
 WHERE rh.id = rl.requisition_id
   AND rh.status IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED')
   AND rl.approved_qty IS NULL;

CREATE OR REPLACE VIEW v_requisition_line_balance AS
SELECT
    rl.id                                AS requisition_line_id,
    rl.requisition_id,
    rh.requisition_no,
    rh.requisition_date,
    rh.status                            AS requisition_status,
    rh.department_id,
    rh.hod_user_id,
    rh.requester_user_id,
    rl.line_no,
    rl.item_id,
    rl.item_code,
    rl.item_description,
    rl.main_group_name,
    rl.uom_id,
    rl.requested_qty,
    COALESCE(iss.issued_qty, 0)::NUMERIC(18, 4)  AS issued_qty,
    CASE
      WHEN rh.status IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED')
        THEN GREATEST(COALESCE(rl.approved_qty, rl.requested_qty) - COALESCE(iss.issued_qty, 0), 0)
      ELSE 0
    END::NUMERIC(18, 4)                                                        AS pending_qty,
    GREATEST(COALESCE(iss.issued_qty, 0) - COALESCE(rl.approved_qty, rl.requested_qty), 0)::NUMERIC(18, 4) AS excess_qty,
    CASE
      WHEN rh.status NOT IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED') THEN rh.status
      WHEN COALESCE(rl.approved_qty, rl.requested_qty) <= 0
           AND COALESCE(iss.issued_qty, 0) <= 0                                THEN 'NOT_APPROVED'
      WHEN COALESCE(iss.issued_qty, 0) <= 0                                    THEN 'PENDING'
      WHEN COALESCE(iss.issued_qty, 0) >= COALESCE(rl.approved_qty, rl.requested_qty) THEN 'FULLY_ISSUED'
      ELSE 'PARTIALLY_ISSUED'
    END                                                                        AS line_status,
    iss.issue_count::INT                                                       AS issue_count,
    iss.last_issue_date,
    (CASE
      WHEN rh.status IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED')
        THEN COALESCE(rl.approved_qty, rl.requested_qty)
      ELSE rl.approved_qty
    END)::NUMERIC(18, 4)                                                       AS approved_qty
FROM requisition_lines rl
JOIN requisition_headers rh ON rh.id = rl.requisition_id
LEFT JOIN (
  SELECT ril.requisition_line_id, SUM(ril.issue_qty) AS issued_qty,
         COUNT(*) AS issue_count, MAX(ril.created_at) AS last_issue_date
    FROM requisition_issue_lines ril
    JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
   WHERE ri.status = 'POSTED'
   GROUP BY ril.requisition_line_id
) iss ON iss.requisition_line_id = rl.id;

CREATE OR REPLACE VIEW v_requisition_header_balance AS
SELECT
    rh.id                                              AS requisition_id,
    rh.requisition_no,
    rh.status,
    rh.requisition_date,
    COUNT(b.requisition_line_id)::INT                  AS line_count,
    COALESCE(SUM(b.requested_qty), 0)::NUMERIC(18, 4)  AS total_requested_qty,
    COALESCE(SUM(b.issued_qty), 0)::NUMERIC(18, 4)     AS total_issued_qty,
    COALESCE(SUM(b.pending_qty), 0)::NUMERIC(18, 4)    AS total_pending_qty,
    COALESCE(SUM(b.excess_qty), 0)::NUMERIC(18, 4)     AS total_excess_qty,
    CASE
      WHEN rh.status IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED') THEN 'APPROVED'
      WHEN rh.status = 'REJECTED' THEN 'REJECTED'
      WHEN rh.status = 'RETURNED' THEN 'RETURNED'
      WHEN rh.status = 'PENDING_APPROVAL' AND rh.hod_user_id IS NULL THEN 'NO_HOD'
      WHEN rh.status IN ('DRAFT', 'PENDING_APPROVAL') THEN 'PENDING'
      WHEN rh.status = 'CANCELLED' THEN
        CASE
          WHEN rh.hod_decided_at IS NULL THEN 'PENDING'
          WHEN rh.hod_decision_reason IS NULL THEN 'APPROVED'
          ELSE 'REJECTED'
        END
      ELSE 'PENDING'
    END                                                                        AS hod_status,
    CASE
      WHEN rh.status NOT IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED') THEN 'NOTHING_TO_ISSUE'
      WHEN COUNT(b.requisition_line_id) > 0
           AND COALESCE(SUM(b.pending_qty), 0) <= 0
        THEN 'ISSUED'
      ELSE 'PENDING'
    END                                                                        AS store_status,
    SUM(b.approved_qty)::NUMERIC(18, 4)                AS total_approved_qty
FROM requisition_headers rh
LEFT JOIN v_requisition_line_balance b ON b.requisition_id = rh.id
GROUP BY rh.id, rh.requisition_no, rh.status, rh.requisition_date,
         rh.hod_decided_at, rh.hod_decision_reason, rh.hod_user_id;
