/**
 * Reports & registers (owner, 2-Dec: the common filters on every tab): each register offers the
 * typed filters its columns carry — document no, supplier, job worker, department, employee /
 * requested by, item — matched as "contains", combined with the dates, options and search (AND);
 * the copies hold the same rows; a filter a register cannot answer is refused.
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
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

const get = (path: string) => request(app).get(`/api/v1/reports${path}`).set(auth(adminToken));
const challans = async (qs: string): Promise<string[]> => {
  const res = await get(`/conversion-moulding?${qs}`);
  expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
  return (res.body.data as { challan_no: string }[]).map((r) => r.challan_no).sort();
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

  for (const [challan, date, vendor, code, item] of [
    ['DIM-1', '2026-11-02', 'ALPHA PLATERS', 'CU-01', 'Copper scrap'],
    ['DIM-2', '2026-11-12', 'ALPHA PLATERS', 'BR-02', 'Brass rod'],
    ['DIM-3', '2026-11-20', 'Beta Moulders', 'BR-02', 'Brass rod'],
  ] as const) {
    await query(
      `INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, category, item_code, item_name, outward_qty, uom, status)
       VALUES ($1, $2, $3, 'Copper Conversion', $4, $5, 10, 'Kg', 'Open')`,
      [challan, date, vendor, code, item],
    );
  }
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('register dimension filters', () => {
  it('offers each register only the dimensions its columns carry', async () => {
    const cat = await get('/catalog');
    expect(cat.status).toBe(200);
    const dims = (key: string) => ((cat.body.data as { key: string; dimensions: { param: string }[] }[])
      .find((e) => e.key === key)?.dimensions ?? []).map((d) => d.param);
    expect(dims('conversion-moulding')).toEqual(['docNo', 'jobWorker', 'item']);
    expect(dims('po-register')).toEqual(['docNo', 'supplier']);
    expect(dims('requisition-register')).toEqual(['docNo', 'department', 'employee', 'item']);
    expect(dims('department-stock')).toEqual(['department']);
  });

  it('matches "contains" (any case, wildcards literal) and combines with the dates and the other filters', async () => {
    expect(await challans('jobWorker=alpha')).toEqual(['DIM-1', 'DIM-2']);
    expect(await challans('item=brass')).toEqual(['DIM-2', 'DIM-3']);
    expect(await challans('item=cu-01')).toEqual(['DIM-1']);
    expect(await challans('jobWorker=alpha&item=brass')).toEqual(['DIM-2']);
    expect(await challans('jobWorker=alpha&fromDate=2026-11-10')).toEqual(['DIM-2']);
    expect(await challans('docNo=dim-3')).toEqual(['DIM-3']);
    expect(await challans('docNo=DIM_3')).toEqual([]);
    const res = await get('/conversion-moulding?jobWorker=alpha&item=brass');
    expect(res.body.meta.appliedFilters).toEqual(expect.arrayContaining(['Job worker contains "alpha"', 'Item code / description contains "brass"']));
  });

  it('refuses a filter the register cannot answer, rather than ignoring it', async () => {
    const res = await get('/conversion-moulding?supplier=alpha');
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error)).toMatch(/no supplier to filter on/);
    const long = await get(`/conversion-moulding?jobWorker=${'x'.repeat(101)}`);
    expect(long.status).toBe(422);
  });

  it('the copy holds exactly the filtered rows', async () => {
    const csv = await get('/export/conversion-moulding?jobWorker=beta');
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('DIM-3');
    expect(csv.text).not.toContain('DIM-1');
    expect(csv.text).not.toContain('DIM-2');
  });
});
