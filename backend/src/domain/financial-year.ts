/**
 * Indian financial year (1 April - 31 March), label 'YYYY-YY':
 * 2026-02-25 -> '2025-26', 2026-11-13 -> '2026-27', 2027-03-31 -> '2026-27', 2027-04-01 -> '2027-28'.
 *
 * The company's Indent / PO / GRN registers restart their numbers every 1 April, so a document
 * is identified by (financial_year, number), never by its number alone (migration 120). The
 * database computes the same label with zolex_fy_label(date); keep the two in step.
 *
 * Dates are calendar dates ('YYYY-MM-DD'). A JS Date is read in LOCAL time (the server runs in
 * IST): 2027-04-01T00:00 IST is 2027-03-31T18:30Z, so never derive the FY from toISOString().
 */
import { ValidationError } from '../core/errors.js';

const LABEL_RE = /^(\d{4})-(\d{2})$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})/;

function localDateStamp(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 'YYYY-MM-DD' of a date value (a JS Date is read in local time); null when it is not a date. */
export function calendarDateOf(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : localDateStamp(value);
  const m = DATE_RE.exec(String(value).trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** FY label of a calendar date, or null when the value is not a date. */
export function tryFinancialYearOf(value: unknown): string | null {
  const date = calendarDateOf(value);
  if (!date) return null;
  const [y, m] = date.split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** FY label of a calendar date; a 422 when the value is not a date. */
export function financialYearOf(value: unknown): string {
  const fy = tryFinancialYearOf(value);
  if (!fy) throw ValidationError('Invalid date.', [{ field: 'date', message: 'Use YYYY-MM-DD.' }]);
  return fy;
}

/** FY of today (local server date). */
export function currentFinancialYear(now: Date = new Date()): string {
  return financialYearOf(now);
}

/** True for a well-formed label whose two halves are consecutive years ('2026-27'). */
export function isFinancialYearLabel(value: unknown): value is string {
  const m = LABEL_RE.exec(String(value ?? ''));
  if (!m) return false;
  return (Number(m[1]) + 1) % 100 === Number(m[2]);
}

/** First day of the FY ('2026-27' -> '2026-04-01'). */
export function financialYearStart(fy: string): string {
  if (!isFinancialYearLabel(fy)) throw ValidationError(`Invalid financial year '${fy}'.`, [{ field: 'financialYear', message: 'Use YYYY-YY, e.g. 2026-27.' }]);
  return `${fy.slice(0, 4)}-04-01`;
}

/** Last day of the FY ('2026-27' -> '2027-03-31'). */
export function financialYearEnd(fy: string): string {
  if (!isFinancialYearLabel(fy)) throw ValidationError(`Invalid financial year '${fy}'.`, [{ field: 'financialYear', message: 'Use YYYY-YY, e.g. 2026-27.' }]);
  return `${Number(fy.slice(0, 4)) + 1}-03-31`;
}

/** The FY before ('2026-27' -> '2025-26'). */
export function previousFinancialYear(fy: string): string {
  const start = Number(financialYearStart(fy).slice(0, 4)) - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** 'FY 2026-27' for messages and prints. */
export function fyDisplay(fy: string | null | undefined): string {
  return fy ? `FY ${fy}` : '';
}

/** '01-Apr-2026 .. 31-Mar-2027' for messages. */
export function fyRangeText(fy: string): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fmt = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number);
    return `${String(d).padStart(2, '0')}-${months[m - 1]}-${y}`;
  };
  return `${fmt(financialYearStart(fy))} .. ${fmt(financialYearEnd(fy))}`;
}

/**
 * Refuses a document date outside the FY its number belongs to (the DB enforces the same rule
 * with chk_indent_fy / chk_po_fy / chk_grn_fy; this gives the user a readable 422 first).
 */
export function assertDateInFinancialYear(date: unknown, fy: string, what: string, field = 'date'): void {
  const got = tryFinancialYearOf(date);
  if (got === fy) return;
  throw ValidationError(
    `The ${what} date must stay within FY ${fy} (${fyRangeText(fy)}), the year its number belongs to. ` +
      'Cancel this document and raise a new one dated in the other year.',
    [{ field, message: `Must be between ${fyRangeText(fy)}.` }],
  );
}
