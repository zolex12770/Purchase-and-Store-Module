import { describe, expect, it } from 'vitest';
import { availableScopes, customRangeError, dashboardDepartmentLock, defaultScope, headedDepartments, seesOrganisation, type ScopeUser } from './workScope';

const depts = [
  { id: 1, name: 'Production', extra: { hodUserId: 50 } },
  { id: 2, name: 'Redrow', extra: { hodUserId: 7 } },
  { id: 3, name: 'Store', extra: null },
];
const user = (over: Partial<ScopeUser>): ScopeUser => ({ id: 7, roles: [], permissions: [], departmentId: 2, department: 'Redrow', ...over });

describe('workScope', () => {
  it('an employee sees only their own work', () => {
    const u = user({ id: 9, roles: ['EMPLOYEE', 'VIEWER'], departmentId: 1 });
    expect(availableScopes(u, depts)).toEqual(['mine']);
    expect(defaultScope(availableScopes(u, depts))).toBe('mine');
  });

  it('a designated HOD gets their department and never another', () => {
    const u = user({ roles: ['EMPLOYEE', 'HOD'] });
    expect(headedDepartments(u, depts)).toEqual([{ id: 2, name: 'Redrow' }]);
    expect(availableScopes(u, depts)).toEqual(['mine', 'department']);
    expect(defaultScope(availableScopes(u, depts))).toBe('department');
    expect(dashboardDepartmentLock(u, depts)).toEqual([{ id: 2, name: 'Redrow' }]);
  });

  it('the HOD role without a designation falls back to the own department', () => {
    const u = user({ id: 99, roles: ['HOD'], departmentId: 3, department: 'Store' });
    expect(headedDepartments(u, depts)).toEqual([{ id: 3, name: 'Store' }]);
  });

  it('a designation alone (no HOD role) still counts: approval uses it', () => {
    const u = user({ id: 50, roles: ['EMPLOYEE'], departmentId: 1 });
    expect(headedDepartments(u, depts)).toEqual([{ id: 1, name: 'Production' }]);
  });

  it('Super Admin, administrators and Management see the organisation', () => {
    expect(seesOrganisation(user({ roles: ['SUPER_ADMIN'] }))).toBe(true);
    expect(seesOrganisation(user({ roles: ['MANAGEMENT'] }))).toBe(true);
    expect(seesOrganisation(user({ roles: ['VIEWER'], permissions: ['system.admin'] }))).toBe(true);
    expect(seesOrganisation(user({ roles: ['PURCHASE_HEAD'] }))).toBe(false);
    const admin = user({ id: 1000, roles: ['SUPER_ADMIN'] });
    expect(availableScopes(admin, depts)).toEqual(['mine', 'organisation']);
    expect(defaultScope(availableScopes(admin, depts))).toBe('organisation');
    expect(dashboardDepartmentLock(admin, depts)).toBeNull();
  });

  it('purchase and store roles are not held to one department on the Dashboard', () => {
    expect(dashboardDepartmentLock(user({ id: 1, roles: ['STORE_USER'], departmentId: 3 }), depts)).toBeNull();
    expect(dashboardDepartmentLock(user({ id: 1, roles: ['PURCHASE_USER'] }), depts)).toBeNull();
  });

  it('an employee with no department has nothing to show on the Dashboard', () => {
    expect(dashboardDepartmentLock(user({ id: 1, roles: ['VIEWER'], departmentId: null }), depts)).toEqual([]);
    expect(dashboardDepartmentLock(user({ id: 1, roles: ['VIEWER'], departmentId: 1, department: 'Production' }), depts))
      .toEqual([{ id: 1, name: 'Production' }]);
  });

  // F4: the backend's approval rule (domain/requisition-approval.ts).
  it('a HOD-role user whose own department names another HOD heads nothing there', () => {
    const u = user({ id: 99, roles: ['HOD'], departmentId: 1, department: 'Production' });
    expect(headedDepartments(u, depts)).toEqual([]);
    expect(availableScopes(u, depts)).toEqual(['mine']);
  });

  it('a secondary HOD heads the department they co-head', () => {
    const d = [...depts, { id: 4, name: 'Tinning', extra: { hodUserId: 50, secondaryHodUserId: '17' } }];
    const u = user({ id: 17, roles: ['EMPLOYEE'], departmentId: 4, department: 'Tinning' });
    expect(headedDepartments(u, d)).toEqual([{ id: 4, name: 'Tinning' }]);
    expect(dashboardDepartmentLock(u, d)).toEqual([{ id: 4, name: 'Tinning' }]);
  });

  it('a designated HOD also heads their own department when it names no HOD', () => {
    const u = user({ id: 50, roles: ['EMPLOYEE'], departmentId: 3, department: 'Store' });
    expect(headedDepartments(u, depts)).toEqual([{ id: 1, name: 'Production' }, { id: 3, name: 'Store' }]);
  });

  it('F12: a custom range applies only when complete, from 2000 on and in order', () => {
    expect(customRangeError({ dateFrom: '2026-04-01', dateTo: '2026-12-04' })).toBeNull();
    expect(customRangeError({ dateFrom: '0202-04-01', dateTo: '2026-12-04' })).toMatch(/in full/);
    expect(customRangeError({ dateFrom: '', dateTo: '2026-12-04' })).toMatch(/in full/);
    expect(customRangeError({ dateFrom: '2026-12-15', dateTo: '2026-12-04' })).toMatch(/on or before/);
  });
});
