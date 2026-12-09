import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let adminToken = '';
let deptId = 0;
let costCentreId = 0;
let indentTypeId = 0;
let uomId = 0;
let itemId = 0;
let supplierId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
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
  const { query, queryOne } = await import('../db/index.js');

  ensureStorageDirs();
  const db = await getDatabase();
  closeDb = closeDatabase;
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);

  app = createApp();

  let token = await signIn('10221', ['Admin@12345', 'Zolex@Test2026']);
  const me = await request(app).get(api('/auth/me')).set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post(api('/auth/change-password')).set(auth(token))
      .send({ currentPassword: 'Admin@12345', newPassword: 'Zolex@Test2026' });
    token = await signIn('10221', ['Zolex@Test2026']);
  }
  adminToken = token;

  const lookups = await request(app).get(api('/lookups/options')).set(auth(adminToken));
  uomId = lookups.body.data.UOM[0].id;

  const mk = async (category: string, code: string, name: string) => {
    const res = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(res.status).toBe(201);
    return res.body.data.id as number;
  };
  deptId = await mk('DEPARTMENT', 'GSF-DEPT', 'Search Filters Dept');
  costCentreId = await mk('COST_CENTRE', 'GSF-CC', 'Search Filters CC');
  const itRow = await queryOne<{ id: number }>(
    `INSERT INTO lookups (category, code, name, sort_order, is_active)
     VALUES ('INDENT_TYPE', 'GSF-IT', 'GSF Search Material', 1, TRUE)
     ON CONFLICT DO NOTHING
     RETURNING id`,
  ) ?? await queryOne<{ id: number }>("SELECT id FROM lookups WHERE category = 'INDENT_TYPE' AND deleted_at IS NULL ORDER BY id LIMIT 1");
  indentTypeId = itRow!.id;

  const supplier = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'Copper Alpha Vendor', gstNo: '24AAACC1234A1Z5', origin: 'DOMESTIC' });
  expect(supplier.status).toBe(201);
  supplierId = supplier.body.data.id;

  const item = await request(app).post(api('/items')).set(auth(adminToken))
    .send({
      itemCode: 'GSFCU21',
      itemDescription: 'Copper Rod 21mm Test',
      uomId,
      departmentId: deptId,
      costCentreId,
      indentTypeId,
      qcRequired: false,
    });
  expect(item.status).toBe(201);
  itemId = item.body.data.id;

  // Create an indent with TWO separate lines for the same item code to verify repeated lines are preserved.
  const indentRes = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId,
    departmentId: deptId,
    costCentreId,
    indentDate: '2026-12-01',
    requiredByDate: '2026-12-10',
    submit: true,
    lines: [
      { itemId, uomId, indentQty: 100, itemSpecification: 'Lot A', remarks: 'Line 1' },
      { itemId, uomId, indentQty: 250, itemSpecification: 'Lot B', remarks: 'Line 2' },
    ],
  });
  expect(indentRes.status).toBe(201);
  const approveRes = await request(app).post(api(`/indents/${indentRes.body.data.id}/approve`)).set(auth(adminToken)).send({});
  expect(approveRes.status).toBe(200);
});

afterAll(async () => {
  await closeDb();
});

describe('System-wide search, filters, and sorting endpoints', () => {
  it('GET /indents/pending-lines supports search, orderStatus, extended sortBy, and preserves repeated lines', async () => {
    for (const sortBy of ['indentDate', 'indentNo', 'requiredDate', 'pendingPoQty', 'itemCode', 'department', 'requester', 'indentQty', 'orderedQty', 'orderStatus']) {
      const res = await request(app)
        .get(api(`/indents/pending-lines?search=GSFCU21&orderStatus=NOT_ORDERED&sortBy=${sortBy}&sortDir=asc`))
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.meta.totals.lineCount).toBe(2);
    }

    const empty = await request(app)
      .get(api('/indents/pending-lines?search=GSFCU21&orderStatus=FULLY_ORDERED'))
      .set(auth(adminToken));
    expect(empty.status).toBe(200);
    expect(empty.body.data).toHaveLength(0);
  });

  it('supports new sort & filter params on GRN, QC, PO Exceptions, Inventory, Direct Issue, Masters, GSTIN, Audit, Notifications, and History', async () => {
    const checks: string[] = [
      '/grn/po-items?sortBy=pendingQty&sortDir=asc',
      '/grn/labels?sortBy=mlnNo&sortDir=asc',
      '/qc/inspections?itemText=GSF&sortBy=supplierName&sortDir=asc',
      '/purchase-orders/exceptions/unapproved-indent?fromSheet=true&dateFrom=2026-01-01&sortBy=consumedQty&sortDir=desc',
      '/inventory/stock?sortBy=liveStock&sortDir=desc',
      '/inventory/ledger?sortBy=itemCode&sortDir=asc',
      '/inventory/mln-lots?sortBy=balanceQty&sortDir=desc',
      '/inventory/quarantine?sortBy=reasonCode&sortDir=asc',
      '/inventory/direct-issues?sortBy=totalQty&sortDir=desc&search=test',
      '/items?stockStatus=ZERO_STOCK&qcRequired=false',
      '/suppliers?origin=DOMESTIC',
      '/gstin/records?sortBy=gstin&sortDir=asc&dateFrom=2026-01-01',
      '/audit?sortBy=action&sortDir=asc',
      '/notifications?severity=CRITICAL&sortBy=severity&sortDir=desc',
      '/history?sortBy=documentNo&sortDir=asc',
    ];
    for (const path of checks) {
      const res = await request(app).get(api(path)).set(auth(adminToken));
      expect(res.status, `GET ${path} returned ${res.status}: ${JSON.stringify(res.body)}`).toBe(200);
    }
  });

  it('Item Master supports itemCode/itemDescription filters, accurate Active/Inactive totals, and POST /items/bulk-activate without modifying other fields', async () => {
    const inactiveItem = await request(app).post(api('/items')).set(auth(adminToken))
      .send({
        itemCode: 'INACT-900',
        itemDescription: 'Dormant Brass Bush',
        uomId,
        departmentId: deptId,
        costCentreId,
        indentTypeId,
        isActive: false,
      });
    expect(inactiveItem.status).toBe(201);
    const id = inactiveItem.body.data.id as number;

    const byCode = await request(app).get(api('/items?itemCode=INACT-900&isActive=false')).set(auth(adminToken));
    expect(byCode.status).toBe(200);
    expect(byCode.body.data).toHaveLength(1);
    expect(byCode.body.meta.totals.inactiveItems).toBeGreaterThanOrEqual(1);

    const byDesc = await request(app).get(api('/items?itemDescription=Brass%20Bush')).set(auth(adminToken));
    expect(byDesc.status).toBe(200);
    expect(byDesc.body.data.map((r: { id: number }) => r.id)).toContain(id);

    const actRes = await request(app).post(api('/items/bulk-activate')).set(auth(adminToken)).send({ ids: [id] });
    expect(actRes.status).toBe(200);
    expect(actRes.body.data.activatedCount).toBe(1);

    const check = await request(app).get(api('/items?itemCode=INACT-900&isActive=true')).set(auth(adminToken));
    expect(check.status).toBe(200);
    expect(check.body.data).toHaveLength(1);
    expect(check.body.data[0].item_description).toBe('Dormant Brass Bush');
    expect(check.body.data[0].is_active).toBe(true);
  });
});
