/**
 * Google Sheets Live Sync API (SRS §8).
 *
 * Backs the header toggle, the manual "Sync now" action, sync history, and the
 * conflict log an administrator resolves.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateBody, validateQuery, parsedQuery,
  listQuerySchema, offsetOf, idParam,
} from '../../core/http.js';
import { NotFoundError } from '../../core/errors.js';
import { requirePermission, hasPermission, requireAuth, requireSuperAdmin } from '../../auth/middleware.js';
import { actorFrom, audit } from '../../core/audit.js';
import {
  isSyncEnabled, setSyncEnabled, syncConfig, runSync, isSyncRunning,
} from './engine.js';
import { verifyLiveParity, reconcileMasterData } from './verify.js';
import { reconcileSheetPosAndIndents } from './sheet-po-indent-reconcile.js';
import { syncUserAccountsWithSheet } from './user-sync.js';
import { runWritebackPass, writeGate } from '../sheet-writeback/worker.js';
import { liveSyncSummary } from './live-status.js';

const router = Router();

/** p2-sec: what a sync administrator types to approve an Item Master prune the safety valve held back. */
export const ITEM_PRUNE_CONFIRMATION = 'APPROVE ITEM PRUNE';

/**
 * The spreadsheet id is for the administrators who manage the connection. It used to
 * reach every user who may view the sync status; the others now receive null.
 */
const maySeeSheetId = (req: Request): boolean =>
  hasPermission(req, 'sync.admin') || hasPermission(req, 'system.admin');

/* ── GET /google-sync/status — drives the header toggle ─────────────────────── */

router.get(
  '/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    const cfg = syncConfig();
    const enabled = await isSyncEnabled();

    const lastJob = await queryOne<Record<string, unknown>>(
      `SELECT j.id, j.status, j.trigger_source, j.started_at, j.finished_at, j.duration_ms,
              j.sheets_processed, j.rows_read, j.rows_inserted, j.rows_updated,
              j.rows_skipped, j.rows_rejected, j.conflicts, j.message, j.detail,
              u.employee_name AS actor_name
         FROM google_sync_jobs j
         LEFT JOIN users u ON u.id = j.actor_user_id
        ORDER BY j.started_at DESC LIMIT 1`,
    );

    const unresolved = await queryOne<{ n: string; conflicts: string }>(
      `SELECT COUNT(*) AS n,
              COUNT(*) FILTER (WHERE severity = 'CONFLICT') AS conflicts
         FROM google_sync_errors WHERE resolved_at IS NULL`,
    );

    const mappings = await query(
      `SELECT sheet_name, target_entity, is_enabled, sync_order, notes
         FROM google_sheet_mappings ORDER BY sync_order, sheet_name`,
    );

    sendOk(res, {
      enabled,
      running: isSyncRunning(),
      configured: cfg.configured,
      mode: cfg.mode,
      sheetId: maySeeSheetId(req) ? cfg.sheetId : null,
      // Shown verbatim in the UI when credentials are missing, so the state is
      // explained rather than mysterious.
      notConfiguredReason: cfg.reason ?? null,
      lastJob,
      unresolvedIssues: Number(unresolved?.n ?? 0),
      unresolvedConflicts: Number(unresolved?.conflicts ?? 0),
      mappings,
      // p7/live: the honest state (OFF / UPDATING / ERROR / UP_TO_DATE / DELAYED), the heartbeat,
      // the next run, the newest run's counts and the per-tab switches that are off.
      live: await liveSyncSummary(),
      systemOfRecord: 'SQL',
      note:
        'Google Sheets is a one-way source into SQL. Approved and posted documents are never ' +
        'overwritten by a sheet; divergences are recorded as conflicts for review.',
    });
  }),
);

/* ── GET /google-sync/verify — live parity check across Source, DB, Reference ── */

router.get(
  '/verify',
  requirePermission('sync.view'),
  asyncHandler(async (req, res) => {
    const report = await verifyLiveParity();
    sendOk(res, maySeeSheetId(req) ? report : { ...report, sourceSheetId: null, referenceSheetId: null });
  }),
);

/* ── POST /google-sync/reconcile — confirmed reconciliation with safety backup ── */

router.post(
  '/reconcile',
  requirePermission('sync.admin'),
  validateBody(z.object({
    dryRun: z.boolean().default(true),
    confirmBackup: z.boolean().default(true),
  })),
  asyncHandler(async (req, res) => {
    const { dryRun, confirmBackup } = req.body as { dryRun: boolean; confirmBackup: boolean };
    const outcome = await reconcileMasterData({
      dryRun,
      confirmBackup,
      actor: actorFrom(req),
    });
    sendOk(res, outcome);
  }),
);

router.post(
  '/reconcile-po-indents',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const report = await reconcileSheetPosAndIndents(actorFrom(req));
    sendOk(res, report);
  }),
);

/* ── POST /google-sync/toggle ───────────────────────────────────────────────── */

router.post(
  '/toggle',
  requirePermission('sync.admin'),
  validateBody(z.object({ enabled: z.boolean() })),
  asyncHandler(async (req, res) => {
    const { enabled } = req.body as { enabled: boolean };
    await setSyncEnabled(enabled, actorFrom(req));
    const cfg = syncConfig();

    sendOk(res, {
      enabled,
      configured: cfg.configured,
      message: enabled
        ? cfg.configured
          ? 'Live Sync is ON. Sheets will be synchronised on the configured interval and on demand.'
          : 'Live Sync is ON, but no Google credentials are configured yet, so no data will be pulled.'
        : 'Live Sync is OFF. The ERP continues to operate normally from its own database.',
    });
  }),
);

/* ── POST /google-sync/run ──────────────────────────────────────────────────── */

router.post(
  '/run',
  requirePermission('sync.admin'),
  validateBody(z.object({
    sheets: z.array(z.string()).optional(),
    dryRun: z.boolean().default(false),
    // p2-sec: a sync administrator's explicit approval of an Item Master prune the safety valve held
    // back (engine.ts reconcileItemsMaster); it takes the typed confirmation below.
    approveItemPrune: z.boolean().default(false),
    confirm: z.string().trim().max(40).optional(),
  }).refine((b) => !b.approveItemPrune || b.confirm === ITEM_PRUNE_CONFIRMATION, {
    message: `To approve the Item Master prune, type ${ITEM_PRUNE_CONFIRMATION} to confirm.`, path: ['confirm'],
  })),
  asyncHandler(async (req, res) => {
    const { sheets, dryRun, approveItemPrune } = req.body as { sheets?: string[]; dryRun: boolean; approveItemPrune: boolean };
    const result = await runSync({
      trigger: 'MANUAL', actor: actorFrom(req), sheets, dryRun, approveItemPrune,
    });
    sendOk(res, result);
  }),
);

/* ── POST /google-sync/sync-users (Phase 5A: Purchase Tab User Sync) ────────── */

// p2-rbac (audit UM-01 / AUD-01 / SYNC-07): export-only, Super Admin only, no Live Sync bypass
// (a "force" flag in the body is ignored), and every run is audited. The sheet never changes
// ERP accounts: the old inbound "Account Status" → users.is_active path is gone (user-sync.ts).
router.post(
  '/sync-users',
  requirePermission('sync.admin'),
  requireSuperAdmin(),
  asyncHandler(async (req, res) => {
    const result = await syncUserAccountsWithSheet();
    void audit({
      actor: actorFrom(req), action: 'EXPORT', entity: 'user_directory',
      entityLabel: `Google Sheet tab ${result.tab}`,
      after: { usersExported: result.usersExported, success: result.success },
      result: result.success ? 'SUCCESS' : 'FAILURE',
      message: result.success
        ? `User directory exported to Google Sheets (${result.usersExported} users; export only)`
        : `User directory export to Google Sheets not done: ${result.errors.join('; ').slice(0, 300)}`,
    });
    sendOk(res, result);
  }),
);

/* ── GET /google-sync/jobs ──────────────────────────────────────────────────── */

router.get(
  '/jobs',
  requirePermission('sync.view'),
  validateQuery(listQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listQuerySchema>>(res);
    const total = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM google_sync_jobs');
    const rows = await query(
      `SELECT j.id, j.status, j.trigger_source, j.started_at, j.finished_at, j.duration_ms,
              j.sheets_processed, j.rows_read, j.rows_inserted, j.rows_updated,
              j.rows_skipped, j.rows_rejected, j.conflicts, j.message,
              u.employee_name AS actor_name
         FROM google_sync_jobs j
         LEFT JOIN users u ON u.id = j.actor_user_id
        ORDER BY j.started_at DESC
        LIMIT $1 OFFSET $2`,
      [q.pageSize, offsetOf(q)],
    );
    sendPage(res, rows, Number(total?.n ?? 0), q.page, q.pageSize);
  }),
);

router.get(
  '/jobs/:id',
  requirePermission('sync.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const job = await queryOne<Record<string, unknown>>('SELECT * FROM google_sync_jobs WHERE id = $1', [id]);
    if (!job) throw NotFoundError('Sync job');
    if (!maySeeSheetId(req)) job.sheet_id = null;
    const errors = await query(
      `SELECT id, sheet_name, row_number, column_name, business_key, severity,
              error_code, error_message, raw_value, existing_value, incoming_value,
              resolved_at, resolution, created_at
         FROM google_sync_errors WHERE job_id = $1
        ORDER BY severity, sheet_name, row_number`,
      [id],
    );
    sendOk(res, { ...job, errors });
  }),
);

/* ── GET /google-sync/issues — the conflict/validation log ──────────────────── */

const issueSchema = listQuerySchema.extend({
  severity: z.enum(['ERROR', 'WARNING', 'CONFLICT']).optional(),
  resolved: z.enum(['true', 'false']).default('false'),
  sheet: z.string().trim().max(80).optional(),
});

router.get(
  '/issues',
  requirePermission('sync.view'),
  validateQuery(issueSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof issueSchema>>(res);
    const params: unknown[] = [];
    const conditions: string[] = [];

    conditions.push(q.resolved === 'true' ? 'e.resolved_at IS NOT NULL' : 'e.resolved_at IS NULL');
    if (q.severity) { params.push(q.severity); conditions.push(`e.severity = $${params.length}`); }
    if (q.sheet) { params.push(q.sheet); conditions.push(`e.sheet_name = $${params.length}`); }
    if (q.search) {
      params.push(`%${q.search.toLowerCase()}%`);
      conditions.push(`(lower(e.error_message) LIKE $${params.length} OR lower(COALESCE(e.business_key,'')) LIKE $${params.length})`);
    }
    const where = `WHERE ${conditions.join(' AND ')}`;

    const total = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM google_sync_errors e ${where}`, params,
    );
    params.push(q.pageSize, offsetOf(q));

    const rows = await query(
      `SELECT e.*, u.employee_name AS resolved_by_name
         FROM google_sync_errors e
         LEFT JOIN users u ON u.id = e.resolved_by
         ${where}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    sendPage(res, rows, Number(total?.n ?? 0), q.page, q.pageSize);
  }),
);

/* ── POST /google-sync/issues/:id/resolve ───────────────────────────────────── */

router.post(
  '/issues/:id/resolve',
  requirePermission('sync.admin'),
  validateBody(z.object({ resolution: z.string().trim().min(1, 'Describe how this was resolved.').max(500) })),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { resolution } = req.body as { resolution: string };

    const issue = await queryOne<{ business_key: string | null; error_message: string }>(
      'SELECT business_key, error_message FROM google_sync_errors WHERE id = $1', [id],
    );
    if (!issue) throw NotFoundError('Sync issue');

    await query(
      'UPDATE google_sync_errors SET resolved_at = now(), resolved_by = $2, resolution = $3 WHERE id = $1',
      [id, req.user!.id, resolution],
    );
    await audit({
      actor: actorFrom(req), action: 'SYNC', entity: 'google_sync_error', entityId: id,
      entityLabel: issue.business_key ?? `Issue #${id}`,
      message: `Sync issue marked resolved: ${resolution}`,
    });

    sendOk(res, { resolved: true, message: 'Issue marked as resolved.' });
  }),
);

/* ── PATCH /google-sync/mappings/:sheetName/toggle — toggle sync for a specific sheet ──── */

router.patch(
  '/mappings/:sheetName/toggle',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const sheetName = decodeURIComponent(req.params.sheetName);
    const mapping = await queryOne<{ sheet_name: string; is_enabled: boolean }>(
      'SELECT sheet_name, is_enabled FROM google_sheet_mappings WHERE sheet_name = $1',
      [sheetName],
    );
    if (!mapping) throw NotFoundError(`Sheet mapping "${sheetName}"`);

    const newEnabled = !mapping.is_enabled;
    await query(
      'UPDATE google_sheet_mappings SET is_enabled = $1 WHERE sheet_name = $2',
      [newEnabled, sheetName],
    );

    await audit({
      actor: actorFrom(req),
      action: 'SYNC_TOGGLE',
      entity: 'google_sheet_mapping',
      entityLabel: sheetName,
      after: { is_enabled: newEnabled },
      message: `Live Sync for tab "${sheetName}" switched ${newEnabled ? 'ON' : 'OFF'}.`,
    });

    sendOk(res, {
      sheet_name: sheetName,
      is_enabled: newEnabled,
      message: `Sync for "${sheetName}" is now ${newEnabled ? 'enabled' : 'disabled'}.`,
    });
  }),
);

/* ── POST /google-sync/mappings/:sheetName/sync — run sync for a single sheet ──── */

router.post(
  '/mappings/:sheetName/sync',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const sheetName = decodeURIComponent(req.params.sheetName);
    const mapping = await queryOne<{ sheet_name: string; is_enabled: boolean }>(
      'SELECT sheet_name, is_enabled FROM google_sheet_mappings WHERE sheet_name = $1',
      [sheetName],
    );
    if (!mapping) throw NotFoundError(`Sheet mapping "${sheetName}"`);

    // p4-writeback: "Sync Now" also writes the tab's pending ERP changes (row by row, verified), when
    // its write-back is on. It no longer clears and rewrites the Requisition tab.
    let requisitionExport: unknown = null;
    if (!(await writeGate(sheetName).catch(() => 'not available'))) {
      requisitionExport = (await runWritebackPass({ tab: sheetName, actor: actorFrom(req) }))[0] ?? null;
    }

    const result = await runSync({
      trigger: 'MANUAL',
      actor: actorFrom(req),
      sheets: [sheetName],
      dryRun: false,
      allowWhenDisabled: true, // Manual run on single sheet allowed
    });

    sendOk(res, {
      ...result,
      requisitionExport,
    });
  }),
);

/* ── POST /google-sync/requisitions/export — export ERP requisitions to sheet ──── */

router.post(
  '/requisitions/export',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    // p4-writeback: queue every requisition and write them row by row (matched, never duplicated,
    // never clearing the tab) instead of clearing and rewriting the tab.
    await query(
      `INSERT INTO sheet_writeback_queue (tab, record_key, record_label, changed_fields)
       SELECT 'Requisition', h.id::text, h.requisition_no, ARRAY['*'] FROM requisition_headers h
       ON CONFLICT (tab, record_key) WHERE status = 'PENDING' DO NOTHING`,
    );
    const gate = await writeGate('Requisition');
    const result = gate ? { queued: true, written: false, reason: gate } : (await runWritebackPass({ tab: 'Requisition', actor: actorFrom(req) }))[0];
    sendOk(res, result);
  }),
);

export default router;
