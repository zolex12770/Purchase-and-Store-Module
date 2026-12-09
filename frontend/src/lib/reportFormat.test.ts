import { describe, expect, it } from 'vitest';
import { hasUserFilters, reportCellText, reportQuery, statusTone, statusWords } from './reportFormat';

const dated = {
  date: { label: 'GRN date', defaultMonthToDate: false },
  filters: [{ param: 'status', label: 'Status', options: [{ value: 'POSTED', label: 'Posted' }] }],
};
const snapshot = { date: null, filters: [] };
const empty = { fromDate: '', toDate: '', search: '', options: {} };

describe('reportCellText', () => {
  it('shows a value that is not recorded as a dash, never as zero or a guess', () => {
    for (const type of ['text', 'qty', 'money', 'date', 'status'] as const) {
      expect(reportCellText(null, { type })).toBe('—');
      expect(reportCellText('', { type })).toBe('—');
    }
  });

  it('formats by the column type the server sends', () => {
    expect(reportCellText('2026-11-05', { type: 'date' })).toBe('05/11/2026');
    expect(reportCellText('2026-11-05 14:30', { type: 'datetime' })).toBe('05/11/2026 14:30');
    expect(reportCellText('1234567.5', { type: 'money' })).toBe('₹12,34,567.50');
    expect(reportCellText('1500.250', { type: 'qty' })).toBe('1,500.25');
    expect(reportCellText('42', { type: 'days' })).toBe('42');
    expect(reportCellText('12.5', { type: 'pct' })).toBe('12.50%');
    expect(reportCellText(true, { type: 'flag' })).toBe('Yes');
    expect(reportCellText(false, { type: 'flag' })).toBe('No');
    // A code column keeps the number as written (no digit grouping of "Z/PM/00368").
    expect(reportCellText('Z/PM/00368', { type: 'code' })).toBe('Z/PM/00368');
  });

  it('reads status codes in words', () => {
    expect(reportCellText('PARTIALLY_RECEIVED', { type: 'status' }, { PARTIALLY_RECEIVED: 'Partially Received' })).toBe('Partially Received');
    expect(statusWords('SHEET_SYNC')).toBe('Sheet sync');
    expect(statusWords('Partially Received')).toBe('Partially Received');
    expect(statusTone('QC_FAILED')).toBe('danger');
    expect(statusTone('Completed')).toBe('success');
    expect(statusTone('SOMETHING_NEW')).toBe('neutral');
  });
});

describe('reportQuery', () => {
  it('sends dates only to a dated register and only options it offers', () => {
    expect(reportQuery(dated, { ...empty, fromDate: '2026-11-01', toDate: '2026-11-15', options: { status: 'POSTED', type: 'X' } }))
      .toEqual({ fromDate: '2026-11-01', toDate: '2026-11-15', search: undefined, status: 'POSTED' });
    expect(reportQuery(snapshot, { ...empty, fromDate: '2026-11-01', search: '  bolt ' })).toEqual({ search: 'bolt' });
    expect(reportQuery(dated, { ...empty, options: { status: 'NOT_OFFERED' } })).toEqual({ fromDate: undefined, toDate: undefined, search: undefined });
  });

  it('sends a typed dimension only to a register that offers it, trimmed', () => {
    const withDims = { ...dated, dimensions: [{ param: 'supplier', label: 'Supplier' }] };
    expect(reportQuery(withDims, { ...empty, dims: { supplier: '  raj pack ', jobWorker: 'alpha' } }))
      .toEqual({ fromDate: undefined, toDate: undefined, search: undefined, supplier: 'raj pack' });
    expect(reportQuery(dated, { ...empty, dims: { supplier: 'raj' } })).toEqual({ fromDate: undefined, toDate: undefined, search: undefined });
    expect(hasUserFilters(withDims, { ...empty, dims: { supplier: 'raj' } })).toBe(true);
    expect(hasUserFilters(withDims, { ...empty, dims: { supplier: '  ' } })).toBe(false);
  });

  it('knows when the reader narrowed the register', () => {
    expect(hasUserFilters(dated, empty)).toBe(false);
    expect(hasUserFilters(dated, { ...empty, search: ' ' })).toBe(false);
    expect(hasUserFilters(dated, { ...empty, toDate: '2026-11-15' })).toBe(true);
    expect(hasUserFilters(snapshot, { ...empty, fromDate: '2026-11-01' })).toBe(false);
  });
});
