import { describe, it, expect } from 'vitest';
import { chipCount, chipLabel, chipOf, dueQueryParams, dueWords } from './grnDue';

const counts = {
  OVERDUE: { lines: 2, pendingQty: '5', pendingAmount: '50' },
  DUE_TODAY: { lines: 1, pendingQty: '1', pendingAmount: '10' },
  UPCOMING: { lines: 3, pendingQty: '3', pendingAmount: '30' },
  NO_DUE_DATE: { lines: 987, pendingQty: '9', pendingAmount: '90' },
  COMPLETED: { lines: 10, pendingQty: '0', pendingAmount: '0' },
};

describe('GRN due report helpers', () => {
  it('counts the Pending chip as every open status, and All as everything', () => {
    expect(chipCount('OPEN', counts)).toBe(993);
    expect(chipCount('ALL', counts)).toBe(1003);
    expect(chipCount('NO_DUE_DATE', counts)).toBe(987);
    expect(chipCount('OVERDUE', undefined)).toBeUndefined();
    expect(chipLabel('OPEN')).toBe('Pending');
    expect(chipLabel('NO_DUE_DATE')).toBe('No due date');
  });

  it('reads the chip from the URL, defaulting to Pending', () => {
    expect(chipOf(undefined)).toBe('OPEN');
    expect(chipOf(['overdue'])).toBe('OVERDUE');
    expect(chipOf('COMPLETED')).toBe('COMPLETED');
    expect(chipOf(['nonsense'])).toBe('OPEN');
  });

  it('says how late or how soon a line is due', () => {
    expect(dueWords({ due_status: 'OVERDUE', days_remaining: null, overdue_days: 1 })).toBe('1 day overdue');
    expect(dueWords({ due_status: 'OVERDUE', days_remaining: null, overdue_days: 12 })).toBe('12 days overdue');
    expect(dueWords({ due_status: 'DUE_TODAY', days_remaining: 0, overdue_days: null })).toBe('Due today');
    expect(dueWords({ due_status: 'UPCOMING', days_remaining: 6, overdue_days: null })).toBe('6 days left');
    expect(dueWords({ due_status: 'NO_DUE_DATE', days_remaining: null, overdue_days: null })).toBe('No due date');
  });

  it('sends the same filters to the list and the export, Pending as no status', () => {
    const p = dueQueryParams({ supplierId: ['4'], poNo: 'SS/12', requestedBy: '7', dueFrom: '2026-12-01', page: 3 }, 'supplier', 'OPEN');
    expect(p).toMatchObject({ view: 'supplier', status: undefined, supplierId: ['4'], poNo: 'SS/12', requestedBy: '7', dueFrom: '2026-12-01' });
    expect(p).not.toHaveProperty('page');
    expect(dueQueryParams({}, 'line', 'OVERDUE').status).toBe('OVERDUE');
  });
});
