/**
 * Automatic inventory sync. The inventory figures in production stopped on 2026-10-17
 * because the five inventory spreadsheets were read only when someone pressed Sync;
 * this reads them on a timer, as google-sync/scheduler.ts polls the business sheet.
 *
 * A run starts only while
 *   · the Live Sync toggle (google_sync.enabled) is ON,
 *   · inventory_sync.enabled is on (it is by default),
 *   · the Google key can be used (config/google.ts),
 *   · no inventory run is in progress (a manual one included),
 *   · no backup is being written (it reads table by table: a sync committing halfway
 *     would leave a restore point that is half before and half after it), and
 *   · no business-sheet sync is running: a google_sync_jobs row RUNNING that started in
 *     the last 10 minutes (an older one was left by a server that stopped mid-run).
 * Both settings and inventory_sync.interval_minutes (10 to 240, default 30) are read at
 * every check, once a minute, so a change applies without a restart.
 *
 * The first run is about five minutes after start-up, then one every interval. The
 * business sync ticks every GOOGLE_SYNC_INTERVAL_MINUTES from start-up; a run here never
 * starts in the minute before one of its ticks nor in the two minutes after one.
 *
 * An automatic run never applies what the safety valve holds back (that takes an
 * administrator's "apply large changes"), records sync mode SCHEDULED with no user, and
 * vacuums only when it changed something (sync-engine.ts).
 */
import { env } from '../../config/env.js';
import { googleKeyFile, googleKeyFileProblem } from '../../config/google.js';
import { query, queryOne } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { isBackupRunning } from '../admin/backup-service.js';
import {
  activeInventorySync, newRunId, syncAllInventoryCategories, type CategorySyncResult, type SyncOptions,
} from './sync-engine.js';

const MINUTE = 60_000;
/** The first run, after start-up. */
const FIRST_RUN_MS = 5 * MINUTE;
/** How often the settings are read and a due run is looked for. */
const CHECK_MS = MINUTE;
/** The inventory_sync.interval_minutes values accepted; anything else is the default. */
export const INTERVAL_LIMITS = { min: 10, max: 240 } as const;

/* ── Settings ───────────────────────────────────────────────────────────────── */

export interface InventorySchedule {
  /** The Live Sync toggle, google_sync.enabled. */
  liveSync: boolean;
  /** inventory_sync.enabled. */
  enabled: boolean;
  intervalMinutes: number;
}

/**
 * inventory_sync.interval_minutes as whole minutes from 10 to 240; anything else, or no
 * setting, is the default: INVENTORY_SYNC_INTERVAL_MINUTES (30 unless set).
 */
export function parseIntervalMinutes(value: unknown, fallback: number = env.INVENTORY_SYNC_INTERVAL_MINUTES): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isInteger(n) && n >= INTERVAL_LIMITS.min && n <= INTERVAL_LIMITS.max ? n : fallback;
}

export async function readInventorySchedule(): Promise<InventorySchedule> {
  const rows = await query<{ key: string; value: unknown }>(
    `SELECT key, value FROM app_settings
      WHERE key IN ('google_sync.enabled', 'inventory_sync.enabled', 'inventory_sync.interval_minutes')`,
  );
  const get = (key: string) => rows.find((r) => r.key === key)?.value;
  const live = get('google_sync.enabled');
  const own = get('inventory_sync.enabled');
  return {
    // As google-sync/engine.ts isSyncEnabled() reads the toggle: ON only when true.
    liveSync: live === true || live === 'true',
    // On unless switched off; no setting is the default, on.
    enabled: !(own === false || (typeof own === 'string' && own.trim().toLowerCase() === 'false')),
    intervalMinutes: parseIntervalMinutes(get('inventory_sync.interval_minutes')),
  };
}

/* ── One run ────────────────────────────────────────────────────────────────── */

/** Why an automatic run did not start. */
export type InventorySyncSkip =
  | 'LIVE_SYNC_OFF' | 'INVENTORY_SYNC_OFF' | 'NOT_CONFIGURED'
  | 'INVENTORY_SYNC_RUNNING' | 'BACKUP_RUNNING' | 'BUSINESS_SYNC_RUNNING';

export type ScheduledRunOutcome =
  | { ran: false; skipped: InventorySyncSkip }
  | { ran: true; runId: string; results: CategorySyncResult[] };

/** A business-sheet sync in progress; a RUNNING row older than 10 minutes was left by a stopped server. */
async function businessSyncRunning(): Promise<boolean> {
  const row = await queryOne<{ id: string }>(
    `SELECT id FROM google_sync_jobs WHERE status = 'RUNNING' AND started_at > now() - interval '10 minutes' LIMIT 1`,
  );
  return row !== null;
}

async function skipReason(schedule: InventorySchedule): Promise<InventorySyncSkip | null> {
  if (!schedule.liveSync) return 'LIVE_SYNC_OFF';
  if (!schedule.enabled) return 'INVENTORY_SYNC_OFF';
  if (googleKeyFileProblem()) return 'NOT_CONFIGURED';
  if (activeInventorySync()) return 'INVENTORY_SYNC_RUNNING';
  if (isBackupRunning()) return 'BACKUP_RUNNING';
  if (await businessSyncRunning()) return 'BUSINESS_SYNC_RUNNING';
  return null;
}

/** One line per run with each category's status, and a warning naming what was blocked or failed. */
function logRun(runId: string, results: CategorySyncResult[], ms: number): void {
  logger.info(
    `Inventory sync (automatic) ${runId}: ${results.map((r) => `${r.category} ${r.status}`).join(', ')}; ${(ms / 1000).toFixed(1)} s`,
  );
  const problems = results.flatMap((r) => (r.status === 'FAILED'
    ? [`${r.category} FAILED: ${r.errorMessage ?? ''}`]
    : r.tabs.filter((t) => t.status === 'BLOCKED').map((t) => `${r.category} '${t.tab.trim()}' BLOCKED: ${t.message ?? ''}`)));
  if (problems.length > 0) logger.warn(`Inventory sync (automatic) ${runId}: ${problems.join(' | ')}`);
}

async function attempt(schedule: InventorySchedule, reader?: SyncOptions['reader']): Promise<ScheduledRunOutcome> {
  const skipped = await skipReason(schedule);
  if (skipped) return { ran: false, skipped };
  const runId = newRunId();
  const started = Date.now();
  let results: CategorySyncResult[];
  try {
    // Never applyLargeChanges: what the safety valve holds back waits for an administrator.
    results = await syncAllInventoryCategories({ trigger: 'SCHEDULED', runId, userId: null, reader });
  } catch (err) {
    // A manual run that started since the check above.
    if ((err as { code?: string }).code === 'SYNC_RUNNING') return { ran: false, skipped: 'INVENTORY_SYNC_RUNNING' };
    throw err;
  }
  logRun(runId, results, Date.now() - started);
  return { ran: true, runId, results };
}

/**
 * Reads the settings and makes one automatic run when every condition holds, or says
 * why not — what the scheduler does when a run falls due. Exported for the tests, which
 * supply the sheet contents (`reader`).
 */
export async function runScheduledInventorySync(test: Pick<SyncOptions, 'reader'> = {}): Promise<ScheduledRunOutcome> {
  return attempt(await readInventorySchedule(), test.reader);
}

/* ── Timing ─────────────────────────────────────────────────────────────────── */

/**
 * `at`, moved clear of the business-sheet sync's ticks: every `everyMinutes` from
 * `armedAt` (index.ts starts both schedulers one after the other), so never in the
 * minute before a tick nor the two minutes after it. Ticks under five minutes apart
 * leave no gap worth keeping; the RUNNING check still applies.
 */
export function clearOfBusinessSync(at: number, armedAt: number, everyMinutes: number): number {
  const every = Math.max(1, everyMinutes) * MINUTE;
  if (every < 5 * MINUTE) return at;
  const phase = (((at - armedAt) % every) + every) % every;
  if (phase < 2 * MINUTE) return at + 2 * MINUTE - phase;
  if (phase > every - MINUTE) return at + (every - phase) + 2 * MINUTE;
  return at;
}

/**
 * When the next automatic run is due: five minutes after start-up, then the interval
 * after the previous run started (and at least a minute after it ended); never before
 * `now`, and clear of the business sync's ticks.
 */
export function nextRunTime(
  now: number,
  s: { armedAt: number; intervalMinutes: number; lastStartedAt: number | null; lastEndedAt: number | null },
  businessEveryMinutes: number = env.GOOGLE_SYNC_INTERVAL_MINUTES,
): number {
  const due = s.lastStartedAt === null
    ? s.armedAt + FIRST_RUN_MS
    : Math.max(s.lastStartedAt + s.intervalMinutes * MINUTE, (s.lastEndedAt ?? s.lastStartedAt) + MINUTE);
  return clearOfBusinessSync(Math.max(due, now), s.armedAt, businessEveryMinutes);
}

/* ── Scheduler ──────────────────────────────────────────────────────────────── */

let timer: NodeJS.Timeout | null = null;
let armed = false;
let armedAt = 0;
const state = {
  enabled: false,
  intervalMinutes: env.INVENTORY_SYNC_INTERVAL_MINUTES,
  running: false,
  nextRunAt: null as number | null,
  lastTickAt: null as number | null,
  lastStartedAt: null as number | null,
  lastEndedAt: null as number | null,
  lastError: null as string | null,
};

/** Takes the settings read at a check into the state. */
function applySchedule(schedule: InventorySchedule, now: number): void {
  state.intervalMinutes = schedule.intervalMinutes;
  state.enabled = schedule.liveSync && schedule.enabled && googleKeyFileProblem() === null;
  state.nextRunAt = state.enabled ? nextRunTime(now, { armedAt, ...state }) : null;
}

async function check(): Promise<void> {
  timer = null;
  try {
    const schedule = await readInventorySchedule();
    const now = Date.now();
    applySchedule(schedule, now);
    if (state.nextRunAt !== null && state.nextRunAt <= now) {
      state.lastTickAt = now;
      state.running = true;
      try {
        // Skipped because another sync or a backup is running: looked at again at the next check.
        const outcome = await attempt(schedule);
        if (outcome.ran) {
          state.lastStartedAt = now;
          state.lastEndedAt = Date.now();
          const failed = outcome.results.filter((r) => r.status === 'FAILED');
          state.lastError = failed.length > 0 ? failed.map((r) => `${r.category}: ${r.errorMessage ?? 'failed'}`).join(' ') : null;
          applySchedule(schedule, state.lastEndedAt);
        }
      } finally {
        state.running = false;
      }
    }
  } catch (err) {
    // An automatic run that fails must never take the server down; the next check tries again.
    state.lastError = err instanceof Error ? err.message : String(err);
    logger.warn('Automatic inventory sync failed', { error: state.lastError });
  } finally {
    if (armed) arm();
  }
}

/** Next check: at the due time when that is within a minute, else in a minute (also after a skip). */
function arm(): void {
  const until = state.nextRunAt === null ? CHECK_MS : state.nextRunAt - Date.now();
  timer = setTimeout(() => void check(), until > 0 ? Math.min(CHECK_MS, until) : CHECK_MS);
  // Do not hold the event loop open on shutdown.
  timer.unref?.();
}

export async function startInventoryScheduler(): Promise<void> {
  if (armed) return;
  // The key is named in backend/.env, read at start-up: without one no run can ever start.
  if (!googleKeyFile()) {
    logger.info('Inventory sync : not configured (no Google key); the inventory sheets are not read automatically.');
    return;
  }
  armed = true;
  armedAt = Date.now();
  Object.assign(state, { running: false, nextRunAt: null, lastTickAt: null, lastStartedAt: null, lastEndedAt: null, lastError: null });
  let schedule: InventorySchedule | null = null;
  try {
    schedule = await readInventorySchedule();
    applySchedule(schedule, armedAt);
  } catch {
    // The first check reads the settings again.
  }
  arm();

  const problem = googleKeyFileProblem();
  if (problem) {
    logger.warn(`Inventory sync : ${problem} Checking every minute; no automatic run starts until the key can be used.`);
    return;
  }
  logger.info(
    `Inventory sync : automatic every ${state.intervalMinutes} min while Live Sync is ON ` +
    `(currently ${schedule?.liveSync ? 'ON' : 'OFF'}${schedule && !schedule.enabled ? '; switched off by inventory_sync.enabled' : ''}); ` +
    'first run about 5 min after start-up.',
  );
}

export function stopInventoryScheduler(): void {
  armed = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

export interface InventorySchedulerStatus {
  /** Automatic runs are on: Live Sync and inventory_sync.enabled are ON and the Google key can be used. */
  enabled: boolean;
  intervalMinutes: number;
  /** An automatic run is in progress. */
  running: boolean;
  /** When the next automatic run is due; null while they are off. */
  nextRunAt: string | null;
  /** When a run last fell due (it ran, or waited for another sync or a backup to finish). */
  lastTickAt: string | null;
  /** Why the last automatic run failed, or its check did; null after a run without failures. */
  lastError: string | null;
}

/** The scheduler as of its last check, at most a minute old. */
export function inventorySchedulerStatus(): InventorySchedulerStatus {
  const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
  return {
    enabled: armed && state.enabled,
    intervalMinutes: state.intervalMinutes,
    running: state.running,
    nextRunAt: armed ? iso(state.nextRunAt) : null,
    lastTickAt: iso(state.lastTickAt),
    lastError: state.lastError,
  };
}
