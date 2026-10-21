import { describe, it, expect } from 'vitest';
import { groupRows, clearSelection, toggleOne } from './pickSelection';
import {
  GRN_BLOCK, grnBlockReason, selectAllPoLines, selectAllNote, grnSelectionText, grnFormStep, grnSavedStep,
  groupPoSummary, type GrnPickRow, type GrnPickContext,
} from './grnPick';

const row = (po_line_id: number, po_id: number, supplier_id = 1, is_receivable = true): GrnPickRow => ({
  po_line_id, po_id, supplier_id, supplier_name: `Supplier ${supplier_id}`, is_receivable,
});
const creating: GrnPickContext = { onGrnAlready: new Set(), grnSupplierId: null };
const groupsOf = (rows: GrnPickRow[]) => groupRows(rows, (r) => r.po_id);

// Supplier 1: PO 10 (lines 1, 2) and PO 20 (line 3). Supplier 2: PO 30 (line 4). PO 40 line 5 is fully received.
const rows = [row(1, 10), row(2, 10), row(3, 20), row(4, 30, 2), row(5, 40, 1, false)];

describe('which PO lines may be ticked', () => {
  it('one supplier per GRN, nothing fully received, nothing twice', () => {
    expect(grnBlockReason(rows[3]!, new Map(), creating)).toBeNull();
    const picked = new Map([[1, rows[0]!]]);
    expect(grnBlockReason(rows[2]!, picked, creating)).toBeNull();
    expect(grnBlockReason(rows[3]!, picked, creating)).toBe(GRN_BLOCK.OTHER_SUPPLIER);
    expect(grnBlockReason(rows[4]!, picked, creating)).toBe(GRN_BLOCK.NOTHING_PENDING);
    // Adding to a GRN being edited: its lines and its supplier count with nothing ticked.
    const editing: GrnPickContext = { onGrnAlready: new Set([2]), grnSupplierId: 2 };
    expect(grnBlockReason(rows[1]!, new Map(), editing)).toBe(GRN_BLOCK.ALREADY_ON_GRN);
    expect(grnBlockReason(rows[0]!, new Map(), editing)).toBe(GRN_BLOCK.OTHER_SUPPLIER);
    expect(grnBlockReason(rows[3]!, new Map(), editing)).toBeNull();
  });
});

describe('Select All over the listed POs', () => {
  it('ticks every receivable line of the first supplier and says what it left out, with the next step', () => {
    const result = selectAllPoLines(new Map(), groupsOf(rows), creating);
    expect([...result.picked.keys()]).toEqual([1, 2, 3]);
    expect(result.added).toBe(3);
    expect(result.skipped.map((s) => [s.row.po_line_id, s.reason])).toEqual([[4, GRN_BLOCK.OTHER_SUPPLIER], [5, GRN_BLOCK.NOTHING_PENDING]]);
    expect(grnSelectionText(result.picked)).toBe('2 POs selected, 3 items selected');
    const note = selectAllNote(result, 'Supplier 1');
    expect(note?.tone).toBe('warning');
    expect(note?.text).toBe(
      '2 items were not selected: Different supplier (1), Nothing pending to receive (1). '
      + 'One GRN is for one supplier (Supplier 1): receive the other supplier’s items on a separate GRN. '
      + 'To list one supplier only, use More filters and choose the supplier. '
      + 'Items with nothing pending have been received in full already.',
    );
  });

  it('keeps the supplier already ticked, and leaves lines outside the list as they are', () => {
    const picked = toggleOne(new Map<number, GrnPickRow>(), rows[3]!, (r) => r.po_line_id); // supplier 2 first
    const result = selectAllPoLines(picked, groupsOf(rows.slice(0, 3)), creating);
    expect([...result.picked.keys()]).toEqual([4]);
    expect(result.added).toBe(0);
    expect(result.skipped).toHaveLength(3);
    expect(grnSelectionText(result.picked)).toBe('1 PO selected, 1 item selected');
  });

  it('says so when everything listed is selected already, and nothing when it ticked all', () => {
    const all = selectAllPoLines(new Map(), groupsOf(rows.slice(0, 3)), creating);
    expect(selectAllNote(all, 'Supplier 1')).toBeNull();
    const again = selectAllPoLines(all.picked, groupsOf(rows.slice(0, 3)), creating);
    expect(selectAllNote(again, 'Supplier 1')).toEqual({ tone: 'info', text: 'Every item in the list is already selected.' });
  });

  it('Clear Selection leaves nothing ticked', () => {
    expect(grnSelectionText(clearSelection<GrnPickRow>())).toBe('Nothing selected yet');
  });
});

describe('the owner’s four steps', () => {
  it('against a PO: Select Items, then Check Quantity, then Confirm', () => {
    expect(grnFormStep({ mode: 'PO', selecting: true, reviewing: false, lineCount: 0 })).toBe(0);
    expect(grnFormStep({ mode: 'PO', selecting: false, reviewing: false, lineCount: 3 })).toBe(1);
    expect(grnFormStep({ mode: 'PO', selecting: false, reviewing: true, lineCount: 3 })).toBe(2);
  });
  it('a Direct GRN is on Select Items until an item is added', () => {
    expect(grnFormStep({ mode: 'DIRECT', selecting: false, reviewing: false, lineCount: 0 })).toBe(0);
    expect(grnFormStep({ mode: 'DIRECT', selecting: false, reviewing: false, lineCount: 1 })).toBe(1);
    expect(grnFormStep({ mode: 'DIRECT', selecting: false, reviewing: true, lineCount: 1 })).toBe(2);
  });
  it('once saved: a posted GRN is on Print/View, a draft still waits to be confirmed', () => {
    expect(grnSavedStep('POSTED')).toBe(3);
    expect(grnSavedStep('DRAFT')).toBe(2);
  });
});

describe('groupPoSummary helper for collapsible cards', () => {
  it('aggregates quantities, item counts, and keeps PO metadata', () => {
    const testRows = [
      { po_line_id: 1, po_id: 101, po_no: 'PO-101', po_date: '2026-10-01', po_type_name: 'Raw Material', supplier_id: 5, supplier_name: 'Zeeta Supplier', supplier_code: 'ZS-01', is_receivable: true, po_qty: '100', received_qty: '20', pending_grn_qty: '80' },
      { po_line_id: 2, po_id: 101, po_no: 'PO-101', po_date: '2026-10-01', po_type_name: 'Raw Material', supplier_id: 5, supplier_name: 'Zeeta Supplier', supplier_code: 'ZS-01', is_receivable: true, po_qty: '50', received_qty: '10', pending_grn_qty: '40' },
      { po_line_id: 3, po_id: 102, po_no: 'PO-102', po_date: '2026-10-05', po_type_name: 'Consumables', supplier_id: 5, supplier_name: 'Zeeta Supplier', supplier_code: 'ZS-01', is_receivable: true, po_qty: '200', received_qty: '0', pending_grn_qty: '200' },
    ];

    const groups = groupPoSummary(testRows);
    expect(groups).toHaveLength(2);

    expect(groups[0]!.poId).toBe(101);
    expect(groups[0]!.poNo).toBe('PO-101');
    expect(groups[0]!.itemCount).toBe(2);
    expect(groups[0]!.totalOrderedQty).toBe(150);
    expect(groups[0]!.totalReceivedQty).toBe(30);
    expect(groups[0]!.totalPendingQty).toBe(120);

    expect(groups[1]!.poId).toBe(102);
    expect(groups[1]!.itemCount).toBe(1);
    expect(groups[1]!.totalOrderedQty).toBe(200);
    expect(groups[1]!.totalPendingQty).toBe(200);
  });
});

describe('multiple item selection lifecycle across search terms', () => {
  interface RichPickRow extends GrnPickRow {
    item_code: string;
    item_description: string;
  }

  const catalog: RichPickRow[] = [
    { po_line_id: 101, po_id: 1, supplier_id: 10, supplier_name: 'Supplier Alpha', is_receivable: true, item_code: 'ITEM-A', item_description: 'Alpha Widget' },
    { po_line_id: 102, po_id: 1, supplier_id: 10, supplier_name: 'Supplier Alpha', is_receivable: true, item_code: 'ITEM-B', item_description: 'Beta Bolt' },
    { po_line_id: 103, po_id: 2, supplier_id: 10, supplier_name: 'Supplier Alpha', is_receivable: true, item_code: 'ITEM-C', item_description: 'Gamma Gear' },
    // Duplicate item code on a second PO line
    { po_line_id: 104, po_id: 2, supplier_id: 10, supplier_name: 'Supplier Alpha', is_receivable: true, item_code: 'ITEM-A', item_description: 'Alpha Widget (Repeat Line)' },
  ];

  it('select A, search B, select B, search C, select C, clear search -> all remain selected', () => {
    let picked = new Map<number, RichPickRow>();

    // 1. Search "ITEM-A", find line 101, select it
    const searchA = catalog.filter((r) => r.item_code.includes('ITEM-A'));
    expect(searchA).toHaveLength(2); // line 101 and 104
    picked = toggleOne(picked, searchA[0]!, (r) => r.po_line_id);
    expect(picked.has(101)).toBe(true);
    expect(picked.size).toBe(1);

    // 2. Change search to "ITEM-B", find line 102, select it
    const searchB = catalog.filter((r) => r.item_code.includes('ITEM-B'));
    expect(searchB).toHaveLength(1);
    picked = toggleOne(picked, searchB[0]!, (r) => r.po_line_id);
    expect(picked.has(101)).toBe(true);
    expect(picked.has(102)).toBe(true);
    expect(picked.size).toBe(2);

    // 3. Change search to "ITEM-C", find line 103, select it
    const searchC = catalog.filter((r) => r.item_code.includes('ITEM-C'));
    expect(searchC).toHaveLength(1);
    picked = toggleOne(picked, searchC[0]!, (r) => r.po_line_id);
    expect(picked.has(101)).toBe(true);
    expect(picked.has(102)).toBe(true);
    expect(picked.has(103)).toBe(true);
    expect(picked.size).toBe(3);

    // 4. Clear search (all items visible)
    expect(catalog.every((r) => (picked.has(r.po_line_id) ? [101, 102, 103].includes(r.po_line_id) : true))).toBe(true);
    expect([...picked.keys()]).toEqual([101, 102, 103]);

    // 5. Deselect B (line 102) -> A and C remain selected
    picked = toggleOne(picked, searchB[0]!, (r) => r.po_line_id);
    expect(picked.has(102)).toBe(false);
    expect(picked.has(101)).toBe(true);
    expect(picked.has(103)).toBe(true);
    expect(picked.size).toBe(2);

    // 6. Duplicate item codes on different PO lines are distinct
    // Ticking line 104 (second ITEM-A) does not affect line 101
    picked = toggleOne(picked, catalog.find((r) => r.po_line_id === 104)!, (r) => r.po_line_id);
    expect(picked.has(101)).toBe(true);
    expect(picked.has(104)).toBe(true);
    expect(picked.size).toBe(3);
  });
});
