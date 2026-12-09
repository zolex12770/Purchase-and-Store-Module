/**
 * Job Work 4-Sheet Periodic Scheduler & Debounced Replica Mirror ([9], [11], [12], [13]).
 *
 * Keeps the 3 Job Work operational Google Spreadsheets (Outsourced FMS, Conversion & Moulding,
 * Returnable Gate Pass) continuously ingested into PostgreSQL/PGlite and mirrors ERP Job Work
 * state back to the Job Work Database Replica spreadsheet ([9]) on every tick and after ERP
 * Job Work mutations, obeying Live Sync (google_sync.enabled) and exclusive execution locking.
 */
import { env } from '../../config/env.js';
import { ConflictError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { googleKeyFileProblem } from '../../config/google.js';
import { ingestAllJobWorkSheets, isLiveSyncOn, syncToReplicaSheet } from './sync-engine.js';

export const JOB_WORK_SYNC_INTERVAL_MS = 15 * 60_000;
export const JOB_WORK_FIRST_DELAY_MS = 120_000;
export const JOB_WORK_REPLICA_DEBOUNCE_MS = 5_000;

let jobWorkSyncBusy = false;
let firstTimer: NodeJS.Timeout | null = null;
let intervalTimer: NodeJS.Timeout | null = null;
let replicaDebounceTimer: NodeJS.Timeout | null = null;

let lastTickAt: string | null = null;
let lastSuccessAt: string | null = null;
let lastError: string | null = null;
let lastSummary: Record<string, unknown> | null = null;
let nextTickAt: string | null = null;

export function isJobWorkSyncBusy(): boolean {
  return jobWorkSyncBusy;
}

/** Ensures only one Job Work ingest or replica mirror runs at a time across routes & scheduler. */
export async function exclusiveJobWorkSync<T>(fn: () => Promise<T>): Promise<T> {
  if (jobWorkSyncBusy) {
    throw ConflictError('A Job Work sheet ingest or replica mirror is already running. Please wait for it to finish.');
  }
  jobWorkSyncBusy = true;
  try {
    return await fn();
  } finally {
    jobWorkSyncBusy = false;
  }
}

export interface JobWorkTickDeps {
  isLiveSyncOn?: () => Promise<boolean>;
  hasGoogleKey?: () => boolean;
  ingestAll?: typeof ingestAllJobWorkSheets;
  mirrorReplica?: typeof syncToReplicaSheet;
}

/** Runs one ingest -> replica mirror cycle under exclusive lock when Live Sync is ON and key exists. */
export async function runJobWorkSyncTick(deps: JobWorkTickDeps = {}): Promise<{ ran: boolean; skippedReason?: string }> {
  lastTickAt = new Date().toISOString();
  const checkLive = deps.isLiveSyncOn ?? isLiveSyncOn;
  const checkKey = deps.hasGoogleKey ?? (() => !googleKeyFileProblem());
  const ingestAll = deps.ingestAll ?? ingestAllJobWorkSheets;
  const mirrorReplica = deps.mirrorReplica ?? syncToReplicaSheet;

  if (!(await checkLive())) {
    return { ran: false, skippedReason: 'LIVE_SYNC_OFF' };
  }
  if (!checkKey()) {
    return { ran: false, skippedReason: 'NO_GOOGLE_KEY' };
  }
  if (jobWorkSyncBusy) {
    return { ran: false, skippedReason: 'BUSY' };
  }

  try {
    const ingestResult = await exclusiveJobWorkSync(async () => {
      const ingest = await ingestAll();
      await mirrorReplica();
      return ingest;
    });
    lastSuccessAt = new Date().toISOString();
    lastError = null;
    lastSummary = ingestResult;
    logger.info('Job Work scheduler: ingested 3 source sheets and mirrored replica spreadsheet.', { ingestResult });
    return { ran: true };
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    logger.error('Job Work scheduler tick failed', { error: lastError });
    return { ran: false, skippedReason: 'ERROR' };
  }
}

/** Triggers a debounced background replica mirror after an ERP Job Work mutation (no-op in test env). */
export function scheduleJobWorkReplicaMirror(
  delayMs = JOB_WORK_REPLICA_DEBOUNCE_MS,
  deps: Pick<JobWorkTickDeps, 'isLiveSyncOn' | 'hasGoogleKey' | 'mirrorReplica'> & { forceInTest?: boolean } = {},
): void {
  if (!deps.forceInTest && env.NODE_ENV === 'test') return;
  if (replicaDebounceTimer) clearTimeout(replicaDebounceTimer);
  replicaDebounceTimer = setTimeout(() => {
    replicaDebounceTimer = null;
    void (async () => {
      const checkLive = deps.isLiveSyncOn ?? isLiveSyncOn;
      const checkKey = deps.hasGoogleKey ?? (() => !googleKeyFileProblem());
      const mirrorReplica = deps.mirrorReplica ?? syncToReplicaSheet;
      try {
        if (!(await checkLive()) || !checkKey() || jobWorkSyncBusy) return;
        await exclusiveJobWorkSync(() => mirrorReplica());
        lastSuccessAt = new Date().toISOString();
        lastError = null;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        logger.warn('Job Work debounced replica mirror failed', { error: lastError });
      }
    })();
  }, delayMs);
  replicaDebounceTimer.unref?.();
}

export function startJobWorkScheduler(): void {
  if (firstTimer || intervalTimer || env.NODE_ENV === 'test') return;
  nextTickAt = new Date(Date.now() + JOB_WORK_FIRST_DELAY_MS).toISOString();
  firstTimer = setTimeout(() => {
    firstTimer = null;
    nextTickAt = new Date(Date.now() + JOB_WORK_SYNC_INTERVAL_MS).toISOString();
    void runJobWorkSyncTick();
    intervalTimer = setInterval(() => {
      nextTickAt = new Date(Date.now() + JOB_WORK_SYNC_INTERVAL_MS).toISOString();
      void runJobWorkSyncTick();
    }, JOB_WORK_SYNC_INTERVAL_MS);
    intervalTimer.unref?.();
  }, JOB_WORK_FIRST_DELAY_MS);
  firstTimer.unref?.();
  logger.info('Job Work scheduler: syncing 3 source sheets + replica every 15 minutes while Live Sync is ON.');
}

export function stopJobWorkScheduler(): void {
  if (firstTimer) clearTimeout(firstTimer);
  if (intervalTimer) clearInterval(intervalTimer);
  if (replicaDebounceTimer) clearTimeout(replicaDebounceTimer);
  firstTimer = null;
  intervalTimer = null;
  replicaDebounceTimer = null;
}

export function jobWorkSchedulerStatus() {
  return {
    started: Boolean(firstTimer || intervalTimer),
    intervalMs: JOB_WORK_SYNC_INTERVAL_MS,
    busy: jobWorkSyncBusy,
    replicaDebounceScheduled: Boolean(replicaDebounceTimer),
    lastTickAt,
    lastSuccessAt,
    lastError,
    lastSummary,
    nextTickAt,
  };
}
