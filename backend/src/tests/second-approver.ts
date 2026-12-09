/**
 * A second, independent HOD account for tests that raise a requisition and then need it approved.
 *
 * Owner rule (2026-12-01, domain/requisition-approval.ts): nobody approves their own requisition —
 * Super Admin included — so a test that raises as the admin approves as this HOD instead, exactly as
 * a real deployment must. One account per database; created on first use through the Users API.
 */
import request from 'supertest';
import type { Express } from 'express';

const EMPLOYEE_ID = 'T-2ND-HOD';
const PASSWORD = 'Approve@Test2026';
const cache = new WeakMap<Express, Promise<string>>();

async function create(app: Express, adminToken: string): Promise<string> {
  const auth = { Authorization: `Bearer ${adminToken}` };
  const roles = await request(app).get('/api/v1/roles').set(auth);
  const hodRoleId = (roles.body?.data ?? []).find((r: { code: string }) => r.code === 'HOD')?.id;
  if (!hodRoleId) throw new Error(`second approver: no HOD role (${roles.status})`);
  const made = await request(app).post('/api/v1/users').set(auth).send({
    employeeId: EMPLOYEE_ID, employeeName: 'Second Approver (test HOD)', designation: 'HOD',
    password: PASSWORD, roleIds: [hodRoleId], mustChangePassword: false,
  });
  if (made.status !== 201 && made.status !== 409) {
    throw new Error(`second approver: ${made.status} ${JSON.stringify(made.body).slice(0, 300)}`);
  }
  const login = await request(app).post('/api/v1/auth/login').send({ employeeId: EMPLOYEE_ID, password: PASSWORD });
  const token = login.body?.data?.accessToken as string | undefined;
  if (!token) throw new Error(`second approver: sign-in ${login.status} ${JSON.stringify(login.body).slice(0, 300)}`);
  return token;
}

/** Bearer token of an HOD who is not the admin; the same account for every call on this app. */
export function secondApproverToken(app: Express, adminToken: string): Promise<string> {
  let token = cache.get(app);
  if (!token) {
    token = create(app, adminToken);
    token.catch(() => cache.delete(app));
    cache.set(app, token);
  }
  return token;
}
