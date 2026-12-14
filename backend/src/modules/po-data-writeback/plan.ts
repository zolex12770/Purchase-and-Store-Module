/**
 * ERP -> "P.O Data" tab of "Final Supplier Sheet 26-27" (owner addendum, 4-Dec-2026).
 *
 * The tab is the purchase team's receipt / supplier-payment register: ONE ROW PER GRN LINE (on 4-Dec
 * all 7,874 rows of its register carry a GRN No.; a PO line not yet received has no row). This module
 * plans, purely from two reads of the tab and the ERP's rows, which cells to change:
 *
 *  - Identity of a row: GRN No. + Item Code (the file holds one financial year's receipts, and GRN
 *    numbers restart every 1 April, so GRN No. is unique inside it); a row without an item code is
 *    keyed by its description. The same key twice (one item on two lines of one GRN) pairs in order.
 *  - A row the ERP holds is UPDATED in place, only in the columns the ERP owns, and only where the
 *    ERP has a value: a blank, or a zero rate / GST, never overwrites what the sheet holds. A cell
 *    holding a formula is never written. Supplier Name, Item Description, Group and Department of an
 *    existing row are the team's own (Credit Terms is a VLOOKUP on Supplier Name) and are kept.
 *  - A GRN line the tab lacks is APPENDED right below the register's last row (never into the
 *    separate block further down the tab), with the register's formulas (Bill Amt., Total, Credit
 *    Terms, Due Date, Payment Status, Days Early / Delay, Performance, Short Qty., Month) copied from
 *    the nearest row above that has them; Supplier Name / Group / Department as the register already
 *    writes them for that supplier / item.
 *  - A sheet row the ERP cannot identify is left untouched (reported, never deleted).
 *  - Column A (an ARRAYFORMULA) and every column not named here are never written.
 */

export type Cell = string | number | boolean | null | undefined;

export interface ErpPoDataRow {
  grnNo: string;
  grnDate: string | null; // YYYY-MM-DD
  invoiceNo: string | null;
  invoiceDate: string | null;
  supplierId: number;
  supplierName: string;
  lineNo: number;
  itemCode: string;
  itemDescription: string;
  recQty: number;
  uom: string | null;
  poNo: string | null;
  poDate: string | null;
  poQty: number | null;
  rate: number | null;
  gstPct: number | null;
  indentNos: string | null;
  indentDate: string | null;
  indentQty: number | null;
}

/** The register's headers (row 1) this module reads or writes, exactly as the tab spells them. */
export const H = {
  srNo: 'Sr. No.', indentNo: 'Indent No.', indentDate: 'Indent Date', itemCode: 'Item Code',
  itemDesc: 'Item Description', indentQty: 'Indent Qty', supplier: 'Supplier Name', poDate: 'PO Date',
  poNo: 'PO No.', grnDate: 'GRN Date', grnNo: 'GRN No.', invoiceDate: 'Invoice Date', invoiceNo: 'Invoice No.',
  recQty: 'Rec. Qty', poQty: 'PO Qty', uom: 'UOM', rate: 'Rate', billAmt: 'Bill Amt.', gst: 'GST', total: 'Total',
  leadTime: 'Lead Time', creditTerms: 'Credit Terms (IN NO OF DAYS)', dueDate: 'Due Date',
  paymentStatus: 'Payment Status', daysEarly: 'Days Early / Delay', performance: 'Performance',
  shortQty: 'Short Qty.', group: 'Group', department: 'Department', month: 'Month',
} as const;
type HKey = keyof typeof H;

/** Columns an appended row takes as a formula copied from the register (never as a value). */
const FORMULA_COLUMNS: HKey[] = ['billAmt', 'total', 'creditTerms', 'dueDate', 'paymentStatus', 'daysEarly', 'performance', 'shortQty', 'month'];

/** Consecutive empty rows that end the register (the tab holds a separate pasted block far below it). */
export const REGISTER_GAP = 50;

export interface PlanOptions {
  /** Today's ERP rows only for this financial year's GRNs are passed in by the caller. */
  sheetTitle?: string;
  /** Cancelled GRN line keys (`rowKey(...)`) whose active sheet `Rec. Qty` should be zeroed when unpaid. */
  cancelledKeys?: ReadonlySet<string>;
}

export interface CellUpdate { row: number; col: number; value: Cell; header: string }

export interface PoDataPlan {
  headerProblems: string[];
  /** 1-based sheet row of the register's last row (1 = header only). */
  lastRow: number;
  /** First row of the block below the register, or null. */
  nextBlockRow: number | null;
  matched: number;
  updates: CellUpdate[];
  /** Rows to write from `appendAt` on, each from column B to the last header column (USER_ENTERED). */
  appendAt: number;
  appends: Cell[][];
  appendKeys: string[];
  /** Register rows the ERP does not hold (left untouched). */
  sheetOnly: number;
  /** Register rows whose key repeats more often than the ERP has that line (left untouched). */
  sheetDuplicates: number;
  updatesByColumn: Record<string, number>;
  /**
   * Cells where the sheet already holds a DIFFERENT value than the ERP. They are never overwritten
   * (the sheet's value may be a deliberate correction); they are counted and reported for review.
   */
  conflicts: Conflict[];
  conflictsByColumn: Record<string, number>;
}

export interface Conflict { row: number; header: string; sheet: Cell; erp: Cell }

const norm = (v: Cell): string => String(v ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
const isBlank = (v: Cell): boolean => norm(v) === '';
const isFormula = (v: Cell): boolean => typeof v === 'string' && v.startsWith('=');

/** Sheets serial day number of a YYYY-MM-DD date (30-Dec-1899 = 0). */
export function serialOf(iso: string | null): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  if (!m) return null;
  return Math.round((Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - Date.UTC(1899, 11, 30)) / 86_400_000);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "03-Apr-2026": the register's own display, which Sheets reads back as that date. */
export function sheetDate(iso: string | null): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  return m ? `${m[3]}-${MONTHS[Number(m[2]) - 1]}-${m[1]}` : null;
}

/** Text that Sheets would read as a number or a date is written as text (a leading apostrophe). */
export function asText(v: string | null): string | null {
  if (v === null) return null;
  const t = v.trim();
  if (!t) return null;
  return /^[\d\s/.,:%+-]+$/.test(t) ? `'${t}` : t;
}

export const rowKey = (grnNo: Cell, itemCode: Cell, itemDesc: Cell): string =>
  `${norm(grnNo)}|${isBlank(itemCode) ? `DESC:${norm(itemDesc)}` : norm(itemCode)}`;

/** Copies a formula of `fromRow` to `toRow`: relative row numbers equal to fromRow move, $-anchored ones stay. */
export function shiftFormula(formula: string, fromRow: number, toRow: number): string {
  return formula.replace(/(\$?[A-Z]{1,3})(\$?)(\d+)(?![\d(])/g, (all, col: string, dollar: string, n: string) =>
    (!dollar && Number(n) === fromRow ? `${col}${toRow}` : all));
}

const colLetter = (i: number): string => {
  let s = ''; let n = i + 1;
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
};
export { colLetter };

function sameValue(sheet: Cell, desired: Cell, kind: 'num' | 'date' | 'pct' | 'text'): boolean {
  if (kind === 'num' || kind === 'date' || kind === 'pct') {
    const a = Number(sheet); const b = Number(desired);
    if (isBlank(sheet)) return false;
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-6;
  }
  const a = norm(sheet); const b = norm(typeof desired === 'string' ? desired.replace(/^'/, '') : desired);
  return a === b;
}

/**
 * @param values  the tab as UNFORMATTED_VALUE (dates as serial numbers), row 1 = header
 * @param formulas the same rows as FORMULA (only used to know which cells hold a formula, and to copy them)
 */
export function planPoData(values: Cell[][], formulas: Cell[][], erp: ErpPoDataRow[], opts?: PlanOptions): PoDataPlan {
  const header = (values[0] ?? []).map((h) => String(h ?? '').trim());
  const normHdr = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const headerNorm = header.map(normHdr);
  const col = {} as Record<HKey, number>;
  const headerProblems: string[] = [];
  for (const [k, name] of Object.entries(H) as Array<[HKey, string]>) {
    const i = headerNorm.indexOf(normHdr(name));
    if (i < 0) headerProblems.push(`Header "${name}" not found in row 1.`);
    col[k] = i;
  }
  const empty: PoDataPlan = {
    headerProblems, lastRow: 1, nextBlockRow: null, matched: 0, updates: [], appendAt: 2, appends: [], appendKeys: [],
    sheetOnly: 0, sheetDuplicates: 0, updatesByColumn: {}, conflicts: [], conflictsByColumn: {},
  };
  if (headerProblems.length) return empty;
  const lastCol = Math.max(...Object.values(col));
  const paymentDateCol = headerNorm.indexOf('payment date');

  const formulaSet = new Set(FORMULA_COLUMNS.map((k) => col[k]));
  // Ignore trailing Sr. No. cells (formula '=B...+1' or pre-numbered integers) and formula-only columns when finding the register end.
  const filled = (r: number) => {
    const row = values[r - 1] ?? [];
    for (let c = 1; c <= lastCol; c += 1) {
      if (isBlank(row[c])) continue;
      if (c === col.srNo) continue;
      if (formulaSet.has(c) && isFormula(formulas[r - 1]?.[c] ?? row[c])) continue;
      return true;
    }
    return false;
  };
  let lastRow = 1; let gap = 0; let nextBlockRow: number | null = null;
  for (let r = 2; r <= values.length; r += 1) {
    if (filled(r)) {
      if (gap >= REGISTER_GAP) { nextBlockRow = r; break; }
      lastRow = r; gap = 0;
    } else gap += 1;
  }

  const cell = (r: number, c: number): Cell => (values[r - 1] ?? [])[c];
  const fcell = (r: number, c: number): Cell => (formulas[r - 1] ?? [])[c];

  // Sheet rows per key (in row order); how the register writes each supplier / item.
  const byKey = new Map<string, number[]>();
  const itemGroup = new Map<string, { group: Cell; department: Cell }>();
  for (let r = 2; r <= lastRow; r += 1) {
    if (!filled(r) || isBlank(cell(r, col.grnNo))) continue;
    const k = rowKey(cell(r, col.grnNo), cell(r, col.itemCode), cell(r, col.itemDesc));
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(r);
    const code = norm(cell(r, col.itemCode));
    if (code && (!isBlank(cell(r, col.group)) || !isBlank(cell(r, col.department)))) {
      itemGroup.set(code, { group: cell(r, col.group), department: cell(r, col.department) });
    }
  }

  const updates: CellUpdate[] = [];
  const updatesByColumn: Record<string, number> = {};
  const conflicts: Conflict[] = [];
  const conflictsByColumn: Record<string, number> = {};
  const uomVotes = new Map<string, Map<string, number>>();
  const supplierVotes = new Map<number, Map<string, number>>();
  const used = new Map<string, number>();
  const usedRows = new Set<number>();
  const unmatched: ErpPoDataRow[] = [];
  let matched = 0;

  // Existing rows: a blank cell is filled from the ERP; a cell that already holds a value is never
  // overwritten -- a different value is reported as a conflict. A zero from the ERP is "not known".
  const want = (r: number, k: HKey, desired: Cell, kind: 'num' | 'date' | 'pct' | 'text') => {
    const c = col[k];
    if (desired === null || desired === undefined || (typeof desired === 'string' && desired.trim() === '')) return;
    if ((kind === 'num' || kind === 'pct') && Number(desired) === 0) return;
    if (isFormula(fcell(r, c))) return;
    const current = cell(r, c);
    const compareTo = kind === 'date' ? serialOf(String(desired)) : kind === 'pct' ? Number(desired) / 100 : desired;
    if (sameValue(current, compareTo, kind)) return;
    if (!isBlank(current)) {
      conflicts.push({ row: r, header: H[k], sheet: current, erp: desired });
      conflictsByColumn[H[k]] = (conflictsByColumn[H[k]] ?? 0) + 1;
      return;
    }
    let value: Cell = desired;
    if (kind === 'date') value = sheetDate(String(desired));
    else if (kind === 'pct') value = `${Number(desired)}%`;
    else if (kind === 'text') value = asText(String(desired));
    updates.push({ row: r, col: c, value, header: H[k] });
    updatesByColumn[H[k]] = (updatesByColumn[H[k]] ?? 0) + 1;
  };


  for (const e of erp) {
    const k = rowKey(e.grnNo, e.itemCode, e.itemDescription);
    const rows = byKey.get(k) ?? [];
    const n = used.get(k) ?? 0;
    // The same item twice in one GRN: pair each ERP line with the unused sheet row that agrees with it
    // most (Rec. Qty, then PO No., then PO Qty); ties keep the sheet's order.
    let r: number | undefined; let best = -1;
    for (const cand of rows) {
      if (usedRows.has(cand)) continue;
      const score = (sameValue(cell(cand, col.recQty), e.recQty, 'num') ? 4 : 0)
        + (e.poNo && norm(cell(cand, col.poNo)) === norm(e.poNo) ? 2 : 0)
        + (e.poQty !== null && sameValue(cell(cand, col.poQty), e.poQty, 'num') ? 1 : 0);
      if (score > best) { best = score; r = cand; }
    }
    if (r === undefined) { unmatched.push(e); continue; }
    usedRows.add(r);
    used.set(k, n + 1);
    matched += 1;
    const votes = supplierVotes.get(e.supplierId) ?? new Map<string, number>();
    const sn = String(cell(r, col.supplier) ?? '').trim();
    if (sn) votes.set(sn, (votes.get(sn) ?? 0) + 1);
    supplierVotes.set(e.supplierId, votes);

    want(r, 'indentNo', e.indentNos, 'text');
    want(r, 'indentDate', e.indentDate, 'date');
    want(r, 'indentQty', e.indentQty, 'num');
    want(r, 'poDate', e.poDate, 'date');
    want(r, 'poNo', e.poNo, 'text');
    want(r, 'grnDate', e.grnDate, 'date');
    want(r, 'invoiceDate', e.invoiceDate, 'date');
    want(r, 'invoiceNo', e.invoiceNo, 'text');
    want(r, 'recQty', e.recQty, 'num');
    want(r, 'poQty', e.poQty, 'num');
    if (e.uom) {
      const su = String(cell(r, col.uom) ?? '').trim();
      if (su) { const m = uomVotes.get(norm(e.uom)) ?? new Map<string, number>(); m.set(su, (m.get(su) ?? 0) + 1); uomVotes.set(norm(e.uom), m); }
      else want(r, 'uom', e.uom, 'text');
    }
    want(r, 'rate', e.rate, 'num');
    if (e.poNo) want(r, 'gst', e.gstPct, 'pct');
  }

  let sheetOnly = 0; let sheetDuplicates = 0;
  for (const [k, rows] of byKey) {
    const n = used.get(k) ?? 0;
    if (n === 0) {
      sheetOnly += rows.length;
      if (opts?.cancelledKeys?.has(k)) {
        for (const r of rows) {
          if (
            (paymentDateCol < 0 || isBlank(cell(r, paymentDateCol)))
            && !isBlank(cell(r, col.recQty))
            && Number(cell(r, col.recQty)) !== 0
            && !isFormula(fcell(r, col.recQty))
          ) {
            updates.push({ row: r, col: col.recQty, value: 0, header: H.recQty });
            updatesByColumn[H.recQty] = (updatesByColumn[H.recQty] ?? 0) + 1;
          }
        }
      }
    } else {
      sheetDuplicates += rows.length - n;
    }
  }

  // Appended rows: formulas from the nearest register row above that has one in that column.
  const template = new Map<HKey, { row: number; formula: string }>();
  for (const k of FORMULA_COLUMNS) {
    for (let r = lastRow; r >= 2; r -= 1) {
      const f = fcell(r, col[k]);
      if (isFormula(f)) { template.set(k, { row: r, formula: String(f) }); break; }
    }
  }
  const supplierName = (e: ErpPoDataRow): string => {
    const votes = supplierVotes.get(e.supplierId);
    if (!votes || votes.size === 0) return e.supplierName;
    return [...votes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  };
  // The sheet's own spelling of a unit (e.g. ERP "FT" is written "Feet" there), learnt from matched rows.
  const uomName = (u: string | null): string => {
    if (!u) return '';
    const votes = uomVotes.get(norm(u));
    if (!votes || votes.size === 0) return u;
    return [...votes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  };
  const appendAt = lastRow + 1;
  const appends: Cell[][] = [];
  const appendKeys: string[] = [];
  unmatched.forEach((e, i) => {
    const r = appendAt + i;
    const row: Cell[] = new Array(lastCol).fill(''); // columns B..lastCol (index c -> c - 1)
    const put = (k: HKey, v: Cell) => { if (col[k] >= 1) row[col[k] - 1] = v ?? ''; };
    const existingSrFormula = fcell(r, col.srNo);
    put('srNo', isFormula(existingSrFormula) ? existingSrFormula : r - 1);
    put('indentNo', e.indentNos ? asText(e.indentNos) : (e.poNo ? '' : 'Direct'));
    put('indentDate', sheetDate(e.indentDate));
    put('itemCode', asText(e.itemCode));
    put('itemDesc', e.itemDescription);
    put('indentQty', e.indentQty);
    put('supplier', supplierName(e));
    put('poDate', sheetDate(e.poDate));
    put('poNo', asText(e.poNo));
    put('grnDate', sheetDate(e.grnDate));
    put('grnNo', asText(e.grnNo));
    put('invoiceDate', sheetDate(e.invoiceDate));
    put('invoiceNo', asText(e.invoiceNo));
    put('recQty', e.recQty);
    put('poQty', e.poQty);
    put('uom', uomName(e.uom));
    put('rate', e.rate ? e.rate : '');
    put('gst', e.gstPct === null || e.gstPct === undefined || (!e.poNo && Number(e.gstPct) === 0) ? '' : `${Number(e.gstPct)}%`);
    const g = itemGroup.get(norm(e.itemCode));
    if (g) { put('group', g.group); put('department', g.department); }
    for (const k of FORMULA_COLUMNS) {
      const t = template.get(k);
      if (t) put(k, shiftFormula(t.formula, t.row, r));
    }
    appends.push(row);
    appendKeys.push(rowKey(e.grnNo, e.itemCode, e.itemDescription));
  });

  return {
    headerProblems, lastRow, nextBlockRow, matched, updates, appendAt, appends, appendKeys,
    sheetOnly, sheetDuplicates, updatesByColumn, conflicts, conflictsByColumn,
  };
}

/** Groups cell updates into A1 ranges of consecutive rows per column (fewer, larger ranges). */
export function updateRanges(sheetTitle: string, updates: CellUpdate[]): Array<{ range: string; values: string[][] }> {
  const tab = `'${sheetTitle.replace(/'/g, "''")}'`;
  const byCol = new Map<number, CellUpdate[]>();
  for (const u of updates) (byCol.get(u.col) ?? byCol.set(u.col, []).get(u.col)!).push(u);
  const out: Array<{ range: string; values: string[][] }> = [];
  for (const [c, list] of byCol) {
    list.sort((a, b) => a.row - b.row);
    let run: CellUpdate[] = [];
    const flush = () => {
      if (!run.length) return;
      const L = colLetter(c);
      out.push({ range: `${tab}!${L}${run[0]!.row}:${L}${run[run.length - 1]!.row}`, values: run.map((u) => [String(u.value ?? '')]) });
      run = [];
    };
    for (const u of list) {
      if (run.length && u.row !== run[run.length - 1]!.row + 1) flush();
      run.push(u);
    }
    flush();
  }
  return out;
}
