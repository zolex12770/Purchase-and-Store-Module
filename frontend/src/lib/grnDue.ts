/**
 * GRN Due & Pending Receipt (GrnDue.tsx): the words, tones and query of the report, apart from
 * the page so they are unit-tested (grnDue.test.ts). The rule itself lives on the server
 * (backend domain/grn-due.ts): this file only names what the API returns.
 */
import type { Tone } from './status';

export type DueStatus = 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING' | 'NO_DUE_DATE' | 'COMPLETED';
export type DueSource = 'PO_LINE_EXPECTED_DATE' | 'PO_EXPECTED_DATE' | 'ITEM_LEAD_TIME' | 'NONE';
export type DueView = 'line' | 'supplier' | 'po' | 'item';
/** The chip filters: OPEN = every pending status; ALL = pending and completed. */
export type DueChip = 'OPEN' | DueStatus | 'ALL';

export const DUE_STATUS_LABEL: Record<DueStatus, string> = {
  OVERDUE: 'Overdue',
  DUE_TODAY: 'Due Today',
  UPCOMING: 'Upcoming',
  NO_DUE_DATE: 'No due date',
  COMPLETED: 'Completed',
};

export const DUE_STATUS_TONE: Record<DueStatus, Tone> = {
  OVERDUE: 'danger',
  DUE_TODAY: 'warning',
  UPCOMING: 'info',
  NO_DUE_DATE: 'neutral',
  COMPLETED: 'success',
};

export const DUE_SOURCE_LABEL: Record<DueSource, string> = {
  PO_LINE_EXPECTED_DATE: 'PO line expected date',
  PO_EXPECTED_DATE: 'PO expected delivery date',
  ITEM_LEAD_TIME: 'PO date + item lead time',
  NONE: 'No due date information',
};

export const RECEIPT_STATUS_LABEL: Record<string, string> = {
  AWAITING_RECEIPT: 'Awaiting receipt',
  PARTIALLY_RECEIVED: 'Partially received',
  COMPLETED: 'Received',
  CLOSED: 'Closed for receipt',
  SHORT_CLOSED: 'PO short-closed',
};

export const CHIPS: DueChip[] = ['OPEN', 'OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_DUE_DATE', 'COMPLETED', 'ALL'];

export const VIEW_LABEL: Record<DueView, string> = {
  line: 'PO lines',
  supplier: 'Supplier-wise',
  po: 'PO-wise',
  item: 'Item-wise',
};

export interface StatusCount { lines: number; pendingQty: string; pendingAmount: string }

/** The chip's label and count, from the API's statusCounts (counted under every other filter). */
export function chipLabel(chip: DueChip): string {
  if (chip === 'OPEN') return 'Pending';
  if (chip === 'ALL') return 'All';
  return DUE_STATUS_LABEL[chip];
}

export function chipCount(chip: DueChip, counts: Partial<Record<DueStatus, StatusCount>> | undefined): number | undefined {
  if (!counts) return undefined;
  const n = (s: DueStatus) => counts[s]?.lines ?? 0;
  if (chip === 'OPEN') return n('OVERDUE') + n('DUE_TODAY') + n('UPCOMING') + n('NO_DUE_DATE');
  if (chip === 'ALL') return n('OVERDUE') + n('DUE_TODAY') + n('UPCOMING') + n('NO_DUE_DATE') + n('COMPLETED');
  return n(chip);
}

/** The chip a URL's status parameter selects (none = Pending). */
export function chipOf(status: string[] | string | undefined): DueChip {
  const v = (Array.isArray(status) ? status[0] : status)?.toUpperCase();
  return (CHIPS as string[]).includes(v ?? '') ? (v as DueChip) : 'OPEN';
}

/** What the "When" cell says for a line. */
export function dueWords(row: { due_status: DueStatus; days_remaining: number | null; overdue_days: number | null }): string {
  switch (row.due_status) {
    case 'OVERDUE': return `${row.overdue_days ?? 0} day${row.overdue_days === 1 ? '' : 's'} overdue`;
    case 'DUE_TODAY': return 'Due today';
    case 'UPCOMING': return `${row.days_remaining ?? 0} day${row.days_remaining === 1 ? '' : 's'} left`;
    case 'NO_DUE_DATE': return 'No due date';
    default: return 'Completed';
  }
}

/** The report's query parameters from the page's filters (the export takes the same). */
export function dueQueryParams(f: Record<string, unknown>, view: DueView, chip: DueChip): Record<string, unknown> {
  return {
    view,
    status: chip === 'OPEN' ? undefined : chip,
    supplierId: f.supplierId,
    departmentId: f.departmentId,
    itemId: f.itemId,
    uomId: f.uomId,
    poId: f.poId,
    poNo: f.poNo,
    itemCode: f.itemCode,
    itemName: f.itemName,
    search: f.search,
    requestedBy: f.requestedBy,
    grnTypeId: f.grnTypeId,
    grnDateFrom: f.grnDateFrom,
    grnDateTo: f.grnDateTo,
    dueFrom: f.dueFrom,
    dueTo: f.dueTo,
    poDateFrom: f.dateFrom,
    poDateTo: f.dateTo,
    sortBy: f.sortBy,
    sortDir: f.sortDir,
  };
}
