/**
 * Builds each final soft-copy format (model.ts) from the database.
 *
 * Quantities and amounts are read from the same rows and views the screens use
 * (v_po_header_balance, v_po_line_balance, v_requisition_line_balance, the GRN
 * and issue-slip lines), never recomputed from anything else, so a printed
 * figure always equals the record. Fields the database does not hold for a
 * document type (a requisition has no required-by date, a purchase order has no
 * stored terms beyond its payment terms) are not printed.
 */
import { getDatabase, query, queryOne } from '../../db/index.js';
import { NotFoundError } from '../../core/errors.js';
import { loadCompanySettings } from '../../domain/company.js';
import { amountInWords, currencyAmountInWords } from '../../domain/numberToWords.js';
import Decimal from 'decimal.js';
import { dec, toQty } from '../../domain/money.js';
import { usableQtyOf } from '../../domain/stock.js';
import { loadPoTermsForPrint } from '../terms/index.js';
import {
  DOC_KINDS, type DocKind, type DocModel, type DocSection, type DocSignature, type Field, type PoGstBreakupRow, type Row,
} from './model.js';
import { getPrintStatus } from './prints.js';
import { exchangeRateText, formatPrintMoney, poPrintCurrency, printMoney, printRate } from './po-currency.js';
import { fmtDate, fmtDateTime, fmtMoney, fmtQty, fmtRate } from './render.js';

type R = Record<string, unknown>;

/**
 * A stored value as text, or null when nothing is stored. Dates become ISO strings, and a
 * placeholder the sheet imports left (".", "-") counts as nothing stored.
 */
const s = (v: unknown): string | null => {
  if (v == null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  const t = String(v);
  return /^[\s.\-–—_]*$/.test(t) ? null : t;
};
const words = (v: string): string => v.replace(/_/g, ' ');
/**
 * A referenced document's number as a print lists it: `ZI/RM/0168`, or `ZI/RM/0168 (FY 2025-26)` when it
 * belongs to another financial year than the printed document (numbers restart every 1 April, migration 120).
 */
export const refWithFy = (docNo: string, refFy: unknown, ownFy: unknown): string =>
  (s(refFy) && s(ownFy) && String(refFy) !== String(ownFy) ? `${docNo} (FY ${String(refFy)})` : docNo);
/** PARTIALLY_ISSUED → Partially Issued. */
const titled = (v: unknown): string => words(String(v ?? '')).toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
const sum = (rows: R[], key: string): string => toQty(rows.reduce((acc, r) => acc.plus(dec(String(r[key] ?? '0'))), dec(0)));
const sumMoney = (rows: R[], key: string): string => rows.reduce((acc, r) => acc.plus(dec(String(r[key] ?? '0'))), dec(0)).toFixed(2);
const person = (name: unknown, code?: unknown): string | null => {
  const n = s(name);
  if (!n) return null;
  const c = s(code);
  return c ? `${n} (${c})` : n;
};

/* ── Purchase Indent ──────────────────────────────────────────────────────── */

async function indentModel(id: number): Promise<DocModel> {
  const h = await queryOne<R>(
    `SELECT h.*, it.name AS indent_type_name, d.name AS department_name, cc.name AS cost_centre_name,
            sp.supplier_name AS suggested_supplier_name,
            ru.employee_name AS requested_by_name, ru.employee_id AS requested_by_code,
            cu.employee_name AS prepared_by_name, cu.employee_id AS prepared_by_code,
            au.employee_name AS approved_by_name, au.employee_id AS approved_by_code,
            su.employee_name AS submitted_by_name
       FROM purchase_indent_headers h
       LEFT JOIN lookups it ON it.id = h.indent_type_id
       LEFT JOIN lookups d ON d.id = h.department_id
       LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
       LEFT JOIN suppliers sp ON sp.id = h.suggested_supplier_id
       LEFT JOIN users ru ON ru.id = h.requested_by_user_id
       LEFT JOIN users cu ON cu.id = h.created_by
       LEFT JOIN users au ON au.id = h.approved_by
       LEFT JOIN users su ON su.id = h.submitted_by
      WHERE h.id = $1`,
    [id],
  );
  if (!h) throw NotFoundError('Purchase indent');
  const lines = await query<R>(
    `SELECT l.id, l.line_no, l.item_code, l.item_description, l.machine_no,
            COALESCE(NULLIF(l.item_specification, ''), i.item_specification) AS item_specification,
            i.hsn_code, l.indent_qty, u.code AS uom_code, l.estimated_rate,
            ROUND(l.indent_qty * COALESCE(l.estimated_rate, 0), 2) AS estimated_value,
            l.required_by_date, l.remarks, d.name AS department_name, cc.name AS cost_centre_name
       FROM purchase_indent_lines l
       LEFT JOIN items i ON i.id = l.item_id
       LEFT JOIN lookups u ON u.id = l.uom_id
       LEFT JOIN lookups d ON d.id = l.department_id
       LEFT JOIN lookups cc ON cc.id = l.cost_centre_id
      WHERE l.indent_id = $1
      ORDER BY l.line_no`,
    [id],
  );
  const approvals = await query<R>(
    `SELECT a.level, a.action, COALESCE(NULLIF(a.actor_name, ''), u.employee_name) AS actor_name,
            COALESCE(NULLIF(a.actor_employee_id, ''), u.employee_id) AS actor_code,
            a.authority, a.reason, a.from_status, a.to_status, a.created_at
       FROM indent_approvals a
       LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.indent_id = $1
      ORDER BY a.created_at, a.id`,
    [id],
  );
  const urs = await ursRows('u.indent_id = $1', id);
  const headerDept = s(h.department_name);
  const headerCc = s(h.cost_centre_name);
  // The Machine No sub-line (migration 148) only when a line has a machine: an indent without one
  // prints, and exports to Excel, exactly as before (no empty Machine column).
  const hasMachine = lines.some((l) => s(l.machine_no));
  const rows: Row[] = lines.map((l) => {
    const otherDept = (s(l.department_name) && s(l.department_name) !== headerDept) || (s(l.cost_centre_name) && s(l.cost_centre_name) !== headerCc);
    return {
      sr: Number(l.line_no),
      item_code: s(l.item_code),
      ...(hasMachine ? { machine: s(l.machine_no) } : {}),
      description: s(l.item_description),
      hsn: s(l.hsn_code),
      specification: s(l.item_specification),
      uom: s(l.uom_code),
      qty: String(l.indent_qty),
      required_by: s(l.required_by_date) ?? null,
      est_rate: l.estimated_rate == null ? null : String(l.estimated_rate),
      est_value: l.estimated_rate == null ? null : String(l.estimated_value),
      remarks: s(l.remarks),
      line_dept: otherDept ? [s(l.department_name), s(l.cost_centre_name)].filter(Boolean).join(' · ') : null,
    };
  });
  const lastApproval = [...approvals].reverse().find((a) => String(a.action).toUpperCase().includes('APPROV'));
  const approvedBy = person(h.approved_by_name, h.approved_by_code) ?? (lastApproval ? person(lastApproval.actor_name, lastApproval.actor_code) : null);
  const approvedAt = s(h.approved_at) ?? (lastApproval ? s(lastApproval.created_at) : null);
  const total = sum(lines, 'indent_qty');
  const totalValue = sumMoney(lines.filter((l) => l.estimated_rate != null), 'estimated_value');

  return {
    kind: 'indent',
    title: 'PURCHASE INDENT',
    docNo: String(h.indent_no),
    docDate: s(h.indent_date),
    status: words(String(h.status ?? '')),
    company: await loadCompanySettings(),
    boxes: [
      {
        title: 'Department',
        fields: [
          ['Indent Type', s(h.indent_type_name)],
          ['Department', headerDept],
          ['Cost Centre', headerCc],
          ['Suggested Supplier', s(h.suggested_supplier_name)],
        ],
      },
      {
        title: 'Request',
        fields: [
          ['Requested By', person(h.requested_by_name, h.requested_by_code)],
          ['Prepared By', person(h.prepared_by_name, h.prepared_by_code)],
          ['Required By', s(h.required_by_date) ? fmtDate(h.required_by_date) : null],
          ['Approved By', approvedBy
            ? `${approvedBy}${approvedAt ? `, ${fmtDateTime(approvedAt)}` : ''}`
            : approvedAt ? `Approver not recorded, ${fmtDateTime(approvedAt)}` : null],
        ],
      },
    ],
    lines: {
      columns: [
        { key: 'sr', header: 'Sr', align: 'c', width: '22px' },
        { key: 'item_code', header: 'Item Code', mono: true, width: '78px', ...(hasMachine ? { subKey: 'machine', subHeader: 'Machine' } : {}) },
        { key: 'description', header: 'Description', subKey: 'hsn', subHeader: 'HSN/SAC' },
        { key: 'specification', header: 'Specification', subKey: 'line_dept', subHeader: 'Dept' },
        { key: 'uom', header: 'Unit', align: 'c', width: '34px' },
        { key: 'qty', header: 'Quantity', kind: 'qty', width: '54px' },
        { key: 'required_by', header: 'Required By', kind: 'date', align: 'c', width: '62px' },
        { key: 'est_rate', header: 'Est. Rate', kind: 'money', width: '56px' },
        { key: 'est_value', header: 'Est. Value', kind: 'money', width: '64px' },
        { key: 'remarks', header: 'Purpose / Remarks', width: '96px' },
      ],
      rows,
      totals: { sr: null, qty: total, est_value: lines.some((l) => l.estimated_rate != null) ? totalValue : null },
      empty: 'This indent has no lines.',
    },
    summary: null,
    sections: [
      ...(s(h.remarks) ? [{ title: 'Purpose / Remarks', text: String(h.remarks) }] : []),
      {
        title: 'Approval Details',
        table: {
          columns: [
            { key: 'level', header: 'Level', align: 'c', width: '36px' },
            { key: 'action', header: 'Decision', width: '80px' },
            { key: 'by', header: 'By' },
            { key: 'authority', header: 'Authority', width: '90px' },
            { key: 'at', header: 'When', kind: 'datetime', width: '110px' },
            { key: 'reason', header: 'Reason / Note' },
          ],
          rows: approvals.map((a) => ({
            level: a.level == null ? null : String(a.level),
            action: words(String(a.action ?? '')),
            by: person(a.actor_name, a.actor_code),
            authority: s(a.authority) ? words(String(a.authority)) : null,
            at: s(a.created_at),
            reason: s(a.reason),
          })),
          empty: approvedBy
            ? `Approved by ${approvedBy}${approvedAt ? ` on ${fmtDateTime(approvedAt)}` : ''}; no approval steps are recorded in the ERP for this indent.`
            : approvedAt
              ? `Marked approved on ${fmtDateTime(approvedAt)}; who approved it is not recorded for this indent.`
              : 'No approval decision is recorded for this indent.',
        },
      },
      ...(s(h.rejection_reason) ? [{ title: 'Rejection', fields: [['Reason', s(h.rejection_reason)], ['Rejected At', s(h.rejected_at) ? fmtDateTime(h.rejected_at) : null]] as Field[] }] : []),
      // One section per line that has a URS (migration 148), after the lines and before the signatures.
      ...urs.map(ursIndentSection),
    ],
    signatures: [
      { label: 'Prepared By', name: s(h.prepared_by_name), at: s(h.created_at) },
      { label: 'Requested By', name: s(h.requested_by_name), at: s(h.submitted_at) },
      { label: 'Approved By', name: approvedBy ? (s(h.approved_by_name) ?? s(lastApproval?.actor_name)) : null, at: approvedAt },
    ],
    print: await getPrintStatus(DOC_KINDS.indent.code, id),
  };
}

/* ── Purchase Order ───────────────────────────────────────────────────────── */

/**
 * The GST of a purchase order by rate, for its print: each line (its amount and stored GST) and each
 * charge (amount, GST %, GST amount as v_po_header_balance computes them) under its own rate. The
 * split follows the view exactly: an INTRA order's row of tax g is CGST round(g / 2, 2) and SGST the
 * rest; an INTER order's is IGST; an order without a tax type keeps one GST figure. So the rows add
 * up to the stored taxable value, CGST, SGST and IGST. [] when the order carries no GST at all.
 */
export function poGstBreakup(
  taxType: 'INTRA' | 'INTER' | null,
  lines: readonly { amount?: unknown; gst_pct?: unknown; gst_amount?: unknown }[],
  charges: readonly (readonly [amount: unknown, pct: unknown, gst: unknown])[] = [],
): PoGstBreakupRow[] {
  const zero = dec(0);
  const buckets = new Map<string, { taxable: Decimal; tax: Decimal; cgst: Decimal; sgst: Decimal }>();
  const add = (amount: unknown, pct: unknown, gst: unknown) => {
    const a = dec(String(amount ?? '0'));
    const g = dec(String(gst ?? '0'));
    if (a.isZero() && g.isZero()) return;
    const rate = dec(String(pct ?? '0')).toString();
    const b = buckets.get(rate) ?? { taxable: zero, tax: zero, cgst: zero, sgst: zero };
    const half = g.div(2).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    buckets.set(rate, { taxable: b.taxable.plus(a), tax: b.tax.plus(g), cgst: b.cgst.plus(half), sgst: b.sgst.plus(g.minus(half)) });
  };
  for (const l of lines) add(l.amount, l.gst_pct, l.gst_amount);
  for (const [amount, pct, gst] of charges) add(amount, pct, gst);
  if ([...buckets.values()].every((b) => b.tax.isZero())) return [];
  return [...buckets.entries()]
    .sort((x, y) => Number(x[0]) - Number(y[0]))
    .map(([rate, b]) => ({
      rate,
      taxable: b.taxable.toFixed(2),
      cgst: taxType === 'INTRA' ? b.cgst.toFixed(2) : null,
      sgst: taxType === 'INTRA' ? b.sgst.toFixed(2) : null,
      igst: taxType === 'INTER' ? b.tax.toFixed(2) : null,
      tax: b.tax.toFixed(2),
    }));
}

async function poModel(id: number): Promise<DocModel> {
  const h = await queryOne<R>(
    `SELECT h.*, COALESCE(it.name, pt.name) AS po_type_name,
            sp.supplier_name, sp.supplier_code, sp.address AS supplier_address, sp.city AS supplier_city,
            sp.state AS supplier_state, sp.pin_code AS supplier_pin, sp.gst_no AS supplier_gst,
            sp.mobile_no AS supplier_mobile, sp.email AS supplier_email, sp.contact_person AS supplier_contact,
            cu.employee_name AS created_by_name, iu.employee_name AS issued_by_name,
            b.total_po_qty, b.total_amount, b.total_gst_amount, b.discount_amount, b.freight_amount, b.packing_amount,
            b.insurance_amount, b.charges_gst_amount, b.taxable_amount, b.total_tax_amount,
            b.cgst_amount, b.sgst_amount, b.igst_amount, b.grand_total,
            b.freight_gst_amount, b.packing_gst_amount, b.insurance_gst_amount
       FROM purchase_order_headers h
       JOIN v_po_header_balance b ON b.po_id = h.id
       JOIN suppliers sp ON sp.id = h.supplier_id
       LEFT JOIN lookups pt ON pt.id = h.po_type_id
       LEFT JOIN lookups it ON it.id = h.indent_type_id
       LEFT JOIN users cu ON cu.id = h.created_by
       LEFT JOIN users iu ON iu.id = h.issued_by
      WHERE h.id = $1`,
    [id],
  );
  if (!h) throw NotFoundError('Purchase order');
  const lines = await query<R>(
    `SELECT v.line_no, v.item_code, v.item_description, v.item_specification, v.po_qty, v.rate, v.discount_pct,
            v.amount, v.gst_pct, v.gst_amount, v.delivery_date, l.hsn_code, l.remarks, u.code AS uom_code
       FROM v_po_line_balance v
       JOIN purchase_order_lines l ON l.id = v.po_line_id
       LEFT JOIN lookups u ON u.id = v.uom_id
      WHERE v.po_id = $1
      ORDER BY v.line_no`,
    [id],
  );
  const sources = await query<R>(
    `SELECT src.po_line_no, src.indent_no, src.consumed_qty, ih.financial_year AS indent_fy
       FROM v_po_line_sources src
       JOIN purchase_indent_headers ih ON ih.id = src.indent_id
      WHERE src.po_id = $1 ORDER BY src.po_line_no, src.indent_no`,
    [id],
  );
  const indentRef = (x: R): string => refWithFy(String(x.indent_no), x.indent_fy, h.financial_year);
  const srcByLine = new Map<number, string[]>();
  for (const x of sources) {
    const k = Number(x.po_line_no);
    (srcByLine.get(k) ?? srcByLine.set(k, []).get(k)!).push(`${indentRef(x)} (${fmtQty(x.consumed_qty)})`);
  }
  const indentNos = [...new Set(sources.map(indentRef))];
  const isDirect = String(h.source_mode ?? '') === 'DIRECT';
  const has = (v: unknown) => v != null && Number(v) !== 0;

  // The print currency (migration 150): a PO with an exchange-rate snapshot prints in its own currency,
  // every other PO in INR exactly as stored. Converted, each INR part (a line's amount and GST, a charge
  // and its GST, the discount) is divided by the rate and rounded to 2 decimals, and every total is the
  // sum of the converted parts, so the printed figures add up (po-currency.ts).
  const cur = poPrintCurrency(h.currency_code, h.exchange_rate);
  const fx = cur.rate !== null;
  const money = (v: unknown): string => formatPrintMoney(v, cur);
  const conv = (v: unknown): Decimal => printMoney(v, cur);
  const lineParts = lines.map((l) => ({ amount: conv(l.amount), gst: conv(l.gst_amount) }));
  const chargeParts = ([
    [h.freight_amount, h.freight_gst_pct, h.freight_gst_amount],
    [h.packing_amount, h.packing_gst_pct, h.packing_gst_amount],
    [h.insurance_amount, h.insurance_gst_pct, h.insurance_gst_amount],
  ] as const).map(([amount, pct, gst]) => ({ amount: conv(amount), pct, gst: conv(gst) }));
  const total = (parts: Decimal[]): Decimal => parts.reduce((acc, p) => acc.plus(p), dec(0));

  const taxType = h.tax_type === 'INTRA' || h.tax_type === 'INTER' ? h.tax_type : null;
  const gstBreakup = fx
    ? poGstBreakup(
      taxType,
      lines.map((l, i) => ({ amount: lineParts[i]!.amount.toFixed(2), gst_pct: l.gst_pct, gst_amount: lineParts[i]!.gst.toFixed(2) })),
      chargeParts.map((c) => [c.amount.toFixed(2), c.pct, c.gst.toFixed(2)] as const),
    )
    : poGstBreakup(taxType, lines, [
      [h.freight_amount, h.freight_gst_pct, h.freight_gst_amount],
      [h.packing_amount, h.packing_gst_pct, h.packing_gst_amount],
      [h.insurance_amount, h.insurance_gst_pct, h.insurance_gst_amount],
    ]);

  // The amounts panel: INR as v_po_header_balance stores it; in a foreign currency, added up from the parts.
  const subtotalFc = total(lineParts.map((p) => p.amount));
  const taxFc = total([...lineParts.map((p) => p.gst), ...chargeParts.map((c) => c.gst)]);
  const cgstFc = total(gstBreakup.map((r) => dec(r.cgst ?? '0')));
  const fig = fx
    ? {
        subtotal: subtotalFc.toFixed(2),
        discount: conv(h.discount_amount).toFixed(2),
        freight: chargeParts[0]!.amount.toFixed(2),
        packing: chargeParts[1]!.amount.toFixed(2),
        insurance: chargeParts[2]!.amount.toFixed(2),
        cgst: cgstFc.toFixed(2),
        sgst: taxFc.minus(cgstFc).toFixed(2),
        igst: taxFc.toFixed(2),
        tax: taxFc.toFixed(2),
        grand: subtotalFc.minus(conv(h.discount_amount)).plus(total(chargeParts.map((c) => c.amount))).plus(taxFc).toFixed(2),
      }
    : {
        subtotal: String(h.total_amount ?? h.taxable_amount ?? '0'),
        discount: h.discount_amount,
        freight: h.freight_amount,
        packing: h.packing_amount,
        insurance: h.insurance_amount,
        cgst: h.cgst_amount,
        sgst: h.sgst_amount,
        igst: h.igst_amount,
        tax: h.total_tax_amount ?? h.total_gst_amount,
        grand: String(h.grand_total ?? '0'),
      };

  const amountFields: Field[] = [];
  amountFields.push(['Subtotal', money(fig.subtotal)]);
  if (has(h.discount_amount)) amountFields.push([`Discount${String(h.discount_mode) === 'PERCENTAGE' ? ` (${Number(h.discount_value)}%)` : ''}`, `- ${money(fig.discount)}`]);
  if (has(h.freight_amount)) amountFields.push(['Freight', money(fig.freight)]);
  if (has(h.packing_amount)) amountFields.push(['P&F Charges', money(fig.packing)]);
  if (has(h.insurance_amount)) amountFields.push(['Insurance', money(fig.insurance)]);
  // No separate "Charges GST" row: the CGST / SGST / IGST / GST rows below already hold the GST on the
  // charges (v_po_header_balance), and listing it twice made the rows add up to more than the grand total.
  if (has(h.cgst_amount)) amountFields.push(['CGST', money(fig.cgst)]);
  if (has(h.sgst_amount)) amountFields.push(['SGST', money(fig.sgst)]);
  if (has(h.igst_amount)) amountFields.push(['IGST', money(fig.igst)]);
  if (!has(h.cgst_amount) && !has(h.sgst_amount) && !has(h.igst_amount) && has(h.total_tax_amount ?? h.total_gst_amount)) {
    amountFields.push(['GST', money(fig.tax)]);
  }

  // Delivery schedule: the line delivery dates as stored, grouped by date.
  const byDate = new Map<string, number[]>();
  for (const l of lines) {
    const d = s(l.delivery_date) ?? s(h.delivery_date);
    if (!d) continue;
    (byDate.get(d) ?? byDate.set(d, []).get(d)!).push(Number(l.line_no));
  }
  const schedule: Field[] = [...byDate.entries()].map(([d, nos]) => [fmtDate(d), `Line${nos.length > 1 ? 's' : ''} ${nos.join(', ')}`]);
  if (s(h.additional_expected_date)) schedule.push(['Additional expected date', fmtDate(h.additional_expected_date)]);

  const poTerms = await loadPoTermsForPrint(await getDatabase(), id);
  const terms: Field[] = [];
  if (s(h.payment_terms)) terms.push(['Payment Terms', s(h.payment_terms)]);
  if (s(h.currency_code) && String(h.currency_code) !== 'INR') terms.push(['Currency', s(h.currency_code)]);
  const termsTable = poTerms.length > 0
    ? {
        columns: [
          { key: 'sr', header: 'Sr', align: 'c' as const, width: '24px' },
          { key: 'type', header: 'Category', width: '130px' },
          { key: 'code', header: 'Code', mono: true, width: '72px' },
          { key: 'text', header: 'Terms & Conditions' },
        ],
        rows: poTerms.map((t, idx) => ({
          sr: idx + 1,
          type: t.typeName,
          code: t.code,
          text: t.text,
        })),
      }
    : undefined;

  const supplierAddress = [s(h.supplier_address), s(h.supplier_city), s(h.supplier_state), s(h.supplier_pin)].filter(Boolean).join(', ');
  const supplierGst = s(h.supplier_gst);
  const stateCode = s(h.supplier_state_code) ?? (supplierGst && /^\d{2}/.test(supplierGst) ? supplierGst.slice(0, 2) : null);
  const grand = String(fig.grand);
  const exchangeRateAt = s(h.exchange_rate_at);
  const rateText = exchangeRateText(cur);
  const inCode = (header: string): string => (fx ? `${header} (${cur.code})` : header);

  return {
    kind: 'po',
    title: 'PURCHASE ORDER',
    docNo: String(h.po_no),
    docDate: s(h.po_date),
    status: words(String(h.status ?? '')),
    company: await loadCompanySettings(),
    poMeta: {
      supplierName: s(h.supplier_name),
      supplierCode: s(h.supplier_code),
      supplierAddress: supplierAddress || null,
      supplierGst,
      supplierStateCode: stateCode,
      supplierStateName: s(h.supplier_state),
      supplierContact: s(h.supplier_contact),
      supplierMobile: s(h.supplier_mobile),
      supplierEmail: s(h.supplier_email),
      quotationNo: s(h.quotation_no),
      quotationDate: s(h.quotation_date),
      expectedDate: s(h.delivery_date),
      deliveryAddress: s(h.delivery_address),
      indentNos: isDirect ? 'Direct PO (no indent)' : indentNos.join(', ') || null,
      currencyCode: s(h.currency_code) ?? 'INR',
      exchangeRate: h.exchange_rate == null || !(Number(h.exchange_rate) > 0) ? null : Number(h.exchange_rate),
      exchangeRateAt,
      paymentTerms: s(h.payment_terms),
      remarks: s(h.remarks),
      terms: poTerms.map((t) => ({ typeName: t.typeName, typeOrder: t.typeOrder, code: t.code, text: t.text })),
      taxType,
      gstBreakup,
      preparedBy: s(h.created_by_name),
      preparedAt: s(h.created_at),
      approvedBy: s(h.issued_by_name),
      approvedAt: s(h.issued_at),
    },
    boxes: [
      {
        title: 'Vendor',
        fields: [
          ['Name', s(h.supplier_name)],
          ['Code', s(h.supplier_code)],
          ['Address', supplierAddress || null],
          ['GSTIN', s(h.supplier_gst)],
          ['Contact', [s(h.supplier_contact), s(h.supplier_mobile), s(h.supplier_email)].filter(Boolean).join(' · ') || null],
        ],
      },
      {
        title: 'Order',
        fields: [
          // No "PO Type" row: the owner's PO format has none, and a PO's type is its indents' Indent Type.
          ['Reference Indent(s)', isDirect ? 'Direct PO (no indent)' : indentNos.join(', ') || null],
          ['Delivery Address', s(h.delivery_address)],
          ['Expected Delivery', s(h.delivery_date) ? fmtDate(h.delivery_date) : null],
          ['Payment Terms', s(h.payment_terms)],
          ...(rateText
            ? [['Currency', cur.code], ['Exchange Rate', `${rateText} (fixed ${exchangeRateAt ? `on ${fmtDate(exchangeRateAt)} ` : ''}for this order)`]] as Field[]
            : []),
        ],
      },
    ],
    lines: {
      // The Excel copy prints these columns; the PO print and PDF have their own layout (po-layout.ts),
      // which leaves the item code out (owner directive 8-Dec-2026).
      columns: [
        { key: 'sr', header: 'Sr. No.', align: 'c', width: '34px' },
        { key: 'item_code', header: 'Item Code', mono: true, width: '78px' },
        { key: 'description', header: 'Description of Materials', subKey: 'detail', subHeader: 'HSN / Remarks' },
        { key: 'qty', header: 'Qty', kind: 'qty', width: '58px' },
        { key: 'uom', header: 'Unit', align: 'c', width: '40px' },
        { key: 'rate', header: inCode('Rate'), kind: fx ? 'rate' : 'money', width: '68px' },
        { key: 'disc', header: 'Disc. %', kind: 'pct', width: '48px' },
        { key: 'net_rate', header: inCode('Net Rate'), kind: fx ? 'rate' : 'money', width: '62px' },
        { key: 'amount', header: inCode('Amount'), kind: 'money', width: '76px' },
      ],
      rows: lines.map((l, i) => {
        const rateNum = dec(String(l.rate ?? '0'));
        const discNum = dec(String(l.discount_pct ?? '0'));
        const netRate = rateNum.times(dec(1).minus(discNum.div(100)));
        return {
          sr: Number(l.line_no),
          item_code: s(l.item_code),
          description: s(l.item_description),
          detail: [
            s(l.hsn_code) ? `HSN No. : ${String(l.hsn_code)}` : null,
            s(l.item_specification) ? `Spec : ${String(l.item_specification)}` : null,
            s(l.remarks) ? `Remarks : ${String(l.remarks)}` : null,
            l.gst_pct != null && Number(l.gst_pct) > 0 ? `GST : ${Number(l.gst_pct)}%` : null,
          ].filter(Boolean).join('\n') || null,
          qty: String(l.po_qty),
          uom: s(l.uom_code),
          rate: fx ? printRate(l.rate, cur).toFixed() : String(l.rate),
          disc: l.discount_pct == null ? '0' : String(l.discount_pct),
          net_rate: fx ? printRate(netRate, cur).toFixed() : netRate.toFixed(2),
          amount: fx ? lineParts[i]!.amount.toFixed(2) : String(l.amount ?? '0'),
          indent_refs: srcByLine.get(Number(l.line_no))?.join(', ') || null,
        };
      }),
      totals: {
        sr: null,
        qty: sum(lines, 'po_qty'),
        amount: fx ? subtotalFc.toFixed(2) : sumMoney(lines, 'amount'),
      },
      empty: 'This purchase order has no lines.',
    },
    summary: {
      fields: amountFields,
      grand: [fx ? `Grand Total (${cur.code})` : 'Grand Total (Rs.)', money(grand)],
      words: Number(grand) > 0 ? (fx ? currencyAmountInWords(grand, cur.code) : amountInWords(Number(grand))) : null,
    },
    sections: [
      ...(schedule.length ? [{ title: 'Delivery Schedule', fields: schedule }] : []),
      ...(terms.length || termsTable ? [{ title: 'Terms & Conditions', ...(terms.length ? { fields: terms } : {}), ...(termsTable ? { table: termsTable } : {}) }] : []),
      ...(s(h.remarks) ? [{ title: 'Remarks', text: String(h.remarks) }] : []),
    ],
    signatures: [
      { label: 'Prepared By', name: s(h.created_by_name), at: s(h.created_at) },
      { label: 'Authorised Signatory', name: s(h.issued_by_name), at: s(h.issued_at) },
      { label: 'Vendor Acceptance', name: null },
    ],
    print: await getPrintStatus(DOC_KINDS.po.code, id),
  };
}

/* ── Goods Receipt Note ───────────────────────────────────────────────────── */

async function grnModel(id: number): Promise<DocModel> {
  const h = await queryOne<R>(
    `SELECT g.*, gt.name AS grn_type_name,
            sp.supplier_name, sp.supplier_code, sp.address AS supplier_address, sp.city AS supplier_city,
            sp.state AS supplier_state, sp.gst_no AS supplier_gst, sp.mobile_no AS supplier_mobile,
            ru.employee_name AS received_by_name, pu.employee_name AS posted_by_name, cu.employee_name AS created_by_name,
            hp.po_no AS header_po_no, hp.financial_year AS header_po_fy
       FROM grn_headers g
       JOIN suppliers sp ON sp.id = g.supplier_id
       LEFT JOIN lookups gt ON gt.id = g.grn_type_id
       LEFT JOIN users ru ON ru.id = g.received_by_user_id
       LEFT JOIN users pu ON pu.id = g.posted_by
       LEFT JOIN users cu ON cu.id = g.created_by
       LEFT JOIN purchase_order_headers hp ON hp.id = g.po_id
      WHERE g.id = $1`,
    [id],
  );
  if (!h) throw NotFoundError('GRN');
  const lines = await query<R>(
    `SELECT gl.id, gl.line_no, gl.item_code, gl.item_description,
            COALESCE(NULLIF(gl.item_specification, ''), i.item_specification) AS item_specification,
            gl.grn_qty, gl.invoice_qty, gl.accepted_qty, gl.rejected_qty, gl.qc_required, gl.remarks,
            gl.batch_no, gl.receipt_location, u.code AS uom_code, i.hsn_code,
            poh.po_no, poh.financial_year AS po_fy,
            (SELECT string_agg(m.mln_no, ', ' ORDER BY m.sr_no, m.id) FROM grn_line_mlns m WHERE m.grn_line_id = gl.id) AS mln_nos,
            qc.status AS qc_status, qc.inspector_name, qc.inspection_date, qc.rejection_reason
       FROM grn_lines gl
       LEFT JOIN items i ON i.id = gl.item_id
       LEFT JOIN lookups u ON u.id = gl.uom_id
       LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
       LEFT JOIN LATERAL (
         SELECT q.status, q.inspector_name, q.inspection_date, q.rejection_reason
           FROM qc_inspections q WHERE q.grn_line_id = gl.id ORDER BY q.id DESC LIMIT 1
       ) qc ON TRUE
      WHERE gl.grn_id = $1 AND gl.voided_at IS NULL
      ORDER BY gl.line_no`,
    [id],
  );
  // A PO of another financial year than the GRN's carries its FY: Z/RM/00275 (FY 2025-26).
  const poRef = (no: unknown, fy: unknown): string | null => (s(no) ? refWithFy(String(no), fy, h.financial_year) : null);
  const poNos = [...new Set([poRef(h.header_po_no, h.header_po_fy), ...lines.map((l) => poRef(l.po_no, l.po_fy))]
    .filter((x): x is string => Boolean(x)))];
  const inspectors = [...new Set(lines.map((l) => s(l.inspector_name)).filter((x): x is string => Boolean(x)))];
  const lastInspection = lines.map((l) => s(l.inspection_date)).filter(Boolean).sort().pop() ?? null;
  const lineQc = (l: R): string => {
    if (s(l.qc_status)) return words(String(l.qc_status));
    if (l.qc_required === true) return 'PENDING QC';
    return String(h.qc_status ?? '') === 'PENDING_QC' ? 'PENDING QC' : 'NOT REQUIRED';
  };
  const lineQcPending = (l: R): boolean => /PENDING/.test(lineQc(l));
  const supplierAddress = [s(h.supplier_address), s(h.supplier_city), s(h.supplier_state)].filter(Boolean).join(', ');
  const invoice = s(h.invoice_no) ? `${String(h.invoice_no)}${s(h.invoice_date) ? ` dated ${fmtDate(h.invoice_date)}` : ''}` : null;
  const challan = s(h.challan_no) ? `${String(h.challan_no)}${s(h.challan_date) ? ` dated ${fmtDate(h.challan_date)}` : ''}` : null;
  const transport: Field[] = [
    ['Transporter', s(h.transporter_name)], ['Vehicle No.', s(h.vehicle_no)], ['Driver', s(h.driver_name)],
    ['LR No.', s(h.lr_no) ? `${String(h.lr_no)}${s(h.lr_date) ? ` dated ${fmtDate(h.lr_date)}` : ''}` : null],
  ];
  const rejections = lines.filter((l) => s(l.rejection_reason));
  const grnRows: Row[] = lines.map((l) => ({
    sr: Number(l.line_no),
    item_code: s(l.item_code),
    description: s(l.item_description),
    detail: [
      s(l.item_specification),
      s(l.hsn_code) ? `HSN/SAC ${String(l.hsn_code)}` : null,
      l.invoice_qty != null ? `Invoice qty ${fmtQty(l.invoice_qty)}` : null,
      s(l.batch_no) ? `Batch ${String(l.batch_no)}` : null,
      s(l.receipt_location) ? `Location ${String(l.receipt_location)}` : null,
    ].filter(Boolean).join(' · ') || null,
    uom: s(l.uom_code),
    po_no: poRef(l.po_no, l.po_fy),
    received: String(l.grn_qty),
    // As the stock posting counts it (usableQtyOf): a line outside QC is accepted in full
    // unless a split was recorded; a line still in QC has no accepted quantity yet.
    accepted: lineQcPending(l) && l.accepted_qty == null ? null : usableQtyOf({ grn_qty: String(l.grn_qty), accepted_qty: l.accepted_qty == null ? null : String(l.accepted_qty) }),
    rejected: l.rejected_qty != null ? String(l.rejected_qty) : lineQcPending(l) ? null : '0',
    mln: s(l.mln_nos),
    qc: lineQc(l),
    remarks: s(l.remarks),
  }));

  return {
    kind: 'grn',
    title: 'GOODS RECEIPT NOTE',
    docNo: String(h.grn_no),
    docDate: s(h.grn_date),
    status: [words(String(h.status ?? '')), s(h.qc_status) && String(h.qc_status) !== 'NOT_APPLICABLE' ? `QC ${words(String(h.qc_status))}` : null].filter(Boolean).join(' · '),
    company: await loadCompanySettings(),
    boxes: [
      {
        title: 'Vendor',
        fields: [
          ['Name', s(h.supplier_name)], ['Code', s(h.supplier_code)], ['Address', supplierAddress || null],
          ['GSTIN', s(h.supplier_gst)], ['Mobile', s(h.supplier_mobile)],
        ],
      },
      {
        title: 'Receipt',
        fields: [
          ['GRN Type', s(h.grn_type_name)],
          ['PO Reference', poNos.join(', ') || 'Direct GRN (no PO)'],
          ['Invoice', invoice],
          ['Challan', challan],
          ['Received By', s(h.received_by_name)],
        ],
      },
    ],
    lines: {
      columns: [
        { key: 'sr', header: 'Sr', align: 'c', width: '22px' },
        { key: 'item_code', header: 'Item Code', mono: true, width: '72px' },
        { key: 'description', header: 'Description', subKey: 'detail', subHeader: 'Details' },
        { key: 'uom', header: 'Unit', align: 'c', width: '30px' },
        { key: 'po_no', header: 'PO No.', width: '64px' },
        { key: 'received', header: 'Received', kind: 'qty', width: '50px' },
        { key: 'accepted', header: 'Accepted', kind: 'qty', width: '50px' },
        { key: 'rejected', header: 'Rejected', kind: 'qty', width: '50px' },
        { key: 'mln', header: 'MLN No.', width: '82px' },
        { key: 'qc', header: 'QC Status', width: '58px' },
        { key: 'remarks', header: 'Remarks', width: '80px' },
      ],
      rows: grnRows,
      totals: {
        sr: null,
        received: sum(grnRows, 'received'),
        // A total is printed only when every line has its figure (none still in QC).
        accepted: grnRows.every((r) => r.accepted != null) ? sum(grnRows, 'accepted') : null,
        rejected: grnRows.every((r) => r.rejected != null) ? sum(grnRows, 'rejected') : null,
      },
      empty: 'This GRN has no lines.',
    },
    summary: null,
    sections: [
      ...(transport.some(([, v]) => v) ? [{ title: 'Transport', fields: transport.filter(([, v]) => v) }] : []),
      ...(rejections.length
        ? [{
          title: 'QC Rejections',
          table: {
            columns: [
              { key: 'sr', header: 'Sr', align: 'c' as const, width: '22px' },
              { key: 'item_code', header: 'Item Code' },
              { key: 'rejected', header: 'Rejected', kind: 'qty' as const },
              { key: 'reason', header: 'Reason' },
            ],
            rows: rejections.map((l) => ({ sr: Number(l.line_no), item_code: s(l.item_code), rejected: l.rejected_qty == null ? null : String(l.rejected_qty), reason: s(l.rejection_reason) })),
          },
        }]
        : []),
      ...(s(h.remarks) ? [{ title: 'Remarks', text: String(h.remarks) }] : []),
      ...(String(h.status) === 'CANCELLED' ? [{ title: 'Cancelled', fields: [['Cancelled At', s(h.cancelled_at) ? fmtDateTime(h.cancelled_at) : null], ['Reason', s(h.cancel_reason)]] as Field[] }] : []),
    ],
    signatures: [
      { label: 'Store In-charge', name: s(h.received_by_name) ?? s(h.created_by_name), at: s(h.posted_at) },
      { label: 'QC Verification', name: inspectors.join(', ') || null, at: lastInspection },
      { label: 'Authorised Signatory', name: null },
    ],
    print: await getPrintStatus(DOC_KINDS.grn.code, id),
  };
}

/* ── Requisition Slip ─────────────────────────────────────────────────────── */

interface Allocation { mlnNo?: string; qty?: string | number }

function parseAllocations(v: unknown): Allocation[] {
  let a = v;
  if (typeof a === 'string') {
    try { a = JSON.parse(a); } catch { return []; }
  }
  return Array.isArray(a) ? (a as Allocation[]).filter((x) => x && typeof x.mlnNo === 'string') : [];
}

const mlnText = (allocs: Allocation[]): string => allocs.map((x) => `${x.mlnNo} (${fmtQty(x.qty)})`).join(', ');

async function requisitionModel(id: number): Promise<DocModel> {
  const h = await queryOne<R>(
    `SELECT h.*, cc.name AS cost_centre_name, m.name AS machine_name, hb.hod_status, hb.store_status,
            du.employee_name AS hod_decided_by_name, ru.employee_name AS requester_name
       FROM requisition_headers h
       JOIN v_requisition_header_balance hb ON hb.requisition_id = h.id
       LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
       LEFT JOIN lookups m ON m.id = h.machine_id
       LEFT JOIN users du ON du.id = h.hod_decided_by
       LEFT JOIN users ru ON ru.id = h.requester_user_id
      WHERE h.id = $1`,
    [id],
  );
  if (!h) throw NotFoundError('Requisition');
  const lines = await query<R>(
    `SELECT l.id, v.line_no, v.item_code, v.item_description, v.main_group_name, u.code AS uom_code,
            i.item_specification, v.requested_qty, v.approved_qty, v.issued_qty, v.pending_qty, l.remarks, l.approval_note
       FROM requisition_lines l
       JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
       LEFT JOIN items i ON i.id = l.item_id
       LEFT JOIN lookups u ON u.id = l.uom_id
      WHERE l.requisition_id = $1
      ORDER BY l.line_no`,
    [id],
  );
  const issues = await query<R>(
    `SELECT ri.id, ri.issue_slip_no, ri.issue_date, ri.status, ril.requisition_line_id, ril.issue_qty, ril.mln_allocations,
            su.employee_name AS store_user_name
       FROM requisition_issues ri
       JOIN requisition_issue_lines ril ON ril.requisition_issue_id = ri.id
       LEFT JOIN users su ON su.id = ri.store_user_id
      WHERE ri.requisition_id = $1
      ORDER BY ri.id, ril.id`,
    [id],
  );
  const posted = issues.filter((x) => String(x.status) === 'POSTED');
  const refsByLine = new Map<number, string[]>();
  for (const x of posted) {
    const k = Number(x.requisition_line_id);
    const allocs = parseAllocations(x.mln_allocations);
    (refsByLine.get(k) ?? refsByLine.set(k, []).get(k)!).push(`${String(x.issue_slip_no)}: ${allocs.length ? mlnText(allocs) : 'no MLN recorded'}`);
  }
  const slips = [...new Map(issues.map((x) => [String(x.id), x])).values()];
  const storeUsers = [...new Set(posted.map((x) => s(x.store_user_name)).filter((x): x is string => Boolean(x)))];
  const lastIssue = posted.map((x) => s(x.issue_date)).filter(Boolean).sort().pop() ?? null;
  const approved = String(h.hod_status ?? '') === 'APPROVED' || ['APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED'].includes(String(h.status));

  const specialInstruction = [
    s(h.remarks),
    s(h.machine_name) ? `Machine: ${s(h.machine_name)}` : null,
    s(h.hod_decision_reason) ? `HOD Note: ${s(h.hod_decision_reason)}` : null,
  ].filter(Boolean).join(' · ') || null;
  const preparedBy = s(h.employee_name) ?? s(h.requester_name);
  const approvedByHod = approved ? (s(h.hod_decided_by_name) ?? s(h.hod_name)) : null;
  const issuedBy = storeUsers.join(', ') || null;

  return {
    kind: 'requisition',
    title: 'Requisition Slip Report',
    docNo: String(h.requisition_no),
    docDate: s(h.requisition_date),
    status: [words(String(h.status ?? '')), s(h.hod_status) ? `HOD: ${titled(h.hod_status)}` : null, s(h.store_status) ? `Store: ${titled(h.store_status)}` : null].filter(Boolean).join(' · '),
    company: await loadCompanySettings(),
    reqMeta: {
      department: s(h.department_name),
      costCentre: s(h.cost_centre_name),
      machine: s(h.machine_name),
      specialInstruction,
      preparedBy,
      preparedAt: s(h.submitted_at),
      issuedBy,
      issuedAt: lastIssue,
      approvedByHod,
      approvedAt: approved ? s(h.hod_decided_at) : null,
      hodStatus: s(h.hod_status) ? words(String(h.hod_status)) : null,
      storeStatus: s(h.store_status) ? words(String(h.store_status)) : null,
    },
    boxes: [
      {
        title: 'Requested By',
        fields: [
          ['Employee', person(h.employee_name, h.employee_code) ?? s(h.requester_name)],
          ['Department', s(h.department_name)],
          ['Cost Centre', s(h.cost_centre_name)],
          ['Machine', s(h.machine_name)],
        ],
      },
      {
        title: 'Approval & Issue',
        fields: [
          ['HOD', s(h.hod_name)],
          ['HOD Status', s(h.hod_status) ? words(String(h.hod_status)) : null],
          ['HOD Decision', s(h.hod_decided_at) ? `${s(h.hod_decided_by_name) ?? ''}${s(h.hod_decided_by_name) ? ', ' : ''}${fmtDateTime(h.hod_decided_at)}` : null],
          ['Store Status', s(h.store_status) ? words(String(h.store_status)) : null],
        ],
      },
    ],
    lines: {
      columns: [
        { key: 'sr', header: 'Sr. No', align: 'c', width: '44px' },
        { key: 'item_code', header: 'Item Code', mono: true, align: 'c', width: '92px' },
        { key: 'description', header: 'Item', subKey: 'spec', subHeader: 'Specification' },
        { key: 'requested', header: 'Quantity', kind: 'qty', subKey: 'qty_detail', subHeader: 'Approved / Issued / Balance', width: '92px' },
        { key: 'uom', header: 'Unit', align: 'c', width: '54px' },
        { key: 'remarks', header: 'Remarks', subKey: 'mln', subHeader: 'Issue Slip / MLN', width: '150px' },
      ],
      rows: lines.map((l) => {
        const qtyParts: string[] = [];
        if (l.approved_qty != null) qtyParts.push(`Appr: ${fmtQty(l.approved_qty)}`);
        if (Number(l.issued_qty) > 0 || slips.length > 0) qtyParts.push(`Iss: ${fmtQty(l.issued_qty)}`);
        if (l.pending_qty != null && (Number(l.issued_qty) > 0 || l.approved_qty != null)) qtyParts.push(`Bal: ${fmtQty(l.pending_qty)}`);
        return {
          sr: Number(l.line_no),
          item_code: s(l.item_code),
          description: s(l.item_description),
          spec: [s(l.item_specification), s(l.main_group_name) ? `Group: ${String(l.main_group_name)}` : null].filter(Boolean).join(' · ') || null,
          requested: String(l.requested_qty),
          qty_detail: qtyParts.join(' · ') || null,
          uom: s(l.uom_code),
          remarks: [s(l.remarks), s(l.approval_note) ? `HOD: ${String(l.approval_note)}` : null].filter(Boolean).join(' · ') || null,
          mln: refsByLine.get(Number(l.id))?.join('; ') ?? null,
        };
      }),
      totals: {
        sr: null,
        requested: sum(lines, 'requested_qty'),
        qty_detail: [
          lines.some((l) => l.approved_qty != null) ? `Appr: ${fmtQty(sum(lines, 'approved_qty'))}` : null,
          Number(sum(lines, 'issued_qty')) > 0 || slips.length > 0 ? `Iss: ${fmtQty(sum(lines, 'issued_qty'))}` : null,
          Number(sum(lines, 'issued_qty')) > 0 || lines.some((l) => l.approved_qty != null) ? `Bal: ${fmtQty(sum(lines, 'pending_qty'))}` : null,
        ].filter(Boolean).join(' · ') || null,
      },
      empty: 'This requisition has no lines.',
    },
    summary: null,
    sections: [
      ...(s(h.remarks) ? [{ title: 'Purpose / Remarks', text: String(h.remarks) }] : []),
      ...(s(h.hod_decision_reason) ? [{ title: 'HOD Note', text: String(h.hod_decision_reason) }] : []),
      {
        title: 'Issue Slips',
        table: {
          columns: [
            { key: 'slip', header: 'Issue Slip No.' },
            { key: 'date', header: 'Date', kind: 'date' as const },
            { key: 'status', header: 'Status' },
            { key: 'by', header: 'Issued By' },
          ],
          rows: slips.map((x) => ({ slip: s(x.issue_slip_no), date: s(x.issue_date), status: words(String(x.status ?? '')), by: s(x.store_user_name) })),
          empty: 'No material has been issued against this requisition yet.',
        },
      },
    ],
    signatures: [
      { label: 'Requested By', name: s(h.employee_name) ?? s(h.requester_name), at: s(h.submitted_at) },
      { label: 'Approved By (HOD)', name: approved ? (s(h.hod_decided_by_name) ?? s(h.hod_name)) : null, at: approved ? s(h.hod_decided_at) : null },
      { label: 'Store Issued By', name: storeUsers.join(', ') || null, at: lastIssue },
      { label: 'Received By', name: null },
    ],
    print: await getPrintStatus(DOC_KINDS.requisition.code, id),
  };
}

/* ── Material Issue Slip ──────────────────────────────────────────────────── */

async function issueSlipModel(issueId: number): Promise<DocModel> {
  const h = await queryOne<R>(
    `SELECT i.*, h.requisition_no, h.requisition_date, h.employee_name, h.employee_code, h.department_name, h.hod_name,
            h.hod_decided_at, h.remarks AS requisition_remarks,
            du.employee_name AS hod_decided_by_name,
            m.name AS machine_name, cc.name AS cost_centre_name,
            su.employee_name AS store_user_name, xu.employee_name AS reversed_by_name
       FROM requisition_issues i
       JOIN requisition_headers h ON h.id = i.requisition_id
       LEFT JOIN lookups m ON m.id = h.machine_id
       LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
       LEFT JOIN users du ON du.id = h.hod_decided_by
       LEFT JOIN users su ON su.id = i.store_user_id
       LEFT JOIN users xu ON xu.id = i.reversed_by
      WHERE i.id = $1`,
    [issueId],
  );
  if (!h) throw NotFoundError('Issue slip');
  const lines = await query<R>(
    `SELECT ril.*, rl.line_no, rl.item_code, rl.item_description, it.item_specification, u.code AS uom_code
       FROM requisition_issue_lines ril
       JOIN requisition_lines rl ON rl.id = ril.requisition_line_id
       LEFT JOIN lookups u ON u.id = ril.uom_id
       LEFT JOIN items it ON it.id = ril.item_id
      WHERE ril.requisition_issue_id = $1
      ORDER BY rl.line_no, ril.id`,
    [issueId],
  );
  const rows: Row[] = lines.map((l, i) => {
    const approvedQty = dec(String(l.approved_qty_snapshot ?? l.requested_qty_snapshot ?? '0'));
    const total = dec(String(l.previously_issued_qty ?? '0')).plus(dec(String(l.issue_qty ?? '0')));
    const balance = approvedQty.minus(total);
    return {
      sr: i + 1,
      item_code: s(l.item_code),
      description: s(l.item_description),
      specification: s(l.item_specification),
      uom: s(l.uom_code),
      requested: String(l.requested_qty_snapshot),
      approved: l.approved_qty_snapshot == null ? null : String(l.approved_qty_snapshot),
      previous: String(l.previously_issued_qty),
      issued: String(l.issue_qty),
      balance: toQty(balance.isNegative() ? dec(0) : balance),
      mln: parseAllocations(l.mln_allocations).length ? mlnText(parseAllocations(l.mln_allocations)) : null,
      remarks: s(l.remarks),
    };
  });
  const reversed = String(h.status) === 'REVERSED';

  return {
    kind: 'issue-slip',
    title: 'MATERIAL ISSUE SLIP',
    docNo: String(h.issue_slip_no),
    docDate: s(h.issue_date),
    status: words(String(h.status ?? '')),
    company: await loadCompanySettings(),
    boxes: [
      {
        title: 'Requisition',
        fields: [
          ['Requisition No.', s(h.requisition_no)],
          ['Requisition Date', s(h.requisition_date) ? fmtDate(h.requisition_date) : null],
          ['Requested By', person(h.employee_name, h.employee_code)],
          ['Department', s(h.department_name)],
        ],
      },
      {
        title: 'Issue',
        fields: [
          ['Cost Centre', s(h.cost_centre_name)],
          ['Machine', s(h.machine_name)],
          ['HOD', s(h.hod_name)],
          ['Issued By', s(h.store_user_name)],
        ],
      },
    ],
    lines: {
      columns: [
        { key: 'sr', header: 'Sr', align: 'c', width: '22px' },
        { key: 'item_code', header: 'Item Code', mono: true, width: '72px' },
        { key: 'description', header: 'Description', subKey: 'specification', subHeader: 'Spec' },
        { key: 'uom', header: 'Unit', align: 'c', width: '30px' },
        { key: 'requested', header: 'Requested', kind: 'qty', width: '50px' },
        { key: 'approved', header: 'Approved', kind: 'qty', width: '50px' },
        { key: 'previous', header: 'Issued Before', kind: 'qty', width: '50px' },
        { key: 'issued', header: 'Issued Now', kind: 'qty', width: '50px' },
        { key: 'balance', header: 'Balance', kind: 'qty', width: '46px' },
        { key: 'mln', header: 'MLN (qty)', width: '100px' },
        { key: 'remarks', header: 'Remarks', width: '64px' },
      ],
      rows,
      totals: { sr: null, issued: sum(lines, 'issue_qty') },
      empty: 'This issue slip has no lines.',
    },
    summary: null,
    sections: [
      ...(s(h.requisition_remarks) ? [{ title: 'Purpose / Remarks (requisition)', text: String(h.requisition_remarks) }] : []),
      ...(s(h.remarks) ? [{ title: 'Issue Remarks', text: String(h.remarks) }] : []),
      ...(reversed
        ? [{ title: 'Reversed', fields: [['Reversed At', s(h.reversed_at) ? fmtDateTime(h.reversed_at) : null], ['Reversed By', s(h.reversed_by_name)], ['Reason', s(h.reversal_reason)]] as Field[] }]
        : []),
    ],
    signatures: [
      { label: 'Requested By', name: s(h.employee_name) },
      { label: 'Approved By (HOD)', name: s(h.hod_decided_by_name) ?? s(h.hod_name), at: s(h.hod_decided_at) },
      { label: 'Store Issued By', name: s(h.store_user_name), at: s(h.created_at) },
      { label: 'Received By', name: null },
    ] satisfies DocSignature[],
    print: await getPrintStatus(DOC_KINDS['issue-slip'].code, issueId),
  };
}

/* ── URS (User Requirement Specification, migration 148) ─────────────────── */

/** The purpose ticks of a URS, in the order of the paper form. */
const URS_PRIORITIES: readonly (readonly [column: string, label: string])[] = [
  ['priority_breakdown', 'Breakdown'],
  ['priority_pm', 'Preventive Maintenance (PM)'],
  ['priority_stock', 'Stock'],
  ['priority_improvement', 'Improvement'],
  ['priority_red_tag', 'Red Tag'],
  ['priority_project', 'Project'],
];

const URS_PURCHASE_TYPES: readonly (readonly [code: string, label: string])[] = [
  ['NEW_PURCHASE', 'New Purchase'],
  ['JOB_WORK', 'Job Work'],
];

/** A long text as typed, without the blank lines around it; nothing stored (or a placeholder) is null. */
const longText = (v: unknown): string | null => s(v)?.trim() || null;

/** The four technical texts of a URS, each printed in full. */
const ursSpecParagraphs = (u: R): Field[] => [
  ['Technical specification / description', longText(u.technical_specification)],
  ['Required specifications', longText(u.required_specification)],
  ['Technical remarks', longText(u.technical_remarks)],
  ['Additional details', longText(u.additional_details)],
];

const ursPurchaseType = (u: R): string | null =>
  URS_PURCHASE_TYPES.find(([code]) => code === String(u.purchase_type))?.[1] ?? s(u.purchase_type);

/**
 * URS rows with everything their prints show: the suppliers' names, the quoted units, the preparer,
 * and the indent line or Direct-PO line each belongs to. The URS itself and the indent that carries
 * URS lines read them through this one query, so both print the same values.
 *
 * Machine: the URS's own snapshot (taken when it was saved); a URS saved without one shows its line's
 * machine (spec: "if machineId is absent the URS takes the line's machine"). The department of that
 * machine is what a Direct-PO URS prints as its Department (a PO has no department of its own).
 */
async function ursRows(where: 'u.id = $1' | 'u.indent_id = $1', id: number): Promise<R[]> {
  return query<R>(
    `SELECT u.*,
            s1.supplier_name AS supplier1_name, s1.supplier_code AS supplier1_code, q1.code AS supplier1_uom_code,
            s2.supplier_name AS supplier2_name, s2.supplier_code AS supplier2_code, q2.code AS supplier2_uom_code,
            sf.supplier_name AS final_supplier_name, sf.supplier_code AS final_supplier_code,
            cu.employee_name AS created_by_name,
            CASE WHEN u.machine_id IS NULL AND u.machine_no IS NULL THEN COALESCE(l.machine_no, pl.machine_no) ELSE u.machine_no END
              AS print_machine_no,
            md.name AS machine_department_name,
            -- the indent line
            h.indent_no, h.indent_date, h.status AS indent_status, hd.name AS indent_department_name,
            h.approved_at AS indent_approved_at, hau.employee_name AS indent_approved_by_name,
            h.requester_name AS indent_requester_text,
            hrq.employee_name AS indent_requester_name, hrq.employee_id AS indent_requester_code,
            hrb.employee_name AS indent_raised_by_name, hrb.employee_id AS indent_raised_by_code,
            l.line_no AS indent_line_no, l.indent_qty, lu.code AS indent_uom_code,
            l.approval_status AS line_approval_status, l.approval_decided_at AS line_decided_at,
            l.approval_source AS line_approval_source,
            -- who decided the line: the user, else the actor its decision history names (the system
            -- approval of a line closed in Purchase FMS has no user, only "System (Purchase FMS CLOSE)")
            COALESCE(ldu.employee_name,
                     (SELECT NULLIF(btrim(la.actor_name), '') FROM indent_line_approvals la
                       WHERE la.indent_line_id = l.id AND la.action = 'APPROVE'
                       ORDER BY la.created_at DESC, la.id DESC LIMIT 1)) AS line_decided_by_name,
            -- or the Direct-PO line
            ph.po_no, ph.po_date, ph.status AS po_status,
            ph.requester_name AS po_requester_text, prq.employee_name AS po_requester_name, prq.employee_id AS po_requester_code,
            pl.line_no AS po_line_no, pl.po_qty, plu.code AS po_uom_code
       FROM urs_forms u
       LEFT JOIN suppliers s1 ON s1.id = u.supplier1_id
       LEFT JOIN suppliers s2 ON s2.id = u.supplier2_id
       LEFT JOIN suppliers sf ON sf.id = u.final_supplier_id
       LEFT JOIN lookups q1 ON q1.id = u.supplier1_uom_id
       LEFT JOIN lookups q2 ON q2.id = u.supplier2_uom_id
       LEFT JOIN users cu ON cu.id = u.created_by
       LEFT JOIN purchase_indent_headers h ON h.id = u.indent_id
       LEFT JOIN purchase_indent_lines l ON l.id = u.indent_line_id
       LEFT JOIN lookups hd ON hd.id = h.department_id
       LEFT JOIN lookups lu ON lu.id = l.uom_id
       LEFT JOIN users hau ON hau.id = h.approved_by
       LEFT JOIN users hrq ON hrq.id = h.requester_user_id
       LEFT JOIN users hrb ON hrb.id = h.requested_by_user_id
       LEFT JOIN users ldu ON ldu.id = l.approval_decided_by
       LEFT JOIN purchase_order_headers ph ON ph.id = u.po_id
       LEFT JOIN purchase_order_lines pl ON pl.id = u.po_line_id
       LEFT JOIN lookups plu ON plu.id = pl.uom_id
       LEFT JOIN users prq ON prq.id = ph.requester_user_id
       LEFT JOIN lookups md ON md.id = CASE WHEN u.machine_id IS NULL AND u.machine_no IS NULL
                                            THEN COALESCE(l.machine_department_id, pl.machine_department_id)
                                            ELSE u.machine_department_id END
      WHERE ${where}
      ORDER BY COALESCE(l.line_no, pl.line_no), u.id`,
    [id],
  );
}

/** One quotation in a line of text (the indent's compact URS section): supplier · rate / unit · details. */
function quotationText(name: unknown, code: unknown, rate: unknown, uom: unknown, details: unknown): string | null {
  return [
    person(name, code),
    rate == null ? null : `Rate ${fmtRate(rate)}${s(uom) ? ` / ${String(uom)}` : ''}`,
    longText(details),
  ].filter(Boolean).join(' · ') || null;
}

/**
 * The URS of one indent line, in the indent's own print: every URS field in compact form (a list of
 * fields and the technical texts). The full form, with its signature boxes, is the URS's own print.
 */
function ursIndentSection(u: R): DocSection {
  const ticked = URS_PRIORITIES.filter(([column]) => u[column] === true).map(([, label]) => label);
  return {
    title: `URS ${String(u.urs_no)} — Line ${String(u.indent_line_no ?? '—')}: ${String(u.item_code)}`,
    fields: [
      ['Machine No', s(u.print_machine_no)],
      ['Purchase Type', ursPurchaseType(u)],
      ['Supplier 1', quotationText(u.supplier1_name, u.supplier1_code, u.supplier1_rate, u.supplier1_uom_code, u.supplier1_quotation)],
      ['Supplier 2', quotationText(u.supplier2_name, u.supplier2_code, u.supplier2_rate, u.supplier2_uom_code, u.supplier2_quotation)],
      ['Final / Negotiated', quotationText(u.final_supplier_name, u.final_supplier_code, u.final_rate, null, null)],
      ['Purpose / Priority', ticked.join(', ') || null],
      ['Remarks', longText(u.remarks)],
      ['Prepared By', s(u.created_by_name) ? `${String(u.created_by_name)}, ${fmtDate(u.created_at)}` : null],
    ],
    paragraphs: ursSpecParagraphs(u),
  };
}

/**
 * The HOD approval the ERP holds for the line of an indent URS, printed under the HOD box as
 * information only: the HOD still signs the paper. The line's own decision counts first (an
 * approved line names its decider); a line without one follows its indent, whose latest APPROVE
 * step names the approver. A rejected line, or one still waiting for its HOD, has no approval to
 * show even when the indent itself is approved.
 */
async function ursHodNote(u: R): Promise<string | null> {
  if (u.indent_id == null) return null; // a Direct-PO URS has no HOD approval in the ERP
  const approved = (who: string | null, when: unknown): string =>
    `Approved in ERP: ${who ?? 'approver not recorded'}${s(when) ? `, ${fmtDateTime(when)}` : ''}`;
  const lineStatus = s(u.line_approval_status);
  if (lineStatus === 'APPROVED') {
    // Approved from the Purchase FMS sheet by the sync: not an ERP decision, and the stored time is the import's.
    if (String(u.line_approval_source ?? '').startsWith('SHEET')) return 'Approved in Purchase FMS (sheet)';
    return approved(s(u.line_decided_by_name), u.line_decided_at);
  }
  if (lineStatus || !['APPROVED', 'CLOSED'].includes(String(u.indent_status))) return null;
  const step = await queryOne<R>(
    `SELECT COALESCE(NULLIF(btrim(a.actor_name), ''), au.employee_name) AS actor_name, a.created_at
       FROM indent_approvals a
       LEFT JOIN users au ON au.id = a.actor_user_id
      WHERE a.indent_id = $1 AND a.action = 'APPROVE'
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 1`,
    [u.indent_id],
  );
  if (step) return approved(s(step.actor_name), step.created_at);
  return s(u.indent_approved_by_name) ? approved(s(u.indent_approved_by_name), u.indent_approved_at) : null;
}

async function ursModel(id: number): Promise<DocModel> {
  const [u] = await ursRows('u.id = $1', id);
  if (!u) throw NotFoundError('URS');
  const isPo = u.po_id != null;
  const lineNo = isPo ? u.po_line_no : u.indent_line_no;
  const qty = isPo ? u.po_qty : u.indent_qty;
  const uom = s(isPo ? u.po_uom_code : u.indent_uom_code);
  const docStatus = words(String((isPo ? u.po_status : u.indent_status) ?? ''));
  // A line decided apart from its approved indent says so: "Indent APPROVED · line rejected".
  const lineStatus = isPo ? null : s(u.line_approval_status);
  const lineNote = lineStatus === 'REJECTED' ? 'line rejected'
    : lineStatus === 'PENDING_HOD' && ['APPROVED', 'CLOSED'].includes(String(u.indent_status)) ? 'line awaiting its HOD' : null;
  // Requested By: the employee picked (with their code), else the name as recorded (a sheet's text that
  // matches no user), else, for an indent, whoever raised it.
  const requestedBy = isPo
    ? person(u.po_requester_name, u.po_requester_code) ?? s(u.po_requester_text)
    : person(u.indent_requester_name, u.indent_requester_code) ?? s(u.indent_requester_text)
      ?? person(u.indent_raised_by_name, u.indent_raised_by_code);
  const rate = (v: unknown): string | null => (v == null ? null : String(v));

  return {
    kind: 'urs',
    title: 'User Requirement Specification (URS)',
    docNo: String(u.urs_no),
    docDate: s(u.created_at),
    status: [`${isPo ? 'PO' : 'Indent'} ${docStatus}`, lineNote].filter(Boolean).join(' · '),
    company: await loadCompanySettings(),
    boxes: [
      {
        title: 'Reference',
        fields: isPo
          ? [
              ['Purchase Order', s(u.po_no) ? `Direct PO ${String(u.po_no)} (Line ${String(lineNo)})` : null],
              ['PO Date', s(u.po_date) ? fmtDate(u.po_date) : null],
              ['Department', s(u.machine_department_name)],
              ['Machine No', s(u.print_machine_no)],
              ['Requested By', requestedBy],
            ]
          : [
              ['Indent No', s(u.indent_no) ? `${String(u.indent_no)} (Line ${String(lineNo)})` : null],
              ['Indent Date', s(u.indent_date) ? fmtDate(u.indent_date) : null],
              ['Department', s(u.indent_department_name)],
              ['Machine No', s(u.print_machine_no)],
              ['Requested By', requestedBy],
            ],
      },
      {
        title: 'Item',
        fields: [
          ['Item Code', s(u.item_code)],
          ['Description', s(u.item_description)],
          ['Required Qty', qty == null ? null : `${fmtQty(qty)}${uom ? ` ${uom}` : ''}`],
          ['Purchase Type', ursPurchaseType(u)],
        ],
      },
    ],
    // One item, printed in its Item box: no lines table.
    lines: { columns: [], rows: [] },
    summary: null,
    sections: [
      {
        title: 'Supplier Quotations',
        table: {
          columns: [
            { key: 'quote', header: 'Quotation', width: '92px' },
            { key: 'supplier', header: 'Supplier' },
            { key: 'rate', header: 'Rate', kind: 'rate', width: '76px' },
            { key: 'uom', header: 'UOM', align: 'c', width: '44px' },
            { key: 'details', header: 'Quotation Details', width: '200px' },
          ],
          rows: [
            {
              quote: 'Supplier 1', supplier: person(u.supplier1_name, u.supplier1_code), rate: rate(u.supplier1_rate),
              uom: s(u.supplier1_uom_code), details: longText(u.supplier1_quotation),
            },
            {
              quote: 'Supplier 2', supplier: person(u.supplier2_name, u.supplier2_code), rate: rate(u.supplier2_rate),
              uom: s(u.supplier2_uom_code), details: longText(u.supplier2_quotation),
            },
            // The final choice records a supplier and a rate only (no unit or quotation of its own).
            { quote: 'Final / Negotiated', supplier: person(u.final_supplier_name, u.final_supplier_code), rate: rate(u.final_rate), uom: null, details: null },
          ],
        },
      },
      { title: 'Technical Specifications', paragraphs: ursSpecParagraphs(u) },
      { title: 'Purpose / Priority', checks: URS_PRIORITIES.map(([column, label]) => ({ label, checked: u[column] === true })) },
      // Beside the purpose ticks: two short rows of ticks share one line, so a usual URS fits one A4 page.
      {
        title: 'Purchase Type', beside: true,
        checks: URS_PURCHASE_TYPES.map(([code, label]) => ({ label, checked: String(u.purchase_type) === code })),
      },
      { title: 'Remarks', text: longText(u.remarks) ?? '—' },
    ],
    // Signed by hand on the printed copy: there is no electronic G.M / M.D approval anywhere.
    signatures: [
      { label: 'Prepared By', name: s(u.created_by_name), at: s(u.created_at) },
      { label: 'HOD Approval', name: null, note: await ursHodNote(u) },
      { label: 'G.M Approval', name: null },
      { label: 'M.D Approval', name: null },
    ],
    print: await getPrintStatus(DOC_KINDS.urs.code, id),
  };
}

const LOADERS: Record<DocKind, (id: number) => Promise<DocModel>> = {
  indent: indentModel,
  po: poModel,
  grn: grnModel,
  requisition: requisitionModel,
  'issue-slip': issueSlipModel,
  urs: ursModel,
};

export function loadDocumentModel(kind: DocKind, id: number): Promise<DocModel> {
  return LOADERS[kind](id);
}
