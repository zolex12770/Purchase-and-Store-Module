/**
 * Export dataset catalogue (SRS §22, §35).
 *
 * Each dataset declares its permission, its human-readable column headers, and the
 * list it exports: the export parses the request with that list's own query schema
 * and selects its rows through that list's own filter builder, so a filtered export
 * holds exactly the rows the list shows. "Export current view" and "export full
 * dataset" are the same code path with different filter arguments.
 *
 * Until 2026-10-16 each dataset kept a smaller filter of its own, and ten filtered
 * exports differed from their lists on staging (audit A7, F06): indents for one item
 * showed 8 on screen and 1,814 in the file, GRNs pending QC 0 and 2,718, the "my
 * requisitions" view 22 requisitions and all 1,256 in the file.
 */
import type { z } from 'zod';
import { itemPendingGrnJoin, type SqlBuilder } from '../../db/index.js';
import { csvIdArray } from '../../core/http.js';
import { listSchema as itemListSchema, buildItemFilter } from '../masters/item.routes.js';
import { listSchema as supplierListSchema, buildSupplierFilter } from '../masters/supplier.routes.js';
import { listSchema as indentListSchema, buildIndentFilter, indentLineScope } from '../indent/routes.js';
import { listSchema as poListSchema, buildPoFilter, poLineScope, PO_FROM } from '../purchase-order/routes.js';
import { EVIDENCE_COUNTS_WITH, evidenceCountColumns } from '../purchase-order/receipt-evidence.js';
import { listSchema as grnListSchema, buildGrnFilter, grnLineScope, GRN_FROM } from '../grn/routes.js';
import { grnEffectiveRateSql, grnLineGstAmountSql, grnLineSubtotalSql, grnLineTotalSql } from '../../domain/grn-value.js';
import { grnLineIndentSourcesSql } from '../../domain/grn-indent-sources.js';
import { openPendingGstSql, openPendingTotalSql, poLineOverdueSql } from '../../domain/pending.js';
import {
  listSchema as requisitionListSchema, buildFilter as buildRequisitionFilter, LIST_FROM as REQUISITION_FROM,
} from '../requisition/routes.js';
import { listSchema as userListSchema, buildUserFilter } from '../admin/user.routes.js';
import { listSchema as auditListSchema, buildFilter as buildAuditFilter } from '../admin/audit.routes.js';

export interface ColumnDef {
  /** Column name as returned by the query. */
  key: string;
  /** Business-readable header written into the file (SRS §22). */
  header: string;
  /** Formatting hint for Excel. */
  type?: 'text' | 'number' | 'money' | 'date' | 'datetime';
  width?: number;
}

export interface ExportContext {
  /** The signed-in user: the requisition views "mine" and "hod-pending" are theirs, as on screen. */
  userId: number;
  /** Whether that user may decide requisitions (the "hod-pending" view; domain/requisition-approval.ts). */
  requisitionDecider?: import('../../domain/requisition-approval.js').DeciderScope;
}

export interface DatasetDef {
  key: string;
  title: string;
  permission: string;
  columns: ColumnDef[];
  /** The exported list's query schema, plus `ids` to export chosen records only. */
  schema: z.ZodTypeAny;
  build(q: Record<string, unknown>, ctx: ExportContext): { sql: string; params: unknown[] };
}

function dataset<S extends z.ZodTypeAny>(def: Omit<DatasetDef, 'schema' | 'build'> & {
  schema: S;
  build: (q: z.infer<S>, ctx: ExportContext) => { sql: string; params: unknown[] };
}): DatasetDef {
  return def as DatasetDef;
}

/**
 * `column IN (the list's own row query)`: the list counts its rows with exactly this
 * FROM and WHERE, so the export can neither gain nor lose one.
 */
const inList = (column: string, listId: string, listFrom: string, b: SqlBuilder): string =>
  `${column} IN (SELECT ${listId} ${listFrom} ${b.where()})`;

const ITEM_FROM = 'FROM items i';
const SUPPLIER_FROM = 'FROM suppliers s';
const INDENT_FROM = 'FROM purchase_indent_headers h';
const USER_FROM = 'FROM users u';
const AUDIT_FROM = 'FROM audit_logs a';

/**
 * A source indent's number as a PO export lists it: `ZI/RM/0168`, or `ZI/RM/0168 (FY 2025-26)` when the
 * indent (`sih`, joined to `${src}.indent_id`) belongs to another financial year than the PO
 * (`poFy`): numbers restart every 1 April (migration 120), so the number alone may name two indents.
 */
const indentRefSql = (src: string, poFy: string): string =>
  `${src}.indent_no || CASE WHEN sih.financial_year IS DISTINCT FROM ${poFy} THEN ' (FY ' || sih.financial_year || ')' ELSE '' END`;

export const DATASETS: Record<string, DatasetDef> = {
  /* ── Masters ──────────────────────────────────────────────────────────────── */
  items: dataset({
    key: 'items',
    title: 'Item Master',
    permission: 'item.export',
    columns: [
      { key: 'item_code', header: 'Item Code', width: 20 },
      { key: 'item_name', header: 'Item Name', width: 34 },
      { key: 'item_description', header: 'Item Description', width: 42 },
      { key: 'item_type_name', header: 'Item Type', width: 16 },
      { key: 'department_name', header: 'Department', width: 18 },
      { key: 'cost_centre_name', header: 'Cost Centre', width: 22 },
      { key: 'main_group_name', header: 'Main Group', width: 20 },
      { key: 'sub_main_group_name', header: 'Sub Main Group', width: 22 },
      { key: 'hsn_code', header: 'HSN Code', width: 12 },
      { key: 'indent_type_name', header: 'Indent Type', width: 14 },
      { key: 'indent_type_source', header: 'Indent Type Source', width: 14 },
      { key: 'uom_code', header: 'UOM', width: 8 },
      { key: 'rack_id', header: 'Rack ID', width: 10 },
      { key: 'gst_rate', header: 'GST %', width: 8 },
      { key: 'qc_required', header: 'QC Required', width: 12 },
      { key: 'lead_time_days', header: 'Lead Time (days)', width: 14 },
      { key: 'item_specification', header: 'Item Specification', width: 45 },
      { key: 'standard_rate', header: 'Standard Rate', type: 'money', width: 14 },
      { key: 'reorder_level', header: 'Reorder Level', type: 'number', width: 14 },
      { key: 'imported_status', header: 'Imported Items', width: 18 },
      { key: 'is_active', header: 'Active', width: 8 },
    ],
    schema: itemListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildItemFilter(q);
      b.addIn('i.id', q.ids);
      return {
        sql: `SELECT i.item_code, i.item_name, i.item_description, it.name AS item_type_name,
                     d.name AS department_name, cc.name AS cost_centre_name,
                     mg.name AS main_group_name, smg.name AS sub_main_group_name,
                     i.hsn_code, ind.name AS indent_type_name,
                     CASE WHEN i.indent_type_id IS NULL THEN ''
                          WHEN i.indent_type_source = 'SHEET' THEN 'Item Master sheet'
                          WHEN i.indent_type_source = 'MANUAL' THEN 'Set in the ERP'
                          ELSE 'Not recorded' END AS indent_type_source,
                     u.code AS uom_code, i.rack_id, i.gst_rate,
                     CASE WHEN i.qc_required THEN 'Yes' ELSE 'No' END AS qc_required,
                     i.lead_time_days,
                     i.item_specification, i.standard_rate, i.reorder_level,
                     COALESCE(i.imported_status, CASE WHEN COALESCE(i.is_imported, FALSE) THEN 'YES' ELSE 'NO' END) AS imported_status,
                     i.is_active
                FROM items i
                LEFT JOIN lookups it  ON it.id  = i.item_type_id
                LEFT JOIN lookups d   ON d.id   = i.department_id
                LEFT JOIN lookups cc  ON cc.id  = i.cost_centre_id
                LEFT JOIN lookups mg  ON mg.id  = i.main_group_id
                LEFT JOIN lookups smg ON smg.id = i.sub_main_group_id
                LEFT JOIN lookups ind ON ind.id = i.indent_type_id
                LEFT JOIN lookups u   ON u.id   = i.uom_id
               WHERE ${inList('i.id', 'i.id', ITEM_FROM, b)}
               ORDER BY i.item_code`,
        params: b.params,
      };
    },
  }),

  suppliers: dataset({
    key: 'suppliers',
    title: 'Supplier Master',
    permission: 'supplier.export',
    columns: [
      { key: 'supplier_code', header: 'Supplier Code', width: 16 },
      { key: 'supplier_name', header: 'Supplier Name', width: 34 },
      { key: 'address', header: 'Address', width: 40 },
      { key: 'city', header: 'City', width: 16 },
      { key: 'state', header: 'State', width: 18 },
      { key: 'country', header: 'Country', width: 14 },
      { key: 'mobile_no', header: 'Mobile No.', width: 18 },
      { key: 'email', header: 'Gmail ID', width: 28 },
      { key: 'gst_no', header: 'GST No', width: 20 },
      { key: 'payment_terms', header: 'Payment Terms', width: 16 },
      { key: 'currency_code', header: 'Currency', width: 10 },
      { key: 'contact_person', header: 'Contact Person', width: 22 },
      { key: 'is_active', header: 'Active', width: 8 },
    ],
    schema: supplierListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildSupplierFilter(q);
      b.addIn('s.id', q.ids);
      return {
        sql: `SELECT s.supplier_code, s.supplier_name, s.address, s.city, s.state, s.country,
                     s.mobile_no, s.email, s.gst_no, s.payment_terms, s.currency_code,
                     s.contact_person, s.is_active
                FROM suppliers s
               WHERE ${inList('s.id', 's.id', SUPPLIER_FROM, b)}
               ORDER BY s.supplier_name`,
        params: b.params,
      };
    },
  }),

  /* ── Transactions ─────────────────────────────────────────────────────────── */
  indents: dataset({
    key: 'indents',
    title: 'Purchase Indents (Item-Wise)',
    permission: 'indent.export',
    columns: [
      { key: 'indent_no', header: 'Indent No', width: 20 },
      { key: 'indent_source_label', header: 'Source', width: 18 },
      { key: 'financial_year', header: 'Financial Year', width: 12 },
      { key: 'indent_date', header: 'Date', type: 'date', width: 12 },
      { key: 'indent_time', header: 'Time', width: 10 },
      { key: 'indent_type_name', header: 'Indent Type', width: 14 },
      { key: 'department_name', header: 'Department', width: 18 },
      { key: 'cost_centre_name', header: 'Cost Centre', width: 22 },
      { key: 'status', header: 'Status', width: 18 },
      { key: 'requested_by_name', header: 'Requested By', width: 22 },
      { key: 'approved_by_name', header: 'Approved By', width: 22 },
      { key: 'line_no', header: 'Line', type: 'number', width: 7 },
      { key: 'item_code', header: 'Item Code', width: 20 },
      { key: 'item_name', header: 'Item Name', width: 32 },
      { key: 'item_description', header: 'Item Description', width: 40 },
      { key: 'indent_qty', header: 'Indent Qty', type: 'number', width: 13 },
      { key: 'uom_code', header: 'UOM', width: 8 },
      { key: 'ordered_qty', header: 'Ordered Qty', type: 'number', width: 13 },
      { key: 'pending_qty', header: 'Pending Qty', type: 'number', width: 13 },
      { key: 'live_stock_qty', header: 'Live Stock', type: 'number', width: 13 },
      { key: 'pending_grn_qty', header: 'Pending GRN', type: 'number', width: 13 },
      { key: 'item_specification', header: 'Item Specification', width: 40 },
      { key: 'line_remarks', header: 'Line Remarks', width: 25 },
      { key: 'line_status', header: 'Line Status', width: 18 },
      { key: 'rejection_reason', header: 'Rejection Reason', width: 30 },
      { key: 'remarks', header: 'Remarks', width: 28 },
    ],
    schema: indentListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildIndentFilter(q);
      b.addIn('h.id', q.ids);
      const scope = indentLineScope(q, b, 'v');
      return {
        sql: `SELECT v.indent_no,
                     CASE WHEN COALESCE(h.indent_source, 'MANUAL') = 'AUTO_REORDER' THEN 'AUTO REORDER INDENT' ELSE 'MANUAL INDENT' END AS indent_source_label,
                     h.financial_year, v.indent_date, h.indent_time, it.name AS indent_type_name,
                     d.name AS department_name, cc.name AS cost_centre_name, v.indent_status AS status,
                     u.employee_name AS requested_by_name, ap.employee_name AS approved_by_name,
                     v.line_no, v.item_code,
                     COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
                     v.item_description, v.indent_qty, uom.code AS uom_code,
                     v.ordered_qty, v.pending_qty,
                     COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
                     COALESCE(pgrn.pending_grn_qty, 0) AS pending_grn_qty,
                     v.item_specification, COALESCE(pil.remarks, '') AS line_remarks, v.line_status,
                     h.rejection_reason, h.remarks
                FROM v_indent_line_balance v
                JOIN purchase_indent_headers h ON h.id = v.indent_id
                LEFT JOIN purchase_indent_lines pil ON pil.id = v.indent_line_id
                LEFT JOIN items itm ON itm.id = v.item_id
                ${itemPendingGrnJoin('v.item_id')}
                LEFT JOIN lookups it ON it.id = h.indent_type_id
                LEFT JOIN lookups d  ON d.id  = v.department_id
                LEFT JOIN lookups cc ON cc.id = v.cost_centre_id
                LEFT JOIN lookups uom ON uom.id = v.uom_id
                LEFT JOIN users u  ON u.id  = h.requested_by_user_id
                LEFT JOIN users ap ON ap.id = h.approved_by
               WHERE ${inList('v.indent_id', 'h.id', INDENT_FROM, b)}${scope ? ` AND ${scope}` : ''}
               ORDER BY v.indent_date DESC, v.indent_no DESC, v.line_no`,
        params: b.params,
      };
    },
  }),

  // The lines the indent list's tiles add up: every line of the indents it shows, or under
  // the item filter only that item's lines (indentLineScope).
  'indent-lines': dataset({
    key: 'indent-lines',
    title: 'Purchase Indent Lines',
    permission: 'indent.export',
    columns: [
      { key: 'indent_no', header: 'Indent No', width: 20 },
      { key: 'indent_source_label', header: 'Source', width: 18 },
      { key: 'financial_year', header: 'Financial Year', width: 12 },
      { key: 'indent_date', header: 'Date', type: 'date', width: 12 },
      { key: 'indent_status', header: 'Status', width: 18 },
      { key: 'line_no', header: 'Line', type: 'number', width: 7 },
      { key: 'item_code', header: 'Item Code', width: 20 },
      { key: 'item_name', header: 'Item Name', width: 32 },
      { key: 'item_description', header: 'Item Description', width: 42 },
      { key: 'indent_qty', header: 'Indent Qty', type: 'number', width: 13 },
      { key: 'uom_code', header: 'UOM', width: 8 },
      { key: 'ordered_qty', header: 'Ordered Qty', type: 'number', width: 13 },
      { key: 'pending_qty', header: 'Pending Qty', type: 'number', width: 13 },
      { key: 'live_stock_qty', header: 'Live Stock', type: 'number', width: 13 },
      { key: 'pending_grn_qty', header: 'Pending GRN', type: 'number', width: 13 },
      { key: 'item_specification', header: 'Item Specification', width: 40 },
      { key: 'line_remarks', header: 'Line Remarks', width: 25 },
      { key: 'department_name', header: 'Department', width: 18 },
      { key: 'cost_centre_name', header: 'Cost Centre', width: 22 },
      { key: 'line_status', header: 'Line Status', width: 18 },
    ],
    schema: indentListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildIndentFilter(q);
      b.addIn('h.id', q.ids);
      const scope = indentLineScope(q, b, 'v');
      return {
        sql: `SELECT v.indent_no, ih.financial_year, v.indent_date, v.indent_status, v.line_no, v.item_code,
                     COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
                     v.item_description, v.indent_qty, u.code AS uom_code, v.ordered_qty,
                     v.pending_qty, COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
                     COALESCE(pgrn.pending_grn_qty, 0) AS pending_grn_qty,
                     v.item_specification, COALESCE(pil.remarks, '') AS line_remarks,
                     d.name AS department_name, cc.name AS cost_centre_name, v.line_status
                FROM v_indent_line_balance v
                JOIN purchase_indent_headers ih ON ih.id = v.indent_id
                LEFT JOIN purchase_indent_lines pil ON pil.id = v.indent_line_id
                LEFT JOIN items itm ON itm.id = v.item_id
                ${itemPendingGrnJoin('v.item_id')}
                LEFT JOIN lookups u  ON u.id  = v.uom_id
                LEFT JOIN lookups d  ON d.id  = v.department_id
                LEFT JOIN lookups cc ON cc.id = v.cost_centre_id
               WHERE ${inList('v.indent_id', 'h.id', INDENT_FROM, b)}${scope ? ` AND ${scope}` : ''}
               ORDER BY v.indent_date DESC, v.indent_no DESC, v.line_no`,
        params: b.params,
      };
    },
  }),

  'purchase-orders': dataset({
    key: 'purchase-orders',
    title: 'Purchase Orders (Item-Wise)',
    permission: 'po.export',
    columns: [
      { key: 'po_no', header: 'PO No', width: 20 },
      { key: 'financial_year', header: 'Financial Year', width: 12 },
      { key: 'po_date', header: 'Date', type: 'date', width: 12 },
      { key: 'po_time', header: 'Time', width: 10 },
      { key: 'po_type_name', header: 'Indent Type', width: 18 },
      { key: 'supplier_name', header: 'Supplier', width: 30 },
      { key: 'status', header: 'PO Status', width: 18 },
      { key: 'source_mode', header: 'Source', width: 12 },
      { key: 'source_indents', header: 'Source Indents', width: 26 },
      { key: 'line_no', header: 'Line', type: 'number', width: 7 },
      { key: 'item_code', header: 'Item Code', width: 20 },
      { key: 'item_name', header: 'Item Name', width: 32 },
      { key: 'item_description', header: 'Item Description', width: 40 },
      { key: 'item_specification', header: 'Item Specification', width: 40 },
      { key: 'po_qty', header: 'PO Qty', type: 'number', width: 12 },
      { key: 'uom_code', header: 'UOM', width: 8 },
      { key: 'rate', header: 'Rate/pc', type: 'money', width: 13 },
      { key: 'discount_pct', header: 'Discount %', type: 'number', width: 12 },
      { key: 'final_rate', header: 'Final Rate/pc', type: 'money', width: 14 },
      { key: 'amount', header: 'Amount', type: 'money', width: 15 },
      { key: 'received_qty', header: 'Received Qty', type: 'number', width: 13 },
      { key: 'pending_grn_qty', header: 'Pending GRN Qty', type: 'number', width: 16 },
      { key: 'pending_value', header: 'Pending Value', type: 'money', width: 16 },
      { key: 'gst_pct', header: 'GST %', type: 'number', width: 9 },
      { key: 'pending_gst_amount', header: 'Pending GST', type: 'money', width: 15 },
      { key: 'pending_total_amount', header: 'Pending Incl. GST', type: 'money', width: 17 },
      { key: 'live_stock_qty', header: 'Live Stock', type: 'number', width: 13 },
      { key: 'line_remarks', header: 'Line Remarks', width: 25 },
      { key: 'line_status', header: 'Line Status', width: 18 },
      { key: 'payment_terms', header: 'Payment Terms', width: 16 },
      { key: 'delivery_date', header: 'Delivery Date', type: 'date', width: 13 },
      { key: 'remarks', header: 'Remarks', width: 28 },
    ],
    schema: poListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildPoFilter(q);
      b.addIn('h.id', q.ids);
      const scope = poLineScope(q, b, 'v');
      const lineFilters: string[] = [];
      if (scope) lineFilters.push(scope);
      if (q.pendingOnly === 'true') lineFilters.push('v.open_pending_qty > 0');
      if (q.overdue === 'true') lineFilters.push(poLineOverdueSql('v'));
      const extraWhere = lineFilters.length ? ` AND ${lineFilters.join(' AND ')}` : '';
      return {
        sql: `SELECT v.po_no, ph.financial_year, v.po_date, ph.po_time, COALESCE(it.name, pt.name) AS po_type_name, s.supplier_name,
                     v.po_status AS status,
                     CASE ph.source_mode WHEN 'DIRECT' THEN 'Direct PO' ELSE 'From Indent' END AS source_mode,
                     (SELECT string_agg(DISTINCT ${indentRefSql('src', 'ph.financial_year')}, ', ')
                        FROM v_po_line_sources src
                        JOIN purchase_indent_headers sih ON sih.id = src.indent_id
                       WHERE src.po_line_id = v.po_line_id) AS source_indents,
                     v.line_no, v.item_code,
                     COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
                     v.item_description, v.item_specification, v.po_qty, u.code AS uom_code,
                     v.rate, v.discount_pct, v.final_rate, v.amount, v.received_qty,
                     v.open_pending_qty AS pending_grn_qty,
                     v.open_pending_amount AS pending_value,
                     v.gst_pct,
                     ${openPendingGstSql('v')} AS pending_gst_amount,
                     ${openPendingTotalSql('v')} AS pending_total_amount,
                     COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
                     COALESCE(pol.remarks, '') AS line_remarks, v.line_status,
                     ph.payment_terms, ph.delivery_date, ph.remarks
                FROM v_po_line_balance v
                JOIN purchase_order_headers ph ON ph.id = v.po_id
                LEFT JOIN purchase_order_lines pol ON pol.id = v.po_line_id
                LEFT JOIN items itm ON itm.id = v.item_id
                JOIN suppliers s ON s.id = v.supplier_id
                LEFT JOIN lookups pt ON pt.id = v.po_type_id
                LEFT JOIN lookups it ON it.id = v.indent_type_id
                LEFT JOIN lookups u  ON u.id  = v.uom_id
               WHERE ${inList('v.po_id', 'h.id', PO_FROM, b)}${extraWhere}
               ORDER BY v.po_date DESC, v.po_no DESC, v.line_no`,
        params: b.params,
      };
    },
  }),

  // The lines the PO list's tiles add up: every line of the orders it shows, or under an
  // item-level filter only that filter's lines (poLineScope).
  'po-lines': dataset({
    key: 'po-lines',
    title: 'Purchase Order Lines',
    permission: 'po.export',
    columns: [
      { key: 'po_no', header: 'PO No', width: 20 },
      { key: 'financial_year', header: 'Financial Year', width: 12 },
      { key: 'po_date', header: 'Date', type: 'date', width: 12 },
      { key: 'po_type_name', header: 'Indent Type', width: 18 },
      { key: 'supplier_name', header: 'Supplier', width: 30 },
      { key: 'source_indents', header: 'Indent No', width: 24 },
      { key: 'line_no', header: 'Line', type: 'number', width: 7 },
      { key: 'item_code', header: 'Item Code', width: 20 },
      { key: 'item_name', header: 'Item Name', width: 32 },
      { key: 'item_description', header: 'Item Description', width: 40 },
      { key: 'po_qty', header: 'PO Qty', type: 'number', width: 12 },
      { key: 'uom_code', header: 'UOM', width: 8 },
      { key: 'rate', header: 'Rate/pc', type: 'money', width: 13 },
      { key: 'discount_pct', header: 'Discount %', type: 'number', width: 12 },
      { key: 'final_rate', header: 'Final Rate/pc', type: 'money', width: 14 },
      { key: 'amount', header: 'Amount', type: 'money', width: 15 },
      { key: 'received_qty', header: 'Received Qty', type: 'number', width: 13 },
      { key: 'pending_grn_qty', header: 'Pending GRN Qty', type: 'number', width: 16 },
      { key: 'live_stock_qty', header: 'Live Stock', type: 'number', width: 13 },
      { key: 'pending_value', header: 'Pending Value', type: 'money', width: 16 },
      { key: 'gst_pct', header: 'GST %', type: 'number', width: 9 },
      { key: 'pending_gst_amount', header: 'Pending GST', type: 'money', width: 15 },
      { key: 'pending_total_amount', header: 'Pending Incl. GST', type: 'money', width: 17 },
      { key: 'item_specification', header: 'Item Specification', width: 40 },
      { key: 'line_remarks', header: 'Line Remarks', width: 25 },
      { key: 'po_status', header: 'PO Status', width: 18 },
      { key: 'line_status', header: 'Line Status', width: 20 },
    ],
    schema: poListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildPoFilter(q);
      b.addIn('h.id', q.ids);
      const scope = poLineScope(q, b, 'v');
      const lineFilters: string[] = [];
      if (scope) lineFilters.push(scope);
      if (q.pendingOnly === 'true') lineFilters.push('v.open_pending_qty > 0');
      if (q.overdue === 'true') lineFilters.push(poLineOverdueSql('v'));
      const extraWhere = lineFilters.length ? ` AND ${lineFilters.join(' AND ')}` : '';
      return {
        // Pending GRN Qty is what the list's Pending Qty tile adds up: the line's balance
        // while it is still to be received on an issued, open order (migration 031), so
        // a short-closed or cancelled order's lines add nothing, as on its PO screen.
        sql: `SELECT v.po_no, ph.financial_year, v.po_date, COALESCE(it.name, pt.name) AS po_type_name, s.supplier_name,
                     (SELECT string_agg(DISTINCT ${indentRefSql('src', 'ph.financial_year')}, ', ')
                        FROM v_po_line_sources src
                        JOIN purchase_indent_headers sih ON sih.id = src.indent_id
                       WHERE src.po_line_id = v.po_line_id) AS source_indents,
                     v.line_no, v.item_code,
                     COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
                     v.item_description, v.po_qty, u.code AS uom_code,
                     v.rate, v.discount_pct, v.final_rate, v.amount, v.received_qty,
                     v.open_pending_qty AS pending_grn_qty,
                     COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
                     v.open_pending_amount AS pending_value,
                     v.gst_pct,
                     ${openPendingGstSql('v')} AS pending_gst_amount,
                     ${openPendingTotalSql('v')} AS pending_total_amount,
                     v.item_specification,
                     COALESCE(pol.remarks, '') AS line_remarks, v.po_status, v.line_status
                FROM v_po_line_balance v
                JOIN purchase_order_headers ph ON ph.id = v.po_id
                LEFT JOIN purchase_order_lines pol ON pol.id = v.po_line_id
                LEFT JOIN items itm ON itm.id = v.item_id
                JOIN suppliers s ON s.id = v.supplier_id
                LEFT JOIN lookups pt ON pt.id = v.po_type_id
                LEFT JOIN lookups it ON it.id = v.indent_type_id
                LEFT JOIN lookups u  ON u.id  = v.uom_id
               WHERE ${inList('v.po_id', 'h.id', PO_FROM, b)}${extraWhere}
               ORDER BY v.po_date DESC, v.po_no DESC, v.line_no`,
        params: b.params,
      };
    },
  }),

  grn: dataset({
    key: 'grn',
    title: 'Goods Receipt Notes',
    permission: 'grn.export',
    columns: [
      { key: 'grn_no', header: 'GRN No', width: 20 },
      { key: 'financial_year', header: 'Financial Year', width: 12 },
      { key: 'grn_date', header: 'Date', type: 'date', width: 12 },
      { key: 'grn_time', header: 'Time', width: 10 },
      { key: 'po_no', header: 'PO No', width: 20 },
      { key: 'po_type_name', header: 'Indent Type', width: 18 },
      { key: 'supplier_name', header: 'Supplier', width: 30 },
      { key: 'status', header: 'Status', width: 12 },
      { key: 'invoice_no', header: 'Bill No.', width: 18 },
      { key: 'invoice_date', header: 'Bill Date', type: 'date', width: 12 },
      { key: 'challan_no', header: 'Challan No', width: 16 },
      { key: 'received_by_name', header: 'Received By', width: 22 },
      { key: 'line_count', header: 'Lines', type: 'number', width: 8 },
      { key: 'total_qty', header: 'GRN Qty', type: 'number', width: 13 },
      { key: 'total_amount', header: 'Value', type: 'money', width: 16 },
      { key: 'remarks', header: 'Remarks', width: 30 },
    ],
    // QC status, PO, mode and GRN type included: the file once held every GRN.
    schema: grnListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildGrnFilter(q);
      b.addIn('g.id', q.ids);
      return {
        sql: `SELECT g.grn_no, g.financial_year, g.grn_date, g.grn_time, p.po_no, COALESCE(git.name, pit.name, pt.name) AS po_type_name,
                     s.supplier_name, g.status, g.invoice_no, g.invoice_date, g.challan_no, u.employee_name AS received_by_name,
                     COALESCE(agg.line_count, 0) AS line_count,
                     COALESCE(agg.total_qty, 0) AS total_qty,
                     COALESCE(agg.total_amount, 0) AS total_amount, g.remarks
                FROM grn_headers g
                LEFT JOIN purchase_order_headers p ON p.id = g.po_id
                JOIN suppliers s ON s.id = g.supplier_id
                LEFT JOIN lookups pt ON pt.id = p.po_type_id
                LEFT JOIN lookups pit ON pit.id = p.indent_type_id
                LEFT JOIN lookups git ON git.id = g.indent_type_id
                LEFT JOIN users u ON u.id = g.received_by_user_id
                LEFT JOIN (SELECT gl.grn_id, COUNT(*)::int AS line_count,
                                  SUM(gl.grn_qty) AS total_qty, SUM(${grnLineTotalSql('gl', 'pol')}) AS total_amount
                             FROM grn_lines gl
                             LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                            -- a line removed from its GRN (migration 147) is not counted as a line
                            WHERE gl.voided_at IS NULL
                            GROUP BY gl.grn_id) agg ON agg.grn_id = g.id
               WHERE ${inList('g.id', 'g.id', GRN_FROM, b)}
               ORDER BY g.grn_date DESC, g.grn_no DESC`,
        params: b.params,
      };
    },
  }),

  // The GRN list's download (owner, 2026-12-04): ONE ROW PER GRN ITEM, the receipt's header
  // details repeated on each row, the PO line it was received against and the indent(s) that
  // PO line came from. Every line of the receipts the list shows, or under an item-level filter
  // only that filter's lines (grnLineScope) - exactly the lines the list's tiles add up.
  'grn-lines': dataset({
    key: 'grn-lines',
    title: 'GRN Item-wise Register',
    permission: 'grn.export',
    columns: [
      { key: 'grn_no', header: 'GRN No', width: 20 },
      { key: 'financial_year', header: 'Financial Year', width: 12 },
      { key: 'grn_date', header: 'Date', type: 'date', width: 12 },
      { key: 'invoice_no', header: 'Invoice / Bill No', width: 18 },
      { key: 'invoice_date', header: 'Invoice / Bill Date', type: 'date', width: 13 },
      { key: 'challan_no', header: 'Challan No', width: 16 },
      { key: 'supplier_code', header: 'Supplier Code', width: 14 },
      { key: 'supplier_name', header: 'Supplier', width: 28 },
      { key: 'po_no', header: 'PO No', width: 20 },
      { key: 'po_financial_year', header: 'PO Financial Year', width: 12 },
      { key: 'po_date', header: 'PO Date', type: 'date', width: 12 },
      { key: 'indent_nos', header: 'Indent No', width: 24 },
      { key: 'indent_dates', header: 'Indent Date', width: 14 },
      { key: 'po_type_name', header: 'Indent Type', width: 18 },
      { key: 'line_no', header: 'GRN Line', type: 'number', width: 8 },
      { key: 'item_code', header: 'Item Code', width: 20 },
      { key: 'item_name', header: 'Item Name', width: 30 },
      { key: 'item_description', header: 'Item Description', width: 40 },
      { key: 'uom_code', header: 'Unit', width: 8 },
      { key: 'indent_qty', header: 'Indent Qty (Required)', type: 'number', width: 14 },
      { key: 'po_qty', header: 'PO Qty', type: 'number', width: 12 },
      { key: 'grn_qty', header: 'Physical GRN Qty', type: 'number', width: 14 },
      { key: 'accepted_qty', header: 'QC Accepted Qty', type: 'number', width: 14 },
      { key: 'rejected_qty', header: 'QC Rejected Qty', type: 'number', width: 14 },
      { key: 'hold_qty', header: 'QC Hold Qty', type: 'number', width: 12 },
      { key: 'rework_qty', header: 'Rework Qty', type: 'number', width: 12 },
      { key: 'pending_qc_qty', header: 'Pending QC Qty', type: 'number', width: 14 },
      { key: 'usable_qty', header: 'Usable Inward Qty', type: 'number', width: 15 },
      { key: 'pending_grn_qty', header: 'Pending PO Qty', type: 'number', width: 15 },
      { key: 'rate', header: 'Rate', type: 'money', width: 13 },
      { key: 'taxable_value', header: 'Taxable Value', type: 'money', width: 14 },
      { key: 'gst_pct', header: 'GST %', type: 'number', width: 8 },
      { key: 'gst_amount', header: 'GST Amount', type: 'money', width: 13 },
      { key: 'amount', header: 'Value', type: 'money', width: 15 },
      { key: 'grn_total_value', header: 'Total GRN Value', type: 'money', width: 16 },
      { key: 'received_by_name', header: 'Received By', width: 22 },
      { key: 'status', header: 'GRN Status', width: 12 },
      { key: 'qc_status', header: 'QC Status', width: 12 },
    ],
    schema: grnListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildGrnFilter(q);
      b.addIn('g.id', q.ids);
      const scope = grnLineScope(q, b, 'gl');
      return {
        // po_no is joined through the LINE's own po_line_id, not the header's
        // po_id - correct for a multi-PO GRN, and NULL for a Direct GRN line.
        // The indents are the PO line's own sources (po_indent_sources), aggregated per line so a
        // line fed by several indents stays one row; an indent of another FY than the PO carries
        // its FY (numbers restart every 1 April). Total GRN Value is the WHOLE receipt's value,
        // also under an item-level filter.
        sql: `SELECT g.grn_no, g.financial_year, g.grn_date, g.invoice_no, g.invoice_date, g.challan_no,
                     s.supplier_code, s.supplier_name,
                     p.po_no, p.financial_year AS po_financial_year, p.po_date,
                     src.indent_nos, src.indent_dates,
                     COALESCE(src.indent_types, pit.name, git.name, pt.name) AS po_type_name,
                     gl.line_no, gl.item_code, COALESCE(NULLIF(btrim(it.item_name), ''), gl.item_description) AS item_name, gl.item_description, u.code AS uom_code,
                     src.indent_qty, bal.po_qty, gl.grn_qty,
                     CASE
                       WHEN g.status <> 'POSTED' THEN 0
                       WHEN COALESCE(gl.qc_required, FALSE) = FALSE AND qi.id IS NULL THEN gl.grn_qty
                       WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.accepted_qty, qi.accepted_qty, 0)
                       ELSE 0
                     END AS accepted_qty,
                     CASE
                       WHEN g.status <> 'POSTED' THEN 0
                       WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.rejected_qty, qi.rejected_qty, 0)
                       WHEN qi.status = 'QC_FAILED' THEN COALESCE(NULLIF(gl.rejected_qty, 0), NULLIF(qi.rejected_qty, 0), gl.grn_qty)
                       WHEN qi.status IN ('REWORK', 'ON_HOLD') THEN COALESCE(qi.rejected_qty, 0)
                       ELSE 0
                     END AS rejected_qty,
                     CASE
                       WHEN g.status = 'POSTED' AND qi.status = 'ON_HOLD'
                       THEN CASE WHEN COALESCE(qi.hold_qty, 0) > 0 THEN qi.hold_qty ELSE GREATEST(0, gl.grn_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.rework_qty, 0)) END
                       ELSE 0
                     END AS hold_qty,
                     CASE
                       WHEN g.status = 'POSTED' AND qi.status = 'REWORK'
                       THEN CASE WHEN COALESCE(qi.rework_qty, 0) > 0 THEN qi.rework_qty ELSE GREATEST(0, gl.grn_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.hold_qty, 0)) END
                       ELSE 0
                     END AS rework_qty,
                     CASE
                       WHEN g.status = 'POSTED'
                        AND (COALESCE(gl.qc_required, FALSE) = TRUE OR qi.id IS NOT NULL)
                        AND COALESCE(qi.status, 'PENDING_QC') IN ('PENDING_QC', 'QC_IN_PROGRESS')
                       THEN gl.grn_qty
                       ELSE 0
                     END AS pending_qc_qty,
                     CASE
                       WHEN g.status <> 'POSTED' THEN 0
                       WHEN COALESCE(gl.qc_required, FALSE) = FALSE AND qi.id IS NULL THEN gl.grn_qty
                       WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.accepted_qty, qi.accepted_qty, 0)
                       ELSE 0
                     END AS usable_qty,
                     bal.open_pending_qty AS pending_grn_qty,
                     ${grnEffectiveRateSql('gl', 'pol')} AS rate,
                     ${grnLineSubtotalSql('gl', 'pol')} AS taxable_value,
                     COALESCE(pol.gst_pct, 0) AS gst_pct,
                     ${grnLineGstAmountSql('gl', 'pol')} AS gst_amount,
                     ${grnLineTotalSql('gl', 'pol')} AS amount,
                     tot.grn_total_value, rb.employee_name AS received_by_name, g.status, g.qc_status
                FROM grn_lines gl
                JOIN grn_headers g ON g.id = gl.grn_id
                JOIN suppliers s ON s.id = g.supplier_id
                LEFT JOIN items it ON it.id = gl.item_id
                LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                LEFT JOIN purchase_order_headers p ON p.id = pol.po_id
                LEFT JOIN lookups pt ON pt.id = p.po_type_id
                LEFT JOIN lookups pit ON pit.id = p.indent_type_id
                LEFT JOIN lookups git ON git.id = g.indent_type_id
                LEFT JOIN lookups u  ON u.id  = gl.uom_id
                LEFT JOIN users rb ON rb.id = g.received_by_user_id
                LEFT JOIN v_po_line_balance bal ON bal.po_line_id = gl.po_line_id
                LEFT JOIN LATERAL (
                  SELECT q.id, q.status, q.accepted_qty, q.rejected_qty, q.hold_qty, q.rework_qty
                    FROM qc_inspections q WHERE q.grn_line_id = gl.id ORDER BY q.id DESC LIMIT 1
                ) qi ON TRUE
                LEFT JOIN LATERAL ${grnLineIndentSourcesSql('gl', 'p.financial_year')} src ON TRUE
                LEFT JOIN (SELECT gl2.grn_id, SUM(${grnLineTotalSql('gl2', 'pol2')}) AS grn_total_value
                             FROM grn_lines gl2
                             LEFT JOIN purchase_order_lines pol2 ON pol2.id = gl2.po_line_id
                            GROUP BY gl2.grn_id) tot ON tot.grn_id = g.id
               WHERE ${inList('gl.grn_id', 'g.id', GRN_FROM, b)}${scope ? ` AND ${scope}` : ''}
                 -- a line removed from its GRN (migration 147) is not a receipt
                 AND gl.voided_at IS NULL
               ORDER BY g.grn_date DESC, g.grn_no DESC, gl.line_no`,
        params: b.params,
      };
    },
  }),

  /* ── Requisition (Purchase Module tab 4) ─────────────────────────────────── */
  requisitions: dataset({
    key: 'requisitions',
    title: 'Requisitions (Item-Wise)',
    permission: 'requisition.export',
    columns: [
      { key: 'requisition_no', header: 'Requisition No', width: 20 },
      { key: 'requisition_date', header: 'Date', type: 'date', width: 12 },
      { key: 'employee_name', header: 'Requester', width: 24 },
      { key: 'employee_code', header: 'Employee Code', width: 14 },
      { key: 'department_name', header: 'Department', width: 18 },
      { key: 'hod_name', header: 'HOD', width: 22 },
      { key: 'machine_name', header: 'Machine No', width: 16 },
      { key: 'cost_centre_name', header: 'Cost Centre', width: 20 },
      { key: 'line_no', header: 'Line', type: 'number', width: 7 },
      { key: 'item_code', header: 'Item Code', width: 20 },
      { key: 'item_name', header: 'Item Name', width: 32 },
      { key: 'item_description', header: 'Item Description', width: 36 },
      { key: 'item_specification', header: 'Item Specification', width: 36 },
      { key: 'requested_qty', header: 'Requested Qty', type: 'number', width: 14 },
      { key: 'uom_code', header: 'UOM', width: 8 },
      { key: 'issued_qty', header: 'Issued Qty', type: 'number', width: 14 },
      { key: 'pending_qty', header: 'Pending Qty', type: 'number', width: 14 },
      { key: 'live_stock_qty', header: 'Live Stock', type: 'number', width: 13 },
      { key: 'pending_grn_qty', header: 'Pending GRN', type: 'number', width: 13 },
      { key: 'hod_status', header: 'HOD Status', width: 14 },
      { key: 'store_status', header: 'Store Status', width: 14 },
      { key: 'line_status', header: 'Line Status', width: 16 },
      { key: 'remarks', header: 'Remarks', width: 30 },
    ],
    schema: requisitionListSchema.extend({ ids: csvIdArray }),
    build: (q, ctx) => {
      const b = buildRequisitionFilter(q, ctx.userId, ctx.requisitionDecider ?? 'NONE');
      b.addIn('h.id', q.ids);
      return {
        sql: `SELECT h.requisition_no, h.requisition_date, h.employee_name, h.employee_code,
                     h.department_name, h.hod_name, m.name AS machine_name, cc.name AS cost_centre_name,
                     l.line_no, l.item_code,
                     COALESCE(NULLIF(btrim(itm.item_name), ''), l.item_description) AS item_name,
                     l.item_description, l.item_specification,
                     v.requested_qty, u.code AS uom_code, v.issued_qty, v.pending_qty,
                     COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
                     COALESCE(pgrn.pending_grn_qty, 0) AS pending_grn_qty,
                     bal.hod_status, bal.store_status, v.line_status,
                     COALESCE(NULLIF(l.remarks, ''), h.remarks) AS remarks
                FROM requisition_lines l
                JOIN requisition_headers h ON h.id = l.requisition_id
                JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
                JOIN v_requisition_header_balance bal ON bal.requisition_id = h.id
                LEFT JOIN items itm ON itm.id = l.item_id
                ${itemPendingGrnJoin('l.item_id')}
                LEFT JOIN lookups u  ON u.id  = l.uom_id
                LEFT JOIN lookups m  ON m.id  = h.machine_id
                LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
               WHERE ${inList('h.id', 'h.id', REQUISITION_FROM, b)}
               ORDER BY h.requisition_date DESC, h.requisition_no DESC, l.line_no`,
        params: b.params,
      };
    },
  }),

  // Every line of the requisitions the requisition list shows — its Mine, HOD and Store
  // queue views included, which the file used to ignore.
  'requisition-lines': dataset({
    key: 'requisition-lines',
    title: 'Requisition Lines',
    permission: 'requisition.export',
    // Column order mirrors the business "Requisition" reference sheet exactly
    // (Sr no, Item code, Item Name, UOM, Main Group, User Name, Department,
    // Machine No, Cost Centre, Requisition Qty, Requisition Date, Requisition
    // No, HOD Name, HOD Approval Status, Issue Slip No, Issue Date, Issued
    // Qty, Remarks) — one row per item line, never one row per requisition.
    columns: [
      { key: 'item_code', header: 'Item Code', width: 20 },
      { key: 'item_description', header: 'Item Name', width: 36 },
      { key: 'uom_code', header: 'UOM', width: 8 },
      { key: 'main_group_name', header: 'Main Group', width: 18 },
      { key: 'employee_name', header: 'User Name', width: 24 },
      { key: 'department_name', header: 'Department', width: 18 },
      { key: 'machine_name', header: 'Machine No', width: 16 },
      { key: 'cost_centre_name', header: 'Cost Centre', width: 20 },
      { key: 'requested_qty', header: 'Requisition Qty', type: 'number', width: 14 },
      { key: 'requisition_date', header: 'Requisition Date', type: 'date', width: 14 },
      { key: 'requisition_no', header: 'Requisition No', width: 20 },
      { key: 'hod_name', header: 'HOD Name', width: 22 },
      { key: 'hod_status', header: 'HOD Approval Status', width: 16 },
      { key: 'last_issue_slip_no', header: 'Issue Slip No', width: 18 },
      { key: 'last_issue_date', header: 'Issue Date', type: 'date', width: 12 },
      { key: 'issued_qty', header: 'Issued Qty', type: 'number', width: 12 },
      { key: 'remarks', header: 'Remarks', width: 30 },
    ],
    schema: requisitionListSchema.extend({ ids: csvIdArray }),
    build: (q, ctx) => {
      const b = buildRequisitionFilter(q, ctx.userId, ctx.requisitionDecider ?? 'NONE');
      b.addIn('h.id', q.ids);
      return {
        sql: `SELECT l.item_code, l.item_description, u.code AS uom_code, l.main_group_name,
                     h.employee_name, h.department_name, m.name AS machine_name, cc.name AS cost_centre_name,
                     v.requested_qty, h.requisition_date, h.requisition_no, h.hod_name, bal.hod_status,
                     (SELECT i.issue_slip_no FROM requisition_issues i WHERE i.requisition_id = h.id AND i.status = 'POSTED'
                       ORDER BY i.created_at DESC LIMIT 1) AS last_issue_slip_no,
                     (SELECT MAX(i.issue_date) FROM requisition_issues i
                       WHERE i.requisition_id = h.id AND i.status = 'POSTED') AS last_issue_date,
                     v.issued_qty, l.remarks
                FROM requisition_lines l
                JOIN requisition_headers h ON h.id = l.requisition_id
                JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
                JOIN v_requisition_header_balance bal ON bal.requisition_id = h.id
                LEFT JOIN lookups u  ON u.id  = l.uom_id
                LEFT JOIN lookups m  ON m.id  = h.machine_id
                LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
               WHERE ${inList('h.id', 'h.id', REQUISITION_FROM, b)}
               ORDER BY h.requisition_date DESC, h.requisition_no DESC, l.line_no`,
        params: b.params,
      };
    },
  }),

  users: dataset({
    key: 'users',
    title: 'User Master',
    permission: 'user.export',
    columns: [
      { key: 'user_id', header: 'User ID', width: 10 },
      { key: 'employee_id', header: 'Employee ID', width: 14 },
      { key: 'employee_name', header: 'Employee Name / Username', width: 28 },
      { key: 'department_name', header: 'Department', width: 20 },
      { key: 'designation', header: 'Designation', width: 26 },
      { key: 'roles', header: 'Role / Access Level', width: 30 },
      { key: 'account_status', header: 'Account Status', width: 14 },
      { key: 'password_status', header: 'Password Status', width: 22 },
      { key: 'last_login_at', header: 'Last Sign-in', type: 'datetime', width: 20 },
      { key: 'last_password_updated', header: 'Password Updated At', type: 'datetime', width: 20 },
      { key: 'email', header: 'Email', width: 28 },
      { key: 'mobile_no', header: 'Mobile No.', width: 16 },
    ],
    schema: userListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildUserFilter(q);
      b.addIn('u.id', q.ids);
      return {
        sql: `SELECT u.id AS user_id, u.employee_id, u.employee_name, d.name AS department_name,
                     u.designation,
                     (SELECT string_agg(r.name, ', ' ORDER BY r.name)
                        FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                       WHERE ur.user_id = u.id) AS roles,
                     CASE WHEN u.is_active THEN 'ACTIVE' ELSE 'INACTIVE' END AS account_status,
                     CASE WHEN u.must_change_password THEN 'MUST_CHANGE' ELSE 'ACTIVE / CHANGED' END AS password_status,
                     u.last_login_at,
                     COALESCE(u.password_changed_at, u.updated_at) AS last_password_updated,
                     u.email, u.mobile_no
                FROM users u
                LEFT JOIN lookups d ON d.id = u.department_id
               WHERE ${inList('u.id', 'u.id', USER_FROM, b)}
               ORDER BY u.employee_name`,
        params: b.params,
      };
    },
  }),

  audit: dataset({
    key: 'audit',
    title: 'Audit Log',
    permission: 'audit.export',
    columns: [
      { key: 'created_at', header: 'Timestamp', type: 'datetime', width: 22 },
      { key: 'actor_employee_id', header: 'Employee ID', width: 14 },
      { key: 'actor_name', header: 'User', width: 24 },
      { key: 'actor_roles', header: 'Role (at the time)', width: 22 },
      { key: 'actor_department', header: 'Department (at the time)', width: 20 },
      { key: 'action', header: 'Action', width: 18 },
      { key: 'entity', header: 'Entity', width: 20 },
      { key: 'entity_label', header: 'Record', width: 28 },
      { key: 'source', header: 'Source', width: 14 },
      { key: 'result', header: 'Result', width: 12 },
      { key: 'message', header: 'Message', width: 44 },
      { key: 'ip_address', header: 'IP Address', width: 16 },
      { key: 'old_value', header: 'Old Value', width: 60 },
      { key: 'new_value', header: 'New Value', width: 60 },
    ],
    // Action, entity, record, user, source and result included (entity=grn: 44 on screen,
    // 1,430 in the file); no silent 50,000-row cut either — the route refuses instead.
    schema: auditListSchema.extend({ ids: csvIdArray }),
    build: (q) => {
      const b = buildAuditFilter(q);
      b.addIn('a.id', q.ids);
      return {
        // Old / New Value: the row's before / after snapshot as JSON text, cut at 30,000 characters
        // (an Excel cell holds 32,767); the full snapshot stays in the Audit Log's detail view.
        sql: `SELECT a.created_at, a.actor_employee_id, a.actor_name, a.actor_roles, a.actor_department, a.action, a.entity,
                     a.entity_label, a.source, a.result, a.message, a.ip_address,
                     left(a.before_data::text, 30000) AS old_value, left(a.after_data::text, 30000) AS new_value
                FROM audit_logs a
               WHERE ${inList('a.id', 'a.id', AUDIT_FROM, b)}
               ORDER BY a.created_at DESC, a.id DESC`,
        params: b.params,
      };
    },
  }),
};

export const DATASET_KEYS = Object.keys(DATASETS);
