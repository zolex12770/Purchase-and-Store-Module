/**
 * Integration tests — p3-items owner requirements 4 and 5 (2026-11-30).
 *
 *   1. A GRN line's QC Required follows its item's Item Master setting on the SERVER:
 *      items with QC Yes, No and "blank" (the column's default, false) in one GRN; the
 *      form's tick adds an inspection; unticking an item that needs QC is a waiver only a
 *      user holding qc.approve may give, with a reason, stored on the line and audited;
 *      a draft re-saved reads the item's CURRENT setting (an item changed on the line, or
 *      in the Item Master) and keeps an authorised waiver; a posted line's flag is fixed.
 *   2. Received By (Employee): stored as chosen, kept on an edit that names nobody,
 *      refused when it names no user.
 *   3. Receipt close: a PO line's rest is closed (po.approve + reason) and reopened, audited;
 *      the PO is COMPLETED only once every line is received in full or closed; a partial
 *      GRN keeps it PARTIALLY_RECEIVED; several GRNs complete it; a closed line takes no GRN.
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
let clerkToken = ''; // GRN rights, no qc.approve, no po.approve
let adminUserId = 0;
let clerkUserId = 0;
let uomId = 0;
let supplierId = 0;
let poTypeId = 0;
const PASSWORD = 'GrnItemQc@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

interface Line {
  id: number; line_no: number; item_id: number; qc_required: boolean; item_qc_required: boolean;
  qc_override_reason: string | null; qc_override_by_name: string | null; mln_no: string | null;
}

async function mkItem(code: string, qcRequired?: boolean): Promise<number> {
  const body: Record<string, unknown> = { itemCode: code, itemDescription: `GRN item QC ${code}`, uomId, standardRate: '10' };
  if (qcRequired !== undefined) body.qcRequired = qcRequired;
  const r = await request(app).post(api('/items')).set(auth(adminToken)).send(body);
  expect(r.status).toBe(201);
  return Number(r.body.data.id);
}
const linesOf = async (grnId: number) =>
  (await request(app).get(api(`/grn/${grnId}`)).set(auth(adminToken))).body.data.lines as Line[];
const lineOfItem = (lines: Line[], itemId: number) => lines.find((l) => Number(l.item_id) === itemId)!;
const stockOf = async (itemId: number) =>
  Number((await query<{ q: string }>('SELECT live_stock_qty AS q FROM items WHERE id = $1', [itemId]))[0]!.q);
const poStatus = async (poId: number) =>
  (await query<{ status: string }>('SELECT status FROM purchase_order_headers WHERE id = $1', [poId]))[0]!.status;
const grnCount = async () => Number((await query<{ n: string }>('SELECT COUNT(*) AS n FROM grn_headers'))[0]!.n);

const direct = (token: string, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  request(app).post(api('/grn')).set(auth(token)).send({ mode: 'DIRECT', supplierId, post: true, ...extra, lines });

async function issuedPo(lines: { itemId: number; qty: string }[]): Promise<{ id: number; lineIds: number[] }> {
  const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
    lines: lines.map((l) => ({ itemId: l.itemId, poQty: l.qty, rate: '10', discountPct: '0', sources: [] })),
  });
  expect(po.status).toBe(201);
  const id = Number(po.body.data.id);
  const detail = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth(adminToken))).body.data.lines as { po_line_id: number; line_no: number }[];
  return { id, lineIds: [...detail].sort((a, b) => a.line_no - b.line_no).map((l) => Number(l.po_line_id)) };
}
const receivePo = (token: string, lines: { poLineId: number; qty: string; qcRequired?: boolean }[], post = true) =>
  request(app).post(api('/grn')).set(auth(token)).send({
    mode: 'PO', post, lines: lines.map((l) => ({ poLineId: l.poLineId, grnQty: l.qty, ...(l.qcRequired === undefined ? {} : { qcRequired: l.qcRequired }) })),
  });
const closeReceipt = (token: string, poLineId: number, reason?: string) =>
  request(app).post(api(`/grn/po-lines/${poLineId}/close-receipt`)).set(auth(token)).send(reason === undefined ? {} : { reason });
const reopenReceipt = (token: string, poLineId: number, reason?: string) =>
  request(app).post(api(`/grn/po-lines/${poLineId}/reopen-receipt`)).set(auth(token)).send(reason === undefined ? {} : { reason });
const pendingOf = async (poLineId: number) => (await query<{ pending_grn_qty: string; line_status: string; is_receivable: boolean }>(
  'SELECT pending_grn_qty, line_status, is_receivable FROM v_po_line_balance WHERE po_line_id = $1', [poLineId],
))[0]!;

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
  const login = async (id: string, pw: string) => (await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw })).body.data.accessToken as string;
  adminToken = await login('10221', 'Admin@12345');
  adminUserId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  poTypeId = await typeLookup('PO_TYPE', 'TGIQC-PT', 'GRN Item QC PO Type');
  uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  const sup = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'GRN Item QC Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  expect(sup.status).toBe(201);
  supplierId = Number(sup.body.data.id);

  // A GRN clerk: may receive and post, may not release QC (qc.approve) or close PO lines (po.approve).
  const codes = ['grn.view', 'grn.create', 'grn.edit', 'grn.approve', 'item.view', 'supplier.view', 'po.view', 'lookup.view'];
  const permIds = (await query<{ id: string }>('SELECT id FROM permissions WHERE code = ANY($1::text[])', [codes])).map((r) => Number(r.id));
  expect(permIds.length).toBe(codes.length);
  const role = await request(app).post(api('/roles')).set(auth(adminToken))
    .send({ code: 'TGIQC_CLERK', name: 'GRN clerk (test)', permissionIds: permIds });
  expect(role.status).toBe(201);
  const clerk = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'T-GIQC-CLERK', employeeName: 'GRN Item QC Clerk', designation: 'test',
    password: PASSWORD, mustChangePassword: false, roleIds: [Number(role.body.data.id)],
  });
  expect(clerk.status).toBe(201);
  clerkUserId = Number(clerk.body.data.id);
  clerkToken = await login('T-GIQC-CLERK', PASSWORD);
});

afterAll(async () => { await closeDb?.(); });

/* ── 1. QC from the Item Master ─────────────────────────────────────────────── */

describe('a GRN line takes QC Required from its item, on the server', () => {
  it('QC Yes, No and blank items in one GRN: each line follows its own item when the client sends nothing', async () => {
    const yes = await mkItem('TGIQC-Y1', true);
    const no = await mkItem('TGIQC-N1', false);
    const blank = await mkItem('TGIQC-B1'); // no QC setting given: the column default (false)
    const r = await direct(clerkToken, [
      { itemId: yes, grnQty: '3', rate: '10' }, { itemId: no, grnQty: '4', rate: '10' }, { itemId: blank, grnQty: '5', rate: '10' },
    ]);
    expect(r.status).toBe(201);
    const lines = await linesOf(Number(r.body.data.id));
    expect([yes, no, blank].map((i) => [lineOfItem(lines, i).qc_required, lineOfItem(lines, i).item_qc_required]))
      .toEqual([[true, true], [false, false], [false, false]]);
    expect(lineOfItem(lines, yes).mln_no).toBeNull(); // held for inspection
    expect(await stockOf(yes)).toBe(0);
    expect(await stockOf(no)).toBe(4);
    expect(await stockOf(blank)).toBe(5);
  });

  it('a tick adds an inspection to an item that needs none (anyone may ask for more QC)', async () => {
    const no = await mkItem('TGIQC-N2', false);
    const r = await direct(clerkToken, [{ itemId: no, grnQty: '2', rate: '10', qcRequired: true }]);
    expect(r.status).toBe(201);
    const [line] = await linesOf(Number(r.body.data.id));
    expect(line!.qc_required).toBe(true);
    expect(line!.qc_override_reason).toBeNull();
    expect(await stockOf(no)).toBe(0);
  });

  it('unticking an item that needs QC is refused for a user who may not release QC, and nothing is written', async () => {
    const yes = await mkItem('TGIQC-Y2', true);
    const no = await mkItem('TGIQC-N3', false);
    const before = await grnCount();
    const r = await direct(clerkToken, [
      { itemId: no, grnQty: '1', rate: '10' },
      { itemId: yes, grnQty: '1', rate: '10', qcRequired: false, qcOverrideReason: 'urgent' },
    ]);
    expect(r.status).toBe(422);
    expect(r.body.error.issues).toEqual([expect.objectContaining({ field: 'lines.1.qcRequired' })]);
    expect(r.body.error.message).toMatch(/TGIQC-Y2 needs quality inspection/);
    expect(await grnCount()).toBe(before);
  });

  it('an authorised user (qc.approve) may waive it only with a reason; the waiver is stored on the line and audited', async () => {
    const yes = await mkItem('TGIQC-Y3', true);
    const noReason = await direct(adminToken, [{ itemId: yes, grnQty: '6', rate: '10', qcRequired: false }]);
    expect(noReason.status).toBe(422);
    expect(noReason.body.error.message).toMatch(/Give the reason/);

    const r = await direct(adminToken, [{ itemId: yes, grnQty: '6', rate: '10', qcRequired: false, qcOverrideReason: 'Supplier test certificate attached' }]);
    expect(r.status).toBe(201);
    const grnId = Number(r.body.data.id);
    const [line] = await linesOf(grnId);
    expect(line!).toMatchObject({ qc_required: false, item_qc_required: true, qc_override_reason: 'Supplier test certificate attached' });
    expect(line!.qc_override_by_name).toBeTruthy();
    expect(await stockOf(yes)).toBe(6); // received straight into stock
    const audit = await query<{ action: string; after_data: Record<string, unknown> }>(
      `SELECT action, after_data FROM audit_logs WHERE entity = 'grn_line' AND entity_id = $1`, [String(line!.id)],
    );
    expect(audit).toEqual([expect.objectContaining({
      action: 'UPDATE', after_data: expect.objectContaining({ qcWaived: true, reason: 'Supplier test certificate attached' }),
    })]);
    const head = await query<{ after_data: Record<string, unknown> }>(
      `SELECT after_data FROM audit_logs WHERE entity = 'grn' AND entity_id = $1`, [String(grnId)],
    );
    expect(head[0]!.after_data).toMatchObject({ qcWaived: 1 });
  });

  it('a draft re-saved reads the CURRENT item setting: the item changed on the line, and the Item Master changed', async () => {
    const no = await mkItem('TGIQC-N4', false);
    const yes = await mkItem('TGIQC-Y4', true);
    const draft = await direct(clerkToken, [{ itemId: no, grnQty: '2', rate: '10', qcRequired: false }], { post: false });
    expect(draft.status).toBe(201);
    const grnId = Number(draft.body.data.id);
    expect((await linesOf(grnId))[0]!.qc_required).toBe(false);

    // The line's item changes to one that needs QC: the line needs it too.
    const changed = await request(app).put(api(`/grn/${grnId}`)).set(auth(clerkToken))
      .send({ mode: 'DIRECT', supplierId, post: false, lines: [{ itemId: yes, grnQty: '2', rate: '10' }] });
    expect(changed.status).toBe(200);
    expect((await linesOf(grnId)).map((l) => [Number(l.item_id), l.qc_required])).toEqual([[yes, true]]);

    // Back to the first item, whose Item Master setting has meanwhile become QC Yes (as the sync sets it).
    await query('UPDATE items SET qc_required = TRUE WHERE id = $1', [no]);
    const unticked = await request(app).put(api(`/grn/${grnId}`)).set(auth(clerkToken))
      .send({ mode: 'DIRECT', supplierId, post: false, lines: [{ itemId: no, grnQty: '2', rate: '10', qcRequired: false }] });
    expect(unticked.status).toBe(422);
    const ok = await request(app).put(api(`/grn/${grnId}`)).set(auth(clerkToken))
      .send({ mode: 'DIRECT', supplierId, post: true, lines: [{ itemId: no, grnQty: '2', rate: '10' }] });
    expect(ok.status).toBe(200);
    expect((await linesOf(grnId))[0]!.qc_required).toBe(true);
    expect(await stockOf(no)).toBe(0);
  });

  it('an ordinary re-save of a draft keeps a waiver an authorised user gave', async () => {
    const yes = await mkItem('TGIQC-Y5', true);
    const draft = await direct(adminToken, [{ itemId: yes, grnQty: '3', rate: '10', qcRequired: false, qcOverrideReason: 'Re-supply of a lot QC passed' }], { post: false });
    expect(draft.status).toBe(201);
    const grnId = Number(draft.body.data.id);
    const resave = await request(app).put(api(`/grn/${grnId}`)).set(auth(clerkToken))
      .send({ mode: 'DIRECT', supplierId, post: true, lines: [{ itemId: yes, grnQty: '3', rate: '10', qcRequired: false, qcOverrideReason: 'Re-supply of a lot QC passed' }] });
    expect(resave.status).toBe(200);
    const [line] = await linesOf(grnId);
    expect(line!).toMatchObject({ qc_required: false, qc_override_reason: 'Re-supply of a lot QC passed' });
    const by = await query<{ qc_override_by: string }>('SELECT qc_override_by FROM grn_lines WHERE id = $1', [line!.id]);
    expect(Number(by[0]!.qc_override_by)).toBe(adminUserId); // still the authorised user's waiver
    expect(await stockOf(yes)).toBe(3);
  });

  it('PO mode: the form sends the flag it pre-filled from /grn/po-items; the server checks it against the item', async () => {
    const yes = await mkItem('TGIQC-Y6', true);
    const no = await mkItem('TGIQC-N6', false);
    const po = await issuedPo([{ itemId: yes, qty: '5' }, { itemId: no, qty: '5' }]);
    const rows = (await request(app).get(api(`/grn/po-items?poId=${po.id}`)).set(auth(clerkToken))).body.data as { po_line_id: number; qc_required: boolean }[];
    expect(rows.map((x) => [Number(x.po_line_id), x.qc_required]).sort()).toEqual([[po.lineIds[0], true], [po.lineIds[1], false]].sort());
    const refused = await receivePo(clerkToken, [{ poLineId: po.lineIds[0]!, qty: '5', qcRequired: false }, { poLineId: po.lineIds[1]!, qty: '5', qcRequired: false }]);
    expect(refused.status).toBe(422);
    expect(refused.body.error.issues).toEqual([expect.objectContaining({ field: 'lines.0.qcRequired' })]);
    const ok = await receivePo(clerkToken, [{ poLineId: po.lineIds[0]!, qty: '5', qcRequired: true }, { poLineId: po.lineIds[1]!, qty: '5', qcRequired: false }]);
    expect(ok.status).toBe(201);
    const lines = await linesOf(Number(ok.body.data.id));
    expect([lineOfItem(lines, yes).qc_required, lineOfItem(lines, no).qc_required]).toEqual([true, false]);
  });

  it("a posted line's QC Required cannot be flipped on edit (the receipt already happened)", async () => {
    const no = await mkItem('TGIQC-N7', false);
    const r = await direct(adminToken, [{ itemId: no, grnQty: '2', rate: '10' }]);
    const grnId = Number(r.body.data.id);
    const [line] = await linesOf(grnId);
    const flip = await request(app).put(api(`/grn/${grnId}`)).set(auth(adminToken))
      .send({ mode: 'DIRECT', supplierId, post: true, lines: [{ id: line!.id, itemId: no, grnQty: '2', rate: '10', qcRequired: true }] });
    expect(flip.status).toBe(422);
    expect(flip.body.error.message).toMatch(/QC Required setting can no longer be changed/);
    const same = await request(app).put(api(`/grn/${grnId}`)).set(auth(adminToken))
      .send({ mode: 'DIRECT', supplierId, post: true, lines: [{ id: line!.id, itemId: no, grnQty: '2', rate: '10', qcRequired: false, remarks: 'checked' }] });
    expect(same.status).toBe(200);
    expect((await linesOf(grnId))[0]!.qc_required).toBe(false);
  });
});

/* ── 2. Received By (Employee) ──────────────────────────────────────────────── */

describe('Received By (Employee)', () => {
  it('is stored as chosen, kept by an edit that names nobody, and refused when it names no user', async () => {
    const no = await mkItem('TGIQC-R1', false);
    const r = await direct(adminToken, [{ itemId: no, grnQty: '1', rate: '10' }], { post: false, receivedByUserId: clerkUserId });
    expect(r.status).toBe(201);
    const grnId = Number(r.body.data.id);
    const head = async () => (await request(app).get(api(`/grn/${grnId}`)).set(auth(adminToken))).body.data as { received_by_user_id: number; received_by_name: string };
    expect(Number((await head()).received_by_user_id)).toBe(clerkUserId);
    expect((await head()).received_by_name).toBe('GRN Item QC Clerk');

    const edit = await request(app).put(api(`/grn/${grnId}`)).set(auth(adminToken))
      .send({ mode: 'DIRECT', supplierId, post: false, lines: [{ itemId: no, grnQty: '1', rate: '10' }] });
    expect(edit.status).toBe(200);
    expect(Number((await head()).received_by_user_id)).toBe(clerkUserId); // not the editor
    // A GRN with no receiver recorded (3,404 of 3,406 in production) keeps none on an edit.
    await query('UPDATE grn_headers SET received_by_user_id = NULL WHERE id = $1', [grnId]);
    const edit2 = await request(app).put(api(`/grn/${grnId}`)).set(auth(adminToken))
      .send({ mode: 'DIRECT', supplierId, post: false, lines: [{ itemId: no, grnQty: '1', rate: '10' }] });
    expect(edit2.status).toBe(200);
    expect((await head()).received_by_user_id).toBeNull();

    const unknown = await request(app).put(api(`/grn/${grnId}`)).set(auth(adminToken))
      .send({ mode: 'DIRECT', supplierId, post: false, receivedByUserId: 99999999, lines: [{ itemId: no, grnQty: '1', rate: '10' }] });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.issues).toEqual([expect.objectContaining({ field: 'receivedByUserId' })]);

    const created = await direct(adminToken, [{ itemId: no, grnQty: '1', rate: '10' }], { post: false });
    const c = (await request(app).get(api(`/grn/${created.body.data.id}`)).set(auth(adminToken))).body.data;
    expect(Number(c.received_by_user_id)).toBe(adminUserId); // a new GRN defaults to whoever saves it
  });
});

/* ── 3. Receipt close / reopen ──────────────────────────────────────────────── */

describe('closing and reopening the rest of a PO line for receipt', () => {
  it('partial GRNs keep the PO open; several GRNs complete it; closing the rest completes it; reopening opens it again', async () => {
    const a = await mkItem('TGIQC-C1', false);
    const b = await mkItem('TGIQC-C2', false);
    const po = await issuedPo([{ itemId: a, qty: '10' }, { itemId: b, qty: '4' }]);
    const [lineA, lineB] = po.lineIds as [number, number];

    expect((await receivePo(adminToken, [{ poLineId: lineA, qty: '6' }])).status).toBe(201);
    expect(await poStatus(po.id)).toBe('PARTIALLY_RECEIVED');
    expect((await receivePo(adminToken, [{ poLineId: lineB, qty: '2' }])).status).toBe(201);
    expect((await receivePo(adminToken, [{ poLineId: lineB, qty: '2' }])).status).toBe(201);
    expect((await pendingOf(lineB)).line_status).toBe('COMPLETED'); // two GRNs completed line B
    expect(await poStatus(po.id)).toBe('PARTIALLY_RECEIVED'); // line A still has 4 pending

    // Permission, reason, nothing to close on a complete line.
    expect((await closeReceipt(clerkToken, lineA, 'Supplier cannot supply the rest')).status).toBe(403);
    expect((await closeReceipt(adminToken, lineA)).status).toBe(422);
    const full = await closeReceipt(adminToken, lineB, 'not needed');
    expect(full.status).toBe(422);
    expect(full.body.error.message).toMatch(/received in full/);

    const closed = await closeReceipt(adminToken, lineA, 'Supplier cannot supply the rest');
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({ balanceQty: '4.0000', poStatus: 'COMPLETED', poStatusBefore: 'PARTIALLY_RECEIVED' });
    expect(await poStatus(po.id)).toBe('COMPLETED');
    expect(await pendingOf(lineA)).toMatchObject({ line_status: 'CLOSED', is_receivable: false });
    expect(Number((await pendingOf(lineA)).pending_grn_qty)).toBe(0);
    const row = (await query<{ is_closed: boolean; closed_reason: string; receipt_closed_by: string }>(
      'SELECT is_closed, closed_reason, receipt_closed_by FROM purchase_order_lines WHERE id = $1', [lineA],
    ))[0]!;
    expect(row).toMatchObject({ is_closed: true, closed_reason: 'Supplier cannot supply the rest' });
    expect(Number(row.receipt_closed_by)).toBe(adminUserId);

    // A closed line takes no receipt; closing twice is refused.
    const grnOnClosed = await receivePo(adminToken, [{ poLineId: lineA, qty: '1' }]);
    expect(grnOnClosed.status).toBe(422);
    expect((await closeReceipt(adminToken, lineA, 'again')).status).toBe(422);

    // Reopen: permission, reason, then the balance is pending again and the PO is open.
    expect((await reopenReceipt(clerkToken, lineA, 'Supplier found stock')).status).toBe(403);
    expect((await reopenReceipt(adminToken, lineA)).status).toBe(422);
    const reopened = await reopenReceipt(adminToken, lineA, 'Supplier found stock');
    expect(reopened.status).toBe(200);
    expect(reopened.body.data).toMatchObject({ balanceQty: '4.0000', poStatus: 'PARTIALLY_RECEIVED', poStatusBefore: 'COMPLETED' });
    expect(Number((await pendingOf(lineA)).pending_grn_qty)).toBe(4);
    expect((await reopenReceipt(adminToken, lineA, 'twice')).status).toBe(422);

    const audit = await query<{ action: string; after_data: Record<string, unknown> }>(
      `SELECT action, after_data FROM audit_logs WHERE entity = 'purchase_order_line' AND entity_id = $1 ORDER BY id`, [String(lineA)],
    );
    expect(audit.map((x) => [x.action, x.after_data.reason])).toEqual([
      ['CLOSE', 'Supplier cannot supply the rest'], ['REOPEN', 'Supplier found stock'],
    ]);

    // The rest arrives after all: received in full, the PO completes by itself.
    expect((await receivePo(adminToken, [{ poLineId: lineA, qty: '4' }])).status).toBe(201);
    expect(await poStatus(po.id)).toBe('COMPLETED');
  });

  it('a line on a draft GRN cannot be closed until that draft is posted or changed', async () => {
    const a = await mkItem('TGIQC-C3', false);
    const po = await issuedPo([{ itemId: a, qty: '5' }]);
    const draft = await receivePo(adminToken, [{ poLineId: po.lineIds[0]!, qty: '2' }], false);
    expect(draft.status).toBe(201);
    const r = await closeReceipt(adminToken, po.lineIds[0]!, 'Supplier stopped');
    expect(r.status).toBe(422);
    expect(r.body.error.message).toMatch(/is on draft GRN/);
    expect(await poStatus(po.id)).toBe('OPEN');
  });
});
