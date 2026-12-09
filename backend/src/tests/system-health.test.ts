/**
 * Integration tests — System Health (2026-11).
 *
 *   1. The status every signed-in user sees carries a state, its label, two times and
 *      whether the caller may open the detail: no count, id, sheet name, error code or
 *      technical text.
 *   2. The state rules (p7/live, 3-Dec-2026: the badge says what the READS say): Live Sync
 *      off -> NOT_CONFIGURED; a sync running -> UPDATING; a FAILED newest run, a tab that
 *      could not be read, a failed inventory category -> ERROR; no good read of the business
 *      sheet within 2 intervals, a blocked or late inventory category -> DELAYED; otherwise
 *      UP_TO_DATE. Refused rows, conflicts, open issues and quarantined rows are counts on
 *      System Health, never a reason to call the data stale.
 *   3. Diagnostics, the issue log and the quarantine are refused (403) without
 *      sync.admin or system.admin.
 *   4. Issues are grouped per sheet, severity and code with a plain meaning and action,
 *      and listed page by page.
 *   5. Resolving an issue, and ignoring or reopening a quarantined row, are audited.
 *
 * googleapis is replaced by a fake; nothing in this file can reach the network.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
// Set before config/env.js is first imported; dotenv leaves a variable that is already set alone.
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
// "Configured" without a key file, so the states past NOT_CONFIGURED can be reached. No
// test reads Google: the one sync below passes its own reader.
process.env.GOOGLE_API_KEY = 'TEST_KEY_NOT_REAL';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

vi.mock('googleapis', () => {
  class FakeGoogleAuth {
    constructor(readonly options: unknown) {}
  }
  const sheets = () => ({
    spreadsheets: { values: { get: async () => { throw new Error('fake Google: no network in this test'); } } },
  });
  return { google: { auth: { GoogleAuth: FakeGoogleAuth }, sheets } };
});
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    constructor(readonly options: unknown) {}
  },
}));

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let engine: typeof import('../modules/google-sync/engine.js');

let adminToken = '';
let storeToken = '';      // STORE_USER: a business user
let viewerToken = '';     // sync.view only
let syncAdminToken = '';  // sync.view + sync.admin
let sysAdminToken = '';   // system.admin only
let syncAdminId = 0;

const PASSWORD = 'Health@Test2026';
const SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';
const CATEGORIES = ['RM', 'FG', 'TRADING', 'WIP', 'GENERAL'];
const LABELS = ['Data up to date', 'Updating', 'Data update delayed', 'Data update failed', 'Automatic updates are off'];
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

async function signInAndRotate(employeeId: string, initial: string, next: string): Promise<string> {
  let token = await signIn(employeeId, [initial, next]);
  const me = await request(app).get(api('/auth/me')).set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post(api('/auth/change-password')).set(auth(token))
      .send({ currentPassword: initial, newPassword: next });
    token = await signIn(employeeId, [next]);
  }
  return token;
}

/* ── Fixtures ───────────────────────────────────────────────────────────────── */

const setSetting = (key: string, value: unknown) =>
  query(
    `INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  );

async function clean(): Promise<void> {
  await query('DELETE FROM google_sync_errors');
  await query('DELETE FROM google_sync_jobs');
  await query('DELETE FROM inventory_sync_checkpoints');
  await query('DELETE FROM inventory_quarantine');
  await query('DELETE FROM backup_metadata');
  await query(`DELETE FROM app_settings WHERE key IN ('inventory_sync.enabled', 'inventory_sync.interval_minutes',
                                                   'google_sync.last_check', 'google_sync.unchanged_baseline')`);
  await query('UPDATE google_sheet_mappings SET is_enabled = TRUE');
  await setSetting('google_sync.enabled', true);
  await setSetting('google_sync.interval_minutes', 15);
}

/** A business-sync job; finishedMinutesAgo null leaves it RUNNING-shaped (no finish time). */
async function job(
  status: string,
  finishedMinutesAgo: number | null,
  o: { read?: number; skipped?: number; startedMinutesAgo?: number; detail?: unknown; message?: string } = {},
): Promise<number> {
  const rows = await query<{ id: number }>(
    `INSERT INTO google_sync_jobs (status, trigger_source, sheet_id, started_at, finished_at, duration_ms,
                                   rows_read, rows_skipped, message, detail)
     VALUES ($1, 'SCHEDULED', $2, now() - $3::int * interval '1 minute',
             CASE WHEN $4::int IS NULL THEN NULL ELSE now() - $4::int * interval '1 minute' END,
             CASE WHEN $4::int IS NULL THEN NULL ELSE 60000 END,
             $5, $6, $7, $8::jsonb)
     RETURNING id`,
    [status, SHEET_ID, o.startedMinutesAgo ?? (finishedMinutesAgo ?? 0) + 1, finishedMinutesAgo,
     o.read ?? 10, o.skipped ?? 10, o.message ?? null, JSON.stringify(o.detail ?? [])],
  );
  return Number(rows[0]!.id);
}

async function issue(
  jobId: number, sheet: string, severity: string, code: string,
  o: { row?: number; key?: string; resolved?: boolean; minutesAgo?: number } = {},
): Promise<number> {
  const rows = await query<{ id: number }>(
    `INSERT INTO google_sync_errors (job_id, sheet_name, row_number, business_key, severity, error_code,
                                     error_message, created_at, resolved_at, resolution)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() - $8::int * interval '1 minute',
             CASE WHEN $9::boolean THEN now() ELSE NULL END, CASE WHEN $9::boolean THEN 'test' ELSE NULL END)
     RETURNING id`,
    [jobId, sheet, o.row ?? null, o.key ?? null, severity, code, `${code} found on ${sheet}`, o.minutesAgo ?? 0, o.resolved ?? false],
  );
  return Number(rows[0]!.id);
}

let runSeq = 0;
/** An inventory run of one category: its '(all tabs)' row, and a BLOCKED tab row when asked. */
async function inventoryRun(
  category: string, status: string, minutesAgo: number, o: { mode?: string; blockedTab?: string } = {},
): Promise<void> {
  runSeq += 1;
  const runId = `T-SH-RUN-${runSeq}`;
  const insert = `INSERT INTO inventory_sync_checkpoints (category, spreadsheet_id, tab_name, status, error_message,
                                                          sync_mode, run_id, created_at)
                  VALUES ($1, 'TEST_INVENTORY_SHEET', $2, $3, $4, $5, $6, now() - $7::int * interval '1 minute')`;
  const blockedMessage = 'The change is larger than the safety limit allows.';
  await query(insert, [category, '(all tabs)', status, o.blockedTab ? `${o.blockedTab}: ${blockedMessage}` : null,
    o.mode ?? 'SCHEDULED', runId, minutesAgo]);
  if (o.blockedTab) {
    await query(insert, [category, `${o.blockedTab} `, 'BLOCKED', blockedMessage, o.mode ?? 'SCHEDULED', runId, minutesAgo]);
  }
}

const freshInventory = async (minutesAgo = 5) => {
  for (const c of CATEGORIES) await inventoryRun(c, 'SUCCESS', minutesAgo);
};

let quarantineSeq = 0;
async function quarantine(
  category: string, o: { tab?: string; row?: number; code?: string; key?: string; status?: string; cells?: string[] } = {},
): Promise<number> {
  quarantineSeq += 1;
  const rows = await query<{ id: number }>(
    `INSERT INTO inventory_quarantine (category, source_tab, source_row_index, raw_data, quarantine_reason,
                                       resolution_status, source_key, reason_code, last_seen_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, now()) RETURNING id`,
    [category, o.tab ?? 'RM Outward ', o.row ?? 10 + quarantineSeq, JSON.stringify(o.cells ?? ['01-11-2026', 'RM001', '', '0']),
     'The quantity is zero.', o.status ?? 'PENDING', o.key ?? `key-${quarantineSeq}`, o.code ?? 'ZERO_QTY'],
  );
  return Number(rows[0]!.id);
}

/** Two of the UP_TO_DATE preconditions: a fresh successful run and five fresh inventory runs. */
async function allClean(): Promise<void> {
  await job('SUCCESS', 2);
  await freshInventory();
}

const status = async (token = adminToken) => {
  const res = await request(app).get(api('/system-health/status')).set(auth(token));
  expect(res.status).toBe(200);
  return res.body.data as { state: string; label: string; checkedAt: string; lastUpdatedAt: string | null; canViewDetails: boolean };
};

/** The open issues the grouping and paging tests use: 8 open (5 conflicts, 2 errors, 1 warning) and 1 resolved. */
async function seedIssues(): Promise<number> {
  const jobId = await job('PARTIAL', 2);
  for (let i = 0; i < 3; i += 1) await issue(jobId, 'GRN', 'CONFLICT', 'MISSING_IN_ERP', { row: 10 + i, key: `ZG/SS/00${i} / RM00${i}`, minutesAgo: 30 - i });
  await issue(jobId, 'GRN', 'CONFLICT', 'MISSING_IN_ERP', { row: 20, key: 'ZG/SS/099 / RM099', resolved: true });
  for (let i = 0; i < 2; i += 1) await issue(jobId, 'Purchase Order', 'CONFLICT', 'VALUE_MISMATCH', { row: 5 + i, key: `ZP/00${i} / IT00${i}`, minutesAgo: 20 });
  await issue(jobId, 'Machine', 'ERROR', 'DEPARTMENT_NOT_FOUND', { row: 3, key: 'MC-17', minutesAgo: 10 });
  await issue(jobId, 'Item Master', 'WARNING', 'DUPLICATE_KEY', { row: 8, key: 'RM-DUP-1', minutesAgo: 5 });
  await issue(jobId, 'Item Master', 'ERROR', 'SOMETHING_NEW', { row: 9, key: 'RM-NEW-1', minutesAgo: 1 });
  return jobId;
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  engine = await import('../modules/google-sync/engine.js');

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;

  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();

  app = createApp();
  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');

  const roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data as { id: number; code: string }[];
  const permissions = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((g: { permissions: { id: number; code: string }[] }) => g.permissions) as { id: number; code: string }[];
  const role = async (code: string, perms: string[]) => {
    const res = await request(app).post(api('/roles')).set(auth(adminToken)).send({
      code, name: `System health ${code}`, permissionIds: permissions.filter((p) => perms.includes(p.code)).map((p) => p.id),
    });
    expect(res.status).toBe(201);
    return res.body.data.id as number;
  };
  const user = async (employeeId: string, roleId: number) => {
    const res = await request(app).post(api('/users')).set(auth(adminToken)).send({
      employeeId, employeeName: `Health ${employeeId}`, password: PASSWORD, mustChangePassword: false, roleIds: [roleId],
    });
    expect(res.status).toBe(201);
    return { id: Number(res.body.data.id), token: await signIn(employeeId, [PASSWORD]) };
  };

  storeToken = (await user('T-SH-STORE', roles.find((r) => r.code === 'STORE_USER')!.id)).token;
  viewerToken = (await user('T-SH-VIEW', await role('T_SH_VIEW', ['sync.view']))).token;
  const syncAdmin = await user('T-SH-SYNC', await role('T_SH_SYNC', ['sync.view', 'sync.admin']));
  syncAdminToken = syncAdmin.token;
  syncAdminId = syncAdmin.id;
  sysAdminToken = (await user('T-SH-SYS', await role('T_SH_SYS', ['system.admin']))).token;
});

afterAll(async () => {
  if (closeDb) await closeDb();
});

/* ── 1. What every user sees ────────────────────────────────────────────────── */

describe('the status every signed-in user sees', () => {
  beforeEach(clean);

  it('carries no counts, ids, sheet names, error codes or technical text', async () => {
    const jobId = await job('PARTIAL', 2, {
      message: 'Completed with issues: 0 created, 0 updated, 2 rejected, 3 conflict(s) recorded for review.',
      detail: [{ sheet: 'GRN', entity: 'grns', rowsRead: 10, inserted: 0, updated: 0, skipped: 7, rejected: 0, conflicts: 3 }],
    });
    await issue(jobId, 'GRN', 'CONFLICT', 'MISSING_IN_ERP', { row: 4, key: 'ZG/SS/0004 / RM004' });
    await inventoryRun('RM', 'PARTIAL', 3, { blockedTab: 'RM Outward' });
    await quarantine('RM');

    const res = await request(app).get(api('/system-health/status')).set(auth(storeToken));
    expect(res.status).toBe(200);
    const data = res.body.data as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(['canViewDetails', 'checkedAt', 'label', 'lastCheckedAt', 'lastUpdatedAt', 'reason', 'state']);
    // The business run read every tab 2 minutes ago (its refused rows are information); the
    // RM category's newest run has a blocked tab: delayed.
    expect(data).toMatchObject({ state: 'DELAYED', label: 'Data update delayed', canViewDetails: false });
    expect(LABELS).toContain(data.label);
    expect(Object.values(data).some((v) => typeof v === 'number')).toBe(false);
    expect(res.body.meta).toBeUndefined();
    const text = JSON.stringify(res.body);
    for (const leak of [SHEET_ID, 'GRN', 'RM Outward', 'MISSING_IN_ERP', 'PARTIAL', 'BLOCKED', 'Completed with issues', 'conflict', 'TEST_INVENTORY_SHEET']) {
      expect(text).not.toContain(leak);
    }
  });

  it('says whether the caller may open the detail (sync.admin or system.admin), and needs a sign-in', async () => {
    expect((await status(storeToken)).canViewDetails).toBe(false);
    expect((await status(viewerToken)).canViewDetails).toBe(false);
    expect((await status(syncAdminToken)).canViewDetails).toBe(true);
    expect((await status(sysAdminToken)).canViewDetails).toBe(true);
    expect((await status(adminToken)).canViewDetails).toBe(true);
    expect((await request(app).get(api('/system-health/status'))).status).toBe(401);
  });
});

/* ── 2. State rules ─────────────────────────────────────────────────────────── */

describe('state rules', () => {
  beforeEach(clean);

  it('all clean: UP_TO_DATE, last updated at the newest refresh', async () => {
    await allClean();
    const s = await status(storeToken);
    expect(s).toMatchObject({ state: 'UP_TO_DATE', label: 'Data up to date' });
    // The business run finished 2 minutes ago, the inventory runs 5 minutes ago.
    expect(Math.abs(Date.parse(s.lastUpdatedAt!) - (Date.now() - 2 * 60_000))).toBeLessThan(30_000);
    expect(Math.abs(Date.parse(s.checkedAt) - Date.now())).toBeLessThan(30_000);
  });

  it('an open issue is information, not a reason to call the data stale', async () => {
    await allClean();
    const jobId = await job('SUCCESS', 1);
    await issue(jobId, 'Item Master', 'WARNING', 'INVALID_UNIT', { row: 4, key: 'RM004' });
    expect((await status()).state).toBe('UP_TO_DATE');
  });

  it('a FAILED newest run or a tab that could not be read: ERROR; a PARTIAL one (refused rows): up to date; a later dry run hides nothing', async () => {
    await freshInventory();
    await job('FAILED', 2);
    const failed = await status();
    expect(failed).toMatchObject({ state: 'ERROR', label: 'Data update failed' });
    expect(failed.reason).toBeTruthy();

    await clean();
    await freshInventory();
    await job('PARTIAL', 2, { detail: [{ sheet: 'GRN', entity: 'grns', rowsRead: 10, rejected: 3, conflicts: 2 }] });
    expect((await status()).state).toBe('UP_TO_DATE');

    await clean();
    await freshInventory();
    await job('PARTIAL', 2, { detail: [
      { sheet: 'GRN', entity: 'grns', rowsRead: 0, message: 'Could not read sheet "GRN": Quota exceeded for quota metric' },
      { sheet: 'Item Master', entity: 'items', rowsRead: 10, issuesResolved: 0 },
    ] });
    const unread = await status(storeToken);
    expect(unread.state).toBe('ERROR');
    expect(JSON.stringify(unread)).not.toContain('GRN');

    await clean();
    await freshInventory(5);
    await job('FAILED', 10);
    await job('SUCCESS', 1, { detail: [{ sheet: 'Item Master', entity: 'items', rowsRead: 10, skipped: 10, message: engine.DRY_RUN_MESSAGE }] });
    const s = await status();
    expect(s.state).toBe('ERROR');
    // A dry run refreshed nothing: last updated is the inventory runs' time, 5 minutes ago.
    expect(Math.abs(Date.parse(s.lastUpdatedAt!) - (Date.now() - 5 * 60_000))).toBeLessThan(30_000);
  });

  it('a late read: DELAYED after 2 intervals, the interval being the Settings value; a heartbeat counts as a read', async () => {
    await freshInventory();
    await job('SUCCESS', 40);
    expect((await status()).state).toBe('DELAYED'); // 40 > 2 x 15
    await setSetting('google_sync.interval_minutes', 30);
    expect((await status()).state).toBe('UP_TO_DATE'); // 40 < 2 x 30
    await setSetting('google_sync.interval_minutes', 'every hour');
    expect((await status()).state).toBe('DELAYED'); // an invalid value: the server default (15)

    // The scheduler's unchanged-sheet check 3 minutes ago read every tab.
    await setSetting('google_sync.last_check', {
      at: new Date(Date.now() - 3 * 60_000).toISOString(), result: 'UNCHANGED', trigger: 'SCHEDULED', tabs: 10, failedTabs: [], jobId: null,
    });
    const s = await status();
    expect(s.state).toBe('UP_TO_DATE');
    expect(Math.abs(Date.parse(s.lastCheckedAt!) - (Date.now() - 3 * 60_000))).toBeLessThan(30_000);
    // A later check that could not read a tab: ERROR.
    await setSetting('google_sync.last_check', {
      at: new Date(Date.now() - 60_000).toISOString(), result: 'READ_FAILED', trigger: 'SCHEDULED', tabs: 10, failedTabs: ['GRN'], jobId: null,
    });
    expect((await status()).state).toBe('ERROR');
  });

  it('never synchronised: DELAYED', async () => {
    await freshInventory();
    expect((await status()).state).toBe('DELAYED');
  });

  it('every per-tab switch off: automatic updates are off', async () => {
    await allClean();
    await query('UPDATE google_sheet_mappings SET is_enabled = FALSE');
    expect(await status(storeToken)).toMatchObject({ state: 'NOT_CONFIGURED', label: 'Automatic updates are off' });
  });

  it('inventory: a blocked tab or a late category: DELAYED, a failed one: ERROR, while automatic inventory sync is on', async () => {
    await job('SUCCESS', 2);
    for (const c of CATEGORIES.filter((x) => x !== 'RM')) await inventoryRun(c, 'SUCCESS', 5);
    await inventoryRun('RM', 'SUCCESS', 20);
    await inventoryRun('RM', 'PARTIAL', 4, { blockedTab: 'RM Outward' });
    expect((await status()).state).toBe('DELAYED');
    await setSetting('inventory_sync.enabled', false);
    expect((await status()).state).toBe('UP_TO_DATE');
    await setSetting('inventory_sync.enabled', true);

    await inventoryRun('RM', 'FAILED', 1);
    expect((await status()).state).toBe('ERROR');

    await inventoryRun('RM', 'SUCCESS', 0);
    expect((await status()).state).toBe('UP_TO_DATE');

    // FG's newest success, 35 minutes old, is late with a 10-minute interval (3 x 10) and not with 30.
    await query(`DELETE FROM inventory_sync_checkpoints WHERE category = 'FG'`);
    await inventoryRun('FG', 'SUCCESS', 35);
    await setSetting('inventory_sync.interval_minutes', 10);
    expect((await status()).state).toBe('DELAYED');
    await setSetting('inventory_sync.interval_minutes', 30);
    expect((await status()).state).toBe('UP_TO_DATE');
    // An interval the scheduler refuses (outside 10 to 240 minutes) counts as its default, as the scheduler runs it.
    await setSetting('inventory_sync.interval_minutes', 1);
    expect((await status()).state).toBe('UP_TO_DATE');
    await setSetting('inventory_sync.interval_minutes', 30);

    await query(`DELETE FROM inventory_sync_checkpoints WHERE category = 'WIP'`);
    expect((await status()).state).toBe('DELAYED'); // a category never synchronised
  });

  it('a pending quarantine row is information (System Health lists it), not a stale-data state', async () => {
    await allClean();
    await setSetting('inventory_sync.enabled', false);
    await quarantine('FG', { tab: 'FG Stock Live' });
    expect((await status()).state).toBe('UP_TO_DATE');
  });

  it('Live Sync off: NOT_CONFIGURED, whatever else is wrong', async () => {
    const jobId = await job('FAILED', 300);
    await issue(jobId, 'GRN', 'ERROR', 'SHEET_FAILED');
    await quarantine('RM');
    await setSetting('google_sync.enabled', false);
    const s = await status(storeToken);
    expect(s).toMatchObject({ state: 'NOT_CONFIGURED', label: 'Automatic updates are off' });
  });

  it('a business sync in progress: UPDATING', async () => {
    await allClean();
    let release: (grid: string[][]) => void = () => undefined;
    const gate = new Promise<string[][]>((resolve) => { release = resolve; });
    const run = engine.runSync({ trigger: 'MANUAL', sheets: ['Item Master'], reader: () => gate });
    try {
      expect(await status(storeToken)).toMatchObject({ state: 'UPDATING', label: 'Updating' });
    } finally {
      release([]);
      await run;
    }
    expect(engine.isSyncRunning()).toBe(false);
  });
});

/* ── 3. Who may open the detail ─────────────────────────────────────────────── */

describe('the detail is for sync.admin and system.admin', () => {
  beforeAll(clean);

  it('refuses diagnostics, issues and quarantine (and their actions) to everyone else', async () => {
    const note = { note: 'Checked with the store.' };
    for (const token of [storeToken, viewerToken]) {
      for (const url of ['/system-health/diagnostics', '/system-health/issues', '/system-health/quarantine']) {
        expect((await request(app).get(api(url)).set(auth(token))).status).toBe(403);
      }
      for (const url of ['/system-health/issues/1/resolve', '/system-health/quarantine/1/ignore', '/system-health/quarantine/1/reopen']) {
        expect((await request(app).post(api(url)).set(auth(token)).send(note)).status).toBe(403);
      }
    }
  });

  it('opens them to sync.admin and to system.admin', async () => {
    for (const token of [syncAdminToken, sysAdminToken]) {
      for (const url of ['/system-health/diagnostics', '/system-health/issues', '/system-health/quarantine']) {
        expect((await request(app).get(api(url)).set(auth(token))).status).toBe(200);
      }
    }
  });
});

/* ── 4. Diagnostics, issue groups and the issue log ─────────────────────────── */

describe('diagnostics', () => {
  beforeEach(clean);

  it('reports the runs, the sheets, open issues grouped with a meaning and an action, inventory and backups', async () => {
    const successId = await job('SUCCESS', 60);
    await seedIssues(); // its job: PARTIAL, finished 2 minutes ago
    const completedId = await job('PARTIAL', 1, {
      read: 15, skipped: 9,
      detail: [
        { sheet: 'GRN', entity: 'grns', rowsRead: 10, inserted: 0, updated: 0, skipped: 7, rejected: 0, conflicts: 3 },
        { sheet: 'Machine', entity: 'lookups:MACHINE', rowsRead: 5, inserted: 0, updated: 1, skipped: 2, rejected: 2, conflicts: 0, message: 'Machine: 2 rows refused.' },
      ],
    });
    const runningId = await job('RUNNING', null, { startedMinutesAgo: 0 });

    await inventoryRun('RM', 'SUCCESS', 40, { mode: 'MANUAL' });
    await inventoryRun('RM', 'PARTIAL', 10, { mode: 'SCHEDULED', blockedTab: 'RM Outward' });
    await inventoryRun('FG', 'SUCCESS', 5, { mode: 'MANUAL' });
    await quarantine('RM');
    await quarantine('RM');
    await quarantine('RM', { status: 'IGNORED' });
    await query(
      `INSERT INTO backup_metadata (filename, file_path, kind, status, created_at, verified_at)
       VALUES ('zolex-auto-backup-a.json', 'x', 'SCHEDULED', 'VERIFIED', now() - interval '2 hours', now() - interval '2 hours'),
              ('zolex-auto-backup-b.json', 'x', 'SCHEDULED', 'CORRUPT', now() - interval '1 hour', now() - interval '1 hour')`,
    );

    const res = await request(app).get(api('/system-health/diagnostics')).set(auth(syncAdminToken));
    expect(res.status).toBe(200);
    const d = res.body.data;
    // RM's newest scheduled run has a blocked tab: delayed (the issues and quarantine are counts below).
    expect(d.overall).toMatchObject({ state: 'DELAYED', label: 'Data update delayed', canViewDetails: true });

    const b = d.businessSync;
    expect(b).toMatchObject({ enabled: true, connection: 'API_KEY', connectionNote: null, intervalMinutes: 15, running: false });
    expect(b.lastAttempt).toMatchObject({ id: runningId, status: 'RUNNING', trigger: 'SCHEDULED', finishedAt: null, durationMs: null });
    expect(b.lastCompleted).toMatchObject({ id: completedId, status: 'PARTIAL', rowsRead: 15, unchanged: 9, durationMs: 60000 });
    expect(b.lastSuccess).toMatchObject({ id: successId, status: 'SUCCESS' });
    expect(b.sheets).toEqual([
      { sheet: 'GRN', entity: 'grns', rowsRead: 10, inserted: 0, updated: 0, unchanged: 7, rejected: 0, conflicts: 3, message: null },
      { sheet: 'Machine', entity: 'lookups:MACHINE', rowsRead: 5, inserted: 0, updated: 1, unchanged: 2, rejected: 2, conflicts: 0, message: 'Machine: 2 rows refused.' },
    ]);
    expect(b.openIssues).toEqual({ total: 8, conflicts: 5, errors: 2, warnings: 1 });

    const groups = b.issueGroups as Array<{ sheet: string; severity: string; code: string; count: number; firstSeen: string; lastSeen: string; meaning: string; action: string }>;
    expect(groups.map((g) => `${g.severity} ${g.sheet} ${g.code} ${g.count}`)).toEqual([
      'ERROR Item Master SOMETHING_NEW 1',
      'ERROR Machine DEPARTMENT_NOT_FOUND 1',
      'CONFLICT GRN MISSING_IN_ERP 3',
      'CONFLICT Purchase Order VALUE_MISMATCH 2',
      'WARNING Item Master DUPLICATE_KEY 1',
    ]);
    for (const g of groups) {
      expect(g.meaning.length).toBeGreaterThan(20);
      expect(g.action.length).toBeGreaterThan(10);
      expect(Date.parse(g.firstSeen)).toBeLessThanOrEqual(Date.parse(g.lastSeen));
    }
    const grn = groups.find((g) => g.code === 'MISSING_IN_ERP')!;
    expect(grn.meaning).toMatch(/goods receipts/i);
    expect(Date.parse(grn.lastSeen) - Date.parse(grn.firstSeen)).toBeGreaterThan(60_000);
    expect(groups.find((g) => g.code === 'DEPARTMENT_NOT_FOUND')!.action).toMatch(/Supporting Masters/);
    // An unknown code still gets a plain text, not its code.
    expect(groups.find((g) => g.code === 'SOMETHING_NEW')!.meaning).toBe('The update recorded a problem with these sheet rows.');

    const inv = d.inventorySync;
    expect(inv).toMatchObject({ automatic: true, intervalMinutes: 30, running: false });
    // The newest automatic run (RM, 10 minutes ago) + 30 minutes.
    expect(Math.abs(Date.parse(inv.nextRunAt) - (Date.now() + 20 * 60_000))).toBeLessThan(30_000);
    expect(inv.categories.map((c: { category: string }) => c.category)).toEqual(CATEGORIES);
    const rm = inv.categories[0];
    expect(rm).toMatchObject({
      category: 'RM', lastAttemptStatus: 'PARTIAL', lastAttemptMode: 'SCHEDULED', quarantinePending: 2,
      blockedTabs: [{ tab: 'RM Outward', message: 'The change is larger than the safety limit allows.' }],
      message: 'RM Outward: The change is larger than the safety limit allows.',
    });
    expect(Math.abs(Date.parse(rm.lastSuccessAt) - (Date.now() - 40 * 60_000))).toBeLessThan(30_000);
    expect(inv.categories[1]).toMatchObject({ category: 'FG', lastAttemptStatus: 'SUCCESS', lastAttemptMode: 'MANUAL', blockedTabs: [], quarantinePending: 0, message: null });
    expect(inv.categories[3]).toEqual({
      category: 'WIP', lastAttemptAt: null, lastAttemptStatus: null, lastAttemptMode: null, lastSuccessAt: null,
      blockedTabs: [], quarantinePending: 0, message: null,
    });

    // The replica is not configured in this test environment.
    expect(d.replica).toBeNull();
    expect(d.backups.lastStatus).toBe('CORRUPT');
    expect(Math.abs(Date.parse(d.backups.lastAttemptAt) - (Date.now() - 3600_000))).toBeLessThan(30_000);
    expect(Math.abs(Date.parse(d.backups.lastVerifiedAt) - (Date.now() - 7200_000))).toBeLessThan(30_000);
  });

  it('lists the issue log page by page, with filters', async () => {
    await seedIssues();
    const list = (qs: string) => request(app).get(api(`/system-health/issues${qs}`)).set(auth(sysAdminToken));

    const first = await list('?pageSize=3');
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(3);
    expect(first.body.meta).toMatchObject({ page: 1, pageSize: 3, total: 8 });
    expect(Object.keys(first.body.data[0]).sort()).toEqual([
      'businessKey', 'code', 'column', 'existingValue', 'firstSeen', 'id', 'incomingValue', 'message',
      'rawValue', 'resolution', 'resolvedAt', 'row', 'severity', 'sheet',
    ]);
    // Newest first.
    expect(first.body.data[0]).toMatchObject({ code: 'SOMETHING_NEW', sheet: 'Item Master', severity: 'ERROR', row: 9, resolvedAt: null });
    const third = await list('?pageSize=3&page=3');
    expect(third.body.data).toHaveLength(2);
    const seen = new Set([...first.body.data, ...(await list('?pageSize=3&page=2')).body.data, ...third.body.data].map((r: { id: number }) => r.id));
    expect(seen.size).toBe(8);

    expect((await list('?sheet=GRN')).body.meta.total).toBe(3);
    expect((await list('?severity=warning')).body.meta.total).toBe(1);
    expect((await list('?code=value_mismatch')).body.meta.total).toBe(2);
    expect((await list('?state=resolved')).body.meta.total).toBe(1);
    expect((await list('?state=all')).body.meta.total).toBe(9);
    expect((await list('?sheet=&severity=&code=&state=')).body.meta.total).toBe(8);
    const search = await list('?search=mc-17');
    expect(search.body.meta.total).toBe(1);
    expect(search.body.data[0]).toMatchObject({ code: 'DEPARTMENT_NOT_FOUND', businessKey: 'MC-17' });
    expect((await list('?pageSize=201')).status).toBe(422);
    expect((await list('?severity=SEVERE')).status).toBe(422);
  });

  it('resolving an issue needs a note, is audited, and happens once', async () => {
    await seedIssues();
    const [target] = await query<{ id: number }>(`SELECT id FROM google_sync_errors WHERE business_key = 'MC-17'`);
    const id = Number(target!.id);
    const resolve = (body: unknown, token = syncAdminToken, issueId = id) =>
      request(app).post(api(`/system-health/issues/${issueId}/resolve`)).set(auth(token)).send(body);

    expect((await resolve({})).status).toBe(422);
    expect((await resolve({ note: 'ok' })).status).toBe(422);
    expect((await resolve({ note: 'x'.repeat(501) })).status).toBe(422);

    const note = 'Department created in Supporting Masters.';
    const res = await resolve({ note });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ resolved: true, message: 'Issue marked as resolved.' });
    const [row] = await query<{ resolved_at: string | null; resolved_by: number; resolution: string }>(
      'SELECT resolved_at, resolved_by, resolution FROM google_sync_errors WHERE id = $1', [id],
    );
    expect(row!.resolved_at).not.toBeNull();
    expect(Number(row!.resolved_by)).toBe(syncAdminId);
    expect(row!.resolution).toBe(note);
    const audits = await query<{ action: string; actor_employee_id: string; entity_label: string; message: string }>(
      `SELECT action, actor_employee_id, entity_label, message FROM audit_logs
        WHERE entity = 'google_sync_error' AND entity_id = $1`, [String(id)],
    );
    expect(audits).toEqual([{ action: 'SYNC', actor_employee_id: 'T-SH-SYNC', entity_label: 'MC-17', message: `Sync issue marked resolved: ${note}` }]);

    expect((await resolve({ note: 'Resolved a second time.' })).status).toBe(409);
    expect((await query('SELECT resolution FROM google_sync_errors WHERE id = $1', [id]))[0]).toEqual({ resolution: note });
    expect((await resolve({ note: 'No such issue here.' }, syncAdminToken, 999_999)).status).toBe(404);
  });
});

/* ── 5. Inventory quarantine ────────────────────────────────────────────────── */

describe('inventory quarantine', () => {
  beforeEach(clean);

  it('lists the pending rows with their cells, filtered by category, reason and state', async () => {
    const rmId = await quarantine('RM', { tab: 'RM Outward ', row: 12, cells: ['01-11-2026', 'RM001', '', '0'] });
    await quarantine('FG', { tab: 'FG Stock Live', row: 20, code: 'UNKNOWN_ITEM', cells: ['FG-X', 'Unknown'] });
    await quarantine('RM', { status: 'RESOLVED' });
    const list = (qs = '') => request(app).get(api(`/system-health/quarantine${qs}`)).set(auth(syncAdminToken));

    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ page: 1, total: 2 });
    const rm = res.body.data.find((r: { id: number }) => r.id === rmId);
    expect(rm).toMatchObject({
      category: 'RM', sourceTab: 'RM Outward', sourceRow: 12, reasonCode: 'ZERO_QTY', reason: 'The quantity is zero.',
      status: 'PENDING', cells: ['01-11-2026', 'RM001', '', '0'],
    });
    expect(Object.keys(rm).sort()).toEqual(['category', 'cells', 'firstSeen', 'id', 'lastSeen', 'reason', 'reasonCode', 'sourceRow', 'sourceTab', 'status']);
    expect((await list('?category=rm')).body.meta.total).toBe(1);
    expect((await list('?reason=unknown_item')).body.meta.total).toBe(1);
    expect((await list('?state=resolved')).body.meta.total).toBe(1);
    expect((await list('?state=all')).body.meta.total).toBe(3);
    expect((await list('?category=XX')).status).toBe(422);
  });

  it('ignoring and reopening a row need a note, are audited, and are refused when they do not apply', async () => {
    const id = await quarantine('RM', { tab: 'RM Outward ', row: 12, key: 'rm-row-12' });
    const act = (action: 'ignore' | 'reopen', body: unknown, rowId = id) =>
      request(app).post(api(`/system-health/quarantine/${rowId}/${action}`)).set(auth(sysAdminToken)).send(body);
    const row = async () => (await query<{ resolution_status: string; resolved_at: string | null; resolution_note: string | null }>(
      'SELECT resolution_status, resolved_at, resolution_note FROM inventory_quarantine WHERE id = $1', [id],
    ))[0]!;
    const audits = () => query<{ action: string; entity_label: string; before_data: unknown; after_data: unknown; message: string; actor_employee_id: string }>(
      `SELECT action, entity_label, before_data, after_data, message, actor_employee_id FROM audit_logs
        WHERE entity = 'inventory_quarantine' AND entity_id = $1 ORDER BY id`, [String(id)],
    );

    expect((await act('ignore', {})).status).toBe(422);
    expect((await act('reopen', { note: 'Back on the list.' })).status).toBe(409); // still pending

    const ignoreNote = 'A test row the store entered by mistake.';
    const ignored = await act('ignore', { note: ignoreNote });
    expect(ignored.status).toBe(200);
    expect(ignored.body.data.status).toBe('IGNORED');
    expect(await row()).toMatchObject({ resolution_status: 'IGNORED', resolution_note: ignoreNote });
    expect((await row()).resolved_at).not.toBeNull();
    expect((await request(app).get(api('/system-health/quarantine')).set(auth(sysAdminToken))).body.meta.total).toBe(0);
    expect((await request(app).get(api('/system-health/quarantine?state=ignored')).set(auth(sysAdminToken))).body.meta.total).toBe(1);
    expect((await act('ignore', { note: 'Ignore it again.' })).status).toBe(409);

    const reopenNote = 'The store says the row is genuine.';
    const reopened = await act('reopen', { note: reopenNote });
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.status).toBe('PENDING');
    expect(await row()).toEqual({ resolution_status: 'PENDING', resolved_at: null, resolution_note: reopenNote });

    expect(await audits()).toEqual([
      {
        action: 'UPDATE', entity_label: 'RM RM Outward row 12', actor_employee_id: 'T-SH-SYS',
        before_data: { status: 'PENDING' }, after_data: { status: 'IGNORED', note: ignoreNote },
        message: `Quarantined inventory sheet row RM RM Outward row 12 ignored: ${ignoreNote}`,
      },
      {
        action: 'REOPEN', entity_label: 'RM RM Outward row 12', actor_employee_id: 'T-SH-SYS',
        before_data: { status: 'IGNORED' }, after_data: { status: 'PENDING', note: reopenNote },
        message: `Quarantined inventory sheet row RM RM Outward row 12 reopened: ${reopenNote}`,
      },
    ]);

    // A resolved row cannot be ignored or reopened; nor can a row whose sheet row is open again.
    const resolvedId = await quarantine('RM', { status: 'RESOLVED' });
    expect((await act('ignore', { note: 'Ignore a resolved row.' }, resolvedId)).status).toBe(409);
    expect((await act('reopen', { note: 'Reopen a resolved row.' }, resolvedId)).status).toBe(409);
    const ignoredId = await quarantine('RM', { tab: 'RM Outward ', key: 'rm-row-30', status: 'IGNORED' });
    const openAgain = await quarantine('RM', { tab: 'RM Outward ', key: 'rm-row-30' });
    const clash = await act('reopen', { note: 'Reopen while open again.' }, ignoredId);
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toContain(`#${openAgain}`);
    expect((await act('ignore', { note: 'No such row here.' }, 999_999)).status).toBe(404);
  });
});
