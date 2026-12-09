import { describe, it, expect } from 'vitest';
import {
  categoryTokenFromText, tryCategoryTokenFromText, seriesOfDocumentNo, matchLookupByToken, type CategoryToken,
} from './documentTypes';
import { consolidateEligibleLines, type EligibleIndentLine } from './consolidateIndentLines';

describe('Deliverable 2 (p7, directive 2-Dec-2026): document numbering series by Indent Type', () => {
  const groups: Array<{ token: CategoryToken; sampleText: string }> = [
    { token: 'CG', sampleText: 'CAPITAL GOODS PURCHASE INDENT' },
    { token: 'CM', sampleText: 'Chemical Material Purchase Indent' },
    { token: 'OM', sampleText: 'OTHER MATERIAL PURCHASE INDENT' },
    { token: 'PM', sampleText: 'Packing Material Purchase Indent' },
    { token: 'PM', sampleText: 'Packaging Item Purchase Indent' },
    { token: 'RM', sampleText: 'Raw Material Purchase Indent' },
    { token: 'SM', sampleText: 'SEMI FINISHED MATERIAL GRN' },
    { token: 'TM', sampleText: 'Trading Material Purchase Indent' },
    { token: 'TM', sampleText: 'TRADING MATERIAL  GOODS RECEIPT NOTE' },
    { token: 'SS', sampleText: 'Maintenance Spares Purchase Indent' },
    { token: 'SS', sampleText: 'General Item Purchase Indent' },
    { token: 'SS', sampleText: 'Electrical Material Purchase Indent' },
    { token: 'SS', sampleText: 'STORES & SPARES GOODS RECEIPT NOTE' },
    { token: 'TD', sampleText: 'Tools & Dies Purchase Indent' },
    { token: 'TD', sampleText: 'TOOLS & DIES GOODS RECEIPT NOTE' },
    { token: 'RM', sampleText: 'Z/RM/00318' },
  ];

  const lookupOptions = [
    { value: 101, label: 'CAPITAL GOODS RECEIPT NOTE' },
    { value: 102, label: 'CHEMICAL GOODS RECEIPT NOTE' },
    { value: 103, label: 'OTHER MATERIALS GOODS RECEIPT NOTE' },
    { value: 104, label: 'PACKING MATERIALS GOODS RECEIPT NOTE' },
    { value: 105, label: 'RAW MATERIAL GOODS RECEIPT NOTE' },
    { value: 106, label: 'SEMI FINISHED MATERIAL GRN' },
    { value: 107, label: 'STORES & SPARES GOODS RECEIPT NOTE' },
    { value: 108, label: 'TRADING MATERIAL  GOODS RECEIPT NOTE' },
    { value: 109, label: 'TOOLS & DIES GOODS RECEIPT NOTE' },
  ];

  it('maps every Indent Type / GRN Type name to its series; legacy types name none', () => {
    for (const g of groups) {
      expect(tryCategoryTokenFromText(g.sampleText), g.sampleText).toBe(g.token);
    }
    for (const legacy of ['Consumable', 'Non Consumable', 'New Requirement', 'DIESEL', '']) {
      expect(tryCategoryTokenFromText(legacy), legacy).toBeNull();
      expect(categoryTokenFromText(legacy)).toBe('SS');
    }
    expect(seriesOfDocumentNo('ZI/TM/0132')).toBe('TM');
    expect(seriesOfDocumentNo('ZI/AI/00012')).toBeNull();
  });

  it('matches the GRN type of every series', () => {
    expect(matchLookupByToken('CG', lookupOptions)).toBe(101);
    expect(matchLookupByToken('CM', lookupOptions)).toBe(102);
    expect(matchLookupByToken('OM', lookupOptions)).toBe(103);
    expect(matchLookupByToken('PM', lookupOptions)).toBe(104);
    expect(matchLookupByToken('RM', lookupOptions)).toBe(105);
    expect(matchLookupByToken('SM', lookupOptions)).toBe(106);
    expect(matchLookupByToken('SS', lookupOptions)).toBe(107);
    expect(matchLookupByToken('TM', lookupOptions)).toBe(108);
    expect(matchLookupByToken('TD', lookupOptions)).toBe(109);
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
