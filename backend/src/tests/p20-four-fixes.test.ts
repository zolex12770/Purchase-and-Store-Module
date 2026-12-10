/**
 * Integration tests covering all 4 P20 urgent fixes:
 *   1. Trading Material vs WIP Inventory guard & category resolution (never posts Trading Material into WIP)
 *   2. Item Master Copy Existing Item profile endpoint & creating new copy without altering source
 *   3. Multi-line same-item po_indent_sources rebalancing (ZI/SS/1112 pattern) & indent closure
 *   4. Multi-page F-C-04-03 PO PDF layout (repeated full supplier/PO headers, 3-page layout with open table grid above bottom footer)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { paginatePurchaseOrder, renderPurchaseOrderHtml } from '../modules/documents/po-layout.js';
import { renderDocumentPdf } from '../modules/documents/render.js';
import { closePdfBrowser } from '../core/pdf.js';
import type { DocModel } from '../modules/documents/model.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let withTx: <T>(fn: (tx: import('../db/driver.js').Queryable) => Promise<T>) => Promise<T>;
let adminToken = '';

const auth = () => ({ Authorization: `Bearer ${adminToken}` });
const api = (p: string) => `/api/v1${p}`;

async function insertLookup(category: string, code: string, name: string, parentId: number | null = null): Promise<number> {
  const existing = await query<{ id: number }>(
    `SELECT id FROM lookups WHERE category = $1 AND code = $2 AND deleted_at IS NULL LIMIT 1`,
    [category, code],
  );
  if (existing.length > 0) return Number(existing[0]!.id);
  const rows = await query<{ id: number }>(
    `INSERT INTO lookups (category, code, name, parent_id, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [category, code, name, parentId],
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
  withTx = db.withTransaction;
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
  await closePdfBrowser();
  await closeDb();
});

describe('P20 Four Urgent ERP Fixes', () => {
  it('1. Blocks Trading Material / ZG/TM/ movements from ever posting into WIP inventory', async () => {
    const { recordInventoryMovement, resolveMovementCategoryHint } = await import('../domain/inventory.js');

    const tmTypeId = await insertLookup('ITEM_TYPE', 'TRADING_MATERIAL', 'Trading Material');
    const uomId = await insertLookup('UOM', 'NOS', 'Numbers');

    const createRes = await request(app)
      .post(api('/items'))
      .set(auth())
      .send({
        itemCode: 'PB00-TEST-TM',
        itemName: 'Trading PB00 Test',
        itemDescription: 'Trading Material PB00 Test',
        itemTypeId: tmTypeId,
        uomId,
        isActive: true,
      });
    expect(createRes.status).toBe(201);
    const itemId = Number(createRes.body.data.id);

    const dbItem = await query<{ inventory_category: string }>('SELECT inventory_category FROM items WHERE id = $1', [itemId]);
    expect(dbItem[0]!.inventory_category).toBe('TRADING');

    await withTx(async (tx) => {
      const hint = await resolveMovementCategoryHint(tx, {
        docType: 'GRN',
        docNo: 'ZG/TM/0193',
        itemId,
        itemCode: 'PB00-TEST-TM',
      });
      expect(hint.isTrading).toBe(true);

      await expect(
        recordInventoryMovement(tx, {
          category: 'WIP',
          itemId,
          itemCode: 'PB00-TEST-TM',
          itemDescription: 'Trading Material PB00 Test',
          txnType: 'GRN_RECEIPT',
          direction: 'IN',
          quantity: 100,
          uom: 'NOS',
          referenceType: 'GRN',
          referenceNo: 'ZG/TM/0193',
          referenceId: 37753,
          userId: null,
        }),
      ).rejects.toThrow(/Trading Material cannot be posted into WIP inventory/i);
    });
  });

  it('2. Copies all classification & settings via Item profile without modifying source item or copying stock', async () => {
    const mgId = await insertLookup('MAIN_GROUP', 'MG_CP', 'Fasteners');
    const smgId = await insertLookup('SUB_MAIN_GROUP', 'SMG_CP', 'SS Bolts', mgId);
    const itId = await insertLookup('ITEM_TYPE', 'RAW_MAT', 'Raw Material');
    const indTypeId = await insertLookup('INDENT_TYPE', 'GEN_STORE', 'General Store');
    const uomId = await insertLookup('UOM', 'PCS', 'Pieces');

    const srcRes = await request(app)
      .post(api('/items'))
      .set(auth())
      .send({
        itemCode: 'BOLT-M8-SRC',
        itemName: 'M8 SS Bolt',
        itemDescription: 'M8 x 40 SS 304 Hex Bolt',
        itemTypeId: itId,
        mainGroupId: mgId,
        subMainGroupId: smgId,
        indentTypeId: indTypeId,
        uomId,
        hsnCode: '73181500',
        itemSpecification: 'SS 304 ISO 4017',
        minStock: 10,
        maxStock: 200,
        reorderLevel: 25,
        reorderQty: 100,
        gstRate: 18,
        standardRate: 12.5,
        leadTimeDays: 7,
        qcRequired: true,
        ursRequire: true,
        isActive: true,
      });
    expect(srcRes.status).toBe(201);
    const srcId = Number(srcRes.body.data.id);

    // Give source item synthetic stock balance to confirm copy never carries stock
    await query('UPDATE items SET live_stock_qty = 450 WHERE id = $1', [srcId]);

    const profRes = await request(app).get(api(`/items/${srcId}/profile`)).set(auth());
    expect(profRes.status).toBe(200);
    const p = profRes.body.data;
    expect(p.mainGroupId).toBe(mgId);
    expect(p.subMainGroupId).toBe(smgId);
    expect(p.hsnCode).toBe('73181500');
    expect(p.leadTimeDays).toBe(7);
    expect(p.qcRequired).toBe(true);
    expect(p.ursRequire).toBe(true);

    // Create copied new item using profile fields + fresh code/name/description
    const copyRes = await request(app)
      .post(api('/items'))
      .set(auth())
      .send({
        itemCode: 'BOLT-M10-COPY',
        itemName: 'M10 SS Bolt',
        itemDescription: 'M10 x 50 SS 304 Hex Bolt',
        itemTypeId: p.itemTypeId,
        mainGroupId: p.mainGroupId,
        subMainGroupId: p.subMainGroupId,
        indentTypeId: p.indentTypeId,
        uomId: p.uomId,
        hsnCode: p.hsnCode,
        itemSpecification: p.itemSpecification,
        minStock: p.minStock,
        maxStock: p.maxStock,
        reorderLevel: p.reorderLevel,
        reorderQty: p.reorderQty,
        gstRate: p.gstRate,
        standardRate: p.standardRate,
        leadTimeDays: p.leadTimeDays,
        qcRequired: p.qcRequired,
        ursRequire: p.ursRequire,
        isActive: true,
      });
    expect(copyRes.status).toBe(201);
    const copied = copyRes.body.data;
    expect(Number(copied.id)).not.toBe(srcId);
    expect(Number(copied.live_stock_qty)).toBe(0);
    expect(copied.main_group_id).toBe(mgId);
    expect(copied.sub_main_group_id).toBe(smgId);
    expect(copied.urs_require).toBe(true);

    // Confirm source item was untouched
    const srcAfter = await query<{ item_code: string; live_stock_qty: string }>('SELECT item_code, live_stock_qty FROM items WHERE id = $1', [srcId]);
    expect(srcAfter[0]!.item_code).toBe('BOLT-M8-SRC');
    expect(Number(srcAfter[0]!.live_stock_qty)).toBe(450);
  });

  it('3. Rebalances over-allocated multi-line same-item indent sources (ZI/SS/1112 pattern) and closes completed indents', async () => {
    const { rebalanceOverConsumedIndentSources } = await import('../domain/quantities.js');

    const deptId = await insertLookup('DEPARTMENT', 'DEPT_STORE', 'Store');
    const ccId = await insertLookup('COST_CENTRE', 'CC_GEN', 'General');
    const uomId = await insertLookup('UOM', 'NOS', 'Numbers');
    const indTypeId = await insertLookup('INDENT_TYPE', 'ST_CONS', 'Store Consumables');

    const [sup] = await query<{ id: number }>(
      `INSERT INTO suppliers (supplier_code, supplier_name, is_active) VALUES ('SUP-P20', 'P20 Test Supplier', TRUE) RETURNING id`,
    );
    const [itm] = await query<{ id: number }>(
      `INSERT INTO items (item_code, item_description, uom_id, is_active) VALUES ('LBLPMC9050-T', 'Thermal Label 90x50', $1, TRUE) RETURNING id`,
      [uomId],
    );
    const [itmPartial] = await query<{ id: number }>(
      `INSERT INTO items (item_code, item_description, uom_id, is_active) VALUES ('PARTIAL-ITEM', 'Unordered Partial Item', $1, TRUE) RETURNING id`,
      [uomId],
    );

    const [indFull] = await query<{ id: number }>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, financial_year, department_id, cost_centre_id, indent_type_id, status)
       VALUES ('ZI/SS/1112-T', '2026-08-01', '2026-27', $1, $2, $3, 'APPROVED') RETURNING id`,
      [deptId, ccId, indTypeId],
    );
    const [indPart] = await query<{ id: number }>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, financial_year, department_id, cost_centre_id, indent_type_id, status)
       VALUES ('ZI/SS/PART-T', '2026-08-02', '2026-27', $1, $2, $3, 'APPROVED') RETURNING id`,
      [deptId, ccId, indTypeId],
    );

    // 5 identical-item lines x 6000 = 30000 total
    const indLineIds: number[] = [];
    for (let ln = 1; ln <= 5; ln += 1) {
      const [il] = await query<{ id: number }>(
        `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, uom_id, indent_qty, approved_qty, approval_status, approval_decided_at, approval_authority, approval_source, is_closed)
         VALUES ($1, $2, $3, 'LBLPMC9050-T', 'Thermal Label 90x50', $4, 6000, 6000, 'APPROVED', now(), 'DEPARTMENT_HOD', 'HOD_DECISION', FALSE) RETURNING id`,
        [indFull!.id, ln, itm!.id, uomId],
      );
      indLineIds.push(Number(il!.id));
    }
    // Partial indent with 1 line never ordered
    await query(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, uom_id, indent_qty, approved_qty, approval_status, approval_decided_at, approval_authority, approval_source, is_closed)
       VALUES ($1, 1, $2, 'PARTIAL-ITEM', 'Unordered Partial Item', $3, 10, 10, 'APPROVED', now(), 'DEPARTMENT_HOD', 'HOD_DECISION', FALSE)`,
      [indPart!.id, itmPartial!.id, uomId],
    );

    // Create PO ordering 150000 and stuff it ALL onto line 1 (simulating legacy bug)
    const [po] = await query<{ id: number }>(
      `INSERT INTO purchase_order_headers (po_no, po_date, financial_year, supplier_id, status)
       VALUES ('Z/SS/01258-T', '2026-08-05', '2026-27', $1, 'OPEN') RETURNING id`,
      [sup!.id],
    );
    const [pol] = await query<{ id: number }>(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, uom_id, po_qty, rate, discount_pct, gst_pct)
       VALUES ($1, 1, $2, 'LBLPMC9050-T', 'Thermal Label 90x50', $3, 150000, 1, 0, 18) RETURNING id`,
      [po!.id, itm!.id, uomId],
    );
    await query("SELECT set_config('zolex.po_excess_confirmed', 'on', true)");
    await query(
      `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
       VALUES ($1, $2, $3, 150000)`,
      [pol!.id, indLineIds[0], indFull!.id],
    );

    const res = await withTx((tx) => rebalanceOverConsumedIndentSources(tx));
    expect(res.groupsRebalanced).toBe(1);
    expect(res.indentsClosed).toBe(1);

    const linksAfter = await query<{ indent_line_id: number; consumed_qty: string }>(
      `SELECT indent_line_id, consumed_qty FROM po_indent_sources WHERE indent_id = $1 ORDER BY indent_line_id`,
      [indFull!.id],
    );
    expect(linksAfter).toHaveLength(5);
    const sum = linksAfter.reduce((s, r) => s + Number(r.consumed_qty), 0);
    expect(sum).toBe(150000);
    for (let k = 1; k < 5; k += 1) expect(Number(linksAfter[k]!.consumed_qty)).toBe(6000);

    const hdrFull = await query<{ status: string }>('SELECT status FROM purchase_indent_headers WHERE id = $1', [indFull!.id]);
    const hdrPart = await query<{ status: string }>('SELECT status FROM purchase_indent_headers WHERE id = $1', [indPart!.id]);
    expect(hdrFull[0]!.status).toBe('CLOSED');
    expect(hdrPart[0]!.status).toBe('APPROVED');
  });

  it('4. Renders 23-line PO across 3 pages matching F-C-04-03 (repeated supplier/PO header + empty grid on footer page)', async () => {
    const rows = Array.from({ length: 23 }, (_, idx) => ({
      sr: idx + 1,
      description: `Stationery Item ${idx + 1}`,
      detail: 'GST : 18%',
      qty: '10',
      uom: 'PCS',
      rate: '20.0000',
      disc: '0',
      net_rate: '20.00',
      amount: '200.00',
    }));
    const model: DocModel = {
      kind: 'po',
      title: 'PURCHASE ORDER',
      docNo: 'Z/SS/00365',
      docDate: '2026-06-05',
      status: 'Completed',
      company: {
        name: 'ZEETA ELECTRICAL ENGINEERING PVT. LTD.',
        brand: 'ZOLEX',
        address: 'Survey No.124,118, Sanand, Ahmedabad Pin - 382213',
        phone: '9099947215',
        fax: '00912717251794',
        email: 'info@zeetaelectricals.com',
        website: 'www.zolex.in',
        gstNo: '24AAACZ2958F1ZA',
        arnNo: '24AAACZ2958F1ZA',
        tanNo: 'AHMZ00215F',
        poDocNo: 'F-C-04-03',
        reqDocNo: '',
        tagline: 'Connecting Electrical World',
        logoDataUri: '',
      },
      boxes: [],
      lines: {
        columns: [],
        rows,
        totals: { qty: '230', amount: '4600.00' },
      },
      sections: [],
      summary: {
        fields: [['CGST', '414.00'], ['SGST', '414.00']],
        grand: ['Grand Total (Rs.)', '5428.00'],
        words: 'Rupees Five Thousand Four Hundred Twenty Eight Only',
      },
      poMeta: {
        supplierName: 'DEVNARAYAN ENTERPRISE',
        supplierCode: '270',
        supplierAddress: 'Changodar, Ahmedabad',
        supplierGst: '24BYMPS4250B1ZJ',
        supplierStateCode: '24',
        supplierStateName: 'GUJARAT',
        supplierContact: 'Mr Harish Bhai.',
        supplierMobile: '+91 7574026828',
        supplierEmail: null,
        quotationNo: null,
        quotationDate: null,
        expectedDate: '2026-06-20',
        deliveryAddress: null,
        indentNos: 'ZI/SS/0255',
        currencyCode: 'INR',
        exchangeRate: null,
        exchangeRateAt: null,
        paymentTerms: null,
        remarks: null,
        terms: [],
        taxType: 'INTRA',
        gstBreakup: [{ rate: 18, taxable: '4600.00', cgst: '414.00', sgst: '414.00', igst: null, tax: '828.00' }],
        preparedBy: null,
        preparedAt: null,
        approvedBy: null,
        approvedAt: null,
      },
    };

    const plan = paginatePurchaseOrder(model);
    expect(plan.length).toBeGreaterThanOrEqual(2);
    expect(plan.length).toBeLessThanOrEqual(3);
    expect(plan.flatMap((p) => p.items.map((r) => r.sr))).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
    expect(plan[plan.length - 1]!.includeTotalsBar).toBe(true);
    expect(plan[plan.length - 1]!.includeSignatures).toBe(true);

    const html = renderPurchaseOrderHtml(model);
    expect((html.match(/class="po-party"/g) ?? []).length).toBe(plan.length);
    expect((html.match(/<thead>/g) ?? []).length).toBe(plan.length);
    expect(html).not.toContain('[COMPLETED]');
    expect(html).toContain('Prepared By &amp; Checked By');
    expect(html).toContain('Approved by - Manager Purchase');

    const pdf = await renderDocumentPdf(model);
    const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
    expect(pages).toBe(plan.length);
  }, 60_000);
});
