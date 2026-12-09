/**
 * Integration tests — the automatic inventory sync and the checks that make it safe
 * to run unattended (2026-11-22).
 *
 *   1. Inventory data in production stopped on 2026-10-17: the inventory sync ran
 *      only when someone pressed Sync. The scheduler now runs it while Live Sync and
 *      inventory_sync.enabled are ON, the Google key can be used and no other sync or
 *      backup is running. It never applies large changes and records sync mode SCHEDULED.
 *   2. A column inserted into FG 'Inward FG ' (L 'Item', a copy of the code) made the
 *      sync read item codes as quantities. FG reads M and P now, and every tab's
 *      header row is checked: a tab whose layout changed is BLOCKED, and "apply large
 *      changes" does not override that.
 *
 * Real PGlite database, migrated and seeded from scratch; the Google read is replaced
 * by in-memory sheet contents (the engine's `reader` option).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  INVENTORY_SHEETS, ADJUSTMENT_TAB, colIndex, colLetter, financialYearMonths, headerKey, rangesFor,
  parseMovementTab, stockHeaderMismatches, movementHeaderMismatches, adjustmentHeaderMismatches, describeHeaderMismatches,
  type CategorySheetConfig, type Cell, type Row,
} from '../modules/inventory/sheet-model.js';
import type { CategoryRead, CategorySyncResult } from '../modules/inventory/sync-engine.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let closeDb: () => Promise<void>;
let query: Q;
let engine: typeof import('../modules/inventory/sync-engine.js');
let scheduler: typeof import('../modules/inventory/scheduler.js');
let seedSystem: typeof import('../db/seed.js')['seedSystem'];
let envRef: { GOOGLE_SERVICE_ACCOUNT_KEY_FILE?: string; INVENTORY_SYNC_INTERVAL_MINUTES: number };
let keyFile = '';
const MIN = 60_000;

/* ── The live header rows ───────────────────────────────────────────────────── */

/**
 * The header text on the live sheets over every configured column, by column letter,
 * read on 2026-11-22 (null: no header there) — kept apart from sheet-model.ts so that
 * the configuration is checked against the sheets, not against itself. 'Inward FG '
 * is its whole header row.
 */
const LIVE_HEADERS: Record<string, Record<string, string | null>> = {
  'RM / RM Stock Live': { B: 'Item Code', C: 'Item Name', E: 'Main Group', F: 'Rack ID', G: 'Live Stock KG',
    H: 'Amount', BG: 'Opening', BM: 'Stock Adjustment Kg' },
  'RM / GRN Inward': { C: 'Month', E: 'GRN', F: 'GRN Date', G: 'Supplier', H: 'Bill No', J: 'Item Code',
    K: 'Item Name', L: 'P.O. No.', P: 'Unit', R: 'Rate', S: 'Received. Qty', U: 'Amount' },
  'RM / RM Outward': { C: 'Month', E: 'Date', F: 'Description', G: 'Item Code', H: 'Item Name', I: 'Weight (Kg)',
    J: 'Job CD- No /FMS No', K: 'Issue Slip No', O: 'Rate', P: 'Amount' },
  'RM / Production Inward': { C: 'Month', E: 'Date', F: 'Description', G: 'Item Code', H: 'Item Name', I: 'Weight',
    J: 'GRN No/Job Card no/Job work no', K: 'Reference Document No', O: 'Rate', P: 'Amount' },
  'RM / Stock Adjustment': { B: 'Date', C: 'Findings', D: 'Item Code', E: 'Item Name', F: 'Live Stock (Kg)',
    G: 'Actual Stock (Kg/Qty)', H: 'Stock Adjustment Kg', I: 'HOD Approval', J: 'Reason for Adjustment',
    K: 'Remarks' },
  'FG / FG  Stock Live': { B: 'Item Code', D: '1000pc Weight', F: 'Description', G: 'Rack Id',
    H: 'Store Live Stock in Nos', I: 'Store Live Stock in Kgs.', BF: 'Opening Qty in Nos',
    BH: 'Stock Adjustment Qty' },
  'FG / Inward FG ': { B: 'Month', C: 'Date', D: 'Job card no', E: 'Item Code', F: 'Marking',
    G: 'Qty enter by Packing', H: 'SOE Number', I: 'ORDER QTY', J: 'EXCESS %', K: 'Rack Id', L: 'Item',
    M: 'Verified Qty from Store', N: 'Customer/ Series Name', O: '1000pc Weight', P: 'Weight' },
  'FG / Outward FG': { B: 'Month', C: 'Date', D: 'Issue Type', E: 'Item Code', G: 'Qty', H: 'SOD/ SOE/ FMS No.',
    K: 'Weight' },
  'FG / Stock Adjustment': { B: 'Date', C: 'Findings', D: 'Item Code', E: 'Item Name', F: 'Live Stock (Qty)',
    G: 'Actual Stock (Qty)', H: 'Stock Adjustment Qty', I: 'HOD Approval', J: 'Reason for Adjustment', K: 'Remarks' },
  'TRADING / Trading Live Stock': { B: 'Item Code', C: 'Item Name', D: null, E: 'Unit', F: 'Rack ID', G: 'Rate(Rs)',
    H: 'Live Stock (Qty)', I: 'Live Stock Amount (Rs)', BG: 'Opening Stock (Qty)', BI: 'Stock Adjustment Qty' },
  'TRADING / Inward Trading': { B: 'Month', C: 'Date', D: 'Description', E: 'Item Code', F: 'Item Name', H: 'Unit',
    I: 'GRN/Packing Qty', J: 'Verified Qty from Store', L: 'Rate' },
  'TRADING / Outward Trading ': { B: 'Month', C: 'Date', D: 'Issue Type', E: 'Item Code', F: 'Item Name', H: 'Unit',
    I: 'Issue Qty', J: 'SOE/SOD/SOTD/FMS No', M: 'Rate', N: 'Amount' },
  'TRADING / Stock Adjustment': { B: 'Date', C: 'Findings', D: 'Item Code', E: 'Item Name', F: 'Live Stock (Qty)',
    G: 'Actual Stock (Qty)', H: 'Stock Adjustment Qty', I: 'HOD Approval', J: 'Reason for Adjustment', K: 'Remarks' },
  'WIP / WIP  Stock Live': { A: 'Item Code', G: '1000pc Weight', I: 'Description', J: 'Rack Id',
    K: 'Store Live Stock in Nos', L: 'Store Live Stock in Kgs', BZ: 'Opening Qty in Nos',
    CD: 'Stock Adjustment Qty' },
  'WIP / Inward WIP': { B: 'Month', C: 'Date', D: 'Department', E: 'JC No', F: 'Item Code',
    H: 'Qty enter by Packing/ Sheetmetal', I: 'Soe Number', J: 'Verified Qty from Store', M: 'Weight' },
  'WIP / Outward WIP': { B: 'Month', C: 'Date', D: 'Issue Type', E: 'Item Code.', G: 'Qty', H: 'SOD/ SOE/ FMS No.',
    K: 'Weight' },
  'WIP / Stock Adjustment': { B: 'Date', C: 'Findings', D: 'Item Code', E: 'Item Name', F: 'Live Stock (Qty)',
    G: 'Actual Stock (Qty)', H: 'Stock Adjustment Qty', I: 'HOD Approval', J: 'Reason for Adjustment', K: 'Remarks' },
  'GENERAL / General Item Live Stock': { B: 'Item Code', C: 'Item Name', D: 'Main Group', E: 'Unit', G: 'Rack ID',
    H: 'Live Stock (Qty)', I: 'Live Stock Amount (Rs)', BI: 'Opening Stock(Qty)', BK: 'Stock Adjustment' },
  'GENERAL / GRN Register (Store Inward Entry)': { C: 'Month', E: 'GRN', F: 'GRN Date', G: 'Supplier', H: 'Bill No',
    J: 'Item Code', K: 'Item Name', L: 'P.O. No.', P: 'Unit', R: 'Rate', S: 'Rec. Qty', U: 'Amount' },
  'GENERAL / Issue Register (Store Outward Entry)': { B: 'Issue No', D: 'Issue Date', E: 'Issue Type',
    G: 'Item Code', H: 'Item Description', J: 'From Location', L: 'To Location', N: 'Qty', O: 'Unit', P: 'Rate',
    Q: 'Amount', R: 'Month' },
  'GENERAL / Stock Adjustment': { B: 'Date', C: 'Findings', D: 'Item Code', E: 'Item Name', F: 'Live Stock (Qty)',
    G: 'Actual Stock (Qty)', H: 'Stock Adjustment Qty', I: 'HOD Approval', J: 'Reason for Adjustment', K: 'Remarks' },
};

/** A header row from LIVE_HEADERS: each text at its column letter, blank elsewhere. */
function liveRow(tab: string): Row {
  const r: Row = [];
  for (const [letter, header] of Object.entries(LIVE_HEADERS[tab])) if (header !== null) r[colIndex(letter)] = header;
  return Array.from(r, (v) => v ?? '');
}

const FG_INWARD_LIVE = liveRow('FG / Inward FG ');

/** The same row with a column inserted at L, as a sheet user would insert one. */
const insertAtL = (r: Row, cell: Cell = ''): Row => [...r.slice(0, 11), cell, ...r.slice(11)];

/* ── In-memory spreadsheets ─────────────────────────────────────────────────── */

interface StockLine { code: string; live: number; opening?: number }
interface Book {
  stock: StockLine[];
  /** Raw stock-tab data rows, in place of `stock` (a changed layout). */
  stockRows?: Row[];
  /** Data rows of each movement tab, in configuration order. */
  movements: Row[][];
  adjustments: Row[];
  /** Header rows in place of the live ones (a changed layout). */
  stockHeader?: Row;
  movementHeaders?: Array<Row | undefined>;
}
const books: Partial<Record<string, Book>> = {};

const reader = async (cfg: CategorySheetConfig): Promise<CategoryRead> => {
  const book = books[cfg.category] ?? { stock: [], movements: [], adjustments: [] };
  const s = cfg.stock;
  const header = liveRow(`${cfg.category} / ${s.tab}`);
  const width = colIndex(s.lastCol) + 1;
  const line = (l: StockLine): Row => {
    const r: Row = new Array(width).fill('');
    r[s.codeCol] = l.code; r[s.descCol] = `${l.code} item`; r[s.qtyCol] = l.live;
    return r;
  };
  return {
    stockMain: [book.stockHeader ?? header.slice(0, width), ...(book.stockRows ?? book.stock.map(line))],
    stockOpening: [[header[colIndex(s.openingCol)]], ...book.stock.map((l) => [l.opening ?? l.live] as Row)],
    stockAdjustment: [[header[colIndex(s.adjustmentCol)]], ...book.stock.map(() => [0] as Row)],
    movements: cfg.movements.map((_, i) => book.movements[i] ?? []),
    adjustments: book.adjustments,
    movementHeaders: cfg.movements.map((m, i) => book.movementHeaders?.[i] ?? liveRow(`${cfg.category} / ${m.tab}`)),
    adjustmentHeader: liveRow(`${cfg.category} / ${ADJUSTMENT_TAB.tab}`),
    ranges: rangesFor(cfg),
  };
};

/** An 'Inward FG ' row laid out as on the live sheet: L repeats the code, M is verified, P the weight. */
function fgInward(month: string, date: string, jobCard: string, code: string, packing: number, verified: number | '', weight: number | ''): Row {
  const r: Row = new Array(16).fill('');
  r[1] = month; r[2] = date; r[3] = jobCard; r[4] = code; r[6] = packing; r[7] = `SOE-${jobCard}`;
  r[11] = code; r[12] = verified; r[15] = weight;
  return r;
}
function fgOutward(month: string, date: string, code: string, qty: number): Row {
  const r: Row = new Array(11).fill('');
  r[1] = month; r[2] = date; r[3] = 'Dispatch'; r[4] = code; r[6] = qty; r[7] = 'SOD-1';
  return r;
}
function tradingInward(code: string, qty: number): Row {
  const r: Row = new Array(12).fill('');
  r[1] = 'Jun-26'; r[2] = '02-06-26'; r[3] = 'Purchase'; r[4] = code; r[9] = qty;
  return r;
}
function generalIssue(no: string, code: string, qty: number): Row {
  const r: Row = new Array(18).fill('');
  r[1] = no; r[3] = '09-05-26'; r[4] = 'Consumption - Issue'; r[6] = code; r[13] = qty; r[17] = 'May-26';
  return r;
}

const tabOf = (r: CategorySyncResult, name: string) => r.tabs.find((t) => t.tab === name)!;
const setSetting = (key: string, value: unknown) =>
  query(`UPDATE app_settings SET value = $2::jsonb, updated_at = now() WHERE key = $1`, [key, JSON.stringify(value)]);
const posted = async (category: string, tab: string) =>
  (await query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE category = $1 AND source_tab = $2 AND status = 'POSTED'`,
    [category, tab],
  ))[0].n;
const pendingQuarantine = async (category: string, tab: string) =>
  (await query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM inventory_quarantine WHERE category = $1 AND source_tab = $2 AND resolution_status = 'PENDING'`,
    [category, tab],
  ))[0].n;
const checkpointCount = async () =>
  (await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM inventory_sync_checkpoints'))[0].n;

beforeAll(async () => {
  const { ensureStorageDirs, env, paths } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const seed = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  engine = await import('../modules/inventory/sync-engine.js');
  scheduler = await import('../modules/inventory/scheduler.js');

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seed.seedSystem();
  seedSystem = seed.seedSystem;
  query = db.query as Q;
  // p2-sec: these tests exercise the sync itself, which runs only while Live Sync (google_sync.enabled,
  // seeded OFF) is ON since commit f0d5d1c. The OFF refusal is pinned in its own test.
  await query(`UPDATE app_settings SET value = 'true'::jsonb WHERE key = 'google_sync.enabled'`);
  envRef = env as unknown as typeof envRef;
  // A key file that exists, so that "the Google key can be used"; `reader` replaces every Google read.
  keyFile = path.join(paths.root, `inventory-schedule-test-key-${process.pid}.json`);
  fs.writeFileSync(keyFile, '{}');
  envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = keyFile;
});

afterAll(async () => {
  scheduler?.stopInventoryScheduler();
  if (envRef) envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
  if (keyFile) fs.rmSync(keyFile, { force: true });
  await closeDb?.();
});

/* ── Header rows ────────────────────────────────────────────────────────────── */

describe('Header rows: every inventory tab is checked against the live layout', () => {
  it('the header rows on the live sheets pass, for every tab of the five spreadsheets', () => {
    let tabs = 0;
    for (const cfg of Object.values(INVENTORY_SHEETS)) {
      const s = cfg.stock;
      const row = liveRow(`${cfg.category} / ${s.tab}`);
      expect(
        stockHeaderMismatches(s, [row.slice(0, colIndex(s.lastCol) + 1)], [[row[colIndex(s.openingCol)]]], [[row[colIndex(s.adjustmentCol)]]]),
        `${cfg.category} / ${s.tab}`,
      ).toEqual([]);
      for (const m of cfg.movements) {
        expect(movementHeaderMismatches(m, liveRow(`${cfg.category} / ${m.tab}`)), `${cfg.category} / ${m.tab}`).toEqual([]);
      }
      expect(adjustmentHeaderMismatches(cfg.adjustmentHeaders, liveRow(`${cfg.category} / ${ADJUSTMENT_TAB.tab}`)), cfg.category).toEqual([]);
      tabs += cfg.movements.length + 2;
    }
    expect(tabs).toBe(Object.keys(LIVE_HEADERS).length);
  });

  it('every configured column names the header it expects (null where the sheet has none)', () => {
    const columns = (tab: object) =>
      Object.entries(tab).filter(([k, v]) => k.endsWith('Col') && k !== 'lastCol' && v !== undefined).map(([k]) => k).sort();
    for (const cfg of Object.values(INVENTORY_SHEETS)) {
      const tabs: Array<[string, object, object]> = [
        [cfg.stock.tab, cfg.stock, cfg.stock.headers],
        ...cfg.movements.map((m): [string, object, object] => [m.tab, m, m.headers]),
        [ADJUSTMENT_TAB.tab, ADJUSTMENT_TAB, cfg.adjustmentHeaders],
      ];
      for (const [name, tab, headers] of tabs) expect(Object.keys(headers).sort(), `${cfg.category} / ${name}`).toEqual(columns(tab));
    }
  });

  it("FG 'Inward FG ' counts M (Verified Qty from Store) and takes the weight from P", () => {
    const cfg = INVENTORY_SHEETS.FG.movements[0];
    expect([colLetter(cfg.qtyCol), colLetter(cfg.weightCol!)]).toEqual(['M', 'P']);
    const p = parseMovementTab(cfg, [fgInward('May-26', '21-05-26', 'JC-1', 'RB168', 10000, 9800, 41.2)], {
      countedMonths: new Set(financialYearMonths()), stockCodes: new Set(['RB168']),
    });
    expect(p.records.map((r) => [r.rowNumber, r.qty, r.weightKg])).toEqual([[7, 9800, 41.2]]);
    expect(movementHeaderMismatches(cfg, FG_INWARD_LIVE)).toEqual([]);
    // The old positions, L and O, now hold the code's copy and the 1000-piece weight: the check catches that.
    expect(describeHeaderMismatches(movementHeaderMismatches({ ...cfg, qtyCol: 11, weightCol: 14 }, FG_INWARD_LIVE))).toBe(
      "Column L should read 'Verified Qty from Store' but reads 'Item'; column O should read 'Weight' but reads '1000pc Weight'",
    );
  });

  it('ignores letter case, repeated spaces and trailing punctuation; accepts listed alternatives', () => {
    expect(headerKey('  ITEM   code. ')).toBe(headerKey('Item Code'));
    expect(headerKey('Rec. Qty :')).toBe('rec. qty');
    const cfg = INVENTORY_SHEETS.FG.movements[0];
    const header = [...FG_INWARD_LIVE];
    header[12] = 'VERIFIED  qty from store:';
    expect(movementHeaderMismatches(cfg, header)).toEqual([]);
    header[12] = 'Verified Qty';
    expect(movementHeaderMismatches(cfg, header)).toEqual([{ column: 'M', expected: ['Verified Qty from Store'], found: 'Verified Qty' }]);
    const alternatives = { ...cfg, headers: { ...cfg.headers, qtyCol: ['Verified Qty from Store', 'Verified Qty'] } };
    expect(movementHeaderMismatches(alternatives, header)).toEqual([]);
    header[12] = '';
    expect(describeHeaderMismatches(movementHeaderMismatches(alternatives, header))).toBe(
      "Column M should read 'Verified Qty from Store' or 'Verified Qty' but is blank",
    );
  });

  it('a column two settings share is checked once; a long list is cut short', () => {
    const s = INVENTORY_SHEETS.RM.stock;
    const row = liveRow(`RM / ${s.tab}`).slice(0, 8);
    row[6] = 'Live Stock Nos';
    expect(stockHeaderMismatches(s, [row], [['Opening']], [['Stock Adjustment Kg']])).toEqual([
      { column: 'G', expected: ['Live Stock KG'], found: 'Live Stock Nos' },
    ]);
    // A header row that came back empty: B, C, E, F, G (once), H, BG and BM.
    expect(describeHeaderMismatches(stockHeaderMismatches(s, [[]], [[]], [[]]))).toBe(
      "Column B should read 'Item Code' but is blank; column C should read 'Item Name' but is blank; " +
      "column E should read 'Main Group' but is blank; 5 more columns do not read as expected",
    );
  });
});

describe('Header rows: a tab whose layout changed is not imported', () => {
  const INWARD = 'Inward FG ';
  const fgPosted = () =>
    query<{ q: number; w: number }>(
      `SELECT quantity::float8 AS q, weight_kg::float8 AS w FROM inventory_transactions
        WHERE category = 'FG' AND source_tab = $1 AND status = 'POSTED' ORDER BY id`,
      [INWARD],
    );

  it("a column inserted into 'Inward FG ' blocks that tab only; apply large changes does not override it", async () => {
    const counted = [
      fgInward('May-26', '21-05-26', 'JC-1', 'TFG-1', 100, 100, 12.5), // row 7
      fgInward('May-26', '22-05-26', 'JC-2', 'TFG-1', 50, '', ''),     // row 8: waiting for verification
    ];
    books.FG = { stock: [{ code: 'TFG-1', live: 100, opening: 0 }], movements: [counted, []], adjustments: [] };
    let r = await engine.syncCategoryFromSheet('FG', { reader, userId: null });
    expect(r.status).toBe('SUCCESS');
    expect(await fgPosted()).toEqual([{ q: 100, w: 12.5 }]);
    expect(await pendingQuarantine('FG', INWARD)).toBe(1);

    // Someone inserts a column at L: the verified quantity moves to N and the weight to Q.
    const later = [...counted, fgInward('Jun-26', '03-06-26', 'JC-3', 'TFG-1', 30, 30, 4)];
    books.FG = {
      stock: [{ code: 'TFG-1', live: 120, opening: 0 }],
      movements: [later.map((row) => insertAtL(row)), [fgOutward('Jun-26', '04-06-26', 'TFG-1', 10)]],
      movementHeaders: [insertAtL(FG_INWARD_LIVE, 'Remarks')],
      adjustments: [],
    };
    const message =
      "Column M should read 'Verified Qty from Store' but reads 'Item'; column P should read 'Weight' but reads " +
      "'1000pc Weight': the sheet layout changed, so nothing was imported from this tab.";
    for (const applyLargeChanges of [false, true]) {
      r = await engine.syncCategoryFromSheet('FG', { reader, userId: null, applyLargeChanges });
      expect(r.status).toBe('PARTIAL');
      expect(r.errorMessage).toBe(`Inward FG: ${message}`);
      expect(tabOf(r, INWARD)).toMatchObject({ status: 'BLOCKED', message, validRows: 0, quarantined: 0, inserted: 0, reversed: 0 });
      expect(tabOf(r, INWARD).headerMismatches?.map((m) => m.column)).toEqual(['M', 'P']);
      // Left exactly as it was: the movement, and the row waiting for verification.
      expect(await fgPosted()).toEqual([{ q: 100, w: 12.5 }]);
      expect(await pendingQuarantine('FG', INWARD)).toBe(1);
      expect(await query(
        `SELECT status, error_message FROM inventory_sync_checkpoints WHERE run_id = $1 AND tab_name = $2`, [r.runId, INWARD],
      )).toEqual([{ status: 'BLOCKED', error_message: message }]);
    }
    // The other FG tabs were still read.
    expect(await posted('FG', 'Outward FG')).toBe(1);

    // The sheet is put right: the new row comes in, and every item adds up again.
    books.FG = { stock: [{ code: 'TFG-1', live: 120, opening: 0 }], movements: [later, [fgOutward('Jun-26', '04-06-26', 'TFG-1', 10)]], adjustments: [] };
    r = await engine.syncCategoryFromSheet('FG', { reader, userId: null });
    expect(r.status).toBe('SUCCESS');
    expect(tabOf(r, INWARD).inserted).toBe(1);
    expect(await fgPosted()).toEqual([{ q: 100, w: 12.5 }, { q: 30, w: 4 }]);
    expect(r.reconciliation).toMatchObject({ checked: 1, mismatched: 0 });
  });

  it('a live-stock tab whose layout changed leaves the whole category as it was', async () => {
    const live = async () =>
      (await query<{ q: number }>(`SELECT live_stock_qty::float8 AS q FROM inventory_items WHERE category = 'TRADING' AND item_code = 'TTR-1'`))[0]?.q;
    books.TRADING = { stock: [{ code: 'TTR-1', live: 5 }], movements: [[], []], adjustments: [] };
    expect((await engine.syncCategoryFromSheet('TRADING', { reader, userId: null })).status).toBe('SUCCESS');
    expect(await live()).toBe(5);

    // A column inserted before H: the live stock is in I now, and H holds remarks.
    const header = liveRow('TRADING / Trading Live Stock').slice(0, 9);
    books.TRADING = {
      stock: [{ code: 'TTR-1', live: 7 }],
      stockHeader: [...header.slice(0, 7), 'Remarks', header[7]],
      stockRows: [['', 'TTR-1', 'TTR-1 item', '', 'Nos', 'R-1', 2, 'counted twice', 7]],
      movements: [[tradingInward('TTR-1', 2)], []],
      adjustments: [],
    };
    const r = await engine.syncCategoryFromSheet('TRADING', { reader, userId: null, applyLargeChanges: true });
    expect(r.status).toBe('PARTIAL');
    expect(tabOf(r, 'Trading Live Stock')).toMatchObject({
      status: 'BLOCKED',
      message:
        "Column H should read 'Live Stock (Qty)' but reads 'Remarks'; column I should read 'Live Stock Amount (Rs)' but " +
        "reads 'Live Stock (Qty)': the sheet layout changed, so nothing was imported from this tab or the other tabs of this sheet.",
    });
    expect(r.items).toMatchObject({ inserted: 0, updated: 0 });
    expect(await live()).toBe(5);
    expect(await posted('TRADING', 'Inward Trading')).toBe(0);
    books.TRADING = { stock: [{ code: 'TTR-1', live: 5 }], movements: [[], []], adjustments: [] };
  });

  it('a live-stock tab whose header row is completely blank still syncs when data rows match exact columns', async () => {
    books.FG = {
      stock: [{ code: 'LEZAUS66BM', live: 55, opening: 55 }],
      stockHeader: [],
      stockRows: [[1, 'LEZAUS66BM', '6-6BM', 2.7, 'ZOR', 'Copper FG Material', 'BA-01', 55, 0.1485]],
      movements: [[], []],
      adjustments: [],
    };
    const r = await engine.syncCategoryFromSheet('FG', { reader, userId: null });
    expect(r.status).toBe('SUCCESS');
    expect(r.items.inSheet).toBe(1);
  });
});

/* ── The scheduler ──────────────────────────────────────────────────────────── */

describe('Automatic inventory sync', () => {
  beforeEach(async () => {
    await setSetting('google_sync.enabled', true);
    await setSetting('inventory_sync.enabled', true);
    envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = keyFile;
  });

  it('seeds inventory_sync.enabled and inventory_sync.interval_minutes once; a restart keeps what was set', async () => {
    const values = async () => Object.fromEntries((await query<{ key: string; value: unknown }>(
      `SELECT key, value FROM app_settings WHERE key LIKE 'inventory_sync.%' ORDER BY key`,
    )).map((s) => [s.key, s.value]));
    expect(await values()).toEqual({ 'inventory_sync.enabled': true, 'inventory_sync.interval_minutes': envRef.INVENTORY_SYNC_INTERVAL_MINUTES });
    await setSetting('inventory_sync.enabled', false);
    await setSetting('inventory_sync.interval_minutes', 45);
    await seedSystem();
    expect(await values()).toEqual({ 'inventory_sync.enabled': false, 'inventory_sync.interval_minutes': 45 });
    await setSetting('inventory_sync.interval_minutes', envRef.INVENTORY_SYNC_INTERVAL_MINUTES);
  });

  it('reads the interval at every check: whole minutes from 10 to 240, anything else is the default', async () => {
    const { parseIntervalMinutes, readInventorySchedule } = scheduler;
    expect([10, 240, 45, '60', ' 90 '].map((v) => parseIntervalMinutes(v, 30))).toEqual([10, 240, 45, 60, 90]);
    const invalid = [9, 241, 0, -30, 45.5, '', 'abc', '45 min', null, undefined, true, {}];
    expect(invalid.map((v) => parseIntervalMinutes(v, 30))).toEqual(invalid.map(() => 30));
    expect(parseIntervalMinutes('nonsense')).toBe(envRef.INVENTORY_SYNC_INTERVAL_MINUTES);

    await setSetting('inventory_sync.interval_minutes', 60);
    expect((await readInventorySchedule()).intervalMinutes).toBe(60);
    await setSetting('inventory_sync.interval_minutes', '15');
    expect((await readInventorySchedule()).intervalMinutes).toBe(15);
    await setSetting('inventory_sync.interval_minutes', 5);
    expect((await readInventorySchedule()).intervalMinutes).toBe(envRef.INVENTORY_SYNC_INTERVAL_MINUTES);
    await query(`DELETE FROM app_settings WHERE key = 'inventory_sync.interval_minutes'`);
    expect(await readInventorySchedule()).toEqual({ liveSync: true, enabled: true, intervalMinutes: envRef.INVENTORY_SYNC_INTERVAL_MINUTES });
    await seedSystem();
    expect((await readInventorySchedule()).intervalMinutes).toBe(envRef.INVENTORY_SYNC_INTERVAL_MINUTES);
  });

  it('starts only while Live Sync and inventory_sync.enabled are ON and the Google key can be used', async () => {
    const before = await checkpointCount();
    const run = () => scheduler.runScheduledInventorySync({ reader });
    await setSetting('google_sync.enabled', false);
    expect(await run()).toEqual({ ran: false, skipped: 'LIVE_SYNC_OFF' });
    await setSetting('google_sync.enabled', true);
    await setSetting('inventory_sync.enabled', false);
    expect(await run()).toEqual({ ran: false, skipped: 'INVENTORY_SYNC_OFF' });
    await setSetting('inventory_sync.enabled', 'false');
    expect(await run()).toEqual({ ran: false, skipped: 'INVENTORY_SYNC_OFF' });
    await setSetting('inventory_sync.enabled', true);
    envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
    expect(await run()).toEqual({ ran: false, skipped: 'NOT_CONFIGURED' });
    envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = `${keyFile}.missing`;
    expect(await run()).toEqual({ ran: false, skipped: 'NOT_CONFIGURED' });
    expect(await checkpointCount()).toBe(before);
  });

  it('waits while another inventory run, a backup or a business-sheet sync is running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const manual = engine.syncCategoryFromSheet('WIP', { reader: async (cfg) => { await gate; return reader(cfg); }, userId: null });
    expect(await scheduler.runScheduledInventorySync({ reader })).toEqual({ ran: false, skipped: 'INVENTORY_SYNC_RUNNING' });
    release();
    expect((await manual).status).toBe('SUCCESS');

    // A backup reads table by table; it counts as running from its first read.
    const { createBackup } = await import('../modules/admin/backup-service.js');
    const backup = createBackup({ kind: 'MANUAL', notes: 'Inventory schedule test', userId: null });
    expect(await scheduler.runScheduledInventorySync({ reader })).toEqual({ ran: false, skipped: 'BACKUP_RUNNING' });
    await backup;

    const [job] = await query<{ id: string }>(
      `INSERT INTO google_sync_jobs (status, trigger_source) VALUES ('RUNNING', 'SCHEDULED') RETURNING id`,
    );
    expect(await scheduler.runScheduledInventorySync({ reader })).toEqual({ ran: false, skipped: 'BUSINESS_SYNC_RUNNING' });
    // A RUNNING row older than 10 minutes was left by a stopped server: it holds nothing back.
    await query(`UPDATE google_sync_jobs SET started_at = now() - interval '11 minutes' WHERE id = $1`, [job.id]);
    expect((await scheduler.runScheduledInventorySync({ reader })).ran).toBe(true);
    await query(`UPDATE google_sync_jobs SET status = 'FAILED', finished_at = now() WHERE id = $1`, [job.id]);
  });

  it('a run reads all five spreadsheets and records sync mode SCHEDULED, with no user', async () => {
    const outcome = await scheduler.runScheduledInventorySync({ reader });
    if (!outcome.ran) throw new Error(`skipped: ${outcome.skipped}`);
    expect(outcome.results.map((r) => [r.category, r.status])).toEqual(
      [['RM', 'SUCCESS'], ['FG', 'SUCCESS'], ['TRADING', 'SUCCESS'], ['WIP', 'SUCCESS'], ['GENERAL', 'SUCCESS']],
    );
    expect(outcome.results.flatMap((r) => r.tabs).filter((t) => t.status !== 'SUCCESS')).toEqual([]);
    expect(await query(
      `SELECT sync_mode, triggered_by, COUNT(*)::int AS n FROM inventory_sync_checkpoints WHERE run_id = $1 GROUP BY 1, 2`,
      [outcome.runId],
    )).toEqual([{ sync_mode: 'SCHEDULED', triggered_by: null, n: 26 }]);
    const manual = await engine.syncCategoryFromSheet('WIP', { reader, userId: null });
    expect(await query(`SELECT DISTINCT sync_mode FROM inventory_sync_checkpoints WHERE run_id = $1`, [manual.runId]))
      .toEqual([{ sync_mode: 'MANUAL' }]);
  });

  it('never applies large changes: a tab the safety valve stops waits for an administrator', async () => {
    const ISSUES = 'Issue Register (Store Outward Entry)';
    const issues = Array.from({ length: 60 }, (_, k) => generalIssue(`ISS-S${k}`, 'TSCH-G', 1));
    books.GENERAL = { stock: [{ code: 'TSCH-G', live: 0, opening: 60 }], movements: [[], issues], adjustments: [] };
    expect((await engine.syncCategoryFromSheet('GENERAL', { reader, userId: null })).status).toBe('SUCCESS');
    expect(await posted('GENERAL', ISSUES)).toBe(60);

    // Every issue row disappears from the sheet (cleared by mistake?).
    books.GENERAL = { stock: [{ code: 'TSCH-G', live: 60, opening: 60 }], movements: [[], []], adjustments: [] };
    const outcome = await scheduler.runScheduledInventorySync({ reader });
    if (!outcome.ran) throw new Error(`skipped: ${outcome.skipped}`);
    const general = outcome.results.find((r) => r.category === 'GENERAL')!;
    expect(general.status).toBe('PARTIAL');
    expect(tabOf(general, ISSUES)).toMatchObject({ status: 'BLOCKED', reversed: 0 });
    expect(await posted('GENERAL', ISSUES)).toBe(60);
    // Not even when asked: an automatic run cannot apply large changes.
    const forced = await engine.syncAllInventoryCategories({ trigger: 'SCHEDULED', applyLargeChanges: true, reader });
    expect(tabOf(forced.find((r) => r.category === 'GENERAL')!, ISSUES).status).toBe('BLOCKED');
    expect(await posted('GENERAL', ISSUES)).toBe(60);
    // An administrator's run would apply it (a dry run here: nothing is changed).
    const admin = await engine.syncCategoryFromSheet('GENERAL', { reader, userId: null, dryRun: true, applyLargeChanges: true });
    expect(tabOf(admin, ISSUES)).toMatchObject({ status: 'SUCCESS', reversed: 60 });
    expect(await posted('GENERAL', ISSUES)).toBe(60);
    books.GENERAL = { stock: [{ code: 'TSCH-G', live: 0, opening: 60 }], movements: [[], issues], adjustments: [] };
  });

  it('first run five minutes after start-up, then every interval, clear of the business sync ticks', () => {
    const { nextRunTime, clearOfBusinessSync } = scheduler;
    const T = Date.UTC(2026, 10, 22, 9, 0, 0);
    const at = (minutes: number) => T + minutes * MIN;
    const s = { armedAt: T, intervalMinutes: 30, lastStartedAt: null as number | null, lastEndedAt: null as number | null };
    expect(nextRunTime(T, s, 15)).toBe(at(5));
    // Business ticks every 5 minutes: minute 5 is one of them, so two minutes after it.
    expect(nextRunTime(T, s, 5)).toBe(at(7));
    // Then the interval after the previous start…
    expect(nextRunTime(at(6), { ...s, lastStartedAt: at(5), lastEndedAt: at(6) }, 15)).toBe(at(35));
    // …moved off a business tick (5 + 10 = 15)…
    expect(nextRunTime(at(6), { ...s, intervalMinutes: 10, lastStartedAt: at(5), lastEndedAt: at(6) }, 15)).toBe(at(17));
    // …never sooner than a minute after a long run ended, nor in the past.
    expect(nextRunTime(at(40), { ...s, lastStartedAt: at(5), lastEndedAt: at(40) }, 15)).toBe(at(41));
    expect(nextRunTime(at(100), { ...s, lastStartedAt: at(5), lastEndedAt: at(6) }, 15)).toBe(at(100));
    // Never in the minute before a business tick nor the two minutes after it.
    expect(clearOfBusinessSync(at(15) - 30_000, T, 15)).toBe(at(17));
    expect(clearOfBusinessSync(at(16), T, 15)).toBe(at(17));
    expect(clearOfBusinessSync(at(17), T, 15)).toBe(at(17));
    expect(clearOfBusinessSync(at(29), T, 15)).toBe(at(29));
    // Ticks two minutes apart leave no gap worth keeping.
    expect(clearOfBusinessSync(at(4), T, 2)).toBe(at(4));
  });

  it('reports its state, and stops', async () => {
    await setSetting('inventory_sync.interval_minutes', 45);
    const before = Date.now();
    await scheduler.startInventoryScheduler();
    const after = Date.now();
    try {
      const status = scheduler.inventorySchedulerStatus();
      expect(status).toMatchObject({ enabled: true, intervalMinutes: 45, running: false, lastTickAt: null, lastError: null });
      const next = Date.parse(status.nextRunAt!);
      expect(next).toBeGreaterThanOrEqual(before + 5 * MIN);
      expect(next).toBeLessThanOrEqual(after + 8 * MIN);
    } finally {
      scheduler.stopInventoryScheduler();
    }
    expect(scheduler.inventorySchedulerStatus()).toMatchObject({ enabled: false, running: false, nextRunAt: null });

    await setSetting('google_sync.enabled', false);
    await scheduler.startInventoryScheduler();
    try {
      expect(scheduler.inventorySchedulerStatus()).toMatchObject({ enabled: false, nextRunAt: null });
    } finally {
      scheduler.stopInventoryScheduler();
      await setSetting('inventory_sync.interval_minutes', envRef.INVENTORY_SYNC_INTERVAL_MINUTES);
    }
  });
});

/* ── The timer, on a fake clock ─────────────────────────────────────────────── */

// Last in this file: a fresh scheduler instance, its database, key and engine replaced.
describe('Automatic inventory sync: the timer', () => {
  const replaced = ['../db/index.js', '../modules/admin/backup-service.js', '../config/google.js', '../modules/inventory/sync-engine.js'];
  afterAll(() => {
    vi.useRealTimers();
    for (const m of replaced) vi.doUnmock(m);
    vi.resetModules();
  });

  it('runs five minutes after start-up, then every interval; a change applies at the next check; a skip waits a minute', async () => {
    const settings = new Map<string, unknown>([
      ['google_sync.enabled', true], ['inventory_sync.enabled', true], ['inventory_sync.interval_minutes', 30],
    ]);
    let businessRunning = false;
    const calls: Array<Record<string, unknown>> = [];
    let results: unknown[] = [{ category: 'RM', status: 'SUCCESS', tabs: [] }];
    const businessChecks = vi.fn(async () => (businessRunning ? { id: '1' } : null));
    vi.resetModules();
    vi.doMock('../db/index.js', () => ({
      query: async () => [...settings].map(([key, value]) => ({ key, value })),
      queryOne: businessChecks,
    }));
    vi.doMock('../modules/admin/backup-service.js', () => ({ isBackupRunning: () => false }));
    vi.doMock('../config/google.js', () => ({ googleKeyFile: () => 'key.json', googleKeyFileProblem: () => null }));
    vi.doMock('../modules/inventory/sync-engine.js', () => ({
      activeInventorySync: () => null,
      newRunId: () => `INV-${calls.length + 1}`,
      syncAllInventoryCategories: async (opts: Record<string, unknown>) => { calls.push(opts); return results; },
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 22, 9, 0, 0));
    const timer = await import('../modules/inventory/scheduler.js');
    const T = Date.now();
    const at = (minutes: number) => new Date(T + minutes * MIN).toISOString();

    await timer.startInventoryScheduler();
    expect(timer.inventorySchedulerStatus()).toMatchObject({ enabled: true, intervalMinutes: 30, nextRunAt: at(5) });
    await vi.advanceTimersByTimeAsync(5 * MIN - 1000);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual([{ trigger: 'SCHEDULED', runId: 'INV-1', userId: null, reader: undefined }]);
    expect(timer.inventorySchedulerStatus()).toMatchObject({ lastTickAt: at(5), nextRunAt: at(35), running: false });
    await vi.advanceTimersByTimeAsync(30 * MIN - 1000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);

    // 10 minutes from now on: due at 45, a business tick, so at 47.
    settings.set('inventory_sync.interval_minutes', 10);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(timer.inventorySchedulerStatus()).toMatchObject({ intervalMinutes: 10, nextRunAt: at(47) });
    await vi.advanceTimersByTimeAsync(11 * MIN);
    expect(calls).toHaveLength(3);

    // Switched off: no run, and no next run shown.
    settings.set('inventory_sync.enabled', false);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(calls).toHaveLength(3);
    expect(timer.inventorySchedulerStatus()).toMatchObject({ enabled: false, nextRunAt: null });

    // On again while a business-sheet sync runs: looked at once a minute, run once it is over.
    settings.set('inventory_sync.enabled', true);
    businessRunning = true;
    const before = businessChecks.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(businessChecks.mock.calls.length - before).toBe(5);
    expect(calls).toHaveLength(3);
    businessRunning = false;
    await vi.advanceTimersByTimeAsync(MIN);
    expect(calls).toHaveLength(4);

    // A category that failed is the last error until a run without failures.
    results = [{ category: 'RM', status: 'FAILED', errorMessage: 'Could not read the RM Google Sheet.', tabs: [] }];
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(calls).toHaveLength(5);
    expect(timer.inventorySchedulerStatus().lastError).toBe('RM: Could not read the RM Google Sheet.');
    results = [{ category: 'RM', status: 'SUCCESS', tabs: [] }];
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(calls).toHaveLength(6);
    expect(timer.inventorySchedulerStatus().lastError).toBeNull();

    timer.stopInventoryScheduler();
    await vi.advanceTimersByTimeAsync(120 * MIN);
    expect(calls).toHaveLength(6);
    expect(calls.every((c) => c.trigger === 'SCHEDULED' && !('applyLargeChanges' in c))).toBe(true);
  });
});
