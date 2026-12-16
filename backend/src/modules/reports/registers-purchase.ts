/**
 * Purchase & Procurement registers (9): indents, purchase orders, receipts.
 */
import { INDENT_STATUSES, PO_STATUSES, GRN_STATUSES, statusLabel } from '../../domain/status.js';
import { blank, IST_TODAY, OPEN_QC_LIST } from './sql.js';
import type { ReportDef } from './types.js';
import { grnLineIndentSourcesSql } from '../../domain/grn-indent-sources.js';
import { grnEffectiveRateSql, grnLineGstAmountSql, grnLineTotalSql } from '../../domain/grn-value.js';
import { openPendingGstSql, openPendingTotalSql } from '../../domain/pending.js';

const INDENT = { view: ['indent.view'], exportRights: ['indent.export'] };
const PO = { view: ['po.view'], exportRights: ['po.export'] };
const GRN = { view: ['grn.view'], exportRights: ['grn.export'] };

const statusFilter = (column: string, values: readonly string[], label = 'Status') => ({
  param: 'status' as const,
  label,
  options: values.map((v) => ({ value: v, label: statusLabel(v), where: `r.${column} = '${v}'` })),
});

/** A GRN's qc_status (domain/qc.ts grnQcStatus) in words. */
const QC_LABELS: Record<string, string> = {
  NOT_APPLICABLE: 'No QC needed',
  PENDING_QC: 'Awaiting inspection',
  QC_IN_PROGRESS: 'Under testing',
  ON_HOLD: 'On hold',
  QC_PASSED: 'Passed',
  ACCEPTED_WITH_DEVIATION: 'Accepted with deviation',
  QC_FAILED: 'Failed',
  CANCELLED: 'Closed (GRN cancelled)',
};

const notRecorded = (n: number | null, total: number, what: string, why: string): string[] =>
  n && n > 0 ? [`${what} is not recorded on ${n.toLocaleString('en-IN')} of these ${total.toLocaleString('en-IN')} rows (${why}); it shows as —.`] : [];

const INDENT_LINES = `
  SELECT v.indent_line_id AS id, v.indent_no, h.financial_year, v.indent_date, it.name AS indent_type,
         d.name AS department, cc.name AS cost_centre, ru.employee_name AS requested_by,
         v.line_no, v.item_code, COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
         v.item_description, v.indent_qty, v.approved_qty, u.code AS uom,
         v.ordered_qty, v.pending_qty, v.open_pending_qty, v.estimated_rate,
         round(v.indent_qty * v.estimated_rate, 2) AS estimated_value,
         round(v.open_pending_qty * v.estimated_rate, 2) AS pending_value,
         COALESCE(v.required_by_date, h.required_by_date) AS required_by,
         (${IST_TODAY} - v.indent_date) AS age_days,
         v.indent_status, v.line_status, v.is_eligible_for_po
    FROM v_indent_line_balance v
    JOIN purchase_indent_headers h ON h.id = v.indent_id
    LEFT JOIN items itm ON itm.id = v.item_id
    LEFT JOIN lookups it ON it.id = v.indent_type_id
    LEFT JOIN lookups d ON d.id = v.department_id
    LEFT JOIN lookups cc ON cc.id = v.cost_centre_id
    LEFT JOIN lookups u ON u.id = v.uom_id
    LEFT JOIN users ru ON ru.id = v.requested_by_user_id`;

const INDENT_FACTS = {
  no_rate: 'count(*) FILTER (WHERE r.estimated_rate IS NULL)',
  no_department: 'count(*) FILTER (WHERE r.department IS NULL)',
};

export const PURCHASE_REGISTERS: ReportDef[] = [
  {
    key: 'indent-register',
    group: 'purchase',
    title: 'Indent Register',
    description: 'Every purchase indent line: item, quantity, how much is ordered, and status.',
    source: 'Purchase indents (purchase_indent_headers, purchase_indent_lines) with ordered quantities from purchase orders (v_indent_line_balance).',
    ...INDENT,
    date: { label: 'Indent date', column: 'indent_date' },
    search: ['indent_no', 'item_code', 'item_description', 'department', 'cost_centre', 'requested_by', 'indent_type'],
    searchHint: 'Indent no, item code or description, department, cost centre, requester',
    filters: [statusFilter('indent_status', INDENT_STATUSES, 'Indent status')],
    columns: [
      { key: 'indent_no', label: 'Indent No', type: 'code' },
      { key: 'financial_year', label: 'FY', type: 'code' },
      { key: 'indent_date', label: 'Indent Date', type: 'date' },
      { key: 'indent_type', label: 'Indent Type', type: 'text' },
      { key: 'department', label: 'Department', type: 'text' },
      { key: 'cost_centre', label: 'Cost Centre', type: 'text' },
      { key: 'requested_by', label: 'Requested By', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'indent_qty', label: 'Indent Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'ordered_qty', label: 'Ordered Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'pending_qty', label: 'Pending Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'estimated_rate', label: 'Est. Rate', type: 'rate' },
      { key: 'estimated_value', label: 'Est. Value', type: 'money', total: true },
      { key: 'required_by', label: 'Required By', type: 'date' },
      { key: 'indent_status', label: 'Indent Status', type: 'status' },
      { key: 'line_status', label: 'Line Status', type: 'status' },
    ],
    orderBy: 'r.indent_date DESC, r.indent_no DESC, r.line_no ASC, r.id DESC',
    facts: INDENT_FACTS,
    factNotes: (f, total) => [
      ...notRecorded(f.no_rate, total, 'An estimated rate', 'indents imported from the business sheet carry none'),
      ...notRecorded(f.no_department, total, 'A department', 'not entered on the indent'),
    ],
    base: () => INDENT_LINES,
  },
  {
    key: 'indent-pending',
    group: 'purchase',
    title: 'Indent Pending Report',
    description: 'Approved indent lines still to be ordered: not closed, with quantity left to put on a purchase order.',
    source: 'v_indent_line_balance (approved indent, open line, indent qty above the qty already on purchase orders).',
    ...INDENT,
    date: { label: 'Indent date', column: 'indent_date' },
    search: ['indent_no', 'item_code', 'item_description', 'department', 'indent_type'],
    searchHint: 'Indent no, item code or description, department',
    filters: [{
      param: 'status',
      label: 'Ordering',
      options: [
        { value: 'OPEN', label: 'Not yet ordered', where: "r.line_status = 'OPEN'" },
        { value: 'PARTIALLY_ORDERED', label: 'Partially ordered', where: "r.line_status = 'PARTIALLY_ORDERED'" },
      ],
    }],
    columns: [
      { key: 'indent_no', label: 'Indent No', type: 'code' },
      { key: 'financial_year', label: 'FY', type: 'code' },
      { key: 'indent_date', label: 'Indent Date', type: 'date' },
      { key: 'age_days', label: 'Age (days)', type: 'days' },
      { key: 'indent_type', label: 'Indent Type', type: 'text' },
      { key: 'department', label: 'Department', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item Name', type: 'text' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'indent_qty', label: 'Indent Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'approved_qty', label: 'Approved Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'ordered_qty', label: 'Ordered Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'open_pending_qty', label: 'Pending Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'estimated_rate', label: 'Est. Rate', type: 'rate' },
      { key: 'pending_value', label: 'Pending Value', type: 'money', total: true },
      { key: 'required_by', label: 'Required By', type: 'date' },
      { key: 'line_status', label: 'Ordering', type: 'status' },
    ],
    orderBy: 'r.indent_date ASC, r.indent_no ASC, r.line_no ASC, r.id ASC',
    facts: { no_rate: INDENT_FACTS.no_rate },
    factNotes: (f, total) => notRecorded(f.no_rate, total, 'An estimated rate', 'indents imported from the business sheet carry none; their pending value is —'),
    emptyNote: 'Every approved indent line is fully on purchase orders or closed.',
    base: () => `SELECT * FROM (${INDENT_LINES}) v0 WHERE v0.is_eligible_for_po AND v0.open_pending_qty > 0`,
  },
  {
    key: 'po-register',
    group: 'purchase',
    title: 'Purchase Order Register',
    description: 'Every purchase order item line (draft, open, received, closed or cancelled): supplier, item code, item name, PO qty, item rate, value and receipt progress.',
    source: 'purchase_order_headers, purchase_order_lines (v_po_line_balance), Item Master, and Supplier Master.',
    ...PO,
    date: { label: 'PO date', column: 'po_date' },
    search: ['po_no', 'supplier_name', 'supplier_code', 'supplier_gstin', 'po_type', 'item_code', 'item_name', 'item_description'],
    searchHint: 'PO no, supplier name, code or GSTIN, item code, item name or description',
    filters: [statusFilter('status', PO_STATUSES, 'PO status')],
    columns: [
      { key: 'po_no', label: 'PO No', type: 'code' },
      { key: 'financial_year', label: 'FY', type: 'code' },
      { key: 'po_date', label: 'PO Date', type: 'date' },
      { key: 'po_type', label: 'Indent Type', type: 'text' },
      { key: 'supplier_code', label: 'Supplier Code', type: 'code' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'supplier_gstin', label: 'Supplier GSTIN', type: 'code' },
      { key: 'line_no', label: 'Line', type: 'int' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item Name', type: 'text' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'po_qty', label: 'PO Qty', type: 'qty', unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'item_rate', label: 'Item Rate', type: 'rate' },
      { key: 'discount_pct', label: 'Disc %', type: 'rate' },
      { key: 'basic_value', label: 'Basic Value', type: 'money', total: true },
      { key: 'gst_amount', label: 'GST', type: 'money', total: true },
      { key: 'order_value', label: 'Order Value', type: 'money', total: true },
      { key: 'received_qty', label: 'Received Qty', type: 'qty', unitKey: 'uom' },
      { key: 'pending_qty', label: 'Pending GRN Qty', type: 'qty', unitKey: 'uom' },
      { key: 'received_value', label: 'Received Value', type: 'money', total: true },
      { key: 'pending_value', label: 'Pending Value', type: 'money', total: true },
      { key: 'delivery_date', label: 'Delivery Date', type: 'date' },
      { key: 'line_status', label: 'Line Status', type: 'status' },
      { key: 'status', label: 'PO Status', type: 'status' },
    ],
    orderBy: 'r.po_date DESC, r.po_no DESC, r.line_no ASC, r.id DESC',
    facts: {
      gst_missing: 'count(*) FILTER (WHERE r.gst_amount IS NULL)',
      no_gstin: 'count(*) FILTER (WHERE r.supplier_gstin IS NULL)',
    },
    factNotes: (f, total) => [
      ...(f.gst_missing ? [`GST is not recorded on ${f.gst_missing.toLocaleString('en-IN')} of these ${total.toLocaleString('en-IN')} purchase order lines (orders imported from the business sheet carry no GST rate): their GST shows as — and their order value excludes GST.`] : []),
      ...notRecorded(f.no_gstin, total, 'The supplier GSTIN', 'missing in the Supplier Master'),
    ],
    base: () => `
      SELECT v.po_line_id AS id, h.po_no, h.financial_year, h.po_date,
             COALESCE(it.name, pt.name) AS po_type, s.supplier_code, s.supplier_name,
             ${blank('s.gst_no')} AS supplier_gstin,
             v.line_no, v.item_code,
             COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
             v.item_description,
             v.po_qty, u.code AS uom,
             COALESCE(v.final_rate, v.rate) AS item_rate,
             v.discount_pct,
             v.amount AS basic_value,
             CASE WHEN pol.gst_source IS NOT NULL THEN ROUND(v.amount * COALESCE(v.gst_pct, 0) / 100.0, 2) END::numeric(18,2) AS gst_amount,
             CASE WHEN pol.gst_source IS NOT NULL THEN ROUND(v.amount * (1 + COALESCE(v.gst_pct, 0) / 100.0), 2) ELSE v.amount END::numeric(18,2) AS order_value,
             v.received_qty, v.open_pending_qty AS pending_qty,
             v.received_amount AS received_value, v.open_pending_amount AS pending_value,
             h.delivery_date, v.line_status, h.status
        FROM v_po_line_balance v
        JOIN purchase_order_lines pol ON pol.id = v.po_line_id
        JOIN purchase_order_headers h ON h.id = v.po_id
        LEFT JOIN items itm ON itm.id = v.item_id
        LEFT JOIN suppliers s ON s.id = h.supplier_id
        LEFT JOIN lookups pt ON pt.id = h.po_type_id
        LEFT JOIN lookups it ON it.id = h.indent_type_id
        LEFT JOIN lookups u ON u.id = v.uom_id`,
  },
  {
    key: 'vendor-po',
    group: 'purchase',
    title: 'Vendor-wise PO Summary',
    description: 'Purchase orders per supplier for the period: how many, open and completed, value ordered, received and still pending.',
    source: 'purchase_order_headers (v_po_header_balance) grouped by supplier.',
    ...PO,
    date: { label: 'PO date', inBase: true },
    search: ['supplier_name', 'supplier_code', 'supplier_gstin'],
    searchHint: 'Supplier name, code or GSTIN',
    columns: [
      { key: 'supplier_code', label: 'Supplier Code', type: 'code' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'supplier_gstin', label: 'GSTIN', type: 'code' },
      { key: 'po_count', label: 'POs', type: 'int', total: true },
      { key: 'open_pos', label: 'Open', type: 'int', total: true },
      { key: 'completed_pos', label: 'Completed', type: 'int', total: true },
      { key: 'other_pos', label: 'Draft / Short-closed / Cancelled', type: 'int', total: true },
      { key: 'basic_value', label: 'Basic Value', type: 'money', total: true },
      { key: 'order_value', label: 'Order Value', type: 'money', total: true },
      { key: 'received_value', label: 'Received Value', type: 'money', total: true },
      { key: 'pending_value', label: 'Pending Value', type: 'money', total: true },
      { key: 'first_po_date', label: 'First PO', type: 'date' },
      { key: 'last_po_date', label: 'Last PO', type: 'date' },
    ],
    orderBy: 'r.order_value DESC NULLS LAST, r.supplier_name ASC, r.id ASC',
    notes: ['Values leave out cancelled orders. Order value excludes GST where the order carries no GST rate (orders imported from the business sheet).'],
    base: (ctx) => `
      SELECT s.id, s.supplier_code, s.supplier_name, ${blank('s.gst_no')} AS supplier_gstin,
             count(*)::int AS po_count,
             count(*) FILTER (WHERE h.status IN ('OPEN', 'PARTIALLY_RECEIVED'))::int AS open_pos,
             count(*) FILTER (WHERE h.status = 'COMPLETED')::int AS completed_pos,
             count(*) FILTER (WHERE h.status IN ('DRAFT', 'SHORT_CLOSED', 'CANCELLED'))::int AS other_pos,
             COALESCE(sum(b.total_amount) FILTER (WHERE h.status <> 'CANCELLED'), 0)::numeric(18,2) AS basic_value,
             COALESCE(sum(b.grand_total) FILTER (WHERE h.status <> 'CANCELLED'), 0)::numeric(18,2) AS order_value,
             COALESCE(sum(b.received_amount) FILTER (WHERE h.status <> 'CANCELLED'), 0)::numeric(18,2) AS received_value,
             COALESCE(sum(b.pending_amount), 0)::numeric(18,2) AS pending_value,
             min(h.po_date) AS first_po_date, max(h.po_date) AS last_po_date
        FROM purchase_order_headers h
        JOIN v_po_header_balance b ON b.po_id = h.id
        JOIN suppliers s ON s.id = h.supplier_id
       WHERE ${ctx.range('h.po_date')}
       GROUP BY s.id, s.supplier_code, s.supplier_name, s.gst_no`,
  },
  {
    key: 'po-outstanding',
    group: 'purchase',
    title: 'PO Outstanding / Pending Receipt',
    description: 'Lines of open purchase orders (Open or Partially received) with quantity still to be received from the supplier.',
    source: 'v_po_line_balance: open order, line not closed, ordered qty above the qty received on posted GRNs.',
    ...PO,
    date: { label: 'PO date', column: 'po_date' },
    search: ['po_no', 'supplier_name', 'item_code', 'item_description'],
    searchHint: 'PO no, supplier, item code or description',
    filters: [{
      param: 'status',
      label: 'Receipt',
      options: [
        { value: 'OPEN', label: 'Nothing received yet (PO)', where: "r.po_status = 'OPEN'" },
        { value: 'PARTIALLY_RECEIVED', label: 'Partially received (PO)', where: "r.po_status = 'PARTIALLY_RECEIVED'" },
        { value: 'UNRECEIVED_LINES', label: 'Items with 0 accepted qty', where: 'r.received_qty <= 0' },
        { value: 'OVERDUE', label: 'Past the delivery date', where: 'r.overdue_days > 0' },
      ],
    }],
    columns: [
      { key: 'po_no', label: 'PO No', type: 'code' },
      { key: 'financial_year', label: 'FY', type: 'code' },
      { key: 'po_date', label: 'PO Date', type: 'date' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item Name', type: 'text' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'po_qty', label: 'PO Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'received_qty', label: 'Accepted / Received', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'qc_rejected_qty', label: 'QC Rejected', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'pending_qty', label: 'Pending', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'rate', label: 'Rate', type: 'rate' },
      { key: 'pending_value', label: 'Pending Basic', type: 'money', total: true },
      { key: 'gst_pct', label: 'GST %', type: 'pct' },
      { key: 'pending_gst', label: 'Pending GST', type: 'money', total: true },
      { key: 'pending_total', label: 'Pending Incl. GST', type: 'money', total: true },
      { key: 'delivery_date', label: 'Delivery Date', type: 'date' },
      { key: 'age_days', label: 'Age (days)', type: 'days' },
      { key: 'overdue_days', label: 'Overdue (days)', type: 'days' },
      { key: 'line_status', label: 'Line Status', type: 'status' },
      { key: 'po_status', label: 'PO Status', type: 'status' },
    ],
    orderBy: 'r.po_date ASC, r.po_no ASC, r.line_no ASC, r.id ASC',
    facts: { no_delivery: 'count(*) FILTER (WHERE r.delivery_date IS NULL)' },
    factNotes: (f, total) => (f.no_delivery
      ? [`No delivery date is recorded on ${f.no_delivery.toLocaleString('en-IN')} of these ${total.toLocaleString('en-IN')} lines, so their overdue days cannot be worked out (—).`]
      : []),
    emptyNote: 'No open purchase order has quantity still to be received.',
    base: () => `
      SELECT v.po_line_id AS id, v.po_no, h.financial_year, v.po_date, s.supplier_name, v.line_no, v.item_code,
             COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
             v.item_description,
             v.po_qty, v.received_qty, v.qc_rejected_qty, v.open_pending_qty AS pending_qty, u.code AS uom, v.final_rate AS rate,
             v.open_pending_amount AS pending_value,
             v.gst_pct,
             ${openPendingGstSql('v')} AS pending_gst,
             ${openPendingTotalSql('v')} AS pending_total,
             COALESCE(v.delivery_date, h.delivery_date, CASE WHEN itm.lead_time_days IS NOT NULL THEN (v.po_date + itm.lead_time_days) END) AS delivery_date,
             (${IST_TODAY} - v.po_date) AS age_days,
             CASE WHEN COALESCE(v.delivery_date, h.delivery_date, CASE WHEN itm.lead_time_days IS NOT NULL THEN (v.po_date + itm.lead_time_days) END) < ${IST_TODAY}
                  THEN ${IST_TODAY} - COALESCE(v.delivery_date, h.delivery_date, CASE WHEN itm.lead_time_days IS NOT NULL THEN (v.po_date + itm.lead_time_days) END) END AS overdue_days,
             v.line_status,
             v.po_status
        FROM v_po_line_balance v
        JOIN purchase_order_headers h ON h.id = v.po_id
        LEFT JOIN items itm ON itm.id = v.item_id
        LEFT JOIN suppliers s ON s.id = v.supplier_id
        LEFT JOIN lookups u ON u.id = v.uom_id
       WHERE v.open_pending_qty > 0`,
  },
  {
    key: 'item-purchase',
    group: 'purchase',
    title: 'Item-wise Purchase Register',
    description: 'Per item, the purchase orders of the period (cancelled orders left out): quantity ordered, received and pending, value, average, lowest, highest and last rate.',
    source: 'purchase_order_lines (v_po_line_balance) grouped by item.',
    ...PO,
    date: { label: 'PO date', inBase: true },
    search: ['item_code', 'item_description', 'last_supplier', 'last_po_no'],
    searchHint: 'Item code or description, last supplier, last PO no',
    columns: [
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'po_count', label: 'POs', type: 'int' },
      { key: 'supplier_count', label: 'Suppliers', type: 'int' },
      { key: 'ordered_qty', label: 'Ordered Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'received_qty', label: 'Received Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'pending_qty', label: 'Pending Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'total_value', label: 'Value', type: 'money', total: true },
      { key: 'avg_rate', label: 'Avg Rate', type: 'rate' },
      { key: 'min_rate', label: 'Lowest Rate', type: 'rate' },
      { key: 'max_rate', label: 'Highest Rate', type: 'rate' },
      { key: 'last_rate', label: 'Last Rate', type: 'rate' },
      { key: 'last_po_no', label: 'Last PO', type: 'code' },
      { key: 'last_po_date', label: 'Last PO Date', type: 'date' },
      { key: 'last_supplier', label: 'Last Supplier', type: 'text' },
    ],
    orderBy: 'r.total_value DESC NULLS LAST, r.item_code ASC, r.id ASC',
    notes: ['Average rate is weighted by quantity over the lines that carry a rate; lines without a rate (rate 0) are left out of the rates.'],
    base: (ctx) => `
      WITH l AS (
        SELECT v.po_line_id, v.item_id, v.uom_id, v.po_id, v.po_no, v.po_date, v.supplier_id,
               v.po_qty, v.received_qty, v.open_pending_qty, v.amount, v.final_rate
          FROM v_po_line_balance v
         WHERE v.po_status <> 'CANCELLED' AND ${ctx.range('v.po_date')}
      ), last_line AS (
        SELECT DISTINCT ON (l.item_id) l.item_id, l.po_no, l.po_date, l.final_rate, l.supplier_id
          FROM l ORDER BY l.item_id, l.po_date DESC, l.po_line_id DESC
      )
      SELECT l.item_id AS id, i.item_code, i.item_description,
             string_agg(DISTINCT u.code, ' / ') AS uom,
             count(DISTINCT l.po_id)::int AS po_count, count(DISTINCT l.supplier_id)::int AS supplier_count,
             sum(l.po_qty) AS ordered_qty, sum(l.received_qty) AS received_qty, sum(l.open_pending_qty) AS pending_qty,
             sum(l.amount)::numeric(18,2) AS total_value,
             round(sum(l.amount) FILTER (WHERE l.final_rate > 0) / NULLIF(sum(l.po_qty) FILTER (WHERE l.final_rate > 0), 0), 4) AS avg_rate,
             min(l.final_rate) FILTER (WHERE l.final_rate > 0) AS min_rate,
             max(l.final_rate) FILTER (WHERE l.final_rate > 0) AS max_rate,
             max(NULLIF(ll.final_rate, 0)) AS last_rate, max(ll.po_no) AS last_po_no, max(ll.po_date) AS last_po_date,
             max(ls.supplier_name) AS last_supplier
        FROM l
        JOIN items i ON i.id = l.item_id
        LEFT JOIN lookups u ON u.id = l.uom_id
        LEFT JOIN last_line ll ON ll.item_id = l.item_id
        LEFT JOIN suppliers ls ON ls.id = ll.supplier_id
       GROUP BY l.item_id, i.item_code, i.item_description`,
  },
  {
    key: 'grn-register',
    group: 'purchase',
    title: 'GRN Register (Material Inward)',
    description: 'Every goods receipt note line: supplier, PO, challan and invoice, item, quantity received, accepted and rejected, value and QC.',
    source: 'grn_headers and grn_lines with the purchase order they receive against and the Supplier Master.',
    ...GRN,
    date: { label: 'GRN date', column: 'grn_date' },
    search: ['grn_no', 'supplier_name', 'supplier_gstin', 'po_no', 'challan_no', 'invoice_no', 'vehicle_no', 'item_code', 'item_description', 'grn_type'],
    searchHint: 'GRN no, supplier or GSTIN, PO no, challan or invoice no, vehicle, item, GRN type',
    filters: [
      statusFilter('status', GRN_STATUSES, 'GRN status'),
      {
        param: 'type',
        label: 'QC',
        options: Object.entries(QC_LABELS).map(([v, label]) => ({ value: v, label, where: `r.qc_status = '${v}'` })),
      },
    ],
    columns: [
      { key: 'grn_no', label: 'GRN No', type: 'code' },
      { key: 'financial_year', label: 'FY', type: 'code' },
      { key: 'grn_date', label: 'GRN Date', type: 'date' },
      { key: 'grn_type', label: 'GRN Type', type: 'text' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'supplier_gstin', label: 'Supplier GSTIN', type: 'code' },
      { key: 'po_no', label: 'PO No', type: 'code' },
      { key: 'challan_no', label: 'Challan No', type: 'code' },
      { key: 'challan_date', label: 'Challan Date', type: 'date' },
      { key: 'invoice_no', label: 'Invoice No', type: 'code' },
      { key: 'invoice_date', label: 'Invoice Date', type: 'date' },
      { key: 'vehicle_no', label: 'Vehicle No', type: 'code' },
      { key: 'po_date', label: 'PO Date', type: 'date' },
      { key: 'indent_nos', label: 'Indent No', type: 'code' },
      { key: 'indent_dates', label: 'Indent Date', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'indent_qty', label: 'Indent Qty', type: 'qty', unitKey: 'uom' },
      { key: 'po_qty', label: 'PO Qty', type: 'qty', unitKey: 'uom' },
      { key: 'grn_qty', label: 'Received Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'accepted_qty', label: 'Accepted Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'rejected_qty', label: 'Rejected Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'rate', label: 'Rate', type: 'rate' },
      { key: 'amount', label: 'Amount', type: 'money', total: true },
      { key: 'po_rate', label: 'Rate (as per PO)', type: 'rate' },
      { key: 'gst_pct', label: 'GST %', type: 'rate' },
      { key: 'gst_amount', label: 'GST Amount', type: 'money', total: true },
      { key: 'value', label: 'Value (incl. GST)', type: 'money', total: true },
      { key: 'qc_status', label: 'QC', type: 'status' },
      { key: 'status', label: 'GRN Status', type: 'status' },
    ],
    orderBy: 'r.grn_date DESC, r.grn_no DESC, r.line_no ASC, r.id DESC',
    facts: {
      no_po: 'count(*) FILTER (WHERE r.po_no IS NULL)',
      no_challan: 'count(*) FILTER (WHERE r.challan_no IS NULL)',
    },
    factNotes: (f, total) => [
      ...(f.no_po ? [`${f.no_po.toLocaleString('en-IN')} of these ${total.toLocaleString('en-IN')} lines are not linked to a purchase order; their PO No shows as —.`] : []),
      ...notRecorded(f.no_challan, total, 'A challan number', 'not entered on the GRN'),
    ],
    base: (ctx) => `
      SELECT gl.id, g.grn_no, g.financial_year, g.grn_date, gt.name AS grn_type, s.supplier_name, ${blank('s.gst_no')} AS supplier_gstin,
             ph.po_no, ${blank('g.challan_no')} AS challan_no, g.challan_date, ${blank('g.invoice_no')} AS invoice_no, g.invoice_date,
             ${blank('g.vehicle_no')} AS vehicle_no, gl.line_no, gl.item_code, gl.item_description,
             gl.grn_qty, gl.accepted_qty, gl.rejected_qty, u.code AS uom, gl.rate, gl.amount,
             -- p11 (owner, 2026-12-04): the source indent(s), the PO line's date, quantity, rate and GST,
             -- and the received value at the PO's rate (received qty x rate + GST, never the PO total).
             ph.po_date, src.indent_nos, src.indent_dates, src.indent_qty, bal.po_qty,
             CASE WHEN gl.po_line_id IS NULL THEN NULL ELSE ${grnEffectiveRateSql('gl', 'pol')} END AS po_rate,
             CASE WHEN gl.po_line_id IS NULL THEN NULL ELSE COALESCE(pol.gst_pct, 0) END AS gst_pct,
             ${grnLineGstAmountSql('gl', 'pol')} AS gst_amount,
             ${grnLineTotalSql('gl', 'pol')} AS value,
             COALESCE(g.qc_status, 'NOT_APPLICABLE') AS qc_status, g.status
        FROM grn_lines gl
        JOIN grn_headers g ON g.id = gl.grn_id
        LEFT JOIN suppliers s ON s.id = g.supplier_id
        LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
        LEFT JOIN purchase_order_headers ph ON ph.id = COALESCE(pol.po_id, g.po_id)
        LEFT JOIN v_po_line_balance bal ON bal.po_line_id = gl.po_line_id
        LEFT JOIN LATERAL ${grnLineIndentSourcesSql('gl', 'ph.financial_year')} src ON TRUE
        LEFT JOIN lookups gt ON gt.id = g.grn_type_id
        LEFT JOIN lookups u ON u.id = gl.uom_id
       -- a line removed from its GRN (migration 147) is not a receipt; cancelled GRNs belong to Cancelled GRN Register
       WHERE gl.voided_at IS NULL${ctx.options?.status ? '' : " AND g.status <> 'CANCELLED'"}`,
  },
  {
    key: 'cancelled-grn-register',
    group: 'purchase',
    title: 'Cancelled GRN Register',
    description: 'Audit register of cancelled goods receipt notes preserved for history (excluded from active inward register, stock, and pending PO calculations).',
    source: 'grn_headers and grn_lines where status = CANCELLED, with cancelling user and PO link.',
    ...GRN,
    date: { label: 'GRN date', column: 'grn_date' },
    search: ['grn_no', 'supplier_name', 'po_no', 'invoice_no', 'item_code', 'item_description', 'cancelled_by_name', 'cancel_reason'],
    searchHint: 'GRN no, supplier, PO no, invoice no, item, cancelled by, cancellation reason',
    columns: [
      { key: 'grn_no', label: 'GRN No', type: 'code' },
      { key: 'financial_year', label: 'FY', type: 'code' },
      { key: 'grn_date', label: 'GRN Date', type: 'date' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'po_no', label: 'PO No', type: 'code' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'grn_qty', label: 'Qty', type: 'qty', unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'cancelled_at', label: 'Cancellation Date', type: 'datetime' },
      { key: 'cancelled_by_name', label: 'Cancelled By', type: 'text' },
      { key: 'cancel_reason', label: 'Cancellation Reason', type: 'text' },
      { key: 'status', label: 'Status', type: 'status' },
    ],
    orderBy: 'r.cancelled_at DESC NULLS LAST, r.grn_date DESC, r.grn_no DESC, r.line_no ASC, r.id DESC',
    emptyNote: 'No cancelled GRNs in this period.',
    base: () => `
      SELECT gl.id, g.grn_no, g.financial_year, g.grn_date, s.supplier_name,
             ph.po_no, gl.line_no, gl.item_code, gl.item_description,
             gl.grn_qty, u.code AS uom, g.cancelled_at,
             ${blank('uc.employee_name')} AS cancelled_by_name,
             ${blank('g.cancel_reason')} AS cancel_reason, g.status
        FROM grn_lines gl
        JOIN grn_headers g ON g.id = gl.grn_id
        LEFT JOIN suppliers s ON s.id = g.supplier_id
        LEFT JOIN users uc ON uc.id = g.cancelled_by
        LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
        LEFT JOIN purchase_order_headers ph ON ph.id = COALESCE(pol.po_id, g.po_id)
        LEFT JOIN lookups u ON u.id = gl.uom_id
       WHERE gl.voided_at IS NULL AND g.status = 'CANCELLED'`,
  },
  {
    key: 'grn-pending-qc',
    group: 'purchase',
    title: 'GRN Pending QC Inspection',
    description: 'Material received on posted GRNs that is still waiting for a quality decision (awaiting inspection, under testing or on hold), held out of stock.',
    source: 'qc_inspections (open statuses) with their GRN.',
    view: ['grn.view', 'qc.view'],
    exportRights: ['grn.export'],
    date: { label: 'GRN date', column: 'grn_date' },
    search: ['grn_no', 'supplier_name', 'item_code', 'item_name', 'inspector_name', 'remarks'],
    searchHint: 'GRN no, supplier, item, inspector, remarks',
    filters: [{
      param: 'status',
      label: 'QC status',
      options: [
        { value: 'PENDING_QC', label: 'Awaiting inspection', where: "r.qc_status = 'PENDING_QC'" },
        { value: 'QC_IN_PROGRESS', label: 'Under testing', where: "r.qc_status = 'QC_IN_PROGRESS'" },
        { value: 'ON_HOLD', label: 'On hold', where: "r.qc_status = 'ON_HOLD'" },
      ],
    }],
    columns: [
      { key: 'grn_no', label: 'GRN No', type: 'code' },
      { key: 'financial_year', label: 'FY', type: 'code' },
      { key: 'grn_date', label: 'GRN Date', type: 'date' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item', type: 'text' },
      { key: 'received_qty', label: 'Received Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'qc_status', label: 'QC Status', type: 'status' },
      { key: 'waiting_days', label: 'Waiting (days)', type: 'days' },
      { key: 'inspector_name', label: 'Inspector', type: 'text' },
      { key: 'remarks', label: 'Remarks', type: 'text' },
    ],
    orderBy: 'r.grn_date ASC, r.grn_no ASC, r.id ASC',
    emptyNote: 'No received material is waiting for QC.',
    base: () => `
      SELECT q.id, g.grn_no, g.financial_year, g.grn_date, COALESCE(s.supplier_name, q.supplier_name) AS supplier_name,
             q.item_code, q.item_name, q.received_qty, ${blank('q.uom_code')} AS uom, q.status AS qc_status,
             (${IST_TODAY} - g.grn_date) AS waiting_days, ${blank('q.inspector_name')} AS inspector_name, ${blank('q.remarks')} AS remarks
        FROM qc_inspections q
        JOIN grn_headers g ON g.id = q.grn_id
        LEFT JOIN suppliers s ON s.id = g.supplier_id
       WHERE q.status IN (${OPEN_QC_LIST}) AND g.status = 'POSTED'`,
  },
  {
    key: 'vendor-grn',
    group: 'purchase',
    title: 'Vendor-wise GRN Summary',
    description: 'Per supplier, the posted GRNs of the period: receipts, value received, accepted and rejected, and lines still under QC.',
    source: 'grn_headers and grn_lines (posted GRNs) grouped by supplier, with qc_inspections.',
    ...GRN,
    date: { label: 'GRN date', inBase: true },
    search: ['supplier_name', 'supplier_code', 'supplier_gstin'],
    searchHint: 'Supplier name, code or GSTIN',
    columns: [
      { key: 'supplier_code', label: 'Supplier Code', type: 'code' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'supplier_gstin', label: 'GSTIN', type: 'code' },
      { key: 'grn_count', label: 'GRNs', type: 'int', total: true },
      { key: 'line_count', label: 'Lines', type: 'int', total: true },
      { key: 'received_value', label: 'Received Value', type: 'money', total: true },
      { key: 'accepted_value', label: 'Accepted Value', type: 'money', total: true },
      { key: 'rejected_value', label: 'Rejected Value', type: 'money', total: true },
      { key: 'rejection_pct', label: 'Rejection %', type: 'pct' },
      { key: 'lines_with_rejection', label: 'Lines with Rejection', type: 'int', total: true },
      { key: 'lines_awaiting_qc', label: 'Lines Awaiting QC', type: 'int', total: true },
      { key: 'first_grn_date', label: 'First GRN', type: 'date' },
      { key: 'last_grn_date', label: 'Last GRN', type: 'date' },
    ],
    orderBy: 'r.received_value DESC NULLS LAST, r.supplier_name ASC, r.id ASC',
    notes: ['Values are quantity × the GRN line rate. Rejection % = rejected value ÷ received value.'],
    base: (ctx) => `
      SELECT s.id, s.supplier_code, s.supplier_name, ${blank('s.gst_no')} AS supplier_gstin,
             count(DISTINCT g.id)::int AS grn_count, count(gl.id)::int AS line_count,
             COALESCE(sum(gl.amount), 0)::numeric(18,2) AS received_value,
             COALESCE(sum(round(COALESCE(gl.accepted_qty, gl.grn_qty) * COALESCE(gl.rate, 0), 2)), 0)::numeric(18,2) AS accepted_value,
             COALESCE(sum(round(COALESCE(gl.rejected_qty, 0) * COALESCE(gl.rate, 0), 2)), 0)::numeric(18,2) AS rejected_value,
             round(100 * sum(round(COALESCE(gl.rejected_qty, 0) * COALESCE(gl.rate, 0), 2)) / NULLIF(sum(gl.amount), 0), 2) AS rejection_pct,
             count(*) FILTER (WHERE COALESCE(gl.rejected_qty, 0) > 0)::int AS lines_with_rejection,
             count(*) FILTER (WHERE EXISTS (SELECT 1 FROM qc_inspections q WHERE q.grn_line_id = gl.id AND q.status IN (${OPEN_QC_LIST})))::int AS lines_awaiting_qc,
             min(g.grn_date) AS first_grn_date, max(g.grn_date) AS last_grn_date
        FROM grn_headers g
        -- a line removed from its GRN (migration 147) is not a receipt (line, GRN and date counts)
        JOIN grn_lines gl ON gl.grn_id = g.id AND gl.voided_at IS NULL
        JOIN suppliers s ON s.id = g.supplier_id
       WHERE g.status = 'POSTED' AND ${ctx.range('g.grn_date')}
       GROUP BY s.id, s.supplier_code, s.supplier_name, s.gst_no`,
  },
];
