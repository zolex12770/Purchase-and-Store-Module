/**
 * Indent Types come from Item Master column L (owner directive, 2026-12-01 evening).
 *
 *   1. A sheet error ("#N/A (...)") or a "Loading..." placeholder is never a value: no master row is
 *      made from it; the error is reported per row, a loading tab once per run.
 *   2. At the end of every Item Master run the ERP agrees with column L: a blank / #N/A cell clears
 *      a type the item had from the sheet (audited; a type set by hand is kept), INDENT_TYPE entries
 *      column L carries are ON and every other entry OFF (admin-made too, audited, never deleted),
 *      and a sync-made entry takes the majority spelling. A partial run, a "Loading..." cell or a
 *      collapse of the valid cells below half of the baseline holds the clearing and the switch-off.
 *   3. The dropdown (GET /lookups/indent-types/item-master) lists exactly the types active items
 *      carry from column L, with counts; ?withHistory=true adds the types documents carry.
 *   4. Indent / PO / GRN Type tab: no Indent Type, no PO Type. Purchase Indent tab: an unseen type is
 *      created switched off. Purchase Order tab: a PO takes the one Indent Type of its indents.
 *   5. Supporting Masters: INDENT_TYPE cannot be created, switched or deleted (409); PO_TYPE retired.
 *   6. Indents: a column-L type is required; items of another type are refused; unclassified ones
 *      follow indent.item_type_rule (warnings returned); an edit keeps the stored type.
 *   7. Items search: the type's items, the unclassified ones, or both.
 *   8. Migrations 072 and 077.
 *
 * Every read of a tab goes through an injected reader: nothing here reads Google.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { unavailableCellKind, isUnavailableCell } from '../domain/sheet-values.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

describe('sheet error values and loading placeholders', () => {
  it('recognises Google Sheets errors (with or without the note) and loading placeholders, nothing else', () => {
    expect(unavailableCellKind("#N/A (Did not find value '1161070001' in VLOOKUP evaluation.)")).toBe('ERROR');
    expect(unavailableCellKind('#N/A')).toBe('ERROR');
    expect(unavailableCellKind('#REF!')).toBe('ERROR');
    expect(unavailableCellKind('#VALUE! ()')).toBe('ERROR');
    expect(unavailableCellKind('#DIV/0!')).toBe('ERROR');
    expect(unavailableCellKind('#NAME?')).toBe('ERROR');
    expect(unavailableCellKind('Loading...')).toBe('LOADING');
    expect(unavailableCellKind('Loading... (Loading data…)')).toBe('LOADING');
    expect(unavailableCellKind('Loading…')).toBe('LOADING');
    for (const ok of ['', '   ', 'Raw Material Purchase Indent', '#12 bolt', 'Loading bay tools', 'NA', 'N/A']) {
      expect(isUnavailableCell(ok)).toBe(false);
    }
  });
});

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let engine: typeof import('../modules/google-sync/engine.js');
let token = '';
let adminId = 0;
const auth = () => ({ Authorization: `Bearer ${token}` });
const TAB = 'Item Master';
const TYPES_TAB = 'Indent / PO / GRN Type';
const HEADER = ['Item Code', 'Item Name', 'Item Description', 'Main Group', 'Unit', 'Indent Type', 'QC Required'];
const RAW_SHEET = 'Raw Material Purchase Indent';
const CHEM_SHEET = 'Chemical Material Purchase Indent';
const TOOLS = 'Tools & Dies Purchase Indent';
const NA = "#N/A (Did not find value 'IT-003' in VLOOKUP evaluation.)";
const row = (code: string, type: string) => [code, `Name ${code}`, `Item ${code}`, 'Group', 'NOS', type, 'No'];
/** Column L as the owner's sheet has it: real types, an error, a blank, and three spellings of one type. */
const BASE: Record<string, string> = {
  'IT-001': RAW_SHEET,
  'IT-002': CHEM_SHEET,
  'IT-003': NA,
  'IT-004': '',
  // The minority spelling first: the entry is created with it, the majority spelling wins at tab end.
  'IT-005': 'TOOLS & DIES PURCHASE INDENT',
  'IT-006': TOOLS,
  'IT-007': 'Tools  &  Dies  Purchase Indent',
  'IT-008': '',
};
const sheet = (cells: Record<string, string>) => [HEADER, ...Object.entries(cells).map(([code, type]) => row(code, type))];
const SHEET = sheet(BASE);
const ids: Record<string, number> = {};

const sync = (tab: string, g: string[][]) => engine.runSync({
  trigger: 'MANUAL', sheets: [tab], reader: async (name) => (name === tab ? g : []),
  actor: { userId: adminId, employeeId: '10221', name: 'Test Admin' },
});
const columnL = (r: Awaited<ReturnType<typeof sync>>) => r.sheets[0]!.columnL!;
const item = async (code: string) => (await query<Json>(
  `SELECT i.id, i.indent_type_id, i.indent_type_source, l.name AS indent_type_name
     FROM items i LEFT JOIN lookups l ON l.id = i.indent_type_id
    WHERE i.item_code = $1 AND i.deleted_at IS NULL`, [code],
))[0]!;
const lookup = async (id: number) => (await query<Json>('SELECT * FROM lookups WHERE id = $1', [id]))[0]!;
const typeByName = async (name: string) => (await query<Json>(
  "SELECT * FROM lookups WHERE category = 'INDENT_TYPE' AND lower(name) = lower($1) AND deleted_at IS NULL", [name],
))[0];
/** The audit rows the column-L alignment writes (lookup switches and renames, item clears). */
const columnLAudit = () => query<Json>(
  `SELECT entity, entity_id, entity_label, before_data, after_data, message FROM audit_logs
    WHERE source = 'GOOGLE_SYNC' AND message LIKE '%column L%' ORDER BY id`,
);
const dropdown = async (withHistory = false) => {
  const { invalidateAllMasters } = await import('../core/cache.js');
  invalidateAllMasters();
  const res = await request(app).get(`/api/v1/lookups/indent-types/item-master${withHistory ? '?withHistory=true' : ''}`).set(auth());
  expect(res.status).toBe(200);
  return res.body as { data: Json[]; meta: Json };
};

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  engine = await import('../modules/google-sync/engine.js');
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

  // Production as of 2026-12-01: the type tab's GRN names active as Indent Types, column L's own type
  // stored upper-case and switched off, an administrator's entry, a history type, a "General" entry.
  const mk = async (category: string, name: string, active: boolean, seed = 'google-sync') => Number((await query<{ id: string }>(
    `INSERT INTO lookups (category, code, name, is_active, extra) VALUES ($1, $2, $3, $4, jsonb_build_object('seed', $5::text)) RETURNING id`,
    [category, name.toUpperCase().replace(/[^A-Z0-9]+/g, '_'), name, active, seed],
  ))[0]!.id);
  ids.grnRaw = await mk('INDENT_TYPE', 'RAW MATERIAL GOODS RECEIPT NOTE', true);
  ids.grnStores = await mk('INDENT_TYPE', 'STORES & SPARES GOODS RECEIPT NOTE', true);
  ids.raw = await mk('INDENT_TYPE', 'RAW MATERIAL PURCHASE INDENT', false);
  ids.adminMade = await mk('INDENT_TYPE', 'Admin Classification', true, '');
  ids.legacy = await mk('INDENT_TYPE', 'Consumable', false);
  ids.general = await mk('INDENT_TYPE', 'General', true, '');
  ids.legacyPoType = await mk('PO_TYPE', 'Standard', true);
  const [dept] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', 'IT_DEPT', 'IT Dept', true) RETURNING id");
  const [cc] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('COST_CENTRE', 'IT_CC', 'IT CC', true) RETURNING id");
  ids.dept = Number(dept!.id);
  ids.cc = Number(cc!.id);
});

afterAll(async () => {
  await closeDb?.();
});

describe('the Item Master sync and column L', () => {
  it('files items under column L\'s types, never under an error or placeholder, and makes no master row of one', async () => {
    const r = await sync(TAB, SHEET);
    expect(r.sheets[0]).toMatchObject({ inserted: 8 });
    expect(await item('IT-001')).toMatchObject({ indent_type_id: ids.raw, indent_type_source: 'SHEET' });
    const chem = await typeByName(CHEM_SHEET);
    ids.chem = Number(chem!.id);
    expect(await item('IT-002')).toMatchObject({ indent_type_id: ids.chem, indent_type_source: 'SHEET' });
    for (const code of ['IT-003', 'IT-004', 'IT-008']) expect(await item(code)).toMatchObject({ indent_type_id: null });
    // Three spellings of one type are one entry.
    ids.tools = Number((await item('IT-005')).indent_type_id);
    for (const code of ['IT-006', 'IT-007']) expect(Number((await item(code)).indent_type_id)).toBe(ids.tools);
    expect(await query<Json>("SELECT name FROM lookups WHERE name ~* '^(#N/A|#REF|loading)'")).toEqual([]);
    const issues = await query<Json>("SELECT error_code, business_key FROM google_sync_errors WHERE error_code = 'SHEET_CELL_ERROR'");
    expect(issues.map((i) => i.business_key)).toEqual(['IT-003']);
    expect(columnL(r)).toMatchObject({ status: 'APPLIED', valid: 5, blank: 2, error: 1, loading: 0, cleared: 0 });
  });

  it('switches on exactly the types column L carries and off every other entry (admin-made too), audited, nothing deleted', async () => {
    expect((await lookup(ids.raw)).is_active).toBe(true);
    expect((await lookup(ids.chem)).is_active).toBe(true);
    expect((await lookup(ids.tools)).is_active).toBe(true);
    for (const off of [ids.grnRaw, ids.grnStores, ids.adminMade, ids.general, ids.legacy]) {
      expect(await lookup(off!)).toMatchObject({ is_active: false, deleted_at: null });
    }
    const audit = await columnLAudit();
    const switched = audit.filter((a) => a.entity === 'lookup' && 'is_active' in (a.after_data ?? {}));
    expect(switched.map((a) => [Number(a.entity_id), a.after_data.is_active]).sort((a, b) => a[0] - b[0]))
      .toEqual([[ids.grnRaw, false], [ids.grnStores, false], [ids.raw, true], [ids.adminMade, false], [ids.general, false]]
        .sort((a, b) => Number(a[0]) - Number(b[0])));
  });

  it('spells a sync-made type the way most column-L rows do, audited', async () => {
    expect((await lookup(ids.tools)).name).toBe(TOOLS);
    expect((await lookup(ids.raw)).name).toBe(RAW_SHEET);
    const renames = (await columnLAudit()).filter((a) => a.entity === 'lookup' && 'name' in (a.after_data ?? {}));
    expect(renames.map((a) => [a.before_data.name, a.after_data.name]).sort()).toEqual([
      ['RAW MATERIAL PURCHASE INDENT', RAW_SHEET], ['TOOLS & DIES PURCHASE INDENT', TOOLS],
    ].sort());
  });

  it('changes nothing on a second run of the same column L', async () => {
    const before = (await columnLAudit()).length;
    const r = await sync(TAB, SHEET);
    expect(columnL(r)).toMatchObject({ status: 'APPLIED', cleared: 0, activated: 0, deactivated: 0, renamed: 0 });
    expect((await columnLAudit()).length).toBe(before);
  });

  it('offers "General" only while column L has it', async () => {
    expect((await dropdown()).data.map((t) => t.name)).not.toContain('General');
    await sync(TAB, sheet({ ...BASE, 'IT-008': 'General' }));
    expect((await dropdown()).data.map((t) => t.name)).toContain('General');
    expect((await lookup(ids.general)).is_active).toBe(true);
    await sync(TAB, SHEET);
    expect((await dropdown()).data.map((t) => t.name)).not.toContain('General');
    expect(await item('IT-008')).toMatchObject({ indent_type_id: null, indent_type_source: null });
  });

  it('unclassifies a sheet-sourced item whose cell turns blank or #N/A, keeps a type set by hand, and audits it', async () => {
    await query("UPDATE items SET indent_type_id = $1, indent_type_source = 'MANUAL' WHERE item_code = 'IT-004'", [ids.adminMade]);
    const r = await sync(TAB, sheet({ ...BASE, 'IT-001': '', 'IT-002': '#N/A' }));
    expect(columnL(r)).toMatchObject({ status: 'APPLIED', cleared: 2 });
    expect(await item('IT-001')).toMatchObject({ indent_type_id: null, indent_type_source: null });
    expect(await item('IT-002')).toMatchObject({ indent_type_id: null, indent_type_source: null });
    expect(await item('IT-004')).toMatchObject({ indent_type_id: ids.adminMade, indent_type_source: 'MANUAL' });
    const [cleared] = (await columnLAudit()).filter((a) => a.entity === 'items').slice(-1);
    expect(cleared!.before_data.items.map((i: Json) => [i.code, i.indentTypeId, i.cell])).toEqual([
      ['IT-001', ids.raw, 'BLANK'], ['IT-002', ids.chem, 'ERROR'],
    ]);
    // Nothing carries them now: switched off, never deleted. A type set by hand is not column L's.
    expect(await lookup(ids.raw)).toMatchObject({ is_active: false, deleted_at: null });
    expect(await lookup(ids.chem)).toMatchObject({ is_active: false, deleted_at: null });
    expect((await lookup(ids.adminMade)).is_active).toBe(false);
    expect((await dropdown()).data.map((t) => t.name)).toEqual([TOOLS]);

    const back = await sync(TAB, SHEET);
    expect(columnL(back)).toMatchObject({ status: 'APPLIED', activated: 2 });
    expect(await item('IT-001')).toMatchObject({ indent_type_id: ids.raw, indent_type_source: 'SHEET' });
  });

  it('holds everything back while cells are still "Loading...": nothing cleared, nothing switched off', async () => {
    const r = await sync(TAB, sheet({ ...BASE, 'IT-001': 'Loading...', 'IT-002': '' }));
    expect(columnL(r)).toMatchObject({ status: 'HELD', cleared: 0, deactivated: 0, loading: 1 });
    expect(columnL(r).reasons.join(' ')).toMatch(/Loading/);
    expect(await item('IT-001')).toMatchObject({ indent_type_id: ids.raw });
    expect(await item('IT-002')).toMatchObject({ indent_type_id: ids.chem });
    expect((await lookup(ids.chem)).is_active).toBe(true);
    const held = await query<Json>("SELECT error_code FROM google_sync_errors WHERE error_code = 'INDENT_TYPE_ALIGNMENT_HELD'");
    expect(held.length).toBeGreaterThan(0);
  });

  it('holds everything back when the valid cells collapse below half of the last applied run', async () => {
    const cells = Object.fromEntries(Object.keys(BASE).map((code) => [code, code === 'IT-006' ? TOOLS : '']));
    const r = await sync(TAB, sheet(cells));
    expect(columnL(r)).toMatchObject({ status: 'HELD', valid: 1, cleared: 0, deactivated: 0 });
    expect(columnL(r).reasons.join(' ')).toMatch(/under half of the 5 of the last applied run/);
    expect(await item('IT-001')).toMatchObject({ indent_type_id: ids.raw });
    expect(await item('IT-005')).toMatchObject({ indent_type_id: ids.tools });
  });

  it('never clears an item the run skipped because its ERP change is still being written to the sheet', async () => {
    const it1 = await item('IT-001');
    await query("UPDATE google_sheet_mappings SET is_enabled = TRUE, writeback_enabled = TRUE WHERE sheet_name = 'Item Master'");
    await query("INSERT INTO sheet_writeback_queue (tab, record_key, record_label, changed_fields) VALUES ('Item Master', $1, 'IT-001', '{item_description}')", [String(it1.id)]);
    try {
      const r = await sync(TAB, sheet({ ...BASE, 'IT-001': '' }));
      expect(columnL(r)).toMatchObject({ status: 'APPLIED', cleared: 0 });
      expect(await item('IT-001')).toMatchObject({ indent_type_id: ids.raw, indent_type_source: 'SHEET' });
    } finally {
      await query("DELETE FROM sheet_writeback_queue WHERE tab = 'Item Master'");
      await query("UPDATE google_sheet_mappings SET writeback_enabled = FALSE WHERE sheet_name = 'Item Master'");
    }
  });

  it('holds a partial run, and before any applied run compares with the items already classified from column L', async () => {
    const { withTransaction } = await import('../db/index.js');
    const domain = await import('../domain/item-master-indent-types.js');
    const run = domain.newColumnLRun();
    run.cells.set('IT-001', 'BLANK');
    const base = { run, hasColumn: true, loadingSeen: false, jobId: 0, actor: { userId: adminId } };
    const partial = await withTransaction((tx) => domain.alignIndentTypesWithColumnL(tx, { ...base, partial: true, baseline: null }));
    expect(partial).toMatchObject({ status: 'HELD', cleared: 0, deactivated: 0 });
    expect(partial.reasons.join(' ')).toMatch(/batch failed/);
    const fromItems = await withTransaction((tx) => domain.columnLBaseline(tx, null));
    expect(fromItems).toEqual({ valid: 5, from: 'ITEMS' });
    const firstRun = await withTransaction((tx) => domain.alignIndentTypesWithColumnL(tx, { ...base, partial: false, baseline: fromItems }));
    expect(firstRun).toMatchObject({ status: 'HELD', cleared: 0 });
    expect(firstRun.reasons.join(' ')).toMatch(/items the ERP holds classified from column L/);
    expect(await item('IT-001')).toMatchObject({ indent_type_id: ids.raw });
  });

  it('reads neither an Indent Type nor a PO Type from the "Indent / PO / GRN Type" tab', async () => {
    const before = await query<Json>("SELECT id, is_active FROM lookups WHERE category IN ('INDENT_TYPE', 'PO_TYPE') ORDER BY id");
    await sync(TYPES_TAB, [
      ['Indent Type', 'GRN Type', 'PO Type'],
      ['RAW MATERIAL GOODS RECEIPT NOTE', 'RAW MATERIAL GOODS RECEIPT NOTE', 'RAW MATERIAL GOODS RECEIPT NOTE'],
      ['NEW GRN ONLY NAME', 'NEW GRN ONLY NAME', 'NEW PO ONLY NAME'],
    ]);
    expect(await query<Json>("SELECT id, is_active FROM lookups WHERE category IN ('INDENT_TYPE', 'PO_TYPE') ORDER BY id")).toEqual(before);
    expect(await query<Json>("SELECT name FROM lookups WHERE category = 'GRN_TYPE' AND name = 'NEW GRN ONLY NAME' AND is_active")).toHaveLength(1);
  });

  it('creates an indent type it has not seen from the Purchase Indent tab switched off: a history type, never offered', async () => {
    const r = await sync('Purchase Indent', [
      ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Department'],
      ['SH-IND-1', '2026-11-30', 'Historic FMS Type', 'IT-001', 'Item IT-001', '5', 'NOS', 'IT Dept'],
    ]);
    expect(r.sheets[0]!.inserted, JSON.stringify(r.sheets[0])).toBeGreaterThan(0);
    const historic = await typeByName('Historic FMS Type');
    expect(historic).toMatchObject({ is_active: false });
    ids.historic = Number(historic!.id);
    expect((await dropdown()).data.map((t) => t.id)).not.toContain(ids.historic);
    // p12: the indent does not keep the FMS word: the post-run fill (zolex_fill_indent_categories) gives it its
    // item's column-L category (IT-001 = Raw Material) and logs the word it replaced.
    const ind = (await query<Json>("SELECT id, indent_type_id FROM purchase_indent_headers WHERE indent_no = 'SH-IND-1'"))[0]!;
    expect(Number(ind.indent_type_id)).toBe(ids.raw);
    const log = await query<Json>("SELECT old_type_name, new_type_id, evidence FROM indent_type_fill_log WHERE doc_type = 'INDENT' AND doc_id = $1", [ind.id]);
    expect(log.map((l) => [l.old_type_name, Number(l.new_type_id), l.evidence])).toEqual([['Historic FMS Type', ids.raw, 'every item of the indent (Item Master)']]);
    const history = (await dropdown(true)).meta.history as Json[];
    expect(history.find((h) => h.id === ids.historic)?.indentCount ?? 0).toBe(0);
  });

  it('gives a sheet PO the one Indent Type of its indents, keeps the tab\'s PO Type as history, and lists one it cannot classify', async () => {
    const header = ['Indent No.', 'Indent Type', 'Date', 'Time', 'PO No', 'PO Type', 'Item Code', 'Item Description',
      'Item Specification', 'Indent Qty', 'PO Qty', 'UOM', 'Rate/pc', 'Discount %', 'Final Rate/pc', 'Amount', 'Supplier Name'];
    const r = await sync('Purchase Order', [
      header,
      ['SH-IND-1', 'Historic FMS Type', '2026-11-30', '', 'SH-PO-1', 'Sheet Standard', 'IT-001', 'Item IT-001', '', '5', '5', 'NOS', '10', '0', '10', '50', 'Sheet Supplier'],
      ['', '', '2026-11-30', '', 'SH-PO-2', 'Sheet Standard', 'IT-002', 'Item IT-002', '', '', '3', 'NOS', '10', '0', '10', '30', 'Sheet Supplier'],
    ]);
    expect(r.sheets[0]!.inserted, JSON.stringify(r.sheets[0])).toBeGreaterThan(0);
    const pos = await query<Json>(
      `SELECT p.po_no, p.indent_type_id, pt.name AS po_type FROM purchase_order_headers p
         LEFT JOIN lookups pt ON pt.id = p.po_type_id WHERE p.po_no IN ('SH-PO-1', 'SH-PO-2') ORDER BY p.po_no`,
    );
    expect(pos.map((p) => [p.po_no, p.indent_type_id === null ? null : Number(p.indent_type_id), p.po_type])).toEqual([
      ['SH-PO-1', ids.raw, 'Sheet Standard'], // its indent's category
      // p12: linked to no indent, so the run reports it unclassified; the post-run fill then gives it its item's
      // column-L category (IT-002 = Chemical), logged.
      ['SH-PO-2', ids.chem, 'Sheet Standard'],
    ]);
    const issues = await query<Json>("SELECT business_key FROM google_sync_errors WHERE error_code = 'PO_TYPE_UNCLASSIFIED'");
    expect(issues.map((i) => i.business_key)).toEqual(['SH-PO-2']);
    const log = await query<Json>(
      "SELECT f.evidence FROM indent_type_fill_log f JOIN purchase_order_headers p ON p.id = f.doc_id WHERE f.doc_type = 'PO' AND p.po_no = 'SH-PO-2'");
    expect(log.map((l) => l.evidence)).toEqual(['every item of the PO (Item Master)']);
  });
});

describe('GET /lookups/indent-types/item-master', () => {
  it('lists exactly the types active items carry from column L, with counts — never GRN names, admin-made or history entries', async () => {
    // Even switched on by hand, an entry column L does not carry is not offered.
    await query('UPDATE lookups SET is_active = TRUE WHERE id = ANY($1)', [[ids.grnStores, ids.adminMade, ids.legacy]]);
    const { data, meta } = await dropdown();
    expect(data.map((t) => [t.name, t.itemCount])).toEqual([[CHEM_SHEET, 1], [RAW_SHEET, 1], [TOOLS, 3]]);
    expect(meta).toMatchObject({ source: 'ITEM_MASTER_COLUMN_L', activeItems: 8, classifiedItems: 6, unclassifiedItems: 2, itemTypeRule: 'MAPPED_ONLY_WARN' });
    await query('UPDATE lookups SET is_active = FALSE WHERE id = ANY($1)', [[ids.grnStores, ids.adminMade, ids.legacy]]);
  });
});

describe('Supporting Masters: Indent Type from column L, PO Type retired', () => {
  const api = (p: string) => `/api/v1/lookups${p}`;

  it('refuses to create, switch, rename or delete an Indent Type, and keeps its description and sort order editable', async () => {
    const created = await request(app).post(api('/INDENT_TYPE')).set(auth()).send({ code: 'NEW_TYPE', name: 'New Type' });
    expect(created.status).toBe(409);
    expect(created.body.error.message).toMatch(/Item Master column L/);
    const raw = await lookup(ids.raw);
    const body = { code: raw.code, name: raw.name, description: '', sortOrder: 0, isActive: true };
    expect((await request(app).put(api(`/INDENT_TYPE/${ids.raw}`)).set(auth()).send({ ...body, isActive: false })).status).toBe(409);
    expect((await request(app).put(api(`/INDENT_TYPE/${ids.raw}`)).set(auth()).send({ ...body, name: 'Raw' })).status).toBe(409);
    const edited = await request(app).put(api(`/INDENT_TYPE/${ids.raw}`)).set(auth()).send({ ...body, description: 'From column L', sortOrder: 3 });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await lookup(ids.raw)).toMatchObject({ description: 'From column L', sort_order: 3, is_active: true });
    expect((await request(app).delete(api(`/INDENT_TYPE/${ids.legacy}`)).set(auth())).status).toBe(409);
    expect((await lookup(ids.legacy)).deleted_at).toBeNull();
  });

  it('marks PO Type retired: not created any more, its legacy values still readable', async () => {
    const cats = await request(app).get(api('/categories')).set(auth());
    const byCat = new Map((cats.body.data as Json[]).map((c) => [c.category, c]));
    expect(byCat.get('PO_TYPE')).toMatchObject({ retired: true });
    expect(byCat.get('INDENT_TYPE')).toMatchObject({ retired: false, source: 'ITEM_MASTER_COLUMN_L' });
    const created = await request(app).post(api('/PO_TYPE')).set(auth()).send({ code: 'URGENT', name: 'Urgent' });
    expect(created.status).toBe(409);
    expect(created.body.error.message).toMatch(/retired/);
    const legacy = await request(app).get(api('/PO_TYPE')).set(auth());
    expect(legacy.status).toBe(200);
    expect((legacy.body.data as Json[]).map((l) => l.name)).toContain('Standard');
  });
});

describe('indents and column-L Indent Types', () => {
  const lineOf = async (code: string) => ({ itemId: Number((await item(code)).id), indentQty: '2', estimatedRate: '10' });
  const create = (body: Json) => request(app).post('/api/v1/indents').set(auth())
    .send({ departmentId: ids.dept, costCentreId: ids.cc, requiredByDate: '2099-12-31', ...body });
  const setRule = (rule: string) => query("UPDATE app_settings SET value = to_jsonb($1::text) WHERE key = 'indent.item_type_rule'", [rule]);

  it('refuses a type column L does not give (history, GRN name, admin-made) and an indent with no type at all', async () => {
    for (const bad of [ids.legacy, ids.grnRaw, ids.adminMade]) {
      const res = await create({ indentTypeId: bad, lines: [await lineOf('IT-001')] });
      expect(res.status).toBe(422);
      expect(res.body.error.issues?.[0]).toMatchObject({ field: 'indentTypeId' });
      expect(res.body.error.issues[0].message).toMatch(/Item Master column L/);
    }
    const none = await create({ lines: [await lineOf('IT-001')] });
    expect(none.status).toBe(422);
    expect(none.body.error.issues?.[0]).toMatchObject({ field: 'indentTypeId' });
  });

  it('refuses an item column L files under another type (ITEM_TYPE_MISMATCH)', async () => {
    const res = await create({ indentTypeId: ids.raw, lines: [await lineOf('IT-001'), await lineOf('IT-002')] });
    expect(res.status).toBe(422);
    expect(res.body.error.issues).toEqual([expect.objectContaining({ field: 'lines.1.itemId' })]);
    expect(res.body.error.issues[0].message).toMatch(/IT-002 is a Chemical Material Purchase Indent item in Item Master column L/);
  });

  it('accepts an unclassified item with a warning under MAPPED_ONLY_WARN and returns it; refuses it under STRICT', async () => {
    const ok = await create({ indentTypeId: ids.raw, lines: [await lineOf('IT-001'), await lineOf('IT-003')] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.type_warnings).toEqual([
      expect.objectContaining({ line: 2, itemCode: 'IT-003', reason: 'ITEM_TYPE_UNMAPPED' }),
    ]);
    ids.indent = Number(ok.body.data.id);
    await setRule('STRICT');
    try {
      const strict = await create({ indentTypeId: ids.raw, lines: [await lineOf('IT-003')] });
      expect(strict.status).toBe(422);
      expect(strict.body.error.issues?.[0]).toMatchObject({ field: 'lines.0.itemId' });
    } finally {
      await setRule('MAPPED_ONLY_WARN');
    }
  });

  it('keeps the stored type on an edit that does not send it', async () => {
    const res = await request(app).put(`/api/v1/indents/${ids.indent}`).set(auth()).send({
      departmentId: ids.dept, costCentreId: ids.cc, requiredByDate: '2099-12-31', lines: [await lineOf('IT-001')],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Number(res.body.data.indent_type_id)).toBe(ids.raw);
    expect(res.body.data.type_warnings).toEqual([]);
  });

  it('lets an older indent keep its type while edited; a changed type must be one of column L', async () => {
    const [older] = await query<Json>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, indent_type_id, department_id, status, created_by)
       VALUES ('ZI/IT/0001', CURRENT_DATE, $1, $2, 'DRAFT', $3) RETURNING id`, [ids.legacy, ids.dept, adminId],
    );
    const put = async (indentTypeId: number, code: string) => request(app).put(`/api/v1/indents/${older!.id}`).set(auth()).send({
      indentTypeId, departmentId: ids.dept, costCentreId: ids.cc, requiredByDate: '2099-12-31', lines: [await lineOf(code)],
    });
    const kept = await put(ids.legacy!, 'IT-003');
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.data.type_warnings).toHaveLength(1);
    expect((await put(ids.legacy!, 'IT-002')).status).toBe(422); // another type's item, even on an older indent
    const notColumnL = await put(ids.grnRaw!, 'IT-003');
    expect(notColumnL.status).toBe(422);
    expect(notColumnL.body.error.issues?.[0]).toMatchObject({ field: 'indentTypeId' });
    const changed = await put(ids.raw!, 'IT-003');
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(Number(changed.body.data.indent_type_id)).toBe(ids.raw);
    // The history list offers the older type for filters (Consumable is carried by no item).
    const history = (await dropdown(true)).meta.history as Json[];
    expect(history.map((h) => h.name)).not.toContain('Consumable');
  });
});

describe('GET /items/search and Indent Types', () => {
  const search = async (qs: string) => {
    const res = await request(app).get(`/api/v1/items/search?limit=100&${qs}`).set(auth());
    expect(res.status).toBe(200);
    return res.body.data as Json[];
  };

  it('offers a type\'s items, the unclassified ones, or both (type first) — never items of another type', async () => {
    expect((await search(`indentTypeId=${ids.raw}`)).map((r) => r.item_code)).toEqual(['IT-001']);
    const unclassified = await search('unclassified=true');
    expect(unclassified.map((r) => r.item_code)).toEqual(['IT-003', 'IT-008']);
    const both = await search(`indentTypeId=${ids.raw}&includeUnclassified=true`);
    expect(both.map((r) => [r.item_code, r.indent_type_id])).toEqual([['IT-001', ids.raw], ['IT-003', null], ['IT-008', null]]);
  });
});

describe('migration 072', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sql = fs.readFileSync(path.join(here, '..', 'db', 'migrations', '072_indent_types_from_item_master.sql'), 'utf8');

  it('unclassifies items filed under error values, logs their old type, removes the error rows, and is idempotent', async () => {
    const { splitStatements } = await import('../db/migrate.js');
    const { withTransaction } = await import('../db/index.js');
    const mkJunk = async (name: string) => Number((await query<{ id: string }>(
      `INSERT INTO lookups (category, code, name, is_active, extra) VALUES ('INDENT_TYPE', $1, $2, FALSE, '{"seed":"google-sync"}') RETURNING id`,
      [`J_${name.length}_${Math.abs([...name].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 100000)}`, name],
    ))[0]!.id);
    const na = await mkJunk(NA);
    const loading = await mkJunk('Loading... (Loading data…)');
    await query("UPDATE items SET indent_type_id = $1, indent_type_source = 'SHEET' WHERE item_code = 'IT-003'", [na]);
    await query("UPDATE items SET indent_type_id = $1, indent_type_source = 'SHEET' WHERE item_code = 'IT-008'", [loading]);

    const run = () => withTransaction(async (tx) => { for (const s of splitStatements(sql)) await tx.query(s); });
    await run();
    expect(await item('IT-003')).toMatchObject({ indent_type_id: null, indent_type_source: null });
    expect(await item('IT-008')).toMatchObject({ indent_type_id: null });
    expect(await item('IT-001')).toMatchObject({ indent_type_id: ids.raw }); // a real type is untouched
    expect((await lookup(na)).deleted_at).not.toBeNull();
    expect((await lookup(loading)).deleted_at).not.toBeNull();
    const [log] = await query<Json>("SELECT before_data, after_data FROM audit_logs WHERE actor_name = 'migration 072'");
    expect(log!.before_data.items.map((i: Json) => i.code).sort()).toEqual(['IT-003', 'IT-008']);
    expect(log!.after_data).toMatchObject({ count: 2 });

    await run();
    expect(await query<Json>("SELECT id FROM audit_logs WHERE actor_name = 'migration 072'")).toHaveLength(1);
  });
});

describe('migration 077', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sql = fs.readFileSync(path.join(here, '..', 'db', 'migrations', '077_column_l_classification.sql'), 'utf8');
  const one = async <T = Json>(text: string, params: unknown[] = []) => (await query<T>(text, params))[0]!;

  it('backfills POs and GRNs traceable to one Indent Type, lists the rest, aligns INDENT_TYPE with column L, and is idempotent', async () => {
    const { splitStatements } = await import('../db/migrate.js');
    const { withTransaction } = await import('../db/index.js');
    const supplier = Number((await one("INSERT INTO suppliers (supplier_code, supplier_name) VALUES ('M77', 'Migration 77 Supplier') RETURNING id")).id);
    const it1 = await item('IT-001');
    const indent = async (no: string, typeId: number | null) => {
      const h = Number((await one('INSERT INTO purchase_indent_headers (indent_no, indent_date, indent_type_id, status) VALUES ($1, CURRENT_DATE, $2, \'APPROVED\') RETURNING id', [no, typeId])).id);
      const l = Number((await one("INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty) VALUES ($1, 1, $2, 'IT-001', 'Item IT-001', 10) RETURNING id", [h, it1.id])).id);
      return { h, l };
    };
    const po = async (no: string, sources: Array<{ h: number; l: number }>, poTypeId: number | null = null) => {
      const h = Number((await one("INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, po_type_id, status) VALUES ($1, CURRENT_DATE, $2, $3, 'OPEN') RETURNING id", [no, supplier, poTypeId])).id);
      const l = Number((await one("INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, 1, $2, 'IT-001', 'Item IT-001', 10, 1) RETURNING id", [h, it1.id])).id);
      for (const s of sources) await query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 1)', [l, s.l, s.h]);
      return { h, l };
    };
    const grn = async (no: string, poLines: number[]) => {
      const h = Number((await one("INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status) VALUES ($1, CURRENT_DATE, $2, 'DRAFT') RETURNING id", [no, supplier])).id);
      for (const [i, pl] of poLines.entries()) {
        await query("INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty) VALUES ($1, $2, $3, $4, 'IT-001', 'Item IT-001', 1)", [h, i + 1, pl, it1.id]);
      }
      return h;
    };
    const iRaw = await indent('M77/I/1', ids.raw!);
    const iChem = await indent('M77/I/2', ids.chem!);
    const iNone = await indent('M77/I/3', null);
    const poOne = await po('M77/PO/1', [iRaw]);
    const poMixed = await po('M77/PO/2', [iRaw, iChem]);
    const poDirect = await po('M77/PO/3', [], ids.tools!); // an earlier fallback stored an Indent Type as its PO type
    const poUntyped = await po('M77/PO/4', [iNone]);
    const grnOne = await grn('M77/G/1', [poOne.l]);
    const grnSpan = await grn('M77/G/2', [poOne.l, poMixed.l]);

    const run = () => withTransaction(async (tx) => { for (const s of splitStatements(sql)) await tx.query(s); });
    await run();
    const typeOf = async (table: string, id: number) => (await one(`SELECT indent_type_id FROM ${table} WHERE id = $1`, [id])).indent_type_id;
    expect(await typeOf('purchase_order_headers', poOne.h)).toBe(ids.raw);
    expect(await typeOf('purchase_order_headers', poMixed.h)).toBeNull();
    expect(await typeOf('purchase_order_headers', poDirect.h)).toBe(ids.tools);
    expect(await typeOf('purchase_order_headers', poUntyped.h)).toBeNull();
    expect(await typeOf('grn_headers', grnOne)).toBe(ids.raw);
    expect(await typeOf('grn_headers', grnSpan)).toBeNull(); // one of its POs has no type: not traceable
    // The PO types stay as they were (legacy, read-only).
    expect((await one('SELECT po_type_id FROM purchase_order_headers WHERE id = $1', [poDirect.h])).po_type_id).toBe(ids.tools);

    const listed = await one("SELECT after_data FROM audit_logs WHERE actor_name = 'migration 077' AND entity_label = 'Indent Type not traceable'");
    expect(listed.after_data.posMixed).toContainEqual({ poNo: 'M77/PO/2', types: `${CHEM_SHEET}, ${RAW_SHEET}` });
    expect(listed.after_data.posUntraceable).toContain('M77/PO/4');
    expect(listed.after_data.grnsUntraceable).toContain('M77/G/2');

    // INDENT_TYPE follows the types items carry from column L; everything else is off, nothing deleted.
    const types = await query<Json>("SELECT id, is_active, deleted_at FROM lookups WHERE category = 'INDENT_TYPE' AND id = ANY($1) ORDER BY id",
      [[ids.raw, ids.chem, ids.tools, ids.grnRaw, ids.adminMade, ids.historic]]);
    expect(Object.fromEntries(types.map((t) => [Number(t.id), t.is_active]))).toEqual({
      [ids.raw!]: true, [ids.chem!]: true, [ids.tools!]: true, [ids.grnRaw!]: false, [ids.adminMade!]: false, [ids.historic!]: false,
    });
    expect(types.every((t) => t.deleted_at === null)).toBe(true);

    const auditRows = async () => Number((await one<{ n: string }>("SELECT count(*) AS n FROM audit_logs WHERE actor_name = 'migration 077'")).n);
    const after1 = await auditRows();
    await run();
    expect(await auditRows()).toBe(after1);
  });
});
