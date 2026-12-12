/**
 * Endpoints for:
 *  - QC -> New Inward Material Logbook (QC)   (`/api/v1/qc/logbook*`)
 *  - QC -> Inward Material FMS (11-step flow)  (`/api/v1/qc/fms*`)
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder, type Queryable } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, idParam, attachmentDisposition,
} from '../../core/http.js';
import { NotFoundError, BusinessRuleError, AuthorizationError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission, hasPermission } from '../../auth/middleware.js';
import { actorFrom, auditIn } from '../../core/audit.js';
import { tableXlsx, XLSX_TABLE_CAP } from '../../core/xlsx-table.js';
import { inwardGrnLine, adjustGrnLineStock, stockReceivedByGrnLine, type GrnLineForStock } from '../../domain/stock.js';
import { recomputePoStatus, recomputePoClosure } from '../../domain/quantities.js';
import { toQty, dec } from '../../domain/money.js';
import { toDateOnly } from '../../domain/numbering.js';
import { refreshGrnQcStatus } from '../../domain/qc.js';
import { addDaysIso } from '../../domain/qc-scoring.js';
import {
  computeFmsWorkflowState, getRetentionDays, importHistoricalQcSheets,
  syncQcDecisionToLogbookAndFms,
} from './logbook-fms-sync.js';

const router = Router();

/* ═══════════════════════════════════════════════════════════════════════════
 * PART 2 — NEW INWARD MATERIAL LOGBOOK (QC)
 * ═══════════════════════════════════════════════════════════════════════════ */

const logbookListSchema = listQuerySchema.extend({
  materialType: z.string().trim().max(120).optional(),
  qualityStatus: z.string().trim().max(120).optional(),
  monthCode: z.string().trim().max(20).optional(),
  sourceOrigin: z.enum(['GOOGLE_SHEET', 'ERP', 'ALL']).optional(),
  poNo: z.string().trim().max(100).optional(),
  itemCode: z.string().trim().max(100).optional(),
  supplierName: z.string().trim().max(200).optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

function buildLogbookFilter(q: z.infer<typeof logbookListSchema>): SqlBuilder {
  const b = new SqlBuilder();
  if (q.materialType && q.materialType !== 'ALL') b.add('l.material_type = ?', q.materialType);
  if (q.qualityStatus && q.qualityStatus !== 'ALL') b.add('l.quality_status = ?', q.qualityStatus);
  if (q.monthCode && q.monthCode !== 'ALL') b.add('l.month_code = ?', q.monthCode);
  if (q.sourceOrigin && q.sourceOrigin !== 'ALL') b.add('l.source_origin = ?', q.sourceOrigin);
  if (q.poNo) b.add('lower(l.po_no) LIKE ?', `%${q.poNo.toLowerCase()}%`);
  if (q.itemCode) b.add('lower(l.item_code) LIKE ?', `%${q.itemCode.toLowerCase()}%`);
  if (q.supplierName) b.add('lower(l.supplier_name) LIKE ?', `%${q.supplierName.toLowerCase()}%`);
  if (q.dateFrom) b.add('COALESCE(l.total_qty_received_date, l.po_date) >= ?::date', q.dateFrom);
  if (q.dateTo) b.add('COALESCE(l.total_qty_received_date, l.po_date) <= ?::date', q.dateTo);
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(l.po_no) LIKE ${p} OR lower(l.item_code) LIKE ${p} OR lower(l.item_name) LIKE ${p} ` +
      `OR lower(l.supplier_name) LIKE ${p} OR lower(l.invoice_no) LIKE ${p} OR lower(l.source_tag) LIKE ${p})`,
    );
  }
  return b;
}

router.get(
  '/logbook',
  requirePermission('qc.view'),
  validateQuery(logbookListSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof logbookListSchema>>(res);
    const b = buildLogbookFilter(q);

    const [totalRow, statsRow, facetsMaterial, facetsStatus, facetsMonth] = await Promise.all([
      queryOne<{ n: string }>(`SELECT COUNT(*)::int AS n FROM qc_inward_logbook l ${b.where()}`, b.params),
      queryOne<{
        total_received_qty: string; total_acceptable_qty: string; total_rejected_qty: string;
        total_hold_qty: string; total_pending_qty: string; total_trips: string;
        avg_overall_score: string | null; avg_otd_score: string | null;
        avg_qty_score: string | null; avg_quality_score: string | null;
      }>(
        `SELECT COALESCE(SUM(l.total_received_qty), 0)::text AS total_received_qty,
                COALESCE(SUM(l.acceptable_qty), 0)::text AS total_acceptable_qty,
                COALESCE(SUM(l.rejected_rework_qty), 0)::text AS total_rejected_qty,
                COALESCE(SUM(l.hold_qty), 0)::text AS total_hold_qty,
                COALESCE(SUM(l.pending_qty), 0)::text AS total_pending_qty,
                (SELECT COUNT(*)::int FROM qc_inward_logbook_trips t
                   JOIN qc_inward_logbook ll ON ll.id = t.logbook_id
                   ${b.where().replace(/\bl\./g, 'll.')})::text AS total_trips,
                ROUND(AVG(l.overall_score_pct), 1)::text AS avg_overall_score,
                ROUND(AVG(l.otd_score_pct), 1)::text AS avg_otd_score,
                ROUND(AVG(l.qty_score_pct), 1)::text AS avg_qty_score,
                ROUND(AVG(l.quality_score_pct), 1)::text AS avg_quality_score
           FROM qc_inward_logbook l ${b.where()}`,
        b.params,
      ),
      query<{ v: string }>(`SELECT DISTINCT material_type AS v FROM qc_inward_logbook WHERE material_type <> '' ORDER BY v`),
      query<{ v: string }>(`SELECT DISTINCT quality_status AS v FROM qc_inward_logbook WHERE quality_status <> '' ORDER BY v`),
      query<{ v: string }>(`SELECT DISTINCT month_code AS v FROM qc_inward_logbook WHERE month_code <> '' ORDER BY v DESC LIMIT 36`),
    ]);

    const total = Number(totalRow?.n ?? 0);
    const offset = (q.page - 1) * q.pageSize;
    const limParam = b.push(q.pageSize);
    const offParam = b.push(offset);

    const rows = await query<Record<string, unknown>>(
      `SELECT l.id, l.source_tag, l.source_row_no, l.source_origin, l.material_type,
              l.po_id, l.po_line_id, l.po_no, l.po_date, l.inspection_date,
              l.supplier_id, l.supplier_name, l.customer_name, l.item_id, l.item_code, l.item_name,
              l.po_qty, l.uom_code, l.invoice_no, l.expected_delivery_date, l.total_qty_received_date,
              l.delivery_delay_days, l.otd_score_pct, l.total_received_qty, l.pending_qty, l.pending_qty_pct,
              l.qty_score_pct, l.rejected_rework_qty, l.hold_qty, l.acceptable_qty, l.rejected_ppm,
              l.rejection_pct, l.quality_score_pct, l.overall_score_pct, l.quality_status,
              l.issue_remarks, l.month_code, l.sheet_overall_score_pct, l.sheet_pending_raw,
              l.score_reconciled_diff, l.created_at, l.updated_at,
              COALESCE(tr.trips, '[]'::json) AS trips,
              COALESCE(tr.trip_count, 0)::int AS trip_count
         FROM qc_inward_logbook l
         LEFT JOIN LATERAL (
           SELECT COUNT(*) AS trip_count,
                  json_agg(t ORDER BY t.trip_no ASC) AS trips
             FROM qc_inward_logbook_trips t
            WHERE t.logbook_id = l.id
         ) tr ON TRUE
         ${b.where()}
        ORDER BY COALESCE(l.total_qty_received_date, l.po_date) DESC NULLS LAST, l.id DESC
        LIMIT ${limParam} OFFSET ${offParam}`,
      b.params,
    );

    sendPage(res, rows, total, q.page, q.pageSize, {
      totals: {
        totalRecords: total,
        totalTrips: Number(statsRow?.total_trips ?? 0),
        totalReceivedQty: Number(statsRow?.total_received_qty ?? 0),
        totalAcceptableQty: Number(statsRow?.total_acceptable_qty ?? 0),
        totalRejectedQty: Number(statsRow?.total_rejected_qty ?? 0),
        totalHoldQty: Number(statsRow?.total_hold_qty ?? 0),
        totalPendingQty: Number(statsRow?.total_pending_qty ?? 0),
        avgOverallScore: statsRow?.avg_overall_score != null ? Number(statsRow.avg_overall_score) : null,
        avgOtdScore: statsRow?.avg_otd_score != null ? Number(statsRow.avg_otd_score) : null,
        avgQtyScore: statsRow?.avg_qty_score != null ? Number(statsRow.avg_qty_score) : null,
        avgQualityScore: statsRow?.avg_quality_score != null ? Number(statsRow.avg_quality_score) : null,
      },
      facets: {
        materialTypes: facetsMaterial.map((f) => f.v),
        qualityStatuses: facetsStatus.map((f) => f.v),
        months: facetsMonth.map((f) => f.v),
      },
    });
  }),
);

router.get(
  '/logbook/export',
  requirePermission('qc.view'),
  validateQuery(logbookListSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof logbookListSchema>>(res);
    const b = buildLogbookFilter(q);
    const rows = await query<Record<string, unknown>>(
      `SELECT l.source_tag, l.source_origin, l.material_type, l.po_no, l.po_date, l.inspection_date,
              l.supplier_name, l.customer_name, l.item_code, l.item_name, l.po_qty, l.uom_code,
              l.invoice_no, l.expected_delivery_date, l.total_qty_received_date, l.delivery_delay_days,
              l.otd_score_pct, l.total_received_qty, l.pending_qty, l.pending_qty_pct, l.qty_score_pct,
              l.rejected_rework_qty, l.hold_qty, l.acceptable_qty, l.rejected_ppm, l.rejection_pct,
              l.quality_score_pct, l.overall_score_pct, l.quality_status, l.issue_remarks, l.month_code,
              l.sheet_overall_score_pct
         FROM qc_inward_logbook l ${b.where()}
        ORDER BY COALESCE(l.total_qty_received_date, l.po_date) DESC NULLS LAST, l.id DESC
        LIMIT ${XLSX_TABLE_CAP}`,
      b.params,
    );
    const buf = await tableXlsx({
      title: 'New Inward Material Logbook (QC)',
      sheet: 'Inward Logbook QC',
      filters: [q.materialType, q.qualityStatus, q.monthCode, q.search].filter(Boolean) as string[],
      generatedBy: req.user?.employeeName ?? 'ERP User',
      total: rows.length,
      rows,
      columns: [
        { key: 'source_tag', label: 'Tag', width: 14 },
        { key: 'source_origin', label: 'Source', width: 14 },
        { key: 'material_type', label: 'Material Type', width: 20 },
        { key: 'po_no', label: 'PO No', width: 16 },
        { key: 'po_date', label: 'PO Date', width: 13, type: 'date' },
        { key: 'inspection_date', label: 'Inspection Date', width: 14, type: 'date' },
        { key: 'supplier_name', label: 'Supplier Name', width: 28 },
        { key: 'item_code', label: 'Item Code', width: 18 },
        { key: 'item_name', label: 'Item Name', width: 32 },
        { key: 'po_qty', label: 'Material Qty in PO', width: 16, type: 'qty' },
        { key: 'uom_code', label: 'UOM', width: 9 },
        { key: 'invoice_no', label: 'Invoice No', width: 18 },
        { key: 'expected_delivery_date', label: 'Expected Delivery', width: 15, type: 'date' },
        { key: 'total_qty_received_date', label: 'Last Received Date', width: 15, type: 'date' },
        { key: 'delivery_delay_days', label: 'Delay Days', width: 12, type: 'qty' },
        { key: 'otd_score_pct', label: 'OTD Score %', width: 13, type: 'qty' },
        { key: 'total_received_qty', label: 'Total Received Qty', width: 16, type: 'qty' },
        { key: 'acceptable_qty', label: 'Acceptable Qty', width: 15, type: 'qty' },
        { key: 'rejected_rework_qty', label: 'Rejected / Rework', width: 16, type: 'qty' },
        { key: 'hold_qty', label: 'Hold Qty', width: 12, type: 'qty' },
        { key: 'pending_qty', label: 'Pending Qty', width: 14, type: 'qty' },
        { key: 'pending_qty_pct', label: 'Pending %', width: 12, type: 'qty' },
        { key: 'qty_score_pct', label: 'Qty Score %', width: 13, type: 'qty' },
        { key: 'rejected_ppm', label: 'Rejected PPM', width: 14, type: 'qty' },
        { key: 'rejection_pct', label: 'Rejection %', width: 13, type: 'qty' },
        { key: 'quality_score_pct', label: 'Quality Score %', width: 15, type: 'qty' },
        { key: 'overall_score_pct', label: 'Overall Score %', width: 15, type: 'qty' },
        { key: 'sheet_overall_score_pct', label: 'Original Sheet Score %', width: 18, type: 'qty' },
        { key: 'quality_status', label: 'Quality Status', width: 22 },
        { key: 'issue_remarks', label: 'Issue / Remarks', width: 32 },
        { key: 'month_code', label: 'Month', width: 10 },
      ],
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition(`QC Inward Logbook ${new Date().toISOString().slice(0, 10)}`, 'xlsx'));
    res.send(buf);
  }),
);

router.get(
  '/logbook/:id',
  requirePermission('qc.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const entry = await queryOne<Record<string, unknown>>('SELECT * FROM qc_inward_logbook WHERE id = $1', [id]);
    if (!entry) throw NotFoundError('QC Inward Logbook entry');
    const trips = await query<Record<string, unknown>>(
      'SELECT * FROM qc_inward_logbook_trips WHERE logbook_id = $1 ORDER BY trip_no ASC',
      [id],
    );
    const poBalance = entry.po_line_id
      ? await queryOne<Record<string, unknown>>(
          `SELECT po_qty, gross_received_qty, qc_accepted_qty, qc_rejected_qty, qc_hold_qty,
                  qc_pending_qty, pending_grn_qty, replacement_received_qty
             FROM v_po_line_balance WHERE po_line_id = $1`,
          [entry.po_line_id],
        )
      : null;
    sendOk(res, { entry, trips, poBalance });
  }),
);

router.post(
  '/logbook/sync-sheet',
  requireAnyPermission('qc.approve', 'qc.adjust', 'sync.admin'),
  asyncHandler(async (_req, res) => {
    const result = await importHistoricalQcSheets();
    sendOk(res, {
      ...result,
      message: `Synchronized historical Google Sheet: Logbook (+${result.logbookInserted} rows, +${result.logbookTripsInserted} trips), FMS (+${result.fmsInserted} rows).`,
    });
  }),
);

/* ═══════════════════════════════════════════════════════════════════════════
 * PART 3 — INWARD MATERIAL FMS (11-STEP WORKFLOW)
 * ═══════════════════════════════════════════════════════════════════════════ */

const fmsListSchema = listQuerySchema.extend({
  status: z.enum(['ALL', 'PENDING', 'IN_PROGRESS', 'HOLD', 'REJECTED', 'COMPLETED', 'OVERDUE']).optional(),
  pendingWithRole: z.enum(['ALL', 'STORE', 'QC', 'QUALITY_MANAGER', 'PURCHASE', 'ACCOUNTS', 'COMPLETED']).optional(),
  materialType: z.string().trim().max(120).optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

function buildFmsFilter(q: z.infer<typeof fmsListSchema>): SqlBuilder {
  const b = new SqlBuilder();
  if (q.status === 'OVERDUE') {
    b.addRaw("f.overall_status NOT IN ('COMPLETED') AND f.sla_due_at IS NOT NULL AND f.sla_due_at < now()");
  } else if (q.status === 'PENDING') {
    b.addRaw("f.overall_status IN ('PENDING', 'IN_PROGRESS')");
  } else if (q.status && q.status !== 'ALL') {
    b.add('f.overall_status = ?', q.status);
  }
  if (q.pendingWithRole && q.pendingWithRole !== 'ALL') {
    b.add('f.pending_with_role = ?', q.pendingWithRole);
  }
  if (q.materialType && q.materialType !== 'ALL') {
    b.add('f.material_type = ?', q.materialType);
  }
  if (q.dateFrom) b.add('f.grn_date >= ?::date', q.dateFrom);
  if (q.dateTo) b.add('f.grn_date <= ?::date', q.dateTo);
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(f.grn_no) LIKE ${p} OR lower(f.po_no) LIKE ${p} OR lower(f.item_code) LIKE ${p} ` +
      `OR lower(f.item_name) LIKE ${p} OR lower(f.supplier_name) LIKE ${p} OR lower(f.bill_no) LIKE ${p})`,
    );
  }
  return b;
}

function canActOnFmsStep(req: Request, stepNo: number): boolean {
  if (req.user?.roles?.includes('SUPER_ADMIN')) return true;
  if (stepNo === 1 || stepNo === 2 || stepNo === 10) {
    return hasPermission(req, 'grn.create') || hasPermission(req, 'grn.approve') || hasPermission(req, 'qc.inspect');
  }
  if (stepNo === 3 || stepNo === 4 || stepNo === 5 || stepNo === 7 || stepNo === 11) {
    return hasPermission(req, 'qc.inspect') || hasPermission(req, 'qc.approve') || hasPermission(req, 'qc.adjust');
  }
  if (stepNo === 6) {
    return hasPermission(req, 'qc.inspect') || hasPermission(req, 'qc.approve') || hasPermission(req, 'qc.adjust');
  }
  if (stepNo === 8) {
    return hasPermission(req, 'po.create') || hasPermission(req, 'po.edit') || hasPermission(req, 'po.approve');
  }
  if (stepNo === 9) {
    return hasPermission(req, 'po.edit') || hasPermission(req, 'po.approve') || hasPermission(req, 'grn.approve') || hasPermission(req, 'qc.approve');
  }
  return false;
}

router.get(
  '/fms',
  requirePermission('qc.view'),
  validateQuery(fmsListSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof fmsListSchema>>(res);
    const b = buildFmsFilter(q);
    const retentionDays = await getRetentionDays();

    const [totalRow, summaryRow, deptRows] = await Promise.all([
      queryOne<{ n: string }>(`SELECT COUNT(*)::int AS n FROM inward_material_fms f ${b.where()}`, b.params),
      queryOne<{
        pending_count: string; hold_count: string; rejected_count: string;
        completed_count: string; overdue_count: string; total_all: string;
      }>(
        `SELECT COUNT(*)::int AS total_all,
                COUNT(*) FILTER (WHERE overall_status IN ('PENDING', 'IN_PROGRESS'))::int AS pending_count,
                COUNT(*) FILTER (WHERE overall_status = 'HOLD')::int AS hold_count,
                COUNT(*) FILTER (WHERE overall_status = 'REJECTED')::int AS rejected_count,
                COUNT(*) FILTER (WHERE overall_status = 'COMPLETED')::int AS completed_count,
                COUNT(*) FILTER (WHERE overall_status NOT IN ('COMPLETED') AND sla_due_at IS NOT NULL AND sla_due_at < now())::int AS overdue_count
           FROM inward_material_fms`,
      ),
      query<{ pending_with_role: string; n: string }>(
        `SELECT pending_with_role, COUNT(*)::int AS n
           FROM inward_material_fms
          WHERE overall_status <> 'COMPLETED'
          GROUP BY pending_with_role`,
      ),
    ]);

    const total = Number(totalRow?.n ?? 0);
    const offset = (q.page - 1) * q.pageSize;
    const limParam = b.push(q.pageSize);
    const offParam = b.push(offset);

    const rows = await query<Record<string, unknown>>(
      `SELECT f.id, f.source_sno, f.source_origin, f.month_label, f.week_label, f.material_type,
              f.grn_id, f.grn_line_id, f.qc_inspection_id, f.po_id, f.po_line_id,
              f.grn_no, f.grn_date, f.supplier_id, f.supplier_name, f.bill_no, f.bill_date,
              f.item_id, f.item_code, f.item_name, f.po_no, f.po_date, f.main_group,
              f.order_qty, f.uom_code, f.base_qty, f.rate, f.received_qty,
              f.tc_availability, f.sample_submitted_at, f.step2_status,
              f.tc_verification_status, f.qc_inspected_at, f.qc_result,
              f.qc_accepted_qty, f.qc_rejected_qty, f.qc_hold_qty,
              f.abnormality_status, f.deviation_status, f.erp_final_status, f.erp_final_updated_at,
              f.vehicle_status, f.vehicle_no, f.return_invoice_no, f.invoice_shared_to_store_status,
              f.return_dispatch_status, f.returned_qty, f.sample_retention_date,
              f.actual_disposal_date, f.disposal_status,
              f.current_step, f.pending_with_role, f.overall_status, f.sla_due_at,
              f.created_at, f.updated_at,
              COALESCE(qi.status, '') AS live_qc_status,
              (f.overall_status <> 'COMPLETED' AND f.sla_due_at IS NOT NULL AND f.sla_due_at < now()) AS is_overdue
         FROM inward_material_fms f
         LEFT JOIN qc_inspections qi ON qi.id = f.qc_inspection_id
         ${b.where()}
        ORDER BY f.grn_date DESC NULLS LAST, f.id DESC
        LIMIT ${limParam} OFFSET ${offParam}`,
      b.params,
    );

    sendPage(res, rows, total, q.page, q.pageSize, {
      summary: {
        totalAll: Number(summaryRow?.total_all ?? 0),
        pendingCount: Number(summaryRow?.pending_count ?? 0),
        holdCount: Number(summaryRow?.hold_count ?? 0),
        rejectedCount: Number(summaryRow?.rejected_count ?? 0),
        completedCount: Number(summaryRow?.completed_count ?? 0),
        overdueCount: Number(summaryRow?.overdue_count ?? 0),
        byDepartment: Object.fromEntries(deptRows.map((d) => [d.pending_with_role, Number(d.n)])),
        retentionDays,
      },
    });
  }),
);

router.get(
  '/fms/export',
  requirePermission('qc.view'),
  validateQuery(fmsListSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof fmsListSchema>>(res);
    const b = buildFmsFilter(q);
    const rows = await query<Record<string, unknown>>(
      `SELECT f.grn_no, f.grn_date, f.po_no, f.po_date, f.supplier_name, f.item_code, f.item_name,
              f.material_type, f.order_qty, f.uom_code, f.received_qty, f.tc_availability,
              f.tc_verification_status, f.qc_result, f.qc_accepted_qty, f.qc_rejected_qty, f.qc_hold_qty,
              f.abnormality_desc, f.deviation_status, f.erp_final_status, f.vehicle_status, f.vehicle_no,
              f.return_invoice_no, f.return_dispatch_status, f.sample_retention_date, f.actual_disposal_date,
              f.current_step, f.pending_with_role, f.overall_status
         FROM inward_material_fms f ${b.where()}
        ORDER BY f.grn_date DESC NULLS LAST, f.id DESC
        LIMIT ${XLSX_TABLE_CAP}`,
      b.params,
    );
    const buf = await tableXlsx({
      title: 'Inward Material FMS Register',
      sheet: 'Inward Material FMS',
      filters: [q.status, q.pendingWithRole, q.materialType, q.search].filter(Boolean) as string[],
      generatedBy: req.user?.employeeName ?? 'ERP User',
      total: rows.length,
      rows,
      columns: [
        { key: 'grn_no', label: 'GRN No', width: 16 },
        { key: 'grn_date', label: 'GRN Date', width: 13, type: 'date' },
        { key: 'po_no', label: 'PO No', width: 16 },
        { key: 'supplier_name', label: 'Supplier', width: 28 },
        { key: 'item_code', label: 'Item Code', width: 18 },
        { key: 'item_name', label: 'Item Name', width: 32 },
        { key: 'material_type', label: 'Material Type', width: 18 },
        { key: 'order_qty', label: 'Order Qty', width: 13, type: 'qty' },
        { key: 'received_qty', label: 'Received Qty', width: 13, type: 'qty' },
        { key: 'uom_code', label: 'UOM', width: 8 },
        { key: 'tc_availability', label: 'TC Available', width: 15 },
        { key: 'tc_verification_status', label: 'TC Verif', width: 15 },
        { key: 'qc_result', label: 'QC Result', width: 14 },
        { key: 'qc_accepted_qty', label: 'QC Accepted', width: 13, type: 'qty' },
        { key: 'qc_rejected_qty', label: 'QC Rejected', width: 13, type: 'qty' },
        { key: 'qc_hold_qty', label: 'QC Hold', width: 12, type: 'qty' },
        { key: 'deviation_status', label: 'Deviation', width: 15 },
        { key: 'erp_final_status', label: 'Final ERP Decision', width: 16 },
        { key: 'vehicle_no', label: 'Vehicle No', width: 15 },
        { key: 'return_invoice_no', label: 'Return Invoice', width: 18 },
        { key: 'return_dispatch_status', label: 'Return Dispatch', width: 16 },
        { key: 'sample_retention_date', label: 'Retention Date', width: 14, type: 'date' },
        { key: 'actual_disposal_date', label: 'Disposal Date', width: 14, type: 'date' },
        { key: 'current_step', label: 'Step', width: 8, type: 'qty' },
        { key: 'pending_with_role', label: 'Pending With', width: 16 },
        { key: 'overall_status', label: 'Status', width: 14 },
      ],
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition(`Inward Material FMS ${new Date().toISOString().slice(0, 10)}`, 'xlsx'));
    res.send(buf);
  }),
);

router.put(
  '/fms/config',
  requireAnyPermission('qc.approve', 'qc.adjust', 'system.admin'),
  validateBody(z.object({ sampleRetentionDays: z.coerce.number().int().min(1).max(3650) })),
  asyncHandler(async (req, res) => {
    const { sampleRetentionDays } = req.body as { sampleRetentionDays: number };
    await query(
      `INSERT INTO app_settings (key, value, description, updated_at)
       VALUES ('qc.fms.sample_retention_days', $1, 'QC Sample retention period in days before disposal.', now())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`,
      [JSON.stringify(String(sampleRetentionDays))],
    );
    sendOk(res, { sampleRetentionDays, message: `Sample retention period updated to ${sampleRetentionDays} days.` });
  }),
);

router.get(
  '/fms/:id',
  requirePermission('qc.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const record = await queryOne<Record<string, unknown>>('SELECT * FROM inward_material_fms WHERE id = $1', [id]);
    if (!record) throw NotFoundError('Inward Material FMS record');
    const history = await query<Record<string, unknown>>(
      'SELECT * FROM inward_fms_history WHERE fms_id = $1 ORDER BY id DESC',
      [id],
    );
    const allowedSteps: Record<number, boolean> = {};
    for (let s = 1; s <= 11; s += 1) allowedSteps[s] = canActOnFmsStep(req, s);
    sendOk(res, { record, history, allowedSteps });
  }),
);

const stepBodySchema = z.object({
  notApplicable: z.boolean().optional().default(false),
  tcAvailability: z.string().trim().max(60).optional(),
  sampleSubmittedByName: z.string().trim().max(120).optional(),
  sampleReceivedByQcName: z.string().trim().max(120).optional(),
  tcReceivedSeparatelyAt: z.string().trim().max(60).optional(),
  tcVerificationStatus: z.enum(['ACCEPTED', 'REJECTED', 'NOT_APPLICABLE']).optional(),
  tcAbnormalityDesc: z.string().trim().max(500).optional(),
  inspectionReportUrl: z.string().trim().max(500).optional(),
  qcResult: z.enum(['ACCEPTED', 'REJECTED', 'HOLD', 'NOT_APPLICABLE']).optional(),
  acceptedQty: z.coerce.number().min(0).optional(),
  rejectedQty: z.coerce.number().min(0).optional(),
  abnormalityDesc: z.string().trim().max(1000).optional(),
  deviationStatus: z.enum(['NOT_APPLICABLE', 'SUBMITTED', 'APPROVED', 'REJECTED']).optional(),
  deviationRejectReason: z.string().trim().max(500).optional(),
  deviationDocUrl: z.string().trim().max(500).optional(),
  erpFinalStatus: z.enum(['ACCEPT', 'HOLD', 'REJECT']).optional(),
  vehicleStatus: z.enum(['PENDING', 'ARRANGED', 'NOT_APPLICABLE']).optional(),
  vehicleNo: z.string().trim().max(80).optional(),
  vehicleExpectedArrivalAt: z.string().trim().max(60).optional(),
  returnInvoiceNo: z.string().trim().max(100).optional(),
  returnInvoiceAt: z.string().trim().max(60).optional(),
  invoiceSharedToStoreStatus: z.enum(['PENDING', 'SHARED', 'NOT_APPLICABLE']).optional(),
  returnDispatchStatus: z.enum(['PENDING', 'RETURNED', 'NOT_APPLICABLE']).optional(),
  returnedQty: z.coerce.number().min(0).optional(),
  returnChallanNo: z.string().trim().max(100).optional(),
  sampleRetentionDate: z.string().trim().max(20).optional(),
  actualDisposalDate: z.string().trim().max(20).optional(),
  disposalStatus: z.enum(['PENDING', 'RETAINED', 'DISPOSED', 'NOT_APPLICABLE']).optional(),
  disposalRemarks: z.string().trim().max(500).optional(),
  remarks: z.string().trim().max(500).optional(),
});

router.post(
  '/fms/:id/step/:stepNo',
  requireAnyPermission('qc.inspect', 'qc.approve', 'qc.adjust', 'grn.create', 'grn.approve', 'po.edit', 'po.approve'),
  validateBody(stepBodySchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const stepNo = Number(req.params.stepNo);
    if (!Number.isInteger(stepNo) || stepNo < 1 || stepNo > 11) {
      throw BusinessRuleError('Step number must be between 1 and 11.');
    }
    if (!canActOnFmsStep(req, stepNo)) {
      throw AuthorizationError(`You do not have permission to complete Step ${stepNo} of Inward Material FMS.`);
    }
    const body = req.body as z.infer<typeof stepBodySchema>;

    const updated = await withTransaction(async (tx) => {
      const fms = await txQueryOne<Record<string, unknown>>(
        tx, 'SELECT * FROM inward_material_fms WHERE id = $1 FOR UPDATE', [id],
      );
      if (!fms) throw NotFoundError('Inward Material FMS record');

      const retentionDays = Number(fms.retention_days ?? (await getRetentionDays(tx)));
      const patch: Record<string, unknown> = {};
      let slaHours: number | null = null;

      if (stepNo === 1) {
        patch.tc_availability = body.tcAvailability || String(fms.tc_availability || 'RECEIVED');
        patch.step1_completed_at = new Date().toISOString();
        patch.step1_by = req.user!.id;
        slaHours = 2;
      } else if (stepNo === 2) {
        patch.step2_status = body.notApplicable ? 'NOT_APPLICABLE' : 'COMPLETED';
        patch.sample_submitted_at = new Date().toISOString();
        patch.sample_submitted_by_id = req.user!.id;
        patch.sample_submitted_by_name = body.sampleSubmittedByName || req.user!.employeeName;
        patch.sample_received_by_qc_name = body.sampleReceivedByQcName || '';
        slaHours = 2;
      } else if (stepNo === 3) {
        patch.tc_verification_status = body.notApplicable ? 'NOT_APPLICABLE' : (body.tcVerificationStatus ?? 'ACCEPTED');
        if (body.tcReceivedSeparatelyAt) patch.tc_received_separately_at = new Date(body.tcReceivedSeparatelyAt).toISOString();
        patch.tc_abnormality_desc = body.tcAbnormalityDesc ?? String(fms.tc_abnormality_desc ?? '');
        patch.step3_completed_at = new Date().toISOString();
        patch.step3_by = req.user!.id;
        slaHours = 3;
      } else if (stepNo === 4) {
        const recQty = Number(fms.received_qty || 0);
        const qcRes = body.notApplicable ? 'NOT_APPLICABLE' : (body.qcResult ?? 'ACCEPTED');
        let acc = body.acceptedQty ?? (qcRes === 'ACCEPTED' ? recQty : 0);
        let rej = body.rejectedQty ?? (qcRes === 'REJECTED' ? recQty : Math.max(0, recQty - acc));
        let hld = 0;
        if (qcRes === 'HOLD') { acc = 0; rej = 0; hld = recQty; }
        patch.qc_inspected_at = new Date().toISOString();
        patch.inspection_report_url = body.inspectionReportUrl ?? String(fms.inspection_report_url ?? '');
        patch.qc_result = qcRes;
        patch.qc_accepted_qty = acc;
        patch.qc_rejected_qty = rej;
        patch.qc_hold_qty = hld;
        patch.step4_by = req.user!.id;
        slaHours = 2;
      } else if (stepNo === 5) {
        patch.abnormality_status = body.notApplicable ? 'NOT_APPLICABLE' : (body.abnormalityDesc ? 'RECORDED' : 'NOT_APPLICABLE');
        patch.abnormality_desc = body.abnormalityDesc ?? '';
        patch.abnormality_recorded_at = new Date().toISOString();
        patch.abnormality_by = req.user!.id;
        slaHours = 2;
      } else if (stepNo === 6) {
        const dev = body.notApplicable ? 'NOT_APPLICABLE' : (body.deviationStatus ?? 'SUBMITTED');
        patch.deviation_status = dev;
        if (dev === 'SUBMITTED') patch.deviation_submitted_at = new Date().toISOString();
        if (dev === 'APPROVED' || dev === 'REJECTED') {
          patch.deviation_decided_at = new Date().toISOString();
          patch.deviation_decided_by = req.user!.id;
        }
        patch.deviation_reject_reason = body.deviationRejectReason ?? '';
        patch.deviation_doc_url = body.deviationDocUrl ?? String(fms.deviation_doc_url ?? '');
        slaHours = dev === 'SUBMITTED' ? 2 : 0.25;
      } else if (stepNo === 7) {
        const decision = body.erpFinalStatus ?? 'ACCEPT';
        const recQty = Number(fms.received_qty || 0);
        let acc = body.acceptedQty ?? (decision === 'ACCEPT' ? recQty : 0);
        let rej = body.rejectedQty ?? (decision === 'REJECT' ? recQty : (decision === 'ACCEPT' ? Math.max(0, recQty - acc) : 0));
        const hld = decision === 'HOLD' ? Math.max(0, recQty - acc - rej) : 0;
        const todayIso = toDateOnly(new Date());

        patch.erp_final_status = decision;
        patch.erp_final_updated_at = new Date().toISOString();
        patch.erp_final_by = req.user!.id;
        patch.erp_final_by_name = req.user!.employeeName;
        patch.qc_result = decision === 'ACCEPT' ? 'ACCEPTED' : decision === 'REJECT' ? 'REJECTED' : 'HOLD';
        patch.qc_accepted_qty = acc;
        patch.qc_rejected_qty = rej;
        patch.qc_hold_qty = hld;
        if (String(fms.step2_status) === 'PENDING') patch.step2_status = 'COMPLETED';
        if (String(fms.tc_verification_status) === 'PENDING') patch.tc_verification_status = 'NOT_APPLICABLE';
        if (String(fms.abnormality_status) === 'PENDING') patch.abnormality_status = 'NOT_APPLICABLE';
        if (String(fms.deviation_status) === 'PENDING') patch.deviation_status = 'NOT_APPLICABLE';
        if (decision === 'REJECT') {
          patch.vehicle_status = String(fms.vehicle_status) === 'NOT_APPLICABLE' ? 'PENDING' : fms.vehicle_status;
          patch.invoice_shared_to_store_status = String(fms.invoice_shared_to_store_status) === 'NOT_APPLICABLE' ? 'PENDING' : fms.invoice_shared_to_store_status;
          patch.return_dispatch_status = String(fms.return_dispatch_status) === 'NOT_APPLICABLE' ? 'PENDING' : fms.return_dispatch_status;
          slaHours = 24;
        }
        patch.sample_retention_date = fms.sample_retention_date ?? addDaysIso(todayIso, retentionDays);
        if (String(fms.disposal_status) === 'NOT_APPLICABLE') patch.disposal_status = 'PENDING';

        // Reflect Step 07 Final Decision directly in QC Inspection, Usable Stock, Pending PO, and Logbook!
        if (fms.qc_inspection_id) {
          const qi = await txQueryOne<{
            id: number; grn_id: number; grn_line_id: number | null; status: string;
            grn_no: string; item_code: string;
          }>(
            tx,
            'SELECT id, grn_id, grn_line_id, status, grn_no, item_code FROM qc_inspections WHERE id = $1 FOR UPDATE',
            [fms.qc_inspection_id],
          );
          if (qi && qi.status !== 'CANCELLED' && qi.grn_line_id) {
            const targetStatus = decision === 'HOLD'
              ? 'ON_HOLD'
              : decision === 'REJECT'
                ? 'QC_FAILED'
                : (rej > 0 || String(fms.deviation_status) === 'APPROVED' ? 'ACCEPTED_WITH_DEVIATION' : 'QC_PASSED');
            const isFinal = targetStatus !== 'ON_HOLD';
            await tx.query(
              `UPDATE qc_inspections
                  SET status = $2, accepted_qty = $3, rejected_qty = $4, hold_qty = $5,
                      inspector_id = $6, inspector_name = $7, inspection_date = now(),
                      abnormality_notes = COALESCE(NULLIF($8, ''), abnormality_notes),
                      inspection_report_url = COALESCE(NULLIF($9, ''), inspection_report_url),
                      updated_at = now()
                WHERE id = $1`,
              [
                qi.id, targetStatus, toQty(acc), toQty(rej), toQty(hld),
                req.user!.id, req.user!.employeeName,
                String(fms.abnormality_desc ?? ''), String(fms.inspection_report_url ?? ''),
              ],
            );
            await tx.query(
              `UPDATE grn_lines SET accepted_qty = $2, rejected_qty = $3, updated_at = now() WHERE id = $1`,
              [qi.grn_line_id, isFinal ? toQty(acc) : null, isFinal ? toQty(rej) : null],
            );

            // Release or adjust usable stock cleanly using single ledger engine
            const grn = await txQueryOne<{ grn_no: string; grn_date: string; supplier_id: number | null }>(
              tx, 'SELECT grn_no, grn_date, supplier_id FROM grn_headers WHERE id = $1', [qi.grn_id],
            );
            const grnLine = await txQueryOne<{
              id: number; line_no: number; item_id: number; po_line_id: number | null; grn_qty: string;
              uom_id: number | null; batch_no: string; receipt_location: string;
            }>(
              tx, 'SELECT id, line_no, item_id, po_line_id, grn_qty, uom_id, batch_no, receipt_location FROM grn_lines WHERE id = $1',
              [qi.grn_line_id],
            );
            if (grn && grnLine) {
              const newUsable = decision === 'ACCEPT' ? toQty(acc) : toQty(0);
              const inStock = (await stockReceivedByGrnLine(tx, qi.grn_id)).get(Number(grnLine.id)) ?? '0';
              const delta = dec(newUsable).minus(dec(inStock));
              if (!delta.isZero()) {
                const lineForStock: GrnLineForStock = {
                  id: grnLine.id, item_id: grnLine.item_id, po_line_id: grnLine.po_line_id,
                  grn_qty: grnLine.grn_qty, accepted_qty: newUsable, uom_id: grnLine.uom_id,
                  batch_no: grnLine.batch_no ?? '', receipt_location: grnLine.receipt_location ?? '',
                };
                const lot = await txQueryOne<{ mln_no: string }>(tx, 'SELECT mln_no FROM grn_line_mlns WHERE grn_line_id = $1', [grnLine.id]);
                const ctx = { grnId: qi.grn_id, grnNo: grn.grn_no, grnDate: toDateOnly(grn.grn_date), supplierId: grn.supplier_id, userId: req.user!.id };
                if (lot?.mln_no) {
                  await adjustGrnLineStock(tx, lineForStock, toQty(delta), ctx);
                } else if (dec(delta).greaterThan(0)) {
                  await inwardGrnLine(tx, lineForStock, { ...ctx, srNo: grnLine.line_no });
                }
              }
              await refreshGrnQcStatus(tx, qi.grn_id);
              if (grnLine.po_line_id) {
                const pol = await txQueryOne<{ po_id: number }>(tx, 'SELECT po_id FROM purchase_order_lines WHERE id = $1', [grnLine.po_line_id]);
                if (pol) {
                  await recomputePoStatus(tx, pol.po_id);
                  await recomputePoClosure(tx, pol.po_id, req.user!.id);
                }
              }
            }
          }
        }
      } else if (stepNo === 8) {
        patch.vehicle_status = body.notApplicable ? 'NOT_APPLICABLE' : (body.vehicleStatus ?? 'ARRANGED');
        patch.vehicle_no = body.vehicleNo ?? '';
        if (body.vehicleExpectedArrivalAt) patch.vehicle_expected_arrival_at = new Date(body.vehicleExpectedArrivalAt).toISOString();
        patch.step8_by = req.user!.id;
        patch.step8_updated_at = new Date().toISOString();
        slaHours = 2;
      } else if (stepNo === 9) {
        patch.return_invoice_no = body.returnInvoiceNo ?? '';
        patch.return_invoice_at = body.returnInvoiceAt ? new Date(body.returnInvoiceAt).toISOString() : new Date().toISOString();
        patch.invoice_shared_to_store_status = body.notApplicable ? 'NOT_APPLICABLE' : (body.invoiceSharedToStoreStatus ?? 'SHARED');
        patch.invoice_shared_at = new Date().toISOString();
        patch.step9_by = req.user!.id;
        slaHours = 24;
      } else if (stepNo === 10) {
        patch.material_returned_at = new Date().toISOString();
        patch.return_dispatch_status = body.notApplicable ? 'NOT_APPLICABLE' : (body.returnDispatchStatus ?? 'RETURNED');
        patch.returned_qty = body.returnedQty ?? Number(fms.qc_rejected_qty || 0);
        patch.return_challan_no = body.returnChallanNo ?? '';
        patch.step10_by = req.user!.id;
      } else if (stepNo === 11) {
        const dStat = body.notApplicable ? 'NOT_APPLICABLE' : (body.disposalStatus ?? (body.actualDisposalDate ? 'DISPOSED' : 'RETAINED'));
        patch.disposal_status = dStat;
        if (body.sampleRetentionDate) patch.sample_retention_date = body.sampleRetentionDate;
        if (body.actualDisposalDate) patch.actual_disposal_date = body.actualDisposalDate;
        patch.disposal_remarks = body.disposalRemarks ?? '';
        patch.step11_by = req.user!.id;
      }

      const merged = { ...fms, ...patch };
      const wf = computeFmsWorkflowState({
        step2_status: String(merged.step2_status),
        tc_verification_status: String(merged.tc_verification_status),
        qc_result: String(merged.qc_result),
        abnormality_status: String(merged.abnormality_status),
        deviation_status: String(merged.deviation_status),
        erp_final_status: String(merged.erp_final_status),
        vehicle_status: String(merged.vehicle_status),
        invoice_shared_to_store_status: String(merged.invoice_shared_to_store_status),
        return_dispatch_status: String(merged.return_dispatch_status),
        disposal_status: String(merged.disposal_status),
      });

      patch.current_step = wf.currentStep;
      patch.pending_with_role = wf.pendingWithRole;
      patch.overall_status = wf.overallStatus;
      patch.sla_due_at = slaHours != null && wf.overallStatus !== 'COMPLETED'
        ? new Date(Date.now() + slaHours * 3_600_000).toISOString()
        : (wf.overallStatus === 'COMPLETED' ? null : fms.sla_due_at);
      patch.updated_at = new Date().toISOString();

      const keys = Object.keys(patch);
      const sets = keys.map((k, idx) => `${k} = $${idx + 2}`);
      const next = await txQueryOne<Record<string, unknown>>(
        tx,
        `UPDATE inward_material_fms SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
        [id, ...keys.map((k) => patch[k])],
      );

      await tx.query(
        `INSERT INTO inward_fms_history (fms_id, step_no, action, actor_user_id, actor_name, actor_role, before_json, after_json, remarks)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id, stepNo, body.notApplicable ? 'MARKED_NOT_APPLICABLE' : 'STEP_COMPLETED',
          req.user!.id, req.user!.employeeName, String(fms.pending_with_role ?? ''),
          JSON.stringify({ current_step: fms.current_step, overall_status: fms.overall_status }),
          JSON.stringify({ current_step: wf.currentStep, overall_status: wf.overallStatus }),
          body.remarks || '',
        ],
      );

      if (stepNo === 7 && fms.qc_inspection_id) {
        await syncQcDecisionToLogbookAndFms(tx, Number(fms.qc_inspection_id), {
          id: req.user!.id, employeeName: req.user!.employeeName,
        });
      }

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'UPDATE',
        entity: 'inward_material_fms',
        entityId: id,
        entityLabel: `${fms.grn_no} - ${fms.item_code} (Step ${stepNo})`,
        before: { currentStep: fms.current_step, overallStatus: fms.overall_status },
        after: { currentStep: wf.currentStep, overallStatus: wf.overallStatus, erpFinalStatus: merged.erp_final_status },
        message: `Completed Inward Material FMS Step ${stepNo} for GRN ${fms.grn_no} (${fms.item_code}).`,
      });

      return next;
    });

    sendOk(res, { record: updated, message: `Step ${stepNo} updated successfully.` });
  }),
);

export default router;
