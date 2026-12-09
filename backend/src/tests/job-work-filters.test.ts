/**
 * Owner, 2-Dec: every Job Work register (outward and receipt registers of Conversion, FMS and
 * Returnable Gate Pass) takes the common filters — dates, document no, job worker, item code /
 * description and, on the outward registers, the requester — combined with AND, and its export
 * holds the rows the screen shows for the same search and filters.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let adminId = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

const get = (path: string) => request(app).get(`/api/v1/job-work${path}`).set(auth(adminToken));
const qs = (params: Record<string, unknown>) => `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()}`;
/** The register's rows for these filters, by a column (newest first, as listed). */
const listed = async (path: string, params: Record<string, unknown>, column: string): Promise<string[]> => {
  const res = await get(`${path}${qs(params)}`);
  expect(res.status).toBe(200);
  return (res.body.data as Record<string, string>[]).map((r) => r[column]!).sort();
};

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();

  let token = await signIn('10221', ['Admin@12345', 'Zolex@Test2026']);
  const me = await request(app).get('/api/v1/auth/me').set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(token))
      .send({ currentPassword: 'Admin@12345', newPassword: 'Zolex@Test2026' });
    token = await signIn('10221', ['Zolex@Test2026']);
  }
  adminToken = token;
  adminId = Number(me.body.data.id);
  const [{ employee_name: adminName }] = await query<{ employee_name: string }>('SELECT employee_name FROM users WHERE id = $1', [adminId]);

  // Sheet rows (source defaults to SHEET). JW-1001's "Requested by" is the admin's name typed in the sheet.
  const conv = async (challan: string, date: string, vendor: string, code: string, item: string, requestedBy: string | null) =>
    (await query<{ id: number }>(
      `INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, category, item_code, item_name, outward_qty, uom, status, requested_by)
       VALUES ($1, $2, $3, 'Copper Conversion', $4, $5, 100, 'Kg', 'Open', $6) RETURNING id`,
      [challan, date, vendor, code, item, requestedBy],
    ))[0]!.id;
  const a = await conv('JW-1001', '2026-11-02', 'ALPHA PLATERS', 'CU-01', 'Copper scrap', `  ${adminName.toUpperCase()} `);
  const b = await conv('JW-1002', '2026-11-20', 'Beta Moulders', 'BR-02', 'Brass rod', null);
  await query(
    `INSERT INTO jw_conversion_inward (outward_id, challan_no, received_sr_no, receipt_no, receipt_date, vendor_name, item_code, item_name, received_qty, uom)
     VALUES ($1, 'JW-1001', 1, 'IN-1001', '2026-11-05', 'ALPHA PLATERS', 'CU-01', 'Copper scrap', 10, 'Kg'),
            ($2, 'JW-1002', 1, 'IN-1002', '2026-11-22', 'Beta Moulders', 'BR-02', 'Brass rod', 5, 'Kg')`,
    [a, b],
  );
  await query(
    `INSERT INTO jw_fms_outward (dc_no, unique_code, sr_no, entry_date, department, process_name, vendor_name, item_name, qty_nos, weight_kg, requested_by)
     VALUES ('DC-2001', 'DC-2001-1', 1, '2026-11-03', 'Production', 'Nickel Plating', 'ALPHA PLATERS', 'Bus bar', 10, 2, NULL),
            ('DC-2002', 'DC-2002-1', 1, '2026-11-25', 'Tool Room', 'Hardening', 'Gamma Heat', 'Punch', 4, 1, NULL)`,
  );
  await query(
    `INSERT INTO jw_gate_pass_outward (gate_pass_no, sr_no, unique_code, item_entry_date, item_description, issue_qty, uom, supplier_name, closure_status)
     VALUES ('RGO-3001', 1, 'RGO-3001-1', '2026-11-04', 'Test gauge', 2, 'Nos', 'GAUGE LAB', 'Open')`,
  );
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('Job Work registers: the common filters (AND)', () => {
  it('conversion outward: job worker, dates, item, document no and requester, alone and together', async () => {
    const path = '/conversion/outward';
    expect(await listed(path, { jobWorker: 'alpha' }, 'challan_no')).toEqual(['JW-1001']);
    expect(await listed(path, { dateFrom: '2026-11-10' }, 'challan_no')).toEqual(['JW-1002']);
    expect(await listed(path, { dateTo: '2026-11-10' }, 'challan_no')).toEqual(['JW-1001']);
    expect(await listed(path, { itemText: 'brass' }, 'challan_no')).toEqual(['JW-1002']);
    expect(await listed(path, { itemText: 'cu-01' }, 'challan_no')).toEqual(['JW-1001']);
    expect(await listed(path, { docNo: '1002' }, 'challan_no')).toEqual(['JW-1002']);
    // The sheet's text names the employee (any case, stray spaces): the shared employee filter finds it.
    expect(await listed(path, { requesterUserId: adminId }, 'challan_no')).toEqual(['JW-1001']);
    // AND: Alpha's challan is outside these dates.
    expect(await listed(path, { jobWorker: 'alpha', dateFrom: '2026-11-10' }, 'challan_no')).toEqual([]);
    // A typed _ is matched as itself.
    expect(await listed(path, { docNo: 'JW_1001' }, 'challan_no')).toEqual([]);
  });

  it('receipt registers filter on their own receipt date, job worker and document numbers', async () => {
    const path = '/conversion/inward';
    expect(await listed(path, { jobWorker: 'beta' }, 'receipt_no')).toEqual(['IN-1002']);
    expect(await listed(path, { dateTo: '2026-11-10' }, 'receipt_no')).toEqual(['IN-1001']);
    expect(await listed(path, { docNo: 'JW-1001' }, 'receipt_no')).toEqual(['IN-1001']); // the challan it was received against
    expect(await listed(path, { search: 'IN-100', itemText: 'brass' }, 'receipt_no')).toEqual(['IN-1002']);
  });

  it('FMS and gate pass outward take the same filters on their own columns', async () => {
    expect(await listed('/fms/outward', { jobWorker: 'gamma', dateFrom: '2026-11-20' }, 'dc_no')).toEqual(['DC-2002']);
    expect(await listed('/fms/outward', { docNo: 'dc-2001' }, 'dc_no')).toEqual(['DC-2001']);
    expect(await listed('/gate-pass/outward', { itemText: 'gauge', jobWorker: 'gauge lab' }, 'gate_pass_no')).toEqual(['RGO-3001']);
    // Nobody asked for this gate pass: the requester filter leaves it out.
    expect(await listed('/gate-pass/outward', { requesterUserId: adminId }, 'gate_pass_no')).toEqual([]);
  });

  it('refuses a malformed date instead of ignoring it', async () => {
    const res = await get('/conversion/outward?dateFrom=02-11-2026');
    expect(res.status).toBe(422);
  });
});

describe('Job Work exports hold the rows the register shows', () => {
  it('applies the search, status and common filters to the file', async () => {
    const out = await get('/export/conversion-outward?format=csv&jobWorker=alpha');
    expect(out.status).toBe(200);
    expect(out.text).toContain('JW-1001');
    expect(out.text).not.toContain('JW-1002');

    const searched = await get('/export/conversion-outward?format=csv&search=JW-1002');
    expect(searched.text).toContain('JW-1002');
    expect(searched.text).not.toContain('JW-1001');

    const receipts = await get('/export/conversion-inward?format=csv&dateFrom=2026-11-10');
    expect(receipts.status).toBe(200);
    expect(receipts.text).toContain('IN-1002');
    expect(receipts.text).not.toContain('IN-1001');
  });
});
