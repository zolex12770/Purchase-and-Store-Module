/**
 * Security & Authentication administration (p2-auth, migration 057).
 *
 *   GET  /admin/security/passwords                       password state of every account (user.view)
 *   GET  /admin/security/two-factor                      two-factor state of every account (user.view)
 *   POST /admin/security/users/:id/temporary-password    server-generated password, shown ONCE (user.edit)
 *   POST /admin/security/users/:id/reset-link            one-time reset link, shown ONCE (user.edit)
 *   POST /admin/security/users/:id/force-password-change (user.edit)
 *   POST /admin/security/users/:id/revoke-sessions       (user.edit)
 *   POST /admin/security/users/:id/unlock                clears the sign-in and 2FA lockouts (user.edit)
 *   POST /admin/security/users/:id/reset-2fa             removes the authenticator and recovery codes (user.edit)
 *
 * Every action: only a Super Admin may act on a Super Admin account (super-admin-guard), nobody
 * on their own account (that is the Security page's job, with their own password), audited in the
 * same transaction. A temporary password or reset link is in the response body only: it is never
 * logged, audited or stored (only a bcrypt hash / an HMAC of the link token is). There is no mail
 * provider, so the administrator hands it over by a secure channel.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateQuery, parsedQuery, listQuerySchema, resolveSort, offsetOf, idParam,
} from '../../core/http.js';
import { BusinessRuleError, NotFoundError } from '../../core/errors.js';
import { requirePermission, invalidateAuthState } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { env } from '../../config/env.js';
import { hashPassword, generateTemporaryPassword } from '../../auth/tokens.js';
import { getAuthPolicy, rolesRequireTwoFactor } from '../../auth/policy.js';
import { createResetToken, revokeAllSessions, RESET_LINK_MINUTES } from '../../auth/security.js';
import { assertMayChangeUsers } from './super-admin-guard.js';

const router = Router();

const listSchema = listQuerySchema.extend({
  status: z.enum(['all', 'active', 'inactive', 'locked', 'reset_required']).default('all'),
  twoFactor: z.enum(['all', 'enabled', 'not_enrolled', 'required_missing']).default('all'),
});

const SORTABLE: Record<string, string> = {
  employeeId: 'u.employee_id',
  employeeName: 'u.employee_name',
  passwordChangedAt: 'u.password_changed_at',
  lastLoginAt: 'u.last_login_at',
};

function baseFilter(q: z.infer<typeof listSchema>): SqlBuilder {
  const b = new SqlBuilder();
  b.addRaw('u.deleted_at IS NULL');
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(`(lower(u.employee_name) LIKE ${p} OR lower(u.employee_id) LIKE ${p})`);
  }
  if (q.status === 'active') b.addRaw('u.is_active = TRUE');
  if (q.status === 'inactive') b.addRaw('u.is_active = FALSE');
  if (q.status === 'locked') b.addRaw('u.locked_until IS NOT NULL AND u.locked_until > now()');
  if (q.status === 'reset_required') b.addRaw('u.must_change_password = TRUE');
  return b;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

router.get(
  '/passwords',
  requirePermission('user.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = baseFilter(q);
    const total = await queryOne<{ n: string }>(`SELECT COUNT(*) AS n FROM users u ${b.where()}`, b.params);
    const order = resolveSort(q, SORTABLE, 'employeeName');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const rows = await query<Record<string, unknown>>(
      `SELECT u.id, u.employee_id, u.employee_name, u.is_active, u.must_change_password,
              u.password_changed_at, u.created_at, u.failed_login_count, u.locked_until, u.last_login_at,
              (SELECT MAX(a.created_at) FROM audit_logs a
                WHERE a.entity = 'user' AND a.entity_id = u.id::text AND a.result = 'SUCCESS'
                  AND a.action IN ('PASSWORD_RESET', 'PASSWORD_RESET_LINK')) AS last_reset_at,
              (SELECT COUNT(*) FROM user_sessions s
                WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > now())::int AS active_sessions,
              (SELECT COUNT(*) FROM password_reset_tokens t
                WHERE t.user_id = u.id AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now())::int AS open_reset_links,
              COALESCE((SELECT json_agg(r.code ORDER BY r.code) FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                         WHERE ur.user_id = u.id), '[]'::json) AS roles
         FROM users u ${b.where()} ORDER BY ${order} NULLS LAST, u.id LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    const { passwordMaxAgeDays, passwordHistoryCount } = await getAuthPolicy();
    const maxAgeMs = passwordMaxAgeDays * 24 * 60 * 60 * 1000;
    sendPage(res, rows.map((r) => {
      const since = r.password_changed_at ?? r.created_at;
      return {
        id: Number(r.id),
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        isActive: Boolean(r.is_active),
        roles: r.roles,
        passwordChangedAt: iso(r.password_changed_at),
        mustChangePassword: Boolean(r.must_change_password),
        passwordExpired: passwordMaxAgeDays > 0 && (!since || Date.now() - new Date(since as string).getTime() > maxAgeMs),
        lastResetAt: iso(r.last_reset_at),
        failedLoginCount: Number(r.failed_login_count ?? 0),
        lockedUntil: r.locked_until && new Date(r.locked_until as string).getTime() > Date.now() ? iso(r.locked_until) : null,
        lastLoginAt: iso(r.last_login_at),
        activeSessions: Number(r.active_sessions ?? 0),
        openResetLinks: Number(r.open_reset_links ?? 0),
      };
    }), Number(total?.n ?? 0), q.page, q.pageSize, { policy: { passwordMaxAgeDays, passwordHistoryCount } });
  }),
);

router.get(
  '/two-factor',
  requirePermission('user.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const policy = await getAuthPolicy();
    const b = baseFilter(q);
    if (q.twoFactor === 'enabled') b.addRaw('tf.enabled = TRUE');
    if (q.twoFactor === 'not_enrolled' || q.twoFactor === 'required_missing') b.addRaw('COALESCE(tf.enabled, FALSE) = FALSE');
    if (q.twoFactor === 'required_missing') {
      const p = b.push(policy.twoFactorRequiredRoles);
      b.addRaw(`EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.code = ANY(${p}))`);
    }
    const from = 'FROM users u LEFT JOIN user_two_factor tf ON tf.user_id = u.id';
    const total = await queryOne<{ n: string }>(`SELECT COUNT(*) AS n ${from} ${b.where()}`, b.params);
    const order = resolveSort(q, SORTABLE, 'employeeName');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const rows = await query<Record<string, unknown>>(
      `SELECT u.id, u.employee_id, u.employee_name, u.is_active,
              COALESCE(tf.enabled, FALSE) AS enabled, tf.method, tf.enrolled_at, tf.last_verified_at, tf.locked_until,
              (tf.pending_secret_enc IS NOT NULL) AS pending,
              (SELECT COUNT(*) FROM user_recovery_codes c WHERE c.user_id = u.id AND c.used_at IS NULL)::int AS codes_left,
              COALESCE((SELECT json_agg(r.code ORDER BY r.code) FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                         WHERE ur.user_id = u.id), '[]'::json) AS roles
         ${from} ${b.where()} ORDER BY ${order} NULLS LAST, u.id LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    const summary = await queryOne<{ enabled: string; users: string }>(
      `SELECT COUNT(*) FILTER (WHERE tf.enabled) AS enabled, COUNT(*) AS users
         FROM users u LEFT JOIN user_two_factor tf ON tf.user_id = u.id WHERE u.deleted_at IS NULL AND u.is_active`,
    );
    sendPage(res, rows.map((r) => {
      const roles = (r.roles as string[]) ?? [];
      const enabled = Boolean(r.enabled);
      const required = rolesRequireTwoFactor(policy, roles);
      return {
        id: Number(r.id),
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        isActive: Boolean(r.is_active),
        roles,
        enabled,
        method: enabled ? (r.method ?? 'TOTP') : null,
        enrolledAt: iso(r.enrolled_at),
        lastVerifiedAt: iso(r.last_verified_at),
        recoveryCodesRemaining: enabled ? Number(r.codes_left ?? 0) : 0,
        lockedUntil: r.locked_until && new Date(r.locked_until as string).getTime() > Date.now() ? iso(r.locked_until) : null,
        required,
        enrollmentStatus: enabled ? 'ENABLED' : r.pending ? 'PENDING' : required ? 'REQUIRED' : 'NOT_ENROLLED',
      };
    }), Number(total?.n ?? 0), q.page, q.pageSize, {
      policy: { requiredRoles: policy.twoFactorRequiredRoles },
      summary: { enabled: Number(summary?.enabled ?? 0), activeUsers: Number(summary?.users ?? 0) },
    });
  }),
);

/* ── Actions ───────────────────────────────────────────────────────────────── */

interface Target { id: number; employee_id: string; employee_name: string; is_active: boolean }

/** The account an action is for, after the two rules: SA targets need an SA, and never oneself. */
async function targetOf(req: Request): Promise<Target> {
  const id = idParam(req);
  if (id === Number(req.user!.id)) {
    throw BusinessRuleError('You cannot do this to your own account here. Use My Security to change your own password or two-factor authentication.');
  }
  const user = await queryOne<Target>(
    'SELECT id, employee_id, employee_name, is_active FROM users WHERE id = $1 AND deleted_at IS NULL', [id],
  );
  if (!user) throw NotFoundError('User');
  await assertMayChangeUsers(undefined, req, [id]);
  return { ...user, id };
}

router.post(
  '/users/:id/temporary-password',
  requirePermission('user.edit'),
  asyncHandler(async (req, res) => {
    const target = await targetOf(req);
    if (!target.is_active) throw BusinessRuleError('This account is deactivated. Activate it before setting a password.');
    const temporaryPassword = generateTemporaryPassword(target.employee_id);
    const hash = await hashPassword(temporaryPassword);
    const revoked = await withTransaction(async (tx) => {
      await txQuery(
        tx,
        `UPDATE users SET password_hash = $2, must_change_password = TRUE, failed_login_count = 0, locked_until = NULL,
                password_changed_at = now(), updated_at = now(), updated_by = $3
          WHERE id = $1`,
        [target.id, hash, req.user!.id],
      );
      await txQuery(
        tx, 'UPDATE password_reset_tokens SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL',
        [target.id],
      );
      const n = await revokeAllSessions(tx, target.id);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'PASSWORD_RESET', entity: 'user', entityId: target.id,
        entityLabel: target.employee_id,
        message: `Temporary password generated by administrator (change required at next sign-in); ${n} session(s) revoked`,
      });
      return n;
    });
    invalidateAuthState(target.id);
    res.setHeader('Cache-Control', 'no-store');
    sendOk(res, {
      temporaryPassword,
      mustChangePassword: true,
      sessionsRevoked: revoked,
      message: `Temporary password for ${target.employee_name}. It is shown only now: hand it over in person or by another secure channel. They must change it at their next sign-in.`,
    });
  }),
);

router.post(
  '/users/:id/reset-link',
  requirePermission('user.edit'),
  asyncHandler(async (req, res) => {
    const target = await targetOf(req);
    if (!target.is_active) throw BusinessRuleError('This account is deactivated. Activate it before sending a reset link.');
    const { token, expiresAt } = await withTransaction(async (tx) => {
      const created = await createResetToken(tx, target.id, Number(req.user!.id));
      await auditIn(tx, {
        actor: actorFrom(req), action: 'PASSWORD_RESET_LINK', entity: 'user', entityId: target.id,
        entityLabel: target.employee_id,
        message: `One-time password reset link created (valid ${RESET_LINK_MINUTES} minutes; earlier links cancelled)`,
      });
      return created;
    });
    const base = env.FRONTEND_URL.replace(/\/+$/, '');
    res.setHeader('Cache-Control', 'no-store');
    sendOk(res, {
      resetUrl: `${base}/reset-password?token=${encodeURIComponent(token)}`,
      expiresAt,
      validMinutes: RESET_LINK_MINUTES,
      message: `Reset link for ${target.employee_name}. It is shown only now, works once and expires in ${RESET_LINK_MINUTES} minutes. There is no e-mail service: send it by a secure channel.`,
    });
  }),
);

router.post(
  '/users/:id/force-password-change',
  requirePermission('user.edit'),
  asyncHandler(async (req, res) => {
    const target = await targetOf(req);
    await withTransaction(async (tx) => {
      await txQuery(
        tx, 'UPDATE users SET must_change_password = TRUE, updated_at = now(), updated_by = $2 WHERE id = $1',
        [target.id, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'PASSWORD_FORCE_CHANGE', entity: 'user', entityId: target.id,
        entityLabel: target.employee_id, message: 'Password change required at next request (set by administrator)',
      });
    });
    invalidateAuthState(target.id);
    sendOk(res, { message: `${target.employee_name} must change their password before they can continue.` });
  }),
);

router.post(
  '/users/:id/revoke-sessions',
  requirePermission('user.edit'),
  asyncHandler(async (req, res) => {
    const target = await targetOf(req);
    const n = await withTransaction(async (tx) => {
      const revoked = await revokeAllSessions(tx, target.id);
      await txQuery(tx, 'DELETE FROM login_challenges WHERE user_id = $1', [target.id]);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'SESSION_REVOKE', entity: 'user', entityId: target.id,
        entityLabel: target.employee_id, message: `All sessions revoked by administrator (${revoked})`,
      });
      return revoked;
    });
    invalidateAuthState(target.id);
    sendOk(res, { sessionsRevoked: n, message: `${target.employee_name} has been signed out everywhere (${n} session(s)).` });
  }),
);

router.post(
  '/users/:id/unlock',
  requirePermission('user.edit'),
  asyncHandler(async (req, res) => {
    const target = await targetOf(req);
    await withTransaction(async (tx) => {
      await txQuery(
        tx, 'UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = now(), updated_by = $2 WHERE id = $1',
        [target.id, req.user!.id],
      );
      await txQuery(
        tx, 'UPDATE user_two_factor SET failed_attempts = 0, locked_until = NULL, updated_at = now() WHERE user_id = $1',
        [target.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'ACCOUNT_UNLOCK', entity: 'user', entityId: target.id,
        entityLabel: target.employee_id, message: 'Sign-in and two-factor lockouts cleared by administrator',
      });
    });
    invalidateAuthState(target.id);
    sendOk(res, { message: `${target.employee_name} can sign in again.` });
  }),
);

router.post(
  '/users/:id/reset-2fa',
  requirePermission('user.edit'),
  asyncHandler(async (req, res) => {
    const target = await targetOf(req);
    const had = await withTransaction(async (tx) => {
      const rows = await txQuery<{ enabled: boolean }>(tx, 'DELETE FROM user_two_factor WHERE user_id = $1 RETURNING enabled', [target.id]);
      await txQuery(tx, 'DELETE FROM user_recovery_codes WHERE user_id = $1', [target.id]);
      await txQuery(tx, 'DELETE FROM login_challenges WHERE user_id = $1', [target.id]);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'TWO_FACTOR_RESET', entity: 'user', entityId: target.id,
        entityLabel: target.employee_id,
        message: rows.some((r) => r.enabled)
          ? 'Two-factor authentication reset by administrator (authenticator and recovery codes removed)'
          : 'Two-factor reset by administrator (no authenticator was enrolled)',
      });
      return rows.some((r) => r.enabled);
    });
    invalidateAuthState(target.id);
    const roles = await query<{ code: string }>(
      'SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1', [target.id],
    );
    const required = rolesRequireTwoFactor(await getAuthPolicy(), roles.map((r) => r.code));
    sendOk(res, {
      wasEnabled: had,
      message: required
        ? `${target.employee_name}'s two-factor authentication was reset. Their role requires it, so they will enrol a new authenticator at their next sign-in.`
        : `${target.employee_name}'s two-factor authentication was reset. They sign in with their password and may enrol again.`,
    });
  }),
);

export default router;
