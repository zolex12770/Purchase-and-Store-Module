/**
 * Line-level HOD approval of purchase indents (owner rules of 2026-11-30, migration 067).
 *
 *   - A line's approval is its own decision (purchase_indent_lines.approval_status) when it
 *     has one, else its indent's (header status). v_indent_line_balance.approval_state is
 *     the one derived value every screen and check reads.
 *   - Only an authorised HOD decides: the same authority rule as the header decision
 *     (domain/indent-approval.ts resolveIndentAuthority: Department HOD of the indent's
 *     department, a Purchase HOD, or the Super Admin override). Nobody approves an indent
 *     they raised or requested.
 *   - Only HOD-approved quantity can be ordered: Pending PO Qty = MAX(0, approved - ordered).
 *   - A sheet row is never an approval by itself: verifySheetApproval accepts a sheet
 *     approval only when it names a user who holds HOD authority over the indent, with an
 *     approval date on or after the indent date. Everything else is Pending HOD Approval.
 *
 * Every decision writes one indent_line_approvals row and one audit row per line.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { AuthorizationError, BusinessRuleError, NotFoundError, ValidationError } from '../core/errors.js';
import { auditIn, type AuditActor } from '../core/audit.js';
import { dec, toQty } from './money.js';
import { resolveIndentAuthority, approvalSnapshot, type IndentActor, type IndentAuthority } from './indent-approval.js';
import { recomputeIndentClosure } from './quantities.js';

export type LineApprovalState = 'DRAFT' | 'PENDING_HOD' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

/** "Mr. Naresh  Patel" -> "naresh patel": honorifics and spacing never decide a match. */
export function normalizePersonName(name: string | null | undefined): string {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(mr|mrs|ms|miss|dr|shri|smt)\s+/, '')
    .trim();
}

/**
 * The one active user an employee ID or a name identifies, or null (no match, or more than
 * one: an ambiguous name is never guessed).
 */
export async function resolveUserByNameOrId(
  q: Queryable, text: string | null | undefined,
): Promise<{ id: number; employee_id: string; employee_name: string } | null> {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const byId = await txQuery<{ id: number; employee_id: string; employee_name: string }>(
    q,
    `SELECT id, employee_id, employee_name FROM users
      WHERE upper(btrim(employee_id)) = upper($1) AND deleted_at IS NULL`,
    [raw],
  );
  if (byId.length === 1) return { ...byId[0]!, id: Number(byId[0]!.id) };
  const norm = normalizePersonName(raw);
  if (!norm) return null;
  const all = await txQuery<{ id: number; employee_id: string; employee_name: string }>(
    q, 'SELECT id, employee_id, employee_name FROM users WHERE deleted_at IS NULL', [],
  );
  const hits = all.filter((u) => normalizePersonName(u.employee_name) === norm);
  return hits.length === 1 ? { ...hits[0]!, id: Number(hits[0]!.id) } : null;
}

export type SheetApprovalVerdict =
  | { verified: true; userId: number; name: string; authority: IndentAuthority; decidedAt: string }
  | { verified: false; reason: string };

/** Parses a sheet date (YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY) to YYYY-MM-DD, else null. */
export function parseApprovalDate(text: string | null | undefined): string | null {
  const t = String(text ?? '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(t);
  if (m) return `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  return null;
}

/**
 * Decides whether a sheet's approval cells are a valid, verifiable HOD approval. They are only
 * when the "Indent Approval" cell names a user (employee ID or exact name, optionally after
 * "Approved by") who holds HOD authority over the indent's department (Department HOD or
 * Purchase HOD; the Super Admin override is not sheet evidence), who is not the requester,
 * and the approval date is a real date on or after the indent date. A bare "Approved",
 * "Yes" or an empty cell names nobody and is NOT an approval.
 */
export async function verifySheetApproval(
  q: Queryable,
  input: { approval: string; approvedDate: string; indentDate: string; departmentId: number | null; requesterUserId?: number | null },
): Promise<SheetApprovalVerdict> {
  const cell = String(input.approval ?? '').trim();
  if (!cell) return { verified: false, reason: 'The sheet\'s Indent Approval is empty.' };
  const named = cell.replace(/^approved\s*(by)?\s*[:\-–]?\s*/i, '').trim();
  if (!named || /^(yes|ok|done|approved|y)$/i.test(named)) {
    return { verified: false, reason: `The sheet's Indent Approval ("${cell}") names no approver.` };
  }
  const user = await resolveUserByNameOrId(q, named);
  if (!user) return { verified: false, reason: `The approver "${named}" matches no single user.` };
  if (input.requesterUserId != null && Number(input.requesterUserId) === user.id) {
    return { verified: false, reason: `The approver ${user.employee_name} is the requester.` };
  }
  const date = parseApprovalDate(input.approvedDate);
  if (!date) return { verified: false, reason: 'The sheet\'s Approved Date is missing or not a date.' };
  if (input.indentDate && date < input.indentDate) {
    return { verified: false, reason: `The Approved Date ${date} is before the indent date ${input.indentDate}.` };
  }
  const roles = (await txQuery<{ code: string }>(
    q,
    `SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id AND r.is_active = TRUE
      WHERE ur.user_id = $1`,
    [user.id],
  )).map((r) => r.code);
  const auth = await resolveIndentAuthority(q, { id: user.id, roles, isSuperAdmin: false }, input.departmentId);
  if (auth.authority !== 'DEPARTMENT_HOD' && auth.authority !== 'PURCHASE_HOD') {
    return { verified: false, reason: `${user.employee_name} is not an HOD of this indent's department or a Purchase HOD.` };
  }
  return { verified: true, userId: user.id, name: user.employee_name, authority: auth.authority, decidedAt: date };
}

interface LockedLine {
  indent_line_id: number;
  indent_id: number;
  indent_no: string;
  line_no: number;
  item_code: string;
  indent_qty: string;
  ordered_qty: string;
  is_closed: boolean;
  approval_state: LineApprovalState;
  approved_qty: string;
  header_status: string;
  department_id: number | null;
  requested_by_user_id: number | null;
  requester_user_id: number | null;
}

async function lockLine(q: Queryable, indentLineId: number): Promise<LockedLine> {
  const head = await txQueryOne<{ indent_id: number }>(
    q, 'SELECT indent_id FROM purchase_indent_lines WHERE id = $1', [indentLineId],
  );
  if (!head) throw NotFoundError(`Indent line ${indentLineId}`);
  // Header first, then the line: the same order as every other writer of this indent.
  await q.query('SELECT id FROM purchase_indent_headers WHERE id = $1 FOR UPDATE', [head.indent_id]);
  await q.query('SELECT id FROM purchase_indent_lines WHERE id = $1 FOR UPDATE', [indentLineId]);
  const row = await txQueryOne<LockedLine>(
    q,
    `SELECT v.indent_line_id, v.indent_id, v.indent_no, v.line_no, v.item_code, v.indent_qty, v.ordered_qty,
            v.is_closed, v.approval_state, v.approved_qty,
            h.status AS header_status, h.department_id AS department_id,
            h.requested_by_user_id, h.requester_user_id
       FROM v_indent_line_balance v
       JOIN purchase_indent_headers h ON h.id = v.indent_id
      WHERE v.indent_line_id = $1`,
    [indentLineId],
  );
  if (!row) throw NotFoundError(`Indent line ${indentLineId}`);
  return row;
}

export interface LineDecisionContext {
  actor: IndentActor;
  audit: AuditActor;
}

async function writeLineHistory(
  q: Queryable,
  line: { indent_line_id: number; indent_id: number },
  entry: {
    action: 'MARK_PENDING' | 'APPROVE' | 'REJECT' | 'SHORT_CLOSE' | 'REOPEN';
    from: string | null; to: string | null; qty: string | null; reason: string | null;
    actorId: number | null; roles: readonly string[]; authority: string | null;
    source: 'API' | 'CORRECTION' | 'GOOGLE_SYNC'; runId?: string | null;
  },
): Promise<void> {
  const snap = entry.actorId != null ? await approvalSnapshot(q, entry.actorId, entry.roles, null) : null;
  await q.query(
    `INSERT INTO indent_line_approvals
       (indent_line_id, indent_id, action, from_state, to_state, qty, reason,
        actor_user_id, actor_employee_id, actor_name, actor_roles, authority, source, run_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      line.indent_line_id, line.indent_id, entry.action, entry.from, entry.to, entry.qty, entry.reason,
      entry.actorId, snap?.actorEmployeeId ?? null, snap?.actorName ?? null, [...entry.roles],
      entry.authority, entry.source, entry.runId ?? null,
    ],
  );
}
export { writeLineHistory };

/**
 * After line decisions: an indent still PENDING_APPROVAL whose every open line is decided
 * takes the outcome — APPROVED when any line was approved, else REJECTED — with one
 * indent_approvals row; then closure is recomputed (a rejected last line can complete it).
 */
export async function settleIndentAfterLineDecisions(
  q: Queryable, indentId: number, ctx: LineDecisionContext, reason: string | null,
): Promise<void> {
  const h = await txQueryOne<{ status: string; indent_no: string; department_id: number | null; pending: number; approved: number }>(
    q,
    `SELECT h.status, h.indent_no, h.department_id, b.pending_hod_line_count AS pending, b.approved_line_count AS approved
       FROM purchase_indent_headers h JOIN v_indent_header_balance b ON b.indent_id = h.id WHERE h.id = $1`,
    [indentId],
  );
  if (!h) return;
  if (h.status === 'PENDING_APPROVAL' && Number(h.pending) === 0) {
    const to = Number(h.approved) > 0 ? 'APPROVED' : 'REJECTED';
    const auth = await resolveIndentAuthority(q, ctx.actor, h.department_id);
    if (to === 'APPROVED') {
      await q.query(
        `UPDATE purchase_indent_headers
            SET status = 'APPROVED', approved_at = now(), approved_by = $2,
                rejected_at = NULL, rejected_by = NULL, rejection_reason = NULL, updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [indentId, ctx.actor.id],
      );
    } else {
      await q.query(
        `UPDATE purchase_indent_headers
            SET status = 'REJECTED', rejected_at = now(), rejected_by = $2, rejection_reason = $3,
                updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [indentId, ctx.actor.id, reason?.trim() || 'Every line was rejected by the HOD.'],
      );
    }
    const snap = await approvalSnapshot(q, ctx.actor.id, ctx.actor.roles, auth);
    await q.query(
      `INSERT INTO indent_approvals
         (indent_id, action, actor_user_id, reason, from_status, to_status,
          actor_employee_id, actor_name, actor_roles, actor_department_id, actor_department_name,
          indent_department_id, indent_department_name, authority)
       VALUES ($1,$2,$3,$4,'PENDING_APPROVAL',$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        indentId, to === 'APPROVED' ? 'APPROVE' : 'REJECT', ctx.actor.id,
        to === 'APPROVED' ? 'Every line decided at line level.' : (reason?.trim() || 'Every line was rejected by the HOD.'),
        to, snap.actorEmployeeId, snap.actorName, snap.actorRoles, snap.actorDepartmentId, snap.actorDepartmentName,
        snap.indentDepartmentId, snap.indentDepartmentName, snap.authority,
      ],
    );
    await auditIn(q, {
      actor: ctx.audit, action: to === 'APPROVED' ? 'APPROVE' : 'REJECT', entity: 'purchase_indent',
      entityId: indentId, entityLabel: h.indent_no,
      before: { status: 'PENDING_APPROVAL' }, after: { status: to, by: 'line decisions' },
      message: to === 'APPROVED' ? 'Every line decided at line level.' : reason,
    });
  }
  await recomputeIndentClosure(q, indentId);
}

async function assertMayDecide(q: Queryable, line: LockedLine, ctx: LineDecisionContext, approving: boolean): Promise<IndentAuthority> {
  const auth = await resolveIndentAuthority(q, ctx.actor, line.department_id);
  if (!auth.authority) {
    throw AuthorizationError(auth.blockedReason ?? `You cannot decide indent ${line.indent_no}.`);
  }
  if (approving && !ctx.actor.isSuperAdmin
      && (line.requested_by_user_id === ctx.actor.id || line.requester_user_id === ctx.actor.id)) {
    throw BusinessRuleError(
      `You cannot approve indent ${line.indent_no}: you raised or requested it. Another authorised approver must decide it.`,
    );
  }
  return auth.authority;
}

function assertPending(line: LockedLine): void {
  if (line.is_closed) {
    throw BusinessRuleError(`Line ${line.line_no} of indent ${line.indent_no} (${line.item_code}) is closed.`);
  }
  if (line.approval_state !== 'PENDING_HOD') {
    throw BusinessRuleError(
      `Line ${line.line_no} of indent ${line.indent_no} (${line.item_code}) is ${line.approval_state.replace(/_/g, ' ').toLowerCase()}, not awaiting HOD approval.`,
      { approvalState: line.approval_state },
    );
  }
}

/** HOD approval of indent lines, each for its full quantity or a smaller approved quantity. */
export async function approveIndentLines(
  q: Queryable,
  items: { indentLineId: number; approvedQty?: string | number | null }[],
  ctx: LineDecisionContext,
  remarks: string | null,
): Promise<{ approved: number; indents: Set<number> }> {
  const indents = new Set<number>();
  for (const it of items) {
    const line = await lockLine(q, it.indentLineId);
    assertPending(line);
    const authority = await assertMayDecide(q, line, ctx, true);
    const qty = it.approvedQty == null || String(it.approvedQty).trim() === '' ? dec(line.indent_qty) : dec(String(it.approvedQty));
    if (qty.lessThanOrEqualTo(0) || qty.greaterThan(dec(line.indent_qty))) {
      throw ValidationError(
        `Line ${line.line_no} of indent ${line.indent_no}: the approved quantity must be more than 0 and at most the indent quantity ${toQty(line.indent_qty)}.`,
        [{ field: 'approvedQty', message: 'Between 0 (exclusive) and the indent quantity.' }],
      );
    }
    await q.query(
      `UPDATE purchase_indent_lines
          SET approval_status = 'APPROVED', approved_qty = $2, approval_decided_by = $3, approval_decided_at = now(),
              approval_reason = $4, approval_authority = $5, approval_source = 'HOD_DECISION', updated_at = now()
        WHERE id = $1`,
      [line.indent_line_id, toQty(qty), ctx.actor.id, remarks, authority],
    );
    await writeLineHistory(q, line, {
      action: 'APPROVE', from: 'PENDING_HOD', to: 'APPROVED', qty: toQty(qty), reason: remarks,
      actorId: ctx.actor.id, roles: ctx.actor.roles, authority, source: 'API',
    });
    await auditIn(q, {
      actor: ctx.audit, action: 'APPROVE', entity: 'purchase_indent_line', entityId: line.indent_line_id,
      entityLabel: `${line.indent_no} L${line.line_no}`,
      before: { approvalState: 'PENDING_HOD', approvedQty: null },
      after: { approvalState: 'APPROVED', approvedQty: toQty(qty), indentQty: toQty(line.indent_qty), authority },
      message: remarks,
    });
    indents.add(Number(line.indent_id));
  }
  for (const id of indents) await settleIndentAfterLineDecisions(q, id, ctx, null);
  return { approved: items.length, indents };
}

/** HOD rejection of indent lines; reason is optional and persisted when provided. */
export async function rejectIndentLines(
  q: Queryable, indentLineIds: number[], reason: string, ctx: LineDecisionContext,
): Promise<{ rejected: number; indents: Set<number> }> {
  const trimmedReason = (reason ?? '').trim();
  const indents = new Set<number>();
  for (const id of indentLineIds) {
    const line = await lockLine(q, id);
    assertPending(line);
    const authority = await assertMayDecide(q, line, ctx, false);
    const erpOrdered = await txQueryOne<{ n: number }>(
      q,
      `SELECT COUNT(*)::int AS n FROM po_indent_sources s
         JOIN purchase_order_lines pol ON pol.id = s.po_line_id
         JOIN purchase_order_headers poh ON poh.id = pol.po_id
        WHERE s.indent_line_id = $1 AND poh.status <> 'CANCELLED' AND poh.created_by IS NOT NULL`,
      [id],
    );
    if (Number(erpOrdered?.n ?? 0) > 0) {
      throw BusinessRuleError(`Line ${line.line_no} of indent ${line.indent_no} is on an ERP purchase order; cancel that order first.`);
    }
    await q.query(
      `UPDATE purchase_indent_lines
          SET approval_status = 'REJECTED', approved_qty = NULL, approval_decided_by = $2, approval_decided_at = now(),
              approval_reason = $3, approval_authority = $4, approval_source = 'HOD_DECISION', updated_at = now()
        WHERE id = $1`,
      [id, ctx.actor.id, trimmedReason || null, authority],
    );
    await writeLineHistory(q, line, {
      action: 'REJECT', from: 'PENDING_HOD', to: 'REJECTED', qty: null, reason: trimmedReason || null,
      actorId: ctx.actor.id, roles: ctx.actor.roles, authority, source: 'API',
    });
    await auditIn(q, {
      actor: ctx.audit, action: 'REJECT', entity: 'purchase_indent_line', entityId: id,
      entityLabel: `${line.indent_no} L${line.line_no}`,
      before: { approvalState: 'PENDING_HOD' }, after: { approvalState: 'REJECTED', authority },
      message: trimmedReason || `Rejected line ${line.line_no} of indent ${line.indent_no}.`,
    });
    indents.add(Number(line.indent_id));
  }
  for (const iid of indents) await settleIndentAfterLineDecisions(q, iid, ctx, trimmedReason || null);
  return { rejected: indentLineIds.length, indents };
}

/**
 * Short-closes one indent line: its remaining (unordered) quantity is released and the line
 * counts as complete. Refused for a line already closed. Reopen undoes it (reason required).
 */
export async function setIndentLineClosed(
  q: Queryable, indentId: number, indentLineId: number, close: boolean, reason: string, ctx: LineDecisionContext,
): Promise<{ indentNo: string; lineNo: number }> {
  const trimmedReason = (reason ?? '').trim();
  const line = await lockLine(q, indentLineId);
  if (Number(line.indent_id) !== indentId) throw NotFoundError(`Indent line ${indentLineId} of this indent`);
  if (['DRAFT', 'CANCELLED', 'REJECTED'].includes(line.header_status)) {
    throw BusinessRuleError(`Indent ${line.indent_no} is ${line.header_status.toLowerCase()}; its lines cannot be ${close ? 'short-closed' : 'reopened'}.`);
  }
  if (close && line.is_closed) throw BusinessRuleError(`Line ${line.line_no} of indent ${line.indent_no} is already closed.`);
  if (!close && !line.is_closed) throw BusinessRuleError(`Line ${line.line_no} of indent ${line.indent_no} is not closed.`);
  await q.query(
    close
      ? `UPDATE purchase_indent_lines SET is_closed = TRUE, closed_reason = $2, closed_at = now(), closed_by = $3, updated_at = now() WHERE id = $1`
      : `UPDATE purchase_indent_lines SET is_closed = FALSE, closed_reason = NULL, closed_at = NULL, closed_by = NULL, updated_at = now() WHERE id = $1`,
    close ? [indentLineId, trimmedReason || null, ctx.actor.id] : [indentLineId],
  );
  await writeLineHistory(q, line, {
    action: close ? 'SHORT_CLOSE' : 'REOPEN', from: close ? 'OPEN' : 'CLOSED', to: close ? 'CLOSED' : 'OPEN',
    qty: toQty(dec(line.indent_qty).minus(dec(line.ordered_qty)).greaterThan(0) ? dec(line.indent_qty).minus(dec(line.ordered_qty)) : dec(0)),
    reason: trimmedReason || null, actorId: ctx.actor.id, roles: ctx.actor.roles, authority: null, source: 'API',
  });
  await auditIn(q, {
    actor: ctx.audit, action: close ? 'CLOSE' : 'REOPEN', entity: 'purchase_indent_line', entityId: indentLineId,
    entityLabel: `${line.indent_no} L${line.line_no}`,
    before: { isClosed: line.is_closed, orderedQty: line.ordered_qty, indentQty: line.indent_qty },
    after: { isClosed: close },
    message: trimmedReason || `${close ? 'Short-closed' : 'Reopened'} line ${line.line_no} of indent ${line.indent_no}.`,
  });
  await recomputeIndentClosure(q, indentId);
  return { indentNo: line.indent_no, lineNo: Number(line.line_no) };
}
