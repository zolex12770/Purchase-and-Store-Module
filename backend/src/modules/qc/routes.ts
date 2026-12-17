/**
 * Quality Control (QC) Inspection Module (Requirement 10).
 *
 * Post-GRN QC inspection lifecycle:
 * - Material with `qc_required = true` is held in QC before entering usable stock.
 * - Inspectors record test findings, accepted/rejected quantities, and dispositions.
 * - On QC Passed / Accepted with Deviation, accepted quantity is released into live stock;
 *   a pass accepts some of the lot (one of nothing is refused: that is QC Failed).
 * - On QC Failed (Full Rejection / RTV), the whole lot is rejected: nothing is accepted,
 *   and it remains isolated and routed for RTV/Scrap.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateBody, validateQuery, parsedQuery,
  listQuerySchema, offsetOf, idParam, csvIdArray, toKolkataStartOfDay, toKolkataEndOfDay,
} from '../../core/http.js';
import { NotFoundError, ValidationError, BusinessRuleError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { actorFrom, auditIn } from '../../core/audit.js';
import { idempotent } from '../../core/idempotency.js';
import { inwardGrnLine, adjustGrnLineStock, stockReceivedByGrnLine, type GrnLineForStock } from '../../domain/stock.js';
import { toQty, dec } from '../../domain/money.js';
import { toDateOnly } from '../../domain/numbering.js';
import { CLOSED_QC_STATUS, refreshGrnQcStatus } from '../../domain/qc.js';
import { recomputePoStatus, recomputePoClosure } from '../../domain/quantities.js';
import { fyFilter } from '../../domain/list-filters.js';
import { totalsByUom } from '../../domain/pending.js';
import { syncQcDecisionToLogbookAndFms } from './logbook-fms-sync.js';
import { kickReorderIndentCheck } from '../../domain/reorder-indent.js';
import { reconcileAndCorrectQcStock } from '../../domain/stock-integrity.js';
import logbookFmsRoutes from './logbook-fms.routes.js';

const router = Router();
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * A line removed from its posted GRN (migration 147, modules/grn/amend.ts) had its stock reversed and its
 * open inspections closed: no decision may be recorded or changed on it any more (a release would put
 * back stock the amendment took out).
 */
async function assertInspectionLineLive(
  tx: Parameters<typeof txQueryOne>[0], qi: { grn_line_id: number | null; grn_no: string; item_code: string },
): Promise<void> {
  if (qi.grn_line_id == null) return;
  const removed = await txQueryOne<{ line_no: number; void_reason: string | null }>(
    tx, 'SELECT line_no, void_reason FROM grn_lines WHERE id = $1 AND voided_at IS NOT NULL', [qi.grn_line_id],
  );
  if (!removed) return;
  throw BusinessRuleError(
    `${qi.item_code} (line ${removed.line_no}) was removed from GRN ${qi.grn_no}` +
    `${removed.void_reason ? ` (${removed.void_reason})` : ''}, so its inspection is closed: no decision can be recorded or changed on it.`,
    { rule: 'GRN_LINE_REMOVED', grnNo: qi.grn_no, lineNo: removed.line_no },
  );
}

/* ── GET /qc/stats ──────────────────────────────────────────────────────────── */

// The filter bar sends several suppliers, items or employees as "12,15": a single number refused
// a second pick with 422, and the QC page showed an error instead of the inspections.
const statsSchema = z.object({
  supplierId: csvIdArray,
  itemId: csvIdArray,
  inspectorId: csvIdArray,
  userId: csvIdArray,
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  hodId: csvIdArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
});

router.get(
  '/stats',
  requirePermission('qc.view'),
  validateQuery(statsSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof statsSchema>>(res);
    const b = new SqlBuilder();
    b.addIn('supplier_id', q.supplierId);
    b.addIn('item_id', q.itemId);
    b.addIn('inspector_id', q.inspectorId ?? q.userId);
    if (q.departmentId && q.departmentId.length > 0) {
      const p = b.push(q.departmentId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i WHERE i.id = qc_inspections.item_id AND i.department_id = ANY(${p}))`);
    }
    if (q.costCentreId && q.costCentreId.length > 0) {
      const p = b.push(q.costCentreId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i WHERE i.id = qc_inspections.item_id AND i.cost_centre_id = ANY(${p}))`);
    }
    if (q.hodId && q.hodId.length > 0) {
      const p = b.push(q.hodId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i JOIN lookups d ON d.id = i.department_id WHERE i.id = qc_inspections.item_id AND (d.extra->>'hodUserId')::bigint = ANY(${p}))`);
    }
    if (q.dateFrom) b.add('created_at >= ?::timestamptz', toKolkataStartOfDay(q.dateFrom));
    if (q.dateTo) b.add('created_at <= ?::timestamptz', toKolkataEndOfDay(q.dateTo));

    const counts = await query<{ status: string; n: string }>(
      `SELECT status, COUNT(*)::int AS n FROM qc_inspections ${b.where()} GROUP BY status`,
      b.params,
    );
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, Number(c.n)]));

    const total = await queryOne<{ total: string }>(
      `SELECT COUNT(*)::int AS total FROM qc_inspections ${b.where()}`,
      b.params,
    );

    sendOk(res, {
      total: Number(total?.total ?? 0),
      pending: byStatus.PENDING_QC ?? 0,
      inProgress: byStatus.QC_IN_PROGRESS ?? 0,
      passed: (byStatus.QC_PASSED ?? 0) + (byStatus.ACCEPTED_WITH_DEVIATION ?? 0),
      failed: byStatus.QC_FAILED ?? 0,
      onHold: byStatus.ON_HOLD ?? 0,
      rework: byStatus.REWORK ?? 0,
      // Closed without a decision because their GRN was cancelled (migration 029).
      closed: byStatus[CLOSED_QC_STATUS] ?? 0,
    });
  }),
);

/* ── GET /qc/inspections ────────────────────────────────────────────────────── */

const listSchema = listQuerySchema.extend({
  status: z.string().optional(),
  grnNo: z.string().optional(),
  itemCode: z.string().optional(),
  itemText: z.string().trim().max(200).optional(),
  itemId: csvIdArray,
  supplierId: csvIdArray,
  inspectorId: csvIdArray,
  userId: csvIdArray,
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  hodId: csvIdArray,
  /** p17: the inspected line's unit(s) of measure. */
  uomId: csvIdArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  /** p8: financial year(s) of the inspection's GRN ('2026-27'). */
  fy: fyFilter,
  sortBy: z.enum(['createdAt', 'grnNo', 'itemCode', 'supplierName', 'status', 'receivedQty', 'acceptedQty']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

router.get(
  '/inspections',
  requirePermission('qc.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = new SqlBuilder();

    if (q.status) {
      const statuses = q.status.split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.length > 0) b.addIn('qi.status', statuses);
    }
    if (q.grnNo) {
      const p = b.push(`%${q.grnNo.toLowerCase()}%`);
      b.addRaw(`lower(qi.grn_no) LIKE ${p}`);
    }
    if (q.itemCode) {
      const p = b.push(`%${q.itemCode.toLowerCase()}%`);
      b.addRaw(`lower(qi.item_code) LIKE ${p}`);
    }
    if (q.itemText) {
      const p = b.push(`%${q.itemText.toLowerCase()}%`);
      b.addRaw(`(lower(qi.item_code) LIKE ${p} OR lower(qi.item_name) LIKE ${p})`);
    }
    b.addIn('qi.item_id', q.itemId);
    b.addIn('qi.uom_id', q.uomId);
    b.addIn('qi.supplier_id', q.supplierId);
    b.addIn('qi.inspector_id', q.inspectorId ?? q.userId);
    if (q.departmentId && q.departmentId.length > 0) {
      const p = b.push(q.departmentId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i WHERE i.id = qi.item_id AND i.department_id = ANY(${p}))`);
    }
    if (q.costCentreId && q.costCentreId.length > 0) {
      const p = b.push(q.costCentreId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i WHERE i.id = qi.item_id AND i.cost_centre_id = ANY(${p}))`);
    }
    if (q.hodId && q.hodId.length > 0) {
      const p = b.push(q.hodId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i JOIN lookups d ON d.id = i.department_id WHERE i.id = qi.item_id AND (d.extra->>'hodUserId')::bigint = ANY(${p}))`);
    }
    if (q.fy?.length) b.addRaw(`EXISTS (SELECT 1 FROM grn_headers fg WHERE fg.id = qi.grn_id AND fg.financial_year = ANY(${b.push(q.fy)}))`);
    if (q.dateFrom) b.add('qi.created_at >= ?::timestamptz', toKolkataStartOfDay(q.dateFrom));
    if (q.dateTo) b.add('qi.created_at <= ?::timestamptz', toKolkataEndOfDay(q.dateTo));

    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(
        `(lower(qi.grn_no) LIKE ${p} OR lower(qi.item_code) LIKE ${p} OR ` +
        `lower(qi.item_name) LIKE ${p} OR lower(qi.supplier_name) LIKE ${p})`,
      );
    }

    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM qc_inspections qi ${b.where()}`,
      b.params,
    );
    const total = Number(totalRow?.n ?? 0);

    const totalsRow = await queryOne<{
      total_received: string;
      total_accepted: string;
      total_rejected: string;
    }>(
      `SELECT
         COALESCE(SUM(qi.received_qty), 0) AS total_received,
         COALESCE(SUM(qi.accepted_qty), 0) AS total_accepted,
         COALESCE(SUM(qi.rejected_qty), 0) AS total_rejected
       FROM qc_inspections qi ${b.where()}`,
      b.params,
    );
    // p17: the same quantities per unit of measure (never added across units).
    const byUom = await totalsByUom('qi.uom_id', {
      receivedQty: 'qi.received_qty', acceptedQty: 'qi.accepted_qty', rejectedQty: 'qi.rejected_qty',
    }, `FROM qc_inspections qi ${b.where()}`, b.params);

    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const QC_SORT: Record<NonNullable<typeof q.sortBy>, string> = {
      createdAt: 'qi.created_at',
      grnNo: 'qi.grn_no',
      itemCode: 'qi.item_code',
      supplierName: 'qi.supplier_name',
      status: 'qi.status',
      receivedQty: 'qi.received_qty',
      acceptedQty: 'qi.accepted_qty',
    };
    const qcOrder = `${QC_SORT[q.sortBy ?? 'createdAt']} ${q.sortDir === 'asc' ? 'ASC' : 'DESC'}`;

    const rows = await query(
      `SELECT qi.id, qi.grn_id, qi.grn_line_id, qi.grn_no, qi.item_id, qi.item_code,
              qi.item_name, qi.supplier_id, qi.supplier_name, qi.received_qty,
              qi.accepted_qty, qi.rejected_qty, COALESCE(qi.hold_qty, 0) AS hold_qty,
              COALESCE(qi.rework_qty, 0) AS rework_qty,
              COALESCE(qi.returned_to_vendor_qty, 0) AS returned_to_vendor_qty,
              qi.rtv_at, COALESCE(qi.rtv_reference, '') AS rtv_reference, COALESCE(qi.rtv_notes, '') AS rtv_notes,
              COALESCE(qi.inspection_report_url, '') AS inspection_report_url,
              COALESCE(qi.issue_description, '') AS issue_description,
              COALESCE(qi.abnormality_notes, '') AS abnormality_notes,
              qi.uom_id, qi.uom_code, qi.status,
              qi.inspector_id, qi.inspector_name, qi.inspection_date, qi.remarks,
              qi.rejection_reason, qi.next_action, qi.created_at, qi.updated_at,
              qi.decision_changed_at, qi.decision_changed_by_name, qi.decision_change_reason, qi.decision_change_count,
              gh.status AS grn_status, gh.financial_year AS grn_financial_year,
              pol.po_id, poh.po_no, pol.po_qty,
              (SELECT f.id FROM inward_material_fms f WHERE f.grn_line_id = qi.grn_line_id ORDER BY f.id DESC LIMIT 1) AS fms_id
         FROM qc_inspections qi
         JOIN grn_headers gh ON gh.id = qi.grn_id
         LEFT JOIN grn_lines gl ON gl.id = qi.grn_line_id
         LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
         LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
         ${b.where()}
        ORDER BY ${qcOrder}, qi.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    sendPage(res, rows, total, q.page, q.pageSize, {
      totals: {
        totalInspections: total,
        totalReceivedQty: Number(totalsRow?.total_received ?? 0),
        totalAcceptedQty: Number(totalsRow?.total_accepted ?? 0),
        totalRejectedQty: Number(totalsRow?.total_rejected ?? 0),
        byUom,
      },
    });
  }),
);

/* ── GET /qc/inspections/:id ────────────────────────────────────────────────── */

router.get(
  '/inspections/:id',
  requirePermission('qc.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const inspection = await queryOne<Record<string, unknown>>(
      `SELECT qi.*, gh.grn_date, gh.financial_year AS grn_financial_year, gh.challan_no, gh.challan_date, gh.vehicle_no
         FROM qc_inspections qi
         JOIN grn_headers gh ON gh.id = qi.grn_id
        WHERE qi.id = $1`,
      [id],
    );
    if (!inspection) throw NotFoundError('QC Inspection');
    sendOk(res, inspection);
  }),
);

/* ── POST /qc/inspections/:id/decide ────────────────────────────────────────── */

const decisionSchema = z.object({
  status: z.enum(['QC_PASSED', 'QC_FAILED', 'ACCEPTED_WITH_DEVIATION', 'ON_HOLD', 'REWORK', 'QC_IN_PROGRESS']),
  acceptedQty: z.coerce.number().min(0, 'Accepted quantity cannot be negative.').default(0),
  rejectedQty: z.coerce.number().min(0, 'Rejected quantity cannot be negative.').default(0),
  holdQty: z.coerce.number().min(0).optional(),
  reworkQty: z.coerce.number().min(0).default(0),
  remarks: z.string().trim().max(1000).default(''),
  rejectionReason: z.string().trim().max(500).default(''),
  nextAction: z.string().trim().max(100).default(''),
  inspectionReportUrl: z.string().trim().max(500).default(''),
  issueDescription: z.string().trim().max(500).default(''),
  abnormalityNotes: z.string().trim().max(1000).default(''),
});

router.post(
  '/inspections/:id/decide',
  requireAnyPermission('qc.inspect', 'qc.approve'),
  idempotent(),
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as z.infer<typeof decisionSchema>;

    const result = await withTransaction(async (tx) => {
      // The GRN is locked before the inspection, the order GRN cancel takes
      // them in, so a decision and a cancel of the same GRN wait for each other.
      const ref = await txQueryOne<{ grn_id: number }>(tx, 'SELECT grn_id FROM qc_inspections WHERE id = $1', [id]);
      if (!ref) throw NotFoundError('QC Inspection');
      const grn = await txQueryOne<{ grn_no: string; status: string; grn_date: string; supplier_id: number | null }>(
        tx, 'SELECT grn_no, status, grn_date, supplier_id FROM grn_headers WHERE id = $1 FOR UPDATE', [ref.grn_id],
      );
      const qi = await txQueryOne<{
        id: number; grn_id: number; grn_line_id: number; grn_no: string; item_id: number;
        item_code: string; item_name: string; supplier_id: number | null; received_qty: string;
        status: string; uom_id: number | null;
      }>(
        tx,
        `SELECT id, grn_id, grn_line_id, grn_no, item_id, item_code, item_name, supplier_id,
                received_qty, status, uom_id
           FROM qc_inspections WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!qi || !grn) throw NotFoundError('QC Inspection');
      await assertInspectionLineLive(tx, qi);

      // Only a posted GRN's material is held for inspection. Nothing checked the
      // GRN, so a pass on a cancelled one would add the stock of a receipt that
      // no longer exists, and nothing would take it back out (A7 F04).
      if (grn.status !== 'POSTED' || qi.status === CLOSED_QC_STATUS) {
        throw BusinessRuleError(
          grn.status === 'DRAFT'
            ? `GRN ${grn.grn_no} is still a draft — its material is inspected once the GRN is posted.`
            : `GRN ${grn.grn_no} has been cancelled, so this inspection is closed and no decision can be recorded on it.`,
          { grnStatus: grn.status, inspectionStatus: qi.status },
        );
      }

      if (qi.status === 'QC_PASSED' || qi.status === 'ACCEPTED_WITH_DEVIATION') {
        throw BusinessRuleError(`QC Inspection for ${qi.item_code} on GRN ${qi.grn_no} has already been finalised and passed.`);
      }

      // Every quantity is compared as the database stores it (NUMERIC(18,4)), never as a
      // JS float: 0.1 + 0.2 accepted and rejected of a 0.3 kg receipt added up to
      // 0.30000000000000004 and the split was refused as exceeding what was received.
      const accepted = toQty(body.acceptedQty);
      const rejected = toQty(body.rejectedQty);
      const split = dec(accepted).plus(dec(rejected));
      const received = toQty(qi.received_qty);
      const shown = (v: string) => dec(v).toString();

      const isPass = body.status === 'QC_PASSED' || body.status === 'ACCEPTED_WITH_DEVIATION';
      const isFail = body.status === 'QC_FAILED';
      const isRework = body.status === 'REWORK';
      const isHold = body.status === 'ON_HOLD';
      const isFinal = isPass || isFail;

      if ((isFail || isRework || isHold) && dec(accepted).greaterThan(0)) {
        throw ValidationError(
          isFail
            ? 'A failed inspection rejects the whole lot; record a partial acceptance as Accepted with deviation.'
            : 'Material under Hold or Rework cannot release accepted stock until re-inspection passes.',
          [{ field: 'acceptedQty', message: 'Interim Hold/Rework and Failed decisions accept 0 usable stock.' }],
        );
      }

      if (isPass && !dec(accepted).greaterThan(0)) {
        throw ValidationError(
          'A pass accepts some of the lot; to reject the whole lot, record QC Failed.',
          [{ field: 'acceptedQty', message: 'A pass accepts more than 0.' }],
        );
      }

      if (split.greaterThan(dec(received))) {
        throw ValidationError(
          `Sum of accepted (${shown(accepted)}) and rejected (${shown(rejected)}) cannot exceed received quantity (${shown(received)}).`,
          [{ field: 'acceptedQty', message: 'Accepted + Rejected exceeds received quantity.' }],
        );
      }

      if (isFinal && !split.equals(dec(received))) {
        throw ValidationError(
          `A final QC decision must account for the whole received quantity: accepted (${shown(accepted)}) ` +
          `+ rejected (${shown(rejected)}) must equal received (${shown(received)}).`,
          [{ field: 'acceptedQty', message: 'Accepted + Rejected must equal the received quantity.' }],
        );
      }

      // Compute hold / rework quarantine buckets cleanly; never exceed received qty.
      let holdQtyVal = toQty(body.holdQty ?? 0);
      let reworkQtyVal = toQty(body.reworkQty ?? 0);
      if (isRework) {
        if (dec(reworkQtyVal).isZero()) {
          reworkQtyVal = toQty(dec(received).minus(dec(rejected)).minus(dec(holdQtyVal)));
        }
        if (!dec(reworkQtyVal).greaterThan(0)) {
          throw ValidationError('Rework quantity must be greater than 0.', [{ field: 'reworkQty', message: 'Rework qty must exceed 0.' }]);
        }
      } else if (isHold && dec(holdQtyVal).isZero()) {
        holdQtyVal = toQty(dec(received).minus(split).minus(dec(reworkQtyVal)));
      }
      if (dec(accepted).plus(dec(rejected)).plus(dec(holdQtyVal)).plus(dec(reworkQtyVal)).greaterThan(dec(received))) {
        throw ValidationError('Sum of Accepted + Rejected + Hold + Rework cannot exceed received quantity.');
      }

      await tx.query(
        `UPDATE qc_inspections
            SET status = $2,
                accepted_qty = $3,
                rejected_qty = $4,
                hold_qty = $10,
                rework_qty = $11,
                inspector_id = $5,
                inspector_name = $6,
                inspection_date = now(),
                remarks = $7,
                rejection_reason = $8,
                next_action = CASE WHEN $9 = '' AND $2 = 'REWORK' THEN 'REWORK' ELSE $9 END,
                inspection_report_url = CASE WHEN $12 = '' THEN inspection_report_url ELSE $12 END,
                issue_description = CASE WHEN $13 = '' THEN issue_description ELSE $13 END,
                abnormality_notes = CASE WHEN $14 = '' THEN abnormality_notes ELSE $14 END,
                updated_at = now()
          WHERE id = $1`,
        [
          id, body.status, accepted, rejected,
          req.user!.id, req.user!.employeeName, body.remarks,
          body.rejectionReason, body.nextAction,
          holdQtyVal, reworkQtyVal,
          body.inspectionReportUrl ?? '', body.issueDescription ?? '', body.abnormalityNotes ?? '',
        ],
      );

      const grnLine = await txQueryOne<{
        id: number; line_no: number; item_id: number; po_line_id: number | null; grn_qty: string;
        uom_id: number | null; batch_no: string; receipt_location: string;
      }>(
        tx, 'SELECT id, line_no, item_id, po_line_id, grn_qty, uom_id, batch_no, receipt_location FROM grn_lines WHERE id = $1',
        [qi.grn_line_id],
      );

      // The GRN line carries the split of a final decision only; while QC is
      // still testing, on hold, or in rework, its figures stay on the inspection and the
      // line reads "not split yet".
      await tx.query(
        `UPDATE grn_lines
            SET accepted_qty = $2, rejected_qty = $3, updated_at = now()
          WHERE id = $1`,
        [qi.grn_line_id, isFinal ? accepted : null, isFinal ? rejected : null],
      );

      // If passed / accepted with deviation and acceptedQty > 0, release into usable stock!
      let stockMoved = false;
      if (isPass && dec(accepted).greaterThan(0)) {
        if (grnLine) {
          const lineForStock: GrnLineForStock = {
            id: grnLine.id,
            item_id: grnLine.item_id,
            po_line_id: grnLine.po_line_id,
            grn_qty: qi.received_qty,
            accepted_qty: accepted,
            uom_id: grnLine.uom_id,
            batch_no: grnLine.batch_no ?? '',
            receipt_location: grnLine.receipt_location ?? '',
          };

          // grn_date arrives as a Date: its text cut to ten characters was
          // "Sat Oct 17", and every release failed with a 500 (found 2026-10-17;
          // production had never run a QC pass). SR. NO. is the line's number,
          // as for every line received at posting.
          // A line released before and taken back by an admin decision change (Passed -> Failed /
          // On Hold) already owns its lot: a second inward of that lot collided ("A record with
          // these details already exists", live-copy check 4-Dec). Re-release it by the difference.
          const lot = await txQueryOne<{ mln_no: string }>(tx, 'SELECT mln_no FROM grn_line_mlns WHERE grn_line_id = $1', [grnLine.id]);
          if (lot?.mln_no) {
            const inStock = (await stockReceivedByGrnLine(tx, qi.grn_id)).get(Number(grnLine.id)) ?? '0';
            const delta = dec(accepted).minus(dec(inStock));
            await adjustGrnLineStock(tx, lineForStock, toQty(delta), {
              grnId: qi.grn_id, grnNo: qi.grn_no, grnDate: toDateOnly(grn.grn_date), supplierId: grn.supplier_id, userId: req.user!.id,
            });
          } else {
            await inwardGrnLine(tx, lineForStock, {
              grnId: qi.grn_id,
              grnNo: qi.grn_no,
              grnDate: toDateOnly(grn.grn_date),
              supplierId: grn.supplier_id,
              srNo: grnLine.line_no,
              userId: req.user!.id,
            });
          }
          stockMoved = true;
        }
      }

      const overallQcStatus = await refreshGrnQcStatus(tx, qi.grn_id);

      // Recompute PO status & closure immediately when QC decides (rejection/hold returns pending qty to PO)
      const poLink = await txQueryOne<{ po_id: number }>(
        tx,
        `SELECT pol.po_id FROM grn_lines gl JOIN purchase_order_lines pol ON pol.id = gl.po_line_id WHERE gl.id = $1`,
        [qi.grn_line_id],
      );
      if (poLink) {
        await recomputePoStatus(tx, poLink.po_id);
        await recomputePoClosure(tx, poLink.po_id, req.user!.id);
      }

      await syncQcDecisionToLogbookAndFms(tx, id, { id: req.user!.id, employeeName: req.user!.employeeName });
      await tx.query('SELECT fms_writeback_enqueue($1, $2)', ['GRN', qi.grn_id]);
      await reconcileAndCorrectQcStock(tx, { userId: req.user!.id, reason: `QC decision ${body.status} on ${qi.grn_no}` });

      await auditIn(tx, {
        actor: actorFrom(req),
        action: isPass ? 'APPROVE' : isFail ? 'REJECT' : 'UPDATE',
        entity: 'qc_inspection',
        entityId: id,
        entityLabel: `${qi.grn_no} - ${qi.item_code}`,
        before: { status: qi.status },
        after: {
          status: body.status, acceptedQty: accepted,
          rejectedQty: rejected, overallQcStatus, stockMoved,
        },
        message: `QC inspection decision for ${qi.item_code} on GRN ${qi.grn_no}: ${body.status}.`,
      });

      // The split as recorded (on the GRN line too for a final decision): the QC
      // screen words its toast from these, not from the status.
      return {
        inspectionId: id,
        itemCode: qi.item_code,
        status: body.status,
        overallQcStatus,
        stockMoved,
        acceptedQty: accepted,
        rejectedQty: rejected,
      };
    });

    if (result.stockMoved) {
      kickReorderIndentCheck('GRN_COMPLETE', undefined, req.user?.id);
    }
    sendOk(res, {
      ...result,
      message: `Quality inspection for ${result.itemCode} recorded as ${result.status.replace(/_/g, ' ')}.`,
    });
  }),
);

/* ── POST /qc/inspections/:id/change-decision ───────────────────────────────── */

// Owner addendum 2026-12-04 (item 2): an authorised user (qc.adjust, migration 141) changes a RECORDED
// decision — a pass included, which /decide treats as final — with a mandatory reason and an explicit
// confirmation. The line's stock is re-posted through the same helpers as every receipt
// (inwardGrnLine / adjustGrnLineStock): what the line has in stock now becomes what the new decision
// releases (its accepted quantity for a pass, nothing otherwise). A change that would take out stock
// already issued from the line's lot, or take the item below zero, is refused before anything is written.
const changeSchema = decisionSchema.extend({
  reason: z.string().trim().max(1000).optional().default(''),
  confirm: z.boolean().refine((v) => v === true, 'Confirm that a recorded QC decision is being changed.'),
});

router.post(
  '/inspections/:id/change-decision',
  requirePermission('qc.adjust'),
  idempotent(),
  validateBody(changeSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as z.infer<typeof changeSchema>;

    const result = await withTransaction(async (tx) => {
      const ref = await txQueryOne<{ grn_id: number }>(tx, 'SELECT grn_id FROM qc_inspections WHERE id = $1', [id]);
      if (!ref) throw NotFoundError('QC Inspection');
      const grn = await txQueryOne<{ grn_no: string; status: string; grn_date: string; supplier_id: number | null }>(
        tx, 'SELECT grn_no, status, grn_date, supplier_id FROM grn_headers WHERE id = $1 FOR UPDATE', [ref.grn_id],
      );
      const qi = await txQueryOne<{
        id: number; grn_id: number; grn_line_id: number; grn_no: string; item_id: number; item_code: string;
        received_qty: string; accepted_qty: string; rejected_qty: string; status: string;
      }>(
        tx,
        `SELECT id, grn_id, grn_line_id, grn_no, item_id, item_code, received_qty, accepted_qty, rejected_qty, status
           FROM qc_inspections WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!qi || !grn) throw NotFoundError('QC Inspection');
      await assertInspectionLineLive(tx, qi);
      if (grn.status !== 'POSTED' || qi.status === CLOSED_QC_STATUS) {
        throw BusinessRuleError(
          `GRN ${grn.grn_no} is ${grn.status === 'DRAFT' ? 'still a draft' : 'cancelled'}, so this inspection's decision cannot be changed.`,
          { grnStatus: grn.status, inspectionStatus: qi.status },
        );
      }
      if (qi.status === 'PENDING_QC') {
        throw BusinessRuleError(`No QC decision has been recorded for ${qi.item_code} on GRN ${qi.grn_no} yet: inspect it first.`);
      }

      const accepted = toQty(body.acceptedQty);
      const rejected = toQty(body.rejectedQty);
      const received = toQty(qi.received_qty);
      const split = dec(accepted).plus(dec(rejected));
      const shown = (v: string) => dec(v).toString();
      const isPass = body.status === 'QC_PASSED' || body.status === 'ACCEPTED_WITH_DEVIATION';
      const isFail = body.status === 'QC_FAILED';
      const isRework = body.status === 'REWORK';
      const isHold = body.status === 'ON_HOLD';
      const isFinal = isPass || isFail;
      // The same rules as a first decision (POST /decide).
      if ((isFail || isRework || isHold) && dec(accepted).greaterThan(0)) {
        throw ValidationError(
          isFail
            ? 'A failed inspection rejects the whole lot; record a partial acceptance as Accepted with deviation.'
            : 'Material under Hold or Rework accepts 0 usable stock until re-inspection passes.',
          [{ field: 'acceptedQty', message: 'Interim Hold/Rework and Failed decisions accept 0 usable stock.' }],
        );
      }
      if (isPass && !dec(accepted).greaterThan(0)) {
        throw ValidationError('A pass accepts some of the lot; to reject the whole lot, record QC Failed.',
          [{ field: 'acceptedQty', message: 'A pass accepts more than 0.' }]);
      }
      if (split.greaterThan(dec(received))) {
        throw ValidationError(`Sum of accepted (${shown(accepted)}) and rejected (${shown(rejected)}) cannot exceed received quantity (${shown(received)}).`,
          [{ field: 'acceptedQty', message: 'Accepted + Rejected exceeds received quantity.' }]);
      }
      if (isFinal && !split.equals(dec(received))) {
        throw ValidationError(
          `A final QC decision must account for the whole received quantity: accepted (${shown(accepted)}) + rejected (${shown(rejected)}) must equal received (${shown(received)}).`,
          [{ field: 'acceptedQty', message: 'Accepted + Rejected must equal the received quantity.' }]);
      }
      let holdQtyVal2 = toQty(body.holdQty ?? 0);
      let reworkQtyVal2 = toQty(body.reworkQty ?? 0);
      if (isRework) {
        if (dec(reworkQtyVal2).isZero()) {
          reworkQtyVal2 = toQty(dec(received).minus(dec(rejected)).minus(dec(holdQtyVal2)));
        }
        if (!dec(reworkQtyVal2).greaterThan(0)) {
          throw ValidationError('Rework quantity must be greater than 0.');
        }
      } else if (isHold && dec(holdQtyVal2).isZero()) {
        holdQtyVal2 = toQty(dec(received).minus(split).minus(dec(reworkQtyVal2)));
      }
      if (dec(accepted).plus(dec(rejected)).plus(dec(holdQtyVal2)).plus(dec(reworkQtyVal2)).greaterThan(dec(received))) {
        throw ValidationError('Sum of Accepted + Rejected + Hold + Rework cannot exceed received quantity.');
      }
      const sameQuantities = dec(accepted).equals(dec(qi.accepted_qty)) && dec(rejected).equals(dec(qi.rejected_qty));
      if (body.status === qi.status && sameQuantities && !isRework && !isHold) {
        throw BusinessRuleError('This is the decision already recorded: nothing changes.');
      }

      // Stock: what the line has in stock now (net of its GRN ledger rows) becomes what the new decision releases.
      const inStock = (await stockReceivedByGrnLine(tx, qi.grn_id)).get(Number(qi.grn_line_id)) ?? '0';
      const newUsable = isPass ? accepted : toQty(0);
      const delta = dec(newUsable).minus(dec(inStock));
      const grnLine = await txQueryOne<{
        id: number; line_no: number; item_id: number; po_line_id: number | null; uom_id: number | null;
        batch_no: string; receipt_location: string;
      }>(tx, 'SELECT id, line_no, item_id, po_line_id, uom_id, batch_no, receipt_location FROM grn_lines WHERE id = $1', [qi.grn_line_id]);
      if (!grnLine) throw NotFoundError('GRN line');
      const lot = await txQueryOne<{ mln_no: string }>(tx, 'SELECT mln_no FROM grn_line_mlns WHERE grn_line_id = $1', [grnLine.id]);

      if (delta.isNegative()) {
        if (lot?.mln_no) {
          const issued = await txQueryOne<{ qty: string }>(
            tx,
            `SELECT COALESCE(SUM(outward_qty - inward_qty), 0) AS qty FROM stock_ledger
              WHERE mln_no = $1 AND txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL')`,
            [lot.mln_no],
          );
          if (dec(issued?.qty ?? '0').greaterThan(dec(newUsable))) {
            throw BusinessRuleError(
              `${shown(toQty(issued!.qty))} of ${qi.item_code} from lot ${lot.mln_no} (GRN ${qi.grn_no}) has already been issued, `
              + `so this decision cannot release less than that (the new decision releases ${shown(newUsable)}). `
              + 'Reverse those issues first, then change the decision.',
              { lot: lot.mln_no, issuedQty: toQty(issued!.qty), newReleaseQty: newUsable },
            );
          }
        }
        const item = await txQueryOne<{ live_stock_qty: string }>(tx, 'SELECT live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [grnLine.item_id]);
        if (dec(item?.live_stock_qty ?? '0').lessThan(delta.abs())) {
          throw BusinessRuleError(
            `This change takes ${shown(toQty(delta.abs()))} of ${qi.item_code} back out of stock, but only ${shown(toQty(item?.live_stock_qty ?? '0'))} `
            + 'is in stock now (part of it has left the store). Bring that stock back first, then change the decision.',
            { itemCode: qi.item_code, inStock: toQty(item?.live_stock_qty ?? '0'), takesOut: toQty(delta.abs()) },
          );
        }
      }

      let stockMoved = false;
      if (!delta.isZero()) {
        const lineForStock: GrnLineForStock = {
          id: grnLine.id, item_id: grnLine.item_id, po_line_id: grnLine.po_line_id, grn_qty: received,
          accepted_qty: newUsable, uom_id: grnLine.uom_id, batch_no: grnLine.batch_no ?? '', receipt_location: grnLine.receipt_location ?? '',
        };
        const ctx = { grnId: qi.grn_id, grnNo: qi.grn_no, grnDate: toDateOnly(grn.grn_date), supplierId: grn.supplier_id, userId: req.user!.id };
        if (!lot?.mln_no && dec(inStock).isZero()) {
          // Never released before (failed / held): the release issues the line's lot, as a first pass does.
          await inwardGrnLine(tx, lineForStock, { ...ctx, srNo: grnLine.line_no });
        } else {
          await adjustGrnLineStock(tx, lineForStock, toQty(delta), ctx);
        }
        stockMoved = true;
      }

      await tx.query(
        `UPDATE qc_inspections
            SET status = $2, accepted_qty = $3, rejected_qty = $4, hold_qty = $11, rework_qty = $12,
                remarks = CASE WHEN $5 = '' THEN remarks ELSE $5 END,
                rejection_reason = $6, next_action = CASE WHEN $7 = '' THEN next_action ELSE $7 END,
                decision_changed_at = now(), decision_changed_by = $8, decision_changed_by_name = $9,
                decision_change_reason = $10, decision_change_count = decision_change_count + 1, updated_at = now()
          WHERE id = $1`,
        [id, body.status, accepted, rejected, body.remarks, body.rejectionReason, body.nextAction,
          req.user!.id, req.user!.employeeName, body.reason, holdQtyVal2, reworkQtyVal2],
      );
      await tx.query('UPDATE grn_lines SET accepted_qty = $2, rejected_qty = $3, updated_at = now() WHERE id = $1',
        [qi.grn_line_id, isFinal ? accepted : null, isFinal ? rejected : null]);
      const overallQcStatus = await refreshGrnQcStatus(tx, qi.grn_id);
      if (grnLine.po_line_id) {
        const pol = await txQueryOne<{ po_id: number }>(tx, 'SELECT po_id FROM purchase_order_lines WHERE id = $1', [grnLine.po_line_id]);
        if (pol) {
          await recomputePoStatus(tx, pol.po_id);
          await recomputePoClosure(tx, pol.po_id, req.user!.id);
        }
      }
      await syncQcDecisionToLogbookAndFms(tx, id, { id: req.user!.id, employeeName: req.user!.employeeName });
      await tx.query('SELECT fms_writeback_enqueue($1, $2)', ['GRN', qi.grn_id]);
      await reconcileAndCorrectQcStock(tx, { userId: req.user!.id, reason: `QC decision change to ${body.status} on ${qi.grn_no}` });
      const after = (await stockReceivedByGrnLine(tx, qi.grn_id)).get(Number(qi.grn_line_id)) ?? '0';

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'QC_DECISION_CHANGE',
        entity: 'qc_inspection',
        entityId: id,
        entityLabel: `${qi.grn_no} - ${qi.item_code}`,
        before: { status: qi.status, acceptedQty: toQty(qi.accepted_qty), rejectedQty: toQty(qi.rejected_qty), lineStockQty: toQty(inStock) },
        after: { status: body.status, acceptedQty: accepted, rejectedQty: rejected, lineStockQty: toQty(after), stockDelta: toQty(delta), overallQcStatus },
        message: `QC decision for ${qi.item_code} on GRN ${qi.grn_no} changed from ${qi.status} to ${body.status}. Reason: ${body.reason}`,
      });

      return {
        inspectionId: id, itemCode: qi.item_code, previousStatus: qi.status, status: body.status, overallQcStatus,
        stockMoved, stockDelta: toQty(delta), acceptedQty: accepted, rejectedQty: rejected,
      };
    });

    if (result.stockMoved) {
      kickReorderIndentCheck('GRN_COMPLETE', undefined, req.user?.id);
    }
    sendOk(res, {
      ...result,
      message: `QC decision for ${result.itemCode} changed from ${result.previousStatus.replace(/_/g, ' ')} to ${result.status.replace(/_/g, ' ')}.`,
    });
  }),
);

/* ── POST /qc/inspections/:id/return-to-vendor ────────────────────────────── */

const rtvSchema = z.object({
  returnQty: z.coerce.number().positive('Return quantity must be greater than zero.'),
  rtvReference: z.string().trim().max(120).optional().default(''),
  notes: z.string().trim().max(500).optional().default(''),
});

router.post(
  '/inspections/:id/return-to-vendor',
  requireAnyPermission('qc.inspect', 'qc.approve', 'qc.adjust'),
  idempotent(),
  validateBody(rtvSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as z.infer<typeof rtvSchema>;
    const result = await withTransaction(async (tx) => {
      const qi = await txQueryOne<{
        id: number; grn_id: number; grn_line_id: number; grn_no: string; item_id: number;
        item_code: string; rejected_qty: string; returned_to_vendor_qty: string; uom_id: number | null; status: string;
      }>(
        tx,
        `SELECT id, grn_id, grn_line_id, grn_no, item_id, item_code, rejected_qty,
                COALESCE(returned_to_vendor_qty, 0) AS returned_to_vendor_qty, uom_id, status
           FROM qc_inspections WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!qi) throw NotFoundError('QC Inspection');
      const rejected = dec(qi.rejected_qty || 0);
      const alreadyRtv = dec(qi.returned_to_vendor_qty || 0);
      const maxReturnable = rejected.minus(alreadyRtv);
      const reqQty = dec(toQty(body.returnQty));
      if (!rejected.greaterThan(0)) {
        throw BusinessRuleError('This inspection has no rejected quantity to return to vendor.');
      }
      if (reqQty.greaterThan(maxReturnable)) {
        throw ValidationError(
          `Return quantity (${reqQty.toString()}) exceeds remaining rejected quantity (${maxReturnable.toString()}).`,
          [{ field: 'returnQty', message: 'Exceeds returnable rejected quantity.' }],
        );
      }

      const newRtv = toQty(alreadyRtv.plus(reqQty));
      await tx.query(
        `UPDATE qc_inspections
            SET returned_to_vendor_qty = $2,
                rtv_at = now(),
                rtv_by = $3,
                rtv_reference = CASE WHEN $4 = '' THEN rtv_reference ELSE $4 END,
                rtv_notes = CASE WHEN $5 = '' THEN rtv_notes ELSE $5 END,
                next_action = CASE WHEN next_action = '' THEN 'RETURN_TO_VENDOR' ELSE next_action END,
                updated_at = now()
          WHERE id = $1`,
        [id, newRtv, req.user!.id, body.rtvReference, body.notes],
      );

      const curItem = await txQueryOne<{ live_stock_qty: string }>(
        tx, 'SELECT live_stock_qty FROM items WHERE id = $1', [qi.item_id],
      );
      await tx.query(
        `INSERT INTO stock_ledger (
           item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id,
           inward_qty, outward_qty, balance_qty, uom_id, txn_date, remarks, created_by
         ) VALUES ($1, 'SUPPLIER_RETURN', 'QC_RTV', $2, $3, $4, 0, 0, $5, $6, CURRENT_DATE, $7, $8)`,
        [
          qi.item_id, id, body.rtvReference || qi.grn_no, qi.grn_line_id,
          toQty(curItem?.live_stock_qty ?? 0), qi.uom_id,
          `Supplier Return (RTV) of QC-rejected ${toQty(reqQty)} ${qi.item_code} on GRN ${qi.grn_no}${body.notes ? ` — ${body.notes}` : ''} (usable stock unchanged)`,
          req.user!.id,
        ],
      );

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'UPDATE',
        entity: 'qc_inspection',
        entityId: id,
        entityLabel: `${qi.grn_no} - ${qi.item_code}`,
        before: { returnedToVendorQty: toQty(alreadyRtv) },
        after: { returnedToVendorQty: newRtv, rtvReference: body.rtvReference },
        message: `Returned ${toQty(reqQty)} QC-rejected ${qi.item_code} (GRN ${qi.grn_no}) to vendor without altering usable stock.`,
      });

      return {
        inspectionId: id,
        grnNo: qi.grn_no,
        itemCode: qi.item_code,
        returnedQty: toQty(reqQty),
        totalReturnedToVendorQty: newRtv,
        remainingRejectedQty: toQty(rejected.minus(dec(newRtv))),
        usableLiveStockQty: toQty(curItem?.live_stock_qty ?? 0),
      };
    });
    sendOk(res, result);
  }),
);

/* ── GET/POST /qc/stock-reconciliation ─────────────────────────────────────── */

router.get(
  '/stock-reconciliation',
  requireAnyPermission('qc.view', 'inventory.view'),
  asyncHandler(async (_req, res) => {
    const logs = await query(
      `SELECT l.*, u.employee_name AS created_by_name
         FROM qc_stock_reconciliation_log l
         LEFT JOIN users u ON u.id = l.created_by
        ORDER BY l.id DESC
        LIMIT 200`,
    );
    sendOk(res, { logs });
  }),
);

router.post(
  '/stock-reconciliation/run',
  requirePermission('qc.adjust'),
  asyncHandler(async (req, res) => {
    const report = await withTransaction(async (tx) =>
      reconcileAndCorrectQcStock(tx, { userId: req.user!.id, reason: 'Manual QC stock reconciliation' }),
    );
    sendOk(res, report);
  }),
);

router.use(logbookFmsRoutes);

export default router;
