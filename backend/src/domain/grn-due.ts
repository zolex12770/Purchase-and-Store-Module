/**
 * GRN due date of a purchase-order line, and where the line stands against it (p3-items, 30-Nov).
 *
 * WHERE THE DUE DATE COMES FROM — first source that holds a value wins, nothing is ever guessed:
 *   1. PO_LINE_EXPECTED_DATE  purchase_order_lines.delivery_date (the line's own expected date)
 *   2. PO_EXPECTED_DATE       purchase_order_headers.delivery_date ("Primary Expected Delivery
 *                             Date", required on every PO the ERP creates since migration 049)
 *   -  supplier-item lead time: the ERP holds none (no column, no table, no PO term) — the step is
 *                             listed so the order is clear if one is ever added; it is skipped.
 *   3. ITEM_LEAD_TIME         PO date + items.lead_time_days (Item Master sheet column T, migration
 *                             068; blank on every row on 30-Nov)
 *   4. NONE                   no due date: the line is reported as "No due date", never given one.
 * purchase_order_headers.additional_expected_date is a second / revised date that never replaces the
 * Expected Date (migration 049): it is shown beside the due date, it does not move it.
 *
 * WHERE THE LINE STANDS (business date = today in India, Asia/Kolkata):
 *   COMPLETED    the line no longer awaits receipt: fully received, the line closed, or the order
 *                completed / short-closed (the pending rule of the PO module, pendingLineSql);
 *   NO_DUE_DATE  still pending and no source above gives a date;
 *   OVERDUE      still pending and the due date is before today  (overdueDays = today − due);
 *   DUE_TODAY    still pending and due today                     (daysRemaining = 0);
 *   UPCOMING     still pending and due later                     (daysRemaining = due − today).
 * A partial receipt keeps the line pending; one line never decides another line or the order.
 *
 * The report's SQL (modules/grn/due-report.ts) computes the same in the database so it can filter,
 * count and page; grn-due-report.test.ts checks every row the API returns against these functions.
 */

export const DUE_STATUSES = ['OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_DUE_DATE', 'COMPLETED'] as const;
export type DueStatus = (typeof DUE_STATUSES)[number];

export const DUE_DATE_SOURCES = ['PO_LINE_EXPECTED_DATE', 'PO_EXPECTED_DATE', 'ITEM_LEAD_TIME', 'NONE'] as const;
export type DueDateSource = (typeof DUE_DATE_SOURCES)[number];

export const DUE_STATUS_LABEL: Record<DueStatus, string> = {
  OVERDUE: 'Overdue',
  DUE_TODAY: 'Due Today',
  UPCOMING: 'Upcoming',
  NO_DUE_DATE: 'No due date',
  COMPLETED: 'Completed',
};

export const DUE_SOURCE_LABEL: Record<DueDateSource, string> = {
  PO_LINE_EXPECTED_DATE: 'PO line expected date',
  PO_EXPECTED_DATE: 'PO expected delivery date',
  ITEM_LEAD_TIME: 'PO date + item lead time',
  NONE: 'No due date information',
};

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date in India (YYYY-MM-DD), whatever the server's own time zone is. */
export function istToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

const dayNumber = (iso: string): number => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000;

/** `iso` + `days` (calendar days). */
export function addDays(iso: string, days: number): string {
  return new Date((dayNumber(iso) + days) * 86_400_000).toISOString().slice(0, 10);
}

/** Calendar days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round(dayNumber(to) - dayNumber(from));
}

export interface DueDateInputs {
  lineExpectedDate: string | null;
  poExpectedDate: string | null;
  poDate: string | null;
  itemLeadTimeDays: number | null;
}

/** The line's due date and where it came from (null / NONE when nothing gives one). */
export function resolveDueDate(x: DueDateInputs): { dueDate: string | null; source: DueDateSource } {
  if (x.lineExpectedDate && ISO.test(x.lineExpectedDate)) return { dueDate: x.lineExpectedDate, source: 'PO_LINE_EXPECTED_DATE' };
  if (x.poExpectedDate && ISO.test(x.poExpectedDate)) return { dueDate: x.poExpectedDate, source: 'PO_EXPECTED_DATE' };
  if (x.poDate && ISO.test(x.poDate) && x.itemLeadTimeDays !== null && Number.isInteger(x.itemLeadTimeDays) && x.itemLeadTimeDays >= 0) {
    return { dueDate: addDays(x.poDate, x.itemLeadTimeDays), source: 'ITEM_LEAD_TIME' };
  }
  return { dueDate: null, source: 'NONE' };
}

export interface DueClassification {
  status: DueStatus;
  /** Open lines due today or later: days left (0 = due today). Null otherwise. */
  daysRemaining: number | null;
  /** Open lines past their due date: days late. Null otherwise. */
  overdueDays: number | null;
}

/** Where a line stands on `today` (YYYY-MM-DD, India). */
export function classifyDue(isOpen: boolean, dueDate: string | null, today: string): DueClassification {
  if (!isOpen) return { status: 'COMPLETED', daysRemaining: null, overdueDays: null };
  if (!dueDate) return { status: 'NO_DUE_DATE', daysRemaining: null, overdueDays: null };
  const left = daysBetween(today, dueDate);
  if (left < 0) return { status: 'OVERDUE', daysRemaining: null, overdueDays: -left };
  if (left === 0) return { status: 'DUE_TODAY', daysRemaining: 0, overdueDays: null };
  return { status: 'UPCOMING', daysRemaining: left, overdueDays: null };
}
