/**
 * Admin API of the Purchase FMS CLOSE worker (migrations 115-116), mounted at /api/v1/google-sync/fms-close.
 * Viewing needs sync.view; running and switching need sync.admin (as the Sync admin page) and are audited.
 *   GET  /status          switch, last run, counts, the last 50 lines changed
 *   POST /run-now         { dryRun?: boolean } - a dry run returns what would change and changes nothing
 *   POST /enable | /disable
 */
import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody } from '../../core/http.js';
import { ConflictError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { audit, actorFrom } from '../../core/audit.js';
import { fmsSpreadsheetId } from './reader.js';
import {
  fmsClosedLineCount, fmsCloseRunning, lastFmsCloseDryRun, recentFmsCloseChanges, runFmsClose, MAX_CHANGES,
} from './service.js';
import { ENABLED_KEY, fmsCloseSchedulerStatus, fmsCloseSwitches } from './scheduler.js';

const router = Router();

router.get(
  '/status',
  requirePermission('sync.view'),
  asyncHandler(async (_req, res) => {
    const switches = await fmsCloseSwitches();
    const [last] = await query<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'fms_close.last_run'");
    sendOk(res, {
      enabled: switches.enabled,
      liveSync: switches.liveSync,
      spreadsheetId: await fmsSpreadsheetId(),
      maxChangesPerRun: MAX_CHANGES,
      closedByFmsNow: await fmsClosedLineCount(),
      lastRun: last?.value ?? null,
      lastDryRun: lastFmsCloseDryRun(),
      scheduler: fmsCloseSchedulerStatus(),
      recentChanges: await recentFmsCloseChanges(50),
    });
  }),
);

router.post(
  '/run-now',
  requirePermission('sync.admin'),
  validateBody(z.object({ dryRun: z.boolean().optional() }).default({})),
  asyncHandler(async (req, res) => {
    if (fmsCloseRunning()) throw ConflictError('A Purchase FMS CLOSE run is already in progress.');
    const dryRun = (req.body as { dryRun?: boolean }).dryRun === true;
    const actor = actorFrom(req);
    const result = await runFmsClose({ dryRun, trigger: 'MANUAL', actor });
    await audit({
      actor, action: 'SYNC', entity: 'fms_close', entityLabel: dryRun ? 'Purchase FMS CLOSE dry run' : 'Purchase FMS CLOSE run',
      after: { status: result.status, counts: result.counts, capped: result.capped, warning: result.warning, error: result.error },
      result: result.status === 'FAILED' ? 'FAILURE' : 'SUCCESS',
    });
    sendOk(res, result);
  }),
);

async function setEnabled(enabled: boolean, req: Parameters<typeof actorFrom>[0]): Promise<void> {
  const actor = actorFrom(req);
  const [before] = await query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [ENABLED_KEY]);
  await query(
    `INSERT INTO app_settings (key, value, description, updated_by) VALUES ($1, $2::jsonb, '', $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [ENABLED_KEY, JSON.stringify(enabled), actor.userId ?? null],
  );
  await audit({
    actor, action: 'SETTING_CHANGE', entity: 'app_setting', entityLabel: ENABLED_KEY,
    before: { value: before?.value ?? null }, after: { value: enabled },
  });
}

router.post(
  '/enable',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    await setEnabled(true, req);
    sendOk(res, { enabled: true, message: 'Purchase FMS CLOSE is ON: lines marked CLOSE are closed every 15 minutes.' });
  }),
);

router.post(
  '/disable',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    await setEnabled(false, req);
    sendOk(res, { enabled: false, message: 'Purchase FMS CLOSE is OFF.' });
  }),
);

export default router;
