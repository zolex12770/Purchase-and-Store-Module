/**
 * Cell values a Google Sheet shows when a formula has no real value to show.
 *
 * The live Item Master's "Indent Type" column is a VLOOKUP over an IMPORTRANGE. When the sync
 * read the tab while Google was still fetching the imported range, every such cell read as
 * "Loading..." ("Loading... (Loading data…)" with the error note), and an item the lookup does
 * not find reads as "#N/A" ("#N/A (Did not find value '1161070001' in VLOOKUP evaluation.)").
 * Until 2026-12-01 the sync stored that text as a real value: it created 1,455 Indent Type
 * master rows named after error messages and filed 3,040 active items under them.
 *
 * Neither is data. A sheet error or a loading placeholder means "this value is not available
 * right now": the sync must never turn it into a master value, and must never let it replace a
 * value the ERP already holds (owner rule: never overwrite a valid value with a blank or a
 * temporarily unavailable one).
 */

/** Google Sheets error values (as shown, optionally followed by Google's note in brackets). */
const SHEET_ERROR = /^#(N\/A|REF!|VALUE!|NAME\?|DIV\/0!|NUM!|NULL!|ERROR!|SPILL!|CALC!|N\/A!)/i;

/** "Loading...", "Loading…", "Loading... (Loading data…)" — an IMPORTRANGE / IMPORTDATA still fetching. */
const SHEET_LOADING = /^loading(\.\.\.|…)/i;

export type UnavailableKind = 'ERROR' | 'LOADING';

/** Why a cell has no usable value, or null when the cell holds a real (or blank) value. */
export function unavailableCellKind(value: string | null | undefined): UnavailableKind | null {
  const v = (value ?? '').trim();
  if (!v) return null;
  if (SHEET_ERROR.test(v)) return 'ERROR';
  if (SHEET_LOADING.test(v)) return 'LOADING';
  return null;
}

/** True for a sheet error value or a loading placeholder. */
export function isUnavailableCell(value: string | null | undefined): boolean {
  return unavailableCellKind(value) !== null;
}

/**
 * SQL condition (PostgreSQL regex) matching the same values in a text column, for migrations and
 * reports. `column` must be a trusted identifier.
 */
export function unavailableValueSql(column: string): string {
  return `(${column} ~* '^#(N/A|REF!|VALUE!|NAME\\?|DIV/0!|NUM!|NULL!|ERROR!|SPILL!|CALC!)' OR ${column} ~* '^loading(\\.\\.\\.|…)')`;
}
