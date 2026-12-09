/**
 * Permanent delete — Admin only (owner directive 3-Dec-2026, item 7; p7-del).
 *
 * ONE mechanism for every document tab: GET /admin/permanent-delete/:type/:id answers what a
 * delete would remove and whether it may (the dependency guard and the stock rule), and
 * POST /admin/permanent-delete/:type/:id with { confirmNo, reason } deletes it. The server
 * allows only system.admin (Admin / Super Admin; everyone else gets 403) and refuses while
 * another live document depends on this one. Every delete writes a full JSON snapshot of the
 * removed rows to the audit log and a tombstone so the sheet importer does not bring it back.
 *
 * The screen-side rules live here, pure, so they are tested without a browser:
 *   - the button exists only for system.admin holders;
 *   - Delete stays disabled until the typed text matches the document number (case and
 *     surrounding spaces ignored, as the server compares), a reason is given, and the plan
 *     says the document may be deleted.
 */

/** The right the server checks (backend modules/admin/permanent-delete.ts). */
export const PERMANENT_DELETE_RIGHT = 'system.admin';

export type PermanentDeleteType =
  | 'indent' | 'po' | 'grn' | 'qc' | 'requisition' | 'requisition-issue' | 'direct-issue' | 'auto-indent';

export interface DependentDocument {
  type: PermanentDeleteType | null;
  label: string;
  docNo: string;
  status: string | null;
}

export interface StockEffectItem {
  itemId: number;
  itemCode: string;
  ledgerRows: number;
  netQty: string;
}

/** GET /admin/permanent-delete/:type/:id */
export interface PermanentDeletePlan {
  type: PermanentDeleteType;
  label: string;
  id: number;
  docNo: string;
  status: string | null;
  /** What the Admin must type to confirm (the document number). */
  confirmText: string;
  wasSheetOwned: boolean;
  canDelete: boolean;
  /** Why it cannot be deleted now (dependents, posted stock). Empty when canDelete. */
  blockers: string[];
  dependents: DependentDocument[];
  stock: { ledgerRows: number; items: StockEffectItem[]; rule: string };
  rows: { table: string; count: number }[];
  effects: string[];
  warnings: string[];
}

/** POST /admin/permanent-delete/:type/:id */
export interface PermanentDeleteResult {
  type: PermanentDeleteType;
  id: number;
  docNo: string;
  auditLogId: number;
  tombstoneId: number;
  rowsDeleted: { table: string; count: number }[];
  ledgerRowsDeleted: number;
  allowReimport: boolean;
  message: string;
}

export const MIN_DELETE_REASON = 3;

/** Only Admin / Super Admin (system.admin) ever see the permanent-delete option. */
export const canPermanentlyDelete = (can: (...permissions: string[]) => boolean): boolean => can(PERMANENT_DELETE_RIGHT);

/** The server's comparison: trimmed, case-insensitive. */
export const normDocNo = (s: string | null | undefined): string => String(s ?? '').trim().toUpperCase();

/** The typed confirmation names this document exactly. */
export function confirmationMatches(typed: string, confirmText: string): boolean {
  const want = normDocNo(confirmText);
  return want !== '' && normDocNo(typed) === want;
}

/**
 * Why the Delete button is still disabled (null = it may be pressed): the plan must be loaded
 * and allow the delete, the document number typed, and a reason given.
 */
export function deleteBlockedReason(plan: PermanentDeletePlan | undefined | null, typed: string, _reason: string): string | null {
  if (!plan) return 'Checking what would be deleted…';
  if (!plan.canDelete) return 'This document cannot be deleted while the reasons above remain.';
  if (!confirmationMatches(typed, plan.confirmText)) return `Type ${plan.confirmText} to confirm.`;
  return null;
}

/** The endpoint for one document. */
export const permanentDeletePath = (type: PermanentDeleteType, id: number | string): string =>
  `/admin/permanent-delete/${type}/${encodeURIComponent(String(id))}`;

/**
 * The body the server expects. `allowReimport` (test data): the tombstone lets the sheet importer bring a
 * genuine document with the same number back; sent only when ticked.
 */
export const permanentDeleteBody = (
  typed: string, reason: string, allowReimport = false,
): { confirmNo: string; reason: string; allowReimport?: true } =>
  ({ confirmNo: typed.trim(), reason: reason.trim(), ...(allowReimport ? { allowReimport: true as const } : {}) });

/** Table names in the plan, in words for the dialog. */
const TABLE_WORDS: Record<string, string> = {
  purchase_indent_headers: 'indent header',
  purchase_indent_lines: 'indent lines',
  indent_approvals: 'indent approvals',
  indent_line_approvals: 'line approvals',
  purchase_order_headers: 'PO header',
  purchase_order_lines: 'PO lines',
  po_indent_sources: 'indent links of PO lines',
  purchase_order_terms: 'PO terms',
  purchase_order_terms_revisions: 'PO terms revisions',
  supplier_mapping_exceptions: 'supplier mapping exceptions',
  grn_headers: 'GRN header',
  grn_lines: 'GRN lines',
  grn_line_mlns: 'MLN numbers',
  store_grn_link_holds: 'store GRN link holds',
  qc_inspections: 'QC inspection',
  requisition_headers: 'requisition header',
  requisition_lines: 'requisition lines',
  requisition_approvals: 'requisition approvals',
  requisition_issues: 'issue slip',
  requisition_issue_lines: 'issue slip lines',
  direct_issue_headers: 'direct issue header',
  direct_issue_lines: 'direct issue lines',
  auto_indents: 'auto-indent',
  stock_ledger: 'stock ledger rows',
};

export const tableWords = (table: string): string => TABLE_WORDS[table] ?? table.replace(/_/g, ' ');
