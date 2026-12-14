/**
 * ERP -> "P.O Data" register write-back (migration 145, owner addendum 2026-12-04 item 1): the pure
 * planner against a fake tab, and a full pass through a fake Sheets client (write, read back, verify).
 */
import { describe, it, expect } from 'vitest';
import { planPoData, shiftFormula, updateRanges, rowKey, type Cell, type ErpPoDataRow } from '../modules/po-data-writeback/plan.js';

const HEAD = ['', 'Sr. No.', 'Indent No.', 'Indent Date', 'Item Code', 'Item Description', 'Indent Qty', 'Supplier Name', 'PO Date', 'PO No.',
  'GRN Date', 'GRN No.', 'Invoice Date', 'Invoice No.', 'Rec. Qty', 'PO Qty', 'UOM', 'Rate', 'Bill Amt.', 'GST', 'Total', 'Lead Time',
  'Credit Terms (IN NO OF DAYS)', 'Due Date', 'Payment Date', 'Payment Status', 'Days Early / Delay', 'Performance', 'Short Qty.',
  'Group', 'Department', 'L.R No.', 'Amount', 'Weight', 'Lead time', 'LEAD TIME', '', 'Month'];
const C = Object.fromEntries(HEAD.map((h, i) => [h, i]).filter(([h]) => h)) as Record<string, number>;
const S = (iso: string) => (Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.UTC(1899, 11, 30)) / 86400000;

function sheetRow(sr: number, v: Partial<Record<string, Cell>>): Cell[] {
  const row: Cell[] = new Array(HEAD.length).fill('');
  row[C['Sr. No.']!] = sr;
  for (const [k, x] of Object.entries(v)) row[C[k]!] = x as Cell;
  return row;
}
function erp(v: Partial<ErpPoDataRow>): ErpPoDataRow {
  return {
    grnNo: 'ZG/RM/0001', grnDate: '2026-04-03', invoiceNo: 'INV-1', invoiceDate: '2026-04-02', supplierId: 1, supplierName: 'ACME PVT LTD',
    lineNo: 1, itemCode: 'RM001', itemDescription: 'Copper Rod', recQty: 10, uom: 'KG', poNo: 'Z/RM/00001', poDate: '2026-03-20',
    poQty: 10, rate: 100, gstPct: 18, indentNos: 'ZI/RM/0001', indentDate: '2026-03-15', indentQty: 10, ...v,
  };
}
/** A tab: header, the given rows, then a 60-row gap and an unrelated block that must never be touched. */
function tab(rows: Cell[][]): { values: Cell[][]; formulas: Cell[][] } {
  const values: Cell[][] = [HEAD.slice(), ...rows];
  for (let i = 0; i < 60; i++) values.push([]);
  values.push(['', 'BLOCK', 'x']);
  const formulas = values.map((r, i) => r.map((c, j) => (i >= 1 && i <= rows.length && j === C['Bill Amt.'] ? `=O${i + 1}*R${i + 1}` : c)));
  return { values, formulas };
}
const full = (sr: number, o: Partial<Record<string, Cell>> = {}) => sheetRow(sr, {
  'Indent No.': 'ZI/RM/0001', 'Indent Date': S('2026-03-15'), 'Item Code': 'RM001', 'Item Description': 'Copper Rod', 'Indent Qty': 10,
  'Supplier Name': 'Acme Pvt. Ltd.', 'PO Date': S('2026-03-20'), 'PO No.': 'Z/RM/00001', 'GRN Date': S('2026-04-03'), 'GRN No.': 'ZG/RM/0001',
  'Invoice Date': S('2026-04-02'), 'Invoice No.': 'INV-1', 'Rec. Qty': 10, 'PO Qty': 10, UOM: 'Kgs', Rate: 100, GST: 0.18,
  Group: 'Raw Material', Department: 'Production', ...o,
});

describe('P.O Data planner', () => {
  it('a row that already agrees needs nothing; the register end and the block below are found', () => {
    const t = tab([full(1)]);
    const p = planPoData(t.values, t.formulas, [erp({})]);
    expect(p.headerProblems).toEqual([]);
    expect(p).toMatchObject({ lastRow: 2, matched: 1, appends: [], sheetOnly: 0 });
    expect(p.updates).toEqual([]);
    expect(p.nextBlockRow).toBe(63);
  });

  it('fills blank cells in place, never overwrites a value the sheet holds (reported as a conflict)', () => {
    const t = tab([full(1, { 'Invoice No.': '', 'Invoice Date': '', Rate: 95, 'PO Qty': '' })]);
    const p = planPoData(t.values, t.formulas, [erp({})]);
    expect(p.updates.map((u) => [u.header, u.value])).toEqual(expect.arrayContaining([
      ['Invoice No.', 'INV-1'], ['Invoice Date', '02-Apr-2026'], ['PO Qty', 10],
    ]));
    expect(p.updates.find((u) => u.header === 'Rate')).toBeUndefined();
    expect(p.conflicts).toEqual([{ row: 2, header: 'Rate', sheet: 95, erp: 100 }]);
  });

  it('a zero rate or GST from the ERP is "not known": it never fills nor conflicts', () => {
    const t = tab([full(1, { Rate: '', GST: '' })]);
    const p = planPoData(t.values, t.formulas, [erp({ rate: 0, gstPct: 0 })]);
    expect(p.updates).toEqual([]);
    expect(p.conflicts).toEqual([]);
  });

  it('never writes into a formula cell', () => {
    const t = tab([full(1, { 'Rec. Qty': '' })]);
    t.formulas[1]![C['Rec. Qty']!] = '=P2';
    const p = planPoData(t.values, t.formulas, [erp({})]);
    expect(p.updates.find((u) => u.header === 'Rec. Qty')).toBeUndefined();
  });

  it('partial and multiple GRNs: each GRN line is its own row, the missing one is appended once', () => {
    const t = tab([full(1, { 'Rec. Qty': 4 })]);
    const lines = [erp({ recQty: 4 }), erp({ grnNo: 'ZG/RM/0002', grnDate: '2026-04-10', recQty: 6, invoiceNo: 'INV-2' })];
    const p = planPoData(t.values, t.formulas, lines);
    expect(p.matched).toBe(1);
    expect(p.appends).toHaveLength(1);
    expect(p.appendAt).toBe(3);
    const row = p.appends[0]!;
    const at = (h: string) => row[C[h]! - 1];
    expect(at('Sr. No.')).toBe(2);
    expect(at('GRN No.')).toBe('ZG/RM/0002');
    expect(at('Rec. Qty')).toBe(6);
    expect(at('GRN Date')).toBe('10-Apr-2026');
    expect(at('GST')).toBe('18%');
    expect(at('Supplier Name')).toBe('Acme Pvt. Ltd.'); // the sheet's own spelling of that supplier
    expect(at('UOM')).toBe('Kgs'); // the sheet's own spelling of that unit
    expect(at('Group')).toBe('Raw Material');
    expect(at('Bill Amt.')).toBe('=O3*R3'); // formula copied from the row above, shifted
    expect(at('Lead Time')).toBe('');
  });

  it('after the writes are applied, a second plan has nothing left to do (no duplicates)', () => {
    const t = tab([full(1, { 'Invoice No.': '' })]);
    const lines = [erp({}), erp({ grnNo: 'ZG/RM/0002', recQty: 6 })];
    const p = planPoData(t.values, t.formulas, lines);
    // Apply as Sheets would (USER_ENTERED): dates -> serials, "18%" -> 0.18, apostrophe -> text.
    const apply = (v: Cell): Cell => {
      const s = String(v ?? '');
      const d = /^(\d{2})-(\w{3})-(\d{4})$/.exec(s);
      if (d) return S(new Date(`${d[2]} ${d[1]} ${d[3]} UTC`).toISOString().slice(0, 10));
      if (/%$/.test(s)) return Number(s.slice(0, -1)) / 100;
      if (s.startsWith("'")) return s.slice(1);
      return v;
    };
    for (const u of p.updates) { t.values[u.row - 1]![u.col] = apply(u.value); t.formulas[u.row - 1]![u.col] = u.value; }
    p.appends.forEach((row, i) => {
      const r = p.appendAt + i;
      t.values[r - 1] = ['', ...row.map((v) => (String(v).startsWith('=') ? 60 : apply(v)))];
      t.formulas[r - 1] = ['', ...row];
    });
    const again = planPoData(t.values, t.formulas, lines);
    expect(again.updates).toEqual([]);
    expect(again.appends).toEqual([]);
    expect(again.matched).toBe(2);
  });

  it('rows the ERP does not hold, and repeated rows, are left untouched', () => {
    const manual = sheetRow(2, { 'Item Code': 'X9', 'Item Description': 'Manual entry', 'GRN No.': 'OLD/1', 'Rec. Qty': 3 });
    const t = tab([full(1), manual, full(3)]);
    const p = planPoData(t.values, t.formulas, [erp({})]);
    expect(p.sheetOnly).toBe(1);
    expect(p.sheetDuplicates).toBe(1);
    expect(p.updates.filter((u) => u.row !== 2)).toEqual([]);
  });

  it('the same item twice in one GRN pairs by quantity, not by order', () => {
    const t = tab([full(1, { 'Rec. Qty': 7, 'Invoice No.': '' }), full(2, { 'Rec. Qty': 3, 'Invoice No.': '' })]);
    const p = planPoData(t.values, t.formulas, [erp({ recQty: 3, lineNo: 1, invoiceNo: 'A' }), erp({ recQty: 7, lineNo: 2, invoiceNo: 'A' })]);
    expect(p.conflicts).toEqual([]);
    expect(p.updates.filter((u) => u.header === 'Invoice No.').map((u) => u.row).sort()).toEqual([2, 3]);
  });

  it('a direct GRN (no PO, no indent) is marked Direct; an item without a code is keyed by its description', () => {
    const t = tab([full(1)]);
    const p = planPoData(t.values, t.formulas, [erp({}), erp({ grnNo: 'ZG/SS/0009', poNo: null, poDate: null, poQty: null, indentNos: null, indentDate: null, indentQty: null, itemCode: '', itemDescription: 'Loose Bolts', gstPct: 0 })]);
    const row = p.appends[0]!;
    expect(row[C['Indent No.']! - 1]).toBe('Direct');
    expect(row[C['PO No.']! - 1]).toBe('');
    expect(row[C['GST']! - 1]).toBe('');
    expect(p.appendKeys[0]).toBe(rowKey('ZG/SS/0009', '', 'Loose Bolts'));
  });

  it('refuses a tab whose headers moved', () => {
    const t = tab([full(1)]);
    t.values[0]![C['GRN No.']!] = 'GRN';
    expect(planPoData(t.values, t.formulas, [erp({})]).headerProblems.join(' ')).toMatch(/GRN No\./);
  });

  it('matches case-insensitive "Supplier name" header, ignores trailing Sr. No.-only rows, and zeros unpaid cancelled GRNs', () => {
    const rows = [
      full(1, { 'GRN No.': 'ZG/RM/0001' }),
      sheetRow(2, {}),
      sheetRow(3, {}),
    ];
    const t = tab(rows);
    // Live sheet uses lowercase "Supplier name" and pre-filled '=B...+1' formulas in Sr. No.
    t.values[0]![C['Supplier Name']!] = 'Supplier name';
    t.formulas[2]![C['Sr. No.']!] = '=B2+1';
    t.formulas[3]![C['Sr. No.']!] = '=B3+1';

    const cancelledKey = rowKey('ZG/RM/0001', 'RM001', 'Copper Rod');
    const p = planPoData(t.values, t.formulas, [erp({ grnNo: 'ZG/RM/0002', itemCode: 'RM001', recQty: 5 })], {
      cancelledKeys: new Set([cancelledKey]),
    });
    expect(p.headerProblems).toEqual([]);
    expect(p.lastRow).toBe(2);
    expect(p.appendAt).toBe(3);
    expect(p.updates).toEqual([{ row: 2, col: C['Rec. Qty']!, value: 0, header: 'Rec. Qty' }]);
    expect(p.appends).toHaveLength(1);
  });

  it('formula shifting and ranges', () => {
    expect(shiftFormula('=IF(O5>0,O5*R5,"")+$B$5+SUM(A1:A5)', 5, 9)).toBe('=IF(O9>0,O9*R9,"")+$B$5+SUM(A1:A9)');
    expect(updateRanges('P.O Data', [{ row: 4, col: 2, value: 'a', header: '' }, { row: 5, col: 2, value: 'b', header: '' }, { row: 9, col: 2, value: 'c', header: '' }]))
      .toEqual([{ range: "'P.O Data'!C4:C5", values: [['a'], ['b']] }, { range: "'P.O Data'!C9:C9", values: [['c']] }]);
  });
});
