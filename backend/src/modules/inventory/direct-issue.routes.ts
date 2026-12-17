/**
 * Direct Issue from Store Routes (Priority 4).
 *
 * Distinct from Requisition issues:
 *  - Issues material directly from the store to an authorized recipient.
 *  - Strictly checks available stock and deducts exactly once via `issueDirectStoreLine`.
 *  - Recorded in `stock_ledger` with `txn_type = 'DIRECT_ISSUE'`.
 *  - Supports date range, recipient, department, cost centre, and item filters.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery, parsedQuery,
  listQuerySchema, offsetOf, idParam, csvIdArray, toKolkataStartOfDay, toKolkataEndOfDay,
} from '../../core/http.js';
import { NotFoundError, ValidationError, BusinessRuleError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { actorFrom, auditIn } from '../../core/audit.js';
import { idempotent } from '../../core/idempotency.js';
import { nextDocumentNumber, dateStamp, timeStamp } from '../../domain/numbering.js';
import { toQty } from '../../domain/money.js';
import { lineQtySchema, splitQtySchema } from '../../domain/quantity-input.js';
import { issueDirectStoreLine, reverseDirectStoreLine, ensureMlnIssueColumns } from '../../domain/stock.js';
import { loadCompanySettings } from '../../domain/company.js';
import { sendPrintDocument } from '../../core/html.js';
import { renderDirectIssueSlipHtml } from './direct-issue-document.js';
import { tableXlsx, XLSX_TABLE_CAP } from '../../core/xlsx-table.js';
import { kickImportedItemsSync } from '../imported-items/sync.js';
import { kickReorderIndentCheck } from '../../domain/reorder-indent.js';

const router = Router();
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/* ── GET /inventory/direct-issues ─────────────────────────────────────────── */

const listSchema = listQuerySchema.extend({
  fromDate: dateStr.optional(),
  toDate: dateStr.optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  recipientId: csvIdArray,
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  itemId: csvIdArray,
  // p3-invsync: advanced filters
  status: z.enum(['ISSUED', 'CANCELLED']).optional(),
  itemCode: z.string().trim().max(80).optional(),
  issueNo: z.string().trim().max(80).optional(),
  location: z.string().trim().max(120).optional(),
  recipientName: z.string().trim().max(120).optional(),
  sortBy: z.enum(['issueDate', 'issueNo', 'status', 'recipientName', 'departmentName', 'totalQty', 'itemCount']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

/** The register's WHERE clause, shared by the list and its Excel export (p3-invsync). */
function directIssueFilter(q: z.infer<typeof listSchema>): SqlBuilder {
    const b = new SqlBuilder();
    b.add('h.status = ?', q.status);
    if (q.issueNo) b.add('upper(h.issue_no) LIKE ?', `${q.issueNo.toUpperCase()}%`);
    if (q.location) b.add('h.destination_location ILIKE ?', `%${q.location}%`);
    if (q.recipientName) b.add('h.recipient_name ILIKE ?', `%${q.recipientName}%`);
    if (q.itemCode) {
      const p = b.push(`${q.itemCode.toUpperCase()}%`);
      b.addRaw(`EXISTS (SELECT 1 FROM direct_issue_lines l WHERE l.direct_issue_id = h.id AND upper(l.item_code) LIKE ${p})`);
    }

    const dFrom = q.dateFrom || q.fromDate;
    const dTo = q.dateTo || q.toDate;
    if (dFrom) {
      b.add('h.issue_date >= ?', dFrom);
    }
    if (dTo) {
      b.add('h.issue_date <= ?', dTo);
    }
    b.addIn('h.recipient_user_id', q.recipientId);
    b.addIn('h.department_id', q.departmentId);
    b.addIn('h.cost_centre_id', q.costCentreId);

    if (q.itemId && q.itemId.length > 0) {
      const p = b.push(q.itemId);
      b.addRaw(`EXISTS (SELECT 1 FROM direct_issue_lines l WHERE l.direct_issue_id = h.id AND l.item_id = ANY(${p}))`);
    }

    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(
        `(lower(h.issue_no) LIKE ${p} OR lower(h.recipient_name) LIKE ${p} OR lower(COALESCE(h.department_name, '')) LIKE ${p} OR lower(COALESCE(h.cost_centre_name, '')) LIKE ${p} OR lower(COALESCE(h.destination_location, '')) LIKE ${p} OR lower(h.purpose) LIKE ${p} OR lower(h.remarks) LIKE ${p} OR EXISTS (SELECT 1 FROM direct_issue_lines l WHERE l.direct_issue_id = h.id AND (lower(l.item_code) LIKE ${p} OR lower(l.item_description) LIKE ${p})))`,
      );
    }
    return b;
}

router.get(
  '/',
  requirePermission('direct_issue.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = directIssueFilter(q);

    const countSql = `
      SELECT COUNT(*)::int AS total,
             COALESCE(SUM(h.total_qty), 0)::numeric(18, 4) AS sum_qty,
             COALESCE(SUM(h.item_count), 0)::int AS sum_items
        FROM direct_issue_headers h
       ${b.where()}
    `;
    const summary = await queryOne<{ total: string; sum_qty: string; sum_items: string }>(countSql, b.params);
    const total = Number(summary?.total ?? 0);

    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const DI_SORT: Record<NonNullable<typeof q.sortBy>, string> = {
      issueDate: 'h.issue_date',
      issueNo: 'h.issue_no',
      status: 'h.status',
      recipientName: 'h.recipient_name',
      departmentName: "COALESCE(h.department_name, '')",
      totalQty: 'h.total_qty',
      itemCount: 'h.item_count',
    };
    const diOrder = `${DI_SORT[q.sortBy ?? 'issueDate']} ${q.sortDir === 'asc' ? 'ASC' : 'DESC'}`;

    const selectSql = `
      SELECT h.*, u.employee_name AS created_by_name
        FROM direct_issue_headers h
        LEFT JOIN users u ON u.id = h.created_by
       ${b.where()}
       ORDER BY ${diOrder}, h.id DESC
       LIMIT ${limit} OFFSET ${offset}
    `;
    const rows = await query<Record<string, unknown>>(selectSql, b.params);

    sendPage(res, rows, total, q.page, q.pageSize, {
      summary: {
        totalIssues: total,
        totalQuantity: Number(summary?.sum_qty ?? 0),
        totalItemsCount: Number(summary?.sum_items ?? 0),
      },
    });
  }),
);

/* ── GET /inventory/direct-issues/export — the register's lines, as Excel (p3-invsync) ───── */

router.get(
  '/export',
  requireAnyPermission('direct_issue.export', 'inventory.export'),
  validateQuery(listSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = directIssueFilter(q);
    const counted = await queryOne<{ n: number; qty: string }>(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(l.issue_qty), 0) AS qty
         FROM direct_issue_lines l JOIN direct_issue_headers h ON h.id = l.direct_issue_id ${b.where()}`, b.params,
    );
    const lim = b.push(XLSX_TABLE_CAP);
    const rows = await query<Record<string, unknown>>(
      `SELECT h.issue_no, h.issue_date, h.status, h.recipient_name, h.recipient_employee_code, h.department_name,
              h.cost_centre_name, h.destination_location, h.purpose, l.line_no, l.item_code, l.item_description,
              l.issue_qty, l.uom_code, l.remarks
         FROM direct_issue_lines l JOIN direct_issue_headers h ON h.id = l.direct_issue_id
        ${b.where()}
        ORDER BY h.issue_date DESC, h.id DESC, l.line_no
        LIMIT ${lim}`,
      b.params,
    );
    const filters = Object.entries({ ...q, page: undefined, pageSize: undefined, sortDir: undefined })
      .filter(([, v]) => v !== undefined && v !== '' && v !== null && !(Array.isArray(v) && v.length === 0))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`);
    const buf = await tableXlsx({
      title: 'Direct Issue Register', filters, generatedBy: req.user?.employeeName ?? '', total: counted?.n ?? rows.length, rows,
      columns: [
        { key: 'issue_no', label: 'Issue No', width: 16 },
        { key: 'issue_date', label: 'Date', type: 'date', width: 12 },
        { key: 'status', label: 'Status', width: 11 },
        { key: 'recipient_name', label: 'Recipient', width: 22 },
        { key: 'recipient_employee_code', label: 'Employee Code', width: 14 },
        { key: 'department_name', label: 'Department', width: 18 },
        { key: 'cost_centre_name', label: 'Cost Centre', width: 18 },
        { key: 'destination_location', label: 'Destination', width: 18 },
        { key: 'purpose', label: 'Purpose', width: 22 },
        { key: 'line_no', label: 'Line', width: 6 },
        { key: 'item_code', label: 'Item Code', width: 16 },
        { key: 'item_description', label: 'Item Description', width: 34 },
        { key: 'issue_qty', label: 'Issue Qty', type: 'qty', width: 12 },
        { key: 'uom_code', label: 'UOM', width: 8 },
        { key: 'remarks', label: 'Remarks', width: 22 },
      ],
      totals: { issue_qty: Number(counted?.qty ?? 0) },
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="direct_issues_${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.status(200).send(buf);
  }),
);

/* ── GET /inventory/direct-issues/:id ─────────────────────────────────────── */

router.get(
  '/:id',
  requirePermission('direct_issue.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const header = await queryOne<Record<string, unknown>>(
      `SELECT h.*, u.employee_name AS created_by_name
         FROM direct_issue_headers h
         LEFT JOIN users u ON u.id = h.created_by
        WHERE h.id = $1`,
      [id],
    );
    if (!header) throw NotFoundError('Direct Issue');

    const lines = await query<Record<string, unknown>>(
      `SELECT l.*, i.hsn_code, i.live_stock_qty
         FROM direct_issue_lines l
         JOIN items i ON i.id = l.item_id
        WHERE l.direct_issue_id = $1
        ORDER BY l.line_no ASC`,
      [id],
    );

    sendOk(res, { ...header, lines });
  }),
);

/* ── POST /inventory/direct-issues ────────────────────────────────────────── */

const createLineSchema = z.object({
  itemId: z.coerce.number().int().positive(),
  issueQty: lineQtySchema('Issue quantity'),
  remarks: z.string().trim().max(500).default(''),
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

const createDirectIssueSchema = z.object({
  recipientUserId: z.coerce.number().int().positive(),
  departmentId: z.coerce.number().int().positive().optional().nullable(),
  costCentreId: z.coerce.number().int().positive().optional().nullable(),
  issueDate: dateStr.default(() => dateStamp(new Date())),
  purpose: z.string().trim().max(500).default('Store direct issue'),
  destinationLocation: z.string().trim().max(200).default(''),
  remarks: z.string().trim().max(1000).default(''),
  lines: z.array(createLineSchema).min(1, 'Select at least one item to issue.'),
});

router.post(
  '/',
  // Issuing deducts stock: the Store's own right, not auto_indent.approve / item.create
  // (which let Purchase users post issues).
  requirePermission('direct_issue.create'),
  idempotent(),
  validateBody(createDirectIssueSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createDirectIssueSchema>;
    const userId = req.user!.id;
    const when = new Date();

    const result = await withTransaction(async (tx) => {
      await ensureMlnIssueColumns(tx);
      // 1. Resolve recipient
      const recipient = await txQueryOne<{ id: number; employee_id: string; employee_name: string; department_id: number | null }>(
        tx,
        'SELECT id, employee_id, employee_name, department_id FROM users WHERE id = $1 AND deleted_at IS NULL',
        [body.recipientUserId],
      );
      if (!recipient) throw ValidationError('The selected recipient user does not exist.', [{ field: 'recipientUserId', message: 'Not found.' }]);

      const deptId = body.departmentId ?? recipient.department_id;
      let deptName = '';
      if (deptId) {
        const d = await txQueryOne<{ name: string }>(tx, 'SELECT name FROM lookups WHERE id = $1', [deptId]);
        if (d) deptName = d.name;
      }

      let costCentreName = '';
      if (body.costCentreId) {
        const cc = await txQueryOne<{ name: string }>(tx, 'SELECT name FROM lookups WHERE id = $1', [body.costCentreId]);
        if (cc) costCentreName = cc.name;
      }

      // 2. Generate issue number
      const issueNo = await nextDocumentNumber(tx, 'DIRECT_ISSUE', when);
      const issueDate = body.issueDate || dateStamp(when);
      const issueTime = timeStamp();

      // 3. Insert header
      const header = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO direct_issue_headers
           (issue_no, issue_date, issue_time, recipient_user_id, recipient_name, recipient_employee_code,
            department_id, department_name, cost_centre_id, cost_centre_name, purpose, destination_location, remarks,
            total_qty, item_count, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14, $15)
         RETURNING id`,
        [
          issueNo, issueDate, issueTime, recipient.id, recipient.employee_name, recipient.employee_id,
          deptId, deptName, body.costCentreId ?? null, costCentreName, body.purpose,
          body.destinationLocation ?? '', body.remarks,
          body.lines.length, userId,
        ],
      );
      if (!header) throw new Error('Failed to create direct issue header.');

      let totalQty = 0;
      const issuedLines: any[] = [];

      // 4. Process each line with row-level item locking and ledger deduction
      for (const [idx, l] of body.lines.entries()) {
        const item = await txQueryOne<{
          id: number; item_code: string; item_description: string; uom_id: number | null; uom_code: string | null;
          live_stock_qty: string;
        }>(
          tx,
          `SELECT i.id, i.item_code, i.item_description, i.uom_id, u.code AS uom_code, i.live_stock_qty
             FROM items i
             LEFT JOIN lookups u ON u.id = i.uom_id
            WHERE i.id = $1 AND i.deleted_at IS NULL`,
          [l.itemId],
        );
        if (!item) throw ValidationError(`Line ${idx + 1}: Item not found.`, [{ field: `lines.${idx}.itemId`, message: 'Not found.' }]);

        const qtyStr = toQty(l.issueQty);
        totalQty += Number(qtyStr);

        // Deduct from stock exactly once
        const { resolvedAllocations } = await issueDirectStoreLine(
          tx,
          { item_id: item.id, uom_id: item.uom_id },
          qtyStr,
          { directIssueId: header.id, issueNo, issueDate, userId, mlnAllocations: l.mlnAllocations, lineNo: idx + 1 },
        );

        // Insert line record
        await tx.query(
          `INSERT INTO direct_issue_lines
             (direct_issue_id, line_no, item_id, item_code, item_description, issue_qty, uom_id, uom_code, remarks, mln_allocations)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            header.id, idx + 1, item.id, item.item_code, item.item_description,
            qtyStr, item.uom_id, item.uom_code ?? '', l.remarks,
            resolvedAllocations ? JSON.stringify(resolvedAllocations) : null,
          ],
        );

        issuedLines.push({
          itemCode: item.item_code,
          description: item.item_description,
          issueQty: qtyStr,
          uom: item.uom_code,
          mlnAllocations: resolvedAllocations,
        });
      }

      // Update total quantity on header
      await tx.query('UPDATE direct_issue_headers SET total_qty = $2 WHERE id = $1', [header.id, totalQty]);

      // 5. Audit log
      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'CREATE',
        entity: 'direct_issue',
        entityId: header.id,
        entityLabel: issueNo,
        after: {
          issueNo,
          recipient: recipient.employee_name,
          itemCount: body.lines.length,
          totalQty,
        },
        message: `Issued ${totalQty} units across ${body.lines.length} items directly from store to ${recipient.employee_name}.`,
      });

      return {
        id: header.id,
        issueNo,
        issueDate,
        recipientName: recipient.employee_name,
        totalQty,
        itemCount: body.lines.length,
        lines: issuedLines,
      };
    });

    kickImportedItemsSync();
    kickReorderIndentCheck('MATERIAL_ISSUE', undefined, userId);
    sendCreated(res, {
      ...result,
      message: `Direct Store Issue ${result.issueNo} successfully posted. Stock deducted from ledger.`,
    });
  }),
);

/* ── POST /inventory/direct-issues/:id/cancel ─────────────────────────────── */
/* Returns every line's quantity to stock (DIRECT_ISSUE_REVERSAL ledger entries
   referencing the issue) and marks the issue CANCELLED with who/when/why. The
   issue and its original ledger entries stay as they were. */

router.post(
  '/:id/cancel',
  requirePermission('direct_issue.create'),
  idempotent(),
  validateBody(z.object({
    reason: z.string().trim().max(500).optional().default(''),
  })),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as { reason: string };
    const result = await withTransaction(async (tx) => {
      const h = await txQueryOne<{ id: number; issue_no: string; status: string; total_qty: string }>(
        tx, 'SELECT id, issue_no, status, total_qty FROM direct_issue_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!h) throw NotFoundError('Direct issue');
      if (h.status === 'CANCELLED') throw BusinessRuleError(`Direct issue ${h.issue_no} is already cancelled.`);
      const lines = await txQuery<{
        item_id: number;
        uom_id: number | null;
        issue_qty: string;
        item_code: string;
        mln_allocations: any;
        line_no: number;
      }>(
        tx,
        'SELECT item_id, uom_id, issue_qty, item_code, mln_allocations, line_no FROM direct_issue_lines WHERE direct_issue_id = $1 ORDER BY line_no',
        [id],
      );
      const today = dateStamp(new Date());
      for (const l of lines) {
        let allocs: any = l.mln_allocations;
        if (typeof allocs === 'string') {
          try { allocs = JSON.parse(allocs); } catch { allocs = undefined; }
        }
        await reverseDirectStoreLine(tx, { item_id: l.item_id, uom_id: l.uom_id }, l.issue_qty,
          {
            directIssueId: h.id,
            issueNo: h.issue_no,
            date: today,
            userId: req.user!.id,
            mlnAllocations: Array.isArray(allocs) ? allocs : undefined,
            lineNo: Number(l.line_no),
            reason,
          });
      }
      await tx.query(
        `UPDATE direct_issue_headers SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = $2,
                cancel_reason = $3, updated_at = now() WHERE id = $1`,
        [id, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CANCEL', entity: 'direct_issue', entityId: id, entityLabel: h.issue_no,
        before: { status: h.status }, after: { status: 'CANCELLED', reason, returnedLines: lines.map((l) => ({ item: l.item_code, qty: l.issue_qty })) },
        message: `Direct issue ${h.issue_no} cancelled — ${lines.length} line(s) returned to stock. Reason: ${reason}`,
      });
      return { issueNo: h.issue_no, returnedLines: lines.length, totalQty: Number(h.total_qty) };
    });
    kickReorderIndentCheck('MATERIAL_ISSUE_REVERSAL', undefined, req.user?.id);
    sendOk(res, { ...result, message: `Direct issue ${result.issueNo} cancelled; ${result.returnedLines} line(s) returned to stock.` });
  }),
);

/* ── GET /inventory/direct-issues/:id/print ───────────────────────────────── */
/* The slip is rendered by direct-issue-document.ts (every value escaped, a
   cancelled issue marked as such) and goes out with a policy that lets it run and
   load nothing (core/html.ts). */

router.get(
  '/:id/print',
  requireAnyPermission('direct_issue.print', 'direct_issue.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const header = await queryOne<Record<string, unknown>>(
      `SELECT h.*, u.employee_name AS created_by_name, xu.employee_name AS cancelled_by_name
         FROM direct_issue_headers h
         LEFT JOIN users u ON u.id = h.created_by
         LEFT JOIN users xu ON xu.id = h.cancelled_by
        WHERE h.id = $1`,
      [id],
    );
    if (!header) throw NotFoundError('Direct Issue');

    const lines = await query<{ item_code: string; item_description: string; uom_code: string | null; issue_qty: string; remarks: string | null }>(
      `SELECT l.item_code, l.item_description, l.uom_code, l.issue_qty, l.remarks
         FROM direct_issue_lines l
        WHERE l.direct_issue_id = $1
        ORDER BY l.line_no ASC`,
      [id],
    );

    const h = header as Record<string, string>;
    sendPrintDocument(res, renderDirectIssueSlipHtml({
      issue_no: h.issue_no, issue_date: header.issue_date as string | Date, issue_time: h.issue_time,
      purpose: h.purpose, destination_location: h.destination_location || '', remarks: h.remarks,
      recipient_name: h.recipient_name, recipient_employee_code: h.recipient_employee_code,
      department_name: h.department_name, cost_centre_name: h.cost_centre_name,
      total_qty: String(header.total_qty), created_by_name: (header.created_by_name as string | null) ?? null,
      cancellation: h.status === 'CANCELLED'
        ? { at: (header.cancelled_at as string | Date | null) ?? null, by: (header.cancelled_by_name as string | null) ?? null, reason: h.cancel_reason }
        : null,
      lines,
      company: await loadCompanySettings(),
    }));
  }),
);

export default router;
