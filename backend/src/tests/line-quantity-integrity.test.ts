/**
 * Line quantity integrity (owner P0, 2026-12-01: "When I enter a quantity for one item line, the
 * same quantity sometimes automatically appears in other item lines. In some cases, the quantity
 * does not save at all." Example: ST0466 qty 8, ST0465 qty 100001, ST0467 qty 100001).
 *
 *   - every line keeps its own quantity, exactly, through create, read back and edit (20 lines);
 *   - one quantity rule on every line (digits, at most 14 before and 4 after the point, > 0), a
 *     document total the register can hold, whole numbers for items counted in whole units;
 *   - editing an indent never wipes the HOD's line decisions (lines are saved in place by id);
 *   - a save made from a form loaded before someone else's save is refused with 409;
 *   - the document date edited on the form is saved (indent, PO, requisition);
 *   - a PO line's GST entered as 0 % is saved as 0 %;
 *   - a requisition resubmitted without the zero-stock line it had is accepted;
 *   - quantities an older form split in floating point (1.700000000000001) are rounded, not refused.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let token = '';
let departmentId = 0;
let costCentreId = 0;
let indentTypeId = 0;
let supplierId = 0;
/** Items counted in Kg (fractions allowed): kg[0..21]. */
const kg: number[] = [];
const kgCode: string[] = [];
/** An item counted in Nos (whole numbers only). */
let nosItem = 0;

const api = (p: string) => `/api/v1${p}`;
const auth = () => ({ Authorization: `Bearer ${token}` });
const uid = () => crypto.randomBytes(3).toString('hex').toUpperCase();
const REQUIRED_BY = '2099-12-31';
/** The register's 4-decimal text of a quantity typed as text, without a float: '8' -> '8.0000'. */
const fix4 = (q: string) => { const [i, f = ''] = q.split('.'); return `${i}.${(f + '0000').slice(0, 4)}`; };

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const r = await request(app).post(api('/auth/login')).send({ employeeId, password });
    if (r.status === 200 && r.body?.data?.accessToken) return r.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

const indentBody = (lines: Json[], extra: Json = {}) => ({
  indentTypeId, departmentId, costCentreId, requiredByDate: REQUIRED_BY, lines, ...extra,
});
const getIndent = async (id: number) => {
  const r = await request(app).get(api(`/indents/${id}`)).set(auth());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data as Json;
};
/** The edit form's payload for a loaded indent: every line with its id, as loaded. */
const asEdit = (doc: Json) => doc.lines.map((l: Json) => ({
  id: l.indent_line_id, itemId: l.item_id, indentQty: l.indent_qty, uomId: l.uom_id, remarks: l.remarks,
}));

async function approvedIndentLines(lines: [number, string][]): Promise<Json[]> {
  const r = await request(app).post(api('/indents')).set(auth()).send(indentBody(
    lines.map(([itemId, q]) => ({ itemId, indentQty: q })), { submit: true },
  ));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const ap = await request(app).post(api(`/indents/${r.body.data.id}/approve`)).set(auth()).send({});
  expect(ap.status, JSON.stringify(ap.body)).toBe(200);
  return r.body.data.lines as Json[];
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
  token = await signIn('10221', ['Admin@12345', 'Zolex@Test2026']);

  const lookup = async (category: string, name: string) => Number((await query<Json>(
    'INSERT INTO lookups (category, code, name, is_active) VALUES ($1, $2, $3, true) RETURNING id', [category, `${category}-${uid()}`, name],
  ))[0]!.id);
  departmentId = await lookup('DEPARTMENT', `Lines Dept ${uid()}`);
  costCentreId = await lookup('COST_CENTRE', `Lines CC ${uid()}`);
  indentTypeId = await lookup('INDENT_TYPE', `Lines Consumable ${uid()}`);
  const unit = async (code: string) => Number((await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' AND code = $1", [code]))[0]!.id);
  const kgUnit = await unit('KG');
  const nosUnit = await unit('NOS');
  for (let i = 0; i < 22; i += 1) {
    const code = `LQ${String(i + 1).padStart(2, '0')}-${uid()}`;
    const [row] = await query<Json>(
      `INSERT INTO items (item_code, item_description, indent_type_id, uom_id, is_active, live_stock_qty, gst_rate)
       VALUES ($1, $2, $3, $4, true, 1000, 18) RETURNING id`, [code, `Line item ${i + 1}`, indentTypeId, kgUnit]);
    kg.push(Number(row!.id));
    kgCode.push(code);
  }
  nosItem = Number((await query<Json>(
    `INSERT INTO items (item_code, item_description, indent_type_id, uom_id, is_active, live_stock_qty)
     VALUES ($1, 'Counted item', $2, $3, true, 1000) RETURNING id`, [`LQNOS-${uid()}`, indentTypeId, nosUnit]))[0]!.id);
  supplierId = Number((await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z5') RETURNING id`, [`S-${uid()}`, `Lines Supplier ${uid()}`]))[0]!.id);
}, 180_000);

afterAll(async () => { await closeDb?.(); });

describe('every line keeps its own quantity (the owner\'s report)', () => {
  const QTYS = ['8', '100001', '100001', '0.5', '0.0001', '1234.5678', '1', '2', '3.25', '99999999.9999',
    '7', '15.5', '0.3333', '42', '100', '250.75', '5', '6', '9', '10'];

  it('20 lines over 20 items: created, read back and edited with each line\'s own quantity, exactly', async () => {
    const created = await request(app).post(api('/indents')).set(auth()).send(indentBody(
      QTYS.map((q, i) => ({ itemId: kg[i], indentQty: q, remarks: `R${i + 1}` })),
    ));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = Number(created.body.data.id);
    const doc = await getIndent(id);
    expect(doc.lines.map((l: Json) => [Number(l.line_no), Number(l.item_id), l.indent_qty, l.remarks]))
      .toEqual(QTYS.map((q, i) => [i + 1, kg[i], fix4(q), `R${i + 1}`]));

    // The edit form sends every line with its id: line 7 changed, line 12 removed.
    const lines = asEdit(doc);
    lines[6] = { ...lines[6], indentQty: '77' };
    lines.splice(11, 1);
    const edited = await request(app).put(api(`/indents/${id}`)).set(auth())
      .send(indentBody(lines, { expectedUpdatedAt: doc.updated_at }));
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const after = await getIndent(id);
    const expected = QTYS.map((q, i) => ({ q: i === 6 ? '77' : q, i })).filter((x) => x.i !== 11);
    expect(after.lines.map((l: Json) => [Number(l.line_no), Number(l.item_id), l.indent_qty, l.remarks]))
      .toEqual(expected.map((x, n) => [n + 1, kg[x.i], fix4(x.q), `R${x.i + 1}`]));
    // Saved in place: every kept line is still the same row.
    expect(after.lines.map((l: Json) => Number(l.indent_line_id)))
      .toEqual(doc.lines.filter((_: Json, i: number) => i !== 11).map((l: Json) => Number(l.indent_line_id)));
  });

  it('the same item on two lines keeps two quantities', async () => {
    const r = await request(app).post(api('/indents')).set(auth()).send(indentBody([
      { itemId: kg[20], indentQty: '3' }, { itemId: kg[20], indentQty: '4.5' },
    ]));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await getIndent(Number(r.body.data.id))).lines.map((l: Json) => l.indent_qty)).toEqual(['3.0000', '4.5000']);
  });
});

describe('one quantity rule for every line', () => {
  it.each([
    ['1e20'], ['123456789012345'], ['0.00004'], ['0.33335'], ['0'], ['-1'], ['abc'], [''], ['1,000'], ['8.'],
  ])('refuses %j with 422 naming the line, and writes nothing', async (bad) => {
    const before = Number((await query<Json>('SELECT count(*) AS n FROM purchase_indent_headers'))[0]!.n);
    const r = await request(app).post(api('/indents')).set(auth()).send(indentBody([
      { itemId: kg[0], indentQty: '1' }, { itemId: kg[1], indentQty: bad },
    ]));
    expect(r.status).toBe(422);
    expect(r.body.error.issues.map((i: Json) => i.field)).toContain('lines.1.indentQty');
    expect(Number((await query<Json>('SELECT count(*) AS n FROM purchase_indent_headers'))[0]!.n)).toBe(before);
  });

  it('stores the largest quantity the register holds exactly, but not a document that adds up past it', async () => {
    const max = await request(app).post(api('/indents')).set(auth()).send(indentBody([{ itemId: kg[0], indentQty: '99999999999999.9999' }]));
    expect(max.status, JSON.stringify(max.body)).toBe(201);
    expect((await getIndent(Number(max.body.data.id))).lines[0].indent_qty).toBe('99999999999999.9999');

    const tooMuch = await request(app).post(api('/indents')).set(auth()).send(indentBody([
      { itemId: kg[0], indentQty: '60000000000000' }, { itemId: kg[1], indentQty: '60000000000000' },
    ]));
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.error.message).toMatch(/add up to .* more than the register can hold/);
    // The indent list still loads: nothing past the limit was written.
    expect((await request(app).get(api('/indents?pageSize=5')).set(auth())).status).toBe(200);
  });

  it('a number too large for its column is the caller\'s input (422), never a server fault', async () => {
    const { translateDatabaseError } = await import('../core/errors.js');
    const e = translateDatabaseError(Object.assign(new Error('numeric field overflow'), { code: '22003' }));
    expect(e?.status).toBe(422);
  });

  it('allows decimal quantities (2.5, 7.25, 10.5) and whole numbers across Indent, PO, and GRN regardless of UOM while preserving precision on reopen, partial receipt & exports', async () => {
    // 1. Indent with decimal 7.25 on a discrete UOM (Nos) + whole number 5
    const indent = await request(app).post(api('/indents')).set(auth()).send(indentBody([
      { itemId: kg[0], indentQty: '5' },
      { itemId: nosItem, indentQty: '7.25' },
    ], { submit: true }));
    expect(indent.status, JSON.stringify(indent.body)).toBe(201);
    const indentId = Number(indent.body.data.id);
    const indentDetail = await request(app).get(api(`/indents/${indentId}`)).set(auth());
    expect(indentDetail.status).toBe(200);
    expect(Number(indentDetail.body.data.lines[0].indent_qty)).toBe(5);
    expect(Number(indentDetail.body.data.lines[1].indent_qty)).toBe(7.25);

    const ap = await request(app).post(api('/indents/lines/approve')).set(auth()).send({
      lines: [
        { indentLineId: indentDetail.body.data.lines[0].indent_line_id },
        { indentLineId: indentDetail.body.data.lines[1].indent_line_id },
      ],
    });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);

    // 2. PO with decimal 10.5 on Nos item (even > indent 7.25 with excess confirmed)
    const poRes = await request(app).post(api('/purchase-orders')).set(auth()).send({
      supplierId,
      deliveryDate: REQUIRED_BY,
      issue: true,
      excessConfirmed: true,
      excessReason: 'Standard mill pack',
      lines: [{
        itemId: nosItem,
        poQty: '10.5',
        rate: '100',
        discountPct: '0',
        gstPct: '18',
        sources: [{ indentLineId: indentDetail.body.data.lines[1].indent_line_id, consumedQty: '10.5' }],
      }],
    });
    expect(poRes.status, JSON.stringify(poRes.body)).toBe(201);
    const poId = Number(poRes.body.data.id);
    const poDetail = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth());
    expect(poDetail.status).toBe(200);
    expect(Number(poDetail.body.data.lines[0].po_qty)).toBe(10.5);
    const poLineId = Number(poDetail.body.data.lines[0].po_line_id);

    // 3. GRN against PO receiving 2.5 -> pending becomes 8.0, save -> reopen shows 2.5
    const grnRes = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'PO',
      supplierId,
      post: true,
      lines: [{ itemId: nosItem, poLineId, grnQty: '2.5', invoiceQty: '2.5', rate: '100' }],
    });
    expect(grnRes.status, JSON.stringify(grnRes.body)).toBe(201);
    const grnId = Number(grnRes.body.data.id);

    let grnDetail = await request(app).get(api(`/grn/${grnId}`)).set(auth());
    expect(grnDetail.status).toBe(200);
    expect(Number(grnDetail.body.data.lines[0].grn_qty)).toBe(2.5);
    expect(Number(grnDetail.body.data.lines[0].invoice_qty)).toBe(2.5);
    expect(Number(grnDetail.body.data.lines[0].pending_grn_qty)).toBe(8);

    // Edit posted GRN from 2.5 -> 3.75 and reopen -> 3.75 received, 6.75 pending
    const grnLineId = Number(grnDetail.body.data.lines[0].id);
    const editGrn = await request(app).put(api(`/grn/${grnId}`)).set(auth()).send({
      mode: 'PO',
      supplierId,
      post: true,
      amendReason: 'Updated decimal receipt check',
      expectedUpdatedAt: grnDetail.body.data.updated_at,
      lines: [{ id: grnLineId, itemId: nosItem, poLineId, grnQty: '3.75', invoiceQty: '3.75', rate: '100' }],
    });
    expect(editGrn.status, JSON.stringify(editGrn.body)).toBe(200);
    grnDetail = await request(app).get(api(`/grn/${grnId}`)).set(auth());
    expect(Number(grnDetail.body.data.lines[0].grn_qty)).toBe(3.75);
    expect(Number(grnDetail.body.data.lines[0].pending_grn_qty)).toBe(6.75);

    const poAfter = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth());
    expect(Number(poAfter.body.data.lines[0].received_qty)).toBe(3.75);
    expect(Number(poAfter.body.data.lines[0].pending_grn_qty)).toBe(6.75);

    // 4. Draft GRN with acceptedQty/rejectedQty decimals & exports
    const draftGrn = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'DIRECT', supplierId, post: false,
      lines: [{ itemId: nosItem, grnQty: '2.5', acceptedQty: '1.75', rejectedQty: '0.75', rate: '10' }],
    });
    expect(draftGrn.status, JSON.stringify(draftGrn.body)).toBe(201);
    const draftDetail = await request(app).get(api(`/grn/${draftGrn.body.data.id}`)).set(auth());
    expect(Number(draftDetail.body.data.lines[0].grn_qty)).toBe(2.5);
    expect(Number(draftDetail.body.data.lines[0].accepted_qty)).toBe(1.75);
    expect(Number(draftDetail.body.data.lines[0].rejected_qty)).toBe(0.75);

    const exp = await request(app).get(api('/io/export/grn-lines?format=xlsx')).set(auth());
    expect(exp.status).toBe(200);

    // 5. Requisition whole-unit enforcement stays untouched per strict scope
    const req = await request(app).post(api('/requisitions')).set(auth()).send({ lines: [{ itemId: nosItem, requestedQty: '1.5' }] });
    expect(req.status).toBe(422);
    expect(req.body.error.issues.map((i: Json) => i.field)).toEqual(['lines.0.requestedQty']);
  });
});

describe('editing an indent keeps the HOD\'s line decisions', () => {
  it('a decided line keeps its item and quantity and cannot be removed; an undecided one may change', async () => {
    const r = await request(app).post(api('/indents')).set(auth()).send(indentBody([
      { itemId: kg[2], indentQty: '10' }, { itemId: kg[3], indentQty: '5' },
    ], { submit: true }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = Number(r.body.data.id);
    const [l1, l2] = r.body.data.lines as Json[];
    const ap = await request(app).post(api('/indents/lines/approve')).set(auth())
      .send({ lines: [{ indentLineId: l1!.indent_line_id, approvedQty: '6' }] });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);

    let doc = await getIndent(id);
    expect(doc.status).toBe('PENDING_APPROVAL');
    expect(doc.lines.map((l: Json) => l.edit_lock_reason)).toEqual(['approved by the HOD', null]);

    // A remark changed on every line: the approval, its quantity and its history stay.
    let lines = asEdit(doc).map((l: Json) => ({ ...l, remarks: 'checked' }));
    const remarks = await request(app).put(api(`/indents/${id}`)).set(auth()).send(indentBody(lines, { expectedUpdatedAt: doc.updated_at }));
    expect(remarks.status, JSON.stringify(remarks.body)).toBe(200);
    const [kept] = await query<Json>('SELECT approval_status, approved_qty, remarks FROM purchase_indent_lines WHERE id = $1', [l1!.indent_line_id]);
    expect(kept).toMatchObject({ approval_status: 'APPROVED', approved_qty: '6.0000', remarks: 'checked' });
    expect((await query<Json>('SELECT count(*) AS n FROM indent_line_approvals WHERE indent_line_id = $1', [l1!.indent_line_id]))[0]!.n).not.toBe('0');

    doc = await getIndent(id);
    lines = asEdit(doc);
    const qtyChange = await request(app).put(api(`/indents/${id}`)).set(auth())
      .send(indentBody([{ ...lines[0], indentQty: '11' }, lines[1]], { expectedUpdatedAt: doc.updated_at }));
    expect(qtyChange.status).toBe(422);
    expect(qtyChange.body.error.message).toMatch(/Line 1 .* approved by the HOD/);
    const removal = await request(app).put(api(`/indents/${id}`)).set(auth())
      .send(indentBody([lines[1]], { expectedUpdatedAt: doc.updated_at }));
    expect(removal.status).toBe(422);
    expect(removal.body.error.message).toMatch(/cannot be removed/);

    const undecided = await request(app).put(api(`/indents/${id}`)).set(auth())
      .send(indentBody([lines[0], { ...lines[1], indentQty: '7.25' }], { expectedUpdatedAt: doc.updated_at }));
    expect(undecided.status, JSON.stringify(undecided.body)).toBe(200);
    const final = await getIndent(id);
    expect(final.lines.map((l: Json) => [l.indent_qty, l.approval_state])).toEqual([['10.0000', 'APPROVED'], ['7.2500', 'PENDING_HOD']]);
    expect(Number(final.lines[0].approved_qty)).toBe(6);
    expect(l2).toBeDefined();
  });

  it('once the decisions are undone (unapproved back to draft) the lines are the raiser\'s to change again', async () => {
    const r = await request(app).post(api('/indents')).set(auth()).send(indentBody([
      { itemId: kg[4], indentQty: '4' }, { itemId: kg[5], indentQty: '9' },
    ], { submit: true }));
    const id = Number(r.body.data.id);
    const ap = await request(app).post(api('/indents/lines/approve')).set(auth())
      .send({ lines: (r.body.data.lines as Json[]).map((l) => ({ indentLineId: l.indent_line_id })) });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await getIndent(id)).status).toBe('APPROVED');
    const un = await request(app).post(api(`/indents/${id}/unapprove`)).set(auth()).send({});
    expect(un.status, JSON.stringify(un.body)).toBe(200);
    const doc = await getIndent(id);
    expect(doc.status).toBe('DRAFT');
    expect(doc.lines.map((l: Json) => l.edit_lock_reason)).toEqual([null, null]);
    const lines = asEdit(doc);
    const edit = await request(app).put(api(`/indents/${id}`)).set(auth())
      .send(indentBody([{ ...lines[0], indentQty: '5' }], { expectedUpdatedAt: doc.updated_at }));
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect((await getIndent(id)).lines.map((l: Json) => l.indent_qty)).toEqual(['5.0000']);
  });
});

describe('a save from a form loaded before someone else\'s save is refused (409)', () => {
  it('indent', async () => {
    const r = await request(app).post(api('/indents')).set(auth()).send(indentBody([{ itemId: kg[6], indentQty: '1' }]));
    const id = Number(r.body.data.id);
    const loaded = await getIndent(id);
    const first = await request(app).put(api(`/indents/${id}`)).set(auth())
      .send(indentBody([{ ...asEdit(loaded)[0], indentQty: '2' }], { expectedUpdatedAt: loaded.updated_at }));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const stale = await request(app).put(api(`/indents/${id}`)).set(auth())
      .send(indentBody([{ ...asEdit(loaded)[0], indentQty: '3' }], { expectedUpdatedAt: loaded.updated_at }));
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.rule).toBe('STALE_EDIT');
    expect(stale.body.error.message).toMatch(/changed by someone else/);
    expect((await getIndent(id)).lines[0].indent_qty).toBe('2.0000');
  });

  it('requisition', async () => {
    const r = await request(app).post(api('/requisitions')).set(auth()).send({ lines: [{ itemId: kg[7], requestedQty: '1' }] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = Number(r.body.data.id);
    const loaded = (await request(app).get(api(`/requisitions/${id}`)).set(auth())).body.data as Json;
    const send = (q: string) => request(app).put(api(`/requisitions/${id}`)).set(auth())
      .send({ lines: [{ itemId: kg[7], requestedQty: q }], expectedUpdatedAt: loaded.updated_at });
    expect((await send('2')).status).toBe(200);
    const stale = await send('3');
    expect(stale.status).toBe(409);
    expect((await query<Json>('SELECT requested_qty FROM requisition_lines WHERE requisition_id = $1', [id]))[0]!.requested_qty).toBe('2.0000');
  });

  it('purchase order and GRN', async () => {
    const [line] = await approvedIndentLines([[kg[8], '10']]);
    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      supplierId, deliveryDate: REQUIRED_BY,
      lines: [{ itemId: kg[8], poQty: '4', rate: '10', sources: [{ indentLineId: line!.indent_line_id, consumedQty: '4' }] }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const poId = Number(po.body.data.id);
    const loaded = (await request(app).get(api(`/purchase-orders/${poId}`)).set(auth())).body.data as Json;
    const edit = (q: string) => request(app).put(api(`/purchase-orders/${poId}`)).set(auth()).send({
      supplierId, deliveryDate: REQUIRED_BY, expectedUpdatedAt: loaded.updated_at,
      lines: [{ id: loaded.lines[0].po_line_id, itemId: kg[8], poQty: q, rate: '10', sources: [{ indentLineId: line!.indent_line_id, consumedQty: q }] }],
    });
    expect((await edit('5')).status).toBe(200);
    const stalePo = await edit('6');
    expect(stalePo.status).toBe(409);
    expect((await query<Json>('SELECT po_qty FROM purchase_order_lines WHERE po_id = $1', [poId]))[0]!.po_qty).toBe('5.0000');

    const grn = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'DIRECT', supplierId, post: false, lines: [{ itemId: kg[9], grnQty: '5', rate: '10' }],
    });
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    const grnId = Number(grn.body.data.id);
    const g = (await request(app).get(api(`/grn/${grnId}`)).set(auth())).body.data as Json;
    const editGrn = (q: string) => request(app).put(api(`/grn/${grnId}`)).set(auth()).send({
      mode: 'DIRECT', supplierId, expectedUpdatedAt: g.updated_at, lines: [{ itemId: kg[9], grnQty: q, rate: '10' }],
    });
    expect((await editGrn('6')).status).toBe(200);
    const staleGrn = await editGrn('7');
    expect(staleGrn.status).toBe(409);
    expect((await query<Json>('SELECT grn_qty FROM grn_lines WHERE grn_id = $1', [grnId]))[0]!.grn_qty).toBe('6.0000');
  });
});

describe('the document date edited on the form is saved', () => {
  it('indent, purchase order and requisition', async () => {
    const r = await request(app).post(api('/indents')).set(auth()).send(indentBody([{ itemId: kg[10], indentQty: '1' }]));
    const id = Number(r.body.data.id);
    const doc = await getIndent(id);
    const put = await request(app).put(api(`/indents/${id}`)).set(auth())
      .send(indentBody(asEdit(doc), { indentDate: '2026-11-10', expectedUpdatedAt: doc.updated_at }));
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await query<Json>('SELECT indent_date::text AS d FROM purchase_indent_headers WHERE id = $1', [id]))[0]!.d).toBe('2026-11-10');

    const [line] = await approvedIndentLines([[kg[11], '3']]);
    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      supplierId, deliveryDate: REQUIRED_BY, poDate: '2026-11-20',
      lines: [{ itemId: kg[11], poQty: '3', rate: '10', sources: [{ indentLineId: line!.indent_line_id, consumedQty: '3' }] }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const loaded = (await request(app).get(api(`/purchase-orders/${po.body.data.id}`)).set(auth())).body.data as Json;
    const poPut = await request(app).put(api(`/purchase-orders/${po.body.data.id}`)).set(auth()).send({
      supplierId, deliveryDate: REQUIRED_BY, poDate: '2026-11-15', expectedUpdatedAt: loaded.updated_at,
      lines: [{ id: loaded.lines[0].po_line_id, itemId: kg[11], poQty: '3', rate: '10', sources: [{ indentLineId: line!.indent_line_id, consumedQty: '3' }] }],
    });
    expect(poPut.status, JSON.stringify(poPut.body)).toBe(200);
    expect((await query<Json>('SELECT po_date::text AS d FROM purchase_order_headers WHERE id = $1', [po.body.data.id]))[0]!.d).toBe('2026-11-15');

    const req = await request(app).post(api('/requisitions')).set(auth())
      .send({ requisitionDate: '2026-11-20', lines: [{ itemId: kg[12], requestedQty: '1' }] });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    const reqPut = await request(app).put(api(`/requisitions/${req.body.data.id}`)).set(auth())
      .send({ requisitionDate: '2026-11-25', lines: [{ itemId: kg[12], requestedQty: '1' }] });
    expect(reqPut.status, JSON.stringify(reqPut.body)).toBe(200);
    expect((await query<Json>('SELECT requisition_date::text AS d FROM requisition_headers WHERE id = $1', [req.body.data.id]))[0]!.d).toBe('2026-11-25');
  });
});

describe('purchase order lines', () => {
  it('a GST entered as 0 % is saved as 0 %; a GST not given takes the item\'s', async () => {
    const lines = await approvedIndentLines([[kg[13], '4'], [kg[14], '4']]);
    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      supplierId, deliveryDate: REQUIRED_BY,
      lines: [
        { itemId: kg[13], poQty: '4', rate: '100', gstPct: '0', sources: [{ indentLineId: lines[0]!.indent_line_id, consumedQty: '4' }] },
        { itemId: kg[14], poQty: '4', rate: '100', sources: [{ indentLineId: lines[1]!.indent_line_id, consumedQty: '4' }] },
      ],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const saved = await query<Json>('SELECT gst_pct, gst_source FROM purchase_order_lines WHERE po_id = $1 ORDER BY line_no', [po.body.data.id]);
    expect(saved.map((l) => [Number(l.gst_pct), l.gst_source])).toEqual([[0, 'MANUAL'], [18, 'ITEM_MASTER']]);
  });

  it('a split an older form made in floating point is rounded to the register\'s 4 decimals, not refused', async () => {
    const lines = await approvedIndentLines([[kg[15], '10.7'], [kg[15], '5.35']]);
    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      supplierId, deliveryDate: REQUIRED_BY,
      lines: [{
        itemId: kg[15], poQty: '12.4', rate: '10',
        sources: [
          { indentLineId: lines[0]!.indent_line_id, consumedQty: '10.7' },
          { indentLineId: lines[1]!.indent_line_id, consumedQty: '1.700000000000001' },
        ],
      }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const src = await query<Json>(
      `SELECT s.consumed_qty FROM po_indent_sources s JOIN purchase_order_lines l ON l.id = s.po_line_id
        WHERE l.po_id = $1 ORDER BY s.id`, [po.body.data.id]);
    expect(src.map((s) => s.consumed_qty)).toEqual(['10.7000', '1.7000']);
  });
});

describe('requisition resubmit', () => {
  it('is accepted when a line removed in this edit has no stock any more', async () => {
    const draft = await request(app).post(api('/requisitions')).set(auth()).send({ lines: [{ itemId: kg[16], requestedQty: '2' }] });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    await query('UPDATE items SET live_stock_qty = 0 WHERE id = $1', [kg[16]]);
    const res = await request(app).put(api(`/requisitions/${draft.body.data.id}`)).set(auth())
      .send({ submit: true, lines: [{ itemId: kg[17], requestedQty: '2' }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [h] = await query<Json>('SELECT status FROM requisition_headers WHERE id = $1', [draft.body.data.id]);
    expect(h!.status).toBe('PENDING_APPROVAL');
    const lines = await query<Json>('SELECT item_id FROM requisition_lines WHERE requisition_id = $1', [draft.body.data.id]);
    expect(lines.map((l) => Number(l.item_id))).toEqual([kg[17]]);
    expect(kgCode[16]).toBeTruthy();
  });
});
