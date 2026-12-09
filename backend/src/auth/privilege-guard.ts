/**
 * Privilege-escalation guard (package p2-rbac, audit defect UM-02).
 *
 * Before this, a user administrator who was not a Super Admin could tick any non-Super-Admin
 * role on their own account, create an account with the strongest role, or tick every
 * permission on a role they held. The rules every route that changes rights applies:
 *
 *   1. Nobody changes their own roles, permission overrides or account status.
 *   2. Only a Super Admin may grant the Super Admin role, or change, reset, demote or
 *      deactivate a Super Admin account (modules/admin/super-admin-guard.ts).
 *   3. A user who is not a Super Admin may hand out only rights they hold themselves: a role
 *      being ADDED to an account must hold only permissions within the actor's own effective
 *      set, and so must a permission being granted (or a restriction being lifted).
 *      Taking rights away is not an escalation and is not limited by this rule.
 *   4. The last active Super Admin can be neither demoted nor deactivated.
 *
 * The actor's effective set is req.user.permissions, which requireAuth loads live from the
 * database on every request (roles ∪ grants − denies).
 */
import type { Request } from 'express';
import { query, txQuery, type Queryable } from '../db/index.js';
import { AuthenticationError, AuthorizationError, BusinessRuleError } from '../core/errors.js';
import { OMNIPOTENT_ROLES } from './permissions.js';

export {
  assertMayChangeUsers, assertActiveSuperAdminRemains, superAdminsAmong,
} from '../modules/admin/super-admin-guard.js';

function rowsOf<T>(tx: Queryable | undefined, sql: string, params: unknown[]): Promise<T[]> {
  return tx ? txQuery<T>(tx, sql, params) : query<T>(sql, params);
}

function actorOf(req: Request) {
  if (!req.user) throw AuthenticationError();
  return req.user;
}

/** Rule 1: refuses when the actor is the target. `what` names what would change ("roles"). */
export function assertNotSelf(req: Request, targetUserId: number, what: string): void {
  if (Number(actorOf(req).id) === Number(targetUserId)) {
    throw BusinessRuleError(`You cannot change your own ${what}. Another administrator must make this change.`);
  }
}

/** Rule 3 for permissions: every code given must be in the actor's own effective set. */
export function assertWithinOwnRights(req: Request, codes: Iterable<string>, what = 'grant'): void {
  const actor = actorOf(req);
  if (actor.isSuperAdmin) return;
  const missing = [...new Set(codes)].filter((c) => !actor.permissions.has(c)).sort();
  if (missing.length > 0) {
    throw AuthorizationError(
      `You can only ${what} permissions you hold yourself. You do not hold: ${missing.join(', ')}.`,
    );
  }
}

/**
 * Rules 2 and 3 for roles being ADDED to an account (not ones it already has): the Super Admin
 * role only by a Super Admin; any other only when all of its permissions are the actor's own.
 */
export async function assertMayAssignRoles(tx: Queryable | undefined, req: Request, addedRoleIds: number[]): Promise<void> {
  const actor = actorOf(req);
  const ids = [...new Set(addedRoleIds.map(Number))];
  if (ids.length === 0) return;
  const roles = await rowsOf<{ id: number; code: string; name: string }>(
    tx, 'SELECT id, code, name FROM roles WHERE id = ANY($1::bigint[])', [ids],
  );
  if (roles.some((r) => OMNIPOTENT_ROLES.has(r.code)) && !actor.isSuperAdmin) {
    throw BusinessRuleError('Only a Super Admin can grant the Super Admin role.');
  }
  if (actor.isSuperAdmin) return;
  const perms = await rowsOf<{ role_name: string; code: string }>(
    tx,
    `SELECT r.name AS role_name, p.code
       FROM role_permissions rp
       JOIN roles r ON r.id = rp.role_id
       JOIN permissions p ON p.id = rp.permission_id
      WHERE rp.role_id = ANY($1::bigint[])
      ORDER BY r.name, p.code`,
    [ids],
  );
  const missing = perms.filter((p) => !actor.permissions.has(p.code));
  if (missing.length > 0) {
    const byRole = new Map<string, string[]>();
    for (const m of missing) byRole.set(m.role_name, [...(byRole.get(m.role_name) ?? []), m.code]);
    throw AuthorizationError(
      'You can only assign roles whose permissions you hold yourself. ' +
      [...byRole].map(([role, codes]) => `${role} also grants ${codes.join(', ')}`).join('; ') + '.',
    );
  }
}
