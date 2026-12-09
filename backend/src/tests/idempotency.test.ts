/**
 * Integration tests — duplicate protection for every create and post (track W0,
 * core/idempotency.ts, migration 035).
 *
 * The owner's scenario: "Duplicate submission/retry -> no duplicate PO, GRN, or stock
 * movement". The client gives up at 90 s while the server may still commit, and a
 * re-send ran the handler again. A request that carries an Idempotency-Key now runs
 * once per key and user; a repeat gets the first answer (Idempotent-Replay: true) and
 * writes nothing. Without the header every route behaves as it did.
 *
 *   1. the same key and body twice: one document, one stock movement, the same answer
 *      (direct issue, stock count, ERP movement, PO from an indent and direct, direct
 *      GRN without an invoice number, GRN post, GRN saved with post, requisition issue,
 *      the reversals that return stock);
 *   2. the same key with another body or URL: 422 in plain words, nothing runs;
 *   3. two identical requests at once: one document, both get its answer (the repeat
 *      waits for the first; past the wait it is refused 409 and gets the answer later);
 *   4. the same key from two users: independent;
 *   5. no header: today's behaviour, duplicate and all;
 *   6. a first attempt refused without saving leaves nothing, so its retry runs; one
 *      that saved and then failed, or was cut off by a restart, is never run again;
 *   7. answers older than 24 hours are deleted by the maintenance check.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { secondApproverToken } from './second-approver.js';
import { typeLookup } from './type-lookups.js';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let storeToken = '';
let adminUserId = 0;
let storeUserId = 0;
let headToken = '';
let uomId = 0;
let supplierId = 0;
let indentTypeId = 0;
let departmentId = 0;
let costCentreId = 0;
const PASSWORD = 'Idem@Test2026';
const KEY = 'Idempotency-Key';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const newKey = () => crypto.randomUUID();

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await query<T>(sql, params))[0]!;
const countOf = async (sql: string, params: unknown[] = []) => Number((await one<{ n: string }>(sql, params)).n);
const stockOf = async (itemId: number) => Number((await one<{ q: string }>('SELECT live_stock_qty AS q FROM items WHERE id = $1', [itemId])).q);
const ledgerRowsOf = (itemId: number) => countOf('SELECT COUNT(*) AS n FROM stock_ledger WHERE item_id = $1', [itemId]);
const keyRow = (userId: number, key: string) =>
  query<{ state: string }>('SELECT state FROM idempotency_keys WHERE user_id = $1 AND idempotency_key = $2', [userId, key]);

async function mkItem(code: string): Promise<number> {
  const r = await request(app).post(api('/items')).set(auth(adminToken))
    .send({ itemCode: code, itemDescription: `Idempotency test ${code}`, uomId, standardRate: '10' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as number;
}

async function stockUp(itemId: number, qty: string): Promise<void> {
  const r = await request(app).post(api('/grn')).set(auth(adminToken))
    .send({ mode: 'DIRECT', supplierId, post: true, lines: [{ itemId, grnQty: qty, rate: '10' }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

/** The same request, sent as the client sends a retry: same token, same key, same body. */
const send = (method: 'post' | 'put', path: string, token: string, body: unknown, key?: string) => {
  const r = request(app)[method](api(path)).set(auth(token));
  if (key !== undefined) r.set(KEY, key);
  return r.send(body as object);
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
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
  query = db.query as Q;
  app = createApp();
  const login = async (id: string, pw: string) => (await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw })).body.data.accessToken as string;
  adminToken = await login('10221', 'Admin@12345');
  adminUserId = Number((await one<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`)).id);
  const roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data as { id: number; code: string }[];
  const roleId = (code: string) => roles.find((r) => r.code === code)!.id;
  uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status).toBe(201);
    return r.body.data.id as number;
  };
  indentTypeId = await typeLookup('INDENT_TYPE', 'IDEM-IT', 'Idempotency Regular');
  departmentId = await mk('DEPARTMENT', 'IDEM-D', 'Idempotency Dept');
  costCentreId = await mk('COST_CENTRE', 'IDEM-CC', 'Idempotency Cost Centre');
  const supplier = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'Idempotency Test Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  expect(supplier.status).toBe(201);
  supplierId = supplier.body.data.id;
  const mkUser = async (employeeId: string, role: string) => {
    const r = await request(app).post(api('/users')).set(auth(adminToken)).send({
      employeeId, employeeName: `Idempotency ${role}`, designation: 'test', departmentId,
      password: PASSWORD, mustChangePassword: false, roleIds: [roleId(role)],
    });
    expect(r.status).toBe(201);
    return Number(r.body.data.id);
  };
  storeUserId = await mkUser('T-IDEM-STORE', 'STORE_USER');
  await mkUser('T-IDEM-HEAD', 'PURCHASE_HEAD');
  storeToken = await login('T-IDEM-STORE', PASSWORD);
  headToken = await login('T-IDEM-HEAD', PASSWORD);
}, 180_000);

afterAll(async () => { await closeDb?.(); });

/* ── 1. One run per key ─────────────────────────────────────────────────────── */

describe('a submission sent twice with one key runs once (S13)', () => {
  it('direct issue: one issue, one stock movement, and the repeat gets the same answer marked as a replay', async () => {
    const itemId = await mkItem('IDEM-DI');
    await stockUp(itemId, '10');
    const body = { recipientUserId: storeUserId, purpose: 'IDEM direct issue', lines: [{ itemId, issueQty: 2 }] };
    const key = newKey();
    const ledgerBefore = await ledgerRowsOf(itemId);

    const first = await send('post', '/inventory/direct-issues', storeToken, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.headers['idempotent-replay']).toBeUndefined();
    const again = await send('post', '/inventory/direct-issues', storeToken, body, key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body).toEqual(first.body);

    expect(await countOf(`SELECT COUNT(*) AS n FROM direct_issue_headers WHERE purpose = 'IDEM direct issue'`)).toBe(1);
    expect(await stockOf(itemId)).toBe(8);
    expect(await ledgerRowsOf(itemId)).toBe(ledgerBefore + 1);
    expect(await keyRow(storeUserId, key)).toEqual([{ state: 'DONE' }]);
  });

  it('stock count: one adjustment; the repeat succeeds instead of failing the book-stock check', async () => {
    const itemId = await mkItem('IDEM-ADJ');
    await stockUp(itemId, '10');
    const body = { itemId, actualStockQty: 7, expectedSystemQty: 10, reason: 'Cycle Count Reconciliation' };
    const key = newKey();
    const ledgerBefore = await ledgerRowsOf(itemId);

    const first = await send('post', '/inventory/adjustments', storeToken, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await send('post', '/inventory/adjustments', storeToken, body, key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body.data.adjustmentNo).toBe(first.body.data.adjustmentNo);
    expect(await countOf('SELECT COUNT(*) AS n FROM stock_adjustments WHERE item_id = $1', [itemId])).toBe(1);
    expect(await stockOf(itemId)).toBe(7);
    expect(await ledgerRowsOf(itemId)).toBe(ledgerBefore + 1);

    // Without a key the repeat is still the book-stock check's 409, exactly as before.
    const plain = await send('post', '/inventory/adjustments', storeToken, body);
    expect(plain.status).toBe(409);
    expect(await countOf('SELECT COUNT(*) AS n FROM stock_adjustments WHERE item_id = $1', [itemId])).toBe(1);
  });

  it('ERP movement in a category workspace: recorded once', async () => {
    const itemId = await mkItem('IDEM-MV');
    const body = { itemId, txnType: 'ERP_RECEIPT', direction: 'IN', quantity: 5, uom: 'Nos', notes: 'IDEM movement' };
    const key = newKey();
    const first = await send('post', '/inventory/categories/GENERAL/transactions', storeToken, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await send('post', '/inventory/categories/GENERAL/transactions', storeToken, body, key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body.data.txnNo).toBe(first.body.data.txnNo);
    expect(await countOf(`SELECT COUNT(*) AS n FROM inventory_transactions WHERE item_id = $1 AND notes = 'IDEM movement'`, [itemId])).toBe(1);
    expect(await stockOf(itemId)).toBe(5);
  });

  it('PO from an indent: one PO, and the indent quantity is drawn once', async () => {
    const itemId = await mkItem('IDEM-PO');
    const indent = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentTypeId, requiredByDate: '2027-01-31', departmentId, costCentreId, suggestedSupplierId: supplierId, submit: true,
      lines: [{ itemId, indentQty: '10', estimatedRate: '100' }],
    });
    expect(indent.status, JSON.stringify(indent.body)).toBe(201);
    expect((await request(app).post(api(`/indents/${indent.body.data.id}/approve`)).set(auth(headToken)).send({})).status).toBe(200);
    const line = (await request(app).get(api(`/indents/${indent.body.data.id}`)).set(auth(adminToken))).body.data.lines[0];

    const body = {
      supplierId, deliveryDate: '2099-12-31', remarks: 'IDEM PO from indent', issue: true,
      lines: [{ itemId, poQty: '10', rate: '100', discountPct: '0', sources: [{ indentLineId: line.indent_line_id, consumedQty: '10' }] }],
    };
    const key = newKey();
    const first = await send('post', '/purchase-orders', adminToken, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await send('post', '/purchase-orders', adminToken, body, key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body.data.id).toBe(first.body.data.id);

    expect(await countOf(`SELECT COUNT(*) AS n FROM purchase_order_headers WHERE remarks = 'IDEM PO from indent'`)).toBe(1);
    expect(await countOf('SELECT COUNT(*) AS n FROM po_indent_sources WHERE indent_line_id = $1', [line.indent_line_id])).toBe(1);
    const after = (await request(app).get(api(`/indents/${indent.body.data.id}`)).set(auth(adminToken))).body.data.lines[0];
    expect(Number(after.ordered_qty)).toBe(10);
    expect(Number(after.pending_qty)).toBe(0);
  });

  it('direct PO: one PO (without a key the repeat would be a second one)', async () => {
    const itemId = await mkItem('IDEM-DPO');
    const body = { supplierId, deliveryDate: '2099-12-31', remarks: 'IDEM direct PO', lines: [{ itemId, poQty: '4', rate: '25', discountPct: '0', sources: [] }] };
    const key = newKey();
    expect((await send('post', '/purchase-orders', adminToken, body, key)).status).toBe(201);
    expect((await send('post', '/purchase-orders', adminToken, body, key)).headers['idempotent-replay']).toBe('true');
    expect(await countOf(`SELECT COUNT(*) AS n FROM purchase_order_headers WHERE remarks = 'IDEM direct PO'`)).toBe(1);
  });

  it('direct GRN without an invoice number, saved and posted twice: one GRN, one stock movement', async () => {
    const itemId = await mkItem('IDEM-GRN');
    const body = { mode: 'DIRECT', supplierId, post: true, remarks: 'IDEM direct GRN', lines: [{ itemId, grnQty: '6', rate: '10' }] };
    const key = newKey();
    const first = await send('post', '/grn', adminToken, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await send('post', '/grn', adminToken, body, key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(await countOf(`SELECT COUNT(*) AS n FROM grn_headers WHERE remarks = 'IDEM direct GRN'`)).toBe(1);
    expect(await ledgerRowsOf(itemId)).toBe(1);
    expect(await stockOf(itemId)).toBe(6);
  });

  it('GRN post (POST /grn/:id/post) twice: posted once, and the repeat answers success instead of "already posted"', async () => {
    const itemId = await mkItem('IDEM-GRNP');
    const draft = await send('post', '/grn', adminToken, { mode: 'DIRECT', supplierId, lines: [{ itemId, grnQty: '3', rate: '10' }] });
    expect(draft.status).toBe(201);
    const key = newKey();
    const first = await send('post', `/grn/${draft.body.data.id}/post`, adminToken, {}, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const again = await send('post', `/grn/${draft.body.data.id}/post`, adminToken, {}, key);
    expect(again.status).toBe(200);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body).toEqual(first.body);
    expect(await ledgerRowsOf(itemId)).toBe(1);
    expect(await stockOf(itemId)).toBe(3);
    // Without a key the repeat is refused as before.
    expect((await send('post', `/grn/${draft.body.data.id}/post`, adminToken, {})).status).toBe(422);
  });

  it('GRN draft saved with post: true through PUT twice: posted once', async () => {
    const itemId = await mkItem('IDEM-GRNU');
    const draftBody = { mode: 'DIRECT', supplierId, lines: [{ itemId, grnQty: '4', rate: '10' }] };
    const draft = await send('post', '/grn', adminToken, draftBody);
    expect(draft.status).toBe(201);
    const key = newKey();
    const body = { ...draftBody, post: true };
    const first = await send('put', `/grn/${draft.body.data.id}`, adminToken, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.status).toBe('POSTED');
    const again = await send('put', `/grn/${draft.body.data.id}`, adminToken, body, key);
    expect(again.status).toBe(200);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(await ledgerRowsOf(itemId)).toBe(1);
    expect(await stockOf(itemId)).toBe(4);
  });

  it('requisition issue and its reversal: one slip, stock out once and back once', async () => {
    const itemId = await mkItem('IDEM-REQ');
    await stockUp(itemId, '10');
    const created = await request(app).post(api('/requisitions')).set(auth(adminToken))
      .send({ remarks: 'IDEM requisition', submit: true, lines: [{ itemId, requestedQty: '3' }] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const reqId = created.body.data.id as number;
    expect((await request(app).post(api(`/requisitions/${reqId}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({})).status).toBe(200);
    const lineId = (await request(app).get(api(`/requisitions/${reqId}`)).set(auth(adminToken))).body.data.lines[0].requisition_line_id;

    const body = { lines: [{ requisitionLineId: lineId, issueQty: '3' }] };
    const key = newKey();
    const first = await send('post', `/requisitions/${reqId}/issue`, storeToken, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await send('post', `/requisitions/${reqId}/issue`, storeToken, body, key);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body.data.issueSlipNo).toBe(first.body.data.issueSlipNo);
    expect(await countOf('SELECT COUNT(*) AS n FROM requisition_issues WHERE requisition_id = $1', [reqId])).toBe(1);
    expect(await stockOf(itemId)).toBe(7);

    const reverseKey = newKey();
    const path = `/requisitions/${reqId}/issues/${first.body.data.issueId}/reverse`;
    const reversed = await send('post', path, storeToken, { reason: 'IDEM reversal test' }, reverseKey);
    expect(reversed.status, JSON.stringify(reversed.body)).toBe(200);
    const reversedAgain = await send('post', path, storeToken, { reason: 'IDEM reversal test' }, reverseKey);
    expect(reversedAgain.status).toBe(200);
    expect(reversedAgain.headers['idempotent-replay']).toBe('true');
    expect(await stockOf(itemId)).toBe(10);
    expect(await countOf(`SELECT COUNT(*) AS n FROM stock_ledger WHERE item_id = $1 AND txn_type = 'REQUISITION_REVERSAL'`, [itemId])).toBe(1);
  });

  it('direct issue cancel twice: stock returns once and both answers are the success', async () => {
    const itemId = await mkItem('IDEM-DIC');
    await stockUp(itemId, '5');
    const issued = await send('post', '/inventory/direct-issues', storeToken, { recipientUserId: storeUserId, lines: [{ itemId, issueQty: 5 }] });
    expect(issued.status).toBe(201);
    const key = newKey();
    const path = `/inventory/direct-issues/${issued.body.data.id}/cancel`;
    const first = await send('post', path, storeToken, { reason: 'IDEM cancel test' }, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const again = await send('post', path, storeToken, { reason: 'IDEM cancel test' }, key);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await stockOf(itemId)).toBe(5);
    expect(await countOf(`SELECT COUNT(*) AS n FROM stock_ledger WHERE item_id = $1 AND txn_type = 'DIRECT_ISSUE_REVERSAL'`, [itemId])).toBe(1);
  });
});

/* ── 2. Refusals ────────────────────────────────────────────────────────────── */

describe('a key reused for something else is refused, and nothing runs', () => {
  it('the same key with a changed body: 422 in plain words', async () => {
    const itemId = await mkItem('IDEM-CHG');
    await stockUp(itemId, '10');
    const key = newKey();
    const body = { recipientUserId: storeUserId, purpose: 'IDEM changed body', lines: [{ itemId, issueQty: 1 }] };
    expect((await send('post', '/inventory/direct-issues', storeToken, body, key)).status).toBe(201);

    const changed = await send('post', '/inventory/direct-issues', storeToken, { ...body, lines: [{ itemId, issueQty: 3 }] }, key);
    expect(changed.status).toBe(422);
    expect(changed.body.error.code).toBe('VALIDATION_ERROR');
    expect(changed.body.error.details).toEqual({ idempotency: 'KEY_REUSED' });
    expect(changed.body.error.message).toBe(
      'This form was already sent once with different details, so this attempt was not run and nothing was saved. '
      + 'Check the details and press the button again.',
    );
    expect(await countOf(`SELECT COUNT(*) AS n FROM direct_issue_headers WHERE purpose = 'IDEM changed body'`)).toBe(1);
    expect(await stockOf(itemId)).toBe(9);
  });

  it('the same key on another route: 422', async () => {
    const itemId = await mkItem('IDEM-PATH');
    const key = newKey();
    expect((await send('post', '/inventory/categories/GENERAL/transactions', storeToken,
      { itemId, txnType: 'ERP_RECEIPT', direction: 'IN', quantity: 1, uom: 'Nos' }, key)).status).toBe(201);
    const elsewhere = await send('post', '/inventory/categories/RM/transactions', storeToken,
      { itemId, txnType: 'ERP_RECEIPT', direction: 'IN', quantity: 1, uom: 'Nos' }, key);
    expect(elsewhere.status).toBe(422);
    expect(elsewhere.body.error.details).toEqual({ idempotency: 'KEY_REUSED' });
    expect(await stockOf(itemId)).toBe(1);
  });

  it('the same body keyed in another key order is the same request', async () => {
    const { bodyHash } = await import('../core/idempotency.js');
    expect(bodyHash({ a: 1, b: { c: 2, d: [1, { e: 3, f: 4 }] } })).toBe(bodyHash({ b: { d: [1, { f: 4, e: 3 }], c: 2 }, a: 1 }));
    expect(bodyHash({ a: 1 })).not.toBe(bodyHash({ a: '1' }));
  });

  it('a malformed key: 422 before anything runs', async () => {
    const itemId = await mkItem('IDEM-BADKEY');
    for (const bad of ['', 'short', 'has space in it', 'x'.repeat(129)]) {
      const r = await send('post', '/inventory/categories/GENERAL/transactions', storeToken,
        { itemId, txnType: 'ERP_RECEIPT', direction: 'IN', quantity: 1, uom: 'Nos' }, bad);
      expect(r.status, bad).toBe(422);
      expect(r.body.error.issues, bad).toEqual([{ field: 'Idempotency-Key', message: 'Send a UUID made once per form submission.' }]);
    }
    expect(await stockOf(itemId)).toBe(0);
  });
});

/* ── 3. Twins ───────────────────────────────────────────────────────────────── */

describe('two identical requests at the same moment', () => {
  it('make one document; the second waits for the first and gets its answer', async () => {
    const itemId = await mkItem('IDEM-TWIN');
    await stockUp(itemId, '10');
    const ledgerBefore = await ledgerRowsOf(itemId);
    const key = newKey();
    const body = { recipientUserId: storeUserId, purpose: 'IDEM twins', lines: [{ itemId, issueQty: 4 }] };
    const [a, b] = await Promise.all([
      send('post', '/inventory/direct-issues', storeToken, body, key),
      send('post', '/inventory/direct-issues', storeToken, body, key),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect([a.headers['idempotent-replay'], b.headers['idempotent-replay']].filter(Boolean)).toEqual(['true']);
    expect(a.body).toEqual(b.body);
    expect(await countOf(`SELECT COUNT(*) AS n FROM direct_issue_headers WHERE purpose = 'IDEM twins'`)).toBe(1);
    expect(await stockOf(itemId)).toBe(6);
    expect(await ledgerRowsOf(itemId)).toBe(ledgerBefore + 1);
  });

  it('three at once for a PO make one PO', async () => {
    const itemId = await mkItem('IDEM-TWIN-PO');
    const key = newKey();
    const body = { supplierId, deliveryDate: '2099-12-31', remarks: 'IDEM triplets', lines: [{ itemId, poQty: '2', rate: '5', discountPct: '0', sources: [] }] };
    const all = await Promise.all([1, 2, 3].map(() => send('post', '/purchase-orders', adminToken, body, key)));
    expect(all.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(new Set(all.map((r) => r.body.data.id)).size).toBe(1);
    expect(await countOf(`SELECT COUNT(*) AS n FROM purchase_order_headers WHERE remarks = 'IDEM triplets'`)).toBe(1);
  });
});

/* ── 4. Users ───────────────────────────────────────────────────────────────── */

describe('keys belong to one user', () => {
  it('the same key from two users is two independent requests', async () => {
    const itemId = await mkItem('IDEM-USERS');
    await stockUp(itemId, '10');
    const key = newKey();
    const body = { recipientUserId: storeUserId, purpose: 'IDEM two users', lines: [{ itemId, issueQty: 1 }] };
    const byStore = await send('post', '/inventory/direct-issues', storeToken, body, key);
    const byAdmin = await send('post', '/inventory/direct-issues', adminToken, body, key);
    expect([byStore.status, byAdmin.status]).toEqual([201, 201]);
    expect(byAdmin.headers['idempotent-replay']).toBeUndefined();
    expect(byAdmin.body.data.issueNo).not.toBe(byStore.body.data.issueNo);
    expect(await countOf(`SELECT COUNT(*) AS n FROM direct_issue_headers WHERE purpose = 'IDEM two users'`)).toBe(2);
    expect(await stockOf(itemId)).toBe(8);
  });
});

/* ── 5. No header ───────────────────────────────────────────────────────────── */

describe('without the header nothing changes', () => {
  it('the same direct issue sent twice is still two issues', async () => {
    const itemId = await mkItem('IDEM-NOKEY');
    await stockUp(itemId, '10');
    const body = { recipientUserId: storeUserId, purpose: 'IDEM no key', lines: [{ itemId, issueQty: 2 }] };
    const a = await send('post', '/inventory/direct-issues', storeToken, body);
    const b = await send('post', '/inventory/direct-issues', storeToken, body);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.headers['idempotent-replay']).toBeUndefined();
    expect(await countOf(`SELECT COUNT(*) AS n FROM direct_issue_headers WHERE purpose = 'IDEM no key'`)).toBe(2);
    expect(await stockOf(itemId)).toBe(6);
    expect(await countOf('SELECT COUNT(*) AS n FROM idempotency_keys WHERE user_id = $1 AND route_path = $2 AND body_hash = $3',
      [storeUserId, '/api/v1/inventory/direct-issues', (await import('../core/idempotency.js')).bodyHash(body)])).toBe(0);
  });
});

/* ── 6. Failed first attempts ───────────────────────────────────────────────── */

describe('a first attempt that failed', () => {
  it('without saving anything leaves nothing behind: the retry with the same key runs', async () => {
    const itemId = await mkItem('IDEM-RETRY');
    await stockUp(itemId, '1');
    const key = newKey();
    const body = { recipientUserId: storeUserId, purpose: 'IDEM retry after refusal', lines: [{ itemId, issueQty: 3 }] };
    const refused = await send('post', '/inventory/direct-issues', storeToken, body, key);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    expect(await keyRow(storeUserId, key)).toEqual([]);

    await stockUp(itemId, '5');
    const retried = await send('post', '/inventory/direct-issues', storeToken, body, key);
    expect(retried.status, JSON.stringify(retried.body)).toBe(201);
    expect(retried.headers['idempotent-replay']).toBeUndefined();
    expect(await stockOf(itemId)).toBe(3);
  });

  describe('on a route that commits and then fails', () => {
    let probe: Express;
    let failAfterCommit = false;
    let failBeforeCommit = false;
    /** Holds the slow route before it saves, until the test lets it go. */
    let release: () => void = () => undefined;
    let gate: Promise<void> = Promise.resolve();

    beforeAll(async () => {
      const { idempotent } = await import('../core/idempotency.js');
      const { withTransaction } = await import('../db/index.js');
      const { asyncHandler, sendCreated } = await import('../core/http.js');
      await query('CREATE TABLE IF NOT EXISTS idem_probe (id BIGSERIAL PRIMARY KEY, note TEXT)');
      probe = express();
      probe.use(express.json());
      // The real routes sit behind requireAuth; here the user is named directly.
      probe.use((req, _res, next) => { req.user = { id: adminUserId } as Request['user']; next(); });
      probe.post('/probe', idempotent(), asyncHandler(async (req, res) => {
        if (failBeforeCommit) throw new Error('crash before the commit');
        await withTransaction(async (tx) => { await tx.query('INSERT INTO idem_probe (note) VALUES ($1)', [String(req.body.note)]); });
        if (failAfterCommit) throw new Error('crash after the commit');
        sendCreated(res, { saved: req.body.note });
      }));
      // A file, not JSON: never kept, never replayed.
      probe.post('/file', idempotent(), (_req, res) => { res.type('text/csv').send(Buffer.from('item,qty\nA,1\n')); });
      probe.post('/slow', idempotent(), asyncHandler(async (req, res) => {
        await gate;
        await withTransaction(async (tx) => { await tx.query('INSERT INTO idem_probe (note) VALUES ($1)', [String(req.body.note)]); });
        sendCreated(res, { saved: req.body.note });
      }));
      probe.use((err: Error & { status?: number; details?: unknown; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
        res.status(err.status ?? 500).json({ success: false, error: { code: err.code ?? 'SERVER_ERROR', message: err.message, details: err.details } });
      });
    });

    const probeRows = (note: string) => countOf('SELECT COUNT(*) AS n FROM idem_probe WHERE note = $1', [note]);

    it('is never run again: the retry is refused 409, since its document may exist', async () => {
      const key = newKey();
      failAfterCommit = true;
      const crashed = await request(probe).post('/probe').set(KEY, key).send({ note: 'after' });
      failAfterCommit = false;
      expect(crashed.status).toBe(500);
      expect(await probeRows('after')).toBe(1);
      expect(await keyRow(adminUserId, key)).toEqual([{ state: 'UNCERTAIN' }]);

      const retry = await request(probe).post('/probe').set(KEY, key).send({ note: 'after' });
      expect(retry.status).toBe(409);
      expect(retry.body.error.details).toEqual({ idempotency: 'UNCERTAIN' });
      expect(retry.body.error.message).toMatch(/may already be saved/);
      expect(await probeRows('after')).toBe(1);
    });

    it('before any commit, the retry runs', async () => {
      const key = newKey();
      failBeforeCommit = true;
      const crashed = await request(probe).post('/probe').set(KEY, key).send({ note: 'before' });
      failBeforeCommit = false;
      expect(crashed.status).toBe(500);
      expect(await keyRow(adminUserId, key)).toEqual([]);
      const retry = await request(probe).post('/probe').set(KEY, key).send({ note: 'before' });
      expect(retry.status).toBe(201);
      expect(await probeRows('before')).toBe(1);
    });

    it('a file answer is never kept or replayed', async () => {
      const key = newKey();
      const first = await request(probe).post('/file').set(KEY, key).send({});
      expect(first.status).toBe(200);
      expect(first.text).toBe('item,qty\nA,1\n');
      expect(await keyRow(adminUserId, key)).toEqual([]);
      const again = await request(probe).post('/file').set(KEY, key).send({});
      expect(again.status).toBe(200);
      expect(again.headers['idempotent-replay']).toBeUndefined();
      expect(await countOf('SELECT COUNT(*) AS n FROM idempotency_keys WHERE response_json::text LIKE $1', ['%item,qty%'])).toBe(0);
    });

    // The choice the brief left open: a repeat while the first still runs WAITS for it (the
    // twins above get the first answer), and is refused 409 only past the wait (45 s; shortened here).
    it('still running past the wait: the repeat is refused 409 in plain words, and gets the answer once it is saved', async () => {
      const { idempotencyTiming } = await import('../core/idempotency.js');
      const savedWait = idempotencyTiming.waitMs;
      idempotencyTiming.waitMs = 400;
      gate = new Promise<void>((resolve) => { release = resolve; });
      try {
        const key = newKey();
        const first = request(probe).post('/slow').set(KEY, key).send({ note: 'slow' }).then((r) => r);
        // The first has claimed the key and is held before it saves.
        for (let i = 0; i < 100 && (await keyRow(adminUserId, key)).length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
        expect(await keyRow(adminUserId, key)).toEqual([{ state: 'IN_PROGRESS' }]);

        const started = Date.now();
        const repeat = await request(probe).post('/slow').set(KEY, key).send({ note: 'slow' });
        expect(repeat.status).toBe(409);
        expect(repeat.body.error.details).toEqual({ idempotency: 'IN_PROGRESS' });
        expect(repeat.body.error.message).toBe(
          'Your earlier attempt is still being saved. Wait a minute, then open the list to check it before trying again.',
        );
        expect(Date.now() - started).toBeGreaterThanOrEqual(350);
        expect(await probeRows('slow')).toBe(0);

        release();
        expect((await first).status).toBe(201);
        const later = await request(probe).post('/slow').set(KEY, key).send({ note: 'slow' });
        expect(later.status).toBe(201);
        expect(later.headers['idempotent-replay']).toBe('true');
        expect(await probeRows('slow')).toBe(1);
      } finally {
        release();
        idempotencyTiming.waitMs = savedWait;
      }
    });

    it('cut off by a server restart before commit (uncommitted IN_PROGRESS): safely reclaimed and re-executed under the same key', async () => {
      const key = newKey();
      await query(
        `INSERT INTO idempotency_keys (user_id, idempotency_key, method, route_path, body_hash, created_at)
         VALUES ($1, $2, 'POST', '/probe', $3, now() - interval '1 hour')`,
        [adminUserId, key, (await import('../core/idempotency.js')).bodyHash({ note: 'reclaim me' })],
      );
      // The claim was abandoned before commit: the retry reclaims the claim and executes successfully
      const retry = await request(probe).post('/probe').set(KEY, key).send({ note: 'reclaim me' });
      expect(retry.status).toBe(201);
      expect(retry.body.data).toEqual({ saved: 'reclaim me' });
      expect(await probeRows('reclaim me')).toBe(1);

      // Subsequent retry replays the saved answer
      const again = await request(probe).post('/probe').set(KEY, key).send({ note: 'reclaim me' });
      expect(again.status).toBe(201);
      expect(again.headers['idempotent-replay']).toBe('true');
      expect(again.body).toEqual(retry.body);
      expect(await probeRows('reclaim me')).toBe(1);
    });

    it('cut off by a server restart after commit (committed UNCERTAIN): refused 409 without executing business logic a second time', async () => {
      const key = newKey();
      await query(
        `INSERT INTO idempotency_keys (user_id, idempotency_key, method, route_path, body_hash, state, created_at)
         VALUES ($1, $2, 'POST', '/probe', $3, 'UNCERTAIN', now() - interval '1 hour')`,
        [adminUserId, key, (await import('../core/idempotency.js')).bodyHash({ note: 'already committed' })],
      );
      // Simulate that the business transaction committed 1 probe row before crash
      await query('INSERT INTO idem_probe (note) VALUES ($1)', ['already committed']);
      expect(await probeRows('already committed')).toBe(1);

      const retry = await request(probe).post('/probe').set(KEY, key).send({ note: 'already committed' });
      expect(retry.status).toBe(409);
      expect(retry.body.error.details).toEqual({ idempotency: 'UNCERTAIN' });
      expect(retry.body.error.message).toMatch(/may already be saved/);
      // Business logic must NOT have executed again
      expect(await probeRows('already committed')).toBe(1);
    });

    it('concurrent retries during restart recovery: exactly one reclaims and executes, concurrent retry gets replay', async () => {
      const key = newKey();
      await query(
        `INSERT INTO idempotency_keys (user_id, idempotency_key, method, route_path, body_hash, created_at)
         VALUES ($1, $2, 'POST', '/probe', $3, now() - interval '1 hour')`,
        [adminUserId, key, (await import('../core/idempotency.js')).bodyHash({ note: 'concurrent reclaim' })],
      );

      const [res1, res2] = await Promise.all([
        request(probe).post('/probe').set(KEY, key).send({ note: 'concurrent reclaim' }),
        request(probe).post('/probe').set(KEY, key).send({ note: 'concurrent reclaim' }),
      ]);

      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);
      // Exactly one was the original run, the other was a replay
      const replayCount = (res1.headers['idempotent-replay'] === 'true' ? 1 : 0) + (res2.headers['idempotent-replay'] === 'true' ? 1 : 0);
      expect(replayCount).toBe(1);
      // Exactly one probe row created in DB
      expect(await probeRows('concurrent reclaim')).toBe(1);
    });

    it('completed before restart (DONE state): replays response across restart without re-executing', async () => {
      const key = newKey();
      await query(
        `INSERT INTO idempotency_keys (user_id, idempotency_key, method, route_path, body_hash, state, status_code, response_json, created_at)
         VALUES ($1, $2, 'POST', '/probe', $3, 'DONE', 201, '{"success":true,"data":{"saved":"prior done"}}'::jsonb, now() - interval '1 hour')`,
        [adminUserId, key, (await import('../core/idempotency.js')).bodyHash({ note: 'prior done' })],
      );

      const res = await request(probe).post('/probe').set(KEY, key).send({ note: 'prior done' });
      expect(res.status).toBe(201);
      expect(res.headers['idempotent-replay']).toBe('true');
      expect(res.body.data).toEqual({ saved: 'prior done' });
      expect(await probeRows('prior done')).toBe(0);
    });
  });
});

/* ── 7. Purge ───────────────────────────────────────────────────────────────── */

describe('kept answers last 24 hours', () => {
  it('the maintenance check deletes the older ones and keeps the rest', async () => {
    const old = newKey();
    const fresh = newKey();
    for (const [key, age] of [[old, '25 hours'], [fresh, '23 hours']] as const) {
      await query(
        `INSERT INTO idempotency_keys (user_id, idempotency_key, method, route_path, body_hash, state, status_code, response_json, created_at)
         VALUES ($1, $2, 'POST', '/api/v1/purge-test', 'h', 'DONE', 201, '{"success":true}'::jsonb, now() - $3::interval)`,
        [adminUserId, key, age],
      );
    }
    const { runScheduledMaintenance } = await import('../modules/admin/backup-scheduler.js');
    const out = await runScheduledMaintenance();
    expect(out.idempotencyKeysPurged).toBeGreaterThanOrEqual(1);
    expect(await keyRow(adminUserId, old)).toEqual([]);
    expect(await keyRow(adminUserId, fresh)).toEqual([{ state: 'DONE' }]);
  });
});
