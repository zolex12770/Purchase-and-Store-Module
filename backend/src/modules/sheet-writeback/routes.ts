/**
 * Admin API of the ERP -> business-sheet write-back (migration 073), mounted at
 * /api/v1/google-sync/writeback. Viewing needs sync.view; switching, running and retrying need
 * sync.admin and are audited.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../../db/index.js';
import { asyncHandler, sendOk, validateQuery, parsedQuery } from '../../core/http.js';
import { NotFoundError, BusinessRuleError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { audit, actorFrom } from '../../core/audit.js';
import { PLANNERS, WRITEBACK_TABS } from './planners.js';
import { runWritebackPass, tabStates, writeGate, MAX_AUTO_ATTEMPTS } from './worker.js';
import { writebackTarget } from './client.js';

const router = Router();

const tabParam = (raw: string): string => {
  const tab = decodeURIComponent(raw);
  if (!PLANNERS[tab]) throw NotFoundError(`Write-back tab "${tab}"`);
  return tab;
};

/* GET /status — per tab: switches, queue counts, last write, last error. */
router.get(
  '/status',
  requirePermission('sync.view'),
  asyncHandler(async (_req, res) => {
    const target = writebackTarget();
    const live = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'google_sync.enabled'");
    const states = await tabStates();
    const counts = await query<{ tab: string; status: string; n: string; oldest: string | null }>(
      `SELECT tab, status, count(*) AS n, min(enqueued_at) AS oldest FROM sheet_writeback_queue GROUP BY tab, status`,
    );
    const last = await query<{ tab: string; synced_at: string }>(
      `SELECT tab, max(synced_at) AS synced_at FROM sheet_writeback_queue WHERE status = 'SYNCED' GROUP BY tab`,
    );
    const lastErr = await query<{ tab: string; last_error: string; record_label: string | null; at: string }>(
      `SELECT DISTINCT ON (tab) tab, last_error, record_label, COALESCE(started_at, enqueued_at) AS at
         FROM sheet_writeback_queue WHERE status = 'FAILED' ORDER BY tab, id DESC`,
    );
    const day = await query<{ tab: string; n: string; conflicts: string }>(
      `SELECT tab, count(*) AS n, count(*) FILTER (WHERE conflicts IS NOT NULL) AS conflicts
         FROM sheet_writeback_queue WHERE status = 'SYNCED' AND synced_at > now() - interval '24 hours' GROUP BY tab`,
    );
    const tabs = await Promise.all(WRITEBACK_TABS.map(async (tab) => {
      const st = states.find((s) => s.sheet_name === tab);
      const c = (status: string) => Number(counts.find((r) => r.tab === tab && r.status === status)?.n ?? 0);
      return {
        tab,
        ownership: tab === 'Requisition' ? 'ERP_OWNED' : 'SHARED',
        liveSyncTab: st?.is_enabled ?? false,
        writebackEnabled: st?.writeback_enabled ?? false,
        blockedBecause: await writeGate(tab),
        pending: c('PENDING'),
        syncing: c('SYNCING'),
        failed: c('FAILED'),
        oldestPendingAt: counts.find((r) => r.tab === tab && r.status === 'PENDING')?.oldest ?? null,
        lastWrittenAt: last.find((r) => r.tab === tab)?.synced_at ?? null,
        writtenLast24h: Number(day.find((r) => r.tab === tab)?.n ?? 0),
        conflictsLast24h: Number(day.find((r) => r.tab === tab)?.conflicts ?? 0),
        lastError: lastErr.find((r) => r.tab === tab) ?? null,
      };
    }));
    sendOk(res, {
      configured: target.configured,
      reason: target.reason ?? null,
      spreadsheetId: target.spreadsheetId,
      liveSync: live?.value === true || live?.value === 'true',
      notWritten: [
        { tab: 'Purchase Indent', reason: 'Every column is an IMPORTRANGE of the Purchase FMS spreadsheet; a written cell would break it.' },
        { tab: 'Purchase Order', reason: 'Every column is an IMPORTRANGE of the Purchase FMS spreadsheet; a written cell would break it.' },
        { tab: 'GRN', reason: 'Every column is a QUERY(IMPORTRANGE) of the store GRN spreadsheet; a written cell would break it.' },
        { tab: 'User Master', reason: 'The tab is an IMPORTRANGE of the HR employee sheet.' },
        { tab: 'Machine', reason: 'The tab is an IMPORTRANGE of the machine list.' },
      ],
      tabs,
    });
  }),
);

/* PATCH /:tab/toggle — switch the tab's write-back on or off. */
router.patch(
  '/:tab/toggle',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const tab = tabParam(req.params.tab);
    const row = await queryOne<{ writeback_enabled: boolean }>(
      'SELECT writeback_enabled FROM google_sheet_mappings WHERE sheet_name = $1', [tab],
    );
    if (!row) throw NotFoundError(`Sheet mapping "${tab}"`);
    const next = !row.writeback_enabled;
    await query('UPDATE google_sheet_mappings SET writeback_enabled = $1 WHERE sheet_name = $2', [next, tab]);
    await audit({
      actor: actorFrom(req), action: 'SYNC_TOGGLE', entity: 'google_sheet_writeback', entityLabel: tab,
      before: { writeback_enabled: row.writeback_enabled }, after: { writeback_enabled: next },
      message: `Write-back to the business-sheet tab "${tab}" switched ${next ? 'ON' : 'OFF'}.` +
        (next ? ' Changes recorded while it was off are written on the next pass (matched rows are updated, never duplicated).' : ' ERP changes keep being recorded and are written when it is switched on again.'),
    });
    sendOk(res, { tab, writebackEnabled: next });
  }),
);

/* POST /:tab/run — write the tab's pending changes now (verified), instead of waiting for the next pass. */
router.post(
  '/:tab/run',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const tab = tabParam(req.params.tab);
    const gate = await writeGate(tab);
    if (gate) throw BusinessRuleError(gate);
    const [result] = await runWritebackPass({ tab, actor: actorFrom(req) });
    sendOk(res, result);
  }),
);

/* POST /:tab/retry-failed — failed entries are retried at the next pass, attempts reset. */
router.post(
  '/:tab/retry-failed',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const tab = tabParam(req.params.tab);
    const rows = await query<{ id: number }>(
      `UPDATE sheet_writeback_queue SET attempts = 0, next_attempt_at = now()
        WHERE tab = $1 AND status = 'FAILED' RETURNING id`, [tab],
    );
    await audit({
      actor: actorFrom(req), action: 'UPDATE', entity: 'google_sheet_writeback', entityLabel: tab,
      after: { retried: rows.length }, message: `${rows.length} failed write-back(s) to "${tab}" queued for retry.`,
    });
    sendOk(res, { tab, retried: rows.length, maxAutomaticAttempts: MAX_AUTO_ATTEMPTS });
  }),
);

/* POST /Requisition/resend-all — every ERP requisition is written again (rows matched, never duplicated). */
router.post(
  '/:tab/resend-all',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const tab = tabParam(req.params.tab);
    if (tab !== 'Requisition') {
      throw BusinessRuleError(`"Re-send all" is offered only for the Requisition tab, which the ERP owns. "${tab}" is shared with people ` +
        'editing the sheet: re-sending every record would overwrite their edits, so only records changed in the ERP are written.');
    }
    const rows = await query<{ record_key: string }>(
      `INSERT INTO sheet_writeback_queue (tab, record_key, record_label, changed_fields)
       SELECT 'Requisition', h.id::text, h.requisition_no, ARRAY['*'] FROM requisition_headers h
       ON CONFLICT (tab, record_key) WHERE status = 'PENDING' DO NOTHING
       RETURNING record_key`,
    );
    await audit({
      actor: actorFrom(req), action: 'UPDATE', entity: 'google_sheet_writeback', entityLabel: tab,
      after: { queued: rows.length }, message: `All requisitions queued for write-back to "${tab}" (${rows.length} new entries).`,
    });
    sendOk(res, { tab, queued: rows.length });
  }),
);

/* GET /entries — the write-back history (newest first). */
const entriesQuery = z.object({
  tab: z.string().optional(),
  status: z.enum(['PENDING', 'SYNCING', 'SYNCED', 'FAILED']).optional(),
  record: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
router.get(
  '/entries',
  requirePermission('sync.view'),
  validateQuery(entriesQuery),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof entriesQuery>>(res);
    const rows = await query(
      `SELECT id, tab, record_key, record_label, changed_fields, status, attempts, last_error, enqueued_at, started_at,
              synced_at, next_attempt_at, sheet_rows, cells_written, verified, conflicts
         FROM sheet_writeback_queue
        WHERE ($1::text IS NULL OR tab = $1) AND ($2::text IS NULL OR status = $2)
          AND ($3::text IS NULL OR record_label ILIKE '%' || $3 || '%' OR record_key = $3)
        ORDER BY id DESC LIMIT $4`,
      [q.tab ?? null, q.status ?? null, q.record ?? null, q.limit],
    );
    sendOk(res, rows);
  }),
);

export default router;
