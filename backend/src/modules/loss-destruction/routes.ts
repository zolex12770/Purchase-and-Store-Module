import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery, parsedQuery,
  listQuerySchema, offsetOf, idParam, attachmentDisposition,
} from '../../core/http.js';
import { NotFoundError, BusinessRuleError, ValidationError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditIn, actorFrom, audit } from '../../core/audit.js';
import { nextDocumentNumber, dateStamp, timeStamp } from '../../domain/numbering.js';
import { financialYearOf } from '../../domain/financial-year.js';
import { toQty } from '../../domain/money.js';
import { deductLossDestructionLine, reverseLossDestructionLine } from '../../domain/stock.js';
import { loadCompanySettings } from '../../domain/company.js';
import { sendPrintDocument } from '../../core/html.js';
import { renderLossDestructionHtml, type LossPrintData } from './loss-document.js';
import { printHtmlToPdf } from '../documents/render.js';
import { tableXlsx, XLSX_TABLE_CAP } from '../../core/xlsx-table.js';

const router = Router();
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const LOSS_TYPES = ['DAMAGED', 'LOST', 'EXPIRED', 'UNUSABLE', 'SCRAP'] as const;

const listSchema = listQuerySchema.extend({
  status: z.string().trim().optional(),
  lossType: z.enum(LOSS_TYPES).optional(),
  departmentId: z.coerce.number().int().positive().optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
});

const lineInputSchema = z.object({
  itemId: z.number().int().positive(),
  qty: z.union([z.number(), z.string()]).transform((v) => Number(v)).refine((v) => Number.isFinite(v) && v > 0, 'Quantity must be positive'),
  estimatedValue: z.union([z.number(), z.string()]).transform((v) => Number(v)).refine((v) => Number.isFinite(v) && v >= 0, 'Estimated value must be >= 0').optional().default(0),
  reason: z.string().trim().max(500).optional().default(''),
  rackId: z.number().int().positive().nullable().optional(),
});

const createSchema = z.object({
  entryDate: dateStr.optional(),
  lossType: z.enum(LOSS_TYPES).default('DAMAGED'),
  departmentId: z.number().int().positive().nullable().optional(),
  responsiblePerson: z.string().trim().max(160).optional().default(''),
  reason: z.string().trim().min(1, 'Loss / destruction reason is required').max(500),
  remarks: z.string().trim().max(1000).optional().default(''),
  submit: z.boolean().optional().default(true),
  lines: z.array(lineInputSchema).min(1, 'At least one item line is required'),
});

const decisionSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

function lossFilter(q: z.infer<typeof listSchema>): SqlBuilder {
  const b = new SqlBuilder();
  b.add('h.status = ?', q.status || undefined);
  b.add('h.loss_type = ?', q.lossType);
  b.add('h.department_id = ?', q.departmentId);
  if (q.dateFrom) b.add('h.entry_date >= ?', q.dateFrom);
  if (q.dateTo) b.add('h.entry_date <= ?', q.dateTo);
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(`(lower(h.loss_no) LIKE ${p} OR lower(h.reason) LIKE ${p} OR lower(h.responsible_person) LIKE ${p} OR EXISTS (SELECT 1 FROM loss_destruction_lines l WHERE l.loss_id = h.id AND (lower(l.item_code) LIKE ${p} OR lower(l.item_name) LIKE ${p} OR lower(l.item_description) LIKE ${p})))`);
  }
  return b;
}

async function loadLossFull(id: number) {
  const header = await queryOne<Record<string, unknown>>(
    `SELECT h.*, cu.employee_name AS created_by_name, au.employee_name AS approved_by_name,
            ru.employee_name AS rejected_by_name, xcu.employee_name AS cancelled_by_name
       FROM loss_destruction_headers h
       LEFT JOIN users cu  ON cu.id  = h.created_by
       LEFT JOIN users au  ON au.id  = h.approved_by
       LEFT JOIN users ru  ON ru.id  = h.rejected_by
       LEFT JOIN users xcu ON xcu.id = h.cancelled_by
      WHERE h.id = $1`,
    [id],
  );
  if (!header) throw NotFoundError('Loss & Destruction entry');
  const lines = await query<Record<string, unknown>>(
    `SELECT l.*, r.rack_code, COALESCE(itm.live_stock_qty, 0) AS live_stock_qty
       FROM loss_destruction_lines l
       LEFT JOIN items itm ON itm.id = l.item_id
       LEFT JOIN racks r ON r.id = l.rack_id
      WHERE l.loss_id = $1
      ORDER BY l.line_no`,
    [id],
  );
  return { ...(header as Record<string, unknown>), lines } as Record<string, unknown>;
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
    const rows = await query(
      `SELECT h.*, cu.employee_name AS created_by_name, au.employee_name AS approved_by_name,
              (SELECT COUNT(*)::int FROM loss_destruction_lines l WHERE l.loss_id = h.id) AS line_count,
              (SELECT COALESCE(SUM(l.qty), 0) FROM loss_destruction_lines l WHERE l.loss_id = h.id) AS total_qty,
              (SELECT COALESCE(SUM(l.estimated_value), 0) FROM loss_destruction_lines l WHERE l.loss_id = h.id) AS total_value
         FROM loss_destruction_headers h
         LEFT JOIN users cu ON cu.id = h.created_by
         LEFT JOIN users au ON au.id = h.approved_by
        ${b.where()}
        ORDER BY h.entry_date DESC, h.id DESC
        LIMIT ${lim} OFFSET ${off}`,
      b.params,
    );
    const counts = await queryOne<Record<string, string>>(
      `SELECT COUNT(*)::int AS total_cnt,
              COUNT(*) FILTER (WHERE status = 'PENDING_APPROVAL')::int AS pending_cnt,
              COUNT(*) FILTER (WHERE status = 'APPROVED')::int AS approved_cnt,
              COUNT(*) FILTER (WHERE status = 'REJECTED')::int AS rejected_cnt,
              COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_cnt
         FROM loss_destruction_headers`,
    );
    sendPage(res, rows, total, q.page, q.pageSize, { summary: counts });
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
      `SELECT h.loss_no, h.entry_date, h.financial_year, h.loss_type, h.status, h.stock_deducted,
              h.department_name, h.responsible_person, h.reason AS header_reason,
              l.line_no, l.item_code, l.item_name, l.item_description, l.item_specification,
              r.rack_code, l.qty, l.uom_code, l.estimated_value, l.reason AS line_reason,
              cu.employee_name AS created_by_name, au.employee_name AS approved_by_name
         FROM loss_destruction_lines l
         JOIN loss_destruction_headers h ON h.id = l.loss_id
         LEFT JOIN racks r ON r.id = l.rack_id
         LEFT JOIN users cu ON cu.id = h.created_by
         LEFT JOIN users au ON au.id = h.approved_by
        ${b.where()}
        ORDER BY h.entry_date DESC, h.loss_no DESC, l.line_no
        LIMIT ${lim}`,
      b.params,
    );
    const buf = await tableXlsx({
      title: 'Loss & Destruction Register',
      sheet: 'Loss & Destruction',
      filters: [q.status ? `Status: ${q.status}` : 'All statuses'],
      generatedBy: `${req.user!.employeeName ?? ''} (${req.user!.employeeId ?? ''})`.trim(),
      columns: [
        { key: 'loss_no', label: 'Entry No', width: 20 },
        { key: 'entry_date', label: 'Date', type: 'date', width: 12 },
        { key: 'loss_type', label: 'Loss Type', width: 12 },
        { key: 'status', label: 'Status', width: 17 },
        { key: 'department_name', label: 'Department', width: 18 },
        { key: 'responsible_person', label: 'Responsible Person', width: 20 },
        { key: 'line_no', label: 'Line', width: 7 },
        { key: 'item_code', label: 'Item Code', width: 16 },
        { key: 'item_name', label: 'Item Name', width: 28 },
        { key: 'item_specification', label: 'Specification', width: 32 },
        { key: 'rack_code', label: 'Rack', width: 12 },
        { key: 'qty', label: 'Qty', type: 'qty', width: 12 },
        { key: 'uom_code', label: 'UOM', width: 8 },
        { key: 'estimated_value', label: 'Est. Value', type: 'money', width: 14 },
        { key: 'header_reason', label: 'Reason', width: 28 },
        { key: 'created_by_name', label: 'Created By', width: 20 },
        { key: 'approved_by_name', label: 'Approved By', width: 20 },
      ],
      rows,
      total: rows.length,
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition('loss-destruction-register', 'xlsx'));
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(buf);
    await audit({ actor: actorFrom(req), action: 'EXPORT', entity: 'loss_destruction', message: `Exported ${rows.length} loss/destruction row(s).` });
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
 * Create a Loss & Destruction entry.
 * STRICT BUSINESS RULE: NEVER deduct stock when an entry is created.
 * Stock adjustment happens ONLY in POST /:id/approve after explicit approval.
 */
router.post(
  '/',
  requirePermission('loss_destruction.create'),
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    const docDateStr = body.entryDate ?? dateStamp();
    const docDate = new Date(`${docDateStr}T12:00:00`);
    const created = await withTransaction(async (tx) => {
      const lossNo = await nextDocumentNumber(tx, 'LOSS_DESTRUCTION', docDate);
      const fy = financialYearOf(docDate);
      let deptName = '';
      if (body.departmentId) {
        const d = await txQueryOne<{ name: string }>(tx, 'SELECT name FROM lookups WHERE id = $1', [body.departmentId]);
        deptName = d?.name ?? '';
      }
      const status = body.submit ? 'PENDING_APPROVAL' : 'DRAFT';
      const header = await txQueryOne<{ id: number; loss_no: string }>(
        tx,
        `INSERT INTO loss_destruction_headers
           (loss_no, financial_year, entry_date, entry_time, loss_type, department_id, department_name,
            responsible_person, reason, remarks, status, stock_deducted, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,FALSE,$12)
         RETURNING id, loss_no`,
        [
          lossNo, fy, docDateStr, timeStamp(), body.lossType, body.departmentId ?? null, deptName,
          body.responsiblePerson, body.reason, body.remarks, status, req.user!.id,
        ],
      );
      let lineNo = 1;
      for (const l of body.lines) {
        const itm = await txQueryOne<{
          id: number; item_code: string; item_name: string | null; item_description: string;
          item_specification: string | null; uom_id: number | null; uom_code: string | null;
        }>(
          tx,
          `SELECT i.id, i.item_code, i.item_name, i.item_description, i.item_specification, i.uom_id, u.code AS uom_code
             FROM items i LEFT JOIN lookups u ON u.id = i.uom_id WHERE i.id = $1`,
          [l.itemId],
        );
        if (!itm) throw ValidationError(`Item ${l.itemId} was not found.`);
        await tx.query(
          `INSERT INTO loss_destruction_lines
             (loss_id, line_no, item_id, item_code, item_name, item_description, item_specification,
              uom_id, uom_code, qty, estimated_value, reason, rack_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            header!.id, lineNo++, itm.id, itm.item_code, itm.item_name ?? itm.item_description,
            itm.item_description, itm.item_specification ?? '', itm.uom_id, itm.uom_code,
            toQty(l.qty), l.estimatedValue, l.reason, l.rackId ?? null,
          ],
        );
      }
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'loss_destruction',
        entityId: header!.id, entityLabel: header!.loss_no,
        message: `Recorded ${body.lossType} entry ${header!.loss_no} (pending approval — stock not deducted yet).`,
      });
      return header!;
    });
    sendCreated(res, await loadLossFull(created.id));
  }),
);

/** Approve and deduct approved loss/destruction quantities from live stock + ledger + rack balance. */
router.post(
  '/:id/approve',
  requirePermission('loss_destruction.approve'),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof decisionSchema>;
    await withTransaction(async (tx) => {
      const h = await txQueryOne<{
        id: number; loss_no: string; entry_date: string | Date; status: string; stock_deducted: boolean; reason: string;
      }>(
        tx, 'SELECT id, loss_no, entry_date, status, stock_deducted, reason FROM loss_destruction_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Loss & Destruction entry');
      if (h.status === 'APPROVED' || h.stock_deducted) {
        throw BusinessRuleError(`Entry ${h.loss_no} is already approved and stock has been deducted.`);
      }
      if (h.status === 'REJECTED' || h.status === 'CANCELLED') {
        throw BusinessRuleError(`Entry ${h.loss_no} is ${h.status.toLowerCase()} and cannot be approved.`);
      }
      const lines = await txQuery<{ id: number; line_no: number; item_id: number; uom_id: number | null; qty: string; reason: string; rack_id: number | null }>(
        tx, 'SELECT id, line_no, item_id, uom_id, qty, reason, rack_id FROM loss_destruction_lines WHERE loss_id = $1 ORDER BY line_no', [id],
      );
      const entryDate = h.entry_date instanceof Date ? h.entry_date.toISOString().slice(0, 10) : String(h.entry_date).slice(0, 10);
      for (const l of lines) {
        await deductLossDestructionLine(tx, { item_id: l.item_id, uom_id: l.uom_id, rack_id: l.rack_id }, l.qty, {
          lossId: id, lossNo: h.loss_no, entryDate, userId: req.user!.id, lineNo: l.line_no, reason: l.reason || reason || h.reason,
        });
      }
      await tx.query(
        `UPDATE loss_destruction_headers
            SET status = 'APPROVED', stock_deducted = TRUE, approved_by = $2, approved_at = now(), approval_notes = $3, updated_at = now()
          WHERE id = $1`,
        [id, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'APPROVE', entity: 'loss_destruction', entityId: id, entityLabel: h.loss_no,
        message: `Approved Loss & Destruction ${h.loss_no} and adjusted live stock for ${lines.length} line(s).`,
      });
    });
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
      if (h.status === 'APPROVED' || h.stock_deducted) {
        throw BusinessRuleError(`Entry ${h.loss_no} is already approved; cancel/reverse it instead of rejecting.`);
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
      if (h.status === 'CANCELLED') throw BusinessRuleError(`Entry ${h.loss_no} is already cancelled.`);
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
    sendOk(res, await loadLossFull(id));
  }),
);

export default router;
