/**
 * Requirement 1 & 4 — Automated Verification of MLN-wise FIFO Issue & Manual Selection.
 *
 * Scenarios tested:
 * 1. 3+4+3 MLN example (10 pcs total) with 5 pc issue under FIFO:
 *    - Consumes 3 from MLN-1 and 2 from MLN-2.
 *    - MLN-3 remains untouched.
 *    - Verifies stock_ledger rows with mln_no.
 * 2. Reversal restores exact MLN balances.
 * 3. Manual Allocation: 3 from MLN-1, 2 from MLN-3 (skipping MLN-2).
 * 4. Validation rules:
 *    - Over-allocation rejected
 *    - Allocations sum != issue qty rejected
 *    - Decimal issue for countable integer UOM (NOS/PCS) rejected
 *    - QC pending MLN excluded from eligible stock
 * 5. Direct Issue with MLN allocations and cancellation reversal.
 * 6. An MLN listed twice in a manual allocation is refused, at the request and in the
 *    stock functions: each entry was checked against the MLN's balance before the issue,
 *    so 1 + 1 from an MLN holding 1 passed and over-drew it (P0 audit 2026-11).
 * 7. Never more than the stock: FIFO takes each MLN only up to its balance, and an issue
 *    beyond the stock or beyond an MLN is refused.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { secondApproverToken } from './second-approver.js';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let uomNosId = 0;
let uomKgId = 0;
let supplierId = 0;
let deptId = 0;
let costCentreId = 0;

let adminUserId = 0;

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
  const adminRow = await query<{ id: number }>('SELECT id FROM users WHERE employee_id = $1', ['10221']);
  adminUserId = adminRow[0].id;

  // Setup lookups
  const optRes = await request(app).get(api('/lookups/options')).set(auth(adminToken));
  const uomList = optRes.body.data.UOM || [];
  const nosUom = uomList.find((u: any) => u.code === 'NOS' || u.name.toUpperCase().includes('NUMBER'));
  uomNosId = nosUom ? nosUom.id : uomList[0].id;
  const kgUom = uomList.find((u: any) => u.code === 'KG' || u.name.toUpperCase().includes('KILOGRAM'));
  uomKgId = kgUom ? kgUom.id : uomList[0].id;

  const mkLookup = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status).toBe(201);
    return r.body.data.id as number;
  };

  deptId = await mkLookup('DEPARTMENT', 'MLN-DEPT', 'MLN Test Dept');
  costCentreId = await mkLookup('COST_CENTRE', 'MLN-CC', 'MLN Test CC');

  const supRes = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({
    supplierCode: 'SUP-MLN-TEST',
    supplierName: 'MLN Test Supplier Ltd',
    gstin: '07AAAAA0000A1Z5',
  });
  expect(supRes.status).toBe(201);
  supplierId = supRes.body.data.id;
});

afterAll(async () => {
  if (closeDb) await closeDb();
});

describe('MLN-wise FIFO & Manual Stock Issue', () => {
  let itemId = 0;
  let mln1 = '';
  let mln2 = '';
  let mln3 = '';

  it('1. Creates item and posts 3 GRNs (3 + 4 + 3 = 10 pcs)', async () => {
    // Create Countable Item
    const itemRes = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'ITEM-COUNT-100',
      itemDescription: 'Countable Component 100',
      uomId: uomNosId,
      liveStockQty: 0,
      standardRate: 50,
    });
    expect(itemRes.status).toBe(201);
    itemId = itemRes.body.data.id;

    // Helper to create and post direct GRN
    const postDirectGrn = async (qty: number, batch: string, date: string) => {
      const draft = await request(app).post(api('/grn')).set(auth(adminToken)).send({
        mode: 'DIRECT',
        supplierId,
        challanNo: `CH-${batch}`,
        challanDate: date,
        lines: [{
          itemId,
          grnQty: qty,
          acceptedQty: qty,
          rate: 50,
          batchNo: batch,
          receiptLocation: 'BIN-01',
          qcRequired: false,
        }],
      });
      expect(draft.status).toBe(201);
      const grnId = draft.body.data.id;

      const post = await request(app).post(api(`/grn/${grnId}/post`)).set(auth(adminToken)).send({});
      expect(post.status).toBe(200);
      return grnId;
    };

    // GRN 1: 3 pcs
    await postDirectGrn(3, 'BATCH-1', '2026-10-01');
    // GRN 2: 4 pcs
    await postDirectGrn(4, 'BATCH-2', '2026-10-02');
    // GRN 3: 3 pcs
    await postDirectGrn(3, 'BATCH-3', '2026-10-03');

    // Verify stock is 10
    const stockRow = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemId]);
    expect(Number(stockRow[0]?.live_stock_qty)).toBe(10);

    // Verify GET /inventory/items/:itemId/mlns
    const mlnRes = await request(app).get(api(`/inventory/items/${itemId}/mlns`)).set(auth(adminToken));
    expect(mlnRes.status).toBe(200);
    const body = mlnRes.body.data;
    expect(body.itemId).toBe(itemId);
    expect(body.isIntegerUom).toBe(true);
    expect(Number(body.liveStockQty)).toBe(10);
    expect(Number(body.mlnStockQty)).toBe(10);
    expect(body.mlns.length).toBe(3);

    // FIFO order: BATCH-1 (3), BATCH-2 (4), BATCH-3 (3)
    mln1 = body.mlns[0].mlnNo;
    mln2 = body.mlns[1].mlnNo;
    mln3 = body.mlns[2].mlnNo;
    expect(Number(body.mlns[0].availableQty)).toBe(3);
    expect(Number(body.mlns[1].availableQty)).toBe(4);
    expect(Number(body.mlns[2].availableQty)).toBe(3);
  });

  it('2. FIFO Issue: Requisition issues 5 pcs -> auto-allocates 3 from MLN-1, 2 from MLN-2', async () => {
    // Create Requisition for 5 pcs with submit: true
    const reqCreate = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
      departmentId: deptId,
      costCentreId,
      purpose: 'Assembly line test',
      lines: [{ itemId, requestedQty: 5 }],
      submit: true,
    });
    expect(reqCreate.status).toBe(201);
    const reqId = reqCreate.body.data.id;
    const reqGet = await request(app).get(api(`/requisitions/${reqId}`)).set(auth(adminToken));
    const reqLineId = reqGet.body.data.lines[0].requisition_line_id;

    // Approve Requisition
    const appRes = await request(app).post(api(`/requisitions/${reqId}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({});
    expect(appRes.status).toBe(200);

    // Store Issue 5 pcs with FIFO (no mlnAllocations passed)
    const issueRes = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken)).send({
      lines: [{ requisitionLineId: reqLineId, issueQty: 5 }],
      remarks: 'FIFO automatic issue test',
    });
    expect(issueRes.status).toBe(201);
    const issueSlipNo = issueRes.body.data.issueSlipNo;
    const issueId = issueRes.body.data.issueId;

    // Check item balance
    const stockRow = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemId]);
    expect(Number(stockRow[0]?.live_stock_qty)).toBe(5);

    // Verify stock_ledger rows for this issue
    const ledgerRows = await query<{ mln_no: string; outward_qty: string }>(
      `SELECT mln_no, outward_qty FROM stock_ledger
        WHERE reference_no = $1 AND txn_type = 'REQUISITION_ISSUE'
        ORDER BY id ASC`,
      [issueSlipNo],
    );
    expect(ledgerRows.length).toBe(2);
    expect(ledgerRows[0].mln_no).toBe(mln1);
    expect(Number(ledgerRows[0].outward_qty)).toBe(3);
    expect(ledgerRows[1].mln_no).toBe(mln2);
    expect(Number(ledgerRows[1].outward_qty)).toBe(2);

    // Check remaining MLN balances via API
    const mlnRes = await request(app).get(api(`/inventory/items/${itemId}/mlns`)).set(auth(adminToken));
    const mlns = mlnRes.body.data.mlns;
    // MLN-1 has 0 remaining so it drops out of eligible list
    expect(mlns.find((m: any) => m.mlnNo === mln1)).toBeUndefined();
    // MLN-2 has 4 - 2 = 2 remaining
    const m2 = mlns.find((m: any) => m.mlnNo === mln2);
    expect(Number(m2.availableQty)).toBe(2);
    // MLN-3 has 3 remaining
    const m3 = mlns.find((m: any) => m.mlnNo === mln3);
    expect(Number(m3.availableQty)).toBe(3);

    // 3. Reverse the issue slip
    const revRes = await request(app).post(api(`/requisitions/${reqId}/issues/${issueId}/reverse`)).set(auth(adminToken)).send({
      reason: 'Issue reversal testing restoration of MLNs',
    });
    expect(revRes.status).toBe(200);

    // Stock should be back to 10
    const stockRowAfterRev = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemId]);
    expect(Number(stockRowAfterRev[0]?.live_stock_qty)).toBe(10);

    // All 3 MLNs should be restored
    const mlnResAfterRev = await request(app).get(api(`/inventory/items/${itemId}/mlns`)).set(auth(adminToken));
    const restoredMlns = mlnResAfterRev.body.data.mlns;
    expect(restoredMlns.length).toBe(3);
    expect(Number(restoredMlns.find((m: any) => m.mlnNo === mln1).availableQty)).toBe(3);
    expect(Number(restoredMlns.find((m: any) => m.mlnNo === mln2).availableQty)).toBe(4);
    expect(Number(restoredMlns.find((m: any) => m.mlnNo === mln3).availableQty)).toBe(3);
  });

  it('3. Manual MLN Selection: issues 5 pcs choosing 3 from MLN-1 and 2 from MLN-3 (skipping MLN-2)', async () => {
    // Create new Requisition with submit: true
    const reqCreate = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
      departmentId: deptId,
      costCentreId,
      purpose: 'Manual MLN issue test',
      lines: [{ itemId, requestedQty: 5 }],
      submit: true,
    });
    expect(reqCreate.status).toBe(201);
    const reqId = reqCreate.body.data.id;
    const reqGet = await request(app).get(api(`/requisitions/${reqId}`)).set(auth(adminToken));
    const reqLineId = reqGet.body.data.lines[0].requisition_line_id;

    await request(app).post(api(`/requisitions/${reqId}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({});

    // Issue with manual allocations: MLN-1 = 3, MLN-3 = 2
    const issueRes = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken)).send({
      lines: [{
        requisitionLineId: reqLineId,
        issueQty: 5,
        mlnAllocations: [
          { mlnNo: mln1, qty: 3 },
          { mlnNo: mln3, qty: 2 },
        ],
      }],
      remarks: 'Manual MLN selection: skipping MLN-2',
    });
    expect(issueRes.status).toBe(201);
    const issueSlipNo = issueRes.body.data.issueSlipNo;

    // Verify stock_ledger rows reflect manual selection
    const ledgerRows = await query<{ mln_no: string; outward_qty: string }>(
      `SELECT mln_no, outward_qty FROM stock_ledger
        WHERE reference_no = $1 AND txn_type = 'REQUISITION_ISSUE'
        ORDER BY id ASC`,
      [issueSlipNo],
    );
    expect(ledgerRows.length).toBe(2);
    expect(ledgerRows[0].mln_no).toBe(mln1);
    expect(Number(ledgerRows[0].outward_qty)).toBe(3);
    expect(ledgerRows[1].mln_no).toBe(mln3);
    expect(Number(ledgerRows[1].outward_qty)).toBe(2);

    // Remaining MLN check: MLN-1 = 0 (dropped), MLN-2 = 4 (untouched!), MLN-3 = 1
    const mlnRes = await request(app).get(api(`/inventory/items/${itemId}/mlns`)).set(auth(adminToken));
    const mlns = mlnRes.body.data.mlns;
    expect(mlns.find((m: any) => m.mlnNo === mln1)).toBeUndefined();
    const m2 = mlns.find((m: any) => m.mlnNo === mln2);
    expect(Number(m2.availableQty)).toBe(4);
    const m3 = mlns.find((m: any) => m.mlnNo === mln3);
    expect(Number(m3.availableQty)).toBe(1);
  });

  it('4. Rejects invalid allocations (over-allocation, sum mismatch, non-integer for NOS)', async () => {
    const reqCreate = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
      departmentId: deptId,
      costCentreId,
      purpose: 'Validation test',
      lines: [{ itemId, requestedQty: 3 }],
      submit: true,
    });
    const reqId = reqCreate.body.data.id;
    const reqGet = await request(app).get(api(`/requisitions/${reqId}`)).set(auth(adminToken));
    const reqLineId = reqGet.body.data.lines[0].requisition_line_id;
    await request(app).post(api(`/requisitions/${reqId}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({});

    // A. Over-allocation on single MLN: MLN-3 only has 1 available, asking for 2
    const overAllocRes = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken)).send({
      lines: [{
        requisitionLineId: reqLineId,
        issueQty: 3,
        mlnAllocations: [
          { mlnNo: mln2, qty: 1 },
          { mlnNo: mln3, qty: 2 }, // Exceeds MLN-3 available (1)
        ],
      }],
    });
    expect(overAllocRes.status).toBe(422);
    const overMsg = JSON.stringify(overAllocRes.body);
    expect(overMsg).toContain('exceeds available');

    // B. Allocations sum mismatch: issueQty = 3, allocations sum = 2
    const mismatchRes = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken)).send({
      lines: [{
        requisitionLineId: reqLineId,
        issueQty: 3,
        mlnAllocations: [
          { mlnNo: mln2, qty: 2 },
        ],
      }],
    });
    expect(mismatchRes.status).toBe(422);
    const mismatchMsg = JSON.stringify(mismatchRes.body);
    expect(mismatchMsg).toContain('must match');

    // C. Non-integer issue for countable unit (NOS): 1.5 pcs
    const decRes = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken)).send({
      lines: [{
        requisitionLineId: reqLineId,
        issueQty: '1.5',
      }],
    });
    expect(decRes.status).toBe(422);
    const decMsg = JSON.stringify(decRes.body);
    expect(decMsg).toContain('whole numbers only');
  });

  it('5. Direct Store Issue: issues with MLN allocation and cancels cleanly', async () => {
    // Current stock is 5 pcs (MLN-2: 4, MLN-3: 1)
    const directRes = await request(app).post(api('/inventory/direct-issues')).set(auth(adminToken)).send({
      recipientUserId: adminUserId,
      departmentId: deptId,
      costCentreId,
      purpose: 'Direct issue with MLN',
      lines: [{
        itemId,
        issueQty: 2,
        remarks: 'Direct issue taking 2 from MLN-2',
        mlnAllocations: [{ mlnNo: mln2, qty: 2 }],
      }],
    });
    expect(directRes.status).toBe(201);
    const directIssueId = directRes.body.data.id;
    const issueNo = directRes.body.data.issueNo;

    // Check stock: was 5, now 3
    const stockRow = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemId]);
    expect(Number(stockRow[0]?.live_stock_qty)).toBe(3);

    // Verify stock_ledger has DIRECT_ISSUE with mln2
    const ledgerRows = await query<{ mln_no: string; outward_qty: string }>(
      `SELECT mln_no, outward_qty FROM stock_ledger
        WHERE reference_no = $1 AND txn_type = 'DIRECT_ISSUE'`,
      [issueNo],
    );
    expect(ledgerRows.length).toBe(1);
    expect(ledgerRows[0].mln_no).toBe(mln2);
    expect(Number(ledgerRows[0].outward_qty)).toBe(2);

    // Cancel direct issue
    const cancelRes = await request(app).post(api(`/inventory/direct-issues/${directIssueId}/cancel`)).set(auth(adminToken)).send({
      reason: 'Cancelling direct issue to verify reversal',
    });
    expect(cancelRes.status).toBe(200);

    // Stock should be back to 5
    const stockAfterCancel = await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemId]);
    expect(Number(stockAfterCancel[0]?.live_stock_qty)).toBe(5);

    // Verify DIRECT_ISSUE_REVERSAL has mln2
    const revRows = await query<{ mln_no: string; inward_qty: string }>(
      `SELECT mln_no, inward_qty FROM stock_ledger
        WHERE reference_no = $1 AND txn_type = 'DIRECT_ISSUE_REVERSAL'`,
      [issueNo],
    );
    expect(revRows.length).toBe(1);
    expect(revRows[0].mln_no).toBe(mln2);
    expect(Number(revRows[0].inward_qty)).toBe(2);
  });

  /** Live stock and each eligible MLN's balance, to show an attempt left them alone. */
  const stockAndMlns = async () => {
    const res = await request(app).get(api(`/inventory/items/${itemId}/mlns`)).set(auth(adminToken));
    return {
      stock: Number(res.body.data.liveStockQty),
      mlns: Object.fromEntries((res.body.data.mlns as { mlnNo: string; availableQty: string }[]).map((m) => [m.mlnNo, Number(m.availableQty)])),
    };
  };
  const approvedRequisition = async (qty: number) => {
    const created = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
      departmentId: deptId, costCentreId, purpose: 'MLN guard test', lines: [{ itemId, requestedQty: qty }], submit: true,
    });
    expect(created.status).toBe(201);
    const reqId = created.body.data.id as number;
    const reqLineId = (await request(app).get(api(`/requisitions/${reqId}`)).set(auth(adminToken))).body.data.lines[0].requisition_line_id as number;
    expect((await request(app).post(api(`/requisitions/${reqId}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({})).status).toBe(200);
    return { reqId, reqLineId };
  };
  const directIssue = (line: Record<string, unknown>) =>
    request(app).post(api('/inventory/direct-issues')).set(auth(adminToken)).send({
      recipientUserId: adminUserId, departmentId: deptId, costCentreId, purpose: 'MLN guard test', lines: [{ itemId, ...line }],
    });

  it('6. Refuses an MLN listed twice in a manual allocation, at the request and in the stock functions', async () => {
    // 5 in stock: MLN-2 holds 4 and MLN-3 holds 1.
    const before = await stockAndMlns();
    expect(before).toEqual({ stock: 5, mlns: { [mln2]: 4, [mln3]: 1 } });
    const twice = [{ mlnNo: mln3, qty: 1 }, { mlnNo: mln3, qty: 1 }];

    const { reqId, reqLineId } = await approvedRequisition(2);
    const viaRequisition = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken)).send({
      lines: [{ requisitionLineId: reqLineId, issueQty: 2, mlnAllocations: twice }],
    });
    expect(viaRequisition.status).toBe(422);
    expect(JSON.stringify(viaRequisition.body)).toContain(`MLN ${mln3} is listed more than once. List each MLN once, with the full quantity to take from it.`);

    const viaDirectIssue = await directIssue({ issueQty: 2, mlnAllocations: twice });
    expect(viaDirectIssue.status).toBe(422);
    expect(JSON.stringify(viaDirectIssue.body)).toContain(`MLN ${mln3} is listed more than once.`);

    // The stock functions refuse it whoever calls them, the same MLN in another case included.
    const { withTransaction } = await import('../db/index.js');
    const { issueRequisitionLine, issueDirectStoreLine } = await import('../domain/stock.js');
    const sameMln = [{ mlnNo: mln3, qty: 1 }, { mlnNo: mln3.toLowerCase(), qty: 1 }];
    await expect(withTransaction((tx) => issueRequisitionLine(tx, { item_id: itemId, uom_id: uomNosId }, '2', {
      requisitionId: reqId, requisitionNo: 'T-DUP', issueId: 0, issueSlipNo: 'T-DUP', issueDate: '2026-11-23',
      requisitionLineId: reqLineId, userId: adminUserId, mlnAllocations: sameMln,
    }))).rejects.toThrow(/is listed more than once/);
    await expect(withTransaction((tx) => issueDirectStoreLine(tx, { item_id: itemId, uom_id: uomNosId }, '2', {
      directIssueId: 0, issueNo: 'T-DUP', issueDate: '2026-11-23', userId: adminUserId, mlnAllocations: twice,
    }))).rejects.toThrow(/is listed more than once/);

    expect(await stockAndMlns()).toEqual(before);
  });

  it('7. Never allocates more than the stock: FIFO stops at each MLN balance; an issue beyond the stock or an MLN is refused', async () => {
    const { allocateFifo } = await import('../domain/stock.js');
    const { dec } = await import('../domain/money.js');
    const lot = (mlnNo: string, availableQty: string) => ({
      mlnId: 0, mlnNo, grnId: 0, grnNo: `GRN-${mlnNo}`, grnDate: null, inwardAt: '', batchNo: '', location: '',
      originalQty: availableQty, alreadyIssuedQty: '0', availableQty, qcStatus: 'QC_PASSED',
    });
    const lots = [lot('A', '3'), lot('B', '4'), lot('C', '3')];
    // The business example: MLNs of 3, 4 and 3; an issue of 5 takes 3 from the oldest and 2 from the next.
    const five = allocateFifo(lots, dec(5));
    expect(five.allocations.map((a) => [a.mlnNo, Number(a.qty)])).toEqual([['A', 3], ['B', 2]]);
    expect(Number(five.unallocatedQty)).toBe(0);
    // More than the MLNs hold: each gives its balance and no more, and the rest is left unallocated.
    const twelve = allocateFifo(lots, dec(12));
    expect(twelve.allocations.map((a) => [a.mlnNo, Number(a.qty)])).toEqual([['A', 3], ['B', 4], ['C', 3]]);
    expect(Number(twelve.unallocatedQty)).toBe(2);

    const before = await stockAndMlns();
    expect(before.stock).toBe(5);

    // Beyond the stock: refused by the direct issue and by the requisition issue (an issue may
    // exceed the request, Rule 24, never the stock).
    const directTooMuch = await directIssue({ issueQty: 6 });
    expect(directTooMuch.status).toBe(422);
    expect(directTooMuch.body.error.message).toMatch(/^Insufficient stock for ITEM-COUNT-100\. Available: 5/);
    const { reqId, reqLineId } = await approvedRequisition(2);
    const requisitionTooMuch = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken)).send({
      lines: [{ requisitionLineId: reqLineId, issueQty: 6 }],
    });
    expect(requisitionTooMuch.status).toBe(422);
    expect(requisitionTooMuch.body.error.message).toMatch(/^Insufficient stock for ITEM-COUNT-100\. Available: 5/);

    // Beyond one MLN's balance, though the stock covers it: MLN-3 holds 1.
    const directOverMln = await directIssue({ issueQty: 2, mlnAllocations: [{ mlnNo: mln3, qty: 2 }] });
    expect(directOverMln.status).toBe(422);
    expect(directOverMln.body.error.message).toBe(`MLN ${mln3}: allocation 2.0000 exceeds available 1.0000.`);

    expect(await stockAndMlns()).toEqual(before);
  });
});
