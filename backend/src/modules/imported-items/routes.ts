import { Router } from 'express';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { requireAnyPermission } from '../../auth/middleware.js';
import { actorFrom, audit } from '../../core/audit.js';
import { NotFoundError } from '../../core/errors.js';
import { asyncHandler, attachmentDisposition, parsedQuery, sendOk, validateBody, validateQuery } from '../../core/http.js';
import { query, queryOne, SqlBuilder } from '../../db/index.js';
import {
  IMPORTED_DEST_SPREADSHEET_ID,
  IMPORTED_MASTER_SPREADSHEET_ID,
  PURCHASE_SOURCE_1_SPREADSHEET_ID,
  PURCHASE_SOURCE_2_SPREADSHEET_ID,
  normText,
  parseNum,
} from './matcher.js';
import { pushManualPlanningToSheet, syncImportedItemsTracker } from './sync.js';

const router = Router();

const VIEW_RIGHTS = [
  'inventory.view',
  'item.view',
  'report.view',
  'dashboard.view',
  'grn.view',
  'po.view',
  'requisition.view',
  'direct_issue.view',
] as const;

const EDIT_RIGHTS = [
  'item.edit',
  'inventory.adjust',
  'grn.create',
  'requisition.issue',
  'po.create',
  'system.admin',
] as const;

const SYNC_RIGHTS = ['item.edit', 'inventory.adjust', 'sync.admin', 'system.admin'] as const;

router.get(
  '/summary',
  requireAnyPermission(...VIEW_RIGHTS),
  asyncHandler(async (_req, res) => {
    const syncState = await queryOne<{
      last_sync_started_at: unknown;
      last_sync_completed_at: unknown;
      last_sync_status: string;
      last_sync_error: string | null;
      last_sheet_write_at: unknown;
      summary_json: Record<string, unknown>;
    }>('SELECT * FROM imported_item_sync_state WHERE id = 1', []);

    const liveCounts = await queryOne<{
      total_items: number;
      matched_purchase: number;
      matched_inventory: number;
      used_fallback: number;
      with_manual_levels: number;
    }>(
      `SELECT COUNT(*)::int AS total_items,
              COUNT(*) FILTER (WHERE matched_in_purchase)::int AS matched_purchase,
              COUNT(*) FILTER (WHERE matched_in_inventory)::int AS matched_inventory,
              COUNT(*) FILTER (WHERE used_inventory_fallback)::int AS used_fallback,
              COUNT(*) FILTER (WHERE manual_min_level IS NOT NULL OR manual_max_level IS NOT NULL OR manual_reorder_level IS NOT NULL)::int AS with_manual_levels
         FROM imported_item_master`,
      [],
    );

    const txnCounts = await queryOne<{
      inward_cnt: number;
      outward_cnt: number;
      adj_cnt: number;
      total_cnt: number;
    }>(
      `SELECT COUNT(*) FILTER (WHERE txn_type = 'INWARD')::int AS inward_cnt,
              COUNT(*) FILTER (WHERE txn_type = 'OUTWARD')::int AS outward_cnt,
              COUNT(*) FILTER (WHERE txn_type = 'ADJUSTMENT')::int AS adj_cnt,
              COUNT(*)::int AS total_cnt
         FROM imported_item_transactions`,
      [],
    );

    const excCounts = await query<{ exception_type: string; cnt: number }>(
      `SELECT exception_type, COUNT(*)::int AS cnt FROM imported_item_exceptions GROUP BY exception_type ORDER BY cnt DESC`,
      [],
    );

    const months = await query<{ month_key: string }>(
      `SELECT DISTINCT month_key FROM imported_item_monthly_trends ORDER BY month_key DESC`,
      [],
    );

    const categories = await query<{ category: string }>(
      `SELECT DISTINCT category FROM imported_item_master WHERE category <> '' ORDER BY category ASC`,
      [],
    );

    sendOk(res, {
      syncState,
      counts: {
        ...(liveCounts ?? { total_items: 0, matched_purchase: 0, matched_inventory: 0, used_fallback: 0, with_manual_levels: 0 }),
        ...(txnCounts ?? { inward_cnt: 0, outward_cnt: 0, adj_cnt: 0, total_cnt: 0 }),
        exceptionsByType: excCounts,
      },
      availableMonths: months.map((m) => m.month_key),
      availableCategories: categories.map((c) => c.category),
      spreadsheets: {
        masterId: IMPORTED_MASTER_SPREADSHEET_ID,
        destinationId: IMPORTED_DEST_SPREADSHEET_ID,
        purchaseSource1Id: PURCHASE_SOURCE_1_SPREADSHEET_ID,
        purchaseSource2Id: PURCHASE_SOURCE_2_SPREADSHEET_ID,
      },
    });
  }),
);

const itemsFilterSchema = z.object({
  search: z.string().trim().optional(),
  category: z.string().trim().optional(),
  sourceFilter: z.enum(['ALL', 'PURCHASE', 'FALLBACK', 'UNMATCHED']).default('ALL'),
});

router.get(
  '/items',
  requireAnyPermission(...VIEW_RIGHTS),
  validateQuery(itemsFilterSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof itemsFilterSchema>>(res);
    const sb = new SqlBuilder();
    if (q.search) {
      const p = sb.push(`%${q.search}%`);
      sb.addRaw(`(item_code ILIKE ${p} OR item_name ILIKE ${p} OR item_specification ILIKE ${p})`);
    }
    if (q.category && q.category !== 'ALL') {
      sb.add('category = ?', q.category);
    }
    if (q.sourceFilter === 'PURCHASE') sb.addRaw('matched_in_purchase = TRUE');
    else if (q.sourceFilter === 'FALLBACK') sb.addRaw('used_inventory_fallback = TRUE');
    else if (q.sourceFilter === 'UNMATCHED') sb.addRaw('matched_in_purchase = FALSE AND matched_in_inventory = FALSE');

    const rows = await query(
      `SELECT * FROM imported_item_master ${sb.where()} ORDER BY source_row_number ASC NULLS LAST, item_code ASC`,
      sb.params,
    );
    sendOk(res, rows);
  }),
);

router.get(
  '/items/:code',
  requireAnyPermission(...VIEW_RIGHTS),
  asyncHandler(async (req, res) => {
    const codeNorm = normText(req.params.code);
    const item = await queryOne('SELECT * FROM imported_item_master WHERE item_code_norm = $1', [codeNorm]);
    if (!item) throw NotFoundError('Imported item');

    const [transactions, trends, exceptions] = await Promise.all([
      query(
        `SELECT * FROM imported_item_transactions WHERE item_code_norm = $1 ORDER BY txn_date DESC NULLS LAST, id DESC`,
        [codeNorm],
      ),
      query(
        `SELECT * FROM imported_item_monthly_trends WHERE item_code_norm = $1 ORDER BY month_key ASC`,
        [codeNorm],
      ),
      query(
        `SELECT * FROM imported_item_exceptions WHERE UPPER(TRIM(item_code)) = $1 ORDER BY id ASC`,
        [codeNorm],
      ),
    ]);

    sendOk(res, { item, transactions, trends, exceptions });
  }),
);

const txnFilterSchema = z.object({
  search: z.string().trim().optional(),
  itemCode: z.string().trim().optional(),
  month: z.string().trim().optional(),
  txnType: z.enum(['ALL', 'INWARD', 'OUTWARD', 'ADJUSTMENT']).default('ALL'),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
});

router.get(
  '/transactions',
  requireAnyPermission(...VIEW_RIGHTS),
  validateQuery(txnFilterSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof txnFilterSchema>>(res);
    const sb = new SqlBuilder();
    if (q.itemCode) sb.add('item_code_norm = ?', normText(q.itemCode));
    if (q.month && q.month !== 'ALL') sb.add('txn_month = ?', q.month);
    if (q.txnType !== 'ALL') sb.add('txn_type = ?', q.txnType);
    if (q.search) {
      const p = sb.push(`%${q.search}%`);
      sb.addRaw(`(item_code ILIKE ${p} OR item_name ILIKE ${p} OR po_no ILIKE ${p} OR grn_no ILIKE ${p} OR issue_ref ILIKE ${p} OR supplier_name ILIKE ${p})`);
    }
    const rows = await query(
      `SELECT * FROM imported_item_transactions ${sb.where()} ORDER BY txn_date DESC NULLS LAST, id DESC LIMIT ${Number(q.limit)}`,
      sb.params,
    );
    sendOk(res, rows);
  }),
);

const trendFilterSchema = z.object({
  search: z.string().trim().optional(),
  itemCode: z.string().trim().optional(),
  month: z.string().trim().optional(),
});

router.get(
  '/trends',
  requireAnyPermission(...VIEW_RIGHTS),
  validateQuery(trendFilterSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof trendFilterSchema>>(res);
    const sb = new SqlBuilder();
    if (q.itemCode) sb.add('item_code_norm = ?', normText(q.itemCode));
    if (q.month && q.month !== 'ALL') sb.add('month_key = ?', q.month);
    if (q.search) {
      const p = sb.push(`%${q.search}%`);
      sb.addRaw(`(item_code ILIKE ${p} OR item_name ILIKE ${p})`);
    }
    const rows = await query(
      `SELECT * FROM imported_item_monthly_trends ${sb.where()} ORDER BY month_key DESC, item_code ASC LIMIT 2500`,
      sb.params,
    );
    sendOk(res, rows);
  }),
);

const planningBodySchema = z.object({
  manualMinLevel: z.union([z.number(), z.string(), z.null()]).optional().transform((v) => (v === '' || v === null || v === undefined ? null : parseNum(v))),
  manualMaxLevel: z.union([z.number(), z.string(), z.null()]).optional().transform((v) => (v === '' || v === null || v === undefined ? null : parseNum(v))),
  manualReorderLevel: z.union([z.number(), z.string(), z.null()]).optional().transform((v) => (v === '' || v === null || v === undefined ? null : parseNum(v))),
  remarks: z.string().max(1000).optional().default(''),
});

router.put(
  '/planning/:code',
  requireAnyPermission(...EDIT_RIGHTS),
  validateBody(planningBodySchema),
  asyncHandler(async (req, res) => {
    const codeNorm = normText(req.params.code);
    const existing = await queryOne<{
      id: number;
      item_code: string;
      manual_min_level: unknown;
      manual_max_level: unknown;
      manual_reorder_level: unknown;
      manual_remarks: string;
    }>('SELECT id, item_code, manual_min_level, manual_max_level, manual_reorder_level, manual_remarks FROM imported_item_master WHERE item_code_norm = $1', [codeNorm]);
    if (!existing) throw NotFoundError('Imported item');

    const body = req.body as z.infer<typeof planningBodySchema>;
    const updated = await queryOne(
      `UPDATE imported_item_master
          SET manual_min_level = $2,
              manual_max_level = $3,
              manual_reorder_level = $4,
              manual_remarks = $5,
              manual_updated_by = $6,
              manual_updated_by_name = $7,
              manual_updated_at = now(),
              updated_at = now()
        WHERE item_code_norm = $1
        RETURNING *`,
      [
        codeNorm,
        body.manualMinLevel,
        body.manualMaxLevel,
        body.manualReorderLevel,
        body.remarks.trim(),
        req.user!.id,
        req.user!.employeeName ?? req.user!.employeeId,
      ],
    );

    await audit({
      actor: actorFrom(req),
      action: 'UPDATE',
      entity: 'imported_item_planning',
      entityId: existing.id,
      entityLabel: existing.item_code,
      before: {
        manualMinLevel: existing.manual_min_level,
        manualMaxLevel: existing.manual_max_level,
        manualReorderLevel: existing.manual_reorder_level,
        remarks: existing.manual_remarks,
      },
      after: body,
      message: `Updated manual stock planning levels for imported item ${existing.item_code}.`,
    });

    // Best-effort live push of Q:T cells to Destination Sheet without re-scraping sources
    let sheetSynced = false;
    try {
      sheetSynced = await pushManualPlanningToSheet(codeNorm, {
        min: body.manualMinLevel ?? null,
        max: body.manualMaxLevel ?? null,
        reorder: body.manualReorderLevel ?? null,
        remarks: body.remarks.trim(),
      });
    } catch (err) {
      console.warn('[imported-items] pushManualPlanningToSheet failed:', err instanceof Error ? err.message : err);
    }

    sendOk(res, { item: updated, sheetSynced });
  }),
);

const excFilterSchema = z.object({
  exceptionType: z.string().trim().optional(),
  search: z.string().trim().optional(),
});

router.get(
  '/exceptions',
  requireAnyPermission(...VIEW_RIGHTS),
  validateQuery(excFilterSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof excFilterSchema>>(res);
    const sb = new SqlBuilder();
    if (q.exceptionType && q.exceptionType !== 'ALL') sb.add('exception_type = ?', q.exceptionType);
    if (q.search) {
      const p = sb.push(`%${q.search}%`);
      sb.addRaw(`(item_code ILIKE ${p} OR item_name ILIKE ${p} OR details ILIKE ${p})`);
    }
    const rows = await query(
      `SELECT * FROM imported_item_exceptions ${sb.where()} ORDER BY severity DESC, exception_type ASC, item_code ASC LIMIT 2500`,
      sb.params,
    );
    sendOk(res, rows);
  }),
);

router.post(
  '/sync',
  requireAnyPermission(...SYNC_RIGHTS),
  asyncHandler(async (_req, res) => {
    const summary = await syncImportedItemsTracker({ forceFreshSourceRead: true });
    sendOk(res, summary);
  }),
);

router.get(
  '/export.xlsx',
  requireAnyPermission(...VIEW_RIGHTS),
  validateQuery(trendFilterSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof trendFilterSchema>>(res);
    const codeNorm = q.itemCode ? normText(q.itemCode) : null;
    const monthFilter = q.month && q.month !== 'ALL' ? q.month : null;

    const [items, txns, trends, exceptions] = await Promise.all([
      query<Record<string, unknown>>(
        codeNorm
          ? 'SELECT * FROM imported_item_master WHERE item_code_norm = $1 ORDER BY item_code'
          : 'SELECT * FROM imported_item_master ORDER BY source_row_number ASC NULLS LAST, item_code ASC',
        codeNorm ? [codeNorm] : [],
      ),
      query<Record<string, unknown>>(
        `SELECT * FROM imported_item_transactions
          WHERE ($1::text IS NULL OR item_code_norm = $1)
            AND ($2::text IS NULL OR txn_month = $2)
          ORDER BY txn_date DESC NULLS LAST, id DESC`,
        [codeNorm, monthFilter],
      ),
      query<Record<string, unknown>>(
        `SELECT * FROM imported_item_monthly_trends
          WHERE ($1::text IS NULL OR item_code_norm = $1)
            AND ($2::text IS NULL OR month_key = $2)
          ORDER BY item_code ASC, month_key ASC`,
        [codeNorm, monthFilter],
      ),
      query<Record<string, unknown>>(
        codeNorm
          ? 'SELECT * FROM imported_item_exceptions WHERE UPPER(TRIM(item_code)) = $1 ORDER BY id ASC'
          : 'SELECT * FROM imported_item_exceptions ORDER BY id ASC',
        codeNorm ? [codeNorm] : [],
      ),
    ]);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Zolex Purchase-to-Store ERP';

    const addTab = (name: string, headers: string[], rows: Array<Array<unknown>>) => {
      const ws = wb.addWorksheet(name.slice(0, 31));
      ws.addRow(headers);
      ws.getRow(1).font = { bold: true };
      ws.views = [{ state: 'frozen', ySplit: 1 }];
      for (const r of rows) ws.addRow(r);
      ws.columns.forEach((col, i) => {
        col.width = Math.min(42, Math.max(12, String(headers[i] ?? '').length + 4));
      });
    };

    addTab(
      'Imported Items Master',
      ['Sr. No.', 'Item Code', 'Item Name', 'Specification', 'Category', 'GRN Type', 'UOM', 'Country', 'Lead Time'],
      items.map((r, i) => [
        i + 1, r.item_code, r.item_name, r.item_specification, r.category, r.grn_type, r.uom, r.country, r.lead_time,
      ]),
    );

    addTab(
      'Complete Transaction History',
      ['Sr. No.', 'Transaction Date', 'Item Code', 'Item Name', 'UOM', 'Type', 'Inward Qty', 'Outward Qty', 'Adjustment Qty', 'Net Movement', 'PO No', 'GRN No', 'Issue Ref', 'Supplier', 'Department / Purpose', 'Rate', 'Value', 'Source Sheet', 'Source Tab', 'Source Ref'],
      txns.map((r, i) => [
        i + 1,
        r.txn_date ? String(r.txn_date).slice(0, 10) : 'MISSING_DATE',
        r.item_code, r.item_name, r.uom, r.txn_type,
        Number(r.inward_qty ?? 0), Number(r.outward_qty ?? 0), Number(r.adjustment_qty ?? 0), Number(r.net_movement ?? 0),
        r.po_no, r.grn_no, r.issue_ref, r.supplier_name, r.department_purpose,
        r.rate != null ? Number(r.rate) : '', r.purchase_value != null ? Number(r.purchase_value) : '',
        r.source_sheet, r.source_tab, r.source_record_ref,
      ]),
    );

    addTab(
      'Monthly Item-Wise Trend',
      ['Item Code', 'Item Name', 'UOM', 'Month', 'Opening Stock', 'Total Inward', 'Total Outward', 'Adjustment', 'Net Movement', 'Closing Stock', 'Inward Count', 'Outward Count', 'Purchase Value', 'Avg Monthly Consumption', 'Data Completeness'],
      trends.map((r) => [
        r.item_code, r.item_name, r.uom, r.month_key,
        r.opening_stock != null ? Number(r.opening_stock) : 'Incomplete Stock History',
        Number(r.total_inward ?? 0), Number(r.total_outward ?? 0), Number(r.total_adjustment ?? 0), Number(r.net_movement ?? 0),
        r.closing_stock != null ? Number(r.closing_stock) : 'Incomplete Stock History',
        Number(r.inward_count ?? 0), Number(r.outward_count ?? 0), Number(r.purchase_value ?? 0),
        r.avg_monthly_consumption != null ? Number(r.avg_monthly_consumption) : 'N/A',
        r.completeness_status,
      ]),
    );

    addTab(
      'Imported Items Stock Planning',
      ['Item Code', 'Item Name', 'UOM', 'Latest Stock', 'Avg Monthly Outward', 'Last 3M Outward', 'Last 6M Outward', 'Last 12M Outward', 'Max Monthly Outward', 'Min Monthly Outward', 'Last Inward Date', 'Last Outward Date', 'Last Purchase Qty', 'Suggested Min', 'Suggested Max', 'Suggested Reorder', 'Manual Min', 'Manual Max', 'Manual Reorder', 'Remarks', 'Stock & Suggestion Basis'],
      items.map((r) => [
        r.item_code, r.item_name, r.uom,
        r.latest_available_stock != null ? Number(r.latest_available_stock) : r.stock_completeness_status,
        r.avg_monthly_consumption != null ? Number(r.avg_monthly_consumption) : '',
        r.last_3m_consumption != null ? Number(r.last_3m_consumption) : '',
        r.last_6m_consumption != null ? Number(r.last_6m_consumption) : '',
        r.last_12m_consumption != null ? Number(r.last_12m_consumption) : '',
        r.max_monthly_consumption != null ? Number(r.max_monthly_consumption) : '',
        r.min_monthly_consumption != null ? Number(r.min_monthly_consumption) : '',
        r.last_inward_date ? String(r.last_inward_date).slice(0, 10) : '',
        r.last_outward_date ? String(r.last_outward_date).slice(0, 10) : '',
        r.last_purchase_qty != null ? Number(r.last_purchase_qty) : '',
        r.suggested_min_level != null ? Number(r.suggested_min_level) : '',
        r.suggested_max_level != null ? Number(r.suggested_max_level) : '',
        r.suggested_reorder_level != null ? Number(r.suggested_reorder_level) : '',
        r.manual_min_level != null ? Number(r.manual_min_level) : '',
        r.manual_max_level != null ? Number(r.manual_max_level) : '',
        r.manual_reorder_level != null ? Number(r.manual_reorder_level) : '',
        r.manual_remarks,
        `${r.stock_completeness_status} | ${r.suggestion_note}`,
      ]),
    );

    addTab(
      'Data Verification & Exceptions',
      ['Sr. No.', 'Exception Type', 'Severity', 'Item Code', 'Item Name', 'Source Sheet', 'Source Tab', 'Source Ref', 'Details'],
      exceptions.map((r, i) => [
        i + 1, r.exception_type, r.severity, r.item_code, r.item_name, r.source_sheet, r.source_tab, r.source_ref, r.details,
      ]),
    );

    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition('Imported_Items_Tracker', 'xlsx'));
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
  }),
);

export default router;
