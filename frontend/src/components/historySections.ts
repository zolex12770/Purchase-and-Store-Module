/**
 * Item history sections (Release 1, WP-UI1): how each section the server sends is drawn.
 *
 * The server (`GET /items/:id/history?context=...`) decides WHICH sections a context
 * shows; this registry only knows how to draw each one. Each row is keyed on its own line
 * id - the old PO table keyed on po_id, and an order holding the item on two lines made
 * React reuse one row for both.
 *
 * Pure (no React), so the registry is unit-tested in the node test environment.
 */
import { formatDate, money, qty, text } from '../lib/format';

export type HistoryContext = 'indent' | 'po' | 'grn' | 'requisition' | 'direct_issue';
export type HistorySectionKey =
  | 'indent' | 'po' | 'grn' | 'qc' | 'requisition' | 'issue' | 'stock' | 'movement' | 'receipt';
export type HistoryRow = Record<string, unknown>;

export interface HistorySection {
  key: string;
  title: string;
  total: number;
  rows: HistoryRow[];
  note?: string;
}

export interface HistorySummaryItem {
  key: string;
  label: string;
  value: string | null;
  unit: 'qty' | 'money' | 'date' | 'count';
}

export interface ItemHistoryResponse {
  item: {
    id: number; item_code: string; item_description: string; item_specification: string;
    uom_code: string | null; main_group_name: string | null; inventory_category: string | null;
    live_stock_qty: string;
  };
  context: HistoryContext;
  limit: number;
  hideAlignment: boolean;
  summary: HistorySummaryItem[];
  sections: HistorySection[];
}

/**
 * How a cell is drawn. `status` and `movement` are drawn as badges by the modal; the
 * others are plain text from `cellText`.
 */
export type CellKind = 'date' | 'code' | 'qty' | 'pending' | 'money' | 'text' | 'wrap' | 'status' | 'movement' | 'yesno';

export interface HistoryColumn {
  key: string;
  label: string;
  kind: CellKind;
  /** Read the value; defaults to row[key]. */
  get?: (row: HistoryRow) => unknown;
}

export interface SectionRenderer {
  columns: HistoryColumn[];
  rowKey: (row: HistoryRow) => string;
}

const id = (prefix: string, field: string) => (row: HistoryRow) => `${prefix}-${String(row[field])}`;

export const HISTORY_SECTIONS: Record<HistorySectionKey, SectionRenderer> = {
  indent: {
    rowKey: id('indent-line', 'indent_line_id'),
    columns: [
      { key: 'indent_date', label: 'Date', kind: 'date' },
      { key: 'indent_no', label: 'Indent no', kind: 'code' },
      { key: 'indent_type_name', label: 'Indent type', kind: 'text' },
      { key: 'indent_qty', label: 'Qty', kind: 'qty' },
      { key: 'ordered_qty', label: 'Ordered', kind: 'qty' },
      { key: 'pending_qty', label: 'Pending', kind: 'pending' },
      { key: 'indent_status', label: 'Status', kind: 'status' },
    ],
  },
  po: {
    rowKey: id('po-line', 'po_line_id'),
    columns: [
      { key: 'po_date', label: 'Date', kind: 'date' },
      { key: 'po_no', label: 'PO no', kind: 'code' },
      { key: 'supplier_name', label: 'Supplier', kind: 'wrap' },
      { key: 'po_qty', label: 'PO qty', kind: 'qty' },
      { key: 'final_rate', label: 'Rate', kind: 'money' },
      { key: 'received_qty', label: 'Received', kind: 'qty' },
      // The 'Pending GRN qty' rule: a draft, a short-closed order and a closed line show 0.
      { key: 'open_pending_qty', label: 'Pending', kind: 'pending' },
      { key: 'po_status', label: 'Status', kind: 'status' },
    ],
  },
  grn: {
    rowKey: id('grn-line', 'grn_line_id'),
    columns: [
      { key: 'grn_date', label: 'Date', kind: 'date' },
      { key: 'grn_no', label: 'GRN no', kind: 'code' },
      // A store-sheet receipt has no PO line: shown as '—', never dropped.
      { key: 'po_no', label: 'PO no', kind: 'code' },
      { key: 'supplier_name', label: 'Supplier', kind: 'wrap' },
      { key: 'grn_qty', label: 'GRN qty', kind: 'qty' },
      { key: 'accepted_qty', label: 'Accepted', kind: 'qty' },
      { key: 'rejected_qty', label: 'Rejected', kind: 'qty' },
      { key: 'batch_no', label: 'Batch', kind: 'text' },
      { key: 'receipt_location', label: 'Location', kind: 'text' },
      { key: 'mln_no', label: 'MLN', kind: 'code' },
      { key: 'grn_status', label: 'Status', kind: 'status' },
    ],
  },
  qc: {
    rowKey: id('qc-line', 'grn_line_id'),
    columns: [
      { key: 'grn_date', label: 'Date', kind: 'date' },
      { key: 'grn_no', label: 'GRN no', kind: 'code' },
      { key: 'qc_required', label: 'QC required', kind: 'yesno' },
      { key: 'grn_qc_status', label: 'GRN QC', kind: 'status' },
      { key: 'inspection_status', label: 'Inspection', kind: 'status' },
      { key: 'grn_qty', label: 'Received', kind: 'qty' },
      { key: 'accepted_qty', label: 'Accepted', kind: 'qty' },
      { key: 'rejected_qty', label: 'Rejected', kind: 'qty' },
      { key: 'inspector_name', label: 'Inspector', kind: 'text' },
      { key: 'rejection_reason', label: 'Reason', kind: 'wrap' },
    ],
  },
  requisition: {
    rowKey: id('requisition-line', 'requisition_line_id'),
    columns: [
      { key: 'requisition_date', label: 'Date', kind: 'date' },
      { key: 'requisition_no', label: 'Requisition no', kind: 'code' },
      { key: 'requested_qty', label: 'Requested', kind: 'qty' },
      { key: 'approved_qty', label: 'Approved', kind: 'qty' },
      { key: 'issued_qty', label: 'Issued', kind: 'qty' },
      { key: 'pending_qty', label: 'Pending', kind: 'pending' },
      { key: 'department_name', label: 'Department', kind: 'text' },
      { key: 'hod_status', label: 'HOD', kind: 'status' },
      { key: 'store_status', label: 'Store', kind: 'status' },
    ],
  },
  issue: {
    rowKey: (row) => `issue-${String(row.row_key)}`,
    columns: [
      { key: 'issue_date', label: 'Date', kind: 'date' },
      { key: 'issue_kind', label: 'Issued by way of', kind: 'text', get: (r) => (r.issue_kind === 'DIRECT' ? 'Direct issue' : 'Requisition') },
      { key: 'issue_no', label: 'Issue no', kind: 'code' },
      { key: 'reference_no', label: 'Requisition no', kind: 'code' },
      { key: 'issue_qty', label: 'Issued qty', kind: 'qty' },
      { key: 'recipient_name', label: 'Issued to', kind: 'text' },
      { key: 'issued_by_name', label: 'Issued by', kind: 'text' },
    ],
  },
  stock: {
    rowKey: id('mln', 'mlnId'),
    columns: [
      { key: 'mlnNo', label: 'MLN', kind: 'code' },
      { key: 'grnNo', label: 'GRN no', kind: 'code' },
      { key: 'grnDate', label: 'GRN date', kind: 'date' },
      { key: 'batchNo', label: 'Batch', kind: 'text' },
      { key: 'location', label: 'Location', kind: 'text' },
      { key: 'originalQty', label: 'Received', kind: 'qty' },
      { key: 'alreadyIssuedQty', label: 'Issued', kind: 'qty' },
      { key: 'availableQty', label: 'Available', kind: 'qty' },
      { key: 'qcStatus', label: 'QC', kind: 'status' },
    ],
  },
  movement: {
    rowKey: id('ledger', 'ledger_id'),
    columns: [
      { key: 'txn_date', label: 'Date', kind: 'date' },
      { key: 'txn_type', label: 'Movement', kind: 'movement' },
      { key: 'reference_no', label: 'Reference', kind: 'code' },
      { key: 'mln_no', label: 'MLN', kind: 'code' },
      { key: 'inward_qty', label: 'In', kind: 'qty' },
      { key: 'outward_qty', label: 'Out', kind: 'qty' },
      { key: 'balance_qty', label: 'Balance', kind: 'qty' },
      { key: 'created_by_name', label: 'By', kind: 'text' },
    ],
  },
  receipt: {
    rowKey: id('receipt-mln', 'mln_id'),
    columns: [
      { key: 'mln_no', label: 'MLN', kind: 'code' },
      { key: 'grn_no', label: 'GRN no', kind: 'code' },
      { key: 'grn_date', label: 'GRN date', kind: 'date' },
      { key: 'qty', label: 'Qty', kind: 'qty' },
      { key: 'invoice_qty', label: 'Invoice qty', kind: 'qty' },
      { key: 'batch_no', label: 'Batch', kind: 'text' },
      { key: 'location', label: 'Location', kind: 'text' },
      { key: 'print_count', label: 'Labels printed', kind: 'text' },
    ],
  },
};

/** The sections each context can show, in order (the server's list; gates may drop some). */
export const CONTEXT_SECTIONS: Record<HistoryContext, HistorySectionKey[]> = {
  indent: ['indent'],
  po: ['indent', 'po', 'grn', 'qc', 'requisition', 'issue', 'stock', 'movement'],
  grn: ['po', 'grn', 'qc', 'receipt'],
  requisition: ['requisition', 'issue'],
  direct_issue: ['stock', 'issue'],
};

export const CONTEXT_TITLES: Record<HistoryContext, string> = {
  indent: 'Indent history',
  po: 'Complete item history',
  grn: 'Receipt history',
  requisition: 'Requisition and issue history',
  direct_issue: 'Stock lots and issue history',
};

export const isKnownSection = (key: string): key is HistorySectionKey =>
  Object.prototype.hasOwnProperty.call(HISTORY_SECTIONS, key);

/** A missing value reads '—', never 0 (a 0 would claim a quantity nobody recorded). */
export const MISSING = '—';

const isMissing = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

/** The plain text of a cell. Badge kinds (status, movement) return their raw code. */
export function cellText(kind: CellKind, value: unknown): string {
  if (isMissing(value)) return MISSING;
  switch (kind) {
    case 'date': return formatDate(String(value));
    case 'qty':
    case 'pending': return qty(value as string | number);
    case 'money': return money(value as string | number);
    case 'yesno': return value === true || value === 'true' ? 'Yes' : value === false || value === 'false' ? 'No' : String(value);
    default: return text(value);
  }
}

export const cellValue = (col: HistoryColumn, row: HistoryRow): unknown => (col.get ? col.get(row) : row[col.key]);

/** Right-aligned numeric columns. */
export const isNumericKind = (kind: CellKind) => kind === 'qty' || kind === 'pending' || kind === 'money';

/** "Showing all 3" / "Latest 10 of 84". */
export function sectionCountLabel(shown: number, total: number): string {
  if (total === 0) return 'No records';
  if (shown >= total) return `${total} record${total === 1 ? '' : 's'}`;
  return `Latest ${shown} of ${total}`;
}
