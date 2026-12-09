/**
 * Comprehensive verification of the 5 urgent business logic fixes:
 * A. Indent line remark -> PO line remark -> GRN line remark propagation.
 * B. Requisition Issue Slip generated after store issue with print/PDF support.
 * C. Optional QC Required checkbox on GRN lines (routing to QC or bypassing to stock).
 * D. Stock adjustment calculation (live stock -0.05, adjustment -0.05 -> resulting stock 0.00).
 * E. Five optional fields in Add/Edit Supplier form (all optional, persisted, reloadable).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { secondApproverToken } from './second-approver.js';
import { typeLookup } from './type-lookups.js';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let uomId = 0;
let indentTypeId = 0;
let poTypeId = 0;
let departmentId = 0;
let costCentreId = 0;
let testSupplierId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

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
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
  query = db.query as Q;
  app = createApp();

  const loginRes = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = loginRes.body.data.accessToken as string;

  const optRes = await request(app).get(api('/lookups/options')).set(auth(adminToken));
  uomId = optRes.body.data.UOM[0].id;

  const mkLookup = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status).toBe(201);
    return r.body.data.id as number;
  };

  indentTypeId = await typeLookup('INDENT_TYPE', 'FIX-IT', 'Fix Indent Type');
  poTypeId = await typeLookup('PO_TYPE', 'FIX-PT', 'Fix PO Type');
  departmentId = await mkLookup('DEPARTMENT', 'FIX-D', 'Fix Department');
  costCentreId = await mkLookup('COST_CENTRE', 'FIX-CC', 'Fix Cost Centre');

  const supRes = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({
    supplierName: 'Fix Master Supplier Ltd',
    city: 'Pune',
    state: 'Maharashtra',
    paymentTerms: 'NET30',
  });
  expect(supRes.status).toBe(201);
  testSupplierId = supRes.body.data.id as number;
});

afterAll(async () => {
  if (closeDb) await closeDb();
});

describe('Area A: Indent Line Remark -> PO Line Remark -> GRN Line Remark', () => {
  it('propagates distinct line-level remarks across Indent -> PO -> GRN workflow', async () => {
    // 1. Create two test items
    const i1Res = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'REM-ITM-1', itemDescription: 'Remark Test Item 1', uomId, standardRate: '100',
    });
    const i2Res = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'REM-ITM-2', itemDescription: 'Remark Test Item 2', uomId, standardRate: '200',
    });
    const itm1Id = Number(i1Res.body.data.id);
    const itm2Id = Number(i2Res.body.data.id);

    const remark1 = 'Line 1: Special chemical coating required';
    const remark2 = 'Line 2: Tolerance +/- 0.01mm mandatory';

    // 2. Create and approve Indent with distinct remarks per line
    const indentRes = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentTypeId, departmentId, costCentreId, suggestedSupplierId: testSupplierId, requiredByDate: '2027-06-30', submit: true,
      remarks: 'Document-level general indent remark',
      lines: [
        { itemId: itm1Id, indentQty: '10', estimatedRate: '100', remarks: remark1 },
        { itemId: itm2Id, indentQty: '20', estimatedRate: '200', remarks: remark2 },
      ],
    });
    expect(indentRes.status).toBe(201);
    const indentId = Number(indentRes.body.data.id);

    await request(app).post(api(`/indents/${indentId}/approve`)).set(auth(adminToken)).send({});

    // Verify indent details retain distinct remarks
    const indentGet = await request(app).get(api(`/indents/${indentId}`)).set(auth(adminToken));
    expect(indentGet.status).toBe(200);
    const indentLines = indentGet.body.data.lines;
    expect(indentLines[0].remarks).toBe(remark1);
    expect(indentLines[1].remarks).toBe(remark2);

    // 3. Create PO from Indent
    const poRes = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: testSupplierId,
      poTypeId,
      issue: true,
      remarks: 'PO document remark',
      lines: [
        {
          itemId: itm1Id, poQty: '10', rate: '100', discountPct: '0',
          sources: [{ indentLineId: indentLines[0].indent_line_id, consumedQty: '10' }],
        },
        {
          itemId: itm2Id, poQty: '20', rate: '200', discountPct: '0',
          sources: [{ indentLineId: indentLines[1].indent_line_id, consumedQty: '20' }],
        },
      ],
    });
    expect(poRes.status).toBe(201);
    const poId = Number(poRes.body.data.id);

    // Verify PO lines inherited the line remarks from indent
    const poGet = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth(adminToken));
    expect(poGet.status).toBe(200);
    const poLines = poGet.body.data.lines;
    expect(poLines[0].remarks).toBe(remark1);
    expect(poLines[1].remarks).toBe(remark2);

    // 4. Create GRN against the PO
    const grnRes = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO',
      supplierId: testSupplierId,
      post: true,
      remarks: 'GRN document remark',
      lines: [
        { poLineId: poLines[0].po_line_id ?? poLines[0].id, grnQty: '10' },
        { poLineId: poLines[1].po_line_id ?? poLines[1].id, grnQty: '20' },
      ],
    });
    expect(grnRes.status).toBe(201);
    const grnId = Number(grnRes.body.data.id);

    // Verify GRN lines inherited the line remarks from PO
    const grnGet = await request(app).get(api(`/grn/${grnId}`)).set(auth(adminToken));
    expect(grnGet.status).toBe(200);
    const grnLines = grnGet.body.data.lines;
    expect(grnLines[0].remarks).toBe(remark1);
    expect(grnLines[1].remarks).toBe(remark2);
  });
});

describe('Area B: Issued Material Slip After Store Issue', () => {
  it('generates an Issued Material Slip only after store issue, with print and download support', async () => {
    // 1. Create item and add stock
    const itemRes = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'SLIP-ITM-1', itemDescription: 'Issue Slip Test Item', uomId, standardRate: '50',
    });
    const itemId = Number(itemRes.body.data.id);

    // Receive material via Direct GRN to have live stock
    await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'DIRECT', supplierId: testSupplierId, post: true,
      lines: [{ itemId, grnQty: '50', rate: '50' }],
    });

    // 2. Create Requisition and approve it
    const reqRes = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
      departmentId, submit: true, purpose: 'Production batch A',
      lines: [{ itemId, requestedQty: '25', remarks: 'Urgent for machine 1' }],
    });
    expect(reqRes.status).toBe(201);
    const reqId = Number(reqRes.body.data.id);

    await request(app).post(api(`/requisitions/${reqId}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({});

    const reqData = (await request(app).get(api(`/requisitions/${reqId}`)).set(auth(adminToken))).body.data;
    const reqLineId = reqData.lines[0].requisition_line_id;

    // 3. Perform partial store issue (issue 15 out of 25)
    const issueRes = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken)).send({
      remarks: 'Issued 15 units from Rack 3',
      lines: [{ requisitionLineId: reqLineId, issueQty: '15', expectedIssuedQty: '0' }],
    });
    expect(issueRes.status).toBe(201);
    expect(issueRes.body.data.issueSlipNo).toBeDefined();
    expect(issueRes.body.data.issueId).toBeDefined();
    const issueId = Number(issueRes.body.data.issueId);

    // 4. Fetch the Issue Slip print view HTML
    const printViewRes = await request(app).get(api(`/requisitions/issues/${issueId}/print-view`)).set(auth(adminToken));
    expect(printViewRes.status).toBe(200);
    expect(printViewRes.text).toContain('Issue Slip');
    expect(printViewRes.text).toContain(issueRes.body.data.issueSlipNo);
    expect(printViewRes.text).toContain('SLIP-ITM-1');
    expect(printViewRes.text).toContain('15');

    // 5. Verify PDF download endpoint
    const pdfRes = await request(app).get(api(`/requisitions/issues/${issueId}/pdf`)).set(auth(adminToken));
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
  });
});

describe('Area C: Optional QC Requirement Checkbox in GRN', () => {
  it('respects manual override: unticked item bypasses QC, ticked item routes to QC', async () => {
    // Item A: Master has qc_required = true
    const itemARes = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'QC-MAN-1', itemDescription: 'QC Item Manual Bypass', uomId, standardRate: '10', qcRequired: true,
    });
    const itemAId = Number(itemARes.body.data.id);

    // Item B: Master has qc_required = false
    const itemBRes = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'QC-MAN-2', itemDescription: 'Non-QC Item Manual Route', uomId, standardRate: '10', qcRequired: false,
    });
    const itemBId = Number(itemBRes.body.data.id);

    // Receive Item A with manual override qcRequired = false (bypass QC). Since p3-items
    // (domain/grn-qc-rule.ts) unticking an item the Item Master marks QC Required is a
    // waiver: a user who may release QC (the admin here) gives it with a reason.
    const grnA = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'DIRECT', supplierId: testSupplierId, post: true,
      lines: [{ itemId: itemAId, grnQty: '8', rate: '10', qcRequired: false, qcOverrideReason: 'Manual bypass (test)' }],
    });
    expect(grnA.status).toBe(201);
    const grnAId = Number(grnA.body.data.id);

    // Item A should go straight into live stock, 0 QC inspections
    const qcListA = await query('SELECT * FROM qc_inspections WHERE grn_id = $1', [grnAId]);
    expect(qcListA.length).toBe(0);
    const stockA = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemAId]);
    expect(Number(stockA[0]!.live_stock_qty)).toBe(8);

    // Receive Item B with manual override qcRequired = true (route to QC)
    const grnB = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'DIRECT', supplierId: testSupplierId, post: true,
      lines: [{ itemId: itemBId, grnQty: '12', rate: '10', qcRequired: true }],
    });
    expect(grnB.status).toBe(201);
    const grnBId = Number(grnB.body.data.id);

    // Item B should have 1 QC inspection in PENDING_QC, 0 in live stock
    const qcListB = await query<{ status: string; received_qty: string }>('SELECT status, received_qty FROM qc_inspections WHERE grn_id = $1', [grnBId]);
    expect(qcListB.length).toBe(1);
    expect(qcListB[0]!.status).toBe('PENDING_QC');
    expect(Number(qcListB[0]!.received_qty)).toBe(12);

    const stockB = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemBId]);
    expect(Number(stockB[0]!.live_stock_qty)).toBe(0);
  });
});

describe('Area D: Stock Adjustment Precision and Calculation', () => {
  it('correctly calculates: Current stock -0.05, adjustment -0.05 -> resulting stock 0.00', async () => {
    // Create an item and manually simulate negative balance of -0.05 (e.g. from packing discrepancy)
    const itemRes = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'ADJ-NEG-1', itemDescription: 'Negative Balance Reconciliation Item', uomId, standardRate: '15',
    });
    const itemId = Number(itemRes.body.data.id);

    await query('UPDATE items SET live_stock_qty = -0.05 WHERE id = $1', [itemId]);

    // Post adjustment with mode = DELTA, adjustmentQty = -0.05
    const adjRes = await request(app).post(api('/inventory/adjustments')).set(auth(adminToken)).send({
      itemId,
      adjustmentQty: -0.05,
      actualStockQty: 0.00,
      mode: 'DELTA',
      reason: 'Reconciliation of negative book discrepancy',
    });
    expect(adjRes.status).toBe(201);
    expect(Number(adjRes.body.data.newStock)).toBe(0);

    // Verify persisted live stock in database is exactly 0.00
    const itemDb = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemId]);
    expect(Number(itemDb[0]!.live_stock_qty)).toBe(0);

    // Verify stock ledger movement
    const ledger = await query<{ txn_type: string; inward_qty: string; balance_qty: string }>(
      'SELECT txn_type, inward_qty, balance_qty FROM stock_ledger WHERE item_id = $1 ORDER BY id DESC LIMIT 1',
      [itemId],
    );
    expect(ledger[0]!.txn_type).toBe('STOCK_ADJUSTMENT');
    expect(Number(ledger[0]!.inward_qty)).toBe(0.05);
    expect(Number(ledger[0]!.balance_qty)).toBe(0);
  });

  it('refuses negative actual count in TARGET mode', async () => {
    const itemRes = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'ADJ-TGT-1', itemDescription: 'Target Count Item', uomId, standardRate: '20',
    });
    const itemId = Number(itemRes.body.data.id);

    const adjRes = await request(app).post(api('/inventory/adjustments')).set(auth(adminToken)).send({
      itemId,
      actualStockQty: -10,
      mode: 'TARGET',
      reason: 'Physical count error',
    });
    expect(adjRes.status).toBe(422);
  });
});

describe('Area E: Add Supplier Optional Fields', () => {
  it('saves supplier successfully with all five optional fields blank', async () => {
    const res = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({
      supplierName: 'Blank Optional Fields Supplier',
      city: 'Mumbai',
      state: 'Maharashtra',
      paymentTerms: 'NET30',
    });
    expect(res.status).toBe(201);
    const id = Number(res.body.data.id);

    const getRes = await request(app).get(api(`/suppliers/${id}`)).set(auth(adminToken));
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.gst_return_type).toBeNull();
    expect(getRes.body.data.account_group).toBeNull();
    expect(getRes.body.data.quality_person_name).toBeNull();
    expect(getRes.body.data.quality_person_mobile).toBeNull();
    expect(getRes.body.data.quality_person_email).toBeNull();
  });

  it('persists and reloads all five optional fields when provided', async () => {
    const res = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({
      supplierName: 'Full Optional Fields Supplier',
      city: 'Ahmedabad',
      state: 'Gujarat',
      paymentTerms: 'NET60',
      gstReturnType: 'REGULAR',
      accountGroup: 'SUNDRY_CREDITORS',
      qualityPersonName: 'Kailash Patel',
      qualityPersonMobile: '9825012345',
      qualityPersonEmail: 'qc.kailash@zeeta-supplier.com',
    });
    expect(res.status).toBe(201);
    const id = Number(res.body.data.id);

    const getRes = await request(app).get(api(`/suppliers/${id}`)).set(auth(adminToken));
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.gst_return_type).toBe('REGULAR');
    expect(getRes.body.data.account_group).toBe('SUNDRY_CREDITORS');
    expect(getRes.body.data.quality_person_name).toBe('Kailash Patel');
    expect(getRes.body.data.quality_person_mobile).toBe('9825012345');
    expect(getRes.body.data.quality_person_email).toBe('qc.kailash@zeeta-supplier.com');

    // Also verify profile endpoint returns them
    const profileRes = await request(app).get(api(`/suppliers/${id}/profile`)).set(auth(adminToken));
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.data.gst_return_type).toBe('REGULAR');
    expect(profileRes.body.data.account_group).toBe('SUNDRY_CREDITORS');
    expect(profileRes.body.data.quality_person_name).toBe('Kailash Patel');
    expect(profileRes.body.data.quality_person_mobile).toBe('9825012345');
    expect(profileRes.body.data.quality_person_email).toBe('qc.kailash@zeeta-supplier.com');
  });
});
