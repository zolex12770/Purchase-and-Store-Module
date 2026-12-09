/**
 * Timer of the Purchase FMS CLOSE worker (migration 115): ~90 s after start, then every 15 minutes.
 * A tick runs only while fms_close.enabled is ON and Live Sync (google_sync.enabled) is ON, like every
 * other Google worker; never in a test process. Overlapping runs are refused (service.ts).
 */
import { env } from '../../config/env.js';
import { query } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { fmsCloseRunning, runFmsClose } from './service.js';

export const FMS_CLOSE_INTERVAL_MS = 15 * 60_000;
export const FMS_CLOSE_FIRST_DELAY_MS = 90_000;
export const ENABLED_KEY = 'fms_close.enabled';

let firstTimer: NodeJS.Timeout | null = null;
let timer: NodeJS.Timeout | null = null;
let lastTickAt: string | null = null;
let nextTickAt: string | null = null;

const on = (v: unknown) => v === true || v === 'true';

export async function fmsCloseSwitches(): Promise<{ enabled: boolean; liveSync: boolean }> {
  const rows = await query<{ key: string; value: unknown }>(
    'SELECT key, value FROM app_settings WHERE key = ANY($1::text[])', [[ENABLED_KEY, 'google_sync.enabled']],
  );
  const get = (k: string) => rows.find((r) => r.key === k)?.value;
  return { enabled: on(get(ENABLED_KEY)), liveSync: on(get('google_sync.enabled')) };
}

async function tick(trigger: 'SCHEDULED' | 'STARTUP'): Promise<void> {
  lastTickAt = new Date().toISOString();
  nextTickAt = new Date(Date.now() + FMS_CLOSE_INTERVAL_MS).toISOString();
  try {
    const s = await fmsCloseSwitches();
    if (!s.enabled || !s.liveSync || fmsCloseRunning()) return;
    const r = await runFmsClose({ trigger });
    logger.info(
      `Purchase FMS CLOSE: ${r.status}${r.warning ? ` (${r.warning})` : ''}; closed ${r.counts.closedNow}, reopened ${r.counts.reopenedNow}, `
      + `already closed ${r.counts.alreadyClosed}, fully ordered ${r.counts.fullyOrdered}, not found ${r.counts.indentNotFound + r.counts.lineNotFound}.`,
    );
  } catch (err) {
    logger.error('Purchase FMS CLOSE tick failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

export function startFmsCloseScheduler(): void {
  if (timer || firstTimer || env.NODE_ENV === 'test') return;
  nextTickAt = new Date(Date.now() + FMS_CLOSE_FIRST_DELAY_MS).toISOString();
  firstTimer = setTimeout(() => {
    firstTimer = null;
    void tick('STARTUP');
    timer = setInterval(() => { void tick('SCHEDULED'); }, FMS_CLOSE_INTERVAL_MS);
    timer.unref?.();
  }, FMS_CLOSE_FIRST_DELAY_MS);
  firstTimer.unref?.();
  logger.info('Purchase FMS CLOSE: checking every 15 minutes (runs only while fms_close.enabled and Live Sync are ON).');
}

export function stopFmsCloseScheduler(): void {
  if (firstTimer) clearTimeout(firstTimer);
  if (timer) clearInterval(timer);
  firstTimer = null;
  timer = null;
}

export function fmsCloseSchedulerStatus() {
  return {
    started: Boolean(timer || firstTimer),
    intervalMs: FMS_CLOSE_INTERVAL_MS,
    lastTickAt,
    nextTickAt,
    running: fmsCloseRunning(),
  };
}
