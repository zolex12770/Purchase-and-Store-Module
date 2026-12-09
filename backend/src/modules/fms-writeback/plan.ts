/**
 * The planner of the Purchase FMS / Store GRN dual write (migration 105): pure functions over a tab
 * as read (FORMULA render: a formula cell reads as '=...', other cells as their raw values).
 *
 * For one document it decides, against the tab as it is NOW:
 *   - its rows: the k-th line with a key -> the k-th row carrying that key (rows can be sorted or
 *     moved, the key finds them again); a line with no row yet -> a new row: PREFILLED tabs take the
 *     first row after the last data row whose input cells are all empty and whose prefill column
 *     holds the per-row formula (never a row someone has typed in), APPEND tabs the row after the
 *     last non-empty row (holes inside the data, cleared rows, are never reused);
 *   - an APPEND tab whose grid is full (migration 130): the rows after the grid's last row, which the
 *     pass adds at the bottom right before its write (worker.ts), at most appendCap rows per pass
 *     (fms_writeback.config.maxAppendRows; 0 = never: the document fails as before). A PREFILLED tab
 *     never grows (its rows need the per-row formulas);
 *   - the cells that differ from the ERP's current values (nothing else is written: a second run
 *     writes nothing). A cell holding a formula is never written, nor any column outside the
 *     tab's input columns and its status column; rows are never inserted or deleted (only added
 *     at the bottom of a full APPEND tab, above);
 *   - a line no longer in the document: only the cells the ERP wrote on its row (fms_writeback_rows)
 *     are cleared, and only while they still hold what the ERP wrote;
 *   - a cancelled document / rejected line: the marker goes into the status column (MARK) or the
 *     ERP-written cells are cleared (CLEAR) — only on rows the ERP wrote;
 *   - the extra columns (Purchase FMS L/M, the URS link and status, migration 148), which the teams
 *     type into too: a cell is written only while it is blank or still holds the value the ERP wrote
 *     there last (ledger), else it is left as it is (noted); a line that loses its URS has them cleared
 *     under the same rule; a marked (cancelled / rejected) row keeps them; a row with one of them
 *     filled is never a free row; a row marked keepExtra (a line outside the Maintenance department,
 *     owner 8-Dec-2026) has them neither written nor cleared.
 * The planned cells are applied to the in-memory tab, so the next document of the same pass sees them;
 * a document that fails leaves the tab as it found it (its new rows are free again for the next one).
 */
import { matches, isBlankCell, type SheetCell } from '../sheet-writeback/cells.js';
import type { Cell } from './client.js';
import { colIndex, type DesiredRow, type Projection, type TabSpec } from './projection.js';

export interface TabGrid {
  spec: TabSpec;
  /** row (1-based) -> column letter -> cell */
  rows: Map<number, Map<string, Cell>>;
  /** Highest row seen in any range read. */
  maxRow: number;
  /** The tab's last grid row, when Google said it (an open range is answered up to the grid's end). */
  gridRows?: number;
  /**
   * APPEND tabs: how many rows this pass may add after gridRows when the grid is full (the worker sets
   * fms_writeback.config.maxAppendRows when its client can add rows); 0 / unset = none.
   */
  appendCap?: number;
  /** Undo log of the document being planned (planDocument). */
  journal?: Array<{ row: number; col: string; prev: Cell | undefined }>;
}

export interface LedgerRow {
  row_key: string;
  /** column -> the value the ERP wrote, as it reads back (text, number, date serial). */
  cells: Record<string, Cell>;
  sheet_row: number | null;
  state: 'ACTIVE' | 'CANCELLED' | 'CLEARED';
  /** The spreadsheet the row was written to (migration 130; null = not recorded). */
  spreadsheet_id?: string | null;
}

export interface CellWrite { row: number; col: string; cell: SheetCell }

export interface LedgerUpsert { row_key: string; cells: Record<string, Cell>; sheet_row: number | null; state: LedgerRow['state'] }

export interface DocPlan {
  writes: CellWrite[];
  ledger: LedgerUpsert[];
  /** Rows of the document after the write: row -> the key it must carry. */
  rowKeys: Map<number, string>;
  notes: string[];
  newRows: number;
  /** The rows new lines take (checked again just before the write: someone may type into them). */
  newRowList: number[];
  /** Of newRowList, the rows after the grid's last row: the pass adds them at the bottom of the tab. */
  rowsAdded: number;
  error?: string;
  /** The error cannot be fixed by retrying (e.g. no free pre-filled row). */
  permanent?: boolean;
  /** Retried on the next pass without using an attempt (e.g. this pass already adds the rows it may). */
  transient?: boolean;
  /** Nothing to do for this document (e.g. a draft, or a cancelled document the ERP never wrote). */
  skipped?: string;
}

/* ── the tab as read ─────────────────────────────────────────────────────── */

/**
 * The ranges to read for a tab: its prefill column, its input columns, its extra columns and its status
 * column (all in the same values.batchGet request).
 */
export function readRanges(spec: TabSpec, a1Tab: (t: string) => string): Array<{ range: string; startCol: string; startRow: number }> {
  const t = a1Tab(spec.tab);
  const out: Array<{ range: string; startCol: string; startRow: number }> = [];
  const r = spec.firstRow;
  if (spec.prefillCol) out.push({ range: `${t}!${spec.prefillCol}${r}:${spec.prefillCol}`, startCol: spec.prefillCol, startRow: r });
  const first = spec.inputCols[0]!; const last = spec.inputCols[spec.inputCols.length - 1]!;
  out.push({ range: `${t}!${first}${r}:${last}`, startCol: first, startRow: r });
  if (spec.extraCols?.length) {
    const xs = [...spec.extraCols].sort((a, b) => colIndex(a) - colIndex(b));
    out.push({ range: `${t}!${xs[0]}${r}:${xs[xs.length - 1]}`, startCol: xs[0]!, startRow: r });
  }
  if (spec.statusCol) out.push({ range: `${t}!${spec.statusCol}${r}:${spec.statusCol}`, startCol: spec.statusCol, startRow: r });
  return out;
}

/** Every column the ERP may write on a row of the tab: its input, status and extra columns. */
export function rowCols(spec: TabSpec): string[] {
  return [...spec.inputCols, ...(spec.statusCol ? [spec.statusCol] : []), ...(spec.extraCols ?? [])];
}

export function buildGrid(spec: TabSpec, parts: Array<{ startCol: string; startRow: number; values: Cell[][]; answeredRange?: string }>): TabGrid {
  const grid: TabGrid = { spec, rows: new Map(), maxRow: spec.firstRow - 1 };
  for (const p of parts) {
    const end = /![A-Z]+\d+:[A-Z]+(\d+)$/.exec(p.answeredRange ?? '');
    if (end) grid.gridRows = Math.max(grid.gridRows ?? 0, Number(end[1]));
    const c0 = colIndex(p.startCol);
    p.values.forEach((rowVals, i) => {
      const row = p.startRow + i;
      grid.maxRow = Math.max(grid.maxRow, row);
      (rowVals ?? []).forEach((v, j) => {
        if (v === '' || v === null || v === undefined) return;
        let m = grid.rows.get(row);
        if (!m) { m = new Map(); grid.rows.set(row, m); }
        m.set(letter(c0 + j), v);
      });
    });
  }
  return grid;
}

function letter(index: number): string {
  let n = index + 1; let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

export const cellAt = (g: TabGrid, row: number, col: string): Cell | undefined => g.rows.get(row)?.get(col);
export const isFormula = (c: Cell | undefined): boolean => typeof c === 'string' && c.startsWith('=');

function setCell(g: TabGrid, row: number, col: string, value: Cell): void {
  let m = g.rows.get(row);
  if (!m) { m = new Map(); g.rows.set(row, m); }
  g.journal?.push({ row, col, prev: m.get(col) });
  if (value === '') m.delete(col); else m.set(col, value);
  g.maxRow = Math.max(g.maxRow, row);
}

/** What a written cell reads as (the planner's view of the tab after the write). */
function asRead(cell: SheetCell): Cell {
  switch (cell.expect.kind) {
    case 'blank': return '';
    case 'num': return cell.expect.v;
    case 'date': return cell.expect.serial;
    case 'text': return cell.expect.v;
  }
}

/** Key normalisation: trimmed, single spaces, upper case; numbers as their digits. */
export function normKey(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return String(Number(v.toFixed(6)));
  return String(v).replace(/^'/, '').replace(/\s+/g, ' ').trim().toUpperCase();
}

const keyOfRow = (g: TabGrid, row: number): string => g.spec.keyCols.map((c) => normKey(cellAt(g, row, c))).join('|');
const keyOfDesired = (spec: TabSpec, d: DesiredRow): string => spec.keyCols.map((c) => normKey(d.key[c])).join('|');

/** Rows per key, in sheet order. */
function rowsByKey(g: TabGrid): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const sorted = [...g.rows.keys()].filter((r) => r >= g.spec.firstRow).sort((a, b) => a - b);
  for (const r of sorted) {
    if (g.spec.inputCols.every((c) => isBlankCell(cellAt(g, r, c)))) continue;
    const k = keyOfRow(g, r);
    if (k.replace(/\|/g, '') === '') continue;
    const list = out.get(k) ?? [];
    list.push(r);
    out.set(k, list);
  }
  return out;
}

function lastDataRow(g: TabGrid): number {
  let last = g.spec.firstRow - 1;
  for (const [r, m] of g.rows) {
    if (r < g.spec.firstRow) continue;
    if (g.spec.inputCols.some((c) => !isBlankCell(m.get(c)))) last = Math.max(last, r);
  }
  return last;
}

/**
 * Whether a new line may take row `r`: empty input, status and extra cells (a URS status typed on a row
 * makes it a team's row), pre-filled (PREFILLED) or inside the grid (APPEND).
 */
function isFreeRow(g: TabGrid, r: number): boolean {
  if (r < g.spec.firstRow) return false;
  if (!g.spec.inputCols.every((c) => isBlankCell(cellAt(g, r, c)))) return false;
  if (g.spec.statusCol && !isBlankCell(cellAt(g, r, g.spec.statusCol))) return false;
  if (g.spec.extraCols?.some((c) => !isBlankCell(cellAt(g, r, c)))) return false;
  if (g.spec.mode === 'APPEND') return g.gridRows === undefined || r <= g.gridRows;
  return isFormula(cellAt(g, r, g.spec.prefillCol!));
}

/**
 * The next row a new line may take, or null (PREFILLED: no pre-filled empty row left; APPEND: grid full
 * and the pass may not add rows). APPEND: a row after the grid's end when the pass may add rows (appendCap).
 */
function nextFreeRow(g: TabGrid, claimed: Set<number>): number | null {
  const last = lastDataRow(g);
  if (g.spec.mode === 'APPEND') {
    let r = last + 1;
    while (claimed.has(r)) r += 1;
    if (isFreeRow(g, r)) return r;
    return g.gridRows !== undefined && r > g.gridRows && (g.appendCap ?? 0) > 0 ? r : null;
  }
  for (let r = last + 1; r <= g.maxRow; r += 1) {
    if (!claimed.has(r) && isFreeRow(g, r)) return r;
  }
  return null;
}

/** Whether a cell still holds what the ERP wrote there (ledger value, as read back). */
function stillAsWritten(current: Cell | undefined, written: Cell): boolean {
  if (isBlankCell(current)) return isBlankCell(written);
  if (typeof current === 'number' && typeof written === 'number') return Math.abs(current - written) < 1e-6;
  return normKey(current) === normKey(written);
}

/* ── one document ───────────────────────────────────────────────────────── */

/**
 * Which rows are the ERP's. A row is the ERP's only when the ledger records it (its cells still
 * read as written, or it is still where the ERP wrote it) — or, for a line the ledger does not
 * know, when its input cells already hold exactly the ERP's values (a write whose ledger save was
 * lost). Any other row carrying the document's key or number was typed in the sheet: the document
 * then fails with a number-collision error and nothing of it is written (the team's row is never
 * overwritten, recorded as the ERP's, cleared or marked).
 * A document that fails (error) leaves the in-memory tab as it was: the rows it had taken are free
 * again for the next document of the pass (no hole among the rows a pass adds at the bottom).
 */
export function planDocument(g: TabGrid, p: Projection, ledger: LedgerRow[], marker: string): DocPlan {
  const journal: NonNullable<TabGrid['journal']> = [];
  const outer = g.journal;
  const maxRow = g.maxRow;
  g.journal = journal;
  let plan: DocPlan | undefined;
  try {
    plan = planOne(g, p, ledger, marker);
    return plan;
  } finally {
    g.journal = outer;
    if (!plan || plan.error) {
      for (let i = journal.length - 1; i >= 0; i -= 1) {
        const { row, col, prev } = journal[i]!;
        let m = g.rows.get(row);
        if (prev === undefined) m?.delete(col);
        else { if (!m) { m = new Map(); g.rows.set(row, m); } m.set(col, prev); }
        if (m && m.size === 0) g.rows.delete(row);
      }
      g.maxRow = maxRow;
    }
  }
}

function planOne(g: TabGrid, p: Projection, ledger: LedgerRow[], marker: string): DocPlan {
  const spec = g.spec;
  const plan: DocPlan = { writes: [], ledger: [], rowKeys: new Map(), notes: [], newRows: 0, newRowList: [], rowsAdded: 0 };
  const live = ledger.filter((l) => l.state !== 'CLEARED');
  const index = rowsByKey(g);
  const claimed = new Set<number>();
  const inputOnly = <T,>(o: Record<string, T>) => Object.entries(o).filter(([c]) => spec.inputCols.includes(c));

  /** The row the ERP wrote for a ledger entry, or null (gone, or no longer recognisable). */
  const findLedgerRow = (l: LedgerRow): number | null => {
    const [k] = splitRowKey(l.row_key);
    const cands = (index.get(k) ?? []).filter((r) => !claimed.has(r));
    const asWritten = cands.filter((r) => inputOnly(l.cells).every(([c, w]) => stillAsWritten(cellAt(g, r, c), w)));
    const pick = asWritten.find((r) => r === l.sheet_row) ?? asWritten[0] ?? cands.find((r) => r === l.sheet_row) ?? null;
    if (pick != null) claimed.add(pick);
    return pick;
  };
  // every row the ledger knows, resolved before any new row is chosen
  const ledRow = new Map<string, number | null>();
  for (const l of live) ledRow.set(l.row_key, findLedgerRow(l));

  const writable = rowCols(spec);
  const write = (row: number, col: string, cell: SheetCell) => {
    if (!writable.includes(col)) throw new Error(`refusing to write ${col}${row}: not an input column`);
    const cur = cellAt(g, row, col);
    if (isFormula(cur)) { plan.notes.push(`${col}${row} holds a formula: not written`); return false; }
    if (matches(cur, cell.expect)) return false;
    plan.writes.push({ row, col, cell });
    return true;
  };
  /**
   * The extra columns of an ERP row (Purchase FMS L/M, migration 148). The teams type there too (M holds
   * "Approved" on many rows), so a cell is written only while blank or still holding what the ERP wrote
   * there last; a value typed in the sheet, or a formula, is left as it is. A value the row no longer has
   * (the line lost its URS) is cleared under the same rule. Returns the cells the ERP holds there
   * afterwards: only those go into the ledger, so a typed value is never later taken for the ERP's.
   */
  /** The ERP's own word in an extra column (projection.ts ursStatus); 'Approved' is typed by the teams too, so not it. */
  const ERP_EXTRA_WORDS: Record<string, string[]> = { M: ['Pending Approval'] };
  const writeExtra = (row: number, d: DesiredRow, led: LedgerRow | undefined): Record<string, Cell> => {
    const owned: Record<string, Cell> = {};
    // Owner 8-Dec-2026 (a line outside the Maintenance department): nothing written or cleared; what the ERP wrote
    // there before stays recorded as its own (clearWritten still checks the cell before it clears anything).
    if (d.keepExtra) {
      for (const col of spec.extraCols ?? []) if (led?.cells[col] !== undefined) owned[col] = led.cells[col]!;
      return owned;
    }
    for (const col of spec.extraCols ?? []) {
      const cur = cellAt(g, row, col);
      const erpValue = led?.cells[col];
      // Review 5-Dec-2026: the ledger is saved before the write lands, so after a failed write it holds the
      // new value while the cell still shows the ERP's previous status: the ERP's own 'Pending Approval', in a
      // cell the ERP owns, is still the ERP's (otherwise M would stay 'Pending Approval' for good).
      const ours = erpValue !== undefined
        && (stillAsWritten(cur, erpValue) || (ERP_EXTRA_WORDS[col] ?? []).some((w) => normKey(cur) === normKey(w)));
      const want = d.extra?.[col];
      if (want && !isBlankCell(asRead(want))) {
        // already there: the ERP's only when it wrote it (the same words typed by a person stay theirs)
        if (matches(cur, want.expect)) { if (ours) owned[col] = asRead(want); continue; }
        if (isFormula(cur)) { plan.notes.push(`${col}${row} holds a formula: not written`); continue; }
        if (!isBlankCell(cur) && !ours) { plan.notes.push(`${col}${row} holds a value typed in the sheet: left as is`); continue; }
        write(row, col, want);
        owned[col] = asRead(want);
      } else if (erpValue !== undefined && !isBlankCell(cur) && !isFormula(cur)) {
        if (ours) write(row, col, { write: '', expect: { kind: 'blank' } });
        else plan.notes.push(`${col}${row} was changed in the sheet: left as it is`);
      }
    }
    return owned;
  };
  /** Whether the ERP may (over)write the status cell: blank, its own earlier value, or its marker. */
  const statusIsOurs = (row: number, erpValue: Cell | undefined): boolean => {
    const cur = cellAt(g, row, spec.statusCol!);
    return isBlankCell(cur) || normKey(cur) === normKey(marker) || (erpValue !== undefined && stillAsWritten(cur, erpValue));
  };
  const clearWritten = (l: LedgerRow, why: string): number | null => {
    const row = ledRow.get(l.row_key) ?? null;
    if (row == null) { plan.notes.push(`${why}: row of ${l.row_key} not found (already removed)`); return null; }
    for (const [col, written] of Object.entries(l.cells)) {
      const cur = cellAt(g, row, col);
      if (isFormula(cur) || isBlankCell(cur)) continue;
      if (!stillAsWritten(cur, written)) { plan.notes.push(`${col}${row} was changed in the sheet: left as it is`); continue; }
      plan.writes.push({ row, col, cell: { write: '', expect: { kind: 'blank' } } });
    }
    plan.notes.push(`${why}: row ${row} cleared`);
    return row;
  };
  /** Cancel marker on an ERP row; the team's own value in the status column is kept. */
  const markRow = (l: LedgerRow): { row: number | null; cells: Record<string, Cell> } => {
    const row = ledRow.get(l.row_key) ?? null;
    const cells = { ...l.cells };
    if (row == null) { plan.notes.push(`cancelled: row of ${l.row_key} not found`); return { row, cells }; }
    plan.rowKeys.set(row, splitRowKey(l.row_key)[0]);
    if (statusIsOurs(row, l.cells[spec.statusCol!])) {
      write(row, spec.statusCol!, { write: `'${marker}`, expect: { kind: 'text', v: marker } });
      cells[spec.statusCol!] = marker;
    } else {
      plan.notes.push(`${spec.statusCol}${row} holds '${String(cellAt(g, row, spec.statusCol!))}' typed in the sheet: not marked`);
      delete cells[spec.statusCol!];
    }
    return { row, cells };
  };

  if (p.state === 'NOT_READY') {
    plan.skipped = live.length ? 'the document is a draft again: its written rows are left as they are' : 'the document is a draft: not written yet';
    return plan;
  }
  if (p.state === 'CANCELLED' || p.state === 'GONE') {
    if (live.length === 0) { plan.skipped = `the document is ${p.state === 'GONE' ? 'deleted' : 'cancelled/rejected'} and the ERP never wrote it`; return plan; }
    for (const l of live) {
      if (p.state === 'GONE' || spec.cancel === 'CLEAR') {
        const row = clearWritten(l, p.state === 'GONE' ? 'document deleted' : 'document cancelled');
        plan.ledger.push({ ...l, state: 'CLEARED', sheet_row: row ?? l.sheet_row });
      } else {
        const { row, cells } = markRow(l);
        plan.ledger.push({ ...l, cells, state: 'CANCELLED', sheet_row: row ?? l.sheet_row });
      }
    }
    applyToGrid(g, plan);
    return plan;
  }

  // ACTIVE: every line's row, in key order of occurrence.
  const occ = new Map<string, number>();
  const desiredKeys = new Set<string>();
  for (const d of p.rows) {
    const k = keyOfDesired(spec, d);
    const n = (occ.get(k) ?? 0) + 1;
    occ.set(k, n);
    const rowKey = `${k}#${n}`;
    desiredKeys.add(rowKey);
    const led = live.find((l) => l.row_key === rowKey);
    let row: number | null = led ? (ledRow.get(rowKey) ?? null) : null;
    if (d.cancelled) {
      if (led) {
        if (spec.cancel === 'MARK') {
          const { row: r, cells } = markRow(led);
          plan.ledger.push({ ...led, cells, state: 'CANCELLED', sheet_row: r ?? led.sheet_row });
        } else {
          const r = clearWritten(led, `${d.label} rejected`);
          plan.ledger.push({ ...led, state: 'CLEARED', sheet_row: r ?? led.sheet_row });
        }
      } else plan.notes.push(`${d.label} rejected: not written`);
      continue;
    }
    if (row == null) {
      const cands = (index.get(k) ?? []).filter((r) => !claimed.has(r));
      const same = cands.find((r) => inputOnly(d.cells).every(([c, cell]) => matches(cellAt(g, r, c), cell.expect)));
      if (same != null) {
        row = same;
        claimed.add(row);
        plan.notes.push(`${d.label}: row ${row} already holds the ERP's values: taken as the ERP's row`);
      } else if (cands.length > 0) {
        return collision(plan, spec, p, `${d.label}: row ${cands.join(', ')} of '${spec.tab}' carries the same key (${k.replace(/\|/g, ' / ')}) but was not written by the ERP`);
      }
    }
    let isNew = false;
    if (row == null) {
      // a row the ERP planned before (its write may still land) is taken again when it is still free
      row = led?.sheet_row != null && isFreeRow(g, led.sheet_row) && !claimed.has(led.sheet_row) ? led.sheet_row : nextFreeRow(g, claimed);
      if (row == null) {
        plan.error = spec.mode === 'APPEND'
          ? `No empty row left in '${spec.tab}' (its grid ends at row ${g.gridRows}; the ERP never adds rows). Add rows at the bottom of the tab, then retry.`
          : `No free pre-filled row left in '${spec.tab}' (every row after the last data row is used${spec.extraCols?.length ? `, has a value in ${spec.extraCols.join('/')}` : ''} `
            + 'or has no per-row formula). Add pre-filled rows at the bottom of the tab, then retry.';
        plan.permanent = true;
        plan.writes = [];
        return plan;
      }
      isNew = true;
      claimed.add(row);
      plan.newRows += 1;
      plan.newRowList.push(row);
      // the free row now carries the key, so the next line cannot take it
      for (const [col, cell] of Object.entries(d.cells)) if (spec.inputCols.includes(col)) setCell(g, row, col, asRead(cell));
      const list = index.get(k) ?? []; list.push(row); index.set(k, list);
      for (const [col, cell] of Object.entries(d.cells)) {
        if (isBlankCell(asRead(cell))) continue;
        plan.writes.push({ row, col, cell });
      }
    } else {
      for (const [col, cell] of Object.entries(d.cells)) write(row, col, cell);
    }
    const cells: Record<string, Cell> = Object.fromEntries(Object.entries(d.cells).map(([c, cell]) => [c, asRead(cell)]));
    if (spec.statusCol) {
      const sc = spec.statusCol;
      const cur = cellAt(g, row, sc);
      const erpValue = led?.cells[sc];
      const want = d.status ?? '';
      if (want) {
        if (normKey(cur) === normKey(want)) {
          if (erpValue !== undefined && stillAsWritten(cur, erpValue)) cells[sc] = want;
        } else if (statusIsOurs(row, erpValue)) {
          write(row, sc, { write: `'${want}`, expect: { kind: 'text', v: want } });
          cells[sc] = want;
        } else plan.notes.push(`${sc}${row} holds '${String(cur)}' typed in the sheet: '${want}' not written`);
      } else if (!isNew && !isBlankCell(cur) && statusIsOurs(row, erpValue)) {
        write(row, sc, { write: '', expect: { kind: 'blank' } });
      }
    }
    // a new row was free, so its extra cells are blank: they too go through writeExtra (never the raw
    // push of the input cells above), so the formula / typed-value rules hold on every row
    Object.assign(cells, writeExtra(row, d, led));
    plan.rowKeys.set(row, k);
    plan.ledger.push({ row_key: rowKey, sheet_row: row, state: 'ACTIVE', cells });
  }
  // rows after the grid's end (a full APPEND tab): the pass adds them, at most appendCap in all
  const beyond = g.gridRows === undefined ? [] : plan.newRowList.filter((r) => r > g.gridRows!);
  if (beyond.length > 0) {
    const cap = g.appendCap ?? 0;
    const upTo = Math.max(...beyond) - g.gridRows!;
    if (beyond.length > cap) {
      plan.error = `No empty row left in '${spec.tab}' (its grid ends at row ${g.gridRows}): ${p.docNo} needs ${beyond.length} new row(s) at the bottom, `
        + `more than one pass may add (maxAppendRows ${cap} in fms_writeback.config). Add rows at the bottom of the tab or raise maxAppendRows, then retry.`;
      plan.permanent = true;
      plan.writes = [];
      return plan;
    }
    if (upTo > cap) {
      plan.error = `'${spec.tab}' is full and this pass already adds ${upTo - beyond.length} row(s) at its bottom (maxAppendRows ${cap}): `
        + `${p.docNo} is written on the next pass.`;
      plan.transient = true;
      plan.writes = [];
      return plan;
    }
    plan.rowsAdded = beyond.length;
  }
  // lines the ERP wrote that the document no longer has
  for (const l of live) {
    if (desiredKeys.has(l.row_key)) continue;
    const row = clearWritten(l, 'line removed from the document');
    plan.ledger.push({ ...l, state: 'CLEARED', sheet_row: row ?? l.sheet_row });
  }
  // any other row with this document's number was typed in the sheet: the number is taken there
  const docNo = normKey(p.docNo);
  if (docNo) {
    const foreign = [...g.rows.keys()].filter((r) => r >= spec.firstRow && !claimed.has(r) && normKey(cellAt(g, r, spec.docNoCol)) === docNo)
      .sort((a, b) => a - b);
    if (foreign.length > 0) {
      return collision(plan, spec, p, `row ${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ' ...' : ''} of '${spec.tab}' already carry ${p.docNo} but were not written by the ERP`);
    }
  }
  applyToGrid(g, plan);
  return plan;
}

/** A number collision with rows typed in the sheet: nothing of the document is written. */
function collision(plan: DocPlan, spec: TabSpec, p: Projection, what: string): DocPlan {
  plan.writes = [];
  plan.ledger = [];
  plan.newRows = 0;
  plan.newRowList = [];
  plan.rowsAdded = 0;
  plan.permanent = true;
  plan.error = `Number collision with a row typed in the sheet: ${what}. Nothing of ${p.docNo} was written to '${spec.tab}'. `
    + 'Decide which record keeps the number (or correct the sheet row), then use "Retry failed".';
  return plan;
}

export function splitRowKey(rowKey: string): [string, number] {
  const i = rowKey.lastIndexOf('#');
  return [rowKey.slice(0, i), Number(rowKey.slice(i + 1)) || 1];
}

function applyToGrid(g: TabGrid, plan: DocPlan): void {
  for (const w of plan.writes) setCell(g, w.row, w.col, asRead(w.cell));
}

/** The key a row must carry, recomputed from cells read back (UNFORMATTED_VALUE). */
export function keyOfCells(spec: TabSpec, cellsByCol: Map<string, Cell>): string {
  return spec.keyCols.map((c) => normKey(cellsByCol.get(c))).join('|');
}
