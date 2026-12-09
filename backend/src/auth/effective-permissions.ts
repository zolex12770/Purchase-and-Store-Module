/**
 * Effective permissions of a user (package p2-rbac, migration 056).
 *
 * The ONE definition of what a user may do, used by the request middleware (every
 * requirePermission check), by sign-in and /auth/me, and by the User-wise Rights & Access
 * screens, so what an administrator sees there is exactly what the backend authorises:
 *
 *     effective = (permissions of the user's ACTIVE roles  ∪  GRANT overrides)  −  DENY overrides
 *
 * A DENY always wins, over a role and over a GRANT. A holder of an active Super Admin role
 * (OMNIPOTENT_ROLES) holds every permission in the catalogue and is never affected by overrides
 * (the API also refuses to write any for such an account).
 */
import { query, txQuery, type Queryable } from '../db/index.js';
import { OMNIPOTENT_ROLES, PERMISSION_CODES } from './permissions.js';

export interface RoleRef {
  id: number;
  code: string;
  name: string;
  isActive: boolean;
}

export interface OverrideRow {
  code: string;
  permissionId: number;
  effect: 'GRANT' | 'DENY';
  reason: string;
  createdAt: string | null;
  createdBy: number | null;
  createdByName: string | null;
}

export interface PermissionBreakdown {
  userId: number;
  /** Every role assigned to the user (an inactive role is listed but grants nothing). */
  roles: RoleRef[];
  /** Codes of the ACTIVE roles: what the access token and /auth/me report. */
  activeRoleCodes: string[];
  isSuperAdmin: boolean;
  /** Permission code → names of the active roles that grant it. */
  inherited: Map<string, string[]>;
  grants: Map<string, OverrideRow>;
  denies: Map<string, OverrideRow>;
  effective: Set<string>;
}

function rowsOf<T>(tx: Queryable | undefined, sql: string, params: unknown[]): Promise<T[]> {
  return tx ? txQuery<T>(tx, sql, params) : query<T>(sql, params);
}

/** Computes the breakdown for several users at once (three queries, whatever the count). */
export async function loadPermissionBreakdowns(
  userIds: number[],
  tx?: Queryable,
): Promise<Map<number, PermissionBreakdown>> {
  const ids = [...new Set(userIds.map(Number))];
  const out = new Map<number, PermissionBreakdown>();
  for (const id of ids) {
    out.set(id, {
      userId: id, roles: [], activeRoleCodes: [], isSuperAdmin: false,
      inherited: new Map(), grants: new Map(), denies: new Map(), effective: new Set(),
    });
  }
  if (ids.length === 0) return out;

  const roleRows = await rowsOf<{ user_id: string | number; id: string | number; code: string; name: string; is_active: boolean }>(
    tx,
    `SELECT ur.user_id, r.id, r.code, r.name, r.is_active
       FROM user_roles ur JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ANY($1::bigint[])
      ORDER BY r.code`,
    [ids],
  );
  for (const r of roleRows) {
    const b = out.get(Number(r.user_id));
    if (!b) continue;
    b.roles.push({ id: Number(r.id), code: r.code, name: r.name, isActive: Boolean(r.is_active) });
    if (r.is_active) b.activeRoleCodes.push(r.code);
  }

  const permRows = await rowsOf<{ user_id: string | number; role_name: string; code: string }>(
    tx,
    `SELECT ur.user_id, r.name AS role_name, p.code
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id AND r.is_active = TRUE
       JOIN role_permissions rp ON rp.role_id = r.id
       JOIN permissions p ON p.id = rp.permission_id
      WHERE ur.user_id = ANY($1::bigint[])
      ORDER BY r.name`,
    [ids],
  );
  for (const p of permRows) {
    const b = out.get(Number(p.user_id));
    if (!b) continue;
    const from = b.inherited.get(p.code) ?? [];
    if (!from.includes(p.role_name)) from.push(p.role_name);
    b.inherited.set(p.code, from);
  }

  const overrideRows = await rowsOf<{
    user_id: string | number; permission_id: string | number; code: string; effect: 'GRANT' | 'DENY';
    reason: string; created_at: string | Date | null; created_by: string | number | null; created_by_name: string | null;
  }>(
    tx,
    `SELECT o.user_id, o.permission_id, p.code, o.effect, o.reason, o.created_at, o.created_by,
            cu.employee_name AS created_by_name
       FROM user_permission_overrides o
       JOIN permissions p ON p.id = o.permission_id
       LEFT JOIN users cu ON cu.id = o.created_by
      WHERE o.user_id = ANY($1::bigint[])
      ORDER BY p.code`,
    [ids],
  );
  for (const o of overrideRows) {
    const b = out.get(Number(o.user_id));
    if (!b) continue;
    const row: OverrideRow = {
      code: o.code,
      permissionId: Number(o.permission_id),
      effect: o.effect,
      reason: o.reason,
      createdAt: o.created_at ? new Date(o.created_at).toISOString() : null,
      createdBy: o.created_by == null ? null : Number(o.created_by),
      createdByName: o.created_by_name,
    };
    (o.effect === 'GRANT' ? b.grants : b.denies).set(o.code, row);
  }

  for (const b of out.values()) {
    b.isSuperAdmin = b.activeRoleCodes.some((r) => OMNIPOTENT_ROLES.has(r));
    b.effective = effectiveOf(b);
  }
  return out;
}

/** (roles ∪ grants) − denies; everything for a Super Admin. */
export function effectiveOf(b: Pick<PermissionBreakdown, 'isSuperAdmin' | 'inherited' | 'grants' | 'denies'>): Set<string> {
  if (b.isSuperAdmin) return new Set(PERMISSION_CODES);
  const set = new Set<string>([...b.inherited.keys(), ...b.grants.keys()]);
  for (const code of b.denies.keys()) set.delete(code);
  return set;
}

export async function loadPermissionBreakdown(userId: number, tx?: Queryable): Promise<PermissionBreakdown> {
  return (await loadPermissionBreakdowns([userId], tx)).get(Number(userId))!;
}
