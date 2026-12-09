import { describe, it, expect } from 'vitest';
import { pendingLinesParams, pendingScreenControls, approvedQtyError, isDecidable, PENDING_VIEWS, PANEL_KEYS } from './indentLines';
import { qs } from './api';
import { statusMeta } from './status';

describe('pendingLinesParams (Indent Pending for PO query)', () => {
  it('maps the screen filters to the endpoint names, combinable', () => {
    const p = pendingLinesParams({
      view: 'PENDING_HOD', dateFrom: '2026-11-01', dateTo: '2026-11-30', requiredDateFrom: '2026-11-15',
      search: 'FRDCU',
      departmentId: ['3', '9'], indentTypeId: ['5'], userId: ['12'], requesterId: ['44'], supplierId: ['7'],
      indentNo: ' ZI/RM/0005 ', itemCode: 'SA005', itemName: 'box', requestedByName: 'Naresh',
      approvalStatus: 'PENDING_HOD', orderStatus: ['NOT_ORDERED', 'PARTIALLY_ORDERED'], poStatus: 'OPEN', pendingQtyMin: '1', pendingQtyMax: '50',
      decidableOnly: 'true', page: 2, pageSize: 50, sortBy: 'pendingPoQty', sortDir: 'asc',
    });
    expect(p).toMatchObject({
      view: 'PENDING_HOD', search: 'FRDCU', indentDateFrom: '2026-11-01', indentDateTo: '2026-11-30', requiredDateFrom: '2026-11-15',
      departmentId: '3,9', indentTypeId: '5', employeeId: '12', requestedById: '44', supplierId: '7',
      indentNo: 'ZI/RM/0005', itemCode: 'SA005', itemName: 'box', requestedByName: 'Naresh',
      approvalStatus: 'PENDING_HOD', orderStatus: 'NOT_ORDERED,PARTIALLY_ORDERED', poStatus: 'OPEN', pendingQtyMin: '1', pendingQtyMax: '50',
      decidableOnly: 'true', page: 2, pageSize: 50, sortBy: 'pendingPoQty', sortDir: 'asc',
    });
  });

  it('supports extended sort keys (department, requester, indentQty, orderedQty, orderStatus)', () => {
    for (const k of ['department', 'requester', 'indentQty', 'orderedQty', 'orderStatus']) {
      expect(pendingLinesParams({ sortBy: k, sortDir: 'asc', page: 1, pageSize: 25 })).toMatchObject({ sortBy: k, sortDir: 'asc' });
    }
    expect(PANEL_KEYS).toContain('orderStatus');
  });

  it('sends no view for All and drops empty filters', () => {
    expect(qs(pendingLinesParams({ view: 'ALL', indentNo: '  ', page: 1, pageSize: 50 }))).toBe('?page=1&pageSize=50');
  });

  it('gives the export exactly the list filters, without paging or sort', () => {
    const f = { view: 'OVERDUE', departmentId: ['3'], page: 4, pageSize: 100, sortBy: 'indentNo', sortDir: 'desc' as const };
    const list = pendingLinesParams(f);
    const exp = pendingLinesParams(f, false);
    expect(exp).not.toHaveProperty('page');
    expect(exp).not.toHaveProperty('sortBy');
    const listFilters = { ...list };
    for (const k of ['page', 'pageSize', 'sortBy', 'sortDir']) delete listFilters[k];
    expect(exp).toEqual(listFilters);
  });

  it('only passes sort keys the endpoint knows', () => {
    expect(pendingLinesParams({ sortBy: 'status', page: 1, pageSize: 25 })).not.toHaveProperty('sortBy');
  });

  it('sends decidableOnly only when it is on', () => {
    expect(pendingLinesParams({ decidableOnly: 'false', page: 1, pageSize: 25 }).decidableOnly).toBeUndefined();
  });

  it('offers the ten views the owner listed, All first', () => {
    expect(PENDING_VIEWS.map((v) => v.key)).toEqual([
      'ALL', 'PENDING_PO', 'PENDING_HOD', 'APPROVED', 'REJECTED', 'NOT_ORDERED', 'PARTIALLY_ORDERED', 'FULLY_ORDERED', 'CLOSED', 'CANCELLED', 'OVERDUE',
    ]);
    expect(PANEL_KEYS).toContain('pendingQtyMax');
  });
});

describe('HOD approval helpers', () => {
  it('validates the approved quantity: above zero, at most the indent quantity, 4 decimals', () => {
    expect(approvedQtyError('10', '10')).toBeNull();
    expect(approvedQtyError('2.5', '10.0000')).toBeNull();
    expect(approvedQtyError('', '10')).toMatch(/Enter/);
    expect(approvedQtyError('0', '10')).toMatch(/greater than zero/);
    expect(approvedQtyError('11', '10')).toMatch(/At most/);
    expect(approvedQtyError('1.23456', '10')).toMatch(/4 decimals/);
    expect(approvedQtyError('-1', '10')).toMatch(/number/);
  });

  it('lets an HOD tick only a pending line they may decide, never a closed one', () => {
    expect(isDecidable({ approval_state: 'PENDING_HOD', viewer_may_decide: true, is_closed: false })).toBe(true);
    expect(isDecidable({ approval_state: 'PENDING_HOD', viewer_may_decide: false, is_closed: false })).toBe(false);
    expect(isDecidable({ approval_state: 'APPROVED', viewer_may_decide: true, is_closed: false })).toBe(false);
    expect(isDecidable({ approval_state: 'PENDING_HOD', viewer_may_decide: true, is_closed: true })).toBe(false);
  });

  it('words the new approval states in sentence case with the pending tone', () => {
    expect(statusMeta('PENDING_HOD')).toMatchObject({ label: 'Pending HOD approval', tone: 'pending' });
    expect(statusMeta('PARTIALLY_PENDING').tone).toBe('pending');
  });
});

// p7-del (owner directive 3-Dec-2026 item 6): Purchase Order -> "Indent Pending For PO".
describe('Indent Pending For PO subtab (scope po)', () => {
  /** A can() for a user holding exactly these rights. */
  const rights = (...held: string[]) => (p: string) => held.includes(p);
  const PURCHASE_USER = rights('indent.view', 'indent.create', 'indent.edit', 'indent.delete', 'indent.export', 'po.view', 'po.create', 'po.edit', 'po.delete');
  const PURCHASE_HEAD = rights('indent.view', 'indent.approve', 'indent.reject', 'po.view', 'po.create', 'po.approve');

  it('asks the server for scope po and never a view, whatever the URL says', () => {
    const p = pendingLinesParams({ view: 'CANCELLED', decidableOnly: 'true', departmentId: ['3'], page: 1, pageSize: 50 }, true, 'PENDING_PO', 'po');
    expect(p.scope).toBe('po');
    expect(p.view).toBeUndefined();
    expect(p.decidableOnly).toBeUndefined();
    expect(p.departmentId).toBe('3');
    expect(qs(p)).toContain('scope=po');
    expect(qs(p)).not.toContain('view=');
  });

  it('gives the export and "short close all filtered" the same scope as the list', () => {
    const f = { view: 'CLOSED', itemCode: 'CHM006', page: 3, pageSize: 50 };
    const exp = pendingLinesParams(f, false, 'PENDING_PO', 'po');
    expect(exp).toMatchObject({ scope: 'po', itemCode: 'CHM006' });
    expect(exp.view).toBeUndefined();
    expect(exp).not.toHaveProperty('page');
  });

  it('leaves the Purchase Indent screen as it was (views, no scope)', () => {
    const p = pendingLinesParams({ view: 'CANCELLED', page: 1, pageSize: 50 });
    expect(p.view).toBe('CANCELLED');
    expect(p.scope).toBeUndefined();
  });

  it('offers a normal Purchase User only Create PO: no views, no short-close, reopen, approve or reject', () => {
    const c = pendingScreenControls('po', PURCHASE_USER);
    expect(c).toEqual({
      scope: 'po', showViews: false, hodActions: false, createPo: true,
      shortClose: false, shortCloseAllFiltered: false, reopen: false,
    });
  });

  it('keeps short-close for indent.approve / po.approve holders, but never views, HOD decisions or reopen', () => {
    const c = pendingScreenControls('po', PURCHASE_HEAD);
    expect(c.shortClose).toBe(true);
    expect(c.showViews).toBe(false);
    expect(c.hodActions).toBe(false);
    expect(c.reopen).toBe(false);
  });

  it('keeps every control of the Purchase Indent screen for the same rights', () => {
    expect(pendingScreenControls('indent', PURCHASE_HEAD)).toEqual({
      scope: 'all', showViews: true, hodActions: true, createPo: true,
      shortClose: true, shortCloseAllFiltered: true, reopen: true,
    });
    expect(pendingScreenControls('indent', PURCHASE_USER).shortClose).toBe(false);
  });
});
