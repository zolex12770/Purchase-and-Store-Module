/**
 * p17-dash: UOM-aware quantity formatting.
 *
 * Quantities across different units (Kg, Nos, Mtr, Ltr) must never be blindly summed
 * into one unitless figure on dashboards or list totals. Backend endpoints return
 * `byUom` / `uom_totals` arrays; these helpers format them consistently with a
 * readable inline summary and full tooltip breakdown.
 */
import { numberCompact, qty, toShortUom } from './format';

export interface UomTotalRow {
  uomId?: number | null;
  uom?: string | null;
  [measure: string]: string | number | null | undefined;
}

export interface FormatUomOptions {
  /** Maximum number of units shown inline before "+N more" (default 2). */
  maxInline?: number;
  /** Compact numerals (12.5 K) for tight KPI tiles instead of exact Indian-grouped qty. */
  compact?: boolean;
  /** Value returned when all entries are 0 or empty (default '0'). */
  fallback?: string;
}

function unitLabel(raw: string | null | undefined): string {
  const short = toShortUom(raw);
  return short === '—' ? 'Unspecified' : short;
}

function nonZeroEntries(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure: string,
): { unit: string; value: number; raw: string | number }[] {
  if (!rows || rows.length === 0) return [];
  const out: { unit: string; value: number; raw: string | number }[] = [];
  for (const row of rows) {
    const raw = row[measure];
    const num = Number(raw ?? 0);
    if (!Number.isFinite(num) || Math.abs(num) < 1e-9) continue;
    out.push({ unit: unitLabel(row.uom), value: num, raw: raw as string | number });
  }
  return out;
}

/**
 * Formats an array of UOM buckets as e.g. `"150 Nos · 42.5 Kg"` or
 * `"150 Nos · 42.5 Kg +2 more"`. Returns `fallback` (default `'0'`) if empty.
 */
export function formatUomTotals(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure = 'qty',
  options?: FormatUomOptions,
): string {
  const maxInline = options?.maxInline ?? 2;
  const compact = options?.compact ?? false;
  const fallback = options?.fallback ?? '0';
  const entries = nonZeroEntries(rows, measure);
  if (entries.length === 0) return fallback;

  const fmtNum = (raw: string | number) => (compact ? numberCompact(raw) : qty(raw));
  const shown = entries.slice(0, maxInline).map((e) => `${fmtNum(e.raw)} ${e.unit}`);
  const extra = entries.length - shown.length;
  return extra > 0 ? `${shown.join(' · ')} +${extra} more` : shown.join(' · ');
}

/** Full multi-unit breakdown for tooltips / tile subtitles. */
export function formatUomTooltip(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure = 'qty',
): string | undefined {
  const entries = nonZeroEntries(rows, measure);
  if (entries.length === 0) return undefined;
  return entries.map((e) => `${qty(e.raw)} ${e.unit}`).join(' · ');
}

/**
 * Filters out corrupt/junk sheet imports in lookup UOM lists (e.g. `#REF!`,
 * Excel serial/date artifacts like `09-01-00`, pure numbers like `1`, `12`)
 * while preserving every genuine unit of measure.
 */
export function isUsableUom(name: string | null | undefined): boolean {
  if (!name) return false;
  const s = name.trim();
  if (!s || s.length > 24) return false;
  if (s.startsWith('#')) return false;
  if (/^[\d\s./-]+$/.test(s)) return false;
  if (/^\d{2}-\d{2}-\d{2,4}$/.test(s)) return false;
  return /[a-zA-Z]/.test(s);
}
