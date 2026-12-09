/**
 * Machine selection on indent / PO lines and URS forms (migration 148).
 *
 * A machine is a Machine Master row: lookups category 'MACHINE', name = the Machine No (e.g. PPA-11),
 * parent_id = its DEPARTMENT. The owner's rule (5-Dec-2026): a department may raise purchases only
 * for its own machines, so machine-wise cost stays true. Purchase, store, management and admin roles
 * raise for every department and see every machine.
 *
 * The check runs on the server for every save: the UI filter alone (as the requisition screen has)
 * would let any id through.
 */
import type { Queryable } from '../../db/driver.js';
import { txQuery, txQueryOne } from '../../db/index.js';
import { ValidationError } from '../../core/errors.js';
import type { AuthUser } from '../../auth/middleware.js';

/** Roles that raise indents / POs for every department (same set as the frontend's work scope, plus ADMIN). */
export const MACHINE_FULL_SCOPE_ROLES: ReadonlySet<string> = new Set([
  'SUPER_ADMIN', 'ADMIN', 'MANAGEMENT', 'PURCHASE_HEAD', 'PURCHASE_USER', 'STORE_USER',
]);

export interface MachineScope {
  /** Every machine may be chosen. */
  all: boolean;
  /** Otherwise only machines of these departments: the user's own and those the user heads. */
  departmentIds: number[];
}

export interface MachineOption {
  id: number;
  code: string;
  name: string;
  departmentId: number | null;
  departmentName: string | null;
}

/** The snapshot a line / URS keeps of its machine. */
export interface LineMachine {
  id: number;
  machineNo: string;
  departmentId: number | null;
}

export async function machineScope(
  q: Queryable, user: Pick<AuthUser, 'id' | 'roles' | 'isSuperAdmin'>,
): Promise<MachineScope> {
  if (user.isSuperAdmin || user.roles.some((r) => MACHINE_FULL_SCOPE_ROLES.has(r))) return { all: true, departmentIds: [] };
  const rows = await txQuery<{ id: string | number }>(
    q,
    `SELECT u.department_id AS id FROM users u WHERE u.id = $1 AND u.department_id IS NOT NULL
     UNION
     SELECT d.id FROM lookups d
      WHERE d.category = 'DEPARTMENT' AND d.deleted_at IS NULL
        AND (d.extra->>'hodUserId' = $1::text OR d.extra->>'secondaryHodUserId' = $1::text)`,
    [user.id],
  );
  return { all: false, departmentIds: [...new Set(rows.map((r) => Number(r.id)))] };
}

export async function listAllowedMachines(q: Queryable, scope: MachineScope): Promise<MachineOption[]> {
  const rows = await txQuery<{ id: string; code: string; name: string; department_id: string | null; department_name: string | null }>(
    q,
    `SELECT m.id, m.code, m.name, m.parent_id AS department_id, d.name AS department_name
       FROM lookups m LEFT JOIN lookups d ON d.id = m.parent_id
      WHERE m.category = 'MACHINE' AND m.deleted_at IS NULL AND m.is_active = TRUE
        AND ($1::boolean OR m.parent_id = ANY($2::bigint[]))
      ORDER BY d.name NULLS LAST, m.name`,
    [scope.all, scope.departmentIds],
  );
  return rows.map((r) => ({
    id: Number(r.id), code: r.code, name: r.name,
    departmentId: r.department_id == null ? null : Number(r.department_id),
    departmentName: r.department_name,
  }));
}

/**
 * Validates the machine chosen for a line or URS and returns its snapshot.
 * `current` is what the record already holds: keeping it is always allowed (a Super Admin or a
 * purchase user editing another department's indent must not be blocked by that department's
 * machine, nor by a machine retired since).
 */
export async function resolveMachine(
  q: Queryable,
  machineId: number | null | undefined,
  scope: MachineScope,
  field: string,
  current?: { id: number | string | null; machineNo: string | null; departmentId: number | string | null } | null,
): Promise<LineMachine | null> {
  if (machineId == null) return null;
  if (current?.id != null && Number(current.id) === Number(machineId)) {
    return {
      id: Number(current.id),
      machineNo: current.machineNo ?? '',
      departmentId: current.departmentId == null ? null : Number(current.departmentId),
    };
  }
  const m = await txQueryOne<{
    id: string; name: string; category: string; parent_id: string | null; is_active: boolean;
    deleted_at: string | null; department_name: string | null;
  }>(
    q,
    `SELECT m.id, m.name, m.category, m.parent_id, m.is_active, m.deleted_at, d.name AS department_name
       FROM lookups m LEFT JOIN lookups d ON d.id = m.parent_id WHERE m.id = $1`,
    [machineId],
  );
  if (!m || m.category !== 'MACHINE' || m.deleted_at != null) {
    const message = 'Choose a machine from the Machine Master.';
    throw ValidationError(message, [{ field, message }]);
  }
  if (!m.is_active) {
    const message = `Machine ${m.name} is inactive in the Machine Master: choose another machine.`;
    throw ValidationError(message, [{ field, message }]);
  }
  if (!scope.all && (m.parent_id == null || !scope.departmentIds.includes(Number(m.parent_id)))) {
    const message = `Machine ${m.name} belongs to ${m.department_name ?? 'no department'}, not to your department: `
      + "choose one of your department's machines.";
    throw ValidationError(message, [{ field, message }]);
  }
  return { id: Number(m.id), machineNo: m.name, departmentId: m.parent_id == null ? null : Number(m.parent_id) };
}
