/**
 * Inventory Database spreadsheet — administrator API (/api/v1/inventory-db).
 *
 * No route does Google work inline: a run, a full re-export or a deep verification is
 * QUEUED and the worker (scheduler.ts) performs it within a minute, so a request never holds
 * the in-process database while Google answers. No route returns sheet contents — only
 * counts, timestamps, per-tab state and failures.
 */
import { Router } from 'express';
import { asyncHandler, sendOk } from '../../core/http.js';
import { requirePermission } from '../../auth/middleware.js';
import { actorFrom, audit } from '../../core/audit.js';
import { execute } from '../../db/index.js';
import { ConflictError } from '../../core/errors.js';
import { exportStatus } from './engine.js';
import { requestRun, tick } from './scheduler.js';
import { invDbConfig } from './config.js';
import { isSyncEnabled } from '../google-sync/engine.js';

const router = Router();

router.get('/status', requirePermission('sync.view'), asyncHandler(async (_req, res) => {
  sendOk(res, await exportStatus());
}));

async function assertActive(): Promise<void> {
  const cfg = invDbConfig();
  if (!cfg.configured) throw ConflictError(cfg.reason ?? 'The Inventory Database spreadsheet is not configured on this server.');
  if (!cfg.enabled) throw ConflictError('The Inventory Database export is switched off on this server (GOOGLE_INV_DB_SYNC_ENABLED).');
  if (!(await isSyncEnabled().catch(() => false))) {
    throw ConflictError('Live Sync is switched off (header switch): no Google sheet is written until it is switched on again.');
  }
}

const action = (kind: 'run' | 'full' | 'verify', label: string) => asyncHandler(async (req, res) => {
  await assertActive();
  await requestRun(kind, req.user?.id ?? null);
  await audit({
    actor: actorFrom(req), action: 'EXPORT', entity: 'inventory_db', entityLabel: 'Inventory Database spreadsheet',
    after: { requested: kind }, message: `${label} requested for the Inventory Database spreadsheet.`,
  });
  // Starts within a minute; the worker's own tick is nudged now (it returns at once if busy).
  void tick();
  sendOk(res, { queued: kind, message: `${label} queued: it starts within a minute; follow it on this page.` });
});

router.post('/run', requirePermission('sync.admin'), action('run', 'An export of the changes'));
router.post('/full-export', requirePermission('sync.admin'), action('full', 'A full re-export'));
router.post('/verify', requirePermission('sync.admin'), action('verify', 'A full read-back verification'));

/** Clears the back-off so failed work is retried at the next tick. */
router.post('/retry', requirePermission('sync.admin'), asyncHandler(async (req, res) => {
  await assertActive();
  await execute(
    `UPDATE inventory_db_failures SET resolution = 'Retry requested', last_failed_at = last_failed_at WHERE resolved_at IS NULL`,
  );
  await requestRun('run', req.user?.id ?? null);
  await audit({
    actor: actorFrom(req), action: 'EXPORT', entity: 'inventory_db', entityLabel: 'Inventory Database spreadsheet',
    after: { requested: 'retry' }, message: 'Retry of failed Inventory Database work requested.',
  });
  void tick();
  sendOk(res, { queued: 'run', message: 'Retry queued: failed tabs are written at the next run.' });
}));

export default router;
