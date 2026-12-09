/**
 * The replica worker.
 *
 * Properties, each of which was missing at some point and each of which was
 * measured to matter on the live system:
 *
 *  1. RE-ENTRANCY. The previous tick guarded only against a full export, never
 *     against another drain. A drain that ran longer than 60 seconds was joined
 *     by the next one, and the next — all reading the same un-processed outbox
 *     rows and redoing the same work. Backend latency was measured stalling
 *     5-20 s every 60 s until the process died. One tick runs at a time, full
 *     stop — and the manual Drain / Retry actions take the same guard.
 *
 *  2. BACKOFF AT THE SCHEDULER, NOT INSIDE THE CALL. Retrying a per-minute
 *     quota by sleeping inside the request parked the worker for minutes. Now a
 *     failure just ends the tick and pushes `next_attempt_at` out
 *     exponentially — 1, 2, 4 ... up to 30 minutes — so a Google outage costs
 *     nothing and recovers on its own.
 *
 *  3. WORK IS SLICED. A tick drains a bounded batch of changes and advances any
 *     background job by one time-boxed slice. It never holds the event loop for
 *     long, which matters because PGlite runs IN-PROCESS: a long query here is
 *     a stalled HTTP request for every user.
 *
 *  4. FAIR (p3-replica, 2026-11-29). A tick used to run ONLY the job slice while
 *     any job was active, and never drained. Job #68 (one tab, rewritten ~345
 *     times from 26 to 29 Nov) therefore held back every queued change to every
 *     tab — the Requisition tab stayed a bare header with 7,241 lines waiting.
 *     Now every tick drains first, for every tab the job is not writing, and then
 *     advances the job; a runaway job is retired (jobs.ts guardActiveJob).
 *
 *  5. A NETWORK FAILURE IS NOT A REASON TO GIVE UP. DNS on this machine times out
 *     intermittently. Such failures only back off; they never retire a job or
 *     dead-letter a change (only refusals by Google count, jobs.ts / drain.ts).
 *
 * If Google is unreachable the ERP is entirely unaffected — changes accumulate
 * in the outbox and drain when it returns.
 */
import { query, execute } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { ConflictError } from '../../core/errors.js';
import { googleDbConfig, classifyGoogleError, type GoogleErrorKind } from './client.js';
import { drainOutbox, type DrainResult } from './drain.js';
import { runJobSlice, activeJob, guardActiveJob } from './jobs.js';
import { isSyncEnabled } from '../google-sync/engine.js';

let timer: NodeJS.Timeout | null = null;

/** How often the worker wakes. Actual work is gated by `next_attempt_at`. */
const TICK_MS = 60_000;

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;

/** Changes drained per tick while a background job also needs the tick. */
const DRAIN_LIMIT_DURING_JOB = 500;

/** The re-entrancy guard, shared by the timer and the manual actions. */
let ticking = false;
let tickStartedAt: number | null = null;

/** What the last tick did — surfaced on the status screen. In memory: it describes this process. */
export interface WorkerReport {
  lastTickAt: string | null;
  lastTickMs: number | null;
  lastOutcome: string | null;
  lastDrain: Pick<DrainResult, 'status' | 'changes' | 'rowsWritten' | 'rowsCleared' | 'rowsFailed' | 'message'> | null;
  lastSlice: string | null;
}
const report: WorkerReport = { lastTickAt: null, lastTickMs: null, lastOutcome: null, lastDrain: null, lastSlice: null };

export function workerState(): WorkerReport & { running: boolean; busySince: string | null; scheduled: boolean } {
  return {
    ...report,
    running: ticking,
    busySince: ticking && tickStartedAt ? new Date(tickStartedAt).toISOString() : null,
    scheduled: timer !== null,
  };
}

async function due(): Promise<boolean> {
  const [row] = await query<{ due: boolean }>(
    'SELECT (next_attempt_at <= now()) AS due FROM google_db_health WHERE id = 1',
  );
  return row?.due ?? true;
}

async function recordSuccess(): Promise<void> {
  await execute(
    `UPDATE google_db_health
        SET consecutive_failures = 0, next_attempt_at = now(), last_attempt_at = now(),
            last_success_at = now(), reachable = TRUE, last_error = NULL, updated_at = now()
      WHERE id = 1`,
  );
}

async function recordFailure(err: unknown, kind?: GoogleErrorKind): Promise<number> {
  const message = err instanceof Error ? err.message : String(err);
  const k = kind ?? classifyGoogleError(err);
  const [row] = await query<{ consecutive_failures: number }>(
    `UPDATE google_db_health
        SET consecutive_failures = consecutive_failures + 1,
            last_attempt_at = now(),
            reachable = $4,
            last_error = $1,
            next_attempt_at = now() + (LEAST($2 * POWER(2, LEAST(consecutive_failures, 5)), $3)
                                       * INTERVAL '1 millisecond'),
            updated_at = now()
      WHERE id = 1
      RETURNING consecutive_failures`,
    [`[${k}] ${message}`.slice(0, 2000), BACKOFF_BASE_MS, BACKOFF_MAX_MS, k !== 'TRANSIENT'],
  );
  const failures = Number(row?.consecutive_failures ?? 1);
  const waitMin = Math.round(Math.min(BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 5), BACKOFF_MAX_MS) / 60_000);
  logger.warn(
    `Google replica: ${k === 'TRANSIENT' ? 'unreachable' : 'failed'} (attempt ${failures}, ${k.toLowerCase()}) — `
    + `next attempt in about ${waitMin} minute(s). The ERP is unaffected; changes stay queued. ${message}`,
  );
  return failures;
}

async function tick(): Promise<void> {
  if (ticking) {
    const busyMin = tickStartedAt ? Math.round((Date.now() - tickStartedAt) / 60_000) : 0;
    if (busyMin >= 10) logger.warn(`Google replica: the previous tick has been running for ${busyMin} minute(s).`);
    else logger.debug('Google replica: previous tick still running — skipping this one.');
    return;
  }
  ticking = true;
  tickStartedAt = Date.now();
  try {
    const masterEnabled = await isSyncEnabled().catch(() => false);
    if (!masterEnabled) { report.lastOutcome = 'Live Sync is OFF — nothing sent; changes stay queued.'; return; }
    const cfg = googleDbConfig();
    if (!cfg.configured || !cfg.enabled) return;
    if (!(await due())) return;

    // A runaway export is retired before it can spend another slice.
    const retired = await guardActiveJob();
    if (retired) report.lastSlice = retired;
    const job = await activeJob();

    // 1. Drain — for every tab the job (if any) is not writing. Bounded while a job
    //    shares the tick, so the job still gets its slice.
    //    A drain that THROWS (a database error, not Google — Google failures come back
    //    as a result) must not starve the job either: it is reported, and the job
    //    still gets its slice.
    let drainError: string | null = null;
    try {
      const drained = await drainOutbox(job ? DRAIN_LIMIT_DURING_JOB : undefined);
      report.lastDrain = {
        status: drained.status, changes: drained.changes, rowsWritten: drained.rowsWritten,
        rowsCleared: drained.rowsCleared, rowsFailed: drained.rowsFailed, message: drained.message,
      };
      if (drained.errorKind && drained.errorKind !== 'REQUEST') {
        // Not about any row: Google unreachable, quota, or access. Nothing more this tick.
        await recordFailure(new Error(drained.message), drained.errorKind);
        report.lastOutcome = `Drain stopped: ${drained.message}`;
        return;
      }
      if (drained.rowsWritten > 0 || drained.rowsCleared > 0 || drained.rowsFailed > 0 || drained.deferred.length > 0) {
        logger.info(`Google replica: ${drained.message}`);
      }
    } catch (err) {
      drainError = err instanceof Error ? err.message : String(err);
      report.lastDrain = null;
      logger.error(`Google replica: the drain failed — ${drainError}. Changes stay queued; the background job still runs.`);
    }

    // 2. One slice of the background job.
    let sliceRan = false;
    if (await activeJob()) {
      const slice = await runJobSlice();
      sliceRan = true;
      report.lastSlice = slice.message;
      if (slice.ran) logger.debug(`Google replica: ${slice.message}`);
    }
    if (drainError) {
      // Not a success. Backed off like any failure only when no job needed the tick.
      report.lastOutcome = `Drain failed (changes stay queued): ${drainError}`;
      if (!sliceRan) await recordFailure(new Error(drainError), 'REQUEST');
      return;
    }
    await recordSuccess();
    report.lastOutcome = 'OK';
  } catch (err) {
    report.lastOutcome = `Failed: ${err instanceof Error ? err.message : String(err)}`;
    // Job failures are counted on the job itself (permanent refusals only).
    await recordFailure(err).catch(() => 0);
  } finally {
    report.lastTickAt = new Date().toISOString();
    report.lastTickMs = tickStartedAt ? Date.now() - tickStartedAt : null;
    ticking = false;
    tickStartedAt = null;
  }
}

/**
 * Runs `fn` under the worker's re-entrancy guard — for the manual Drain and Retry
 * actions, which must never overlap a tick (two drains planning the same rows can
 * place one record on two sheet rows).
 */
export async function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  if (ticking) throw ConflictError('The replica worker is busy with a tick right now. Try again in a few seconds.');
  ticking = true;
  tickStartedAt = Date.now();
  try {
    return await fn();
  } finally {
    ticking = false;
    tickStartedAt = null;
  }
}

export function startReplicaScheduler(): void {
  if (timer) return;

  const cfg = googleDbConfig();
  if (!cfg.configured) {
    logger.info(`Google replica: inactive — ${cfg.reason}`);
    return;
  }
  if (!cfg.enabled) {
    logger.info('Google replica: configured but GOOGLE_SHEETS_SYNC_ENABLED=false — nothing will be pushed.');
    return;
  }

  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
  logger.info(
    `Google replica: mirroring to spreadsheet ${cfg.spreadsheetId}; `
    + `checking every ${TICK_MS / 1000}s. Startup is not blocked and no export runs on this thread.`,
  );
}

export function stopReplicaScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** Exposed so tests can drive one tick deterministically. */
export async function runOneTick(): Promise<void> { await tick(); }
