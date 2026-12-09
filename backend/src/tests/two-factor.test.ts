/**
 * Integration tests — TOTP two-factor authentication and recovery codes (p2-auth, migration 057).
 *
 *   1. TOTP per RFC 6238 (the RFC's own SHA-1 test vectors), base32 round trip, secret encryption.
 *   2. Enrolment: set-up returns an otpauth URI; 2FA turns on only after a correct code, and the
 *      ten recovery codes are returned once; the secret is stored encrypted.
 *   3. Sign-in: the password alone opens no session; the code completes it; a wrong code is
 *      refused; the same code twice is refused (replay); a challenge works once and expires;
 *      five wrong codes end the challenge and lock the second factor; unlock clears it.
 *   4. Recovery codes work once; regenerating needs a code and replaces them.
 *   5. Disabling needs the password and a code; afterwards the password alone signs in.
 *   6. Administrators: list and reset (Super Admin targets need a Super Admin).
 *   7. auth.2fa_required_roles: an account that must enrol reaches only the enrolment routes.
 *   8. No secret, code or recovery code in audit_logs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.BCRYPT_ROUNDS = '4';
process.env.AUTH_RATE_LIMIT_MAX = '500';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Totp = typeof import('../auth/totp.js');
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let totp: Totp;
let invalidatePolicy: () => void = () => {};
let invalidateAll: () => void = () => {};
let adminToken = '';
let roles: { id: number; code: string }[] = [];
let permissions: { id: number; code: string }[] = [];
const secretsSeen: string[] = [];

const BOOTSTRAP_PASSWORD = 'Admin@12345';
const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const roleId = (code: string) => roles.find((r) => r.code === code)!.id;
const permId = (code: string) => permissions.find((p) => p.code === code)!.id;

async function login(employeeId: string, password = PASSWORD) {
  return request(app).post(api('/auth/login')).send({ employeeId, password });
}
async function signIn(employeeId: string, password = PASSWORD): Promise<Json> {
  const res = await login(employeeId, password);
  expect(res.status).toBe(200);
  expect(res.body.data.accessToken).toBeTruthy();
  return res.body.data;
}
async function createUser(employeeId: string, roleCodes: string[]) {
  const res = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `TwoFactor ${employeeId}`, designation: 'test',
    password: PASSWORD, mustChangePassword: false, roleIds: roleCodes.map(roleId),
  });
  expect(res.status).toBe(201);
  return Number(res.body.data.id);
}
const codeNow = (secret: string, offset = 0) => totp.totpAt(secret, totp.currentStep() + offset);
/** Lets the next code of the current step be used again (tests cannot wait 30 s). */
const forgetLastStep = (userId: number) => query('UPDATE user_two_factor SET last_used_step = NULL WHERE user_id = $1', [userId]);

/** Enrols `token`'s account; returns the base32 secret and the recovery codes. */
async function enrol(token: string): Promise<{ secret: string; recoveryCodes: string[] }> {
  const setup = await request(app).post(api('/me/2fa/setup')).set(auth(token));
  expect(setup.status).toBe(200);
  const secret = setup.body.data.secret as string;
  secretsSeen.push(secret);
  const verified = await request(app).post(api('/me/2fa/verify-setup')).set(auth(token)).send({ code: codeNow(secret) });
  expect(verified.status).toBe(200);
  const recoveryCodes = verified.body.data.recoveryCodes as string[];
  secretsSeen.push(...recoveryCodes);
  return { secret, recoveryCodes };
}

async function challengeFor(employeeId: string): Promise<string> {
  const res = await login(employeeId);
  expect(res.status).toBe(200);
  expect(res.body.data.twoFactorRequired).toBe(true);
  expect(res.body.data.accessToken).toBeUndefined();
  return res.body.data.challengeToken as string;
}
const complete = (challengeToken: string, body: Json) =>
  request(app).post(api('/auth/login/2fa')).send({ challengeToken, ...body });

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  const policy = await import('../auth/policy.js');
  const mw = await import('../auth/middleware.js');
  totp = await import('../auth/totp.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  invalidatePolicy = policy.invalidateAuthPolicy;
  invalidateAll = () => mw.invalidateAuthState();
  app = createApp();
  adminToken = (await signIn('10221', BOOTSTRAP_PASSWORD)).accessToken;
  roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data;
  permissions = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((g: { permissions: { id: number; code: string }[] }) => g.permissions);
});

afterAll(async () => { await closeDb?.(); });

/* ── 1. Primitives ──────────────────────────────────────────────────────────── */

describe('TOTP primitives', () => {
  it('matches the RFC 6238 SHA-1 test vectors (last six digits) and round-trips base32', () => {
    const secret = totp.base32Encode(Buffer.from('12345678901234567890'));
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(totp.base32Decode(secret).toString()).toBe('12345678901234567890');
    // RFC 6238 Appendix B: T = 59 s -> 94287082, 1111111109 -> 07081804, 1234567890 -> 89005924.
    expect(totp.totpAt(secret, Math.floor(59 / 30))).toBe('287082');
    expect(totp.totpAt(secret, Math.floor(1111111109 / 30))).toBe('081804');
    expect(totp.totpAt(secret, Math.floor(1234567890 / 30))).toBe('005924');
    // One step either side is accepted, two are not.
    const now = 1234567890 * 1000;
    expect(totp.matchTotp(secret, '005924', now)).toBe(Math.floor(1234567890 / 30));
    expect(totp.matchTotp(secret, totp.totpAt(secret, Math.floor(1234567890 / 30) + 1), now)).not.toBeNull();
    expect(totp.matchTotp(secret, totp.totpAt(secret, Math.floor(1234567890 / 30) + 2), now)).toBeNull();
    expect(totp.matchTotp(secret, 'abcdef', now)).toBeNull();
  });

  it('encrypts a secret for one account only', () => {
    const enc = totp.encryptSecret('JBSWY3DPEHPK3PXP', 7);
    expect(enc).not.toContain('JBSWY3DPEHPK3PXP');
    expect(totp.decryptSecret(enc, 7)).toBe('JBSWY3DPEHPK3PXP');
    expect(totp.decryptSecret(enc, 8)).toBeNull();
    expect(totp.decryptSecret(enc.slice(0, -2) + 'AA', 7)).toBeNull();
  });
});

/* ── 2–5. Enrolment, sign-in, recovery codes, disabling ─────────────────────── */

describe('enrolment and sign-in with an authenticator app', () => {
  let userId = 0;
  let secret = '';
  let recoveryCodes: string[] = [];

  it('turns on only after a correct code, returns ten recovery codes once, and stores the secret encrypted', async () => {
    userId = await createUser('T-2FA-1', ['STORE_USER']);
    const s = await signIn('T-2FA-1');
    expect(s.user.twoFactorEnabled).toBe(false);

    const setup = await request(app).post(api('/me/2fa/setup')).set(auth(s.accessToken));
    expect(setup.status).toBe(200);
    secret = setup.body.data.secret;
    secretsSeen.push(secret);
    expect(setup.body.data.otpauthUri).toMatch(/^otpauth:\/\/totp\/Zolex%20ERP:T-2FA-1\?secret=[A-Z2-7]+&issuer=Zolex\+ERP/);

    const wrong = await request(app).post(api('/me/2fa/verify-setup')).set(auth(s.accessToken)).send({ code: '000000' === codeNow(secret) ? '111111' : '000000' });
    expect(wrong.status).toBe(422);
    expect((await request(app).get(api('/me/2fa/status')).set(auth(s.accessToken))).body.data.enabled).toBe(false);
    // Not enabled yet, so the password alone still signs in.
    expect((await login('T-2FA-1')).body.data.accessToken).toBeTruthy();

    const ok = await request(app).post(api('/me/2fa/verify-setup')).set(auth(s.accessToken)).send({ code: codeNow(secret) });
    expect(ok.status).toBe(200);
    recoveryCodes = ok.body.data.recoveryCodes;
    secretsSeen.push(...recoveryCodes);
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);

    const status = (await request(app).get(api('/me/2fa/status')).set(auth(s.accessToken))).body.data;
    expect(status).toMatchObject({ enabled: true, method: 'TOTP', recoveryCodesRemaining: 10 });

    const row = (await query<Json>('SELECT * FROM user_two_factor WHERE user_id = $1', [userId]))[0]!;
    expect(row.enabled).toBe(true);
    expect(String(row.secret_enc)).not.toContain(secret);
    expect(row.pending_secret_enc).toBeNull();
    const hashes = await query<{ code_hash: string }>('SELECT code_hash FROM user_recovery_codes WHERE user_id = $1', [userId]);
    expect(hashes).toHaveLength(10);
    for (const c of recoveryCodes) expect(hashes.some((h) => h.code_hash.includes(c.replace(/-/g, '')))).toBe(false);

    // A second set-up while enabled is refused.
    expect((await request(app).post(api('/me/2fa/setup')).set(auth(s.accessToken))).status).toBe(409);
  });

  it('needs the code after the password; a wrong code is refused; the right one opens a session', async () => {
    await forgetLastStep(userId);
    const challenge = await challengeFor('T-2FA-1');
    const wrong = await complete(challenge, { code: codeNow(secret) === '123456' ? '654321' : '123456' });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.details.attemptsLeft).toBe(4);

    const ok = await complete(challenge, { code: codeNow(secret) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.accessToken).toBeTruthy();
    expect(ok.body.data.user.twoFactorEnabled).toBe(true);
    expect((await request(app).get(api('/indents')).set(auth(ok.body.data.accessToken))).status).toBe(200);

    // The challenge works once.
    const reuse = await complete(challenge, { code: codeNow(secret) });
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.details.reason).toBe('CHALLENGE_EXPIRED');
  });

  it('refuses the same code twice (replay) and an expired challenge', async () => {
    await forgetLastStep(userId);
    const code = codeNow(secret);
    expect((await complete(await challengeFor('T-2FA-1'), { code })).status).toBe(200);
    const replay = await complete(await challengeFor('T-2FA-1'), { code });
    expect(replay.status).toBe(422);
    expect(replay.body.error.message).toMatch(/already been used/);

    const expiring = await challengeFor('T-2FA-1');
    await query(`UPDATE login_challenges SET expires_at = now() - interval '1 second' WHERE used_at IS NULL AND user_id = $1`, [userId]);
    await forgetLastStep(userId);
    const late = await complete(expiring, { code: codeNow(secret) });
    expect(late.status).toBe(401);
    expect(late.body.error.details.reason).toBe('CHALLENGE_EXPIRED');
  });

  it('a recovery code works once', async () => {
    const challenge = await challengeFor('T-2FA-1');
    const ok = await complete(challenge, { recoveryCode: recoveryCodes[0]!.toLowerCase() });
    expect(ok.status).toBe(200);
    expect(ok.body.data.recoveryCodesLeft).toBe(9);
    const again = await complete(await challengeFor('T-2FA-1'), { recoveryCode: recoveryCodes[0] });
    expect(again.status).toBe(422);
    const other = await complete(await challengeFor('T-2FA-1'), { recoveryCode: recoveryCodes[1] });
    expect(other.status).toBe(200);
  });

  it('locks the second factor after repeated wrong codes; unlock clears it', async () => {
    const bad = codeNow(secret) === '999999' ? '888888' : '999999';
    const challenge = await challengeFor('T-2FA-1');
    let last: request.Response | null = null;
    for (let i = 0; i < 5; i += 1) last = await complete(challenge, { code: bad });
    expect(last!.status).toBe(401);
    expect(last!.body.error.details.reason).toBe('TWO_FACTOR_LOCKED');
    // While locked even the right code is refused, on a fresh challenge too.
    await forgetLastStep(userId);
    const locked = await complete(await challengeFor('T-2FA-1'), { code: codeNow(secret) });
    expect(locked.status).toBe(401);
    expect(locked.body.error.details.reason).toBe('TWO_FACTOR_LOCKED');

    const failures = await query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'LOGIN_FAILED' AND entity_id = $1 AND message LIKE 'Two-factor verification failed%'`,
      [String(userId)],
    );
    expect(Number(failures[0]!.n)).toBeGreaterThanOrEqual(5);

    expect((await request(app).post(api(`/admin/security/users/${userId}/unlock`)).set(auth(adminToken))).status).toBe(200);
    expect((await complete(await challengeFor('T-2FA-1'), { code: codeNow(secret) })).status).toBe(200);
  });

  it('regenerating recovery codes needs a code and replaces the old ones', async () => {
    await forgetLastStep(userId);
    const s = (await complete(await challengeFor('T-2FA-1'), { code: codeNow(secret) })).body.data;
    expect((await request(app).post(api('/me/2fa/recovery-codes')).set(auth(s.accessToken)).send({ code: '000000' === codeNow(secret) ? '111111' : '000000' })).status).toBe(422);
    await forgetLastStep(userId);
    const res = await request(app).post(api('/me/2fa/recovery-codes')).set(auth(s.accessToken)).send({ code: codeNow(secret) });
    expect(res.status).toBe(200);
    const fresh = res.body.data.recoveryCodes as string[];
    secretsSeen.push(...fresh);
    expect(fresh).toHaveLength(10);
    // An old, unused code no longer works.
    expect((await complete(await challengeFor('T-2FA-1'), { recoveryCode: recoveryCodes[5] })).status).toBe(422);
    recoveryCodes = fresh;
  });

  it('disabling needs the password and a current code; afterwards the password alone signs in', async () => {
    await forgetLastStep(userId);
    const s = (await complete(await challengeFor('T-2FA-1'), { code: codeNow(secret) })).body.data;
    await forgetLastStep(userId);
    const noPassword = await request(app).post(api('/me/2fa/disable')).set(auth(s.accessToken)).send({ password: 'Wrong@Pass2026', code: codeNow(secret) });
    expect(noPassword.status).toBe(422);
    const noCode = await request(app).post(api('/me/2fa/disable')).set(auth(s.accessToken)).send({ password: PASSWORD, code: codeNow(secret) === '000000' ? '111111' : '000000' });
    expect(noCode.status).toBe(422);
    await forgetLastStep(userId);
    const off = await request(app).post(api('/me/2fa/disable')).set(auth(s.accessToken)).send({ password: PASSWORD, code: codeNow(secret) });
    expect(off.status).toBe(200);
    const plain = await signIn('T-2FA-1');
    expect(plain.user.twoFactorEnabled).toBe(false);
    expect(await query('SELECT * FROM user_two_factor WHERE user_id = $1', [userId])).toHaveLength(0);
    expect(await query('SELECT * FROM user_recovery_codes WHERE user_id = $1', [userId])).toHaveLength(0);
  });
});

/* ── 6. Administration ──────────────────────────────────────────────────────── */

describe('two-factor administration', () => {
  it('lists the state of every account and resets it (Super Admin targets need a Super Admin)', async () => {
    const id = await createUser('T-2FA-ADM', ['STORE_USER']);
    await enrol((await signIn('T-2FA-ADM')).accessToken);
    const saId = await createUser('T-2FA-SA', ['SUPER_ADMIN']);
    await enrol((await signIn('T-2FA-SA')).accessToken);

    const list = await request(app).get(api('/admin/security/two-factor?search=T-2FA-')).set(auth(adminToken));
    expect(list.status).toBe(200);
    const row = (list.body.data as Json[]).find((r) => r.id === id)!;
    expect(row).toMatchObject({ enabled: true, method: 'TOTP', recoveryCodesRemaining: 10, enrollmentStatus: 'ENABLED' });
    expect(row.lastVerifiedAt).not.toBeNull();
    expect(JSON.stringify(list.body)).not.toMatch(/secret_enc|code_hash/);

    const roleRes = await request(app).post(api('/roles')).set(auth(adminToken))
      .send({ code: 'T_2FA_UADM', name: 'TwoFactor user admin', permissionIds: ['user.view', 'user.edit'].map(permId) });
    expect(roleRes.status).toBe(201);
    roles.push({ id: roleRes.body.data.id, code: 'T_2FA_UADM' });
    await createUser('T-2FA-UA', ['T_2FA_UADM']);
    const userAdmin = (await signIn('T-2FA-UA')).accessToken;

    expect((await request(app).post(api(`/admin/security/users/${saId}/reset-2fa`)).set(auth(userAdmin))).status).toBe(403);
    const reset = await request(app).post(api(`/admin/security/users/${id}/reset-2fa`)).set(auth(userAdmin));
    expect(reset.status).toBe(200);
    expect(reset.body.data.wasEnabled).toBe(true);
    expect((await signIn('T-2FA-ADM')).user.twoFactorEnabled).toBe(false);
    const audited = await query<{ action: string }>(`SELECT action FROM audit_logs WHERE entity_id = $1 AND action = 'TWO_FACTOR_RESET'`, [String(id)]);
    expect(audited).toHaveLength(1);

    expect((await request(app).post(api(`/admin/security/users/${saId}/reset-2fa`)).set(auth(adminToken))).status).toBe(200);
  });
});

/* ── 7. Required by role ────────────────────────────────────────────────────── */

describe('auth.2fa_required_roles', () => {
  const setRequired = async (value: string[]) => {
    expect((await request(app).put(api('/settings')).set(auth(adminToken)).send({ 'auth.2fa_required_roles': value })).status).toBe(200);
    invalidatePolicy();
    invalidateAll();
  };

  it('an account whose role requires 2FA reaches only the enrolment until it enrols', async () => {
    await createUser('T-2FA-REQ', ['STORE_USER']);
    await setRequired(['STORE_USER']);
    try {
      const s = await signIn('T-2FA-REQ');
      expect(s.user.twoFactorEnrollmentRequired).toBe(true);
      const blocked = await request(app).get(api('/indents')).set(auth(s.accessToken));
      expect(blocked.status).toBe(403);
      expect(blocked.body.error.code).toBe('TWO_FACTOR_ENROLLMENT_REQUIRED');
      expect((await request(app).get(api('/me/2fa/status')).set(auth(s.accessToken))).body.data.required).toBe(true);
      const { secret } = await enrol(s.accessToken);
      expect((await request(app).get(api('/indents')).set(auth(s.accessToken))).status).toBe(200);
      // Required, so the user cannot turn it off.
      const off = await request(app).post(api('/me/2fa/disable')).set(auth(s.accessToken)).send({ password: PASSWORD, code: codeNow(secret, 1) });
      expect(off.status).toBe(422);
    } finally {
      await setRequired([]);
    }
    // Default: nobody is forced, Super Admins included.
    expect((await signIn('10221', BOOTSTRAP_PASSWORD)).user.twoFactorEnrollmentRequired).toBe(false);
  });
});

/* ── 8. Nothing secret in the trail ─────────────────────────────────────────── */

describe('audit trail', () => {
  it('holds no TOTP secret, recovery code or challenge token', async () => {
    expect(secretsSeen.length).toBeGreaterThan(10);
    const rows = await query<{ t: string }>(
      `SELECT concat_ws(' ', action, entity_label, message, before_data::text, after_data::text) AS t FROM audit_logs`,
    );
    const trail = rows.map((r) => r.t).join('\n');
    for (const s of secretsSeen) {
      expect(trail.includes(s)).toBe(false);
      expect(trail.includes(s.replace(/-/g, ''))).toBe(false);
    }
    const actions = new Set((await query<{ action: string }>('SELECT DISTINCT action FROM audit_logs')).map((r) => r.action));
    for (const a of ['TWO_FACTOR_ENABLE', 'TWO_FACTOR_DISABLE', 'TWO_FACTOR_RESET', 'TWO_FACTOR_RECOVERY_CODES', 'LOGIN_FAILED', 'LOGIN']) {
      expect(actions.has(a), a).toBe(true);
    }
  });
});
