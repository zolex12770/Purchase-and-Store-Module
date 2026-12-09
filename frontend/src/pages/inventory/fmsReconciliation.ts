/**
 * Inventory FMS Reconciliation: the API's shapes, the bucket labels and the page's pure helpers
 * (FmsReconciliationPage.tsx). The buckets mirror backend inventory/fms-recon.routes.ts BUCKETS.
 */
/* ── API shapes ─────────────────────────────────────────────────────────────── */

export const RECON_BUCKETS = [
  'matched', 'qty_mismatch', 'missing_erp', 'missing_fms', 'duplicates', 'no_reference',
  'double_posted', 'pending', 'completed', 'failed',
] as const;
export type ReconBucket = (typeof RECON_BUCKETS)[number];

export interface BucketFigure { count: number; erpQty: number; fmsQty: number }

export interface ReconSummary {
  erpRecords: { lines: number; keys: number; qty: number };
  fmsRecords: { rows: number; keys: number; qty: number };
  buckets: Record<ReconBucket, BucketFigure>;
  detail: {
    erpDuplicateKeys: number; fmsDuplicateKeys: number; untrackedErpOnlyKeys: number;
    noReferenceWithCandidate: number; pendingQuarantine: number; pendingErp: number;
    failedSyncErrors: number; failedQuarantine: number; totalRows: number;
  };
  scope: { fmsTabs: { category: string; tab: string; txnType: string }[]; grnTabCategories: string[] };
  generatedAt: string;
  elapsedMs: number;
}

export interface ReconRow {
  row_kind: 'KEY' | 'NO_REFERENCE' | 'QUARANTINE' | 'SYNC_ERROR';
  row_id: string;
  grn_no: string | null;
  grn_date: string | null;
  item_code: string | null;
  item_description: string | null;
  category: string | null;
  erp_grn_id: number | null;
  erp_lines: number | null;
  erp_grn_qty: number | null;
  erp_accepted_qty: number | null;
  erp_rejected_qty: number | null;
  mln_nos: string | null;
  erp_status: string | null;
  erp_qc_status: string | null;
  erp_sheet_rows: string | null;
  erp_ledger_rows: number | null;
  fms_rows: number | null;
  fms_qty: number | null;
  fms_tab: string | null;
  fms_sheet_rows: string | null;
  fms_status: string | null;
  fms_txn_id: number | null;
  difference: number | null;
  candidate_grn_id: number | null;
  candidate_grn_no: string | null;
  candidate_grn_date: string | null;
  candidate_count: number | null;
  issue_code: string | null;
  issue_message: string | null;
  buckets: ReconBucket[];
}

/* ── Labels ─────────────────────────────────────────────────────────────────── */

export type Tone = 'default' | 'success' | 'warning' | 'danger' | 'info';

export const BUCKET_META: Record<ReconBucket, { label: string; tone: Tone; explain: string }> = {
  matched: {
    label: 'Matched', tone: 'success',
    explain: 'The GRN no + item code is on both sides and the quantities agree (within 0.001).',
  },
  qty_mismatch: {
    label: 'Quantity mismatch', tone: 'danger',
    explain: 'On both sides, but the quantities differ. Most come from a GRN that repeats the same item on several sheet rows while the ERP kept one line.',
  },
  missing_erp: {
    label: 'Missing in ERP', tone: 'danger',
    explain: 'An inventory-sheet inward row whose GRN no + item code has no ERP GRN line.',
  },
  missing_fms: {
    label: 'Missing in FMS', tone: 'warning',
    explain: 'An ERP GRN line of an item the Item Master files under RM or General (the categories whose inventory sheets have a GRN tab) with no inventory-sheet row. The inventory sheets take only the master GRN rows whose material type is Raw material or General, so an item received under another material type shows here.',
  },
  duplicates: {
    label: 'Duplicate keys', tone: 'warning',
    explain: 'The same GRN no + item code appears on more than one inventory-sheet row, or on more than one ERP GRN line.',
  },
  no_reference: {
    label: 'No GRN reference', tone: 'warning',
    explain: 'Inventory-sheet inward rows without a GRN number (typed by hand, e.g. Trading). A candidate GRN — same item, same quantity, GRN date within 7 days — is a suggestion only and is never linked.',
  },
  double_posted: {
    label: 'Posted by both paths', tone: 'info',
    explain: 'Information: the ERP GRN line posted stock (GRN_INWARD ledger rows) and the inventory sync imported the same receipt. The inventory sync aligns live stock to the sheet (SHEET_SYNC rows), which offsets it.',
  },
  pending: {
    label: 'Pending inward', tone: 'warning',
    explain: 'ERP GRNs not yet posted or still under QC, and inward-tab rows the sync is holding until the store verifies them.',
  },
  completed: {
    label: 'Completed inward', tone: 'success',
    explain: 'Matched, posted and not under QC.',
  },
  failed: {
    label: 'Failed synchronisation', tone: 'danger',
    explain: 'Open sync errors of the business GRN tab and inward-tab rows the inventory sync quarantined (other than awaiting verification). Shown whatever the dates.',
  },
};

export const CATEGORY_OPTIONS = [
  { value: 'ALL', label: 'All categories' },
  { value: 'RM', label: 'Raw material (RM)' },
  { value: 'GENERAL', label: 'General stores' },
  { value: 'TRADING', label: 'Trading' },
  { value: 'FG', label: 'Finished goods (FG)' },
  { value: 'WIP', label: 'Work in progress (WIP)' },
];

export const KIND_LABEL: Record<ReconRow['row_kind'], string> = {
  KEY: 'GRN line',
  NO_REFERENCE: 'No GRN no',
  QUARANTINE: 'Quarantined row',
  SYNC_ERROR: 'Sync error',
};

/* ── Helpers (unit-tested: fmsReconciliation.test.ts) ──────────────────────── */

export type ReconFilters = { category?: string; from?: string; to?: string; search?: string };

/** The filters as the API reads them: "ALL" and blanks are left out. */
export function apiFilters(f: { category: string; from: string; to: string; search: string }): ReconFilters {
  return {
    category: f.category && f.category !== 'ALL' ? f.category : undefined,
    from: f.from || undefined,
    to: f.to || undefined,
    search: f.search.trim() || undefined,
  };
}

/** The line under a bucket's tile: what its count is made of. */
export function bucketSub(
  summary: ReconSummary | undefined, k: ReconBucket, fmt: (n: number) => string, fmtQty: (n: number) => string = fmt,
): string | undefined {
  if (!summary) return undefined;
  const b = summary.buckets[k];
  const d = summary.detail;
  switch (k) {
    case 'qty_mismatch': return `ERP ${fmtQty(b.erpQty)} vs FMS ${fmtQty(b.fmsQty)}`;
    case 'duplicates': return `${fmt(d.fmsDuplicateKeys)} FMS · ${fmt(d.erpDuplicateKeys)} ERP keys`;
    case 'no_reference': return `${fmt(d.noReferenceWithCandidate)} with a candidate GRN`;
    case 'pending': return `${fmt(d.pendingErp)} ERP · ${fmt(d.pendingQuarantine)} awaiting verification`;
    case 'failed': return `${fmt(d.failedSyncErrors)} sync errors · ${fmt(d.failedQuarantine)} quarantined`;
    case 'missing_fms': return `${fmt(d.untrackedErpOnlyKeys)} more of untracked categories`;
    default: return b.count ? `Qty ${fmtQty(b.fmsQty || b.erpQty)}` : undefined;
  }
}
