/**
 * Issue 1 regression tests — Cancelled GRNs excluded from active GRN Register, totals,
 * exports, Reports -> grn-register, PO received / pending balances, and stock balances,
 * while remaining preserved in DB and visible in the Cancelled view + Cancelled GRN Register.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let token = '';
const auth = () => ({ Authorization: `Bearer ${token}` });
const api = (p: string) => `/api/v1${p}`;

let uomId = 0;
let supplierId = 0;
let itemId = 0;
let poId = 0;
let poLineId = 0;
let activeGrnId = 0;
let cancelGrnId = 0;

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
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query;
  app = createApp();

  const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  expect(login.status).toBe(200);
  token = login.body.data.accessToken;

  const opts = await request(app).get(api('/lookups/options')).set(auth());
  uomId = Number(opts.body.data.UOM[0].id);

  const sup = await request(app).post(api('/suppliers')).set(auth()).send({
    supplierName: 'Cancel Test Supplier', city: 'Ahmedabad', state: 'Gujarat',
  });
  expect(sup.status).toBe(201);
  supplierId = Number(sup.body.data.id);

  const itm = await request(app).post(api('/items')).set(auth()).send({
    itemCode: 'CAN-TEST-01', itemDescription: 'Cancel Regression Test Bolt', uomId, standardRate: '25',
  });
  expect(itm.status).toBe(201);
  itemId = Number(itm.body.data.id);

  const adminId = Number((await query<{ id: number }>("SELECT id FROM users WHERE employee_id = '10221'"))[0]!.id);
  const one = async (sql: string, params: unknown[]) => Number((await query<{ id: number }>(sql, params))[0]!.id);

  poId = await one(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, source_mode, created_by)
     VALUES ('Z/SS/9901', '2026-12-10', $1, 'OPEN', 'DIRECT', $2) RETURNING id`,
    [supplierId, adminId],
  );
  poLineId = await one(
    `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate, uom_id)
     VALUES ($1, 1, $2, 'CAN-TEST-01', 'Cancel Regression Test Bolt', 100, 25, $3) RETURNING id`,
    [poId, itemId, uomId],
  );

  // Active posted GRN (qty 40) + second posted GRN to be cancelled (qty 30)
  for (const [key, grnNo, qVal] of [['active', 'ZG/SS/9901', 40], ['cancel', 'ZG/SS/9902', 30]] as const) {
    const gid = await one(
      `INSERT INTO grn_headers (grn_no, grn_date, po_id, supplier_id, invoice_no, status, received_by_user_id, created_by)
       VALUES ($1, '2026-12-14', $2, $3, $4, 'DRAFT', $5, $5) RETURNING id`,
      [grnNo, poId, supplierId, `INV-${grnNo}`, adminId],
    );
    await query(
      `INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, accepted_qty, rate, uom_id)
       VALUES ($1, 1, $2, $3, 'CAN-TEST-01', 'Cancel Regression Test Bolt', $4, $4, 25, $5)`,
      [gid, poLineId, itemId, qVal, uomId],
    );
    const postRes = await request(app).post(api(`/grn/${gid}/post`)).set(auth()).send({});
    expect(postRes.status, JSON.stringify(postRes.body)).toBe(200);
    if (key === 'active') activeGrnId = gid;
    else cancelGrnId = gid;
  }
}, 120_000);

afterAll(async () => {
  await closeDb?.();
});

describe('Cancelled GRN exclusion from active GRN Register, Reports, Stock & PO balances', () => {
  it('shows posted test GRN in active register before cancel, then moves it out cleanly on cancel', async () => {
    // 1. Before cancel: both GRNs appear in default active register & Reports -> grn-register
    const beforeList = await request(app).get(api('/grn')).set(auth());
    expect(beforeList.status).toBe(200);
    const beforeIds = (beforeList.body.data as Array<{ id: number }>).map((r) => Number(r.id));
    expect(beforeIds).toContain(activeGrnId);
    expect(beforeIds).toContain(cancelGrnId);
    expect(beforeList.body.meta.totals.grnCount).toBe(2);
    expect(beforeList.body.meta.totals.totalQty).toBe(70);

    // 2. Cancel the second GRN with a reason
    const cancelRes = await request(app)
      .post(api(`/grn/${cancelGrnId}/cancel`))
      .set(auth())
      .send({ reason: 'Wrong item code received' });
    expect(cancelRes.status, JSON.stringify(cancelRes.body)).toBe(200);

    // 3. After cancel: default GRN Register excludes ZG/SS/9902 and its 30 qty / value
    const afterList = await request(app).get(api('/grn')).set(auth());
    expect(afterList.status).toBe(200);
    const afterIds = (afterList.body.data as Array<{ id: number }>).map((r) => Number(r.id));
    expect(afterIds).toContain(activeGrnId);
    expect(afterIds).not.toContain(cancelGrnId);
    expect(afterList.body.meta.statusCounts.POSTED).toBe(1);
    expect(afterList.body.meta.statusCounts.CANCELLED).toBe(1);
    expect(afterList.body.meta.totals.grnCount).toBe(1);
    expect(afterList.body.meta.totals.totalQty).toBe(40);
    expect(afterList.body.meta.totals.totalAmount).toBe(1000);

    // 4. Cancelled view (?status=CANCELLED) shows full audit & item details
    const cancelledTab = await request(app).get(api('/grn?status=CANCELLED')).set(auth());
    expect(cancelledTab.status).toBe(200);
    expect(cancelledTab.body.data).toHaveLength(1);
    expect(cancelledTab.body.data[0]).toMatchObject({
      grn_no: 'ZG/SS/9902',
      supplier_name: 'Cancel Test Supplier',
      po_no: 'Z/SS/9901',
      cancel_reason: 'Wrong item code received',
      status: 'CANCELLED',
    });
    expect(cancelledTab.body.data[0].cancelled_at).toBeTruthy();
    expect(cancelledTab.body.data[0].cancelled_by_name).toBeTruthy();
    expect(String(cancelledTab.body.data[0].items_summary)).toContain('CAN-TEST-01');

    // 5. Reports -> grn-register excludes cancelled GRN by default; cancelled-grn-register shows it
    const activeReport = await request(app).get(api('/reports/grn-register?fromDate=2026-12-01&toDate=2026-12-31')).set(auth());
    expect(activeReport.status).toBe(200);
    const reportGrns = (activeReport.body.data as Array<{ grn_no: string }>).map((r) => r.grn_no);
    expect(reportGrns).toEqual(['ZG/SS/9901']);
    expect(Number(activeReport.body.meta.totals.grn_qty)).toBe(40);

    const cancelReport = await request(app).get(api('/reports/cancelled-grn-register?fromDate=2026-12-01&toDate=2026-12-31')).set(auth());
    expect(cancelReport.status).toBe(200);
    expect(cancelReport.body.data).toHaveLength(1);
    expect(cancelReport.body.data[0]).toMatchObject({
      grn_no: 'ZG/SS/9902',
      supplier_name: 'Cancel Test Supplier',
      po_no: 'Z/SS/9901',
      item_code: 'CAN-TEST-01',
      cancel_reason: 'Wrong item code received',
      status: 'CANCELLED',
    });

    // 6. Stock ledger balance & PO received/pending quantities exclude the cancelled 30 units & preserve DB row
    const stock = await query<{ bal: string }>(
      'SELECT COALESCE(SUM(inward_qty - outward_qty), 0)::text AS bal FROM stock_ledger WHERE item_id = $1', [itemId],
    );
    expect(Number(stock[0]?.bal ?? 0)).toBe(40);
    const cancelReversal = await query<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM stock_ledger WHERE reference_type = 'GRN' AND reference_id = $1 AND txn_type = 'GRN_REVERSAL'", [cancelGrnId],
    );
    expect(Number(cancelReversal[0]?.n ?? 0)).toBe(1);

    const poBal = await query<{ received_qty: string; pending_grn_qty: string }>(
      'SELECT received_qty, pending_grn_qty FROM v_po_line_balance WHERE po_line_id = $1', [poLineId],
    );
    expect(Number(poBal[0]?.received_qty ?? 0)).toBe(40);
    expect(Number(poBal[0]?.pending_grn_qty ?? 0)).toBe(60);

    const dbPreserved = await query<{ status: string }>('SELECT status FROM grn_headers WHERE id = $1', [cancelGrnId]);
    expect(dbPreserved[0]?.status).toBe('CANCELLED');
  });
});
