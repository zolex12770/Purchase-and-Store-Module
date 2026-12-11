/**
 * Purchase order LINE close / reopen, document reopen, and the exception list of POs
 * drawing on unapproved indent quantity (owner rules of 2026-11-30, migration 067).
 *
 *   POST /purchase-orders/:id/lines/:lineId/short-close  {reason}  a line's unreceived balance
 *        is released; when no open line is left the order closes itself (recomputePoClosure).
 *   POST /purchase-orders/:id/lines/:lineId/reopen       {reason}
 *   POST /purchase-orders/:id/reopen                     {reason}  SHORT_CLOSED -> received status
 *   GET  /purchase-orders/exceptions/unapproved-indent   sheet / ERP PO lines on indent lines that
 *        are not HOD-approved (or beyond a line's approved quantity): imported, never dropped,
 *        listed here for purchase users.
 *
 * Mounted by purchase-order/routes.ts before its "/:id" routes.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQueryOne, SqlBuilder } from '../../db/index.js';
import { asyncHandler, sendOk, sendPage, validateBody, validateQuery, parsedQuery, idParam, csvArray, csvIdArray } from '../../core/http.js';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { recomputePoClosure, PO_AUTO_SHORT_CLOSE_REASON } from '../../domain/quantities.js';
import { dec, toQty } from '../../domain/money.js';

const router = Router();

const reasonSchema = z.object({ reason: z.string().trim().max(1000).optional().default('') });
const lineIdParam = (req: Request): number => {
  const n = Number(req.params.lineId);
  if (!Number.isInteger(n) || n <= 0) throw ValidationError('Invalid line id.');
  return n;
};

async function setPoLineClosed(req: Request, close: boolean) {
  const poId = idParam(req);
  const lineId = lineIdParam(req);
  const { reason } = req.body as { reason: string };
  return withTransaction(async (tx) => {
    const po = await txQueryOne<{ po_no: string; status: string }>(
      tx, 'SELECT po_no, status FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [poId],
    );
    if (!po) throw NotFoundError('Purchase order');
    if (po.status === 'DRAFT' || po.status === 'CANCELLED') {
      throw BusinessRuleError(`Purchase order ${po.po_no} is ${po.status.toLowerCase()}; ${close ? 'edit or cancel it' : 'it has no closed lines to reopen'} instead.`);
    }
    if (!close && po.status === 'SHORT_CLOSED') {
      // A line of a short-closed order reopens only if the order itself is reopened first,
      // unless the order closed itself because its last line was short-closed.
      const r = await txQueryOne<{ close_reason: string | null }>(tx, 'SELECT close_reason FROM purchase_order_headers WHERE id = $1', [poId]);
      if (r?.close_reason !== PO_AUTO_SHORT_CLOSE_REASON) {
        throw BusinessRuleError(`Purchase order ${po.po_no} is short-closed. Reopen the purchase order first.`);
      }
    }
    if (close && po.status === 'SHORT_CLOSED') throw BusinessRuleError(`Purchase order ${po.po_no} is already short-closed.`);
    await tx.query('SELECT id FROM purchase_order_lines WHERE id = $1 FOR UPDATE', [lineId]);
    const line = await txQueryOne<{ po_id: number; line_no: number; item_code: string; is_closed: boolean; po_qty: string; received_qty: string; pending_grn_qty: string }>(
      tx, 'SELECT po_id, line_no, item_code, is_closed, po_qty, received_qty, pending_grn_qty FROM v_po_line_balance WHERE po_line_id = $1', [lineId],
    );
    if (!line || Number(line.po_id) !== poId) throw NotFoundError('Purchase order line');
    if (close && line.is_closed) throw BusinessRuleError(`Line ${line.line_no} of ${po.po_no} is already closed.`);
    if (!close && !line.is_closed) throw BusinessRuleError(`Line ${line.line_no} of ${po.po_no} is not closed.`);
    if (close && !dec(line.pending_grn_qty).greaterThan(0)) {
      throw BusinessRuleError(`Line ${line.line_no} of ${po.po_no} is fully received; there is no balance to short-close.`);
    }
    await tx.query(
      close
        ? 'UPDATE purchase_order_lines SET is_closed = TRUE, closed_reason = $2, updated_at = now() WHERE id = $1'
        : 'UPDATE purchase_order_lines SET is_closed = FALSE, closed_reason = NULL, updated_at = now() WHERE id = $1',
      close ? [lineId, reason.trim()] : [lineId],
    );
    const status = await recomputePoClosure(tx, poId, req.user!.id);
    await auditIn(tx, {
      actor: actorFrom(req), action: close ? 'CLOSE' : 'REOPEN', entity: 'purchase_order_line', entityId: lineId,
      entityLabel: `${po.po_no} L${line.line_no}`,
      before: { isClosed: line.is_closed, poQty: line.po_qty, receivedQty: line.received_qty, pendingQty: line.pending_grn_qty, poStatus: po.status },
      after: { isClosed: close, poStatus: status, releasedQty: close ? toQty(line.pending_grn_qty) : null },
      message: reason.trim(),
    });
    return { poNo: po.po_no, lineNo: Number(line.line_no), status };
  });
}

router.post(
  '/:id/lines/:lineId/short-close',
  requirePermission('po.approve'),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const r = await setPoLineClosed(req, true);
    sendOk(res, { ...r, message: `Line ${r.lineNo} of ${r.poNo} has been short-closed; its unreceived balance is no longer pending.${r.status === 'SHORT_CLOSED' ? ' No open line is left, so the purchase order is now short-closed.' : ''}` });
  }),
);

router.post(
  '/:id/lines/:lineId/reopen',
  requirePermission('po.approve'),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const r = await setPoLineClosed(req, false);
    sendOk(res, { ...r, message: `Line ${r.lineNo} of ${r.poNo} has been reopened.` });
  }),
);

router.post(
  '/:id/reopen',
  requirePermission('po.approve'),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason } = req.body as { reason: string };
    const r = await withTransaction(async (tx) => {
      const po = await txQueryOne<{ po_no: string; status: string; close_reason: string | null }>(
        tx, 'SELECT po_no, status, close_reason FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!po) throw NotFoundError('Purchase order');
      if (po.status !== 'SHORT_CLOSED') throw BusinessRuleError(`Purchase order ${po.po_no} is not short-closed.`);
      await tx.query(
        `UPDATE purchase_order_headers SET status = 'OPEN', closed_at = NULL, closed_by = NULL, close_reason = NULL,
                updated_at = now(), updated_by = $2 WHERE id = $1`,
        [id, req.user!.id],
      );
      // Its lines' own close decisions stay; an order with no open line left closes again.
      const status = await recomputePoClosure(tx, id, req.user!.id);
      // Indent balances count every non-cancelled PO, so reopening changes none of them.
      await auditIn(tx, {
        actor: actorFrom(req), action: 'REOPEN', entity: 'purchase_order', entityId: id, entityLabel: po.po_no,
        before: { status: po.status, closeReason: po.close_reason }, after: { status }, message: reason.trim(),
      });
      return { poNo: po.po_no, status };
    });
    sendOk(res, { ...r, message: `Purchase order ${r.poNo} has been reopened (now ${r.status.replace(/_/g, ' ').toLowerCase()}).` });
  }),
);

/* ── Exception list ────────────────────────────────────────────────────────────── */

const exceptionsSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
  search: z.string().trim().max(200).optional(),
  exceptionCode: csvArray,
  fromSheet: z.enum(['true', 'false']).optional(),
  supplierId: csvIdArray,
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  sortBy: z.enum(['poDate', 'poNo', 'indentNo', 'itemCode', 'consumedQty', 'supplierName']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

router.get(
  '/exceptions/unapproved-indent',
  requirePermission('po.view'),
  validateQuery(exceptionsSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof exceptionsSchema>>(res);
    const b = new SqlBuilder();
    b.addIn('x.exception_code', q.exceptionCode);
    if (q.fromSheet) b.addRaw(`x.from_sheet = ${q.fromSheet === 'true' ? 'TRUE' : 'FALSE'}`);
    b.addIn('x.supplier_id', q.supplierId);
    b.add('x.po_date >= ?', q.dateFrom);
    b.add('x.po_date <= ?', q.dateTo);
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(x.po_no) LIKE ${p} OR lower(x.indent_no) LIKE ${p} OR lower(x.item_code) LIKE ${p} OR lower(x.item_description) LIKE ${p} OR lower(s.supplier_name) LIKE ${p})`);
    }
    const from = `FROM v_po_unapproved_indent_sources x
      JOIN suppliers s ON s.id = x.supplier_id
      LEFT JOIN purchase_indent_lines il ON il.id = x.indent_line_id
      LEFT JOIN items itm ON itm.id = il.item_id
      LEFT JOIN lookups u ON u.id = il.uom_id`;
    const total = await queryOne<{ n: number; qty: string }>(`SELECT COUNT(*)::int AS n, COALESCE(SUM(x.consumed_qty), 0) AS qty ${from} ${b.where()}`, b.params);
    const limit = b.push(q.pageSize);
    const offset = b.push((q.page - 1) * q.pageSize);
    const EXC_SORT: Record<NonNullable<typeof q.sortBy>, string> = {
      poDate: 'x.po_date',
      poNo: 'x.po_no',
      indentNo: 'x.indent_no',
      itemCode: 'x.item_code',
      consumedQty: 'x.consumed_qty',
      supplierName: 's.supplier_name',
    };
    const excOrder = `${EXC_SORT[q.sortBy ?? 'poDate']} ${q.sortDir === 'asc' ? 'ASC' : 'DESC'}`;
    const rows = await query(
      `SELECT x.source_id, x.po_id, x.po_no, zolex_fy_label(x.po_date) AS po_financial_year,
              x.po_date, x.po_status, s.supplier_name, x.from_sheet, x.po_line_no,
              x.indent_id, x.indent_no, (SELECT ih.financial_year FROM purchase_indent_headers ih WHERE ih.id = x.indent_id) AS indent_financial_year,
              x.indent_line_id, x.line_no, x.item_code, x.item_description,
              COALESCE(itm.live_stock_qty, 0) AS live_stock_qty, u.code AS uom_code,
              x.consumed_qty, x.indent_qty, x.approved_qty, x.ordered_qty, x.approval_state, x.approval_evidence, x.exception_code
         ${from} ${b.where()}
        ORDER BY ${excOrder}, x.po_no, x.po_line_no
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    sendPage(res, rows, Number(total?.n ?? 0), q.page, q.pageSize, { totals: { lines: Number(total?.n ?? 0), consumedQty: total?.qty ?? '0' } });
  }),
);

export default router;
