/**
 * p2-sec: Job Work Google reads and writes (audit JW-D11; 2026-11-28).
 *
 *   1. Dates are real calendar dates: 2026-02-30, 31-04-2026, 31-Jun-26 are refused, a bare number
 *      is not a date, a time after the date is ignored.
 *   2. A row with an impossible or blank required date is rejected into google_sync_errors with its
 *      tab, row and column: never a 500, never dated today. An impossible optional date is left
 *      blank with a warning.
 *   3. A re-run inserts no duplicate receipt (blank serial numbers are numbered within the receipt)
 *      and records no issue twice; a fixed row closes its issue.
 *   4. Each workflow is applied in one transaction: a database failure on a later row leaves none
 *      of that workflow applied, and the other workflows still run.
 *   5. The replica writer needs job_work.admin, refuses while Live Sync is OFF (nothing written),
 *      and is audited.
 *
 * Every read is a fixture (reader / fake client): nothing here reaches Google.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Engine = typeof import('../modules/job-work/sync-engine.js');

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let engine: Engine;
let adminToken = '';
let viewerToken = '';
const RUN = crypto.randomBytes(3).toString('hex').toUpperCase();
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const PASSWORD = 'JobWork@Test2026';

/** The fixture sheets, by tab name (the range's tab). */
let tabs: Record<string, unknown[][]> = {};
const tabOf = (range: string) => /^'(.+)'!/.exec(range)![1]!;
const reader = async (_id: string, range: string) => tabs[tabOf(range)] ?? [];

/** A conversion outward row: [ref, date, challan, vendor, category, process, code, name, qty, unit, status]. */
const convOut = (challan: string, date: string) => ['', date, challan, `Vendor ${RUN}`, 'Conversion Job Work', 'Moulding', `IT-${RUN}`, 'Copper', '100', 'Kg', 'Open'];
/** A conversion inward row: [_, sr, receipt, date, invoice, vendor, challan, code, name, qty, unit]. */
const convIn = (receipt: string, challan: string, date: string, sr = '') => ['', sr, receipt, date, 'INV-1', `Vendor ${RUN}`, challan, `IT-${RUN}`, 'Copper rod', '40', 'Kg'];

const issues = (sheet: string) => query<{ row_number: number | null; column_name: string | null; severity: string; error_code: string; error_message: string; job_id: unknown }>(
  `SELECT row_number, column_name, severity, error_code, error_message, job_id FROM google_sync_errors
    WHERE sheet_name = $1 AND resolved_at IS NULL ORDER BY row_number, error_code`, [sheet],
);
const setLive = (on: boolean) =>
  query(`UPDATE app_settings SET value = $1::jsonb WHERE key = 'google_sync.enabled'`, [JSON.stringify(on)]);

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  engine = await import('../modules/job-work/sync-engine.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  app = createApp();
  const { hashPassword } = await import('../auth/tokens.js');
  await query(
    `UPDATE users SET password_hash = $1, must_change_password = FALSE, failed_login_count = 0, locked_until = NULL, is_active = TRUE
      WHERE employee_id = '10221'`,
    [await hashPassword('Admin@12345')],
  );
  adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken;
  const perms = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((g: { permissions: { id: number; code: string }[] }) => g.permissions) as { id: number; code: string }[];
  const role = await request(app).post(api('/roles')).set(auth(adminToken)).send({
    code: `T_JW_VIEW_${RUN}`, name: `Job Work viewer ${RUN}`,
    permissionIds: perms.filter((p) => ['job_work.view', 'job_work.create', 'job_work.export'].includes(p.code)).map((p) => p.id),
  });
  expect(role.status).toBe(201);
  const employeeId = `TJWV${RUN}`;
  expect((await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `JW viewer ${RUN}`, designation: 'test', password: PASSWORD, mustChangePassword: false, roleIds: [role.body.data.id],
  })).status).toBe(201);
  viewerToken = (await request(app).post(api('/auth/login')).send({ employeeId, password: PASSWORD })).body.data.accessToken;
});

afterAll(async () => {
  engine?.__setJobWorkSheetsClientForTests(null);
  await setLive(false).catch(() => undefined);
  await closeDb?.();
});

describe('Job Work dates are real calendar dates', () => {
  it('refuses impossible dates and bare numbers; reads the formats the sheets use', () => {
    const p = engine.parseJobWorkDate;
    for (const bad of ['2026-02-30', '31-04-2026', '31-Jun-26', '45-Mar-2026', '29-02-2025', '5', '2026', 'Feb 30 2026', 'abc', '#REF!', '-']) {
      expect([bad, p(bad)]).toEqual([bad, null]);
    }
    expect(p('24-01-26')).toBe('2026-01-24');
    expect(p('24-Jan-2026')).toBe('2026-01-24');
    expect(p('23/01/2026')).toBe('2026-01-23');
    expect(p('02/03/2026')).toBe('2026-03-02'); // day first, as the sheets are kept
    expect(p('2026-20-02')).toBe('2026-02-20'); // year-day-month, as one sheet holds
    expect(p('20/02/2026 10:30:00')).toBe('2026-02-20');
    expect(p('2024-02-29')).toBe('2024-02-29');
    expect(p('January 24, 2026')).toBe('2026-01-24');
  });
});

describe('the ingest', () => {
  it('rejects rows with an impossible or blank required date into the sync issues, never dated today, never a 500', async () => {
    const good = `JW-T${RUN}-1`;
    tabs = {
      'JW-Outward': [
        convOut(good, '24-01-2026'),           // sheet row 6
        convOut(`JW-T${RUN}-2`, '2026-02-30'), // row 7: impossible
        convOut(`JW-T${RUN}-3`, '31-04-2026'), // row 8: impossible
        convOut(`JW-T${RUN}-4`, ''),           // row 9: blank
      ],
      'Jw-Inward': [
        convIn(`IN-T${RUN}-1`, good, '26-01-2026'), // sheet row 3
        convIn(`IN-T${RUN}-2`, good, '31-Jun-26'),  // row 4: impossible
      ],
    };
    const r = await engine.ingestConversionSheet({ reader });
    expect(r).toMatchObject({ outwardCount: 1, inwardCount: 1, rejected: 4, status: 'PARTIAL' });
    const out = await query<{ challan_no: string; outward_date: string }>(
      `SELECT challan_no, to_char(outward_date, 'YYYY-MM-DD') AS outward_date FROM jw_conversion_outward WHERE challan_no LIKE $1 ORDER BY challan_no`,
      [`JW-T${RUN}-%`],
    );
    expect(out).toEqual([{ challan_no: good, outward_date: '2026-01-24' }]);
    expect(await query(`SELECT 1 FROM jw_conversion_inward WHERE receipt_no = $1`, [`IN-T${RUN}-2`])).toEqual([]);
    const o = await issues('Job Work: JW-Outward');
    expect(o.map((i) => `${i.row_number} ${i.column_name} ${i.severity} ${i.error_code}`)).toEqual([
      '7 Outward Date ERROR INVALID_DATE', '8 Outward Date ERROR INVALID_DATE', '9 Outward Date ERROR DATE_REQUIRED',
    ]);
    expect(o[0]!.error_message).toBe('Outward Date "2026-02-30" is not a real calendar date; the row was not imported. Correct the cell in the sheet.');
    expect(o[0]!.job_id).toBeNull();
    expect((await issues('Job Work: Jw-Inward')).map((i) => `${i.row_number} ${i.column_name} ${i.error_code}`)).toEqual(['4 Receipt Date INVALID_DATE']);
  });

  it('a re-run duplicates no receipt and no issue; a corrected row is imported and its issue closed', async () => {
    const good = `JW-T${RUN}-1`;
    // Two receipts of one challan with the serial number left blank, below the rows of the first run.
    tabs['Jw-Inward'] = [...tabs['Jw-Inward']!, convIn(`IN-T${RUN}-3`, good, '27-01-2026'), convIn(`IN-T${RUN}-3`, good, '27-01-2026')];
    const count = async () => (await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM jw_conversion_inward WHERE challan_no = $1`, [good]))[0]!.n;
    await engine.ingestConversionSheet({ reader });
    const after1 = await count();
    expect(after1).toBe(3);
    // The same sheet again, and once more with a row inserted at the top: nothing is added twice.
    await engine.ingestConversionSheet({ reader });
    tabs['Jw-Inward'] = [convIn(`IN-T${RUN}-0`, good, '25-01-2026'), ...tabs['Jw-Inward']!];
    await engine.ingestConversionSheet({ reader });
    expect(await count()).toBe(after1 + 1);
    expect((await query<{ sr: number }>(
      `SELECT received_sr_no AS sr FROM jw_conversion_inward WHERE receipt_no = $1 ORDER BY received_sr_no`, [`IN-T${RUN}-3`],
    )).map((r) => Number(r.sr))).toEqual([1, 2]);
    expect(await issues('Job Work: JW-Outward')).toHaveLength(3);
    // Row 7's date corrected in the sheet: imported, and its issue closed.
    tabs['JW-Outward']![1] = convOut(`JW-T${RUN}-2`, '28-02-2026');
    await engine.ingestConversionSheet({ reader });
    expect((await issues('Job Work: JW-Outward')).map((i) => i.row_number)).toEqual([8, 9]);
    expect(await query(`SELECT 1 FROM jw_conversion_outward WHERE challan_no = $1 AND outward_date = DATE '2026-02-28'`, [`JW-T${RUN}-2`])).toHaveLength(1);
  });

  it('an impossible optional date is left blank with a warning; the row is imported', async () => {
    const code = `FMS-T${RUN}`;
    const fmsRow = Array.from({ length: 33 }, () => '');
    Object.assign(fmsRow, { 0: `DC-T${RUN}`, 1: code, 2: '1', 3: '05-02-2026', 8: 'Shaft', 10: '4', 14: '30-02-2026' });
    tabs = { FMS: [fmsRow], 'New DC-Inward': [] };
    const r = await engine.ingestFmsSheet({ reader });
    expect(r).toMatchObject({ outwardCount: 1, rejected: 0, warnings: 1, status: 'SUCCESS' });
    const [row] = await query<{ entry_date: string; drawing_plan_date: unknown }>(
      `SELECT to_char(entry_date, 'YYYY-MM-DD') AS entry_date, drawing_plan_date FROM jw_fms_outward WHERE unique_code = $1`, [code],
    );
    expect(row).toEqual({ entry_date: '2026-02-05', drawing_plan_date: null });
    expect((await issues('Job Work: FMS')).map((i) => `${i.row_number} ${i.column_name} ${i.severity}`)).toEqual(['8 Drawing Approval Plan Date WARNING']);
  });

  it('a database failure on a later row leaves none of that workflow applied; the other workflows still run', async () => {
    const first = `JW-TX${RUN}-1`;
    tabs = {
      'JW-Outward': [convOut(first, '01-03-2026'), convOut(`JW-TX${RUN}-${'X'.repeat(70)}`, '02-03-2026')], // too long for its column
      'Jw-Inward': [],
      'Returnable Gate Pass FMS': [],
      'Receive Item Entries': [],
      FMS: [], 'New DC-Inward': [],
    };
    const all = await engine.ingestAllJobWorkSheets({ reader });
    expect(all.conversion).toMatchObject({ status: 'FAILED', outwardCount: 0 });
    expect(all.fms.status).toBe('SUCCESS');
    expect(all.gatePass.status).toBe('SUCCESS');
    expect(await query(`SELECT 1 FROM jw_conversion_outward WHERE challan_no = $1`, [first])).toEqual([]);
    const failed = (await issues('Job Work: JW-Outward')).filter((i) => i.error_code === 'SHEET_FAILED');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.error_message).toMatch(/^Conversion & Moulding: nothing was changed/);
    // The failed run evaluated no row: the row issues recorded before stay open.
    expect((await issues('Job Work: JW-Outward')).filter((i) => i.row_number !== null).map((i) => i.row_number)).toEqual([8, 9]);
  });

  it('through the API: job_work.admin only, audited; refused rows are reported, not a 500', async () => {
    const calls: string[] = [];
    engine.__setJobWorkSheetsClientForTests({
      spreadsheets: {
        values: {
          get: async ({ range }: { range: string }) => { calls.push(range); return { data: { values: tabs[tabOf(range)] ?? [] } }; },
        },
      },
    });
    try {
      tabs = { 'JW-Outward': [convOut(`JW-API${RUN}`, '2026-02-31')], 'Jw-Inward': [] };
      expect((await request(app).post(api('/job-work/sync/ingest?target=conversion')).set(auth(viewerToken))).status).toBe(403);
      expect(calls).toEqual([]);
      const res = await request(app).post(api('/job-work/sync/ingest?target=conversion')).set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(res.body.data.result.conversion).toMatchObject({ rejected: 1, outwardCount: 0 });
      expect(res.body.data.message).toMatch(/1 row\(s\) were not imported/);
      // A complete run closes what it no longer reports (the earlier failure, the earlier rows).
      expect((await issues('Job Work: JW-Outward')).map((i) => `${i.row_number} ${i.error_code}`)).toEqual(['6 INVALID_DATE']);
      const [a] = await query<Json>(`SELECT action, result, message FROM audit_logs WHERE entity = 'job_work_sync' ORDER BY id DESC LIMIT 1`);
      expect(a).toMatchObject({ action: 'SYNC', result: 'PARTIAL' });
      expect((await request(app).post(api('/job-work/sync/ingest?target=everything')).set(auth(adminToken))).status).toBe(422);
    } finally {
      engine.__setJobWorkSheetsClientForTests(null);
    }
  });
});

describe('the replica writer', () => {
  it('needs job_work.admin, refuses while Live Sync is OFF with nothing written, runs while ON; audited', async () => {
    const writes: string[] = [];
    engine.__setJobWorkSheetsClientForTests({
      spreadsheets: {
        get: async () => ({ data: { sheets: [] } }),
        batchUpdate: async () => { writes.push('batchUpdate'); return { data: {} }; },
        values: { update: async ({ range }: { range: string }) => { writes.push(range); return { data: {} }; } },
      },
    });
    try {
      await setLive(false);
      expect((await request(app).post(api('/job-work/sync/replica')).set(auth(viewerToken))).status).toBe(403);
      const off = await request(app).post(api('/job-work/sync/replica')).set(auth(adminToken));
      expect(off.status).toBe(409);
      expect(off.body.error.message).toMatch(/Live Sync is switched OFF/);
      expect(writes).toEqual([]);
      const [refused] = await query<Json>(`SELECT action, result, message FROM audit_logs WHERE entity = 'job_work_replica' ORDER BY id DESC LIMIT 1`);
      expect(refused).toMatchObject({ action: 'EXPORT', result: 'FAILURE' });

      await setLive(true);
      const on = await request(app).post(api('/job-work/sync/replica')).set(auth(adminToken));
      expect(on.status).toBe(200);
      expect(writes).toContain('batchUpdate');
      expect(writes.filter((w) => w !== 'batchUpdate')).toHaveLength(6);
      const [done] = await query<Json>(`SELECT action, result FROM audit_logs WHERE entity = 'job_work_replica' ORDER BY id DESC LIMIT 1`);
      expect(done).toMatchObject({ action: 'EXPORT', result: 'SUCCESS' });
    } finally {
      await setLive(false);
      engine.__setJobWorkSheetsClientForTests(null);
    }
  });

  it('without a configured key the writer is "not configured" and reaches no Google', async () => {
    await setLive(true);
    try {
      const res = await request(app).post(api('/job-work/sync/replica')).set(auth(adminToken));
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('SYNC_NOT_CONFIGURED');
    } finally {
      await setLive(false);
    }
  });
});
