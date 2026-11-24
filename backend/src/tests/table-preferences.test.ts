/**
 * Table layouts saved per signed-in user (Release 2, WP-COLS, migration 051).
 *
 *   GET    /api/v1/me/table-preferences
 *   PUT    /api/v1/me/table-preferences/:tableKey
 *   DELETE /api/v1/me/table-preferences/:tableKey
 *
 * "Column preferences persist after refresh": a layout saved by PUT comes back identically from
 * GET (what the browser reads after a reload); another user never sees or overwrites it; a bad
 * key or body is refused (422) with nothing stored; no session is 401; DELETE resets the table to
 * its default layout. The table is classified for backups and cascades away with its user.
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
let otherToken = '';
let adminId = 0;
let otherId = 0;

const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

const PO_LAYOUT = {
  v: 1,
  order: ['po_no', 'po_date', 'supplier', 'status', 'amount'],
  hidden: ['po_date'],
  widths: { po_no: 140, supplier: 260 },
  density: 'comfortable',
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
  app = createApp();
  adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken as string;
  adminId = Number((await query<{ id: number }>('SELECT id FROM users WHERE employee_id = $1', ['10221']))[0]!.id);

  const roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data as { id: number; code: string }[];
  const other = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'TTPREF2', employeeName: 'Layout second user', designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: [roles.find((r) => r.code === 'VIEWER')!.id],
  });
  expect(other.status, JSON.stringify(other.body)).toBe(201);
  otherId = Number(other.body.data.id);
  otherToken = (await request(app).post(api('/auth/login')).send({ employeeId: 'TTPREF2', password: PASSWORD })).body.data.accessToken as string;
}, 240_000);

afterAll(async () => { await closeDb?.(); });

const getAll = async (token: string): Promise<Json> => {
  const res = await request(app).get(api('/me/table-preferences')).set(auth(token));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as Json;
};

describe('table preferences: Column preferences persist after refresh', () => {
  it('a saved layout comes back identically on the next read (a reload)', async () => {
    expect(await getAll(adminToken)).toEqual({});
    const put = await request(app).put(api('/me/table-preferences/purchase-orders')).set(auth(adminToken)).send(PO_LAYOUT);
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data.tableKey).toBe('purchase-orders');
    expect(put.body.data.prefs).toEqual(PO_LAYOUT);

    const all = await getAll(adminToken);
    expect(Object.keys(all)).toEqual(['purchase-orders']);
    expect(all['purchase-orders'].prefs).toEqual(PO_LAYOUT);
    expect(Number.isNaN(Date.parse(all['purchase-orders'].updatedAt))).toBe(false);
  });

  it('a second save replaces the layout (upsert, one row per user and table)', async () => {
    const next = { ...PO_LAYOUT, hidden: [], density: undefined, widths: { po_no: 120 } };
    const put = await request(app).put(api('/me/table-preferences/purchase-orders')).set(auth(adminToken)).send(next);
    expect(put.status).toBe(200);
    const { density: _d, ...expected } = next;
    expect((await getAll(adminToken))['purchase-orders'].prefs).toEqual(expected);
    const rows = await query('SELECT * FROM user_table_preferences WHERE user_id = $1', [adminId]);
    expect(rows).toHaveLength(1);
    // Put the first layout back for the isolation tests.
    await request(app).put(api('/me/table-preferences/purchase-orders')).set(auth(adminToken)).send(PO_LAYOUT);
  });

  it('several tables are kept side by side, line tables included', async () => {
    const lines = { v: 1, order: ['index', 'item', 'received_qty', 'remarks'], hidden: ['remarks'], widths: {} };
    expect((await request(app).put(api('/me/table-preferences/lines.grn')).set(auth(adminToken)).send(lines)).status).toBe(200);
    const all = await getAll(adminToken);
    expect(Object.keys(all).sort()).toEqual(['lines.grn', 'purchase-orders']);
    expect(all['lines.grn'].prefs).toEqual(lines);
  });
});

describe('table preferences: each user has their own', () => {
  it("another user sees none of the first user's layouts", async () => {
    expect(await getAll(otherToken)).toEqual({});
  });

  it("another user's save leaves the first user's layout as it was", async () => {
    const mine = { v: 1, order: ['status', 'po_no'], hidden: [], widths: {} };
    const put = await request(app).put(api('/me/table-preferences/purchase-orders')).set(auth(otherToken)).send(mine);
    expect(put.status).toBe(200);
    expect((await getAll(otherToken))['purchase-orders'].prefs).toEqual(mine);
    expect((await getAll(adminToken))['purchase-orders'].prefs).toEqual(PO_LAYOUT);
    const owners = await query<{ user_id: string }>(
      "SELECT user_id FROM user_table_preferences WHERE table_key = 'purchase-orders' ORDER BY user_id",
    );
    expect(owners.map((o) => Number(o.user_id)).sort((a, b) => a - b)).toEqual([adminId, otherId].sort((a, b) => a - b));
  });

  it("a reset by one user deletes only their own row", async () => {
    const del = await request(app).delete(api('/me/table-preferences/purchase-orders')).set(auth(otherToken));
    expect(del.status).toBe(204);
    expect(await getAll(otherToken)).toEqual({});
    expect((await getAll(adminToken))['purchase-orders'].prefs).toEqual(PO_LAYOUT);
  });
});

describe('table preferences: reset', () => {
  it('DELETE returns the table to its default layout (no saved row), and is repeatable', async () => {
    const del = await request(app).delete(api('/me/table-preferences/lines.grn')).set(auth(adminToken));
    expect(del.status).toBe(204);
    expect(Object.keys(await getAll(adminToken))).toEqual(['purchase-orders']);
    const again = await request(app).delete(api('/me/table-preferences/lines.grn')).set(auth(adminToken));
    expect(again.status).toBe(204);
  });
});

describe('table preferences: refusals', () => {
  const before = async () => query('SELECT user_id, table_key, prefs FROM user_table_preferences ORDER BY user_id, table_key');

  it.each([
    ['an unknown field', { ...PO_LAYOUT, colour: 'red' }],
    ['a wrong version', { ...PO_LAYOUT, v: 2 }],
    ['a width below 40 px', { ...PO_LAYOUT, widths: { po_no: 12 } }],
    ['a width above 800 px', { ...PO_LAYOUT, widths: { po_no: 2000 } }],
    ['a fractional width', { ...PO_LAYOUT, widths: { po_no: 120.5 } }],
    ['a column key with spaces', { ...PO_LAYOUT, order: ['po no'] }],
    ['an unknown density', { ...PO_LAYOUT, density: 'huge' }],
    ['more than 100 columns', { ...PO_LAYOUT, order: Array.from({ length: 101 }, (_, i) => `c${i}`) }],
    ['a missing order', { v: 1, hidden: [], widths: {} }],
    ['a body that is not an object', ['po_no']],
  ])('refuses %s with 422 and stores nothing', async (_label, body) => {
    const rows = await before();
    const res = await request(app).put(api('/me/table-preferences/purchase-orders')).set(auth(adminToken)).send(body as object);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(await before()).toEqual(rows);
  });

  it('refuses a layout larger than 16 KB with 422', async () => {
    const long = (p: string, i: number) => `${p}${String(i).padStart(3, '0')}`.padEnd(60, 'x');
    const body = {
      v: 1,
      order: Array.from({ length: 100 }, (_, i) => long('o', i)),
      hidden: Array.from({ length: 100 }, (_, i) => long('h', i)),
      widths: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [long('w', i), 800])),
    };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(16_384);
    const res = await request(app).put(api('/me/table-preferences/big')).set(auth(adminToken)).send(body);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.message).toMatch(/too large/);
    expect(await query("SELECT 1 FROM user_table_preferences WHERE table_key = 'big'")).toHaveLength(0);
  });

  it.each([
    ['upper case', 'Purchase-Orders'],
    ['a space', 'po%20list'],
    ['a leading dot', '.hidden'],
    ['81 characters', 'a'.repeat(81)],
  ])('refuses a table key with %s (422)', async (_label, key) => {
    const put = await request(app).put(api(`/me/table-preferences/${key}`)).set(auth(adminToken)).send(PO_LAYOUT);
    expect(put.status, JSON.stringify(put.body)).toBe(422);
    const del = await request(app).delete(api(`/me/table-preferences/${key}`)).set(auth(adminToken));
    expect(del.status).toBe(422);
  });

  it('answers 401 without a session, for every verb', async () => {
    expect((await request(app).get(api('/me/table-preferences'))).status).toBe(401);
    expect((await request(app).put(api('/me/table-preferences/purchase-orders')).send(PO_LAYOUT)).status).toBe(401);
    expect((await request(app).delete(api('/me/table-preferences/purchase-orders'))).status).toBe(401);
    expect((await request(app).get(api('/me/table-preferences')).set(auth('not-a-token'))).status).toBe(401);
  });
});

describe('table preferences: schema', () => {
  it('the database itself refuses a bad table key or a non-object document', async () => {
    await expect(query(
      "INSERT INTO user_table_preferences (user_id, table_key, prefs) VALUES ($1, 'BAD KEY', '{}'::jsonb)", [adminId],
    )).rejects.toThrow();
    await expect(query(
      "INSERT INTO user_table_preferences (user_id, table_key, prefs) VALUES ($1, 'ok', '[1]'::jsonb)", [adminId],
    )).rejects.toThrow();
  });

  it('is classified as not backed up, with its reason', async () => {
    const { BACKUP_TABLES, NOT_BACKED_UP } = await import('../db/restore.js');
    expect((BACKUP_TABLES as readonly string[]).includes('user_table_preferences')).toBe(false);
    expect(NOT_BACKED_UP.user_table_preferences).toMatch(/table layouts/);
  });

  it("a user's layouts go with the user (ON DELETE CASCADE)", async () => {
    await request(app).put(api('/me/table-preferences/items')).set(auth(otherToken)).send({ v: 1, order: [], hidden: [], widths: {} });
    expect(await query('SELECT 1 FROM user_table_preferences WHERE user_id = $1', [otherId])).toHaveLength(1);
    // Sessions and audit rows reference the user too; remove the user the way a restore does.
    await query('DELETE FROM user_sessions WHERE user_id = $1', [otherId]);
    await query('DELETE FROM user_roles WHERE user_id = $1', [otherId]);
    await query('UPDATE audit_logs SET actor_user_id = NULL WHERE actor_user_id = $1', [otherId]).catch(() => undefined);
    await query('DELETE FROM users WHERE id = $1', [otherId]);
    expect(await query('SELECT 1 FROM user_table_preferences WHERE user_id = $1', [otherId])).toHaveLength(0);
  });
});
