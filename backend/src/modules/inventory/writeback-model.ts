/**
 * Where an ERP stock movement is written in the five inventory workbooks, and exactly which cells:
 * the pure half of the inventory sheet write-back (migration 080; no database, no network).
 *
 * Owner rule (2-Dec-2026): "whatever is issued or whatever GRN is made, its live stock must be
 * updated in all Google Sheets". The workbooks compute live stock with their own formulas over their
 * register tabs, so the ERP appends ONE ROW per movement line to the register the formula sums.
 * Only the TYPED columns listed below are written (read from the live workbooks and the owner's test
 * copies, 1/2-Dec-2026). A column is never inferred from a blank cell: the ARRAYFORMULA columns that
 * spill down a register (General Issue Register I, RM Outward H/O/Q, Trading F/G/H) read as blank,
 * and a value typed into one breaks the whole column (#REF!). Per-row formulas (Month, Sr no,
 * Item Name lookups) are never written; the Month column is written as text ("Dec-26") only where
 * the target row has no formula, because the live-stock SUMIFS match the month as text.
 */
import type { InventoryCategory } from '../../domain/inventory.js';
import { INVENTORY_SHEETS, ADJUSTMENT_TAB, colIndex, colLetter, text as cellText, type Cell } from './sheet-model.js';
import { text as textCell, num, date as dateCell, matches, type SheetCell } from '../sheet-writeback/cells.js';

export type MovementType =
  | 'REQ_ISSUE' | 'REQ_ISSUE_REVERSAL' | 'DIRECT_ISSUE' | 'DIRECT_ISSUE_REVERSAL'
  | 'STOCK_ADJUSTMENT' | 'STOCK_ADJUSTMENT_REVERSAL' | 'GRN_RECEIPT' | 'GRN_REVERSAL' | 'GRN_CORRECTION'
  | 'INVENTORY_MOVEMENT' | 'INVENTORY_REVERSAL';

/** Issues leave the store through the outward register; GRN receipts come in through the inward one. */
const OUTWARD: ReadonlySet<MovementType> = new Set(['REQ_ISSUE', 'DIRECT_ISSUE']);
const INWARD: ReadonlySet<MovementType> = new Set(['GRN_RECEIPT']);
/** Everything else (reversals, counts, corrections, inventory-screen movements) is a signed 'Stock Adjustment' row. */
export const REVERSAL_TYPES: ReadonlySet<MovementType> = new Set([
  'REQ_ISSUE_REVERSAL', 'DIRECT_ISSUE_REVERSAL', 'STOCK_ADJUSTMENT_REVERSAL', 'GRN_REVERSAL', 'GRN_CORRECTION', 'INVENTORY_REVERSAL',
]);

/** What a register cell says. */
export type Field =
  | 'marker' | 'date' | 'issueType' | 'lineNo' | 'code' | 'description' | 'fromLocation' | 'toLocation'
  | 'qty' | 'verifiedQty' | 'unit' | 'rate' | 'amount' | 'reference' | 'findings' | 'liveBefore' | 'actual'
  | 'approval' | 'reason';

export interface RegisterSpec {
  tab: string;
  /** Sheet row of the first data row. */
  firstRow: number;
  /** OUT: the quantity is taken out; IN: added; SIGNED: 'Stock Adjustment', the quantity carries its sign. */
  kind: 'OUT' | 'IN' | 'SIGNED';
  /** The typed columns the ERP writes (column letters). `marker` is an existing text column. */
  columns: Partial<Record<Field, string>> & { marker: string; code: string; qty: string; date: string };
  /** The Month column the live formula filters on (written as text only where the row has no formula). */
  monthCol?: string;
  /** Other columns people type: a row with any of them filled is in use. */
  otherTypedCols?: readonly string[];
  /** Last row the live-stock formula counts (its SUMIFS range stops there). */
  maxRow?: number;
  /** Last column of a row read back. */
  lastCol: string;
}

/** A register the ERP must not write, and why (the movement waits for a person). */
export interface NotWritable {
  tab: string; notWritable: string;
  /** p7/inv: the tab mirrors the store GRN master (General 'GRN Register', RM 'GRN Inward'): an ERP GRN reaches it
   *  through the Store GRN writer (fms-writeback), COVERED_BY_STORE_GRN while inventory_sheet_writeback.store_grn_covers is on. */
  storeGrnMirror?: true;
}

export interface CategoryWriteModel {
  category: InventoryCategory;
  /** Issues. */
  outward: RegisterSpec;
  /** Receipts of GRNs created in the ERP. */
  inward: RegisterSpec | NotWritable;
  /** Reversals, physical counts, corrections and inventory-screen movements. */
  adjustment: RegisterSpec;
  /** The live-stock cell checked before and after a write: tab, code column, live column. */
  stock: { tab: string; codeCol: string; liveCol: string };
}

/** 'Stock Adjustment' (same layout in all five workbooks, counted with no month filter). E (Item Name) is a lookup formula. */
function adjustmentSpec(maxRow?: number): RegisterSpec {
  const A = ADJUSTMENT_TAB;
  return {
    tab: A.tab, firstRow: A.firstRow, kind: 'SIGNED',
    columns: {
      date: colLetter(A.dateCol), findings: colLetter(A.findingsCol), code: colLetter(A.codeCol),
      liveBefore: colLetter(A.liveCol), actual: colLetter(A.actualCol), qty: colLetter(A.qtyCol),
      approval: colLetter(A.approvalCol), reason: colLetter(A.reasonCol), marker: colLetter(A.remarksCol),
    },
    maxRow, lastCol: 'K',
  };
}

function stockCell(category: InventoryCategory): CategoryWriteModel['stock'] {
  const s = INVENTORY_SHEETS[category].stock;
  return { tab: s.tab, codeCol: colLetter(s.codeCol), liveCol: colLetter(s.qtyCol) };
}

const STORE_GRN = 'array formulas over the store GRN master spreadsheet: a GRN reaches it when the store enters it there';

export const WRITE_MODEL: Record<InventoryCategory, CategoryWriteModel> = {
  GENERAL: {
    category: 'GENERAL',
    // A Sr.no is =A(n-1)+1 on data rows; I Main Group is an ARRAYFORMULA; R Month and S Status are pre-filled formulas.
    outward: {
      tab: 'Issue Register (Store Outward Entry)', firstRow: 7, kind: 'OUT',
      columns: {
        marker: 'B', date: 'D', issueType: 'E', lineNo: 'F', code: 'G', description: 'H', fromLocation: 'J',
        toLocation: 'L', qty: 'N', unit: 'O', rate: 'P', amount: 'Q',
      },
      monthCol: 'R', otherTypedCols: ['T'], lastCol: 'T',
    },
    inward: { tab: 'GRN Register (Store Inward Entry)', notWritable: `The General 'GRN Register' is ${STORE_GRN}.`, storeGrnMirror: true },
    adjustment: adjustmentSpec(),
    stock: stockCell('GENERAL'),
  },
  RM: {
    category: 'RM',
    // B Live Date, C Month, D Week, M, N, P are per-row formulas; H Item Name, O Rate, Q Category are ARRAYFORMULAs.
    outward: {
      tab: 'RM Outward', firstRow: 8, kind: 'OUT',
      columns: { date: 'E', issueType: 'F', code: 'G', qty: 'I', reference: 'J', marker: 'K' },
      monthCol: 'C', otherTypedCols: ['L'], lastCol: 'Q',
    },
    inward: { tab: 'GRN Inward', notWritable: `RM 'GRN Inward' is ${STORE_GRN}.`, storeGrnMirror: true },
    // 'RM Stock Live'!BM sums 'Stock Adjustment'!$H$2:$H$2358.
    adjustment: adjustmentSpec(2358),
    stock: stockCell('RM'),
  },
  TRADING: {
    category: 'TRADING',
    // A Live Date and B Month are pre-filled formulas; F, G, H (name, group, unit) fill automatically.
    // The live formula sums 'Outward Trading '!$I$7:$I$1011 and 'Inward Trading'!$J$8:$J$596.
    outward: {
      tab: 'Outward Trading ', firstRow: 7, kind: 'OUT',
      columns: { date: 'C', issueType: 'D', code: 'E', qty: 'I', marker: 'J' },
      monthCol: 'B', maxRow: 1011, lastCol: 'N',
    },
    // The tab has no document-number column: the marker goes in D (Description).
    inward: {
      tab: 'Inward Trading', firstRow: 8, kind: 'IN',
      columns: { date: 'C', marker: 'D', code: 'E', qty: 'I', verifiedQty: 'J' },
      monthCol: 'B', maxRow: 596, lastCol: 'M',
    },
    adjustment: adjustmentSpec(),
    stock: stockCell('TRADING'),
  },
  FG: {
    category: 'FG',
    // B Month and I..N are per-row formulas (M, N per-row ARRAYFORMULAs).
    outward: {
      tab: 'Outward FG', firstRow: 7, kind: 'OUT',
      columns: { date: 'C', issueType: 'D', code: 'E', qty: 'G', marker: 'H' },
      monthCol: 'B', otherTypedCols: ['A', 'F'], lastCol: 'N',
    },
    inward: { tab: 'Inward FG ', notWritable: "FG 'Inward FG ' takes its item code from a formula over the job card number." },
    adjustment: adjustmentSpec(),
    stock: stockCell('FG'),
  },
  WIP: {
    category: 'WIP',
    // Some WIP live-stock ranges stop at 'Outward WIP' row 9657 and 'Inward WIP' row 3736.
    outward: {
      tab: 'Outward WIP', firstRow: 8, kind: 'OUT',
      columns: { date: 'C', issueType: 'D', code: 'E', qty: 'G', marker: 'H' },
      monthCol: 'B', otherTypedCols: ['A', 'F'], maxRow: 9657, lastCol: 'R',
    },
    inward: {
      tab: 'Inward WIP', firstRow: 8, kind: 'IN',
      columns: { date: 'C', issueType: 'D', marker: 'E', code: 'F', qty: 'H', verifiedQty: 'J' },
      monthCol: 'B', otherTypedCols: ['A', 'G', 'I'], maxRow: 3736, lastCol: 'P',
    },
    adjustment: adjustmentSpec(),
    stock: stockCell('WIP'),
  },
};

export const isWritable = (r: RegisterSpec | NotWritable): r is RegisterSpec => !('notWritable' in r);

/** The register a movement of `type` goes to in `category`'s workbook. */
export function registerFor(category: InventoryCategory, type: MovementType): RegisterSpec | NotWritable {
  const m = WRITE_MODEL[category];
  if (OUTWARD.has(type)) return m.outward;
  if (INWARD.has(type)) return m.inward;
  return m.adjustment;
}

/** Every (tab, column) the ERP may write in a category's workbook: the write allowlist. */
export function writableCells(category: InventoryCategory): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const m = WRITE_MODEL[category];
  for (const r of [m.outward, m.inward, m.adjustment]) {
    if (!isWritable(r)) continue;
    const cols = new Set<string>(Object.values(r.columns));
    if (r.monthCol) cols.add(r.monthCol);
    out.set(r.tab, cols);
  }
  return out;
}

/** The column of `tab` the ERP writes its marker into, or undefined for a tab it never writes. */
export function markerColumn(category: InventoryCategory, tab: string): number | undefined {
  const m = WRITE_MODEL[category];
  for (const r of [m.outward, m.inward, m.adjustment]) if (isWritable(r) && r.tab === tab) return colIndex(r.columns.marker);
  return undefined;
}

/* ── The row ────────────────────────────────────────────────────────────────── */

/** What the outbox knows of a movement, as the row is built from it. */
export interface MovementRow {
  type: MovementType;
  marker: string;
  itemCode: string;
  signedQty: number;
  docNo: string;
  lineRef: string;
  /** YYYY-MM-DD */
  docDate: string;
  details: {
    /** The line's position in its document (S.No). */
    lineNo?: number;
    issueType?: string;
    description?: string;
    unit?: string;
    rate?: number;
    fromLocation?: string;
    toLocation?: string;
    reference?: string;
    findings?: string;
    reason?: string;
    liveBefore?: number;
    actual?: number;
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-02" -> "Dec-26", the label the live-stock SUMIFS match. */
export function monthLabel(isoDate: string): string {
  const [y, m] = isoDate.split('-').map(Number);
  return `${MONTHS[(m ?? 1) - 1]}-${String((y ?? 2000) % 100).padStart(2, '0')}`;
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

/**
 * The cells of one movement's row, by column letter. `monthHasFormula`: the target row's Month cell
 * holds the sheet's own formula (then it is left alone). A quantity is always positive in an IN/OUT
 * register and signed in 'Stock Adjustment'.
 */
export function rowCells(spec: RegisterSpec, row: MovementRow, monthHasFormula: boolean): Map<string, SheetCell> {
  const c = spec.columns;
  const d = row.details;
  const qty = spec.kind === 'SIGNED' ? round4(row.signedQty) : round4(Math.abs(row.signedQty));
  const cells = new Map<string, SheetCell>();
  const put = (col: string | undefined, cell: SheetCell) => {
    if (col && !(cell.expect.kind === 'blank')) cells.set(col, cell);
  };
  put(c.marker, textCell(row.marker));
  put(c.date, dateCell(row.docDate));
  put(c.code, textCell(row.itemCode));
  put(c.qty, num(qty));
  put(c.verifiedQty, num(qty));
  put(c.issueType, textCell(d.issueType));
  put(c.lineNo, num(d.lineNo ?? null));
  put(c.description, textCell(d.description));
  put(c.unit, textCell(d.unit));
  if (d.rate && d.rate > 0) {
    put(c.rate, num(d.rate));
    put(c.amount, num(Math.round(d.rate * qty * 100) / 100));
  }
  put(c.fromLocation, textCell(d.fromLocation));
  put(c.toLocation, textCell(d.toLocation));
  put(c.reference, textCell(d.reference));
  put(c.findings, textCell(d.findings));
  put(c.reason, textCell(d.reason));
  if (d.liveBefore !== undefined && d.actual !== undefined) {
    put(c.liveBefore, num(d.liveBefore));
    put(c.actual, num(d.actual));
  }
  put(c.approval, textCell(spec.kind === 'SIGNED' ? 'ERP' : undefined));
  if (spec.monthCol && !monthHasFormula) put(spec.monthCol, textCell(monthLabel(row.docDate)));
  return cells;
}

/* ── Choosing the rows ──────────────────────────────────────────────────────── */

const isFormula = (v: Cell | undefined): boolean => typeof v === 'string' && v.trim().startsWith('=');
const isBlank = (v: Cell | undefined): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/** The columns a person types in (written by the ERP or not): a row with any of them filled is in use. */
export function typedColumns(spec: RegisterSpec): string[] {
  return [...new Set([...Object.values(spec.columns), ...(spec.otherTypedCols ?? [])])];
}

export interface RowChoice {
  /** Sheet rows to write, in order (fewer than asked when the window holds fewer free rows). */
  rows: number[];
  /** For each chosen row: whether its Month cell holds the sheet's formula. */
  monthHasFormula: boolean[];
  /** Why no row could be taken (a formula where the ERP writes, the counted range is full). */
  blocked?: string;
}

/**
 * Picks `count` rows from a window read with valueRenderOption FORMULA: `window[0]` is sheet row
 * `startRow` (the row after the last row with an item code or a marker), columns A onwards.
 * A row is free when every typed column and the marker are blank and the Month cell is blank or a
 * formula. Rows are taken only AFTER the last row of the window that is not free, so an ERP row
 * never lands between, or into, a row someone is typing.
 */
export function chooseRows(spec: RegisterSpec, window: Cell[][], startRow: number, count: number): RowChoice {
  const typed = typedColumns(spec).map(colIndex);
  const written = new Set(Object.values(spec.columns).map(colIndex));
  const month = spec.monthCol ? colIndex(spec.monthCol) : -1;
  const free: boolean[] = [];
  let formulaWhereWritten: string | null = null;
  for (let i = 0; i < window.length; i += 1) {
    const r = window[i] ?? [];
    let ok = true;
    for (const c of typed) {
      if (isBlank(r[c])) continue;
      ok = false;
      if (written.has(c) && isFormula(r[c]) && !formulaWhereWritten) formulaWhereWritten = `${colLetter(c)}${startRow + i}`;
    }
    if (month >= 0 && !isBlank(r[month]) && !isFormula(r[month])) ok = false;
    free.push(ok);
  }
  let from = 0;
  for (let i = free.length - 1; i >= 0; i -= 1) if (!free[i]) { from = i + 1; break; }
  const rows: number[] = [];
  const monthHasFormula: boolean[] = [];
  for (let i = from; i < window.length && rows.length < count; i += 1) {
    const row = startRow + i;
    if (spec.maxRow !== undefined && row > spec.maxRow) {
      return {
        rows, monthHasFormula,
        blocked: `'${spec.tab.trim()}' is full: the live-stock formula counts rows up to ${spec.maxRow} only.`,
      };
    }
    rows.push(row);
    monthHasFormula.push(month >= 0 && isFormula(window[i]?.[month]));
  }
  if (rows.length === 0 && formulaWhereWritten) {
    return { rows, monthHasFormula, blocked: `${formulaWhereWritten} holds a formula where the ERP writes a value.` };
  }
  return { rows, monthHasFormula };
}

/* ── Read-back ──────────────────────────────────────────────────────────────── */

export interface RowCheck {
  ok: boolean;
  /** Cells that do not read back as written, e.g. "N14813 wrote 5, reads 3". */
  wrong: string[];
  /** Typed cells the ERP did not write that are filled: someone typed in the row meanwhile. */
  intruded: string[];
}

/** Compares a row read back (UNFORMATTED_VALUE, dates as serial numbers) with the cells written. */
export function checkRow(spec: RegisterSpec, row: number, written: Map<string, SheetCell>, readBack: Cell[]): RowCheck {
  const wrong: string[] = [];
  for (const [col, cell] of written) {
    const v = readBack[colIndex(col)];
    if (!matches(v ?? undefined, cell.expect)) wrong.push(`${col}${row} wrote "${cell.write}", reads "${cellText(v)}"`);
  }
  const intruded = typedColumns(spec)
    .filter((col) => !written.has(col) && !isBlank(readBack[colIndex(col)]))
    .map((col) => `${col}${row} holds "${cellText(readBack[colIndex(col)]).slice(0, 40)}"`);
  return { ok: wrong.length === 0 && intruded.length === 0, wrong, intruded };
}
