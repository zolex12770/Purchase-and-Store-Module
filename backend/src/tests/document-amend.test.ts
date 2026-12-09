/**
 * Owner directive 5-Dec-2026, Part 2 — amend Indents, Purchase Orders and GRNs after approval
 * (migration 147: indent.adjust, po.adjust, grn.adjust; removed GRN lines are voided, never deleted).
 *
 *   1. Rights: the three permissions exist and go to the roles that could already do the nearest thing.
 *   2. Indent: an approved indent is amended with a reason; a reduced line keeps its decision, a raised
 *      or new line is decided again (by the amender, or sent to the HOD when they raised the indent);
 *      lines on a purchase order keep their item and cannot go below the order or be removed.
 *   3. Purchase order: an issued (also a COMPLETED) order is amended with a reason; a value change on a
 *      received line needs an explicit confirmation; received lines are never removed; the supplier stays
 *      once anything was received; a sheet order keeps its quantities and rates; the status follows.
 *   4. GRN: a posted line is removed only with grn.adjust, a reason and a confirmation; its stock is
 *      reversed, the PO's pending comes back, its open inspection is closed and QC cannot decide on it;
 *      a lot with issues is protected; a sheet GRN keeps its lines; every amendment has an AMEND audit row.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let headToken = '';
let userToken = '';
let storeToken = '';
let grnEditorToken = '';
let uomId = 0;
let supplierId = 0;
let otherSupplierId = 0;
let poTypeId = 0;
let indentTypeId = 0;
let departmentId = 0;
let costCentreId = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const REASON = 'Supplier invoice corrected';

async function signIn(employeeId: string, password: string): Promise<string> {
  const r = await request(app).post(api('/auth/login')).send({ employeeId, password });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data.accessToken as string;
}

async function mkItem(code: string): Promise<number> {
  const r = await request(app).post(api('/items')).set(auth(adminToken))
    .send({ itemCode: code, itemDescription: `Amend test ${code}`, uomId, standardRate: '10' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return Number(r.body.data.id);
}

const stockOf = async (itemId: number) =>
  Number((await query<{ q: string }>('SELECT live_stock_qty AS q FROM items WHERE id = $1', [itemId]))[0]!.q);
const balanceOf = async (poLineId: number) => (await query<{ received_qty: string; pending_grn_qty: string }>(
  'SELECT received_qty, pending_grn_qty FROM v_po_line_balance WHERE po_line_id = $1', [poLineId],
))[0]!;
const poStatus = async (poId: number) =>
  (await query<{ status: string }>('SELECT status FROM purchase_order_headers WHERE id = $1', [poId]))[0]!.status;
const auditRows = (entity: string, id: number) => query<{
  action: string; message: string | null; before_data: Record<string, unknown> | null; after_data: Record<string, unknown> | null;
}>('SELECT action, message, before_data, after_data FROM audit_logs WHERE entity = $1 AND entity_id = $2 ORDER BY id', [entity, String(id)]);

interface PoLine { itemId: number; qty: string; rate?: string; id?: number }
function poBody(lines: PoLine[], extra: Record<string, unknown> = {}) {
  return {
    deliveryDate: '2099-12-31', supplierId, poTypeId,
    lines: lines.map((l) => ({ ...(l.id ? { id: l.id } : {}), itemId: l.itemId, poQty: l.qty, rate: l.rate ?? '10', discountPct: '0', sources: [] })),
    ...extra,
  };
}
async function issuedPo(lines: PoLine[]): Promise<{ id: number; lineIds: number[] }> {
  const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send(poBody(lines, { issue: true }));
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  const id = Number(po.body.data.id);
  const detail = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth(adminToken))).body.data;
  return { id, lineIds: (detail.lines as { po_line_id: number }[]).map((l) => Number(l.po_line_id)) };
}
async function postedGrn(lines: Record<string, unknown>[]): Promise<{ id: number; lineIds: number[] }> {
  const r = await request(app).post(api('/grn')).set(auth(adminToken)).send({ mode: 'PO', post: true, lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const id = Number(r.body.data.id);
  const rows = await query<{ id: number }>('SELECT id FROM grn_lines WHERE grn_id = $1 ORDER BY line_no', [id]);
  return { id, lineIds: rows.map((x) => Number(x.id)) };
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

  uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  poTypeId = await typeLookup('PO_TYPE', 'TAMEND-PT', 'Amend PO Type');
  indentTypeId = await typeLookup('INDENT_TYPE', 'TAMEND-IT', 'Amend Indent Type');
  const mk = async (category: string, code: string, name: string) =>
    (await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name })).body.data.id as number;
  departmentId = await mk('DEPARTMENT', 'TAMEND-D', 'Amend Department');
  costCentreId = await mk('COST_CENTRE', 'TAMEND-CC', 'Amend Cost Centre');
  for (const [name, set] of [['Amend Supplier Pvt Ltd', (v: number) => { supplierId = v; }], ['Amend Other Supplier Pvt Ltd', (v: number) => { otherSupplierId = v; }]] as const) {
    const s = await request(app).post(api('/suppliers')).set(auth(adminToken))
      .send({ supplierName: name, city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
    expect(s.status).toBe(201);
    set(Number(s.body.data.id));
  }

  const roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data as { id: number; code: string }[];
  const roleId = (code: string) => roles.find((r) => r.code === code)!.id;
  const perms = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((grp: { permissions: { id: number; code: string }[] }) => grp.permissions) as { id: number; code: string }[];
  const editorRole = await request(app).post(api('/roles')).set(auth(adminToken)).send({
    code: 'T_AMEND_GRN_EDITOR', name: 'Amend test GRN editor',
    permissionIds: ['grn.view', 'grn.create', 'grn.edit'].map((c) => perms.find((p) => p.code === c)!.id),
  });
  expect(editorRole.status, JSON.stringify(editorRole.body)).toBe(201);
  const users: [string, number, (t: string) => void][] = [
    ['TAM-HEAD', roleId('PURCHASE_HEAD'), (t) => { headToken = t; }],
    ['TAM-USER', roleId('PURCHASE_USER'), (t) => { userToken = t; }],
    ['TAM-STORE', roleId('STORE_USER'), (t) => { storeToken = t; }],
    ['TAM-GRNED', Number(editorRole.body.data.id), (t) => { grnEditorToken = t; }],
  ];
  for (const [employeeId, role, set] of users) {
    const u = await request(app).post(api('/users')).set(auth(adminToken)).send({
      employeeId, employeeName: `Amend test ${employeeId}`, designation: 'test', password: 'Amend@Test2026',
      roleIds: [role], mustChangePassword: false,
    });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    set(await signIn(employeeId, 'Amend@Test2026'));
  }
}, 180_000);

afterAll(async () => { await closeDb?.(); });

/* ── 1. Rights ─────────────────────────────────────────────────────────────── */

describe('the amendment rights (migration 147)', () => {
  it('exist and are held by the roles that could already do the nearest thing', async () => {
    const held = await query<{ role: string; code: string }>(
      `SELECT r.code AS role, p.code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
        WHERE p.code IN ('indent.adjust', 'po.adjust', 'grn.adjust') ORDER BY 1, 2`,
    );
    const has = (role: string, code: string) => held.some((h) => h.role === role && h.code === code);
    for (const code of ['indent.adjust', 'po.adjust', 'grn.adjust']) expect(has('SUPER_ADMIN', code)).toBe(true);
    expect(has('PURCHASE_HEAD', 'indent.adjust')).toBe(true);
    expect(has('HOD', 'indent.adjust')).toBe(true);
    expect(has('PURCHASE_HEAD', 'po.adjust')).toBe(true);
    expect(has('PURCHASE_USER', 'po.adjust')).toBe(true);
    expect(has('STORE_USER', 'grn.adjust')).toBe(true);
    expect(has('PURCHASE_USER', 'indent.adjust')).toBe(false);
    expect(has('PURCHASE_USER', 'grn.adjust')).toBe(false);
    expect(has('STORE_USER', 'po.adjust')).toBe(false);
  });
});

/* ── 2. Indent ─────────────────────────────────────────────────────────────── */

describe('amending an approved indent', () => {
  const body = (lines: { id?: number; itemId: number; indentQty: string }[], amendReason?: string) => ({
    indentTypeId, requiredByDate: '2099-12-31', departmentId, costCentreId, suggestedSupplierId: supplierId,
    lines: lines.map((l) => ({ ...l, estimatedRate: '10' })), ...(amendReason !== undefined ? { amendReason } : {}),
  });
  const lines = (id: number) => query<{ id: number; line_no: number; item_code: string; indent_qty: string; approval_status: string | null; approved_qty: string | null }>(
    'SELECT id, line_no, item_code, indent_qty, approval_status, approved_qty FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no', [id],
  );
  async function approvedIndent(token: string, itemId: number, qty: string): Promise<number> {
    const r = await request(app).post(api('/indents')).set(auth(token)).send({ ...body([{ itemId, indentQty: qty }]), submit: true });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = Number(r.body.data.id);
    const ok = await request(app).post(api(`/indents/${id}/approve`)).set(auth(adminToken)).send({});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    return id;
  }

  it('needs indent.adjust and a reason; a reduced line keeps its approval, a new line is approved by the amender', async () => {
    const itemA = await mkItem('TAM-IND-A');
    const itemB = await mkItem('TAM-IND-B');
    const id = await approvedIndent(userToken, itemA, '10');
    const [l1] = await lines(id);

    const asHead = (await request(app).get(api(`/indents/${id}`)).set(auth(headToken))).body.data;
    expect(asHead.viewer_edit_mode).toBe('AMEND');

    // A Purchase User holds no indent.adjust: refused.
    const byUser = await request(app).put(api(`/indents/${id}`)).set(auth(userToken))
      .send(body([{ id: l1!.id, itemId: itemA, indentQty: '8' }], REASON));
    expect(byUser.status).toBe(403);
    // No reason (or a short one): refused, nothing saved.
    for (const reason of [undefined, 'abc']) {
      const r = await request(app).put(api(`/indents/${id}`)).set(auth(headToken)).send(body([{ id: l1!.id, itemId: itemA, indentQty: '8' }], reason));
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body.error)).toContain('amendReason');
    }
    expect(Number((await lines(id))[0]!.indent_qty)).toBe(10);

    const r = await request(app).put(api(`/indents/${id}`)).set(auth(headToken)).send(body([
      { id: l1!.id, itemId: itemA, indentQty: '8' },
      { itemId: itemB, indentQty: '3' },
    ], REASON));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.status).toBe('APPROVED');
    const after = await lines(id);
    expect(after.map((l) => [l.line_no, l.item_code, Number(l.indent_qty)])).toEqual([[1, 'TAM-IND-A', 8], [2, 'TAM-IND-B', 3]]);
    // The new line was decided by the amender (an approver who did not raise it), never left to inherit the header.
    expect(after[1]!.approval_status).toBe('APPROVED');
    expect(Number(after[1]!.approved_qty)).toBe(3);

    const amend = (await auditRows('purchase_indent', id)).filter((a) => a.action === 'AMEND');
    expect(amend).toHaveLength(1);
    expect(amend[0]!.message).toContain(REASON);
    expect(JSON.stringify(amend[0]!.before_data)).toContain('TAM-IND-A');
    expect(JSON.stringify(amend[0]!.after_data)).toContain('TAM-IND-B');
  });

  it('a line on a purchase order keeps its item and its ordered quantity; the raiser cannot approve what they change', async () => {
    const itemA = await mkItem('TAM-IND-C');
    const itemB = await mkItem('TAM-IND-D');
    const id = await approvedIndent(headToken, itemA, '10');
    const [l1] = await lines(id);
    const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
      deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
      lines: [{ itemId: itemA, poQty: '6', rate: '10', discountPct: '0', sources: [{ indentLineId: l1!.id, consumedQty: '6' }] }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);

    const put = (token: string, ls: { id?: number; itemId: number; indentQty: string }[]) =>
      request(app).put(api(`/indents/${id}`)).set(auth(token)).send(body(ls, REASON));
    const below = await put(headToken, [{ id: l1!.id, itemId: itemA, indentQty: '5' }]);
    expect(below.status).toBe(422);
    expect(below.body.error.details.rule).toBe('INDENT_AMEND_BELOW_ORDERED');
    const otherItem = await put(headToken, [{ id: l1!.id, itemId: itemB, indentQty: '10' }]);
    expect(otherItem.status).toBe(422);
    expect(otherItem.body.error.details.rule).toBe('INDENT_AMEND_LINE_ON_PO');
    const removed = await put(headToken, [{ itemId: itemB, indentQty: '2' }]);
    expect(removed.status).toBe(422);
    expect(removed.body.error.details.rule).toBe('INDENT_AMEND_LINE_ON_PO');
    // The head raised this indent: a raised quantity on an ordered line must be approved now, by someone else.
    const raised = await put(headToken, [{ id: l1!.id, itemId: itemA, indentQty: '12' }]);
    expect(raised.status).toBe(422);
    expect(raised.body.error.details.rule).toBe('INDENT_AMEND_NEEDS_APPROVER');

    // A new line by the raiser goes to the HOD queue, it is not approved.
    const added = await put(headToken, [{ id: l1!.id, itemId: itemA, indentQty: '10' }, { itemId: itemB, indentQty: '2' }]);
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect((await lines(id))[1]!.approval_status).toBe('PENDING_HOD');
    // The unchanged line keeps its decision (it follows the approved header): not decided again.
    expect((await lines(id))[0]!.approval_status).toBeNull();

    // A Super Admin may raise it and approves the new quantity at once.
    const bySuper = await put(adminToken, [{ id: l1!.id, itemId: itemA, indentQty: '12' }, { id: (await lines(id))[1]!.id, itemId: itemB, indentQty: '2' }]);
    expect(bySuper.status, JSON.stringify(bySuper.body)).toBe(200);
    const after = await lines(id);
    expect(after[0]!.approval_status).toBe('APPROVED');
    expect(Number(after[0]!.approved_qty)).toBe(12);
    // Nothing on the purchase order changed.
    expect(Number((await query<{ q: string }>('SELECT consumed_qty AS q FROM po_indent_sources WHERE indent_line_id = $1', [l1!.id]))[0]!.q)).toBe(6);
  });
});

/* ── 3. Purchase order ─────────────────────────────────────────────────────── */

describe('amending an issued purchase order', () => {
  it('needs po.adjust and a reason; a received line value change needs a confirmation; received lines stay', async () => {
    const itemA = await mkItem('TAM-PO-A');
    const itemB = await mkItem('TAM-PO-B');
    const po = await issuedPo([{ itemId: itemA, qty: '10' }]);
    await postedGrn([{ poLineId: po.lineIds[0], grnQty: '4' }]);
    expect(await poStatus(po.id)).toBe('PARTIALLY_RECEIVED');
    const put = (token: string, b: Record<string, unknown>) => request(app).put(api(`/purchase-orders/${po.id}`)).set(auth(token)).send(b);
    const line = (extra: Partial<PoLine> = {}) => ({ id: po.lineIds[0], itemId: itemA, qty: '10', ...extra });

    expect((await put(storeToken, poBody([line()], { amendReason: REASON }))).status).toBe(403);
    // On an order not yet COMPLETED the reason is optional, but checked when given.
    const shortReason = await put(userToken, poBody([line({ qty: '12' })], { amendReason: 'x' }));
    expect(shortReason.status).toBe(422);
    expect(JSON.stringify(shortReason.body.error)).toContain('amendReason');
    expect((await put(userToken, poBody([line()]))).status).toBe(200);

    // A rate change on a line with receipts: 409 with the received value before and after, nothing saved.
    const ask = await put(userToken, poBody([line({ rate: '12' })], { amendReason: REASON }));
    expect(ask.status).toBe(409);
    expect(ask.body.error.details.rule).toBe('RECEIVED_VALUE_CONFIRMATION_REQUIRED');
    expect(ask.body.error.details.lines[0].receivedQty).toMatch(/^4(\.0+)?$/);
    expect(Number((await query<{ rate: string }>('SELECT rate FROM purchase_order_lines WHERE id = $1', [po.lineIds[0]]))[0]!.rate)).toBe(10);
    const confirmed = await put(userToken, poBody([line({ rate: '12' })], { amendReason: REASON, confirmReceivedValueChange: true }));
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(Number((await query<{ rate: string }>('SELECT rate FROM purchase_order_lines WHERE id = $1', [po.lineIds[0]]))[0]!.rate)).toBe(12);
    // The GRN's own records are not rewritten.
    expect(Number((await query<{ rate: string }>('SELECT rate FROM grn_lines WHERE po_line_id = $1', [po.lineIds[0]]))[0]!.rate)).toBe(10);

    // A received line cannot be removed; the supplier cannot change once received.
    const removeReceived = await put(userToken, poBody([{ itemId: itemB, qty: '2' }], { amendReason: REASON }));
    expect(removeReceived.status).toBe(422);
    expect(removeReceived.body.error.details.rule).toBe('PO_AMEND_LINE_HAS_RECEIPTS');
    const supplier = await put(userToken, { ...poBody([line({ rate: '12' })], { amendReason: REASON }), supplierId: otherSupplierId });
    expect(supplier.status).toBe(422);
    expect(supplier.body.error.details.rule).toBe('PO_AMEND_SUPPLIER_RECEIVED');

    // Adding a line keeps the order issued; the AMEND audit row has the old and new lines.
    const add = await put(userToken, poBody([line({ rate: '12' }), { itemId: itemB, qty: '2' }], { amendReason: REASON }));
    expect(add.status, JSON.stringify(add.body)).toBe(200);
    expect(await poStatus(po.id)).toBe('PARTIALLY_RECEIVED');
    const amend = (await auditRows('purchase_order', po.id)).filter((a) => a.action === 'AMEND');
    expect(amend.length).toBeGreaterThanOrEqual(2);
    expect(amend.at(-1)!.message).toContain(REASON);
    expect(JSON.stringify(amend.at(-1)!.after_data)).toContain('TAM-PO-B');
  });

  it('a COMPLETED order is amended too, and its status follows the new quantities', async () => {
    const itemA = await mkItem('TAM-PO-C');
    const po = await issuedPo([{ itemId: itemA, qty: '4' }]);
    await postedGrn([{ poLineId: po.lineIds[0], grnQty: '4' }]);
    expect(await poStatus(po.id)).toBe('COMPLETED');
    // Reopening a COMPLETED order always needs a reason.
    const noReason = await request(app).put(api(`/purchase-orders/${po.id}`)).set(auth(userToken))
      .send(poBody([{ id: po.lineIds[0], itemId: itemA, qty: '6' }]));
    expect(noReason.status).toBe(422);
    expect(JSON.stringify(noReason.body.error)).toContain('amendReason');
    expect(await poStatus(po.id)).toBe('COMPLETED');
    const r = await request(app).put(api(`/purchase-orders/${po.id}`)).set(auth(userToken))
      .send(poBody([{ id: po.lineIds[0], itemId: itemA, qty: '6' }], { amendReason: REASON }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await poStatus(po.id)).toBe('PARTIALLY_RECEIVED');
    expect(await balanceOf(po.lineIds[0]!)).toEqual({ received_qty: '4.0000', pending_grn_qty: '2.0000' });
    // Not below what was received.
    const below = await request(app).put(api(`/purchase-orders/${po.id}`)).set(auth(userToken))
      .send(poBody([{ id: po.lineIds[0], itemId: itemA, qty: '3' }], { amendReason: REASON }));
    expect(below.status).toBe(422);
  });

  it('an order from the Google Sheet keeps its lines, quantities and rates', async () => {
    const itemA = await mkItem('TAM-PO-D');
    const po = await issuedPo([{ itemId: itemA, qty: '5' }]);
    await query('UPDATE purchase_order_headers SET created_by = NULL WHERE id = $1', [po.id]);
    const r = await request(app).put(api(`/purchase-orders/${po.id}`)).set(auth(userToken))
      .send(poBody([{ id: po.lineIds[0], itemId: itemA, qty: '7' }], { amendReason: REASON }));
    expect(r.status).toBe(422);
    expect(r.body.error.details.rule).toBe('PO_AMEND_SHEET_OWNED');
    expect(Number((await query<{ q: string }>('SELECT po_qty AS q FROM purchase_order_lines WHERE id = $1', [po.lineIds[0]]))[0]!.q)).toBe(5);
  });
});

/* ── 4. GRN ────────────────────────────────────────────────────────────────── */

describe('amending a posted GRN', () => {
  const put = (token: string, id: number, b: Record<string, unknown>) => request(app).put(api(`/grn/${id}`)).set(auth(token)).send({ mode: 'PO', post: true, ...b });

  it('removes a line only with grn.adjust, a reason and a confirmation; the stock and the PO pending come back', async () => {
    const itemA = await mkItem('TAM-GRN-A');
    const itemB = await mkItem('TAM-GRN-B');
    const poA = await issuedPo([{ itemId: itemA, qty: '10' }]);
    const poB = await issuedPo([{ itemId: itemB, qty: '5' }]);
    const grn = await postedGrn([{ poLineId: poA.lineIds[0], grnQty: '4' }, { poLineId: poB.lineIds[0], grnQty: '5' }]);
    expect(await stockOf(itemB)).toBe(5);
    expect(await poStatus(poB.id)).toBe('COMPLETED');
    const keep = { id: grn.lineIds[0], poLineId: poA.lineIds[0], grnQty: '4' };
    const removal = { lines: [keep], removeLineIds: [grn.lineIds[1]] };

    expect((await put(grnEditorToken, grn.id, { ...removal, amendReason: REASON, confirmAmendment: true })).status).toBe(403);
    const unconfirmed = await put(storeToken, grn.id, { ...removal, amendReason: REASON });
    expect(unconfirmed.status).toBe(422);
    expect(JSON.stringify(unconfirmed.body.error)).toContain('confirmAmendment');
    const noReason = await put(storeToken, grn.id, { ...removal, confirmAmendment: true });
    expect(noReason.status).toBe(422);
    expect(JSON.stringify(noReason.body.error)).toContain('amendReason');
    // Leaving the line out without removeLineIds is not a removal.
    expect((await put(storeToken, grn.id, { lines: [keep], amendReason: REASON })).status).toBe(422);
    expect(await stockOf(itemB)).toBe(5);

    const ok = await put(storeToken, grn.id, { ...removal, amendReason: REASON, confirmAmendment: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    // The line is kept, voided, with who/why; its stock went back out through the ledger.
    const [voided] = await query<{ grn_qty: string; voided_at: string | null; void_reason: string | null; voided_by: number | null }>(
      'SELECT grn_qty, voided_at, void_reason, voided_by FROM grn_lines WHERE id = $1', [grn.lineIds[1]],
    );
    expect(Number(voided!.grn_qty)).toBe(0);
    expect(voided!.voided_at).not.toBeNull();
    expect(voided!.void_reason).toContain(REASON);
    expect(voided!.voided_by).not.toBeNull();
    expect(await stockOf(itemB)).toBe(0);
    expect(await stockOf(itemA)).toBe(4);
    const reversal = await query<{ outward_qty: string }>(
      "SELECT outward_qty FROM stock_ledger WHERE grn_line_id = $1 AND txn_type = 'GRN_REVERSAL'", [grn.lineIds[1]],
    );
    expect(reversal.map((x) => Number(x.outward_qty))).toEqual([5]);
    expect(Number((await query<{ q: string }>('SELECT qty AS q FROM grn_line_mlns WHERE grn_line_id = $1', [grn.lineIds[1]]))[0]!.q)).toBe(0);
    // The PO it was received on is pending again, and its status follows.
    expect(await balanceOf(poB.lineIds[0]!)).toEqual({ received_qty: '0.0000', pending_grn_qty: '5.0000' });
    expect(await poStatus(poB.id)).toBe('OPEN');

    // The GRN shows it under removed lines; lists and the PO no longer count it.
    const detail = (await request(app).get(api(`/grn/${grn.id}`)).set(auth(adminToken))).body.data;
    const removedLine = (detail.lines as { id: number; voided_at: string | null; void_reason: string | null }[]).find((l) => Number(l.id) === grn.lineIds[1]);
    expect(removedLine?.voided_at).toBeTruthy();
    const poDetail = (await request(app).get(api(`/purchase-orders/${poB.id}`)).set(auth(adminToken))).body.data;
    expect((poDetail.grns ?? []).length).toBe(0);

    const amend = (await auditRows('grn', grn.id)).filter((a) => a.action === 'AMEND');
    expect(amend).toHaveLength(1);
    expect(amend[0]!.message).toContain(REASON);
    expect(JSON.stringify(amend[0]!.after_data)).toContain('removedLines');
    const history = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM document_history WHERE reason LIKE 'Amended after posting: %' AND reason LIKE $1", [`%${REASON}%`],
    );
    expect(history[0]!.n).toBeGreaterThan(0);

    // A removed line stays removed: it cannot be sent again or removed again; a line is never both kept and removed.
    const again = await put(storeToken, grn.id, { lines: [keep, { id: grn.lineIds[1], poLineId: poB.lineIds[0], grnQty: '5' }], amendReason: REASON });
    expect(again.status).toBe(422);
    expect(again.body.error.details.rule).toBe('GRN_LINE_REMOVED');
    const twice = await put(storeToken, grn.id, { ...removal, amendReason: REASON, confirmAmendment: true });
    expect(twice.status).toBe(422);
    expect(twice.body.error.details.rule).toBe('GRN_LINE_REMOVED');
    const empty = await put(storeToken, grn.id, { lines: [keep], removeLineIds: [grn.lineIds[0]], amendReason: REASON, confirmAmendment: true });
    expect(empty.status).toBe(422);
    expect(JSON.stringify(empty.body.error)).toContain('removeLineIds');
    expect(await stockOf(itemA)).toBe(4);
  });

  it('a quantity correction needs no grn.adjust (a reason given is checked); a lot with issues keeps what was issued from it', async () => {
    const item = await mkItem('TAM-GRN-L');
    const po = await issuedPo([{ itemId: item, qty: '10' }]);
    const grn = await postedGrn([{ poLineId: po.lineIds[0], grnQty: '10' }]);
    const line = (qty: string) => [{ id: grn.lineIds[0], poLineId: po.lineIds[0], grnQty: qty }];
    expect((await put(grnEditorToken, grn.id, { lines: line('9'), amendReason: 'x' })).status).toBe(422);
    const corrected = await put(grnEditorToken, grn.id, { lines: line('9'), amendReason: REASON });
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);
    expect(await stockOf(item)).toBe(9);
    expect(await balanceOf(po.lineIds[0]!)).toEqual({ received_qty: '9.0000', pending_grn_qty: '1.0000' });

    // 3 issued from the lot (a direct issue): the line may not go below 3, nor be removed.
    const [lot] = await query<{ mln_no: string }>('SELECT mln_no FROM grn_line_mlns WHERE grn_line_id = $1', [grn.lineIds[0]]);
    await query(
      `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_no, mln_no, outward_qty, balance_qty, txn_date)
       VALUES ($1, 'DIRECT_ISSUE', 'DIRECT_ISSUE', 'TAM-DI-1', $2, 3, 6, CURRENT_DATE)`, [item, lot!.mln_no],
    );
    await query('UPDATE items SET live_stock_qty = live_stock_qty - 3 WHERE id = $1', [item]);
    const tooLow = await put(storeToken, grn.id, { lines: line('2'), amendReason: REASON });
    expect(tooLow.status).toBe(422);
    expect(tooLow.body.error.details.rule).toBe('GRN_AMEND_LOT_ISSUED');
    expect(await stockOf(item)).toBe(6);
    const fine = await put(storeToken, grn.id, { lines: line('5'), amendReason: REASON });
    expect(fine.status, JSON.stringify(fine.body)).toBe(200);
    expect(await stockOf(item)).toBe(2);
  });

  it('removing a line held for QC closes its inspection, QC cannot decide on it, and the GRN needs no QC any more', async () => {
    const itemA = await mkItem('TAM-GRN-QA');
    const itemQ = await mkItem('TAM-GRN-QQ');
    const po = await issuedPo([{ itemId: itemA, qty: '5' }, { itemId: itemQ, qty: '5' }]);
    const grn = await postedGrn([
      { poLineId: po.lineIds[0], grnQty: '5', qcRequired: false },
      { poLineId: po.lineIds[1], grnQty: '5', qcRequired: true },
    ]);
    const [insp] = await query<{ id: number; status: string }>('SELECT id, status FROM qc_inspections WHERE grn_line_id = $1', [grn.lineIds[1]]);
    expect(insp).toBeTruthy();
    expect(await stockOf(itemQ)).toBe(0);
    const r = await put(storeToken, grn.id, {
      lines: [{ id: grn.lineIds[0], poLineId: po.lineIds[0], grnQty: '5', qcRequired: false }],
      removeLineIds: [grn.lineIds[1]], amendReason: REASON, confirmAmendment: true,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const [closed] = await query<{ status: string }>('SELECT status FROM qc_inspections WHERE id = $1', [insp!.id]);
    expect(closed!.status).toBe('CANCELLED');
    const decide = await request(app).post(api(`/qc/inspections/${insp!.id}/decide`)).set(auth(adminToken))
      .send({ status: 'QC_PASSED', acceptedQty: 5, rejectedQty: 0 });
    expect(decide.status).toBe(422);
    expect(decide.body.error.details.rule).toBe('GRN_LINE_REMOVED');
    expect(await stockOf(itemQ)).toBe(0);
    expect((await query<{ qc_status: string }>('SELECT qc_status FROM grn_headers WHERE id = $1', [grn.id]))[0]!.qc_status).toBe('NOT_APPLICABLE');
  });

  it('a GRN imported from the sheet keeps its lines', async () => {
    const itemA = await mkItem('TAM-GRN-SA');
    const itemB = await mkItem('TAM-GRN-SB');
    const po = await issuedPo([{ itemId: itemA, qty: '5' }, { itemId: itemB, qty: '5' }]);
    const grn = await postedGrn([{ poLineId: po.lineIds[0], grnQty: '5' }, { poLineId: po.lineIds[1], grnQty: '5' }]);
    await query('UPDATE grn_headers SET created_by = NULL WHERE id = $1', [grn.id]);
    const r = await put(adminToken, grn.id, {
      lines: [{ id: grn.lineIds[0], poLineId: po.lineIds[0], grnQty: '5' }],
      removeLineIds: [grn.lineIds[1]], amendReason: REASON, confirmAmendment: true,
    });
    expect(r.status).toBe(422);
    expect(r.body.error.details.rule).toBe('GRN_AMEND_SHEET_OWNED');
    expect(await stockOf(itemB)).toBe(5);
  });
});
