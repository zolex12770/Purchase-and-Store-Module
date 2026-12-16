/**
 * Zero Live Stock Requisition restriction (owner, 2026-12-01; migration 074, domain/requisition-stock.ts).
 *
 *   - ON by default: an item whose Live Available Stock (live stock less what approved / partially issued
 *     requisitions still hold) is zero or negative cannot be requisitioned — create, edit or submit.
 *   - Only the affected lines are refused (each named); nothing is written for a refused requisition.
 *   - The form's availability endpoint reads the database now (no cache).
 *   - Only an administrator changes the rule, always with a reason; every change is in the audit trail
 *     and in the control's history; the generic settings editor refuses it; it applies at once.
 *   - OFF: zero-stock requisitions are allowed again (normal workflow).
 *   - The database triggers refuse any other path (direct inserts, a submit by status update), except a restore.
 *   - Concurrent requisitions: the refused ones leave nothing behind, the allowed ones get unique numbers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

const MESSAGE = 'Requisition cannot be created because Live Available Stock is zero.';
let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let adminToken = '';
let userToken = '';
let adminId = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const ids: Record<string, number> = {};

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200 && res.body?.data?.accessToken) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

const setStock = (code: string, qty: number) => query('UPDATE items SET live_stock_qty = $2 WHERE id = $1', [ids[code], qty]);
const create = (token: string, lines: Array<[string, number]>, submit = false) =>
  request(app).post('/api/v1/requisitions').set(auth(token)).send({
    submit, lines: lines.map(([code, qty]) => ({ itemId: ids[code], requestedQty: qty })),
  });
const reqCount = async () => Number((await query<{ n: string }>('SELECT count(*) AS n FROM requisition_headers'))[0]!.n);
const setRule = (enabled: boolean, reason = 'Test switch of the zero-stock rule') =>
  request(app).put('/api/v1/settings/inventory-controls/requisition-zero-stock').set(auth(adminToken)).send({ enabled, reason });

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
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  adminToken = await signIn('10221', ['Admin@12345']);
  const me = await request(app).get('/api/v1/auth/me').set(auth(adminToken));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(adminToken)).send({ currentPassword: 'Admin@12345', newPassword: 'Zolex@Test2026' });
    adminToken = await signIn('10221', ['Zolex@Test2026']);
  }
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  const uom = (await query<{ id: string }>("SELECT id FROM lookups WHERE category = 'UOM' AND deleted_at IS NULL ORDER BY id LIMIT 1"))[0]!.id;
  for (const code of ['ZS-POS', 'ZS-ZERO', 'ZS-NEG', 'ZS-HELD', 'ZS-PART', 'ZS-ONE']) {
    const [it] = await query<{ id: string }>(
      'INSERT INTO items (item_code, item_description, uom_id) VALUES ($1, $2, $3) RETURNING id', [code, `Zero stock test ${code}`, uom],
    );
    ids[code] = Number(it!.id);
  }
  await setStock('ZS-POS', 10);
  await setStock('ZS-ZERO', 0);
  await setStock('ZS-NEG', -2);
  await setStock('ZS-HELD', 5);   // fully held by an approved requisition below
  await setStock('ZS-PART', 5);   // 3 held: 2 available
  await setStock('ZS-ONE', 1);
  // An APPROVED requisition holding stock (written as approved: the rule checks only requisitions being raised).
  const [h] = await query<{ id: string }>(
    `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, employee_name, status)
     VALUES ('REQ-ZS-HELD', CURRENT_DATE, $1, 'Holder', 'APPROVED') RETURNING id`, [adminId],
  );
  for (const [n, code, qty] of [[1, 'ZS-HELD', 5], [2, 'ZS-PART', 3]] as const) {
    await query(
      `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, uom_id, requested_qty)
       VALUES ($1, $2, $3, $4, $4, $5, $6)`, [h!.id, n, ids[code], code, uom, qty],
    );
  }
  // A plain requester (EMPLOYEE role) who may raise requisitions but not change settings.
  const roles = await request(app).get('/api/v1/roles').set(auth(adminToken));
  const employeeRole = roles.body.data.find((r: Json) => r.code === 'EMPLOYEE').id;
  await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'T-ZS-USER', employeeName: 'Zero Stock Requester', designation: 'Operator',
    password: 'ZeroStock@Test2026', roleIds: [employeeRole], mustChangePassword: false,
  });
  userToken = await signIn('T-ZS-USER', ['ZeroStock@Test2026']);
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('Zero Live Stock restriction — ON by default', () => {
  it('is ON after migration and readable by any signed-in user', async () => {
    const res = await request(app).get('/api/v1/settings/requisition.restrict_zero_stock').set(auth(userToken));
    expect(res.status).toBe(200);
    expect(res.body.data.value).toBe(true);
  });

  it('allows an item with stock', async () => {
    const res = await create(userToken, [['ZS-POS', 3]]);
    expect(res.status).toBe(201);
  });

  it('refuses zero and negative stock with the required message', async () => {
    for (const code of ['ZS-ZERO', 'ZS-NEG']) {
      const before = await reqCount();
      const res = await create(userToken, [[code, 1]]);
      expect(res.status).toBe(422);
      expect(res.body.error.message).toContain(MESSAGE);
      expect(res.body.error.issues).toEqual([expect.objectContaining({ field: 'lines.0.itemId' })]);
      expect(res.body.error.issues[0].message).toContain(code);
      expect(await reqCount()).toBe(before);
    }
  });

  it('counts stock already held by approved requisitions (live 5, held 5 -> refused; held 3 -> allowed)', async () => {
    const held = await create(userToken, [['ZS-HELD', 1]]);
    expect(held.status).toBe(422);
    expect(held.body.error.issues[0].message).toMatch(/live stock 5, already held by approved requisitions 5, available 0/);
    const over = await create(userToken, [['ZS-PART', 4]]); // exceeds available (2) -> blocked by new cap rule
    expect(over.status).toBe(422);
    const part = await create(userToken, [['ZS-PART', 2]]); // within available (2) -> allowed
    expect(part.status).toBe(201);
  });

  it('in a multi-item requisition refuses only the zero-stock lines and writes nothing', async () => {
    const before = await reqCount();
    const res = await create(userToken, [['ZS-POS', 1], ['ZS-ZERO', 1], ['ZS-PART', 1], ['ZS-NEG', 1]], true);
    expect(res.status).toBe(422);
    expect(res.body.error.issues.map((i: Json) => i.field)).toEqual(['lines.1.itemId', 'lines.3.itemId']);
    expect(await reqCount()).toBe(before);
    const ok = await create(userToken, [['ZS-POS', 1], ['ZS-PART', 1]], true);
    expect(ok.status).toBe(201);
  });

  it('the form\'s availability endpoint reads the database now (a stock change shows at once)', async () => {
    const url = `/api/v1/requisitions/stock-availability?itemIds=${ids['ZS-POS']},${ids['ZS-ZERO']},${ids['ZS-HELD']}`;
    const a = await request(app).get(url).set(auth(userToken));
    expect(a.status).toBe(200);
    expect(a.headers['cache-control']).toBe('no-store');
    expect(a.body.data.ruleOn).toBe(true);
    const by = (r: Json, code: string) => r.body.data.items.find((x: Json) => x.itemCode === code);
    expect(by(a, 'ZS-ZERO')).toMatchObject({ availableQty: '0', blocked: true });
    expect(by(a, 'ZS-HELD')).toMatchObject({ liveStockQty: '5', allocatedQty: '5', availableQty: '0', blocked: true });
    expect(by(a, 'ZS-POS')).toMatchObject({ blocked: false });
    await setStock('ZS-ZERO', 4);
    const b = await request(app).get(url).set(auth(userToken));
    expect(by(b, 'ZS-ZERO')).toMatchObject({ liveStockQty: '4', availableQty: '4', blocked: false });
    await setStock('ZS-ZERO', 0);
  });
});

describe('edit and submit', () => {
  it('a draft saved while OFF is refused when submitted while ON, and goes through once OFF', async () => {
    expect((await setRule(false)).status).toBe(200);
    const draft = await create(userToken, [['ZS-ZERO', 2]]);
    expect(draft.status).toBe(201);
    expect((await setRule(true)).status).toBe(200);
    const id = draft.body.data.id;
    const refused = await request(app).post(`/api/v1/requisitions/${id}/submit`).set(auth(userToken)).send({});
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toContain(MESSAGE);
    const st = (await query<Json>('SELECT status FROM requisition_headers WHERE id = $1', [id]))[0]!;
    expect(st.status).toBe('DRAFT');
    expect((await setRule(false)).status).toBe(200);
    const ok = await request(app).post(`/api/v1/requisitions/${id}/submit`).set(auth(userToken)).send({});
    expect(ok.status).toBe(200);
    expect((await setRule(true)).status).toBe(200);
  });

  it('editing a draft to add a zero-stock line is refused, the draft is unchanged', async () => {
    const draft = await create(userToken, [['ZS-POS', 1]]);
    const id = draft.body.data.id;
    const res = await request(app).put(`/api/v1/requisitions/${id}`).set(auth(userToken)).send({
      lines: [{ itemId: ids['ZS-POS'], requestedQty: 1 }, { itemId: ids['ZS-NEG'], requestedQty: 1 }],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.issues.map((i: Json) => i.field)).toEqual(['lines.1.itemId']);
    const lines = await query<Json>('SELECT item_code FROM requisition_lines WHERE requisition_id = $1', [id]);
    expect(lines.map((l) => l.item_code)).toEqual(['ZS-POS']);
  });
});

describe('administrator control', () => {
  it('needs a reason, an administrator, and the dedicated control (the generic editor refuses it)', async () => {
    const noReason = await request(app).put('/api/v1/settings/inventory-controls/requisition-zero-stock').set(auth(adminToken)).send({ enabled: false });
    expect(noReason.status).toBe(422);
    const notAdmin = await request(app).put('/api/v1/settings/inventory-controls/requisition-zero-stock').set(auth(userToken))
      .send({ enabled: false, reason: 'I want to bypass it' });
    expect(notAdmin.status).toBe(403);
    const generic = await request(app).put('/api/v1/settings').set(auth(adminToken)).send({ 'requisition.restrict_zero_stock': false });
    expect(generic.status).toBe(422);
    const v = await query<Json>("SELECT value FROM app_settings WHERE key = 'requisition.restrict_zero_stock'");
    expect(v[0]!.value).toBe(true);
  });

  it('records who changed it, when and why; OFF allows zero-stock requisitions at once', async () => {
    const off = await setRule(false, 'Stock count in progress; store asked to allow requisitions');
    expect(off.status).toBe(200);
    expect(off.body.data).toMatchObject({ enabled: false, previous: true });
    const allowed = await create(userToken, [['ZS-ZERO', 1], ['ZS-NEG', 1]]);
    expect(allowed.status).toBe(201);
    const on = await setRule(true, 'Stock count finished');
    expect(on.status).toBe(200);
    expect((await create(userToken, [['ZS-ZERO', 1]])).status).toBe(422);
    const ctl = await request(app).get('/api/v1/settings/inventory-controls').set(auth(adminToken));
    expect(ctl.status).toBe(200);
    const h = ctl.body.data.requisitionZeroStock.history;
    expect(h[0]).toMatchObject({ enabled: true, reason: 'Stock count finished', employeeId: '10221' });
    expect(h[1]).toMatchObject({ enabled: false, reason: 'Stock count in progress; store asked to allow requisitions' });
    expect(new Date(h[0].at).getTime()).toBeGreaterThan(0);
    const audit = await query<Json>(
      "SELECT action, message, before_data, after_data FROM audit_logs WHERE entity = 'app_setting' AND entity_id = 'requisition.restrict_zero_stock' ORDER BY id DESC LIMIT 1",
    );
    expect(audit[0]).toMatchObject({ action: 'SETTING_CHANGE', before_data: { value: false }, after_data: { value: true, reason: 'Stock count finished' } });
    expect(audit[0]!.message).toMatch(/switched ON\. Reason: Stock count finished/);
    expect((await request(app).get('/api/v1/settings/inventory-controls').set(auth(userToken))).status).toBe(403);
  });
});

describe('no bypass', () => {
  it('the database refuses a zero-stock line written any other way, and a submit by status update — except a restore', async () => {
    const [h] = await query<{ id: string }>(
      `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, employee_name, status)
       VALUES ('REQ-ZS-SQL', CURRENT_DATE, $1, 'Script', 'DRAFT') RETURNING id`, [adminId],
    );
    await expect(query(
      `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, requested_qty)
       VALUES ($1, 1, $2, 'ZS-ZERO', 'x', 1)`, [h!.id, ids['ZS-ZERO']],
    )).rejects.toThrow(/Live Available Stock is zero/);
    // allowed while OFF, then a submit by status update is refused while ON
    await query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
    await query(
      `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, requested_qty)
       VALUES ($1, 1, $2, 'ZS-ZERO', 'x', 1)`, [h!.id, ids['ZS-ZERO']],
    );
    await query("UPDATE app_settings SET value = 'true'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
    await expect(query("UPDATE requisition_headers SET status = 'PENDING_APPROVAL' WHERE id = $1", [h!.id]))
      .rejects.toThrow(/Live Available Stock is zero/);
    // a restore is never blocked
    const { withTransaction } = await import('../db/index.js');
    await withTransaction(async (tx) => {
      await tx.query("SELECT set_config('zolex.history_restore', 'on', true)");
      await tx.query(
        `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, requested_qty)
         VALUES ($1, 2, $2, 'ZS-NEG', 'x', 1)`, [h!.id, ids['ZS-NEG']],
      );
    });
    const n = await query<Json>('SELECT count(*)::int AS n FROM requisition_lines WHERE requisition_id = $1', [h!.id]);
    expect(n[0]!.n).toBe(2);
  });

  it('existing requisitions are untouched: an approved one holding zero-stock items stays as it was', async () => {
    const held = await query<Json>("SELECT status FROM requisition_headers WHERE requisition_no = 'REQ-ZS-HELD'");
    expect(held[0]!.status).toBe('APPROVED');
    const list = await request(app).get('/api/v1/requisitions?pageSize=100').set(auth(adminToken));
    expect(list.status).toBe(200);
  });
});

describe('concurrent requisitions', () => {
  it('refused ones leave nothing behind; allowed ones are all created with unique numbers', async () => {
    await setStock('ZS-ONE', 1);
    const before = await reqCount();
    const results = await Promise.all([
      create(userToken, [['ZS-ONE', 1]], true),
      create(userToken, [['ZS-ZERO', 1]], true),
      create(userToken, [['ZS-ONE', 1]], true),
      create(userToken, [['ZS-NEG', 1], ['ZS-POS', 1]], true),
      create(userToken, [['ZS-POS', 2]], true),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 422, 422, 422, 201]);
    expect(await reqCount()).toBe(before + 2);
    const nos = results.filter((r) => r.status === 201).map((r) => r.body.data.requisitionNo ?? r.body.data.requisition_no);
    expect(new Set(nos).size).toBe(2);
  });
});
