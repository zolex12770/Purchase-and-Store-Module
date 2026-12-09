/**
 * Inventory Database spreadsheet — the export engine against the real test database with a
 * FAKE Sheets API (no network): adoption of a new spreadsheet (empty 'Sheet1' removed, a
 * foreign tab refused), the first full export, read-back verification, an incremental run
 * writing only what changed, and a reversed movement removed from its tab.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
const KEY_FILE = path.join(os.tmpdir(), `zolex-test-invdb-key-${process.pid}.json`);
fs.writeFileSync(KEY_FILE, '{}');
process.env.GOOGLE_INV_DB_SPREADSHEET_ID = 'TEST_INV_DB_SPREADSHEET_000001';
process.env.GOOGLE_INV_DB_SYNC_ENABLED = 'true';
process.env.GOOGLE_INV_DB_KEY_FILE = KEY_FILE;
delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE;

/* ── Fake Sheets API ────────────────────────────────────────────────────────── */

type V = string | number;
interface FakeTab { sheetId: number; title: string; index: number; rowCount: number; columnCount: number; cells: Map<string, V> }

const colIdx = (l: string) => { let n = 0; for (const ch of l) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };

function parseRange(range: string): { title: string; r0: number; c0: number; r1: number | null; c1: number } {
  const bang = range.lastIndexOf('!');
  const rawTitle = range.slice(0, bang);
  const title = rawTitle.startsWith("'") ? rawTitle.slice(1, -1).replace(/''/g, "'") : rawTitle;
  const m = /^([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?$/.exec(range.slice(bang + 1))!;
  return { title, c0: colIdx(m[1]!), r0: m[2] ? Number(m[2]) - 1 : 0, c1: colIdx(m[3] ?? m[1]!), r1: m[4] ? Number(m[4]) - 1 : (m[3] ? null : (m[2] ? Number(m[2]) - 1 : null)) };
}

class FakeSheets {
  tabs = new Map<string, FakeTab>();
  nextId = 100;
  calls = { get: 0, batchUpdate: 0, valuesUpdate: 0, clear: 0, batchGet: 0 };
  /** Set to make every read (values.batchGet) fail with this status, as the shared quota does. */
  failReads: number | null = null;
  constructor(withDefault = true) { if (withDefault) this.addTab('Sheet1', 0); }
  addTab(title: string, index: number): FakeTab {
    const t = { sheetId: this.nextId++, title, index, rowCount: 1000, columnCount: 26, cells: new Map<string, V>() };
    this.tabs.set(title, t);
    return t;
  }
  tab(title: string): FakeTab { const t = this.tabs.get(title); if (!t) throw Object.assign(new Error(`Unable to parse range: ${title}`), { code: 400 }); return t; }
  byId(id: number): FakeTab { return [...this.tabs.values()].find((t) => t.sheetId === id)!; }
  set(t: FakeTab, r: number, c: number, v: V | null | undefined) { if (v === null || v === undefined) return; if (v === '') t.cells.delete(`${r},${c}`); else t.cells.set(`${r},${c}`, v); }
  get(t: FakeTab, r: number, c: number): V | undefined { return t.cells.get(`${r},${c}`); }
  /** Rows r0..(r1) of columns c0..c1 as the API returns them (trailing blanks trimmed). */
  rows(t: FakeTab, r0: number, r1: number | null, c0: number, c1: number): V[][] {
    let last = r1 ?? -1;
    if (r1 === null) for (const k of t.cells.keys()) { const [r, c] = k.split(',').map(Number) as [number, number]; if (c >= c0 && c <= c1) last = Math.max(last, r); }
    const out: V[][] = [];
    for (let r = r0; r <= last; r += 1) {
      const row: V[] = [];
      for (let c = c0; c <= c1; c += 1) row.push(this.get(t, r, c) ?? '');
      while (row.length && row[row.length - 1] === '') row.pop();
      out.push(row);
    }
    while (out.length && out[out.length - 1]!.length === 0) out.pop();
    return out;
  }
  api() {
    const self = this;
    return {
      spreadsheets: {
        get: async () => {
          self.calls.get += 1;
          return { data: { properties: { title: 'Fake' }, sheets: [...self.tabs.values()].map((t) => ({ properties: { sheetId: t.sheetId, title: t.title, index: t.index, gridProperties: { rowCount: t.rowCount, columnCount: t.columnCount } }, protectedRanges: [] })) } };
        },
        batchUpdate: async ({ requestBody }: { requestBody: { requests: any[] } }) => {
          self.calls.batchUpdate += 1;
          const replies: unknown[] = [];
          for (const req of requestBody.requests) {
            if (req.addSheet) {
              const p = req.addSheet.properties;
              const t = self.addTab(p.title, p.index);
              t.rowCount = p.gridProperties.rowCount; t.columnCount = p.gridProperties.columnCount;
              replies.push({ addSheet: { properties: { sheetId: t.sheetId, title: t.title, index: t.index, gridProperties: { rowCount: t.rowCount, columnCount: t.columnCount } } } });
              continue;
            }
            if (req.deleteSheet) { const t = self.byId(req.deleteSheet.sheetId); self.tabs.delete(t.title); }
            else if (req.appendDimension) { const t = self.byId(req.appendDimension.sheetId); if (req.appendDimension.dimension === 'ROWS') t.rowCount += req.appendDimension.length; else t.columnCount += req.appendDimension.length; }
            else if (req.deleteDimension) {
              const { sheetId, startIndex, endIndex } = req.deleteDimension.range;
              const t = self.byId(sheetId); const n = endIndex - startIndex; const next = new Map<string, V>();
              for (const [k, v] of t.cells) { const [r, c] = k.split(',').map(Number) as [number, number]; if (r < startIndex) next.set(k, v); else if (r >= endIndex) next.set(`${r - n},${c}`, v); }
              t.cells = next; t.rowCount -= n;
            } else if (req.updateCells) {
              const t = self.byId(req.updateCells.start.sheetId);
              req.updateCells.rows.forEach((row: any, i: number) => (row.values ?? []).forEach((cell: any, j: number) => {
                const u = cell.userEnteredValue; if (!u) return;
                self.set(t, req.updateCells.start.rowIndex + i, (req.updateCells.start.columnIndex ?? 0) + j, u.stringValue ?? u.formulaValue ?? u.numberValue ?? '');
              }));
            }
            replies.push({});
          }
          return { data: { replies } };
        },
        values: {
          batchUpdate: async ({ requestBody }: { requestBody: { valueInputOption: string; data: { range: string; values: (V | null)[][] }[] } }) => {
            self.calls.valuesUpdate += 1;
            expect(requestBody.valueInputOption).toBe('RAW');
            for (const d of requestBody.data) {
              const r = parseRange(d.range); const t = self.tab(r.title);
              d.values.forEach((row, i) => row.forEach((v, j) => self.set(t, r.r0 + i, r.c0 + j, v)));
            }
            return { data: {} };
          },
          batchClear: async ({ requestBody }: { requestBody: { ranges: string[] } }) => {
            self.calls.clear += 1;
            for (const range of requestBody.ranges) {
              const r = parseRange(range); const t = self.tab(r.title);
              for (const k of [...t.cells.keys()]) { const [row, c] = k.split(',').map(Number) as [number, number]; if (row >= r.r0 && (r.r1 === null || row <= r.r1) && c >= r.c0 && c <= r.c1) t.cells.delete(k); }
            }
            return { data: {} };
          },
          batchGet: async ({ ranges }: { ranges: string[] }) => {
            self.calls.batchGet += 1;
            if (self.failReads !== null) throw Object.assign(new Error("Quota exceeded for quota metric 'Read requests'"), { code: self.failReads });
            return { data: { valueRanges: ranges.map((range) => { const r = parseRange(range); const t = self.tab(r.title); return { values: self.rows(t, r.r0, r.r1, r.c0, r.c1) }; }) } };
          },
        },
      },
    };
  }
}

/* ── Fixtures ───────────────────────────────────────────────────────────────── */

let db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
let closeDb: (() => Promise<void>) | undefined;
let engine: typeof import('../modules/inventory-db/engine.js');
let client: typeof import('../modules/inventory-db/client.js');
let layout: typeof import('../modules/inventory-db/layout.js');
let fake: FakeSheets;
const sql = async (q: string, p: unknown[] = []) => (await db.query(q, p)).rows;

const GRN_TAB = 'GRN Register (Store Inward Entry)';
const ISS_TAB = 'Issue Register (Store Outward Entry)';

async function txn(no: string, code: string, type: string, dir: 'IN' | 'OUT', qty: number, tab: string, row: number, date: string, notes: string | null = null) {
  await sql(
    `INSERT INTO inventory_transactions (txn_no, category, item_code, txn_type, direction, quantity, uom, balance_qty_after,
       reference_doc_no, source_tab, source_row_index, status, txn_date, origin, created_by_name, notes, rate, amount)
     VALUES ($1, 'GENERAL', $2, $3, $4, $5, 'Nos', 0, $6, $7, $8, 'POSTED', $9, 'SHEET', 'Google Sheet Sync', $10, 2, $11)`,
    [no, code, type, dir, qty, `DOC-${no}`, tab, row, date, notes, qty * 2],
  );
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  ensureStorageDirs();
  db = await getDatabase() as never;
  closeDb = closeDatabase;
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  engine = await import('../modules/inventory-db/engine.js');
  client = await import('../modules/inventory-db/client.js');
  layout = await import('../modules/inventory-db/layout.js');

  await sql(
    `INSERT INTO inventory_items (item_code, item_description, category, opening_stock_qty, live_stock_qty, unit_price, source_tab, source_row_index, main_group, primary_uom)
     VALUES ('GEN-A', 'Bolt M8', 'GENERAL', 10, 15, 2, 'General Item Live Stock', 8, 'Hardware', 'Nos'),
            ('GEN-B', 'Washer', 'GENERAL', 0, 4, 1, 'General Item Live Stock', 9, 'Hardware', 'Nos')`,
  );
  await txn('GS-GEN-GRN-1', 'GEN-A', 'GRN_INWARD', 'IN', 8, GRN_TAB, 8, '2026-04-03', 'Supplier: ACME | PO: PO-7 | Bolt M8 zinc');
  await txn('GS-GEN-ISS-1', 'GEN-A', 'STORE_ISSUE', 'OUT', 3, ISS_TAB, 7, '2026-05-02', 'Type: Issue | Bolt M8 zinc');
  await txn('GS-GEN-GRN-2', 'GEN-B', 'GRN_INWARD', 'IN', 4, GRN_TAB, 9, '2026-05-10');
}, 300_000);

afterAll(async () => {
  client?.__setClientForTests(null);
  await closeDb?.();
  fs.rmSync(KEY_FILE, { force: true });
});

const keysOn = (title: string) => {
  const spec = layout.TABS.find((t) => t.title === title)!;
  const t = fake.tab(title);
  return fake.rows(t, spec.headerRows, null, layout.keyCol(spec), layout.keyCol(spec)).map((r) => String(r[0] ?? ''));
};

describe('inventory database export (fake Sheets)', () => {
  it('refuses a spreadsheet holding a tab the ERP did not create, writing nothing', async () => {
    fake = new FakeSheets();
    const foreign = fake.addTab('Customer list', 1);
    fake.set(foreign, 0, 0, 'Somebody\'s data');
    client.__setClientForTests(fake.api());
    await expect(engine.runExport({})).rejects.toThrow(/did not create/);
    expect(fake.calls.batchUpdate + fake.calls.valuesUpdate + fake.calls.clear).toBe(0);
    expect(fake.tabs.size).toBe(2);
  });

  it('adopts a new spreadsheet: creates the tabs in workbook format, removes the empty Sheet1, writes and verifies every row', async () => {
    fake = new FakeSheets();
    client.__setClientForTests(fake.api());
    const r = await engine.runExport({});
    expect(r.status).toBe('SUCCESS');
    expect(r.full).toBe(true);
    expect(r.removedDefaultTab).toBe(true);
    expect(fake.tabs.has('Sheet1')).toBe(false);
    expect([...fake.tabs.keys()].sort()).toEqual(layout.TABS.map((t) => t.title).sort());
    // Header block from the captured template: the last header row of 'GRN Register' names Item Code in J.
    const grn = fake.tab(GRN_TAB);
    expect(fake.get(grn, 6, layout.keyCol(layout.TAB_BY_KEY.get('GENERAL.GRN')!))).toBe(layout.KEY_HEADER);
    expect(keysOn(GRN_TAB)).toEqual(['GS-GEN-GRN-1', 'GS-GEN-GRN-2']);
    expect(keysOn(ISS_TAB)).toEqual(['GS-GEN-ISS-1']);
    // Row 8 (first data row): Sr No 1, Month, docNo, date serial, supplier, item, qty.
    expect(fake.get(grn, 7, 1)).toBe(1);
    expect(fake.get(grn, 7, 2)).toBe('Apr-26');
    expect(fake.get(grn, 7, 9)).toBe('GEN-A');
    expect(fake.get(grn, 7, 18)).toBe(8);
    expect(fake.get(grn, 7, 6)).toBe('ACME');
    // Stock tab: closing (H) = the ERP live stock, April in/out from the registers.
    const stock = fake.tab('General Item Live Stock');
    expect(keysOn('General Item Live Stock').length).toBe(2);
    expect(fake.get(stock, 7, 1)).toBe('GEN-A');
    expect(fake.get(stock, 7, 7)).toBe(15);
    expect(fake.get(stock, 7, 9)).toBe(8); // J = April inward qty
    // Every tab read back cell by cell.
    expect(r.verify.length).toBe(layout.TABS.length - 1);
    for (const v of r.verify) expect(v.mismatchedRows + v.missingKeys + v.unexpectedKeys, v.key).toBe(0);
    for (const t of r.tabs) expect(t.readBack, t.key).toBe('OK');
  });

  it('writes only what changed: a new sheet movement is appended once, other categories are not touched', async () => {
    await txn('GS-GEN-GRN-3', 'GEN-B', 'GRN_INWARD', 'IN', 1, GRN_TAB, 10, '2026-06-01');
    await sql(`UPDATE inventory_items SET live_stock_qty = 5, updated_at = now() WHERE item_code = 'GEN-B'`);
    const before = { ...fake.calls };
    const r = await engine.runExport({});
    expect(r.status).toBe('SUCCESS');
    expect(r.full).toBe(false);
    const grn = r.tabs.find((t) => t.key === 'GENERAL.GRN')!;
    expect([grn.appended, grn.updated, grn.deleted]).toEqual([1, 0, 0]);
    const stock = r.tabs.find((t) => t.key === 'GENERAL.STOCK')!;
    expect([stock.appended, stock.updated, stock.deleted]).toEqual([0, 1, 0]);
    expect(r.tabs.filter((t) => t.key.startsWith('RM.') || t.key.startsWith('FG.'))).toEqual([]);
    expect(keysOn(GRN_TAB)).toEqual(['GS-GEN-GRN-1', 'GS-GEN-GRN-2', 'GS-GEN-GRN-3']);
    expect(fake.calls.clear).toBe(before.clear); // no tab cleared
    // Running again with nothing changed writes nothing.
    const again = await engine.runExport({});
    expect(again.tabs.length).toBe(0);
    expect(again.apiCalls.writes).toBe(0);
  });

  it('removes a reversed movement from its tab and renumbers the rows below', async () => {
    await sql(`UPDATE inventory_transactions SET status = 'REVERSED', reversed_at = now() WHERE txn_no = 'GS-GEN-GRN-1'`);
    const r = await engine.runExport({});
    const grn = r.tabs.find((t) => t.key === 'GENERAL.GRN')!;
    expect(grn.deleted).toBe(1);
    expect(grn.readBack).toBe('OK');
    expect(keysOn(GRN_TAB)).toEqual(['GS-GEN-GRN-2', 'GS-GEN-GRN-3']);
    const tab = fake.tab(GRN_TAB);
    expect([fake.get(tab, 7, 1), fake.get(tab, 8, 1)]).toEqual([1, 2]);
    expect(fake.get(tab, 9, 1)).toBeUndefined();
  });

  it('flags workbook anomalies on the reconciliation tab instead of hiding them', async () => {
    await sql(`UPDATE inventory_items SET sheet_row_count = 2, updated_at = now() WHERE item_code = 'GEN-B'`);
    await sql(`UPDATE inventory_items SET live_stock_qty = 99, updated_at = now() WHERE item_code = 'GEN-A'`);
    const r = await engine.runExport({});
    expect(r.status).toBe('SUCCESS');
    const recon = fake.tab('Stock Reconciliation');
    const rows = fake.rows(recon, 1, null, 0, 14);
    const dup = rows.find((x) => String(x[14] ?? '').startsWith('DUP-'));
    expect(dup?.[1]).toBe('GEN-B');
    expect(String(dup?.[13])).toMatch(/on 2 rows of 'General Item Live Stock'/);
    // GEN-A: opening 10 + GRN 8 (reversed above, not counted) − issue 3 = 7 against a live stock of 99.
    const rule = rows.find((x) => String(x[14] ?? '').startsWith('RULE-'));
    expect(rule?.[1]).toBe('GEN-A');
    expect(String(rule?.[13])).toMatch(/live stock \(99\) is not opening \+ inward − outward \+ adjustments of its register rows \(7\)/);
    await sql(`UPDATE inventory_items SET live_stock_qty = 15, updated_at = now() WHERE item_code = 'GEN-A'`);
  });

  it('a quota error while verifying a full export retries only the verification, not the export', async () => {
    fake.failReads = 429;
    await expect(engine.runExport({ full: true })).rejects.toThrow(/quota/i);
    const [st] = await sql(`SELECT full_export_requested_at, last_full_export_at, deep_verify_requested_at FROM inventory_db_state WHERE id = 1`);
    expect(st.full_export_requested_at).toBeNull();
    expect(st.last_full_export_at).not.toBeNull();
    expect(st.deep_verify_requested_at).not.toBeNull();
    const [f] = await sql(`SELECT operation FROM inventory_db_failures WHERE resolved_at IS NULL`);
    expect(f.operation).toBe('QUOTA');
    fake.failReads = null;
    const clears = fake.calls.clear;
    const r = await engine.runExport({});
    expect(r.status).toBe('SUCCESS');
    expect(r.full).toBe(false);
    expect(fake.calls.clear).toBe(clears);
    for (const t of r.tabs) expect(t.appended + t.updated + t.deleted, t.key).toBe(0);
    expect(r.verify.length).toBe(layout.TABS.length - 1);
    for (const v of r.verify) expect(v.mismatchedRows + v.missingKeys + v.unexpectedKeys, v.key).toBe(0);
    const [after] = await sql(`SELECT deep_verify_requested_at, last_verified_at FROM inventory_db_state WHERE id = 1`);
    expect(after.deep_verify_requested_at).toBeNull();
    expect(after.last_verified_at).not.toBeNull();
  });

  it('reports its state for the admin screen', async () => {
    const s = await engine.exportStatus() as Record<string, any>;
    expect(s.configured).toBe(true);
    expect(s.adopted).toBe(true);
    const grn = (s.tabs as any[]).find((t) => t.key === 'GENERAL.GRN');
    expect(grn.erp_rows).toBe(2);
    expect(grn.sheet_rows).toBe(2);
    expect(s.failures).toEqual([]);
  });
});
