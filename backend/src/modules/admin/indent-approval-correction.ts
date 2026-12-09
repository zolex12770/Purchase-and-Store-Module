/**
 * Indent approval correction (owner rule 1, 2026-11-30): sheet-imported indent lines that
 * still have quantity to order and carry NO verifiable approval go to "Pending HOD Approval".
 *
 * Why: migration 052 set every sheet-imported indent to APPROVED (approved_by NULL, approved_at
 * = indent date) so its lines became orderable. The business sheet's "Indent Approval" and
 * "Status" columns are empty on every row and its "Approved Date" only repeats "Date", so no
 * imported line has approval evidence. Owner: imported indents must not be HOD-approved
 * automatically; only a valid, verifiable approval by an authorised HOD qualifies a line for PO.
 *
 * A line is moved only when ALL hold:
 *   - its indent was imported (created_by IS NULL), is APPROVED, and has no ERP approver
 *     (approved_by IS NULL) and no APPROVE act in indent_approvals;
 *   - the line has no line-level decision yet (approval_status IS NULL) and is not closed;
 *   - quantity is still not on a purchase order (indent_qty - ordered > 0);
 *   - no ERP purchase order (created_by set, not cancelled) draws on it (left for review).
 * Never touched: fully ordered or closed lines, headers, history, POs, GRNs, stock.
 * Partly ordered lines keep their sheet purchase orders; those POs then appear on the
 * exception list (v_po_unapproved_indent_sources) until the HOD decides the line.
 *
 * Dry run first (default): every line with its before/after, counts and a selectionHash.
 * Apply: the typed confirmation + the dry run's hash; refused (409) when the data moved.
 * One audit row and one indent_line_approvals row per line, plus a summary audit row.
 * A re-run finds nothing (the moved lines have a line-level state now).
 */
import { createHash, randomUUID } from 'node:crypto';
import { txQuery, type Queryable } from '../../db/index.js';
import { ConflictError } from '../../core/errors.js';
import { auditIn, type AuditActor } from '../../core/audit.js';
import { dec, toQty } from '../../domain/money.js';

export const INDENT_APPROVAL_CONFIRM = 'MOVE UNVERIFIED INDENT LINES TO HOD APPROVAL';

export const CORRECTION_REASON =
  'No verifiable HOD approval: imported from the business sheet with an empty Indent Approval; '
  + 'the automatic approval of migration 052 is not an HOD approval.';

export interface CorrectionRow {
  indentLineId: number;
  indentId: number;
  indentNo: string;
  indentDate: string;
  lineNo: number;
  itemCode: string;
  itemDescription: string;
  departmentName: string | null;
  indentQty: string;
  orderedQty: string;
  pendingQty: string;
  orderStatus: string;
  sheetPoLines: number;
  before: { approvalState: string; approvalEvidence: string; pendingPoQty: string };
  after: { approvalState: 'PENDING_HOD'; pendingPoQty: string };
}

export interface CorrectionPlan {
  rows: CorrectionRow[];
  totals: {
    lines: number; indents: number; notOrderedLines: number; partiallyOrderedLines: number;
    pendingQty: string; orderedQtyOnMovedLines: string; sheetPoLinesFlagged: number;
    untouched: { fullyOrderedImportedLines: number; closedImportedLines: number; erpOrderedLines: number; decidedLines: number; erpApprovedOrOtherStatusLines: number };
  };
  selectionHash: string;
}

const CANDIDATES = `
  FROM v_indent_line_balance v
  JOIN purchase_indent_headers h ON h.id = v.indent_id
  JOIN purchase_indent_lines il ON il.id = v.indent_line_id
  LEFT JOIN lookups d ON d.id = v.department_id`;

const IMPORTED_UNAPPROVED = `h.created_by IS NULL AND h.status = 'APPROVED' AND h.approved_by IS NULL
  AND NOT EXISTS (SELECT 1 FROM indent_approvals a WHERE a.indent_id = h.id AND a.action = 'APPROVE')`;

const ERP_ORDERED = `EXISTS (SELECT 1 FROM po_indent_sources s
    JOIN purchase_order_lines pol ON pol.id = s.po_line_id
    JOIN purchase_order_headers poh ON poh.id = pol.po_id
   WHERE s.indent_line_id = v.indent_line_id AND poh.status <> 'CANCELLED' AND poh.created_by IS NOT NULL)`;

export async function planIndentApprovalCorrection(q: Queryable): Promise<CorrectionPlan> {
  const raw = await txQuery<{
    indent_line_id: string; indent_id: string; indent_no: string; indent_date: string; line_no: number;
    item_code: string; item_description: string; department_name: string | null; indent_qty: string;
    ordered_qty: string; pending_qty: string; pending_po_qty: string; order_status: string;
    approval_state: string; approval_evidence: string; header_status: string; sheet_po_lines: number;
  }>(
    q,
    `SELECT v.indent_line_id, v.indent_id, v.indent_no, v.indent_date::text AS indent_date, v.line_no, v.item_code,
            v.item_description, d.name AS department_name, v.indent_qty::text AS indent_qty, v.ordered_qty::text AS ordered_qty,
            v.pending_qty::text AS pending_qty, v.pending_po_qty::text AS pending_po_qty, v.order_status, v.approval_state,
            v.approval_evidence, h.status AS header_status,
            (SELECT COUNT(*)::int FROM po_indent_sources s
               JOIN purchase_order_lines pol ON pol.id = s.po_line_id
               JOIN purchase_order_headers poh ON poh.id = pol.po_id
              WHERE s.indent_line_id = v.indent_line_id AND poh.status <> 'CANCELLED' AND poh.created_by IS NULL) AS sheet_po_lines
       ${CANDIDATES}
      WHERE ${IMPORTED_UNAPPROVED}
        AND il.approval_status IS NULL
        AND NOT il.is_closed
        AND v.pending_qty > 0
        AND NOT ${ERP_ORDERED}
      ORDER BY v.indent_line_id`,
  );
  const rows: CorrectionRow[] = raw.map((r) => ({
    indentLineId: Number(r.indent_line_id),
    indentId: Number(r.indent_id),
    indentNo: r.indent_no,
    indentDate: r.indent_date,
    lineNo: Number(r.line_no),
    itemCode: r.item_code,
    itemDescription: r.item_description,
    departmentName: r.department_name,
    indentQty: toQty(r.indent_qty),
    orderedQty: toQty(r.ordered_qty),
    pendingQty: toQty(r.pending_qty),
    orderStatus: r.order_status,
    sheetPoLines: Number(r.sheet_po_lines),
    before: { approvalState: r.approval_state, approvalEvidence: r.approval_evidence, pendingPoQty: toQty(r.pending_po_qty) },
    after: { approvalState: 'PENDING_HOD', pendingPoQty: toQty(0) },
  }));

  const untouched = (await txQuery<Record<string, number>>(
    q,
    `SELECT COUNT(*) FILTER (WHERE ${IMPORTED_UNAPPROVED} AND il.approval_status IS NULL AND NOT il.is_closed AND v.pending_qty <= 0)::int AS "fullyOrderedImportedLines",
            COUNT(*) FILTER (WHERE h.created_by IS NULL AND il.is_closed)::int AS "closedImportedLines",
            COUNT(*) FILTER (WHERE ${IMPORTED_UNAPPROVED} AND il.approval_status IS NULL AND NOT il.is_closed AND v.pending_qty > 0 AND ${ERP_ORDERED})::int AS "erpOrderedLines",
            COUNT(*) FILTER (WHERE h.created_by IS NULL AND il.approval_status IS NOT NULL)::int AS "decidedLines",
            COUNT(*) FILTER (WHERE h.created_by IS NULL AND NOT (${IMPORTED_UNAPPROVED}))::int AS "erpApprovedOrOtherStatusLines"
       ${CANDIDATES}`,
  ))[0] ?? {};

  let pending = dec(0);
  let ordered = dec(0);
  for (const r of rows) { pending = pending.plus(dec(r.pendingQty)); ordered = ordered.plus(dec(r.orderedQty)); }
  const totals: CorrectionPlan['totals'] = {
    lines: rows.length,
    indents: new Set(rows.map((r) => r.indentId)).size,
    notOrderedLines: rows.filter((r) => dec(r.orderedQty).lessThanOrEqualTo(0)).length,
    partiallyOrderedLines: rows.filter((r) => dec(r.orderedQty).greaterThan(0)).length,
    pendingQty: toQty(pending),
    orderedQtyOnMovedLines: toQty(ordered),
    sheetPoLinesFlagged: rows.reduce((n, r) => n + r.sheetPoLines, 0),
    untouched: {
      fullyOrderedImportedLines: Number(untouched.fullyOrderedImportedLines ?? 0),
      closedImportedLines: Number(untouched.closedImportedLines ?? 0),
      erpOrderedLines: Number(untouched.erpOrderedLines ?? 0),
      decidedLines: Number(untouched.decidedLines ?? 0),
      erpApprovedOrOtherStatusLines: Number(untouched.erpApprovedOrOtherStatusLines ?? 0),
    },
  };
  const selectionHash = createHash('sha256')
    .update(JSON.stringify(rows.map((r) => [r.indentLineId, r.indentId, r.indentQty, r.orderedQty, r.before.approvalState, r.sheetPoLines])))
    .digest('hex');
  return { rows, totals, selectionHash };
}

export async function applyIndentApprovalCorrection(
  tx: Queryable, opts: { expectedHash: string; actor: AuditActor },
): Promise<{ plan: CorrectionPlan; runId: string; written: number }> {
  // Hold the lines, their headers and the PO links still between the check and the writes.
  await tx.query('LOCK TABLE purchase_indent_headers, purchase_indent_lines, po_indent_sources IN SHARE ROW EXCLUSIVE MODE');
  const plan = await planIndentApprovalCorrection(tx);
  if (plan.selectionHash !== opts.expectedHash) {
    throw ConflictError('The indent lines changed since the dry run (selectionHash differs). Nothing was written; run the dry run again.');
  }
  const runId = `IAC-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
  let written = 0;
  for (const r of plan.rows) {
    const upd = await txQuery<{ id: string }>(
      tx,
      `UPDATE purchase_indent_lines
          SET approval_status = 'PENDING_HOD', approval_source = 'CORRECTION_067', approval_reason = $2, updated_at = now()
        WHERE id = $1 AND approval_status IS NULL AND NOT is_closed
        RETURNING id`,
      [r.indentLineId, CORRECTION_REASON],
    );
    if (upd.length !== 1) throw ConflictError(`Indent line ${r.indentLineId} changed during the correction. Nothing was written.`);
    await tx.query(
      `INSERT INTO indent_line_approvals (indent_line_id, indent_id, action, from_state, to_state, qty, reason, actor_user_id,
                                          actor_employee_id, actor_name, source, run_id)
       VALUES ($1, $2, 'MARK_PENDING', $3, 'PENDING_HOD', $4, $5, $6, $7, $8, 'CORRECTION', $9)`,
      [r.indentLineId, r.indentId, r.before.approvalState, r.pendingQty, CORRECTION_REASON,
        opts.actor.userId ?? null, opts.actor.employeeId ?? null, opts.actor.name ?? null, runId],
    );
    await auditIn(tx, {
      actor: opts.actor,
      action: 'UPDATE',
      entity: 'purchase_indent_line',
      entityId: r.indentLineId,
      entityLabel: `${r.indentNo} L${r.lineNo}`,
      before: { approvalStatus: null, approvalState: r.before.approvalState, approvalEvidence: r.before.approvalEvidence, pendingPoQty: r.before.pendingPoQty, indentQty: r.indentQty, orderedQty: r.orderedQty },
      after: { approvalStatus: 'PENDING_HOD', approvalState: 'PENDING_HOD', pendingPoQty: r.after.pendingPoQty, approvalSource: 'CORRECTION_067' },
      message: `Indent approval correction ${runId}: ${CORRECTION_REASON}`,
    });
    written += 1;
  }
  await auditIn(tx, {
    actor: opts.actor,
    action: 'SYNC_REPAIR',
    entity: 'indent_approval_correction',
    entityLabel: runId,
    after: { runId, selectionHash: plan.selectionHash, totals: plan.totals, written },
    message: `Indent approval correction ${runId}: ${written} imported line(s) without verifiable approval moved to Pending HOD Approval `
      + `(${plan.totals.notOrderedLines} not ordered, ${plan.totals.partiallyOrderedLines} partly ordered; ${plan.totals.pendingQty} pending qty). `
      + 'Fully ordered and closed lines, headers, history and purchase orders were not touched.',
  });
  return { plan, runId, written };
}
