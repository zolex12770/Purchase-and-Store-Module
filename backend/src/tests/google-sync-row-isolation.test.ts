/**
 * Integration tests — the Google Sheets business sync, production-readiness wave (2026-11).
 *
 *   1. One row's database error no longer aborts its sheet. The sheet ran in one
 *      transaction without savepoints, so the error aborted it: every later row failed as
 *      "rejected", the tab rolled back and the counts reported for it stood. Now only that
 *      row is undone (its writes, its counts, its issues and the lookup values it created)
 *      and recorded as ROW_FAILED; the other rows are applied and counted. A failed row's
 *      earlier open issues stay open, and close once the row is fixed.
 *   2. The interval is the google_sync.interval_minutes setting the Settings screen edits
 *      (5 to 120 minutes, read on every tick), not only GOOGLE_SYNC_INTERVAL_MINUTES.
 *   3. The spreadsheet id reaches sync.admin / system.admin only.
 *
 * googleapis is replaced by a fake; nothing in this file can reach the network.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
// Set before config/env.js is first imported; dotenv leaves a variable that is already set alone.
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
// "Configured" without a key file. Every run below passes its own reader, so none reads Google.
process.env.GOOGLE_API_KEY = 'TEST_KEY_NOT_REAL';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

vi.mock('googleapis', () => {
  class FakeGoogleAuth {
    constructor(readonly options: unknown) {}
  }
  const sheets = () => ({
    spreadsheets: { values: { get: async () => ({ data: { values: [] } }) } },
  });
  return { google: { auth: { GoogleAuth: FakeGoogleAuth }, sheets } };
});
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    constructor(readonly options: unknown) {}
  },
}));

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Engine = typeof import('../modules/google-sync/engine.js');
type Scheduler = typeof import('../modules/google-sync/scheduler.js');

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let engine: Engine;
let scheduler: Scheduler;
let envRef: { GOOGLE_SERVICE_ACCOUNT_KEY_FILE?: string };
let adminToken = '';
let viewerToken = '';

const PASSWORD = 'Gsync@Test2026';
const SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';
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

const setSetting = (key: string, value: unknown) =>
  query(
    `INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  );

const openIssues = (sheet: string) =>
  query<{ row_number: number; error_code: string; error_message: string }>(
    `SELECT row_number, error_code, error_message FROM google_sync_errors
      WHERE sheet_name = $1 AND resolved_at IS NULL ORDER BY row_number, error_code`,
    [sheet],
  );

const sync = (sheet: string, grid: string[][]) =>
  engine.runSync({ trigger: 'MANUAL', sheets: [sheet], reader: async (name) => (name === sheet ? grid : []) });

beforeAll(async () => {
  const { ensureStorageDirs, env } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  engine = await import('../modules/google-sync/engine.js');
  scheduler = await import('../modules/google-sync/scheduler.js');

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;
  envRef = env as unknown as typeof envRef;

  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();

  app = createApp();
  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');

  // A user who may view the sync status but not run it.
  const permissions = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((g: { permissions: { id: number; code: string }[] }) => g.permissions) as { id: number; code: string }[];
  const role = await request(app).post(api('/roles')).set(auth(adminToken)).send({
    code: 'T_GSYNC_VIEW', name: 'Sync viewer (test)',
    permissionIds: permissions.filter((p) => p.code === 'sync.view').map((p) => p.id),
  });
  expect(role.status).toBe(201);
  const user = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'T-GSYNC-VIEW', employeeName: 'Sync Viewer', password: PASSWORD,
    mustChangePassword: false, roleIds: [role.body.data.id],
  });
  expect(user.status).toBe(201);
  viewerToken = await signIn('T-GSYNC-VIEW', [PASSWORD]);
});

afterAll(async () => {
  scheduler?.stopSyncScheduler();
  if (envRef) envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
  if (closeDb) await closeDb();
});

describe('a database error in one row', () => {
  it('undoes only that row; the rows around it are saved and counted', async () => {
    // Row 3 creates a new department, its user and that user's role, is counted as
    // inserted and noted as an inactive user - then its HOD name (a NUL character, which
    // the database refuses) fails the row. Row 4 names the same new department.
    const grid = [
      ['Employee ID', 'Employee Name', 'Department', 'Department Name', 'HOD Name'],
      ['T-SH-U1', 'Row One', 'Tsh Dept One', 'Tsh Dept One', 'Boss One'],
      ['T-SH-U2', 'Row Two', 'Tsh Dept Two', 'Tsh Dept Two', 'Boss\u0000Two'],
      ['T-SH-U3', 'Row Three', 'Tsh Dept Two', 'Tsh Dept Two', 'Boss Three'],
    ];
    const result = await sync('User Master', grid);

    const sheet = result.sheets.find((s) => s.sheet === 'User Master')!;
    expect(sheet).toMatchObject({ rowsRead: 3, inserted: 2, updated: 0, skipped: 0, rejected: 1, conflicts: 0 });
    expect(result.status).toBe('PARTIAL');
    expect(result.totals).toMatchObject({ inserted: 2, rejected: 1 });

    // What was counted is what was saved.
    const users = await query<{ employee_id: string; department_id: number | null }>(
      `SELECT employee_id, department_id FROM users WHERE employee_id LIKE 'T-SH-U%' ORDER BY employee_id`,
    );
    expect(users.map((u) => u.employee_id)).toEqual(['T-SH-U1', 'T-SH-U3']);
    const departments = await query<{ id: number; extra: { hodName?: string } }>(
      `SELECT id, extra FROM lookups WHERE category = 'DEPARTMENT' AND name = 'Tsh Dept Two' AND deleted_at IS NULL`,
    );
    // Created once, by row 4: the copy row 3 created was rolled back with it, and row 4
    // was not handed the id of that vanished row.
    expect(departments).toHaveLength(1);
    expect(Number(users[1]!.department_id)).toBe(Number(departments[0]!.id));
    expect(departments[0]!.extra.hodName).toBe('Boss Three');

    // One ROW_FAILED for row 3, and no "inactive user" note for the user it did not create.
    const issues = await openIssues('User Master');
    expect(issues.map((i) => `${i.row_number} ${i.error_code}`)).toEqual(['2 USER_INACTIVE', '3 ROW_FAILED', '4 USER_INACTIVE']);
    expect(issues[1]!.error_message).toMatch(/invalid byte sequence/i);

    const job = (await query<{ status: string; rows_inserted: number; rows_rejected: number }>(
      'SELECT status, rows_inserted, rows_rejected FROM google_sync_jobs WHERE id = $1', [result.jobId],
    ))[0]!;
    expect(job).toMatchObject({ status: 'PARTIAL', rows_inserted: 2, rows_rejected: 1 });
  });

  it("keeps a failed row's earlier issues open, and closes them once the row is fixed", async () => {
    const header = ['Item Code', 'Item Description', 'Unit', 'GST Rate', 'Min'];
    const first = await sync('Item Master', [
      header,
      ['TSH-ITEM-A', 'Row isolation item A', 'Nos', '18', ''],
      ['TSH-ITEM-B', 'Row isolation item B', '12', '18', ''],
    ]);
    expect(first.sheets[0]).toMatchObject({ inserted: 2, rejected: 0 });
    expect((await openIssues('Item Master')).map((i) => `${i.row_number} ${i.error_code}`)).toEqual(['3 INVALID_UNIT']);

    // Min 123456789012345678 does not fit its column (NUMERIC(18,4)): the update of row 3 fails.
    // (p3-items: a GST cell that is no GST rate is refused before the database now - an
    // INVALID_GST warning - so the database error is provoked through Min instead.)
    const second = await sync('Item Master', [
      header,
      ['TSH-ITEM-A', 'Row isolation item A', 'Nos', '18', ''],
      ['TSH-ITEM-B', 'Row isolation item B changed', '12', '18', '123456789012345678'],
    ]);
    expect(second.sheets[0]).toMatchObject({ rowsRead: 2, inserted: 0, updated: 0, skipped: 1, rejected: 1 });
    expect((await openIssues('Item Master')).map((i) => `${i.row_number} ${i.error_code}`))
      .toEqual(['3 INVALID_UNIT', '3 ROW_FAILED']);
    const b = (await query<{ item_description: string; gst_rate: string }>(
      `SELECT item_description, gst_rate FROM items WHERE item_code = 'TSH-ITEM-B' AND deleted_at IS NULL`,
    ))[0]!;
    expect(b.item_description).toBe('Row isolation item B');
    expect(Number(b.gst_rate)).toBe(18);

    const third = await sync('Item Master', [
      header,
      ['TSH-ITEM-A', 'Row isolation item A', 'Nos', '18', ''],
      ['TSH-ITEM-B', 'Row isolation item B changed', 'Nos', '12', ''],
    ]);
    expect(third.status).toBe('SUCCESS');
    expect(third.sheets[0]).toMatchObject({ updated: 1, skipped: 1, rejected: 0, issuesResolved: 2 });
    expect(await openIssues('Item Master')).toEqual([]);
  });
});

describe('the sync interval comes from the Settings screen', () => {
  it('accepts a whole number of minutes from 5 to 120, else falls back to the server default', async () => {
    const { intervalFromSetting } = scheduler;
    expect(intervalFromSetting(30, 15)).toBe(30);
    expect(intervalFromSetting('45', 15)).toBe(45);
    expect(intervalFromSetting(5, 15)).toBe(5);
    expect(intervalFromSetting(120, 15)).toBe(120);
    for (const bad of [4, 121, 7.5, 0, -10, 'abc', '', null, undefined, true, [30], { minutes: 30 }]) {
      expect(intervalFromSetting(bad, 15)).toBe(15);
    }
  });

  it('is read on every tick, and the timer is re-armed when it changes', async () => {
    await setSetting('google_sync.enabled', false); // the tick must not start a run
    await setSetting('google_sync.interval_minutes', 30);
    expect(await scheduler.syncIntervalMinutes()).toBe(30);

    await scheduler.startSyncScheduler();
    try {
      expect(scheduler.armedSyncIntervalMinutes()).toBe(30);

      await setSetting('google_sync.interval_minutes', 60);
      await scheduler.runSchedulerTick();
      expect(scheduler.armedSyncIntervalMinutes()).toBe(60);

      // Out of range: back to GOOGLE_SYNC_INTERVAL_MINUTES (15 unless the server sets it).
      const { env } = await import('../config/env.js');
      await setSetting('google_sync.interval_minutes', 500);
      await scheduler.runSchedulerTick();
      expect(scheduler.armedSyncIntervalMinutes()).toBe(Math.max(1, env.GOOGLE_SYNC_INTERVAL_MINUTES));
    } finally {
      scheduler.stopSyncScheduler();
      await setSetting('google_sync.interval_minutes', 15);
    }
    expect(scheduler.armedSyncIntervalMinutes()).toBeNull();
    // No run was started by those ticks.
    expect((await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM google_sync_jobs WHERE trigger_source = 'SCHEDULED'`))[0]!.n).toBe(0);
  });
});

describe('the spreadsheet id', () => {
  it('reaches sync.admin / system.admin only, in the status, a job and the verify report', async () => {
    const adminStatus = await request(app).get(api('/google-sync/status')).set(auth(adminToken));
    expect(adminStatus.status).toBe(200);
    expect(adminStatus.body.data.sheetId).toBe(SHEET_ID);
    const viewerStatus = await request(app).get(api('/google-sync/status')).set(auth(viewerToken));
    expect(viewerStatus.status).toBe(200);
    expect(viewerStatus.body.data.sheetId).toBeNull();
    expect(JSON.stringify(viewerStatus.body)).not.toContain(SHEET_ID);
    // Nothing else in the status changed for the viewer.
    expect(Object.keys(viewerStatus.body.data).sort()).toEqual(Object.keys(adminStatus.body.data).sort());

    const jobId = (await query<{ id: number }>('SELECT id FROM google_sync_jobs ORDER BY id DESC LIMIT 1'))[0]!.id;
    expect((await request(app).get(api(`/google-sync/jobs/${jobId}`)).set(auth(adminToken))).body.data.sheet_id).toBe(SHEET_ID);
    const viewerJob = await request(app).get(api(`/google-sync/jobs/${jobId}`)).set(auth(viewerToken));
    expect(viewerJob.status).toBe(200);
    expect(viewerJob.body.data.sheet_id).toBeNull();

    const keyFile = path.join(process.env.ZOLEX_DATA_ROOT || os.tmpdir(), `zolex-test-key-${process.pid}-gsync.json`);
    fs.writeFileSync(keyFile, '{}');
    envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = keyFile;
    try {
      const adminVerify = await request(app).get(api('/google-sync/verify')).set(auth(adminToken));
      expect(adminVerify.status).toBe(200);
      expect(adminVerify.body.data.sourceSheetId).toBe(SHEET_ID);
      expect(adminVerify.body.data.referenceSheetId).toEqual(expect.any(String));
      const viewerVerify = await request(app).get(api('/google-sync/verify')).set(auth(viewerToken));
      expect(viewerVerify.status).toBe(200);
      expect(viewerVerify.body.data.sourceSheetId).toBeNull();
      expect(viewerVerify.body.data.referenceSheetId).toBeNull();
      expect(JSON.stringify(viewerVerify.body)).not.toContain(SHEET_ID);
      expect(JSON.stringify(viewerVerify.body)).not.toContain(adminVerify.body.data.referenceSheetId);
      expect(viewerVerify.body.data.stats).toEqual(adminVerify.body.data.stats);
    } finally {
      envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
      fs.rmSync(keyFile, { force: true });
    }
  });
});
