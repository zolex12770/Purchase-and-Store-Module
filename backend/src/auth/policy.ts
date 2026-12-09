/**
 * Authentication policy settings (p2-auth, migration 057).
 *
 *   auth.password_history_count  how many recent passwords (the current one included) a new one
 *                                must differ from; 0 or 1 refuses only the current password.
 *   auth.password_max_age_days   days until a password expires (0 = never). An expired password
 *                                must be changed at the next sign-in.
 *   auth.2fa_required_roles      role codes whose users must enrol in two-factor authentication.
 *
 * Read from app_settings (administrators change them on the Settings screen) and cached for a
 * few seconds. A missing or malformed value falls back to its default: a backup restored from
 * before migration 057 carries none of the three keys.
 */
import { query } from '../db/index.js';

export interface AuthPolicy {
  passwordHistoryCount: number;
  passwordMaxAgeDays: number;
  twoFactorRequiredRoles: string[];
}

export const DEFAULT_AUTH_POLICY: AuthPolicy = {
  passwordHistoryCount: 5,
  passwordMaxAgeDays: 0,
  twoFactorRequiredRoles: [],
};

const POLICY_TTL_MS = 15_000;
let cached: { policy: AuthPolicy; loadedAt: number } | null = null;

export function invalidateAuthPolicy(): void {
  cached = null;
}

function wholeNumber(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export async function getAuthPolicy(): Promise<AuthPolicy> {
  if (cached && Date.now() - cached.loadedAt < POLICY_TTL_MS) return cached.policy;
  const rows = await query<{ key: string; value: unknown }>(
    `SELECT key, value FROM app_settings
      WHERE key IN ('auth.password_history_count', 'auth.password_max_age_days', 'auth.2fa_required_roles')`,
  );
  const value = (k: string) => rows.find((r) => r.key === k)?.value;
  const roles = value('auth.2fa_required_roles');
  const policy: AuthPolicy = {
    passwordHistoryCount: wholeNumber(value('auth.password_history_count'), 0, 24, DEFAULT_AUTH_POLICY.passwordHistoryCount),
    passwordMaxAgeDays: wholeNumber(value('auth.password_max_age_days'), 0, 3650, DEFAULT_AUTH_POLICY.passwordMaxAgeDays),
    twoFactorRequiredRoles: Array.isArray(roles)
      ? roles.filter((r): r is string => typeof r === 'string' && r.trim() !== '').map((r) => r.trim().toUpperCase())
      : [],
  };
  cached = { policy, loadedAt: Date.now() };
  return policy;
}

/** Whether any of `roles` must use two-factor authentication under `policy`. */
export function rolesRequireTwoFactor(policy: AuthPolicy, roles: string[]): boolean {
  if (policy.twoFactorRequiredRoles.length === 0) return false;
  const required = new Set(policy.twoFactorRequiredRoles);
  return roles.some((r) => required.has(r.toUpperCase()));
}
