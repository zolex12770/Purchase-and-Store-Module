/**
 * How an ERP value is written to a business-sheet cell, and how the written cell is checked when it
 * is read back (UNFORMATTED_VALUE, dates as serial numbers).
 *
 * Values are written with USER_ENTERED so numbers, dates and percentages land as the sheet's own
 * typed values (the columns' formats keep displaying them as before). Text that Google would
 * otherwise re-interpret — a leading "=", "+", "-" or "@", a leading zero ("0401"), something
 * date-like ("4-8-3"), TRUE/FALSE, "1,000", "12%" ... — is written with a leading apostrophe (see text()).
 */
import type { Cell } from './client.js';

export type Expect =
  | { kind: 'text'; v: string }
  | { kind: 'num'; v: number }
  | { kind: 'date'; serial: number }
  | { kind: 'blank' };

export interface SheetCell {
  /** What is sent (USER_ENTERED). */
  write: string;
  /** What reading it back must give. */
  expect: Expect;
}

const BLANK: SheetCell = { write: '', expect: { kind: 'blank' } };

/** A whole number Google stores as the same number (no leading zero, at most 15 digits). */
const PLAIN_INTEGER = /^(0|[1-9]\d{0,14})$/;
const NUMERIC = /^-?\d+(\.\d+)?$/;

/**
 * Text is ALWAYS written with a leading apostrophe (stored as text exactly as given), so USER_ENTERED
 * can never turn it into a number, date, percentage, currency or formula ("1,000", "12%", "Dec 5",
 * "1.10", "0401", "=x"). Only a plain whole number (an item code like 1161210001, an HSN code) is
 * written as a number, which is how the business sheet already holds those, so lookups keep matching.
 */
export function text(value: string | null | undefined): SheetCell {
  const v = (value ?? '').trim();
  if (!v) return BLANK;
  if (PLAIN_INTEGER.test(v)) return { write: v, expect: { kind: 'num', v: Number(v) } };
  return { write: `'${v}`, expect: { kind: 'text', v } };
}

export function num(value: string | number | null | undefined): SheetCell {
  if (value === null || value === undefined || String(value).trim() === '') return BLANK;
  const n = Number(value);
  if (!Number.isFinite(n)) return BLANK;
  // Trim the trailing zeros of NUMERIC(18,4) ("12.5000" -> "12.5").
  const s = String(Number(n.toFixed(6)));
  return { write: s, expect: { kind: 'num', v: Number(s) } };
}

/** A calendar date (Date, 'YYYY-MM-DD' or an ISO timestamp), written as YYYY-MM-DD. */
export function date(value: Date | string | null | undefined): SheetCell {
  if (!value) return BLANK;
  let y: number; let m: number; let d: number;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return BLANK;
    // DATE columns arrive as a local-midnight Date; take its local calendar day.
    y = value.getFullYear(); m = value.getMonth() + 1; d = value.getDate();
  } else {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
    if (!match) return BLANK;
    y = Number(match[1]); m = Number(match[2]); d = Number(match[3]);
  }
  const serial = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000);
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return { write: iso, expect: { kind: 'date', serial } };
}

/** An ERP GST rate in percent (18) -> a percentage cell (0.18), as the Item Master tab holds it. */
export function percent(value: string | number | null | undefined): SheetCell {
  if (value === null || value === undefined || String(value).trim() === '') return BLANK;
  const n = Number(value);
  if (!Number.isFinite(n)) return BLANK;
  const s = String(Number(n.toFixed(4)));
  return { write: `${s}%`, expect: { kind: 'num', v: Number((n / 100).toFixed(6)) } };
}

export function yesNo(value: boolean | null | undefined): SheetCell {
  if (value === null || value === undefined) return BLANK;
  return text(value ? 'Yes' : 'No');
}

export function isBlankCell(c: Cell | undefined): boolean {
  return c === undefined || c === null || (typeof c === 'string' && c.trim() === '');
}

/** Whether a cell as read back holds what was written. */
export function matches(actual: Cell | undefined, expect: Expect): boolean {
  switch (expect.kind) {
    case 'blank':
      return isBlankCell(actual);
    case 'num': {
      if (isBlankCell(actual)) return false;
      const n = typeof actual === 'number' ? actual : Number(String(actual).trim());
      return Number.isFinite(n) && Math.abs(n - expect.v) < 1e-6;
    }
    case 'date':
      return typeof actual === 'number' && Math.round(actual) === expect.serial;
    case 'text': {
      if (isBlankCell(actual)) return expect.v === '';
      const a = String(actual).trim();
      if (a === expect.v) return true;
      // a numeric-looking text read back as a number ("8536" -> 8536)
      return NUMERIC.test(expect.v) && Number(a) === Number(expect.v);
    }
  }
}

/** A cell as the sheet holds it, for messages and the conflict record. */
export function showCell(c: Cell | undefined): string {
  return isBlankCell(c) ? '' : String(c);
}

/** 0-based column index -> A1 letters (0 = A, 26 = AA). */
export function columnLetter(index: number): string {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export const normHeader = (h: unknown): string => String(h ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
