/**
 * Who may decide a purchase indent (owner brief batch2, 2026-11-24).
 *
 * A user decides (approves, rejects, unapproves) an indent only when they hold the route's
 * permission (indent.approve / indent.reject) AND one of these authorities over it:
 *
 *   DEPARTMENT_HOD  the indent's department (a DEPARTMENT lookup, not deleted) names them as
 *                   its HOD or secondary HOD: lookups.extra.hodUserId / secondaryHodUserId,
 *                   an exact user id. No name matching and no fallback user: the requisition
 *                   module's fuzzy `resolveHod` must never authorise an indent decision.
 *   PURCHASE_HOD    they hold the active role PURCHASE_HEAD, or they are the mapped HOD
 *                   (primary or secondary) of the department in setting
 *                   indent.purchase_department_id.
 *   SUPER_ADMIN     the Super Admin override, kept as before.
 *
 * Everyone else is refused with 403, whatever buttons a screen shows. The most specific
 * authority is recorded (a Purchase Head who is also the department's HOD decides as
 * DEPARTMENT_HOD). The self-approval rule is separate and unchanged (indent/routes.ts).
 *
 * The same rule is expressed twice: in TypeScript for one indent (resolveIndentAuthority)
 * and in SQL for a list (decidableIndentSql: the "Awaiting my approval" queue and each list
 * row's viewer_may_decide). Both read the same three facts; the tests check both.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';

export type IndentAuthority = 'DEPARTMENT_HOD' | 'PURCHASE_HOD' | 'SUPER_ADMIN';

export const AUTHORITY_LABEL: Record<IndentAuthority, string> = {
  DEPARTMENT_HOD: 'Department HOD',
  PURCHASE_HOD: 'Purchase HOD',
  SUPER_ADMIN: 'Super Admin',
};

export const PURCHASE_DEPARTMENT_SETTING = 'indent.purchase_department_id';

export interface IndentActor {
  id: number;
  roles: readonly string[];
  isSuperAdmin: boolean;
}

export interface HodRef {
  userId: number;
  employeeId: string | null;
  name: string | null;
  isActive: boolean;
}

export interface IndentAuthorityResult {
  authority: IndentAuthority | null;
  /** Plain-language reason when `authority` is null (shown on the 403 and on the detail page). */
  blockedReason: string | null;
  departmentId: number | null;
  departmentName: string | null;
  departmentHod: HodRef | null;
  secondaryHod: HodRef | null;
  purchaseDepartmentId: number | null;
  purchaseDepartmentName: string | null;
}

/** An id stored in lookups.extra (a JSON number, or a numeric string) as a number, else null. */
export function extraUserId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return n > 0 ? n : null;
  }
  return null;
}

interface DepartmentRow { id: number; name: string; extra: Record<string, unknown> | null }

async function department(q: Queryable, id: number | null): Promise<DepartmentRow | null> {
  if (id == null) return null;
  return txQueryOne<DepartmentRow>(
    q,
    `SELECT id, name, extra FROM lookups
      WHERE id = $1 AND category = 'DEPARTMENT' AND deleted_at IS NULL`,
    [id],
  );
}

async function hodRef(q: Queryable, userId: number | null): Promise<HodRef | null> {
  if (userId == null) return null;
  const u = await txQueryOne<{ id: number; employee_id: string; employee_name: string; is_active: boolean; deleted_at: string | null }>(
    q, 'SELECT id, employee_id, employee_name, is_active, deleted_at FROM users WHERE id = $1', [userId],
  );
  if (!u) return { userId, employeeId: null, name: null, isActive: false };
  return {
    userId, employeeId: u.employee_id, name: u.employee_name,
    isActive: Boolean(u.is_active) && u.deleted_at == null,
  };
}

/** The configured purchase department id (setting indent.purchase_department_id), or null. */
export async function purchaseDepartmentId(q: Queryable): Promise<number | null> {
  const row = await txQueryOne<{ value: unknown }>(
    q, 'SELECT value FROM app_settings WHERE key = $1', [PURCHASE_DEPARTMENT_SETTING],
  );
  return extraUserId(row?.value ?? null);
}

const isHodOf = (dept: DepartmentRow | null, userId: number): boolean =>
  dept != null && (extraUserId(dept.extra?.hodUserId) === userId || extraUserId(dept.extra?.secondaryHodUserId) === userId);

/**
 * The actor's authority over an indent of `indentDepartmentId`, resolved now (the current
 * mapping and roles), with the department's mapped HODs for display.
 */
export async function resolveIndentAuthority(
  q: Queryable,
  actor: IndentActor,
  indentDepartmentId: number | null,
): Promise<IndentAuthorityResult> {
  const dept = await department(q, indentDepartmentId);
  const purchaseId = await purchaseDepartmentId(q);
  const purchaseDept = await department(q, purchaseId);

  const base = {
    departmentId: indentDepartmentId,
    departmentName: dept?.name ?? null,
    departmentHod: await hodRef(q, extraUserId(dept?.extra?.hodUserId)),
    secondaryHod: await hodRef(q, extraUserId(dept?.extra?.secondaryHodUserId)),
    purchaseDepartmentId: purchaseDept ? Number(purchaseDept.id) : null,
    purchaseDepartmentName: purchaseDept?.name ?? null,
  };

  // Roles come from the live session (auth/middleware.ts reloads them), but a role the
  // administrator switched off must not count: check it is still active.
  const activeRoles = actor.roles.length === 0 ? [] : (await txQuery<{ code: string }>(
    q, 'SELECT code FROM roles WHERE code = ANY($1) AND is_active = TRUE', [[...actor.roles]],
  )).map((r) => r.code);

  let authority: IndentAuthority | null = null;
  if (isHodOf(dept, actor.id)) authority = 'DEPARTMENT_HOD';
  else if (activeRoles.includes('PURCHASE_HEAD') || isHodOf(purchaseDept, actor.id)) authority = 'PURCHASE_HOD';
  else if (actor.isSuperAdmin) authority = 'SUPER_ADMIN';

  let blockedReason: string | null = null;
  if (!authority) {
    blockedReason = indentDepartmentId == null || !dept
      ? 'This indent has no department, so only a Purchase HOD (a Purchase Head, or the HOD of the purchase department set in Settings) can decide it.'
      : `You are not the HOD of ${dept.name} and not a Purchase HOD, so you cannot decide this indent. ` +
        `Its department HOD${base.departmentHod?.name ? ` (${base.departmentHod.name})` : ' (not mapped yet: set it on Supporting Masters › Department)'} or a Purchase HOD can.`;
  }
  return { authority, blockedReason, ...base };
}

/**
 * SQL condition: the user bound at `userParam` may decide an indent whose department is
 * `deptExpr`. Same three branches as resolveIndentAuthority.
 */
export function decidableIndentSql(userParam: string, deptExpr: string): string {
  // Every use casts the parameter the same way first (bigint), so it is typed once.
  const id = `CAST(${userParam} AS bigint)`;
  const uid = `CAST(${id} AS text)`;
  return `(
    EXISTS (SELECT 1 FROM lookups ad
             WHERE ad.id = ${deptExpr} AND ad.category = 'DEPARTMENT' AND ad.deleted_at IS NULL
               AND (btrim(ad.extra->>'hodUserId') = ${uid} OR btrim(ad.extra->>'secondaryHodUserId') = ${uid}))
    OR EXISTS (SELECT 1 FROM user_roles aur JOIN roles ar ON ar.id = aur.role_id AND ar.is_active = TRUE
                WHERE aur.user_id = ${id} AND ar.code IN ('PURCHASE_HEAD', 'SUPER_ADMIN'))
    OR EXISTS (SELECT 1 FROM app_settings aps
                 JOIN lookups apd ON CAST(apd.id AS text) = btrim(aps.value #>> '{}')
                WHERE aps.key = '${PURCHASE_DEPARTMENT_SETTING}'
                  AND apd.category = 'DEPARTMENT' AND apd.deleted_at IS NULL
                  AND (btrim(apd.extra->>'hodUserId') = ${uid} OR btrim(apd.extra->>'secondaryHodUserId') = ${uid}))
  )`;
}

/**
 * SQL condition for the "Awaiting my approval" queue: pending, decidable by the user, and not
 * raised by them (they could not approve it) unless they are a Super Admin.
 */
export function awaitingApprovalBySql(userParam: string, header: string): string {
  const id = `CAST(${userParam} AS bigint)`;
  return `(${header}.status = 'PENDING_APPROVAL' AND ${decidableIndentSql(userParam, `${header}.department_id`)}
    AND (${header}.requested_by_user_id IS DISTINCT FROM ${id}
         OR EXISTS (SELECT 1 FROM user_roles sur JOIN roles sr ON sr.id = sur.role_id AND sr.is_active = TRUE
                     WHERE sur.user_id = ${id} AND sr.code = 'SUPER_ADMIN')))`;
}

/** The decider's snapshot written on indent_approvals (migration 050). */
export interface ApprovalSnapshot {
  actorEmployeeId: string | null;
  actorName: string | null;
  actorRoles: string[];
  actorDepartmentId: number | null;
  actorDepartmentName: string | null;
  indentDepartmentId: number | null;
  indentDepartmentName: string | null;
  authority: IndentAuthority | null;
}

export async function approvalSnapshot(
  q: Queryable,
  actorId: number,
  actorRoles: readonly string[],
  authority: IndentAuthorityResult | null,
): Promise<ApprovalSnapshot> {
  const u = await txQueryOne<{ employee_id: string; employee_name: string; department_id: number | null; department_name: string | null }>(
    q,
    `SELECT u.employee_id, u.employee_name, u.department_id, d.name AS department_name
       FROM users u LEFT JOIN lookups d ON d.id = u.department_id
      WHERE u.id = $1`,
    [actorId],
  );
  return {
    actorEmployeeId: u?.employee_id ?? null,
    actorName: u?.employee_name ?? null,
    actorRoles: [...actorRoles],
    actorDepartmentId: u?.department_id != null ? Number(u.department_id) : null,
    actorDepartmentName: u?.department_name ?? null,
    indentDepartmentId: authority?.departmentId ?? null,
    indentDepartmentName: authority?.departmentName ?? null,
    authority: authority?.authority ?? null,
  };
}
