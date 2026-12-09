/**
 * Cell helpers for the Inventory Database spreadsheet — pure, no database, no network.
 *
 * Values are written with valueInputOption RAW, so nothing the ERP writes is re-parsed by
 * Google: "Apr-26" stays the text the live-stock month columns count (USER_ENTERED would turn
 * it into a date), an item code "0012" keeps its zeros, and a description beginning with "="
 * is never run as a formula. Dates are written as Sheets serial day numbers under the
 * column's date format (dd-mm-yy, as on the inventory workbooks), so they sort and filter as
 * dates there.
 */
import crypto from 'node:crypto';

/** One written cell: text, a number, or '' (an empty cell). */
export type Cell = string | number;

/** Sheets serial day number (days since 1899-12-30) for a YYYY-MM-DD date. */
export function dateSerial(iso: string | null | undefined): Cell {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
  if (!m) return '';
  return Math.round((Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - Date.UTC(1899, 11, 30)) / 86_400_000);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** TEXT(date, "MMM-YY") — "Apr-26". */
export function monthLabel(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  if (!m) return '';
  return `${MONTHS[Number(m[2]) - 1]}-${m[1].slice(2)}`;
}

/** TEXT(d,"MMM") & " - Wk" & ROUNDUP(DAY(d)/7,0) — "Apr - Wk1" (RM and General registers). */
export function weekOfMonthByDay(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  if (!m) return '';
  return `${MONTHS[Number(m[2]) - 1]} - Wk${Math.ceil(Number(m[3]) / 7)}`;
}

/** WEEKNUM(d, 2): weeks start on Monday, week 1 holds 1 January. */
function weeknumMonday(y: number, mo: number, d: number): number {
  const jan1 = new Date(Date.UTC(y, 0, 1));
  const offset = (jan1.getUTCDay() + 6) % 7; // Monday = 0 … Sunday = 6
  const dayOfYear = Math.round((Date.UTC(y, mo - 1, d) - jan1.getTime()) / 86_400_000);
  return Math.floor((dayOfYear + offset) / 7) + 1;
}

/**
 * TEXT(C,"MMM") & " - Wk " & (WEEKNUM(C,2) - WEEKNUM(EOMONTH(C,-1)+1,2) + 1) — "Nov - Wk 4"
 * (FG and WIP registers: Monday-based week of the month).
 */
export function weekOfMonthMonday(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  if (!m) return '';
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  return `${MONTHS[mo - 1]} - Wk ${weeknumMonday(y, mo, d) - weeknumMonday(y, mo, 1) + 1}`;
}

/** A number for a cell: rounded to 4 decimals (the ERP's own precision), '' when absent. */
export function num(v: unknown, blankWhenZero = false): Cell {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  if (blankWhenZero && Math.abs(n) < 1e-9) return '';
  return Math.round(n * 10000) / 10000;
}

/** Text for a cell: trimmed, '' when absent. */
export function str(v: unknown): Cell {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

/** Product of two figures, rounded to 2 decimals; '' when either is absent. */
export function times(a: unknown, b: unknown, blankWhenZero = false): Cell {
  const x = Number(a); const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
  const p = Math.round(x * y * 100) / 100;
  if (blankWhenZero && Math.abs(p) < 1e-9) return '';
  return p;
}

/** Content digest of one written row (the key included), for change detection and read-back. */
export function rowDigest(cells: readonly Cell[]): string {
  return crypto.createHash('sha1').update(JSON.stringify(cells.map(canonical))).digest('hex').slice(0, 20);
}

/** How a cell reads back (UNFORMATTED_VALUE): numbers as numbers, text as text, empty as ''. */
export function canonical(v: unknown): Cell {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return String(v);
}

/** True when a cell read back equals what was written. */
export function sameCell(written: Cell, read: unknown): boolean {
  const a = canonical(written);
  const b = canonical(read);
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a));
  if (typeof a === 'number' || typeof b === 'number') return String(a) === String(b);
  return a === b;
}

/**
 * The parts the inventory sync packed into a sheet movement's notes
 * (inventory/sync-engine.ts notesFor): "Supplier: … | PO: … | Ref: … | Type: … | <item name> |
 * Findings: … | Reason: … | HOD approval: … | Remarks: …". The ERP keeps those cells only
 * there; this reads them back for the register columns they came from.
 */
export interface MovementNotes {
  supplier: string;
  po: string;
  ref: string;
  type: string;
  description: string;
  findings: string;
  reason: string;
  approval: string;
  remarks: string;
}

const PREFIXES: [keyof MovementNotes, string][] = [
  ['supplier', 'Supplier: '], ['po', 'PO: '], ['ref', 'Ref: '], ['type', 'Type: '],
  ['findings', 'Findings: '], ['reason', 'Reason: '], ['approval', 'HOD approval: '], ['remarks', 'Remarks: '],
];

export function parseNotes(notes: string | null | undefined): MovementNotes {
  const out: MovementNotes = { supplier: '', po: '', ref: '', type: '', description: '', findings: '', reason: '', approval: '', remarks: '' };
  if (!notes) return out;
  for (const part of String(notes).split(' | ')) {
    const seg = part.trim();
    if (!seg) continue;
    const hit = PREFIXES.find(([, p]) => seg.startsWith(p));
    if (hit) {
      const value = seg.slice(hit[1].length).trim();
      if (!out[hit[0]]) out[hit[0]] = hit[0] === 'approval' && value === 'blank' ? '' : value;
      continue;
    }
    // The sync's own remarks, not sheet cells.
    if (/^Month cell holds the date/.test(seg) || /^Counted by the sheet although not approved/.test(seg)) continue;
    if (!out.description) out.description = seg;
  }
  return out;
}

/** Column letters -> zero-based index ("A" -> 0, "BG" -> 58). */
export function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Zero-based index -> column letters. */
export function colLetter(index: number): string {
  let s = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** A1 range inside a tab (titles quoted: several have spaces, two end in a space). */
export function a1(title: string, range: string): string {
  return `'${title.replace(/'/g, "''")}'!${range}`;
}
