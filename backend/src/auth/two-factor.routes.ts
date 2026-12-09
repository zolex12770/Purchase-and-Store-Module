/**
 * The signed-in user's own two-factor authentication (p2-auth, migration 057).
 *
 *   GET  /me/2fa/status          enabled, method, recovery codes left, whether the role requires it
 *   POST /me/2fa/setup           new pending secret: { otpauthUri, secret } (shown to this user only)
 *   POST /me/2fa/verify-setup    { code } enables 2FA once a code from the app is right; returns
 *                                the ten recovery codes ONCE
 *   POST /me/2fa/disable         { password, code } turns it off (refused while the role requires it)
 *   POST /me/2fa/recovery-codes  { code } replaces the recovery codes; returns the new ones ONCE
 *
 * Mounted on the guarded router, so every call needs a live session; every statement is scoped
 * to req.user.id. Secrets and codes are never logged or audited: the audit says what happened.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery } from '../db/index.js';
import { asyncHandler, sendOk, validateBody } from '../core/http.js';
import { BusinessRuleError, ConflictError, ValidationError } from '../core/errors.js';
import { auditIn, audit, actorFrom } from '../core/audit.js';
import { invalidateAuthState } from './middleware.js';
import { verifyPassword } from './tokens.js';
import { getAuthPolicy, rolesRequireTwoFactor } from './policy.js';
import { encryptSecret, generateTotpSecret, otpauthUri, TOTP_ISSUER, TOTP_DIGITS, TOTP_PERIOD_SECONDS } from './totp.js';
import {
  getTwoFactor, recoveryCodesRemaining, replaceRecoveryCodes, checkSecondFactor, secondFactorError,
  RECOVERY_CODE_COUNT,
} from './security.js';

const router = Router();

const iso = (v: string | Date | null | undefined) => (v ? new Date(v).toISOString() : null);

async function requiredForMe(roles: string[]): Promise<boolean> {
  return rolesRequireTwoFactor(await getAuthPolicy(), roles);
}

router.get(
  '/status',
  asyncHandler(async (req, res) => {
    const userId = Number(req.user!.id);
    const tf = await getTwoFactor(userId);
    sendOk(res, {
      enabled: Boolean(tf?.enabled),
      method: tf?.enabled ? tf.method : null,
      enrolledAt: iso(tf?.enrolled_at),
      lastVerifiedAt: iso(tf?.last_verified_at),
      pendingSetup: Boolean(tf?.pending_secret_enc) && !tf?.enabled,
      recoveryCodesRemaining: tf?.enabled ? await recoveryCodesRemaining(userId) : 0,
      required: await requiredForMe(req.user!.roles),
      lockedUntil: tf?.locked_until && new Date(tf.locked_until).getTime() > Date.now() ? iso(tf.locked_until) : null,
    });
  }),
);

router.post(
  '/setup',
  asyncHandler(async (req, res) => {
    const userId = Number(req.user!.id);
    const tf = await getTwoFactor(userId);
    if (tf?.enabled) {
      throw ConflictError('Two-factor authentication is already on. Turn it off first to enrol a new authenticator.');
    }
    const secret = generateTotpSecret();
    await query(
      `INSERT INTO user_two_factor (user_id, method, pending_secret_enc, enabled, updated_at)
       VALUES ($1, 'TOTP', $2, FALSE, now())
       ON CONFLICT (user_id) DO UPDATE SET pending_secret_enc = EXCLUDED.pending_secret_enc, updated_at = now()`,
      [userId, encryptSecret(secret, userId)],
    );
    sendOk(res, {
      otpauthUri: otpauthUri(secret, req.user!.employeeId),
      secret,
      issuer: TOTP_ISSUER,
      accountName: req.user!.employeeId,
      digits: TOTP_DIGITS,
      period: TOTP_PERIOD_SECONDS,
    });
  }),
);

const codeSchema = z.object({ code: z.string().trim().min(1, 'Enter the 6-digit code from your authenticator app.').max(20) });

router.post(
  '/verify-setup',
  validateBody(codeSchema),
  asyncHandler(async (req, res) => {
    const userId = Number(req.user!.id);
    const { code } = req.body as z.infer<typeof codeSchema>;
    const tf = await getTwoFactor(userId);
    if (tf?.enabled) throw ConflictError('Two-factor authentication is already on.');
    if (!tf?.pending_secret_enc) throw BusinessRuleError('Start the set-up again: no authenticator is waiting to be confirmed.');

    const check = await checkSecondFactor(userId, { code }, { pending: true });
    if (!check.ok) {
      await audit({
        actor: actorFrom(req), action: 'TWO_FACTOR_ENABLE', entity: 'user', entityId: userId,
        entityLabel: req.user!.employeeId, result: 'FAILURE', message: 'Two-factor set-up code incorrect',
      });
      throw await secondFactorError(userId, check);
    }

    const recoveryCodes = await withTransaction(async (tx) => {
      const enabled = await txQuery(
        tx,
        `UPDATE user_two_factor
            SET secret_enc = pending_secret_enc, pending_secret_enc = NULL, enabled = TRUE, method = 'TOTP',
                enrolled_at = now(), last_verified_at = now(), last_used_step = $2,
                failed_attempts = 0, locked_until = NULL, updated_at = now()
          WHERE user_id = $1 AND enabled = FALSE AND pending_secret_enc IS NOT NULL
          RETURNING user_id`,
        [userId, check.step ?? null],
      );
      if (enabled.length === 0) throw ConflictError('Two-factor authentication was changed meanwhile. Reload and try again.');
      const codes = await replaceRecoveryCodes(tx, userId);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'TWO_FACTOR_ENABLE', entity: 'user', entityId: userId,
        entityLabel: req.user!.employeeId,
        message: `Two-factor authentication turned on (authenticator app); ${RECOVERY_CODE_COUNT} recovery codes issued`,
      });
      return codes;
    });
    invalidateAuthState(userId);
    sendOk(res, {
      enabled: true,
      recoveryCodes,
      message: 'Two-factor authentication is on. Save these recovery codes now: they are shown only once.',
    });
  }),
);

const disableSchema = z.object({
  password: z.string().min(1, 'Enter your password.').max(200),
  code: z.string().trim().min(1, 'Enter the 6-digit code from your authenticator app.').max(20),
});

router.post(
  '/disable',
  validateBody(disableSchema),
  asyncHandler(async (req, res) => {
    const userId = Number(req.user!.id);
    const { password, code } = req.body as z.infer<typeof disableSchema>;
    const tf = await getTwoFactor(userId);
    if (!tf?.enabled) throw BusinessRuleError('Two-factor authentication is not on for your account.');
    if (await requiredForMe(req.user!.roles)) {
      throw BusinessRuleError('Your role requires two-factor authentication, so it cannot be turned off. An administrator can reset it if you lost your authenticator.');
    }
    const user = await queryOne<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [userId]);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      await audit({
        actor: actorFrom(req), action: 'TWO_FACTOR_DISABLE', entity: 'user', entityId: userId,
        entityLabel: req.user!.employeeId, result: 'FAILURE', message: 'Password incorrect',
      });
      throw ValidationError('Your password is incorrect.', [{ field: 'password', message: 'Incorrect password.' }]);
    }
    const check = await checkSecondFactor(userId, { code });
    if (!check.ok) {
      await audit({
        actor: actorFrom(req), action: 'TWO_FACTOR_DISABLE', entity: 'user', entityId: userId,
        entityLabel: req.user!.employeeId, result: 'FAILURE', message: 'Verification code incorrect',
      });
      throw await secondFactorError(userId, check);
    }
    await withTransaction(async (tx) => {
      await txQuery(tx, 'DELETE FROM user_recovery_codes WHERE user_id = $1', [userId]);
      await txQuery(tx, 'DELETE FROM login_challenges WHERE user_id = $1', [userId]);
      await txQuery(tx, 'DELETE FROM user_two_factor WHERE user_id = $1', [userId]);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'TWO_FACTOR_DISABLE', entity: 'user', entityId: userId,
        entityLabel: req.user!.employeeId, message: 'Two-factor authentication turned off by the user',
      });
    });
    invalidateAuthState(userId);
    sendOk(res, { enabled: false, message: 'Two-factor authentication is off. Your password alone now signs you in.' });
  }),
);

router.post(
  '/recovery-codes',
  validateBody(codeSchema),
  asyncHandler(async (req, res) => {
    const userId = Number(req.user!.id);
    const { code } = req.body as z.infer<typeof codeSchema>;
    const tf = await getTwoFactor(userId);
    if (!tf?.enabled) throw BusinessRuleError('Turn on two-factor authentication first.');
    const check = await checkSecondFactor(userId, { code });
    if (!check.ok) {
      await audit({
        actor: actorFrom(req), action: 'TWO_FACTOR_RECOVERY_CODES', entity: 'user', entityId: userId,
        entityLabel: req.user!.employeeId, result: 'FAILURE', message: 'Verification code incorrect',
      });
      throw await secondFactorError(userId, check);
    }
    const recoveryCodes = await withTransaction(async (tx) => {
      const codes = await replaceRecoveryCodes(tx, userId);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'TWO_FACTOR_RECOVERY_CODES', entity: 'user', entityId: userId,
        entityLabel: req.user!.employeeId, message: `Recovery codes replaced (${RECOVERY_CODE_COUNT} new; the old ones no longer work)`,
      });
      return codes;
    });
    sendOk(res, { recoveryCodes, message: 'New recovery codes issued. The old ones no longer work. They are shown only once.' });
  }),
);

export default router;
