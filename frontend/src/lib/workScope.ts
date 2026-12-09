/**
 * p9: whose work the premium screens show (owner, 4-Dec).
 *
 *   • everyone            — their own work ("My work");
 *   • a department's HOD  — the whole of the department(s) they head, never another one;
 *   • Super Admin, administrators (system.admin) and Management — the whole organisation.
 *
 * This narrows what the screens ASK for; it does not widen anything. The server still
 * applies its own permissions to every list, so a scope can only show records the
 * user's rights already open.
 */
export type WorkScope = 'mine' | 'department' | 'organisation';

export interface ScopeUser {
  id: number;
  roles: string[];
  permissions: string[];
  departmentId?: number | null;
  department?: string | null;
}

export interface DepartmentLookup { id: number; name: string; extra?: Record<string, unknown> | null }
export interface DepartmentRef { id: number; name: string }

/** Roles whose daily work crosses departments (purchase, store, management, administration). */
const CROSS_DEPARTMENT_ROLES = ['SUPER_ADMIN', 'MANAGEMENT', 'PURCHASE_HEAD', 'PURCHASE_USER', 'STORE_USER'];

/** Super Admin, administrators and Management see the organisation as a whole. */
export function seesOrganisation(user: ScopeUser): boolean {
  return user.roles.includes('SUPER_ADMIN') || user.roles.includes('MANAGEMENT') || user.permissions.includes('system.admin');
}

/** A user id stored in a Department master's extra (a number or a digit string), else null. */
function extraUserId(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^[0-9]+$/.test(v)) return Number(v);
  return null;
}

/**
 * The departments the user heads, by the backend's approval rule (domain/requisition-approval.ts
 * approvalScope; F4): every department whose Department master names them as HOD or secondary
 * HOD (extra.hodUserId / extra.secondaryHodUserId), plus their own department when that
 * department names no HOD or names them, provided they are an approver at all (the HOD role or
 * a designation). A HOD-role user whose own department names another HOD heads nothing.
 */
export function headedDepartments(user: ScopeUser, departments: readonly DepartmentLookup[]): DepartmentRef[] {
  const headed = departments
    .filter((d) => d.extra != null && (extraUserId(d.extra.hodUserId) === user.id || extraUserId(d.extra.secondaryHodUserId) === user.id))
    .map((d) => ({ id: d.id, name: d.name }));
  const approver = headed.length > 0 || user.roles.includes('HOD');
  if (approver && user.departmentId && !headed.some((d) => d.id === user.departmentId)) {
    const own = departments.find((d) => d.id === user.departmentId);
    // Before the Department master has loaded the own department is not known to be free; the
    // screens wait for the master (Home scopeDecided, Dashboard lockDecided) before using this.
    const ownHod = own ? extraUserId(own.extra?.hodUserId) : null;
    if (own && (ownHod === null || ownHod === user.id)) headed.push({ id: own.id, name: own.name || user.department || 'My department' });
  }
  return headed;
}

/** The scopes the user may switch between, narrowest first. */
export function availableScopes(user: ScopeUser, departments: readonly DepartmentLookup[]): WorkScope[] {
  const scopes: WorkScope[] = ['mine'];
  if (headedDepartments(user, departments).length > 0) scopes.push('department');
  if (seesOrganisation(user)) scopes.push('organisation');
  return scopes;
}

/** The widest scope the user has: what an administrator or a HOD is responsible for. */
export function defaultScope(scopes: readonly WorkScope[]): WorkScope {
  if (scopes.includes('organisation')) return 'organisation';
  if (scopes.includes('department')) return 'department';
  return 'mine';
}

/**
 * The departments the management Dashboard is held to: `null` when the user may look at
 * any department (organisation view, or a purchase / store role whose work is every
 * department's), else the departments they head or, failing that, their own. An empty
 * list means the account has no department to show.
 */
export function dashboardDepartmentLock(user: ScopeUser, departments: readonly DepartmentLookup[]): DepartmentRef[] | null {
  if (seesOrganisation(user)) return null;
  if (user.roles.some((r) => CROSS_DEPARTMENT_ROLES.includes(r))) return null;
  const headed = headedDepartments(user, departments);
  if (headed.length > 0) return headed;
  return user.departmentId ? [{ id: user.departmentId, name: user.department || 'My department' }] : [];
}

export const SCOPE_LABEL: Record<WorkScope, string> = {
  mine: 'My work',
  department: 'My department',
  organisation: 'Organisation',
};

/** 1 April of the running financial year (document numbers restart then: lib/financialYear.ts). */
export function financialYearStart(now = new Date()): string {
  const y = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  return `${y}-04-01`;
}

/** F12: why a typed custom range cannot be applied yet, or null when it can. */
export function customRangeError(r: { dateFrom: string; dateTo: string }): string | null {
  const ok = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number(d.slice(0, 4)) >= 2000 && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
  if (!ok(r.dateFrom) || !ok(r.dateTo)) return 'Enter both dates in full (year 2000 or later).';
  if (r.dateFrom > r.dateTo) return 'From must be on or before To.';
  return null;
}
