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
 */
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { queryOne } from '../../db/index.js';
import { isSyncEnabled, syncConfig, runSync, isSyncRunning } from './engine.js';

const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 120;

let timer: NodeJS.Timeout | null = null;
/** The interval the timer is armed with; 0 while it is not armed. */
let armedMinutes = 0;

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

function arm(minutes: number): void {
  if (timer) clearInterval(timer);
  armedMinutes = minutes;
  timer = setInterval(() => void tick(), minutes * 60 * 1000);
  // Do not hold the event loop open on shutdown.
  timer.unref?.();
}

async function tick(): Promise<void> {
  try {
    const minutes = await syncIntervalMinutes();
    // `timer` is null once the scheduler was stopped while the setting was read.
    if (timer && minutes !== armedMinutes) {
      logger.info(`Google sync : the interval setting changed from ${armedMinutes} to ${minutes} min; the timer is re-armed.`);
      arm(minutes);
    }

    if (!(await isSyncEnabled())) return;
    if (!syncConfig().configured) return;
    if (isSyncRunning()) return;

    await runSync({ trigger: 'SCHEDULED' });
  } catch (err) {
    // A scheduled sync failure must never take the server down.
    logger.warn('Scheduled Google sync failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function startSyncScheduler(): Promise<void> {
  if (timer) return;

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

  if (!cfg.configured) {
    logger.warn(`Google sync : ${cfg.reason ?? 'the credentials cannot be used.'} Polling every ${minutes} min; no run starts until they can.`);
    return;
  }
  logger.info(
    `Google sync : credentials present (${cfg.mode}); polling every ${minutes} min while the toggle is ON ` +
    `(currently ${enabled ? 'ON' : 'OFF'}).`,
  );
}

export function stopSyncScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  armedMinutes = 0;
}

/** Exposed so tests can drive one tick deterministically. */
export async function runSchedulerTick(): Promise<void> { await tick(); }
