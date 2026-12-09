/**
 * Two-factor authentication status per user (package p2-rbac).
 *
 * Two-factor sign-in is built by another package, which creates the table
 * `user_two_factor (user_id, enabled, ...)`. Until that table exists nobody has 2FA, so every
 * user reads as disabled; once it exists, a user is enabled when any of their rows says so.
 * This module never creates the table.
 */
import { query, queryOne } from '../db/index.js';

/** Whether the two-factor table has been created yet. */
export async function twoFactorTableExists(): Promise<boolean> {
  const row = await queryOne<{ present: boolean }>(
    "SELECT to_regclass('public.user_two_factor') IS NOT NULL AS present",
  );
  return Boolean(row?.present);
}

/** userId → whether two-factor sign-in is enabled. Every id given is in the map. */
export async function getTwoFactorStatusMap(userIds: number[]): Promise<Map<number, boolean>> {
  const ids = [...new Set(userIds.map(Number))];
  const map = new Map<number, boolean>(ids.map((id) => [id, false]));
  if (ids.length === 0 || !(await twoFactorTableExists())) return map;
  const rows = await query<{ user_id: string | number; enabled: boolean }>(
    `SELECT user_id, bool_or(COALESCE(enabled, FALSE)) AS enabled
       FROM user_two_factor
      WHERE user_id = ANY($1::bigint[])
      GROUP BY user_id`,
    [ids],
  );
  for (const r of rows) map.set(Number(r.user_id), Boolean(r.enabled));
  return map;
}

/**
 * SQL condition (on users aliased `u`) for the 2FA filter of the rights dashboard.
 * Without the table nobody is enabled: "enabled" matches nobody and "disabled" everybody.
 */
export async function twoFactorFilterSql(wanted: 'enabled' | 'disabled'): Promise<string> {
  if (!(await twoFactorTableExists())) return wanted === 'enabled' ? 'FALSE' : 'TRUE';
  const enabled = 'EXISTS (SELECT 1 FROM user_two_factor tf WHERE tf.user_id = u.id AND tf.enabled = TRUE)';
  return wanted === 'enabled' ? enabled : `NOT ${enabled}`;
}
