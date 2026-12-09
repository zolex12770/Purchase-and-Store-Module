/**
 * Sync scheduler (SRS §8, ADR-007).
 *
 * The interval poll is armed only while the header toggle is ON and credentials
 * are configured. The toggle lives in `app_settings`, so it survives a restart and
 * is global rather than per-browser.
 *
 * The interval is the `google_sync.interval_minutes` setting an administrator edits
 * on the Settings screen. It used to be read from GOOGLE_SYNC_INTERVAL_MINUTES only,
 * so a changed setting did nothing. It is now read at start-up and on every tick, and a
 * tick that finds it changed re-arms the timer: the next run still comes on the old
 * interval, the runs after it on the new one. A missing or invalid value (a whole number
 * of minutes from 5 to 120 is accepted) falls back to GOOGLE_SYNC_INTERVAL_MINUTES.
 *
 * p7/live (3-Dec-2026, "even when sync is ON, live data is not fetched"):
 *  - start-up: RUNNING jobs left by an earlier process are closed as FAILED ("Orphaned by a
 *    server restart"), and one STARTUP run starts STARTUP_DELAY_MS after the scheduler
 *    starts (the server is shut down nightly; the first data used to wait a whole interval);
 *  - every tick first reads the enabled tabs once (live-check.ts) and, for a SCHEDULED tick
 *    whose sheet and configuration are unchanged since the last fully read run less than
 *    30 minutes ago, records a heartbeat instead of a 90-160 s run. Otherwise the run gets
 *    the grids already read. STARTUP runs and manual "Sync now" (routes.ts, engine.runSync
 *    directly) never skip;
 *  - a SCHEDULED or STARTUP tick with a tab that could not be read (quota, network) arms
 *    ONE retry RETRY_DELAY_MS later; a retry never arms another, and retries never stack;
 *  - ticks never overlap (tickInFlight) and never start while a run is in progress, so a
 *    5-minute interval is safe even when a run takes longer than the interval.
 */
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { query, queryOne } from '../../db/index.js';
import { isSyncEnabled, syncConfig, runSync, isSyncRunning, readSheet, type SyncOptions, type SyncResult } from './engine.js';
import {
  readTabsOnce, gridHash, configFingerprint, enabledTabs, sameHashes, runAppliedEveryTab,
  loadBaseline, saveBaseline, clearBaseline, saveLastCheck, UNCHANGED_SKIP_MAX_AGE_MS,
  type TabsReader, type CheckResult,
} from './live-check.js';

const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 120;
export const STARTUP_DELAY_MS = 60_000;
export const RETRY_DELAY_MS = 2 * 60_000;
export const ORPHANED_JOB_MESSAGE = 'Orphaned by a server restart';

/** When this process started: a RUNNING job started before it cannot still be running. */
const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000));

let timer: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;
let retryTimer: NodeJS.Timeout | null = null;
/** The interval the timer is armed with; 0 while it is not armed. */
let armedMinutes = 0;
let nextIntervalAt: number | null = null;
let startupAt: number | null = null;
let retryAt: number | null = null;
let tickInFlight = false;

/* ── Test seams ─────────────────────────────────────────────────────────────── */

interface SchedulerDeps {
  now: () => number;
  readTabs: TabsReader;
  runSync: (options: SyncOptions) => Promise<SyncResult>;
  startupDelayMs: number;
  retryDelayMs: number;
}
const DEFAULT_DEPS: SchedulerDeps = {
  now: () => Date.now(), readTabs: readTabsOnce, runSync, startupDelayMs: STARTUP_DELAY_MS, retryDelayMs: RETRY_DELAY_MS,
};
let deps: SchedulerDeps = { ...DEFAULT_DEPS };

/** Tests only: replace the clock, the sheet read, the run or the delays. Call with no argument to restore. */
export function setSchedulerDepsForTests(partial?: Partial<SchedulerDeps>): void {
  deps = { ...DEFAULT_DEPS, ...(partial ?? {}) };
}

/* ── Interval ───────────────────────────────────────────────────────────────── */

const envIntervalMinutes = (): number => Math.max(1, env.GOOGLE_SYNC_INTERVAL_MINUTES);

/** The interval a setting value gives: a whole number of minutes from 5 to 120, else the fallback. */
export function intervalFromSetting(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value.trim())
      : Number.NaN;
  return Number.isInteger(n) && n >= MIN_INTERVAL_MINUTES && n <= MAX_INTERVAL_MINUTES ? n : fallback;
}

/** The configured interval in minutes (the setting, else GOOGLE_SYNC_INTERVAL_MINUTES). Never throws. */
export async function syncIntervalMinutes(): Promise<number> {
  const fallback = envIntervalMinutes();
  try {
    const row = await queryOne<{ value: unknown }>(
      "SELECT value FROM app_settings WHERE key = 'google_sync.interval_minutes'",
    );
    return intervalFromSetting(row?.value, fallback);
  } catch {
    return fallback;
  }
}

/** The interval the running timer uses, or null when the scheduler is not armed. */
export function armedSyncIntervalMinutes(): number | null {
  return timer ? armedMinutes : null;
}

/** When the scheduler will next try to sync (startup run, retry or interval tick), or null when it is not armed. */
export function nextScheduledRunAt(): string | null {
  const times = [nextIntervalAt, startupAt, retryAt].filter((t): t is number => t !== null);
  return timer && times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

function arm(minutes: number): void {
  if (timer) clearInterval(timer);
  armedMinutes = minutes;
  const ms = minutes * 60 * 1000;
  nextIntervalAt = deps.now() + ms;
  timer = setInterval(() => {
    nextIntervalAt = deps.now() + ms;
    void tick('SCHEDULED');
  }, ms);
  // Do not hold the event loop open on shutdown.
  timer.unref?.();
}

/* ── Orphans ────────────────────────────────────────────────────────────────── */

/**
 * Closes the RUNNING jobs a previous process left behind (a restart mid-run): they are
 * FAILED (allowed by chk_sync_status, migration 004) with ORPHANED_JOB_MESSAGE. Only jobs
 * started before `before` (this process's start) are touched. Returns how many.
 */
export async function closeOrphanedJobs(before: Date = PROCESS_STARTED_AT): Promise<number> {
  const rows = await query<{ id: number }>(
    `UPDATE google_sync_jobs
        SET status = 'FAILED', finished_at = now(), message = $2
      WHERE status = 'RUNNING' AND started_at < $1
      RETURNING id`,
    [before.toISOString(), ORPHANED_JOB_MESSAGE],
  );
  if (rows.length > 0) {
    logger.warn(`Google sync : ${rows.length} job(s) left RUNNING by an earlier server process were closed (${rows.map((r) => `#${r.id}`).join(', ')}).`);
  }
  return rows.length;
}

/* ── Tick ───────────────────────────────────────────────────────────────────── */

export type TickKind = 'SCHEDULED' | 'STARTUP' | 'RETRY';
export type TickOutcome = 'BUSY' | 'OFF' | 'NOT_CONFIGURED' | 'NO_TABS' | 'UNCHANGED' | 'RAN' | 'ERROR';

function armRetry(): void {
  if (retryTimer || !timer) return; // never stack; nothing to retry once the scheduler stopped
  retryAt = deps.now() + deps.retryDelayMs;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    retryAt = null;
    void tick('RETRY');
  }, deps.retryDelayMs);
  retryTimer.unref?.();
}

function cancelRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retryAt = null;
}

async function tick(kind: TickKind): Promise<TickOutcome> {
  if (tickInFlight) return 'BUSY';
  tickInFlight = true;
  try {
    const minutes = await syncIntervalMinutes();
    // `timer` is null once the scheduler was stopped while the setting was read.
    if (timer && minutes !== armedMinutes) {
      logger.info(`Google sync : the interval setting changed from ${armedMinutes} to ${minutes} min; the timer is re-armed.`);
      arm(minutes);
    }

    if (!(await isSyncEnabled())) return 'OFF';
    if (!syncConfig().configured) return 'NOT_CONFIGURED';
    if (isSyncRunning()) return 'BUSY';
    // This tick is the attempt a pending retry was waiting to make.
    if (kind !== 'RETRY') cancelRetry();

    const tabs = await enabledTabs();
    // Every per-tab switch is off: nothing to read, and no empty "successful" job either
    // (the status says OFF with the reason, live-status.ts).
    if (tabs.length === 0) return 'NO_TABS';
    const reads = await deps.readTabs(tabs);
    const checkedAt = new Date(deps.now()).toISOString();
    const failedTabs = tabs.filter((t) => { const r = reads.get(t); return !r || 'error' in r; });
    const hashes: Record<string, string> = {};
    for (const t of tabs) {
      const r = reads.get(t);
      if (r && 'grid' in r) hashes[t] = gridHash(r.grid);
    }
    const config = await configFingerprint();
    const trigger: SyncOptions['trigger'] = kind === 'STARTUP' ? 'STARTUP' : 'SCHEDULED';
    const check = (result: CheckResult, jobId: number | null) =>
      saveLastCheck({ at: checkedAt, result, trigger: kind, tabs: tabs.length, failedTabs, jobId });

    if (kind !== 'STARTUP' && failedTabs.length === 0) {
      const baseline = await loadBaseline();
      const age = baseline ? deps.now() - Date.parse(baseline.finishedAt) : Number.POSITIVE_INFINITY;
      if (baseline && baseline.config === config && age >= 0 && age < UNCHANGED_SKIP_MAX_AGE_MS && sameHashes(hashes, baseline.hashes)) {
        await check('UNCHANGED', null);
        return 'UNCHANGED';
      }
    }

    // The read took a moment: the switch or a manual run may have changed meanwhile.
    if (!(await isSyncEnabled())) return 'OFF';
    if (isSyncRunning()) return 'BUSY';

    const reader = async (name: string): Promise<string[][]> => {
      const r = reads.get(name);
      if (!r) return readSheet(name); // a tab switched on after the read above
      if ('error' in r) throw r.error;
      return r.grid;
    };
    let result: SyncResult;
    try {
      result = await deps.runSync({ trigger, reader });
    } catch (err) {
      await check(failedTabs.length > 0 ? 'READ_FAILED' : 'CHANGED', null);
      throw err;
    }
    await check(failedTabs.length > 0 ? 'READ_FAILED' : 'CHANGED', result.jobId);

    if (failedTabs.length === 0) {
      // Fingerprints are kept only after a run that read every tab and applied every one.
      if (runAppliedEveryTab(result, tabs)) {
        await saveBaseline({ jobId: result.jobId, finishedAt: new Date(deps.now()).toISOString(), config, hashes });
      } else {
        await clearBaseline();
      }
    } else {
      logger.warn(`Google sync : ${failedTabs.length} tab(s) could not be read (${failedTabs.join(', ')}).${kind === 'RETRY' ? '' : ` One retry in ${Math.round(deps.retryDelayMs / 1000)} s.`}`);
      if (kind !== 'RETRY') armRetry();
    }
    return 'RAN';
  } catch (err) {
    // A scheduled sync failure must never take the server down.
    logger.warn('Scheduled Google sync failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 'ERROR';
  } finally {
    tickInFlight = false;
  }
}

/* ── Start / stop ───────────────────────────────────────────────────────────── */

export async function startSyncScheduler(): Promise<void> {
  if (timer) return;

  await closeOrphanedJobs().catch((err) => {
    logger.warn('Google sync : could not close jobs left RUNNING by an earlier process', {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  const cfg = syncConfig();
  const enabled = await isSyncEnabled().catch(() => false);

  if (cfg.mode === 'none') {
    logger.info('Google sync : not configured (the ERP runs normally from SQL).');
    return;
  }

  // Armed whenever credentials are NAMED: a key file missing at start-up (config/google.ts)
  // is reported here and skipped by each tick, and the runs resume once the file is back,
  // as they did before the missing file counted as "not configured".
  const minutes = await syncIntervalMinutes();
  if (timer) return;
  arm(minutes);

  // One run soon after start-up rather than a whole interval later. The tick itself
  // respects the toggle, the credentials and a run already in progress.
  startupAt = deps.now() + deps.startupDelayMs;
  startupTimer = setTimeout(() => {
    startupTimer = null;
    startupAt = null;
    void tick('STARTUP');
  }, deps.startupDelayMs);
  startupTimer.unref?.();

  if (!cfg.configured) {
    logger.warn(`Google sync : ${cfg.reason ?? 'the credentials cannot be used.'} Polling every ${minutes} min; no run starts until they can.`);
    return;
  }
  logger.info(
    `Google sync : credentials present (${cfg.mode}); polling every ${minutes} min while the toggle is ON ` +
    `(currently ${enabled ? 'ON' : 'OFF'}); first check in ${Math.round(deps.startupDelayMs / 1000)} s.`,
  );
}

export function stopSyncScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
  startupAt = null;
  cancelRetry();
  armedMinutes = 0;
  nextIntervalAt = null;
}

/** Exposed so tests can drive one tick deterministically. */
export async function runSchedulerTick(kind: TickKind = 'SCHEDULED'): Promise<TickOutcome> { return tick(kind); }

/** Tests: whether a retry is waiting. */
export const retryPending = (): boolean => retryTimer !== null;
