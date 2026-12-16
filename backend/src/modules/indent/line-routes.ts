/**
 * Indent LINE work (owner rules of 2026-11-30, migration 067):
 *
 *   GET  /indents/pending-lines          the "Indent Pending for PO" screen: every indent line with
 *                                        its HOD approval state, approved / ordered / Pending PO
 *                                        quantity and the POs it is on; backend filters, combinable,
 *                                        paginated, with totals and per-view counts.
 *   GET  /indents/pending-lines/export   the same rows (same filters) as an Excel workbook.
 *   GET  /indents/approval-queue         the HOD queue: lines awaiting the viewer's approval.
 *   POST /indents/lines/approve          HOD approval of lines (approved quantity optional).
 *   POST /indents/lines/reject           HOD rejection of lines (reason mandatory).
 *   POST /indents/:id/lines/:lineId/short-close | reopen   line close / reopen (reason mandatory).
 *   POST /indents/:id/short-close | reopen-closed            document close / reopen (reason mandatory).
 *   GET  /indents/reports/unmatched-requesters  requester names recorded on transactions that
 *                                        match no user (kept, listed, never discarded).
 *
 * Mounted by indent/routes.ts BEFORE its "/:id" routes, so "/lines/approve" is never read as
 * the transition "/:id/approve".
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder, itemPendingGrnJoin } from '../../db/index.js';
import { asyncHandler, sendOk, sendPage, validateBody, validateQuery, parsedQuery, csvArray, csvIdArray, idParam } from '../../core/http.js';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission, hasPermission } from '../../auth/middleware.js';
import { audit, auditIn, actorFrom } from '../../core/audit.js';
import { decidableIndentSql } from '../../domain/indent-approval.js';
import {
  approveIndentLines, rejectIndentLines, setIndentLineClosed, normalizePersonName,
  type LineDecisionContext,
} from '../../domain/indent-line-approval.js';
import { recomputeIndentClosure } from '../../domain/quantities.js';
import { optionalQtySchema } from '../../domain/quantity-input.js';
import { fyFilter, addFyFilter } from '../../domain/list-filters.js';
import { totalsByUom } from '../../domain/pending.js';

const router = Router();

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
const qtyText = z.string().trim().regex(/^\d{1,14}(\.\d{1,4})?$/).optional();

export const PENDING_VIEWS = [
  'ALL', 'PENDING_PO', 'PENDING_HOD', 'APPROVED', 'REJECTED', 'NOT_ORDERED', 'PARTIALLY_ORDERED', 'FULLY_ORDERED',
  'CLOSED', 'CANCELLED', 'OVERDUE',
] as const;
export type PendingView = (typeof PENDING_VIEWS)[number];

/**
 * "Indent Pending for PO" (owner directive 3-Dec-2026, item 6): the ONLY lines the Purchase Order
 * tab's subtab lists, and what the "Ready for PO" chip selects. Every condition is a column of
 * v_indent_line_balance — the pending quantity included (pending_po_qty = approved quantity less
 * what valid purchase orders hold), never recomputed here — so a line that is closed by any route
 * (short-closed in the ERP, or closed by the importer because the Purchase FMS column BE says
 * CLOSE: both set is_closed) drops out with no further change, and a repeated item stays its own
 * row (one row per indent line id, never merged by item code).
 *   · pending PO quantity above zero;
 *   · the line is not closed / short-closed (is_closed), carries no close reason (closed_reason, e.g.
 *     'FMS_CLOSE' from the importer; a reopen clears it), and is neither rejected nor cancelled;
 *   · the indent is approved: the line's approval is APPROVED and the indent is APPROVED (or still
 *     PENDING_APPROVAL with this line approved by its HOD, owner rule 2026-11-30) — never a DRAFT,
 *     REJECTED, CANCELLED or CLOSED (fully ordered or short-closed) indent.
 */
export const PENDING_FOR_PO_SQL = `(v.is_eligible_for_po
    AND v.pending_po_qty > 0
    AND NOT v.is_closed
    AND NOT EXISTS (SELECT 1 FROM purchase_indent_lines cl
                     WHERE cl.id = v.indent_line_id AND NULLIF(btrim(cl.closed_reason), '') IS NOT NULL)
    AND v.approval_state = 'APPROVED'
    AND v.indent_status IN ('APPROVED', 'PENDING_APPROVAL'))`;

/**
 * p17: a line's Pending PO Qty as every figure of this screen shows and adds it up: an approved
 * line's quantity still to order on a live line (v_indent_line_balance.open_pending_qty,
 * migration 151). A closed line, or one on a cancelled or closed indent, pends nothing: the
 * view's pending_po_qty still holds its approved remainder, and the "All" view's total added it.
 */
export const OPEN_PENDING_PO_SQL = "(CASE WHEN v.approval_state = 'APPROVED' THEN v.open_pending_qty ELSE 0 END)";

/**
 * Which screen asks: 'all' = Purchase Indent → Indent lines pending for PO (every view chip);
 * 'po' = Purchase Order → Indent Pending For PO, which only ever lists PENDING_FOR_PO_SQL lines,
 * whatever view is asked for. A user without indent.view only ever gets the 'po' scope.
 */
export const PENDING_SCOPES = ['all', 'po'] as const;

export const pendingLinesSchema = z.object({
  scope: z.enum(PENDING_SCOPES).default('all'),
  view: z.enum(PENDING_VIEWS).default('ALL'),
  search: z.string().trim().max(200).optional(),
  indentNo: z.string().trim().max(100).optional(),
  /** p8: one indent by id (the indent page's "lines awaiting HOD" link): a number alone names one per FY. */
  indentId: csvIdArray,
  /** p8: financial year(s) of the indent ('2026-27'). */
  fy: fyFilter,
  indentDateFrom: date, indentDateTo: date,
  requiredDateFrom: date, requiredDateTo: date,
  departmentId: csvIdArray,
  indentTypeId: csvIdArray,
  itemCode: z.string().trim().max(100).optional(),
  itemName: z.string().trim().max(200).optional(),
  employeeId: csvIdArray,
  requestedById: csvIdArray,
  requestedByName: z.string().trim().max(200).optional(),
  supplierId: csvIdArray,
  approvalStatus: csvArray,
  poStatus: csvArray,
  orderStatus: csvArray,
  pendingQtyMin: qtyText,
  pendingQtyMax: qtyText,
  decidableOnly: z.enum(['true', 'false']).optional(),
  /** p17: the line's unit(s) of measure (the UOM master's ids). */
  uomId: csvIdArray,
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
  sortBy: z.enum([
    'indentDate', 'indentNo', 'financialYear', 'requiredDate', 'pendingPoQty', 'itemCode',
    'department', 'requester', 'indentQty', 'orderedQty', 'orderStatus',
  ]).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});
export type PendingLinesQuery = z.infer<typeof pendingLinesSchema>;

/** The condition each view chip selects (on v = v_indent_line_balance, h = header). */
export const VIEW_SQL: Record<PendingView, string> = {
  ALL: 'TRUE',
  PENDING_PO: PENDING_FOR_PO_SQL,
  PENDING_HOD: "(v.approval_state = 'PENDING_HOD' AND NOT v.is_closed)",
  APPROVED: "(v.approval_state = 'APPROVED')",
  REJECTED: "(v.approval_state = 'REJECTED')",
  NOT_ORDERED: "(v.order_status = 'NOT_ORDERED' AND NOT v.is_closed AND v.approval_state NOT IN ('REJECTED', 'CANCELLED'))",
  PARTIALLY_ORDERED: "(v.order_status = 'PARTIALLY_ORDERED' AND NOT v.is_closed AND v.approval_state NOT IN ('REJECTED', 'CANCELLED'))",
  FULLY_ORDERED: "(v.order_status = 'FULLY_ORDERED')",
  CLOSED: "(v.is_closed OR h.status = 'CLOSED')",
  CANCELLED: "(v.approval_state = 'CANCELLED')",
  OVERDUE: '(v.overdue)',
};

const FROM = `
  FROM v_indent_line_balance v
  JOIN purchase_indent_headers h ON h.id = v.indent_id
  LEFT JOIN users rb ON rb.id = h.requested_by_user_id
  LEFT JOIN users rq ON rq.id = h.requester_user_id
  LEFT JOIN lookups d  ON d.id  = v.department_id
  LEFT JOIN lookups it ON it.id = v.indent_type_id
  LEFT JOIN suppliers ss ON ss.id = h.suggested_supplier_id
  LEFT JOIN LATERAL (
    SELECT string_agg(DISTINCT poh.po_no || CASE WHEN poh.financial_year <> h.financial_year
                                                  THEN ' (FY ' || poh.financial_year || ')' ELSE '' END, ', ') AS po_nos,
           COALESCE(json_agg(DISTINCT jsonb_build_object('id', poh.id, 'poNo', poh.po_no, 'financialYear', poh.financial_year))
                      FILTER (WHERE poh.id IS NOT NULL), '[]'::json) AS pos,
           string_agg(DISTINCT sp.supplier_name, ', ') AS suppliers,
           COALESCE(array_agg(DISTINCT poh.status) FILTER (WHERE poh.id IS NOT NULL), '{}') AS po_statuses,
           COALESCE(array_agg(DISTINCT poh.supplier_id) FILTER (WHERE poh.id IS NOT NULL), '{}') AS supplier_ids
      FROM po_indent_sources pis
      JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
      JOIN purchase_order_headers poh ON poh.id = pol.po_id
      JOIN suppliers sp ON sp.id = poh.supplier_id
     WHERE pis.indent_line_id = v.indent_line_id
  ) po ON TRUE`;

/** May the user bound at `userParam` decide this line (HOD queue)? Same rule as the header. */
export function viewerMayDecideSql(userParam: string): string {
  const id = `CAST(${userParam} AS bigint)`;
  return `(v.approval_state = 'PENDING_HOD' AND NOT v.is_closed
    AND ${decidableIndentSql(userParam, 'COALESCE(h.department_id, v.department_id)')}
    AND ((h.requested_by_user_id IS DISTINCT FROM ${id} AND h.requester_user_id IS DISTINCT FROM ${id})
         OR EXISTS (SELECT 1 FROM user_roles sur JOIN roles sr ON sr.id = sur.role_id AND sr.is_active = TRUE
                     WHERE sur.user_id = ${id} AND sr.code = 'SUPER_ADMIN')))`;
}

/** Every filter but the view chip (the chip counts are taken over this set). */
export function buildPendingLinesFilter(q: PendingLinesQuery, userId: number): SqlBuilder {
  const b = new SqlBuilder();
  const like = (v: string) => `%${v.toLowerCase()}%`;
  // The Purchase Order subtab: genuinely pending lines only, whatever else is asked.
  if (q.scope === 'po') b.addRaw(PENDING_FOR_PO_SQL);
  if (q.search) {
    const p = b.push(like(q.search));
    b.addRaw(`(lower(v.indent_no) LIKE ${p}
      OR lower(v.item_code) LIKE ${p}
      OR lower(v.item_description) LIKE ${p}
      OR lower(COALESCE(itm.item_name, '')) LIKE ${p}
      OR lower(COALESCE(h.requester_name, rq.employee_name, rb.employee_name, '')) LIKE ${p}
      OR lower(COALESCE(po.po_nos, '')) LIKE ${p}
      OR lower(COALESCE(po.suppliers, ss.supplier_name, '')) LIKE ${p}
      OR lower(COALESCE(d.name, '')) LIKE ${p}
      OR lower(COALESCE(it.name, '')) LIKE ${p})`);
  }
  b.add('lower(v.indent_no) LIKE ?', q.indentNo ? like(q.indentNo) : undefined);
  b.addIn('v.indent_id', q.indentId);
  addFyFilter(b, 'h.financial_year', q.fy);
  b.add('v.indent_date >= ?', q.indentDateFrom);
  b.add('v.indent_date <= ?', q.indentDateTo);
  b.add('v.required_by_date >= ?', q.requiredDateFrom);
  b.add('v.required_by_date <= ?', q.requiredDateTo);
  if (q.departmentId?.length) {
    const p = b.push(q.departmentId);
    b.addRaw(`(v.department_id = ANY(${p}) OR h.department_id = ANY(${p}))`);
  }
  b.addIn('v.indent_type_id', q.indentTypeId);
  b.add('lower(v.item_code) LIKE ?', q.itemCode ? like(q.itemCode) : undefined);
  if (q.itemName) {
    const p = b.push(like(q.itemName));
    b.addRaw(`(lower(v.item_description) LIKE ${p} OR lower(COALESCE(itm.item_name, '')) LIKE ${p})`);
  }
  b.addIn('h.requested_by_user_id', q.employeeId);
  if (q.requestedById?.length) {
    const p = b.push(q.requestedById);
    b.addRaw(`COALESCE(h.requester_user_id, h.requested_by_user_id) = ANY(${p})`);
  }
  if (q.requestedByName) {
    const p = b.push(like(q.requestedByName));
    b.addRaw(`(lower(COALESCE(h.requester_name, rq.employee_name, rb.employee_name, '')) LIKE ${p})`);
  }
  if (q.supplierId?.length) {
    const p = b.push(q.supplierId);
    b.addRaw(`(po.supplier_ids && CAST(${p} AS bigint[]) OR h.suggested_supplier_id = ANY(${p}))`);
  }
  b.addIn('v.approval_state', q.approvalStatus);
  b.addIn('v.order_status', q.orderStatus);
  if (q.poStatus?.length) {
    const p = b.push(q.poStatus);
    b.addRaw(`po.po_statuses && CAST(${p} AS text[])`);
  }
  b.add(`${OPEN_PENDING_PO_SQL} >= CAST(? AS numeric)`, q.pendingQtyMin);
  b.add(`${OPEN_PENDING_PO_SQL} <= CAST(? AS numeric)`, q.pendingQtyMax);
  b.addIn('v.uom_id', q.uomId);
  if (q.decidableOnly === 'true') b.addRaw(viewerMayDecideSql(b.push(userId)));
  return b;
}

const SORT: Record<NonNullable<PendingLinesQuery['sortBy']>, string> = {
  indentDate: 'v.indent_date',
  indentNo: 'v.indent_no',
  financialYear: 'h.financial_year',
  requiredDate: 'v.required_by_date',
  pendingPoQty: OPEN_PENDING_PO_SQL,
  itemCode: 'v.item_code',
  department: "COALESCE(d.name, '')",
  requester: "COALESCE(h.requester_name, rq.employee_name, rb.employee_name, '')",
  indentQty: 'v.indent_qty',
  orderedQty: 'v.ordered_qty',
  orderStatus: 'v.order_status',
};

function rowSelect(userParam: string): string {
  return `SELECT v.indent_line_id, v.indent_id, v.indent_no, h.financial_year, v.indent_date, v.indent_status, v.line_no,
            v.item_id, v.item_code, COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name, v.item_description, il.item_specification, um.code AS uom_code,
            v.department_id, d.name AS department_name, v.indent_type_id, it.name AS indent_type_name,
            h.suggested_supplier_id, ss.supplier_name AS suggested_supplier_name,
            v.required_by_date, v.indent_qty, v.approved_qty, v.ordered_qty, ${OPEN_PENDING_PO_SQL} AS pending_po_qty, v.pending_qty,
            COALESCE(itm.live_stock_qty, 0) AS live_stock_qty, COALESCE(pgrn.pending_grn_qty, 0) AS pending_grn_qty,
            v.awaiting_approval_qty, v.approval_state, v.approval_evidence, v.order_status, v.line_complete,
            v.is_closed, il.closed_reason, il.closed_at, cu.employee_name AS closed_by_name,
            v.overdue, v.open_pending_qty, v.due_date, (CURRENT_DATE - v.indent_date)::int AS age_days,
            rb.employee_name AS raised_by_name,
            COALESCE(h.requester_name, rq.employee_name, rb.employee_name) AS requester_name,
            po.po_nos AS linked_po_nos, po.pos AS linked_pos, po.suppliers AS linked_suppliers, po.po_statuses,
            ${viewerMayDecideSql(userParam)} AS viewer_may_decide`;
}

const ROW_JOINS = `
  JOIN purchase_indent_lines il ON il.id = v.indent_line_id
  LEFT JOIN items itm ON itm.id = v.item_id
  ${itemPendingGrnJoin('v.item_id')}
  LEFT JOIN lookups um ON um.id = v.uom_id
  LEFT JOIN users cu ON cu.id = il.closed_by`;

export async function pendingLinesPage(q: PendingLinesQuery, userId: number, all = false) {
  const b = buildPendingLinesFilter(q, userId);
  const viewSql = VIEW_SQL[q.scope === 'po' ? 'PENDING_PO' : q.view];
  const where = (b.where() ? `${b.where()} AND ` : 'WHERE ') + viewSql;
  // p17: pending figures add up live lines only (migration 151): a closed line, a cancelled or
  // closed indent, never adds to Pending PO Qty or to Awaiting HOD Approval; and every
  // quantity is given per unit of measure too (byUom), never only as one sum of all units.
  const AWAITING = "(CASE WHEN v.indent_status IN ('APPROVED', 'PENDING_APPROVAL') THEN v.awaiting_approval_qty ELSE 0 END)";
  const totals = await queryOne<Record<string, unknown>>(
    `SELECT COUNT(*)::int AS "lineCount", COUNT(DISTINCT v.indent_id)::int AS "indentCount",
            COALESCE(SUM(v.indent_qty), 0) AS "totalIndentQty", COALESCE(SUM(v.approved_qty), 0) AS "totalApprovedQty",
            COALESCE(SUM(v.ordered_qty), 0) AS "totalOrderedQty", COALESCE(SUM(${OPEN_PENDING_PO_SQL}), 0) AS "totalPendingPoQty",
            COALESCE(SUM(${AWAITING}), 0) AS "totalAwaitingApprovalQty",
            COALESCE(SUM(v.open_pending_qty), 0) AS "totalOpenPendingQty",
            (COUNT(*) FILTER (WHERE v.overdue))::int AS "overdueLineCount"
       ${FROM} ${where}`,
    b.params,
  );
  if (totals) {
    totals.byUom = await totalsByUom('v.uom_id', {
      indentQty: 'v.indent_qty', approvedQty: 'v.approved_qty', orderedQty: 'v.ordered_qty',
      pendingPoQty: OPEN_PENDING_PO_SQL, awaitingApprovalQty: AWAITING, openPendingQty: 'v.open_pending_qty',
    }, `${FROM} ${where}`, b.params);
  }
  const counts = await queryOne<Record<string, number>>(
    `SELECT ${PENDING_VIEWS.map((k) => `COUNT(*) FILTER (WHERE ${VIEW_SQL[k]})::int AS "${k}"`).join(', ')}
       ${FROM} ${b.where()}`,
    b.params,
  );
  const order = `${SORT[q.sortBy ?? 'indentDate']} ${q.sortDir === 'asc' ? 'ASC' : 'DESC'}`;
  const userParam = b.push(userId);
  const limit = all ? '' : `LIMIT ${b.push(q.pageSize)} OFFSET ${b.push((q.page - 1) * q.pageSize)}`;
  const rows = await query(
    `${rowSelect(userParam)} ${FROM} ${ROW_JOINS} ${where}
      ORDER BY ${order}, v.indent_no ASC, v.line_no ASC ${limit}`,
    b.params,
  );
  return { rows, total: Number(totals?.lineCount ?? 0), totals, viewCounts: counts };
}

router.get(
  '/pending-lines',
  requireAnyPermission('indent.view', 'po.view', 'po.create'),
  validateQuery(pendingLinesSchema),
  asyncHandler(async (req, res) => {
    const asked = parsedQuery<PendingLinesQuery>(res);
    // Reached with PO permissions alone (no indent.view), lock to PO worklist scope: eligible pending lines only.
    const q: PendingLinesQuery = hasPermission(req, 'indent.view') ? asked : { ...asked, scope: 'po' };
    const page = await pendingLinesPage(q, req.user!.id);
    sendPage(res, page.rows, page.total, q.page, q.pageSize, {
      totals: page.totals, viewCounts: page.viewCounts, scope: q.scope,
    });
  }),
);

router.get(
  '/approval-queue',
  requirePermission('indent.view'),
  validateQuery(pendingLinesSchema),
  asyncHandler(async (req, res) => {
    const q = { ...parsedQuery<PendingLinesQuery>(res), view: 'PENDING_HOD' as const, decidableOnly: 'true' as const };
    const page = await pendingLinesPage(q, req.user!.id);
    sendPage(res, page.rows, page.total, q.page, q.pageSize, { totals: page.totals, viewCounts: page.viewCounts });
  }),
);

const EXPORT_LIMIT = 20000;

router.get(
  '/pending-lines/export',
  requireAnyPermission('indent.export', 'po.export'),
  validateQuery(pendingLinesSchema),
  asyncHandler(async (req, res) => {
    const asked = parsedQuery<PendingLinesQuery>(res);
    const q: PendingLinesQuery = hasPermission(req, 'indent.view') ? asked : { ...asked, scope: 'po' };
    const page = await pendingLinesPage({ ...q, page: 1, pageSize: EXPORT_LIMIT }, req.user!.id, true);
    if (page.total > EXPORT_LIMIT) {
      throw BusinessRuleError(`The filters select ${page.total} lines; narrow them to at most ${EXPORT_LIMIT} to export.`);
    }
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Indent pending for PO');
    const cols: [string, string, number][] = [
      ['Sr. No.', 'sr_no', 8],
      ['Indent No', 'indent_no', 18], ['FY', 'financial_year', 9], ['Indent Date', 'indent_date', 12], ['Line', 'line_no', 6],
      ['Item Code', 'item_code', 16], ['Item Name', 'item_name', 36], ['Item Description', 'item_description', 40], ['UOM', 'uom_code', 8],
      ['Department', 'department_name', 18], ['Indent Type', 'indent_type_name', 16],
      ['Required Date', 'required_by_date', 12], ['Raised By', 'raised_by_name', 20], ['Requested By', 'requester_name', 20],
      ['Approval Status', 'approval_state', 16], ['Approval Evidence', 'approval_evidence', 18],
      ['Indent Qty', 'indent_qty', 12], ['Approved Qty', 'approved_qty', 12], ['Already PO Created Qty', 'ordered_qty', 20],
      ['Pending for PO Qty', 'pending_po_qty', 18], ['Live Stock', 'live_stock_qty', 13], ['Pending GRN', 'pending_grn_qty', 13],
      ['Order Status', 'order_status', 18], ['Closed', 'is_closed', 8],
      ['Overdue', 'overdue', 8], ['Linked POs', 'linked_po_nos', 24], ['Suppliers', 'linked_suppliers', 30],
    ];
    ws.columns = cols.map(([header, key, width]) => ({ header, key, width }));
    const asDate = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? '' : String(v).slice(0, 10));
    let srNo = 0;
    for (const r of page.rows as Record<string, unknown>[]) {
      srNo += 1;
      ws.addRow({
        ...r,
        sr_no: srNo,
        indent_date: asDate(r.indent_date), required_by_date: asDate(r.required_by_date),
        indent_qty: Number(r.indent_qty), approved_qty: Number(r.approved_qty), ordered_qty: Number(r.ordered_qty),
        pending_po_qty: Number(r.pending_po_qty), live_stock_qty: Number(r.live_stock_qty ?? 0), pending_grn_qty: Number(r.pending_grn_qty ?? 0),
        is_closed: r.is_closed ? 'Yes' : 'No', overdue: r.overdue ? 'Yes' : 'No',
      });
    }
    ws.addRow({});
    const t = page.totals ?? {};
    ws.addRow({ indent_no: `Totals (${page.total} lines, ${q.scope === 'po' ? 'pending for PO' : `view ${q.view}`})`, indent_qty: Number(t.totalIndentQty ?? 0), approved_qty: Number(t.totalApprovedQty ?? 0), ordered_qty: Number(t.totalOrderedQty ?? 0), pending_po_qty: Number(t.totalPendingPoQty ?? 0) });
    ws.getRow(1).font = { bold: true };
    const buf = await wb.xlsx.writeBuffer();
    await audit({ actor: actorFrom(req), action: 'EXPORT', entity: 'indent_pending_lines', after: { view: q.view, rows: page.total } });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="indent-pending-for-po-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.send(Buffer.from(buf as ArrayBuffer));
  }),
);

/* ── HOD decisions ─────────────────────────────────────────────────────────────── */

function decisionContext(req: Request): LineDecisionContext {
  return {
    actor: { id: req.user!.id, roles: req.user!.roles, isSuperAdmin: Boolean(req.user!.isSuperAdmin) },
    audit: actorFrom(req),
  };
}

const approveSchema = z.object({
  lines: z.array(z.object({
    indentLineId: z.coerce.number().int().positive(),
    // Blank = the whole indent quantity; otherwise the one quantity rule (domain/quantity-input.ts).
    approvedQty: optionalQtySchema('Approved quantity'),
  })).min(1, 'Choose at least one line.').max(500),
  remarks: z.string().trim().max(1000).optional(),
});

router.post(
  '/lines/approve',
  requirePermission('indent.approve'),
  validateBody(approveSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof approveSchema>;
    const ids = body.lines.map((l) => l.indentLineId);
    if (new Set(ids).size !== ids.length) throw ValidationError('A line is listed twice.');
    const result = await withTransaction((tx) => approveIndentLines(tx, body.lines, decisionContext(req), body.remarks?.trim() || null));
    sendOk(res, { approved: result.approved, message: `${result.approved} indent line(s) approved; their approved quantity can now be ordered.` });
  }),
);

const rejectSchema = z.object({
  indentLineIds: z.array(z.coerce.number().int().positive()).min(1, 'Choose at least one line.').max(500),
  reason: z.string().trim().max(1000).optional().default(''),
});

router.post(
  '/lines/reject',
  requirePermission('indent.reject'),
  validateBody(rejectSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof rejectSchema>;
    if (new Set(body.indentLineIds).size !== body.indentLineIds.length) throw ValidationError('A line is listed twice.');
    const result = await withTransaction((tx) => rejectIndentLines(tx, body.indentLineIds, body.reason, decisionContext(req)));
    sendOk(res, { rejected: result.rejected, message: `${result.rejected} indent line(s) rejected.` });
  }),
);

/* ── Close / reopen ───────────────────────────────────────────────────────────── */

const reasonSchema = z.object({ reason: z.string().trim().max(1000).optional().default('') });
const lineIdParam = (req: Request): number => {
  const n = Number(req.params.lineId);
  if (!Number.isInteger(n) || n <= 0) throw ValidationError('Invalid line id.');
  return n;
};
const CLOSE_PERMS = ['indent.approve', 'po.approve'] as const;

const bulkShortCloseSchema = z.object({
  reason: z.string().trim().max(1000).optional().default(''),
  indentLineIds: z.array(z.coerce.number().int().positive()).max(500).optional(),
  applyToFiltered: z.boolean().optional(),
  filter: pendingLinesSchema.omit({ page: true, pageSize: true, sortBy: true, sortDir: true }).optional(),
}).refine(
  (b) => b.applyToFiltered === true || (Array.isArray(b.indentLineIds) && b.indentLineIds.length > 0),
  { message: 'Choose at least one line or apply to the filtered lines.' },
);

router.post(
  '/lines/short-close',
  requireAnyPermission(...CLOSE_PERMS),
  validateBody(bulkShortCloseSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof bulkShortCloseSchema>;
    if (body.indentLineIds && new Set(body.indentLineIds).size !== body.indentLineIds.length) {
      throw ValidationError('A line is listed twice.');
    }
    const ctx = decisionContext(req);
    const result = await withTransaction(async (tx) => {
      let targets: { indent_line_id: number; indent_id: number }[];
      if (body.applyToFiltered) {
        const fq: PendingLinesQuery = {
          ...(body.filter ?? {}),
          // p7-del: "Short close all filtered" from the Indent Pending for PO subtab closes exactly the
          // lines that subtab lists (scope 'po'), never the wider ALL view.
          scope: body.filter?.scope ?? 'all',
          view: body.filter?.view ?? 'ALL',
          page: 1,
          pageSize: 50,
          sortDir: 'desc',
        };
        const b = buildPendingLinesFilter(fq, req.user!.id);
        const viewSql = VIEW_SQL[fq.scope === 'po' ? 'PENDING_PO' : fq.view];
        const where = (b.where() ? `${b.where()} AND ` : 'WHERE ')
          + `${viewSql} AND NOT v.is_closed AND NOT v.line_complete`
          + ` AND h.status NOT IN ('DRAFT', 'CANCELLED', 'REJECTED')`
          + ` AND v.approval_state NOT IN ('DRAFT', 'CANCELLED', 'REJECTED')`;
        targets = await txQuery<{ indent_line_id: number; indent_id: number }>(
          tx,
          `SELECT v.indent_line_id, v.indent_id ${FROM} ${where} ORDER BY v.indent_date ASC, v.indent_no ASC, v.line_no ASC LIMIT 2000`,
          b.params,
        );
      } else {
        targets = await txQuery<{ indent_line_id: number; indent_id: number }>(
          tx,
          `SELECT v.indent_line_id, v.indent_id FROM v_indent_line_balance v
            WHERE v.indent_line_id = ANY($1::bigint[])
            ORDER BY v.indent_id, v.line_no`,
          [body.indentLineIds!],
        );
        if (targets.length === 0) throw NotFoundError('Indent line');
      }
      if (targets.length === 0) {
        throw BusinessRuleError('None of the matching indent lines are open for short-close.');
      }
      const closedLines: { indentNo: string; lineNo: number }[] = [];
      for (const t of targets) {
        closedLines.push(await setIndentLineClosed(tx, Number(t.indent_id), Number(t.indent_line_id), true, body.reason, ctx));
      }
      if (closedLines.length > 1) {
        const indentCount = new Set(closedLines.map((c) => c.indentNo)).size;
        await auditIn(tx, {
          actor: ctx.audit, action: 'CLOSE', entity: 'purchase_indent_line_batch',
          entityLabel: `${closedLines.length} lines (${indentCount} indents)`,
          after: { count: closedLines.length, applyToFiltered: Boolean(body.applyToFiltered) },
          message: body.reason.trim(),
        });
      }
      return { closed: closedLines.length, indents: new Set(closedLines.map((c) => c.indentNo)).size };
    });
    sendOk(res, {
      closed: result.closed,
      indents: result.indents,
      message: `${result.closed} indent line(s) across ${result.indents} indent(s) short-closed.`,
    });
  }),
);

router.post(
  '/:id/lines/:lineId/short-close',
  requireAnyPermission(...CLOSE_PERMS),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const r = await withTransaction((tx) => setIndentLineClosed(tx, id, lineIdParam(req), true, (req.body as { reason: string }).reason, decisionContext(req)));
    sendOk(res, { message: `Line ${r.lineNo} of indent ${r.indentNo} has been short-closed; its remaining quantity is no longer pending.` });
  }),
);

router.post(
  '/:id/lines/:lineId/reopen',
  requireAnyPermission(...CLOSE_PERMS),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const r = await withTransaction((tx) => setIndentLineClosed(tx, id, lineIdParam(req), false, (req.body as { reason: string }).reason, decisionContext(req)));
    sendOk(res, { message: `Line ${r.lineNo} of indent ${r.indentNo} has been reopened.` });
  }),
);

router.post(
  '/:id/short-close',
  requireAnyPermission(...CLOSE_PERMS),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as { reason: string };
    const ctx = decisionContext(req);
    const result = await withTransaction(async (tx) => {
      const h = await txQueryOne<{ indent_no: string; status: string }>(
        tx, 'SELECT indent_no, status FROM purchase_indent_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Purchase indent');
      if (!['APPROVED', 'PENDING_APPROVAL'].includes(h.status)) {
        throw BusinessRuleError(`Indent ${h.indent_no} is ${h.status.replace(/_/g, ' ').toLowerCase()}; only an approved or pending indent can be short-closed.`);
      }
      const open = await txQuery<{ indent_line_id: number }>(
        tx, 'SELECT indent_line_id FROM v_indent_line_balance WHERE indent_id = $1 AND NOT line_complete AND NOT is_closed ORDER BY line_no', [id],
      );
      for (const l of open) await setIndentLineClosed(tx, id, Number(l.indent_line_id), true, reason, ctx);
      // Every line is complete now; an approved indent closes, a pending one is closed explicitly.
      await tx.query(
        `UPDATE purchase_indent_headers SET status = 'CLOSED', closed_at = now(), closed_by = $2, close_reason = $3,
                updated_at = now(), updated_by = $2 WHERE id = $1 AND status IN ('APPROVED', 'PENDING_APPROVAL', 'CLOSED')`,
        [id, ctx.actor.id, reason.trim()],
      );
      await auditIn(tx, {
        actor: ctx.audit, action: 'CLOSE', entity: 'purchase_indent', entityId: id, entityLabel: h.indent_no,
        before: { status: h.status }, after: { status: 'CLOSED', linesClosed: open.length }, message: reason.trim(),
      });
      return { indentNo: h.indent_no, lines: open.length };
    });
    sendOk(res, { message: `Indent ${result.indentNo} has been short-closed (${result.lines} open line(s) closed).` });
  }),
);

router.post(
  '/:id/reopen-closed',
  requireAnyPermission(...CLOSE_PERMS),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as { reason: string };
    const ctx = decisionContext(req);
    const result = await withTransaction(async (tx) => {
      const h = await txQueryOne<{ indent_no: string; status: string }>(
        tx, 'SELECT indent_no, status FROM purchase_indent_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Purchase indent');
      if (h.status !== 'CLOSED') throw BusinessRuleError(`Indent ${h.indent_no} is not closed.`);
      // The header first: back to the decision it had before it closed (approved, or still
      // awaiting its HOD when it never had a header approval), then the lines the close closed
      // (each keeps its own history row).
      await tx.query(
        `UPDATE purchase_indent_headers
            SET status = CASE WHEN approved_at IS NOT NULL OR approved_by IS NOT NULL THEN 'APPROVED' ELSE 'PENDING_APPROVAL' END,
                closed_at = NULL, closed_by = NULL, close_reason = NULL,
                updated_at = now(), updated_by = $2 WHERE id = $1 AND status = 'CLOSED'`,
        [id, ctx.actor.id],
      );
      const closed = await txQuery<{ id: number }>(
        tx, 'SELECT id FROM purchase_indent_lines WHERE indent_id = $1 AND is_closed ORDER BY line_no', [id],
      );
      for (const l of closed) await setIndentLineClosed(tx, id, Number(l.id), false, reason, ctx);
      await recomputeIndentClosure(tx, id);
      await auditIn(tx, {
        actor: ctx.audit, action: 'REOPEN', entity: 'purchase_indent', entityId: id, entityLabel: h.indent_no,
        before: { status: 'CLOSED' }, after: { status: 'APPROVED', linesReopened: closed.length }, message: reason.trim(),
      });
      return { indentNo: h.indent_no, lines: closed.length };
    });
    sendOk(res, { message: `Indent ${result.indentNo} has been reopened (${result.lines} line(s) reopened).` });
  }),
);

/* ── Requester names that match no user ──────────────────────────────────────── */

router.get(
  '/reports/unmatched-requesters',
  requirePermission('indent.view'),
  asyncHandler(async (_req, res) => {
    const rows = await query<{ name: string; source: string; documents: number; first_date: string; last_date: string }>(
      `SELECT requester_name AS name, 'PURCHASE_INDENT' AS source, COUNT(*)::int AS documents,
              MIN(indent_date) AS first_date, MAX(indent_date) AS last_date
         FROM purchase_indent_headers
        WHERE requester_user_id IS NULL AND requester_name IS NOT NULL AND btrim(requester_name) <> ''
        GROUP BY requester_name
       UNION ALL
       SELECT requester_name, 'PURCHASE_ORDER', COUNT(*)::int, MIN(po_date), MAX(po_date)
         FROM purchase_order_headers
        WHERE requester_user_id IS NULL AND requester_name IS NOT NULL AND btrim(requester_name) <> ''
        GROUP BY requester_name
        ORDER BY 3 DESC, 1`,
    );
    const depts = new Set((await query<{ name: string }>(
      "SELECT name FROM lookups WHERE category = 'DEPARTMENT' AND deleted_at IS NULL",
    )).map((d) => normalizePersonName(d.name)));
    sendOk(res, rows.map((r) => ({
      ...r,
      kind: depts.has(normalizePersonName(r.name)) || /^(administrator|admin)$/i.test(r.name.trim()) ? 'DEPARTMENT_OR_ROLE' : 'PERSON',
    })));
  }),
);

export default router;
