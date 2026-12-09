/**
 * Integration tests — p17-dash (8-Dec ERP directive):
 *   1. Cancelled, rejected, short-closed and closed indents / POs / GRNs never add to pending quantities.
 *   2. Overdue classification consistently flags open items whose target/due date has passed in IST.
 *   3. Multi-UOM totals (`byUom`, `by_uom`, `uom_totals`) stay separated per UOM and respect `uomId` filters.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let adminToken = '';

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

const ids: Record<string, number> = {};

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
  app = createApp();

  adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken;
  await db.query("DELETE FROM app_settings WHERE key = 'urs.required_for_new_items'");

  const opts = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data as {
    UOM: Array<{ id: number; code: string; name: string }>;
    DEPARTMENT: Array<{ id: number; code: string; name: string }>;
    COST_CENTRE: Array<{ id: number; code: string; name: string }>;
  };
  ids.uomNos = opts.UOM.find((u) => /NOS|NUM/i.test(u.code || u.name))?.id ?? opts.UOM[0]!.id;
  ids.uomKg = opts.UOM.find((u) => /KG|KILO/i.test(u.code || u.name) && u.id !== ids.uomNos)?.id ?? opts.UOM[1]!.id;
  ids.dept = opts.DEPARTMENT[0]!.id;
  ids.costCentre = await typeLookup('COST_CENTRE', 'P17-CC', 'P17 Cost Centre');
  ids.indentType = await typeLookup('INDENT_TYPE', 'P17-IT', 'P17 Indent Type');
  ids.poType = await typeLookup('PO_TYPE', 'P17-PT', 'P17 PO Type');

  const sup = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({ supplierName: 'P17 Dash Supplier', city: 'Pune', state: 'Maharashtra' });
  expect(sup.status).toBe(201);
  ids.supplier = sup.body.data.id;

  const itemA = await request(app).post(api('/items')).set(auth(adminToken)).send({
    itemCode: 'P17-NOS-1', itemDescription: 'Fastener Nos', uomId: ids.uomNos, indentTypeId: ids.indentType, standardRate: '20',
  });
  const itemB = await request(app).post(api('/items')).set(auth(adminToken)).send({
    itemCode: 'P17-KG-1', itemDescription: 'Copper Strip Kg', uomId: ids.uomKg, indentTypeId: ids.indentType, standardRate: '500',
  });
  expect(itemA.status).toBe(201);
  expect(itemB.status).toBe(201);
  ids.itemNos = itemA.body.data.id;
  ids.itemKg = itemB.body.data.id;

  // 1) Approved overdue indent (10 Nos) + Approved future indent (5 Kg)
  const ind1 = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentDate: '2020-01-10',
    requiredByDate: '2020-01-15',
    departmentId: ids.dept,
    costCentreId: ids.costCentre,
    indentTypeId: ids.indentType,
    submit: true,
    lines: [{ itemId: ids.itemNos, indentQty: '10', uomId: ids.uomNos }],
  });
  expect(ind1.status, JSON.stringify(ind1.body)).toBe(201);
  ids.indOpen = ind1.body.data.id;
  expect((await request(app).post(api(`/indents/${ids.indOpen}/approve`)).set(auth(adminToken)).send({ reason: 'OK' })).status).toBe(200);

  const indFuture = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentDate: '2026-12-01',
    requiredByDate: '2099-12-31',
    departmentId: ids.dept,
    costCentreId: ids.costCentre,
    indentTypeId: ids.indentType,
    submit: true,
    lines: [{ itemId: ids.itemKg, indentQty: '5', uomId: ids.uomKg }],
  });
  expect(indFuture.status, JSON.stringify(indFuture.body)).toBe(201);
  ids.indFuture = indFuture.body.data.id;
  expect((await request(app).post(api(`/indents/${ids.indFuture}/approve`)).set(auth(adminToken)).send({ reason: 'OK' })).status).toBe(200);

  // 2) Cancelled indent (100 Nos) — must NOT count toward pending qty
  const ind2 = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentDate: '2020-01-10',
    requiredByDate: '2020-01-15',
    departmentId: ids.dept,
    costCentreId: ids.costCentre,
    indentTypeId: ids.indentType,
    submit: true,
    lines: [{ itemId: ids.itemNos, indentQty: '100', uomId: ids.uomNos, requiredByDate: '2020-01-15' }],
  });
  expect(ind2.status, JSON.stringify(ind2.body)).toBe(201);
  ids.indCancelled = ind2.body.data.id;
  expect((await request(app).post(api(`/indents/${ids.indCancelled}/cancel`)).set(auth(adminToken)).send({ reason: 'No longer needed' })).status).toBe(200);

  // 3) Open overdue PO (8 Nos @ 20 + 3 Kg @ 500) with deliveryDate in past
  const po1 = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    supplierId: ids.supplier,
    poTypeId: ids.poType,
    poDate: '2020-01-20',
    deliveryDate: '2020-02-01',
    issue: true,
    lines: [
      { itemId: ids.itemNos, poQty: '8', rate: '20', discountPct: '0', sources: [] },
      { itemId: ids.itemKg, poQty: '3', rate: '500', discountPct: '0', sources: [] },
    ],
  });
  expect(po1.status, JSON.stringify(po1.body)).toBe(201);
  ids.poOverdue = po1.body.data.id;

  // 4) Cancelled PO (50 Nos) — must NOT count toward pending or overdue qty
  const po2 = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    supplierId: ids.supplier,
    poTypeId: ids.poType,
    poDate: '2020-01-20',
    deliveryDate: '2020-02-01',
    issue: true,
    lines: [{ itemId: ids.itemNos, poQty: '50', rate: '20', discountPct: '0', sources: [] }],
  });
  expect(po2.status, JSON.stringify(po2.body)).toBe(201);
  ids.poCancelled = po2.body.data.id;
  expect((await request(app).post(api(`/purchase-orders/${ids.poCancelled}/cancel`)).set(auth(adminToken)).send({ reason: 'Cancelled PO' })).status).toBe(200);

  // 5) Draft PO (20 Kg) — must NOT count toward pending GRN qty
  const po3 = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    supplierId: ids.supplier,
    poTypeId: ids.poType,
    poDate: '2020-01-20',
    deliveryDate: '2020-02-01',
    issue: false,
    lines: [{ itemId: ids.itemKg, poQty: '20', rate: '500', discountPct: '0', sources: [] }],
  });
  expect(po3.status, JSON.stringify(po3.body)).toBe(201);
  ids.poDraft = po3.body.data.id;
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('Pending qty without cancelled, unified Overdue, and UOM breakdown', () => {
  it('excludes cancelled indents and breaks pending indent quantities down by UOM', async () => {
    const res = await request(app).get(api('/indents/pending-lines')).query({ view: 'ALL' }).set(auth(adminToken));
    expect(res.status).toBe(200);
    const byUom = res.body.meta.totals.byUom as Array<{ uomId: number; pendingPoQty: string }>;
    const nos = byUom.find((u) => Number(u.uomId) === ids.uomNos);
    const kg = byUom.find((u) => Number(u.uomId) === ids.uomKg);
    expect(Number(nos?.pendingPoQty ?? 0)).toBe(10);
    expect(Number(kg?.pendingPoQty ?? 0)).toBe(5);

    const onlyNos = await request(app).get(api('/indents/pending-lines')).query({ uomId: ids.uomNos }).set(auth(adminToken));
    expect(onlyNos.status).toBe(200);
    expect(Number(onlyNos.body.meta.totals.totalPendingPoQty)).toBe(10);

    const overdue = await request(app).get(api('/indents/pending-lines')).query({ view: 'OVERDUE' }).set(auth(adminToken));
    expect(overdue.status).toBe(200);
    expect(overdue.body.data.length).toBe(1);
    expect(Number(overdue.body.data[0].item_id)).toBe(ids.itemNos);
  });

  it('excludes cancelled and draft POs from pending GRN totals and returns byUom + overdue', async () => {
    const totalsRes = await request(app).get(api('/grn/po-items/totals')).query({ view: 'pending' }).set(auth(adminToken));
    expect(totalsRes.status).toBe(200);
    expect(totalsRes.body.data.po_count).toBe(1);
    expect(Number(totalsRes.body.data.overdue_line_count)).toBe(2);
    const byUom = totalsRes.body.data.by_uom as Array<{ uomId: number; pendingQty: string; overdueQty: string }>;
    expect(Number(byUom.find((u) => Number(u.uomId) === ids.uomNos)?.pendingQty)).toBe(8);
    expect(Number(byUom.find((u) => Number(u.uomId) === ids.uomKg)?.pendingQty)).toBe(3);

    const poListRes = await request(app).get(api('/purchase-orders')).query({ view: 'pending', overdue: 'true' }).set(auth(adminToken));
    expect(poListRes.status).toBe(200);
    expect(poListRes.body.data.map((r: { id: number }) => r.id)).toEqual([ids.poOverdue]);
    expect(poListRes.body.data[0].uom_totals).toHaveLength(2);

    const dueKg = await request(app).get(api('/grn/due')).query({ status: 'OVERDUE', uomId: ids.uomKg }).set(auth(adminToken));
    expect(dueKg.status).toBe(200);
    expect(Number(dueKg.body.meta.totals.pendingQty)).toBe(3);
  });

  it('exposes indentOverdue and UOM breakdowns in /analytics/kpis and respects uomId filter', async () => {
    const allRes = await request(app).get(api('/analytics/kpis')).query({ compare: 'false', dateFrom: '2020-01-01', dateTo: '2099-12-31' }).set(auth(adminToken));
    expect(allRes.status).toBe(200);
    const map = new Map((allRes.body.data.kpis as Array<{ key: string; value: number; byUom?: unknown[] }>).map((k) => [k.key, k]));
    expect(Number(map.get('indent_overdue_count')?.value)).toBe(1);
    expect(Number(map.get('po_overdue_count')?.value)).toBe(1);
    expect((map.get('po_qty_total')?.byUom ?? []).length).toBeGreaterThanOrEqual(2);

    const nosOnly = await request(app).get(api('/analytics/kpis')).query({ compare: 'false', uomId: ids.uomNos }).set(auth(adminToken));
    expect(nosOnly.status).toBe(200);
    const nosMap = new Map((nosOnly.body.data.kpis as Array<{ key: string; value: number }>).map((k) => [k.key, k]));
    expect(Number(nosMap.get('indent_approved_open_qty')?.value)).toBe(10);
    expect(Number(nosMap.get('grn_pending_qty')?.value)).toBe(8);
  });
});
