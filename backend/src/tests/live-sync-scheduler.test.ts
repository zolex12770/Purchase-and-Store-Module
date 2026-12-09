/**
 * Live Sync scheduler (p7/live, 3-Dec-2026): "even when sync is ON, live data is not fetched".
 *
 *   1. One STARTUP run shortly after the scheduler starts; it respects the Live Sync toggle
 *      and a run already in progress; ticks never overlap.
 *   2. RUNNING jobs left by an earlier process are closed (FAILED, "Orphaned by a server
 *      restart") and never pass for the newest run.
 *   3. A SCHEDULED tick whose sheet is unchanged since the last fully read run (< 30 min)
 *      records a heartbeat and starts no run; STARTUP never skips, nor a tick after a read
 *      failure, after 30 minutes, or when a grid changed. A run gets the grids already read.
 *   4. A tick with a tab that could not be read arms ONE retry; retries never stack.
 *   5. The live state rule (OFF / UPDATING / ERROR / UP_TO_DATE / DELAYED).
 *
 * The sheet read, the run and the clock are injected; googleapis is a fake that refuses
 * every call, so nothing here can reach the network.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
// "Configured" (API key mode) so the ticks get past the credentials check; every read is injected.
process.env.GOOGLE_API_KEY = 'TEST_KEY_NOT_REAL';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

vi.mock('googleapis', () => {
  const refuse = async () => { throw new Error('fake Google: no network in this test'); };
  const sheets = () => ({ spreadsheets: { values: { get: refuse, batchGet: refuse } } });
  return { google: { auth: { GoogleAuth: class {} }, sheets } };
});
vi.mock('google-auth-library', () => ({ GoogleAuth: class {} }));

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Scheduler = typeof import('../modules/google-sync/scheduler.js');
type LiveCheck = typeof import('../modules/google-sync/live-check.js');
type LiveStatus = typeof import('../modules/google-sync/live-status.js');
type Engine = typeof import('../modules/google-sync/engine.js');
type SyncOptions = import('../modules/google-sync/engine.js').SyncOptions;
type SyncResult = import('../modules/google-sync/engine.js').SyncResult;
type TabRead = import('../modules/google-sync/live-check.js').TabRead;

let closeDb: () => Promise<void>;
let query: Q;
let scheduler: Scheduler;
let liveCheck: LiveCheck;
let liveStatus: LiveStatus;
let engine: Engine;
let tabs: string[] = [];

const MINUTE = 60_000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const setSetting = (key: string, value: unknown) =>
  query(
    `INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  );

/* ── Injected sheet, run and clock ─────────────────────────────────────────── */

let clock = Date.now();
/** The sheet as the fake read returns it: tab -> grid, or an error for a tab that cannot be read. */
let sheet = new Map<string, string[][] | Error>();
let readCalls = 0;
let runs: SyncOptions[] = [];
/** What each tab's grid looked like to the run (through the reader it was given). */
let runGrids: Array<Map<string, string[][]>> = [];
/** Holds a fake run open until released. */
let gate: Promise<void> | null = null;

const gridOf = (tab: string, version = 1): string[][] => [['Code', 'Name'], [`${tab}-1`, `v${version}`]];

const fakeRead = async (names: string[]): Promise<Map<string, TabRead>> => {
  readCalls += 1;
  const out = new Map<string, TabRead>();
  for (const n of names) {
    const v = sheet.get(n);
    out.set(n, v instanceof Error ? { error: v } : { grid: v ?? [] });
  }
  return out;
};

const fakeRun = async (options: SyncOptions): Promise<SyncResult> => {
  runs.push(options);
  const seen = new Map<string, string[][]>();
  const sheets: SyncResult['sheets'] = [];
  for (const t of tabs) {
    const outcome = { sheet: t, entity: 'x', rowsRead: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, conflicts: 0 } as SyncResult['sheets'][number];
    try {
      const g = await options.reader!(t);
      seen.set(t, g);
      outcome.rowsRead = Math.max(0, g.length - 1);
      outcome.issuesResolved = 0;
    } catch (err) {
      outcome.message = (err as Error).message;
    }
    sheets.push(outcome);
  }
  runGrids.push(seen);
  if (gate) await gate;
  const failed = sheets.some((s) => s.message);
  return {
    jobId: runs.length, status: failed ? 'PARTIAL' : 'SUCCESS', durationMs: 1, sheets,
    totals: { read: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, conflicts: 0 }, message: '',
  };
};

function useFakes(o: { startupDelayMs?: number; retryDelayMs?: number; realRun?: boolean } = {}) {
  scheduler.setSchedulerDepsForTests({
    now: () => clock,
    readTabs: fakeRead,
    ...(o.realRun ? {} : { runSync: fakeRun }),
    startupDelayMs: o.startupDelayMs ?? 10 * MINUTE,
    retryDelayMs: o.retryDelayMs ?? 10 * MINUTE,
  });
}

async function reset(): Promise<void> {
  scheduler.stopSyncScheduler();
  clock = Date.now();
  sheet = new Map(tabs.map((t) => [t, gridOf(t)]));
  readCalls = 0;
  runs = [];
  runGrids = [];
  gate = null;
  await query('DELETE FROM google_sync_errors');
  await query('DELETE FROM google_sync_jobs');
  await query(`DELETE FROM app_settings WHERE key IN ($1, $2)`, [liveCheck.LAST_CHECK_KEY, liveCheck.BASELINE_KEY]);
  await query('UPDATE google_sheet_mappings SET is_enabled = TRUE');
  await setSetting('google_sync.enabled', true);
  await setSetting('google_sync.interval_minutes', 15);
  useFakes();
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  scheduler = await import('../modules/google-sync/scheduler.js');
  liveCheck = await import('../modules/google-sync/live-check.js');
  liveStatus = await import('../modules/google-sync/live-status.js');
  engine = await import('../modules/google-sync/engine.js');

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();

  tabs = await liveCheck.enabledTabs();
  expect(tabs.length).toBeGreaterThan(1);
});

beforeEach(reset);
afterEach(() => {
  scheduler.stopSyncScheduler();
  scheduler.setSchedulerDepsForTests();
});
afterAll(async () => {
  scheduler.stopSyncScheduler();
  if (closeDb) await closeDb();
});

/* ── 1. Start-up run ───────────────────────────────────────────────────────── */

describe('the start-up run', () => {
  it('runs once, with trigger STARTUP, shortly after the scheduler starts (not a whole interval later)', async () => {
    useFakes({ startupDelayMs: 30 });
    await scheduler.startSyncScheduler();
    expect(scheduler.nextScheduledRunAt()).not.toBeNull();
    expect(Date.parse(scheduler.nextScheduledRunAt()!) - clock).toBeLessThanOrEqual(30);
    for (let i = 0; i < 100 && runs.length === 0; i += 1) await wait(20);
    await wait(150);
    expect(runs.map((r) => r.trigger)).toEqual(['STARTUP']);
    // The next run is the interval's.
    expect(Date.parse(scheduler.nextScheduledRunAt()!) - clock).toBe(15 * MINUTE);
  });

  it('respects the Live Sync toggle', async () => {
    await setSetting('google_sync.enabled', false);
    useFakes({ startupDelayMs: 20 });
    await scheduler.startSyncScheduler();
    await wait(250);
    expect(runs).toHaveLength(0);
    expect(readCalls).toBe(0);
    expect(await scheduler.runSchedulerTick('STARTUP')).toBe('OFF');
  });

  it('does not start while a run is in progress, and ticks never overlap', async () => {
    // A run of the engine itself (e.g. a manual "Sync now") is in progress.
    let release: (g: string[][]) => void = () => undefined;
    const held = new Promise<string[][]>((r) => { release = r; });
    const manual = engine.runSync({ trigger: 'MANUAL', sheets: [tabs[0]!], reader: () => held });
    try {
      expect(await scheduler.runSchedulerTick('STARTUP')).toBe('BUSY');
      expect(readCalls).toBe(0);
    } finally {
      release([]);
      await manual;
    }

    // A tick in flight: a second tick (the interval firing during a long run) returns BUSY.
    let open: () => void = () => undefined;
    gate = new Promise<void>((r) => { open = r; });
    const first = scheduler.runSchedulerTick('SCHEDULED');
    for (let i = 0; i < 100 && runs.length === 0; i += 1) await wait(10);
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('BUSY');
    open();
    expect(await first).toBe('RAN');
    expect(runs).toHaveLength(1);
  });

  it('every per-tab switch off: no read and no empty job', async () => {
    await query('UPDATE google_sheet_mappings SET is_enabled = FALSE');
    expect(await scheduler.runSchedulerTick('STARTUP')).toBe('NO_TABS');
    expect(readCalls).toBe(0);
    expect(runs).toHaveLength(0);
    const s = await liveStatus.liveSyncSummary();
    expect(s.state).toBe('OFF');
    expect(s.pausedTabs.length).toBe(tabs.length);
  });
});

/* ── 2. Orphans ────────────────────────────────────────────────────────────── */

describe('jobs left RUNNING by an earlier process', () => {
  it('are closed as FAILED with "Orphaned by a server restart"; a job of this process is left alone', async () => {
    const ins = async (minutesAgo: number) => Number((await query<{ id: number }>(
      `INSERT INTO google_sync_jobs (status, trigger_source, sheet_id, started_at)
       VALUES ('RUNNING', 'SCHEDULED', 'x', now() - $1::int * interval '1 minute') RETURNING id`, [minutesAgo],
    ))[0]!.id);
    const old1 = await ins(9 * 24 * 60);
    const old2 = await ins(7 * 24 * 60);
    const mine = await ins(0);

    expect(await scheduler.closeOrphanedJobs(new Date(Date.now() - 5 * MINUTE))).toBe(2);
    const rows = await query<{ id: number; status: string; message: string | null; finished_at: string | null }>(
      'SELECT id, status, message, finished_at FROM google_sync_jobs ORDER BY id',
    );
    const by = new Map(rows.map((r) => [Number(r.id), r]));
    for (const id of [old1, old2]) {
      expect(by.get(id)).toMatchObject({ status: 'FAILED', message: scheduler.ORPHANED_JOB_MESSAGE });
      expect(by.get(id)!.finished_at).not.toBeNull();
    }
    expect(by.get(mine)).toMatchObject({ status: 'RUNNING', message: null });
    // Running it again changes nothing.
    expect(await scheduler.closeOrphanedJobs(new Date(Date.now() - 5 * MINUTE))).toBe(0);

    // An orphan is never "the newest run" (it would make the badge say ERROR every morning).
    await query(`DELETE FROM google_sync_jobs WHERE id = $1`, [mine]);
    await query(
      `INSERT INTO google_sync_jobs (status, trigger_source, sheet_id, started_at, finished_at, detail)
       VALUES ('PARTIAL', 'SCHEDULED', 'x', now() - interval '20 day', now() - interval '20 day', '[]'::jsonb)`,
    );
    await query(`UPDATE google_sync_jobs SET started_at = now() WHERE id = $1`, [old1]);
    const s = await liveStatus.liveSyncSummary();
    expect(s.lastRun?.status).toBe('PARTIAL');
  });

  it('are closed when the scheduler starts', async () => {
    await query(
      `INSERT INTO google_sync_jobs (status, trigger_source, sheet_id, started_at)
       VALUES ('RUNNING', 'MANUAL', 'x', now() - interval '3 day')`,
    );
    await scheduler.startSyncScheduler();
    const left = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM google_sync_jobs WHERE status = 'RUNNING'`);
    expect(left[0]!.n).toBe(0);
  });
});

/* ── 3. Unchanged-sheet skip ───────────────────────────────────────────────── */

describe('a scheduled tick on an unchanged sheet', () => {
  it('reads once, gives the run the grids it read, and skips the next tick when nothing changed', async () => {
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
    expect(readCalls).toBe(1);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.trigger).toBe('SCHEDULED');
    // The run read nothing itself: every tab came from the one read.
    for (const t of tabs) expect(runGrids[0]!.get(t)).toEqual(gridOf(t));
    expect(await liveCheck.loadBaseline()).not.toBeNull();

    clock += 5 * MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('UNCHANGED');
    expect(readCalls).toBe(2);
    expect(runs).toHaveLength(1);
    const check = await liveCheck.loadLastCheck();
    expect(check).toMatchObject({ result: 'UNCHANGED', trigger: 'SCHEDULED', failedTabs: [], jobId: null });
    expect(check!.at).toBe(new Date(clock).toISOString());

    // The heartbeat keeps the status UP_TO_DATE.
    const s = await liveStatus.liveSyncSummary(clock);
    expect(s.lastCheckedAt).toBe(new Date(clock).toISOString());
    expect(s.lastCheckResult).toBe('UNCHANGED');
  });

  it('runs when one grid changed', async () => {
    await scheduler.runSchedulerTick('SCHEDULED');
    sheet.set(tabs[1]!, gridOf(tabs[1]!, 2));
    clock += 5 * MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
    expect(runs).toHaveLength(2);
    expect(runGrids[1]!.get(tabs[1]!)).toEqual(gridOf(tabs[1]!, 2));
    // And the new grids are the baseline now.
    clock += 5 * MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('UNCHANGED');
  });

  it('runs once the last full run is 30 minutes old', async () => {
    await scheduler.runSchedulerTick('SCHEDULED');
    clock += 29 * MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('UNCHANGED');
    clock += 1 * MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
    expect(runs).toHaveLength(2);
  });

  it('never skips a STARTUP run', async () => {
    await scheduler.runSchedulerTick('SCHEDULED');
    clock += MINUTE;
    expect(await scheduler.runSchedulerTick('STARTUP')).toBe('RAN');
    expect(runs.map((r) => r.trigger)).toEqual(['SCHEDULED', 'STARTUP']);
  });

  it('never skips after a read failure, and keeps no fingerprints from a run that could not read every tab', async () => {
    sheet.set(tabs[0]!, new Error('Could not read sheet "x": Quota exceeded for quota metric \'Read requests\''));
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
    expect(await liveCheck.loadBaseline()).toBeNull();
    expect(await liveCheck.loadLastCheck()).toMatchObject({ result: 'READ_FAILED', failedTabs: [tabs[0]] });
    // The run still got the other tabs, and the failed tab's error.
    expect(runGrids[0]!.has(tabs[0]!)).toBe(false);
    expect(runGrids[0]!.get(tabs[1]!)).toEqual(gridOf(tabs[1]!));

    // Same failure again: a run again (no skip on a failed read).
    clock += MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
    expect(runs).toHaveLength(2);

    // A good baseline, then a tick whose read fails: no skip.
    sheet = new Map(tabs.map((t) => [t, gridOf(t)]));
    await scheduler.runSchedulerTick('SCHEDULED');
    expect(await liveCheck.loadBaseline()).not.toBeNull();
    sheet.set(tabs[2] ?? tabs[0]!, new Error('Could not read sheet "x": ECONNRESET'));
    clock += MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
    expect(runs).toHaveLength(4);
  });

  it('keeps no fingerprints when the run did not apply every tab', async () => {
    scheduler.setSchedulerDepsForTests({
      now: () => clock, readTabs: fakeRead, startupDelayMs: 10 * MINUTE, retryDelayMs: 10 * MINUTE,
      runSync: async (o) => {
        const r = await fakeRun(o);
        r.sheets[0]!.issuesResolved = undefined;
        r.sheets[0]!.message = 'Rows 2-3 were not applied: their batch failed twice and was rolled back (x).';
        return r;
      },
    });
    await scheduler.runSchedulerTick('SCHEDULED');
    expect(await liveCheck.loadBaseline()).toBeNull();
    clock += MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
  });

  it('a change to the sync configuration (a tab mapping) forces a run', async () => {
    await scheduler.runSchedulerTick('SCHEDULED');
    await query(`UPDATE google_sheet_mappings SET sync_order = sync_order + 1000 WHERE sheet_name = $1`, [tabs[0]]);
    clock += MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
    await query(`UPDATE google_sheet_mappings SET sync_order = sync_order - 1000 WHERE sheet_name = $1`, [tabs[0]]);
  });

  it('with the real engine: header-only tabs, a SCHEDULED job, then a heartbeat and no second job', async () => {
    useFakes({ realRun: true });
    sheet = new Map(tabs.map((t) => [t, [['Header only']]]));
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('RAN');
    const jobs = await query<{ trigger_source: string; status: string }>('SELECT trigger_source, status FROM google_sync_jobs');
    expect(jobs).toEqual([{ trigger_source: 'SCHEDULED', status: 'SUCCESS' }]);
    clock += 5 * MINUTE;
    expect(await scheduler.runSchedulerTick('SCHEDULED')).toBe('UNCHANGED');
    expect((await query('SELECT id FROM google_sync_jobs')).length).toBe(1);
    expect(engine.isSyncRunning()).toBe(false);
  });
});

/* ── 4. Retry ──────────────────────────────────────────────────────────────── */

describe('a tab that could not be read', () => {
  it('arms ONE retry; retries never stack, and a retry arms no further retry', async () => {
    useFakes({ retryDelayMs: 10 * MINUTE });
    await scheduler.startSyncScheduler();
    sheet.set(tabs[0]!, new Error('Could not read sheet "x": 429 Quota exceeded'));

    expect(scheduler.retryPending()).toBe(false);
    await scheduler.runSchedulerTick('SCHEDULED');
    expect(scheduler.retryPending()).toBe(true);
    const at = scheduler.nextScheduledRunAt();
    expect(Date.parse(at!) - clock).toBeLessThanOrEqual(10 * MINUTE);

    // The STARTUP tick fails too: still one retry, the same one.
    await scheduler.runSchedulerTick('STARTUP');
    expect(scheduler.retryPending()).toBe(true);

    // The retry itself fails: no further retry.
    await scheduler.runSchedulerTick('RETRY');
    expect(scheduler.retryPending()).toBe(true); // the timer armed before is still the only one
    scheduler.stopSyncScheduler();
    expect(scheduler.retryPending()).toBe(false);
  });

  it('the retry runs once, about the retry delay later, and then stops', async () => {
    useFakes({ retryDelayMs: 40 });
    await scheduler.startSyncScheduler();
    sheet.set(tabs[0]!, new Error('Could not read sheet "x": ETIMEDOUT'));
    await scheduler.runSchedulerTick('SCHEDULED');
    expect(runs).toHaveLength(1);
    for (let i = 0; i < 100 && runs.length < 2; i += 1) await wait(20);
    await wait(300);
    // One retry (still failing), no third run.
    expect(runs).toHaveLength(2);
    expect(scheduler.retryPending()).toBe(false);
  });

  it('a successful scheduled tick cancels a pending retry', async () => {
    useFakes({ retryDelayMs: 10 * MINUTE });
    await scheduler.startSyncScheduler();
    sheet.set(tabs[0]!, new Error('Could not read sheet "x": ECONNRESET'));
    await scheduler.runSchedulerTick('SCHEDULED');
    expect(scheduler.retryPending()).toBe(true);
    sheet.set(tabs[0]!, gridOf(tabs[0]!));
    await scheduler.runSchedulerTick('SCHEDULED');
    expect(scheduler.retryPending()).toBe(false);
  });
});

/* ── 5. The live state rule ────────────────────────────────────────────────── */

describe('the live state', () => {
  const now = Date.parse('2026-12-03T06:00:00Z');
  const ago = (m: number) => new Date(now - m * MINUTE).toISOString();
  const run = (o: Partial<import('../modules/google-sync/live-status.js').LiveRun> = {}) => ({
    id: 1, status: 'PARTIAL', trigger: 'SCHEDULED', startedAt: ago(5), finishedAt: ago(3),
    created: 0, updated: 0, refused: 94, conflicts: 1093, readFailedTabs: [], ...o,
  });
  const base = { enabled: true, configured: true, running: false, intervalMinutes: 15, lastCheck: null, now };

  it('OFF when the toggle is off or there are no credentials, with the reason', () => {
    expect(liveStatus.liveStateOf({ ...base, enabled: false, lastRun: run() }).state).toBe('OFF');
    const nc = liveStatus.liveStateOf({ ...base, configured: false, notConfiguredReason: 'No key.', lastRun: run() });
    expect(nc).toMatchObject({ state: 'OFF', reason: 'No key.' });
  });

  it('a PARTIAL run with refused rows and conflicts is UP_TO_DATE (they are information, not a failure)', () => {
    expect(liveStatus.liveStateOf({ ...base, lastRun: run() })).toMatchObject({ state: 'UP_TO_DATE', reason: null });
  });

  it('ERROR when the newest run FAILED or could not read a tab; a later good heartbeat clears it', () => {
    expect(liveStatus.liveStateOf({ ...base, lastRun: run({ status: 'FAILED' }) }).state).toBe('ERROR');
    expect(liveStatus.liveStateOf({ ...base, lastRun: run({ readFailedTabs: ['GRN'] }) }).state).toBe('ERROR');
    const later = { at: ago(1), result: 'UNCHANGED' as const, trigger: 'SCHEDULED', tabs: 10, failedTabs: [], jobId: null };
    expect(liveStatus.liveStateOf({ ...base, lastRun: run({ readFailedTabs: ['GRN'] }), lastCheck: later }).state).toBe('UP_TO_DATE');
    const failedCheck = { ...later, result: 'READ_FAILED' as const, failedTabs: ['GRN'] };
    expect(liveStatus.liveStateOf({ ...base, lastRun: run(), lastCheck: failedCheck }).state).toBe('ERROR');
  });

  it('DELAYED past 2 intervals without a good read, or never read', () => {
    expect(liveStatus.liveStateOf({ ...base, lastRun: run({ finishedAt: ago(30) }) }).state).toBe('UP_TO_DATE');
    expect(liveStatus.liveStateOf({ ...base, lastRun: run({ finishedAt: ago(31) }) }).state).toBe('DELAYED');
    expect(liveStatus.liveStateOf({ ...base, lastRun: null }).state).toBe('DELAYED');
    const heartbeat = { at: ago(2), result: 'UNCHANGED' as const, trigger: 'SCHEDULED', tabs: 10, failedTabs: [], jobId: null };
    expect(liveStatus.liveStateOf({ ...base, lastRun: run({ finishedAt: ago(60) }), lastCheck: heartbeat }).state).toBe('UP_TO_DATE');
  });

  it('UPDATING while a run is in progress', () => {
    expect(liveStatus.liveStateOf({ ...base, running: true, lastRun: run({ status: 'FAILED' }) }).state).toBe('UPDATING');
  });

  it('the summary names the paused tabs and gives the newest run counts', async () => {
    await query(`UPDATE google_sheet_mappings SET is_enabled = FALSE WHERE sheet_name = $1`, [tabs[0]]);
    await query(
      `INSERT INTO google_sync_jobs (status, trigger_source, sheet_id, started_at, finished_at, rows_inserted, rows_updated, rows_rejected, conflicts, detail)
       VALUES ('PARTIAL', 'SCHEDULED', 'x', now() - interval '3 minute', now() - interval '1 minute', 2, 3, 94, 1093, '[]'::jsonb)`,
    );
    const s = await liveStatus.liveSyncSummary();
    expect(s.pausedTabs).toEqual([tabs[0]]);
    expect(s.lastRun).toMatchObject({ created: 2, updated: 3, refused: 94, conflicts: 1093, readFailedTabs: [] });
    expect(s.state).toBe('UP_TO_DATE');
  });
});
