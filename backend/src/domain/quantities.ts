/**
 * Quantity control (ADR-005; SRS §11.3, §12, §20, §34).
 *
 * The ONLY place in the codebase that decides whether a requested quantity is
 * allowed. The PO service, the GRN service, the import pipeline and the sync
 * engine all call through here, so there is exactly one definition of "eligible"
 * and "outstanding" (SRS §54: no duplicate business logic).
 *
 * Every function takes a transaction handle and locks its source row before
 * reading the balance, so the check and the write cannot be separated by a
 * competing request.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { BusinessRuleError, ConflictError, NotFoundError } from '../core/errors.js';
import { setHistoryReason } from '../core/actor-context.js';
import { dec, toQty } from './money.js';

/* ── Excess quantities (owner rule 3-Dec-2026) ──────────────────────────────── */

/**
 * PO quantity above the indent's pending quantity, and GRN quantity above the PO's outstanding
 * quantity, are ACCEPTED when the company-wide switch is ON (migration 121 turns both ON) and the
 * request confirms the excess with a reason; never reduced or altered. OFF: refused as before
 * (422 EXCEEDS_APPROVED_PENDING / "only N is outstanding"). Everything else is unchanged: HOD
 * approval, closed lines, cancelled / short-closed POs, quantity > 0.
 */
export const OVER_ORDER_SETTING = 'po.allow_over_order';
export const OVER_RECEIPT_SETTING = 'grn.allow_over_receipt';
export const EXCESS_RULE = 'EXCESS_CONFIRMATION_REQUIRED';
export const EXCESS_REASON_MIN = 0;
/** Transaction-local flag the 121 trigger (fn_po_source_within_approved) reads: this transaction's excess was confirmed. */
export const PO_EXCESS_GUC = 'zolex.po_excess_confirmed';

/** The switch in force, read fresh. A missing or unreadable value means OFF (the hard block). */
export async function excessAllowed(q: Queryable, key: typeof OVER_ORDER_SETTING | typeof OVER_RECEIPT_SETTING): Promise<boolean> {
  const row = await txQueryOne<{ value: unknown }>(q, 'SELECT value FROM app_settings WHERE key = $1', [key]);
  return row?.value === true || row?.value === 'true';
}

/** One line over its reference, as the 409 details and the audit trail carry it. */
export interface ExcessLine {
  /** The line as the form numbers it (1-based). */
  line: number;
  itemCode: string;
  /** Indent number (PO) or PO number (GRN). */
  docNo: string;
  financialYear: string | null;
  /** Approved indent quantity (PO) or PO quantity (GRN). */
  referenceQty: string;
  /** Already ordered on purchase orders (PO) or already received on other GRNs (GRN). */
  alreadyQty: string;
  requestedQty: string;
  excessQty: string;
  /** The PO's source indent line / the GRN's PO line: one entry per key. */
  key: string;
  /** The words of the refusal for this line. */
  text: string;
}

export interface ExcessRequest {
  excessConfirmed?: boolean | null;
  excessReason?: string | null;
}

/** What was accepted, for the audit trail. */
export interface ExcessRecord {
  kind: 'PO' | 'GRN';
  reason: string;
  lines: Omit<ExcessLine, 'key' | 'text'>[];
}

/**
 * The excess check of one request: lines over their reference are refused with 409
 * EXCESS_CONFIRMATION_REQUIRED (every line, with its figures, so the form can show the warning)
 * unless the request carries excessConfirmed: true and a reason of EXCESS_REASON_MIN characters.
 * Confirmed: a PO transaction is flagged for the database backstop, the document history rows
 * written from here on carry the reason, and record() is what the audit row keeps. Lines are
 * kept per key, so a GRN checked on save and again on post is recorded once.
 */
export class ExcessGate {
  private readonly lines = new Map<string, ExcessLine>();

  constructor(private readonly kind: 'PO' | 'GRN', private readonly request: ExcessRequest) {}

  get confirmed(): boolean {
    return this.request.excessConfirmed === true;
  }

  async check(tx: Queryable, lines: readonly ExcessLine[]): Promise<void> {
    if (lines.length === 0) return;
    if (!this.confirmed) {
      const what = this.kind === 'PO' ? 'more than its indent still has pending' : 'more than its purchase order still has outstanding';
      throw ConflictError(
        `${lines.map((l) => l.text).join(' ')} ` +
        `${lines.length === 1 ? 'This line asks for' : 'These lines ask for'} ${what}. Nothing was saved. ` +
        'To save the quantity as entered, confirm the excess; otherwise reduce the quantity.',
        {
          rule: EXCESS_RULE, kind: this.kind,
          lines: lines.map(({ key: _k, text: _t, ...l }) => l),
        },
      );
    }
    for (const l of lines) this.lines.set(l.key, l);
    const reason = (this.request.excessReason ?? '').trim();
    if (this.kind === 'PO') await tx.query(`SELECT set_config('${PO_EXCESS_GUC}', 'on', true)`);
    // An amendment's reason (owner 5-Dec-2026) set earlier in the transaction is kept next to this one.
    const prior = (await txQueryOne<{ r: string | null }>(tx, `SELECT current_setting('zolex.history_reason', true) AS r`))?.r ?? '';
    const excessText = reason ? `Excess quantity confirmed: ${reason}` : 'Excess quantity confirmed';
    await setHistoryReason(tx, prior.trim() && !prior.includes(excessText) ? `${prior.trim()} | ${excessText}` : excessText);
  }

  /**
   * An excess the document already had and this save does not raise (an edit that draws no more
   * than before): kept without a new confirmation. Only the database backstop is told.
   */
  async allowKept(tx: Queryable): Promise<void> {
    if (this.kind === 'PO') await tx.query(`SELECT set_config('${PO_EXCESS_GUC}', 'on', true)`);
  }

  record(): ExcessRecord | null {
    if (this.lines.size === 0) return null;
    return {
      kind: this.kind, reason: this.request.excessReason!.trim(),
      lines: [...this.lines.values()].sort((a, b) => a.line - b.line).map(({ key: _k, text: _t, ...l }) => l),
    };
  }
}

/** The financial year of each header (migration 120), by id. */
export async function financialYearsOf(
  q: Queryable, table: 'purchase_indent_headers' | 'purchase_order_headers', ids: readonly number[],
): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await txQuery<{ id: number; financial_year: string | null }>(
    q, `SELECT id, financial_year FROM ${table} WHERE id = ANY($1::bigint[])`, [[...new Set(ids)]],
  );
  return new Map(rows.map((r) => [Number(r.id), r.financial_year ?? '']));
}

/* ── Indent line → PO ───────────────────────────────────────────────────────── */

export interface IndentLineBalance {
  indent_line_id: number;
  indent_id: number;
  indent_no: string;
  indent_status: string;
  line_no: number;
  item_id: number;
  item_code: string;
  item_description: string;
  uom_id: number | null;
  item_specification: string;
  department_id: number | null;
  cost_centre_id: number | null;
  estimated_rate: string | null;
  indent_qty: string;
  ordered_qty: string;
  pending_qty: string;
  is_closed: boolean;
  is_eligible_for_po: boolean;
  line_status: string;
  /** 067: the line's HOD approval state, approved quantity and Pending PO Qty (approved - ordered). */
  approval_state: string;
  approved_qty: string;
  pending_po_qty: string;
}

/**
 * Locks an indent line and returns its authoritative balance.
 *
 * The FOR UPDATE is taken on `purchase_indent_lines` (the base table) because a
 * view cannot be locked; holding that row serialises every PO that would consume
 * from this line for the remainder of the caller's transaction.
 */
export async function lockIndentLineBalance(
  tx: Queryable,
  indentLineId: number,
): Promise<IndentLineBalance> {
  const locked = await txQueryOne<{ id: number }>(
    tx,
    'SELECT id FROM purchase_indent_lines WHERE id = $1 FOR UPDATE',
    [indentLineId],
  );
  if (!locked) throw NotFoundError(`Indent line ${indentLineId}`);

  const balance = await txQueryOne<IndentLineBalance>(
    tx,
    'SELECT * FROM v_indent_line_balance WHERE indent_line_id = $1',
    [indentLineId],
  );
  if (!balance) throw NotFoundError(`Indent line ${indentLineId}`);
  return balance;
}

/**
 * Asserts that `requestedQty` may be drawn from an indent line.
 *
 *   eligible = indent_qty − already-ordered qty  (SRS §11.3)
 */
export function assertIndentDrawAllowed(
  balance: IndentLineBalance,
  requestedQty: string,
  /**
   * allowExcess: po.allow_over_order is ON, so a quantity above Pending PO Qty is returned, not refused.
   * keptDraw: an edit of a purchase order that draws no more from this indent line than it already did
   * (owner 5-Dec-2026, amendments): a line or indent closed since then does not block the order's other
   * changes. The HOD approval is still required (the database backstop checks it too).
   */
  opts: { allowExcess?: boolean; keptDraw?: boolean } = {},
): QtyExcess | null {
  // Only an HOD-approved line may be ordered (owner rule 1, 2026-11-30): the line's own
  // decision when it has one, else its indent's. A sheet import never approves a line.
  if (balance.approval_state !== 'APPROVED') {
    const state = balance.approval_state === 'PENDING_HOD' ? 'pending HOD approval'
      : String(balance.approval_state ?? balance.indent_status ?? '').replace(/_/g, ' ').toLowerCase();
    throw BusinessRuleError(
      `Line ${balance.line_no} of indent ${balance.indent_no} (${balance.item_code}) is not approved by its HOD ` +
        `(it is ${state}); only HOD-approved indent quantity can be put on a purchase order.`,
      {
        rule: 'INDENT_LINE_NOT_APPROVED', indentNo: balance.indent_no, lineNo: balance.line_no,
        status: balance.indent_status, approvalState: balance.approval_state,
      },
    );
  }
  if (!['APPROVED', 'PENDING_APPROVAL'].includes(balance.indent_status) && !(opts.keptDraw && balance.indent_status === 'CLOSED')) {
    throw BusinessRuleError(
      `Indent ${balance.indent_no} is not approved (currently ${balance.indent_status}); ` +
        `only approved indents can be converted into a purchase order.`,
      { indentNo: balance.indent_no, status: balance.indent_status },
    );
  }
  if (balance.is_closed && !opts.keptDraw) {
    throw BusinessRuleError(
      `Line ${balance.line_no} of indent ${balance.indent_no} (${balance.item_code}) has been closed ` +
        `and cannot be ordered against.`,
    );
  }

  const requested = dec(requestedQty);
  if (requested.lessThanOrEqualTo(0)) {
    throw BusinessRuleError('Quantity must be greater than zero.');
  }

  // Pending PO Qty = MAX(0, approved qty - quantity already on valid purchase orders).
  const pending = dec(balance.pending_po_qty ?? balance.pending_qty);
  if (requested.greaterThan(pending)) {
    if (opts.allowExcess) {
      return { pendingQty: toQty(pending), excessQty: toQty(requested.minus(pending)), requestedQty: toQty(requested) };
    }
    throw BusinessRuleError(
      `Cannot order ${toQty(requested)} of ${balance.item_code} against indent ${balance.indent_no} ` +
        `line ${balance.line_no}: only ${toQty(pending)} remains eligible ` +
        `(approved ${toQty(balance.approved_qty ?? balance.indent_qty)} − already ordered ${toQty(balance.ordered_qty)}).`,
      {
        rule: 'EXCEEDS_APPROVED_PENDING',
        approvedQty: toQty(balance.approved_qty ?? balance.indent_qty),
        itemCode: balance.item_code,
        indentNo: balance.indent_no,
        lineNo: balance.line_no,
        requested: toQty(requested),
        available: toQty(pending),
        indentQty: toQty(balance.indent_qty),
        orderedQty: toQty(balance.ordered_qty),
      },
    );
  }
  return null;
}

/** A requested quantity above what was still pending (PO) or outstanding (GRN): accepted only when confirmed. */
export interface QtyExcess {
  pendingQty: string;
  excessQty: string;
  requestedQty: string;
}

/* ── PO line → GRN ──────────────────────────────────────────────────────────── */

export interface PoLineBalance {
  po_line_id: number;
  po_id: number;
  po_no: string;
  po_status: string;
  supplier_id: number;
  line_no: number;
  item_id: number;
  item_code: string;
  item_description: string;
  item_specification: string;
  uom_id: number | null;
  rate: string;
  discount_pct: string;
  final_rate: string;
  amount: string;
  po_qty: string;
  received_qty: string;
  pending_grn_qty: string;
  is_closed: boolean;
  is_receivable: boolean;
  line_status: string;
}

/** Locks a PO line and returns its authoritative balance. */
export async function lockPoLineBalance(tx: Queryable, poLineId: number): Promise<PoLineBalance> {
  const locked = await txQueryOne<{ id: number }>(
    tx,
    'SELECT id FROM purchase_order_lines WHERE id = $1 FOR UPDATE',
    [poLineId],
  );
  if (!locked) throw NotFoundError(`Purchase order line ${poLineId}`);

  const balance = await txQueryOne<PoLineBalance>(
    tx,
    'SELECT * FROM v_po_line_balance WHERE po_line_id = $1',
    [poLineId],
  );
  if (!balance) throw NotFoundError(`Purchase order line ${poLineId}`);
  return balance;
}

/**
 * Asserts that `requestedQty` may be received against a PO line.
 *
 *   outstanding = po_qty − already-received qty  (SRS §12)
 *
 * `excludeGrnId` lets an existing draft GRN be re-validated on edit without its
 * own quantity counting against itself.
 */
export function assertGrnReceiptAllowed(
  balance: PoLineBalance,
  requestedQty: string,
  alreadyOnThisGrn: string = '0',
  /** allowExcess: grn.allow_over_receipt is ON, so a quantity above the outstanding one is returned, not refused. */
  opts: { allowExcess?: boolean } = {},
): QtyExcess | null {
  if (balance.po_status === 'DRAFT') {
    throw BusinessRuleError(
      `Purchase order ${balance.po_no} has not been issued yet. Issue the PO before receiving goods.`,
      { poNo: balance.po_no, status: balance.po_status },
    );
  }
  if (balance.po_status === 'CANCELLED') {
    throw BusinessRuleError(`Purchase order ${balance.po_no} has been cancelled.`);
  }
  if (balance.po_status === 'SHORT_CLOSED') {
    throw BusinessRuleError(
      `Purchase order ${balance.po_no} has been short-closed and accepts no further receipts.`,
    );
  }
  if (balance.is_closed) {
    throw BusinessRuleError(
      `Line ${balance.line_no} of PO ${balance.po_no} (${balance.item_code}) is closed.`,
    );
  }

  const requested = dec(requestedQty);
  if (requested.lessThanOrEqualTo(0)) {
    throw BusinessRuleError('GRN quantity must be greater than zero.');
  }

  // Outstanding is measured against POSTED receipts; a draft GRN being edited adds
  // back its own previously-entered quantity so the user is not blocked by themselves.
  const outstanding = dec(balance.pending_grn_qty).plus(dec(alreadyOnThisGrn));

  if (requested.greaterThan(outstanding)) {
    if (opts.allowExcess) {
      return { pendingQty: toQty(outstanding), excessQty: toQty(requested.minus(outstanding)), requestedQty: toQty(requested) };
    }
    throw BusinessRuleError(
      `Cannot receive ${toQty(requested)} of ${balance.item_code} against PO ${balance.po_no} ` +
        `line ${balance.line_no}: only ${toQty(outstanding)} is outstanding ` +
        `(ordered ${toQty(balance.po_qty)} − received ${toQty(balance.received_qty)}).`,
      {
        itemCode: balance.item_code,
        poNo: balance.po_no,
        lineNo: balance.line_no,
        requested: toQty(requested),
        outstanding: toQty(outstanding),
        poQty: toQty(balance.po_qty),
        receivedQty: toQty(balance.received_qty),
      },
    );
  }
  return null;
}

/* ── Derived status recomputation (ADR-003) ─────────────────────────────────── */

/**
 * Recomputes a purchase order's status from its receipts and persists it.
 * Called inside the transaction of every operation that changes receipts, so
 * `purchase_order_headers.status` can never drift from `derived_status`.
 */
export async function recomputePoStatus(tx: Queryable, poId: number): Promise<string> {
  const row = await txQueryOne<{ status: string; derived_status: string }>(
    tx,
    'SELECT status, derived_status FROM v_po_header_balance WHERE po_id = $1',
    [poId],
  );
  if (!row) throw NotFoundError(`Purchase order ${poId}`);

  // DRAFT / CANCELLED / SHORT_CLOSED are administrative states the receipts must not override.
  if (['DRAFT', 'CANCELLED', 'SHORT_CLOSED'].includes(row.status)) return row.status;

  if (row.derived_status !== row.status) {
    await tx.query(
      `UPDATE purchase_order_headers
          SET status = $2, updated_at = now()
        WHERE id = $1`,
      [poId, row.derived_status],
    );
  }
  return row.derived_status;
}

/**
 * Closes an indent once EVERY line is complete, and reopens it when one is not any more.
 * Idempotent. A line is complete (v_indent_line_balance.line_complete, migration 067) when it
 * is short-closed, rejected, or its HOD-approved quantity is fully on valid purchase orders;
 * a line still awaiting its HOD, or with approved quantity not yet ordered, keeps the indent
 * open with its pending quantity visible. A closed indent whose line was reopened, or whose
 * purchase order was cancelled, goes back to APPROVED. Only APPROVED <-> CLOSED is automatic:
 * DRAFT, PENDING_APPROVAL, REJECTED and CANCELLED are decisions a person made.
 */
export async function recomputeIndentClosure(tx: Queryable, indentId: number): Promise<void> {
  const row = await txQueryOne<{ status: string; open_line_count: number; line_count: number }>(
    tx,
    `SELECT h.status, b.open_line_count, b.line_count
       FROM purchase_indent_headers h
       JOIN v_indent_header_balance b ON b.indent_id = h.id
      WHERE h.id = $1`,
    [indentId],
  );
  if (!row) return;

  const complete = Number(row.line_count) > 0 && Number(row.open_line_count) === 0;

  if (row.status === 'APPROVED' && complete) {
    await tx.query(
      `UPDATE purchase_indent_headers
          SET status = 'CLOSED', closed_at = now(), close_reason = COALESCE(close_reason, 'All lines complete'), updated_at = now()
        WHERE id = $1`,
      [indentId],
    );
  } else if (row.status === 'CLOSED' && !complete) {
    // A cancelled PO released quantity back, or a line was reopened — reopen the indent.
    await tx.query(
      `UPDATE purchase_indent_headers
          SET status = 'APPROVED', closed_at = NULL, closed_by = NULL, close_reason = NULL, updated_at = now()
        WHERE id = $1`,
      [indentId],
    );
  }
}

/** close_reason of an order that closed because its last open line was short-closed. */
export const PO_AUTO_SHORT_CLOSE_REASON = 'All lines received or short-closed';

/**
 * A purchase order whose every line is either fully received or short-closed has nothing
 * left to receive. Fully received is COMPLETED (recomputePoStatus); when at least one line
 * was short-closed with a balance, the order becomes SHORT_CLOSED, so its released balance
 * is never shown as pending (v_po_line_balance open_pending_qty, migration 031). A reopened
 * line takes an order that closed this way back to its received status.
 */
export async function recomputePoClosure(tx: Queryable, poId: number, userId: number | null = null): Promise<string> {
  const row = await txQueryOne<{ status: string; close_reason: string | null; open_lines: number; closed_with_balance: number; lines: number }>(
    tx,
    `SELECT h.status, h.close_reason,
            COUNT(b.po_line_id) FILTER (WHERE NOT b.is_closed AND b.pending_grn_qty > 0)::int AS open_lines,
            COUNT(b.po_line_id) FILTER (WHERE b.is_closed AND (b.po_qty - b.received_qty) > 0)::int AS closed_with_balance,
            COUNT(b.po_line_id)::int AS lines
       FROM purchase_order_headers h
       LEFT JOIN v_po_line_balance b ON b.po_id = h.id
      WHERE h.id = $1
      GROUP BY h.id, h.status, h.close_reason`,
    [poId],
  );
  if (!row) throw NotFoundError(`Purchase order ${poId}`);
  if (['OPEN', 'PARTIALLY_RECEIVED', 'COMPLETED'].includes(row.status)
      && Number(row.lines) > 0 && Number(row.open_lines) === 0 && Number(row.closed_with_balance) > 0) {
    await tx.query(
      `UPDATE purchase_order_headers
          SET status = 'SHORT_CLOSED', closed_at = now(), closed_by = $2,
              close_reason = $3, updated_at = now(), updated_by = COALESCE($2, updated_by)
        WHERE id = $1`,
      [poId, userId, PO_AUTO_SHORT_CLOSE_REASON],
    );
    return 'SHORT_CLOSED';
  }
  if (row.status === 'SHORT_CLOSED' && row.close_reason === PO_AUTO_SHORT_CLOSE_REASON && Number(row.open_lines) > 0) {
    await tx.query(
      `UPDATE purchase_order_headers
          SET status = 'OPEN', closed_at = NULL, closed_by = NULL, close_reason = NULL, updated_at = now()
        WHERE id = $1`,
      [poId],
    );
  }
  return recomputePoStatus(tx, poId);
}

/**
 * Re-derives an approved requisition's store status from its POSTED issue slips
 * (v_requisition_header_balance ignores reversed ones): nothing issued ->
 * APPROVED, every line issued in full -> FULLY_ISSUED, otherwise
 * PARTIALLY_ISSUED. Called after every issue and every issue reversal, both of
 * which change what the requisition has received, so the header is always
 * stamped. Any other status (draft, pending, rejected, cancelled) is a decision
 * a person made and is left alone. The derived status is written without
 * assertRequisitionTransition on purpose: issued -> APPROVED is not in the
 * transition table, which keeps it out of reach of the approve action.
 *
 * "Every line" is total_pending_qty = 0: each line's balance at zero or more,
 * summed. Comparing the issued total with the requested total let an over-issue
 * on one line (Rule 24) stand in for another line nothing was issued against:
 * [X 1, Y 2] with 4 of X issued read FULLY_ISSUED, and the stock figures and both
 * store queues, which count only APPROVED and PARTIALLY_ISSUED requisitions,
 * dropped Y's line (review of the C06 follow-up, 2026-10-18). Migration 032 gives
 * the view's store_status the same rule and re-derives the requisitions the old
 * one closed early.
 */
export async function recomputeRequisitionStatus(
  tx: Queryable,
  requisitionId: number,
  userId: number | null,
): Promise<{ from: string; to: string; totalRequested: string; totalIssued: string }> {
  const row = await txQueryOne<{
    status: string; total_requested_qty: string; total_issued_qty: string; total_pending_qty: string; short_closed_lines: number;
  }>(
    tx,
    `SELECT status, total_requested_qty, total_issued_qty, total_pending_qty, short_closed_lines
       FROM v_requisition_header_balance WHERE requisition_id = $1`,
    [requisitionId],
  );
  if (!row) throw NotFoundError('Requisition');
  const totals = { totalRequested: row.total_requested_qty, totalIssued: row.total_issued_qty };
  if (!['APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED'].includes(row.status)) {
    return { from: row.status, to: row.status, ...totals };
  }
  // p3-invsync (docs/CLOSE_LOGIC_REQUISITION.md): complete only when nothing is pending on any line; CLOSED
  // when a short-closed line is part of that, FULLY_ISSUED when every line was issued in full.
  const issued = dec(row.total_issued_qty).greaterThan(0);
  const pending = dec(row.total_pending_qty).greaterThan(0);
  const shortClosed = Number(row.short_closed_lines ?? 0) > 0;
  const to = pending ? (issued ? 'PARTIALLY_ISSUED' : 'APPROVED')
    : shortClosed ? 'CLOSED'
      : issued ? 'FULLY_ISSUED' : 'APPROVED';
  if (to === 'CLOSED' && row.status !== 'CLOSED') {
    await tx.query(
      `UPDATE requisition_headers SET status = 'CLOSED', closed_at = now(), closed_by = $2,
              close_reason = 'Every line issued or short-closed', updated_at = now(), updated_by = $2 WHERE id = $1`,
      [requisitionId, userId],
    );
  } else if (to !== 'CLOSED' && row.status === 'CLOSED') {
    await tx.query(
      `UPDATE requisition_headers SET status = $2, closed_at = NULL, closed_by = NULL, close_reason = NULL,
              updated_at = now(), updated_by = $3 WHERE id = $1`,
      [requisitionId, to, userId],
    );
  } else {
    await tx.query(
      'UPDATE requisition_headers SET status = $2, updated_at = now(), updated_by = $3 WHERE id = $1',
      [requisitionId, to, userId],
    );
  }
  return { from: row.status, to, ...totals };
}

/**
 * Rebalances multi-line same-item indent sources whenever one line was over-allocated
 * while sibling lines of the same indent+item remain open (`pending_po_qty > 0`).
 * Preserves total PO allocated quantity per non-cancelled PO line without altering
 * cancelled/rejected lines, then recomputes indent closure for each touched indent.
 */
export async function rebalanceOverConsumedIndentSources(
  tx: Queryable,
): Promise<{ groupsRebalanced: number; indentsClosed: number }> {
  const groups = await txQuery<{ indent_id: number; item_id: number }>(
    tx,
    `SELECT l.indent_id, l.item_id
       FROM purchase_indent_lines l
       JOIN purchase_indent_headers h ON h.id = l.indent_id
       JOIN v_indent_line_balance v ON v.indent_line_id = l.id
      WHERE h.status IN ('APPROVED', 'CLOSED')
      GROUP BY l.indent_id, l.item_id
     HAVING COUNT(*) > 1
        AND bool_or(v.ordered_qty > v.indent_qty + 0.0005)
        AND bool_or(v.pending_po_qty > 0.0005 AND NOT v.is_closed AND v.approval_state <> 'REJECTED')`,
  );
  if (groups.length === 0) return { groupsRebalanced: 0, indentsClosed: 0 };

  await tx.query('SELECT set_config($1, $2, true)', [PO_EXCESS_GUC, 'on']);
  const touchedIndents = new Set<number>();
  let groupsRebalanced = 0;

  for (const g of groups) {
    const indLines = await txQuery<{ id: number; approved_qty: string; indent_qty: string }>(
      tx,
      `SELECT l.id, l.approved_qty, v.indent_qty
         FROM purchase_indent_lines l
         JOIN v_indent_line_balance v ON v.indent_line_id = l.id
        WHERE l.indent_id = $1 AND l.item_id = $2
          AND NOT l.is_closed AND v.approval_state <> 'REJECTED'
        ORDER BY l.line_no, l.id`,
      [g.indent_id, g.item_id],
    );
    if (indLines.length < 2) continue;

    const lineIds = indLines.map((l) => Number(l.id));
    const sources = await txQuery<{ id: number; po_line_id: number; indent_line_id: number; consumed_qty: string }>(
      tx,
      `SELECT pis.id, pis.po_line_id, pis.indent_line_id, pis.consumed_qty
         FROM po_indent_sources pis
         JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
         JOIN purchase_order_headers poh ON poh.id = pol.po_id
        WHERE pis.indent_line_id = ANY($1::bigint[])
          AND COALESCE(poh.status, '') <> 'CANCELLED'
        ORDER BY pol.po_id, pol.id, pis.id`,
      [lineIds],
    );
    if (sources.length === 0) continue;

    // Aggregate per PO line so total qty allocated per PO line stays identical.
    const perPoLine = new Map<number, number>();
    for (const s of sources) {
      const pid = Number(s.po_line_id);
      perPoLine.set(pid, (perPoLine.get(pid) ?? 0) + Number(s.consumed_qty));
    }

    await tx.query(
      `DELETE FROM po_indent_sources WHERE id = ANY($1::bigint[])`,
      [sources.map((s) => Number(s.id))],
    );

    const rem = indLines.map((l) => ({
      id: Number(l.id),
      left: Math.max(0, Number(l.indent_qty)),
    }));
    const allocs: Array<{ poLineId: number; indLineId: number; qty: number }> = [];

    for (const [poLineId, totalQty] of perPoLine) {
      let leftToPlace = totalQty;
      for (const slot of rem) {
        if (leftToPlace <= 0.0005) break;
        if (slot.left <= 0.0005) continue;
        const take = Math.min(leftToPlace, slot.left);
        allocs.push({ poLineId, indLineId: slot.id, qty: Number(take.toFixed(4)) });
        slot.left -= take;
        leftToPlace -= take;
      }
      // If the PO ordered more than total indented across all siblings, attach excess to the first line.
      if (leftToPlace > 0.0005 && rem[0]) {
        const existingFirst = allocs.find((a) => a.poLineId === poLineId && a.indLineId === rem[0]!.id);
        if (existingFirst) existingFirst.qty = Number((existingFirst.qty + leftToPlace).toFixed(4));
        else allocs.push({ poLineId, indLineId: rem[0].id, qty: Number(leftToPlace.toFixed(4)) });
      }
    }

    for (const a of allocs) {
      await tx.query(
        `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
         VALUES ($1, $2, $3, $4)`,
        [a.poLineId, a.indLineId, g.indent_id, a.qty],
      );
    }
    groupsRebalanced += 1;
    touchedIndents.add(Number(g.indent_id));
  }

  let indentsClosed = 0;
  for (const indentId of touchedIndents) {
    const before = await txQueryOne<{ status: string }>(tx, `SELECT status FROM purchase_indent_headers WHERE id = $1`, [indentId]);
    await recomputeIndentClosure(tx, indentId);
    const after = await txQueryOne<{ status: string }>(tx, `SELECT status FROM purchase_indent_headers WHERE id = $1`, [indentId]);
    if (before?.status !== 'CLOSED' && after?.status === 'CLOSED') indentsClosed += 1;
  }

  return { groupsRebalanced, indentsClosed };
}
