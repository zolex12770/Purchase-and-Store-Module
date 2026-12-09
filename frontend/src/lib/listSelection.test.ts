import { describe, it, expect } from 'vitest';
import { filterIdentity } from './useFilters';
import { listExportPath } from './useDownload';

describe('listExportPath (Export / Export selected on a list)', () => {
  it('carries the list query and the format', () => {
    expect(listExportPath('indents', 'pdf', '?page=2&docNo=ZI%2F1')).toBe('/io/export/indents?format=pdf&page=2&docNo=ZI%2F1');
    expect(listExportPath('grn', 'xlsx', '')).toBe('/io/export/grn?format=xlsx');
  });

  it('adds the ticked ids for an export of the selection, and nothing for an empty one', () => {
    expect(listExportPath('purchase-orders', 'xlsx', '?status=OPEN', [12, 15])).toBe('/io/export/purchase-orders?format=xlsx&status=OPEN&ids=12,15');
    expect(listExportPath('purchase-orders', 'csv', '?status=OPEN', [])).toBe('/io/export/purchase-orders?format=csv&status=OPEN');
  });
});

describe('filterIdentity (what clears a selection)', () => {
  it('changes with a business filter, not with paging, sort or view', () => {
    const base = { page: 1, pageSize: 25, departmentId: ['3'], docNo: 'ZI' };
    expect(filterIdentity({ ...base, page: 4, sortBy: 'indentNo', sortDir: 'asc', view: 'x' })).toBe(filterIdentity(base));
    expect(filterIdentity({ ...base, docNo: 'ZP' })).not.toBe(filterIdentity(base));
    // Key order and empty values never matter.
    expect(filterIdentity({ docNo: 'ZI', departmentId: ['3'], status: [] })).toBe(filterIdentity(base));
  });
});
