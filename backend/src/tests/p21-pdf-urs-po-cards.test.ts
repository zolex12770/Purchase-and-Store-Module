/**
 * P21 Integration Tests:
 *   1. URS persistence across Google Sheet sync (blank or stale Col V never flips ERP YES -> NO)
 *      and URS saving without Final Supplier, tracked in GET /urs/register
 *   2. PO 4-category views (?view=all | unreceived | partial | complete) & categoryCounts
 *      with cancelled POs excluded from pending/partial/complete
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
let withTx: <T>(fn: (tx: import('../db/driver.js').Queryable) => Promise<T>) => Promise<T>;
let adminToken = '';

const auth = () => ({ Authorization: `Bearer ${adminToken}` });
const api = (p: string) => `/api/v1${p}`;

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
  await closeDb();
});

describe('P21 URS Persistence, No Final Supplier & 4 PO Categories', () => {
  it('preserves items.urs_require = TRUE when Item Master sheet Col V is blank or stale NO, and saves URS without Final Supplier', async () => {
    const { syncItemRow } = await import('../modules/google-sync/engine.js');
    const uomId = await insertLookup('UOM', 'NOS', 'Numbers');
    const deptId = await insertLookup('DEPARTMENT', 'PROD', 'Production');
    const ccId = await insertLookup('COST_CENTRE', 'CC-PROD', 'Production');
    const itId = await insertLookup('ITEM_TYPE', 'SPARE', 'Spare Parts');
    const indTypeId = await insertLookup('INDENT_TYPE', 'ZI-SP', 'Spare Indent');

    const createItem = await request(app)
      .post(api('/items'))
      .set(auth())
      .send({
        itemCode: 'P21-URS-LOCK-1',
        itemName: 'URS Lock Item',
        itemDescription: 'URS Lock Item Desc',
        itemTypeId: itId,
        indentTypeId: indTypeId,
        uomId,
        departmentId: deptId,
        costCentreId: ccId,
        ursRequire: true,
        isActive: true,
      });
    expect(createItem.status).toBe(201);
    const itemId = Number(createItem.body.data.id);
    expect(createItem.body.data.urs_require).toBe(true);

    // Sheet sync with BLANK Column V must NOT flip TRUE -> FALSE
    await withTx(async (tx) => {
      await syncItemRow({
        tx,
        sheet: 'Item Master',
        rowNumber: 10,
        values: {
          item_code: 'P21-URS-LOCK-1',
          item_description: 'URS Lock Item Desc',
          uom: 'NOS',
          urs_require: '',
        },
        present: new Set(['item_code', 'item_description', 'uom', 'urs_require']),
        errors: [],
        seenKeys: new Set<string>(),
        lookups: new Map<string, number>(),
        undo: [],
        outcome: { read: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, conflicts: 0 },
      } as never);
    });
    const afterBlank = await query<{ urs_require: boolean }>('SELECT urs_require FROM items WHERE id = $1', [itemId]);
    expect(afterBlank[0]!.urs_require).toBe(true);

    // Sheet sync with stale NO Column V must NOT overwrite MANUAL TRUE in ERP
    await withTx(async (tx) => {
      await syncItemRow({
        tx,
        sheet: 'Item Master',
        rowNumber: 11,
        values: {
          item_code: 'P21-URS-LOCK-1',
          item_description: 'URS Lock Item Desc',
          uom: 'NOS',
          urs_require: 'NO',
        },
        present: new Set(['item_code', 'item_description', 'uom', 'urs_require']),
        errors: [],
        seenKeys: new Set<string>(),
        lookups: new Map<string, number>(),
        undo: [],
        outcome: { read: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, conflicts: 0 },
      } as never);
    });
    const afterStaleNo = await query<{ urs_require: boolean }>('SELECT urs_require FROM items WHERE id = $1', [itemId]);
    expect(afterStaleNo[0]!.urs_require).toBe(true);

    // /urs/new-items reports required + isNew even for non-Maintenance departments
    const checkRes = await request(app).get(api(`/urs/new-items?itemIds=${itemId}`)).set(auth());
    expect(checkRes.status).toBe(200);
    expect(checkRes.body.data.required).toBe(true);
    expect(checkRes.body.data.items[String(itemId)].isNew).toBe(true);

    // Create supplier & indent with inline URS WITHOUT finalSupplierId / finalRate
    const supRes = await request(app)
      .post(api('/suppliers'))
      .set(auth())
      .send({ supplierCode: 'P21-SUP-1', supplierName: 'P21 Test Supplier' });
    expect(supRes.status).toBe(201);
    const supId = Number(supRes.body.data.id);

    const indentRes = await request(app)
      .post(api('/indents'))
      .set(auth())
      .send({
        indentDate: '2026-12-10',
        requiredByDate: '2026-12-20',
        indentTypeId: indTypeId,
        departmentId: deptId,
        costCentreId: ccId,
        submit: true,
        lines: [
          {
            itemId,
            indentQty: '5',
            uomId,
            itemSpecification: 'Spec P21',
            urs: {
              supplier1Id: supId,
              supplier1Rate: '100',
              supplier1UomId: uomId,
              supplier1Quotation: 'Q1',
              supplier2Id: null,
              supplier2Rate: null,
              supplier2UomId: null,
              supplier2Quotation: '',
              finalSupplierId: null,
              finalRate: null,
              technicalSpecification: 'Heavy duty bearing 45mm',
              requiredSpecification: '',
              technicalRemarks: '',
              additionalDetails: '',
              priorities: { breakdown: false, pm: true, stock: false, improvement: false, redTag: false, project: false },
              purchaseType: 'NEW_PURCHASE',
              machineId: null,
              remarks: '',
            },
          },
        ],
      });
    expect(indentRes.status, JSON.stringify(indentRes.body)).toBe(201);

    const regRes = await request(app).get(api('/urs/register')).set(auth());
    expect(regRes.status).toBe(200);
    const found = (regRes.body.data.records as { itemCode: string }[]).find((r) => r.itemCode === 'P21-URS-LOCK-1');
    expect(found).toBeTruthy();
  });

  it('classifies POs into All PO, Pending to be Received (unreceived), Partially Received (partial), and Fully Received (complete) excluding Cancelled', async () => {
    const uomId = await insertLookup('UOM', 'NOS', 'Numbers');
    const itId = await insertLookup('ITEM_TYPE', 'RAW', 'Raw Material');
    const indTypeId = await insertLookup('INDENT_TYPE', 'ZI-RM', 'Raw Material');

    const supRes = await request(app)
      .post(api('/suppliers'))
      .set(auth())
      .send({ supplierCode: 'P21-SUP-PO', supplierName: 'P21 PO Supplier' });
    expect(supRes.status).toBe(201);
    const supId = Number(supRes.body.data.id);

    const itemRes = await request(app)
      .post(api('/items'))
      .set(auth())
      .send({
        itemCode: 'P21-PO-ITEM',
        itemName: 'P21 PO Item',
        itemDescription: 'P21 PO Item Desc',
        itemTypeId: itId,
        indentTypeId: indTypeId,
        uomId,
        ursRequire: false,
        isActive: true,
      });
    expect(itemRes.status).toBe(201);
    const itemId = Number(itemRes.body.data.id);

    const makePo = async (qtyVal: string) => {
      const r = await request(app)
        .post(api('/purchase-orders'))
        .set(auth())
        .send({
          poDate: '2026-12-10',
          deliveryDate: '2026-12-20',
          indentTypeId: indTypeId,
          supplierId: supId,
          issue: true,
          lines: [{ itemId, poQty: qtyVal, uomId, rate: '50', discountPct: '0', gstPct: '18', sources: [] }],
        });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return { poId: Number(r.body.data.id), poLineId: Number(r.body.data.lines?.[0]?.po_line_id ?? r.body.data.lines?.[0]?.id) };
    };

    const poUnreceived = await makePo('10');
    const poPartial = await makePo('10');
    const poComplete = await makePo('10');
    const poCancelled = await makePo('10');

    // Fetch PO line ids reliably
    const lineOf = async (poId: number) => {
      const r = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth());
      return Number(r.body.data.lines[0].po_line_id);
    };
    const partialLineId = await lineOf(poPartial.poId);
    const completeLineId = await lineOf(poComplete.poId);

    // Receive partial (4 of 10) on poPartial
    const grnPartial = await request(app)
      .post(api('/grn'))
      .set(auth())
      .send({
        grnDate: '2026-12-10',
        supplierId: supId,
        post: true,
        lines: [{ poLineId: partialLineId, grnQty: '4', uomId, rate: '50', gstPct: '18' }],
      });
    expect(grnPartial.status, JSON.stringify(grnPartial.body)).toBe(201);

    // Receive full (10 of 10) on poComplete
    const grnComplete = await request(app)
      .post(api('/grn'))
      .set(auth())
      .send({
        grnDate: '2026-12-10',
        supplierId: supId,
        post: true,
        lines: [{ poLineId: completeLineId, grnQty: '10', uomId, rate: '50', gstPct: '18' }],
      });
    expect(grnComplete.status, JSON.stringify(grnComplete.body)).toBe(201);

    // Cancel poCancelled
    const cancelRes = await request(app).post(api(`/purchase-orders/${poCancelled.poId}/cancel`)).set(auth()).send({});
    expect(cancelRes.status).toBe(200);

    const idsOf = async (view: string) => {
      const res = await request(app).get(api(`/purchase-orders?view=${view}&pageSize=100`)).set(auth());
      expect(res.status).toBe(200);
      return { ids: (res.body.data as { id: number }[]).map((r) => Number(r.id)), counts: res.body.meta.categoryCounts };
    };

    const unrecv = await idsOf('unreceived');
    const partial = await idsOf('partial');
    const complete = await idsOf('complete');
    const all = await idsOf('all');

    expect(unrecv.ids).toContain(poUnreceived.poId);
    expect(unrecv.ids).not.toContain(poPartial.poId);
    expect(unrecv.ids).not.toContain(poComplete.poId);
    expect(unrecv.ids).not.toContain(poCancelled.poId);

    expect(partial.ids).toContain(poPartial.poId);
    expect(partial.ids).not.toContain(poUnreceived.poId);
    expect(partial.ids).not.toContain(poComplete.poId);
    expect(partial.ids).not.toContain(poCancelled.poId);

    expect(complete.ids).toContain(poComplete.poId);
    expect(complete.ids).not.toContain(poUnreceived.poId);
    expect(complete.ids).not.toContain(poPartial.poId);
    expect(complete.ids).not.toContain(poCancelled.poId);

    expect(all.ids).toContain(poCancelled.poId);
    expect(all.counts).toMatchObject({ all: 4, unreceived: 1, partial: 1, complete: 1 });
  });
});
