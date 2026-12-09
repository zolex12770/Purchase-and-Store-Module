/**
 * Integration tests — session-bound tokens and password management (p2-auth, migration 057).
 *
 *   1. Sign-in: a correct password opens a session whose access token names it (sid); a wrong
 *      one is refused.
 *   2. Session binding: a token without sid (every token issued before this change, and every
 *      token forged with the leaked secret) is refused with 401, and so is a non-numeric sub
 *      (it answered 500), a sid of a revoked session or of another user's session. A token
 *      without sid recovers through /auth/refresh; a refresh keeps the sid; sign-out ends it.
 *   3. Temporary password: shown once, never audited, forces a change, revokes sessions.
 *   4. Reset links: one-time, 30 minutes; expired / used / replaced links refused; only user
 *      administrators may create one; the reset revokes every session.
 *   5. Super Admin targets need a Super Admin; nobody acts on their own account.
 *   6. Revoke sessions, force change, unlock; the administrators' list.
 *   7. Password history: a recent password cannot be reused; expiry forces a change.
 *   8. Nothing secret reaches audit_logs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.BCRYPT_ROUNDS = '4';
process.env.AUTH_RATE_LIMIT_MAX = '500';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let authSecret = '';
let invalidatePolicy: () => void = () => {};
let invalidateAll: () => void = () => {};
let adminToken = '';
let adminId = 0;
let roles: { id: number; code: string }[] = [];
let permissions: { id: number; code: string }[] = [];

const BOOTSTRAP_PASSWORD = 'Admin@12345';
const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const roleId = (code: string) => roles.find((r) => r.code === code)!.id;
const permId = (code: string) => permissions.find((p) => p.code === code)!.id;
const decode = (t: string) => jwt.decode(t) as Json;

async function login(employeeId: string, password = PASSWORD) {
  return request(app).post(api('/auth/login')).send({ employeeId, password });
}
async function signIn(employeeId: string, password = PASSWORD): Promise<{ accessToken: string; cookie: string; user: Json }> {
  const res = await login(employeeId, password);
  expect(res.status).toBe(200);
  const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('zolex_refresh=')) ?? '';
  return { accessToken: res.body.data.accessToken, cookie: cookie.split(';')[0]!, user: res.body.data.user };
}
async function createUser(employeeId: string, roleCodes: string[], extra: Record<string, unknown> = {}) {
  const res = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `Auth ${employeeId}`, designation: 'test',
    password: PASSWORD, mustChangePassword: false, roleIds: roleCodes.map(roleId), ...extra,
  });
  expect(res.status).toBe(201);
  return Number(res.body.data.id);
}
async function createRole(code: string, codes: string[]) {
  const res = await request(app).post(api('/roles')).set(auth(adminToken))
    .send({ code, name: `Auth ${code}`, permissionIds: codes.map(permId) });
  expect(res.status).toBe(201);
  roles.push({ id: res.body.data.id, code });
}
async function setSetting(key: string, value: unknown) {
  const res = await request(app).put(api('/settings')).set(auth(adminToken)).send({ [key]: value });
  expect(res.status).toBe(200);
  invalidatePolicy();
  invalidateAll();
}

beforeAll(async () => {
  const { ensureStorageDirs, env } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  const policy = await import('../auth/policy.js');
  const mw = await import('../auth/middleware.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  authSecret = env.AUTH_SECRET;
  invalidatePolicy = policy.invalidateAuthPolicy;
  invalidateAll = () => mw.invalidateAuthState();
  app = createApp();
  adminToken = (await signIn('10221', BOOTSTRAP_PASSWORD)).accessToken;
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data;
  permissions = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((g: { permissions: { id: number; code: string }[] }) => g.permissions);
});

afterAll(async () => { await closeDb?.(); });

/* ── 1–2. Sign-in and session binding ───────────────────────────────────────── */

describe('sign-in and session-bound access tokens', () => {
  it('opens a session for the correct password only, and its token names the session', async () => {
    await createUser('T-AS-1', ['STORE_USER']);
    const wrong = await login('T-AS-1', 'Wrong@Pass2026');
    expect(wrong.status).toBe(401);
    expect(wrong.body.data).toBeUndefined();

    const ok = await signIn('T-AS-1');
    const claims = decode(ok.accessToken);
    expect(Number(claims.sid)).toBeGreaterThan(0);
    const session = await query<{ user_id: string; revoked_at: unknown }>('SELECT user_id, revoked_at FROM user_sessions WHERE id = $1', [claims.sid]);
    expect(Number(session[0]!.user_id)).toBe(Number(claims.sub));
    expect(session[0]!.revoked_at).toBeNull();
    expect((await request(app).get(api('/indents')).set(auth(ok.accessToken))).status).toBe(200);
  });

  it('refuses forged tokens: no sid, a non-numeric sub (401, not 500), a revoked or foreign session', async () => {
    const sign = (claims: Json) => jwt.sign(claims, authSecret, { issuer: 'zolex-erp', audience: 'zolex-erp-client', expiresIn: '1h' });
    // Exactly what the leaked-secret tokens look like: sub 1, every permission, no session.
    const noSid = sign({ sub: 1, employeeId: '10221', name: 'x', roles: ['SUPER_ADMIN'], permissions: ['*'], mustChangePassword: false });
    const r1 = await request(app).get(api('/users')).set(auth(noSid));
    expect(r1.status).toBe(401);
    expect(r1.body.error.code).toBe('AUTHENTICATION_ERROR');

    const nan = sign({ sub: 'NaN', sid: 1, employeeId: 'x', name: 'x', roles: [], permissions: [], mustChangePassword: false });
    const r2 = await request(app).get(api('/indents')).set(auth(nan));
    expect(r2.status).toBe(401);
    const r2b = await request(app).get(api('/auth/me')).set(auth(sign({ sub: 'abc', sid: 'x' })));
    expect(r2b.status).toBe(401);

    // A real session id, but of another account: refused.
    const other = await signIn('T-AS-1');
    const foreign = sign({ sub: adminId, sid: decode(other.accessToken).sid, employeeId: '10221', name: 'x', roles: ['SUPER_ADMIN'], permissions: ['*'], mustChangePassword: false });
    expect((await request(app).get(api('/users')).set(auth(foreign))).status).toBe(401);

    // A guessed sid that does not exist.
    const ghost = sign({ sub: adminId, sid: 999999, employeeId: '10221', name: 'x', roles: [], permissions: [], mustChangePassword: false });
    expect((await request(app).get(api('/users')).set(auth(ghost))).status).toBe(401);

    // The right account and a live session id (ids are sequential, so guessable): still refused
    // without the session's access key, or with a wrong one.
    const { iat: _iat, exp: _exp, iss: _iss, aud: _aud, ...live } = decode(other.accessToken);
    expect(typeof live.sk).toBe('string');
    const { sk: _sk, ...keylessClaims } = live;
    expect((await request(app).get(api('/indents')).set(auth(sign(keylessClaims)))).status).toBe(401);
    expect((await request(app).get(api('/indents')).set(auth(sign({ ...live, sk: 'A'.repeat(24) })))).status).toBe(401);
    expect((await request(app).get(api('/indents')).set(auth(sign(live)))).status).toBe(200);
    // The key is stored only encrypted.
    const row = await query<{ access_key_enc: string }>('SELECT access_key_enc FROM user_sessions WHERE id = $1', [live.sid]);
    expect(row[0]!.access_key_enc).not.toContain(live.sk);
  });

  it('a token issued before session binding recovers through /auth/refresh; refresh keeps the sid; logout ends it', async () => {
    const s = await signIn('T-AS-1');
    const claims = decode(s.accessToken);
    const legacy = jwt.sign(
      { sub: claims.sub, employeeId: claims.employeeId, name: claims.name, roles: claims.roles, permissions: claims.permissions, mustChangePassword: false },
      authSecret, { issuer: 'zolex-erp', audience: 'zolex-erp-client', expiresIn: '1h' },
    );
    expect((await request(app).get(api('/indents')).set(auth(legacy))).status).toBe(401);

    const refreshed = await request(app).post(api('/auth/refresh')).set('Cookie', s.cookie);
    expect(refreshed.status).toBe(200);
    const fresh = refreshed.body.data.accessToken as string;
    expect(decode(fresh).sid).toBe(claims.sid);
    expect((await request(app).get(api('/indents')).set(auth(fresh))).status).toBe(200);
    // The token from before the refresh still works (other tabs), and the old refresh token is
    // single-use: once its grace period is over, presenting it again fails.
    expect((await request(app).get(api('/indents')).set(auth(s.accessToken))).status).toBe(200);
    await query(`UPDATE user_sessions SET rotated_at = now() - interval '5 minutes' WHERE id = $1`, [claims.sid]);
    expect((await request(app).post(api('/auth/refresh')).set('Cookie', s.cookie)).status).toBe(401);

    const newCookie = ([] as string[]).concat(refreshed.headers['set-cookie'] ?? []).find((c) => c.startsWith('zolex_refresh='))!.split(';')[0]!;
    const out = await request(app).post(api('/auth/logout')).set('Cookie', newCookie);
    expect(out.status).toBe(200);
    expect((await request(app).get(api('/indents')).set(auth(fresh))).status).toBe(401);
  });

  it('a session opened before this release (no access key, never rotated) is upgraded at its next refresh', async () => {
    const s = await signIn('T-AS-1');
    const sid = decode(s.accessToken).sid;
    // What every live session looks like right after deployment.
    await query('UPDATE user_sessions SET access_key_enc = NULL, previous_token_hash = NULL, rotated_at = NULL WHERE id = $1', [sid]);
    const { invalidateAuthState } = await import('../auth/middleware.js');
    invalidateAuthState();
    expect((await request(app).get(api('/indents')).set(auth(s.accessToken))).status).toBe(401);
    const refreshed = await request(app).post(api('/auth/refresh')).set('Cookie', s.cookie);
    expect(refreshed.status).toBe(200);
    const token = refreshed.body.data.accessToken as string;
    expect(decode(token).sid).toBe(sid);
    expect((await request(app).get(api('/indents')).set(auth(token))).status).toBe(200);
    const row = await query<{ access_key_enc: string | null }>('SELECT access_key_enc FROM user_sessions WHERE id = $1', [sid]);
    expect(row[0]!.access_key_enc).toBeTruthy();
  });

  it('two refreshes presenting the same token at once share the session instead of failing', async () => {
    const s = await signIn('T-AS-1');
    const [a, b] = await Promise.all([
      request(app).post(api('/auth/refresh')).set('Cookie', s.cookie),
      request(app).post(api('/auth/refresh')).set('Cookie', s.cookie),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(decode(a.body.data.accessToken).sid).toBe(decode(b.body.data.accessToken).sid);
  });
});

/* ── 3. Temporary passwords ─────────────────────────────────────────────────── */

describe('temporary passwords', () => {
  let userAdminToken = '';
  beforeAll(async () => {
    await createRole('T_AS_USERADMIN', ['user.view', 'user.edit']);
    await createUser('T-AS-UADM', ['T_AS_USERADMIN']);
    userAdminToken = (await signIn('T-AS-UADM')).accessToken;
  });

  it('is generated by the server, shown once, revokes sessions and must be changed at sign-in', async () => {
    const id = await createUser('T-AS-TMP', ['STORE_USER']);
    const before = await signIn('T-AS-TMP');

    const res = await request(app).post(api(`/admin/security/users/${id}/temporary-password`)).set(auth(userAdminToken));
    expect(res.status).toBe(200);
    const temp = res.body.data.temporaryPassword as string;
    expect(temp).toMatch(/^.{16}$/);
    expect(res.headers['cache-control']).toBe('no-store');
    // The old session ended at once.
    expect((await request(app).get(api('/indents')).set(auth(before.accessToken))).status).toBe(401);
    // The old password no longer works; the temporary one does, but only to change it.
    expect((await login('T-AS-TMP')).status).toBe(401);
    const tmp = await signIn('T-AS-TMP', temp);
    expect(tmp.user.mustChangePassword).toBe(true);
    const blocked = await request(app).get(api('/indents')).set(auth(tmp.accessToken));
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const changed = await request(app).post(api('/auth/change-password')).set(auth(tmp.accessToken))
      .send({ currentPassword: temp, newPassword: 'Fresh@Pass2026' });
    expect(changed.status).toBe(200);
    const after = await signIn('T-AS-TMP', 'Fresh@Pass2026');
    expect(after.user.mustChangePassword).toBe(false);
    expect((await request(app).get(api('/indents')).set(auth(after.accessToken))).status).toBe(200);

    // Never stored or audited in clear.
    const leaks = await query(`SELECT id FROM audit_logs WHERE concat_ws(' ', message, before_data::text, after_data::text, entity_label) LIKE $1`, [`%${temp}%`]);
    expect(leaks).toHaveLength(0);
    const audited = await query<{ message: string }>(`SELECT message FROM audit_logs WHERE entity = 'user' AND entity_id = $1 AND action = 'PASSWORD_RESET'`, [String(id)]);
    expect(audited.some((a) => /Temporary password generated/.test(a.message))).toBe(true);
  });

  it('a user without user.edit cannot generate one, and anonymous callers are refused', async () => {
    const id = await createUser('T-AS-TMP2', ['STORE_USER']);
    const store = await signIn('T-AS-TMP2');
    expect((await request(app).post(api(`/admin/security/users/${id}/temporary-password`)).set(auth(store.accessToken))).status).toBe(403);
    expect((await request(app).post(api(`/admin/security/users/${id}/temporary-password`))).status).toBe(401);
  });

  it('only a Super Admin may act on a Super Admin account, and nobody on their own', async () => {
    const saId = await createUser('T-AS-SA', ['SUPER_ADMIN']);
    for (const action of ['temporary-password', 'reset-link', 'revoke-sessions', 'force-password-change', 'unlock', 'reset-2fa']) {
      const r = await request(app).post(api(`/admin/security/users/${saId}/${action}`)).set(auth(userAdminToken));
      expect(r.status, action).toBe(403);
    }
    const bySa = await request(app).post(api(`/admin/security/users/${saId}/temporary-password`)).set(auth(adminToken));
    expect(bySa.status).toBe(200);
    const self = await request(app).post(api(`/admin/security/users/${adminId}/revoke-sessions`)).set(auth(adminToken));
    expect(self.status).toBe(422);
  });
});

/* ── 4. Reset links ─────────────────────────────────────────────────────────── */

describe('one-time password reset links', () => {
  const tokenOf = (url: string) => new URL(url).searchParams.get('token')!;

  it('sets the password once, revokes sessions, and is refused when used, replaced or expired', async () => {
    const id = await createUser('T-AS-RST', ['STORE_USER']);
    const session = await signIn('T-AS-RST');

    const link = await request(app).post(api(`/admin/security/users/${id}/reset-link`)).set(auth(adminToken));
    expect(link.status).toBe(200);
    const token = tokenOf(link.body.data.resetUrl);
    expect(token.length).toBeGreaterThan(30);
    // Stored only as an HMAC.
    const stored = await query<{ token_hash: string }>('SELECT token_hash FROM password_reset_tokens WHERE user_id = $1', [id]);
    expect(stored[0]!.token_hash).not.toContain(token);

    const valid = await request(app).post(api('/auth/reset-password/validate')).send({ token });
    expect(valid.body.data.valid).toBe(true);
    expect(valid.body.data.employeeId).toBe('T-AS-RST');

    const weak = await request(app).post(api('/auth/reset-password')).send({ token, newPassword: 'short' });
    expect(weak.status).toBe(422);

    const done = await request(app).post(api('/auth/reset-password')).send({ token, newPassword: 'Reset@Pass2026' });
    expect(done.status).toBe(200);
    expect((await request(app).get(api('/indents')).set(auth(session.accessToken))).status).toBe(401);
    expect((await signIn('T-AS-RST', 'Reset@Pass2026')).user.mustChangePassword).toBe(false);

    const again = await request(app).post(api('/auth/reset-password')).send({ token, newPassword: 'Other@Pass2026' });
    expect(again.status).toBe(422);
    expect(again.body.error.details.reason).toBe('USED');
    expect((await request(app).post(api('/auth/reset-password/validate')).send({ token })).body.data.reason).toBe('USED');

    // A newer link replaces the older one.
    const first = tokenOf((await request(app).post(api(`/admin/security/users/${id}/reset-link`)).set(auth(adminToken))).body.data.resetUrl);
    const second = tokenOf((await request(app).post(api(`/admin/security/users/${id}/reset-link`)).set(auth(adminToken))).body.data.resetUrl);
    expect((await request(app).post(api('/auth/reset-password')).send({ token: first, newPassword: 'Other@Pass2026' })).body.error.details.reason).toBe('REVOKED');

    // An expired link is refused.
    await query(`UPDATE password_reset_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`, [id]);
    const expired = await request(app).post(api('/auth/reset-password')).send({ token: second, newPassword: 'Other@Pass2026' });
    expect(expired.status).toBe(422);
    expect(expired.body.error.details.reason).toBe('EXPIRED');

    const bogus = await request(app).post(api('/auth/reset-password')).send({ token: 'x'.repeat(43), newPassword: 'Other@Pass2026' });
    expect(bogus.body.error.details.reason).toBe('INVALID');

    // Nothing secret in the trail.
    for (const t of [token, first, second]) {
      const leaks = await query(`SELECT id FROM audit_logs WHERE concat_ws(' ', message, before_data::text, after_data::text) LIKE $1`, [`%${t}%`]);
      expect(leaks).toHaveLength(0);
    }
  });

  it('only user administrators can create a link', async () => {
    const id = await createUser('T-AS-RST2', ['STORE_USER']);
    const store = await signIn('T-AS-RST2');
    expect((await request(app).post(api(`/admin/security/users/${id}/reset-link`)).set(auth(store.accessToken))).status).toBe(403);
  });
});

/* ── 6. Revoke, force change, unlock, list ──────────────────────────────────── */

describe('session and lockout administration', () => {
  it('revoking sessions ends every access token of the account at once', async () => {
    const id = await createUser('T-AS-REV', ['STORE_USER']);
    const a = await signIn('T-AS-REV');
    const b = await signIn('T-AS-REV');
    expect((await request(app).get(api('/indents')).set(auth(a.accessToken))).status).toBe(200);
    const res = await request(app).post(api(`/admin/security/users/${id}/revoke-sessions`)).set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data.sessionsRevoked).toBe(2);
    expect((await request(app).get(api('/indents')).set(auth(a.accessToken))).status).toBe(401);
    expect((await request(app).get(api('/indents')).set(auth(b.accessToken))).status).toBe(401);
    expect((await request(app).post(api('/auth/refresh')).set('Cookie', b.cookie)).status).toBe(401);
  });

  it('force change blocks the next request; unlock clears a lockout; the list reports both', async () => {
    const id = await createUser('T-AS-FRC', ['STORE_USER']);
    const s = await signIn('T-AS-FRC');
    expect((await request(app).post(api(`/admin/security/users/${id}/force-password-change`)).set(auth(adminToken))).status).toBe(200);
    const blocked = await request(app).get(api('/indents')).set(auth(s.accessToken));
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    await query(`UPDATE users SET failed_login_count = 3, locked_until = now() + interval '10 minutes' WHERE id = $1`, [id]);
    const list = await request(app).get(api('/admin/security/passwords?search=T-AS-FRC')).set(auth(adminToken));
    expect(list.status).toBe(200);
    const row = (list.body.data as Json[]).find((r) => r.id === id)!;
    expect(row).toMatchObject({ employeeId: 'T-AS-FRC', isActive: true, mustChangePassword: true, failedLoginCount: 3 });
    expect(row.lockedUntil).not.toBeNull();
    expect(row.activeSessions).toBeGreaterThanOrEqual(1);
    expect(row).toHaveProperty('passwordChangedAt');
    expect(row).toHaveProperty('lastResetAt');

    expect((await login('T-AS-FRC')).status).toBe(401); // locked
    expect((await request(app).post(api(`/admin/security/users/${id}/unlock`)).set(auth(adminToken))).status).toBe(200);
    expect((await login('T-AS-FRC')).status).toBe(200);
    const after = await query<{ failed_login_count: number; locked_until: unknown }>('SELECT failed_login_count, locked_until FROM users WHERE id = $1', [id]);
    expect(after[0]).toMatchObject({ failed_login_count: 0, locked_until: null });
  });
});

/* ── 7. Password history and expiry ─────────────────────────────────────────── */

describe('password history and expiry', () => {
  it('refuses a password used recently, and accepts it again once it is out of the history', async () => {
    await createUser('T-AS-HIS', ['STORE_USER']);
    const change = async (from: string, to: string) => {
      const s = await signIn('T-AS-HIS', from);
      return request(app).post(api('/auth/change-password')).set(auth(s.accessToken)).send({ currentPassword: from, newPassword: to });
    };
    expect((await change(PASSWORD, 'Second@Pass2026')).status).toBe(200);
    const reuse = await change('Second@Pass2026', PASSWORD);
    expect(reuse.status).toBe(422);
    expect(reuse.body.error.message).toMatch(/used this password recently/);

    await setSetting('auth.password_history_count', 1);
    expect((await change('Second@Pass2026', PASSWORD)).status).toBe(200);
    await setSetting('auth.password_history_count', 5);
    const rows = await query('SELECT id FROM password_history WHERE user_id = (SELECT id FROM users WHERE employee_id = $1)', ['T-AS-HIS']);
    expect(rows.length).toBe(2);
  });

  it('the reset link applies the history too', async () => {
    const id = await createUser('T-AS-HIS2', ['STORE_USER']);
    const s = await signIn('T-AS-HIS2');
    expect((await request(app).post(api('/auth/change-password')).set(auth(s.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: 'Second@Pass2026' })).status).toBe(200);
    const url = (await request(app).post(api(`/admin/security/users/${id}/reset-link`)).set(auth(adminToken))).body.data.resetUrl;
    const res = await request(app).post(api('/auth/reset-password')).send({ token: new URL(url).searchParams.get('token'), newPassword: PASSWORD });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/used this password recently/);
  });

  it('an expired password must be changed at sign-in while expiry is on', async () => {
    const id = await createUser('T-AS-EXP', ['STORE_USER']);
    await query(`UPDATE users SET password_changed_at = now() - interval '40 days' WHERE id = $1`, [id]);
    expect((await signIn('T-AS-EXP')).user.mustChangePassword).toBe(false);
    await setSetting('auth.password_max_age_days', 30);
    try {
      const s = await signIn('T-AS-EXP');
      expect(s.user.mustChangePassword).toBe(true);
      const list = await request(app).get(api('/admin/security/passwords?search=T-AS-EXP')).set(auth(adminToken));
      expect((list.body.data as Json[])[0]!.passwordExpired).toBe(true);
    } finally {
      await setSetting('auth.password_max_age_days', 0);
    }
  });
});
