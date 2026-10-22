import { describe, it, expect } from 'vitest';
import { toggleOne, clearSelection } from '../../lib/pickSelection';
import type { PoItemRow } from './GrnForm';

function makePoRow(poLineId: number, poId: number, itemCode: string, pendingQty: string): PoItemRow {
  return {
    po_line_id: poLineId,
    po_id: poId,
    po_no: `PO-${poId}`,
    po_date: '2026-10-01',
    supplier_id: 10,
    supplier_name: 'TEST SUPPLIER',
    po_type_id: 1,
    po_type_name: 'Regular',
    item_id: 100 + poLineId,
    item_code: itemCode,
    item_description: `Desc for ${itemCode}`,
    item_specification: '',
    uom_id: 1,
    uom_code: 'NOS',
    po_qty: '100.0000',
    received_qty: '0.0000',
    pending_grn_qty: pendingQty,
    rate: '50.0000',
    final_rate: '50.0000',
    amount: '5000.0000',
    line_status: 'NOT_RECEIVED',
    is_receivable: true,
    indent_no: 'IND-01',
  };
}

describe('Feature B: GRN Multi-Search Item Selection Preservation', () => {
  const row1 = makePoRow(101, 1, 'MC0160', '20.0000');
  const row2 = makePoRow(102, 1, 'CHM066', '50.0000');
  const row3 = makePoRow(103, 2, 'PKG001', '10.0000');

  const poLineIdOf = (r: PoItemRow) => r.po_line_id;

  it('preserves selections across search filter changes (MC0160 -> CHM066 -> third item -> clear search)', () => {
    let picked = new Map<number, PoItemRow>();

    // Step 1: User searches "MC0160", sees row1, selects it
    picked = toggleOne(picked, row1, poLineIdOf);
    expect(picked.has(101)).toBe(true);
    expect(picked.size).toBe(1);

    // Step 2: User changes search to "CHM066".
    // Search query re-fetches with term "CHM066", but picked state remains untouched.
    // User sees row2, selects it
    picked = toggleOne(picked, row2, poLineIdOf);
    expect(picked.has(101)).toBe(true);
    expect(picked.has(102)).toBe(true);
    expect(picked.size).toBe(2);

    // Step 3: User searches a third item "PKG001", selects it
    picked = toggleOne(picked, row3, poLineIdOf);
    expect(picked.has(101)).toBe(true);
    expect(picked.has(102)).toBe(true);
    expect(picked.has(103)).toBe(true);
    expect(picked.size).toBe(3);

    // Step 4: User clears search. All items exist in full list and all three remain selected!
    expect([...picked.keys()]).toEqual([101, 102, 103]);

    // Step 5: Convert selections to payload lines (continueWithPicks logic)
    const payloadLines = [...picked.values()].map((r) => ({
      poLineId: r.po_line_id,
      itemCode: r.item_code,
      grnQty: r.pending_grn_qty,
    }));

    expect(payloadLines).toHaveLength(3);
    expect(payloadLines.map((l) => l.itemCode)).toEqual(['MC0160', 'CHM066', 'PKG001']);
    // Verify each line is included exactly once
    const uniqueIds = new Set(payloadLines.map((l) => l.poLineId));
    expect(uniqueIds.size).toBe(3);
  });

  it('allows explicit deselect-one without clearing other search selections', () => {
    let picked = new Map<number, PoItemRow>([
      [101, row1],
      [102, row2],
      [103, row3],
    ]);

    // Explicitly deselect row2 (e.g. from review strip or table)
    picked = toggleOne(picked, row2, poLineIdOf);
    expect(picked.has(101)).toBe(true);
    expect(picked.has(102)).toBe(false);
    expect(picked.has(103)).toBe(true);
    expect(picked.size).toBe(2);
  });

  it('allows clear-all-selection explicitly', () => {
    let picked = new Map<number, PoItemRow>([
      [101, row1],
      [102, row2],
    ]);
    picked = clearSelection();
    expect(picked.size).toBe(0);
  });
});
