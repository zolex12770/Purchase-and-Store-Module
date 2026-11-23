/**
 * Integration tests — the Stock Movement & Decision workspace (P0 wave, 2026-11). The feature went
 * live on 2026-10-28 from uncommitted work; these pin what it must do before it is trusted:
 *
 *   1. Permissions: inventory.view reads, inventory.adjust sets and imports decisions, and only
 *      system.admin approves or rejects a scrap proposal. The owner is the signed-in user and the
 *      approval follows from the decision whatever the body says (the 2026-10-28 build let a
 *      Purchase User or Management, who hold inventory.view, save decisions and set APPROVED).
 *   2. A scrap proposal waits for a System Admin; a rejection needs its reason; both verdicts are
 *      in the decision history and the audit trail. A proposal changed since it was opened is not
 *      decided blind.
 *   3. A scrap proposal, its approval and an import never change stock or balances.
 *   4. The import commit checks every row again with the preview's rules (Sales Order rule, booked
 *      quantity, the item and its category, the decision words), with row numbers, and saves
 *      exactly the rows the preview checked.
 *   5. Two rows for one item are refused; an item with no purchase item is skipped with its reason
 *      and never aborts the import.
 *   6. A decision saved by someone else after the preview: the commit refuses (409), naming the rows.
 *   7. The CSV export keeps formula-like text as text and writes its dates as YYYY-MM-DD, and a
 *      re-import of the export changes nothing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Row = Record<string, unknown>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let fingerprintOf: (rows: Row[]) => string;
let adminToken = '';
let storeToken = '';
let buyerToken = '';
let mgmtToken = '';
let headToken = '';
let uomId = 0;
let deptId = 0;
let ccId = 0;
const PASSWORD = 'Decide@Test2026';
const BASE = '/inventory/movement-decisions';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const get = (path: string, token = adminToken) => request(app).get(api(path)).set(auth(token));
const post = (path: string, body: object = {}, token = adminToken) => request(app).post(api(path)).set(auth(token)).send(body);

const HEADERS = ['Item Code', 'Category', 'Record ID', 'Decision Status', 'Week', 'Plan Date', 'Actual Date', 'Linked SO No.', 'Booked Qty', 'Remarks (SO No. and Qty)'];

/** A decisions workbook in the export's layout; a row gives only the columns it names. */
async function sheet(rows: Row[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Decisions');
  ws.addRow(HEADERS);
  for (const r of rows) ws.addRow(HEADERS.map((h) => (r[h] ?? null) as ExcelJS.CellValue));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const preview = (file: Buffer, token = storeToken, name = 'decisions.xlsx') =>
  request(app).post(api(`${BASE}/import-preview`)).set(auth(token)).attach('file', file, name);
const commit = (body: object, token = storeToken) => post(`${BASE}/import-commit`, body, token);
const decide = (code: string, body: Row, token = storeToken) =>
  post(`${BASE}/${encodeURIComponent(code)}`, { category: 'GENERAL', reason: 'Stock committee review', ...body }, token);

interface Decision {
  decision_status: string; approval_status: string; decision_owner_id: string | number | null; decision_owner_name: string | null;
  approved_by_name: string | null; approved_at: string | null; linked_so_no: string | null; booked_qty: string;
  remarks: string | null; plan_date: string | null; actual_date: string | null; updated_at: string;
}
const decisionOf = async (code: string, category = 'GENERAL') => (await query<Decision>(
  `SELECT decision_status, approval_status, decision_owner_id, decision_owner_name, approved_by_name, approved_at,
          linked_so_no, booked_qty::text AS booked_qty, remarks,
          to_char(plan_date, 'YYYY-MM-DD') AS plan_date, to_char(actual_decision_date, 'YYYY-MM-DD') AS actual_date, updated_at
     FROM inventory_stock_decisions WHERE item_code = $1 AND category = $2`,
  [code, category],
))[0];
const historyOf = (code: string, category = 'GENERAL') => query<{ action_type: string; reason: string | null; new_status: string; changed_by_name: string | null }>(
  'SELECT action_type, reason, new_status, changed_by_name FROM inventory_stock_decision_audits WHERE item_code = $1 AND category = $2 ORDER BY id',
  [code, category],
);
const recordIdOf = async (code: string, category = 'GENERAL') =>
  Number((await query<{ id: string }>('SELECT id FROM inventory_items WHERE item_code = $1 AND category = $2', [code, category]))[0]!.id);
const userOf = async (employeeId: string) =>
  (await query<{ id: string; employee_name: string }>('SELECT id, employee_name FROM users WHERE employee_id = $1', [employeeId]))[0]!;

/** Everything a stock decision must leave alone: the registers, the item's stock, the ledger and the movements. */
const stockOf = async (code: string) => ({
  register: await query(
    `SELECT category, live_stock_qty::text, live_weight_kg::text, allocated_qty::text, available_qty::text, opening_stock_qty::text
       FROM inventory_items WHERE item_code = $1 ORDER BY category`, [code],
  ),
  item: await query('SELECT live_stock_qty::text FROM items WHERE item_code = $1', [code]),
  ledger: await query('SELECT COUNT(*)::int AS n FROM stock_ledger sl JOIN items i ON i.id = sl.item_id WHERE i.item_code = $1', [code]),
  movements: await query('SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE item_code = $1', [code]),
});

/** An item master row and its rows in the category registers (none: a register row no purchase item backs). */
async function mkStock(code: string, registers: Array<[string, number]>, linked = true): Promise<void> {
  let itemId: number | null = null;
  if (linked) {
    const r = await post('/items', {
      itemCode: code, itemDescription: `Decision test ${code}`, uomId, departmentId: deptId, costCentreId: ccId, standardRate: '10',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    itemId = Number(r.body.data.id);
  }
  for (const [category, qty] of registers) {
    await query(
      `INSERT INTO inventory_items (item_id, item_code, item_description, category, live_stock_qty, unit_price)
       VALUES ($1, $2, $3, $4, $5, 10)`,
      [itemId, code, `Decision test ${code}`, category, qty],
    );
  }
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  const routes = await import('../modules/inventory/movement-decision.routes.js');
  fingerprintOf = routes.importFingerprint as (rows: Row[]) => string;
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  app = createApp();
  const login = async (id: string, pw: string) => (await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw })).body.data.accessToken as string;
  adminToken = await login('10221', 'Admin@12345');
  const roles = (await get('/roles')).body.data as { id: number; code: string }[];
  const lookup = async (category: string, code: string, name: string) => {
    const r = await post(`/lookups/${category}`, { code, name });
    expect(r.status).toBe(201);
    return Number(r.body.data.id);
  };
  deptId = await lookup('DEPARTMENT', 'TMD-D', 'Decisions Dept');
  ccId = await lookup('COST_CENTRE', 'TMD-CC', 'Decisions Cost Centre');
  uomId = (await get('/lookups/options')).body.data.UOM[0].id;
  const mkUser = async (employeeId: string, role: string) => {
    const r = await post('/users', {
      employeeId, employeeName: `Decisions ${role}`, designation: 'test', departmentId: deptId,
      password: PASSWORD, mustChangePassword: false, roleIds: [roles.find((x) => x.code === role)!.id],
    });
    expect(r.status).toBe(201);
    return login(employeeId, PASSWORD);
  };
  storeToken = await mkUser('T-MD-STORE', 'STORE_USER');
  buyerToken = await mkUser('T-MD-BUYER', 'PURCHASE_USER');
  mgmtToken = await mkUser('T-MD-MGMT', 'MANAGEMENT');
  headToken = await mkUser('T-MD-HEAD', 'PURCHASE_HEAD');

  await mkStock('TMD-A', [['GENERAL', 100]]);
  await mkStock('TMD-B', [['RM', 50], ['FG', 20]]);
  await mkStock('TMD-C', [['GENERAL', 30]]);
  await mkStock('TMD-S', [['GENERAL', 40]]);
  await mkStock('TMD-G', [['GENERAL', 5]]);
  await mkStock('TMD-P', [['GENERAL', 12]]);
  await mkStock('TMD-U', [['GENERAL', 10]], false);
});

afterAll(async () => { await closeDb?.(); });

/* ── 1. Who may do what ──────────────────────────────────────────────────────── */

describe('who may set, import and approve stock decisions', () => {
  it('inventory.view reads the workspace; saving and importing need inventory.adjust', async () => {
    for (const token of [buyerToken, mgmtToken, headToken]) {
      expect((await get(`${BASE}?search=TMD-P`, token)).status).toBe(200);
      const saved = await decide('TMD-P', { decisionStatus: 'KEEP_IN_STOCK' }, token);
      expect(saved.status, JSON.stringify(saved.body)).toBe(403);
      expect((await preview(await sheet([{ 'Item Code': 'TMD-P', 'Decision Status': 'Keep in Stock' }]), token)).status).toBe(403);
      expect((await commit({ rows: [{ rowNumber: 2 }], fingerprint: 'x', reason: 'x' }, token)).status).toBe(403);
    }
    expect(await decisionOf('TMD-P')).toBeUndefined();

    const saved = await decide('TMD-P', { decisionStatus: 'KEEP_IN_STOCK' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await decisionOf('TMD-P'))!.decision_status).toBe('KEEP_IN_STOCK');
  });

  it('the owner is the signed-in user and the approval follows from the decision, whatever the body says', async () => {
    const store = await userOf('T-MD-STORE');
    const kept = await decide('TMD-P', { decisionStatus: 'REVIEW_REQUIRED', approvalStatus: 'APPROVED', decisionOwnerName: 'Somebody Else' });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(await decisionOf('TMD-P')).toMatchObject({
      decision_status: 'REVIEW_REQUIRED', approval_status: 'NOT_REQUIRED', decision_owner_name: store.employee_name,
    });
    expect(Number((await decisionOf('TMD-P'))!.decision_owner_id)).toBe(Number(store.id));

    const scrap = await decide('TMD-P', { decisionStatus: 'SCRAP_PROPOSAL', approvalStatus: 'APPROVED' });
    expect(scrap.status).toBe(200);
    expect(scrap.body.data.approvalStatus).toBe('PENDING');
    expect((await decisionOf('TMD-P'))!.approval_status).toBe('PENDING');
  });

  it('a decision needs the reason it is set for', async () => {
    for (const reason of [undefined, '', '   ']) {
      const r = await post(`${BASE}/TMD-P`, { category: 'GENERAL', decisionStatus: 'KEEP_IN_STOCK', ...(reason === undefined ? {} : { reason }) }, storeToken);
      expect(r.status).toBe(422);
    }
    expect((await decisionOf('TMD-P'))!.decision_status).toBe('SCRAP_PROPOSAL');
  });

  it('only a System Admin approves or rejects a scrap proposal', async () => {
    for (const token of [storeToken, headToken, mgmtToken, buyerToken]) {
      expect((await post(`${BASE}/TMD-P/approve`, { category: 'GENERAL' }, token)).status).toBe(403);
      expect((await post(`${BASE}/TMD-P/reject`, { category: 'GENERAL', reason: 'No' }, token)).status).toBe(403);
    }
    expect((await decisionOf('TMD-P'))!.approval_status).toBe('PENDING');
    const approved = await post(`${BASE}/TMD-P/approve`, { category: 'GENERAL' });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((await decisionOf('TMD-P'))!.approval_status).toBe('APPROVED');
  });
});

/* ── 2 + 3. The scrap approval, and no stock moves ───────────────────────────── */

describe('a scrap proposal and its approval', () => {
  it('waits for approval, is rejected only with a reason, is proposed again and approved; every step is recorded and no stock moves', async () => {
    const before = await stockOf('TMD-S');
    const admin = await userOf('10221');

    expect((await decide('TMD-S', { decisionStatus: 'SCRAP_PROPOSAL', remarks: 'Rusted, no demand' })).status).toBe(200);
    expect(await decisionOf('TMD-S')).toMatchObject({ decision_status: 'SCRAP_PROPOSAL', approval_status: 'PENDING' });

    expect((await post(`${BASE}/TMD-S/reject`, { category: 'GENERAL' })).status).toBe(422);
    expect((await post(`${BASE}/TMD-S/reject`, { category: 'GENERAL', reason: '  ' })).status).toBe(422);
    expect((await decisionOf('TMD-S'))!.approval_status).toBe('PENDING');

    const rejected = await post(`${BASE}/TMD-S/reject`, { category: 'GENERAL', reason: 'Can be reworked for the export order' });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    const afterReject = (await decisionOf('TMD-S'))!;
    expect(afterReject).toMatchObject({ decision_status: 'SCRAP_PROPOSAL', approval_status: 'REJECTED', approved_by_name: admin.employee_name });
    expect(afterReject.approved_at).toBeTruthy();
    expect((await historyOf('TMD-S')).at(-1)).toMatchObject({ action_type: 'REJECT', reason: 'Can be reworked for the export order' });
    const [rejectAudit] = await query<{ action: string; message: string }>(
      `SELECT action, message FROM audit_logs WHERE entity = 'inventory_decision' AND action = 'REJECT' ORDER BY id DESC LIMIT 1`,
    );
    expect(rejectAudit!.message).toContain('TMD-S');
    // Only a proposal waiting for approval is decided.
    expect((await post(`${BASE}/TMD-S/approve`, { category: 'GENERAL' })).status).toBe(409);

    // Proposed again: it waits again, and the old verdict no longer stands on it.
    expect((await decide('TMD-S', { decisionStatus: 'SCRAP_PROPOSAL', remarks: 'Rework not possible' })).status).toBe(200);
    expect(await decisionOf('TMD-S')).toMatchObject({ approval_status: 'PENDING', approved_by_name: null, approved_at: null });

    // An approval against what the admin saw: a proposal changed since is refused.
    const listed = (await get(`${BASE}?search=TMD-S`)).body.data[0] as { decision_updated_at: string };
    const stale = await post(`${BASE}/TMD-S/approve`, { category: 'GENERAL', decisionUpdatedAt: '2026-01-01T00:00:00.000Z' });
    expect(stale.status).toBe(409);
    const approved = await post(`${BASE}/TMD-S/approve`, { category: 'GENERAL', decisionUpdatedAt: listed.decision_updated_at, reason: 'Committee minute 14' });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(await decisionOf('TMD-S')).toMatchObject({ approval_status: 'APPROVED', approved_by_name: admin.employee_name });
    expect((await historyOf('TMD-S')).map((h) => h.action_type)).toEqual(['CREATE', 'REJECT', 'UPDATE', 'APPROVE']);
    const approveAudits = await query(`SELECT 1 FROM audit_logs WHERE entity = 'inventory_decision' AND action = 'APPROVE' AND message LIKE '%TMD-S%'`);
    expect(approveAudits.length).toBe(1);

    // A decision that is no scrap proposal has nothing to approve.
    expect((await decide('TMD-C', { decisionStatus: 'KEEP_IN_STOCK' })).status).toBe(200);
    expect((await post(`${BASE}/TMD-C/approve`, { category: 'GENERAL' })).status).toBe(409);

    // A scrap proposal imported from a file moves nothing either.
    const file = await preview(await sheet([{ 'Item Code': 'TMD-S', Category: 'GENERAL', 'Decision Status': 'Scrap Proposal', 'Remarks (SO No. and Qty)': 'Imported proposal' }]));
    expect(file.status, JSON.stringify(file.body)).toBe(200);
    const imported = await commit({ rows: file.body.data.rows, fingerprint: file.body.data.fingerprint, reason: 'Monthly review' });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(await decisionOf('TMD-S')).toMatchObject({ approval_status: 'PENDING', remarks: 'Imported proposal' });

    expect(await stockOf('TMD-S')).toEqual(before);
  });
});

/* ── 4–6. The import ─────────────────────────────────────────────────────────── */

describe('the decision import', () => {
  it('previews every row it would save with a fingerprint, and the commit saves exactly those', async () => {
    const file = await sheet([
      { 'Item Code': 'TMD-A', 'Decision Status': 'Keep in Stock', 'Actual Date': '20/11/2026' },
      { 'Item Code': 'TMD-B', Category: 'RM', 'Decision Status': 'Booked in Open Order', 'Linked SO No.': 'SO/0683/26-27', 'Booked Qty': 10, 'Plan Date': '2026-12-01' },
      { 'Item Code': 'TMD-C', 'Decision Status': 'Use / Consume / Transfer', 'Plan Date': new Date(Date.UTC(2026, 11, 5)) },
    ]);
    const p = await preview(file);
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ totalRows: 3, changedRowsCount: 3, rejectedRowsCount: 0, skippedRowsCount: 0 });
    expect(p.body.data.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(p.body.data.rows.map((r: Row) => [r.rowNumber, r.itemCode, r.category, r.decisionStatus])).toEqual([
      [2, 'TMD-A', 'GENERAL', 'KEEP_IN_STOCK'], [3, 'TMD-B', 'RM', 'BOOKED_IN_ORDER'], [4, 'TMD-C', 'GENERAL', 'CONSUME_TRANSFER'],
    ]);

    // The reason is the user's own; there is no default.
    expect((await commit({ rows: p.body.data.rows, fingerprint: p.body.data.fingerprint })).status).toBe(422);
    const c = await commit({ rows: p.body.data.rows, fingerprint: p.body.data.fingerprint, reason: 'Monthly stock committee' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data).toMatchObject({ committedCount: 3, skippedCount: 0 });
    expect(await decisionOf('TMD-A')).toMatchObject({ decision_status: 'KEEP_IN_STOCK', actual_date: '2026-11-20' });
    expect(await decisionOf('TMD-B', 'RM')).toMatchObject({ decision_status: 'BOOKED_IN_ORDER', linked_so_no: 'SO/0683/26-27', plan_date: '2026-12-01' });
    expect(Number((await decisionOf('TMD-B', 'RM'))!.booked_qty)).toBe(10);
    expect(await decisionOf('TMD-B', 'FG')).toBeUndefined();
    expect(await decisionOf('TMD-C')).toMatchObject({ decision_status: 'CONSUME_TRANSFER', plan_date: '2026-12-05' });
    expect((await historyOf('TMD-A')).at(-1)).toMatchObject({ action_type: 'IMPORT', reason: 'Monthly stock committee' });
  });

  it('refuses rows edited after the preview (409), and saves nothing', async () => {
    const p = await preview(await sheet([{ 'Item Code': 'TMD-A', 'Decision Status': 'Review Required' }]));
    expect(p.status).toBe(200);
    const edited = p.body.data.rows.map((r: Row) => ({ ...r, decisionStatus: 'SCRAP_PROPOSAL' }));
    const r = await commit({ rows: edited, fingerprint: p.body.data.fingerprint, reason: 'Edited in the browser' });
    expect(r.status).toBe(409);
    expect((await decisionOf('TMD-A'))!.decision_status).toBe('KEEP_IN_STOCK');
  });

  it("checks every row again at commit with the preview's rules, naming the rows, even when the fingerprint matches", async () => {
    const recA = await recordIdOf('TMD-A');
    const recC = await recordIdOf('TMD-C');
    const base = { reviewWeek: '', planDate: null, actualDecisionDate: null, linkedSoNo: '', bookedQty: 0, remarks: '', decisionUpdatedAt: null };
    const cases: Array<[Row, string]> = [
      [{ ...base, rowNumber: 7, recordId: recA, itemCode: 'TMD-A', category: 'GENERAL', decisionStatus: 'BOOKED_IN_ORDER', bookedQty: 5 }, 'Sales Order'],
      [{ ...base, rowNumber: 8, recordId: recC, itemCode: 'TMD-C', category: 'GENERAL', decisionStatus: 'BOOKED_IN_ORDER', linkedSoNo: 'SO/1', bookedQty: 31 }, 'more than the live stock (30)'],
      [{ ...base, rowNumber: 9, recordId: null, itemCode: 'TMD-B', category: '', decisionStatus: 'KEEP_IN_STOCK' }, 'more than one category (FG, RM)'],
      [{ ...base, rowNumber: 10, recordId: recA, itemCode: 'TMD-A', category: 'GENERAL', decisionStatus: 'MAYBE' }, 'is not one of'],
      [{ ...base, rowNumber: 11, recordId: null, itemCode: 'TMD-NOPE', category: 'GENERAL', decisionStatus: 'KEEP_IN_STOCK' }, 'not in the GENERAL stock register'],
      [{ ...base, rowNumber: 12, recordId: recC, itemCode: 'TMD-A', category: 'GENERAL', decisionStatus: 'KEEP_IN_STOCK' }, `Record ID ${recC} is not item TMD-A`],
      [{ ...base, rowNumber: 13, recordId: recA, itemCode: 'TMD-A', category: 'GENERAL', decisionStatus: 'KEEP_IN_STOCK', linkedSoNo: 'SO/2', bookedQty: 1 }, 'Only Booked in Open Order holds a booking'],
    ];
    for (const [row, reason] of cases) {
      const r = await commit({ rows: [row], fingerprint: fingerprintOf([row]), reason: 'Forged rows' });
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.message).toContain('nothing was imported');
      expect(r.body.error.issues[0].message).toContain(`Row ${row.rowNumber}`);
      expect(r.body.error.issues[0].message).toContain(reason);
    }
    expect((await decisionOf('TMD-A'))!.decision_status).toBe('KEEP_IN_STOCK');
    expect((await decisionOf('TMD-C'))!.decision_status).toBe('CONSUME_TRANSFER');
    expect(await decisionOf('TMD-B', 'FG')).toBeUndefined();

    // The preview shows the very same reasons.
    const p = await preview(await sheet([
      { 'Item Code': 'TMD-A', 'Decision Status': 'Booked in Open Order', 'Booked Qty': 5 },
      { 'Item Code': 'TMD-B', 'Decision Status': 'Keep in Stock' },
      { 'Item Code': 'TMD-C', 'Decision Status': 'Keep', 'Plan Date': '31-02-2026' },
    ]));
    expect(p.status).toBe(200);
    expect(p.body.data.rows).toEqual([]);
    expect(p.body.data.rejectedRows.map((r: Row) => r.rowNumber)).toEqual([2, 3, 4]);
    expect(p.body.data.rejectedRows[0].reason).toContain('Sales Order');
    expect(p.body.data.rejectedRows[1].reason).toContain('more than one category');
    expect(p.body.data.rejectedRows[2].reason).toContain('is not a date');
  });

  it('refuses two rows for one item and category, in the preview and at commit', async () => {
    const p = await preview(await sheet([
      { 'Item Code': 'TMD-A', 'Decision Status': 'Review Required' },
      { 'Item Code': 'TMD-C', 'Decision Status': 'Review Required' },
      { 'Item Code': 'TMD-A', Category: 'general', 'Decision Status': 'Keep in Stock' },
    ]));
    expect(p.status).toBe(200);
    expect(p.body.data.rows.map((r: Row) => r.itemCode)).toEqual(['TMD-C']);
    expect(p.body.data.rejectedRows.map((r: Row) => r.rowNumber)).toEqual([2, 4]);
    expect(p.body.data.rejectedRows[0].reason).toContain('more than once (rows 2, 4)');

    const recA = await recordIdOf('TMD-A');
    const row = (rowNumber: number, decisionStatus: string) => ({
      rowNumber, recordId: recA, itemCode: 'TMD-A', category: 'GENERAL', decisionStatus, reviewWeek: '', planDate: null,
      actualDecisionDate: null, linkedSoNo: '', bookedQty: 0, remarks: '', decisionUpdatedAt: null,
    });
    const rows = [row(2, 'REVIEW_REQUIRED'), row(4, 'SCRAP_PROPOSAL')];
    const r = await commit({ rows, fingerprint: fingerprintOf(rows), reason: 'Forged duplicate' });
    expect(r.status).toBe(422);
    expect(r.body.error.issues.map((i: { message: string }) => i.message.slice(0, 5))).toEqual(['Row 2', 'Row 4']);
    expect((await decisionOf('TMD-A'))!.decision_status).toBe('KEEP_IN_STOCK');
  });

  it('skips an item with no purchase item with its reason, and never aborts the import', async () => {
    const p = await preview(await sheet([
      { 'Item Code': 'TMD-U', 'Decision Status': 'Scrap Proposal' },
      { 'Item Code': 'TMD-A', 'Decision Status': 'Review Required' },
    ]));
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data.skippedRows).toEqual([expect.objectContaining({ rowNumber: 2, itemCode: 'TMD-U' })]);
    expect(p.body.data.skippedRows[0].reason).toContain('not linked to a purchase item');
    expect(p.body.data.rows.map((r: Row) => r.itemCode)).toEqual(['TMD-A']);

    // The unlinked row reaching the commit (unlinked after the preview) is left out, the rest is saved.
    const unlinked = {
      rowNumber: 2, recordId: await recordIdOf('TMD-U'), itemCode: 'TMD-U', category: 'GENERAL', decisionStatus: 'SCRAP_PROPOSAL',
      reviewWeek: '', planDate: null, actualDecisionDate: null, linkedSoNo: '', bookedQty: 0, remarks: '', decisionUpdatedAt: null,
    };
    const rows = [unlinked, ...p.body.data.rows];
    const c = await commit({ rows, fingerprint: fingerprintOf(rows), reason: 'Quarterly review' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data).toMatchObject({ committedCount: 1, skippedCount: 1 });
    expect(c.body.data.skipped[0]).toMatchObject({ rowNumber: 2, itemCode: 'TMD-U' });
    expect((await decisionOf('TMD-A'))!.decision_status).toBe('REVIEW_REQUIRED');
    expect(await decisionOf('TMD-U')).toBeUndefined();
  });

  it('refuses the commit (409) when a decision it changes was saved after the preview, naming the row', async () => {
    const p = await preview(await sheet([
      { 'Item Code': 'TMD-A', 'Decision Status': 'Keep in Stock' },
      { 'Item Code': 'TMD-C', 'Decision Status': 'Keep in Stock' },
    ]));
    expect(p.status).toBe(200);
    expect(p.body.data.rows.length).toBe(2);
    expect((await decide('TMD-C', { decisionStatus: 'SCRAP_PROPOSAL', remarks: 'Saved meanwhile' })).status).toBe(200);

    const r = await commit({ rows: p.body.data.rows, fingerprint: p.body.data.fingerprint, reason: 'Stale file' });
    expect(r.status).toBe(409);
    expect(r.body.error.message).toContain('row 3');
    expect(r.body.error.message).toContain('nothing was imported');
    expect((await decisionOf('TMD-C'))).toMatchObject({ decision_status: 'SCRAP_PROPOSAL', remarks: 'Saved meanwhile' });
    expect((await decisionOf('TMD-A'))!.decision_status).toBe('REVIEW_REQUIRED');
  });

  it('refuses an upload that did not arrive whole as the upload, not as a server error', async () => {
    const r = await request(app).post(api(`${BASE}/import-preview`)).set(auth(storeToken))
      .set('Content-Type', 'multipart/form-data; boundary=zolexboundary')
      .send('--zolexboundary\r\nContent-Disposition: form-data; name="file"; filename="d.xlsx"\r\nContent-Type: application/octet-stream\r\n\r\nPK partial');
    // Production, 2026-10-28: 500 "Unexpected end of form".
    expect(r.status).toBe(422);
    expect(r.body.error.message).toContain('did not arrive completely');
    const notAWorkbook = await preview(Buffer.from('not a workbook'), storeToken, 'decisions.xlsx');
    expect(notAWorkbook.status).toBe(422);
    expect(notAWorkbook.body.error.message).toContain('could not be read');
  });
});

/* ── 7. The export ───────────────────────────────────────────────────────────── */

describe('the decision export', () => {
  it('keeps text a spreadsheet would run as a formula as text, and writes dates as YYYY-MM-DD', async () => {
    await query(`UPDATE inventory_items SET item_description = $1, main_group = '@SUM(A1)' WHERE item_code = 'TMD-G'`, ['=HYPERLINK("http://example.invalid","x")']);
    expect((await decide('TMD-G', { decisionStatus: 'REVIEW_REQUIRED', remarks: '+1+2', reviewWeek: '-W3', planDate: '2026-12-24' })).status).toBe(200);

    const r = await get(`${BASE}/export?format=csv&search=TMD-G`);
    expect(r.status, r.text).toBe(200);
    const line = r.text.split('\r\n').find((l) => l.startsWith('TMD-G,'))!;
    expect(line).toContain(`"'=HYPERLINK(""http://example.invalid"",""x"")"`);
    expect(line).toContain(",'@SUM(A1),");
    expect(line).toContain(",'-W3,2026-12-24,");
    expect(line).toContain(",'+1+2,");
    expect(line).not.toMatch(/,[=+\-@]/);
  });

  it('a re-import of its own export, CSV or Excel, changes nothing', async () => {
    for (const format of ['csv', 'xlsx'] as const) {
      const exported = await request(app).get(api(`${BASE}/export?format=${format}&search=TMD-B`)).set(auth(adminToken))
        .buffer(true).parse((res, cb) => {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () => cb(null, Buffer.concat(parts)));
        });
      expect(exported.status).toBe(200);
      const p = await preview(exported.body as Buffer, storeToken, `export.${format}`);
      expect(p.status, JSON.stringify(p.body)).toBe(200);
      // RM is booked with its Sales Order in the remarks column; FG has no decision yet.
      expect(p.body.data).toMatchObject({ totalRows: 2, unchangedRowsCount: 2, changedRowsCount: 0, rejectedRowsCount: 0 });
    }
  });
});

/* ── 7. A booking belongs to Booked in Open Order only ───────────────────────── */

const listRow = async (code: string, extra = '') => (await get(`${BASE}?search=${code}${extra}`)).body.data as Row[];
const exportOf = (code: string) => request(app).get(api(`${BASE}/export?format=csv&search=${code}`)).set(auth(adminToken))
  .buffer(true).parse((res, cb) => {
    const parts: Buffer[] = [];
    res.on('data', (c: Buffer) => parts.push(c));
    res.on('end', () => cb(null, Buffer.concat(parts)));
  });

// 2026-11-23: the screen hid the Sales Order No. and quantity once the decision moved away from Booked,
// but still sent what they held, so the item went on counting as booked.
describe('a booking belongs to Booked in Open Order only', () => {
  it('a decision changed away from Booked is saved without the booking the screen still sent, and stops counting as booked', async () => {
    await mkStock('TMD-K', [['GENERAL', 25]]);
    expect((await decide('TMD-K', { decisionStatus: 'BOOKED_IN_ORDER', linkedSoNo: 'SO/0701/26-27', bookedQty: 6 })).status).toBe(200);
    const booked = (await listRow('TMD-K'))[0];
    expect(booked).toMatchObject({ demand_status: 'BOOKED', linked_so_no: 'SO/0701/26-27' });
    expect(Number(booked.booked_qty)).toBe(6);

    // The body the screen sent: Keep in Stock, with the hidden booking still in it.
    const r = await decide('TMD-K', { decisionStatus: 'KEEP_IN_STOCK', linkedSoNo: 'SO/0701/26-27', bookedQty: 6 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const saved = await decisionOf('TMD-K');
    expect(saved).toMatchObject({ decision_status: 'KEEP_IN_STOCK', linked_so_no: null });
    expect(Number(saved!.booked_qty)).toBe(0);
    const kept = (await listRow('TMD-K'))[0];
    expect(kept).toMatchObject({ demand_status: 'UNBOOKED', linked_so_no: '' });
    expect(Number(kept.booked_qty)).toBe(0);
    expect(await listRow('TMD-K', '&demandStatus=BOOKED')).toEqual([]);

    // The history shows the booking released.
    const last = (await query<{ previous_so_no: string | null; new_so_no: string | null; previous_booked_qty: string; new_booked_qty: string }>(
      `SELECT previous_so_no, new_so_no, previous_booked_qty::text, new_booked_qty::text
         FROM inventory_stock_decision_audits WHERE item_code = 'TMD-K' ORDER BY id DESC LIMIT 1`,
    ))[0]!;
    expect(last).toMatchObject({ previous_so_no: 'SO/0701/26-27', new_so_no: null });
    expect([Number(last.previous_booked_qty), Number(last.new_booked_qty)]).toEqual([6, 0]);
  });

  it('counts a booking left on any other decision as no booking, and a re-import of the export leaves the row alone', async () => {
    await mkStock('TMD-L', [['GENERAL', 8]]);
    expect((await decide('TMD-L', { decisionStatus: 'REVIEW_REQUIRED' })).status).toBe(200);
    // A row as the screen saved it before the fix: Review Required, still carrying a Sales Order No. and quantity.
    await query(`UPDATE inventory_stock_decisions SET linked_so_no = 'SO/OLD', booked_qty = 3 WHERE item_code = 'TMD-L'`);

    const row = (await listRow('TMD-L'))[0];
    expect(row).toMatchObject({ decision_status: 'REVIEW_REQUIRED', demand_status: 'UNBOOKED', linked_so_no: '' });
    expect(Number(row.booked_qty)).toBe(0);
    expect(await listRow('TMD-L', '&demandStatus=BOOKED')).toEqual([]);
    const demand = (await get(`${BASE}/summary?search=TMD-L`)).body.data.kpis.demand;
    expect(demand).toMatchObject({ bookedItemsCount: 0, totalBookedQty: 0, unbookedItemsCount: 1 });

    const exported = await exportOf('TMD-L');
    expect(exported.status).toBe(200);
    const p = await preview(exported.body as Buffer, storeToken, 'export.csv');
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ totalRows: 1, unchangedRowsCount: 1, changedRowsCount: 0, rejectedRowsCount: 0 });
  });

  it('refuses an import row that books stock on another decision, saying how to correct it', async () => {
    await mkStock('TMD-M', [['GENERAL', 9]]);
    await mkStock('TMD-N', [['GENERAL', 9]]);
    const p = await preview(await sheet([
      { 'Item Code': 'TMD-M', 'Decision Status': 'Keep in Stock', 'Linked SO No.': 'SO/0702/26-27', 'Booked Qty': 4 },
      { 'Item Code': 'TMD-N', 'Decision Status': 'Scrap Proposal', 'Booked Qty': 2 },
    ]));
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ totalRows: 2, changedRowsCount: 0, rejectedRowsCount: 2 });
    expect(p.body.data.rejectedRows.map((r: Row) => r.rowNumber)).toEqual([2, 3]);
    expect(p.body.data.rejectedRows[0].reason).toContain('its decision is Keep in Stock');
    expect(p.body.data.rejectedRows[1].reason).toContain('its decision is Scrap Proposal');
    expect(p.body.data.rejectedRows[0].reason).toContain('clear the Sales Order No. and Booked Qty, or set the decision to Booked in Open Order');
    expect(await decisionOf('TMD-M')).toBeUndefined();
    expect(await decisionOf('TMD-N')).toBeUndefined();
  });
});

describe('the as-of date', () => {
  it('defaults to the date in India, not the UTC date (which is still yesterday until 05:30 IST)', async () => {
    const { kolkataToday } = await import('../core/http.js');
    expect(kolkataToday(new Date('2026-11-22T18:29:59.999Z'))).toBe('2026-11-22');
    expect(kolkataToday(new Date('2026-11-22T18:30:00.000Z'))).toBe('2026-11-23');
    expect(kolkataToday(new Date('2026-11-23T12:00:00.000Z'))).toBe('2026-11-23');

    // 01:30 IST two days ago, when India is a day ahead of UTC. (Earlier than the sign-in, so the session holds.)
    const at = new Date(Date.now() - 2 * 86_400_000);
    at.setUTCHours(20, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, now: at });
    try {
      for (const path of [`${BASE}/summary?search=TMD-A`, `${BASE}?search=TMD-A`]) {
        const r = await get(path);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        const asOf = path.includes('/summary') ? r.body.data.asOfDate : r.body.meta.asOfDate;
        expect(asOf, path).toBe(kolkataToday(at));
        expect(asOf, path).not.toBe(at.toISOString().slice(0, 10));
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
