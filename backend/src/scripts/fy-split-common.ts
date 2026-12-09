/**
 * Shared types and helpers of the one-off financial-year split (fy-split-plan.ts derives the plan,
 * fy-split-2026.ts applies it). Design: lead's fy-design.md section 5.
 *
 * Background: the company's Indent / PO registers restart their numbers every 1 April. Before
 * migration 120 the sheet sync treated a number as globally unique, so the rows of two financial
 * years that share a number (Z/RM/00275 of 26-Feb-2026 and of 14-Nov-2026) were merged into ONE
 * ERP header dated in FY 2025-26. The split gives the FY 2026-27 lines their own header (same
 * number, FY 2026-27), keeping every line id, and moves the GRNs received against them.
 */
import fs from 'node:fs';
import path from 'node:path';

/** The FY the merged headers belong to (by their date) and the FY whose lines leave them. */
export const SPLIT_FROM_FY = '2025-26';
export const SPLIT_TO_FY = '2026-27';
export const PLAN_VERSION = 1;
export const SPLIT_ACTOR_NAME = 'FY split 2026 (script)';

export type Grid = unknown[][];

export interface SheetGrids {
  indent: Grid;
  po: Grid;
  grn: Grid;
  /** Where the grids came from (folder + file checksums), recorded in the plan and the audit rows. */
  source: string;
}

/* ── Plan ──────────────────────────────────────────────────────────────────────────────────── */

export interface PlanIndentLine {
  lineId: number;
  lineNo: number;
  item: string;
  qty: number;
  approvalStatus: string | null;
  sheetRow: number;
  sheetItem: string;
  sheetDate: string;
  fy: string;
  /** How the ERP line was matched to the sheet row. */
  matchedBy: 'ITEM_QTY' | 'ITEM' | 'QTY';
}

export interface PlanIndent {
  no: string;
  erpId: number;
  erpDate: string;
  erpFy: string;
  status: string;
  keep: PlanIndentLine[];
  move: PlanIndentLine[];
  newHeader: {
    financialYear: string;
    indentDate: string;
    status: string;
    requesterName: string | null;
    requesterUserId: number | null;
    datesOnSheet: string[];
    sheetRows: number[];
  };
}

export interface PlanGrnLine {
  grnLineId: number;
  grnId: number;
  grnNo: string;
  qty: number;
  item: string;
  /** FY of the GRN tab's "P.o Date" on the row of this GRN / PO / quantity (rule R2). */
  poDateFy: string;
  grnTabRows: number[];
}

export interface PlanPoLine {
  lineId: number;
  lineNo: number;
  item: string;
  qty: number;
  rate: number;
  sheetRow: number;
  sheetItem: string;
  sheetDate: string;
  sheetIndent: string;
  fy: string;
  matchedBy: 'ITEM_QTY' | 'ITEM' | 'QTY';
  sources: { srcId: number; indentLineId: number; indentId: number; qty: number }[];
  grnLines: PlanGrnLine[];
}

export interface PlanRelink {
  grnLineId: number;
  grnId: number;
  grnNo: string;
  qty: number;
  item: string;
  fromPoLine: number;
  toPoLine: number;
  toFy: string;
}

export interface PlanGrnMove {
  grnId: number;
  grnNo: string;
  grnDate: string;
  supplierId: number;
  lineIds: number[];
}

export interface PlanPo {
  no: string;
  erpId: number;
  erpDate: string;
  erpFy: string;
  status: string;
  supplierId: number;
  keep: PlanPoLine[];
  move: PlanPoLine[];
  relinks: PlanRelink[];
  grnMoves: PlanGrnMove[];
  /** GRNs that hang on the kept lines and stay with the original. */
  grnStays: { grnId: number; grnNo: string }[];
  newHeader: {
    financialYear: string;
    poDate: string;
    supplierId: number;
    supplierName: string;
    supplierSourceValue: string;
    supplierMatchedBy: string;
    oldSupplierOnSheet: string[];
    datesOnSheet: string[];
    sheetRows: number[];
  };
}

export interface PlanAbort {
  kind: 'INDENT' | 'PO';
  no: string;
  erpId: number | null;
  reason: string;
}

export interface SplitPlan {
  version: number;
  generatedAt: string;
  generatedFrom: { grids: string; database: string };
  fromFy: string;
  toFy: string;
  indents: PlanIndent[];
  pos: PlanPo[];
  /** Documents whose number is used in two FYs but that the plan does NOT split, and why. */
  aborted: PlanAbort[];
  /** Numbers in two FYs that need no split (already two headers, or no line of the other FY). */
  skipped: { kind: 'INDENT' | 'PO'; no: string; reason: string }[];
  notes: string[];
}

/* ── Helpers ───────────────────────────────────────────────────────────────────────────────── */

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/** A business-sheet date cell (FORMATTED '25-Feb-2026', '14-Sep-26', '2026-02-25', '25/02/2026', or a serial). */
export function parseSheetDate(v: unknown): string | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 864e5);
    return d.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = /^(\d{1,2})[-/ ]([A-Za-z]{3})[A-Za-z]*[-/ ](\d{2,4})$/.exec(s);
  if (m) {
    const mon = MONTHS[m[2]!.toLowerCase()];
    if (!mon) return null;
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    return `${y}-${String(mon).padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  }
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  return null;
}

/** FY label ('2026-27') of a 'YYYY-MM-DD' date. */
export function fyOfDate(d: string | null): string | null {
  if (!d) return null;
  const y = Number(d.slice(0, 4));
  const mo = Number(d.slice(5, 7));
  if (!y || !mo) return null;
  const s = mo >= 4 ? y : y - 1;
  return `${s}-${String((s + 1) % 100).padStart(2, '0')}`;
}

/** A document number without its zero padding (Z/RM/0275 = Z/RM/00275), as the sync compares them. */
export function normNo(s: unknown): string {
  const t = String(s ?? '').trim().toUpperCase();
  const m = /^(.*\/)0*(\d+)$/.exec(t);
  return m ? `${m[1]}${Number(m[2])}` : t;
}

export const up = (s: unknown): string => String(s ?? '').trim().toUpperCase();
export const num = (v: unknown): number => Number(String(v ?? '').replace(/,/g, '').trim() || NaN);
export const sameQty = (a: number, b: number): boolean => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-6;

/** Column index of a header cell (trimmed, case-insensitive); throws when the tab has no such column. */
export function col(grid: Grid, tab: string, ...names: string[]): number {
  const head = (grid[0] ?? []).map((c) => String(c ?? '').trim().toLowerCase());
  for (const n of names) {
    const i = head.indexOf(n.trim().toLowerCase());
    if (i >= 0) return i;
  }
  throw new Error(`${tab} tab: no column ${names.map((n) => `"${n}"`).join(' / ')} in the header row`);
}

/** Reads Purchase_Indent.json, Purchase_Order.json and GRN.json (FORMATTED values) from a folder. */
export function loadGrids(dir: string): SheetGrids {
  const read = (f: string): { grid: Grid; size: number } => {
    const p = path.join(dir, f);
    const text = fs.readFileSync(p, 'utf8');
    const grid = JSON.parse(text) as Grid;
    if (!Array.isArray(grid) || grid.length < 1) throw new Error(`${p}: not a grid`);
    return { grid, size: text.length };
  };
  const i = read('Purchase_Indent.json');
  const p = read('Purchase_Order.json');
  const g = read('GRN.json');
  return {
    indent: i.grid, po: p.grid, grn: g.grid,
    source: `${dir} (Purchase_Indent ${i.grid.length - 1} rows, Purchase_Order ${p.grid.length - 1} rows, GRN ${g.grid.length - 1} rows)`,
  };
}

/** Minimal --flag value parser for the two CLIs. */
export function cliArgs(argv: string[]): { flags: Set<string>; values: Map<string, string> } {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) { values.set(a.slice(2, eq), a.slice(eq + 1)); continue; }
    const next = argv[i + 1];
    if (next != null && !next.startsWith('--')) { values.set(a.slice(2), next); i += 1; } else flags.add(a.slice(2));
  }
  return { flags, values };
}
