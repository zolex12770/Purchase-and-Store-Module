/**
 * Requisition approval rights (owner, 2026-12-01; domain/requisition-approval.ts, migration 075).
 *
 *   - Their own requisition (raised by them or for them) may be approved, rejected or returned only by
 *     an HOD, an Admin (system.admin) or a Super Admin (owner, second instruction of 2026-12-01); anyone
 *     else — an explicitly authorised non-HOD included — is refused with the exact message.
 *   - Every active HOD may decide a requisition someone else raised, whatever its department: HOD A's
 *     is decided by HOD B and vice versa; an HOD with no department sees and decides both.
 *   - Every eligible HOD sees the pending requisitions (others' and their own) in "Waiting for my approval".
 *   - A user who is not an HOD (EMPLOYEE role only) cannot, unless explicitly granted the right.
 *   - Rejection needs a reason; each decision records the approver's name, employee ID, time, decision
 *     and basis; an approved requisition goes on to the store queue (the next stage).
 *   - The list and detail tell the screens exactly what the API will accept.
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

const SELF_MSG = 'You cannot approve your own Requisition. Approval must be performed by another authorized HOD.';
let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
const tok: Record<string, string> = {};
const uid: Record<string, number> = {};
let itemId = 0;
let ccId = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200 && res.body?.data?.accessToken) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}
const raise = async (who: string, extra: Json = {}) => {
  const res = await request(app).post('/api/v1/requisitions').set(auth(tok[who]!)).send({
    costCentreId: ccId, submit: true, lines: [{ itemId, requestedQty: 1 }], ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as number;
};
const act = (who: string, id: number, action: 'approve' | 'reject' | 'return', reason?: string) =>
  request(app).post(`/api/v1/requisitions/${id}/${action}`).set(auth(tok[who]!)).send(reason ? { reason } : {});
const pendingIds = async (who: string) => {
  const r = await request(app).get('/api/v1/requisitions?view=hod-pending&pageSize=200').set(auth(tok[who]!));
  expect(r.status).toBe(200);
  return (r.body.data as Json[]).map((x) => Number(x.id));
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
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  // These tests are about approval rights, not stock: the Zero Live Stock rule is covered elsewhere.
  await query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
  app = createApp();
  tok.SUPER = await signIn('10221', ['Admin@12345']);
  const me = await request(app).get('/api/v1/auth/me').set(auth(tok.SUPER));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(tok.SUPER)).send({ currentPassword: 'Admin@12345', newPassword: 'Zolex@Test2026' });
    tok.SUPER = await signIn('10221', ['Zolex@Test2026']);
  }
  uid.SUPER = Number((await query<{ id: string }>("SELECT id FROM users WHERE employee_id = '10221'"))[0]!.id);
  const mk = async (category: string, code: string, name: string) => {
    const res = await request(app).post(`/api/v1/lookups/${category}`).set(auth(tok.SUPER)).send({ code, name });
    expect(res.status).toBe(201);
    return res.body.data.id as number;
  };
  ccId = await mk('COST_CENTRE', 'TAPR-CC', 'Approval Test CC');
  const deptA = await mk('DEPARTMENT', 'TAPR-A', 'Approval Dept A');
  const deptB = await mk('DEPARTMENT', 'TAPR-B', 'Approval Dept B');
  const uom = (await query<{ id: string }>("SELECT id FROM lookups WHERE category = 'UOM' AND deleted_at IS NULL ORDER BY id LIMIT 1"))[0]!.id;
  itemId = Number((await query<{ id: string }>("INSERT INTO items (item_code, item_description, uom_id) VALUES ('TAPR-ITEM', 'Approval test item', $1) RETURNING id", [uom]))[0]!.id);

  const roles = await request(app).get('/api/v1/roles').set(auth(tok.SUPER));
  const roleId = (code: string) => roles.body.data.find((r: Json) => r.code === code)?.id;
  expect(roleId('HOD'), 'migration 075 creates the HOD role on a new database').toBeTruthy();
  const users: Array<[string, string, string, number | null]> = [
    ['HOD_A', 'T-APR-HODA', 'HOD', deptA],
    ['HOD_B', 'T-APR-HODB', 'HOD', deptB],
    ['HOD_C', 'T-APR-HODC', 'HOD', null],
    ['HOD_X', 'T-APR-HODX', 'HOD', deptA],      // deactivated below
    ['EMP', 'T-APR-EMP', 'EMPLOYEE', deptA],
    ['EMP_GRANT', 'T-APR-EMPG', 'EMPLOYEE', deptB],
    ['ADMIN', 'T-APR-ADMIN', 'EMPLOYEE', deptB],  // an Admin: system.admin granted below, not a Super Admin
  ];
  for (const [key, employeeId, role, dept] of users) {
    const res = await request(app).post('/api/v1/users').set(auth(tok.SUPER)).send({
      employeeId, employeeName: `Approval ${key}`, designation: role, password: 'Approve@Test2026',
      roleIds: [roleId(role)], mustChangePassword: false, ...(dept ? { departmentId: dept } : {}),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    uid[key] = Number(res.body.data.id);
  }
  // An explicit, recorded authorisation for one employee who is not an HOD.
  const permId = (await query<{ id: string }>("SELECT id FROM permissions WHERE code = 'requisition.approve'"))[0]!.id;
  await query(
    `INSERT INTO user_permission_overrides (user_id, permission_id, effect, reason, created_by)
     VALUES ($1, $2, 'GRANT', 'Acting HOD during leave', $3)`, [uid.EMP_GRANT, permId, uid.SUPER],
  );
  const adminPermId = (await query<{ id: string }>("SELECT id FROM permissions WHERE code = 'system.admin'"))[0]!.id;
  await query(
    `INSERT INTO user_permission_overrides (user_id, permission_id, effect, reason, created_by)
     VALUES ($1, $2, 'GRANT', 'Plant administrator', $3)`, [uid.ADMIN, adminPermId, uid.SUPER],
  );
  for (const key of ['HOD_A', 'HOD_B', 'HOD_C', 'HOD_X', 'EMP', 'EMP_GRANT', 'ADMIN']) {
    tok[key] = await signIn(`T-APR-${key === 'EMP_GRANT' ? 'EMPG' : key.replace('_', '')}`, ['Approve@Test2026']);
  }
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

const lastAudit = async (id: number, action: string) => (await query<Json>(
  `SELECT after_data FROM audit_logs WHERE entity = 'requisition' AND entity_id = $1 AND action = $2 ORDER BY id DESC LIMIT 1`,
  [String(id), action],
))[0]?.after_data as Json | undefined;

describe('own requisitions: an HOD, Admin or Super Admin may decide them; nobody else', () => {
  it('an HOD approves their own requisition; it is offered to them, recorded and audited as a self-decision', async () => {
    const id = await raise('HOD_A');
    expect(await pendingIds('HOD_A')).toContain(id);
    const before = await request(app).get(`/api/v1/requisitions/${id}`).set(auth(tok.HOD_A!));
    expect(before.body.data).toMatchObject({ viewerMayDecide: true, viewerDecisionBlockedReason: null });
    const a = await act('HOD_A', id, 'approve');
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const d = await request(app).get(`/api/v1/requisitions/${id}`).set(auth(tok.SUPER));
    expect(d.body.data.status).toBe('APPROVED');
    expect((d.body.data.approvals as Json[]).find((x) => x.action === 'APPROVE'))
      .toMatchObject({ actor_code: 'T-APR-HODA', actor_basis: 'HOD_ROLE' });
    expect(await lastAudit(id, 'APPROVE')).toMatchObject({ selfDecision: true, approverBasis: 'HOD_ROLE' });
  });

  it('an HOD may also reject or return their own (with a reason)', async () => {
    const r = await raise('HOD_B');
    expect((await act('HOD_B', r, 'reject')).status).toBe(422);
    expect((await act('HOD_B', r, 'reject', 'Raised by mistake')).status).toBe(200);
    const t = await raise('HOD_B');
    expect((await act('HOD_B', t, 'return', 'Wrong quantity')).status).toBe(200);
  });

  it('a Super Admin approves their own requisition', async () => {
    const id = await raise('SUPER');
    const a = await act('SUPER', id, 'approve');
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(await lastAudit(id, 'APPROVE')).toMatchObject({ selfDecision: true, approverBasis: 'SUPER_ADMIN' });
  });

  it('an Admin (system.admin, not Super Admin) approves their own department requisition, not another department\'s', async () => {
    const own = await raise('ADMIN');
    expect((await act('ADMIN', own, 'approve')).status).toBe(200);
    expect(await lastAudit(own, 'APPROVE')).toMatchObject({ selfDecision: true, approverBasis: 'ADMIN' });
    const otherDept = await raise('HOD_A');
    expect(await pendingIds('ADMIN')).not.toContain(otherDept);
    expect((await act('ADMIN', otherDept, 'approve')).status).toBe(403);
  });

  it('an explicitly authorised user who is not an HOD cannot decide their own; the department HOD must', async () => {
    const id = await raise('EMP_GRANT');
    const a = await act('EMP_GRANT', id, 'approve');
    expect(a.status).toBe(422);
    expect(a.body.error.message).toBe(SELF_MSG);
    expect((await act('EMP_GRANT', id, 'reject', 'my own')).status).toBe(422);
    expect(await pendingIds('EMP_GRANT')).not.toContain(id);
    const d = await request(app).get(`/api/v1/requisitions/${id}`).set(auth(tok.EMP_GRANT!));
    expect(d.body.data).toMatchObject({ status: 'PENDING_APPROVAL', viewerMayDecide: false, viewerDecisionBlockedReason: SELF_MSG });
    expect((await act('HOD_B', id, 'approve')).status).toBe(200);
  });

  it('an employee who is no approver cannot decide their own requisition', async () => {
    const id = await raise('EMP');
    expect((await act('EMP', id, 'approve')).status).toBe(403);
    const st = await query<Json>('SELECT status FROM requisition_headers WHERE id = $1', [id]);
    expect(st[0]!.status).toBe('PENDING_APPROVAL');
  });

  it('a requisition raised FOR an HOD (on their behalf) may be approved by that HOD', async () => {
    const id = await raise('SUPER', { requesterUserId: uid.HOD_B });
    expect((await act('HOD_B', id, 'approve')).status).toBe(200);
  });
});

describe('department-wise HOD scoping: each department sees and decides only its own requisitions', () => {
  it('Dept A employee raises -> Dept A HOD sees and approves; Dept B HOD does not see it and gets 403', async () => {
    const id = await raise('EMP');
    expect(await pendingIds('HOD_A')).toContain(id);
    expect(await pendingIds('HOD_B')).not.toContain(id);
    expect(await pendingIds('HOD_C')).not.toContain(id);

    const cross = await act('HOD_B', id, 'approve');
    expect(cross.status).toBe(403);
    const dCross = await request(app).get(`/api/v1/requisitions/${id}`).set(auth(tok.HOD_B!));
    expect(dCross.body.data.viewerMayDecide).toBe(false);

    const res = await act('HOD_A', id, 'approve');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = await request(app).get(`/api/v1/requisitions/${id}`).set(auth(tok.HOD_A!));
    expect(d.body.data.status).toBe('APPROVED');
    expect(Number(d.body.data.hod_decided_by)).toBe(uid.HOD_A);
    const decision = (d.body.data.approvals as Json[]).find((x) => x.action === 'APPROVE')!;
    expect(decision).toMatchObject({ actor_name: 'Approval HOD_A', actor_code: 'T-APR-HODA', actor_basis: 'HOD_ROLE', to_status: 'APPROVED' });
    expect(new Date(decision.created_at).getTime()).toBeGreaterThan(0);
    const store = await request(app).get('/api/v1/requisitions?view=store-queue&pageSize=200').set(auth(tok.SUPER));
    expect((store.body.data as Json[]).map((x) => Number(x.id))).toContain(id);
  });

  it('HOD A cannot decide Dept B requisition; HOD B can', async () => {
    const id = await raise('HOD_B');
    expect(await pendingIds('HOD_A')).not.toContain(id);
    expect(await pendingIds('HOD_B')).toContain(id);
    expect((await act('HOD_A', id, 'approve')).status).toBe(403);
    expect((await act('HOD_B', id, 'approve')).status).toBe(200);
  });

  it('list rows mark viewer_may_decide strictly within each HOD\'s authorized department', async () => {
    const fromA = await raise('HOD_A');
    const fromB = await raise('HOD_B');
    const listA = await request(app).get('/api/v1/requisitions?pageSize=200').set(auth(tok.HOD_A!));
    const rowA = (id: number) => (listA.body.data as Json[]).find((x) => Number(x.id) === id)!;
    expect(rowA(fromA).viewer_may_decide).toBe(true);
    expect(rowA(fromB).viewer_may_decide).toBe(false);

    const listB = await request(app).get('/api/v1/requisitions?pageSize=200').set(auth(tok.HOD_B!));
    const rowB = (id: number) => (listB.body.data as Json[]).find((x) => Number(x.id) === id)!;
    expect(rowB(fromA).viewer_may_decide).toBe(false);
    expect(rowB(fromB).viewer_may_decide).toBe(true);

    const emp = await request(app).get('/api/v1/requisitions?pageSize=200').set(auth(tok.EMP!));
    expect((emp.body.data as Json[]).every((x) => x.viewer_may_decide === false)).toBe(true);
  });

  it('rejection needs a reason, and the reason is recorded', async () => {
    const id = await raise('EMP');
    expect((await act('HOD_A', id, 'reject')).status).toBe(422);
    const res = await act('HOD_A', id, 'reject', 'Not required this month');
    expect(res.status).toBe(200);
    const d = await request(app).get(`/api/v1/requisitions/${id}`).set(auth(tok.SUPER));
    expect(d.body.data.status).toBe('REJECTED');
    const decision = (d.body.data.approvals as Json[]).find((x) => x.action === 'REJECT')!;
    expect(decision).toMatchObject({ reason: 'Not required this month', actor_code: 'T-APR-HODA' });
  });
});

describe('who is not an approver', () => {
  it('an employee who is not an HOD cannot approve and sees nothing to approve', async () => {
    const id = await raise('HOD_B');
    const res = await act('EMP', id, 'approve');
    expect(res.status).toBe(403);
    expect(await pendingIds('EMP')).toEqual([]);
    const d = await request(app).get(`/api/v1/requisitions/${id}`).set(auth(tok.EMP!));
    expect(d.body.data.viewerMayDecide).toBe(false);
  });

  it('…unless explicitly authorised for that department (user-wise grant of requisition.approve)', async () => {
    const id = await raise('HOD_B');
    expect(await pendingIds('EMP_GRANT')).toContain(id);
    const res = await act('EMP_GRANT', id, 'approve');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = await request(app).get(`/api/v1/requisitions/${id}`).set(auth(tok.SUPER));
    expect((d.body.data.approvals as Json[]).find((x) => x.action === 'APPROVE')).toMatchObject({ actor_basis: 'USER_GRANT' });
  });

  it('a deactivated HOD cannot approve', async () => {
    const id = await raise('HOD_A');
    await query('UPDATE users SET is_active = FALSE WHERE id = $1', [uid.HOD_X]);
    const res = await act('HOD_X', id, 'approve');
    expect(res.status).not.toBe(200);
    const st = await query<Json>('SELECT status FROM requisition_headers WHERE id = $1', [id]);
    expect(st[0]!.status).toBe('PENDING_APPROVAL');
  });

  it('a Super Admin may decide any department\'s requisition', async () => {
    const id = await raise('HOD_A');
    const res = await act('SUPER', id, 'approve');
    expect(res.status).toBe(200);
  });
});
