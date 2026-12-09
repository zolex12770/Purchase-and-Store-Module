/**
 * Supporting Master > Terms & Conditions (migration 078, owner directive 2026-12-01).
 *
 *   1. The migration seeds the owner's 11 types in print order and all 97 terms verbatim: the 20
 *      texts cut off in the source flagged incomplete, "DT!" and PT55 flagged for review, the
 *      defaults Invoice, HSN, GT1 and ODA, and a CREATE audit row for each.
 *   2. Rights: terms.view (purchase roles), terms.manage (Purchase Head, Super Admin, and holders of
 *      system.admin), po_terms.edit (Purchase User, Purchase Head), po_terms.adjust (Purchase Head,
 *      Super Admin), on a new database and, through the migration, on an existing one.
 *   3. The master API: list in print order with type / flag filters and search; create, edit (the
 *      version moves on a text change, every change is in its history), deactivate (never delete).
 *   4. A supplier's own terms, and what a new PO for it starts with: its own terms per type, else
 *      (Payment Terms) its payment_terms text, else the defaults.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

const TERMS_CODES = ['terms.view', 'terms.manage', 'po_terms.edit', 'po_terms.adjust'];
const PRINT_ORDER = [
  'Delivery Terms', 'Freight Charges', 'P&F Charges', 'Insurance Scope', 'Payment Terms', 'Inspection', 'Warranty',
  'Documents Required Along With Material (Domestic)', 'Special Conditions', 'General Terms', 'Order Acknowledgement',
];

async function signIn(employeeId: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.accessToken as string;
}

async function userWithRole(employeeId: string, roleCode: string): Promise<string> {
  const [role] = await query<{ id: number }>('SELECT id FROM roles WHERE code = $1', [roleCode]);
  const res = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `Terms ${employeeId}`, designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: [Number(role!.id)],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return signIn(employeeId);
}

async function roleWith(code: string, permissionCodes: string[]): Promise<void> {
  const ids = await query<{ id: number }>('SELECT id FROM permissions WHERE code = ANY($1)', [permissionCodes]);
  const res = await request(app).post(api('/roles')).set(auth(adminToken))
    .send({ code, name: `Terms ${code}`, permissionIds: ids.map((r) => Number(r.id)) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

/** The terms rights each role holds, as { ROLE: [codes] } (roles without any are left out). */
async function termsGrants(): Promise<Record<string, string[]>> {
  const rows = await query<{ role: string; code: string }>(
    `SELECT r.code AS role, p.code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
      WHERE p.code = ANY($1) ORDER BY r.code, p.code`,
    [TERMS_CODES],
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.role] ??= []).push(r.code);
  return out;
}

const termByCode = async (code: string) =>
  (await query<Json>('SELECT * FROM terms_conditions WHERE code = $1', [code]))[0]!;
const typeId = async (name: string) =>
  Number((await query<{ id: number }>('SELECT id FROM terms_types WHERE name = $1', [name]))[0]!.id);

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
}, 240_000);

afterAll(async () => { await closeDb?.(); });

/* ── 1. The seed ─────────────────────────────────────────────────────────────────────────────── */

describe('migration 078 seeds the owner\'s Terms & Conditions master', () => {
  it('has the 11 types in the owner\'s print order, all system types', async () => {
    const types = await query<{ name: string; is_system: boolean; is_active: boolean }>(
      'SELECT name, is_system, is_active FROM terms_types ORDER BY sort_order',
    );
    expect(types.map((t) => t.name)).toEqual(PRINT_ORDER);
    expect(types.every((t) => t.is_system && t.is_active)).toBe(true);
  });

  it('has all 97 terms verbatim, with the incomplete and review flags and the four defaults', async () => {
    const terms = await query<{ code: string; type: string; description: string; is_default: boolean; is_incomplete: boolean; needs_review: boolean; version: number; is_active: boolean }>(
      `SELECT c.code, t.name AS type, c.description, c.is_default, c.is_incomplete, c.needs_review, c.version, c.is_active
         FROM terms_conditions c JOIN terms_types t ON t.id = c.terms_type_id ORDER BY c.sort_order`,
    );
    expect(terms).toHaveLength(97);
    const perType: Record<string, number> = {};
    for (const t of terms) perType[t.type] = (perType[t.type] ?? 0) + 1;
    expect(perType).toEqual({
      'Payment Terms': 55, 'Delivery Terms': 14, Warranty: 9, 'General Terms': 7, 'Freight Charges': 4,
      'Special Conditions': 2, 'Documents Required Along With Material (Domestic)': 2,
      'P&F Charges': 1, 'Order Acknowledgement': 1, 'Insurance Scope': 1, Inspection: 1,
    });
    expect(terms.filter((t) => t.is_incomplete).map((t) => t.code).sort()).toEqual(['PT26', 'Report']);
    expect(terms.filter((t) => t.needs_review).map((t) => t.code).sort()).toEqual(['DT!', 'PT55']);
    expect(terms.filter((t) => t.is_default).map((t) => t.code).sort()).toEqual(['GT1', 'HSN', 'Invoice', 'ODA']);
    expect(terms.every((t) => t.is_active && Number(t.version) >= 1)).toBe(true);
    // Codes and texts as the owner wrote them (spelling not corrected).
    for (const code of ['DT!', 'P&F1', 'PT-51', 'PTC0000001']) expect(terms.some((t) => t.code === code)).toBe(true);
    expect(terms.find((t) => t.code === 'PT55')).toMatchObject({ type: 'Delivery Terms', description: '35% ADVANCE, 30% AFTER DELIVERY, 35% AFTER INSTALLATION' });
    expect(terms.find((t) => t.code === 'PT5')!.description).toBe('100 % Against Perfoma Invoice.');
    expect(terms[0]).toMatchObject({ code: 'DT1', type: 'Delivery Terms', description: 'Within One Week.' });

    const audit = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM audit_logs WHERE entity = 'terms_condition' AND action = 'CREATE' AND source = 'SYSTEM'`,
    );
    expect(audit[0]!.n).toBe(97);
  });

  it('runs again without changing anything (idempotent)', async () => {
    const { splitStatements } = await import('../db/migrate.js');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sql = fs.readFileSync(path.join(here, '../db/migrations/078_terms_and_conditions.sql'), 'utf8');
    const before = await query('SELECT * FROM terms_conditions ORDER BY id');
    for (const s of splitStatements(sql)) await query(s);
    expect(await query('SELECT * FROM terms_conditions ORDER BY id')).toEqual(before);
    expect((await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM terms_types`))[0]!.n).toBe(11);
  });
});

/* ── 2. Rights ───────────────────────────────────────────────────────────────────────────────── */

describe('who holds the terms rights (owner decision 2026-12-01)', () => {
  const DECIDED = {
    MANAGEMENT: ['terms.view'],
    PURCHASE_HEAD: ['po_terms.adjust', 'po_terms.edit', 'terms.manage', 'terms.view'],
    PURCHASE_USER: ['po_terms.edit', 'terms.view'],
    SUPER_ADMIN: ['po_terms.adjust', 'po_terms.edit', 'terms.manage', 'terms.view'],
  };

  it('a new database gives the roles exactly what was decided', async () => {
    expect(await termsGrants()).toEqual(DECIDED);
  });

  it('on an existing database the migration grants the same', async () => {
    // As production before 078: the roles exist, the terms rights do not.
    await query('DELETE FROM permissions WHERE code = ANY($1)', [TERMS_CODES]);
    expect(await termsGrants()).toEqual({});
    const { splitStatements } = await import('../db/migrate.js');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sql = fs.readFileSync(path.join(here, '../db/migrations/078_terms_and_conditions.sql'), 'utf8');
    const section = sql.slice(sql.indexOf('-- ── 5. Permissions'));
    for (const s of splitStatements(section)) await query(s);
    expect(await termsGrants()).toEqual(DECIDED);
    // The next start's catalogue reconciliation keeps them as they are.
    const { seedSystem } = await import('../db/seed.js');
    await seedSystem();
    expect(await termsGrants()).toEqual(DECIDED);
  });
});

/* ── 3. The master API ───────────────────────────────────────────────────────────────────────── */

describe('the Terms & Conditions master', () => {
  it('lists in print order, filters by type and flag, and searches code and text', async () => {
    const all = await request(app).get(api('/terms?pageSize=200')).set(auth(adminToken));
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.meta.total).toBe(97);
    expect(all.body.data[0]).toMatchObject({ code: 'DT1', type_name: 'Delivery Terms' });
    expect(all.body.meta.summary).toMatchObject({ total: 97, active: 97, defaults: 4, incomplete: 2, needs_review: 2 });

    const warranty = await request(app).get(api(`/terms?typeId=${await typeId('Warranty')}&pageSize=200`)).set(auth(adminToken));
    expect(warranty.body.meta.total).toBe(9);
    expect(warranty.body.data.every((t: Json) => t.type_name === 'Warranty')).toBe(true);

    const flagged = await request(app).get(api('/terms?flag=review')).set(auth(adminToken));
    expect(flagged.body.data.map((t: Json) => t.code).sort()).toEqual(['DT!', 'PT55']);
    const incomplete = await request(app).get(api('/terms?flag=incomplete&pageSize=200')).set(auth(adminToken));
    expect(incomplete.body.meta.total).toBe(2);

    const found = await request(app).get(api('/terms?search=hsn code')).set(auth(adminToken));
    expect(found.body.data.map((t: Json) => t.code)).toEqual(['HSN']);
  });

  it('needs terms.manage to change it; a holder of system.admin may too; terms.view only reads', async () => {
    const buyer = await userWithRole('T-TRM-BUYER', 'PURCHASE_USER');
    const body = { code: 'TX-BUYER', termsTypeId: await typeId('Warranty'), description: 'Six months.' };
    expect((await request(app).get(api('/terms')).set(auth(buyer))).status).toBe(200);
    const refused = await request(app).post(api('/terms')).set(auth(buyer)).send(body);
    expect(refused.status).toBe(403);
    expect(await query('SELECT id FROM terms_conditions WHERE code = $1', ['TX-BUYER'])).toEqual([]);

    await roleWith('T_TERMS_SYSADMIN', ['system.admin', 'lookup.view']);
    const sysadmin = await userWithRole('T-TRM-SYSADM', 'T_TERMS_SYSADMIN');
    const made = await request(app).post(api('/terms')).set(auth(sysadmin)).send({ ...body, code: 'TX-SYSADM' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);

    const store = await userWithRole('T-TRM-STORE', 'STORE_USER');
    expect((await request(app).get(api('/terms')).set(auth(store))).status).toBe(403);
  });

  it('creates a term, refuses its code again in any case, and refuses an inactive default', async () => {
    const warranty = await typeId('Warranty');
    const made = await request(app).post(api('/terms')).set(auth(adminToken))
      .send({ code: 'WT90', termsTypeId: warranty, description: '18 months from the date of supply.' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({ code: 'WT90', version: 1, is_active: true, is_default: false });
    // A new term goes last within its type.
    const last = await query<{ code: string }>('SELECT code FROM terms_conditions WHERE terms_type_id = $1 ORDER BY sort_order DESC, id DESC LIMIT 1', [warranty]);
    expect(last[0]!.code).toBe('WT90');

    const again = await request(app).post(api('/terms')).set(auth(adminToken))
      .send({ code: 'wt90', termsTypeId: warranty, description: 'Another text.' });
    expect(again.status).toBe(409);

    const badDefault = await request(app).post(api('/terms')).set(auth(adminToken))
      .send({ code: 'WT91', termsTypeId: warranty, description: 'Inactive default.', isDefault: true, isActive: false });
    expect(badDefault.status).toBe(422);
    const spaced = await request(app).post(api('/terms')).set(auth(adminToken))
      .send({ code: 'WT 92', termsTypeId: warranty, description: 'A code with a space.' });
    expect(spaced.status).toBe(422);
  });

  it('an edit of the text moves the version on, clears a flag when asked, and is in the term\'s history', async () => {
    const rep = await termByCode('Report');
    const full = `${rep.description} at our Works.`;
    const res = await request(app).put(api(`/terms/${rep.id}`)).set(auth(adminToken)).send({
      code: 'Report', termsTypeId: Number(rep.terms_type_id), description: full, isIncomplete: false, reviewNote: '',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ description: full, version: 2, is_incomplete: false, review_note: '' });

    // A change that leaves the text alone does not move the version.
    const sortOnly = await request(app).put(api(`/terms/${rep.id}`)).set(auth(adminToken)).send({
      code: 'Report', termsTypeId: Number(rep.terms_type_id), description: full, sortOrder: 405,
    });
    expect(sortOnly.body.data).toMatchObject({ version: 2, sort_order: 405 });

    const history = await request(app).get(api(`/terms/${rep.id}/history`)).set(auth(adminToken));
    expect(history.status).toBe(200);
    const rows = history.body.data as Json[];
    expect(rows.map((h) => h.action)).toEqual(['UPDATE', 'UPDATE', 'CREATE']);
    expect(rows[1]!.before_data).toMatchObject({ description: rep.description, isIncomplete: true, version: 1 });
    expect(rows[1]!.after_data).toMatchObject({ description: full, isIncomplete: false, version: 2 });
    expect(rows[2]!.source).toBe('SYSTEM');
  });

  it('"delete" deactivates and drops the default flag; nothing is ever removed', async () => {
    const gt1 = await termByCode('GT1');
    const res = await request(app).delete(api(`/terms/${gt1.id}`)).set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data.deactivated).toBe(true);
    expect(await termByCode('GT1')).toMatchObject({ is_active: false, is_default: false });
    // No longer offered on the PO form.
    const options = await request(app).get(api('/terms/options')).set(auth(adminToken));
    const general = (options.body.data as Json[]).find((t) => t.name === 'General Terms')!;
    expect(general.terms.map((t: Json) => t.code)).not.toContain('GT1');
    // Brought back as it was (a default again) by an edit.
    const back = await request(app).put(api(`/terms/${gt1.id}`)).set(auth(adminToken)).send({
      code: 'GT1', termsTypeId: Number(gt1.terms_type_id), description: gt1.description, isDefault: true, isActive: true,
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await termByCode('GT1')).toMatchObject({ is_active: true, is_default: true, version: 1 });
  });

  it('a seeded type keeps its code; its label and print order may change, and are audited', async () => {
    const id = await typeId('Inspection');
    const res = await request(app).put(api(`/terms/types/${id}`)).set(auth(adminToken))
      .send({ code: 'SOMETHING_ELSE', name: 'Inspection', sortOrder: 65, allowMultiple: true, isRequired: false, isActive: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ code: 'INSPECTION', sort_order: 65 });
    const audit = await query<Json>(`SELECT before_data, after_data FROM audit_logs WHERE entity = 'terms_type' AND entity_id = $1`, [String(id)]);
    expect(audit[0]!.before_data).toMatchObject({ sortOrder: 60 });
    expect(audit[0]!.after_data).toMatchObject({ sortOrder: 65 });
  });
});

/* ── 4. Supplier-specific terms and what a new PO starts with ────────────────────────────────── */

describe('a supplier\'s own terms', () => {
  let supplierId = 0;
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    const s = await request(app).post(api('/suppliers')).set(auth(adminToken))
      .send({ supplierName: 'Terms Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: '45 Days After Receiving Material At Our Premises.' });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    supplierId = Number(s.body.data.id);
    for (const code of ['DT1', 'DT2', 'FRT2', 'PT', 'PT2', 'HSN', 'SG', 'ODA', 'GT2']) ids[code] = Number((await termByCode(code)).id);
  });

  it('are replaced as a whole by a holder of terms.manage, and the change is audited', async () => {
    const buyer = await signIn('T-TRM-BUYER');
    const refused = await request(app).put(api(`/terms/suppliers/${supplierId}`)).set(auth(buyer)).send({ termIds: [ids.DT1] });
    expect(refused.status).toBe(403);

    const first = await request(app).put(api(`/terms/suppliers/${supplierId}`)).set(auth(adminToken)).send({ termIds: [ids.DT2, ids.FRT2] });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const second = await request(app).put(api(`/terms/suppliers/${supplierId}`)).set(auth(adminToken)).send({ termIds: [ids.DT1, ids.SG] });
    expect(second.status).toBe(200);
    expect(second.body.data.terms.map((t: Json) => t.code)).toEqual(['DT1', 'SG']);

    const audit = await query<Json>(
      `SELECT before_data, after_data FROM audit_logs WHERE entity = 'supplier_terms' AND entity_id = $1 ORDER BY id`, [String(supplierId)],
    );
    expect(audit.map((a) => [a.before_data.terms, a.after_data.terms])).toEqual([[[], ['DT2', 'FRT2']], [['DT2', 'FRT2'], ['DT1', 'SG']]]);

    // Read by anyone who may see suppliers.
    const read = await request(app).get(api(`/terms/suppliers/${supplierId}`)).set(auth(buyer));
    expect(read.status).toBe(200);
    expect(read.body.data.terms.map((t: Json) => t.code)).toEqual(['DT1', 'SG']);
  });

  it('refuse an inactive term, an unknown one, and a second term of a one-term type, changing nothing', async () => {
    const inactive = await request(app).post(api('/terms')).set(auth(adminToken))
      .send({ code: 'DT90', termsTypeId: await typeId('Delivery Terms'), description: 'Retired delivery term.', isActive: false });
    expect(inactive.status).toBe(201);
    expect((await request(app).put(api(`/terms/suppliers/${supplierId}`)).set(auth(adminToken))
      .send({ termIds: [ids.DT1, Number(inactive.body.data.id)] })).status).toBe(422);
    expect((await request(app).put(api(`/terms/suppliers/${supplierId}`)).set(auth(adminToken))
      .send({ termIds: [ids.DT1, 999999] })).status).toBe(422);

    // Delivery Terms made a one-term type: two delivery terms are refused.
    const delivery = await typeId('Delivery Terms');
    await query('UPDATE terms_types SET allow_multiple = FALSE WHERE id = $1', [delivery]);
    const two = await request(app).put(api(`/terms/suppliers/${supplierId}`)).set(auth(adminToken)).send({ termIds: [ids.DT1, ids.DT2] });
    await query('UPDATE terms_types SET allow_multiple = TRUE WHERE id = $1', [delivery]);
    expect(two.status).toBe(422);
    expect(two.body.error.message).toMatch(/Delivery Terms takes one term per supplier/);

    const kept = await request(app).get(api(`/terms/suppliers/${supplierId}`)).set(auth(adminToken));
    expect(kept.body.data.terms.map((t: Json) => t.code)).toEqual(['DT1', 'SG']);
  });

  it('a new PO starts with them, type by type, then the supplier\'s payment terms, then the defaults', async () => {
    const res = await request(app).get(api(`/terms/resolve?supplierId=${supplierId}`)).set(auth(adminToken));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = res.body.data as Json[];
    expect(rows.map((r) => [r.typeName, r.termCode, r.source])).toEqual([
      ['Delivery Terms', 'DT1', 'SUPPLIER'],
      // Its payment_terms text equals PT2's: that master term is preselected.
      ['Payment Terms', 'PT2', 'SUPPLIER'],
      ['Documents Required Along With Material (Domestic)', 'Invoice', 'DEFAULT'],
      // Its own Special Conditions term replaces the default HSN of that type.
      ['Special Conditions', 'SG', 'SUPPLIER'],
      ['General Terms', 'GT1', 'DEFAULT'],
      ['Order Acknowledgement', 'ODA', 'DEFAULT'],
    ]);
    expect(rows[0]).toMatchObject({ termId: ids.DT1, termVersion: 1, text: 'Within One Week.', isIncomplete: false });

    // No supplier: the defaults alone.
    const defaults = await request(app).get(api('/terms/resolve')).set(auth(adminToken));
    expect((defaults.body.data as Json[]).map((r) => r.termCode)).toEqual(['Invoice', 'HSN', 'GT1', 'ODA']);
  });

  it('a payment_terms text the master lacks still comes, as typed; an inactive own term does not', async () => {
    await query(`UPDATE suppliers SET payment_terms = 'Net 30 Days' WHERE id = $1`, [supplierId]);
    await query('UPDATE terms_conditions SET is_active = FALSE WHERE id = $1', [ids.SG]);
    const rows = (await request(app).get(api(`/terms/resolve?supplierId=${supplierId}`)).set(auth(adminToken))).body.data as Json[];
    expect(rows.find((r) => r.typeName === 'Payment Terms')).toMatchObject({ termId: null, termCode: '', text: 'Net 30 Days', source: 'SUPPLIER' });
    expect(rows.find((r) => r.typeName === 'Special Conditions')).toMatchObject({ termCode: 'HSN', source: 'DEFAULT' });
    await query('UPDATE terms_conditions SET is_active = TRUE WHERE id = $1', [ids.SG]);
  });
});
