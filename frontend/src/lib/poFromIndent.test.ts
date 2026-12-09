import { describe, it, expect } from 'vitest';
import {
  splitBySupplier, heldSupplier, otherSupplierReason, keepOnlySupplier, supplierCheck,
  sourceModeLabel, poFormStep, waitingAfter, OTHER_SUPPLIER, type SupplierNamedLine,
  splitByIndentType, heldIndentType, otherIndentTypeReason, keepOnlyIndentType, OTHER_INDENT_TYPE, seriesOfIndentLine, type TypedIndentLine,
} from './poFromIndent';
import { groupRows, selectAll, skippedText, toggleGroup, selectionText } from './pickSelection';

interface Line extends SupplierNamedLine { indent_line_id: number }
const idOf = (l: Line) => l.indent_line_id;
const line = (id: number, indent: number, supplier: number | null): Line => ({
  indent_line_id: id, indent_id: indent, indent_no: `IND-${indent}`,
  suggested_supplier_id: supplier, suggested_supplier_name: supplier == null ? null : `Supplier ${String.fromCharCode(64 + supplier)}`,
});
// Indent 1 and 2 name supplier A, indent 3 names B, indent 4 names none.
const rows: Line[] = [line(11, 1, 1), line(12, 1, 1), line(21, 2, 1), line(31, 3, 2), line(41, 4, null)];
const pick = (...ids: number[]) => new Map(rows.filter((r) => ids.includes(r.indent_line_id)).map((r) => [r.indent_line_id, r]));

// W1 (2026-10-18), the owner's rule B: one purchase order is for one supplier.
describe('one supplier per purchase order', () => {
  it('splits ticked lines by the supplier their indent names, and counts those naming none', () => {
    const s = splitBySupplier(pick(11, 21, 31, 41).values());
    expect(s.named).toEqual([
      { supplierId: 1, supplierName: 'Supplier A', lineCount: 2, indentNos: ['IND-1', 'IND-2'] },
      { supplierId: 2, supplierName: 'Supplier B', lineCount: 1, indentNos: ['IND-3'] },
    ]);
    expect([s.unnamedLines, s.unnamedIndentNos]).toEqual([1, ['IND-4']]);
  });

  it('holds the PO to the supplier the first named line names; lines naming none hold nothing', () => {
    expect(heldSupplier(pick())).toBeNull();
    expect(heldSupplier(pick(41))).toBeNull();
    expect(heldSupplier(pick(41, 31))).toEqual({ id: 2, name: 'Supplier B' });
  });

  it('greys out another supplier\'s lines once one is held, never the held one\'s, the unnamed or a ticked line', () => {
    const picked = pick(11);
    expect(otherSupplierReason(rows[3]!, picked, idOf)).toBe(`${OTHER_SUPPLIER}: Supplier B`);
    expect(otherSupplierReason(rows[2]!, picked, idOf)).toBeNull(); // same supplier, another indent
    expect(otherSupplierReason(rows[4]!, picked, idOf)).toBeNull(); // names no supplier
    expect(otherSupplierReason(rows[3]!, pick(41), idOf)).toBeNull(); // nothing held yet
    expect(otherSupplierReason(rows[3]!, pick(11, 31), idOf)).toBeNull(); // already ticked: can be unticked
  });

  it('Select All over every listed indent skips the other supplier, keeps the unnamed, and says why', () => {
    const r = selectAll(new Map<number, Line>(), groupRows(rows, (l) => l.indent_id), idOf, (row, soFar) => otherSupplierReason(row, soFar, idOf));
    expect([...r.picked.keys()]).toEqual([11, 12, 21, 41]);
    expect(r.added).toBe(4);
    expect(skippedText(r.skipped)).toBe('1 item was not selected: Another supplier: Supplier B (1).');
    expect(selectionText(r.picked, (l) => l.indent_id, 'Indent')).toBe('3 Indents selected, 4 items selected');
  });

  it('ticking a whole indent of another supplier takes none of its lines', () => {
    const indent3 = rows.filter((r) => r.indent_id === 3);
    const picked = pick(11);
    const next = toggleGroup(picked, indent3, idOf, (row) => otherSupplierReason(row, picked, idOf) === null);
    expect([...next.keys()]).toEqual([11]);
  });

  it('"Keep only" one supplier\'s items keeps its lines and the unnamed ones', () => {
    expect([...keepOnlySupplier(pick(11, 21, 31, 41), 1).keys()]).toEqual([11, 21, 41]);
    expect([...keepOnlySupplier(pick(11, 21, 31, 41), 2).keys()]).toEqual([31, 41]);
  });
});

describe('what the PO screen says about its supplier', () => {
  const only = (ids: number[]) => splitBySupplier(pick(...ids).values());

  it('says the indents name no supplier, and asks for one', () => {
    expect(supplierCheck(only([41]), { id: null })).toEqual({ tone: 'info', text: 'These indents do not name a supplier. Choose the supplier for this purchase order.' });
  });

  it('names the indents\' supplier, agrees when the PO is for it, and warns plainly when it is not', () => {
    expect(supplierCheck(only([11, 21]), { id: null })!.text).toBe('The indents name Supplier A as the supplier.');
    expect(supplierCheck(only([11]), { id: 1, name: 'Supplier A' })).toEqual({ tone: 'success', text: 'The indent names Supplier A: this purchase order is for the same supplier.' });
    const differs = supplierCheck(only([11]), { id: 9, name: 'Supplier Z' })!;
    expect(differs.tone).toBe('warning');
    expect(differs.text).toBe('The indent names Supplier A, but this purchase order is for Supplier Z. That is allowed. Check that it is right before you save.');
  });

  it('adds the items whose indents name no supplier', () => {
    expect(supplierCheck(only([11, 41]), { id: 1, name: 'Supplier A' })!.text)
      .toBe('The indent names Supplier A: this purchase order is for the same supplier. 1 item comes from an indent that names no supplier: it will be ordered from the supplier of this purchase order.');
    expect(supplierCheck(splitBySupplier(pick(41).values()), { id: 1, name: 'Supplier A' }))
      .toEqual({ tone: 'info', text: 'These indents do not name a supplier, so the items are ordered from the supplier you chose: Supplier A.' });
  });

  it('refuses two named suppliers in words, with the next action', () => {
    const c = supplierCheck(only([11, 31]), { id: 1, name: 'Supplier A' })!;
    expect(c.tone).toBe('danger');
    expect(c.text).toBe('These items are for 2 different suppliers (Supplier A, Supplier B). One purchase order can have only one supplier. Keep one supplier\'s items, and make a separate purchase order for the others.');
  });

  it('has nothing to say about a Direct PO', () => {
    expect(supplierCheck(splitBySupplier([]), { id: 3 })).toBeNull();
  });
});

describe('the words and steps of the PO screens', () => {
  it('names where an order came from', () => {
    expect(sourceModeLabel('DIRECT')).toBe('Direct PO');
    expect(sourceModeLabel('INDENT')).toBe('From Indent');
    expect(sourceModeLabel(null)).toBe('Direct PO');
  });

  it("puts each part of the screen on the owner's four steps", () => {
    expect(poFormStep({ mode: 'indent', selecting: true, reviewing: false, hasItems: false })).toBe(0);
    expect(poFormStep({ mode: 'indent', selecting: false, reviewing: false, hasItems: true })).toBe(1);
    expect(poFormStep({ mode: 'indent', selecting: false, reviewing: true, hasItems: true })).toBe(2);
    expect(poFormStep({ mode: 'direct', selecting: false, reviewing: false, hasItems: false })).toBe(0);
    expect(poFormStep({ mode: 'direct', selecting: false, reviewing: false, hasItems: true })).toBe(1);
    expect(poFormStep({ mode: 'direct', selecting: false, reviewing: true, hasItems: true })).toBe(2);
  });

  it('says what stays waiting on the indents after a part order, never below 0', () => {
    expect(waitingAfter('6', '4')).toBe(2);
    expect(waitingAfter('0.3', '0.1')).toBe(0.2);
    expect(waitingAfter(6, 6)).toBe(0);
    expect(waitingAfter(6, 9)).toBe(0);
  });
});

// Owner, 2026-12-01 evening + directive 2-Dec-2026: a PO is numbered in its indents' series (the
// indent NUMBER's, else the Indent Type's), so one PO has one series; one series with two legacy types may share a PO.
describe('one Indent Type series per purchase order', () => {
  interface TLine extends TypedIndentLine { indent_line_id: number }
  const tline = (id: number, indentNo: string, typeId: number | null, typeName: string | null): TLine => ({
    indent_line_id: id, indent_no: indentNo, indent_type_id: typeId, indent_type_name: typeName,
  });
  // Indents 1 and 2 are of the RM series (one Raw Material, one a legacy Consumable type), indent 3 of
  // the TM series, indent 4 (ZI/AI/, legacy type) of no series.
  const trows: TLine[] = [
    tline(11, 'ZI/RM/0001', 1, 'Raw Material Purchase Indent'),
    tline(21, 'ZI/RM/0002', 5, 'Consumable'),
    tline(31, 'ZI/TM/0003', 2, 'Trading Material Purchase Indent'),
    tline(41, 'ZI/AI/00004', 6, 'Non Consumable'),
  ];
  const tid = (l: TLine) => l.indent_line_id;
  const tpick = (...ids: number[]) => new Map(trows.filter((r) => ids.includes(r.indent_line_id)).map((r) => [r.indent_line_id, r]));

  it("reads a line's series from its indent number, else its Indent Type", () => {
    expect(seriesOfIndentLine(trows[1]!)).toBe('RM');
    expect(seriesOfIndentLine(trows[3]!)).toBeNull();
    expect(seriesOfIndentLine(tline(51, 'ZI/AI/00005', 7, 'Packing Material Purchase Indent'))).toBe('PM');
    expect(seriesOfIndentLine(tline(61, 'ZI/TD/0001', 8, 'Tools & Dies Purchase Indent'))).toBe('TD');
  });

  it("falls back to the item's Item Master column-L type for a ZI/AI/ indent of a legacy type, as the server does", () => {
    const ai = { ...tline(71, 'ZI/AI/00007', 6, 'Non Consumable'), item_indent_type_name: 'Chemical Material Purchase Indent' };
    expect(seriesOfIndentLine(ai)).toBe('CM');
    // The number and the indent's own type still come first.
    expect(seriesOfIndentLine({ ...trows[1]!, item_indent_type_name: 'Chemical Material Purchase Indent' })).toBe('RM');
    // So it cannot be ticked together with an RM indent.
    const picked = new Map([[11, trows[0]!]]);
    expect(otherIndentTypeReason(ai, picked, tid)).toContain('CM series');
  });

  it("splits lines by their indent's series and counts the lines of no series", () => {
    expect(splitByIndentType(trows)).toEqual({
      types: [
        { series: 'RM', indentTypeName: 'RM series (Raw Material Purchase Indent / Consumable)', lineCount: 2, indentNos: ['ZI/RM/0001', 'ZI/RM/0002'] },
        { series: 'TM', indentTypeName: 'TM series (Trading Material Purchase Indent)', lineCount: 1, indentNos: ['ZI/TM/0003'] },
      ],
      untypedLines: 1,
    });
  });

  it('greys out lines of another series once one is held, never the same series (other legacy type), no-series or ticked lines', () => {
    expect(heldIndentType(tpick(41))).toBeNull();
    const picked = tpick(11);
    expect(heldIndentType(picked)).toEqual({ series: 'RM', name: 'RM series (Raw Material Purchase Indent)' });
    expect(otherIndentTypeReason(trows[2]!, picked, tid)).toBe(`${OTHER_INDENT_TYPE}: TM series (Trading Material Purchase Indent)`);
    expect(otherIndentTypeReason(trows[1]!, picked, tid)).toBeNull();
    expect(otherIndentTypeReason(trows[3]!, picked, tid)).toBeNull();
    expect(otherIndentTypeReason(trows[2]!, tpick(31), tid)).toBeNull();
  });

  it('Select All skips the other series and says why; "Keep only" keeps one series and the no-series lines', () => {
    const groups = groupRows(trows, (l) => l.indent_line_id);
    const r = selectAll(tpick(11), groups, tid, (row, soFar) => otherIndentTypeReason(row, soFar, tid));
    expect([...r.picked.keys()].sort()).toEqual([11, 21, 41]);
    expect(skippedText(r.skipped)).toContain('TM series');
    expect([...keepOnlyIndentType(tpick(11, 31, 41), 'TM').keys()].sort()).toEqual([31, 41]);
  });
});
