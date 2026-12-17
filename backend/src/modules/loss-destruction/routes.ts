import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder, type Queryable } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, offsetOf, idParam, attachmentDisposition,
} from '../../core/http.js';
import { NotFoundError, BusinessRuleError, ValidationError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { auditIn, actorFrom, audit } from '../../core/audit.js';
import { nextDocumentNumber, dateStamp, timeStamp } from '../../domain/numbering.js';
import { financialYearOf } from '../../domain/financial-year.js';
import { dec, toQty } from '../../domain/money.js';
import { deductLossDestructionLine, reverseLossDestructionLine } from '../../domain/stock.js';
import { loadCompanySettings } from '../../domain/company.js';
import { sendPrintDocument } from '../../core/html.js';
import { renderLossDestructionHtml, type LossPrintData } from './loss-document.js';
import { printHtmlToPdf } from '../documents/render.js';
import { tableXlsx, XLSX_TABLE_CAP } from '../../core/xlsx-table.js';
import { kickImportedItemsSync } from '../imported-items/sync.js';
import { kickReorderIndentCheck } from '../../domain/reorder-indent.js';
import {
  kickLossDestroySheetSync,
  runLossDestroySheetSyncOnce,
  getLossDestroySyncMeta,
  LOSS_DESTROY_TAB,
} from './sheet-sync.js';

const router = Router();
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const LOSS_TYPES = ['DAMAGED', 'LOST', 'EXPIRED', 'UNUSABLE', 'SCRAP'] as const;

export const LOSS_DESTROY_REASONS = [
  'Obsolete / Old Material',
  'No Longer Required',
  'Damaged Material',
  'Expired Material',
  'Excess Stock',
  'Other',
] as const;

function mapReasonToLossType(reason: string, fallback?: (typeof LOSS_TYPES)[number]): (typeof LOSS_TYPES)[number] {
  if (fallback) return fallback;
  const r = reason.trim().toLowerCase();
  if (r.includes('damaged')) return 'DAMAGED';
  if (r.includes('expired')) return 'EXPIRED';
  if (r.includes('lost') || r.includes('missing')) return 'LOST';
  if (r.includes('unusable')) return 'UNUSABLE';
  return 'SCRAP';
}

const listSchema = listQuerySchema.extend({
  status: z.string().trim().optional(),
  lossType: z.enum(LOSS_TYPES).optional(),
  reason: z.string().trim().optional(),
  departmentId: z.coerce.number().int().positive().optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
});

const lineInputSchema = z.object({
  itemId: z.number().int().positive(),
  qty: z.union([z.number(), z.string()]).transform((v) => Number(v)).refine((v) => Number.isFinite(v) && v > 0, 'Scrap quantity must be positive'),
  estimatedValue: z.union([z.number(), z.string()]).transform((v) => Number(v)).refine((v) => Number.isFinite(v) && v >= 0, 'Estimated value must be >= 0').optional().default(0),
  reason: z.string().trim().max(500).optional().default(''),
  rackId: z.number().int().positive().nullable().optional(),
});

const createSchema = z.object({
  entryDate: dateStr.optional(),
  lossType: z.enum(LOSS_TYPES).optional(),
  departmentId: z.number().int().positive().nullable().optional(),
  responsiblePerson: z.string().trim().max(160).optional().default(''),
  reason: z.string().trim().min(1, 'Scrap reason is required').max(500),
  remarks: z.string().trim().max(1000).optional().default(''),
  submit: z.boolean().optional(),
  completeNow: z.boolean().optional(),
  status: z.enum(['DRAFT', 'COMPLETED', 'PENDING_APPROVAL']).optional(),
  lines: z.array(lineInputSchema).min(1, 'At least one item line is required'),
});

const decisionSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

function lossFilter(q: z.infer<typeof listSchema>): SqlBuilder {
  const b = new SqlBuilder();
  if (q.status) {
    if (q.status === 'COMPLETED') {
      b.addRaw(`h.status IN ('COMPLETED', 'APPROVED')`);
    } else {
      b.add('h.status = ?', q.status);
    }
  }
  b.add('h.loss_type = ?', q.lossType);
  if (q.reason) b.add('h.reason = ?', q.reason);
  b.add('h.department_id = ?', q.departmentId);
  if (q.dateFrom) b.add('h.entry_date >= ?', q.dateFrom);
  if (q.dateTo) b.add('h.entry_date <= ?', q.dateTo);
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(`(lower(h.loss_no) LIKE ${p} OR lower(h.reason) LIKE ${p} OR lower(COALESCE(h.remarks, '')) LIKE ${p} OR lower(h.responsible_person) LIKE ${p} OR EXISTS (SELECT 1 FROM loss_destruction_lines l WHERE l.loss_id = h.id AND (lower(l.item_code) LIKE ${p} OR lower(l.item_name) LIKE ${p} OR lower(l.item_description) LIKE ${p})))`);
  }
  return b;
}

async function loadLossFull(id: number) {
  const header = await queryOne<Record<string, unknown>>(
    `SELECT h.*, cu.employee_name AS created_by_name,
            COALESCE(au.employee_name, cmp.employee_name) AS approved_by_name,
            cmp.employee_name AS completed_by_name,
            ru.employee_name AS rejected_by_name, xcu.employee_name AS cancelled_by_name
       FROM loss_destruction_headers h
       LEFT JOIN users cu  ON cu.id  = h.created_by
       LEFT JOIN users au  ON au.id  = h.approved_by
       LEFT JOIN users cmp ON cmp.id = h.completed_by
       LEFT JOIN users ru  ON ru.id  = h.rejected_by
       LEFT JOIN users xcu ON xcu.id = h.cancelled_by
      WHERE h.id = $1`,
    [id],
  );
  if (!header) throw NotFoundError('Loss & Destruction entry');
  const lines = await query<Record<string, unknown>>(
    `SELECT l.*,
            r.rack_code,
            COALESCE(NULLIF(l.item_category, ''), NULLIF(it.name, ''), mg.name, '') AS item_category,
            COALESCE(itm.live_stock_qty, 0) AS live_stock_qty,
            COALESCE(l.before_stock_qty, COALESCE(itm.live_stock_qty, 0)) AS before_stock_qty,
            COALESCE(l.balance_after_qty, GREATEST(0, COALESCE(itm.live_stock_qty, 0) - l.qty)) AS balance_after_qty
       FROM loss_destruction_lines l
       LEFT JOIN items itm ON itm.id = l.item_id
       LEFT JOIN lookups it ON it.id = itm.item_type_id
       LEFT JOIN lookups mg ON mg.id = itm.main_group_id
       LEFT JOIN racks r ON r.id = l.rack_id
      WHERE l.loss_id = $1
      ORDER BY l.line_no`,
    [id],
  );
  return { ...(header as Record<string, unknown>), lines } as Record<string, unknown>;
}

/**
 * Validates that cumulative scrap quantities per item do not exceed current `live_stock_qty`
 * (locked FOR UPDATE in ascending item_id order to prevent concurrent double-scrap).
 */
async function validateAndLockScrapStock(
  tx: Queryable,
  lines: ReadonlyArray<{ item_id: number; qty: string | number }>,
): Promise<Map<number, { liveStockQty: string; runningRemaining: string }>> {
  const uniqueIds = [...new Set(lines.map((l) => Number(l.item_id)))].sort((a, b) => a - b);
  const items = await txQuery<{ id: number; item_code: string; live_stock_qty: string; uom_code: string | null }>(
    tx,
    `SELECT i.id, i.item_code, COALESCE(i.live_stock_qty, 0) AS live_stock_qty, u.code AS uom_code
       FROM items i
       LEFT JOIN lookups u ON u.id = i.uom_id
      WHERE i.id = ANY($1::bigint[])
      ORDER BY i.id
      FOR UPDATE OF i`,
    [uniqueIds],
  );
  const byId = new Map(items.map((it) => [Number(it.id), it]));

  const requestedByItem = new Map<number, ReturnType<typeof dec>>();
  for (const l of lines) {
    const prev = requestedByItem.get(Number(l.item_id)) ?? dec(0);
    requestedByItem.set(Number(l.item_id), prev.plus(dec(l.qty)));
  }

  const out = new Map<number, { liveStockQty: string; runningRemaining: string }>();
  for (const [itemId, totalReq] of requestedByItem.entries()) {
    const itm = byId.get(itemId);
    if (!itm) throw ValidationError(`Item ${itemId} was not found.`);
    const avail = dec(itm.live_stock_qty);
    if (avail.lessThanOrEqualTo(0) || totalReq.greaterThan(avail)) {
      const unit = itm.uom_code ? ` ${itm.uom_code}` : '';
      throw BusinessRuleError(
        `Scrap quantity (${toQty(totalReq)}${unit}) exceeds available Live Stock (${toQty(avail)}${unit}) for ${itm.item_code}.`,
        { itemCode: itm.item_code, availableQty: toQty(avail), scrapQty: toQty(totalReq) },
      );
    }
    out.set(itemId, { liveStockQty: toQty(avail), runningRemaining: toQty(avail) });
  }
  return out;
}

router.get(
  '/',
  requirePermission('loss_destruction.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = lossFilter(q);
    const totalRow = await queryOne<{ n: string }>(`SELECT COUNT(*)::int AS n FROM loss_destruction_headers h ${b.where()}`, b.params);
    const total = Number(totalRow?.n ?? 0);
    const lim = b.push(q.pageSize);
    const off = b.push(offsetOf(q));
    const rows = await query<Record<string, unknown>>(
      `SELECT h.*,
              cu.employee_name AS created_by_name,
              COALESCE(au.employee_name, cmp.employee_name) AS approved_by_name,
              cmp.employee_name AS completed_by_name,
              (SELECT COUNT(*)::int FROM loss_destruction_lines l WHERE l.loss_id = h.id) AS line_count,
              (SELECT COALESCE(SUM(l.qty), 0) FROM loss_destruction_lines l WHERE l.loss_id = h.id) AS total_qty,
              (SELECT COALESCE(SUM(l.estimated_value), 0) FROM loss_destruction_lines l WHERE l.loss_id = h.id) AS total_value,
              (SELECT l.item_code FROM loss_destruction_lines l WHERE l.loss_id = h.id ORDER BY l.line_no LIMIT 1) AS first_item_code,
              (SELECT COALESCE(NULLIF(l.item_name, ''), l.item_description) FROM loss_destruction_lines l WHERE l.loss_id = h.id ORDER BY l.line_no LIMIT 1) AS first_item_name,
              (SELECT COALESCE(NULLIF(l.item_category, ''), '') FROM loss_destruction_lines l WHERE l.loss_id = h.id ORDER BY l.line_no LIMIT 1) AS first_item_category,
              (SELECT l.uom_code FROM loss_destruction_lines l WHERE l.loss_id = h.id ORDER BY l.line_no LIMIT 1) AS first_uom_code,
              (SELECT l.before_stock_qty FROM loss_destruction_lines l WHERE l.loss_id = h.id ORDER BY l.line_no LIMIT 1) AS first_before_stock_qty,
              (SELECT l.balance_after_qty FROM loss_destruction_lines l WHERE l.loss_id = h.id ORDER BY l.line_no LIMIT 1) AS first_balance_after_qty,
              (SELECT CASE
                        WHEN BOOL_OR(l.sheet_sync_status = 'FAILED') THEN 'FAILED'
                        WHEN BOOL_AND(l.sheet_sync_status = 'SYNCED') THEN 'SYNCED'
                        ELSE 'PENDING'
                      END
                 FROM loss_destruction_lines l WHERE l.loss_id = h.id) AS sheet_sync_status,
              (SELECT MAX(l.sheet_last_synced_at) FROM loss_destruction_lines l WHERE l.loss_id = h.id) AS sheet_last_synced_at
         FROM loss_destruction_headers h
         LEFT JOIN users cu  ON cu.id  = h.created_by
         LEFT JOIN users au  ON au.id  = h.approved_by
         LEFT JOIN users cmp ON cmp.id = h.completed_by
        ${b.where()}
        ORDER BY h.entry_date DESC, h.id DESC
        LIMIT ${lim} OFFSET ${off}`,
      b.params,
    );

    const headerIds = rows.map((r) => Number(r.id));
    if (headerIds.length > 0) {
      const lineRows = await query<Record<string, unknown>>(
        `SELECT l.*,
                COALESCE(NULLIF(l.item_category, ''), NULLIF(it.name, ''), mg.name, '') AS resolved_category,
                COALESCE(i.live_stock_qty, 0) AS current_live_stock_qty
           FROM loss_destruction_lines l
           LEFT JOIN items i ON i.id = l.item_id
           LEFT JOIN lookups it ON it.id = i.item_type_id
           LEFT JOIN lookups mg ON mg.id = i.main_group_id
          WHERE l.loss_id = ANY($1::bigint[])
          ORDER BY l.loss_id, l.line_no`,
        [headerIds],
      );
      const byLoss = new Map<number, Record<string, unknown>[]>();
      for (const lr of lineRows) {
        const lid = Number(lr.loss_id);
        const arr = byLoss.get(lid) ?? [];
        arr.push(lr);
        byLoss.set(lid, arr);
      }
      for (const r of rows) {
        r.lines = byLoss.get(Number(r.id)) ?? [];
      }
    }

    const counts = await queryOne<Record<string, string | number | null>>(
      `SELECT COUNT(*)::int AS total_cnt,
              COUNT(*) FILTER (WHERE status = 'DRAFT')::int AS draft_cnt,
              COUNT(*) FILTER (WHERE status = 'PENDING_APPROVAL')::int AS pending_cnt,
              COUNT(*) FILTER (WHERE status IN ('COMPLETED', 'APPROVED'))::int AS completed_cnt,
              COUNT(*) FILTER (WHERE status = 'APPROVED')::int AS approved_cnt,
              COUNT(*) FILTER (WHERE status = 'REJECTED')::int AS rejected_cnt,
              COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_cnt,
              (SELECT COALESCE(SUM(l.qty), 0)
                 FROM loss_destruction_lines l
                 JOIN loss_destruction_headers hh ON hh.id = l.loss_id
                WHERE hh.status IN ('COMPLETED', 'APPROVED') AND hh.stock_deducted = TRUE) AS total_scrapped_qty,
              (SELECT COUNT(*)::int
                 FROM loss_destruction_lines l
                 JOIN loss_destruction_headers hh ON hh.id = l.loss_id
                WHERE hh.status IN ('COMPLETED', 'APPROVED') AND hh.stock_deducted = TRUE AND l.sheet_sync_status = 'SYNCED') AS synced_lines_cnt,
              (SELECT COUNT(*)::int
                 FROM loss_destruction_lines l
                 JOIN loss_destruction_headers hh ON hh.id = l.loss_id
                WHERE hh.status IN ('COMPLETED', 'APPROVED') AND hh.stock_deducted = TRUE AND l.sheet_sync_status = 'FAILED') AS failed_lines_cnt,
              (SELECT MAX(l.sheet_last_synced_at) FROM loss_destruction_lines l) AS last_sheet_synced_at
         FROM loss_destruction_headers`,
    );
    sendPage(res, rows, total, q.page, q.pageSize, {
      summary: { ...counts, sheetTab: LOSS_DESTROY_TAB, ...getLossDestroySyncMeta() },
    });
  }),
);

router.post(
  '/sync-sheet',
  requireAnyPermission('loss_destruction.view', 'loss_destruction.create', 'loss_destruction.approve', 'sync.admin'),
  asyncHandler(async (_req, res) => {
    const result = await runLossDestroySheetSyncOnce({ forceAll: true });
    sendOk(res, result);
  }),
);

router.get(
  '/export',
  requirePermission('loss_destruction.export'),
  validateQuery(listSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = lossFilter(q);
    const lim = b.push(XLSX_TABLE_CAP);
    const rows = await query<Record<string, unknown>>(
      `SELECT ROW_NUMBER() OVER (ORDER BY h.entry_date DESC, h.loss_no DESC, l.line_no)::int AS sr_no,
              h.loss_no, h.entry_date, h.financial_year, h.loss_type, h.status, h.stock_deducted,
              h.department_name, h.responsible_person, h.reason AS header_reason, h.remarks,
              l.line_no, l.item_code, COALESCE(NULLIF(l.item_name, ''), l.item_description) AS item_name,
              l.item_description, l.item_specification,
              COALESCE(NULLIF(l.item_category, ''), NULLIF(it.name, ''), mg.name, '') AS item_category,
              r.rack_code,
              COALESCE(l.before_stock_qty, i.live_stock_qty, 0) AS before_stock_qty,
              l.qty,
              COALESCE(l.balance_after_qty, 0) AS balance_after_qty,
              l.uom_code, l.estimated_value, l.reason AS line_reason,
              COALESCE(NULLIF(l.erp_txn_id, ''), 'LOSS-TXN-' || h.id || '-' || l.line_no) AS erp_txn_id,
              cu.employee_name AS created_by_name,
              COALESCE(au.employee_name, cmp.employee_name) AS approved_by_name
         FROM loss_destruction_lines l
         JOIN loss_destruction_headers h ON h.id = l.loss_id
         LEFT JOIN items i ON i.id = l.item_id
         LEFT JOIN lookups it ON it.id = i.item_type_id
         LEFT JOIN lookups mg ON mg.id = i.main_group_id
         LEFT JOIN racks r ON r.id = l.rack_id
         LEFT JOIN users cu ON cu.id = h.created_by
         LEFT JOIN users au ON au.id = h.approved_by
         LEFT JOIN users cmp ON cmp.id = h.completed_by
        ${b.where()}
        ORDER BY h.entry_date DESC, h.loss_no DESC, l.line_no
        LIMIT ${lim}`,
      b.params,
    );
    const buf = await tableXlsx({
      title: 'Loss & Destroy Register',
      sheet: LOSS_DESTROY_TAB,
      filters: [q.status ? `Status: ${q.status}` : 'All statuses'],
      generatedBy: `${req.user!.employeeName ?? ''} (${req.user!.employeeId ?? ''})`.trim(),
      columns: [
        { key: 'sr_no', label: 'Sr. No.', width: 8 },
        { key: 'loss_no', label: 'Loss & Destroy No.', width: 20 },
        { key: 'entry_date', label: 'Date', type: 'date', width: 12 },
        { key: 'item_code', label: 'Item Code', width: 16 },
        { key: 'item_name', label: 'Item Name', width: 28 },
        { key: 'item_specification', label: 'Specification', width: 32 },
        { key: 'item_category', label: 'Category', width: 16 },
        { key: 'uom_code', label: 'UOM', width: 8 },
        { key: 'before_stock_qty', label: 'Available Before Scrap', type: 'qty', width: 16 },
        { key: 'qty', label: 'Scrap Quantity', type: 'qty', width: 14 },
        { key: 'balance_after_qty', label: 'Balance After Scrap', type: 'qty', width: 16 },
        { key: 'header_reason', label: 'Reason', width: 26 },
        { key: 'remarks', label: 'Remarks', width: 24 },
        { key: 'created_by_name', label: 'Created By', width: 18 },
        { key: 'approved_by_name', label: 'Approved By', width: 18 },
        { key: 'status', label: 'Status', width: 16 },
        { key: 'erp_txn_id', label: 'ERP Transaction ID', width: 22 },
      ],
      rows,
      total: rows.length,
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition('loss-destroy-register', 'xlsx'));
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(buf);
    await audit({ actor: actorFrom(req), action: 'EXPORT', entity: 'loss_destruction', message: `Exported ${rows.length} loss & destroy row(s).` });
  }),
);

router.get(
  '/:id',
  requirePermission('loss_destruction.view'),
  asyncHandler(async (req, res) => {
    sendOk(res, await loadLossFull(idParam(req)));
  }),
);

router.get(
  '/:id/print-view',
  requirePermission('loss_destruction.print'),
  asyncHandler(async (req, res) => {
    const data = await loadLossFull(idParam(req));
    const company = await loadCompanySettings();
    const html = renderLossDestructionHtml({ ...(data as unknown as LossPrintData), company });
    sendPrintDocument(res, html);
  }),
);

router.get(
  '/:id/pdf',
  requirePermission('loss_destruction.print'),
  asyncHandler(async (req, res) => {
    const data = await loadLossFull(idParam(req));
    const company = await loadCompanySettings();
    const html = renderLossDestructionHtml({ ...(data as unknown as LossPrintData), company });
    const pdf = await printHtmlToPdf(html);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', attachmentDisposition(String(data['loss_no']), 'pdf'));
    res.setHeader('Content-Length', String(pdf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(pdf);
  }),
);

/**
 * Create a Loss & Destroy entry:
 * - `completeNow: true` or `status: 'COMPLETED'`: Direct scrap post after GRN — validates
 *   `scrapQty <= availableLiveStock` atomically, deducts `items.live_stock_qty`, records a
 *   separate `LOSS_DESTRUCTION` stock ledger movement (never consumption / QC), and syncs
 *   to the Google Sheet `Loss & Destroy` tab.
 * - `status: 'DRAFT'` or `submit: false`: Saves draft without touching stock.
 * - Legacy default (`submit` omitted or true without `completeNow`): PENDING_APPROVAL until approved.
 */
router.post(
  '/',
  requirePermission('loss_destruction.create'),
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    const docDateStr = body.entryDate ?? dateStamp();
    const docDate = new Date(`${docDateStr}T12:00:00`);
    const directComplete = body.completeNow === true || body.status === 'COMPLETED';
    const isDraft = !directComplete && (body.status === 'DRAFT' || body.submit === false);
    const initialStatus = directComplete ? 'COMPLETED' : isDraft ? 'DRAFT' : 'PENDING_APPROVAL';
    const lossType = mapReasonToLossType(body.reason, body.lossType);

    const created = await withTransaction(async (tx) => {
      const lossNo = await nextDocumentNumber(tx, 'LOSS_DESTRUCTION', docDate);
      const fy = financialYearOf(docDate);
      let deptName = '';
      if (body.departmentId) {
        const d = await txQueryOne<{ name: string }>(tx, 'SELECT name FROM lookups WHERE id = $1', [body.departmentId]);
        deptName = d?.name ?? '';
      }

      const stockTracker = directComplete
        ? await validateAndLockScrapStock(tx, body.lines.map((l) => ({ item_id: l.itemId, qty: l.qty })))
        : null;

      const header = await txQueryOne<{ id: number; loss_no: string }>(
        tx,
        `INSERT INTO loss_destruction_headers
           (loss_no, financial_year, entry_date, entry_time, loss_type, department_id, department_name,
            responsible_person, reason, remarks, status, stock_deducted, created_by,
            completed_by, completed_at, approved_by, approved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id, loss_no`,
        [
          lossNo, fy, docDateStr, timeStamp(), lossType, body.departmentId ?? null, deptName,
          body.responsiblePerson, body.reason, body.remarks,
          initialStatus, directComplete, req.user!.id,
          directComplete ? req.user!.id : null,
          directComplete ? new Date().toISOString() : null,
          directComplete ? req.user!.id : null,
          directComplete ? new Date().toISOString() : null,
        ],
      );

      let lineNo = 1;
      for (const l of body.lines) {
        const itm = await txQueryOne<{
          id: number; item_code: string; item_name: string | null; item_description: string;
          item_specification: string | null; item_category: string | null;
          uom_id: number | null; uom_code: string | null; live_stock_qty: string;
        }>(
          tx,
          `SELECT i.id, i.item_code, i.item_name, i.item_description, i.item_specification,
                  COALESCE(it.name, mg.name, '') AS item_category,
                  i.uom_id, u.code AS uom_code, COALESCE(i.live_stock_qty, 0) AS live_stock_qty
             FROM items i
             LEFT JOIN lookups u ON u.id = i.uom_id
             LEFT JOIN lookups it ON it.id = i.item_type_id
             LEFT JOIN lookups mg ON mg.id = i.main_group_id
            WHERE i.id = $1`,
          [l.itemId],
        );
        if (!itm) throw ValidationError(`Item ${l.itemId} was not found.`);

        const tracker = stockTracker?.get(itm.id);
        const beforeQty = dec(tracker ? tracker.runningRemaining : itm.live_stock_qty);
        const scrapQty = dec(l.qty);
        const afterQty = beforeQty.minus(scrapQty);
        if (tracker) tracker.runningRemaining = toQty(afterQty);

        const thisLineNo = lineNo++;
        const erpTxnId = `LOSS-TXN-${header!.id}-${thisLineNo}`;

        await tx.query(
          `INSERT INTO loss_destruction_lines
             (loss_id, line_no, item_id, item_code, item_name, item_description, item_specification,
              item_category, uom_id, uom_code, before_stock_qty, qty, balance_after_qty,
              estimated_value, reason, rack_id, erp_txn_id, sheet_sync_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
          [
            header!.id, thisLineNo, itm.id, itm.item_code, itm.item_name ?? itm.item_description,
            itm.item_description, itm.item_specification ?? '',
            itm.item_category ?? '', itm.uom_id, itm.uom_code,
            toQty(beforeQty), toQty(scrapQty), toQty(afterQty),
            l.estimatedValue, l.reason, l.rackId ?? null, erpTxnId,
            directComplete ? 'PENDING' : 'SKIPPED',
          ],
        );

        if (directComplete) {
          await deductLossDestructionLine(tx, { item_id: itm.id, uom_id: itm.uom_id, rack_id: l.rackId ?? null }, toQty(scrapQty), {
            lossId: header!.id,
            lossNo: header!.loss_no,
            entryDate: docDateStr,
            userId: req.user!.id,
            lineNo: thisLineNo,
            reason: l.reason || body.reason,
          });
        }
      }

      await auditIn(tx, {
        actor: actorFrom(req),
        action: directComplete ? 'CREATE' : 'CREATE',
        entity: 'loss_destruction',
        entityId: header!.id,
        entityLabel: header!.loss_no,
        message: directComplete
          ? `Completed direct Loss & Destroy scrap ${header!.loss_no} (${body.lines.length} item line(s); stock deducted cleanly).`
          : `Recorded Loss & Destroy ${header!.loss_no} (${initialStatus} — stock not deducted yet).`,
      });
      return header!;
    });

    if (directComplete) {
      kickLossDestroySheetSync();
      kickImportedItemsSync();
      kickReorderIndentCheck('LOSS_DESTROY', undefined, req.user?.id);
    }
    sendCreated(res, await loadLossFull(created.id));
  }),
);

/**
 * Shared stock deduction completion handler for DRAFT or PENDING_APPROVAL entries.
 * Never allows duplicate deduction and captures exact before/after stock per line.
 */
async function postAndDeductLossEntry(
  id: number,
  targetStatus: 'COMPLETED' | 'APPROVED',
  userId: number,
  actor: ReturnType<typeof actorFrom>,
  note: string,
): Promise<void> {
  await withTransaction(async (tx) => {
    const h = await txQueryOne<{
      id: number; loss_no: string; entry_date: string | Date; status: string; stock_deducted: boolean; reason: string;
    }>(
      tx, 'SELECT id, loss_no, entry_date, status, stock_deducted, reason FROM loss_destruction_headers WHERE id = $1 FOR UPDATE', [id],
    );
    if (!h) throw NotFoundError('Loss & Destruction entry');
    if (h.status === 'COMPLETED' || h.status === 'APPROVED' || h.stock_deducted) {
      throw BusinessRuleError(`Entry ${h.loss_no} is already completed and stock has already been deducted.`);
    }
    if (h.status === 'REJECTED' || h.status === 'CANCELLED') {
      throw BusinessRuleError(`Entry ${h.loss_no} is ${h.status.toLowerCase()} and cannot be completed.`);
    }

    const lines = await txQuery<{
      id: number; line_no: number; item_id: number; uom_id: number | null; qty: string; reason: string; rack_id: number | null;
    }>(
      tx, 'SELECT id, line_no, item_id, uom_id, qty, reason, rack_id FROM loss_destruction_lines WHERE loss_id = $1 ORDER BY line_no', [id],
    );

    const stockTracker = await validateAndLockScrapStock(tx, lines);
    const entryDate = h.entry_date instanceof Date ? h.entry_date.toISOString().slice(0, 10) : String(h.entry_date).slice(0, 10);

    for (const l of lines) {
      const tracker = stockTracker.get(Number(l.item_id))!;
      const beforeQty = dec(tracker.runningRemaining);
      const scrapQty = dec(l.qty);
      const afterQty = beforeQty.minus(scrapQty);
      tracker.runningRemaining = toQty(afterQty);

      await deductLossDestructionLine(tx, { item_id: l.item_id, uom_id: l.uom_id, rack_id: l.rack_id }, l.qty, {
        lossId: id, lossNo: h.loss_no, entryDate, userId, lineNo: l.line_no, reason: l.reason || note || h.reason,
      });

      await tx.query(
        `UPDATE loss_destruction_lines
            SET before_stock_qty = $2,
                balance_after_qty = $3,
                erp_txn_id = COALESCE(NULLIF(erp_txn_id, ''), $4),
                sheet_sync_status = 'PENDING'
          WHERE id = $1`,
        [l.id, toQty(beforeQty), toQty(afterQty), `LOSS-TXN-${id}-${l.line_no}`],
      );
    }

    await tx.query(
      `UPDATE loss_destruction_headers
          SET status = $2,
              stock_deducted = TRUE,
              completed_by = COALESCE(completed_by, $3),
              completed_at = COALESCE(completed_at, now()),
              approved_by = $3,
              approved_at = now(),
              approval_notes = $4,
              updated_at = now()
        WHERE id = $1`,
      [id, targetStatus, userId, note],
    );

    await auditIn(tx, {
      actor,
      action: 'APPROVE',
      entity: 'loss_destruction',
      entityId: id,
      entityLabel: h.loss_no,
      message: `${targetStatus === 'COMPLETED' ? 'Completed scrap' : 'Approved Loss & Destruction'} ${h.loss_no} and adjusted live stock for ${lines.length} line(s).`,
    });
  });
}

/** Direct confirmation endpoint to post a DRAFT or PENDING_APPROVAL Loss & Destroy entry and deduct stock. */
router.post(
  '/:id/complete',
  requireAnyPermission('loss_destruction.create', 'loss_destruction.approve'),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof decisionSchema>;
    await postAndDeductLossEntry(id, 'COMPLETED', req.user!.id, actorFrom(req), reason);
    kickLossDestroySheetSync();
    kickImportedItemsSync();
    kickReorderIndentCheck('LOSS_DESTROY', undefined, req.user?.id);
    sendOk(res, await loadLossFull(id));
  }),
);

/** Legacy approval endpoint kept compatible for approval workflows & existing tests. */
router.post(
  '/:id/approve',
  requirePermission('loss_destruction.approve'),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof decisionSchema>;
    await postAndDeductLossEntry(id, 'APPROVED', req.user!.id, actorFrom(req), reason);
    kickLossDestroySheetSync();
    kickImportedItemsSync();
    kickReorderIndentCheck('LOSS_DESTROY', undefined, req.user?.id);
    sendOk(res, await loadLossFull(id));
  }),
);

router.post(
  '/:id/reject',
  requirePermission('loss_destruction.approve'),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof decisionSchema>;
    await withTransaction(async (tx) => {
      const h = await txQueryOne<{ id: number; loss_no: string; status: string; stock_deducted: boolean }>(
        tx, 'SELECT id, loss_no, status, stock_deducted FROM loss_destruction_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Loss & Destruction entry');
      if (h.status === 'APPROVED' || h.status === 'COMPLETED' || h.stock_deducted) {
        throw BusinessRuleError(`Entry ${h.loss_no} is already completed; cancel/reverse it instead of rejecting.`);
      }
      await tx.query(
        `UPDATE loss_destruction_headers
            SET status = 'REJECTED', stock_deducted = FALSE, rejected_by = $2, rejected_at = now(), rejection_reason = $3, updated_at = now()
          WHERE id = $1`,
        [id, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'REJECT', entity: 'loss_destruction', entityId: id, entityLabel: h.loss_no,
        message: `Rejected Loss & Destruction ${h.loss_no}${reason ? `: ${reason}` : ''} (stock unchanged).`,
      });
    });
    sendOk(res, await loadLossFull(id));
  }),
);

router.post(
  '/:id/cancel',
  requireAnyPermission('loss_destruction.approve', 'loss_destruction.create'),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof decisionSchema>;
    let shouldSyncSheet = false;
    await withTransaction(async (tx) => {
      const h = await txQueryOne<{ id: number; loss_no: string; status: string; stock_deducted: boolean; created_by: number | null }>(
        tx, 'SELECT id, loss_no, status, stock_deducted, created_by FROM loss_destruction_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Loss & Destruction entry');
      if (h.status === 'CANCELLED') throw BusinessRuleError(`Entry ${h.loss_no} is already cancelled.`);
      // Cancelling an already deducted entry requires loss_destruction.approve permission
      if (h.stock_deducted && !req.user!.isSuperAdmin && !req.user!.permissions.has('loss_destruction.approve')) {
        throw BusinessRuleError('Reversing a completed stock scrap entry requires approval permission.');
      }

      if (h.stock_deducted) {
        const lines = await txQuery<{ line_no: number; item_id: number; uom_id: number | null; qty: string; rack_id: number | null }>(
          tx, 'SELECT line_no, item_id, uom_id, qty, rack_id FROM loss_destruction_lines WHERE loss_id = $1 ORDER BY line_no', [id],
        );
        const today = dateStamp();
        for (const l of lines) {
          await reverseLossDestructionLine(tx, { item_id: l.item_id, uom_id: l.uom_id, rack_id: l.rack_id }, l.qty, {
            lossId: id, lossNo: h.loss_no, date: today, userId: req.user!.id, lineNo: l.line_no, reason,
          });
        }
        await tx.query(
          `UPDATE loss_destruction_lines
              SET sheet_sync_status = CASE WHEN sheet_row_number IS NOT NULL THEN 'PENDING' ELSE 'SKIPPED' END
            WHERE loss_id = $1`,
          [id],
        );
        shouldSyncSheet = true;
      }
      await tx.query(
        `UPDATE loss_destruction_headers
            SET status = 'CANCELLED', stock_deducted = FALSE, cancelled_by = $2, cancelled_at = now(), cancel_reason = $3, updated_at = now()
          WHERE id = $1`,
        [id, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CANCEL', entity: 'loss_destruction', entityId: id, entityLabel: h.loss_no,
        message: `Cancelled Loss & Destruction ${h.loss_no}${reason ? `: ${reason}` : ''}.`,
      });
    });
    if (shouldSyncSheet) {
      kickLossDestroySheetSync();
      kickImportedItemsSync();
      kickReorderIndentCheck('LOSS_DESTROY_REVERSAL', undefined, req.user?.id);
    }
    sendOk(res, await loadLossFull(id));
  }),
);

export default router;
