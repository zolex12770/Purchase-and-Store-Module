/**
 * Review 5-Dec-2026: who may change an indent-line URS (urs/service.ts mayEditIndentUrs).
 * An HOD (indent rights without the full machine scope) only for the departments in scope; the raiser
 * only while the indent is a draft / awaiting approval and the HOD has not approved that line.
 */
import { describe, expect, it } from 'vitest';
import { mayEditIndentUrs } from '../modules/urs/service.js';

const user = (id: number, perms: string[], isSuperAdmin = false) => ({ id, isSuperAdmin, permissions: new Set(perms) });
const indent = (over: Partial<Parameters<typeof mayEditIndentUrs>[1]> = {}) => ({
  status: 'PENDING_APPROVAL', created_by: 7, requested_by_user_id: null, requester_user_id: null,
  department_id: 3, line_approval_status: 'PENDING_HOD', ...over,
});

describe('URS rights (review 5-Dec-2026)', () => {
  it('an HOD changes the URS of its own departments only', () => {
    const hod = user(20, ['indent.approve', 'indent.adjust']);
    expect(mayEditIndentUrs(hod, indent(), { all: false, departmentIds: [3] })).toBe(true);
    expect(mayEditIndentUrs(hod, indent(), { all: false, departmentIds: [4] })).toBe(false);
    expect(mayEditIndentUrs(hod, indent({ department_id: null }), { all: false, departmentIds: [3] })).toBe(false);
  });

  it('purchase roles, full-scope roles and the Super Admin keep every department', () => {
    expect(mayEditIndentUrs(user(21, ['po.create']), indent(), { all: false, departmentIds: [] })).toBe(true);
    expect(mayEditIndentUrs(user(22, ['indent.edit']), indent(), { all: true, departmentIds: [] })).toBe(true);
    expect(mayEditIndentUrs(user(23, [], true), indent(), { all: false, departmentIds: [] })).toBe(true);
  });

  it('the raiser: not once the HOD approved the line, and never after approval or on a cancelled indent', () => {
    const raiser = user(7, ['indent.create']);
    expect(mayEditIndentUrs(raiser, indent(), null)).toBe(true);
    expect(mayEditIndentUrs(raiser, indent({ status: 'DRAFT', line_approval_status: null }), null)).toBe(true);
    expect(mayEditIndentUrs(raiser, indent({ line_approval_status: 'APPROVED' }), null)).toBe(false);
    expect(mayEditIndentUrs(raiser, indent({ status: 'APPROVED' }), null)).toBe(false);
    expect(mayEditIndentUrs(user(8, ['indent.create']), indent(), null)).toBe(false);
    expect(mayEditIndentUrs(user(1, [], true), indent({ status: 'CANCELLED' }), null)).toBe(false);
  });

  it('an HOD outside the department who raised the indent keeps the raiser rule', () => {
    const hodRaiser = user(7, ['indent.create', 'indent.approve']);
    expect(mayEditIndentUrs(hodRaiser, indent(), { all: false, departmentIds: [9] })).toBe(true);
    expect(mayEditIndentUrs(hodRaiser, indent({ line_approval_status: 'APPROVED' }), { all: false, departmentIds: [9] })).toBe(false);
  });
});
