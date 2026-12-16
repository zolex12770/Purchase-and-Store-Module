/**
 * Automated Purchase Follow-Ups routes:
 *   GET  /api/v1/purchase-followups
 *   GET  /api/v1/purchase-followups/export
 *   GET  /api/v1/purchase-followups/alerts
 *   POST /api/v1/purchase-followups/alerts/acknowledge
 *   GET  /api/v1/purchase-followups/sync/status
 *   POST /api/v1/purchase-followups/sync/run
 *   GET  /api/v1/purchase-followups/:poLineId
 *   POST /api/v1/purchase-followups/:poLineId/revise-target
 *   POST /api/v1/purchase-followups/:poLineId/record
 *   POST /api/v1/purchase-followups/:poLineId/acknowledge
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { query } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateBody, validateQuery, parsedQuery,
  csvArray, csvIdArray, attachmentDisposition, kolkataToday,
} from '../../core/http.js';
import { ValidationError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { audit, actorFrom } from '../../core/audit.js';
import { loadCompanySettings } from '../../domain/company.js';
import { containsText, fyFilter } from '../../domain/list-filters.js';
import { registerXlsx, registerCsv } from '../reports/export.js';
import type { ReportColumn, ReportDef } from '../reports/types.js';
import {
  FOLLOWUP_STATUSES,
  listFollowUps,
  getFollowUpDetail,
  reviseTargetDate,
  recordFollowUp,
  getAlertsForUser,
  acknowledgeAlert,
  acknowledgeAlertsBatch,
} from './service.js';
import { runFollowUpSheetSync, kickFollowUpSync } from './sync.js';

const router = Router();
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD date format.');

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  search: z.string().trim().max(200).optional(),
  poNo: containsText,
  itemCode: containsText,
  itemName: containsText,
  supplierId: csvIdArray,
  departmentId: csvIdArray,
  uomId: csvIdArray,
  fy: fyFilter,
  poStatus: csvArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  status: z.enum(['ALL', 'ALERTS', 'PENDING', ...FOLLOWUP_STATUSES] as [string, ...string[]]).default('ALL'),
  pendingOnly: z.enum(['true', 'false']).optional(),
  sortBy: z.enum(['urgency', 'poDate', 'poNo', 'supplier', 'itemCode', 'targetDate', 'daysRemaining', 'pendingQty']).default('urgency'),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
});

function lineIdFromReq(req: Request): number {
  const n = Number(req.params.poLineId);
  if (!Number.isInteger(n) || n <= 0) {
    throw ValidationError('Invalid PO line ID.', [{ field: 'poLineId', message: 'Must be a positive integer.' }]);
  }
  return n;
}

const EXPORT_COLUMNS: ReportColumn[] = [
  { key: 'sr_no', label: 'Sr. No.', type: 'int' },
  { key: 'po_no', label: 'PO Number', type: 'code' },
  { key: 'po_date', label: 'PO Date', type: 'date' },
  { key: 'supplier_name', label: 'Supplier Name', type: 'text' },
  { key: 'item_code', label: 'Item Code', type: 'code' },
  { key: 'item_name', label: 'Item Name', type: 'text' },
  { key: 'uom_code', label: 'UOM', type: 'uom' },
  { key: 'po_qty', label: 'PO Quantity', type: 'qty', total: true },
  { key: 'received_qty', label: 'Received Quantity', type: 'qty', total: true },
  { key: 'pending_qty', label: 'Pending to Receive Quantity', type: 'qty', total: true },
  { key: 'lead_time_days', label: 'Supplier Lead Time (Days)', type: 'int' },
  { key: 'original_expected_date', label: 'Original Expected Delivery Date', type: 'date' },
  { key: 'current_target_date', label: 'Current Target Delivery Date', type: 'date' },
  { key: 'days_remaining', label: 'Days Remaining', type: 'days' },
  { key: 'followup_status_label', label: 'Follow-up Status', type: 'text' },
  { key: 'last_followup_date', label: 'Last Follow-up Date', type: 'date' },
  { key: 'next_followup_date', label: 'Next Follow-up Date', type: 'date' },
  { key: 'last_supplier_response', label: 'Supplier Response', type: 'text' },
  { key: 'last_remarks', label: 'Follow-up Remarks', type: 'text' },
  { key: 'followup_owner_name', label: 'Follow-up Owner', type: 'text' },
];

router.get(
  '/',
  requirePermission('po.view'),
  validateQuery(listQuerySchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof listQuerySchema>>(res);
    const result = await listFollowUps(q as never, req.user?.id ?? null, false);
    sendPage(res, result.rows, result.total, q.page, q.pageSize, { summary: result.summary });
  }),
);

router.get(
  '/export',
  requireAnyPermission('po.view', 'po.export'),
  validateQuery(listQuerySchema.extend({ format: z.enum(['xlsx', 'csv']).default('xlsx') })),
  asyncHandler(async (req, res: Response) => {
    const q = parsedQuery<z.infer<typeof listQuerySchema> & { format: 'xlsx' | 'csv' }>(res);
    const result = await listFollowUps(q as never, req.user?.id ?? null, true);
    const today = kolkataToday();
    const rows = result.rows.map((r, i) => ({
      ...r,
      sr_no: i + 1,
    }));
    const def: ReportDef = {
      key: 'purchase-followups',
      group: 'purchase',
      title: 'Purchase Follow-ups Register',
      description: 'Supplier delivery follow-up schedule, lead times, target date revisions and follow-up history.',
      source: 'PO lines, Supplier/Item Lead Time, Follow Up sync',
      view: ['po.view'],
      exportRights: ['po.export'],
      search: [],
      searchHint: '',
      columns: EXPORT_COLUMNS,
      orderBy: '',
      emptyNote: 'No purchase follow-up records match these filters.',
      base: () => '',
    };
    const ctx = {
      def,
      rows,
      total: rows.length,
      totals: {},
      notes: [
        'Original Expected Delivery Date is preserved permanently; Target Delivery Date reflects supplier commitments and revisions.',
        'Automatic follow-up reminder triggers ~4 days before Current Target Delivery Date expires.',
      ],
      filters: [`As of ${today}`],
      company: await loadCompanySettings(),
      generatedBy: req.user?.employeeName ?? '',
      now: new Date(),
    };
    if (q.format === 'csv') {
      const csv = registerCsv(ctx);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', attachmentDisposition(`purchase-followups-${today}`, 'csv'));
      res.send(csv);
      return;
    }
    const buf = await registerXlsx(ctx);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition(`purchase-followups-${today}`, 'xlsx'));
    res.send(buf);
  }),
);

router.get(
  '/alerts',
  requirePermission('po.view'),
  asyncHandler(async (req, res) => {
    const result = await getAlertsForUser(req.user!.id);
    sendOk(res, result);
  }),
);

router.post(
  '/alerts/acknowledge',
  requirePermission('po.view'),
  validateBody(z.object({ poLineIds: z.array(z.number().int().positive()).optional() })),
  asyncHandler(async (req, res) => {
    const body = req.body as { poLineIds?: number[] };
    const count = await acknowledgeAlertsBatch(req.user!.id, body.poLineIds);
    sendOk(res, { acknowledged: count });
  }),
);

router.get(
  '/sync/status',
  requirePermission('po.view'),
  asyncHandler(async (_req, res) => {
    const runs = await query(
      `SELECT id, mode, status, started_at, finished_at, reconciled_count, backfilled_count,
              updated_count, unmatched_count, error_count, error_message, details_json
         FROM po_followup_sync_runs
        ORDER BY id DESC
        LIMIT 10`,
    );
    const counts = await query(
      `SELECT sheet_sync_status, COUNT(*)::int AS n
         FROM po_followups
        GROUP BY sheet_sync_status`,
    );
    sendOk(res, { runs, counts });
  }),
);

router.post(
  '/sync/run',
  requireAnyPermission('po.create', 'po.edit', 'sync.admin'),
  validateBody(z.object({ mode: z.enum(['MANUAL', 'BACKFILL']).default('MANUAL') }).optional()),
  asyncHandler(async (req, res) => {
    const mode = (req.body as { mode?: 'MANUAL' | 'BACKFILL' } | undefined)?.mode ?? 'MANUAL';
    const summary = await runFollowUpSheetSync({ mode });
    await audit({
      actor: actorFrom(req),
      action: 'SYNC',
      entity: 'purchase_followups',
      entityLabel: 'Follow Up Google Sheet',
      message: `${mode} Follow Up sync: ${summary.reconciledCount} reconciled, ${summary.backfilledCount} backfilled, ${summary.updatedCount} updated, ${summary.unmatchedCount} unmatched.`,
    });
    sendOk(res, summary);
  }),
);

router.get(
  '/:poLineId',
  requirePermission('po.view'),
  asyncHandler(async (req, res) => {
    const poLineId = lineIdFromReq(req);
    const detail = await getFollowUpDetail(poLineId, req.user?.id ?? null);
    sendOk(res, detail);
  }),
);

router.post(
  '/:poLineId/revise-target',
  requireAnyPermission('po.edit', 'po.create', 'po.adjust'),
  validateBody(z.object({
    newTargetDate: dateStr,
    reason: z.string().trim().max(500).optional().default(''),
    leadTimeDays: z.coerce.number().int().min(0).max(3650).optional(),
  })),
  asyncHandler(async (req, res) => {
    const poLineId = lineIdFromReq(req);
    const body = req.body as { newTargetDate: string; reason: string; leadTimeDays?: number };
    const updated = await reviseTargetDate(poLineId, body, {
      userId: req.user!.id,
      employeeName: req.user!.employeeName ?? req.user!.employeeId ?? 'Purchase User',
    });
    await audit({
      actor: actorFrom(req),
      action: 'UPDATE',
      entity: 'po_followup_target',
      entityId: poLineId,
      entityLabel: `${updated.po_no} · ${updated.item_code}`,
      message: `Revised target delivery date to ${body.newTargetDate}${body.reason ? `: ${body.reason}` : ''}`,
    });
    kickFollowUpSync();
    sendOk(res, updated);
  }),
);

router.post(
  '/:poLineId/record',
  requireAnyPermission('po.edit', 'po.create', 'po.adjust'),
  validateBody(z.object({
    contacted: z.boolean().default(true),
    followupDate: dateStr.optional(),
    supplierResponse: z.string().trim().max(1000).optional(),
    revisedCommitmentDate: z.union([dateStr, z.literal('')]).optional().transform((v) => (v ? v : null)),
    remarks: z.string().trim().max(1000).optional(),
    nextFollowupDate: z.union([dateStr, z.literal('')]).optional().transform((v) => (v ? v : null)),
    ownerName: z.string().trim().max(120).optional(),
    leadTimeDays: z.coerce.number().int().min(0).max(3650).optional(),
  })),
  asyncHandler(async (req, res) => {
    const poLineId = lineIdFromReq(req);
    const body = req.body as {
      contacted: boolean;
      followupDate?: string;
      supplierResponse?: string;
      revisedCommitmentDate?: string | null;
      remarks?: string;
      nextFollowupDate?: string | null;
      ownerName?: string;
      leadTimeDays?: number;
    };
    const updated = await recordFollowUp(
      poLineId,
      {
        ...body,
        followupDate: body.followupDate ?? kolkataToday(),
      },
      {
        userId: req.user!.id,
        employeeName: req.user!.employeeName ?? req.user!.employeeId ?? 'Purchase User',
      },
    );
    await audit({
      actor: actorFrom(req),
      action: 'CREATE',
      entity: 'po_followup_log',
      entityId: poLineId,
      entityLabel: `${updated.po_no} · ${updated.item_code}`,
      message: `Recorded supplier follow-up (${body.contacted ? 'Contacted' : 'Attempted'})`,
    });
    kickFollowUpSync();
    sendOk(res, updated);
  }),
);

router.post(
  '/:poLineId/acknowledge',
  requirePermission('po.view'),
  asyncHandler(async (req, res) => {
    const poLineId = lineIdFromReq(req);
    await acknowledgeAlert(poLineId, req.user!.id);
    sendOk(res, { acknowledged: true });
  }),
);

export default router;
