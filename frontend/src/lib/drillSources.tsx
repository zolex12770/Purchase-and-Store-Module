/**
 * p9: the record sources behind every premium card and chart.
 *
 * A source names ONE existing list endpoint with fixed filters, the columns the popup
 * shows, and the screen a row opens. The popup (components/premium/DrillDialog.tsx)
 * pages, searches and sorts through the same endpoint, so the records it lists are
 * exactly the records the card counted: a card's number is the endpoint's own total.
 * Nothing here computes or invents a figure.
 */
import type { ReactNode } from 'react';
import { Badge, StatusBadge } from '../components/ui';
import { formatDate, money, qty } from './format';
import { qs } from './api';

export interface DrillColumn<T> {
  key: string;
  label: string;
  render: (r: T) => ReactNode;
  align?: 'right' | 'center';
  /** Server sort key (paged sources); the column header sorts by it. */
  sortKey?: string;
  /** Client sort value (fetch-all sources). */
  sortValue?: (r: T) => string | number;
  /** Text this column contributes to the client-side search (fetch-all sources). */
  text?: (r: T) => string;
}

export interface DrillFilterOption { value: string; label: string }

export interface DrillSource<T = any> {
  key: string;
  title: string;
  subtitle?: string;
  /** `paged`: the endpoint pages (meta.total); `all`: it returns every row (bounded) and the popup pages them itself. */
  kind: 'paged' | 'all';
  path: string;
  params: Record<string, unknown>;
  columns: DrillColumn<T>[];
  rowKey: (r: T) => string | number;
  /** The screen a row opens, with the record in its detail view. */
  to: (r: T) => string | null;
  /** The endpoint takes `search` (paged sources). */
  serverSearch?: boolean;
  /** Optional quick filter (chips): which query parameter, and its values. */
  quickFilter?: { param: string; label: string; options: DrillFilterOption[] };
  /** "Open the full list" target. */
  listLink?: string;
  /** Page-size parameter name and the largest page the endpoint accepts. */
  pageSizeParam?: 'pageSize' | 'limit';
  maxPageSize?: number;
  /** For `all` sources whose endpoint caps the rows: the cap (the popup says so). */
  cap?: number;
  /**
   * For `all` sources: the react-query key of a screen that fetches the very same rows (its
   * cached value is the row array), so the card, the popup and that screen share one request.
   */
  queryKey?: readonly unknown[];
  defaultSort?: { key: string; dir: 'asc' | 'desc' };
}

const str = (v: unknown): string => (v == null ? '' : String(v));
const cell = (v: unknown): ReactNode => (v == null || v === '' ? <span className="cell-faint">—</span> : String(v));
const code = (v: unknown): ReactNode => <span className="cell-code">{str(v) || '—'}</span>;
const status = (s: unknown): ReactNode => <StatusBadge status={str(s)} />;
const date = (d: unknown): ReactNode => (d ? formatDate(String(d)) : <span className="cell-faint">—</span>);

/* ── Indents (headers) ─────────────────────────────────────────────────── */

export interface IndentRow {
  id: number; indent_no: string; indent_date: string; status: string; indent_type_name: string | null;
  department_name: string | null; requester_display?: string | null; requested_by_name: string | null;
  line_count: number; total_pending_qty: string; total_estimated_value: string; age_days: number;
}
export function indentSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<IndentRow>> = {}): DrillSource<IndentRow> {
  return {
    key: `indents:${JSON.stringify(params)}`, title, kind: 'paged', path: '/indents', params, serverSearch: true,
    rowKey: (r) => r.id, to: (r) => `/indents/${r.id}`, listLink: '/indents', defaultSort: { key: 'indentDate', dir: 'desc' },
    columns: [
      { key: 'no', label: 'Indent No', render: (r) => code(r.indent_no), sortKey: 'indentNo' },
      { key: 'date', label: 'Date', render: (r) => date(r.indent_date), sortKey: 'indentDate' },
      { key: 'status', label: 'Status', render: (r) => status(r.status), sortKey: 'status' },
      { key: 'type', label: 'Indent Type', render: (r) => cell(r.indent_type_name) },
      { key: 'dept', label: 'Department', render: (r) => cell(r.department_name) },
      { key: 'by', label: 'Requested By', render: (r) => cell(r.requester_display ?? r.requested_by_name) },
      { key: 'lines', label: 'Lines', render: (r) => r.line_count, align: 'right' },
      { key: 'pending', label: 'Pending Qty', render: (r) => qty(r.total_pending_qty), align: 'right' },
      { key: 'value', label: 'Est. Value', render: (r) => money(r.total_estimated_value), align: 'right', sortKey: 'totalValue' },
      { key: 'age', label: 'Age (days)', render: (r) => r.age_days, align: 'right' },
    ],
    ...opts,
  };
}

/* ── Indent lines (HOD approval / pending for PO) ──────────────────────── */

export interface IndentLineRow {
  indent_line_id: number; indent_id: number; indent_no: string; indent_date: string; line_no: number;
  item_code: string; item_description: string; uom_code: string | null; department_name: string | null;
  indent_type_name: string | null; required_by_date: string | null; indent_qty: string; approved_qty: string;
  pending_po_qty: string; approval_state: string; order_status: string; overdue: boolean; age_days: number;
  requester_name: string | null; raised_by_name: string | null;
}
export function indentLineSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<IndentLineRow>> = {}): DrillSource<IndentLineRow> {
  return {
    key: `indent-lines:${JSON.stringify(params)}`, title, kind: 'paged', path: '/indents/pending-lines', params, serverSearch: true,
    rowKey: (r) => r.indent_line_id, to: (r) => `/indents/${r.indent_id}`, maxPageSize: 500,
    listLink: '/indents/pending-lines',
    columns: [
      { key: 'no', label: 'Indent No', render: (r) => code(r.indent_no) },
      { key: 'date', label: 'Date', render: (r) => date(r.indent_date) },
      { key: 'item', label: 'Item', render: (r) => <span><span className="cell-code">{r.item_code}</span> <span className="cell-muted">{r.item_description}</span></span> },
      { key: 'dept', label: 'Department', render: (r) => cell(r.department_name) },
      { key: 'by', label: 'Requested By', render: (r) => cell(r.requester_name ?? r.raised_by_name) },
      { key: 'approval', label: 'Approval', render: (r) => status(r.approval_state) },
      { key: 'order', label: 'Order Status', render: (r) => status(r.order_status) },
      { key: 'qty', label: 'Indent Qty', render: (r) => `${qty(r.indent_qty)} ${r.uom_code ?? ''}`, align: 'right' },
      { key: 'pending', label: 'Pending for PO', render: (r) => qty(r.pending_po_qty), align: 'right' },
      { key: 'need', label: 'Required By', render: (r) => <span style={r.overdue ? { color: 'var(--tone-danger-fg)', fontWeight: 600 } : undefined}>{r.required_by_date ? formatDate(r.required_by_date) : '—'}</span> },
    ],
    ...opts,
  };
}

/* ── Purchase orders ───────────────────────────────────────────────────── */

export interface PoRow {
  id: number; po_no: string; po_date: string; status: string; supplier_name: string; po_type_name: string | null;
  delivery_date: string | null; line_count: number; total_amount: string; pending_amount: string; total_pending_qty: string;
  grn_count: number; age_days: number; created_by_name: string | null;
}
export function poSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<PoRow>> = {}): DrillSource<PoRow> {
  return {
    key: `po:${JSON.stringify(params)}`, title, kind: 'paged', path: '/purchase-orders', params, serverSearch: true,
    rowKey: (r) => r.id, to: (r) => `/purchase-orders/${r.id}`, listLink: '/purchase-orders', defaultSort: { key: 'poDate', dir: 'desc' },
    columns: [
      { key: 'no', label: 'PO No', render: (r) => code(r.po_no), sortKey: 'poNo' },
      { key: 'date', label: 'PO Date', render: (r) => date(r.po_date), sortKey: 'poDate' },
      { key: 'status', label: 'Status', render: (r) => status(r.status), sortKey: 'status' },
      { key: 'supplier', label: 'Supplier', render: (r) => cell(r.supplier_name), sortKey: 'supplier' },
      { key: 'type', label: 'Type', render: (r) => cell(r.po_type_name) },
      { key: 'due', label: 'Delivery', render: (r) => date(r.delivery_date) },
      { key: 'value', label: 'PO Value', render: (r) => money(r.total_amount), align: 'right', sortKey: 'totalAmount' },
      { key: 'pending', label: 'Pending Value', render: (r) => money(r.pending_amount), align: 'right', sortKey: 'pendingAmount' },
      { key: 'grns', label: 'GRNs', render: (r) => r.grn_count, align: 'right' },
      { key: 'age', label: 'Age (days)', render: (r) => r.age_days, align: 'right' },
    ],
    ...opts,
  };
}

/* ── PO lines waiting for material (Pending GRN) ───────────────────────── */

export interface ReceiptLineRow {
  po_line_id: number; po_id: number; po_no: string; po_date: string; supplier_name: string; item_code: string;
  item_description: string; uom_code: string | null; po_qty: string; received_qty: string; pending_grn_qty: string;
  amount: string; line_status: string; indent_no: string | null; age_days: number;
}
export function receiptLineSource(title: string, params: Record<string, unknown> = {}): DrillSource<ReceiptLineRow> {
  const full = { view: 'pending', limit: 500, ...params };
  return {
    key: `grn-po-items:${JSON.stringify(params)}`, title, kind: 'all', path: '/grn/po-items',
    params: full, cap: 500,
    // The Pending Receipt list's own query (pages/grn/GrnPending.tsx): one request for all three.
    queryKey: ['grn-po-items-pending', qs(full)],
    subtitle: 'Every purchase-order line still waiting for material. Open a PO to receive it.',
    rowKey: (r) => r.po_line_id, to: (r) => `/purchase-orders/${r.po_id}`, listLink: '/grn/pending',
    defaultSort: { key: 'age', dir: 'desc' },
    columns: [
      { key: 'po', label: 'PO No', render: (r) => code(r.po_no), sortValue: (r) => r.po_no, text: (r) => r.po_no },
      { key: 'date', label: 'PO Date', render: (r) => date(r.po_date), sortValue: (r) => r.po_date },
      { key: 'supplier', label: 'Supplier', render: (r) => cell(r.supplier_name), sortValue: (r) => r.supplier_name, text: (r) => r.supplier_name },
      { key: 'item', label: 'Item', render: (r) => <span><span className="cell-code">{r.item_code}</span> <span className="cell-muted">{r.item_description}</span></span>, sortValue: (r) => r.item_code, text: (r) => `${r.item_code} ${r.item_description}` },
      { key: 'indent', label: 'Indent', render: (r) => cell(r.indent_no), text: (r) => str(r.indent_no) },
      { key: 'ordered', label: 'Ordered', render: (r) => qty(r.po_qty), align: 'right', sortValue: (r) => Number(r.po_qty) },
      { key: 'received', label: 'Received', render: (r) => qty(r.received_qty), align: 'right', sortValue: (r) => Number(r.received_qty) },
      { key: 'pending', label: 'Pending', render: (r) => <b>{qty(r.pending_grn_qty)} {r.uom_code ?? ''}</b>, align: 'right', sortValue: (r) => Number(r.pending_grn_qty) },
      { key: 'age', label: 'Age (days)', render: (r) => r.age_days, align: 'right', sortValue: (r) => r.age_days },
    ],
  };
}

/* ── GRNs ──────────────────────────────────────────────────────────────── */

export interface GrnRow {
  id: number; grn_no: string; grn_date: string; status: string; supplier_name: string; po_no: string | null;
  po_numbers: string | null; invoice_no: string | null; received_by_name: string | null; line_count: number | null;
  total_qty: string | null; total_amount: string | null;
}
export function grnSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<GrnRow>> = {}): DrillSource<GrnRow> {
  return {
    key: `grn:${JSON.stringify(params)}`, title, kind: 'paged', path: '/grn', params, serverSearch: true,
    rowKey: (r) => r.id, to: (r) => `/grn/${r.id}`, listLink: '/grn', defaultSort: { key: 'grnDate', dir: 'desc' },
    columns: [
      { key: 'no', label: 'GRN No', render: (r) => code(r.grn_no), sortKey: 'grnNo' },
      { key: 'date', label: 'GRN Date', render: (r) => date(r.grn_date), sortKey: 'grnDate' },
      { key: 'status', label: 'Status', render: (r) => status(r.status), sortKey: 'status' },
      { key: 'supplier', label: 'Supplier', render: (r) => cell(r.supplier_name), sortKey: 'supplier' },
      { key: 'po', label: 'PO', render: (r) => cell(r.po_numbers ?? r.po_no), sortKey: 'poNo' },
      { key: 'invoice', label: 'Invoice', render: (r) => cell(r.invoice_no), sortKey: 'invoiceNo' },
      { key: 'by', label: 'Received By', render: (r) => cell(r.received_by_name) },
      { key: 'qty', label: 'Qty', render: (r) => qty(r.total_qty ?? 0), align: 'right' },
      { key: 'value', label: 'Value', render: (r) => money(r.total_amount ?? 0), align: 'right' },
    ],
    ...opts,
  };
}

/* ── Quality control ───────────────────────────────────────────────────── */

export interface QcRow {
  id: number; grn_id: number; grn_no: string; item_code: string; item_name: string; supplier_name: string;
  received_qty: string; accepted_qty: string; rejected_qty: string; uom_code: string; status: string;
  inspector_name: string | null; inspection_date: string | null; created_at: string; rejection_reason: string | null;
}
export function qcSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<QcRow>> = {}): DrillSource<QcRow> {
  return {
    key: `qc:${JSON.stringify(params)}`, title, kind: 'paged', path: '/qc/inspections', params, serverSearch: true,
    rowKey: (r) => r.id, to: (r) => `/grn/${r.grn_id}`, listLink: '/qc', defaultSort: { key: 'createdAt', dir: 'desc' },
    subtitle: 'Open a row to see its goods receipt; the decision is taken on Quality Control.',
    columns: [
      { key: 'grn', label: 'GRN No', render: (r) => code(r.grn_no), sortKey: 'grnNo' },
      { key: 'item', label: 'Item', render: (r) => <span><span className="cell-code">{r.item_code}</span> <span className="cell-muted">{r.item_name}</span></span>, sortKey: 'itemCode' },
      { key: 'supplier', label: 'Supplier', render: (r) => cell(r.supplier_name), sortKey: 'supplierName' },
      { key: 'status', label: 'Status', render: (r) => status(r.status), sortKey: 'status' },
      { key: 'received', label: 'Received', render: (r) => `${qty(r.received_qty)} ${r.uom_code ?? ''}`, align: 'right', sortKey: 'receivedQty' },
      { key: 'accepted', label: 'Accepted', render: (r) => qty(r.accepted_qty), align: 'right', sortKey: 'acceptedQty' },
      { key: 'rejected', label: 'Rejected', render: (r) => <span style={Number(r.rejected_qty) > 0 ? { color: 'var(--tone-danger-fg)', fontWeight: 700 } : undefined}>{qty(r.rejected_qty)}</span>, align: 'right' },
      { key: 'by', label: 'Inspector', render: (r) => cell(r.inspector_name) },
      { key: 'date', label: 'Created', render: (r) => date(r.created_at), sortKey: 'createdAt' },
    ],
    ...opts,
  };
}

/* ── Requisitions ──────────────────────────────────────────────────────── */

export interface RequisitionRow {
  id: number; requisition_no: string; requisition_date: string; status: string; hod_status: string; store_status: string;
  employee_name: string; department_name: string | null; hod_name: string | null; line_count: number;
  first_item_description: string | null; total_requested_qty: string; total_issued_qty: string; total_pending_qty: string; age_days: number;
}
export function requisitionSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<RequisitionRow>> = {}): DrillSource<RequisitionRow> {
  return {
    key: `req:${JSON.stringify(params)}`, title, kind: 'paged', path: '/requisitions', params, serverSearch: true,
    rowKey: (r) => r.id, to: (r) => `/requisitions/${r.id}`, listLink: '/requisitions', defaultSort: { key: 'requisitionDate', dir: 'desc' },
    columns: [
      { key: 'no', label: 'Requisition No', render: (r) => code(r.requisition_no), sortKey: 'requisitionNo' },
      { key: 'date', label: 'Date', render: (r) => date(r.requisition_date), sortKey: 'requisitionDate' },
      { key: 'status', label: 'Status', render: (r) => status(r.status), sortKey: 'status' },
      { key: 'emp', label: 'Employee', render: (r) => cell(r.employee_name) },
      { key: 'dept', label: 'Department', render: (r) => cell(r.department_name) },
      { key: 'hod', label: 'HOD', render: (r) => cell(r.hod_name) },
      { key: 'item', label: 'First Item', render: (r) => <span className="cell-muted">{r.first_item_description ?? '—'}{r.line_count > 1 ? ` +${r.line_count - 1}` : ''}</span> },
      { key: 'req', label: 'Requested', render: (r) => qty(r.total_requested_qty), align: 'right' },
      { key: 'issued', label: 'Issued', render: (r) => qty(r.total_issued_qty), align: 'right' },
      { key: 'pending', label: 'Pending', render: (r) => qty(r.total_pending_qty), align: 'right' },
      { key: 'age', label: 'Age (days)', render: (r) => r.age_days, align: 'right' },
    ],
    ...opts,
  };
}

/* ── Inventory ─────────────────────────────────────────────────────────── */

export interface StockRow {
  item_id: number; item_code: string; item_description: string; category: string; uom_code: string;
  live_stock_qty: string; available_stock_qty: string; reorder_level: string; min_stock: string;
  stock_valuation: string; stock_status: string; department_name: string;
}
export function stockSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<StockRow>> = {}): DrillSource<StockRow> {
  return {
    key: `stock:${JSON.stringify(params)}`, title, kind: 'paged', path: '/inventory/stock', params, serverSearch: true,
    rowKey: (r) => r.item_id, to: (r) => `/masters/items/${r.item_id}`, listLink: '/inventory?tab=stock',
    columns: [
      { key: 'code', label: 'Item Code', render: (r) => code(r.item_code) },
      { key: 'desc', label: 'Description', render: (r) => <span className="cell-muted">{r.item_description}</span> },
      { key: 'cat', label: 'Category', render: (r) => cell(r.category) },
      { key: 'status', label: 'Stock Status', render: (r) => <StockStatus s={r.stock_status} /> },
      { key: 'live', label: 'Live Stock', render: (r) => <b>{qty(r.live_stock_qty)} {r.uom_code}</b>, align: 'right' },
      { key: 'avail', label: 'Available', render: (r) => qty(r.available_stock_qty), align: 'right' },
      { key: 'reorder', label: 'Reorder Level', render: (r) => qty(r.reorder_level), align: 'right' },
      { key: 'min', label: 'Min Stock', render: (r) => qty(r.min_stock), align: 'right' },
      { key: 'value', label: 'Valuation', render: (r) => money(r.stock_valuation), align: 'right' },
    ],
    ...opts,
  };
}

function StockStatus({ s }: { s: string }) {
  const tone = s === 'CRITICAL' ? 'danger' : s === 'BELOW_REORDER' ? 'pending' : s === 'EXCESS' ? 'info' : 'success';
  const label = s === 'BELOW_REORDER' ? 'Below reorder' : s === 'CRITICAL' ? 'Critical' : s === 'EXCESS' ? 'Excess' : 'Normal';
  return <Badge tone={tone}>{label}</Badge>;
}

export interface LedgerRow {
  id: number; item_id: number; item_code: string; item_description: string; category: string; uom_code: string;
  txn_type: string; reference_type: string; reference_id: number; reference_no: string; inward_qty: string;
  outward_qty: string; balance_qty: string; txn_date: string; created_by_name: string;
}
/** A movement opens its document when the ledger names one the ERP can open, else its item. */
export function ledgerRoute(r: LedgerRow): string {
  if (r.reference_type === 'GRN' && r.reference_id) return `/grn/${r.reference_id}`;
  if (r.reference_type === 'REQUISITION' && r.reference_id) return `/requisitions/${r.reference_id}`;
  return `/masters/items/${r.item_id}`;
}
export function ledgerSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<LedgerRow>> = {}): DrillSource<LedgerRow> {
  return {
    key: `ledger:${JSON.stringify(params)}`, title, kind: 'paged', path: '/inventory/ledger', params, serverSearch: true,
    rowKey: (r) => r.id, to: ledgerRoute, listLink: '/inventory?tab=ledger',
    columns: [
      { key: 'date', label: 'Date', render: (r) => date(r.txn_date) },
      { key: 'code', label: 'Item', render: (r) => <span><span className="cell-code">{r.item_code}</span> <span className="cell-muted">{r.item_description}</span></span> },
      { key: 'type', label: 'Movement', render: (r) => cell(String(r.txn_type ?? '').replace(/_/g, ' ').toLowerCase()) },
      { key: 'ref', label: 'Reference', render: (r) => <span>{cell(r.reference_no)} <span className="cell-faint">{String(r.reference_type ?? '').replace(/_/g, ' ').toLowerCase()}</span></span> },
      { key: 'in', label: 'Inward', render: (r) => (Number(r.inward_qty) ? <b style={{ color: 'var(--value-positive)' }}>{qty(r.inward_qty)}</b> : '—'), align: 'right' },
      { key: 'out', label: 'Outward', render: (r) => (Number(r.outward_qty) ? <b style={{ color: 'var(--accent-text)' }}>{qty(r.outward_qty)}</b> : '—'), align: 'right' },
      { key: 'bal', label: 'Balance', render: (r) => `${qty(r.balance_qty)} ${r.uom_code ?? ''}`, align: 'right' },
      { key: 'by', label: 'By', render: (r) => cell(r.created_by_name) },
    ],
    ...opts,
  };
}

export interface DirectIssueRow {
  id: number; issue_no: string; issue_date: string; recipient_name: string; department_name: string;
  purpose: string; total_qty: string; item_count: number; created_by_name: string; status?: string;
}
export function directIssueSource(title: string, params: Record<string, unknown>, opts: Partial<DrillSource<DirectIssueRow>> = {}): DrillSource<DirectIssueRow> {
  return {
    key: `direct-issue:${JSON.stringify(params)}`, title, kind: 'paged', path: '/inventory/direct-issues', params, serverSearch: true,
    rowKey: (r) => r.id, to: () => '/inventory/direct-issue', listLink: '/inventory/direct-issue',
    columns: [
      { key: 'no', label: 'Issue No', render: (r) => code(r.issue_no) },
      { key: 'date', label: 'Date', render: (r) => date(r.issue_date) },
      { key: 'to', label: 'Issued To', render: (r) => cell(r.recipient_name) },
      { key: 'dept', label: 'Department', render: (r) => cell(r.department_name) },
      { key: 'purpose', label: 'Purpose', render: (r) => cell(r.purpose) },
      { key: 'items', label: 'Items', render: (r) => r.item_count, align: 'right' },
      { key: 'qty', label: 'Quantity', render: (r) => qty(r.total_qty), align: 'right' },
      { key: 'status', label: 'Status', render: (r) => status(r.status ?? 'ISSUED') },
    ],
    ...opts,
  };
}
