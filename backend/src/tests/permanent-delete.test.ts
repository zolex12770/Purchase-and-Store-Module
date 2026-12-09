/**
 * p7-del — owner directive 3-Dec-2026, items 6 and 7.
 *
 *  A. Purchase Order → "Indent Pending For PO" (GET /indents/pending-lines?scope=po, and every call
 *     by a user without indent.view) lists ONLY genuinely pending indent lines: approved, open, pending
 *     quantity above zero, the indent neither cancelled, rejected, closed nor short-closed. A line the
 *     importer closes (Purchase FMS column BE = CLOSE sets purchase_indent_lines.is_closed) drops out.
 *     One row per indent line: a repeated item stays two rows.
 *  B. Permanent delete, Admin only (/admin/permanent-delete/:type/:id): 403 for everyone else; the
 *     document number typed to confirm; refused while another document depends on it; a document that
 *     moved stock only once its own cancel / reverse netted it to zero (stock unchanged); a full JSON
 *     snapshot in audit_logs; a tombstone (migration 108) with the item codes; nothing written on a refusal.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';
import { hashPassword } from '../auth/tokens.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let adminUserId = 0;
let hodToken = '';
let buyerToken = '';
let headToken = '';
let storeToken = '';
let poOnlyToken = '';
let departmentId = 0;
let costCentreId = 0;
let indentTypeId = 0;
let supplierId = 0;
let uomId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const uid = () => crypto.randomBytes(3).toString('hex').toUpperCase();

async function signIn(employeeId: string, password: string): Promise<string> {
  const r = await request(app).post(api('/auth/login')).send({ employeeId, password });
  if (r.status !== 200) throw new Error(`sign in ${employeeId}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.accessToken as string;
}

async function makeUser(prefix: string, roleCode: string, dept: number | null): Promise<{ id: number; token: string }> {
  const emp = `${prefix}-${uid()}`;
  const hash = await hashPassword('Password@123');
  const [u] = await query<Json>(
    `INSERT INTO users (employee_id, employee_name, password_hash, is_active, department_id)
     VALUES ($1, $2, $3, true, $4) RETURNING id`,
    [emp, `${prefix} User ${emp}`, hash, dept],
  );
  const [role] = await query<Json>('SELECT id FROM roles WHERE code = $1', [roleCode]);
  if (!role) throw new Error(`no role ${roleCode}`);
  await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [Number(u!.id), Number(role.id)]);
  return { id: Number(u!.id), token: await signIn(emp, 'Password@123') };
}

async function mkItem(label: string, qcRequired = false): Promise<{ id: number; code: string }> {
  const code = `TPD-${label}-${uid()}`;
  const [r] = await query<Json>(
    `INSERT INTO items (item_code, item_description, indent_type_id, indent_type_source, uom_id, is_active, qc_required)
     VALUES ($1, $2, $3, 'SHEET', $4, true, $5) RETURNING id`,
    [code, `Permanent delete test ${label}`, indentTypeId, uomId, qcRequired],
  );
  return { id: Number(r!.id), code };
}

interface Doc { id: number; no: string; lineIds: number[] }

/** An ERP indent: submitted and approved by the department's HOD unless told otherwise. */
async function mkIndent(lines: { itemId: number; qty: number }[], opts: { submit?: boolean; approve?: boolean } = {}): Promise<Doc> {
  const res = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId, departmentId, costCentreId, requiredByDate: '2027-01-31', submit: opts.submit ?? true,
    lines: lines.map((l) => ({ itemId: l.itemId, indentQty: l.qty })),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = Number(res.body.data.id);
  if ((opts.submit ?? true) && (opts.approve ?? true)) {
    const ap = await request(app).post(api(`/indents/${id}/approve`)).set(auth(hodToken)).send({});
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
  }
  const [h] = await query<Json>('SELECT indent_no FROM purchase_indent_headers WHERE id = $1', [id]);
  const ls = await query<Json>('SELECT id FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no, id', [id]);
  return { id, no: String(h!.indent_no), lineIds: ls.map((l) => Number(l.id)) };
}

/** An issued (OPEN) purchase order drawing on indent lines. */
async function mkPo(lines: { itemId: number; qty: number; indentLineId: number }[]): Promise<Doc> {
  const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    supplierId, deliveryDate: '2099-12-31', issue: true,
    lines: lines.map((l) => ({ itemId: l.itemId, poQty: l.qty, rate: 10, sources: [{ indentLineId: l.indentLineId, consumedQty: l.qty }] })),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = Number(res.body.data.id);
  const [h] = await query<Json>('SELECT po_no FROM purchase_order_headers WHERE id = $1', [id]);
  const ls = await query<Json>('SELECT id FROM purchase_order_lines WHERE po_id = $1 ORDER BY line_no, id', [id]);
  return { id, no: String(h!.po_no), lineIds: ls.map((l) => Number(l.id)) };
}

async function grnDirect(itemId: number, qty: string): Promise<{ id: number; no: string }> {
  const r = await request(app).post(api('/grn')).set(auth(adminToken))
    .send({ mode: 'DIRECT', supplierId, post: true, lines: [{ itemId, grnQty: qty, rate: '10' }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { id: Number(r.body.data.id), no: String(r.body.data.grn_no) };
}

async function grnAgainstPo(poLineId: number, qty: string): Promise<{ id: number; no: string }> {
  const r = await request(app).post(api('/grn')).set(auth(adminToken))
    .send({ mode: 'PO', post: true, lines: [{ poLineId, grnQty: qty }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { id: Number(r.body.data.id), no: String(r.body.data.grn_no) };
}

const cancelGrn = async (id: number) => {
  const r = await request(app).post(api(`/grn/${id}/cancel`)).set(auth(adminToken)).send({ reason: 'Entered by mistake' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};

const plan = (type: string, id: number, token = adminToken) =>
  request(app).get(api(`/admin/permanent-delete/${type}/${id}`)).set(auth(token));
const del = (type: string, id: number, confirmNo: string, token = adminToken, reason = 'Test document entered by mistake') =>
  request(app).post(api(`/admin/permanent-delete/${type}/${id}`)).set(auth(token)).send({ confirmNo, reason });

const count = async (sql: string, params: unknown[] = []) => Number((await query<{ n: string }>(sql, params))[0]!.n);
const tombstones = () => count('SELECT COUNT(*) AS n FROM deleted_document_tombstones');
const deleteAudits = () => count(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'DELETE' AND before_data->>'kind' = 'PERMANENT_DELETE_SNAPSHOT'`);
const exists = async (table: string, id: number) => (await count(`SELECT COUNT(*) AS n FROM ${table} WHERE id = $1`, [id])) === 1;
const stockOf = async (itemId: number) => {
  const [r] = await query<{ live: string; ledger: string; n: string }>(
    `SELECT i.live_stock_qty::text AS live,
            (SELECT COALESCE(SUM(inward_qty - outward_qty), 0) FROM stock_ledger WHERE item_id = i.id)::text AS ledger,
            (SELECT COUNT(*) FROM stock_ledger WHERE item_id = i.id)::text AS n
       FROM items i WHERE i.id = $1`, [itemId]);
  return { live: Number(r!.live), ledger: Number(r!.ledger), rows: Number(r!.n) };
};

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  app = await createApp();
  adminToken = await signIn('10221', 'Admin@12345');
  adminUserId = Number((await query<Json>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  // A fresh database gets the HOD role from seedSystem after migration 050's grant ran: grant it as 050 does.
  await query(`INSERT INTO roles (code, name, description, is_system, is_active)
    SELECT 'HOD', 'Department HOD', 'Department HOD', false, true WHERE NOT EXISTS (SELECT 1 FROM roles WHERE code = 'HOD')`);
  await query(`INSERT INTO role_permissions (role_id, permission_id)
    SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN ('indent.view', 'indent.approve', 'indent.reject', 'indent.print')
     WHERE r.code = 'HOD' ON CONFLICT DO NOTHING`);
  // A user who reaches the PO subtab with po.create alone (no indent.view).
  await query(`INSERT INTO roles (code, name, description, is_system, is_active) VALUES ('T_PO_ONLY', 'PO only', 'test', false, true)`);
  await query(`INSERT INTO role_permissions (role_id, permission_id)
    SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN ('po.view', 'po.create') WHERE r.code = 'T_PO_ONLY'`);

  const [dept] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', $1, $2, true) RETURNING id", [`D-${uid()}`, `Maintenance ${uid()}`]);
  departmentId = Number(dept!.id);
  const [cc] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('COST_CENTRE', $1, $2, true) RETURNING id", [`CC-${uid()}`, `CC ${uid()}`]);
  costCentreId = Number(cc!.id);
  const [it] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', $1, $2, true) RETURNING id", [`IT-${uid()}`, `Consumable ${uid()}`]);
  indentTypeId = Number(it!.id);
  uomId = Number((await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1"))[0]!.id);
  const [s] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no, city, state)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z5', 'Pune', 'Maharashtra') RETURNING id`, [`S-${uid()}`, `Supplier ${uid()}`]);
  supplierId = Number(s!.id);

  const hod = await makeUser('PDHOD', 'HOD', departmentId);
  hodToken = hod.token;
  await query("UPDATE lookups SET extra = jsonb_build_object('hodUserId', $1::text) WHERE id = $2", [hod.id, departmentId]);
  buyerToken = (await makeUser('PDBUY', 'PURCHASE_USER', null)).token;
  headToken = (await makeUser('PDHEAD', 'PURCHASE_HEAD', null)).token;
  storeToken = (await makeUser('PDSTORE', 'STORE_USER', null)).token;
  poOnlyToken = (await makeUser('PDPO', 'T_PO_ONLY', null)).token;
}, 180_000);

afterAll(async () => { await closeDb?.(); });

/* ── A. Indent Pending For PO ─────────────────────────────────────────────────── */

describe('Purchase Order → Indent Pending For PO lists only genuinely pending lines', () => {
  const ids: Record<string, number> = {};
  let repeated: Doc;

  const pendingRows = async (token: string, extra = '') => {
    const r = await request(app).get(api(`/indents/pending-lines?departmentId=${departmentId}&pageSize=200${extra}`)).set(auth(token));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { rows: r.body.data as Json[], meta: r.body.meta as Json };
  };

  beforeAll(async () => {
    const a = await mkItem('PA');
    const b = await mkItem('PB');
    // Listed: approved, nothing ordered.
    ids.open = (await mkIndent([{ itemId: a.id, qty: 10 }])).lineIds[0]!;
    // Listed: partly ordered (6 of 10 pending).
    const part = await mkIndent([{ itemId: a.id, qty: 10 }]);
    ids.partial = part.lineIds[0]!;
    await mkPo([{ itemId: a.id, qty: 4, indentLineId: ids.partial }]);
    // Listed twice: the same item on two lines of one indent.
    repeated = await mkIndent([{ itemId: b.id, qty: 5 }, { itemId: b.id, qty: 3 }]);
    // Not listed: fully ordered.
    const full = await mkIndent([{ itemId: a.id, qty: 2 }]);
    ids.full = full.lineIds[0]!;
    await mkPo([{ itemId: a.id, qty: 2, indentLineId: ids.full }]);
    // Not listed: a line short-closed in the ERP.
    const sc = await mkIndent([{ itemId: a.id, qty: 7 }, { itemId: b.id, qty: 1 }]);
    ids.shortClosed = sc.lineIds[0]!;
    ids.shortClosedSibling = sc.lineIds[1]!;
    const close = await request(app).post(api(`/indents/${sc.id}/lines/${ids.shortClosed}/short-close`)).set(auth(adminToken)).send({ reason: 'Bought locally' });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    // Not listed: a line the importer closed (Purchase FMS column BE = CLOSE sets is_closed).
    const imp = await mkIndent([{ itemId: a.id, qty: 9 }]);
    ids.importerClosed = imp.lineIds[0]!;
    await query(`UPDATE purchase_indent_lines SET is_closed = TRUE, closed_reason = 'FMS_CLOSE' WHERE id = $1`, [ids.importerClosed]);
    // Not listed: a close reason written without the flag (defensive: closed_reason set = closed).
    const rsn = await mkIndent([{ itemId: a.id, qty: 5 }]);
    ids.reasonOnly = rsn.lineIds[0]!;
    await query(`UPDATE purchase_indent_lines SET closed_reason = 'FMS_CLOSE' WHERE id = $1`, [ids.reasonOnly]);
    // Not listed: indent header closed, cancelled or rejected (as the importer or the workflow leaves them).
    for (const [key, status] of [['closedIndent', 'CLOSED'], ['cancelledIndent', 'CANCELLED'], ['rejectedIndent', 'REJECTED']] as const) {
      const d = await mkIndent([{ itemId: a.id, qty: 3 }]);
      ids[key] = d.lineIds[0]!;
      await query(`UPDATE purchase_indent_headers SET status = $1, rejection_reason = CASE WHEN $1 = 'REJECTED' THEN 'Not required' ELSE rejection_reason END
                    WHERE id = $2`, [status, d.id]);
    }
    // Not listed: awaiting HOD approval, or still a draft.
    ids.pendingHod = (await mkIndent([{ itemId: a.id, qty: 4 }], { approve: false })).lineIds[0]!;
    ids.draft = (await mkIndent([{ itemId: a.id, qty: 4 }], { submit: false })).lineIds[0]!;
  });

  it('scope po: approved, open lines with pending quantity only; a repeated item stays two rows', async () => {
    const { rows, meta } = await pendingRows(buyerToken, '&scope=po');
    expect(meta.scope).toBe('po');
    const listed = rows.map((r) => Number(r.indent_line_id)).sort((x, y) => x - y);
    const expected = [ids.open!, ids.partial!, repeated.lineIds[0]!, repeated.lineIds[1]!, ids.shortClosedSibling!].sort((x, y) => x - y);
    expect(listed).toEqual(expected);
    const partial = rows.find((r) => Number(r.indent_line_id) === ids.partial)!;
    expect(Number(partial.pending_po_qty)).toBe(6);
    const rep = rows.filter((r) => Number(r.indent_id) === repeated.id).map((r) => Number(r.pending_po_qty)).sort();
    expect(rep).toEqual([3, 5]);
    for (const r of rows) {
      expect(Number(r.pending_po_qty)).toBeGreaterThan(0);
      expect(r.is_closed).toBe(false);
      expect(r.approval_state).toBe('APPROVED');
    }
  });

  it('a view asked for is ignored in scope po: the subtab cannot list closed, cancelled or rejected lines', async () => {
    for (const view of ['CANCELLED', 'CLOSED', 'REJECTED', 'ALL', 'FULLY_ORDERED']) {
      const { rows } = await pendingRows(buyerToken, `&scope=po&view=${view}`);
      expect(rows.map((r) => Number(r.indent_line_id))).not.toContain(ids.shortClosed);
      expect(rows.map((r) => Number(r.indent_line_id))).not.toContain(ids.cancelledIndent);
      expect(rows.length).toBe(5);
    }
  });

  it('the Purchase Indent screen (scope all) still offers every line through its views', async () => {
    const all = await pendingRows(buyerToken);
    expect(all.meta.scope).toBe('all');
    expect(all.rows.map((r) => Number(r.indent_line_id))).toEqual(expect.arrayContaining([ids.shortClosed, ids.full, ids.importerClosed, ids.reasonOnly]));
  });

  it('a user without indent.view (po.create alone) always gets scope po', async () => {
    const { rows, meta } = await pendingRows(poOnlyToken, '&view=CANCELLED');
    expect(meta.scope).toBe('po');
    expect(rows.length).toBe(5);
    expect(rows.map((r) => Number(r.indent_line_id))).not.toContain(ids.cancelledIndent);
  });

  it('"short close all filtered" from the subtab closes only the lines the subtab lists', async () => {
    const { rows } = await pendingRows(adminToken, '&scope=po');
    const before = rows.length;
    // Narrowed to one indent so the rest of this file keeps its lines.
    const indentNo = (await query<Json>('SELECT ih.indent_no FROM purchase_indent_lines il JOIN purchase_indent_headers ih ON ih.id = il.indent_id WHERE il.id = $1', [ids.open]))[0]!.indent_no;
    const r = await request(app).post(api('/indents/lines/short-close')).set(auth(adminToken))
      .send({ applyToFiltered: true, filter: { scope: 'po', departmentId: String(departmentId), indentNo }, reason: 'Not needed any more' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.closed).toBe(1);
    const after = await pendingRows(adminToken, '&scope=po');
    expect(after.rows.length).toBe(before - 1);
    expect(after.rows.map((x) => Number(x.indent_line_id))).not.toContain(ids.open);
  });
});

/* ── B. Permanent delete ──────────────────────────────────────────────────────── */

describe('permanent delete is for Admin / Super Admin only', () => {
  let doc: Doc;
  beforeAll(async () => {
    const x = await mkItem('AUTH');
    doc = await mkIndent([{ itemId: x.id, qty: 2 }]);
  });

  it('answers 403 to a Purchase User, a Purchase Head and a Store User, and writes nothing', async () => {
    const t0 = await tombstones();
    for (const token of [buyerToken, headToken, storeToken, hodToken]) {
      expect((await plan('indent', doc.id, token)).status).toBe(403);
      expect((await del('indent', doc.id, doc.no, token)).status).toBe(403);
    }
    expect(await exists('purchase_indent_headers', doc.id)).toBe(true);
    expect(await tombstones()).toBe(t0);
  });

  it('refuses a wrong confirmation with 422 and writes nothing; reason is optional', async () => {
    const t0 = await tombstones();
    const a0 = await deleteAudits();
    const r = await del('indent', doc.id, 'DELETE');
    expect(r.status).toBe(422);
    expect(r.body.error.message).toContain(doc.no);
    expect(await exists('purchase_indent_headers', doc.id)).toBe(true);
    expect(await tombstones()).toBe(t0);
    expect(await deleteAudits()).toBe(a0);
  });

  it('rejects an unknown document type and answers 404 for a missing document', async () => {
    expect((await plan('items', 1)).status).toBe(422);
    expect((await plan('indent', 99999999)).status).toBe(404);
  });
});

describe('dependency guard, stock rule, snapshot and tombstone', () => {
  let item: { id: number; code: string };
  let item2: { id: number; code: string };
  let ind: Doc;
  let po: Doc;
  let grn: { id: number; no: string };

  beforeAll(async () => {
    item = await mkItem('CHAIN');
    item2 = await mkItem('CHAIN2');
    // The same item on two lines, and a second item: the tombstone names each code once.
    ind = await mkIndent([{ itemId: item.id, qty: 10 }, { itemId: item2.id, qty: 4 }, { itemId: item.id, qty: 2 }]);
    po = await mkPo([{ itemId: item.id, qty: 10, indentLineId: ind.lineIds[0]! }]);
    grn = await grnAgainstPo(po.lineIds[0]!, '6');
  });

  it('an indent a purchase order draws on cannot be deleted; the plan names the order; nothing is written', async () => {
    const p = await plan('indent', ind.id);
    expect(p.status).toBe(200);
    expect(p.body.data).toMatchObject({ canDelete: false, docNo: ind.no, confirmText: ind.no });
    expect(p.body.data.dependents).toEqual([expect.objectContaining({ type: 'po', docNo: po.no })]);
    expect(p.body.data.blockers.join(' ')).toContain(po.no);
    const t0 = await tombstones();
    const a0 = await deleteAudits();
    const r = await del('indent', ind.id, ind.no);
    expect(r.status).toBe(422);
    expect(r.body.error.message).toContain(po.no);
    expect(await exists('purchase_indent_headers', ind.id)).toBe(true);
    expect(await tombstones()).toBe(t0);
    expect(await deleteAudits()).toBe(a0);
  });

  it('a purchase order with a GRN cannot be deleted', async () => {
    const r = await del('po', po.id, po.no);
    expect(r.status).toBe(422);
    expect(r.body.error.message).toContain(grn.no);
    expect(await exists('purchase_order_headers', po.id)).toBe(true);
  });

  it('a posted GRN cannot be deleted: its stock is live; it must be cancelled first', async () => {
    const p = await plan('grn', grn.id);
    expect(p.body.data.canDelete).toBe(false);
    expect(p.body.data.blockers.join(' ')).toMatch(/Cancel it first/);
    const t0 = await tombstones();
    const before = await stockOf(item.id);
    expect((await del('grn', grn.id, grn.no)).status).toBe(422);
    expect(await stockOf(item.id)).toEqual(before);
    expect(await tombstones()).toBe(t0);
  });

  it('a cancelled GRN is deleted with its net-zero ledger rows: stock unchanged, snapshot and tombstone written', async () => {
    // Another receipt of the same item stays: stock is not zero, so "unchanged" means something.
    await grnDirect(item.id, '5');
    await cancelGrn(grn.id);
    const before = await stockOf(item.id);
    expect(before.live).toBe(5);
    expect(before.ledger).toBe(5);
    const ledgerOfGrn = await count(`SELECT COUNT(*) AS n FROM stock_ledger WHERE reference_type = 'GRN' AND reference_id = $1`, [grn.id]);
    expect(ledgerOfGrn).toBe(2); // receipt and reversal

    const p = await plan('grn', grn.id);
    expect(p.body.data.canDelete).toBe(true);
    expect(p.body.data.stock.ledgerRows).toBe(2);
    expect(p.body.data.rows).toEqual(expect.arrayContaining([{ table: 'grn_headers', count: 1 }, { table: 'stock_ledger', count: 2 }]));

    const r = await del('grn', grn.id, ` ${grn.no.toLowerCase()} `);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.ledgerRowsDeleted).toBe(2);
    expect(await exists('grn_headers', grn.id)).toBe(false);
    expect(await count(`SELECT COUNT(*) AS n FROM stock_ledger WHERE reference_type = 'GRN' AND reference_id = $1`, [grn.id])).toBe(0);
    const after = await stockOf(item.id);
    expect(after.live).toBe(before.live);
    expect(after.ledger).toBe(before.ledger);
    expect(after.rows).toBe(before.rows - 2);

    // The snapshot: every deleted row, ledger included, restorable by hand.
    const [audit] = await query<Json>('SELECT * FROM audit_logs WHERE id = $1', [r.body.data.auditLogId]);
    expect(audit).toMatchObject({ action: 'DELETE', entity: 'grn', entity_label: grn.no });
    expect(Number(audit!.actor_user_id)).toBe(adminUserId);
    const snap = audit!.before_data;
    expect(snap).toMatchObject({ kind: 'PERMANENT_DELETE_SNAPSHOT', documentType: 'grn', documentId: grn.id, documentNo: grn.no, status: 'CANCELLED' });
    expect(snap.restoreOrder[0]).toBe('grn_headers');
    expect(snap.tables.grn_headers[0].grn_no).toBe(grn.no);
    expect(snap.tables.grn_lines).toHaveLength(1);
    expect(snap.tables.stock_ledger.map((l: Json) => l.txn_type).sort()).toEqual(['GRN_INWARD', 'GRN_REVERSAL']);
    expect(audit!.after_data).toMatchObject({ permanentDelete: true, reason: 'Test document entered by mistake', ledgerRowsDeleted: 2 });

    // The tombstone.
    const [tomb] = await query<Json>('SELECT * FROM deleted_document_tombstones WHERE id = $1', [r.body.data.tombstoneId]);
    expect(tomb).toMatchObject({
      doc_type: 'GRN', doc_no: grn.no, doc_no_norm: grn.no.trim().toUpperCase(), was_sheet_owned: false,
      reason: 'Test document entered by mistake', allow_reimport: false,
    });
    expect(tomb!.item_codes).toEqual([item.code.toUpperCase()]);
    expect(Number(tomb!.deleted_by)).toBe(adminUserId);
    expect(Number(tomb!.audit_log_id)).toBe(r.body.data.auditLogId);
  });

  it('the purchase order goes next, giving its indent quantity back; then the indent, its item codes once each', async () => {
    const pp = await plan('po', po.id);
    expect(pp.body.data.canDelete).toBe(true);
    expect(pp.body.data.effects.join(' ')).toContain(ind.no);
    const termsBefore = await count('SELECT COUNT(*) AS n FROM purchase_order_terms WHERE po_id = $1', [po.id]);
    const r = await del('po', po.id, po.no);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await exists('purchase_order_headers', po.id)).toBe(false);
    // An issued order's frozen terms (migration 078) go with it, by its cascade, and are in the snapshot.
    expect(await count('SELECT COUNT(*) AS n FROM purchase_order_terms WHERE po_id = $1', [po.id])).toBe(0);
    const [poAudit] = await query<Json>('SELECT before_data FROM audit_logs WHERE id = $1', [r.body.data.auditLogId]);
    expect(poAudit!.before_data.tables.purchase_order_terms?.length ?? 0).toBe(termsBefore);
    expect(await count('SELECT COUNT(*) AS n FROM po_indent_sources WHERE indent_id = $1', [ind.id])).toBe(0);
    const [line] = await query<Json>('SELECT pending_po_qty FROM v_indent_line_balance WHERE indent_line_id = $1', [ind.lineIds[0]]);
    expect(Number(line!.pending_po_qty)).toBe(10);
    const [poTomb] = await query<Json>('SELECT * FROM deleted_document_tombstones WHERE id = $1', [r.body.data.tombstoneId]);
    expect(poTomb).toMatchObject({ doc_type: 'PO', doc_no: po.no });
    expect(poTomb!.item_codes).toEqual([item.code.toUpperCase()]);

    const ri = await del('indent', ind.id, ind.no);
    expect(ri.status, JSON.stringify(ri.body)).toBe(200);
    expect(await exists('purchase_indent_headers', ind.id)).toBe(false);
    expect(await count('SELECT COUNT(*) AS n FROM purchase_indent_lines WHERE indent_id = $1', [ind.id])).toBe(0);
    const [tomb] = await query<Json>('SELECT * FROM deleted_document_tombstones WHERE id = $1', [ri.body.data.tombstoneId]);
    expect(tomb).toMatchObject({ doc_type: 'INDENT', doc_no: ind.no, doc_no_norm: ind.no.toUpperCase(), was_sheet_owned: false });
    expect(tomb!.item_codes).toEqual([item.code.toUpperCase(), item2.code.toUpperCase()]);
    const [audit] = await query<Json>('SELECT before_data FROM audit_logs WHERE id = $1', [ri.body.data.auditLogId]);
    expect(audit!.before_data.tables.purchase_indent_lines).toHaveLength(3);
  });

  it('a GRN with a QC inspection waits for the inspection; the inspection waits for the GRN to be cancelled', async () => {
    const qcItem = await mkItem('QC', true);
    const g = await grnDirect(qcItem.id, '4');
    const [insp] = await query<Json>('SELECT id FROM qc_inspections WHERE grn_id = $1', [g.id]);
    expect(insp).toBeTruthy();
    const qcId = Number(insp!.id);
    const blockedQc = await del('qc', qcId, `QC-${qcId}`);
    expect(blockedQc.status).toBe(422);
    expect(blockedQc.body.error.message).toMatch(/Cancel the GRN first/);
    await cancelGrn(g.id);
    const blockedGrn = await del('grn', g.id, g.no);
    expect(blockedGrn.status).toBe(422);
    expect(blockedGrn.body.error.message).toMatch(/1 quality inspection record/);
    const okQc = await del('qc', qcId, `qc-${qcId}`);
    expect(okQc.status, JSON.stringify(okQc.body)).toBe(200);
    const [qcTomb] = await query<Json>('SELECT * FROM deleted_document_tombstones WHERE id = $1', [okQc.body.data.tombstoneId]);
    expect(qcTomb).toMatchObject({ doc_type: 'QC_INSPECTION', doc_no: `QC-${qcId}` });
    expect(qcTomb!.item_codes).toEqual([qcItem.code.toUpperCase()]);
    const okGrn = await del('grn', g.id, g.no);
    expect(okGrn.status, JSON.stringify(okGrn.body)).toBe(200);
    expect(await exists('grn_headers', g.id)).toBe(false);
  });

  it('a sheet-imported indent (no ERP creator) leaves a tombstone marked sheet-owned', async () => {
    const x = await mkItem('SHEET');
    const no = `ZI/T/${uid()}`;
    const [h] = await query<Json>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, approved_at, department_id, indent_type_id, required_by_date)
       VALUES ($1, '2026-11-01', 'APPROVED', '2026-11-01', $2, $3, '2026-11-10') RETURNING id`, [no, departmentId, indentTypeId]);
    await query(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, department_id, required_by_date)
       SELECT $1, 1, i.id, lower(i.item_code), i.item_description, 3, $2, '2026-11-10' FROM items i WHERE i.id = $3`,
      [Number(h!.id), departmentId, x.id]);
    const p = await plan('indent', Number(h!.id));
    expect(p.body.data.wasSheetOwned).toBe(true);
    expect(p.body.data.warnings.join(' ')).toMatch(/Google Sheet import/);
    const r = await del('indent', Number(h!.id), no);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const [tomb] = await query<Json>('SELECT * FROM deleted_document_tombstones WHERE id = $1', [r.body.data.tombstoneId]);
    // item codes upper-cased and trimmed, whatever the line carried
    expect(tomb).toMatchObject({ doc_type: 'INDENT', doc_no: no, was_sheet_owned: true });
    expect(tomb!.item_codes).toEqual([x.code.toUpperCase()]);
  });

  it('a direct issue is deleted only once cancelled; its issue and reversal rows go, stock unchanged', async () => {
    const x = await mkItem('DI');
    await grnDirect(x.id, '8');
    const recipient = (await query<Json>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id;
    const made = await request(app).post(api('/inventory/direct-issues')).set(auth(adminToken)).send({
      recipientUserId: Number(recipient), departmentId, costCentreId, issueDate: new Date().toISOString().slice(0, 10),
      purpose: 'Permanent delete test', lines: [{ itemId: x.id, issueQty: 3 }],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const di = { id: Number(made.body.data.id), no: String(made.body.data.issueNo) };
    const live = await del('direct-issue', di.id, di.no);
    expect(live.status).toBe(422);
    expect(live.body.error.message).toMatch(/Cancel it first/);
    const cancel = await request(app).post(api(`/inventory/direct-issues/${di.id}/cancel`)).set(auth(adminToken)).send({ reason: 'Issued by mistake' });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    const before = await stockOf(x.id);
    expect(before.live).toBe(8);
    const r = await del('direct-issue', di.id, di.no);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.ledgerRowsDeleted).toBeGreaterThanOrEqual(2);
    const after = await stockOf(x.id);
    expect(after.live).toBe(before.live);
    expect(after.ledger).toBe(before.ledger);
    expect(await exists('direct_issue_headers', di.id)).toBe(false);
  });
});

/* ── Test data: a chain in one request, tombstones that allow re-import ─────────── */

describe('test data: a chain of documents in one request (batch), tombstones allow re-import', () => {
  const batch = (body: Json, token = adminToken) =>
    request(app).post(api('/admin/permanent-delete/batch')).set(auth(token)).send(body);
  /** Every item's live stock and ledger sum. */
  const allStock = () => query<Json>(
    `SELECT i.id, i.live_stock_qty::text AS live,
            COALESCE((SELECT SUM(s.inward_qty - s.outward_qty) FROM stock_ledger s WHERE s.item_id = i.id), 0)::text AS ledger
       FROM items i ORDER BY i.id`);

  it('deletes a posted-then-cancelled GRN, its order, its indent and a rejected indent together; stock unchanged', async () => {
    const x = await mkItem('TD');
    const y = await mkItem('TD2');
    const ind = await mkIndent([{ itemId: x.id, qty: 6 }, { itemId: y.id, qty: 2 }]);
    const po = await mkPo([{ itemId: x.id, qty: 6, indentLineId: ind.lineIds[0]! }, { itemId: y.id, qty: 2, indentLineId: ind.lineIds[1]! }]);
    const g = await grnAgainstPo(po.lineIds[0]!, '6');
    await grnDirect(x.id, '3'); // a genuine receipt of the same item stays
    await cancelGrn(g.id);      // posted, then cancelled: GRN_INWARD + GRN_REVERSAL
    const rejected = await mkIndent([{ itemId: y.id, qty: 1 }], { approve: false });
    await query(`UPDATE purchase_indent_headers SET status = 'REJECTED', rejection_reason = 'Test entry' WHERE id = $1`, [rejected.id]);

    const before = await allStock();
    const t0 = await tombstones();
    const a0 = await deleteAudits();
    // Listed in any order: the batch deletes dependants first (GRN, then PO, then indents).
    const documents = [
      { type: 'indent', docNo: ind.no }, { type: 'po', docNo: po.no }, { type: 'grn', docNo: g.no.toLowerCase() }, { type: 'indent', id: rejected.id },
    ];

    expect((await batch({ documents, reason: 'TEST_DATA' }, headToken)).status).toBe(403);

    // A dependant left out of the batch still blocks, and nothing of the batch is deleted.
    const partial = await batch({ documents: documents.filter((d) => d.type !== 'grn'), reason: 'TEST_DATA', allowReimport: true, dryRun: false, confirm: 'DELETE 3 DOCUMENTS' });
    expect(partial.status).toBe(422);
    expect(partial.body.error.message).toContain(g.no);
    expect(await exists('purchase_indent_headers', rejected.id)).toBe(true);
    expect(await tombstones()).toBe(t0);

    // Dry run (the default): everything is done, then rolled back.
    const dry = await batch({ documents, reason: 'TEST_DATA', allowReimport: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body.data.dryRun).toBe(true);
    expect(dry.body.data.deleted.map((d: Json) => d.type)).toEqual(['grn', 'po', 'indent', 'indent']);
    expect(dry.body.data.ledgerRowsDeleted).toBe(2);
    expect(await exists('grn_headers', g.id)).toBe(true);
    expect(await tombstones()).toBe(t0);
    expect(await deleteAudits()).toBe(a0);

    // A real run needs the typed confirmation.
    expect((await batch({ documents, reason: 'TEST_DATA', allowReimport: true, dryRun: false, confirm: 'DELETE' })).status).toBe(422);
    const real = await batch({ documents, reason: 'TEST_DATA', allowReimport: true, dryRun: false, confirm: 'delete 4 documents' });
    expect(real.status, JSON.stringify(real.body)).toBe(200);
    expect(real.body.data.deleted).toHaveLength(4);
    expect(real.body.data.ledgerRowsDeleted).toBe(2);
    for (const [table, id] of [['grn_headers', g.id], ['purchase_order_headers', po.id], ['purchase_indent_headers', ind.id], ['purchase_indent_headers', rejected.id]] as const) {
      expect(await exists(table, id)).toBe(false);
    }
    expect(await count(`SELECT COUNT(*) AS n FROM stock_ledger WHERE reference_type = 'GRN' AND reference_id = $1`, [g.id])).toBe(0);
    // Every item's live stock and ledger balance exactly as before.
    expect(await allStock()).toEqual(before);
    expect((await stockOf(x.id)).live).toBe(3);

    const tombs = await query<Json>('SELECT * FROM deleted_document_tombstones WHERE id > (SELECT COALESCE(MAX(id), 0) - 4 FROM deleted_document_tombstones) ORDER BY id');
    expect(tombs.map((t) => t.doc_type)).toEqual(['GRN', 'PO', 'INDENT', 'INDENT']);
    expect(tombs.map((t) => t.doc_no)).toEqual([g.no, po.no, ind.no, rejected.no]);
    expect(tombs.every((t) => t.allow_reimport === true && t.reason === 'TEST_DATA')).toBe(true);
    expect(tombs[2]!.item_codes).toEqual([x.code.toUpperCase(), y.code.toUpperCase()]);
    const audits = await query<Json>('SELECT after_data FROM audit_logs WHERE id = ANY($1::bigint[])', [tombs.map((t) => Number(t.audit_log_id))]);
    expect(audits).toHaveLength(4);
    expect(audits.every((a) => a.after_data.allowReimport === true)).toBe(true);
  });

  it('a single delete can be marked test data too; a normal one is not', async () => {
    const x = await mkItem('TD3');
    const a = await mkIndent([{ itemId: x.id, qty: 1 }]);
    const b = await mkIndent([{ itemId: x.id, qty: 1 }]);
    const ra = await request(app).post(api(`/admin/permanent-delete/indent/${a.id}`)).set(auth(adminToken))
      .send({ confirmNo: a.no, reason: 'TEST_DATA', allowReimport: true });
    expect(ra.status, JSON.stringify(ra.body)).toBe(200);
    expect(ra.body.data.allowReimport).toBe(true);
    const rb = await del('indent', b.id, b.no);
    expect(rb.status).toBe(200);
    const flags = await query<Json>('SELECT id, allow_reimport FROM deleted_document_tombstones WHERE id = ANY($1::bigint[]) ORDER BY id',
      [[ra.body.data.tombstoneId, rb.body.data.tombstoneId]]);
    expect(flags.map((f) => f.allow_reimport)).toEqual([true, false]);
  });
});

/* ── Requisition and its issue slip ───────────────────────────────────────────── */

describe('a requisition waits for its issue slips; a slip is deleted only once reversed', () => {
  it('refuses while a slip stands, then deletes the reversed slip (stock unchanged) and the requisition', async () => {
    const { secondApproverToken } = await import('./second-approver.js');
    await query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
    const x = await mkItem('RQ');
    await grnDirect(x.id, '10');
    const created = await request(app).post(api('/requisitions')).set(auth(adminToken))
      .send({ remarks: 'Permanent delete test', submit: true, lines: [{ itemId: x.id, requestedQty: '4' }] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const reqId = Number(created.body.data.id);
    const reqNo = String(created.body.data.requisition_no);
    const ap = await request(app).post(api(`/requisitions/${reqId}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({});
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const detail = await request(app).get(api(`/requisitions/${reqId}`)).set(auth(adminToken));
    const lineId = Number(detail.body.data.lines[0].requisition_line_id);
    const issued = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken))
      .send({ lines: [{ requisitionLineId: lineId, issueQty: '4' }] });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const slip = { id: Number(issued.body.data.issueId), no: String(issued.body.data.issueSlipNo) };

    const blockedReq = await del('requisition', reqId, reqNo);
    expect(blockedReq.status).toBe(422);
    expect(blockedReq.body.error.message).toContain(slip.no);
    const blockedSlip = await del('requisition-issue', slip.id, slip.no);
    expect(blockedSlip.status).toBe(422);
    expect(blockedSlip.body.error.message).toMatch(/Reverse it first/);

    const rev = await request(app).post(api(`/requisitions/${reqId}/issues/${slip.id}/reverse`)).set(auth(adminToken)).send({ reason: 'Issued by mistake' });
    expect(rev.status, JSON.stringify(rev.body)).toBe(200);
    const before = await stockOf(x.id);
    expect(before.live).toBe(10);
    const okSlip = await del('requisition-issue', slip.id, slip.no);
    expect(okSlip.status, JSON.stringify(okSlip.body)).toBe(200);
    expect(okSlip.body.data.ledgerRowsDeleted).toBeGreaterThanOrEqual(2);
    const after = await stockOf(x.id);
    expect(after.live).toBe(before.live);
    expect(after.ledger).toBe(before.ledger);
    const okReq = await del('requisition', reqId, reqNo);
    expect(okReq.status, JSON.stringify(okReq.body)).toBe(200);
    const [tomb] = await query<Json>('SELECT * FROM deleted_document_tombstones WHERE id = $1', [okReq.body.data.tombstoneId]);
    expect(tomb).toMatchObject({ doc_type: 'REQUISITION', doc_no: reqNo, allow_reimport: false });
    expect(tomb!.item_codes).toEqual([x.code.toUpperCase()]);
  });
});

/* ── Document sequence repair: only up ────────────────────────────────────────── */

describe('test-record cleanup: repairing document sequences never lowers a counter', () => {
  it('keeps a counter above the highest number (numbers issued, then deleted) and raises one below it', async () => {
    const mkHeader = async (no: string) => query(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, approved_at, department_id, indent_type_id, required_by_date)
       VALUES ($1, '2026-11-01', 'APPROVED', '2026-11-01', $2, $3, '2026-11-10')`, [no, departmentId, indentTypeId]);
    // ZI/RM-like: next 280, highest existing 0277 (0278 and 0279 were issued, then deleted).
    await query(`INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value) VALUES ('INDENT', 'TSEQ-A', 'TSQA/', 4, 280)`);
    await mkHeader('TSQA/0277');
    // A counter behind its documents: next 5, highest existing 0009.
    await query(`INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value) VALUES ('INDENT', 'TSEQ-B', 'TSQB/', 4, 5)`);
    await mkHeader('TSQB/0009');
    const seqs = () => query<Json>(`SELECT doc_type, period_key, next_value FROM document_sequences ORDER BY doc_type, period_key`);
    const before = await seqs();

    const repair = (body: Json) => request(app).post(api('/admin/data-management/test-records/repair-sequences')).set(auth(adminToken)).send(body);
    const dry = await repair({ dryRun: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    const rows = dry.body.data.sequences as Json[];
    expect(rows.find((s) => s.periodKey === 'TSEQ-A')).toMatchObject({ currentNext: 280, maxExisting: 277, recommendedNext: 280, gapCount: 2 });
    expect(rows.find((s) => s.periodKey === 'TSEQ-B')).toMatchObject({ currentNext: 5, maxExisting: 9, recommendedNext: 10 });

    const r = await repair({ dryRun: false, confirm: 'REPAIR SEQUENCES', reason: 'p7-del test' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const after = await seqs();
    const next = (rowsOf: Json[], docType: string, key: string) =>
      Number(rowsOf.find((s) => s.doc_type === docType && s.period_key === key)!.next_value);
    expect(next(after, 'INDENT', 'TSEQ-A')).toBe(280);
    expect(next(after, 'INDENT', 'TSEQ-B')).toBe(10);
    // No counter anywhere went down (this file deleted documents of several sequences).
    for (const b of before) {
      expect(next(after, String(b.doc_type), String(b.period_key))).toBeGreaterThanOrEqual(Number(b.next_value));
    }
  });
});
