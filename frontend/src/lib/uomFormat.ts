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
  /** Maximum number of units shown inline (defaults to Infinity — never hides UOMs behind "+N more"). */
  maxInline?: number;
  /** Compact numerals (12.5 K) for tight KPI tiles instead of exact Indian-grouped qty. */
  compact?: boolean;
  /** Value returned when all entries are 0 or empty (default '0'). */
  fallback?: string;
}

export interface UomBreakdownEntry {
  unit: string;
  value: number;
  raw: string | number;
  formatted: string;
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

/** Structured per-UOM breakdown list for rendering separate UOM chips without mixing units. */
export function uomBreakdown(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure = 'qty',
  options?: { compact?: boolean },
): UomBreakdownEntry[] {
  const compact = options?.compact ?? false;
  const fmtNum = (raw: string | number) => (compact ? numberCompact(raw) : qty(raw));
  return nonZeroEntries(rows, measure).map((e) => ({
    ...e,
    formatted: fmtNum(e.raw),
  }));
}

/**
 * Formats an array of UOM buckets as e.g. `"150 Nos · 42.5 Kg · 40 Mtr"`.
 * Shows every non-zero unit clearly by default without hiding figures behind `+ more`.
 */
export function formatUomTotals(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure = 'qty',
  options?: FormatUomOptions,
): string {
  const maxInline = options?.maxInline ?? Infinity;
  const fallback = options?.fallback ?? '0';
  const entries = uomBreakdown(rows, measure, { compact: options?.compact });
  if (entries.length === 0) return fallback;

  const shown = entries.slice(0, maxInline).map((e) => `${e.formatted} ${e.unit}`);
  return shown.join(' · ');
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
