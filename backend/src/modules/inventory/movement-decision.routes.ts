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
 * 7. POST /inventory/movement-decisions/:itemCode/approve & reject — System Admin verdict on a scrap proposal
 *
 * Who may do what: inventory.view reads, inventory.adjust sets and imports decisions, and only
 * system.admin approves or rejects a scrap proposal. No route here writes stock: a decision, a
 * scrap proposal and its approval change the decision tables and the audit trail only.
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { liveInventoryItemsSql } from './live-stock.js';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import multer from 'multer';
import { query, queryOne, withTransaction, txQuery, txQueryOne, getDatabase, SqlBuilder, type Queryable } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateBody, validateQuery, parsedQuery,
  offsetOf, EXPORT_ROW_CAP, refuseTruncatedExport, kolkataToday,
} from '../../core/http.js';
import { ValidationError, NotFoundError, ConflictError, BusinessRuleError } from '../../core/errors.js';
import { requireAnyPermission, requirePermission } from '../../auth/middleware.js';
import { auditIn, audit, actorFrom, type AuditActor } from '../../core/audit.js';
import { sendXlsxBuffer } from '../../core/xlsx.js';
import { toDateOnly } from '../../domain/numbering.js';

const UPLOAD_LIMIT_MB = 10;
const upload = multer({ limits: { fileSize: UPLOAD_LIMIT_MB * 1024 * 1024, files: 1 } });

export const movementDecisionRouter = Router();

const CATEGORY_CODES = ['RM', 'FG', 'TRADING', 'WIP', 'GENERAL'] as const;
const DECISION_CODES = ['PENDING', 'KEEP_IN_STOCK', 'BOOKED_IN_ORDER', 'CONSUME_TRANSFER', 'SCRAP_PROPOSAL', 'REVIEW_REQUIRED'] as const;
type Decision = (typeof DECISION_CODES)[number];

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

/**
 * A decision as the workspace sets it. The owner is the signed-in user and the approval follows
 * from the decision (a scrap proposal waits for a System Admin, anything else needs no approval):
 * a body that names either (decisionOwnerName, approvalStatus, as the 2026-10-28 build accepted)
 * is not read.
 */
const updateDecisionSchema = z.object({
  category: z.enum(CATEGORY_CODES),
  decisionStatus: z.enum(DECISION_CODES),
  reviewWeek: z.string().trim().max(50, 'The review week can be at most 50 characters.').optional().default(''),
  planDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  actualDecisionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  linkedSoNo: z.string().trim().optional().default(''),
  bookedQty: z.coerce.number().min(0).default(0),
  remarks: z.string().trim().optional().default(''),
  reason: z.string().trim().max(1000).optional().default(''),
});

/** A System Admin's verdict on a scrap proposal; reason/note is optional. */
const approvalSchema = z.object({
  category: z.enum(CATEGORY_CODES),
  reason: z.string().trim().max(1000).optional().default(''),
  /** The proposal's last save as the approver saw it: a proposal changed since is not decided blind. */
  decisionUpdatedAt: z.string().optional(),
});
const rejectionSchema = approvalSchema.extend({
  reason: z.string().trim().max(1000).optional().default(''),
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
function buildMovementCTE(asOfDate: string, inventorySource = 'inventory_items'): string {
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
        -- A booking counts only on a Booked in Open Order decision: a Sales Order No. or quantity
        -- left on any other decision is not a booking (the screen once saved the ones it had hidden).
        CASE WHEN isd.decision_status = 'BOOKED_IN_ORDER' THEN COALESCE(isd.linked_so_no, '') ELSE '' END AS linked_so_no,
        CASE WHEN isd.decision_status = 'BOOKED_IN_ORDER' THEN COALESCE(isd.booked_qty, 0) ELSE 0 END AS booked_qty,
        CASE WHEN isd.decision_status = 'BOOKED_IN_ORDER' AND COALESCE(isd.booked_qty, 0) > 0 THEN 'BOOKED' ELSE 'UNBOOKED' END AS demand_status,
        COALESCE(isd.remarks, '') AS remarks,
        COALESCE(isd.decision_owner_name, '') AS decision_owner_name,
        COALESCE(isd.approval_status, 'NOT_REQUIRED') AS approval_status,
        isd.approved_by_name,
        isd.approved_at,
        isd.updated_at AS decision_updated_at
      FROM ${inventorySource} ii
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
    const asOfDate = q.asOfDate || kolkataToday();
    // p7/inv: live stock = the workbook's figure + ERP movements the sheet does not show yet (live-stock.ts).
    const cte = buildMovementCTE(asOfDate, await liveInventoryItemsSql());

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
    const asOfDate = q.asOfDate || kolkataToday();
    // p7/inv: live stock = the workbook's figure + ERP movements the sheet does not show yet (live-stock.ts).
    const cte = buildMovementCTE(asOfDate, await liveInventoryItemsSql());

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
    const asOfDate = q.asOfDate || kolkataToday();
    // p7/inv: live stock = the workbook's figure + ERP movements the sheet does not show yet (live-stock.ts).
    const cte = buildMovementCTE(asOfDate, await liveInventoryItemsSql());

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

    const stamp = kolkataToday();
    // PGlite hands a DATE back as a Date object: String(date).slice(0, 10) wrote "Thu Nov 20".
    const day = (v: unknown, none = '') => (v ? toDateOnly(v) : none);

    /* ── CSV Export ── */
    if (q.format === 'csv') {
      // Text a spreadsheet would run as a formula is kept as text, as in the GSTIN export
      // (gstin/routes.ts): an item description or remark starting with = + - @ was a live formula.
      const csvGuard = (s: unknown) => {
        if (s === null || s === undefined) return '';
        const raw = String(s).trim();
        const str = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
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
          csvGuard(day(r.plan_date)),
          csvGuard(day(r.actual_decision_date)),
          csvGuard(r.linked_so_no ? `SO: ${r.linked_so_no} (Qty: ${r.booked_qty}) ${r.remarks}` : r.remarks),
          r.record_id,
          csvGuard(r.category),
          csvGuard(r.primary_uom),
          r.live_stock_qty,
          r.live_stock_kg,
          r.valuation_rate,
          r.age_weeks,
          r.age_months,
          csvGuard(day(r.last_movement_date, 'None')),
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
        plan_date: day(r.plan_date),
        actual_date: day(r.actual_decision_date),
        remarks: r.linked_so_no ? `SO: ${r.linked_so_no} (Qty: ${r.booked_qty}) ${r.remarks}` : r.remarks,
        record_id: Number(r.record_id),
        category: r.category,
        primary_uom: r.primary_uom,
        sys_qty: Number(r.live_stock_qty),
        sys_kg: Number(r.live_stock_kg),
        valuation_rate: Number(r.valuation_rate),
        age_weeks: Number(r.age_weeks),
        age_months: Number(r.age_months),
        last_movement_date: day(r.last_movement_date, 'None'),
        last_movement_type: r.last_movement_type || 'None',
        last_movement_qty: r.last_movement_qty ? Number(r.last_movement_qty) : '',
        ageing_source: r.ageing_verification_status,
        linked_so_no: r.linked_so_no,
        booked_qty: Number(r.booked_qty),
        decision_owner_name: r.decision_owner_name,
        approval_status: r.approval_status,
      });
    }

    await sendXlsxBuffer(res, wb, `Stock_Movement_Decisions_${stamp}.xlsx`);
  }),
);

/* ── Decisions: the rules and the one way a decision is saved ──────────────── */

const DECISION_LABEL: Record<Decision, string> = {
  PENDING: 'Pending Review',
  KEEP_IN_STOCK: 'Keep in Stock',
  BOOKED_IN_ORDER: 'Booked in Open Order',
  CONSUME_TRANSFER: 'Use / Consume / Transfer',
  SCRAP_PROPOSAL: 'Scrap Proposal',
  REVIEW_REQUIRED: 'Review Required',
};

/** The fields of a decision a person sets; the owner and the approval are the server's. */
interface DecisionFields {
  decisionStatus: Decision;
  reviewWeek: string;
  planDate: string | null;
  actualDecisionDate: string | null;
  linkedSoNo: string;
  bookedQty: number;
  remarks: string;
}

/** A scrap proposal waits for a System Admin's approval; no other decision needs one. */
const approvalFor = (decision: Decision) => (decision === 'SCRAP_PROPOSAL' ? 'PENDING' : 'NOT_REQUIRED');

/** A booking (a Sales Order No. and a booked quantity) belongs to Booked in Open Order only. */
const isBooking = (decision: string | null | undefined) => decision === 'BOOKED_IN_ORDER';

/**
 * The rules every saved decision meets, set on screen or imported. A booking names its Sales Order
 * and a quantity above zero, and books no more than the live stock (when the register shows any, as
 * the workspace always allowed). Returns why the decision cannot be saved, or null.
 */
function decisionProblem(d: Pick<DecisionFields, 'decisionStatus' | 'linkedSoNo' | 'bookedQty'>, liveQty: number): string | null {
  if (d.decisionStatus !== 'BOOKED_IN_ORDER') return null;
  if (!d.linkedSoNo) return 'Booked in Open Order needs the Sales Order No. the stock is booked against.';
  if (!(d.bookedQty > 0)) return 'Booked in Open Order needs a booked quantity above zero.';
  if (liveQty > 0 && d.bookedQty > liveQty) {
    return `The booked quantity (${d.bookedQty}) is more than the live stock (${liveQty}).`;
  }
  return null;
}

/**
 * Saves an item's decision with its history row. Only the decision tables are written: live stock,
 * the ledger and every balance stay as they are, a scrap proposal included. The owner is the signed-in
 * user, and a changed decision leaves any earlier approval behind (a scrap proposal waits again).
 */
async function saveDecision(
  tx: Queryable,
  item: { itemId: number; itemCode: string; category: string },
  d: DecisionFields,
  actor: AuditActor,
  reason: string,
  source: 'WORKSPACE' | 'IMPORT',
): Promise<{ decisionId: number; previousStatus: string | null }> {
  const existing = await txQueryOne<{
    id: number | string; decision_status: string; remarks: string | null; linked_so_no: string | null;
    booked_qty: string | number | null; plan_date: unknown;
  }>(
    tx,
    `SELECT id, decision_status, remarks, linked_so_no, booked_qty, plan_date
       FROM inventory_stock_decisions WHERE item_code = $1 AND category = $2 FOR UPDATE`,
    [item.itemCode, item.category],
  );
  const values = [
    d.decisionStatus, d.reviewWeek || null, d.planDate, d.actualDecisionDate, d.linkedSoNo || null,
    d.bookedQty, d.remarks, actor.userId ?? null, actor.name ?? null, approvalFor(d.decisionStatus),
  ];

  let decisionId: number;
  if (existing) {
    decisionId = Number(existing.id);
    await txQuery(
      tx,
      `UPDATE inventory_stock_decisions
          SET decision_status = $1, review_week = $2, plan_date = $3, actual_decision_date = $4,
              linked_so_no = $5, booked_qty = $6, remarks = $7,
              decision_owner_id = $8, decision_owner_name = $9, approval_status = $10,
              approved_by = NULL, approved_by_name = NULL, approved_at = NULL,
              updated_by = $8, updated_at = now()
        WHERE id = $11`,
      [...values, decisionId],
    );
  } else {
    const ins = await txQueryOne<{ id: number | string }>(
      tx,
      `INSERT INTO inventory_stock_decisions (
         decision_status, review_week, plan_date, actual_decision_date, linked_so_no, booked_qty, remarks,
         decision_owner_id, decision_owner_name, approval_status, item_id, item_code, category,
         created_by, updated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $8, $8)
       RETURNING id`,
      [...values, item.itemId, item.itemCode, item.category],
    );
    decisionId = Number(ins!.id);
  }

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
      decisionId, item.itemId, item.itemCode, item.category,
      existing?.decision_status ?? null, d.decisionStatus,
      existing ? existing.remarks : null, d.remarks,
      existing ? existing.linked_so_no : null, d.linkedSoNo || null,
      existing ? Number(existing.booked_qty ?? 0) : null, d.bookedQty,
      existing?.plan_date ? toDateOnly(existing.plan_date) : null, d.planDate,
      source === 'IMPORT' ? 'IMPORT' : existing ? 'UPDATE' : 'CREATE', reason,
      actor.userId ?? null, actor.name ?? null,
    ],
  );
  return { decisionId, previousStatus: existing?.decision_status ?? null };
}

/* ── 6. Import: one set of rules for the preview and the commit ────────────── */

/*
 * checkImport checks a file twice: for the preview, and again inside the commit's transaction on the
 * rows the preview returned, which come back with its fingerprint. The 2026-10-28 build committed the
 * browser's copy of the preview rows after checking only their shape and the booked quantity: a row
 * without a category took the code's first category, the Sales Order rule was never checked, two rows
 * for one item both saved, and an item with no purchase item aborted the whole import.
 */

/** Letters and digits only, in lower case: how a column header or a decision word is compared. */
const wordKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Every way a sheet writes a decision: the screen's words, the export's codes and short forms. */
const DECISION_WORDS = new Map<string, Decision>([
  ...DECISION_CODES.map((c) => [wordKey(c), c] as const),
  ...DECISION_CODES.map((c) => [wordKey(DECISION_LABEL[c]), c] as const),
  ['pending', 'PENDING'], ['keep', 'KEEP_IN_STOCK'], ['booked', 'BOOKED_IN_ORDER'],
  ['bookedinorder', 'BOOKED_IN_ORDER'], ['consume', 'CONSUME_TRANSFER'], ['consumetransfer', 'CONSUME_TRANSFER'],
  ['scrap', 'SCRAP_PROPOSAL'], ['review', 'REVIEW_REQUIRED'],
]);

/** The columns the import reads, by header (compared as wordKey); the export's own names come first. */
const IMPORT_COLUMNS = {
  itemCode: ['itemcode'],
  category: ['category'],
  recordId: ['recordid'],
  decisionStatus: ['decisionstatus', 'decision'],
  reviewWeek: ['week', 'reviewweek'],
  planDate: ['plandate'],
  actualDecisionDate: ['actualdate', 'actualdecisiondate'],
  linkedSoNo: ['linkedsono', 'sono', 'salesorderno'],
  bookedQty: ['bookedqty'],
  remarks: ['remarkssonoandqty', 'remarks'],
} as const;
type ImportField = keyof typeof IMPORT_COLUMNS;
const IMPORT_FIELDS = Object.keys(IMPORT_COLUMNS) as ImportField[];

/** One row as the file (or the preview) gives it, before any rule: every field as text. */
type ImportInput = { rowNumber: number } & Record<ImportField, string>;

/** A row that passes every rule and changes its item's decision: what the preview lists and the commit saves. */
export interface ImportRow extends DecisionFields {
  rowNumber: number;
  /** The inventory record (Record ID) the row updates. */
  recordId: number;
  itemCode: string;
  category: string;
  /** When the item's decision was last saved (null: it has none yet). The commit refuses if it moved. */
  decisionUpdatedAt: string | null;
}

type RowCheck =
  | { kind: 'row'; key: string; itemId: number; row: ImportRow; unchanged: boolean }
  | { kind: 'rejected' | 'skipped'; key: string | null; reason: string };

interface RowNote { rowNumber: number; itemCode: string; reason: string }

interface InventoryTarget {
  id: number | string;
  item_id: number | string | null;
  item_code: string;
  category: string;
  live_stock_qty: string | number;
}

interface SavedDecision {
  item_code: string;
  category: string;
  decision_status: string;
  review_week: string | null;
  plan_date: unknown;
  actual_decision_date: unknown;
  linked_so_no: string | null;
  booked_qty: string | number | null;
  remarks: string | null;
  updated_at: unknown;
}

const targetKey = (code: string, category: string) => `${code}\u0000${category}`;
const isoOf = (v: unknown) => new Date(v as string).toISOString();

/** A cell as the text a person sees: a date as YYYY-MM-DD, a formula as its result, rich text joined. */
function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    const o = v as { richText?: Array<{ text?: string }>; result?: unknown; text?: unknown };
    if (Array.isArray(o.richText)) return o.richText.map((p) => p.text ?? '').join('').trim();
    if ('result' in o) return cellText(o.result);
    if ('text' in o) return cellText(o.text);
    return '';
  }
  const s = String(v).trim();
  // The CSV export keeps formula-like text behind a ' (csvGuard); read back, it is the text itself.
  return /^'[=+\-@]/.test(s) ? s.slice(1) : s;
}

/** A date as YYYY-MM-DD from YYYY-MM-DD or a day-first DD-MM-YYYY / DD/MM/YYYY. Undefined: not a date. */
function dateCell(text: string): string | null | undefined {
  if (!text) return null;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  const dayFirst = iso ? null : /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  if (!iso && !dayFirst) return undefined;
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]].map(Number) : [dayFirst![3], dayFirst![2], dayFirst![1]].map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (y < 1900 || y > 2100 || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined;
  return date.toISOString().slice(0, 10);
}

/** A quantity: empty is zero, and Indian digit grouping (1,23,456.5) is read. Undefined: not zero or more. */
function qtyCell(text: string): number | undefined {
  if (!text) return 0;
  const n = Number(text.replace(/,/g, ''));
  // NUMERIC(18, 4): the figure as the table keeps it, so a re-import compares like with like.
  return Number.isFinite(n) && n >= 0 && n < 1e14 ? Math.round(n * 1e4) / 1e4 : undefined;
}

/**
 * The export writes "SO: <no.> (Qty: <qty>) " before a booking's remarks (the sheet's "Remarks (SO No.
 * and Qty)" column); read back, the remarks are what follows. A round trip through the export added
 * the prefix once more each time.
 */
function remarksOf(text: string, linkedSoNo: string): string {
  if (!linkedSoNo) return text;
  const prefix = `SO: ${linkedSoNo} (Qty: `;
  let rest = text;
  while (rest.startsWith(prefix)) {
    const qtyEnd = /^[0-9.,]*\)\s*/.exec(rest.slice(prefix.length));
    if (!qtyEnd) break;
    rest = rest.slice(prefix.length + qtyEnd[0].length);
  }
  return rest;
}

/** Whether a row leaves the saved decision as it is (with none saved yet: a bare Pending Review row). */
function sameAsSaved(d: DecisionFields, saved: SavedDecision | null): boolean {
  if (!saved) {
    return d.decisionStatus === 'PENDING' && !d.reviewWeek && !d.planDate && !d.actualDecisionDate
      && !d.linkedSoNo && d.bookedQty === 0 && !d.remarks;
  }
  // The saved booking as the register shows it: none on a decision that is not a booking.
  const booked = isBooking(saved.decision_status);
  return saved.decision_status === d.decisionStatus
    && (saved.review_week ?? '') === d.reviewWeek
    && (saved.plan_date ? toDateOnly(saved.plan_date) : null) === d.planDate
    && (saved.actual_decision_date ? toDateOnly(saved.actual_decision_date) : null) === d.actualDecisionDate
    && (booked ? saved.linked_so_no ?? '' : '') === d.linkedSoNo
    && (booked ? Number(saved.booked_qty ?? 0) : 0) === d.bookedQty
    && (saved.remarks ?? '') === d.remarks;
}

/** One row against the register: the item it names, then the decision's own rules. */
function checkRow(input: ImportInput, candidates: InventoryTarget[], savedOf: Map<string, SavedDecision>): RowCheck {
  const code = input.itemCode;
  const reject = (key: string | null, reason: string): RowCheck => ({ kind: 'rejected', key, reason });
  if (!code) return reject(null, 'The Item Code is empty.');
  const category = input.category.toUpperCase();
  if (category && !(CATEGORY_CODES as readonly string[]).includes(category)) {
    return reject(null, `Category "${input.category}" is not one of RM, FG, TRADING, WIP or GENERAL.`);
  }
  const recordId = input.recordId ? Number(input.recordId) : null;
  if (recordId !== null && !(Number.isInteger(recordId) && recordId > 0)) {
    return reject(null, `Record ID "${input.recordId}" is not a record number from the register.`);
  }

  // The item: by code and category. A code in several categories needs its category (or its Record ID):
  // the 2026-10-28 build took whichever category the database returned first.
  let target: InventoryTarget | undefined;
  if (category) {
    target = candidates.find((c) => c.category === category);
    if (!target) return reject(null, `Item ${code} is not in the ${category} stock register.`);
  } else if (recordId !== null) {
    target = candidates.find((c) => Number(c.id) === recordId);
    if (!target) return reject(null, `Record ID ${recordId} is not item ${code}. Correct the Record ID, or clear it and fill in the Category.`);
  } else if (candidates.length === 0) {
    return reject(null, `Item ${code} is not in the stock register.`);
  } else if (candidates.length > 1) {
    const categories = candidates.map((c) => c.category).sort().join(', ');
    return reject(null, `Item ${code} is in more than one category (${categories}). Fill in the Category column.`);
  } else {
    target = candidates[0];
  }
  const key = targetKey(target.item_code, target.category);
  if (recordId !== null && Number(target.id) !== recordId) {
    return reject(key, `Record ID ${recordId} is not item ${code} in ${target.category}. Correct the Record ID or clear it.`);
  }
  if (target.item_id === null || target.item_id === undefined) {
    return {
      kind: 'skipped', key,
      reason: `Item ${code} (${target.category}) is not linked to a purchase item, so it cannot hold a decision yet. Link it in the Item Master; this row was left out.`,
    };
  }

  if (!input.decisionStatus) {
    return reject(key, 'The Decision Status is empty. Write the decision, or Pending Review to leave the item undecided.');
  }
  const decisionStatus = DECISION_WORDS.get(wordKey(input.decisionStatus));
  if (!decisionStatus) {
    return reject(key, `Decision Status "${input.decisionStatus}" is not one of: ${Object.values(DECISION_LABEL).join(', ')}.`);
  }
  const planDate = dateCell(input.planDate);
  if (planDate === undefined) return reject(key, `Plan Date "${input.planDate}" is not a date. Write it as YYYY-MM-DD or DD-MM-YYYY.`);
  const actualDecisionDate = dateCell(input.actualDecisionDate);
  if (actualDecisionDate === undefined) {
    return reject(key, `Actual Date "${input.actualDecisionDate}" is not a date. Write it as YYYY-MM-DD or DD-MM-YYYY.`);
  }
  if (input.reviewWeek.length > 50) return reject(key, 'The Week can be at most 50 characters.');
  const bookedQty = qtyCell(input.bookedQty);
  if (bookedQty === undefined) return reject(key, `Booked Qty "${input.bookedQty}" is not a quantity of zero or more.`);
  // A booking on any other decision could mean the decision is wrong or the booking is left over;
  // the file does not say which, so the row is refused rather than one of them dropped.
  if (!isBooking(decisionStatus) && (input.linkedSoNo || bookedQty > 0)) {
    return reject(
      key,
      `The row books stock (Sales Order No. or Booked Qty) but its decision is ${DECISION_LABEL[decisionStatus]}. `
        + 'Only Booked in Open Order holds a booking: clear the Sales Order No. and Booked Qty, or set the decision to Booked in Open Order.',
    );
  }

  const fields: DecisionFields = {
    decisionStatus, reviewWeek: input.reviewWeek, planDate, actualDecisionDate,
    linkedSoNo: input.linkedSoNo, bookedQty, remarks: remarksOf(input.remarks, input.linkedSoNo),
  };
  const problem = decisionProblem(fields, Number(target.live_stock_qty));
  if (problem) return reject(key, problem);

  const saved = savedOf.get(key) ?? null;
  return {
    kind: 'row', key, itemId: Number(target.item_id), unchanged: sameAsSaved(fields, saved),
    row: {
      rowNumber: input.rowNumber, recordId: Number(target.id), itemCode: target.item_code, category: target.category,
      ...fields, decisionUpdatedAt: saved ? isoOf(saved.updated_at) : null,
    },
  };
}

/**
 * Checks import rows against the register and the saved decisions; one result per row, in order.
 * The preview and the commit both call it — the commit inside its transaction with the decisions
 * locked — so a row is saved only if it passes the very rules the preview showed.
 */
async function checkImport(db: Queryable, inputs: ImportInput[], lock = false): Promise<RowCheck[]> {
  const codes = [...new Set(inputs.map((i) => i.itemCode).filter(Boolean))];
  const targets = codes.length === 0 ? [] : await txQuery<InventoryTarget>(
    db,
    `SELECT id, item_id, item_code, category, live_stock_qty
       FROM inventory_items
      WHERE item_code = ANY($1::text[]) AND deleted_at IS NULL`,
    [codes],
  );
  const saved = codes.length === 0 ? [] : await txQuery<SavedDecision>(
    db,
    `SELECT item_code, category, decision_status, review_week, plan_date, actual_decision_date,
            linked_so_no, booked_qty, remarks, updated_at
       FROM inventory_stock_decisions
      WHERE item_code = ANY($1::text[])${lock ? ' FOR UPDATE' : ''}`,
    [codes],
  );
  const targetsOf = new Map<string, InventoryTarget[]>();
  for (const t of targets) targetsOf.set(t.item_code, [...(targetsOf.get(t.item_code) ?? []), t]);
  const savedOf = new Map(saved.map((d) => [targetKey(d.item_code, d.category), d]));

  const checks = inputs.map((input) => checkRow(input, targetsOf.get(input.itemCode) ?? [], savedOf));

  // Two rows for one item: neither is saved, as nothing says which of them was meant.
  const rowsOf = new Map<string, number[]>();
  checks.forEach((c, i) => {
    if (c.key) rowsOf.set(c.key, [...(rowsOf.get(c.key) ?? []), i]);
  });
  for (const [key, at] of rowsOf) {
    if (at.length < 2) continue;
    const list = at.map((i) => inputs[i].rowNumber).join(', ');
    for (const i of at) {
      checks[i] = { kind: 'rejected', key, reason: `This item and category are in the file more than once (rows ${list}). Keep one row for each item.` };
    }
  }
  return checks;
}

/** The preview's fingerprint: the rows it would save, each with its decision's last save, as one value. */
export function importFingerprint(rows: ReadonlyArray<Partial<Record<keyof ImportRow, unknown>>>): string {
  const canonical = rows
    .map((r) => [
      Number(r.rowNumber), Number(r.recordId), String(r.itemCode ?? ''), String(r.category ?? ''),
      String(r.decisionStatus ?? ''), String(r.reviewWeek ?? ''), r.planDate ?? null, r.actualDecisionDate ?? null,
      String(r.linkedSoNo ?? ''), Number(r.bookedQty ?? 0), String(r.remarks ?? ''), r.decisionUpdatedAt ?? null,
    ])
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** The item rows of an uploaded register: the first sheet of a workbook, or a CSV file. */
async function readImportFile(file: Express.Multer.File): Promise<ImportInput[]> {
  const wb = new ExcelJS.Workbook();
  const isCsv = /\.csv$/i.test(file.originalname) || /csv/i.test(file.mimetype);
  let ws: ExcelJS.Worksheet | undefined;
  try {
    if (isCsv) {
      // Every cell as written: the reader's own conversion turns a code such as 1E5 into a number.
      ws = await wb.csv.read(Readable.from([file.buffer]), { map: (v: unknown) => v });
    } else {
      await wb.xlsx.load(file.buffer as unknown as ArrayBuffer);
      ws = wb.worksheets[0];
    }
  } catch {
    throw ValidationError('This file could not be read. Choose an Excel workbook (.xlsx) or a CSV file, such as the register’s export.');
  }
  if (!ws) throw ValidationError('The workbook has no sheet to import.');

  const columns: Partial<Record<ImportField, number>> = {};
  ws.getRow(1).eachCell((cell, colNumber) => {
    const header = wordKey(cellText(cell.value));
    for (const field of IMPORT_FIELDS) {
      if (columns[field] === undefined && (IMPORT_COLUMNS[field] as readonly string[]).includes(header)) columns[field] = colNumber;
    }
  });
  if (!columns.itemCode || !columns.decisionStatus) {
    throw ValidationError('The first row of the file needs the Item Code and Decision Status columns. Start from the register’s export.');
  }

  const inputs: ImportInput[] = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const input = { rowNumber } as ImportInput;
    for (const field of IMPORT_FIELDS) {
      const col = columns[field];
      input[field] = col ? cellText(row.getCell(col).value) : '';
    }
    // A row with nothing in the columns read here (a note, a total) is not an item row.
    if (IMPORT_FIELDS.some((f) => input[f] !== '')) inputs.push(input);
  });
  return inputs;
}

/**
 * Reads the uploaded file. A body that ends before its file does is the upload's fault, not the
 * server's: it answered 500 "Unexpected end of form" (production log, 2026-10-28).
 */
const readUpload: RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, (err?: unknown) => {
    if (!err) {
      next();
    } else if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      next(ValidationError(`The file is larger than ${UPLOAD_LIMIT_MB} MB. Split it into smaller files.`));
    } else if (err instanceof multer.MulterError) {
      next(ValidationError('Send one Excel or CSV file to check.'));
    } else {
      next(ValidationError('The file did not arrive completely. Choose it again and retry.'));
    }
  });
};

/* ── 6a. POST /inventory/movement-decisions/import-preview ─────────────────── */

movementDecisionRouter.post(
  '/import-preview',
  requirePermission('inventory.adjust'),
  readUpload,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) throw ValidationError('Choose the Excel or CSV file to check.');
    const inputs = await readImportFile(req.file);
    if (inputs.length === 0) throw ValidationError('The file has no item rows below its header row.');
    const checks = await checkImport(await getDatabase(), inputs);

    const rows: ImportRow[] = [];
    const rejectedRows: RowNote[] = [];
    const skippedRows: RowNote[] = [];
    let unchanged = 0;
    checks.forEach((c, i) => {
      if (c.kind === 'row') {
        if (c.unchanged) unchanged += 1;
        else rows.push(c.row);
      } else {
        (c.kind === 'skipped' ? skippedRows : rejectedRows).push({ rowNumber: inputs[i].rowNumber, itemCode: inputs[i].itemCode, reason: c.reason });
      }
    });

    sendOk(res, {
      totalRows: inputs.length,
      validRowsCount: rows.length + unchanged,
      changedRowsCount: rows.length,
      unchangedRowsCount: unchanged,
      rejectedRowsCount: rejectedRows.length,
      skippedRowsCount: skippedRows.length,
      rejectedRows,
      skippedRows,
      // Every row the commit would save, with the fingerprint it must come back with (the 2026-10-28
      // screen committed the first 50 rows it was shown).
      rows,
      fingerprint: importFingerprint(rows),
    });
  }),
);

/* ── 6b. POST /inventory/movement-decisions/import-commit ──────────────────── */

const importCommitSchema = z.object({
  // Each row as the preview returned it. Only the shape is read here: checkImport checks every rule again.
  rows: z.array(z.object({
    rowNumber: z.coerce.number().int().min(1),
    recordId: z.union([z.number(), z.string()]).nullable().optional(),
    itemCode: z.string().nullable().optional(),
    category: z.string().nullable().optional(),
    decisionStatus: z.string().nullable().optional(),
    reviewWeek: z.string().nullable().optional(),
    planDate: z.string().nullable().optional(),
    actualDecisionDate: z.string().nullable().optional(),
    linkedSoNo: z.string().nullable().optional(),
    bookedQty: z.union([z.number(), z.string()]).nullable().optional(),
    remarks: z.string().nullable().optional(),
    decisionUpdatedAt: z.string().nullable().optional(),
  })).min(1, 'There is nothing to import.'),
  fingerprint: z.string().min(1),
  reason: z.string().trim().max(1000).optional().default(''),
});
type CommitRow = z.infer<typeof importCommitSchema>['rows'][number];

const inputOf = (r: CommitRow): ImportInput => ({
  rowNumber: r.rowNumber,
  recordId: r.recordId === null || r.recordId === undefined ? '' : String(r.recordId).trim(),
  itemCode: (r.itemCode ?? '').trim(),
  category: (r.category ?? '').trim(),
  decisionStatus: (r.decisionStatus ?? '').trim(),
  reviewWeek: (r.reviewWeek ?? '').trim(),
  planDate: (r.planDate ?? '').trim(),
  actualDecisionDate: (r.actualDecisionDate ?? '').trim(),
  linkedSoNo: (r.linkedSoNo ?? '').trim(),
  bookedQty: r.bookedQty === null || r.bookedQty === undefined ? '' : String(r.bookedQty).trim(),
  remarks: (r.remarks ?? '').trim(),
});

movementDecisionRouter.post(
  '/import-commit',
  requirePermission('inventory.adjust'),
  validateBody(importCommitSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { rows, fingerprint, reason } = req.body as z.infer<typeof importCommitSchema>;
    const actor = actorFrom(req);
    if (importFingerprint(rows) !== fingerprint) {
      throw ConflictError('These rows are not the ones the preview checked, so nothing was imported. Check the file again, then import.');
    }

    const result = await withTransaction(async (tx) => {
      const inputs = rows.map(inputOf);
      const checks = await checkImport(tx, inputs, true);
      const rowLabel = (i: number) => `Row ${inputs[i].rowNumber}${inputs[i].itemCode ? ` (${inputs[i].itemCode})` : ''}`;

      const failed = checks.flatMap((c, i) => (
        c.kind === 'rejected' ? [{ field: `row ${inputs[i].rowNumber}`, message: `${rowLabel(i)}: ${c.reason}` }] : []
      ));
      if (failed.length > 0) {
        throw ValidationError(
          `${failed.length === 1 ? 'A row no longer passes' : `${failed.length} rows no longer pass`} the checks, so nothing was imported. Check the file again.`,
          failed,
        );
      }
      // A decision saved by someone else since the preview: importing would overwrite what nobody reviewed.
      const moved = checks.flatMap((c, i) => (
        c.kind === 'row' && (c.row.decisionUpdatedAt !== (rows[i].decisionUpdatedAt ?? null) || c.row.recordId !== Number(rows[i].recordId))
          ? [inputs[i].rowNumber] : []
      ));
      if (moved.length > 0) {
        throw ConflictError(
          `The decision on ${moved.length === 1 ? 'row' : 'rows'} ${moved.join(', ')} was changed after the preview, so nothing was imported. ` +
            'Check the file again to see the latest decisions, then import.',
          { rows: moved },
        );
      }

      let committed = 0;
      let unchanged = 0;
      const skipped: RowNote[] = [];
      for (const [i, c] of checks.entries()) {
        if (c.kind === 'skipped') {
          skipped.push({ rowNumber: inputs[i].rowNumber, itemCode: inputs[i].itemCode, reason: c.reason });
        } else if (c.kind === 'row' && c.unchanged) {
          unchanged += 1;
        } else if (c.kind === 'row') {
          await saveDecision(tx, { itemId: c.itemId, itemCode: c.row.itemCode, category: c.row.category }, c.row, actor, reason, 'IMPORT');
          committed += 1;
        }
      }

      await auditIn(tx, {
        actor,
        action: 'IMPORT',
        entity: 'inventory_decisions',
        entityLabel: 'Stock Movement & Decision Import',
        after: { committed, unchanged, skipped: skipped.map((s) => s.rowNumber) },
        message: `Imported ${committed} decision change(s) from a file; ${unchanged} row(s) matched the saved decision` +
          `${skipped.length > 0 ? ` and ${skipped.length} row(s) were left out (item not linked to a purchase item)` : ''}. ` +
          `Reason: ${reason}. No stock was moved.`,
      });
      return { committed, unchanged, skipped };
    });

    sendOk(res, {
      committedCount: result.committed,
      unchangedCount: result.unchanged,
      skippedCount: result.skipped.length,
      skipped: result.skipped,
    });
  }),
);

/* ── 7. POST /inventory/movement-decisions/:itemCode/approve | reject ──────── */

/**
 * A System Admin's verdict on a scrap proposal waiting for approval, recorded with who decided, when
 * and why in the decision's history and the audit trail. Approving moves no stock either: it records
 * that the scrap may go ahead; a physical write-off is its own approved stock adjustment.
 */
function decideScrapProposal(verdict: 'APPROVED' | 'REJECTED') {
  return asyncHandler(async (req: Request, res: Response) => {
    const itemCode = req.params.itemCode.trim();
    const body = req.body as z.infer<typeof approvalSchema>;
    const actor = actorFrom(req);
    const approve = verdict === 'APPROVED';

    const result = await withTransaction(async (tx) => {
      const d = await txQueryOne<{
        id: number | string; item_id: number | string; decision_status: string; approval_status: string; updated_at: unknown;
      }>(
        tx,
        `SELECT id, item_id, decision_status, approval_status, updated_at
           FROM inventory_stock_decisions WHERE item_code = $1 AND category = $2 FOR UPDATE`,
        [itemCode, body.category],
      );
      if (!d || d.decision_status !== 'SCRAP_PROPOSAL' || d.approval_status !== 'PENDING') {
        throw ConflictError(`Item ${itemCode} (${body.category}) has no scrap proposal waiting for approval.`);
      }
      if (body.decisionUpdatedAt && new Date(body.decisionUpdatedAt).getTime() !== new Date(d.updated_at as string).getTime()) {
        throw ConflictError('This scrap proposal was changed after you opened it. Refresh the list and check it again.');
      }
      const decisionId = Number(d.id);
      await txQuery(
        tx,
        `UPDATE inventory_stock_decisions
            SET approval_status = $1, approved_by = $2, approved_by_name = $3, approved_at = now(),
                updated_by = $2, updated_at = now()
          WHERE id = $4`,
        [verdict, actor.userId ?? null, actor.name ?? null, decisionId],
      );
      await txQuery(
        tx,
        `INSERT INTO inventory_stock_decision_audits (
           decision_id, item_id, item_code, category, previous_status, new_status,
           action_type, reason, changed_by, changed_by_name
         ) VALUES ($1, $2, $3, $4, 'SCRAP_PROPOSAL', 'SCRAP_PROPOSAL', $5, $6, $7, $8)`,
        [decisionId, d.item_id, itemCode, body.category, approve ? 'APPROVE' : 'REJECT', body.reason || null, actor.userId ?? null, actor.name ?? null],
      );
      await auditIn(tx, {
        actor,
        action: approve ? 'APPROVE' : 'REJECT',
        entity: 'inventory_decision',
        entityId: decisionId,
        entityLabel: `${itemCode} (${body.category})`,
        before: { approvalStatus: 'PENDING' },
        after: { approvalStatus: verdict },
        message: `${approve ? 'Approved' : 'Rejected'} the scrap proposal for item ${itemCode} (${body.category})` +
          `${body.reason ? `. Reason: ${body.reason}` : ''}. No stock was moved.`,
      });
      return { decisionId, itemCode, category: body.category, approvalStatus: verdict };
    });
    sendOk(res, result);
  });
}

movementDecisionRouter.post(
  '/:itemCode/approve',
  requirePermission('system.admin'),
  validateBody(approvalSchema),
  decideScrapProposal('APPROVED'),
);

movementDecisionRouter.post(
  '/:itemCode/reject',
  requirePermission('system.admin'),
  validateBody(rejectionSchema),
  decideScrapProposal('REJECTED'),
);

/* ── 8. POST /inventory/movement-decisions/:itemCode ───────────────────────── */

movementDecisionRouter.post(
  '/:itemCode',
  requirePermission('inventory.adjust'),
  validateBody(updateDecisionSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const itemCode = req.params.itemCode.trim();
    const body = req.body as z.infer<typeof updateDecisionSchema>;
    const actor = actorFrom(req);

    const result = await withTransaction(async (tx) => {
      const invItem = await txQueryOne<{ item_id: number | string | null; live_stock_qty: string | number }>(
        tx,
        `SELECT item_id, live_stock_qty
           FROM inventory_items
          WHERE item_code = $1 AND category = $2 AND deleted_at IS NULL`,
        [itemCode, body.category],
      );
      if (!invItem) throw NotFoundError(`Item ${itemCode} in the ${body.category} stock register`);
      if (invItem.item_id === null) {
        throw BusinessRuleError(
          `Item ${itemCode} (${body.category}) is not linked to a purchase item, so it cannot hold a decision yet. Link it in the Item Master first.`,
        );
      }

      // Only Booked in Open Order holds a booking. The screen hides the Sales Order No. and quantity
      // for every other decision but sent what they held, so an item changed away from Booked went
      // on counting as booked: the decision chosen is what was meant, and the hidden values are not.
      const booking = isBooking(body.decisionStatus);
      const fields: DecisionFields = {
        decisionStatus: body.decisionStatus,
        reviewWeek: body.reviewWeek,
        planDate: body.planDate ?? null,
        actualDecisionDate: body.actualDecisionDate ?? null,
        linkedSoNo: booking ? body.linkedSoNo : '',
        bookedQty: booking ? body.bookedQty : 0,
        remarks: body.remarks,
      };
      const problem = decisionProblem(fields, Number(invItem.live_stock_qty));
      if (problem) throw ValidationError(problem);

      // A scrap proposal records a recommendation only: saveDecision writes no stock, ledger or balance.
      const saved = await saveDecision(
        tx, { itemId: Number(invItem.item_id), itemCode, category: body.category }, fields, actor, body.reason, 'WORKSPACE',
      );
      const approvalStatus = approvalFor(body.decisionStatus);
      await auditIn(tx, {
        actor,
        action: saved.previousStatus === null ? 'CREATE' : 'UPDATE',
        entity: 'inventory_decision',
        entityId: saved.decisionId,
        entityLabel: `${itemCode} (${body.category})`,
        before: saved.previousStatus === null ? undefined : { decisionStatus: saved.previousStatus },
        after: { decisionStatus: body.decisionStatus, approvalStatus, linkedSoNo: fields.linkedSoNo || null, bookedQty: fields.bookedQty },
        message: `Set the stock decision of item ${itemCode} (${body.category}) to ${DECISION_LABEL[body.decisionStatus]}` +
          `${approvalStatus === 'PENDING' ? ', waiting for System Admin approval' : ''}. Reason: ${body.reason}. No stock was moved.`,
      });

      return { decisionId: saved.decisionId, itemCode, category: body.category, decisionStatus: body.decisionStatus, approvalStatus };
    });

    sendOk(res, result);
  }),
);
