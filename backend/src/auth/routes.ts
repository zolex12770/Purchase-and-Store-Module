/**
 * Authentication routes (SRS §6, §25; ADR-013).
 *
 *   POST /auth/login            employee ID + password → access token + refresh cookie
 *   POST /auth/refresh          rotate the refresh token
 *   POST /auth/logout           revoke the current session
 *   GET  /auth/me               current identity, roles and effective permissions
 *   POST /auth/change-password  rotate own password (also clears must_change_password)
 *
 * p2-auth (migration 057):
 *   POST /auth/login                  answers { twoFactorRequired, challengeToken, methods } instead
 *                                     of a session when the account has two-factor authentication
 *   POST /auth/login/2fa              { challengeToken, code | recoveryCode } completes that sign-in
 *   POST /auth/reset-password/validate { token } says whether a reset link can still be used
 *   POST /auth/reset-password         { token, newPassword } sets the password with a one-time link
 * Every access token names its session (sid); requireAuth honours it only while that session is live.
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { query, queryOne, execute, withTransaction, txQueryOne } from '../db/index.js';
import { asyncHandler, sendOk, validateBody } from '../core/http.js';
import { AppError, AuthenticationError, ValidationError, BusinessRuleError } from '../core/errors.js';
import { audit, auditIn, actorFrom } from '../core/audit.js';
import { env } from '../config/env.js';
import { requireAuth, loadUserPermissions, invalidateAuthState, invalidateSession } from './middleware.js';
import {
  signAccessToken, generateRefreshToken, hashRefreshToken, refreshTokenExpiry,
  hashPassword, verifyPassword, checkPasswordStrength, generateSessionKey,
} from './tokens.js';
import { sealString, openString, sessionKeyAad } from './totp.js';
import { getAuthPolicy, rolesRequireTwoFactor } from './policy.js';
import {
  assertPasswordNotReused, assertStrongPassword, isPasswordExpired, revokeAllSessions,
  findResetToken, RESET_STATUS_MESSAGES, createLoginChallenge, findLiveChallenge, failChallenge,
  consumeChallenge, checkSecondFactor, secondFactorError, challengeExpiredError, getTwoFactor,
  twoFactorLockedError, MAX_CHALLENGE_ATTEMPTS,
} from './security.js';

const router = Router();

const REFRESH_COOKIE = 'zolex_refresh';

/**
 * Attributes that identify the refresh cookie.
 *
 * A browser only replaces or removes a cookie when name, path, domain and
 * security attributes all match, so setting and clearing must share exactly
 * these — hence one definition rather than two that could drift apart.
 */
/**
 * `Secure` exactly when the site is served over HTTPS.
 *
 * This used to be `env.isProd`. But this ERP is deployed on the plant LAN over
 * plain HTTP (`FRONTEND_URL=http://172.16.18.22:8080`), and a browser silently
 * DISCARDS a `Secure` cookie that arrives over HTTP from anything other than
 * localhost. So in production the refresh cookie was never stored at all:
 * every page refresh, new tab or bookmark dropped the user back on the sign-in
 * screen, and a session could not be renewed. (It looked fine when tested on
 * the server itself, because browsers exempt http://localhost.)
 *
 * Tying the flag to the scheme keeps it ON for any HTTPS deployment and stops
 * it breaking an HTTP one. `httpOnly` and `sameSite: strict` are unchanged, so
 * the cookie is still unreadable by scripts and never sent cross-site.
 */
const SERVED_OVER_HTTPS = /^https:\/\//i.test(env.FRONTEND_URL);

function refreshCookieAttributes() {
  return {
    httpOnly: true,
    secure: SERVED_OVER_HTTPS,
    sameSite: 'strict' as const,
    path: '/api/v1/auth',
  };
}

/** Options for SETTING the cookie — lifetime included. */
function refreshCookieOptions() {
  return {
    ...refreshCookieAttributes(),
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}

/**
 * Options for CLEARING the cookie — deliberately without `maxAge`.
 * Express 4 deprecates passing it here and Express 5 ignores it outright;
 * `clearCookie` sets its own expiry in the past.
 */
function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, refreshCookieAttributes());
}

interface UserRow {
  id: number;
  employee_id: string;
  employee_name: string;
  designation: string;
  email: string | null;
  password_hash: string;
  is_active: boolean;
  must_change_password: boolean;
  failed_login_count: number;
  locked_until: string | null;
  department_id: number | null;
  department_name: string | null;
  // p2-auth
  password_changed_at?: string | Date | null;
  created_at?: string | Date | null;
}

/** p2-auth: the columns every sign-in path reads. */
const USER_COLUMNS = `u.id, u.employee_id, u.employee_name, u.designation, u.email, u.password_hash,
              u.is_active, u.must_change_password, u.failed_login_count, u.locked_until,
              u.department_id, d.name AS department_name, u.password_changed_at, u.created_at`;

/** p2-auth: how long the refresh token a refresh replaced still renews the session (concurrent tabs). */
const ROTATION_GRACE_SECONDS = 60;

/**
 * p2-auth: which session a sign-in or refresh issues the access token for.
 *   new     a sign-in: a new user_sessions row and refresh cookie.
 *   rotate  a refresh: the presented refresh token is replaced on the SAME row (single use),
 *           so the sid survives and other tabs' access tokens stay valid.
 *   reuse   a refresh that presented the token another tab rotated a moment ago: an access
 *           token for the session, and no new cookie (the browser already holds the new one).
 */
type SessionMode =
  | { kind: 'new' }
  | { kind: 'rotate'; sessionId: string; presentedHash: string }
  | { kind: 'reuse'; sessionId: string };

async function issueSession(
  user: UserRow,
  req: Request,
  res: Response,
  mode: SessionMode = { kind: 'new' },
): Promise<{ accessToken: string; profile: Record<string, unknown> }> {
  const { roles, permissions } = await loadUserPermissions(user.id);
  // The real flag: the client shows only the change-password screen while it is
  // set, and the API refuses everything else (blockIfPasswordChangeRequired).
  const mustChangePassword = Boolean(user.must_change_password);

  const { token: refreshToken, hash } = generateRefreshToken();
  let session: { id: string } | null = null;
  if (mode.kind === 'reuse') {
    session = { id: mode.sessionId };
  } else if (mode.kind === 'rotate') {
    session = await queryOne<{ id: string }>(
      `UPDATE user_sessions
          SET previous_token_hash = refresh_token_hash, refresh_token_hash = $3, rotated_at = now(),
              expires_at = $4, ip_address = $5, user_agent = $6
        WHERE id = $1 AND refresh_token_hash = $2 AND revoked_at IS NULL RETURNING id`,
      [mode.sessionId, mode.presentedHash, hash, refreshTokenExpiry().toISOString(), req.ip ?? null, req.get('user-agent') ?? null],
    );
    if (!session) {
      // Another tab's refresh rotated this very token a moment ago: share its session.
      session = await queryOne<{ id: string }>(
        `SELECT id FROM user_sessions
          WHERE id = $1 AND previous_token_hash = $2 AND revoked_at IS NULL AND expires_at > now()
            AND rotated_at > now() - ($3 || ' seconds')::interval`,
        [mode.sessionId, mode.presentedHash, String(ROTATION_GRACE_SECONDS)],
      );
      if (!session) {
        clearRefreshCookie(res);
        throw AuthenticationError('Your session has expired. Please sign in again.');
      }
      mode = { kind: 'reuse', sessionId: session.id };
    }
  }
  // p2-auth: the session's access key. A new session gets one; a refresh reuses the stored one
  // (so every tab's token stays valid), and a session opened before keys existed — or whose key
  // can no longer be read — gets one now, atomically, so concurrent refreshes agree on it.
  const freshKey = generateSessionKey();
  const aad = sessionKeyAad(user.id);
  let sessionKey: string;
  if (mode.kind === 'new') {
    session = await queryOne<{ id: string }>(
      `INSERT INTO user_sessions (user_id, refresh_token_hash, expires_at, ip_address, user_agent, access_key_enc)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [user.id, hash, refreshTokenExpiry().toISOString(), req.ip ?? null, req.get('user-agent') ?? null, sealString(freshKey, aad)],
    );
    sessionKey = freshKey;
  } else {
    const stored = await queryOne<{ access_key_enc: string }>(
      'UPDATE user_sessions SET access_key_enc = COALESCE(access_key_enc, $2) WHERE id = $1 RETURNING access_key_enc',
      [session!.id, sealString(freshKey, aad)],
    );
    const opened = openString(stored?.access_key_enc, aad);
    if (opened) {
      sessionKey = opened;
    } else {
      await execute('UPDATE user_sessions SET access_key_enc = $2 WHERE id = $1', [session!.id, sealString(freshKey, aad)]);
      sessionKey = freshKey;
    }
    // The request that sent the client here (a 401) may have cached this session without its
    // key — every session opened before this release has none until now. Forget that, or the
    // retry with the new token would be refused too.
    invalidateSession(session!.id);
  }
  if (mode.kind !== 'reuse') res.cookie(REFRESH_COOKIE, refreshToken, refreshCookieOptions());

  const accessToken = signAccessToken({
    sub: user.id,
    sid: Number(session!.id),
    sk: sessionKey,
    employeeId: user.employee_id,
    name: user.employee_name,
    roles,
    permissions,
    mustChangePassword,
  });

  // p2-auth: the client's two-factor state (the enrolment step when the role requires it).
  const twoFactor = await getTwoFactor(Number(user.id));
  const twoFactorEnabled = Boolean(twoFactor?.enabled);
  const twoFactorEnrollmentRequired = !twoFactorEnabled && rolesRequireTwoFactor(await getAuthPolicy(), roles);

  return {
    accessToken,
    profile: {
      twoFactorEnabled,
      twoFactorEnrollmentRequired,
      id: user.id,
      employeeId: user.employee_id,
      employeeName: user.employee_name,
      designation: user.designation,
      email: user.email,
      department: user.department_name,
      departmentId: user.department_id,
      roles,
      permissions,
      mustChangePassword,
    },
  };
}

/* ── POST /auth/login ───────────────────────────────────────────────────────── */

const loginSchema = z.object({
  employeeId: z.string().trim().min(1, 'Employee ID is required.').max(50),
  password: z.string().min(1, 'Password is required.').max(200),
});

router.post(
  '/login',
  validateBody(loginSchema),
  asyncHandler(async (req, res) => {
    const { employeeId, password } = req.body as z.infer<typeof loginSchema>;

    const user = await queryOne<UserRow>(
      `SELECT ${USER_COLUMNS}
         FROM users u
         LEFT JOIN lookups d ON d.id = u.department_id
        WHERE u.employee_id = $1 AND u.deleted_at IS NULL`,
      [employeeId],
    );

    // One generic message for "no such user" and "wrong password" so the endpoint
    // cannot be used to enumerate valid Employee IDs.
    const genericFailure = AuthenticationError('Invalid Employee ID or password.');

    if (!user) {
      await audit({
        actor: { employeeId, ip: req.ip, userAgent: req.get('user-agent') },
        action: 'LOGIN_FAILED', entity: 'auth', entityLabel: employeeId,
        result: 'FAILURE', message: 'Unknown Employee ID',
      });
      throw genericFailure;
    }

    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      const minutes = Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60000);
      await audit({
        actor: { userId: user.id, employeeId, name: user.employee_name, ip: req.ip },
        action: 'LOGIN_FAILED', entity: 'auth', entityId: user.id,
        result: 'FAILURE', message: 'Account locked',
      });
      throw AuthenticationError(
        `This account is temporarily locked after repeated failed sign-in attempts. Try again in ${minutes} minute(s).`,
      );
    }

    if (!user.is_active) {
      await audit({
        actor: { userId: user.id, employeeId, name: user.employee_name, ip: req.ip },
        action: 'LOGIN_FAILED', entity: 'auth', entityId: user.id,
        result: 'FAILURE', message: 'Account deactivated',
      });
      throw AuthenticationError('This account has been deactivated. Please contact your administrator.');
    }

    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
      const failures = Number(user.failed_login_count) + 1;
      const shouldLock = failures >= env.MAX_FAILED_LOGINS;
      await execute(
        `UPDATE users
            SET failed_login_count = $2,
                locked_until = CASE WHEN $3 THEN now() + ($4 || ' minutes')::interval ELSE locked_until END,
                updated_at = now()
          WHERE id = $1`,
        [user.id, shouldLock ? 0 : failures, shouldLock, String(env.ACCOUNT_LOCK_MINUTES)],
      );
      await audit({
        actor: { userId: user.id, employeeId, name: user.employee_name, ip: req.ip },
        action: 'LOGIN_FAILED', entity: 'auth', entityId: user.id, result: 'FAILURE',
        message: shouldLock ? `Incorrect password — account locked for ${env.ACCOUNT_LOCK_MINUTES} minutes` : `Incorrect password (attempt ${failures})`,
      });
      throw shouldLock
        ? AuthenticationError(
            `Too many failed attempts. This account is locked for ${env.ACCOUNT_LOCK_MINUTES} minutes.`,
          )
        : genericFailure;
    }

    // p2-auth: an expired password (auth.password_max_age_days) must be changed at this sign-in.
    let passwordExpired = false;
    if (!user.must_change_password && (await isPasswordExpired(user.password_changed_at ?? null, user.created_at ?? null))) {
      await execute('UPDATE users SET must_change_password = TRUE, updated_at = now() WHERE id = $1', [user.id]);
      user.must_change_password = true;
      passwordExpired = true;
      invalidateAuthState(Number(user.id));
    }

    // p2-auth: with two-factor authentication the password alone opens no session; the client
    // completes the sign-in at POST /auth/login/2fa with this single-use challenge.
    const twoFactor = await getTwoFactor(Number(user.id));
    if (twoFactor?.enabled) {
      await execute('UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = $1', [user.id]);
      const { challengeToken, expiresAt } = await createLoginChallenge(Number(user.id));
      sendOk(res, {
        twoFactorRequired: true, challengeToken, methods: ['TOTP', 'RECOVERY_CODE'], expiresAt,
        attemptsAllowed: MAX_CHALLENGE_ATTEMPTS,
      });
      return;
    }

    await execute(
      `UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = now() WHERE id = $1`,
      [user.id],
    );

    const { accessToken, profile } = await issueSession(user, req, res);

    await audit({
      actor: { userId: user.id, employeeId: user.employee_id, name: user.employee_name, ip: req.ip, userAgent: req.get('user-agent') },
      action: 'LOGIN', entity: 'auth', entityId: user.id, entityLabel: user.employee_id,
      message: passwordExpired
        ? 'Signed in — password expired, change required'
        : user.must_change_password ? 'Signed in — password rotation required' : 'Signed in',
    });

    sendOk(res, { accessToken, user: profile });
  }),
);

/* ── p2-auth: POST /auth/login/2fa ──────────────────────────────────────────── */

const loginTwoFactorSchema = z.object({
  challengeToken: z.string().min(1, 'Sign in again.').max(200),
  code: z.string().trim().max(20).optional(),
  recoveryCode: z.string().trim().max(40).optional(),
}).refine((b) => Boolean(b.code) !== Boolean(b.recoveryCode), {
  message: 'Enter the 6-digit code from your authenticator app, or one recovery code.', path: ['code'],
});

router.post(
  '/login/2fa',
  validateBody(loginTwoFactorSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof loginTwoFactorSchema>;
    const challenge = await findLiveChallenge(body.challengeToken);
    const userId = Number(challenge.user_id);

    const user = await queryOne<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users u LEFT JOIN lookups d ON d.id = u.department_id
        WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [userId],
    );
    const actor = {
      userId, employeeId: user?.employee_id ?? null, name: user?.employee_name ?? null,
      ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null,
    };
    if (!user || !user.is_active) {
      await consumeChallenge(challenge.id);
      throw AuthenticationError('This account has been deactivated. Please contact your administrator.');
    }
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      await consumeChallenge(challenge.id);
      throw AuthenticationError('This account is temporarily locked after repeated failed sign-in attempts.');
    }

    const check = await checkSecondFactor(userId, { code: body.code, recoveryCode: body.recoveryCode });
    if (!check.ok) {
      const locked = check.reason === 'LOCKED' || Boolean(check.lockedNow);
      const attemptsLeft = locked ? 0 : await failChallenge(challenge.id);
      if (locked) await consumeChallenge(challenge.id);
      await audit({
        actor, action: 'LOGIN_FAILED', entity: 'auth', entityId: userId, entityLabel: user.employee_id, result: 'FAILURE',
        message: locked
          ? `Two-factor verification failed — second factor locked for ${env.ACCOUNT_LOCK_MINUTES} minutes`
          : `Two-factor verification failed (${body.recoveryCode ? 'recovery code' : 'authenticator code'}: ${check.reason === 'REPLAYED' ? 'code already used' : 'incorrect'})`,
      });
      if (locked) throw twoFactorLockedError((await getTwoFactor(userId))?.locked_until ?? new Date(Date.now() + env.ACCOUNT_LOCK_MINUTES * 60000));
      if (attemptsLeft === 0) {
        throw new AppError('AUTHENTICATION_ERROR', 401, 'Too many incorrect codes for this sign-in. Please sign in again.', {
          details: { reason: 'CHALLENGE_EXPIRED' },
        });
      }
      const err = await secondFactorError(userId, check);
      throw new AppError(err.code, err.status, err.message, {
        issues: err.issues, details: { ...(err.details ?? {}), attemptsLeft },
      });
    }
    if (!(await consumeChallenge(challenge.id))) throw challengeExpiredError();

    await execute(
      `UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = now() WHERE id = $1`,
      [userId],
    );
    const { accessToken, profile } = await issueSession(user, req, res);
    await audit({
      actor, action: 'LOGIN', entity: 'auth', entityId: userId, entityLabel: user.employee_id,
      message: `Signed in with two-factor authentication (${check.via === 'RECOVERY_CODE' ? `recovery code; ${check.recoveryCodesLeft ?? 0} left` : 'authenticator code'})`
        + (user.must_change_password ? ' — password change required' : ''),
    });
    sendOk(res, {
      accessToken, user: profile,
      ...(check.via === 'RECOVERY_CODE' ? { recoveryCodesLeft: check.recoveryCodesLeft ?? 0 } : {}),
    });
  }),
);

/* ── p2-auth: one-time password reset links ─────────────────────────────────── */

const resetTokenSchema = z.object({ token: z.string().trim().min(1, 'The reset link is incomplete.').max(200) });

router.post(
  '/reset-password/validate',
  validateBody(resetTokenSchema),
  asyncHandler(async (req, res) => {
    const { token } = req.body as z.infer<typeof resetTokenSchema>;
    const { status, row } = await findResetToken(token);
    if (status !== 'VALID' || !row) {
      sendOk(res, { valid: false, reason: status, message: RESET_STATUS_MESSAGES[status as Exclude<typeof status, 'VALID'>] });
      return;
    }
    sendOk(res, {
      valid: true, employeeId: row.employee_id, employeeName: row.employee_name,
      expiresAt: new Date(row.expires_at).toISOString(),
    });
  }),
);

const resetPasswordSchema = resetTokenSchema.extend({
  newPassword: z.string().min(1, 'A new password is required.').max(200),
});

router.post(
  '/reset-password',
  validateBody(resetPasswordSchema),
  asyncHandler(async (req, res) => {
    const { token, newPassword } = req.body as z.infer<typeof resetPasswordSchema>;
    const { status, row } = await findResetToken(token);
    const ipActor = { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null };
    if (status !== 'VALID' || !row) {
      await audit({
        actor: { ...ipActor, userId: row ? Number(row.user_id) : null, employeeId: row?.employee_id ?? null, name: row?.employee_name ?? null },
        action: 'PASSWORD_RESET', entity: 'user', entityId: row?.user_id ?? null, entityLabel: row?.employee_id ?? null,
        result: 'FAILURE', message: `Password reset link refused (${status.toLowerCase()})`,
      });
      throw BusinessRuleError(RESET_STATUS_MESSAGES[status as Exclude<typeof status, 'VALID'>], { reason: status });
    }
    const userId = Number(row.user_id);
    assertStrongPassword(newPassword, row.employee_id);
    const current = await queryOne<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [userId]);
    await assertPasswordNotReused(userId, newPassword, current?.password_hash ?? null);
    const newHash = await hashPassword(newPassword);

    await withTransaction(async (tx) => {
      const claimed = await txQueryOne<{ id: string }>(
        tx,
        `UPDATE password_reset_tokens SET used_at = now()
          WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id`,
        [row.id],
      );
      if (!claimed) throw BusinessRuleError(RESET_STATUS_MESSAGES.USED, { reason: 'USED' });
      await tx.query(
        `UPDATE users
            SET password_hash = $2, must_change_password = FALSE, failed_login_count = 0, locked_until = NULL,
                password_changed_at = now(), updated_at = now()
          WHERE id = $1`,
        [userId, newHash],
      );
      await tx.query(
        'UPDATE password_reset_tokens SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL',
        [userId],
      );
      const revoked = await revokeAllSessions(tx, userId);
      await auditIn(tx, {
        actor: { ...ipActor, userId, employeeId: row.employee_id, name: row.employee_name },
        action: 'PASSWORD_RESET', entity: 'user', entityId: userId, entityLabel: row.employee_id,
        message: `Password set with a one-time reset link; ${revoked} session(s) revoked`,
      });
    });
    invalidateAuthState(userId);
    clearRefreshCookie(res);
    sendOk(res, { message: 'Your new password is set. Sign in with it now.' });
  }),
);

/* ── POST /auth/refresh ─────────────────────────────────────────────────────── */

router.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    const token = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];

    // Having no session at all is a NORMAL state — it is what every first-time
    // visitor on the landing page looks like. Answering 200 keeps it out of the
    // browser console, and reserves 401 for a session that is genuinely invalid.
    if (!token) {
      sendOk(res, { authenticated: false });
      return;
    }

    const hash = hashRefreshToken(token);
    // p2-auth: the current refresh token of a session, or the one it replaced moments ago (a
    // second tab refreshing at the same time), which renews the same session without a new cookie.
    const session = await queryOne<{ id: string; user_id: number; expires_at: string; revoked_at: string | null; current: boolean }>(
      `SELECT id, user_id, expires_at, revoked_at, (refresh_token_hash = $1) AS current
         FROM user_sessions
        WHERE refresh_token_hash = $1
           OR (previous_token_hash = $1 AND rotated_at > now() - ($2 || ' seconds')::interval)
        ORDER BY (refresh_token_hash = $1) DESC
        LIMIT 1`,
      [hash, String(ROTATION_GRACE_SECONDS)],
    );

    if (!session || session.revoked_at || new Date(session.expires_at) < new Date()) {
      clearRefreshCookie(res);
      throw AuthenticationError('Your session has expired. Please sign in again.');
    }

    const user = await queryOne<UserRow>(
      `SELECT ${USER_COLUMNS}
         FROM users u
         LEFT JOIN lookups d ON d.id = u.department_id
        WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [session.user_id],
    );
    if (!user || !user.is_active) {
      await execute('UPDATE user_sessions SET revoked_at = now() WHERE id = $1', [session.id]);
      invalidateSession(session.id);
      clearRefreshCookie(res);
      throw AuthenticationError('This account is no longer active.');
    }

    // Rotate: the presented refresh token is single-use. p2-auth: on the same session row, so the
    // access token's sid (and every other tab's access token) survives the refresh.
    const { accessToken, profile } = await issueSession(
      user, req, res,
      session.current ? { kind: 'rotate', sessionId: session.id, presentedHash: hash } : { kind: 'reuse', sessionId: session.id },
    );

    sendOk(res, { accessToken, user: profile });
  }),
);

/* ── POST /auth/logout ──────────────────────────────────────────────────────── */

router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const token = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];
    if (token) {
      const hash = hashRefreshToken(token);
      const session = await queryOne<{ id: string; user_id: number }>(
        'SELECT id, user_id FROM user_sessions WHERE refresh_token_hash = $1 AND revoked_at IS NULL',
        [hash],
      );
      await execute(
        'UPDATE user_sessions SET revoked_at = now() WHERE refresh_token_hash = $1 AND revoked_at IS NULL',
        [hash],
      );
      // p2-auth: the session's access tokens stop working on the next request.
      if (session) invalidateSession(session.id);
      if (session) {
        const u = await queryOne<{ employee_id: string; employee_name: string }>(
          'SELECT employee_id, employee_name FROM users WHERE id = $1',
          [session.user_id],
        );
        await audit({
          actor: { userId: session.user_id, employeeId: u?.employee_id, name: u?.employee_name, ip: req.ip },
          action: 'LOGOUT', entity: 'auth', entityId: session.user_id,
        });
      }
    }
    clearRefreshCookie(res);
    sendOk(res, { message: 'Signed out.' });
  }),
);

/* ── GET /auth/me ───────────────────────────────────────────────────────────── */

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await queryOne<{
      id: number; employee_id: string; employee_name: string; designation: string;
      email: string | null; mobile_no: string | null; must_change_password: boolean;
      last_login_at: string | null; department_id: number | null; department_name: string | null;
    }>(
      `SELECT u.id, u.employee_id, u.employee_name, u.designation, u.email, u.mobile_no,
              u.must_change_password, u.last_login_at, u.department_id, d.name AS department_name
         FROM users u
         LEFT JOIN lookups d ON d.id = u.department_id
        WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [req.user!.id],
    );
    if (!user) throw AuthenticationError('Your account is no longer available.');

    // Permissions are re-read from the database, so a revoked grant takes effect
    // immediately rather than at token expiry.
    const { roles, permissions } = await loadUserPermissions(user.id);
    // p2-auth
    const twoFactorEnabled = Boolean((await getTwoFactor(Number(user.id)))?.enabled);

    sendOk(res, {
      id: user.id,
      employeeId: user.employee_id,
      employeeName: user.employee_name,
      designation: user.designation,
      email: user.email,
      mobileNo: user.mobile_no,
      department: user.department_name,
      departmentId: user.department_id,
      lastLoginAt: user.last_login_at,
      mustChangePassword: Boolean(user.must_change_password),
      roles,
      permissions,
      twoFactorEnabled,
      twoFactorEnrollmentRequired: !twoFactorEnabled && rolesRequireTwoFactor(await getAuthPolicy(), roles),
    });
  }),
);

/* ── POST /auth/change-password ─────────────────────────────────────────────── */

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Your current password is required.'),
  newPassword: z.string().min(1, 'A new password is required.'),
});

router.post(
  '/change-password',
  requireAuth,
  validateBody(changePasswordSchema),
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body as z.infer<typeof changePasswordSchema>;
    const userId = req.user!.id;

    const user = await queryOne<{ password_hash: string; employee_id: string; employee_name: string }>(
      'SELECT password_hash, employee_id, employee_name FROM users WHERE id = $1 AND deleted_at IS NULL',
      [userId],
    );
    if (!user) throw AuthenticationError();

    if (!(await verifyPassword(currentPassword, user.password_hash))) {
      await audit({
        actor: actorFrom(req), action: 'PASSWORD_CHANGE', entity: 'user', entityId: userId,
        result: 'FAILURE', message: 'Current password incorrect',
      });
      throw ValidationError('Your current password is incorrect.', [
        { field: 'currentPassword', message: 'Incorrect password.' },
      ]);
    }

    const strength = checkPasswordStrength(newPassword, { employeeId: user.employee_id });
    if (!strength.ok) {
      throw ValidationError('Choose a stronger password.', [
        { field: 'newPassword', message: `Password must ${strength.problems.join(', ')}.` },
      ]);
    }
    if (await verifyPassword(newPassword, user.password_hash)) {
      throw BusinessRuleError('Your new password must be different from your current password.');
    }
    // p2-auth: nor one of the account's recent passwords (auth.password_history_count).
    await assertPasswordNotReused(Number(userId), newPassword, null);

    await execute(
      `UPDATE users
          SET password_hash = $2, must_change_password = FALSE,
              password_changed_at = now(), updated_at = now(), updated_by = $1
        WHERE id = $1`,
      [userId, await hashPassword(newPassword)],
    );

    // Every other session for this user is revoked — a password change must evict
    // anyone holding the old credential.
    await execute(
      'UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
      [userId],
    );
    // p2-auth: and a reset link handed out earlier no longer overrides the password just chosen.
    await execute(
      'UPDATE password_reset_tokens SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL',
      [userId],
    );
    clearRefreshCookie(res);
    // The access token used for this very request must stop working too, and a
    // password-change obligation ends now rather than when the cached state
    // expires — the next sign-in must not still be refused.
    invalidateAuthState(userId);

    await audit({
      actor: actorFrom(req), action: 'PASSWORD_CHANGE', entity: 'user', entityId: userId,
      entityLabel: user.employee_id, message: 'Password changed; all sessions revoked',
    });

    sendOk(res, { message: 'Password changed. Please sign in again with your new password.' });
  }),
);

export default router;
