/**
 * Background work for the Google replica: full export, index rebuild, reconcile.
 *
 * The rule this module exists to enforce is that NO long Google operation ever
 * runs inside an HTTP request, a login, a page load, or server startup. An
 * export of 16,000 rows — or 100,000 — is a queued job with a resumable cursor,
 * advanced a slice at a time by the scheduler.
 *
 * Two properties make that safe on this stack:
 *
 *  • A slice is bounded by wall-clock budget AND page size, so the ERP's own
 *    requests are never behind a long database read. PGlite runs in-process, so
 *    "one big query" is not a neutral choice — it is a stall for every user.
 *
 *  • The cursor lives in the database, so a restart, a crash or a Google outage
 *    resumes where it stopped instead of starting the export again.
 *
 * A full export writes CONTIGUOUS blocks of rows, so a page of rows is one API
 * call rather than one per row.
 *
 * p3-replica (2026-11-29):
 *
 *  • Pages are read by KEYSET (`WHERE key > last key`), not OFFSET. With OFFSET,
 *    Postgres built and discarded every earlier row for each page: Purchase
 *    Indent's page at row 6,000 took 9 s of in-process time (1.3 s at row 0), so
 *    the export stalled every user for seconds each minute. The page size also
 *    adapts to how long the last page's query took, so no single read is long.
 *
 *  • A RUNAWAY GUARD retires an export that has written more than 3x the rows its
 *    tabs hold, or has spent more than 3 hours of actual slice time. Job #68 wrote
 *    2,379,996 rows for a 6,901-row tab before anyone noticed.
 *
 *  • Only PERMANENT failures (Google refusing the request, access denied) count
 *    towards retiring a job. A DNS or network failure never does: the job simply
 *    resumes when the network is back.
 */
import { query, queryOne, execute } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { BUSINESS_VIEWS, viewBySheet } from './views/index.js';
import {
  buildPagedSql, buildCountSql, buildKeysetSql, buildKeyAtSql, keysetAfter, pageSizeOf,
  type BusinessView,
} from './views/types.js';
import { KEY_SEPARATOR } from './schema.js';
import { cellsOf, headerOf } from './render.js';
import {
  digestOf, setRows, resetSheet, markClean, isDirty, rebuildFromSheet, positionsFor, nextRowNo, FIRST_DATA_ROW,
} from './rowindex.js';
import {
  googleDbConfig, ensureTabs, ensureGrid, batchWrite, clearTab,
  sheetRange, columnLetter, apiCallCount, classifyGoogleError, type TabInfo,
} from './client.js';
import { writeRows, type RowWrite } from './writer.js';

/** Wall-clock budget for one slice. Keeps the ERP's own latency unaffected. */
const SLICE_MS = 8_000;

/** A page query should take about this long; the page size adapts towards it. */
const TARGET_QUERY_MS = 300;
const MIN_PAGE = 50;

/** RUNAWAY: more rows written than this multiple of what the job's tabs hold (+ slack). */
export const RUNAWAY_FACTOR = 3;
const RUNAWAY_SLACK_ROWS = 1_000;
/** RUNAWAY: more slice time than this, in total. */
export const MAX_ACTIVE_MS = 3 * 60 * 60_000;
/** Consecutive PERMANENT failures after which a job is retired. Transient ones never count. */
export const PERMANENT_FAILURES_TO_RETIRE = 5;
/** Status shows STUCK when a running job has written nothing for this long. */
export const STUCK_AFTER_MS = 15 * 60_000;

const yieldLoop = () => new Promise((r) => setImmediate(r));

export type JobKind = 'FULL_EXPORT' | 'REBUILD_INDEX' | 'RECONCILE';
export type JobStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'CANCELLED';

export interface JobDetail {
  completedSheets?: string[];
  cursorKey?: { sheet: string; values: unknown[] } | null;
  expected?: Record<string, number>;
  expectedSheets?: string;
  activeMs?: number;
  lastProgressAt?: string;
  permanentFailures?: number;
  partialDrainedThrough?: number;
  lastFailure?: string;
  lastFailureKind?: string;
  retiredAs?: 'RUNAWAY' | 'GAVE_UP';
  /**
   * Tabs this export REFRESHES IN PLACE instead of clearing and rewriting: queued by
   * a drain for a change that fanned out past the inline limit. Such a tab is read
   * from SQL in the same bounded keyset pages, but only rows whose digest differs
   * from the row index are written, each at the position the index holds — the tab
   * is never cleared, so it stays complete and readable throughout.
   */
  inPlace?: string[];
  /** Tabs of `inPlace` this job has finished refreshing. */
  inPlaceDone?: string[];
  /** How the cursor tab is being written; persisted with the cursor, so a resumed slice never mixes modes. */
  cursorMode?: 'EXPORT' | 'IN_PLACE';
  /** Rows an in-place refresh actually wrote (the rest were already identical). */
  refreshWritten?: number;
  [k: string]: unknown;
}

export interface JobRow {
  id: number;
  kind: JobKind;
  status: JobStatus;
  sheets: string[];
  cursor_sheet: string | null;
  cursor_offset: number;
  total_rows: number;
  done_rows: number;
  api_calls: number;
  detail: JobDetail;
  message: string | null;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
}

function detailOf(job: JobRow): JobDetail {
  const d = job.detail as unknown;
  if (d && typeof d === 'object' && !Array.isArray(d)) return d as JobDetail;
  return {};
}

/**
 * Queues a job, or returns the one already in flight.
 *
 * Only one job may be active at a time — enforced by a partial unique index, so
 * two concurrent requests cannot both start a 100,000-row export.
 *
 * Callers compare the returned job's `kind` (and `sheets`) with what they asked
 * for: while a job of ANOTHER kind is active nothing is folded into it — an index
 * rebuild used to absorb an export request and silently not export.
 */
export async function queueJob(
  kind: JobKind,
  sheets: string[] = [],
  actorUserId?: number,
  message?: string,
  opts: { inPlace?: boolean } = {},
): Promise<JobRow> {
  // In place only for named tabs of an export: "every tab" is always a real export.
  const inPlace = Boolean(opts.inPlace) && kind === 'FULL_EXPORT' && sheets.length > 0;
  const existing = await activeJob();
  if (existing) {
    if (existing.kind !== kind) return existing;
    if (kind === 'FULL_EXPORT') {
      const covered = (s: string) => existing.sheets.length === 0 || existing.sheets.includes(s);
      if (inPlace) {
        // A refresh joins only for tabs the job does not already write: a tab it
        // covers is written from SQL either way (and a tab it has FINISHED is the
        // caller's business — the drain waits for the job rather than hand it over).
        const added = sheets.filter((s) => !covered(s));
        if (added.length === 0) return existing;
        const detail = detailOf(existing);
        const inPlaceNow = [...new Set([...(detail.inPlace ?? []), ...added])];
        await execute(
          `UPDATE google_db_jobs
              SET sheets = $2,
                  detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('inPlace', $3::jsonb)
            WHERE id = $1`,
          [existing.id, [...existing.sheets, ...added], JSON.stringify(inPlaceNow)],
        );
        existing.sheets = [...existing.sheets, ...added];
        existing.detail = { ...detail, inPlace: inPlaceNow };
        return existing;
      }
      // An explicit export (an administrator, a missing or never-exported tab) clears
      // and rewrites: a requested tab the job has not started yet is withdrawn from
      // in-place refresh, atomically (a slice decides a tab's mode, reading this list
      // fresh, only when it starts the tab).
      const requested = sheets.length === 0 ? BUSINESS_VIEWS.map((v) => v.sheet) : sheets;
      // (A tab already being refreshed, or finished, stays as it is — requestFullExport
      // refuses such a request up front, saying so, rather than absorb it silently.)
      await execute(
        `UPDATE google_db_jobs
            SET detail = jsonb_set(detail, '{inPlace}', COALESCE((
                  SELECT jsonb_agg(x)
                    FROM jsonb_array_elements_text(detail->'inPlace') x
                   WHERE NOT (x = ANY($2::text[]))
                      OR (x = cursor_sheet AND cursor_offset > 0)
                      OR COALESCE(detail->'completedSheets', '[]'::jsonb) ? x
                ), '[]'::jsonb))
          WHERE id = $1 AND jsonb_typeof(detail->'inPlace') = 'array'`,
        [existing.id, requested],
      );
    }
    // Fold the newly requested tabs into the running job rather than refusing:
    // a drain that defers two tabs while an export is running should still get
    // those tabs exported. An EMPTY list means every tab — it widens the job to
    // all tabs (it used to add nothing, so "export everything" became a no-op
    // while a one-tab export was running).
    if (existing.sheets.length > 0) {
      const merged = sheets.length === 0 ? [] : [...new Set([...existing.sheets, ...sheets])];
      if (merged.length !== existing.sheets.length || sheets.length === 0) {
        await execute('UPDATE google_db_jobs SET sheets = $2 WHERE id = $1', [existing.id, merged]);
        existing.sheets = merged;
      }
    }
    return existing;
  }
  const row = await queryOne<JobRow>(
    `INSERT INTO google_db_jobs (kind, sheets, actor_user_id, message, detail)
     VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *`,
    [kind, sheets, actorUserId ?? null, message ?? null, JSON.stringify(inPlace ? { inPlace: sheets } : {})],
  );
  logger.info(
    `Google replica: queued ${kind}${sheets.length ? ` for ${sheets.join(', ')}` : ' (all tabs)'}`
    + `${inPlace ? ' (refresh in place: only changed rows are written, nothing is cleared)' : ''}.`,
  );
  return row!;
}

/**
 * Tabs of `sheets` (empty = every tab) that `job` is refreshing in place right now
 * or has refreshed already — an explicit export of them cannot be folded into it.
 */
export function inPlaceBusy(job: JobRow, sheets: string[] = []): string[] {
  if (job.kind !== 'FULL_EXPORT') return [];
  const d = detailOf(job);
  const inPlace = new Set(d.inPlace ?? []);
  const done = new Set(d.inPlaceDone ?? []);
  const wanted = sheets.length === 0 ? BUSINESS_VIEWS.map((v) => v.sheet) : sheets;
  return wanted.filter((s) => done.has(s)
    || (inPlace.has(s) && s === job.cursor_sheet && Number(job.cursor_offset) > 0 && d.cursorMode === 'IN_PLACE'));
}

export async function activeJob(): Promise<JobRow | null> {
  return queryOne<JobRow>(
    `SELECT * FROM google_db_jobs WHERE status IN ('QUEUED','RUNNING') ORDER BY id LIMIT 1`,
  );
}

export async function recentJobs(limit = 20): Promise<JobRow[]> {
  return query<JobRow>('SELECT * FROM google_db_jobs ORDER BY id DESC LIMIT $1', [limit]);
}

/** A stopped export leaves its tab part-written: say so, so nobody mistakes it for complete. */
async function flagUnfinishedTabs(job: JobRow, why: string): Promise<void> {
  if (job.kind !== 'FULL_EXPORT') return;
  const sheets = [...remainingSheetsOf(job)];
  if (sheets.length === 0) return;
  await execute(
    `UPDATE google_db_state SET sync_status = 'NEEDS_EXPORT', last_error = $2, updated_at = now()
      WHERE sheet_name = ANY($1) AND sync_status = 'RUNNING'`,
    [sheets, why.slice(0, 2000)],
  );
  // A tab still owed an in-place refresh is complete but may show some old values:
  // the change that fanned out was handed to this job, which stopped before it was
  // applied. Said so on the tab (the drain keeps updating its rows normally).
  const inPlace = new Set(detailOf(job).inPlace ?? []);
  const owed = sheets.filter((s) => inPlace.has(s));
  if (owed.length > 0) {
    await execute(
      `UPDATE google_db_state SET sync_status = 'NEEDS_REFRESH', last_error = $2, updated_at = now()
        WHERE sheet_name = ANY($1) AND sync_status NOT IN ('RUNNING', 'NEEDS_EXPORT')`,
      [owed, (`${why} Some rows of this tab may still show values from before a change that touched many rows; `
        + 're-export the tab to bring it fully up to date.').slice(0, 2000)],
    );
  }
}

export async function cancelActiveJob(): Promise<boolean> {
  const job = await activeJob();
  if (!job) return false;
  // RETURNING, counted: on PGlite the driver's rowCount of an UPDATE is always 0,
  // which made the Cancel action report `cancelled: false` for a job it had cancelled.
  const n = (await query(
    `UPDATE google_db_jobs SET status = 'CANCELLED', finished_at = now(),
            message = COALESCE(message, '') || ' (cancelled)'
      WHERE id = $1 AND status IN ('QUEUED','RUNNING') RETURNING id`,
    [job.id],
  )).length;
  await flagUnfinishedTabs(job, `The export (job #${job.id}) was cancelled part-way; re-export this tab.`);
  return n > 0;
}

/** The tabs a FULL_EXPORT still has to write (including the one in progress). */
export function remainingSheetsOf(job: JobRow): Set<string> {
  if (job.kind !== 'FULL_EXPORT' || (job.status !== 'RUNNING' && job.status !== 'QUEUED')) return new Set();
  const done = new Set((detailOf(job).completedSheets ?? []).map(String));
  return new Set(sheetsOf(job).map((v) => v.sheet).filter((s) => !done.has(s)));
}

export interface SliceResult {
  ran: boolean;
  jobId?: number;
  kind?: JobKind;
  status?: JobStatus;
  sheet?: string;
  rowsWritten: number;
  apiCalls: number;
  message: string;
}

/**
 * Retires the active job if it is a RUNAWAY: more rows written than 3x what its
 * tabs hold, or more than MAX_ACTIVE_MS of slice time. Retiring is recorded on
 * the job and on its unfinished tabs; an operator re-queues the export. Returns
 * the reason when it retired the job.
 */
export async function guardActiveJob(): Promise<string | null> {
  const job = await activeJob();
  if (!job || job.kind !== 'FULL_EXPORT' || job.status !== 'RUNNING') return null;
  const detail = detailOf(job);
  let expected = Number(job.total_rows) || 0;
  if (expected <= 0) {
    const counts = await expectedRowCounts(sheetsOf(job).map((v) => v.sheet));
    expected = Object.values(counts).reduce((a, b) => a + b, 0);
  }
  const limit = RUNAWAY_FACTOR * expected + RUNAWAY_SLACK_ROWS;
  let reason: string | null = null;
  if (Number(job.done_rows) > limit) {
    reason = `RUNAWAY: job #${job.id} wrote ${Number(job.done_rows).toLocaleString('en-IN')} row(s) for the `
      + `${expected.toLocaleString('en-IN')} its tab(s) hold — more than ${RUNAWAY_FACTOR}x. Retired so it cannot `
      + 'keep rewriting the tabs; re-export from the replica panel.';
  } else if (Number(detail.activeMs ?? 0) > MAX_ACTIVE_MS) {
    reason = `RUNAWAY: job #${job.id} has spent ${Math.round(Number(detail.activeMs) / 60_000)} minute(s) of export time `
      + `(limit ${MAX_ACTIVE_MS / 60_000}). Retired; re-export from the replica panel.`;
  }
  if (!reason) return null;
  await retireJob(job, reason, 'RUNAWAY');
  return reason;
}

async function retireJob(job: JobRow, reason: string, as: 'RUNAWAY' | 'GAVE_UP'): Promise<void> {
  await execute(
    `UPDATE google_db_jobs
        SET status = 'FAILED', finished_at = now(), message = $2,
            detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('retiredAs', $3::text)
      WHERE id = $1 AND status IN ('QUEUED','RUNNING')`,
    [job.id, reason.slice(0, 2000), as],
  );
  await flagUnfinishedTabs(job, reason);
  logger.warn(`Google replica: ${reason}`);
}

/**
 * Advances the active job by at most one slice.
 *
 * Returns promptly in every case, including "there is nothing to do" and
 * "Google is unreachable" — the scheduler decides when to call again, so a
 * failure here costs one tick, not a parked worker.
 */
export async function runJobSlice(budgetMs = SLICE_MS): Promise<SliceResult> {
  const idle: SliceResult = { ran: false, rowsWritten: 0, apiCalls: 0, message: 'No job queued.' };
  const cfg = googleDbConfig();
  if (!cfg.configured || !cfg.enabled) return { ...idle, message: cfg.reason ?? 'Replica disabled.' };

  const job = await activeJob();
  if (!job) return idle;

  const apiBefore = apiCallCount();
  const sliceStarted = Date.now();
  if (job.status === 'QUEUED') {
    await execute(
      `UPDATE google_db_jobs SET status = 'RUNNING', started_at = COALESCE(started_at, now()) WHERE id = $1`,
      [job.id],
    );
    job.status = 'RUNNING';
    job.started_at ??= new Date().toISOString();
  }

  const settle = async (extra: Record<string, unknown>) => {
    await execute(
      `UPDATE google_db_jobs
          SET api_calls = api_calls + $2,
              detail = COALESCE(detail, '{}'::jsonb)
                       || jsonb_build_object('activeMs', COALESCE((detail->>'activeMs')::bigint, 0) + $3::bigint)
                       || $4::jsonb
        WHERE id = $1`,
      [job.id, apiCallCount() - apiBefore, Date.now() - sliceStarted, JSON.stringify(extra)],
    );
  };

  try {
    const result = job.kind === 'FULL_EXPORT'
      ? await exportSlice(job, budgetMs)
      : job.kind === 'REBUILD_INDEX'
        ? await rebuildSlice(job)
        : await reconcileSlice(job);

    await settle({ permanentFailures: 0 });
    return { ...result, jobId: job.id, kind: job.kind, apiCalls: apiCallCount() - apiBefore };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const kind = classifyGoogleError(err);
    const permanent = kind === 'REQUEST' || kind === 'ACCESS';
    const failures = permanent ? Number(detailOf(job).permanentFailures ?? 0) + 1 : Number(detailOf(job).permanentFailures ?? 0);
    // The job stays RUNNING with its cursor intact so the next tick resumes it.
    // A network/DNS failure never counts: the job waits for the network instead of
    // being retired. Only Google refusing the job's own requests, repeatedly, does.
    await settle({ permanentFailures: failures, lastFailure: message.slice(0, 1000), lastFailureKind: kind });
    await execute('UPDATE google_db_jobs SET message = $2 WHERE id = $1', [job.id, message.slice(0, 2000)]);
    logger.warn(`Google replica: ${job.kind} slice failed (${kind.toLowerCase()}) — ${message}`);
    if (permanent && failures >= PERMANENT_FAILURES_TO_RETIRE) {
      await retireJob(job, `Gave up after ${failures} consecutive refusals by Google: ${message}`, 'GAVE_UP');
    }
    throw err;
  }
}

/** Retires a job that has failed too many times to be worth resuming. */
export async function failActiveJob(reason: string): Promise<void> {
  const job = await activeJob();
  if (job) await retireJob(job, reason, 'GAVE_UP');
}

/* ── FULL_EXPORT ────────────────────────────────────────────────────────────── */

function sheetsOf(job: JobRow): BusinessView[] {
  return job.sheets.length > 0
    ? BUSINESS_VIEWS.filter((v) => job.sheets.includes(v.sheet))
    : BUSINESS_VIEWS;
}

/** Page size per tab, adapted to how long that tab's last page query took. */
const adaptivePage = new Map<string, number>();

function pageFor(view: BusinessView): number {
  return adaptivePage.get(view.sheet) ?? pageSizeOf(view);
}

function notePageTime(view: BusinessView, size: number, ms: number): void {
  const max = pageSizeOf(view);
  let next = size;
  if (ms > TARGET_QUERY_MS * 1.5) next = Math.max(MIN_PAGE, Math.floor(size / 2));
  else if (ms < TARGET_QUERY_MS / 3) next = Math.min(max, size * 2);
  adaptivePage.set(view.sheet, next);
}

async function exportSlice(job: JobRow, budgetMs: number): Promise<SliceResult> {
  const views = sheetsOf(job);
  if (views.length === 0) {
    await finish(job.id, 'Nothing to export — no matching tab.');
    return { ran: true, status: 'DONE', rowsWritten: 0, apiCalls: 0, message: 'No matching tab.' };
  }
  const detail = detailOf(job);

  // What the job's tabs hold: the progress denominator and the runaway yardstick.
  // Recounted only when the job's tab list changes (a drain folded a tab in).
  const signature = views.map((v) => v.sheet).join(KEY_SEPARATOR);
  if (detail.expectedSheets !== signature || !detail.expected) {
    const expected = await expectedRowCounts(views.map((v) => v.sheet));
    const total = Object.values(expected).reduce((a, b) => a + b, 0);
    await execute(
      `UPDATE google_db_jobs
          SET total_rows = $2,
              detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('expected', $3::jsonb, 'expectedSheets', $4::text)
        WHERE id = $1`,
      [job.id, total, JSON.stringify(expected), signature],
    );
    detail.expected = expected;
    detail.expectedSheets = signature;
    job.total_rows = total;
  }

  // Tabs are created once, up front, in a single batch.
  const widest = Math.max(...views.map((v) => v.columns.length));
  const tabs = await ensureTabs(views.map((v) => v.sheet), widest + 2);
  // A tab that had to be (re)created is empty: it can only be exported whole.
  const created = new Set(tabs.filter((t) => t.created).map((t) => t.title));

  const startedAt = Date.now();

  // Which tabs this job has ALREADY written completely. Progress is tracked by
  // tab name, never by position alone, because two things used to break the
  // positional cursor:
  //  • finishing the last tab exactly when the slice budget ran out stored a
  //    NULL cursor and returned RUNNING, and the next slice read NULL as "start
  //    from the beginning" — clearing and rewriting the tabs forever (job #68
  //    re-exported Purchase Indent ~345 times, 26-29 Nov 2026, and starved
  //    every other tab's queued changes, including all requisitions);
  //  • a tab folded into a running job (queueJob merges) that sorts BEFORE the
  //    cursor tab was skipped, because resuming jumped to the cursor's index.
  const completed = new Set<string>((detail.completedSheets ?? []).map(String));
  const remaining = () => views.filter((v) => !completed.has(v.sheet));

  // Resume the tab named by the cursor at its offset; any other remaining tab
  // starts at row 0. A cursor naming a tab no longer in the job (or already
  // complete) carries no offset onto an unrelated tab.
  let view = remaining().find((v) => v.sheet === job.cursor_sheet) ?? remaining()[0];
  let offset = view && view.sheet === job.cursor_sheet ? Number(job.cursor_offset) : 0;
  // The cursor tab resumes in the mode it was started in (persisted with the cursor).
  let mode: 'EXPORT' | 'IN_PLACE' = view && offset > 0 && detail.cursorMode === 'IN_PLACE' ? 'IN_PLACE' : 'EXPORT';
  if (view && offset > 0 && created.has(view.sheet)) {
    // Deleted in Google part-way and just recreated empty: the rows already written
    // are gone with it, so the tab starts again from its header.
    offset = 0;
    mode = 'EXPORT';
  }
  const inPlaceDone = new Set<string>((detail.inPlaceDone ?? []).map(String));
  let refreshWritten = 0;                  // this page's in-place writes (added to the job per page)
  let refreshWrittenSlice = 0;             // this slice's, for the closing message
  let after: unknown[] | null = null;
  let resumeExhausted = false;
  if (view && offset > 0 && view.keyset?.length) {
    const saved = detail.cursorKey;
    if (saved && saved.sheet === view.sheet && Array.isArray(saved.values)) {
      after = saved.values;
    } else {
      // A cursor saved by the OFFSET exporter (a job in flight across the upgrade):
      // the key of the last row it wrote, looked up once.
      const [row] = await query<Record<string, unknown>>(buildKeyAtSql(view, offset - 1));
      after = keysetAfter(view, row);
      resumeExhausted = !row;
    }
  }
  let written = 0;
  let lastCycleMs = 0;

  while (view) {
    const cycleStarted = Date.now();
    const header = headerOf(view);
    const tab = tabs.find((t) => t.title === view!.sheet);
    if (!tab) {
      completed.add(view.sheet);
      view = remaining()[0];
      offset = 0;
      after = null;
      continue;
    }

    if (offset === 0) {
      mode = await modeFor(job.id, view, created);
      if (mode === 'IN_PLACE') {
        // Never cleared. A stale index would put rows in the wrong place, so it is
        // repaired first from the key column(s) only — as a drain does.
        if (await isDirty(view.sheet)) await rebuildFromSheet(view);
      } else {
        await startSheet(view.sheet, header, tab, view.primaryKey.join(','));
      }
      after = null;
    }

    const size = pageFor(view);
    let rows: Record<string, unknown>[] = [];
    if (!resumeExhausted) {
      const q0 = Date.now();
      if (view.keyset?.length) {
        const { sql, params } = buildKeysetSql(view, size, after);
        rows = await query<Record<string, unknown>>(sql, params);
      } else {
        rows = await query<Record<string, unknown>>(buildPagedSql(view, size, offset));
      }
      notePageTime(view, size, Date.now() - q0);
    }
    resumeExhausted = false;
    await yieldLoop();

    if (rows.length > 0 && mode === 'IN_PLACE') {
      refreshWritten += await refreshPage(view, tab, header.length, rows);
      refreshWrittenSlice += refreshWritten;
      written += rows.length;
      offset += rows.length;
      after = keysetAfter(view, rows[rows.length - 1]);
    } else if (rows.length > 0) {
      const first = FIRST_DATA_ROW + offset;
      const last = first + rows.length - 1;
      // Grow the grid once per tab (to what the tab holds plus headroom), not per page.
      const expectedRows = Number(detail.expected?.[view.sheet] ?? 0);
      const target = last + 1 > tab.rowCount ? Math.max(last + 1, expectedRows + FIRST_DATA_ROW + 500) : last + 1;
      await ensureGrid(tab.sheetId, target, header.length, tab);

      const values = rows.map((r) => cellsOf(view!, r));
      const keys = rows.map((r) => view!.primaryKey.map((p) => String(r[p] ?? '')).join(KEY_SEPARATOR));
      // One contiguous range — a page is one API call. A row Google refuses on its
      // own is isolated and parked for retry rather than failing the export forever.
      const res = await writeRows(values.map((cells, i) => ({ sheet: view!.sheet, rowNo: first + i, cells, key: keys[i]! })));
      if (res.abort) throw res.abort;
      const refusedRows = new Set(res.refused.map((r) => r.write.rowNo));
      await setRows(view.sheet, values.flatMap((cells, i) => (refusedRows.has(first + i) ? [] : [{
        key: keys[i]!, rowNo: first + i, digest: digestOf(cells),
      }])));
      for (const r of res.refused) {
        await execute(
          `INSERT INTO google_db_failed_rows (sheet_name, row_key, error) VALUES ($1, $2, $3)
           ON CONFLICT (sheet_name, row_key)
           DO UPDATE SET error = EXCLUDED.error, attempts = google_db_failed_rows.attempts + 1, last_failed_at = now()`,
          [view.sheet, r.write.key, r.error],
        );
      }

      written += rows.length;
      offset += rows.length;
      after = keysetAfter(view, rows[rows.length - 1]);
    }

    const current = view.sheet;
    if (rows.length < size) {
      if (mode === 'IN_PLACE') {
        await completeRefresh(view.sheet, offset, tab);
        inPlaceDone.add(view.sheet);
      } else {
        await completeSheet(view.sheet, offset, tab);
      }
      completed.add(view.sheet);
      view = remaining()[0];
      offset = 0;
      after = null;
      mode = 'EXPORT';                     // decided afresh when the next tab starts
    }

    await execute(
      `UPDATE google_db_jobs
          SET cursor_sheet = $2, cursor_offset = $3, done_rows = done_rows + $4,
              detail = COALESCE(detail, '{}'::jsonb)
                       || jsonb_build_object('completedSheets', $5::jsonb, 'cursorKey', $6::jsonb,
                                             'cursorMode', $7::text, 'inPlaceDone', $8::jsonb,
                                             'refreshWritten', COALESCE((detail->>'refreshWritten')::bigint, 0) + $9::bigint)
                       || CASE WHEN $4 > 0 THEN jsonb_build_object('lastProgressAt', now()) ELSE '{}'::jsonb END
        WHERE id = $1`,
      [job.id, view?.sheet ?? null, offset, rows.length, JSON.stringify([...completed]),
        JSON.stringify(view && after ? { sheet: view.sheet, values: after } : null),
        mode, JSON.stringify([...inPlaceDone]), refreshWritten],
    );
    refreshWritten = 0;                    // counted into the job; the next page starts again

    // Every tab written: finish NOW, inside this slice, whatever the budget says.
    // Returning RUNNING here is exactly what made the export restart forever.
    if (!view) break;

    await yieldLoop();
    lastCycleMs = Date.now() - cycleStarted;
    // Stop BEFORE a page that would overrun the budget, not after it.
    if (Date.now() - startedAt + lastCycleMs >= budgetMs) {
      return {
        ran: true, status: 'RUNNING', sheet: current, rowsWritten: written, apiCalls: 0,
        message: `Exported ${written} row(s) this slice; resuming at ${view.sheet}+${offset}.`,
      };
    }
  }

  // An export covering EVERY tab has just written the current state of all of
  // them, so a change queued before it started is already reflected. Leaving
  // those queued makes the next drain grind through a backlog that can only
  // conclude "identical" — 6,482 such rows survived the previous rebuild.
  //
  // Only a full-coverage export may do this. After a PARTIAL export, a queued
  // `items` change still legitimately owes a refresh to the Purchase Indent and
  // GRN tabs that were not written, so its queue entry has to stand. Changes
  // queued DURING the export are also left alone: one may have landed after its
  // own tab was already written.
  // A tab refreshed IN PLACE was not cleared, so a queued deletion of one of its
  // records is still owed to it: such a job supersedes nothing.
  if (views.length === BUSINESS_VIEWS.length && inPlaceDone.size === 0) {
    const superseded = (await query(
      `UPDATE google_db_outbox
          SET processed_at = now(), last_error = NULL
        WHERE processed_at IS NULL
          AND enqueued_at <= COALESCE($1::timestamptz, now())
        RETURNING id`,
      [job.started_at],
    )).length;
    if (superseded > 0) {
      logger.info(`Google replica: ${superseded} queued change(s) superseded by the full export.`);
    }
  }

  const total = Number(job.done_rows) + written;
  await finish(job.id, inPlaceDone.size === 0
    ? `Exported ${total} row(s) across ${views.length} tab(s).`
    : `Processed ${total} row(s) across ${views.length} tab(s); refreshed in place (nothing cleared, `
      + `${Number(detail.refreshWritten ?? 0) + refreshWrittenSlice} changed row(s) rewritten): ${[...inPlaceDone].join(', ')}.`);
  return {
    ran: true, status: 'DONE', rowsWritten: written, apiCalls: 0,
    message: `Full export complete: ${views.length} tab(s).`,
  };
}

/**
 * How the job writes `view` now that it starts the tab: IN_PLACE only when the
 * tab was queued for an in-place refresh (read fresh — an explicit export may have
 * withdrawn it since this slice began) AND it was completely exported before AND
 * it was not just recreated empty. Anything else is exported whole, and is then
 * withdrawn from the in-place list so a later look at the job tells the truth.
 */
async function modeFor(jobId: number, view: BusinessView, created: Set<string>): Promise<'EXPORT' | 'IN_PLACE'> {
  const [row] = await query<{ wanted: boolean; exported: boolean }>(
    `SELECT COALESCE(j.detail->'inPlace', '[]'::jsonb) ? $2 AS wanted,
            EXISTS (SELECT 1 FROM google_db_state s
                     WHERE s.sheet_name = $2 AND s.last_full_export IS NOT NULL
                       AND s.sync_status NOT IN ('RUNNING', 'NEEDS_EXPORT', 'PENDING')) AS exported
       FROM google_db_jobs j WHERE j.id = $1`,
    [jobId, view.sheet],
  );
  if (!row?.wanted) return 'EXPORT';
  if (row.exported && !created.has(view.sheet)) return 'IN_PLACE';
  await execute(
    `UPDATE google_db_jobs
        SET detail = jsonb_set(detail, '{inPlace}', COALESCE((
              SELECT jsonb_agg(x) FROM jsonb_array_elements_text(detail->'inPlace') x WHERE x <> $2
            ), '[]'::jsonb))
      WHERE id = $1 AND jsonb_typeof(detail->'inPlace') = 'array'`,
    [jobId, view.sheet],
  );
  logger.info(`Google replica: ${view.sheet} cannot be refreshed in place (not completely exported) — exporting it whole.`);
  return 'EXPORT';
}

/**
 * One page of an in-place refresh: each row is looked up in the row index, rows
 * whose digest is unchanged cost nothing, changed rows are written at the position
 * the index holds, and rows the index does not know yet are appended. Returns the
 * number of rows written. A row Google refuses on its own is parked for retry.
 */
async function refreshPage(
  view: BusinessView, tab: TabInfo, width: number, rows: Record<string, unknown>[],
): Promise<number> {
  const keyed = rows.map((r) => ({
    key: view.primaryKey.map((p) => String(r[p] ?? '')).join(KEY_SEPARATOR),
    cells: cellsOf(view, r),
  }));
  const positions = await positionsFor(view.sheet, keyed.map((k) => k.key));
  let append = await nextRowNo(view.sheet);
  const writes: RowWrite[] = [];
  const unchanged: string[] = [];
  for (const k of keyed) {
    const at = positions.get(k.key);
    if (at && at.digest === digestOf(k.cells)) { unchanged.push(k.key); continue; }
    writes.push({ sheet: view.sheet, rowNo: at ? at.rowNo : append++, cells: k.cells, key: k.key });
  }
  let ok: RowWrite[] = [];
  if (writes.length > 0) {
    const top = Math.max(...writes.map((w) => w.rowNo));
    if (top > tab.rowCount) await ensureGrid(tab.sheetId, top + 500, width, tab);
    const res = await writeRows(writes);
    // Nothing of this page is recorded on an abort: the cursor stays put and the
    // page is redone from SQL — at the same positions — when the network is back.
    if (res.abort) throw res.abort;
    ok = res.ok;
    await setRows(view.sheet, ok.map((w) => ({ key: w.key!, rowNo: w.rowNo, digest: digestOf(w.cells) })));
    if (ok.length > 0) {
      await execute('UPDATE google_db_state SET last_row_export = now(), updated_at = now() WHERE sheet_name = $1', [view.sheet]);
    }
    for (const r of res.refused) {
      await execute(
        `INSERT INTO google_db_failed_rows (sheet_name, row_key, error) VALUES ($1, $2, $3)
         ON CONFLICT (sheet_name, row_key)
         DO UPDATE SET error = EXCLUDED.error, attempts = google_db_failed_rows.attempts + 1, last_failed_at = now()`,
        [view.sheet, r.write.key, r.error],
      );
    }
  }
  // A row parked earlier is resolved once the sheet holds what SQL holds.
  const resolved = [...unchanged, ...ok.map((w) => w.key!)];
  if (resolved.length > 0) {
    await execute(
      'DELETE FROM google_db_failed_rows WHERE sheet_name = $1 AND row_key = ANY($2::text[])',
      [view.sheet, resolved],
    );
  }
  return ok.length;
}

/** Closes an in-place refresh of one tab: its counters, and its status from the rows still refused. */
async function completeRefresh(sheet: string, rows: number, tab: TabInfo): Promise<void> {
  await execute(
    `UPDATE google_db_state s
        SET last_success_at = now(),
            sync_status = CASE WHEN f.n > 0 THEN 'FAILED' ELSE 'OK' END,
            last_error = CASE WHEN f.n > 0 THEN f.n || ' row(s) refused by Google — see the failed rows' ELSE NULL END,
            failed_changes = f.n,
            sql_row_count = $2,
            sheet_row_count = (SELECT COUNT(*)::int FROM google_db_rows WHERE sheet_name = $1),
            grid_rows = GREATEST(s.grid_rows, $3), sheet_id = $4, updated_at = now()
       FROM (SELECT COUNT(*)::int AS n FROM google_db_failed_rows WHERE sheet_name = $1) f
      WHERE s.sheet_name = $1`,
    [sheet, rows, tab.rowCount, tab.sheetId],
  );
  logger.info(`Google replica: ${sheet} refreshed in place (${rows} row(s) compared; changed rows rewritten, nothing cleared).`);
}

/** Clears a tab and writes its header — the only place a tab is ever emptied. */
async function startSheet(sheet: string, header: string[], tab: TabInfo, pk: string): Promise<void> {
  await clearTab(sheet);
  await batchWrite([{ range: sheetRange(sheet, `A1:${columnLetter(header.length - 1)}1`), values: [header] }]);
  await resetSheet(sheet);
  await execute(
    `INSERT INTO google_db_state (table_name, sheet_name, primary_key, sync_status, index_dirty,
                                  sheet_id, grid_rows, updated_at)
     VALUES ($1, $1, $2, 'RUNNING', FALSE, $3, $4, now())
     ON CONFLICT (table_name) DO UPDATE
       SET primary_key = EXCLUDED.primary_key, sync_status = 'RUNNING', index_dirty = FALSE,
           sheet_id = EXCLUDED.sheet_id, grid_rows = EXCLUDED.grid_rows, updated_at = now()`,
    [sheet, pk, tab.sheetId, tab.rowCount],
  );
}

async function completeSheet(sheet: string, rows: number, tab: TabInfo): Promise<void> {
  await markClean(sheet);
  // A row parked by an earlier drain was just rewritten from SQL with the rest of
  // the tab — unless the export itself parked it again (its index entry is absent).
  await execute(
    `DELETE FROM google_db_failed_rows f
      WHERE f.sheet_name = $1
        AND EXISTS (SELECT 1 FROM google_db_rows r WHERE r.sheet_name = f.sheet_name AND r.row_key = f.row_key)`,
    [sheet],
  );
  await execute(
    `UPDATE google_db_state s
        SET last_full_export = now(), last_success_at = now(),
            sync_status = CASE WHEN f.n > 0 THEN 'FAILED' ELSE 'OK' END,
            last_error = CASE WHEN f.n > 0 THEN f.n || ' row(s) refused by Google — see the failed rows' ELSE NULL END,
            failed_changes = f.n,
            sql_row_count = $2,
            sheet_row_count = (SELECT COUNT(*)::int FROM google_db_rows WHERE sheet_name = $1),
            grid_rows = $3, sheet_id = $4, updated_at = now()
       FROM (SELECT COUNT(*)::int AS n FROM google_db_failed_rows WHERE sheet_name = $1) f
      WHERE s.sheet_name = $1`,
    [sheet, rows, tab.rowCount, tab.sheetId],
  );
  logger.info(`Google replica: ${sheet} exported (${rows} row(s)).`);
}

async function finish(id: number, message: string): Promise<void> {
  await execute(
    `UPDATE google_db_jobs SET status = 'DONE', finished_at = now(), cursor_sheet = NULL,
            cursor_offset = 0, message = $2 WHERE id = $1`,
    [id, message],
  );
  logger.info(`Google replica: ${message}`);
}

/* ── REBUILD_INDEX ──────────────────────────────────────────────────────────── */

async function rebuildSlice(job: JobRow): Promise<SliceResult> {
  const { rebuildFromSheet } = await import('./rowindex.js');
  const views = sheetsOf(job);
  for (const view of views) {
    await rebuildFromSheet(view);
    await yieldLoop();
  }
  await finish(job.id, `Rebuilt the row index for ${views.length} tab(s).`);
  return { ran: true, status: 'DONE', rowsWritten: 0, apiCalls: 0, message: 'Index rebuilt.' };
}

/* ── RECONCILE ──────────────────────────────────────────────────────────────── */

async function reconcileSlice(job: JobRow): Promise<SliceResult> {
  const { reconcileSheets } = await import('./reconcile.js');
  const views = sheetsOf(job);
  const report = await reconcileSheets(views.map((v) => v.sheet));
  await execute('UPDATE google_db_jobs SET detail = $2 WHERE id = $1', [job.id, JSON.stringify(report)]);
  await finish(
    job.id,
    `Reconciled ${report.sheets.length} tab(s): ${report.totals.match} matching, `
    + `${report.totals.mismatch} mismatched, ${report.totals.missingInGoogle} missing, `
    + `${report.totals.extraInGoogle} extra.`,
  );
  return { ran: true, status: 'DONE', rowsWritten: 0, apiCalls: 0, message: 'Reconciliation complete.' };
}

/** Row counts the ERP expects each tab to hold — used for progress reporting. */
export async function expectedRowCounts(sheets?: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const view of BUSINESS_VIEWS) {
    if (sheets && !sheets.includes(view.sheet)) continue;
    const [row] = await query<{ n: string }>(buildCountSql(view));
    out[view.sheet] = Number(row?.n ?? 0);
  }
  return out;
}

/** Progress of a job for the status screen: per tab, done vs expected, plus warnings. */
export function jobProgress(job: JobRow, now = Date.now(), sqlRowsBySheet?: Record<string, number>) {
  const detail = detailOf(job);
  const completed = new Set((detail.completedSheets ?? []).map(String));
  const expected = detail.expected ?? {};
  // A job queued by older code carries no row count of its own (job #68 showed
  // "0 expected" next to 2.4 million written); the status screen's own SQL counts
  // of the job's tabs stand in, so the RUNAWAY warning is not lost.
  const fallback = sqlRowsBySheet
    ? sheetsOf(job).reduce((a, v) => a + Number(sqlRowsBySheet[v.sheet] ?? 0), 0)
    : 0;
  const totalExpected = Number(job.total_rows) || Object.values(expected).reduce((a, b) => a + Number(b), 0) || fallback;
  const started = job.started_at ? Date.parse(String(job.started_at)) : null;
  // Without a recorded progress time, "stuck since it started" is only known when it never wrote a row.
  const lastProgress = detail.lastProgressAt
    ? Date.parse(String(detail.lastProgressAt))
    : Number(job.done_rows) === 0 ? started : null;
  const warnings: string[] = [];
  if (job.kind === 'FULL_EXPORT' && totalExpected > 0 && Number(job.done_rows) > 2 * totalExpected) {
    warnings.push(
      `RUNAWAY: ${Number(job.done_rows).toLocaleString('en-IN')} rows written for ${totalExpected.toLocaleString('en-IN')} expected`
      + ` — retired automatically above ${RUNAWAY_FACTOR}x.`,
    );
  }
  if (job.status === 'RUNNING' && lastProgress && now - lastProgress > STUCK_AFTER_MS) {
    warnings.push(`STUCK: no rows written for ${Math.round((now - lastProgress) / 60_000)} minute(s).`
      + (detail.lastFailure ? ` Last failure (${String(detail.lastFailureKind ?? '').toLowerCase()}): ${detail.lastFailure}` : ''));
  }
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    sheets: job.sheets.length > 0 ? job.sheets : BUSINESS_VIEWS.map((v) => v.sheet),
    allTabs: job.sheets.length === 0,
    completedSheets: [...completed],
    currentSheet: job.cursor_sheet,
    currentOffset: Number(job.cursor_offset),
    /** How the current tab is written: EXPORT (cleared + rewritten) or IN_PLACE (changed rows only). */
    currentMode: job.cursor_sheet ? (detail.cursorMode ?? 'EXPORT') : null,
    /** Tabs refreshed in place (a change fanned out past the inline limit): never cleared. */
    refreshInPlace: [...(detail.inPlace ?? [])],
    refreshedInPlace: [...(detail.inPlaceDone ?? [])],
    /** Rows the in-place refreshes actually rewrote (doneRows counts rows compared). */
    refreshWritten: Number(detail.refreshWritten ?? 0),
    doneRows: Number(job.done_rows),
    expectedRows: totalExpected,
    expectedBySheet: expected,
    apiCalls: Number(job.api_calls),
    queuedAt: job.queued_at,
    startedAt: job.started_at,
    elapsedMs: started ? now - started : 0,
    activeMs: Number(detail.activeMs ?? 0),
    lastProgressAt: detail.lastProgressAt ?? null,
    permanentFailures: Number(detail.permanentFailures ?? 0),
    lastFailure: detail.lastFailure ?? null,
    lastFailureKind: detail.lastFailureKind ?? null,
    message: job.message,
    warnings,
  };
}

export { viewBySheet };
