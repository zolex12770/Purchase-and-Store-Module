/**
 * Comprehensive verification of QC Stock Integrity & Breakdown Separation:
 *  Case 1: Full QC Acceptance
 *  Case 2: Partial QC Rejection (Accepted with Deviation)
 *  Case 3: Full QC Rejection (0 usable stock, preserved GRN physical qty)
 *  Case 4: QC Hold (0 usable stock while on hold)
 *  Case 5: Rework Pending (0 usable stock until re-inspected)
 *  Case 6: Rework -> Subsequent QC Acceptance (only newly accepted enters usable stock once)
 *  Case 7: Cancelled GRN (excluded from usable stock & active GRN register)
 *  Case 8: Multiple GRN Trips against 1 item/PO (mixed accepted / rejected / hold / pending)
 *  Case 9: Supplier Return / RTV on rejected material (no double deduction of usable stock)
 *  Case 10: Historical / Sheet GRN Inward Leak Reconciliation (CPCB004 ZG/PM/0638 pattern)
 *           verifying sync-engine, liveInventoryItemsSql, reconciliation idempotency,
 *           GRN Register, Inventory Stock Register, Category Transactions, Item Master, & Exports.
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
let withTransaction: <T>(fn: (tx: import('../db/driver.js').Queryable) => Promise<T>) => Promise<T>;
let resetLiveStockColumns: () => void;
let liveInventoryItemsSql: (tx?: import('../db/driver.js').Queryable) => Promise<string>;
let reconcileAndCorrectQcStock: typeof import('../domain/stock-integrity.js').reconcileAndCorrectQcStock;
let computeSheetQcExclusions: typeof import('../domain/stock-integrity.js').computeSheetQcExclusions;
let syncInventoryItemsQcBuckets: typeof import('../domain/stock-integrity.js').syncInventoryItemsQcBuckets;
let adminToken = '';
let adminUserId = 0;
let uomId = 0;
let supplierId = 0;
let deptId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

const stockOf = async (itemId: number) =>
  Number((await query<{ q: string }>('SELECT live_stock_qty AS q FROM items WHERE id = $1', [itemId]))[0]!.q);

async function mkItem(code: string, opts: { reorderLevel?: string; maxStock?: string } = {}): Promise<number> {
  const r = await request(app).post(api('/items')).set(auth(adminToken)).send({
    itemCode: code,
    itemDescription: `QC Integrity ${code}`,
    uomId,
    standardRate: '25',
    qcRequired: true,
    reorderLevel: opts.reorderLevel ?? null,
    maxStock: opts.maxStock ?? null,
  });
  expect(r.status).toBe(201);
  return Number(r.body.data.id);
}

async function receiveGrn(itemId: number, grnQty: string): Promise<{ grnId: number; grnNo: string; grnLineId: number; inspectionId: number }> {
  const r = await request(app).post(api('/grn')).set(auth(adminToken)).send({
    mode: 'DIRECT',
    supplierId,
    post: true,
    lines: [{ itemId, grnQty, rate: '25' }],
  });
  expect(r.status).toBe(201);
  const grnId = Number(r.body.data.id);
  const grnNo = String(r.body.data.grnNo ?? r.body.data.grn_no);
  const [qi] = await query<{ id: string; grn_line_id: string }>('SELECT id, grn_line_id FROM qc_inspections WHERE grn_id = $1', [grnId]);
  return { grnId, grnNo, grnLineId: Number(qi!.grn_line_id), inspectionId: Number(qi!.id) };
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  const liveMod = await import('../modules/inventory/live-stock.js');
  const integMod = await import('../domain/stock-integrity.js');
  resetLiveStockColumns = liveMod.resetLiveStockColumns;
  liveInventoryItemsSql = liveMod.liveInventoryItemsSql;
  reconcileAndCorrectQcStock = integMod.reconcileAndCorrectQcStock;
  computeSheetQcExclusions = integMod.computeSheetQcExclusions;
  syncInventoryItemsQcBuckets = integMod.syncInventoryItemsQcBuckets;

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  resetLiveStockColumns();
  query = db.query as Q;
  withTransaction = db.withTransaction;
  await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);

  app = createApp();
  adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken as string;
  adminUserId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  const lookups = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data;
  uomId = Number(lookups.UOM[0].id);
  deptId = Number(lookups.DEPARTMENT?.[0]?.id ?? 0);

  const supRes = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({
    supplierCode: 'SUP-QCINT-01',
    supplierName: 'QC Integrity Supplier Pvt Ltd',
  });
  expect([200, 201]).toContain(supRes.status);
  supplierId = Number(supRes.body.data.id);
});

afterAll(async () => {
  await closeDb();
});

describe('QC Stock Integrity & Breakdown Separation', () => {
  it('Cases 1-6: handles Full Pass, Partial Rejection, Full Rejection, On Hold, Rework Pending, and Rework -> Accept without double counting', async () => {
    const itemId = await mkItem('QC-MULTI-01');

    // Trip 1 (pending -> Full Pass 100)
    const g1 = await receiveGrn(itemId, '100');
    expect(await stockOf(itemId)).toBe(0); // Pending QC stays 0 in usable stock
    const d1 = await request(app).post(api(`/qc/inspections/${g1.inspectionId}/decide`)).set(auth(adminToken)).send({
      status: 'QC_PASSED', acceptedQty: 100, rejectedQty: 0,
    });
    expect(d1.status).toBe(200);
    expect(await stockOf(itemId)).toBe(100);

    // Trip 2 (Partial Reject: 100 received -> 70 accepted, 30 rejected)
    const g2 = await receiveGrn(itemId, '100');
    const d2 = await request(app).post(api(`/qc/inspections/${g2.inspectionId}/decide`)).set(auth(adminToken)).send({
      status: 'ACCEPTED_WITH_DEVIATION', acceptedQty: 70, rejectedQty: 30, rejectionReason: 'Minor burr',
    });
    expect(d2.status).toBe(200);
    expect(await stockOf(itemId)).toBe(170);

    // Trip 3 (Full Reject: 50 received -> 0 usable, 50 rejected)
    const g3 = await receiveGrn(itemId, '50');
    const d3 = await request(app).post(api(`/qc/inspections/${g3.inspectionId}/decide`)).set(auth(adminToken)).send({
      status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 50, rejectionReason: 'Dimension out of spec',
    });
    expect(d3.status).toBe(200);
    expect(await stockOf(itemId)).toBe(170);

    // Trip 4 (QC Hold: 40 received -> 0 usable)
    const g4 = await receiveGrn(itemId, '40');
    const d4 = await request(app).post(api(`/qc/inspections/${g4.inspectionId}/decide`)).set(auth(adminToken)).send({
      status: 'ON_HOLD', acceptedQty: 0, rejectedQty: 0, remarks: 'Awaiting lab test',
    });
    expect(d4.status).toBe(200);
    expect(await stockOf(itemId)).toBe(170);

    // Trip 5 (Rework Pending -> Rework Pass 55 / Reject 5 of 60 received)
    const g5 = await receiveGrn(itemId, '60');
    const d5rw = await request(app).post(api(`/qc/inspections/${g5.inspectionId}/decide`)).set(auth(adminToken)).send({
      status: 'REWORK', acceptedQty: 0, rejectedQty: 0, reworkQty: 60, remarks: 'De-burring rework',
    });
    expect(d5rw.status).toBe(200);
    expect(await stockOf(itemId)).toBe(170); // Still 0 usable while in REWORK

    const d5pass = await request(app).post(api(`/qc/inspections/${g5.inspectionId}/decide`)).set(auth(adminToken)).send({
      status: 'ACCEPTED_WITH_DEVIATION', acceptedQty: 55, rejectedQty: 5, remarks: '55 passed after rework',
    });
    expect(d5pass.status).toBe(200);
    expect(await stockOf(itemId)).toBe(225); // 100 + 70 + 55 = 225

    // Verify Item Stock & GRN Register breakdowns match exact figures
    const stockRes = await request(app).get(api('/inventory/stock?search=QC-MULTI-01')).set(auth(adminToken));
    expect(stockRes.status).toBe(200);
    const sRow = stockRes.body.data.find((x: Record<string, unknown>) => x.item_code === 'QC-MULTI-01');
    expect(Number(sRow.live_stock_qty)).toBe(225);
    expect(Number(sRow.qc_rejected_qty)).toBe(85); // 30 + 50 + 5
    expect(Number(sRow.qc_hold_qty)).toBe(40);
    expect(Number(sRow.qc_rework_qty)).toBe(0);

    // Physical GRN qty preserved in GRN Register & Exports alongside accepted/rejected breakdown
    const grnListRes = await request(app).get(api(`/grn?search=${g3.grnNo}`)).set(auth(adminToken));
    expect(grnListRes.status).toBe(200);
    expect(Number(grnListRes.body.data[0].physical_qty)).toBe(50);
    expect(Number(grnListRes.body.data[0].accepted_qty)).toBe(0);
    expect(Number(grnListRes.body.data[0].rejected_qty)).toBe(50);
    expect(Number(grnListRes.body.data[0].usable_qty)).toBe(0);

    const exportRes = await request(app).get(api('/io/export/grn-lines?format=xlsx&search=QC-MULTI-01')).set(auth(adminToken));
    expect(exportRes.status).toBe(200);
  });

  it('Cases 7 & 9: Cancelled GRN contributes 0 stock & RTV on rejected qty never double-deducts usable stock', async () => {
    const itemId = await mkItem('QC-CANCEL-RTV');

    // Usable lot 1: 80 accepted, 20 rejected
    const g1 = await receiveGrn(itemId, '100');
    await request(app).post(api(`/qc/inspections/${g1.inspectionId}/decide`)).set(auth(adminToken)).send({
      status: 'ACCEPTED_WITH_DEVIATION', acceptedQty: 80, rejectedQty: 20,
    });
    expect(await stockOf(itemId)).toBe(80);

    // Supplier return (RTV) for 20 rejected pieces -> usable stock MUST remain 80!
    const rtv = await request(app).post(api(`/qc/inspections/${g1.inspectionId}/return-to-vendor`)).set(auth(adminToken)).send({
      returnQty: 20, rtvReference: 'RTV-2026-001', notes: 'Returned rejected pcs to supplier',
    });
    expect(rtv.status).toBe(200);
    expect(Number(rtv.body.data.usableLiveStockQty)).toBe(80);
    expect(await stockOf(itemId)).toBe(80);

    // Second GRN cancelled while pending -> usable stock still 80 & disappears from active GRN list
    const g2 = await receiveGrn(itemId, '50');
    const canRes = await request(app).post(api(`/grn/${g2.grnId}/cancel`)).set(auth(adminToken)).send({ reason: 'Wrong item delivered' });
    expect(canRes.status).toBe(200);
    expect(await stockOf(itemId)).toBe(80);

    const activeGrn = await request(app).get(api(`/grn?search=${g2.grnNo}`)).set(auth(adminToken));
    expect(activeGrn.body.data).toHaveLength(0);
  });

  it('Case 10: CPCB004 sheet-inward leak is excluded from usable stock, General Workspace, & Stock Alignment idempotently', async () => {
    const itemId = await mkItem('CPCB004-TST');
    // Simulate historical state:
    //  1) Opening valid stock = 7,860
    //  2) Two valid requisition issues = -450 (so genuine usable stock = 7,410)
    //  3) A QC_FAILED GRN (6,840 pcs) that leaked onto Google Sheet 'GRN Register' -> General Item Live Stock read 14,250!
    const gFail = await receiveGrn(itemId, '6840');
    await request(app).post(api(`/qc/inspections/${gFail.inspectionId}/decide`)).set(auth(adminToken)).send({
      status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 6840, rejectionReason: 'Failed bend test',
    });

    await query(
      `INSERT INTO inventory_items (
         category, item_id, item_code, item_description, primary_uom,
         opening_stock_qty, live_stock_qty, available_qty, source_spreadsheet_id, source_tab, source_row_index, last_sync_at
       ) VALUES ('GENERAL', $1, 'CPCB004-TST', 'QC Integrity CPCB004-TST', 'PCS', 7860, 14250, 14250, 'SHEET-TEST', 'General Item Live Stock', 10, now())`,
      [itemId],
    );
    await query(
      `INSERT INTO inventory_transactions (
         txn_no, category, item_id, item_code, txn_type, direction, quantity, balance_qty_after, uom,
         reference_doc_type, reference_doc_no, origin, status, txn_date, source_tab, source_row_index
       ) VALUES ('GS-GENERAL-GRN-TEST-1', 'GENERAL', $1, 'CPCB004-TST', 'GRN_INWARD', 'IN', 6840, 14250, 'PCS',
                 'GRN', $2, 'SHEET', 'POSTED', CURRENT_DATE, 'GRN Register (Store Inward Entry)', 8242)`,
      [itemId, gFail.grnNo],
    );
    // Simulate inflated items.live_stock_qty & latest SHEET_SYNC ledger entry
    await query(`UPDATE items SET live_stock_qty = 14250 WHERE id = $1`, [itemId]);
    await query(
      `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_no, inward_qty, outward_qty, balance_qty, txn_date, created_by)
       VALUES ($1, 'SHEET_SYNC', 'INVENTORY_SYNC', 'TEST-SYNC-1', 14250, 0, 14250, CURRENT_DATE, $2)`,
      [itemId, adminUserId],
    );

    // Run authoritative reconciliation (1st time -> fixes 14,250 -> 7,410!)
    const report1 = await withTransaction(async (tx) => reconcileAndCorrectQcStock(tx, { userId: adminUserId }));
    expect(report1.correctedItemsCount).toBeGreaterThanOrEqual(1);
    const fix = report1.corrections.find((c) => c.itemCode === 'CPCB004-TST');
    expect(fix).toBeDefined();
    expect(fix!.beforeLiveStock).toBe(14250);
    expect(fix!.afterLiveStock).toBe(7410);
    expect(fix!.excludedQty).toBe(6840);
    expect(await stockOf(itemId)).toBe(7410);

    // Re-run reconciliation (2nd time -> completely idempotent, 0 further deductions!)
    const report2 = await withTransaction(async (tx) => reconcileAndCorrectQcStock(tx, { userId: adminUserId }));
    expect(report2.corrections.find((c) => c.itemCode === 'CPCB004-TST')).toBeUndefined();
    expect(await stockOf(itemId)).toBe(7410);

    // Check Category Workspace & General Transactions endpoints exclude 6,840 from usable stock & accepted inward
    const catRes = await request(app).get(api('/inventory/categories/GENERAL?search=CPCB004-TST')).set(auth(adminToken));
    expect(catRes.status).toBe(200);
    const iiRow = catRes.body.data.find((x: Record<string, unknown>) => x.item_code === 'CPCB004-TST');
    expect(Number(iiRow.live_stock_qty)).toBe(7410);
    expect(Number(iiRow.sheet_live_stock_qty)).toBe(14250);
    expect(Number(iiRow.qc_excluded_qty)).toBe(6840);
    expect(Number(iiRow.qc_rejected_qty)).toBe(6840);

    const txnRes = await request(app).get(api('/inventory/categories/GENERAL/transactions?itemCode=CPCB004-TST')).set(auth(adminToken));
    expect(txnRes.status).toBe(200);
    expect(txnRes.body.data).toHaveLength(1);
    expect(Number(txnRes.body.data[0].quantity)).toBe(6840);
    expect(Number(txnRes.body.data[0].qc_excluded_qty)).toBe(6840);
    expect(Number(txnRes.body.data[0].usable_qty)).toBe(0);
    expect(txnRes.body.data[0].qc_status_ref).toBe('QC_FAILED');
    expect(txnRes.body.meta.summary.inQty).toBe(0);
    expect(txnRes.body.meta.summary.physicalInQty).toBe(6840);
    expect(txnRes.body.meta.summary.qcExcludedQty).toBe(6840);

    // Safeguard: If an explicit sheet RTV outward row already deducted 6,840 on the sheet, do NOT double-deduct!
    await query(
      `INSERT INTO inventory_transactions (
         txn_no, category, item_id, item_code, txn_type, direction, quantity, balance_qty_after, uom,
         reference_doc_type, reference_doc_no, origin, status, txn_date, notes
       ) VALUES ('GS-GENERAL-RTV-TEST-1', 'GENERAL', $1, 'CPCB004-TST', 'SUPPLIER_RETURN', 'OUT', 6840, 7410, 'PCS',
                 'GRN', $2, 'SHEET', 'POSTED', CURRENT_DATE, 'RTV rejected return to vendor')`,
      [itemId, gFail.grnNo],
    );
    const exclAfterRtv = await withTransaction(async (tx) => {
      const r = await computeSheetQcExclusions(tx, { category: 'GENERAL', persistAnnotations: true });
      await syncInventoryItemsQcBuckets(tx, r, 'GENERAL');
      return r;
    });
    expect(exclAfterRtv.byCategoryCode.get('GENERAL\u0000CPCB004-TST')).toBeUndefined();
    const liveTable = await liveInventoryItemsSql();
    expect(liveTable).toContain('qc_excluded_qty');
  });
});
