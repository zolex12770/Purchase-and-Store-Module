/**
 * A purchase order's Terms & Conditions (migration 078, owner directive 2026-12-01; owner on
 * 2026-12-02: "supplier-wise terms and conditions are still not added automatically").
 *
 *   1. A new PO is filled in automatically, type by type: the supplier's own terms, else (Payment
 *      Terms) its payment_terms, else the defaults. The PO keeps its own copy (type, code, version,
 *      text), and payment_terms is its Payment Terms rows.
 *   2. Only po_terms.edit may make a new or draft PO's terms differ from that; the server checks
 *      every row against the master.
 *   3. Issuing (any of the three ways) freezes the copy as revision 0. An issued PO's terms change
 *      only by an amendment (po_terms.adjust, with a reason) that adds a revision; an edit of the
 *      order that tries to change them is refused (TC-2). Payment terms can be cleared (TC-3).
 *   4. A master edit never changes a PO's copy; the print reads the latest revision through
 *      loadPoTermsForPrint; an order issued before 078 keeps printing its payment_terms text.
 *   5. The database refuses any change to a kept copy, but not a deleted order, a reset or a restore.
 *   6. Backups hold the new tables; a restore of an older backup keeps the master.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let headToken = '';
let buyerToken = '';
let noEditToken = '';
let departmentId = 0;
let costCentreId = 0;
let itemId = 0;
const sup = { S1: 0, S2: 0 };
const term: Record<string, Json> = {};
const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
let seq = 0;

/** What the PO form sends for a row. */
const input = (r: Json) => ({ termId: r.termId ?? null, termsTypeId: r.termsTypeId, text: r.text });
const codes = (rows: Json[]) => rows.map((r) => r.termCode);

async function signIn(employeeId: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.accessToken as string;
}

async function userWith(employeeId: string, roleCode: string): Promise<string> {
  const [role] = await query<{ id: number }>('SELECT id FROM roles WHERE code = $1', [roleCode]);
  const res = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `Terms ${employeeId}`, designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: [Number(role!.id)],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return signIn(employeeId);
}

/** An approved indent for one unit of the test item; returns its line id. */
async function approvedIndentLine(): Promise<number> {
  const created = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    departmentId, costCentreId, requiredByDate: '2027-01-31', submit: true,
    lines: [{ itemId, indentQty: '1', estimatedRate: '10' }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const approved = await request(app).post(api(`/indents/${created.body.data.id}/approve`)).set(auth(adminToken)).send({});
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  const indent = await request(app).get(api(`/indents/${created.body.data.id}`)).set(auth(adminToken));
  return Number(indent.body.data.lines[0].indent_line_id);
}

/** POST /purchase-orders for one unit drawn from a fresh approved indent. */
async function createPo(token: string, supplierId: number, extra: Json = {}) {
  const indentLineId = await approvedIndentLine();
  const remarks = `PO terms test ${++seq}`;
  const res = await request(app).post(api('/purchase-orders')).set(auth(token)).send({
    deliveryDate: '2099-12-31', supplierId, remarks,
    lines: [{ itemId, poQty: '1', rate: '10', sources: [{ indentLineId, consumedQty: '1' }] }],
    ...extra,
  });
  return Object.assign(res, { remarks, indentLineId });
}

async function okPo(token: string, supplierId: number, extra: Json = {}): Promise<{ id: number; indentLineId: number }> {
  const res = await createPo(token, supplierId, extra);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: Number(res.body.data.id), indentLineId: res.indentLineId };
}

/** The PUT body that edits a PO without changing its lines. */
async function editBody(id: number, supplierId: number, extra: Json = {}) {
  const po = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth(adminToken))).body.data;
  return {
    deliveryDate: '2099-12-31', supplierId, remarks: po.remarks,
    lines: (po.lines as Json[]).map((l) => ({
      id: Number(l.po_line_id), itemId: Number(l.item_id), poQty: String(l.po_qty), rate: String(l.rate),
      sources: (l.sources as Json[]).map((s) => ({ indentLineId: Number(s.indent_line_id), consumedQty: String(s.consumed_qty) })),
    })),
    ...extra,
  };
}

const termsOf = async (id: number): Promise<Json> => {
  const res = await request(app).get(api(`/purchase-orders/${id}/terms`)).set(auth(adminToken));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};
const header = async (id: number) =>
  (await query<Json>('SELECT status, payment_terms, terms_revision FROM purchase_order_headers WHERE id = $1', [id]))[0]!;
const revisionsOf = async (id: number) =>
  query<{ revision: number; kind: string }>('SELECT revision, kind FROM purchase_order_terms_revisions WHERE po_id = $1 ORDER BY revision', [id]);
const amend = (token: string, id: number, body: Json) =>
  request(app).post(api(`/purchase-orders/${id}/terms/amend`)).set(auth(token)).send(body);

/** Runs `sql` in a transaction as a backup restore does (zolex.history_restore on). */
async function asRestore(statements: [string, unknown[]][]): Promise<void> {
  const { withTransaction } = await import('../db/index.js');
  await withTransaction(async (tx) => {
    await tx.query(`SELECT set_config('zolex.history_restore', 'on', true)`);
    for (const [sql, params] of statements) await tx.query(sql, params);
  });
}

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
  app = createApp();
  adminToken = await signIn('10221', 'Admin@12345');

  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return Number(r.body.data.id);
  };
  departmentId = await mk('DEPARTMENT', 'TRM-D', 'Terms Dept');
  costCentreId = await mk('COST_CENTRE', 'TRM-CC', 'Terms Cost Centre');
  const uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  const item = await request(app).post(api('/items')).set(auth(adminToken))
    .send({ itemCode: 'TRM-X', itemDescription: 'Terms test item', uomId, standardRate: '10' });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  itemId = Number(item.body.data.id);

  for (const c of (await query<Json>('SELECT * FROM terms_conditions'))) term[c.code] = { ...c, id: Number(c.id), terms_type_id: Number(c.terms_type_id) };
  // S1 has its own Delivery and Payment terms; S2 none, but its payment terms text is PT's.
  const s1 = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'Terms PO Supplier One', city: 'Pune', state: 'Maharashtra' });
  const s2 = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'Terms PO Supplier Two', city: 'Pune', state: 'Maharashtra', paymentTerms: term.PT!.description });
  expect([s1.status, s2.status]).toEqual([201, 201]);
  sup.S1 = Number(s1.body.data.id);
  sup.S2 = Number(s2.body.data.id);
  const own = await request(app).put(api(`/terms/suppliers/${sup.S1}`)).set(auth(adminToken)).send({ termIds: [term.DT2!.id, term.PT3!.id] });
  expect(own.status, JSON.stringify(own.body)).toBe(200);

  headToken = await userWith('T-PT-HEAD', 'PURCHASE_HEAD');
  buyerToken = await userWith('T-PT-BUYER', 'PURCHASE_USER');
  const perms = await query<{ id: number }>('SELECT id FROM permissions WHERE code = ANY($1)', [
    ['po.view', 'po.create', 'po.edit', 'po.approve', 'indent.view', 'supplier.view', 'item.view'],
  ]);
  const role = await request(app).post(api('/roles')).set(auth(adminToken))
    .send({ code: 'T_TERMS_NOEDIT', name: 'Terms no edit', permissionIds: perms.map((p) => Number(p.id)) });
  expect(role.status, JSON.stringify(role.body)).toBe(201);
  noEditToken = await userWith('T-PT-NOEDIT', 'T_TERMS_NOEDIT');
}, 240_000);

afterAll(async () => { await closeDb?.(); });

/* ── 1-2. A new PO ───────────────────────────────────────────────────────────────────────────── */

describe('a new purchase order gets its terms automatically', () => {
  it('takes the supplier\'s own terms, then the defaults, type by type, and keeps its own copy', async () => {
    const res = await createPo(buyerToken, sup.S1);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({ payment_terms: term.PT3!.description, terms_revision: 0 });
    const view = await termsOf(Number(res.body.data.id));
    expect(view).toMatchObject({ status: 'DRAFT', revision: 0, frozen: false, legacy: false });
    expect(view.rows.map((r: Json) => [r.typeName, r.termCode, r.source])).toEqual([
      ['Delivery Terms', 'DT2', 'SUPPLIER'],
      ['Payment Terms', 'PT3', 'SUPPLIER'],
      ['Documents Required Along With Material (Domestic)', 'Invoice', 'DEFAULT'],
      ['Special Conditions', 'HSN', 'DEFAULT'],
      ['General Terms', 'GT1', 'DEFAULT'],
      ['Order Acknowledgement', 'ODA', 'DEFAULT'],
    ]);
    const kept = await query<Json>(
      'SELECT revision, line_order, term_version, term_text, created_by_name FROM purchase_order_terms WHERE po_id = $1 ORDER BY line_order',
      [res.body.data.id],
    );
    expect(kept.map((k) => [k.revision, k.line_order, k.term_version])).toEqual([[0, 1, 1], [0, 2, 1], [0, 3, 1], [0, 4, 1], [0, 5, 1], [0, 6, 1]]);
    expect(kept[0]).toMatchObject({ term_text: term.DT2!.description, created_by_name: 'Terms T-PT-BUYER' });
    // The audit row of the new PO lists its terms.
    const audit = await query<Json>(`SELECT after_data FROM audit_logs WHERE entity = 'purchase_order' AND entity_id = $1`, [String(res.body.data.id)]);
    expect(audit[0]!.after_data.terms.map((t: Json) => t.code)).toEqual(['DT2', 'PT3', 'Invoice', 'HSN', 'GT1', 'ODA']);
  });

  it('preselects the master Payment Terms entry whose text is the supplier\'s payment terms', async () => {
    const res = await createPo(buyerToken, sup.S2);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.payment_terms).toBe(term.PT!.description);
    expect(codes((await termsOf(Number(res.body.data.id))).rows)).toEqual(['PT', 'Invoice', 'HSN', 'GT1', 'ODA']);
  });

  it('without po_terms.edit, the terms sent must be the ones filled in; anything else is refused and nothing is saved', async () => {
    const resolved = (await request(app).get(api(`/terms/resolve?supplierId=${sup.S1}`)).set(auth(noEditToken))).body.data as Json[];
    const changed = await createPo(noEditToken, sup.S1, { terms: resolved.filter((r) => r.termCode !== 'HSN').map(input) });
    expect(changed.status).toBe(403);
    expect(changed.body.error.message).toMatch(/po_terms\.edit/);
    expect(await query('SELECT id FROM purchase_order_headers WHERE remarks = $1', [changed.remarks])).toEqual([]);

    const same = await createPo(noEditToken, sup.S1, { terms: resolved.map(input) });
    expect(same.status, JSON.stringify(same.body)).toBe(201);
    const typed = await createPo(noEditToken, sup.S1, { paymentTerms: 'Something else' });
    expect(typed.status).toBe(403);
  });

  it('with po_terms.edit, a term may be picked, typed, edited or left out; each row is checked against the master', async () => {
    const warranty = term.WR1!.terms_type_id;
    const rows = [
      { termId: term.DT2!.id, termsTypeId: term.DT2!.terms_type_id, text: 'Within 2 weeks after confirmed purchase order.' },
      { termId: term.PT3!.id, termsTypeId: term.PT3!.terms_type_id, text: term.PT3!.description },
      { termId: null, termsTypeId: warranty, text: 'Two years from the date of supply.' },
      { termId: term.WR1!.id, termsTypeId: warranty, text: term.WR1!.description },
      { termId: term.Invoice!.id, termsTypeId: term.Invoice!.terms_type_id, text: term.Invoice!.description },
      { termId: term.ODA!.id, termsTypeId: term.ODA!.terms_type_id, text: term.ODA!.description },
    ];
    const res = await createPo(buyerToken, sup.S1, { terms: rows });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const view = (await termsOf(Number(res.body.data.id))).rows as Json[];
    expect(view.map((r) => [r.typeName, r.termCode, r.source, r.text])).toEqual([
      ['Delivery Terms', 'DT2', 'MANUAL_TEXT', 'Within 2 weeks after confirmed purchase order.'],
      ['Payment Terms', 'PT3', 'SUPPLIER', term.PT3!.description],
      ['Warranty', '', 'MANUAL_TEXT', 'Two years from the date of supply.'],
      ['Warranty', 'WR1', 'MANUAL_PICK', term.WR1!.description],
      ['Documents Required Along With Material (Domestic)', 'Invoice', 'DEFAULT', term.Invoice!.description],
      ['Order Acknowledgement', 'ODA', 'DEFAULT', term.ODA!.description],
    ]);
    // The edited row keeps the master text beside it, for "restore master text".
    expect(view[0]).toMatchObject({ termId: term.DT2!.id, masterText: term.DT2!.description });

    const wrongType = await createPo(buyerToken, sup.S1, { terms: [{ termId: term.PT3!.id, termsTypeId: term.DT2!.terms_type_id, text: term.PT3!.description }] });
    expect(wrongType.status).toBe(422);
    const twice = await createPo(buyerToken, sup.S1, { terms: [rows[1], rows[1]] });
    expect(twice.status).toBe(422);
    await query('UPDATE terms_conditions SET is_active = FALSE WHERE id = $1', [term.GT3!.id]);
    const inactive = await createPo(buyerToken, sup.S1, { terms: [{ termId: term.GT3!.id, termsTypeId: term.GT3!.terms_type_id, text: term.GT3!.description }] });
    await query('UPDATE terms_conditions SET is_active = TRUE WHERE id = $1', [term.GT3!.id]);
    expect(inactive.status).toBe(422);
    expect(inactive.body.error.message).toMatch(/GT3 is inactive/);
  });
});

/* ── Draft edits ─────────────────────────────────────────────────────────────────────────────── */

describe('a draft\'s terms', () => {
  it('are kept as they are by an edit that does not send them, and follow a change of supplier', async () => {
    const { id } = await okPo(buyerToken, sup.S1);
    const before = await query<{ id: number }>('SELECT id FROM purchase_order_terms WHERE po_id = $1 ORDER BY id', [id]);
    const kept = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(buyerToken)).send(await editBody(id, sup.S1, { remarks: 'edited' }));
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(await query<{ id: number }>('SELECT id FROM purchase_order_terms WHERE po_id = $1 ORDER BY id', [id])).toEqual(before);

    const moved = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(buyerToken)).send(await editBody(id, sup.S2));
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(codes((await termsOf(id)).rows)).toEqual(['PT', 'Invoice', 'HSN', 'GT1', 'ODA']);
    expect((await header(id)).payment_terms).toBe(term.PT!.description);
  });

  it('can have their payment terms cleared (TC-3: an empty value used to keep the old one)', async () => {
    const { id } = await okPo(buyerToken, sup.S1);
    expect((await header(id)).payment_terms).toBe(term.PT3!.description);
    const cleared = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(buyerToken)).send(await editBody(id, sup.S1, { paymentTerms: '' }));
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect((await header(id)).payment_terms).toBe('');
    expect(codes((await termsOf(id)).rows)).toEqual(['DT2', 'Invoice', 'HSN', 'GT1', 'ODA']);

    // The same through the terms themselves.
    const { id: id2 } = await okPo(buyerToken, sup.S1);
    const rows = (await termsOf(id2)).rows.filter((r: Json) => r.typeName !== 'Payment Terms').map(input);
    const res = await request(app).put(api(`/purchase-orders/${id2}`)).set(auth(buyerToken)).send(await editBody(id2, sup.S1, { terms: rows }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await header(id2)).payment_terms).toBe('');
  });

  it('are changed only with po_terms.edit', async () => {
    const { id } = await okPo(buyerToken, sup.S1);
    const rows = (await termsOf(id)).rows as Json[];
    const refused = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(noEditToken))
      .send(await editBody(id, sup.S1, { terms: rows.slice(1).map(input) }));
    expect(refused.status).toBe(403);
    expect(codes((await termsOf(id)).rows)).toEqual(codes(rows));
    const allowed = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(noEditToken)).send(await editBody(id, sup.S1, { remarks: 'no terms sent' }));
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
  });
});

/* ── 3. Issuing freezes revision 0 ───────────────────────────────────────────────────────────── */

describe('issuing freezes the terms as revision 0', () => {
  it('whichever way the order is issued', async () => {
    const atOnce = await okPo(adminToken, sup.S1, { issue: true });
    expect(await revisionsOf(atOnce.id)).toEqual([{ revision: 0, kind: 'ISSUED' }]);

    const viaEdit = await okPo(adminToken, sup.S1);
    expect(await revisionsOf(viaEdit.id)).toEqual([]);
    const put = await request(app).put(api(`/purchase-orders/${viaEdit.id}`)).set(auth(adminToken)).send(await editBody(viaEdit.id, sup.S1, { issue: true }));
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await revisionsOf(viaEdit.id)).toEqual([{ revision: 0, kind: 'ISSUED' }]);

    const viaButton = await okPo(adminToken, sup.S1);
    const issued = await request(app).post(api(`/purchase-orders/${viaButton.id}/issue`)).set(auth(adminToken)).send({});
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(await revisionsOf(viaButton.id)).toEqual([{ revision: 0, kind: 'ISSUED' }]);
    expect(await termsOf(viaButton.id)).toMatchObject({ status: 'OPEN', revision: 0, frozen: true, legacy: false, lastAmendment: null });
  });

  it('a draft saved before 078 (no copy) is issued with its planned terms and its payment terms text', async () => {
    const { id } = await okPo(adminToken, sup.S1);
    await query('DELETE FROM purchase_order_terms WHERE po_id = $1', [id]);
    await query(`UPDATE purchase_order_headers SET terms_revision = NULL, payment_terms = 'Net 45 Days' WHERE id = $1`, [id]);
    const planned = await termsOf(id);
    expect(planned.rows.map((r: Json) => [r.termCode, r.text])).toEqual([
      ['DT2', term.DT2!.description], ['', 'Net 45 Days'], ['Invoice', term.Invoice!.description],
      ['HSN', term.HSN!.description], ['GT1', term.GT1!.description], ['ODA', term.ODA!.description],
    ]);
    const issued = await request(app).post(api(`/purchase-orders/${id}/issue`)).set(auth(adminToken)).send({});
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(await header(id)).toMatchObject({ status: 'OPEN', terms_revision: 0, payment_terms: 'Net 45 Days' });
    expect(codes((await termsOf(id)).rows)).toEqual(['DT2', '', 'Invoice', 'HSN', 'GT1', 'ODA']);
  });

  it('a type made required must be on the order before it is issued', async () => {
    await query(`UPDATE terms_types SET is_required = TRUE WHERE code = 'WARRANTY'`);
    try {
      const { id } = await okPo(adminToken, sup.S1);
      const refused = await request(app).post(api(`/purchase-orders/${id}/issue`)).set(auth(adminToken)).send({});
      expect(refused.status).toBe(422);
      expect(refused.body.error.details.missingTypes).toEqual(['Warranty']);
      expect((await header(id)).status).toBe('DRAFT');
      expect(await revisionsOf(id)).toEqual([]);
    } finally {
      await query(`UPDATE terms_types SET is_required = FALSE WHERE code = 'WARRANTY'`);
    }
  });
});

/* ── 3. An issued order: edit refused (TC-2), amendment only ─────────────────────────────────── */

describe('an issued order\'s terms change only by an amendment', () => {
  let po = 0;
  beforeAll(async () => { po = (await okPo(adminToken, sup.S1, { issue: true })).id; });

  it('an edit that changes its terms or payment terms is refused (TC-2); other edits keep them', async () => {
    const rows = (await termsOf(po)).rows as Json[];
    const changed = await request(app).put(api(`/purchase-orders/${po}`)).set(auth(adminToken))
      .send(await editBody(po, sup.S1, { terms: rows.slice(1).map(input) }));
    expect(changed.status).toBe(409);
    expect(changed.body.error.details.rule).toBe('PO_TERMS_AMEND_ONLY');
    const payment = await request(app).put(api(`/purchase-orders/${po}`)).set(auth(adminToken))
      .send(await editBody(po, sup.S1, { paymentTerms: 'Net 15 Days' }));
    expect(payment.status).toBe(409);

    const same = await request(app).put(api(`/purchase-orders/${po}`)).set(auth(adminToken))
      .send(await editBody(po, sup.S1, { terms: rows.map(input), remarks: 'issued, edited' }));
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    const other = await request(app).put(api(`/purchase-orders/${po}`)).set(auth(adminToken)).send(await editBody(po, sup.S1, { remarks: 'again' }));
    expect(other.status).toBe(200);
    expect(await header(po)).toMatchObject({ status: 'OPEN', payment_terms: term.PT3!.description, terms_revision: 0 });
    expect(codes((await termsOf(po)).rows)).toEqual(codes(rows));
  });

  it('needs po_terms.adjust, a reason and a real change', async () => {
    const rows = ((await termsOf(po)).rows as Json[]).map(input);
    expect((await amend(buyerToken, po, { terms: rows, reason: 'Supplier asked for it' })).status).toBe(403);
    expect((await amend(headToken, po, { terms: rows })).status).toBe(422);
    expect((await amend(headToken, po, { terms: rows, reason: 'abc' })).status).toBe(422);
    const same = await amend(headToken, po, { terms: rows, reason: 'Nothing really changes' });
    expect(same.status).toBe(409);
    expect(await revisionsOf(po)).toEqual([{ revision: 0, kind: 'ISSUED' }]);
  });

  it('an amendment adds a revision with its reason, keeps the earlier one, and is audited and in the history', async () => {
    const rows = (await termsOf(po)).rows as Json[];
    const next = rows.map((r) => (r.termCode === 'DT2' ? { termId: term.DT1!.id, termsTypeId: term.DT1!.terms_type_id, text: term.DT1!.description } : input(r)));
    const reason = 'Supplier agreed to deliver within a week.';
    const res = await amend(headToken, po, { terms: next, reason });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.revision).toBe(1);
    expect(await header(po)).toMatchObject({ terms_revision: 1, payment_terms: term.PT3!.description });

    const view = await termsOf(po);
    expect(view).toMatchObject({ revision: 1, frozen: true, lastAmendment: { revision: 1, reason, byName: 'Terms T-PT-HEAD' } });
    expect(codes(view.rows)).toEqual(['DT1', 'PT3', 'Invoice', 'HSN', 'GT1', 'ODA']);
    expect(view.rows[0].source).toBe('MANUAL_PICK');

    const revisions = (await request(app).get(api(`/purchase-orders/${po}/terms/revisions`)).set(auth(buyerToken))).body.data as Json[];
    expect(revisions.map((r) => [r.revision, r.kind, r.reason])).toEqual([[1, 'AMENDMENT', reason], [0, 'ISSUED', '']]);
    expect(codes(revisions[1]!.rows)).toEqual(['DT2', 'PT3', 'Invoice', 'HSN', 'GT1', 'ODA']);

    const audit = await query<Json>(
      `SELECT before_data, after_data, message FROM audit_logs WHERE entity = 'purchase_order' AND entity_id = $1 AND message LIKE 'Terms amended%'`, [String(po)],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.message).toBe(`Terms amended (revision 1): ${reason}`);
    expect(audit[0]!.before_data.terms[0]).toMatchObject({ type: 'Delivery Terms', code: 'DT2' });
    expect(audit[0]!.after_data).toMatchObject({ termsRevision: 1, reason });
    const history = await query<Json>(
      `SELECT action, changed_fields, reason FROM document_history WHERE table_name = 'purchase_order_headers' AND row_id = $1 ORDER BY id DESC LIMIT 1`, [po],
    );
    expect(history[0]).toMatchObject({ action: 'EDIT', reason });
    expect(history[0]!.changed_fields).toContain('terms_revision');

    // A second one: the Payment Terms row changes, and with it payment_terms.
    const third = ((await termsOf(po)).rows as Json[]).map((r) => (r.termCode === 'PT3' ? { termId: term.PT!.id, termsTypeId: term.PT!.terms_type_id, text: term.PT!.description } : input(r)));
    const again = await amend(headToken, po, { terms: third, reason: 'Payment terms renegotiated.' });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(await header(po)).toMatchObject({ terms_revision: 2, payment_terms: term.PT!.description });
  });

  it('a draft, a short-closed and a cancelled order are not amended', async () => {
    const rows = (await request(app).get(api(`/terms/resolve?supplierId=${sup.S1}`)).set(auth(adminToken))).body.data.map(input);
    const draft = await okPo(adminToken, sup.S1);
    expect((await amend(headToken, draft.id, { terms: rows.slice(1), reason: 'Draft is edited instead' })).status).toBe(422);

    const closed = await okPo(adminToken, sup.S1, { issue: true });
    expect((await request(app).post(api(`/purchase-orders/${closed.id}/short-close`)).set(auth(adminToken)).send({ reason: 'Not needed' })).status).toBe(200);
    expect((await amend(headToken, closed.id, { terms: rows.slice(1), reason: 'Too late for this' })).status).toBe(422);

    const cancelled = await okPo(adminToken, sup.S1, { issue: true });
    expect((await request(app).post(api(`/purchase-orders/${cancelled.id}/cancel`)).set(auth(adminToken)).send({ reason: 'Wrong supplier' })).status).toBe(200);
    expect((await amend(headToken, cancelled.id, { terms: rows.slice(1), reason: 'Too late for this' })).status).toBe(422);
  });
});

/* ── 4. Orders issued before 078, master edits, the print contract ───────────────────────────── */

describe('an order issued before the Terms & Conditions master', () => {
  it('carries its payment terms text, prints none of the copy, and is first recorded as it was when amended', async () => {
    const { id } = await okPo(adminToken, sup.S1, { issue: true });
    await asRestore([
      ['DELETE FROM purchase_order_terms_revisions WHERE po_id = $1', [id]],
      ['DELETE FROM purchase_order_terms WHERE po_id = $1', [id]],
      [`UPDATE purchase_order_headers SET terms_revision = NULL, payment_terms = 'Net 45 Days' WHERE id = $1`, [id]],
    ]);
    const view = await termsOf(id);
    expect(view).toMatchObject({ status: 'OPEN', revision: null, frozen: true, legacy: true, legacyPaymentTerms: 'Net 45 Days' });
    expect(view.rows.map((r: Json) => [r.typeName, r.termId, r.text, r.source])).toEqual([['Payment Terms', null, 'Net 45 Days', 'LEGACY']]);
    const { loadPoTermsForPrint } = await import('../modules/terms/index.js');
    const { getDatabase } = await import('../db/index.js');
    expect(await loadPoTermsForPrint(await getDatabase(), id)).toEqual([]);

    const res = await amend(headToken, id, {
      terms: [{ termId: term.DT1!.id, termsTypeId: term.DT1!.terms_type_id, text: term.DT1!.description }, input(view.rows[0])],
      reason: 'Delivery term added on request.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await revisionsOf(id)).toEqual([{ revision: 0, kind: 'LEGACY' }, { revision: 1, kind: 'AMENDMENT' }]);
    const revisions = (await request(app).get(api(`/purchase-orders/${id}/terms/revisions`)).set(auth(adminToken))).body.data as Json[];
    expect(revisions[1]!.rows.map((r: Json) => [r.text, r.source])).toEqual([['Net 45 Days', 'LEGACY']]);
    expect(await header(id)).toMatchObject({ terms_revision: 1, payment_terms: 'Net 45 Days' });
  });
});

describe('a master edit never changes an order\'s copy; the print reads the latest revision', () => {
  it('keeps the issued text, type name and version, and shows the master\'s new text beside it', async () => {
    const { id } = await okPo(adminToken, sup.S1, { issue: true });
    const dt2 = term.DT2!;
    const delivery = dt2.terms_type_id;
    const edited = await request(app).put(api(`/terms/${dt2.id}`)).set(auth(adminToken))
      .send({ code: 'DT2', termsTypeId: delivery, description: 'Within 4 weeks of the purchase order.' });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data.version).toBe(2);
    const renamed = await request(app).put(api(`/terms/types/${delivery}`)).set(auth(adminToken))
      .send({ code: 'DELIVERY', name: 'Delivery Schedule', sortOrder: 10, allowMultiple: true, isRequired: false, isActive: true });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    try {
      const row = (await termsOf(id)).rows[0] as Json;
      expect(row).toMatchObject({
        typeName: 'Delivery Terms', termCode: 'DT2', termVersion: 1, text: dt2.description,
        masterText: 'Within 4 weeks of the purchase order.', masterVersion: 2,
      });
      const { loadPoTermsForPrint } = await import('../modules/terms/index.js');
      const { getDatabase } = await import('../db/index.js');
      expect((await loadPoTermsForPrint(await getDatabase(), id))[0]).toEqual({ typeName: 'Delivery Terms', typeOrder: 10, code: 'DT2', text: dt2.description });

      // Its code is what the orders print: it no longer changes once one carries it.
      const recoded = await request(app).put(api(`/terms/${dt2.id}`)).set(auth(adminToken))
        .send({ code: 'DT2X', termsTypeId: delivery, description: 'Within 4 weeks of the purchase order.' });
      expect(recoded.status).toBe(409);
    } finally {
      await request(app).put(api(`/terms/types/${delivery}`)).set(auth(adminToken))
        .send({ code: 'DELIVERY', name: 'Delivery Terms', sortOrder: 10, allowMultiple: true, isRequired: false, isActive: true });
      await request(app).put(api(`/terms/${dt2.id}`)).set(auth(adminToken)).send({ code: 'DT2', termsTypeId: delivery, description: dt2.description });
    }
  });

  it('takes an order\'s own rows back unchanged after their master term moved to another type or was deactivated', async () => {
    const { id } = await okPo(adminToken, sup.S1, { issue: true });
    const dt2 = term.DT2!;
    const hsn = term.HSN!;
    const moved = await request(app).put(api(`/terms/${dt2.id}`)).set(auth(adminToken))
      .send({ code: 'DT2', termsTypeId: term.PT!.terms_type_id, description: dt2.description });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await query('UPDATE terms_conditions SET is_active = FALSE, is_default = FALSE WHERE id = $1', [hsn.id]);
    try {
      const rows = ((await termsOf(id)).rows as Json[]).map(input);
      const same = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(adminToken)).send(await editBody(id, sup.S1, { terms: rows }));
      expect(same.status, JSON.stringify(same.body)).toBe(200);
      const typed = { termId: null, termsTypeId: term.WR1!.terms_type_id, text: 'One year from the date of supply.' };
      const res = await amend(headToken, id, { terms: [...rows, typed], reason: 'Warranty agreed with the supplier.' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const after = (await termsOf(id)).rows as Json[];
      expect(after.find((r) => r.termCode === 'DT2')).toMatchObject({ typeName: 'Delivery Terms', text: dt2.description });
      expect(after.map((r) => r.termCode)).toEqual(['DT2', 'PT3', '', 'Invoice', 'HSN', 'GT1', 'ODA']);
    } finally {
      await request(app).put(api(`/terms/${dt2.id}`)).set(auth(adminToken)).send({ code: 'DT2', termsTypeId: dt2.terms_type_id, description: dt2.description });
      await query('UPDATE terms_conditions SET is_active = TRUE, is_default = TRUE WHERE id = $1', [hsn.id]);
    }
  });

  it('loadPoTermsForPrint gives the latest revision in print order ([] for no copy)', async () => {
    const { id } = await okPo(adminToken, sup.S2, { issue: true });
    const { loadPoTermsForPrint } = await import('../modules/terms/index.js');
    const { getDatabase } = await import('../db/index.js');
    const db = await getDatabase();
    expect(await loadPoTermsForPrint(db, id)).toEqual([
      { typeName: 'Payment Terms', typeOrder: 50, code: 'PT', text: term.PT!.description },
      { typeName: 'Documents Required Along With Material (Domestic)', typeOrder: 80, code: 'Invoice', text: term.Invoice!.description },
      { typeName: 'Special Conditions', typeOrder: 90, code: 'HSN', text: term.HSN!.description },
      { typeName: 'General Terms', typeOrder: 100, code: 'GT1', text: term.GT1!.description },
      { typeName: 'Order Acknowledgement', typeOrder: 110, code: 'ODA', text: term.ODA!.description },
    ]);
    const rows = ((await termsOf(id)).rows as Json[]).map(input);
    const typed = { termId: null, termsTypeId: term.FRT!.terms_type_id, text: 'Freight paid by the supplier.' };
    expect((await amend(headToken, id, { terms: [...rows, typed], reason: 'Freight agreed separately.' })).status).toBe(200);
    expect((await loadPoTermsForPrint(db, id)).map((t) => [t.typeName, t.code, t.text])).toEqual([
      ['Freight Charges', '', 'Freight paid by the supplier.'],
      ['Payment Terms', 'PT', term.PT!.description],
      ['Documents Required Along With Material (Domestic)', 'Invoice', term.Invoice!.description],
      ['Special Conditions', 'HSN', term.HSN!.description],
      ['General Terms', 'GT1', term.GT1!.description],
      ['Order Acknowledgement', 'ODA', term.ODA!.description],
    ]);
    expect(await loadPoTermsForPrint(db, 99999999)).toEqual([]);
  });
});

/* ── 5. The database guard ───────────────────────────────────────────────────────────────────── */

describe('a kept copy is never changed in place', () => {
  it('refuses an update, and a removal of an issued order\'s copy; allows a deleted order, a reset and a restore', async () => {
    const issued = await okPo(adminToken, sup.S1, { issue: true });
    await expect(query(`UPDATE purchase_order_terms SET term_text = 'changed' WHERE po_id = $1`, [issued.id])).rejects.toThrow(/never changed in place/);
    await expect(query('DELETE FROM purchase_order_terms WHERE po_id = $1 AND revision = 0', [issued.id])).rejects.toThrow(/cannot be removed/);
    await expect(query('DELETE FROM purchase_order_terms_revisions WHERE po_id = $1', [issued.id])).rejects.toThrow(/cannot be removed/);

    // A draft deleted through the API takes its copy with it.
    const draft = await okPo(buyerToken, sup.S1);
    expect((await request(app).delete(api(`/purchase-orders/${draft.id}`)).set(auth(buyerToken))).status).toBe(200);
    expect(await query('SELECT id FROM purchase_order_terms WHERE po_id = $1', [draft.id])).toEqual([]);

    // The transaction reset deletes issued orders' headers; the copies go with them.
    await query('DELETE FROM purchase_order_headers WHERE id = $1', [issued.id]);
    expect(await query('SELECT id FROM purchase_order_terms WHERE po_id = $1', [issued.id])).toEqual([]);
    expect(await query('SELECT po_id FROM purchase_order_terms_revisions WHERE po_id = $1', [issued.id])).toEqual([]);

    // A restore clears the tables with zolex.history_restore on.
    const other = await okPo(adminToken, sup.S1, { issue: true });
    await asRestore([['DELETE FROM purchase_order_terms_revisions WHERE po_id = $1', [other.id]], ['DELETE FROM purchase_order_terms WHERE po_id = $1', [other.id]]]);
    expect(await query('SELECT id FROM purchase_order_terms WHERE po_id = $1', [other.id])).toEqual([]);
  });
});

/* ── 6. Backups ──────────────────────────────────────────────────────────────────────────────── */

describe('backups hold the terms; a restore of an older backup keeps the master', () => {
  const NEW_TABLES = ['terms_types', 'terms_conditions', 'supplier_terms', 'purchase_order_terms', 'purchase_order_terms_revisions'];

  it('the new tables come after every table they reference; the master is kept when a backup lacks it', async () => {
    const { BACKUP_TABLES, KEPT_WHEN_NOT_IN_BACKUP } = await import('../db/restore.js');
    const at = (t: string) => (BACKUP_TABLES as readonly string[]).indexOf(t);
    const links = await query<{ child: string; parent: string }>(
      `SELECT DISTINCT tc.table_name AS child, ccu.table_name AS parent
         FROM information_schema.table_constraints tc
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
        WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY' AND tc.table_name = ANY($1)`,
      [NEW_TABLES],
    );
    expect(links.length).toBeGreaterThan(5);
    for (const l of links) expect([l.child, l.parent, at(l.parent) >= 0 && at(l.parent) < at(l.child)]).toEqual([l.child, l.parent, true]);
    expect(Object.keys(KEPT_WHEN_NOT_IN_BACKUP).filter((t) => NEW_TABLES.includes(t)).sort()).toEqual(['supplier_terms', 'terms_conditions', 'terms_types']);
  });

  it('an older backup brings its orders back without a copy and keeps the master; a newer one puts every copy back', async () => {
    const { collectBackupSnapshot, restoreFromPayload } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    await okPo(adminToken, sup.S1, { issue: true });
    const read = async () => ({
      terms: await query('SELECT * FROM purchase_order_terms ORDER BY id'),
      revisions: await query('SELECT * FROM purchase_order_terms_revisions ORDER BY po_id, revision'),
      master: await query('SELECT * FROM terms_conditions ORDER BY id'),
      own: await query('SELECT * FROM supplier_terms ORDER BY id'),
      headers: await query('SELECT id, terms_revision, payment_terms FROM purchase_order_headers ORDER BY id'),
    });
    const before = await read();
    expect(before.terms.length).toBeGreaterThan(0);
    const full = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;

    // As every backup taken before 078: no terms tables, no terms_revision column.
    const older = JSON.parse(JSON.stringify(full)) as Json;
    for (const t of NEW_TABLES) delete older[t];
    for (const h of older.purchase_order_headers as Json[]) delete h.terms_revision;
    const result = await withTransaction((tx) => restoreFromPayload(tx, { data: older }));
    expect(result.keptAsTheyWere.map((k) => k.table)).toEqual(['terms_types', 'terms_conditions', 'supplier_terms']);
    expect(result.notInBackup).toEqual(['purchase_order_terms', 'purchase_order_terms_revisions']);
    const afterOlder = await read();
    expect(afterOlder.master).toEqual(before.master);
    expect(afterOlder.own).toEqual(before.own);
    expect(afterOlder.terms).toEqual([]);
    expect(afterOlder.revisions).toEqual([]);
    expect(afterOlder.headers.every((h) => h.terms_revision === null)).toBe(true);

    const back = await withTransaction((tx) => restoreFromPayload(tx, { data: full }));
    expect(back.notInBackup).toEqual([]);
    expect(await read()).toEqual(before);
  });
});
