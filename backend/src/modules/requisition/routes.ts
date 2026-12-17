/**
 * Requisition — Purchase Module tab 4 (material request, distinct from the
 * supplier-facing Indent → PO → GRN chain — see status.ts header comment).
 *
 * USER creates → SUBMIT → HOD APPROVE/REJECT/RETURN → STORE ISSUE (atomic
 * stock deduction + issue slip) → COMPLETED. Reuses, unchanged: document
 * numbering (nextDocumentNumber), the audit trail, requirePermission /
 * requireAnyPermission, the lookups master (Department/Cost Centre/Machine),
 * and the stock ledger (domain/stock.ts issueRequisitionLine).
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { query, queryOne, execute, withTransaction, txQuery, txQueryOne, SqlBuilder, itemPendingGrnJoin, type Queryable } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, resolveSort, offsetOf, idParam, csvArray, csvIdArray, attachmentDisposition,
} from '../../core/http.js';
import { tableXlsx, XLSX_TABLE_CAP } from '../../core/xlsx-table.js';
import { NotFoundError, BusinessRuleError, ValidationError, AuthorizationError, ConflictError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { auditIn, audit, actorFrom } from '../../core/audit.js';
import { idempotent } from '../../core/idempotency.js';
import { setHistoryReason } from '../../core/actor-context.js';
import { nextDocumentNumber, dateStamp, timeStamp, toDateOnly } from '../../domain/numbering.js';
import {
  assertRequisitionTransition, assertRequisitionEditable, assertNotAlready, REQUISITION_ISSUABLE, type RequisitionStatus,
} from '../../domain/status.js';
import { toQty, dec } from '../../domain/money.js';
import { recomputeRequisitionStatus } from '../../domain/quantities.js';
import {
  lineQtySchema, splitQtySchema, itemUnitCodes, assertWholeUnitQuantities, assertDocumentTotalsFit,
} from '../../domain/quantity-input.js';
import { expectedUpdatedAtSchema, assertUnchangedSince } from '../../domain/edit-version.js';
import { issueRequisitionLine, reverseRequisitionIssueLine, ensureMlnIssueColumns } from '../../domain/stock.js';
import { sendDocumentHtml, sendDocumentPdf, sendDocumentXlsx } from '../documents/routes.js'; // p2-docs
import { kickWriteback } from '../sheet-writeback/worker.js';
import { kickImportedItemsSync } from '../imported-items/sync.js';
import { kickReorderIndentCheck } from '../../domain/reorder-indent.js';
import { assertRequisitionStock, itemAvailability, zeroStockRestrictionOn, ZERO_STOCK_MESSAGE } from '../../domain/requisition-stock.js';
import {
  approverBasis, approvalScope, decisionRefusal, deciderScope, maySelfDecide, isOwnRequisition, viewerMayDecideSql,
  SELF_APPROVAL_MESSAGE, SELF_DECISION_MESSAGE, NOT_APPROVER_MESSAGE, WRONG_DEPARTMENT_MESSAGE,
  type ApprovalScope, type DeciderScope,
} from '../../domain/requisition-approval.js';
import { addContains, containsText } from '../../domain/list-filters.js';
import { docTotalsByUom, totalsByUom, type UomTotal } from '../../domain/pending.js';

/** Which pending requisitions the signed-in user may decide (domain/requisition-approval.ts). */
async function requisitionDeciderScope(req: { user?: import('../../auth/middleware.js').AuthUser }): Promise<ApprovalScope> {
  if (!req.user) return { basis: null, unrestricted: false, maySelf: false, authorizedDepartmentIds: [], authorizedCostCentreIds: [] };
  return withTransaction((tx) => approvalScope(tx, req.user!));
}

const router = Router();

/**
 * p4-writeback: the change was recorded in the write-back outbox by migration 073's triggers, in the
 * same transaction as the change; this only starts the next write pass now instead of in up to 20 s.
 * (It replaced requisition/google-sheets.ts, which cleared the whole Requisition tab on every change.)
 */
function triggerRequisitionSheetSync(_actor: ReturnType<typeof actorFrom>): void {
  kickWriteback(); // coalesced: a burst of changes starts one pass a few seconds later
}

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/* ── Department → HOD mapping (reuses lookups.extra JSONB, ADR-014) ─────────── */

router.get(
  '/departments/:id/hod',
  requireAnyPermission('lookup.view', 'requisition.view', 'requisition.create'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const row = await queryOne<{ category: string; name: string; extra: Record<string, unknown> }>(
      'SELECT category, name, extra FROM lookups WHERE id = $1 AND deleted_at IS NULL', [id],
    );
    if (!row || row.category !== 'DEPARTMENT') throw NotFoundError('Department');
    let hodUserId = row.extra?.hodUserId ? Number(row.extra.hodUserId) : null;
    let hod = hodUserId
      ? await queryOne<{ id: number; employee_name: string; employee_id: string }>(
          'SELECT id, employee_name, employee_id FROM users WHERE id = $1 AND deleted_at IS NULL', [hodUserId],
        )
      : null;
    let hodName = typeof row.extra?.hodName === 'string' ? row.extra.hodName : '';

    if (!hod && hodName) {
      hod = await queryOne<{ id: number; employee_name: string; employee_id: string }>(
        'SELECT id, employee_name, employee_id FROM users WHERE lower(employee_name) = lower($1) AND deleted_at IS NULL LIMIT 1',
        [hodName],
      );
      if (!hod) {
        const clean = hodName.replace(/^Mr\.?\s*/i, '').trim();
        hod = await queryOne<{ id: number; employee_name: string; employee_id: string }>(
          'SELECT id, employee_name, employee_id FROM users WHERE lower(employee_name) LIKE lower($1) AND deleted_at IS NULL ORDER BY id ASC LIMIT 1',
          [`%${clean}%`],
        );
      }
    }

    if (!hod && row.name.trim().toUpperCase() === 'MDO') {
      hod = await queryOne<{ id: number; employee_name: string; employee_id: string }>(
        "SELECT id, employee_name, employee_id FROM users WHERE employee_id = '10221' AND deleted_at IS NULL",
      );
    }

    if (hod) {
      hodUserId = hod.id;
      hodName = hod.employee_name;
    }

    sendOk(res, { departmentId: id, hodUserId, hodName, hod });
  }),
);

router.put(
  '/departments/:id/hod',
  requirePermission('lookup.edit'),
  validateBody(z.object({ hodUserId: z.coerce.number().int().positive().nullable() })),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { hodUserId } = req.body as { hodUserId: number | null };

    const dept = await queryOne<{ category: string; name: string; extra: Record<string, unknown> }>(
      'SELECT category, name, extra FROM lookups WHERE id = $1 AND deleted_at IS NULL', [id],
    );
    if (!dept || dept.category !== 'DEPARTMENT') throw NotFoundError('Department');

    let hodUser: { id: number; employee_name: string } | null = null;
    if (hodUserId != null) {
      hodUser = await queryOne<{ id: number; employee_name: string }>('SELECT id, employee_name FROM users WHERE id = $1 AND deleted_at IS NULL', [hodUserId]);
      if (!hodUser) throw ValidationError('The selected HOD user does not exist.', [{ field: 'hodUserId', message: 'Not found.' }]);
    }

    await withTransaction(async (tx) => {
      const nextExtra: Record<string, unknown> = { ...dept.extra, hodUserId };
      if (hodUser) {
        nextExtra.hodName = hodUser.employee_name;
      }
      await tx.query('UPDATE lookups SET extra = $2, updated_at = now(), updated_by = $3 WHERE id = $1',
        [id, JSON.stringify(nextExtra), req.user!.id]);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'department_hod', entityId: id, entityLabel: dept.name,
        before: { hodUserId: dept.extra?.hodUserId ?? null }, after: { hodUserId },
      });
    });
    sendOk(res, { departmentId: id, hodUserId, message: `HOD mapping for ${dept.name} updated.` });
  }),
);

/** Resolves the department's currently-mapped HOD, snapshotting the name too. */
async function resolveHod(tx: Queryable, departmentId: number | null): Promise<{ hodUserId: number | null; hodName: string }> {
  if (!departmentId) return { hodUserId: null, hodName: '' };
  const dept = await txQueryOne<{ name: string; extra: Record<string, unknown> }>(
    tx, 'SELECT name, extra FROM lookups WHERE id = $1', [departmentId],
  );
  let hodUserId = dept?.extra?.hodUserId ? Number(dept.extra.hodUserId) : null;
  let hodName = typeof dept?.extra?.hodName === 'string' ? dept.extra.hodName : '';

  if (hodUserId) {
    const hod = await txQueryOne<{ employee_name: string }>(
      tx, 'SELECT employee_name FROM users WHERE id = $1 AND deleted_at IS NULL', [hodUserId],
    );
    if (hod?.employee_name) hodName = hod.employee_name;
  } else if (hodName) {
    let matchedUser = await txQueryOne<{ id: number; employee_name: string }>(
      tx, 'SELECT id, employee_name FROM users WHERE lower(employee_name) = lower($1) AND deleted_at IS NULL LIMIT 1', [hodName],
    );
    if (!matchedUser) {
      const clean = hodName.replace(/^Mr\.?\s*/i, '').trim();
      matchedUser = await txQueryOne<{ id: number; employee_name: string }>(
        tx, 'SELECT id, employee_name FROM users WHERE lower(employee_name) LIKE lower($1) AND deleted_at IS NULL ORDER BY id ASC LIMIT 1', [`%${clean}%`],
      );
    }
    if (matchedUser) {
      hodUserId = matchedUser.id;
      hodName = matchedUser.employee_name;
    }
  }

  // Explicit MDO fallback
  if (!hodUserId && dept?.name?.trim().toUpperCase() === 'MDO') {
    const kunal = await txQueryOne<{ id: number; employee_name: string }>(
      tx, "SELECT id, employee_name FROM users WHERE employee_id = '10221' AND deleted_at IS NULL",
    );
    if (kunal) {
      hodUserId = kunal.id;
      hodName = kunal.employee_name;
    }
  }

  return { hodUserId, hodName };
}

/* ── List ───────────────────────────────────────────────────────────────────── */

const SORTABLE: Record<string, string> = {
  requisitionNo: 'h.requisition_no',
  requisitionDate: 'h.requisition_date',
  status: 'h.status',
  createdAt: 'h.created_at',
};

/** The list's query; its Export accepts exactly the same, views included (io/datasets.ts). */
export const listSchema = listQuerySchema.extend({
  status: csvArray,
  /** User-facing, independent status columns (v_requisition_header_balance) — never merged with `status`. */
  hodStatus: csvArray,
  storeStatus: csvArray,
  departmentId: csvIdArray,
  requesterId: csvIdArray,
  requesterUserId: csvArray,
  userId: csvIdArray,
  hodId: csvIdArray,
  machineId: csvIdArray,
  costCentreId: csvIdArray,
  itemId: csvIdArray,
  /** p17: unit(s) of measure — requisitions with a line in one of them; the quantity totals per unit count only those lines. */
  uomId: csvIdArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  /** `mine` | `hod-pending` | `store-queue` | omitted (everything the caller may view). */
  view: z.enum(['mine', 'hod-pending', 'store-queue']).optional(),
  /** The requisitions the requisition KPIs count: every one but cancelled. */
  excludeCancelled: z.enum(['true', 'false']).optional(),
  /** Owner, 2-Dec (common filters): requisition number contains. */
  docNo: containsText,
});

export const LIST_FROM = `
  FROM requisition_headers h
  JOIN v_requisition_header_balance b ON b.requisition_id = h.id
  LEFT JOIN users ru ON ru.id = h.requester_user_id
  LEFT JOIN lookups d ON d.id = h.department_id`;

export function buildFilter(q: z.infer<typeof listSchema>, userId: number, decider: ApprovalScope | DeciderScope = 'NONE'): SqlBuilder {
  const b = new SqlBuilder();
  b.addIn('h.status', q.status);
  if (q.excludeCancelled === 'true') b.addRaw("h.status <> 'CANCELLED'");
  b.addIn('b.hod_status', q.hodStatus);
  b.addIn('b.store_status', q.storeStatus);
  b.addIn('h.department_id', q.departmentId);
  if (q.requesterUserId && q.requesterUserId.length > 0) {
    const positiveIds = q.requesterUserId.map(Number).filter((n) => n > 0);
    const nonNumeric = q.requesterUserId.filter((s) => isNaN(Number(s)));
    if (positiveIds.length > 0) {
      const p = b.push(positiveIds);
      b.addRaw(`(h.requester_user_id = ANY(${p}) OR EXISTS (SELECT 1 FROM users ru WHERE ru.id = ANY(${p}) AND lower(btrim(COALESCE(h.employee_name, ''))) = lower(btrim(ru.employee_name))))`);
    }
    if (nonNumeric.length > 0) {
      const p = b.push(nonNumeric.map((s) => `%${s.toLowerCase()}%`));
      b.addRaw(`(lower(COALESCE(h.employee_name, '')) LIKE ANY(${p}))`);
    }
  } else if (q.requesterId && q.requesterId.length > 0) {
    b.addIn('h.requester_user_id', q.requesterId);
  }
  if (q.userId && q.userId.length > 0) {
    b.addIn('h.created_by', q.userId);
  }
  b.addIn('h.hod_user_id', q.hodId);
  b.addIn('h.machine_id', q.machineId);
  b.addIn('h.cost_centre_id', q.costCentreId);
  b.add('h.requisition_date >= ?', q.dateFrom);
  b.add('h.requisition_date <= ?', q.dateTo);
  addContains(b, 'h.requisition_no', q.docNo);
  if (q.itemId && q.itemId.length > 0) {
    const p = b.push(q.itemId);
    b.addRaw(`EXISTS (SELECT 1 FROM requisition_lines l WHERE l.requisition_id = h.id AND l.item_id = ANY(${p}))`);
  }
  if (q.uomId && q.uomId.length > 0) {
    const p = b.push(q.uomId);
    b.addRaw(`EXISTS (SELECT 1 FROM requisition_lines l WHERE l.requisition_id = h.id AND l.uom_id = ANY(${p}))`);
  }
  if (q.view === 'mine') {
    b.add('h.requester_user_id = ?', userId);
  } else if (q.view === 'hod-pending') {
    b.addRaw(viewerMayDecideSql(decider, (v) => b.push(v), userId));
  } else if (q.view === 'store-queue') {
    b.addRaw("h.status IN ('APPROVED','PARTIALLY_ISSUED')");
  }
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(h.requisition_no) LIKE ${p} OR lower(COALESCE(ru.employee_name,'')) LIKE ${p} ` +
      `OR lower(COALESCE(ru.employee_id,'')) LIKE ${p} OR lower(COALESCE(d.name,'')) LIKE ${p} ` +
      `OR EXISTS (SELECT 1 FROM requisition_lines l WHERE l.requisition_id = h.id ` +
      `AND (lower(l.item_code) LIKE ${p} OR lower(l.item_description) LIKE ${p})))`,
    );
  }
  return b;
}

router.get(
  '/',
  requirePermission('requisition.view'),
  validateQuery(listSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const decider = await requisitionDeciderScope(req);
    const b = buildFilter(q, req.user!.id, decider);

    const totalRow = await queryOne<{ n: string }>(`SELECT COUNT(*) AS n ${LIST_FROM} ${b.where()}`, b.params);
    const total = Number(totalRow?.n ?? 0);
    const order = resolveSort(q, SORTABLE, 'requisitionDate');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const viewerMayDecide = viewerMayDecideSql(decider, (v) => b.push(v), req.user!.id);

    const rows = await query(
      `SELECT h.id, h.requisition_no, h.requisition_date, h.status,
              h.employee_name, h.employee_code, h.department_name, h.hod_name, h.machine_id, h.cost_centre_id,
              h.requester_user_id, h.hod_user_id, h.created_by,
              ${viewerMayDecide} AS viewer_may_decide,
              cc.name AS cost_centre_name, m.name AS machine_name,
              b.hod_status, b.store_status,
              b.line_count, b.total_requested_qty, b.total_issued_qty, b.total_pending_qty, b.total_excess_qty,
              (SELECT string_agg(DISTINCT l.item_code, ', ' ORDER BY l.item_code) FROM requisition_lines l WHERE l.requisition_id = h.id) AS item_codes,
              (SELECT l.item_description FROM requisition_lines l WHERE l.requisition_id = h.id ORDER BY l.line_no LIMIT 1) AS first_item_description,
              (SELECT i.live_stock_qty FROM requisition_lines l JOIN items i ON i.id = l.item_id
                WHERE l.requisition_id = h.id ORDER BY l.line_no LIMIT 1) AS first_item_available_stock,
              (SELECT COALESCE(SUM(plb.open_pending_qty), 0) FROM requisition_lines l
                 JOIN v_po_line_balance plb ON plb.item_id = l.item_id
                WHERE l.requisition_id = h.id AND l.line_no = (SELECT MIN(l2.line_no) FROM requisition_lines l2 WHERE l2.requisition_id = h.id)) AS first_item_pending_grn_qty,
              (SELECT i.issue_slip_no FROM requisition_issues i WHERE i.requisition_id = h.id AND i.status = 'POSTED'
                ORDER BY i.created_at DESC LIMIT 1) AS last_issue_slip_no,
              (SELECT MAX(i.issue_date) FROM requisition_issues i WHERE i.requisition_id = h.id AND i.status = 'POSTED') AS last_issue_date,
              (CURRENT_DATE - h.requisition_date)::int AS age_days
         ${LIST_FROM}
         LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
         LEFT JOIN lookups m ON m.id = h.machine_id
         ${b.where()}
        ORDER BY ${order}, h.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    // p17: each row's quantities per unit of measure (uom_totals: requestedQty, issuedQty,
    // pendingQty); under a unit filter only the lines in those units.
    const ids = rows.map((r) => Number(r.id));
    const unit = q.uomId?.length ? ' AND lb.uom_id = ANY($2)' : '';
    const rowUom = ids.length === 0 ? new Map<number, UomTotal[]>() : await docTotalsByUom(
      'lb.requisition_id', 'lb.uom_id',
      { requestedQty: 'lb.requested_qty', issuedQty: 'lb.issued_qty', pendingQty: 'lb.pending_qty' },
      `FROM v_requisition_line_balance lb WHERE lb.requisition_id = ANY($1)${unit}`, unit ? [ids, q.uomId] : [ids],
    );
    for (const r of rows) r.uom_totals = rowUom.get(Number(r.id)) ?? [];

    const cb = buildFilter({ ...q, status: undefined, hodStatus: undefined, storeStatus: undefined }, req.user!.id, decider);
    const tb = buildFilter(q, req.user!.id, decider);
    // p17: the quantity totals per unit of measure, over the lines of the listed requisitions
    // (under a unit filter, only the lines in those units).
    const ub = buildFilter(q, req.user!.id, decider);
    const unitScope = q.uomId?.length ? ` AND lb.uom_id = ANY(${ub.push(q.uomId)})` : '';
    const [statusCounts, hodStatusCounts, storeStatusCounts, totalsRow, byUom] = await Promise.all([
      query<{ status: string; n: string }>(`SELECT h.status, COUNT(*) AS n ${LIST_FROM} ${cb.where()} GROUP BY h.status`, cb.params),
      query<{ hod_status: string; n: string }>(`SELECT b.hod_status, COUNT(*) AS n ${LIST_FROM} ${cb.where()} GROUP BY b.hod_status`, cb.params),
      query<{ store_status: string; n: string }>(`SELECT b.store_status, COUNT(*) AS n ${LIST_FROM} ${cb.where()} GROUP BY b.store_status`, cb.params),
      queryOne<{
        requisition_count: string;
        line_count: string;
        total_requested_qty: string;
        total_issued_qty: string;
        total_pending_qty: string;
        total_excess_qty: string;
      }>(
        `SELECT
           COUNT(DISTINCT h.id) AS requisition_count,
           COALESCE(SUM(b.line_count), 0) AS line_count,
           COALESCE(SUM(b.total_requested_qty), 0) AS total_requested_qty,
           COALESCE(SUM(b.total_issued_qty), 0) AS total_issued_qty,
           COALESCE(SUM(b.total_pending_qty), 0) AS total_pending_qty,
           COALESCE(SUM(b.total_excess_qty), 0) AS total_excess_qty
         ${LIST_FROM}
         ${tb.where()}`,
        tb.params,
      ),
      totalsByUom('lb.uom_id', {
        requestedQty: 'lb.requested_qty', issuedQty: 'lb.issued_qty', pendingQty: 'lb.pending_qty', excessQty: 'lb.excess_qty',
      }, `${LIST_FROM} JOIN v_requisition_line_balance lb ON lb.requisition_id = h.id${unitScope} ${ub.where()}`, ub.params),
    ]);

    sendPage(res, rows, total, q.page, q.pageSize, {
      statusCounts: Object.fromEntries(statusCounts.map((c) => [c.status, Number(c.n)])),
      hodStatusCounts: Object.fromEntries(hodStatusCounts.map((c) => [c.hod_status, Number(c.n)])),
      storeStatusCounts: Object.fromEntries(storeStatusCounts.map((c) => [c.store_status, Number(c.n)])),
      totals: {
        requisitionCount: Number(totalsRow?.requisition_count ?? total),
        lineCount: Number(totalsRow?.line_count ?? 0),
        totalRequestedQty: Number(totalsRow?.total_requested_qty ?? 0),
        totalIssuedQty: Number(totalsRow?.total_issued_qty ?? 0),
        totalPendingQty: Number(totalsRow?.total_pending_qty ?? 0),
        totalExcessQty: Number(totalsRow?.total_excess_qty ?? 0),
        byUom,
      },
    });
  }),
);

/* ── Detail ─────────────────────────────────────────────────────────────────── */

/* ── GET /requisitions/stock-availability?itemIds=1,2 — Live Available Stock for the form ──────
 * Read now from the database (no cache): live stock, what approved requisitions still hold, what is
 * available, and whether the Zero Live Stock restriction blocks the item. */
const availabilitySchema = z.object({
  itemIds: z.string().trim().regex(/^\d+(,\d+)*$/, 'Comma-separated item ids.'),
  excludeRequisitionId: z.coerce.number().int().positive().optional(),
});
router.get(
  '/stock-availability',
  requireAnyPermission('requisition.create', 'requisition.view', 'requisition.issue'),
  asyncHandler(async (req, res) => {
    const { itemIds, excludeRequisitionId } = availabilitySchema.parse(req.query);
    const ids = itemIds.split(',').map(Number).slice(0, 200);
    const result = await withTransaction(async (tx) => {
      const ruleOn = await zeroStockRestrictionOn(tx);
      const avail = await itemAvailability(tx, ids, { ruleOn, excludeRequisitionId });
      return { ruleOn, items: [...avail.values()] };
    });
    res.set('Cache-Control', 'no-store');
    sendOk(res, result, { message: ZERO_STOCK_MESSAGE, readAt: new Date().toISOString() });
  }),
);

/* ── GET /requisitions/issued-items — Actual issued material transactions ──────
 * Strictly returns ONLY item-wise rows where material was physically issued
 * (ri.status = 'POSTED' AND ril.issue_qty > 0), excluding un-issued requests,
 * pending approvals, approved-but-unissued requisitions, and cancelled rows. */
const issuedItemsSchema = listQuerySchema.extend({
  status: csvArray,
  departmentId: csvIdArray,
  itemId: csvIdArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  ids: csvIdArray,
});

const ISSUED_STATUS_EXPR = `
  CASE
    WHEN COALESCE(v.pending_qty, 0) <= 0 AND (rh.status IN ('FULLY_ISSUED', 'CLOSED') OR rl.short_closed_at IS NOT NULL) THEN 'Completed'
    WHEN COALESCE(v.pending_qty, 0) > 0 THEN 'Partially Issued'
    ELSE 'Issued'
  END`;

const ISSUED_FROM = `
  FROM requisition_issue_lines ril
  JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
  JOIN requisition_headers rh ON rh.id = ri.requisition_id
  JOIN requisition_lines rl ON rl.id = ril.requisition_line_id
  JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
  LEFT JOIN items itm ON itm.id = ril.item_id
  LEFT JOIN lookups u ON u.id = COALESCE(ril.uom_id, rl.uom_id, itm.uom_id)
  LEFT JOIN lookups d ON d.id = rh.department_id
  LEFT JOIN users ru ON ru.id = rh.requester_user_id
  LEFT JOIN users ibu ON ibu.id = ri.store_user_id`;

function buildIssuedItemsFilter(q: z.infer<typeof issuedItemsSchema>): SqlBuilder {
  const b = new SqlBuilder();
  b.addRaw(`ri.status = 'POSTED'`);
  b.addRaw(`ril.issue_qty > 0`);
  b.addRaw(`rh.status NOT IN ('DRAFT', 'PENDING_APPROVAL', 'RETURNED', 'REJECTED', 'CANCELLED')`);
  b.addIn('ril.id', q.ids);
  b.addIn('rh.department_id', q.departmentId);
  b.addIn('ril.item_id', q.itemId);
  b.add('ri.issue_date >= ?', q.dateFrom);
  b.add('ri.issue_date <= ?', q.dateTo);
  if (q.status && q.status.length > 0) {
    const p = b.push(q.status);
    b.addRaw(`(${ISSUED_STATUS_EXPR}) = ANY(${p})`);
  }
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(ri.issue_slip_no) LIKE ${p} ` +
      `OR lower(rh.requisition_no) LIKE ${p} ` +
      `OR lower(COALESCE(itm.item_code, rl.item_code, '')) LIKE ${p} ` +
      `OR lower(COALESCE(NULLIF(itm.item_name, ''), itm.item_description, rl.item_description, '')) LIKE ${p} ` +
      `OR lower(COALESCE(d.name, rh.department_name, '')) LIKE ${p} ` +
      `OR lower(COALESCE(ru.employee_name, rh.employee_name, '')) LIKE ${p} ` +
      `OR lower(COALESCE(ibu.employee_name, '')) LIKE ${p})`,
    );
  }
  return b;
}

const ISSUED_SORTABLE: Record<string, string> = {
  issueDate: 'ri.issue_date',
  issueSlipNo: 'ri.issue_slip_no',
  requisitionNo: 'rh.requisition_no',
  itemCode: 'itm.item_code',
  actualIssuedQty: 'ril.issue_qty',
  createdAt: 'ri.created_at',
};

router.get(
  '/issued-items',
  requirePermission('requisition.view'),
  validateQuery(issuedItemsSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof issuedItemsSchema>>(res);
    const b = buildIssuedItemsFilter(q);
    const totalRow = await queryOne<{ n: string }>(`SELECT COUNT(*)::int AS n ${ISSUED_FROM} ${b.where()}`, b.params);
    const total = Number(totalRow?.n ?? 0);
    const order = resolveSort(q, ISSUED_SORTABLE, 'issueDate');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const rows = await query<Record<string, unknown>>(
      `SELECT ril.id AS issue_line_id,
              ri.id AS issue_id,
              rh.id AS requisition_id,
              rl.id AS requisition_line_id,
              ri.issue_slip_no,
              rh.requisition_no,
              ri.issue_date,
              ri.issue_time,
              COALESCE(d.name, rh.department_name, '') AS department_name,
              COALESCE(ru.employee_name, rh.employee_name, '') AS requested_by,
              COALESCE(ru.employee_id, rh.employee_code, '') AS requested_by_code,
              ril.item_id,
              COALESCE(itm.item_code, rl.item_code) AS item_code,
              COALESCE(NULLIF(itm.item_name, ''), itm.item_description, rl.item_description) AS item_name,
              u.code AS uom_code,
              rl.requested_qty AS requisition_qty,
              rl.requested_qty AS approved_qty,
              ril.issue_qty AS actual_issued_qty,
              COALESCE(v.pending_qty, 0) AS pending_issue_qty,
              COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
              COALESCE(ibu.employee_name, '') AS issued_by,
              ${ISSUED_STATUS_EXPR} AS status
         ${ISSUED_FROM}
         ${b.where()}
        ORDER BY ${order}, ril.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    const sb = buildIssuedItemsFilter(q);
    const summary = await queryOne<{
      txn_count: string;
      slip_count: string;
      req_count: string;
      total_issued_qty: string;
      total_pending_qty: string;
      completed_cnt: string;
      partial_cnt: string;
    }>(
      `SELECT COUNT(*)::int AS txn_count,
              COUNT(DISTINCT ri.id)::int AS slip_count,
              COUNT(DISTINCT rh.id)::int AS req_count,
              COALESCE(SUM(ril.issue_qty), 0) AS total_issued_qty,
              COALESCE(SUM(v.pending_qty), 0) AS total_pending_qty,
              COUNT(*) FILTER (WHERE (${ISSUED_STATUS_EXPR}) = 'Completed')::int AS completed_cnt,
              COUNT(*) FILTER (WHERE (${ISSUED_STATUS_EXPR}) = 'Partially Issued')::int AS partial_cnt
         ${ISSUED_FROM}
         ${sb.where()}`,
      sb.params,
    );

    sendPage(res, rows, total, q.page, q.pageSize, { summary });
  }),
);

router.get(
  '/issued-items/export',
  requireAnyPermission('requisition.export', 'requisition.issue'),
  validateQuery(issuedItemsSchema.extend({ format: z.enum(['xlsx', 'csv']).optional().default('xlsx') })),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof issuedItemsSchema> & { format: 'xlsx' | 'csv' }>(res);
    const b = buildIssuedItemsFilter(q);
    const lim = b.push(XLSX_TABLE_CAP);
    const rows = await query<Record<string, unknown>>(
      `SELECT ROW_NUMBER() OVER (ORDER BY ri.issue_date DESC, ril.id DESC)::int AS sr_no,
              ri.issue_slip_no,
              rh.requisition_no,
              ri.issue_date,
              COALESCE(d.name, rh.department_name, '') AS department_name,
              COALESCE(ru.employee_name, rh.employee_name, '') AS requested_by,
              COALESCE(itm.item_code, rl.item_code) AS item_code,
              COALESCE(NULLIF(itm.item_name, ''), itm.item_description, rl.item_description) AS item_name,
              u.code AS uom_code,
              rl.requested_qty AS requisition_qty,
              rl.requested_qty AS approved_qty,
              ril.issue_qty AS actual_issued_qty,
              COALESCE(v.pending_qty, 0) AS pending_issue_qty,
              COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
              COALESCE(ibu.employee_name, '') AS issued_by,
              ${ISSUED_STATUS_EXPR} AS status
         ${ISSUED_FROM}
         ${b.where()}
        ORDER BY ri.issue_date DESC, ril.id DESC
        LIMIT ${lim}`,
      b.params,
    );

    if (q.format === 'csv') {
      const headers = [
        'Sr. No.', 'Issue Slip No.', 'Requisition No.', 'Issue Date', 'Department', 'Requested By',
        'Item Code', 'Item Name', 'UOM', 'Requisition Qty', 'Approved Qty',
        'Actual Issued Qty', 'Pending Issue Qty', 'Live Stock', 'Issued By', 'Status',
      ];
      const escCsv = (val: unknown) => {
        let s = val == null ? '' : val instanceof Date ? val.toISOString().slice(0, 10) : String(val);
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [
        headers.map(escCsv).join(','),
        ...rows.map((r) => [
          r.sr_no, r.issue_slip_no, r.requisition_no, r.issue_date, r.department_name, r.requested_by,
          r.item_code, r.item_name, r.uom_code, r.requisition_qty, r.approved_qty,
          r.actual_issued_qty, r.pending_issue_qty, r.live_stock_qty, r.issued_by, r.status,
        ].map(escCsv).join(',')),
      ];
      const buf = Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', attachmentDisposition('requisition-issued-items', 'csv'));
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Cache-Control', 'no-store');
      res.end(buf);
    } else {
      const buf = await tableXlsx({
        title: 'Requisition Material Issue Register',
        sheet: 'Issued Items',
        filters: [q.search ? `Search: ${q.search}` : 'All actual issued transactions'],
        generatedBy: `${req.user!.employeeName ?? ''} (${req.user!.employeeId ?? ''})`.trim(),
        columns: [
          { key: 'sr_no', label: 'Sr. No.', width: 8 },
          { key: 'issue_slip_no', label: 'Issue Slip No.', width: 20 },
          { key: 'requisition_no', label: 'Requisition No.', width: 20 },
          { key: 'issue_date', label: 'Issue Date', type: 'date', width: 13 },
          { key: 'department_name', label: 'Department', width: 18 },
          { key: 'requested_by', label: 'Requested By', width: 20 },
          { key: 'item_code', label: 'Item Code', width: 16 },
          { key: 'item_name', label: 'Item Name', width: 28 },
          { key: 'uom_code', label: 'UOM', width: 8 },
          { key: 'requisition_qty', label: 'Requisition Qty', type: 'qty', width: 14 },
          { key: 'approved_qty', label: 'Approved Qty', type: 'qty', width: 14 },
          { key: 'actual_issued_qty', label: 'Actual Issued Qty', type: 'qty', width: 15 },
          { key: 'pending_issue_qty', label: 'Pending Issue Qty', type: 'qty', width: 15 },
          { key: 'live_stock_qty', label: 'Live Stock', type: 'qty', width: 14 },
          { key: 'issued_by', label: 'Issued By', width: 18 },
          { key: 'status', label: 'Status', width: 16 },
        ],
        rows,
        total: rows.length,
      });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', attachmentDisposition('requisition-issued-items', 'xlsx'));
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(buf);
    }
    await audit({ actor: actorFrom(req), action: 'EXPORT', entity: 'requisition_issue', message: `Exported ${rows.length} issued item row(s).` });
  }),
);

router.get(
  '/:id',
  requirePermission('requisition.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const header = await queryOne<Record<string, unknown>>(
      `SELECT h.*, ru.employee_name AS requester_name_live, ru.employee_id AS requester_employee_id,
              d.name AS department_name_live, cc.name AS cost_centre_name, m.name AS machine_name,
              su.employee_name AS submitted_by_name, hu.employee_name AS hod_decided_by_name,
              cu.employee_name AS created_by_name, xu.employee_name AS closed_by_name,
              hb.hod_status, hb.store_status,
              hb.total_requested_qty, hb.total_issued_qty, hb.total_pending_qty, hb.total_excess_qty
         FROM requisition_headers h
         JOIN v_requisition_header_balance hb ON hb.requisition_id = h.id
         LEFT JOIN users ru ON ru.id = h.requester_user_id
         LEFT JOIN lookups d ON d.id = h.department_id
         LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
         LEFT JOIN lookups m ON m.id = h.machine_id
         LEFT JOIN users su ON su.id = h.submitted_by
         LEFT JOIN users hu ON hu.id = h.hod_decided_by
         LEFT JOIN users cu ON cu.id = h.created_by
         LEFT JOIN users xu ON xu.id = h.closed_by
        WHERE h.id = $1`,
      [id],
    );
    if (!header) throw NotFoundError('Requisition');

    const lines = await query(
      `SELECT v.*, u.code AS uom_code, u.name AS uom_name, l.remarks,
              COALESCE(i.live_stock_qty, 0) AS available_stock,
              COALESCE(i.live_stock_qty, 0) AS live_stock_qty,
              COALESCE(pgrn.pending_grn_qty, 0) AS pending_grn_qty,
              COALESCE(
                NULLIF(i.standard_rate, 0),
                -- the latest GRN rate: a line removed from its GRN (migration 147) keeps its rate but is not a receipt
                (SELECT gl.rate FROM grn_lines gl WHERE gl.item_id = l.item_id AND gl.rate > 0 AND gl.voided_at IS NULL ORDER BY gl.id DESC LIMIT 1)
              ) AS estimated_rate,
              CASE
                WHEN COALESCE(
                  NULLIF(i.standard_rate, 0),
                  (SELECT gl.rate FROM grn_lines gl WHERE gl.item_id = l.item_id AND gl.rate > 0 AND gl.voided_at IS NULL ORDER BY gl.id DESC LIMIT 1)
                ) IS NOT NULL
                THEN ROUND(l.requested_qty * COALESCE(
                  NULLIF(i.standard_rate, 0),
                  (SELECT gl.rate FROM grn_lines gl WHERE gl.item_id = l.item_id AND gl.rate > 0 AND gl.voided_at IS NULL ORDER BY gl.id DESC LIMIT 1)
                ), 2)
                ELSE NULL
              END AS estimated_value
         FROM requisition_lines l
         JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
         LEFT JOIN items i ON i.id = l.item_id
         ${itemPendingGrnJoin('l.item_id')}
         LEFT JOIN lookups u ON u.id = l.uom_id
        WHERE l.requisition_id = $1
        ORDER BY l.line_no`,
      [id],
    );

    const approvals = await query(
      `SELECT a.id, a.action, a.reason, a.from_status, a.to_status, a.created_at, a.actor_user_id, a.actor_basis,
              COALESCE(a.actor_name, u.employee_name) AS actor_name,
              COALESCE(a.actor_employee_id, u.employee_id) AS actor_code
         FROM requisition_approvals a
         LEFT JOIN users u ON u.id = a.actor_user_id
        WHERE a.requisition_id = $1
        ORDER BY a.created_at ASC`,
      [id],
    );

    // Reversed slips stay in the history (marked, with who/when/why); the line
    // balances above already ignore them.
    const issues = await query(
      `SELECT i.id, i.issue_slip_no, i.issue_date, i.remarks, i.created_at,
              i.status, i.reversed_at, i.reversal_reason, xu.employee_name AS reversed_by_name,
              su.employee_name AS store_user_name,
              json_agg(json_build_object(
                'itemCode', ril.item_code, 'itemDescription', ril.item_description,
                'requestedQtySnapshot', ril.requested_qty_snapshot,
                'previouslyIssuedQty', ril.previously_issued_qty,
                'issueQty', ril.issue_qty
              ) ORDER BY ril.id) AS lines
         FROM requisition_issues i
         LEFT JOIN users su ON su.id = i.store_user_id
         LEFT JOIN users xu ON xu.id = i.reversed_by
         LEFT JOIN (
           SELECT ril.*, rl.item_code, rl.item_description
             FROM requisition_issue_lines ril
             JOIN requisition_lines rl ON rl.id = ril.requisition_line_id
         ) ril ON ril.requisition_issue_id = i.id
        WHERE i.requisition_id = $1
        GROUP BY i.id, i.issue_slip_no, i.issue_date, i.remarks, i.created_at,
                 i.status, i.reversed_at, i.reversal_reason, xu.employee_name, su.employee_name
        ORDER BY i.created_at DESC`,
      [id],
    );

    // Whether THIS viewer may approve / reject / return it, and why not (domain/requisition-approval.ts).
    const scope = await withTransaction((tx) => approvalScope(tx, req.user!));
    const refusal = decisionRefusal(
      {
        requester_user_id: header.requester_user_id as number | null,
        created_by: header.created_by as number | null,
        department_id: header.department_id as number | null,
        cost_centre_id: header.cost_centre_id as number | null,
        hod_user_id: header.hod_user_id as number | null,
      },
      req.user!.id,
      scope,
    );
    const pending = header.status === 'PENDING_APPROVAL';
    sendOk(res, {
      ...header, lines, approvals, issues,
      viewerMayDecide: pending && refusal === null,
      viewerDecisionBlockedReason: !pending ? null
        : refusal === 'SELF' ? SELF_APPROVAL_MESSAGE
          : refusal === 'WRONG_DEPARTMENT' ? WRONG_DEPARTMENT_MESSAGE
            : refusal === 'NOT_APPROVER' ? NOT_APPROVER_MESSAGE : null,
    });
  }),
);

/* ── Create / update ────────────────────────────────────────────────────────── */

const requisitionLineSchema = z.object({
  itemId: z.coerce.number().int().positive({ message: 'Select an item.' }),
  requestedQty: lineQtySchema('Requested quantity'),
  remarks: z.string().trim().max(500).default(''),
  rate: z.union([z.number(), z.string()]).nullable().optional(),
  estimatedRate: z.union([z.number(), z.string()]).nullable().optional(),
});

const requisitionSchema = z.object({
  requesterUserId: z.coerce.number().int().positive().nullable().optional(),
  requisitionDate: dateStr.optional(),
  machineId: z.coerce.number().int().positive().nullable().optional(),
  costCentreId: z.coerce.number().int().positive().nullable().optional(),
  remarks: z.string().trim().max(1000).default(''),
  lines: z.array(requisitionLineSchema).min(1, 'Add at least one item line.'),
  /** When true, immediately submits for HOD approval after saving. */
  submit: z.boolean().default(false),
  /** PUT: the updated_at the edit form was filled from (domain/edit-version.ts). */
  expectedUpdatedAt: expectedUpdatedAtSchema,
});

type RequisitionBody = z.infer<typeof requisitionSchema>;

async function writeRequisitionLines(
  tx: Queryable,
  requisitionId: number,
  lines: RequisitionBody['lines'],
  excludeRequisitionId?: number,
): Promise<void> {
  const itemIds = [...new Set(lines.map((l) => l.itemId))];
  const items = await txQuery<{ id: number; item_code: string; item_description: string; uom_id: number | null; main_group_id: number | null; is_active: boolean }>(
    tx, 'SELECT id, item_code, item_description, uom_id, main_group_id, is_active FROM items WHERE id = ANY($1) AND deleted_at IS NULL', [itemIds],
  );
  const itemMap = new Map(items.map((i) => [Number(i.id), i]));
  const missing = itemIds.filter((i) => !itemMap.has(i));
  if (missing.length > 0) {
    throw ValidationError('One or more selected items no longer exist.', [{ field: 'lines', message: `Unknown item id(s): ${missing.join(', ')}.` }]);
  }
  const inactive = items.filter((i) => !i.is_active).map((i) => i.item_code);
  if (inactive.length > 0) throw BusinessRuleError(`These items are inactive and cannot be requisitioned: ${inactive.join(', ')}.`);
  // Whole-number units take whole quantities when requested (domain/quantity-input.ts, lines F15).
  const units = await itemUnitCodes(tx, itemIds);
  assertWholeUnitQuantities(lines.map((l, i) => ({
    field: `lines.${i}.requestedQty`, lineNo: i + 1, itemCode: itemMap.get(l.itemId)!.item_code, qty: l.requestedQty, unitCode: units.get(l.itemId),
  })));
  // Live Available Stock validation (setting requisition.restrict_zero_stock, ON by default):
  // checks zero stock AND Requested Qty <= Available Live Stock item-wise under row lock.
  await assertRequisitionStock(tx, lines, { excludeRequisitionId });

  let mainGroupNames = new Map<number, string>();
  const groupIds = [...new Set(items.map((i) => i.main_group_id).filter((v): v is number => v != null))];
  if (groupIds.length > 0) {
    const groups = await txQuery<{ id: number; name: string }>(tx, 'SELECT id, name FROM lookups WHERE id = ANY($1)', [groupIds]);
    mainGroupNames = new Map(groups.map((g) => [Number(g.id), g.name]));
  }

  await tx.query('DELETE FROM requisition_lines WHERE requisition_id = $1', [requisitionId]);
  for (const [i, line] of lines.entries()) {
    const item = itemMap.get(line.itemId)!;
    await tx.query(
      `INSERT INTO requisition_lines
         (requisition_id, line_no, item_id, item_code, item_description, main_group_name, uom_id, requested_qty, remarks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        requisitionId, i + 1, item.id, item.item_code, item.item_description,
        item.main_group_id ? (mainGroupNames.get(item.main_group_id) ?? '') : '',
        item.uom_id, toQty(line.requestedQty), line.remarks,
      ],
    );
  }
  await assertDocumentTotalsFit(tx, 'requisition', requisitionId);
}

router.post(
  '/',
  requirePermission('requisition.create'),
  idempotent(),
  validateBody(requisitionSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as RequisitionBody;
    const userId = req.user!.id;
    const canCreateOnBehalf = canRaiseOnBehalf(req);
    const effectiveRequesterId = body.requesterUserId && canCreateOnBehalf ? body.requesterUserId : userId;
    const when = body.requisitionDate ? new Date(`${body.requisitionDate}T00:00:00`) : new Date();

    const id = await withTransaction(async (tx) => {
      const requester = await txQueryOne<{ employee_name: string; employee_id: string; department_id: number | null }>(
        tx, 'SELECT employee_name, employee_id, department_id FROM users WHERE id = $1', [effectiveRequesterId],
      );
      if (!requester) throw new Error('Requester user not found.');
      const dept = requester.department_id
        ? await txQueryOne<{ name: string }>(tx, 'SELECT name FROM lookups WHERE id = $1', [requester.department_id])
        : null;
      const { hodUserId, hodName } = await resolveHod(tx, requester.department_id);

      // Auto-resolve cost centre if not explicitly supplied
      let costCentreId = body.costCentreId ?? null;
      if (!costCentreId && requester.department_id) {
        const cc = await txQueryOne<{ id: number }>(
          tx,
          `SELECT id FROM lookups
            WHERE category = 'COST_CENTRE'
              AND deleted_at IS NULL
              AND (upper(name) = upper($1) OR upper(name) LIKE upper($1 || '%'))
            ORDER BY id ASC LIMIT 1`,
          [dept?.name ?? ''],
        );
        if (cc) costCentreId = cc.id;
      }

      const requisitionNo = await nextDocumentNumber(tx, 'REQUISITION', when);
      const status: RequisitionStatus = body.submit ? 'PENDING_APPROVAL' : 'DRAFT';

      const header = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO requisition_headers
           (requisition_no, requisition_date, requisition_time, requester_user_id, employee_code, employee_name,
            department_id, department_name, hod_user_id, hod_name, machine_id, cost_centre_id, remarks, status,
            submitted_at, submitted_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17)
         RETURNING id`,
        [
          requisitionNo, dateStamp(when), timeStamp(), effectiveRequesterId, requester.employee_id, requester.employee_name,
          requester.department_id, dept?.name ?? '', hodUserId, hodName, body.machineId ?? null, costCentreId,
          body.remarks, status, body.submit ? new Date().toISOString() : null, body.submit ? userId : null, userId,
        ],
      );
      if (!header) throw new Error('Failed to create requisition header.');

      await writeRequisitionLines(tx, header.id, body.lines);

      await auditIn(tx, {
        actor: actorFrom(req), action: body.submit ? 'SUBMIT' : 'CREATE', entity: 'requisition',
        entityId: header.id, entityLabel: requisitionNo,
        after: { requisitionNo, status, lineCount: body.lines.length, hodUserId },
      });
      if (body.submit) {
        await txQuery(tx,
          `INSERT INTO requisition_approvals (requisition_id, action, actor_user_id, from_status, to_status)
           VALUES ($1,'SUBMIT',$2,'DRAFT','PENDING_APPROVAL')`,
          [header.id, userId]);
      }

      return header.id;
    });

    triggerRequisitionSheetSync(actorFrom(req));
    sendCreated(res, await queryOne('SELECT * FROM requisition_headers WHERE id = $1', [id]));
  }),
);

/**
 * A requisition belongs to the person who raised it.
 *
 * Editing, submitting, reopening, cancelling and deleting it are for that
 * person, for the HOD it is routed to (who reviews and may correct it), or for
 * a Super Admin. The permission alone cannot decide this: everybody who may
 * raise a requisition holds `requisition.edit`, so without this check any of
 * them could change the quantities on, or cancel, a colleague's request.
 * (HOD decisions — approve / reject / return — have their own check below.)
 */
function assertOwnRequisition(
  req: Request,
  doc: { requisition_no: string; requester_user_id: number | null; hod_user_id: number | null },
): void {
  const user = req.user!;
  if (user.isSuperAdmin) return;
  if (doc.requester_user_id != null && Number(doc.requester_user_id) === Number(user.id)) return;
  if (doc.hod_user_id != null && Number(doc.hod_user_id) === Number(user.id)) return;
  throw AuthorizationError(
    `Requisition ${doc.requisition_no} was raised by someone else. Only the person who raised it, ` +
    'its HOD or an administrator can change it.',
  );
}

router.put(
  '/:id',
  // The raiser (requisition.edit) or an authorised HOD reviewing it
  // (requisition.approve) may edit — mirrors the Indent PENDING_APPROVAL
  // edit fix exactly. WHICH raiser and WHICH HOD is enforced by
  // assertOwnRequisition, not by the permission.
  requireAnyPermission('requisition.edit', 'requisition.approve'),
  validateBody(requisitionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as RequisitionBody;
    const userId = req.user!.id;

    const before = await queryOne<{
      requisition_no: string; status: RequisitionStatus; department_id: number | null;
      requester_user_id: number | null; hod_user_id: number | null; requisition_date: unknown;
    }>(
      'SELECT requisition_no, status, department_id, requester_user_id, hod_user_id, requisition_date FROM requisition_headers WHERE id = $1', [id],
    );
    if (!before) throw NotFoundError('Requisition');
    assertOwnRequisition(req, before);
    assertRequisitionEditable(before.status, before.requisition_no);
    // The edit form's Date is saved (the PUT used to drop it); absent keeps the stored date.
    const requisitionDate = body.requisitionDate ?? toDateOnly(before.requisition_date);

    await withTransaction(async (tx) => {
      // Under the row lock: the status it is saved from, and no save by someone else since the form loaded it.
      const locked = await txQueryOne<{ status: RequisitionStatus; updated_at: unknown }>(
        tx, 'SELECT status, updated_at FROM requisition_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!locked) throw NotFoundError('Requisition');
      assertRequisitionEditable(locked.status, before.requisition_no);
      assertUnchangedSince(locked.updated_at, body.expectedUpdatedAt, `Requisition ${before.requisition_no}`);

      const status: RequisitionStatus = body.submit ? 'PENDING_APPROVAL' : locked.status;
      if (body.submit) assertRequisitionTransition(locked.status, 'PENDING_APPROVAL');
      // Re-resolve the HOD at (re)submission time — a department's mapping
      // may have changed since this draft/returned document was first raised.
      const { hodUserId, hodName } = body.submit ? await resolveHod(tx, before.department_id) : { hodUserId: undefined, hodName: undefined };

      // The new lines are written BEFORE the status changes: the submit trigger (074) checks the
      // lines saved at that moment, so writing them after refused a resubmit over a zero-stock
      // line this very edit had removed, with a message naming no line on the form.
      await writeRequisitionLines(tx, id, body.lines, id);

      // Two separate statements, not one with an optional fragment: the old
      // single statement numbered its parameters for the "submit" case only, so
      // a plain "save draft" sent 7 values to a query that referenced $9 and
      // PGlite refused it ("could not determine data type of parameter $7") —
      // every save-without-submit of an existing requisition failed with a 500.
      // Saving without submitting also must not stamp submitted_at/_by at all.
      if (body.submit) {
        await tx.query(
          `UPDATE requisition_headers
              SET machine_id = $2, cost_centre_id = $3, remarks = $4, status = $5,
                  hod_user_id = $7, hod_name = $8,
                  submitted_at = COALESCE(submitted_at, $6), submitted_by = COALESCE(submitted_by, $9),
                  requisition_date = $10, updated_at = now(), updated_by = $9
            WHERE id = $1`,
          [id, body.machineId ?? null, body.costCentreId ?? null, body.remarks, status,
           new Date().toISOString(), hodUserId, hodName, userId, requisitionDate],
        );
      } else {
        await tx.query(
          `UPDATE requisition_headers
              SET machine_id = $2, cost_centre_id = $3, remarks = $4, status = $5,
                  requisition_date = $7, updated_at = now(), updated_by = $6
            WHERE id = $1`,
          [id, body.machineId ?? null, body.costCentreId ?? null, body.remarks, status, userId, requisitionDate],
        );
      }

      await auditIn(tx, {
        actor: actorFrom(req), action: body.submit ? 'SUBMIT' : 'UPDATE', entity: 'requisition',
        entityId: id, entityLabel: before.requisition_no,
        before: { ...before, requisition_date: toDateOnly(before.requisition_date) },
        after: { status, requisitionDate, lineCount: body.lines.length },
      });
      if (body.submit) {
        await txQuery(tx,
          `INSERT INTO requisition_approvals (requisition_id, action, actor_user_id, from_status, to_status)
           VALUES ($1,'SUBMIT',$2,$3,'PENDING_APPROVAL')`,
          [id, userId, locked.status]);
      }
    });

    triggerRequisitionSheetSync(actorFrom(req));
    sendOk(res, await queryOne('SELECT * FROM requisition_headers WHERE id = $1', [id]));
  }),
);

/* ── Transitions: submit (draft->pending, no line changes) / approve / reject / return / reopen / cancel ── */

interface TransitionOptions {
  action: 'SUBMIT' | 'APPROVE' | 'REJECT' | 'RETURN' | 'REOPEN' | 'CANCEL';
  to: RequisitionStatus;
  permission: string;
  reasonRequired?: boolean;
  /** HOD-only actions additionally require actorId === the resolved hod_user_id (or Super Admin). */
  hodOnly?: boolean;
}

const reasonSchema = z.object({ reason: z.string().trim().max(1000).optional() });

function transitionRoute(path: string, opts: TransitionOptions): void {
  router.post(
    path,
    requirePermission(opts.permission),
    validateBody(reasonSchema),
    asyncHandler(async (req, res) => {
      const id = idParam(req);
      const { reason } = req.body as z.infer<typeof reasonSchema>;
      const userId = req.user!.id;

      if (opts.reasonRequired && (!reason || reason.trim().length === 0)) {
        throw ValidationError('A reason is required.', [{ field: 'reason', message: 'Please state the reason.' }]);
      }

      const result = await withTransaction(async (tx) => {
        const header = await txQueryOne<{
          id: number; requisition_no: string; status: RequisitionStatus;
          requester_user_id: number; hod_user_id: number | null; department_id: number | null;
          cost_centre_id: number | null; created_by: number | null;
        }>(
          tx, 'SELECT id, requisition_no, status, requester_user_id, hod_user_id, department_id, cost_centre_id, created_by FROM requisition_headers WHERE id = $1 FOR UPDATE', [id],
        );
        if (!header) throw NotFoundError('Requisition');
        // Submit / reopen / cancel are the raiser's own actions (the HOD-only
        // decisions are checked separately just below).
        if (!opts.hodOnly) assertOwnRequisition(req, header);
        assertNotAlready('Requisition', header.requisition_no, header.status, opts.to);
        assertRequisitionTransition(header.status, opts.to);
        if (opts.action === 'SUBMIT' || opts.action === 'APPROVE') {
          // Live Stock validation: revalidated on submit and again at HOD approval under item FOR UPDATE lock.
          const stockLines = await txQuery<{ item_id: number; requested_qty: string }>(
            tx, 'SELECT item_id, requested_qty FROM requisition_lines WHERE requisition_id = $1 ORDER BY line_no, id', [id],
          );
          await assertRequisitionStock(
            tx,
            stockLines.map((l) => ({ itemId: Number(l.item_id), requestedQty: l.requested_qty })),
            { excludeRequisitionId: id },
          );
        }

        // Approve / reject / return (department-wise HOD scoping, P3):
        let approverBasisUsed: string | null = null;
        let selfDecision = false;
        if (opts.hodOnly) {
          const scope = await approvalScope(tx, req.user!);
          const refusal = decisionRefusal(header, userId, scope);
          if (refusal === 'SELF') throw BusinessRuleError(opts.action === 'APPROVE' ? SELF_APPROVAL_MESSAGE : SELF_DECISION_MESSAGE);
          if (refusal === 'WRONG_DEPARTMENT') throw AuthorizationError(WRONG_DEPARTMENT_MESSAGE);
          if (refusal === 'NOT_APPROVER') throw AuthorizationError(NOT_APPROVER_MESSAGE);
          approverBasisUsed = scope.basis;
          selfDecision = isOwnRequisition(header, userId) && scope.maySelf;
        }

        // Unapprove (APPROVE -> REJECTED via this same REJECT route, or a
        // CANCEL) is refused while anything is actually issued — reverse the
        // issue first, not the requisition (mirrors Indent/PO consumption guard).
        // A reversed slip has given its stock back, so it no longer counts.
        if ((opts.action === 'REJECT' && header.status === 'APPROVED') || opts.action === 'CANCEL') {
          const issued = await txQueryOne<{ n: string }>(
            tx, `SELECT COUNT(*) AS n FROM requisition_issue_lines ril
                   JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
                  WHERE ri.requisition_id = $1 AND ri.status = 'POSTED'`, [id],
          );
          if (Number(issued?.n ?? 0) > 0) {
            throw BusinessRuleError(
              `Requisition ${header.requisition_no} already has material issued against it and cannot be ` +
              `${opts.action === 'CANCEL' ? 'cancelled' : 'unapproved'}. Reverse the relevant issue(s) first.`,
            );
          }
        }

        // A submit goes to the department's HOD as mapped now, as the edit form's
        // resubmit (PUT with submit) does. It kept the HOD stored when the
        // requisition was raised, so once the department's HOD changed, a RETURNED
        // requisition resubmitted from the detail page waited on the former HOD and
        // the new one was refused (review case RV-C09b, 2026-10-18).
        const hod = opts.action === 'SUBMIT' ? await resolveHod(tx, header.department_id) : null;

        const now = new Date().toISOString();
        const setters: Record<string, string> = {
          APPROVE: 'hod_decided_at = $3, hod_decided_by = $4, hod_decision_reason = NULL',
          REJECT: 'hod_decided_at = $3, hod_decided_by = $4, hod_decision_reason = $5',
          RETURN: 'hod_decided_at = $3, hod_decided_by = $4, hod_decision_reason = $5',
          REOPEN: 'hod_decided_at = NULL, hod_decided_by = NULL, hod_decision_reason = NULL, submitted_at = NULL, submitted_by = NULL',
          CANCEL: 'closed_at = $3, closed_by = $4, close_reason = $5',
          SUBMIT: 'submitted_at = $3, submitted_by = $4, hod_user_id = $5, hod_name = $6',
        };
        const setClause = setters[opts.action]!;
        const params: unknown[] = [id, opts.to, now, userId];
        if (['REJECT', 'RETURN', 'CANCEL'].includes(opts.action)) params.push(reason ?? null);
        if (hod) params.push(hod.hodUserId, hod.hodName);

        await tx.query(
          `UPDATE requisition_headers SET status = $2, ${setClause}, updated_at = $3, updated_by = $4 WHERE id = $1`,
          params,
        );
        // The decision record: who (name and employee ID as they were), when, what and why.
        await txQuery(tx,
          `INSERT INTO requisition_approvals (requisition_id, action, actor_user_id, reason, from_status, to_status,
                                              actor_name, actor_employee_id, actor_basis)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [id, opts.action, userId, reason ?? null, header.status, opts.to,
           req.user!.employeeName, req.user!.employeeId, approverBasisUsed],
        );

        await auditIn(tx, {
          actor: actorFrom(req), action: opts.action,
          entity: 'requisition', entityId: id, entityLabel: header.requisition_no,
          before: { status: header.status, ...(hod ? { hodUserId: header.hod_user_id } : {}) },
          after: {
            status: opts.to, actorUserId: userId, actorEmployeeId: req.user!.employeeId, actorName: req.user!.employeeName,
            requesterUserId: header.requester_user_id, ...(approverBasisUsed ? { approverBasis: approverBasisUsed } : {}),
            ...(selfDecision ? { selfDecision: true } : {}),
            ...(hod ? { hodUserId: hod.hodUserId } : {}),
          },
          message: reason ?? null,
        });

        return { requisitionNo: header.requisition_no, from: header.status, to: opts.to };
      });

      triggerRequisitionSheetSync(actorFrom(req));
      sendOk(res, { ...result, message: `Requisition ${result.requisitionNo} is now ${result.to.replace(/_/g, ' ').toLowerCase()}.` });
    }),
  );
}

transitionRoute('/:id/submit', { action: 'SUBMIT', to: 'PENDING_APPROVAL', permission: 'requisition.create' });
transitionRoute('/:id/approve', { action: 'APPROVE', to: 'APPROVED', permission: 'requisition.approve', hodOnly: true });
transitionRoute('/:id/reject', { action: 'REJECT', to: 'REJECTED', permission: 'requisition.approve', hodOnly: true });
transitionRoute('/:id/return', { action: 'RETURN', to: 'RETURNED', permission: 'requisition.approve', hodOnly: true });
transitionRoute('/:id/reopen', { action: 'REOPEN', to: 'DRAFT', permission: 'requisition.edit' });
transitionRoute('/:id/cancel', { action: 'CANCEL', to: 'CANCELLED', permission: 'requisition.edit' });

/* ── Line short-close / reopen (p3-invsync, docs/CLOSE_LOGIC_REQUISITION.md) ───────────────
   A line the store will not issue in full is short-closed with a reason: its remaining
   quantity stops being pending, the issued part stays issued. The requisition is complete
   (CLOSED) once every line is issued in full or short-closed; while any line is still
   pending it stays open (APPROVED / PARTIALLY_ISSUED) with that pending quantity visible.
   Reopening a short-closed line (also with a reason) makes its balance pending again and
   reopens a CLOSED requisition. Both need the Store issue right or the HOD approval right;
   both are recorded in the Document History (the reason with them) and the audit trail. */

const lineReasonSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

/** Who may raise a requisition for another employee (Requested By): the Store, an administrator. */
export function canRaiseOnBehalf(req: Request): boolean {
  const u = req.user;
  if (!u) return false;
  if (u.isSuperAdmin) return true;
  if (u.permissions.has('requisition.issue') || u.permissions.has('user.admin')) return true;
  return ['ADMIN', 'SUPER_ADMIN', 'STORE', 'STORE_USER'].some((r) => u.roles?.includes(r));
}

for (const kind of ['short-close', 'reopen'] as const) {
  router.post(
    `/:id/lines/:lineId/${kind}`,
    requireAnyPermission('requisition.issue', 'requisition.approve'),
    validateBody(lineReasonSchema),
    asyncHandler(async (req, res) => {
      const id = idParam(req);
      const lineId = idParam(req, 'lineId');
      const { reason } = req.body as z.infer<typeof lineReasonSchema>;
      const userId = req.user!.id;

      const result = await withTransaction(async (tx) => {
        const header = await txQueryOne<{ id: number; requisition_no: string; status: RequisitionStatus; hod_user_id: number | null }>(
          tx, 'SELECT id, requisition_no, status, hod_user_id FROM requisition_headers WHERE id = $1 FOR UPDATE', [id],
        );
        if (!header) throw NotFoundError('Requisition');
        // The Store (requisition.issue) may close or reopen any line; an approver only on a requisition routed
        // to them (every employee holds requisition.approve, as anyone may be an HOD).
        const u = req.user!;
        const isItsHod = header.hod_user_id != null && Number(header.hod_user_id) === Number(u.id);
        if (!u.isSuperAdmin && !u.permissions.has('requisition.issue') && !isItsHod) {
          throw AuthorizationError('Only the Store or the HOD of this requisition can short-close or reopen its lines.');
        }
        const line = await txQueryOne<{
          line_no: number; item_code: string; short_closed_at: string | null; short_closed_qty: string | null;
          pending_qty: string; issued_qty: string; approved_qty: string | null; line_status: string;
        }>(
          tx,
          `SELECT rl.line_no, rl.item_code, rl.short_closed_at, rl.short_closed_qty,
                  v.pending_qty, v.issued_qty, v.approved_qty, v.line_status
             FROM requisition_lines rl
             JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
            WHERE rl.id = $1 AND rl.requisition_id = $2`,

          [lineId, id],
        );
        // The requisition row is locked above (FOR UPDATE): issues, reversals and these actions queue behind it.
        if (!line) throw NotFoundError('Requisition line');
        const label = `Line ${line.line_no} (${line.item_code}) of ${header.requisition_no}`;

        // The reason rides with every history row this change writes (the line's, and the
        // requisition's own close or reopen).
        await setHistoryReason(tx, reason);

        if (kind === 'short-close') {
          if (!['APPROVED', 'PARTIALLY_ISSUED'].includes(header.status)) {
            throw BusinessRuleError(
              `${header.requisition_no} is ${header.status.replace(/_/g, ' ').toLowerCase()}: only an approved requisition with quantity still to issue can have a line short-closed.`,
            );
          }
          if (line.short_closed_at) throw BusinessRuleError(`${label} is already short-closed.`);
          if (!dec(line.pending_qty).greaterThan(0)) {
            throw BusinessRuleError(`${label} has nothing pending to short-close (${line.line_status.replace(/_/g, ' ').toLowerCase()}).`);
          }
          await tx.query(
            `UPDATE requisition_lines
                SET short_closed_qty = $2, short_closed_at = now(), short_closed_by = $3, short_close_reason = $4, updated_at = now()
              WHERE id = $1`,
            [lineId, toQty(line.pending_qty), userId, reason],
          );
        } else {
          if (!line.short_closed_at) throw BusinessRuleError(`${label} is not short-closed.`);
          if (!['APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED'].includes(header.status)) {
            throw BusinessRuleError(`${header.requisition_no} is ${header.status.replace(/_/g, ' ').toLowerCase()} and cannot be reopened.`);
          }
          await tx.query(
            `UPDATE requisition_lines
                SET short_closed_qty = NULL, short_closed_at = NULL, short_closed_by = NULL, short_close_reason = NULL, updated_at = now()
              WHERE id = $1`,
            [lineId],
          );
        }
        const status = await recomputeRequisitionStatus(tx, id, userId);
        await auditIn(tx, {
          actor: actorFrom(req), action: kind === 'short-close' ? 'CLOSE' : 'REOPEN',
          entity: 'requisition', entityId: id, entityLabel: header.requisition_no,
          before: { status: header.status, line: line.line_no, shortClosedQty: line.short_closed_qty, pendingQty: line.pending_qty },
          after: { status: status.to, line: line.line_no, shortClosed: kind === 'short-close' },
          message: `${kind === 'short-close' ? 'Short-closed' : 'Reopened'} ${label}. Reason: ${reason}`,
        });
        return { requisitionNo: header.requisition_no, lineNo: line.line_no, status: status.to };
      });

      triggerRequisitionSheetSync(actorFrom(req));
      sendOk(res, {
        ...result,
        message: `Line ${result.lineNo} of ${result.requisitionNo} ${kind === 'short-close' ? 'short-closed' : 'reopened'}; ` +
          `the requisition is now ${result.status.replace(/_/g, ' ').toLowerCase()}.`,
      });
    }),
  );
}


/* ── DELETE (drafts only) ───────────────────────────────────────────────────── */

router.delete(
  '/:id',
  requirePermission('requisition.delete'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const req_ = await queryOne<{
      requisition_no: string; status: RequisitionStatus; requester_user_id: number | null; hod_user_id: number | null;
    }>(
      'SELECT requisition_no, status, requester_user_id, hod_user_id FROM requisition_headers WHERE id = $1', [id],
    );
    if (!req_) throw NotFoundError('Requisition');
    assertOwnRequisition(req, req_);
    if (req_.status !== 'DRAFT') {
      throw BusinessRuleError(`Only draft requisitions can be deleted. Requisition ${req_.requisition_no} is ${req_.status.toLowerCase()} — cancel it instead.`);
    }
    await withTransaction(async (tx) => {
      await auditIn(tx, { actor: actorFrom(req), action: 'DELETE', entity: 'requisition', entityId: id, entityLabel: req_.requisition_no, before: req_ });
      await tx.query('DELETE FROM requisition_headers WHERE id = $1', [id]);
    });
    triggerRequisitionSheetSync(actorFrom(req));
    sendOk(res, { deleted: true, message: `Draft requisition ${req_.requisition_no} has been deleted.` });
  }),
);

/* ── Store issue — atomic multi-line stock deduction + issue slip ───────────── */

const issueLineSchema = z.object({
  requisitionLineId: z.coerce.number().int().positive(),
  issueQty: lineQtySchema('Issue quantity'),
  /**
   * The line's issued quantity as the issue dialog showed it. When it no longer
   * matches, the issue is refused with 409: the dialog was stale, or this is the
   * same issue sent twice. A double click on "Issue material" posted two slips and
   * deducted the stock twice (2026-10-17 E2E S4-12), and nothing else can tell a
   * repeat from a deliberate over-issue, which Rule 24 allows. Optional, so a
   * caller that does not send it keeps the old behaviour.
   */
  expectedIssuedQty: z.union([z.number(), z.string()])
    .refine((v) => String(v).trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0, 'Must be a quantity of zero or more.')
    .optional(),
  mlnAllocations: z.array(z.object({
    mlnNo: z.string().trim().min(1),
    // Split from the issue quantity by the MLN dialog: rounded to 4 decimals (domain/quantity-input.ts).
    qty: splitQtySchema('Allocation quantity'),
  })).superRefine((list, ctx) => {
    // Each MLN once: every entry is checked against the MLN's balance before this issue,
    // so one MLN listed twice could give more than it holds (domain/stock.ts checks too).
    const seen = new Set<string>();
    list.forEach((a, i) => {
      const key = a.mlnNo.toUpperCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: [i, 'mlnNo'],
          message: `MLN ${a.mlnNo} is listed more than once. List each MLN once, with the full quantity to take from it.`,
        });
      }
      seen.add(key);
    });
  }).optional(),
});

const issueSchema = z.object({
  lines: z.array(issueLineSchema).min(1, 'Select at least one line to issue.'),
  remarks: z.string().trim().max(1000).default(''),
  /** p3-invsync: the employee who receives the material (Employee / Requested By on the Issue form). */
  receivedByUserId: z.coerce.number().int().positive().nullable().optional(),
});

router.post(
  '/:id/issue',
  requirePermission('requisition.issue'),
  idempotent(),
  validateBody(issueSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as z.infer<typeof issueSchema>;
    const userId = req.user!.id;
    const when = new Date();

    const result = await withTransaction(async (tx) => {
      await ensureMlnIssueColumns(tx);
      const header = await txQueryOne<{ id: number; requisition_no: string; status: RequisitionStatus }>(
        tx, 'SELECT id, requisition_no, status FROM requisition_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!header) throw NotFoundError('Requisition');
      if (header.status === 'CLOSED') {
        throw BusinessRuleError(
          `Requisition ${header.requisition_no} is closed: every line is issued or short-closed. Reopen a short-closed line to issue more.`,
        );
      }
      if (!REQUISITION_ISSUABLE.has(header.status)) {
        throw BusinessRuleError(
          `Requisition ${header.requisition_no} is ${header.status.replace(/_/g, ' ').toLowerCase()} and is not awaiting store issue. ` +
          'It must be HOD-approved first.',
        );
      }

      // p3-invsync: who receives the material; by default the requisition's own requester.
      const receiver = body.receivedByUserId
        ? await txQueryOne<{ id: number; employee_id: string; employee_name: string }>(
          tx, 'SELECT id, employee_id, employee_name FROM users WHERE id = $1 AND deleted_at IS NULL', [body.receivedByUserId],
        )
        : null;
      if (body.receivedByUserId && !receiver) {
        throw ValidationError('The selected employee does not exist.', [{ field: 'receivedByUserId', message: 'Not found.' }]);
      }
      const issueSlipNo = await nextDocumentNumber(tx, 'ISSUE_SLIP', when);
      const issueHeader = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO requisition_issues (issue_slip_no, requisition_id, issue_date, issue_time, store_user_id, remarks, created_by,
                                         received_by_user_id, received_by_code, received_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$5,$7,$8,$9) RETURNING id`,
        [issueSlipNo, id, dateStamp(when), timeStamp(), userId, body.remarks,
          receiver?.id ?? null, receiver?.employee_id ?? null, receiver?.employee_name ?? null],
      );
      if (!issueHeader) throw new Error('Failed to create issue slip.');

      const issued: { itemCode: string; issueQty: string }[] = [];
      for (const [i, line] of body.lines.entries()) {
        // Lock this requisition line's balance row to serialise concurrent
        // store users issuing against the SAME line (Rule 29) — the item-row
        // lock inside issueRequisitionLine additionally serialises by ITEM,
        // which is what actually protects stock when two DIFFERENT
        // requisition lines compete for the same item.
        const bal = await txQueryOne<{
          item_id: number; item_code: string; requested_qty: string; issued_qty: string; uom_id: number | null;
          short_closed_at: string | null;
        }>(
          tx,
          `SELECT rl.item_id, rl.item_code, rl.requested_qty, rl.uom_id, rl.short_closed_at,
                  COALESCE((SELECT SUM(ril.issue_qty) FROM requisition_issue_lines ril
                              JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
                             WHERE ril.requisition_line_id = rl.id AND ri.status = 'POSTED'), 0) AS issued_qty
             FROM requisition_lines rl WHERE rl.id = $1 AND rl.requisition_id = $2 FOR UPDATE`,
          [line.requisitionLineId, id],
        );
        if (!bal) {
          throw ValidationError(`Line ${i + 1}: not a valid line on this requisition.`, [{ field: `lines.${i}.requisitionLineId`, message: 'Not found.' }]);
        }
        if (bal.short_closed_at) {
          throw BusinessRuleError(`Line ${i + 1} (${bal.item_code}) is short-closed. Reopen the line before issuing against it.`);
        }
        // A stale or repeated issue (expectedIssuedQty, issueLineSchema). Checked
        // under the line lock and inside the transaction, so the slip and any line
        // already deducted above roll back with it: nothing is issued.
        if (line.expectedIssuedQty !== undefined && !dec(line.expectedIssuedQty).eq(dec(bal.issued_qty))) {
          throw ConflictError(
            `Line ${i + 1} (${bal.item_code}) now has ${toQty(bal.issued_qty)} issued, not the ${toQty(line.expectedIssuedQty)} ` +
            'shown when this issue was prepared: another issue was posted or reversed in the meantime, or this one was sent twice. ' +
            'Nothing was issued. Check the quantities again before issuing.',
            { requisitionLineId: line.requisitionLineId, expectedIssuedQty: toQty(line.expectedIssuedQty), issuedQty: toQty(bal.issued_qty) },
          );
        }

        const issueQty = toQty(line.issueQty);
        // Reserve check when restriction is ON: when issuing beyond this line's pending requested
        // balance, ensure we do not consume stock already allocated to other approved requisitions.
        if (await zeroStockRestrictionOn(tx)) {
          const pendingForLine = dec(bal.requested_qty).minus(dec(bal.issued_qty));
          if (dec(issueQty).greaterThan(pendingForLine)) {
            const availForIssue = await itemAvailability(tx, [bal.item_id], {
              lock: true, ruleOn: true, excludeRequisitionId: id,
            });
            const otherAvail = availForIssue.get(Number(bal.item_id));
            if (otherAvail && dec(issueQty).greaterThan(dec(otherAvail.availableQty))) {
              throw BusinessRuleError(
                `Cannot over-issue ${toQty(issueQty)} for ${bal.item_code}: after reserving ${otherAvail.allocatedQty} for other open requisitions, only ${otherAvail.availableQty} is unallocated (live stock ${otherAvail.liveStockQty}).`,
              );
            }
          }
        }
        // Concurrency-safe deduction: issueRequisitionLine locks `items FOR UPDATE OF i` and rejects if live_stock_qty < issueQty.
        const { resolvedAllocations } = await issueRequisitionLine(
          tx, { item_id: bal.item_id, uom_id: bal.uom_id }, issueQty,
          {
            requisitionId: id,
            requisitionNo: header.requisition_no,
            issueId: issueHeader.id,
            issueSlipNo,
            issueDate: dateStamp(when),
            requisitionLineId: line.requisitionLineId,
            userId,
            mlnAllocations: line.mlnAllocations,
          },
        );

        await tx.query(
          `INSERT INTO requisition_issue_lines
             (requisition_issue_id, requisition_line_id, item_id, requested_qty_snapshot, previously_issued_qty, issue_qty, uom_id, remarks, mln_allocations)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [issueHeader.id, line.requisitionLineId, bal.item_id, bal.requested_qty, bal.issued_qty, issueQty, bal.uom_id, '', resolvedAllocations ? JSON.stringify(resolvedAllocations) : null],
        );
        issued.push({ itemCode: bal.item_code, issueQty });
      }

      // Recompute overall status from the authoritative balance view.
      const totals = await recomputeRequisitionStatus(tx, id, userId);
      const newStatus = totals.to as RequisitionStatus;

      await auditIn(tx, {
        actor: actorFrom(req), action: 'ISSUE', entity: 'requisition', entityId: id, entityLabel: header.requisition_no,
        before: { status: header.status },
        after: { status: newStatus, issueSlipNo, lines: issued, totalRequested: totals.totalRequested, totalIssued: totals.totalIssued },
      });

      return { requisitionNo: header.requisition_no, issueSlipNo, status: newStatus, issueId: issueHeader.id };
    });

    triggerRequisitionSheetSync(actorFrom(req));
    kickImportedItemsSync();
    kickReorderIndentCheck('MATERIAL_ISSUE', undefined, userId);
    sendCreated(res, { ...result, message: `Issue slip ${result.issueSlipNo} created against ${result.requisitionNo}.` });
  }),
);

/* ── Issue reversal — the slip stays, marked REVERSED; its stock comes back ─────
   The counterpart of the store issue (and of a direct-issue cancel): every line's
   quantity returns to stock through a REQUISITION_REVERSAL ledger entry naming the
   slip, the slip and its lines are kept exactly as issued, and the requisition's
   status is re-derived from the slips still posted — back to APPROVED once all are
   reversed, from where it can be cancelled. */

const reverseIssueSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

router.post(
  '/:id/issues/:issueId/reverse',
  // Whoever may issue may take an issue back — the same Store right.
  requirePermission('requisition.issue'),
  idempotent(),
  validateBody(reverseIssueSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const issueId = idParam(req, 'issueId');
    const { reason } = req.body as z.infer<typeof reverseIssueSchema>;
    const userId = req.user!.id;

    const result = await withTransaction(async (tx) => {
      // Requisition first, then the slip: the issue route's lock order, so an issue
      // and a reversal on the same requisition queue behind each other.
      const header = await txQueryOne<{ id: number; requisition_no: string; status: RequisitionStatus }>(
        tx, 'SELECT id, requisition_no, status FROM requisition_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!header) throw NotFoundError('Requisition');
      const slip = await txQueryOne<{ id: number; issue_slip_no: string; status: string }>(
        tx, 'SELECT id, issue_slip_no, status FROM requisition_issues WHERE id = $1 AND requisition_id = $2 FOR UPDATE',
        [issueId, id],
      );
      if (!slip) throw NotFoundError('Issue slip');
      if (slip.status === 'REVERSED') throw BusinessRuleError(`Issue slip ${slip.issue_slip_no} is already reversed.`);

      const lines = await txQuery<{
        item_id: number;
        uom_id: number | null;
        issue_qty: string;
        item_code: string;
        mln_allocations: any;
        requisition_line_id: number;
      }>(
        tx,
        `SELECT ril.item_id, ril.uom_id, ril.issue_qty, rl.item_code, ril.mln_allocations, ril.requisition_line_id
           FROM requisition_issue_lines ril
           JOIN requisition_lines rl ON rl.id = ril.requisition_line_id
          WHERE ril.requisition_issue_id = $1
          ORDER BY ril.id`,
        [issueId],
      );
      const today = dateStamp(new Date());
      for (const l of lines) {
        let allocs: any = l.mln_allocations;
        if (typeof allocs === 'string') {
          try { allocs = JSON.parse(allocs); } catch { allocs = undefined; }
        }
        await reverseRequisitionIssueLine(tx, { item_id: l.item_id, uom_id: l.uom_id }, l.issue_qty,
          {
            requisitionId: id,
            issueSlipNo: slip.issue_slip_no,
            issueDate: today,
            userId,
            mlnAllocations: Array.isArray(allocs) ? allocs : undefined,
            requisitionLineId: Number(l.requisition_line_id),
            reason,
          });
      }
      await tx.query(
        `UPDATE requisition_issues SET status = 'REVERSED', reversed_at = now(), reversed_by = $2, reversal_reason = $3
          WHERE id = $1`,
        [issueId, userId, reason],
      );
      const status = await recomputeRequisitionStatus(tx, id, userId);

      await auditIn(tx, {
        actor: actorFrom(req), action: 'CANCEL', entity: 'requisition_issue', entityId: issueId, entityLabel: slip.issue_slip_no,
        before: { status: slip.status, requisitionStatus: header.status },
        after: {
          status: 'REVERSED', reason, requisitionNo: header.requisition_no, requisitionStatus: status.to,
          returnedLines: lines.map((l) => ({ item: l.item_code, qty: l.issue_qty })),
        },
        message: `Issue slip ${slip.issue_slip_no} (${header.requisition_no}) reversed — ${lines.length} line(s) returned to stock. Reason: ${reason}`,
      });

      return {
        issueSlipNo: slip.issue_slip_no, requisitionNo: header.requisition_no,
        returnedLines: lines.length, status: status.to,
      };
    });

    triggerRequisitionSheetSync(actorFrom(req));
    kickReorderIndentCheck('MATERIAL_ISSUE_REVERSAL', undefined, userId);
    sendOk(res, {
      ...result,
      message: `Issue slip ${result.issueSlipNo} reversed; ${result.returnedLines} line(s) returned to stock. ` +
        `${result.requisitionNo} is now ${result.status.replace(/_/g, ' ').toLowerCase()}.`,
    });
  }),
);

/* ── Print-view / PDF / Excel (p2-docs) ───────────────────────────────────────
   The final soft-copy Requisition Slip and Material Issue Slip: one model from the database (modules/documents),
   rendered as the preview, the PDF and the Excel copy. Previewing needs the view
   right; the PDF and the Excel copy are printable copies and need the print right. */

router.get(
  '/:id/print-view',
  requirePermission('requisition.view'),
  asyncHandler(async (req, res) => { await sendDocumentHtml(res, 'requisition', idParam(req)); }),
);

router.get(
  '/:id/pdf',
  requirePermission('requisition.view', 'requisition.print'),
  asyncHandler(async (req, res) => { await sendDocumentPdf(req, res, 'requisition', idParam(req)); }),
);

router.get(
  '/:id/xlsx',
  requirePermission('requisition.view', 'requisition.print'),
  asyncHandler(async (req, res) => { await sendDocumentXlsx(req, res, 'requisition', idParam(req)); }),
);

router.get(
  '/issues/:issueId/print-view',
  requirePermission('requisition.view'),
  asyncHandler(async (req, res) => { await sendDocumentHtml(res, 'issue-slip', idParam(req, 'issueId')); }),
);

router.get(
  '/issues/:issueId/pdf',
  requirePermission('requisition.view', 'requisition.print'),
  asyncHandler(async (req, res) => { await sendDocumentPdf(req, res, 'issue-slip', idParam(req, 'issueId')); }),
);

router.get(
  '/issues/:issueId/xlsx',
  requirePermission('requisition.view', 'requisition.print'),
  asyncHandler(async (req, res) => { await sendDocumentXlsx(req, res, 'issue-slip', idParam(req, 'issueId')); }),
);

/* ── Dashboard summary — backs the Requisition dashboard cards (Rule: HOD ─────
   Status / Store Status are independent; cards below read the SAME derived
   columns v_requisition_header_balance exposes everywhere else). ─────────── */

router.get(
  '/analysis/summary',
  requirePermission('requisition.analyze'),
  validateQuery(listSchema.partial()),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<Partial<z.infer<typeof listSchema>>>(res);
    const b = buildFilter(q as z.infer<typeof listSchema>, req.user!.id, await requisitionDeciderScope(req));
    const whereClause = b.where();

    const myB = buildFilter({ ...q, userId: undefined, requesterId: undefined } as z.infer<typeof listSchema>, req.user!.id);
    myB.add('h.requester_user_id = ?', req.user!.id);

    const [statusCounts, myCount, totals] = await Promise.all([
      query<{ status: string; hod_status: string; store_status: string; n: string }>(
        `SELECT h.status, b.hod_status, b.store_status, COUNT(*) AS n
           FROM requisition_headers h
           JOIN v_requisition_header_balance b ON b.requisition_id = h.id
           LEFT JOIN users ru ON ru.id = h.requester_user_id
           LEFT JOIN lookups d ON d.id = h.department_id
          ${whereClause}
          GROUP BY h.status, b.hod_status, b.store_status`,
        b.params,
      ),
      queryOne<{ n: string }>(
        `SELECT COUNT(*) AS n
           FROM requisition_headers h
           JOIN v_requisition_header_balance b ON b.requisition_id = h.id
           LEFT JOIN users ru ON ru.id = h.requester_user_id
           LEFT JOIN lookups d ON d.id = h.department_id
          ${myB.where()}`,
        myB.params,
      ),
      queryOne<{ requested: string; issued: string; pending: string; excess: string }>(
        `SELECT COALESCE(SUM(b.total_requested_qty),0) AS requested, COALESCE(SUM(b.total_issued_qty),0) AS issued,
                COALESCE(SUM(b.total_pending_qty),0) AS pending, COALESCE(SUM(total_excess_qty),0) AS excess
           FROM requisition_headers h
           JOIN v_requisition_header_balance b ON b.requisition_id = h.id
           LEFT JOIN users ru ON ru.id = h.requester_user_id
           LEFT JOIN lookups d ON d.id = h.department_id
          ${whereClause}`,
        b.params,
      ),
    ]);

    const byStatus = Object.fromEntries(
      Object.entries(
        statusCounts.reduce<Record<string, number>>((acc, c) => {
          acc[c.status] = (acc[c.status] ?? 0) + Number(c.n);
          return acc;
        }, {}),
      ),
    );
    const sumWhere = (pred: (c: typeof statusCounts[number]) => boolean) =>
      statusCounts.filter(pred).reduce((a, c) => a + Number(c.n), 0);

    sendOk(res, {
      total: statusCounts.reduce((a, c) => a + Number(c.n), 0),
      myRequisitions: Number(myCount?.n ?? 0),
      pendingHodApproval: byStatus.PENDING_APPROVAL ?? 0,
      hodApproved: sumWhere((c) => c.hod_status === 'APPROVED'),
      hodRejected: sumWhere((c) => c.hod_status === 'REJECTED'),
      returned: byStatus.RETURNED ?? 0,
      awaitingStoreIssue: byStatus.APPROVED ?? 0,
      partiallyIssued: byStatus.PARTIALLY_ISSUED ?? 0,
      fullyIssued: byStatus.FULLY_ISSUED ?? 0,
      cancelled: byStatus.CANCELLED ?? 0,
      // Backward-compatible aliases for the original field names.
      pendingHod: byStatus.PENDING_APPROVAL ?? 0,
      approved: byStatus.APPROVED ?? 0,
      rejected: byStatus.REJECTED ?? 0,
      totalRequestedQty: totals?.requested ?? '0',
      totalIssuedQty: totals?.issued ?? '0',
      totalPendingQty: totals?.pending ?? '0',
      totalExcessQty: totals?.excess ?? '0',
    });
  }),
);

export default router;
