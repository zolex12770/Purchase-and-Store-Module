/**
 * Who may approve, reject or return a requisition (P3 department-wise HOD approval):
 *
 *   - Super Admin (`isSuperAdmin`): unrestricted across all departments and may decide own/others'.
 *   - Every other authorized approver (department HOD via Departments/Cost-Centres -> HOD mapping,
 *     HOD role, Admin with system.admin, or explicit user-wise grant of requisition.approve) is
 *     strictly scoped to their authorized department(s) / cost centre(s) — e.g. HR HOD only sees
 *     and decides HR requisitions, never another department's.
 *   - Their OWN requisition (raised by them or for them) may be decided only by an HOD, an Admin
 *     or a Super Admin (inside their authorized department); an explicitly authorised non-HOD needs
 *     another approver for their own.
 *   - An inactive account holds no permissions at all (auth/middleware.ts), so it can never decide.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import type { AuthUser } from '../auth/middleware.js';

// Shown only to an approver who is not an HOD, Admin or Super Admin (an explicit user-wise grant).
export const SELF_APPROVAL_MESSAGE =
  'You cannot approve your own Requisition. Approval must be performed by another authorized HOD.';
export const SELF_DECISION_MESSAGE =
  'You cannot reject or return your own Requisition. The decision must be made by another authorized HOD.';
export const NOT_APPROVER_MESSAGE =
  'Only an HOD, Admin or Super Admin (or a user explicitly authorised to approve requisitions) can approve, reject or return a Requisition.';
export const WRONG_DEPARTMENT_MESSAGE =
  'You are not authorized to approve, reject, or return requisitions belonging to another department.';

export type ApproverBasis = 'SUPER_ADMIN' | 'ADMIN' | 'HOD_ROLE' | 'DEPARTMENT_HOD' | 'USER_GRANT';

/** The bases that may also decide their own requisition: HOD, Admin, Super Admin. */
const SELF_DECISION_BASES: ReadonlySet<ApproverBasis> = new Set<ApproverBasis>(['SUPER_ADMIN', 'ADMIN', 'HOD_ROLE', 'DEPARTMENT_HOD']);
export const maySelfDecide = (basis: ApproverBasis | null): boolean => basis !== null && SELF_DECISION_BASES.has(basis);

export interface ApprovalScope {
  basis: ApproverBasis | null;
  unrestricted: boolean;
  maySelf: boolean;
  authorizedDepartmentIds: number[];
  authorizedCostCentreIds: number[];
}

/** Loads the approver basis and exact authorized department/cost-centre IDs live from the database. */
export async function approvalScope(q: Queryable, user: Pick<AuthUser, 'id' | 'roles' | 'permissions' | 'isSuperAdmin'>): Promise<ApprovalScope> {
  const empty: ApprovalScope = { basis: null, unrestricted: false, maySelf: false, authorizedDepartmentIds: [], authorizedCostCentreIds: [] };
  if (!user.permissions.has('requisition.approve')) return empty;
  if (user.isSuperAdmin) {
    return { basis: 'SUPER_ADMIN', unrestricted: true, maySelf: true, authorizedDepartmentIds: [], authorizedCostCentreIds: [] };
  }

  const [overrideRow, userRow, mappedDepts, mappedCcs] = await Promise.all([
    txQueryOne<{ grant: boolean }>(
      q,
      `SELECT EXISTS (SELECT 1 FROM user_permission_overrides o JOIN permissions p ON p.id = o.permission_id
                       WHERE o.user_id = $1 AND p.code = 'requisition.approve' AND o.effect = 'GRANT') AS grant`,
      [user.id],
    ),
    txQueryOne<{ department_id: number | null }>(
      q,
      'SELECT department_id FROM users WHERE id = $1 AND deleted_at IS NULL',
      [user.id],
    ),
    txQuery<{ id: number }>(
      q,
      `SELECT id FROM lookups
        WHERE category = 'DEPARTMENT' AND deleted_at IS NULL
          AND (
            ((extra->>'hodUserId') ~ '^[0-9]+$' AND (extra->>'hodUserId')::bigint = $1)
            OR ((extra->>'secondaryHodUserId') ~ '^[0-9]+$' AND (extra->>'secondaryHodUserId')::bigint = $1)
          )`,
      [user.id],
    ),
    txQuery<{ id: number; dept_id: number | null }>(
      q,
      `SELECT id,
              CASE WHEN (extra->>'departmentId') ~ '^[0-9]+$' THEN (extra->>'departmentId')::bigint ELSE NULL END AS dept_id
         FROM lookups
        WHERE category = 'COST_CENTRE' AND deleted_at IS NULL
          AND (
            ((extra->>'hodUserId') ~ '^[0-9]+$' AND (extra->>'hodUserId')::bigint = $1)
            OR ((extra->>'departmentId') ~ '^[0-9]+$')
          )`,
      [user.id],
    ),
  ]);

  let basis: ApproverBasis | null = null;
  if (user.permissions.has('system.admin')) basis = 'ADMIN';
  else if (user.roles.includes('HOD')) basis = 'HOD_ROLE';
  else if (mappedDepts.length > 0) basis = 'DEPARTMENT_HOD';
  else if (overrideRow?.grant) basis = 'USER_GRANT';

  if (!basis) return empty;

  const deptSet = new Set<number>(mappedDepts.map((d) => Number(d.id)));
  const ownDeptId = userRow?.department_id != null ? Number(userRow.department_id) : null;
  if (ownDeptId != null) {
    // Allow the user's own department when explicitly an HOD of it, or when no *other* user is mapped as its HOD.
    const ownDept = await txQueryOne<{ hod_id: string | null }>(
      q,
      `SELECT CASE WHEN (extra->>'hodUserId') ~ '^[0-9]+$' THEN extra->>'hodUserId' ELSE NULL END AS hod_id
         FROM lookups WHERE id = $1 AND deleted_at IS NULL`,
      [ownDeptId],
    );
    const explicitHod = ownDept?.hod_id ? Number(ownDept.hod_id) : null;
    if (explicitHod === null || explicitHod === Number(user.id) || basis === 'ADMIN' || basis === 'USER_GRANT') {
      deptSet.add(ownDeptId);
    }
  }

  const authorizedDepartmentIds = [...deptSet];
  const authorizedCostCentreIds = mappedCcs
    .filter((cc) => {
      if (cc.dept_id != null && deptSet.has(Number(cc.dept_id))) return true;
      return cc.dept_id == null; // direct hodUserId match on COST_CENTRE
    })
    .map((cc) => Number(cc.id));

  return {
    basis,
    unrestricted: false,
    maySelf: maySelfDecide(basis),
    authorizedDepartmentIds,
    authorizedCostCentreIds,
  };
}

/** Why the user may decide requisitions, or null when they may not. The strongest basis wins. */
export async function approverBasis(q: Queryable, user: Pick<AuthUser, 'id' | 'roles' | 'permissions' | 'isSuperAdmin'>): Promise<ApproverBasis | null> {
  return (await approvalScope(q, user)).basis;
}

/** Which pending requisitions a viewer may decide: none, others' only, or others' and their own. */
export type DeciderScope = 'NONE' | 'OTHERS' | 'ALL';
export const deciderScope = (basis: ApproverBasis | null): DeciderScope =>
  basis === null ? 'NONE' : maySelfDecide(basis) ? 'ALL' : 'OTHERS';

export interface RequisitionParties {
  requester_user_id: number | string | null;
  created_by: number | string | null;
  department_id?: number | string | null;
  cost_centre_id?: number | string | null;
  hod_user_id?: number | string | null;
}

/** The viewer raised it, or it was raised for them. */
export function isOwnRequisition(doc: RequisitionParties, userId: number): boolean {
  return (doc.requester_user_id != null && Number(doc.requester_user_id) === userId)
    || (doc.created_by != null && Number(doc.created_by) === userId);
}

export function isRequisitionInScope(doc: RequisitionParties, userId: number, scope: ApprovalScope): boolean {
  if (scope.unrestricted) return true;
  if (doc.hod_user_id != null && Number(doc.hod_user_id) === userId) return true;
  if (doc.department_id != null && scope.authorizedDepartmentIds.includes(Number(doc.department_id))) return true;
  if (doc.cost_centre_id != null && scope.authorizedCostCentreIds.includes(Number(doc.cost_centre_id))) return true;
  return false;
}

export type DecisionRefusal = 'SELF' | 'NOT_APPROVER' | 'WRONG_DEPARTMENT' | null;

/** Whether `userId` (whose approval scope is `scope`) may decide this requisition, and why not. */
export function decisionRefusal(doc: RequisitionParties, userId: number, scopeOrBasis: ApprovalScope | ApproverBasis | null): DecisionRefusal {
  const scope: ApprovalScope = scopeOrBasis && typeof scopeOrBasis === 'object'
    ? scopeOrBasis
    : { basis: scopeOrBasis, unrestricted: scopeOrBasis === 'SUPER_ADMIN', maySelf: maySelfDecide(scopeOrBasis), authorizedDepartmentIds: [], authorizedCostCentreIds: [] };
  if (!scope.basis) return 'NOT_APPROVER';
  if (!scope.unrestricted && !isRequisitionInScope(doc, userId, scope)) return 'WRONG_DEPARTMENT';
  if (isOwnRequisition(doc, userId) && !scope.maySelf) return 'SELF';
  return null;
}

/**
 * SQL (for a list over requisition_headers h) true when the viewer may decide the row.
 */
export function viewerMayDecideSql(
  scopeOrDecider: ApprovalScope | DeciderScope,
  bind: (val: unknown) => string,
  userId?: number,
): string {
  if (typeof scopeOrDecider === 'string') {
    if (scopeOrDecider === 'NONE') return 'FALSE';
    if (scopeOrDecider === 'ALL') return "(h.status = 'PENDING_APPROVAL')";
    const me = bind(userId);
    return `(h.status = 'PENDING_APPROVAL' AND COALESCE(h.requester_user_id, 0) <> ${me} AND COALESCE(h.created_by, 0) <> ${me})`;
  }
  const s = scopeOrDecider;
  if (!s.basis) return 'FALSE';
  const selfClause = s.maySelf
    ? ''
    : (() => {
        const meSelf = bind(userId);
        return ` AND COALESCE(h.requester_user_id, 0) <> ${meSelf} AND COALESCE(h.created_by, 0) <> ${meSelf}`;
      })();
  if (s.unrestricted) return `(h.status = 'PENDING_APPROVAL'${selfClause})`;

  const clauses: string[] = [];
  if (userId != null) clauses.push(`h.hod_user_id = ${bind(userId)}`);
  if (s.authorizedDepartmentIds.length > 0) clauses.push(`h.department_id = ANY(${bind(s.authorizedDepartmentIds)}::bigint[])`);
  if (s.authorizedCostCentreIds.length > 0) clauses.push(`h.cost_centre_id = ANY(${bind(s.authorizedCostCentreIds)}::bigint[])`);
  const matchSql = clauses.length > 0 ? `COALESCE(${clauses.join(' OR ')}, FALSE)` : 'FALSE';
  return `COALESCE(h.status = 'PENDING_APPROVAL' AND ${matchSql}${selfClause}, FALSE)`;
}
