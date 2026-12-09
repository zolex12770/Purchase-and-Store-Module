/**
 * p3-items: the Item Master tab is the truth for items and their Indent Type.
 *
 *   1. The rules (domain/item-master-sheet.ts): the tab is parsed the way the sync reads it
 *      (first row of a code wins, a duplicate is reported with the fields its rows disagree
 *      on), every field is compared, GST percentage cells are read as percentages, and the
 *      backfill plan never derives a type from anything but the "Indent Type" cell.
 *   2. The sync stores the tab's Item Name, Rack ID and GST, records SHEET as the source of
 *      an Indent Type it takes from the tab, and keeps an ERP value when the tab lacks the column.
 *   3. The report counts what it read; the backfill is a dry run first, refuses a wrong
 *      confirmation, a stale preview and a tab without an Indent Type column, writes every
 *      change with its before/after value and an audit entry, is idempotent, and reverts.
 *   4. The item search lists exactly the items classified under the Indent Type asked for;
 *      unclassified items only when asked for them.
 *
 * Every read of the tab goes through an injected reader: nothing here reads Google.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import {
  parseItemMasterGrid, compareItemMaster, planIndentTypeBackfill, parseGstPercent, parseLeadTimeDays, parseQcFlag,
  type ErpItem, type IndentTypeLookup, type SheetColumnSpec,
} from '../domain/item-master-sheet.js';
import { checkIndentItemTypes } from '../domain/indent-item-type.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';
delete process.env.ITEM_MASTER_SNAPSHOT_UPLOAD;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/* ── 1. The rules ───────────────────────────────────────────────────────────── */

const COLUMNS: SheetColumnSpec[] = [
  { field: 'item_code', headers: ['Item Code'], required: true },
  { field: 'item_description', headers: ['Item Description', 'Item Name'], required: true },
  { field: 'item_name', headers: ['Item Name'] },
  { field: 'main_group', headers: ['Main Group'], lookup: 'MAIN_GROUP' },
  { field: 'indent_type', headers: ['Indent Type'], lookup: 'INDENT_TYPE' },
  { field: 'uom', headers: ['UOM', 'Unit'], lookup: 'UOM' },
  { field: 'min_stock', headers: ['Min'], numeric: true },
  { field: 'gst_rate', headers: ['GST Rate', 'GST% By HSN Code'], numeric: true },
  { field: 'rack_id', headers: ['Rack ID'] },
];

const LOOKUPS: IndentTypeLookup[] = [
  { id: 1, code: 'PACKING_MATERIALS_GOODS_RECEIPT_NOTE', name: 'PACKING MATERIALS GOODS RECEIPT NOTE', is_active: true },
  { id: 2, code: 'RAW_MATERIAL_GOODS_RECEIPT_NOTE', name: 'RAW MATERIAL GOODS RECEIPT NOTE', is_active: true },
  { id: 3, code: 'TRADING_MATERIAL_GOODS_RECEIPT_NOTE', name: 'TRADING MATERIAL  GOODS RECEIPT NOTE', is_active: true },
];

const erp = (over: Partial<ErpItem> & { id: number; item_code: string }): ErpItem => ({
  item_name: '', item_description: `Item ${over.item_code}`, item_specification: '', hsn_code: '', rack_id: '',
  is_active: true, indent_type_id: null, indent_type_name: null, indent_type_source: null, item_type_name: null,
  department_name: null, cost_centre_name: null, main_group_name: null, sub_main_group_name: null,
  uom_code: 'NOS', uom_name: 'Numbers', min_stock: '0.0000', max_stock: '0.0000', reorder_level: null, reorder_qty: null,
  standard_rate: null, gst_rate: null, qc_required: false, ...over,
});

describe('the Item Master tab rules', () => {
  it('reads a GST percentage cell as a percentage, and refuses a rate that is no GST slab', () => {
    expect(parseGstPercent('0.18')).toEqual({ value: 18, invalid: false });
    expect(parseGstPercent('18%')).toEqual({ value: 18, invalid: false });
    expect(parseGstPercent('18')).toEqual({ value: 18, invalid: false });
    expect(parseGstPercent('0.05')).toEqual({ value: 5, invalid: false });
    expect(parseGstPercent('0.25')).toEqual({ value: 0.25, invalid: false });
    expect(parseGstPercent('0.1')).toEqual({ value: 0.1, invalid: false });
    expect(parseGstPercent('14')).toEqual({ value: null, invalid: true });
    expect(parseGstPercent('#N/A')).toEqual({ value: null, invalid: true });
    expect(parseGstPercent('')).toEqual({ value: null, invalid: false });
  });

  const grid = [
    ['Item Code', 'Item Name', 'Item Description', 'Main Group', 'Unit', 'Rack ID', 'Indent Type', 'Min', 'GST% By HSN Code', 'Live Stock (Qty)'],
    ['A-1', 'Zip bag', 'Zip Bag 4x6', 'BAG', 'PCS', '2', 'PACKING MATERIALS GOODS RECEIPT NOTE', '', '0.18', '900'],
    ['A-2', 'Bearing', 'Bearing 32214 Taper Roller', 'Bearing', 'NOS', 'H-03', '', '', '', '4'],
    [],
    ['', 'no code here', '', 'BAG'],
    ['A-3', 'Coil Spring', '', 'Coil Spring', '31-12-99', '', 'raw material goods receipt note', '5', '14', ''],
    ['a-1', 'Zip bag', 'Zip Bag 4x6', 'BAG', 'PCS', '7', 'PACKING MATERIALS GOODS RECEIPT NOTE', '', '0.18', '900'],
    ['04-08-03', 'UPVC Coupler 1/2', '', 'ITALY EARTHING', 'NOS', '1', 'TRADING MATERIAL GOODS RECEIPT NOTE'],
    ['', '', ''],
    [],
  ];

  it('parses the tab as the sync reads it: blank rows, rows without a code, duplicates and date-like codes are counted', () => {
    const s = parseItemMasterGrid(grid, COLUMNS);
    expect(s.dataRows).toBe(7); // the two trailing empty rows are grid padding
    expect(s.blankRows).toBe(1);
    expect(s.rowsWithoutCode).toEqual([{ rowNumber: 5, preview: 'no code here | BAG' }]);
    expect(s.uniqueCodes).toBe(4);
    expect(s.duplicates).toEqual([{ code: 'A-1', rows: [2, 7], conflictingFields: ['Rack ID'] }]);
    expect(s.firstByKey.get('A-1')!.values.rack_id).toBe('2'); // the first row wins
    expect(s.dateLikeCodes).toEqual([{ rowNumber: 8, code: '04-08-03' }]);
    expect(s.unmappedHeaders).toEqual(['Live Stock (Qty)']);
    expect(s.missingRequired).toEqual([]);
    expect(s.columns.find((c) => c.field === 'gst_rate')).toMatchObject({ header: 'GST% By HSN Code', filled: 3 });
  });

  it('compares every field, and says where an ERP Indent Type the sheet does not give came from', () => {
    const s = parseItemMasterGrid(grid, COLUMNS);
    const items = [
      erp({ id: 10, item_code: 'A-1', item_name: 'Zip bag', item_description: 'Zip Bag 4x6', main_group_name: 'bag', uom_code: 'PCS', rack_id: '2', indent_type_id: 1, indent_type_name: 'PACKING MATERIALS GOODS RECEIPT NOTE', indent_type_source: 'SHEET', gst_rate: '18' }),
      erp({ id: 11, item_code: 'A-2', item_name: 'Bearing', item_description: 'Bearing 32214 Taper Roller', main_group_name: 'Bearing', rack_id: '', indent_type_id: 1, indent_type_name: 'PACKING MATERIALS GOODS RECEIPT NOTE' }),
      erp({ id: 12, item_code: 'A-3', item_name: 'Coil Spring', item_description: 'Coil Spring', main_group_name: 'Coil Spring', uom_code: '31-12-99', min_stock: '5' }),
      erp({ id: 13, item_code: 'X-9', is_active: false }),
      erp({ id: 14, item_code: 'X-8' }),
    ];
    const c = compareItemMaster(s, items, LOOKUPS, new Set(['04-08-03']));
    expect(c.match).toMatchObject({ matched: 3, matchedActive: 3, missingInErp: 1, extraActive: 1, extraInactive: 1 });
    expect(c.missing).toEqual([{ code: '04-08-03', sheetRow: 8, description: 'UPVC Coupler 1/2', state: 'SOFT_DELETED' }]);
    const by = (field: string) => c.mismatches.filter((m) => m.field === field).map((m) => [m.code, m.kind]);
    expect(by('main_group')).toEqual([['A-1', 'CASE_ONLY']]);
    expect(by('rack_id')).toEqual([['A-2', 'MISSING_IN_ERP']]);
    expect(by('uom')).toEqual([['A-3', 'INVALID_IN_SHEET']]);
    expect(by('gst_rate')).toEqual([['A-3', 'INVALID_IN_SHEET']]);
    expect(by('min_stock')).toEqual([]); // ERP 0 is "none set", as a blank cell; A-3: 5 = 5
    expect(by('indent_type')).toEqual([['A-2', 'NOT_IN_SHEET'], ['A-3', 'MISSING_IN_ERP']]);
    expect(c.mismatches.find((m) => m.code === 'A-2' && m.field === 'indent_type')!.note).toMatch(/guessed by migration 052/);
    const packing = c.indentTypes.find((t) => t.id === 1)!;
    expect(packing).toMatchObject({ sheetItems: 1, erpActive: 2, erpMatchesSheet: 1, erpUnsourced: 1 });
  });

  it('plans the backfill from the Indent Type cell only: set, confirm, clear a guess, keep a user\'s, leave the rest', () => {
    const s = parseItemMasterGrid(grid, COLUMNS);
    const items = [
      erp({ id: 10, item_code: 'A-1', indent_type_id: 1, indent_type_name: 'PACKING MATERIALS GOODS RECEIPT NOTE', indent_type_source: null }),
      erp({ id: 11, item_code: 'A-2', indent_type_id: 1, indent_type_name: 'PACKING MATERIALS GOODS RECEIPT NOTE', indent_type_source: null }),
      erp({ id: 12, item_code: 'A-3', indent_type_id: 1, indent_type_name: 'PACKING MATERIALS GOODS RECEIPT NOTE', indent_type_source: null }),
      erp({ id: 15, item_code: '04-08-03', indent_type_id: 2, indent_type_name: 'RAW MATERIAL GOODS RECEIPT NOTE' }),
      erp({ id: 14, item_code: 'X-8', indent_type_id: 2, indent_type_name: 'RAW MATERIAL GOODS RECEIPT NOTE' }),
    ];
    // By default a type the sheet does not give is kept (clearing is the deployer's explicit choice).
    const keep = planIndentTypeBackfill(s, items, LOOKUPS);
    expect(keep.lines.map((l) => [l.itemCode, l.action, l.afterId])).toEqual([['A-1', 'CONFIRM_SHEET', 1], ['A-3', 'SET_FROM_SHEET', 2]]);
    expect(keep.counts).toMatchObject({ setFromSheet: 1, confirmSheet: 1, clearUnsourced: 0, keptUnsourced: 1 });
    expect(keep.clearUnsourced).toBe(false);
    const p = planIndentTypeBackfill(s, items, LOOKUPS, { clearUnsourced: true });
    expect(keep.fingerprint).not.toBe(p.fingerprint);
    expect(p.blockedReason).toBeNull();
    expect(p.lines.map((l) => [l.itemCode, l.action, l.afterId])).toEqual([
      ['A-1', 'CONFIRM_SHEET', 1], ['A-2', 'CLEAR_UNSOURCED', null], ['A-3', 'SET_FROM_SHEET', 2],
    ]);
    // "TRADING MATERIAL GOODS RECEIPT NOTE" (one space) is not the lookup (two spaces): left alone and reported.
    expect(p.counts).toMatchObject({ setFromSheet: 1, confirmSheet: 1, clearUnsourced: 1, unresolved: 1, notInSheet: 1 });
    expect(p.unresolvedValues).toEqual([{ value: 'TRADING MATERIAL GOODS RECEIPT NOTE', items: 1, similarTo: 'TRADING MATERIAL  GOODS RECEIPT NOTE' }]);
    expect(p.perType.find((t) => t.id === 1)).toMatchObject({ before: 3, after: 1 });
    expect(p.perType.find((t) => t.id === null)).toMatchObject({ before: 0, after: 1 });

    // A user's classification is kept; the fingerprint follows the plan.
    const manual = items.map((e) => (e.id === 11 ? { ...e, indent_type_source: 'MANUAL' as const } : e));
    const p2 = planIndentTypeBackfill(s, manual, LOOKUPS, { clearUnsourced: true });
    expect(p2.counts).toMatchObject({ clearUnsourced: 0, keptManual: 1 });
    expect(p2.fingerprint).not.toBe(p.fingerprint);
    expect(planIndentTypeBackfill(s, items, LOOKUPS, { clearUnsourced: true }).fingerprint).toBe(p.fingerprint);
  });

  it('reads Lead Time as whole days and QC Required as Yes/No only; anything else is invalid, never guessed', () => {
    expect(parseLeadTimeDays('')).toEqual({ value: null, invalid: false });
    expect(parseLeadTimeDays('-')).toEqual({ value: null, invalid: false });
    expect(parseLeadTimeDays('7')).toEqual({ value: 7, invalid: false });
    expect(parseLeadTimeDays('0')).toEqual({ value: 0, invalid: false });
    expect(parseLeadTimeDays('7.0')).toEqual({ value: 7, invalid: false });
    expect(parseLeadTimeDays('10 days')).toEqual({ value: 10, invalid: false });
    expect(parseLeadTimeDays('1 Day')).toEqual({ value: 1, invalid: false });
    for (const bad of ['2 weeks', '7-10', 'ASAP', '7.5', '-3', '3651', 'one week']) {
      expect(parseLeadTimeDays(bad)).toEqual({ value: null, invalid: true });
    }
    expect(parseQcFlag('Yes')).toEqual({ value: true, invalid: false });
    expect(parseQcFlag('y')).toEqual({ value: true, invalid: false });
    expect(parseQcFlag('TRUE')).toEqual({ value: true, invalid: false });
    expect(parseQcFlag('No')).toEqual({ value: false, invalid: false });
    expect(parseQcFlag('0')).toEqual({ value: false, invalid: false });
    expect(parseQcFlag('')).toEqual({ value: null, invalid: false });
    expect(parseQcFlag('maybe')).toEqual({ value: null, invalid: true });
  });

  it('plans nothing from a tab without an Indent Type column, or one that lists under 90 % of the active codes', () => {
    const noType = parseItemMasterGrid(grid.map((r) => r.slice(0, 6)), COLUMNS);
    const p = planIndentTypeBackfill(noType, [erp({ id: 10, item_code: 'A-1', indent_type_id: 1 })], LOOKUPS);
    expect(p.blockedReason).toMatch(/no "Indent Type" column/);
    expect(p.lines).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => erp({ id: 100 + i, item_code: `M-${i}`, indent_type_id: 1 }));
    const partial = parseItemMasterGrid([['Item Code', 'Item Name', 'Indent Type'], ...many.slice(0, 20).map((e) => [e.item_code, 'x', ''])], COLUMNS);
    const p2 = planIndentTypeBackfill(partial, many, LOOKUPS);
    expect(p2.blockedReason).toMatch(/lists 20 of the 30 active ERP item codes/);
    expect(p2.lines).toEqual([]);
  });

  it('an unclassified item is never guessed into an indent type (inventory category RM is not RAW MATERIAL)', () => {
    const items = new Map([[7, { id: 7, item_code: 'RM-7', indent_type_id: null, indent_type_name: null, inventory_category: 'RM', item_description: 'Copper rod' }]]);
    const raw = { id: 2, name: 'RAW MATERIAL GOODS RECEIPT NOTE', code: 'RAW_MATERIAL_GOODS_RECEIPT_NOTE' };
    const warn = checkIndentItemTypes([{ itemId: 7 }], items, raw, 'MAPPED_ONLY_WARN');
    expect(warn.errors).toEqual([]);
    expect(warn.warnings.map((w) => w.reason)).toEqual(['ITEM_TYPE_UNMAPPED']);
    const strict = checkIndentItemTypes([{ itemId: 7 }], items, raw, 'STRICT');
    expect(strict.errors.map((w) => w.reason)).toEqual(['ITEM_TYPE_UNMAPPED']);
    const packed = new Map([[8, { id: 8, item_code: 'PK-8', indent_type_id: 1, indent_type_name: 'PACKING', item_description: 'Box' }]]);
    expect(checkIndentItemTypes([{ itemId: 8 }], packed, raw, 'MAPPED_ONLY_WARN').errors.map((e) => e.reason)).toEqual(['ITEM_TYPE_MISMATCH']);
  });
});

/* ── 2-4. Sync, report, backfill and search against a database ──────────────── */

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Engine = typeof import('../modules/google-sync/engine.js');
type Recon = typeof import('../modules/masters/item-sheet-reconciliation.js');

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let engine: Engine;
let recon: Recon;
let token = '';
let adminId = 0;
const auth = () => ({ Authorization: `Bearer ${token}` });
const TAB = 'Item Master';
const type: Record<string, number> = {};
const PACK = 'PACKING MATERIALS GOODS RECEIPT NOTE';
const RAW = 'RAW MATERIAL GOODS RECEIPT NOTE';
const STORES = 'STORES & SPARES GOODS RECEIPT NOTE';

const HEADER = ['Item Code', 'Item Name', 'Item Description', 'Main Group', 'Unit', 'Rack ID', 'HSN Code', 'Indent Type', 'GST% By HSN Code', 'QC Required', 'Lead Time'];
const SHEET: string[][] = [
  HEADER,
  ['IMS-001', 'Zip bag', 'Zip Bag 4x6', 'BAG', 'PCS', '2', '3926', PACK, '0.18', 'Yes', '7'],
  ['IMS-002', 'Bearing', 'Bearing 32214 Taper Roller', 'Bearing', 'NOS', 'H-03', '', '', '', '', ''],
  ['IMS-003', 'Coil Spring', '', 'Coil Spring', 'NOS', '', '', '', '', 'No', '2 weeks'],
  ['IMS-004', 'Copper rod', 'Copper rod 8mm', 'Copper', 'KG', '', '', RAW, '14', 'maybe', '10 days'],
  ['IMS-005', 'Gloves', 'Hand gloves', 'Safety', 'PAIR', 'A-1', '', '', '', '', ''],
  ['IMS-005', 'Gloves', 'Hand gloves', 'Safety', 'PAIR', 'B-2', '', '', '', '', ''],
];
const col = (h: string) => HEADER.indexOf(h);
/** The SHEET with some cells of one row replaced. */
const withCells = (code: string, cells: Record<string, string>): string[][] =>
  SHEET.map((r, i) => (i > 0 && r[0] === code ? r.map((v, c) => (HEADER[c]! in cells ? cells[HEADER[c]!]! : v)) : r));
let grid: string[][] = SHEET;

const sync = (g: string[][]) => engine.runSync({
  trigger: 'MANUAL', sheets: [TAB], reader: async (name) => (name === TAB ? g : []),
  actor: { userId: adminId, employeeId: '10221', name: 'Test Admin' },
});
const item = async (code: string) => (await query<Json>(
  `SELECT i.*, l.name AS indent_type_name FROM items i LEFT JOIN lookups l ON l.id = i.indent_type_id
    WHERE i.item_code = $1 AND i.deleted_at IS NULL`, [code],
))[0]!;
const setType = (code: string, typeName: string | null, source: string | null) => query(
  `UPDATE items SET indent_type_id = $2, indent_type_source = $3 WHERE item_code = $1`,
  [code, typeName === null ? null : type[typeName], source],
);
const base = '/api/v1/items/sheet-reconciliation';

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  engine = await import('../modules/google-sync/engine.js');
  recon = await import('../modules/masters/item-sheet-reconciliation.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  const login = await request(app).post('/api/v1/auth/login').send({ employeeId: '10221', password: 'Admin@12345' });
  token = login.body.data.accessToken;
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  for (const name of [PACK, RAW, STORES]) {
    const [row] = await query<{ id: string }>(
      `INSERT INTO lookups (category, code, name) VALUES ('INDENT_TYPE', $1, $2) RETURNING id`,
      [name.replace(/[^A-Z0-9]+/g, '_'), name],
    );
    type[name] = Number(row!.id);
  }
  recon.setItemSheetReaderForTests(async () => grid);
});

afterAll(async () => {
  recon?.setItemSheetReaderForTests(null);
  await closeDb?.();
});

describe('the Item Master sync', () => {
  it('stores the tab\'s Item Name, Rack ID and GST, and records SHEET as the source of an Indent Type it takes', async () => {
    const r = await sync(SHEET);
    expect(r.sheets[0]).toMatchObject({ inserted: 5 });
    const a = await item('IMS-001');
    expect(a).toMatchObject({ item_name: 'Zip bag', item_description: 'Zip Bag 4x6', rack_id: '2', indent_type_name: PACK, indent_type_source: 'SHEET' });
    expect(Number(a.gst_rate)).toBe(18);
    expect(await item('IMS-002')).toMatchObject({ item_name: 'Bearing', rack_id: 'H-03', indent_type_id: null, indent_type_source: null });
    expect(await item('IMS-003')).toMatchObject({ item_name: 'Coil Spring', item_description: 'Coil Spring' });
    expect(await item('IMS-005')).toMatchObject({ rack_id: 'A-1' }); // the first row of a repeated code
    const d = await item('IMS-004');
    expect(d).toMatchObject({ indent_type_name: RAW, indent_type_source: 'SHEET', gst_rate: null });
    const [gst] = await query<Json>(`SELECT error_code, raw_value FROM google_sync_errors WHERE error_code = 'INVALID_GST'`);
    expect(gst).toMatchObject({ error_code: 'INVALID_GST', raw_value: '14' });
    // QC Required (column M) and Lead Time (column T): Yes/No and whole days are taken as they stand.
    expect(a).toMatchObject({ qc_required: true, lead_time_days: 7 });
    expect(await item('IMS-002')).toMatchObject({ qc_required: false, lead_time_days: null });
    expect(await item('IMS-003')).toMatchObject({ qc_required: false, lead_time_days: null }); // "2 weeks" is refused
    expect(d).toMatchObject({ qc_required: false, lead_time_days: 10 }); // "maybe" is refused (a new item has no QC)
    const warn = await query<Json>(
      `SELECT error_code, raw_value FROM google_sync_errors WHERE error_code IN ('INVALID_LEAD_TIME', 'INVALID_QC_REQUIRED') ORDER BY error_code`,
    );
    expect(warn.map((w) => [w.error_code, w.raw_value])).toEqual([['INVALID_LEAD_TIME', '2 weeks'], ['INVALID_QC_REQUIRED', 'maybe']]);
  });

  it('never overwrites a valid ERP value with a blank or invalid cell (Item Name, Rack ID, GST, QC Required, Lead Time)', async () => {
    await sync(withCells('IMS-001', { 'Item Name': '', 'Rack ID': '', 'GST% By HSN Code': '', 'QC Required': '', 'Lead Time': '' }));
    const a = await item('IMS-001');
    expect(a).toMatchObject({ item_name: 'Zip bag', rack_id: '2', qc_required: true, lead_time_days: 7 });
    expect(Number(a.gst_rate)).toBe(18);
    await sync(withCells('IMS-001', { 'GST% By HSN Code': '0.14', 'QC Required': 'perhaps', 'Lead Time': '7-10' }));
    const b = await item('IMS-001');
    expect(b).toMatchObject({ qc_required: true, lead_time_days: 7 });
    expect(Number(b.gst_rate)).toBe(18);
    // An explicit value is taken: "No" switches QC off, a new lead time replaces the old.
    await sync(withCells('IMS-001', { 'QC Required': 'No', 'Lead Time': '12' }));
    expect(await item('IMS-001')).toMatchObject({ qc_required: false, lead_time_days: 12 });
    await sync(SHEET);
    expect(await item('IMS-001')).toMatchObject({ qc_required: true, lead_time_days: 7, rack_id: '2', item_name: 'Zip bag' });
    // A second run of the same tab changes nothing (every compared field is as stored).
    const again = await sync(SHEET);
    expect(again.sheets[0]).toMatchObject({ inserted: 0, updated: 0 });
  });

  it('keeps an ERP value when the tab lacks the column, and never clears a type on a blank cell', async () => {
    await setType('IMS-002', PACK, null); // a legacy guess
    const noRack = SHEET.map((r) => [...r.slice(0, col('Rack ID')), ...r.slice(col('Rack ID') + 1)]);
    await sync(noRack);
    expect(await item('IMS-002')).toMatchObject({ rack_id: 'H-03', indent_type_name: PACK, indent_type_source: null });
    await sync(SHEET);
    expect(await item('IMS-002')).toMatchObject({ rack_id: 'H-03', indent_type_name: PACK, indent_type_source: null });
  });

  it('p10: keeps an Indent Type a user chose in the Item Master form although column L names another; no type hands it back to column L', async () => {
    // What the Item Master form sends for an item: every field as stored, with the Indent Type chosen.
    const putItem = async (code: string, indentTypeId: number | null) => {
      const r = await item(code);
      return request(app).put(`/api/v1/items/${r.id}`).set(auth()).send({
        itemCode: r.item_code, itemName: r.item_name ?? '', itemDescription: r.item_description,
        itemTypeId: r.item_type_id, departmentId: r.department_id, costCentreId: r.cost_centre_id,
        mainGroupId: r.main_group_id, subMainGroupId: r.sub_main_group_id, uomId: r.uom_id,
        hsnCode: r.hsn_code ?? '', itemSpecification: r.item_specification ?? '',
        standardRate: r.standard_rate, reorderLevel: r.reorder_level, minStock: r.min_stock, maxStock: r.max_stock,
        reorderQty: r.reorder_qty, gstRate: r.gst_rate, isActive: r.is_active, qcRequired: r.qc_required,
        indentTypeId,
      });
    };
    expect(await item('IMS-004')).toMatchObject({ indent_type_name: RAW, indent_type_source: 'SHEET' });
    expect((await putItem('IMS-004', type[STORES]!)).status).toBe(200);
    expect(await item('IMS-004')).toMatchObject({ indent_type_name: STORES, indent_type_source: 'MANUAL' });

    // Column L still says RAW: the sync keeps the user's choice, and a repeated run finds nothing to change.
    await sync(SHEET);
    expect(await item('IMS-004')).toMatchObject({ indent_type_name: STORES, indent_type_source: 'MANUAL' });
    const again = await sync(SHEET);
    expect(again.sheets[0]).toMatchObject({ updated: 0 });
    expect(await item('IMS-001')).toMatchObject({ indent_type_name: PACK, indent_type_source: 'SHEET' }); // others: column L

    // Choosing no type hands the item back to column L at the next run.
    expect((await putItem('IMS-004', null)).status).toBe(200);
    expect(await item('IMS-004')).toMatchObject({ indent_type_id: null, indent_type_source: null });
    await sync(SHEET);
    expect(await item('IMS-004')).toMatchObject({ indent_type_name: RAW, indent_type_source: 'SHEET' });
  });
});

describe('the item search', () => {
  it('lists exactly the items classified under the indent type, and unclassified ones only when asked', async () => {
    const s = async (qs: string) => (await request(app).get(`/api/v1/items/search?${qs}`).set(auth())).body.data as Json[];
    const pack = await s(`indentTypeId=${type[PACK]}&limit=50`);
    expect(pack.map((r) => r.item_code)).toEqual(['IMS-001', 'IMS-002']);
    expect(pack[0]).toMatchObject({ total_count: 2, item_name: 'Zip bag', rack_id: '2', indent_type_source: 'SHEET' });
    expect((await s(`indentTypeId=${type[STORES]}`)).map((r) => r.item_code)).toEqual([]);
    expect((await s('unclassified=true')).map((r) => r.item_code)).toEqual(['IMS-003', 'IMS-005']);
    const page2 = await s(`indentTypeId=${type[PACK]}&limit=1&offset=1`);
    expect(page2.map((r) => [r.item_code, r.total_count])).toEqual([['IMS-002', 2]]);
  });

  it('the Item Master list filters by indent type and by where the type came from', async () => {
    const list = async (qs: string) => (await request(app).get(`/api/v1/items?${qs}`).set(auth())).body as Json;
    expect((await list(`indentTypeId=${type[PACK]}&pageSize=50`)).meta.total).toBe(2);
    expect((await list('indentTypeSource=UNSOURCED')).data.map((r: Json) => r.item_code)).toEqual(['IMS-002']);
    expect((await list('indentTypeSource=NONE&sortBy=itemCode&sortDir=asc')).data.map((r: Json) => r.item_code)).toEqual(['IMS-003', 'IMS-005']);
  });

  it('a type a user sets on the item is recorded as MANUAL; an edit that keeps it keeps its source', async () => {
    const it5 = await item('IMS-005');
    const body = { itemCode: 'IMS-005', itemDescription: 'Hand gloves', indentTypeId: type[STORES], isActive: true };
    const put = await request(app).put(`/api/v1/items/${it5.id}`).set(auth()).send(body);
    expect(put.status).toBe(200);
    expect(await item('IMS-005')).toMatchObject({ indent_type_name: STORES, indent_type_source: 'MANUAL' });
    const it1 = await item('IMS-001');
    await request(app).put(`/api/v1/items/${it1.id}`).set(auth()).send({ itemCode: 'IMS-001', itemDescription: 'Zip Bag 4x6 (edited)', indentTypeId: type[PACK], isActive: true }).expect(200);
    expect(await item('IMS-001')).toMatchObject({ indent_type_source: 'SHEET' });
    await sync(SHEET); // the sheet's description comes back; IMS-001 stays SHEET
  });
});

describe('the reconciliation report and the Indent Type backfill', () => {
  let fingerprint = '';

  it('reports what it read: rows, codes, the duplicate, ERP-only items and the type each field differs on', async () => {
    // An item made in the ERP that the tab does not list, and a legacy guess the sheet does not give.
    await request(app).post('/api/v1/items').set(auth()).send({ itemCode: 'IMS-900', itemDescription: 'ERP-only item', indentTypeId: type[RAW] }).expect(201);
    await setType('IMS-003', STORES, null);
    await setType('IMS-004', RAW, null); // matches the sheet, source not recorded yet
    await setType('IMS-001', STORES, null); // the sheet says PACKING
    const res = await request(app).get(base).set(auth());
    expect(res.status).toBe(200);
    const r = res.body.data as Json;
    expect(r.source).toMatchObject({ kind: 'INJECTED', tab: TAB });
    expect(r.sheet).toMatchObject({ dataRows: 6, blankRows: 0, rowsWithoutCode: 0, uniqueCodes: 5, duplicateCodes: 1, duplicateExtraRows: 1, conflictingDuplicates: 1 });
    expect(r.sheet.unmappedHeaders).toEqual([]);
    expect(r.match).toMatchObject({ matched: 5, missingInErp: 0, extraActive: 1, extraInactive: 0 });
    expect(r.lists.extra.rows).toEqual([expect.objectContaining({ code: 'IMS-900', isActive: true, referenced: false })]);
    const field = (f: string) => r.fields.find((x: Json) => x.field === f);
    expect(field('indent_type').byKind).toMatchObject({ DIFFERENT: 1, NOT_IN_SHEET: 3 });
    expect(field('gst_rate').byKind).toMatchObject({ INVALID_IN_SHEET: 1 });
    expect(r.backfill.counts).toMatchObject({ setFromSheet: 1, confirmSheet: 1, clearUnsourced: 0, keptUnsourced: 2, keptManual: 1, notInSheet: 1 });
    expect(field('lead_time_days')).toMatchObject({ header: 'Lead Time' });
    expect(field('lead_time_days').byKind).toMatchObject({ INVALID_IN_SHEET: 1 }); // IMS-003 "2 weeks"
    expect(field('qc_required').byKind).toMatchObject({ INVALID_IN_SHEET: 1 }); // IMS-004: maybe

    const page = await request(app).get(`${base}/rows?list=mismatches&field=indent_type&kind=NOT_IN_SHEET&pageSize=2&page=2`).set(auth());
    expect(page.body.meta).toMatchObject({ total: 3, page: 2, totalPages: 2 });
    expect(page.body.data).toHaveLength(1);
  });

  it('exports every finding as CSV and XLSX', async () => {
    const csv = await request(app).get(`${base}/export?format=csv`).set(auth());
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toMatch(/^﻿?Category,Item Code,Sheet Row,Field,Kind,Sheet Value,ERP Value,Note/);
    expect(csv.text).toContain('Duplicate code in sheet,IMS-005,"6, 7",Rack ID,Rows differ');
    const xlsx = await request(app).get(`${base}/export?format=xlsx`).set(auth()).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toMatch(/spreadsheetml/);
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe('PK');
  });

  it('the preview is a dry run: it lists the changes and their fingerprint and changes nothing', async () => {
    const keep = (await request(app).post(`${base}/indent-type-backfill/preview`).set(auth()).send({})).body.data as Json;
    expect(keep.lines.map((l: Json) => [l.itemCode, l.action])).toEqual([['IMS-001', 'SET_FROM_SHEET'], ['IMS-004', 'CONFIRM_SHEET']]);
    expect(keep.counts).toMatchObject({ clearUnsourced: 0, keptUnsourced: 2 });
    const res = await request(app).post(`${base}/indent-type-backfill/preview`).set(auth()).send({ clearUnsourced: true });
    expect(res.status).toBe(200);
    const p = res.body.data as Json;
    expect(p.fingerprint).not.toBe(keep.fingerprint);
    expect(p.blockedReason).toBeNull();
    expect(p.lineCount).toBe(4);
    expect(p.lines.map((l: Json) => [l.itemCode, l.action])).toEqual([
      ['IMS-001', 'SET_FROM_SHEET'], ['IMS-002', 'CLEAR_UNSOURCED'], ['IMS-003', 'CLEAR_UNSOURCED'], ['IMS-004', 'CONFIRM_SHEET'],
    ]);
    expect(p.confirmation).toBe('APPLY INDENT TYPES');
    fingerprint = p.fingerprint;
    expect(await item('IMS-002')).toMatchObject({ indent_type_name: PACK });
  });

  it('refuses a wrong confirmation, a stale preview and anyone without item.edit and sync.admin', async () => {
    const wrong = await request(app).post(`${base}/indent-type-backfill/apply`).set(auth()).send({ fingerprint, confirm: 'yes' });
    expect(wrong.status).toBe(422);
    const stale = await request(app).post(`${base}/indent-type-backfill/apply`).set(auth()).send({ fingerprint: 'f'.repeat(64), confirm: 'APPLY INDENT TYPES', clearUnsourced: true });
    expect(stale.status).toBe(409);
    // The preview with clearing cannot be applied as a plan without it (another plan, another hash).
    const otherMode = await request(app).post(`${base}/indent-type-backfill/apply`).set(auth()).send({ fingerprint, confirm: 'APPLY INDENT TYPES' });
    expect(otherMode.status).toBe(409);
    expect(stale.body.error.message).toMatch(/changed since the preview/);
    expect(await item('IMS-002')).toMatchObject({ indent_type_name: PACK });
    const noAuth = await request(app).post(`${base}/indent-type-backfill/apply`).send({ fingerprint, confirm: 'APPLY INDENT TYPES' });
    expect(noAuth.status).toBe(401);
  });

  it('applies the previewed plan, records every change before and after, and audits it', async () => {
    const res = await request(app).post(`${base}/indent-type-backfill/apply`).set(auth()).send({ fingerprint, confirm: 'APPLY INDENT TYPES', clearUnsourced: true });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ applied: 4, counts: { setFromSheet: 1, clearUnsourced: 2, confirmSheet: 1, keptManual: 1 } });
    const runId = res.body.data.backfillId;
    expect(await item('IMS-001')).toMatchObject({ indent_type_name: PACK, indent_type_source: 'SHEET' });
    expect(await item('IMS-002')).toMatchObject({ indent_type_id: null, indent_type_source: null });
    expect(await item('IMS-003')).toMatchObject({ indent_type_id: null, indent_type_source: null });
    expect(await item('IMS-004')).toMatchObject({ indent_type_name: RAW, indent_type_source: 'SHEET' });
    expect(await item('IMS-005')).toMatchObject({ indent_type_name: STORES, indent_type_source: 'MANUAL' });
    expect(await item('IMS-900')).toMatchObject({ indent_type_name: RAW, indent_type_source: 'MANUAL' });
    const lines = await query<Json>(
      `SELECT item_code, action, before_indent_type, before_source, after_indent_type, after_source
         FROM item_indent_type_backfill_lines WHERE backfill_id = $1 ORDER BY item_code`, [runId],
    );
    expect(lines).toEqual([
      { item_code: 'IMS-001', action: 'SET_FROM_SHEET', before_indent_type: STORES, before_source: null, after_indent_type: PACK, after_source: 'SHEET' },
      { item_code: 'IMS-002', action: 'CLEAR_UNSOURCED', before_indent_type: PACK, before_source: null, after_indent_type: null, after_source: null },
      { item_code: 'IMS-003', action: 'CLEAR_UNSOURCED', before_indent_type: STORES, before_source: null, after_indent_type: null, after_source: null },
      { item_code: 'IMS-004', action: 'CONFIRM_SHEET', before_indent_type: RAW, before_source: null, after_indent_type: RAW, after_source: 'SHEET' },
    ]);
    const [a] = await query<Json>(`SELECT actor_user_id, entity, message FROM audit_logs WHERE entity_label = $1`, [`Indent Type backfill #${runId}`]);
    expect(a).toMatchObject({ entity: 'items' });
    expect(Number(a!.actor_user_id)).toBe(adminId);
    expect(a!.message).toMatch(/1 set from the sheet, 2 cleared/);
    // One audit row per changed item, with the value before and after.
    const perItem = await query<Json>(
      `SELECT entity_label, before_data, after_data FROM audit_logs WHERE entity = 'items' AND message LIKE $1 ORDER BY entity_label`,
      [`Indent Type backfill #${runId} (%`],
    );
    expect(perItem.map((r) => r.entity_label)).toEqual(['IMS-001', 'IMS-002', 'IMS-003', 'IMS-004']);
    // The search follows at once (the item cache is dropped).
    const pack = (await request(app).get(`/api/v1/items/search?indentTypeId=${type[PACK]}`).set(auth())).body.data as Json[];
    expect(pack.map((r) => r.item_code)).toEqual(['IMS-001']);
  });

  it('is idempotent: a second preview plans nothing and an apply says there is nothing to do', async () => {
    const p = (await request(app).post(`${base}/indent-type-backfill/preview`).set(auth()).send({ fresh: true })).body.data as Json;
    expect(p.lineCount).toBe(0);
    const again = await request(app).post(`${base}/indent-type-backfill/apply`).set(auth()).send({ fingerprint: p.fingerprint, confirm: 'APPLY INDENT TYPES' });
    expect(again.status).toBe(422);
    expect(again.body.error.message).toMatch(/Nothing to apply/);
  });

  it('refuses to plan from a tab without its Indent Type column', async () => {
    grid = SHEET.map((r) => r.filter((_, i) => i !== HEADER.indexOf('Indent Type')));
    try {
      const p = (await request(app).post(`${base}/indent-type-backfill/preview`).set(auth()).send({ fresh: true })).body.data as Json;
      expect(p.blockedReason).toMatch(/no "Indent Type" column/);
      expect(p.lineCount).toBe(0);
      const apply = await request(app).post(`${base}/indent-type-backfill/apply`).set(auth()).send({ fingerprint: p.fingerprint, confirm: 'APPLY INDENT TYPES' });
      expect(apply.status).toBe(422);
    } finally {
      grid = SHEET;
    }
  });

  it('lists the runs and their lines, and reverts one (once)', async () => {
    const runs = (await request(app).get(`${base}/indent-type-backfill/runs`).set(auth())).body.data as Json[];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ source_kind: 'INJECTED', set_from_sheet: 1, cleared: 2, confirmed: 1, line_count: 4, reverted_at: null });
    const lines = await request(app).get(`${base}/indent-type-backfill/runs/${runs[0]!.id}/lines?action=CLEAR_UNSOURCED`).set(auth());
    expect(lines.body.meta.total).toBe(2);
    const wrong = await request(app).post(`${base}/indent-type-backfill/runs/${runs[0]!.id}/revert`).set(auth()).send({ confirm: 'REVERT' });
    expect(wrong.status).toBe(422);
    const ok = await request(app).post(`${base}/indent-type-backfill/runs/${runs[0]!.id}/revert`).set(auth()).send({ confirm: 'REVERT INDENT TYPES' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ reverted: 4, skipped: 0 });
    expect(await item('IMS-002')).toMatchObject({ indent_type_name: PACK, indent_type_source: null });
    expect(await item('IMS-001')).toMatchObject({ indent_type_name: STORES, indent_type_source: null });
    const twice = await request(app).post(`${base}/indent-type-backfill/runs/${runs[0]!.id}/revert`).set(auth()).send({ confirm: 'REVERT INDENT TYPES' });
    expect(twice.status).toBe(409);
  });

  it('accepts an uploaded extract only on a server started with ITEM_MASTER_SNAPSHOT_UPLOAD=true', async () => {
    const res = await request(app).post(`${base}/snapshot`).set(auth())
      .attach('file', Buffer.from(JSON.stringify(SHEET)), { filename: 'item-master.json', contentType: 'application/json' });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/switched off on this server/);
    const status = (await request(app).get(`${base}/source`).set(auth())).body.data as Json;
    expect(status).toMatchObject({ tab: TAB, googleConfigured: false, snapshotUploadAllowed: false, snapshot: null, injected: true });
  });
});
