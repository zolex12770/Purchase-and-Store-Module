/**
 * /items/sheet-reconciliation — the Item Master tab against the ERP item master (p3-items).
 *
 *   GET    /                         the report (counts, per-field mismatches, indent types, first rows of each list)
 *   GET    /rows?list=...            one page of a list (missing | extra | duplicates | rowsWithoutCode |
 *                                    dateLikeCodes | mismatches | backfill), so no list is cut off unseen
 *   GET    /export?format=xlsx|csv   every finding, and the backfill plan, as a file
 *   GET    /source                   what the report reads (the live tab, or a bench extract)
 *   POST   /snapshot                 bench only (ITEM_MASTER_SNAPSHOT_UPLOAD=true): an extract of the tab
 *   DELETE /snapshot
 *   POST   /indent-type-backfill/preview        the dry run: what would change, and its fingerprint
 *   POST   /indent-type-backfill/apply          { fingerprint, confirm: "APPLY INDENT TYPES" }
 *   GET    /indent-type-backfill/runs           the applied backfills
 *   GET    /indent-type-backfill/runs/:id/lines every change of one, before and after
 *   POST   /indent-type-backfill/runs/:id/revert { confirm: "REVERT INDENT TYPES" }
 *
 * Reading needs sync.view or item.edit; changing items needs item.edit AND sync.admin.
 */
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler, sendOk, validateBody, validateQuery, parsedQuery, idParam, attachmentDisposition } from '../../core/http.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { actorFrom, audit } from '../../core/audit.js';
import { ValidationError } from '../../core/errors.js';
import { env } from '../../config/env.js';
import { MISMATCH_KINDS } from '../../domain/item-master-sheet.js';
import {
  buildReconciliation, pageOf, REPORT_LISTS, reconciliationCsv, reconciliationWorkbook, sourceStatus,
  setSnapshot, clearSnapshot, itemTabMapping, applyIndentTypeBackfill, listBackfills, backfillLines,
  revertBackfill, forgetReport, APPLY_CONFIRMATION, REVERT_CONFIRMATION, SUMMARY_LIST_LIMIT,
} from './item-sheet-reconciliation.js';

const router = Router();
const canRead = requireAnyPermission('sync.view', 'item.edit');
const canChange = requirePermission('item.edit', 'sync.admin');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 1 } });

const freshSchema = z.object({ fresh: z.enum(['true', 'false']).optional() });

router.get(
  '/',
  canRead,
  validateQuery(freshSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof freshSchema>>(res);
    const { report } = await buildReconciliation({ fresh: q.fresh === 'true' });
    sendOk(res, report, { listLimit: SUMMARY_LIST_LIMIT });
  }),
);

const rowsSchema = z.object({
  list: z.enum(REPORT_LISTS),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
  field: z.string().trim().max(40).optional(),
  kind: z.enum(MISMATCH_KINDS as [string, ...string[]]).optional(),
  action: z.enum(['SET_FROM_SHEET', 'CONFIRM_SHEET', 'CLEAR_UNSOURCED']).optional(),
  active: z.enum(['true', 'false']).optional(),
  search: z.string().trim().max(120).optional(),
});

router.get(
  '/rows',
  canRead,
  validateQuery(rowsSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof rowsSchema>>(res);
    const full = await buildReconciliation();
    const page = pageOf(full, q.list, q);
    sendOk(res, page.rows, {
      total: page.total, page: page.page, pageSize: page.pageSize,
      totalPages: Math.max(1, Math.ceil(page.total / page.pageSize)), source: full.report.source,
    });
  }),
);

const exportSchema = z.object({ format: z.enum(['xlsx', 'csv']).default('xlsx'), fresh: z.enum(['true', 'false']).optional() });

router.get(
  '/export',
  canRead,
  validateQuery(exportSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof exportSchema>>(res);
    const full = await buildReconciliation({ fresh: q.fresh === 'true' });
    const stamp = full.report.generatedAt.slice(0, 16).replace(/[-:T]/g, '');
    const name = `Item Master reconciliation ${stamp}`;
    void audit({
      actor: actorFrom(req), action: 'EXPORT', entity: 'items', entityLabel: 'Item Master sheet reconciliation',
      message: `Exported the Item Master reconciliation (${q.format}) read from ${full.report.source.label}.`,
    });
    if (q.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', attachmentDisposition(name, 'csv'));
      res.send(reconciliationCsv(full));
      return;
    }
    const buf = await reconciliationWorkbook(full);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition(name, 'xlsx'));
    res.send(buf);
  }),
);

router.get('/source', canRead, asyncHandler(async (_req, res) => {
  const { tab } = await itemTabMapping();
  sendOk(res, { tab, ...sourceStatus() });
}));

router.post(
  '/snapshot',
  requirePermission('sync.admin'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw ValidationError('Attach the extract as "file" (a JSON grid of the tab, header row first).');
    let raw: unknown;
    try {
      raw = JSON.parse(req.file.buffer.toString('utf8'));
    } catch {
      throw ValidationError('The extract is not valid JSON.');
    }
    const { tab } = await itemTabMapping();
    const snap = setSnapshot(raw, req.file.originalname || 'extract.json', actorFrom(req), tab);
    void audit({
      actor: actorFrom(req), action: 'IMPORT', entity: 'items', entityLabel: 'Item Master extract (bench)',
      message: `${snap.label} loaded for the Item Master reconciliation (SHA-256 ${snap.sha256.slice(0, 12)}…).`,
    });
    sendOk(res, { label: snap.label, rows: snap.grid.length - 1, sha256: snap.sha256, readAt: snap.readAt });
  }),
);

router.delete('/snapshot', requirePermission('sync.admin'), asyncHandler(async (_req, res) => {
  clearSnapshot();
  sendOk(res, { cleared: true });
}));

router.post(
  '/indent-type-backfill/preview',
  canRead,
  validateBody(z.object({ fresh: z.boolean().optional(), clearUnsourced: z.boolean().optional() }).default({})),
  asyncHandler(async (req, res) => {
    const body = req.body as { fresh?: boolean; clearUnsourced?: boolean };
    const full = await buildReconciliation({ fresh: body.fresh === true, reuse: false, clearUnsourced: body.clearUnsourced === true });
    const { lines, ...plan } = full.plan;
    sendOk(res, {
      ...plan,
      lineCount: lines.length,
      lines: lines.slice(0, SUMMARY_LIST_LIMIT),
      source: full.report.source,
      confirmation: APPLY_CONFIRMATION,
    });
  }),
);

const applySchema = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/, 'The preview\'s fingerprint is required.'),
  confirm: z.string(),
  /** Must match the preview's: the fingerprint of a plan with clearing differs from one without. */
  clearUnsourced: z.boolean().optional(),
});

router.post(
  '/indent-type-backfill/apply',
  canChange,
  validateBody(applySchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof applySchema>;
    if (body.confirm.trim() !== APPLY_CONFIRMATION) {
      throw ValidationError(`Type ${APPLY_CONFIRMATION} to confirm.`, [{ field: 'confirm', message: `Type ${APPLY_CONFIRMATION} to confirm.` }]);
    }
    const result = await applyIndentTypeBackfill(body.fingerprint, actorFrom(req), { clearUnsourced: body.clearUnsourced === true });
    sendOk(res, result);
  }),
);

router.get('/indent-type-backfill/runs', canRead, asyncHandler(async (_req, res) => {
  sendOk(res, await listBackfills());
}));

const linesSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
  action: z.enum(['SET_FROM_SHEET', 'CONFIRM_SHEET', 'CLEAR_UNSOURCED']).optional(),
});

router.get('/indent-type-backfill/runs/:id/lines', canRead, validateQuery(linesSchema), asyncHandler(async (req, res) => {
  const q = parsedQuery<z.infer<typeof linesSchema>>(res);
  const { rows, total } = await backfillLines(idParam(req), q.page, q.pageSize, q.action);
  sendOk(res, rows, { total, page: q.page, pageSize: q.pageSize, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) });
}));

router.post(
  '/indent-type-backfill/runs/:id/revert',
  canChange,
  validateBody(z.object({ confirm: z.string() })),
  asyncHandler(async (req, res) => {
    if ((req.body as { confirm: string }).confirm.trim() !== REVERT_CONFIRMATION) {
      throw ValidationError(`Type ${REVERT_CONFIRMATION} to confirm.`, [{ field: 'confirm', message: `Type ${REVERT_CONFIRMATION} to confirm.` }]);
    }
    const out = await revertBackfill(idParam(req), actorFrom(req));
    forgetReport();
    sendOk(res, out);
  }),
);

export default router;
