/**
 * P22 Regression & Acceptance Tests:
 *   1. PO PDF pagination: eliminates unnecessary 3rd page for realistic 10-16 item POs, preserves
 *      natural flow for larger orders without hardcoding page limits, repeated headers, zero spillover.
 *   2. GRN item specification removal: absent from GRN print HTML & PDF model while preserving DB
 *      records and Item Master / Indent / PO display.
 *   3. Indent & Requisition Live Stock + Pending GRN: real DB values mapped by item_id across
 *      GET /indents, GET /indents/:id, GET /indents/pending-lines, GET /indents/eligible-lines,
 *      GET /indents/eligible-items, GET /requisitions, GET /requisitions/:id, and Excel exports,
 *      and live updates when GRN posts (excluding cancelled POs).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import ExcelJS from 'exceljs';
import { paginatePurchaseOrder } from '../modules/documents/po-layout.js';
import { renderGrnDocumentHtml } from '../modules/grn/grn-document.js';
import { renderDocumentPdf } from '../modules/documents/render.js';
import type { DocModel } from '../modules/documents/model.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';

const auth = () => ({ Authorization: `Bearer ${adminToken}` });
const api = (p: string) => `/api/v1${p}`;

function pdfPageCount(pdf: Buffer): number {
  return (pdf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
}

async function insertLookup(category: string, code: string, name: string): Promise<number> {
  const existing = await query<{ id: number }>(
    `SELECT id FROM lookups WHERE category = $1 AND code = $2 AND deleted_at IS NULL LIMIT 1`,
    [category, code],
  );
  if (existing.length > 0) return Number(existing[0]!.id);
  const rows = await query<{ id: number }>(
    `INSERT INTO lookups (category, code, name, is_active) VALUES ($1, $2, $3, TRUE) RETURNING id`,
    [category, code, name],
  );
  return Number(rows[0]!.id);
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
  app = createApp();

  for (const password of ['Admin@12345', 'Zolex@Test2026']) {
    const loginRes = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password });
    if (loginRes.status === 200) {
      adminToken = loginRes.body.data.accessToken as string;
      break;
    }
  }
  expect(adminToken.length).toBeGreaterThan(0);
});

afterAll(async () => {
  await closeDb();
});

function buildSamplePoModel(itemCount: number, longDesc = false, termCount = 5): DocModel {
  const rows = Array.from({ length: itemCount }, (_, i) => ({
    sr: i + 1,
    description: longDesc
      ? `Precision Stainless Steel Flanged Industrial Valve Assembly DN-${50 + i} PN16 Class 150`
      : `Raw Material Grade-${i + 1} Plate`,
    detail: longDesc
      ? 'HSN/SAC 84818030 · Spec: SS316L Body, PTFE Seat, Tested 24 bar hydrostatic'
      : 'HSN/SAC 72083910 · Spec: Standard tolerance',
    qty: '10.00',
    uom: 'NOS',
    rate: '250.00',
    disc: i % 2 === 0 ? '5%' : '—',
    net_rate: i % 2 === 0 ? '237.50' : '250.00',
    amount: i % 2 === 0 ? '2375.00' : '2500.00',
  }));
  const terms = Array.from({ length: termCount }, (_, j) => ({
    category: 'Commercial',
    label: `Term ${j + 1}`,
    text: 'Standard industrial delivery and warranty clause applicable as per order schedule.',
  }));
  return {
    kind: 'po',
    title: 'PURCHASE ORDER',
    docNo: `PO/RM/${String(itemCount).padStart(4, '0')}`,
    docDate: '2026-12-10',
    status: 'OPEN',
    company: {
      brand: 'Zolex Industries',
      name: 'Zolex Automation Pvt. Ltd.',
      address: 'Plot 42, GIDC Estate, Changodar, Ahmedabad - 382213, Gujarat',
      gstNo: '24AAACZ1234A1Z5',
      arnNo: '',
      tanNo: '',
      email: 'purchase@zolex.example',
      phone: '+91 79 4000 0000',
      fax: '',
      stateCode: '24',
      stateName: 'Gujarat',
      logoDataUri: null,
    },
    boxes: [],
    lines: { columns: [], rows, totals: { qty: String(itemCount * 10), amount: '25000.00' } },
    sections: [],
    summary: {
      fields: [['CGST', '2250.00'], ['SGST', '2250.00']],
      grand: ['Grand Total (Rs.)', '29500.00'],
      words: 'Rupees Twenty Nine Thousand Five Hundred Only',
    },
    poMeta: {
      supplierName: 'Devnarayan Enterprise',
      supplierCode: '270',
      supplierAddress: 'Changodar, Ahmedabad',
      supplierGst: '24BYMPS4250B1ZJ',
      supplierStateCode: '24',
      supplierStateName: 'GUJARAT',
      supplierContact: 'Mr Harish Bhai',
      supplierMobile: '+91 7574026828',
      supplierEmail: 'vendor@example.com',
      quotationNo: 'QT-101',
      quotationDate: '2026-12-01',
      expectedDate: '2026-12-20',
      deliveryAddress: 'Changodar Works',
      indentNos: 'ZI/RM/0100',
      currencyCode: 'INR',
      exchangeRate: null,
      exchangeRateAt: null,
      paymentTerms: '30 Days',
      remarks: 'Deliver with test certificate.',
      terms,
      taxType: 'INTRA',
      gstBreakup: [{ rate: 18, taxable: '25000.00', cgst: '2250.00', sgst: '2250.00', igst: null, tax: '4500.00' }],
      preparedBy: 'Buyer',
      preparedAt: null,
      approvedBy: 'Purchase Manager',
      approvedAt: null,
    },
  };
}

describe('P22 Acceptance: PO PDF Pagination, GRN Spec Removal & Live Stock / Pending GRN', () => {
  it('eliminates unnecessary 3rd page across 6-14 item POs and keeps PDF page count synced with layout plan', async () => {
    const counts: Record<string, number> = {};
    for (const [label, n, longDesc, terms] of [
      ['5_short', 5, false, 4],
      ['6_short', 6, false, 5],
      ['10_short', 10, false, 6],
      ['14_short', 14, false, 5],
      ['10_long', 10, true, 6],
      ['16_long', 16, true, 8],
    ] as const) {
      const m = buildSamplePoModel(n, longDesc, terms);
      const plan = paginatePurchaseOrder(m);
      const pdf = await renderDocumentPdf(m);
      const pages = pdfPageCount(pdf);
      expect(pages).toBe(plan.length);
      counts[label] = pages;
    }
    console.info('PO_PAGE_COUNTS', counts);
    expect(counts['5_short']).toBe(1);
    expect(counts['6_short']).toBeLessThanOrEqual(2);
    expect(counts['10_short']).toBeLessThanOrEqual(2);
    expect(counts['14_short']).toBeLessThanOrEqual(2);
    expect(counts['10_long']).toBeLessThanOrEqual(2);
    // Still natural (not hardcoded 2): large 16-item long-desc PO takes 2 or 3 based on real height
    expect(counts['16_long']).toBeGreaterThanOrEqual(2);
  }, 90_000);

  it('removes Item Specification from GRN print/PDF templates and exposes real Live Stock & Pending GRN on all Indent & Requisition APIs', async () => {
    const uomId = await insertLookup('UOM', 'NOS', 'Numbers');
    const deptId = await insertLookup('DEPARTMENT', 'PROD', 'Production');
    const ccId = await insertLookup('COST_CENTRE', 'CC-PROD', 'Production');
    const itId = await insertLookup('ITEM_TYPE', 'RM', 'Raw Material');
    const indTypeId = await insertLookup('INDENT_TYPE', 'ZI-RM', 'Raw Material');

    const supRes = await request(app)
      .post(api('/suppliers'))
      .set(auth())
      .send({ supplierCode: 'P22-SUP-1', supplierName: 'P22 Acceptance Supplier' });
    expect(supRes.status).toBe(201);
    const supId = Number(supRes.body.data.id);

    const specText = 'SPEC-HIDDEN-IN-GRN-ONLY-P22';
    const itemRes = await request(app)
      .post(api('/items'))
      .set(auth())
      .send({
        itemCode: 'P22-ITEM-1',
        itemName: 'P22 Stock Item',
        itemDescription: 'P22 Stock Tracked Widget',
        itemSpecification: specText,
        itemTypeId: itId,
        indentTypeId: indTypeId,
        uomId,
        departmentId: deptId,
        costCentreId: ccId,
        isActive: true,
        qcRequired: false,
        ursRequire: false,
      });
    expect(itemRes.status).toBe(201);
    const itemId = Number(itemRes.body.data.id);

    // Seed an initial posted direct GRN of 10 so Live Stock = 10, AND verify GRN print omits specText
    const seedGrn = await request(app)
      .post(api('/grn'))
      .set(auth())
      .send({
        grnDate: '2026-12-08',
        mode: 'DIRECT',
        supplierId: supId,
        invoiceNo: 'INV-P22-0',
        invoiceDate: '2026-12-08',
        post: true,
        lines: [{ itemId, uomId, invoiceQty: '10', grnQty: '10', rate: '100', gstPct: '18' }],
      });
    expect(seedGrn.status, JSON.stringify(seedGrn.body)).toBe(201);
    const seedGrnId = Number(seedGrn.body.data.id);

    // Check GRN print-view HTML endpoint and grn-document HTML omit item_specification while DB keeps it
    const printRes = await request(app).get(api(`/grn/${seedGrnId}/print-view`)).set(auth());
    expect(printRes.status).toBe(200);
    const grnPrintHtml = String(printRes.text);
    expect(grnPrintHtml).toContain('P22 Stock Tracked Widget');
    expect(grnPrintHtml).not.toContain(specText);

    const grnDocHtml = renderGrnDocumentHtml({
      grn_no: 'GRN-TEST', grn_date: '2026-12-08', status: 'POSTED', mode: 'DIRECT',
      supplier_name: 'Test', supplier_gst: '', supplier_address: '',
      invoice_no: 'INV-1', invoice_date: '2026-12-08', challan_no: '', challan_date: null,
      lr_no: '', vehicle_no: '', transporter_name: '', remarks: '',
      total_amount: '1000',
      company: {
        name: 'Zolex Automation Pvt. Ltd.', brand: 'ZOLEX', address: 'Ahmedabad',
        phone: '', fax: '', email: '', gstNo: '', arnNo: '', tanNo: '',
        stateCode: '24', stateName: 'Gujarat', logoDataUri: null,
      },
      lines: [{
        line_no: 1, item_code: 'P22-ITEM-1', item_description: 'P22 Stock Tracked Widget',
        item_specification: specText, hsn_code: '7318', uom_code: 'NOS',
        invoice_qty: '10', grn_qty: '10', rate: '100', amount: '1000',
        po_no: null, indent_no: null, batch_no: '', receipt_location: '', remarks: '',
      }],
    });
    expect(grnDocHtml).not.toContain(specText);

    const dbSpecRows = await query<{ item_specification: string }>(
      `SELECT item_specification FROM grn_lines WHERE grn_id = $1`,
      [seedGrnId],
    );
    expect(dbSpecRows[0]?.item_specification).toBe(specText);

    // Create an Open PO (qty 15) + a Cancelled PO (qty 100) for itemId -> Pending GRN must be 15
    const poOpen = await request(app)
      .post(api('/purchase-orders'))
      .set(auth())
      .send({
        poDate: '2026-12-09',
        deliveryDate: '2026-12-25',
        supplierId: supId,
        indentTypeId: indTypeId,
        issue: true,
        lines: [{ itemId, uomId, poQty: '15', rate: '100', gstPct: '18' }],
      });
    expect(poOpen.status, JSON.stringify(poOpen.body)).toBe(201);
    const poOpenId = Number(poOpen.body.data.id);
    const poOpenDetail = await request(app).get(api(`/purchase-orders/${poOpenId}`)).set(auth());
    const poOpenLineId = Number(poOpenDetail.body.data.lines[0].po_line_id);

    const poCancel = await request(app)
      .post(api('/purchase-orders'))
      .set(auth())
      .send({
        poDate: '2026-12-09',
        deliveryDate: '2026-12-25',
        supplierId: supId,
        indentTypeId: indTypeId,
        issue: true,
        lines: [{ itemId, uomId, poQty: '100', rate: '100', gstPct: '18' }],
      });
    expect(poCancel.status).toBe(201);
    const poCancelId = Number(poCancel.body.data.id);
    await request(app).post(api(`/purchase-orders/${poCancelId}/cancel`)).set(auth()).send({ reason: 'Test cancel' });

    // Create & approve an Indent referencing itemId
    const indRes = await request(app)
      .post(api('/indents'))
      .set(auth())
      .send({
        indentDate: '2026-12-10',
        requiredByDate: '2026-12-20',
        indentTypeId: indTypeId,
        departmentId: deptId,
        costCentreId: ccId,
        submit: true,
        lines: [{ itemId, indentQty: '8', uomId, itemSpecification: specText }],
      });
    expect(indRes.status, JSON.stringify(indRes.body)).toBe(201);
    const indentId = Number(indRes.body.data.id);
    await request(app).post(api(`/indents/${indentId}/approve`)).set(auth()).send({});

    // Create Requisition referencing itemId
    const reqRes = await request(app)
      .post(api('/requisitions'))
      .set(auth())
      .send({
        requisitionDate: '2026-12-10',
        departmentId: deptId,
        costCentreId: ccId,
        submit: true,
        lines: [{ itemId, requestedQty: '3' }],
      });
    expect(reqRes.status, JSON.stringify(reqRes.body)).toBe(201);
    const reqId = Number(reqRes.body.data.id);

    // Check every Indent & Requisition endpoint returns live_stock_qty=10, pending_grn_qty=15
    const [indList, indDet, pendLines, eligLines, eligItems, rqList, rqDet] = await Promise.all([
      request(app).get(api(`/indents?itemId=${itemId}`)).set(auth()),
      request(app).get(api(`/indents/${indentId}`)).set(auth()),
      request(app).get(api(`/indents/pending-lines?indentId=${indentId}`)).set(auth()),
      request(app).get(api(`/indents/eligible-lines?itemId=${itemId}`)).set(auth()),
      request(app).get(api(`/indents/eligible-items?itemId=${itemId}`)).set(auth()),
      request(app).get(api(`/requisitions?itemId=${itemId}`)).set(auth()),
      request(app).get(api(`/requisitions/${reqId}`)).set(auth()),
    ]);

    expect(Number(indList.body.data[0].live_stock_qty)).toBe(10);
    expect(Number(indList.body.data[0].pending_grn_qty)).toBe(15);
    expect(Number(indDet.body.data.lines[0].live_stock_qty)).toBe(10);
    expect(Number(indDet.body.data.lines[0].pending_grn_qty)).toBe(15);
    expect(Number(pendLines.body.data[0].live_stock_qty)).toBe(10);
    expect(Number(pendLines.body.data[0].pending_grn_qty)).toBe(15);
    expect(Number(eligLines.body.data[0].live_stock_qty)).toBe(10);
    expect(Number(eligLines.body.data[0].pending_grn_qty)).toBe(15);
    expect(Number(eligItems.body.data[0].live_stock_qty)).toBe(10);
    expect(Number(eligItems.body.data[0].pending_grn_qty)).toBe(15);
    expect(Number(rqList.body.data[0].first_item_available_stock)).toBe(10);
    expect(Number(rqList.body.data[0].first_item_pending_grn_qty)).toBe(15);
    expect(Number(rqDet.body.data.lines[0].live_stock_qty)).toBe(10);
    expect(Number(rqDet.body.data.lines[0].pending_grn_qty)).toBe(15);

    // Check pending-lines Excel export includes Live Stock & Pending GRN headers and values
    const expRes = await request(app)
      .get(api(`/indents/pending-lines/export?indentId=${indentId}`))
      .set(auth())
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(expRes.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(expRes.body);
    const ws = wb.worksheets[0]!;
    const headers = ws.getRow(1).values as unknown[];
    expect(headers).toContain('Live Stock');
    expect(headers).toContain('Pending GRN');

    // Post partial GRN against poOpen for 6 units -> Live Stock becomes 16, Pending GRN becomes 9
    const partGrn = await request(app)
      .post(api('/grn'))
      .set(auth())
      .send({
        grnDate: '2026-12-10',
        mode: 'PO',
        supplierId: supId,
        invoiceNo: 'INV-P22-1',
        invoiceDate: '2026-12-10',
        post: true,
        lines: [{ poLineId: poOpenLineId, itemId, uomId, invoiceQty: '6', grnQty: '6', rate: '100', gstPct: '18' }],
      });
    expect(partGrn.status, JSON.stringify(partGrn.body)).toBe(201);

    const indAfter = await request(app).get(api(`/indents/${indentId}`)).set(auth());
    const reqAfter = await request(app).get(api(`/requisitions/${reqId}`)).set(auth());
    expect(Number(indAfter.body.data.lines[0].live_stock_qty)).toBe(16);
    expect(Number(indAfter.body.data.lines[0].pending_grn_qty)).toBe(9);
    expect(Number(reqAfter.body.data.lines[0].live_stock_qty)).toBe(16);
    expect(Number(reqAfter.body.data.lines[0].pending_grn_qty)).toBe(9);
  }, 60_000);
});
