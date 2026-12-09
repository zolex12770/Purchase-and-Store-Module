/**
 * The Indian financial year (1 April - 31 March) of a document, as 'YYYY-YY' (backend
 * domain/financial-year.ts, migration 120). Numbers restart every 1 April, so a PO number alone
 * does not name one purchase order: Z/RM/00275 of 25-Feb-2026 (FY 2025-26) and of 13-Nov-2026
 * (FY 2026-27) are two. A picker shows the year beside the number and selects by id.
 */
import { toDateInput } from './format';

/** FY of a date ('2026-03-31' -> '2025-26', '2026-04-01' -> '2026-27'), read as the date shown; null when unreadable. */
export function fyLabelOf(value: string | Date | null | undefined): string | null {
  const iso = toDateInput(value ?? null);
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(iso);
  if (!m) return null;
  const start = Number(m[2]) < 4 ? Number(m[1]) - 1 : Number(m[1]);
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** The document's FY: the server's financial_year when it sends one, else the FY of its date. */
export function docFyOf(row: { financial_year?: string | null; po_date?: string | Date | null }): string | null {
  return (row.financial_year && row.financial_year.trim()) || fyLabelOf(row.po_date ?? null);
}
