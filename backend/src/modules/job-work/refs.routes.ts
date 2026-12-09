/**
 * Job Work routes of package p3-jw (mounted on the Job Work router):
 *
 *   GET  /ref-codes/lookup            what an inward form fetches for a typed / scanned code
 *   GET  /dc-types                    DC Type options and their mapping per module
 *   GET  /units/items                 items with their base unit and factors (search)
 *   GET  /units/items/:id             one item's base unit, factors and history
 *   GET  /units/convert               a conversion preview (never stored)
 *   POST /units/factors               create / change a factor            (job_work.config)
 *   POST /units/factors/:id/deactivate                                    (job_work.config)
 *   POST /units/base-unit             set an item's base unit             (job_work.config)
 *   POST /:module/outward/:id/status  CLOSE / REOPEN / CANCEL with reason (job_work.adjust)
 *   GET  /:module/outward/:id/events  the line's status history
 *   POST /:module/inward/:id/correct  correct an ERP receipt with a reason (job_work.edit)
 *   POST /admin/ref-codes/backfill    dry run first, then apply           (Super Admin)
 *   POST /admin/supplier-links        dry run first, then apply           (Super Admin)
 *   GET  /admin/ref-codes/export      exporter settings + pending rows    (job_work.admin)
 *   POST /admin/ref-codes/export      dry run (default) or append         (Super Admin)
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, withSnapshot, txQueryOne } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody, idParam } from '../../core/http.js';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../core/errors.js';
import { requirePermission, requireSuperAdmin } from '../../auth/middleware.js';
import { idempotent } from '../../core/idempotency.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { appCache } from '../../core/cache.js';
import { scheduleJobWorkReplicaMirror } from './scheduler.js';
import { resolveRefCode, ensureRefCode, planRefCodeBackfill, applyRefCodeBackfill, REF_CODE_CONFIRM, OUTWARD_TABLE, MODULE_LABEL, type JwRefModule } from './refcodes.js';
import { fetchOutward, assertInwardAllowed } from './outward-fetch.js';
import { loadItemUnits, setFactor, deactivateFactor, setBaseUnit, convertQty, normUom } from './units.js';
import { planSupplierLinks, applySupplierLinks, SUPPLIER_LINK_CONFIRM } from './supplier-links.js';
import { exportConfig, exportRefCodes, pendingExportRows } from './refcode-export.js';
import { dcTypeOptions } from './dc-types.js';
import { correctReceipt } from './receipt-correction.js';
import { jobWorkQtySchema } from '../../domain/quantity-input.js';

const router = Router();
const moduleSchema = z.enum(['conversion', 'fms', 'rgp']);
const positiveId = z.coerce.number().int().positive();
const hashSchema = z.string().trim().regex(/^[0-9a-f]{64}$/, 'expectedHash is the selectionHash a dry run returned.');

function invalidateDashboard(): void {
  appCache.delete?.('job_work:dashboard_kpis');
  scheduleJobWorkReplicaMirror();
}

/* ── Reference code lookup ─────────────────────────────────────────────────────────────── */

const lookupSchema = z.object({
  code: z.string().trim().min(1).max(80),
  module: moduleSchema.optional(),
  supplier_id: positiveId.optional(),
  item_id: positiveId.optional(),
  purpose: z.enum(['inward', 'view']).default('inward'),
});

router.get(
  '/ref-codes/lookup',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const p = lookupSchema.parse(req.query);
    const out = await withSnapshot(async (tx) => {
      const r = await resolveRefCode(tx, p.code);
      const f = await fetchOutward(tx, r.module, r.recordId, r.registered);
      if (!f.refCode) f.refCode = r.code;
      return f;
    });
    // The form says what it expects; anything else is refused with the reason, never loaded.
    assertInwardAllowed(out, { module: p.module, supplierId: p.supplier_id, itemId: p.item_id, purpose: p.purpose });
    sendOk(res, out);
  }),
);

router.get('/dc-types', requirePermission('job_work.view'), asyncHandler(async (_req, res) => { sendOk(res, dcTypeOptions()); }));

/* ── Units & conversions ──────────────────────────────────────────────────────────────── */

const unitSearchSchema = z.object({ search: z.string().trim().max(100).optional(), with_factors: z.enum(['yes', 'no']).optional() });

router.get(
  '/units/items',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const p = unitSearchSchema.parse(req.query);
    const params: unknown[] = [];
    const conds = ['i.deleted_at IS NULL'];
    if (p.search) { params.push(`%${p.search}%`); conds.push(`(i.item_code ILIKE $${params.length} OR i.item_description ILIKE $${params.length})`); }
    if (p.with_factors === 'yes') conds.push('EXISTS (SELECT 1 FROM item_uom_conversions c WHERE c.item_id = i.id AND c.active)');
    const rows = await query(
      `SELECT i.id, i.item_code, i.item_description, u.code AS item_uom, b.base_uom AS base_override,
              jw_item_base_uom(i.id) AS base_uom,
              (SELECT COUNT(*)::int FROM item_uom_conversions c WHERE c.item_id = i.id AND c.active) AS factors
         FROM items i LEFT JOIN lookups u ON u.id = i.uom_id LEFT JOIN item_base_units b ON b.item_id = i.id
        WHERE ${conds.join(' AND ')}
        ORDER BY factors DESC, i.item_code LIMIT 50`,
      params,
    );
    sendOk(res, rows);
  }),
);

router.get(
  '/units/items/:id',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const units = await withSnapshot((tx) => loadItemUnits(tx, id));
    const history = await query(
      'SELECT * FROM item_uom_conversion_history WHERE item_id = $1 ORDER BY changed_at DESC, id DESC LIMIT 100', [id],
    );
    sendOk(res, { ...units, history });
  }),
);

const convertSchema = z.object({ item_id: positiveId.optional(), qty: z.coerce.number().finite().min(0).max(1e10), from: z.string().trim().min(1).max(30), to: z.string().trim().min(1).max(30) });

router.get(
  '/units/convert',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const p = convertSchema.parse(req.query);
    const r = await withSnapshot(async (tx) => convertQty(p.item_id ? await loadItemUnits(tx, p.item_id) : null, p.qty, p.from, p.to));
    sendOk(res, { ...r, from: normUom(p.from), to: normUom(p.to), input: p.qty });
  }),
);

const factorSchema = z.object({
  item_id: positiveId,
  uom: z.string().trim().min(1).max(30),
  factor: z.union([z.string(), z.number()]),
  reason: z.string().trim().max(500).optional().default(''),
  remarks: z.string().trim().max(500).optional().nullable(),
}).strict();

router.post(
  '/units/factors',
  requirePermission('job_work.config'),
  idempotent(),
  validateBody(factorSchema),
  asyncHandler(async (req, res) => {
    const b = req.body as z.infer<typeof factorSchema>;
    const r = await withTransaction((tx) => setFactor(tx, actorFrom(req), { itemId: b.item_id, uom: b.uom, factor: b.factor, reason: b.reason, remarks: b.remarks }));
    invalidateDashboard();
    sendOk(res, r);
  }),
);

const reasonSchema = z.object({ reason: z.string().trim().max(500).optional().default('') }).strict();

router.post(
  '/units/factors/:id/deactivate',
  requirePermission('job_work.config'),
  validateBody(reasonSchema),
  asyncHandler(async (req, res) => {
    await withTransaction((tx) => deactivateFactor(tx, actorFrom(req), idParam(req), (req.body as { reason: string }).reason));
    invalidateDashboard();
    sendOk(res, { deactivated: true });
  }),
);

const baseUnitSchema = z.object({ item_id: positiveId, base_uom: z.string().trim().min(1).max(30), reason: z.string().trim().max(500).optional().default('') }).strict();

router.post(
  '/units/base-unit',
  requirePermission('job_work.config'),
  validateBody(baseUnitSchema),
  asyncHandler(async (req, res) => {
    const b = req.body as z.infer<typeof baseUnitSchema>;
    const r = await withTransaction((tx) => setBaseUnit(tx, actorFrom(req), b.item_id, b.base_uom, b.reason));
    invalidateDashboard();
    sendOk(res, r);
  }),
);

/* ── Close / reopen / cancel (line level; the document follows its lines) ───────────────── */

const statusSchema = z.object({ action: z.enum(['CLOSE', 'REOPEN', 'CANCEL']), reason: z.string().trim().max(1000).optional().default('') }).strict();

router.post(
  '/:module/outward/:id/status',
  requirePermission('job_work.adjust'),
  idempotent(),
  validateBody(statusSchema),
  asyncHandler(async (req, res) => {
    const module = moduleSchema.parse(req.params.module) as JwRefModule;
    const id = idParam(req);
    const { action, reason } = req.body as z.infer<typeof statusSchema>;
    const actor = actorFrom(req);
    const result = await withTransaction(async (tx) => {
      const lock = await txQueryOne<{ id: number; source: string; erp_status: string | null }>(
        tx, `SELECT id, source, erp_status FROM ${OUTWARD_TABLE[module]} WHERE id = $1 FOR UPDATE`, [id],
      );
      if (!lock) throw NotFoundError(MODULE_LABEL[module]);
      const before = await fetchOutward(tx, module, id);
      const ref = before.refCode ?? before.lineCode ?? `#${id}`;
      let next: string | null;
      if (action === 'CLOSE') {
        if (before.status.isClosed) throw BusinessRuleError(`${ref} is already ${before.status.computed}.`);
        next = 'CLOSED';
      } else if (action === 'REOPEN') {
        if (!before.status.isClosed) throw BusinessRuleError(`${ref} is open (${before.status.computed}); there is nothing to reopen.`);
        if (before.status.computed === 'Cancelled') throw BusinessRuleError(`${ref} is cancelled; a cancelled line and its code are never re-used.`);
        if (before.status.fullyReceived) {
          throw BusinessRuleError(`${ref} is fully received (nothing pending); it stays completed. Correct the receipt instead of reopening the line.`);
        }
        next = 'REOPENED';
      } else {
        if (lock.source !== 'ERP') throw BusinessRuleError(`${ref} comes from the Google Sheet; cancel it in the sheet.`);
        if (before.received.count > 0) throw BusinessRuleError(`${ref} already has ${before.received.count} receipt(s); it cannot be cancelled. Close it instead.`);
        if (before.status.computed === 'Cancelled') throw BusinessRuleError(`${ref} is already cancelled.`);
        next = 'CANCELLED';
      }
      const code = await ensureRefCode(tx, module, id, actor.userId ?? null);
      await tx.query(`UPDATE ${OUTWARD_TABLE[module]} SET erp_status = $2, updated_at = now() WHERE id = $1`, [id, next]);
      if (action === 'CANCEL') {
        await tx.query("UPDATE jw_ref_codes SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE module = $1 AND record_id = $4",
          [module, actor.userId ?? null, reason, id]);
      }
      const after = await fetchOutward(tx, module, id);
      await tx.query(
        `INSERT INTO jw_status_events (module, record_id, ref_code, action, reason, status_before, status_after, pending_base, base_uom, actor_id, actor_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [module, id, code, action, reason, before.status.computed, after.status.computed, before.pending.balanceBase, before.base.uom, actor.userId ?? null, actor.name ?? null],
      );
      await auditIn(tx, {
        actor, action: action === 'CLOSE' ? 'CLOSE' : action === 'REOPEN' ? 'REOPEN' : 'CANCEL', entity: OUTWARD_TABLE[module], entityId: id, entityLabel: code,
        before: { status: before.status.computed, erp_status: before.status.erpStatus, pending: before.pending.balanceBase, unit: before.base.uom },
        after: { status: after.status.computed, erp_status: next },
        message: `${MODULE_LABEL[module]} ${code}: ${action.toLowerCase()} (${before.status.computed} -> ${after.status.computed}` +
          `${action === 'CLOSE' && before.pending.balanceBase > 0 ? `, ${before.pending.balanceBase} ${before.base.uom ?? ''} not received` : ''}). Reason: ${reason}`,
      });
      return after;
    });
    invalidateDashboard();
    sendOk(res, result);
  }),
);

/* ── Correction of an ERP receipt (job_work.edit, with a reason; audited) ─────────────────── */

const correctionSchema = z.object({
  // The one quantity rule for document lines (domain/quantity-input.ts, owner P0 2026-12-01);
  // 0 stays allowed here: an FMS receipt may be corrected by its weight alone.
  qty: jobWorkQtySchema('Corrected quantity', { allowZero: true }),
  uom: z.string().trim().min(1).max(30).optional().nullable(),
  net_weight: jobWorkQtySchema('Net weight', { allowZero: true }).optional(),
  reason: z.string().trim().max(1000).optional().default(''),
}).strict();

router.post(
  '/:module/inward/:id/correct',
  requirePermission('job_work.edit'),
  idempotent(),
  validateBody(correctionSchema),
  asyncHandler(async (req, res) => {
    const module = moduleSchema.parse(req.params.module) as JwRefModule;
    const b = req.body as z.infer<typeof correctionSchema>;
    const row = await withTransaction((tx) => correctReceipt(tx, actorFrom(req), module, idParam(req), { qty: b.qty, uom: b.uom, netWeight: b.net_weight, reason: b.reason }));
    invalidateDashboard();
    sendOk(res, row);
  }),
);

router.get(
  '/:module/outward/:id/events',
  requirePermission('job_work.view'),
  asyncHandler(async (req, res) => {
    const module = moduleSchema.parse(req.params.module);
    const rows = await query('SELECT * FROM jw_status_events WHERE module = $1 AND record_id = $2 ORDER BY created_at DESC, id DESC', [module, idParam(req)]);
    sendOk(res, rows);
  }),
);

/* ── Admin actions: dry run first ─────────────────────────────────────────────────────────── */

const backfillSchema = z.object({
  dryRun: z.boolean().default(true),
  confirm: z.string().optional(),
  expectedHash: hashSchema.optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(200),
}).strict();

router.post(
  '/admin/ref-codes/backfill',
  requireSuperAdmin(),
  validateBody(backfillSchema),
  asyncHandler(async (req, res) => {
    const b = req.body as z.infer<typeof backfillSchema>;
    if (b.dryRun) {
      const plan = await withSnapshot((tx) => planRefCodeBackfill(tx));
      sendOk(res, {
        dryRun: true, totals: plan.totals, selectionHash: plan.selectionHash, confirmText: REF_CODE_CONFIRM,
        mint: plan.rows.filter((r) => r.proposal === 'MINT'), sample: plan.rows.slice(0, b.limit),
      });
      return;
    }
    if (b.confirm !== REF_CODE_CONFIRM) throw ValidationError(`Type the confirmation "${REF_CODE_CONFIRM}" to apply.`, [{ field: 'confirm', message: 'Required.' }]);
    if (!b.expectedHash) throw ValidationError('expectedHash (the dry run\'s selectionHash) is required to apply.', [{ field: 'expectedHash', message: 'Required.' }]);
    const r = await withTransaction((tx) => applyRefCodeBackfill(tx, actorFrom(req), b.expectedHash!));
    invalidateDashboard();
    sendOk(res, { dryRun: false, assigned: r.assigned, reused: r.reused, minted: r.minted, sample: r.codes.slice(0, b.limit) });
  }),
);

const linkSchema = z.object({
  dryRun: z.boolean().default(true),
  confirm: z.string().optional(),
  expectedHash: hashSchema.optional(),
  exclude: z.array(z.string().trim().min(1).max(255)).max(500).default([]),
}).strict();

router.post(
  '/admin/supplier-links',
  requireSuperAdmin(),
  validateBody(linkSchema),
  asyncHandler(async (req, res) => {
    const b = req.body as z.infer<typeof linkSchema>;
    if (b.dryRun) {
      const plan = await withSnapshot((tx) => planSupplierLinks(tx));
      sendOk(res, { dryRun: true, ...plan, confirmText: SUPPLIER_LINK_CONFIRM });
      return;
    }
    if (b.confirm !== SUPPLIER_LINK_CONFIRM) throw ValidationError(`Type the confirmation "${SUPPLIER_LINK_CONFIRM}" to apply.`, [{ field: 'confirm', message: 'Required.' }]);
    if (!b.expectedHash) throw ValidationError('expectedHash (the dry run\'s selectionHash) is required to apply.', [{ field: 'expectedHash', message: 'Required.' }]);
    const r = await withTransaction((tx) => applySupplierLinks(tx, actorFrom(req), b.expectedHash!, b.exclude));
    invalidateDashboard();
    sendOk(res, { dryRun: false, ...r });
  }),
);

router.get(
  '/admin/ref-codes/export',
  requirePermission('job_work.admin'),
  asyncHandler(async (_req, res) => {
    const cfg = await exportConfig();
    const pending = (await queryOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM jw_ref_codes WHERE exported_at IS NULL'))?.n ?? 0;
    sendOk(res, { ...cfg, pending, preview: (await pendingExportRows(5)).map((r) => r.values) });
  }),
);

router.post(
  '/admin/ref-codes/export',
  requireSuperAdmin(),
  validateBody(z.object({ dryRun: z.boolean().default(true), limit: z.coerce.number().int().min(1).max(5000).default(2000) }).strict()),
  asyncHandler(async (req, res) => {
    const b = req.body as { dryRun: boolean; limit: number };
    sendOk(res, await exportRefCodes(actorFrom(req), { dryRun: b.dryRun, limit: b.limit }));
  }),
);

export default router;
