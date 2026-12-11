import { Router } from 'express';
import { z } from 'zod';
import {
  query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder,
} from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery, parsedQuery,
  listQuerySchema, offsetOf, idParam, attachmentDisposition, toKolkataStartOfDay, toKolkataEndOfDay,
} from '../../core/http.js';
import { NotFoundError, BusinessRuleError, ValidationError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditIn, actorFrom, audit } from '../../core/audit.js';
import { nextDocumentNumber, dateStamp, timeStamp } from '../../domain/numbering.js';
import { financialYearOf } from '../../domain/financial-year.js';
import { toQty } from '../../domain/money.js';
import { outwardNrgpLine, reverseNrgpLine } from '../../domain/stock.js';
import { loadCompanySettings } from '../../domain/company.js';
import { sendPrintDocument } from '../../core/html.js';
import { renderNrgpHtml, type NrgpPrintData } from './nrgp-document.js';
import { printHtmlToPdf } from '../documents/render.js';
import { tableXlsx, XLSX_TABLE_CAP } from '../../core/xlsx-table.js';

const router = Router();
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const listSchema = listQuerySchema.extend({
  status: z.string().trim().optional(),
  departmentId: z.coerce.number().int().positive().optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
});

const lineInputSchema = z.object({
  itemId: z.number().int().positive(),
  qty: z.union([z.number(), z.string()]).transform((v) => Number(v)).refine((v) => Number.isFinite(v) && v > 0, 'Quantity must be positive'),
  remarks: z.string().trim().max(500).optional().default(''),
  rackId: z.number().int().positive().nullable().optional(),
});

const createSchema = z.object({
  nrgpDate: dateStr.optional(),
  partyName: z.string().trim().min(1, 'Party / recipient name is required').max(200),
  partyAddress: z.string().trim().max(400).optional().default(''),
  partyContact: z.string().trim().max(120).optional().default(''),
  departmentId: z.number().int().positive().nullable().optional(),
  vehicleNo: z.string().trim().max(60).optional().default(''),
  reason: z.string().trim().max(500).optional().default(''),
  remarks: z.string().trim().max(1000).optional().default(''),
  deductStock: z.boolean().optional().default(true),
  submit: z.boolean().optional().default(true),
  lines: z.array(lineInputSchema).min(1, 'At least one item line is required'),
});

const decisionSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

function nrgpFilter(q: z.infer<typeof listSchema>): SqlBuilder {
  const b = new SqlBuilder();
  b.add('h.status = ?', q.status || undefined);
  b.add('h.department_id = ?', q.departmentId);
  if (q.dateFrom) b.add('h.nrgp_date >= ?', q.dateFrom);
  if (q.dateTo) b.add('h.nrgp_date <= ?', q.dateTo);
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(`(lower(h.nrgp_no) LIKE ${p} OR lower(h.party_name) LIKE ${p} OR lower(h.reason) LIKE ${p} OR lower(h.vehicle_no) LIKE ${p} OR EXISTS (SELECT 1 FROM nrgp_lines nl WHERE nl.nrgp_id = h.id AND (lower(nl.item_code) LIKE ${p} OR lower(nl.item_name) LIKE ${p} OR lower(nl.item_description) LIKE ${p})))`);
  }
  return b;
}

async function loadNrgpFull(id: number) {
  const header = await queryOne<Record<string, unknown>>(
    `SELECT h.*, cu.employee_name AS created_by_name, au.employee_name AS approved_by_name,
            iu.employee_name AS issued_by_name, xcu.employee_name AS cancelled_by_name
       FROM nrgp_headers h
       LEFT JOIN users cu  ON cu.id  = h.created_by
       LEFT JOIN users au  ON au.id  = h.approved_by
       LEFT JOIN users iu  ON iu.id  = h.issued_by
       LEFT JOIN users xcu ON xcu.id = h.cancelled_by
      WHERE h.id = $1`,
    [id],
  );
  if (!header) throw NotFoundError('Non-Returnable Gate Pass');
  const lines = await query<Record<string, unknown>>(
    `SELECT l.*, r.rack_code, COALESCE(itm.live_stock_qty, 0) AS live_stock_qty
       FROM nrgp_lines l
       LEFT JOIN items itm ON itm.id = l.item_id
       LEFT JOIN racks r ON r.id = l.rack_id
      WHERE l.nrgp_id = $1
      ORDER BY l.line_no`,
    [id],
  );
  return { ...(header as Record<string, unknown>), lines } as Record<string, unknown>;
}

router.get(
  '/',
  requirePermission('nrgp.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = nrgpFilter(q);
    const totalRow = await queryOne<{ n: string }>(`SELECT COUNT(*)::int AS n FROM nrgp_headers h ${b.where()}`, b.params);
    const total = Number(totalRow?.n ?? 0);
    const lim = b.push(q.pageSize);
    const off = b.push(offsetOf(q));
    const rows = await query(
      `SELECT h.*, cu.employee_name AS created_by_name, au.employee_name AS approved_by_name,
              (SELECT COUNT(*)::int FROM nrgp_lines l WHERE l.nrgp_id = h.id) AS line_count,
              (SELECT COALESCE(SUM(l.qty), 0) FROM nrgp_lines l WHERE l.nrgp_id = h.id) AS total_qty
         FROM nrgp_headers h
         LEFT JOIN users cu ON cu.id = h.created_by
         LEFT JOIN users au ON au.id = h.approved_by
        ${b.where()}
        ORDER BY h.nrgp_date DESC, h.id DESC
        LIMIT ${lim} OFFSET ${off}`,
      b.params,
    );
    const counts = await queryOne<Record<string, string>>(
      `SELECT COUNT(*)::int AS total_cnt,
              COUNT(*) FILTER (WHERE status = 'PENDING_APPROVAL')::int AS pending_cnt,
              COUNT(*) FILTER (WHERE status = 'APPROVED')::int AS approved_cnt,
              COUNT(*) FILTER (WHERE status = 'ISSUED')::int AS issued_cnt,
              COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_cnt
         FROM nrgp_headers`,
    );
    sendPage(res, rows, total, q.page, q.pageSize, { summary: counts });
  }),
);

router.get(
  '/export',
  requirePermission('nrgp.export'),
  validateQuery(listSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = nrgpFilter(q);
    const lim = b.push(XLSX_TABLE_CAP);
    const rows = await query<Record<string, unknown>>(
      `SELECT h.nrgp_no, h.nrgp_date, h.financial_year, h.status, h.party_name, h.party_contact,
              h.department_name, h.vehicle_no, h.reason, l.line_no, l.item_code, l.item_name,
              l.item_description, l.qty, l.uom_code, l.remarks AS line_remarks,
              cu.employee_name AS created_by_name, au.employee_name AS approved_by_name
         FROM nrgp_lines l
         JOIN nrgp_headers h ON h.id = l.nrgp_id
         LEFT JOIN users cu ON cu.id = h.created_by
         LEFT JOIN users au ON au.id = h.approved_by
        ${b.where()}
        ORDER BY h.nrgp_date DESC, h.nrgp_no DESC, l.line_no
        LIMIT ${lim}`,
      b.params,
    );
    const buf = await tableXlsx({
      title: 'Non-Returnable Gate Pass (NRGP) Register',
      sheet: 'NRGP Register',
      filters: [q.status ? `Status: ${q.status}` : 'All statuses'],
      generatedBy: `${req.user!.employeeName ?? ''} (${req.user!.employeeId ?? ''})`.trim(),
      columns: [
        { key: 'nrgp_no', label: 'NRGP No', width: 20 },
        { key: 'nrgp_date', label: 'Date', type: 'date', width: 12 },
        { key: 'financial_year', label: 'FY', width: 11 },
        { key: 'status', label: 'Status', width: 16 },
        { key: 'party_name', label: 'Party / Recipient', width: 26 },
        { key: 'party_contact', label: 'Contact', width: 16 },
        { key: 'department_name', label: 'Department', width: 18 },
        { key: 'vehicle_no', label: 'Vehicle No', width: 14 },
        { key: 'line_no', label: 'Line', width: 7 },
        { key: 'item_code', label: 'Item Code', width: 16 },
        { key: 'item_name', label: 'Item Name', width: 28 },
        { key: 'item_description', label: 'Description', width: 32 },
        { key: 'qty', label: 'Qty', type: 'qty', width: 12 },
        { key: 'uom_code', label: 'UOM', width: 8 },
        { key: 'reason', label: 'Reason', width: 28 },
        { key: 'created_by_name', label: 'Created By', width: 20 },
        { key: 'approved_by_name', label: 'Approved By', width: 20 },
      ],
      rows,
      total: rows.length,
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition('nrgp-register', 'xlsx'));
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(buf);
    await audit({ actor: actorFrom(req), action: 'EXPORT', entity: 'nrgp', message: `Exported ${rows.length} NRGP item row(s).` });
  }),
);

router.get(
  '/:id',
  requirePermission('nrgp.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    sendOk(res, await loadNrgpFull(id));
  }),
);

router.get(
  '/:id/print-view',
  requirePermission('nrgp.print'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const data = await loadNrgpFull(id);
    const company = await loadCompanySettings();
    const html = renderNrgpHtml({ ...(data as unknown as NrgpPrintData), company });
    sendPrintDocument(res, html);
  }),
);

router.get(
  '/:id/pdf',
  requirePermission('nrgp.print'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const data = await loadNrgpFull(id);
    const company = await loadCompanySettings();
    const html = renderNrgpHtml({ ...(data as unknown as NrgpPrintData), company });
    const pdf = await printHtmlToPdf(html);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', attachmentDisposition(String(data['nrgp_no']), 'pdf'));
    res.setHeader('Content-Length', String(pdf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(pdf);
  }),
);

router.post(
  '/',
  requirePermission('nrgp.create'),
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    const docDateStr = body.nrgpDate ?? dateStamp();
    const docDate = new Date(`${docDateStr}T12:00:00`);
    const created = await withTransaction(async (tx) => {
      const nrgpNo = await nextDocumentNumber(tx, 'NRGP', docDate);
      const fy = financialYearOf(docDate);
      let deptName = '';
      if (body.departmentId) {
        const d = await txQueryOne<{ name: string }>(tx, 'SELECT name FROM lookups WHERE id = $1', [body.departmentId]);
        deptName = d?.name ?? '';
      }
      const status = body.submit ? 'PENDING_APPROVAL' : 'DRAFT';
      const header = await txQueryOne<{ id: number; nrgp_no: string }>(
        tx,
        `INSERT INTO nrgp_headers
           (nrgp_no, financial_year, nrgp_date, nrgp_time, party_name, party_address, party_contact,
            department_id, department_name, vehicle_no, reason, remarks, status, deduct_stock, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING id, nrgp_no`,
        [
          nrgpNo, fy, docDateStr, timeStamp(), body.partyName, body.partyAddress, body.partyContact,
          body.departmentId ?? null, deptName, body.vehicleNo, body.reason, body.remarks,
          status, body.deductStock, req.user!.id,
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
          `INSERT INTO nrgp_lines
             (nrgp_id, line_no, item_id, item_code, item_name, item_description, item_specification, uom_id, uom_code, qty, remarks, rack_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            header!.id, lineNo++, itm.id, itm.item_code, itm.item_name ?? itm.item_description,
            itm.item_description, itm.item_specification ?? '', itm.uom_id, itm.uom_code,
            toQty(l.qty), l.remarks, l.rackId ?? null,
          ],
        );
      }
      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'CREATE',
        entity: 'nrgp',
        entityId: header!.id,
        entityLabel: header!.nrgp_no,
        message: `Created NRGP ${header!.nrgp_no} for ${body.partyName} (${body.lines.length} item(s)).`,
      });
      return header!;
    });
    sendCreated(res, await loadNrgpFull(created.id));
  }),
);

router.post(
  '/:id/approve',
  requirePermission('nrgp.approve'),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof decisionSchema>;
    await withTransaction(async (tx) => {
      const h = await txQueryOne<{ id: number; nrgp_no: string; status: string }>(
        tx, 'SELECT id, nrgp_no, status FROM nrgp_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Non-Returnable Gate Pass');
      if (h.status !== 'DRAFT' && h.status !== 'PENDING_APPROVAL') {
        throw BusinessRuleError(`NRGP ${h.nrgp_no} is ${h.status}; only Draft or Pending gate passes can be approved.`);
      }
      await tx.query(
        `UPDATE nrgp_headers SET status = 'APPROVED', approved_by = $2, approved_at = now(), approval_notes = $3, updated_at = now() WHERE id = $1`,
        [id, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'APPROVE', entity: 'nrgp', entityId: id, entityLabel: h.nrgp_no,
        message: `Approved NRGP ${h.nrgp_no}${reason ? `: ${reason}` : ''}.`,
      });
    });
    sendOk(res, await loadNrgpFull(id));
  }),
);

router.post(
  '/:id/issue',
  requirePermission('nrgp.approve'),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof decisionSchema>;
    await withTransaction(async (tx) => {
      const h = await txQueryOne<{ id: number; nrgp_no: string; nrgp_date: string | Date; status: string; deduct_stock: boolean; stock_deducted: boolean; reason: string }>(
        tx, 'SELECT id, nrgp_no, nrgp_date, status, deduct_stock, stock_deducted, reason FROM nrgp_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Non-Returnable Gate Pass');
      if (h.status === 'CANCELLED') throw BusinessRuleError(`NRGP ${h.nrgp_no} is cancelled.`);
      if (h.status === 'ISSUED') throw BusinessRuleError(`NRGP ${h.nrgp_no} has already been issued.`);
      const lines = await txQuery<{ id: number; line_no: number; item_id: number; uom_id: number | null; qty: string; rack_id: number | null }>(
        tx, 'SELECT id, line_no, item_id, uom_id, qty, rack_id FROM nrgp_lines WHERE nrgp_id = $1 ORDER BY line_no', [id],
      );
      if (h.deduct_stock && !h.stock_deducted) {
        const nrgpDate = h.nrgp_date instanceof Date ? h.nrgp_date.toISOString().slice(0, 10) : String(h.nrgp_date).slice(0, 10);
        for (const l of lines) {
          await outwardNrgpLine(tx, { item_id: l.item_id, uom_id: l.uom_id, rack_id: l.rack_id }, l.qty, {
            nrgpId: id, nrgpNo: h.nrgp_no, nrgpDate, userId: req.user!.id, lineNo: l.line_no, reason: reason || h.reason,
          });
        }
      }
      await tx.query(
        `UPDATE nrgp_headers
            SET status = 'ISSUED',
                approved_by = COALESCE(approved_by, $2),
                approved_at = COALESCE(approved_at, now()),
                issued_by = $2,
                issued_at = now(),
                stock_deducted = $3,
                updated_at = now()
          WHERE id = $1`,
        [id, req.user!.id, h.deduct_stock],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'POST', entity: 'nrgp', entityId: id, entityLabel: h.nrgp_no,
        message: `Issued NRGP ${h.nrgp_no}${h.deduct_stock ? ' and deducted store stock' : ' (no stock deduction)'}.`,
      });
    });
    sendOk(res, await loadNrgpFull(id));
  }),
);

router.post(
  '/:id/cancel',
  requirePermission('nrgp.approve'),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as z.infer<typeof decisionSchema>;
    await withTransaction(async (tx) => {
      const h = await txQueryOne<{ id: number; nrgp_no: string; status: string; stock_deducted: boolean }>(
        tx, 'SELECT id, nrgp_no, status, stock_deducted FROM nrgp_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Non-Returnable Gate Pass');
      if (h.status === 'CANCELLED') throw BusinessRuleError(`NRGP ${h.nrgp_no} is already cancelled.`);
      if (h.stock_deducted) {
        const lines = await txQuery<{ line_no: number; item_id: number; uom_id: number | null; qty: string; rack_id: number | null }>(
          tx, 'SELECT line_no, item_id, uom_id, qty, rack_id FROM nrgp_lines WHERE nrgp_id = $1 ORDER BY line_no', [id],
        );
        const today = dateStamp();
        for (const l of lines) {
          await reverseNrgpLine(tx, { item_id: l.item_id, uom_id: l.uom_id, rack_id: l.rack_id }, l.qty, {
            nrgpId: id, nrgpNo: h.nrgp_no, date: today, userId: req.user!.id, lineNo: l.line_no, reason,
          });
        }
      }
      await tx.query(
        `UPDATE nrgp_headers
            SET status = 'CANCELLED', stock_deducted = FALSE, cancelled_by = $2, cancelled_at = now(), cancel_reason = $3, updated_at = now()
          WHERE id = $1`,
        [id, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CANCEL', entity: 'nrgp', entityId: id, entityLabel: h.nrgp_no,
        message: `Cancelled NRGP ${h.nrgp_no}${reason ? `: ${reason}` : ''}.`,
      });
    });
    sendOk(res, await loadNrgpFull(id));
  }),
);

export default router;
