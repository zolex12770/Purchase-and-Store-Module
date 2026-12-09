/**
 * p4-writeback (migration 073): ERP changes are written to the business sheet, verified, and never
 * duplicated. Uses an in-memory sheet that behaves like Google's USER_ENTERED input (a leading
 * apostrophe stores text, numbers/dates/percentages become typed values, "=..." a formula).
 *
 *   - Requisition (ERP-owned): new requisition -> rows appended with the next Sr. no; a change updates
 *     the same rows in place; a removed line is kept and marked; a second pass writes nothing.
 *   - Item Master (shared): only the fields changed in the ERP are written; sheet edits to other
 *     fields survive; formula cells are never written; a field also changed in the sheet is a
 *     recorded conflict; a new item is appended with the tab's per-row formulas.
 *   - The business-sheet import's own changes and a restore's are not queued; the import leaves an
 *     item with an unwritten ERP change alone.
 *   - Live Sync OFF / tab OFF / write-back OFF: nothing written, changes kept, written once on ON.
 *   - A failed write is FAILED with its reason, retried, and then written exactly once; a read-back
 *     that differs is never reported as written.
 *   - Supplier Master and Cost Center.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Cell, SheetsClient, TabRead } from '../modules/sheet-writeback/client.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

/* ── an in-memory spreadsheet ─────────────────────────────────────────────── */

const SERIAL0 = Date.UTC(1899, 11, 30);
class FakeSheets implements SheetsClient {
  tabs = new Map<string, { values: Cell[][]; formulas: Cell[][]; rowCount: number }>();
  writes = 0;
  failNextWrite: string | null = null;
  /** HTTP status the failing write reports (Google quota = 429). */
  failStatus: number | undefined = undefined;
  /** Runs before each readTab (n = 1, 2, ...): lets a test change the sheet between the plan read and the fresh read. */
  onReadTab: ((n: number) => void) | null = null;
  /** Runs once just before the next write is applied (a person editing the sheet during the write). */
  onNextWrite: (() => void) | null = null;
  readTabs = 0;
  /** Column whose read-back value is replaced once (a sheet that did not take the write). */
  corruptNextReadBack: number | null = null;
  set(tab: string, rows: Cell[][], rowCount = 1000): void {
    this.tabs.set(tab, { values: rows.map((r) => [...r]), formulas: rows.map((r) => [...r]), rowCount });
  }
  private t(tab: string) {
    const t = this.tabs.get(tab);
    if (!t) throw new Error(`no tab ${tab}`);
    return t;
  }
  async readTab(tab: string): Promise<TabRead> {
    this.readTabs += 1;
    this.onReadTab?.(this.readTabs);
    const t = this.t(tab);
    return { values: t.values.map((r) => [...r]), formulas: t.formulas.map((r) => [...r]), rowCount: t.rowCount };
  }
  async readColumn(tab: string, column: string): Promise<Cell[]> {
    const c = column.charCodeAt(0) - 65;
    return this.t(tab).values.map((r) => r[c] ?? '');
  }
  async write(updates: Array<{ range: string; values: string[][] }>): Promise<void> {
    if (this.onNextWrite) { const f = this.onNextWrite; this.onNextWrite = null; f(); }
    if (this.failNextWrite) {
      const err = Object.assign(new Error(this.failNextWrite), { code: this.failStatus });
      this.failNextWrite = null; this.failStatus = undefined;
      throw err;
    }
    for (const u of updates) {
      const m = /^'(.+)'!([A-Z]+)(\d+)$/.exec(u.range.replace(/''/g, "'"));
      if (!m) throw new Error(`bad range ${u.range}`);
      const tab = m[1]!; const col = m[2]!.charCodeAt(0) - 65; const row = Number(m[3]);
      const t = this.t(tab);
      if (row > t.rowCount) throw new Error(`Range exceeds grid limits: row ${row} > ${t.rowCount}`);
      while (t.values.length < row) { t.values.push([]); t.formulas.push([]); }
      const raw = u.values[0]![0]!;
      let v: Cell; let f: Cell;
      if (raw.startsWith("'")) { v = raw.slice(1); f = v; }
      else if (raw.startsWith('=')) { v = `computed:${raw}`; f = raw; }
      else if (/^-?\d+(\.\d+)?%$/.test(raw)) { v = Number(raw.slice(0, -1)) / 100; f = v; }
      else if (/^-?\d+(\.\d+)?$/.test(raw)) { v = Number(raw); f = v; }
      else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) { const [y, mo, d] = raw.split('-').map(Number); v = Math.round((Date.UTC(y!, mo! - 1, d!) - SERIAL0) / 86_400_000); f = v; }
      else { v = raw; f = raw; }
      t.values[row - 1]![col] = v;
      t.formulas[row - 1]![col] = f;
      // The live Item Master's Live Stock column is an ARRAYFORMULA in J2 that spills a value into every row with a code.
      if (tab === 'Item Master' && col === 0 && row > 2 && v !== '') {
        t.values[row - 1]![9] = 42;
        if (t.formulas[row - 1]![9] === undefined) t.formulas[row - 1]![9] = '';
      }
    }
    this.writes += 1;
  }
  async readRanges(ranges: string[]): Promise<Cell[][][]> {
    return ranges.map((r) => {
      const m = /^'(.+)'!A(\d+):[A-Z]+\d+$/.exec(r.replace(/''/g, "'"))!;
      const row = [...(this.t(m[1]!).values[Number(m[2]) - 1] ?? [])];
      if (this.corruptNextReadBack !== null) { row[this.corruptNextReadBack] = 'SOMETHING ELSE'; this.corruptNextReadBack = null; }
      while (row.length && (row[row.length - 1] === '' || row[row.length - 1] === undefined || row[row.length - 1] === null)) row.pop();
      return [row];
    });
  }
  async extendRows(tab: string, count: number): Promise<void> { this.t(tab).rowCount += count; }
  rows(tab: string): Cell[][] { return this.t(tab).values; }
  cell(tab: string, a1: string): Cell | undefined {
    const col = a1.charCodeAt(0) - 65; const row = Number(a1.slice(1));
    return this.t(tab).values[row - 1]?.[col];
  }
}

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let worker: typeof import('../modules/sheet-writeback/worker.js');
let engine: typeof import('../modules/google-sync/engine.js');
let token = '';
let adminId = 0;
const auth = () => ({ Authorization: `Bearer ${token}` });
const sheets = new FakeSheets();
const ids: Record<string, number> = {};

const REQ_HEADER = ['Sr. no', 'Requisition Date', 'Requisition No', 'Item code', 'Item Name', 'Requisition Qty ', 'UOM', 'Main Group',
  'User Name ', 'Department', 'Machine No', 'Cost Centre', 'HOD Name', 'HOD Approval Status', 'Issue Slip No', 'Issue Date', 'Issued Qty ', 'Remarks'];
const IM_HEADER = ['Item Code', 'Item Name', 'Item Description', 'Item Specification', 'Main Group', 'Sub Main Group', 'Unit', 'Rack ID',
  'HSN Code', 'Live Stock (Qty)', 'Pending GRN QTY', 'Indent Type', 'QC Required', 'Department', 'Cost Centre', 'Min', 'Max', 'Location', 'GST% By HSN Code', 'Lead Time'];
const imRow = (code: string, name: string, rack: string, row: number): Cell[] =>
  [code, name, '', '', 'Group A', '', 'NOS', rack, 8536, '', '', `=if(A${row}="","",VLOOKUP(A${row},IMPORTRANGE("x","Sheet2!B2:g"),6,0))`, 'No', '', '', '', '', '', 0.18, ''];

const pass = (tab?: string) => worker.runWritebackPass({ tab, client: sheets });
const queue = (tab: string) => query<Json>('SELECT * FROM sheet_writeback_queue WHERE tab = $1 ORDER BY id', [tab]);
const setLive = (on: boolean) => query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'google_sync.enabled'", [JSON.stringify(on)]);

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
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
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
  client.setSheetsClientForTests(sheets);
  app = createApp();
  const login = await request(app).post('/api/v1/auth/login').send({ employeeId: '10221', password: 'Admin@12345' });
  token = login.body.data.accessToken;
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  await query("INSERT INTO app_settings (key, value) VALUES ('google_sync.enabled', 'true'::jsonb) ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb");
  await query("UPDATE google_sheet_mappings SET is_enabled = TRUE, writeback_enabled = TRUE WHERE sheet_name IN ('Requisition', 'Item Master', 'Supplier Master', 'Cost Center')");
  const mk = async (category: string, code: string, name: string) => Number((await query<{ id: string }>(
    'INSERT INTO lookups (category, code, name) VALUES ($1, $2, $3) RETURNING id', [category, code, name]))[0]!.id);
  ids.nos = Number((await query<{ id: string }>("SELECT id FROM lookups WHERE category = 'UOM' AND upper(code) = 'NOS' AND deleted_at IS NULL LIMIT 1"))[0]?.id ?? 0)
    || await mk('UOM', 'NOS', 'Numbers');
  ids.groupA = await mk('MAIN_GROUP', 'GROUP_A', 'Group A');
  ids.groupB = await mk('MAIN_GROUP', 'GROUP_B', 'Group B');
  ids.cc = await mk('COST_CENTRE', 'WB_CC', 'WB Cost Centre');
  // items, as if imported (the import's own inserts are not queued)
  await query("SELECT set_config('zolex.business_import', 'on', false)");
  for (const [code, name, rack] of [['WB-001', 'Washer', 'R1'], ['WB-002', 'Bolt', 'R2']] as const) {
    const [it] = await query<{ id: string }>(
      `INSERT INTO items (item_code, item_description, item_name, rack_id, hsn_code, main_group_id, uom_id, gst_rate)
       VALUES ($1, $2, $2, $3, '8536', $4, $5, 18) RETURNING id`, [code, name, rack, ids.groupA, ids.nos],
    );
    ids[code] = Number(it!.id);
  }
  await query("SELECT set_config('zolex.business_import', 'off', false)");
});

afterAll(async () => {
  const client = await import('../modules/sheet-writeback/client.js');
  client.setSheetsClientForTests(null);
  await closeDb?.();
});

beforeEach(() => { sheets.failNextWrite = null; sheets.failStatus = undefined; sheets.corruptNextReadBack = null; sheets.onReadTab = null; sheets.onNextWrite = null; sheets.readTabs = 0; });

describe('change capture', () => {
  it('does not queue the import\'s own changes, a restore\'s, or bookkeeping updates', async () => {
    expect(await queue('Item Master')).toEqual([]);
    await query("UPDATE items SET live_stock_qty = 99, updated_at = now() WHERE id = $1", [ids['WB-001']]);
    expect(await queue('Item Master')).toEqual([]);
    const { withTransaction } = await import('../db/index.js');
    await withTransaction(async (tx) => {
      await tx.query("SELECT set_config('zolex.history_restore', 'on', true)");
      await tx.query("UPDATE items SET rack_id = 'RESTORED' WHERE id = $1", [ids['WB-002']]);
    });
    expect(await queue('Item Master')).toEqual([]);
    await query("UPDATE items SET rack_id = 'R2' WHERE id = $1", [ids['WB-002']]); // an ERP change: queued
    const q = await queue('Item Master');
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ status: 'PENDING', record_label: 'WB-002', changed_fields: ['rack_id'] });
    expect(q[0]!.old_values).toEqual({ rack_id: 'RESTORED' });
    await query("DELETE FROM sheet_writeback_queue");
  });
});

describe('Requisition (ERP-owned rows)', () => {
  let reqId = 0;
  beforeAll(async () => {
    sheets.set('Requisition', [REQ_HEADER, [7, 46000, 'RN-0001', 'OLD-1', 'Older sheet row', 1, 'NOS', '', 'Someone', '', '', '', '', 'APPROVED', '', '', 0, '']]);
    const [h] = await query<{ id: string }>(
      `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, employee_name, department_name, hod_name, status, cost_centre_id)
       VALUES ('REQ-20261201-0001', '2026-12-01', $1, 'Asha Verma', 'Maintenance', 'Kunal', 'PENDING_APPROVAL', $2) RETURNING id`, [adminId, ids.cc],
    );
    reqId = Number(h!.id);
    for (const [n, code, qty] of [[1, 'WB-001', 5], [2, 'WB-002', 3], [3, 'WB-001', 2]] as const) {
      await query(
        `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, main_group_name, uom_id, requested_qty)
         VALUES ($1, $2, $3, $4, $5, 'Group A', $6, $7)`, [reqId, n, ids[code], code, `Item ${code}`, ids.nos, qty],
      );
    }
  });

  it('appends one row per line with the next Sr. no, verified, and writes nothing on a second pass', async () => {
    const [r] = await pass('Requisition');
    expect(r).toMatchObject({ records: 1, synced: 1, failed: 0, rowsAppended: 3 });
    const rows = sheets.rows('Requisition');
    expect(rows).toHaveLength(5);
    expect(rows[1]![2]).toBe('RN-0001'); // the older row is untouched
    expect(rows.slice(2).map((x) => [x[0], x[2], x[3], x[5], x[8], x[11]])).toEqual([
      [8, 'REQ-20261201-0001', 'WB-001', 5, 'Asha Verma', 'WB Cost Centre'],
      [9, 'REQ-20261201-0001', 'WB-002', 3, 'Asha Verma', 'WB Cost Centre'],
      [10, 'REQ-20261201-0001', 'WB-001', 2, 'Asha Verma', 'WB Cost Centre'],
    ]);
    expect(rows[2]![1]).toBe(Math.round((Date.UTC(2026, 11, 1) - SERIAL0) / 86_400_000)); // a real date
    const [entry] = await queue('Requisition');
    expect(entry).toMatchObject({ status: 'SYNCED', verified: true });
    const before = sheets.writes;
    const [again] = await pass('Requisition');
    expect(again!.claimed).toBe(0);
    expect(sheets.writes).toBe(before);
  });

  it('updates the same rows in place when the requisition changes (no duplicates) and marks a removed line', async () => {
    await query("UPDATE requisition_lines SET requested_qty = 4 WHERE requisition_id = $1 AND line_no = 2", [reqId]);
    await query("DELETE FROM requisition_lines WHERE requisition_id = $1 AND line_no = 3", [reqId]);
    const [r] = await pass('Requisition');
    expect(r).toMatchObject({ synced: 1, rowsAppended: 0 });
    const rows = sheets.rows('Requisition');
    expect(rows).toHaveLength(5);
    expect(rows[3]![5]).toBe(4);
    expect(rows[4]![13]).toBe('LINE REMOVED IN ERP');
    expect(rows.map((x) => x[0])).toEqual(['Sr. no', 7, 8, 9, 10]); // Sr. no kept
  });

  it('a failed write stays FAILED with its reason, is retried, and is then written exactly once', async () => {
    await query("UPDATE requisition_headers SET hod_name = 'Kunal R' WHERE id = $1", [reqId]);
    sheets.failNextWrite = 'The service is currently unavailable.'; // no HTTP status: a real failure, an attempt is used
    const [r] = await pass('Requisition');
    expect(r).toMatchObject({ failed: 1, synced: 0 });
    const failed = (await queue('Requisition')).filter((e) => e.status === 'FAILED');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.last_error).toMatch(/currently unavailable/);
    expect(new Date(failed[0]!.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    const retry = await request(app).post('/api/v1/google-sync/writeback/Requisition/retry-failed').set(auth());
    expect(retry.body.data.retried).toBe(1);
    const [r2] = await pass('Requisition');
    expect(r2).toMatchObject({ synced: 1, failed: 0, rowsAppended: 0 });
    expect(sheets.rows('Requisition')).toHaveLength(5);
    expect(sheets.rows('Requisition')[2]![12]).toBe('Kunal R');
  });

  it('never reports a write that does not read back as it was written', async () => {
    await query("UPDATE requisition_headers SET employee_name = 'Asha V' WHERE id = $1", [reqId]);
    sheets.corruptNextReadBack = 8; // User Name, the column this change writes
    const [r] = await pass('Requisition');
    expect(r).toMatchObject({ synced: 0, failed: 1 });
    const failed = (await queue('Requisition')).filter((e) => e.status === 'FAILED');
    expect(failed.at(-1)!.last_error).toMatch(/Read-back mismatch/);
    await query("UPDATE sheet_writeback_queue SET next_attempt_at = now() WHERE status = 'FAILED'");
    const [r2] = await pass('Requisition');
    expect(r2).toMatchObject({ synced: 1 });
  });

  it('keeps the rows of a deleted requisition and marks them', async () => {
    await query('DELETE FROM requisition_lines WHERE requisition_id = $1', [reqId]);
    await query('DELETE FROM requisition_headers WHERE id = $1', [reqId]);
    await pass('Requisition');
    const rows = sheets.rows('Requisition');
    expect(rows).toHaveLength(5);
    expect(rows.slice(2).map((x) => x[13])).toEqual(['DELETED IN ERP', 'DELETED IN ERP', 'DELETED IN ERP']);
  });
});

describe('safety', () => {
  it('never writes over rows of a different requisition that carries the same number', async () => {
    sheets.set('Requisition', [REQ_HEADER, [1, 46000, 'REQ-COLLIDE-1', 'OTHER-ITEM', 'Something else', 2, 'NOS', '', 'Someone Else', '', '', '', '', 'APPROVED', '', '', 0, '']]);
    const [h] = await query<{ id: string }>(
      `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, employee_name, status)
       VALUES ('REQ-COLLIDE-1', '2026-12-02', $1, 'Asha Verma', 'DRAFT') RETURNING id`, [adminId],
    );
    await query(
      `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, uom_id, requested_qty)
       VALUES ($1, 1, $2, 'WB-001', 'Washer', $3, 1)`, [h!.id, ids['WB-001'], ids.nos],
    );
    const [r] = await pass('Requisition');
    expect(r).toMatchObject({ synced: 0, failed: 1, cellsWritten: 0 });
    const e = (await queue('Requisition')).filter((x) => x.record_label === 'REQ-COLLIDE-1').at(-1)!;
    expect(e.status).toBe('FAILED');
    expect(e.last_error).toMatch(/NUMBER_COLLISION/);
    expect(sheets.rows('Requisition')).toHaveLength(2);
    expect(sheets.rows('Requisition')[1]![13]).toBe('APPROVED'); // the other requisition's row is untouched
    await query("UPDATE sheet_writeback_queue SET status = 'SYNCED' WHERE record_label = 'REQ-COLLIDE-1'");
  });

  it('a Google quota error is retried in 2 minutes without using up an attempt', async () => {
    sheets.set('Cost Center', [['Cost Center'], ['WB Cost Centre']]);
    await query("INSERT INTO lookups (category, code, name) VALUES ('COST_CENTRE', 'WB_QUOTA', 'WB Quota Centre')");
    sheets.failNextWrite = "Quota exceeded for quota metric 'Write requests' and limit 'Write requests per minute per user'";
    sheets.failStatus = 429;
    const [r] = await pass('Cost Center');
    expect(r).toMatchObject({ failed: 1 });
    const e = (await queue('Cost Center')).filter((x) => x.record_label === 'WB Quota Centre').at(-1)!;
    expect(e).toMatchObject({ status: 'FAILED', attempts: 0 });
    const mins = (new Date(e.next_attempt_at).getTime() - Date.now()) / 60_000;
    expect(mins).toBeGreaterThan(1.5);
    expect(mins).toBeLessThan(2.5);
    await query("UPDATE sheet_writeback_queue SET next_attempt_at = now() WHERE id = $1", [e.id]);
    const [r2] = await pass('Cost Center');
    expect(r2).toMatchObject({ synced: 1, rowsAppended: 1 });
    await query("DELETE FROM lookups WHERE code = 'WB_QUOTA'").catch(() => undefined);
  });
});

describe('switches', () => {
  it('writes nothing while Live Sync, the tab or its write-back is off, and writes once when switched on', async () => {
    sheets.set('Cost Center', [['Cost Center'], ['WB Cost Centre']]);
    await setLive(false);
    await query("INSERT INTO lookups (category, code, name) VALUES ('COST_CENTRE', 'WB_NEW', 'WB New Centre')");
    let [r] = await pass('Cost Center');
    expect(r!.skipped).toMatch(/Live Sync is OFF/);
    await setLive(true);
    await query("UPDATE google_sheet_mappings SET is_enabled = FALSE WHERE sheet_name = 'Cost Center'");
    [r] = await pass('Cost Center');
    expect(r!.skipped).toMatch(/Live Sync for the tab "Cost Center" is OFF/);
    await query("UPDATE google_sheet_mappings SET is_enabled = TRUE WHERE sheet_name = 'Cost Center'");
    const off = await request(app).patch('/api/v1/google-sync/writeback/Cost%20Center/toggle').set(auth());
    expect(off.body.data.writebackEnabled).toBe(false);
    [r] = await pass('Cost Center');
    expect(r!.skipped).toMatch(/Write-back to the tab "Cost Center" is OFF/);
    expect(sheets.rows('Cost Center')).toHaveLength(2);
    await request(app).patch('/api/v1/google-sync/writeback/Cost%20Center/toggle').set(auth());
    [r] = await pass('Cost Center');
    expect(r).toMatchObject({ synced: 1, rowsAppended: 1 });
    await query("INSERT INTO lookups (category, code, name) VALUES ('COST_CENTRE', 'WB_DUP', 'wb new centre ')").catch(() => undefined);
    await pass('Cost Center');
    expect(sheets.rows('Cost Center').map((x) => x[0])).toEqual(['Cost Center', 'WB Cost Centre', 'WB New Centre']);
    const status = await request(app).get('/api/v1/google-sync/writeback/status').set(auth());
    expect(status.status).toBe(200);
    expect(status.body.data.tabs.find((t: Json) => t.tab === 'Cost Center')).toMatchObject({ writebackEnabled: true, failed: 0 });
    expect(status.body.data.notWritten.map((t: Json) => t.tab)).toContain('Purchase Indent');

    // Requisition is ERP-owned: inbound Live Sync for the tab stays OFF, yet write-back still writes.
    await query("UPDATE google_sheet_mappings SET is_enabled = FALSE, writeback_enabled = TRUE WHERE sheet_name = 'Requisition'");
    sheets.set('Requisition', [REQ_HEADER]);
    await query("DELETE FROM sheet_writeback_queue WHERE tab = 'Requisition'");
    const [reqH] = await query<{ id: string }>(
      `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, employee_name, department_name, hod_name, status, cost_centre_id)
       VALUES ('REQ-ERP-OWNED-1', '2026-12-02', $1, 'Asha V', 'Production', 'Kunal', 'APPROVED', $2) RETURNING id`,
      [adminId, ids.cc],
    );
    await query(
      `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, main_group_name, uom_id, requested_qty)
       VALUES ($1, 1, $2, 'WB-001', 'Washer', 'Group A', $3, 3)`,
      [Number(reqH!.id), ids['WB-001'], ids.nos],
    );
    const [reqPass] = await pass('Requisition');
    expect(reqPass).toMatchObject({ synced: 1, rowsAppended: 1 });
    expect(sheets.rows('Requisition').map((x) => x[2])).toContain('REQ-ERP-OWNED-1');
    await query("UPDATE google_sheet_mappings SET is_enabled = TRUE WHERE sheet_name = 'Requisition'");
  });
});

describe('Item Master (shared with sheet editors)', () => {
  beforeAll(async () => {
    sheets.set('Item Master', [IM_HEADER, imRow('WB-001', 'Washer', 'R1', 2), imRow('WB-002', 'Bolt', 'R2', 3)]);
    await query("DELETE FROM sheet_writeback_queue WHERE tab = 'Item Master'");
  });

  it('writes only the field changed in the ERP; other sheet edits and formula cells are left alone', async () => {
    sheets.rows('Item Master')[1]![3] = 'Spec typed in the sheet'; // a sheet edit not yet imported
    await query("UPDATE items SET rack_id = 'R9', main_group_id = $2 WHERE id = $1", [ids['WB-001'], ids.groupB]);
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 1, rowsUpdated: 1, rowsAppended: 0, conflicts: 0 });
    expect(sheets.cell('Item Master', 'H2')).toBe('R9');
    expect(sheets.cell('Item Master', 'E2')).toBe('Group B');
    expect(sheets.cell('Item Master', 'D2')).toBe('Spec typed in the sheet');
    expect(String(sheets.tabs.get('Item Master')!.formulas[1]![11])).toMatch(/^=if\(A2=/);
  });

  it('records a conflict when the sheet also changed that field, and writes the ERP value', async () => {
    sheets.rows('Item Master')[2]![7] = 'SHEET-RACK';
    await query("UPDATE items SET rack_id = 'ERP-RACK' WHERE id = $1", [ids['WB-002']]);
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 1, conflicts: 1 });
    expect(sheets.cell('Item Master', 'H3')).toBe('ERP-RACK');
    const [e] = (await queue('Item Master')).slice(-1);
    expect(e!.conflicts).toEqual([{ field: 'rack_id', row: 3, sheet: 'SHEET-RACK', erpBefore: 'R2', erpNow: 'ERP-RACK' }]);
  });

  it('appends a new ERP item with the tab\'s per-row formulas, and writes leading-zero text as text', async () => {
    const [it] = await query<{ id: string }>(
      `INSERT INTO items (item_code, item_description, item_name, rack_id, hsn_code, uom_id, qc_required, gst_rate, created_by)
       VALUES ('WB-003', 'Gasket', 'Gasket', '0401', '0401', $1, TRUE, 5, $2) RETURNING id`, [ids.nos, adminId],
    );
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 1, rowsAppended: 1 });
    const row = sheets.rows('Item Master')[3]!;
    expect([row[0], row[1], row[7], row[8], row[12], row[18]]).toEqual(['WB-003', 'Gasket', '0401', '0401', 'Yes', 0.05]);
    expect(sheets.tabs.get('Item Master')!.formulas[3]![11]).toBe('=if(A4="","",VLOOKUP(A4,IMPORTRANGE("x","Sheet2!B2:g"),6,0))');
    expect(sheets.tabs.get('Item Master')!.formulas[3]![9]).toBe(''); // Live Stock (Qty) never written (only its spilled value shows)
    ids['WB-003'] = Number(it!.id);
  });

  it('the import leaves an item with an unwritten ERP change alone, and does not queue what it imports', async () => {
    await query("UPDATE items SET item_specification = 'ERP spec' WHERE id = $1", [ids['WB-002']]);
    const grid = sheets.rows('Item Master').map((r) => r.map((c) => (typeof c === 'string' && c.startsWith('computed:') ? '' : String(c ?? ''))));
    grid[1]![7] = 'SHEET-R'; // WB-001 changed in the sheet
    const res = await engine.runSync({
      trigger: 'MANUAL', sheets: ['Item Master'], reader: async (n) => (n === 'Item Master' ? grid : []),
      actor: { userId: adminId, employeeId: '10221', name: 'Test Admin' },
    });
    expect(res.sheets[0]!.rejected).toBe(0);
    const it2 = (await query<Json>('SELECT item_specification, rack_id FROM items WHERE id = $1', [ids['WB-002']]))[0]!;
    expect(it2.item_specification).toBe('ERP spec'); // not reverted by the stale sheet
    const it1 = (await query<Json>('SELECT rack_id FROM items WHERE id = $1', [ids['WB-001']]))[0]!;
    expect(it1.rack_id).toBe('SHEET-R'); // the sheet edit was imported
    const open = (await queue('Item Master')).filter((e) => e.status === 'PENDING');
    expect(open.map((e) => e.record_label)).toEqual(['WB-002']); // the import's change to WB-001 is not queued
    const skipped = await query<Json>("SELECT business_key FROM google_sync_errors WHERE error_code = 'ERP_CHANGE_NOT_YET_IN_SHEET'");
    expect(skipped.map((s) => s.business_key)).toContain('WB-002');
    await pass('Item Master');
    expect(sheets.cell('Item Master', 'D3')).toBe('ERP spec');
  });
});

describe('Supplier Master', () => {
  it('writes a changed supplier field into the supplier\'s row, found by Supplier Code', async () => {
    sheets.set('Supplier Master', [
      ['Supplier Name', 'Address', 'City', 'State', 'Country', 'Mobile No', 'Email ID', 'GST No', 'Payment Terms', 'Currancy', 'Supplier Code', 'Zip', 'Contact Person'],
      ['Acme Tools', 'Road 1', 'Pune', 'MH', 'India', '', '', '', '', '', 'SUP-9001', '', ''],
    ]);
    await query("SELECT set_config('zolex.business_import', 'on', false)");
    const [s] = await query<{ id: string }>("INSERT INTO suppliers (supplier_code, supplier_name, city) VALUES ('SUP-9001', 'Acme Tools', 'Pune') RETURNING id");
    await query("SELECT set_config('zolex.business_import', 'off', false)");
    await query("UPDATE suppliers SET email = 'sales@acme.example', mobile_no = '09876543210' WHERE id = $1", [s!.id]);
    const [r] = await pass('Supplier Master');
    expect(r).toMatchObject({ synced: 1, rowsUpdated: 1, rowsAppended: 0 });
    expect(sheets.cell('Supplier Master', 'G2')).toBe('sales@acme.example');
    expect(sheets.cell('Supplier Master', 'F2')).toBe('09876543210'); // leading zero kept
    expect(sheets.cell('Supplier Master', 'C2')).toBe('Pune');
  });
});

describe('review fixes (live-sheet safety)', () => {
  beforeAll(async () => {
    await query("UPDATE google_sheet_mappings SET is_enabled = TRUE, writeback_enabled = TRUE WHERE sheet_name IN ('Item Master', 'Supplier Master', 'Requisition')");
  });

  it('a record new to the ERP whose code already has a sheet row only fills that row\'s empty cells; values are never overwritten or blanked', async () => {
    sheets.set('Item Master', [IM_HEADER, imRow('WB-001', 'Washer', 'R1', 2), ['RV-001', 'Sheet name', '', '', 'Group A', '', 'NOS', 'SHEET-RACK', 7604]]);
    await query("DELETE FROM sheet_writeback_queue WHERE tab = 'Item Master'");
    await query(
      `INSERT INTO items (item_code, item_description, item_name, rack_id, item_specification, uom_id, created_by)
       VALUES ('RV-001', 'ERP description', 'ERP name', 'ERP-RACK', 'ERP spec', $1, $2)`, [ids.nos, adminId],
    );
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 1, rowsAppended: 0 });
    const row = sheets.rows('Item Master')[2]!;
    expect(row[1]).toBe('Sheet name');   // a value is never overwritten
    expect(row[7]).toBe('SHEET-RACK');
    expect(row[2]).toBe('ERP description'); // empty cells are filled
    expect(row[3]).toBe('ERP spec');
    expect(row[4]).toBe('Group A');      // the ERP has no group for it: never blanked
    const e = (await queue('Item Master')).at(-1)!;
    expect(e.conflicts.map((c: Json) => c.field).sort()).toEqual(['item_name', 'rack_id']);
    expect(sheets.rows('Item Master')).toHaveLength(3);
  });

  it('a field change for a row that is not in the tab fails for good instead of re-adding the row', async () => {
    await query("SELECT set_config('zolex.business_import', 'on', false)");
    const [it] = await query<{ id: string }>("INSERT INTO items (item_code, item_description) VALUES ('RV-GONE', 'Removed from the sheet') RETURNING id");
    await query("SELECT set_config('zolex.business_import', 'off', false)");
    await query("UPDATE items SET item_specification = 'changed' WHERE id = $1", [it!.id]);
    const before = sheets.rows('Item Master').length;
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ failed: 1, rowsAppended: 0 });
    const e = (await queue('Item Master')).at(-1)!;
    expect(e.status).toBe('FAILED');
    expect(e.last_error).toMatch(/ROW_NOT_FOUND/);
    expect(e.attempts).toBeGreaterThanOrEqual(8); // not retried automatically
    expect(sheets.rows('Item Master')).toHaveLength(before);
  });

  it('writes nothing when rows move between the read and the write, and retries', async () => {
    sheets.set('Item Master', [IM_HEADER, imRow('WB-001', 'Washer', 'R1', 2), imRow('WB-002', 'Bolt', 'R2', 3)]);
    await query("UPDATE items SET item_specification = 'moved-test' WHERE id = $1", [ids['WB-002']]);
    sheets.onReadTab = (n) => {
      if (n === 2) { // a person inserts a row at the top while the pass runs
        const t = sheets.tabs.get('Item Master')!;
        t.values.splice(1, 0, ['NEW-TOP', 'Inserted']); t.formulas.splice(1, 0, ['NEW-TOP', 'Inserted']);
      }
    };
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 0, failed: 1, cellsWritten: 0 });
    expect(r!.error).toMatch(/TAB_CHANGED/);
    expect(sheets.rows('Item Master').map((x) => x[3] ?? '')).toEqual(['Item Specification', '', '', '']); // nothing written anywhere
    const e = (await queue('Item Master')).at(-1)!;
    expect(e).toMatchObject({ status: 'FAILED', attempts: 0 }); // transient
    sheets.onReadTab = null;
    await query("UPDATE sheet_writeback_queue SET next_attempt_at = now() WHERE id = $1", [e.id]);
    const [r2] = await pass('Item Master');
    expect(r2).toMatchObject({ synced: 1 });
    expect(sheets.rows('Item Master')[3]![3]).toBe('moved-test'); // WB-002, now on row 4
  });

  it('puts a new row after the last row with anything in it (a row without a code is never taken)', async () => {
    sheets.set('Supplier Master', [
      ['Supplier Name', 'Address', 'City', 'State', 'Country', 'Mobile No', 'Email ID', 'GST No', 'Payment Terms', 'Currancy', 'Supplier Code', 'Zip', 'Contact Person'],
      ['Coded Supplier', '', 'Pune', '', '', '', '', '', '', '', 'SUP-1', '', ''],
      ['Typed by a person (no code yet)', 'Some road', 'Surat', '', '', '', '', '', '', '', '', '', ''],
    ]);
    await query("INSERT INTO suppliers (supplier_code, supplier_name, city, created_by) VALUES ('SUP-NEW-1', 'Brand New Supplier', 'Nashik', $1)", [adminId]);
    const [r] = await pass('Supplier Master');
    expect(r).toMatchObject({ synced: 1, rowsAppended: 1 });
    const rows = sheets.rows('Supplier Master');
    expect(rows[2]![0]).toBe('Typed by a person (no code yet)');
    expect(rows[3]![0]).toBe('Brand New Supplier');
    expect(rows[3]![10]).toBe('SUP-NEW-1');
  });

  it('two passes started together on a tab run one after the other (no row written twice)', async () => {
    sheets.set('Cost Center', [['Cost Center'], ['WB Cost Centre']]);
    await query("INSERT INTO lookups (category, code, name) VALUES ('COST_CENTRE', 'WB_PAR_1', 'Parallel One')");
    const [a, b] = await Promise.all([pass('Cost Center'), pass('Cost Center')]);
    expect(a![0]!.synced + b![0]!.synced).toBe(1);
    await query("INSERT INTO lookups (category, code, name) VALUES ('COST_CENTRE', 'WB_PAR_2', 'Parallel Two')");
    await Promise.all([pass('Cost Center'), pass('Cost Center')]);
    expect(sheets.rows('Cost Center').map((x) => x[0])).toEqual(['Cost Center', 'WB Cost Centre', 'Parallel One', 'Parallel Two']);
  });

  it('a new row repeats the per-row formula of a column instead of writing a value over it', async () => {
    sheets.set('Item Master', [IM_HEADER, imRow('WB-001', 'Washer', 'R1', 2)]);
    sheets.tabs.get('Item Master')!.formulas[1]![18] = '=IFERROR(VLOOKUP(I2,HSN!A:B,2,0),"")'; // GST% is a lookup here
    await query(
      `INSERT INTO items (item_code, item_description, uom_id, gst_rate, item_specification, created_by)
       VALUES ('RV-F1', 'Formula test', $1, 18, '12%', $2)`, [ids.nos, adminId],
    );
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 1, rowsAppended: 1 });
    const f = sheets.tabs.get('Item Master')!.formulas[2]!;
    expect(f[18]).toBe('=IFERROR(VLOOKUP(I3,HSN!A:B,2,0),"")');
    expect(f[11]).toBe('=if(A3="","",VLOOKUP(A3,IMPORTRANGE("x","Sheet2!B2:g"),6,0))');
    expect(sheets.rows('Item Master')[2]![3]).toBe('12%'); // text that looks like a percentage stays text
  });

  it('a failure whose message merely contains 429 uses up an attempt (only the HTTP status makes it transient)', async () => {
    sheets.set('Cost Center', [['Cost Center'], ['WB Cost Centre']]);
    await query("INSERT INTO lookups (category, code, name) VALUES ('COST_CENTRE', 'WB_429', 'Rack 429 Centre')");
    sheets.failNextWrite = 'Invalid value at row 429';
    await pass('Cost Center');
    const e = (await queue('Cost Center')).filter((x) => x.record_label === 'Rack 429 Centre').at(-1)!;
    expect(e).toMatchObject({ status: 'FAILED', attempts: 1 });
  });

  it('with write-back OFF the import is not held back: the sheet value is imported as before', async () => {
    await query("UPDATE google_sheet_mappings SET writeback_enabled = FALSE WHERE sheet_name = 'Item Master'");
    await query("UPDATE items SET item_specification = 'ERP edit while OFF' WHERE id = $1", [ids['WB-001']]);
    const grid: string[][] = [IM_HEADER.map(String), ['WB-001', 'Washer', '', 'Sheet spec', 'Group A', '', 'NOS', 'R1', '8536', '', '', '', 'No', '', '', '', '', '', '0.18', '']];
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Item Master'], reader: async (n) => (n === 'Item Master' ? grid : []),
      actor: { userId: adminId, employeeId: '10221', name: 'Test Admin' } });
    const it = (await query<Json>('SELECT item_specification FROM items WHERE id = $1', [ids['WB-001']]))[0]!;
    expect(it.item_specification).toBe('Sheet spec');
    await query("UPDATE google_sheet_mappings SET writeback_enabled = TRUE WHERE sheet_name = 'Item Master'");
  });
});

describe('re-review fixes', () => {
  it('a renamed cost centre is written without a false "rows moved" alarm', async () => {
    sheets.set('Cost Center', [['Cost Center'], ['WB Cost Centre'], ['Old Name Centre']]);
    await query("UPDATE google_sheet_mappings SET writeback_enabled = TRUE, is_enabled = TRUE WHERE sheet_name = 'Cost Center'");
    await query("SELECT set_config('zolex.business_import', 'on', false)");
    const [l] = await query<{ id: string }>("INSERT INTO lookups (category, code, name) VALUES ('COST_CENTRE', 'WB_REN', 'Old Name Centre') RETURNING id");
    await query("SELECT set_config('zolex.business_import', 'off', false)");
    await query("UPDATE lookups SET name = 'New Name Centre' WHERE id = $1", [l!.id]);
    const [r] = await pass('Cost Center');
    expect(r).toMatchObject({ synced: 1, failed: 0 });
    expect(r!.alarm).toBeUndefined();
    expect(sheets.rows('Cost Center').map((x) => x[0])).toEqual(['Cost Center', 'WB Cost Centre', 'New Name Centre']);
    const m = await query<Json>("SELECT writeback_enabled FROM google_sheet_mappings WHERE sheet_name = 'Cost Center'");
    expect(m[0]!.writeback_enabled).toBe(true);
  });

  it('an item code renamed in the ERP is written into the item\'s row (no alarm, no duplicate)', async () => {
    sheets.set('Item Master', [IM_HEADER, imRow('WB-001', 'Washer', 'R1', 2), imRow('WB-002', 'Bolt', 'R2', 3)]);
    await query("UPDATE google_sheet_mappings SET writeback_enabled = TRUE, is_enabled = TRUE WHERE sheet_name = 'Item Master'");
    await query("UPDATE sheet_writeback_queue SET status = 'SYNCED' WHERE tab = 'Item Master' AND status <> 'SYNCED'");
    await query("UPDATE items SET item_code = 'WB-002X' WHERE id = $1", [ids['WB-002']]);
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 1, failed: 0, rowsAppended: 0 });
    expect(r!.alarm).toBeUndefined();
    expect(sheets.rows('Item Master').map((x) => x[0])).toEqual(['Item Code', 'WB-001', 'WB-002X']);
    await query("UPDATE items SET item_code = 'WB-002' WHERE id = $1", [ids['WB-002']]);
    await pass('Item Master');
  });

  it('one formula a person typed into the last row is not copied into new rows', async () => {
    sheets.set('Item Master', [IM_HEADER, imRow('WB-001', 'Washer', 'R1', 2), imRow('WB-002', 'Bolt', 'R2', 3)]);
    sheets.tabs.get('Item Master')!.formulas[2]![16] = '=P3*2'; // Max on the last row only
    await query(
      `INSERT INTO items (item_code, item_description, uom_id, max_stock, created_by) VALUES ('RV-F2', 'Typed formula test', $1, 40, $2)`,
      [ids.nos, adminId],
    );
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 1, rowsAppended: 1 });
    expect(sheets.rows('Item Master')[3]![16]).toBe(40); // the ERP value, not the copied formula
    expect(sheets.tabs.get('Item Master')!.formulas[3]![11]).toBe('=if(A4="","",VLOOKUP(A4,IMPORTRANGE("x","Sheet2!B2:g"),6,0))');
  });

  it('a row inserted above while new rows are being written is detected and stops the tab', async () => {
    sheets.set('Requisition', [REQ_HEADER, [1, 46000, 'REQ-OLD-1', 'X', 'Old row', 1, 'NOS', '', 'Someone', '', '', '', '', 'APPROVED', '', '', 0, '']]);
    await query("UPDATE google_sheet_mappings SET writeback_enabled = TRUE, is_enabled = TRUE WHERE sheet_name = 'Requisition'");
    const [h] = await query<{ id: string }>(
      `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, employee_name, status)
       VALUES ('REQ-INS-1', '2026-12-03', $1, 'Asha Verma', 'DRAFT') RETURNING id`, [adminId],
    );
    await query(
      `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, uom_id, requested_qty)
       VALUES ($1, 1, $2, 'WB-001', 'Washer', $3, 1)`, [h!.id, ids['WB-001'], ids.nos],
    );
    sheets.onNextWrite = () => { // a person inserts a row at the top during the write
      const t = sheets.tabs.get('Requisition')!;
      t.values.splice(1, 0, [0, 46001, 'REQ-HUMAN', 'Y', 'Inserted by a person']);
      t.formulas.splice(1, 0, [0, 46001, 'REQ-HUMAN', 'Y', 'Inserted by a person']);
    };
    const [r] = await pass('Requisition');
    expect(r).toMatchObject({ synced: 0, failed: 1 });
    expect(r!.alarm).toMatch(/ROW_SHIFTED/);
    const m = await query<Json>("SELECT writeback_enabled FROM google_sheet_mappings WHERE sheet_name = 'Requisition'");
    expect(m[0]!.writeback_enabled).toBe(false);
    await query("UPDATE google_sheet_mappings SET writeback_enabled = TRUE WHERE sheet_name = 'Requisition'");
  });
});

describe('formulas pre-filled below the data (as on the live Item Master)', () => {
  it('a new item goes into the first row after the data, keeping the pre-filled formulas there', async () => {
    sheets.set('Item Master', [IM_HEADER, imRow('WB-001', 'Washer', 'R1', 2), imRow('WB-002', 'Bolt', 'R2', 3)]);
    const t = sheets.tabs.get('Item Master')!;
    for (let r = 4; r <= 8; r += 1) { // =if(A4="","",...) pre-filled, showing nothing
      const v: Cell[] = []; const f: Cell[] = [];
      v[11] = ''; f[11] = `=if(A${r}="","",VLOOKUP(A${r},IMPORTRANGE("x","Sheet2!B2:g"),6,0))`;
      t.values.push(v); t.formulas.push(f);
    }
    await query("UPDATE google_sheet_mappings SET writeback_enabled = TRUE, is_enabled = TRUE WHERE sheet_name = 'Item Master'");
    await query(
      `INSERT INTO items (item_code, item_description, uom_id, created_by) VALUES ('RV-PF1', 'Prefill test', $1, $2)`, [ids.nos, adminId],
    );
    const [r] = await pass('Item Master');
    expect(r).toMatchObject({ synced: 1, failed: 0, rowsAppended: 1 });
    expect(r!.alarm).toBeUndefined();
    expect(sheets.rows('Item Master')[3]![0]).toBe('RV-PF1'); // row 4, not after the pre-filled block
    expect(t.formulas[3]![11]).toBe('=if(A4="","",VLOOKUP(A4,IMPORTRANGE("x","Sheet2!B2:g"),6,0))'); // kept as it was
    const m = await query<Json>("SELECT writeback_enabled FROM google_sheet_mappings WHERE sheet_name = 'Item Master'");
    expect(m[0]!.writeback_enabled).toBe(true);
  });
});
