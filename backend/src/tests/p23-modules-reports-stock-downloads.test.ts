import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let query: <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let queryOne: <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T | null>;
let closeDb: () => Promise<void>;
let adminToken = '';

let supplierId = 0;
let uomId = 0;
let deptId = 0;
let ccId = 0;
let indentTypeId = 0;
const itemIds: number[] = [];

const auth = (t = adminToken) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

function parseBinary(res: any, cb: (err: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');

  ensureStorageDirs();
  const conn = await db.getDatabase();
  closeDb = db.closeDatabase;
  query = db.query;
  queryOne = db.queryOne;

  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();

  app = createApp();
  const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  expect(login.status).toBe(200);
  adminToken = login.body.data.accessToken as string;

  await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);

  const ensureLookup = async (category: string, code: string, name: string) => {
    const existing = await queryOne<{ id: number }>(
      'SELECT id FROM lookups WHERE category = $1 AND is_active = TRUE ORDER BY id LIMIT 1',
      [category],
    );
    if (existing) return existing.id;
    const inserted = await queryOne<{ id: number }>(
      `INSERT INTO lookups (category, code, name, is_active) VALUES ($1, $2, $3, TRUE) RETURNING id`,
      [category, code, name],
    );
    return inserted!.id;
  };
  uomId = await ensureLookup('UOM', 'NOS', 'NOS');
  deptId = await ensureLookup('DEPARTMENT', 'P23-DEPT', 'P23 Test Store');
  ccId = await ensureLookup('COST_CENTRE', 'P23-CC', 'P23 General Cost Centre');
  indentTypeId = await ensureLookup('INDENT_TYPE', 'RM', 'Raw Material');

  const sup = await request(app).post(api('/suppliers')).set(auth()).send({
    supplierName: 'P23 Test Vendor Ltd', gstNo: '24AAAAA0000A1Z5',
  });
  expect(sup.status).toBe(201);
  supplierId = sup.body.data.id;

  for (let i = 1; i <= 3; i += 1) {
    const itm = await request(app).post(api('/items')).set(auth()).send({
      itemCode: `P23-ITM-0${i}`,
      itemName: `P23 Named Material ${i}`,
      itemDescription: `P23 Detailed Material ${i}`,
      itemSpecification: `Multi-line specification text for P23 Material ${i}\nTolerance +/- 0.05mm`,
      uomId,
      indentTypeId,
      standardRate: String(100 * i),
      gstRate: '18',
    });
    expect(itm.status, JSON.stringify(itm.body)).toBe(201);
    itemIds.push(itm.body.data.id);
  }
}, 240_000);

afterAll(async () => {
  await closeDb?.();
});

describe('P23: New Modules (NRGP, Rack Management, Loss & Destruction), Reports, Live Stock & Item-wise Exports', () => {
  it('PO & Indent exports produce one separate row per item with Item Name, Rate, Live Stock and valid XLSX structure', async () => {
    const ind = await request(app).post(api('/indents')).set(auth()).send({
      indentDate: '2026-12-01',
      requiredByDate: '2026-12-20',
      departmentId: deptId,
      costCentreId: ccId,
      indentTypeId,
      submit: true,
      lines: itemIds.map((itemId, idx) => ({ itemId, indentQty: String((idx + 1) * 10), uomId })),
    });
    expect(ind.status, JSON.stringify(ind.body)).toBe(201);
    const indentNo = ind.body.data.indent_no as string;

    // Put stock into item 1 via direct GRN so Live Stock is non-zero across PO views
    const grnStock = await request(app).post(api('/grn')).set(auth()).send({
      grnDate: '2026-12-02',
      supplierId,
      mode: 'DIRECT',
      post: true,
      lines: [{ itemId: itemIds[0], grnQty: '25', rate: '110' }],
    });
    expect(grnStock.status, JSON.stringify(grnStock.body)).toBe(201);

    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      poDate: '2026-12-03',
      deliveryDate: '2026-12-25',
      supplierId,
      indentTypeId,
      issue: true,
      lines: [
        { itemId: itemIds[0], poQty: '10', uomId, rate: '125', discountPct: '0', gstPct: '18', sources: [] },
        { itemId: itemIds[1], poQty: '20', uomId, rate: '250', discountPct: '10', gstPct: '18', sources: [] },
        { itemId: itemIds[2], poQty: '30', uomId, rate: '375', discountPct: '0', gstPct: '18', sources: [] },
      ],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const poId = po.body.data.id as number;
    const poNo = po.body.data.po_no as string;

    // Live stock visible on PO list (All PO, Pending to be Received) and PO detail
    const poList = await request(app).get(api(`/purchase-orders?view=unreceived&docNo=${encodeURIComponent(poNo)}`)).set(auth());
    expect(poList.status).toBe(200);
    expect(poList.body.data).toHaveLength(1);
    expect(Number(poList.body.data[0].live_stock_qty)).toBeGreaterThanOrEqual(25);
    expect(String(poList.body.data[0].live_stock_summary)).toContain('25');

    const poDetail = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth());
    expect(poDetail.status).toBe(200);
    expect(Number(poDetail.body.data.lines[0].live_stock_qty)).toBe(25);

    // PO Report (po-register) includes Item Name and approved Item Rate
    const poReg = await request(app).get(api(`/reports/po-register?search=${encodeURIComponent(poNo)}`)).set(auth());
    expect(poReg.status, JSON.stringify(poReg.body)).toBe(200);
    expect(poReg.body.data).toHaveLength(3);
    const regLine2 = (poReg.body.data as any[]).find((r) => r.item_code === 'P23-ITM-02');
    expect(regLine2).toBeDefined();
    expect(regLine2.item_name).toBe('P23 Named Material 2');
    expect(Number(regLine2.item_rate)).toBe(225); // 250 with 10% discount

    // Item-wise PO XLSX export: 3 separate item rows + proper download reliability headers
    const poExport = await request(app)
      .get(api(`/io/export/purchase-orders?format=xlsx&docNo=${encodeURIComponent(poNo)}`))
      .set(auth())
      .buffer(true).parse(parseBinary);
    expect(poExport.status).toBe(200);
    expect(poExport.headers['cache-control']).toBe('no-store');
    expect(poExport.headers['x-content-type-options']).toBe('nosniff');
    expect(Number(poExport.headers['content-length'])).toBeGreaterThan(0);

    const poWb = new ExcelJS.Workbook();
    await poWb.xlsx.load(poExport.body as Buffer);
    const poWs = poWb.worksheets[0]!;
    const poHeaders = poWs.getRow(6).values as unknown[];
    expect(poHeaders).toContain('Item Code');
    expect(poHeaders).toContain('Item Name');
    expect(poHeaders).toContain('Live Stock');
    const codeColIdx = poHeaders.indexOf('Item Code');
    const exportedCodes = [7, 8, 9].map((r) => poWs.getRow(r).getCell(codeColIdx).value);
    expect(exportedCodes).toEqual(['P23-ITM-01', 'P23-ITM-02', 'P23-ITM-03']);

    // Item-wise Indent XLSX export: 3 separate item rows with Live Stock & Pending GRN
    const indExport = await request(app)
      .get(api(`/io/export/indents?format=xlsx&docNo=${encodeURIComponent(indentNo)}`))
      .set(auth())
      .buffer(true).parse(parseBinary);
    expect(indExport.status).toBe(200);
    const indWb = new ExcelJS.Workbook();
    await indWb.xlsx.load(indExport.body as Buffer);
    const indWs = indWb.worksheets[0]!;
    const indHeaders = indWs.getRow(6).values as unknown[];
    expect(indHeaders).toContain('Live Stock');
    expect(indHeaders).toContain('Pending GRN');
    const indCodeCol = indHeaders.indexOf('Item Code');
    expect([7, 8, 9].map((r) => indWs.getRow(r).getCell(indCodeCol).value)).toEqual(['P23-ITM-01', 'P23-ITM-02', 'P23-ITM-03']);
  });

  it('Rack Management prevents duplicates, searches by item, syncs with stock transactions, and transfers cleanly', async () => {
    const r1 = await request(app).post(api('/racks')).set(auth()).send({
      rackCode: 'P23-R1', rackName: 'Main Bay Rack 1', location: 'Store Floor A', zone: 'RM',
    });
    expect(r1.status).toBe(201);
    const r2 = await request(app).post(api('/racks')).set(auth()).send({
      rackCode: 'P23-R2', rackName: 'Main Bay Rack 2', location: 'Store Floor B', zone: 'RM',
    });
    expect(r2.status).toBe(201);

    const alloc = await request(app).post(api('/racks/allocate')).set(auth()).send({
      rackId: r1.body.data.id, itemId: itemIds[0], allocatedQty: 25, isPrimary: true, notes: 'Shelf B2',
    });
    expect(alloc.status).toBe(201);

    // Duplicate item-rack allocation must be blocked
    const dup = await request(app).post(api('/racks/allocate')).set(auth()).send({
      rackId: r1.body.data.id, itemId: itemIds[0], allocatedQty: 5,
    });
    expect(dup.status).toBe(409);

    // Item search locates exact rack
    const lookup = await request(app).get(api('/racks/allocations?search=P23-ITM-01')).set(auth());
    expect(lookup.status).toBe(200);
    expect(lookup.body.data[0].rack_code).toBe('P23-R1');

    // Transfer 5 units from R1 to R2
    const xfer = await request(app).post(api('/racks/transfer')).set(auth()).send({
      fromRackId: r1.body.data.id, toRackId: r2.body.data.id, itemId: itemIds[0], qty: 5, notes: 'Rebalance',
    });
    expect(xfer.status).toBe(200);
    expect(Number(xfer.body.data.fromBalance)).toBe(20);
    expect(Number(xfer.body.data.toBalance)).toBe(5);

    const rackExport = await request(app).get(api('/racks/export')).set(auth()).buffer(true).parse(parseBinary);
    expect(rackExport.status).toBe(200);
    const rWb = new ExcelJS.Workbook();
    await rWb.xlsx.load(rackExport.body as Buffer);
    expect(rWb.worksheets[0]!.rowCount).toBeGreaterThanOrEqual(7);
  });

  it('Loss & Destruction deducts stock ONLY after approval (never on creation or rejection)', async () => {
    const before = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemIds[0]]);
    const startStock = Number(before!.live_stock_qty);

    // 1. Create pending loss entry -> stock MUST remain untouched
    const loss1 = await request(app).post(api('/loss-destruction')).set(auth()).send({
      entryDate: '2026-12-04',
      lossType: 'DAMAGED',
      departmentId: deptId,
      responsiblePerson: 'Store Operator',
      reason: 'Water seepage in storage bay',
      lines: [{ itemId: itemIds[0], qty: 3, estimatedValue: 330, reason: 'Damaged cartons' }],
    });
    expect(loss1.status, JSON.stringify(loss1.body)).toBe(201);
    expect(loss1.body.data.status).toBe('PENDING_APPROVAL');
    expect(loss1.body.data.stock_deducted).toBe(false);

    const afterCreate = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemIds[0]]);
    expect(Number(afterCreate!.live_stock_qty)).toBe(startStock);

    // 2. Reject -> stock still untouched
    const rej = await request(app).post(api(`/loss-destruction/${loss1.body.data.id}/reject`)).set(auth()).send({ reason: 'Salvageable' });
    expect(rej.status).toBe(200);
    expect(rej.body.data.status).toBe('REJECTED');
    const afterRej = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemIds[0]]);
    expect(Number(afterRej!.live_stock_qty)).toBe(startStock);

    // 3. Create second entry -> Approve -> stock deducts cleanly & ledger updated
    const loss2 = await request(app).post(api('/loss-destruction')).set(auth()).send({
      entryDate: '2026-12-04',
      lossType: 'EXPIRED',
      reason: 'Shelf life expired',
      lines: [{ itemId: itemIds[0], qty: 4, estimatedValue: 440 }],
    });
    expect(loss2.status).toBe(201);

    const appv = await request(app).post(api(`/loss-destruction/${loss2.body.data.id}/approve`)).set(auth()).send({ reason: 'Verified scrap' });
    expect(appv.status, JSON.stringify(appv.body)).toBe(200);
    expect(appv.body.data.status).toBe('APPROVED');
    expect(appv.body.data.stock_deducted).toBe(true);

    const afterAppv = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemIds[0]]);
    expect(Number(afterAppv!.live_stock_qty)).toBe(startStock - 4);

    // Print HTML & XLSX export work
    const html = await request(app).get(api(`/loss-destruction/${loss2.body.data.id}/print-view`)).set(auth());
    expect(html.status).toBe(200);
    expect(html.text).toContain(loss2.body.data.loss_no);
    const lExp = await request(app).get(api('/loss-destruction/export')).set(auth()).buffer(true).parse(parseBinary);
    expect(lExp.status).toBe(200);
    const lWb = new ExcelJS.Workbook();
    await lWb.xlsx.load(lExp.body as Buffer);
    expect(lWb.worksheets[0]!.rowCount).toBeGreaterThanOrEqual(7);
  });

  it('NRGP full workflow: create, approve, issue (deducts stock), print, export, and cancel (reverses stock)', async () => {
    const before = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemIds[0]]);
    const startStock = Number(before!.live_stock_qty);

    const created = await request(app).post(api('/nrgp')).set(auth()).send({
      nrgpDate: '2026-12-05',
      partyName: 'External Scrap Buyer',
      partyContact: '9876543210',
      departmentId: deptId,
      vehicleNo: 'GJ01AB1234',
      reason: 'Sample testing dispatch',
      deductStock: true,
      lines: [{ itemId: itemIds[0], qty: 2, remarks: '2 units outward' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const nrgpId = created.body.data.id as number;
    expect(created.body.data.status).toBe('PENDING_APPROVAL');

    // Approve
    const approved = await request(app).post(api(`/nrgp/${nrgpId}/approve`)).set(auth()).send({ reason: 'OK' });
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe('APPROVED');

    // Issue -> deducts 2 from stock
    const issued = await request(app).post(api(`/nrgp/${nrgpId}/issue`)).set(auth()).send({ reason: 'Dispatched at gate' });
    expect(issued.status).toBe(200);
    expect(issued.body.data.status).toBe('ISSUED');
    expect(issued.body.data.stock_deducted).toBe(true);

    const afterIssue = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemIds[0]]);
    expect(Number(afterIssue!.live_stock_qty)).toBe(startStock - 2);

    // Print & XLSX export
    const print = await request(app).get(api(`/nrgp/${nrgpId}/print-view`)).set(auth());
    expect(print.status).toBe(200);
    expect(print.text).toContain('External Scrap Buyer');
    const nExp = await request(app).get(api('/nrgp/export')).set(auth()).buffer(true).parse(parseBinary);
    expect(nExp.status).toBe(200);
    const nWb = new ExcelJS.Workbook();
    await nWb.xlsx.load(nExp.body as Buffer);
    expect(nWb.worksheets[0]!.rowCount).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(nWb.worksheets[0]!.getRow(6).values)).toContain('External Scrap Buyer');

    // Cancel -> restores 2 to stock
    const cancelled = await request(app).post(api(`/nrgp/${nrgpId}/cancel`)).set(auth()).send({ reason: 'Gate pass voided' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe('CANCELLED');
    const afterCancel = await queryOne<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemIds[0]]);
    expect(Number(afterCancel!.live_stock_qty)).toBe(startStock);
  });
});
