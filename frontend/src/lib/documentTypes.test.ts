import { describe, it, expect } from 'vitest';
import { categoryTokenFromText, matchLookupByToken, type CategoryToken } from './documentTypes';
import { consolidateEligibleLines, type EligibleIndentLine } from './consolidateIndentLines';

describe('Deliverable 2: Automatic Document Types across all 8 material groups', () => {
  const groups: Array<{ token: CategoryToken; sampleText: string }> = [
    { token: 'CG', sampleText: 'Capital Goods Indent /CG/' },
    { token: 'CM', sampleText: 'Chemical Material Indent /CM/' },
    { token: 'OM', sampleText: 'Other Materials Indent /OM/' },
    { token: 'PM', sampleText: 'Packing Material Indent /PM/' },
    { token: 'RM', sampleText: 'Raw Material Indent /RM/' },
    { token: 'SM', sampleText: 'Semi Finished Material Indent /SM/' },
    { token: 'SS', sampleText: 'Store & Spares Indent /SS/' },
    { token: 'TM', sampleText: 'Trading Material Indent /TM/' },
  ];

  const lookupOptions = [
    { value: 101, label: 'Capital Goods (CG)' },
    { value: 102, label: 'Chemical Material (CM)' },
    { value: 103, label: 'Other Materials (OM)' },
    { value: 104, label: 'Packing Material (PM)' },
    { value: 105, label: 'Raw Material (RM)' },
    { value: 106, label: 'Semi Finished (SM)' },
    { value: 107, label: 'Stores & Spares (SS)' },
    { value: 108, label: 'Trading Material (TM)' },
  ];

  it('correctly maps text from all 8 groups to CategoryToken', () => {
    for (const g of groups) {
      expect(categoryTokenFromText(g.sampleText)).toBe(g.token);
    }
  });

  it('correctly matches lookup options by token for all 8 groups', () => {
    expect(matchLookupByToken('CG', lookupOptions)).toBe(101);
    expect(matchLookupByToken('CM', lookupOptions)).toBe(102);
    expect(matchLookupByToken('OM', lookupOptions)).toBe(103);
    expect(matchLookupByToken('PM', lookupOptions)).toBe(104);
    expect(matchLookupByToken('RM', lookupOptions)).toBe(105);
    expect(matchLookupByToken('SM', lookupOptions)).toBe(106);
    expect(matchLookupByToken('SS', lookupOptions)).toBe(107);
    expect(matchLookupByToken('TM', lookupOptions)).toBe(108);
  });
});

describe('Deliverable 1: Indent Line Remarks Flow into PO Lines', () => {
  it('carries line_remarks from eligible indent lines into consolidated PO lines', () => {
    const lines: EligibleIndentLine[] = [
      {
        indent_line_id: 1,
        indent_id: 10,
        indent_no: 'IND-2026-001',
        line_no: 1,
        item_id: 501,
        item_code: 'RM-COP-001',
        item_description: 'Copper Wire 2.5 sq mm',
        item_specification: 'Grade A Pure Copper',
        indent_qty: '100',
        pending_qty: '100',
        estimated_rate: '450.00',
        uom_id: 1,
        line_remarks: 'Urgent for line 3 assembly',
      },
      {
        indent_line_id: 2,
        indent_id: 11,
        indent_no: 'IND-2026-002',
        line_no: 1,
        item_id: 502,
        item_code: 'SS-BOLT-M8',
        item_description: 'Hex Bolt M8 x 40mm',
        item_specification: 'SS 304',
        indent_qty: '500',
        pending_qty: '500',
        estimated_rate: '12.50',
        uom_id: 2,
        remarks: 'Batch requirement for maintenance',
      },
    ];

    const consolidated = consolidateEligibleLines(lines);
    expect(consolidated).toHaveLength(2);
    expect(consolidated[0]!.remarks).toBe('Urgent for line 3 assembly');
    expect(consolidated[1]!.remarks).toBe('Batch requirement for maintenance');
  });

  it('merges remarks when multiple indent lines consolidate for the same item', () => {
    const lines: EligibleIndentLine[] = [
      {
        indent_line_id: 1,
        indent_id: 10,
        indent_no: 'IND-2026-001',
        line_no: 1,
        item_id: 501,
        item_code: 'RM-COP-001',
        item_description: 'Copper Wire 2.5 sq mm',
        item_specification: 'Grade A',
        indent_qty: '100',
        pending_qty: '100',
        estimated_rate: '450.00',
        uom_id: 1,
        line_remarks: 'For project Alpha',
      },
      {
        indent_line_id: 3,
        indent_id: 12,
        indent_no: 'IND-2026-003',
        line_no: 1,
        item_id: 501,
        item_code: 'RM-COP-001',
        item_description: 'Copper Wire 2.5 sq mm',
        item_specification: 'Grade A',
        indent_qty: '50',
        pending_qty: '50',
        estimated_rate: '450.00',
        uom_id: 1,
        line_remarks: 'For project Beta',
      },
    ];

    const consolidated = consolidateEligibleLines(lines);
    expect(consolidated).toHaveLength(1);
    expect(consolidated[0]!.poQty).toBe('150');
    expect(consolidated[0]!.remarks).toBe('For project Alpha; For project Beta');
  });
});
