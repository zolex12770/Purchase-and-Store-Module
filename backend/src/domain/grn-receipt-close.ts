/**
 * Closing and reopening the rest of a purchase order line for receipt (p3-items, owner
 * requirement 5, 2026-11-30; the rules in full are in docs/CLOSE_LOGIC_GRN.md).
 *
 * Line level:
 *   - a PO line is COMPLETE for receipt by itself once its posted GRNs have received at
 *     least what was ordered (v_po_line_balance.line_status COMPLETED), whatever number of
 *     GRNs that took; a cancelled GRN gives its quantity back and the line is open again;
 *   - what is left of a line the supplier will not deliver may be CLOSED by a user holding
 *     po.approve ("Issue, short-close or cancel POs"), with a reason: is_closed, closed_reason,
 *     receipt_closed_at/by (migration 068) and an audit row. A closed line takes no receipt
 *     (assertGrnReceiptAllowed) and has nothing pending (v_po_line_balance, migration 068);
 *   - a closed line may be REOPENED by the same right, with a reason (audited); its balance
 *     is then pending again.
 * Document level: recomputePoStatus derives the order's status from its lines after every
 * close, reopen, GRN post and GRN cancel: COMPLETED only once every line is received in
 * full or closed, PARTIALLY_RECEIVED while anything was received and something is still
 * pending, OPEN while nothing was received. DRAFT, CANCELLED and SHORT_CLOSED orders are
 * never changed here, and their lines cannot be closed or reopened one by one.
 */
import { txQueryOne, txQuery, type Queryable } from '../db/index.js';
import { BusinessRuleError, NotFoundError } from '../core/errors.js';
import { recomputePoStatus } from './quantities.js';
import { dec, toQty } from './money.js';

/** The existing right that already short-closes a whole purchase order. */
export const RECEIPT_CLOSE_PERMISSION = 'po.approve';

interface LockedLine {
  po_line_id: number; po_id: number; po_no: string; po_status: string; line_no: number;
  item_code: string; po_qty: string; received_qty: string; is_closed: boolean;
  closed_reason: string | null; receipt_closed_at: string | null; receipt_closed_by: number | null;
}

export interface ReceiptCloseResult {
  poLineId: number; poId: number; poNo: string; lineNo: number; itemCode: string;
  orderedQty: string; receivedQty: string;
  /** What the close took off the pending balance (close), or put back on it (reopen). */
  balanceQty: string;
  poStatusBefore: string; poStatus: string;
}

async function lockLine(tx: Queryable, poLineId: number): Promise<LockedLine> {
  const head = await txQueryOne<{ po_id: number }>(tx, 'SELECT po_id FROM purchase_order_lines WHERE id = $1', [poLineId]);
  if (!head) throw NotFoundError(`Purchase order line ${poLineId}`);
  // The header first, then the line: the order GRN posting takes them in (lockPoLineBalance
  // locks the line, recomputePoStatus then updates the header).
  await tx.query('SELECT id FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [head.po_id]);
  await tx.query('SELECT id FROM purchase_order_lines WHERE id = $1 FOR UPDATE', [poLineId]);
  const row = await txQueryOne<LockedLine>(
    tx,
    `SELECT v.po_line_id, v.po_id, v.po_no, v.po_status, v.line_no, v.item_code, v.po_qty, v.received_qty,
            v.is_closed, pol.closed_reason, pol.receipt_closed_at, pol.receipt_closed_by
       FROM v_po_line_balance v JOIN purchase_order_lines pol ON pol.id = v.po_line_id
      WHERE v.po_line_id = $1`,
    [poLineId],
  );
  if (!row) throw NotFoundError(`Purchase order line ${poLineId}`);
  return row;
}

function assertOrderAcceptsLineChanges(l: LockedLine, verb: 'closed' | 'reopened'): void {
  if (l.po_status === 'DRAFT') {
    throw BusinessRuleError(`PO ${l.po_no} has not been issued yet: edit the draft instead — a line of a draft cannot be ${verb} for receipt.`);
  }
  if (l.po_status === 'CANCELLED') throw BusinessRuleError(`PO ${l.po_no} has been cancelled: none of its lines can be ${verb}.`);
  if (l.po_status === 'SHORT_CLOSED') {
    throw BusinessRuleError(`PO ${l.po_no} has been short-closed as a whole: its lines cannot be ${verb} one by one.`);
  }
}

const label = (l: LockedLine) => `${l.item_code} (line ${l.line_no} of PO ${l.po_no})`;

export async function closeLineReceipt(tx: Queryable, poLineId: number, userId: number, reason: string): Promise<ReceiptCloseResult> {
  const l = await lockLine(tx, poLineId);
  assertOrderAcceptsLineChanges(l, 'closed');
  if (l.is_closed) throw BusinessRuleError(`${label(l)} is already closed for receipt${l.closed_reason ? ` (${l.closed_reason})` : ''}.`);
  const balance = dec(l.po_qty).minus(dec(l.received_qty));
  if (balance.lessThanOrEqualTo(0)) {
    throw BusinessRuleError(
      `${label(l)} has been received in full (${toQty(l.received_qty)} of ${toQty(l.po_qty)}): it is complete already, there is nothing to close.`,
    );
  }
  // A draft GRN holding this line would be refused when posted; say so now instead.
  const drafts = await txQuery<{ grn_no: string }>(
    tx,
    `SELECT DISTINCT gh.grn_no FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
      WHERE gl.po_line_id = $1 AND gh.status = 'DRAFT' ORDER BY gh.grn_no`,
    [poLineId],
  );
  if (drafts.length > 0) {
    throw BusinessRuleError(
      `${label(l)} is on draft GRN ${drafts.map((d) => d.grn_no).join(', ')}. Post that GRN or take the line off it before closing the rest.`,
      { draftGrns: drafts.map((d) => d.grn_no) },
    );
  }
  await tx.query(
    `UPDATE purchase_order_lines
        SET is_closed = TRUE, closed_reason = $2, receipt_closed_at = now(), receipt_closed_by = $3, updated_at = now()
      WHERE id = $1`,
    [poLineId, reason, userId],
  );
  const poStatus = await recomputePoStatus(tx, Number(l.po_id));
  return {
    poLineId: Number(l.po_line_id), poId: Number(l.po_id), poNo: l.po_no, lineNo: Number(l.line_no), itemCode: l.item_code,
    orderedQty: toQty(l.po_qty), receivedQty: toQty(l.received_qty), balanceQty: toQty(balance),
    poStatusBefore: l.po_status, poStatus,
  };
}

export async function reopenLineReceipt(tx: Queryable, poLineId: number): Promise<ReceiptCloseResult & {
  closedReason: string | null; closedAt: string | null; closedBy: number | null;
}> {
  const l = await lockLine(tx, poLineId);
  assertOrderAcceptsLineChanges(l, 'reopened');
  if (!l.is_closed) throw BusinessRuleError(`${label(l)} is not closed for receipt: there is nothing to reopen.`);
  await tx.query(
    `UPDATE purchase_order_lines
        SET is_closed = FALSE, closed_reason = NULL, receipt_closed_at = NULL, receipt_closed_by = NULL, updated_at = now()
      WHERE id = $1`,
    [poLineId],
  );
  const poStatus = await recomputePoStatus(tx, Number(l.po_id));
  const balance = dec(l.po_qty).minus(dec(l.received_qty));
  return {
    poLineId: Number(l.po_line_id), poId: Number(l.po_id), poNo: l.po_no, lineNo: Number(l.line_no), itemCode: l.item_code,
    orderedQty: toQty(l.po_qty), receivedQty: toQty(l.received_qty),
    balanceQty: toQty(balance.greaterThan(0) ? balance : dec(0)),
    poStatusBefore: l.po_status, poStatus,
    closedReason: l.closed_reason, closedAt: l.receipt_closed_at, closedBy: l.receipt_closed_by,
  };
}
