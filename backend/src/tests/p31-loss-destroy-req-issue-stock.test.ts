/**
 * End-to-End Integration Tests:
 * 1) Inventory -> Loss & Destroy Direct Scrap (post-GRN, no QC/consumption, before/after stock,
 *    insufficient stock blocked, Draft -> untouched, Cancel -> reverses stock, Sheet sync idempotency)
 * 2) Requisition -> Issue subtab (only actual issued txns, partial + multi-trip, excludes drafts/pending/approved/cancelled, export XLSX/CSV)
 * 3) Requisition Quantity <= Available Live Stock validation (item-wise multi-line, reserved stock,
 *    revalidation on approve & issue, concurrency-safe lock preventing double allocation, no negative stock)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let query: typeof import('../db/index.js')['query'];
let queryOne: typeof import('../db/index.js')['queryOne'];
let closeDb: () => Promise<void>;

let adminToken = '';
let requesterToken = '';
let hodToken = '';
let storeToken = '';
let deptId = 0;
let costCentreId = 0;
let uomId = 0;
let supplierId = 0;
let itemA = 0; // Live Stock 100 PCS initially
let itemB = 0; // Live Stock 50 PCS initially
let itemC = 0; // Scrap & Requisition concurrency test item

const auth = (t = adminToken) => ({ Authorization: `Bearer ${t}` });
const parseBinary = (res: any, cb: (e: Error | null, d: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

async function receiveGrnStock(itemId: number, qtyStr: string): Promise<number> {
  const r = await request(app).post('/api/v1/grn').set(auth(adminToken)).send({
    mode: 'DIRECT',
    supplierId,
    post: true,
    lines: [{ itemId, grnQty: qtyStr, rate: '25' }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return Number(r.body.data.id);
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const dbMod = await import('../db/index.js');
  const { createApp } = await import('../app.js');

  ensureStorageDirs();
  const db = await getDatabase();
  closeDb = closeDatabase;
  query = dbMod.query;
  queryOne = dbMod.queryOne;

  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();

  app = createApp();
  adminToken = await signIn('10221', ['Admin@12345', 'Zolex@2026!Admin', 'Admin@2026!', 'admin123']);

  const uom = await queryOne<{ id: number }>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1");
  uomId = Number(uom!.id);

  const deptRes = await request(app).post('/api/v1/lookups/DEPARTMENT').set(auth(adminToken)).send({
    name: 'P31 Assembly',
    code: 'P31A',
  });
  deptId = Number(deptRes.body.data.id);

  const ccRes = await request(app).post('/api/v1/lookups/COST_CENTRE').set(auth(adminToken)).send({
    name: 'P31 CC',
    code: 'P31CC',
  });
  costCentreId = Number(ccRes.body.data.id);

  const supRes = await request(app).post('/api/v1/suppliers').set(auth(adminToken)).send({
    supplierCode: 'SUP-P31',
    supplierName: 'P31 Industrial Supplies',
    gstin: '27AABCU9603R1ZM',
    stateCode: '27',
    stateName: 'Maharashtra',
  });
  supplierId = Number(supRes.body.data.id);

  const roles = await request(app).get('/api/v1/roles').set(auth(adminToken));
  const empRole = roles.body.data.find((r: any) => r.code === 'EMPLOYEE').id;
  const hodRole = empRole;
  const storeRole = roles.body.data.find((r: any) => r.code === 'STORE_USER').id;

  const mkUser = async (employeeId: string, employeeName: string, roleId: number) => {
    const u = await request(app).post('/api/v1/users').set(auth(adminToken)).send({
      employeeId,
      employeeName,
      designation: employeeName,
      departmentId: deptId,
      password: 'UserPass@2026!',
      roleIds: [roleId],
      mustChangePassword: false,
    });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    return Number(u.body.data.id);
  };

  await mkUser('P31-EMP', 'P31 Requester', empRole);
  const hodUserId = await mkUser('P31-HOD', 'P31 HOD', hodRole);
  await mkUser('P31-STR', 'P31 Store', storeRole);

  await request(app).put(`/api/v1/requisitions/departments/${deptId}/hod`).set(auth(adminToken)).send({ hodUserId });

  requesterToken = await signIn('P31-EMP', ['UserPass@2026!']);
  hodToken = await signIn('P31-HOD', ['UserPass@2026!']);
  storeToken = await signIn('P31-STR', ['UserPass@2026!']);

  const mkItem = async (code: string, name: string) => {
    const r = await queryOne<{ id: number }>(
      `INSERT INTO items (item_code, item_name, item_description, item_specification, uom_id)
       VALUES ($1, $2, $2, 'Spec for ' || $1, $3) RETURNING id`,
      [code, name, uomId],
    );
    return Number(r!.id);
  };
  itemA = await mkItem('P31-ITEM-A', 'P31 Bearing');
  itemB = await mkItem('P31-ITEM-B', 'P31 Valve');
  itemC = await mkItem('P31-ITEM-C', 'P31 Sensor');

  await receiveGrnStock(itemA, '100');
  await receiveGrnStock(itemB, '50');
  await receiveGrnStock(itemC, '40');
}, 180_000);

afterAll(async () => {
  const { setLossDestroySheetsClientForTests } = await import('../modules/loss-destruction/sheet-sync.js');
  setLossDestroySheetsClientForTests(null);
  await closeDb?.();
});

describe('1 & 4. Inventory -> Loss & Destroy Direct Scrap & Google Sheet Sync', () => {
  it('directly scraps post-GRN stock, records LOSS_DESTRUCTION ledger (not consumption), leaves GRN intact, blocks excess, and syncs idempotently to Loss & Destroy sheet tab', async () => {
    const {
      setLossDestroySheetsClientForTests,
      runLossDestroySheetSyncOnce,
      LOSS_DESTROY_TAB,
      LOSS_DESTROY_HEADERS,
    } = await import('../modules/loss-destruction/sheet-sync.js');

    // Mock Google Sheet storage preserving pre-existing tab
    const sheetStore = new Map<string, string[][]>([
      ['Item Master', [['Header A']]],
    ]);
    let tabCreateCount = 0;
    setLossDestroySheetsClientForTests({
      async ensureTab(_id, tabTitle) {
        if (!sheetStore.has(tabTitle)) {
          sheetStore.set(tabTitle, []);
          tabCreateCount++;
          return { created: true, rowCount: 1000 };
        }
        return { created: false, rowCount: 1000 };
      },
      async getRange(_id, range) {
        const match = range.match(/^'([^']+)'!/);
        const tab = match ? match[1]! : LOSS_DESTROY_TAB;
        return sheetStore.get(tab) ?? [];
      },
      async batchUpdate(_id, updates) {
        for (const u of updates) {
          const match = u.range.match(/^'([^']+)'!A(\d+):/);
          const tab = match ? match[1]! : LOSS_DESTROY_TAB;
          const rowIdx = Number(match?.[2] ?? 1) - 1;
          const rows = sheetStore.get(tab) ?? [];
          while (rows.length <= rowIdx) rows.push([]);
          rows[rowIdx] = u.values[0]!;
          sheetStore.set(tab, rows);
        }
      },
    });
    process.env.LOSS_DESTROY_SPREADSHEET_ID = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';

    // Excess scrap blocked (> 40 stock)
    const overScrap = await request(app).post('/api/v1/loss-destruction').set(auth(storeToken)).send({
      entryDate: '2026-12-16',
      reason: 'Obsolete / Old Material',
      completeNow: true,
      lines: [{ itemId: itemC, qty: 45 }],
    });
    expect(overScrap.status).toBe(422);

    // Draft entry leaves stock untouched and does NOT sync to Google Sheet
    const draftRes = await request(app).post('/api/v1/loss-destruction').set(auth(storeToken)).send({
      entryDate: '2026-12-16',
      reason: 'Excess Stock',
      remarks: 'Draft check',
      completeNow: false,
      status: 'DRAFT',
      lines: [{ itemId: itemC, qty: 5 }],
    });
    expect(draftRes.status, JSON.stringify(draftRes.body)).toBe(201);
    expect(draftRes.body.data.status).toBe('DRAFT');
    expect(draftRes.body.data.stock_deducted).toBe(false);
    const cStockAfterDraft = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemC]);
    expect(Number(cStockAfterDraft!.live_stock_qty)).toBe(40);

    // Direct completed scrap: 15 of 40 -> balance 25
    const directRes = await request(app).post('/api/v1/loss-destruction').set(auth(storeToken)).send({
      entryDate: '2026-12-16',
      reason: 'Obsolete / Old Material',
      remarks: 'Direct scrap after GRN',
      completeNow: true,
      lines: [{ itemId: itemC, qty: 15 }],
    });
    expect(directRes.status, JSON.stringify(directRes.body)).toBe(201);
    expect(directRes.body.data.status).toBe('COMPLETED');
    expect(directRes.body.data.stock_deducted).toBe(true);
    expect(Number(directRes.body.data.lines[0].before_stock_qty)).toBe(40);
    expect(Number(directRes.body.data.lines[0].balance_after_qty)).toBe(25);

    const cStockAfterScrap = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemC]);
    expect(Number(cStockAfterScrap!.live_stock_qty)).toBe(25);

    // Verify duplicate posting is blocked
    const dupComplete = await request(app).post(`/api/v1/loss-destruction/${directRes.body.data.id}/complete`).set(auth(storeToken)).send({});
    expect(dupComplete.status).toBe(422);

    // Verify stock ledger recorded LOSS_DESTRUCTION (no QC record, no REQUISITION_ISSUE / DIRECT_ISSUE, GRN intact)
    const ledger = await query<{ txn_type: string; outward_qty: string }>(
      "SELECT txn_type, outward_qty FROM stock_ledger WHERE reference_no = $1",
      [directRes.body.data.loss_no],
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.txn_type).toBe('LOSS_DESTRUCTION');
    expect(Number(ledger[0]!.outward_qty)).toBe(15);

    const qcCnt = await queryOne<{ n: string }>('SELECT COUNT(*)::int AS n FROM qc_inspections WHERE item_id = $1', [itemC]);
    expect(Number(qcCnt!.n)).toBe(0);

    // Sync to Google Sheet ('Loss & Destroy' tab) twice to prove idempotency & no duplicates
    const sync1 = await runLossDestroySheetSyncOnce();
    expect(sync1.tabCreated).toBe(true);
    expect(sync1.syncedCount).toBe(1);
    expect(tabCreateCount).toBe(1);

    const sheetRows = sheetStore.get(LOSS_DESTROY_TAB)!;
    expect(sheetRows[0]).toEqual([...LOSS_DESTROY_HEADERS]);
    expect(sheetRows).toHaveLength(2); // Header + 1 completed entry (DRAFT never included!)
    expect(sheetRows[1]![1]).toBe(directRes.body.data.loss_no);
    expect(sheetRows[1]![8]).toBe('40');
    expect(sheetRows[1]![9]).toBe('15');
    expect(sheetRows[1]![10]).toBe('25');
    expect(sheetRows[1]![11]).toBe('Obsolete / Old Material');
    expect(sheetRows[1]![15]).toBe('Completed');

    const sync2 = await runLossDestroySheetSyncOnce({ forceAll: true });
    expect(sync2.tabCreated).toBe(false);
    expect(sheetStore.get(LOSS_DESTROY_TAB)!).toHaveLength(2); // Zero duplicate rows!
    expect(sheetStore.get('Item Master')).toEqual([['Header A']]); // Pre-existing tabs untouched!

    // Cancel Draft never changes stock
    const cancelDraft = await request(app).post(`/api/v1/loss-destruction/${draftRes.body.data.id}/cancel`).set(auth(storeToken)).send({ reason: 'Not needed' });
    expect(cancelDraft.status).toBe(200);
    expect(cancelDraft.body.data.status).toBe('CANCELLED');
    const cAfterCancelDraft = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemC]);
    expect(Number(cAfterCancelDraft!.live_stock_qty)).toBe(25);

    // Cancel Completed reverses stock back (25 -> 40)
    const cancelCompleted = await request(app).post(`/api/v1/loss-destruction/${directRes.body.data.id}/cancel`).set(auth(adminToken)).send({ reason: 'Recovered' });
    expect(cancelCompleted.status).toBe(200);
    const cAfterReverse = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemC]);
    expect(Number(cAfterReverse!.live_stock_qty)).toBe(40);
    delete process.env.LOSS_DESTROY_SPREADSHEET_ID;
  });
});

describe('2 & 3. Requisition Live Stock Cap Validation & Issue Subtab', () => {
  it('blocks requisition when Requested Qty > Available Live Stock (single, multi-line same item, and concurrent requests), allows <= Available, and shows ONLY actually issued items in Issue subtab', async () => {
    // Live Stock of itemA = 100
    // Block 120 > 100
    const tooMuch = await request(app).post('/api/v1/requisitions').set(auth(requesterToken)).send({
      costCentreId,
      submit: true,
      lines: [{ itemId: itemA, requestedQty: 120 }],
    });
    expect(tooMuch.status).toBe(422);
    expect(JSON.stringify(tooMuch.body)).toMatch(/exceeds available Live Stock/i);

    // Block multi-line split of same item totaling 110 > 100
    const splitExceed = await request(app).post('/api/v1/requisitions').set(auth(requesterToken)).send({
      costCentreId,
      submit: true,
      lines: [{ itemId: itemA, requestedQty: 60 }, { itemId: itemA, requestedQty: 50 }],
    });
    expect(splitExceed.status).toBe(422);

    // Create 80 <= 100 submitted + also create 1 unissued draft (10) & 1 pending approval (5) for comparison
    const draftReq = await request(app).post('/api/v1/requisitions').set(auth(requesterToken)).send({
      costCentreId,
      submit: false,
      lines: [{ itemId: itemB, requestedQty: 10 }],
    });
    expect(draftReq.status).toBe(201);

    const req80 = await request(app).post('/api/v1/requisitions').set(auth(requesterToken)).send({
      costCentreId,
      submit: true,
      lines: [{ itemId: itemA, requestedQty: 80 }],
    });
    expect(req80.status, JSON.stringify(req80.body)).toBe(201);
    const req80Id = Number(req80.body.data.id);

    // Now remaining available for itemA = 100 - 80 = 20. Simultaneous 15 + 15 requests -> only 1 succeeds!
    const [conc1, conc2] = await Promise.all([
      request(app).post('/api/v1/requisitions').set(auth(requesterToken)).send({
        costCentreId, submit: true, lines: [{ itemId: itemA, requestedQty: 15 }],
      }),
      request(app).post('/api/v1/requisitions').set(auth(requesterToken)).send({
        costCentreId, submit: true, lines: [{ itemId: itemA, requestedQty: 15 }],
      }),
    ]);
    expect([conc1.status, conc2.status].sort()).toEqual([201, 422]);

    // Clean up winning concurrent req so itemA has 80 allocated, 20 available
    const winnerId = conc1.status === 201 ? conc1.body.data.id : conc2.body.data.id;
    await request(app).post(`/api/v1/requisitions/${winnerId}/cancel`).set(auth(requesterToken)).send({ reason: 'cleanup' });

    // Approve req80 (still <= 100 -> OK)
    const appr = await request(app).post(`/api/v1/requisitions/${req80Id}/approve`).set(auth(hodToken)).send({});
    expect(appr.status, JSON.stringify(appr.body)).toBe(200);

    // Before Store Issues anything: Requisition -> Issue subtab MUST NOT list req80 or draftReq!
    const beforeIssueTab = await request(app).get('/api/v1/requisitions/issued-items').set(auth(storeToken));
    expect(beforeIssueTab.status).toBe(200);
    expect(beforeIssueTab.body.data).toHaveLength(0);

    // Fetch lineId of req80 and make 2 trips (Trip 1: 30, Trip 2: 50)
    const detail = await request(app).get(`/api/v1/requisitions/${req80Id}`).set(auth(storeToken));
    const lineId = Number(detail.body.data.lines[0].requisition_line_id);

    const trip1 = await request(app).post(`/api/v1/requisitions/${req80Id}/issue`).set(auth(storeToken)).send({
      lines: [{ requisitionLineId: lineId, issueQty: '30', expectedIssuedQty: '0' }],
    });
    expect(trip1.status, JSON.stringify(trip1.body)).toBe(201);

    const afterTrip1 = await request(app).get('/api/v1/requisitions/issued-items').set(auth(storeToken));
    expect(afterTrip1.body.data).toHaveLength(1);
    expect(afterTrip1.body.data[0]).toMatchObject({
      requisition_no: detail.body.data.requisition_no,
      item_code: 'P31-ITEM-A',
      status: 'Partially Issued',
    });
    expect(Number(afterTrip1.body.data[0].actual_issued_qty)).toBe(30);
    expect(Number(afterTrip1.body.data[0].pending_issue_qty)).toBe(50);

    const trip2 = await request(app).post(`/api/v1/requisitions/${req80Id}/issue`).set(auth(storeToken)).send({
      lines: [{ requisitionLineId: lineId, issueQty: '50', expectedIssuedQty: '30.0000' }],
    });
    expect(trip2.status, JSON.stringify(trip2.body)).toBe(201);

    const afterTrip2 = await request(app).get('/api/v1/requisitions/issued-items').set(auth(storeToken));
    expect(afterTrip2.body.data).toHaveLength(2); // 2 separate trips preserved
    expect(afterTrip2.body.data.every((r: any) => r.status === 'Completed')).toBe(true);
    expect(afterTrip2.body.data.every((r: any) => Number(r.live_stock_qty) === 20)).toBe(true);

    // XLSX & CSV export work with exact matching rows
    const xlsxRes = await request(app)
      .get('/api/v1/requisitions/issued-items/export?format=xlsx')
      .set(auth(storeToken))
      .buffer(true)
      .parse(parseBinary);
    expect(xlsxRes.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRes.body as Buffer);
    expect(wb.worksheets[0]!.rowCount).toBeGreaterThanOrEqual(6);

    const csvRes = await request(app).get('/api/v1/requisitions/issued-items/export?format=csv').set(auth(storeToken));
    expect(csvRes.status).toBe(200);
    expect(csvRes.text).toContain('P31-ITEM-A');
    expect(csvRes.text).toContain(detail.body.data.requisition_no);
  });
});
