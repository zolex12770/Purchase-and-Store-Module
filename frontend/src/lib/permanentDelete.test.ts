import { describe, it, expect } from 'vitest';
import {
  canPermanentlyDelete, confirmationMatches, deleteBlockedReason, permanentDeleteBody, permanentDeletePath,
  tableWords, PERMANENT_DELETE_RIGHT, type PermanentDeletePlan,
} from './permanentDelete';

// p7-del (owner directive 3-Dec-2026 item 7): Admin-only permanent delete, one mechanism.
const rights = (...held: string[]) => (...asked: string[]) => asked.every((p) => held.includes(p));

const plan = (over: Partial<PermanentDeletePlan> = {}): PermanentDeletePlan => ({
  type: 'grn', label: 'GRN', id: 7, docNo: 'GRN/25-26/0042', status: 'CANCELLED', confirmText: 'GRN/25-26/0042',
  wasSheetOwned: false, canDelete: true, blockers: [], dependents: [],
  stock: { ledgerRows: 2, items: [], rule: 'Its stock was already reversed by the cancel; the rows net to zero.' },
  rows: [{ table: 'grn_headers', count: 1 }, { table: 'grn_lines', count: 2 }], effects: [], warnings: [],
  ...over,
});

describe('who sees the permanent delete', () => {
  it('only system.admin holders (Admin / Super Admin)', () => {
    expect(PERMANENT_DELETE_RIGHT).toBe('system.admin');
    expect(canPermanentlyDelete(rights('system.admin', 'po.view'))).toBe(true);
    // A Purchase User holds indent.delete and po.delete, a Purchase Head the approvals: neither is enough.
    expect(canPermanentlyDelete(rights('indent.delete', 'po.delete', 'po.create'))).toBe(false);
    expect(canPermanentlyDelete(rights('indent.approve', 'po.approve', 'grn.cancel'))).toBe(false);
    expect(canPermanentlyDelete(rights())).toBe(false);
  });
});

describe('the confirmation', () => {
  it('requires the document number, ignoring case and surrounding spaces', () => {
    expect(confirmationMatches('GRN/25-26/0042', 'GRN/25-26/0042')).toBe(true);
    expect(confirmationMatches('  grn/25-26/0042 ', 'GRN/25-26/0042')).toBe(true);
    expect(confirmationMatches('GRN/25-26/004', 'GRN/25-26/0042')).toBe(false);
    expect(confirmationMatches('DELETE', 'GRN/25-26/0042')).toBe(false);
    expect(confirmationMatches('', '')).toBe(false);
  });

  it('keeps Delete disabled until the plan allows it and the number is typed; reason is optional', () => {
    expect(deleteBlockedReason(undefined, 'GRN/25-26/0042', 'test entry')).toMatch(/Checking/);
    expect(deleteBlockedReason(plan(), '', 'test entry')).toBe('Type GRN/25-26/0042 to confirm.');
    expect(deleteBlockedReason(plan(), 'GRN/25-26/0041', 'test entry')).toMatch(/^Type /);
    expect(deleteBlockedReason(plan(), 'grn/25-26/0042', '')).toBeNull();
    expect(deleteBlockedReason(plan(), 'grn/25-26/0042', 'test entry')).toBeNull();
  });

  it('never enables Delete while a dependent document blocks it, even with the number typed', () => {
    const blocked = plan({ canDelete: false, blockers: ['1 quality inspection record(s) are recorded against this GRN. Delete them first.'] });
    expect(deleteBlockedReason(blocked, 'GRN/25-26/0042', 'test entry')).toMatch(/cannot be deleted/);
  });

  it('sends the typed number and the reason, trimmed, to the one endpoint per document type', () => {
    expect(permanentDeleteBody('  GRN/25-26/0042 ', ' test entry ')).toEqual({ confirmNo: 'GRN/25-26/0042', reason: 'test entry' });
    // Test data: only when ticked does the tombstone allow the importer to bring the number back.
    expect(permanentDeleteBody('GRN/25-26/0042', 'TEST_DATA', true)).toEqual({ confirmNo: 'GRN/25-26/0042', reason: 'TEST_DATA', allowReimport: true });
    expect(permanentDeleteBody('GRN/25-26/0042', 'TEST_DATA', false)).not.toHaveProperty('allowReimport');
    expect(permanentDeletePath('requisition-issue', 12)).toBe('/admin/permanent-delete/requisition-issue/12');
    expect(permanentDeletePath('po', '5')).toBe('/admin/permanent-delete/po/5');
  });

  it('words the tables it lists', () => {
    expect(tableWords('grn_line_mlns')).toBe('MLN numbers');
    expect(tableWords('some_new_table')).toBe('some new table');
  });
});
