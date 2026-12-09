/**
 * Admin API of the inventory sheet write-back (migration 080), mounted at
 * /api/v1/google-sync/inventory-writeback. Viewing needs sync.view; writing now and retrying need
 * sync.admin and are audited. The switches themselves are app settings (Settings, system.admin); so is the
 * financial year the workbooks hold (migration 130), changed with PUT /financial-year (validated, audited).
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, txQueryOne, withTransaction, type Queryable } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody, validateQuery, parsedQuery } from '../../core/http.js';
import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { audit, auditIn, actorFrom } from '../../core/audit.js';
import { INVENTORY_CATEGORIES, type InventoryCategory } from '../../domain/inventory.js';
import { WRITE_MODEL, isWritable } from '../inventory/writeback-model.js';
import { isFinancialYearLabel } from '../../domain/financial-year.js';
import { readSwitches, writeGate, writeTargets, FINANCIAL_YEAR_KEY } from './config.js';
import { routePendingEntries, applyFinancialYear } from './routing.js';
import { runInventoryWritebackPass, inventoryWritebackSchedulerStatus, MAX_ATTEMPTS } from './worker.js';
import { inventoryReconciliation } from './report.js';

const router = Router();
const STATUSES = ['PENDING', 'SYNCING', 'CONFIRMED', 'FAILED', 'NEEDS_DECISION', 'COVERED_BY_STORE_GRN'] as const;
const categoryEnum = z.enum(INVENTORY_CATEGORIES as unknown as [InventoryCategory, ...InventoryCategory[]]);

/* GET /status — switches, targets, what blocks writing, counts per workbook and status. */
router.get(
  '/status',
  requirePermission('sync.view'),
  asyncHandler(async (_req, res) => {
    await routePendingEntries();
    const switches = await readSwitches();
    const targets = writeTargets();
    const counts = await query<{ category: string | null; status: string; written: boolean; n: number; oldest: string | null }>(
      `SELECT category, status, (written_at IS NOT NULL) AS written, COUNT(*)::int AS n, MIN(enqueued_at)::text AS oldest
         FROM inventory_sheet_outbox GROUP BY 1, 2, 3`,
    );
    const decisions = await query<{ decision_code: string; n: number }>(
      `SELECT decision_code, COUNT(*)::int AS n FROM inventory_sheet_outbox WHERE status = 'NEEDS_DECISION' GROUP BY 1 ORDER BY 2 DESC`,
    );
    const last = await query<{ category: string; written: string | null; confirmed: string | null }>(
      `SELECT category, MAX(written_at)::text AS written, MAX(confirmed_at)::text AS confirmed
         FROM inventory_sheet_outbox WHERE category IS NOT NULL GROUP BY 1`,
    );
    const workbooks = INVENTORY_CATEGORIES.map((c) => {
      const m = WRITE_MODEL[c];
      const n = (status: string, written?: boolean) => counts
        .filter((r) => r.category === c && r.status === status && (written === undefined || r.written === written))
        .reduce((a, r) => a + r.n, 0);
      return {
        category: c,
        switchedOn: switches.categories[c],
        spreadsheetId: targets.ids[c] ?? null,
        registers: [m.outward, m.inward, m.adjustment].map((r) => ({
          tab: r.tab, writable: isWritable(r), why: isWritable(r) ? null : r.notWritable,
        })),
        counts: {
          pending: n('PENDING') + n('SYNCING', false), written: n('SYNCING', true), confirmed: n('CONFIRMED'),
          failed: n('FAILED'), needsDecision: n('NEEDS_DECISION'), coveredByStoreGrn: n('COVERED_BY_STORE_GRN'),
        },
        lastWrittenAt: last.find((l) => l.category === c)?.written ?? null,
        lastConfirmedAt: last.find((l) => l.category === c)?.confirmed ?? null,
      };
    });
    const all = (status: string) => counts.filter((r) => r.status === status).reduce((a, r) => a + r.n, 0);
    sendOk(res, {
      enabled: switches.enabled,
      liveSync: switches.liveSync,
      targetSource: targets.source,
      targetProblem: targets.reason,
      blockedBecause: await writeGate(),
      unrouted: counts.filter((r) => r.category === null && r.status === 'PENDING').reduce((a, r) => a + r.n, 0),
      totals: {
        pending: all('PENDING') + counts.filter((r) => r.status === 'SYNCING' && !r.written).reduce((a, r) => a + r.n, 0),
        written: counts.filter((r) => r.status === 'SYNCING' && r.written).reduce((a, r) => a + r.n, 0),
        confirmed: all('CONFIRMED'), failed: all('FAILED'), needsDecision: all('NEEDS_DECISION'),
        coveredByStoreGrn: all('COVERED_BY_STORE_GRN'),
      },
      storeGrnCovers: switches.storeGrnCovers,
      financialYear: switches.financialYear,
      financialYearProblem: switches.financialYearProblem,
      oldestWaitingAt: counts.filter((r) => ['PENDING', 'FAILED'].includes(r.status)).map((r) => r.oldest).filter(Boolean).sort()[0] ?? null,
      decisions,
      workbooks,
      scheduler: inventoryWritebackSchedulerStatus(),
      maxAttempts: MAX_ATTEMPTS,
    });
  }),
);

/* GET /entries — newest first; filter by status, workbook, item or document. */
const entriesQuery = z.object({
  status: z.enum(STATUSES).optional(),
  category: categoryEnum.optional(),
  search: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
router.get(
  '/entries',
  requirePermission('sync.view'),
  validateQuery(entriesQuery),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof entriesQuery>>(res);
    const rows = await query(
      `SELECT id, movement_type, item_code, item_name, uom, signed_qty::float8 AS signed_qty, doc_type, doc_no, line_ref,
              doc_date::text AS doc_date, marker, category, tab, spreadsheet_id, sheet_row, status, decision_code, attempts,
              next_attempt_at, last_error, verify, enqueued_at, written_at, confirmed_at, confirmed_via, reverses_id
         FROM inventory_sheet_outbox
        WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR category = $2)
          AND ($3::text IS NULL OR item_code ILIKE '%' || $3 || '%' OR doc_no ILIKE '%' || $3 || '%' OR marker ILIKE '%' || $3 || '%')
        ORDER BY id DESC LIMIT $4`,
      [q.status ?? null, q.category ?? null, q.search || null, q.limit],
    );
    sendOk(res, rows);
  }),
);

/*
 * POST /retry — FAILED entries are retried now (attempts reset). NEEDS_DECISION entries are routed again;
 * `category` is the person's decision for an item listed in several workbooks. A retried entry whose row
 * is already on the sheet is checked, not written twice.
 */
const retryBody = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(500),
  category: categoryEnum.optional(),
});
router.post(
  '/retry',
  requirePermission('sync.admin'),
  validateBody(retryBody),
  asyncHandler(async (req, res) => {
    const { ids, category } = req.body as z.infer<typeof retryBody>;
    const failed = await query<{ id: number }>(
      `UPDATE inventory_sheet_outbox SET status = 'PENDING', attempts = 0, next_attempt_at = now()
        WHERE id = ANY($1::bigint[]) AND status = 'FAILED' RETURNING id`,
      [ids],
    );
    const decided = await query<{ id: number }>(
      `UPDATE inventory_sheet_outbox
          SET status = 'PENDING', routed_at = NULL, category = NULL, tab = NULL, decision_code = NULL, last_error = NULL,
              attempts = 0, next_attempt_at = now(),
              details = CASE WHEN $2::text IS NULL THEN details ELSE details || jsonb_build_object('routeCategory', $2::text) END
        WHERE id = ANY($1::bigint[]) AND status = 'NEEDS_DECISION' RETURNING id`,
      [ids, category ?? null],
    );
    if (failed.length + decided.length === 0) throw BusinessRuleError('None of these entries is failed or waiting for a decision.');
    await routePendingEntries();
    // a retried entry dated in another FY waits again as OTHER_FY (routing.ts), never written
    await applyFinancialYear();
    const now = await query<{ id: number; status: string; decision_code: string | null; last_error: string | null }>(
      'SELECT id, status, decision_code, last_error FROM inventory_sheet_outbox WHERE id = ANY($1::bigint[]) ORDER BY id', [ids],
    );
    await audit({
      actor: actorFrom(req), action: 'UPDATE', entity: 'inventory_sheet_writeback', entityLabel: 'Retry',
      after: { ids, category: category ?? null, retried: failed.length, rerouted: decided.length },
      message: `${failed.length} failed and ${decided.length} waiting inventory sheet entr${failed.length + decided.length === 1 ? 'y' : 'ies'} queued again` +
        `${category ? ` (workbook chosen: ${category})` : ''}.`,
    });
    sendOk(res, { retried: failed.length, rerouted: decided.length, entries: now });
  }),
);

/*
 * A register row that only coincides with an ERP movement (decision POSSIBLE_DUPLICATE, parked by the inventory
 * sync — erp-pending.ts) is decided by a person; the ERP movement stays counted until then:
 *   POST /entries/:id/on-sheet      { sheetTxnId, reason }: that row IS the store's copy -> CONFIRMED (MANUAL); the
 *                                   sync then counts the movement once, through the sheet.
 *   POST /entries/:id/not-on-sheet  { reason }: the row(s) are other movements -> back to waiting (the writer may
 *                                   write the ERP row when switched on); those rows are never suggested again.
 */
const onSheetBody = z.object({ sheetTxnId: z.number().int().positive(), reason: z.string().trim().max(500).optional().default('') });
const notOnSheetBody = z.object({ reason: z.string().trim().max(500).optional().default('') });
type DecisionEntry = { id: number; item_code: string; qty: number; doc_no: string; status: string; decision_code: string | null; verify: Record<string, unknown> | null };
async function lockDecisionEntry(tx: Queryable, id: number): Promise<DecisionEntry> {
  const e = await txQueryOne<DecisionEntry>(
    tx,
    `SELECT id, item_code, signed_qty::float8 AS qty, doc_no, status, decision_code, verify
       FROM inventory_sheet_outbox WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (!e) throw NotFoundError('Inventory sheet entry');
  if (!(e.status === 'NEEDS_DECISION' && e.decision_code === 'POSSIBLE_DUPLICATE')) {
    throw BusinessRuleError('Only an entry waiting for a "possible copy in the register" decision can be decided here.');
  }
  return e;
}

router.post(
  '/entries/:id/on-sheet',
  requirePermission('sync.admin'),
  validateBody(onSheetBody),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { sheetTxnId, reason } = req.body as z.infer<typeof onSheetBody>;
    const out = await withTransaction(async (tx) => {
      const e = await lockDecisionEntry(tx, id);
      const row = await txQueryOne<{ id: number; txn_no: string; ref: string | null; txn_date: string; category: string; direction: string; qty: number; code: string }>(
        tx,
        `SELECT t.id, t.txn_no, t.reference_doc_no AS ref, t.txn_date::text AS txn_date, t.category, t.direction,
                t.quantity::float8 AS qty, upper(t.item_code) AS code
           FROM inventory_transactions t WHERE t.id = $1 AND t.origin = 'SHEET' AND t.status = 'POSTED'`,
        [sheetTxnId],
      );
      if (!row) throw ValidationError('That register row is not a posted sheet movement.', [{ field: 'sheetTxnId', message: 'Not a posted sheet movement.' }]);
      if (row.code !== e.item_code.trim().toUpperCase() || row.direction !== (Number(e.qty) < 0 ? 'OUT' : 'IN')
          || Math.abs(Number(row.qty) - Math.abs(Number(e.qty))) >= 0.00005) {
        throw BusinessRuleError('That register row is not the same item, direction and quantity as the ERP movement.');
      }
      const taken = await txQueryOne<{ id: number; doc_no: string }>(
        tx, `SELECT id, doc_no FROM inventory_sheet_outbox WHERE status = 'CONFIRMED' AND (verify ->> 'sheetTxnId') = $1`, [String(row.id)],
      );
      if (taken) throw ConflictError(`That register row is already confirmed as ERP movement ${taken.doc_no}.`);
      await tx.query(
        `UPDATE inventory_sheet_outbox
            SET status = 'CONFIRMED', confirmed_at = now(), confirmed_via = 'MANUAL', decision_code = NULL, last_error = NULL,
                verify = COALESCE(verify, '{}'::jsonb) - 'candidates' || jsonb_build_object(
                  'sheetTxnId', $2::bigint, 'sheetTxnNo', $3::text, 'sheetRef', $4::text, 'sheetDate', $5::text,
                  'category', $6::text, 'decidedBy', $7::bigint, 'reason', $8::text)
          WHERE id = $1`,
        [id, row.id, row.txn_no, row.ref, row.txn_date, row.category, req.user!.id, reason],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'inventory_sheet_writeback', entityId: String(id), entityLabel: e.doc_no,
        before: { status: e.status, decision: e.decision_code },
        after: { status: 'CONFIRMED', confirmedVia: 'MANUAL', sheetTxnId: row.id, sheetRef: row.ref, sheetDate: row.txn_date, category: row.category, reason },
        message: `${e.item_code} ${e.doc_no} ${Number(e.qty)}: confirmed as the store's register entry ${row.ref ?? row.txn_no} ` +
          `(${row.category}, ${row.txn_date}); the inventory sync now counts it once, through the sheet.`,
      });
      return { id, status: 'CONFIRMED', sheetTxnId: row.id };
    });
    sendOk(res, out);
  }),
);

router.post(
  '/entries/:id/not-on-sheet',
  requirePermission('sync.admin'),
  validateBody(notOnSheetBody),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { reason } = req.body as z.infer<typeof notOnSheetBody>;
    const out = await withTransaction(async (tx) => {
      const e = await lockDecisionEntry(tx, id);
      const candidates = Array.isArray(e.verify?.candidates) ? (e.verify!.candidates as Array<{ txnId: number }>) : [];
      const rejected = [
        ...(Array.isArray(e.verify?.rejectedTxnIds) ? (e.verify!.rejectedTxnIds as number[]) : []),
        ...candidates.map((c) => Number(c.txnId)),
      ];
      await tx.query(
        `UPDATE inventory_sheet_outbox
            SET status = 'PENDING', decision_code = NULL, last_error = NULL, next_attempt_at = now(),
                verify = COALESCE(verify, '{}'::jsonb) - 'candidates' || jsonb_build_object('rejectedTxnIds', $2::jsonb)
          WHERE id = $1`,
        [id, JSON.stringify([...new Set(rejected)])],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'inventory_sheet_writeback', entityId: String(id), entityLabel: e.doc_no,
        before: { status: e.status, decision: e.decision_code, candidates },
        after: { status: 'PENDING', rejectedTxnIds: [...new Set(rejected)], reason },
        message: `${e.item_code} ${e.doc_no} ${Number(e.qty)}: the suggested register row(s) are other movements; ` +
          `the ERP movement stays counted and waits to be written.`,
      });
      return { id, status: 'PENDING' };
    });
    sendOk(res, out);
  }),
);

/*
 * PUT /financial-year { financialYear } — the FY the inventory workbooks hold (inventory_sheet_writeback.financial_year,
 * migration 130). A movement dated in another FY is never written: the ones waiting are set aside at once as
 * NEEDS_DECISION / OTHER_FY (after a change back, "retry" routes them again). system.admin, audited.
 */
const financialYearBody = z.object({
  financialYear: z.string().trim().refine((v) => isFinancialYearLabel(v), 'A financial year as YYYY-YY, e.g. 2026-27.'),
});
router.put(
  '/financial-year',
  requirePermission('system.admin'),
  validateBody(financialYearBody),
  asyncHandler(async (req, res) => {
    const { financialYear } = req.body as z.infer<typeof financialYearBody>;
    const before = await readSwitches();
    await query(
      `INSERT INTO app_settings (key, value, description, updated_by, updated_at)
       VALUES ($1, $2::jsonb, $3, $4, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [FINANCIAL_YEAR_KEY, JSON.stringify(financialYear),
        'The financial year the inventory workbooks hold (YYYY-YY). An ERP movement dated in another FY is never written: it waits as NEEDS_DECISION / OTHER_FY.',
        req.user?.id ?? null],
    );
    const setAside = await applyFinancialYear(financialYear);
    await audit({
      actor: actorFrom(req), action: 'SETTING_CHANGE', entity: 'inventory_sheet_writeback', entityLabel: FINANCIAL_YEAR_KEY,
      before: { financialYear: before.financialYear, problem: before.financialYearProblem },
      after: { financialYear, setAside },
      message: `Inventory sheet write-back: the workbooks hold FY ${financialYear}` +
        `${before.financialYear && before.financialYear !== financialYear ? ` (was ${before.financialYear})` : ''}; ` +
        `${setAside} waiting movement(s) dated in another FY set aside (OTHER_FY, never written).`,
    });
    sendOk(res, { financialYear, setAside });
  }),
);

/* POST /run — one pass now, instead of waiting for the next minute. */
router.post(
  '/run',
  requirePermission('sync.admin'),
  asyncHandler(async (req, res) => {
    const gate = await writeGate();
    if (gate) throw BusinessRuleError(gate);
    const result = await runInventoryWritebackPass({ actor: actorFrom(req) });
    if (result.skipped) throw ConflictError(result.skipped);
    sendOk(res, result);
  }),
);

/* GET /reconciliation — ERP live stock against each workbook's live figure, per item. */
const reconQuery = z.object({
  search: z.string().trim().max(100).optional(),
  category: categoryEnum.optional(),
  onlyDifferences: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
router.get(
  '/reconciliation',
  requirePermission('sync.view'),
  validateQuery(reconQuery),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof reconQuery>>(res);
    sendOk(res, await inventoryReconciliation(q));
  }),
);

export default router;
