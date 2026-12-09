/**
 * Amending a POSTED GRN (owner directive 5-Dec-2026, Part 2 "allow editing after approval").
 *
 * Posting is a GRN's approval. A posted GRN was already correctable in place (PUT /grn/:id ->
 * updatePostedGrn: quantities with a delta stock movement, details, new lines received at once); every
 * such save is now an AMENDMENT: it needs a reason, the reason goes on every history row of the save, and
 * one AMEND audit row keeps the lines before and after with each changed field and the stock moved.
 *
 * grn.adjust adds what could not be done before:
 *   - REMOVE a posted line (removeLineIds). It is never deleted (its lot number, its inspection and its
 *     ledger trail stay linked): what the line put into stock is reversed (GRN_REVERSAL, the lot back to
 *     0, a GRN_CORRECTION row for the inventory sheet), its quality inspections are closed, and the line
 *     is kept with quantity 0 and who/when/why (migration 147). PO received quantity and Pending GRN are
 *     sums over the lines, so they correct themselves.
 *   - Correct the quantity of an item a requisition has already drawn on (the item-level lock), as long
 *     as the line's OWN lot keeps at least what was issued from it.
 *
 * Never silently: a removal or a reduction that would take back stock already issued from the line's lot
 * (requisition, direct issue, job work) is refused; so is one the item's stock cannot cover.
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { BusinessRuleError } from '../../core/errors.js';
import { dec, toQty, toRate } from '../../domain/money.js';
import { adjustGrnLineStock } from '../../domain/stock.js';
import type { LineSnapshot } from '../../core/line-diff.js';

export const GRN_LINE_FIELDS = [
  'itemCode', 'qty', 'acceptedQty', 'rejectedQty', 'invoiceQty', 'rate', 'batchNo', 'location', 'expiryDate',
  'labelCount', 'labelQty', 'packageCount', 'packingType', 'remarks', 'stockQty', 'voided',
] as const;

export const GRN_HEADER_FIELDS = [
  'grnDate', 'poId', 'grnTypeId', 'indentTypeId', 'invoiceNo', 'invoiceDate', 'challanNo', 'challanDate', 'vehicleNo',
  'transporterName', 'driverName', 'lrNo', 'lrDate', 'receivedByUserId', 'requesterUserId', 'requesterName', 'remarks', 'qcStatus',
] as const;

/** The header fields an amendment may change, for the audit row. */
export async function grnHeaderSnapshot(q: Queryable, grnId: number): Promise<Record<string, unknown>> {
  const h = await txQueryOne<Record<string, unknown>>(
    q,
    `SELECT to_char(grn_date, 'YYYY-MM-DD') AS grn_date, po_id, grn_type_id, indent_type_id, invoice_no,
            to_char(invoice_date, 'YYYY-MM-DD') AS invoice_date, challan_no, to_char(challan_date, 'YYYY-MM-DD') AS challan_date,
            vehicle_no, transporter_name, driver_name, lr_no, to_char(lr_date, 'YYYY-MM-DD') AS lr_date,
            received_by_user_id, requester_user_id, requester_name, remarks, qc_status
       FROM grn_headers WHERE id = $1`,
    [grnId],
  );
  if (!h) return {};
  const id = (v: unknown) => (v == null ? null : Number(v));
  return {
    grnDate: h.grn_date ?? null, poId: id(h.po_id), grnTypeId: id(h.grn_type_id), indentTypeId: id(h.indent_type_id),
    invoiceNo: h.invoice_no ?? '', invoiceDate: h.invoice_date ?? null, challanNo: h.challan_no ?? '', challanDate: h.challan_date ?? null,
    vehicleNo: h.vehicle_no ?? '', transporterName: h.transporter_name ?? '', driverName: h.driver_name ?? '', lrNo: h.lr_no ?? '',
    lrDate: h.lr_date ?? null, receivedByUserId: id(h.received_by_user_id), requesterUserId: id(h.requester_user_id),
    requesterName: h.requester_name ?? null, remarks: h.remarks ?? '', qcStatus: h.qc_status ?? null,
  };
}

/** A GRN's lines with their lot, stock and issues, for the checks and the audit row. */
export async function grnLineSnapshots(q: Queryable, grnId: number): Promise<(LineSnapshot & {
  poLineId: number | null; mlnNo: string | null; lotIssuedQty: string; stockQty: string; voided: boolean;
})[]> {
  const rows = await txQuery<{
    id: number; line_no: number; item_code: string; po_line_id: number | null; grn_qty: string; accepted_qty: string | null;
    rejected_qty: string | null; invoice_qty: string | null; rate: string; batch_no: string; receipt_location: string;
    expiry_date: string | null; label_count: string | null; label_qty: string | null; package_count: string | null;
    packing_type: string; remarks: string; voided_at: unknown; void_reason: string | null; mln_no: string | null;
    lot_issued_qty: string; stock_qty: string; qc_status: string | null;
  }>(
    q,
    `SELECT gl.id, gl.line_no, gl.item_code, gl.po_line_id, gl.grn_qty, gl.accepted_qty, gl.rejected_qty, gl.invoice_qty, gl.rate,
            gl.batch_no, gl.receipt_location, to_char(gl.expiry_date, 'YYYY-MM-DD') AS expiry_date, gl.label_count, gl.label_qty,
            gl.package_count::text AS package_count, gl.packing_type, gl.remarks, gl.voided_at, gl.void_reason, m.mln_no,
            COALESCE((SELECT SUM(sl.outward_qty - sl.inward_qty) FROM stock_ledger sl
                       WHERE m.mln_no IS NOT NULL AND m.mln_no <> '' AND sl.mln_no = m.mln_no
                         AND sl.txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL')), 0) AS lot_issued_qty,
            COALESCE((SELECT SUM(sl.inward_qty - sl.outward_qty) FROM stock_ledger sl
                       WHERE sl.reference_type = 'GRN' AND sl.reference_id = gl.grn_id AND sl.grn_line_id = gl.id), 0) AS stock_qty,
            (SELECT q.status FROM qc_inspections q WHERE q.grn_line_id = gl.id ORDER BY q.id DESC LIMIT 1) AS qc_status
       FROM grn_lines gl
       LEFT JOIN grn_line_mlns m ON m.grn_line_id = gl.id
      WHERE gl.grn_id = $1
      ORDER BY gl.line_no`,
    [grnId],
  );
  const q4 = (v: string | null) => (v == null || v === '' ? null : toQty(v));
  return rows.map((r) => ({
    id: Number(r.id), lineNo: Number(r.line_no), itemCode: r.item_code, poLineId: r.po_line_id == null ? null : Number(r.po_line_id),
    qty: toQty(r.grn_qty), acceptedQty: q4(r.accepted_qty), rejectedQty: q4(r.rejected_qty), invoiceQty: q4(r.invoice_qty),
    rate: toRate(r.rate), batchNo: r.batch_no ?? '', location: r.receipt_location ?? '', expiryDate: r.expiry_date,
    labelCount: q4(r.label_count), labelQty: q4(r.label_qty), packageCount: r.package_count ?? null, packingType: r.packing_type ?? '',
    remarks: r.remarks ?? '', mlnNo: r.mln_no, lotIssuedQty: toQty(r.lot_issued_qty), stockQty: toQty(r.stock_qty),
    qcStatus: r.qc_status, voided: r.voided_at != null, voidReason: r.void_reason,
  }));
}

/** What has left a GRN line's own lot through issues (requisition, direct issue, job work): never taken back by an amendment. */
export async function lotIssuedQty(q: Queryable, grnLineId: number): Promise<{ mlnNo: string | null; issued: string }> {
  const row = await txQueryOne<{ mln_no: string | null; issued: string }>(
    q,
    `SELECT m.mln_no,
            COALESCE((SELECT SUM(sl.outward_qty - sl.inward_qty) FROM stock_ledger sl
                       WHERE m.mln_no IS NOT NULL AND m.mln_no <> '' AND sl.mln_no = m.mln_no
                         AND sl.txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL')), 0) AS issued
       FROM grn_lines gl LEFT JOIN grn_line_mlns m ON m.grn_line_id = gl.id
      WHERE gl.id = $1`,
    [grnLineId],
  );
  return { mlnNo: row?.mln_no ?? null, issued: toQty(row?.issued ?? '0') };
}

/** Refuses a quantity that would take a line's lot below what was already issued from it. */
export async function assertLotKeepsIssued(
  q: Queryable, line: { id: number; line_no: number; item_code: string }, newUsable: string,
): Promise<void> {
  const lot = await lotIssuedQty(q, line.id);
  if (dec(newUsable).lessThan(dec(lot.issued))) {
    throw BusinessRuleError(
      `${line.item_code} (line ${line.line_no}): ${lot.issued} of its lot ${lot.mlnNo ?? ''} has already been issued ` +
      `(requisition, direct issue or job work), so its usable quantity cannot go below ${lot.issued}. ` +
      'Reverse those issues first. Nothing was saved.',
      { rule: 'GRN_AMEND_LOT_ISSUED', itemCode: line.item_code, lineNo: line.line_no, mlnNo: lot.mlnNo, issuedFromLot: lot.issued },
    );
  }
}

export interface VoidedLineEffect {
  lineId: number; lineNo: number; itemCode: string; mlnNo: string | null;
  stockReversed: string; inspectionsClosed: number; poLineId: number | null;
}

/**
 * Removes one posted GRN line (grn.adjust): reverses what it put into stock, closes its inspections and
 * keeps the line with quantity 0. Runs inside the caller's transaction, under the GRN header lock.
 */
export async function voidPostedGrnLine(
  tx: Queryable,
  line: {
    id: number; line_no: number; item_id: number; item_code: string; po_line_id: number | null; grn_qty: string;
    accepted_qty: string | null; uom_id: number | null; batch_no: string; receipt_location: string;
  },
  ctx: { grnId: number; grnNo: string; grnDate: string; supplierId: number | null; userId: number; reason: string },
): Promise<VoidedLineEffect> {
  const lot = await lotIssuedQty(tx, line.id);
  if (dec(lot.issued).greaterThan(0)) {
    throw BusinessRuleError(
      `Line ${line.line_no} (${line.item_code}) cannot be removed: ${lot.issued} of its lot ${lot.mlnNo ?? ''} has already been issued ` +
      '(requisition, direct issue or job work). Reverse those issues first. Nothing was saved.',
      { rule: 'GRN_AMEND_LOT_ISSUED', itemCode: line.item_code, lineNo: line.line_no, mlnNo: lot.mlnNo, issuedFromLot: lot.issued },
    );
  }
  // Exactly what this line put into stock (its GRN ledger rows net): a line held for QC put in only what QC released.
  const inStock = await txQueryOne<{ qty: string }>(
    tx,
    `SELECT COALESCE(SUM(inward_qty - outward_qty), 0) AS qty FROM stock_ledger
      WHERE reference_type = 'GRN' AND reference_id = $1 AND grn_line_id = $2`,
    [ctx.grnId, line.id],
  );
  const reversed = dec(inStock?.qty ?? '0');
  if (reversed.greaterThan(0)) {
    // Locks the item, refuses a negative balance, writes GRN_REVERSAL and the inventory-sheet correction.
    await adjustGrnLineStock(
      tx,
      { id: line.id, item_id: line.item_id, po_line_id: line.po_line_id, grn_qty: '0', accepted_qty: null, uom_id: line.uom_id, batch_no: line.batch_no, receipt_location: line.receipt_location },
      toQty(reversed.negated()),
      { grnId: ctx.grnId, grnNo: ctx.grnNo, grnDate: ctx.grnDate, supplierId: ctx.supplierId, userId: ctx.userId },
    );
  }
  // The lot stays (its number is never reused) with nothing left in it.
  await tx.query('UPDATE grn_line_mlns SET qty = 0 WHERE grn_line_id = $1', [line.id]);
  // No inspection of a removed line may release stock any more: open ones are closed, decided ones stay
  // as QC recorded them (the decision-change route refuses a removed line).
  const closed = await txQuery<{ id: number }>(
    tx,
    `UPDATE qc_inspections
        SET status = 'CANCELLED', next_action = 'Closed: line removed from the GRN',
            remarks = CASE WHEN COALESCE(remarks, '') = '' THEN $2 ELSE remarks || ' | ' || $2 END, updated_at = now()
      WHERE grn_line_id = $1 AND status IN ('PENDING_QC', 'QC_IN_PROGRESS', 'ON_HOLD')
      RETURNING id`,
    [line.id, `Line removed from GRN ${ctx.grnNo}: ${ctx.reason}`],
  );
  await tx.query(
    `UPDATE grn_lines
        SET grn_qty = 0,
            accepted_qty = CASE WHEN accepted_qty IS NULL THEN NULL ELSE 0 END,
            rejected_qty = CASE WHEN rejected_qty IS NULL THEN NULL ELSE 0 END,
            voided_at = now(), voided_by = $2, void_reason = $3, updated_at = now()
      WHERE id = $1`,
    [line.id, ctx.userId, ctx.reason],
  );
  return {
    lineId: line.id, lineNo: line.line_no, itemCode: line.item_code, mlnNo: lot.mlnNo,
    stockReversed: toQty(reversed), inspectionsClosed: closed.length, poLineId: line.po_line_id,
  };
}
