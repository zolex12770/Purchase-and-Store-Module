/**
 * Owner addendum 2026-12-04 (item 2): an authorised user (qc.adjust, migration 141) changes a recorded QC
 * decision — a pass included — with a reason and a confirmation. The line's stock is re-posted each time,
 * a change that would take out stock already issued is refused, and every change is audited old -> new.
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
let storeToken = '';
let adminUserId = 0;
let uomId = 0;
let supplierId = 0;
const PASSWORD = 'QcChange@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

const stockOf = async (itemId: number) =>
  Number((await query<{ q: string }>('SELECT live_stock_qty AS q FROM items WHERE id = $1', [itemId]))[0]!.q);
const lineSplit = async (grnId: number) =>
  (await query<{ accepted_qty: string | null; rejected_qty: string | null }>('SELECT accepted_qty, rejected_qty FROM grn_lines WHERE grn_id = $1', [grnId]))[0]!;

async function mkItem(code: string): Promise<number> {
  const r = await request(app).post(api('/items')).set(auth(adminToken))
    .send({ itemCode: code, itemDescription: `QC change test ${code}`, uomId, standardRate: '10', qcRequired: true });
  expect(r.status).toBe(201);
  return Number(r.body.data.id);
}

async function receive(itemId: number, qty: string): Promise<{ id: number; inspectionId: number }> {
  const r = await request(app).post(api('/grn')).set(auth(adminToken)).send({
    mode: 'DIRECT', supplierId, post: true, lines: [{ itemId, grnQty: qty, rate: '10' }],
  });
  expect(r.status).toBe(201);
  const id = Number(r.body.data.id);
  const [qi] = await query<{ id: string }>('SELECT id FROM qc_inspections WHERE grn_id = $1', [id]);
  return { id, inspectionId: Number(qi!.id) };
}

const decide = (id: number, body: Record<string, unknown>) =>
  request(app).post(api(`/qc/inspections/${id}/decide`)).set(auth(adminToken)).send(body);
const change = (id: number, body: Record<string, unknown>, token = adminToken) =>
  request(app).post(api(`/qc/inspections/${id}/change-decision`)).set(auth(token)).send({ confirm: true, ...body });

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
  query = db.query as Q;
  await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
  app = createApp();
  const login = async (id: string, pw: string) => (await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw })).body.data.accessToken as string;
  adminToken = await login('10221', 'Admin@12345');
  adminUserId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  const roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data as { id: number; code: string }[];
  uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  const s = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'QC Change Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  expect(s.status).toBe(201);
  supplierId = Number(s.body.data.id);
  const store = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'T-QCCHG-STORE', employeeName: 'QC Change Store', designation: 'test',
    password: PASSWORD, mustChangePassword: false, roleIds: [roles.find((x) => x.code === 'STORE_USER')!.id],
  });
  expect(store.status).toBe(201);
  storeToken = await login('T-QCCHG-STORE', PASSWORD);
});

afterAll(async () => { await closeDb?.(); });

describe('changing a recorded QC decision (qc.adjust)', () => {
  it('the permission exists, Super Admin holds it, a store user does not and is refused', async () => {
    const [p] = await query<{ n: string }>("SELECT count(*) AS n FROM permissions WHERE code = 'qc.adjust'");
    expect(Number(p!.n)).toBe(1);
    const item = await mkItem('TQCCHG-P');
    const grn = await receive(item, '10');
    expect((await decide(grn.inspectionId, { status: 'QC_PASSED', acceptedQty: 10, rejectedQty: 0 })).status).toBe(200);
    const r = await change(grn.inspectionId, { status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 10, rejectionReason: 'Cracks', reason: 'Lab retest failed' }, storeToken);
    expect(r.status).toBe(403);
    expect(await stockOf(item)).toBe(10);
  });

  it('a pass is final for /decide, and needs confirmation to change (reason is optional)', async () => {
    const item = await mkItem('TQCCHG-R');
    const grn = await receive(item, '5');
    expect((await decide(grn.inspectionId, { status: 'QC_PASSED', acceptedQty: 5, rejectedQty: 0 })).status).toBe(200);
    expect((await decide(grn.inspectionId, { status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 5, rejectionReason: 'x' })).status).toBe(422);
    const noConfirm = await request(app).post(api(`/qc/inspections/${grn.inspectionId}/change-decision`)).set(auth(adminToken))
      .send({ status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 5, rejectionReason: 'Cracks', reason: 'Lab retest failed' });
    expect(noConfirm.status).toBe(422);
    expect(await stockOf(item)).toBe(5);
    const noReason = await request(app).post(api(`/qc/inspections/${grn.inspectionId}/change-decision`)).set(auth(adminToken))
      .send({ status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 5, rejectionReason: 'Cracks', confirm: true });
    expect(noReason.status).toBe(200);
    expect(await stockOf(item)).toBe(0);
  });

  it('PASSED -> FAILED -> deviation pass -> PASSED re-posts the stock each time and audits old and new', async () => {
    const item = await mkItem('TQCCHG-S');
    const grn = await receive(item, '10');
    expect((await decide(grn.inspectionId, { status: 'QC_PASSED', acceptedQty: 10, rejectedQty: 0 })).status).toBe(200);
    expect(await stockOf(item)).toBe(10);

    const toFail = await change(grn.inspectionId, { status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 10, rejectionReason: 'Cracks found', reason: 'Lab retest failed the lot' });
    expect(toFail.status, JSON.stringify(toFail.body)).toBe(200);
    expect(toFail.body.data).toMatchObject({ previousStatus: 'QC_PASSED', status: 'QC_FAILED', stockMoved: true, stockDelta: '-10.0000' });
    expect(await stockOf(item)).toBe(0);
    expect(await lineSplit(grn.id)).toEqual({ accepted_qty: '0.0000', rejected_qty: '10.0000' });
    const [h1] = await query<{ qc_status: string }>('SELECT qc_status FROM grn_headers WHERE id = $1', [grn.id]);
    expect(h1!.qc_status).toBe('QC_FAILED');

    const toDev = await change(grn.inspectionId, { status: 'ACCEPTED_WITH_DEVIATION', acceptedQty: 6, rejectedQty: 4, rejectionReason: '4 cracked', reason: 'Re-sorted: 6 usable' });
    expect(toDev.status, JSON.stringify(toDev.body)).toBe(200);
    expect(await stockOf(item)).toBe(6);

    const toPass = await change(grn.inspectionId, { status: 'QC_PASSED', acceptedQty: 10, rejectedQty: 0, reason: 'Supplier certificate accepted' });
    expect(toPass.status, JSON.stringify(toPass.body)).toBe(200);
    expect(await stockOf(item)).toBe(10);
    expect(await lineSplit(grn.id)).toEqual({ accepted_qty: '10.0000', rejected_qty: '0.0000' });

    // The ledger nets to what the line holds; the lot number was issued once and kept.
    const [net] = await query<{ q: string; lots: string }>(
      `SELECT SUM(inward_qty - outward_qty) AS q, count(DISTINCT NULLIF(mln_no, '')) AS lots FROM stock_ledger
        WHERE reference_type = 'GRN' AND reference_id = $1`, [grn.id]);
    expect(Number(net!.q)).toBe(10);
    expect(Number(net!.lots)).toBe(1);

    const audit = await query<{ before_data: Record<string, string>; after_data: Record<string, string>; message: string; actor_roles: string | null }>(
      `SELECT before_data, after_data, message, actor_roles FROM audit_logs
        WHERE action = 'QC_DECISION_CHANGE' AND entity_id = $1 ORDER BY id`, [String(grn.inspectionId)]);
    expect(audit.map((a) => [a.before_data.status, a.after_data.status])).toEqual([
      ['QC_PASSED', 'QC_FAILED'], ['QC_FAILED', 'ACCEPTED_WITH_DEVIATION'], ['ACCEPTED_WITH_DEVIATION', 'QC_PASSED'],
    ]);
    expect(audit[0]!.message).toMatch(/Reason: Lab retest failed the lot/);
    expect(audit[0]!.after_data.stockDelta).toBe('-10.0000');
    expect(audit[0]!.actor_roles).toMatch(/Super Admin/);
    const [qi] = await query<{ decision_change_count: number; decision_change_reason: string }>(
      'SELECT decision_change_count, decision_change_reason FROM qc_inspections WHERE id = $1', [grn.inspectionId]);
    expect(qi).toMatchObject({ decision_change_count: 3, decision_change_reason: 'Supplier certificate accepted' });
  });

  it('refuses, before writing anything, to take out stock that has already been issued', async () => {
    const item = await mkItem('TQCCHG-I');
    const grn = await receive(item, '10');
    expect((await decide(grn.inspectionId, { status: 'QC_PASSED', acceptedQty: 10, rejectedQty: 0 })).status).toBe(200);
    const dir = await request(app).post(api('/inventory/direct-issues')).set(auth(storeToken))
      .send({ recipientUserId: adminUserId, lines: [{ itemId: item, issueQty: 8 }] });
    expect(dir.status, JSON.stringify(dir.body)).toBe(201);
    expect(await stockOf(item)).toBe(2);
    const r = await change(grn.inspectionId, { status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 10, rejectionReason: 'Cracks', reason: 'Lab retest failed' });
    expect(r.status).toBe(422);
    expect(r.body.error.message).toMatch(/already been issued|is in stock now/);
    expect(await stockOf(item)).toBe(2);
    const [qi] = await query<{ status: string }>('SELECT status FROM qc_inspections WHERE id = $1', [grn.inspectionId]);
    expect(qi!.status).toBe('QC_PASSED');
    // A change that keeps what was issued is allowed: accept 8 (issued), reject 2 -> 2 leave stock.
    const ok = await change(grn.inspectionId, { status: 'ACCEPTED_WITH_DEVIATION', acceptedQty: 8, rejectedQty: 2, rejectionReason: '2 cracked', reason: 'Two pieces cracked' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await stockOf(item)).toBe(0);
  });

  it('a line changed to Failed can be passed again through the ordinary inspection (live-copy finding 4-Dec)', async () => {
    const item = await mkItem('TQCCHG-D');
    const grn = await receive(item, '7');
    expect((await decide(grn.inspectionId, { status: 'QC_PASSED', acceptedQty: 7, rejectedQty: 0 })).status).toBe(200);
    const toFail = await change(grn.inspectionId, { status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 7, rejectionReason: 'Cracks', reason: 'Lab retest failed' });
    expect(toFail.status, JSON.stringify(toFail.body)).toBe(200);
    expect(await stockOf(item)).toBe(0);
    // A failed line is re-inspected with /decide (the inspector's Update): it used to collide on the lot (409).
    const again = await decide(grn.inspectionId, { status: 'QC_PASSED', acceptedQty: 7, rejectedQty: 0 });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(await stockOf(item)).toBe(7);
    const [net] = await query<{ q: string; lots: string }>(
      `SELECT SUM(inward_qty - outward_qty) AS q, count(DISTINCT NULLIF(mln_no, '')) AS lots FROM stock_ledger
        WHERE reference_type = 'GRN' AND reference_id = $1`, [grn.id]);
    expect(Number(net!.q)).toBe(7);
    expect(Number(net!.lots)).toBe(1);
  });
});
