/**
 * SQL -> Google Sheets business replica: public surface and control tabs.
 *
 * SQL is the primary database. Nothing in this module runs inside a business
 * transaction: a PO/GRN/Requisition write only appends to `google_db_outbox`
 * (one INSERT, via trigger, in the caller's own transaction), and the replica
 * drains that queue afterwards. With the replica disabled, unconfigured or
 * unreachable, business writes are unaffected.
 *
 * The heavy lifting lives next door and is split by cost:
 *   drain.ts     — incremental, batched, cheap; runs every tick
 *   jobs.ts      — full export / index rebuild / reconcile; resumable, paced
 *   reconcile.ts — SQL vs Google comparison
 *
 * What remains here is the control tabs (all `__`-prefixed, never mixed with
 * business data) and the status a human or an API caller asks for.
 */
import { query, execute } from '../../db/index.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { ConflictError } from '../../core/errors.js';
import { BUSINESS_VIEWS } from './views/index.js';
import { headersOf } from './views/types.js';
import {
  ensureTabs, batchWrite, clearTab, listTabs, deleteTabs, sheetRange, columnLetter, googleDbConfig,
} from './client.js';
import {
  queueJob, activeJob, recentJobs, expectedRowCounts, jobProgress, remainingSheetsOf, inPlaceBusy,
} from './jobs.js';
import { countRows } from './rowindex.js';
import { MAX_CHANGE_ATTEMPTS, MAX_ROW_ATTEMPTS } from './drain.js';
import { workerState } from './scheduler.js';
import { isSyncEnabled } from '../google-sync/engine.js';

/* ── Control tabs (technical only — never mixed with business data) ─────────── */

export const SHEET_REGISTRY = '__schema';
export const DATABASE_SYNC = '__sync_state';
export const SYNC_ERRORS = '__sync_errors';
export const SYNC_CONFLICTS = '__sync_conflicts';
export const SYNC_METADATA = '__sync_metadata';
export const SYSTEM_SHEETS = [SYNC_METADATA, SHEET_REGISTRY, DATABASE_SYNC, SYNC_ERRORS, SYNC_CONFLICTS];

/** True while a background job is in flight. */
export async function isReplicaRunning(): Promise<boolean> {
  return (await activeJob()) !== null;
}

/* ── Status ─────────────────────────────────────────────────────────────────── */

export interface ReplicaSheetStatus {
  sheet: string;
  description: string;
  columns: number;
  primaryKey: string[];
  /** True when the tab can be imported back into SQL (planImport/commitImport); false = export only. */
  importable: boolean;
  direction: 'EXPORT_ONLY' | 'EXPORT_AND_IMPORT';
  /** SQL tables a controlled import writes from this tab (empty for an export-only tab). */
  importTables: string[];
  /** Rows the ERP holds for this tab now. */
  sqlRows: number;
  /** Rows Google CONFIRMED holding: the row index, written only after a write returned OK. */
  sheetRows: number;
  /** sqlRows - sheetRows. Non-zero while changes are queued, a job is exporting, or rows failed. */
  difference: number;
  /** Queued changes to tables this tab shows (each may touch it). */
  pendingChanges: number;
  /** Rows Google refused, parked for retry (listed by GET /google-db/failed). */
  failedRows: number;
  /** Changes to this tab's tables that failed to render too often and wait for Retry. */
  deadChanges: number;
  syncStatus: string;
  lastSuccessAt: string | null;
  lastFullExport: string | null;
  lastRowExport: string | null;
  lastError: string | null;
  /** This tab's place in the running export, if any. */
  inJob: 'EXPORTING' | 'WAITING' | 'DONE' | null;
  /** How the running export writes this tab: EXPORT (cleared + rewritten) or REFRESH_IN_PLACE (changed rows only). */
  jobMode: 'EXPORT' | 'REFRESH_IN_PLACE' | null;
}

export interface ReplicaStatus {
  configured: boolean;
  enabled: boolean;
  /** The Live Sync header switch (google_sync.enabled). OFF: nothing is sent; changes stay queued. */
  liveSyncOn: boolean;
  spreadsheetId: string;
  notConfiguredReason: string | null;
  systemOfRecord: 'SQL';
  health: Record<string, unknown> | null;
  job: Record<string, unknown> | null;
  /** The running job's progress: done vs expected rows, elapsed time, STUCK/RUNAWAY warnings. */
  jobProgress: ReturnType<typeof jobProgress> | null;
  /** The most recent job that ended FAILED (retired), when it is newer than the last DONE one. */
  lastFailedJob: { id: number; kind: string; message: string | null; finishedAt: string | null } | null;
  worker: ReturnType<typeof workerState>;
  pendingChanges: number;
  /** Queued changes with an error recorded (waiting to retry, or dead-lettered). */
  failedChanges: number;
  /** Changes dead-lettered after MAX_CHANGE_ATTEMPTS — retried only by Retry. */
  deadChanges: number;
  /** Sheet rows Google refused, parked for retry. */
  failedRows: number;
  limits: { maxChangeAttempts: number; maxRowAttempts: number };
  sheets: ReplicaSheetStatus[];
  controlSheets: string[];
  note: string;
}

/** COUNT of every tab costs ~0.2 s of in-process time on production data; the status polls. */
const COUNT_TTL_MS = 30_000;
let countCache: { at: number; counts: Record<string, number> } | null = null;

async function cachedRowCounts(): Promise<Record<string, number>> {
  if (!env.isTest && countCache && Date.now() - countCache.at < COUNT_TTL_MS) return countCache.counts;
  const counts = await expectedRowCounts();
  countCache = { at: Date.now(), counts };
  return counts;
}

/**
 * Everything an admin screen needs, and nothing else.
 *
 * Deliberately a SUMMARY: counts, timestamps and per-tab state. No sheet
 * contents, no row payloads, no Google data of any kind travels to the browser
 * — a 100,000-row tab must never become a 100,000-row JSON response. Every
 * figure here comes from SQL, so the endpoint answers just as fast when Google
 * is unreachable — and "rows on the sheet" is the row index, which records a row
 * only after Google confirmed the write.
 */
export async function replicaStatus(): Promise<ReplicaStatus> {
  const cfg = googleDbConfig();

  const outbox = await query<{ table_name: string; pending: number; failed: number; dead: number }>(
    `SELECT table_name,
            COUNT(*) FILTER (WHERE attempts < $1)::int                         AS pending,
            COUNT(*) FILTER (WHERE last_error IS NOT NULL)::int                AS failed,
            COUNT(*) FILTER (WHERE attempts >= $1)::int                        AS dead
       FROM google_db_outbox WHERE processed_at IS NULL GROUP BY table_name`,
    [MAX_CHANGE_ATTEMPTS],
  );
  const byTable = new Map(outbox.map((r) => [r.table_name, r]));
  const failedRowCounts = new Map(
    (await query<{ sheet_name: string; n: number }>(
      'SELECT sheet_name, COUNT(*)::int AS n FROM google_db_failed_rows GROUP BY sheet_name',
    )).map((r) => [r.sheet_name, Number(r.n)]),
  );
  const indexCounts = new Map(
    (await query<{ sheet_name: string; n: number }>(
      'SELECT sheet_name, COUNT(*)::int AS n FROM google_db_rows GROUP BY sheet_name',
    )).map((r) => [r.sheet_name, Number(r.n)]),
  );
  const [health] = await query<Record<string, unknown>>('SELECT * FROM google_db_health WHERE id = 1');
  const state = new Map(
    (await query<{ sheet_name: string } & Record<string, unknown>>('SELECT * FROM google_db_state'))
      .map((r) => [r.sheet_name, r]),
  );
  const sqlCounts = await cachedRowCounts();
  const job = await activeJob();
  const progress = job ? jobProgress(job, Date.now(), sqlCounts) : null;
  const remaining = job ? remainingSheetsOf(job) : new Set<string>();
  const [lastFailed] = await query<{ id: number; kind: string; message: string | null; finished_at: string | null }>(
    `SELECT id, kind, message, finished_at FROM google_db_jobs
      WHERE status = 'FAILED'
        AND id > COALESCE((SELECT MAX(id) FROM google_db_jobs WHERE status = 'DONE'), 0)
      ORDER BY id DESC LIMIT 1`,
  );
  const liveSyncOn = await isSyncEnabled().catch(() => false);

  const sum = (pick: 'pending' | 'failed' | 'dead') => outbox.reduce((a, r) => a + Number(r[pick]), 0);

  return {
    configured: cfg.configured,
    enabled: cfg.enabled,
    liveSyncOn,
    spreadsheetId: cfg.spreadsheetId,
    notConfiguredReason: cfg.reason ?? null,
    systemOfRecord: 'SQL',
    health: health ?? null,
    job: (job as unknown as Record<string, unknown>) ?? null,
    jobProgress: progress,
    lastFailedJob: lastFailed
      ? { id: Number(lastFailed.id), kind: lastFailed.kind, message: lastFailed.message, finishedAt: lastFailed.finished_at }
      : null,
    worker: workerState(),
    pendingChanges: sum('pending'),
    failedChanges: sum('failed'),
    deadChanges: sum('dead'),
    failedRows: [...failedRowCounts.values()].reduce((a, b) => a + b, 0),
    limits: { maxChangeAttempts: MAX_CHANGE_ATTEMPTS, maxRowAttempts: MAX_ROW_ATTEMPTS },
    sheets: BUSINESS_VIEWS.map((v) => {
      const s = state.get(v.sheet);
      const tables = [...new Set(v.sources.map((b) => b.table))];
      const sqlRows = sqlCounts[v.sheet] ?? 0;
      const sheetRows = indexCounts.get(v.sheet) ?? 0;
      const importTables = (v.importTargets ?? []).map((t) => t.table);
      return {
        sheet: v.sheet,
        description: v.description,
        columns: v.columns.length,
        primaryKey: v.primaryKey,
        importable: importTables.length > 0,
        direction: importTables.length > 0 ? 'EXPORT_AND_IMPORT' : 'EXPORT_ONLY',
        importTables,
        sqlRows,
        sheetRows,
        difference: sqlRows - sheetRows,
        pendingChanges: tables.reduce((a, t) => a + Number(byTable.get(t)?.pending ?? 0), 0),
        failedRows: failedRowCounts.get(v.sheet) ?? 0,
        deadChanges: tables.reduce((a, t) => a + Number(byTable.get(t)?.dead ?? 0), 0),
        syncStatus: String(s?.sync_status ?? 'NOT_EXPORTED'),
        lastSuccessAt: (s?.last_success_at as string | null) ?? null,
        lastFullExport: (s?.last_full_export as string | null) ?? null,
        lastRowExport: (s?.last_row_export as string | null) ?? null,
        lastError: (s?.last_error as string | null) ?? null,
        inJob: !job || job.kind !== 'FULL_EXPORT' || !progress?.sheets.includes(v.sheet)
          ? null
          : !remaining.has(v.sheet) ? 'DONE' : job.cursor_sheet === v.sheet ? 'EXPORTING' : 'WAITING',
        jobMode: !job || job.kind !== 'FULL_EXPORT' || !progress?.sheets.includes(v.sheet)
          ? null
          : progress.refreshInPlace.includes(v.sheet) || progress.refreshedInPlace.includes(v.sheet)
            ? 'REFRESH_IN_PLACE' : 'EXPORT',
      } satisfies ReplicaSheetStatus;
    }),
    controlSheets: SYSTEM_SHEETS,
    note:
      'SQL is the primary database. Google Sheets is a secondary business replica and a '
      + 'controlled import source for historical data — the ERP runs normally with this off.',
  };
}

/** Refuses a manual action that would talk to Google while Live Sync is OFF (as every other sync does). */
export async function assertLiveSyncOn(what: string): Promise<void> {
  if (!(await isSyncEnabled().catch(() => false))) {
    throw ConflictError(`Google Sheets Live Sync is switched OFF, so ${what} is not done. `
      + 'Changes stay queued and are delivered once Live Sync is switched ON again.');
  }
}

/** The failed list: rows Google refused (parked) and changes dead-lettered after repeated render failures. */
export async function failedItems(opts: { sheet?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const rows = await query<{
    sheet_name: string; row_key: string; error: string; attempts: number; first_failed_at: string; last_failed_at: string;
  }>(
    `SELECT sheet_name, row_key, error, attempts, first_failed_at, last_failed_at
       FROM google_db_failed_rows
      WHERE ($1::text IS NULL OR sheet_name = $1)
      ORDER BY last_failed_at DESC LIMIT $2`,
    [opts.sheet ?? null, limit],
  );
  const sheetTables = opts.sheet ? [...new Set((BUSINESS_VIEWS.find((v) => v.sheet === opts.sheet)?.sources ?? []).map((s) => s.table))] : null;
  const changes = await query<{
    id: number; table_name: string; row_key: string; attempts: number; last_error: string | null; enqueued_at: string;
  }>(
    `SELECT id, table_name, row_key, attempts, last_error, enqueued_at
       FROM google_db_outbox
      WHERE processed_at IS NULL AND last_error IS NOT NULL
        AND ($1::text[] IS NULL OR table_name = ANY($1::text[]))
      ORDER BY enqueued_at DESC LIMIT $2`,
    [sheetTables, limit],
  );
  return {
    rows: rows.map((r) => ({
      sheet: r.sheet_name,
      // The record's identity, in the tab's own key columns (e.g. Requisition ID / Line ID).
      key: r.row_key.split('\u001F').join(' / '),
      error: r.error,
      attempts: Number(r.attempts),
      autoRetry: Number(r.attempts) < MAX_ROW_ATTEMPTS,
      firstFailedAt: r.first_failed_at,
      lastFailedAt: r.last_failed_at,
    })),
    changes: changes.map((c) => ({
      id: Number(c.id), table: c.table_name, key: c.row_key.split('\u001F').join(' / '),
      attempts: Number(c.attempts), deadLettered: Number(c.attempts) >= MAX_CHANGE_ATTEMPTS,
      error: c.last_error, queuedAt: c.enqueued_at,
    })),
  };
}

/** Makes parked rows and dead-lettered changes due again (all, or one tab's). */
export async function resetFailed(sheet?: string): Promise<{ rows: number; changes: number }> {
  // RETURNING, counted: on PGlite the driver's rowCount of an UPDATE is always 0.
  const rows = (await query(
    `UPDATE google_db_failed_rows SET attempts = 0, last_failed_at = now() - interval '1 day'
      WHERE ($1::text IS NULL OR sheet_name = $1) RETURNING 1 AS one`,
    [sheet ?? null],
  )).length;
  const tables = sheet ? [...new Set((BUSINESS_VIEWS.find((v) => v.sheet === sheet)?.sources ?? []).map((s) => s.table))] : null;
  const changes = (await query(
    `UPDATE google_db_outbox SET attempts = 0
      WHERE processed_at IS NULL AND last_error IS NOT NULL
        AND ($1::text[] IS NULL OR table_name = ANY($1::text[]))
      RETURNING id`,
    [tables],
  )).length;
  return { rows, changes };
}

export async function jobHistory(limit = 20) { return recentJobs(limit); }

/* ── Full export (queued, never inline) ─────────────────────────────────────── */

export interface FullExportRequest { actorUserId?: number; sheets?: string[]; pruneLegacy?: boolean }

/**
 * Queues a full export and returns immediately.
 *
 * The brief is explicit that a 16,000-row export must never run inside an HTTP
 * request, a login or startup — and at 100,000 rows the point stops being
 * theoretical. The caller gets a job; the scheduler does the work in slices.
 */
export async function requestFullExport(req: FullExportRequest = {}) {
  const cfg = googleDbConfig();
  if (!cfg.configured) return { queued: false, reason: cfg.reason ?? null, pruned: [], job: null };

  const unknown = (req.sheets ?? []).filter((s) => !BUSINESS_VIEWS.some((v) => v.sheet === s));
  if (unknown.length > 0) {
    return { queued: false, reason: `No such replica tab: ${unknown.join(', ')}.`, pruned: [], job: null };
  }
  // A tab the running job is refreshing in place (or has refreshed) cannot also be
  // cleared and rewritten by it: refused up front, saying why, instead of absorbed.
  const current = await activeJob();
  const busy = current ? inPlaceBusy(current, req.sheets ?? []) : [];
  if (current && busy.length > 0) {
    return {
      queued: false, pruned: [], job: current,
      reason: `Job #${current.id} is refreshing ${busy.join(', ')} in place right now (only changed rows are rewritten, `
        + 'nothing is cleared). Queue the export again when that job has finished.',
    };
  }
  const pruned = req.pruneLegacy ? await pruneLegacyTabs() : [];
  const job = await queueJob('FULL_EXPORT', req.sheets ?? [], req.actorUserId, 'requested by an administrator');
  if (job.kind !== 'FULL_EXPORT') {
    return {
      queued: false, pruned, job,
      reason: `Another background job (#${job.id}, ${job.kind}) is running; queue the export when it has finished.`,
    };
  }
  return { queued: true, reason: null, pruned, job };
}

/**
 * Tabs left behind by the previous 27-tab layout.
 *
 * Listed EXPLICITLY rather than inferred. "Delete every tab I do not recognise"
 * is not a safe rule to run against somebody's spreadsheet — it would take a
 * sheet of hand-kept notes with it.
 */
const RETIRED_TABS = [
  // fourteen lookup tabs, all one SQL table, now one "Lookup & Configuration" tab
  'Department Master', 'Cost Centre Master', 'Machine Master', 'Item Type Master',
  'Main Group Master', 'Sub Main Group Master', 'UOM Master', 'Currency Master',
  'Payment Terms Master', 'PO Type Master', 'Indent Type Master', 'GRN Type Master',
  'State Master', 'City Master',
  // three history tabs plus traceability, now one "History & Audit" tab
  'Indent Approval History', 'Requisition Approval History', 'Audit Log',
  'Transaction Traceability',
  // raw table dumps from the first implementation
  'app_settings', 'google_sync_jobs', 'document_sequences', 'backup_metadata',
];

export async function pruneLegacyTabs(): Promise<string[]> {
  const keep = new Set([...BUSINESS_VIEWS.map((v) => v.sheet), ...SYSTEM_SHEETS]);
  const tabs = await listTabs();
  const doomed = tabs.filter((t) => RETIRED_TABS.includes(t.title) && !keep.has(t.title));
  if (doomed.length === 0) return [];
  await deleteTabs(doomed.map((t) => t.sheetId));
  const titles = doomed.map((t) => t.title);
  await execute('DELETE FROM google_db_rows  WHERE sheet_name = ANY($1)', [titles]);
  await execute('DELETE FROM google_db_state WHERE sheet_name = ANY($1)', [titles]);
  logger.info(`Google replica: removed ${doomed.length} retired tab(s): ${titles.join(', ')}`);
  return titles;
}

/* ── Control tabs ───────────────────────────────────────────────────────────── */

async function writeGrid(sheet: string, rows: string[][]): Promise<void> {
  await clearTab(sheet);
  if (rows.length === 0) return;
  const width = Math.max(1, ...rows.map((r) => r.length));
  await batchWrite([{
    range: sheetRange(sheet, `A1:${columnLetter(width - 1)}${rows.length}`),
    values: rows.map((r) => [...r, ...Array(Math.max(0, width - r.length)).fill('')]),
  }]);
}

/**
 * Refreshes the `__`-prefixed control tabs.
 *
 * These are the ONLY place technical metadata appears. Business tabs carry
 * business columns; the schema, the per-sheet sync state and the held-back
 * import rows live here, where a reader can ignore them.
 */
export async function writeControlSheets(): Promise<void> {
  await ensureTabs(SYSTEM_SHEETS, 12);
  const cfg = googleDbConfig();

  await writeGrid(SYNC_METADATA, [
    ['Property', 'Value'],
    ['System of record', 'SQL (PostgreSQL / PGlite). Google Sheets is a secondary copy.'],
    ['Spreadsheet id', cfg.spreadsheetId],
    ['Business tabs', String(BUSINESS_VIEWS.length)],
    ['Control tabs', String(SYSTEM_SHEETS.length)],
    ['SQL -> Google', 'Continuous, incremental: only changed rows, batched into one write.'],
    ['Google -> SQL', 'Only by an explicit, previewed import. Derived values are recomputed, never imported.'],
    ['Never exported', 'passwords, password hashes, tokens, sessions, audit payload snapshots, sync internals'],
    ['Generated at', new Date().toISOString()],
  ]);

  await writeGrid(SHEET_REGISTRY, [
    ['Sheet', 'Description', 'Primary key', 'Columns', 'Importable', 'SQL tables read'],
    ...BUSINESS_VIEWS.map((v) => [
      v.sheet, v.description, v.primaryKey.join(' + '), String(v.columns.length),
      v.importTargets?.length ? 'Yes' : 'No',
      [...new Set(v.sources.map((s) => s.table))].sort().join(', '),
    ]),
  ]);

  const state = await query<Record<string, unknown>>('SELECT * FROM google_db_state ORDER BY sheet_name');
  const [health] = await query<Record<string, unknown>>('SELECT * FROM google_db_health WHERE id = 1');
  await writeGrid(DATABASE_SYNC, [
    ['Sheet', 'Status', 'SQL rows', 'Sheet rows', 'Last full export', 'Last row export', 'Last import', 'Last error'],
    ...state.map((s) => [
      String(s.sheet_name ?? ''), String(s.sync_status ?? ''),
      String(s.sql_row_count ?? 0), String(s.sheet_row_count ?? 0),
      String(s.last_full_export ?? ''), String(s.last_row_export ?? ''),
      String(s.last_import ?? ''), String(s.last_error ?? ''),
    ]),
    [''],
    ['Replica reachable', String(health?.reachable ?? '')],
    ['Consecutive failures', String(health?.consecutive_failures ?? 0)],
    ['Next attempt at', String(health?.next_attempt_at ?? '')],
    ['Last error', String(health?.last_error ?? '')],
  ]);
}

/** Rows an import refused to apply, so a human can see exactly why. */
export async function writeConflictSheet(
  held: { sheet: string; sheetRow: number; rowKey: string; reason: string }[],
): Promise<void> {
  await ensureTabs([SYNC_CONFLICTS], 8);
  await writeGrid(SYNC_CONFLICTS, [
    ['Sheet', 'Row', 'Record key', 'Why it was NOT applied', 'Recorded at'],
    ...held.map((h) => [h.sheet, String(h.sheetRow), h.rowKey, h.reason, new Date().toISOString()]),
  ]);
}

/** Changes the drain could not push — the dead-letter view, on the sheet. */
export async function writeErrorSheet(): Promise<void> {
  const rows = await query<{
    table_name: string; row_key: string; attempts: number; last_error: string; enqueued_at: string;
  }>(
    `SELECT table_name, row_key, attempts, last_error, enqueued_at
       FROM google_db_outbox
      WHERE processed_at IS NULL AND last_error IS NOT NULL
      ORDER BY enqueued_at DESC LIMIT 500`,
  );
  await ensureTabs([SYNC_ERRORS], 8);
  await writeGrid(SYNC_ERRORS, [
    ['Table', 'Record key', 'Attempts', 'Last error', 'Queued at'],
    ...rows.map((r) => [r.table_name, r.row_key, String(r.attempts), r.last_error ?? '', String(r.enqueued_at)]),
  ]);
}

/** Sheet row counts as this process last recorded them — costs no Google call. */
export async function recordedRowCounts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const v of BUSINESS_VIEWS) out[v.sheet] = await countRows(v.sheet);
  return out;
}

export { headersOf, BUSINESS_VIEWS };
export { drainOutbox } from './drain.js';
export type { DrainResult } from './drain.js';
