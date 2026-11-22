/**
 * Inventory Stock Movement & Decision Management Routes
 *
 * Implements:
 * 1. GET /inventory/movement-decisions — Filterable workspace table
 * 2. GET /inventory/movement-decisions/summary — KPI card totals
 * 3. POST /inventory/movement-decisions/:itemCode — Set or update decision with validation & audit
 * 4. GET /inventory/movement-decisions/audits/:itemCode — Audit change history
 * 5. GET /inventory/movement-decisions/export — Excel / CSV export preserving source spreadsheet columns
 * 6. POST /inventory/movement-decisions/import-preview & import-commit — Controlled decision import
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import multer from 'multer';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery, parsedQuery,
  offsetOf, EXPORT_ROW_CAP, refuseTruncatedExport,
} from '../../core/http.js';
import { ValidationError, NotFoundError, ConflictError } from '../../core/errors.js';
import { requireAnyPermission, requirePermission } from '../../auth/middleware.js';
import { auditIn, audit, actorFrom } from '../../core/audit.js';

const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } }); // 10MB limit

export const movementDecisionRouter = Router();

/* ── Validation Schemas ─────────────────────────────────────────────────────── */

export const filterSchema = z.object({
  category: z.enum(['ALL', 'RM', 'FG', 'TRADING', 'WIP', 'GENERAL']).default('ALL'),
  search: z.string().optional().default(''),
  itemCode: z.string().optional().default(''),
  series: z.string().optional().default(''),
  ageBand: z.enum(['ALL', '30_PLUS', '60_PLUS', '90_PLUS', '120_PLUS', '180_PLUS', '365_PLUS', 'CUSTOM']).default('ALL'),
  minDays: z.coerce.number().optional(),
  maxDays: z.coerce.number().optional(),
  week: z.string().optional().default(''),
  month: z.string().optional().default(''),
  movementStatus: z.enum(['ALL', 'FAST', 'NORMAL', 'SLOW', 'NON_MOVING', 'NO_HISTORY']).default('ALL'),
  demandStatus: z.enum(['ALL', 'BOOKED', 'UNBOOKED']).default('ALL'),
  decisionStatus: z.enum(['ALL', 'PENDING', 'KEEP_IN_STOCK', 'BOOKED_IN_ORDER', 'CONSUME_TRANSFER', 'SCRAP_PROPOSAL', 'REVIEW_REQUIRED']).default('ALL'),
  approvalStatus: z.enum(['ALL', 'PENDING', 'APPROVED', 'REJECTED', 'NOT_REQUIRED']).default('ALL'),
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(500).default(25),
  sortBy: z.enum([
    'item_code', 'item_description', 'category', 'series', 'live_stock_qty',
    'live_stock_kg', 'stock_valuation', 'age_days', 'last_movement_date',
    'decision_status', 'plan_date', 'actual_decision_date', 'booked_qty',
  ]).default('age_days'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

const updateDecisionSchema = z.object({
  category: z.enum(['RM', 'FG', 'TRADING', 'WIP', 'GENERAL']),
  decisionStatus: z.enum(['PENDING', 'KEEP_IN_STOCK', 'BOOKED_IN_ORDER', 'CONSUME_TRANSFER', 'SCRAP_PROPOSAL', 'REVIEW_REQUIRED']),
  reviewWeek: z.string().optional().default(''),
  planDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  actualDecisionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  linkedSoNo: z.string().optional().default(''),
  bookedQty: z.coerce.number().min(0).default(0),
  remarks: z.string().optional().default(''),
  reason: z.string().optional().default(''),
  decisionOwnerName: z.string().optional(),
  approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'NOT_REQUIRED']).optional(),
});

const exportQuerySchema = filterSchema.extend({
  format: z.enum(['xlsx', 'csv']).default('xlsx'),
  preset: z.enum(['ALL', 'FILTERED', 'RM', 'FG', 'WIP', 'TRADING', 'GENERAL', 'NON_MOVING', 'PENDING_DECISION', 'SCRAP_PROPOSALS']).default('FILTERED'),
});

/* ── SQL CTE & Query Builder ──────────────────────────────────────────────── */

/**
 * Common Table Expression that computes the latest qualifying physical movement
 * for every item from real ledger transactions (stock_ledger and inventory_transactions).
 * Excludes snapshots, page views, zero-quantity no-ops.
 */
function buildMovementCTE(asOfDate: string): string {
  return `
    WITH item_qualifying_txns AS (
      -- 1. stock_ledger transactions
      SELECT
        sl.item_id,
        sl.txn_date AS movement_date,
        sl.created_at AS movement_timestamp,
        sl.txn_type AS movement_type,
        CASE WHEN COALESCE(sl.inward_qty, 0) > 0 THEN sl.inward_qty ELSE sl.outward_qty END AS movement_qty,
        CASE WHEN COALESCE(sl.inward_qty, 0) > 0 THEN 'IN' ELSE 'OUT' END AS direction
      FROM stock_ledger sl
      WHERE sl.txn_type IN ('GRN_INWARD', 'REQUISITION_ISSUE', 'DIRECT_ISSUE', 'INVENTORY_IN', 'INVENTORY_OUT', 'STOCK_ADJUSTMENT', 'GRN_REVERSAL')
        AND (COALESCE(sl.inward_qty, 0) > 0 OR COALESCE(sl.outward_qty, 0) > 0)
        AND sl.txn_date <= '${asOfDate}'::date

      UNION ALL

      -- 2. inventory_transactions
      SELECT
        it.item_id,
        it.txn_date AS movement_date,
        it.created_at AS movement_timestamp,
        it.txn_type AS movement_type,
        it.quantity AS movement_qty,
        it.direction AS direction
      FROM inventory_transactions it
      WHERE it.status = 'POSTED'
        AND it.quantity > 0
        AND it.txn_date <= '${asOfDate}'::date
    ),
    ranked_movements AS (
      SELECT
        item_id,
        movement_date,
        movement_timestamp,
        movement_type,
        movement_qty,
        direction,
        ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY movement_date DESC, movement_timestamp DESC) AS rn
      FROM item_qualifying_txns
    ),
    latest_movement AS (
      SELECT
        item_id,
        movement_date AS last_movement_date,
        movement_type AS last_movement_type,
        movement_qty AS last_movement_qty,
        direction AS last_movement_direction
      FROM ranked_movements
      WHERE rn = 1
    ),
    calculated_items AS (
      SELECT
        ii.id AS record_id,
        ii.item_id,
        ii.item_code,
        ii.item_description,
        ii.category,
        COALESCE(ii.main_group, '') AS series,
        ii.primary_uom,
        ii.live_stock_qty,
        CASE
          WHEN ii.category = 'RM' THEN ii.live_stock_qty
          WHEN COALESCE(ii.live_weight_kg, 0) > 0 THEN ii.live_weight_kg
          WHEN COALESCE(ii.weight_per_1000pc_kg, 0) > 0 THEN ROUND((ii.live_stock_qty * ii.weight_per_1000pc_kg / 1000.0), 4)
          ELSE 0
        END AS live_stock_kg,
        COALESCE(NULLIF(i.standard_rate, 0), ii.unit_price, 0) AS valuation_rate,
        ROUND((ii.live_stock_qty * COALESCE(NULLIF(i.standard_rate, 0), ii.unit_price, 0)), 2) AS stock_valuation,
        lm.last_movement_date,
        lm.last_movement_type,
        lm.last_movement_qty,
        lm.last_movement_direction,
        CASE
          WHEN lm.last_movement_date IS NOT NULL THEN ('${asOfDate}'::date - lm.last_movement_date)::int
          ELSE NULL
        END AS ledger_age_days,
        ii.source_stock_present_days,
        -- Effective age: ledger verified when exists, else source provided, else 0
        COALESCE(
          CASE WHEN lm.last_movement_date IS NOT NULL THEN ('${asOfDate}'::date - lm.last_movement_date)::int ELSE NULL END,
          ii.source_stock_present_days,
          0
        ) AS age_days,
        FLOOR(COALESCE(
          CASE WHEN lm.last_movement_date IS NOT NULL THEN ('${asOfDate}'::date - lm.last_movement_date)::int ELSE NULL END,
          ii.source_stock_present_days,
          0
        ) / 7.0)::int AS age_weeks,
        FLOOR(COALESCE(
          CASE WHEN lm.last_movement_date IS NOT NULL THEN ('${asOfDate}'::date - lm.last_movement_date)::int ELSE NULL END,
          ii.source_stock_present_days,
          0
        ) / 30.4375)::int AS age_months,
        CASE
          WHEN lm.last_movement_date IS NOT NULL THEN 'LEDGER_VERIFIED'
          WHEN ii.source_stock_present_days IS NOT NULL THEN 'SOURCE_UNVERIFIED'
          ELSE 'NO_HISTORY'
        END AS ageing_verification_status,
        CASE
          WHEN lm.last_movement_date IS NULL AND ii.source_stock_present_days IS NULL THEN 'NO_HISTORY'
          WHEN COALESCE(CASE WHEN lm.last_movement_date IS NOT NULL THEN ('${asOfDate}'::date - lm.last_movement_date)::int ELSE NULL END, ii.source_stock_present_days, 0) <= 30 THEN 'FAST'
          WHEN COALESCE(CASE WHEN lm.last_movement_date IS NOT NULL THEN ('${asOfDate}'::date - lm.last_movement_date)::int ELSE NULL END, ii.source_stock_present_days, 0) <= 90 THEN 'NORMAL'
          WHEN COALESCE(CASE WHEN lm.last_movement_date IS NOT NULL THEN ('${asOfDate}'::date - lm.last_movement_date)::int ELSE NULL END, ii.source_stock_present_days, 0) <= 180 THEN 'SLOW'
          ELSE 'NON_MOVING'
        END AS movement_status,
        isd.id AS decision_id,
        COALESCE(isd.decision_status, 'PENDING') AS decision_status,
        COALESCE(isd.review_week, '') AS review_week,
        isd.plan_date,
        isd.actual_decision_date,
        COALESCE(isd.linked_so_no, '') AS linked_so_no,
        COALESCE(isd.booked_qty, 0) AS booked_qty,
        CASE WHEN COALESCE(isd.booked_qty, 0) > 0 THEN 'BOOKED' ELSE 'UNBOOKED' END AS demand_status,
        COALESCE(isd.remarks, '') AS remarks,
        COALESCE(isd.decision_owner_name, '') AS decision_owner_name,
        COALESCE(isd.approval_status, 'NOT_REQUIRED') AS approval_status,
        isd.approved_by_name,
        isd.approved_at,
        isd.updated_at AS decision_updated_at
      FROM inventory_items ii
      JOIN items i ON i.id = ii.item_id
      LEFT JOIN latest_movement lm ON lm.item_id = ii.item_id
      LEFT JOIN inventory_stock_decisions isd ON isd.item_code = ii.item_code AND isd.category = ii.category
      WHERE ii.deleted_at IS NULL
    )
  `;
}

/** Builds WHERE conditions for the calculated items table. */
function buildFilterWhere(q: z.infer<typeof filterSchema>, b: SqlBuilder): void {
  if (q.category !== 'ALL') {
    b.add('category = ?', q.category);
  }
  if (q.search) {
    const p = b.push(`%${q.search}%`);
    b.addRaw(`(item_code ILIKE ${p} OR item_description ILIKE ${p} OR series ILIKE ${p} OR linked_so_no ILIKE ${p} OR remarks ILIKE ${p})`);
  }
  if (q.itemCode) {
    b.add('item_code ILIKE ?', `%${q.itemCode}%`);
  }
  if (q.series) {
    b.add('series ILIKE ?', `%${q.series}%`);
  }
  if (q.week) {
    b.add('review_week ILIKE ?', `%${q.week}%`);
  }
  if (q.month) {
    // Check if movement month or review month matches
    const p = b.push(`%${q.month}%`);
    b.addRaw(`(to_char(last_movement_date, 'Mon-YY') ILIKE ${p} OR to_char(plan_date, 'Mon-YY') ILIKE ${p} OR to_char(actual_decision_date, 'Mon-YY') ILIKE ${p})`);
  }
  if (q.movementStatus !== 'ALL') {
    b.add('movement_status = ?', q.movementStatus);
  }
  if (q.demandStatus !== 'ALL') {
    b.add('demand_status = ?', q.demandStatus);
  }
  if (q.decisionStatus !== 'ALL') {
    b.add('decision_status = ?', q.decisionStatus);
  }
  if (q.approvalStatus !== 'ALL') {
    b.add('approval_status = ?', q.approvalStatus);
  }

  // Age band filters
  if (q.ageBand === '30_PLUS') {
    b.addRaw('age_days >= 30');
  } else if (q.ageBand === '60_PLUS') {
    b.addRaw('age_days >= 60');
  } else if (q.ageBand === '90_PLUS') {
    b.addRaw('age_days >= 90');
  } else if (q.ageBand === '120_PLUS') {
    b.addRaw('age_days >= 120');
  } else if (q.ageBand === '180_PLUS') {
    b.addRaw('age_days >= 180');
  } else if (q.ageBand === '365_PLUS') {
    b.addRaw('age_days >= 365');
  } else if (q.ageBand === 'CUSTOM') {
    if (q.minDays !== undefined) b.addRaw(`age_days >= ${Number(q.minDays)}`);
    if (q.maxDays !== undefined) b.addRaw(`age_days <= ${Number(q.maxDays)}`);
  }
}

/* ── 1. GET /inventory/movement-decisions ──────────────────────────────────── */

movementDecisionRouter.get(
  '/',
  requireAnyPermission('inventory.view', 'auto_indent.view'),
  validateQuery(filterSchema),
  asyncHandler(async (_req: Request, res: Response) => {
    const q = parsedQuery<z.infer<typeof filterSchema>>(res);
    const asOfDate = q.asOfDate || new Date().toISOString().slice(0, 10);
    const cte = buildMovementCTE(asOfDate);

    const b = new SqlBuilder();
    buildFilterWhere(q, b);
    const whereSql = b.where();

    // Count
    const countSql = `${cte} SELECT COUNT(*)::int AS count FROM calculated_items ${whereSql}`;
    const countRes = await queryOne<{ count: number }>(countSql, b.params);
    const total = countRes?.count || 0;

    // Sorting
    const sortCol = q.sortBy;
    const sortDir = q.sortDir.toUpperCase();

    const limitParam = b.push(q.pageSize);
    const offsetParam = b.push(offsetOf(q));

    const rowsSql = `
      ${cte}
      SELECT *
      FROM calculated_items
      ${whereSql}
      ORDER BY ${sortCol} ${sortDir}, item_code ASC
      LIMIT ${limitParam} OFFSET ${offsetParam}
    `;

    const rows = await query<any>(rowsSql, b.params);

    sendPage(res, rows, total, q.page, q.pageSize, {
      asOfDate,
      filters: q,
    });
  }),
);

/* ── 2. GET /inventory/movement-decisions/summary ──────────────────────────── */

movementDecisionRouter.get(
  '/summary',
  requireAnyPermission('inventory.view', 'auto_indent.view'),
  validateQuery(filterSchema),
  asyncHandler(async (_req: Request, res: Response) => {
    const q = parsedQuery<z.infer<typeof filterSchema>>(res);
    const asOfDate = q.asOfDate || new Date().toISOString().slice(0, 10);
    const cte = buildMovementCTE(asOfDate);

    const b = new SqlBuilder();
    buildFilterWhere(q, b);
    const whereSql = b.where();

    const summarySql = `
      ${cte}
      SELECT
        COUNT(*)::int AS total_items,
        COALESCE(SUM(live_stock_qty), 0) AS total_live_stock_qty,
        COALESCE(SUM(live_stock_kg), 0) AS total_live_stock_kg,
        COALESCE(SUM(stock_valuation), 0) AS total_valuation,
        COUNT(CASE WHEN age_days >= 30 THEN 1 END)::int AS age_30_plus,
        COUNT(CASE WHEN age_days >= 60 THEN 1 END)::int AS age_60_plus,
        COUNT(CASE WHEN age_days >= 90 THEN 1 END)::int AS age_90_plus,
        COUNT(CASE WHEN age_days >= 120 THEN 1 END)::int AS age_120_plus,
        COUNT(CASE WHEN age_days >= 180 THEN 1 END)::int AS age_180_plus,
        COUNT(CASE WHEN age_days >= 365 THEN 1 END)::int AS age_365_plus,
        COUNT(CASE WHEN decision_status = 'PENDING' THEN 1 END)::int AS decision_pending,
        COUNT(CASE WHEN decision_status = 'KEEP_IN_STOCK' THEN 1 END)::int AS decision_keep,
        COUNT(CASE WHEN decision_status = 'BOOKED_IN_ORDER' THEN 1 END)::int AS decision_booked,
        COUNT(CASE WHEN decision_status = 'CONSUME_TRANSFER' THEN 1 END)::int AS decision_consume,
        COUNT(CASE WHEN decision_status = 'SCRAP_PROPOSAL' THEN 1 END)::int AS decision_scrap,
        COUNT(CASE WHEN decision_status = 'REVIEW_REQUIRED' THEN 1 END)::int AS decision_review,
        COUNT(CASE WHEN demand_status = 'BOOKED' THEN 1 END)::int AS demand_booked_items,
        COALESCE(SUM(booked_qty), 0) AS total_booked_qty,
        COUNT(CASE WHEN demand_status = 'UNBOOKED' THEN 1 END)::int AS demand_unbooked_items,
        COUNT(CASE WHEN movement_status = 'FAST' THEN 1 END)::int AS status_fast,
        COUNT(CASE WHEN movement_status = 'NORMAL' THEN 1 END)::int AS status_normal,
        COUNT(CASE WHEN movement_status = 'SLOW' THEN 1 END)::int AS status_slow,
        COUNT(CASE WHEN movement_status = 'NON_MOVING' THEN 1 END)::int AS status_non_moving,
        COUNT(CASE WHEN movement_status = 'NO_HISTORY' THEN 1 END)::int AS status_no_history,
        COUNT(CASE WHEN category = 'RM' THEN 1 END)::int AS cat_rm,
        COUNT(CASE WHEN category = 'FG' THEN 1 END)::int AS cat_fg,
        COUNT(CASE WHEN category = 'TRADING' THEN 1 END)::int AS cat_trading,
        COUNT(CASE WHEN category = 'WIP' THEN 1 END)::int AS cat_wip,
        COUNT(CASE WHEN category = 'GENERAL' THEN 1 END)::int AS cat_general
      FROM calculated_items
      ${whereSql}
    `;

    const summary = await queryOne<any>(summarySql, b.params);

    sendOk(res, {
      asOfDate,
      kpis: {
        totalItems: Number(summary?.total_items || 0),
        totalValuation: Number(summary?.total_valuation || 0),
        totalLiveStockQty: Number(summary?.total_live_stock_qty || 0),
        totalLiveStockKg: Number(summary?.total_live_stock_kg || 0),
        ageBands: {
          band30Plus: Number(summary?.age_30_plus || 0),
          band60Plus: Number(summary?.age_60_plus || 0),
          band90Plus: Number(summary?.age_90_plus || 0),
          band120Plus: Number(summary?.age_120_plus || 0),
          band180Plus: Number(summary?.age_180_plus || 0),
          band365Plus: Number(summary?.age_365_plus || 0),
        },
        decisions: {
          pending: Number(summary?.decision_pending || 0),
          keepInStock: Number(summary?.decision_keep || 0),
          bookedInOrder: Number(summary?.decision_booked || 0),
          consumeTransfer: Number(summary?.decision_consume || 0),
          scrapProposal: Number(summary?.decision_scrap || 0),
          reviewRequired: Number(summary?.decision_review || 0),
        },
        demand: {
          bookedItemsCount: Number(summary?.demand_booked_items || 0),
          totalBookedQty: Number(summary?.total_booked_qty || 0),
          unbookedItemsCount: Number(summary?.demand_unbooked_items || 0),
        },
        movementStatuses: {
          fast: Number(summary?.status_fast || 0),
          normal: Number(summary?.status_normal || 0),
          slow: Number(summary?.status_slow || 0),
          nonMoving: Number(summary?.status_non_moving || 0),
          noHistory: Number(summary?.status_no_history || 0),
        },
        categories: {
          RM: Number(summary?.cat_rm || 0),
          FG: Number(summary?.cat_fg || 0),
          TRADING: Number(summary?.cat_trading || 0),
          WIP: Number(summary?.cat_wip || 0),
          GENERAL: Number(summary?.cat_general || 0),
        },
      },
    });
  }),
);



/* ── 4. GET /inventory/movement-decisions/audits/:itemCode ─────────────────── */

movementDecisionRouter.get(
  '/audits/:itemCode',
  requireAnyPermission('inventory.view', 'auto_indent.view'),
  asyncHandler(async (req: Request, res: Response) => {
    const itemCode = req.params.itemCode.trim();
    const category = req.query.category ? String(req.query.category).toUpperCase() : null;

    let sql = `
      SELECT *
      FROM inventory_stock_decision_audits
      WHERE item_code = $1
    `;
    const params: any[] = [itemCode];
    if (category) {
      sql += ' AND category = $2';
      params.push(category);
    }
    sql += ' ORDER BY created_at DESC LIMIT 100';

    const rows = await query<any>(sql, params);
    sendOk(res, rows);
  }),
);

/* ── 5. GET /inventory/movement-decisions/export ───────────────────────────── */

movementDecisionRouter.get(
  '/export',
  requirePermission('inventory.export'),
  validateQuery(exportQuerySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const q = parsedQuery<z.infer<typeof exportQuerySchema>>(res);
    const asOfDate = q.asOfDate || new Date().toISOString().slice(0, 10);
    const cte = buildMovementCTE(asOfDate);

    // Apply presets if specified
    if (q.preset === 'RM') q.category = 'RM';
    else if (q.preset === 'FG') q.category = 'FG';
    else if (q.preset === 'WIP') q.category = 'WIP';
    else if (q.preset === 'TRADING') q.category = 'TRADING';
    else if (q.preset === 'GENERAL') q.category = 'GENERAL';
    else if (q.preset === 'NON_MOVING') q.movementStatus = 'NON_MOVING';
    else if (q.preset === 'PENDING_DECISION') q.decisionStatus = 'PENDING';
    else if (q.preset === 'SCRAP_PROPOSALS') q.decisionStatus = 'SCRAP_PROPOSAL';

    const b = new SqlBuilder();
    buildFilterWhere(q, b);
    const whereSql = b.where();

    const rows = await query<any>(
      `
      ${cte}
      SELECT *
      FROM calculated_items
      ${whereSql}
      ORDER BY ${q.sortBy} ${q.sortDir.toUpperCase()}, item_code ASC
      LIMIT ${EXPORT_ROW_CAP + 1}
      `,
      b.params,
    );

    refuseTruncatedExport(rows.length);

    const actor = actorFrom(req);
    await audit({
      actor,
      action: 'EXPORT',
      entity: 'inventory_decisions',
      entityLabel: 'Stock Movement & Decision Register',
      message: `Exported ${rows.length} rows as ${q.format.toUpperCase()} (preset: ${q.preset}, category: ${q.category})`,
    });

    const stamp = new Date().toISOString().slice(0, 10);

    /* ── CSV Export ── */
    if (q.format === 'csv') {
      const csvGuard = (s: any) => {
        if (s === null || s === undefined) return '';
        const str = String(s).trim();
        return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };

      // Header matches exact spreadsheet columns + distinct system fields
      const headers = [
        'Item Code',
        'Item Description',
        'Series',
        'Live stock Qty',           // Duplicate header 1: Primary UOM Quantity
        'Live stock Qty',           // Duplicate header 2: Weight in Kg (preserved exactly)
        'Amount',
        'Stock Present (Days)',
        'Status',
        'Decision Status',
        'Week',
        'Plan Date',
        'Actual Date',
        'Remarks (SO No. and Qty)',
        // System disambiguation fields
        'Record ID',
        'Category',
        'Primary UOM',
        'Live Stock Qty (UOM)',
        'Live Stock kg',
        'Valuation Rate',
        'Age in Weeks',
        'Age in Months',
        'Last Verified Movement Date',
        'Last Movement Type',
        'Last Movement Qty',
        'Ageing Verification Status',
        'Linked SO No.',
        'Booked Qty',
        'Decision Owner',
        'Approval Status',
        'Export As Of Date',
      ];

      const lines = [headers.join(',')];
      for (const r of rows) {
        lines.push([
          csvGuard(r.item_code),
          csvGuard(r.item_description),
          csvGuard(r.series),
          r.live_stock_qty,
          r.live_stock_kg,
          r.stock_valuation,
          r.age_days,
          csvGuard(r.movement_status),
          csvGuard(r.decision_status),
          csvGuard(r.review_week),
          csvGuard(r.plan_date ? String(r.plan_date).slice(0, 10) : ''),
          csvGuard(r.actual_decision_date ? String(r.actual_decision_date).slice(0, 10) : ''),
          csvGuard(r.linked_so_no ? `SO: ${r.linked_so_no} (Qty: ${r.booked_qty}) ${r.remarks}` : r.remarks),
          r.record_id,
          csvGuard(r.category),
          csvGuard(r.primary_uom),
          r.live_stock_qty,
          r.live_stock_kg,
          r.valuation_rate,
          r.age_weeks,
          r.age_months,
          csvGuard(r.last_movement_date ? String(r.last_movement_date).slice(0, 10) : 'None'),
          csvGuard(r.last_movement_type || 'None'),
          r.last_movement_qty || '',
          csvGuard(r.ageing_verification_status),
          csvGuard(r.linked_so_no),
          r.booked_qty,
          csvGuard(r.decision_owner_name),
          csvGuard(r.approval_status),
          asOfDate,
        ].join(','));
      }

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="Stock_Movement_Decisions_${stamp}.csv"`);
      res.send(lines.join('\r\n'));
      return;
    }

    /* ── Excel XLSX Export ── */
    const wb = new ExcelJS.Workbook();
    wb.creator = 'ZOLEX Purchase-to-Store ERP';
    wb.created = new Date();

    const ws = wb.addWorksheet('Movement & Decisions', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    ws.columns = [
      { header: 'Item Code', key: 'item_code', width: 16 },
      { header: 'Item Description', key: 'item_description', width: 32 },
      { header: 'Series', key: 'series', width: 18 },
      { header: 'Live stock Qty', key: 'live_stock_qty_uom', width: 15 },
      { header: 'Live stock Qty', key: 'live_stock_qty_kg', width: 15 }, // Duplicate header preserved!
      { header: 'Amount', key: 'amount', width: 16 },
      { header: 'Stock Present (Days)', key: 'stock_present_days', width: 20 },
      { header: 'Status', key: 'movement_status', width: 16 },
      { header: 'Decision Status', key: 'decision_status', width: 20 },
      { header: 'Week', key: 'review_week', width: 14 },
      { header: 'Plan Date', key: 'plan_date', width: 14 },
      { header: 'Actual Date', key: 'actual_date', width: 14 },
      { header: 'Remarks (SO No. and Qty)', key: 'remarks', width: 30 },
      // Distinct metadata columns
      { header: 'Record ID', key: 'record_id', width: 12 },
      { header: 'Category', key: 'category', width: 14 },
      { header: 'Primary UOM', key: 'primary_uom', width: 14 },
      { header: 'Live Stock Qty (UOM)', key: 'sys_qty', width: 18 },
      { header: 'Live Stock kg', key: 'sys_kg', width: 16 },
      { header: 'Valuation Rate', key: 'valuation_rate', width: 16 },
      { header: 'Age in Weeks', key: 'age_weeks', width: 14 },
      { header: 'Age in Months', key: 'age_months', width: 14 },
      { header: 'Last Movement Date', key: 'last_movement_date', width: 18 },
      { header: 'Last Movement Type', key: 'last_movement_type', width: 20 },
      { header: 'Last Movement Qty', key: 'last_movement_qty', width: 16 },
      { header: 'Ageing Source', key: 'ageing_source', width: 20 },
      { header: 'Linked SO No.', key: 'linked_so_no', width: 18 },
      { header: 'Booked Qty', key: 'booked_qty', width: 16 },
      { header: 'Decision Owner', key: 'decision_owner_name', width: 22 },
      { header: 'Approval Status', key: 'approval_status', width: 16 },
    ];

    // Format header row
    const headerRow = ws.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1E293B' }, // Dark slate
    };
    headerRow.height = 26;

    for (const r of rows) {
      ws.addRow({
        item_code: r.item_code,
        item_description: r.item_description,
        series: r.series,
        live_stock_qty_uom: Number(r.live_stock_qty),
        live_stock_qty_kg: Number(r.live_stock_kg),
        amount: Number(r.stock_valuation),
        stock_present_days: Number(r.age_days),
        movement_status: r.movement_status,
        decision_status: r.decision_status,
        review_week: r.review_week,
        plan_date: r.plan_date ? String(r.plan_date).slice(0, 10) : '',
        actual_date: r.actual_decision_date ? String(r.actual_decision_date).slice(0, 10) : '',
        remarks: r.linked_so_no ? `SO: ${r.linked_so_no} (Qty: ${r.booked_qty}) ${r.remarks}` : r.remarks,
        record_id: Number(r.record_id),
        category: r.category,
        primary_uom: r.primary_uom,
        sys_qty: Number(r.live_stock_qty),
        sys_kg: Number(r.live_stock_kg),
        valuation_rate: Number(r.valuation_rate),
        age_weeks: Number(r.age_weeks),
        age_months: Number(r.age_months),
        last_movement_date: r.last_movement_date ? String(r.last_movement_date).slice(0, 10) : 'None',
        last_movement_type: r.last_movement_type || 'None',
        last_movement_qty: r.last_movement_qty ? Number(r.last_movement_qty) : '',
        ageing_source: r.ageing_verification_status,
        linked_so_no: r.linked_so_no,
        booked_qty: Number(r.booked_qty),
        decision_owner_name: r.decision_owner_name,
        approval_status: r.approval_status,
      });
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Stock_Movement_Decisions_${stamp}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  }),
);

/* ── 6. POST /inventory/movement-decisions/import-preview ──────────────────── */

movementDecisionRouter.post(
  '/import-preview',
  requireAnyPermission('inventory.adjust', 'inventory.view'),
  upload.single('file'),
  asyncHandler(async (req: Request, res: Response) => {
    let rowsToParse: any[] = [];

    // Support multipart file upload or JSON body with base64 / rows
    if (req.file) {
      const wb = new ExcelJS.Workbook();
      await (wb.xlsx as any).load(req.file.buffer);
      const ws = wb.worksheets[0];
      if (!ws) throw ValidationError('Uploaded Excel spreadsheet has no worksheets.');

      const headers: string[] = [];
      ws.getRow(1).eachCell((cell, colNumber) => {
        headers[colNumber] = String(cell.value || '').trim();
      });

      ws.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        const rowData: Record<string, any> = { _rowNumber: rowNumber };
        row.eachCell((cell, colNumber) => {
          const h = headers[colNumber];
          if (h) rowData[h] = cell.value;
        });
        rowsToParse.push(rowData);
      });
    } else if (req.body.rows && Array.isArray(req.body.rows)) {
      rowsToParse = req.body.rows;
    } else if (req.body.base64) {
      const buf = Buffer.from(req.body.base64, 'base64');
      const wb = new ExcelJS.Workbook();
      await (wb.xlsx as any).load(buf);
      const ws = wb.worksheets[0];
      if (!ws) throw ValidationError('Uploaded spreadsheet has no worksheets.');

      const headers: string[] = [];
      ws.getRow(1).eachCell((cell, colNumber) => {
        headers[colNumber] = String(cell.value || '').trim();
      });

      ws.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        const rowData: Record<string, any> = { _rowNumber: rowNumber };
        row.eachCell((cell, colNumber) => {
          const h = headers[colNumber];
          if (h) rowData[h] = cell.value;
        });
        rowsToParse.push(rowData);
      });
    } else {
      throw ValidationError('Please provide an Excel file or rows payload for import preview.');
    }

    if (rowsToParse.length === 0) {
      throw ValidationError('No data rows found in uploaded file.');
    }

    // Process & validate rows
    const validRows: any[] = [];
    const rejectedRows: Array<{ rowNumber: number; itemCode: string; reason: string }> = [];

    const validDecisions = new Set(['KEEP_IN_STOCK', 'BOOKED_IN_ORDER', 'CONSUME_TRANSFER', 'SCRAP_PROPOSAL', 'REVIEW_REQUIRED', 'PENDING']);

    for (let idx = 0; idx < rowsToParse.length; idx++) {
      const r = rowsToParse[idx];
      const rowNum = r._rowNumber || idx + 2;

      // Extract fields flexibly
      const itemCode = String(r['Item Code'] || r.item_code || r.itemCode || '').trim();
      const category = String(r['Category'] || r.category || '').trim().toUpperCase();
      const recordId = r['Record ID'] || r.record_id || r.recordId || null;

      if (!itemCode) {
        rejectedRows.push({ rowNumber: rowNum, itemCode: '', reason: 'Missing Item Code.' });
        continue;
      }

      // Normalized decision status
      let rawStatus = String(r['Decision Status'] || r.decision_status || r.status || '').trim().toUpperCase().replace(/\s+/g, '_');
      if (rawStatus === 'KEEP_IN_STOCK' || rawStatus === 'KEEP') rawStatus = 'KEEP_IN_STOCK';
      else if (rawStatus === 'BOOKED_IN_OPEN_ORDER' || rawStatus === 'BOOKED_IN_ORDER' || rawStatus === 'BOOKED') rawStatus = 'BOOKED_IN_ORDER';
      else if (rawStatus === 'USE_/_CONSUME_/_TRANSFER' || rawStatus === 'CONSUME_TRANSFER' || rawStatus === 'CONSUME') rawStatus = 'CONSUME_TRANSFER';
      else if (rawStatus === 'SCRAP_PROPOSAL' || rawStatus === 'SCRAP') rawStatus = 'SCRAP_PROPOSAL';
      else if (rawStatus === 'REVIEW_REQUIRED' || rawStatus === 'REVIEW') rawStatus = 'REVIEW_REQUIRED';
      else if (rawStatus === 'PENDING') rawStatus = 'PENDING';

      if (rawStatus && !validDecisions.has(rawStatus)) {
        rejectedRows.push({ rowNumber: rowNum, itemCode, reason: `Invalid Decision Status "${rawStatus}". Must be one of: Keep in Stock, Booked in Open Order, Consume / Transfer, Scrap Proposal, Review Required.` });
        continue;
      }

      // Check linked SO & booked qty
      const linkedSoNo = String(r['Linked SO No.'] || r.linked_so_no || r.so_no || '').trim();
      const bookedQty = Number(r['Booked Qty'] || r.booked_qty || 0);

      if (rawStatus === 'BOOKED_IN_ORDER') {
        if (!linkedSoNo) {
          rejectedRows.push({ rowNumber: rowNum, itemCode, reason: 'Linked SO No. is required when decision is "Booked in Open Order".' });
          continue;
        }
        if (bookedQty <= 0) {
          rejectedRows.push({ rowNumber: rowNum, itemCode, reason: 'Booked Qty must be > 0 when decision is "Booked in Open Order".' });
          continue;
        }
      }

      const reviewWeek = String(r['Week'] || r.review_week || r.week || '').trim();
      const planDate = r['Plan Date'] || r.plan_date || null;
      const actualDate = r['Actual Date'] || r.actual_decision_date || null;
      const remarks = String(r['Remarks (SO No. and Qty)'] || r.remarks || '').trim();

      validRows.push({
        rowNumber: rowNum,
        recordId,
        itemCode,
        category: category || null,
        decisionStatus: rawStatus || 'PENDING',
        reviewWeek,
        planDate: planDate ? String(planDate).slice(0, 10) : null,
        actualDecisionDate: actualDate ? String(actualDate).slice(0, 10) : null,
        linkedSoNo,
        bookedQty,
        remarks,
      });
    }

    sendOk(res, {
      totalRows: rowsToParse.length,
      validRowsCount: validRows.length,
      rejectedRowsCount: rejectedRows.length,
      rejectedRows,
      preview: validRows.slice(0, 50),
    });
  }),
);

/* ── 7. POST /inventory/movement-decisions/import-commit ───────────────────── */

movementDecisionRouter.post(
  '/import-commit',
  requirePermission('inventory.adjust'),
  validateBody(z.object({
    rows: z.array(z.object({
      recordId: z.coerce.number().optional().nullable(),
      itemCode: z.string().min(1),
      category: z.string().optional().nullable(),
      decisionStatus: z.enum(['PENDING', 'KEEP_IN_STOCK', 'BOOKED_IN_ORDER', 'CONSUME_TRANSFER', 'SCRAP_PROPOSAL', 'REVIEW_REQUIRED']),
      reviewWeek: z.string().optional().default(''),
      planDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      actualDecisionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      linkedSoNo: z.string().optional().default(''),
      bookedQty: z.coerce.number().min(0).default(0),
      remarks: z.string().optional().default(''),
    })).min(1),
    reason: z.string().optional().default('Controlled Excel decision import'),
  })),
  asyncHandler(async (req: Request, res: Response) => {
    const { rows, reason } = req.body;
    const actor = actorFrom(req);

    const committed: any[] = [];
    const skipped: any[] = [];

    await withTransaction(async (tx) => {
      for (const r of rows) {
        // Find matching inventory item
        let invItem: { id: number; item_id: number; item_code: string; category: string; live_stock_qty: string } | null = null;

        if (r.recordId) {
          invItem = await txQueryOne(
            tx,
            `SELECT id, item_id, item_code, category, live_stock_qty FROM inventory_items WHERE id = $1 AND deleted_at IS NULL`,
            [r.recordId],
          );
        }

        if (!invItem && r.category) {
          invItem = await txQueryOne(
            tx,
            `SELECT id, item_id, item_code, category, live_stock_qty FROM inventory_items WHERE item_code = $1 AND category = $2 AND deleted_at IS NULL`,
            [r.itemCode, r.category],
          );
        }

        if (!invItem) {
          invItem = await txQueryOne(
            tx,
            `SELECT id, item_id, item_code, category, live_stock_qty FROM inventory_items WHERE item_code = $1 AND deleted_at IS NULL LIMIT 1`,
            [r.itemCode],
          );
        }

        if (!invItem) {
          skipped.push({ itemCode: r.itemCode, reason: 'Item not found in inventory items register.' });
          continue;
        }

        const category = invItem.category;
        const liveQty = Number(invItem.live_stock_qty);

        if (r.decisionStatus === 'BOOKED_IN_ORDER' && r.bookedQty > liveQty && liveQty > 0) {
          skipped.push({ itemCode: r.itemCode, reason: `Booked qty (${r.bookedQty}) exceeds live stock (${liveQty}).` });
          continue;
        }

        // Fetch existing decision
        const existing = await txQueryOne<{ id: number; decision_status: string }>(
          tx,
          `SELECT id, decision_status FROM inventory_stock_decisions WHERE item_code = $1 AND category = $2`,
          [invItem.item_code, category],
        );

        let decisionId: number;
        const approvalStatus = r.decisionStatus === 'SCRAP_PROPOSAL' ? 'PENDING' : 'NOT_REQUIRED';

        if (existing) {
          decisionId = existing.id;
          await txQuery(
            tx,
            `UPDATE inventory_stock_decisions
             SET decision_status = $1,
                 review_week = $2,
                 plan_date = $3,
                 actual_decision_date = $4,
                 linked_so_no = $5,
                 booked_qty = $6,
                 remarks = $7,
                 decision_owner_id = $8,
                 decision_owner_name = $9,
                 approval_status = $10,
                 updated_by = $8,
                 updated_at = now()
             WHERE id = $11`,
            [
              r.decisionStatus,
              r.reviewWeek || null,
              r.planDate || null,
              r.actualDecisionDate || null,
              r.linkedSoNo || null,
              r.bookedQty,
              r.remarks || '',
              actor.userId ?? null,
              actor.name,
              approvalStatus,
              decisionId,
            ],
          );

          await txQuery(
            tx,
            `INSERT INTO inventory_stock_decision_audits (
               decision_id, item_id, item_code, category,
               previous_status, new_status,
               new_remarks, new_so_no, new_booked_qty, new_plan_date,
               action_type, reason, changed_by, changed_by_name
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
            [
              decisionId,
              invItem.item_id,
              invItem.item_code,
              category,
              existing.decision_status,
              r.decisionStatus,
              r.remarks,
              r.linkedSoNo,
              r.bookedQty,
              r.planDate,
              'IMPORT',
              reason,
              actor.userId ?? null,
              actor.name,
            ],
          );
        } else {
          const ins = await txQueryOne<{ id: number }>(
            tx,
            `INSERT INTO inventory_stock_decisions (
               item_id, item_code, category, decision_status,
               review_week, plan_date, actual_decision_date,
               linked_so_no, booked_qty, remarks,
               decision_owner_id, decision_owner_name,
               approval_status, created_by, updated_by
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)
             RETURNING id`,
            [
              invItem.item_id,
              invItem.item_code,
              category,
              r.decisionStatus,
              r.reviewWeek || null,
              r.planDate || null,
              r.actualDecisionDate || null,
              r.linkedSoNo || null,
              r.bookedQty,
              r.remarks || '',
              actor.userId ?? null,
              actor.name,
              approvalStatus,
              actor.userId ?? null,
            ],
          );
          decisionId = ins!.id;

          await txQuery(
            tx,
            `INSERT INTO inventory_stock_decision_audits (
               decision_id, item_id, item_code, category,
               previous_status, new_status,
               new_remarks, new_so_no, new_booked_qty, new_plan_date,
               action_type, reason, changed_by, changed_by_name
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
            [
              decisionId,
              invItem.item_id,
              invItem.item_code,
              category,
              null,
              r.decisionStatus,
              r.remarks,
              r.linkedSoNo,
              r.bookedQty,
              r.planDate,
              'IMPORT',
              reason,
              actor.userId ?? null,
              actor.name,
            ],
          );
        }

        committed.push({ itemCode: invItem.item_code, category, decisionStatus: r.decisionStatus });
      }

      await auditIn(tx, {
        actor,
        action: 'IMPORT',
        entity: 'inventory_decisions',
        entityLabel: 'Stock Movement & Decision Import',
        message: `Committed ${committed.length} decision updates from Excel import. Skipped ${skipped.length} invalid items. Live stock quantities untouched.`,
      });
    });

    sendOk(res, {
      committedCount: committed.length,
      skippedCount: skipped.length,
      skipped,
    });
  }),
);

/* ── 8. POST /inventory/movement-decisions/:itemCode ───────────────────────── */

movementDecisionRouter.post(
  '/:itemCode',
  requireAnyPermission('inventory.adjust', 'inventory.view'),
  validateBody(updateDecisionSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const itemCode = req.params.itemCode.trim();
    const body = req.body as z.infer<typeof updateDecisionSchema>;
    const actor = actorFrom(req);

    // Verify item exists in inventory_items
    const invItem = await queryOne<{
      id: number;
      item_id: number;
      item_code: string;
      category: string;
      live_stock_qty: string;
    }>(
      `SELECT id, item_id, item_code, category, live_stock_qty
       FROM inventory_items
       WHERE item_code = $1 AND category = $2 AND deleted_at IS NULL`,
      [itemCode, body.category],
    );

    if (!invItem) {
      throw NotFoundError(`Inventory item "${itemCode}" with category "${body.category}" was not found.`);
    }

    const liveQty = Number(invItem.live_stock_qty);

    // Business validation for BOOKED_IN_ORDER
    if (body.decisionStatus === 'BOOKED_IN_ORDER') {
      if (!body.linkedSoNo || !body.linkedSoNo.trim()) {
        throw ValidationError('Linked Sales Order No. is required when decision is "Booked in Open Order".');
      }
      if (body.bookedQty <= 0) {
        throw ValidationError('Booked quantity must be greater than zero when decision is "Booked in Open Order".');
      }
      if (body.bookedQty > liveQty && liveQty > 0) {
        throw ValidationError(`Booked quantity (${body.bookedQty}) cannot exceed live stock quantity (${liveQty}).`);
      }
    }

    // Safety rule for SCRAP_PROPOSAL:
    // "Scrap Proposal must never directly delete stock, alter live quantity or create an unapproved adjustment."
    // We enforce this at the code level: SCRAP_PROPOSAL only sets decision_status = 'SCRAP_PROPOSAL' and approval_status = 'PENDING',
    // stock quantities are NEVER updated.

    const result = await withTransaction(async (tx) => {
      // Fetch existing decision if any
      const existing = await txQueryOne<{
        id: number;
        decision_status: string;
        review_week: string;
        plan_date: string | null;
        actual_decision_date: string | null;
        linked_so_no: string | null;
        booked_qty: string;
        remarks: string;
        decision_owner_name: string | null;
        approval_status: string;
      }>(
        tx,
        `SELECT * FROM inventory_stock_decisions WHERE item_code = $1 AND category = $2`,
        [itemCode, body.category],
      );

      const ownerName = body.decisionOwnerName || actor.name || 'Store / Purchase Team';
      const approvalStatus = body.decisionStatus === 'SCRAP_PROPOSAL' ? 'PENDING' : (body.approvalStatus || 'NOT_REQUIRED');

      let decisionId: number;

      if (existing) {
        decisionId = existing.id;
        await txQuery(
          tx,
          `UPDATE inventory_stock_decisions
           SET decision_status = $1,
               review_week = $2,
               plan_date = $3,
               actual_decision_date = $4,
               linked_so_no = $5,
               booked_qty = $6,
               remarks = $7,
               decision_owner_id = $8,
               decision_owner_name = $9,
               approval_status = $10,
               updated_by = $8,
               updated_at = now()
           WHERE id = $11`,
          [
            body.decisionStatus,
            body.reviewWeek || null,
            body.planDate || null,
            body.actualDecisionDate || null,
            body.linkedSoNo || null,
            body.bookedQty,
            body.remarks || '',
            actor.userId ?? null,
            ownerName,
            approvalStatus,
            decisionId,
          ],
        );

        // Audit log entry
        await txQuery(
          tx,
          `INSERT INTO inventory_stock_decision_audits (
             decision_id, item_id, item_code, category,
             previous_status, new_status,
             previous_remarks, new_remarks,
             previous_so_no, new_so_no,
             previous_booked_qty, new_booked_qty,
             previous_plan_date, new_plan_date,
             action_type, reason,
             changed_by, changed_by_name
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
          [
            decisionId,
            invItem.item_id,
            itemCode,
            body.category,
            existing.decision_status,
            body.decisionStatus,
            existing.remarks,
            body.remarks,
            existing.linked_so_no,
            body.linkedSoNo,
            Number(existing.booked_qty),
            body.bookedQty,
            existing.plan_date,
            body.planDate,
            'UPDATE',
            body.reason || 'Decision updated via workspace',
            actor.userId ?? null,
            actor.name,
          ],
        );
      } else {
        const ins = await txQueryOne<{ id: number }>(
          tx,
          `INSERT INTO inventory_stock_decisions (
             item_id, item_code, category, decision_status,
             review_week, plan_date, actual_decision_date,
             linked_so_no, booked_qty, remarks,
             decision_owner_id, decision_owner_name,
             approval_status, created_by, updated_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)
           RETURNING id`,
          [
            invItem.item_id,
            itemCode,
            body.category,
            body.decisionStatus,
            body.reviewWeek || null,
            body.planDate || null,
            body.actualDecisionDate || null,
            body.linkedSoNo || null,
            body.bookedQty,
            body.remarks || '',
            actor.userId ?? null,
            ownerName,
            approvalStatus,
            actor.userId ?? null,
          ],
        );
        decisionId = ins!.id;

        // Audit log entry
        await txQuery(
          tx,
          `INSERT INTO inventory_stock_decision_audits (
             decision_id, item_id, item_code, category,
             previous_status, new_status,
             previous_remarks, new_remarks,
             previous_so_no, new_so_no,
             previous_booked_qty, new_booked_qty,
             previous_plan_date, new_plan_date,
             action_type, reason,
             changed_by, changed_by_name
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
          [
            decisionId,
            invItem.item_id,
            itemCode,
            body.category,
            null,
            body.decisionStatus,
            null,
            body.remarks,
            null,
            body.linkedSoNo,
            0,
            body.bookedQty,
            null,
            body.planDate,
            'CREATE',
            body.reason || 'Initial decision set via workspace',
            actor.userId ?? null,
            actor.name,
          ],
        );
      }

      await auditIn(tx, {
        actor,
        action: 'UPDATE',
        entity: 'inventory_decision',
        entityId: decisionId,
        entityLabel: `${itemCode} (${body.category})`,
        message: `Set stock decision to "${body.decisionStatus}" for item ${itemCode} (${body.category}). Linked SO: ${body.linkedSoNo || 'None'}, Booked Qty: ${body.bookedQty}. Reason: ${body.reason || 'N/A'}. Live stock unmodified.`,
      });

      return { decisionId, itemCode, category: body.category, decisionStatus: body.decisionStatus };
    });

    sendOk(res, result);
  }),
);
