/**
 * Indent lines: HOD approval, Pending for PO and line close (owner rules 1-4, 2026-11-30).
 *
 * The shapes the backend returns for GET /indents/pending-lines and the indent detail's
 * lines, and the ONE mapping from the screen's URL filters to that endpoint's query, so
 * the list, its counts and its Excel export always ask the same question (the export takes
 * exactly the list's query minus paging).
 */
import type { FilterState } from './useFilters';
import type { UomTotalRow } from './uomFormat';

/** Line approval state (v_indent_line_balance.approval_state, migration 067). */
export type ApprovalState = 'DRAFT' | 'PENDING_HOD' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
export type OrderStatus = 'NOT_ORDERED' | 'PARTIALLY_ORDERED' | 'FULLY_ORDERED';

export const PENDING_VIEWS = [
  { key: 'ALL', label: 'All' },
  { key: 'PENDING_PO', label: 'Ready for PO' },
  { key: 'PENDING_HOD', label: 'Pending for HOD Approval' },
  { key: 'APPROVED', label: 'Approved' },
  { key: 'REJECTED', label: 'Rejected' },
  { key: 'NOT_ORDERED', label: 'Not Ordered' },
  { key: 'PARTIALLY_ORDERED', label: 'Partially Ordered' },
  { key: 'FULLY_ORDERED', label: 'Fully Ordered' },
  { key: 'CLOSED', label: 'Closed' },
  { key: 'CANCELLED', label: 'Cancelled' },
  { key: 'OVERDUE', label: 'Overdue' },
] as const;
export type PendingView = (typeof PENDING_VIEWS)[number]['key'];

export const APPROVAL_STATE_OPTIONS: { value: ApprovalState; label: string }[] = [
  { value: 'PENDING_HOD', label: 'Pending HOD approval' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'DRAFT', label: 'Draft' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

export const PO_STATUS_OPTIONS = [
  { value: 'DRAFT', label: 'Draft' },
  { value: 'OPEN', label: 'Open' },
  { value: 'PARTIALLY_RECEIVED', label: 'Partly received' },
  { value: 'COMPLETED', label: 'Completed' },
  { value: 'SHORT_CLOSED', label: 'Short-closed' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

/** Labels for the order status column ("Completed" is the shared word for FULLY_ORDERED elsewhere). */
export const ORDER_STATUS_LABEL: Record<OrderStatus, string> = {
  NOT_ORDERED: 'Not ordered',
  PARTIALLY_ORDERED: 'Partly ordered',
  FULLY_ORDERED: 'Fully ordered',
};

export const APPROVAL_EVIDENCE_LABEL: Record<string, string> = {
  ERP_DECISION: 'Approved in the ERP',
  LINE_DECISION: 'HOD decision on this line',
  SHEET_VERIFIED: 'Verified approval from the sheet',
  UNVERIFIED_IMPORT: 'Imported from the sheet with no approval evidence',
  NONE: 'No approval recorded',
};

export interface PendingLineRow {
  indent_line_id: number;
  indent_id: number;
  indent_no: string;
  /** p8: the indent's financial year ('2026-27'): numbers restart every 1 April. */
  financial_year?: string | null;
  indent_date: string;
  indent_status: string;
  line_no: number;
  item_id: number;
  item_code: string;
  item_name?: string | null;
  item_description: string;
  item_specification?: string | null;
  uom_code: string | null;
  department_id: number | null;
  department_name: string | null;
  indent_type_id: number | null;
  indent_type_name: string | null;
  suggested_supplier_id?: number | null;
  suggested_supplier_name?: string | null;
  required_by_date: string | null;
  indent_qty: string;
  approved_qty: string;
  ordered_qty: string;
  pending_po_qty: string;
  live_stock_qty?: string | number | null;
  pending_grn_qty?: string | number | null;
  awaiting_approval_qty: string;
  approval_state: ApprovalState | string;
  approval_evidence: string | null;
  order_status: OrderStatus | string;
  line_complete?: boolean;
  is_closed: boolean;
  closed_reason: string | null;
  closed_at?: string | null;
  closed_by_name?: string | null;
  overdue: boolean;
  age_days: number;
  raised_by_name: string | null;
  requester_name: string | null;
  linked_po_nos: string | null;
  /** p8: the POs the line is on, by id with their FY (two POs may share a number across FYs). */
  linked_pos?: { id: number; poNo: string; financialYear: string }[] | null;
  linked_suppliers: string | null;
  po_statuses: string[] | null;
  viewer_may_decide: boolean;
}

export interface PendingLineTotals {
  lineCount: number;
  indentCount: number;
  totalIndentQty: string | number;
  totalApprovedQty: string | number;
  totalOrderedQty: string | number;
  totalPendingPoQty: string | number;
  totalAwaitingApprovalQty: string | number;
  byUom?: UomTotalRow[];
}

export type ViewCounts = Partial<Record<PendingView, number>>;

/** Sort keys the endpoint accepts (sortBy). */
export const PENDING_SORT_KEYS = [
  'indentDate', 'indentNo', 'financialYear', 'requiredDate', 'pendingPoQty', 'itemCode',
  'department', 'requester', 'indentQty', 'orderedQty', 'orderStatus',
] as const;

export const ORDER_STATUS_OPTIONS = [
  { value: 'NOT_ORDERED', label: 'Not ordered' },
  { value: 'PARTIALLY_ORDERED', label: 'Partly ordered' },
  { value: 'FULLY_ORDERED', label: 'Fully ordered' },
];

const str = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined;
  const s = Array.isArray(v) ? v.join(',') : String(v).trim();
  return s === '' ? undefined : s;
};

/**
 * The screen's URL filters -> the query of GET /indents/pending-lines.
 *
 * The universal FilterBar writes the indent date range as dateFrom/dateTo and the
 * employee (raised by) as userId, and the Requested By picker writes requesterId; the
 * endpoint names them indentDateFrom/indentDateTo, employeeId and requestedById.
 * `withPaging: false` is the Excel export's query: the same filters, every page.
 *
 * `scope: 'po'` is the Purchase Order tab's "Indent Pending For PO" subtab (p7-del, owner
 * directive 3-Dec-2026): the server lists ONLY genuinely pending lines (approved, open,
 * pending qty > 0, indent neither cancelled, rejected nor closed) and any `view` in the URL is
 * ignored, so an old bookmark such as `?view=CANCELLED` cannot widen that worklist.
 */
export function pendingLinesParams(
  filters: FilterState, withPaging = true, defaultView = 'ALL', scope: PendingScope = 'all',
): Record<string, unknown> {
  const view = scope === 'po' ? undefined : (str(filters.view) ?? defaultView);
  const params: Record<string, unknown> = {
    scope: scope === 'po' ? 'po' : undefined,
    view: view && view !== 'ALL' ? view : undefined,
    search: str(filters.search),
    indentNo: str(filters.indentNo),
    // p8: one indent by id (the indent page's link; a number names one indent per FY), and the FY filter.
    indentId: str(filters.indentId),
    fy: str(filters.fy),
    indentDateFrom: str(filters.dateFrom),
    indentDateTo: str(filters.dateTo),
    requiredDateFrom: str(filters.requiredDateFrom),
    requiredDateTo: str(filters.requiredDateTo),
    departmentId: str(filters.departmentId),
    indentTypeId: str(filters.indentTypeId),
    uomId: str(filters.uomId),
    itemCode: str(filters.itemCode),
    itemName: str(filters.itemName),
    employeeId: str(filters.userId),
    requestedById: str(filters.requesterId),
    requestedByName: str(filters.requestedByName),
    supplierId: str(filters.supplierId),
    approvalStatus: str(filters.approvalStatus),
    orderStatus: str(filters.orderStatus),
    poStatus: str(filters.poStatus),
    pendingQtyMin: str(filters.pendingQtyMin),
    pendingQtyMax: str(filters.pendingQtyMax),
    // the HOD queue's switch: never on the PO subtab, which lists approved lines only
    decidableOnly: scope !== 'po' && str(filters.decidableOnly) === 'true' ? 'true' : undefined,
  };
  if (withPaging) {
    params.page = filters.page ?? 1;
    params.pageSize = filters.pageSize ?? 50;
    const sortBy = str(filters.sortBy);
    if (sortBy && (PENDING_SORT_KEYS as readonly string[]).includes(sortBy)) {
      params.sortBy = sortBy;
      params.sortDir = filters.sortDir === 'asc' ? 'asc' : 'desc';
    }
  }
  return params;
}

/** 'all' = Purchase Indent's pending-lines screen (view chips); 'po' = the PO tab's subtab. */
export type PendingScope = 'all' | 'po';

/** What the pending-lines screen offers, by where it is shown and the viewer's rights. */
export interface PendingScreenControls {
  scope: PendingScope;
  /** The view chips (All / Ready for PO / … / Closed / Cancelled). */
  showViews: boolean;
  /** HOD approve / reject (the screen also needs the "Pending for HOD Approval" view). */
  hodActions: boolean;
  createPo: boolean;
  /** Short-close one line or the ticked lines. */
  shortClose: boolean;
  /** "Short close all filtered" (bulk, server-side filter). */
  shortCloseAllFiltered: boolean;
  /** Reopen a closed line. */
  reopen: boolean;
}

/**
 * The ONE rule for which controls the pending-lines screen shows (p7-del).
 *
 * Purchase Order → "Indent Pending For PO" (`mode 'po'`) is a worklist of genuinely pending
 * lines: no view chips (no Cancelled / Closed / Rejected lists), no HOD decisions, no Reopen
 * (a closed line is never listed there) and no Cancel / Delete of any kind. Short-close —
 * which releases a line's unordered quantity — is offered only to holders of indent.approve or
 * po.approve (Purchase Head, Management, HOD, Super Admin), never to a normal Purchase User;
 * the server enforces the same rights. Permanent delete is never offered on this screen (it
 * lives on the document lists, for Admins only).
 */
export function pendingScreenControls(mode: 'indent' | 'po', can: (permission: string) => boolean): PendingScreenControls {
  const mayClose = can('indent.approve') || can('po.approve');
  if (mode === 'po') {
    return {
      scope: 'po',
      showViews: false,
      hodActions: false,
      createPo: can('po.create'),
      shortClose: mayClose,
      shortCloseAllFiltered: mayClose,
      reopen: false,
    };
  }
  return {
    scope: 'all',
    showViews: true,
    hodActions: can('indent.approve') || can('indent.reject'),
    createPo: can('po.create'),
    shortClose: mayClose,
    shortCloseAllFiltered: mayClose,
    reopen: mayClose,
  };
}

/** The URL keys this screen's own filter panel owns (cleared by its "Clear" button). */
export const PANEL_KEYS = [
  'indentNo', 'requiredDateFrom', 'requiredDateTo', 'itemCode', 'itemName', 'userId', 'requesterId', 'requestedByName',
  'approvalStatus', 'orderStatus', 'poStatus', 'pendingQtyMin', 'pendingQtyMax',
] as const;

/** A line an HOD can act on from the queue: awaiting approval and decidable by the viewer. */
export const isDecidable = (r: Pick<PendingLineRow, 'approval_state' | 'viewer_may_decide' | 'is_closed'>): boolean =>
  r.approval_state === 'PENDING_HOD' && r.viewer_may_decide === true && !r.is_closed;

/**
 * Validates an HOD's approved quantity for one line: more than zero and not above the
 * indent quantity (the server checks the same and answers 422). null = valid.
 */
export function approvedQtyError(value: string, indentQty: string | number): string | null {
  const v = value.trim();
  if (v === '') return 'Enter the quantity to approve.';
  if (!/^\d+(\.\d{1,4})?$/.test(v)) return 'Enter a number with at most 4 decimals.';
  const n = Number(v);
  if (!(n > 0)) return 'The approved quantity must be greater than zero.';
  if (n > Number(indentQty)) return `At most the indent quantity (${Number(indentQty)}).`;
  return null;
}
