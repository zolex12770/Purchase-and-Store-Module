/**
 * Owner rules of 2026-11-30 (p3/flow, migration 067):
 *   1. Sheet indents are never HOD-approved by being imported; the dry-run-first correction moves
 *      imported lines without verifiable approval (and still to order) to Pending HOD Approval;
 *      HOD queue (department-scoped) with approve / reject (reason); PO against an unapproved
 *      line is refused (422) and only approved quantity can be ordered; sheet POs on unapproved
 *      lines stay and are listed as exceptions.
 *   2. Indent -> PO: several indents on one PO, one line split over POs/suppliers, concurrent
 *      over-ordering refused, Pending PO Qty = MAX(0, approved - ordered).
 *   3. Pending-for-PO screen filters, totals, view counts, Excel export.
 *   4. Line / document close and reopen (reason), automatic completion.
 *   5. Requested By validated and stored; the raiser shows when none was chosen.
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
let hodToken = '';
let otherHodToken = '';
let buyerToken = '';
let hodUserId = 0;
let buyerUserId = 0;

let departmentId = 0;
let otherDepartmentId = 0;
let costCentreId = 0;
let indentTypeId = 0;
let supplierId = 0;
let supplier2Id = 0;
let itemId = 0;
let item2Id = 0;

/** The "imported" indent: lines A (not ordered), B (partly ordered by a sheet PO), C (fully ordered). */
let importedIndentId = 0;
let lineA = 0;
let lineB = 0;
let lineC = 0;
let sheetPoId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const uid = () => crypto.randomBytes(3).toString('hex').toUpperCase();
const DELIVERY = '2027-02-28';

async function signIn(employeeId: string, password: string): Promise<string> {
  const r = await request(app).post(api('/auth/login')).send({ employeeId, password });
  if (r.status !== 200) throw new Error(`sign in ${employeeId}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.accessToken as string;
}

async function makeUser(prefix: string, roleCode: string | null, dept: number | null): Promise<{ id: number; token: string }> {
  const emp = `${prefix}-${uid()}`;
  const hash = await hashPassword('Password@123');
  const [u] = await query<Json>(
    `INSERT INTO users (employee_id, employee_name, password_hash, is_active, department_id)
     VALUES ($1, $2, $3, true, $4) RETURNING id`,
    [emp, `${prefix} User ${emp}`, hash, dept],
  );
  if (roleCode) {
    const [role] = await query<Json>('SELECT id FROM roles WHERE code = $1', [roleCode]);
    if (role) await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [Number(u.id), Number(role.id)]);
  }
  return { id: Number(u.id), token: await signIn(emp, 'Password@123') };
}

async function lineState(id: number): Promise<Json> {
  const [r] = await query<Json>('SELECT * FROM v_indent_line_balance WHERE indent_line_id = $1', [id]);
  return r;
}

async function erpIndent(qty: number, item = itemId): Promise<{ id: number; lineId: number }> {
  const res = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId, departmentId, costCentreId, requiredByDate: '2027-01-31', submit: true,
    lines: [{ itemId: item, indentQty: qty }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = Number(res.body.data.id);
  const ap = await request(app).post(api(`/indents/${id}/approve`)).set(auth(hodToken)).send({});
  expect(ap.status, JSON.stringify(ap.body)).toBe(200);
  return { id, lineId: Number(res.body.data.lines[0].indent_line_id) };
}

function poBody(lines: { item: number; qty: number; sources: { indentLineId: number; consumedQty: number }[] }[], supplier = supplierId) {
  return {
    supplierId: supplier, deliveryDate: DELIVERY,
    lines: lines.map((l) => ({ itemId: l.item, poQty: l.qty, rate: 10, sources: l.sources })),
  };
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');

  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  // This suite keeps the database an earlier suite left: the URS rule for new items (migration 148) is
  // switched on by the URS suites, and is off unless a suite switches it on itself.
  await (await import('../db/index.js')).query("DELETE FROM app_settings WHERE key = 'urs.required_for_new_items'");
  query = db.query as Q;
  app = await createApp();
  adminToken = await signIn('10221', 'Admin@12345');
  // A fresh database gets the HOD role from seedSystem, after migration 050's grant ran: grant it as 050 does.
  await query(`INSERT INTO roles (code, name, description, is_system, is_active)
    SELECT 'HOD', 'Department HOD', 'Department HOD', false, true
     WHERE NOT EXISTS (SELECT 1 FROM roles WHERE code = 'HOD')`);
  await query(`INSERT INTO role_permissions (role_id, permission_id)
    SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN ('indent.view', 'indent.approve', 'indent.reject', 'indent.print')
     WHERE r.code = 'HOD' ON CONFLICT DO NOTHING`);

  const [dept] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', $1, $2, true) RETURNING id", [`D-${uid()}`, `Maintenance ${uid()}`]);
  departmentId = Number(dept.id);
  const [dept2] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', $1, $2, true) RETURNING id", [`D-${uid()}`, `Tool Room ${uid()}`]);
  otherDepartmentId = Number(dept2.id);
  const [cc] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('COST_CENTRE', $1, $2, true) RETURNING id", [`CC-${uid()}`, `CC ${uid()}`]);
  costCentreId = Number(cc.id);
  const [it] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', $1, $2, true) RETURNING id", [`IT-${uid()}`, `Consumable ${uid()}`]);
  indentTypeId = Number(it.id);
  const [uom] = await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1");
  const [s1] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z5') RETURNING id`, [`S-${uid()}`, `Supplier One ${uid()}`]);
  supplierId = Number(s1.id);
  const [s2] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z6') RETURNING id`, [`S-${uid()}`, `Supplier Two ${uid()}`]);
  supplier2Id = Number(s2.id);
  const [i1] = await query<Json>(
    `INSERT INTO items (item_code, item_description, indent_type_id, indent_type_source, uom_id, is_active) VALUES ($1, 'Bearing 6205', $2, 'SHEET', $3, true) RETURNING id`,
    [`ITM-${uid()}`, indentTypeId, Number(uom.id)]);
  itemId = Number(i1.id);
  const [i2] = await query<Json>(
    `INSERT INTO items (item_code, item_description, indent_type_id, indent_type_source, uom_id, is_active) VALUES ($1, 'V Belt B42', $2, 'SHEET', $3, true) RETURNING id`,
    [`ITM-${uid()}`, indentTypeId, Number(uom.id)]);
  item2Id = Number(i2.id);

  const hod = await makeUser('HOD', 'HOD', departmentId);
  hodUserId = hod.id; hodToken = hod.token;
  await query("UPDATE lookups SET extra = jsonb_build_object('hodUserId', $1::text) WHERE id = $2", [hodUserId, departmentId]);
  const other = await makeUser('OHOD', 'HOD', otherDepartmentId);
  otherHodToken = other.token;
  await query("UPDATE lookups SET extra = jsonb_build_object('hodUserId', $1::text) WHERE id = $2", [other.id, otherDepartmentId]);
  const buyer = await makeUser('BUY', 'PURCHASE_USER', null);
  buyerUserId = buyer.id; buyerToken = buyer.token;
  // audit_logs is append-only (migration 140): clearing the fixture's rows is test maintenance.
  await db.withTransaction(async (tx) => {
    await tx.query("SELECT set_config('zolex.history_restore', 'on', true)");
    await tx.query("DELETE FROM audit_logs WHERE entity = 'indent_approval_correction'");
  });

  // A sheet-imported indent as migration 052 left it: APPROVED, no approver, created_by NULL.
  const [h] = await query<Json>(
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, approved_at, department_id, indent_type_id, required_by_date)
     VALUES ($1, '2026-11-01', 'APPROVED', '2026-11-01', $2, $3, '2026-11-10') RETURNING id`,
    [`ZI/T/${uid()}`, departmentId, indentTypeId]);
  importedIndentId = Number(h.id);
  const ins = async (no: number, item: number, qty: number) => Number((await query<Json>(
    `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, department_id, required_by_date)
     SELECT $1, $2, i.id, i.item_code, i.item_description, $3, $4, '2026-11-10' FROM items i WHERE i.id = $5 RETURNING id`,
    [importedIndentId, no, qty, departmentId, item]))[0]!.id);
  lineA = await ins(1, itemId, 10);
  lineB = await ins(2, item2Id, 8);
  lineC = await ins(3, itemId, 4);
  // A sheet PO (created_by NULL): 3 of B and all 4 of C.
  const [po] = await query<Json>(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status, delivery_date)
     VALUES ($1, '2026-11-05', $2, 'INDENT', 'OPEN', '2026-11-20') RETURNING id`, [`ZP/T/${uid()}`, supplierId]);
  sheetPoId = Number(po.id);
  const pl = async (no: number, item: number, qty: number, line: number) => {
    const [l] = await query<Json>(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate)
       SELECT $1, $2, i.id, i.item_code, i.item_description, $3, 10 FROM items i WHERE i.id = $4 RETURNING id`,
      [sheetPoId, no, qty, item]);
    await query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, $4)',
      [Number(l.id), line, importedIndentId, qty]);
  };
  await pl(1, item2Id, 3, lineB);
  await pl(2, itemId, 4, lineC);
}, 120_000);

afterAll(async () => { await closeDb?.(); });

describe('migration 067 keeps every existing line meaning', () => {
  it('the imported lines still read as approved (inherited) until the correction runs', async () => {
    const a = await lineState(lineA);
    expect(a.approval_state).toBe('APPROVED');
    expect(a.approval_evidence).toBe('UNVERIFIED_IMPORT');
    expect(Number(a.pending_po_qty)).toBe(10);
    expect(a.is_eligible_for_po).toBe(true);
    const c = await lineState(lineC);
    expect(c.order_status).toBe('FULLY_ORDERED');
    expect(c.line_complete).toBe(true);
  });
});

describe('admin correction: dry run first, audited, idempotent', () => {
  let hash = '';
  it('dry run lists only imported lines still to order, with before/after, and changes nothing', async () => {
    const res = await request(app).post(api('/admin/data-management/repair/indent-approval-correction')).set(auth(adminToken)).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = res.body.data;
    expect(d.dryRun).toBe(true);
    const mine = d.rows.filter((r: Json) => r.indentId === importedIndentId);
    expect(mine.map((r: Json) => r.indentLineId).sort()).toEqual([lineA, lineB].sort());
    const b = mine.find((r: Json) => r.indentLineId === lineB);
    expect(b.orderedQty).toBe('3.0000');
    expect(b.sheetPoLines).toBe(1);
    expect(b.before.approvalState).toBe('APPROVED');
    expect(b.after.approvalState).toBe('PENDING_HOD');
    expect(d.totals.untouched.fullyOrderedImportedLines).toBeGreaterThanOrEqual(1);
    expect(d.selectionHash).toMatch(/^[0-9a-f]{64}$/);
    hash = d.selectionHash;
    expect((await lineState(lineA)).approval_state).toBe('APPROVED');
  });

  it('refuses to apply without the typed confirmation, or with a stale hash; non-admins are refused', async () => {
    const noConfirm = await request(app).post(api('/admin/data-management/repair/indent-approval-correction')).set(auth(adminToken)).send({ dryRun: false, expectedHash: hash });
    expect(noConfirm.status).toBe(422);
    const stale = await request(app).post(api('/admin/data-management/repair/indent-approval-correction')).set(auth(adminToken))
      .send({ dryRun: false, confirm: 'MOVE UNVERIFIED INDENT LINES TO HOD APPROVAL', expectedHash: 'a'.repeat(64) });
    expect(stale.status).toBe(409);
    const hodTry = await request(app).post(api('/admin/data-management/repair/indent-approval-correction')).set(auth(hodToken)).send({});
    expect(hodTry.status).toBe(403);
  });

  it('applies: lines A and B move to Pending HOD Approval, C and the PO are untouched, one audit row per line', async () => {
    const res = await request(app).post(api('/admin/data-management/repair/indent-approval-correction')).set(auth(adminToken))
      .send({ dryRun: false, confirm: 'MOVE UNVERIFIED INDENT LINES TO HOD APPROVAL', expectedHash: hash });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.written).toBeGreaterThanOrEqual(2);
    const a = await lineState(lineA);
    expect(a.approval_state).toBe('PENDING_HOD');
    expect(Number(a.pending_po_qty)).toBe(0);
    expect(a.is_eligible_for_po).toBe(false);
    expect((await lineState(lineB)).approval_state).toBe('PENDING_HOD');
    const c = await lineState(lineC);
    expect(c.approval_state).toBe('APPROVED');
    expect(Number(c.ordered_qty)).toBe(4);
    const [h] = await query<Json>('SELECT status FROM purchase_indent_headers WHERE id = $1', [importedIndentId]);
    expect(h.status).toBe('APPROVED');
    const audits = await query<Json>(
      "SELECT entity_id FROM audit_logs WHERE entity = 'purchase_indent_line' AND entity_id = ANY($1::text[]) AND action = 'UPDATE'",
      [[String(lineA), String(lineB)]]);
    expect(audits.length).toBe(2);
    const [summary] = await query<Json>("SELECT COUNT(*)::int AS n FROM audit_logs WHERE entity = 'indent_approval_correction'");
    expect(summary.n).toBe(1);
    const again = await request(app).post(api('/admin/data-management/repair/indent-approval-correction')).set(auth(adminToken)).send({});
    expect(again.body.data.totals.lines).toBe(0);
  });

  it('the sheet PO on the now-unapproved line B is listed as an exception, not dropped', async () => {
    const res = await request(app).get(api('/purchase-orders/exceptions/unapproved-indent')).set(auth(buyerToken));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = res.body.data.find((r: Json) => Number(r.indent_line_id) === lineB);
    expect(row.exception_code).toBe('INDENT_LINE_NOT_APPROVED');
    expect(row.from_sheet).toBe(true);
    expect(Number(row.po_id)).toBe(sheetPoId);
  });
});

describe('HOD approval queue and PO block', () => {
  it('a PO against a line pending HOD approval is refused with 422', async () => {
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken))
      .send(poBody([{ item: itemId, qty: 2, sources: [{ indentLineId: lineA, consumedQty: 2 }] }]));
    expect(res.status).toBe(422);
    expect(res.body.error.details?.details?.rule ?? res.body.error.details?.rule ?? JSON.stringify(res.body)).toMatch(/INDENT_LINE_NOT_APPROVED/);
    const el = await request(app).get(api(`/indents/eligible-lines?indentId=${importedIndentId}`)).set(auth(adminToken));
    expect(el.body.data.length).toBe(0);
  });

  it('the department HOD sees the lines in the queue; another department HOD does not and is refused 403', async () => {
    const mine = await request(app).get(api('/indents/approval-queue')).set(auth(hodToken));
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    const ids = mine.body.data.map((r: Json) => Number(r.indent_line_id));
    expect(ids).toEqual(expect.arrayContaining([lineA, lineB]));
    expect(mine.body.data.every((r: Json) => r.viewer_may_decide === true)).toBe(true);
    const theirs = await request(app).get(api('/indents/approval-queue')).set(auth(otherHodToken));
    expect(theirs.body.data.map((r: Json) => Number(r.indent_line_id))).not.toContain(lineA);
    const refused = await request(app).post(api('/indents/lines/approve')).set(auth(otherHodToken)).send({ lines: [{ indentLineId: lineA }] });
    expect(refused.status).toBe(403);
    const buyer = await request(app).post(api('/indents/lines/approve')).set(auth(buyerToken)).send({ lines: [{ indentLineId: lineA }] });
    expect(buyer.status).toBe(403);
  });

  it('HOD approves line A for 6 of 10: only 6 can be ordered (7 refused, 6 accepted)', async () => {
    const tooMuch = await request(app).post(api('/indents/lines/approve')).set(auth(hodToken)).send({ lines: [{ indentLineId: lineA, approvedQty: 11 }] });
    expect(tooMuch.status).toBe(422);
    const ok = await request(app).post(api('/indents/lines/approve')).set(auth(hodToken)).send({ lines: [{ indentLineId: lineA, approvedQty: 6 }], remarks: 'Six now' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const a = await lineState(lineA);
    expect(a.approval_state).toBe('APPROVED');
    expect(Number(a.approved_qty)).toBe(6);
    expect(Number(a.pending_po_qty)).toBe(6);
    const again = await request(app).post(api('/indents/lines/approve')).set(auth(hodToken)).send({ lines: [{ indentLineId: lineA }] });
    expect(again.status).toBe(422);
    const seven = await request(app).post(api('/purchase-orders')).set(auth(adminToken))
      .send(poBody([{ item: itemId, qty: 7, sources: [{ indentLineId: lineA, consumedQty: 7 }] }]));
    // Owner rule 3-Dec-2026 (migration 121): more than approved is refused unless confirmed with a reason.
    expect(seven.status).toBe(409);
    expect(seven.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
    const six = await request(app).post(api('/purchase-orders')).set(auth(adminToken))
      .send(poBody([{ item: itemId, qty: 6, sources: [{ indentLineId: lineA, consumedQty: 6 }] }]));
    expect(six.status, JSON.stringify(six.body)).toBe(201);
    const after = await lineState(lineA);
    expect(Number(after.pending_po_qty)).toBe(0);
    expect(after.line_complete).toBe(true);
    const [hist] = await query<Json>("SELECT COUNT(*)::int AS n FROM indent_line_approvals WHERE indent_line_id = $1 AND action = 'APPROVE'", [lineA]);
    expect(hist.n).toBe(1);
  });

  it('reject needs a reason; rejecting B completes the indent, which closes by itself', async () => {
    const noReason = await request(app).post(api('/indents/lines/reject')).set(auth(hodToken)).send({ indentLineIds: [lineB], reason: '' });
    expect(noReason.status).toBe(422);
    const ok = await request(app).post(api('/indents/lines/reject')).set(auth(hodToken)).send({ indentLineIds: [lineB], reason: 'Not needed any more' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await lineState(lineB)).approval_state).toBe('REJECTED');
    const [h] = await query<Json>('SELECT status FROM purchase_indent_headers WHERE id = $1', [importedIndentId]);
    expect(h.status).toBe('CLOSED');
    const [audit] = await query<Json>("SELECT message FROM audit_logs WHERE entity = 'purchase_indent_line' AND entity_id = $1 AND action = 'REJECT'", [String(lineB)]);
    expect(audit.message).toBe('Not needed any more');
  });
});

describe('indent -> PO validation', () => {
  it('one PO combines approved lines of two indents; one line splits over two POs and suppliers', async () => {
    const i1 = await erpIndent(10);
    const i2 = await erpIndent(5, item2Id);
    const combined = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send(poBody([
      { item: itemId, qty: 4, sources: [{ indentLineId: i1.lineId, consumedQty: 4 }] },
      { item: item2Id, qty: 5, sources: [{ indentLineId: i2.lineId, consumedQty: 5 }] },
    ]));
    expect(combined.status, JSON.stringify(combined.body)).toBe(201);
    const split = await request(app).post(api('/purchase-orders')).set(auth(adminToken))
      .send(poBody([{ item: itemId, qty: 6, sources: [{ indentLineId: i1.lineId, consumedQty: 6 }] }], supplier2Id));
    expect(split.status, JSON.stringify(split.body)).toBe(201);
    const l1 = await lineState(i1.lineId);
    expect(Number(l1.ordered_qty)).toBe(10);
    expect(Number(l1.pending_po_qty)).toBe(0);
    const el = await request(app).get(api(`/indents/eligible-lines?indentId=${i1.id},${i2.id}`)).set(auth(adminToken));
    expect(el.body.data.length).toBe(0); // fully ordered lines are not offered again
    const [h] = await query<Json>('SELECT status FROM purchase_indent_headers WHERE id = $1', [i1.id]);
    expect(h.status).toBe('CLOSED');
    // Cancelling the split PO releases its 6 and reopens the indent.
    const cancel = await request(app).post(api(`/purchase-orders/${split.body.data.id}/cancel`)).set(auth(adminToken)).send({ reason: 'Wrong supplier' });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(Number((await lineState(i1.lineId)).pending_po_qty)).toBe(6);
    const [h2] = await query<Json>('SELECT status FROM purchase_indent_headers WHERE id = $1', [i1.id]);
    expect(h2.status).toBe('APPROVED');
  });

  it('parallel POs on one line never order more than its approved quantity', async () => {
    const i = await erpIndent(10);
    const attempts = await Promise.all([1, 2, 3, 4, 5].map(() => request(app).post(api('/purchase-orders')).set(auth(adminToken))
      .send(poBody([{ item: itemId, qty: 3, sources: [{ indentLineId: i.lineId, consumedQty: 3 }] }]))));
    const ok = attempts.filter((r) => r.status === 201).length;
    // Owner rule 3-Dec-2026: an unconfirmed excess is refused with 409 EXCESS_CONFIRMATION_REQUIRED.
    const refused = attempts.filter((r) => r.status === 409 && r.body.error.details.rule === 'EXCESS_CONFIRMATION_REQUIRED').length;
    expect(ok).toBe(3);
    expect(refused).toBe(2);
    const l = await lineState(i.lineId);
    expect(Number(l.ordered_qty)).toBe(9);
    expect(Number(l.pending_po_qty)).toBe(1);
  });

  it('the database refuses an ERP PO source beyond the approved quantity even without the API check', async () => {
    const i = await erpIndent(2);
    const [po] = await query<Json>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status, created_by) VALUES ($1, CURRENT_DATE, $2, 'INDENT', 'DRAFT', 1) RETURNING id`,
      [`PO-T-${uid()}`, supplierId]);
    const [pl] = await query<Json>(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate)
       SELECT $1, 1, i.id, i.item_code, i.item_description, 5, 10 FROM items i WHERE i.id = $2 RETURNING id`, [Number(po.id), itemId]);
    await expect(query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 5)',
      [Number(pl.id), i.lineId, i.id])).rejects.toThrow(/approved/i);
  });
});

describe('Indent Pending for PO screen', () => {
  it('filters combine, totals and view counts agree, export is an xlsx of the same rows', async () => {
    const all = await request(app).get(api(`/indents/pending-lines?departmentId=${departmentId}&pageSize=200`)).set(auth(buyerToken));
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const meta = all.body.meta;
    expect(meta.viewCounts.ALL).toBe(meta.total);
    expect(meta.viewCounts.REJECTED).toBeGreaterThanOrEqual(1);
    expect(Number(meta.totals.totalIndentQty)).toBeGreaterThan(0);
    const rejected = await request(app).get(api(`/indents/pending-lines?departmentId=${departmentId}&view=REJECTED`)).set(auth(buyerToken));
    expect(rejected.body.data.map((r: Json) => Number(r.indent_line_id))).toContain(lineB);
    const [hdr] = await query<Json>('SELECT indent_no FROM purchase_indent_headers WHERE id = $1', [importedIndentId]);
    const byNo = await request(app).get(api(`/indents/pending-lines?indentNo=${encodeURIComponent(hdr.indent_no)}&view=FULLY_ORDERED`)).set(auth(buyerToken));
    expect(byNo.body.data.map((r: Json) => Number(r.indent_line_id)).sort()).toEqual([lineA, lineC].sort());
    const qtyRange = await request(app).get(api(`/indents/pending-lines?departmentId=${departmentId}&pendingQtyMin=1&view=APPROVED`)).set(auth(buyerToken));
    expect(qtyRange.body.data.every((r: Json) => Number(r.pending_po_qty) >= 1)).toBe(true);
    const sup = await request(app).get(api(`/indents/pending-lines?supplierId=${supplier2Id}`)).set(auth(buyerToken));
    expect(sup.status).toBe(200);
    const overdue = await request(app).get(api(`/indents/pending-lines?view=OVERDUE&departmentId=${departmentId}`)).set(auth(buyerToken));
    expect(overdue.status).toBe(200);
    const xlsx = await request(app).get(api(`/indents/pending-lines/export?departmentId=${departmentId}&view=REJECTED`)).set(auth(adminToken))
      .buffer(true).parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(xlsx.status).toBe(200);
    expect(String(xlsx.headers['content-type'])).toMatch(/spreadsheetml/);
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe('PK');
  });
});

describe('close / reopen', () => {
  it('an indent line short-closes and reopens only with a reason; the indent completes and reopens with it', async () => {
    const i = await erpIndent(8);
    const noReason = await request(app).post(api(`/indents/${i.id}/lines/${i.lineId}/short-close`)).set(auth(adminToken)).send({ reason: ' ' });
    expect(noReason.status).toBe(422);
    const close = await request(app).post(api(`/indents/${i.id}/lines/${i.lineId}/short-close`)).set(auth(adminToken)).send({ reason: 'Bought locally' });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    expect((await query<Json>('SELECT status FROM purchase_indent_headers WHERE id = $1', [i.id]))[0]!.status).toBe('CLOSED');
    const twice = await request(app).post(api(`/indents/${i.id}/lines/${i.lineId}/short-close`)).set(auth(adminToken)).send({ reason: 'again' });
    expect(twice.status).toBe(422);
    const normalUser = await request(app).post(api(`/indents/${i.id}/lines/${i.lineId}/reopen`)).set(auth(buyerToken)).send({ reason: 'x' });
    expect([403, 200]).toContain(normalUser.status); // PURCHASE_USER holds po.approve on some setups
    if (normalUser.status !== 200) {
      const reopen = await request(app).post(api(`/indents/${i.id}/lines/${i.lineId}/reopen`)).set(auth(adminToken)).send({ reason: 'Needed after all' });
      expect(reopen.status, JSON.stringify(reopen.body)).toBe(200);
    }
    expect((await lineState(i.lineId)).is_closed).toBe(false);
    expect((await query<Json>('SELECT status FROM purchase_indent_headers WHERE id = $1', [i.id]))[0]!.status).toBe('APPROVED');
  });

  it('a PO line short-close releases its balance; the last open line closes the PO, a reopen opens it again', async () => {
    const i = await erpIndent(6);
    const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken))
      .send({ ...poBody([{ item: itemId, qty: 6, sources: [{ indentLineId: i.lineId, consumedQty: 6 }] }]), issue: true });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const poId = Number(po.body.data.id);
    const [pl] = await query<Json>('SELECT id FROM purchase_order_lines WHERE po_id = $1', [poId]);
    const close = await request(app).post(api(`/purchase-orders/${poId}/lines/${pl.id}/short-close`)).set(auth(adminToken)).send({ reason: 'Supplier cannot deliver' });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    expect(close.body.data.status).toBe('SHORT_CLOSED');
    const reopen = await request(app).post(api(`/purchase-orders/${poId}/lines/${pl.id}/reopen`)).set(auth(adminToken)).send({ reason: 'Supplier can deliver' });
    expect(reopen.status, JSON.stringify(reopen.body)).toBe(200);
    expect((await query<Json>('SELECT status FROM purchase_order_headers WHERE id = $1', [poId]))[0]!.status).toBe('OPEN');
  });
});

describe('Requested By', () => {
  it('stores a valid requester, refuses an unknown one, and shows the raiser when none was chosen', async () => {
    const bad = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentTypeId, departmentId, costCentreId, requiredByDate: '2027-01-31', requesterUserId: 99999999,
      lines: [{ itemId, indentQty: 1 }],
    });
    expect(bad.status).toBe(422);
    const ok = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentTypeId, departmentId, costCentreId, requiredByDate: '2027-01-31', requesterUserId: buyerUserId,
      lines: [{ itemId, indentQty: 1 }],
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(Number(ok.body.data.requester_user_id)).toBe(buyerUserId);
    expect(ok.body.data.requester_display).toMatch(/BUY User/);
    const none = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentTypeId, departmentId, costCentreId, requiredByDate: '2027-01-31', lines: [{ itemId, indentQty: 1 }],
    });
    expect(none.body.data.requester_user_id).toBeNull();
    expect(none.body.data.requester_display).toBe(none.body.data.requested_by_name);
    const filtered = await request(app).get(api(`/indents/pending-lines?requestedById=${buyerUserId}`)).set(auth(adminToken));
    expect(filtered.body.data.every((r: Json) => /BUY User/.test(r.requester_name))).toBe(true);

    // Direct PO is always permitted (no indent required) and stores requesterUserId
    const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken))
      .send({ ...poBody([{ item: itemId, qty: 1, sources: [] }]), requesterUserId: hodUserId });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect(Number(po.body.data.requester_user_id)).toBe(hodUserId);
  });
});

describe('sheet approval verification (import of NEW rows)', () => {
  it('an empty or unverifiable sheet approval is not an approval; a named authorised HOD with a date is', async () => {
    const { verifySheetApproval } = await import('../domain/indent-line-approval.js');
    const db = await import('../db/index.js');
    const run = <T>(fn: (q: any) => Promise<T>) => db.withTransaction(fn);
    expect((await run((q) => verifySheetApproval(q, { approval: '', approvedDate: '2026-11-01', indentDate: '2026-11-01', departmentId }))).verified).toBe(false);
    expect((await run((q) => verifySheetApproval(q, { approval: 'Approved', approvedDate: '2026-11-01', indentDate: '2026-11-01', departmentId }))).verified).toBe(false);
    const [hod] = await query<Json>('SELECT employee_name FROM users WHERE id = $1', [hodUserId]);
    const wrongDept = await run((q) => verifySheetApproval(q, { approval: `Approved by ${hod.employee_name}`, approvedDate: '2026-11-02', indentDate: '2026-11-01', departmentId: otherDepartmentId }));
    expect(wrongDept.verified).toBe(false);
    const early = await run((q) => verifySheetApproval(q, { approval: hod.employee_name, approvedDate: '2026-10-01', indentDate: '2026-11-01', departmentId }));
    expect(early.verified).toBe(false);
    const ok = await run((q) => verifySheetApproval(q, { approval: `Approved by ${hod.employee_name}`, approvedDate: '02/11/2026', indentDate: '2026-11-01', departmentId }));
    expect(ok.verified).toBe(true);
  });
});
