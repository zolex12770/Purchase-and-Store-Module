/**
 * Password management and two-factor services (p2-auth, migration 057).
 *
 * Shared by the sign-in routes (auth/routes.ts), the signed-in user's own 2FA routes
 * (auth/two-factor.routes.ts) and the administrators' Security screen
 * (modules/admin/auth-security.routes.ts). Nothing here logs or audits a password,
 * a secret, a code or a token: callers audit only that something happened.
 */
import { query, queryOne, txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { env } from '../config/env.js';
import { AppError, AuthenticationError, BusinessRuleError, ValidationError } from '../core/errors.js';
import { checkPasswordStrength, verifyPassword } from './tokens.js';
import { getAuthPolicy } from './policy.js';
import {
  decryptSecret, generateRecoveryCode, hashOpaqueToken, matchTotp, normaliseRecoveryCode, randomToken,
} from './totp.js';

/* ── Password policy ───────────────────────────────────────────────────────── */

/** Refuses a weak password (field-level message for `field`). */
export function assertStrongPassword(password: string, employeeId: string, field = 'newPassword'): void {
  const strength = checkPasswordStrength(password, { employeeId });
  if (!strength.ok) {
    throw ValidationError('Choose a stronger password.', [
      { field, message: `Password must ${strength.problems.join(', ')}.` },
    ]);
  }
}

/**
 * Refuses a password equal to the current one or to any of the account's most recent ones:
 * auth.password_history_count counts the current password, so 5 means the current one and the
 * four before it. Compared with bcrypt against each stored hash.
 */
export async function assertPasswordNotReused(
  userId: number, newPassword: string, currentHash: string | null,
): Promise<void> {
  const { passwordHistoryCount } = await getAuthPolicy();
  if (currentHash && (await verifyPassword(newPassword, currentHash))) {
    throw BusinessRuleError('Your new password must be different from your current password.');
  }
  const previous = Math.max(0, passwordHistoryCount - 1);
  if (previous === 0) return;
  const rows = await query<{ password_hash: string }>(
    'SELECT password_hash FROM password_history WHERE user_id = $1 ORDER BY changed_at DESC, id DESC LIMIT $2',
    [userId, previous],
  );
  for (const r of rows) {
    if (await verifyPassword(newPassword, r.password_hash)) {
      throw BusinessRuleError(
        `You used this password recently. Choose one you have not used for your last ${passwordHistoryCount} passwords.`,
      );
    }
  }
}

/** Whether the password is older than auth.password_max_age_days (never, while that is 0). */
export async function isPasswordExpired(changedAt: string | Date | null, createdAt: string | Date | null): Promise<boolean> {
  const { passwordMaxAgeDays } = await getAuthPolicy();
  if (passwordMaxAgeDays <= 0) return false;
  const since = changedAt ?? createdAt;
  if (!since) return true;
  return Date.now() - new Date(since).getTime() > passwordMaxAgeDays * 24 * 60 * 60 * 1000;
}

/* ── Sessions ──────────────────────────────────────────────────────────────── */

/** Revokes every live session of the account; returns how many. Call invalidateAuthState after commit. */
export async function revokeAllSessions(tx: Queryable, userId: number): Promise<number> {
  const rows = await txQuery<{ id: string }>(
    tx, 'UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id', [userId],
  );
  return rows.length;
}

/* ── Password reset links ──────────────────────────────────────────────────── */

export const RESET_LINK_MINUTES = 30;

export interface ResetTokenRow {
  id: string;
  user_id: string;
  expires_at: string | Date;
  used_at: string | Date | null;
  revoked_at: string | Date | null;
  employee_id: string;
  employee_name: string;
  is_active: boolean;
}

/** Creates a one-time reset token for the account (revoking its earlier ones); returns the token once. */
export async function createResetToken(tx: Queryable, userId: number, createdBy: number): Promise<{ token: string; expiresAt: string }> {
  await txQuery(
    tx,
    'UPDATE password_reset_tokens SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL',
    [userId],
  );
  const token = randomToken(32);
  const row = await txQueryOne<{ expires_at: string | Date }>(
    tx,
    `INSERT INTO password_reset_tokens (user_id, token_hash, created_by, expires_at)
     VALUES ($1, $2, $3, now() + ($4 || ' minutes')::interval) RETURNING expires_at`,
    [userId, hashOpaqueToken(token, 'reset'), createdBy, String(RESET_LINK_MINUTES)],
  );
  return { token, expiresAt: new Date(row!.expires_at).toISOString() };
}

export type ResetTokenStatus = 'VALID' | 'EXPIRED' | 'USED' | 'REVOKED' | 'INVALID';

export async function findResetToken(token: string): Promise<{ status: ResetTokenStatus; row: ResetTokenRow | null }> {
  if (!token || token.length < 20 || token.length > 200) return { status: 'INVALID', row: null };
  const row = await queryOne<ResetTokenRow>(
    `SELECT t.id, t.user_id, t.expires_at, t.used_at, t.revoked_at, u.employee_id, u.employee_name, u.is_active
       FROM password_reset_tokens t JOIN users u ON u.id = t.user_id AND u.deleted_at IS NULL
      WHERE t.token_hash = $1`,
    [hashOpaqueToken(token, 'reset')],
  );
  if (!row || !row.is_active) return { status: 'INVALID', row: null };
  if (row.used_at) return { status: 'USED', row };
  if (row.revoked_at) return { status: 'REVOKED', row };
  if (new Date(row.expires_at).getTime() <= Date.now()) return { status: 'EXPIRED', row };
  return { status: 'VALID', row };
}

export const RESET_STATUS_MESSAGES: Record<Exclude<ResetTokenStatus, 'VALID'>, string> = {
  EXPIRED: 'This password reset link has expired. Ask your administrator for a new one.',
  USED: 'This password reset link has already been used. Ask your administrator for a new one if you still need it.',
  REVOKED: 'This password reset link was replaced or cancelled. Use the newest link, or ask your administrator for a new one.',
  INVALID: 'This password reset link is not valid. Check that you copied the whole link.',
};

/* ── Two-factor: enrolment state ───────────────────────────────────────────── */

export interface TwoFactorRow {
  user_id: string;
  method: string;
  secret_enc: string | null;
  pending_secret_enc: string | null;
  enabled: boolean;
  enrolled_at: string | Date | null;
  last_verified_at: string | Date | null;
  last_used_step: string | null;
  failed_attempts: number;
  locked_until: string | Date | null;
}

export async function getTwoFactor(userId: number, tx?: Queryable): Promise<TwoFactorRow | null> {
  const sql = 'SELECT * FROM user_two_factor WHERE user_id = $1';
  return tx ? txQueryOne<TwoFactorRow>(tx, sql, [userId]) : queryOne<TwoFactorRow>(sql, [userId]);
}

export async function recoveryCodesRemaining(userId: number): Promise<number> {
  const row = await queryOne<{ n: string }>(
    'SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [userId],
  );
  return Number(row?.n ?? 0);
}

export const RECOVERY_CODE_COUNT = 10;

/** Replaces the account's recovery codes with ten new ones; returns them once (only hashes are stored). */
export async function replaceRecoveryCodes(tx: Queryable, userId: number): Promise<string[]> {
  await txQuery(tx, 'DELETE FROM user_recovery_codes WHERE user_id = $1', [userId]);
  const codes: string[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
    const code = generateRecoveryCode();
    codes.push(code);
    await txQuery(
      tx, 'INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)',
      [userId, hashOpaqueToken(normaliseRecoveryCode(code), 'recovery')],
    );
  }
  return codes;
}

/* ── Two-factor: verifying a code ──────────────────────────────────────────── */

/** Consecutive wrong codes before the account's second factor is locked for ACCOUNT_LOCK_MINUTES. */
export const MAX_TWO_FACTOR_FAILURES = Math.max(3, env.MAX_FAILED_LOGINS);

export type CodeCheck =
  | { ok: true; via: 'TOTP' | 'RECOVERY_CODE'; recoveryCodesLeft?: number }
  | { ok: false; reason: 'WRONG_CODE' | 'REPLAYED' | 'LOCKED' | 'NOT_ENROLLED' | 'UNREADABLE_SECRET'; lockedNow?: boolean };

export function twoFactorLockedError(lockedUntil: string | Date): AppError {
  const minutes = Math.max(1, Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 60000));
  return new AppError(
    'AUTHENTICATION_ERROR', 401,
    `Too many incorrect verification codes. Two-factor sign-in for this account is locked; try again in ${minutes} minute(s).`,
    { details: { reason: 'TWO_FACTOR_LOCKED' } },
  );
}

/** Counts a wrong code; locks the second factor after MAX_TWO_FACTOR_FAILURES in a row. Returns whether it locked now. */
async function recordWrongCode(userId: number): Promise<boolean> {
  const row = await queryOne<{ locked: boolean }>(
    `UPDATE user_two_factor
        SET failed_attempts = CASE WHEN failed_attempts + 1 >= $2 THEN 0 ELSE failed_attempts + 1 END,
            locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN now() + ($3 || ' minutes')::interval ELSE locked_until END,
            updated_at = now()
      WHERE user_id = $1
      RETURNING (locked_until IS NOT NULL AND locked_until > now()) AS locked`,
    [userId, MAX_TWO_FACTOR_FAILURES, String(env.ACCOUNT_LOCK_MINUTES)],
  );
  return Boolean(row?.locked);
}

/**
 * Checks a TOTP code (secret = the enabled one, or the pending one during enrolment) or a
 * recovery code for the account. A TOTP code is accepted once: its step must be later than the
 * last one used, recorded atomically. A recovery code is consumed atomically. Wrong codes count
 * towards the lock (not during enrolment, whose secret the user just received).
 */
export async function checkSecondFactor(
  userId: number,
  input: { code?: string | null; recoveryCode?: string | null },
  options: { pending?: boolean } = {},
): Promise<CodeCheck & { step?: number }> {
  const tf = await getTwoFactor(userId);
  if (!tf) return { ok: false, reason: 'NOT_ENROLLED' };
  if (!options.pending && !tf.enabled) return { ok: false, reason: 'NOT_ENROLLED' };
  if (tf.locked_until && new Date(tf.locked_until).getTime() > Date.now()) return { ok: false, reason: 'LOCKED' };

  if (input.recoveryCode && !options.pending) {
    const normalised = normaliseRecoveryCode(input.recoveryCode);
    const used = normalised.length >= 8
      ? await queryOne<{ id: string }>(
          `UPDATE user_recovery_codes SET used_at = now()
            WHERE id = (SELECT id FROM user_recovery_codes
                         WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL ORDER BY id LIMIT 1)
              AND used_at IS NULL
            RETURNING id`,
          [userId, hashOpaqueToken(normalised, 'recovery')],
        )
      : null;
    if (!used) {
      const lockedNow = await recordWrongCode(userId);
      return { ok: false, reason: 'WRONG_CODE', lockedNow };
    }
    await query(
      'UPDATE user_two_factor SET failed_attempts = 0, last_verified_at = now(), updated_at = now() WHERE user_id = $1',
      [userId],
    );
    return { ok: true, via: 'RECOVERY_CODE', recoveryCodesLeft: await recoveryCodesRemaining(userId) };
  }

  const secret = decryptSecret(options.pending ? tf.pending_secret_enc : tf.secret_enc, userId);
  if (!secret) return { ok: false, reason: 'UNREADABLE_SECRET' };
  const step = matchTotp(secret, String(input.code ?? ''));
  if (step === null) {
    const lockedNow = options.pending ? false : await recordWrongCode(userId);
    return { ok: false, reason: 'WRONG_CODE', lockedNow };
  }
  if (options.pending) return { ok: true, via: 'TOTP', step };

  const claimed = await queryOne<{ user_id: string }>(
    `UPDATE user_two_factor
        SET last_used_step = $2, failed_attempts = 0, last_verified_at = now(), updated_at = now()
      WHERE user_id = $1 AND (last_used_step IS NULL OR last_used_step < $2)
      RETURNING user_id`,
    [userId, step],
  );
  if (!claimed) {
    const lockedNow = await recordWrongCode(userId);
    return { ok: false, reason: 'REPLAYED', lockedNow };
  }
  return { ok: true, via: 'TOTP', step };
}

/** The error for a failed second-factor check (no detail an attacker could use beyond "wrong"). */
export async function secondFactorError(userId: number, check: Exclude<CodeCheck, { ok: true }>): Promise<AppError> {
  if (check.reason === 'LOCKED' || check.lockedNow) {
    const tf = await getTwoFactor(userId);
    return twoFactorLockedError(tf?.locked_until ?? new Date(Date.now() + env.ACCOUNT_LOCK_MINUTES * 60000));
  }
  if (check.reason === 'REPLAYED') {
    return ValidationError('That code has already been used. Wait for the next code from your authenticator app.', [
      { field: 'code', message: 'Code already used.' },
    ]);
  }
  if (check.reason === 'NOT_ENROLLED') return BusinessRuleError('Two-factor authentication is not set up for this account.');
  if (check.reason === 'UNREADABLE_SECRET') {
    return BusinessRuleError(
      'The stored authenticator key can no longer be read (the server key changed). Ask an administrator to reset your two-factor authentication.',
    );
  }
  return ValidationError('The verification code is incorrect.', [{ field: 'code', message: 'Incorrect code.' }]);
}

/* ── Sign-in challenges ────────────────────────────────────────────────────── */

export const CHALLENGE_MINUTES = 5;
export const MAX_CHALLENGE_ATTEMPTS = 5;

export async function createLoginChallenge(userId: number): Promise<{ challengeToken: string; expiresAt: string }> {
  // Expired and finished challenges are of no further use.
  await query(
    `DELETE FROM login_challenges WHERE expires_at < now() - interval '1 day' OR (user_id = $1 AND used_at IS NOT NULL)`,
    [userId],
  );
  const challengeToken = randomToken(32);
  const row = await queryOne<{ expires_at: string | Date }>(
    `INSERT INTO login_challenges (user_id, challenge_hash, expires_at)
     VALUES ($1, $2, now() + ($3 || ' minutes')::interval) RETURNING expires_at`,
    [userId, hashOpaqueToken(challengeToken, 'challenge'), String(CHALLENGE_MINUTES)],
  );
  return { challengeToken, expiresAt: new Date(row!.expires_at).toISOString() };
}

export interface ChallengeRow { id: string; user_id: string; attempts: number }

export function challengeExpiredError(): AppError {
  return new AppError('AUTHENTICATION_ERROR', 401, 'This sign-in attempt has expired. Please sign in again.', {
    details: { reason: 'CHALLENGE_EXPIRED' },
  });
}

/** The live challenge for the token, or the "sign in again" error. */
export async function findLiveChallenge(token: string): Promise<ChallengeRow> {
  if (!token || token.length > 200) throw challengeExpiredError();
  const row = await queryOne<ChallengeRow>(
    `SELECT id, user_id, attempts FROM login_challenges
      WHERE challenge_hash = $1 AND used_at IS NULL AND expires_at > now() AND attempts < $2`,
    [hashOpaqueToken(token, 'challenge'), MAX_CHALLENGE_ATTEMPTS],
  );
  if (!row) throw challengeExpiredError();
  return row;
}

/** Counts a wrong code against the challenge; the fifth ends it. Returns attempts left. */
export async function failChallenge(id: string): Promise<number> {
  const row = await queryOne<{ attempts: number }>(
    `UPDATE login_challenges
        SET attempts = attempts + 1,
            used_at = CASE WHEN attempts + 1 >= $2 THEN now() ELSE used_at END
      WHERE id = $1 RETURNING attempts`,
    [id, MAX_CHALLENGE_ATTEMPTS],
  );
  return Math.max(0, MAX_CHALLENGE_ATTEMPTS - Number(row?.attempts ?? MAX_CHALLENGE_ATTEMPTS));
}

/** Marks the challenge used; false when another request already did (single use). */
export async function consumeChallenge(id: string): Promise<boolean> {
  const row = await queryOne<{ id: string }>(
    'UPDATE login_challenges SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now() RETURNING id',
    [id],
  );
  return Boolean(row);
}

export { AuthenticationError };
