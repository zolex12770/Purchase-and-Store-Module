/**
 * Amending an APPROVED indent (owner directive 5-Dec-2026, Part 2 "allow editing after approval").
 *
 * A user holding indent.adjust and the indent's approval authority (domain/indent-edit-rights.ts) may
 * add lines, remove lines, and change a line's item, quantity, unit, rate and details. The indent stays
 * APPROVED and its approval history stays as it is; only what the amendment changes is decided again:
 *
 *   - A line the amendment does not change keeps its decision.
 *   - A quantity REDUCED keeps the line's decision; an approved quantity above the new quantity is
 *     brought down to it (an HOD's partial approval below it is kept).
 *   - A quantity RAISED, another item or another unit, and a NEW line are decided again for the new
 *     quantity: approved by the amender (a line-approval row with the reason, source CORRECTION) when
 *     they may approve this indent (not their own, unless a Super Admin), otherwise sent back to the
 *     HOD queue (PENDING_HOD). Never silently approved: a new line used to inherit the header's
 *     APPROVED (approval_status NULL) and became orderable at once.
 *   - A line a purchase order (draft or issued) draws on keeps its item and unit, cannot go below what
 *     the orders hold, cannot be removed (short-close it, or change the order first), and cannot be
 *     sent back to the HOD (the order's draw would lose its approval).
 *   - A short-closed line keeps its item, quantity and unit (reopen it first) and cannot be removed.
 *   - Saved lines keep their line numbers; new lines are numbered after the highest (purchase orders
 *     and the Google Sheet refer to indent line numbers). A removed line's approval rows go with it
 *     (they cascade), so the audit row keeps a full copy of the line and of that history.
 *
 * Stock, purchase orders, GRNs and Pending GRN are never written here; the balances that depend on the
 * indent (Pending PO, ordered, closure) are views, and the caller recomputes the indent's closure.
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { AppError, ValidationError } from '../../core/errors.js';
import { dec, toQty, toRate } from '../../domain/money.js';
import { writeLineHistory } from '../../domain/indent-line-approval.js';
import type { IndentActor } from '../../domain/indent-approval.js';
import type { IndentAmendRight } from '../../domain/indent-edit-rights.js';
import type { LineSnapshot } from '../../core/line-diff.js';
import type { MachineScope } from '../urs/machines.js';
import { machineForLine, machineParams } from './urs-lines.js';

export interface AmendLineInput {
  id?: number | null;
  itemId: number;
  indentQty: string | number;
  uomId?: number | null;
  itemSpecification: string;
  departmentId?: number | null;
  costCentreId?: number | null;
  estimatedRate?: string | number | null;
  remarks: string;
  /** Migration 148: absent = keep the line's machine (none for a new line); null = clear. */
  machineId?: number | null;
}

export interface AmendItem {
  id: number; item_code: string; item_description: string; uom_id: number | null;
  item_specification: string; department_id: number | null; cost_centre_id: number | null;
  standard_rate: string | null;
}

interface SavedLine {
  id: number; line_no: number; item_id: number; item_code: string; item_description: string;
  indent_qty: string; uom_id: number | null; item_specification: string; remarks: string;
  department_id: number | null; cost_centre_id: number | null; estimated_rate: string | null;
  approval_status: string | null; approved_qty: string | null; is_closed: boolean;
  has_sources: boolean; drawn_qty: string; po_nos: string | null;
  machine_id: number | null; machine_no: string | null; machine_department_id: number | null;
}

/** What one line of the amendment did, for the audit row and the confirmation the user saw. */
export interface AmendLineEffect {
  lineId: number; lineNo: number; itemCode: string;
  effect: 'ADDED' | 'REMOVED' | 'CHANGED' | 'QTY_REDUCED' | 'REAPPROVED' | 'SENT_TO_HOD' | 'UNCHANGED';
  approval: { from: string | null; to: string | null; approvedQtyFrom: string | null; approvedQtyTo: string | null } | null;
}

/** The fields compared in the audit row's old/new values. */
export const INDENT_LINE_FIELDS = [
  'itemCode', 'qty', 'uomId', 'specification', 'remarks', 'estimatedRate', 'departmentId', 'costCentreId',
  'approvalStatus', 'approvedQty', 'machineNo', 'ursNo',
] as const;

/** A full picture of an indent's lines (with what purchase orders draw on each), for the audit trail. */
export async function indentLineSnapshots(q: Queryable, indentId: number): Promise<LineSnapshot[]> {
  const rows = await txQuery<{
    id: number; line_no: number; item_code: string; indent_qty: string; uom_id: number | null;
    item_specification: string; remarks: string; estimated_rate: string | null; department_id: number | null;
    cost_centre_id: number | null; approval_status: string | null; approved_qty: string | null; is_closed: boolean;
    ordered_qty: string; approval_state: string; machine_no: string | null; urs_no: string | null;
  }>(
    q,
    `SELECT l.id, l.line_no, l.item_code, l.indent_qty, l.uom_id, l.item_specification, l.remarks, l.estimated_rate,
            l.department_id, l.cost_centre_id, l.approval_status, l.approved_qty, l.is_closed,
            v.ordered_qty, v.approval_state, l.machine_no,
            (SELECT u.urs_no FROM urs_forms u WHERE u.indent_line_id = l.id) AS urs_no
       FROM purchase_indent_lines l JOIN v_indent_line_balance v ON v.indent_line_id = l.id
      WHERE l.indent_id = $1 ORDER BY l.line_no`,
    [indentId],
  );
  return rows.map((r) => ({
    id: Number(r.id), lineNo: Number(r.line_no), itemCode: r.item_code, qty: toQty(r.indent_qty),
    uomId: r.uom_id == null ? null : Number(r.uom_id), specification: r.item_specification ?? '', remarks: r.remarks ?? '',
    estimatedRate: r.estimated_rate == null ? null : toRate(r.estimated_rate),
    departmentId: r.department_id == null ? null : Number(r.department_id),
    costCentreId: r.cost_centre_id == null ? null : Number(r.cost_centre_id),
    // The line's own decision, or the header's it follows (approval_status NULL).
    approvalStatus: r.approval_status ?? r.approval_state, approvedQty: r.approved_qty == null ? null : toQty(r.approved_qty),
    closed: Boolean(r.is_closed), orderedQty: toQty(r.ordered_qty),
    machineNo: r.machine_no ?? null, ursNo: r.urs_no ?? null,
  }));
}

/** Per line, in the edit form of an amendment: why it is read-only, why its item is fixed, its lowest quantity. */
export function amendLineLocks(l: { is_closed: boolean; has_sources: boolean; drawn_qty: string | number | null; po_nos?: string | null }): {
  lockReason: string | null; itemLockReason: string | null; minQty: string | null;
} {
  if (l.is_closed) return { lockReason: 'short-closed', itemLockReason: null, minQty: null };
  if (!l.has_sources) return { lockReason: null, itemLockReason: null, minQty: null };
  return {
    lockReason: null,
    itemLockReason: `on purchase order ${l.po_nos ?? '(cancelled)'}`,
    minQty: toQty(l.drawn_qty ?? 0),
  };
}

const AMEND_SOURCE = 'AMENDMENT';

function refuse(message: string, field: string, l: { line_no: number; item_code: string }, rule = 'INDENT_AMEND_LINE'): AppError {
  return new AppError('BUSINESS_RULE_VIOLATION', 422, message, {
    issues: [{ field, message }], details: { rule, lineNo: Number(l.line_no), itemCode: l.item_code },
  });
}

/**
 * Saves the lines of an amended indent. Runs inside the caller's transaction, after the header row lock.
 * Returns the effect per line, and full copies of removed lines (with their approval history).
 */
export async function saveAmendedIndentLines(
  tx: Queryable,
  indent: { id: number; indentNo: string; departmentId: number | null; costCentreId: number | null; requiredByDate: string | null },
  lines: readonly AmendLineInput[],
  itemMap: ReadonlyMap<number, AmendItem>,
  ctx: { actor: IndentActor; amend: IndentAmendRight; reason: string; scope: MachineScope },
): Promise<{ effects: AmendLineEffect[]; removed: Record<string, unknown>[]; lineIds: number[] }> {
  const saved = await txQuery<SavedLine>(
    tx,
    `SELECT l.id, l.line_no, l.item_id, l.item_code, l.item_description, l.indent_qty, l.uom_id,
            l.item_specification, l.remarks, l.department_id, l.cost_centre_id, l.estimated_rate,
            l.approval_status, l.approved_qty, l.is_closed, l.machine_id, l.machine_no, l.machine_department_id,
            EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.indent_line_id = l.id) AS has_sources,
            COALESCE((SELECT SUM(s.consumed_qty) FROM po_indent_sources s
                        JOIN purchase_order_lines spl ON spl.id = s.po_line_id
                        JOIN purchase_order_headers sph ON sph.id = spl.po_id
                       WHERE s.indent_line_id = l.id AND sph.status <> 'CANCELLED'), 0) AS drawn_qty,
            (SELECT string_agg(DISTINCT sph.po_no, ', ') FROM po_indent_sources s
               JOIN purchase_order_lines spl ON spl.id = s.po_line_id
               JOIN purchase_order_headers sph ON sph.id = spl.po_id
              WHERE s.indent_line_id = l.id) AS po_nos
       FROM purchase_indent_lines l
      WHERE l.indent_id = $1
      ORDER BY l.line_no
        FOR UPDATE OF l`,
    [indent.id],
  );
  const byId = new Map(saved.map((l) => [Number(l.id), l]));
  const reasonText = `Amended after approval: ${ctx.reason}`;
  const no = indent.indentNo;

  // 1. Every line sent with an id is a line of this indent, sent once.
  const sentIds = new Set<number>();
  lines.forEach((line, i) => {
    if (line.id == null) return;
    const id = Number(line.id);
    if (!byId.has(id)) {
      throw ValidationError(`Line ${i + 1} does not belong to indent ${no}. Reload the indent and amend it again.`, [
        { field: `lines.${i}.id`, message: 'Not a line of this indent.' },
      ]);
    }
    if (sentIds.has(id)) {
      throw ValidationError(`Line ${i + 1} is sent twice. Reload the indent and amend it again.`, [
        { field: `lines.${i}.id`, message: 'Sent twice.' },
      ]);
    }
    sentIds.add(id);
  });

  // 2. Removed lines: only one nothing draws on and that is not short-closed.
  const removedLines = saved.filter((s) => !sentIds.has(Number(s.id)));
  for (const s of removedLines) {
    if (s.has_sources) {
      throw refuse(
        `Line ${s.line_no} (${s.item_code}) of indent ${no} is on purchase order ${s.po_nos ?? ''} and cannot be removed. ` +
        'Reduce or remove that order line first, or short-close this indent line. Nothing was saved.',
        'lines', s, 'INDENT_AMEND_LINE_ON_PO',
      );
    }
    if (s.is_closed) {
      throw refuse(`Line ${s.line_no} (${s.item_code}) of indent ${no} is short-closed and cannot be removed. Nothing was saved.`, 'lines', s);
    }
  }
  if (removedLines.length === saved.length && !lines.some((l) => l.id == null)) {
    // Unreachable through the schema (min 1 line), kept for clarity.
    throw ValidationError('An amended indent keeps at least one line.');
  }

  // 3. Decide each kept line before writing anything (a refusal leaves nothing half-done).
  type Plan = {
    s: SavedLine; line: AmendLineInput; i: number; newQty: string; itemChanged: boolean; unitChanged: boolean;
    action: 'KEEP' | 'CLAMP' | 'REDECIDE';
  };
  const plans: Plan[] = [];
  lines.forEach((line, i) => {
    if (line.id == null) return;
    const s = byId.get(Number(line.id))!;
    const newQty = toQty(line.indentQty);
    const itemChanged = Number(line.itemId) !== Number(s.item_id);
    const unitChanged = line.uomId != null && Number(line.uomId) !== Number(s.uom_id ?? 0);
    const qtyDelta = dec(newQty).minus(dec(s.indent_qty));
    if (s.is_closed && (itemChanged || unitChanged || !qtyDelta.isZero())) {
      throw refuse(
        `Line ${s.line_no} (${s.item_code}) of indent ${no} is short-closed: its item, quantity and unit cannot change. Reopen the line first. Nothing was saved.`,
        `lines.${i}.indentQty`, s,
      );
    }
    if (s.has_sources && (itemChanged || unitChanged)) {
      throw refuse(
        `Line ${s.line_no} (${s.item_code}) of indent ${no} is on purchase order ${s.po_nos ?? ''}: its item and unit cannot change. ` +
        'Add the other item as a new line instead. Nothing was saved.',
        `lines.${i}.itemId`, s, 'INDENT_AMEND_LINE_ON_PO',
      );
    }
    if (dec(newQty).lessThan(dec(s.drawn_qty))) {
      throw refuse(
        `Line ${s.line_no} (${s.item_code}) of indent ${no}: ${toQty(s.drawn_qty)} is already on purchase order ${s.po_nos ?? ''}, ` +
        'so the quantity cannot go below it. Reduce that order line first. Nothing was saved.',
        `lines.${i}.indentQty`, s, 'INDENT_AMEND_BELOW_ORDERED',
      );
    }
    let action: Plan['action'] = 'KEEP';
    // Compared with 0 explicitly: decimal.js isPositive() is true for zero, which re-decided unchanged lines.
    if (itemChanged || unitChanged || qtyDelta.greaterThan(0)) action = 'REDECIDE';
    else if (qtyDelta.lessThan(0)) action = 'CLAMP';
    // A rejected line given another quantity, item or unit is proposed again: decided again.
    if (s.approval_status === 'REJECTED' && action === 'CLAMP') action = 'REDECIDE';
    if (action === 'REDECIDE' && !ctx.amend.selfDecides && s.has_sources) {
      throw refuse(
        `Line ${s.line_no} (${s.item_code}) of indent ${no} is on purchase order ${s.po_nos ?? ''}, so its new quantity must be approved now, ` +
        'and you cannot approve an indent you raised or requested. Ask another approver to amend it, or add a new line for the extra quantity ' +
        '(it goes to the HOD). Nothing was saved.',
        `lines.${i}.indentQty`, s, 'INDENT_AMEND_NEEDS_APPROVER',
      );
    }
    plans.push({ s, line, i, newQty, itemChanged, unitChanged, action });
  });

  // Migration 148: each line's machine, checked before anything is written (a saved line keeps its own).
  const machines: Awaited<ReturnType<typeof machineForLine>>[] = [];
  for (const [i, line] of lines.entries()) {
    machines.push(await machineForLine(tx, line.machineId, ctx.scope, `lines.${i}.machineId`, line.id != null ? byId.get(Number(line.id)) : null));
  }
  const lineIds: number[] = lines.map((line) => (line.id != null ? Number(line.id) : 0));

  // 4. Write. Removed lines first (their full copy, approval history included, goes to the audit row).
  const removed: Record<string, unknown>[] = [];
  if (removedLines.length > 0) {
    const history = await txQuery<Record<string, unknown> & { indent_line_id: number }>(
      tx,
      `SELECT indent_line_id, action, from_state, to_state, qty, reason, actor_name, authority, source, created_at
         FROM indent_line_approvals WHERE indent_line_id = ANY($1::bigint[]) ORDER BY id`,
      [removedLines.map((s) => Number(s.id))],
    );
    for (const s of removedLines) {
      removed.push({
        id: Number(s.id), lineNo: Number(s.line_no), itemCode: s.item_code, itemDescription: s.item_description,
        qty: toQty(s.indent_qty), uomId: s.uom_id == null ? null : Number(s.uom_id), specification: s.item_specification,
        remarks: s.remarks, estimatedRate: s.estimated_rate == null ? null : toRate(s.estimated_rate),
        approvalStatus: s.approval_status, approvedQty: s.approved_qty == null ? null : toQty(s.approved_qty),
        approvalHistory: history.filter((h) => Number(h.indent_line_id) === Number(s.id)).map(({ indent_line_id: _x, ...h }) => h),
      });
    }
    await tx.query('DELETE FROM purchase_indent_lines WHERE indent_id = $1 AND id = ANY($2::bigint[])',
      [indent.id, removedLines.map((s) => Number(s.id))]);
  }

  const effects: AmendLineEffect[] = removedLines.map((s) => ({
    lineId: Number(s.id), lineNo: Number(s.line_no), itemCode: s.item_code, effect: 'REMOVED' as const, approval: null,
  }));
  const decidedNow = ctx.amend.selfDecides;
  const historyRef = (lineId: number) => ({ indent_line_id: lineId, indent_id: indent.id });

  for (const p of plans) {
    const { s, line } = p;
    const item = itemMap.get(Number(line.itemId))!;
    const sameItem = !p.itemChanged;
    const rateSent = line.estimatedRate != null && line.estimatedRate !== '';
    const fromState = s.approval_status ?? 'APPROVED';
    const fromApproved = s.approval_status === 'APPROVED' ? toQty(s.approved_qty ?? s.indent_qty)
      : s.approval_status == null ? toQty(s.indent_qty) : null;

    // The line's decision after the amendment.
    let status: string | null = s.approval_status;
    let approvedQty: string | null = s.approved_qty == null ? null : toQty(s.approved_qty);
    let decision: 'keep' | 'approve' | 'pending' = 'keep';
    if (p.action === 'CLAMP') {
      if (s.approval_status === 'APPROVED' && s.approved_qty != null && dec(s.approved_qty).greaterThan(dec(p.newQty))) {
        approvedQty = p.newQty;
      }
    } else if (p.action === 'REDECIDE') {
      decision = decidedNow ? 'approve' : 'pending';
      status = decidedNow ? 'APPROVED' : 'PENDING_HOD';
      approvedQty = decidedNow ? p.newQty : null;
    }

    await tx.query(
      `UPDATE purchase_indent_lines
          SET item_code = CASE WHEN item_id = $2 THEN item_code ELSE $3 END,
              item_description = CASE WHEN item_id = $2 THEN item_description ELSE $4 END,
              item_id = $2, indent_qty = $5,
              uom_id = CASE WHEN $13::boolean THEN COALESCE($6, uom_id) ELSE $6 END,
              item_specification = $7, department_id = $8, cost_centre_id = $9,
              estimated_rate = CASE WHEN $13::boolean THEN COALESCE($10, estimated_rate) ELSE $10 END,
              required_by_date = $11, remarks = $12,
              approval_status = $14,
              approved_qty = $15,
              approval_decided_by = CASE WHEN $16 = 'keep' THEN approval_decided_by WHEN $16 = 'approve' THEN $17::bigint ELSE NULL END,
              approval_decided_at = CASE WHEN $16 = 'keep' THEN approval_decided_at WHEN $16 = 'approve' THEN now() ELSE NULL END,
              approval_reason = CASE WHEN $16 = 'keep' THEN approval_reason WHEN $16 = 'approve' THEN $18 ELSE NULL END,
              approval_authority = CASE WHEN $16 = 'keep' THEN approval_authority WHEN $16 = 'approve' THEN $19 ELSE NULL END,
              approval_source = CASE WHEN $16 = 'keep' THEN approval_source WHEN $16 = 'approve' THEN $20 ELSE NULL END,
              machine_id = $21, machine_no = $22, machine_department_id = $23,
              updated_at = now()
        WHERE id = $1`,
      [
        s.id, item.id, item.item_code, item.item_description, p.newQty,
        line.uomId ?? (sameItem ? null : item.uom_id),
        line.itemSpecification || item.item_specification,
        line.departmentId ?? item.department_id ?? indent.departmentId ?? null,
        line.costCentreId ?? item.cost_centre_id ?? indent.costCentreId ?? null,
        rateSent ? toRate(line.estimatedRate) : sameItem ? null : item.standard_rate,
        indent.requiredByDate, line.remarks, sameItem,
        status, approvedQty, decision, ctx.actor.id, reasonText, ctx.amend.authority, AMEND_SOURCE,
        ...machineParams(machines[p.i] ?? null),
      ],
    );

    if (decision !== 'keep') {
      await writeLineHistory(tx, historyRef(Number(s.id)), {
        action: decision === 'approve' ? 'APPROVE' : 'MARK_PENDING',
        from: fromState, to: status, qty: p.newQty, reason: reasonText,
        actorId: ctx.actor.id, roles: ctx.actor.roles,
        authority: decision === 'approve' ? ctx.amend.authority : null, source: 'CORRECTION',
      });
    }
    const changedDetail = p.itemChanged || p.unitChanged || !dec(p.newQty).equals(dec(s.indent_qty));
    effects.push({
      lineId: Number(s.id), lineNo: Number(s.line_no), itemCode: item.item_code,
      effect: decision === 'approve' ? 'REAPPROVED' : decision === 'pending' ? 'SENT_TO_HOD'
        : p.action === 'CLAMP' ? 'QTY_REDUCED' : changedDetail ? 'CHANGED' : 'UNCHANGED',
      approval: decision === 'keep' && approvedQty === (s.approved_qty == null ? null : toQty(s.approved_qty)) ? null : {
        from: fromState, to: status ?? 'APPROVED', approvedQtyFrom: fromApproved,
        approvedQtyTo: status === 'APPROVED' || status == null ? (approvedQty ?? p.newQty) : null,
      },
    });
  }

  // 5. New lines: numbered after the highest number the indent ever had in this save, decided now.
  let nextNo = saved.reduce((m, s) => Math.max(m, Number(s.line_no)), 0);
  for (const [i, line] of lines.entries()) {
    if (line.id != null) continue;
    const item = itemMap.get(Number(line.itemId))!;
    nextNo += 1;
    const qty = toQty(line.indentQty);
    const inserted = await txQueryOne<{ id: number }>(
      tx,
      `INSERT INTO purchase_indent_lines
         (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id,
          item_specification, department_id, cost_centre_id, estimated_rate, required_by_date, remarks,
          approval_status, approved_qty, approval_decided_by, approval_decided_at, approval_reason,
          approval_authority, approval_source, machine_id, machine_no, machine_department_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
               CASE WHEN $14 = 'APPROVED' THEN now() ELSE NULL END, $17, $18, $19, $20, $21, $22)
       RETURNING id`,
      [
        indent.id, nextNo, item.id, item.item_code, item.item_description, qty,
        line.uomId ?? item.uom_id, line.itemSpecification || item.item_specification,
        line.departmentId ?? item.department_id ?? indent.departmentId ?? null,
        line.costCentreId ?? item.cost_centre_id ?? indent.costCentreId ?? null,
        line.estimatedRate != null && line.estimatedRate !== '' ? toRate(line.estimatedRate) : item.standard_rate,
        indent.requiredByDate, line.remarks,
        decidedNow ? 'APPROVED' : 'PENDING_HOD', decidedNow ? qty : null, decidedNow ? ctx.actor.id : null,
        decidedNow ? reasonText : null, decidedNow ? ctx.amend.authority : null, decidedNow ? AMEND_SOURCE : null,
        ...machineParams(machines[i] ?? null),
      ],
    );
    const lineId = Number(inserted!.id);
    lineIds[i] = lineId;
    await writeLineHistory(tx, historyRef(lineId), {
      action: decidedNow ? 'APPROVE' : 'MARK_PENDING', from: null, to: decidedNow ? 'APPROVED' : 'PENDING_HOD',
      qty, reason: `${reasonText} (line added)`, actorId: ctx.actor.id, roles: ctx.actor.roles,
      authority: decidedNow ? ctx.amend.authority : null, source: 'CORRECTION',
    });
    effects.push({
      lineId, lineNo: nextNo, itemCode: item.item_code, effect: 'ADDED',
      approval: { from: null, to: decidedNow ? 'APPROVED' : 'PENDING_HOD', approvedQtyFrom: null, approvedQtyTo: decidedNow ? qty : null },
    });
  }
  return { effects, removed, lineIds };
}
