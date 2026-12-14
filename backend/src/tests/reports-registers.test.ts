/**
 * Reports & Statutory Registers (p3/reports): the 37 registers over a real, freshly migrated
 * PGlite database.
 *
 *   1. The catalog lists all 37 (9 purchase, 12 store, 16 job work) for a Super Admin, and every
 *      register answers 200 with a page whose total agrees with its rows: each register's SQL
 *      runs against the schema (an empty register is an honest empty page, not an error).
 *   2. From / To are inclusive calendar dates (YYYY-MM-DD or DD/MM/YYYY); a bad date, a reversed
 *      range, an option the register does not offer, or a date on a snapshot register is a 422
 *      with the reason (never an empty page). Search is "contains" with LIKE wildcards escaped.
 *   3. Totals cover every matching row (not the page); quantities in more than one unit are not
 *      added up. The CSV / Excel copy holds exactly the rows the same filters show.
 *   4. Rights: the catalog shows only the registers the user's rights open; another register is
 *      403, and exporting needs the module's export right.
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
let viewerToken = '';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

async function signInAndRotate(employeeId: string, initial: string, next: string): Promise<string> {
  let token = await signIn(employeeId, [initial, next]);
  const me = await request(app).get('/api/v1/auth/me').set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(token))
      .send({ currentPassword: initial, newPassword: next });
    token = await signIn(employeeId, [next]);
  }
  return token;
}

/** Records in a CSV body (quoted cells may hold commas and line breaks), header excluded. */
function csvRecords(text: string): number {
  let n = 0; let inQ = false; let any = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) { if (c === '"') { if (s[i + 1] === '"') i++; else inQ = false; } continue; }
    if (c === '"') { inQ = true; any = true; continue; }
    if (c === '\n') { if (any) n++; any = false; continue; }
    if (c !== '\r') any = true;
  }
  if (any) n++;
  return n - 1;
}

const get = (path: string, token = adminToken) => request(app).get(`/api/v1/reports${path}`).set(auth(token));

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
  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');

  // Three conversion challans: the 1st and 15th of November (the edges of the sample
  // period) and the 16th, in two units.
  for (const [challan, date, qty, uom] of [
    ['RPT-1', '2026-11-01', 10, 'Kg'],
    ['RPT-2', '2026-11-15', 5, 'Kg'],
    ['RPT-3', '2026-11-16', 7, 'Nos'],
  ] as const) {
    await query(
      `INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, category, item_name, outward_qty, uom, status)
       VALUES ($1, $2, 'REPORT TEST VENDOR', 'Copper Conversion', 'Copper scrap', $3, $4, 'Open')`,
      [challan, date, qty, uom],
    );
  }

  const roles = await request(app).get('/api/v1/roles').set(auth(adminToken));
  const viewerRole = roles.body.data.find((r: { code: string }) => r.code === 'VIEWER').id as number;
  const created = await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'RPT-VIEW', employeeName: 'Report Viewer', designation: 'Staff', password: 'Rpt@Test2026x',
    mustChangePassword: false, roleIds: [viewerRole],
  });
  expect(created.status).toBe(201);
  viewerToken = await signIn('RPT-VIEW', ['Rpt@Test2026x']);
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('catalog', () => {
  it('lists all 38 registers in three groups for a Super Admin', async () => {
    const res = await get('/catalog');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(38);
    expect(new Set(res.body.data.map((e: { key: string }) => e.key)).size).toBe(38);
    const groups = Object.fromEntries(res.body.meta.groups.map((g: { key: string; total: number; visible: number }) => [g.key, [g.total, g.visible]]));
    expect(groups).toEqual({ purchase: [10, 10], store: [12, 12], 'job-work': [16, 16] });
    for (const e of res.body.data) {
      expect(e.columns.length).toBeGreaterThan(0);
      expect(e.canExport).toBe(true);
    }
  });

  it('answers every register with a consistent page (each register\'s SQL runs against the schema)', async () => {
    const cat = await get('/catalog');
    for (const e of cat.body.data as { key: string; columns: { key: string }[] }[]) {
      const res = await get(`/${e.key}?pageSize=200`);
      expect(res.status, `${e.key}: ${JSON.stringify(res.body.error ?? {})}`).toBe(200);
      expect(Array.isArray(res.body.data)).toBe(true);
      expect(typeof res.body.meta.total).toBe('number');
      if (res.body.meta.total <= 200) expect(res.body.data.length, e.key).toBe(res.body.meta.total);
      for (const row of res.body.data) for (const c of e.columns) expect(row, `${e.key}.${c.key}`).toHaveProperty(c.key);
    }
  });
});

describe('filters, totals and exports', () => {
  it('includes both ends of the date range, in either date format', async () => {
    const iso = await get('/conversion-moulding?fromDate=2026-11-01&toDate=2026-11-15');
    expect(iso.status).toBe(200);
    expect(iso.body.meta.total).toBe(2);
    expect(iso.body.data.map((r: { challan_no: string }) => r.challan_no)).toEqual(['RPT-2', 'RPT-1']);
    expect(iso.body.data[0].outward_date).toBe('2026-11-15');
    const dmy = await get('/conversion-moulding?fromDate=01/11/2026&toDate=15/11/2026');
    expect(dmy.body.meta.total).toBe(2);
    const oneDay = await get('/conversion-moulding?fromDate=2026-11-16&toDate=2026-11-16');
    expect(oneDay.body.meta.total).toBe(1);
  });

  it('adds quantities up only within one unit, over every matching row', async () => {
    const kg = await get('/conversion-moulding?fromDate=2026-11-01&toDate=2026-11-15&pageSize=1');
    expect(kg.body.data).toHaveLength(1);
    expect(Number(kg.body.meta.totals.outward_qty)).toBe(15);
    const all = await get('/conversion-moulding');
    expect(all.body.meta.total).toBe(3);
    expect(all.body.meta.totals.outward_qty).toBeNull();
    expect(all.body.meta.notes.join(' ')).toMatch(/more than one unit/);
  });

  it('pages in a fixed order', async () => {
    const p2 = await get('/conversion-moulding?page=2&pageSize=1');
    expect(p2.body.meta.total).toBe(3);
    expect(p2.body.meta.totalPages).toBe(3);
    expect(p2.body.data.map((r: { challan_no: string }) => r.challan_no)).toEqual(['RPT-2']);
  });

  it('searches with LIKE wildcards taken literally', async () => {
    expect((await get('/conversion-moulding?search=rpt-3')).body.meta.total).toBe(1);
    expect((await get('/conversion-moulding?search=%25')).body.meta.total).toBe(0);
    expect((await get('/conversion-moulding?search=_')).body.meta.total).toBe(0);
    expect((await get('/jw-register?search=report%20test')).body.meta.total).toBe(3);
  });

  it('refuses filters it cannot apply with a 422 and the reason', async () => {
    const bad = [
      ['/conversion-moulding?fromDate=31/02/2026', /not a date/],
      ['/conversion-moulding?fromDate=2026-11-20&toDate=2026-11-01', /before the From date/],
      ['/conversion-moulding?status=NOPE', /is not one of/],
      ['/stock-summary?fromDate=2026-11-01', /no date filter/],
      ['/conversion-moulding?pageSize=5000', /1 to 200/],
    ] as const;
    for (const [path, msg] of bad) {
      const res = await get(path);
      expect(res.status, path).toBe(422);
      expect(res.body.error.message, path).toMatch(msg);
    }
    expect((await get('/no-such-register')).status).toBe(404);
  });

  it('exports exactly the filtered rows (CSV and Excel)', async () => {
    const csv = await get('/conversion-moulding/export?format=csv&fromDate=2026-11-01&toDate=2026-11-15');
    expect(csv.status).toBe(200);
    expect(csv.headers['x-report-rows']).toBe('2');
    expect(csvRecords(csv.text)).toBe(2);
    expect(csv.text).toContain('RPT-1');
    expect(csv.text).not.toContain('RPT-3');
    const xlsx = await get('/conversion-moulding/export?format=xlsx&search=RPT').buffer(true);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toMatch(/spreadsheetml/);
    expect(xlsx.headers['x-report-rows']).toBe('3');
    const legacy = await get('/export/jw-register');
    expect(legacy.status).toBe(200);
    expect(csvRecords(legacy.text)).toBe(3);
    expect((await get('/conversion-moulding/export?format=doc')).status).toBe(422);
  });

  it('says on the statutory registers when the company GSTIN is not set, and never invents one', async () => {
    const res = await get('/annexure-ii-register');
    expect(res.status).toBe(200);
    expect(res.body.meta.total).toBe(3);
    for (const row of res.body.data) expect(row.job_worker_gstin).toBeNull();
    expect(res.body.meta.notes.join(' ')).toMatch(/GSTIN: — on 3 of these 3 lines/);
  });
});

describe('rights', () => {
  it('shows a user only the registers their rights open', async () => {
    const res = await get('/catalog', viewerToken);
    expect(res.status).toBe(200);
    expect(res.body.data.map((e: { key: string }) => e.key).sort()).toEqual(['material-issue', 'requisition-pending', 'requisition-register']);
    expect(res.body.meta.total).toBe(38);
    expect(res.body.data.every((e: { canExport: boolean }) => !e.canExport)).toBe(true);
  });

  it('refuses another register, and an export without the export right', async () => {
    expect((await get('/jw-register', viewerToken)).status).toBe(403);
    expect((await get('/annexure-ii-register/export?format=csv', viewerToken)).status).toBe(403);
    expect((await get('/requisition-register', viewerToken)).status).toBe(200);
    const exp = await get('/requisition-register/export?format=csv', viewerToken);
    expect(exp.status).toBe(403);
    expect(exp.body.error.message).toMatch(/requisition\.export/);
  });
});
