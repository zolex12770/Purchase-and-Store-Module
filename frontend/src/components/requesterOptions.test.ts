import { describe, it, expect } from 'vitest';
import { requesterOptions } from './MasterSelect';
import { employeeLabel, uniqueEmployees, type EmployeeOption } from '../lib/masters';

const emp = (id: number, employeeId: string, employeeName: string, extra: Partial<EmployeeOption> = {}): EmployeeOption => ({
  id, employeeId, employeeName, departmentId: null, departmentName: null, isHod: false, isActive: true, ...extra,
});

describe('requesterOptions (the shared Employee / Requested By list)', () => {
  it('lists each employee once, keyed by id and Employee ID, as "Name (Employee ID)" with the department', () => {
    const users = [
      emp(1, '10221', 'Kunal', { departmentId: 1, departmentName: 'MDO', isHod: true }),
      emp(2, '10221 ', 'Kunal (duplicate row)', { departmentId: 1, departmentName: 'MDO' }),
      emp(3, '10422', 'Kunal'),
      emp(1, '10221', 'Kunal'),
    ];
    const opts = requesterOptions(users);
    expect(opts.map((o) => o.value)).toEqual([1, 3]);
    // Two people named Kunal are told apart by their code, never shown as the same entry twice.
    expect(opts[0]).toMatchObject({ label: 'Kunal (10221)', sublabel: 'MDO' });
    expect(opts[1]).toMatchObject({ label: 'Kunal (10422)' });
  });

  it('offers only active employees (the server accepts no other Requested By)', () => {
    const opts = requesterOptions([emp(1, '60053', 'Keval Patel', { isActive: false }), emp(2, '10488', 'Keval Patel')]);
    expect(opts.map((o) => o.value)).toEqual([2]);
  });

  it('is empty, not broken, before the list loads', () => {
    expect(requesterOptions(undefined)).toEqual([]);
  });
});

describe('uniqueEmployees / employeeLabel (useEmployees)', () => {
  it('puts active employees first and lists the inactive ones only when a filter asks for them', () => {
    const list = [emp(5, 'A1', 'Asha', { isActive: false }), emp(6, 'B2', 'Bala'), emp(7, 'C3', 'Chandra')];
    expect(uniqueEmployees(list).map((e) => e.id)).toEqual([6, 7]);
    expect(uniqueEmployees(list, true).map((e) => e.id)).toEqual([6, 7, 5]);
  });

  it('keeps the active row when an inactive one carries the same Employee ID', () => {
    const list = [emp(9, 'x77 ', 'Old row', { isActive: false }), emp(10, 'X77', 'New row')];
    expect(uniqueEmployees(list, true).map((e) => e.id)).toEqual([10]);
  });

  it('reads an older server without isActive as all active', () => {
    const legacy = [{ id: 1, employeeId: 'E1', employeeName: 'Esha', departmentId: null, departmentName: null, isHod: false }];
    expect(uniqueEmployees(legacy).map((e) => e.id)).toEqual([1]);
  });

  it('labels with the code, collapsing spaces, and never repeats a code that is the name', () => {
    expect(employeeLabel({ employeeName: 'Rohit  Kumar', employeeId: '30757' })).toBe('Rohit Kumar (30757)');
    expect(employeeLabel({ employeeName: 'ADMIN', employeeId: 'admin' })).toBe('ADMIN');
    expect(employeeLabel({ employeeName: '', employeeId: '10221' })).toBe('10221');
  });
});
