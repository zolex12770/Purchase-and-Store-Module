/**
 * Integration tests — stock counts and the inventory CSV exports, P0 audit 2026-11.
 *
 *   1. A count adjusted by a quantity ("Adjustment Quantity (Offset Delta)" on the count
 *      screen) takes the quantity entered off the book stock, which is what the screen
 *      shows as its Expected Result before posting; the adjustment stored is the change
 *      in stock, the screen's "Variance (Delta)". Without the quantity it is refused: the
 *      actual stock beside it (the screen's expected result) was read as the offset.
 *   2. A physical count sets the stock to the count. A negative count was read as an
 *      offset (book 10, count -3 posted 7) and is now refused; a negative book stock
 *      counted as that same figure is still cleared to 0, as the screen says.
 *   3. The stock register, movement ledger and category register CSVs keep text a
 *      spreadsheet would run as a formula as text (a leading '), as the GSTIN export
 *      does, and leave quantities as numbers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_API_KEY = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let uomId = 0;

const PASSWORD = 'Count@Test2026';
const REASON = 'Cycle Count Reconciliation';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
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

  let token = await signIn('10221', ['Admin@12345', PASSWORD]);
  const me = await request(app).get(api('/auth/me')).set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post(api('/auth/change-password')).set(auth(token)).send({ currentPassword: 'Admin@12345', newPassword: PASSWORD });
    token = await signIn('10221', [PASSWORD]);
  }
  adminToken = token;
  uomId = Number((await query<{ id: number }>(`SELECT id FROM lookups WHERE category = 'UOM' AND code = 'KG'`))[0]!.id);
});

afterAll(async () => {
  await closeDb?.();
});

const adjust = (body: Record<string, unknown>) =>
  request(app).post(api('/inventory/adjustments')).set(auth(adminToken)).send({ reason: REASON, ...body });
const stockOf = async (itemId: number) =>
  Number((await query<{ live_stock_qty: string }>('SELECT live_stock_qty FROM items WHERE id = $1', [itemId]))[0]!.live_stock_qty);
async function itemWithStock(code: string, stock: string): Promise<number> {
  const res = await request(app).post(api('/items')).set(auth(adminToken)).send({ itemCode: code, itemDescription: `Count test ${code}`, uomId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = Number(res.body.data.id);
  await query('UPDATE items SET live_stock_qty = $2 WHERE id = $1', [id, stock]);
  return id;
}

/* ── 1. Adjusting by a quantity ─────────────────────────────────────────────── */

describe('a count adjusted by a quantity', () => {
  it("takes the quantity entered off the book stock, as the screen's Expected Result shows, and stores the change in stock", async () => {
    const itemId = await itemWithStock('CNT-DELTA-1', '10');
    // What the screen posts for 3 entered against a book stock of 10: its Expected Result
    // (10 - 3 = 7) as the actual stock, the 3 entered, and the book stock it showed. Its
    // "Adjustment Variance (Delta)" reads -3 (Shortfall).
    const res = await adjust({ itemId, mode: 'DELTA', adjustmentQty: 3, actualStockQty: 7, expectedSystemQty: 10 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({ previousStock: '10.0000', newStock: '7.0000', deltaQty: '-3.0000' });
    // The register's "Variance (Delta)" column reads the stored adjustment: -3, as the screen showed.
    expect(await query('SELECT system_stock_qty, actual_stock_qty, adjustment_qty FROM stock_adjustments WHERE id = $1', [res.body.data.id]))
      .toEqual([{ system_stock_qty: '10.0000', actual_stock_qty: '7.0000', adjustment_qty: '-3.0000' }]);
    expect(await query(
      `SELECT inward_qty, outward_qty, balance_qty FROM stock_ledger WHERE item_id = $1 AND txn_type = 'STOCK_ADJUSTMENT'`, [itemId],
    )).toEqual([{ inward_qty: '0.0000', outward_qty: '3.0000', balance_qty: '7.0000' }]);

    // A negative quantity entered is added: the screen shows 7 - (-2) = 9 and +2 (Surplus).
    const back = await adjust({ itemId, mode: 'DELTA', adjustmentQty: -2, actualStockQty: 9, expectedSystemQty: 7 });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    expect(back.body.data).toMatchObject({ previousStock: '7.0000', newStock: '9.0000', deltaQty: '2.0000' });
    expect(await stockOf(itemId)).toBe(9);
  });

  it('clears a negative book stock with the same negative quantity, as the screen\'s hint says', async () => {
    const itemId = await itemWithStock('CNT-DELTA-2', '-0.05');
    const res = await adjust({ itemId, mode: 'DELTA', adjustmentQty: -0.05, actualStockQty: 0, expectedSystemQty: -0.05 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({ previousStock: '-0.0500', newStock: '0.0000', deltaQty: '0.0500' });
  });

  it('is refused without the quantity: the actual stock beside it is not read as the offset', async () => {
    const itemId = await itemWithStock('CNT-DELTA-3', '10');
    // It posted 10 - 7 = 3 where the screen's figures said 7.
    const res = await adjust({ itemId, mode: 'DELTA', actualStockQty: 7, expectedSystemQty: 10 });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('Enter the adjustment quantity to adjust the stock by.');
    expect(await stockOf(itemId)).toBe(10);
    expect(await query('SELECT id FROM stock_adjustments WHERE item_id = $1', [itemId])).toEqual([]);
  });
});

/* ── 2. A physical count ────────────────────────────────────────────────────── */

describe('a physical count', () => {
  it('sets the stock to the count, as the screen posts it', async () => {
    const itemId = await itemWithStock('CNT-TARGET-1', '9');
    const res = await adjust({ itemId, mode: 'TARGET', actualStockQty: 4, expectedSystemQty: 9 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({ previousStock: '9.0000', newStock: '4.0000', deltaQty: '-5.0000' });
  });

  it('is refused when negative, never read as an offset', async () => {
    const itemId = await itemWithStock('CNT-TARGET-2', '10');
    // With an adjustment quantity beside it (which a count does not use) the request passed
    // the request check, and the count of -3 was read as an offset: the stock went to 7.
    for (const adjustmentQty of [0, 5]) {
      const res = await adjust({ itemId, mode: 'TARGET', actualStockQty: -3, adjustmentQty, expectedSystemQty: 10 });
      expect(res.status).toBe(422);
      expect(res.body.error.message).toBe('Physical stock count cannot be negative.');
    }
    // Without one it was, and is, refused at the request check.
    const plain = await adjust({ itemId, actualStockQty: -3 });
    expect(plain.status).toBe(422);
    expect(await stockOf(itemId)).toBe(10);
    expect(await query('SELECT id FROM stock_adjustments WHERE item_id = $1', [itemId])).toEqual([]);
  });

  it('clears a negative book stock to 0: posted as the screen does (0), or as the same negative figure', async () => {
    const itemId = await itemWithStock('CNT-TARGET-3', '-0.05');
    // The screen turns a count of -0.05 against a book stock of -0.05 into its Expected Result, 0.
    const asScreen = await adjust({ itemId, mode: 'TARGET', actualStockQty: 0, expectedSystemQty: -0.05 });
    expect(asScreen.status, JSON.stringify(asScreen.body)).toBe(201);
    expect(asScreen.body.data).toMatchObject({ newStock: '0.0000', deltaQty: '0.0500' });

    await query('UPDATE items SET live_stock_qty = -0.05 WHERE id = $1', [itemId]);
    const asFigure = await adjust({ itemId, mode: 'TARGET', actualStockQty: -0.05, adjustmentQty: 0, expectedSystemQty: -0.05 });
    expect(asFigure.status, JSON.stringify(asFigure.body)).toBe(201);
    expect(asFigure.body.data).toMatchObject({ newStock: '0.0000', deltaQty: '0.0500' });
  });
});

/* ── 3. The inventory CSV exports ───────────────────────────────────────────── */

/** One CSV line's cells, quotes honoured. */
function cells(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** The export's rows as header -> cell maps. */
function rowsOf(text: string): Record<string, string>[] {
  const [head, ...lines] = text.replace(/^﻿/, '').split('\r\n').filter((l) => l.length > 0);
  const headers = cells(head!);
  return lines.map((l) => Object.fromEntries(cells(l).map((c, i) => [headers[i]!, c])));
}

describe('the inventory CSV exports', () => {
  let itemId = 0;
  const get = (path: string) => request(app).get(api(path)).set(auth(adminToken));

  beforeAll(async () => {
    const [row] = await query<{ id: number }>(
      `INSERT INTO items (item_code, item_description, inventory_category, live_stock_qty, is_active)
       VALUES ('+CSV-GUARD-1', '=1+2', 'GENERAL', -2, TRUE) RETURNING id`,
    );
    itemId = Number(row!.id);
  });

  it('the stock register keeps formula text as text and a negative stock as a number', async () => {
    const res = await get(`/inventory/stock/export?itemId=${itemId}`);
    expect(res.status).toBe(200);
    const [row] = rowsOf(res.text);
    expect(row).toMatchObject({ 'Item Code': "'+CSV-GUARD-1", 'Item Description': "'=1+2", Category: 'GENERAL', 'Live Stock': '-2.0000' });
    // On the line itself: the guarded text quoted, the quantity bare.
    expect(res.text).toContain(`"'+CSV-GUARD-1","'=1+2","GENERAL",`);
  });

  it('the movement ledger does the same', async () => {
    const counted = await adjust({ itemId, actualStockQty: 0, expectedSystemQty: -2 });
    expect(counted.status, JSON.stringify(counted.body)).toBe(201);
    const res = await get(`/inventory/ledger/export?itemId=${itemId}`);
    expect(res.status).toBe(200);
    const [row] = rowsOf(res.text);
    expect(row).toMatchObject({
      'Item Code': "'+CSV-GUARD-1", 'Item Description': "'=1+2", 'Movement Type': 'STOCK_ADJUSTMENT',
      'Inward Qty': '2.0000', 'Balance Qty': '0.0000',
    });
  });

  it('a category register does the same, for the sheet-fed text too', async () => {
    await query(
      `INSERT INTO inventory_items (item_id, item_code, item_description, category, live_stock_qty, main_group, rack_id, primary_uom, source_tab)
       VALUES ($1, '@CSVCAT-1', '-1+1', 'RM', -4, '=Group', '+R1', 'Nos', '@Tab')`,
      [itemId],
    );
    const res = await get('/inventory/categories/RM/export?search=CSVCAT');
    expect(res.status).toBe(200);
    const [row] = rowsOf(res.text);
    expect(row).toMatchObject({
      'Item Code': "'@CSVCAT-1", Description: "'-1+1", 'Main Group': "'=Group", UOM: 'Nos', 'Rack ID': "'+R1",
      'Source Tab': "'@Tab", 'Live Stock Qty': '-4.0000',
    });
  });
});
