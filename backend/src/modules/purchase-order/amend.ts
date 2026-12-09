/**
 * Amending an issued purchase order (owner directive 5-Dec-2026, Part 2 "allow editing after approval").
 *
 * PUT /purchase-orders/:id of an OPEN, PARTIALLY_RECEIVED or COMPLETED order is an AMENDMENT: it needs
 * po.adjust and a reason, the reason goes on every history row of the save, and one AMEND audit row keeps
 * the order's lines before and after with every changed field. The existing line rules still apply
 * (writePoLines: a saved line keeps its item, never goes below what was received, the indent draw and
 * excess checks). This module adds the checks that keep received quantities and money from changing
 * without an explicit decision:
 *
 *   - A line with receipts keeps its unit. A change of its rate, discount or GST changes the value of what
 *     was already received (PO and GRN screens value receipts at the PO line's rate), so it is saved only
 *     with confirmReceivedValueChange: true; otherwise 409 RECEIVED_VALUE_CONFIRMATION_REQUIRED lists each
 *     such line with the received value before and after. The GRN's own records are never rewritten.
 *   - A line that any GRN line refers to (draft, posted or cancelled) is never removed: posted receipts
 *     are short-closed instead, a draft GRN is changed first.
 *   - The supplier cannot change once anything was received against the order (draft GRNs included).
 *   - An order imported from the Google Sheet (created_by NULL) follows the sheet: the sync rewrites its
 *     quantities and rates and re-creates removed lines, so an amendment may not add or remove its lines
 *     or change their quantity, rate, discount, GST or unit (other details stay editable).
 */
import { txQuery, type Queryable } from '../../db/index.js';
import { AppError, BusinessRuleError, ConflictError } from '../../core/errors.js';
import { dec, toQty, toRate, lineAmount } from '../../domain/money.js';
import type { LineSnapshot } from '../../core/line-diff.js';

/** 409 details.rule of a received line's value change sent without confirmReceivedValueChange. */
export const RECEIVED_VALUE_RULE = 'RECEIVED_VALUE_CONFIRMATION_REQUIRED';

export const PO_LINE_FIELDS = [
  'itemCode', 'qty', 'uomId', 'rate', 'discountPct', 'gstPct', 'hsnCode', 'specification', 'deliveryDate', 'remarks', 'sources',
  'machineNo', 'ursNo',
  // Migration 150: the line's optional comparison vendors (by name).
  'vendor1', 'vendor2', 'finalVendor',
] as const;

export interface PoAmendLineInput {
  id?: number | null;
  itemId: number;
  poQty: string | number;
  uomId?: number | null;
  rate: string | number;
  discountPct: string | number;
  gstPct?: string | number | null;
  sources: { indentLineId: number; consumedQty: string | number }[];
}

/** The order's lines with what was received and what refers to them, for the checks and the audit row. */
export async function poLineSnapshots(q: Queryable, poId: number): Promise<(LineSnapshot & {
  receivedQty: string; grnRefs: string | null; grnRefCount: number; amount: string;
})[]> {
  const rows = await txQuery<{
    id: number; line_no: number; item_code: string; po_qty: string; uom_id: number | null; rate: string; discount_pct: string;
    gst_pct: string | null; hsn_code: string | null; item_specification: string; delivery_date: string | null; remarks: string;
    amount: string; received_qty: string; grn_refs: string | null; grn_ref_count: number; sources: string | null;
    machine_no: string | null; urs_no: string | null;
    vendor1: string | null; vendor2: string | null; final_vendor: string | null;
  }>(
    q,
    `SELECT pol.id, pol.line_no, pol.item_code, pol.po_qty, pol.uom_id, pol.rate, pol.discount_pct, pol.gst_pct, pol.hsn_code,
            pol.item_specification, to_char(pol.delivery_date, 'YYYY-MM-DD') AS delivery_date, pol.remarks, pol.amount,
            pol.machine_no, (SELECT u.urs_no FROM urs_forms u WHERE u.po_line_id = pol.id) AS urs_no,
            (SELECT s.supplier_name FROM suppliers s WHERE s.id = pol.vendor1_supplier_id) AS vendor1,
            (SELECT s.supplier_name FROM suppliers s WHERE s.id = pol.vendor2_supplier_id) AS vendor2,
            (SELECT s.supplier_name FROM suppliers s WHERE s.id = pol.final_vendor_supplier_id) AS final_vendor,
            COALESCE((SELECT SUM(gl.grn_qty) FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
                       WHERE gl.po_line_id = pol.id AND gh.status = 'POSTED'), 0) AS received_qty,
            (SELECT string_agg(DISTINCT gh.grn_no || ' (' || CASE WHEN gl.voided_at IS NOT NULL THEN 'line removed' ELSE lower(gh.status) END || ')', ', ')
               FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id WHERE gl.po_line_id = pol.id) AS grn_refs,
            (SELECT count(*)::int FROM grn_lines gl WHERE gl.po_line_id = pol.id) AS grn_ref_count,
            (SELECT string_agg(ih.indent_no || ' L' || il.line_no || ' x ' || trim(to_char(pis.consumed_qty, 'FM999999999990.0000')), '; ' ORDER BY pis.id)
               FROM po_indent_sources pis
               JOIN purchase_indent_lines il ON il.id = pis.indent_line_id
               JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
              WHERE pis.po_line_id = pol.id) AS sources
       FROM purchase_order_lines pol
      WHERE pol.po_id = $1
      ORDER BY pol.line_no`,
    [poId],
  );
  return rows.map((r) => ({
    id: Number(r.id), lineNo: Number(r.line_no), itemCode: r.item_code, qty: toQty(r.po_qty),
    uomId: r.uom_id == null ? null : Number(r.uom_id), rate: toRate(r.rate), discountPct: toRate(r.discount_pct),
    gstPct: r.gst_pct == null ? null : Number(r.gst_pct), hsnCode: r.hsn_code ?? '', specification: r.item_specification ?? '',
    deliveryDate: r.delivery_date, remarks: r.remarks ?? '', amount: String(r.amount),
    receivedQty: toQty(r.received_qty), grnRefs: r.grn_refs, grnRefCount: Number(r.grn_ref_count), sources: r.sources ?? '',
    machineNo: r.machine_no ?? null, ursNo: r.urs_no ?? null,
    vendor1: r.vendor1 ?? null, vendor2: r.vendor2 ?? null, finalVendor: r.final_vendor ?? null,
  }));
}

/** What a rate, discount or GST change does to the value of what a line already received (taxable and with GST). */
export interface ReceivedValueChange {
  lineNo: number; itemCode: string; receivedQty: string;
  rate: { from: string; to: string }; discountPct: { from: string; to: string }; gstPct: { from: number | null; to: number | null };
  receivedValue: { from: string; to: string }; receivedValueWithGst: { from: string; to: string };
}

type PoLineSnap = Awaited<ReturnType<typeof poLineSnapshots>>[number];

const withGst = (amount: string, gst: number | null) => dec(amount).times(dec(1).plus(dec(gst ?? 0).dividedBy(100))).toFixed(2);

/** Before the save: what an amendment may not do to the lines as they are (removals, sheet orders, received units). */
export function assertPoAmendmentLines(
  poNo: string, linesBefore: readonly PoLineSnap[], sent: readonly PoAmendLineInput[], opts: { sheetOwned: boolean },
): void {
  const byId = new Map(linesBefore.map((l) => [Number(l.id), l]));
  const sentIds = new Set(sent.filter((l) => l.id != null).map((l) => Number(l.id)));
  for (const b of linesBefore) {
    if (sentIds.has(Number(b.id))) continue;
    if (opts.sheetOwned) throw sheetOwned(poNo, `line ${b.lineNo} (${b.itemCode}) cannot be removed`);
    if (b.grnRefCount > 0) {
      throw new AppError('BUSINESS_RULE_VIOLATION', 422,
        (dec(b.receivedQty).greaterThan(0)
          ? `Line ${b.lineNo} (${b.itemCode}) of purchase order ${poNo} already has ${toQty(b.receivedQty)} received (${b.grnRefs ?? 'GRN'}) and cannot be removed: ` +
            'short-close the line to stop receiving the rest (Close line on the purchase order). '
          : `Line ${b.lineNo} (${b.itemCode}) of purchase order ${poNo} is named by goods receipts (${b.grnRefs ?? 'GRN'}) and cannot be removed. ` +
            'Short-close the line instead (a draft GRN that names it can first be changed). ') + 'Nothing was saved.',
        { details: { rule: 'PO_AMEND_LINE_HAS_RECEIPTS', lineNo: b.lineNo, itemCode: b.itemCode, grns: b.grnRefs } });
    }
  }
  if (opts.sheetOwned && sent.some((l) => l.id == null)) throw sheetOwned(poNo, 'lines cannot be added');
  for (const line of sent) {
    if (line.id == null) continue;
    const b = byId.get(Number(line.id));
    if (!b) continue; // writePoLines refuses a line that is not the order's
    const unitChanged = line.uomId != null && Number(line.uomId) !== Number(b.uomId ?? 0);
    if (unitChanged && dec(b.receivedQty).greaterThan(0)) {
      throw new AppError('BUSINESS_RULE_VIOLATION', 422,
        `Line ${b.lineNo} (${b.itemCode}) of purchase order ${poNo}: ${toQty(b.receivedQty)} was received in its unit, so the unit cannot change. Nothing was saved.`,
        { details: { rule: 'PO_AMEND_RECEIVED_UNIT', lineNo: b.lineNo, itemCode: b.itemCode } });
    }
  }
}

/**
 * After the lines are written (same transaction, so a refusal undoes the save): a sheet order's line
 * values must be as they were, and a value change on a line with receipts needs the confirmation.
 */
export function assertPoAmendmentValues(
  poNo: string, linesBefore: readonly PoLineSnap[], linesAfter: readonly PoLineSnap[],
  opts: { sheetOwned: boolean; confirmReceivedValueChange: boolean },
): { receivedValueChanges: ReceivedValueChange[] } {
  const afterById = new Map(linesAfter.map((l) => [Number(l.id), l]));
  const receivedValueChanges: ReceivedValueChange[] = [];
  for (const b of linesBefore) {
    const a = afterById.get(Number(b.id));
    if (!a) continue;
    const num = (v: unknown) => dec(String(v ?? 0));
    const rateChanged = !num(a.rate).equals(num(b.rate));
    const discChanged = !num(a.discountPct).equals(num(b.discountPct));
    const gstChanged = !num(a.gstPct).equals(num(b.gstPct));
    const qtyChanged = !num(a.qty).equals(num(b.qty));
    const unitChanged = Number(a.uomId ?? 0) !== Number(b.uomId ?? 0);
    if (opts.sheetOwned && (qtyChanged || rateChanged || discChanged || gstChanged || unitChanged)) {
      throw sheetOwned(poNo, `line ${b.lineNo} (${b.itemCode}) keeps its quantity, rate, discount, GST and unit`);
    }
    if (dec(b.receivedQty).greaterThan(0) && (rateChanged || discChanged || gstChanged)) {
      const fromValue = lineAmount(b.receivedQty, String(b.rate), String(b.discountPct));
      const toValue = lineAmount(b.receivedQty, String(a.rate), String(a.discountPct));
      const gFrom = b.gstPct == null ? null : Number(b.gstPct);
      const gTo = a.gstPct == null ? null : Number(a.gstPct);
      receivedValueChanges.push({
        lineNo: b.lineNo, itemCode: b.itemCode, receivedQty: toQty(b.receivedQty),
        rate: { from: toRate(String(b.rate)), to: toRate(String(a.rate)) },
        discountPct: { from: toRate(String(b.discountPct)), to: toRate(String(a.discountPct)) },
        gstPct: { from: gFrom, to: gTo },
        receivedValue: { from: fromValue, to: toValue },
        receivedValueWithGst: { from: withGst(fromValue, gFrom), to: withGst(toValue, gTo) },
      });
    }
  }
  if (receivedValueChanges.length > 0 && !opts.confirmReceivedValueChange) {
    throw ConflictError(
      `This amendment changes the rate, discount or GST of ${receivedValueChanges.length} line(s) of purchase order ${poNo} ` +
      'that have goods received: the value of those receipts changes with it. Confirm the change to save it. Nothing was saved.',
      { rule: RECEIVED_VALUE_RULE, lines: receivedValueChanges },
    );
  }
  return { receivedValueChanges };
}

function sheetOwned(poNo: string, what: string): AppError {
  return BusinessRuleError(
    `Purchase order ${poNo} comes from the Google Sheet, and the sheet sync keeps its lines, quantities and rates as the sheet has them ` +
    `(an amendment made here would be undone): ${what}. Change it in the sheet, or change only its other details here. Nothing was saved.`,
    { rule: 'PO_AMEND_SHEET_OWNED' },
  );
}

/** The order's header as the amendment's audit row records it (values and totals). */
export async function poHeaderSnapshot(q: Queryable, poId: number): Promise<Record<string, unknown>> {
  const rows = await txQuery<Record<string, unknown>>(
    q,
    `SELECT h.status, h.supplier_id AS "supplierId", s.supplier_name AS "supplierName",
            to_char(h.po_date, 'YYYY-MM-DD') AS "poDate", to_char(h.delivery_date, 'YYYY-MM-DD') AS "deliveryDate",
            to_char(h.additional_expected_date, 'YYYY-MM-DD') AS "additionalExpectedDate",
            h.delivery_address AS "deliveryAddress", h.remarks, h.quotation_no AS "quotationNo",
            to_char(h.quotation_date, 'YYYY-MM-DD') AS "quotationDate", h.currency_code AS "currencyCode", h.tax_type AS "taxType",
            h.exchange_rate AS "exchangeRate",
            h.discount_mode AS "discountMode", h.discount_value AS "discountValue", h.freight_mode AS "freightMode",
            h.freight_value AS "freightValue", h.packing_mode AS "packingMode", h.packing_value AS "packingValue",
            h.insurance_mode AS "insuranceMode", h.insurance_value AS "insuranceValue",
            h.freight_gst_pct AS "freightGstPct", h.packing_gst_pct AS "packingGstPct", h.insurance_gst_pct AS "insuranceGstPct",
            b.total_amount AS "totalAmount", b.grand_total AS "grandTotal", b.received_amount AS "receivedAmount",
            b.pending_amount AS "pendingAmount", b.total_po_qty AS "totalPoQty", b.total_received_qty AS "totalReceivedQty",
            b.total_pending_qty AS "totalPendingQty"
       FROM purchase_order_headers h
       JOIN v_po_header_balance b ON b.po_id = h.id
       LEFT JOIN suppliers s ON s.id = h.supplier_id
      WHERE h.id = $1`,
    [poId],
  );
  return rows[0] ?? {};
}

/** The header fields an amendment's audit row compares (totals included: what the change did to the money). */
export const PO_HEADER_FIELDS = [
  'status', 'supplierId', 'poDate', 'deliveryDate', 'additionalExpectedDate', 'deliveryAddress', 'remarks', 'quotationNo',
  'quotationDate', 'currencyCode', 'exchangeRate', 'taxType', 'discountMode', 'discountValue', 'freightMode', 'freightValue', 'packingMode',
  'packingValue', 'insuranceMode', 'insuranceValue', 'freightGstPct', 'packingGstPct', 'insuranceGstPct',
  'totalAmount', 'grandTotal', 'receivedAmount', 'pendingAmount', 'totalPoQty', 'totalPendingQty',
] as const;
