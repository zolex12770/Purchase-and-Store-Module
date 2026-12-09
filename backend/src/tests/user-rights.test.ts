/**
 * User-wise Rights & Access (package p2-rbac, migration 056, audit UM-01 / UM-02).
 *
 *   1. Effective rights = (active roles' permissions ∪ GRANT overrides) − DENY overrides; a DENY
 *      beats the role that grants the permission; /auth/me and the detail grid agree.
 *   2. A DENY is enforced on the very next request (403) and a GRANT likewise (200).
 *   3. Overrides are stored with their reason and author, and every save writes one audit row
 *      with before and after; role assignment likewise.
 *   4. Privilege guard: no self-change; a Super Admin account is changed only by a Super Admin
 *      and cannot be restricted at all; a non-Super-Admin cannot hand out rights they lack (403)
 *      through the new routes, the user routes or the role routes; the last active Super Admin
 *      stays protected.
 *   5. The dashboard list filters and counts; the exports carry no password, hash or secret.
 *   6. The Google user sync no longer touches users.is_active, needs a Super Admin and is audited.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import ExcelJS from 'exceljs';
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
let adminId = 0;
const roleIds = new Map<string, number>();
const permIds = new Map<string, number>();

const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

async function signIn(employeeId: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.accessToken as string;
}

async function createRole(code: string, codes: string[]): Promise<number> {
  const res = await request(app).post(api('/roles')).set(auth(adminToken))
    .send({ code, name: `Rights ${code}`, permissionIds: codes.map((c) => permIds.get(c)!) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  roleIds.set(code, Number(res.body.data.id));
  return Number(res.body.data.id);
}

async function createUser(employeeId: string, roleCodes: string[]): Promise<number> {
  const res = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `Rights ${employeeId}`, designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: roleCodes.map((c) => roleIds.get(c)!),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return Number(res.body.data.id);
}

const me = async (token: string) => (await request(app).get(api('/auth/me')).set(auth(token))).body.data as Json;
const putOverrides = (token: string, userId: number, grants: string[], denies: string[], reason = 'Test override reason') =>
  request(app).put(api(`/admin/user-rights/${userId}/overrides`)).set(auth(token)).send({ grants, denies, reason });
const putRoles = (token: string, userId: number, codes: string[], reason = 'Test role assignment') =>
  request(app).put(api(`/admin/user-rights/${userId}/roles`)).set(auth(token))
    .send({ roleIds: codes.map((c) => roleIds.get(c)!), reason });

let uadminId = 0;
let uadminToken = '';
let buyerId = 0;
let buyerToken = '';
let sa2Id = 0;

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
  adminId = Number((await query<{ id: number }>('SELECT id FROM users WHERE employee_id = $1', ['10221']))[0]!.id);

  for (const r of await query<{ id: number; code: string }>('SELECT id, code FROM roles')) roleIds.set(r.code, Number(r.id));
  for (const p of await query<{ id: number; code: string }>('SELECT id, code FROM permissions')) permIds.set(p.code, Number(p.id));

  // A user administrator who is NOT a Super Admin, with a deliberately small set of rights.
  await createRole('T_RIGHTS_UADMIN', [
    'user.view', 'user.create', 'user.edit', 'user.export', 'role.view', 'role.create', 'role.edit',
    'indent.view', 'indent.create', 'sync.view', 'sync.admin',
  ]);
  uadminId = await createUser('T-RGT-UADMIN', ['T_RIGHTS_UADMIN']);
  uadminToken = await signIn('T-RGT-UADMIN');
  buyerId = await createUser('T-RGT-BUYER', ['PURCHASE_USER']);
  buyerToken = await signIn('T-RGT-BUYER');
  sa2Id = await createUser('T-RGT-SA2', ['SUPER_ADMIN']);
}, 240_000);

afterAll(async () => { await closeDb?.(); });

/* ── 1–3. Effective rights, enforcement, persistence and audit ──────────────── */

describe('effective permissions', () => {
  it('are role permissions plus grants minus denies, and a deny beats the role', async () => {
    const before = await me(buyerToken);
    expect(before.permissions).toContain('po.delete');      // PURCHASE_USER grants it
    expect(before.permissions).not.toContain('grn.approve'); // and not this

    const res = await putOverrides(adminToken, buyerId, ['grn.approve'], ['po.delete'], 'Covering GRN posting this week');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.changed).toBe(true);

    const after = await me(buyerToken);
    expect(after.permissions).toContain('grn.approve');
    expect(after.permissions).not.toContain('po.delete');

    // The detail grid shows the same thing the backend enforces, with where each right comes from.
    const detail = (await request(app).get(api(`/admin/user-rights/${buyerId}`)).set(auth(adminToken))).body.data as Json;
    const cell = (module: string, action: string) => {
      for (const g of detail.groups) for (const m of g.modules) if (m.module === module) return m.cells[action];
      return undefined;
    };
    expect(cell('po', 'delete')).toMatchObject({ code: 'po.delete', override: 'DENY', effective: false });
    expect(cell('po', 'delete').inheritedFrom).toContain('Purchase User');
    expect(cell('grn', 'approve')).toMatchObject({ override: 'GRANT', effective: true, inheritedFrom: [] });
    expect(cell('po', 'view')).toMatchObject({ override: null, effective: true });
    const gridEffective: string[] = [];
    for (const g of detail.groups) for (const m of g.modules) for (const c of Object.values(m.cells) as Json[]) if (c.effective) gridEffective.push(c.code);
    expect(gridEffective.sort()).toEqual([...after.permissions].sort());
    expect(detail.summary).toMatchObject({ granted: 1, restricted: 1, effective: after.permissions.length });
    // Only actions with a real permission code are offered as columns.
    const { PERMISSIONS } = await import('../auth/permissions.js');
    const used = new Set(PERMISSIONS.map((p) => p.action));
    for (const a of detail.actions as { action: string }[]) expect(used.has(a.action as never)).toBe(true);
    expect((detail.actions as { action: string }[]).map((a) => a.action)).not.toContain('verify');
    // Job Work's four screens share the job_work codes.
    const jobWork = detail.groups.find((g: Json) => g.key === 'JOB_WORK');
    expect(jobWork.modules.map((m: Json) => m.module)).toEqual(['job_work']);

    // Granting and restricting the same permission at once is refused, and nothing changes.
    const both = await putOverrides(adminToken, buyerId, ['po.view'], ['po.view']);
    expect(both.status).toBe(422);
    const unknown = await putOverrides(adminToken, buyerId, ['po.fly'], []);
    expect(unknown.status).toBe(422);
    expect((await me(buyerToken)).permissions).toEqual(after.permissions);
  });

  it('a DENY is enforced on the very next request, and a GRANT likewise', async () => {
    expect((await request(app).get(api('/purchase-orders')).set(auth(buyerToken))).status).toBe(200);
    expect((await request(app).get(api('/admin/user-rights')).set(auth(buyerToken))).status).toBe(403);

    // Restrict po.view and grant user.view (keeping the earlier overrides).
    const res = await putOverrides(adminToken, buyerId, ['grn.approve', 'user.view'], ['po.delete', 'po.view'], 'Access review 2026-11');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await request(app).get(api('/purchase-orders')).set(auth(buyerToken))).status).toBe(403);
    expect((await request(app).get(api('/admin/user-rights')).set(auth(buyerToken))).status).toBe(200);

    // Removing the overrides (back to Inherit) restores exactly the role's rights, at once.
    const reset = await putOverrides(adminToken, buyerId, ['grn.approve'], ['po.delete'], 'Access review closed');
    expect(reset.status).toBe(200);
    expect((await request(app).get(api('/purchase-orders')).set(auth(buyerToken))).status).toBe(200);
    expect((await request(app).get(api('/admin/user-rights')).set(auth(buyerToken))).status).toBe(403);
  });

  it('stores each override with its reason and author, and audits every save with before and after', async () => {
    const rows = await query<{ code: string; effect: string; reason: string; created_by: string }>(
      `SELECT p.code, o.effect, o.reason, o.created_by FROM user_permission_overrides o
         JOIN permissions p ON p.id = o.permission_id WHERE o.user_id = $1 ORDER BY p.code`, [buyerId],
    );
    expect(rows.map((r) => [r.code, r.effect])).toEqual([['grn.approve', 'GRANT'], ['po.delete', 'DENY']]);
    expect(rows.every((r) => Number(r.created_by) === adminId)).toBe(true);
    expect(rows.find((r) => r.code === 'grn.approve')!.reason).toBe('Covering GRN posting this week');

    const audits = await query<{ before_data: Json | string; after_data: Json | string; message: string; actor_user_id: string }>(
      `SELECT before_data, after_data, message, actor_user_id FROM audit_logs
        WHERE entity = 'user' AND entity_id = $1 AND action = 'PERMISSION_CHANGE' ORDER BY id`, [String(buyerId)],
    );
    expect(audits.length).toBe(3); // the two rejected saves wrote nothing
    const parse = (v: Json | string) => (typeof v === 'string' ? JSON.parse(v) : v) as Json;
    const first = audits[0]!;
    expect(parse(first.before_data)).toMatchObject({ grants: [], denies: [] });
    expect(parse(first.after_data)).toMatchObject({ grants: ['grn.approve'], denies: ['po.delete'], reason: 'Covering GRN posting this week' });
    expect(parse(first.after_data).changes).toEqual([
      { code: 'grn.approve', from: 'INHERIT', to: 'GRANT' },
      { code: 'po.delete', from: 'INHERIT', to: 'DENY' },
    ]);
    expect(parse(first.before_data).effective).toContain('po.delete');
    expect(parse(first.after_data).effective).not.toContain('po.delete');
    expect(Number(first.actor_user_id)).toBe(adminId);

    // A save that changes nothing writes nothing.
    const same = await putOverrides(adminToken, buyerId, ['grn.approve'], ['po.delete']);
    expect(same.status).toBe(200);
    expect(same.body.data.changed).toBe(false);
    const count = await query<{ n: string }>(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE entity = 'user' AND entity_id = $1 AND action = 'PERMISSION_CHANGE'", [String(buyerId)],
    );
    expect(Number(count[0]!.n)).toBe(3);

    // A reason is mandatory.
    expect((await putOverrides(adminToken, buyerId, [], [], '')).status).toBe(422);
  });

  it('assigns roles with a reason, audited, in force on the next request', async () => {
    const res = await putRoles(adminToken, buyerId, ['PURCHASE_USER', 'STORE_USER'], 'Also covers the store this month');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await me(buyerToken)).roles).toEqual(['PURCHASE_USER', 'STORE_USER']);
    expect((await me(buyerToken)).permissions).toContain('inventory.adjust');
    const audit = await query<{ before_data: Json | string; after_data: Json | string }>(
      "SELECT before_data, after_data FROM audit_logs WHERE entity = 'user' AND entity_id = $1 AND action = 'ROLE_ASSIGN' ORDER BY id DESC LIMIT 1",
      [String(buyerId)],
    );
    const parse = (v: Json | string) => (typeof v === 'string' ? JSON.parse(v) : v) as Json;
    expect(parse(audit[0]!.before_data)).toEqual({ roles: ['PURCHASE_USER'] });
    expect(parse(audit[0]!.after_data)).toMatchObject({ roles: ['PURCHASE_USER', 'STORE_USER'], added: ['STORE_USER'], removed: [] });
    expect((await putRoles(adminToken, buyerId, ['PURCHASE_USER'], 'Store cover ended')).status).toBe(200);
    expect((await me(buyerToken)).roles).toEqual(['PURCHASE_USER']);
    expect((await putRoles(adminToken, buyerId, [], 'No roles')).status).toBe(422);
  });
});

/* ── 4. Privilege guard ─────────────────────────────────────────────────────── */

describe('the privilege guard', () => {
  it('refuses every change to your own roles, overrides or status', async () => {
    expect((await putOverrides(uadminToken, uadminId, ['indent.view'], [])).status).toBe(422);
    expect((await putRoles(uadminToken, uadminId, ['T_RIGHTS_UADMIN', 'VIEWER'])).status).toBe(422);
    expect((await putRoles(adminToken, adminId, ['SUPER_ADMIN', 'VIEWER'])).status).toBe(422);
    const self = await request(app).put(api(`/users/${uadminId}`)).set(auth(uadminToken)).send({
      employeeId: 'T-RGT-UADMIN', employeeName: 'Rights T-RGT-UADMIN', designation: 'test', isActive: true,
      roleIds: [roleIds.get('T_RIGHTS_UADMIN')!, roleIds.get('VIEWER')!],
    });
    expect(self.status).toBe(422);
    expect(self.body.error.message).toMatch(/own roles/);
    // Editing your own name with the same roles is still fine.
    const rename = await request(app).put(api(`/users/${uadminId}`)).set(auth(uadminToken)).send({
      employeeId: 'T-RGT-UADMIN', employeeName: 'Rights admin renamed', designation: 'test', isActive: true,
      roleIds: [roleIds.get('T_RIGHTS_UADMIN')!],
    });
    expect(rename.status, JSON.stringify(rename.body)).toBe(200);
  });

  it('keeps Super Admin accounts out of reach of a non-Super-Admin, and never restricts a Super Admin', async () => {
    const refused = await putOverrides(uadminToken, sa2Id, [], ['indent.view']);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toMatch(/Super Admin/);
    expect((await putRoles(uadminToken, sa2Id, ['VIEWER'])).status).toBe(403);
    // Not even another Super Admin can restrict one: a Super Admin holds every permission.
    const bySa = await putOverrides(adminToken, sa2Id, [], ['indent.view']);
    expect(bySa.status).toBe(422);
    expect(await query('SELECT 1 FROM user_permission_overrides WHERE user_id = $1', [sa2Id])).toHaveLength(0);
    // Only a Super Admin grants the Super Admin role.
    expect((await putRoles(uadminToken, buyerId, ['PURCHASE_USER', 'SUPER_ADMIN'])).status).toBe(422);
    // The detail tells the screen the account is read-only for this administrator.
    const detail = (await request(app).get(api(`/admin/user-rights/${sa2Id}`)).set(auth(uadminToken))).body.data as Json;
    expect(detail.editable).toMatchObject({ roles: false, overrides: false });
    expect(detail.user.isSuperAdmin).toBe(true);
  });

  it('refuses to let a non-Super-Admin hand out rights they do not hold (403)', async () => {
    // Grant a permission the administrator lacks.
    const grant = await putOverrides(uadminToken, buyerId, ['grn.approve', 'po.approve'], ['po.delete']);
    expect(grant.status).toBe(403);
    expect(grant.body.error.message).toMatch(/po\.approve/);
    // Lift a restriction on a permission the administrator lacks.
    const lift = await putOverrides(uadminToken, buyerId, ['grn.approve'], []);
    expect(lift.status).toBe(403);
    // A role whose permissions go beyond the administrator's own.
    const role = await putRoles(uadminToken, buyerId, ['PURCHASE_USER', 'PURCHASE_HEAD']);
    expect(role.status).toBe(403);
    // Within their own rights it works: grant indent.view... is already inherited; add indent.create.
    const ok = await putOverrides(uadminToken, buyerId, ['grn.approve', 'indent.view'], ['po.delete', 'indent.create']);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    // The same rule on the existing user and role routes.
    const create = await request(app).post(api('/users')).set(auth(uadminToken)).send({
      employeeId: 'T-RGT-NEWHEAD', employeeName: 'New head', designation: 'test', password: PASSWORD,
      mustChangePassword: false, roleIds: [roleIds.get('PURCHASE_HEAD')!],
    });
    expect(create.status).toBe(403);
    expect(await query("SELECT 1 FROM users WHERE employee_id = 'T-RGT-NEWHEAD'")).toHaveLength(0);
    const edit = await request(app).put(api(`/users/${buyerId}`)).set(auth(uadminToken)).send({
      employeeId: 'T-RGT-BUYER', employeeName: 'Rights T-RGT-BUYER', designation: 'test', isActive: true,
      roleIds: [roleIds.get('PURCHASE_USER')!, roleIds.get('PURCHASE_HEAD')!],
    });
    expect(edit.status).toBe(403);
    const newRole = await request(app).post(api('/roles')).set(auth(uadminToken))
      .send({ code: 'T_RIGHTS_ESC', name: 'Escalation', permissionIds: [permIds.get('backup.admin')!] });
    expect(newRole.status).toBe(403);
    const ownRole = roleIds.get('T_RIGHTS_UADMIN')!;
    const current = ((await request(app).get(api(`/roles/${ownRole}`)).set(auth(adminToken))).body.data.permissions as { id: number }[]).map((p) => Number(p.id));
    const widen = await request(app).put(api(`/roles/${ownRole}`)).set(auth(uadminToken))
      .send({ code: 'T_RIGHTS_UADMIN', name: 'Rights T_RIGHTS_UADMIN', permissionIds: [...current, permIds.get('system.admin')!] });
    expect(widen.status).toBe(403);
    expect((await me(uadminToken)).permissions).not.toContain('system.admin');
    // Narrowing a role is not an escalation.
    const fine = await request(app).post(api('/roles')).set(auth(uadminToken))
      .send({ code: 'T_RIGHTS_OK', name: 'Within rights', permissionIds: [permIds.get('indent.view')!] });
    expect(fine.status, JSON.stringify(fine.body)).toBe(201);
  });

  it('protects the last active Super Admin', async () => {
    const { assertActiveSuperAdminRemains } = await import('../auth/privilege-guard.js');
    const others = await query<{ id: string }>(
      `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
        WHERE r.code = 'SUPER_ADMIN' AND u.is_active AND u.id <> $1`, [adminId],
    );
    expect(others.length).toBeGreaterThanOrEqual(2); // 10422 and T-RGT-SA2
    // While another remains, a Super Admin may be demoted by a Super Admin.
    for (const o of others) expect((await putRoles(adminToken, Number(o.id), ['VIEWER'], 'Demotion test')).status).toBe(200);
    // Now 10221 is the last one: it cannot be demoted (not even by itself), and the guard says why.
    expect((await putRoles(adminToken, adminId, ['VIEWER'], 'Self demotion')).status).toBe(422);
    await expect(assertActiveSuperAdminRemains(undefined, [adminId])).rejects.toThrow(/last active Super Admin/);
    expect((await me(adminToken)).roles).toContain('SUPER_ADMIN');
    for (const o of others) expect((await putRoles(adminToken, Number(o.id), ['SUPER_ADMIN'], 'Restore Super Admin')).status).toBe(200);
  });
});

/* ── 5. Dashboard and exports ───────────────────────────────────────────────── */

describe('the dashboard and its exports', () => {
  it('lists users with roles, overrides, effective counts and 2FA, filtered and counted', async () => {
    const res = await request(app).get(api('/admin/user-rights?search=T-RGT-BUYER')).set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    const row = res.body.data[0] as Json;
    expect(row).toMatchObject({
      id: buyerId, employeeId: 'T-RGT-BUYER', isActive: true, isSuperAdmin: false, twoFactorEnabled: false,
      grants: ['grn.approve', 'indent.view'], denies: ['indent.create', 'po.delete'],
    });
    expect(row.roles.map((r: Json) => r.code)).toEqual(['PURCHASE_USER']);
    expect(row).not.toHaveProperty('password_hash');
    expect(JSON.stringify(res.body)).not.toMatch(/password_hash|\$2[aby]\$/);

    const all = await request(app).get(api('/admin/user-rights?pageSize=200')).set(auth(adminToken));
    expect(all.body.meta.totals.totalUsers).toBe(all.body.meta.total);
    expect(all.body.meta.totals.superAdmins).toBeGreaterThanOrEqual(3);
    expect(all.body.meta.totals.usersWithOverrides).toBe(1);
    // No two-factor table yet: nobody is enabled.
    expect((await request(app).get(api('/admin/user-rights?twoFactor=enabled')).set(auth(adminToken))).body.meta.total).toBe(0);
    expect((await request(app).get(api('/admin/user-rights?twoFactor=disabled')).set(auth(adminToken))).body.meta.total).toBe(all.body.meta.total);
    const byRole = await request(app).get(api(`/admin/user-rights?roleId=${roleIds.get('T_RIGHTS_UADMIN')}`)).set(auth(adminToken));
    expect(byRole.body.data.map((r: Json) => r.employeeId)).toEqual(['T-RGT-UADMIN']);
    expect((await request(app).get(api('/admin/user-rights?overrides=denies')).set(auth(adminToken))).body.data.map((r: Json) => r.id)).toEqual([buyerId]);
    // Reading needs user.view.
    const viewerId = await createUser('T-RGT-VIEWER', ['VIEWER']);
    const viewer = await signIn('T-RGT-VIEWER');
    expect((await request(app).get(api('/admin/user-rights')).set(auth(viewer))).status).toBe(403);
    expect((await request(app).get(api(`/admin/user-rights/${viewerId}`)).set(auth(viewer))).status).toBe(403);
    expect((await putOverrides(viewer, buyerId, [], [])).status).toBe(403);
  });

  it('lists the roles an administrator may assign (the privilege guard rule, for the dialog)', async () => {
    const asUadmin = (await request(app).get(api('/admin/user-rights/roles')).set(auth(uadminToken))).body.data as Json[];
    const byCode = new Map(asUadmin.map((r) => [r.code, r]));
    expect(byCode.get('PURCHASE_HEAD')!.assignable).toBe(false);
    expect(byCode.get('SUPER_ADMIN')!.assignable).toBe(false);
    expect(byCode.get('T_RIGHTS_OK')!.assignable).toBe(true);
    expect(byCode.get('T_RIGHTS_UADMIN')!.assignable).toBe(true);
    const asAdmin = (await request(app).get(api('/admin/user-rights/roles')).set(auth(adminToken))).body.data as Json[];
    expect(asAdmin.every((r) => r.assignable)).toBe(true);
    // The A-to-Z default order of the dashboard is by name, whatever the case.
    const names = ((await request(app).get(api('/admin/user-rights?pageSize=200')).set(auth(adminToken))).body.data as Json[]).map((r) => String(r.employeeName).toLowerCase());
    expect(names).toEqual([...names].sort());
  });

  // Integrated with p2-auth: migration 057 creates the real user_two_factor table, so the test
  // writes rows into it (and removes them again) instead of creating a stand-in table.
  it('reads 2FA status from user_two_factor (migration 057)', async () => {
    const { getTwoFactorStatusMap } = await import('../auth/two-factor-status.js');
    await query('DELETE FROM user_two_factor WHERE user_id = ANY($1)', [[buyerId, uadminId]]);
    expect([...(await getTwoFactorStatusMap([buyerId, uadminId])).values()]).toEqual([false, false]);
    try {
      await query(
        // An enabled row must carry a secret (chk_user_two_factor_enabled_secret); this one is a
        // placeholder ciphertext that is never decrypted here.
        `INSERT INTO user_two_factor (user_id, enabled, secret_enc) VALUES ($1, TRUE, 'test-only-ciphertext'), ($2, FALSE, NULL)
         ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, secret_enc = EXCLUDED.secret_enc`,
        [buyerId, uadminId],
      );
      const map = await getTwoFactorStatusMap([buyerId, uadminId, adminId]);
      expect(map.get(buyerId)).toBe(true);
      expect(map.get(uadminId)).toBe(false);
      expect(map.get(adminId)).toBe(false);
      const enabled = await request(app).get(api('/admin/user-rights?twoFactor=enabled')).set(auth(adminToken));
      expect(enabled.body.data.map((r: Json) => r.id)).toEqual([buyerId]);
      expect(enabled.body.data[0].twoFactorEnabled).toBe(true);
    } finally {
      await query('DELETE FROM user_two_factor WHERE user_id = ANY($1)', [[buyerId, uadminId]]);
    }
  });

  it('exports Excel and print views with roles and module-wise rights, and never a password, hash or secret', async () => {
    const hashes = (await query<{ password_hash: string }>('SELECT password_hash FROM users')).map((r) => r.password_hash);
    expect(hashes.length).toBeGreaterThan(3);
    const noSecrets = (text: string) => {
      for (const h of hashes) expect(text.includes(h)).toBe(false);
      expect(text).not.toMatch(/password_hash|refresh_token|\$2[aby]\$/i);
    };

    const xlsx = await request(app).get(api('/admin/user-rights/export?format=xlsx')).set(auth(adminToken))
      .buffer(true).parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toMatch(/spreadsheetml/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body as Buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Users', 'Permissions']);
    const cells: string[] = [];
    wb.worksheets.forEach((ws) => ws.eachRow((r) => r.eachCell((c) => cells.push(String(c.value ?? '')))));
    const all = cells.join('\n');
    noSecrets(all);
    const headers = Array.from(wb.getWorksheet('Users')!.getRow(4).values as unknown[]).slice(1).map((v) => String(v ?? ''));
    for (const h of headers) expect(h).not.toMatch(/password|hash|secret|token/i);
    expect(headers).toEqual(expect.arrayContaining(['Assigned Roles', 'Direct Grants', 'Restricted', 'Effective Permissions', '2FA Status', 'Last Login', 'Effective (module-wise)']));
    expect(all).toContain('T-RGT-BUYER');
    expect(all).toMatch(/Generated .* \(IST\)/);
    // The permissions sheet carries the module-wise rights with their source.
    const permRows: string[][] = [];
    wb.getWorksheet('Permissions')!.eachRow((r) => permRows.push(Array.from(r.values as unknown[]).slice(1).map((v) => String(v ?? ''))));
    expect(permRows.find((r) => r[0] === 'T-RGT-BUYER' && r[5] === 'po.delete')).toEqual(
      ['T-RGT-BUYER', expect.any(String), 'Purchase', 'Purchase Order', 'Delete', 'po.delete', 'Purchase User', 'Restricted', expect.any(String), 'No'],
    );

    const html = await request(app).get(api(`/admin/user-rights/${buyerId}/export?format=html`)).set(auth(adminToken));
    expect(html.status).toBe(200);
    expect(html.headers['content-type']).toMatch(/text\/html/);
    noSecrets(html.text);
    expect(html.text).toContain('Module-wise permissions');
    expect(html.text).toContain('Restricted');

    const listHtml = await request(app).get(api('/admin/user-rights/export?format=html&status=active')).set(auth(adminToken));
    expect(listHtml.status).toBe(200);
    noSecrets(listHtml.text);
    expect(listHtml.text).toContain('Module-wise effective permissions');
    expect(listHtml.text).toMatch(/Purchase Order: View/);
    expect(listHtml.text).toContain('All permissions (Super Admin)');

    // Exports need user.export as well as user.view; the export is audited.
    const viewerAdmin = await createRole('T_RIGHTS_VIEWONLY', ['user.view']);
    expect(viewerAdmin).toBeGreaterThan(0);
    await createUser('T-RGT-VIEWONLY', ['T_RIGHTS_VIEWONLY']);
    const viewOnly = await signIn('T-RGT-VIEWONLY');
    expect((await request(app).get(api('/admin/user-rights')).set(auth(viewOnly))).status).toBe(200);
    expect((await request(app).get(api('/admin/user-rights/export?format=xlsx')).set(auth(viewOnly))).status).toBe(403);
    await new Promise((r) => setTimeout(r, 200));
    const exports = await query("SELECT 1 FROM audit_logs WHERE action = 'EXPORT' AND entity = 'user_rights'");
    expect(exports.length).toBeGreaterThanOrEqual(3);
  });

  it('exports a PDF', async () => {
    const pdf = await request(app).get(api(`/admin/user-rights/${buyerId}/export?format=pdf`)).set(auth(adminToken))
      .buffer(true).parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
  }, 120_000);
});

/* ── 6. Google user sync ────────────────────────────────────────────────────── */

describe('the Google user sync', () => {
  it('no longer changes is_active, needs a Super Admin, has no Live Sync bypass, and is audited', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, '../modules/google-sync/user-sync.ts'), 'utf8');
    expect(source).not.toMatch(/UPDATE\s+users/i);
    expect(source).not.toMatch(/values\.get\(/);
    expect(source).not.toMatch(/options\.force|force\?:/);

    const statusBefore = await query<{ id: string; is_active: boolean }>('SELECT id, is_active FROM users ORDER BY id');
    // sync.admin alone is no longer enough.
    expect((await request(app).post(api('/google-sync/sync-users')).set(auth(uadminToken)).send({ force: true })).status).toBe(403);
    // A Super Admin's call honours Live Sync OFF even with force:true.
    const res = await request(app).post(api('/google-sync/sync-users')).set(auth(adminToken)).send({ force: true });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ success: false, usersExported: 0, usersUpdatedFromSheet: 0 });
    expect(await query('SELECT id, is_active FROM users ORDER BY id')).toEqual(statusBefore);
    await new Promise((r) => setTimeout(r, 200));
    const audits = await query<{ result: string }>("SELECT result FROM audit_logs WHERE entity = 'user_directory' AND action = 'EXPORT'");
    expect(audits.map((a) => a.result)).toEqual(['FAILURE']);
  });
});
