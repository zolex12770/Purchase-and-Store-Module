/**
 * Migration 105: ERP Indent / PO / GRN -> Purchase FMS ('Purchase FMS', 'PO DATA') and Store GRN ('GRN').
 * An in-memory spreadsheet behaves like Google's values API: FORMULA / UNFORMATTED_VALUE reads that trim
 * trailing empty rows, USER_ENTERED writes (a leading apostrophe stores text, numbers and dates become
 * typed values, '=...' a formula).
 *
 *   - change capture: every change of an ERP-issued document queues ONE job per document (events
 *     coalesce); sheet-owned documents (created_by NULL) and the import's own changes never queue;
 *   - disabled: nothing is read or written, jobs stay PENDING and are written once switched on;
 *   - first write lands in the first pre-filled empty row, never over a formula; re-run = no-op;
 *     an edit updates the same row; a moved row is found again by its key; a removed line clears only
 *     the ERP's cells; cancel/reject = marker (FMS, Store GRN) or cleared rows (PO DATA);
 *   - 429 / 500 are retried (429 without using an attempt); no free pre-filled row = FAILED with a clear error;
 *   - real routes: create indent -> approve -> PO -> GRN -> cancel, asserting the outbox;
 *   - migration 130 (p8/writers): a document is written only into the files of its financial year
 *     (financialYear / previousFiles), else SKIPPED as OTHER_FY; a document whose rows are in another
 *     file than its year maps to FAILS without a write; a full 'PO DATA' gets exactly the rows a pass
 *     needs added at its bottom (appendDimension, at most maxAppendRows) right before the write. Tabs can
 *     be given a grid end here: Google refuses a range past it, as the real API does.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { BatchValues, Cell, FmsSheetsClient, Render } from '../modules/fms-writeback/client.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';
const FMS_ID = 'fake-fms-spreadsheet-0001';
const GRN_ID = 'fake-store-grn-spreadsheet-0001';
// the files of an earlier FY (migration 130), and a third pair the guard must never write
const FMS2_ID = 'fake-fms-spreadsheet-2025'; const GRN2_ID = 'fake-store-grn-spreadsheet-2025';
const FMS3_ID = 'fake-fms-spreadsheet-other'; const GRN3_ID = 'fake-store-grn-spreadsheet-other';
process.env.FMS_WRITEBACK_ALLOWED_IDS = [FMS_ID, GRN_ID, FMS2_ID, GRN2_ID, FMS3_ID, GRN3_ID].join(',');

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

/* ── in-memory spreadsheet ───────────────────────────────────────────────── */

const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const serial = (y: number, m: number, d: number) => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000);
const ci = (l: string) => [...l].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const cl = (i: number) => { let n = i + 1; let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

function userEntered(v: string): Cell {
  if (v === '') return '';
  if (v.startsWith("'")) return v.slice(1);
  if (v.startsWith('=')) return v;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  let m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(v);
  if (m) { const y = Number(m[3]!.length === 2 ? `20${m[3]}` : m[3]); return serial(y, MON.indexOf(m[2]!.toLowerCase()) + 1, Number(m[1])); }
  m = /^(\d{1,2}) ([A-Za-z]+) (\d{4})$/.exec(v);
  if (m) return serial(Number(m[3]), MON.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1, Number(m[1]));
  return v;
}

class FakeSheets implements FmsSheetsClient {
  books = new Map<string, Map<string, Map<string, Cell>>>(); // id -> tab -> "COLrow" -> cell
  gets = 0; updates = 0; cellsWritten = 0;
  failNext: { op: 'get' | 'update'; status: number } | null = null;
  onBeforeUpdate: (() => void) | null = null;
  /** Runs once after the next batchGet answered (a person typing between the ERP's read and write). */
  onAfterGet: (() => void) | null = null;
  /** Last grid row per tab ("id\u0000tab"); unset = no end. A range past it is refused, as Google does. */
  grids = new Map<string, number>();
  /** Every appendRows call, and the order of the requests (get / append / update). */
  appendCalls: Array<{ id: string; tab: string; n: number }> = [];
  ops: string[] = [];
  /** HTTP status the next appendRows fails with. */
  failNextAppend: number | null = null;
  /** Runs once inside the next appendRows, before the rows are added (someone changing the grid meanwhile). */
  onBeforeAppend: (() => void) | null = null;
  /** false: appendRows does not report the row count (Google said nothing). */
  reportRowCount = true;

  gridEnd(id: string, tab: string): number | undefined { return this.grids.get(`${id}\u0000${tab}`); }
  setGrid(id: string, tab: string, rows: number | null) {
    const k = `${id}\u0000${tab}`;
    if (rows === null) this.grids.delete(k); else this.grids.set(k, rows);
  }
  private inGrid(id: string, tab: string, row: number) {
    const end = this.gridEnd(id, tab);
    if (end !== undefined && row > end) {
      throw Object.assign(new Error(`Range ('${tab}'!${row}) exceeds grid limits. Max rows: ${end}`), { code: 400, response: { status: 400 } });
    }
  }
  /** spreadsheets.batchUpdate appendDimension (ROWS): n empty rows at the bottom of a tab with a grid end. */
  async appendRows(id: string, tab: string, n: number): Promise<{ rowCount: number | null }> {
    this.ops.push('append');
    this.appendCalls.push({ id, tab, n });
    if (this.failNextAppend) {
      const status = this.failNextAppend; this.failNextAppend = null;
      throw Object.assign(new Error(`HTTP ${status}`), { code: status, response: { status } });
    }
    if (this.gridEnd(id, tab) === undefined) throw new Error(`appendRows: '${tab}' has no grid end in this test`);
    const hook = this.onBeforeAppend; this.onBeforeAppend = null; hook?.();
    const rows = this.gridEnd(id, tab)! + n;
    this.setGrid(id, tab, rows);
    return { rowCount: this.reportRowCount ? rows : null };
  }

  tab(id: string, tab: string) {
    let b = this.books.get(id); if (!b) { b = new Map(); this.books.set(id, b); }
    let t = b.get(tab); if (!t) { t = new Map(); b.set(tab, t); }
    return t;
  }
  set(id: string, tab: string, a1: string, v: Cell) { const t = this.tab(id, tab); if (v === '') t.delete(a1); else t.set(a1, v); }
  get(id: string, tab: string, a1: string): Cell { return this.tab(id, tab).get(a1) ?? ''; }
  /** Unformatted value: formulas compute to a marker except the few the tests check. */
  value(id: string, tab: string, col: string, row: number): Cell {
    const raw = this.get(id, tab, `${col}${row}`);
    if (typeof raw === 'string' && raw.startsWith('=')) {
      if (tab === 'GRN' && col === 'AB') {
        const r = this.get(id, tab, `R${row}`); const s = this.get(id, tab, `S${row}`);
        return typeof r === 'number' && typeof s === 'number' ? r * s : '';
      }
      return `computed:${col}${row}`;
    }
    return raw;
  }
  private parse(range: string): { tab: string; c1: number; r1: number; c2: number; r2: number | null } {
    const m = /^'((?:[^']|'')+)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d*))?$/.exec(range);
    if (!m) throw new Error(`bad range ${range}`);
    if (!m[4]) return { tab: m[1]!.replace(/''/g, "'"), c1: ci(m[2]!), r1: Number(m[3]), c2: ci(m[2]!), r2: Number(m[3]) };
    return { tab: m[1]!.replace(/''/g, "'"), c1: ci(m[2]!), r1: Number(m[3]), c2: ci(m[4]!), r2: m[5] ? Number(m[5]) : null };
  }
  private maybeFail(op: 'get' | 'update') {
    if (this.failNext?.op === op) {
      const { status } = this.failNext; this.failNext = null;
      throw Object.assign(new Error(`HTTP ${status}`), { code: status, response: { status } });
    }
  }
  async batchGet(id: string, ranges: string[], render: Render): Promise<BatchValues> {
    this.gets += 1;
    this.ops.push('get');
    this.maybeFail('get');
    const answered: string[] = [];
    const answer = ranges.map((range) => {
      const p = this.parse(range);
      this.inGrid(id, p.tab, p.r1);
      if (p.r2 != null) this.inGrid(id, p.tab, p.r2);
      // Google names the range it answered: an open range ends at the grid's last row
      const r2 = p.r2 ?? this.gridEnd(id, p.tab) ?? null;
      answered.push(r2 == null ? range : `'${p.tab.replace(/'/g, "''")}'!${cl(p.c1)}${p.r1}:${cl(p.c2)}${r2}`);
      const t = this.tab(id, p.tab);
      let maxRow = p.r1 - 1;
      for (const k of t.keys()) {
        const m = /^([A-Z]+)(\d+)$/.exec(k)!; const c = ci(m[1]!); const r = Number(m[2]);
        if (c >= p.c1 && c <= p.c2 && r >= p.r1 && (r2 == null || r <= r2)) maxRow = Math.max(maxRow, r);
      }
      const out: Cell[][] = [];
      for (let r = p.r1; r <= maxRow; r += 1) {
        const row: Cell[] = [];
        for (let c = p.c1; c <= p.c2; c += 1) row.push(render === 'FORMULA' ? this.get(id, p.tab, `${cl(c)}${r}`) : this.value(id, p.tab, cl(c), r));
        while (row.length && row[row.length - 1] === '') row.pop();
        out.push(row);
      }
      return out;
    });
    const after = this.onAfterGet; this.onAfterGet = null; after?.();
    return Object.assign(answer, { ranges: answered });
  }
  async batchUpdate(id: string, data: Array<{ range: string; values: string[][] }>): Promise<void> {
    this.onBeforeUpdate?.(); this.onBeforeUpdate = null;
    this.updates += 1;
    this.ops.push('update');
    this.maybeFail('update');
    // a write past the grid is refused as a whole, as Google refuses it
    for (const d of data) { const p = this.parse(d.range); d.values.forEach((_, i) => this.inGrid(id, p.tab, p.r1 + i)); }
    for (const d of data) {
      const p = this.parse(d.range);
      d.values.forEach((row, i) => row.forEach((v, j) => {
        this.set(id, p.tab, `${cl(p.c1 + j)}${p.r1 + i}`, userEntered(v));
        this.cellsWritten += 1;
      }));
    }
  }
  /** Row values of columns from..to (FORMULA view). */
  row(id: string, tab: string, row: number, from: string, to: string): Cell[] {
    const out: Cell[] = [];
    for (let c = ci(from); c <= ci(to); c += 1) out.push(this.get(id, tab, `${cl(c)}${row}`));
    return out;
  }
  /** Moves a whole row (as a person sorting the tab would). */
  swapRows(id: string, tab: string, a: number, b: number) {
    const t = this.tab(id, tab);
    const take = (r: number) => { const m = new Map<string, Cell>(); for (const [k, v] of [...t]) { const mm = /^([A-Z]+)(\d+)$/.exec(k)!; if (Number(mm[2]) === r) { m.set(mm[1]!, v); t.delete(k); } } return m; };
    const ra = take(a); const rb = take(b);
    for (const [c, v] of ra) t.set(`${c}${b}`, typeof v === 'string' ? v.replace(new RegExp(`([A-Z])${a}\\b`, 'g'), `$1${b}`) : v);
    for (const [c, v] of rb) t.set(`${c}${a}`, typeof v === 'string' ? v.replace(new RegExp(`([A-Z])${b}\\b`, 'g'), `$1${a}`) : v);
  }
}

const sheets = new FakeSheets();
const FMS = 'Purchase FMS'; const POD = 'PO DATA'; const GRN = 'GRN';

/** The three tabs as on 2-Dec-2026: data rows, then rows pre-filled with the per-row formulas. */
function seedSheets(prefilledFms = 6, prefilledGrn = 4, fmsId = FMS_ID, grnId = GRN_ID, keep = false) {
  if (!keep) {
    sheets.books.clear(); sheets.grids.clear();
    sheets.appendCalls.length = 0; sheets.ops.length = 0;
  }
  sheets.set(fmsId, FMS, 'D6', 'Indent No');
  for (let r = 7; r <= 8; r += 1) {
    sheets.set(fmsId, FMS, `C${r}`, r === 7 ? 1 : `=C${r - 1}+1`);
    for (const [c, v] of Object.entries({ D: `ZI/SS/090${r}`, E: 5, F: `OLD${r}`, G: `Old item ${r}`, H: 'NOS', I: 46300, J: 'Someone' })) sheets.set(fmsId, FMS, `${c}${r}`, v);
    sheets.set(fmsId, FMS, `K${r}`, `=IFERROR(VLOOKUP(G${r},'GROUP MASTER'!A:E,5,0))`);
    sheets.set(fmsId, FMS, `Z${r}`, `=iferror(if(I${r}="",,VLOOKUP(B${r},'PO DATA'!$A$1:$K,4,0)))`);
  }
  sheets.set(fmsId, FMS, 'BE8', 'CLOSE'); // the purchase team's own "Pending Order" entry
  for (let r = 9; r < 9 + prefilledFms; r += 1) {
    sheets.set(fmsId, FMS, `C${r}`, `=C${r - 1}+1`);
    sheets.set(fmsId, FMS, `K${r}`, `=IFERROR(VLOOKUP(G${r},'GROUP MASTER'!A:E,5,0))`);
    sheets.set(fmsId, FMS, `Z${r}`, `=iferror(if(I${r}="",,VLOOKUP(B${r},'PO DATA'!$A$1:$K,4,0)))`);
  }
  sheets.set(fmsId, POD, 'A1', 'Fromula'); sheets.set(fmsId, POD, 'B1', 'IndentNo');
  sheets.set(fmsId, POD, 'A2', '=ARRAYFORMULA(B2:B&F2:F)');
  for (const [c, v] of Object.entries({ D: 'Z/SR/00024', E: 46250, F: 'Digital Oscilloscope', G: 1, H: 3500, I: 'NOS', J: 'OM CALIBRATION', K: 'NOS', L: 0 })) sheets.set(fmsId, POD, `${c}2`, v);
  sheets.set(grnId, GRN, 'E6', 'GRN ');
  for (const r of [7]) {
    sheets.set(grnId, GRN, `B${r}`, 1);
    for (const [c, v] of Object.entries({ E: 'ZG/MS/0900', F: 46114, G: 'GAS AGENCY', H: 'DC732', I: 46113, J: 'MIS005', K: 'Cylinder', L: '-', M: '-', N: 'Misc', P: 'NOS', R: 690, S: 6, U: 'NOT APPLICABLE', Z: 'Sent' })) sheets.set(grnId, GRN, `${c}${r}`, v);
    sheets.set(grnId, GRN, `AB${r}`, `=R${r}*S${r}`);
  }
  for (let r = 8; r < 8 + prefilledGrn; r += 1) {
    sheets.set(grnId, GRN, `B${r}`, `=B${r - 1}+1`);
    sheets.set(grnId, GRN, `T${r}`, `=IF(E${r}="","",IFS(TRUE,"General"))`);
    sheets.set(grnId, GRN, `Y${r}`, `=L${r}&J${r}`);
    sheets.set(grnId, GRN, `AB${r}`, `=R${r}*S${r}`);
  }
}

/* ── app + database ──────────────────────────────────────────────────────── */

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let worker: typeof import('../modules/fms-writeback/worker.js');
let token = '';
/** The FY of today: the files' FY in these tests (the documents they create are dated today). */
let curFy = '';
const auth = () => ({ Authorization: `Bearer ${token}` });
const api = (p: string) => `/api/v1${p}`;
const ids: Record<string, number> = {};

const jobs = (type?: string) => query<Json>(
  `SELECT * FROM fms_writeback_queue ${type ? 'WHERE doc_type = $1' : ''} ORDER BY id`, type ? [type] : [],
);
const openJobs = (type: string, docId: number) => query<Json>(
  "SELECT * FROM fms_writeback_queue WHERE doc_type = $1 AND doc_id = $2 AND status IN ('PENDING','FAILED')", [type, docId],
);
const setEnabled = (on: boolean) => query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'fms_writeback.enabled'", [JSON.stringify(on)]);
const pass = () => worker.runFmsWritebackPass({ client: sheets });
const dueNow = () => query("UPDATE fms_writeback_queue SET next_attempt_at = now() - interval '1 second' WHERE status = 'PENDING'");

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  const { typeLookup } = await import('./type-lookups.js');
  worker = await import('../modules/fms-writeback/worker.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  token = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken;
  curFy = (await import('../domain/financial-year.js')).currentFinancialYear();
  await query(
    `UPDATE app_settings SET value = value || jsonb_build_object('fmsSpreadsheetId', $1::text, 'storeGrnSpreadsheetId', $2::text, 'financialYear', $3::text)
      WHERE key = 'fms_writeback.config'`, [FMS_ID, GRN_ID, curFy],
  );
  ids.uom = (await request(app).get(api('/lookups/options')).set(auth())).body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth()).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as number;
  };
  ids.type = await typeLookup('INDENT_TYPE', 'FW-IT', 'FW Regular');
  ids.dept = await mk('DEPARTMENT', 'FW-D', 'FW Dept');
  ids.cc = await mk('COST_CENTRE', 'FW-CC', 'FW Cost Centre');
  const s = await request(app).post(api('/suppliers')).set(auth()).send({ supplierName: 'FW Supplier', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  ids.sup = s.body.data.id;
  for (const k of ['X', 'Y', 'Z'] as const) {
    const i = await request(app).post(api('/items')).set(auth()).send({ itemCode: `FW-${k}`, itemDescription: `FW item ${k}`, uomId: ids.uom, standardRate: '10' });
    expect(i.status, JSON.stringify(i.body)).toBe(201);
    ids[k] = i.body.data.id;
  }
  await query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'fms_writeback.enabled'");
  // Migration 148: an item never indented before needs a URS before its indent is submitted. These
  // tests are about the sheet writer and submit indents of brand-new items (FW-X ...) without one; the
  // URS columns L/M are tested in fms-urs.test.ts.
  await query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'urs.required_for_new_items'");
}, 180_000);

afterAll(async () => { await closeDb?.(); });

beforeEach(() => {
  sheets.failNext = null; sheets.onBeforeUpdate = null; sheets.onAfterGet = null;
  sheets.failNextAppend = null; sheets.onBeforeAppend = null; sheets.reportRowCount = true;
});

async function createIndent(lines: Array<[number, number]>, submit = true): Promise<{ id: number; no: string; lineIds: number[] }> {
  const r = await request(app).post(api('/indents')).set(auth()).send({
    indentTypeId: ids.type, departmentId: ids.dept, costCentreId: ids.cc, requiredByDate: '2027-01-31', submit,
    lines: lines.map(([itemId, qty]) => ({ itemId, indentQty: String(qty), estimatedRate: '10' })),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const d = (await request(app).get(api(`/indents/${r.body.data.id}`)).set(auth())).body.data;
  return { id: d.id, no: d.indent_no, lineIds: d.lines.map((l: Json) => Number(l.indent_line_id ?? l.id)) };
}

describe('change capture', () => {
  it('never queues a sheet-owned document or the import\'s own changes', async () => {
    const [h] = await query<{ id: string }>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by) VALUES ('ZI/SS/SHEET1', '2026-12-01', 'APPROVED', NULL) RETURNING id`,
    );
    await query(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty) VALUES ($1, 1, $2, 'FW-X', 'FW item X', 3)`,
      [h!.id, ids.X],
    );
    await query("UPDATE purchase_indent_headers SET status = 'CLOSED', closed_at = now() WHERE id = $1", [h!.id]);
    expect(await jobs()).toEqual([]);
    const { withTransaction } = await import('../db/index.js');
    await withTransaction(async (tx) => {
      await tx.query("SELECT set_config('zolex.business_import', 'on', true)");
      await tx.query(`INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by)
                      VALUES ('ZI/SS/SHEET2', '2026-12-01', 'APPROVED', (SELECT id FROM users WHERE employee_id = '10221'))`);
    });
    expect(await jobs()).toEqual([]);
  });

  it('queues one job per document for create + submit + approve (events coalesce)', async () => {
    const ind = await createIndent([[ids.X, 10], [ids.Y, 4]]);
    ids.indentA = ind.id;
    let open = await openJobs('INDENT', ind.id);
    expect(open).toHaveLength(1);
    const events = open[0]!.events;
    expect(events).toBeGreaterThanOrEqual(1);
    const ap = await request(app).post(api(`/indents/${ind.id}/approve`)).set(auth()).send({});
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    open = await openJobs('INDENT', ind.id);
    expect(open).toHaveLength(1);
    expect(open[0]!.events).toBeGreaterThan(events);
    expect(open[0]!.doc_no).toBe(ind.no);
  });
});

describe('switched off', () => {
  it('reads and writes nothing; jobs stay PENDING', async () => {
    seedSheets();
    await setEnabled(false);
    const before = { gets: sheets.gets, updates: sheets.updates };
    const r = await pass();
    expect(r.skipped).toMatch(/OFF/);
    expect(sheets.gets).toBe(before.gets);
    expect(sheets.updates).toBe(before.updates);
    expect((await openJobs('INDENT', ids.indentA))[0]!.status).toBe('PENDING');
  });
});

describe('Purchase FMS rows', () => {
  it('writes the lines into the first pre-filled empty rows, never over a formula', async () => {
    await setEnabled(true);
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.done).toBe(1);
    const no = (await query<{ indent_no: string }>('SELECT indent_no FROM purchase_indent_headers WHERE id = $1', [ids.indentA]))[0]!.indent_no;
    expect(sheets.row(FMS_ID, FMS, 9, 'C', 'K')).toEqual(['=C8+1', no, 10, 'FW-X', 'FW item X', expect.any(String), expect.any(Number), expect.any(String),
      "=IFERROR(VLOOKUP(G9,'GROUP MASTER'!A:E,5,0))"]);
    expect(sheets.get(FMS_ID, FMS, 'D10')).toBe(no);
    expect(sheets.get(FMS_ID, FMS, 'F10')).toBe('FW-Y');
    expect(sheets.get(FMS_ID, FMS, 'Z10')).toMatch(/^=iferror/);
    expect(sheets.get(FMS_ID, FMS, 'D11')).toBe('');
    // the existing rows and the team's own column are untouched
    expect(sheets.get(FMS_ID, FMS, 'D8')).toBe('ZI/SS/0908');
    expect(sheets.get(FMS_ID, FMS, 'BE8')).toBe('CLOSE');
    const [job] = await query<Json>('SELECT * FROM fms_writeback_queue WHERE doc_type = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1', ['INDENT', ids.indentA]);
    expect(job!.status).toBe('DONE');
    expect(job!.result.rows).toEqual([9, 10]);
  });

  it('a second run writes nothing', async () => {
    await query('SELECT fms_writeback_enqueue($1, $2)', ['INDENT', ids.indentA]);
    const cells = sheets.cellsWritten;
    const r = await pass();
    expect(r.done).toBe(1);
    expect(r.cellsWritten).toBe(0);
    expect(sheets.cellsWritten).toBe(cells);
  });

  it('an edit updates the same row; a moved row is found again by its key', async () => {
    await query('UPDATE purchase_indent_lines SET indent_qty = 12 WHERE indent_id = $1 AND item_id = $2', [ids.indentA, ids.X]);
    let r = await pass();
    expect(r.cellsWritten).toBe(1);
    expect(sheets.get(FMS_ID, FMS, 'E9')).toBe(12);
    expect(sheets.get(FMS_ID, FMS, 'D11')).toBe('');
    // a person sorts the tab: the row of FW-X moves from 9 to 12
    sheets.swapRows(FMS_ID, FMS, 9, 12);
    await query('UPDATE purchase_indent_lines SET indent_qty = 11 WHERE indent_id = $1 AND item_id = $2', [ids.indentA, ids.X]);
    r = await pass();
    expect(r.cellsWritten).toBe(1);
    expect(sheets.get(FMS_ID, FMS, 'E12')).toBe(11);
    expect(sheets.get(FMS_ID, FMS, 'D9')).toBe('');
    sheets.swapRows(FMS_ID, FMS, 9, 12);
  });

  it('a removed line clears only the ERP cells; cancel marks the remaining rows', async () => {
    const ind = await createIndent([[ids.X, 2], [ids.Z, 3]]);
    ids.indentB = ind.id;
    let r = await pass();
    expect(r.done).toBe(1);
    expect(sheets.get(FMS_ID, FMS, 'F11')).toBe('FW-X');
    expect(sheets.get(FMS_ID, FMS, 'F12')).toBe('FW-Z');
    sheets.set(FMS_ID, FMS, 'BE12', 'team note');
    await query('DELETE FROM purchase_indent_lines WHERE indent_id = $1 AND item_id = $2', [ind.id, ids.Z]);
    r = await pass();
    expect(r.done).toBe(1);
    expect(sheets.row(FMS_ID, FMS, 12, 'D', 'J')).toEqual(['', '', '', '', '', '', '']);
    expect(sheets.get(FMS_ID, FMS, 'C12')).toBe('=C11+1');
    expect(sheets.get(FMS_ID, FMS, 'K12')).toMatch(/^=IFERROR/);
    expect(sheets.get(FMS_ID, FMS, 'BE12')).toBe('team note');
    sheets.set(FMS_ID, FMS, 'BE12', '');
    const c = await request(app).post(api(`/indents/${ind.id}/cancel`)).set(auth()).send({ reason: 'not needed' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    r = await pass();
    expect(r.done).toBe(1);
    expect(sheets.get(FMS_ID, FMS, 'BE11')).toBe('CANCELLED IN ERP');
    expect(sheets.get(FMS_ID, FMS, 'D11')).toBe(ind.no);
  });

  it('a draft and a cancelled document the ERP never wrote are skipped', async () => {
    const draft = await createIndent([[ids.Y, 1]], false);
    let r = await pass();
    expect(r.skippedDocs).toBe(1);
    const c = await request(app).post(api(`/indents/${draft.id}/cancel`)).set(auth()).send({ reason: 'draft dropped' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const cells = sheets.cellsWritten;
    r = await pass();
    expect(r.skippedDocs).toBe(1);
    expect(sheets.cellsWritten).toBe(cells);
  });
});

describe('PO DATA and Store GRN through the real routes', () => {
  it('PO -> PO DATA row per source line; GRN -> first pre-filled Store GRN row', async () => {
    const ind = (await request(app).get(api(`/indents/${ids.indentA}`)).set(auth())).body.data;
    const line = (itemId: number) => ind.lines.find((l: Json) => Number(l.item_id) === itemId);
    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      deliveryDate: '2099-12-31', supplierId: ids.sup, issue: true, lines: [
        { itemId: ids.X, poQty: '11', rate: '9.5', sources: [{ indentLineId: line(ids.X).indent_line_id, consumedQty: '11' }] },
        { itemId: ids.Y, poQty: '4', rate: '20', sources: [{ indentLineId: line(ids.Y).indent_line_id, consumedQty: '4' }] },
      ],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    ids.po = po.body.data.id;
    expect(await openJobs('PO', ids.po)).toHaveLength(1);
    const poRow = (await request(app).get(api(`/purchase-orders/${ids.po}`)).set(auth())).body.data;
    const grn = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'PO', supplierId: ids.sup, post: true, invoiceNo: 'INV-77', invoiceDate: '2026-12-02',
      lines: [{ poLineId: (({ po_line_id, id }: Json) => po_line_id ?? id)(poRow.lines.find((l: Json) => Number(l.item_id) === ids.X)), grnQty: '5' }],
    });
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    ids.grn = grn.body.data.id;
    expect(await openJobs('GRN', ids.grn)).toHaveLength(1);

    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.failed).toBe(0);
    // PO DATA: appended after the last non-empty row, A (ARRAYFORMULA) never written
    expect(sheets.row(FMS_ID, POD, 3, 'A', 'L')).toEqual(['', ind.indent_no, expect.any(Number), poRow.po_no, expect.any(Number), 'FW item X', 11, 9.5, expect.any(String), 'FW Supplier', expect.any(String), 0]);
    expect(sheets.get(FMS_ID, POD, 'F4')).toBe('FW item Y');
    expect(sheets.get(FMS_ID, POD, 'A2')).toBe('=ARRAYFORMULA(B2:B&F2:F)');
    // Store GRN row 8: inputs written, formulas kept, AB computes R*S, U (store team's) untouched
    const g = (await request(app).get(api(`/grn/${ids.grn}`)).set(auth())).body.data;
    expect(sheets.get(GRN_ID, GRN, 'E8')).toBe(g.grn_no);
    expect(sheets.get(GRN_ID, GRN, 'H8')).toBe('INV-77');
    expect(sheets.get(GRN_ID, GRN, 'J8')).toBe('FW-X');
    expect(sheets.get(GRN_ID, GRN, 'L8')).toBe(poRow.po_no);
    expect(sheets.get(GRN_ID, GRN, 'O8')).toBe(11);
    expect(sheets.get(GRN_ID, GRN, 'S8')).toBe(5);
    expect(sheets.get(GRN_ID, GRN, 'B8')).toBe('=B7+1');
    expect(sheets.get(GRN_ID, GRN, 'T8')).toMatch(/^=IF/);
    expect(sheets.value(GRN_ID, GRN, 'AB', 8)).toBe(9.5 * 5);
    expect(sheets.get(GRN_ID, GRN, 'U8')).toBe('');
    expect(sheets.get(GRN_ID, GRN, 'Z7')).toBe('Sent');
  });

  it('cancelling the GRN marks its row; cancelling the PO clears its PO DATA rows', async () => {
    const cg = await request(app).post(api(`/grn/${ids.grn}/cancel`)).set(auth()).send({ reason: 'wrong receipt' });
    expect(cg.status, JSON.stringify(cg.body)).toBe(200);
    const cp = await request(app).post(api(`/purchase-orders/${ids.po}/cancel`)).set(auth()).send({ reason: 'supplier changed' });
    expect(cp.status, JSON.stringify(cp.body)).toBe(200);
    expect(await openJobs('GRN', ids.grn)).toHaveLength(1);
    expect(await openJobs('PO', ids.po)).toHaveLength(1);
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.get(GRN_ID, GRN, 'AE8')).toBe('CANCELLED IN ERP');
    expect(sheets.get(GRN_ID, GRN, 'E8')).not.toBe('');
    expect(sheets.row(FMS_ID, POD, 3, 'B', 'L').every((c) => c === '')).toBe(true);
    expect(sheets.row(FMS_ID, POD, 4, 'B', 'L').every((c) => c === '')).toBe(true);
    expect(sheets.get(FMS_ID, POD, 'D2')).toBe('Z/SR/00024');
  });
});

describe('failures', () => {
  it('429 is retried without using an attempt, 500 with one; then written exactly once', async () => {
    await query('UPDATE purchase_indent_lines SET indent_qty = 13 WHERE indent_id = $1 AND item_id = $2', [ids.indentA, ids.X]);
    sheets.failNext = { op: 'update', status: 429 };
    let r = await pass();
    expect(r.retrying).toBeGreaterThanOrEqual(1);
    let [job] = await openJobs('INDENT', ids.indentA);
    expect(job!.status).toBe('PENDING');
    expect(job!.attempts).toBe(0);
    expect(job!.last_error).toMatch(/429/);
    await dueNow();
    sheets.failNext = { op: 'get', status: 500 };
    r = await pass();
    [job] = await openJobs('INDENT', ids.indentA);
    expect(job!.attempts).toBe(1);
    await dueNow();
    r = await pass();
    expect(r.done).toBe(1);
    expect(sheets.get(FMS_ID, FMS, 'E9')).toBe(13);
    expect(await openJobs('INDENT', ids.indentA)).toEqual([]);
  });

  it('rows moved during the write: the read-back sees it and the writer switches itself OFF', async () => {
    await query('UPDATE purchase_indent_lines SET indent_qty = 14 WHERE indent_id = $1 AND item_id = $2', [ids.indentA, ids.X]);
    sheets.onBeforeUpdate = () => sheets.swapRows(FMS_ID, FMS, 9, 14);
    const r = await pass();
    expect(r.alarm).toMatch(/switched OFF/);
    expect((await query<Json>("SELECT value FROM app_settings WHERE key = 'fms_writeback.enabled'"))[0]!.value).toBe(false);
    const [job] = await openJobs('INDENT', ids.indentA);
    expect(job!.status).toBe('FAILED');
    expect((await query<Json>("SELECT * FROM audit_logs WHERE entity = 'fms_writeback' ORDER BY id DESC LIMIT 1"))[0]!.message).toMatch(/no longer carry/);
    await setEnabled(true);
  });

  it('no free pre-filled row: FAILED with a clear error, nothing written; retry-failed queues it again', async () => {
    seedSheets(0, 0);
    await query('DELETE FROM fms_writeback_rows');
    const ind = await createIndent([[ids.Z, 1]]);
    const cells = sheets.cellsWritten;
    const r = await pass();
    expect(r.failed).toBeGreaterThanOrEqual(1);
    const [job] = await openJobs('INDENT', ind.id);
    expect(job!.status).toBe('FAILED');
    expect(job!.last_error).toMatch(/No free pre-filled row/);
    expect(sheets.cellsWritten).toBe(cells);
    const rr = await request(app).post(api('/fms-writeback/retry-failed')).set(auth());
    expect(rr.status).toBe(200);
    expect(rr.body.data.retried).toBeGreaterThanOrEqual(1);
  });
});

describe('planner', () => {
  it('PO DATA: no empty row left in the grid = a clear error, nothing planned (the ERP never adds rows)', async () => {
    const { buildGrid, planDocument } = await import('../modules/fms-writeback/plan.js');
    const { tabSpecs } = await import('../modules/fms-writeback/projection.js');
    const { DEFAULT_CONFIG } = await import('../modules/fms-writeback/config.js');
    const { text, num } = await import('../modules/sheet-writeback/cells.js');
    const spec = tabSpecs(DEFAULT_CONFIG).PO_DATA;
    const values = [['ZI/1', 46000, 'Z/1', 46000, 'Old', 1, 1, 'NOS', 'S', 'NOS', 0], ['ZI/2', 46000, 'Z/2', 46000, 'Old2', 1, 1, 'NOS', 'S', 'NOS', 0]];
    const p = {
      docType: 'PO' as const, docId: 1, docNo: 'Z/9', state: 'ACTIVE' as const, erpIssued: true, tab: 'PO_DATA' as const,
      rows: [{ key: { D: 'Z/9', B: 'ZI/9', F: 'New' }, label: 'line 1', cells: { B: text('ZI/9'), D: text('Z/9'), F: text('New'), G: num(2) } }],
    };
    const full = planDocument(buildGrid(spec, [{ startCol: 'B', startRow: 2, values, answeredRange: "'PO DATA'!B2:L3" }]), p, [], 'X');
    expect(full.error).toMatch(/No empty row left in 'PO DATA' \(its grid ends at row 3/);
    expect(full.writes).toEqual([]);
    const room = planDocument(buildGrid(spec, [{ startCol: 'B', startRow: 2, values, answeredRange: "'PO DATA'!B2:L9" }]), p, [], 'X');
    expect(room.error).toBeUndefined();
    expect(new Set(room.writes.map((w) => w.row))).toEqual(new Set([4]));
    expect(room.writes.some((w) => w.col === 'A')).toBe(false);
  });
});

describe('admin API', () => {
  it('status, preview (dry run), backfill dry run and real run, switch (audited)', async () => {
    seedSheets();
    const st = await request(app).get(api('/fms-writeback/status')).set(auth());
    expect(st.status).toBe(200);
    expect(st.body.data.config.fmsStatusColumn).toBe('BE');
    expect(st.body.data.targets.fms.refusedBecause).toBeNull();
    const { setFmsClient } = await import('../modules/fms-writeback/client.js');
    setFmsClient(sheets);
    try {
      const pv = await request(app).get(api(`/fms-writeback/preview/INDENT/${ids.indentA}`)).set(auth());
      expect(pv.status, JSON.stringify(pv.body)).toBe(200);
      expect(pv.body.data.sheetRead).toBe(true);
      expect(pv.body.data.plan.writes.map((w: Json) => w.cell)).toContain('D9');
    } finally { setFmsClient(null); }
    const dry = await request(app).post(api('/fms-writeback/backfill')).set(auth()).send({ dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.body.data.queued).toBe(0);
    expect(dry.body.data.indents).toBeGreaterThanOrEqual(3);
    expect(dry.body.data.sample.some((d: Json) => d.docNo === 'ZI/SS/SHEET1')).toBe(false);
    const real = await request(app).post(api('/fms-writeback/backfill')).set(auth()).send({ dryRun: false });
    expect(real.body.data.queued).toBe(real.body.data.indents + real.body.data.pos + real.body.data.grns);
    const off = await request(app).post(api('/fms-writeback/enabled')).set(auth()).send({ enabled: false });
    expect(off.status).toBe(200);
    const [a] = await query<Json>("SELECT * FROM audit_logs WHERE entity = 'fms_writeback' ORDER BY id DESC LIMIT 1");
    expect(a!.action).toBe('SYNC_TOGGLE');
    const bad = await request(app).put(api('/fms-writeback/config')).set(auth()).send({ fmsStatusColumn: 'E' });
    expect(bad.status).toBe(422);
  });
});

/* ── review findings (3-Dec): the teams' rows are never taken over ──────── */

describe('rows typed in the sheet', () => {
  const reset = async () => {
    seedSheets(14, 6);
    await query('DELETE FROM fms_writeback_queue');
    await query('DELETE FROM fms_writeback_rows');
    await setEnabled(true);
  };
  const retryFailed = async () => {
    const rr = await request(app).post(api('/fms-writeback/retry-failed')).set(auth());
    expect(rr.status).toBe(200);
    await dueNow();
  };
  const lastJob = async (type: string, id: number) =>
    (await query<Json>('SELECT * FROM fms_writeback_queue WHERE doc_type = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1', [type, id]))[0]!;
  const ind1: { id?: number; no?: string } = {};

  it('a team row with the same indent no + item is never overwritten or recorded: FAILED with a collision error', async () => {
    await reset();
    const ind = await createIndent([[ids.X, 3]]);
    Object.assign(ind1, ind);
    // the purchase team typed the same number in the sheet (it still issues numbers there)
    for (const [c, v] of Object.entries({ D: ind.no, E: 7, F: 'FW-X', G: 'typed by the team', H: 'NOS', I: 46359, J: 'Purchase team' })) sheets.set(FMS_ID, FMS, `${c}9`, v);
    const before = sheets.row(FMS_ID, FMS, 9, 'D', 'J');
    const cells = sheets.cellsWritten;
    await pass();
    let job = await lastJob('INDENT', ind.id);
    expect(job.status).toBe('FAILED');
    expect(job.last_error).toMatch(/Number collision/);
    expect(sheets.cellsWritten).toBe(cells);
    expect(sheets.row(FMS_ID, FMS, 9, 'D', 'J')).toEqual(before);
    expect(await query('SELECT * FROM fms_writeback_rows WHERE doc_type = $1 AND doc_id = $2', ['INDENT', ind.id])).toEqual([]);

    // the same number on another item: the number is taken in the sheet, still a collision
    sheets.set(FMS_ID, FMS, 'F9', 'OTHER-ITEM');
    await retryFailed();
    await pass();
    job = await lastJob('INDENT', ind.id);
    expect(job.status).toBe('FAILED');
    expect(job.last_error).toMatch(/already carry/);
    expect(sheets.cellsWritten).toBe(cells);

    // the team corrects its row: the ERP's line goes into the next free row, the team's row stays
    sheets.set(FMS_ID, FMS, 'D9', 'ZI/SS/0909');
    await retryFailed();
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect((await lastJob('INDENT', ind.id)).status).toBe('DONE');
    expect(sheets.get(FMS_ID, FMS, 'D10')).toBe(ind.no);
    expect(sheets.row(FMS_ID, FMS, 9, 'D', 'G')).toEqual(['ZI/SS/0909', 7, 'OTHER-ITEM', 'typed by the team']);
  });

  it('a row already holding exactly the ERP\'s values (ledger lost) is taken back without a write', async () => {
    await query('DELETE FROM fms_writeback_rows WHERE doc_type = $1 AND doc_id = $2', ['INDENT', ind1.id]);
    await query('SELECT fms_writeback_enqueue($1, $2)', ['INDENT', ind1.id]);
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.cellsWritten).toBe(0);
    const led = await query<Json>('SELECT * FROM fms_writeback_rows WHERE doc_type = $1 AND doc_id = $2', ['INDENT', ind1.id]);
    expect(led.map((l) => l.sheet_row)).toEqual([10]);
  });

  it('the write lands but its read-back fails, then the indent is cancelled: its rows are still marked', async () => {
    const ind = await createIndent([[ids.Y, 2], [ids.Z, 1]]);
    sheets.onBeforeUpdate = () => { sheets.failNext = { op: 'get', status: 500 }; };
    let r = await pass();
    expect(r.errors.join('\n')).toMatch(/back failed/);
    expect(sheets.get(FMS_ID, FMS, 'D11')).toBe(ind.no);
    expect(sheets.get(FMS_ID, FMS, 'D12')).toBe(ind.no);
    const c = await request(app).post(api(`/indents/${ind.id}/cancel`)).set(auth()).send({ reason: 'raised twice' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    await dueNow();
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.get(FMS_ID, FMS, 'BE11')).toBe('CANCELLED IN ERP');
    expect(sheets.get(FMS_ID, FMS, 'BE12')).toBe('CANCELLED IN ERP');
    expect(sheets.get(FMS_ID, FMS, 'D13')).toBe('');
  });

  it('someone types into the free row between the ERP\'s read and write: their row is kept, the line is written on the next pass', async () => {
    const ind = await createIndent([[ids.X, 4]]);
    sheets.onAfterGet = () => { for (const [c, v] of Object.entries({ D: 'ZI/SS/0913', E: 1, F: 'TEAM-1' })) sheets.set(FMS_ID, FMS, `${c}13`, v); };
    let r = await pass();
    expect(r.errors.join('\n')).toMatch(/typed into/);
    expect(sheets.row(FMS_ID, FMS, 13, 'D', 'G')).toEqual(['ZI/SS/0913', 1, 'TEAM-1', '']);
    expect((await lastJob('INDENT', ind.id)).status).toBe('PENDING');
    await dueNow();
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.done).toBe(1);
    expect(sheets.get(FMS_ID, FMS, 'D14')).toBe(ind.no);
    expect(sheets.row(FMS_ID, FMS, 13, 'D', 'G')).toEqual(['ZI/SS/0913', 1, 'TEAM-1', '']);
  });

  it('a short-closed line gets CLOSE in the status column, loses it on reopen; a value the team typed there is never overwritten', async () => {
    const ind = await createIndent([[ids.Y, 5], [ids.Z, 6]]);
    let r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.get(FMS_ID, FMS, 'D15')).toBe(ind.no);
    expect(sheets.get(FMS_ID, FMS, 'D16')).toBe(ind.no);
    const close = () => request(app).post(api(`/indents/${ind.id}/lines/${ind.lineIds[0]}/short-close`)).set(auth()).send({ reason: 'not needed any more' });
    let x = await close();
    expect(x.status, JSON.stringify(x.body)).toBe(200);
    expect(await openJobs('INDENT', ind.id)).toHaveLength(1);
    await pass();
    expect(sheets.get(FMS_ID, FMS, 'BE15')).toBe('CLOSE');
    expect(sheets.get(FMS_ID, FMS, 'BE16')).toBe('');
    x = await request(app).post(api(`/indents/${ind.id}/lines/${ind.lineIds[0]}/reopen`)).set(auth()).send({ reason: 'needed after all' });
    expect(x.status, JSON.stringify(x.body)).toBe(200);
    await pass();
    expect(sheets.get(FMS_ID, FMS, 'BE15')).toBe('');
    // the purchase team marks the other line CLOSE itself; the ERP closes the first one again
    sheets.set(FMS_ID, FMS, 'BE16', 'CLOSE');
    x = await close();
    expect(x.status, JSON.stringify(x.body)).toBe(200);
    await pass();
    expect(sheets.get(FMS_ID, FMS, 'BE15')).toBe('CLOSE');
    // cancel: the ERP's own CLOSE becomes the marker, the team's CLOSE stays
    const c = await request(app).post(api(`/indents/${ind.id}/cancel`)).set(auth()).send({ reason: 'project dropped' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.get(FMS_ID, FMS, 'BE15')).toBe('CANCELLED IN ERP');
    expect(sheets.get(FMS_ID, FMS, 'BE16')).toBe('CLOSE');
    expect(JSON.stringify((await lastJob('INDENT', ind.id)).result.notes)).toMatch(/typed in the sheet/);
  });

  it('values shown from related records: supplier rename, PO qty and indent description changes queue the written documents', async () => {
    const ind = await createIndent([[ids.X, 8]]);
    const ap = await request(app).post(api(`/indents/${ind.id}/approve`)).set(auth()).send({});
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      deliveryDate: '2099-12-31', supplierId: ids.sup, issue: true,
      lines: [{ itemId: ids.X, poQty: '8', rate: '7', sources: [{ indentLineId: ind.lineIds[0], consumedQty: '8' }] }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const poRow = (await request(app).get(api(`/purchase-orders/${po.body.data.id}`)).set(auth())).body.data;
    const poLineId = Number((({ po_line_id, id }: Json) => po_line_id ?? id)(poRow.lines[0]));
    const grn = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'PO', supplierId: ids.sup, post: true, invoiceNo: 'INV-88', invoiceDate: '2026-12-03', lines: [{ poLineId, grnQty: '3' }],
    });
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    let r = await pass();
    expect(r.errors.join('\n')).toBe('');
    const grnRow = Number((await lastJob('GRN', grn.body.data.id)).result.rows[0]);
    const podRow = Number((await lastJob('PO', po.body.data.id)).result.rows[0]);
    expect(sheets.get(GRN_ID, GRN, `G${grnRow}`)).toBe('FW Supplier');
    await query("UPDATE fms_writeback_queue SET status = 'DONE' WHERE status = 'PENDING'");

    await query("UPDATE suppliers SET supplier_name = 'FW Supplier Renamed' WHERE id = $1", [ids.sup]);
    expect(await openJobs('PO', po.body.data.id)).toHaveLength(1);
    expect(await openJobs('GRN', grn.body.data.id)).toHaveLength(1);
    await query('UPDATE purchase_order_lines SET po_qty = 9 WHERE id = $1', [poLineId]);
    await query("UPDATE purchase_indent_lines SET item_description = 'FW item X (renamed)' WHERE id = $1", [ind.lineIds[0]]);
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.get(GRN_ID, GRN, `G${grnRow}`)).toBe('FW Supplier Renamed');
    expect(sheets.get(GRN_ID, GRN, `O${grnRow}`)).toBe(9);
    // PO DATA F must keep equal to the FMS row's description (the FMS looks the PO up by D&G = B&F).
    // F is part of the PO DATA row key, so the renamed line is a new key: its old row is cleared and
    // the line is written once, after the last row (never twice).
    const fmsRow = Number((await lastJob('INDENT', ind.id)).result.rows[0]);
    expect(sheets.get(FMS_ID, FMS, `G${fmsRow}`)).toBe('FW item X (renamed)');
    const poRows = [...Array(40).keys()].map((i) => i + 2).filter((n) => sheets.get(FMS_ID, POD, `D${n}`) === poRow.po_no);
    expect(poRows).toHaveLength(1);
    const pr = poRows[0]!;
    expect(sheets.row(FMS_ID, POD, pr, 'B', 'J')).toEqual([ind.no, expect.any(Number), poRow.po_no, expect.any(Number), 'FW item X (renamed)', 8, 7, expect.any(String), 'FW Supplier Renamed']);
    if (pr !== podRow) expect(sheets.row(FMS_ID, POD, podRow, 'B', 'L').every((v) => v === '')).toBe(true);
    await query("UPDATE suppliers SET supplier_name = 'FW Supplier' WHERE id = $1", [ids.sup]);
  });

  it('switching ON while a target is a LIVE spreadsheet needs an explicit confirmation', async () => {
    const { LIVE_FMS_SPREADSHEET_ID } = await import('../modules/fms-writeback/config.js');
    await query(`UPDATE app_settings SET value = value || jsonb_build_object('fmsSpreadsheetId', $1::text) WHERE key = 'fms_writeback.config'`, [LIVE_FMS_SPREADSHEET_ID]);
    await setEnabled(false);
    try {
      const no = await request(app).post(api('/fms-writeback/enabled')).set(auth()).send({ enabled: true });
      expect(no.status).toBe(422);
      expect((await query<Json>("SELECT value FROM app_settings WHERE key = 'fms_writeback.enabled'"))[0]!.value).toBe(false);
      const yes = await request(app).post(api('/fms-writeback/enabled')).set(auth()).send({ enabled: true, confirmLive: true });
      expect(yes.status, JSON.stringify(yes.body)).toBe(200);
      const off = await request(app).post(api('/fms-writeback/enabled')).set(auth()).send({ enabled: false });
      expect(off.status).toBe(200);
    } finally {
      await query(`UPDATE app_settings SET value = value || jsonb_build_object('fmsSpreadsheetId', $1::text) WHERE key = 'fms_writeback.config'`, [FMS_ID]);
      await setEnabled(false);
    }
  });
});

/* ── p8/writers (migration 130): the financial year guard (W1) ───────────── */

const cfgSet = (patch: Json) =>
  query("UPDATE app_settings SET value = value || $1::jsonb WHERE key = 'fms_writeback.config'", [JSON.stringify(patch)]);
const lastJobOf = async (type: string, id: number) =>
  (await query<Json>('SELECT * FROM fms_writeback_queue WHERE doc_type = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1', [type, id]))[0]!;
const ledgerOf = (type: string, id: number) =>
  query<Json>('SELECT row_key, sheet_row, state, spreadsheet_id FROM fms_writeback_rows WHERE doc_type = $1 AND doc_id = $2 ORDER BY id', [type, id]);

describe('financial year guard', () => {
  let prevFy = '';
  const old: { id: number; no: string } = { id: 0, no: '' };
  const reset = async () => {
    seedSheets(20, 8);
    seedSheets(20, 8, FMS2_ID, GRN2_ID, true);
    await query('DELETE FROM fms_writeback_queue');
    await query('DELETE FROM fms_writeback_rows');
    await cfgSet({ fmsSpreadsheetId: FMS_ID, storeGrnSpreadsheetId: GRN_ID, financialYear: curFy, previousFiles: [], maxAppendRows: 50 });
    await setEnabled(true);
  };

  it('a document of the files\' FY is written there, and its ledger rows name the spreadsheet', async () => {
    await reset();
    const ind = await createIndent([[ids.X, 2]]);
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    const job = await lastJobOf('INDENT', ind.id);
    expect(job.status).toBe('DONE');
    expect(job.result).toMatchObject({ spreadsheetId: FMS_ID, financialYear: curFy, rows: [9], rowsAdded: 0 });
    expect(sheets.get(FMS_ID, FMS, 'D9')).toBe(ind.no);
    expect((await ledgerOf('INDENT', ind.id)).map((l) => l.spreadsheet_id)).toEqual([FMS_ID]);
  });

  it('a document of another FY is SKIPPED as OTHER_FY: nothing read, nothing written; the dry run says why', async () => {
    const fy = await import('../domain/financial-year.js');
    prevFy = fy.previousFinancialYear(curFy);
    old.no = 'ZI/FY/OLD1';
    const [h] = await query<{ id: string }>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by)
       VALUES ($1, $2::date, 'APPROVED', (SELECT id FROM users WHERE employee_id = '10221')) RETURNING id`,
      [old.no, `${prevFy.slice(0, 4)}-06-15`],
    );
    old.id = Number(h!.id);
    await query(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty)
       VALUES ($1, 1, $2, 'FW-Y', 'FW item Y', 4)`, [old.id, ids.Y],
    );
    expect((await query<Json>('SELECT financial_year FROM purchase_indent_headers WHERE id = $1', [old.id]))[0]!.financial_year).toBe(prevFy);
    expect(await openJobs('INDENT', old.id)).toHaveLength(1);
    const before = { gets: sheets.gets, updates: sheets.updates };
    const r = await pass();
    expect(r.skippedDocs).toBe(1);
    expect(r.errors).toEqual([]);
    const job = await lastJobOf('INDENT', old.id);
    expect(job.status).toBe('SKIPPED');
    expect(job.result).toMatchObject({ reason: 'OTHER_FY', documentFy: prevFy, sheetFy: curFy });
    expect(job.result.message).toContain(`${old.no} is a document of FY ${prevFy}`);
    expect(job.result.message).toContain('previousFiles');
    expect(sheets.gets).toBe(before.gets);
    expect(sheets.updates).toBe(before.updates);
    expect(await ledgerOf('INDENT', old.id)).toEqual([]);
    const pv = await request(app).get(api(`/fms-writeback/preview/INDENT/${old.id}`)).set(auth());
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.data).toMatchObject({ financialYear: prevFy, spreadsheetId: null, sheetRead: false });
    expect(pv.body.data.plan.skipped).toContain(`FY ${prevFy}`);
  });

  it('previousFiles: a document of an earlier FY is written into that year\'s files only', async () => {
    await cfgSet({ previousFiles: [{ financialYear: prevFy, fmsSpreadsheetId: FMS2_ID, storeGrnSpreadsheetId: GRN2_ID }] });
    await query('SELECT fms_writeback_enqueue($1, $2)', ['INDENT', old.id]);
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    const job = await lastJobOf('INDENT', old.id);
    expect(job.status).toBe('DONE');
    expect(job.result).toMatchObject({ spreadsheetId: FMS2_ID, financialYear: prevFy, rows: [9] });
    expect(sheets.row(FMS2_ID, FMS, 9, 'D', 'F')).toEqual([old.no, 4, 'FW-Y']);
    expect(sheets.get(FMS_ID, FMS, 'D10')).toBe('');
    expect((await ledgerOf('INDENT', old.id)).map((l) => l.spreadsheet_id)).toEqual([FMS2_ID]);
  });

  it('the earlier year dropped from the config: skipped again, the rows the ERP wrote are left as they are', async () => {
    await cfgSet({ previousFiles: [] });
    await query('UPDATE purchase_indent_lines SET indent_qty = 9 WHERE indent_id = $1', [old.id]);
    expect(await openJobs('INDENT', old.id)).toHaveLength(1);
    const before = sheets.row(FMS2_ID, FMS, 9, 'D', 'J');
    const cells = sheets.cellsWritten;
    await pass();
    expect((await lastJobOf('INDENT', old.id)).status).toBe('SKIPPED');
    expect(sheets.row(FMS2_ID, FMS, 9, 'D', 'J')).toEqual(before);
    expect(sheets.cellsWritten).toBe(cells);
    expect((await ledgerOf('INDENT', old.id)).map((l) => [l.state, l.spreadsheet_id])).toEqual([['ACTIVE', FMS2_ID]]);
  });

  it('its year now names another file than the one its rows are in: FAILED, nothing read or written; corrected, it is written', async () => {
    seedSheets(20, 8, FMS3_ID, GRN3_ID, true);
    await cfgSet({ previousFiles: [{ financialYear: prevFy, fmsSpreadsheetId: FMS3_ID, storeGrnSpreadsheetId: GRN3_ID }] });
    await query('SELECT fms_writeback_enqueue($1, $2)', ['INDENT', old.id]);
    const before = { cells: sheets.cellsWritten, gets: sheets.gets };
    const r = await pass();
    const job = await lastJobOf('INDENT', old.id);
    expect(job.status).toBe('FAILED');
    expect(job.last_error).toContain(`now maps to spreadsheet ${FMS3_ID}`);
    expect(job.last_error).toContain(`the ERP wrote for it are in ${FMS2_ID}`);
    expect(job.last_error).toContain('nothing was written');
    expect(r.failed).toBe(1);
    expect(sheets.cellsWritten).toBe(before.cells);
    expect(sheets.gets).toBe(before.gets);
    expect(sheets.get(FMS3_ID, FMS, 'D9')).toBe('');
    await cfgSet({ previousFiles: [{ financialYear: prevFy, fmsSpreadsheetId: FMS2_ID, storeGrnSpreadsheetId: GRN2_ID }] });
    const rr = await request(app).post(api('/fms-writeback/retry-failed')).set(auth());
    expect(rr.status).toBe(200);
    const r2 = await pass();
    expect(r2.errors.join('\n')).toBe('');
    expect((await lastJobOf('INDENT', old.id)).status).toBe('DONE');
    expect(sheets.get(FMS2_ID, FMS, 'E9')).toBe(9);
    expect(sheets.get(FMS3_ID, FMS, 'D9')).toBe('');
  });

  it('status shows the year, the earlier files and the OTHER_FY skips; PUT /config refuses a year twice or a file in two years', async () => {
    const st = await request(app).get(api('/fms-writeback/status')).set(auth());
    expect(st.status).toBe(200);
    expect(st.body.data.financialYear).toBe(curFy);
    expect(st.body.data.targets.previous).toEqual([
      { financialYear: prevFy, fms: { spreadsheetId: FMS2_ID, refusedBecause: null }, storeGrn: { spreadsheetId: GRN2_ID, refusedBecause: null } },
    ]);
    expect(st.body.data.skippedOtherFy).toBeGreaterThanOrEqual(1);
    expect(st.body.data.configProblems).toEqual([]);
    expect(st.body.data.ledgerRowsOutsideConfig).toBe(0);
    const put = (body: Json) => request(app).put(api('/fms-writeback/config')).set(auth()).send(body);
    expect((await put({ financialYear: '2026-28' })).status).toBe(422);
    expect((await put({ maxAppendRows: -1 })).status).toBe(422);
    const sameYear = await put({ previousFiles: [{ financialYear: curFy, fmsSpreadsheetId: FMS3_ID, storeGrnSpreadsheetId: GRN3_ID }] });
    expect(sameYear.status).toBe(422);
    expect(JSON.stringify(sameYear.body)).toContain('listed twice');
    const twoYears = await put({ previousFiles: [{ financialYear: prevFy, fmsSpreadsheetId: FMS_ID, storeGrnSpreadsheetId: GRN3_ID }] });
    expect(twoYears.status).toBe(422);
    expect(JSON.stringify(twoYears.body)).toContain('already the file of FY');
    const ok = await put({ maxAppendRows: 40 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ maxAppendRows: 40, financialYear: curFy, previousFiles: [{ financialYear: prevFy }] });
    await cfgSet({ maxAppendRows: 50 });
  });

  it('targetOf: a deleted document is cleared in the file its ledger names, while a configured year uses that file', async () => {
    const { targetOf } = await import('../modules/fms-writeback/fy.js');
    const { DEFAULT_CONFIG } = await import('../modules/fms-writeback/config.js');
    const cfg = {
      ...DEFAULT_CONFIG, fmsSpreadsheetId: FMS_ID, storeGrnSpreadsheetId: GRN_ID, financialYear: '2026-27',
      previousFiles: [{ financialYear: '2025-26', fmsSpreadsheetId: FMS2_ID, storeGrnSpreadsheetId: GRN2_ID }],
    };
    const gone = { docType: 'INDENT', docId: 1, docNo: null, state: 'GONE', erpIssued: true, financialYear: null, tab: 'FMS', rows: [] } as never;
    expect(targetOf(cfg, 'FMS', gone, [])).toEqual({ kind: 'WRITE', spreadsheetId: FMS_ID, financialYear: null });
    expect(targetOf(cfg, 'FMS', gone, [{ state: 'ACTIVE', spreadsheet_id: FMS2_ID }])).toEqual({ kind: 'WRITE', spreadsheetId: FMS2_ID, financialYear: '2025-26' });
    expect(targetOf(cfg, 'FMS', gone, [{ state: 'ACTIVE', spreadsheet_id: FMS3_ID }])).toMatchObject({ kind: 'SKIP', result: { reason: 'OTHER_FY', documentFy: null } });
    expect(targetOf(cfg, 'FMS', gone, [{ state: 'ACTIVE', spreadsheet_id: FMS_ID }, { state: 'CANCELLED', spreadsheet_id: FMS2_ID }])).toMatchObject({ kind: 'FAIL' });
    expect(targetOf(cfg, 'FMS', gone, [{ state: 'CLEARED', spreadsheet_id: FMS3_ID }])).toEqual({ kind: 'WRITE', spreadsheetId: FMS_ID, financialYear: null });
    const live = { docType: 'GRN', docId: 2, docNo: 'ZG/1', state: 'ACTIVE', erpIssued: true, financialYear: '2025-26', tab: 'STORE_GRN', rows: [] };
    expect(targetOf(cfg, 'STORE_GRN', live as never, [])).toEqual({ kind: 'WRITE', spreadsheetId: GRN2_ID, financialYear: '2025-26' });
    expect(targetOf(cfg, 'STORE_GRN', { ...live, financialYear: '2024-25' } as never, []))
      .toMatchObject({ kind: 'SKIP', result: { reason: 'OTHER_FY', documentFy: '2024-25', sheetFy: '2026-27' } });
    expect(targetOf(cfg, 'STORE_GRN', live as never, [{ state: 'ACTIVE', spreadsheet_id: GRN_ID }])).toMatchObject({ kind: 'FAIL' });
  });
});

/* ── p8/writers (migration 130): a full 'PO DATA' grows at its bottom (W3) ── */

describe('a full PO DATA grows at its bottom', () => {
  const reset = async (maxAppendRows = 50) => {
    seedSheets(30, 8);
    await query('DELETE FROM fms_writeback_queue');
    await query('DELETE FROM fms_writeback_rows');
    await cfgSet({ fmsSpreadsheetId: FMS_ID, storeGrnSpreadsheetId: GRN_ID, financialYear: curFy, previousFiles: [], maxAppendRows });
    await setEnabled(true);
    sheets.setGrid(FMS_ID, POD, 2); // the grid ends at its last data row: full
  };
  /** An approved indent and an issued PO of it; only the PO's job is left to write. */
  const newPo = async (lines: Array<[number, number]>) => {
    const ind = await createIndent(lines);
    const ap = await request(app).post(api(`/indents/${ind.id}/approve`)).set(auth()).send({});
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      deliveryDate: '2099-12-31', supplierId: ids.sup, issue: true,
      lines: lines.map(([itemId, qty], i) => ({ itemId, poQty: String(qty), rate: '5', sources: [{ indentLineId: ind.lineIds[i], consumedQty: String(qty) }] })),
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    await query("UPDATE fms_writeback_queue SET status = 'DONE' WHERE doc_type <> 'PO' AND status IN ('PENDING', 'FAILED')");
    const no = (await query<{ po_no: string }>('SELECT po_no FROM purchase_order_headers WHERE id = $1', [po.body.data.id]))[0]!.po_no;
    return { id: Number(po.body.data.id), no };
  };

  it('adds exactly the rows the pass needs, right before the write; the job and the audit log record them', async () => {
    await reset();
    const po = await newPo([[ids.X, 3], [ids.Y, 2]]);
    sheets.ops.length = 0;
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.rowsAdded).toBe(2);
    expect(sheets.appendCalls).toEqual([{ id: FMS_ID, tab: POD, n: 2 }]);
    expect(sheets.ops).toEqual(['get', 'append', 'update', 'get']);
    expect(sheets.gridEnd(FMS_ID, POD)).toBe(4);
    expect(sheets.get(FMS_ID, POD, 'D3')).toBe(po.no);
    expect(sheets.get(FMS_ID, POD, 'D4')).toBe(po.no);
    expect(sheets.get(FMS_ID, POD, 'A2')).toBe('=ARRAYFORMULA(B2:B&F2:F)');
    const job = await lastJobOf('PO', po.id);
    expect(job.status).toBe('DONE');
    expect(job.result).toMatchObject({ rows: [3, 4], newRows: 2, rowsAdded: 2, spreadsheetId: FMS_ID, financialYear: curFy });
    const [a] = await query<Json>("SELECT * FROM audit_logs WHERE entity = 'fms_writeback' AND action = 'SYNC' ORDER BY id DESC LIMIT 1");
    expect(a!.message).toContain("2 row(s) added at the bottom of 'PO DATA' (rows 3-4)");
    // again: the rows are there, nothing is added or written
    await query('SELECT fms_writeback_enqueue($1, $2)', ['PO', po.id]);
    const again = await pass();
    expect(again.errors.join('\n')).toBe('');
    expect(again.rowsAdded).toBe(0);
    expect(again.cellsWritten).toBe(0);
    expect(sheets.appendCalls).toHaveLength(1);
  });

  it('more new rows than maxAppendRows: FAILED with a clear error, nothing added or written', async () => {
    await reset(1);
    const po = await newPo([[ids.X, 1], [ids.Z, 1]]);
    const cells = sheets.cellsWritten;
    const r = await pass();
    expect(r.rowsAdded).toBe(0);
    const job = await lastJobOf('PO', po.id);
    expect(job.status).toBe('FAILED');
    expect(job.last_error).toBe(`No empty row left in 'PO DATA' (its grid ends at row 2): ${po.no} needs 2 new row(s) at the bottom, `
      + 'more than one pass may add (maxAppendRows 1 in fms_writeback.config). Add rows at the bottom of the tab or raise maxAppendRows, then retry.');
    expect(sheets.appendCalls).toEqual([]);
    expect(sheets.cellsWritten).toBe(cells);
    expect(sheets.gridEnd(FMS_ID, POD)).toBe(2);
  });

  it('maxAppendRows 0, or a client that cannot add rows: the error of before', async () => {
    const before = "No empty row left in 'PO DATA' (its grid ends at row 2; the ERP never adds rows). Add rows at the bottom of the tab, then retry.";
    await reset(0);
    const po = await newPo([[ids.Y, 1]]);
    await pass();
    expect(await lastJobOf('PO', po.id)).toMatchObject({ status: 'FAILED', last_error: before });
    expect(sheets.appendCalls).toEqual([]);
    await reset(50);
    const po2 = await newPo([[ids.Z, 1]]);
    const plain: FmsSheetsClient = {
      batchGet: (id, ranges, render) => sheets.batchGet(id, ranges, render),
      batchUpdate: (id, data) => sheets.batchUpdate(id, data),
    };
    await worker.runFmsWritebackPass({ client: plain });
    expect(await lastJobOf('PO', po2.id)).toMatchObject({ status: 'FAILED', last_error: before });
    expect(sheets.appendCalls).toEqual([]);
  });

  it('a full pre-filled tab never grows: the error of before', async () => {
    await reset();
    seedSheets(0, 4);
    sheets.setGrid(FMS_ID, FMS, 8); // the grid ends at the last data row, no pre-filled row left
    const ind = await createIndent([[ids.Z, 1]]);
    await pass();
    const job = await lastJobOf('INDENT', ind.id);
    expect(job.status).toBe('FAILED');
    expect(job.last_error).toMatch(/^No free pre-filled row left in 'Purchase FMS'/);
    expect(sheets.appendCalls).toEqual([]);
    expect(sheets.gridEnd(FMS_ID, FMS)).toBe(8);
  });

  it('rows added but the write failed: the next pass writes into them without adding more', async () => {
    await reset();
    const po = await newPo([[ids.X, 2], [ids.Y, 2]]);
    sheets.failNext = { op: 'update', status: 500 };
    let r = await pass();
    expect(r.rowsAdded).toBe(2);
    expect(r.errors.join('\n')).toMatch(/Writing to the spreadsheet failed/);
    expect(sheets.gridEnd(FMS_ID, POD)).toBe(4);
    expect(sheets.get(FMS_ID, POD, 'D3')).toBe('');
    expect((await lastJobOf('PO', po.id)).status).toBe('PENDING');
    await dueNow();
    sheets.ops.length = 0;
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.rowsAdded).toBe(0);
    expect(sheets.appendCalls).toHaveLength(1);
    expect(sheets.ops).not.toContain('append');
    expect(sheets.gridEnd(FMS_ID, POD)).toBe(4);
    expect(sheets.row(FMS_ID, POD, 3, 'D', 'D')).toEqual([po.no]);
    expect(sheets.row(FMS_ID, POD, 4, 'D', 'D')).toEqual([po.no]);
    expect(await lastJobOf('PO', po.id)).toMatchObject({ status: 'DONE', result: expect.objectContaining({ rows: [3, 4], rowsAdded: 0 }) });
  });

  it('the tab changed while the rows were added: nothing written to it now; the next pass takes the rows as free rows', async () => {
    await reset();
    const po = await newPo([[ids.Z, 1]]);
    sheets.onBeforeAppend = () => sheets.setGrid(FMS_ID, POD, 12); // someone added 10 rows meanwhile
    let r = await pass();
    expect(r.errors.join('\n')).toContain("'PO DATA' changed while the ERP added 1 row(s) at its bottom (its grid had 2 rows; now 13, not 3)");
    expect(sheets.get(FMS_ID, POD, 'D3')).toBe('');
    expect(await lastJobOf('PO', po.id)).toMatchObject({ status: 'PENDING', attempts: 0 });
    await dueNow();
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.appendCalls).toHaveLength(1);
    expect(sheets.get(FMS_ID, POD, 'D3')).toBe(po.no);
    expect(sheets.gridEnd(FMS_ID, POD)).toBe(13);
  });

  it('adding the rows fails (429): nothing written, retried without using an attempt', async () => {
    await reset();
    const po = await newPo([[ids.Y, 1]]);
    sheets.failNextAppend = 429;
    let r = await pass();
    expect(r.errors.join('\n')).toContain("Adding 1 row(s) at the bottom of 'PO DATA' failed: HTTP 429");
    expect(await lastJobOf('PO', po.id)).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(sheets.gridEnd(FMS_ID, POD)).toBe(2);
    await dueNow();
    sheets.reportRowCount = false; // Google did not report the count: the write goes ahead, the read-back checks it
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.rowsAdded).toBe(1);
    expect(sheets.get(FMS_ID, POD, 'D3')).toBe(po.no);
  });
});

describe('planner: rows after the grid end', () => {
  it('appendCap: rows past the grid are planned and counted; a pass adds at most appendCap; a failed document leaves the grid as it was', async () => {
    const { buildGrid, planDocument } = await import('../modules/fms-writeback/plan.js');
    const { tabSpecs } = await import('../modules/fms-writeback/projection.js');
    const { DEFAULT_CONFIG } = await import('../modules/fms-writeback/config.js');
    const { text, num } = await import('../modules/sheet-writeback/cells.js');
    const spec = tabSpecs(DEFAULT_CONFIG).PO_DATA;
    const values = [['ZI/1', 46000, 'Z/1', 46000, 'Old', 1, 1, 'NOS', 'S', 'NOS', 0], ['ZI/2', 46000, 'Z/2', 46000, 'Old2', 1, 1, 'NOS', 'S', 'NOS', 0]];
    const doc = (no: string, n: number) => ({
      docType: 'PO' as const, docId: 1, docNo: no, state: 'ACTIVE' as const, erpIssued: true, financialYear: '2026-27', tab: 'PO_DATA' as const,
      rows: [...Array(n).keys()].map((i) => ({
        key: { D: no, B: `ZI/${no}`, F: `item ${i}` }, label: `line ${i + 1}`,
        cells: { B: text(`ZI/${no}`), D: text(no), F: text(`item ${i}`), G: num(1) },
      })),
    });
    const grid = buildGrid(spec, [{ startCol: 'B', startRow: 2, values, answeredRange: "'PO DATA'!B2:L3" }]);
    expect(grid.gridRows).toBe(3);
    grid.appendCap = 3;
    const a = planDocument(grid, doc('Z/A', 2), [], 'X');
    expect(a.error).toBeUndefined();
    expect(a.newRowList).toEqual([4, 5]);
    expect(a.rowsAdded).toBe(2);
    const b = planDocument(grid, doc('Z/B', 2), [], 'X');
    expect(b.transient).toBe(true);
    expect(b.error).toBe("'PO DATA' is full and this pass already adds 2 row(s) at its bottom (maxAppendRows 3): Z/B is written on the next pass.");
    expect(b.writes).toEqual([]);
    const c = planDocument(grid, doc('Z/C', 1), [], 'X');
    expect(c.error).toBeUndefined();
    expect(c.newRowList).toEqual([6]);
    const big = planDocument(grid, doc('Z/D', 4), [], 'X');
    expect(big.permanent).toBe(true);
    expect(big.error).toContain('Z/D needs 4 new row(s) at the bottom, more than one pass may add (maxAppendRows 3');
    // Z/D's rows were released: the next document would take row 7 (it waits: the pass already adds 3 rows)
    const e = planDocument(grid, doc('Z/E', 1), [], 'X');
    expect(e.newRowList).toEqual([7]);
    expect(e.transient).toBe(true);
    // without appendCap the old rule holds
    const shut = buildGrid(spec, [{ startCol: 'B', startRow: 2, values, answeredRange: "'PO DATA'!B2:L3" }]);
    expect(planDocument(shut, doc('Z/F', 1), [], 'X').error).toMatch(/the ERP never adds rows/);
  });
});

/* ── p8/writers: migration 130 ─────────────────────────────────────────── */

describe('migration 130', () => {
  it('re-queues the jobs a full PO DATA failed, adds the new config keys only where absent, records the ledger file; a second run changes nothing', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { splitStatements } = await import('../db/migrate.js');
    const dir = fileURLToPath(new URL('../db/migrations/', import.meta.url));
    const file = fs.readdirSync(dir).find((f) => f.startsWith('130_'))!;
    const statements = splitStatements(fs.readFileSync(path.join(dir, file), 'utf8'));
    const run = async () => { for (const s of statements) await query(s); };
    const saved = (await query<Json>("SELECT value FROM app_settings WHERE key = 'fms_writeback.config'"))[0]!.value;
    await query('DELETE FROM fms_writeback_queue');
    await query('DELETE FROM fms_writeback_rows');
    const job = (docId: number, status: string, err: string | null) => query(
      `INSERT INTO fms_writeback_queue (doc_type, doc_id, doc_no, status, attempts, last_error, next_attempt_at)
       VALUES ('PO', $1, $2, $3, 8, $4, now() + interval '1 hour')`, [docId, `Z/M/${docId}`, status, err]);
    await job(900001, 'FAILED', "No empty row left in 'PO DATA' (its grid ends at row 3000; the ERP never adds rows). Add rows at the bottom of the tab, then retry.");
    await job(900002, 'FAILED', "No free pre-filled row left in 'Purchase FMS' (every row after the last data row is used or has no per-row formula).");
    await job(900003, 'FAILED', 'Writing to the spreadsheet failed: HTTP 500');
    await job(900004, 'DONE', null);
    await query(
      `INSERT INTO fms_writeback_rows (doc_type, doc_id, tab, row_key, cells, sheet_row, state, spreadsheet_id) VALUES
         ('PO', 900004, 'PO_DATA', 'K#1', '{}'::jsonb, 5, 'ACTIVE', NULL),
         ('GRN', 900005, 'STORE_GRN', 'K#1', '{}'::jsonb, 9, 'ACTIVE', NULL),
         ('GRN', 900006, 'STORE_GRN', 'K#1', '{}'::jsonb, 9, 'ACTIVE', 'already-recorded-file')`,
    );
    await query(`UPDATE app_settings SET value = (value - 'financialYear' - 'previousFiles') || '{"maxAppendRows": 7}'::jsonb WHERE key = 'fms_writeback.config'`);
    await query("DELETE FROM app_settings WHERE key = 'inventory_sheet_writeback.financial_year'");
    try {
      await run();
      const q = await query<Json>('SELECT doc_id, status, attempts, last_error FROM fms_writeback_queue ORDER BY doc_id');
      expect(q.map((j) => [Number(j.doc_id), j.status, j.attempts, j.last_error === null])).toEqual([
        [900001, 'PENDING', 0, true], [900002, 'FAILED', 8, false], [900003, 'FAILED', 8, false], [900004, 'DONE', 8, true],
      ]);
      const due = await query<Json>("SELECT doc_id FROM fms_writeback_queue WHERE status = 'PENDING' AND next_attempt_at <= now()");
      expect(due.map((d) => Number(d.doc_id))).toEqual([900001]);
      const cfg = (await query<Json>("SELECT value FROM app_settings WHERE key = 'fms_writeback.config'"))[0]!.value;
      expect(cfg).toMatchObject({ financialYear: '2026-27', previousFiles: [], maxAppendRows: 7, fmsSpreadsheetId: FMS_ID, storeGrnSpreadsheetId: GRN_ID });
      expect((await query<Json>("SELECT value FROM app_settings WHERE key = 'inventory_sheet_writeback.financial_year'"))[0]!.value).toBe('2026-27');
      const led = await query<Json>('SELECT doc_id, spreadsheet_id FROM fms_writeback_rows ORDER BY doc_id');
      expect(led.map((l) => [Number(l.doc_id), l.spreadsheet_id])).toEqual([[900004, FMS_ID], [900005, GRN_ID], [900006, 'already-recorded-file']]);
      const snapshot = async () => JSON.stringify([
        await query('SELECT id, status, attempts, last_error, next_attempt_at FROM fms_writeback_queue ORDER BY id'),
        await query("SELECT key, value FROM app_settings WHERE key IN ('fms_writeback.config', 'inventory_sheet_writeback.financial_year') ORDER BY key"),
        await query('SELECT id, spreadsheet_id FROM fms_writeback_rows ORDER BY id'),
      ]);
      const first = await snapshot();
      await run();
      expect(await snapshot()).toBe(first);
    } finally {
      await query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'fms_writeback.config'", [JSON.stringify(saved)]);
      await query('DELETE FROM fms_writeback_queue');
      await query('DELETE FROM fms_writeback_rows');
    }
  });
});
