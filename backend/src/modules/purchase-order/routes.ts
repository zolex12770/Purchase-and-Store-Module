/**
 * Purchase Order (SRS §11).
 *
 * Supports all four creation modes required by §11.1:
 *   1. DIRECT               — no originating indent
 *   2. INDENT-BASED         — drawn from one approved indent
 *   3. MULTI-INDENT         — several indents consolidated onto one PO
 *   4. SUPPLIER-WISE        — pending indents for one supplier consolidated
 *
 * Modes 2–4 are the same code path: a PO line carries a list of source indent
 * lines. One source is mode 2; several sources across indents is modes 3 and 4.
 * Every draw is validated and locked through `domain/quantities.ts` (ADR-005), so
 * a quantity can never be consumed twice, and `po_indent_sources` preserves the
 * traceability §11.3 demands.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import {
  query, queryOne, withTransaction, withSnapshot, txQuery, txQueryOne, getDatabase, SqlBuilder, type Queryable,
} from '../../db/index.js';
import { sendDocumentHtml, sendDocumentPdf, sendDocumentXlsx } from '../documents/routes.js'; // p2-docs
import {
  RECEIPT_EVIDENCE, receiptEvidenceCondition, EVIDENCE_COUNTS_WITH, evidenceCountColumns,
  awaitingLinkLines, storeSheetLines, latestHoldRecord, latestSheetRead, receiptsNamingPosNotInErp,
  storeReceiptsAwaitingLink as storeReceiptsAwaitingLinkOf, storeSheetReceipts as storeSheetReceiptsOf,
  type ReceiptEvidence,
} from './receipt-evidence.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, resolveSort, offsetOf, idParam, csvArray, csvIdArray,
} from '../../core/http.js';
import { NotFoundError, BusinessRuleError, ValidationError, AuthorizationError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission, hasPermission } from '../../auth/middleware.js';
import { setHistoryReason } from '../../core/actor-context.js';
import { amendReasonProblem, diffFields, diffLines } from '../../core/line-diff.js';
import {
  poLineSnapshots, poHeaderSnapshot, assertPoAmendmentLines, assertPoAmendmentValues, PO_LINE_FIELDS, PO_HEADER_FIELDS,
} from './amend.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { idempotent } from '../../core/idempotency.js';
import {
  nextDocumentNumber, dateStamp, timeStamp, toDateOnly,
  CATEGORY_PREFIXES, resolveCategoryTokenForDocument, indentLineSeries, groupBySeries, describeSeriesGroup,
  inheritedTypeId, seriesOfDocumentNo, tryResolveCategoryToken, type SeriesGroup, type CategoryToken,
} from '../../domain/numbering.js';
import { isItemMasterIndentType } from '../../domain/item-master-indent-types.js';
import {
  lineQtySchema, splitQtySchema, itemUnitCodes, assertWholeUnitQuantities, assertDocumentTotalsFit,
} from '../../domain/quantity-input.js';
import { expectedUpdatedAtSchema, assertUnchangedSince } from '../../domain/edit-version.js';
import { assertPoTransition, assertPoEditable, assertNotAlready, statusLabel, type PoStatus } from '../../domain/status.js';
import {
  lockIndentLineBalance, assertIndentDrawAllowed, recomputeIndentClosure, recomputePoClosure,
  ExcessGate, excessAllowed, financialYearsOf, OVER_ORDER_SETTING, type ExcessLine, type ExcessRecord, type IndentLineBalance, type QtyExcess,
} from '../../domain/quantities.js';
import { toQty, toRate, toNumeric, dec, lineAmount } from '../../domain/money.js';
import { loadCompanySettings } from '../../domain/company.js';
import { itemLineScope } from '../../domain/item-scope.js';
import { docTotalsByUom, poLineOverdueSql, totalsByUom, type UomTotal } from '../../domain/pending.js';
import { assertSupplierUsable } from '../masters/supplier-mapping.js';
import { resolvePoTaxType, getDefaultGstPct } from '../../domain/gst.js';
import { resolveRequester } from '../../domain/requester.js';
import { addContains, containsText, fyFilter, addFyFilter } from '../../domain/list-filters.js';
import { assertDateInFinancialYear } from '../../domain/financial-year.js';
import { resolveIndentAuthority } from '../../domain/indent-approval.js';
import lineRoutes from './line-routes.js';
import { machineScope, type MachineScope } from '../urs/machines.js';
import {
  assertNoMissingUrs, poLinesMissingUrs, refreshUrsFromLines, upsertPoLineUrs, ursByPoLine, ursInputSchema,
} from '../urs/service.js';
import { machineForLine, machineParams } from '../indent/urs-lines.js';
import { newOrderCurrency, editedOrderCurrency } from './order-currency.js'; // migration 150
import { resolveLineVendors, savedVendorsOf, vendorParams, type LineVendors } from './line-vendors.js'; // migration 150
import { poLinesUrsApplies } from '../urs/department.js';
import { upsertVendorSelectionForPo } from '../vendor-selection-writeback/service.js';
import { kickVendorSelectionWriteback } from '../vendor-selection-writeback/worker.js';
import type { AuditActor } from '../../core/audit.js';
import termsRoutes from '../terms/po-routes.js';
import {
  poTermsListSchema, planNewPoTerms, saveNewPoTerms, applyPoTermsOnEdit, freezePoTermsOnIssue, paymentTermsText, termSummary,
  type TermsActor,
} from '../terms/po-terms.js';

const router = Router();

// Line close/reopen, PO reopen and the unapproved-indent exception list (migration 067),
// mounted before the "/:id" routes.
router.use(lineRoutes);
// A PO's Terms & Conditions: GET /:id/terms, GET /:id/terms/revisions, POST /:id/terms/amend (078).
router.use(termsRoutes);

/** Who writes a PO's terms copy (kept on its rows as an id and a name). */
const termsActor = (req: Request): TermsActor => ({ userId: req.user!.id, name: req.user!.employeeName ?? null });

/* ── List ───────────────────────────────────────────────────────────────────── */

const SORTABLE: Record<string, string> = {
  poNo: 'h.po_no',
  poDate: 'h.po_date',
  financialYear: 'h.financial_year',
  status: 'h.status',
  supplier: 's.supplier_name',
  totalAmount: 'b.total_amount',
  pendingAmount: 'b.pending_amount',
  createdAt: 'h.created_at',
};

/** The list's query; its Export accepts exactly the same (io/datasets.ts). */
export const listSchema = listQuerySchema.extend({
  status: csvArray,
  supplierId: csvIdArray,
  poTypeId: csvIdArray,
  itemId: csvIdArray,
  userId: csvIdArray,
  requesterUserId: csvArray,
  requesterName: z.string().trim().optional(),
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  mainGroupId: csvIdArray,
  subMainGroupId: csvIdArray,
  itemTypeId: csvIdArray,
  hodId: csvIdArray,
  sourceMode: z.enum(['DIRECT', 'INDENT']).optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** `unreceived` (0 GRN received), `partial` (partial GRN), `complete` (fully received), `pending` (any open pending balance). */
  view: z.enum(['all', 'unreceived', 'partial', 'pending', 'complete']).default('all'),
  overdue: z.enum(['true', 'false']).optional(),
  /** The orders the PO KPIs count (Total PO Value, Purchase Orders, …): every one but cancelled. */
  excludeCancelled: z.enum(['true', 'false']).optional(),
  /**
   * What the store has recorded against the PO (receipt-evidence.ts), by precedence:
   * awaiting_link, a store receipt the link repair held back names it; sheet_only,
   * else a receipt on the store's GRN sheet the ERP lacks names it; none_recorded.
   */
  receiptEvidence: z.enum(RECEIPT_EVIDENCE).optional(),
  /** Owner, 2-Dec (common filters): PO number contains. */
  docNo: containsText,
  /** "GRN pending" on any view: the orders the Pending view lists (a line still to be received). */
  grnPending: z.enum(['true', 'false']).optional(),
  /** p8: financial year(s) of the PO ('2026-27'); numbers restart every 1 April. */
  fy: fyFilter,
  /** p17: unit(s) of measure: orders with a line in these units, their tiles those lines only. */
  uomId: csvIdArray,
  /** Filter by item code or description text (aligned with Material Pending to Receive). */
  itemText: containsText,
  /** Line-level exports only include lines with open_pending_qty > 0. */
  pendingOnly: z.enum(['true', 'false']).optional(),
});

/**
 * A PO line still to be received: on an issued, open order (a DRAFT was never sent to
 * the supplier), not closed, with quantity outstanding. The Pending view, the overdue
 * filter and the pending KPIs (analytics) share this one rule, so a pending KPI opens
 * exactly the orders it counts. `alias` is a v_po_line_balance row, whose
 * open_pending_qty / open_pending_amount are its pending figures under this same rule
 * (migration 031) and are what every pending total adds up.
 */
export const pendingLineSql = (alias: string): string =>
  `${alias}.is_receivable AND ${alias}.po_status IN ('OPEN', 'PARTIALLY_RECEIVED')`;

/** The list's filters (paging and sort aside): what the PO KPIs and charts count by, too. */
export type PoListFilter = Omit<z.infer<typeof listSchema>, 'page' | 'pageSize' | 'sortBy' | 'sortDir'>;

/**
 * The order lines the list's item-level filters select (item, department, cost centre,
 * groups, type, HOD), as a condition on `line`; '' when none is set (domain/item-scope.ts).
 * The list, its total tiles, its lines export and the PO KPIs and charts all use it.
 */
export const poLineScope = (q: PoListFilter, b: SqlBuilder, line: string): string => {
  const parts: string[] = [];
  const itemScope = itemLineScope(q, b, line);
  if (itemScope) parts.push(itemScope);
  if (q.itemText?.trim()) {
    const p = b.push(`%${q.itemText.trim().toLowerCase()}%`);
    parts.push(`(lower(${line}.item_code) LIKE ${p} OR lower(${line}.item_description) LIKE ${p})`);
  }
  return parts.join(' AND ');
};

export function buildPoFilter(q: PoListFilter): SqlBuilder {
  const b = new SqlBuilder();
  b.addIn('h.status', q.status);
  if (q.excludeCancelled === 'true') b.addRaw("h.status <> 'CANCELLED'");
  b.addIn('h.supplier_id', q.supplierId);
  if (q.poTypeId && q.poTypeId.length > 0) {
    // The "Indent type" filter (param poTypeId, kept for bookmarks): the PO's Indent Type, or the
    // legacy PO type of an older PO that has none (owner, 2026-12-01 evening).
    const p = b.push(q.poTypeId);
    b.addRaw(`(h.indent_type_id = ANY(${p}) OR (h.indent_type_id IS NULL AND h.po_type_id = ANY(${p})))`);
  }
  b.addIn('h.created_by', q.userId);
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
  b.add('h.source_mode = ?', q.sourceMode);
  b.add('h.po_date >= ?', q.dateFrom);
  b.add('h.po_date <= ?', q.dateTo);

  // An order is listed when one of its lines satisfies every item-level filter, and the
  // Pending view and "overdue only" ask that of the pending line itself: with a separate
  // "any line" test per filter, an order whose only pending line belonged to another
  // department was listed as pending for this one (2026-10-17 review).
  const scope = poLineScope(q, b, 'pl');
  const inScope = scope ? ` AND ${scope}` : '';
  if (scope) b.addRaw(`EXISTS (SELECT 1 FROM purchase_order_lines pl WHERE pl.po_id = h.id${inScope})`);

  // Category views derived from actual valid GRN receipts & balance (Cancelled POs never appear as pending/partial/complete):
  // - pending: any open PO with line still to be received (KPI drilldown & receipt evidence).
  // - unreceived ("Pending to be Received"): open PO with NO GRN received yet.
  // - partial ("Partially Received"): open PO with partial GRN receipt and balance remaining.
  // - complete ("Fully Received"): full required qty received (or Completed / Short Closed).
  if (q.view === 'pending') {
    if (inScope) b.addRaw(`EXISTS (SELECT 1 FROM v_po_line_balance pl WHERE pl.po_id = h.id AND ${pendingLineSql('pl')}${inScope})`);
    else b.addRaw(`h.status IN ('OPEN', 'PARTIALLY_RECEIVED') AND b.receivable_line_count > 0`);
  }
  if (q.view === 'unreceived') {
    if (inScope) b.addRaw(`COALESCE(b.total_received_qty, 0) <= 0 AND EXISTS (SELECT 1 FROM v_po_line_balance pl WHERE pl.po_id = h.id AND ${pendingLineSql('pl')}${inScope})`);
    else b.addRaw(`h.status IN ('OPEN', 'PARTIALLY_RECEIVED') AND COALESCE(b.total_received_qty, 0) <= 0 AND b.receivable_line_count > 0`);
  }
  if (q.view === 'partial') {
    if (inScope) b.addRaw(`h.status <> 'CANCELLED' AND COALESCE(b.total_received_qty, 0) > 0 AND EXISTS (SELECT 1 FROM v_po_line_balance pl WHERE pl.po_id = h.id AND ${pendingLineSql('pl')}${inScope})`);
    else b.addRaw(`h.status IN ('OPEN', 'PARTIALLY_RECEIVED') AND COALESCE(b.total_received_qty, 0) > 0 AND b.receivable_line_count > 0`);
  }
  if (q.view === 'complete') {
    if (inScope) b.addRaw(`h.status NOT IN ('CANCELLED', 'DRAFT') AND (h.status IN ('COMPLETED','SHORT_CLOSED') OR (COALESCE(b.total_received_qty, 0) > 0 AND NOT EXISTS (SELECT 1 FROM v_po_line_balance pl WHERE pl.po_id = h.id AND ${pendingLineSql('pl')}${inScope})))`);
    else b.addRaw(`h.status NOT IN ('CANCELLED', 'DRAFT') AND (h.status IN ('COMPLETED','SHORT_CLOSED') OR (COALESCE(b.total_received_qty, 0) > 0 AND b.receivable_line_count = 0))`);
  }
  if (q.grnPending === 'true' && q.view !== 'pending') {
    if (inScope) b.addRaw(`EXISTS (SELECT 1 FROM v_po_line_balance pl WHERE pl.po_id = h.id AND ${pendingLineSql('pl')}${inScope})`);
    else b.addRaw(`h.status IN ('OPEN', 'PARTIALLY_RECEIVED') AND b.receivable_line_count > 0`);
  }
  addContains(b, 'h.po_no', q.docNo);
  addFyFilter(b, 'h.financial_year', q.fy);

  // p17: a line still to be received past its GRN due date (domain/pending.ts): the line's
  // expected date, else the PO's, else PO date + lead time, against today in India. It read
  // the line's own date only, against the database's CURRENT_DATE.
  if (q.overdue === 'true') {
    b.addRaw(`EXISTS (SELECT 1 FROM v_po_line_balance pl WHERE pl.po_id = h.id AND ${poLineOverdueSql('pl')}${inScope})`);
  }
  // A PO with a store receipt awaiting its link, or one on the store's sheet only, may
  // have had its goods; one with none recorded is genuinely pending (receipt-evidence.ts).
  // A property of the order, so the parts of a view add up to the view whatever else
  // is filtered.
  if (q.receiptEvidence) b.addRaw(receiptEvidenceCondition(q.receiptEvidence, 'h'));
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(h.po_no) LIKE ${p} OR lower(s.supplier_name) LIKE ${p} OR lower(h.remarks) LIKE ${p} ` +
      `OR EXISTS (SELECT 1 FROM purchase_order_lines l WHERE l.po_id = h.id ` +
      `AND (lower(l.item_code) LIKE ${p} OR lower(l.item_description) LIKE ${p})))`,
    );
  }
  return b;
}

export const PO_FROM = `
  FROM purchase_order_headers h
  JOIN v_po_header_balance b ON b.po_id = h.id
  JOIN suppliers s ON s.id = h.supplier_id`;

/**
 * The same rows as PO_FROM (the balance view has one row per order) without the view, for
 * a query that reads no balance column and would otherwise total every order's receipts
 * just to filter: the KPI line filter (analytics poLineFilter) selects its orders through
 * it. Not poListTotals: see there.
 */
export const PO_ROWS_FROM = `
  FROM purchase_order_headers h
  JOIN suppliers s ON s.id = h.supplier_id`;

export interface PoListTotals {
  poCount: number;
  lineCount: number;
  totalPoQty: string;
  totalReceivedQty: string;
  totalPendingQty: string;
  value: string;
  pending: string;
  received: string;
  cancelledValue: string;
  /** p17: lines still to be received past their GRN due date (domain/pending.ts). */
  overdueLineCount: number;
  /**
   * p17: the quantities per unit of measure (poQty, receivedQty, pendingQty), largest first:
   * the quantity totals above add every unit together and are kept only for older screens.
   */
  byUom: UomTotal[];
  /** True when an item-level filter narrowed the sums to its lines (rows still show whole orders). */
  lineScoped: boolean;
}

/**
 * The list's total tiles, which the PO KPI cards read too (analytics), so a card shows
 * exactly the tile of the list it opens. They add up the lines poLineScope selects: every
 * line of the listed orders, or under an item-level filter only that filter's lines.
 *
 * `value` deliberately EXCLUDES cancelled orders so it means exactly what the
 * `po_value_total` metric means (ADR-009 — one definition per KPI). Cancelled
 * value is reported separately so nothing is hidden from the user.
 *
 * Pending adds up only what is still to be received on an issued, open order
 * (open_pending_qty / open_pending_amount, migration 031: the pendingLineSql rule), as
 * the rows above it now do. It added up every non-cancelled line, so a short-closed
 * order's balance swelled 'Committed pending receipt' (2026-10-17 E2E run, S2-D1).
 *
 * `db` is a transaction when several totals must come from one moment (the receipt
 * evidence summary's parts and their whole).
 *
 * The orders are read through PO_FROM although no balance column is used: without the
 * view (PO_ROWS_FROM, commit 5ee235d) the planner adds up the Pending view's lines in a
 * nested loop, order by order, and its totals took 36 -> 45 ms with no filter and 36 -> 43
 * ms for one department on the 2026-10-17 copy (24,297 buffer hits against 1,027), on the
 * Pending PO list and the pending KPI card alike (2026-10-18 measurement).
 *
 * p17: under "overdue only" the tiles add up the overdue lines (still to be received past
 * their GRN due date), so the Overdue cards' pending quantity is the overdue quantity; and
 * every quantity is also given per unit of measure (byUom), never only as one sum of units.
 */
export async function poListTotals(q: PoListFilter, db?: Queryable): Promise<PoListTotals> {
  const b = buildPoFilter(q);
  const scope = poLineScope(q, b, 'tl');
  const on = [scope, q.overdue === 'true' ? poLineOverdueSql('tl') : ''].filter(Boolean).join(' AND ');
  const lines = `v_po_line_balance tl ON tl.po_id = h.id${on ? ` AND ${on}` : ''}`;
  const handle = db ?? await getDatabase();
  const row = await txQueryOne<Omit<PoListTotals, 'lineScoped' | 'byUom'>>(
    handle,
    `SELECT COUNT(DISTINCT h.id)::int AS "poCount",
            (COUNT(tl.po_line_id) FILTER (WHERE h.status <> 'CANCELLED'))::int AS "lineCount",
            COALESCE(SUM(tl.po_qty) FILTER (WHERE h.status <> 'CANCELLED'), 0) AS "totalPoQty",
            COALESCE(SUM(tl.received_qty) FILTER (WHERE h.status <> 'CANCELLED'), 0) AS "totalReceivedQty",
            COALESCE(SUM(tl.open_pending_qty), 0) AS "totalPendingQty",
            COALESCE(SUM(tl.amount) FILTER (WHERE h.status <> 'CANCELLED'), 0) AS value,
            COALESCE(SUM(tl.open_pending_amount), 0) AS pending,
            COALESCE(SUM(tl.received_amount) FILTER (WHERE h.status <> 'CANCELLED'), 0) AS received,
            COALESCE(SUM(tl.amount) FILTER (WHERE h.status = 'CANCELLED'), 0) AS "cancelledValue",
            (COUNT(tl.po_line_id) FILTER (WHERE ${poLineOverdueSql('tl')}))::int AS "overdueLineCount"
       ${PO_FROM}
       LEFT JOIN ${lines}
       ${b.where()}`,
    b.params,
  );
  const byUom = await totalsByUom('tl.uom_id', {
    poQty: "CASE WHEN h.status <> 'CANCELLED' THEN tl.po_qty ELSE 0 END",
    receivedQty: "CASE WHEN h.status <> 'CANCELLED' THEN tl.received_qty ELSE 0 END",
    pendingQty: 'tl.open_pending_qty',
  }, `${PO_FROM} JOIN ${lines} ${b.where()}`, b.params, handle);
  return {
    poCount: 0, lineCount: 0, totalPoQty: '0', totalReceivedQty: '0', totalPendingQty: '0',
    value: '0', pending: '0', received: '0', cancelledValue: '0', overdueLineCount: 0, ...row, byUom, lineScoped: Boolean(scope),
  };
}

/**
 * p17: each listed order's quantities per unit of measure (uom_totals: poQty, receivedQty,
 * pendingQty) and its lines still to be received past their GRN due date (overdue_line_count).
 * Under a unit filter (`uomIds`) only the lines in those units count, as in the list's tiles.
 */
export async function poRowExtras(
  ids: number[],
  uomIds?: number[],
): Promise<Map<number, { uomTotals: UomTotal[]; overdueLineCount: number; liveStockQty: string; liveStockSummary: string }>> {
  const out = new Map<number, { uomTotals: UomTotal[]; overdueLineCount: number; liveStockQty: string; liveStockSummary: string }>();
  if (ids.length === 0) return out;
  const unit = uomIds?.length ? ' AND v.uom_id = ANY($2)' : '';
  const byDoc = await docTotalsByUom('v.po_id', 'v.uom_id', {
    poQty: 'v.po_qty', receivedQty: 'v.received_qty', pendingQty: 'v.open_pending_qty',
    overdueLines: `CASE WHEN ${poLineOverdueSql('v')} THEN 1 ELSE 0 END`,
  }, `FROM v_po_line_balance v WHERE v.po_id = ANY($1)${unit}`, unit ? [ids, uomIds] : [ids]);

  // Distinct item-level live stock from single authoritative items.live_stock_qty source.
  const stockRows = await query<{
    po_id: number;
    item_code: string;
    uom_code: string | null;
    live_stock_qty: string;
  }>(
    `SELECT DISTINCT ON (pol.po_id, itm.id)
            pol.po_id, pol.item_code, u.code AS uom_code,
            COALESCE(itm.live_stock_qty, 0)::numeric(18,4) AS live_stock_qty
       FROM purchase_order_lines pol
       JOIN items itm ON itm.id = pol.item_id
       LEFT JOIN lookups u ON u.id = COALESCE(pol.uom_id, itm.uom_id)
      WHERE pol.po_id = ANY($1)
      ORDER BY pol.po_id, itm.id, pol.line_no`,
    [ids],
  );
  const stockByPo = new Map<number, { itemCount: number; byUom: Map<string, number>; items: string[] }>();
  for (const r of stockRows) {
    const pid = Number(r.po_id);
    const entry = stockByPo.get(pid) ?? { itemCount: 0, byUom: new Map<string, number>(), items: [] };
    const qtyVal = Number(r.live_stock_qty ?? 0);
    const uom = r.uom_code ?? '';
    entry.itemCount += 1;
    entry.byUom.set(uom, (entry.byUom.get(uom) ?? 0) + qtyVal);
    entry.items.push(`${r.item_code}: ${qtyVal}${uom ? ` ${uom}` : ''}`);
    stockByPo.set(pid, entry);
  }

  for (const id of ids) {
    const units = byDoc.get(id) ?? [];
    let overdueLineCount = 0;
    const uomTotals = units.map((u) => {
      overdueLineCount += Number(u.overdueLines ?? 0);
      const copy: UomTotal = { ...u };
      delete copy.overdueLines;
      return copy;
    });
    const st = stockByPo.get(id);
    let liveStockQty = '0';
    let liveStockSummary = '0';
    if (st && st.byUom.size === 1) {
      const [[uom, total]] = [...st.byUom.entries()];
      liveStockQty = String(total);
      liveStockSummary = `${total.toLocaleString('en-IN', { maximumFractionDigits: 3 })}${uom ? ` ${uom}` : ''}`;
    } else if (st && st.byUom.size > 1) {
      const parts = [...st.byUom.entries()].map(([uom, total]) => `${total.toLocaleString('en-IN', { maximumFractionDigits: 3 })}${uom ? ` ${uom}` : ''}`);
      const firstTotal = [...st.byUom.values()].reduce((a, b) => a + b, 0);
      liveStockQty = String(firstTotal);
      liveStockSummary = parts.slice(0, 2).join(' · ') + (parts.length > 2 ? ` (+${parts.length - 2})` : '');
    }
    out.set(id, { uomTotals, overdueLineCount, liveStockQty, liveStockSummary });
  }
  return out;
}

router.get(
  '/',
  requirePermission('po.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = buildPoFilter(q);

    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n ${PO_FROM} ${b.where()}`, b.params,
    );
    const total = Number(totalRow?.n ?? 0);

    const order = resolveSort(q, SORTABLE, 'poDate');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    // The receipt evidence counts are each built once (EVIDENCE_COUNTS_WITH) and looked
    // up per row: its store receipts awaiting link, and its receipts on the store's GRN
    // sheet only.
    const rows = await query(
      `WITH ${EVIDENCE_COUNTS_WITH}
       SELECT h.id, h.po_no, h.financial_year, h.po_date, h.po_time, h.status, h.source_mode, h.remarks,
              h.delivery_date, h.currency_code, h.payment_terms, h.issued_at, h.close_reason,
              -- Migration 150: the rate (INR for one unit) a foreign-currency PO keeps; NULL for INR.
              h.exchange_rate, h.exchange_rate_at,
              -- "Indent type": the PO's Indent Type, else an older PO's legacy PO type.
              h.po_type_id, h.indent_type_id, COALESCE(it.name, pt.name) AS po_type_name,
              h.supplier_id, s.supplier_name, s.supplier_code, s.city AS supplier_city,
              b.line_count, b.total_po_qty, b.total_received_qty, b.total_pending_qty,
              b.gross_received_qty, b.qc_accepted_qty, b.qc_rejected_qty, b.qc_hold_qty,
              b.qc_pending_qty, b.replacement_received_qty,
              b.total_amount, b.received_amount, b.pending_amount, b.derived_status, b.age_days,
              b.total_gst_amount, b.discount_amount, b.freight_amount, b.packing_amount,
              b.insurance_amount, b.grand_total,
              u.employee_name AS created_by_name,
              (SELECT COUNT(DISTINCT src.indent_id)::int FROM v_po_line_sources src WHERE src.po_id = h.id) AS source_indent_count,
              -- A GRN's own header.po_id is only a convenience denormalisation
              -- (NULL for a Direct GRN or one spanning several POs) — the
              -- authoritative trace is always grn_lines.po_line_id, so this
              -- counts through the lines, not the header, to include every
              -- GRN that actually touched this PO (GRN reconstruction).
              (SELECT COUNT(DISTINCT gl.grn_id)::int FROM grn_lines gl
                 JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                 JOIN grn_headers gh ON gh.id = gl.grn_id
                WHERE pol.po_id = h.id AND gh.status = 'POSTED' AND gl.voided_at IS NULL) AS grn_count,
              -- Store receipts the link repair held back that name this PO, and receipts
              -- the store recorded on its GRN sheet only: its goods may have come although
              -- nothing is received against it in the ERP (receipt-evidence.ts).
              ${evidenceCountColumns('h')}
         ${PO_FROM}
         LEFT JOIN lookups pt ON pt.id = h.po_type_id
         LEFT JOIN lookups it ON it.id = h.indent_type_id
         LEFT JOIN users u ON u.id = h.created_by
         ${b.where()}
        ORDER BY ${order}, h.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    // p17: each row's quantities per unit of measure and its overdue lines.
    const extras = await poRowExtras(rows.map((r) => Number(r.id)), q.uomId);
    for (const r of rows) {
      const x = extras.get(Number(r.id));
      r.uom_totals = x?.uomTotals ?? [];
      r.overdue_line_count = x?.overdueLineCount ?? 0;
      r.live_stock_qty = x?.liveStockQty ?? '0';
      r.live_stock_summary = x?.liveStockSummary ?? '0';
    }

    const cb = buildPoFilter({ ...q, status: undefined, view: 'all' });
    const counts = await query<{ status: string; n: string }>(
      `SELECT h.status, COUNT(*) AS n ${PO_FROM} ${cb.where()} GROUP BY h.status`,
      cb.params,
    );
    const catBuilder = buildPoFilter({ ...q, status: undefined, view: 'all' });
    const catScope = poLineScope(q, catBuilder, 'pl');
    const catInScope = catScope ? ` AND ${catScope}` : '';
    const catRow = catInScope
      ? await queryOne<{ all_n: string; unreceived_n: string; partial_n: string; complete_n: string }>(
          `WITH scoped_pend AS MATERIALIZED (
             SELECT DISTINCT pl.po_id FROM v_po_line_balance pl WHERE ${pendingLineSql('pl')}${catInScope}
           )
           SELECT COUNT(*)::int AS all_n,
                  COUNT(*) FILTER (WHERE COALESCE(b.total_received_qty, 0) <= 0 AND sp.po_id IS NOT NULL)::int AS unreceived_n,
                  COUNT(*) FILTER (WHERE h.status <> 'CANCELLED' AND COALESCE(b.total_received_qty, 0) > 0 AND sp.po_id IS NOT NULL)::int AS partial_n,
                  COUNT(*) FILTER (WHERE h.status NOT IN ('CANCELLED', 'DRAFT') AND (h.status IN ('COMPLETED','SHORT_CLOSED') OR (COALESCE(b.total_received_qty, 0) > 0 AND sp.po_id IS NULL)))::int AS complete_n
             ${PO_FROM}
             LEFT JOIN scoped_pend sp ON sp.po_id = h.id
             ${catBuilder.where()}`,
          catBuilder.params,
        )
      : await queryOne<{ all_n: string; unreceived_n: string; partial_n: string; complete_n: string }>(
          `SELECT COUNT(*)::int AS all_n,
                  COUNT(*) FILTER (WHERE h.status IN ('OPEN', 'PARTIALLY_RECEIVED') AND COALESCE(b.total_received_qty, 0) <= 0 AND b.receivable_line_count > 0)::int AS unreceived_n,
                  COUNT(*) FILTER (WHERE h.status IN ('OPEN', 'PARTIALLY_RECEIVED') AND COALESCE(b.total_received_qty, 0) > 0 AND b.receivable_line_count > 0)::int AS partial_n,
                  COUNT(*) FILTER (WHERE h.status NOT IN ('CANCELLED', 'DRAFT') AND (h.status IN ('COMPLETED','SHORT_CLOSED') OR (COALESCE(b.total_received_qty, 0) > 0 AND b.receivable_line_count = 0)))::int AS complete_n
             ${PO_FROM}
             ${catBuilder.where()}`,
          catBuilder.params,
        );
    const totals = await poListTotals(q);

    sendPage(res, rows, total, q.page, q.pageSize, {
      statusCounts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
      categoryCounts: {
        all: Number(catRow?.all_n ?? 0),
        unreceived: Number(catRow?.unreceived_n ?? 0),
        partial: Number(catRow?.partial_n ?? 0),
        complete: Number(catRow?.complete_n ?? 0),
      },
      totals,
    });
  }),
);

/* ── GET /purchase-orders/receipt-evidence/summary ──────────────────────────── */
/* The pending POs split by what the store has recorded against them: a receipt the
   link repair held back (it came, but is not linked yet), else a receipt on the
   store's GRN sheet that the ERP lacks (it came, but was never posted), else nothing
   (genuinely pending). Pending is the Pending PO list itself under the same filters:
   buildPoFilter's pending view and its total tiles (poListTotals), which are also the
   dashboard's Pending POs and Pending PO Value cards (analytics). The parts are that
   list filtered by receiptEvidence, a property of the order, and are all read from one
   snapshot (withSnapshot), so a GRN posted or a sync finishing meanwhile cannot make
   them disagree: they add up to it exactly. The receipt lines are counted on the
   pending list read once (MATERIALIZED): on a copy without planner statistics, counting
   them through the list's own filter ran its pending test again for every sheet line,
   71 s of the summary's 76.7 s (2026-10-17 review). sheetOnly.asOf is the latest sync
   run that read the GRN tab through, and laterRuns how many have finished since
   without reading it. */

router.get(
  '/receipt-evidence/summary',
  requirePermission('po.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<PoListFilter>(res);
    const pendingOf = (receiptEvidence?: ReceiptEvidence): PoListFilter => ({ ...q, view: 'pending', receiptEvidence });
    const listed = buildPoFilter(pendingOf());
    const listedSql = `SELECT h.id, h.po_no ${PO_FROM} ${listed.where()}`;
    const s = await withSnapshot(async (tx) => ({
      pending: await poListTotals(pendingOf(), tx),
      awaiting: await poListTotals(pendingOf('awaiting_link'), tx),
      sheet: await poListTotals(pendingOf('sheet_only'), tx),
      none: await poListTotals(pendingOf('none_recorded'), tx),
      awaitingLines: await awaitingLinkLines(tx, listedSql, listed.params),
      sheetLines: await storeSheetLines(tx, listedSql, listed.params),
      hold: await latestHoldRecord(tx),
      sheetRead: await latestSheetRead(tx),
      notInErp: await receiptsNamingPosNotInErp(tx),
    }));
    sendOk(res, {
      asOf: s.hold.asOf,
      runId: s.hold.runId,
      pending: { pos: s.pending.poCount, value: s.pending.pending },
      awaitingLink: { pos: s.awaiting.poCount, value: s.awaiting.pending, ...s.awaitingLines },
      sheetOnly: {
        pos: s.sheet.poCount, value: s.sheet.pending, receiptLines: s.sheetLines,
        asOf: s.sheetRead.asOf, jobId: s.sheetRead.jobId, laterRuns: s.sheetRead.laterRuns,
      },
      noneRecorded: { pos: s.none.poCount, value: s.none.pending },
      notInErp: s.notInErp,
    });
  }),
);

/* ── GET /purchase-orders/:id ───────────────────────────────────────────────── */

/**
 * Header + lines + source traceability for one PO — the ONE query shared by
 * the JSON detail route, the print-view HTML, and the PDF (Module 12): none
 * of the three can ever show different numbers because none of them compute
 * anything themselves, they all just render this.
 */
async function loadPoForDocument(id: number): Promise<{
  header: Record<string, unknown>;
  lines: (Record<string, unknown> & { sources: Record<string, unknown>[] })[];
  sourceIndents: { indentId: unknown; indentNo: unknown; indentDate: unknown; financialYear: unknown }[];
}> {
  const header = await queryOne<Record<string, unknown>>(
    `SELECT h.*, COALESCE(it.name, pt.name) AS po_type_name, it.name AS indent_type_name,
            s.supplier_name, s.supplier_code, s.address AS supplier_address,
            s.city AS supplier_city, s.state AS supplier_state, s.country AS supplier_country,
            s.gst_no AS supplier_gst, s.email AS supplier_email, s.mobile_no AS supplier_mobile,
            s.contact_person AS supplier_contact,
            cu.employee_name AS created_by_name, iu.employee_name AS issued_by_name,
            b.line_count, b.total_po_qty, b.total_received_qty, b.total_pending_qty,
            b.gross_received_qty, b.qc_accepted_qty, b.qc_rejected_qty, b.qc_hold_qty,
            b.qc_pending_qty, b.replacement_received_qty,
            b.total_amount, b.received_amount, b.pending_amount, b.derived_status, b.age_days,
            b.total_gst_amount, b.discount_amount, b.freight_amount, b.packing_amount,
            b.insurance_amount, b.grand_total,
            b.freight_gst_amount, b.packing_gst_amount, b.insurance_gst_amount,
            b.charges_gst_amount, b.taxable_amount, b.total_tax_amount,
            b.cgst_amount, b.sgst_amount, b.igst_amount
       FROM purchase_order_headers h
       JOIN v_po_header_balance b ON b.po_id = h.id
       JOIN suppliers s ON s.id = h.supplier_id
       LEFT JOIN lookups pt ON pt.id = h.po_type_id
       LEFT JOIN lookups it ON it.id = h.indent_type_id
       LEFT JOIN users cu ON cu.id = h.created_by
       LEFT JOIN users iu ON iu.id = h.issued_by
      WHERE h.id = $1`,
    [id],
  );
  if (!header) throw NotFoundError('Purchase order');

  const lines = await query<Record<string, unknown>>(
    `SELECT v.*, i.item_name, COALESCE(i.live_stock_qty, 0) AS live_stock_qty, l.hsn_code, l.hsn_source, l.gst_source, u.code AS uom_code, u.name AS uom_name, l.remarks, l.closed_reason,
            -- Migration 148: the line's machine, and the machines of the indent lines it draws on.
            l.machine_id, l.machine_no, l.machine_department_id, md.name AS machine_department_name,
            (SELECT string_agg(DISTINCT il.machine_no, ', ' ORDER BY il.machine_no)
               FROM po_indent_sources pis JOIN purchase_indent_lines il ON il.id = pis.indent_line_id
              WHERE pis.po_line_id = l.id AND il.machine_no IS NOT NULL) AS source_machine_nos,
            -- Migration 150: the line's optional comparison vendors (not printed, not written to the sheets).
            l.vendor1_supplier_id, v1.supplier_name AS vendor1_supplier_name, v1.supplier_code AS vendor1_supplier_code,
            l.vendor2_supplier_id, v2.supplier_name AS vendor2_supplier_name, v2.supplier_code AS vendor2_supplier_code,
            l.final_vendor_supplier_id, fv.supplier_name AS final_vendor_supplier_name, fv.supplier_code AS final_vendor_supplier_code
       FROM v_po_line_balance v
       JOIN purchase_order_lines l ON l.id = v.po_line_id
       LEFT JOIN items i ON i.id = l.item_id
       LEFT JOIN lookups u ON u.id = v.uom_id
       LEFT JOIN lookups md ON md.id = l.machine_department_id
       LEFT JOIN suppliers v1 ON v1.id = l.vendor1_supplier_id
       LEFT JOIN suppliers v2 ON v2.id = l.vendor2_supplier_id
       LEFT JOIN suppliers fv ON fv.id = l.final_vendor_supplier_id
      WHERE v.po_id = $1
      ORDER BY v.line_no`,
    [id],
  );

  // Source traceability for every line (SRS §11.3) — fetched in ONE query and
  // attached in memory rather than per line (no N+1, SRS §30).
  const sources = await query<Record<string, unknown>>(
    `SELECT *, zolex_fy_label(indent_date) AS indent_financial_year
       FROM v_po_line_sources WHERE po_id = $1 ORDER BY po_line_no, indent_no, indent_date`,
    [id],
  );
  const byLine = new Map<number, Record<string, unknown>[]>();
  for (const s of sources) {
    const key = Number(s.po_line_id);
    (byLine.get(key) ?? byLine.set(key, []).get(key)!).push(s);
  }

  return {
    header,
    lines: lines.map((l) => ({ ...l, sources: byLine.get(Number(l.po_line_id)) ?? [] })),
    sourceIndents: [...new Map(sources.map((s) => [s.indent_id, {
      indentId: s.indent_id, indentNo: s.indent_no, indentDate: s.indent_date, financialYear: s.indent_financial_year,
    }])).values()],
  };
}

router.get(
  '/:id',
  requirePermission('po.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const loaded = await loadPoForDocument(id);
    const { header, sourceIndents } = loaded;
    // Migration 148: whether each line's item is new (a Direct line needs a URS before issue) and its URS; owner
    // 8-Dec-2026: whether the URS applies to the line (a Maintenance Direct line, urs/department.ts) and the
    // Requested By employee's department, which the PO form reads that rule from.
    const ursFacts = await withSnapshot(async (tx) => ({
      urs: await ursByPoLine(tx, id, req.user),
      department: await poLinesUrsApplies(tx, id),
    }));
    header.requester_department_id = ursFacts.department.requesterDepartmentId;
    const lines = loaded.lines.map((l) => ({
      ...l,
      is_new_item: ursFacts.department.lines.get(Number(l.po_line_id)) === true,
      urs: ursFacts.urs.get(Number(l.po_line_id)) ?? null,
      urs_applies: ursFacts.department.lines.get(Number(l.po_line_id)) === true,
    }));

    // Joined through the LINES, not g.po_id — a GRN spanning several POs (or a
    // Direct GRN) leaves the header po_id NULL, so this is the only join that
    // correctly finds every GRN that actually received against THIS PO, and
    // sums only the quantity/amount attributable to it (GRN reconstruction).
    const grns = await query(
      `SELECT g.id, g.grn_no, g.financial_year, g.grn_date, g.status, g.challan_no,
              u.employee_name AS received_by_name,
              COALESCE(SUM(gl.grn_qty), 0) AS total_qty,
              COALESCE(SUM(gl.amount), 0)  AS total_amount
         FROM grn_lines gl
         JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
         JOIN grn_headers g ON g.id = gl.grn_id
         LEFT JOIN users u ON u.id = g.received_by_user_id
        WHERE pol.po_id = $1 AND gl.voided_at IS NULL
        GROUP BY g.id, g.grn_no, g.financial_year, g.grn_date, g.status, g.challan_no, u.employee_name
        ORDER BY g.grn_date DESC, g.id DESC`,
      [id],
    );

    // Store receipts the link repair held back that name this PO, and receipts the
    // store recorded on its GRN sheet only: received goods the ERP cannot yet count
    // against it, so its pending quantity may not be pending. Sheet lines an ERP
    // receipt posted since covers are listed apart: posted under another GRN number,
    // their sync issue only needs resolving.
    const storeReceiptsAwaitingLink = await storeReceiptsAwaitingLinkOf(id);
    const sheet = await storeSheetReceiptsOf(id, String(header.po_no));

    sendOk(res, {
      ...header, lines, grns, sourceIndents, storeReceiptsAwaitingLink,
      storeSheetReceipts: sheet.onSheetOnly, storeSheetReceiptsPostedInErp: sheet.postedInErp,
      // Migration 150: the order currency and the rate it keeps (INR for one unit; null for an INR order).
      currencyCode: header.currency_code ?? 'INR',
      exchangeRate: header.exchange_rate ?? null,
      exchangeRateAt: header.exchange_rate_at ?? null,
    });
  }),
);

/* ── Print-view / PDF / Excel (p2-docs) ───────────────────────────────────────
   The final soft-copy Purchase Order: one model from the database (modules/documents),
   rendered as the preview, the PDF and the Excel copy. Previewing needs the view
   right; the PDF and the Excel copy are printable copies and need the print right. */

router.get(
  '/:id/print-view',
  requirePermission('po.view'),
  asyncHandler(async (req, res) => { await sendDocumentHtml(res, 'po', idParam(req)); }),
);

router.get(
  '/:id/pdf',
  requirePermission('po.view', 'po.print'),
  asyncHandler(async (req, res) => { await sendDocumentPdf(req, res, 'po', idParam(req)); }),
);

router.get(
  '/:id/xlsx',
  requirePermission('po.view', 'po.print'),
  asyncHandler(async (req, res) => { await sendDocumentXlsx(req, res, 'po', idParam(req)); }),
);

/* ── Create ─────────────────────────────────────────────────────────────────── */

const sourceSchema = z.object({
  indentLineId: z.coerce.number().int().positive(),
  // Split from the line's quantity by the form: rounded to 4 decimals (domain/quantity-input.ts).
  consumedQty: splitQtySchema('Consumed quantity'),
});

const poLineSchema = z.object({
  /** Present when editing an EXISTING line on an already-issued PO — absent for a new line. */
  id: z.coerce.number().int().positive().optional(),
  itemId: z.coerce.number().int().positive({ message: 'Select an item.' }),
  poQty: lineQtySchema('PO quantity'),
  uomId: z.coerce.number().int().positive().nullable().optional(),
  rate: z.union([z.number(), z.string()]).refine((v) => Number(v) >= 0, 'Rate cannot be negative.'),
  discountPct: z.union([z.number(), z.string()]).default(0)
    .refine((v) => Number(v) >= 0 && Number(v) <= 100, 'Discount must be between 0 and 100.'),
  // GST stays per line, not one PO-wide rate — different items legitimately carry
  // different GST rates (HSN-dependent). Absent or blank = the item's / the default GST
  // (writePoLines); a value given, 0 included, is the line's GST.
  gstPct: z.union([z.number(), z.string()]).nullable().optional()
    .refine((v) => v == null || v === '' || (Number(v) >= 0 && Number(v) <= 100), 'GST must be between 0 and 100.'),
  hsnCode: z.string().trim().regex(/^$|^[0-9]{4,8}$/, 'HSN code must be 4 to 8 digits.').default(''),
  hsnSource: z.enum(['ITEM_MASTER', 'MANUAL']).nullable().optional(),
  gstSource: z.enum(['ITEM_MASTER', 'SUPPORT_MASTER', 'MANUAL']).nullable().optional(),
  itemSpecification: z.string().trim().max(1000).default(''),
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  remarks: z.string().trim().max(500).default(''),
  /** Present for indent-based / consolidated POs; omitted for a direct PO. */
  sources: z.array(sourceSchema).default([]),
  /**
   * URS (migration 148), Direct lines only: the machine (absent = keep the saved one, none for a new line;
   * null = clear) and the line's URS (absent or null = leave it). A line with sources takes the machine its
   * indent lines share and keeps its URS on the indent line: both are ignored for it.
   */
  machineId: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().positive().nullable().optional()),
  urs: ursInputSchema.nullable().optional(),
  /**
   * Owner directive 8-Dec-2026 (migration 150): the line's optional Vendor 1, Vendor 2 and Final Vendor
   * (suppliers of the Supplier master; line-vendors.ts). Absent = keep the saved one (none for a new line);
   * null = clear.
   */
  vendor1SupplierId: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().positive().nullable().optional()),
  vendor2SupplierId: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().positive().nullable().optional()),
  finalVendorSupplierId: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().positive().nullable().optional()),
});

// A PO-level charge is entered as EITHER a percentage of the line subtotal OR a
// fixed amount — `mode` is the source of truth; the other side is always
// DERIVED (never stored), computed identically here and in v_po_header_balance
// (008_po_charges.sql) and mirrored for live preview in
// frontend/src/lib/poCalc.ts. See that migration's header comment for the full
// calculation sequence.
const chargeSchema = z.object({
  mode: z.enum(['PERCENTAGE', 'AMOUNT']).default('PERCENTAGE'),
  value: z.union([z.number(), z.string()]).default(0)
    .refine((v) => Number(v) >= 0, 'Must be zero or greater.'),
});

const poSchema = z.object({
  poDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  // Owner rule (2026-12-01 evening): a PO's type is its indents' Indent Type, derived on the
  // server (sourceIndentType). poTypeId is still accepted from older clients and ignored.
  poTypeId: z.coerce.number().int().positive().nullable().optional(),
  /** A Direct PO only: its Indent Type (one of Item Master column L). Ignored for an indent-based PO. */
  indentTypeId: z.coerce.number().int().positive().nullable().optional(),
  supplierId: z.coerce.number().int().positive({ message: 'Select a supplier.' }),
  currencyCode: z.string().trim().max(10).optional(),
  paymentTerms: z.string().trim().max(100).optional(),
  // Mandatory Primary Expected Delivery Date
  deliveryDate: z.string({ required_error: 'Primary Expected Delivery Date is required.' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'Primary Expected Delivery Date is required (YYYY-MM-DD).'),
  // Optional Additional Expected Delivery Date
  additionalExpectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid Additional Expected Date (YYYY-MM-DD).').nullable().optional(),
  deliveryAddress: z.string().trim().max(500).default(''),
  quotationNo: z.string().trim().max(60).nullable().optional(),
  quotationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid Quotation Date (YYYY-MM-DD).').nullable().optional(),
  remarks: z.string().trim().max(1000).default(''),
  /** Requested By (the shared RequesterSelect); absent on update keeps the stored value. */
  requesterUserId: z.coerce.number().int().positive().nullable().optional(),
  lines: z.array(poLineSchema).min(1, 'Add at least one purchase order line.'),
  discount: chargeSchema.default({ mode: 'PERCENTAGE', value: 0 }),
  freight: chargeSchema.default({ mode: 'PERCENTAGE', value: 0 }),
  packing: chargeSchema.default({ mode: 'PERCENTAGE', value: 0 }),
  insurance: chargeSchema.default({ mode: 'PERCENTAGE', value: 0 }),
  // Separate GST % for each charge (default 18%, editable)
  freightGstPct: z.union([z.number(), z.string()]).default(18)
    .refine((v) => Number(v) >= 0 && Number(v) <= 100, 'Freight GST % must be between 0 and 100.'),
  packingGstPct: z.union([z.number(), z.string()]).default(18)
    .refine((v) => Number(v) >= 0 && Number(v) <= 100, 'Packing GST % must be between 0 and 100.'),
  insuranceGstPct: z.union([z.number(), z.string()]).default(18)
    .refine((v) => Number(v) >= 0 && Number(v) <= 100, 'Insurance GST % must be between 0 and 100.'),
  /** When true the PO is issued (status OPEN) immediately after saving. */
  issue: z.boolean().default(false),
  /** PUT: the updated_at the edit form was filled from (domain/edit-version.ts). */
  expectedUpdatedAt: expectedUpdatedAtSchema,
  /**
   * The PO's Terms & Conditions in print order (modules/terms/po-terms.ts). Absent: a new PO takes
   * its supplier's terms and the defaults, an edited draft keeps its own. payment_terms is derived
   * from the Payment Terms rows; the paymentTerms field above still replaces them when terms is absent.
   */
  terms: poTermsListSchema.optional(),
  /**
   * Owner rule 3-Dec-2026: a line drawing more than its indent line still has pending is saved
   * only with excessConfirmed: true and the reason (po.allow_over_order ON); otherwise 409
   * EXCESS_CONFIRMATION_REQUIRED names every such line. The quantity is never changed.
   */
  excessConfirmed: z.boolean().optional(),
  excessReason: z.string().trim().max(500).nullable().optional(),
  /** PUT of an issued order (an amendment, owner 5-Dec-2026, po.adjust): why it is amended (required, recorded). */
  amendReason: z.string().trim().max(1000).nullable().optional(),
  /** The amendment changes the rate, discount or GST of a line with goods received, and the user confirmed it. */
  confirmReceivedValueChange: z.boolean().optional(),
});

type PoBody = z.infer<typeof poSchema>;

/** The excess check of one PO save: the switch and the request's confirmation. */
interface PoExcessContext {
  allowed: boolean;
  gate: ExcessGate;
  /** PUT: what this PO drew from each indent line before the edit. Drawing no more than that is no new excess. */
  priorDraw?: Map<number, ReturnType<typeof dec>>;
  /**
   * PUT of an issued order (an amendment, owner 5-Dec-2026): a draw no larger than before is kept even
   * when its indent line was closed since, and saved lines keep their numbers (line_no of each saved line
   * id; new lines are numbered from `next` on). A draft is renumbered in the order sent, as before.
   */
  amendment?: { savedLineNo: Map<number, number>; next: number };
}

async function poExcessContext(tx: Parameters<typeof txQuery>[0], body: PoBody): Promise<PoExcessContext> {
  return { allowed: await excessAllowed(tx, OVER_ORDER_SETTING), gate: new ExcessGate('PO', body) };
}

/** The audit trail's record of a confirmed excess: the lines, the reason and who confirmed it. */
function excessAudit(rec: ExcessRecord | null, req: Parameters<typeof actorFrom>[0]): { after: Record<string, unknown>; message?: string } {
  if (!rec) return { after: {} };
  const actor = actorFrom(req);
  return {
    after: { excess: { ...rec, confirmedBy: { userId: actor.userId ?? null, name: actor.name ?? null } } },
    message: `Excess quantity confirmed (${rec.lines.length} line(s)): ${rec.reason}`,
  };
}

/** "A", "A and B", "A, B and C". */
const joinAnd = (words: string[]): string =>
  words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;

/**
 * One supplier per purchase order (the owner's rule B, 2026-10-18). A PO has one
 * supplier, so lines whose indents name DIFFERENT suppliers may not go on one PO: the
 * supplier one indent names would be overruled without a word. Checked before any line
 * is written, on create and on edit; the refusal rolls the whole save back and names
 * every supplier with its indents, so the user can make one PO per supplier.
 *
 * Today's behaviour is kept where no rule says otherwise: an indent that names no
 * supplier joins any PO, and a PO may go to another supplier than the one its indents
 * name (the indent form calls it the suggested supplier). Production's indents name no
 * supplier at all (the 2026-10-17 backup: 0 of 1,814), so no existing order is affected.
 */
async function assertOneNamedSupplier(
  tx: Parameters<typeof txQuery>[0],
  lines: PoBody['lines'],
): Promise<void> {
  const indentLineIds = [...new Set(lines.flatMap((l) => l.sources.map((s) => s.indentLineId)))];
  if (indentLineIds.length === 0) return;
  const named = await txQuery<{ supplier_id: number; supplier_name: string; indent_no: string }>(
    tx,
    `SELECT DISTINCT ih.suggested_supplier_id AS supplier_id, s.supplier_name, ih.indent_no
       FROM purchase_indent_lines il
       JOIN purchase_indent_headers ih ON ih.id = il.indent_id
       JOIN suppliers s ON s.id = ih.suggested_supplier_id
      WHERE il.id = ANY($1)
      ORDER BY s.supplier_name, ih.indent_no`,
    [indentLineIds],
  );
  const bySupplier = new Map<number, { supplierId: number; supplierName: string; indentNos: string[] }>();
  for (const row of named) {
    const id = Number(row.supplier_id);
    const entry = bySupplier.get(id) ?? bySupplier.set(id, { supplierId: id, supplierName: row.supplier_name, indentNos: [] }).get(id)!;
    entry.indentNos.push(row.indent_no);
  }
  if (bySupplier.size <= 1) return;
  const suppliers = [...bySupplier.values()];
  throw BusinessRuleError(
    `One purchase order can have only one supplier, but the indents you chose name ${suppliers.length} different suppliers: ` +
    `${joinAnd(suppliers.map((s) => `${s.supplierName} (${s.indentNos.join(', ')})`))}. Nothing was saved. ` +
    'Keep only one supplier\'s items on this purchase order, and make a separate purchase order for the others.',
    { rule: 'ONE_SUPPLIER_PER_PO', suppliers },
  );
}

/**
 * Owner rule (2026-12-01 evening): a PO's type IS the Indent Type of the indents it is raised
 * from (Item Master column L), stored once in purchase_order_headers.indent_type_id — there is no
 * separate PO Type any more (po_type_id is legacy, NULL for new ERP POs).
 *
 * Directive 2-Dec-2026 (numbering by Indent Type): a PO from indents is numbered in its indents'
 * SERIES — the indent number's (ZI/RM/0156 -> Z/RM/...), which is authoritative because historical
 * indents carry legacy type values; else the indent's Indent Type's; else its item's column-L type's
 * (domain/numbering.ts indentLineSeries). As with one supplier per PO, indents of different series
 * may not share a PO: refused before anything is written, naming each series with its types and
 * indents (mixedIndentSeries). Two indents of ONE series with different (legacy) types are not
 * refused. An indent of no series joins any PO.
 */
const sourceLineIdsOf = (lines: PoBody['lines']) => [...new Set(lines.flatMap((l) => l.sources.map((s) => s.indentLineId)))];

/** "PM series (Packing Material Purchase Indent)". */
const seriesLabel = (g: SeriesGroup) => `${g.series} series${g.typeNames.length > 0 ? ` (${g.typeNames.join(' / ')})` : ''}`;

/** 422 PO_MIXED_INDENT_TYPES: indents of several numbering series on one purchase order. */
function mixedIndentSeries(groups: readonly SeriesGroup[]): Error {
  return BusinessRuleError(
    `One purchase order is numbered in one Indent Type series, but the indents you chose belong to ${groups.length} different series: ` +
    `${joinAnd(groups.map(describeSeriesGroup))}. Nothing was saved. ` +
    'Keep only one series\' items on this purchase order, and make a separate purchase order for the others.',
    { rule: 'PO_MIXED_INDENT_TYPES', series: groups },
  );
}

/** A Direct PO's own Indent Type: one of Item Master column L. */
async function assertDirectPoIndentType(tx: Parameters<typeof txQuery>[0], indentTypeId: number): Promise<void> {
  const row = await txQueryOne<{ name: string }>(
    tx, "SELECT name FROM lookups WHERE id = $1 AND category = 'INDENT_TYPE' AND deleted_at IS NULL", [indentTypeId],
  );
  if (row && await isItemMasterIndentType(tx, indentTypeId)) return;
  const message = `${row ? `"${row.name}" is not` : 'That is not'} an Indent Type of Item Master column L. Choose one of the Indent Types listed.`;
  throw ValidationError(message, [{ field: 'indentTypeId', message }]);
}

/**
 * Writes PO lines and their source references, validating every indent draw under
 * a row lock. Shared by create and update so the rules cannot diverge.
 *
 * `savedLines` is only non-empty when editing a PO that already has lines
 * (it may have GRN history): `grn_lines.po_line_id` is `ON DELETE RESTRICT`, so an
 * existing line that has ANY posted receipt against it can never be deleted
 * and reinserted as a fresh row — it must be UPDATED in place (same id), and
 * its quantity can never drop below what has already been received. A line
 * whose `id` is present in `savedLines` is matched to that existing
 * row; every other submitted line is a plain INSERT (new line). The caller
 * (PUT /:id) is responsible for first deleting whichever existing rows are
 * safe to remove (not resubmitted AND zero received) before calling this.
 */
async function writePoLines(
  tx: Parameters<typeof txQuery>[0],
  poId: number,
  lines: PoBody['lines'],
  savedLines: Map<number, { receivedQty: string; itemId: number; machine?: SavedPoLineMachine | null; vendors: LineVendors }>,
  excess: PoExcessContext,
  ursCtx: { scope: MachineScope; actor: AuditActor },
): Promise<{ touchedIndents: Set<number>; totalAmount: string; excess: ExcessRecord | null; lineIds: number[] }> {
  await assertOneNamedSupplier(tx, lines);
  const itemIds = [...new Set(lines.map((l) => l.itemId))];
  const items = await txQuery<{
    id: number; item_code: string; item_description: string; uom_id: number | null;
    item_specification: string; is_active: boolean; hsn_code: string | null; gst_rate: string | null;
  }>(tx, 'SELECT * FROM items WHERE id = ANY($1) AND deleted_at IS NULL', [itemIds]);
  const itemMap = new Map(items.map((i) => [Number(i.id), i]));
  const defaultGstPct = await getDefaultGstPct(tx);

  const missing = itemIds.filter((i) => !itemMap.has(i));
  if (missing.length > 0) {
    throw ValidationError('One or more selected items no longer exist.', [
      { field: 'lines', message: `Unknown item id(s): ${missing.join(', ')}.` },
    ]);
  }
  const inactive = items.filter((i) => !i.is_active).map((i) => i.item_code);
  if (inactive.length > 0) {
    throw BusinessRuleError(`These items are inactive and cannot be ordered: ${inactive.join(', ')}.`);
  }
  // Whole-number units take whole quantities when ordered (domain/quantity-input.ts, lines F15).
  const units = await itemUnitCodes(tx, itemIds);
  assertWholeUnitQuantities(lines.map((l, i) => ({
    field: `lines.${i}.poQty`, lineNo: i + 1, itemCode: itemMap.get(l.itemId)!.item_code, qty: l.poQty, unitCode: units.get(l.itemId),
  })));

  const touchedIndents = new Set<number>();
  let total = dec(0);
  // Owner rule 3-Dec-2026: what this save draws from each indent line, and the draws above Pending PO Qty.
  const newDraw = new Map<number, ReturnType<typeof dec>>();
  const overDraws: { lineNo: number; balance: IndentLineBalance; over: QtyExcess }[] = [];
  let unchangedExcess = false;

  // Migration 148: each line's machine, checked before anything is written. A Direct line takes the one
  // sent (a saved line keeps its own when none is sent); a line with sources the one its indent lines share.
  const machines: Awaited<ReturnType<typeof machineForLine>>[] = [];
  for (const [i, line] of lines.entries()) {
    if (line.sources.length > 0) {
      machines.push(await sharedSourceMachine(tx, line.sources.map((s) => Number(s.indentLineId))));
    } else {
      const saved = line.id != null ? savedLines.get(line.id) : undefined;
      machines.push(await machineForLine(tx, line.machineId, ursCtx.scope, `lines.${i}.machineId`, saved?.machine ?? null));
    }
  }
  // Migration 150: each line's optional Vendor 1 / Vendor 2 / Final Vendor, checked before anything is written.
  const vendors = await resolveLineVendors(tx, lines, (i) => {
    const id = lines[i]?.id;
    return id != null ? savedLines.get(id)?.vendors ?? null : null;
  });
  const lineIds: number[] = [];

  let nextAmendLineNo = excess.amendment?.next ?? 0;
  for (const [i, line] of lines.entries()) {
    const item = itemMap.get(line.itemId)!;
    const poQty = toQty(line.poQty);
    // An amendment keeps each saved line's number (GRNs, prints and the sheet refer to it); a new line
    // goes after the highest. A draft is numbered in the order sent.
    const lineNo = excess.amendment
      ? (line.id != null && excess.amendment.savedLineNo.has(Number(line.id))
        ? excess.amendment.savedLineNo.get(Number(line.id))!
        : (nextAmendLineNo += 1))
      : i + 1;

    // Traceability invariant: when a line declares sources, the quantities must
    // reconcile exactly — otherwise "where did this quantity come from?" has no
    // honest answer (SRS §11.3). Compared, and stored, as the register's 4-decimal
    // values: a float-split 1.700000000000001 is the 1.7000 it stands for (lines F7).
    if (line.sources.length > 0) {
      const sourceTotal = line.sources.reduce((acc, s) => acc.plus(dec(toQty(s.consumedQty))), dec(0));
      if (!sourceTotal.equals(dec(poQty))) {
        throw BusinessRuleError(
          `Line ${i + 1} (${item.item_code}): the quantities drawn from indents total ` +
          `${toQty(sourceTotal)} but the PO quantity is ${poQty}. They must match exactly ` +
          `so every ordered unit is traceable to its source.`,
          { lineNo: i + 1, itemCode: item.item_code, poQty, sourceTotal: toQty(sourceTotal) },
        );
      }
    }

    const saved = line.id != null ? savedLines.get(line.id) : undefined;
    const existingReceived = saved?.receivedQty;
    const isUpdate = saved != null;

    // A saved line's item is fixed: its receipts, indent sources and history belong to that item.
    // The edit used to rewrite item_id in place, receipts included (lines F11).
    if (saved && Number(saved.itemId) !== Number(line.itemId)) {
      throw BusinessRuleError(
        `Line ${i + 1}: the item of a saved purchase order line cannot be changed (it is now ${item.item_code}). ` +
        'Remove the line and add the other item as a new line.',
        { lineNo: i + 1, rule: 'PO_LINE_ITEM_FIXED' },
      );
    }

    if (isUpdate && dec(poQty).lessThan(dec(existingReceived))) {
      throw BusinessRuleError(
        `Line ${i + 1} (${item.item_code}): quantity cannot be reduced to ${poQty} — ` +
        `${toQty(existingReceived)} has already been received against this line. ` +
        `Cancel the relevant GRN first if that receipt was a mistake.`,
        { lineNo: i + 1, itemCode: item.item_code, poQty, receivedQty: toQty(existingReceived) },
      );
    }

    let lineRemarks = (line.remarks || '').trim();
    if (!lineRemarks && line.sources.length > 0) {
      const sourceLineIds = line.sources.map((s) => s.indentLineId);
      const indentRemarksRows = await txQuery<{ remarks: string }>(
        tx,
        "SELECT remarks FROM purchase_indent_lines WHERE id = ANY($1) AND remarks IS NOT NULL AND trim(remarks) <> ''",
        [sourceLineIds],
      );
      if (indentRemarksRows.length > 0) {
        lineRemarks = indentRemarksRows.map((r) => r.remarks.trim()).filter(Boolean).join('; ');
      }
    }

    // Resolve line HSN and source (WP-PO)
    let lineHsn = (line.hsnCode || '').trim();
    let lineHsnSource: 'ITEM_MASTER' | 'MANUAL' | null = line.hsnSource ?? null;
    if (lineHsn) {
      lineHsnSource = lineHsnSource ?? 'MANUAL';
    } else if (item.hsn_code && /^[0-9]{4,8}$/.test(item.hsn_code.trim())) {
      lineHsn = item.hsn_code.trim();
      lineHsnSource = 'ITEM_MASTER';
    } else {
      lineHsn = '';
      lineHsnSource = null;
    }

    // Resolve line GST % and source (WP-PO). A GST % the line carries is the line's, 0 included:
    // a 0% (exempt) line used to be saved at the item's / the default 18%, so the saved total
    // differed from the one the buyer confirmed. Only an absent or blank GST takes the default.
    let lineGstPct = line.gstPct != null && line.gstPct !== '' ? Number(line.gstPct) : 0;
    let lineGstSource: 'ITEM_MASTER' | 'SUPPORT_MASTER' | 'MANUAL' | null = line.gstSource ?? null;
    if (line.gstPct != null && line.gstPct !== '') {
      lineGstSource = lineGstSource ?? 'MANUAL';
    } else if (item.gst_rate != null && Number(item.gst_rate) > 0) {
      lineGstPct = Number(item.gst_rate);
      lineGstSource = 'ITEM_MASTER';
    } else {
      lineGstPct = defaultGstPct;
      lineGstSource = 'SUPPORT_MASTER';
    }

    const inserted = isUpdate
      ? await txQueryOne<{ id: number; amount: string }>(
          tx,
          `UPDATE purchase_order_lines
              SET line_no = $2, item_id = $3, item_code = $4, item_description = $5, po_qty = $6,
                  uom_id = $7, rate = $8, discount_pct = $9, gst_pct = $10, item_specification = $11,
                  delivery_date = $12, remarks = $13, hsn_code = $14, hsn_source = $15, gst_source = $16,
                  machine_id = $18, machine_no = $19, machine_department_id = $20,
                  vendor1_supplier_id = $21, vendor2_supplier_id = $22, final_vendor_supplier_id = $23
            WHERE id = $17 AND po_id = $1
            RETURNING id, amount`,
          [
            poId, lineNo, item.id, item.item_code, item.item_description, poQty,
            line.uomId ?? item.uom_id, toRate(line.rate), toRate(line.discountPct),
            toNumeric(lineGstPct, 2),
            line.itemSpecification || item.item_specification,
            line.deliveryDate ?? null, lineRemarks,
            lineHsn, lineHsnSource, lineGstSource,
            line.id,
            ...machineParams(machines[i] ?? null),
            ...vendorParams(vendors[i]),
          ],
        )
      : await txQueryOne<{ id: number; amount: string }>(
          tx,
          `INSERT INTO purchase_order_lines
             (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id,
              rate, discount_pct, gst_pct, item_specification, delivery_date, remarks,
              hsn_code, hsn_source, gst_source, machine_id, machine_no, machine_department_id,
              vendor1_supplier_id, vendor2_supplier_id, final_vendor_supplier_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
           RETURNING id, amount`,
          [
            poId, lineNo, item.id, item.item_code, item.item_description, poQty,
            line.uomId ?? item.uom_id, toRate(line.rate), toRate(line.discountPct),
            toNumeric(lineGstPct, 2),
            line.itemSpecification || item.item_specification,
            line.deliveryDate ?? null, lineRemarks,
            lineHsn, lineHsnSource, lineGstSource,
            ...machineParams(machines[i] ?? null),
            ...vendorParams(vendors[i]),
          ],
        );
    if (!inserted) throw new Error(`Failed to ${isUpdate ? 'update' : 'insert'} purchase order line.`);
    total = total.plus(dec(inserted.amount));
    lineIds[i] = Number(inserted.id);

    for (const source of line.sources) {
      // Lock the indent line, re-read its balance INSIDE the lock, then validate.
      const balance = await lockIndentLineBalance(tx, source.indentLineId);

      if (Number(balance.item_id) !== line.itemId) {
        throw BusinessRuleError(
          `Line ${i + 1}: indent ${balance.indent_no} line ${balance.line_no} is for ` +
          `${balance.item_code}, which does not match the ordered item ${item.item_code}.`,
        );
      }
      const lineId = Number(source.indentLineId);
      const drawnSoFar = (newDraw.get(lineId) ?? dec(0)).plus(dec(toQty(source.consumedQty)));
      // An amendment drawing no more from the line than the order already did keeps that draw even if
      // the line (or its indent) was closed since (owner 5-Dec-2026).
      const keptDraw = excess.amendment != null && excess.priorDraw != null
        && drawnSoFar.lessThanOrEqualTo(excess.priorDraw.get(lineId) ?? dec(0));
      const over = assertIndentDrawAllowed(balance, toQty(source.consumedQty), { allowExcess: excess.allowed, keptDraw });
      newDraw.set(lineId, drawnSoFar);
      if (over) {
        // An edit that draws no more from the line than the order already did is no new excess
        // (an excess confirmed earlier, or one the sheet brought): it is kept without asking again.
        if (excess.priorDraw && newDraw.get(lineId)!.lessThanOrEqualTo(excess.priorDraw.get(lineId) ?? dec(0))) unchangedExcess = true;
        else overDraws.push({ lineNo: i + 1, balance, over });
      }

      await tx.query(
        `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
         VALUES ($1,$2,$3,$4)`,
        [inserted.id, source.indentLineId, balance.indent_id, toQty(source.consumedQty)],
      );
      touchedIndents.add(Number(balance.indent_id));
    }
  }

  if (overDraws.length > 0) {
    const fy = await financialYearsOf(tx, 'purchase_indent_headers', overDraws.map((d) => Number(d.balance.indent_id)));
    const excessLines: ExcessLine[] = overDraws.map(({ lineNo, balance: b, over }) => {
      const year = fy.get(Number(b.indent_id)) || null;
      const approved = toQty(b.approved_qty ?? b.indent_qty);
      return {
        line: lineNo, itemCode: b.item_code, docNo: b.indent_no, financialYear: year,
        referenceQty: approved, alreadyQty: toQty(b.ordered_qty), requestedQty: over.requestedQty, excessQty: over.excessQty,
        key: `${lineNo}:${b.indent_line_id}`,
        text: `Line ${lineNo} (${b.item_code}): ${toQty(over.requestedQty)} ordered against indent ${b.indent_no}` +
          `${year ? ` (FY ${year})` : ''} line ${b.line_no}, but only ${toQty(over.pendingQty)} remains eligible ` +
          `(approved ${approved} − already ordered ${toQty(b.ordered_qty)}): ${toQty(over.excessQty)} in excess.`,
      };
    });
    await excess.gate.check(tx, excessLines);
  }
  // The database backstop (migration 121) lets a kept excess through only in a transaction that says so.
  if (unchangedExcess) await excess.gate.allowKept(tx);

  await assertDocumentTotalsFit(tx, 'po', poId);

  // Migration 148: the URS of Direct lines, saved with the order (a line with sources keeps its URS on the
  // indent line), then every URS of the order takes its line's item and machine again.
  for (const [i, line] of lines.entries()) {
    if (line.sources.length > 0 || line.urs == null) continue;
    await upsertPoLineUrs(tx, lineIds[i]!, { input: line.urs, actor: ursCtx.actor, scope: ursCtx.scope, fieldPrefix: `lines.${i}.urs.` });
  }
  await refreshUrsFromLines(tx, { poId });
  return { touchedIndents, totalAmount: total.toFixed(2), excess: excess.gate.record(), lineIds };
}

/** The machine columns a saved PO line holds. */
interface SavedPoLineMachine {
  machine_id: number | string | null; machine_no: string | null; machine_department_id: number | string | null;
}

/**
 * The machine of a PO line drawn from indent lines (migration 148): the one machine all of them are for,
 * else none (lines of different machines, or one without a machine).
 */
async function sharedSourceMachine(
  tx: Parameters<typeof txQuery>[0], indentLineIds: readonly number[],
): Promise<{ id: number; machineNo: string; departmentId: number | null } | null> {
  const rows = await txQuery<{ machine_id: string | null; machine_no: string | null; machine_department_id: string | null }>(
    tx,
    'SELECT machine_id, machine_no, machine_department_id FROM purchase_indent_lines WHERE id = ANY($1::bigint[]) ORDER BY id',
    [[...new Set(indentLineIds)]],
  );
  if (rows.length === 0 || rows.some((r) => r.machine_id == null)) return null;
  if (new Set(rows.map((r) => Number(r.machine_id))).size !== 1) return null;
  const r = rows[0]!;
  return {
    id: Number(r.machine_id), machineNo: r.machine_no ?? '',
    departmentId: r.machine_department_id == null ? null : Number(r.machine_department_id),
  };
}

/**
 * The issue rule (setting urs.required_for_new_items): a Direct line whose item is new needs its URS before
 * the order is issued. With `lineIds` (the form's save) the issue field is `lines.<i>.urs`; else `urs`.
 */
async function assertPoUrsComplete(
  tx: Parameters<typeof txQuery>[0], poId: number, poNo: string, lineIds?: readonly number[],
): Promise<void> {
  const missing = await poLinesMissingUrs(tx, poId);
  if (missing.length === 0) return;
  const indexOf = new Map((lineIds ?? []).map((lid, i) => [Number(lid), i]));
  assertNoMissingUrs(missing, `Purchase order ${poNo}`, 'issued',
    lineIds ? (m) => `lines.${indexOf.get(m.lineId) ?? m.index}.urs` : () => 'urs');
}

/**
 * Issuing a purchase order is the approval step, whichever door it comes
 * through. `POST /:id/issue` has always required `po.approve`; saving with
 * "issue now" did not, so anyone who could create a PO could also issue it and
 * skip the approver entirely.
 */
function assertMayIssue(req: Parameters<typeof hasPermission>[0]): void {
  if (!hasPermission(req, 'po.approve')) {
    throw AuthorizationError(
      'You can save this purchase order as a draft, but issuing it needs the approval right (po.approve). ' +
      'Save it as a draft and ask a person who can issue purchase orders to issue it.',
    );
  }
}

router.post(
  '/',
  requirePermission('po.create'),
  idempotent(),
  validateBody(poSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as PoBody;
    const userId = req.user!.id;
    if (body.issue) assertMayIssue(req);
    const when = body.poDate ? new Date(`${body.poDate}T00:00:00`) : new Date();
    const poDateStr = body.poDate ?? dateStamp(when);

    if (body.deliveryDate < poDateStr) {
      throw ValidationError('Primary Expected Delivery Date must be on or after the PO date.', [
        { field: 'deliveryDate', message: 'Primary Expected Delivery Date must be on or after the PO date.' },
      ]);
    }
    if (body.additionalExpectedDate && body.additionalExpectedDate < poDateStr) {
      throw ValidationError('Additional Expected Delivery Date must be on or after the PO date.', [
        { field: 'additionalExpectedDate', message: 'Additional Expected Delivery Date must be on or after the PO date.' },
      ]);
    }

    const hasSources = body.lines.some((l) => l.sources.length > 0);

    const id = await withTransaction(async (tx) => {
      const supplier = await assertSupplierUsable(tx, body.supplierId, 'for a purchase order');
      // Migration 150: the order currency (the form's, else the supplier's, else INR) and, for a foreign
      // currency, the admin's current rate, which the PO keeps (a later rate change applies to later POs).
      const orderCurrency = await newOrderCurrency(tx, body.currencyCode, supplier.currency_code);
      const company = await loadCompanySettings(tx);
      const taxRes = resolvePoTaxType(supplier.gst_no, company.gstNo);

      // The PO's type is its indents' Indent Type, inherited automatically (a Direct PO names one);
      // numbered in its indents' series (directive 2-Dec-2026: the indent NUMBER's series first, see
      // the note above mixedIndentSeries). No PO Type is stored.
      const sources = await indentLineSeries(tx, sourceLineIdsOf(body.lines));
      const seriesGroups = groupBySeries(sources);
      if (seriesGroups.length > 1) throw mixedIndentSeries(seriesGroups);
      let indentTypeId = hasSources ? inheritedTypeId(sources, seriesGroups[0]?.series ?? null) : null;
      if (!hasSources && body.indentTypeId) {
        await assertDirectPoIndentType(tx, body.indentTypeId);
        indentTypeId = body.indentTypeId;
      } else if (!hasSources && !body.indentTypeId) {
        const itemTypeRows = await txQuery<{ indent_type_id: number | null }>(
          tx,
          'SELECT DISTINCT indent_type_id FROM items WHERE id = ANY($1) AND indent_type_id IS NOT NULL',
          [body.lines.map((l) => l.itemId)],
        );
        if (itemTypeRows.length === 1 && itemTypeRows[0]!.indent_type_id != null) {
          indentTypeId = Number(itemTypeRows[0]!.indent_type_id);
        }
      }

      // Terms & Conditions (078, owner 2026-12-01): the supplier's own terms, else the defaults, type
      // by type; only po_terms.edit may make them differ. payment_terms is their Payment Terms rows.
      const termRows = await planNewPoTerms(tx, {
        supplierId: body.supplierId, terms: body.terms, paymentTerms: body.paymentTerms, mayEdit: hasPermission(req, 'po_terms.edit'),
      });

      // The indents' series; else (a Direct PO, or indents of no series) the PO's Indent Type's,
      // else its items' column-L type's, else SS.
      const poToken = seriesGroups[0]?.series ?? await resolveCategoryTokenForDocument(tx, {
        typeId: indentTypeId,
        itemIds: body.lines.map((l) => l.itemId),
      });
      const poNo = await nextDocumentNumber(tx, 'PO', when, {
        prefix: CATEGORY_PREFIXES.PO[poToken],
      });
      const status: PoStatus = body.issue ? 'OPEN' : 'DRAFT';

      const header = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO purchase_order_headers
           (po_no, po_date, po_time, indent_type_id, supplier_id, currency_code, payment_terms,
            delivery_date, delivery_address, remarks, source_mode, status,
            issued_at, issued_by, created_by, updated_by,
            discount_mode, discount_value, freight_mode, freight_value,
            packing_mode, packing_value, insurance_mode, insurance_value,
            additional_expected_date, freight_gst_pct, packing_gst_pct, insurance_gst_pct,
            tax_type, supplier_state_code, place_of_supply_state_code, quotation_no, quotation_date, terms_revision,
            exchange_rate, exchange_rate_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,0,
                 $33::numeric, CASE WHEN $33::numeric IS NULL THEN NULL ELSE now() END)
         RETURNING id`,
        [
          poNo, dateStamp(when), timeStamp(), indentTypeId, body.supplierId,
          // Commercial terms default from the supplier master (auto-population, SRS §2).
          orderCurrency.currencyCode,
          paymentTermsText(termRows),
          body.deliveryDate, body.deliveryAddress, body.remarks,
          hasSources ? 'INDENT' : 'DIRECT', status,
          body.issue ? new Date().toISOString() : null, body.issue ? userId : null,
          userId,
          body.discount.mode, toNumeric(body.discount.value, 4),
          body.freight.mode, toNumeric(body.freight.value, 4),
          body.packing.mode, toNumeric(body.packing.value, 4),
          body.insurance.mode, toNumeric(body.insurance.value, 4),
          body.additionalExpectedDate ?? null,
          toNumeric(body.freightGstPct, 2),
          toNumeric(body.packingGstPct, 2),
          toNumeric(body.insuranceGstPct, 2),
          taxRes.taxType, taxRes.supplierStateCode, taxRes.placeOfSupplyStateCode,
          body.quotationNo?.trim() || null, body.quotationDate ?? null,
          orderCurrency.exchangeRate,
        ],
      );
      if (!header) throw new Error('Failed to create purchase order header.');
      await saveNewPoTerms(tx, header.id, termRows, body.issue, termsActor(req));

      const requester = await resolveRequester(tx, body.requesterUserId);
      if (requester) {
        await tx.query('UPDATE purchase_order_headers SET requester_user_id = $2, requester_name = $3 WHERE id = $1', [header.id, requester.id, requester.name]);
      }

      const ursCtx = { scope: await machineScope(tx, req.user!), actor: actorFrom(req) };
      const { touchedIndents, totalAmount, excess, lineIds } = await writePoLines(tx, header.id, body.lines, new Map(), await poExcessContext(tx, body), ursCtx);
      // Migration 148: a Direct line with a new item needs its URS before the order is issued.
      if (body.issue) await assertPoUrsComplete(tx, header.id, poNo, lineIds);
      const excessLog = excessAudit(excess, req);

      // An indent that is now fully ordered stops appearing in the "awaiting PO" list.
      for (const indentId of touchedIndents) await recomputeIndentClosure(tx, indentId);

      await auditIn(tx, {
        actor: actorFrom(req), action: body.issue ? 'ISSUE' : 'CREATE',
        entity: 'purchase_order', entityId: header.id, entityLabel: poNo,
        after: {
          poNo, status, supplier: supplier.supplier_name, totalAmount,
          lineCount: body.lines.length, sourceMode: hasSources ? 'INDENT' : 'DIRECT',
          sourceIndentCount: touchedIndents.size, terms: termRows.map(termSummary), ...excessLog.after,
          ...(orderCurrency.exchangeRate != null
            ? { currencyCode: orderCurrency.currencyCode, exchangeRate: orderCurrency.exchangeRate } : {}),
        },
        ...(excessLog.message ? { message: excessLog.message } : {}),
      });

      await upsertVendorSelectionForPo(tx, header.id, userId);

      return header.id;
    });

    kickVendorSelectionWriteback();
    sendCreated(res, await queryOne('SELECT * FROM purchase_order_headers WHERE id = $1', [id]));
  }),
);

/* ── Update: a draft (po.edit), or an amendment of an issued order (po.adjust) ── */

/**
 * Owner 5-Dec-2026 (Part 2, "allow editing after approval"): a DRAFT is edited with po.edit; an issued
 * order (OPEN, PARTIALLY_RECEIVED or COMPLETED) is AMENDED, which needs po.adjust and a reason
 * (modules/purchase-order/amend.ts). SHORT_CLOSED (reopen it first) and CANCELLED stay locked.
 * Returns whether the save is an amendment.
 */
function assertPoSaveAllowed(req: Request, status: PoStatus, poNo: string, body: PoBody): boolean {
  if (status === 'DRAFT') {
    if (!hasPermission(req, 'po.edit')) {
      throw AuthorizationError(`Purchase order ${poNo} is a draft: editing it needs the PO edit right.`);
    }
    return false;
  }
  if (status !== 'COMPLETED') {
    // An issued order stays editable with the PO edit right, as before; the change is still recorded as an amendment.
    assertPoEditable(status, poNo);
  } else if (!hasPermission(req, 'po.adjust')) {
    throw AuthorizationError(
      `Purchase order ${poNo} is ${statusLabel(status).toLowerCase()}: changing it is an amendment, which needs the right "Amend an issued purchase order" (po.adjust).`,
    );
  }
  // A reason is required to reopen a COMPLETED order; on any other issued order it is optional, and checked when given.
  if (status === 'COMPLETED' || String(body.amendReason ?? '').trim() !== '') {
    const problem = amendReasonProblem(body.amendReason);
    if (problem) throw ValidationError(problem, [{ field: 'amendReason', message: problem }]);
  }
  return true;
}

router.put(
  '/:id',
  requireAnyPermission('po.edit', 'po.adjust'),
  validateBody(poSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as PoBody;
    const userId = req.user!.id;

    const before = await queryOne<{ po_no: string; status: PoStatus; supplier_id: number; po_date: string; financial_year: string; created_by: number | null }>(
      'SELECT po_no, status, supplier_id, po_date, financial_year, created_by FROM purchase_order_headers WHERE id = $1', [id],
    );
    if (!before) throw NotFoundError('Purchase order');
    assertPoSaveAllowed(req, before.status, before.po_no, body);

    // The edit form's PO date is saved (it was validated against, then silently dropped).
    const poDateStr = body.poDate ?? toDateOnly(before.po_date);
    // The number belongs to its financial year's register (migration 120, chk_po_fy): a readable 422
    // instead of the constraint error when the date is moved across 1 April.
    assertDateInFinancialYear(poDateStr, before.financial_year, 'PO', 'poDate');
    if (body.deliveryDate && body.deliveryDate < poDateStr) {
      throw ValidationError('Primary Expected Delivery Date must be on or after the PO date.', [
        { field: 'deliveryDate', message: 'Primary Expected Delivery Date must be on or after the PO date.' },
      ]);
    }
    if (body.additionalExpectedDate && body.additionalExpectedDate < poDateStr) {
      throw ValidationError('Additional Expected Delivery Date must be on or after the PO date.', [
        { field: 'additionalExpectedDate', message: 'Additional Expected Delivery Date must be on or after the PO date.' },
      ]);
    }

    const issuing = body.issue && before.status === 'DRAFT';
    if (issuing) assertMayIssue(req);

    await withTransaction(async (tx) => {
      // Lock the header so no GRN can post against it mid-edit, and refuse the save when someone
      // else saved the order after this form loaded it (domain/edit-version.ts).
      const locked = await txQueryOne<{
        status: PoStatus; updated_at: unknown; indent_type_id: number | null;
        supplier_id: number | string; currency_code: string | null; exchange_rate: string | null;
      }>(
        tx,
        'SELECT status, updated_at, indent_type_id, supplier_id, currency_code, exchange_rate FROM purchase_order_headers WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!locked) throw NotFoundError('Purchase order');
      const amending = assertPoSaveAllowed(req, locked.status, before.po_no, body);
      assertUnchangedSince(locked.updated_at, body.expectedUpdatedAt, `Purchase order ${before.po_no}`);
      const amendReason = (body.amendReason ?? '').trim();
      const sheetOwned = before.created_by == null;
      const amendLinesBefore = amending ? await poLineSnapshots(tx, id) : [];
      const amendHeaderBefore = amending ? await poHeaderSnapshot(tx, id) : null;
      if (amending) {
        // Every document_history row of this save carries the reason (069 triggers).
        await setHistoryReason(tx, amendReason ? `Amended after issue: ${amendReason}` : 'Changed after issue');
        if (Number(body.supplierId) !== Number(before.supplier_id)) {
          const receipts = await txQueryOne<{ grns: string | null }>(
            tx,
            `SELECT string_agg(DISTINCT gh.grn_no, ', ') AS grns
               FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
               JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
              WHERE pol.po_id = $1 AND gh.status <> 'CANCELLED'`,
            [id],
          );
          if (receipts?.grns) {
            throw BusinessRuleError(
              `Purchase order ${before.po_no} already has goods receipts (${receipts.grns}) from its supplier, so the supplier cannot change. Nothing was saved.`,
              { rule: 'PO_AMEND_SUPPLIER_RECEIVED', grns: receipts.grns },
            );
          }
          if (sheetOwned) {
            throw BusinessRuleError(
              `Purchase order ${before.po_no} comes from the Google Sheet, which keeps its supplier: change it in the sheet. Nothing was saved.`,
              { rule: 'PO_AMEND_SHEET_OWNED' },
            );
          }
        }
        assertPoAmendmentLines(before.po_no, amendLinesBefore, body.lines, { sheetOwned });
      }

      const supplier = await assertSupplierUsable(tx, body.supplierId, issuing ? 'to issue a purchase order' : 'for a purchase order');
      // Migration 150: a PO with a fixed exchange rate keeps its currency and rate (a different currency, or a
      // supplier of another currency, is refused); one without (INR, or made before) keeps today's behaviour.
      const currencyToStore = editedOrderCurrency(
        { po_no: before.po_no, currency_code: locked.currency_code, exchange_rate: locked.exchange_rate },
        body.currencyCode,
        {
          changed: Number(body.supplierId) !== Number(locked.supplier_id),
          name: supplier.supplier_name, currencyCode: supplier.currency_code,
        },
      );
      const company = await loadCompanySettings(tx);
      const taxRes = resolvePoTaxType(supplier.gst_no, company.gstNo);

      // Terms & Conditions (078): a draft's copy is saved as sent (po_terms.edit to differ from the
      // supplier's and the defaults); an issued order's terms change only by Amend terms (409 here,
      // owner: po_terms.adjust with a reason). Before the status update: a copy is replaced only
      // while its order is a draft. The header below stores the payment_terms derived from it, so
      // clearing the Payment Terms rows clears it (it used to be kept by COALESCE).
      const terms = await applyPoTermsOnEdit(tx, id, {
        supplierId: body.supplierId, terms: body.terms, paymentTerms: body.paymentTerms, issuing,
        mayEdit: hasPermission(req, 'po_terms.edit'), actor: termsActor(req),
      });

      const hasSources = body.lines.some((l) => l.sources.length > 0);

      // Owner rule 3: a PO's number and Indent Type never change on edit (poTypeId / indentTypeId in
      // the body are ignored); a PO without a type takes the one its sources (or, for a Direct PO,
      // the body) give — once. Directive 2-Dec-2026: indents of a series the PO is not numbered in
      // are refused. An older (sheet) PO whose indents already span series stays editable: only a
      // series that neither its number nor its current indents have is refused.
      const storedTypeId = locked?.indent_type_id == null ? null : Number(locked.indent_type_id);
      const sources = await indentLineSeries(tx, sourceLineIdsOf(body.lines));
      const seriesGroups = groupBySeries(sources);
      const current = await txQuery<{ indent_line_id: number }>(
        tx,
        `SELECT pis.indent_line_id FROM po_indent_sources pis
           JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
          WHERE pol.po_id = $1`,
        [id],
      );
      const had = new Set<CategoryToken>(
        groupBySeries(await indentLineSeries(tx, current.map((r) => Number(r.indent_line_id)))).map((g) => g.series),
      );
      const ownSeries = seriesOfDocumentNo(before.po_no) ?? await tryResolveCategoryToken(tx, storedTypeId);
      if (ownSeries) had.add(ownSeries);
      const foreign = had.size === 0
        ? (seriesGroups.length > 1 ? seriesGroups.slice(1) : [])
        : seriesGroups.filter((g) => !had.has(g.series));
      if (foreign.length > 0 && storedTypeId !== null) {
        const stored = await txQueryOne<{ name: string }>(tx, 'SELECT btrim(name) AS name FROM lookups WHERE id = $1', [storedTypeId]);
        throw BusinessRuleError(
          `Purchase order ${before.po_no} is of Indent Type ${stored?.name ?? `#${storedTypeId}`} (series ${[...had].join(' / ')}), ` +
          'and a purchase order\'s Indent Type and series never change. ' +
          `${joinAnd(foreign.map((g) => `Indent(s) ${g.docNos.join(', ')} are of the ${seriesLabel(g)}`))}: ` +
          'make a separate purchase order for them. Nothing was saved.',
          { rule: 'PO_INDENT_TYPE_MISMATCH', indentTypeId: storedTypeId, series: [...had], foreign },
        );
      }
      if (foreign.length > 0) throw mixedIndentSeries(seriesGroups);
      let fillTypeId = storedTypeId === null && seriesGroups.length <= 1
        ? inheritedTypeId(sources, seriesGroups[0]?.series ?? null) : null;
      if (storedTypeId === null && !hasSources && body.indentTypeId) {
        await assertDirectPoIndentType(tx, body.indentTypeId);
        fillTypeId = body.indentTypeId;
      }

      // Release the old source claims first, then re-validate the new ones against
      // the freed balances. Both happen inside one transaction, so an indent line's
      // quantity is never double-counted and never transiently lost.
      const oldIndents = await txQuery<{ indent_id: number }>(
        tx,
        `SELECT DISTINCT pis.indent_id
           FROM po_indent_sources pis
           JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
          WHERE pol.po_id = $1`,
        [id],
      );

      const existingLines = await txQuery<{
        id: number; line_no: number; item_id: number; item_code: string; received_qty: string;
        machine_id: number | null; machine_no: string | null; machine_department_id: number | null;
        vendor1_supplier_id: number | null; vendor2_supplier_id: number | null; final_vendor_supplier_id: number | null;
      }>(
        tx,
        `SELECT pol.id, pol.line_no, pol.item_id, pol.item_code, pol.machine_id, pol.machine_no, pol.machine_department_id,
                pol.vendor1_supplier_id, pol.vendor2_supplier_id, pol.final_vendor_supplier_id,
                COALESCE((SELECT SUM(gl.grn_qty) FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
                           WHERE gl.po_line_id = pol.id AND gh.status = 'POSTED'), 0) AS received_qty
           FROM purchase_order_lines pol
          WHERE pol.po_id = $1
          FOR UPDATE`,
        [id],
      );
      const savedLines = new Map(existingLines.map((l) => [Number(l.id), {
        receivedQty: l.received_qty, itemId: Number(l.item_id),
        machine: { machine_id: l.machine_id, machine_no: l.machine_no, machine_department_id: l.machine_department_id },
        vendors: savedVendorsOf(l),
      }]));
      const submittedIds = new Set(body.lines.map((l) => l.id).filter((v): v is number => v != null));

      for (const existing of existingLines) {
        const receivedQty = savedLines.get(Number(existing.id))!.receivedQty;
        if (!submittedIds.has(Number(existing.id)) && dec(receivedQty).greaterThan(0)) {
          throw BusinessRuleError(
            `Line ${existing.item_code} already has ${toQty(receivedQty)} received against it and cannot ` +
            `be removed. Cancel the relevant GRN first if that receipt was a mistake.`,
            { itemCode: existing.item_code, receivedQty: toQty(receivedQty) },
          );
        }
      }

      // What the order drew from each indent line before this edit (owner rule 3-Dec-2026: drawing
      // no more than that is no new excess and needs no confirmation).
      const priorDraw = new Map((await txQuery<{ indent_line_id: number; qty: string }>(
        tx,
        `SELECT pis.indent_line_id, SUM(pis.consumed_qty) AS qty
           FROM po_indent_sources pis JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
          WHERE pol.po_id = $1 GROUP BY pis.indent_line_id`,
        [id],
      )).map((r) => [Number(r.indent_line_id), dec(r.qty)] as const));
      await tx.query(
        'DELETE FROM po_indent_sources WHERE po_line_id IN (SELECT id FROM purchase_order_lines WHERE po_id = $1)',
        [id],
      );
      for (const o of oldIndents) await recomputeIndentClosure(tx, Number(o.indent_id));
      const removableIds = existingLines
        .filter((l) => !submittedIds.has(Number(l.id)))
        .map((l) => Number(l.id));
      if (removableIds.length > 0) {
        await tx.query('DELETE FROM purchase_order_lines WHERE po_id = $1 AND id = ANY($2)', [id, removableIds]);
      }

      if (issuing) assertPoTransition(before.status, 'OPEN');
      const status: PoStatus = issuing ? 'OPEN' : locked.status;

      await tx.query(
        `UPDATE purchase_order_headers
            SET indent_type_id = COALESCE(indent_type_id, $2::bigint), supplier_id = $3, currency_code = COALESCE($4, currency_code),
                payment_terms = $5, terms_revision = $30, delivery_date = $6,
                delivery_address = $7, remarks = $8, source_mode = $9, status = $10,
                issued_at = CASE WHEN $21::boolean THEN $11::timestamptz ELSE issued_at END,
                issued_by = CASE WHEN $21::boolean THEN $12::bigint ELSE issued_by END,
                updated_at = now(), updated_by = $12,
                discount_mode = $13, discount_value = $14, freight_mode = $15, freight_value = $16,
                packing_mode = $17, packing_value = $18, insurance_mode = $19, insurance_value = $20,
                additional_expected_date = $22, freight_gst_pct = $23, packing_gst_pct = $24, insurance_gst_pct = $25,
                tax_type = $26, supplier_state_code = $27, place_of_supply_state_code = $28, po_date = $29,
                quotation_no = $31, quotation_date = $32
          WHERE id = $1`,
        [
          id, fillTypeId, body.supplierId, currencyToStore,
          terms.paymentTerms, body.deliveryDate, body.deliveryAddress,
          body.remarks, hasSources ? 'INDENT' : 'DIRECT', status,
          issuing ? new Date().toISOString() : null, userId,
          body.discount.mode, toNumeric(body.discount.value, 4),
          body.freight.mode, toNumeric(body.freight.value, 4),
          body.packing.mode, toNumeric(body.packing.value, 4),
          body.insurance.mode, toNumeric(body.insurance.value, 4),
          issuing,
          body.additionalExpectedDate ?? null,
          toNumeric(body.freightGstPct, 2),
          toNumeric(body.packingGstPct, 2),
          toNumeric(body.insuranceGstPct, 2),
          taxRes.taxType, taxRes.supplierStateCode, taxRes.placeOfSupplyStateCode, poDateStr,
          terms.termsRevision, body.quotationNo?.trim() || null, body.quotationDate ?? null,
        ],
      );

      if (body.requesterUserId !== undefined) {
        const requester = await resolveRequester(tx, body.requesterUserId);
        await tx.query('UPDATE purchase_order_headers SET requester_user_id = $2, requester_name = $3 WHERE id = $1', [id, requester?.id ?? null, requester?.name ?? null]);
      }

      const amendment = amending ? {
        savedLineNo: new Map(existingLines.map((l) => [Number(l.id), Number(l.line_no)])),
        next: existingLines.reduce((m, l) => Math.max(m, Number(l.line_no)), 0),
      } : undefined;
      const ursCtx = { scope: await machineScope(tx, req.user!), actor: actorFrom(req) };
      const { touchedIndents, excess, lineIds } = await writePoLines(
        tx, id, body.lines, savedLines, { ...(await poExcessContext(tx, body)), priorDraw, amendment }, ursCtx,
      );
      // Migration 148: a Direct line with a new item needs its URS before the order is issued.
      if (issuing) await assertPoUrsComplete(tx, id, before.po_no, lineIds);
      const excessLog = excessAudit(excess, req);

      for (const indentId of new Set([...oldIndents.map((o) => Number(o.indent_id)), ...touchedIndents])) {
        await recomputeIndentClosure(tx, indentId);
      }

      if (amending) {
        const linesAfter = await poLineSnapshots(tx, id);
        // Refuses (and so undoes the save) a sheet order's changed values, or an unconfirmed change of
        // the value of goods already received.
        const { receivedValueChanges } = assertPoAmendmentValues(before.po_no, amendLinesBefore, linesAfter, {
          sheetOwned, confirmReceivedValueChange: body.confirmReceivedValueChange === true,
        });
        // The stored status follows the receipts again: a raised quantity reopens a COMPLETED order, a
        // reduced one can complete it (PUT used to keep the status it had).
        const statusAfter = await recomputePoClosure(tx, id, userId);
        const headerAfter = await poHeaderSnapshot(tx, id);
        await auditIn(tx, {
          actor: actorFrom(req), action: 'AMEND', entity: 'purchase_order', entityId: id, entityLabel: before.po_no,
          before: { ...amendHeaderBefore, lines: amendLinesBefore, ...(terms.changed ? { terms: terms.previous.map(termSummary) } : {}) },
          after: {
            ...headerAfter, status: statusAfter, lines: linesAfter,
            changes: {
              header: diffFields(amendHeaderBefore ?? {}, headerAfter, PO_HEADER_FIELDS),
              lines: diffLines(amendLinesBefore, linesAfter, PO_LINE_FIELDS),
            },
            ...(receivedValueChanges.length > 0 ? { receivedValueChanges, receivedValueChangeConfirmed: true } : {}),
            ...(terms.changed ? { terms: terms.rows.map(termSummary) } : {}),
            ...excessLog.after,
          },
          message: `${amendReason ? `Amended after issue: ${amendReason}` : 'Changed after issue'}${excessLog.message ? ` | ${excessLog.message}` : ''}`,
        });
        await upsertVendorSelectionForPo(tx, id, userId);
        return;
      }

      await auditIn(tx, {
        actor: actorFrom(req), action: issuing ? 'ISSUE' : 'UPDATE',
        entity: 'purchase_order', entityId: id, entityLabel: before.po_no,
        before: terms.changed ? { ...before, terms: terms.previous.map(termSummary) } : before,
        after: { status, lineCount: body.lines.length, ...(terms.changed ? { terms: terms.rows.map(termSummary) } : {}), ...excessLog.after },
        ...(excessLog.message ? { message: excessLog.message } : {}),
      });
      await upsertVendorSelectionForPo(tx, id, userId);
    });

    kickVendorSelectionWriteback();
    sendOk(res, await queryOne('SELECT * FROM purchase_order_headers WHERE id = $1', [id]));
  }),
);

/* ── Workflow: issue / cancel / short-close / reopen ────────────────────────── */

const reasonSchema = z.object({ reason: z.string().trim().max(1000).optional() });

router.post(
  '/:id/issue',
  requirePermission('po.approve'),
  idempotent(),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const result = await withTransaction(async (tx) => {
      const po = await txQueryOne<{ po_no: string; status: PoStatus; supplier_id: number }>(
        tx, 'SELECT po_no, status, supplier_id FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!po) throw NotFoundError('Purchase order');
      await assertSupplierUsable(tx, po.supplier_id, 'to issue a purchase order');
      // Issue is the DRAFT -> OPEN step and nothing else. The transition table
      // also allows "back to OPEN" from PARTIALLY_RECEIVED / COMPLETED /
      // SHORT_CLOSED, but those exist for the SYSTEM (a cancelled GRN lowering
      // the received balance) — letting this button take them reset a received or
      // short-closed order to OPEN and replaced who had issued it and when.
      if (po.status !== 'DRAFT') {
        throw BusinessRuleError(
          po.status === 'CANCELLED'
            ? `Purchase order ${po.po_no} has been cancelled and cannot be issued.`
            : `Purchase order ${po.po_no} has already been issued (it is ${statusLabel(po.status).toLowerCase()}).`,
          { status: po.status },
        );
      }
      assertPoTransition(po.status, 'OPEN');

      const lines = await txQueryOne<{ n: string }>(
        tx, 'SELECT COUNT(*) AS n FROM purchase_order_lines WHERE po_id = $1', [id],
      );
      if (Number(lines?.n ?? 0) === 0) {
        throw BusinessRuleError('Add at least one line before issuing this purchase order.');
      }
      // Migration 148: a Direct line with a new item needs its URS before the order is issued.
      await assertPoUrsComplete(tx, id, po.po_no);
      // Owner 2026-12-04 (Case B): an order unapproved so its indent could be corrected is issued
      // again only after that indent is approved again.
      const unapprovedIndents = await txQuery<{ indent_no: string }>(
        tx,
        `SELECT DISTINCT h.indent_no FROM po_indent_sources pis
           JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
           JOIN purchase_indent_headers h ON h.id = pis.indent_id
          WHERE pol.po_id = $1 AND h.status NOT IN ('APPROVED', 'CLOSED')
          ORDER BY h.indent_no`,
        [id],
      );
      if (unapprovedIndents.length > 0) {
        const nos = unapprovedIndents.map((r) => r.indent_no).join(', ');
        throw BusinessRuleError(
          `Purchase order ${po.po_no} draws on indent ${nos}, which is not approved (it was unapproved for correction). ` +
          'Approve the indent again first, then issue this purchase order.',
          { rule: 'PO_ISSUE_INDENT_NOT_APPROVED', indents: unapprovedIndents.map((r) => r.indent_no) },
        );
      }

      // Issuing freezes the order's Terms & Conditions as revision 0 (078).
      const terms = await freezePoTermsOnIssue(tx, id, termsActor(req));
      await tx.query(
        `UPDATE purchase_order_headers
            SET status = 'OPEN', issued_at = now(), issued_by = $2, updated_at = now(), updated_by = $2,
                payment_terms = $3, terms_revision = $4
          WHERE id = $1`,
        [id, req.user!.id, terms.paymentTerms, terms.termsRevision],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'ISSUE', entity: 'purchase_order', entityId: id,
        entityLabel: po.po_no, before: { status: po.status }, after: { status: 'OPEN' },
      });
      await upsertVendorSelectionForPo(tx, id, req.user!.id);
      return po.po_no;
    });

    kickVendorSelectionWriteback();
    sendOk(res, { message: `Purchase order ${result} has been issued and is now open for receipt.` });
  }),
);

/**
 * POST /purchase-orders/:id/unapprove (owner 2026-12-04, Case B of the indent edit rules): an
 * issued order nothing was received against goes back to DRAFT, so the indent it draws on can be
 * unapproved and corrected; it is issued again (POST /:id/issue) after the indent is approved
 * again. Only an HOD/Admin: the issuing right (po.approve) AND the indent approval right
 * (resolveIndentAuthority) for every department whose indents it draws on. The reason is required.
 */
router.post(
  '/:id/unapprove',
  requirePermission('po.approve'),
  idempotent(),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason: rawReason } = req.body as z.infer<typeof reasonSchema>;
    const reason = (rawReason ?? '').trim();
    const result = await withTransaction(async (tx) => {
      const po = await txQueryOne<{ po_no: string; status: PoStatus; created_by: number | null; issued_at: unknown; issued_by: number | null; terms_revision: number | null }>(
        tx, 'SELECT po_no, status, created_by, issued_at, issued_by, terms_revision FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!po) throw NotFoundError('Purchase order');
      if (po.created_by == null) {
        throw BusinessRuleError(`Purchase order ${po.po_no} was imported from the business sheet, which is its record; it cannot be unapproved here.`);
      }
      if (po.status !== 'OPEN') {
        throw BusinessRuleError(
          po.status === 'DRAFT'
            ? `Purchase order ${po.po_no} is not issued (it is a draft) and needs no unapproval.`
            : `Purchase order ${po.po_no} is ${statusLabel(po.status).toLowerCase()}; only an issued order nothing was received against can be unapproved.`,
          { status: po.status },
        );
      }
      const received = await txQueryOne<{ n: string }>(
        tx,
        `SELECT COUNT(*) AS n FROM grn_lines gl
           JOIN grn_headers g ON g.id = gl.grn_id
           JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
          WHERE pol.po_id = $1 AND g.status <> 'CANCELLED'`,
        [id],
      );
      if (Number(received?.n ?? 0) > 0) {
        throw BusinessRuleError(`Goods were already received against purchase order ${po.po_no}; it cannot be unapproved.`);
      }
      const closedLines = await txQueryOne<{ n: string }>(
        tx, 'SELECT COUNT(*) AS n FROM purchase_order_lines WHERE po_id = $1 AND is_closed', [id],
      );
      if (Number(closedLines?.n ?? 0) > 0) {
        throw BusinessRuleError(`Purchase order ${po.po_no} has short-closed lines; reopen them first, then unapprove it.`);
      }
      if (Number(po.terms_revision ?? 0) > 0) {
        throw BusinessRuleError(`The terms of purchase order ${po.po_no} were amended after it was issued; it cannot go back to draft. Cancel it instead.`);
      }
      // HOD/Admin: the indent approval right for each department its indents belong to.
      const depts = await txQuery<{ department_id: number | null }>(
        tx,
        `SELECT DISTINCT h.department_id FROM po_indent_sources pis
           JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
           JOIN purchase_indent_headers h ON h.id = pis.indent_id
          WHERE pol.po_id = $1`,
        [id],
      );
      const actor = { id: req.user!.id, roles: req.user!.roles, isSuperAdmin: Boolean(req.user!.isSuperAdmin) };
      for (const d of depts.length > 0 ? depts : [{ department_id: null }]) {
        const auth = await resolveIndentAuthority(tx, actor, d.department_id == null ? null : Number(d.department_id));
        if (!auth.authority) {
          throw AuthorizationError(`Only an HOD/Admin can unapprove purchase order ${po.po_no}. ${auth.blockedReason ?? ''}`.trim());
        }
      }
      assertPoTransition(po.status, 'DRAFT');
      await tx.query(
        `UPDATE purchase_order_headers
            SET status = 'DRAFT', issued_at = NULL, issued_by = NULL, updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [id, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UNAPPROVE', entity: 'purchase_order', entityId: id, entityLabel: po.po_no,
        before: { status: po.status, issuedAt: po.issued_at, issuedBy: po.issued_by == null ? null : Number(po.issued_by) },
        after: { status: 'DRAFT' },
        message: reason,
      });
      return po.po_no;
    });
    sendOk(res, { message: `Purchase order ${result} is unapproved and back to draft. Its indent can now be unapproved and corrected; issue this order again after the indent is approved again.` });
  }),
);

router.post(
  '/:id/cancel',
  requirePermission('po.approve'),
  idempotent(),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason: rawReason } = req.body as z.infer<typeof reasonSchema>;
    const reason = (rawReason ?? '').trim() || null;

    const result = await withTransaction(async (tx) => {
      const po = await txQueryOne<{ po_no: string; status: PoStatus }>(
        tx, 'SELECT po_no, status FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!po) throw NotFoundError('Purchase order');
      assertNotAlready('Purchase order', po.po_no, po.status, 'CANCELLED');
      assertPoTransition(po.status, 'CANCELLED');

      // Goods already received cannot be un-received by cancelling the order.
      const received = await txQueryOne<{ total_received_qty: string }>(
        tx, 'SELECT total_received_qty FROM v_po_header_balance WHERE po_id = $1', [id],
      );
      if (dec(received?.total_received_qty ?? 0).greaterThan(0)) {
        throw BusinessRuleError(
          `Purchase order ${po.po_no} already has goods receipted against it and cannot be cancelled. ` +
          `Short-close it instead to release the outstanding quantity.`,
        );
      }

      const indents = await txQuery<{ indent_id: number }>(
        tx,
        `SELECT DISTINCT pis.indent_id FROM po_indent_sources pis
           JOIN purchase_order_lines pol ON pol.id = pis.po_line_id WHERE pol.po_id = $1`,
        [id],
      );

      await tx.query(
        `UPDATE purchase_order_headers
            SET status = 'CANCELLED', closed_at = now(), closed_by = $2, close_reason = $3,
                updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [id, req.user!.id, reason],
      );

      // Cancelling releases the indent quantities it had claimed — the balance view
      // excludes cancelled POs, so this simply reopens any indent that had closed.
      for (const row of indents) await recomputeIndentClosure(tx, Number(row.indent_id));

      await auditIn(tx, {
        actor: actorFrom(req), action: 'CANCEL', entity: 'purchase_order', entityId: id,
        entityLabel: po.po_no, before: { status: po.status }, after: { status: 'CANCELLED' },
        message: reason,
      });
      await upsertVendorSelectionForPo(tx, id, req.user!.id);
      return po.po_no;
    });

    kickVendorSelectionWriteback();
    sendOk(res, {
      message: `Purchase order ${result} has been cancelled. Any indent quantities it reserved are available again.`,
    });
  }),
);

router.post(
  '/:id/short-close',
  requirePermission('po.approve'),
  idempotent(),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason: rawReason } = req.body as z.infer<typeof reasonSchema>;
    const reason = (rawReason ?? '').trim() || null;

    const result = await withTransaction(async (tx) => {
      const po = await txQueryOne<{ po_no: string; status: PoStatus }>(
        tx, 'SELECT po_no, status FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!po) throw NotFoundError('Purchase order');
      assertNotAlready('Purchase order', po.po_no, po.status, 'SHORT_CLOSED');
      assertPoTransition(po.status, 'SHORT_CLOSED');

      await tx.query(
        `UPDATE purchase_order_headers
            SET status = 'SHORT_CLOSED', closed_at = now(), closed_by = $2, close_reason = $3,
                updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [id, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CLOSE', entity: 'purchase_order', entityId: id,
        entityLabel: po.po_no, before: { status: po.status }, after: { status: 'SHORT_CLOSED' },
        message: reason,
      });
      return po.po_no;
    });

    sendOk(res, {
      message: `Purchase order ${result} has been short-closed. Its outstanding quantity no longer appears as pending.`,
    });
  }),
);

/* ── DELETE (drafts only) ───────────────────────────────────────────────────── */

router.delete(
  '/:id',
  requirePermission('po.delete'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const po = await queryOne<{ po_no: string; status: PoStatus }>(
      'SELECT po_no, status FROM purchase_order_headers WHERE id = $1', [id],
    );
    if (!po) throw NotFoundError('Purchase order');
    if (po.status !== 'DRAFT') {
      throw BusinessRuleError(
        `Only draft purchase orders can be deleted. PO ${po.po_no} is ${po.status.replace(/_/g, ' ').toLowerCase()} — cancel or short-close it instead so the audit trail is preserved.`,
      );
    }

    await withTransaction(async (tx) => {
      const indents = await txQuery<{ indent_id: number }>(
        tx,
        `SELECT DISTINCT pis.indent_id FROM po_indent_sources pis
           JOIN purchase_order_lines pol ON pol.id = pis.po_line_id WHERE pol.po_id = $1`,
        [id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'DELETE', entity: 'purchase_order', entityId: id,
        entityLabel: po.po_no, before: po,
      });
      await tx.query('DELETE FROM purchase_order_headers WHERE id = $1', [id]);
      for (const row of indents) await recomputeIndentClosure(tx, Number(row.indent_id));
    });

    sendOk(res, { deleted: true, message: `Draft purchase order ${po.po_no} has been deleted.` });
  }),
);

/* ── Helper: preview the amount maths before saving ─────────────────────────── */
/* The frontend shows live totals; this endpoint guarantees the preview uses the
   SAME formula the database will apply (ADR-004), so the number never changes on
   save. */

router.post(
  '/calculate',
  requirePermission('po.view'),
  validateBody(z.object({
    lines: z.array(z.object({
      poQty: z.union([z.number(), z.string()]),
      rate: z.union([z.number(), z.string()]),
      discountPct: z.union([z.number(), z.string()]).default(0),
    })),
  })),
  asyncHandler(async (req, res) => {
    const { lines } = req.body as { lines: { poQty: string; rate: string; discountPct: string }[] };
    let total = dec(0);
    let gross = dec(0);
    const computed = lines.map((l) => {
      const amount = lineAmount(l.poQty, l.rate, l.discountPct);
      const grossAmount = dec(l.poQty).times(dec(l.rate));
      total = total.plus(dec(amount));
      gross = gross.plus(grossAmount);
      return {
        finalRate: toRate(dec(l.rate).times(dec(1).minus(dec(l.discountPct).div(100)))),
        amount,
      };
    });
    sendOk(res, {
      lines: computed,
      grossAmount: gross.toFixed(2),
      totalAmount: total.toFixed(2),
      discountAmount: gross.minus(total).toFixed(2),
    });
  }),
);

export default router;
