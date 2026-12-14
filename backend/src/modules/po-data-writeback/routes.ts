/**
 * Admin API of the ERP -> "P.O Data" register write-back (migration 145), mounted at
 * /api/v1/po-data-writeback. Viewing needs sync.view; switching and running need sync.admin and are audited.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, sendOk, validateBody } from '../../core/http.js';
import { requirePermission } from '../../auth/middleware.js';
import { audit, actorFrom } from '../../core/audit.js';
import { poDataEnabled, setPoDataEnabled, readPoDataConfig, runPoDataPass, poDataStatus } from './worker.js';
import { jobWorkFinalSupplierEnabled, jobWorkFinalSupplierStatus, readJobWorkFinalSupplierConfig, runJobWorkFinalSupplierPass } from '../job-work-writeback/worker.js';

const router = Router();

/* GET /status — switch, target, scheduler state and the last pass (counts, read-back verification). */
router.get(
  '/status',
  requirePermission('sync.view'),
  asyncHandler(async (_req, res) => {
    sendOk(res, { enabled: await poDataEnabled(), config: await readPoDataConfig(), ...poDataStatus() });
  }),
);

/* PUT /enabled — switch the scheduled pass on or off. */
router.put(
  '/enabled',
  requirePermission('sync.admin'),
  validateBody(z.object({ enabled: z.boolean() })),
  asyncHandler(async (req, res) => {
    const { enabled } = req.body as { enabled: boolean };
    const before = await poDataEnabled();
    await setPoDataEnabled(enabled, req.user?.id ?? null);
    await audit({
      actor: actorFrom(req), action: 'SYNC_TOGGLE', entity: 'po_data_sheet', entityLabel: 'P.O Data write-back',
      before: { enabled: before }, after: { enabled }, message: `P.O Data write-back switched ${enabled ? 'ON' : 'OFF'}`,
    });
    sendOk(res, { enabled });
  }),
);

/* POST /run — one pass now. dryRun plans only; force lifts the per-pass size limits. */
router.post(
  '/run',
  requirePermission('sync.admin'),
  validateBody(z.object({ dryRun: z.boolean().default(true), force: z.boolean().default(false) })),
  asyncHandler(async (req, res) => {
    const { dryRun, force } = req.body as { dryRun: boolean; force: boolean };
    sendOk(res, await runPoDataPass({ dryRun, force, actor: actorFrom(req) }));
  }),
);

router.get(
  '/job-work-status',
  requirePermission('sync.view'),
  asyncHandler(async (_req, res) => {
    sendOk(res, {
      enabled: await jobWorkFinalSupplierEnabled(),
      config: await readJobWorkFinalSupplierConfig(),
      ...jobWorkFinalSupplierStatus(),
    });
  }),
);

router.post(
  '/job-work-run',
  requirePermission('sync.admin'),
  validateBody(z.object({ dryRun: z.boolean().default(true), force: z.boolean().default(false) })),
  asyncHandler(async (req, res) => {
    const { dryRun, force } = req.body as { dryRun: boolean; force: boolean };
    sendOk(res, await runJobWorkFinalSupplierPass({ dryRun, force, actor: actorFrom(req) }));
  }),
);

export default router;
