/**
 * Integration tests — excess quantities accepted with confirmation (owner rule 3-Dec-2026, p8/qty).
 *
 *   PO quantity above the indent line's Pending PO Qty, and GRN quantity above the PO line's
 *   outstanding quantity, are ACCEPTED when the switch is ON (migration 121) and the request
 *   confirms the excess with a reason; without the confirmation 409 EXCESS_CONFIRMATION_REQUIRED
 *   names every line; with the switch OFF it is refused as before (422). The quantity is never
 *   altered, pending stays MAX(0, ...), stock goes in exactly the GRN quantity, once, and a
 *   retried GRN submit creates nothing twice.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';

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
let adminUserId = 0;
let uomId = 0;
let supplierId = 0;
let poTypeId = 0;
let indentTypeId = 0;
let departmentId = 0;
let costCentreId = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const KEY = 'Idempotency-Key';
const REASON = 'Supplier sent a full coil; accepted by purchase head';

const one = async <T = Json>(sql: string, params: unknown[] = []) => (await query<T>(sql, params))[0]!;
const countOf = async (sql: string, params: unknown[] = []) => Number((await one<{ n: string }>(sql, params)).n);
const stockOf = async (itemId: number) => Number((await one<{ q: string }>('SELECT live_stock_qty AS q FROM items WHERE id = $1', [itemId])).q);
const ledgerRowsOf = (itemId: number) => countOf('SELECT COUNT(*) AS n FROM stock_ledger WHERE item_id = $1', [itemId]);
const setSwitch = (key: string, on: boolean) =>
  query('UPDATE app_settings SET value = $2::jsonb WHERE key = $1', [key, JSON.stringify(on)]);

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

let itemSeq = 0;
async function mkItem(): Promise<number> {
  itemSeq += 1;
  const r = await request(app).post(api('/items')).set(auth(adminToken))
    .send({ itemCode: `EXQ-${itemSeq}`, itemDescription: `Excess qty test ${itemSeq}`, uomId, standardRate: '10' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return Number(r.body.data.id);
}

/** An indent of one line, approved by the purchase head (HOD approval of the whole quantity). */
async function approvedIndent(itemId: number, qty: number): Promise<{ indentId: number; indentNo: string; lineId: number }> {
  const created = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId, requiredByDate: '2027-01-31', departmentId, costCentreId, submit: true,
    lines: [{ itemId, indentQty: String(qty), estimatedRate: '10' }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const indentId = Number(created.body.data.id);
  const approved = await request(app).post(api(`/indents/${indentId}/approve`)).set(auth(headToken)).send({});
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  const detail = (await request(app).get(api(`/indents/${indentId}`)).set(auth(adminToken))).body.data;
  return { indentId, indentNo: detail.indent_no, lineId: Number(detail.lines[0].indent_line_id) };
}

const poFromIndent = (itemId: number, lineId: number, qty: number, extra: Json = {}) =>
  request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    deliveryDate: '2099-12-31', supplierId, poTypeId,
    lines: [{ itemId, poQty: String(qty), rate: '10', discountPct: '0', sources: [{ indentLineId: lineId, consumedQty: String(qty) }] }],
    ...extra,
  });

/** An issued direct PO of one line; its id, number and PO line id. */
async function issuedPo(itemId: number, qty: number): Promise<{ id: number; poNo: string; lineId: number }> {
  const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
    lines: [{ itemId, poQty: String(qty), rate: '10', discountPct: '0', sources: [] }],
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  const id = Number(po.body.data.id);
  const detail = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth(adminToken))).body.data;
  return { id, poNo: detail.po_no, lineId: Number(detail.lines[0].po_line_id) };
}

const indentLine = (lineId: number) => one<Json>('SELECT * FROM v_indent_line_balance WHERE indent_line_id = $1', [lineId]);
const poLine = (lineId: number) => one<Json>('SELECT * FROM v_po_line_balance WHERE po_line_id = $1', [lineId]);
const poCount = () => countOf('SELECT COUNT(*) AS n FROM purchase_order_headers');
const grnCount = () => countOf('SELECT COUNT(*) AS n FROM grn_headers');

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
  adminToken = await signIn('10221', ['Admin@12345']);
  adminUserId = Number((await one<{ id: string }>("SELECT id FROM users WHERE employee_id = '10221'")).id);
  const lookups = await request(app).get(api('/lookups/options')).set(auth(adminToken));
  uomId = lookups.body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) =>
    (await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name })).body.data.id as number;
  indentTypeId = await typeLookup('INDENT_TYPE', 'TEXQ', 'Excess Qty Test Type');
  poTypeId = await typeLookup('PO_TYPE', 'TEXQP', 'Excess Qty PO Type');
  departmentId = await mk('DEPARTMENT', 'TEXQD', 'Excess Qty Department');
  costCentreId = await mk('COST_CENTRE', 'TEXQC', 'Excess Qty Cost Centre');
  const s = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'Excess Qty Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  expect(s.status).toBe(201);
  supplierId = Number(s.body.data.id);
  const roles = await request(app).get(api('/roles')).set(auth(adminToken));
  const roleId = (code: string) => roles.body.data.find((r: { code: string }) => r.code === code).id;
  const u = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'T-EXQ-HEAD', employeeName: 'Excess Test Head', designation: 'Head',
    password: 'Head@Test2026', roleIds: [roleId('PURCHASE_HEAD')], mustChangePassword: false,
  });
  expect(u.status, JSON.stringify(u.body)).toBe(201);
  headToken = await signIn('T-EXQ-HEAD', ['Head@Test2026']);
}, 180_000);

afterAll(async () => { await closeDb?.(); });

describe('migration 121', () => {
  it('turns both switches ON', async () => {
    const rows = await query<{ key: string; value: unknown }>(
      "SELECT key, value FROM app_settings WHERE key IN ('po.allow_over_order', 'grn.allow_over_receipt') ORDER BY key",
    );
    expect(rows).toEqual([{ key: 'grn.allow_over_receipt', value: true }, { key: 'po.allow_over_order', value: true }]);
  });
});

/* ── PO quantity above the indent's pending quantity ──────────────────────────── */

describe('indent 100 -> PO 120', () => {
  let itemId = 0;
  let ind: { indentId: number; indentNo: string; lineId: number };

  beforeAll(async () => {
    itemId = await mkItem();
    ind = await approvedIndent(itemId, 100);
  });

  it('without the confirmation: 409 EXCESS_CONFIRMATION_REQUIRED with the line, nothing saved', async () => {
    const before = await poCount();
    const r = await poFromIndent(itemId, ind.lineId, 120);
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
    expect(r.body.error.details.kind).toBe('PO');
    const fy = (await one<{ financial_year: string }>('SELECT financial_year FROM purchase_indent_headers WHERE id = $1', [ind.indentId])).financial_year;
    expect(r.body.error.details.lines).toEqual([{
      line: 1, itemCode: `EXQ-${itemSeq}`, docNo: ind.indentNo, financialYear: fy,
      referenceQty: '100.0000', alreadyQty: '0.0000', requestedQty: '120.0000', excessQty: '20.0000',
    }]);
    expect(r.body.error.message).toMatch(/only 100\.0000 remains eligible/);
    expect(await poCount()).toBe(before);
    expect(Number((await indentLine(ind.lineId)).ordered_qty)).toBe(0);
  });

  it('a confirmation without excessConfirmed is not accepted even if a reason is given', async () => {
    const r = await poFromIndent(itemId, ind.lineId, 120, { excessReason: REASON });
    expect(r.status).toBe(409);
    expect(r.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
  });

  it('with the switch OFF it is refused outright, even confirmed (422 EXCEEDS_APPROVED_PENDING)', async () => {
    await setSwitch('po.allow_over_order', false);
    try {
      const r = await poFromIndent(itemId, ind.lineId, 120, { excessConfirmed: true, excessReason: REASON });
      expect(r.status).toBe(422);
      expect(r.body.error.details.rule).toBe('EXCEEDS_APPROVED_PENDING');
      expect(Number((await indentLine(ind.lineId)).ordered_qty)).toBe(0);
    } finally {
      await setSwitch('po.allow_over_order', true);
    }
  });

  let poId = 0;
  it('confirmed: saved as entered (120), pending 0, the indent closes, the audit row keeps lines, reason and user', async () => {
    const r = await poFromIndent(itemId, ind.lineId, 120, { excessConfirmed: true, excessReason: REASON });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    poId = Number(r.body.data.id);
    const line = await one<Json>('SELECT po_qty FROM purchase_order_lines WHERE po_id = $1', [poId]);
    expect(Number(line.po_qty)).toBe(120);
    const src = await one<Json>(
      'SELECT pis.consumed_qty FROM po_indent_sources pis JOIN purchase_order_lines pol ON pol.id = pis.po_line_id WHERE pol.po_id = $1', [poId]);
    expect(Number(src.consumed_qty)).toBe(120);
    const bal = await indentLine(ind.lineId);
    expect(Number(bal.ordered_qty)).toBe(120);
    expect(Number(bal.pending_po_qty)).toBe(0);
    expect(Number(bal.pending_qty)).toBe(0);
    expect((await one<Json>('SELECT status FROM purchase_indent_headers WHERE id = $1', [ind.indentId])).status).toBe('CLOSED');
    const audit = await one<Json>(
      "SELECT actor_user_id, after_data, message FROM audit_logs WHERE entity = 'purchase_order' AND entity_id = $1 AND action = 'CREATE'", [String(poId)]);
    expect(Number(audit.actor_user_id)).toBe(adminUserId);
    expect(audit.message).toContain(REASON);
    expect(audit.after_data.excess.reason).toBe(REASON);
    expect(audit.after_data.excess.confirmedBy.userId).toBe(adminUserId);
    expect(audit.after_data.excess.lines).toEqual([expect.objectContaining({ docNo: ind.indentNo, requestedQty: '120.0000', excessQty: '20.0000' })]);
  });

  it('editing the draft without raising the draw needs no new confirmation; raising it does', async () => {
    const detail = (await request(app).get(api(`/purchase-orders/${poId}`)).set(auth(adminToken))).body.data;
    const body = (qty: number, extra: Json = {}) => ({
      deliveryDate: '2099-12-31', supplierId, poTypeId, expectedUpdatedAt: detail.updated_at, remarks: 'edited',
      lines: [{ id: Number(detail.lines[0].po_line_id), itemId, poQty: String(qty), rate: '10', discountPct: '0',
        sources: [{ indentLineId: ind.lineId, consumedQty: String(qty) }] }],
      ...extra,
    });
    const raised = await request(app).put(api(`/purchase-orders/${poId}`)).set(auth(adminToken)).send(body(130));
    expect(raised.status, JSON.stringify(raised.body)).toBe(409);
    expect(raised.body.error.details.lines[0]).toMatchObject({ requestedQty: '130.0000', excessQty: '30.0000' });
    const kept = await request(app).put(api(`/purchase-orders/${poId}`)).set(auth(adminToken)).send(body(120));
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(Number((await indentLine(ind.lineId)).ordered_qty)).toBe(120);
  });

  it('the database still refuses an over-order written without the confirmed transaction flag', async () => {
    const other = await approvedIndent(itemId, 2);
    const [po] = await query<Json>(
      "INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status, created_by) VALUES ($1, CURRENT_DATE, $2, 'INDENT', 'DRAFT', 1) RETURNING id",
      [`EXQ-DB-${crypto.randomUUID().slice(0, 8)}`, supplierId]);
    const [pl] = await query<Json>(
      "INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, 1, $2, 'X', 'X', 5, 1) RETURNING id",
      [po!.id, itemId]);
    await expect(query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 5)',
      [pl!.id, other.lineId, other.indentId])).rejects.toThrow(/would be ordered/);
  });
});

/* ── GRN quantity above the PO's outstanding quantity ─────────────────────────── */

describe('PO 120 -> GRN 135', () => {
  let itemId = 0;
  let po: { id: number; poNo: string; lineId: number };
  const grnBody = (qty: string, extra: Json = {}) => ({ mode: 'PO', post: true, lines: [{ poLineId: po.lineId, grnQty: qty }], ...extra });

  beforeAll(async () => {
    itemId = await mkItem();
    po = await issuedPo(itemId, 120);
  });

  it('without the confirmation: 409 with the line, no GRN, no stock', async () => {
    const before = { grns: await grnCount(), stock: await stockOf(itemId), ledger: await ledgerRowsOf(itemId) };
    const r = await request(app).post(api('/grn')).set(auth(adminToken)).send(grnBody('135'));
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
    expect(r.body.error.details.kind).toBe('GRN');
    const fy = (await one<{ financial_year: string }>('SELECT financial_year FROM purchase_order_headers WHERE id = $1', [po.id])).financial_year;
    expect(r.body.error.details.lines).toEqual([{
      line: 1, itemCode: `EXQ-${itemSeq}`, docNo: po.poNo, financialYear: fy,
      referenceQty: '120.0000', alreadyQty: '0.0000', requestedQty: '135.0000', excessQty: '15.0000',
    }]);
    expect(r.body.error.message).toMatch(/only 120\.0000 is outstanding/);
    expect({ grns: await grnCount(), stock: await stockOf(itemId), ledger: await ledgerRowsOf(itemId) }).toEqual(before);
  });

  it('with the switch OFF it is refused outright, even confirmed (422, as before)', async () => {
    await setSwitch('grn.allow_over_receipt', false);
    try {
      const r = await request(app).post(api('/grn')).set(auth(adminToken)).send(grnBody('135', { excessConfirmed: true, excessReason: REASON }));
      expect(r.status).toBe(422);
      expect(r.body.error.message).toMatch(/only .* is outstanding/i);
    } finally {
      await setSwitch('grn.allow_over_receipt', true);
    }
  });

  it('confirmed: 135 received as entered, stock +135 once, PO COMPLETED with nothing pending; a retry with the same key replays', async () => {
    const before = { grns: await grnCount(), stock: await stockOf(itemId), ledger: await ledgerRowsOf(itemId) };
    const key = crypto.randomUUID();
    const body = grnBody('135', { excessConfirmed: true, excessReason: REASON });
    const r = await request(app).post(api('/grn')).set(auth(adminToken)).set(KEY, key).send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const grnId = Number(r.body.data.id);
    expect(r.body.data.status).toBe('POSTED');
    expect(Number((await one<Json>('SELECT grn_qty FROM grn_lines WHERE grn_id = $1', [grnId])).grn_qty)).toBe(135);
    expect(await grnCount()).toBe(before.grns + 1);
    expect(await stockOf(itemId)).toBe(before.stock + 135);
    expect(await ledgerRowsOf(itemId)).toBe(before.ledger + 1);
    const bal = await poLine(po.lineId);
    expect(Number(bal.received_qty)).toBe(135);
    expect(Number(bal.pending_grn_qty)).toBe(0);
    expect(Number(bal.open_pending_qty)).toBe(0);
    expect((await one<Json>('SELECT status FROM purchase_order_headers WHERE id = $1', [po.id])).status).toBe('COMPLETED');
    expect(Number((await one<Json>('SELECT total_pending_qty FROM v_po_header_balance WHERE po_id = $1', [po.id])).total_pending_qty)).toBe(0);

    const audit = await one<Json>(
      "SELECT actor_user_id, after_data, message FROM audit_logs WHERE entity = 'grn' AND entity_id = $1 AND action = 'POST'", [String(grnId)]);
    expect(Number(audit.actor_user_id)).toBe(adminUserId);
    expect(audit.message).toContain(REASON);
    expect(audit.after_data.excess).toMatchObject({ kind: 'GRN', reason: REASON, confirmedBy: { userId: adminUserId } });
    expect(audit.after_data.excess.lines).toEqual([expect.objectContaining({ docNo: po.poNo, requestedQty: '135.0000', excessQty: '15.0000' })]);
    // The document history of the GRN carries the reason.
    expect(await countOf(
      "SELECT COUNT(*) AS n FROM document_history WHERE table_name = 'grn_headers' AND row_id = $1 AND reason LIKE 'Excess quantity confirmed:%'", [grnId],
    )).toBeGreaterThan(0);

    // The same submission again (lost answer, double press): the first answer, nothing new.
    const again = await request(app).post(api('/grn')).set(auth(adminToken)).set(KEY, key).send(body);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(Number(again.body.data.id)).toBe(grnId);
    expect(await grnCount()).toBe(before.grns + 1);
    expect(await stockOf(itemId)).toBe(before.stock + 135);
    expect(await ledgerRowsOf(itemId)).toBe(before.ledger + 1);
  });

  it('a further receipt on the over-received line is excess in full and needs its own confirmation', async () => {
    const r = await request(app).post(api('/grn')).set(auth(adminToken)).send(grnBody('5'));
    expect(r.status).toBe(409);
    expect(r.body.error.details.lines[0]).toMatchObject({ referenceQty: '120.0000', alreadyQty: '135.0000', requestedQty: '5.0000', excessQty: '5.0000' });
  });
});

describe('GRN lines of one PO line count together; a draft posted later confirms again', () => {
  let itemId = 0;
  let po: { id: number; poNo: string; lineId: number };

  beforeAll(async () => {
    itemId = await mkItem();
    po = await issuedPo(itemId, 120);
  });

  it('70 + 70 of 120 outstanding is one excess line of 20', async () => {
    const r = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO', post: true, lines: [{ poLineId: po.lineId, grnQty: '70' }, { poLineId: po.lineId, grnQty: '70' }],
    });
    expect(r.status).toBe(409);
    expect(r.body.error.details.lines).toHaveLength(1);
    expect(r.body.error.details.lines[0]).toMatchObject({ line: 1, requestedQty: '140.0000', excessQty: '20.0000' });
    expect(r.body.error.message).toMatch(/more than once/);
  });

  it('a confirmed draft is posted only with a confirmation of its own; posted, stock goes in once', async () => {
    const stock0 = await stockOf(itemId);
    const draft = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO', post: false, lines: [{ poLineId: po.lineId, grnQty: '130' }], excessConfirmed: true, excessReason: REASON,
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const grnId = Number(draft.body.data.id);
    expect(await stockOf(itemId)).toBe(stock0);
    const bare = await request(app).post(api(`/grn/${grnId}/post`)).set(auth(adminToken)).send({});
    expect(bare.status).toBe(409);
    expect(bare.body.error.details.lines[0]).toMatchObject({ line: 1, requestedQty: '130.0000', excessQty: '10.0000' });
    expect((await one<Json>('SELECT status FROM grn_headers WHERE id = $1', [grnId])).status).toBe('DRAFT');
    const posted = await request(app).post(api(`/grn/${grnId}/post`)).set(auth(adminToken))
      .send({ excessConfirmed: true, excessReason: REASON });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(await stockOf(itemId)).toBe(stock0 + 130);
    expect(Number((await poLine(po.lineId)).pending_grn_qty)).toBe(0);
    const audit = await one<Json>(
      "SELECT after_data FROM audit_logs WHERE entity = 'grn' AND entity_id = $1 AND action = 'POST'", [String(grnId)]);
    expect(audit.after_data.excess.reason).toBe(REASON);
  });

  it('within what is outstanding nothing is asked', async () => {
    const other = await issuedPo(itemId, 10);
    const r = await request(app).post(api('/grn')).set(auth(adminToken)).send({ mode: 'PO', post: true, lines: [{ poLineId: other.lineId, grnQty: '10' }] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const audit = await one<Json>("SELECT after_data, message FROM audit_logs WHERE entity = 'grn' AND entity_id = $1", [String(r.body.data.id)]);
    expect(audit.after_data.excess).toBeUndefined();
    expect(audit.message).toBeNull();
  });
});
