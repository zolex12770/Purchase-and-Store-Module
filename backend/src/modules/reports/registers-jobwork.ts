/**
 * Job Work & Subcontracting registers (16). They read the Job Work module's tables and views
 * (jw_*, v_jw_*: migration 059) and never change them.
 */
import { blank, JW_LINES, JW_OPEN, JW_TYPE, JW_TYPE_FILTER } from './sql.js';
import type { ReportColumn, ReportDef } from './types.js';

const JW = { view: ['job_work.view'], exportRights: ['job_work.export'] };

/** Annexure-II limit as this register names it (owner / CA to confirm: see the register's notes). */
export const ANNEXURE_LIMIT_DAYS = 180;
export const ANNEXURE_WARNING_DAYS = 30;

const n = (v: number | null | undefined): string => Number(v ?? 0).toLocaleString('en-IN');

const OPEN_CLOSED = {
  param: 'status' as const,
  label: 'Status',
  options: [
    { value: 'OPEN', label: 'Open (material out)', where: 'NOT r.is_closed' },
    { value: 'CLOSED', label: 'Closed', where: 'r.is_closed' },
  ],
};

const LINE_COLUMNS: ReportColumn[] = [
  { key: 'jw_type', label: 'Type', type: 'text' },
  { key: 'doc_no', label: 'Challan / DC / Gate Pass', type: 'code' },
  { key: 'ref', label: 'Line Ref', type: 'code' },
  { key: 'dispatch_date', label: 'Dispatch Date', type: 'date' },
  { key: 'job_worker', label: 'Job Worker', type: 'text' },
  { key: 'process', label: 'Process', type: 'text' },
  { key: 'item_code', label: 'Item Code', type: 'code' },
  { key: 'item_name', label: 'Item', type: 'text' },
  { key: 'qty_sent', label: 'Sent', type: 'qty', total: true, unitKey: 'uom' },
  { key: 'qty_received', label: 'Received', type: 'qty', total: true, unitKey: 'uom' },
  { key: 'outstanding', label: 'Outstanding', type: 'qty', total: true, unitKey: 'uom' },
  { key: 'uom', label: 'UOM', type: 'uom' },
];

const JW_SEARCH = ['doc_no', 'ref', 'job_worker', 'job_worker_gstin', 'process', 'item_code', 'item_name', 'jw_type'];
const JW_SEARCH_HINT = 'Challan / DC / gate pass no, line ref, job worker or GSTIN, process, item, type';

const lines = (where = 'TRUE') => `SELECT u.* FROM (${JW_LINES}) u WHERE ${where}`;

const noSupplierLink = (f: { no_gstin?: number | null }, total: number): string[] => (f.no_gstin
  ? [`Job worker GSTIN: — on ${n(f.no_gstin)} of these ${n(total)} lines: the line is not linked to a supplier in the Supplier Master (job work rows imported from the sheets name the job worker in free text), or that supplier has no GSTIN there.`]
  : []);

const GATE_PASS = `
  SELECT g.id, g.gate_pass_no, g.unique_code, g.item_entry_date, g.gate_pass_issue_date,
         COALESCE(g.gate_pass_issue_date, g.item_entry_date) AS gp_date,
         ${blank('g.department_name')} AS department_name, COALESCE(${blank('g.supplier_name')}, 'Not recorded') AS supplier_name,
         g.item_code, g.item_description, g.issue_qty, COALESCE(${blank('g.uom')}, '') AS uom, g.inward_qty, g.pending_qty,
         GREATEST(g.issue_qty - g.inward_qty, 0) AS short_qty,
         ${blank('g.purpose_remarks')} AS purpose, ${blank('g.transport_details')} AS transport_details,
         g.expected_return_date, g.max_date AS last_return_date, g.elapsed_days, g.is_closed,
         g.computed_closure_status AS status, g.source
    FROM v_jw_gate_pass_balance g`;

const GATE_PASS_COLUMNS: ReportColumn[] = [
  { key: 'gate_pass_no', label: 'Gate Pass No', type: 'code' },
  { key: 'unique_code', label: 'Line Ref', type: 'code' },
  { key: 'gp_date', label: 'Issue Date', type: 'date' },
  { key: 'department_name', label: 'Department', type: 'text' },
  { key: 'supplier_name', label: 'Party', type: 'text' },
  { key: 'item_code', label: 'Item Code', type: 'code' },
  { key: 'item_description', label: 'Item', type: 'text' },
  { key: 'issue_qty', label: 'Sent', type: 'qty', total: true, unitKey: 'uom' },
  { key: 'inward_qty', label: 'Returned', type: 'qty', total: true, unitKey: 'uom' },
  { key: 'pending_qty', label: 'Pending', type: 'qty', total: true, unitKey: 'uom' },
  { key: 'uom', label: 'UOM', type: 'uom' },
  { key: 'purpose', label: 'Purpose', type: 'text' },
];

const GATE_PASS_SEARCH = ['gate_pass_no', 'unique_code', 'supplier_name', 'item_code', 'item_description', 'purpose', 'department_name'];

export const JOBWORK_REGISTERS: ReportDef[] = [
  {
    key: 'jw-register',
    group: 'job-work',
    title: 'Master Job Work Register',
    description: 'Every job work outward line of Conversion & moulding, Outsourced processes (FMS) and Returnable gate passes: what went out, to whom, what came back and what is still out.',
    source: 'Job Work registers (jw_conversion_outward, jw_fms_outward, jw_gate_pass_outward) with the module\'s balances (v_jw_annexure_register).',
    ...JW,
    date: { label: 'Dispatch date', column: 'dispatch_date' },
    search: JW_SEARCH,
    searchHint: JW_SEARCH_HINT,
    filters: [OPEN_CLOSED, JW_TYPE_FILTER],
    columns: [
      ...LINE_COLUMNS,
      { key: 'receipt_date', label: 'Last Receipt', type: 'date' },
      { key: 'elapsed_days', label: 'Days Out', type: 'days' },
      { key: 'status', label: 'Status', type: 'status' },
      { key: 'source', label: 'Source', type: 'text' },
    ],
    orderBy: 'r.dispatch_date DESC NULLS LAST, r.doc_no DESC, r.id DESC',
    base: () => lines(),
  },
  {
    key: 'jw-pending',
    group: 'job-work',
    title: 'Job Work Pending Returns',
    description: 'Job work lines still open with material outstanding at the job worker, oldest first.',
    source: 'v_jw_annexure_register: lines not closed with an outstanding balance (the Job Work dashboard\'s "open" rule).',
    ...JW,
    date: { label: 'Dispatch date', column: 'dispatch_date' },
    search: JW_SEARCH,
    searchHint: JW_SEARCH_HINT,
    filters: [
      JW_TYPE_FILTER,
      {
        param: 'status',
        label: 'Overdue',
        options: [
          { value: 'OVERDUE', label: 'Past the overdue limit', where: "r.overdue_flag = 'OVERDUE'" },
          { value: 'WITHIN_LIMIT', label: 'Within the limit', where: "r.overdue_flag = 'WITHIN_LIMIT'" },
        ],
      },
    ],
    columns: [
      ...LINE_COLUMNS,
      { key: 'expected_return_date', label: 'Expected Return', type: 'date' },
      { key: 'elapsed_days', label: 'Days Out', type: 'days' },
      { key: 'overdue_flag', label: 'Overdue', type: 'status' },
    ],
    orderBy: 'r.elapsed_days DESC NULLS LAST, r.doc_no ASC, r.id ASC',
    factNotes: (_f, _t, ctx) => [`Overdue = out for more than ${ctx.overdueDays} days (Job Work setting jobwork.overdue_days).`],
    emptyNote: 'No job work material is outstanding.',
    base: (ctx) => `SELECT q.*, CASE WHEN q.elapsed_days > ${ctx.p(ctx.overdueDays)}::int THEN 'OVERDUE' ELSE 'WITHIN_LIMIT' END AS overdue_flag
                      FROM (${lines(JW_OPEN)}) q`,
  },
  {
    key: 'vendor-jw',
    group: 'job-work',
    title: 'Vendor-wise Job Work Summary',
    description: 'Per job worker and unit, the job work lines dispatched in the period: how many, how many still open, quantity sent, received and outstanding.',
    source: 'v_jw_annexure_register grouped by job worker and unit (quantities are only added within one unit).',
    ...JW,
    date: { label: 'Dispatch date', inBase: true },
    search: ['job_worker', 'jw_types'],
    searchHint: 'Job worker',
    columns: [
      { key: 'job_worker', label: 'Job Worker', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'jw_types', label: 'Types', type: 'text' },
      { key: 'line_count', label: 'Lines', type: 'int', total: true },
      { key: 'open_lines', label: 'Open Lines', type: 'int', total: true },
      { key: 'qty_sent', label: 'Sent', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'qty_received', label: 'Received', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'outstanding', label: 'Outstanding', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'oldest_open_date', label: 'Oldest Open', type: 'date' },
      { key: 'max_open_days', label: 'Longest Out (days)', type: 'days' },
    ],
    orderBy: 'r.outstanding DESC NULLS LAST, r.job_worker ASC, r.id ASC',
    base: (ctx) => `
      SELECT u.job_worker || '|' || u.uom AS id, u.job_worker, u.uom, string_agg(DISTINCT u.jw_type, ', ') AS jw_types,
             count(*)::int AS line_count, count(*) FILTER (WHERE ${JW_OPEN})::int AS open_lines,
             sum(u.qty_sent) AS qty_sent, sum(u.qty_received) AS qty_received, sum(u.outstanding) AS outstanding,
             min(u.dispatch_date) FILTER (WHERE ${JW_OPEN}) AS oldest_open_date,
             max(u.elapsed_days) FILTER (WHERE ${JW_OPEN}) AS max_open_days
        FROM (${JW_LINES}) u
       WHERE ${ctx.range('u.dispatch_date')}
       GROUP BY u.job_worker, u.uom`,
  },
  {
    key: 'process-jw',
    group: 'job-work',
    title: 'Process-wise Job Work Report',
    description: 'Per process (scrap conversion, moulding, plating, hardening, CNC work ...) and unit, the job work lines dispatched in the period with what was sent, received and is outstanding.',
    source: 'v_jw_annexure_register with the process of the Conversion and FMS rows; returnable gate passes form one group.',
    ...JW,
    date: { label: 'Dispatch date', inBase: true },
    search: ['process', 'jw_type'],
    searchHint: 'Process',
    filters: [JW_TYPE_FILTER],
    columns: [
      { key: 'process', label: 'Process', type: 'text' },
      { key: 'jw_type', label: 'Type', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'line_count', label: 'Lines', type: 'int', total: true },
      { key: 'open_lines', label: 'Open Lines', type: 'int', total: true },
      { key: 'job_workers', label: 'Job Workers', type: 'int' },
      { key: 'qty_sent', label: 'Sent', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'qty_received', label: 'Received', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'outstanding', label: 'Outstanding', type: 'qty', total: true, unitKey: 'uom' },
    ],
    orderBy: 'r.line_count DESC, r.process ASC, r.id ASC',
    base: (ctx) => `
      SELECT u.module || '|' || COALESCE(u.process, '') || '|' || u.uom AS id, u.module,
             COALESCE(u.process, 'Not recorded') AS process, u.jw_type, u.uom,
             count(*)::int AS line_count, count(*) FILTER (WHERE ${JW_OPEN})::int AS open_lines,
             count(DISTINCT u.job_worker)::int AS job_workers,
             sum(u.qty_sent) AS qty_sent, sum(u.qty_received) AS qty_received, sum(u.outstanding) AS outstanding
        FROM (${JW_LINES}) u
       WHERE ${ctx.range('u.dispatch_date')}
       GROUP BY u.module, u.process, u.jw_type, u.uom`,
  },
  {
    key: 'conversion-moulding',
    group: 'job-work',
    title: 'Conversion & Moulding Register',
    description: 'Every conversion / moulding challan: raw material sent, components received back, outstanding, and the burning (process) loss once the challan is closed.',
    source: 'jw_conversion_outward with its receipts (v_jw_conversion_balance).',
    ...JW,
    date: { label: 'Outward date', column: 'outward_date' },
    search: ['challan_no', 'vendor_name', 'item_code', 'item_name', 'process_category', 'category'],
    searchHint: 'Challan no, vendor, item, process',
    filters: [{
      param: 'status',
      label: 'Status',
      options: ['Open', 'Partially Received', 'Completed', 'Closed'].map((s) => ({ value: s.toUpperCase().replace(/ /g, '_'), label: s, where: `r.computed_status = '${s}'` })),
    }],
    columns: [
      { key: 'challan_no', label: 'Challan No', type: 'code' },
      { key: 'outward_date', label: 'Outward Date', type: 'date' },
      { key: 'vendor_name', label: 'Vendor', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
      { key: 'process_category', label: 'Process', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item', type: 'text' },
      { key: 'outward_qty', label: 'Sent', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'total_received_qty', label: 'Received', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'pending_qty', label: 'Pending', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'burning_loss', label: 'Burning Loss', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'loss_pct', label: 'Loss %', type: 'pct' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'inward_count', label: 'Receipts', type: 'int' },
      { key: 'last_receipt_date', label: 'Last Receipt', type: 'date' },
      { key: 'elapsed_days', label: 'Days', type: 'days' },
      { key: 'computed_status', label: 'Status', type: 'status' },
    ],
    orderBy: 'r.outward_date DESC NULLS LAST, r.challan_no DESC, r.id DESC',
    notes: ['Burning loss = sent − received on a closed challan (the Job Work module\'s rule); an open challan has none yet.'],
    base: () => `
      SELECT c.id, c.challan_no, c.outward_date, COALESCE(${blank('c.vendor_name')}, 'Not recorded') AS vendor_name,
             ${blank('c.category')} AS category, ${blank('c.process_category')} AS process_category,
             c.item_code, c.item_name, c.outward_qty, COALESCE(${blank('c.uom')}, '') AS uom, c.total_received_qty, c.pending_qty,
             c.burning_loss, CASE WHEN c.is_closed AND c.outward_qty > 0 THEN round(100 * c.burning_loss / c.outward_qty, 2) END AS loss_pct,
             c.inward_count, c.last_receipt_date, c.elapsed_days, c.computed_status, c.is_closed
        FROM v_jw_conversion_balance c`,
  },
  {
    key: 'outsourced-fms',
    group: 'job-work',
    title: 'Outsourced Process FMS Report',
    description: 'Every outsourced process (FMS) line: request, drawing, purchase and issue stages, quantity and weight sent and received, outstanding and status.',
    source: 'jw_fms_outward with its receipts (v_jw_fms_balance).',
    ...JW,
    date: { label: 'Entry date', column: 'entry_date' },
    search: ['dc_no', 'unique_code', 'vendor_name', 'process_name', 'item_code', 'item_name', 'department', 'requested_by'],
    searchHint: 'DC no, line ref, vendor, process, item, department, requester',
    filters: [{
      param: 'status',
      label: 'Status',
      options: ['Open', 'Partially Received', 'Completed', 'Closed'].map((s) => ({ value: s.toUpperCase().replace(/ /g, '_'), label: s, where: `r.computed_status = '${s}'` })),
    }],
    columns: [
      { key: 'dc_no', label: 'DC No', type: 'code' },
      { key: 'unique_code', label: 'Line Ref', type: 'code' },
      { key: 'entry_date', label: 'Entry Date', type: 'date' },
      { key: 'department', label: 'Department', type: 'text' },
      { key: 'requested_by', label: 'Requested By', type: 'text' },
      { key: 'process_name', label: 'Process', type: 'text' },
      { key: 'vendor_name', label: 'Vendor', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item', type: 'text' },
      { key: 'qty_nos', label: 'Qty Sent (Nos)', type: 'qty', total: true },
      { key: 'weight_kg', label: 'Weight Sent (Kg)', type: 'qty', total: true },
      { key: 'total_received_qty', label: 'Received (Nos)', type: 'qty', total: true },
      { key: 'total_received_weight', label: 'Received (Kg)', type: 'qty', total: true },
      { key: 'outstanding', label: 'Outstanding', type: 'qty', total: true, unitKey: 'basis_uom' },
      { key: 'basis_uom', label: 'Basis', type: 'uom' },
      { key: 'drawing_status', label: 'Drawing', type: 'text' },
      { key: 'issue_status', label: 'Issue', type: 'text' },
      { key: 'issue_actual_date', label: 'Issued On', type: 'date' },
      { key: 'expected_return_date', label: 'Expected Return', type: 'date' },
      { key: 'last_receipt_date', label: 'Last Receipt', type: 'date' },
      { key: 'elapsed_days', label: 'Days', type: 'days' },
      { key: 'computed_status', label: 'Status', type: 'status' },
    ],
    orderBy: 'r.entry_date DESC NULLS LAST, r.dc_no DESC, r.unique_code DESC, r.id DESC',
    base: () => `
      SELECT f.id, f.dc_no, f.unique_code, f.entry_date, ${blank('f.department')} AS department, ${blank('f.requested_by')} AS requested_by,
             ${blank('f.process_name')} AS process_name, COALESCE(${blank('f.vendor_name')}, 'Not recorded') AS vendor_name,
             f.item_code, f.item_name, f.qty_nos, f.weight_kg, f.total_received_qty, f.total_received_weight,
             f.outstanding, f.basis_uom, ${blank('f.drawing_status')} AS drawing_status, ${blank('f.issue_status')} AS issue_status,
             f.issue_actual_date, f.expected_return_date, f.last_receipt_date, f.elapsed_days, f.computed_status, f.is_closed
        FROM v_jw_fms_balance f`,
  },
  {
    key: 'material-outward',
    group: 'job-work',
    title: 'Material Outward Log',
    description: 'Every dispatch of material for job work, as dispatched: document, date, job worker, item, quantity (and weight), department, purpose or process, transport.',
    source: 'jw_conversion_outward, jw_fms_outward and jw_gate_pass_outward.',
    ...JW,
    date: { label: 'Dispatch date', column: 'dispatch_date' },
    search: ['doc_no', 'ref', 'job_worker', 'item_code', 'item_name', 'process_or_purpose', 'department', 'transport', 'remarks', 'jw_type'],
    searchHint: 'Document no, line ref, job worker, item, process / purpose, department, transport, type',
    filters: [JW_TYPE_FILTER],
    columns: [
      { key: 'jw_type', label: 'Type', type: 'text' },
      { key: 'doc_no', label: 'Challan / DC / Gate Pass', type: 'code' },
      { key: 'ref', label: 'Line Ref', type: 'code' },
      { key: 'dispatch_date', label: 'Dispatch Date', type: 'date' },
      { key: 'job_worker', label: 'Job Worker / Party', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item', type: 'text' },
      { key: 'qty', label: 'Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'weight_kg', label: 'Weight (Kg)', type: 'qty', total: true },
      { key: 'department', label: 'Department', type: 'text' },
      { key: 'process_or_purpose', label: 'Process / Purpose', type: 'text' },
      { key: 'transport', label: 'Transport', type: 'text' },
      { key: 'remarks', label: 'Remarks', type: 'text' },
      { key: 'source', label: 'Source', type: 'text' },
    ],
    orderBy: 'r.dispatch_date DESC NULLS LAST, r.doc_no DESC, r.id DESC',
    base: () => `
      SELECT 'conversion-' || o.id AS id, 'conversion'::text AS module, ${JW_TYPE("'conversion'")} AS jw_type,
             o.challan_no::text AS doc_no, NULL::text AS ref, o.outward_date AS dispatch_date,
             COALESCE(${blank('o.vendor_name')}, 'Not recorded') AS job_worker, o.item_code::text AS item_code, o.item_name::text AS item_name,
             o.outward_qty AS qty, COALESCE(${blank('o.uom')}, '') AS uom, NULL::numeric AS weight_kg, NULL::text AS department,
             COALESCE(${blank('o.process_category')}, ${blank('o.category')}) AS process_or_purpose, NULL::text AS transport,
             ${blank('o.remarks')} AS remarks, o.source::text AS source
        FROM jw_conversion_outward o
      UNION ALL
      SELECT 'fms-' || f.id, 'fms', ${JW_TYPE("'fms'")}, f.dc_no, f.unique_code, COALESCE(f.issue_actual_date, f.entry_date),
             COALESCE(${blank('f.vendor_name')}, 'Not recorded'), f.item_code, f.item_name,
             f.qty_nos, 'Nos', f.weight_kg, ${blank('f.department')}, ${blank('f.process_name')}, ${blank('f.transport_details')},
             ${blank('f.issue_remarks')}, f.source
        FROM jw_fms_outward f
      UNION ALL
      SELECT 'rgp-' || g.id, 'rgp', ${JW_TYPE("'rgp'")}, g.gate_pass_no, g.unique_code, COALESCE(g.gate_pass_issue_date, g.item_entry_date),
             COALESCE(${blank('g.supplier_name')}, 'Not recorded'), g.item_code, g.item_description,
             g.issue_qty, COALESCE(${blank('g.uom')}, ''), NULL, ${blank('g.department_name')}, ${blank('g.purpose_remarks')}, ${blank('g.transport_details')},
             ${blank('g.remarks')}, g.source
        FROM jw_gate_pass_outward g`,
  },
  {
    key: 'material-return',
    group: 'job-work',
    title: 'Material Return / Inward Log',
    description: 'Every receipt of processed or returned material from job workers: receipt, date, the challan / DC / gate pass it returns against, item, quantity (and weight), invoice.',
    source: 'jw_conversion_inward, jw_fms_inward and jw_gate_pass_inward.',
    ...JW,
    date: { label: 'Receipt date', column: 'receipt_date' },
    search: ['receipt_no', 'against_doc', 'ref', 'job_worker', 'item_code', 'item_name', 'invoice_no', 'delivery_challan_no', 'remarks', 'jw_type'],
    searchHint: 'Receipt no, challan / DC / gate pass no, job worker, item, invoice, type',
    filters: [JW_TYPE_FILTER],
    columns: [
      { key: 'jw_type', label: 'Type', type: 'text' },
      { key: 'receipt_no', label: 'Receipt No', type: 'code' },
      { key: 'receipt_date', label: 'Receipt Date', type: 'date' },
      { key: 'against_doc', label: 'Against', type: 'code' },
      { key: 'ref', label: 'Line Ref', type: 'code' },
      { key: 'job_worker', label: 'Job Worker / Party', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item', type: 'text' },
      { key: 'qty', label: 'Received Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'weight_kg', label: 'Weight (Kg)', type: 'qty', total: true },
      { key: 'invoice_no', label: 'Invoice No', type: 'code' },
      { key: 'delivery_challan_no', label: 'Party Challan', type: 'code' },
      { key: 'remarks', label: 'Remarks', type: 'text' },
      { key: 'source', label: 'Source', type: 'text' },
    ],
    orderBy: 'r.receipt_date DESC NULLS LAST, r.receipt_no DESC, r.id DESC',
    base: () => `
      SELECT 'conversion-' || i.id AS id, 'conversion'::text AS module, ${JW_TYPE("'conversion'")} AS jw_type,
             i.receipt_no::text AS receipt_no, i.receipt_date, i.challan_no::text AS against_doc, NULL::text AS ref,
             COALESCE(${blank('i.vendor_name')}, ${blank('o.vendor_name')}, 'Not recorded') AS job_worker,
             COALESCE(i.item_code, o.item_code)::text AS item_code, COALESCE(i.item_name, o.item_name)::text AS item_name,
             i.received_qty AS qty, COALESCE(${blank('i.uom')}, ${blank('o.uom')}, '') AS uom, NULL::numeric AS weight_kg,
             ${blank('i.invoice_no')} AS invoice_no, NULL::text AS delivery_challan_no, ${blank('i.remarks')} AS remarks, i.source::text AS source
        FROM jw_conversion_inward i
        LEFT JOIN jw_conversion_outward o ON o.id = i.outward_id
      UNION ALL
      SELECT 'fms-' || i.id, 'fms', ${JW_TYPE("'fms'")}, i.receipt_no, i.receipt_date, f.dc_no, i.unique_code,
             COALESCE(${blank('i.vendor_name')}, ${blank('f.vendor_name')}, 'Not recorded'),
             COALESCE(i.item_code, f.item_code), COALESCE(i.item_name, f.item_name),
             i.received_qty, COALESCE(${blank('i.uom')}, 'Nos'), i.net_weight,
             ${blank('i.invoice_no')}, ${blank('i.delivery_challan_no')}, ${blank('i.remarks')}, i.source
        FROM jw_fms_inward i
        LEFT JOIN jw_fms_outward f ON f.id = i.fms_outward_id
      UNION ALL
      SELECT 'rgp-' || i.id, 'rgp', ${JW_TYPE("'rgp'")}, i.receipt_no, i.receive_date, COALESCE(${blank('i.gate_pass_no')}, g.gate_pass_no), i.unique_code,
             COALESCE(${blank('i.supplier_name')}, ${blank('g.supplier_name')}, 'Not recorded'),
             g.item_code, COALESCE(i.item_description, g.item_description),
             i.receive_qty, COALESCE(${blank('g.uom')}, ''), NULL,
             ${blank('i.invoice_no')}, NULL, ${blank('i.remarks')}, i.source
        FROM jw_gate_pass_inward i
        LEFT JOIN jw_gate_pass_outward g ON g.id = i.gate_pass_outward_id`,
  },
  {
    key: 'jw-balance',
    group: 'job-work',
    title: 'Live Job Work Balance Ledger',
    description: 'The material each job worker holds right now: per job worker, item and unit, the open lines and the quantity still outstanding.',
    source: 'v_jw_annexure_register: open lines with an outstanding balance, grouped by job worker, item and unit.',
    ...JW,
    search: ['job_worker', 'item_code', 'item_name', 'jw_types'],
    searchHint: 'Job worker, item',
    filters: [JW_TYPE_FILTER],
    columns: [
      { key: 'job_worker', label: 'Job Worker', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Item', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'jw_types', label: 'Types', type: 'text' },
      { key: 'open_lines', label: 'Open Lines', type: 'int', total: true },
      { key: 'qty_sent', label: 'Sent', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'qty_received', label: 'Received', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'outstanding', label: 'Outstanding', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'oldest_dispatch', label: 'Oldest Dispatch', type: 'date' },
      { key: 'max_days', label: 'Longest Out (days)', type: 'days' },
    ],
    orderBy: 'r.job_worker ASC, r.outstanding DESC NULLS LAST, r.id ASC',
    emptyNote: 'No job worker holds any outstanding material.',
    base: () => `
      SELECT u.job_worker || '|' || COALESCE(u.item_code, '') || '|' || COALESCE(u.item_name, '') || '|' || u.uom AS id,
             min(u.module) AS module, u.job_worker, u.item_code, u.item_name, u.uom,
             string_agg(DISTINCT u.jw_type, ', ') AS jw_types,
             count(*)::int AS open_lines, sum(u.qty_sent) AS qty_sent, sum(u.qty_received) AS qty_received,
             sum(u.outstanding) AS outstanding, min(u.dispatch_date) AS oldest_dispatch, max(u.elapsed_days) AS max_days
        FROM (${JW_LINES}) u
       WHERE ${JW_OPEN}
       GROUP BY u.job_worker, u.item_code, u.item_name, u.uom`,
  },
  {
    key: 'overdue-jw',
    group: 'job-work',
    title: 'Overdue Job Work',
    description: 'Open job work lines with material still out for longer than the overdue limit set in Job Work settings (jobwork.overdue_days).',
    source: 'v_jw_annexure_register: open with an outstanding balance and out longer than jobwork.overdue_days (the Job Work dashboard\'s overdue cards).',
    ...JW,
    date: { label: 'Dispatch date', column: 'dispatch_date' },
    search: JW_SEARCH,
    searchHint: JW_SEARCH_HINT,
    filters: [JW_TYPE_FILTER],
    columns: [
      ...LINE_COLUMNS,
      { key: 'expected_return_date', label: 'Expected Return', type: 'date' },
      { key: 'elapsed_days', label: 'Days Out', type: 'days' },
      { key: 'days_over_limit', label: 'Days Over Limit', type: 'days' },
      { key: 'status', label: 'Status', type: 'status' },
    ],
    orderBy: 'r.elapsed_days DESC NULLS LAST, r.doc_no ASC, r.id ASC',
    factNotes: (_f, _t, ctx) => [`Overdue limit: ${ctx.overdueDays} days from dispatch (Job Work setting jobwork.overdue_days).`],
    emptyNote: 'No job work line is past the overdue limit.',
    base: (ctx) => {
      const limit = ctx.p(ctx.overdueDays);
      return `SELECT q.*, (q.elapsed_days - ${limit}::int) AS days_over_limit
                FROM (${lines(JW_OPEN)}) q
               WHERE q.elapsed_days > ${limit}::int`;
    },
  },
  {
    key: 'gate-pass-register',
    group: 'job-work',
    title: 'Returnable Gate Pass Register',
    description: 'Every returnable gate pass line: party, department, item, quantity sent and returned, purpose, transport, expected return and closure.',
    source: 'jw_gate_pass_outward with its returns (v_jw_gate_pass_balance).',
    ...JW,
    date: { label: 'Gate pass date', column: 'gp_date' },
    search: [...GATE_PASS_SEARCH, 'transport_details'],
    searchHint: 'Gate pass no, line ref, party, item, purpose, department, transport',
    filters: [{
      param: 'status',
      label: 'Closure',
      options: [
        { value: 'OPEN', label: 'Open', where: 'NOT r.is_closed' },
        { value: 'CLOSED', label: 'Closed', where: 'r.is_closed' },
      ],
    }],
    columns: [
      ...GATE_PASS_COLUMNS,
      { key: 'transport_details', label: 'Transport', type: 'text' },
      { key: 'expected_return_date', label: 'Expected Return', type: 'date' },
      { key: 'last_return_date', label: 'Last Return', type: 'date' },
      { key: 'elapsed_days', label: 'Days', type: 'days' },
      { key: 'status', label: 'Closure', type: 'status' },
      { key: 'source', label: 'Source', type: 'text' },
    ],
    orderBy: 'r.gp_date DESC NULLS LAST, r.gate_pass_no DESC, r.unique_code DESC, r.id DESC',
    base: () => GATE_PASS,
  },
  {
    key: 'open-gate-pass',
    group: 'job-work',
    title: 'Open Returnable Gate Passes',
    description: 'Returnable gate pass lines not yet closed: material still with the party, longest out first.',
    source: 'v_jw_gate_pass_balance: lines not closed.',
    ...JW,
    date: { label: 'Gate pass date', column: 'gp_date' },
    search: GATE_PASS_SEARCH,
    searchHint: 'Gate pass no, line ref, party, item, purpose, department',
    columns: [
      ...GATE_PASS_COLUMNS,
      { key: 'expected_return_date', label: 'Expected Return', type: 'date' },
      { key: 'elapsed_days', label: 'Days Out', type: 'days' },
      { key: 'overdue_flag', label: 'Overdue', type: 'status' },
    ],
    orderBy: 'r.elapsed_days DESC NULLS LAST, r.gate_pass_no ASC, r.id ASC',
    factNotes: (_f, _t, ctx) => [`Overdue = out for more than ${ctx.overdueDays} days (Job Work setting jobwork.overdue_days).`],
    emptyNote: 'Every returnable gate pass is closed.',
    base: (ctx) => `SELECT q.*, CASE WHEN q.pending_qty > 0 AND q.elapsed_days > ${ctx.p(ctx.overdueDays)}::int THEN 'OVERDUE' ELSE 'WITHIN_LIMIT' END AS overdue_flag
                      FROM (${GATE_PASS}) q WHERE NOT q.is_closed`,
  },
  {
    key: 'closed-gate-pass',
    group: 'job-work',
    title: 'Reconciled & Closed Gate Passes',
    description: 'Returnable gate pass lines that are closed: fully returned, or closed in the sheet with a shortfall (shown so it can be reconciled).',
    source: 'v_jw_gate_pass_balance: closed lines (returned in full, or closure marked in the sheet).',
    ...JW,
    date: { label: 'Gate pass date', column: 'gp_date' },
    search: GATE_PASS_SEARCH,
    searchHint: 'Gate pass no, line ref, party, item, purpose, department',
    filters: [{
      param: 'status',
      label: 'Closure',
      options: [
        { value: 'FULLY_RETURNED', label: 'Fully returned', where: "r.closure_basis = 'FULLY_RETURNED'" },
        { value: 'CLOSED_WITH_SHORTFALL', label: 'Closed with a shortfall', where: "r.closure_basis = 'CLOSED_WITH_SHORTFALL'" },
      ],
    }],
    columns: [
      ...GATE_PASS_COLUMNS.filter((c) => c.key !== 'pending_qty'),
      { key: 'short_qty', label: 'Shortfall', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'last_return_date', label: 'Last Return', type: 'date' },
      { key: 'closure_basis', label: 'Closure', type: 'status' },
    ],
    orderBy: 'r.gp_date DESC NULLS LAST, r.gate_pass_no DESC, r.id DESC',
    base: () => `SELECT q.*, CASE WHEN q.short_qty > 0 THEN 'CLOSED_WITH_SHORTFALL' ELSE 'FULLY_RETURNED' END AS closure_basis
                   FROM (${GATE_PASS}) q WHERE q.is_closed`,
  },
  {
    key: 'annexure-ii-register',
    group: 'job-work',
    title: 'Statutory Annexure-II Register',
    description: 'The job work challan register for Annexure-II (Rule 45 CGST Rules): every outward line to a job worker with the quantities sent, received back and outstanding, and its verification.',
    source: 'v_jw_annexure_register (the Job Work module\'s Annexure-II register) with the Supplier Master for GSTIN.',
    ...JW,
    date: { label: 'Dispatch date', column: 'dispatch_date' },
    search: JW_SEARCH,
    searchHint: JW_SEARCH_HINT,
    filters: [
      OPEN_CLOSED,
      JW_TYPE_FILTER,
      {
        param: 'verified',
        label: 'Verification',
        options: [
          { value: 'YES', label: 'Verified', where: 'r.verified' },
          { value: 'NO', label: 'Not verified', where: 'NOT r.verified' },
        ],
      },
    ],
    columns: [
      { key: 'jw_type', label: 'Type', type: 'text' },
      { key: 'doc_no', label: 'Challan No', type: 'code' },
      { key: 'ref', label: 'Line Ref', type: 'code' },
      { key: 'dispatch_date', label: 'Challan Date', type: 'date' },
      { key: 'job_worker', label: 'Job Worker', type: 'text' },
      { key: 'job_worker_gstin', label: 'Job Worker GSTIN', type: 'code' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Description of Goods', type: 'text' },
      { key: 'uom', label: 'UQC', type: 'uom' },
      { key: 'qty_sent', label: 'Qty Sent', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'qty_received', label: 'Qty Received Back', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'outstanding', label: 'Qty Outstanding', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'receipt_date', label: 'Last Receipt', type: 'date' },
      { key: 'elapsed_days', label: 'Days', type: 'days' },
      { key: 'status', label: 'Status', type: 'status' },
      { key: 'verified', label: 'Verified', type: 'flag' },
      { key: 'verified_by_name', label: 'Verified By', type: 'text' },
      { key: 'verified_at', label: 'Verified At', type: 'datetime' },
    ],
    orderBy: 'r.dispatch_date DESC NULLS LAST, r.doc_no DESC, r.id DESC',
    statutory: true,
    notes: ['Shown only as recorded. HSN code, taxable value and the nature of processing are not recorded on job work rows imported from the sheets and are not shown.'],
    facts: { no_gstin: 'count(*) FILTER (WHERE r.job_worker_gstin IS NULL)' },
    factNotes: (f, total) => noSupplierLink(f, total),
    base: () => lines(),
  },
  {
    key: 'annexure-ii-pending',
    group: 'job-work',
    title: 'Pending Annexure-II (>180 Days)',
    description: `Job work lines still outstanding that are past, or within ${ANNEXURE_WARNING_DAYS} days of, ${ANNEXURE_LIMIT_DAYS} days from the challan date.`,
    source: `v_jw_annexure_register: open with an outstanding balance and out for more than ${ANNEXURE_LIMIT_DAYS - ANNEXURE_WARNING_DAYS} days.`,
    ...JW,
    date: { label: 'Dispatch date', column: 'dispatch_date' },
    search: JW_SEARCH,
    searchHint: JW_SEARCH_HINT,
    filters: [
      {
        param: 'status',
        label: 'Limit',
        options: [
          { value: 'EXCEEDED', label: `Past ${ANNEXURE_LIMIT_DAYS} days`, where: "r.limit_status = 'EXCEEDED'" },
          { value: 'APPROACHING', label: `Within ${ANNEXURE_WARNING_DAYS} days of the limit`, where: "r.limit_status = 'APPROACHING'" },
        ],
      },
      JW_TYPE_FILTER,
    ],
    columns: [
      { key: 'jw_type', label: 'Type', type: 'text' },
      { key: 'doc_no', label: 'Challan No', type: 'code' },
      { key: 'ref', label: 'Line Ref', type: 'code' },
      { key: 'dispatch_date', label: 'Challan Date', type: 'date' },
      { key: 'job_worker', label: 'Job Worker', type: 'text' },
      { key: 'job_worker_gstin', label: 'Job Worker GSTIN', type: 'code' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_name', label: 'Description of Goods', type: 'text' },
      { key: 'uom', label: 'UQC', type: 'uom' },
      { key: 'qty_sent', label: 'Qty Sent', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'outstanding', label: 'Qty Outstanding', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'elapsed_days', label: 'Days Out', type: 'days' },
      { key: 'days_to_limit', label: 'Days to Limit', type: 'days' },
      { key: 'limit_status', label: 'Limit', type: 'status' },
    ],
    orderBy: 'r.elapsed_days DESC NULLS LAST, r.doc_no ASC, r.id ASC',
    statutory: true,
    notes: [`Limit used: ${ANNEXURE_LIMIT_DAYS} days from the challan date, as this register is named. Section 143 of the CGST Act gives one year for inputs (three years for capital goods) before goods not returned are treated as supplied; the limit to apply is for the owner / CA to confirm.`],
    facts: { no_gstin: 'count(*) FILTER (WHERE r.job_worker_gstin IS NULL)' },
    factNotes: (f, total) => noSupplierLink(f, total),
    emptyNote: `No outstanding job work line is near or past ${ANNEXURE_LIMIT_DAYS} days.`,
    base: (ctx) => {
      const limit = ctx.p(ANNEXURE_LIMIT_DAYS);
      const warn = ctx.p(ANNEXURE_LIMIT_DAYS - ANNEXURE_WARNING_DAYS);
      return `SELECT q.*, (${limit}::int - q.elapsed_days) AS days_to_limit,
                     CASE WHEN q.elapsed_days > ${limit}::int THEN 'EXCEEDED' ELSE 'APPROACHING' END AS limit_status
                FROM (${lines(JW_OPEN)}) q
               WHERE q.elapsed_days > ${warn}::int`;
    },
  },
  {
    key: 'vendor-performance',
    group: 'job-work',
    title: 'Processor Quality & Performance',
    description: 'Per job worker and unit, for lines dispatched in the period: yield (received ÷ sent on closed lines), loss, average turnaround and the share returned within the overdue limit.',
    source: 'v_jw_annexure_register grouped by job worker and unit.',
    ...JW,
    date: { label: 'Dispatch date', inBase: true },
    search: ['job_worker', 'jw_types'],
    searchHint: 'Job worker',
    columns: [
      { key: 'job_worker', label: 'Job Worker', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'jw_types', label: 'Types', type: 'text' },
      { key: 'line_count', label: 'Lines', type: 'int', total: true },
      { key: 'closed_lines', label: 'Closed', type: 'int', total: true },
      { key: 'open_lines', label: 'Open', type: 'int', total: true },
      { key: 'qty_sent', label: 'Sent', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'qty_received', label: 'Received', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'yield_pct', label: 'Yield %', type: 'pct' },
      { key: 'loss_qty', label: 'Loss (closed lines)', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'avg_turnaround_days', label: 'Avg Turnaround (days)', type: 'days' },
      { key: 'on_time_pct', label: 'On Time %', type: 'pct' },
      { key: 'overdue_open_lines', label: 'Overdue Open', type: 'int', total: true },
    ],
    orderBy: 'r.line_count DESC, r.job_worker ASC, r.id ASC',
    factNotes: (_f, _t, ctx) => [`Yield and loss count closed lines only. Turnaround = last receipt date − dispatch date on closed lines with a receipt. On time = returned within ${ctx.overdueDays} days (jobwork.overdue_days).`],
    base: (ctx) => {
      const limit = ctx.p(ctx.overdueDays);
      const returned = 'u.is_closed AND u.receipt_date IS NOT NULL AND u.dispatch_date IS NOT NULL';
      return `
      SELECT u.job_worker || '|' || u.uom AS id, u.job_worker, u.uom, string_agg(DISTINCT u.jw_type, ', ') AS jw_types,
             count(*)::int AS line_count, count(*) FILTER (WHERE u.is_closed)::int AS closed_lines,
             count(*) FILTER (WHERE ${JW_OPEN})::int AS open_lines,
             sum(u.qty_sent) AS qty_sent, sum(u.qty_received) AS qty_received,
             round(100 * sum(u.qty_received) FILTER (WHERE u.is_closed) / NULLIF(sum(u.qty_sent) FILTER (WHERE u.is_closed), 0), 2) AS yield_pct,
             sum(GREATEST(u.qty_sent - u.qty_received, 0)) FILTER (WHERE u.is_closed) AS loss_qty,
             round(avg(u.receipt_date - u.dispatch_date) FILTER (WHERE ${returned}), 1) AS avg_turnaround_days,
             round(100.0 * count(*) FILTER (WHERE ${returned} AND u.receipt_date - u.dispatch_date <= ${limit}::int)
                   / NULLIF(count(*) FILTER (WHERE ${returned}), 0), 1) AS on_time_pct,
             count(*) FILTER (WHERE ${JW_OPEN} AND u.elapsed_days > ${limit}::int)::int AS overdue_open_lines
        FROM (${JW_LINES}) u
       WHERE ${ctx.range('u.dispatch_date')}
       GROUP BY u.job_worker, u.uom`;
    },
  },
];

