/**
 * Integration tests — PART 1, 2 & 3 (QC Rejection -> Pending PO,
 * New Inward Material Logbook (QC) with receipt-wise scoring, and
 * 11-step Inward Material FMS workflow).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let purchaseToken = '';
let storeToken = '';
let uomId = 0;
let supplierId = 0;
let poTypeId = 0;

const PASSWORD = 'QcUpgr@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

async function mkItem(code: string, qcRequired = true): Promise<number> {
  const r = await request(app).post(api('/items')).set(auth(adminToken))
    .send({ itemCode: code, itemDescription: `Test Item ${code}`, uomId, standardRate: '100', qcRequired });
  expect(r.status).toBe(201);
  return Number(r.body.data.id);
}

async function mkPo(itemId: number, qty: string, poDate = '2026-10-01', deliveryDate = '2026-10-21') {
  const r = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    supplierId, poTypeId, poDate, deliveryDate, issue: true,
    lines: [{ itemId, poQty: qty, rate: '100', discountPct: '0', deliveryDate, sources: [] }],
  });
  expect(r.status).toBe(201);
  const poId = Number(r.body.data.id);
  const detail = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth(adminToken));
  return { poId, poNo: detail.body.data.po_no as string, poLineId: Number(detail.body.data.lines[0].po_line_id) };
}

async function postPoGrn(poLineId: number, grnQty: string, grnDate = '2026-10-10', replacementForQcId?: number) {
  const r = await request(app).post(api('/grn')).set(auth(adminToken)).send({
    mode: 'PO', supplierId, grnDate, invoiceNo: `INV-${Date.now()}-${Math.floor(Math.random() * 999)}`, post: true,
    lines: [{ poLineId, grnQty, replacementForQcId }],
  });
  expect(r.status).toBe(201);
  const grnId = Number(r.body.data.id);
  const insps = await query<{ id: string }>('SELECT id FROM qc_inspections WHERE grn_id = $1 ORDER BY id DESC', [grnId]);
  return { grnId, qcId: insps[0] ? Number(insps[0].id) : 0 };
}

async function poBalance(poId: number) {
  return (await query<{
    status: string; po_qty: string; received_qty: string; pending_grn_qty: string;
    open_pending_qty: string; gross_received_qty: string; qc_accepted_qty: string;
    qc_rejected_qty: string; qc_hold_qty: string; replacement_received_qty: string;
  }>(
    `SELECT b.po_status AS status, b.po_qty, b.received_qty, b.pending_grn_qty, b.open_pending_qty,
            b.gross_received_qty, b.qc_accepted_qty, b.qc_rejected_qty, b.qc_hold_qty, b.replacement_received_qty
       FROM v_po_line_balance b WHERE b.po_id = $1`,
    [poId],
  ))[0]!;
}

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
  const login = async (id: string, pw: string) =>
    (await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw })).body.data.accessToken as string;
  adminToken = await login('10221', 'Admin@12345');
  const roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data as { id: number; code: string }[];
  await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'T-P24-PUR', employeeName: 'P24 Purchase', designation: 'Buyer',
    password: PASSWORD, mustChangePassword: false, roleIds: [roles.find((x) => x.code === 'PURCHASE_USER')!.id],
  });
  await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'T-P24-STR', employeeName: 'P24 Store', designation: 'Store',
    password: PASSWORD, mustChangePassword: false, roleIds: [roles.find((x) => x.code === 'STORE_USER')!.id],
  });
  purchaseToken = await login('T-P24-PUR', PASSWORD);
  storeToken = await login('T-P24-STR', PASSWORD);

  poTypeId = await typeLookup('PO_TYPE', 'TP24-PT', 'P24 PO Type');
  uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  const sup = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'P24 Test Metals Pvt Ltd', city: 'Ahmedabad', state: 'Gujarat', paymentTerms: 'NET30' });
  supplierId = Number(sup.body.data.id);
});

afterAll(async () => { await closeDb?.(); });

describe('PART 1 — QC Rejection & Hold return quantity to Pending PO accurately', () => {
  it('handles partial GRN rejection, second GRN partial rejection, replacement GRN, Hold, and QC revision without double counting', async () => {
    const itemId = await mkItem('TP24-REJ-01', true);
    const { poId, poLineId } = await mkPo(itemId, '1000');

    // GRN 1 = 400 -> QC accepts 350, rejects 50 -> Pending PO MUST be 650 (1000 - 350)
    const g1 = await postPoGrn(poLineId, '400', '2026-10-10');
    const d1 = await request(app).post(api(`/qc/inspections/${g1.qcId}/decide`)).set(auth(adminToken)).send({
      status: 'ACCEPTED_WITH_DEVIATION', acceptedQty: 350, rejectedQty: 50,
    });
    expect(d1.status).toBe(200);
    let bal = await poBalance(poId);
    expect(Number(bal.gross_received_qty)).toBe(400);
    expect(Number(bal.qc_accepted_qty)).toBe(350);
    expect(Number(bal.qc_rejected_qty)).toBe(50);
    expect(Number(bal.pending_grn_qty)).toBe(650);
    expect(bal.status).toBe('PARTIALLY_RECEIVED');

    // GRN 2 = 300 -> QC accepts 250, rejects 50 -> Total accepted 600, Total rejected 100, Pending PO MUST be 400
    const g2 = await postPoGrn(poLineId, '300', '2026-10-15');
    const d2 = await request(app).post(api(`/qc/inspections/${g2.qcId}/decide`)).set(auth(adminToken)).send({
      status: 'ACCEPTED_WITH_DEVIATION', acceptedQty: 250, rejectedQty: 50,
    });
    expect(d2.status).toBe(200);
    bal = await poBalance(poId);
    expect(Number(bal.gross_received_qty)).toBe(700);
    expect(Number(bal.qc_accepted_qty)).toBe(600);
    expect(Number(bal.qc_rejected_qty)).toBe(100);
    expect(Number(bal.pending_grn_qty)).toBe(400);

    // GRN 3 = 400 (complete fulfillment + replacement for rejected 100) -> Put ON_HOLD first: Hold qty must NOT count as accepted!
    const g3 = await postPoGrn(poLineId, '400', '2026-10-20', g1.qcId);
    const d3Hold = await request(app).post(api(`/qc/inspections/${g3.qcId}/decide`)).set(auth(adminToken)).send({
      status: 'ON_HOLD', acceptedQty: 0, rejectedQty: 0,
    });
    expect(d3Hold.status).toBe(200);
    bal = await poBalance(poId);
    expect(Number(bal.qc_hold_qty)).toBe(400);
    expect(Number(bal.qc_accepted_qty)).toBe(600);
    expect(Number(bal.pending_grn_qty)).toBe(400);
    expect(bal.status).toBe('PARTIALLY_RECEIVED');

    // Full rejection on g3 (QC_FAILED) -> Pending PO stays 400 and usable stock only has 600
    const d3Fail = await request(app).post(api(`/qc/inspections/${g3.qcId}/decide`)).set(auth(adminToken)).send({
      status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 400,
    });
    expect(d3Fail.status).toBe(200);
    bal = await poBalance(poId);
    expect(Number(bal.qc_rejected_qty)).toBe(500);
    expect(Number(bal.pending_grn_qty)).toBe(400);

    // Authorized QC revision on g3 to QC_PASSED (400 accepted) -> Pending PO becomes 0 & PO COMPLETED!
    const rev = await request(app).post(api(`/qc/inspections/${g3.qcId}/change-decision`)).set(auth(adminToken)).send({
      status: 'QC_PASSED', acceptedQty: 400, rejectedQty: 0, reason: 'Re-test passed', confirm: true,
    });
    expect(rev.status).toBe(200);
    bal = await poBalance(poId);
    expect(Number(bal.qc_accepted_qty)).toBe(1000);
    expect(Number(bal.qc_rejected_qty)).toBe(100);
    expect(Number(bal.replacement_received_qty)).toBe(400);
    expect(Number(bal.pending_grn_qty)).toBe(0);
    expect(bal.status).toBe('COMPLETED');

    const stock = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemId]);
    expect(Number(stock[0]!.live_stock_qty)).toBe(1000);
  });

  it('reopens a previously COMPLETED PO back to OPEN when full GRN is completely rejected by QC', async () => {
    const itemId = await mkItem('TP24-FULLREJ', true);
    const { poId, poLineId } = await mkPo(itemId, '100');
    const g1 = await postPoGrn(poLineId, '100', '2026-10-12');
    // Immediately after GRN post (PENDING_QC), PO status is temporarily COMPLETED
    expect((await poBalance(poId)).status).toBe('COMPLETED');
    // Now QC completely rejects 100 -> PO MUST return to OPEN with pending_grn_qty = 100!
    await request(app).post(api(`/qc/inspections/${g1.qcId}/decide`)).set(auth(adminToken)).send({
      status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 100,
    });
    const bal = await poBalance(poId);
    expect(bal.status).toBe('OPEN');
    expect(Number(bal.pending_grn_qty)).toBe(100);
    expect(Number(bal.open_pending_qty)).toBe(100);
  });
});

describe('PART 2 — New Inward Material Logbook (QC) auto-entry & receipt-wise scoring', () => {
  it('captures multiple trips separately WITHOUT overwriting earlier trip scores', async () => {
    const itemId = await mkItem('TP24-LB-01', true);
    const { poNo, poLineId } = await mkPo(itemId, '100', '2026-10-01', '2026-10-20');

    // Trip 1: 40 arrived early (Oct 10 -> delay +10 => OTD 100), 35 accepted / 5 rejected (12.5% rej => Qual 40)
    const g1 = await postPoGrn(poLineId, '40', '2026-10-10');
    await request(app).post(api(`/qc/inspections/${g1.qcId}/decide`)).set(auth(adminToken)).send({
      status: 'ACCEPTED_WITH_DEVIATION', acceptedQty: 35, rejectedQty: 5,
    });

    const lbList1 = await request(app).get(api(`/qc/logbook?poNo=${encodeURIComponent(poNo)}`)).set(auth(adminToken));
    expect(lbList1.status).toBe(200);
    const lbId = Number(lbList1.body.data[0].id);
    const detail1 = (await request(app).get(api(`/qc/logbook/${lbId}`)).set(auth(adminToken))).body.data;
    expect(detail1.trips).toHaveLength(1);
    const trip1ScoreSnapshot = {
      otd: Number(detail1.trips[0].otd_score_pct),
      qty: Number(detail1.trips[0].qty_score_pct),
      qual: Number(detail1.trips[0].quality_score_pct),
      overall: Number(detail1.trips[0].overall_score_pct),
    };
    expect(trip1ScoreSnapshot.otd).toBe(100);
    expect(trip1ScoreSnapshot.qual).toBe(40);

    // Trip 2: 30 arrived LATE (Oct 25 -> delay -5 => OTD 80), 30 accepted / 0 rejected (Qual 100)
    const g2 = await postPoGrn(poLineId, '30', '2026-10-25');
    await request(app).post(api(`/qc/inspections/${g2.qcId}/decide`)).set(auth(adminToken)).send({
      status: 'QC_PASSED', acceptedQty: 30, rejectedQty: 0,
    });

    // Trip 3: 35 arrived very late (Nov 15 -> delay -26 => OTD 20), 35 accepted (reaches 100 -> Qty 100)
    const g3 = await postPoGrn(poLineId, '35', '2026-11-15');
    await request(app).post(api(`/qc/inspections/${g3.qcId}/decide`)).set(auth(adminToken)).send({
      status: 'QC_PASSED', acceptedQty: 35, rejectedQty: 0,
    });

    const detail3 = (await request(app).get(api(`/qc/logbook/${lbId}`)).set(auth(adminToken))).body.data;
    expect(detail3.trips).toHaveLength(3);
    // Trip 1 scores MUST remain untouched!
    expect(Number(detail3.trips[0].otd_score_pct)).toBe(trip1ScoreSnapshot.otd);
    expect(Number(detail3.trips[0].qty_score_pct)).toBe(trip1ScoreSnapshot.qty);
    expect(Number(detail3.trips[0].quality_score_pct)).toBe(trip1ScoreSnapshot.qual);
    expect(Number(detail3.trips[0].overall_score_pct)).toBe(trip1ScoreSnapshot.overall);
    // Trip 2 and Trip 3 have their own independent OTD/Qual scores
    expect(Number(detail3.trips[1].otd_score_pct)).toBe(80);
    expect(Number(detail3.trips[1].quality_score_pct)).toBe(100);
    expect(Number(detail3.trips[2].otd_score_pct)).toBe(20);
    expect(Number(detail3.trips[2].qty_score_pct)).toBe(100);
    expect(Number(detail3.trips[2].quality_score_pct)).toBe(100);

    // Export Logbook XLSX
    const x = await request(app).get(api('/qc/logbook/export')).set(auth(adminToken));
    expect(x.status).toBe(200);
    expect(x.headers['content-type']).toContain('spreadsheetml.sheet');
  });
});

describe('PART 3 — Inward Material FMS 11-step workflow & role enforcement', () => {
  it('auto-creates FMS on GRN post, blocks unauthorized step roles, and executes Accept + Reject-to-Return flows end to end', async () => {
    const itemId = await mkItem('TP24-FMS-01', true);
    const { poId, poLineId } = await mkPo(itemId, '50');
    const g1 = await postPoGrn(poLineId, '50', '2026-10-18');

    const fmsList = await request(app).get(api('/qc/fms?search=TP24-FMS-01')).set(auth(adminToken));
    expect(fmsList.status).toBe(200);
    expect(fmsList.body.data.length).toBeGreaterThanOrEqual(1);
    const fmsId = Number(fmsList.body.data[0].id);

    // Purchase role cannot submit Step 2 Store sample -> 403
    const denied = await request(app).post(api(`/qc/fms/${fmsId}/step/2`)).set(auth(purchaseToken)).send({});
    expect(denied.status).toBe(403);

    // Store completes Step 2
    const s2 = await request(app).post(api(`/qc/fms/${fmsId}/step/2`)).set(auth(storeToken)).send({});
    expect(s2.status).toBe(200);
    expect(s2.body.data.record.current_step).toBe(3);

    // SQD/Store completes Step 3 (Not Applicable), Step 4, Step 5 (Not Applicable), Step 6 (Not Applicable)
    await request(app).post(api(`/qc/fms/${fmsId}/step/3`)).set(auth(storeToken)).send({ notApplicable: true });
    await request(app).post(api(`/qc/fms/${fmsId}/step/4`)).set(auth(storeToken)).send({ qcResult: 'REJECTED', acceptedQty: 0, rejectedQty: 50 });
    await request(app).post(api(`/qc/fms/${fmsId}/step/5`)).set(auth(storeToken)).send({ notApplicable: true });
    await request(app).post(api(`/qc/fms/${fmsId}/step/6`)).set(auth(storeToken)).send({ notApplicable: true });

    // Step 7 Final ERP Decision = REJECT -> opens Step 8 Purchase Vehicle Arrangement AND returns 50 to Pending PO!
    const s7 = await request(app).post(api(`/qc/fms/${fmsId}/step/7`)).set(auth(adminToken)).send({
      erpFinalStatus: 'REJECT', acceptedQty: 0, rejectedQty: 50,
    });
    expect(s7.status).toBe(200);
    expect(s7.body.data.record.current_step).toBe(8);
    expect(s7.body.data.record.pending_with_role).toBe('PURCHASE');
    const bal = await poBalance(poId);
    expect(bal.status).toBe('OPEN');
    expect(Number(bal.pending_grn_qty)).toBe(50);

    // Purchase arranges vehicle (Step 8) -> Accounts issues return invoice (Step 9) -> Store dispatches (Step 10) -> SQD disposes sample (Step 11)
    const s8 = await request(app).post(api(`/qc/fms/${fmsId}/step/8`)).set(auth(purchaseToken)).send({
      vehicleStatus: 'ARRANGED', vehicleNo: 'GJ38TA9999',
    });
    expect(s8.status).toBe(200);
    expect(s8.body.data.record.current_step).toBe(9);

    const s9 = await request(app).post(api(`/qc/fms/${fmsId}/step/9`)).set(auth(adminToken)).send({
      returnInvoiceNo: 'ZR/26-27/999', invoiceSharedToStoreStatus: 'SHARED',
    });
    expect(s9.status).toBe(200);
    expect(s9.body.data.record.current_step).toBe(10);

    const s10 = await request(app).post(api(`/qc/fms/${fmsId}/step/10`)).set(auth(storeToken)).send({
      returnDispatchStatus: 'RETURNED', returnedQty: 50, returnChallanNo: 'RGP-99',
    });
    expect(s10.status).toBe(200);
    expect(s10.body.data.record.current_step).toBe(11);

    const s11 = await request(app).post(api(`/qc/fms/${fmsId}/step/11`)).set(auth(adminToken)).send({
      disposalStatus: 'DISPOSED', actualDisposalDate: '2027-01-20',
    });
    expect(s11.status).toBe(200);
    expect(s11.body.data.record.overall_status).toBe('COMPLETED');
    expect(s11.body.data.record.pending_with_role).toBe('COMPLETED');

    // Configurable retention setting update
    const cfg = await request(app).put(api('/qc/fms/config')).set(auth(adminToken)).send({ sampleRetentionDays: 120 });
    expect(cfg.status).toBe(200);
    expect(cfg.body.data.sampleRetentionDays).toBe(120);
    expect(g1.grnId).toBeGreaterThan(0);
  });
});
