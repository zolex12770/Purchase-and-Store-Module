/**
 * Owner directive 8-Dec-2026 (migration 150): the admins' exchange rates (Settings > Exchange Rates), the
 * order currency of a purchase order with the rate it keeps from its creation, the supplier's currency and
 * two contact persons, and the optional Vendor 1 / Vendor 2 / Final Vendor of each PO line.
 *
 *  - a rate is set, changed and removed only with the settings right (system.admin), each change recorded
 *    in currency_rate_history and the audit trail;
 *  - a foreign-currency PO keeps the rate of its creation: a later change applies to later POs only, a
 *    missing rate refuses the PO (field currencyCode), and an edit or amendment keeps currency and rate;
 *  - money stays INR: the PO's lines and totals are the INR figures, whatever its currency;
 *  - the supplier's currency is an ISO 4217 code (an older value sent back unchanged is kept), and its two
 *    contact persons go in and come out of the API;
 *  - the line vendors are optional, checked, kept when not sent, and the Ready-for-PO list offers the
 *    indent line's URS suppliers for them.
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
let q: Q;

let adminToken = '';
let buyerToken = '';
let uomId = 0;
let itemId = 0;
let itemId2 = 0;
let indentTypeId = 0;
let departmentId = 0;
let costCentreId = 0;
let inrSupplierId = 0;
let usdSupplierId = 0;
let vendorA = 0;
let vendorB = 0;
let vendorC = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const fieldsOf = (body: { error?: { issues?: { field: string }[] } }) => (body.error?.issues ?? []).map((i) => i.field);
const messageOf = (body: { error?: { issues?: { field: string; message: string }[] } }, field: string) =>
  (body.error?.issues ?? []).find((i) => i.field === field)?.message;

const poBody = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  deliveryDate: '2099-12-31', supplierId: inrSupplierId, ...extra,
  lines: lines.map((l) => ({ itemId, poQty: '10', rate: '190', discountPct: '0', gstPct: '18', sources: [], ...l })),
});

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

async function signInAndRotate(employeeId: string, initial: string, next: string): Promise<string> {
  let token = await signIn(employeeId, [initial, next]);
  const me = await request(app).get(api('/auth/me')).set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post(api('/auth/change-password')).set(auth(token)).send({ currentPassword: initial, newPassword: next });
    token = await signIn(employeeId, [next]);
  }
  return token;
}

async function supplier(body: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30', ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as Record<string, any>;
}

const setRate = (code: string, rateToInr: unknown, token = adminToken) =>
  request(app).put(api(`/admin/currency-rates/${code}`)).set(auth(token)).send({ rateToInr });

async function poRow(id: number) {
  const [row] = await q<{ currency_code: string; exchange_rate: string | null; exchange_rate_at: string | null; updated_at: string }>(
    'SELECT currency_code, exchange_rate, exchange_rate_at, updated_at FROM purchase_order_headers WHERE id = $1', [id],
  );
  return row!;
}

async function getPo(id: number) {
  const res = await request(app).get(api(`/purchase-orders/${id}`)).set(auth(adminToken));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as Record<string, any> & { lines: Record<string, any>[] };
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  const db = await import('../db/index.js');
  q = db.query as Q;

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();

  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');
  uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as number;
  };
  indentTypeId = await typeLookup('INDENT_TYPE', 'CUR-IT', 'Cur Regular');
  departmentId = await mk('DEPARTMENT', 'CUR-D', 'Cur Dept');
  costCentreId = await mk('COST_CENTRE', 'CUR-CC', 'Cur Cost Centre');
  for (const [code, set] of [['CUR-ITEM-1', (v: number) => { itemId = v; }], ['CUR-ITEM-2', (v: number) => { itemId2 = v; }]] as const) {
    const r = await request(app).post(api('/items')).set(auth(adminToken))
      .send({ itemCode: code, itemDescription: `Item ${code}`, uomId, standardRate: '10' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    set(r.body.data.id as number);
  }

  inrSupplierId = (await supplier({ supplierName: 'Cur INR Supplier' })).id;
  usdSupplierId = (await supplier({ supplierName: 'Cur USD Supplier', currencyCode: 'USD' })).id;
  vendorA = (await supplier({ supplierName: 'Cur Vendor A' })).id;
  vendorB = (await supplier({ supplierName: 'Cur Vendor B' })).id;
  vendorC = (await supplier({ supplierName: 'Cur Vendor C' })).id;

  // A buyer: creates and edits purchase orders, holds no settings right.
  const roles = await request(app).get(api('/roles')).set(auth(adminToken));
  const roleId = roles.body.data.find((r: { code: string }) => r.code === 'PURCHASE_USER').id;
  const user = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'T-CUR-BUY', employeeName: 'Cur Buyer', designation: 'Buyer', password: 'Buyer@Test2026',
    roleIds: [roleId], mustChangePassword: false,
  });
  expect(user.status, JSON.stringify(user.body)).toBe(201);
  buyerToken = await signIn('T-CUR-BUY', ['Buyer@Test2026']);
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

/* ── 1. Admin exchange rates ───────────────────────────────────────────────── */

describe('exchange rates (Settings > Exchange Rates)', () => {
  it('only the settings right sets or removes a rate; everyone signed in reads them', async () => {
    const put = await setRate('USD', '95', buyerToken);
    expect(put.status).toBe(403);
    const del = await request(app).delete(api('/admin/currency-rates/USD')).set(auth(buyerToken));
    expect(del.status).toBe(403);
    expect(await q('SELECT 1 FROM currency_rates')).toHaveLength(0);

    const read = await request(app).get(api('/admin/currency-rates')).set(auth(buyerToken));
    expect(read.status).toBe(200);
    expect(read.body.data).toMatchObject({ rates: [], history: [], canEdit: false });
    const adminRead = await request(app).get(api('/admin/currency-rates')).set(auth(adminToken));
    expect(adminRead.body.data.canEdit).toBe(true);
  });

  it('checks the currency and the rate', async () => {
    for (const [code, rate, field] of [
      ['INR', '1', 'currencyCode'], ['XYZ', '95', 'currencyCode'], ['USD', '0', 'rateToInr'], ['USD', '-5', 'rateToInr'],
      ['USD', '95.1234567', 'rateToInr'], ['USD', 'abc', 'rateToInr'], ['USD', '', 'rateToInr'],
    ] as const) {
      const res = await setRate(code, rate);
      expect(res.status, `${code} ${rate}: ${JSON.stringify(res.body)}`).toBe(422);
      expect(fieldsOf(res.body)).toContain(field);
    }
    expect(messageOf((await setRate('USD', '95.1234567')).body, 'rateToInr')).toMatch(/at most 6 decimals/);
    expect(await q('SELECT 1 FROM currency_rates')).toHaveLength(0);
  });

  it('records every change in the rate history and the audit trail', async () => {
    const set = await setRate('usd', 95);
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.data).toMatchObject({ currencyCode: 'USD' });
    expect(Number(set.body.data.rateToInr)).toBe(95);
    expect(set.body.meta.message).toContain('1 USD = Rs 95.00');
    expect(set.body.meta.message).toMatch(/created from now on/);

    // The same rate again changes nothing and records nothing.
    const again = await setRate('USD', '95.000');
    expect(again.status).toBe(200);
    expect(again.body.meta.changed).toBe(false);

    expect((await setRate('EUR', '100.25')).status).toBe(200);
    const hist = await q<{ currency_code: string; old_rate: string | null; new_rate: string | null; changed_by: string }>(
      'SELECT currency_code, old_rate, new_rate, changed_by FROM currency_rate_history ORDER BY id',
    );
    expect(hist.map((h) => [h.currency_code, h.old_rate == null ? null : Number(h.old_rate), Number(h.new_rate)]))
      .toEqual([['USD', null, 95], ['EUR', null, 100.25]]);
    const audit = await q<{ action: string; entity_id: string; message: string }>(
      "SELECT action, entity_id, message FROM audit_logs WHERE entity = 'currency_rate' ORDER BY id",
    );
    expect(audit.map((a) => [a.action, a.entity_id])).toEqual([['SETTING_CHANGE', 'USD'], ['SETTING_CHANGE', 'EUR']]);
    expect(audit[1]!.message).toContain('1 EUR = Rs 100.25');

    const list = await request(app).get(api('/admin/currency-rates')).set(auth(adminToken));
    expect(list.body.data.rates.map((r: { currencyCode: string; rateToInr: string; updatedByName: string | null }) =>
      [r.currencyCode, Number(r.rateToInr), r.updatedByName != null])).toEqual([['EUR', 100.25, true], ['USD', 95, true]]);
    expect(list.body.data.history).toHaveLength(2);

    // Removing a rate is recorded too (new rate NULL), and removing it again is a 404.
    expect((await request(app).delete(api('/admin/currency-rates/EUR')).set(auth(adminToken))).status).toBe(200);
    expect((await request(app).delete(api('/admin/currency-rates/EUR')).set(auth(adminToken))).status).toBe(404);
    const [removed] = await q<{ old_rate: string; new_rate: string | null }>(
      "SELECT old_rate, new_rate FROM currency_rate_history WHERE currency_code = 'EUR' ORDER BY id DESC LIMIT 1",
    );
    expect(Number(removed!.old_rate)).toBe(100.25);
    expect(removed!.new_rate).toBeNull();
  });
});

/* ── 2. The PO's currency and its rate snapshot ────────────────────────────── */

describe('purchase order currency and exchange-rate snapshot', () => {
  let usdPoId = 0;

  it('keeps the rate of its creation on a foreign-currency PO; an INR PO has none; money stays INR', async () => {
    const usd = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{}], { currencyCode: 'USD', remarks: 'cur-usd-1' }));
    expect(usd.status, JSON.stringify(usd.body)).toBe(201);
    usdPoId = usd.body.data.id as number;
    const row = await poRow(usdPoId);
    expect(row.currency_code).toBe('USD');
    expect(Number(row.exchange_rate)).toBe(95);
    expect(row.exchange_rate_at).not.toBeNull();

    const doc = await getPo(usdPoId);
    expect(doc.currencyCode).toBe('USD');
    expect(Number(doc.exchangeRate)).toBe(95);
    expect(doc.exchangeRateAt).not.toBeNull();
    // The line and totals are the INR figures (10 x Rs 190), never converted.
    expect(Number(doc.lines[0]!.rate)).toBe(190);
    expect(Number(doc.lines[0]!.amount)).toBe(1900);
    expect(Number(doc.total_amount)).toBe(1900);

    const inr = await request(app).post(api('/purchase-orders')).set(auth(buyerToken)).send(poBody([{}], { remarks: 'cur-inr-1' }));
    expect(inr.status, JSON.stringify(inr.body)).toBe(201);
    const inrRow = await poRow(inr.body.data.id as number);
    expect(inrRow.currency_code).toBe('INR');
    expect(inrRow.exchange_rate).toBeNull();
    expect(inrRow.exchange_rate_at).toBeNull();

    // The list carries the currency and the rate.
    const list = await request(app).get(api('/purchase-orders')).query({ pageSize: 100 }).set(auth(adminToken));
    expect(list.status).toBe(200);
    const listed = (list.body.data as Record<string, unknown>[]).find((r) => Number(r.id) === usdPoId);
    expect(listed, 'the USD order is on the list').toBeDefined();
    expect(listed!.currency_code).toBe('USD');
    expect(Number(listed!.exchange_rate)).toBe(95);
  });

  it("takes the supplier's currency when the form sends none", async () => {
    const res = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{}], { supplierId: usdSupplierId, remarks: 'cur-usd-supplier' }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const row = await poRow(res.body.data.id as number);
    expect(row.currency_code).toBe('USD');
    expect(Number(row.exchange_rate)).toBe(95);
    // INR may still be chosen for that supplier: no rate then.
    const inr = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{}], { supplierId: usdSupplierId, currencyCode: 'INR', remarks: 'cur-usd-supplier-inr' }));
    expect(inr.status, JSON.stringify(inr.body)).toBe(201);
    expect((await poRow(inr.body.data.id as number)).exchange_rate).toBeNull();
  });

  it('refuses a currency without a rate, with the plain message on currencyCode, and saves nothing', async () => {
    const before = await q<{ n: string }>('SELECT count(*) AS n FROM purchase_order_headers');
    const res = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{}], { currencyCode: 'EUR', remarks: 'cur-eur' }));
    expect(res.status).toBe(422);
    expect(messageOf(res.body, 'currencyCode')).toBe(
      'No exchange rate is set for EUR. An admin must set it in Settings > Exchange Rates before a EUR purchase order can be created.',
    );
    const bad = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{}], { currencyCode: 'XYZ', remarks: 'cur-xyz' }));
    expect(bad.status).toBe(422);
    expect(fieldsOf(bad.body)).toContain('currencyCode');
    const after = await q<{ n: string }>('SELECT count(*) AS n FROM purchase_order_headers');
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it('a later rate change leaves the existing PO as it was and applies to the next PO', async () => {
    expect((await setRate('USD', '96.5')).status).toBe(200);
    expect(Number((await poRow(usdPoId)).exchange_rate)).toBe(95);
    const next = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{}], { currencyCode: 'USD', remarks: 'cur-usd-2' }));
    expect(next.status, JSON.stringify(next.body)).toBe(201);
    expect(Number((await poRow(next.body.data.id as number)).exchange_rate)).toBe(96.5);

    // Removing the rate leaves both POs as they are, and a new USD PO needs a rate again.
    expect((await request(app).delete(api('/admin/currency-rates/USD')).set(auth(adminToken))).status).toBe(200);
    expect(Number((await poRow(usdPoId)).exchange_rate)).toBe(95);
    expect(Number((await poRow(next.body.data.id as number)).exchange_rate)).toBe(96.5);
    const refused = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{}], { currencyCode: 'USD', remarks: 'cur-usd-3' }));
    expect(refused.status).toBe(422);
    expect(fieldsOf(refused.body)).toContain('currencyCode');
    expect((await setRate('USD', '97')).status).toBe(200);
  });

  it('an edit keeps the currency and rate; another currency or a supplier of another currency is refused', async () => {
    const edit = await request(app).put(api(`/purchase-orders/${usdPoId}`)).set(auth(buyerToken))
      .send(poBody([{ id: (await getPo(usdPoId)).lines[0]!.po_line_id, poQty: '12' }], { remarks: 'cur-usd-1' }));
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    let row = await poRow(usdPoId);
    expect(row.currency_code).toBe('USD');
    expect(Number(row.exchange_rate)).toBe(95);

    // The same currency sent back (any letter case) is accepted.
    const lineId = (await getPo(usdPoId)).lines[0]!.po_line_id;
    const same = await request(app).put(api(`/purchase-orders/${usdPoId}`)).set(auth(buyerToken))
      .send(poBody([{ id: lineId, poQty: '12' }], { currencyCode: 'usd', remarks: 'cur-usd-1' }));
    expect(same.status, JSON.stringify(same.body)).toBe(200);

    const other = await request(app).put(api(`/purchase-orders/${usdPoId}`)).set(auth(buyerToken))
      .send(poBody([{ id: lineId, poQty: '12' }], { currencyCode: 'EUR', remarks: 'cur-usd-1' }));
    expect(other.status).toBe(422);
    expect(messageOf(other.body, 'currencyCode')).toMatch(/is in USD \(1 USD = Rs 95\.00, fixed when it was created\): its currency cannot change/);

    // The order's supplier is the INR supplier; the USD supplier is accepted (same currency), an INR one is not.
    const toUsdSupplier = await request(app).put(api(`/purchase-orders/${usdPoId}`)).set(auth(buyerToken))
      .send(poBody([{ id: lineId, poQty: '12' }], { supplierId: usdSupplierId, remarks: 'cur-usd-1' }));
    expect(toUsdSupplier.status, JSON.stringify(toUsdSupplier.body)).toBe(200);
    const toInrSupplier = await request(app).put(api(`/purchase-orders/${usdPoId}`)).set(auth(buyerToken))
      .send(poBody([{ id: lineId, poQty: '12' }], { supplierId: vendorA, remarks: 'cur-usd-1' }));
    expect(toInrSupplier.status).toBe(422);
    expect(fieldsOf(toInrSupplier.body)).toContain('supplierId');
    row = await poRow(usdPoId);
    expect(Number(row.exchange_rate)).toBe(95);

    // The database itself keeps the snapshot.
    await expect(q('UPDATE purchase_order_headers SET exchange_rate = 1 WHERE id = $1', [usdPoId])).rejects.toThrow(/keeps its currency/);
    await expect(q("UPDATE purchase_order_headers SET currency_code = 'EUR' WHERE id = $1", [usdPoId])).rejects.toThrow(/keeps its currency/);
  });

  it('an amendment of the issued order keeps the snapshot too', async () => {
    const issued = await request(app).post(api('/purchase-orders')).set(auth(adminToken))
      .send(poBody([{}], { currencyCode: 'USD', issue: true, remarks: 'cur-usd-issued' }));
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const id = issued.body.data.id as number;
    expect(Number((await poRow(id)).exchange_rate)).toBe(97);
    expect((await setRate('USD', '99')).status).toBe(200);
    const lineId = (await getPo(id)).lines[0]!.po_line_id;
    const amended = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(adminToken))
      .send(poBody([{ id: lineId, poQty: '15' }], { amendReason: 'Quantity raised by the user department', remarks: 'cur-usd-issued' }));
    expect(amended.status, JSON.stringify(amended.body)).toBe(200);
    const row = await poRow(id);
    expect(row.currency_code).toBe('USD');
    expect(Number(row.exchange_rate)).toBe(97);
  });
});

/* ── 3. Supplier currency and contact persons ──────────────────────────────── */

describe('supplier currency and contact persons', () => {
  it('saves and returns both contact persons and an ISO currency', async () => {
    const created = await supplier({
      supplierName: 'Cur Contacts Supplier', currencyCode: 'eur', contactPerson: 'Anita Rao',
      contactPersonDesignation: 'Sales Manager', contactPersonMobile: '+91 98765-43210', contactPersonEmail: 'anita@example.com',
      contactPerson2: 'Ravi Kumar', contactPerson2Designation: 'Accounts', contactPerson2Mobile: '020 2345 6789', contactPerson2Email: 'ravi@example.com',
    });
    expect(created.currency_code).toBe('EUR');
    expect(created).toMatchObject({
      currencyCode: 'EUR', contactPerson: 'Anita Rao', contactPersonDesignation: 'Sales Manager',
      contactPersonMobile: '+91 98765-43210', contactPersonEmail: 'anita@example.com',
      contactPerson2: 'Ravi Kumar', contactPerson2Designation: 'Accounts', contactPerson2Mobile: '020 2345 6789',
      contactPerson2Email: 'ravi@example.com',
    });
    const id = created.id as number;

    const detail = await request(app).get(api(`/suppliers/${id}`)).set(auth(adminToken));
    expect(detail.body.data).toMatchObject({ contactPerson2: 'Ravi Kumar', contact_person2_email: 'ravi@example.com' });
    const profile = await request(app).get(api(`/suppliers/${id}/profile`)).set(auth(adminToken));
    expect(profile.body.data).toMatchObject({ currencyCode: 'EUR', contactPersonEmail: 'anita@example.com', contactPerson2Mobile: '020 2345 6789' });

    // An edit that does not send them (an older client) keeps them; one that sends '' clears that one.
    const base = { supplierName: 'Cur Contacts Supplier', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30', contactPerson: 'Anita Rao' };
    const keep = await request(app).put(api(`/suppliers/${id}`)).set(auth(adminToken)).send(base);
    expect(keep.status, JSON.stringify(keep.body)).toBe(200);
    expect(keep.body.data).toMatchObject({ currency_code: 'EUR', contactPerson2: 'Ravi Kumar', contactPersonMobile: '+91 98765-43210' });
    const clear = await request(app).put(api(`/suppliers/${id}`)).set(auth(adminToken)).send({ ...base, contactPerson2: '', currencyCode: 'GBP' });
    expect(clear.status, JSON.stringify(clear.body)).toBe(200);
    expect(clear.body.data).toMatchObject({ currency_code: 'GBP', contactPerson2: '', contactPerson2Email: 'ravi@example.com' });
  });

  it('checks the email, the mobile and the currency', async () => {
    const base = { supplierName: 'Cur Bad Supplier', city: 'Pune', state: 'Maharashtra' };
    for (const [extra, field] of [
      [{ contactPersonEmail: 'not-an-email' }, 'contactPersonEmail'],
      [{ contactPerson2Email: 'a@b' }, 'contactPerson2Email'],
      [{ contactPersonMobile: '98765abc' }, 'contactPersonMobile'],
      [{ contactPerson2Mobile: '12' }, 'contactPerson2Mobile'],
      [{ currencyCode: 'XYZ' }, 'currencyCode'],
      [{ currencyCode: 'Rupees' }, 'currencyCode'],
    ] as const) {
      const res = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({ ...base, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(422);
      expect(fieldsOf(res.body)).toContain(field);
    }
    expect(await q("SELECT 1 FROM suppliers WHERE supplier_name = 'Cur Bad Supplier'")).toHaveLength(0);
    // No currency: INR.
    const plain = await supplier({ supplierName: 'Cur Plain Supplier' });
    expect(plain.currency_code).toBe('INR');
  });

  it('keeps an older free-text currency on an unrelated edit', async () => {
    const s = await supplier({ supplierName: 'Cur Legacy Supplier' });
    await q("UPDATE suppliers SET currency_code = 'Rupees' WHERE id = $1", [s.id]);
    const res = await request(app).put(api(`/suppliers/${s.id}`)).set(auth(adminToken))
      .send({ supplierName: 'Cur Legacy Supplier', city: 'Mumbai', state: 'Maharashtra', currencyCode: 'Rupees' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ currency_code: 'Rupees', city: 'Mumbai' });
    const changed = await request(app).put(api(`/suppliers/${s.id}`)).set(auth(adminToken))
      .send({ supplierName: 'Cur Legacy Supplier', city: 'Mumbai', state: 'Maharashtra', currencyCode: 'INR' });
    expect(changed.body.data.currency_code).toBe('INR');
  });
});

/* ── 4. Line vendors ───────────────────────────────────────────────────────── */

describe('Vendor 1 / Vendor 2 / Final Vendor of a PO line', () => {
  it('are optional, saved, returned with names, and kept when an edit does not send them', async () => {
    const res = await request(app).post(api('/purchase-orders')).set(auth(buyerToken)).send(poBody([
      { vendor1SupplierId: vendorA, vendor2SupplierId: vendorB, finalVendorSupplierId: vendorA },
      { itemId: itemId2 },
    ], { remarks: 'cur-vendors' }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data.id as number;
    let doc = await getPo(id);
    expect(doc.lines[0]).toMatchObject({
      vendor1_supplier_name: 'Cur Vendor A', vendor2_supplier_name: 'Cur Vendor B', final_vendor_supplier_name: 'Cur Vendor A',
    });
    expect([doc.lines[0]!.vendor1_supplier_id, doc.lines[0]!.vendor2_supplier_id, doc.lines[0]!.final_vendor_supplier_id].map(Number))
      .toEqual([vendorA, vendorB, vendorA]);
    expect([doc.lines[1]!.vendor1_supplier_id, doc.lines[1]!.vendor2_supplier_id, doc.lines[1]!.final_vendor_supplier_id])
      .toEqual([null, null, null]);

    // Not sent: kept. null: cleared. A new value: saved.
    const [l1, l2] = doc.lines.map((l) => l.po_line_id as number);
    const edit = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(buyerToken)).send(poBody([
      { id: l1, vendor2SupplierId: null },
      { id: l2, itemId: itemId2, finalVendorSupplierId: vendorC },
    ], { remarks: 'cur-vendors' }));
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    doc = await getPo(id);
    expect(Number(doc.lines[0]!.vendor1_supplier_id)).toBe(vendorA);
    expect(doc.lines[0]!.vendor2_supplier_id).toBeNull();
    expect(Number(doc.lines[0]!.final_vendor_supplier_id)).toBe(vendorA);
    expect(Number(doc.lines[1]!.final_vendor_supplier_id)).toBe(vendorC);

    // A vendor deleted from the master since stays accepted while the line keeps it.
    await q('UPDATE suppliers SET deleted_at = now() WHERE id = $1', [vendorC]);
    const kept = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(buyerToken)).send(poBody([
      { id: l1 }, { id: l2, itemId: itemId2, finalVendorSupplierId: vendorC },
    ], { remarks: 'cur-vendors' }));
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    // ...but cannot be chosen for another line.
    const refused = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(buyerToken)).send(poBody([
      { id: l1, vendor2SupplierId: vendorC }, { id: l2, itemId: itemId2 },
    ], { remarks: 'cur-vendors' }));
    expect(refused.status).toBe(422);
    expect(fieldsOf(refused.body)).toEqual(['lines.0.vendor2SupplierId']);
    await q('UPDATE suppliers SET deleted_at = NULL WHERE id = $1', [vendorC]);
  });

  it('refuses the same supplier as Vendor 1 and Vendor 2, and an unknown supplier', async () => {
    const same = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{ vendor1SupplierId: vendorA, vendor2SupplierId: vendorA }], { remarks: 'cur-vendors-same' }));
    expect(same.status).toBe(422);
    expect(fieldsOf(same.body)).toEqual(['lines.0.vendor2SupplierId']);
    const unknown = await request(app).post(api('/purchase-orders')).set(auth(buyerToken))
      .send(poBody([{}, { itemId: itemId2, vendor1SupplierId: 999999 }], { remarks: 'cur-vendors-unknown' }));
    expect(unknown.status).toBe(422);
    expect(fieldsOf(unknown.body)).toEqual(['lines.1.vendor1SupplierId']);
    expect(await q("SELECT 1 FROM purchase_order_headers WHERE remarks LIKE 'cur-vendors-%'")).toHaveLength(0);
  });

  it("the Ready-for-PO list offers the indent line's URS suppliers", async () => {
    const created = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentTypeId, departmentId, costCentreId, requiredByDate: '2027-01-31', submit: true,
      lines: [{ itemId, indentQty: '5', estimatedRate: '10' }, { itemId: itemId2, indentQty: '3', estimatedRate: '10' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const indentId = created.body.data.id as number;
    const approved = await request(app).post(api(`/indents/${indentId}/approve`)).set(auth(adminToken)).send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const [line] = await q<{ id: string }>('SELECT id FROM purchase_indent_lines WHERE indent_id = $1 AND item_id = $2', [indentId, itemId]);
    await q(
      `INSERT INTO urs_forms (indent_id, indent_line_id, item_id, item_code, item_description, supplier1_id, supplier2_id, final_supplier_id)
       VALUES ($1, $2, $3, 'CUR-ITEM-1', 'Item CUR-ITEM-1', $4, $5, $6)`,
      [indentId, line!.id, itemId, vendorA, vendorB, vendorB],
    );
    const res = await request(app).get(api('/indents/eligible-lines')).query({ indentId }).set(auth(buyerToken));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = res.body.data as Record<string, unknown>[];
    const withUrs = rows.find((r) => Number(r.item_id) === itemId)!;
    expect([withUrs.urs_supplier1_id, withUrs.urs_supplier2_id, withUrs.urs_final_supplier_id].map(Number)).toEqual([vendorA, vendorB, vendorB]);
    expect(withUrs).toMatchObject({ urs_supplier1_name: 'Cur Vendor A', urs_supplier2_name: 'Cur Vendor B', urs_final_supplier_name: 'Cur Vendor B' });
    const without = rows.find((r) => Number(r.item_id) === itemId2)!;
    expect([without.urs_supplier1_id, without.urs_supplier2_id, without.urs_final_supplier_id]).toEqual([null, null, null]);
  });
});
