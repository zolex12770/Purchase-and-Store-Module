/**
 * Inventory FMS Reconciliation (read-only).
 *
 * The store keeps one master GRN sheet, which the ERP's service account cannot read. Two copies
 * of it reach the ERP: the business sheet's GRN tab (imported as GRN headers, lines, MLNs and
 * GRN_INWARD stock-ledger rows) and the inventory sheets' inward tabs (RM 'GRN Inward', General
 * 'GRN Register (Store Inward Entry)', Trading 'Inward Trading'), imported by the inventory sync
 * as inventory_transactions. This report compares the two, keyed on GRN no + item code
 * (upper-cased, whitespace-normalised):
 *
 *   GET /inventory/fms-reconciliation/summary  counts and quantities per bucket
 *   GET /inventory/fms-reconciliation/records  one bucket's rows, both sides side by side (paged)
 *   GET /inventory/fms-reconciliation/export   the same rows as XLSX or CSV
 *
 * Nothing here writes: no business table, no audit row, no sheet. A candidate GRN for an FMS row
 * without a GRN number is a suggestion only and is never linked.
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { query, queryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateQuery, parsedQuery, MAX_PAGE_SIZE,
  EXPORT_ROW_CAP, refuseTruncatedExport, kolkataToday,
} from '../../core/http.js';
import { requirePermission } from '../../auth/middleware.js';
import { sendXlsxBuffer } from '../../core/xlsx.js';
import { OPEN_QC_STATUSES } from '../../domain/qc.js';
import { INVENTORY_CATEGORIES } from '../../domain/inventory.js';
import { toDateOnly } from '../../domain/numbering.js';
import { INVENTORY_SHEETS, REPORT_ONLY } from './sheet-model.js';
import { LEGACY_KEY_FY } from '../google-sync/fy-rules.js';

const router = Router();
router.use(requirePermission('inventory.view'));

/* ── What is compared ───────────────────────────────────────────────────────── */

/** The inventory-sheet movement types that record a purchase receipt. */
export const FMS_TXN_TYPES = ['GRN_INWARD', 'PURCHASE_INWARD'] as const;

/** The inward tabs those rows come from, with the cells a quarantined row is read by. */
export const FMS_INWARD_TABS = Object.values(INVENTORY_SHEETS).flatMap((cfg) =>
  cfg.movements
    .filter((m) => (FMS_TXN_TYPES as readonly string[]).includes(m.txnType))
    .map((m) => ({
      category: cfg.category as string,
      tab: m.tab,
      txnType: m.txnType,
      codeCol: m.codeCol,
      docNoCol: m.docNoCol ?? null,
      descCol: m.descCol ?? null,
      qtyCol: m.qtyCol,
      pendingQtyCol: m.pendingQtyCol ?? null,
    })),
);

/** Categories whose inventory sheet has a GRN tab (RM, GENERAL): an ERP GRN line of one of
    these with no FMS row is "missing in FMS"; other categories are not tracked by GRN no. */
export const GRN_TAB_CATEGORIES = [...new Set(FMS_INWARD_TABS.filter((t) => t.txnType === 'GRN_INWARD').map((t) => t.category))];

/** The business sheet's GRN tab, as google_sync_errors names it. */
const GRN_SYNC_SHEET = 'GRN';

export const BUCKETS = [
  'matched', 'qty_mismatch', 'missing_erp', 'missing_fms', 'duplicates', 'no_reference',
  'double_posted', 'pending', 'completed', 'failed',
] as const;
export type Bucket = (typeof BUCKETS)[number];

const BUCKET_FLAG: Record<Bucket, string> = {
  matched: 'f_matched',
  qty_mismatch: 'f_qty_mismatch',
  missing_erp: 'f_missing_erp',
  missing_fms: 'f_missing_fms',
  duplicates: 'f_duplicate',
  no_reference: 'f_no_reference',
  double_posted: 'f_double_posted',
  pending: 'f_pending',
  completed: 'f_completed',
  failed: 'f_failed',
};

export const BUCKET_LABEL: Record<Bucket, string> = {
  matched: 'Matched',
  qty_mismatch: 'Quantity mismatch',
  missing_erp: 'Missing in ERP',
  missing_fms: 'Missing in FMS',
  duplicates: 'Duplicate keys',
  no_reference: 'No GRN reference',
  double_posted: 'Posted by both paths',
  pending: 'Pending inward',
  completed: 'Completed inward',
  failed: 'Failed synchronisation',
};

/* ── Filters ────────────────────────────────────────────────────────────────── */

// A calendar date: 2026-13-45 matches the pattern but would fail the SQL cast (a 500), so it
// is refused here as a validation error.
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
  .refine((s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; }, 'Not a calendar date.');
const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

const filterSchema = z.object({
  category: z.preprocess(blankToUndefined, z.enum(['ALL', ...INVENTORY_CATEGORIES]).default('ALL')),
  from: z.preprocess(blankToUndefined, dateStr.optional()),
  to: z.preprocess(blankToUndefined, dateStr.optional()),
  search: z.preprocess(blankToUndefined, z.string().trim().max(200).optional()),
});
type Filters = z.infer<typeof filterSchema>;

const SORTS: Record<string, string> = {
  grn_no: 'grn_no',
  grn_date: 'grn_date',
  item_code: 'item_code',
  category: 'category',
  erp_grn_qty: 'erp_grn_qty',
  fms_qty: 'fms_qty',
  difference: 'difference',
  fms_tab: 'fms_tab',
  issue_code: 'issue_code',
};

const recordsSchema = filterSchema.extend({
  bucket: z.enum(BUCKETS),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(25),
  // "sort" is "<field>" or "<field>:asc|desc"; sortBy/sortDir are accepted as well.
  sort: z.preprocess(blankToUndefined, z.string().trim().max(60).optional()),
  sortBy: z.preprocess(blankToUndefined, z.string().trim().max(60).optional()),
  sortDir: z.preprocess(blankToUndefined, z.enum(['asc', 'desc']).optional()),
});

const exportSchema = filterSchema.extend({
  bucket: z.preprocess(blankToUndefined, z.enum(['all', ...BUCKETS]).default('all')),
  format: z.preprocess(blankToUndefined, z.enum(['xlsx', 'csv']).default('xlsx')),
  sort: z.preprocess(blankToUndefined, z.string().trim().max(60).optional()),
  sortBy: z.preprocess(blankToUndefined, z.string().trim().max(60).optional()),
  sortDir: z.preprocess(blankToUndefined, z.enum(['asc', 'desc']).optional()),
});

/* ── The query ──────────────────────────────────────────────────────────────── */

/** GRN no key: upper-case, no whitespace. Item code key: upper-case, trimmed, single spaces. */
const grnKey = (col: string) => `upper(regexp_replace(COALESCE(${col}, ''), '\\s+', '', 'g'))`;
const itemKey = (col: string) => `upper(btrim(regexp_replace(COALESCE(${col}, ''), '\\s+', ' ', 'g')))`;
/** A sheet cell read as a number, or NULL when it is not one. */
const cellNumber = (expr: string) =>
  `CASE WHEN btrim(replace(COALESCE(${expr}, ''), ',', '')) ~ '^-?[0-9]+(\\.[0-9]+)?$'
        THEN btrim(replace(${expr}, ',', ''))::numeric END`;

/**
 * The reconciliation as CTEs ending in `recon`: one row per (FY, GRN, item) key present on either
 * side (p8: GRN numbers restart every 1 April, so an FMS row names the GRN of the FY of its
 * txn date; when the ERP holds that number in one FY only, that one, which covers a row
 * entered a few days after 1 April and a row without a date), one per FMS inward row without a GRN number, one per open quarantined inward-tab row
 * and one per open sync error of the business GRN tab, each with a boolean per bucket.
 */
function reconCte(b: SqlBuilder): string {
  const openQc = b.push([...OPEN_QC_STATUSES]);
  const txnTypes = b.push([...FMS_TXN_TYPES]);
  const tracked = b.push(GRN_TAB_CATEGORIES);
  const tabNames = b.push(FMS_INWARD_TABS.map((t) => t.tab));
  const tabCats = b.push(FMS_INWARD_TABS.map((t) => t.category));
  const codeCols = b.push(FMS_INWARD_TABS.map((t) => t.codeCol));
  const docCols = b.push(FMS_INWARD_TABS.map((t) => t.docNoCol));
  const descCols = b.push(FMS_INWARD_TABS.map((t) => t.descCol));
  const qtyCols = b.push(FMS_INWARD_TABS.map((t) => t.qtyCol));
  const pendingCols = b.push(FMS_INWARD_TABS.map((t) => t.pendingQtyCol));
  const reportOnly = b.push([...REPORT_ONLY]);
  const syncSheet = b.push(GRN_SYNC_SHEET);
  const legacyFy = b.push(LEGACY_KEY_FY);

  return `
WITH
mln AS (
  SELECT grn_line_id, string_agg(mln_no, ', ' ORDER BY sr_no NULLS LAST, mln_no) AS mln_nos
    FROM grn_line_mlns GROUP BY grn_line_id
),
led AS (
  SELECT grn_line_id, COUNT(*)::int AS n
    FROM stock_ledger
   WHERE txn_type = 'GRN_INWARD' AND grn_line_id IS NOT NULL
   GROUP BY grn_line_id
),
erp_lines AS (
  SELECT gl.id AS line_id, gh.id AS grn_id, gh.grn_no, gh.grn_date, gh.financial_year AS fy, gh.status AS grn_status, gh.qc_status,
         COALESCE(NULLIF(btrim(gl.item_code), ''), i.item_code) AS item_code,
         COALESCE(NULLIF(btrim(gl.item_description), ''), i.item_description) AS item_description,
         i.inventory_category AS category,
         COALESCE(gl.grn_qty, 0) AS grn_qty,
         COALESCE(gl.accepted_qty, gl.grn_qty, 0) AS accepted_qty,
         COALESCE(gl.rejected_qty, 0) AS rejected_qty,
         gl.source_row_number, mln.mln_nos, COALESCE(led.n, 0) AS ledger_rows,
         ${grnKey('gh.grn_no')} AS grn_k,
         ${itemKey("COALESCE(NULLIF(btrim(gl.item_code), ''), i.item_code)")} AS item_k
    FROM grn_lines gl
    JOIN grn_headers gh ON gh.id = gl.grn_id
    LEFT JOIN items i ON i.id = gl.item_id
    LEFT JOIN mln ON mln.grn_line_id = gl.id
    LEFT JOIN led ON led.grn_line_id = gl.id
   WHERE gh.status <> 'CANCELLED'
     AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not a receipt: never compared, counted or suggested
),
erp AS (
  SELECT fy || '|' || grn_k || '|' || item_k AS k,
         MIN(grn_id) AS grn_id, MIN(grn_no) AS grn_no, MIN(grn_date) AS grn_date,
         MIN(item_code) AS item_code, MIN(item_description) AS item_description, MIN(category) AS category,
         COUNT(*)::int AS lines, SUM(grn_qty) AS grn_qty, SUM(accepted_qty) AS accepted_qty, SUM(rejected_qty) AS rejected_qty,
         string_agg(mln_nos, ', ' ORDER BY line_id) AS mln_nos,
         string_agg(DISTINCT grn_status, ', ') AS status,
         string_agg(DISTINCT qc_status, ', ') AS qc_status,
         COALESCE(bool_and(grn_status = 'POSTED'), FALSE) AS all_posted,
         COALESCE(bool_or(qc_status = ANY(${openQc}::text[])), FALSE) AS qc_open,
         string_agg(source_row_number::text, ', ' ORDER BY source_row_number) AS sheet_rows,
         SUM(ledger_rows)::int AS ledger_rows
    FROM erp_lines
   GROUP BY 1
),
erp_grns AS (
  SELECT grn_k, fy, MIN(grn_id) AS grn_id, MIN(grn_date) AS grn_date FROM erp_lines GROUP BY grn_k, fy
),
erp_fys AS (
  -- p8: the FY of a GRN number the ERP holds in one FY only (NULL when several).
  SELECT grn_k, CASE WHEN COUNT(*) = 1 THEN MIN(fy) END AS only_fy FROM erp_grns GROUP BY grn_k
),
fms_rows0 AS (
  SELECT t.id, t.txn_no, t.category, t.item_code, i.item_description, t.txn_type,
         COALESCE(t.quantity, 0) AS quantity, t.source_tab, t.source_row_index, t.status, t.txn_date,
         ${grnKey('t.reference_doc_no')} AS grn_k,
         ${itemKey('t.item_code')} AS item_k,
         zolex_fy_label(t.txn_date) AS txn_fy,
         t.reference_doc_no
    FROM inventory_transactions t
    LEFT JOIN items i ON i.id = t.item_id
   WHERE t.txn_type = ANY(${txnTypes}::text[])
     AND t.reversed_at IS NULL
     AND COALESCE(t.status, '') <> 'REVERSED'
),
fms_rows AS (
  -- p8: the FY of the GRN a row names: the FY of its txn date when the ERP holds the number
  -- there; else the only FY the ERP holds it in; else the FY of its txn date.
  SELECT r.*, COALESCE(eg.fy, ef.only_fy, r.txn_fy, '?') AS fy
    FROM fms_rows0 r
    LEFT JOIN erp_grns eg ON eg.grn_k = r.grn_k AND eg.fy = r.txn_fy
    LEFT JOIN erp_fys ef ON ef.grn_k = r.grn_k
),
fms AS (
  SELECT fy || '|' || grn_k || '|' || item_k AS k,
         MIN(reference_doc_no) AS grn_no, MIN(txn_date) AS txn_date,
         MIN(item_code) AS item_code, MIN(item_description) AS item_description, MIN(category) AS category,
         COUNT(*)::int AS n_rows, SUM(quantity) AS qty,
         string_agg(DISTINCT source_tab, ', ') AS tabs,
         string_agg(source_row_index::text, ', ' ORDER BY source_row_index) AS sheet_rows,
         string_agg(DISTINCT status, ', ') AS status,
         bool_or(txn_type = 'GRN_INWARD') AS grn_inward,
         MIN(id) AS txn_id
    FROM fms_rows
   WHERE grn_k <> ''
   GROUP BY 1
),
noref AS (
  SELECT * FROM fms_rows WHERE grn_k = ''
),
cand AS (
  SELECT DISTINCT ON (r.id) r.id AS txn_id, el.grn_id, el.grn_no, el.grn_date,
         (COUNT(*) OVER (PARTITION BY r.id))::int AS n
    FROM noref r
    JOIN erp_lines el ON el.item_k = r.item_k
   WHERE r.txn_date IS NOT NULL AND el.grn_date IS NOT NULL
     AND el.grn_date BETWEEN r.txn_date - 7 AND r.txn_date + 7
     AND (abs(el.grn_qty - r.quantity) <= 0.001 OR abs(el.accepted_qty - r.quantity) <= 0.001)
   ORDER BY r.id, abs(el.grn_date - r.txn_date), el.grn_id
),
tabs AS (
  SELECT * FROM unnest(${tabNames}::text[], ${tabCats}::text[], ${codeCols}::int[], ${docCols}::int[],
                       ${descCols}::int[], ${qtyCols}::int[], ${pendingCols}::int[])
         AS t(tab, category, code_col, doc_col, desc_col, qty_col, pending_col)
),
quar AS (
  SELECT q.id, q.category, q.source_tab, q.source_row_index, q.reason_code, q.quarantine_reason,
         NULLIF(btrim(q.raw_data ->> t.doc_col), '') AS grn_no,
         NULLIF(btrim(q.raw_data ->> t.code_col), '') AS item_code,
         NULLIF(btrim(q.raw_data ->> t.desc_col), '') AS item_description,
         COALESCE(${cellNumber('q.raw_data ->> t.qty_col')}, ${cellNumber('q.raw_data ->> t.pending_col')}) AS qty
    FROM inventory_quarantine q
    JOIN tabs t ON t.tab = q.source_tab AND t.category = q.category
   WHERE q.resolution_status = 'PENDING'
     AND NOT (COALESCE(q.reason_code, '') = ANY(${reportOnly}::text[]))
),
syncerr AS (
  -- p8: the sync keys an issue of a row of another FY than 2026-27 '<GRN> / <item> [FY yyyy-yy]'.
  SELECT s.id, s.row_number, s.error_code, s.error_message,
         NULLIF(btrim(split_part(s.bk, ' / ', 1)), '') AS grn_no,
         NULLIF(btrim(split_part(s.bk, ' / ', 2)), '') AS item_code,
         s.fy
    FROM (SELECT e.*, regexp_replace(e.business_key, '\\s*\\[FY [0-9]{4}-[0-9]{2}\\]$', '') AS bk,
                 COALESCE(substring(e.business_key FROM '\\[FY ([0-9]{4}-[0-9]{2})\\]$'), ${legacyFy}::text) AS fy
            FROM google_sync_errors e
           WHERE e.sheet_name = ${syncSheet} AND e.resolved_at IS NULL) s
),
recon AS (
  SELECT 'KEY'::text AS row_kind, 'K:' || COALESCE(e.k, f.k) AS row_id,
         COALESCE(e.grn_no, f.grn_no) AS grn_no, COALESCE(e.grn_date, f.txn_date) AS grn_date,
         COALESCE(e.item_code, f.item_code) AS item_code,
         COALESCE(e.item_description, f.item_description) AS item_description,
         COALESCE(f.category, e.category) AS category,
         e.grn_id AS erp_grn_id, e.lines AS erp_lines, e.grn_qty AS erp_grn_qty,
         e.accepted_qty AS erp_accepted_qty, e.rejected_qty AS erp_rejected_qty, e.mln_nos,
         e.status AS erp_status, e.qc_status AS erp_qc_status, e.sheet_rows AS erp_sheet_rows,
         e.ledger_rows AS erp_ledger_rows,
         f.n_rows AS fms_rows, f.qty AS fms_qty, f.tabs AS fms_tab, f.sheet_rows AS fms_sheet_rows,
         f.status AS fms_status, f.txn_id AS fms_txn_id,
         CASE WHEN e.k IS NOT NULL AND f.k IS NOT NULL THEN e.grn_qty - f.qty END AS difference,
         NULL::bigint AS candidate_grn_id, NULL::text AS candidate_grn_no, NULL::date AS candidate_grn_date,
         NULL::int AS candidate_count, NULL::text AS issue_code, NULL::text AS issue_message,
         (e.k IS NOT NULL AND f.k IS NOT NULL AND abs(e.grn_qty - f.qty) <= 0.001) AS f_matched,
         (e.k IS NOT NULL AND f.k IS NOT NULL AND abs(e.grn_qty - f.qty) > 0.001) AS f_qty_mismatch,
         (e.k IS NULL) AS f_missing_erp,
         (f.k IS NULL AND COALESCE(e.category = ANY(${tracked}::text[]), FALSE)) AS f_missing_fms,
         (COALESCE(e.lines, 0) > 1 OR COALESCE(f.n_rows, 0) > 1) AS f_duplicate,
         FALSE AS f_no_reference,
         (e.k IS NOT NULL AND f.k IS NOT NULL AND e.ledger_rows > 0 AND f.grn_inward) AS f_double_posted,
         (e.k IS NOT NULL AND (NOT e.all_posted OR e.qc_open)) AS f_pending,
         (e.k IS NOT NULL AND f.k IS NOT NULL AND abs(e.grn_qty - f.qty) <= 0.001
            AND e.all_posted AND NOT e.qc_open) AS f_completed,
         FALSE AS f_failed,
         (f.k IS NULL AND NOT COALESCE(e.category = ANY(${tracked}::text[]), FALSE)) AS f_untracked_erp_only,
         (COALESCE(e.lines, 0) > 1) AS f_erp_duplicate,
         (COALESCE(f.n_rows, 0) > 1) AS f_fms_duplicate
    FROM erp e
    FULL JOIN fms f ON f.k = e.k
  UNION ALL
  SELECT 'NO_REFERENCE', 'T:' || r.id,
         NULL, r.txn_date, r.item_code, r.item_description, r.category,
         NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
         1, r.quantity, r.source_tab, r.source_row_index::text, r.status, r.id,
         NULL,
         c.grn_id, c.grn_no, c.grn_date, COALESCE(c.n, 0), NULL, NULL,
         FALSE, FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, FALSE, FALSE, FALSE,
         FALSE, FALSE, FALSE
    FROM noref r
    LEFT JOIN cand c ON c.txn_id = r.id
  UNION ALL
  SELECT 'QUARANTINE', 'Q:' || q.id,
         q.grn_no, g.grn_date, q.item_code, q.item_description, q.category,
         g.grn_id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
         NULL, q.qty, q.source_tab, q.source_row_index::text, 'QUARANTINED', NULL,
         NULL,
         NULL, NULL, NULL, NULL, q.reason_code, q.quarantine_reason,
         FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE,
         (q.reason_code = 'PENDING_VERIFICATION'), FALSE, (COALESCE(q.reason_code, '') <> 'PENDING_VERIFICATION'),
         FALSE, FALSE, FALSE
    FROM quar q
    -- p8: a quarantined row carries no date: the GRN of that number when the ERP holds it in one FY only.
    LEFT JOIN erp_fys qf ON q.grn_no IS NOT NULL AND qf.grn_k = ${grnKey('q.grn_no')}
    LEFT JOIN erp_grns g ON g.grn_k = qf.grn_k AND g.fy = qf.only_fy
  UNION ALL
  SELECT 'SYNC_ERROR', 'E:' || s.id,
         s.grn_no, g.grn_date, s.item_code, it.item_description, it.inventory_category,
         g.grn_id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, s.row_number::text, NULL,
         NULL, NULL, NULL, NULL, NULL, NULL,
         NULL,
         NULL, NULL, NULL, NULL, s.error_code, s.error_message,
         FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, TRUE,
         FALSE, FALSE, FALSE
    FROM syncerr s
    LEFT JOIN erp_grns g ON s.grn_no IS NOT NULL AND g.grn_k = ${grnKey('s.grn_no')} AND g.fy = s.fy
    LEFT JOIN LATERAL (
      SELECT i.item_description, i.inventory_category
        FROM items i
       WHERE s.item_code IS NOT NULL AND upper(i.item_code) = upper(s.item_code) AND i.deleted_at IS NULL
       ORDER BY i.id
       LIMIT 1
    ) it ON TRUE
)`;
}

/** WHERE over `recon` for the page's filters. Open quarantine and sync errors carry no
    document date, so the date range never hides them. */
function reconWhere(f: Filters, b: SqlBuilder): string[] {
  const where: string[] = [];
  if (f.category && f.category !== 'ALL') where.push(`category = ${b.push(f.category)}`);
  if (f.from) where.push(`(row_kind IN ('QUARANTINE', 'SYNC_ERROR') OR grn_date >= ${b.push(f.from)}::date)`);
  if (f.to) where.push(`(row_kind IN ('QUARANTINE', 'SYNC_ERROR') OR grn_date <= ${b.push(f.to)}::date)`);
  if (f.search) {
    const s = b.push(`%${f.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(grn_no ILIKE ${s} OR item_code ILIKE ${s} OR item_description ILIKE ${s}
              OR mln_nos ILIKE ${s} OR candidate_grn_no ILIKE ${s} OR issue_message ILIKE ${s})`);
  }
  return where;
}

/** The ERP and FMS totals take the same filters, line by line. */
function sideWhere(f: Filters, b: SqlBuilder, side: 'erp' | 'fms'): string {
  const where: string[] = [];
  const dateCol = side === 'erp' ? 'grn_date' : 'txn_date';
  const docCol = side === 'erp' ? 'grn_no' : 'reference_doc_no';
  if (f.category && f.category !== 'ALL') where.push(`category = ${b.push(f.category)}`);
  if (f.from) where.push(`${dateCol} >= ${b.push(f.from)}::date`);
  if (f.to) where.push(`${dateCol} <= ${b.push(f.to)}::date`);
  if (f.search) {
    const s = b.push(`%${f.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(${docCol} ILIKE ${s} OR item_code ILIKE ${s} OR item_description ILIKE ${s})`);
  }
  return where.length ? `WHERE ${where.join(' AND ')}` : '';
}

const sumOf = (flag: string) => `
  COUNT(*) FILTER (WHERE ${flag})::int,
  COALESCE(SUM(erp_grn_qty) FILTER (WHERE ${flag}), 0),
  COALESCE(SUM(fms_qty) FILTER (WHERE ${flag}), 0)`;

export interface BucketFigure { count: number; erpQty: number; fmsQty: number }

/** The summary as one statement (exported so its cost can be measured on a data copy). */
export function buildSummaryQuery(f: Filters): { sql: string; params: unknown[]; flags: [string, string][] } {
  const b = new SqlBuilder();
  const cte = reconCte(b);
  const where = reconWhere(f, b);
  const erpWhere = sideWhere(f, b, 'erp');
  const fmsWhere = sideWhere(f, b, 'fms');
  const flags: [string, string][] = [
    ...BUCKETS.map((k) => [k, BUCKET_FLAG[k]] as [string, string]),
    ['erp_keys', `row_kind = 'KEY' AND erp_grn_id IS NOT NULL`],
    ['fms_keys', `row_kind = 'KEY' AND fms_rows IS NOT NULL`],
    ['erp_duplicate_keys', 'f_erp_duplicate'],
    ['fms_duplicate_keys', 'f_fms_duplicate'],
    ['untracked_erp_only', 'f_untracked_erp_only'],
    ['no_reference_with_candidate', `f_no_reference AND candidate_grn_id IS NOT NULL`],
    ['pending_quarantine', `f_pending AND row_kind = 'QUARANTINE'`],
    ['pending_erp', `f_pending AND row_kind = 'KEY'`],
    ['failed_sync_errors', `f_failed AND row_kind = 'SYNC_ERROR'`],
    ['failed_quarantine', `f_failed AND row_kind = 'QUARANTINE'`],
    ['all_rows', 'TRUE'],
  ];
  const cols = flags.map(([, flag], i) => `ARRAY[${sumOf(flag)}]::numeric[] AS c${i}`);
  const sql = `${cte}
SELECT ${cols.join(',\n       ')},
       (SELECT ARRAY[COUNT(*), COALESCE(SUM(grn_qty), 0)]::numeric[] FROM erp_lines ${erpWhere}) AS erp_totals,
       (SELECT ARRAY[COUNT(*), COALESCE(SUM(quantity), 0)]::numeric[] FROM fms_rows ${fmsWhere}) AS fms_totals
  FROM recon
 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
  return { sql, params: b.params, flags };
}

export async function reconSummary(f: Filters) {
  const { sql, params, flags } = buildSummaryQuery(f);
  const row = await queryOne<Record<string, unknown>>(sql, params);
  const fig = (v: unknown): BucketFigure => {
    const a = toNumArray(v);
    return { count: a[0] ?? 0, erpQty: round3(a[1] ?? 0), fmsQty: round3(a[2] ?? 0) };
  };
  const figures: Record<string, BucketFigure> = {};
  flags.forEach(([k], i) => { figures[k] = fig(row?.[`c${i}`]); });
  const erpTotals = toNumArray(row?.erp_totals);
  const fmsTotals = toNumArray(row?.fms_totals);
  const buckets = Object.fromEntries(BUCKETS.map((k) => [k, figures[k]])) as Record<Bucket, BucketFigure>;
  return {
    filters: f,
    erpRecords: { lines: erpTotals[0] ?? 0, keys: figures.erp_keys.count, qty: round3(erpTotals[1] ?? 0) },
    fmsRecords: { rows: fmsTotals[0] ?? 0, keys: figures.fms_keys.count, qty: round3(fmsTotals[1] ?? 0) },
    buckets,
    detail: {
      erpDuplicateKeys: figures.erp_duplicate_keys.count,
      fmsDuplicateKeys: figures.fms_duplicate_keys.count,
      untrackedErpOnlyKeys: figures.untracked_erp_only.count,
      noReferenceWithCandidate: figures.no_reference_with_candidate.count,
      pendingQuarantine: figures.pending_quarantine.count,
      pendingErp: figures.pending_erp.count,
      failedSyncErrors: figures.failed_sync_errors.count,
      failedQuarantine: figures.failed_quarantine.count,
      totalRows: figures.all_rows.count,
    },
    scope: {
      fmsTabs: FMS_INWARD_TABS.map((t) => ({ category: t.category, tab: t.tab, txnType: t.txnType })),
      grnTabCategories: GRN_TAB_CATEGORIES,
      syncSheet: GRN_SYNC_SHEET,
      qtyTolerance: 0.001,
      candidateWindowDays: 7,
    },
  };
}

function toNumArray(v: unknown): number[] {
  if (Array.isArray(v)) return v.map((x) => Number(x));
  if (typeof v === 'string') {
    return v.replace(/^\{|\}$/g, '').split(',').filter((s) => s !== '').map((s) => Number(s));
  }
  return [];
}
const round3 = (n: number) => Math.round(n * 1000) / 1000;

function orderBy(q: { sort?: string; sortBy?: string; sortDir?: 'asc' | 'desc' }): string {
  let field = q.sortBy;
  let dir = q.sortDir;
  if (q.sort) {
    const [f, d] = q.sort.split(':');
    field = f.startsWith('-') ? f.slice(1) : f;
    if (d === 'asc' || d === 'desc') dir = d;
    else if (f.startsWith('-')) dir = 'desc';
  }
  const col = (field && SORTS[field]) || 'grn_date';
  const direction = (dir ?? (col === 'grn_date' ? 'desc' : 'asc')) === 'asc' ? 'ASC' : 'DESC';
  // row_id makes the order total, so pages neither repeat nor skip rows.
  return `ORDER BY ${col} ${direction} NULLS LAST, row_id ASC`;
}

const NUMERIC_COLS = [
  'erp_grn_id', 'erp_lines', 'erp_grn_qty', 'erp_accepted_qty', 'erp_rejected_qty', 'erp_ledger_rows',
  'fms_rows', 'fms_qty', 'fms_txn_id', 'difference', 'candidate_grn_id', 'candidate_count',
] as const;
const FLAG_COLS = Object.values(BUCKET_FLAG);

export interface ReconRow {
  row_kind: string;
  row_id: string;
  grn_no: string | null;
  grn_date: string | null;
  item_code: string | null;
  item_description: string | null;
  category: string | null;
  mln_nos: string | null;
  erp_status: string | null;
  erp_qc_status: string | null;
  erp_sheet_rows: string | null;
  fms_tab: string | null;
  fms_sheet_rows: string | null;
  fms_status: string | null;
  candidate_grn_no: string | null;
  candidate_grn_date: string | null;
  issue_code: string | null;
  issue_message: string | null;
  buckets: Bucket[];
  [k: string]: unknown;
}

function dateOnly(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  return toDateOnly(v);
}

function shapeRow(r: Record<string, unknown>): ReconRow {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k.startsWith('f_') || k === 'total_count') continue;
    out[k] = v;
  }
  for (const k of NUMERIC_COLS) out[k] = r[k] === null || r[k] === undefined ? null : Number(r[k]);
  out.grn_date = dateOnly(r.grn_date);
  out.candidate_grn_date = dateOnly(r.candidate_grn_date);
  out.buckets = BUCKETS.filter((k) => r[BUCKET_FLAG[k]] === true || r[BUCKET_FLAG[k]] === 't');
  return out as ReconRow;
}

const SELECT_COLS = `row_kind, row_id, grn_no, grn_date, item_code, item_description, category,
       erp_grn_id, erp_lines, erp_grn_qty, erp_accepted_qty, erp_rejected_qty, mln_nos, erp_status,
       erp_qc_status, erp_sheet_rows, erp_ledger_rows, fms_rows, fms_qty, fms_tab, fms_sheet_rows,
       fms_status, fms_txn_id, difference, candidate_grn_id, candidate_grn_no, candidate_grn_date,
       candidate_count, issue_code, issue_message, ${FLAG_COLS.join(', ')}`;

type RecordsQuery = Filters & { bucket: Bucket | 'all'; sort?: string; sortBy?: string; sortDir?: 'asc' | 'desc' };

/** One bucket's rows (or every row, bucket 'all'), with the total in a window column. */
export function buildRecordsQuery(f: RecordsQuery, limit: number, offset: number): { sql: string; params: unknown[] } {
  const b = new SqlBuilder();
  const cte = reconCte(b);
  const where = reconWhere(f, b);
  if (f.bucket !== 'all') where.push(BUCKET_FLAG[f.bucket]);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const lim = b.push(limit);
  const off = b.push(offset);
  const sql = `${cte}
SELECT ${SELECT_COLS}, COUNT(*) OVER ()::int AS total_count
  FROM recon
 ${whereSql}
 ${orderBy(f)}
 LIMIT ${lim} OFFSET ${off}`;
  return { sql, params: b.params };
}

export async function reconRecords(f: RecordsQuery, limit: number, offset: number): Promise<{ rows: ReconRow[]; total: number }> {
  const { sql, params } = buildRecordsQuery(f, limit, offset);
  const rows = await query<Record<string, unknown>>(sql, params);
  let total = rows.length ? Number(rows[0].total_count) : 0;
  if (!rows.length && offset > 0) {
    // Past the last page: there is no row to read the window count from.
    const cb = new SqlBuilder();
    const cte = reconCte(cb);
    const where = reconWhere(f, cb);
    if (f.bucket !== 'all') where.push(BUCKET_FLAG[f.bucket]);
    const c = await queryOne<{ n: number }>(
      `${cte} SELECT COUNT(*)::int AS n FROM recon ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
      cb.params,
    );
    total = Number(c?.n ?? 0);
  }
  return { rows: rows.map(shapeRow), total };
}

/* ── Routes ─────────────────────────────────────────────────────────────────── */

router.get(
  '/summary',
  validateQuery(filterSchema),
  asyncHandler(async (_req: Request, res: Response) => {
    const f = parsedQuery<Filters>(res);
    const started = Date.now();
    const summary = await reconSummary(f);
    sendOk(res, { ...summary, generatedAt: new Date().toISOString(), elapsedMs: Date.now() - started });
  }),
);

router.get(
  '/records',
  validateQuery(recordsSchema),
  asyncHandler(async (_req: Request, res: Response) => {
    const q = parsedQuery<z.infer<typeof recordsSchema>>(res);
    const { rows, total } = await reconRecords(q, q.pageSize, (q.page - 1) * q.pageSize);
    sendPage(res, rows, total, q.page, q.pageSize, { bucket: q.bucket, label: BUCKET_LABEL[q.bucket] });
  }),
);

export const EXPORT_COLUMNS: { header: string; key: string; width: number; numeric?: boolean }[] = [
  { header: 'Buckets', key: 'bucket_labels', width: 30 },
  { header: 'Row Type', key: 'row_kind', width: 14 },
  { header: 'GRN No', key: 'grn_no', width: 16 },
  { header: 'GRN Date', key: 'grn_date', width: 12 },
  { header: 'Item Code', key: 'item_code', width: 16 },
  { header: 'Item Description', key: 'item_description', width: 36 },
  { header: 'Category', key: 'category', width: 11 },
  { header: 'ERP GRN Qty', key: 'erp_grn_qty', width: 13, numeric: true },
  { header: 'ERP Accepted Qty', key: 'erp_accepted_qty', width: 15, numeric: true },
  { header: 'ERP Rejected Qty', key: 'erp_rejected_qty', width: 15, numeric: true },
  { header: 'ERP Lines', key: 'erp_lines', width: 10, numeric: true },
  { header: 'MLN Nos', key: 'mln_nos', width: 26 },
  { header: 'ERP Status', key: 'erp_status', width: 12 },
  { header: 'ERP QC Status', key: 'erp_qc_status', width: 16 },
  { header: 'Business Sheet Row', key: 'erp_sheet_rows', width: 16 },
  { header: 'ERP Ledger Rows', key: 'erp_ledger_rows', width: 14, numeric: true },
  { header: 'FMS Qty', key: 'fms_qty', width: 12, numeric: true },
  { header: 'FMS Rows', key: 'fms_rows', width: 10, numeric: true },
  { header: 'FMS Tab', key: 'fms_tab', width: 30 },
  { header: 'FMS Sheet Row', key: 'fms_sheet_rows', width: 14 },
  { header: 'FMS Status', key: 'fms_status', width: 12 },
  { header: 'Difference (ERP - FMS)', key: 'difference', width: 18, numeric: true },
  { header: 'Candidate GRN (not linked)', key: 'candidate_grn_no', width: 22 },
  { header: 'Candidate GRN Date', key: 'candidate_grn_date', width: 16 },
  { header: 'Candidates Found', key: 'candidate_count', width: 14, numeric: true },
  { header: 'Issue Code', key: 'issue_code', width: 22 },
  { header: 'Issue', key: 'issue_message', width: 60 },
];

/** A text cell a spreadsheet will not run as a formula. */
function safeText(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}
function csvCell(v: unknown, numeric = false): string {
  if (v === null || v === undefined) return '';
  if (numeric) return String(v);
  const s = safeText(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get(
  '/export',
  requirePermission('inventory.export'),
  validateQuery(exportSchema),
  asyncHandler(async (_req: Request, res: Response) => {
    const q = parsedQuery<z.infer<typeof exportSchema>>(res);
    const { rows } = await reconRecords(q, EXPORT_ROW_CAP + 1, 0);
    refuseTruncatedExport(rows.length);
    const data = rows.map((r) => ({ ...r, bucket_labels: r.buckets.map((k) => BUCKET_LABEL[k]).join(', ') }));
    const stamp = kolkataToday();
    const base = `FMS_Reconciliation_${q.bucket}_${stamp}`;

    if (q.format === 'csv') {
      const lines = [EXPORT_COLUMNS.map((c) => csvCell(c.header)).join(',')];
      for (const r of data) {
        lines.push(EXPORT_COLUMNS.map((c) => csvCell((r as Record<string, unknown>)[c.key], c.numeric)).join(','));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
      res.send(`﻿${lines.join('\r\n')}\r\n`);
      return;
    }

    const wb = new ExcelJS.Workbook();
    wb.creator = 'ZOLEX Purchase-to-Store ERP';
    wb.created = new Date();
    const ws = wb.addWorksheet('FMS Reconciliation', { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = EXPORT_COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
    const header = ws.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    for (const r of data) {
      const cells: Record<string, unknown> = {};
      for (const c of EXPORT_COLUMNS) {
        const v = (r as Record<string, unknown>)[c.key];
        cells[c.key] = c.numeric ? (v === null || v === undefined ? null : Number(v)) : (v === null || v === undefined ? '' : safeText(v));
      }
      ws.addRow(cells);
    }
    await sendXlsxBuffer(res, wb, `${base}.xlsx`);
  }),
);

export default router;
