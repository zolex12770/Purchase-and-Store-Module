/**
 * Inventory & Auto Indent Module (Requirement 9).
 *
 * Subtab A — Stock & Reorder:
 * - Live stock, allocated stock, available stock, reorder level/qty, min/max stock.
 * - Stock status: Normal, Below Reorder, Critical / Below Minimum, Excess.
 * - In-pipeline tracking: Pending Indents, Pending POs, Pending GRNs.
 *
 * Subtab B — Auto Indent Queue & Approval:
 * - Suggested indents calculation: Max(Reorder Qty, (Max Stock or Reorder Level) - Available - Pipeline).
 * - Multi-stage approval: Store Incharge review, Purchase Head approval.
 * - Direct conversion to real Purchase Indent.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder, getDatabase, type Queryable } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery, parsedQuery,
  listQuerySchema, offsetOf, idParam, csvIdArray, toKolkataStartOfDay, toKolkataEndOfDay,
  EXPORT_ROW_CAP, refuseTruncatedExport, attachmentDisposition,
} from '../../core/http.js';
import { NotFoundError, ValidationError, BusinessRuleError, ConflictError, AuthorizationError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { actorFrom, auditIn, audit } from '../../core/audit.js';
import { idempotent } from '../../core/idempotency.js';
import { nextDocumentNumber, dateStamp, timeStamp } from '../../domain/numbering.js';
import { dec, toQty, toRate } from '../../domain/money.js';
import { toShortUom, isIntegerUom } from '../../domain/uom.js';
import { adjustStockPhysicalCount, reverseStockAdjustment, getEligibleMlnsForItem } from '../../domain/stock.js';
import { recordInventoryMovement, reverseInventoryMovement, INVENTORY_CATEGORIES, type InventoryCategory } from '../../domain/inventory.js';
import { OPEN_QC_STATUSES } from '../../domain/qc.js';
import { syncCategoryFromSheet, syncAllInventoryCategories, activeInventorySync, type CategorySyncResult } from './sync-engine.js';
import { EXCLUSION_TEXT } from './sheet-model.js';
import directIssueRoutes from './direct-issue.routes.js';
import { erpPendingByListing, liveInventoryItemsSql, describeListingPending } from './live-stock.js';
import { tableXlsx, XLSX_TABLE_CAP } from '../../core/xlsx-table.js';
import { movementDecisionRouter } from './movement-decision.routes.js';
import { totalsByUom } from '../../domain/pending.js';
import { runReorderIndentCheck, kickReorderIndentCheck } from '../../domain/reorder-indent.js';

const router = Router();
router.use('/direct-issues', directIssueRoutes);
router.use('/movement-decisions', movementDecisionRouter);

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The register's valuation rule, used by its rows, summary and export and by the Overview's
    Total Stock Valuation card, which opens the register. The card valued the sheet figures of
    every category instead (inventory_items x unit_price): Rs 9.26 cr against the register's
    Rs 8.55 cr on the 2026-10-17 copy (E2E S5-17b).
    Rate: the Item Master's standard rate, else the store's own rate from the inventory sheet the
    stock comes from. No Purchase item has a standard rate (all 17,379 were 0 on 2026-10-16), so
    valuing at standard rate alone showed Rs 0 for 3,191 items while the Overview valued the same
    stock at sheet rates. */
const SHEET_RATE_JOIN = `LEFT JOIN LATERAL (
        SELECT ii.unit_price AS sheet_rate
          FROM inventory_items ii
         WHERE ii.item_id = i.id AND ii.deleted_at IS NULL AND COALESCE(ii.unit_price, 0) > 0
         ORDER BY (ii.category = i.inventory_category) DESC, ii.id
         LIMIT 1
      ) sr ON TRUE`;
const VALUATION_RATE_SQL = 'COALESCE(NULLIF(i.standard_rate, 0), sr.sheet_rate, 0)';
const VALUATION_BASIS_SQL = `CASE WHEN COALESCE(i.standard_rate, 0) > 0 THEN 'STANDARD' WHEN sr.sheet_rate IS NOT NULL THEN 'SHEET' ELSE 'NONE' END`;

/** What an open requisition line still holds of its item's stock: its balance, never below
    zero (rl = requisition_lines, v = v_requisition_line_balance). Rule 24 lets the store issue
    more than a line asks for, and the sums took such a line's balance as it stood (6 asked,
    8 issued: -2), so the over-issue lowered its item's allocated stock, raised the stock shown
    available for every other open line, and could lift the item out of CRITICAL or
    BELOW_REORDER (2026-10-17 E2E review of T1, C06 follow-up). The requisition's own pending
    (v_requisition_line_balance.pending_qty) is counted the same way; its issued and excess
    figures keep the over-issue. */
// p3-invsync: a short-closed line (migration 069) holds no stock any more.
const OPEN_LINE_BALANCE_SQL = 'CASE WHEN rl.short_closed_at IS NOT NULL THEN 0 ELSE GREATEST(0, rl.requested_qty - COALESCE(v.issued_qty, 0)) END';

/** req.allocated_qty: the stock the open requisitions hold, per item. One copy for the
    Overview counts, the register, its export and the stock scan, which each kept their own
    and summed the balances unclamped. */
const REQUISITION_ALLOCATION_JOIN = `LEFT JOIN (
        SELECT rl.item_id, SUM(${OPEN_LINE_BALANCE_SQL}) AS allocated_qty
          FROM requisition_lines rl
          JOIN requisition_headers rh ON rh.id = rl.requisition_id
          JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
         WHERE rh.status IN ('APPROVED', 'PARTIALLY_ISSUED')
         GROUP BY rl.item_id
      ) req ON req.item_id = i.id`;

/** The register's one stock-status rule, used by its rows, counts, summary and export, and by
    the Overview's stock-status tiles, which open the register filtered by it. The CSV kept its
    own copy, which had drifted: it marked 1,759 items BELOW_REORDER that the screen showed as
    NORMAL (2026-10-16). */
const AVAILABLE_SQL = 'GREATEST(0, i.live_stock_qty - COALESCE(req.allocated_qty, 0))';

const STOCK_STATUS_SQL = `CASE
                 WHEN ${AVAILABLE_SQL} < COALESCE(i.min_stock, 0)
                      OR (COALESCE(i.min_stock, 0) > 0 AND ${AVAILABLE_SQL} = 0)
                   THEN 'CRITICAL'
                 WHEN ${AVAILABLE_SQL} <= COALESCE(i.reorder_level, 0)
                      AND COALESCE(i.reorder_level, 0) > 0
                   THEN 'BELOW_REORDER'
                 WHEN i.max_stock IS NOT NULL AND i.max_stock > 0
                      AND ${AVAILABLE_SQL} > i.max_stock
                   THEN 'EXCESS'
                 ELSE 'NORMAL'
               END`;

/* ── GET /inventory/items/:itemId/mlns ─────────────────────────────────────── */
/**
 * Returns eligible MLNs for an item, sorted in strict FIFO order, with their
 * available quantities and QC status. Used by Requisition Issue and Direct Issue.
 */
router.get(
  '/items/:itemId/mlns',
  requireAnyPermission('inventory.view', 'requisition.issue', 'direct_issue.create', 'direct_issue.view', 'requisition.view'),
  asyncHandler(async (req, res) => {
    const itemId = idParam(req, 'itemId');
    const location = req.query.location ? String(req.query.location).trim() : undefined;

    const item = await queryOne<{
      id: number;
      item_code: string;
      item_description: string;
      uom_code: string | null;
      live_stock_qty: string;
    }>(
      `SELECT i.id, i.item_code, i.item_description, u.code AS uom_code, i.live_stock_qty
         FROM items i
         LEFT JOIN lookups u ON u.id = i.uom_id
        WHERE i.id = $1 AND i.deleted_at IS NULL`,
      [itemId],
    );
    if (!item) throw NotFoundError('Item');

    const db = await getDatabase();
    const mlns = await getEligibleMlnsForItem(db, itemId, location);
    const mlnTotal = mlns.reduce((acc, m) => acc.plus(dec(m.availableQty)), dec(0));
    const isInteger = isIntegerUom(item.uom_code);

    sendOk(res, {
      itemId: item.id,
      itemCode: item.item_code,
      itemDescription: item.item_description,
      uomCode: item.uom_code,
      isIntegerUom: isInteger,
      liveStockQty: toQty(item.live_stock_qty),
      mlnStockQty: toQty(mlnTotal),
      mlns,
    });
  }),
);

/* ── GET /inventory/mln-lots — MLN / Lot Register ─────────────────────────── */

const mlnLotsQuerySchema = listQuerySchema.extend({
  category: z.enum(['ALL', 'GENERAL', 'RM', 'FG', 'TRADING', 'WIP']).default('ALL'),
  status: z.enum(['ALL', 'IN_STOCK', 'EXHAUSTED']).default('ALL'),
  itemId: csvIdArray,
  itemCode: z.string().trim().max(80).optional(),
  mlnNo: z.string().trim().max(80).optional(),
  batchNo: z.string().trim().max(120).optional(),
  location: z.string().trim().max(120).optional(),
  supplierId: csvIdArray,
  qcStatus: z.string().trim().max(40).optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  fromDate: dateStr.optional(),
  toDate: dateStr.optional(),
  sortBy: z.enum(['grnDate', 'mlnNo', 'grnNo', 'itemCode', 'supplierName', 'receivedQty', 'issuedQty', 'balanceQty']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

const MLN_BASE_FROM = `
  FROM grn_line_mlns m
  JOIN grn_lines gl ON gl.id = m.grn_line_id AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not a receipt: its lot holds 0
  JOIN grn_headers gh ON gh.id = m.grn_id
  JOIN suppliers s ON s.id = gh.supplier_id
  LEFT JOIN items i ON i.id = m.item_id
  LEFT JOIN lookups u ON u.id = m.uom_id
  LEFT JOIN (
    SELECT mln_no, SUM(outward_qty - inward_qty) AS issued_qty
      FROM stock_ledger
     WHERE mln_no IS NOT NULL AND mln_no <> ''
       AND txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL')
     GROUP BY mln_no
  ) outward ON outward.mln_no = m.mln_no`;

function mlnLotsFilter(q: z.infer<typeof mlnLotsQuerySchema>): SqlBuilder {
  const b = new SqlBuilder();
  b.addRaw("gh.status <> 'CANCELLED'");
  if (q.category && q.category !== 'ALL') {
    b.add('i.inventory_category = ?', q.category);
  }
  b.addIn('m.item_id', q.itemId);
  b.addIn('gh.supplier_id', q.supplierId);
  if (q.itemCode) b.add('upper(gl.item_code) LIKE ?', `${q.itemCode.toUpperCase()}%`);
  if (q.mlnNo) b.add('upper(m.mln_no) LIKE ?', `${q.mlnNo.toUpperCase()}%`);
  if (q.batchNo) b.add("COALESCE(m.batch_no, gl.batch_no, '') ILIKE ?", `%${q.batchNo}%`);
  if (q.location) b.add("COALESCE(m.location, gl.receipt_location, '') ILIKE ?", `%${q.location}%`);
  if (q.qcStatus) b.add('gh.qc_status = ?', q.qcStatus);

  const dFrom = q.dateFrom || q.fromDate;
  const dTo = q.dateTo || q.toDate;
  if (dFrom) b.add('gh.grn_date >= ?', dFrom);
  if (dTo) b.add('gh.grn_date <= ?', dTo);

  if (q.status === 'IN_STOCK') {
    b.addRaw('(m.qty - COALESCE(outward.issued_qty, 0)) > 0');
  } else if (q.status === 'EXHAUSTED') {
    b.addRaw('(m.qty - COALESCE(outward.issued_qty, 0)) <= 0');
  }

  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(m.mln_no) LIKE ${p} OR lower(gh.grn_no) LIKE ${p} OR lower(gl.item_code) LIKE ${p} ` +
      `OR lower(gl.item_description) LIKE ${p} OR lower(s.supplier_name) LIKE ${p} ` +
      `OR lower(COALESCE(m.batch_no, gl.batch_no, '')) LIKE ${p} OR lower(COALESCE(m.location, gl.receipt_location, '')) LIKE ${p})`,
    );
  }
  return b;
}

router.get(
  '/mln-lots',
  requireAnyPermission('inventory.view', 'auto_indent.view'),
  validateQuery(mlnLotsQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof mlnLotsQuerySchema>>(res);
    const b = mlnLotsFilter(q);

    const countSql = `SELECT COUNT(*)::int AS count,
        COALESCE(SUM(m.qty), 0)::numeric(18, 4) AS total_received_qty,
        COALESCE(SUM(COALESCE(outward.issued_qty, 0)), 0)::numeric(18, 4) AS total_issued_qty,
        COALESCE(SUM(m.qty - COALESCE(outward.issued_qty, 0)), 0)::numeric(18, 4) AS total_balance_qty
        ${MLN_BASE_FROM}
        ${b.where()}`;

    const totalRow = await queryOne<{
      count: number;
      total_received_qty: string;
      total_issued_qty: string;
      total_balance_qty: string;
    }>(countSql, b.params);
    const total = totalRow?.count || 0;

    const limitP = b.push(q.pageSize);
    const offsetP = b.push(offsetOf(q));
    const MLN_SORT: Record<NonNullable<typeof q.sortBy>, string> = {
      grnDate: 'gh.grn_date',
      mlnNo: 'm.mln_no',
      grnNo: 'gh.grn_no',
      itemCode: 'gl.item_code',
      supplierName: 's.supplier_name',
      receivedQty: 'm.qty',
      issuedQty: 'COALESCE(outward.issued_qty, 0)',
      balanceQty: '(m.qty - COALESCE(outward.issued_qty, 0))',
    };
    const mlnOrder = `${MLN_SORT[q.sortBy ?? 'grnDate']} ${q.sortDir === 'asc' ? 'ASC' : 'DESC'}`;

    const rows = await query(
      `SELECT m.id, m.mln_no, m.grn_id, gh.grn_no, gh.financial_year AS grn_financial_year, gh.grn_date, m.item_id, gl.item_code, gl.item_description,
              COALESCE(u.code, '') AS uom_code,
              m.qty AS received_qty,
              COALESCE(outward.issued_qty, 0) AS issued_qty,
              (m.qty - COALESCE(outward.issued_qty, 0)) AS balance_qty,
              COALESCE(m.location, gl.receipt_location, '') AS location,
              COALESCE(m.batch_no, gl.batch_no, '') AS batch_no,
              s.supplier_name,
              gh.qc_status,
              gh.status AS grn_status,
              i.inventory_category AS category
         ${MLN_BASE_FROM}
         ${b.where()}
        ORDER BY ${mlnOrder}, m.id DESC
        LIMIT ${limitP} OFFSET ${offsetP}`,
      b.params,
    );

    sendPage(res, rows, total, q.page, q.pageSize, {
      summary: {
        totalMlns: total,
        totalReceivedQty: Number(totalRow?.total_received_qty ?? 0),
        totalIssuedQty: Number(totalRow?.total_issued_qty ?? 0),
        totalBalanceQty: Number(totalRow?.total_balance_qty ?? 0),
      },
    });
  }),
);

router.get(
  '/mln-lots/export',
  requirePermission('inventory.export'),
  validateQuery(mlnLotsQuerySchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof mlnLotsQuerySchema>>(res);
    const b = mlnLotsFilter(q);
    const lim = b.push(XLSX_TABLE_CAP);

    const rows = await query<Record<string, unknown>>(
      `SELECT m.mln_no, gh.grn_no, gh.grn_date, gl.item_code, gl.item_description,
              COALESCE(u.code, '') AS uom_code,
              m.qty AS received_qty,
              COALESCE(outward.issued_qty, 0) AS issued_qty,
              (m.qty - COALESCE(outward.issued_qty, 0)) AS balance_qty,
              COALESCE(m.location, gl.receipt_location, '') AS location,
              COALESCE(m.batch_no, gl.batch_no, '') AS batch_no,
              s.supplier_name,
              gh.qc_status
         ${MLN_BASE_FROM}
         ${b.where()}
        ORDER BY gh.grn_date DESC, m.id DESC
        LIMIT ${lim}`,
      b.params,
    );

    const filters = Object.entries({ ...q, page: undefined, pageSize: undefined, sortDir: undefined })
      .filter(([, v]) => v !== undefined && v !== '' && v !== null)
      .map(([k, v]) => `${k}: ${String(v)}`);

    const buf = await tableXlsx({
      title: 'MLN / Lot Register',
      filters,
      generatedBy: req.user?.employeeName ?? '',
      total: rows.length,
      columns: [
        { key: 'mln_no', label: 'MLN / Lot No.', width: 16 },
        { key: 'grn_no', label: 'GRN No.', width: 16 },
        { key: 'grn_date', label: 'Inward Date', width: 12, type: 'date' },
        { key: 'item_code', label: 'Item Code', width: 16 },
        { key: 'item_description', label: 'Description', width: 30 },
        { key: 'uom_code', label: 'UOM', width: 8 },
        { key: 'received_qty', label: 'Received Qty', width: 14, type: 'qty' },
        { key: 'issued_qty', label: 'Issued Qty', width: 14, type: 'qty' },
        { key: 'balance_qty', label: 'Balance Qty', width: 14, type: 'qty' },
        { key: 'location', label: 'Location', width: 16 },
        { key: 'batch_no', label: 'Batch No.', width: 16 },
        { key: 'supplier_name', label: 'Supplier', width: 25 },
        { key: 'qc_status', label: 'QC Status', width: 14 },
      ],
      rows,
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="mln_lot_register_${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.status(200).send(buf);
  }),
);

/* ── GET /inventory/overview ────────────────────────────────────────────────── */

const overviewQuerySchema = z.object({ uomId: csvIdArray });

router.get(
  '/overview',
  requireAnyPermission('inventory.view', 'auto_indent.view'),
  validateQuery(overviewQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof overviewQuerySchema>>(res);
    const uomIds = q.uomId?.length ? q.uomId : null;
    // 1. Overall stock health stats. The four stock-status tiles count the register's own
    // status (STOCK_STATUS_SQL), one per item. They kept their own conditions, and Excess Stock
    // counted every item above its max stock, also one the register reads as CRITICAL or
    // BELOW_REORDER (a reorder level above max stock is accepted), so that tile opened a
    // register without the item and the tiles added up to more than the items (review of the
    // C06 follow-up, 2026-10-18).
    const statsSql = `
      SELECT
        COUNT(*)::int AS total_items,
        COALESCE(SUM(t.live_stock_qty), 0)::numeric(18, 4) AS total_stock_qty,
        COALESCE(SUM(t.live_stock_qty * t.valuation_rate), 0)::numeric(18, 2) AS total_valuation,
        COUNT(CASE WHEN t.live_stock_qty = 0 THEN 1 END)::int AS zero_stock_count,
        COUNT(CASE WHEN t.live_stock_qty > 0 THEN 1 END)::int AS positive_stock_count,
        COUNT(CASE WHEN t.stock_status = 'CRITICAL' THEN 1 END)::int AS critical_stock,
        COUNT(CASE WHEN t.stock_status = 'BELOW_REORDER' THEN 1 END)::int AS below_reorder,
        COUNT(CASE WHEN t.stock_status = 'EXCESS' THEN 1 END)::int AS excess_stock,
        COUNT(CASE WHEN t.stock_status = 'NORMAL' THEN 1 END)::int AS normal_stock
        FROM (
          SELECT i.live_stock_qty,
                 ${VALUATION_RATE_SQL} AS valuation_rate,
                 ${STOCK_STATUS_SQL} AS stock_status
            FROM items i
            ${REQUISITION_ALLOCATION_JOIN}
            LEFT JOIN (
          SELECT item_id, SUM(pending_qty) AS pending_indent_qty
            FROM v_indent_line_balance
           WHERE indent_status IN ('APPROVED', 'PENDING_APPROVAL')
           GROUP BY item_id
        ) ind ON ind.item_id = i.id
        ${SHEET_RATE_JOIN}
           WHERE i.deleted_at IS NULL AND i.is_active = TRUE
             ${uomIds ? 'AND i.uom_id = ANY($1::bigint[])' : ''}
        ) t
    `;
    const stats = await queryOne<Record<string, unknown>>(statsSql, uomIds ? [uomIds] : []);

    // p7-inv: the workbooks' live stock plus the ERP movements the sheets do not show yet (live-stock.ts).
    const liveItems = await liveInventoryItemsSql();
    // 2. Unit Breakdown (no mixed units)
    const unitsSummary = await query<{ primary_uom: string; item_count: number; total_qty: string }>(
      `SELECT primary_uom, COUNT(*)::int AS item_count, COALESCE(SUM(live_stock_qty), 0)::numeric(18, 4) AS total_qty
         FROM ${liveItems} ii
        WHERE deleted_at IS NULL
        GROUP BY primary_uom
        ORDER BY item_count DESC`,
    );

    // 3. Category distribution from dedicated inventory_items
    const catSql = `
      SELECT
        ii.category,
        COUNT(*)::int AS item_count,
        COUNT(CASE WHEN ii.source_spreadsheet_id IS NOT NULL THEN 1 END)::int AS sheet_items_count,
        COUNT(CASE WHEN ii.source_spreadsheet_id IS NULL THEN 1 END)::int AS unsynced_items_count,
        COALESCE(SUM(ii.live_stock_qty), 0)::numeric(18, 4) AS stock_qty,
        COALESCE(SUM(CASE WHEN ii.source_spreadsheet_id IS NOT NULL THEN ii.sheet_live_stock_qty ELSE 0 END), 0)::numeric(18, 4) AS sheet_stock_qty,
        COALESCE(SUM(ii.erp_pending_qty), 0)::numeric(18, 4) AS erp_pending_qty,
        COUNT(CASE WHEN ii.erp_pending_qty <> 0 THEN 1 END)::int AS erp_pending_items,
        COALESCE(SUM(ii.live_weight_kg), 0)::numeric(18, 4) AS total_weight_kg,
        ROUND(COALESCE(SUM(ii.live_weight_kg), 0) / 1000, 2)::numeric(18, 2) AS weight_ton,
        COALESCE(SUM(ii.live_stock_qty * COALESCE(ii.unit_price, 0)), 0)::numeric(18, 2) AS valuation,
        COUNT(CASE WHEN ii.live_stock_qty = 0 THEN 1 END)::int AS zero_stock_count,
        COUNT(CASE WHEN ii.live_stock_qty > 0 THEN 1 END)::int AS positive_stock_count,
        COUNT(CASE WHEN ii.live_stock_qty < 0 OR ii.available_qty < ii.min_stock_level OR (ii.min_stock_level > 0 AND ii.available_qty = 0) THEN 1 END)::int AS critical_count,
        COUNT(CASE WHEN ii.available_qty <= ii.reorder_point AND ii.reorder_point > 0 AND NOT (ii.available_qty < ii.min_stock_level) THEN 1 END)::int AS below_reorder_count,
        COALESCE(q.quarantined_count, 0)::int AS quarantined_count
      FROM ${liveItems} ii
      LEFT JOIN (
        SELECT category, COUNT(*)::int AS quarantined_count
        FROM inventory_quarantine
        WHERE resolution_status = 'PENDING'
        GROUP BY category
      ) q ON q.category = ii.category
      WHERE ii.deleted_at IS NULL
      GROUP BY ii.category, q.quarantined_count
      ORDER BY ii.category
    `;
    const catRows = await query<Record<string, unknown>>(catSql);

    // 4. Pipeline activity
    const indentsSummary = await queryOne<{ count: string; qty: string }>(
      `SELECT COUNT(DISTINCT indent_id)::int AS count, COALESCE(SUM(open_pending_qty), 0)::numeric(18, 4) AS qty
         FROM v_indent_line_balance WHERE open_pending_qty > 0${uomIds ? ' AND uom_id = ANY($1::bigint[])' : ''}`,
      uomIds ? [uomIds] : [],
    );
    // 'Pipeline POs (Awaiting GRN)': orders a supplier still has to deliver against, the
    // Pending PO list's rule (open_pending_qty, migration 031), so the card counts the
    // orders /purchase-orders/pending lists. It counted drafts, which no supplier has
    // seen and no GRN can receive (2026-10-17 E2E run, S5-D8).
    const posSummary = await queryOne<{ count: string; qty: string }>(
      `SELECT COUNT(DISTINCT po_id)::int AS count, COALESCE(SUM(open_pending_qty), 0)::numeric(18, 4) AS qty
         FROM v_po_line_balance WHERE open_pending_qty > 0${uomIds ? ' AND uom_id = ANY($1::bigint[])' : ''}`,
      uomIds ? [uomIds] : [],
    );
    // The open requisitions' balance as the requisition list totals it, each line at zero or
    // more: an over-issued line took its excess off the other lines' balance (C06 follow-up).
    const reqsSummary = await queryOne<{ count: string; qty: string }>(
      `SELECT COUNT(DISTINCT rh.id)::int AS count, COALESCE(SUM(${OPEN_LINE_BALANCE_SQL}), 0)::numeric(18, 4) AS qty
         FROM requisition_lines rl
         JOIN requisition_headers rh ON rh.id = rl.requisition_id
         JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
        WHERE rh.status IN ('APPROVED', 'PARTIALLY_ISSUED')${uomIds ? ' AND rl.uom_id = ANY($1::bigint[])' : ''}`,
      uomIds ? [uomIds] : [],
    );

    // 5. Today's movement. The one-time opening alignment is a book entry dated the day it
    // is applied (on the 2026-10-16 snapshot 6,557 rows, 13.7M in and 13.2M out), not
    // stock that moved that day.
    const todayWhere = `WHERE txn_date = zolex_ist_today() AND reference_type <> 'OPENING_ALIGNMENT'${uomIds ? ' AND uom_id = ANY($1::bigint[])' : ''}`;
    const todayParams = uomIds ? [uomIds] : [];
    const todayMovements = await queryOne<{ inward_qty: string; outward_qty: string; txns_count: string }>(
      `SELECT
         COALESCE(SUM(inward_qty), 0)::numeric(18, 4) AS inward_qty,
         COALESCE(SUM(outward_qty), 0)::numeric(18, 4) AS outward_qty,
         COUNT(*)::int AS txns_count
        FROM stock_ledger
       ${todayWhere}`,
      todayParams,
    );
    const todayByUom = await totalsByUom(
      'uom_id',
      { inwardQty: 'inward_qty', outwardQty: 'outward_qty' },
      `FROM stock_ledger ${todayWhere}`,
      todayParams,
    );

    // 6. Quarantine & Unsynced Discrepancies
    const quarantineSummary = await queryOne<{ count: string }>(
      `SELECT COUNT(*)::int AS count FROM inventory_quarantine WHERE resolution_status = 'PENDING'`,
    );
    const unsyncedSummary = await queryOne<{ count: string }>(
      `SELECT COUNT(*)::int AS count FROM inventory_items WHERE source_spreadsheet_id IS NULL AND deleted_at IS NULL`,
    );

    // 7. Recent 10 ledger movements
    const recentLedger = await query<Record<string, unknown>>(
      `SELECT sl.id, sl.item_id, i.item_code, i.item_description, i.inventory_category AS category,
              COALESCE(u.code, '') AS uom_code,
              sl.txn_type, sl.reference_type, sl.reference_id, sl.reference_no,
              sl.inward_qty, sl.outward_qty, sl.balance_qty, sl.txn_date,
              sl.created_at, usr.employee_name AS created_by_name
         FROM stock_ledger sl
         JOIN items i ON i.id = sl.item_id
         LEFT JOIN lookups u ON u.id = sl.uom_id
         LEFT JOIN users usr ON usr.id = sl.created_by
        ORDER BY sl.id DESC
        LIMIT 10`,
    );

    sendOk(res, {
      kpis: {
        totalItems: Number(stats?.total_items ?? 0),
        totalStockQty: Number(stats?.total_stock_qty ?? 0),
        totalValuation: Number(stats?.total_valuation ?? 0),
        zeroStockCount: Number(stats?.zero_stock_count ?? 0),
        positiveStockCount: Number(stats?.positive_stock_count ?? 0),
        normalStock: Number(stats?.normal_stock ?? 0),
        belowReorder: Number(stats?.below_reorder ?? 0),
        criticalStock: Number(stats?.critical_stock ?? 0),
        excessStock: Number(stats?.excess_stock ?? 0),
        pendingIndentsCount: Number(indentsSummary?.count ?? 0),
        pendingIndentsQty: Number(indentsSummary?.qty ?? 0),
        pendingPosCount: Number(posSummary?.count ?? 0),
        pendingPosQty: Number(posSummary?.qty ?? 0),
        pendingRequisitionsCount: Number(reqsSummary?.count ?? 0),
        pendingRequisitionsQty: Number(reqsSummary?.qty ?? 0),
        todayInwardQty: Number(todayMovements?.inward_qty ?? 0),
        todayOutwardQty: Number(todayMovements?.outward_qty ?? 0),
        todayInwardByUom: todayByUom.filter((u) => Number(u.inwardQty) > 0).map((u) => ({ uomId: u.uomId, uom: u.uom, qty: String(u.inwardQty) })),
        todayOutwardByUom: todayByUom.filter((u) => Number(u.outwardQty) > 0).map((u) => ({ uomId: u.uomId, uom: u.uom, qty: String(u.outwardQty) })),
        todayTxnsCount: Number(todayMovements?.txns_count ?? 0),
        quarantinedCount: Number(quarantineSummary?.count ?? 0),
        unsyncedCount: Number(unsyncedSummary?.count ?? 0),
      },
      unitsSummary: unitsSummary.map((u) => ({
        uom: u.primary_uom,
        itemCount: Number(u.item_count),
        totalQty: Number(u.total_qty),
      })),
      categoryBreakdown: catRows,
      recentMovements: recentLedger.map((r) => ({
        ...r,
        uom_code: toShortUom(r.uom_code as string),
      })),
    });
  }),
);

/* ── GET /inventory/stock ───────────────────────────────────────────────────── */

const stockQuerySchema = listQuerySchema.extend({
  category: z.enum(['ALL', 'GENERAL', 'RM', 'FG', 'TRADING', 'WIP']).default('ALL'),
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  itemTypeId: csvIdArray,
  mainGroupId: csvIdArray,
  subMainGroupId: csvIdArray,
  itemId: csvIdArray,
  uomId: csvIdArray,
  hodId: csvIdArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  fromDate: dateStr.optional(),
  toDate: dateStr.optional(),
  // p3-invsync: AVAILABLE / ZERO_STOCK / NEGATIVE_STOCK filter on the live quantity itself.
  stockStatus: z.enum(['ALL', 'NORMAL', 'BELOW_REORDER', 'CRITICAL', 'EXCESS', 'AVAILABLE', 'ZERO_STOCK', 'NEGATIVE_STOCK']).default('ALL'),
  sortBy: z.enum([
    'stockStatus', 'itemCode', 'itemDescription', 'category', 'department',
    'liveStock', 'availableStock', 'valuation', 'pendingIndent', 'pendingPo',
  ]).optional(),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
});

/** The register's item filter (all but the stock status, which the list applies around its
    rows and the export in its WHERE), shared by the list and its export. */
function stockItemFilter(q: z.infer<typeof stockQuerySchema>): SqlBuilder {
  const b = new SqlBuilder();
  b.addRaw('i.deleted_at IS NULL AND i.is_active = TRUE');
  if (q.category && q.category !== 'ALL') {
    b.add('i.inventory_category = ?', q.category);
  }
  b.addIn('i.department_id', q.departmentId);
  b.addIn('i.cost_centre_id', q.costCentreId);
  b.addIn('i.item_type_id', q.itemTypeId);
  b.addIn('i.main_group_id', q.mainGroupId);
  b.addIn('i.sub_main_group_id', q.subMainGroupId);
  b.addIn('i.id', q.itemId);
  b.addIn('i.uom_id', q.uomId);
  const dFrom = q.dateFrom || q.fromDate;
  const dTo = q.dateTo || q.toDate;
  if (dFrom) {
    b.add('i.updated_at::date >= ?', dFrom);
  }
  if (dTo) {
    b.add('i.updated_at::date <= ?', dTo);
  }
  if (q.stockStatus === 'AVAILABLE') b.addRaw('COALESCE(i.live_stock_qty, 0) > 0');
  else if (q.stockStatus === 'ZERO_STOCK') b.addRaw('COALESCE(i.live_stock_qty, 0) = 0');
  else if (q.stockStatus === 'NEGATIVE_STOCK') b.addRaw('COALESCE(i.live_stock_qty, 0) < 0');
  if (q.hodId && q.hodId.length > 0) {
    const p = b.push(q.hodId);
    b.addRaw(`EXISTS (SELECT 1 FROM lookups d WHERE d.id = i.department_id AND (d.extra->>'hodUserId')::bigint = ANY(${p}))`);
  }
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(i.item_code) LIKE ${p} OR lower(i.item_description) LIKE ${p} OR lower(i.hsn_code) LIKE ${p})`,
    );
  }
  return b;
}

router.get(
  '/stock',
  requireAnyPermission('inventory.view', 'auto_indent.view'),
  validateQuery(stockQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof stockQuerySchema>>(res);
    const b = stockItemFilter(q);

    const baseFrom = `
      FROM items i
      LEFT JOIN lookups u ON u.id = i.uom_id
      LEFT JOIN lookups d ON d.id = i.department_id
      LEFT JOIN lookups cc ON cc.id = i.cost_centre_id
      LEFT JOIN lookups it ON it.id = i.item_type_id
      LEFT JOIN lookups mg ON mg.id = i.main_group_id
      LEFT JOIN lookups smg ON smg.id = i.sub_main_group_id
      ${REQUISITION_ALLOCATION_JOIN}
      LEFT JOIN (
        SELECT item_id, SUM(open_pending_qty) AS pending_indent_qty
          FROM v_indent_line_balance
         WHERE open_pending_qty > 0
         GROUP BY item_id
      ) ind ON ind.item_id = i.id
      -- The register's Pending POs is supply in the pipeline (draft + open + partially received;
      -- never cancelled, short-closed or closed), matching what a draft PO already holds from its indents.
      LEFT JOIN (
        SELECT item_id, SUM(pending_grn_qty) AS pending_po_qty
          FROM v_po_line_balance
         WHERE is_receivable = TRUE
         GROUP BY item_id
      ) po ON po.item_id = i.id
      -- Held for QC: everything received in a lot still waiting for its decision. Only a pass
      -- releases stock (qc/routes.ts), so the interim accepted and rejected figures of a lot
      -- under test or On Hold have moved nothing. Counting PENDING_QC and QC_IN_PROGRESS only,
      -- net of those figures, dropped a 5-unit lot put On Hold from the figure (E2E S3-10d/f).
      LEFT JOIN (
        SELECT qi.item_id,
               SUM(CASE WHEN qi.status IN ('PENDING_QC', 'QC_IN_PROGRESS') THEN qi.received_qty ELSE 0 END) AS qc_pending_only_qty,
               SUM(
                 CASE WHEN qi.status = 'ON_HOLD' THEN
                   CASE WHEN COALESCE(qi.hold_qty, 0) > 0 THEN qi.hold_qty
                        ELSE GREATEST(0, qi.received_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.rework_qty, 0)) END
                 ELSE 0 END
               ) AS qc_hold_qty,
               SUM(
                 CASE WHEN qi.status = 'REWORK' THEN
                   CASE WHEN COALESCE(qi.rework_qty, 0) > 0 THEN qi.rework_qty
                        ELSE GREATEST(0, qi.received_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.hold_qty, 0)) END
                 ELSE 0 END
               ) AS qc_rework_qty,
               SUM(
                 CASE WHEN qi.status = 'QC_FAILED' THEN COALESCE(NULLIF(qi.rejected_qty, 0), qi.received_qty)
                      WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION', 'ON_HOLD', 'REWORK') THEN COALESCE(qi.rejected_qty, 0)
                      ELSE 0 END
               ) AS qc_rejected_qty,
               SUM(COALESCE(qi.returned_to_vendor_qty, 0)) AS qc_rtv_qty,
               SUM(CASE WHEN qi.status IN (${OPEN_QC_STATUSES.map((s) => `'${s}'`).join(', ')}) THEN qi.received_qty ELSE 0 END) AS qc_pending_qty
          FROM qc_inspections qi
          JOIN grn_headers gh ON gh.id = qi.grn_id AND gh.status = 'POSTED'
          LEFT JOIN grn_lines gl ON gl.id = qi.grn_line_id
         WHERE gl.voided_at IS NULL
         GROUP BY qi.item_id
      ) qc ON qc.item_id = i.id
      ${SHEET_RATE_JOIN}
    `;

    // Filter by stockStatus in SQL wrapper
    let statusFilter = '';
    if (q.stockStatus === 'CRITICAL') {
      statusFilter = 'WHERE t.stock_status = \'CRITICAL\'';
    } else if (q.stockStatus === 'BELOW_REORDER') {
      statusFilter = 'WHERE t.stock_status = \'BELOW_REORDER\'';
    } else if (q.stockStatus === 'EXCESS') {
      statusFilter = 'WHERE t.stock_status = \'EXCESS\'';
    } else if (q.stockStatus === 'NORMAL') {
      statusFilter = 'WHERE t.stock_status = \'NORMAL\'';
    }

    const countSql = `
      SELECT COUNT(*) AS n FROM (
        SELECT i.id,
               ${STOCK_STATUS_SQL} AS stock_status
        ${baseFrom}
        ${b.where()}
      ) t ${statusFilter}
    `;

    const totalRow = await queryOne<{ n: string }>(countSql, b.params);
    const total = Number(totalRow?.n ?? 0);

    const summaryRow = await queryOne<{
      total_active: string;
      normal_stock: string;
      below_reorder: string;
      critical_stock: string;
      excess_stock: string;
      total_valuation: string;
      unvalued_with_stock: string;
      sheet_rated_with_stock: string;
      total_fg: string;
      total_rm: string;
      total_trading: string;
      total_general: string;
      total_wip: string;
    }>(
      `SELECT
         COUNT(*) AS total_active,
         COUNT(CASE WHEN t.stock_status = 'NORMAL' THEN 1 END) AS normal_stock,
         COUNT(CASE WHEN t.stock_status = 'BELOW_REORDER' THEN 1 END) AS below_reorder,
         COUNT(CASE WHEN t.stock_status = 'CRITICAL' THEN 1 END) AS critical_stock,
         COUNT(CASE WHEN t.stock_status = 'EXCESS' THEN 1 END) AS excess_stock,
         COALESCE(SUM(t.live_stock_qty * t.valuation_rate), 0) AS total_valuation,
         COUNT(CASE WHEN t.live_stock_qty > 0 AND t.valuation_rate = 0 THEN 1 END) AS unvalued_with_stock,
         COUNT(CASE WHEN t.live_stock_qty > 0 AND t.valuation_basis = 'SHEET' THEN 1 END) AS sheet_rated_with_stock,
         COUNT(CASE WHEN t.inventory_category = 'FG' THEN 1 END) AS total_fg,
         COUNT(CASE WHEN t.inventory_category = 'RM' THEN 1 END) AS total_rm,
         COUNT(CASE WHEN t.inventory_category = 'TRADING' THEN 1 END) AS total_trading,
         COUNT(CASE WHEN t.inventory_category = 'GENERAL' THEN 1 END) AS total_general,
         COUNT(CASE WHEN t.inventory_category = 'WIP' THEN 1 END) AS total_wip
       FROM (
         SELECT i.id,
                i.inventory_category,
                i.live_stock_qty,
                ${VALUATION_RATE_SQL} AS valuation_rate,
                ${VALUATION_BASIS_SQL} AS valuation_basis,
                ${STOCK_STATUS_SQL} AS stock_status
          ${baseFrom}
          ${b.where()}
       ) t`,
      b.params,
    );

    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const STOCK_SORT: Record<string, string> = {
      itemCode: 't.item_code',
      itemDescription: 't.item_description',
      category: 't.category',
      department: 't.department_name',
      liveStock: 't.live_stock_qty',
      availableStock: 't.available_stock_qty',
      valuation: 't.stock_valuation',
      pendingIndent: 't.pending_indent_qty',
      pendingPo: 't.pending_po_qty',
    };
    const dir = q.sortDir === 'desc' ? 'DESC' : 'ASC';
    const stockOrderSql = q.sortBy && q.sortBy !== 'stockStatus' && STOCK_SORT[q.sortBy]
      ? `${STOCK_SORT[q.sortBy]} ${dir}, t.item_code ASC`
      : `CASE t.stock_status
          WHEN 'CRITICAL' THEN 1
          WHEN 'BELOW_REORDER' THEN 2
          WHEN 'EXCESS' THEN 3
          ELSE 4
        END ${dir},
        t.item_code ASC`;

    const selectSql = `
      SELECT t.* FROM (
        SELECT i.id AS item_id,
               i.item_code,
               i.item_description,
               i.inventory_category AS category,
               COALESCE(i.opening_stock_qty, 0) AS opening_stock_qty,
               ROUND((i.live_stock_qty * ${VALUATION_RATE_SQL}), 2) AS stock_valuation,
               ${VALUATION_BASIS_SQL} AS valuation_basis,
               u.id AS uom_id,
               COALESCE(u.code, '') AS uom_code,
               COALESCE(u.name, '') AS uom_name,
               i.department_id,
               COALESCE(d.name, '') AS department_name,
               i.cost_centre_id,
               COALESCE(cc.name, '') AS cost_centre_name,
               i.item_type_id,
               COALESCE(it.name, '') AS item_type_name,
               i.main_group_id,
               COALESCE(mg.name, '') AS main_group_name,
               i.sub_main_group_id,
               COALESCE(smg.name, '') AS sub_main_group_name,
               i.live_stock_qty,
               COALESCE(req.allocated_qty, 0) AS allocated_stock_qty,
               GREATEST(0, i.live_stock_qty - COALESCE(req.allocated_qty, 0)) AS available_stock_qty,
               COALESCE(qc.qc_pending_only_qty, 0) AS qc_pending_only_qty,
               COALESCE(qc.qc_pending_qty, 0) AS qc_pending_stock_qty,
               COALESCE(qc.qc_hold_qty, 0) AS qc_hold_qty,
               COALESCE(qc.qc_rework_qty, 0) AS qc_rework_qty,
               COALESCE(qc.qc_rejected_qty, 0) AS qc_rejected_qty,
               COALESCE(qc.qc_rtv_qty, 0) AS qc_returned_to_vendor_qty,
               COALESCE(i.min_stock, 0) AS min_stock,
               i.max_stock,
               COALESCE(i.reorder_level, 0) AS reorder_level,
               COALESCE(i.reorder_qty, 0) AS reorder_qty,
               COALESCE(ind.pending_indent_qty, 0) AS pending_indent_qty,
               COALESCE(po.pending_po_qty, 0) AS pending_po_qty,
               COALESCE(po.pending_po_qty, 0) AS pending_grn_qty,
               COALESCE(i.standard_rate, 0) AS standard_rate,
               i.qc_required,
               ${STOCK_STATUS_SQL} AS stock_status
        ${baseFrom}
        ${b.where()}
      ) t
      ${statusFilter}
      ORDER BY ${stockOrderSql}
      LIMIT ${limit} OFFSET ${offset}
    `;

    const rows = await query<Record<string, unknown>>(selectSql, b.params);

    const formatted = rows.map((r) => ({
      ...r,
      uom_code: toShortUom(r.uom_code as string),
    }));

    sendPage(res, formatted, total, q.page, q.pageSize, {
      summary: {
        totalActive: Number(summaryRow?.total_active ?? total),
        normalStock: Number(summaryRow?.normal_stock ?? 0),
        belowReorder: Number(summaryRow?.below_reorder ?? 0),
        criticalStock: Number(summaryRow?.critical_stock ?? 0),
        excessStock: Number(summaryRow?.excess_stock ?? 0),
        totalValuation: Number(summaryRow?.total_valuation ?? 0),
        // How the figure was reached, so a screen never presents an unvalued stock as Rs 0.
        valuationBasis: 'Item Master standard rate, else the store sheet rate',
        unvaluedWithStock: Number(summaryRow?.unvalued_with_stock ?? 0),
        sheetRatedWithStock: Number(summaryRow?.sheet_rated_with_stock ?? 0),
        categories: {
          FG: Number(summaryRow?.total_fg ?? 0),
          RM: Number(summaryRow?.total_rm ?? 0),
          TRADING: Number(summaryRow?.total_trading ?? 0),
          GENERAL: Number(summaryRow?.total_general ?? 0),
          WIP: Number(summaryRow?.total_wip ?? 0),
        },
      },
    });
  }),
);

/* ── GET /inventory/stock/export ────────────────────────────────────────────── */

/**
 * A quoted text cell of the inventory CSV exports. Text a spreadsheet would run as a
 * formula (starting with = + - @, a tab or a carriage return) is kept as text with a
 * leading ', as the GSTIN export does. Quantities are written as they are, so a
 * negative stock stays a number.
 */
function csvText(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  const guarded = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${guarded.replace(/"/g, '""')}"`;
}

router.get(
  '/stock/export',
  // The three inventory exports need inventory.export itself: any viewing right was enough,
  // so a Purchase User (inventory.view, no export right) downloaded the stock register,
  // the ledger and the category registers (E2E S5-07c).
  requirePermission('inventory.export'),
  validateQuery(stockQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof stockQuerySchema>>(res);
    // The list's own filter (the CSV ignored hodId and stockStatus).
    const b = stockItemFilter(q);
    if (['NORMAL', 'BELOW_REORDER', 'CRITICAL', 'EXCESS'].includes(q.stockStatus)) {
      b.addRaw(`(${STOCK_STATUS_SQL}) = ${b.push(q.stockStatus)}`);
    }

    const selectSql = `
      SELECT i.item_code, i.item_description,
             i.inventory_category AS category,
             COALESCE(i.opening_stock_qty, 0) AS opening_stock,
             COALESCE(u.code, '') AS uom,
             COALESCE(d.name, '') AS department,
             COALESCE(cc.name, '') AS cost_centre,
             i.live_stock_qty,
             COALESCE(req.allocated_qty, 0) AS allocated_stock,
             GREATEST(0, i.live_stock_qty - COALESCE(req.allocated_qty, 0)) AS available_stock,
             COALESCE(qc.qc_pending_only_qty, 0) AS qc_pending_qty,
             COALESCE(qc.qc_hold_qty, 0) AS qc_hold_qty,
             COALESCE(qc.qc_rework_qty, 0) AS qc_rework_qty,
             COALESCE(qc.qc_rejected_qty, 0) AS qc_rejected_qty,
             COALESCE(i.reorder_level, 0) AS reorder_level,
             COALESCE(i.reorder_qty, 0) AS reorder_qty,
             COALESCE(i.min_stock, 0) AS min_stock,
             COALESCE(i.max_stock, 0) AS max_stock,
             COALESCE(ind.pending_indent_qty, 0) AS pending_indents,
             COALESCE(po.pending_po_qty, 0) AS pending_pos,
             ROUND((i.live_stock_qty * ${VALUATION_RATE_SQL}), 2) AS stock_valuation,
             ${STOCK_STATUS_SQL} AS stock_status
        FROM items i
        LEFT JOIN lookups u ON u.id = i.uom_id
        LEFT JOIN lookups d ON d.id = i.department_id
        LEFT JOIN lookups cc ON cc.id = i.cost_centre_id
        ${REQUISITION_ALLOCATION_JOIN}
        LEFT JOIN (
          SELECT qi.item_id,
                 SUM(CASE WHEN qi.status IN ('PENDING_QC', 'QC_IN_PROGRESS') THEN qi.received_qty ELSE 0 END) AS qc_pending_only_qty,
                 SUM(CASE WHEN qi.status = 'ON_HOLD' THEN CASE WHEN COALESCE(qi.hold_qty, 0) > 0 THEN qi.hold_qty ELSE GREATEST(0, qi.received_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.rework_qty, 0)) END ELSE 0 END) AS qc_hold_qty,
                 SUM(CASE WHEN qi.status = 'REWORK' THEN CASE WHEN COALESCE(qi.rework_qty, 0) > 0 THEN qi.rework_qty ELSE GREATEST(0, qi.received_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.hold_qty, 0)) END ELSE 0 END) AS qc_rework_qty,
                 SUM(CASE WHEN qi.status = 'QC_FAILED' THEN COALESCE(NULLIF(qi.rejected_qty, 0), qi.received_qty) WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION', 'ON_HOLD', 'REWORK') THEN COALESCE(qi.rejected_qty, 0) ELSE 0 END) AS qc_rejected_qty
            FROM qc_inspections qi
            JOIN grn_headers gh ON gh.id = qi.grn_id AND gh.status = 'POSTED'
            LEFT JOIN grn_lines gl ON gl.id = qi.grn_line_id
           WHERE gl.voided_at IS NULL
           GROUP BY qi.item_id
        ) qc ON qc.item_id = i.id
        LEFT JOIN (
          SELECT item_id, SUM(pending_grn_qty) AS pending_po_qty
            FROM v_po_line_balance
           WHERE is_receivable = TRUE
           GROUP BY item_id
        ) po ON po.item_id = i.id
        LEFT JOIN (
          SELECT item_id, SUM(pending_qty) AS pending_indent_qty
            FROM v_indent_line_balance
           WHERE indent_status IN ('APPROVED', 'PENDING_APPROVAL')
           GROUP BY item_id
        ) ind ON ind.item_id = i.id
        ${SHEET_RATE_JOIN}
       ${b.where()}
       ORDER BY i.item_code ASC
       LIMIT ${EXPORT_ROW_CAP + 1}
    `;

    const rows = await query<Record<string, unknown>>(selectSql, b.params);
    refuseTruncatedExport(rows.length);

    const headers = [
      'Item Code', 'Item Description', 'Category', 'Opening Stock', 'UOM', 'Department', 'Cost Centre',
      'Live Stock (Usable)', 'Allocated Stock', 'Available Stock', 'QC Rejected Qty', 'QC Hold Qty', 'Rework Qty', 'Pending QC Qty', 'Reorder Level',
      'Reorder Qty', 'Min Stock', 'Max Stock', 'Pending Indents', 'Pending POs', 'Valuation (INR)', 'Status',
    ];

    const csvRows = [headers.join(',')];
    for (const r of rows) {
      csvRows.push([
        csvText(r.item_code),
        csvText(r.item_description),
        csvText(r.category || 'GENERAL'),
        r.opening_stock,
        csvText(toShortUom(r.uom as string)),
        csvText(r.department),
        csvText(r.cost_centre),
        r.live_stock_qty,
        r.allocated_stock,
        r.available_stock,
        r.qc_rejected_qty,
        r.qc_hold_qty,
        r.qc_rework_qty,
        r.qc_pending_qty,
        r.reorder_level,
        r.reorder_qty,
        r.min_stock,
        r.max_stock,
        r.pending_indents,
        r.pending_pos,
        r.stock_valuation,
        r.stock_status,
      ].join(','));
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="inventory_stock_register.csv"');
    res.status(200).send(csvRows.join('\r\n'));
  }),
);

/* ── GET /inventory/ledger ──────────────────────────────────────────────────── */

const ledgerQuerySchema = listQuerySchema.extend({
  category: z.enum(['ALL', 'GENERAL', 'RM', 'FG', 'TRADING', 'WIP']).default('ALL'),
  itemId: csvIdArray,
  uomId: csvIdArray,
  txnType: z.string().optional(),
  fromDate: dateStr.optional(),
  toDate: dateStr.optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  // p3-invsync: advanced filters, each on what the ledger row holds (its MLN, supplier, PO line, location, who posted it).
  itemCode: z.string().trim().max(80).optional(),
  referenceNo: z.string().trim().max(80).optional(),
  referenceType: z.string().trim().max(40).optional(),
  mln: z.string().trim().max(80).optional(),
  supplier: z.string().trim().max(120).optional(),
  poNo: z.string().trim().max(80).optional(),
  indentNo: z.string().trim().max(80).optional(),
  direction: z.enum(['IN', 'OUT']).optional(),
  location: z.string().trim().max(120).optional(),
  employee: z.string().trim().max(120).optional(),
  sortBy: z.enum(['txnDate', 'itemCode', 'txnType', 'referenceNo', 'inwardQty', 'outwardQty', 'balanceQty']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

/** The movement ledger's filter, shared by the list and its export. */
function ledgerFilter(q: z.infer<typeof ledgerQuerySchema>): SqlBuilder {
  const b = new SqlBuilder();
  if (q.category && q.category !== 'ALL') {
    b.add('i.inventory_category = ?', q.category);
  }
  b.addIn('sl.item_id', q.itemId);
  b.addIn('sl.uom_id', q.uomId);
  if (q.txnType) {
    b.add('sl.txn_type = ?', q.txnType);
  }
  const dFrom = q.dateFrom || q.fromDate;
  const dTo = q.dateTo || q.toDate;
  if (dFrom) {
    b.add('sl.txn_date >= ?', dFrom);
  }
  if (dTo) {
    b.add('sl.txn_date <= ?', dTo);
  }
  // p3-invsync
  if (q.itemCode) b.add('upper(i.item_code) LIKE ?', `${q.itemCode.toUpperCase()}%`);
  if (q.referenceNo) b.add("upper(COALESCE(sl.reference_no, '')) LIKE ?", `${q.referenceNo.toUpperCase()}%`);
  if (q.referenceType) b.add('sl.reference_type = ?', q.referenceType);
  if (q.mln) b.add("upper(COALESCE(sl.mln_no, '')) LIKE ?", `${q.mln.toUpperCase()}%`);
  if (q.direction === 'IN') b.addRaw('sl.inward_qty > 0');
  else if (q.direction === 'OUT') b.addRaw('sl.outward_qty > 0');
  if (q.location) b.add('sl.location ILIKE ?', `%${q.location}%`);
  if (q.supplier) {
    const p = b.push(`%${q.supplier}%`);
    b.addRaw(`EXISTS (SELECT 1 FROM suppliers s WHERE s.id = sl.supplier_id AND s.supplier_name ILIKE ${p})`);
  }
  if (q.poNo) {
    const p = b.push(`${q.poNo.toUpperCase()}%`);
    b.addRaw(`EXISTS (SELECT 1 FROM purchase_order_lines pl JOIN purchase_order_headers ph ON ph.id = pl.po_id
                       WHERE pl.id = sl.po_line_id AND upper(ph.po_no) LIKE ${p})`);
  }
  if (q.indentNo) {
    // The indents a receipt's PO line was raised from (po_indent_sources, indexed on po_line_id).
    const p = b.push(`${q.indentNo.toUpperCase()}%`);
    b.addRaw(`EXISTS (SELECT 1 FROM po_indent_sources pis JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
                       WHERE pis.po_line_id = sl.po_line_id AND upper(ih.indent_no) LIKE ${p})`);
  }
  if (q.employee) {
    const p = b.push(`%${q.employee}%`);
    b.addRaw(`EXISTS (SELECT 1 FROM users ue WHERE ue.id = sl.created_by AND (ue.employee_name ILIKE ${p} OR ue.employee_id ILIKE ${p}))`);
  }
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(i.item_code) LIKE ${p} OR lower(i.item_description) LIKE ${p} OR lower(COALESCE(sl.reference_no, '')) LIKE ${p} OR lower(sl.txn_type) LIKE ${p})`,
    );
  }
  return b;
}

router.get(
  '/ledger',
  requireAnyPermission('inventory.view', 'auto_indent.view'),
  validateQuery(ledgerQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof ledgerQuerySchema>>(res);
    const b = ledgerFilter(q);

    const baseFrom = `
      FROM stock_ledger sl
      JOIN items i ON i.id = sl.item_id
      LEFT JOIN lookups u ON u.id = sl.uom_id
      LEFT JOIN users usr ON usr.id = sl.created_by
    `;

    const summaryRow = await queryOne<{
      total_count: string;
      total_inward: string;
      total_outward: string;
    }>(
      `SELECT
         COUNT(*)::int AS total_count,
         COALESCE(SUM(sl.inward_qty), 0)::numeric(18, 4) AS total_inward,
         COALESCE(SUM(sl.outward_qty), 0)::numeric(18, 4) AS total_outward
       ${baseFrom}
       ${b.where()}`,
      b.params,
    );

    const total = Number(summaryRow?.total_count ?? 0);
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const LEDGER_SORT: Record<NonNullable<typeof q.sortBy>, string> = {
      txnDate: 'sl.txn_date',
      itemCode: 'i.item_code',
      txnType: 'sl.txn_type',
      referenceNo: "COALESCE(sl.reference_no, '')",
      inwardQty: 'sl.inward_qty',
      outwardQty: 'sl.outward_qty',
      balanceQty: 'sl.balance_qty',
    };
    const ledgerDir = q.sortDir === 'asc' ? 'ASC' : 'DESC';
    const ledgerOrder = q.sortBy && q.sortBy !== 'txnDate'
      ? `${LEDGER_SORT[q.sortBy]} ${ledgerDir}, sl.id DESC`
      : q.sortBy === 'txnDate'
        ? `sl.txn_date ${ledgerDir}, sl.id ${ledgerDir}`
        : `sl.id ${ledgerDir}`;

    const selectSql = `
      SELECT sl.id, sl.item_id, i.item_code, i.item_description, i.inventory_category AS category,
             COALESCE(u.code, '') AS uom_code,
             sl.txn_type, sl.reference_type, sl.reference_id, sl.reference_no,
             -- p8: a GRN reference's financial year (GRN numbers restart every 1 April).
             CASE WHEN sl.reference_type = 'GRN'
                  THEN (SELECT rg.financial_year FROM grn_headers rg WHERE rg.id = sl.reference_id) END AS reference_financial_year,
             sl.inward_qty, sl.outward_qty, sl.balance_qty, sl.txn_date,
             sl.created_at, usr.employee_name AS created_by_name
       ${baseFrom}
       ${b.where()}
       ORDER BY ${ledgerOrder}
       LIMIT ${limit} OFFSET ${offset}
    `;

    const rows = await query<Record<string, unknown>>(selectSql, b.params);

    sendPage(res, rows.map((r) => ({ ...r, uom_code: toShortUom(r.uom_code as string) })), total, q.page, q.pageSize, {
      summary: {
        totalMovements: total,
        totalInward: Number(summaryRow?.total_inward ?? 0),
        totalOutward: Number(summaryRow?.total_outward ?? 0),
      },
    });
  }),
);

/* ── GET /inventory/ledger/export ───────────────────────────────────────────── */

router.get(
  '/ledger/export',
  requirePermission('inventory.export'),
  validateQuery(ledgerQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof ledgerQuerySchema>>(res);
    const b = ledgerFilter(q);

    const selectSql = `
      SELECT sl.id, sl.item_id, i.item_code, i.item_description, i.inventory_category AS category,
             COALESCE(u.code, '') AS uom_code,
             sl.txn_type, sl.reference_type, sl.reference_id, sl.reference_no,
             sl.inward_qty, sl.outward_qty, sl.balance_qty,
             -- A plain date: the CSV printed 'Fri Oct 16 2026 05:30:00 GMT+0530 (India Standard Time)'.
             to_char(sl.txn_date, 'YYYY-MM-DD') AS txn_date,
             sl.created_at, usr.employee_name AS created_by_name
        FROM stock_ledger sl
        JOIN items i ON i.id = sl.item_id
        LEFT JOIN lookups u ON u.id = sl.uom_id
        LEFT JOIN users usr ON usr.id = sl.created_by
       ${b.where()}
       ORDER BY sl.id DESC
       LIMIT ${EXPORT_ROW_CAP + 1}
    `;

    const rows = await query<Record<string, unknown>>(selectSql, b.params);
    refuseTruncatedExport(rows.length);

    const headers = [
      'Date', 'Time', 'Item Code', 'Item Description', 'Category', 'Movement Type',
      'Reference Doc', 'Inward Qty', 'Outward Qty', 'Balance Qty', 'UOM', 'Recorded By',
    ];

    const csvRows = [headers.join(',')];
    for (const r of rows) {
      const createdAt = new Date(r.created_at as string);
      const timeStr = createdAt.toLocaleTimeString('en-IN', { hour12: false });
      csvRows.push([
        r.txn_date,
        timeStr,
        csvText(r.item_code),
        csvText(r.item_description),
        csvText(r.category || 'GENERAL'),
        r.txn_type,
        csvText(r.reference_no || '—'),
        r.inward_qty,
        r.outward_qty,
        r.balance_qty,
        csvText(toShortUom(r.uom_code as string)),
        csvText(r.created_by_name || 'System'),
      ].join(','));
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="stock_movement_ledger.csv"');
    res.status(200).send(csvRows.join('\r\n'));
  }),
);

/* ── GET /inventory/adjustments ─────────────────────────────────────────────── */

const adjustmentQuerySchema = listQuerySchema.extend({
  category: z.enum(['ALL', 'GENERAL', 'RM', 'FG', 'TRADING', 'WIP']).default('ALL'),
  itemId: csvIdArray,
  fromDate: dateStr.optional(),
  toDate: dateStr.optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
});

router.get(
  '/adjustments',
  requireAnyPermission('inventory.view', 'auto_indent.view'),
  validateQuery(adjustmentQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof adjustmentQuerySchema>>(res);
    const b = new SqlBuilder();

    if (q.category && q.category !== 'ALL') {
      b.add('sa.category = ?', q.category);
    }
    b.addIn('sa.item_id', q.itemId);
    const dFrom = q.dateFrom || q.fromDate;
    const dTo = q.dateTo || q.toDate;
    if (dFrom) {
      b.add('sa.adjustment_date >= ?', dFrom);
    }
    if (dTo) {
      b.add('sa.adjustment_date <= ?', dTo);
    }
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(
        `(lower(sa.adjustment_no) LIKE ${p} OR lower(sa.item_code) LIKE ${p} OR lower(sa.item_description) LIKE ${p} OR lower(sa.reason) LIKE ${p})`,
      );
    }

    const countSql = `SELECT COUNT(*)::int AS n FROM stock_adjustments sa ${b.where()}`;
    const totalRow = await queryOne<{ n: number }>(countSql, b.params);
    const total = Number(totalRow?.n ?? 0);

    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const selectSql = `
      SELECT sa.*, u.employee_name AS created_by_name, app.employee_name AS approved_by_name
        FROM stock_adjustments sa
        LEFT JOIN users u ON u.id = sa.created_by
        LEFT JOIN users app ON app.id = sa.approved_by
       ${b.where()}
       ORDER BY sa.id DESC
       LIMIT ${limit} OFFSET ${offset}
    `;

    const rows = await query<Record<string, unknown>>(selectSql, b.params);
    sendPage(res, rows, total, q.page, q.pageSize);
  }),
);

/* ── GET /inventory/adjustments/book-stock/:id ──────────────────────────────── */

/** The book stock a physical count of a Purchase item is posted against: the same items row,
    found the same way (by id, active or not), that POST /adjustments locks and records as the
    count's system stock, so the count modal shows exactly that figure. The modal read it from
    the stock register, which lists active items only, so a count opened on a workspace row of
    an inactive item showed no book stock and could not be posted (T2 review of E2E S5-18:
    1,583 linked workspace rows point at inactive items on the 2026-10-17 copy, 918 of them
    holding stock). Same right as posting the count. */
router.get(
  '/adjustments/book-stock/:id',
  requirePermission('inventory.adjust'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const item = await queryOne<{ uom_code: string } & Record<string, unknown>>(
      `SELECT i.id AS item_id, i.item_code, i.item_description, i.inventory_category AS category,
              COALESCE(u.code, '') AS uom_code, i.is_active, i.live_stock_qty
         FROM items i
         LEFT JOIN lookups u ON u.id = i.uom_id
        WHERE i.id = $1`,
      [id],
    );
    if (!item) throw NotFoundError('Item');
    sendOk(res, { ...item, uom_code: toShortUom(item.uom_code) });
  }),
);

/* ── POST /inventory/adjustments ────────────────────────────────────────────── */

const createAdjustmentSchema = z.object({
  itemId: z.coerce.number().int().positive('Item selection is required.'),
  actualStockQty: z.union([z.number(), z.string()])
    .refine((v) => v !== '' && Number.isFinite(Number(v)), 'Actual stock must be a number.')
    .optional(),
  adjustmentQty: z.union([z.number(), z.string()])
    .refine((v) => v !== '' && Number.isFinite(Number(v)), 'Adjustment quantity must be a number.')
    .optional(),
  mode: z.enum(['TARGET', 'DELTA']).optional(),
  /** The book stock the counter was shown. The adjustment is recorded against the item's stock
      as it is when its row is locked, and the before/after figures are the audit record, so a
      count entered against another figure is refused rather than posted: a category workspace
      showed its sheet figure (6) as the book stock while the count was posted against 26, and
      the pre-filled count silently took the stock from 26 to 6 (E2E S5-18). Optional, so an
      existing caller that sends none posts as before. */
  expectedSystemQty: z.union([z.number(), z.string()])
    .refine((v) => v !== '' && Number.isFinite(Number(v)), 'The book stock shown must be a number.')
    .optional(),
  reason: z.string().trim().max(500).optional().default(''),
  findings: z.string().trim().max(1000).default(''),
  remarks: z.string().trim().max(1000).default(''),
  adjustmentDate: dateStr.default(() => dateStamp(new Date())),
}).refine(
  (b) => b.actualStockQty !== undefined || b.adjustmentQty !== undefined,
  { message: 'Provide either actual stock quantity or adjustment quantity.', path: ['actualStockQty'] },
).superRefine((b, ctx) => {
  // If mode is TARGET (or default) and actualStockQty is provided: physical count cannot be negative.
  if (b.mode !== 'DELTA' && b.adjustmentQty === undefined && b.actualStockQty !== undefined) {
    if (Number(b.actualStockQty) < 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['actualStockQty'], message: 'Physical stock count cannot be negative.' });
    }
  }
});

/* ── POST /inventory/adjustments/:id/reverse ────────────────────────────────── */
/* Undoes a physical-count adjustment with a STOCK_ADJUSTMENT_REVERSAL entry; the
   adjustment row stays, marked with who reversed it, when and why. */

const reverseSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

router.post(
  '/adjustments/:id/reverse',
  requirePermission('inventory.adjust'),
  idempotent(),
  validateBody(reverseSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof reverseSchema>;
    const result = await withTransaction(async (tx) => {
      const adj = await txQueryOne<{
        id: number; adjustment_no: string; item_id: number; item_code: string; adjustment_qty: string; reversed_at: string | null;
      }>(tx, 'SELECT id, adjustment_no, item_id, item_code, adjustment_qty, reversed_at FROM stock_adjustments WHERE id = $1 FOR UPDATE', [id]);
      if (!adj) throw NotFoundError('Stock adjustment');
      if (adj.reversed_at) throw BusinessRuleError(`Adjustment ${adj.adjustment_no} is already reversed.`);
      const item = await txQueryOne<{ uom_id: number | null }>(tx, 'SELECT uom_id FROM items WHERE id = $1', [adj.item_id]);
      const r = await reverseStockAdjustment(tx, { item_id: adj.item_id, uom_id: item?.uom_id ?? null }, adj.adjustment_qty,
        { adjustmentId: adj.id, adjustmentNo: adj.adjustment_no, date: dateStamp(new Date()), userId: req.user!.id, reason });
      await tx.query(
        'UPDATE stock_adjustments SET reversed_at = now(), reversed_by = $2, reversal_reason = $3 WHERE id = $1',
        [id, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CANCEL', entity: 'stock_adjustment', entityId: id, entityLabel: adj.adjustment_no,
        before: { stock: r.previousBalance }, after: { stock: r.newBalance, reason },
        message: `Adjustment ${adj.adjustment_no} (${adj.item_code}, ${adj.adjustment_qty}) reversed: ${r.previousBalance} -> ${r.newBalance}. Reason: ${reason}`,
      });
      return { adjustmentNo: adj.adjustment_no, itemCode: adj.item_code, itemId: adj.item_id, ...r };
    });
    kickReorderIndentCheck('STOCK_ADJUSTMENT', [Number(result.itemId)], req.user!.id);
    sendOk(res, { ...result, message: `Adjustment ${result.adjustmentNo} reversed. ${result.itemCode} stock is now ${result.newBalance}.` });
  }),
);

/* ── POST /inventory/transactions/:id/reverse — undo a movement entered in the ERP ─ */

router.post(
  '/transactions/:id/reverse',
  requirePermission('inventory.adjust'),
  idempotent(),
  validateBody(reverseSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof reverseSchema>;
    const result = await withTransaction(async (tx) => {
      const r = await reverseInventoryMovement(tx, id, { reason, userId: req.user!.id });
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CANCEL', entity: 'inventory_movement', entityId: id, entityLabel: r.txnNo,
        after: { reversedQty: r.reversedQty, itemStockAfter: r.itemStockAfter, reason },
        message: `Inventory movement ${r.txnNo} (${r.itemCode}) reversed; stock change undone: ${-r.reversedQty}. Reason: ${reason}`,
      });
      return r;
    });
    sendOk(res, { ...result, message: `${result.txnNo} reversed.` });
  }),
);

let stockNonnegDropped = false;
async function ensureStockNonnegDropped(tx?: Queryable) {
  if (stockNonnegDropped) return;
  try {
    const target = tx ?? { query };
    await target.query('ALTER TABLE items DROP CONSTRAINT IF EXISTS chk_items_live_stock_nonneg');
    stockNonnegDropped = true;
  } catch {
    // Ignore error
  }
}

router.post(
  '/adjustments',
  // Posting an adjustment changes stock directly: inventory.adjust only (it was
  // also open to auto_indent.approve, i.e. Purchase Heads).
  requirePermission('inventory.adjust'),
  idempotent(),
  validateBody(createAdjustmentSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createAdjustmentSchema>;

    const result = await withTransaction(async (tx) => {
      await ensureStockNonnegDropped(tx);
      const item = await txQueryOne<{
        id: number;
        item_code: string;
        item_description: string;
        inventory_category: string;
        uom_id: number | null;
        live_stock_qty: string;
      }>(
        tx,
        'SELECT id, item_code, item_description, inventory_category, uom_id, live_stock_qty FROM items WHERE id = $1 FOR UPDATE',
        [body.itemId],
      );
      if (!item) throw NotFoundError('Item');
      if (body.expectedSystemQty !== undefined && toQty(body.expectedSystemQty) !== toQty(item.live_stock_qty)) {
        throw ConflictError(
          `${item.item_code}'s book stock is ${Number(item.live_stock_qty)}, not ${Number(body.expectedSystemQty)} as shown when the count was entered. ` +
          'Nothing was posted: check the count against the current book stock before posting it.',
          { itemCode: item.item_code, bookStock: toQty(item.live_stock_qty), shown: toQty(body.expectedSystemQty) },
        );
      }

      const current = dec(item.live_stock_qty ?? '0');
      const given = (v: unknown) => v !== undefined && v !== null && v !== '';
      let targetStock: ReturnType<typeof dec>;

      if (body.mode === 'DELTA' || (given(body.adjustmentQty) && body.mode !== 'TARGET')) {
        // "Adjustment Quantity (Offset Delta)": the count screen takes the quantity entered
        // OFF the book stock and shows the result before it is posted (Live Stock = -0.05,
        // Adjustment = -0.05 -> Expected Stock = 0.00; book 10, adjustment 3 -> 7). The
        // adjustment stored below is the change in stock, the screen's "Variance": -3 there.
        // Only the adjustment quantity is read as an offset: without it, the actual stock
        // sent beside it (the screen's expected result) was read as one, posting another stock.
        if (!given(body.adjustmentQty)) {
          throw ValidationError('Enter the adjustment quantity to adjust the stock by.', [
            { field: 'adjustmentQty', message: 'Required when adjusting by a quantity.' },
          ]);
        }
        targetStock = current.minus(dec(body.adjustmentQty));
      } else if (given(body.actualStockQty)) {
        const inputVal = dec(body.actualStockQty);
        if (current.isNegative() && inputVal.equals(current)) {
          // The screen's rule: a negative book stock (-0.05) counted as that same figure
          // is cleared to 0.00.
          targetStock = dec(0);
        } else if (inputVal.isNegative()) {
          // A count is what is on the shelf, not a change: a negative one was read as an
          // offset (book 10, count -3 posted 7), where the screen shows a result of -3 and
          // will not post it.
          throw ValidationError('Physical stock count cannot be negative.', [
            { field: 'actualStockQty', message: 'Physical stock count cannot be negative.' },
          ]);
        } else {
          targetStock = inputVal;
        }
      } else {
        throw ValidationError('Provide either actual stock quantity or adjustment quantity.');
      }

      if (targetStock.isNegative()) {
        throw BusinessRuleError(
          `Resulting stock quantity cannot be negative (${toQty(targetStock)}).`,
          { itemCode: item.item_code, targetStock: toQty(targetStock) },
        );
      }

      const when = new Date(body.adjustmentDate || Date.now());
      const adjustmentNo = await nextDocumentNumber(tx, 'STOCK_ADJUSTMENT', when);
      const delta = targetStock.minus(current);
      const finalBalance = toQty(targetStock);

      const adjRow = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO stock_adjustments
           (adjustment_no, adjustment_date, item_id, item_code, item_description,
            category, system_stock_qty, actual_stock_qty, adjustment_qty,
            reason, findings, approved_by, approver_name, remarks, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         RETURNING id`,
        [
          adjustmentNo,
          body.adjustmentDate,
          item.id,
          item.item_code,
          item.item_description,
          item.inventory_category || 'GENERAL',
          toQty(current),
          finalBalance,
          toQty(delta),
          body.reason,
          body.findings,
          req.user!.id,
          req.user!.employeeName,
          body.remarks,
          req.user!.id,
        ],
      );

      const adjusted = await adjustStockPhysicalCount(
        tx,
        { item_id: item.id, uom_id: item.uom_id },
        finalBalance,
        {
          adjustmentId: adjRow!.id,
          adjustmentNo,
          adjustmentDate: body.adjustmentDate,
          reason: body.reason,
          findings: body.findings,
          userId: req.user!.id,
        },
      );

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'CREATE',
        entity: 'stock_adjustment',
        entityId: adjRow!.id,
        entityLabel: adjustmentNo,
        before: { systemStock: adjusted.previousBalance },
        after: { actualStock: adjusted.newBalance, delta: adjusted.deltaQty },
        message: `Physical stock adjustment ${adjustmentNo} for ${item.item_code}: ${adjusted.previousBalance} -> ${adjusted.newBalance} (delta ${adjusted.deltaQty}). Reason: ${body.reason}`,
      });

      return {
        id: adjRow!.id,
        adjustmentNo,
        itemCode: item.item_code,
        previousStock: adjusted.previousBalance,
        newStock: adjusted.newBalance,
        deltaQty: adjusted.deltaQty,
      };
    });

    sendCreated(res, {
      ...result,
      message: `Stock adjustment ${result.adjustmentNo} posted successfully for ${result.itemCode}.`,
    });
    kickReorderIndentCheck('STOCK_ADJUSTMENT', undefined, req.user!.id);
  }),
);

/* ── GET /inventory/requisition-queue ───────────────────────────────────────── */
/* available_stock_qty is the stock left for a line once the lines ahead of it in
   this queue (oldest requisition first, the order it is listed in) have taken
   theirs; the page reads a line as Sufficient when that covers its balance. It
   used to be live stock less EVERY open line's balance, this line's own included,
   so a line needing 2 with 3 on hand and nothing else waiting read 1 and
   "Shortage" (2026-10-17 E2E S4-07b), and an over-issued line counted as negative
   demand. Live stock less only the OTHER lines' balances calls a line covered only
   when the stock covers every open line of the item, so of two lines needing 6
   against 10 on hand both would read short, though the first can be issued now;
   in queue order the first reads 10 and the second 4. Every line in the window
   has a positive balance (the WHERE below), so nothing over-issued counts; the
   window still sums OPEN_LINE_BALANCE_SQL, the stock figures' own line balance,
   so the two cannot part again. */

/** p3-invsync: the queue's filters (all optional; without them the queue is unchanged). */
const requisitionQueueSchema = z.object({
  requisitionNo: z.string().trim().max(80).optional(),
  itemCode: z.string().trim().max(80).optional(),
  requester: z.string().trim().max(120).optional(),
  department: z.string().trim().max(120).optional(),
  category: z.enum(['GENERAL', 'RM', 'FG', 'TRADING', 'WIP']).optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  stock: z.enum(['AVAILABLE', 'SHORT']).optional(),
});

router.get(
  '/requisition-queue',
  requireAnyPermission('inventory.view', 'requisition.issue', 'auto_indent.view'),
  asyncHandler(async (req, res) => {
    const f = requisitionQueueSchema.parse(req.query);
    const b = new SqlBuilder();
    // Applied around the queue, not inside it: each line's available stock is computed in queue order
    // over EVERY open line, and a filter inside would leave earlier claims on the same item out of it.
    if (f.requisitionNo) b.add('upper(q.requisition_no) LIKE ?', `${f.requisitionNo.toUpperCase()}%`);
    if (f.itemCode) b.add('upper(q.item_code) LIKE ?', `${f.itemCode.toUpperCase()}%`);
    if (f.requester) {
      b.add("(COALESCE(q.requester_name, '') || ' ' || COALESCE(q.employee_name, '') || ' ' || COALESCE(q.employee_code, '')) ILIKE ?", `%${f.requester}%`);
    }
    if (f.department) b.add('q.department_name ILIKE ?', `%${f.department}%`);
    b.add('q.category = ?', f.category);
    b.add('q.requisition_date >= ?', f.dateFrom);
    b.add('q.requisition_date <= ?', f.dateTo);
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM (SELECT h.id AS requisition_id,
              h.requisition_no,
              h.requisition_date,
              h.department_id,
              COALESCE(d.name, '') AS department_name,
              h.cost_centre_id,
              COALESCE(cc.name, '') AS cost_centre_name,
              u.employee_name AS requester_name,
              h.employee_name,
              h.employee_code,
              h.status,
              'APPROVED' AS hod_status,
              rl.id AS requisition_line_id,
              rl.line_no,
              rl.item_id,
              rl.item_code,
              rl.item_description,
              rl.requested_qty,
              COALESCE(v.issued_qty, 0) AS issued_qty,
              (rl.requested_qty - COALESCE(v.issued_qty, 0)) AS balance_to_issue,
              COALESCE(lu.code, '') AS uom_code,
              i.inventory_category AS category,
              i.live_stock_qty,
              GREATEST(0, i.live_stock_qty - COALESCE(SUM(${OPEN_LINE_BALANCE_SQL}) OVER (
                PARTITION BY rl.item_id
                ORDER BY h.requisition_date, h.id, rl.line_no
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
              ), 0)) AS available_stock_qty
         FROM requisition_lines rl
         JOIN requisition_headers h ON h.id = rl.requisition_id
         JOIN items i ON i.id = rl.item_id
         LEFT JOIN lookups d ON d.id = h.department_id
         LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
         LEFT JOIN lookups lu ON lu.id = rl.uom_id
         LEFT JOIN users u ON u.id = h.requester_user_id
         LEFT JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
        WHERE h.status IN ('APPROVED', 'PARTIALLY_ISSUED')
          AND (rl.requested_qty - COALESCE(v.issued_qty, 0)) > 0
          AND rl.short_closed_at IS NULL
      ) q ${b.where()}
        ORDER BY q.requisition_date ASC, q.requisition_id ASC, q.line_no ASC`,
      b.params,
    );

    // The stock filter reads the queue-order availability computed above (it depends on the rows before).
    const out = f.stock === 'AVAILABLE' ? rows.filter((r) => Number(r.available_stock_qty) >= Number(r.balance_to_issue))
      : f.stock === 'SHORT' ? rows.filter((r) => Number(r.available_stock_qty) < Number(r.balance_to_issue))
        : rows;
    sendOk(res, out.map((r) => ({ ...r, uom_code: toShortUom(r.uom_code as string) })));
  }),
);

/* ── POST /inventory/auto-indent/generate ───────────────────────────────────── */

/** A suggestion stays open until it is converted, ordered or rejected. The scan treated only
    SUGGESTED, PENDING_APPROVAL, STORE_APPROVED and PURCHASE_APPROVED as open, but a Purchase
    Head's approval sets APPROVED, so every later scan added another suggestion for the same
    shortage next to the approved one, and both could become indents (E2E S5-13b). */
const CLOSED_AUTO_INDENT_STATUSES = ['CONVERTED', 'ORDERED', 'REJECTED'];
/** The statuses the reject route takes a suggestion from, and the convert route. */
const REJECTABLE_AUTO_INDENT_STATUSES = ['SUGGESTED', 'PENDING_APPROVAL', 'STORE_APPROVED', 'PURCHASE_APPROVED', 'APPROVED', 'NEEDS_CONFIG'];
const CONVERTIBLE_AUTO_INDENT_STATUSES = ['APPROVED', 'PURCHASE_APPROVED'];

/** Another open suggestion for the same item, if any. Scans before the open-status fix above
    left a second open suggestion for a shortage next to an approved one (E2E S5-13b); while
    two are open neither is approved further nor converted, so the shortage becomes one indent. */
async function otherOpenSuggestion(tx: Queryable, itemId: number, id: number): Promise<{ id: number; status: string } | null> {
  return txQueryOne<{ id: number; status: string }>(
    tx,
    `SELECT id, status FROM auto_indents
      WHERE item_id = $1 AND id <> $2 AND status <> ALL($3::text[])
      ORDER BY id
      LIMIT 1`,
    [itemId, id, CLOSED_AUTO_INDENT_STATUSES],
  );
}

const duplicateSuggestionError = (itemCode: string, other: { id: number; status: string }) =>
  ConflictError(
    `Another suggestion for ${itemCode} (no. ${other.id}, ${other.status.replace(/_/g, ' ').toLowerCase()}) is open for the same shortage. ` +
    'Reject one of the two first, so the shortage becomes one indent.',
    { duplicateId: other.id, duplicateStatus: other.status },
  );

router.post(
  ['/auto-indent/generate', '/auto-indents/generate'],
  requireAnyPermission('auto_indent.config', 'auto_indent.approve'),
  asyncHandler(async (req, res) => {
    const candidateSql = `
      SELECT i.id AS item_id,
             i.item_code,
             i.item_description,
             u.id AS uom_id,
             COALESCE(u.code, '') AS uom_code,
             d.id AS department_id,
             COALESCE(d.name, '') AS department_name,
             cc.id AS cost_centre_id,
             COALESCE(cc.name, '') AS cost_centre_name,
             i.live_stock_qty,
             COALESCE(req.allocated_qty, 0) AS allocated_stock,
             GREATEST(0, i.live_stock_qty - COALESCE(req.allocated_qty, 0)) AS available_stock,
             COALESCE(qc.qc_pending_only_qty, 0) AS qc_pending_qty,
             COALESCE(qc.qc_hold_qty, 0) AS qc_hold_qty,
             COALESCE(qc.qc_rework_qty, 0) AS qc_rework_qty,
             COALESCE(qc.qc_rejected_qty, 0) AS qc_rejected_qty,
             COALESCE(i.min_stock, 0) AS min_stock,
             i.max_stock,
             COALESCE(i.reorder_level, 0) AS reorder_level,
             COALESCE(i.reorder_qty, 0) AS reorder_qty,
             COALESCE(ind.pending_indent_qty, 0) AS pending_indent_qty,
             COALESCE(po.pending_po_qty, 0) AS pending_po_qty
        FROM items i
        LEFT JOIN lookups u ON u.id = i.uom_id
        LEFT JOIN lookups d ON d.id = i.department_id
        LEFT JOIN lookups cc ON cc.id = i.cost_centre_id
        ${REQUISITION_ALLOCATION_JOIN}
        LEFT JOIN (
          SELECT qi.item_id,
                 SUM(CASE WHEN qi.status IN ('PENDING_QC', 'QC_IN_PROGRESS') THEN qi.received_qty ELSE 0 END) AS qc_pending_only_qty,
                 SUM(CASE WHEN qi.status = 'ON_HOLD' THEN CASE WHEN COALESCE(qi.hold_qty, 0) > 0 THEN qi.hold_qty ELSE GREATEST(0, qi.received_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.rework_qty, 0)) END ELSE 0 END) AS qc_hold_qty,
                 SUM(CASE WHEN qi.status = 'REWORK' THEN CASE WHEN COALESCE(qi.rework_qty, 0) > 0 THEN qi.rework_qty ELSE GREATEST(0, qi.received_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.hold_qty, 0)) END ELSE 0 END) AS qc_rework_qty,
                 SUM(CASE WHEN qi.status = 'QC_FAILED' THEN COALESCE(NULLIF(qi.rejected_qty, 0), qi.received_qty) WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION', 'ON_HOLD', 'REWORK') THEN COALESCE(qi.rejected_qty, 0) ELSE 0 END) AS qc_rejected_qty
            FROM qc_inspections qi
            JOIN grn_headers gh ON gh.id = qi.grn_id AND gh.status = 'POSTED'
            LEFT JOIN grn_lines gl ON gl.id = qi.grn_line_id
           WHERE gl.voided_at IS NULL
           GROUP BY qi.item_id
        ) qc ON qc.item_id = i.id
        -- Drafts included, as in the register: a draft PO holds its indents' quantity, so
        -- without it that supply would be suggested again.
        LEFT JOIN (
          SELECT item_id, SUM(pending_grn_qty) AS pending_po_qty
            FROM v_po_line_balance
           WHERE is_receivable = TRUE
           GROUP BY item_id
        ) po ON po.item_id = i.id
       WHERE i.deleted_at IS NULL AND i.is_active = TRUE
         AND (
           (COALESCE(i.reorder_level, 0) > 0 AND GREATEST(0, i.live_stock_qty - COALESCE(req.allocated_qty, 0)) <= i.reorder_level)
           OR
           (COALESCE(i.min_stock, 0) > 0 AND GREATEST(0, i.live_stock_qty - COALESCE(req.allocated_qty, 0)) < i.min_stock)
         )
    `;

    const candidates = await query<{
      item_id: number; item_code: string; item_description: string;
      uom_id: number | null; uom_code: string;
      department_id: number | null; department_name: string;
      cost_centre_id: number | null; cost_centre_name: string;
      live_stock_qty: string; allocated_stock: string; available_stock: string;
      min_stock: string; max_stock: string | null; reorder_level: string; reorder_qty: string;
      pending_indent_qty: string; pending_po_qty: string;
    }>(candidateSql);

    let generated = 0;

    await withTransaction(async (tx) => {
      for (const item of candidates) {
        // Skip an item that already has an open suggestion, approved or not.
        const existing = await txQueryOne<{ id: number }>(
          tx,
          `SELECT id FROM auto_indents
            WHERE item_id = $1 AND status <> ALL($2::text[])
            LIMIT 1`,
          [item.item_id, CLOSED_AUTO_INDENT_STATUSES],
        );
        if (existing) continue;

        const available = Number(item.available_stock);
        const minStock = Number(item.min_stock);
        const reorderLevel = Number(item.reorder_level);
        const reorderQty = Number(item.reorder_qty);
        const maxStock = item.max_stock != null ? Number(item.max_stock) : null;
        const pipeline = Number(item.pending_indent_qty) + Number(item.pending_po_qty);
        const effectiveAvailable = available + pipeline;

        // Skip if pipeline already covers minimum stock and reorder level
        if (minStock > 0 && effectiveAvailable >= minStock) {
          if (reorderLevel <= 0 || effectiveAvailable > reorderLevel) {
            continue;
          }
        } else if (reorderLevel > 0 && effectiveAvailable > reorderLevel) {
          continue;
        }

        // Target calculation: replenish up to max_stock, or reorder_level / min_stock
        const target = maxStock != null && maxStock > minStock ? maxStock : (reorderLevel > 0 ? reorderLevel : minStock);
        const shortfall = target - effectiveAvailable;
        if (shortfall <= 0) continue;

        const suggestedQty = Math.max(reorderQty > 0 ? reorderQty : 0, Math.max(1, shortfall));

        const reason = available < minStock
          ? 'Below Minimum Stock'
          : available <= reorderLevel
            ? 'Below Reorder Level'
            : 'Safety Stock Replenishment';

        await tx.query(
          `INSERT INTO auto_indents
             (item_id, item_code, item_name, eligible_stock, min_stock, max_stock,
              reorder_level, suggested_qty, uom_id, uom_code, department_id, department_name,
              cost_centre_id, cost_centre_name, reason, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'PENDING_APPROVAL')`,
          [
            item.item_id, item.item_code, item.item_description,
            available, minStock, maxStock, reorderLevel, suggestedQty,
            item.uom_id, toShortUom(item.uom_code), item.department_id, item.department_name,
            item.cost_centre_id, item.cost_centre_name, reason,
          ],
        );
        generated += 1;
      }

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'CREATE',
        entity: 'auto_indent',
        entityId: null,
        entityLabel: 'Stock Replenishment Run',
        after: { generatedCount: generated, candidatesEvaluated: candidates.length },
        message: `Generated ${generated} automatic indent suggestion(s) from stock audit.`,
      });
    });

    sendOk(res, {
      candidates: candidates.length,
      generated,
      message: generated > 0
        ? `Successfully generated ${generated} automatic indent suggestions.`
        : 'All items are currently at or above safe stock levels. No new indents needed.',
    });
  }),
);

router.post(
  '/reorder-indents/run',
  requireAnyPermission('auto_indent.generate', 'indent.create', 'inventory.adjust'),
  asyncHandler(async (req, res) => {
    const result = await runReorderIndentCheck({
      triggerEvent: 'MANUAL_RECONCILIATION',
      triggeredByUserId: req.user!.id,
    });
    const indentsCreated = result.createdIndents.length;
    const indentsUpdated = result.updatedLinesCount;
    const flaggedNeedsConfig = result.flaggedCount;
    const evaluated = result.evaluatedCount;
    sendOk(res, {
      ...result,
      indentsCreated,
      indentsUpdated,
      flaggedNeedsConfig,
      evaluated,
      message:
        indentsCreated > 0 || indentsUpdated > 0
          ? `Reorder check complete: processed ${indentsCreated} merged indent group(s), updated ${indentsUpdated} line(s), flagged ${flaggedNeedsConfig} for configuration.`
          : `Reorder check complete across ${evaluated} item(s): ${flaggedNeedsConfig} flagged for configuration.`,
    });
  }),
);

/* ── GET /inventory/reorder-indents — Auto Reorder Indents & all item details ─ */

router.get(
  '/reorder-indents',
  requirePermission('auto_indent.view'),
  validateQuery(listQuerySchema.extend({
    status: z.string().optional(),
    indentTypeId: csvIdArray,
  })),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof listQuerySchema> & { status?: string; indentTypeId?: number[] }>(res);
    const b = new SqlBuilder();
    b.addRaw(`h.indent_source = 'AUTO_REORDER'`);
    if (q.status) b.add('h.status = ?', q.status);
    b.addIn('h.indent_type_id', q.indentTypeId);
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(
        `(lower(h.indent_no) LIKE ${p} OR lower(COALESCE(it.name, '')) LIKE ${p} OR lower(COALESCE(d.name, '')) LIKE ${p} OR EXISTS (
           SELECT 1 FROM purchase_indent_lines pl
            WHERE pl.indent_id = h.id AND (lower(pl.item_code) LIKE ${p} OR lower(pl.item_description) LIKE ${p})
         ))`,
      );
    }

    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*)::int AS n
         FROM purchase_indent_headers h
         LEFT JOIN lookups it ON it.id = h.indent_type_id
         LEFT JOIN lookups d  ON d.id  = h.department_id
       ${b.where()}`,
      b.params,
    );
    const total = Number(totalRow?.n ?? 0);

    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const headers = await query<Record<string, unknown>>(
      `SELECT h.id, h.indent_no, h.indent_date, h.indent_time, h.financial_year,
              h.status, h.indent_source, h.auto_trigger_event, h.remarks, h.created_at,
              h.indent_type_id, COALESCE(it.name, '') AS indent_type_name,
              h.department_id, COALESCE(d.name, '') AS department_name,
              h.cost_centre_id, COALESCE(cc.name, '') AS cost_centre_name,
              COALESCE(hb.line_count, 0) AS line_count,
              COALESCE(hb.total_indent_qty, 0) AS total_indent_qty,
              COALESCE(hb.total_ordered_qty, 0) AS total_ordered_qty,
              COALESCE(hb.total_pending_po_qty, hb.total_pending_qty, 0) AS total_pending_qty
         FROM purchase_indent_headers h
         LEFT JOIN lookups it ON it.id = h.indent_type_id
         LEFT JOIN lookups d  ON d.id  = h.department_id
         LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
         LEFT JOIN v_indent_header_balance hb ON hb.indent_id = h.id
        ${b.where()}
        ORDER BY h.created_at DESC, h.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    const ids = headers.map((h) => Number(h.id));
    const linesByIndent = new Map<number, Record<string, unknown>[]>();
    if (ids.length > 0) {
      const lineRows = await query<Record<string, unknown>>(
        `SELECT l.id AS indent_line_id, l.indent_id, l.line_no, l.item_id, l.item_code,
                COALESCE(NULLIF(i.item_name, ''), l.item_description) AS item_name,
                l.item_description, COALESCE(l.item_specification, i.item_specification, '') AS item_specification,
                COALESCE(u.code, '') AS uom_code,
                l.indent_qty,
                COALESCE(vb.ordered_qty, 0) AS ordered_qty,
                COALESCE(vb.pending_po_qty, vb.pending_qty, l.indent_qty) AS pending_qty,
                vb.line_status,
                l.line_source, l.trigger_available_stock, l.trigger_reorder_level,
                l.trigger_max_stock, l.trigger_pipeline_qty, l.trigger_reason, l.auto_generated_at,
                COALESCE(i.live_stock_qty, 0) AS current_live_stock,
                i.reorder_level, i.max_stock, i.reorder_qty, i.min_stock,
                COALESCE(i.is_imported, FALSE) AS is_imported,
                COALESCE(i.imported_status, 'NO') AS imported_status
           FROM purchase_indent_lines l
           JOIN items i ON i.id = l.item_id
           LEFT JOIN lookups u ON u.id = COALESCE(l.uom_id, i.uom_id)
           LEFT JOIN v_indent_line_balance vb ON vb.indent_line_id = l.id
          WHERE l.indent_id = ANY($1::bigint[])
          ORDER BY l.indent_id, l.line_no ASC`,
        [ids],
      );
      for (const r of lineRows) {
        const key = Number(r.indent_id);
        const list = linesByIndent.get(key) ?? [];
        list.push({ ...r, uom_code: toShortUom(String(r.uom_code ?? '')) });
        linesByIndent.set(key, list);
      }
    }

    sendPage(
      res,
      headers.map((h) => ({ ...h, lines: linesByIndent.get(Number(h.id)) ?? [] })),
      total,
      q.page,
      q.pageSize,
    );
  }),
);

/* ── GET /inventory/auto-indents ────────────────────────────────────────────── */

/** A store user approves a suggestion for the store (to STORE_APPROVED); a Purchase Head or
    Super Admin approves it outright, also once the store has. */
const isStoreOnlyApprover = (roles: readonly string[]): boolean =>
  roles.includes('STORE_USER') && !roles.includes('PURCHASE_HEAD') && !roles.includes('SUPER_ADMIN');

/** The statuses a user may approve a suggestion from: the approve route's rule. The list sends
    each row's can_approve from it, so the queue offers Approve only where approving works: a store
    user was offered Approve on a store-approved suggestion and got a 422 (E2E S5-09b). */
const approvableAutoIndentStatuses = (roles: readonly string[]): readonly string[] =>
  isStoreOnlyApprover(roles) ? ['SUGGESTED', 'PENDING_APPROVAL'] : ['SUGGESTED', 'PENDING_APPROVAL', 'STORE_APPROVED'];

const autoIndentListSchema = listQuerySchema.extend({
  status: z.string().optional(),
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  itemId: csvIdArray,
  uomId: csvIdArray,
  hodId: csvIdArray,
  userId: csvIdArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
});

function buildAutoIndentFilter(q: z.infer<typeof autoIndentListSchema>): SqlBuilder {
  const b = new SqlBuilder();
  if (q.status) {
    const statuses = q.status.split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.length > 0) b.addIn('ai.status', statuses);
  }
  b.addIn('ai.department_id', q.departmentId);
  b.addIn('ai.cost_centre_id', q.costCentreId);
  b.addIn('ai.item_id', q.itemId);
  b.addIn('ai.approved_by_user_id', q.userId);
  if (q.hodId && q.hodId.length > 0) {
    const p = b.push(q.hodId);
    b.addRaw(`EXISTS (SELECT 1 FROM lookups d WHERE d.id = ai.department_id AND (d.extra->>'hodUserId')::bigint = ANY(${p}))`);
  }
  if (q.dateFrom) b.add('ai.created_at >= ?::timestamptz', toKolkataStartOfDay(q.dateFrom));
  if (q.dateTo) b.add('ai.created_at <= ?::timestamptz', toKolkataEndOfDay(q.dateTo));

  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(ai.item_code) LIKE ${p} OR lower(ai.item_name) LIKE ${p} OR lower(ai.department_name) LIKE ${p})`,
    );
  }
  return b;
}

router.get(
  '/auto-indents',
  requirePermission('auto_indent.view'),
  validateQuery(autoIndentListSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof autoIndentListSchema>>(res);
    const b = buildAutoIndentFilter(q);
    const decides = req.user!.permissions.has('auto_indent.approve');
    const approvable = decides ? approvableAutoIndentStatuses(req.user!.roles) : [];
    const converts = req.user!.permissions.has('indent.create');

    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM auto_indents ai ${b.where()}`,
      b.params,
    );
    const total = Number(totalRow?.n ?? 0);

    const totalsRow = await queryOne<{
      total_qty: string;
      pending_count: string;
      approved_count: string;
      converted_count: string;
    }>(
      `SELECT
         COALESCE(SUM(ai.suggested_qty), 0) AS total_qty,
         COUNT(CASE WHEN ai.status = 'PENDING_APPROVAL' THEN 1 END) AS pending_count,
         COUNT(CASE WHEN ai.status IN ('STORE_APPROVED','PURCHASE_APPROVED','APPROVED') THEN 1 END) AS approved_count,
         COUNT(CASE WHEN ai.status = 'CONVERTED' THEN 1 END) AS converted_count
       FROM auto_indents ai
       ${b.where()}`,
      b.params,
    );

    const closed = b.push(CLOSED_AUTO_INDENT_STATUSES);
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    // The other open suggestion for the row's item, if any (otherOpenSuggestion): approve and
    // convert refuse both rows of such a pair, reject takes either.
    const rows = await query<{ status: string; open_duplicate_id: number | null; uom_code: string | null }>(
      `SELECT ai.*,
              COALESCE(NULLIF(ai.uom_code, ''), u.code, '') AS uom_code,
              COALESCE(it.name, ai.indent_type_name, '') AS resolved_indent_type_name,
              COALESCE(i.live_stock_qty, 0) AS current_live_stock,
              COALESCE(req.allocated_qty, 0) AS allocated_stock_qty,
              GREATEST(0, COALESCE(i.live_stock_qty, 0) - COALESCE(req.allocated_qty, 0)) AS current_available_stock,
              i.reorder_qty AS item_reorder_qty,
              COALESCE(i.max_stock, ai.max_stock) AS resolved_max_stock,
              COALESCE(i.is_imported, FALSE) AS is_imported,
              COALESCE(i.imported_status, 'NO') AS imported_status,
              COALESCE(po.pending_po_qty, 0) AS pending_po_qty,
              COALESCE(ind.open_indent_qty, 0) AS open_indent_qty,
              dup.id AS open_duplicate_id,
              dup.status AS open_duplicate_status
         FROM auto_indents ai
         LEFT JOIN items i ON i.id = ai.item_id
         LEFT JOIN lookups u ON u.id = i.uom_id
         LEFT JOIN lookups it ON it.id = COALESCE(ai.indent_type_id, i.indent_type_id)
         ${REQUISITION_ALLOCATION_JOIN}
         LEFT JOIN (
           SELECT item_id, SUM(pending_grn_qty) AS pending_po_qty
             FROM v_po_line_balance
            WHERE is_receivable = TRUE
            GROUP BY item_id
         ) po ON po.item_id = ai.item_id
         LEFT JOIN (
           SELECT item_id, SUM(pending_qty) AS open_indent_qty
             FROM v_indent_line_balance
            WHERE indent_status IN ('APPROVED', 'PENDING_APPROVAL') AND is_closed = FALSE
            GROUP BY item_id
         ) ind ON ind.item_id = ai.item_id
         LEFT JOIN LATERAL (
           SELECT d.id, d.status FROM auto_indents d
            WHERE d.item_id = ai.item_id AND d.id <> ai.id
              AND d.status <> ALL(${closed}::text[]) AND ai.status <> ALL(${closed}::text[])
            ORDER BY d.id
            LIMIT 1
         ) dup ON TRUE
       ${b.where()}
       ORDER BY
         CASE ai.status
            WHEN 'NEEDS_CONFIG' THEN 0
            WHEN 'PENDING_APPROVAL' THEN 1
            WHEN 'STORE_APPROVED' THEN 2
            WHEN 'PURCHASE_APPROVED' THEN 3
            WHEN 'APPROVED' THEN 4
            WHEN 'CONVERTED' THEN 5
            ELSE 6
          END,
          ai.created_at DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    // Each action the queue offers is the route's own rule for this user and row. Reject was
    // offered only before approval, so once both rows of a duplicate pair were approved neither
    // could be converted (409) nor rejected on screen (T2 review of E2E S5-13b).
    const actions = (r: { status: string; open_duplicate_id: number | null }) => ({
      can_approve: approvable.includes(r.status) && r.open_duplicate_id === null,
      can_reject: decides && REJECTABLE_AUTO_INDENT_STATUSES.includes(r.status),
      can_convert: converts && CONVERTIBLE_AUTO_INDENT_STATUSES.includes(r.status) && r.open_duplicate_id === null,
    });
    sendPage(res, rows.map((r) => ({ ...r, ...actions(r) })), total, q.page, q.pageSize, {
      totals: {
        totalSuggestions: total,
        totalSuggestedQty: Number(totalsRow?.total_qty ?? 0),
        pendingCount: Number(totalsRow?.pending_count ?? 0),
        approvedCount: Number(totalsRow?.approved_count ?? 0),
        convertedCount: Number(totalsRow?.converted_count ?? 0),
      },
    });
  }),
);

/* ── GET /inventory/auto-indents/stats ───────────────────────────────────────── */

router.get(
  '/auto-indents/stats',
  requirePermission('auto_indent.view'),
  validateQuery(autoIndentListSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof autoIndentListSchema>>(res);
    const b = buildAutoIndentFilter(q);
    const counts = await query<{ status: string; n: string }>(
      `SELECT ai.status, COUNT(*)::int AS n FROM auto_indents ai ${b.where()} GROUP BY ai.status`,
      b.params,
    );
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, Number(c.n)]));
    const reorderHeaders = await queryOne<{ docs: string; lines: string }>(
      `SELECT COUNT(DISTINCT h.id)::int AS docs,
              COUNT(l.id)::int AS lines
         FROM purchase_indent_headers h
         LEFT JOIN purchase_indent_lines l ON l.indent_id = h.id
        WHERE h.indent_source = 'AUTO_REORDER'`,
    );

    sendOk(res, {
      pending: (byStatus.PENDING_APPROVAL ?? 0) + (byStatus.STORE_APPROVED ?? 0),
      storeApproved: byStatus.STORE_APPROVED ?? 0,
      approved: (byStatus.PURCHASE_APPROVED ?? 0) + (byStatus.APPROVED ?? 0),
      converted: (byStatus.CONVERTED ?? 0) + (byStatus.ORDERED ?? 0),
      rejected: byStatus.REJECTED ?? 0,
      needsConfig: byStatus.NEEDS_CONFIG ?? 0,
      autoReorderIndents: Number(reorderHeaders?.docs ?? 0),
      autoReorderLines: Number(reorderHeaders?.lines ?? 0),
      total: Object.values(byStatus).reduce((a, b) => a + b, 0),
    });
  }),
);

/* ── POST /inventory/auto-indents/:id/approve ───────────────────────────────── */

router.post(
  '/auto-indents/:id/approve',
  requirePermission('auto_indent.approve'),
  validateBody(z.object({ remarks: z.string().trim().max(500).optional() })),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const storeOnly = isStoreOnlyApprover(req.user!.roles);

    const result = await withTransaction(async (tx) => {
      const ai = await txQueryOne<{
        id: number; item_id: number; item_code: string; status: string;
      }>(
        tx, 'SELECT id, item_id, item_code, status FROM auto_indents WHERE id = $1 FOR UPDATE', [id],
      );
      if (!ai) throw NotFoundError('Auto Indent');
      // A suggestion only moves forward: store approval, then purchase approval. Without
      // this check a rejected or converted suggestion could be approved again and then
      // converted a second time into a duplicate indent (2026-10-16 audit).
      if (!approvableAutoIndentStatuses(req.user!.roles).includes(ai.status)) {
        throw BusinessRuleError(`Auto indent for ${ai.item_code} is ${ai.status.replace(/_/g, ' ').toLowerCase()} and cannot be approved now.`);
      }
      // Approving the second of two open suggestions for one shortage left both approved, and
      // then neither converts (T2 review of E2E S5-13b): one of them is rejected first.
      const other = await otherOpenSuggestion(tx, ai.item_id, id);
      if (other) throw duplicateSuggestionError(ai.item_code, other);

      const nextStatus = storeOnly ? 'STORE_APPROVED' : 'APPROVED';

      await tx.query(
        `UPDATE auto_indents
            SET status = $2,
                approver_id = $3,
                approver_name = $4,
                approved_at = now(),
                updated_at = now()
          WHERE id = $1`,
        [id, nextStatus, req.user!.id, req.user!.employeeName],
      );

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'APPROVE',
        entity: 'auto_indent',
        entityId: id,
        entityLabel: ai.item_code,
        before: { status: ai.status },
        after: { status: nextStatus },
        message: `Auto indent for ${ai.item_code} approved to ${nextStatus}.`,
      });

      return { id, itemCode: ai.item_code, status: nextStatus };
    });

    sendOk(res, {
      ...result,
      message: `Auto indent suggestion for ${result.itemCode} approved (${result.status.replace(/_/g, ' ')}).`,
    });
  }),
);

/* ── POST /inventory/auto-indents/:id/reject ────────────────────────────────── */

router.post(
  '/auto-indents/:id/reject',
  requirePermission('auto_indent.approve'),
  validateBody(z.object({ reason: z.string().trim().max(500).optional().default('') })),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as { reason: string };

    const result = await withTransaction(async (tx) => {
      const ai = await txQueryOne<{ id: number; item_code: string; status: string }>(
        tx, 'SELECT id, item_code, status FROM auto_indents WHERE id = $1 FOR UPDATE', [id],
      );
      if (!ai) throw NotFoundError('Auto Indent');
      if (!REJECTABLE_AUTO_INDENT_STATUSES.includes(ai.status)) {
        throw BusinessRuleError(`Auto indent for ${ai.item_code} is ${ai.status.replace(/_/g, ' ').toLowerCase()} and cannot be rejected now.`);
      }

      await tx.query(
        `UPDATE auto_indents
            SET status = 'REJECTED',
                rejection_reason = $2,
                approver_id = $3,
                approver_name = $4,
                updated_at = now()
          WHERE id = $1`,
        [id, reason, req.user!.id, req.user!.employeeName],
      );

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'REJECT',
        entity: 'auto_indent',
        entityId: id,
        entityLabel: ai.item_code,
        before: { status: ai.status },
        after: { status: 'REJECTED', reason },
        message: `Auto indent for ${ai.item_code} rejected: ${reason}`,
      });

      return { id, itemCode: ai.item_code };
    });

    sendOk(res, {
      ...result,
      message: `Auto indent suggestion for ${result.itemCode} rejected.`,
    });
  }),
);

/* ── POST /inventory/auto-indents/:id/convert ───────────────────────────────── */

router.post(
  '/auto-indents/:id/convert',
  requirePermission('indent.create'),
  idempotent(),
  asyncHandler(async (req, res) => {
    const id = idParam(req);

    const result = await withTransaction(async (tx) => {
      const ai = await txQueryOne<{
        id: number; item_id: number; item_code: string; item_name: string;
        suggested_qty: string; uom_id: number | null; department_id: number | null;
        cost_centre_id: number | null; status: string;
      }>(
        tx, 'SELECT * FROM auto_indents WHERE id = $1 FOR UPDATE', [id],
      );
      if (!ai) throw NotFoundError('Auto Indent');

      if (ai.status === 'CONVERTED' || ai.status === 'ORDERED') {
        throw BusinessRuleError(`Auto indent for ${ai.item_code} has already been converted.`);
      }
      // Only a fully approved suggestion becomes an indent; a pending or rejected one
      // could be converted before (no approval at all).
      if (!CONVERTIBLE_AUTO_INDENT_STATUSES.includes(ai.status)) {
        throw BusinessRuleError(`Auto indent for ${ai.item_code} must be approved before it is converted (it is ${ai.status.replace(/_/g, ' ').toLowerCase()}).`);
      }
      // One shortage, one indent: while a second suggestion for the item is open, neither
      // converts, so only one of them can ever become an indent (E2E S5-13b).
      const other = await otherOpenSuggestion(tx, ai.item_id, id);
      if (other) throw duplicateSuggestionError(ai.item_code, other);

      // Read item details
      const item = await txQueryOne<{
        id: number; item_code: string; item_description: string; uom_id: number | null;
        department_id: number | null; cost_centre_id: number | null; indent_type_id: number | null;
        standard_rate: string | null; item_specification: string | null;
      }>(
        tx, 'SELECT * FROM items WHERE id = $1', [ai.item_id],
      );
      if (!item) throw NotFoundError('Item');

      // Issue indent number: in the series of the item's Item Master column-L Indent Type, which the
      // indent also carries (directive 2-Dec-2026); SS when that type names no series. One item, one series.
      const when = new Date();
      const indentNo = await nextDocumentNumber(tx, 'INDENT', when, { typeId: item.indent_type_id });
      const dateStrVal = dateStamp(when);
      const timeStrVal = timeStamp();

      const deptId = ai.department_id ?? item.department_id;
      const ccId = ai.cost_centre_id ?? item.cost_centre_id;

      if (!deptId) throw ValidationError('Cannot convert to indent: Department is missing.');
      if (!ccId) throw ValidationError('Cannot convert to indent: Cost Centre is mandatory.');

      const indentHeader = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO purchase_indent_headers
           (indent_no, indent_date, indent_time, indent_type_id, department_id,
            cost_centre_id, requested_by_user_id, status, remarks, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING_APPROVAL','Auto-indent replenish converted', $7)
         RETURNING id`,
        [
          indentNo, dateStrVal, timeStrVal, item.indent_type_id, deptId,
          ccId, req.user!.id,
        ],
      );

      // Insert line
      await tx.query(
        `INSERT INTO purchase_indent_lines
           (indent_id, line_no, item_id, item_code, item_description, indent_qty,
            uom_id, item_specification, department_id, cost_centre_id, estimated_rate)
         VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          indentHeader!.id, item.id, item.item_code, item.item_description,
          toQty(ai.suggested_qty), ai.uom_id ?? item.uom_id, item.item_specification ?? '',
          deptId, ccId, item.standard_rate ? toRate(item.standard_rate) : null,
        ],
      );

      // The new indent's approval history starts like any submitted indent's.
      await tx.query(
        `INSERT INTO indent_approvals (indent_id, action, actor_user_id, reason, from_status, to_status)
         VALUES ($1, 'SUBMIT', $2, $3, 'DRAFT', 'PENDING_APPROVAL')`,
        [indentHeader!.id, req.user!.id, `Converted from auto-indent suggestion for ${ai.item_code}`],
      );

      // Mark auto indent as converted
      await tx.query(
        `UPDATE auto_indents
            SET status = 'CONVERTED',
                indent_id = $2,
                indent_no = $3,
                updated_at = now()
          WHERE id = $1`,
        [id, indentHeader!.id, indentNo],
      );

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'CREATE',
        entity: 'auto_indent',
        entityId: id,
        entityLabel: ai.item_code,
        after: { indentId: indentHeader!.id, indentNo },
        message: `Converted auto indent for ${ai.item_code} to Purchase Indent ${indentNo}.`,
      });

      return {
        autoIndentId: id,
        indentId: indentHeader!.id,
        indentNo,
        itemCode: ai.item_code,
        qty: ai.suggested_qty,
      };
    });

    sendOk(res, {
      ...result,
      message: `Successfully created Purchase Indent ${result.indentNo} for item ${result.itemCode}.`,
    });
  }),
);

/* ── Category Workspaces & Live Data Synchronization ───────────────────────── */

const categoryParam = z.enum(['RM', 'FG', 'TRADING', 'WIP', 'GENERAL']);

// 1. GET /inventory/categories/:category - Category Stock Register
/** A category workspace's stock-status rule. The status filters are the exact counterparts
    of the displayed status, so a row never shows a status its filter does not return. */
const CAT_CRITICAL = '(ii.live_stock_qty < 0 OR ii.available_qty < ii.min_stock_level OR (ii.min_stock_level > 0 AND ii.available_qty = 0))';
const CAT_BELOW = '(ii.available_qty <= ii.reorder_point AND ii.reorder_point > 0)';
const CAT_EXCESS = '(ii.reorder_point > 0 AND ii.available_qty > (ii.reorder_point * 2))';
const CAT_STATUS_SQL = `CASE
          WHEN ${CAT_CRITICAL} THEN 'CRITICAL'
          WHEN ${CAT_BELOW} THEN 'BELOW_REORDER'
          WHEN ${CAT_EXCESS} THEN 'EXCESS'
          ELSE 'NORMAL'
        END`;

const categoryListSchema = listQuerySchema.extend({
  status: z.enum(['ALL', 'NORMAL', 'BELOW_REORDER', 'CRITICAL', 'EXCESS', 'ZERO_STOCK', 'POSITIVE_STOCK', 'NEGATIVE_STOCK']).default('ALL'),
  source: z.enum(['ALL', 'LIVE_SHEET', 'ERP_ONLY']).default('ALL'),
  mainGroup: z.string().trim().optional(),
  recon: z.enum(['MATCHED', 'MISMATCH', 'NOT_IN_SHEET', 'ERP_ONLY']).optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  fromDate: dateStr.optional(),
  toDate: dateStr.optional(),
  // p3-invsync: advanced filters (each only where the register holds the data)
  itemCode: z.string().trim().max(80).optional(),
  uom: z.string().trim().max(40).optional(),
  rack: z.string().trim().max(80).optional(),
  qcHold: z.enum(['true', 'false']).optional(),
});

/** The category register's WHERE clause, shared by the list and its export (the export
    ignored every filter: 'RM, zero stock' listed 504 rows and exported 933, 2026-10-16). */
function categoryItemFilter(category: string, q: z.infer<typeof categoryListSchema>): { b: SqlBuilder; whereClause: string } {
  const b = new SqlBuilder();
  let whereClause = `ii.category = ${b.push(category)} AND ii.deleted_at IS NULL`;
  if (q.search) {
    const s = b.push(`%${q.search}%`);
    whereClause += ` AND (ii.item_code ILIKE ${s} OR ii.item_description ILIKE ${s} OR ii.rack_id ILIKE ${s})`;
  }
  const dFrom = q.dateFrom || q.fromDate;
  const dTo = q.dateTo || q.toDate;
  if (dFrom) whereClause += ` AND COALESCE(ii.last_sync_at::date, ii.updated_at::date, ii.created_at::date) >= ${b.push(dFrom)}`;
  if (dTo) whereClause += ` AND COALESCE(ii.last_sync_at::date, ii.updated_at::date, ii.created_at::date) <= ${b.push(dTo)}`;
  if (q.source === 'LIVE_SHEET') whereClause += ' AND ii.source_spreadsheet_id IS NOT NULL';
  else if (q.source === 'ERP_ONLY') whereClause += ' AND ii.source_spreadsheet_id IS NULL';
  if (q.mainGroup) whereClause += ` AND ii.main_group = ${b.push(q.mainGroup)}`;
  if (q.recon) whereClause += ` AND ii.recon_status = ${b.push(q.recon)}`;
  // p3-invsync
  if (q.itemCode) whereClause += ` AND upper(ii.item_code) LIKE ${b.push(`${q.itemCode.toUpperCase()}%`)}`;
  if (q.uom) whereClause += ` AND upper(COALESCE(ii.primary_uom, '')) = ${b.push(q.uom.toUpperCase())}`;
  if (q.rack) whereClause += ` AND ii.rack_id ILIKE ${b.push(`%${q.rack}%`)}`;
  if (q.qcHold === 'true') whereClause += ' AND COALESCE(ii.qc_hold_qty, 0) > 0';
  else if (q.qcHold === 'false') whereClause += ' AND COALESCE(ii.qc_hold_qty, 0) = 0';
  if (q.status === 'CRITICAL') whereClause += ` AND ${CAT_CRITICAL}`;
  else if (q.status === 'BELOW_REORDER') whereClause += ` AND NOT ${CAT_CRITICAL} AND ${CAT_BELOW}`;
  else if (q.status === 'EXCESS') whereClause += ` AND NOT ${CAT_CRITICAL} AND NOT ${CAT_BELOW} AND ${CAT_EXCESS}`;
  else if (q.status === 'NORMAL') whereClause += ` AND NOT ${CAT_CRITICAL} AND NOT ${CAT_BELOW} AND NOT ${CAT_EXCESS}`;
  else if (q.status === 'ZERO_STOCK') whereClause += ' AND ii.live_stock_qty = 0';
  else if (q.status === 'POSITIVE_STOCK') whereClause += ' AND ii.live_stock_qty > 0';
  else if (q.status === 'NEGATIVE_STOCK') whereClause += ' AND ii.live_stock_qty < 0';
  return { b, whereClause };
}

router.get(
  '/categories/:category',
  requirePermission('inventory.view'),
  asyncHandler(async (req, res) => {
    const rawCategory = (req.params.category || '').toUpperCase();
    const parseCat = categoryParam.safeParse(rawCategory);
    if (!parseCat.success) {
      throw ValidationError(`Invalid inventory category "${req.params.category}". Must be one of: RM, FG, TRADING, WIP, GENERAL.`);
    }
    const category = parseCat.data;

    const q = categoryListSchema.parse(req.query);
    const { b, whereClause } = categoryItemFilter(category, q);
    // p7-inv: live stock = the workbook's figure + ERP movements the sheet does not show yet (live-stock.ts).
    const pending = await erpPendingByListing(await getDatabase());
    const liveItems = await liveInventoryItemsSql(undefined, pending);

    // p3-invsync: the totals of everything the filters match (not just the page), in the same query as the count.
    const countSql = `SELECT COUNT(*)::int AS count,
        COALESCE(SUM(ii.live_stock_qty), 0)::numeric(18, 4) AS total_qty,
        COALESCE(SUM(ii.available_qty), 0)::numeric(18, 4) AS total_available,
        COALESCE(SUM(ROUND(ii.live_stock_qty * COALESCE(ii.unit_price, 0), 2)), 0)::numeric(18, 2) AS total_value,
        COUNT(*) FILTER (WHERE ii.live_stock_qty < 0)::int AS negative_count,
        COUNT(*) FILTER (WHERE ii.live_stock_qty = 0)::int AS zero_count,
        COUNT(DISTINCT upper(COALESCE(ii.primary_uom, '')))::int AS uom_count,
        MIN(ii.primary_uom) AS one_uom,
        COALESCE(SUM(ii.sheet_live_stock_qty), 0)::numeric(18, 4) AS sheet_total_qty,
        COALESCE(SUM(ii.erp_pending_qty), 0)::numeric(18, 4) AS erp_pending_qty
      FROM ${liveItems} ii WHERE ${whereClause}`;
    const totalRow = await queryOne<{
      count: number; total_qty: string; total_available: string; total_value: string;
      negative_count: number; zero_count: number; uom_count: number; one_uom: string | null;
      sheet_total_qty: string; erp_pending_qty: string;
    }>(countSql, b.params);
    const total = totalRow?.count || 0;

    const sortCol = q.sortBy === 'item_code' ? 'ii.item_code'
      : q.sortBy === 'live_stock_qty' ? 'ii.live_stock_qty'
      : q.sortBy === 'available_qty' ? 'ii.available_qty'
      : 'ii.id';
    const sortDir = q.sortDir === 'asc' ? 'ASC' : 'DESC';

    const limitParam = b.push(q.pageSize);
    const offsetParam = b.push(offsetOf(q));

    const rowsSql = `
      SELECT
        ii.id,
        ii.item_id,
        ii.item_code,
        ii.item_description,
        ii.category,
        ii.primary_uom,
        ii.secondary_uom,
        ii.conversion_factor,
        ii.weight_per_1000pc_kg,
        ii.opening_stock_qty,
        ii.opening_weight_kg,
        ii.live_stock_qty,
        ii.sheet_live_stock_qty,
        ii.erp_pending_qty,
        ii.live_weight_kg,
        ii.allocated_qty,
        ii.available_qty,
        COALESCE(ii.qc_hold_qty, 0) AS qc_hold_qty,
        COALESCE(ii.qc_excluded_qty, 0) AS qc_excluded_qty,
        COALESCE(ii.qc_rejected_qty, 0) AS qc_rejected_qty,
        COALESCE(ii.qc_rework_qty, 0) AS qc_rework_qty,
        COALESCE(ii.qc_pending_qty, 0) AS qc_pending_qty,
        ii.min_stock_level,
        ii.reorder_point,
        ii.rack_id,
        ii.main_group,
        ii.unit_price,
        ROUND((ii.live_stock_qty * COALESCE(ii.unit_price, 0)), 2) AS stock_valuation,
        ii.source_spreadsheet_id,
        ii.source_tab,
        ii.source_row_index,
        ii.last_sync_at,
        ii.sheet_adjustment_qty,
        ii.computed_stock_qty,
        ii.recon_status,
        ii.recon_note,
        ${CAT_STATUS_SQL} AS stock_status
      FROM ${liveItems} ii
      WHERE ${whereClause}
      ORDER BY ${sortCol} ${sortDir}
      LIMIT ${limitParam} OFFSET ${offsetParam}
    `;

    const rows = (await query<any>(rowsSql, b.params))
      .map((r) => ({ ...r, erp_pending_docs: describeListingPending(pending.get(Number(r.id))) }));
    sendPage(res, rows, total, q.page, q.pageSize, {
      summary: {
        items: total,
        totalQty: Number(totalRow?.total_qty ?? 0),
        totalAvailable: Number(totalRow?.total_available ?? 0),
        totalValue: Number(totalRow?.total_value ?? 0),
        negativeItems: totalRow?.negative_count ?? 0,
        zeroItems: totalRow?.zero_count ?? 0,
        // A quantity total means something only in one unit.
        uom: totalRow && totalRow.uom_count === 1 ? totalRow.one_uom : null,
        // p7-inv: the workbooks' own figure and the ERP movements they do not show yet (totalQty = both).
        sheetTotalQty: Number(totalRow?.sheet_total_qty ?? 0),
        erpPendingQty: Number(totalRow?.erp_pending_qty ?? 0),
      },
    });
  }),
);

// 2. GET /inventory/categories/:category/summary - Category Metric Cards
router.get(
  '/categories/:category/summary',
  requirePermission('inventory.view'),
  asyncHandler(async (req, res) => {
    const rawCategory = (req.params.category || '').toUpperCase();
    const parseCat = categoryParam.safeParse(rawCategory);
    if (!parseCat.success) {
      throw ValidationError(`Invalid inventory category "${req.params.category}".`);
    }
    const category = parseCat.data;
    // p7-inv: live stock = the workbook's figure + ERP movements the sheet does not show yet (live-stock.ts).
    const liveItems = await liveInventoryItemsSql();

    const sql = `
      SELECT
        COUNT(*)::int AS total_items,
        -- "In the sheet" = listed in the live-stock tab at the last sync.
        COUNT(CASE WHEN source_row_index IS NOT NULL THEN 1 END)::int AS sheet_items_count,
        COUNT(CASE WHEN source_spreadsheet_id IS NULL THEN 1 END)::int AS unsynced_items_count,
        COALESCE(SUM(live_stock_qty), 0)::numeric(18, 4) AS total_stock_qty,
        COALESCE(SUM(CASE WHEN source_row_index IS NOT NULL THEN sheet_live_stock_qty ELSE 0 END), 0)::numeric(18, 4) AS sheet_stock_qty,
        COALESCE(SUM(erp_pending_qty), 0)::numeric(18, 4) AS erp_pending_qty,
        COUNT(CASE WHEN erp_pending_qty <> 0 THEN 1 END)::int AS erp_pending_items,
        COALESCE(SUM(COALESCE(qc_excluded_qty, 0)), 0)::numeric(18, 4) AS qc_excluded_qty,
        COALESCE(SUM(COALESCE(qc_rejected_qty, 0)), 0)::numeric(18, 4) AS qc_rejected_qty,
        COALESCE(SUM(COALESCE(qc_hold_qty, 0)), 0)::numeric(18, 4) AS qc_hold_qty,
        COALESCE(SUM(COALESCE(qc_rework_qty, 0)), 0)::numeric(18, 4) AS qc_rework_qty,
        COALESCE(SUM(COALESCE(qc_pending_qty, 0)), 0)::numeric(18, 4) AS qc_pending_qty,
        COALESCE(SUM(live_weight_kg), 0)::numeric(18, 4) AS total_weight_kg,
        COALESCE(SUM(live_stock_qty * COALESCE(unit_price, 0)), 0)::numeric(18, 2) AS total_valuation,
        COUNT(CASE WHEN live_stock_qty = 0 THEN 1 END)::int AS zero_stock_count,
        COUNT(CASE WHEN live_stock_qty > 0 THEN 1 END)::int AS positive_stock_count,
        COUNT(CASE WHEN available_qty < min_stock_level OR (min_stock_level > 0 AND available_qty = 0) THEN 1 END)::int AS critical_count,
        COUNT(CASE WHEN available_qty <= reorder_point AND reorder_point > 0 AND NOT (available_qty < min_stock_level) THEN 1 END)::int AS below_reorder_count,
        COUNT(CASE WHEN allocated_qty > 0 THEN 1 END)::int AS reserved_items_count,
        COALESCE(SUM(allocated_qty), 0)::numeric(18, 4) AS total_allocated_qty,
        MAX(last_sync_at) AS last_sync_at
      FROM ${liveItems} ii
      WHERE category = $1 AND deleted_at IS NULL
    `;

    const stats = await queryOne<any>(sql, [category]);

    // Last sync run for the category (its "(all tabs)" summary row).
    const lastCheck = await queryOne<any>(
      `SELECT id, category, spreadsheet_id, tab_name, total_rows_read, valid_records_imported, quarantined_records,
              status, error_message, sync_duration_ms, created_at, run_id
         FROM inventory_sync_checkpoints
        WHERE category = $1 AND (tab_name = '(all tabs)' OR run_id IS NULL)
        ORDER BY id DESC LIMIT 1`,
      [category],
    );

    // Check quarantined count
    const quarantineCount = await queryOne<{ count: string }>(
      `SELECT COUNT(*)::int AS count FROM inventory_quarantine WHERE category = $1 AND resolution_status = 'PENDING'`,
      [category],
    );

    // Movement counts: POSTED entries only (reversed ones are history, not stock), with the
    // Google Sheet rows and the movements entered in the ERP counted separately, so a card
    // can never silently disagree with the sheet's own row count. Stock adjustments are
    // counted on their own, not as inward/outward.
    const txnStats = await queryOne<any>(
      `SELECT
         COUNT(*) FILTER (WHERE direction = 'IN'  AND txn_type <> 'SHEET_ADJUSTMENT')::int AS inward_count,
         COALESCE(SUM(GREATEST(0, quantity - COALESCE(qc_excluded_qty, 0))) FILTER (WHERE direction = 'IN'  AND txn_type <> 'SHEET_ADJUSTMENT'), 0)::numeric(18, 4) AS inward_qty,
         COALESCE(SUM(quantity) FILTER (WHERE direction = 'IN'  AND txn_type <> 'SHEET_ADJUSTMENT'), 0)::numeric(18, 4) AS physical_inward_qty,
         COALESCE(SUM(COALESCE(qc_excluded_qty, 0)) FILTER (WHERE direction = 'IN'  AND txn_type <> 'SHEET_ADJUSTMENT'), 0)::numeric(18, 4) AS inward_qc_excluded_qty,
         COUNT(*) FILTER (WHERE direction = 'OUT' AND txn_type <> 'SHEET_ADJUSTMENT')::int AS outward_count,
         COALESCE(SUM(quantity) FILTER (WHERE direction = 'OUT' AND txn_type <> 'SHEET_ADJUSTMENT'), 0)::numeric(18, 4) AS outward_qty,
         COUNT(*) FILTER (WHERE direction = 'IN'  AND origin = 'SHEET' AND txn_type <> 'SHEET_ADJUSTMENT')::int AS sheet_inward_count,
         COUNT(*) FILTER (WHERE direction = 'OUT' AND origin = 'SHEET' AND txn_type <> 'SHEET_ADJUSTMENT')::int AS sheet_outward_count,
         COUNT(*) FILTER (WHERE direction = 'IN'  AND origin = 'ERP')::int AS erp_inward_count,
         COUNT(*) FILTER (WHERE direction = 'OUT' AND origin = 'ERP')::int AS erp_outward_count,
         COUNT(*) FILTER (WHERE direction = 'ADJUST' OR txn_type = 'SHEET_ADJUSTMENT')::int AS adjustment_count,
         COUNT(*) FILTER (WHERE txn_type = 'PRODUCTION_INWARD')::int AS prod_inward_count,
         COALESCE(SUM(quantity) FILTER (WHERE txn_type = 'PRODUCTION_INWARD'), 0)::numeric(18, 4) AS prod_inward_qty
       FROM inventory_transactions
       WHERE category = $1 AND status = 'POSTED'`,
      [category],
    );
    const reversedCount = await queryOne<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM inventory_transactions WHERE category = $1 AND status = 'REVERSED'`,
      [category],
    );
    const recon = await queryOne<{ matched: number; mismatched: number; not_in_sheet: number; erp_only: number }>(
      `SELECT COUNT(*) FILTER (WHERE recon_status = 'MATCHED')::int      AS matched,
              COUNT(*) FILTER (WHERE recon_status = 'MISMATCH')::int     AS mismatched,
              COUNT(*) FILTER (WHERE recon_status = 'NOT_IN_SHEET')::int AS not_in_sheet,
              COUNT(*) FILTER (WHERE recon_status = 'ERP_ONLY')::int     AS erp_only
         FROM inventory_items WHERE category = $1 AND deleted_at IS NULL`,
      [category],
    );

    // Main groups breakdown
    const mainGroups = await query<{ main_group: string; count: number; total_qty: string }>(
      `SELECT main_group, COUNT(*)::int AS count, COALESCE(SUM(live_stock_qty), 0)::numeric(18, 4) AS total_qty
       FROM ${liveItems} ii
       WHERE category = $1 AND deleted_at IS NULL AND main_group IS NOT NULL AND main_group <> ''
       GROUP BY main_group
       ORDER BY count DESC
       LIMIT 10`,
      [category],
    );

    sendOk(res, {
      category,
      stats: {
        totalItems: stats?.total_items || 0,
        sheetItemsCount: stats?.sheet_items_count || 0,
        unsyncedItemsCount: stats?.unsynced_items_count || 0,
        totalStockQty: Number(stats?.total_stock_qty || 0),
        sheetStockQty: Number(stats?.sheet_stock_qty || 0),
        erpPendingQty: Number(stats?.erp_pending_qty || 0),
        erpPendingItems: stats?.erp_pending_items || 0,
        totalWeightKg: Number(stats?.total_weight_kg || 0),
        totalWeightTon: Number((Number(stats?.total_weight_kg || 0) / 1000).toFixed(2)),
        totalValuation: Number(stats?.total_valuation || 0),
        valuationLakhs: Number((Number(stats?.total_valuation || 0) / 100000).toFixed(2)),
        valuationCr: Number((Number(stats?.total_valuation || 0) / 10000000).toFixed(2)),
        zeroStockCount: stats?.zero_stock_count || 0,
        positiveStockCount: stats?.positive_stock_count || 0,
        criticalCount: stats?.critical_count || 0,
        belowReorderCount: stats?.below_reorder_count || 0,
        reservedItemsCount: stats?.reserved_items_count || 0,
        totalAllocatedQty: Number(stats?.total_allocated_qty || 0),
        quarantinedCount: Number(quarantineCount?.count || 0),
        inwardTxnCount: txnStats?.inward_count || 0,
        inwardTxnQty: Number(txnStats?.inward_qty || 0),
        physicalInwardTxnQty: Number(txnStats?.physical_inward_qty || 0),
        inwardQcExcludedQty: Number(txnStats?.inward_qc_excluded_qty || 0),
        qcExcludedQty: Number(stats?.qc_excluded_qty || 0),
        qcRejectedQty: Number(stats?.qc_rejected_qty || 0),
        qcHoldQty: Number(stats?.qc_hold_qty || 0),
        qcReworkQty: Number(stats?.qc_rework_qty || 0),
        qcPendingQty: Number(stats?.qc_pending_qty || 0),
        outwardTxnCount: txnStats?.outward_count || 0,
        outwardTxnQty: Number(txnStats?.outward_qty || 0),
        sheetInwardTxnCount: txnStats?.sheet_inward_count || 0,
        sheetOutwardTxnCount: txnStats?.sheet_outward_count || 0,
        erpInwardTxnCount: txnStats?.erp_inward_count || 0,
        erpOutwardTxnCount: txnStats?.erp_outward_count || 0,
        adjustmentTxnCount: txnStats?.adjustment_count || 0,
        reversedTxnCount: reversedCount?.count || 0,
        prodInwardTxnCount: txnStats?.prod_inward_count || 0,
        prodInwardTxnQty: Number(txnStats?.prod_inward_qty || 0),
        reconMatchedCount: recon?.matched || 0,
        reconMismatchCount: recon?.mismatched || 0,
        notInSheetCount: recon?.not_in_sheet || 0,
        erpOnlyItemsCount: recon?.erp_only || 0,
        lastSyncAt: stats?.last_sync_at,
      },
      mainGroups: mainGroups.map((m) => ({
        name: m.main_group,
        count: m.count,
        totalQty: Number(m.total_qty),
      })),
      lastSync: lastCheck || null,
    });
  }),
);

// 2b. GET /inventory/categories/:category/export - Export Category Register to CSV
router.get(
  '/categories/:category/export',
  requirePermission('inventory.export'),
  asyncHandler(async (req, res) => {
    const rawCategory = (req.params.category || '').toUpperCase();
    const parseCat = categoryParam.safeParse(rawCategory);
    if (!parseCat.success) {
      throw ValidationError(`Invalid inventory category "${req.params.category}".`);
    }
    const category = parseCat.data;
    const q = categoryListSchema.parse(req.query);
    const { b, whereClause } = categoryItemFilter(category, q);
    const liveItems = await liveInventoryItemsSql();

    const rows = await query<any>(
      `SELECT
         ii.item_code,
         ii.item_description,
         ii.main_group,
         ii.primary_uom,
         ii.rack_id,
         ii.live_stock_qty,
         ii.sheet_live_stock_qty,
         ii.erp_pending_qty,
         COALESCE(ii.qc_excluded_qty, 0) AS qc_excluded_qty,
         COALESCE(ii.qc_rejected_qty, 0) AS qc_rejected_qty,
         COALESCE(ii.qc_hold_qty, 0) AS qc_hold_qty,
         COALESCE(ii.qc_rework_qty, 0) AS qc_rework_qty,
         COALESCE(ii.qc_pending_qty, 0) AS qc_pending_qty,
         ii.live_weight_kg,
         ii.weight_per_1000pc_kg,
         ii.unit_price,
         ROUND((ii.live_stock_qty * COALESCE(ii.unit_price, 0)), 2) AS valuation,
         ${CAT_STATUS_SQL} AS stock_status,
         CASE WHEN ii.source_spreadsheet_id IS NOT NULL THEN 'LIVE_SHEET' ELSE 'ERP_ONLY' END AS origin,
         ii.source_tab,
         ii.source_row_index,
         ii.last_sync_at
       FROM ${liveItems} ii
       WHERE ${whereClause}
       ORDER BY ii.item_code ASC`,
      b.params,
    );

    const headers = [
      'Item Code', 'Description', 'Main Group', 'UOM', 'Rack ID',
      'Live Stock Qty (Usable)', 'QC Rejected Qty', 'QC Hold Qty', 'Rework Qty', 'Pending QC Qty', 'QC Excluded From Sheet Qty',
      'Live Weight (Kg)', '1000pc Wt (Kg)', 'Unit Rate (Rs)',
      'Valuation (Rs)', 'Stock Status', 'Data Source', 'Source Tab', 'Source Row', 'Last Sync At',
      // p7-inv: Live Stock Qty = the sheet's figure minus QC-excluded sheet inflows + ERP movements not on sheet yet.
      'Sheet Live Stock Qty', 'ERP Movements Not On Sheet',
    ];

    const lines = [headers.join(',')];
    for (const r of rows) {
      lines.push([
        csvText(r.item_code),
        csvText(r.item_description),
        csvText(r.main_group),
        csvText(r.primary_uom),
        csvText(r.rack_id),
        r.live_stock_qty ?? 0,
        r.qc_rejected_qty ?? 0,
        r.qc_hold_qty ?? 0,
        r.qc_rework_qty ?? 0,
        r.qc_pending_qty ?? 0,
        r.qc_excluded_qty ?? 0,
        r.live_weight_kg ?? '',
        r.weight_per_1000pc_kg ?? '',
        r.unit_price ?? 0,
        r.valuation ?? 0,
        r.stock_status,
        r.origin,
        csvText(r.source_tab),
        r.source_row_index || '',
        r.last_sync_at ? new Date(r.last_sync_at).toISOString() : '',
        r.sheet_live_stock_qty ?? 0,
        r.erp_pending_qty ?? 0,
      ].join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="inventory_${category.toLowerCase()}_${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(lines.join('\r\n'));
  }),
);

// 2c. GET /inventory/quarantine - View Quarantined Data Records
router.get(
  '/quarantine',
  requirePermission('inventory.view'),
  asyncHandler(async (req, res) => {
    // Defaults to the open entries — the same set the category card counts.
    const q = listQuerySchema.extend({
      category: categoryParam.optional(),
      status: z.enum(['PENDING', 'RESOLVED', 'IGNORED', 'ALL']).default('PENDING'),
      reasonCode: z.string().trim().max(40).optional(),
      sourceTab: z.string().trim().max(120).optional(),
      sortBy: z.enum(['category', 'sourceTab', 'reasonCode', 'status', 'lastSeenAt', 'sourceRow']).optional(),
      sortDir: z.enum(['asc', 'desc']).default('asc'),
    }).parse(req.query);

    const b = new SqlBuilder();
    let whereClause = '1=1';

    if (q.category) {
      const c = b.push(q.category);
      whereClause += ` AND category = ${c}`;
    }

    if (q.status !== 'ALL') {
      const s = b.push(q.status);
      whereClause += ` AND resolution_status = ${s}`;
    }

    if (q.reasonCode) {
      const r = b.push(q.reasonCode);
      whereClause += ` AND reason_code = ${r}`;
    }

    if (q.sourceTab) {
      const t = b.push(q.sourceTab);
      whereClause += ` AND TRIM(source_tab) = TRIM(${t})`;
    }

    if (q.search) {
      const s = b.push(`%${q.search}%`);
      whereClause += ` AND (quarantine_reason ILIKE ${s} OR raw_data::text ILIKE ${s})`;
    }

    const countSql = `SELECT COUNT(*)::int AS count FROM inventory_quarantine WHERE ${whereClause}`;
    const totalRow = await queryOne<{ count: number }>(countSql, b.params);
    const total = totalRow?.count || 0;

    const limitParam = b.push(q.pageSize);
    const offsetParam = b.push(offsetOf(q));

    const Q_SORT: Record<string, string> = {
      category: 'category',
      sourceTab: 'source_tab',
      reasonCode: "COALESCE(reason_code, '')",
      status: 'resolution_status',
      lastSeenAt: 'last_seen_at',
      sourceRow: 'source_row_index',
    };
    const qOrder = q.sortBy && Q_SORT[q.sortBy]
      ? `${Q_SORT[q.sortBy]} ${q.sortDir === 'desc' ? 'DESC' : 'ASC'}, id`
      : 'category, source_tab, source_row_index, id';

    const rowsSql = `
      SELECT id, category, source_tab, source_row_index, raw_data, quarantine_reason, reason_code,
             resolution_status, resolution_note, created_at, last_seen_at, resolved_at
      FROM inventory_quarantine
      WHERE ${whereClause}
      ORDER BY ${qOrder}
      LIMIT ${limitParam} OFFSET ${offsetParam}
    `;

    const rows = await query<any>(rowsSql, b.params);
    // Per-reason counts for the same filter minus the reason itself (the filter chips).
    const rb = new SqlBuilder();
    let reasonWhere = '1=1';
    if (q.category) reasonWhere += ` AND category = ${rb.push(q.category)}`;
    if (q.status !== 'ALL') reasonWhere += ` AND resolution_status = ${rb.push(q.status)}`;
    if (q.sourceTab) reasonWhere += ` AND TRIM(source_tab) = TRIM(${rb.push(q.sourceTab)})`;
    const byReason = await query<{ reason_code: string | null; count: number }>(
      `SELECT reason_code, COUNT(*)::int AS count FROM inventory_quarantine
        WHERE ${reasonWhere} GROUP BY reason_code ORDER BY count DESC`,
      rb.params,
    );
    sendPage(res, rows, total, q.page, q.pageSize, {
      byReason: byReason.map((r) => ({
        reasonCode: r.reason_code,
        label: r.reason_code ? (EXCLUSION_TEXT as Record<string, string>)[r.reason_code] ?? r.reason_code : 'Earlier sync (no reason code)',
        count: r.count,
      })),
    });
  }),
);

// 3. GET /inventory/categories/:category/transactions - Category Movement Ledger
/** The movement list's query; its export takes exactly the same (p3-invsync). */
const categoryTxnSchema = listQuerySchema.extend({
  direction: z.enum(['IN', 'OUT', 'ADJUST']).optional(),
  txnType: z.string().trim().optional(),
  itemCode: z.string().trim().optional(),
  sourceTab: z.string().trim().optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  // POSTED by default — the entries that make up stock (and what the cards count).
  status: z.enum(['POSTED', 'REVERSED', 'ALL']).default('POSTED'),
  origin: z.enum(['SHEET', 'ERP']).optional(),
  // p3-invsync: advanced filters. The sheet rows carry the GRN / issue / challan number in
  // reference_doc_no and the supplier, PO number and movement type in their notes
  // ("Supplier: X | PO: Z/RM/00276 | Type: Cutting Issue"), so those filters read the notes.
  referenceNo: z.string().trim().max(80).optional(),
  poNo: z.string().trim().max(80).optional(),
  supplier: z.string().trim().max(120).optional(),
  movementType: z.string().trim().max(80).optional(),
  location: z.string().trim().max(120).optional(),
  uom: z.string().trim().max(40).optional(),
  createdBy: z.string().trim().max(120).optional(),
});
type CategoryTxnQuery = z.infer<typeof categoryTxnSchema>;

function parseCategory(raw: string | undefined) {
  const parseCat = categoryParam.safeParse((raw || '').toUpperCase());
  if (!parseCat.success) throw ValidationError(`Invalid inventory category "${raw}".`);
  return parseCat.data;
}

/** The WHERE clause of the movement list, its totals and its export (one definition). */
function categoryTxnFilter(category: string, q: CategoryTxnQuery): { b: SqlBuilder; whereClause: string } {
    const b = new SqlBuilder();
    const catP = b.push(category);
    let whereClause = `category = ${catP}`;
    if (q.status !== 'ALL') whereClause += ` AND status = ${b.push(q.status)}`;
    if (q.origin) whereClause += ` AND origin = ${b.push(q.origin)}`;

    if (q.direction) {
      const dp = b.push(q.direction);
      whereClause += ` AND direction = ${dp}`;
    }

    if (q.sourceTab) {
      const st = b.push(q.sourceTab.trim());
      whereClause += ` AND (TRIM(source_tab) = ${st} OR source_tab ILIKE ${st} OR TRIM(source_tab) ILIKE '%' || ${st} || '%')`;
    }

    if (q.search) {
      const s = b.push(`%${q.search}%`);
      whereClause += ` AND (item_code ILIKE ${s} OR reference_doc_no ILIKE ${s} OR txn_no ILIKE ${s} OR notes ILIKE ${s})`;
    }
    if (q.itemCode) {
      const ic = b.push(q.itemCode);
      whereClause += ` AND UPPER(item_code) = UPPER(${ic})`;
    }
    if (q.txnType) {
      const tt = b.push(q.txnType);
      whereClause += ` AND txn_type = ${tt}`;
    }
    const dFrom = q.dateFrom || q.fromDate;
    const dTo = q.dateTo || q.toDate;
    if (dFrom) {
      const df = b.push(dFrom);
      whereClause += ` AND txn_date >= ${df}::date`;
    }
    if (dTo) {
      const dt = b.push(dTo);
      whereClause += ` AND txn_date <= ${dt}::date`;
    }
    // p3-invsync
    if (q.referenceNo) whereClause += ` AND upper(COALESCE(reference_doc_no, '')) LIKE ${b.push(`${q.referenceNo.toUpperCase()}%`)}`;
    if (q.poNo) whereClause += ` AND notes ILIKE ${b.push(`%PO: ${q.poNo}%`)}`;
    if (q.supplier) whereClause += ` AND notes ILIKE ${b.push(`%Supplier: %${q.supplier}%`)}`;
    if (q.movementType) whereClause += ` AND notes ILIKE ${b.push(`%Type: ${q.movementType}%`)}`;
    if (q.location) {
      const lp = b.push(`%${q.location}%`);
      whereClause += ` AND (from_location ILIKE ${lp} OR to_location ILIKE ${lp} OR department ILIKE ${lp})`;
    }
    if (q.uom) whereClause += ` AND upper(COALESCE(uom, '')) = ${b.push(q.uom.toUpperCase())}`;
    if (q.createdBy) whereClause += ` AND created_by_name ILIKE ${b.push(`%${q.createdBy}%`)}`;
    return { b, whereClause };
}

router.get(
  '/categories/:category/transactions',
  requirePermission('inventory.view'),
  asyncHandler(async (req, res) => {
    const category = parseCategory(req.params.category);
    const q = categoryTxnSchema.parse(req.query);
    const { b, whereClause } = categoryTxnFilter(category, q);

    // p3-invsync: the totals of everything the filters match, with the count, in one query.
    const countSql = `SELECT COUNT(*)::int AS count,
        COALESCE(SUM(GREATEST(0, quantity - COALESCE(qc_excluded_qty, 0))) FILTER (WHERE direction = 'IN'), 0)::numeric(18, 4) AS in_qty,
        COALESCE(SUM(quantity) FILTER (WHERE direction = 'IN'), 0)::numeric(18, 4) AS physical_in_qty,
        COALESCE(SUM(COALESCE(qc_excluded_qty, 0)) FILTER (WHERE direction = 'IN'), 0)::numeric(18, 4) AS qc_excluded_qty,
        COALESCE(SUM(quantity) FILTER (WHERE direction = 'OUT'), 0)::numeric(18, 4) AS out_qty,
        COALESCE(SUM(quantity), 0)::numeric(18, 4) AS total_qty,
        COALESCE(SUM(weight_kg), 0)::numeric(18, 4) AS total_weight,
        COALESCE(SUM(amount), 0)::numeric(18, 2) AS total_amount,
        COUNT(DISTINCT upper(COALESCE(uom, '')))::int AS uom_count,
        MIN(uom) AS one_uom
      FROM inventory_transactions WHERE ${whereClause}`;
    const totalRow = await queryOne<{
      count: number; in_qty: string; physical_in_qty: string; qc_excluded_qty: string;
      out_qty: string; total_qty: string; total_weight: string; total_amount: string;
      uom_count: number; one_uom: string | null;
    }>(countSql, b.params);
    const total = totalRow?.count || 0;

    const limitP = b.push(q.pageSize);
    const offsetP = b.push(offsetOf(q));

    const rowsSql = `
      SELECT
        id, txn_no, category, item_id, item_code, txn_type, direction,
        quantity, COALESCE(qc_excluded_qty, 0) AS qc_excluded_qty,
        CASE WHEN direction = 'IN' THEN GREATEST(0, quantity - COALESCE(qc_excluded_qty, 0)) ELSE quantity END AS usable_qty,
        qc_status_ref, qc_inspection_id,
        weight_kg, uom, rate, amount,
        balance_qty_after, balance_weight_after,
        reference_doc_type, reference_doc_no,
        from_location, to_location, department,
        source_tab, source_row_index, source_month, origin, reversed_at, reversal_reason,
        status, notes, created_by_name, txn_date, created_at
      FROM inventory_transactions
      WHERE ${whereClause}
      ORDER BY txn_date DESC, source_row_index DESC NULLS FIRST, id DESC
      LIMIT ${limitP} OFFSET ${offsetP}
    `;

    const rows = await query<any>(rowsSql, b.params);
    sendPage(res, rows, total, q.page, q.pageSize, {
      summary: {
        movements: total,
        inQty: Number(totalRow?.in_qty ?? 0),
        physicalInQty: Number(totalRow?.physical_in_qty ?? 0),
        qcExcludedQty: Number(totalRow?.qc_excluded_qty ?? 0),
        outQty: Number(totalRow?.out_qty ?? 0),
        totalQty: Number(totalRow?.total_qty ?? 0),
        totalWeightKg: Number(totalRow?.total_weight ?? 0),
        totalAmount: Number(totalRow?.total_amount ?? 0),
        uom: totalRow && totalRow.uom_count === 1 ? totalRow.one_uom : null,
      },
    });
  }),
);

// 3a. p3-invsync: the choices of the movement filters, read from the tab's own rows (bounded).
router.get(
  '/categories/:category/transactions/facets',
  requirePermission('inventory.view'),
  asyncHandler(async (req, res) => {
    const category = parseCategory(req.params.category);
    const q = categoryTxnSchema.parse(req.query);
    const base = { direction: q.direction, sourceTab: q.sourceTab, origin: q.origin, txnType: q.txnType, status: q.status };
    const { b, whereClause } = categoryTxnFilter(category, { ...base, page: 1, pageSize: 1, sortDir: 'desc' } as CategoryTxnQuery);
    const types = await query<{ value: string; n: number }>(
      `SELECT txn_type AS value, COUNT(*)::int AS n FROM inventory_transactions WHERE ${whereClause} GROUP BY 1 ORDER BY 2 DESC LIMIT 30`, b.params);
    const movementTypes = await query<{ value: string; n: number }>(
      `SELECT btrim(substring(notes from 'Type: ([^|]+)')) AS value, COUNT(*)::int AS n FROM inventory_transactions
        WHERE ${whereClause} AND notes LIKE '%Type: %' GROUP BY 1 ORDER BY 2 DESC LIMIT 40`, b.params);
    const uoms = await query<{ value: string; n: number }>(
      `SELECT uom AS value, COUNT(*)::int AS n FROM inventory_transactions WHERE ${whereClause} AND uom IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 30`, b.params);
    const locations = await query<{ value: string; n: number }>(
      `SELECT COALESCE(NULLIF(to_location, ''), NULLIF(department, '')) AS value, COUNT(*)::int AS n FROM inventory_transactions
        WHERE ${whereClause} AND COALESCE(NULLIF(to_location, ''), NULLIF(department, '')) IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 60`, b.params);
    sendOk(res, { txnTypes: types, movementTypes: movementTypes.filter((m) => m.value), uoms, locations });
  }),
);

// 3b. p3-invsync: the movements the filters match, as Excel (same filters as the list).
router.get(
  '/categories/:category/transactions/export',
  requirePermission('inventory.export'),
  asyncHandler(async (req, res) => {
    const category = parseCategory(req.params.category);
    const q = categoryTxnSchema.parse(req.query);
    const { b, whereClause } = categoryTxnFilter(category, q);
    const counted = await queryOne<{ n: number; in_qty: string; physical_in_qty: string; qc_excluded_qty: string; out_qty: string; weight: string; amount: string }>(
      `SELECT COUNT(*)::int AS n,
              COALESCE(SUM(GREATEST(0, quantity - COALESCE(qc_excluded_qty, 0))) FILTER (WHERE direction = 'IN'), 0) AS in_qty,
              COALESCE(SUM(quantity) FILTER (WHERE direction = 'IN'), 0) AS physical_in_qty,
              COALESCE(SUM(COALESCE(qc_excluded_qty, 0)) FILTER (WHERE direction = 'IN'), 0) AS qc_excluded_qty,
              COALESCE(SUM(quantity) FILTER (WHERE direction = 'OUT'), 0) AS out_qty,
              COALESCE(SUM(weight_kg), 0) AS weight, COALESCE(SUM(amount), 0) AS amount
         FROM inventory_transactions WHERE ${whereClause}`, b.params,
    );
    const lim = b.push(XLSX_TABLE_CAP);
    const rows = await query<Record<string, unknown>>(
      `SELECT txn_date, txn_no, txn_type, direction, item_code, quantity,
              COALESCE(qc_excluded_qty, 0) AS qc_excluded_qty,
              CASE WHEN direction = 'IN' THEN GREATEST(0, quantity - COALESCE(qc_excluded_qty, 0)) ELSE NULL END AS usable_in_qty,
              qc_status_ref,
              uom, weight_kg, rate, amount, balance_qty_after,
              reference_doc_no, from_location, to_location, department, notes, origin, status, created_by_name, source_tab
         FROM inventory_transactions WHERE ${whereClause}
        ORDER BY txn_date DESC, source_row_index DESC NULLS FIRST, id DESC LIMIT ${lim}`,
      b.params,
    );
    const filters = Object.entries({ ...q, page: undefined, pageSize: undefined, sortDir: undefined })
      .filter(([, v]) => v !== undefined && v !== '' && v !== null)
      .map(([k, v]) => `${k}: ${String(v)}`);
    const buf = await tableXlsx({
      title: `${category} stock movements`,
      filters: [`Category: ${category}`, ...filters],
      generatedBy: req.user?.employeeName ?? '',
      total: counted?.n ?? rows.length,
      rows: rows.map((r) => ({ ...r, in_qty: r.direction === 'IN' ? r.quantity : null, out_qty: r.direction === 'OUT' ? r.quantity : null })),
      columns: [
        { key: 'txn_date', label: 'Date', type: 'date', width: 12 },
        { key: 'reference_doc_no', label: 'Document No', width: 18 },
        { key: 'txn_type', label: 'Type', width: 20 },
        { key: 'item_code', label: 'Item Code', width: 16 },
        { key: 'in_qty', label: 'Physical Inward Qty', type: 'qty', width: 14 },
        { key: 'qc_excluded_qty', label: 'QC Excluded Qty', type: 'qty', width: 14 },
        { key: 'usable_in_qty', label: 'Accepted Usable Inward Qty', type: 'qty', width: 16 },
        { key: 'qc_status_ref', label: 'QC Status', width: 16 },
        { key: 'out_qty', label: 'Outward Qty', type: 'qty', width: 12 },
        { key: 'uom', label: 'UOM', width: 8 },
        { key: 'weight_kg', label: 'Weight (Kg)', type: 'qty', width: 12 },
        { key: 'amount', label: 'Amount (Rs)', type: 'money', width: 14 },
        { key: 'balance_qty_after', label: 'Balance After', type: 'qty', width: 12 },
        { key: 'from_location', label: 'From', width: 16 },
        { key: 'to_location', label: 'To', width: 22 },
        { key: 'department', label: 'Department', width: 18 },
        { key: 'notes', label: 'Details', width: 50 },
        { key: 'origin', label: 'Origin', width: 8 },
        { key: 'status', label: 'Status', width: 10 },
        { key: 'created_by_name', label: 'Entered By', width: 18 },
        { key: 'txn_no', label: 'Txn No', width: 22 },
      ],
      totals: {
        in_qty: Number(counted?.physical_in_qty ?? 0),
        qc_excluded_qty: Number(counted?.qc_excluded_qty ?? 0),
        usable_in_qty: Number(counted?.in_qty ?? 0),
        out_qty: Number(counted?.out_qty ?? 0),
        weight_kg: Number(counted?.weight ?? 0), amount: Number(counted?.amount ?? 0),
      },
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="inventory_${category.toLowerCase()}_movements_${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.status(200).send(buf);
  }),
);

// 4. POST /inventory/categories/:category/transactions - Post Atomic Category Movement
router.post(
  '/categories/:category/transactions',
  requirePermission('inventory.adjust'),
  idempotent(),
  asyncHandler(async (req, res) => {
    const rawCategory = (req.params.category || '').toUpperCase();
    const parseCat = categoryParam.safeParse(rawCategory);
    if (!parseCat.success) {
      throw ValidationError(`Invalid inventory category "${req.params.category}".`);
    }
    const category = parseCat.data;

    const bodySchema = z.object({
      itemId: z.number().int().positive(),
      txnType: z.string().trim().min(1),
      direction: z.enum(['IN', 'OUT', 'ADJUST']),
      quantity: z.number().positive(),
      weightKg: z.number().optional().nullable(),
      uom: z.string().trim().default('Nos'),
      rate: z.number().optional().nullable(),
      amount: z.number().optional().nullable(),
      referenceDocType: z.string().optional().nullable(),
      referenceDocNo: z.string().optional().nullable(),
      fromLocation: z.string().optional().nullable(),
      toLocation: z.string().optional().nullable(),
      department: z.string().optional().nullable(),
      notes: z.string().optional().nullable(),
      txnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
    });

    const parsed = bodySchema.parse(req.body);
    const actor = actorFrom(req);

    const result = await withTransaction(async (tx) => {
      const r = await recordInventoryMovement(tx, {
        ...parsed,
        category,
        userId: actor.userId,
        userName: actor.name,
      });
      await auditIn(tx, {
        actor,
        action: 'CREATE',
        entity: 'inventory_movement',
        entityLabel: r.txnNo,
        after: { category, itemCode: r.itemCode, direction: parsed.direction, txnType: parsed.txnType, quantity: r.quantity, balanceAfter: r.balanceQtyAfter },
        message: `${parsed.direction} ${r.quantity} ${parsed.uom} of ${r.itemCode} (${category}, ${parsed.txnType}) recorded as ${r.txnNo}.`,
      });
      return r;
    });

    sendCreated(res, {
      ...result,
      message: `Transaction ${result.txnNo} recorded successfully. New balance: ${result.balanceQtyAfter} ${parsed.uom}.`,
    });
  }),
);

// 5/6. POST /inventory/sync/:category and /inventory/sync-all — read the Google Sheets now.
//   dryRun=true            : do the whole run, report what WOULD change, change nothing.
//   applyLargeChanges=true : apply a tab the safety valve blocked (Super Admin only).
const syncBody = z.object({
  dryRun: z.boolean().default(false),
  applyLargeChanges: z.boolean().default(false),
}).default({});

async function runSync(
  req: Request,
  scope: InventoryCategory | 'ALL',
): Promise<CategorySyncResult[]> {
  const body = syncBody.parse(req.body ?? {});
  if (body.applyLargeChanges && !req.user!.roles.includes('SUPER_ADMIN')) {
    throw AuthorizationError('Only a Super Admin can apply a sync that the safety check stopped.');
  }
  // p2-sec: while Live Sync (google_sync.enabled) is OFF a manual run is refused with 409, as the
  // business-sheet run is, instead of answering 200 with a FAILED result and auditing it as a run.
  const live = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'google_sync.enabled'");
  if (!(live?.value === true || live?.value === 'true')) {
    throw ConflictError('Google Sheets Live Sync is switched OFF, so the inventory sync does not run. Switch Live Sync ON first. Nothing was changed.');
  }
  const opts = { dryRun: body.dryRun, applyLargeChanges: body.applyLargeChanges, userId: req.user!.id };
  let results: CategorySyncResult[];
  try {
    results = scope === 'ALL' ? await syncAllInventoryCategories(opts) : [await syncCategoryFromSheet(scope, opts)];
  } catch (err) {
    if ((err as { code?: string }).code === 'SYNC_RUNNING') throw ConflictError((err as Error).message);
    throw err;
  }
  if (!body.dryRun) {
    const line = (r: CategorySyncResult) =>
      `${r.category} ${r.status}: +${r.transactionsImported} new, ` +
      `${r.tabs.reduce((a, t) => a + t.reversed, 0)} reversed, ${r.quarantinedRecords} not counted, ` +
      `items matched ${r.reconciliation.matched}/${r.reconciliation.checked}`;
    await audit({
      actor: actorFrom(req), action: 'SYNC', entity: 'inventory_sync', entityLabel: results[0]?.runId,
      after: results.map((r) => ({ category: r.category, status: r.status, runId: r.runId })),
      message: `Inventory sync from Google Sheets${body.applyLargeChanges ? ' (large changes applied)' : ''} — ${results.map(line).join('; ')}.`,
    });
  }
  return results;
}

router.post(
  '/sync/:category',
  requirePermission('inventory.adjust'),
  asyncHandler(async (req, res) => {
    const parseCat = categoryParam.safeParse((req.params.category || '').toUpperCase());
    if (!parseCat.success) {
      throw ValidationError(`Invalid inventory category "${req.params.category}".`);
    }
    const [result] = await runSync(req, parseCat.data);
    sendOk(res, result);
  }),
);

router.post(
  '/sync-all',
  requirePermission('inventory.adjust'),
  asyncHandler(async (req, res) => {
    sendOk(res, await runSync(req, 'ALL'));
  }),
);

// 7. GET /inventory/sync/status — the latest run per category with its per-tab reconciliation report.
router.get(
  '/sync/status',
  requirePermission('inventory.view'),
  asyncHandler(async (_req, res) => {
    const runs = await query<any>(`
      SELECT DISTINCT ON (category)
        id, category, spreadsheet_id, tab_name, total_rows_read,
        valid_records_imported, quarantined_records, status, error_message,
        sync_duration_ms, created_at, run_id, report
      FROM inventory_sync_checkpoints
      WHERE tab_name = '(all tabs)' OR run_id IS NULL
      ORDER BY category, id DESC
    `);
    const runIds = runs.map((r) => r.run_id).filter(Boolean);
    const tabs = runIds.length
      ? await query<any>(
          `SELECT category, run_id, tab_name, total_rows_read, valid_records_imported, quarantined_records,
                  status, error_message, report
             FROM inventory_sync_checkpoints
            WHERE run_id = ANY($1::text[]) AND tab_name <> '(all tabs)'
            ORDER BY id`,
          [runIds],
        )
      : [];
    sendOk(res, {
      running: activeInventorySync(),
      categories: runs.map((r) => ({
        ...r,
        tabs: tabs.filter((t) => t.category === r.category && t.run_id === r.run_id),
      })),
    });
  }),
);

// 8. GET /inventory/reconciliation — item-by-item proof against the sheet's own live stock.
router.get(
  '/reconciliation',
  requirePermission('inventory.view'),
  asyncHandler(async (req, res) => {
    const q = listQuerySchema.extend({
      category: categoryParam.optional(),
      status: z.enum(['MATCHED', 'MISMATCH', 'NOT_IN_SHEET', 'ERP_ONLY', 'ALL']).default('MISMATCH'),
    }).parse(req.query);
    const b = new SqlBuilder();
    let where = 'ii.deleted_at IS NULL';
    if (q.category) where += ` AND ii.category = ${b.push(q.category)}`;
    if (q.status !== 'ALL') where += ` AND ii.recon_status = ${b.push(q.status)}`;
    if (q.search) {
      const s = b.push(`%${q.search}%`);
      where += ` AND (ii.item_code ILIKE ${s} OR ii.item_description ILIKE ${s})`;
    }
    const total = (await queryOne<{ count: number }>(`SELECT COUNT(*)::int AS count FROM inventory_items ii WHERE ${where}`, b.params))?.count ?? 0;
    const counts = await query<{ category: string; recon_status: string | null; count: number }>(
      `SELECT category, recon_status, COUNT(*)::int AS count FROM inventory_items
        WHERE deleted_at IS NULL GROUP BY category, recon_status ORDER BY category, recon_status`,
    );
    const lim = b.push(q.pageSize);
    const off = b.push(offsetOf(q));
    const rows = await query<any>(
      `SELECT ii.id, ii.category, ii.item_code, ii.item_description, ii.primary_uom,
              ii.opening_stock_qty, ii.live_stock_qty AS sheet_live_stock_qty, ii.computed_stock_qty,
              (ii.live_stock_qty - ii.computed_stock_qty) AS difference, ii.sheet_adjustment_qty,
              ii.recon_status, ii.recon_note, ii.recon_checked_at, ii.source_tab, ii.source_row_index, ii.sheet_row_count
         FROM inventory_items ii
        WHERE ${where}
        ORDER BY ABS(COALESCE(ii.live_stock_qty - ii.computed_stock_qty, 0)) DESC, ii.category, ii.item_code
        LIMIT ${lim} OFFSET ${off}`,
      b.params,
    );
    sendPage(res, rows, total, q.page, q.pageSize, { counts });
  }),
);

export default router;
