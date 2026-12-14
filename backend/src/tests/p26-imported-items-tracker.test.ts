/**
 * P26 — Imported Items Inventory Movement, History & Monthly Trend Tracker:
 *   - Strict Imported Items master scope (non-imported items excluded, master duplicates flagged)
 *   - Priority 1 (Purchase C1/C2) -> Priority 2 (Inventory Fallback / ERP Live) deduplication + discrepancy flagging
 *   - Separate INWARD / OUTWARD / ADJUSTMENT classification
 *   - Monthly trends with honest Incomplete Stock History when opening/outward is missing
 *   - Transparent Outward-only consumption & Suggested levels (no invented lead time)
 *   - Preservation of Manual Min / Max / Reorder / Remarks across syncs + Sheet1 preservation
 *   - Live HTTP endpoints + valid multi-tab ExcelJS XLSX export verification
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import request from 'supertest';
import type { Express } from 'express';
import {
  IMPORTED_DEST_SPREADSHEET_ID,
  IMPORTED_MASTER_SPREADSHEET_ID,
  PURCHASE_SOURCE_1_SPREADSHEET_ID,
  PURCHASE_SOURCE_2_SPREADSHEET_ID,
  type Cell,
} from '../modules/imported-items/matcher.js';
import {
  clearImportedItemsSourceCacheForTests,
  DEST_TABS,
  setImportedItemsSheetsClientForTests,
  syncImportedItemsTracker,
  type ImportedItemsSheetsClient,
} from '../modules/imported-items/sync.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let q: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let adminToken = '';
let adminUserId = 0;
let uomId = 0;
let imp1ErpId = 0;
let imp2ErpId = 0;
let nonImpErpId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

class InMemoryImportedSheets implements ImportedItemsSheetsClient {
  public books = new Map<string, Map<string, Cell[][]>>();

  constructor() {
    this.books.set(IMPORTED_DEST_SPREADSHEET_ID, new Map([['Sheet1', [['Existing Sheet1 Data — Must Never Be Lost']]]]));
  }

  async batchGet(spreadsheetId: string, ranges: string[]) {
    const book = this.books.get(spreadsheetId) ?? new Map<string, Cell[][]>();
    const out = new Map<string, Cell[][]>();
    for (const rng of ranges) {
      const bang = rng.indexOf('!');
      const rawTab = (bang >= 0 ? rng.slice(0, bang) : rng).replace(/^'|'$/g, '').replace(/''/g, "'");
      const rows = book.get(rawTab) ?? [];
      // Match slice if A4:AB or A7:AZ or A2:AQ
      const m = /!A(\d+):/.exec(rng);
      const startRow = m ? Number(m[1]) : 1;
      out.set(rng, startRow > 1 ? rows.slice(startRow - 1) : rows);
    }
    return out;
  }

  async ensureTabs(spreadsheetId: string, specs: Array<{ title: string }>) {
    if (!this.books.has(spreadsheetId)) this.books.set(spreadsheetId, new Map());
    const book = this.books.get(spreadsheetId)!;
    for (const s of specs) {
      if (!book.has(s.title)) book.set(s.title, []);
    }
  }

  async clearRanges(spreadsheetId: string, ranges: string[]) {
    const book = this.books.get(spreadsheetId);
    if (!book) return;
    for (const rng of ranges) {
      const bang = rng.indexOf('!');
      const rawTab = (bang >= 0 ? rng.slice(0, bang) : rng).replace(/^'|'$/g, '').replace(/''/g, "'");
      book.set(rawTab, []);
    }
  }

  async batchUpdate(spreadsheetId: string, data: Array<{ range: string; values: Array<Array<string | number>> }>) {
    if (!this.books.has(spreadsheetId)) this.books.set(spreadsheetId, new Map());
    const book = this.books.get(spreadsheetId)!;
    for (const d of data) {
      const bang = d.range.indexOf('!');
      const rawTab = (bang >= 0 ? d.range.slice(0, bang) : d.range).replace(/^'|'$/g, '').replace(/''/g, "'");
      const m = /^([A-Z]+)(\d+)/.exec(d.range.slice(bang + 1));
      const c1 = m ? m[1]!.charCodeAt(0) - 65 : 0;
      const r1 = m ? Number(m[2]) - 1 : 0;
      const grid = book.get(rawTab) ?? [];
      for (let i = 0; i < d.values.length; i += 1) {
        const rr = r1 + i;
        while (grid.length <= rr) grid.push([]);
        const row = grid[rr]!;
        const vals = d.values[i]!;
        for (let j = 0; j < vals.length; j += 1) {
          while (row.length <= c1 + j) row.push('');
          row[c1 + j] = vals[j]!;
        }
      }
      book.set(rawTab, grid);
    }
  }
}

const mockSheets = new InMemoryImportedSheets();

async function signInAndRotate(employeeId: string, initial: string, next: string): Promise<string> {
  let token = '';
  for (const pw of [initial, next]) {
    const r = await request(app).post('/api/v1/auth/login').send({ employeeId, password: pw });
    if (r.status === 200) { token = r.body.data.accessToken; break; }
  }
  const me = await request(app).get('/api/v1/auth/me').set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(token))
      .send({ currentPassword: initial, newPassword: next });
    const r2 = await request(app).post('/api/v1/auth/login').send({ employeeId, password: next });
    token = r2.body.data.accessToken;
  }
  return token;
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  const db = await import('../db/index.js');
  q = db.query as typeof q;

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();

  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');
  const me = await request(app).get('/api/v1/auth/me').set(auth(adminToken));
  adminUserId = Number(me.body.data.id);

  const lookups = await request(app).get('/api/v1/lookups/options').set(auth(adminToken));
  uomId = Number(lookups.body.data.UOM[0].id);

  const mkItem = async (code: string, desc: string, spec: string) => {
    const r = await request(app).post('/api/v1/items').set(auth(adminToken))
      .send({ itemCode: code, itemDescription: desc, itemSpecification: spec, uomId, standardRate: '50' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return Number(r.body.data.id);
  };
  imp1ErpId = await mkItem('IMP-001', 'Imported Grease XL', 'Grade 2 USA Spec');
  imp2ErpId = await mkItem('IMP-002', 'Imported Sleeve YL', '14mm PVC');
  await mkItem('IMP-003', 'Imported Without Moves', 'Special Sensor');
  nonImpErpId = await mkItem('DOM-999', 'Domestic Nut', 'Should NOT appear in Imported Tracker');

  // Seed mock Google Sheets A, C1, C2
  const emptyRows = (n: number) => Array.from({ length: n }, () => []);
  mockSheets.books.set(
    IMPORTED_MASTER_SPREADSHEET_ID,
    new Map([[
      'Imported items',
      [
        ...emptyRows(3),
        ['USA', 'IMP-001', 'Imported Grease XL', 'Grease', '60 Days', 150, 'NOS', '', '', 50, 100, '', '', '', '', '', '', '', '', '', '', 'General'],
        ['China', 'IMP-002', 'Imported Sleeve YL', 'Sleeves', '', 20, 'KG', '', '', 10, 20, '', '', '', '', '', '', '', '', '', '', 'Trading'],
        ['China', 'IMP-002', 'Imported Sleeve YL', 'Sleeves', '', 20, 'KG'], // Duplicate row -> flagged as MASTER_DUPLICATE
        ['Germany', 'IMP-003', 'Imported Without Moves', 'Sensors', '30 Days', 0, 'NOS'],
      ],
    ]]),
  );

  // C2 Purchase FMS (starts row 7 = index 6)
  const c2Row = (cols: Record<number, Cell>) => {
    const r: Cell[] = Array(40).fill('');
    for (const [idx, val] of Object.entries(cols)) r[Number(idx)] = val;
    return r;
  };
  mockSheets.books.set(
    PURCHASE_SOURCE_2_SPREADSHEET_ID,
    new Map([[
      'Purchase FMS',
      [
        ...emptyRows(6),
        c2Row({ 2: 1, 3: 'IND-101', 5: 'IMP-001', 6: 'Imported Grease XL', 7: 'NOS', 17: 'US Vendor Inc', 21: 'Grease', 22: 'Maint', 25: 'PO-26-001', 29: '2026-05-10', 30: 'GRN-26-001', 31: 100, 35: 250, 37: 25000 }),
        c2Row({ 2: 2, 3: 'IND-102', 5: 'DOM-999', 6: 'Domestic Nut', 7: 'NOS', 17: 'Local Vendor', 25: 'PO-26-999', 29: '2026-05-12', 30: 'GRN-DOM', 31: 500 }), // Non-imported: MUST BE EXCLUDED!
      ],
    ]]),
  );

  // C1 Purchase Master Sheet (GRN starts row 2 = index 1; P.O DATA starts row 7 = index 6)
  const c1GrnRow = (cols: Record<number, Cell>) => {
    const r: Cell[] = Array(43).fill('');
    for (const [idx, val] of Object.entries(cols)) r[Number(idx)] = val;
    return r;
  };
  mockSheets.books.set(
    PURCHASE_SOURCE_1_SPREADSHEET_ID,
    new Map([
      [
        'GRN',
        [
          [],
          // FY 25-26 historical receipt matched by exact Item Name (since C1 GRN has no item code col)
          c1GrnRow({ 2: 'IND-25-09', 5: 'Imported Grease XL', 18: 'US Vendor Inc', 21: 'PO-25-09', 22: '15/11/2025', 23: 'GRN-25-09', 27: 80, 29: 'NOS', 30: 240, 33: 19200, 41: 'General', 42: 'Maint' }),
        ],
      ],
      ['P.O DATA', [...emptyRows(6)]],
    ]),
  );

  // Seed Inventory Workbooks DB (`inventory_items` & `inventory_transactions`) for IMP-001 (with opening stock + outward + DUPLICATE GRN-26-001!) & IMP-002 (fallback-only GRN!)
  await q(
    `INSERT INTO inventory_items (category, item_id, item_code, item_description, primary_uom, opening_stock_qty, opening_effective_date, live_stock_qty, sheet_adjustment_qty)
     VALUES ('GENERAL', $1, 'IMP-001', 'Imported Grease XL', 'NOS', 100, '2026-04-01', 150, 5),
            ('TRADING', $2, 'IMP-002', 'Imported Sleeve YL', 'KG', 0, NULL, 20, 0)`,
    [imp1ErpId, imp2ErpId],
  );

  await q(
    `INSERT INTO inventory_transactions (txn_no, category, item_id, item_code, txn_type, direction, quantity, uom, balance_qty_after, reference_doc_type, reference_doc_no, department, source_spreadsheet_id, source_tab, source_row_index, txn_date, origin, source_key)
     VALUES
       ('INV-IN-DUP', 'GENERAL', $1, 'IMP-001', 'GRN_INWARD', 'IN', 100, 'NOS', 200, 'GRN', 'GRN-26-001', 'Maint', 'INV_GEN', 'GRN Register', 10, '2026-05-10', 'SHEET', 'k1'),
       ('INV-OUT-1', 'GENERAL', $1, 'IMP-001', 'STORE_ISSUE', 'OUT', 30, 'NOS', 175, 'ISSUE', 'ISS-26-01', 'Power Press', 'INV_GEN', 'Issue Register', 11, '2026-06-15', 'SHEET', 'k2'),
       ('INV-OUT-2', 'GENERAL', $1, 'IMP-001', 'STORE_ISSUE', 'OUT', 25, 'NOS', 150, 'ISSUE', 'ISS-26-02', 'Cutting', 'INV_GEN', 'Issue Register', 12, '2026-08-20', 'SHEET', 'k3'),
       ('INV-IN-FB', 'TRADING', $2, 'IMP-002', 'PURCHASE_INWARD', 'IN', 20, 'KG', 20, 'GRN', 'GRN-TM-FB-1', 'Trading', 'INV_TM', 'Inward Trading', 5, '2026-07-04', 'SHEET', 'k4'),
       ('INV-NON-IMP', 'GENERAL', $3, 'DOM-999', 'STORE_ISSUE', 'OUT', 99, 'NOS', 1, 'ISSUE', 'ISS-DOM', 'Other', 'INV_GEN', 'Issue Register', 99, '2026-06-01', 'SHEET', 'k5')`,
    [imp1ErpId, imp2ErpId, nonImpErpId],
  );

  setImportedItemsSheetsClientForTests(mockSheets);
});

beforeEach(() => {
  clearImportedItemsSourceCacheForTests();
});

afterAll(async () => {
  setImportedItemsSheetsClientForTests(null);
  if (closeDb) await closeDb();
});

describe('P26: Imported Items Inventory Tracker', () => {
  it('syncs master scope, enforces Priority 1 -> Priority 2 dedup, separates adjustments, computes honest trends, preserves manual levels, and exports valid XLSX', async () => {
    const syncRes = await syncImportedItemsTracker({ forceFreshSourceRead: true });
    expect(syncRes.totalMasterRows).toBe(4);
    expect(syncRes.uniqueImportedItems).toBe(3); // IMP-001, IMP-002, IMP-003 (DOM-999 excluded!)
    expect(syncRes.matchedInPurchase).toBe(1); // IMP-001
    expect(syncRes.usedInventoryFallback).toBe(1); // IMP-002
    expect(syncRes.destinationUpdated).toBe(true);

    // Check Destination Sheet tabs & Sheet1 preservation
    const destBook = mockSheets.books.get(IMPORTED_DEST_SPREADSHEET_ID)!;
    expect(destBook.get('Sheet1')![0]![0]).toBe('Existing Sheet1 Data — Must Never Be Lost');
    expect(destBook.has(DEST_TABS.MASTER)).toBe(true);
    expect(destBook.has(DEST_TABS.HISTORY)).toBe(true);
    expect(destBook.has(DEST_TABS.TREND)).toBe(true);
    expect(destBook.has(DEST_TABS.PLANNING)).toBe(true);
    expect(destBook.has(DEST_TABS.EXCEPTIONS)).toBe(true);

    // Verify GRN-26-001 was NOT double-counted across C2 Purchase FMS and Inventory Sheet
    const txnsRes = await request(app).get('/api/v1/imported-items/transactions?itemCode=IMP-001').set(auth(adminToken));
    expect(txnsRes.status).toBe(200);
    const imp1Txns = txnsRes.body.data as Array<{ txn_type: string; inward_qty: string; outward_qty: string; adjustment_qty: string; grn_no: string }>;
    const inwards = imp1Txns.filter((t) => t.txn_type === 'INWARD');
    expect(inwards).toHaveLength(2); // GRN-25-09 (C1 2025-11) + GRN-26-001 (C2 2026-05), duplicate INV-IN-DUP skipped!
    expect(imp1Txns.filter((t) => t.txn_type === 'OUTWARD')).toHaveLength(2); // ISS-26-01 + ISS-26-02
    expect(imp1Txns.filter((t) => t.txn_type === 'ADJUSTMENT')).toHaveLength(1); // Stock adjustment +5

    // Domestic item DOM-999 must NEVER appear anywhere
    const domCheck = await q(`SELECT COUNT(*)::int AS n FROM imported_item_transactions WHERE item_code_norm = 'DOM-999'`);
    expect(domCheck[0]!.n).toBe(0);

    // Check honest Monthly Trends for IMP-001: 2025-11 must show NULL opening/closing stock (pre-FY26-27 outward missing), while >= 2026-04 computes running balance!
    const detail1 = await request(app).get('/api/v1/imported-items/items/IMP-001').set(auth(adminToken));
    expect(detail1.status).toBe(200);
    const trends1 = detail1.body.data.trends as Array<{ month_key: string; opening_stock: string | null; closing_stock: string | null; total_inward: string; total_outward: string }>;
    const nov25 = trends1.find((m) => m.month_key === '2025-11');
    expect(nov25).toBeTruthy();
    expect(nov25!.opening_stock).toBeNull();
    expect(nov25!.closing_stock).toBeNull();
    expect(Number(nov25!.total_inward)).toBe(80);
    // Apr-26 starts at opening 100 + adjustment 5 = 105, May-26 +100 = 205, Jun-26 -30 = 175, Aug-26 -25 = 150!
    const aug26 = trends1.find((m) => m.month_key === '2026-08');
    expect(Number(aug26!.closing_stock)).toBe(150);
    expect(Number(detail1.body.data.item.latest_available_stock)).toBe(150);

    // Check IMP-002 without opening stock shows Incomplete Stock History
    const detail2 = await request(app).get('/api/v1/imported-items/items/IMP-002').set(auth(adminToken));
    expect(detail2.body.data.item.stock_completeness_status).toContain('Incomplete');

    // Save Manual Min / Max / Reorder Level & Remarks, then RE-SYNC and confirm manual values survive!
    const savePlan = await request(app).put('/api/v1/imported-items/planning/IMP-001').set(auth(adminToken)).send({
      manualMinLevel: 75,
      manualReorderLevel: 140,
      manualMaxLevel: 300,
      remarks: 'Critical US grease buffer',
    });
    expect(savePlan.status, JSON.stringify(savePlan.body)).toBe(200);
    expect(savePlan.body.data.sheetSynced).toBe(true);

    // Also add a brand new live ERP Stock Ledger outward transaction -> incremental re-sync must capture it and NOT duplicate or erase manual fields
    await q(
      `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, inward_qty, outward_qty, balance_qty, txn_date, created_by, remarks)
       VALUES ($1, 'DIRECT_ISSUE', 'DIRECT_ISSUE', 777, 'DIS-LIVE-01', 0, 10, 140, '2026-12-10', $2, 'Live store issue')`,
      [imp1ErpId, adminUserId],
    );

    const resync = await syncImportedItemsTracker({ forceFreshSourceRead: true });
    expect(resync.totalOutwardTxns).toBe(3); // +1 live issue!

    const afterItem = await request(app).get('/api/v1/imported-items/items/IMP-001').set(auth(adminToken));
    expect(Number(afterItem.body.data.item.manual_min_level)).toBe(75);
    expect(Number(afterItem.body.data.item.manual_reorder_level)).toBe(140);
    expect(Number(afterItem.body.data.item.manual_max_level)).toBe(300);
    expect(afterItem.body.data.item.manual_remarks).toBe('Critical US grease buffer');
    expect(Number(afterItem.body.data.item.latest_available_stock)).toBe(140);

    // Export genuine XLSX workbook & parse all 5 worksheets cleanly
    const xlsxRes = await request(app)
      .get('/api/v1/imported-items/export.xlsx')
      .set(auth(adminToken))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers['content-type']).toContain('spreadsheetml.sheet');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRes.body as Buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Imported Items Master',
      'Complete Transaction History',
      'Monthly Item-Wise Trend',
      'Imported Items Stock Planning',
      'Data Verification & Exceptions',
    ]);
    expect(wb.getWorksheet('Imported Items Master')!.rowCount).toBe(4); // header + 3 items
  });
});
