/**
 * Job Work API Routes (Requirement: Job Work Module)
 * Handles Conversion & Moulding, Outsourced FMS, Returnable Gate Pass,
 * Common Dashboard KPIs, Statutory Document Printing, and Google Sheets Sync.
 *
 * 2026-11-28 (package p2-jw): creates and receipts are numbered server-side from
 * document_sequences inside their transaction (service.ts), validated (positive integer ids,
 * linked supplier, over-receipt refused under a row lock, RGP stock check), idempotent and
 * audited. KPIs, drill lists and charts read one KPI registry over the corrected balance views
 * (migration 059). Documents print no fabricated values (documents.ts).
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, idParam, attachmentDisposition,
  EXPORT_ROW_CAP, refuseTruncatedExport,
} from '../../core/http.js';
import { NotFoundError, ValidationError, BusinessRuleError, ConflictError, AuthorizationError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { idempotent } from '../../core/idempotency.js';
import { auditIn, audit, actorFrom } from '../../core/audit.js';
import { sendPrintDocument } from '../../core/html.js';
import { loadCompanySettings } from '../../domain/company.js';
import {
  renderAnnexureIIHtml, renderJobWorkDcHtml, renderGatePassHtml,
  generatePdfBufferFromHtml, partyFromSupplier, assertStatutoryParty,
  type AnnexureIIDocumentData, type DeliveryChallanDocumentData, type ReturnableGatePassDocumentData,
  type CopyType, type JwDocLine, type PartyBlock,
} from './documents.js';
import {
  ingestConversionSheet, ingestFmsSheet, ingestGatePassSheet,
  ingestAllJobWorkSheets, syncToReplicaSheet,
} from './sync-engine.js';
import {
  exclusiveJobWorkSync, jobWorkSchedulerStatus, scheduleJobWorkReplicaMirror,
} from './scheduler.js';
import { scheduleJobWorkFinalSupplierPass } from '../job-work-writeback/worker.js';
import {
  nextJobWorkNumber, overdueDays, receiptTolerancePct, loadSupplier, loadItem,
  KPI_DEFS, kpiDef, kpiWhere, computeKpis, MODULE_VIEW, MODULE_SEARCH, MODULE_SORT, DEFAULT_SORT,
  MODULE_EXPORT_COLUMNS, toCsv, toXlsx, type JwModule, type SupplierRow,
} from './service.js';
import { appCache } from '../../core/cache.js';
import { logger } from '../../core/logger.js';
import refsRouter from './refs.routes.js';
import { ensureRefCode, resolveRefCode, type JwRefModule } from './refcodes.js';
import { fetchOutward, assertInwardAllowed, type FetchedOutward } from './outward-fetch.js';
import { loadItemUnits, convertQty, normUom, round4, type ItemUnits } from './units.js';
import { dcTypeFor, DEFAULT_DC_TYPE } from './dc-types.js';
// One quantity rule for every document line (domain/quantity-input.ts, owner P0 2026-12-01).
import { jobWorkQtySchema } from '../../domain/quantity-input.js';
import { JW_COMMON_FILTERS, addJwFilters } from './list-filters.js';

const router = Router();
// p3-jw: reference codes, units & conversions, close / reopen, admin actions (refs.routes.ts).
router.use(refsRouter);

/** p3-jw: the requester picked on a form (RequesterSelect): an active user; the name is kept as text too. */
async function requesterOf(tx: Queryable, userId: number | null | undefined, typed: string | null | undefined, fallback: string | null): Promise<{ id: number | null; name: string | null }> {
  if (userId) {
    const u = await txQueryOne<{ id: number; employee_name: string }>(tx, 'SELECT id, employee_name FROM users WHERE id = $1 AND deleted_at IS NULL', [userId]);
    if (!u) throw ValidationError('The selected requester was not found.', [{ field: 'requested_by_user_id', message: 'Pick an employee from the list.' }]);
    return { id: Number(u.id), name: u.employee_name };
  }
  return { id: null, name: (typed || '').trim() || fallback };
}

/** p3-jw: the outward line a receipt is posted against, by reference code or by the form's own key. */
async function outwardForInward(tx: Queryable, module: JwRefModule, refCode: string | null | undefined, fallback: () => Promise<number | null>): Promise<number> {
  if (refCode && refCode.trim()) {
    const r = await resolveRefCode(tx, refCode);
    if (r.module !== module) {
      const f = await fetchOutward(tx, r.module, r.recordId, r.registered);
      assertInwardAllowed(f, { module });
    }
    return r.recordId;
  }
  const id = await fallback();
  if (!id) throw ValidationError('Enter or scan the reference code of the outward line.', [{ field: 'ref_code', message: 'Required.' }]);
  return id;
}

function fetchedSummary(f: FetchedOutward) {
  return {
    ref_code: f.refCode, doc_no: f.docNo, supplier: f.supplier.name, supplier_id: f.supplier.id, item_code: f.item.code, item: f.item.description,
    original_qty: f.original.qty, original_uom: f.original.uom, base_uom: f.base.uom, sent_base: f.base.sentQty,
    received_base: f.received.baseQty, pending_base: f.pending.baseQty,
  };
}

const KPI_CACHE_KEY = 'job_work:dashboard_kpis';
/** Every write clears the dashboard cache and queues a debounced mirror to the Job Work replica sheet. */
function invalidateDashboard(): void {
  appCache.delete?.(KPI_CACHE_KEY);
  scheduleJobWorkReplicaMirror();
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');
const positiveId = z.coerce.number().int().positive();
const optText = (max: number) => z.string().trim().max(max).optional().nullable();

/* ============================================================================
 * Shared list helpers: server-side search, whitelisted sort, pagination
 * ============================================================================ */

interface ListParams { page: number; pageSize: number; search?: string; sortBy?: string; sortDir: 'asc' | 'desc' }

const listParamsSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  search: z.string().trim().max(200).optional(),
  sortBy: z.string().trim().max(40).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

function orderBy(module: JwModule, p: ListParams): string {
  const col = (p.sortBy && MODULE_SORT[module][p.sortBy]) || DEFAULT_SORT[module];
  const dir = p.sortDir === 'asc' ? 'ASC' : 'DESC';
  return `${col} ${dir} NULLS LAST, ${module === 'annexure' ? 'module ASC, record_id DESC' : 'id DESC'}`;
}

function addSearch(module: JwModule, search: string | undefined, conds: string[], params: unknown[]): void {
  if (!search) return;
  params.push(`%${search}%`);
  const i = params.length;
  conds.push(`(${MODULE_SEARCH[module].map((c) => `${c}::text ILIKE $${i}`).join(' OR ')})`);
}

async function pageOf(view: string, where: string, params: unknown[], order: string, p: ListParams) {
  const total = (await queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${view} WHERE ${where}`, params))?.n ?? 0;
  const rows = await query(
    `SELECT * FROM ${view} WHERE ${where} ORDER BY ${order} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, p.pageSize, (p.page - 1) * p.pageSize],
  );
  return { rows, total };
}

/* ============================================================================
 * 1. DASHBOARD: KPI cards, drill lists, charts
 * ============================================================================ */
router.get(
  '/dashboard/kpis',
  requirePermission('job_work.view'),
  asyncHandler(async (_req, res) => {
    const cached = appCache.get<unknown>(KPI_CACHE_KEY);
    if (cached) {
      sendOk(res, cached);
      return;
    }
    const days = await overdueDays();
    const cards = await computeKpis(days);
    const payload = { overdueDays: days, cards, generatedAt: new Date().toISOString() };
    appCache.set(KPI_CACHE_KEY, payload, 30_000);
    sendOk(res, payload);
  }),
);

const drillSchema = listParamsSchema.extend({
  kpi: z.string().trim().min(1).max(40),
  format: z.enum(['json', 'csv', 'xlsx']).default('json'),
});

router.get(
  '/dashboard/drill',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const p = drillSchema.parse(req.query);
    const def = kpiDef(p.kpi);
    const days = await overdueDays();
    const view = MODULE_VIEW[def.module];
    const conds = [`(${kpiWhere(def, days)})`];
    const params: unknown[] = [];
    addSearch(def.module, p.search, conds, params);
    const where = conds.join(' AND ');
    if (p.format !== 'json') {
      if (!req.user!.permissions.has('job_work.export')) {
        throw AuthorizationError('You do not have permission to export Job Work registers (job_work.export).');
      }
      const rows = await query<Record<string, unknown>>(
        `SELECT * FROM ${view} WHERE ${where} ORDER BY ${orderBy(def.module, p)} LIMIT ${EXPORT_ROW_CAP + 1}`, params,
      );
      refuseTruncatedExport(rows.length);
      await audit({
        actor: actorFrom(req), action: 'EXPORT', entity: 'job_work_kpi', entityLabel: def.label,
        message: `Exported ${rows.length} row(s) of "${def.label}" as ${p.format.toUpperCase()}${p.search ? ` (search "${p.search}")` : ''}.`,
      });
      await sendExport(res, p.format, `JobWork-${def.key}`, def.label, MODULE_EXPORT_COLUMNS[def.module], rows);
      return;
    }
    const { rows, total } = await pageOf(view, where, params, orderBy(def.module, p), p);
    sendPage(res, rows, total, p.page, p.pageSize);
  }),
);

async function sendExport(
  res: Response, format: 'csv' | 'xlsx', fileName: string, title: string,
  columns: (typeof MODULE_EXPORT_COLUMNS)['conversion'], rows: Record<string, unknown>[],
): Promise<void> {
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentDisposition(fileName, 'csv'));
    res.send(toCsv(columns, rows));
    return;
  }
  const buf = await toXlsx(title, columns, rows);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', attachmentDisposition(fileName, 'xlsx'));
  res.send(buf);
}

router.get(
  '/dashboard/charts',
  requirePermission('job_work.view'),
  asyncHandler(async (_req, res) => {
    const days = await overdueDays();
    // Monthly movement counts: outward lines vs inward receipts across the three registers.
    const monthly = await query<{ month: string; outward: number; inward: number }>(`
      WITH o AS (
        SELECT to_char(outward_date, 'YYYY-MM') AS month FROM jw_conversion_outward
        UNION ALL SELECT to_char(entry_date, 'YYYY-MM') FROM jw_fms_outward
        UNION ALL SELECT to_char(item_entry_date, 'YYYY-MM') FROM jw_gate_pass_outward
      ), i AS (
        SELECT to_char(receipt_date, 'YYYY-MM') AS month FROM jw_conversion_inward
        UNION ALL SELECT to_char(receipt_date, 'YYYY-MM') FROM jw_fms_inward
        UNION ALL SELECT to_char(receive_date, 'YYYY-MM') FROM jw_gate_pass_inward
      ), m AS (SELECT month FROM o UNION SELECT month FROM i)
      SELECT m.month,
             (SELECT COUNT(*)::int FROM o WHERE o.month = m.month) AS outward,
             (SELECT COUNT(*)::int FROM i WHERE i.month = m.month) AS inward
        FROM m WHERE m.month IS NOT NULL ORDER BY m.month`);
    const vendors = await query<{ vendor: string; total: number; open: number }>(`
      WITH v AS (
        SELECT vendor_name AS vendor, is_closed FROM v_jw_conversion_balance
        UNION ALL SELECT vendor_name, is_closed FROM v_jw_fms_balance
        UNION ALL SELECT supplier_name, is_closed FROM v_jw_gate_pass_balance
      )
      SELECT COALESCE(NULLIF(TRIM(vendor), ''), '(no vendor)') AS vendor, COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE NOT is_closed)::int AS open
        FROM v GROUP BY 1 ORDER BY total DESC, vendor ASC LIMIT 10`);
    const processes = await query<{ process: string; module: string; total: number; open: number }>(`
      SELECT COALESCE(NULLIF(TRIM(COALESCE(process_category, category)), ''), '(not set)') AS process, 'conversion' AS module,
             COUNT(*)::int AS total, COUNT(*) FILTER (WHERE NOT is_closed)::int AS open
        FROM v_jw_conversion_balance GROUP BY 1
      UNION ALL
      SELECT COALESCE(NULLIF(TRIM(process_name), ''), '(not set)'), 'fms', COUNT(*)::int, COUNT(*) FILTER (WHERE NOT is_closed)::int
        FROM v_jw_fms_balance GROUP BY 1
      ORDER BY total DESC LIMIT 15`);
    const status = await query<{ module: string; open: number; partial: number; completed: number }>(`
      SELECT 'conversion' AS module,
             COUNT(*) FILTER (WHERE computed_status = 'Open')::int AS open,
             COUNT(*) FILTER (WHERE computed_status = 'Partially Received')::int AS partial,
             COUNT(*) FILTER (WHERE is_closed)::int AS completed
        FROM v_jw_conversion_balance
      UNION ALL
      SELECT 'fms', COUNT(*) FILTER (WHERE computed_status = 'Open')::int,
             COUNT(*) FILTER (WHERE computed_status = 'Partially Received')::int,
             COUNT(*) FILTER (WHERE is_closed)::int
        FROM v_jw_fms_balance
      UNION ALL
      SELECT 'rgp', COUNT(*) FILTER (WHERE NOT is_closed AND inward_qty <= 0)::int,
             COUNT(*) FILTER (WHERE NOT is_closed AND inward_qty > 0)::int,
             COUNT(*) FILTER (WHERE is_closed)::int
        FROM v_jw_gate_pass_balance`);
    const rgp = await queryOne<{ open: number; closed: number; overdue: number }>(`
      SELECT COUNT(*) FILTER (WHERE NOT is_closed AND pending_qty > 0)::int AS open,
             COUNT(*) FILTER (WHERE is_closed)::int AS closed,
             COUNT(*) FILTER (WHERE NOT is_closed AND pending_qty > 0 AND elapsed_days > $1)::int AS overdue
        FROM v_jw_gate_pass_balance`, [days]);
    sendOk(res, { overdueDays: days, monthly, vendors, processes, status, rgpStatus: rgp });
  }),
);

/* ============================================================================
 * 2. SUBTAB 1: CONVERSION & MOULDING
 * ============================================================================ */

const conversionListSchema = listParamsSchema.extend({
  status: z.string().trim().max(40).optional(),
  category: z.string().trim().max(100).optional(),
  source: z.enum(['SHEET', 'ERP']).optional(),
  ...JW_COMMON_FILTERS,
});

/** The conversion register's rows: its search, status, category, source and the common filters (list and export). */
function conversionWhere(p: z.infer<typeof conversionListSchema>): { where: string; params: unknown[] } {
  const conds = ['TRUE'];
  const params: unknown[] = [];
  addSearch('conversion', p.search, conds, params);
  if (p.status && p.status !== 'all') {
    if (p.status === 'Completed') conds.push('is_closed');
    else { params.push(p.status); conds.push(`computed_status = $${params.length}`); }
  }
  if (p.category && p.category !== 'all') { params.push(p.category); conds.push(`category = $${params.length}`); }
  if (p.source) { params.push(p.source); conds.push(`source = $${params.length}`); }
  addJwFilters('conversion', p, conds, params);
  return { where: conds.join(' AND '), params };
}

router.get(
  '/conversion/outward',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const p = conversionListSchema.parse(req.query);
    const { where, params } = conversionWhere(p);
    const { rows, total } = await pageOf('v_jw_conversion_balance', where, params, orderBy('conversion', p), p);
    sendPage(res, rows, total, p.page, p.pageSize);
  }),
);

router.get(
  '/conversion/outward/:id',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const row = await queryOne<{ challan_no: string }>('SELECT * FROM v_jw_conversion_balance WHERE id = $1', [id]);
    if (!row) throw NotFoundError('Outward Job Work record');
    const inwards = await query(
      'SELECT * FROM jw_conversion_inward WHERE challan_no = $1 ORDER BY receipt_date ASC, received_sr_no ASC NULLS LAST, id ASC',
      [row.challan_no],
    );
    sendOk(res, { outward: row, inwards });
  }),
);

const createConversionOutwardSchema = z.object({
  outward_date: isoDate,
  supplier_id: positiveId,
  category: z.string().trim().min(1).max(100),
  process_category: optText(100),
  item_id: positiveId.optional().nullable(),
  item_code: optText(100),
  item_name: optText(255),
  outward_qty: jobWorkQtySchema('Outward quantity'),
  uom: z.string().trim().min(1).max(30).default('Kg'),
  remarks: optText(2000),
  dc_type: z.enum(['JOB_WORK_ANNEXURE_II', 'JOB_WORK_DC']).optional().nullable(),
  requested_by_user_id: positiveId.optional().nullable(),
  requested_by: optText(100),
}).strict();

/**
 * p3-jw: the base-unit snapshot of an outward: base unit = the item's base unit (else the entered
 * unit); a quantity entered in another unit needs the item's factor (convertQty refuses without).
 */
async function outwardBase(tx: Queryable, itemId: number | null, qty: number, uom: string): Promise<{ base_uom: string; base_qty: number; uom_factor: number; units: ItemUnits | null }> {
  if (!normUom(uom)) throw ValidationError(`"${uom}" is not a unit of measure.`, [{ field: 'uom', message: 'Pick a unit.' }]);
  const units = itemId ? await loadItemUnits(tx, itemId) : null;
  const base = units?.baseUom ?? normUom(uom)!;
  const c = convertQty(units, qty, uom, base, 'outward quantity');
  return { base_uom: base, base_qty: c.qty, uom_factor: c.fromPerTo, units };
}

router.post(
  '/conversion/outward',
  requirePermission('job_work.create'),
  idempotent(),
  validateBody(createConversionOutwardSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createConversionOutwardSchema>;
    const created = await withTransaction(async (tx) => {
      const sup = await loadSupplier(tx, body.supplier_id);
      const item = body.item_id ? await loadItem(tx, body.item_id) : null;
      const itemName = item?.description || body.item_name?.trim();
      if (!itemName) throw ValidationError('Pick an item or type its description.', [{ field: 'item_name', message: 'Required.' }]);
      const base = await outwardBase(tx, item?.id ?? null, body.outward_qty, body.uom);
      const requester = await requesterOf(tx, body.requested_by_user_id, body.requested_by, req.user!.employeeName || null);
      const challanNo = await nextJobWorkNumber(tx, 'JW_CONV', body.outward_date);
      const inserted = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO jw_conversion_outward (
          challan_no, outward_date, supplier_id, vendor_name, category, process_category,
          item_id, item_code, item_name, outward_qty, uom, month, remarks, created_by, source,
          base_uom, base_qty, uom_factor, dc_type, requested_by, requested_by_user_id, supplier_link_method
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, to_char($2::date, 'Mon-YY'), $12, $13, 'ERP',
                  $14, $15, $16, $17, $18, $19, 'ERP_FORM')
        RETURNING id`,
        [
          challanNo, body.outward_date, sup.id, sup.supplier_name, body.category, body.process_category || null,
          item?.id ?? null, item?.item_code ?? (body.item_code || null), itemName, body.outward_qty, body.uom,
          body.remarks || null, req.user!.id, base.base_uom, base.base_qty, base.uom_factor,
          dcTypeFor('conversion', body.dc_type), requester.name, requester.id,
        ],
      );
      const refCode = await ensureRefCode(tx, 'conversion', inserted!.id, req.user!.id);
      const row = await txQueryOne<Record<string, unknown>>(tx, 'SELECT * FROM jw_conversion_outward WHERE id = $1', [inserted!.id]);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'jw_conversion_outward', entityId: row!.id as number,
        entityLabel: challanNo, after: row,
        message: `Conversion challan ${challanNo} (reference code ${refCode}) created for ${sup.supplier_name}: ${body.outward_qty} ${body.uom}` +
          `${normUom(body.uom) !== base.base_uom ? ` = ${base.base_qty} ${base.base_uom} (1 ${base.base_uom} = ${base.uom_factor} ${normUom(body.uom)})` : ''}.`,
      });
      return row!;
    });
    invalidateDashboard();
    scheduleJobWorkFinalSupplierPass();
    sendCreated(res, created);
  }),
);

/** Refuses a receipt that would take the received total past what was sent (plus the tolerance). */
function assertWithinBalance(label: string, sent: number, alreadyReceived: number, incoming: number, tolerancePct: number, unit: string): void {
  if (incoming <= 0) return;
  const allowed = sent * (1 + tolerancePct / 100);
  if (alreadyReceived + incoming > allowed + 1e-9) {
    const balance = Math.max(sent - alreadyReceived, 0);
    throw BusinessRuleError(
      `${label}: receiving ${incoming} ${unit} would exceed what was sent. Sent ${sent} ${unit}, already received ` +
      `${alreadyReceived} ${unit}, balance ${balance} ${unit}${tolerancePct > 0 ? ` (tolerance ${tolerancePct} %)` : ''}.`,
      { sent, alreadyReceived, incoming, balance, tolerancePct },
    );
  }
}

const recordConversionInwardSchema = z.object({
  /** p3-jw: the reference code typed or scanned (or the outward id of the older form). */
  ref_code: z.string().trim().max(80).optional().nullable(),
  outward_id: positiveId.optional().nullable(),
  receipt_date: isoDate,
  invoice_no: optText(100),
  received_qty: jobWorkQtySchema('Received quantity'),
  /** The unit the quantity was entered in; default the challan's unit. */
  uom: z.string().trim().min(1).max(30).optional().nullable(),
  /** The item received (the converted product), when it differs from the item sent. */
  item_id: positiveId.optional().nullable(),
  override_reason: optText(500),
  /** The job worker the form expects: a code of another job worker is refused. */
  supplier_id: positiveId.optional().nullable(),
  rm_test_cert_status: optText(50),
  qc_required: z.boolean().default(false),
  remarks: optText(2000),
}).strict();

router.post(
  '/conversion/inward',
  requirePermission('job_work.issue'),
  idempotent(),
  validateBody(recordConversionInwardSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof recordConversionInwardSchema>;
    const created = await withTransaction(async (tx) => {
      const outwardId = await outwardForInward(tx, 'conversion', body.ref_code, async () => body.outward_id ?? null);
      const out = await txQueryOne<{
        id: number; challan_no: string; supplier_id: number | null; vendor_name: string; item_id: number | null;
        item_code: string | null; item_name: string; outward_qty: string; uom: string; outward_date: unknown; status: string;
      }>(tx, 'SELECT * FROM jw_conversion_outward WHERE id = $1 FOR UPDATE', [outwardId]);
      if (!out) throw NotFoundError('Outward Delivery Challan');
      const f = await fetchOutward(tx, 'conversion', out.id);
      assertInwardAllowed(f, { module: 'conversion', supplierId: body.supplier_id ?? undefined });
      const base = f.base.uom;
      if (!base) throw BusinessRuleError(`Challan ${out.challan_no} has no valid unit ("${out.uom}"); fix the challan before recording a receipt.`);
      // The received item: the item sent unless the form names the converted product (job_work.edit + reason).
      let recvItem: { id: number | null; code: string | null; name: string } = { id: f.item.id, code: out.item_code, name: out.item_name };
      let overrideNote: string | null = null;
      if (body.item_id && body.item_id !== f.item.id) {
        if (!req.user!.permissions.has('job_work.edit')) {
          throw AuthorizationError('Recording a different item than the one sent needs the right to edit Job Work records (job_work.edit).');
        }
        const it = await loadItem(tx, body.item_id);
        recvItem = { id: it.id, code: it.item_code, name: it.description };
        const overrideReasonText = (body.override_reason ?? '').trim();
        overrideNote = `Received item ${it.item_code} instead of ${out.item_code ?? out.item_name} (outward ${f.refCode ?? out.challan_no})${overrideReasonText ? `. Reason: ${overrideReasonText}` : ''}`;
      }
      const enteredUom = (body.uom || out.uom).trim();
      const units = recvItem.id ? await loadItemUnits(tx, recvItem.id) : null;
      const conv = convertQty(units, body.received_qty, enteredUom, base, 'received quantity');
      assertWithinBalance(`Challan ${out.challan_no}`, f.base.sentQty, f.received.baseQty, conv.qty, f.tolerancePct, base);
      const refCode = await ensureRefCode(tx, 'conversion', out.id, req.user!.id);
      const agg = await txQueryOne<{ max_sr: number }>(
        tx, 'SELECT COALESCE(MAX(received_sr_no), 0)::int AS max_sr FROM jw_conversion_inward WHERE challan_no = $1', [out.challan_no],
      );
      const receiptNo = await nextJobWorkNumber(tx, 'JW_CONV_IN', body.receipt_date);
      const row = await txQueryOne<Record<string, unknown>>(
        tx,
        `INSERT INTO jw_conversion_inward (
          outward_id, challan_no, received_sr_no, receipt_no, receipt_date, invoice_no, supplier_id, vendor_name,
          item_id, item_code, item_name, received_qty, uom, lead_time, rm_test_cert_status, qc_required, remarks,
          created_by, source, base_uom, base_qty, uom_factor, ref_code, override_note
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, ($5::date - $14::date), $15, $16, $17, $18, 'ERP',
                  $19, $20, $21, $22, $23)
        RETURNING *`,
        [
          out.id, out.challan_no, (agg?.max_sr ?? 0) + 1, receiptNo, body.receipt_date, body.invoice_no || null,
          out.supplier_id, out.vendor_name, recvItem.id, recvItem.code, recvItem.name, body.received_qty, enteredUom,
          isoOf(out.outward_date) || body.receipt_date, body.rm_test_cert_status || null, body.qc_required, body.remarks || null, req.user!.id,
          base, conv.qty, conv.fromPerTo, refCode, overrideNote,
        ],
      );
      const pendingAfter = round4(Math.max(f.pending.baseQty - conv.qty, 0));
      await auditIn(tx, {
        actor: actorFrom(req), action: 'POST', entity: 'jw_conversion_inward', entityId: row!.id as number,
        entityLabel: receiptNo, before: fetchedSummary(f), after: row,
        message: `Receipt ${receiptNo} against ${refCode}: ${body.received_qty} ${enteredUom}` +
          `${normUom(enteredUom) !== base ? ` = ${conv.qty} ${base} (${conv.factorText})` : ''}; pending ${f.pending.baseQty} -> ${pendingAfter} ${base}.` +
          `${overrideNote ? ` ${overrideNote}` : ''}`,
      });
      return { ...row!, pending_base_after: pendingAfter, base_uom: base };
    });
    invalidateDashboard();
    scheduleJobWorkFinalSupplierPass();
    sendCreated(res, created);
  }),
);

/* The receipt registers: their table, order and search columns, read by the list and the export alike. */
type InwardRegister = 'conversion-inward' | 'fms-inward' | 'gate-pass-inward';
const INWARD_REGISTERS: Record<InwardRegister, { table: string; order: string; search: string[] }> = {
  'conversion-inward': {
    table: 'jw_conversion_inward', order: 'receipt_date DESC, id DESC',
    search: ['challan_no', 'receipt_no', 'vendor_name', 'invoice_no', 'item_name'],
  },
  'fms-inward': {
    table: 'jw_fms_inward', order: 'receipt_date DESC, id DESC',
    search: ['unique_code', 'delivery_challan_no', 'vendor_name', 'receipt_no', 'item_name'],
  },
  'gate-pass-inward': {
    table: 'jw_gate_pass_inward', order: 'receive_date DESC, id DESC',
    search: ['unique_code', 'receipt_no', 'gate_pass_no', 'supplier_name', 'item_description'],
  },
};

const inwardListSchema = listParamsSchema.extend(JW_COMMON_FILTERS);

function inwardWhere(register: InwardRegister, p: z.infer<typeof inwardListSchema>): { where: string; params: unknown[] } {
  const conds = ['TRUE'];
  const params: unknown[] = [];
  if (p.search) {
    params.push(`%${p.search}%`);
    conds.push(`(${INWARD_REGISTERS[register].search.map((c) => `${c} ILIKE $1`).join(' OR ')})`);
  }
  addJwFilters(register, p, conds, params);
  return { where: conds.join(' AND '), params };
}

async function inwardPage(register: InwardRegister, query_: Record<string, unknown>) {
  const p = inwardListSchema.parse(query_);
  const { table, order } = INWARD_REGISTERS[register];
  const { where, params } = inwardWhere(register, p);
  const total = (await queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${where}`, params))?.n ?? 0;
  const rows = await query(
    `SELECT * FROM ${table} WHERE ${where} ORDER BY ${order} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, p.pageSize, (p.page - 1) * p.pageSize],
  );
  return { rows, total, p };
}

router.get(
  '/conversion/inward',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const { rows, total, p } = await inwardPage('conversion-inward', req.query as Record<string, unknown>);
    sendPage(res, rows, total, p.page, p.pageSize);
  }),
);

/* ============================================================================
 * 3. SUBTAB 2: OUTSOURCED PROCESS MANAGEMENT (FMS)
 * ============================================================================ */

const fmsListSchema = listParamsSchema.extend({
  status: z.string().trim().max(40).optional(),
  department: z.string().trim().max(100).optional(),
  process: z.string().trim().max(100).optional(),
  source: z.enum(['SHEET', 'ERP']).optional(),
  ...JW_COMMON_FILTERS,
});

/** The FMS register's rows: search, status, department, process, source and the common filters (list and export). */
function fmsWhere(p: z.infer<typeof fmsListSchema>): { where: string; params: unknown[] } {
  const conds = ['TRUE'];
  const params: unknown[] = [];
  addSearch('fms', p.search, conds, params);
  if (p.status && p.status !== 'all') {
    if (p.status === 'Completed') conds.push('is_closed');
    else { params.push(p.status); conds.push(`computed_status = $${params.length}`); }
  }
  if (p.department && p.department !== 'all') { params.push(p.department); conds.push(`department = $${params.length}`); }
  if (p.process && p.process !== 'all') { params.push(p.process); conds.push(`process_name = $${params.length}`); }
  if (p.source) { params.push(p.source); conds.push(`source = $${params.length}`); }
  addJwFilters('fms', p, conds, params);
  return { where: conds.join(' AND '), params };
}

router.get(
  '/fms/outward',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const p = fmsListSchema.parse(req.query);
    const { where, params } = fmsWhere(p);
    const { rows, total } = await pageOf('v_jw_fms_balance', where, params, orderBy('fms', p), p);
    sendPage(res, rows, total, p.page, p.pageSize);
  }),
);

/** Distinct values for the FMS filters, read from the data (not a hard-coded list). */
router.get(
  '/fms/filters',
  requirePermission('job_work.view'),
  asyncHandler(async (_req, res) => {
    const processes = await query<{ v: string }>("SELECT DISTINCT process_name AS v FROM jw_fms_outward WHERE COALESCE(TRIM(process_name), '') <> '' ORDER BY 1");
    const departments = await query<{ v: string }>("SELECT DISTINCT department AS v FROM jw_fms_outward WHERE COALESCE(TRIM(department), '') <> '' ORDER BY 1");
    sendOk(res, { processes: processes.map((r) => r.v), departments: departments.map((r) => r.v) });
  }),
);

router.get(
  '/fms/outward/:id',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const row = await queryOne<{ unique_code: string }>('SELECT * FROM v_jw_fms_balance WHERE id = $1', [id]);
    if (!row) throw NotFoundError('FMS record');
    const inwards = await query('SELECT * FROM jw_fms_inward WHERE unique_code = $1 ORDER BY receipt_date ASC, id ASC', [row.unique_code]);
    sendOk(res, { outward: row, inwards });
  }),
);

const createFmsDcSchema = z.object({
  entry_date: isoDate,
  requested_by: optText(100),
  requested_by_user_id: positiveId.optional().nullable(),
  dc_type: z.enum(['JOB_WORK_ANNEXURE_II', 'JOB_WORK_DC']).optional().nullable(),
  department: z.string().trim().min(1).max(100),
  group_name: optText(100),
  process_name: z.string().trim().min(1).max(100),
  supplier_id: positiveId,
  transport_details: optText(500),
  expected_return_date: isoDate.optional().nullable(),
  lines: z.array(z.object({
    item_id: positiveId.optional().nullable(),
    item_code: optText(100),
    item_name: optText(255),
    item_details: optText(2000),
    qty_nos: jobWorkQtySchema('Quantity (Nos)', { allowZero: true }).default(0),
    weight_kg: jobWorkQtySchema('Weight (Kg)', { allowZero: true }).default(0),
    material_type: optText(100),
    drawing_required: z.boolean().default(false),
  }).strict()).min(1).max(100),
}).strict();

router.post(
  '/fms/outward',
  requirePermission('job_work.create'),
  idempotent(),
  validateBody(createFmsDcSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createFmsDcSchema>;
    body.lines.forEach((l, i) => {
      if (!(l.qty_nos > 0) && !(l.weight_kg > 0)) {
        throw ValidationError('Every line needs a quantity (Nos) or a weight (Kg).', [{ field: `lines.${i}.qty_nos`, message: 'Enter Nos or Kg.' }]);
      }
    });
    const result = await withTransaction(async (tx) => {
      const sup = await loadSupplier(tx, body.supplier_id);
      const requester = await requesterOf(tx, body.requested_by_user_id, body.requested_by, req.user!.employeeName || null);
      const dcType = dcTypeFor('fms', body.dc_type);
      const dcNo = await nextJobWorkNumber(tx, 'JW_FMS', body.entry_date);
      const inserted: Record<string, unknown>[] = [];
      let sr = 1;
      for (const line of body.lines) {
        const item = line.item_id ? await loadItem(tx, line.item_id) : null;
        const itemName = item?.description || line.item_name?.trim();
        if (!itemName) throw ValidationError(`Line ${sr}: pick an item or type its description.`, [{ field: `lines.${sr - 1}.item_name`, message: 'Required.' }]);
        const row = await txQueryOne<Record<string, unknown>>(
          tx,
          `INSERT INTO jw_fms_outward (
            dc_no, unique_code, sr_no, entry_date, requested_by, department, group_name, process_name,
            supplier_id, vendor_name, transport_details, item_id, item_code, item_name, item_details,
            qty_nos, weight_kg, material_type, drawing_required, drawing_status, vendor_status, issue_status,
            item_verification, expected_return_date, status, created_by, source,
            requested_by_user_id, dc_type, supplier_link_method
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
                    'Pending', 'Pending', 'Pending', NULL, $20, 'Open', $21, 'ERP', $22, $23, 'ERP_FORM')
          RETURNING id`,
          [
            dcNo, `${dcNo}-${sr}`, sr, body.entry_date, requester.name,
            body.department, body.group_name || null, body.process_name, sup.id, sup.supplier_name,
            body.transport_details || null, item?.id ?? null, item?.item_code ?? (line.item_code || null), itemName,
            line.item_details || null, line.qty_nos, line.weight_kg, line.material_type || null, line.drawing_required,
            body.expected_return_date || null, req.user!.id, requester.id, dcType,
          ],
        );
        await ensureRefCode(tx, 'fms', Number(row!.id), req.user!.id);
        inserted.push((await txQueryOne<Record<string, unknown>>(tx, 'SELECT * FROM jw_fms_outward WHERE id = $1', [row!.id]))!);
        sr++;
      }
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'jw_fms_outward', entityId: inserted[0].id as number,
        entityLabel: dcNo, after: { dc_no: dcNo, lines: inserted },
        message: `FMS delivery challan ${dcNo} created for ${sup.supplier_name} with ${inserted.length} line(s).`,
      });
      return { dc_no: dcNo, lines: inserted };
    });
    invalidateDashboard();
    sendCreated(res, result);
  }),
);

const recordFmsInwardSchema = z.object({
  /** p3-jw: the reference code typed or scanned; unique_code is the older form's key (same value for sheet lines). */
  ref_code: z.string().trim().max(80).optional().nullable(),
  unique_code: z.string().trim().min(1).max(60).optional().nullable(),
  receipt_date: isoDate,
  invoice_no: optText(100),
  received_qty: jobWorkQtySchema('Received quantity', { allowZero: true }).default(0),
  net_weight: jobWorkQtySchema('Net weight', { allowZero: true }).default(0),
  supplier_id: positiveId.optional().nullable(),
  remarks: optText(2000),
}).strict();

router.post(
  '/fms/inward',
  requirePermission('job_work.issue'),
  idempotent(),
  validateBody(recordFmsInwardSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof recordFmsInwardSchema>;
    if (!(body.received_qty > 0) && !(body.net_weight > 0)) {
      throw ValidationError('Enter the quantity (Nos) or the net weight (Kg) received.', [{ field: 'received_qty', message: 'Enter Nos or Kg.' }]);
    }
    const created = await withTransaction(async (tx) => {
      const outwardId = await outwardForInward(tx, 'fms', body.ref_code, async () => {
        if (!body.unique_code) return null;
        const r = await txQueryOne<{ id: number }>(tx, 'SELECT id FROM jw_fms_outward WHERE unique_code = $1', [body.unique_code]);
        if (!r) throw NotFoundError(`FMS line ${body.unique_code}`);
        return Number(r.id);
      });
      const out = await txQueryOne<{
        id: number; dc_no: string; unique_code: string; supplier_id: number | null; vendor_name: string | null;
        item_id: number | null; item_code: string | null; item_name: string; qty_nos: string | null; weight_kg: string | null; status: string;
      }>(tx, 'SELECT * FROM jw_fms_outward WHERE id = $1 FOR UPDATE', [outwardId]);
      if (!out) throw NotFoundError('FMS line');
      const f = await fetchOutward(tx, 'fms', out.id);
      assertInwardAllowed(f, { module: 'fms', supplierId: body.supplier_id ?? undefined });
      const agg = await txQueryOne<{ qty: string; wt: string; max_sr: number }>(
        tx,
        `SELECT COALESCE(SUM(received_qty), 0)::text AS qty, COALESCE(SUM(net_weight), 0)::text AS wt,
                COALESCE(MAX(received_sr_no), 0)::int AS max_sr
           FROM jw_fms_inward WHERE unique_code = $1`,
        [out.unique_code],
      );
      const tol = f.tolerancePct;
      const sentNos = Number(out.qty_nos ?? 0);
      const sentKg = Number(out.weight_kg ?? 0);
      if (!(sentNos > 0) && !(sentKg > 0)) throw BusinessRuleError(`FMS line ${out.unique_code} has no quantity or weight sent.`);
      // p3-jw: what was typed is kept as entered; a measure the line was not sent in counts only
      // through the item's conversion factor (never 1 Kg = 1 Nos).
      let recNos = body.received_qty;
      let recKg = body.net_weight;
      const enteredUom = recNos > 0 ? 'NOS' : 'KG';
      const enteredQty = recNos > 0 ? recNos : recKg;
      let factorUsed: number | null = null;
      let convertedNote = '';
      const units = f.item.id ? await loadItemUnits(tx, f.item.id) : null;
      const fill = (qty: number, from: 'NOS' | 'KG', to: 'NOS' | 'KG', required: boolean): number => {
        try {
          const c = convertQty(units, qty, from, to, 'received quantity');
          factorUsed = c.fromPerTo;
          convertedNote = ` (${qty} ${from} = ${c.qty} ${to}, ${c.factorText})`;
          return c.qty;
        } catch (err) {
          if (required) {
            throw BusinessRuleError(
              `FMS line ${f.refCode ?? out.unique_code} was sent in ${to === 'NOS' ? 'Nos' : 'Kg'} only; a receipt in ${from === 'NOS' ? 'Nos' : 'Kg'} ` +
              `needs the item's conversion factor. ${err instanceof Error ? err.message : ''}`,
            );
          }
          return 0;
        }
      };
      if (recNos > 0 && !(recKg > 0) && sentKg > 0) recKg = fill(recNos, 'NOS', 'KG', !(sentNos > 0));
      if (recKg > 0 && !(recNos > 0) && sentNos > 0) recNos = fill(recKg, 'KG', 'NOS', !(sentKg > 0));
      if (recNos > 0 && !(sentNos > 0) && !(recKg > 0)) throw BusinessRuleError(`FMS line ${out.unique_code} was sent by weight only; record the net weight received.`);
      assertWithinBalance(`FMS line ${out.unique_code}`, sentNos, Number(agg?.qty ?? 0), sentNos > 0 ? recNos : 0, tol, 'Nos');
      if (sentKg > 0) assertWithinBalance(`FMS line ${out.unique_code}`, sentKg, Number(agg?.wt ?? 0), recKg, tol, 'Kg');
      const refCode = await ensureRefCode(tx, 'fms', out.id, req.user!.id);
      const receiptNo = await nextJobWorkNumber(tx, 'JW_FMS_IN', body.receipt_date);
      const row = await txQueryOne<Record<string, unknown>>(
        tx,
        `INSERT INTO jw_fms_inward (
          fms_outward_id, unique_code, received_sr_no, receipt_no, receipt_date, invoice_no, supplier_id, vendor_name,
          delivery_challan_no, item_id, item_code, item_name, received_qty, net_weight, uom, amount, remarks, created_by, source,
          entered_qty, entered_uom, uom_factor, ref_code
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NULL, $16, $17, 'ERP', $18, $19, $20, $21)
        RETURNING *`,
        [
          out.id, out.unique_code, (agg?.max_sr ?? 0) + 1, receiptNo, body.receipt_date, body.invoice_no || null,
          out.supplier_id, out.vendor_name, out.dc_no, out.item_id, out.item_code, out.item_name,
          recNos, recKg, enteredUom === 'NOS' ? 'Nos' : 'Kg', body.remarks || null, req.user!.id,
          enteredQty, enteredUom, factorUsed, refCode,
        ],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'POST', entity: 'jw_fms_inward', entityId: row!.id as number, entityLabel: receiptNo,
        before: fetchedSummary(f), after: row,
        message: `FMS receipt ${receiptNo} against ${refCode}: ${recNos} Nos / ${recKg} Kg${convertedNote}.`,
      });
      return row!;
    });
    invalidateDashboard();
    scheduleJobWorkFinalSupplierPass();
    sendCreated(res, created);
  }),
);

router.get(
  '/fms/inward',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const { rows, total, p } = await inwardPage('fms-inward', req.query as Record<string, unknown>);
    sendPage(res, rows, total, p.page, p.pageSize);
  }),
);

/* ============================================================================
 * 4. SUBTAB 3: RETURNABLE GATE PASS
 * ============================================================================ */

const gatePassListSchema = listParamsSchema.extend({
  status: z.string().trim().max(40).optional(),
  department: z.string().trim().max(100).optional(),
  source: z.enum(['SHEET', 'ERP']).optional(),
  ...JW_COMMON_FILTERS,
});

/** The gate pass register's rows: search, Open / Close, department, source and the common filters (list and export). */
function gatePassWhere(p: z.infer<typeof gatePassListSchema>): { where: string; params: unknown[] } {
  const conds = ['TRUE'];
  const params: unknown[] = [];
  addSearch('rgp', p.search, conds, params);
  if (p.status && p.status !== 'all') {
    // The register's vocabulary is Open / Close; OPEN / CLOSED from older screens mean the same.
    const s = p.status.toLowerCase();
    if (s === 'open') conds.push('NOT is_closed');
    else if (s === 'close' || s === 'closed') conds.push('is_closed');
    else throw ValidationError('Unknown status.', [{ field: 'status', message: 'Use Open or Close.' }]);
  }
  if (p.department && p.department !== 'all') { params.push(p.department); conds.push(`department_name = $${params.length}`); }
  if (p.source) { params.push(p.source); conds.push(`source = $${params.length}`); }
  addJwFilters('rgp', p, conds, params);
  return { where: conds.join(' AND '), params };
}

router.get(
  '/gate-pass/outward',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const p = gatePassListSchema.parse(req.query);
    const { where, params } = gatePassWhere(p);
    const { rows, total } = await pageOf('v_jw_gate_pass_balance', where, params, orderBy('rgp', p), p);
    sendPage(res, rows, total, p.page, p.pageSize);
  }),
);

router.get(
  '/gate-pass/outward/:id',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const row = await queryOne<{ unique_code: string }>('SELECT * FROM v_jw_gate_pass_balance WHERE id = $1', [id]);
    if (!row) throw NotFoundError('Gate pass line');
    const inwards = await query('SELECT * FROM jw_gate_pass_inward WHERE unique_code = $1 ORDER BY receive_date ASC, id ASC', [row.unique_code]);
    sendOk(res, { outward: row, inwards });
  }),
);

const createGatePassSchema = z.object({
  item_entry_date: isoDate,
  department_name: z.string().trim().min(1).max(100),
  requested_by_user_id: positiveId.optional().nullable(),
  requested_by: optText(100),
  dc_type: z.enum(['RETURNABLE_GATE_PASS', 'JOB_WORK_ANNEXURE_II']).optional().nullable(),
  supplier_id: positiveId,
  purpose_remarks: optText(2000),
  transport_details: optText(500),
  expected_return_date: isoDate.optional().nullable(),
  lines: z.array(z.object({
    item_id: positiveId.optional().nullable(),
    item_code: optText(100),
    item_description: optText(255),
    item_details: optText(2000),
    issue_qty: jobWorkQtySchema('Issue quantity'),
    uom: z.string().trim().min(1).max(30).default('Nos'),
    remarks: optText(2000),
  }).strict()).min(1).max(100),
}).strict();

router.post(
  '/gate-pass/outward',
  requirePermission('job_work.create'),
  idempotent(),
  validateBody(createGatePassSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createGatePassSchema>;
    if (body.expected_return_date && body.expected_return_date < body.item_entry_date) {
      throw ValidationError('The expected return date is before the gate pass date.', [{ field: 'expected_return_date', message: 'On or after the gate pass date.' }]);
    }
    const result = await withTransaction(async (tx) => {
      const sup = await loadSupplier(tx, body.supplier_id);
      // Stock check: a linked item can never go out beyond its live stock (all lines of that item together).
      const perItem = new Map<number, number>();
      for (const l of body.lines) if (l.item_id) perItem.set(l.item_id, (perItem.get(l.item_id) ?? 0) + l.issue_qty);
      const items = new Map<number, Awaited<ReturnType<typeof loadItem>>>();
      for (const [itemId, qty] of perItem) {
        const it = await loadItem(tx, itemId, true);
        items.set(itemId, it);
        const stock = Number(it.live_stock_qty ?? 0);
        if (qty > stock + 1e-9) {
          throw BusinessRuleError(
            `${it.item_code} ${it.description}: ${qty} requested on this gate pass but only ${stock} in stock.`,
            { itemId, requested: qty, available: stock },
          );
        }
      }
      const requester = await requesterOf(tx, body.requested_by_user_id, body.requested_by, req.user!.employeeName || null);
      const dcType = dcTypeFor('rgp', body.dc_type);
      const gpNo = await nextJobWorkNumber(tx, 'JW_RGP', body.item_entry_date);
      const inserted: Record<string, unknown>[] = [];
      let sr = 1;
      for (const line of body.lines) {
        const it = line.item_id ? items.get(line.item_id)! : null;
        const desc = it?.description || line.item_description?.trim();
        if (!desc) throw ValidationError(`Line ${sr}: pick an item or type its description.`, [{ field: `lines.${sr - 1}.item_description`, message: 'Required.' }]);
        const row = await txQueryOne<Record<string, unknown>>(
          tx,
          `INSERT INTO jw_gate_pass_outward (
            gate_pass_no, sr_no, unique_code, item_entry_date, department_name, supplier_id, supplier_name,
            purpose_remarks, transport_details, gate_pass_issue_date, item_id, item_code, item_description,
            item_details, issue_qty, uom, remarks, issue_status, closure_status, expected_return_date, created_by, source,
            requested_by, requested_by_user_id, dc_type, supplier_link_method
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $4, $10, $11, $12, $13, $14, $15, $16, 'Open', 'Open', $17, $18, 'ERP',
                    $19, $20, $21, 'ERP_FORM')
          RETURNING id`,
          [
            gpNo, sr, `${gpNo}-${sr}`, body.item_entry_date, body.department_name, sup.id, sup.supplier_name,
            body.purpose_remarks || null, body.transport_details || null, it?.id ?? null,
            it?.item_code ?? (line.item_code || null), desc, line.item_details || null, line.issue_qty,
            line.uom || it?.uom_code || 'Nos', line.remarks || null, body.expected_return_date || null, req.user!.id,
            requester.name, requester.id, dcType,
          ],
        );
        await ensureRefCode(tx, 'rgp', Number(row!.id), req.user!.id);
        inserted.push((await txQueryOne<Record<string, unknown>>(tx, 'SELECT * FROM jw_gate_pass_outward WHERE id = $1', [row!.id]))!);
        sr++;
      }
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'jw_gate_pass_outward', entityId: inserted[0].id as number,
        entityLabel: gpNo, after: { gate_pass_no: gpNo, lines: inserted },
        message: `Returnable gate pass ${gpNo} created for ${sup.supplier_name} with ${inserted.length} line(s).`,
      });
      return { gate_pass_no: gpNo, lines: inserted };
    });
    invalidateDashboard();
    sendCreated(res, result);
  }),
);

const recordGatePassInwardSchema = z.object({
  /** p3-jw: the reference code typed or scanned; unique_code is the older form's key (same value for sheet lines). */
  ref_code: z.string().trim().max(80).optional().nullable(),
  unique_code: z.string().trim().min(1).max(60).optional().nullable(),
  receive_date: isoDate,
  invoice_no: optText(100),
  receive_qty: jobWorkQtySchema('Receive quantity'),
  /** The unit the quantity was entered in; default the gate pass line's unit. */
  uom: z.string().trim().min(1).max(30).optional().nullable(),
  supplier_id: positiveId.optional().nullable(),
  remarks: optText(2000),
}).strict();

router.post(
  '/gate-pass/inward',
  requirePermission('job_work.issue'),
  idempotent(),
  validateBody(recordGatePassInwardSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof recordGatePassInwardSchema>;
    const created = await withTransaction(async (tx) => {
      const outwardId = await outwardForInward(tx, 'rgp', body.ref_code, async () => {
        if (!body.unique_code) return null;
        const r = await txQueryOne<{ id: number }>(tx, 'SELECT id FROM jw_gate_pass_outward WHERE unique_code = $1', [body.unique_code]);
        if (!r) throw NotFoundError(`Gate pass line ${body.unique_code}`);
        return Number(r.id);
      });
      const out = await txQueryOne<{
        id: number; gate_pass_no: string; unique_code: string; item_description: string; supplier_id: number | null;
        supplier_name: string | null; issue_qty: string; uom: string; closure_status: string;
      }>(tx, 'SELECT * FROM jw_gate_pass_outward WHERE id = $1 FOR UPDATE', [outwardId]);
      if (!out) throw NotFoundError('Gate pass line');
      const f = await fetchOutward(tx, 'rgp', out.id);
      assertInwardAllowed(f, { module: 'rgp', supplierId: body.supplier_id ?? undefined });
      const base = f.base.uom;
      if (!base) throw BusinessRuleError(`Gate pass line ${out.unique_code} has no valid unit ("${out.uom}").`);
      const enteredUom = (body.uom || out.uom).trim();
      const units = f.item.id ? await loadItemUnits(tx, f.item.id) : null;
      const conv = convertQty(units, body.receive_qty, enteredUom, base, 'returned quantity');
      assertWithinBalance(`Gate pass line ${out.unique_code}`, Number(out.issue_qty), f.received.baseQty, conv.qty, f.tolerancePct, out.uom);
      const refCode = await ensureRefCode(tx, 'rgp', out.id, req.user!.id);
      const receiptNo = await nextJobWorkNumber(tx, 'JW_RGP_IN', body.receive_date);
      const row = await txQueryOne<Record<string, unknown>>(
        tx,
        `INSERT INTO jw_gate_pass_inward (
          gate_pass_outward_id, unique_code, receipt_no, receive_date, invoice_no, supplier_id, supplier_name,
          gate_pass_no, item_description, receive_qty, remarks, created_by, source, entered_qty, entered_uom, uom_factor, ref_code
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'ERP', $13, $14, $15, $16)
        RETURNING *`,
        [
          out.id, out.unique_code, receiptNo, body.receive_date, body.invoice_no || null, out.supplier_id,
          out.supplier_name, out.gate_pass_no, out.item_description, conv.qty, body.remarks || null, req.user!.id,
          body.receive_qty, enteredUom, conv.fromPerTo, refCode,
        ],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'POST', entity: 'jw_gate_pass_inward', entityId: row!.id as number, entityLabel: receiptNo,
        before: fetchedSummary(f), after: row,
        message: `Gate pass return ${receiptNo} against ${refCode}: ${body.receive_qty} ${enteredUom}` +
          `${normUom(enteredUom) !== base ? ` = ${conv.qty} ${base} (${conv.factorText})` : ''}; pending ${f.pending.baseQty} -> ${round4(Math.max(f.pending.baseQty - conv.qty, 0))} ${base}.`,
      });
      return row!;
    });
    invalidateDashboard();
    scheduleJobWorkFinalSupplierPass();
    sendCreated(res, created);
  }),
);

router.get(
  '/gate-pass/inward',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const { rows, total, p } = await inwardPage('gate-pass-inward', req.query as Record<string, unknown>);
    sendPage(res, rows, total, p.page, p.pageSize);
  }),
);

/* ============================================================================
 * 4b. ANNEXURE-II REGISTER (derived from the jw tables; verification flag stored)
 * ============================================================================ */

const annexureListSchema = listParamsSchema.extend({
  from: isoDate.optional(),
  to: isoDate.optional(),
  module: z.enum(['conversion', 'fms', 'rgp']).optional(),
  vendor: z.string().trim().max(255).optional(),
  status: z.enum(['open', 'closed']).optional(),
  verified: z.enum(['yes', 'no']).optional(),
  format: z.enum(['json', 'csv', 'xlsx']).default('json'),
});

router.get(
  '/annexure',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const p = annexureListSchema.parse(req.query);
    const conds = ['TRUE'];
    const params: unknown[] = [];
    addSearch('annexure', p.search, conds, params);
    if (p.from) { params.push(p.from); conds.push(`dispatch_date >= $${params.length}::date`); }
    if (p.to) { params.push(p.to); conds.push(`dispatch_date <= $${params.length}::date`); }
    if (p.module) { params.push(p.module); conds.push(`module = $${params.length}`); }
    if (p.vendor) { params.push(`%${p.vendor}%`); conds.push(`job_worker ILIKE $${params.length}`); }
    if (p.status === 'open') conds.push('NOT is_closed');
    if (p.status === 'closed') conds.push('is_closed');
    if (p.verified === 'yes') conds.push('verified');
    if (p.verified === 'no') conds.push('NOT verified');
    const where = conds.join(' AND ');
    const col = (p.sortBy && MODULE_SORT.annexure[p.sortBy]) || DEFAULT_SORT.annexure;
    const order = `${col} ${p.sortDir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, module ASC, record_id DESC`;
    if (p.format !== 'json') {
      if (!req.user!.permissions.has('job_work.export')) {
        throw AuthorizationError('You do not have permission to export Job Work registers (job_work.export).');
      }
      const rows = await query<Record<string, unknown>>(`SELECT * FROM v_jw_annexure_register WHERE ${where} ORDER BY ${order} LIMIT ${EXPORT_ROW_CAP + 1}`, params);
      refuseTruncatedExport(rows.length);
      await audit({
        actor: actorFrom(req), action: 'EXPORT', entity: 'jw_annexure_register', entityLabel: 'Annexure-II register',
        message: `Exported ${rows.length} Annexure-II register row(s) as ${p.format.toUpperCase()}.`,
      });
      await sendExport(res, p.format, 'JobWork-Annexure-II-Register', 'Annexure-II register', MODULE_EXPORT_COLUMNS.annexure, rows);
      return;
    }
    const total = (await queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM v_jw_annexure_register WHERE ${where}`, params))?.n ?? 0;
    const rows = await query(
      `SELECT * FROM v_jw_annexure_register WHERE ${where} ORDER BY ${order} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, (p.page - 1) * p.pageSize],
    );
    sendPage(res, rows, total, p.page, p.pageSize);
  }),
);

const verifySchema = z.object({
  module: z.enum(['conversion', 'fms', 'rgp']),
  record_id: positiveId,
  verified: z.boolean(),
  remarks: optText(1000),
}).strict();

router.post(
  '/annexure/verify',
  requirePermission('job_work.approve'),
  idempotent(),
  validateBody(verifySchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof verifySchema>;
    const saved = await withTransaction(async (tx) => {
      const rec = await txQueryOne<{ ref: string }>(
        tx, 'SELECT ref FROM v_jw_annexure_register WHERE module = $1 AND record_id = $2', [body.module, body.record_id],
      );
      if (!rec) throw NotFoundError('Annexure-II register row');
      const before = await txQueryOne(tx, 'SELECT * FROM jw_annexure_verifications WHERE module = $1 AND record_id = $2 FOR UPDATE', [body.module, body.record_id]);
      const row = await txQueryOne<Record<string, unknown>>(
        tx,
        `INSERT INTO jw_annexure_verifications (module, record_id, record_ref, verified, remarks, verified_by, verified_by_name, verified_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $4 THEN now() ELSE NULL END)
         ON CONFLICT (module, record_id) DO UPDATE SET
           verified = EXCLUDED.verified, remarks = EXCLUDED.remarks, record_ref = EXCLUDED.record_ref,
           verified_by = EXCLUDED.verified_by, verified_by_name = EXCLUDED.verified_by_name,
           verified_at = EXCLUDED.verified_at, updated_at = now()
         RETURNING *`,
        [body.module, body.record_id, rec.ref, body.verified, body.remarks || null, req.user!.id, req.user!.employeeName ?? null],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: body.verified ? 'APPROVE' : 'UNAPPROVE', entity: 'jw_annexure_verifications',
        entityId: row!.id as number, entityLabel: rec.ref, before: before ?? undefined, after: row,
        message: `Annexure-II ${rec.ref} marked ${body.verified ? 'verified' : 'not verified'}${body.remarks ? `: ${body.remarks}` : ''}.`,
      });
      return row!;
    });
    invalidateDashboard();
    sendOk(res, saved);
  }),
);

/* ============================================================================
 * 5. DOCUMENT GENERATION (ANNEXURE-II, DC, GATE PASS)
 * ============================================================================ */

const copySchema = z.enum(['original', 'duplicate', 'triplicate']).catch('original');
function copyOf(req: Request): CopyType {
  return copySchema.parse(req.query.copy);
}

/**
 * Party data from the linked supplier record, or (when an imported sheet row has supplier_id NULL)
 * from the unique active VERIFIED Supplier Master record matching its name key (tolerating trailing dots).
 */
async function partyFor(tx: Queryable, supplierId: number | null, vendorName: string | null): Promise<PartyBlock> {
  const cols = 'id, supplier_name, gst_no, address, city, state, pin_code, mobile_no, email';
  let sup: SupplierRow | null = supplierId
    ? await txQueryOne<SupplierRow>(tx, `SELECT ${cols} FROM suppliers WHERE id = $1`, [supplierId])
    : null;
  if (!sup && vendorName?.trim()) {
    const matches = await txQuery<SupplierRow>(
      tx,
      `WITH cand AS (
         SELECT ${cols}
           FROM suppliers
          WHERE deleted_at IS NULL AND origin = 'MASTER' AND verification_status = 'VERIFIED' AND merged_into_supplier_id IS NULL
            AND rtrim(supplier_name_key(supplier_name), '.') = rtrim(supplier_name_key($1), '.')
         UNION
         SELECT m.id, m.supplier_name, m.gst_no, m.address, m.city, m.state, m.pin_code, m.mobile_no, m.email
           FROM suppliers s
           JOIN suppliers m ON m.id = s.merged_into_supplier_id
          WHERE s.deleted_at IS NULL AND s.merged_into_supplier_id IS NOT NULL
            AND m.deleted_at IS NULL AND m.origin = 'MASTER' AND m.verification_status = 'VERIFIED' AND m.merged_into_supplier_id IS NULL
            AND rtrim(supplier_name_key(s.supplier_name), '.') = rtrim(supplier_name_key($1), '.')
       )
       SELECT DISTINCT ON (id) * FROM cand ORDER BY id LIMIT 2`,
      [vendorName],
    );
    if (matches.length === 1) sup = matches[0]!;
  }
  return partyFromSupplier(sup ?? null, vendorName || '');
}

async function hsnFor(tx: Queryable, item: number | null | { id: number | null; code: string | null }): Promise<string> {
  // p3-jw: a sheet line names its item by code only; the HSN comes from that exact item of the master.
  const ref = typeof item === 'object' && item !== null ? item : { id: item, code: null };
  if (!ref.id && !ref.code) return '';
  const r = await txQueryOne<{ hsn_code: string | null }>(
    tx, 'SELECT hsn_code FROM items WHERE id = jw_item_id_of($1::bigint, $2::text)', [ref.id ?? null, ref.code ?? null],
  );
  return (r?.hsn_code || '').trim();
}
const jw_item = (r: Record<string, any>): { id: number | null; code: string | null } => ({ id: r.item_id ?? null, code: r.item_code ?? null });

type DocModule = 'conversion' | 'fms' | 'rgp';
/** p3-jw: an RGP line sent to a job worker can travel under an Annexure-II too (DC Type JOB_WORK_ANNEXURE_II). */
function docModule(raw: string | undefined, allowRgp = false): DocModule {
  if (raw === 'conversion' || raw === 'fms' || (allowRgp && raw === 'rgp')) return raw;
  throw ValidationError('Invalid module type.', [{ field: 'module', message: allowRgp ? 'Use conversion, fms or rgp.' : 'Use conversion or fms.' }]);
}

interface JobWorkDocSource {
  docNo: string;
  date: unknown;
  process: string;
  transport: string;
  party: PartyBlock;
  lines: JwDocLine[];
  remarks: string;
  preparedBy: string;
}

async function loadJobWorkDocSource(module: DocModule, id: number, userId: number | null = null): Promise<JobWorkDocSource> {
  return withTransaction(async (tx) => {
    if (module === 'conversion') {
      const o = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM jw_conversion_outward WHERE id = $1', [id]);
      if (!o) throw NotFoundError('Conversion record');
      // p3-jw: the line's permanent reference code is printed (assigned now if the line had none).
      const refCode = await ensureRefCode(tx, 'conversion', o.id, userId);
      const baseNote = o.base_uom && normUom(o.uom) !== o.base_uom && o.base_qty !== null ? `= ${Number(o.base_qty)} ${o.base_uom}` : '';
      return {
        docNo: o.challan_no, date: o.outward_date,
        process: o.process_category || o.category || '', transport: '',
        party: await partyFor(tx, o.supplier_id, o.vendor_name),
        lines: [{
          sr_no: 1, item_code: o.item_code || '', description: o.item_name || '', details: baseNote,
          hsn_code: await hsnFor(tx, jw_item(o)), qty: Number(o.outward_qty), uom: o.uom || '',
          weight_kg: normUom(o.uom) === 'KG' ? Number(o.outward_qty) : null, remarks: o.remarks || '', ref_code: refCode,
        }],
        remarks: o.remarks || '', preparedBy: o.requested_by || '',
      };
    }
    if (module === 'rgp') {
      const g = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM jw_gate_pass_outward WHERE id = $1', [id]);
      if (!g) throw NotFoundError('Gate pass record');
      const all = await txQuery<Record<string, any>>(tx, 'SELECT * FROM jw_gate_pass_outward WHERE gate_pass_no = $1 ORDER BY sr_no ASC, id ASC', [g.gate_pass_no]);
      const lines: JwDocLine[] = [];
      for (const [i, r] of all.entries()) {
        lines.push({
          sr_no: i + 1, item_code: r.item_code || '', description: r.item_description || '', details: r.item_details || '',
          hsn_code: await hsnFor(tx, jw_item(r)), qty: Number(r.issue_qty), uom: r.uom || '',
          weight_kg: normUom(r.uom) === 'KG' ? Number(r.issue_qty) : null, remarks: r.remarks || '',
          ref_code: await ensureRefCode(tx, 'rgp', r.id, userId),
        });
      }
      return {
        docNo: g.gate_pass_no, date: g.gate_pass_issue_date || g.item_entry_date,
        process: g.purpose_remarks || '', transport: g.transport_details || '',
        party: await partyFor(tx, g.supplier_id, g.supplier_name),
        lines, remarks: '', preparedBy: g.requested_by || '',
      };
    }
    const first = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM jw_fms_outward WHERE id = $1', [id]);
    if (!first) throw NotFoundError('FMS record');
    const all = await txQuery<Record<string, any>>(tx, 'SELECT * FROM jw_fms_outward WHERE dc_no = $1 ORDER BY sr_no ASC, id ASC', [first.dc_no]);
    const lines: JwDocLine[] = [];
    for (const [i, r] of all.entries()) {
      const nos = Number(r.qty_nos || 0);
      const kg = Number(r.weight_kg || 0);
      lines.push({
        sr_no: i + 1, item_code: r.item_code || '', description: r.item_name || '', details: r.item_details || '',
        hsn_code: await hsnFor(tx, jw_item(r)), qty: nos > 0 ? nos : (kg > 0 ? kg : null), uom: nos > 0 ? 'Nos' : 'Kg',
        weight_kg: kg > 0 ? kg : null, remarks: r.issue_remarks || '', ref_code: await ensureRefCode(tx, 'fms', r.id, userId),
      });
    }
    return {
      docNo: first.dc_no, date: first.issue_actual_date || first.entry_date,
      process: first.process_name || first.group_name || '', transport: first.transport_details || '',
      party: await partyFor(tx, first.supplier_id, first.vendor_name),
      lines, remarks: first.issue_remarks || '', preparedBy: first.issued_by || '',
    };
  });
}

function isoOf(v: unknown): string {
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return v ? String(v).slice(0, 10) : '';
}

async function buildAnnexureIIData(moduleRaw: string | undefined, id: number, copy: CopyType, userId: number | null = null): Promise<AnnexureIIDocumentData> {
  // p3-jw: an RGP line prints an Annexure-II only when its DC Type is the job work challan.
  if (docModule(moduleRaw, true) === 'rgp') {
    const g = await queryOne<{ dc_type: string | null; gate_pass_no: string }>('SELECT dc_type, gate_pass_no FROM jw_gate_pass_outward WHERE id = $1', [id]);
    if (!g) throw NotFoundError('Gate pass record');
    const dcType = g.dc_type ?? DEFAULT_DC_TYPE.rgp;
    if (dcType !== 'JOB_WORK_ANNEXURE_II') {
      throw BusinessRuleError(
        `Gate pass ${g.gate_pass_no} travels under a returnable gate pass (DC Type ${dcType}), not an Annexure-II job work challan: print its gate pass.`,
        { code: 'DC_TYPE_MISMATCH', dcType },
      );
    }
  }
  const src = await loadJobWorkDocSource(docModule(moduleRaw, true), id, userId);
  assertStatutoryParty(src.party, 'Annexure-II', { module: docModule(moduleRaw, true), recordId: id, docNo: src.docNo });
  return {
    company: await loadCompanySettings(), copy, party: src.party, lines: src.lines, remarks: src.remarks,
    challan_no: src.docNo, challan_date: isoOf(src.date), nature_of_processing: src.process,
    transport_name: src.transport, vehicle_no: '',
  };
}

async function buildChallanData(moduleRaw: string | undefined, id: number, copy: CopyType, userId: number | null = null): Promise<DeliveryChallanDocumentData> {
  const src = await loadJobWorkDocSource(docModule(moduleRaw), id, userId);
  assertStatutoryParty(src.party, 'The job work delivery challan', { module: docModule(moduleRaw), recordId: id, docNo: src.docNo });
  return {
    company: await loadCompanySettings(), copy, party: src.party, lines: src.lines, remarks: src.remarks,
    challan_no: src.docNo, challan_date: isoOf(src.date), process_name: src.process,
    transport_name: src.transport, vehicle_no: '', prepared_by: src.preparedBy,
  };
}

async function buildGatePassData(id: number, copy: CopyType, userId: number | null = null): Promise<ReturnableGatePassDocumentData> {
  return withTransaction(async (tx) => {
    const g = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM jw_gate_pass_outward WHERE id = $1', [id]);
    if (!g) throw NotFoundError('Gate pass record');
    const all = await txQuery<Record<string, any>>(tx, 'SELECT * FROM jw_gate_pass_outward WHERE gate_pass_no = $1 ORDER BY sr_no ASC, id ASC', [g.gate_pass_no]);
    const lines: JwDocLine[] = [];
    for (const [i, r] of all.entries()) {
      lines.push({
        sr_no: i + 1, item_code: r.item_code || '', description: r.item_description || '', details: r.item_details || '',
        hsn_code: '', qty: Number(r.issue_qty), uom: r.uom || '', weight_kg: null, remarks: r.remarks || '',
        ref_code: await ensureRefCode(tx, 'rgp', r.id, userId),
      });
    }
    return {
      company: await loadCompanySettings(tx), copy,
      party: await partyFor(tx, g.supplier_id, g.supplier_name),
      lines,
      remarks: '', gate_pass_no: g.gate_pass_no, gate_pass_date: isoOf(g.gate_pass_issue_date || g.item_entry_date),
      expected_return_date: isoOf(g.expected_return_date), purpose: g.purpose_remarks || '',
      transport_name: g.transport_details || '', department: g.department_name || '',
    };
  });
}

function logPrint(req: Request, kind: string, docNo: string, copy: CopyType, format: 'html' | 'pdf'): void {
  void audit({
    actor: actorFrom(req), action: 'PRINT', entity: 'job_work_document', entityLabel: docNo,
    message: `${kind} ${docNo} (${copy} copy) ${format === 'pdf' ? 'downloaded as PDF' : 'opened for printing'}.`,
  });
}

// ── HTML Document Routes ───────────────────────────────────────────────────

router.get(
  '/documents/annexure-ii/:module/:id',
  requirePermission('job_work.print'),
  asyncHandler(async (req, res) => {
    const d = await buildAnnexureIIData(req.params.module, idParam(req), copyOf(req), req.user!.id);
    logPrint(req, 'Annexure-II', d.challan_no, d.copy, 'html');
    sendPrintDocument(res, renderAnnexureIIHtml(d));
  }),
);

router.get(
  '/documents/challan/:module/:id',
  requirePermission('job_work.print'),
  asyncHandler(async (req, res) => {
    const d = await buildChallanData(req.params.module, idParam(req), copyOf(req), req.user!.id);
    logPrint(req, 'Delivery challan', d.challan_no, d.copy, 'html');
    sendPrintDocument(res, renderJobWorkDcHtml(d));
  }),
);

router.get(
  '/documents/gate-pass/:id',
  requirePermission('job_work.print'),
  asyncHandler(async (req, res) => {
    const d = await buildGatePassData(idParam(req), copyOf(req), req.user!.id);
    logPrint(req, 'Returnable gate pass', d.gate_pass_no, d.copy, 'html');
    sendPrintDocument(res, renderGatePassHtml(d));
  }),
);

// ── PDF Routes ─────────────────────────────────────────────────────────────

router.get(
  '/documents/pdf/annexure-ii/:module/:id',
  requirePermission('job_work.print'),
  asyncHandler(async (req, res) => {
    const d = await buildAnnexureIIData(req.params.module, idParam(req), copyOf(req), req.user!.id);
    const pdf = await generatePdfBufferFromHtml(renderAnnexureIIHtml(d));
    logPrint(req, 'Annexure-II', d.challan_no, d.copy, 'pdf');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', attachmentDisposition(`ANNEXURE-II-${d.challan_no}`, 'pdf'));
    res.send(pdf);
  }),
);

router.get(
  '/documents/pdf/challan/:module/:id',
  requirePermission('job_work.print'),
  asyncHandler(async (req, res) => {
    const d = await buildChallanData(req.params.module, idParam(req), copyOf(req), req.user!.id);
    const pdf = await generatePdfBufferFromHtml(renderJobWorkDcHtml(d));
    logPrint(req, 'Delivery challan', d.challan_no, d.copy, 'pdf');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', attachmentDisposition(`DC-${d.challan_no}`, 'pdf'));
    res.send(pdf);
  }),
);

router.get(
  '/documents/pdf/gate-pass/:id',
  requirePermission('job_work.print'),
  asyncHandler(async (req, res) => {
    const d = await buildGatePassData(idParam(req), copyOf(req), req.user!.id);
    const pdf = await generatePdfBufferFromHtml(renderGatePassHtml(d));
    logPrint(req, 'Returnable gate pass', d.gate_pass_no, d.copy, 'pdf');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', attachmentDisposition(`GatePass-${d.gate_pass_no}`, 'pdf'));
    res.send(pdf);
  }),
);
/* ============================================================================
 * 6. GOOGLE SHEETS SYNC & REPLICA
 * ============================================================================ */

router.get(
  '/sync/status',
  requirePermission('job_work.view'),
  asyncHandler(async (_req, res) => {
    sendOk(res, jobWorkSchedulerStatus());
  }),
);

// Ingest from Google Sheets
router.post(
  '/sync/ingest',
  requirePermission('job_work.admin'),
  asyncHandler(async (req, res) => {
    const target = req.query.target as string | undefined;
    if (target !== undefined && !['conversion', 'fms', 'gatePass'].includes(target)) {
      throw ValidationError('target must be conversion, fms or gatePass (or left out for all three).');
    }
    logger.info(`Triggered manual ingest for: ${target || 'ALL'}`);

    // p2-sec: each workflow is applied in one transaction; refused rows are listed as sync issues.
    const result = await exclusiveJobWorkSync(async () => {
      if (target === 'conversion') return { conversion: await ingestConversionSheet() };
      if (target === 'fms') return { fms: await ingestFmsSheet() };
      if (target === 'gatePass') return { gatePass: await ingestGatePassSheet() };
      return ingestAllJobWorkSheets();
    });
    const parts = Object.entries(result) as [string, { status: string; outwardCount: number; inwardCount: number; rejected: number; warnings: number }][];
    const rejected = parts.reduce((n, [, r]) => n + r.rejected, 0);
    const failed = parts.filter(([, r]) => r.status === 'FAILED').map(([k]) => k);
    const message = failed.length > 0
      ? `Job Work ingest: ${failed.join(', ')} could not be applied and nothing of ${failed.length === 1 ? 'it' : 'them'} was changed; see the sync issues.`
      : rejected > 0
        ? `Google Sheets ingested; ${rejected} row(s) were not imported (see the sync issues).`
        : 'Google Sheets ingested successfully';
    await audit({
      actor: actorFrom(req), action: 'SYNC', entity: 'job_work_sync', entityLabel: `Job Work ingest (${target || 'all'})`,
      source: 'GOOGLE_SYNC', result: failed.length === parts.length ? 'FAILURE' : failed.length > 0 || rejected > 0 ? 'PARTIAL' : 'SUCCESS',
      after: result, message: `${message} ${parts.map(([k, r]) => `${k} ${r.status}: ${r.outwardCount} outward, ${r.inwardCount} inward, ${r.rejected} rejected`).join('; ')}.`,
    });

    sendOk(res, { success: failed.length === 0, message, result });
  }),
);

// Mirror to Replica Spreadsheet
router.post(
  '/sync/replica',
  requirePermission('job_work.admin'),
  asyncHandler(async (req, res) => {
    logger.info('Triggered manual replica mirror');
    // p2-sec: refused while Live Sync is OFF (syncToReplicaSheet), and audited either way it ends.
    let result: Awaited<ReturnType<typeof syncToReplicaSheet>>;
    try {
      result = await exclusiveJobWorkSync(() => syncToReplicaSheet());
    } catch (err) {
      await audit({
        actor: actorFrom(req), action: 'EXPORT', entity: 'job_work_replica', entityLabel: 'Job Work replica spreadsheet',
        source: 'GOOGLE_SYNC', result: 'FAILURE',
        message: `Job Work replica mirror refused or failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      throw err;
    }
    await audit({
      actor: actorFrom(req), action: 'EXPORT', entity: 'job_work_replica', entityLabel: 'Job Work replica spreadsheet',
      source: 'GOOGLE_SYNC', result: 'SUCCESS', after: result,
      message: 'Job Work registers mirrored to the replica spreadsheet.',
    });
    sendOk(res, { success: true, message: 'Data mirrored to replica spreadsheet successfully', result });
  }),
);


/* ============================================================================
 * 7. REGISTER EXPORTS (CSV / XLSX)
 * ============================================================================ */
const EXPORT_TYPES: Record<string, { module: JwModule | 'conversion-inward' | 'fms-inward' | 'gate-pass-inward'; title: string }> = {
  conversion: { module: 'conversion', title: 'Conversion & Moulding - outward' },
  'conversion-outward': { module: 'conversion', title: 'Conversion & Moulding - outward' },
  'conversion-inward': { module: 'conversion-inward', title: 'Conversion & Moulding - receipts' },
  fms: { module: 'fms', title: 'Outsourced process (FMS) - outward' },
  'fms-outward': { module: 'fms', title: 'Outsourced process (FMS) - outward' },
  'fms-inward': { module: 'fms-inward', title: 'Outsourced process (FMS) - receipts' },
  'gate-pass': { module: 'rgp', title: 'Returnable gate pass - outward' },
  'gate-pass-outward': { module: 'rgp', title: 'Returnable gate pass - outward' },
  'gate-pass-inward': { module: 'gate-pass-inward', title: 'Returnable gate pass - returns' },
};

const INWARD_EXPORTS = {
  'conversion-inward': {
    columns: [
      { key: 'receipt_no', header: 'Receipt No' }, { key: 'receipt_date', header: 'Receipt Date', type: 'date' as const },
      { key: 'challan_no', header: 'Challan No' }, { key: 'vendor_name', header: 'Job Worker' },
      { key: 'invoice_no', header: 'Invoice No' }, { key: 'item_code', header: 'Item Code' }, { key: 'item_name', header: 'Item' },
      { key: 'received_qty', header: 'Received Qty', type: 'number' as const }, { key: 'uom', header: 'UOM' },
      { key: 'rm_test_cert_status', header: 'RM Test Cert' }, { key: 'qc_required', header: 'QC Required' }, { key: 'source', header: 'Source' },
    ],
  },
  'fms-inward': {
    columns: [
      { key: 'receipt_no', header: 'Receipt No' }, { key: 'receipt_date', header: 'Receipt Date', type: 'date' as const },
      { key: 'unique_code', header: 'Line Code' }, { key: 'delivery_challan_no', header: 'DC No' },
      { key: 'vendor_name', header: 'Job Worker' }, { key: 'invoice_no', header: 'Invoice No' }, { key: 'item_name', header: 'Item' },
      { key: 'received_qty', header: 'Received Nos', type: 'number' as const }, { key: 'net_weight', header: 'Net Weight Kg', type: 'number' as const },
      { key: 'remarks', header: 'Remarks' }, { key: 'source', header: 'Source' },
    ],
  },
  'gate-pass-inward': {
    columns: [
      { key: 'receipt_no', header: 'Receipt No' }, { key: 'receive_date', header: 'Receive Date', type: 'date' as const },
      { key: 'gate_pass_no', header: 'Gate Pass No' }, { key: 'unique_code', header: 'Line Code' },
      { key: 'supplier_name', header: 'Party' }, { key: 'item_description', header: 'Item' },
      { key: 'receive_qty', header: 'Received Qty', type: 'number' as const }, { key: 'invoice_no', header: 'Invoice No' },
      { key: 'remarks', header: 'Remarks' }, { key: 'source', header: 'Source' },
    ],
  },
};

router.get(
  '/export/:type',
  requirePermission('job_work.export'),
  asyncHandler(async (req, res) => {
    const spec = EXPORT_TYPES[req.params.type ?? ''];
    if (!spec) {
      throw ValidationError('Invalid export type.', [{ field: 'type', message: `Use one of: ${Object.keys(EXPORT_TYPES).join(', ')}.` }]);
    }
    const format = z.enum(['csv', 'xlsx']).catch('csv').parse(req.query.format);
    let rows: Record<string, unknown>[];
    let columns;
    // The rows the register shows for the same search, status and filters (it exported every row).
    const q = req.query as Record<string, unknown>;
    if (spec.module === 'conversion' || spec.module === 'fms' || spec.module === 'rgp') {
      const { where, params } = spec.module === 'conversion' ? conversionWhere(conversionListSchema.parse(q))
        : spec.module === 'fms' ? fmsWhere(fmsListSchema.parse(q)) : gatePassWhere(gatePassListSchema.parse(q));
      rows = await query<Record<string, unknown>>(
        `SELECT * FROM ${MODULE_VIEW[spec.module]} WHERE ${where} ORDER BY ${DEFAULT_SORT[spec.module]} DESC NULLS LAST, id DESC LIMIT ${EXPORT_ROW_CAP + 1}`,
        params,
      );
      columns = MODULE_EXPORT_COLUMNS[spec.module];
    } else {
      const register = spec.module as InwardRegister;
      const { where, params } = inwardWhere(register, inwardListSchema.parse(q));
      const { table, order } = INWARD_REGISTERS[register];
      rows = await query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE ${where} ORDER BY ${order} LIMIT ${EXPORT_ROW_CAP + 1}`, params);
      columns = INWARD_EXPORTS[register].columns;
    }
    refuseTruncatedExport(rows.length);
    await audit({
      actor: actorFrom(req), action: 'EXPORT', entity: 'job_work_register', entityLabel: spec.title,
      message: `Exported ${rows.length} row(s) of "${spec.title}" as ${format.toUpperCase()}.`,
    });
    await sendExport(res, format, `JobWork-${req.params.type}`, spec.title, columns, rows);
  }),
);

export default router;
