/**
 * Focused unit + HTTP integration tests for:
 *   1. GRN Bill No. & Bill Date fields exposed on list/detail & historical rows
 *   2. GRN Value calculation: actual received qty * discounted PO line rate + line GST,
 *      partial receipts, multiple GRNs summing to PO total, mixed GST/discount items,
 *      excess qty, and sheet-synced zero/stale rate recovery.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';
import { computeGrnLineValue } from '../domain/grn-value.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

describe('computeGrnLineValue unit formula', () => {
  it('computes partial, complementary and cumulative PO value with discount & GST', () => {
    const p1 = computeGrnLineValue({ grnQty: 4, grnRate: 90, poFinalRate: 90, poGstPct: 18 });
    const p2 = computeGrnLineValue({ grnQty: 6, grnRate: 90, poFinalRate: 90, poGstPct: 18 });
    expect(p1.totalAmount).toBe(424.8);
    expect(p2.totalAmount).toBe(637.2);
    expect(Number((p1.totalAmount + p2.totalAmount).toFixed(2))).toBe(1062);
  });

  it('recovers authoritative PO rate when GRN stored rate is 0 or stale', () => {
    const res = computeGrnLineValue({ grnQty: 5, grnRate: 0, poFinalRate: 18.5, poGstPct: 18 });
    expect(res.effectiveRate).toBe(18.5);
    expect(res.subtotal).toBe(92.5);
    expect(res.gstAmount).toBe(16.65);
    expect(res.totalAmount).toBe(109.15);
  });

  it('scales accurately for excess quantity and keeps Direct/unpriced PO fallback', () => {
    const excess = computeGrnLineValue({ grnQty: 12, grnRate: 90, poFinalRate: 90, poGstPct: 18 });
    expect(excess.totalAmount).toBe(1274.4);

    const direct = computeGrnLineValue({ grnQty: 3, grnRate: 250, poFinalRate: null, poGstPct: null });
    expect(direct.totalAmount).toBe(750);

    const unpricedPo = computeGrnLineValue({ grnQty: 2, grnRate: 1500, poFinalRate: 0, poGstPct: 0 });
    expect(unpricedPo.totalAmount).toBe(3000);
  });
});

describe('GRN Value & Bill Details HTTP API', () => {
  type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
  let app: Express;
  let closeDb: () => Promise<void>;
  let query: Q;
  let adminToken = '';
  let uomId = 0;
  let supplierId = 0;
  let poTypeId = 0;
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
    query = db.query as Q;
    app = createApp();
    adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken;
    poTypeId = await typeLookup('PO_TYPE', 'TGRNVAL-PT', 'GRN Value PO Type');
    uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
    const s = await request(app).post(api('/suppliers')).set(auth(adminToken))
      .send({ supplierName: 'GRN Value Test Supplier', city: 'Ahmedabad', state: 'Gujarat', paymentTerms: 'NET30' });
    expect(s.status).toBe(201);
    supplierId = Number(s.body.data.id);
  });

  afterAll(async () => { await closeDb?.(); });

  async function mkItem(code: string) {
    const r = await request(app).post(api('/items')).set(auth(adminToken))
      .send({ itemCode: code, itemDescription: `Value test ${code}`, uomId, standardRate: '100' });
    expect(r.status).toBe(201);
    return Number(r.body.data.id);
  }

  it('calculates partial & cumulative multi-item mixed-GST/discount GRN values and returns Bill No. & Bill Date', async () => {
    const itemA = await mkItem('VAL-ITEM-A');
    const itemB = await mkItem('VAL-ITEM-B');

    // PO: Item A = 10 @ 100, 10% disc (90), 5% GST -> 900 + 45 = 945.00
    //     Item B = 4  @ 200,  0% disc (200), 18% GST -> 800 + 144 = 944.00
    //     PO total = 1889.00
    const poRes = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
      supplierId,
      poTypeId,
      deliveryDate: '2099-12-31',
      issue: true,
      lines: [
        { itemId: itemA, poQty: '10', rate: '100', discountPct: '10', gstPct: '5', sources: [] },
        { itemId: itemB, poQty: '4', rate: '200', discountPct: '0', gstPct: '18', sources: [] },
      ],
    });
    expect(poRes.status).toBe(201);
    const poId = Number(poRes.body.data.id);
    const poDetail = (await request(app).get(api(`/purchase-orders/${poId}`)).set(auth(adminToken))).body.data;
    const poLines = poDetail.lines as { po_line_id: number; item_code: string }[];
    const poLineA = poLines.find((l) => l.item_code === 'VAL-ITEM-A')!.po_line_id;
    const poLineB = poLines.find((l) => l.item_code === 'VAL-ITEM-B')!.po_line_id;

    // Verify /grn/po-items exposes discount_pct & gst_pct
    const poItemsRes = await request(app).get(api(`/grn/po-items?poId=${poId}`)).set(auth(adminToken));
    expect(poItemsRes.status).toBe(200);
    const poItemA = (poItemsRes.body.data as Record<string, unknown>[]).find((x) => x.item_code === 'VAL-ITEM-A')!;
    expect(Number(poItemA.discount_pct)).toBe(10);
    expect(Number(poItemA.gst_pct)).toBe(5);

    // Partial GRN 1: A = 4 (378.00), B = 1 (236.00) -> 614.00
    const g1 = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO',
      post: true,
      invoiceNo: 'KMPL/469/26-27',
      invoiceDate: '2026-11-24',
      lines: [
        { poLineId: poLineA, itemId: itemA, grnQty: '4' },
        { poLineId: poLineB, itemId: itemB, grnQty: '1' },
      ],
    });
    expect(g1.status).toBe(201);
    const g1Id = Number(g1.body.data.id);

    // Partial GRN 2 (remaining balance): A = 6 (567.00), B = 3 (708.00) -> 1275.00
    const g2 = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO',
      post: true,
      invoiceNo: 'BILL-2026-002',
      invoiceDate: '2026-11-28',
      lines: [
        { poLineId: poLineA, itemId: itemA, grnQty: '6' },
        { poLineId: poLineB, itemId: itemB, grnQty: '3' },
      ],
    });
    expect(g2.status).toBe(201);
    const g2Id = Number(g2.body.data.id);

    // Check list API returns Bill No., Bill Date, and distinct proportional GRN Values
    const listRes = await request(app).get(api(`/grn?poId=${poId}`)).set(auth(adminToken));
    expect(listRes.status).toBe(200);
    const rows = listRes.body.data as Record<string, unknown>[];
    const row1 = rows.find((r) => Number(r.id) === g1Id)!;
    const row2 = rows.find((r) => Number(r.id) === g2Id)!;

    expect(row1.invoice_no).toBe('KMPL/469/26-27');
    expect(String(row1.invoice_date).slice(0, 10)).toBe('2026-11-24');
    expect(Number(row1.total_amount)).toBe(614);

    expect(row2.invoice_no).toBe('BILL-2026-002');
    expect(String(row2.invoice_date).slice(0, 10)).toBe('2026-11-28');
    expect(Number(row2.total_amount)).toBe(1275);

    // Cumulative GRN values equal full PO value (1889.00)
    expect(Number(row1.total_amount) + Number(row2.total_amount)).toBe(Number(poDetail.grand_total));
    expect(Number(listRes.body.meta.totals.totalAmount)).toBe(1889);

    // Even if grn_lines.rate on row1 was corrupted/zeroed (as in legacy sheet sync), GET /grn & /grn/:id recover PO line rate + GST
    await query('UPDATE grn_lines SET rate = 0 WHERE grn_id = $1', [g1Id]);
    const g1Detail = await request(app).get(api(`/grn/${g1Id}`)).set(auth(adminToken));
    expect(g1Detail.status).toBe(200);
    const dLines = g1Detail.body.data.lines as Record<string, unknown>[];
    expect(Number(dLines[0]!.rate)).toBe(90);
    expect(Number(dLines[0]!.gst_pct)).toBe(5);
    expect(Number(dLines[0]!.gst_amount)).toBe(18);
    expect(Number(dLines[0]!.amount)).toBe(378);
    expect(Number(dLines[1]!.amount)).toBe(236);
  });
});
