/**
 * GRN Due & Pending Receipt report (p3-items, 30-Nov; owner requirement 3).
 *
 * One row per purchase-order line of an issued order (drafts and cancelled orders are left out):
 * what was ordered, what the POSTED receipts brought (a cancelled GRN counts for nothing), what is
 * still to come, and when it is due. The due date, its source, Days Remaining, Overdue Days and the
 * Due Status follow domain/grn-due.ts exactly (the precedence is documented there and in
 * docs/CLOSE_LOGIC_GRN.md); a line no source dates is "No due date" — never given a date.
 *
 * Pending receivable qty = v_po_line_balance.pending_grn_qty = MAX(0, ordered − received), the rule
 * every receipt check uses (lockPoLineBalance / assertGrnReceiptAllowed). Accepted and rejected
 * quantities are shown as information: the production pending rule does not add a rejected lot back
 * (the rejected-adjusted rule exists only on the unmerged branch p0/qty-base).
 * A line is pending exactly when the PO module's pendingLineSql says so (receivable, on an OPEN or
 * PARTIALLY_RECEIVED order); every other line of an issued order is Completed. A partial receipt
 * keeps the line pending; a PO is complete only when every line is.
 *
 * Views: line (default), supplier, po, item — the same filters, so a group's totals are the sum of
 * the lines the line view lists. Filters combine (AND). Excel export takes the same parameters.
 *
 *   GET /grn/due          JSON page (sendPage): rows + meta { today, view, statusCounts, sourceCounts, totals }
 *   GET /grn/due/export   .xlsx of every matching row (up to XLSX_ROW_CAP) for the same filters and view
 */
import { Router, type Response } from 'express';
import { z } from 'zod';
import { query } from '../../db/index.js';
import {
  asyncHandler, sendPage, validateQuery, parsedQuery, csvIdArray, csvArray, attachmentDisposition,
} from '../../core/http.js';
import { ValidationError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { categoryTokenFromText, tryCategoryTokenFromText, CATEGORY_TOKENS } from '../../domain/numbering.js';
import {
  istToday, DUE_STATUSES, DUE_STATUS_LABEL, DUE_SOURCE_LABEL, DUE_DATE_SOURCES, type DueStatus, type DueDateSource,
} from '../../domain/grn-due.js';
import { loadCompanySettings } from '../../domain/company.js';
import { registerXlsx, XLSX_ROW_CAP } from '../reports/export.js';
import type { ReportColumn, ReportDef } from '../reports/types.js';
import { fyFilter } from '../../domain/list-filters.js';
import { openPendingGstSql, openPendingTotalSql } from '../../domain/pending.js';

const router = Router();

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');
const text = z.string().trim().max(200).optional();

/** OPEN = every pending line (Overdue + Due Today + Upcoming + No due date); ALL = pending and completed. */
export const STATUS_FILTERS = ['OPEN', 'ALL', ...DUE_STATUSES] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];
export const VIEWS = ['line', 'supplier', 'po', 'item'] as const;
export type DueView = (typeof VIEWS)[number];

export const dueQuerySchema = z.object({
  view: z.enum(VIEWS).default('line'),
  status: csvArray,
  supplierId: csvIdArray,
  poId: csvIdArray,
  poNo: text,
  itemId: csvIdArray,
  uomId: csvIdArray,
  itemCode: text,
  itemName: text,
  search: text,
  requestedBy: csvIdArray,
  departmentId: csvIdArray,
  grnTypeId: csvIdArray,
  grnDateFrom: dateStr.optional(),
  grnDateTo: dateStr.optional(),
  dueFrom: dateStr.optional(),
  dueTo: dateStr.optional(),
  poDateFrom: dateStr.optional(),
  poDateTo: dateStr.optional(),
  /** p8: financial year(s) of the PO ('2026-27'); PO numbers restart every 1 April. */
  fy: fyFilter,
  sortBy: z.enum(['due', 'po_date', 'po_no', 'supplier', 'item', 'pending_qty', 'overdue_days']).default('due'),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
});
export type DueQuery = z.infer<typeof dueQuerySchema>;

/** The status filter as a set of due statuses (OPEN when none is given). */
export function statusSet(raw: string[] | undefined): Set<DueStatus> {
  const picked = (raw && raw.length ? raw : ['OPEN']).map((s) => s.toUpperCase());
  const bad = picked.filter((s) => !(STATUS_FILTERS as readonly string[]).includes(s));
  if (bad.length) {
    throw ValidationError('Invalid query parameters.', [{ field: 'status', message: `Unknown status ${bad.join(', ')}. Use ${STATUS_FILTERS.join(', ')}.` }]);
  }
  const out = new Set<DueStatus>();
  for (const s of picked) {
    if (s === 'ALL') DUE_STATUSES.forEach((d) => out.add(d));
    else if (s === 'OPEN') DUE_STATUSES.filter((d) => d !== 'COMPLETED').forEach((d) => out.add(d));
    else out.add(s as DueStatus);
  }
  return out;
}

/* ── SQL ────────────────────────────────────────────────────────────────────── */

class Params {
  readonly values: unknown[] = [];
  p(v: unknown): string { this.values.push(v); return `$${this.values.length}`; }
}

interface TypeMap { po: number[]; grn: number[]; seriesTokens: string[]; seriesGrn: number[] }

/**
 * A PO's type -> the GRN type a receipt against it is filed under (`po`/`grn`): same material-category
 * token, an active GRN type first, lowest id first, computed once per request. A PO's type is its
 * Indent Type, or an older PO's legacy PO type (owner, 2026-12-01 evening), so both categories are mapped.
 * p7: a GRN against a PO takes the series of the PO NUMBER first (grn/routes.ts grnNumbering), so
 * `seriesTokens`/`seriesGrn` map each series to its GRN_TYPE (Z/RM/00318 -> RAW MATERIAL ...), the
 * lookup numbering.findLookupIdByToken picks (name, else code; active first, lowest id first). The
 * type-based map is the fallback for a PO number of no series.
 */
async function poToGrnTypeMap(): Promise<TypeMap> {
  const rows = await query<{ id: number; category: string; code: string; name: string; is_active: boolean }>(
    `SELECT id, category, code, name, is_active FROM lookups
      WHERE category IN ('INDENT_TYPE', 'PO_TYPE', 'GRN_TYPE') AND deleted_at IS NULL ORDER BY id`,
  );
  const grnTypes = rows.filter((r) => r.category === 'GRN_TYPE');
  const po: number[] = [];
  const grn: number[] = [];
  for (const t of rows.filter((r) => r.category !== 'GRN_TYPE')) {
    const token = categoryTokenFromText(`${t.code} ${t.name}`);
    const match = grnTypes.find((g) => g.is_active && categoryTokenFromText(`${g.code} ${g.name}`) === token)
      ?? grnTypes.find((g) => categoryTokenFromText(`${g.code} ${g.name}`) === token);
    if (match) { po.push(Number(t.id)); grn.push(Number(match.id)); }
  }
  const tokenOf = (g: { name: string; code: string }) => tryCategoryTokenFromText(g.name) ?? tryCategoryTokenFromText(g.code);
  const seriesTokens: string[] = [];
  const seriesGrn: number[] = [];
  for (const token of CATEGORY_TOKENS) {
    const g = grnTypes.find((r) => r.is_active && tokenOf(r) === token) ?? grnTypes.find((r) => tokenOf(r) === token);
    if (g) { seriesTokens.push(token); seriesGrn.push(Number(g.id)); }
  }
  return { po, grn, seriesTokens, seriesGrn };
}

/**
 * The report's relation `q`: one row per PO line of an issued, uncancelled order, with its due
 * date, source and status as of `today` (a parameter: the database's own CURRENT_DATE is UTC).
 */
function relation(P: Params, today: string, typeMap: TypeMap): string {
  const t = P.p(today);
  return `
  tm AS (
    SELECT m.po_type_id, m.grn_type_id FROM unnest(${P.p(typeMap.po)}::bigint[], ${P.p(typeMap.grn)}::bigint[]) AS m(po_type_id, grn_type_id)
  ),
  ts AS (
    SELECT m.token, m.grn_type_id FROM unnest(${P.p(typeMap.seriesTokens)}::text[], ${P.p(typeMap.seriesGrn)}::bigint[]) AS m(token, grn_type_id)
  ),
  gr AS (
    SELECT gl.po_line_id,
           COUNT(DISTINCT gh.id)::int AS grn_count,
           MIN(gh.grn_date) AS first_grn_d,
           MAX(gh.grn_date) AS last_grn_d,
           (array_agg(gh.grn_no ORDER BY gh.grn_date DESC, gh.id DESC))[1] AS last_grn_no,
           (array_agg(gh.id ORDER BY gh.grn_date DESC, gh.id DESC))[1] AS last_grn_id,
           SUM(COALESCE(gl.accepted_qty, GREATEST(gl.grn_qty - COALESCE(gl.rejected_qty, 0), 0))) AS accepted_qty,
           SUM(COALESCE(gl.rejected_qty, 0)) AS rejected_qty,
           array_agg(DISTINCT gh.grn_type_id) FILTER (WHERE gh.grn_type_id IS NOT NULL) AS grn_type_ids,
           string_agg(DISTINCT gt.name, ', ') AS grn_type_names
      FROM grn_lines gl
      JOIN grn_headers gh ON gh.id = gl.grn_id AND gh.status = 'POSTED'
      LEFT JOIN lookups gt ON gt.id = gh.grn_type_id
     WHERE gl.po_line_id IS NOT NULL
       AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not a receipt
     GROUP BY gl.po_line_id
  ),
  src AS (
    SELECT pis.po_line_id,
           -- p8: an indent of another FY than its PO's carries its FY (numbers restart every 1 April).
           string_agg(DISTINCT ih.indent_no || CASE WHEN ih.financial_year <> poh.financial_year
                        THEN ' (FY ' || ih.financial_year || ')' ELSE '' END, ', ') AS indent_no,
           array_agg(DISTINCT ih.requested_by_user_id) FILTER (WHERE ih.requested_by_user_id IS NOT NULL) AS requester_ids,
           string_agg(DISTINCT ru.employee_name, ', ') AS requested_by
      FROM po_indent_sources pis
      JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
      JOIN purchase_order_lines spl ON spl.id = pis.po_line_id
      JOIN purchase_order_headers poh ON poh.id = spl.po_id
      LEFT JOIN users ru ON ru.id = ih.requested_by_user_id
     GROUP BY pis.po_line_id
  ),
  base AS (
    SELECT v.po_line_id, v.po_id, v.po_no, poh.financial_year, v.po_date AS po_d, v.po_status, v.line_no, v.po_type_id,
           v.supplier_id, s.supplier_name, s.supplier_code,
           v.item_id, v.item_code, COALESCE(i.item_name, '') AS item_name, v.item_description, v.uom_id, u.code AS uom_code,
           v.po_qty, v.received_qty, v.open_pending_qty AS pending_grn_qty, v.open_pending_amount AS pending_amount, v.final_rate,
           v.gst_pct, ${openPendingGstSql('v')} AS pending_gst, ${openPendingTotalSql('v')} AS pending_total,
           v.gross_received_qty, v.qc_accepted_qty AS accepted_qty, v.qc_rejected_qty AS rejected_qty,
           v.qc_hold_qty AS hold_qty, v.qc_pending_qty, v.replacement_received_qty,
           COALESCE(gr.grn_count, 0) AS grn_count,
           gr.last_grn_no, gr.last_grn_id, gr.last_grn_d, gr.first_grn_d,
           v.delivery_date AS line_expected_d, poh.delivery_date AS po_expected_d,
           poh.additional_expected_date AS revised_expected_d,
           i.lead_time_days,
           (v.is_receivable AND v.po_status IN ('OPEN', 'PARTIALLY_RECEIVED')) AS is_open,
           v.is_closed,
           -- Why a line with a balance takes no more receipts: the line was closed for receipt,
           -- or the order short-closed (the balance is not coming).
           CASE WHEN v.is_closed THEN 'CLOSED'
                WHEN v.po_status = 'SHORT_CLOSED' AND v.pending_grn_qty > 0 THEN 'SHORT_CLOSED'
                ELSE v.line_status END AS line_status,
           CASE WHEN v.is_closed THEN NULLIF(pol.closed_reason, '')
                WHEN v.po_status = 'SHORT_CLOSED' THEN NULLIF(poh.close_reason, '') END AS closed_reason,
           i.department_id, d.name AS department_name,
           src.indent_no, src.requester_ids, src.requested_by,
           gr.grn_type_ids, COALESCE(ts.grn_type_id, tm.grn_type_id) AS expected_grn_type_id,
           COALESCE(gr.grn_type_names, egt.name) AS grn_type_name,
           COALESCE(pit.name, pt.name) AS po_type_name
      FROM v_po_line_balance v
      JOIN purchase_order_headers poh ON poh.id = v.po_id
      JOIN purchase_order_lines pol ON pol.id = v.po_line_id
      JOIN suppliers s ON s.id = v.supplier_id
      LEFT JOIN items i ON i.id = v.item_id
      LEFT JOIN lookups u ON u.id = v.uom_id
      LEFT JOIN lookups d ON d.id = i.department_id
      LEFT JOIN lookups pt ON pt.id = v.po_type_id
      LEFT JOIN lookups pit ON pit.id = v.indent_type_id
      LEFT JOIN gr ON gr.po_line_id = v.po_line_id
      LEFT JOIN src ON src.po_line_id = v.po_line_id
      LEFT JOIN tm ON tm.po_type_id = COALESCE(v.indent_type_id, v.po_type_id)
      LEFT JOIN ts ON ts.token = upper(substring(btrim(v.po_no) from '^Z/([A-Za-z]{2})/'))
      LEFT JOIN lookups egt ON egt.id = COALESCE(ts.grn_type_id, tm.grn_type_id)
     WHERE v.po_status NOT IN ('DRAFT', 'CANCELLED')
  ),
  dated AS (
    SELECT b.*,
           CASE WHEN b.line_expected_d IS NOT NULL THEN 'PO_LINE_EXPECTED_DATE'
                WHEN b.po_expected_d IS NOT NULL THEN 'PO_EXPECTED_DATE'
                WHEN b.lead_time_days IS NOT NULL THEN 'ITEM_LEAD_TIME'
                ELSE 'NONE' END AS due_date_source,
           COALESCE(b.line_expected_d, b.po_expected_d, b.po_d + b.lead_time_days) AS due_d
      FROM base b
  ),
  q AS (
    SELECT x.*,
           CASE WHEN NOT x.is_open THEN 'COMPLETED'
                WHEN x.due_d IS NULL THEN 'NO_DUE_DATE'
                WHEN x.due_d < ${t}::date THEN 'OVERDUE'
                WHEN x.due_d = ${t}::date THEN 'DUE_TODAY'
                ELSE 'UPCOMING' END AS due_status,
           CASE WHEN x.is_open AND x.due_d >= ${t}::date THEN (x.due_d - ${t}::date) END AS days_remaining,
           CASE WHEN x.is_open AND x.due_d < ${t}::date THEN (${t}::date - x.due_d) END AS overdue_days
      FROM dated x
  )`;
}

/** Every filter but the status, as conditions on `q`. */
function filterConditions(P: Params, f: DueQuery): string[] {
  const c: string[] = [];
  const like = (v: string) => P.p(`%${v.toLowerCase()}%`);
  if (f.supplierId?.length) c.push(`q.supplier_id = ANY(${P.p(f.supplierId)}::bigint[])`);
  if (f.poId?.length) c.push(`q.po_id = ANY(${P.p(f.poId)}::bigint[])`);
  if (f.poNo) c.push(`lower(q.po_no) LIKE ${like(f.poNo)}`);
  if (f.fy?.length) c.push(`q.financial_year = ANY(${P.p(f.fy)}::text[])`);
  if (f.itemId?.length) c.push(`q.item_id = ANY(${P.p(f.itemId)}::bigint[])`);
  if (f.uomId?.length) c.push(`q.uom_id = ANY(${P.p(f.uomId)}::bigint[])`);
  if (f.itemCode) c.push(`lower(q.item_code) LIKE ${like(f.itemCode)}`);
  if (f.itemName) {
    const p = like(f.itemName);
    c.push(`(lower(q.item_name) LIKE ${p} OR lower(q.item_description) LIKE ${p})`);
  }
  if (f.search) {
    const p = like(f.search);
    c.push(`(lower(q.po_no) LIKE ${p} OR lower(q.supplier_name) LIKE ${p} OR lower(q.item_code) LIKE ${p} ` +
      `OR lower(q.item_name) LIKE ${p} OR lower(q.item_description) LIKE ${p} OR lower(COALESCE(q.indent_no, '')) LIKE ${p})`);
  }
  if (f.requestedBy?.length) c.push(`q.requester_ids && ${P.p(f.requestedBy)}::bigint[]`);
  if (f.departmentId?.length) c.push(`q.department_id = ANY(${P.p(f.departmentId)}::bigint[])`);
  if (f.grnTypeId?.length) {
    const p = P.p(f.grnTypeId);
    c.push(`(q.grn_type_ids && ${p}::bigint[] OR q.expected_grn_type_id = ANY(${p}::bigint[]))`);
  }
  if (f.grnDateFrom || f.grnDateTo) {
    const from = f.grnDateFrom ? ` AND gh.grn_date >= ${P.p(f.grnDateFrom)}::date` : '';
    const to = f.grnDateTo ? ` AND gh.grn_date <= ${P.p(f.grnDateTo)}::date` : '';
    // A line removed from its GRN (migration 147) is not a receipt.
    c.push(`EXISTS (SELECT 1 FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id AND gh.status = 'POSTED'
                     WHERE gl.po_line_id = q.po_line_id AND gl.voided_at IS NULL${from}${to})`);
  }
  if (f.dueFrom) c.push(`q.due_d >= ${P.p(f.dueFrom)}::date`);
  if (f.dueTo) c.push(`q.due_d <= ${P.p(f.dueTo)}::date`);
  if (f.poDateFrom) c.push(`q.po_d >= ${P.p(f.poDateFrom)}::date`);
  if (f.poDateTo) c.push(`q.po_d <= ${P.p(f.poDateTo)}::date`);
  return c;
}

const where = (conds: string[]): string => (conds.length ? `WHERE ${conds.join(' AND ')}` : '');

const LINE_COLUMNS = `
  q.po_line_id, q.po_id, q.po_no, q.financial_year, to_char(q.po_d, 'YYYY-MM-DD') AS po_date, q.po_status, q.line_no, q.po_type_name,
  q.supplier_id, q.supplier_name, q.supplier_code,
  q.item_id, q.item_code, q.item_name, q.item_description, q.uom_code,
  q.po_qty, q.received_qty, q.gross_received_qty, q.accepted_qty, q.rejected_qty, q.hold_qty, q.qc_pending_qty, q.replacement_received_qty,
  -- Pending receivable: what an open line still awaits. A completed line awaits nothing; the balance
  -- a closed line or a short-closed order will never receive is shown apart (closed_balance_qty).
  CASE WHEN q.is_open THEN q.pending_grn_qty ELSE 0 END AS pending_grn_qty,
  CASE WHEN q.is_open THEN q.pending_amount ELSE 0 END AS pending_amount,
  CASE WHEN q.is_open THEN 0 ELSE GREATEST(q.po_qty - q.received_qty, 0) END AS closed_balance_qty,
  q.closed_reason, q.final_rate,
  q.grn_count, q.last_grn_no, q.last_grn_id, to_char(q.last_grn_d, 'YYYY-MM-DD') AS last_grn_date, to_char(q.first_grn_d, 'YYYY-MM-DD') AS first_grn_date,
  to_char(q.due_d, 'YYYY-MM-DD') AS due_date, q.due_date_source, q.due_status, q.days_remaining, q.overdue_days,
  to_char(q.line_expected_d, 'YYYY-MM-DD') AS line_expected_date, to_char(q.po_expected_d, 'YYYY-MM-DD') AS po_expected_date,
  to_char(q.revised_expected_d, 'YYYY-MM-DD') AS revised_expected_date, q.lead_time_days,
  q.is_open, q.is_closed, q.line_status,
  q.department_id, q.department_name, q.indent_no, q.requested_by, q.grn_type_name`;

const STATUS_RANK = `CASE q.due_status WHEN 'OVERDUE' THEN 0 WHEN 'DUE_TODAY' THEN 1 WHEN 'UPCOMING' THEN 2 WHEN 'NO_DUE_DATE' THEN 3 ELSE 4 END`;

function lineOrder(f: DueQuery): string {
  const dir = f.sortDir === 'desc' ? 'DESC' : 'ASC';
  const tail = 'q.po_d, q.po_no, q.line_no, q.po_line_id';
  switch (f.sortBy) {
    case 'po_date': return `q.po_d ${dir}, q.po_no, q.line_no, q.po_line_id`;
    case 'po_no': return `q.po_no ${dir}, q.line_no, q.po_line_id`;
    case 'supplier': return `q.supplier_name ${dir}, ${tail}`;
    case 'item': return `q.item_code ${dir}, ${tail}`;
    case 'pending_qty': return `q.pending_grn_qty ${dir}, ${tail}`;
    case 'overdue_days': return `q.overdue_days ${dir} NULLS LAST, ${tail}`;
    // Most urgent first: overdue (longest late first), due today, upcoming (soonest first),
    // undated (oldest order first), completed (latest receipt first).
    default: return f.sortDir === 'desc'
      ? `${STATUS_RANK} DESC, q.due_d DESC NULLS LAST, ${tail}`
      : `${STATUS_RANK}, q.due_d NULLS LAST, CASE WHEN q.due_status = 'COMPLETED' THEN q.last_grn_d END DESC NULLS LAST, ${tail}`;
  }
}

const GROUP_MEASURES = `
  COUNT(*)::int AS line_count,
  COUNT(*) FILTER (WHERE q.is_open)::int AS open_lines,
  COUNT(*) FILTER (WHERE q.due_status = 'OVERDUE')::int AS overdue_lines,
  COUNT(*) FILTER (WHERE q.due_status = 'DUE_TODAY')::int AS due_today_lines,
  COUNT(*) FILTER (WHERE q.due_status = 'UPCOMING')::int AS upcoming_lines,
  COUNT(*) FILTER (WHERE q.due_status = 'NO_DUE_DATE')::int AS no_due_date_lines,
  COUNT(*) FILTER (WHERE q.due_status = 'COMPLETED')::int AS completed_lines,
  COALESCE(SUM(q.po_qty), 0) AS ordered_qty,
  COALESCE(SUM(q.received_qty), 0) AS received_qty,
  COALESCE(SUM(q.pending_grn_qty) FILTER (WHERE q.is_open), 0) AS pending_qty,
  COALESCE(SUM(q.pending_amount) FILTER (WHERE q.is_open), 0) AS pending_amount,
  to_char(MIN(q.due_d) FILTER (WHERE q.is_open), 'YYYY-MM-DD') AS next_due_date,
  MAX(q.overdue_days) AS max_overdue_days,
  COUNT(DISTINCT q.po_id)::int AS po_count,
  to_char(MAX(q.last_grn_d), 'YYYY-MM-DD') AS last_grn_date,
  array_agg(q.po_line_id) AS line_ids`;

const GROUPS: Record<Exclude<DueView, 'line'>, { keys: string; select: string; order: string }> = {
  supplier: {
    keys: 'q.supplier_id, q.supplier_name, q.supplier_code',
    select: 'q.supplier_id, q.supplier_name, q.supplier_code, COUNT(DISTINCT q.item_id)::int AS item_count',
    order: 'g.overdue_lines DESC, g.pending_qty DESC, g.supplier_name, g.supplier_id',
  },
  po: {
    keys: 'q.po_id, q.po_no, q.financial_year, q.po_d, q.po_status, q.supplier_id, q.supplier_name',
    select: `q.po_id, q.po_no, q.financial_year, to_char(q.po_d, 'YYYY-MM-DD') AS po_date, q.po_status, q.supplier_id, q.supplier_name,
             CASE WHEN bool_and(NOT q.is_open) THEN 'COMPLETED'
                  WHEN bool_or(q.received_qty > 0) THEN 'PARTIALLY_RECEIVED'
                  ELSE 'AWAITING_RECEIPT' END AS receipt_status`,
    order: 'g.overdue_lines DESC, g.next_due_date NULLS LAST, g.po_date, g.po_no, g.po_id',
  },
  item: {
    keys: 'q.item_id, q.item_code, q.item_name, q.item_description, q.uom_code',
    select: `q.item_id, q.item_code, q.item_name, q.item_description, q.uom_code,
             COUNT(DISTINCT q.supplier_id)::int AS supplier_count`,
    order: 'g.overdue_lines DESC, g.pending_qty DESC, g.item_code, g.item_id',
  },
};

interface StatusRow { due_status: DueStatus; due_date_source: DueDateSource; lines: number; pending_qty: string; pending_amount: string; ordered_qty: string; received_qty: string }

export interface DueSummary {
  statusCounts: Record<DueStatus, { lines: number; pendingQty: string; pendingAmount: string }>;
  /** Pending lines (every status but Completed) by where their due date came from. */
  sourceCounts: Record<DueDateSource, number>;
  totals: { lines: number; orderedQty: string; receivedQty: string; pendingQty: string; pendingAmount: string; poCount: number; supplierCount: number; itemCount: number; byUom?: { uomId: number | null; uom: string | null; pendingQty: string; orderedQty: string; receivedQty: string }[] };
}

const add = (a: string, b: string | number | null | undefined): string => {
  // Quantities carry 4 decimals and amounts 2: sum as scaled integers so nothing drifts.
  const scale = 10_000;
  return String((Math.round(Number(a) * scale) + Math.round(Number(b ?? 0) * scale)) / scale);
};

export interface DueResult {
  today: string;
  view: DueView;
  rows: Record<string, unknown>[];
  total: number;
  summary: DueSummary;
}

/** Runs the report for `f` as of `today` (rows paged unless `all`). */
export async function runDueReport(f: DueQuery, today: string, opts: { all?: boolean } = {}): Promise<DueResult> {
  const statuses = statusSet(f.status);
  const typeMap = await poToGrnTypeMap();

  // 1. Counts per status and due-date source under every filter but the status (the chips).
  const P1 = new Params();
  const rel1 = relation(P1, today, typeMap);
  const counts = await query<StatusRow>(
    `WITH ${rel1}
     SELECT q.due_status, q.due_date_source, COUNT(*)::int AS lines,
            COALESCE(SUM(q.pending_grn_qty) FILTER (WHERE q.is_open), 0) AS pending_qty,
            COALESCE(SUM(q.pending_amount) FILTER (WHERE q.is_open), 0) AS pending_amount,
            COALESCE(SUM(q.po_qty), 0) AS ordered_qty, COALESCE(SUM(q.received_qty), 0) AS received_qty
       FROM q ${where(filterConditions(P1, f))}
      GROUP BY q.due_status, q.due_date_source`,
    P1.values,
  );
  const statusCounts = Object.fromEntries(DUE_STATUSES.map((s) => [s, { lines: 0, pendingQty: '0', pendingAmount: '0' }])) as DueSummary['statusCounts'];
  const sourceCounts = Object.fromEntries(DUE_DATE_SOURCES.map((s) => [s, 0])) as DueSummary['sourceCounts'];
  const totals: DueSummary['totals'] = { lines: 0, orderedQty: '0', receivedQty: '0', pendingQty: '0', pendingAmount: '0', poCount: 0, supplierCount: 0, itemCount: 0 };
  for (const r of counts) {
    const sc = statusCounts[r.due_status];
    sc.lines += Number(r.lines);
    sc.pendingQty = add(sc.pendingQty, r.pending_qty);
    sc.pendingAmount = add(sc.pendingAmount, r.pending_amount);
    if (r.due_status !== 'COMPLETED') sourceCounts[r.due_date_source] += Number(r.lines);
    if (statuses.has(r.due_status)) {
      totals.lines += Number(r.lines);
      totals.orderedQty = add(totals.orderedQty, r.ordered_qty);
      totals.receivedQty = add(totals.receivedQty, r.received_qty);
      totals.pendingQty = add(totals.pendingQty, r.pending_qty);
      totals.pendingAmount = add(totals.pendingAmount, r.pending_amount);
    }
  }

  // 2. The rows (lines or groups) under every filter, the status included.
  const filtered = () => {
    const P = new Params();
    const rel = relation(P, today, typeMap);
    const conds = filterConditions(P, f);
    conds.push(`q.due_status = ANY(${P.p([...statuses])}::text[])`);
    return { P, rel, conds };
  };
  const d = filtered();
  const distinct = await query<{ po_count: number; supplier_count: number; item_count: number }>(
    `WITH ${d.rel}
     SELECT COUNT(DISTINCT q.po_id)::int AS po_count, COUNT(DISTINCT q.supplier_id)::int AS supplier_count,
            COUNT(DISTINCT q.item_id)::int AS item_count
       FROM q ${where(d.conds)}`,
    d.P.values,
  );
  const byUomRows = await query<{ uom_id: number | string | null; uom: string | null; pending_qty: string; ordered_qty: string; received_qty: string }>(
    `WITH ${d.rel}
     SELECT q.uom_id, q.uom_code AS uom,
            COALESCE(SUM(q.pending_grn_qty) FILTER (WHERE q.is_open), 0)::text AS pending_qty,
            COALESCE(SUM(q.po_qty), 0)::text AS ordered_qty,
            COALESCE(SUM(q.received_qty), 0)::text AS received_qty
       FROM q ${where(d.conds)}
      GROUP BY q.uom_id, q.uom_code
      ORDER BY COALESCE(SUM(q.pending_grn_qty) FILTER (WHERE q.is_open), 0) DESC, q.uom_code NULLS LAST`,
    d.P.values,
  );
  totals.byUom = byUomRows.map((r) => ({
    uomId: r.uom_id == null ? null : Number(r.uom_id),
    uom: r.uom,
    pendingQty: r.pending_qty,
    orderedQty: r.ordered_qty,
    receivedQty: r.received_qty,
  }));
  totals.poCount = Number(distinct[0]?.po_count ?? 0);
  totals.supplierCount = Number(distinct[0]?.supplier_count ?? 0);
  totals.itemCount = Number(distinct[0]?.item_count ?? 0);

  const paging = (P: Params) => (opts.all
    ? `LIMIT ${P.p(XLSX_ROW_CAP)}`
    : `LIMIT ${P.p(f.pageSize)} OFFSET ${P.p((f.page - 1) * f.pageSize)}`);

  if (f.view === 'line') {
    const l = filtered();
    const rows = await query(
      `WITH ${l.rel}
       SELECT ${LINE_COLUMNS} FROM q ${where(l.conds)}
        ORDER BY ${lineOrder(f)}
        ${paging(l.P)}`,
      l.P.values,
    );
    return { today, view: f.view, rows, total: totals.lines, summary: { statusCounts, sourceCounts, totals } };
  }

  const g = GROUPS[f.view];
  const gq = filtered();
  const rows = await query<Record<string, unknown> & { line_ids?: unknown; group_total?: number }>(
    `WITH ${gq.rel},
     g AS (SELECT ${g.select}, ${GROUP_MEASURES} FROM q ${where(gq.conds)} GROUP BY ${g.keys})
     SELECT g.*, COUNT(*) OVER ()::int AS group_total,
            (SELECT COUNT(DISTINCT gl.grn_id)::int FROM grn_lines gl
               JOIN grn_headers gh ON gh.id = gl.grn_id AND gh.status = 'POSTED'
              WHERE gl.po_line_id = ANY(g.line_ids)
                AND gl.voided_at IS NULL) AS grn_count -- a removed line (migration 147) is not a receipt
       FROM g
      ORDER BY ${g.order}
      ${paging(gq.P)}`,
    gq.P.values,
  );
  let total = Number(rows[0]?.group_total ?? 0);
  if (rows.length === 0 && f.page > 1) {
    // Past the last page: the window count saw no row, so count the groups on their own.
    const c = filtered();
    const n = await query<{ n: number }>(
      `WITH ${c.rel} SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM q ${where(c.conds)} GROUP BY ${g.keys}) z`,
      c.P.values,
    );
    total = Number(n[0]?.n ?? 0);
  }
  for (const r of rows) { delete r.line_ids; delete r.group_total; }
  return { today, view: f.view, rows, total, summary: { statusCounts, sourceCounts, totals } };
}

/* ── Routes ─────────────────────────────────────────────────────────────────── */

router.get(
  '/',
  requirePermission('grn.view'),
  validateQuery(dueQuerySchema),
  asyncHandler(async (_req, res: Response) => {
    const f = parsedQuery<DueQuery>(res);
    const r = await runDueReport(f, istToday());
    sendPage(res, r.rows, r.total, f.page, f.pageSize, { today: r.today, view: r.view, ...r.summary });
  }),
);

const col = (key: string, label: string, type: ReportColumn['type'], total = false): ReportColumn => ({ key, label, type, ...(total ? { total } : {}) });

const EXPORT_COLUMNS: Record<DueView, ReportColumn[]> = {
  line: [
    col('supplier_name', 'Supplier', 'text'), col('supplier_code', 'Supplier Code', 'code'),
    col('po_no', 'PO No', 'code'), col('financial_year', 'FY', 'code'), col('po_date', 'PO Date', 'date'), col('po_status_text', 'PO Status', 'text'),
    col('line_no', 'Line', 'int'), col('item_code', 'Item Code', 'code'), col('item_name', 'Item Name', 'text'),
    col('item_description', 'Item Description', 'text'), col('uom_code', 'UOM', 'uom'),
    col('po_qty', 'Ordered Qty', 'qty', true), col('received_qty', 'Received Qty (posted GRNs)', 'qty', true),
    col('accepted_qty', 'QC Accepted Qty', 'qty'), col('rejected_qty', 'QC Rejected Qty', 'qty'), col('hold_qty', 'QC Hold Qty', 'qty'),
    col('pending_grn_qty', 'Pending Receivable Qty', 'qty', true), col('pending_amount', 'Pending Value', 'money', true),
    col('line_status_text', 'Receipt Status', 'text'), col('closed_balance_qty', 'Closed Balance (not coming)', 'qty'),
    col('closed_reason', 'Close Reason', 'text'),
    col('grn_count', 'GRNs', 'int'), col('last_grn_no', 'Last GRN No', 'code'), col('last_grn_date', 'Last GRN Date', 'date'),
    col('due_date_text', 'GRN Due Date', 'text'), col('due_source_text', 'Due Date Source', 'text'),
    col('days_remaining', 'Days Remaining', 'days'), col('overdue_days', 'Overdue Days', 'days'),
    col('due_status_text', 'Due Status', 'text'), col('revised_expected_date', 'Additional Expected Date (info)', 'date'),
    col('indent_no', 'Indent No', 'code'), col('requested_by', 'Requested By', 'text'),
    col('department_name', 'Department', 'text'), col('grn_type_name', 'GRN Type', 'text'),
  ],
  supplier: [
    col('supplier_name', 'Supplier', 'text'), col('supplier_code', 'Supplier Code', 'code'),
    col('po_count', 'POs', 'int'), col('item_count', 'Items', 'int'), col('line_count', 'Lines', 'int', true),
    col('open_lines', 'Pending Lines', 'int', true), col('overdue_lines', 'Overdue', 'int', true), col('due_today_lines', 'Due Today', 'int', true),
    col('upcoming_lines', 'Upcoming', 'int', true), col('no_due_date_lines', 'No Due Date', 'int', true), col('completed_lines', 'Completed', 'int', true),
    col('ordered_qty', 'Ordered Qty', 'qty', true), col('received_qty', 'Received Qty', 'qty', true),
    col('pending_qty', 'Pending Receivable Qty', 'qty', true), col('pending_amount', 'Pending Value', 'money', true),
    col('next_due_date', 'Next Due Date', 'date'), col('max_overdue_days', 'Max Overdue Days', 'days'),
    col('grn_count', 'GRNs', 'int'), col('last_grn_date', 'Last GRN Date', 'date'),
  ],
  po: [
    col('po_no', 'PO No', 'code'), col('financial_year', 'FY', 'code'), col('po_date', 'PO Date', 'date'), col('po_status_text', 'PO Status', 'text'),
    col('receipt_status_text', 'Receipt Status (these lines)', 'text'), col('supplier_name', 'Supplier', 'text'),
    col('line_count', 'Lines', 'int', true), col('open_lines', 'Pending Lines', 'int', true), col('overdue_lines', 'Overdue', 'int', true),
    col('due_today_lines', 'Due Today', 'int', true), col('upcoming_lines', 'Upcoming', 'int', true),
    col('no_due_date_lines', 'No Due Date', 'int', true), col('completed_lines', 'Completed', 'int', true),
    col('ordered_qty', 'Ordered Qty', 'qty', true), col('received_qty', 'Received Qty', 'qty', true),
    col('pending_qty', 'Pending Receivable Qty', 'qty', true), col('pending_amount', 'Pending Value', 'money', true),
    col('next_due_date', 'Next Due Date', 'date'), col('max_overdue_days', 'Max Overdue Days', 'days'),
    col('grn_count', 'GRNs', 'int'), col('last_grn_date', 'Last GRN Date', 'date'),
  ],
  item: [
    col('item_code', 'Item Code', 'code'), col('item_name', 'Item Name', 'text'), col('item_description', 'Item Description', 'text'),
    col('uom_code', 'UOM', 'uom'), col('supplier_count', 'Suppliers', 'int'), col('po_count', 'POs', 'int'),
    col('line_count', 'Lines', 'int', true), col('open_lines', 'Pending Lines', 'int', true), col('overdue_lines', 'Overdue', 'int', true),
    col('due_today_lines', 'Due Today', 'int', true), col('upcoming_lines', 'Upcoming', 'int', true),
    col('no_due_date_lines', 'No Due Date', 'int', true), col('completed_lines', 'Completed', 'int', true),
    col('ordered_qty', 'Ordered Qty', 'qty', true), col('received_qty', 'Received Qty', 'qty', true),
    col('pending_qty', 'Pending Receivable Qty', 'qty', true), col('pending_amount', 'Pending Value', 'money', true),
    col('next_due_date', 'Next Due Date', 'date'), col('max_overdue_days', 'Max Overdue Days', 'days'),
    col('grn_count', 'GRNs', 'int'), col('last_grn_date', 'Last GRN Date', 'date'),
  ],
};

const VIEW_TITLE: Record<DueView, string> = {
  line: 'GRN Due & Pending Receipt - PO lines',
  supplier: 'GRN Due & Pending Receipt - supplier-wise',
  po: 'GRN Due & Pending Receipt - PO-wise',
  item: 'GRN Due & Pending Receipt - item-wise',
};

const PO_STATUS_TEXT: Record<string, string> = {
  OPEN: 'Open', PARTIALLY_RECEIVED: 'Partially received', COMPLETED: 'Completed', SHORT_CLOSED: 'Short-closed',
  AWAITING_RECEIPT: 'Awaiting receipt', CLOSED: 'Closed for receipt',
};
const dmy = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** The active filters in words, for the workbook's heading. */
function filterWords(f: DueQuery, today: string): string[] {
  const statuses = [...statusSet(f.status)];
  const words = [`As of ${dmy(today)} (India)`,
    `Status: ${statuses.length === DUE_STATUSES.length ? 'All' : statuses.map((s) => DUE_STATUS_LABEL[s]).join(', ')}`];
  const ids = (label: string, v?: number[]) => { if (v?.length) words.push(`${label}: ${v.length} selected`); };
  ids('Supplier', f.supplierId); ids('PO', f.poId); ids('Item', f.itemId); ids('Requested By', f.requestedBy);
  ids('Department', f.departmentId); ids('GRN Type', f.grnTypeId);
  if (f.poNo) words.push(`PO No contains "${f.poNo}"`);
  if (f.itemCode) words.push(`Item Code contains "${f.itemCode}"`);
  if (f.itemName) words.push(`Item Name contains "${f.itemName}"`);
  if (f.search) words.push(`Search "${f.search}"`);
  if (f.grnDateFrom || f.grnDateTo) words.push(`GRN date ${f.grnDateFrom ? dmy(f.grnDateFrom) : '…'} to ${f.grnDateTo ? dmy(f.grnDateTo) : '…'}`);
  if (f.dueFrom || f.dueTo) words.push(`Due date ${f.dueFrom ? dmy(f.dueFrom) : '…'} to ${f.dueTo ? dmy(f.dueTo) : '…'}`);
  if (f.poDateFrom || f.poDateTo) words.push(`PO date ${f.poDateFrom ? dmy(f.poDateFrom) : '…'} to ${f.poDateTo ? dmy(f.poDateTo) : '…'}`);
  return words;
}

router.get(
  '/export',
  requirePermission('grn.view'),
  requireAnyPermission('grn.export', 'po.export'),
  validateQuery(dueQuerySchema),
  asyncHandler(async (req, res: Response) => {
    const f = parsedQuery<DueQuery>(res);
    const today = istToday();
    const r = await runDueReport(f, today, { all: true });
    const rows: Record<string, unknown>[] = r.rows.map((row) => ({
      ...row,
      po_status_text: PO_STATUS_TEXT[String(row.po_status)] ?? row.po_status,
      receipt_status_text: PO_STATUS_TEXT[String(row.receipt_status)] ?? row.receipt_status,
      line_status_text: PO_STATUS_TEXT[String(row.line_status)] ?? row.line_status,
      due_status_text: DUE_STATUS_LABEL[row.due_status as DueStatus] ?? row.due_status,
      due_source_text: DUE_SOURCE_LABEL[row.due_date_source as DueDateSource] ?? row.due_date_source,
      due_date_text: row.due_date ? dmy(String(row.due_date)) : 'No due date',
    }));
    const columns = EXPORT_COLUMNS[f.view];
    const s = r.summary.totals;
    const totals: Record<string, string | number | null> = {
      po_qty: s.orderedQty, received_qty: s.receivedQty, pending_grn_qty: s.pendingQty, pending_amount: s.pendingAmount,
      ordered_qty: s.orderedQty, pending_qty: s.pendingQty, line_count: s.lines,
    };
    for (const c of columns) {
      if (c.total && !(c.key in totals)) totals[c.key] = rows.reduce((a, x) => a + Number(x[c.key] ?? 0), 0);
    }
    const sc = r.summary.sourceCounts;
    const notes = [
      'GRN Due Date: the PO line\'s expected date, else the PO\'s expected delivery date, else PO date + the item\'s lead time (Item Master). ' +
        'No supplier-specific lead time exists in the ERP. A line none of these dates is marked "No due date"; no date is assumed.',
      'Pending Receivable Qty = Ordered − Accepted Qty counted against the PO on POSTED GRNs (QC rejected and hold quantities return to pending; cancelled GRNs count for nothing).',
      'A partial receipt keeps the line pending. A PO is complete only when every line is received, closed or the order is short-closed.',
      `Pending lines by due-date source: PO line expected date ${sc.PO_LINE_EXPECTED_DATE}, PO expected date ${sc.PO_EXPECTED_DATE}, item lead time ${sc.ITEM_LEAD_TIME}, no due date ${sc.NONE}.`,
    ];
    if (r.total > XLSX_ROW_CAP) notes.unshift(`Only the first ${XLSX_ROW_CAP.toLocaleString('en-IN')} of ${r.total.toLocaleString('en-IN')} rows are in this file: narrow the filters.`);
    const def: ReportDef = {
      key: `grn-due-${f.view}`, group: 'store', title: VIEW_TITLE[f.view],
      description: 'GRN due dates and pending receivable quantities per purchase-order line.',
      source: 'Purchase order lines, posted GRNs, Item Master lead time', view: ['grn.view'], exportRights: ['grn.export', 'po.export'],
      search: [], searchHint: '', columns, orderBy: '', emptyNote: 'No purchase-order lines match these filters.', base: () => '',
    };
    const buf = await registerXlsx({
      def, rows, total: r.total, totals, notes, filters: filterWords(f, today),
      company: await loadCompanySettings(), generatedBy: req.user?.employeeName ?? '', now: new Date(),
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition(`GRN Due ${f.view} ${today}`, 'xlsx'));
    res.setHeader('X-Report-Rows', String(r.total));
    res.setHeader('Access-Control-Expose-Headers', 'X-Report-Rows, Content-Disposition');
    res.send(buf);
  }),
);

export default router;
