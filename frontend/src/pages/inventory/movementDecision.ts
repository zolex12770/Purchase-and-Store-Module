/**
 * The Stock Movement & Decision workspace's words, form defaults and request bodies, apart from
 * the screen so they are unit-tested (movementDecision.test.ts).
 *
 * The 2026-10-28 screen opened a pending item as Keep in Stock, sent the browser's own owner name
 * and the reason "Updated via workspace" when none was typed, showed codes such as
 * SOURCE_UNVERIFIED ("Unverified (Sheet)") and IMPORT, and committed only the first 50 rows an
 * import preview listed. The server now sets the owner and the approval itself.
 */
import { ApiError } from '../../lib/api';
import { formatDate, toDateInput } from '../../lib/format';

export type DecisionStatus =
  | 'PENDING' | 'KEEP_IN_STOCK' | 'BOOKED_IN_ORDER' | 'CONSUME_TRANSFER' | 'SCRAP_PROPOSAL' | 'REVIEW_REQUIRED';
type Tone = 'success' | 'warning' | 'info' | 'danger' | 'neutral';

/** The fields of a workspace row these helpers read. */
export interface DecisionRowFields {
  item_code: string;
  category: string;
  live_stock_qty: string | number;
  decision_status: DecisionStatus;
  review_week: string;
  plan_date: string | null;
  actual_decision_date: string | null;
  linked_so_no: string;
  booked_qty: string | number;
  remarks: string;
  approval_status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'NOT_REQUIRED';
  approved_by_name: string | null;
  approved_at: string | null;
  decision_updated_at: string | null;
}

/* ── Words ───────────────────────────────────────────────────────────────── */

/** Where an item's age comes from, in words, with what that means. */
const AGE_SOURCE: Record<string, { label: string; tone: Tone; hint: string }> = {
  LEDGER_VERIFIED: {
    label: 'Age from stock entries',
    tone: 'success',
    hint: 'Counted from the last receipt or issue recorded in the ERP.',
  },
  SOURCE_UNVERIFIED: {
    label: 'Age from the stock sheet',
    tone: 'warning',
    hint: 'No receipt or issue is recorded in the ERP for this item, so the age is the stock sheet’s Stock Present (Days), not yet confirmed by stock entries.',
  },
  NO_HISTORY: {
    label: 'No movement recorded',
    tone: 'neutral',
    hint: 'No receipt or issue is recorded in the ERP, and the stock sheet gives no age.',
  },
};

export function ageSource(status: string | null | undefined): { label: string; tone: Tone; hint: string } {
  return AGE_SOURCE[status ?? ''] ?? AGE_SOURCE.NO_HISTORY;
}

const HISTORY_ACTION: Record<string, string> = {
  CREATE: 'Decision set',
  UPDATE: 'Decision changed',
  IMPORT: 'Imported from a file',
  APPROVE: 'Scrap proposal approved',
  REJECT: 'Scrap proposal rejected',
};

/** A decision-history entry's action, in words. */
export function historyAction(action: string | null | undefined): string {
  if (!action) return 'Change';
  return HISTORY_ACTION[action] ?? action.charAt(0) + action.slice(1).toLowerCase().replace(/_/g, ' ');
}

/** A scrap proposal waiting for a System Admin's approval: the only decision Approve and Reject act on. */
export function awaitsScrapApproval(row: Pick<DecisionRowFields, 'decision_status' | 'approval_status'>): boolean {
  return row.decision_status === 'SCRAP_PROPOSAL' && row.approval_status === 'PENDING';
}

/** A scrap proposal's approval in words; null for any other decision, which needs none. */
export function approvalNote(
  row: Pick<DecisionRowFields, 'decision_status' | 'approval_status' | 'approved_by_name' | 'approved_at'>,
): { label: string; tone: Tone } | null {
  if (row.decision_status !== 'SCRAP_PROPOSAL') return null;
  const by = row.approved_by_name ? ` by ${row.approved_by_name}` : '';
  const on = row.approved_at ? ` on ${formatDate(row.approved_at)}` : '';
  if (row.approval_status === 'APPROVED') return { label: `Approved${by}${on}`, tone: 'success' };
  if (row.approval_status === 'REJECTED') return { label: `Rejected${by}${on}`, tone: 'danger' };
  return { label: 'Waiting for System Admin approval', tone: 'warning' };
}

/* ── The decision form ───────────────────────────────────────────────────── */

export interface DecisionForm {
  decision: DecisionStatus | '';
  linkedSo: string;
  bookedQty: string;
  reviewWeek: string;
  planDate: string;
  actualDate: string;
  remarks: string;
  reason: string;
}

/** The form's starting values: a pending item starts with no decision chosen, and no reason is pre-filled. */
export function initialDecisionForm(row: DecisionRowFields, todayDate: string): DecisionForm {
  return {
    decision: row.decision_status === 'PENDING' ? '' : row.decision_status,
    linkedSo: row.linked_so_no || '',
    bookedQty: Number(row.booked_qty) > 0 ? String(Number(row.booked_qty)) : '',
    reviewWeek: row.review_week || '',
    planDate: toDateInput(row.plan_date),
    actualDate: row.actual_decision_date ? toDateInput(row.actual_decision_date) : todayDate,
    remarks: row.remarks || '',
    reason: '',
  };
}

export interface DecisionBody {
  category: string;
  decisionStatus: DecisionStatus;
  reviewWeek: string;
  planDate: string | null;
  actualDecisionDate: string | null;
  linkedSoNo: string;
  bookedQty: number;
  remarks: string;
  reason: string;
}

/**
 * The body that saves the form, or why it cannot be saved yet: the server's own rules, checked
 * first so the user is told before sending. It names no owner and no approval; the server sets both.
 */
export function decisionRequest(
  form: DecisionForm,
  row: Pick<DecisionRowFields, 'category' | 'live_stock_qty'>,
): { body: DecisionBody } | { error: string } {
  if (!form.decision) return { error: 'Choose a decision.' };
  const reason = form.reason.trim();
  if (!reason) return { error: 'Give the reason for this decision; it is kept in the item’s history.' };
  // Only Booked in Open Order holds a booking. The Sales Order No. and quantity are hidden for every
  // other decision, and what they still held was sent: an item changed away from Booked stayed booked.
  const booking = form.decision === 'BOOKED_IN_ORDER';
  const bookedQty = booking && form.bookedQty.trim() ? Number(form.bookedQty) : 0;
  if (booking) {
    if (!form.linkedSo.trim()) return { error: 'Booked in Open Order needs the Sales Order No. the stock is booked against.' };
    if (!(bookedQty > 0)) return { error: 'Booked in Open Order needs a booked quantity above zero.' };
    const live = Number(row.live_stock_qty);
    if (live > 0 && bookedQty > live) return { error: `The booked quantity (${bookedQty}) is more than the live stock (${live}).` };
  }
  return {
    body: {
      category: row.category,
      decisionStatus: form.decision,
      reviewWeek: form.reviewWeek.trim(),
      planDate: form.planDate || null,
      actualDecisionDate: form.actualDate || null,
      linkedSoNo: booking ? form.linkedSo.trim() : '',
      bookedQty: Number.isFinite(bookedQty) ? bookedQty : 0,
      remarks: form.remarks.trim(),
      reason,
    },
  };
}

/** A System Admin's verdict, against the proposal as the list showed it (a proposal changed since is refused). */
export function scrapVerdictBody(row: Pick<DecisionRowFields, 'category' | 'decision_updated_at'>, reason: string) {
  return {
    category: row.category,
    reason: reason.trim(),
    ...(row.decision_updated_at ? { decisionUpdatedAt: row.decision_updated_at } : {}),
  };
}

/* ── Export and import ───────────────────────────────────────────────────── */

/** The export's path: the screen's filters (its query string) with a format and a preset. */
export function exportPath(queryParams: string, format: 'xlsx' | 'csv', preset: string): string {
  const params = new URLSearchParams(queryParams.replace(/^\?/, ''));
  params.set('format', format);
  params.set('preset', preset);
  return `/inventory/movement-decisions/export?${params.toString()}`;
}

export interface ImportNote {
  rowNumber: number;
  itemCode: string;
  reason: string;
}

/** The import preview as the server returns it. */
export interface ImportPreview {
  totalRows: number;
  validRowsCount: number;
  changedRowsCount: number;
  unchangedRowsCount: number;
  rejectedRowsCount: number;
  skippedRowsCount: number;
  rejectedRows: ImportNote[];
  skippedRows: ImportNote[];
  /** Every row the commit saves, as the server checked it. */
  rows: Array<Record<string, unknown>>;
  fingerprint: string;
}

export interface ImportResult {
  committedCount: number;
  unchangedCount: number;
  skippedCount: number;
  skipped: ImportNote[];
}

/** The commit: every row the preview checked, with its fingerprint and the user's own reason. */
export function importCommitBody(preview: Pick<ImportPreview, 'rows' | 'fingerprint'>, reason: string) {
  return { rows: preview.rows, fingerprint: preview.fingerprint, reason: reason.trim() };
}

/** What a finished import did, in words, from the server's own counts. */
export function importOutcome(result: ImportResult): string {
  const saved = `${result.committedCount} decision${result.committedCount === 1 ? '' : 's'} saved`;
  const left = result.skippedCount > 0
    ? `; ${result.skippedCount} row${result.skippedCount === 1 ? '' : 's'} left out (item not linked to a purchase item)`
    : '';
  return `${saved}${left}. Live stock was not changed.`;
}

/** The row-by-row reasons a refused commit gives (422: each failing row; otherwise its message). */
export function importProblems(err: unknown): string[] {
  if (!(err instanceof ApiError)) return [];
  return err.issues.length > 0 ? err.issues.map((i) => i.message) : [err.message];
}
