/**
 * Who sees an item's purchase rates and values (GET /items/:id and /items/:id/profile).
 *
 * Item Master is open to every item.view holder — the Viewer and Employee roles the User Master
 * sync gives all staff included — and those roles must not see purchase orders with their rates
 * and amounts (auth/permissions.ts, VIEWER). So the item's purchase value, its average, range and
 * history of rates, what was bought from each supplier and its last purchase rate go only to those
 * who may read purchase orders (po.view) or analyse (dashboard.analyze). Everyone else still sees
 * the item and its quantities.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: Express;
let closeDb: () => Promise<void>;
let adminToken = '';
let roles: { id: number; code: string }[] = [];
let permissions: { id: number; code: string }[] = [];
let itemId = 0;
const tokens: Record<string, string> = {};

const PASSWORD = 'Secur@Test2026';
const RUN = crypto.randomBytes(3).toString('hex').toUpperCase();
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const num = (v: unknown) => Number(v ?? 0);
const PURCHASE_FIGURES = ['total_value', 'avg_rate', 'min_rate', 'max_rate'];

async function signIn(employeeId: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
  expect(res.status).toBe(200);
  return res.body.data.accessToken as string;
}

/** A user holding exactly the given role (a built-in one by its code, or a new one with these rights). */
async function userWith(tag: string, role: { code: string } | { permissionCodes: string[] }): Promise<string> {
  let roleId: number;
  if ('code' in role) {
    roleId = roles.find((r) => r.code === role.code)!.id;
  } else {
    const made = await request(app).post(api('/roles')).set(auth(adminToken)).send({
      code: `T_ITEMVIS_${tag}_${RUN}`, name: `Item visibility ${tag} ${RUN}`,
      permissionIds: role.permissionCodes.map((c) => permissions.find((p) => p.code === c)!.id),
    });
    expect(made.status).toBe(201);
    roleId = made.body.data.id as number;
  }
  const employeeId = `TIV${tag}${RUN}`.slice(0, 20);
  const user = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `Item visibility ${tag}`, designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: [roleId],
  });
  expect(user.status).toBe(201);
  return signIn(employeeId);
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  // This suite keeps the database an earlier suite left: the URS rule for new items (migration 148) is
  // switched on by the URS suites, and is off unless a suite switches it on itself.
  await (await import('../db/index.js')).query("DELETE FROM app_settings WHERE key = 'urs.required_for_new_items'");
  app = createApp();
  adminToken = await signIn('10221', 'Admin@12345');
  roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data;
  permissions = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((g: { permissions: { id: number; code: string }[] }) => g.permissions);

  // One item bought twice from one supplier: 10 at 100, then 5 at 120.
  const options = await request(app).get(api('/lookups/options')).set(auth(adminToken));
  const uomId = options.body.data.UOM[0].id as number;
  const poTypeId = await typeLookup('PO_TYPE', `IV-${RUN}`, `Item visibility ${RUN}`);
  const supplier = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: `Item Visibility Supplier ${RUN}`, city: 'Pune', state: 'Maharashtra' });
  expect(supplier.status).toBe(201);
  const item = await request(app).post(api('/items')).set(auth(adminToken))
    .send({ itemCode: `IV-${RUN}`, itemDescription: `Item visibility ${RUN}`, uomId, standardRate: '90' });
  expect(item.status).toBe(201);
  itemId = item.body.data.id as number;
  for (const [poQty, rate] of [['10', '100'], ['5', '120']]) {
    const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: supplier.body.data.id, poTypeId, issue: true,
      lines: [{ itemId, poQty, rate, discountPct: '0', sources: [] }],
    });
    expect(po.status).toBe(201);
  }

  tokens.viewer = await userWith('VIEWER', { code: 'VIEWER' });
  tokens.employee = await userWith('EMPLOYEE', { code: 'EMPLOYEE' });
  tokens.store = await userWith('STORE', { code: 'STORE_USER' });
  tokens.analyst = await userWith('ANALYST', { permissionCodes: ['item.view', 'dashboard.view', 'dashboard.analyze'] });
  tokens.admin = adminToken;
}, 180_000);

afterAll(async () => { await closeDb?.(); });

describe('an item\'s purchase rates and values', () => {
  it('the Viewer and Employee roles see the item and its quantities, but no purchase value, rate, rate history or supplier value', async () => {
    for (const who of ['viewer', 'employee']) {
      const res = await request(app).get(api(`/items/${itemId}`)).set(auth(tokens[who]!));
      expect(res.status, who).toBe(200);
      const d = res.body.data as Json;
      expect(d.item_code, who).toBe(`IV-${RUN}`);
      expect(num(d.summary.total_ordered_qty), who).toBe(15);
      expect(num(d.summary.pending_qty), who).toBe(15);
      // Left out, not 0: a 0 would read as "bought for nothing".
      for (const figure of PURCHASE_FIGURES) expect(d.summary, `${who}: ${figure}`).not.toHaveProperty(figure);
      expect(d.rateHistory, who).toEqual([]);
      expect(d.suppliers, who).toEqual([]);
      expect(JSON.stringify(d), who).not.toContain(`Item Visibility Supplier ${RUN}`);

      const profile = await request(app).get(api(`/items/${itemId}/profile`)).set(auth(tokens[who]!));
      expect(profile.status, who).toBe(200);
      const live = profile.body.data.live as Json;
      expect(num(live.pendingGrnQty), who).toBe(15);
      expect(live, who).not.toHaveProperty('lastPurchaseRate');
      expect(live, who).not.toHaveProperty('lastPurchaseDate');
    }
  });

  it('a purchase-order reader, an analyst without purchase orders and an administrator see them, with the right figures', async () => {
    for (const who of ['store', 'analyst', 'admin']) {
      const res = await request(app).get(api(`/items/${itemId}`)).set(auth(tokens[who]!));
      expect(res.status, who).toBe(200);
      const d = res.body.data as Json;
      expect(num(d.summary.total_ordered_qty), who).toBe(15);
      expect(num(d.summary.total_value), who).toBe(1600);
      expect(num(d.summary.avg_rate), who).toBe(110);
      expect([num(d.summary.min_rate), num(d.summary.max_rate)], who).toEqual([100, 120]);
      // Newest first: the trend and the "Recent purchase rates" table.
      expect(d.rateHistory.map((r: Json) => num(r.final_rate)), who).toEqual([120, 100]);
      expect(d.rateHistory[0].supplier_name, who).toBe(`Item Visibility Supplier ${RUN}`);
      expect(d.suppliers, who).toHaveLength(1);
      expect([num(d.suppliers[0].total_qty), num(d.suppliers[0].total_value)], who).toEqual([15, 1600]);

      const profile = await request(app).get(api(`/items/${itemId}/profile`)).set(auth(tokens[who]!));
      expect(num(profile.body.data.live.lastPurchaseRate), who).toBe(120);
      expect(profile.body.data.live.lastPurchaseDate, who).toBeTruthy();
    }
  });
});
