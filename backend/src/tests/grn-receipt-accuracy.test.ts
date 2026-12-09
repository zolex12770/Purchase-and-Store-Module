/**
 * Integration tests — what one GRN may take from a purchase order line (W2, 2026-10-19).
 *
 *   1. One PO line may be received on several lines of one GRN (two lots, two
 *      batches), but together they may take no more than the line has
 *      outstanding. Each line used to be checked on its own, so 6 + 6 of 10
 *      outstanding was saved and posted as 12 received: on create, on a draft
 *      edit, on lines added to a posted GRN, and on posting a draft whose
 *      lines fitted when it was saved but no longer do together.
 *   2. Every line keeps its own PO line; partial receipts and a second GRN on
 *      the same PO leave per-line balances that add up.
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
let uomId = 0;
let supplierId = 0;
let poTypeId = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

const stockOf = async (itemId: number) =>
  Number((await query<{ q: string }>('SELECT live_stock_qty AS q FROM items WHERE id = $1', [itemId]))[0]!.q);
const ledgerRowsOf = async (itemId: number) =>
  Number((await query<{ n: string }>('SELECT COUNT(*) AS n FROM stock_ledger WHERE item_id = $1', [itemId]))[0]!.n);
const grnCount = async () => Number((await query<{ n: string }>('SELECT COUNT(*) AS n FROM grn_headers'))[0]!.n);
const balanceOf = async (poLineId: number) => (await query<{ received_qty: string; pending_grn_qty: string }>(
  'SELECT received_qty, pending_grn_qty FROM v_po_line_balance WHERE po_line_id = $1', [poLineId],
))[0]!;

async function mkItem(code: string): Promise<number> {
  const r = await request(app).post(api('/items')).set(auth(adminToken))
    .send({ itemCode: code, itemDescription: `GRN accuracy test ${code}`, uomId, standardRate: '10' });
  expect(r.status).toBe(201);
  return Number(r.body.data.id);
}

/** An issued PO of one line per item, and its PO line ids in that order. */
async function issuedPo(lines: { itemId: number; qty: string }[]): Promise<{ id: number; lineIds: number[] }> {
  const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
    supplierId, poTypeId, issue: true,
    lines: lines.map((l) => ({ itemId: l.itemId, poQty: l.qty, rate: '10', discountPct: '0', sources: [] })),
  });
  expect(po.status).toBe(201);
  const id = Number(po.body.data.id);
  const detail = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth(adminToken))).body.data;
  return { id, lineIds: (detail.lines as { po_line_id: number }[]).map((l) => Number(l.po_line_id)) };
}

const createGrn = (lines: Record<string, unknown>[], post = true) =>
  request(app).post(api('/grn')).set(auth(adminToken)).send({ mode: 'PO', post, lines });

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
  poTypeId = await typeLookup('PO_TYPE', 'TGRNACC-PT', 'GRN Accuracy PO Type');
  uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  const s = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'GRN Accuracy Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  expect(s.status).toBe(201);
  supplierId = Number(s.body.data.id);
});

afterAll(async () => { await closeDb?.(); });

/* ── 1. One PO line on several lines of one GRN ─────────────────────────────── */

describe('one PO line on several lines of one GRN', () => {
  it('may be received in two lots that together fit what is outstanding', async () => {
    const item = await mkItem('TGRNACC-LOTS');
    const po = await issuedPo([{ itemId: item, qty: '10' }]);
    const r = await createGrn([
      { poLineId: po.lineIds[0], grnQty: '6', batchNo: 'LOT-A' },
      { poLineId: po.lineIds[0], grnQty: '4', batchNo: 'LOT-B' },
    ]);
    expect(r.status).toBe(201);
    expect(await balanceOf(po.lineIds[0]!)).toEqual({ received_qty: '10.0000', pending_grn_qty: '0.0000' });
    expect(await stockOf(item)).toBe(10);
    expect(await ledgerRowsOf(item)).toBe(2);
    const lines = (await request(app).get(api(`/grn/${r.body.data.id}`)).set(auth(adminToken))).body.data.lines as { po_line_id: number }[];
    expect(lines.map((l) => Number(l.po_line_id))).toEqual([po.lineIds[0], po.lineIds[0]]);
  });

  it('is refused on create when its lines together take more than is outstanding, and nothing is saved', async () => {
    const item = await mkItem('TGRNACC-OVER');
    const po = await issuedPo([{ itemId: item, qty: '10' }]);
    const grns = await grnCount();
    for (const post of [true, false]) {
      const r = await createGrn([
        { poLineId: po.lineIds[0], grnQty: '6' },
        { poLineId: po.lineIds[0], grnQty: '6' },
      ], post);
      // Owner rule 3-Dec-2026 (migration 121): refused unless the excess is confirmed with a reason.
      expect(r.status).toBe(409);
      expect(r.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
      expect(r.body.error.message).toMatch(/more than once/i);
      expect(r.body.error.message).toMatch(/12/);
      expect(r.body.error.message).toMatch(/only 10(\.0+)? is outstanding/i);
    }
    expect(await grnCount()).toBe(grns);
    expect(await balanceOf(po.lineIds[0]!)).toEqual({ received_qty: '0.0000', pending_grn_qty: '10.0000' });
    expect(await stockOf(item)).toBe(0);
    expect(await ledgerRowsOf(item)).toBe(0);
  });

  it('is refused on a draft edit that repeats the line beyond what is outstanding', async () => {
    const item = await mkItem('TGRNACC-DRAFT');
    const po = await issuedPo([{ itemId: item, qty: '10' }]);
    const draft = await createGrn([{ poLineId: po.lineIds[0], grnQty: '6' }], false);
    expect(draft.status).toBe(201);
    const r = await request(app).put(api(`/grn/${draft.body.data.id}`)).set(auth(adminToken)).send({
      mode: 'PO', post: true, lines: [{ poLineId: po.lineIds[0], grnQty: '6' }, { poLineId: po.lineIds[0], grnQty: '6' }],
    });
    expect(r.status).toBe(409);
    expect(r.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
    expect(r.body.error.message).toMatch(/more than once/i);
    // The draft is as it was saved: one line of 6, nothing received.
    const after = (await request(app).get(api(`/grn/${draft.body.data.id}`)).set(auth(adminToken))).body.data;
    expect(after.status).toBe('DRAFT');
    expect(after.lines).toHaveLength(1);
    expect(await balanceOf(po.lineIds[0]!)).toEqual({ received_qty: '0.0000', pending_grn_qty: '10.0000' });
    expect(await stockOf(item)).toBe(0);
  });

  it('is refused on posting a draft whose lines fitted when it was saved but no longer fit together', async () => {
    const item = await mkItem('TGRNACC-POSTLATE');
    const po = await issuedPo([{ itemId: item, qty: '10' }]);
    // Saved while 10 was outstanding: 4 + 4 fits.
    const draft = await createGrn([
      { poLineId: po.lineIds[0], grnQty: '4' },
      { poLineId: po.lineIds[0], grnQty: '4' },
    ], false);
    expect(draft.status).toBe(201);
    // Another receipt takes 5 of it meanwhile: 5 is left, and each 4 alone still fits.
    expect((await createGrn([{ poLineId: po.lineIds[0], grnQty: '5' }])).status).toBe(201);
    const r = await request(app).post(api(`/grn/${draft.body.data.id}/post`)).set(auth(adminToken)).send({});
    expect(r.status).toBe(409);
    expect(r.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
    expect(r.body.error.message).toMatch(/more than once/i);
    expect(await balanceOf(po.lineIds[0]!)).toEqual({ received_qty: '5.0000', pending_grn_qty: '5.0000' });
    expect(await stockOf(item)).toBe(5);
    expect((await query<{ status: string }>('SELECT status FROM grn_headers WHERE id = $1', [draft.body.data.id]))[0]!.status).toBe('DRAFT');
  });

  it('is refused when lines added to a posted GRN together take more than is outstanding', async () => {
    const item = await mkItem('TGRNACC-ADDED');
    const other = await mkItem('TGRNACC-ADDED-B');
    const po = await issuedPo([{ itemId: item, qty: '10' }, { itemId: other, qty: '3' }]);
    const posted = await createGrn([{ poLineId: po.lineIds[1], grnQty: '3' }]);
    expect(posted.status).toBe(201);
    const existing = (await request(app).get(api(`/grn/${posted.body.data.id}`)).set(auth(adminToken))).body.data.lines[0];
    const r = await request(app).put(api(`/grn/${posted.body.data.id}`)).set(auth(adminToken)).send({
      mode: 'PO', post: true,
      lines: [
        { id: existing.id, poLineId: po.lineIds[1], grnQty: '3' },
        { poLineId: po.lineIds[0], grnQty: '7' },
        { poLineId: po.lineIds[0], grnQty: '7' },
      ],
    });
    expect(r.status).toBe(409);
    expect(r.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
    expect(r.body.error.message).toMatch(/more than once/i);
    expect(await balanceOf(po.lineIds[0]!)).toEqual({ received_qty: '0.0000', pending_grn_qty: '10.0000' });
    expect(await stockOf(item)).toBe(0);
  });
});

/* ── 1b. Accepted and rejected quantities on a GRN line ─────────────────────── */

describe('accepted and rejected quantities on a GRN line', () => {
  const direct = (line: Record<string, unknown>) =>
    request(app).post(api('/grn')).set(auth(adminToken)).send({ mode: 'DIRECT', supplierId, post: true, lines: [{ rate: '10', ...line }] });

  it('are refused above the received quantity, below zero, or rejected without accepted; nothing is saved or stocked', async () => {
    const item = await mkItem('TGRNACC-SPLIT-BAD');
    const grns = await grnCount();
    const cases: [Record<string, unknown>, string, RegExp][] = [
      // Accepted alone above the received quantity went into stock as accepted: 15 in for 10 received.
      [{ grnQty: '10', acceptedQty: '15' }, 'acceptedQty', /more than the received quantity/i],
      [{ grnQty: '10', acceptedQty: '-1' }, 'acceptedQty', /cannot be negative/i],
      [{ grnQty: '10', rejectedQty: '12' }, 'rejectedQty', /more than the received quantity/i],
      // Rejected alone left the accepted quantity unset, so all 10 went into stock, the 3 rejected too.
      [{ grnQty: '10', rejectedQty: '3' }, 'acceptedQty', /accepted quantity too/i],
    ];
    for (const [line, field, message] of cases) {
      const r = await direct({ itemId: item, ...line });
      expect(r.status, JSON.stringify(line)).toBe(422);
      const issue = (r.body.error.issues as { field: string; message: string }[]).find((i) => i.field === `lines.0.${field}`);
      expect(issue?.message, JSON.stringify(r.body.error)).toMatch(message);
    }
    expect(await grnCount()).toBe(grns);
    expect(await stockOf(item)).toBe(0);
    expect(await ledgerRowsOf(item)).toBe(0);
  });

  it('a split that adds up puts only the accepted quantity into stock, and accepted alone is still taken as it was', async () => {
    const item = await mkItem('TGRNACC-SPLIT-OK');
    expect((await direct({ itemId: item, grnQty: '10', acceptedQty: '8', rejectedQty: '2' })).status).toBe(201);
    expect(await stockOf(item)).toBe(8);
    expect((await direct({ itemId: item, grnQty: '5', acceptedQty: '5' })).status).toBe(201);
    expect((await direct({ itemId: item, grnQty: '4', rejectedQty: '0' })).status).toBe(201);
    expect(await stockOf(item)).toBe(17);
  });
});

/* ── 2. Line-level balances across partial receipts and several GRNs ─────────── */

describe('line-level balances', () => {
  it('a partial GRN and a second GRN on one PO, and one GRN over two POs with chosen lines only', async () => {
    const a = await mkItem('TGRNACC-BAL-A');
    const b = await mkItem('TGRNACC-BAL-B');
    const c = await mkItem('TGRNACC-BAL-C');
    const po1 = await issuedPo([{ itemId: a, qty: '10' }, { itemId: b, qty: '8' }]);
    const po2 = await issuedPo([{ itemId: c, qty: '5' }, { itemId: a, qty: '4' }]);

    // GRN 1: part of PO1 line 1 only.
    const g1 = await createGrn([{ poLineId: po1.lineIds[0], grnQty: '3' }]);
    expect(g1.status).toBe(201);
    expect(g1.body.data.po_id).toBe(po1.id);
    // GRN 2: chosen lines of both POs: the rest of PO1 line 1, part of PO2 line 1; PO1 line 2 and PO2 line 2 left out.
    const g2 = await createGrn([{ poLineId: po1.lineIds[0], grnQty: '7' }, { poLineId: po2.lineIds[0], grnQty: '2' }]);
    expect(g2.status).toBe(201);
    expect(g2.body.data.po_id).toBeNull(); // two POs: the header names none, every line names its own

    const lines = (await request(app).get(api(`/grn/${g2.body.data.id}`)).set(auth(adminToken))).body.data.lines as
      { po_line_id: number; po_id: number }[];
    expect(lines.map((l) => [Number(l.po_line_id), Number(l.po_id)])).toEqual([[po1.lineIds[0], po1.id], [po2.lineIds[0], po2.id]]);

    expect(await balanceOf(po1.lineIds[0]!)).toEqual({ received_qty: '10.0000', pending_grn_qty: '0.0000' });
    expect(await balanceOf(po1.lineIds[1]!)).toEqual({ received_qty: '0.0000', pending_grn_qty: '8.0000' });
    expect(await balanceOf(po2.lineIds[0]!)).toEqual({ received_qty: '2.0000', pending_grn_qty: '3.0000' });
    expect(await balanceOf(po2.lineIds[1]!)).toEqual({ received_qty: '0.0000', pending_grn_qty: '4.0000' });
    const status = async (id: number) => (await query<{ status: string }>('SELECT status FROM purchase_order_headers WHERE id = $1', [id]))[0]!.status;
    expect(await status(po1.id)).toBe('PARTIALLY_RECEIVED');
    expect(await status(po2.id)).toBe('PARTIALLY_RECEIVED');
    // Item A came 3 + 7 on PO1; its PO2 line was not received.
    expect(await stockOf(a)).toBe(10);
    expect(await stockOf(c)).toBe(2);
    expect(await stockOf(b)).toBe(0);
  });
});
