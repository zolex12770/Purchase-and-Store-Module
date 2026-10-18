/**
 * Automatic backups. Every 10 minutes the scheduler checks whether the newest
 * VERIFIED scheduled backup is older than backup.auto_interval_hours; if so (or
 * if there is none) it takes one and then applies retention. Catch-up rather
 * than clock-time: this PC is not always on overnight, so a backup that fell due
 * while it was off is taken soon after the next start-up.
 *
 * The same check keeps the planner statistics current, which the embedded engine
 * never does on its own (db/statistics.ts, C01): each tick analyses the tables that
 * changed by more than autovacuum's rule allows, and the tick that took an automatic
 * backup analyses every table. Each tick also deletes the idempotency answers older
 * than 24 hours (core/idempotency.ts, migration 035).
 */
import { query, queryOne } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { analyseEveryTable, analyseStaleTables, type AnalyseOutcome } from '../../db/statistics.js';
import { createBackup, applyRetention, isBackupRunning } from './backup-service.js';
import { purgeExpiredIdempotencyKeys } from '../../core/idempotency.js';

const CHECK_MS = 10 * 60 * 1000;
const FIRST_CHECK_MS = 2 * 60 * 1000;

let timer: NodeJS.Timeout | null = null;
let firstTimer: NodeJS.Timeout | null = null;

export interface BackupScheduleStatus {
  enabled: boolean;
  intervalHours: number;
  lastScheduledAt: string | null;
  nextDueAt: string | null;
  due: boolean;
}

export async function backupScheduleStatus(): Promise<BackupScheduleStatus> {
  const rows = await query<{ key: string; value: unknown }>(
    `SELECT key, value FROM app_settings WHERE key IN ('backup.auto_enabled', 'backup.auto_interval_hours')`,
  );
  const get = (k: string) => rows.find((r) => r.key === k)?.value;
  const enabled = get('backup.auto_enabled') !== false && get('backup.auto_enabled') !== 'false';
  const hours = Number(get('backup.auto_interval_hours'));
  const intervalHours = Number.isFinite(hours) && hours >= 1 ? hours : 12;
  const last = await queryOne<{ created_at: string }>(
    `SELECT created_at FROM backup_metadata WHERE kind = 'SCHEDULED' AND status = 'VERIFIED'
      ORDER BY created_at DESC LIMIT 1`,
  );
  const lastAt = last ? new Date(last.created_at) : null;
  const next = lastAt ? new Date(lastAt.getTime() + intervalHours * 3600_000) : null;
  return {
    enabled,
    intervalHours,
    lastScheduledAt: lastAt ? lastAt.toISOString() : null,
    nextDueAt: next ? next.toISOString() : null,
    due: enabled && (!next || next.getTime() <= Date.now()),
  };
}

export async function runScheduledBackupIfDue(): Promise<'TAKEN' | 'NOT_DUE' | 'SKIPPED'> {
  const status = await backupScheduleStatus();
  if (!status.due) return 'NOT_DUE';
  if (isBackupRunning()) return 'SKIPPED';
  const result = await createBackup({ kind: 'SCHEDULED', notes: `Automatic backup (every ${status.intervalHours} h)`, userId: null });
  if (result.status === 'VERIFIED') await applyRetention();
  return 'TAKEN';
}

/** One check: the backup when it is due, then the planner statistics, then the expired
    idempotency answers. Exported for the tests. */
export async function runScheduledMaintenance(): Promise<{
  backup: 'TAKEN' | 'NOT_DUE' | 'SKIPPED' | 'FAILED'; statistics: AnalyseOutcome; idempotencyKeysPurged: number | null;
}> {
  let backup: 'TAKEN' | 'NOT_DUE' | 'SKIPPED' | 'FAILED';
  try {
    backup = await runScheduledBackupIfDue();
  } catch (err) {
    // A failed automatic backup must never take the server down; it is retried next tick.
    logger.error('Automatic backup failed — will retry', { error: err instanceof Error ? err.message : String(err) });
    backup = 'FAILED';
  }
  // Never throws. After a backup every table: the counters the periodic rule reads start
  // from zero again when the process is killed (a stop on Windows), so twice a day the
  // whole database is analysed whatever they say.
  const statistics = backup === 'TAKEN'
    ? await analyseEveryTable('after the automatic backup')
    : await analyseStaleTables('periodic check');
  // A kept answer is for the retries of one form submission; after 24 hours it only takes room.
  let idempotencyKeysPurged: number | null = null;
  try {
    idempotencyKeysPurged = await purgeExpiredIdempotencyKeys();
  } catch (err) {
    logger.warn('Expired idempotency keys were not purged — will retry', { error: err instanceof Error ? err.message : String(err) });
  }
  return { backup, statistics, idempotencyKeysPurged };
}

async function tick(): Promise<void> {
  await runScheduledMaintenance().catch((err: unknown) => {
    logger.error('Scheduled maintenance failed — will retry', { error: err instanceof Error ? err.message : String(err) });
  });
}

export function startBackupScheduler(): void {
  if (timer) return;
  firstTimer = setTimeout(() => void tick(), FIRST_CHECK_MS);
  firstTimer.unref?.();
  timer = setInterval(() => void tick(), CHECK_MS);
  timer.unref?.();
  logger.info('Backups     : automatic backups on (checks every 10 min; interval and retention in Settings); the same check refreshes planner statistics.');
}

export function stopBackupScheduler(): void {
  if (firstTimer) clearTimeout(firstTimer);
  if (timer) clearInterval(timer);
  timer = null;
  firstTimer = null;
}
