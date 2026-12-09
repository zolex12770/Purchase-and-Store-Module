/**
 * Inventory sheet write-back (migration 080): ERP stock movements reach the inventory workbooks as marked
 * rows, exactly once, without touching a formula; the inventory sync confirms them instead of importing
 * them again. Owner, 2-Dec-2026: "whatever is issued or whatever GRN is made, its live stock must be
 * updated in all Google Sheets".
 *
 * The workbooks are an in-memory copy that behaves like Google's (USER_ENTERED input, FORMULA and
 * UNFORMATTED reads, rows below the data pre-filled with the Month formula) and computes each item's
 * live stock from its own register rows exactly as the sheets' formulas do, so the writer's live-stock
 * check and the sync's confirmation are exercised for real. The same copy feeds the inventory sync.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Cell, InventorySheetsClient } from '../modules/inventory-writeback/client.js';
import type { CategoryRead } from '../modules/inventory/sync-engine.js';
import type { CategorySheetConfig } from '../modules/inventory/sheet-model.js';
import type { InventoryCategory } from '../domain/inventory.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
// The writer and the sync point at copies, as on a bench (never a live workbook from a non-production server).
const IDS: Record<InventoryCategory, string> = {
  GENERAL: 'TESTCOPY_GENERAL_0000000000000', RM: 'TESTCOPY_RM_000000000000000000', TRADING: 'TESTCOPY_TRADING_0000000000000',
  FG: 'TESTCOPY_FG_000000000000000000', WIP: 'TESTCOPY_WIP_00000000000000000',
};
process.env.INVENTORY_SHEET_IDS = JSON.stringify(IDS);

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let token = '';
let adminId = 0;
let model: typeof import('../modules/inventory/sheet-model.js');
let wbModel: typeof import('../modules/inventory/writeback-model.js');
let worker: typeof import('../modules/inventory-writeback/worker.js');
let engine: typeof import('../modules/inventory/sync-engine.js');
let stock: typeof import('../domain/stock.js');
let db: typeof import('../db/index.js');
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

/* ── an in-memory copy of the inventory workbooks ─────────────────────────── */

const SERIAL0 = Date.UTC(1899, 11, 30);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const col = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const letter = (i: number) => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const blank = (v: Cell | undefined) => v === undefined || v === null || v === '';
const monthOfSerial = (serial: number) => {
  const d = new Date(SERIAL0 + Math.round(serial) * 86_400_000);
  return `${MONTHS[d.getUTCMonth()]}-${String(d.getUTCFullYear() % 100).padStart(2, '0')}`;
};

class Workbook {
  tabs = new Map<string, Map<number, Cell[]>>();
  opening = new Map<string, number>();
  /** Months the live-stock formula leaves out (WIP's K stops at November). */
  uncounted = new Set<string>();
  constructor(readonly category: InventoryCategory) {}
  grid(tab: string) {
    let g = this.tabs.get(tab);
    if (!g) { g = new Map(); this.tabs.set(tab, g); }
    return g;
  }
  set(tab: string, row: number, cells: Record<string, Cell>) {
    const r = [...(this.grid(tab).get(row) ?? [])];
    for (const [c, v] of Object.entries(cells)) r[col(c)] = v;
    this.grid(tab).set(row, Array.from(r, (v) => v ?? ''));
  }
  get(tab: string, row: number, c: string): Cell | undefined { return this.grid(tab).get(row)?.[col(c)]; }
  lastRow(tab: string) { return Math.max(0, ...[...this.grid(tab).entries()].filter(([, r]) => r.some((v) => !blank(v))).map(([n]) => n)); }
  /** A formula cell's computed value: "=MONTH(D)" is TEXT(D, "MMM-YY"); "=LIVE" the row's live stock. */
  value(tab: string, row: number, c: number): Cell {
    const v = this.grid(tab).get(row)?.[c] ?? '';
    if (typeof v !== 'string' || !v.startsWith('=')) return v;
    const m = /^=MONTH\(([A-Z]+)\)$/.exec(v);
    if (m) { const d = this.get(tab, row, m[1]!); return typeof d === 'number' ? monthOfSerial(d) : ''; }
    if (v === '=LIVE') return this.live(String(this.grid(tab).get(row)?.[model.INVENTORY_SHEETS[this.category].stock.codeCol] ?? ''));
    return '';
  }
  /** opening + Σ counted register rows ± + Σ 'Stock Adjustment'!H, as the workbooks' formulas compute it. */
  live(code: string): number {
    const cfg = model.INVENTORY_SHEETS[this.category];
    const counted = new Set(model.financialYearMonths().filter((mo) => !this.uncounted.has(mo)));
    let n = this.opening.get(code) ?? 0;
    for (const m of cfg.movements) {
      for (const [row, r] of this.grid(m.tab)) {
        if (row < m.firstRow || String(r[m.codeCol] ?? '').toUpperCase() !== code.toUpperCase()) continue;
        const month = String(this.value(m.tab, row, m.monthCol));
        const q = Number(r[m.qtyCol]);
        if (!counted.has(month) || !Number.isFinite(q)) continue;
        n += m.direction === 'IN' ? q : -q;
      }
    }
    for (const [row, r] of this.grid('Stock Adjustment')) {
      if (row >= 2 && String(r[3] ?? '').toUpperCase() === code.toUpperCase() && Number.isFinite(Number(r[7]))) n += Number(r[7]);
    }
    return Math.round(n * 10000) / 10000;
  }
  /** The stock tab lists `codes` from the row after its header, live = "=LIVE". */
  listStock(codes: Array<{ code: string; opening: number; uom?: string }>) {
    const s = model.INVENTORY_SHEETS[this.category].stock;
    codes.forEach((c, i) => {
      this.opening.set(c.code, c.opening);
      const cells: Record<string, Cell> = { [letter(s.codeCol)]: c.code, [letter(s.descCol)]: `${c.code} sheet name`, [letter(s.qtyCol)]: '=LIVE' };
      if (s.uomCol !== undefined) cells[letter(s.uomCol)] = c.uom ?? s.defaultUom;
      this.set(s.tab, s.headerRow + 1 + i, cells);
    });
  }
  /** Rows of a tab from `first`, as UNFORMATTED values (the sync's read). */
  rowsFrom(tab: string, first: number): Cell[][] {
    const out: Cell[][] = [];
    for (let row = first; row <= this.lastRow(tab); row += 1) out.push((this.grid(tab).get(row) ?? []).map((_, c) => this.value(tab, row, c)));
    return out;
  }
}

class FakeSheets implements InventorySheetsClient {
  books = new Map<string, Workbook>();
  reads = 0;
  writes = 0;
  /** Runs once just before the next write lands (a person typing in the sheet meanwhile). */
  beforeNextWrite: (() => void) | null = null;
  /** The next read-back of this column reads something else (a write that did not take). */
  corruptNextReadBack: string | null = null;
  constructor() { for (const [c, id] of Object.entries(IDS)) this.books.set(id, new Workbook(c as InventoryCategory)); }
  book(c: InventoryCategory) { return this.books.get(IDS[c])!; }
  private parse(range: string) {
    const m = /^'((?:[^']|'')+)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d+)?)?$/.exec(range);
    if (!m) throw new Error(`bad range ${range}`);
    return { tab: m[1]!.replace(/''/g, "'"), c1: col(m[2]!), r1: Number(m[3]), c2: col(m[4] ?? m[2]!), r2: m[5] ? Number(m[5]) : m[4] ? null : Number(m[3]) };
  }
  async read(spreadsheetId: string, ranges: string[], render: 'FORMULA' | 'VALUES'): Promise<Cell[][][]> {
    this.reads += 1;
    const wb = this.books.get(spreadsheetId)!;
    return ranges.map((range) => {
      const { tab, c1, r1, c2, r2 } = this.parse(range);
      const last = r2 ?? Math.max(r1 - 1, wb.lastRow(tab));
      const rows: Cell[][] = [];
      for (let r = r1; r <= last; r += 1) {
        const row: Cell[] = [];
        for (let c = c1; c <= c2; c += 1) row.push(render === 'FORMULA' ? (wb.grid(tab).get(r)?.[c] ?? '') : wb.value(tab, r, c));
        if (render === 'VALUES' && this.corruptNextReadBack !== null && r2 === r1 && c1 === 0) {
          row[col(this.corruptNextReadBack)] = 'SOMETHING ELSE';
          this.corruptNextReadBack = null;
        }
        while (row.length && blank(row[row.length - 1])) row.pop();
        rows.push(row);
      }
      while (rows.length && rows[rows.length - 1]!.length === 0) rows.pop();
      return rows;
    });
  }
  async write(spreadsheetId: string, cells: Array<{ range: string; value: string }>): Promise<void> {
    if (this.beforeNextWrite) { const f = this.beforeNextWrite; this.beforeNextWrite = null; f(); }
    const wb = this.books.get(spreadsheetId)!;
    for (const c of cells) {
      const { tab, c1, r1 } = this.parse(c.range);
      const raw = c.value;
      let v: Cell;
      if (raw.startsWith("'")) v = raw.slice(1);
      else if (/^-?\d+(\.\d+)?$/.test(raw)) v = Number(raw);
      else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) { const [y, mo, d] = raw.split('-').map(Number); v = Math.round((Date.UTC(y!, mo! - 1, d!) - SERIAL0) / 86_400_000); }
      else v = raw;
      wb.set(tab, r1, { [letter(c1)]: v });
    }
    this.writes += 1;
  }
  /** The inventory sync's read of a workbook. */
  reader = async (cfg: CategorySheetConfig): Promise<CategoryRead> => {
    const wb = this.book(cfg.category);
    const s = cfg.stock;
    const h = model.expectedHeaders(cfg);
    const stockRows: Cell[][] = [];
    const codes: string[] = [];
    for (let row = s.headerRow + 1; row <= wb.lastRow(s.tab); row += 1) {
      stockRows.push((wb.grid(s.tab).get(row) ?? []).map((_, c) => wb.value(s.tab, row, c)));
      codes.push(String(wb.get(s.tab, row, letter(s.codeCol)) ?? ''));
    }
    const adjTotal = (code: string) => wb.rowsFrom('Stock Adjustment', 2)
      .filter((r) => String(r[3] ?? '').toUpperCase() === code.toUpperCase()).reduce((a, r) => a + (Number(r[7]) || 0), 0);
    return {
      stockMain: [h.stock, ...stockRows],
      stockOpening: [[h.opening], ...codes.map((c) => [wb.opening.get(c) ?? 0])],
      stockAdjustment: [[h.adjustment], ...codes.map((c) => [adjTotal(c)])],
      movements: cfg.movements.map((m) => wb.rowsFrom(m.tab, m.firstRow)),
      adjustments: wb.rowsFrom('Stock Adjustment', 2),
      movementHeaders: h.movements,
      adjustmentHeader: h.adjustments,
      ranges: engine.rangesFor(cfg),
    };
  };
}

const sheets = new FakeSheets();
const GENERAL_ISSUES = 'Issue Register (Store Outward Entry)';

/** Rows below the data carry the sheet's own formulas, as on the live workbooks (Month R, Status S). */
function prefillFormulas(c: InventoryCategory, tab: string, from: number, to: number, cells: (row: number) => Record<string, Cell>) {
  for (let row = from; row <= to; row += 1) sheets.book(c).set(tab, row, cells(row));
}

/** The last Issue Register row with an issue number or an item code (rows below carry only formulas). */
const lastDataRow = () => Math.max(...[...sheets.book('GENERAL').grid(GENERAL_ISSUES).entries()]
  .filter(([, r]) => !blank(r[1]) || !blank(r[6])).map(([n]) => n));
const sync = (c: InventoryCategory) => engine.syncCategoryFromSheet(c, { reader: sheets.reader, userId: null });
const pass = () => worker.runInventoryWritebackPass();
const entry = async (where: string, params: unknown[] = []) => (await query<Json>(
  `SELECT id, movement_key, movement_type, marker, status, decision_code, category, tab, sheet_row, signed_qty::float8 AS qty,
          last_error, verify, attempts, written_at, confirmed_via, reverses_id
     FROM inventory_sheet_outbox WHERE ${where} ORDER BY id DESC LIMIT 1`, params))[0];
const itemStock = async (code: string) =>
  Number((await query<{ q: string }>('SELECT live_stock_qty AS q FROM items WHERE item_code = $1', [code]))[0]?.q);
const uomId = async (code: string) => Number((await query<{ id: string }>(`SELECT id FROM lookups WHERE category = 'UOM' AND code = $1`, [code]))[0]!.id);
async function newItem(code: string, uom = 'NOS'): Promise<number> {
  return Number((await query<{ id: string }>(
    `INSERT INTO items (item_code, item_description, inventory_category, live_stock_qty, is_active, uom_id)
     VALUES ($1, $2, 'GENERAL', 0, TRUE, $3) RETURNING id`, [code, `${code} item`, await uomId(uom)],
  ))[0]!.id);
}
const setSwitches = (enabled: boolean, categories: Partial<Record<InventoryCategory, boolean>>) => query(
  `UPDATE app_settings SET value = CASE key WHEN 'inventory_sheet_writeback.enabled' THEN $1::jsonb ELSE $2::jsonb END
    WHERE key IN ('inventory_sheet_writeback.enabled', 'inventory_sheet_writeback.categories')`,
  [JSON.stringify(enabled), JSON.stringify({ GENERAL: false, RM: false, TRADING: false, FG: false, WIP: false, ...categories })],
);
async function directIssue(itemId: number, qty: number, date = '2026-12-02'): Promise<{ id: number; issueNo: string }> {
  const res = await request(app).post(api('/inventory/direct-issues')).set(auth(token)).send({
    recipientUserId: adminId, issueDate: date, purpose: 'Write-back test', lines: [{ itemId, issueQty: qty }],
  });
  expect(res.status).toBe(201);
  return { id: Number(res.body.data.id), issueNo: res.body.data.issueNo };
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  db = await import('../db/index.js');
  model = await import('../modules/inventory/sheet-model.js');
  wbModel = await import('../modules/inventory/writeback-model.js');
  worker = await import('../modules/inventory-writeback/worker.js');
  engine = await import('../modules/inventory/sync-engine.js');
  stock = await import('../domain/stock.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  await query(`UPDATE app_settings SET value = 'true'::jsonb WHERE key = 'google_sync.enabled'`);
  (await import('../modules/inventory-writeback/client.js')).setInventorySheetsClientForTests(sheets);
  app = createApp();
  const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  token = login.body.data.accessToken;
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);

  // General: three issues typed by the store, then rows pre-filled with the Month and Status formulas.
  const g = sheets.book('GENERAL');
  g.listStock([{ code: 'WB-G1', opening: 50 }, { code: 'WB-G2', opening: 20 }, { code: 'WB-G3', opening: 30 },
    { code: 'WB-G4', opening: 40 }, { code: 'WB-G5', opening: 10 }, { code: 'WB-GRN', opening: 0 }]);
  for (const [row, code, qty] of [[7, 'WB-G1', 5], [8, 'WB-G2', 2], [9, 'WB-G1', 1]] as const) {
    g.set(GENERAL_ISSUES, row, {
      B: `ISS0100${row}`, D: 46351, E: 'Consumption - Issue', F: 1, G: code, H: `${code} sheet name`, J: 'General Store',
      L: 'Maintenance', N: qty, O: 'NOS', R: '=MONTH(D)', S: '=STATUS',
    });
  }
  prefillFormulas('GENERAL', GENERAL_ISSUES, 10, 60, () => ({ R: '=MONTH(D)', S: '=STATUS' }));
  // 'Stock Adjustment': Sr No typed and the Item Name lookup pre-filled in every row.
  prefillFormulas('GENERAL', 'Stock Adjustment', 2, 40, (row) => ({ A: row - 1, E: '=ITEMNAME' }));
  // RM: the outward register with its per-row formulas below the data.
  const rm = sheets.book('RM');
  rm.listStock([{ code: 'WB-RM1', opening: 500 }]);
  rm.set('RM Outward', 8, { B: '=LIVEDATE', C: '=MONTH(E)', D: '=WEEK', E: 46350, F: 'Cutting Issue', G: 'WB-RM1', I: 46.5, J: 'CT1', K: 'CT37', M: '=x', N: '=y', P: '=z' });
  prefillFormulas('RM', 'RM Outward', 9, 40, () => ({ B: '=LIVEDATE', C: '=MONTH(E)', D: '=WEEK', M: '=x', N: '=y', P: '=z' }));
  // WIP: its live-stock formula adds April to November only (found 1-Dec-2026).
  const wip = sheets.book('WIP');
  wip.listStock([{ code: 'WB-W1', opening: 100 }]);
  wip.uncounted = new Set(['Dec-26', 'Jan-27', 'Feb-27', 'Mar-27']);
  prefillFormulas('WIP', 'Outward WIP', 8, 30, () => ({ B: '=MONTH(C)' }));

  for (const [code, uom] of [['WB-G1', 'NOS'], ['WB-G2', 'NOS'], ['WB-G3', 'NOS'], ['WB-G4', 'NOS'], ['WB-G5', 'NOS'], ['WB-GRN', 'NOS'], ['WB-RM1', 'KG'], ['WB-W1', 'NOS']]) {
    await newItem(code!, uom);
  }
  for (const c of ['GENERAL', 'RM', 'WIP'] as const) expect((await sync(c)).status).toBe('SUCCESS');
  expect(await itemStock('WB-G1')).toBe(44);
  await setSwitches(true, { GENERAL: true, RM: true, WIP: true });
});

afterAll(async () => {
  (await import('../modules/inventory-writeback/client.js')).setInventorySheetsClientForTests(null);
  await closeDb?.();
});

/* ── the write model ──────────────────────────────────────────────────────── */

describe('Only typed columns are ever written', () => {
  it('no allowlisted cell is an array, formula or computed column, and formula tabs are never targets', () => {
    const cells = (c: InventoryCategory) => wbModel.writableCells(c);
    const gen = cells('GENERAL').get(GENERAL_ISSUES)!;
    for (const c of ['A', 'C', 'I', 'K', 'M', 'S']) expect(gen.has(c)).toBe(false); // Sr no, Main Group (array), Status
    // R (Month) only as text where a row has no Month formula (chooseRows reports which rows have one).
    expect([...gen].sort()).toEqual(['B', 'D', 'E', 'F', 'G', 'H', 'J', 'L', 'N', 'O', 'P', 'Q', 'R'].sort());
    const rm = cells('RM').get('RM Outward')!;
    for (const c of ['B', 'D', 'H', 'M', 'N', 'O', 'P', 'Q']) expect(rm.has(c)).toBe(false); // H Item Name, O Rate, Q Category are arrays
    expect(rm.has('C')).toBe(true); // Month: written as text only where the row has no formula
    const tr = cells('TRADING').get('Outward Trading ')!;
    for (const c of ['A', 'F', 'G', 'H', 'K', 'L', 'M']) expect(tr.has(c)).toBe(false);
    for (const c of ['A', 'E']) expect(cells('GENERAL').get('Stock Adjustment')!.has(c)).toBe(false); // Sr No, Item Name lookup
    expect(cells('GENERAL').has('GRN Register (Store Inward Entry)')).toBe(false);
    expect(cells('RM').has('GRN Inward')).toBe(false);
    expect(cells('FG').has('Inward FG ')).toBe(false);
  });

  it('takes rows only after the last row anyone typed in, keeps the Month formula, and never passes the counted range', () => {
    const spec = wbModel.WRITE_MODEL.GENERAL.outward as import('../modules/inventory/writeback-model.js').RegisterSpec;
    const empty = () => { const r: Cell[] = []; r[17] = '=MONTH(D)'; return r; };
    const window: Cell[][] = [empty(), empty(), empty(), empty()];
    window[1]![3] = 46358; // someone has typed a date in the second row, nothing else yet
    const choice = wbModel.chooseRows(spec, window, 100, 2);
    expect(choice.rows).toEqual([102, 103]);
    expect(choice.monthHasFormula).toEqual([true, true]);
    const trading = wbModel.WRITE_MODEL.TRADING.outward as import('../modules/inventory/writeback-model.js').RegisterSpec;
    expect(wbModel.chooseRows(trading, [[], []], 1011, 2)).toMatchObject({ rows: [1011], blocked: expect.stringContaining('1011') });
    const cells = wbModel.rowCells(spec, {
      type: 'DIRECT_ISSUE', marker: 'ERP-DIR-1/1', itemCode: 'X1', signedQty: -3, docNo: 'DIR-1', lineRef: '1', docDate: '2026-12-02', details: {},
    }, false);
    expect(cells.get('N')!.write).toBe('3');          // an issue register holds the quantity taken out
    expect(cells.get('R')!.write).toBe("'Dec-26");    // no Month formula on the row: written as text
    expect(cells.get('B')!.write).toBe("'ERP-DIR-1/1");
  });
});

/* ── the outbox ───────────────────────────────────────────────────────────── */

describe('Every ERP stock movement is recorded in its own transaction', () => {
  it('one entry per issue line however many MLNs; nothing when the issue rolls back; nothing for a store GRN', async () => {
    const id = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G5'`))[0]!.id);
    const before = (await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM inventory_sheet_outbox'))[0]!.n;
    const supplier = Number((await query<{ id: string }>(`INSERT INTO suppliers (supplier_code, supplier_name) VALUES ('WB-SUP', 'WB Supplier') RETURNING id`))[0]!.id);
    // Two lots of 2 (a store GRN): an issue of 3 takes 2 + 1 by FIFO, two ledger rows and ONE sheet entry.
    const lots = Number((await query<{ id: string }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, created_by) VALUES ('ZG/SS/9000', '2026-11-20', $1, 'POSTED', NULL) RETURNING id`, [supplier],
    ))[0]!.id);
    for (const n of [1, 2]) {
      const line = Number((await query<{ id: string }>(
        `INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty, uom_id, rate)
         VALUES ($1, $2, $3, 'WB-G5', 'lot', 2, $4, 1) RETURNING id`, [lots, n, id, await uomId('NOS')],
      ))[0]!.id);
      await query(`INSERT INTO grn_line_mlns (mln_no, grn_line_id, grn_id, item_id, sr_no, qty, uom_id) VALUES ($1, $2, $3, $4, $5, 2, $6)`,
        [`MLN-WB-${n}`, line, lots, id, n, await uomId('NOS')]);
    }
    await expect(db.withTransaction(async (tx) => {
      await stock.issueDirectStoreLine(tx, { item_id: id, uom_id: null }, '3',
        { directIssueId: 778, issueNo: 'DIR-MLN', issueDate: '2026-12-02', userId: null, lineNo: 1 });
      const ledger = await tx.query<{ mln_no: string; q: number }>(
        `SELECT mln_no, outward_qty::float8 AS q FROM stock_ledger WHERE reference_no = 'DIR-MLN' ORDER BY id`);
      expect(ledger.rows).toEqual([{ mln_no: 'MLN-WB-1', q: 2 }, { mln_no: 'MLN-WB-2', q: 1 }]);
      const sheet = await tx.query<{ q: number; marker: string }>(
        `SELECT signed_qty::float8 AS q, marker FROM inventory_sheet_outbox WHERE doc_no = 'DIR-MLN'`);
      expect(sheet.rows).toEqual([{ q: -3, marker: 'ERP-DIR-MLN/1' }]);
      throw new Error('rolled back on purpose');
    })).rejects.toThrow('rolled back on purpose');
    await expect(db.withTransaction(async (tx) => {
      await stock.issueDirectStoreLine(tx, { item_id: id, uom_id: null }, '1',
        { directIssueId: 777, issueNo: 'DIR-ROLLBACK', issueDate: '2026-12-02', userId: null, lineNo: 1 });
      throw new Error('the issue fails after the stock moved');
    })).rejects.toThrow('the issue fails');
    expect((await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM inventory_sheet_outbox'))[0]!.n).toBe(before);

    const storeGrn = Number((await query<{ id: string }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, created_by) VALUES ('ZG/SS/9001', '2026-12-02', $1, 'POSTED', NULL) RETURNING id`, [supplier],
    ))[0]!.id);
    const { enqueueSheetMovement } = await import('../domain/inventory-sheet-outbox.js');
    await db.withTransaction((tx) => enqueueSheetMovement(tx, {
      type: 'GRN_RECEIPT', itemId: id, signedQty: 5, docType: 'GRN', docId: storeGrn, docNo: 'ZG/SS/9001', lineRef: 1, userId: null,
    }));
    expect((await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM inventory_sheet_outbox'))[0]!.n).toBe(before);
  });
});

/* ── writing ──────────────────────────────────────────────────────────────── */

describe('An issue reaches its workbook as one marked row, read back, and the sync confirms it', () => {
  let issue: { id: number; issueNo: string };

  it('General: a direct issue is appended to the Issue Register with typed cells only', async () => {
    const g1 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G1'`))[0]!.id);
    issue = await directIssue(g1, 4);
    expect(await itemStock('WB-G1')).toBe(40);
    const e = await entry(`marker = $1`, [`ERP-${issue.issueNo}/1`]);
    expect(e).toMatchObject({ movement_type: 'DIRECT_ISSUE', status: 'PENDING', qty: -4 });

    const r = await pass();
    expect(r).toMatchObject({ written: 1, failed: 0, decisions: 0 });
    const g = sheets.book('GENERAL');
    // Row 10 is the first after the store's rows; its Month and Status formulas are still the sheet's own.
    expect(g.grid(GENERAL_ISSUES).get(10)).toEqual(expect.arrayContaining([`ERP-${issue.issueNo}/1`, 'WB-G1', 4, 'Consumption - Issue', 'General Store']));
    expect(g.get(GENERAL_ISSUES, 10, 'R')).toBe('=MONTH(D)');
    expect(g.get(GENERAL_ISSUES, 10, 'S')).toBe('=STATUS');
    for (const c of ['A', 'C', 'I', 'K', 'M', 'T']) expect(blank(g.get(GENERAL_ISSUES, 10, c))).toBe(true);
    expect(g.value(GENERAL_ISSUES, 10, 17)).toBe('Dec-26');
    const written = await entry(`marker = $1`, [`ERP-${issue.issueNo}/1`]);
    expect(written).toMatchObject({ status: 'SYNCING', category: 'GENERAL', tab: GENERAL_ISSUES, sheet_row: 10 });
    expect(written.written_at).toBeTruthy();
    expect(written.verify.live).toMatchObject({ before: 44, after: 40 });
  });

  it('the sync confirms the row instead of importing it, and the ERP stock stays at the sheet figure', async () => {
    const movements = async () => (await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE category = 'GENERAL' AND source_tab = $1 AND status = 'POSTED'`, [GENERAL_ISSUES],
    ))[0]!.n;
    const imported = await movements();
    const r = await sync('GENERAL');
    expect(r.erpRows).toMatchObject({ seen: 1, confirmed: 1, unknown: 0, edited: 0 });
    expect(await movements()).toBe(imported); // never imported as a sheet movement
    expect(await entry(`marker = $1`, [`ERP-${issue.issueNo}/1`])).toMatchObject({ status: 'CONFIRMED', confirmed_via: 'MARKER' });
    expect(await itemStock('WB-G1')).toBe(40);   // sheet 40, nothing pending: unchanged
    expect(r.purchaseStock.erpKept.find((k) => k.itemCode === 'WB-G1')).toBeUndefined();
    const recon = await query<{ recon_status: string }>(`SELECT recon_status FROM inventory_items WHERE item_code = 'WB-G1' AND category = 'GENERAL'`);
    expect(recon[0]!.recon_status).toBe('MATCHED');
    // A second read changes nothing and imports nothing twice.
    const ledger = (await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM stock_ledger'))[0]!.n;
    expect((await sync('GENERAL')).erpRows.confirmed).toBe(1);
    expect(await movements()).toBe(imported);
    expect((await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM stock_ledger'))[0]!.n).toBe(ledger);
  });

  it('cancelling the issue appends a signed Stock Adjustment row; the original row is never touched', async () => {
    const before = [...sheets.book('GENERAL').grid(GENERAL_ISSUES).get(10)!];
    const res = await request(app).post(api(`/inventory/direct-issues/${issue.id}/cancel`)).set(auth(token)).send({ reason: 'Issued to the wrong department' });
    expect(res.status).toBe(200);
    const rev = await entry(`marker = $1`, [`ERP-${issue.issueNo}/1/REV`]);
    expect(rev).toMatchObject({ movement_type: 'DIRECT_ISSUE_REVERSAL', qty: 4 });
    expect((await pass()).written).toBe(1);
    const g = sheets.book('GENERAL');
    expect(g.grid(GENERAL_ISSUES).get(10)).toEqual(before);
    expect(g.get('Stock Adjustment', 2, 'K')).toBe(`ERP-${issue.issueNo}/1/REV`);
    expect(g.get('Stock Adjustment', 2, 'H')).toBe(4);
    expect(g.get('Stock Adjustment', 2, 'D')).toBe('WB-G1');
    expect(g.get('Stock Adjustment', 2, 'I')).toBe('ERP');
    expect(g.get('Stock Adjustment', 2, 'J')).toBe('Issued to the wrong department');
    expect(g.get('Stock Adjustment', 2, 'E')).toBe('=ITEMNAME');
    expect(g.live('WB-G1')).toBe(44);
    expect((await sync('GENERAL')).erpRows.confirmed).toBe(2);
    expect(await itemStock('WB-G1')).toBe(44);
  });

  it('a reversal waits until the movement it undoes is on the sheet', async () => {
    const g2 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G2'`))[0]!.id);
    await setSwitches(true, { RM: true, WIP: true });
    const d = await directIssue(g2, 3);
    await request(app).post(api(`/inventory/direct-issues/${d.id}/cancel`)).set(auth(token)).send({ reason: 'Not needed after all' }).expect(200);
    await setSwitches(true, { GENERAL: true, RM: true, WIP: true });
    // Both are claimable only in order: the reversal is held back while its original is not written.
    const held = await query<{ id: string }>(
      `SELECT o.id FROM inventory_sheet_outbox o JOIN inventory_sheet_outbox x ON x.id = o.reverses_id
        WHERE o.marker = $1 AND x.written_at IS NULL`, [`ERP-${d.issueNo}/1/REV`]);
    expect(held.length).toBe(1);
    await pass(); // the issue
    await pass(); // then its reversal
    const g = sheets.book('GENERAL');
    const markers = [...g.grid(GENERAL_ISSUES).values(), ...g.grid('Stock Adjustment').values()].map((r) => r.find((v) => typeof v === 'string' && v.startsWith(`ERP-${d.issueNo}`)));
    expect(markers.filter(Boolean)).toEqual([`ERP-${d.issueNo}/1`, `ERP-${d.issueNo}/1/REV`]);
    expect(g.live('WB-G2')).toBe(18);
  });
});

describe('Raw Material: an issue in Kg goes to RM Outward, never into its array columns', () => {
  it('writes E F G I J K only; the Month formula in C computes the month', async () => {
    const rm1 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-RM1'`))[0]!.id);
    const d = await directIssue(rm1, 12.5);
    expect((await pass()).written).toBe(1);
    const rm = sheets.book('RM');
    const row = rm.grid('RM Outward').get(9)!;
    expect(rm.get('RM Outward', 9, 'K')).toBe(`ERP-${d.issueNo}/1`);
    expect(rm.get('RM Outward', 9, 'G')).toBe('WB-RM1');
    expect(rm.get('RM Outward', 9, 'I')).toBe(12.5);
    expect(rm.get('RM Outward', 9, 'F')).toBe('ERP Direct Issue');
    expect(rm.get('RM Outward', 9, 'C')).toBe('=MONTH(E)');
    for (const c of ['H', 'O', 'Q', 'L']) expect(blank(row[col(c)])).toBe(true);
    expect(rm.live('WB-RM1')).toBe(500 - 46.5 - 12.5);
    expect((await sync('RM')).erpRows.confirmed).toBe(1);
  });
});

describe('A physical count becomes a signed Stock Adjustment row', () => {
  it('with the counted figures, the reason and the marker', async () => {
    const g3 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G3'`))[0]!.id);
    const res = await request(app).post(api('/inventory/adjustments')).set(auth(token)).send({
      itemId: g3, actualStockQty: 27, reason: 'Monthly count', findings: 'Short on shelf', adjustmentDate: '2026-12-02',
    });
    expect(res.status).toBe(201);
    const adjNo = res.body.data.adjustmentNo as string;
    expect((await pass()).written).toBe(1);
    const g = sheets.book('GENERAL');
    const row = [...g.grid('Stock Adjustment').entries()].find(([, r]) => r[10] === `ERP-${adjNo}/1`)!;
    expect(row[1].slice(1, 11)).toEqual([expect.any(Number), `ERP physical count ${adjNo}: Short on shelf`, 'WB-G3', '=ITEMNAME', 30, 27, -3, 'ERP', 'Monthly count', `ERP-${adjNo}/1`]);
    expect(g.live('WB-G3')).toBe(27);
  });
});

/* ── decisions ────────────────────────────────────────────────────────────── */

describe('What the writer never guesses: it waits for a person', () => {
  it('an item listed in two workbooks waits; "retry in workbook X" writes it there', async () => {
    const id = await newItem('WB-FGW1');
    // Listed in FG and WIP, as 185 codes are (1-Dec-2026).
    for (const [c, row] of [['FG', 12], ['WIP', 12]] as const) {
      await query(
        `INSERT INTO inventory_items (item_id, item_code, item_description, category, primary_uom, live_stock_qty, source_tab, source_row_index)
         VALUES ($1, 'WB-FGW1', 'two workbooks', $2, 'Nos', 10, 'x', $3)`, [id, c, row]);
    }
    await query(`UPDATE items SET live_stock_qty = 20 WHERE id = $1`, [id]);
    const d = await directIssue(id, 2);
    await pass();
    const e = await entry(`marker = $1`, [`ERP-${d.issueNo}/1`]);
    expect(e).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'SEVERAL_WORKBOOKS' });
    expect(e.last_error).toContain('FG and WIP');
    // The person decides WIP. Its live row is the copy's row 12.
    sheets.book('WIP').set('WIP  Stock Live', 12, { A: 'WB-FGW1', K: '=LIVE' });
    sheets.book('WIP').opening.set('WB-FGW1', 10);
    sheets.book('WIP').uncounted = new Set();
    const res = await request(app).post(api('/google-sync/inventory-writeback/retry')).set(auth(token)).send({ ids: [Number(e.id)], category: 'WIP' });
    expect(res.status).toBe(200);
    expect(res.body.data.entries[0]).toMatchObject({ status: 'PENDING' });
    expect((await pass()).written).toBe(1);
    expect(await entry(`marker = $1`, [`ERP-${d.issueNo}/1`])).toMatchObject({ status: 'SYNCING', category: 'WIP', tab: 'Outward WIP' });
    sheets.book('WIP').uncounted = new Set(['Dec-26', 'Jan-27', 'Feb-27', 'Mar-27']);
  });

  it('an item no workbook lists waits', async () => {
    const id = await newItem('WB-NONE');
    await query(`UPDATE items SET live_stock_qty = 5 WHERE id = $1`, [id]);
    const d = await directIssue(id, 1);
    await pass();
    expect(await entry(`marker = $1`, [`ERP-${d.issueNo}/1`])).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'NOT_IN_ANY_WORKBOOK' });
  });

  it('an ERP GRN receipt into a formula tab waits, its cancellation too; the store GRN register confirms it by GRN number', async () => {
    const id = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-GRN'`))[0]!.id);
    const supplier = Number((await query<{ id: string }>(`SELECT id FROM suppliers WHERE supplier_code = 'WB-SUP'`))[0]!.id);
    const grn = Number((await query<{ id: string }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, created_by) VALUES ('ZG/SS/9002', '2026-12-02', $1, 'POSTED', $2) RETURNING id`,
      [supplier, adminId],
    ))[0]!.id);
    const { enqueueSheetMovement } = await import('../domain/inventory-sheet-outbox.js');
    await db.withTransaction((tx) => enqueueSheetMovement(tx, {
      type: 'GRN_RECEIPT', itemId: id, signedQty: 6, docType: 'GRN', docId: grn, docNo: 'ZG/SS/9002', lineRef: 31, docDate: '2026-12-02', userId: adminId,
    }));
    await pass();
    const e = await entry(`marker = 'ERP-ZG/SS/9002/31'`);
    expect(e).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'TAB_NOT_WRITABLE', category: 'GENERAL' });
    expect(e.last_error).toContain('store GRN master');
    // The store enters the GRN in its master; the General 'GRN Register' mirror shows it.
    sheets.book('GENERAL').set('GRN Register (Store Inward Entry)', 8, {
      C: '=MONTH(F)', E: 'ZG/SS/9002', F: 46358, G: 'WB Supplier', H: 'BILL-1', J: 'WB-GRN', K: 'WB-GRN name', P: 'Nos', R: 1, S: 6,
    });
    const r = await sync('GENERAL');
    expect(r.erpRows.confirmedByGrnNo).toBe(1);
    expect(await entry(`marker = 'ERP-ZG/SS/9002/31'`)).toMatchObject({ status: 'CONFIRMED', confirmed_via: 'GRN_NO' });
  });

  // Migration 112 (p7/inv): with the Store GRN writer on, such a receipt is not a decision for a person.
  it('store_grn_covers ON: an ERP GRN of a store-GRN mirror waits as COVERED_BY_STORE_GRN, counted by the ERP until the mirror shows its number', async () => {
    const { pendingErpMovements } = await import('../modules/inventory/erp-pending.js');
    const id = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-GRN'`))[0]!.id);
    const supplier = Number((await query<{ id: string }>(`SELECT id FROM suppliers WHERE supplier_code = 'WB-SUP'`))[0]!.id);
    const grn = Number((await query<{ id: string }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, created_by) VALUES ('ZG/SS/9003', '2026-12-03', $1, 'POSTED', $2) RETURNING id`,
      [supplier, adminId],
    ))[0]!.id);
    await query(
      `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, inward_qty, outward_qty, balance_qty, txn_date)
       VALUES ($1, 'GRN_INWARD', 'GRN', $2, 'ZG/SS/9003', 4, 0, 0, CURRENT_DATE)`, [id, grn],
    );
    const { enqueueSheetMovement } = await import('../domain/inventory-sheet-outbox.js');
    await query(`UPDATE app_settings SET value = 'true'::jsonb WHERE key = 'inventory_sheet_writeback.store_grn_covers'`);
    await db.withTransaction((tx) => enqueueSheetMovement(tx, {
      type: 'GRN_RECEIPT', itemId: id, signedQty: 4, docType: 'GRN', docId: grn, docNo: 'ZG/SS/9003', lineRef: 32, docDate: '2026-12-03', userId: adminId,
    }));
    await pass();
    let e = await entry(`marker = 'ERP-ZG/SS/9003/32'`);
    expect(e).toMatchObject({ status: 'COVERED_BY_STORE_GRN', decision_code: null, category: 'GENERAL', tab: 'GRN Register (Store Inward Entry)' });
    expect(e.last_error).toContain('through the Store GRN master');
    expect((await pendingErpMovements(await db.getDatabase(), [id])).get(id)?.documents).toContainEqual(expect.objectContaining({ ref: 'ZG/SS/9003', qty: 4 }));
    // The switch OFF: back to a decision; ON again: covered (the writer's pass follows the setting).
    await query(`UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'inventory_sheet_writeback.store_grn_covers'`);
    await pass();
    expect(await entry(`marker = 'ERP-ZG/SS/9003/32'`)).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'TAB_NOT_WRITABLE' });
    await query(`UPDATE app_settings SET value = 'true'::jsonb WHERE key = 'inventory_sheet_writeback.store_grn_covers'`);
    await pass();
    expect(await entry(`marker = 'ERP-ZG/SS/9003/32'`)).toMatchObject({ status: 'COVERED_BY_STORE_GRN' });
    const status = await request(app).get(api('/google-sync/inventory-writeback/status')).set(auth(token));
    expect(status.body.data.totals.coveredByStoreGrn).toBeGreaterThanOrEqual(1);
    // The Store GRN writer puts the GRN on the master; the General mirror shows it; the sync confirms it, pending drops it.
    sheets.book('GENERAL').set('GRN Register (Store Inward Entry)', 9, {
      C: '=MONTH(F)', E: 'ZG/SS/9003', F: 46359, G: 'WB Supplier', H: 'BILL-2', J: 'WB-GRN', K: 'WB-GRN name', P: 'Nos', R: 1, S: 4,
    });
    const r = await sync('GENERAL');
    expect(r.erpRows.confirmedByGrnNo).toBeGreaterThanOrEqual(1);
    e = await entry(`marker = 'ERP-ZG/SS/9003/32'`);
    expect(e).toMatchObject({ status: 'CONFIRMED', confirmed_via: 'GRN_NO' });
    expect((await pendingErpMovements(await db.getDatabase(), [id])).get(id)?.documents ?? []).not.toContainEqual(expect.objectContaining({ ref: 'ZG/SS/9003' }));
    await query(`UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'inventory_sheet_writeback.store_grn_covers'`);
  });
});

describe('Someone typing in the sheet while the ERP writes', () => {
  it('a row typed before the fresh read is skipped: the ERP row goes below it', async () => {
    const g4 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G4'`))[0]!.id);
    const g = sheets.book('GENERAL');
    const next = lastDataRow() + 1;
    g.set(GENERAL_ISSUES, next + 1, { D: 46358 }); // a date typed one row further down, nothing else yet
    const d = await directIssue(g4, 1);
    expect((await pass()).written).toBe(1);
    expect(g.get(GENERAL_ISSUES, next + 2, 'B')).toBe(`ERP-${d.issueNo}/1`);
    expect(blank(g.get(GENERAL_ISSUES, next, 'B'))).toBe(true);
    g.set(GENERAL_ISSUES, next + 1, { B: 'ISS0109999', E: 'Consumption - Issue', G: 'WB-G4', N: 1, O: 'NOS' }); // the person finishes the row
  });

  it('a row filled between the fresh read and the write is an alarm: the entry waits and the workbook is switched off', async () => {
    const g4 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G4'`))[0]!.id);
    const g = sheets.book('GENERAL');
    const target = lastDataRow() + 1;
    sheets.beforeNextWrite = () => g.set(GENERAL_ISSUES, target, { T: 'Approved', L: 'Stores' });
    const d = await directIssue(g4, 1);
    const r = await pass();
    expect(r.decisions).toBe(1);
    expect(r.tabs[0]!.alarm).toContain(`row ${target}`);
    expect(await entry(`marker = $1`, [`ERP-${d.issueNo}/1`])).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'CONCURRENT_EDIT', sheet_row: target });
    const sw = await query<{ value: Json }>(`SELECT value FROM app_settings WHERE key = 'inventory_sheet_writeback.categories'`);
    expect(sw[0]!.value.GENERAL).toBe(false);
    const alarm = await query<{ message: string }>(`SELECT message FROM audit_logs WHERE entity = 'inventory_sheet_writeback' AND action = 'SYNC_TOGGLE' ORDER BY id DESC LIMIT 1`);
    expect(alarm[0]!.message).toContain('switched OFF automatically');
    await setSwitches(true, { GENERAL: true, RM: true, WIP: true });
  });
});

describe('A write that does not read back is never reported as written, and is never written twice', () => {
  it('a read-back that differs fails with its reason; the retry finds the row already there', async () => {
    const g5 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G5'`))[0]!.id);
    const d = await directIssue(g5, 2);
    sheets.corruptNextReadBack = 'N';
    expect((await pass()).failed).toBe(1);
    const e = await entry(`marker = $1`, [`ERP-${d.issueNo}/1`]);
    expect(e).toMatchObject({ status: 'FAILED', attempts: 1 });
    expect(e.last_error).toContain('Read-back');
    const rowsWithMarker = () => [...sheets.book('GENERAL').grid(GENERAL_ISSUES).values()].filter((r) => r[1] === `ERP-${d.issueNo}/1`).length;
    expect(rowsWithMarker()).toBe(1);
    await query(`UPDATE inventory_sheet_outbox SET next_attempt_at = now() WHERE id = $1`, [e.id]);
    expect((await pass()).written).toBe(1);
    expect(rowsWithMarker()).toBe(1);
    expect(await entry(`marker = $1`, [`ERP-${d.issueNo}/1`])).toMatchObject({ status: 'SYNCING', verify: { recovered: true } });
  });

  it('a server stopped after the write: the entry is retried and its row is found, not appended again', async () => {
    const g5 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G5'`))[0]!.id);
    const d = await directIssue(g5, 1);
    await pass();
    // As if the status had not been saved: back to PENDING, as the scheduler's start-up does.
    await query(`UPDATE inventory_sheet_outbox SET status = 'PENDING', written_at = NULL WHERE marker = $1`, [`ERP-${d.issueNo}/1`]);
    const writes = sheets.writes;
    expect((await pass()).written).toBe(1);
    expect(sheets.writes).toBe(writes);
    expect([...sheets.book('GENERAL').grid(GENERAL_ISSUES).values()].filter((r) => r[1] === `ERP-${d.issueNo}/1`).length).toBe(1);
  });
});

describe('A sheet that does not count the row', () => {
  it('WIP adds April to November only: the row is written, the live stock does not move, a person decides, and the ERP keeps the issue', async () => {
    const w1 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-W1'`))[0]!.id);
    const d = await directIssue(w1, 7);
    expect(await itemStock('WB-W1')).toBe(93);
    const r = await pass();
    expect(r.decisions).toBe(1);
    const e = await entry(`marker = $1`, [`ERP-${d.issueNo}/1`]);
    expect(e).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'SHEET_DID_NOT_COUNT' });
    expect(e.last_error).toContain('went from 100 to 100');
    // The sync reads the marked row but does not confirm it: the ERP keeps the issue.
    const s = await sync('WIP');
    expect(s.erpRows).toMatchObject({ confirmed: 0, held: 1 });
    expect(await itemStock('WB-W1')).toBe(93);
  });
});

// Review of 3-Dec (p7/inv): a register whose header changed is not read, while the live-stock tab still is. A row
// the ERP wrote and read back there is in the live figure: counting it as ERP-pending too would count it twice.
describe('A register the sync cannot read (its layout changed)', () => {
  it('a row the ERP wrote and read back there is confirmed as WRITTEN, not counted twice; the marker is checked once it reads again', async () => {
    const g1 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G1'`))[0]!.id);
    await sync('GENERAL');
    const start = await itemStock('WB-G1');
    const d = await directIssue(g1, 1);
    expect((await pass()).written).toBe(1);
    expect(await entry(`marker = $1`, [`ERP-${d.issueNo}/1`])).toMatchObject({ status: 'SYNCING' });
    const blockedReader = async (cfg: CategorySheetConfig): Promise<CategoryRead> => {
      const read = await sheets.reader(cfg);
      return { ...read, movementHeaders: read.movementHeaders!.map((h, i) => (cfg.movements[i]!.tab === GENERAL_ISSUES ? h.map((x) => `${x} (moved)`) : h)) };
    };
    const r = await engine.syncCategoryFromSheet('GENERAL', { reader: blockedReader, userId: null });
    expect(r.tabs.find((t) => t.tab === GENERAL_ISSUES)!.status).toBe('BLOCKED');
    expect(r.erpRows.confirmedWritten).toBe(1);
    expect(await entry(`marker = $1`, [`ERP-${d.issueNo}/1`])).toMatchObject({ status: 'CONFIRMED', confirmed_via: 'WRITTEN' });
    expect(await itemStock('WB-G1')).toBe(start - 1);   // the sheet's figure, which holds the written row once
    expect(r.purchaseStock.erpKept.find((k) => k.itemCode === 'WB-G1')).toBeUndefined();
    // The register reads again: the marker is there, nothing changes.
    const again = await sync('GENERAL');
    expect(again.erpRows.removed).toBe(0);
    expect(await itemStock('WB-G1')).toBe(start - 1);
  });
});

describe('Nothing is written while the switches are off', () => {
  it('the production switch OFF: entries are recorded and wait; a workbook switched off is not claimed', async () => {
    const g5 = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G5'`))[0]!.id);
    await setSwitches(false, { GENERAL: true });
    const d = await directIssue(g5, 1);
    const writes = sheets.writes;
    expect((await pass()).skipped).toContain('OFF');
    await setSwitches(true, { RM: true });
    expect((await pass()).claimed).toBe(0);
    expect(sheets.writes).toBe(writes);
    expect(await entry(`marker = $1`, [`ERP-${d.issueNo}/1`])).toMatchObject({ status: 'PENDING', category: 'GENERAL' });
    await setSwitches(true, { GENERAL: true, RM: true, WIP: true });
    expect((await pass()).written).toBe(1);
  });

  it('a write outside the allowlist is refused before it reaches Google', async () => {
    const { guardedClient } = await import('../modules/inventory-writeback/client.js');
    const g = guardedClient(sheets, { GENERAL: IDS.GENERAL });
    await expect(g.write(IDS.GENERAL, [{ range: `'${GENERAL_ISSUES}'!I50`, value: 'x' }])).rejects.toThrow('not a typed column');
    await expect(g.write(IDS.GENERAL, [{ range: `'General Item Live Stock'!H8`, value: '1' }])).rejects.toThrow('not a typed column');
    await expect(g.write(IDS.RM, [{ range: `'RM Outward'!K50`, value: 'x' }])).rejects.toThrow('not an inventory workbook target');
  });
});

describe('The sync and rows the ERP did not write as they are now', () => {
  it('an unknown marker is quarantined, not imported', async () => {
    const g = sheets.book('GENERAL');
    const row = lastDataRow() + 1;
    g.set(GENERAL_ISSUES, row, { B: 'ERP-COPIED/1', D: 46358, E: 'Consumption - Issue', G: 'WB-G5', N: 1, O: 'NOS' });
    const r = await sync('GENERAL');
    expect(r.erpRows.unknown).toBe(1);
    const q = await query<{ reason_code: string; source_row_index: number }>(
      `SELECT reason_code, source_row_index FROM inventory_quarantine WHERE category = 'GENERAL' AND reason_code = 'ERP_REF_UNKNOWN' AND resolution_status = 'PENDING'`);
    expect(q.map((x) => Number(x.source_row_index))).toContain(row);
    g.set(GENERAL_ISSUES, row, { B: '', D: '', E: '', G: '', N: '', O: '' });
  });

  it('a marked row edited on the sheet is quarantined and its entry waits; a confirmed row deleted from the sheet waits too, and the ERP keeps both movements', async () => {
    const g = sheets.book('GENERAL');
    const rows = [...g.grid(GENERAL_ISSUES).entries()].filter(([, r]) => typeof r[1] === 'string' && (r[1] as string).startsWith('ERP-DIR'));
    const [editedRow, edited] = rows[0]!;
    const [deletedRow, deleted] = rows[rows.length - 1]!;
    g.set(GENERAL_ISSUES, editedRow, { N: Number(edited[13]) + 10 });
    const saved = [...deleted];
    g.grid(GENERAL_ISSUES).set(deletedRow, deleted.map((_, c) => (c === 17 ? '=MONTH(D)' : c === 18 ? '=STATUS' : '')));
    const r = await sync('GENERAL');
    expect(r.erpRows.edited).toBe(1);
    expect(r.erpRows.removed).toBe(1);
    expect(await entry(`marker = $1`, [edited[1]])).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'ROW_EDITED_ON_SHEET' });
    expect(await entry(`marker = $1`, [saved[1]])).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'ROW_REMOVED_FROM_SHEET' });
    const { pendingErpMovements } = await import('../modules/inventory/erp-pending.js');
    const code = String(saved[6]);
    const item = Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = $1`, [code]))[0]!.id);
    const pending = await db.withTransaction((tx) => pendingErpMovements(tx, [item]));
    expect(pending.get(item)?.documents.map((x) => x.ref)).toContain(String(saved[1]).slice(4, String(saved[1]).lastIndexOf('/')));
  });
});

describe('Reconciliation and status in the Sync admin API', () => {
  it('per item: ERP live, each workbook, the movements not on the sheet yet, and the status counts', async () => {
    const res = await request(app).get(api('/google-sync/inventory-writeback/reconciliation')).query({ search: 'WB-', limit: 100 }).set(auth(token));
    expect(res.status).toBe(200);
    const row = (code: string) => res.body.data.rows.find((r: Json) => r.itemCode === code);
    expect(row('WB-G3')).toMatchObject({ erpLive: 27, sheetTotal: 27, erpPending: 0, status: 'MATCHED' });
    expect(row('WB-W1')).toMatchObject({ erpLive: 93, erpPending: -7, status: 'WAITING_FOR_SHEET', outbox: { needsDecision: 1 } });
    expect(row('WB-FGW1').workbooks.map((w: Json) => w.category)).toEqual(['FG', 'WIP']);
    const status = await request(app).get(api('/google-sync/inventory-writeback/status')).set(auth(token));
    expect(status.status).toBe(200);
    expect(status.body.data).toMatchObject({ enabled: true, liveSync: true, targetSource: 'INVENTORY_SHEET_IDS', blockedBecause: null });
    expect(status.body.data.totals.needsDecision).toBeGreaterThanOrEqual(4);
    const general = status.body.data.workbooks.find((w: Json) => w.category === 'GENERAL');
    expect(general.registers).toEqual(expect.arrayContaining([expect.objectContaining({ tab: 'GRN Register (Store Inward Entry)', writable: false })]));
    const list = await request(app).get(api('/google-sync/inventory-writeback/entries')).query({ status: 'NEEDS_DECISION' }).set(auth(token));
    expect(list.body.data.every((e: Json) => e.status === 'NEEDS_DECISION')).toBe(true);
  });
});

/* ── p8/writers (migration 130): the financial year the workbooks hold ───────────── */

describe('A movement dated in another financial year is never written', () => {
  const BASE = '/google-sync/inventory-writeback';
  const markerOf = (issueNo: string) => `ERP-${issueNo}/1`;
  const onSheet = (marker: string) => [...sheets.book('GENERAL').grid(GENERAL_ISSUES).values()].some((r) => r[1] === marker);
  const setFy = (v: unknown) =>
    query(`UPDATE app_settings SET value = $1::jsonb WHERE key = 'inventory_sheet_writeback.financial_year'`, [JSON.stringify(v)]);
  const g4 = async () => Number((await query<{ id: string }>(`SELECT id FROM items WHERE item_code = 'WB-G4'`))[0]!.id);

  it('waits as NEEDS_DECISION / OTHER_FY, is never claimed or written, and is listed for a person', async () => {
    const old = await directIssue(await g4(), 1, '2026-03-15');
    await pass();
    const e = await entry(`marker = $1`, [markerOf(old.issueNo)]);
    expect(e).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'OTHER_FY', category: 'GENERAL', tab: GENERAL_ISSUES, written_at: null });
    expect(e.last_error).toBe('Dated 2026-03-15 (FY 2025-26); the inventory workbooks hold FY 2026-27 (inventory_sheet_writeback.financial_year): '
      + 'never written to them. The ERP keeps counting the movement.');
    expect(onSheet(markerOf(old.issueNo))).toBe(false);
    const status = await request(app).get(api(`${BASE}/status`)).set(auth(token));
    expect(status.status).toBe(200);
    expect(status.body.data).toMatchObject({ financialYear: '2026-27', financialYearProblem: null, blockedBecause: null });
    expect(status.body.data.decisions).toEqual(expect.arrayContaining([{ decision_code: 'OTHER_FY', n: 1 }]));
    const list = await request(app).get(api(`${BASE}/entries`)).query({ status: 'NEEDS_DECISION', search: old.issueNo }).set(auth(token));
    expect(list.body.data).toEqual([expect.objectContaining({ decision_code: 'OTHER_FY', doc_date: '2026-03-15' })]);
    // "retry" routes it again: still OTHER_FY while its year differs
    const res = await request(app).post(api(`${BASE}/retry`)).set(auth(token)).send({ ids: [Number(e.id)] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.entries).toEqual([expect.objectContaining({ status: 'NEEDS_DECISION', decision_code: 'OTHER_FY' })]);
    await pass();
    expect(onSheet(markerOf(old.issueNo))).toBe(false);
  });

  it('the year moves on: a routed movement still waiting is set aside before it is claimed; set back, a retry writes it', async () => {
    const { routePendingEntries } = await import('../modules/inventory-writeback/routing.js');
    const d = await directIssue(await g4(), 1, '2026-12-02');
    await routePendingEntries();
    expect(await entry(`marker = $1`, [markerOf(d.issueNo)])).toMatchObject({ status: 'PENDING', category: 'GENERAL', decision_code: null });
    await setFy('2027-28'); // as the generic Settings editor stores it
    let id = 0;
    try {
      await pass();
      const e = await entry(`marker = $1`, [markerOf(d.issueNo)]);
      id = Number(e.id);
      expect(e).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'OTHER_FY', written_at: null });
      expect(e.last_error).toContain('(FY 2026-27); the inventory workbooks hold FY 2027-28');
      expect(onSheet(markerOf(d.issueNo))).toBe(false);
      const res = await request(app).post(api(`${BASE}/retry`)).set(auth(token)).send({ ids: [id] });
      expect(res.body.data.entries).toEqual([expect.objectContaining({ status: 'NEEDS_DECISION', decision_code: 'OTHER_FY' })]);
    } finally {
      await setFy('2026-27');
    }
    const res = await request(app).post(api(`${BASE}/retry`)).set(auth(token)).send({ ids: [id] });
    expect(res.body.data.entries).toEqual([expect.objectContaining({ status: 'PENDING', decision_code: null })]);
    const r = await pass();
    expect(r.written).toBeGreaterThanOrEqual(1);
    expect(onSheet(markerOf(d.issueNo))).toBe(true);
    expect(await entry(`marker = $1`, [markerOf(d.issueNo)])).toMatchObject({ status: 'SYNCING', category: 'GENERAL' });
  });

  it('a stored year that is not a financial year stops all writing until it is corrected', async () => {
    await setFy('26-27');
    try {
      expect((await pass()).skipped).toContain('not a financial year');
      const st = await request(app).get(api(`${BASE}/status`)).set(auth(token));
      expect(st.body.data.financialYear).toBeNull();
      expect(st.body.data.financialYearProblem).toContain('"26-27"');
      expect(st.body.data.blockedBecause).toContain('not a financial year');
      expect((await request(app).post(api(`${BASE}/run`)).set(auth(token))).status).not.toBe(200);
    } finally {
      await setFy('2026-27');
    }
    expect((await pass()).skipped).toBeUndefined();
  });

  it('PUT /financial-year: validated and audited; the waiting movements of another year are set aside at once', async () => {
    const { routePendingEntries } = await import('../modules/inventory-writeback/routing.js');
    const put = (financialYear: string) => request(app).put(api(`${BASE}/financial-year`)).set(auth(token)).send({ financialYear });
    expect((await put('2026-28')).status).toBe(422);
    expect((await put('FY26')).status).toBe(422);
    const d = await directIssue(await g4(), 1, '2026-12-02');
    await routePendingEntries();
    const res = await put('2027-28');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.financialYear).toBe('2027-28');
    expect(res.body.data.setAside).toBeGreaterThanOrEqual(1);
    expect(await entry(`marker = $1`, [markerOf(d.issueNo)])).toMatchObject({ status: 'NEEDS_DECISION', decision_code: 'OTHER_FY' });
    const [a] = await query<Json>(
      `SELECT * FROM audit_logs WHERE entity = 'inventory_sheet_writeback' AND action = 'SETTING_CHANGE' ORDER BY id DESC LIMIT 1`);
    expect(a!.message).toContain('the workbooks hold FY 2027-28 (was 2026-27)');
    expect((await put('2026-27')).status).toBe(200);
    expect((await query<Json>(`SELECT value FROM app_settings WHERE key = 'inventory_sheet_writeback.financial_year'`))[0]!.value).toBe('2026-27');
    expect(onSheet(markerOf(d.issueNo))).toBe(false);
  });
});
