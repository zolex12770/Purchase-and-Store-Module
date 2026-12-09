import { describe, it, expect } from 'vitest';
import { ApiError } from './api';
import {
  EXCESS_RULE, excessOf, poExcessLines, grnExcessLines, excessLinesFromError, excessReasonProblem, withExcess, excessWarning,
} from './excessQty';
import { allocateSources, reallocateSources } from './consolidateIndentLines';
import { fyLabelOf, docFyOf } from './fyLabel';

describe('excess quantity (owner rule 3-Dec-2026)', () => {
  it('excessOf: only a quantity above the reference is an excess, exactly', () => {
    expect(excessOf('120', '100')).toBe('20');
    expect(excessOf('100', '100')).toBeNull();
    expect(excessOf('99.9999', '100')).toBeNull();
    expect(excessOf('12.4', '10.7')).toBe('1.7');
    expect(excessOf('5', null)).toBeNull();
    expect(excessOf('5', '')).toBeNull();
  });

  it('PO form: indent 100 -> PO 120 is one warning line of 20; a part order or a direct line is none', () => {
    const lines = poExcessLines([
      { itemCode: 'RM-1', poQty: '120', pendingQty: '100', indentNos: ['ZI/RM/0240'] },
      { itemCode: 'RM-2', poQty: '40', pendingQty: '60', indentNos: ['ZI/RM/0241'] },
      { itemCode: 'RM-3', poQty: '999', pendingQty: null, indentNos: [] },
      { itemCode: 'RM-4', poQty: '15', pendingQty: '10', indentNos: ['ZI/RM/0001', 'ZI/RM/0002', 'ZI/RM/0001'], approvedQty: '25' },
    ]);
    expect(lines).toEqual([
      { line: 1, itemCode: 'RM-1', docNo: 'ZI/RM/0240', financialYear: null, referenceQty: '100', alreadyQty: '0', requestedQty: '120', excessQty: '20' },
      { line: 4, itemCode: 'RM-4', docNo: 'ZI/RM/0001, ZI/RM/0002', financialYear: null, referenceQty: '25', alreadyQty: '15', requestedQty: '15', excessQty: '5' },
    ]);
  });

  it('GRN form: PO 120 -> GRN 135 is one line of 15; lines of one PO line count together', () => {
    expect(grnExcessLines([
      { poLineId: 7, itemCode: 'RM-1', poNo: 'Z/RM/00275', financialYear: '2026-27', grnQty: '135', orderQty: '120', pendingGrnQty: '120' },
    ])).toEqual([{
      line: 1, itemCode: 'RM-1', docNo: 'Z/RM/00275', financialYear: '2026-27',
      referenceQty: '120', alreadyQty: '0', requestedQty: '135', excessQty: '15',
    }]);
    // 70 + 70 of 120 outstanding (30 already received of 150 ordered): one line, on the first of them.
    expect(grnExcessLines([
      { poLineId: 9, itemCode: 'X', poNo: 'Z/SS/00001', grnQty: '5', orderQty: '10', pendingGrnQty: '10' },
      { poLineId: 7, itemCode: 'RM-1', poNo: 'Z/RM/00275', grnQty: '70', orderQty: '150', pendingGrnQty: '120' },
      { poLineId: 7, itemCode: 'RM-1', poNo: 'Z/RM/00275', grnQty: '70', orderQty: '150', pendingGrnQty: '120' },
    ])).toEqual([{
      line: 2, itemCode: 'RM-1', docNo: 'Z/RM/00275', financialYear: null,
      referenceQty: '150', alreadyQty: '30', requestedQty: '140', excessQty: '20',
    }]);
    // Within what is outstanding, a direct line, a line with no known balance: nothing.
    expect(grnExcessLines([
      { poLineId: 7, itemCode: 'A', poNo: 'P', grnQty: '120', orderQty: '120', pendingGrnQty: '120' },
      { poLineId: null, itemCode: 'B', poNo: null, grnQty: '500', orderQty: null, pendingGrnQty: null },
      { poLineId: 8, itemCode: 'C', poNo: 'P', grnQty: '500', orderQty: null, pendingGrnQty: null },
    ])).toEqual([]);
  });

  it("reads the server's 409 EXCESS_CONFIRMATION_REQUIRED and nothing else", () => {
    const line = { line: 1, itemCode: 'RM-1', docNo: 'Z/RM/00275', financialYear: '2026-27', referenceQty: '120.0000', alreadyQty: '0.0000', requestedQty: '135.0000', excessQty: '15.0000' };
    const err = new ApiError(409, 'CONFLICT', 'Line 1 ...', [], { rule: EXCESS_RULE, kind: 'GRN', lines: [line] });
    expect(excessLinesFromError(err)).toEqual([line]);
    expect(excessLinesFromError(new ApiError(409, 'CONFLICT', 'stale', [], { idempotency: 'IN_PROGRESS' }))).toBeNull();
    expect(excessLinesFromError(new ApiError(422, 'BUSINESS_RULE_VIOLATION', 'refused', [], { rule: 'EXCEEDS_APPROVED_PENDING' }))).toBeNull();
    expect(excessLinesFromError(new Error('network'))).toBeNull();
  });

  it('the reason is optional (if given, at most 500 characters)', () => {
    expect(excessReasonProblem('')).toBeNull();
    expect(excessReasonProblem('  ok ')).toBeNull();
    expect(excessReasonProblem('Full coil')).toBeNull();
    expect(excessReasonProblem('x'.repeat(501))).toMatch(/500/);
  });

  it('the confirmation is added to the payload; the quantities are never touched', () => {
    const payload = { lines: [{ poLineId: 7, grnQty: '135' }], post: true };
    expect(withExcess(payload, null)).toBe(payload);
    expect(withExcess(payload, { excessConfirmed: true, excessReason: '  Full coil  ' }))
      .toEqual({ lines: [{ poLineId: 7, grnQty: '135' }], post: true, excessConfirmed: true, excessReason: 'Full coil' });
  });

  it('the warning names the excess and the reference', () => {
    expect(excessWarning('20', '100', 'indent')).toMatch(/^20 more than the 100 pending on the indent/);
    expect(excessWarning('15', '120.0000', 'po')).toMatch(/^15 more than the 120 outstanding on the PO/);
  });
});

describe('PO sources when the quantity exceeds the indents (allocateSources)', () => {
  const full = [
    { indentLineId: 1, indentId: 10, indentNo: 'ZI/RM/0240', indentLineNo: 1, consumedQty: '60' },
    { indentLineId: 2, indentId: 11, indentNo: 'ZI/RM/0240', indentLineNo: 1, consumedQty: '40' },
  ];
  it('up to what is pending it is reallocateSources', () => {
    expect(allocateSources(full, '70')).toEqual(reallocateSources(full, '70'));
    expect(allocateSources(full, '100')).toEqual(reallocateSources(full, '100'));
  });
  it('above it, every source is taken in full and the excess goes on the last one: the sources add up to the PO quantity', () => {
    const got = allocateSources(full, '120');
    expect(got.map((s) => s.consumedQty)).toEqual(['60', '60']);
    expect(got.map((s) => s.indentId)).toEqual([10, 11]);
    expect(allocateSources(full, '100.5').map((s) => s.consumedQty)).toEqual(['60', '40.5']);
    expect(allocateSources([], '5')).toEqual([]);
  });
});

describe('financial year of a PO (two Z/RM/00275 told apart)', () => {
  it('1 April starts the year', () => {
    expect(fyLabelOf('2026-03-31')).toBe('2025-26');
    expect(fyLabelOf('2026-04-01')).toBe('2026-27');
    expect(fyLabelOf('2026-02-25')).toBe('2025-26');
    expect(fyLabelOf('2026-11-13')).toBe('2026-27');
    expect(fyLabelOf('2099-12-31')).toBe('2099-00');
    expect(fyLabelOf(null)).toBeNull();
    expect(fyLabelOf('not a date')).toBeNull();
  });
  it("the server's financial_year wins; else the PO date's", () => {
    expect(docFyOf({ financial_year: '2025-26', po_date: '2026-11-13' })).toBe('2025-26');
    expect(docFyOf({ financial_year: null, po_date: '2026-02-25' })).toBe('2025-26');
    expect(docFyOf({ po_date: '2026-11-13' })).toBe('2026-27');
  });
});
