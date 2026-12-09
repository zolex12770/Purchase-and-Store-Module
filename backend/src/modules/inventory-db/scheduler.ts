/**
 * The Inventory Database worker: one export at a time, every GOOGLE_INV_DB_INTERVAL_MINUTES
 * (default 10), or at once when an administrator asks for a run, a full export or a deep
 * verification. A failure backs off exponentially (1, 2, 4 … up to 30 minutes) and is kept
 * as a dead letter until a later run succeeds. Google being unreachable never affects the
 * ERP: the next run writes whatever changed in the meantime.
 *
 * Off unless configured AND enabled (config.ts), and while the header's Live Sync switch
 * (app_settings google_sync.enabled) is off — the same master switch every Google sync obeys.
 */
import { query, execute } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { isSyncEnabled } from '../google-sync/engine.js';
import { invDbConfig } from './config.js';
import { runExport, isRunning } from './engine.js';

const TICK_MS = 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;

let timer: NodeJS.Timeout | null = null;
let ticking = false;

async function due(intervalMinutes: number): Promise<boolean> {
  const [row] = await query<{ backoff_over: boolean; asked: boolean; interval_due: boolean }>(
    `SELECT next_attempt_at <= now() AS backoff_over,
            (run_requested_at IS NOT NULL OR full_export_requested_at IS NOT NULL OR deep_verify_requested_at IS NOT NULL
             OR last_full_export_at IS NULL OR spreadsheet_id IS DISTINCT FROM $2) AS asked,
            (last_attempt_at IS NULL OR last_attempt_at <= now() - ($1 * INTERVAL '1 minute')) AS interval_due
       FROM inventory_db_state WHERE id = 1`,
    [intervalMinutes, invDbConfig().spreadsheetId],
  );
  if (!row) return false;
  return row.backoff_over && (row.asked || row.interval_due);
}

async function recordFailure(message: string): Promise<void> {
  const [row] = await query<{ consecutive_failures: number }>(
    `UPDATE inventory_db_state
        SET consecutive_failures = consecutive_failures + 1, last_error = $1,
            next_attempt_at = now() + (LEAST($2 * POWER(2, LEAST(consecutive_failures, 5)), $3) * INTERVAL '1 millisecond'),
            updated_at = now()
      WHERE id = 1 RETURNING consecutive_failures`,
    [message.slice(0, 2000), BACKOFF_BASE_MS, BACKOFF_MAX_MS],
  );
  logger.warn(`Inventory DB sheet: run failed (attempt ${row?.consecutive_failures ?? '?'}); retried later with back-off. ${message}`);
}

export async function tick(): Promise<void> {
  if (ticking || isRunning()) return;
  ticking = true;
  try {
    const cfg = invDbConfig();
    if (!cfg.configured || !cfg.enabled) return;
    if (!(await isSyncEnabled().catch(() => false))) return;
    if (!(await due(cfg.intervalMinutes))) return;
    try {
      const r = await runExport({});
      logger.info(`Inventory DB sheet: ${r.message} (${r.apiCalls.writes} write / ${r.apiCalls.reads} read call(s), ${Math.round(r.durationMs / 1000)} s).`);
    } catch (err) {
      await recordFailure(err instanceof Error ? err.message : String(err));
    }
  } catch (err) {
    logger.warn(`Inventory DB sheet: scheduler tick failed — ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    ticking = false;
  }
}

export function startInventoryDbScheduler(): void {
  if (timer) return;
  const cfg = invDbConfig();
  if (!cfg.configured) {
    logger.info(`Inventory DB sheet: inactive — ${cfg.reason}`);
    return;
  }
  if (!cfg.enabled) {
    logger.info('Inventory DB sheet: configured but GOOGLE_INV_DB_SYNC_ENABLED is not true — nothing is written.');
    return;
  }
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
  logger.info(`Inventory DB sheet: writing spreadsheet ${cfg.spreadsheetId} every ${cfg.intervalMinutes} min (key from ${cfg.keySource}).`);
}

export function stopInventoryDbScheduler(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

/** Asks the worker for a run at its next tick (clears any back-off). */
export async function requestRun(kind: 'run' | 'full' | 'verify', userId: number | null): Promise<void> {
  if (kind === 'full') {
    await execute('UPDATE inventory_db_state SET full_export_requested_at = now(), full_export_requested_by = $1, next_attempt_at = now(), updated_at = now() WHERE id = 1', [userId]);
  } else if (kind === 'verify') {
    await execute('UPDATE inventory_db_state SET deep_verify_requested_at = now(), next_attempt_at = now(), updated_at = now() WHERE id = 1');
  } else {
    await execute('UPDATE inventory_db_state SET run_requested_at = now(), next_attempt_at = now(), updated_at = now() WHERE id = 1');
  }
}
