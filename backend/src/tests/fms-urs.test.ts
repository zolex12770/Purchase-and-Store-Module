/**
 * Migration 148: Purchase FMS columns L "URS Form Link" and M "URS Form (Purchase Status)" for the rows of
 * ERP indent lines that have a URS. The in-memory spreadsheet is the one of fms-writeback.test.ts (FORMULA
 * reads that trim trailing empty rows, USER_ENTERED writes: a leading apostrophe stores text), with the
 * tab laid out as on 5-Dec-2026: K and N..S hold per-row formulas, and the purchase team types "Approved"
 * into M itself.
 *
 *   - only the row of a line with a URS gets L (the URS's ERP link) and M ('Pending Approval' /
 *     'Approved'), read back like every other written cell; K, N..S and the other rows are untouched;
 *   - approving the line re-queues the indent and turns M into 'Approved';
 *   - a value typed in L/M is never overwritten (the job notes it) nor ever taken for the ERP's;
 *   - a URS deleted: L/M cleared only while they still hold the ERP's values; a removed line takes them
 *     with its other cells; a rejected line and a cancelled indent keep them (their rows are marked);
 *   - a row with L or M filled is never a free row, and a value typed there between the ERP's read and
 *     write keeps the line for the next pass;
 *   - a sheet-owned indent (created_by NULL) is never written; the dry run shows L/M; the FMS status
 *     column may not be K, L or M;
 *   - owner 8-Dec-2026, the URS applies to the Maintenance department only (urs/department.ts): the indents
 *     here are Maintenance's; a line of another department gets no L/M even with a URS, and the L/M the ERP
 *     wrote for a line before it left Maintenance stay as they are (neither updated nor cleared).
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
const FMS_ID = 'fake-fms-spreadsheet-urs-0001';
const GRN_ID = 'fake-store-grn-spreadsheet-urs-0001';
process.env.FMS_WRITEBACK_ALLOWED_IDS = [FMS_ID, GRN_ID].join(',');

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

/* ── in-memory spreadsheet (as in fms-writeback.test.ts) ─────────────────── */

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

/** FORMULA render only: the writer reads nothing else. */
class FakeSheets implements FmsSheetsClient {
  books = new Map<string, Map<string, Map<string, Cell>>>(); // id -> tab -> "COLrow" -> cell
  gets = 0; updates = 0; cellsWritten = 0;
  /** The ranges of every batchGet in order, and the order of the requests (get / update). */
  getRanges: string[][] = [];
  ops: string[] = [];
  /** Runs once after the next batchGet answered (a person typing between the ERP's read and write). */
  onAfterGet: (() => void) | null = null;
  /** Runs once after the next batchUpdate landed (a person typing over a cell before the read-back). */
  onAfterUpdate: (() => void) | null = null;

  tab(id: string, tab: string) {
    let b = this.books.get(id); if (!b) { b = new Map(); this.books.set(id, b); }
    let t = b.get(tab); if (!t) { t = new Map(); b.set(tab, t); }
    return t;
  }
  set(id: string, tab: string, a1: string, v: Cell) { const t = this.tab(id, tab); if (v === '') t.delete(a1); else t.set(a1, v); }
  get(id: string, tab: string, a1: string): Cell { return this.tab(id, tab).get(a1) ?? ''; }
  private parse(range: string): { tab: string; c1: number; r1: number; c2: number; r2: number | null } {
    const m = /^'((?:[^']|'')+)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d*))?$/.exec(range);
    if (!m) throw new Error(`bad range ${range}`);
    if (!m[4]) return { tab: m[1]!.replace(/''/g, "'"), c1: ci(m[2]!), r1: Number(m[3]), c2: ci(m[2]!), r2: Number(m[3]) };
    return { tab: m[1]!.replace(/''/g, "'"), c1: ci(m[2]!), r1: Number(m[3]), c2: ci(m[4]!), r2: m[5] ? Number(m[5]) : null };
  }
  async batchGet(id: string, ranges: string[], _render: Render): Promise<BatchValues> {
    this.gets += 1;
    this.ops.push('get');
    this.getRanges.push([...ranges]);
    const answer = ranges.map((range) => {
      const p = this.parse(range);
      const t = this.tab(id, p.tab);
      let maxRow = p.r1 - 1;
      for (const k of t.keys()) {
        const m = /^([A-Z]+)(\d+)$/.exec(k)!; const c = ci(m[1]!); const r = Number(m[2]);
        if (c >= p.c1 && c <= p.c2 && r >= p.r1 && (p.r2 == null || r <= p.r2)) maxRow = Math.max(maxRow, r);
      }
      const out: Cell[][] = [];
      for (let r = p.r1; r <= maxRow; r += 1) {
        const row: Cell[] = [];
        for (let c = p.c1; c <= p.c2; c += 1) row.push(this.get(id, p.tab, `${cl(c)}${r}`));
        while (row.length && row[row.length - 1] === '') row.pop();
        out.push(row);
      }
      return out;
    });
    const after = this.onAfterGet; this.onAfterGet = null; after?.();
    return answer;
  }
  async batchUpdate(id: string, data: Array<{ range: string; values: string[][] }>): Promise<void> {
    this.updates += 1;
    this.ops.push('update');
    for (const d of data) {
      const p = this.parse(d.range);
      d.values.forEach((row, i) => row.forEach((v, j) => {
        this.set(id, p.tab, `${cl(p.c1 + j)}${p.r1 + i}`, userEntered(v));
        this.cellsWritten += 1;
      }));
    }
    const after = this.onAfterUpdate; this.onAfterUpdate = null; after?.();
  }
  /** Row values of columns from..to (FORMULA view). */
  row(id: string, tab: string, row: number, from: string, to: string): Cell[] {
    const out: Cell[] = [];
    for (let c = ci(from); c <= ci(to); c += 1) out.push(this.get(id, tab, `${cl(c)}${row}`));
    return out;
  }
}

const sheets = new FakeSheets();
const FMS = 'Purchase FMS';

/** The per-row formulas of a Purchase FMS row: K (Indent Type lookup), R/S (final vendor of N..Q), Z. */
function formulas(r: number) {
  sheets.set(FMS_ID, FMS, `K${r}`, `=IFERROR(VLOOKUP(G${r},'GROUP MASTER'!A:E,5,0))`);
  sheets.set(FMS_ID, FMS, `R${r}`, `=IF(P${r}="",N${r},P${r})`);
  sheets.set(FMS_ID, FMS, `S${r}`, `=IF(Q${r}="",O${r},Q${r})`);
  sheets.set(FMS_ID, FMS, `Z${r}`, `=iferror(if(I${r}="",,VLOOKUP(B${r},'PO DATA'!$A$1:$K,4,0)))`);
}

/** 'Purchase FMS': header row 6, two rows the purchase team typed (their own "Approved" in M7), then pre-filled rows. */
function seedSheets(prefilled = 12) {
  sheets.books.clear();
  sheets.ops.length = 0; sheets.getRanges.length = 0;
  for (const [c, v] of Object.entries({ D: 'Indent No', K: 'Indent Type', L: 'URS Form Link', M: 'URS Form (Purchase Status)', N: 'Vendor 1 Name', BE: 'Pending Purchase Order' })) {
    sheets.set(FMS_ID, FMS, `${c}6`, v);
  }
  for (let r = 7; r <= 8; r += 1) {
    sheets.set(FMS_ID, FMS, `C${r}`, r === 7 ? 1 : `=C${r - 1}+1`);
    for (const [c, v] of Object.entries({ D: `ZI/SS/080${r}`, E: 5, F: `TEAM${r}`, G: `Team item ${r}`, H: 'NOS', I: 46300, J: 'Someone' })) sheets.set(FMS_ID, FMS, `${c}${r}`, v);
    formulas(r);
  }
  sheets.set(FMS_ID, FMS, 'M7', 'Approved');
  sheets.set(FMS_ID, FMS, 'N7', 'Team Vendor');
  sheets.set(FMS_ID, FMS, 'O7', 120);
  for (let r = 9; r < 9 + prefilled; r += 1) {
    sheets.set(FMS_ID, FMS, `C${r}`, `=C${r - 1}+1`);
    formulas(r);
  }
}

/** The row carrying indent `no` and item `code` (as a person would look it up). */
function rowOf(no: string, code: string): number {
  for (let r = 7; r <= 60; r += 1) {
    if (sheets.get(FMS_ID, FMS, `D${r}`) === no && sheets.get(FMS_ID, FMS, `F${r}`) === code) return r;
  }
  throw new Error(`no 'Purchase FMS' row for ${no} / ${code}`);
}
const lm = (row: number) => sheets.row(FMS_ID, FMS, row, 'L', 'M');

/* ── app + database ──────────────────────────────────────────────────────── */

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let worker: typeof import('../modules/fms-writeback/worker.js');
let token = '';
let frontendUrl = '';
const auth = () => ({ Authorization: `Bearer ${token}` });
const api = (p: string) => `/api/v1${p}`;
const ids: Record<string, number> = {};
/** The link the URS module stores in urs_forms.pdf_url (spec: `${env.FRONTEND_URL}/urs/${id}`). */
const link = (ursId: number) => `${frontendUrl}/urs/${ursId}`;

const setEnabled = (on: boolean) => query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'fms_writeback.enabled'", [JSON.stringify(on)]);
const pass = () => worker.runFmsWritebackPass({ client: sheets });
const dueNow = () => query("UPDATE fms_writeback_queue SET next_attempt_at = now() - interval '1 second' WHERE status = 'PENDING'");
const settleAll = () => query("UPDATE fms_writeback_queue SET status = 'DONE' WHERE status IN ('PENDING', 'FAILED')");
const openJobs = (docId: number) => query<Json>(
  "SELECT * FROM fms_writeback_queue WHERE doc_type = 'INDENT' AND doc_id = $1 AND status IN ('PENDING', 'FAILED')", [docId],
);
const lastJob = async (docId: number) =>
  (await query<Json>("SELECT * FROM fms_writeback_queue WHERE doc_type = 'INDENT' AND doc_id = $1 ORDER BY id DESC LIMIT 1", [docId]))[0]!;
const ledgerOf = (docId: number) => query<Json>(
  "SELECT row_key, sheet_row, state, cells FROM fms_writeback_rows WHERE doc_type = 'INDENT' AND doc_id = $1 ORDER BY id", [docId],
);

beforeAll(async () => {
  const { ensureStorageDirs, env } = await import('../config/env.js');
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
  frontendUrl = env.FRONTEND_URL.replace(/\/+$/, '');
  token = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken;
  const curFy = (await import('../domain/financial-year.js')).currentFinancialYear();
  await query(
    `UPDATE app_settings SET value = value || jsonb_build_object('fmsSpreadsheetId', $1::text, 'storeGrnSpreadsheetId', $2::text, 'financialYear', $3::text)
      WHERE key = 'fms_writeback.config'`, [FMS_ID, GRN_ID, curFy],
  );
  // The URS here is saved by SQL, as the URS module saves it; whether a new item NEEDS one before
  // submit is the indent module's rule (urs-indent-po.test.ts), so it is off for these indents.
  await query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'urs.required_for_new_items'");
  ids.uom = (await request(app).get(api('/lookups/options')).set(auth())).body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth()).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as number;
  };
  ids.type = await typeLookup('INDENT_TYPE', 'FU-IT', 'FU Regular');
  ids.dept = await mk('DEPARTMENT', 'MAINT', 'Maintenance');
  ids.other = await mk('DEPARTMENT', 'FU-D', 'FU Dept');
  ids.cc = await mk('COST_CENTRE', 'FU-CC', 'FU Cost Centre');
  for (let k = 1; k <= 11; k += 1) {
    const i = await request(app).post(api('/items')).set(auth()).send({ itemCode: `FU-${k}`, itemDescription: `FMS URS item ${k}`, uomId: ids.uom, standardRate: '10' });
    expect(i.status, JSON.stringify(i.body)).toBe(201);
    ids[`U${k}`] = i.body.data.id;
  }
  seedSheets();
  await setEnabled(true);
}, 180_000);

afterAll(async () => { await closeDb?.(); });

beforeEach(() => { sheets.onAfterGet = null; sheets.onAfterUpdate = null; });

/** A submitted ERP indent (PENDING_APPROVAL), of the Maintenance department unless said otherwise. */
async function createIndent(itemIds: number[], departmentId = ids.dept): Promise<{ id: number; no: string; lineIds: number[] }> {
  const r = await request(app).post(api('/indents')).set(auth()).send({
    indentTypeId: ids.type, departmentId, costCentreId: ids.cc, requiredByDate: '2027-01-31', submit: true,
    lines: itemIds.map((itemId, i) => ({ itemId, indentQty: String(3 + i), estimatedRate: '10' })),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const d = (await request(app).get(api(`/indents/${r.body.data.id}`)).set(auth())).body.data;
  return { id: Number(d.id), no: d.indent_no, lineIds: d.lines.map((l: Json) => Number(l.indent_line_id ?? l.id)) };
}

/**
 * A URS on an indent line, saved as the URS module saves it: 'stored' = pdf_url set to the ERP link,
 * 'none' = pdf_url still NULL (the writer then builds the same link). Its trigger re-queues the indent.
 */
async function addUrs(lineId: number, pdfUrl: 'stored' | 'none'): Promise<number> {
  const [u] = await query<{ id: string }>(
    `INSERT INTO urs_forms (indent_id, indent_line_id, item_id, item_code, item_description, technical_specification, created_by)
     SELECT l.indent_id, l.id, l.item_id, l.item_code, l.item_description, 'Rated 415 V, IP55',
            (SELECT id FROM users WHERE employee_id = '10221')
       FROM purchase_indent_lines l WHERE l.id = $1 RETURNING id`, [lineId],
  );
  const id = Number(u!.id);
  if (pdfUrl === 'stored') await query('UPDATE urs_forms SET pdf_url = $1 WHERE id = $2', [link(id), id]);
  return id;
}

/* ── the URS columns through the real routes ─────────────────────────────── */

describe('Purchase FMS L/M (URS, migration 148)', () => {
  const A: { id: number; no: string; lineIds: number[]; urs: number } = { id: 0, no: '', lineIds: [], urs: 0 };

  it('only the line with a URS gets L (its link) and M (Pending Approval), read back with the other cells; K, N..S and the other rows are untouched', async () => {
    const ind = await createIndent([ids.U1, ids.U2]);
    Object.assign(A, ind);
    A.urs = await addUrs(ind.lineIds[0]!, 'stored');
    expect(await openJobs(ind.id)).toHaveLength(1);
    const teamRows = [7, 8].map((r) => sheets.row(FMS_ID, FMS, r, 'A', 'BE'));
    sheets.ops.length = 0; sheets.getRanges.length = 0;
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.done).toBe(1);
    const [r1, r2] = [rowOf(ind.no, 'FU-1'), rowOf(ind.no, 'FU-2')];
    expect([r1, r2]).toEqual([9, 10]);
    expect(lm(r1)).toEqual([link(A.urs), 'Pending Approval']);
    expect(lm(r2)).toEqual(['', '']);
    expect(r.cellsWritten).toBe(16); // D..J of both rows + L, M of the URS line
    for (const row of [r1, r2]) {
      expect(sheets.get(FMS_ID, FMS, `K${row}`)).toBe(`=IFERROR(VLOOKUP(G${row},'GROUP MASTER'!A:E,5,0))`);
      expect(sheets.row(FMS_ID, FMS, row, 'N', 'S')).toEqual(['', '', '', '', `=IF(P${row}="",N${row},P${row})`, `=IF(Q${row}="",O${row},Q${row})`]);
      expect(sheets.get(FMS_ID, FMS, `BE${row}`)).toBe('');
    }
    expect([7, 8].map((row) => sheets.row(FMS_ID, FMS, row, 'A', 'BE'))).toEqual(teamRows);
    // L:M is read in the same request as the other columns; the new rows are checked again (L/M
    // included) right before the write; the read-back covers L and M
    expect(sheets.ops).toEqual(['get', 'get', 'update', 'get']);
    expect(sheets.getRanges[0]).toEqual(["'Purchase FMS'!C7:C", "'Purchase FMS'!D7:J", "'Purchase FMS'!L7:M", "'Purchase FMS'!BE7:BE"]);
    expect(sheets.getRanges[1]).toEqual(["'Purchase FMS'!D9:BE9", "'Purchase FMS'!D10:BE10"]);
    expect(sheets.getRanges[2]).toEqual(["'Purchase FMS'!D9:M9", "'Purchase FMS'!D10:J10"]);
    const led = await ledgerOf(ind.id);
    expect(led.map((l) => l.sheet_row)).toEqual([9, 10]);
    expect(led[0]!.cells).toMatchObject({ L: link(A.urs), M: 'Pending Approval' });
    expect(led[1]!.cells).not.toHaveProperty('L');
    expect(led[1]!.cells).not.toHaveProperty('M');
  });

  it('approving the line re-queues the indent and turns M into Approved; the row of a line without a URS is never touched there', async () => {
    const [r1, r2] = [rowOf(A.no, 'FU-1'), rowOf(A.no, 'FU-2')];
    sheets.set(FMS_ID, FMS, `M${r2}`, 'Quote awaited'); // the purchase team's own note on the line without a URS
    const ap = await request(app).post(api('/indents/lines/approve')).set(auth()).send({ lines: [{ indentLineId: A.lineIds[0] }] });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect(await openJobs(A.id)).toHaveLength(1);
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.cellsWritten).toBe(1);
    expect(lm(r1)).toEqual([link(A.urs), 'Approved']);
    expect(lm(r2)).toEqual(['', 'Quote awaited']);
    expect(JSON.stringify((await lastJob(A.id)).result.notes)).not.toContain(`M${r2}`);
    // line 2 still waits for its HOD: the indent is not approved as a whole
    expect((await query<Json>('SELECT status FROM purchase_indent_headers WHERE id = $1', [A.id]))[0]!.status).toBe('PENDING_APPROVAL');
    expect((await ledgerOf(A.id))[0]!.cells).toMatchObject({ M: 'Approved' });
  });

  it('a value typed in M beforehand is left as it is (noted) while L is written; the same words are never taken for the ERP\'s', async () => {
    const ind = await createIndent([ids.U3]);
    let r = await pass();
    expect(r.errors.join('\n')).toBe('');
    const row = rowOf(ind.no, 'FU-3');
    expect(lm(row)).toEqual(['', '']);
    sheets.set(FMS_ID, FMS, `M${row}`, 'Approved'); // typed by the purchase team, as on 1,452 sheet rows
    const urs = await addUrs(ind.lineIds[0]!, 'none'); // pdf_url not stored yet: the writer builds the same link
    expect(await openJobs(ind.id)).toHaveLength(1);
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.cellsWritten).toBe(1);
    expect(lm(row)).toEqual([link(urs), 'Approved']);
    expect((await lastJob(ind.id)).result.notes).toContain(`M${row} holds a value typed in the sheet: left as is`);
    expect((await ledgerOf(ind.id))[0]!.cells).toMatchObject({ L: link(urs) });
    expect((await ledgerOf(ind.id))[0]!.cells).not.toHaveProperty('M');
    // approved: M should say 'Approved' and already does; it stays the team's cell (not recorded)
    const ap = await request(app).post(api('/indents/lines/approve')).set(auth()).send({ lines: [{ indentLineId: ind.lineIds[0] }] });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.cellsWritten).toBe(0);
    expect(lm(row)).toEqual([link(urs), 'Approved']);
    expect((await ledgerOf(ind.id))[0]!.cells).not.toHaveProperty('M');
  });

  it('a URS deleted: L and M are cleared only while they still hold the ERP\'s values', async () => {
    const r1 = rowOf(A.no, 'FU-1');
    sheets.set(FMS_ID, FMS, `M${r1}`, 'Approved - quotes compared'); // the team's own words over the ERP's
    await query('DELETE FROM urs_forms WHERE id = $1', [A.urs]);
    expect(await openJobs(A.id)).toHaveLength(1);
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(lm(r1)).toEqual(['', 'Approved - quotes compared']);
    expect(sheets.row(FMS_ID, FMS, r1, 'D', 'F')).toEqual([A.no, 3, 'FU-1']);
    expect((await lastJob(A.id)).result.notes).toContain(`M${r1} was changed in the sheet: left as it is`);
    const led = await ledgerOf(A.id);
    expect(led[0]!.cells).not.toHaveProperty('L');
    expect(led[0]!.cells).not.toHaveProperty('M');
  });

  it('a removed line takes its L/M with its other cells; a rejected line and a cancelled indent keep theirs (their rows are marked)', async () => {
    const ind = await createIndent([ids.U4, ids.U5, ids.U6]);
    const urs: number[] = [];
    for (const lineId of ind.lineIds) urs.push(await addUrs(lineId, 'stored'));
    let r = await pass();
    expect(r.errors.join('\n')).toBe('');
    const [r1, r2, r3] = ['FU-4', 'FU-5', 'FU-6'].map((c) => rowOf(ind.no, c)) as [number, number, number];
    [r1, r2, r3].forEach((row, i) => expect(lm(row)).toEqual([link(urs[i]!), 'Pending Approval']));
    const K = (row: number) => `=IFERROR(VLOOKUP(G${row},'GROUP MASTER'!A:E,5,0))`;

    // line 2 removed from the indent (its URS goes with it): its row is cleared, L/M included
    await query('DELETE FROM purchase_indent_lines WHERE id = $1', [ind.lineIds[1]]);
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.row(FMS_ID, FMS, r2, 'D', 'M')).toEqual(['', '', '', '', '', '', '', K(r2), '', '']);

    // line 3 rejected: its row is marked, its L/M stay as they are
    const rj = await request(app).post(api('/indents/lines/reject')).set(auth()).send({ indentLineIds: [ind.lineIds[2]], reason: 'not needed' });
    expect(rj.status, JSON.stringify(rj.body)).toBe(200);
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.get(FMS_ID, FMS, `BE${r3}`)).toBe('CANCELLED IN ERP');
    expect(lm(r3)).toEqual([link(urs[2]!), 'Pending Approval']);

    // the indent cancelled: its rows are marked, L/M left as they are
    const c = await request(app).post(api(`/indents/${ind.id}/cancel`)).set(auth()).send({ reason: 'project dropped' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(sheets.get(FMS_ID, FMS, `BE${r1}`)).toBe('CANCELLED IN ERP');
    expect(sheets.row(FMS_ID, FMS, r1, 'D', 'F')).toEqual([ind.no, 3, 'FU-4']);
    expect(lm(r1)).toEqual([link(urs[0]!), 'Pending Approval']);
    expect(lm(r3)).toEqual([link(urs[2]!), 'Pending Approval']);
    expect(sheets.row(FMS_ID, FMS, r2, 'D', 'M')).toEqual(['', '', '', '', '', '', '', K(r2), '', '']);
  });

  it('a value typed over M right after the write: the read-back catches it (not reported as written) and the next pass leaves it', async () => {
    const ind = await createIndent([ids.U7]);
    const urs = await addUrs(ind.lineIds[0]!, 'stored');
    sheets.onAfterUpdate = () => sheets.set(FMS_ID, FMS, `M${rowOf(ind.no, 'FU-7')}`, 'Approved');
    await pass();
    const row = rowOf(ind.no, 'FU-7');
    let job = await lastJob(ind.id);
    expect(job.status).toBe('PENDING');
    expect(job.last_error).toBe(`Read-back differs at M${row}: not reported as written.`);
    await dueNow();
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(r.cellsWritten).toBe(0);
    job = await lastJob(ind.id);
    expect(job.status).toBe('DONE');
    expect(job.result.notes).toContain(`M${row} holds a value typed in the sheet: left as is`);
    expect(lm(row)).toEqual([link(urs), 'Approved']);
  });

  it('a value typed into L of the new row between the read and the write: nothing written; next pass the line takes the next free row (a row with L or M filled is never free)', async () => {
    seedSheets();
    await settleAll();
    await query('DELETE FROM fms_writeback_rows');
    const ind = await createIndent([ids.U8]);
    const urs = await addUrs(ind.lineIds[0]!, 'stored');
    sheets.onAfterGet = () => sheets.set(FMS_ID, FMS, 'L9', 'see quotation file');
    let r = await pass();
    expect(r.errors.join('\n')).toContain("'Purchase FMS' row 9 was typed into while the ERP was about to write");
    expect((await lastJob(ind.id)).status).toBe('PENDING');
    expect(sheets.row(FMS_ID, FMS, 9, 'D', 'J')).toEqual(['', '', '', '', '', '', '']);
    await dueNow();
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(rowOf(ind.no, 'FU-8')).toBe(10);
    expect(lm(10)).toEqual([link(urs), 'Pending Approval']);
    expect(lm(9)).toEqual(['see quotation file', '']);
  });

  it('a sheet-owned indent (created_by empty) with a URS is never queued, and never read or written', async () => {
    await settleAll();
    const [h] = await query<{ id: string }>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by)
       VALUES ('ZI/SS/URS-SHEET1', CURRENT_DATE, 'PENDING_APPROVAL', NULL) RETURNING id`,
    );
    const id = Number(h!.id);
    const [l] = await query<{ id: string }>(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty)
       VALUES ($1, 1, $2, 'FU-1', 'FMS URS item 1', 2) RETURNING id`, [id, ids.U1],
    );
    await addUrs(Number(l!.id), 'stored');
    expect(await openJobs(id)).toEqual([]);
    // even a job queued by hand is settled without a read or a write
    await query("INSERT INTO fms_writeback_queue (doc_type, doc_id, doc_no) VALUES ('INDENT', $1, 'ZI/SS/URS-SHEET1')", [id]);
    const before = { gets: sheets.gets, updates: sheets.updates };
    const r = await pass();
    expect(r.skippedDocs).toBe(1);
    expect(sheets.gets).toBe(before.gets);
    expect(sheets.updates).toBe(before.updates);
    const job = await lastJob(id);
    expect(job.status).toBe('SKIPPED');
    expect(job.result.reason).toMatch(/sheet-owned/);
    expect(await ledgerOf(id)).toEqual([]);
  });

  it('the dry run shows L and M; the FMS status column may not be K, L or M', async () => {
    const ind = await createIndent([ids.U9]);
    const urs = await addUrs(ind.lineIds[0]!, 'stored');
    const { setFmsClient } = await import('../modules/fms-writeback/client.js');
    setFmsClient(sheets);
    try {
      const pv = await request(app).get(api(`/fms-writeback/preview/INDENT/${ind.id}`)).set(auth());
      expect(pv.status, JSON.stringify(pv.body)).toBe(200);
      expect(pv.body.data.sheetRead).toBe(true);
      expect(pv.body.data.lines[0].cells).toMatchObject({ F: "'FU-9", L: `'${link(urs)}`, M: "'Pending Approval" });
      expect(pv.body.data.plan.writes).toEqual(expect.arrayContaining([
        { cell: 'L11', value: `'${link(urs)}` }, { cell: 'M11', value: "'Pending Approval" },
      ]));
    } finally { setFmsClient(null); }
    expect(sheets.get(FMS_ID, FMS, 'D11')).toBe(''); // a dry run writes nothing
    for (const col of ['K', 'L', 'M']) {
      const bad = await request(app).put(api('/fms-writeback/config')).set(auth()).send({ fmsStatusColumn: col });
      expect(bad.status, col).toBe(422);
    }
  });

  it('Item Master URS Require: a line of any department gets L and M when it has a URS', async () => {
    const ind = await createIndent([ids.U10], ids.other);
    const urs = await addUrs(ind.lineIds[0]!, 'stored');
    const r = await pass();
    expect(r.errors.join('\n')).toBe('');
    const row = rowOf(ind.no, 'FU-10');
    expect(sheets.row(FMS_ID, FMS, row, 'D', 'F')).toEqual([ind.no, 3, 'FU-10']);
    expect(lm(row)).toEqual([link(urs), 'Pending Approval']);
    const led = (await ledgerOf(ind.id))[0]!;
    expect(led.cells).toMatchObject({ D: ind.no, F: 'FU-10', L: link(urs), M: 'Pending Approval' });
  });

  it('Item Master URS Require: L/M follow HOD decision across non-Maintenance departments too', async () => {
    const ind = await createIndent([ids.U11], ids.other);
    const urs = await addUrs(ind.lineIds[0]!, 'stored');
    let r = await pass();
    expect(r.errors.join('\n')).toBe('');
    const row = rowOf(ind.no, 'FU-11');
    expect(lm(row)).toEqual([link(urs), 'Pending Approval']);

    const ap = await request(app).post(api('/indents/lines/approve')).set(auth()).send({ lines: [{ indentLineId: ind.lineIds[0] }] });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect(await openJobs(ind.id)).toHaveLength(1);
    r = await pass();
    expect(r.errors.join('\n')).toBe('');
    expect(lm(row)).toEqual([link(urs), 'Approved']);
    expect((await ledgerOf(ind.id))[0]!.cells).toMatchObject({ L: link(urs), M: 'Approved' });
  });
});

/* ── the pure parts ──────────────────────────────────────────────────────── */

describe('URS status, link and the planner', () => {
  it('M follows the line\'s own HOD decision, else the indent\'s; L is the stored link, else built as the URS module builds it', async () => {
    const { ursStatus, ursLink } = await import('../modules/fms-writeback/projection.js');
    expect(ursStatus('PENDING_APPROVAL', null)).toBe('Pending Approval');
    expect(ursStatus('PENDING_APPROVAL', 'PENDING_HOD')).toBe('Pending Approval');
    expect(ursStatus('PENDING_APPROVAL', 'APPROVED')).toBe('Approved');
    expect(ursStatus('APPROVED', null)).toBe('Approved');
    expect(ursStatus('CLOSED', null)).toBe('Approved');
    expect(ursStatus('APPROVED', 'PENDING_HOD')).toBe('Pending Approval');
    expect(ursStatus('PENDING_APPROVAL', 'REJECTED')).toBeNull();
    expect(ursStatus('APPROVED', 'REJECTED')).toBeNull();
    expect(ursStatus('DRAFT', null)).toBeNull();
    expect(ursStatus('CANCELLED', 'APPROVED')).toBeNull();
    expect(ursLink(12, 'http://172.16.18.22:8080/urs/12')).toBe('http://172.16.18.22:8080/urs/12');
    expect(ursLink(12, null)).toBe(`${frontendUrl}/urs/12`);
    expect(ursLink('12', '  ')).toBe(`${frontendUrl}/urs/12`);
  });

  it('planner: never over a formula in L/M; the ERP\'s own earlier value is updated, a typed one kept; only the ERP\'s cells go into the ledger', async () => {
    const { buildGrid, planDocument } = await import('../modules/fms-writeback/plan.js');
    const { tabSpecs } = await import('../modules/fms-writeback/projection.js');
    const { DEFAULT_CONFIG } = await import('../modules/fms-writeback/config.js');
    const { text, num } = await import('../modules/sheet-writeback/cells.js');
    const spec = tabSpecs(DEFAULT_CONFIG).FMS;
    const NO = 'ZI/U/0001';
    const LINK = 'http://erp.test/urs/7';
    const codes = ['A', 'B', 'C', 'D'];
    const inputs = (code: string) => ({ D: NO, E: 2, F: code, G: `Item ${code}`, H: 'NOS', I: 46300, J: 'Someone' });
    const grid = buildGrid(spec, [
      { startCol: 'C', startRow: 7, values: [[1], ['=C7+1'], ['=C8+1'], ['=C9+1']] },
      { startCol: 'D', startRow: 7, values: codes.map((c) => Object.values(inputs(c))) },
      // L7 replaced by a formula, L8 emptied, M7/M8 still the ERP's earlier status, M9 typed by the team;
      // row 10 (line D, no URS) holds the team's own L/M
      { startCol: 'L', startRow: 7, values: [['=HYPERLINK("http://x")', 'Pending Approval'], ['', 'Pending Approval'], [LINK, 'On hold'], ['their link', 'their note']] },
    ]);
    const date = { write: '01-Oct-26', expect: { kind: 'date' as const, serial: 46300 } };
    const p = {
      docType: 'INDENT' as const, docId: 1, docNo: NO, state: 'ACTIVE' as const, erpIssued: true, financialYear: '2026-27', tab: 'FMS' as const,
      rows: codes.map((c) => ({
        key: { D: NO, F: c }, label: `line ${c}`,
        cells: { D: text(NO), E: num(2), F: text(c), G: text(`Item ${c}`), H: text('NOS'), I: date, J: text('Someone') },
        ...(c === 'D' ? {} : { extra: { L: text(LINK), M: text('Approved') } }),
      })),
    };
    const ledger = codes.map((c, i) => ({
      row_key: `${NO}|${c}#1`, sheet_row: 7 + i, state: 'ACTIVE' as const,
      cells: { ...inputs(c), ...(c === 'D' ? {} : { L: LINK, M: 'Pending Approval' }) },
    }));
    const plan = planDocument(grid, p, ledger, 'CANCELLED IN ERP');
    expect(plan.error).toBeUndefined();
    expect(plan.writes.map((w) => `${w.col}${w.row}=${w.cell.write}`)).toEqual(["M7='Approved", `L8='${LINK}`, "M8='Approved"]);
    expect(plan.notes).toEqual(['L7 holds a formula: not written', 'M9 holds a value typed in the sheet: left as is']);
    expect(plan.ledger.map((l) => [l.sheet_row, l.cells.L ?? null, l.cells.M ?? null])).toEqual([
      [7, null, 'Approved'], [8, LINK, 'Approved'], [9, LINK, null], [10, null, null],
    ]);
    // next pass (the planned cells are in the grid, the ledger is the one just planned): the team rewrote
    // M8, then line B left the document. Its row is cleared where the ERP's values still are (L8
    // included); the team's M8 stays.
    grid.rows.get(8)!.set('M', 'Something else');
    const gone = planDocument(grid, { ...p, rows: p.rows.filter((r) => r.key.F !== 'B') }, plan.ledger, 'CANCELLED IN ERP');
    expect(gone.error).toBeUndefined();
    expect(gone.writes.map((w) => `${w.col}${w.row}`)).toEqual(['D8', 'E8', 'F8', 'G8', 'H8', 'I8', 'J8', 'L8']);
    expect(gone.notes).toContain('M8 was changed in the sheet: left as it is');
    expect(gone.ledger.find((l) => l.sheet_row === 7)!.cells).toMatchObject({ M: 'Approved' });
  });

  it('planner: every pre-filled row left has L or M filled: no free row, and the error says why', async () => {
    const { buildGrid, planDocument } = await import('../modules/fms-writeback/plan.js');
    const { tabSpecs } = await import('../modules/fms-writeback/projection.js');
    const { DEFAULT_CONFIG } = await import('../modules/fms-writeback/config.js');
    const { text, num } = await import('../modules/sheet-writeback/cells.js');
    const spec = tabSpecs(DEFAULT_CONFIG).FMS;
    const grid = buildGrid(spec, [
      { startCol: 'C', startRow: 7, values: [[1], ['=C7+1'], ['=C8+1']] },
      { startCol: 'D', startRow: 7, values: [['ZI/T/0001', 1, 'X', 'Item X', 'NOS', 46300, 'Someone']] },
      { startCol: 'L', startRow: 7, values: [[], ['', 'Approved'], ['typed link']] },
    ]);
    const p = {
      docType: 'INDENT' as const, docId: 2, docNo: 'ZI/U/0002', state: 'ACTIVE' as const, erpIssued: true, financialYear: '2026-27', tab: 'FMS' as const,
      rows: [{ key: { D: 'ZI/U/0002', F: 'Y' }, label: 'line 1 Y', cells: { D: text('ZI/U/0002'), E: num(1), F: text('Y') }, extra: { L: text('http://erp.test/urs/8'), M: text('Pending Approval') } }],
    };
    const plan = planDocument(grid, p, [], 'CANCELLED IN ERP');
    expect(plan.error).toBe("No free pre-filled row left in 'Purchase FMS' (every row after the last data row is used, has a value in L/M "
      + 'or has no per-row formula). Add pre-filled rows at the bottom of the tab, then retry.');
    expect(plan.writes).toEqual([]);
  });

  it('planner (owner 8-Dec-2026): a row marked keepExtra has L/M neither written nor cleared; what the ERP wrote there stays its own', async () => {
    const { buildGrid, planDocument } = await import('../modules/fms-writeback/plan.js');
    const { tabSpecs } = await import('../modules/fms-writeback/projection.js');
    const { DEFAULT_CONFIG } = await import('../modules/fms-writeback/config.js');
    const { text, num } = await import('../modules/sheet-writeback/cells.js');
    const spec = tabSpecs(DEFAULT_CONFIG).FMS;
    const NO = 'ZI/U/0003';
    const LINK = 'http://erp.test/urs/9';
    const inputs = (code: string) => ({ D: NO, E: 2, F: code, G: `Item ${code}`, H: 'NOS', I: 46300, J: 'Someone' });
    // row 7 (line A): the ERP's earlier L/M; row 8 (line B, never a URS): the team's own M
    const grid = buildGrid(spec, [
      { startCol: 'C', startRow: 7, values: [[1], ['=C7+1']] },
      { startCol: 'D', startRow: 7, values: ['A', 'B'].map((c) => Object.values(inputs(c))) },
      { startCol: 'L', startRow: 7, values: [[LINK, 'Pending Approval'], ['', 'Quote awaited']] },
    ]);
    const date = { write: '01-Oct-26', expect: { kind: 'date' as const, serial: 46300 } };
    const rowFor = (c: string, extra: 'keep' | 'approved' | 'none') => ({
      key: { D: NO, F: c }, label: `line ${c}`,
      cells: { D: text(NO), E: num(2), F: text(c), G: text(`Item ${c}`), H: text('NOS'), I: date, J: text('Someone') },
      ...(extra === 'keep' ? { keepExtra: true } : extra === 'approved' ? { extra: { L: text(LINK), M: text('Approved') } } : {}),
    });
    const doc = (rows: ReturnType<typeof rowFor>[]) => ({
      docType: 'INDENT' as const, docId: 3, docNo: NO, state: 'ACTIVE' as const, erpIssued: true, financialYear: '2026-27', tab: 'FMS' as const, rows,
    });
    const ledger = ['A', 'B'].map((c, i) => ({
      row_key: `${NO}|${c}#1`, sheet_row: 7 + i, state: 'ACTIVE' as const,
      cells: { ...inputs(c), ...(c === 'A' ? { L: LINK, M: 'Pending Approval' } : {}) },
    }));
    const plan = planDocument(grid, doc([rowFor('A', 'keep'), rowFor('B', 'keep')]), ledger, 'CANCELLED IN ERP');
    expect(plan.error).toBeUndefined();
    expect(plan.writes).toEqual([]);
    expect(plan.notes).toEqual([]);
    expect(plan.ledger.map((l) => [l.sheet_row, l.cells.L ?? null, l.cells.M ?? null])).toEqual([[7, LINK, 'Pending Approval'], [8, null, null]]);
    // The line back in Maintenance and approved: the ERP's own earlier status is updated; the team's M8 is never touched.
    const back = planDocument(grid, doc([rowFor('A', 'approved'), rowFor('B', 'none')]), plan.ledger, 'CANCELLED IN ERP');
    expect(back.error).toBeUndefined();
    expect(back.writes.map((w) => `${w.col}${w.row}=${w.cell.write}`)).toEqual(["M7='Approved"]);
  });
});
