/**
 * Admin API of the Purchase FMS / Store GRN dual write (migration 105), mounted at
 * /api/v1/fms-writeback. Viewing needs sync.view; switching, configuring, running, retrying and
 * the backfill need sync.admin and are audited.
 * Financial year (migration 130): the config names the FY of its two files (financialYear) and the
 * files of earlier FYs (previousFiles); PUT /config refuses a FY listed twice or a file in two FYs.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody } from '../../core/http.js';
import { ValidationError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { audit, actorFrom } from '../../core/audit.js';
import {
  isEnabled, setEnabled, readConfig, writeConfig, fmsConfigSchema, spreadsheetRefusal, configProblems, configuredSpreadsheetIds,
  FORBIDDEN_STATUS_COLUMNS, LIVE_SPREADSHEET_IDS,
} from './config.js';
import { clientProblem } from './client.js';
import { runFmsWritebackPass, previewDocument, backfill, fmsSchedulerStatus, MAX_ATTEMPTS } from './worker.js';
import type { DocType } from './projection.js';

const router = Router();

/* GET /status — switch, targets, queue counts per document type, last errors, last written. */
router.get(
  '/status',
  requirePermission('sync.view'),
  asyncHandler(async (_req, res) => {
    const cfg = await readConfig();
    const counts = await query<{ doc_type: string; status: string; n: string }>(
      'SELECT doc_type, status, count(*) AS n FROM fms_writeback_queue GROUP BY doc_type, status',
    );
    const lastErrors = await query(
      `SELECT id, doc_type, doc_no, status, attempts, last_error, next_attempt_at, enqueued_at
         FROM fms_writeback_queue WHERE last_error IS NOT NULL AND status IN ('PENDING', 'FAILED')
        ORDER BY id DESC LIMIT 10`,
    );
    const recent = await query(
      `SELECT id, doc_type, doc_no, status, attempts, events, last_error, enqueued_at, done_at, result
         FROM fms_writeback_queue ORDER BY id DESC LIMIT 25`,
    );
    const rows = await query<{ tab: string; state: string; n: string }>(
      'SELECT tab, state, count(*) AS n FROM fms_writeback_rows GROUP BY tab, state',
    );
    // documents of a FY no configured file holds (SKIPPED, OTHER_FY), and rows the ERP wrote into a
    // file no FY of the config names any more (their documents FAIL until the config is corrected)
    const otherFy = await queryOne<{ n: string }>(
      "SELECT count(*) AS n FROM fms_writeback_queue WHERE status = 'SKIPPED' AND result ->> 'reason' = 'OTHER_FY'",
    );
    const outside = await queryOne<{ n: string }>(
      `SELECT count(*) AS n FROM fms_writeback_rows
        WHERE state <> 'CLEARED' AND spreadsheet_id IS NOT NULL AND NOT (spreadsheet_id = ANY($1::text[]))`,
      [configuredSpreadsheetIds(cfg)],
    );
    sendOk(res, {
      enabled: await isEnabled(),
      config: cfg,
      financialYear: cfg.financialYear,
      maxAppendRows: cfg.maxAppendRows,
      targets: {
        fms: { spreadsheetId: cfg.fmsSpreadsheetId, refusedBecause: spreadsheetRefusal(cfg.fmsSpreadsheetId) },
        storeGrn: { spreadsheetId: cfg.storeGrnSpreadsheetId, refusedBecause: spreadsheetRefusal(cfg.storeGrnSpreadsheetId) },
        previous: cfg.previousFiles.map((p) => ({
          financialYear: p.financialYear,
          fms: { spreadsheetId: p.fmsSpreadsheetId, refusedBecause: spreadsheetRefusal(p.fmsSpreadsheetId) },
          storeGrn: { spreadsheetId: p.storeGrnSpreadsheetId, refusedBecause: spreadsheetRefusal(p.storeGrnSpreadsheetId) },
        })),
      },
      configProblems: configProblems(cfg),
      skippedOtherFy: Number(otherFy?.n ?? 0),
      ledgerRowsOutsideConfig: Number(outside?.n ?? 0),
      googleProblem: clientProblem(),
      maxAttempts: MAX_ATTEMPTS,
      counts: counts.map((c) => ({ docType: c.doc_type, status: c.status, n: Number(c.n) })),
      writtenRows: rows.map((r) => ({ tab: r.tab, state: r.state, n: Number(r.n) })),
      lastErrors,
      recent,
      scheduler: fmsSchedulerStatus(),
    });
  }),
);

/*
 * POST /enabled { enabled, confirmLive? } — switch the writer on or off. Switching it ON while a
 * target is one of the LIVE spreadsheets needs confirmLive: true (the admin page asks first), so a
 * single click can never start writing to the files the purchase and store teams work in.
 */
router.post(
  '/enabled',
  requirePermission('sync.admin'),
  validateBody(z.object({ enabled: z.boolean(), confirmLive: z.boolean().optional() })),
  asyncHandler(async (req, res) => {
    const { enabled, confirmLive } = req.body as { enabled: boolean; confirmLive?: boolean };
    if (enabled && confirmLive !== true) {
      const cfg = await readConfig();
      const live = configuredSpreadsheetIds(cfg).filter((id) => LIVE_SPREADSHEET_IDS.includes(id));
      if (live.length > 0) {
        throw ValidationError('This switches on writing into the LIVE Purchase FMS / Store GRN spreadsheets. Confirm it (confirmLive: true) to proceed.', [
          { field: 'confirmLive', message: 'Required to write to the live spreadsheets.' },
        ]);
      }
    }
    const before = await isEnabled();
    await setEnabled(enabled, req.user?.id ?? null);
    await audit({
      actor: actorFrom(req), action: 'SYNC_TOGGLE', entity: 'fms_writeback', entityLabel: 'Purchase FMS / Store GRN',
      before: { enabled: before }, after: { enabled },
      message: `Purchase FMS / Store GRN write-back switched ${enabled ? 'ON' : 'OFF'}.` +
        (enabled ? ' Changes recorded while it was off are written on the next pass (matched rows are updated, never duplicated).' : ' ERP changes keep being recorded and are written when it is switched on again.'),
    });
    sendOk(res, { enabled });
  }),
);

/* PUT /config — spreadsheet ids, tab names, status columns, marker, financial year, earlier years' files, maxAppendRows. */
router.put(
  '/config',
  requirePermission('sync.admin'),
  validateBody(fmsConfigSchema.partial()),
  asyncHandler(async (req, res) => {
    const before = await readConfig();
    const next = fmsConfigSchema.parse({ ...before, ...(req.body as object) });
    for (const k of ['fmsStatusColumn', 'storeGrnStatusColumn'] as const) {
      if (FORBIDDEN_STATUS_COLUMNS[k].includes(next[k])) {
        throw ValidationError(`The status column ${next[k]} is one of the columns the ERP writes or the sheet computes.`, [{ field: k, message: 'Choose a column outside the input columns.' }]);
      }
    }
    const problems = configProblems(next);
    if (problems.length > 0) {
      throw ValidationError(`The financial year files are inconsistent: ${problems.map((p) => p.message).join(' ')}`, problems);
    }
    await writeConfig(next, req.user?.id ?? null);
    await audit({
      actor: actorFrom(req), action: 'SETTING_CHANGE', entity: 'fms_writeback', entityLabel: 'fms_writeback.config',
      before, after: next,
      message: before.financialYear !== next.financialYear
        ? `Purchase FMS / Store GRN write-back targets changed: financial year ${before.financialYear} -> ${next.financialYear}.`
        : 'Purchase FMS / Store GRN write-back targets changed.',
    });
    sendOk(res, next);
  }),
);

/* POST /run — one pass now (only while switched on). */
router.post(
  '/run',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const result = await runFmsWritebackPass({ actor: actorFrom(req) });
    sendOk(res, result);
  }),
);

/* POST /retry-failed — FAILED jobs back to PENDING (attempts reset). */
router.post(
  '/retry-failed',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const rows = await query<{ id: string }>(
      `UPDATE fms_writeback_queue SET status = 'PENDING', attempts = 0, next_attempt_at = now()
        WHERE status = 'FAILED' RETURNING id`,
    );
    await audit({
      actor: actorFrom(req), action: 'SYNC', entity: 'fms_writeback', entityLabel: 'retry failed',
      after: { retried: rows.length }, message: `Purchase FMS / Store GRN write-back: ${rows.length} failed job(s) queued again.`,
    });
    sendOk(res, { retried: rows.length });
  }),
);

const docTypeParam = z.enum(['INDENT', 'PO', 'GRN']);

/* GET /preview/:docType/:docId — dry run for one document: target tab, rows and cells. Writes nothing. */
router.get(
  '/preview/:docType/:docId',
  requirePermission('sync.view'),
  asyncHandler(async (req, res) => {
    const docType = docTypeParam.parse(String(req.params.docType).toUpperCase()) as DocType;
    const docId = z.coerce.number().int().positive().parse(req.params.docId);
    sendOk(res, await previewDocument(docType, docId));
  }),
);

/* POST /backfill { dryRun } — every ERP-issued Indent / PO / GRN; the real run only queues. */
router.post(
  '/backfill',
  requirePermission('sync.admin'),
  validateBody(z.object({ dryRun: z.boolean().default(true) })),
  asyncHandler(async (req, res) => {
    const { dryRun } = req.body as { dryRun: boolean };
    const result = await backfill(dryRun);
    if (!dryRun) {
      await audit({
        actor: actorFrom(req), action: 'SYNC', entity: 'fms_writeback', entityLabel: 'backfill',
        after: { indents: result.indents, pos: result.pos, grns: result.grns, queued: result.queued },
        message: `Purchase FMS / Store GRN write-back: ${result.queued} ERP-issued document(s) queued (written only while the write-back is ON).`,
      });
    }
    sendOk(res, result);
  }),
);

export default router;
