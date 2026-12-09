/**
 * Inventory advanced filters (p3-invsync): every filter is applied by the server, filters
 * combine, the totals are those of everything the filters match (not the page), and the
 * Excel export holds exactly the filtered rows. Rows are written straight into the
 * inventory tables the way the sheet sync writes them (notes carrying supplier / PO / type).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[] }> };
let token = '';
const auth = () => ({ Authorization: `Bearer ${token}` });

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  const d = await getDatabase();
  closeDb = closeDatabase;
  db = d as unknown as typeof db;
  await d.query('DROP SCHEMA IF EXISTS public CASCADE');
  await d.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  token = await signIn('10221', ['Admin@12345']);
  const me = await request(app).get('/api/v1/auth/me').set(auth());
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth()).send({ currentPassword: 'Admin@12345', newPassword: 'Zolex@Test2026' });
    token = await signIn('10221', ['Zolex@Test2026']);
  }

  // Stock rows: 3 positive, 1 zero, 1 negative; two UOMs; one on QC hold.
  const items: [string, string, number, number, number, string][] = [
    ['GEN-A1', 'NOS', 10, 10, 0, 'R-01'], ['GEN-A2', 'NOS', 5, 5, 2, 'R-01'], ['GEN-B1', 'KG', 7.5, 7.5, 0, 'R-02'],
    ['GEN-Z1', 'NOS', 0, 0, 0, 'R-03'], ['GEN-N1', 'NOS', -3, -3, 0, 'R-03'],
  ];
  for (const [code, uom, live, avail, qc, rack] of items) {
    await d.query(
      `INSERT INTO inventory_items (item_code, item_description, category, primary_uom, live_stock_qty, available_qty, qc_hold_qty, rack_id, unit_price)
       VALUES ($1::text, $1::text || ' description', 'GENERAL', $2, $3, $4, $5, $6, 10)`,
      [code, uom, live, avail, qc, rack],
    );
  }
  // Movements as the sheet sync writes them.
  const txns: [string, string, string, number, string, string | null, string | null, string, string][] = [
    ['GEN-A1', 'GRN_INWARD', 'IN', 4, 'ZG/SS/1001', null, null, 'Supplier: MARUTI TECHNO | PO: Z/SS/00623 | Ref: GT-1', '2026-11-01'],
    ['GEN-A1', 'GRN_INWARD', 'IN', 6, 'ZG/SS/1002', null, null, 'Supplier: ACME METALS | PO: Z/SS/00700 | Ref: GT-2', '2026-11-10'],
    ['GEN-A2', 'GRN_INWARD', 'IN', 5, 'ZG/SS/1003', null, null, 'Supplier: MARUTI TECHNO | PO: Z/SS/00623 | Ref: GT-3', '2026-11-20'],
    ['GEN-A1', 'STORE_ISSUE', 'OUT', 2, 'ISS0001', 'General Store', 'SADDLE SECTION', 'Type: Consumption - Issue | x', '2026-11-05'],
    ['GEN-A2', 'STORE_ISSUE', 'OUT', 1, 'ISS0002', 'General Store', 'PAINT SHOP', 'Type: Consumption - Issue | y', '2026-11-06'],
    ['GEN-B1', 'STORE_ISSUE', 'OUT', 1.5, 'ISS0003', 'General Store', 'SADDLE SECTION', 'Type: Returnable - Issue | z', '2026-11-07'],
  ];
  let n = 0;
  for (const [code, type, dir, qty, ref, from, to, notes, date] of txns) {
    n += 1;
    const tab = dir === 'IN' ? 'GRN Register (Store Inward Entry)' : 'Issue Register (Store Outward Entry)';
    await d.query(
      `INSERT INTO inventory_transactions (txn_no, category, item_code, txn_type, direction, quantity, uom, reference_doc_type, reference_doc_no,
          from_location, to_location, notes, status, origin, txn_date, source_tab, created_by_name, source_row_index, amount, balance_qty_after)
       VALUES ($1, 'GENERAL', $2, $3, $4, $5::numeric, CASE WHEN $2 = 'GEN-B1' THEN 'KG' ELSE 'NOS' END, $3, $6, $7, $8, $9, 'POSTED', 'SHEET', $10::date, $11,
          'Google Sheet Sync', $12, $5::numeric * 10, 0)`,
      [`T-FLT-${n}`, code, type, dir, qty, ref, from, to, notes, date, tab, n],
    );
  }
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

const get = async (path: string) => {
  const res = await request(app).get(path).set(auth());
  expect(res.status).toBe(200);
  return res.body as { data: any[]; meta: any };
};

describe('Inventory advanced filters — live stock', () => {
  it('negative, zero and available stock filters, with totals over all matches', async () => {
    const neg = await get('/api/v1/inventory/categories/GENERAL?status=NEGATIVE_STOCK');
    expect(neg.data.map((r) => r.item_code)).toEqual(['GEN-N1']);
    const zero = await get('/api/v1/inventory/categories/GENERAL?status=ZERO_STOCK');
    expect(zero.data.map((r) => r.item_code)).toEqual(['GEN-Z1']);
    const all = await get('/api/v1/inventory/categories/GENERAL?pageSize=2');
    expect(all.meta.total).toBe(5);
    expect(all.data).toHaveLength(2);
    expect(all.meta.summary).toMatchObject({ items: 5, negativeItems: 1, zeroItems: 1, uom: null });
    const sql = await db.query("SELECT SUM(live_stock_qty)::float AS q FROM inventory_items WHERE category = 'GENERAL'");
    expect(all.meta.summary.totalQty).toBeCloseTo(sql.rows[0]!.q, 4);
  });

  it('item code, UOM, rack and QC hold combine', async () => {
    const r = await get('/api/v1/inventory/categories/GENERAL?itemCode=GEN-A&uom=NOS&rack=R-01&qcHold=true');
    expect(r.data.map((x) => x.item_code)).toEqual(['GEN-A2']);
    expect(r.meta.summary).toMatchObject({ items: 1, totalQty: 5, uom: 'NOS' });
  });
});

describe('Inventory advanced filters — movements', () => {
  const inward = '/api/v1/inventory/categories/GENERAL/transactions?direction=IN&origin=SHEET&sourceTab=' + encodeURIComponent('GRN Register (Store Inward Entry)');
  const outward = '/api/v1/inventory/categories/GENERAL/transactions?direction=OUT&origin=SHEET&sourceTab=' + encodeURIComponent('Issue Register (Store Outward Entry)');

  it('GRN no., PO no., supplier and dates combine; totals are over every match', async () => {
    const byPo = await get(`${inward}&poNo=${encodeURIComponent('Z/SS/00623')}`);
    expect(byPo.data.map((r) => r.reference_doc_no).sort()).toEqual(['ZG/SS/1001', 'ZG/SS/1003']);
    expect(byPo.meta.summary).toMatchObject({ movements: 2, inQty: 9, outQty: 0, uom: 'NOS', totalAmount: 90 });
    const bySupplier = await get(`${inward}&supplier=maruti&dateFrom=2026-11-15`);
    expect(bySupplier.data.map((r) => r.reference_doc_no)).toEqual(['ZG/SS/1003']);
    const byGrn = await get(`${inward}&referenceNo=${encodeURIComponent('ZG/SS/1002')}&pageSize=1`);
    expect(byGrn.meta.total).toBe(1);
  });

  it('movement type, location and UOM on the issue register; mixed units have no quantity unit', async () => {
    const all = await get(outward);
    expect(all.meta.summary).toMatchObject({ movements: 3, outQty: 4.5, uom: null });
    const saddle = await get(`${outward}&location=saddle`);
    expect(saddle.data.map((r) => r.reference_doc_no).sort()).toEqual(['ISS0001', 'ISS0003']);
    const consumption = await get(`${outward}&movementType=${encodeURIComponent('Consumption - Issue')}&uom=NOS`);
    expect(consumption.data.map((r) => r.reference_doc_no).sort()).toEqual(['ISS0001', 'ISS0002']);
    expect(consumption.meta.summary).toMatchObject({ outQty: 3, uom: 'NOS' });
  });

  it('facets list the tab\'s own movement types and locations', async () => {
    const f = await get(`/api/v1/inventory/categories/GENERAL/transactions/facets?direction=OUT&origin=SHEET&sourceTab=${encodeURIComponent('Issue Register (Store Outward Entry)')}`);
    expect((f.data as any).movementTypes.map((m: any) => m.value).sort()).toEqual(['Consumption - Issue', 'Returnable - Issue']);
    expect((f.data as any).locations.map((m: any) => m.value).sort()).toEqual(['PAINT SHOP', 'SADDLE SECTION']);
  });

  it('the Excel export holds exactly the filtered rows', async () => {
    const res = await request(app).get(`/api/v1/inventory/categories/GENERAL/transactions/export?direction=OUT&location=saddle`).set(auth())
      .buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (x: Buffer) => c.push(x)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(res.status).toBe(200);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Buffer);
    const refs: string[] = [];
    wb.worksheets[0]!.eachRow((row, i) => { if (i > 5) refs.push(String(row.getCell(2).value ?? '')); });
    expect(refs.filter((r) => r.startsWith('ISS')).sort()).toEqual(['ISS0001', 'ISS0003']);
  });
});
