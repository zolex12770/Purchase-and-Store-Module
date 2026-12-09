/**
 * p12 (migration 146): the ERP's own indents and POs are written to the business sheet's Purchase Indent /
 * Purchase Order tabs (sheet-writeback planners.ts planDocLines), and the import never reads those rows back.
 *   - a new ERP document's lines are appended; later changes update only those rows; a pass with nothing
 *     new writes nothing, and the rows stay the writer's;
 *   - a row that was already in the tab (the FMS's copy: same number, date and, for a PO, supplier) is never
 *     written: a line it already shows is not appended again, a difference is only reported (conflict);
 *   - another document under the same number (zero padding ignored) -> NUMBER_COLLISION, nothing written
 *     (as for Z/SS/01271);
 *   - a line removed in the ERP -> LINE REMOVED IN ERP; a cancelled document -> CANCELLED; a deleted one ->
 *     DELETED IN ERP; a draft appends nothing;
 *   - the import skips the writer's rows: a deleted indent is not re-created, a cancelled PO's number is not
 *     released, and no "number issued by the ERP" conflict is raised for them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Cell, SheetsClient, TabRead } from '../modules/sheet-writeback/client.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

/* ── an in-memory spreadsheet (USER_ENTERED emulation, as in sheet-writeback.test.ts) ── */

const SERIAL0 = Date.UTC(1899, 11, 30);
const serial = (iso: string): number => Math.round((Date.parse(`${iso}T00:00:00Z`) - SERIAL0) / 86_400_000);
class FakeSheets implements SheetsClient {
  tabs = new Map<string, { values: Cell[][]; formulas: Cell[][]; rowCount: number }>();
  writes = 0;
  set(tab: string, rows: Cell[][], rowCount = 1000): void {
    this.tabs.set(tab, { values: rows.map((r) => [...r]), formulas: rows.map((r) => [...r]), rowCount });
  }
  private t(tab: string) {
    const t = this.tabs.get(tab);
    if (!t) throw new Error(`no tab ${tab}`);
    return t;
  }
  async readTab(tab: string): Promise<TabRead> {
    const t = this.t(tab);
    return { values: t.values.map((r) => [...r]), formulas: t.formulas.map((r) => [...r]), rowCount: t.rowCount };
  }
  async readColumn(tab: string, column: string): Promise<Cell[]> {
    const c = column.charCodeAt(0) - 65;
    return this.t(tab).values.map((r) => r[c] ?? '');
  }
  async write(updates: Array<{ range: string; values: string[][] }>): Promise<void> {
    for (const u of updates) {
      const m = /^'(.+)'!([A-Z]+)(\d+)$/.exec(u.range.replace(/''/g, "'"));
      if (!m) throw new Error(`bad range ${u.range}`);
      const tab = m[1]!; const col = m[2]!.charCodeAt(0) - 65; const row = Number(m[3]);
      const t = this.t(tab);
      if (row > t.rowCount) throw new Error(`Range exceeds grid limits: row ${row} > ${t.rowCount}`);
      while (t.values.length < row) { t.values.push([]); t.formulas.push([]); }
      const raw = u.values[0]![0]!;
      let v: Cell;
      if (raw.startsWith("'")) v = raw.slice(1);
      else if (/^-?\d+(\.\d+)?%$/.test(raw)) v = Number(raw.slice(0, -1)) / 100;
      else if (/^-?\d+(\.\d+)?$/.test(raw)) v = Number(raw);
      else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) v = serial(raw);
      else v = raw;
      t.values[row - 1]![col] = v;
      t.formulas[row - 1]![col] = v;
    }
    this.writes += 1;
  }
  async readRanges(ranges: string[]): Promise<Cell[][][]> {
    return ranges.map((r) => {
      const m = /^'(.+)'!A(\d+):[A-Z]+\d+$/.exec(r.replace(/''/g, "'"))!;
      const row = [...(this.t(m[1]!).values[Number(m[2]) - 1] ?? [])];
      while (row.length && (row[row.length - 1] === '' || row[row.length - 1] === undefined || row[row.length - 1] === null)) row.pop();
      return [row];
    });
  }
  async extendRows(tab: string, count: number): Promise<void> { this.t(tab).rowCount += count; }
  rows(tab: string): Cell[][] { return this.t(tab).values; }
  /** The tab as the import reads it (formatted text; dates as DD-Mon-YYYY). */
  asImport(tab: string, dateCol: number): string[][] {
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return this.rows(tab).map((r, i) => Array.from({ length: r.length }, (_, j) => {
      const c = r[j];
      if (c === undefined || c === null) return '';
      if (i > 0 && j === dateCol && typeof c === 'number') {
        const d = new Date(SERIAL0 + c * 86_400_000);
        return `${String(d.getUTCDate()).padStart(2, '0')}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
      }
      return String(c);
    }));
  }
}

let query: Q;
let closeDb: () => Promise<void>;
let worker: typeof import('../modules/sheet-writeback/worker.js');
let engine: typeof import('../modules/google-sync/engine.js');
const sheets = new FakeSheets();
const ids: Record<string, number> = {};
let adminId = 0;
/** The UOM code of the NOS lookup, as the ERP writes it. */
let NOS = 'NOS';

const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `W${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;
const code = (k: string) => `P12W-${T}-${k}`;
const itemName = (k: string) => `Writer item ${k} ${T}`;

const PI = 'Purchase Indent';
const PO = 'Purchase Order';
// A..J
const PI_HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Live Qty', 'Pending GRN Qty', 'Status'];
// A..M
const PO_HEAD = ['Indent No.', 'Indent Type', 'Date', 'PO No', 'Item Code', 'Item Description', 'PO Qty', 'UOM', 'Rate/pc', 'Final Rate/pc', 'Amount', 'Supplier Name', 'Status'];
const PI_COL = Object.fromEntries(PI_HEAD.map((h, i) => [h, i])) as Record<string, number>;
const PO_COL = Object.fromEntries(PO_HEAD.map((h, i) => [h, i])) as Record<string, number>;

const pass = (tab: string) => worker.runWritebackPass({ tab, client: sheets });
const lastEntry = async (tab: string, id: number) => (await query<Json>(
  'SELECT status, sheet_rows, last_error, conflicts FROM sheet_writeback_queue WHERE tab = $1 AND record_key = $2 ORDER BY id DESC LIMIT 1',
  [tab, String(id)]))[0]!;
/** Rows (1-based, header = 1) whose key column holds `no`. */
const rowsOf = (tab: string, keyCol: number, no: string): number[] =>
  sheets.rows(tab).flatMap((r, i) => (i > 0 && String(r[keyCol] ?? '').trim() === no ? [i + 1] : []));
const cellOf = (tab: string, row: number, col: number): Cell | undefined => sheets.rows(tab)[row - 1]?.[col];
const owned = (e: Json): number[] => ((e.sheet_rows ?? []) as Array<number | string>).map(Number).sort((a, b) => a - b);

async function erpIndent(no: string, date: string, status: string, lines: Array<[string, number]>): Promise<number> {
  const [h] = await query<{ id: string }>(
    'INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by) VALUES ($1, $2, $3, $4) RETURNING id',
    [no, date, status, adminId]);
  let n = 0;
  for (const [k, qty] of lines) {
    n += 1;
    await query(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`, [h!.id, n, ids[k], code(k), itemName(k), qty, ids.nos]);
  }
  return Number(h!.id);
}

async function erpPo(no: string, date: string, supplier: number, lines: Array<[string, number]>): Promise<number> {
  const [h] = await query<{ id: string }>(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status, created_by)
     VALUES ($1, $2, $3, 'INDENT', 'OPEN', $4) RETURNING id`, [no, date, supplier, adminId]);
  let n = 0;
  for (const [k, qty] of lines) {
    n += 1;
    await query(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate, uom_id)
       VALUES ($1, $2, $3, $4, $5, $6, 10, $7)`, [h!.id, n, ids[k], code(k), itemName(k), qty, ids.nos]);
  }
  return Number(h!.id);
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const client = await import('../modules/sheet-writeback/client.js');
  worker = await import('../modules/sheet-writeback/worker.js');
  engine = await import('../modules/google-sync/engine.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  client.setSheetsClientForTests(sheets);
  adminId = Number((await query<{ id: string }>("SELECT id FROM users WHERE employee_id = '10221'"))[0]!.id);
  await query("INSERT INTO app_settings (key, value) VALUES ('google_sync.enabled', 'true'::jsonb) ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb");
  await query('UPDATE google_sheet_mappings SET is_enabled = TRUE, writeback_enabled = TRUE WHERE sheet_name IN ($1, $2)', [PI, PO]);
  const mk = async (category: string, c: string, name: string) => Number((await query<{ id: string }>(
    'INSERT INTO lookups (category, code, name) VALUES ($1, $2, $3) RETURNING id', [category, c, name]))[0]!.id);
  ids.nos = Number((await query<{ id: string }>("SELECT id FROM lookups WHERE category = 'UOM' AND upper(code) = 'NOS' AND deleted_at IS NULL LIMIT 1"))[0]?.id ?? 0)
    || await mk('UOM', 'NOS', 'Numbers');
  NOS = String((await query<{ code: string }>('SELECT code FROM lookups WHERE id = $1', [ids.nos]))[0]!.code);
  ids.group = await mk('MAIN_GROUP', `G${T}`, `Group ${T}`);
  // items and suppliers as if imported (nothing is queued for them)
  await query("SELECT set_config('zolex.business_import', 'on', false)");
  for (const k of ['A', 'B', 'C']) {
    ids[k] = Number((await query<{ id: string }>(
      `INSERT INTO items (item_code, item_description, item_name, main_group_id, uom_id, gst_rate)
       VALUES ($1, $2, $2, $3, $4, 18) RETURNING id`, [code(k), itemName(k), ids.group, ids.nos]))[0]!.id);
  }
  ids.sup1 = Number((await query<{ id: string }>('INSERT INTO suppliers (supplier_code, supplier_name) VALUES ($1, $2) RETURNING id',
    [`S1${T}`, `Writer Supplier One ${T}`]))[0]!.id);
  await query("SELECT set_config('zolex.business_import', 'off', false)");
});

afterAll(async () => {
  const client = await import('../modules/sheet-writeback/client.js');
  client.setSheetsClientForTests(null);
  await closeDb?.();
});

describe('Purchase Indent tab: the ERP\'s own indents (p12)', () => {
  const I1 = `ZI/${T}/0001`; // appended, changed, a line removed, cancelled, deleted
  const I2 = `ZI/${T}/0002`; // the FMS already shows one of its lines
  const I3 = `ZI/${T}/00003`; // the tab holds ZI/<T>/0003 of another date: another document
  const I4 = `ZI/${T}/0004`; // a draft
  let i1 = 0; let i2 = 0; let i3 = 0; let i4 = 0;
  const KEY = PI_COL['Indent No']!;
  const STATUS = PI_COL.Status!;

  it('appends the lines of a new ERP indent; never writes a row that was already there; refuses another document\'s number', async () => {
    sheets.set(PI, [
      PI_HEAD,
      // the FMS copy of I2's line A (same number and date; its description differs from the ERP's)
      [I2, serial('2026-11-21'), '', code('A'), 'FMS description', 10, NOS, 7, 0, 'APPROVED'],
      // another document numbered like I3 (zero padding differs), of another date
      [`ZI/${T}/0003`, serial('2026-09-15'), '', code('C'), itemName('C'), 9, 'NOS', '', '', 'APPROVED'],
    ]);
    const before = sheets.rows(PI).map((r) => [...r]);
    i1 = await erpIndent(I1, '2026-11-20', 'PENDING_APPROVAL', [['A', 5], ['B', 3]]);
    i2 = await erpIndent(I2, '2026-11-21', 'APPROVED', [['A', 10], ['C', 2]]);
    i3 = await erpIndent(I3, '2026-11-22', 'APPROVED', [['A', 1]]);
    i4 = await erpIndent(I4, '2026-11-22', 'DRAFT', [['B', 1]]);

    const [res] = await pass(PI);
    expect(res).toMatchObject({ tab: PI, records: 4, synced: 3, failed: 1, rowsAppended: 3 });
    // The rows that were there are untouched.
    expect(sheets.rows(PI).slice(0, 3)).toEqual(before);

    // I1: both lines appended, with the ERP's values; the rows are the writer's.
    const r1 = rowsOf(PI, KEY, I1);
    expect(r1).toHaveLength(2);
    expect(r1.map((r) => [cellOf(PI, r, PI_COL['Item Code']!), cellOf(PI, r, PI_COL['Indent Qty']!), cellOf(PI, r, STATUS), cellOf(PI, r, PI_COL.Date!)]))
      .toEqual([[code('A'), 5, 'PENDING_APPROVAL', serial('2026-11-20')], [code('B'), 3, 'PENDING_APPROVAL', serial('2026-11-20')]]);
    const e1 = await lastEntry(PI, i1);
    expect(e1.status).toBe('SYNCED');
    expect(owned(e1)).toEqual(r1);

    // I2: line A is the FMS row (not appended again, not adopted, the difference reported); line C appended.
    const r2 = rowsOf(PI, KEY, I2);
    expect(r2).toHaveLength(2);
    expect(cellOf(PI, r2[0]!, PI_COL['Item Description']!)).toBe('FMS description');
    expect(cellOf(PI, r2[1]!, PI_COL['Item Code']!)).toBe(code('C'));
    const e2 = await lastEntry(PI, i2);
    expect(e2.status).toBe('SYNCED');
    expect(owned(e2)).toEqual([r2[1]]);
    expect((e2.conflicts as Json[]).map((c) => [c.field, c.row, c.sheet])).toEqual([['name', 2, 'FMS description']]);

    // I3: the tab's ZI/<T>/0003 is another document: nothing written for I3.
    const e3 = await lastEntry(PI, i3);
    expect(e3.status).toBe('FAILED');
    expect(e3.last_error).toMatch(/^NUMBER_COLLISION: .*ZI\/.*00003.* \(rows 3\) with another date/);
    expect(rowsOf(PI, KEY, I3)).toEqual([]);

    // I4: a draft appends nothing.
    const e4 = await lastEntry(PI, i4);
    expect(e4.status).toBe('SYNCED');
    expect(owned(e4)).toEqual([]);
    expect(rowsOf(PI, KEY, I4)).toEqual([]);
  });

  it('updates only its own rows; a pass with nothing new writes nothing and keeps them', async () => {
    const rows = sheets.rows(PI).length;
    const r1 = rowsOf(PI, KEY, I1);
    await query('UPDATE purchase_indent_lines SET indent_qty = 6 WHERE indent_id = $1 AND item_id = $2', [i1, ids.A]);
    let [res] = await pass(PI);
    expect(res).toMatchObject({ records: 1, synced: 1, rowsAppended: 0, rowsUpdated: 1, cellsWritten: 1 });
    expect(cellOf(PI, r1[0]!, PI_COL['Indent Qty']!)).toBe(6);
    expect(sheets.rows(PI)).toHaveLength(rows);

    const writes = sheets.writes;
    await query('UPDATE purchase_indent_headers SET remarks = remarks WHERE id = $1', [i1]); // queued, nothing changed
    [res] = await pass(PI);
    expect(res).toMatchObject({ records: 1, synced: 1, cellsWritten: 0 });
    expect(sheets.writes).toBe(writes);
    expect(owned(await lastEntry(PI, i1))).toEqual(r1);
    [res] = await pass(PI);
    expect(res!.claimed).toBe(0);
  });

  it('marks a line removed in the ERP, then the cancelled and the deleted indent; the rows stay the writer\'s', async () => {
    const r1 = rowsOf(PI, KEY, I1);
    const rows = sheets.rows(PI).length;
    await query('DELETE FROM purchase_indent_lines WHERE indent_id = $1 AND item_id = $2', [i1, ids.B]);
    await pass(PI);
    expect(r1.map((r) => cellOf(PI, r, STATUS))).toEqual(['PENDING_APPROVAL', 'LINE REMOVED IN ERP']);
    expect(owned(await lastEntry(PI, i1))).toEqual(r1);

    await query("UPDATE purchase_indent_headers SET status = 'CANCELLED' WHERE id = $1", [i1]);
    await pass(PI);
    expect(r1.map((r) => cellOf(PI, r, STATUS))).toEqual(['CANCELLED', 'CANCELLED']);
    expect(owned(await lastEntry(PI, i1))).toEqual(r1);

    await query('DELETE FROM purchase_indent_lines WHERE indent_id = $1', [i1]);
    await query('DELETE FROM purchase_indent_headers WHERE id = $1', [i1]);
    const [res] = await pass(PI);
    expect(res).toMatchObject({ synced: 1, failed: 0, rowsAppended: 0 });
    expect(r1.map((r) => cellOf(PI, r, STATUS))).toEqual(['DELETED IN ERP', 'DELETED IN ERP']);
    expect(owned(await lastEntry(PI, i1))).toEqual(r1);
    expect(sheets.rows(PI)).toHaveLength(rows);
  });

  it('the import skips the writer\'s rows: the deleted indent is not re-created, no ERP-number conflict for them', async () => {
    const res = await engine.runSync({ trigger: 'MANUAL', sheets: [PI], reader: async (s: string) => (s === PI ? sheets.asImport(PI, PI_COL.Date!) : []) });
    expect((await query('SELECT id FROM purchase_indent_headers WHERE indent_no = $1', [I1]))).toEqual([]);
    const writerRows = [...rowsOf(PI, KEY, I1), ...owned(await lastEntry(PI, i2))];
    const errors = await query<Json>('SELECT row_number, error_code FROM google_sync_errors WHERE job_id = $1 ORDER BY row_number', [res.jobId]);
    expect(errors.filter((e) => writerRows.includes(Number(e.row_number)))).toEqual([]);
    // Only the other document under I3's number is refused (as before p12); the FMS copy of I2 is not a conflict.
    expect(errors.filter((e) => /NUMBER_ISSUED_BY_ERP/.test(String(e.error_code))).map((e) => [Number(e.row_number), e.error_code]))
      .toEqual([[3, 'INDENT_NUMBER_ISSUED_BY_ERP']]);
    // The ERP's own indents are untouched by the import.
    const [h2] = await query<Json>('SELECT count(*)::int AS lines FROM purchase_indent_lines WHERE indent_id = $1', [i2]);
    expect(h2!.lines).toBe(2);
  });
});

describe('Purchase Order tab: the ERP\'s own POs (p12)', () => {
  const P1 = `Z/${T}/00001`; // appended, then cancelled
  const P2 = `Z/${T}/00002`; // the tab already holds Z/<T>/0002 of the same date for another supplier (Z/SS/01271)
  let p1 = 0; let p2 = 0;
  const KEY = PO_COL['PO No']!;
  const STATUS = PO_COL.Status!;

  it('appends a new ERP PO; another supplier\'s PO under the same number and date is a collision, never written', async () => {
    sheets.set(PO, [
      PO_HEAD,
      ['ZI/OTHER/0001', '', serial('2026-11-23'), `Z/${T}/0002`, code('C'), itemName('C'), 5, 'NOS', 7, 7, 35, `Another Supplier ${T}`, ''],
    ]);
    const before = sheets.rows(PO).map((r) => [...r]);
    p1 = await erpPo(P1, '2026-11-23', ids.sup1!, [['A', 4]]);
    p2 = await erpPo(P2, '2026-11-23', ids.sup1!, [['B', 2]]);
    const [res] = await pass(PO);
    expect(res).toMatchObject({ records: 2, synced: 1, failed: 1, rowsAppended: 1 });
    expect(sheets.rows(PO).slice(0, 2)).toEqual(before);
    const r1 = rowsOf(PO, KEY, P1);
    expect(r1).toHaveLength(1);
    expect([cellOf(PO, r1[0]!, PO_COL['Item Code']!), cellOf(PO, r1[0]!, PO_COL['PO Qty']!), cellOf(PO, r1[0]!, PO_COL['Supplier Name']!),
      cellOf(PO, r1[0]!, STATUS)]).toEqual([code('A'), 4, `Writer Supplier One ${T}`, 'OPEN']);
    expect(owned(await lastEntry(PO, p1))).toEqual(r1);
    const e2 = await lastEntry(PO, p2);
    expect(e2.status).toBe('FAILED');
    expect(e2.last_error).toMatch(/^NUMBER_COLLISION: .* \(rows 2\) with another date or supplier/);
    expect(rowsOf(PO, KEY, P2)).toEqual([]);
  });

  it('a cancelled PO\'s rows are marked and stay the writer\'s; the import neither re-imports them nor releases the number', async () => {
    const r1 = rowsOf(PO, KEY, P1);
    await query("UPDATE purchase_order_headers SET status = 'CANCELLED' WHERE id = $1", [p1]);
    await pass(PO);
    expect(cellOf(PO, r1[0]!, STATUS)).toBe('CANCELLED');
    expect(owned(await lastEntry(PO, p1))).toEqual(r1);

    const res = await engine.runSync({ trigger: 'MANUAL', sheets: [PO], reader: async (s: string) => (s === PO ? sheets.asImport(PO, PO_COL.Date!) : []) });
    const [h1] = await query<Json>('SELECT po_no, status, created_by FROM purchase_order_headers WHERE id = $1', [p1]);
    expect(h1).toMatchObject({ po_no: P1, status: 'CANCELLED' });
    expect(Number(h1!.created_by)).toBe(adminId);
    expect((await query<Json>("SELECT id FROM purchase_order_headers WHERE po_no LIKE $1 AND id <> $2", [`Z/${T}/%1`, p1]))).toEqual([]);
    const errors = await query<Json>('SELECT row_number, error_code FROM google_sync_errors WHERE job_id = $1 ORDER BY row_number', [res.jobId]);
    expect(errors.filter((e) => r1.includes(Number(e.row_number)))).toEqual([]);
    expect(errors.filter((e) => /NUMBER_ISSUED_BY_ERP/.test(String(e.error_code))).map((e) => [Number(e.row_number), e.error_code]))
      .toEqual([[2, 'PO_NUMBER_ISSUED_BY_ERP']]);
    expect((await query<Json>('SELECT po_no FROM purchase_order_headers WHERE id = $1', [p2]))[0]!.po_no).toBe(P2);
  });
});
