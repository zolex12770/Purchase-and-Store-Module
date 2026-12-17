/**
 * Purchase Indent — header/detail document with approval workflow (SRS §10).
 *
 * Lifecycle: DRAFT → PENDING_APPROVAL → APPROVED | REJECTED (→ CLOSED when fully
 * ordered). Transitions are enforced by `domain/status.ts`; balances come from
 * `v_indent_line_balance` (ADR-005). A rejection always carries its reason, and an
 * approved indent is protected from further editing (SRS §10).
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, withSnapshot, txQuery, txQueryOne, SqlBuilder, itemPendingGrnJoin } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, resolveSort, offsetOf, idParam, csvArray, csvIdArray,
} from '../../core/http.js';
import { NotFoundError, BusinessRuleError, ValidationError, AuthorizationError, AppError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission, hasPermission, type AuthUser } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { idempotent } from '../../core/idempotency.js';
import {
  nextDocumentNumber, dateStamp, timeStamp, toDateOnly,
  CATEGORY_PREFIXES, resolveCategoryTokenForDocument, seriesOfDocumentNo, tryResolveCategoryToken,
} from '../../domain/numbering.js';
import {
  assertIndentTransition, assertIndentEditable, assertNotAlready, type IndentStatus,
} from '../../domain/status.js';
import { dec, toQty, toRate } from '../../domain/money.js';
import { lineQtySchema, itemUnitCodes, assertWholeUnitQuantities, assertDocumentTotalsFit } from '../../domain/quantity-input.js';
import { expectedUpdatedAtSchema, assertUnchangedSince } from '../../domain/edit-version.js';
import { itemLineScope } from '../../domain/item-scope.js';
import { docTotalsByUom, totalsByUom, type UomTotal } from '../../domain/pending.js';
import { sendDocumentHtml, sendDocumentPdf, sendDocumentXlsx } from '../documents/routes.js'; // p2-docs
import {
  resolveIndentAuthority, awaitingApprovalBySql, decidableIndentSql, approvalSnapshot,
} from '../../domain/indent-approval.js';
import {
  checkIndentItemTypes, itemTypeRule, type LineTypeIssue, type TypedItem,
} from '../../domain/indent-item-type.js';
import lineRoutes from './line-routes.js';
import { writeLineHistory } from '../../domain/indent-line-approval.js';
import { resolveRequester } from '../../domain/requester.js';
import { isItemMasterIndentType, columnLHasIndentTypes } from '../../domain/item-master-indent-types.js';
import { addContains, containsText, fyFilter, addFyFilter } from '../../domain/list-filters.js';
import { assertDateInFinancialYear } from '../../domain/financial-year.js';
import { istToday } from '../../domain/grn-due.js';
import { indentEditDecision, indentPurchaseOrders, isAmendableIndentStatus } from '../../domain/indent-edit-rights.js';
import { recomputeIndentClosure } from '../../domain/quantities.js';
import { setHistoryReason } from '../../core/actor-context.js';
import { diffFields, diffLines, amendReasonProblem } from '../../core/line-diff.js';
import { amendLineLocks, indentLineSnapshots, saveAmendedIndentLines, INDENT_LINE_FIELDS } from './amend.js';
import { machineScope, type MachineScope } from '../urs/machines.js';
import { ursInputSchema, ursByIndentLine } from '../urs/service.js';
import { indentLinesUrsApplies } from '../urs/department.js';
import { assertIndentUrsComplete, machineForLine, machineParams, saveIndentLinesUrs } from './urs-lines.js';
import { kickVendorSelectionWriteback } from '../vendor-selection-writeback/worker.js';

const router = Router();

// Line work (pending-for-PO screen, HOD line decisions, line close/reopen, migration 067):
// mounted first, so '/lines/approve' is never read as the transition '/:id/approve'.
router.use(lineRoutes);

/* ── Shared list query ──────────────────────────────────────────────────────── */

const SORTABLE: Record<string, string> = {
  indentNo: 'h.indent_no',
  indentDate: 'h.indent_date',
  financialYear: 'h.financial_year',
  status: 'h.status',
  createdAt: 'h.created_at',
  totalValue: 'b.total_estimated_value',
};

/** The list's query; its Export accepts exactly the same (io/datasets.ts). */
export const listSchema = listQuerySchema.extend({
  status: csvArray,
  indentTypeId: csvIdArray,
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  supplierId: csvIdArray,
  userId: csvIdArray,
  requesterUserId: csvArray,
  requesterName: z.string().trim().optional(),
  hodId: csvIdArray,
  itemId: csvIdArray,
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  pendingOnly: z.enum(['true', 'false']).optional(),
  /** Indents with quantity still awaiting a PO (the "Approved Qty Awaiting PO" KPI). The KPI
      drilled here before this filter existed, and the list showed all 1,814 indents. */
  eligibleOnly: z.enum(['true', 'false']).optional(),
  /** The indents the "Total Indents" KPI counts: every one but cancelled. */
  excludeCancelled: z.enum(['true', 'false']).optional(),
  /** Awaiting the current user's approval. */
  awaitingMyApproval: z.enum(['true', 'false']).optional(),
  /** Owner, 2-Dec (common filters): indent number contains. */
  docNo: containsText,
  /** The HOD line-approval roll-up (v_indent_header_balance.approval_state): PENDING_HOD, PARTIALLY_PENDING, APPROVED, REJECTED … */
  approvalStatus: csvArray,
  /** p8: financial year(s) of the indent ('2026-27'); numbers restart every 1 April. */
  fy: fyFilter,
  /** p17: unit(s) of measure: indents with a line in these units, their tiles those lines only. */
  uomId: csvIdArray,
  /** p17: indents with a line still pending past its target date (v_indent_line_balance.overdue). */
  overdue: z.enum(['true', 'false']).optional(),
  /** Source indicator: MANUAL indent vs AUTO_REORDER indent. */
  indentSource: z.enum(['MANUAL', 'AUTO_REORDER']).optional(),
});

/** The list's filters (paging and sort aside): what the indent KPIs count by, too. */
export type IndentListFilter = Omit<z.infer<typeof listSchema>, 'page' | 'pageSize' | 'sortBy' | 'sortDir'>;

/**
 * The indent lines the list's item filters select (item, unit of measure), as a condition on
 * `line`; '' when none is set (domain/item-scope.ts). Department, cost centre and HOD stay the
 * indent's own, as the list has always filtered them: a line copies its item's department
 * (create, below), and the KPIs that filtered on that copy counted an indent of another
 * department that the list they opened did not show (2026-10-17 review).
 */
export const indentLineScope = (q: IndentListFilter, b: SqlBuilder, line: string): string =>
  itemLineScope({ itemId: q.itemId, uomId: q.uomId }, b, line);

export function buildIndentFilter(q: IndentListFilter, currentUserId?: number): SqlBuilder {
  const b = new SqlBuilder();
  b.addIn('h.status', q.status);
  if (q.excludeCancelled === 'true') b.addRaw("h.status <> 'CANCELLED'");
  if (q.awaitingMyApproval === 'true' && currentUserId) {
    b.addRaw(awaitingApprovalBySql(b.push(currentUserId), 'h'));
  }
  // "Awaiting purchase order" asks it of a line the item filter selects, so the indents
  // listed are those holding the quantity the "Approved Qty Awaiting PO" card adds up.
  const scope = indentLineScope(q, b, 'l');
  const inScope = scope ? ` AND ${scope}` : '';
  if (q.eligibleOnly === 'true') {
    b.addRaw(`EXISTS (SELECT 1 FROM v_indent_line_balance l WHERE l.indent_id = h.id AND l.is_eligible_for_po${inScope})`);
  }
  // p17: a line still pending past its target date (migration 151), asked of a line in scope.
  if (q.overdue === 'true') {
    b.addRaw(`EXISTS (SELECT 1 FROM v_indent_line_balance l WHERE l.indent_id = h.id AND l.overdue${inScope})`);
  }
  b.addIn('h.indent_type_id', q.indentTypeId);
  b.addIn('h.department_id', q.departmentId);
  b.addIn('h.cost_centre_id', q.costCentreId);
  b.addIn('h.suggested_supplier_id', q.supplierId);
  b.addIn('h.requested_by_user_id', q.userId);
  if (q.requesterUserId && q.requesterUserId.length > 0) {
    const positiveIds = q.requesterUserId.map(Number).filter((n) => n > 0);
    const nonNumeric = q.requesterUserId.filter((s) => isNaN(Number(s)));
    if (positiveIds.length > 0) {
      const p = b.push(positiveIds);
      b.addRaw(`(h.requester_user_id = ANY(${p}) OR EXISTS (SELECT 1 FROM users ru WHERE ru.id = ANY(${p}) AND lower(btrim(COALESCE(h.requester_name, ''))) = lower(btrim(ru.employee_name))))`);
    }
    if (nonNumeric.length > 0) {
      const p = b.push(nonNumeric.map((s) => `%${s.toLowerCase()}%`));
      b.addRaw(`(lower(COALESCE(h.requester_name, '')) LIKE ANY(${p}))`);
    }
  }
  if (q.requesterName) {
    const p = b.push(`%${q.requesterName.toLowerCase()}%`);
    b.addRaw(`(lower(COALESCE(h.requester_name, '')) LIKE ${p} OR EXISTS (SELECT 1 FROM users ru WHERE ru.id = h.requester_user_id AND lower(ru.employee_name) LIKE ${p}))`);
  }
  b.add('h.indent_date >= ?', q.dateFrom);
  b.add('h.indent_date <= ?', q.dateTo);
  if (q.hodId && q.hodId.length > 0) {
    const p = b.push(q.hodId);
    b.addRaw(`(h.approved_by = ANY(${p}) OR EXISTS (SELECT 1 FROM lookups d WHERE d.id = h.department_id AND (d.extra->>'hodUserId')::bigint = ANY(${p})))`);
  }
  if (q.pendingOnly === 'true') b.addRaw("h.status = 'PENDING_APPROVAL'");
  if (q.indentSource) b.add('h.indent_source = ?', q.indentSource);
  addContains(b, 'h.indent_no', q.docNo);
  addFyFilter(b, 'h.financial_year', q.fy);
  if (q.approvalStatus) {
    b.addRaw(`EXISTS (SELECT 1 FROM v_indent_header_balance ab WHERE ab.indent_id = h.id AND ab.approval_state = ANY(${b.push(q.approvalStatus)}))`);
  }
  if (scope) b.addRaw(`EXISTS (SELECT 1 FROM purchase_indent_lines l WHERE l.indent_id = h.id AND ${scope})`);
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(h.indent_no) LIKE ${p} OR lower(h.remarks) LIKE ${p} ` +
      `OR EXISTS (SELECT 1 FROM purchase_indent_lines l WHERE l.indent_id = h.id ` +
      `AND (lower(l.item_code) LIKE ${p} OR lower(l.item_description) LIKE ${p})))`,
    );
  }
  return b;
}

export interface IndentListTotals {
  indentCount: number;
  lineCount: number;
  totalIndentQty: string;
  totalOrderedQty: string;
  totalPendingQty: string;
  totalEstimatedValue: string;
  /** p17: lines still pending past their target date (v_indent_line_balance.overdue). */
  overdueLineCount: number;
  /**
   * p17: the quantities per unit of measure (indentQty, orderedQty, pendingQty), largest first:
   * the totals above add every unit together and are kept only for older screens.
   */
  byUom: UomTotal[];
  /** True when the item filter narrowed the sums to its lines (rows still show whole indents). */
  lineScoped: boolean;
}

/**
 * The list's total tiles, which the indent KPI cards read too (analytics), so a card shows
 * exactly the tile of the list it opens. They add up the lines indentLineScope selects:
 * every line of the listed indents, or under the item filter only that item's lines.
 *
 * Pending Qty adds up open_pending_qty (migration 151): a cancelled, rejected, draft or
 * closed indent, and a closed or rejected line, add nothing. Under "awaiting purchase
 * order" (eligibleOnly) the tiles add up the lines awaiting one: an approved line's
 * quantity still to order, not a line beside it still waiting for its HOD (p17).
 */
export async function indentListTotals(q: IndentListFilter): Promise<IndentListTotals> {
  const b = buildIndentFilter(q);
  const scope = indentLineScope(q, b, 'tl');
  const on = [scope, q.eligibleOnly === 'true' ? 'tl.is_eligible_for_po' : ''].filter(Boolean).join(' AND ');
  const lines = `v_indent_line_balance tl ON tl.indent_id = h.id${on ? ` AND ${on}` : ''}`;
  const row = await queryOne<Omit<IndentListTotals, 'lineScoped' | 'byUom'>>(
    `SELECT COUNT(DISTINCT h.id)::int AS "indentCount",
            COUNT(tl.indent_line_id)::int AS "lineCount",
            COALESCE(SUM(tl.indent_qty), 0) AS "totalIndentQty",
            COALESCE(SUM(tl.ordered_qty), 0) AS "totalOrderedQty",
            COALESCE(SUM(tl.open_pending_qty), 0) AS "totalPendingQty",
            COALESCE(SUM(tl.estimated_value), 0) AS "totalEstimatedValue",
            (COUNT(*) FILTER (WHERE tl.overdue))::int AS "overdueLineCount"
       FROM purchase_indent_headers h
       LEFT JOIN ${lines}
       ${b.where()}`,
    b.params,
  );
  const byUom = await totalsByUom(
    'tl.uom_id',
    { indentQty: 'tl.indent_qty', orderedQty: 'tl.ordered_qty', pendingQty: 'tl.open_pending_qty' },
    `FROM purchase_indent_headers h JOIN ${lines} ${b.where()}`,
    b.params,
  );
  return {
    indentCount: 0, lineCount: 0, totalIndentQty: '0', totalOrderedQty: '0', totalPendingQty: '0',
    totalEstimatedValue: '0', overdueLineCount: 0, ...row, byUom, lineScoped: Boolean(scope),
  };
}

/**
 * p17: each listed indent's quantities per unit of measure (indentQty, pendingQty), so a row
 * never shows one figure for lines in different units. Under a unit filter (`uomIds`) only
 * the lines in those units count, as in the list's tiles.
 */
export async function indentRowUomTotals(ids: number[], uomIds?: number[]): Promise<Map<number, UomTotal[]>> {
  if (ids.length === 0) return new Map();
  const unit = uomIds?.length ? ' AND l.uom_id = ANY($2)' : '';
  return docTotalsByUom(
    'l.indent_id', 'l.uom_id', { indentQty: 'l.indent_qty', pendingQty: 'l.open_pending_qty' },
    `FROM v_indent_line_balance l WHERE l.indent_id = ANY($1)${unit}`, unit ? [ids, uomIds] : [ids],
  );
}

/* ── GET /indents ───────────────────────────────────────────────────────────── */

router.get(
  '/',
  requirePermission('indent.view'),
  validateQuery(listSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const currentUserId = req.user?.id;
    const b = buildIndentFilter(q, currentUserId);

    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM purchase_indent_headers h ${b.where()}`, b.params,
    );
    const total = Number(totalRow?.n ?? 0);

    const order = resolveSort(q, SORTABLE, 'indentDate');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const rows = await query(
      `SELECT h.id, h.indent_no, h.financial_year, h.indent_date, h.indent_time, h.status, h.remarks,
              COALESCE(h.indent_source, 'MANUAL') AS indent_source, COALESCE(h.auto_trigger_event, '') AS auto_trigger_event,
              h.required_by_date, h.submitted_at, h.approved_at, h.rejected_at, h.rejection_reason,
              h.expected_date_required,
              h.indent_type_id, it.name AS indent_type_name,
              h.department_id, d.name AS department_name,
              h.cost_centre_id, cc.name AS cost_centre_name,
              h.suggested_supplier_id, s.supplier_name AS suggested_supplier_name,
              h.requested_by_user_id, u.employee_name AS requested_by_name, u.employee_id AS requested_by_code,
              h.requester_user_id, h.requester_name, COALESCE(h.requester_name, u.employee_name) AS requester_display,
              ap.employee_name AS approved_by_name,
              b.line_count, b.total_indent_qty, b.total_ordered_qty, b.total_pending_qty,
              b.total_estimated_value, b.eligible_line_count,
              b.total_approved_qty, b.total_pending_po_qty, b.pending_hod_line_count, b.approved_line_count,
              b.rejected_line_count, b.open_line_count, b.approval_state, b.overdue_line_count,
              st.live_stock_qty, st.pending_grn_qty, st.stock_uom_code,
              (CURRENT_DATE - h.indent_date)::int AS age_days,
              CASE WHEN ${decidableIndentSql(b.push(currentUserId ?? 0), 'h.department_id')} THEN TRUE ELSE FALSE END AS viewer_may_decide
         FROM purchase_indent_headers h
         JOIN v_indent_header_balance b ON b.indent_id = h.id
         LEFT JOIN LATERAL (
           SELECT CASE WHEN COUNT(DISTINCT u.id) <= 1 THEN COALESCE(SUM(di.live_stock_qty), 0) ELSE NULL END AS live_stock_qty,
                  CASE WHEN COUNT(DISTINCT u.id) <= 1 THEN COALESCE(SUM(di.pending_grn_qty), 0) ELSE NULL END AS pending_grn_qty,
                  CASE WHEN COUNT(DISTINCT u.id) = 1 THEN MAX(u.code) ELSE NULL END AS stock_uom_code
             FROM (
               SELECT DISTINCT il.item_id, il.uom_id,
                      COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
                      COALESCE(pgrn.pending_grn_qty, 0) AS pending_grn_qty
                 FROM purchase_indent_lines il
                 LEFT JOIN items itm ON itm.id = il.item_id
                 ${itemPendingGrnJoin('il.item_id')}
                WHERE il.indent_id = h.id
             ) di
             LEFT JOIN lookups u ON u.id = di.uom_id
         ) st ON TRUE
         LEFT JOIN lookups it ON it.id = h.indent_type_id
         LEFT JOIN lookups d  ON d.id  = h.department_id
         LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
         LEFT JOIN suppliers s ON s.id = h.suggested_supplier_id
         LEFT JOIN users u  ON u.id  = h.requested_by_user_id
         LEFT JOIN users ap ON ap.id = h.approved_by
         ${b.where()}
        ORDER BY ${order}, h.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    // p17: each row's quantities per unit of measure (uom_totals: indentQty, pendingQty).
    const rowUom = await indentRowUomTotals(rows.map((r) => Number(r.id)), q.uomId);
    for (const r of rows) r.uom_totals = rowUom.get(Number(r.id)) ?? [];

    // Status counts for the tab strip — computed over the SAME filter minus status,
    // so the badges always agree with what the list would show.
    const cb = buildIndentFilter({ ...q, status: undefined }, currentUserId);
    const counts = await query<{ status: string; n: string }>(
      `SELECT h.status, COUNT(*) AS n FROM purchase_indent_headers h ${cb.where()} GROUP BY h.status`,
      cb.params,
    );

    const totals = await indentListTotals(q);

    sendPage(res, rows, total, q.page, q.pageSize, {
      statusCounts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
      totals,
    });
  }),
);

/* ── GET /indents/eligible-lines — the PO builder's source list (SRS §11.1) ─── */

const eligibleSchema = z.object({
  // One supplier or several (the Ready-for-PO filter bar sends its list, "12,15"): a
  // single number refused a second supplier with 422 and the page showed an error.
  supplierId: csvIdArray,
  itemId: csvIdArray,
  indentId: csvIdArray,
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  indentTypeId: csvIdArray,
  userId: csvIdArray,
  hodId: csvIdArray,
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  search: z.string().trim().max(200).optional(),
  /** p8: financial year(s) of the indent. */
  fy: fyFilter,
  /** `true` restricts to indents whose suggested supplier is one of `supplierId`. */
  matchSupplier: z.enum(['true', 'false']).default('false'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});

router.get(
  '/eligible-lines',
  requirePermission('po.create'),
  validateQuery(eligibleSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof eligibleSchema>>(res);

    const b = new SqlBuilder();
    b.addRaw('v.is_eligible_for_po = TRUE');
    b.addIn('v.item_id', q.itemId);
    b.addIn('v.indent_id', q.indentId);
    b.addIn('v.department_id', q.departmentId);
    b.addIn('v.cost_centre_id', q.costCentreId);
    b.addIn('v.indent_type_id', q.indentTypeId);
    b.addIn('v.requested_by_user_id', q.userId);
    b.add('v.indent_date >= ?', q.dateFrom);
    b.add('v.indent_date <= ?', q.dateTo);
    addFyFilter(b, 'zolex_fy_label(v.indent_date)', q.fy);
    if (q.hodId && q.hodId.length > 0) {
      const p = b.push(q.hodId);
      b.addRaw(`EXISTS (SELECT 1 FROM lookups d WHERE d.id = v.department_id AND (d.extra->>'hodUserId')::bigint = ANY(${p}))`);
    }
    // Supplier-wise consolidation: only lines whose indent suggests one of these suppliers.
    if (q.matchSupplier === 'true') b.addIn('v.suggested_supplier_id', q.supplierId);
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(v.item_code) LIKE ${p} OR lower(v.item_description) LIKE ${p} OR lower(v.indent_no) LIKE ${p})`);
    }

    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM v_indent_line_balance v ${b.where()}`, b.params,
    );
    const totalsRow = await queryOne<{ totalLines: string; distinctIndents: string; totalPendingQty: string }>(
      `SELECT COUNT(*)::int AS "totalLines",
              COUNT(DISTINCT v.indent_id)::int AS "distinctIndents",
              COALESCE(SUM(v.pending_po_qty), 0) AS "totalPendingQty"
         FROM v_indent_line_balance v
        ${b.where()}`,
      b.params,
    );

    const limit = b.push(q.pageSize);
    const offset = b.push((q.page - 1) * q.pageSize);

    const rows = await query(
      `SELECT v.indent_line_id, v.indent_id, v.indent_no, ih.financial_year, v.indent_date, v.line_no,
              v.item_id, v.item_code, v.item_description, v.item_specification,
              v.indent_qty, v.ordered_qty, v.pending_po_qty AS pending_qty, v.approved_qty, v.approval_state, v.estimated_rate,
              v.required_by_date, v.uom_id, u.code AS uom_code,
              v.department_id, d.name AS department_name,
              v.cost_centre_id, cc.name AS cost_centre_name,
              v.indent_type_id, it.name AS indent_type_name,
              -- p7: the item's Item Master column-L type, the last fallback of a line's series
              -- (numbering.indentLineSeries) for an indent whose number and type name none (ZI/AI/...).
              il.name AS item_indent_type_name, il.code AS item_indent_type_code,
              v.suggested_supplier_id, s.supplier_name AS suggested_supplier_name,
              ih.remarks AS indent_remarks,
              COALESCE(pil.remarks, '') AS line_remarks,
              COALESCE(iml.live_stock_qty, 0) AS live_stock_qty,
              COALESCE(pgrn.pending_grn_qty, 0) AS pending_grn_qty,
              (CURRENT_DATE - v.indent_date)::int AS age_days,
              -- Migration 148: the machine the indent line is for (the PO line derives its machine from it).
              pil.machine_id, pil.machine_no,
              -- Migration 150: the suppliers the line's URS compared and chose, which the PO form offers as
              -- the PO line's Vendor 1 / Vendor 2 / Final Vendor (editable; none is required).
              us1.id AS urs_supplier1_id, us1.supplier_name AS urs_supplier1_name,
              us2.id AS urs_supplier2_id, us2.supplier_name AS urs_supplier2_name,
              usf.id AS urs_final_supplier_id, usf.supplier_name AS urs_final_supplier_name
         FROM v_indent_line_balance v
         JOIN purchase_indent_headers ih ON ih.id = v.indent_id
         LEFT JOIN purchase_indent_lines pil ON pil.id = v.indent_line_id
         LEFT JOIN urs_forms uf ON uf.indent_line_id = v.indent_line_id
         LEFT JOIN suppliers us1 ON us1.id = uf.supplier1_id AND us1.deleted_at IS NULL
         LEFT JOIN suppliers us2 ON us2.id = uf.supplier2_id AND us2.deleted_at IS NULL
         LEFT JOIN suppliers usf ON usf.id = uf.final_supplier_id AND usf.deleted_at IS NULL
         LEFT JOIN lookups u  ON u.id  = v.uom_id
         LEFT JOIN lookups d  ON d.id  = v.department_id
         LEFT JOIN lookups cc ON cc.id = v.cost_centre_id
         LEFT JOIN lookups it ON it.id = v.indent_type_id
         LEFT JOIN items iml ON iml.id = v.item_id
         ${itemPendingGrnJoin('v.item_id')}
         LEFT JOIN lookups il ON il.id = iml.indent_type_id
         LEFT JOIN suppliers s ON s.id = v.suggested_supplier_id
         ${b.where()}
        ORDER BY v.indent_date ASC, v.indent_no ASC, v.line_no ASC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    sendPage(res, rows, Number(totalRow?.n ?? 0), q.page, q.pageSize, {
      totals: totalsRow,
    });
  }),
);

/* ── GET /indents/eligible-items (Unique Item-Wise PO Creation) ────────────── */

router.get(
  '/eligible-items',
  requirePermission('po.create'),
  validateQuery(eligibleSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof eligibleSchema>>(res);

    const b = new SqlBuilder();
    b.addRaw('v.is_eligible_for_po = TRUE');
    b.addIn('v.item_id', q.itemId);
    b.addIn('v.indent_id', q.indentId);
    b.addIn('v.department_id', q.departmentId);
    b.addIn('v.cost_centre_id', q.costCentreId);
    b.addIn('v.indent_type_id', q.indentTypeId);
    b.addIn('v.requested_by_user_id', q.userId);
    b.add('v.indent_date >= ?', q.dateFrom);
    b.add('v.indent_date <= ?', q.dateTo);
    addFyFilter(b, 'zolex_fy_label(v.indent_date)', q.fy);
    if (q.hodId && q.hodId.length > 0) {
      const p = b.push(q.hodId);
      b.addRaw(`EXISTS (SELECT 1 FROM lookups d WHERE d.id = v.department_id AND (d.extra->>'hodUserId')::bigint = ANY(${p}))`);
    }
    if (q.matchSupplier === 'true') b.addIn('v.suggested_supplier_id', q.supplierId);
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(v.item_code) LIKE ${p} OR lower(v.item_description) LIKE ${p} OR lower(v.indent_no) LIKE ${p})`);
    }

    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(DISTINCT v.item_id) AS n FROM v_indent_line_balance v ${b.where()}`, b.params,
    );

    const limit = b.push(q.pageSize);
    const offset = b.push((q.page - 1) * q.pageSize);

    const rows = await query(
      `SELECT v.item_id, v.item_code, v.item_description,
              MAX(v.item_specification) AS item_specification,
              v.uom_id, u.code AS uom_code,
              SUM(v.indent_qty) AS total_indent_qty,
              SUM(v.ordered_qty) AS total_ordered_qty,
              SUM(v.pending_po_qty) AS total_pending_qty,
              COALESCE(MAX(iml.live_stock_qty), 0) AS live_stock_qty,
              COALESCE(MAX(pgrn.pending_grn_qty), 0) AS pending_grn_qty,
              COUNT(DISTINCT v.indent_id)::int AS distinct_indents_count,
              COUNT(*)::int AS line_count,
              MIN(v.indent_date) AS earliest_indent_date,
              MAX((CURRENT_DATE - v.indent_date)::int) AS max_age_days,
              json_agg(
                json_build_object(
                  'indentLineId', v.indent_line_id,
                  'indentId', v.indent_id,
                  'indentNo', v.indent_no,
                  'financialYear', ih.financial_year,
                  'indentDate', v.indent_date,
                  'lineNo', v.line_no,
                  'indentQty', v.indent_qty,
                  'orderedQty', v.ordered_qty,
                  'pendingQty', v.pending_po_qty,
                  'approvedQty', v.approved_qty,
                  'estimatedRate', v.estimated_rate,
                  'specification', v.item_specification,
                  'departmentId', v.department_id,
                  'departmentName', d.name,
                  'costCentreId', v.cost_centre_id,
                  'costCentreName', cc.name,
                  'indentTypeId', v.indent_type_id,
                  'indentTypeName', it.name,
                  'suggestedSupplierId', v.suggested_supplier_id,
                  'suggestedSupplierName', s.supplier_name,
                  'indentRemarks', ih.remarks,
                  'lineRemarks', COALESCE(pil.remarks, '')
                ) ORDER BY v.indent_date ASC, v.indent_no ASC
              ) AS lines
         FROM v_indent_line_balance v
         JOIN purchase_indent_headers ih ON ih.id = v.indent_id
         LEFT JOIN purchase_indent_lines pil ON pil.id = v.indent_line_id
         LEFT JOIN lookups u  ON u.id  = v.uom_id
         LEFT JOIN lookups d  ON d.id  = v.department_id
         LEFT JOIN lookups cc ON cc.id = v.cost_centre_id
         LEFT JOIN lookups it ON it.id = v.indent_type_id
         LEFT JOIN suppliers s ON s.id = v.suggested_supplier_id
         LEFT JOIN items iml ON iml.id = v.item_id
         ${itemPendingGrnJoin('v.item_id')}
         ${b.where()}
        GROUP BY v.item_id, v.item_code, v.item_description, v.uom_id, u.code
        ORDER BY MAX((CURRENT_DATE - v.indent_date)::int) DESC, v.item_code ASC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    sendPage(res, rows, Number(totalRow?.n ?? 0), q.page, q.pageSize);
  }),
);

/* ── GET /indents/:id ───────────────────────────────────────────────────────── */

/** Fetches the full indent document (header with balances, lines with balances, approvals, linked POs). */
export async function getIndentDocument(
  id: number, viewerId?: number, viewer?: Pick<AuthUser, 'id' | 'isSuperAdmin' | 'permissions'> | null,
): Promise<Record<string, unknown> | null> {
  const header = await queryOne<Record<string, unknown>>(
    `SELECT h.*, it.name AS indent_type_name, d.name AS department_name,
            cc.name AS cost_centre_name, s.supplier_name AS suggested_supplier_name,
            u.employee_name AS requested_by_name, u.employee_id AS requested_by_code,
            COALESCE(h.requester_name, u.employee_name) AS requester_display,
            ap.employee_name AS approved_by_name, rj.employee_name AS rejected_by_name,
            b.line_count, b.total_indent_qty, b.total_ordered_qty, b.total_pending_qty,
            b.total_estimated_value, b.eligible_line_count,
            b.total_approved_qty, b.total_pending_po_qty, b.total_awaiting_approval_qty, b.pending_hod_line_count,
            b.approved_line_count, b.rejected_line_count, b.closed_line_count, b.open_line_count, b.approval_state,
            CASE WHEN ${decidableIndentSql('$2', 'h.department_id')} THEN TRUE ELSE FALSE END AS viewer_may_decide
       FROM purchase_indent_headers h
       JOIN v_indent_header_balance b ON b.indent_id = h.id
       LEFT JOIN lookups it ON it.id = h.indent_type_id
       LEFT JOIN lookups d  ON d.id  = h.department_id
       LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
       LEFT JOIN suppliers s ON s.id = h.suggested_supplier_id
       LEFT JOIN users u  ON u.id  = h.requested_by_user_id
       LEFT JOIN users ap ON ap.id = h.approved_by
       LEFT JOIN users rj ON rj.id = h.rejected_by
      WHERE h.id = $1`,
    [id, viewerId ?? 0],
  );
  if (!header) return null;

  const rawLines = await query<Record<string, unknown> & { line_approval_status: string | null; is_closed: boolean; on_purchase_order: boolean }>(
    `SELECT v.*, i.item_name, i.hsn_code, COALESCE(i.live_stock_qty, 0) AS live_stock_qty,
            COALESCE(pgrn.pending_grn_qty, 0) AS pending_grn_qty,
            u.code AS uom_code, u.name AS uom_name,
            d.name AS department_name, cc.name AS cost_centre_name,
            l.remarks, l.closed_reason, l.closed_at, cb.employee_name AS closed_by_name,
            l.approval_reason, l.approval_decided_at, l.approval_authority, l.approval_source,
            COALESCE(l.line_source, 'MANUAL') AS line_source,
            l.trigger_available_stock, l.trigger_reorder_level, l.trigger_max_stock, l.trigger_pipeline_qty, l.trigger_reason, l.auto_generated_at,
            ad.employee_name AS approval_decided_by_name,
            -- lines F4/F15: what the edit form needs to keep a decided line read-only and to
            -- take whole numbers for an item counted in whole units (its Item Master unit).
            l.approval_status AS line_approval_status, iu.code AS item_uom_code,
            -- Owner 2026-12-04 (Case B): an ISSUED order locks the line; one unapproved back to draft
            -- leaves its quantity open to correction (the save keeps item, unit and drawn qty).
            EXISTS (SELECT 1 FROM po_indent_sources s
                      JOIN purchase_order_lines spl ON spl.id = s.po_line_id
                      JOIN purchase_order_headers sph ON sph.id = spl.po_id
                     WHERE s.indent_line_id = l.id AND sph.status NOT IN ('DRAFT', 'CANCELLED')) AS on_purchase_order,
            -- Owner 5-Dec-2026 (amendment): any order line at all (drafts and cancelled ones too) fixes
            -- the line's item and unit and keeps it from being removed.
            EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.indent_line_id = l.id) AS has_po_sources,
            (SELECT string_agg(DISTINCT sph.po_no, ', ') FROM po_indent_sources s
               JOIN purchase_order_lines spl ON spl.id = s.po_line_id
               JOIN purchase_order_headers sph ON sph.id = spl.po_id
              WHERE s.indent_line_id = l.id) AS po_nos_all,
            -- Migration 148: the line's machine (snapshot as chosen).
            l.machine_id, l.machine_no, l.machine_department_id, md.name AS machine_department_name
       FROM v_indent_line_balance v
       JOIN purchase_indent_lines l ON l.id = v.indent_line_id
       LEFT JOIN lookups md ON md.id = l.machine_department_id
       LEFT JOIN users cb ON cb.id = l.closed_by
       LEFT JOIN users ad ON ad.id = l.approval_decided_by
       JOIN items i ON i.id = v.item_id
       ${itemPendingGrnJoin('v.item_id')}
       LEFT JOIN lookups iu ON iu.id = i.uom_id
       LEFT JOIN lookups u  ON u.id  = v.uom_id
       LEFT JOIN lookups d  ON d.id  = v.department_id
       LEFT JOIN lookups cc ON cc.id = v.cost_centre_id
      WHERE v.indent_id = $1
      ORDER BY v.line_no`,
    [id],
  );
  // Migration 148: whether each line's item is new (needs a URS before submit) and its URS; owner 8-Dec-2026:
  // whether the URS applies to the line at all (a Maintenance line, urs/department.ts).
  const ursFacts = await withSnapshot(async (tx) => ({
    urs: await ursByIndentLine(tx, id, viewer ?? null),
    applies: await indentLinesUrsApplies(tx, id),
  }));
  const lines = rawLines.map((l) => ({
    ...l,
    edit_lock_reason: lineEditLock({ approval_status: l.line_approval_status, is_closed: Boolean(l.is_closed), ordered: Boolean(l.on_purchase_order) }),
    is_new_item: ursFacts.applies.get(Number(l.indent_line_id)) === true,
    urs: ursFacts.urs.get(Number(l.indent_line_id)) ?? null,
    urs_applies: ursFacts.applies.get(Number(l.indent_line_id)) === true,
  }));

  const approvals = await query(
    `SELECT a.id, a.action, a.level, a.reason, a.from_status, a.to_status, a.created_at,
            a.authority, a.actor_roles, a.actor_department_name, a.indent_department_name,
            COALESCE(a.actor_name, u.employee_name) AS actor_name,
            COALESCE(a.actor_employee_id, u.employee_id) AS actor_code
       FROM indent_approvals a
       LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.indent_id = $1
      ORDER BY a.created_at ASC, a.id ASC`,
    [id],
  );

  // Downstream POs — the drill-down from indent to what it became (SRS §14).
  const linkedPos = await query(
    `SELECT DISTINCT s.po_id, s.po_no, zolex_fy_label(b.po_date) AS financial_year, b.po_date, b.status, b.total_amount,
            sup.supplier_name
       FROM v_po_line_sources s
       JOIN v_po_header_balance b ON b.po_id = s.po_id
       JOIN suppliers sup ON sup.id = b.supplier_id
      WHERE s.indent_id = $1
      ORDER BY b.po_date DESC`,
    [id],
  );

  const lineApprovals = await query(
    `SELECT a.id, a.indent_line_id, a.action, a.from_state, a.to_state, a.qty, a.reason, a.authority, a.source, a.run_id,
            a.created_at, COALESCE(a.actor_name, u.employee_name) AS actor_name
       FROM indent_line_approvals a LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.indent_id = $1 ORDER BY a.created_at ASC, a.id ASC`,
    [id],
  );

  return { ...header, lines, approvals, lineApprovals, linkedPurchaseOrders: linkedPos };
}

/* ── GET /indents/:id ───────────────────────────────────────────────────────── */

router.get(
  '/:id',
  requirePermission('indent.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const doc = await getIndentDocument(id, req.user?.id, req.user);
    if (!doc) throw NotFoundError('Purchase indent');
    // Owner 2026-12-04: whether THIS viewer may edit it, and why not (the same rule the save enforces).
    // Owner 5-Dec-2026: an approved indent is amended by an indent.adjust holder with authority.
    const mayAdjust = hasPermission(req, 'indent.adjust');
    const { editRight, pos } = await withSnapshot(async (tx) => ({ editRight: await indentEditDecision(
      tx, { id: req.user!.id, roles: req.user!.roles, isSuperAdmin: Boolean(req.user!.isSuperAdmin) },
      {
        id, indent_no: String(doc.indent_no), status: String(doc.status),
        department_id: doc.department_id == null ? null : Number(doc.department_id),
        created_by: doc.created_by == null ? null : Number(doc.created_by),
        closed_by: doc.closed_by == null ? null : Number(doc.closed_by),
        requested_by_user_id: doc.requested_by_user_id == null ? null : Number(doc.requested_by_user_id),
        requester_user_id: doc.requester_user_id == null ? null : Number(doc.requester_user_id),
      },
      { mayAdjust },
    ), pos: await indentPurchaseOrders(tx, id) }));
    const amend = editRight.amend ?? null;
    // A Super Admin about to edit an approved indent: its HOD line decisions are reset on save, so
    // they do not keep its lines read-only in the edit form (a close or a purchase order still does).
    // An amendment: only a short-close keeps a line read-only; an order line fixes its item and unit
    // and its lowest quantity (what the orders hold).
    const lines = amend
      ? (doc.lines as Array<Record<string, unknown>>).map((l) => {
        const locks = amendLineLocks({
          is_closed: Boolean(l.is_closed), has_sources: Boolean(l.has_po_sources),
          drawn_qty: l.ordered_qty == null ? null : String(l.ordered_qty), po_nos: l.po_nos_all == null ? null : String(l.po_nos_all),
        });
        return { ...l, edit_lock_reason: locks.lockReason, amend_item_lock_reason: locks.itemLockReason, amend_min_qty: locks.minQty };
      })
      : editRight.resetsApproval
        ? (doc.lines as Array<Record<string, unknown>>).map((l) => ({
          ...l, edit_lock_reason: lineEditLock({ approval_status: null, is_closed: Boolean(l.is_closed), ordered: Boolean(l.on_purchase_order) }),
        }))
        : doc.lines;
    sendOk(res, {
      ...doc,
      lines,
      viewer_edit_block: editRight.blocked,
      viewer_edit_resets_approval: editRight.resetsApproval,
      viewer_edit_mode: amend ? 'AMEND' : 'EDIT',
      viewer_amend_self_decides: amend ? amend.selfDecides : null,
      issued_po_nos: pos.issued,
      draft_po_nos: pos.draft,
    });
  }),
);

/* ── Create / update ────────────────────────────────────────────────────────── */

const lineSchema = z.object({
  /** The saved line being edited (indent_line_id); absent for a line added in this edit. */
  id: z.coerce.number().int().positive().nullable().optional(),
  itemId: z.coerce.number().int().positive({ message: 'Select an item.' }),
  indentQty: lineQtySchema('Indent quantity'),
  uomId: z.coerce.number().int().positive().nullable().optional(),
  itemSpecification: z.string().trim().max(1000).default(''),
  departmentId: z.coerce.number().int().positive().nullable().optional(),
  costCentreId: z.coerce.number().int().positive().nullable().optional(),
  estimatedRate: z.union([z.number(), z.string()]).nullable().optional(),
  remarks: z.string().trim().max(500).default(''),
  /** URS (migration 148): the machine the line is for. Absent = keep the saved one (none for a new line); null = clear. */
  machineId: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().positive().nullable().optional()),
  /** The line's URS, saved in the same transaction. Absent or null = leave the line's URS as it is. */
  urs: ursInputSchema.nullable().optional(),
});

const indentSchema = z.object({
  indentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  indentTypeId: z.coerce.number().int().positive().nullable().optional(),
  // Header-level required fields per the Purchase Indent reference contract.
  departmentId: z.coerce.number().int().positive({ message: 'Select a department.' }),
  costCentreId: z.coerce.number().int().positive({ message: 'Select a cost centre.' }),
  suggestedSupplierId: z.coerce.number().int().positive().nullable().optional(),
  // Mandatory Expected Date per SRS §10 and WP-IND
  requiredByDate: z.string({ required_error: 'Expected Date is mandatory.' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid Expected Date (YYYY-MM-DD).'),
  remarks: z.string().trim().max(1000).default(''),
  /** Requested By (the shared RequesterSelect): the employee the indent is raised for. "Raised by"
      (requested_by_user_id) stays the signed-in creator. Null/absent = the creator. */
  requesterUserId: z.coerce.number().int().positive().nullable().optional(),
  lines: z.array(lineSchema).min(1, 'Add at least one item line.'),
  /** When true the indent is submitted for approval immediately after saving. */
  submit: z.boolean().default(false),
  /** PUT: the updated_at the edit form was filled from (domain/edit-version.ts). */
  expectedUpdatedAt: expectedUpdatedAtSchema,
  /** PUT of an APPROVED indent (an amendment, owner 5-Dec-2026): why it is amended (required, recorded). */
  amendReason: z.string().trim().max(1000).nullable().optional(),
});

type IndentBody = z.infer<typeof indentSchema>;

/** Whole-number units take whole quantities when indented (domain/quantity-input.ts, lines F15). */
async function assertIndentUnits(
  tx: Parameters<typeof txQuery>[0], lines: IndentBody['lines'], itemCodeOf: (itemId: number) => string,
): Promise<void> {
  const units = await itemUnitCodes(tx, lines.map((l) => l.itemId));
  assertWholeUnitQuantities(lines.map((l, i) => ({
    field: `lines.${i}.indentQty`, lineNo: i + 1, itemCode: itemCodeOf(l.itemId), qty: l.indentQty, unitCode: units.get(l.itemId),
  })));
}

interface LineDecisionState {
  approval_status: string | null; is_closed: boolean; ordered: boolean;
}

interface SavedIndentLine extends LineDecisionState {
  id: number; line_no: number; item_id: number; item_code: string; indent_qty: string; uom_id: number | null;
  /** Any purchase order line (draft or cancelled too) draws on it. */
  has_sources: boolean;
  /** Quantity drawn by purchase orders that are not cancelled. */
  drawn_qty: string;
  draft_po_nos: string | null;
  /** Migration 148: the line's machine (kept when the form does not send machineId). */
  machine_id: number | null; machine_no: string | null; machine_department_id: number | null;
}

/**
 * Why an edit must keep a saved line's item, quantity and unit and may not remove it, or null
 * when the line is free to change: the decision it carries NOW (an HOD approval or rejection, a
 * short-close, a purchase order drawing on it). A decision since undone (the indent unapproved or
 * reopened back to draft) leaves only history, and the line is the raiser's to change again.
 * GET /indents/:id sends the same reason per line (edit_lock_reason), so the edit form shows
 * exactly these lines read-only.
 */
function lineEditLock(l: LineDecisionState): string | null {
  if (l.approval_status === 'APPROVED') return 'approved by the HOD';
  if (l.approval_status === 'REJECTED') return 'rejected by the HOD';
  if (l.is_closed) return 'short-closed';
  if (l.ordered) return 'put on a purchase order';
  return null;
}

/**
 * Saves an edited indent's lines IN PLACE, matched by indent_line_id (owner P0 2026-12-01, lines F4).
 *
 * The edit used to delete every line and insert the lines sent, which erased the HOD's line
 * approvals, approved quantities, line closes and their history (indent_line_approvals cascades),
 * and failed with a generic 409 once a line was on a purchase order. Now a line the HOD has
 * decided, that is closed or on a purchase order keeps its decision (lineEditLock): its item,
 * quantity and unit cannot change and it cannot be removed (422 naming the line); its remarks and
 * specification may. An undecided line may change anything or be removed; a line without an id is
 * added. Lines are numbered in the order sent. Returns the lines removed, for the audit row.
 */
async function saveEditedIndentLines(
  tx: Parameters<typeof txQuery>[0],
  indent: { id: number; indentNo: string; departmentId: number | null; costCentreId: number | null; requiredByDate: string | null },
  lines: IndentBody['lines'],
  itemMap: Awaited<ReturnType<typeof resolveLineItems>>,
  scope: MachineScope,
): Promise<{ removed: { lineNo: number; itemCode: string; indentQty: string }[]; lineIds: number[] }> {
  const saved = await txQuery<SavedIndentLine>(
    tx,
    `SELECT l.id, l.line_no, l.item_id, l.item_code, l.indent_qty, l.uom_id, l.approval_status, l.is_closed,
            l.machine_id, l.machine_no, l.machine_department_id,
            EXISTS (SELECT 1 FROM po_indent_sources s
                      JOIN purchase_order_lines spl ON spl.id = s.po_line_id
                      JOIN purchase_order_headers sph ON sph.id = spl.po_id
                     WHERE s.indent_line_id = l.id AND sph.status NOT IN ('DRAFT', 'CANCELLED')) AS ordered,
            EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.indent_line_id = l.id) AS has_sources,
            COALESCE((SELECT SUM(s.consumed_qty) FROM po_indent_sources s
                        JOIN purchase_order_lines spl ON spl.id = s.po_line_id
                        JOIN purchase_order_headers sph ON sph.id = spl.po_id
                       WHERE s.indent_line_id = l.id AND sph.status <> 'CANCELLED'), 0) AS drawn_qty,
            (SELECT string_agg(DISTINCT sph.po_no, ', ') FROM po_indent_sources s
               JOIN purchase_order_lines spl ON spl.id = s.po_line_id
               JOIN purchase_order_headers sph ON sph.id = spl.po_id
              WHERE s.indent_line_id = l.id AND sph.status = 'DRAFT') AS draft_po_nos
       FROM purchase_indent_lines l
      WHERE l.indent_id = $1
      ORDER BY l.line_no
        FOR UPDATE OF l`,
    [indent.id],
  );
  const byId = new Map(saved.map((l) => [Number(l.id), l]));
  const refuse = (message: string, field: string, l: SavedIndentLine) => new AppError(
    'BUSINESS_RULE_VIOLATION', 422, message,
    { issues: [{ field, message }], details: { rule: 'INDENT_LINE_DECIDED', lineNo: Number(l.line_no), itemCode: l.item_code } },
  );

  const sentIds = new Set<number>();
  lines.forEach((line, i) => {
    if (line.id == null) return;
    const id = Number(line.id);
    if (!byId.has(id)) {
      throw ValidationError(`Line ${i + 1} does not belong to indent ${indent.indentNo}. Reload the indent and edit it again.`, [
        { field: `lines.${i}.id`, message: 'Not a line of this indent.' },
      ]);
    }
    if (sentIds.has(id)) {
      throw ValidationError(`Line ${i + 1} is sent twice. Reload the indent and edit it again.`, [
        { field: `lines.${i}.id`, message: 'Sent twice.' },
      ]);
    }
    sentIds.add(id);
    const s = byId.get(id)!;
    const reason = lineEditLock(s);
    const unitChanged = line.uomId != null && Number(line.uomId) !== Number(s.uom_id ?? 0);
    if (!reason) {
      // Owner 2026-12-04 (Case B): a line an unapproved (draft) or cancelled purchase order line
      // draws on keeps its item and unit (that order line is for them), and never drops below what
      // the orders still hold; change the order first for anything else.
      if (!s.has_sources) return;
      const where = s.draft_po_nos ? `draft purchase order ${s.draft_po_nos}` : 'a cancelled purchase order';
      if (Number(line.itemId) !== Number(s.item_id) || unitChanged) {
        throw refuse(
          `Line ${s.line_no} (${s.item_code}) of indent ${indent.indentNo} is on ${where}: its item and unit cannot change. Change or remove that order line first. Nothing was saved.`,
          `lines.${i}.itemId`, s,
        );
      }
      if (dec(toQty(line.indentQty)).lessThan(dec(s.drawn_qty))) {
        throw refuse(
          `Line ${s.line_no} (${s.item_code}) of indent ${indent.indentNo}: ${toQty(s.drawn_qty)} is already on ${where}, so the quantity cannot go below it. Reduce that order line first. Nothing was saved.`,
          `lines.${i}.indentQty`, s,
        );
      }
      return;
    }
    if (Number(line.itemId) !== Number(s.item_id) || !dec(toQty(line.indentQty)).equals(dec(s.indent_qty)) || unitChanged) {
      throw refuse(
        `Line ${s.line_no} (${s.item_code}) of indent ${indent.indentNo} has already been ${reason}: its item, quantity and unit can no longer be changed. Nothing was saved.`,
        `lines.${i}.indentQty`, s,
      );
    }
  });
  for (const s of saved) {
    const reason = lineEditLock(s) ?? (s.has_sources ? `put on ${s.draft_po_nos ? `draft purchase order ${s.draft_po_nos}` : 'a purchase order'}` : null);
    if (reason && !sentIds.has(Number(s.id))) {
      throw refuse(
        `Line ${s.line_no} (${s.item_code}) of indent ${indent.indentNo} has already been ${reason} and cannot be removed. Nothing was saved.`,
        'lines', s,
      );
    }
  }

  // Migration 148: each line's machine, checked before anything is written (a saved line keeps its own).
  const machines: Awaited<ReturnType<typeof machineForLine>>[] = [];
  for (const [i, line] of lines.entries()) {
    machines.push(await machineForLine(tx, line.machineId, scope, `lines.${i}.machineId`, line.id != null ? byId.get(Number(line.id)) : null));
  }
  const lineIds: number[] = lines.map((line) => (line.id != null ? Number(line.id) : 0));

  const removed = saved.filter((s) => !sentIds.has(Number(s.id)));
  if (removed.length > 0) {
    await tx.query('DELETE FROM purchase_indent_lines WHERE indent_id = $1 AND id = ANY($2::bigint[])', [indent.id, removed.map((s) => Number(s.id))]);
  }

  // uq_indent_line_no is not deferrable: a line moving down (an earlier one removed) is renumbered
  // in ascending order, one moving up in descending order, so no two ever meet. Lines sent in
  // another relative order than they are saved in are first parked on negative numbers.
  const kept = lines.map((line, i) => ({ line, lineNo: i + 1, saved: line.id != null ? byId.get(Number(line.id)) : undefined }))
    .filter((k): k is { line: IndentBody['lines'][number]; lineNo: number; saved: SavedIndentLine } => k.saved !== undefined);
  const inOrder = kept.every((k, j) => j === 0 || Number(kept[j - 1]!.saved.line_no) < Number(k.saved.line_no));
  if (!inOrder) {
    await tx.query('UPDATE purchase_indent_lines SET line_no = -line_no WHERE indent_id = $1', [indent.id]);
  }
  const down = kept.filter((k) => !inOrder || k.lineNo <= Number(k.saved.line_no));
  const up = kept.filter((k) => inOrder && k.lineNo > Number(k.saved.line_no)).reverse();
  for (const k of [...down, ...up]) {
    const item = itemMap.get(k.line.itemId)!;
    // The same item keeps the line's snapshot, unit and rate unless new ones are sent; another
    // item takes its own (never the previous item's unit or rate).
    const sameItem = Number(k.saved.item_id) === Number(k.line.itemId);
    const rateSent = k.line.estimatedRate != null && k.line.estimatedRate !== '';
    await tx.query(
      `UPDATE purchase_indent_lines
          SET line_no = $2,
              item_code = CASE WHEN item_id = $3 THEN item_code ELSE $4 END,
              item_description = CASE WHEN item_id = $3 THEN item_description ELSE $5 END,
              item_id = $3, indent_qty = $6,
              uom_id = CASE WHEN $14::boolean THEN COALESCE($7, uom_id) ELSE $7 END,
              item_specification = $8, department_id = $9, cost_centre_id = $10,
              estimated_rate = CASE WHEN $14::boolean THEN COALESCE($11, estimated_rate) ELSE $11 END,
              required_by_date = $12, remarks = $13,
              machine_id = $15, machine_no = $16, machine_department_id = $17, updated_at = now()
        WHERE id = $1`,
      [
        k.saved.id, k.lineNo, item.id, item.item_code, item.item_description, toQty(k.line.indentQty),
        k.line.uomId ?? (sameItem ? null : item.uom_id),
        k.line.itemSpecification || item.item_specification,
        k.line.departmentId ?? item.department_id ?? indent.departmentId ?? null,
        k.line.costCentreId ?? item.cost_centre_id ?? indent.costCentreId ?? null,
        rateSent ? toRate(k.line.estimatedRate) : sameItem ? null : item.standard_rate,
        indent.requiredByDate, k.line.remarks, sameItem,
        ...machineParams(machines[k.lineNo - 1] ?? null),
      ],
    );
  }

  for (const [i, line] of lines.entries()) {
    if (line.id != null) continue;
    const item = itemMap.get(line.itemId)!;
    const inserted = await txQueryOne<{ id: number }>(
      tx,
      `INSERT INTO purchase_indent_lines
         (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id,
          item_specification, department_id, cost_centre_id, estimated_rate, required_by_date, remarks,
          machine_id, machine_no, machine_department_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING id`,
      [
        indent.id, i + 1, item.id, item.item_code, item.item_description, toQty(line.indentQty),
        line.uomId ?? item.uom_id, line.itemSpecification || item.item_specification,
        line.departmentId ?? item.department_id ?? indent.departmentId ?? null,
        line.costCentreId ?? item.cost_centre_id ?? indent.costCentreId ?? null,
        line.estimatedRate != null && line.estimatedRate !== '' ? toRate(line.estimatedRate) : item.standard_rate,
        indent.requiredByDate, line.remarks,
        ...machineParams(machines[i] ?? null),
      ],
    );
    lineIds[i] = Number(inserted!.id);
  }
  return {
    removed: removed.map((s) => ({ lineNo: Number(s.line_no), itemCode: s.item_code, indentQty: toQty(s.indent_qty) })),
    lineIds,
  };
}


/**
 * Owner, 2026-12-01 evening: a new indent (or an indent whose type changes) must use an Indent Type
 * of Item Master column L — never a GRN/PO type name, a Supporting Master entry column L does not
 * give, or a value no item is filed under. With no type, it must choose one once column L has any.
 */
async function assertItemMasterIndentType(
  tx: Parameters<typeof txQuery>[0], indentTypeId: number | null | undefined, name: string | null,
): Promise<void> {
  if (indentTypeId == null) {
    if (!(await columnLHasIndentTypes(tx))) return;
    const message = 'Choose an Indent Type (from Item Master column L).';
    throw ValidationError(message, [{ field: 'indentTypeId', message }]);
  }
  if (await isItemMasterIndentType(tx, indentTypeId)) return;
  const message = name
    ? `"${name}" is not an Indent Type of Item Master column L (no active item is classified under it there). Choose one of the Indent Types listed.`
    : 'Choose an Indent Type from Item Master column L.';
  throw ValidationError(message, [{ field: 'indentTypeId', message }]);
}

/** The unclassified items accepted under MAPPED_ONLY_WARN, for the response (owner rule 4). */
const typeWarningsOf = (warnings: readonly LineTypeIssue[]) =>
  warnings.map((w) => ({ line: w.index + 1, itemId: w.itemId, itemCode: w.itemCode, reason: w.reason, message: w.message }));

/** Resolves item snapshots so a later Item Master edit cannot rewrite history. */
async function resolveLineItems(tx: Parameters<typeof txQuery>[0], lines: IndentBody['lines']): Promise<Map<number, TypedItem & {
  id: number; item_code: string; item_description: string; uom_id: number | null;
  item_specification: string; department_id: number | null; cost_centre_id: number | null;
  standard_rate: string | null; is_active: boolean; indent_type_id: number | null; indent_type_name: string | null;
}>> {
  const ids = [...new Set(lines.map((l) => l.itemId))];
  const items = await txQuery<{
    id: number; item_code: string; item_description: string; uom_id: number | null;
    item_specification: string; department_id: number | null; cost_centre_id: number | null;
    standard_rate: string | null; is_active: boolean;
    indent_type_id: number | null; indent_type_name: string | null;
  }>(
    tx,
    `SELECT i.*, it.name AS indent_type_name, mg.name AS main_group_name
       FROM items i
       LEFT JOIN lookups it ON it.id = i.indent_type_id
       LEFT JOIN lookups mg ON mg.id = i.main_group_id
      WHERE i.id = ANY($1) AND i.deleted_at IS NULL`,
    [ids],
  );
  const map = new Map(items.map((i) => [Number(i.id), i]));

  const missing = ids.filter((i) => !map.has(i));
  if (missing.length > 0) {
    throw ValidationError('One or more selected items no longer exist.', [
      { field: 'lines', message: `Unknown item id(s): ${missing.join(', ')}.` },
    ]);
  }
  const inactive = items.filter((i) => !i.is_active).map((i) => i.item_code);
  if (inactive.length > 0) {
    throw BusinessRuleError(
      `These items are inactive and cannot be indented: ${inactive.join(', ')}.`,
    );
  }
  return map;
}

router.post(
  '/',
  requirePermission('indent.create'),
  idempotent(),
  validateBody(indentSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as IndentBody;
    const userId = req.user!.id;
    const when = body.indentDate ? new Date(`${body.indentDate}T00:00:00`) : new Date();
    const indentDateStr = body.indentDate ?? dateStamp(when);
    // p12: an indent is dated today (India time) or earlier, never a later day.
    if (indentDateStr > istToday()) {
      throw ValidationError('Indent date cannot be in the future.', [
        { field: 'indentDate', message: `Indent date cannot be later than today (${istToday()}).` },
      ]);
    }

    if (body.requiredByDate < indentDateStr) {
      throw ValidationError('Expected Date must be on or after the indent date.', [
        { field: 'requiredByDate', message: 'Expected Date must be on or after the indent date.' },
      ]);
    }

    if (body.submit && !hasPermission(req, 'indent.create')) {
      throw AuthorizationError('You cannot submit indents.');
    }

    const { id, warnings } = await withTransaction(async (tx) => {
      const itemMap = await resolveLineItems(tx, body.lines);
      await assertIndentUnits(tx, body.lines, (itemId) => itemMap.get(itemId)!.item_code);

      // Indent Type item validation (domain/indent-item-type.ts): items mapped to another type
      // are refused, unclassified ones follow indent.item_type_rule (owner rule 4).
      let indentType: { id: number; name: string; code?: string } | null = null;
      if (body.indentTypeId) {
        const itRow = await txQueryOne<{ id: number; name: string; code: string }>(
          tx,
          "SELECT id, name, code FROM lookups WHERE id = $1 AND category = 'INDENT_TYPE' AND deleted_at IS NULL",
          [body.indentTypeId],
        );
        if (itRow) indentType = itRow;
      }
      await assertItemMasterIndentType(tx, body.indentTypeId, indentType?.name ?? null);
      const rule = await itemTypeRule(tx);
      const typeCheck = checkIndentItemTypes(body.lines, itemMap, indentType, rule);
      if (typeCheck.errors.length > 0) {
        throw ValidationError(
          'Some items do not match the selected indent type.',
          typeCheck.errors.map((e) => ({
            field: `lines.${e.index}.itemId`,
            message: e.message,
          })),
        );
      }

      // Directive 2-Dec-2026: numbered in the chosen Indent Type's series (Tools & Dies -> ZI/TD/...);
      // with no type naming one, the items' Item Master column-L type's when they agree, else SS.
      const indentToken = await resolveCategoryTokenForDocument(tx, {
        typeId: body.indentTypeId,
        itemIds: body.lines.map((l) => l.itemId),
      });
      const indentNo = await nextDocumentNumber(tx, 'INDENT', when, {
        prefix: CATEGORY_PREFIXES.INDENT[indentToken],
      });
      const status: IndentStatus = body.submit ? 'PENDING_APPROVAL' : 'DRAFT';
      const requester = await resolveRequester(tx, body.requesterUserId);

      const header = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO purchase_indent_headers
           (indent_no, indent_date, indent_time, indent_type_id, department_id, cost_centre_id,
            suggested_supplier_id, requested_by_user_id, required_by_date, expected_date_required,
            remarks, status,
            submitted_at, submitted_by, created_by, updated_by, requester_user_id, requester_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,$10,$11,$12,$13,$8,$8,$14,$15)
         RETURNING id`,
        [
          indentNo, indentDateStr, timeStamp(), body.indentTypeId ?? null,
          body.departmentId ?? null, body.costCentreId ?? null, body.suggestedSupplierId ?? null,
          userId, body.requiredByDate, body.remarks, status,
          body.submit ? new Date().toISOString() : null, body.submit ? userId : null,
          requester?.id ?? null, requester?.name ?? null,
        ],
      );
      if (!header) throw new Error('Failed to create indent header.');

      // Migration 148: the machine of each line (checked against the user's departments) and its URS.
      const scope = await machineScope(tx, req.user!);
      const lineIds: number[] = [];
      for (const [i, line] of body.lines.entries()) {
        const item = itemMap.get(line.itemId)!;
        const machine = await machineForLine(tx, line.machineId, scope, `lines.${i}.machineId`, null);
        const inserted = await txQueryOne<{ id: number }>(
          tx,
          `INSERT INTO purchase_indent_lines
             (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id,
              item_specification, department_id, cost_centre_id, estimated_rate, required_by_date, remarks,
              machine_id, machine_no, machine_department_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           RETURNING id`,
          [
            header.id, i + 1, item.id, item.item_code, item.item_description,
            toQty(line.indentQty),
            line.uomId ?? item.uom_id,
            line.itemSpecification || item.item_specification,
            line.departmentId ?? item.department_id ?? body.departmentId ?? null,
            line.costCentreId ?? item.cost_centre_id ?? body.costCentreId ?? null,
            line.estimatedRate != null && line.estimatedRate !== ''
              ? toRate(line.estimatedRate) : item.standard_rate,
            body.requiredByDate,
            line.remarks,
            ...machineParams(machine),
          ],
        );
        lineIds.push(Number(inserted!.id));
      }
      await assertDocumentTotalsFit(tx, 'indent', header.id);
      await saveIndentLinesUrs(tx, header.id, body.lines, lineIds, { actor: actorFrom(req), scope });
      // A new item needs its URS before the indent goes for approval (a draft is never held back).
      if (body.submit) await assertIndentUrsComplete(tx, header.id, indentNo, lineIds);

      if (body.submit) {
        const snap = await approvalSnapshot(tx, userId, req.user!.roles, null);
        await tx.query(
          `INSERT INTO indent_approvals
             (indent_id, action, actor_user_id, reason, from_status, to_status,
              actor_employee_id, actor_name, actor_roles, actor_department_id, actor_department_name,
              indent_department_id, indent_department_name, authority)
           VALUES ($1,'SUBMIT',$2,NULL,'DRAFT','PENDING_APPROVAL',$3,$4,$5,$6,$7,$8,$9,NULL)`,
          [
            header.id, userId,
            snap.actorEmployeeId, snap.actorName, snap.actorRoles,
            snap.actorDepartmentId, snap.actorDepartmentName,
            snap.indentDepartmentId, snap.indentDepartmentName,
          ],
        );
      }

      await auditIn(tx, {
        actor: actorFrom(req), action: body.submit ? 'SUBMIT' : 'CREATE',
        entity: 'purchase_indent', entityId: header.id, entityLabel: indentNo,
        after: { indentNo, status, lineCount: body.lines.length, requesterUserId: requester?.id ?? null },
      });

      return { id: header.id, warnings: typeCheck.warnings };
    });

    const created = await getIndentDocument(id, undefined, req.user);
    // The unclassified items accepted with a warning, for the form to show (owner rule 4).
    kickVendorSelectionWriteback();
    sendCreated(res, { ...created, type_warnings: typeWarningsOf(warnings) });
  }),
);

/**
 * A final status refuses an edit before anything else. Owner 5-Dec-2026: an indent CLOSED
 * automatically (every line ordered) may still be AMENDED by an indent.adjust holder; one closed by
 * hand is reopened first.
 */
function assertIndentStatusEditable(status: IndentStatus, closedBy: number | null, indentNo: string, mayAdjust: boolean): void {
  if (status === 'CLOSED' && mayAdjust) {
    if (closedBy != null) {
      throw BusinessRuleError(`Indent ${indentNo} was closed by hand. Reopen it first, then it can be amended.`, { rule: 'INDENT_CLOSED_BY_HAND' });
    }
    return;
  }
  if (status === 'REJECTED' || status === 'CANCELLED' || status === 'CLOSED') assertIndentEditable(status, indentNo);
}

router.put(
  '/:id',
  requireAnyPermission('indent.edit', 'indent.approve', 'indent.adjust'),
  validateBody(indentSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as IndentBody;
    const userId = req.user!.id;
    const mayAdjust = hasPermission(req, 'indent.adjust');

    const before = await queryOne<{
      status: IndentStatus; indent_no: string; requested_by_user_id: number;
      expected_date_required: boolean; indent_type_id: number | null; indent_date: string;
      created_by: number | null; requester_user_id: number | null; financial_year: string;
      department_id: number | null; cost_centre_id: number | null; suggested_supplier_id: number | null;
      required_by_date: string | null; remarks: string; closed_by: number | null; approved_on: string | null;
    }>(
      `SELECT status, indent_no, requested_by_user_id, expected_date_required, indent_type_id, indent_date, created_by,
              requester_user_id, financial_year, department_id, cost_centre_id, suggested_supplier_id, required_by_date, remarks,
              closed_by, to_char(approved_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS approved_on
         FROM purchase_indent_headers WHERE id = $1`,
      [id],
    );
    if (!before) throw NotFoundError('Purchase indent');
    // A sheet-imported indent is the sheet's record: its lines may carry sheet purchase orders,
    // and replacing them would cut those links. Its HOD decides its lines instead (067).
    if (before.created_by == null) {
      throw BusinessRuleError(
        `Indent ${before.indent_no} was imported from the business sheet and cannot be edited here. Its HOD approves or rejects its lines on the Indent Pending for PO screen.`,
      );
    }

    // Owner 2026-12-04: who may edit is decided under the row lock below (indentEditDecision);
    // a final status is refused here already.
    assertIndentStatusEditable(before.status, before.closed_by == null ? null : Number(before.closed_by), before.indent_no, mayAdjust);

    if (before.expected_date_required && !body.requiredByDate) {
      throw ValidationError('Expected Date is required.', [
        { field: 'requiredByDate', message: 'Expected Date is required.' },
      ]);
    }
    // The edit form's Date is saved (it was validated against, then silently dropped).
    const indentDate = body.indentDate ?? toDateOnly(before.indent_date);
    // p12: a changed date may not be later than today (a stored date is kept as it is).
    if (indentDate !== toDateOnly(before.indent_date) && indentDate > istToday()) {
      throw ValidationError('Indent date cannot be in the future.', [
        { field: 'indentDate', message: `Indent date cannot be later than today (${istToday()}).` },
      ]);
    }
    // The number belongs to its financial year's register (migration 120, chk_indent_fy): a readable
    // 422 instead of the constraint error when the date is moved across 1 April.
    assertDateInFinancialYear(indentDate, before.financial_year, 'indent', 'indentDate');
    if (body.requiredByDate && body.requiredByDate < indentDate) {
      throw ValidationError('Expected Date must be on or after the indent date.', [
        { field: 'requiredByDate', message: 'Expected Date must be on or after the indent date.' },
      ]);
    }

    const warnings = await withTransaction(async (tx) => {
      // Under the row lock: the status it is saved from, and no save by someone else since the form loaded it.
      const locked = await txQueryOne<{ status: IndentStatus; updated_at: unknown; department_id: number | null; closed_by: number | null }>(
        tx, 'SELECT status, updated_at, department_id, closed_by FROM purchase_indent_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!locked) throw NotFoundError('Purchase indent');
      assertIndentStatusEditable(locked.status, locked.closed_by == null ? null : Number(locked.closed_by), before.indent_no, mayAdjust);
      // Owner 2026-12-04 (indent edit permissions): only a Super Admin edits a created indent; an
      // HOD/Admin only one unapproved for correction (after the purchase orders on it were unapproved).
      // Owner 5-Dec-2026: an approved indent is AMENDED by an indent.adjust holder with its approval authority.
      const editRight = await indentEditDecision(
        tx, { id: userId, roles: req.user!.roles, isSuperAdmin: Boolean(req.user!.isSuperAdmin) },
        {
          id, indent_no: before.indent_no, status: locked.status, department_id: locked.department_id, created_by: before.created_by,
          closed_by: locked.closed_by == null ? null : Number(locked.closed_by),
          requested_by_user_id: before.requested_by_user_id == null ? null : Number(before.requested_by_user_id),
          requester_user_id: before.requester_user_id == null ? null : Number(before.requester_user_id),
        },
        { mayAdjust },
      );
      if (editRight.blocked) throw AuthorizationError(editRight.blocked);
      assertUnchangedSince(locked.updated_at, body.expectedUpdatedAt, `Indent ${before.indent_no}`);
      const amend = editRight.amend ?? null;
      const amendReason = (body.amendReason ?? '').trim();
      if (amend) {
        const problem = amendReasonProblem(amendReason);
        if (problem) throw ValidationError(problem, [{ field: 'amendReason', message: problem }]);
        if (body.submit) {
          throw BusinessRuleError(`Indent ${before.indent_no} is already approved: an amendment is saved as it is, never submitted again.`);
        }
        // The approval authority follows the department, so the department of an approved indent stays.
        if (Number(body.departmentId) !== Number(locked.department_id ?? 0)) {
          throw BusinessRuleError(
            `Indent ${before.indent_no} is approved, and its department decides who approves it, so an amendment cannot change it. ` +
            'Unapprove the indent to change its department. Nothing was saved.',
            { rule: 'INDENT_AMEND_DEPARTMENT' },
          );
        }
        if (indentDate !== toDateOnly(before.indent_date) && before.approved_on && indentDate > before.approved_on) {
          throw ValidationError('An approved indent cannot be dated after its approval.', [
            { field: 'indentDate', message: `Indent ${before.indent_no} was approved on ${before.approved_on}: its date cannot be later.` },
          ]);
        }
        // Every document_history row this save writes carries the reason (069 triggers).
        await setHistoryReason(tx, `Amended after approval: ${amendReason}`);
      }
      // The lines as they were, for the audit trail's original values.
      const linesBefore = await txQuery<{ line_no: number; item_code: string; indent_qty: string; uom_id: number | null; item_specification: string; machine_no: string | null }>(
        tx, 'SELECT line_no, item_code, indent_qty, uom_id, item_specification, machine_no FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no', [id],
      );
      const amendLinesBefore = amend ? await indentLineSnapshots(tx, id) : [];
      // A Super Admin editing an APPROVED indent no purchase order draws on: the approval no longer
      // covers what is saved, so the indent goes back for approval (re-approval as normal).
      let fromStatus: IndentStatus = locked.status;
      if (editRight.resetsApproval) {
        const resetReason = 'Edited by a Super Admin after approval: the indent needs approval again.';
        await tx.query(
          `UPDATE purchase_indent_headers
              SET status = 'PENDING_APPROVAL', approved_at = NULL, approved_by = NULL, updated_at = now(), updated_by = $2
            WHERE id = $1`,
          [id, userId],
        );
        await tx.query(
          `UPDATE purchase_indent_lines
              SET approval_status = 'PENDING_HOD', approved_qty = NULL, approval_decided_by = NULL, approval_decided_at = NULL,
                  approval_reason = NULL, approval_authority = NULL, updated_at = now()
            WHERE indent_id = $1 AND approval_status IN ('APPROVED', 'REJECTED')`,
          [id],
        );
        const resetSnap = await approvalSnapshot(tx, userId, req.user!.roles, null);
        await tx.query(
          `INSERT INTO indent_approvals
             (indent_id, action, actor_user_id, reason, from_status, to_status,
              actor_employee_id, actor_name, actor_roles, actor_department_id, actor_department_name,
              indent_department_id, indent_department_name, authority)
           VALUES ($1,'UNAPPROVE',$2,$3,'APPROVED','PENDING_APPROVAL',$4,$5,$6,$7,$8,$9,$10,'SUPER_ADMIN')`,
          [
            id, userId, resetReason,
            resetSnap.actorEmployeeId, resetSnap.actorName, resetSnap.actorRoles,
            resetSnap.actorDepartmentId, resetSnap.actorDepartmentName,
            resetSnap.indentDepartmentId, resetSnap.indentDepartmentName,
          ],
        );
        await auditIn(tx, {
          actor: actorFrom(req), action: 'UNAPPROVE', entity: 'purchase_indent', entityId: id, entityLabel: before.indent_no,
          before: { status: 'APPROVED' }, after: { status: 'PENDING_APPROVAL', editedBySuperAdmin: true }, message: resetReason,
        });
        fromStatus = 'PENDING_APPROVAL';
      }
      const itemMap = await resolveLineItems(tx, body.lines);
      await assertIndentUnits(tx, body.lines, (itemId) => itemMap.get(itemId)!.item_code);

      // Owner rule 3: an edit that does not send the type keeps the stored one (it used to clear it).
      const storedTypeId = before.indent_type_id == null ? null : Number(before.indent_type_id);
      const typeId = body.indentTypeId ?? storedTypeId;
      const typeChanged = typeId !== storedTypeId;
      // Indent Type item validation with grandfathered items check
      let indentType: { id: number; name: string; code?: string } | null = null;
      if (typeId) {
        const itRow = await txQueryOne<{ id: number; name: string; code: string }>(
          tx,
          "SELECT id, name, code FROM lookups WHERE id = $1 AND category = 'INDENT_TYPE' AND deleted_at IS NULL",
          [typeId],
        );
        if (itRow) indentType = itRow;
        // An older indent keeps its historical type while it is edited; a changed type must be
        // one of Item Master column L.
        if (typeChanged) await assertItemMasterIndentType(tx, typeId, itRow?.name ?? null);
        // The number never changes, and PO/GRN take their series from it: a numbered indent's type may
        // change only within its series (e.g. General Item <-> Maintenance Spares, both SS).
        const numberSeries = seriesOfDocumentNo(before.indent_no);
        const newSeries = typeChanged ? await tryResolveCategoryToken(tx, typeId) : null;
        if (numberSeries && newSeries && newSeries !== numberSeries) {
          throw BusinessRuleError(
            `Indent ${before.indent_no} is numbered in the ${numberSeries} series, and an indent number never changes. ` +
            `${itRow?.name ?? 'The chosen Indent Type'} belongs to the ${newSeries} series, so it cannot be chosen for this indent. ` +
            'Choose an Indent Type of the same series, or cancel this indent and raise a new one of the other type. Nothing was saved.',
            { rule: 'INDENT_TYPE_SERIES_CHANGE', indentNo: before.indent_no, series: numberSeries, chosenSeries: newSeries },
          );
        }
      }
      const rule = await itemTypeRule(tx);
      let grandfathered = new Set<number>();
      if (!typeChanged) {
        const existingLines = await txQuery<{ item_id: number }>(
          tx, 'SELECT item_id FROM purchase_indent_lines WHERE indent_id = $1', [id],
        );
        grandfathered = new Set(existingLines.map((l) => Number(l.item_id)));
      }
      const typeCheck = checkIndentItemTypes(body.lines, itemMap, indentType, rule, grandfathered);
      if (typeCheck.errors.length > 0) {
        throw ValidationError(
          'Some items do not match the selected indent type.',
          typeCheck.errors.map((e) => ({
            field: `lines.${e.index}.itemId`,
            message: e.message,
          })),
        );
      }

      const status: IndentStatus = body.submit ? 'PENDING_APPROVAL' : fromStatus;
      if (body.submit && !editRight.resetsApproval) assertIndentTransition(fromStatus, 'PENDING_APPROVAL');
      // Requested By: absent keeps the stored value; null clears it (the creator then shows).
      const requester = body.requesterUserId === undefined ? undefined : await resolveRequester(tx, body.requesterUserId);
      if (requester !== undefined) {
        await tx.query(
          'UPDATE purchase_indent_headers SET requester_user_id = $2, requester_name = $3 WHERE id = $1',
          [id, requester?.id ?? null, requester?.name ?? null],
        );
      }

      await tx.query(
        `UPDATE purchase_indent_headers
            SET indent_type_id = $2, department_id = $3, cost_centre_id = $4,
                suggested_supplier_id = $5, required_by_date = $6, remarks = $7,
                status = $8, submitted_at = COALESCE(submitted_at, $9), submitted_by = COALESCE(submitted_by, $10),
                indent_date = $11, updated_at = now(), updated_by = $10
          WHERE id = $1`,
        [
          id, typeId, body.departmentId ?? null, body.costCentreId ?? null,
          body.suggestedSupplierId ?? null, body.requiredByDate ?? null, body.remarks, status,
          body.submit ? new Date().toISOString() : null, userId, indentDate,
        ],
      );

      const lineTarget = {
        id, indentNo: before.indent_no, departmentId: body.departmentId ?? null,
        costCentreId: body.costCentreId ?? null, requiredByDate: body.requiredByDate ?? null,
      };
      // Migration 148: the machines the editor may choose (a line keeping its machine is always accepted).
      const scope = await machineScope(tx, req.user!);
      if (amend) {
        // Owner 5-Dec-2026: an amendment keeps line numbers and the decisions it does not touch;
        // what it changes is approved by the amender or goes back to the HOD (modules/indent/amend.ts).
        const result = await saveAmendedIndentLines(tx, lineTarget, body.lines, itemMap, {
          actor: { id: userId, roles: req.user!.roles, isSuperAdmin: Boolean(req.user!.isSuperAdmin) },
          amend, reason: amendReason, scope,
        });
        await assertDocumentTotalsFit(tx, 'indent', id);
        await saveIndentLinesUrs(tx, id, body.lines, result.lineIds, { actor: actorFrom(req), scope });
        // A line now pending, or quantity freed, reopens a closed indent; a fully ordered one closes.
        await recomputeIndentClosure(tx, id);
        // The Purchase Order tab shows each PO line's indent quantity: the ERP's own POs drawing on
        // this indent are written again (indent-line triggers queue only the Purchase Indent tab).
        await tx.query(
          `SELECT sheet_writeback_enqueue('Purchase Order', poh.id::text, poh.po_no, ARRAY['*'], '{}'::jsonb)
             FROM purchase_order_headers poh
            WHERE poh.created_by IS NOT NULL AND poh.status <> 'CANCELLED'
              AND EXISTS (SELECT 1 FROM purchase_order_lines pol JOIN po_indent_sources pis ON pis.po_line_id = pol.id
                           WHERE pol.po_id = poh.id AND pis.indent_id = $1)`,
          [id],
        );
        const after = await txQueryOne<{ status: string; indent_date: string; indent_type_id: number | null; cost_centre_id: number | null;
          suggested_supplier_id: number | null; required_by_date: string | null; remarks: string; requester_user_id: number | null }>(
          tx,
          `SELECT status, indent_date, indent_type_id, cost_centre_id, suggested_supplier_id, required_by_date, remarks, requester_user_id
             FROM purchase_indent_headers WHERE id = $1`,
          [id],
        );
        const headerOf = (h: { indent_date: string; indent_type_id: number | null; cost_centre_id: number | null;
          suggested_supplier_id: number | null; required_by_date: string | null; remarks: string; requester_user_id: number | null }) => ({
          indentDate: toDateOnly(h.indent_date), indentTypeId: h.indent_type_id == null ? null : Number(h.indent_type_id),
          costCentreId: h.cost_centre_id == null ? null : Number(h.cost_centre_id),
          suggestedSupplierId: h.suggested_supplier_id == null ? null : Number(h.suggested_supplier_id),
          requiredByDate: h.required_by_date == null ? null : toDateOnly(h.required_by_date), remarks: h.remarks ?? '',
          requesterUserId: h.requester_user_id == null ? null : Number(h.requester_user_id),
        });
        const headerBefore = headerOf(before);
        const headerAfter = headerOf(after!);
        const linesAfter = await indentLineSnapshots(tx, id);
        await auditIn(tx, {
          actor: actorFrom(req), action: 'AMEND', entity: 'purchase_indent', entityId: id, entityLabel: before.indent_no,
          before: { status: locked.status, departmentId: locked.department_id == null ? null : Number(locked.department_id), ...headerBefore, lines: amendLinesBefore },
          after: {
            status: after!.status, ...headerAfter, lines: linesAfter,
            changes: {
              header: diffFields(headerBefore, headerAfter, Object.keys(headerAfter)),
              lines: diffLines(amendLinesBefore, linesAfter, INDENT_LINE_FIELDS),
            },
            lineEffects: result.effects.filter((e) => e.effect !== 'UNCHANGED'),
            ...(result.removed.length > 0 ? { removedLines: result.removed } : {}),
            amendedBy: { authority: amend.authority, approvedChangesThemselves: amend.selfDecides },
          },
          message: `Amended after approval: ${amendReason}`,
        });
        return typeCheck.warnings;
      }

      // Matched by line id: an HOD's line decisions survive the edit (lines F4).
      const { removed: removedLines, lineIds } = await saveEditedIndentLines(tx, lineTarget, body.lines, itemMap, scope);
      await assertDocumentTotalsFit(tx, 'indent', id);
      await saveIndentLinesUrs(tx, id, body.lines, lineIds, { actor: actorFrom(req), scope });
      // A new item needs its URS before the indent goes (back) for approval; a draft is never held back.
      if (status === 'PENDING_APPROVAL' && (body.submit || editRight.resetsApproval)) {
        await assertIndentUrsComplete(tx, id, before.indent_no, lineIds);
      }
      const machinesAfter = new Map((await txQuery<{ line_no: number; machine_no: string | null }>(
        tx, 'SELECT line_no, machine_no FROM purchase_indent_lines WHERE indent_id = $1', [id],
      )).map((r) => [Number(r.line_no), r.machine_no ?? null]));

      if (body.submit) {
        const snap = await approvalSnapshot(tx, userId, req.user!.roles, null);
        await tx.query(
          `INSERT INTO indent_approvals
             (indent_id, action, actor_user_id, reason, from_status, to_status,
              actor_employee_id, actor_name, actor_roles, actor_department_id, actor_department_name,
              indent_department_id, indent_department_name, authority)
           VALUES ($1,'SUBMIT',$2,NULL,$3,'PENDING_APPROVAL',$4,$5,$6,$7,$8,$9,$10,NULL)`,
          [
            id, userId, fromStatus,
            snap.actorEmployeeId, snap.actorName, snap.actorRoles,
            snap.actorDepartmentId, snap.actorDepartmentName,
            snap.indentDepartmentId, snap.indentDepartmentName,
          ],
        );
      }

      await auditIn(tx, {
        actor: actorFrom(req), action: body.submit ? 'SUBMIT' : 'UPDATE',
        entity: 'purchase_indent', entityId: id, entityLabel: before.indent_no,
        // Original values (header and lines) next to what was saved (owner 2026-12-04: every edit
        // is on record with what it changed).
        before: {
          ...before, indent_date: toDateOnly(before.indent_date),
          required_by_date: before.required_by_date == null ? null : toDateOnly(before.required_by_date),
          lines: linesBefore.map((l) => ({ lineNo: Number(l.line_no), itemCode: l.item_code, qty: String(l.indent_qty), uomId: l.uom_id == null ? null : Number(l.uom_id), specification: l.item_specification, machineNo: l.machine_no ?? null })),
        },
        after: {
          status, indentDate, indentTypeId: typeId, lineCount: body.lines.length,
          departmentId: body.departmentId ?? null, costCentreId: body.costCentreId ?? null,
          suggestedSupplierId: body.suggestedSupplierId ?? null, requiredByDate: body.requiredByDate ?? null, remarks: body.remarks,
          lines: body.lines.map((l, i) => ({ lineNo: i + 1, itemCode: itemMap.get(l.itemId)?.item_code ?? null, qty: String(l.indentQty), uomId: l.uomId ?? null, specification: l.itemSpecification, machineNo: machinesAfter.get(i + 1) ?? null })),
          ...(editRight.resetsApproval ? { approvalReset: true } : {}),
          ...(removedLines.length > 0 ? { removedLines } : {}),
        },
      });
      return typeCheck.warnings;
    });

    kickVendorSelectionWriteback();
    const updated = await getIndentDocument(id, undefined, req.user);
    sendOk(res, { ...updated, type_warnings: typeWarningsOf(warnings) });
  }),
);

/* ── Workflow transitions ───────────────────────────────────────────────────── */

interface TransitionOptions {
  action: 'SUBMIT' | 'APPROVE' | 'REJECT' | 'CANCEL' | 'REOPEN' | 'CLOSE' | 'UNAPPROVE';
  to: IndentStatus;
  permission: string;
  reasonRequired?: boolean;
  auditAction: 'SUBMIT' | 'APPROVE' | 'REJECT' | 'CANCEL' | 'REOPEN' | 'CLOSE' | 'UNAPPROVE';
}

const reasonSchema = z.object({ reason: z.string().trim().max(1000).optional() });

function transitionRoute(path: string, opts: TransitionOptions) {
  router.post(
    path,
    requirePermission(opts.permission),
    validateBody(reasonSchema),
    asyncHandler(async (req, res) => {
      const id = idParam(req);
      const { reason } = req.body as z.infer<typeof reasonSchema>;
      const userId = req.user!.id;

      if (opts.reasonRequired && (!reason || reason.trim().length === 0)) {
        throw ValidationError('A reason is required.', [
          { field: 'reason', message: 'Please state the reason.' },
        ]);
      }

      const result = await withTransaction(async (tx) => {
        const header = await txQueryOne<{
          id: number; indent_no: string; status: IndentStatus; requested_by_user_id: number | null;
          department_id: number | null;
        }>(
          tx,
          `SELECT id, indent_no, status, requested_by_user_id, department_id
             FROM purchase_indent_headers WHERE id = $1 FOR UPDATE`,
          [id],
        );
        if (!header) throw NotFoundError('Purchase indent');

        assertNotAlready('Indent', header.indent_no, header.status, opts.to);
        assertIndentTransition(header.status, opts.to);

        // Department HOD / Purchase HOD authority check (WP-IND)
        let authRes: Awaited<ReturnType<typeof resolveIndentAuthority>> | null = null;
        if (opts.action === 'APPROVE' || opts.action === 'REJECT' || opts.action === 'UNAPPROVE') {
          const actor = {
            id: userId,
            roles: req.user!.roles,
            isSuperAdmin: Boolean(req.user!.isSuperAdmin),
          };
          authRes = await resolveIndentAuthority(tx, actor, header.department_id);
          if (!authRes.authority) {
            throw AuthorizationError(
              authRes.blockedReason ?? 'You do not have authority to decide on this indent.',
            );
          }
        }

        // Reopen is for a rejected indent, or for the requester pulling their own indent
        // back before a decision. From APPROVED it skipped UNAPPROVE's approve right and its
        // purchase-order check, so an indent already on a PO could be sent back to DRAFT
        // with indent.edit alone (2026-10-16 audit).
        if (opts.action === 'REOPEN') {
          const ownPending = header.status === 'PENDING_APPROVAL'
            && (header.requested_by_user_id === userId || req.user!.isSuperAdmin);
          if (header.status !== 'REJECTED' && !ownPending) {
            throw BusinessRuleError(
              header.status === 'APPROVED'
                ? `Indent ${header.indent_no} is approved. Use Unapprove, which checks the purchase orders drawing on it, instead of Reopen.`
                : `Only a rejected indent, or your own indent awaiting approval, can be reopened.`,
            );
          }
        }

        // Separation of duties: nobody approves their own requisition (ADR-011)
        // — EXCEPT a Super Admin, who by definition already holds every
        // permission in the system and cannot be routed around by requiring a
        // second approver that may not exist (e.g. a single-admin deployment,
        // or the admin genuinely is the only authorised Purchase Head). This
        // is a server-enforced role check (`req.user.isSuperAdmin`, computed
        // from the user's actual role grants — see auth/middleware.ts), never
        // a frontend-only bypass. An ordinary user with `indent.approve` but
        // without the Super Admin role is still blocked from self-approval.
        const isSelfApproval = opts.action === 'APPROVE' && header.requested_by_user_id === userId;
        if (isSelfApproval && !req.user!.isSuperAdmin) {
          throw BusinessRuleError(
            'You cannot approve an indent that you raised yourself. Another authorised approver must action it.',
          );
        }

        // A submitted indent must actually have lines.
        if (opts.action === 'SUBMIT') {
          const lines = await txQueryOne<{ n: string }>(
            tx, 'SELECT COUNT(*) AS n FROM purchase_indent_lines WHERE indent_id = $1', [id],
          );
          if (Number(lines?.n ?? 0) === 0) {
            throw BusinessRuleError('Add at least one item line before submitting this indent for approval.');
          }
          // Migration 148: a new item needs its URS before the indent goes for approval.
          await assertIndentUrsComplete(tx, id, header.indent_no);
        }

        // An indent that has already fed a PO cannot be cancelled underneath
        // it, nor reversed out of APPROVED at all — whether via a genuine
        // REJECT or via UNAPPROVE (back to DRAFT) — either would leave a PO's
        // source_qty referencing a line that is no longer a confirmed
        // commitment. Reverse the PO first in every case. A REJECT starting
        // from PENDING_APPROVAL never needs this check: nothing not-yet-
        // approved can have been drawn into a PO (v_indent_line_balance only
        // exposes APPROVED lines as PO-eligible).
        if (opts.action === 'UNAPPROVE' && header.status === 'APPROVED') {
          // Owner 2026-12-04 (Case B): the purchase orders drawing on it are unapproved first.
          const pos = await indentPurchaseOrders(tx, id);
          if (pos.issued.length > 0) {
            throw BusinessRuleError(
              `Indent ${header.indent_no} is on issued purchase order${pos.issued.length > 1 ? 's' : ''} ${pos.issued.join(', ')}. ` +
              `Unapprove ${pos.issued.length > 1 ? 'those purchase orders' : 'that purchase order'} first (an HOD/Admin, on the purchase order), then unapprove this indent.`,
              { rule: 'INDENT_UNAPPROVE_PO_FIRST', purchaseOrders: pos.issued },
            );
          }
        }
        const isReversingApproval = header.status === 'APPROVED' && opts.action === 'REJECT';
        if (opts.action === 'CANCEL' || isReversingApproval) {
          const consumed = await txQueryOne<{ n: string }>(
            tx,
            `SELECT COUNT(*) AS n FROM po_indent_sources pis
               JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
               JOIN purchase_order_headers poh ON poh.id = pol.po_id
              WHERE pis.indent_id = $1 AND poh.status <> 'CANCELLED'`,
            [id],
          );
          if (Number(consumed?.n ?? 0) > 0) {
            throw BusinessRuleError(
              opts.action === 'UNAPPROVE'
                ? `Indent ${header.indent_no} has already been converted into one or more purchase orders and ` +
                  `cannot be unapproved. Cancel or short-close the linked purchase orders first.`
                : opts.action === 'REJECT'
                ? `Indent ${header.indent_no} has already been converted into one or more purchase orders and ` +
                  `cannot be rejected. Cancel or short-close the linked purchase orders first.`
                : `Indent ${header.indent_no} has already been converted into one or more purchase orders and ` +
                  `cannot be cancelled. Cancel or short-close the linked purchase orders first.`,
            );
          }
        }

        const now = new Date().toISOString();
        const setters: Record<string, [string, unknown]> = {
          SUBMIT: ['submitted_at = $3, submitted_by = $4', now],
          APPROVE: ['approved_at = $3, approved_by = $4, rejected_at = NULL, rejected_by = NULL, rejection_reason = NULL', now],
          REJECT: [`rejected_at = $3, rejected_by = $4, rejection_reason = ${'$5'}`, now],
          CANCEL: ['closed_at = $3, closed_by = $4, close_reason = $5', now],
          REOPEN: ['approved_at = NULL, approved_by = NULL, rejected_at = NULL, rejected_by = NULL, rejection_reason = NULL, submitted_at = NULL, submitted_by = NULL', now],
          CLOSE: ['closed_at = $3, closed_by = $4, close_reason = $5', now],
          // Genuinely distinct from REJECT: clears the approval decision back
          // to a clean draft — never writes rejected_at/rejection_reason, so
          // an unapproved indent can never be mistaken for a rejected one.
          UNAPPROVE: ['approved_at = NULL, approved_by = NULL, rejected_at = NULL, rejected_by = NULL, rejection_reason = NULL, submitted_at = NULL, submitted_by = NULL', now],
        };
        const [setClause, stamp] = setters[opts.action]!;

        const params: unknown[] = [id, opts.to, stamp, userId];
        if (['REJECT', 'CANCEL', 'CLOSE'].includes(opts.action)) params.push(reason ?? null);

        // updated_at binds to the SAME $3 stamp every other timestamp column uses
        // here (not a bare now()) — REOPEN's own setClause never references $3
        // itself (it only nulls columns out), and PGlite (unlike a lenient
        // Postgres client) rejects a bound parameter the query text never uses
        // ("bind message supplies N parameters, but prepared statement requires
        // fewer"). Reusing $3 here keeps every action's parameter list valid.
        await tx.query(
          `UPDATE purchase_indent_headers
              SET status = $2, ${setClause}, updated_at = $3, updated_by = $4
            WHERE id = $1`,
          params,
        );

        // Line-level HOD state (067). Approving the indent approves every line still awaiting
        // its HOD, by the same authorised approver; unapproving or reopening clears line
        // decisions, so a later approval is a new decision, never a stale one.
        if (opts.action === 'APPROVE') {
          const pendingLines = await txQuery<{ id: number; indent_qty: string }>(
            tx, `SELECT id, indent_qty FROM purchase_indent_lines WHERE indent_id = $1 AND approval_status = 'PENDING_HOD'`, [id],
          );
          for (const pl of pendingLines) {
            await tx.query(
              `UPDATE purchase_indent_lines
                  SET approval_status = 'APPROVED', approved_qty = indent_qty, approval_decided_by = $2, approval_decided_at = now(),
                      approval_reason = $3, approval_authority = $4, approval_source = 'HOD_DECISION', updated_at = now()
                WHERE id = $1`,
              [pl.id, userId, reason ?? null, authRes?.authority ?? null],
            );
            await writeLineHistory(tx, { indent_line_id: Number(pl.id), indent_id: id }, {
              action: 'APPROVE', from: 'PENDING_HOD', to: 'APPROVED', qty: pl.indent_qty, reason: reason ?? 'Indent approved',
              actorId: userId, roles: req.user!.roles, authority: authRes?.authority ?? null, source: 'API',
            });
          }
        } else if (opts.action === 'UNAPPROVE' || opts.action === 'REOPEN') {
          await tx.query(
            `UPDATE purchase_indent_lines
                SET approval_status = 'PENDING_HOD', approved_qty = NULL, approval_decided_by = NULL, approval_decided_at = NULL,
                    approval_reason = NULL, approval_authority = NULL, updated_at = now()
              WHERE indent_id = $1 AND approval_status IN ('APPROVED', 'REJECTED')`,
            [id],
          );
        }

        const snap = await approvalSnapshot(tx, userId, req.user!.roles, authRes);
        await tx.query(
          `INSERT INTO indent_approvals
             (indent_id, action, actor_user_id, reason, from_status, to_status,
              actor_employee_id, actor_name, actor_roles, actor_department_id, actor_department_name,
              indent_department_id, indent_department_name, authority)
           VALUES ($1,$2,$3,$4,$5,$6, $7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            id, opts.action, userId, reason ?? null, header.status, opts.to,
            snap.actorEmployeeId, snap.actorName, snap.actorRoles,
            snap.actorDepartmentId, snap.actorDepartmentName,
            snap.indentDepartmentId, snap.indentDepartmentName, snap.authority,
          ],
        );

        await auditIn(tx, {
          actor: actorFrom(req), action: opts.auditAction, entity: 'purchase_indent',
          entityId: id, entityLabel: header.indent_no,
          before: { status: header.status },
          after: {
            status: opts.to,
            requestedByUserId: header.requested_by_user_id,
            actorUserId: userId,
            actorRoles: req.user!.roles,
            selfApproval: isSelfApproval,
          },
          message: reason ?? (isSelfApproval ? 'Self-approved by an authorised Super Admin.' : null),
        });

        return { indentNo: header.indent_no, from: header.status, to: opts.to };
      });

      sendOk(res, {
        ...result,
        message: `Indent ${result.indentNo} is now ${opts.to.replace(/_/g, ' ').toLowerCase()}.`,
      });
    }),
  );
}

transitionRoute('/:id/submit', { action: 'SUBMIT', to: 'PENDING_APPROVAL', permission: 'indent.create', auditAction: 'SUBMIT' });
transitionRoute('/:id/approve', { action: 'APPROVE', to: 'APPROVED', permission: 'indent.approve', auditAction: 'APPROVE' });
transitionRoute('/:id/reject', { action: 'REJECT', to: 'REJECTED', permission: 'indent.reject', auditAction: 'REJECT' });
transitionRoute('/:id/cancel', { action: 'CANCEL', to: 'CANCELLED', permission: 'indent.edit', auditAction: 'CANCEL' });
transitionRoute('/:id/reopen', { action: 'REOPEN', to: 'DRAFT', permission: 'indent.edit', auditAction: 'REOPEN' });
// UNAPPROVE requires approval authority (not mere edit authority) — it
// reverses another approver's (or the actor's own, subject to the same
// self-approval rule APPROVE already enforces) official decision, which is a
// materially different act from a requester correcting their own rejected draft.
// Owner 2026-12-04: the reason, when given, is on record (indent_approvals, audit_logs); the screens ask for it.
transitionRoute('/:id/unapprove', { action: 'UNAPPROVE', to: 'DRAFT', permission: 'indent.approve', auditAction: 'UNAPPROVE' });

/* ── DELETE /indents/:id (drafts only) ──────────────────────────────────────── */

router.delete(
  '/:id',
  requirePermission('indent.delete'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const header = await queryOne<{ indent_no: string; status: IndentStatus }>(
      'SELECT indent_no, status FROM purchase_indent_headers WHERE id = $1', [id],
    );
    if (!header) throw NotFoundError('Purchase indent');

    // SRS §20: posted transactional records are never hard-deleted through the UI.
    if (header.status !== 'DRAFT') {
      throw BusinessRuleError(
        `Only draft indents can be deleted. Indent ${header.indent_no} is ${header.status.replace(/_/g, ' ').toLowerCase()} — cancel it instead so the audit trail is preserved.`,
      );
    }

    await withTransaction(async (tx) => {
      await auditIn(tx, {
        actor: actorFrom(req), action: 'DELETE', entity: 'purchase_indent', entityId: id,
        entityLabel: header.indent_no, before: header,
      });
      await tx.query('DELETE FROM purchase_indent_headers WHERE id = $1', [id]);
    });

    sendOk(res, { deleted: true, message: `Draft indent ${header.indent_no} has been deleted.` });
  }),
);
/* ── Print-view / PDF / Excel (p2-docs) ───────────────────────────────────────
   The final soft-copy Purchase Indent: one model from the database (modules/documents),
   rendered as the preview, the PDF and the Excel copy. Previewing needs the view
   right; the PDF and the Excel copy are printable copies and need the print right. */

router.get(
  '/:id/print-view',
  requirePermission('indent.view'),
  asyncHandler(async (req, res) => { await sendDocumentHtml(res, 'indent', idParam(req)); }),
);

router.get(
  '/:id/pdf',
  requirePermission('indent.view', 'indent.print'),
  asyncHandler(async (req, res) => { await sendDocumentPdf(req, res, 'indent', idParam(req)); }),
);

router.get(
  '/:id/xlsx',
  requirePermission('indent.view', 'indent.print'),
  asyncHandler(async (req, res) => { await sendDocumentXlsx(req, res, 'indent', idParam(req)); }),
);

export default router;
