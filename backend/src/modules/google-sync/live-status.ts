/**
 * Live Sync status (p7/live, 3-Dec-2026): one honest answer to "is the ERP getting the
 * sheet's data?", shared by GET /google-sync/status (the header control) and
 * GET /system-health/status (the data badge).
 *
 *   OFF         Live Sync is switched off, Google credentials are not configured, or every
 *               per-tab switch is off (reason given).
 *   UPDATING    a run is in progress.
 *   ERROR       the newest run FAILED, or the newest read of the sheet (a scheduler check or
 *               a run) could not read a tab.
 *   UP_TO_DATE  the sheet was last read successfully within 2 x the interval.
 *   DELAYED     otherwise (never read, or the last good read is older).
 *
 * Rows the sheet sends that the ERP refuses, conflicts and open sync issues are reported as
 * counts for information; they never make the state anything but what the reads say.
 */
import { queryOne } from '../../db/index.js';
import { isSyncEnabled, isSyncRunning, syncConfig, DRY_RUN_MESSAGE } from './engine.js';
import { syncIntervalMinutes, armedSyncIntervalMinutes, nextScheduledRunAt, ORPHANED_JOB_MESSAGE } from './scheduler.js';
import { loadLastCheck, pausedTabs, type LastCheck } from './live-check.js';

export type LiveState = 'OFF' | 'UPDATING' | 'ERROR' | 'UP_TO_DATE' | 'DELAYED';

export interface LiveRun {
  id: number;
  status: string;
  trigger: string;
  startedAt: string;
  finishedAt: string;
  created: number;
  updated: number;
  refused: number;
  conflicts: number;
  /** Tabs this run could not read from Google. */
  readFailedTabs: string[];
}

export interface LiveSyncSummary {
  state: LiveState;
  /** Why the state is OFF, ERROR or DELAYED, in plain words; null when UP_TO_DATE / UPDATING. */
  reason: string | null;
  enabled: boolean;
  configured: boolean;
  running: boolean;
  intervalMinutes: number;
  /** The newest finished real (not dry) run. */
  lastRun: LiveRun | null;
  lastRunAt: string | null;
  /** The scheduler's newest check of the sheet (heartbeat), and what it found. */
  lastCheckedAt: string | null;
  lastCheckResult: LastCheck['result'] | null;
  /** The newest time every enabled tab was read successfully. */
  lastSuccessfulReadAt: string | null;
  nextRunAt: string | null;
  /** Per-tab switches that are OFF (google_sheet_mappings.is_enabled = false). */
  pausedTabs: string[];
  /** Informational: open sync issues (refused rows, conflicts, warnings). */
  openIssues: number;
}

/** The engine's messages for a tab it could not read (engine.ts readSheet, live-check.ts readFailure). */
const READ_FAILURE = /^Could not read sheet |was not found in the configured spreadsheet|^Access to the spreadsheet was denied/;

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function readFailedTabsOf(detail: unknown): string[] {
  if (!Array.isArray(detail)) return [];
  return detail
    .filter((o): o is { sheet?: unknown; message?: unknown } => o !== null && typeof o === 'object')
    .filter((o) => typeof o.message === 'string' && READ_FAILURE.test(o.message))
    .map((o) => String(o.sheet ?? ''));
}

const DRY_RUN_DETAIL = JSON.stringify([{ message: DRY_RUN_MESSAGE }]);

/**
 * Newest by START: a job closed at start-up as orphaned (scheduler.ts) gets a fresh
 * finished_at, but it is an old run and must not pass for the newest one. Orphans are left
 * out altogether: a run cut short by the nightly shutdown says nothing about whether the
 * sheet can be read now.
 */
async function newestRun(): Promise<LiveRun | null> {
  const row = await queryOne<{
    id: number; status: string; trigger_source: string; started_at: string; finished_at: string;
    rows_inserted: number; rows_updated: number; rows_rejected: number; conflicts: number; detail: unknown;
  }>(
    `SELECT id, status, trigger_source, started_at, finished_at, rows_inserted, rows_updated, rows_rejected, conflicts, detail
       FROM google_sync_jobs
      WHERE finished_at IS NOT NULL AND status <> 'RUNNING' AND NOT (detail @> $1::jsonb)
        AND message IS DISTINCT FROM $2
      ORDER BY started_at DESC, id DESC LIMIT 1`,
    [DRY_RUN_DETAIL, ORPHANED_JOB_MESSAGE],
  );
  if (!row) return null;
  return {
    id: num(row.id), status: row.status, trigger: row.trigger_source,
    startedAt: iso(row.started_at)!, finishedAt: iso(row.finished_at)!,
    created: num(row.rows_inserted), updated: num(row.rows_updated), refused: num(row.rows_rejected), conflicts: num(row.conflicts),
    readFailedTabs: readFailedTabsOf(row.detail),
  };
}

/**
 * The reasons are shown to every signed-in user (system-health status): plain words, no
 * counts, sheet names or codes. The tab names are in the header popover's detail
 * (lastRun.readFailedTabs / the sync screen).
 */
const READ_FAILED_REASON = 'Part of the business sheet could not be read from Google; the next check retries.';

/** Pure state rule (unit-tested): see the file header. */
export function liveStateOf(f: {
  enabled: boolean; configured: boolean; notConfiguredReason?: string | null; running: boolean;
  /** Every per-tab switch is off: the scheduler reads nothing. */
  noTabsEnabled?: boolean;
  intervalMinutes: number; lastRun: LiveRun | null; lastCheck: LastCheck | null; now: number;
}): { state: LiveState; reason: string | null; lastSuccessfulReadAt: string | null } {
  const runOk = f.lastRun && f.lastRun.status !== 'FAILED' && f.lastRun.readFailedTabs.length === 0 ? f.lastRun.finishedAt : null;
  const checkOk = f.lastCheck && f.lastCheck.result !== 'READ_FAILED' ? f.lastCheck.at : null;
  const goodTimes = [runOk, checkOk].filter((t): t is string => Boolean(t)).map((t) => Date.parse(t));
  const lastSuccessfulReadAt = goodTimes.length > 0 ? new Date(Math.max(...goodTimes)).toISOString() : null;

  if (!f.enabled) return { state: 'OFF', reason: 'Live Sync is switched off.', lastSuccessfulReadAt };
  if (!f.configured) {
    return { state: 'OFF', reason: f.notConfiguredReason ?? 'The Google Sheets connection is not configured on the server.', lastSuccessfulReadAt };
  }
  if (f.running) return { state: 'UPDATING', reason: null, lastSuccessfulReadAt };
  if (f.noTabsEnabled) return { state: 'OFF', reason: 'Every sheet tab is paused on the Google Sheets sync screen.', lastSuccessfulReadAt };

  // The newest event decides whether reading works now: a run, or a later scheduler check.
  const runAt = f.lastRun ? Date.parse(f.lastRun.finishedAt) : -Infinity;
  const checkAt = f.lastCheck ? Date.parse(f.lastCheck.at) : -Infinity;
  if (f.lastRun && runAt >= checkAt) {
    if (f.lastRun.status === 'FAILED') return { state: 'ERROR', reason: 'The last synchronisation failed.', lastSuccessfulReadAt };
    if (f.lastRun.readFailedTabs.length > 0) {
      return { state: 'ERROR', reason: READ_FAILED_REASON, lastSuccessfulReadAt };
    }
  } else if (f.lastCheck && f.lastCheck.result === 'READ_FAILED') {
    return { state: 'ERROR', reason: READ_FAILED_REASON, lastSuccessfulReadAt };
  }

  if (!lastSuccessfulReadAt) return { state: 'DELAYED', reason: 'The sheet has not been read yet.', lastSuccessfulReadAt };
  const ageMin = (f.now - Date.parse(lastSuccessfulReadAt)) / 60_000;
  if (ageMin <= 2 * f.intervalMinutes) return { state: 'UP_TO_DATE', reason: null, lastSuccessfulReadAt };
  return { state: 'DELAYED', reason: `The sheet was last read ${Math.round(ageMin)} minutes ago.`, lastSuccessfulReadAt };
}

export async function liveSyncSummary(now = Date.now()): Promise<LiveSyncSummary> {
  const cfg = syncConfig();
  const enabled = await isSyncEnabled();
  const setting = await syncIntervalMinutes();
  // Until its next tick the timer may still run at an interval the setting has since replaced.
  const intervalMinutes = Math.max(setting, armedSyncIntervalMinutes() ?? 0);
  const running = isSyncRunning();
  const lastRun = await newestRun();
  const lastCheck = await loadLastCheck();
  const open = await queryOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM google_sync_errors WHERE resolved_at IS NULL');
  const paused = await pausedTabs();
  const enabledCount = await queryOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM google_sheet_mappings WHERE is_enabled = TRUE');
  const { state, reason, lastSuccessfulReadAt } = liveStateOf({
    enabled, configured: cfg.configured, notConfiguredReason: cfg.reason ?? null, running,
    noTabsEnabled: num(enabledCount?.n) === 0, intervalMinutes, lastRun, lastCheck, now,
  });
  return {
    state, reason, enabled, configured: cfg.configured, running, intervalMinutes,
    lastRun, lastRunAt: lastRun?.finishedAt ?? null,
    lastCheckedAt: lastCheck?.at ?? null, lastCheckResult: lastCheck?.result ?? null,
    lastSuccessfulReadAt,
    nextRunAt: enabled && cfg.configured ? nextScheduledRunAt() : null,
    pausedTabs: paused,
    openIssues: num(open?.n),
  };
}

