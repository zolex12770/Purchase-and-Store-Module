/**
 * Reports & Statutory Registers (p3/reports): the shapes the /reports API sends and how a
 * register cell reads on screen. The server sends each column's type; nothing here guesses a
 * format from a column's name.
 */
import { count, formatIndian, money, qty } from './format';
import type { PageMeta } from './api';

export type ReportColumnType =
  | 'text' | 'code' | 'date' | 'datetime' | 'qty' | 'money' | 'rate' | 'int' | 'days' | 'pct' | 'status' | 'uom' | 'flag';

export interface ReportColumn {
  key: string;
  label: string;
  type: ReportColumnType;
  total?: boolean;
  unitKey?: string;
}

export type ReportGroupKey = 'purchase' | 'store' | 'job-work';

export interface ReportCatalogEntry {
  key: string;
  group: ReportGroupKey;
  groupLabel: string;
  title: string;
  description: string;
  source: string;
  date: { label: string; defaultMonthToDate: boolean } | null;
  searchHint: string;
  filters: { param: string; label: string; options: { value: string; label: string }[] }[];
  /** Typed "contains" filters the register's columns carry (document no, supplier, job worker …); absent on an older server. */
  dimensions?: { param: string; label: string }[];
  columns: ReportColumn[];
  notes: string[];
  emptyNote: string | null;
  viewRights: string[];
  exportRights: string[];
  canExport: boolean;
}

export interface ReportCatalogMeta {
  total: number;
  visible: number;
  groups: { key: ReportGroupKey; label: string; total: number; visible: number }[];
  statusWords: Record<string, string>;
}

export interface ReportPageMeta extends PageMeta {
  report: ReportCatalogEntry;
  columns: ReportColumn[];
  totals: Record<string, string | number | null>;
  notes: string[];
  filters: { fromDate: string | null; toDate: string | null; defaultPeriod: boolean; search: string | null; [param: string]: unknown };
  appliedFilters: string[];
  generatedAt: string;
}

export type ReportRow = Record<string, unknown> & { row_id?: string };

/** Rows the server refuses to put in one copy (backend reports/export.ts). */
export const EXPORT_ROW_CAPS = { xlsx: 25_000, pdf: 2_000, csv: 200_000 } as const;
export type ExportFormat = keyof typeof EXPORT_ROW_CAPS;

const NUMERIC: ReadonlySet<ReportColumnType> = new Set(['qty', 'money', 'rate', 'int', 'days', 'pct']);
export const isNumericColumn = (c: Pick<ReportColumn, 'type'>): boolean => NUMERIC.has(c.type);

const isBlank = (v: unknown): boolean => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

const dmy = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** A status code in words: the server's list first, then sentence case ("PARTIALLY_RECEIVED" -> "Partially received"). */
export function statusWords(value: unknown, words: Record<string, string> = {}): string {
  if (isBlank(value)) return '—';
  const s = String(value);
  const code = s.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (words[code]) return words[code];
  if (/^[A-Z0-9_]+$/.test(s)) return s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');
  return s;
}

/** The text of one cell, as the Excel and PDF copies print it. Blank (not recorded) is "—". */
export function reportCellText(value: unknown, c: Pick<ReportColumn, 'type'>, words: Record<string, string> = {}): string {
  if (isBlank(value)) return '—';
  const s = String(value);
  switch (c.type) {
    case 'date': return /^\d{4}-\d{2}-\d{2}$/.test(s) ? dmy(s) : s;
    case 'datetime': return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s) ? `${dmy(s.slice(0, 10))} ${s.slice(11)}` : s;
    case 'money': return Number.isFinite(Number(s)) ? money(s) : s;
    case 'rate': return Number.isFinite(Number(s)) ? formatIndian(s, 2) : s;
    case 'qty': return Number.isFinite(Number(s)) ? qty(s, 3) : s;
    case 'int': case 'days': return Number.isFinite(Number(s)) ? count(s) : s;
    case 'pct': return Number.isFinite(Number(s)) ? `${Number(s).toFixed(2)}%` : s;
    case 'flag': return value === true || s === 't' || s === 'true' ? 'Yes' : 'No';
    case 'status': return statusWords(value, words);
    default: return s;
  }
}

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

const TONES: Record<string, StatusTone> = {
  APPROVED: 'success', COMPLETED: 'success', CLOSED: 'success', POSTED: 'success', ISSUED: 'success', FULLY_ISSUED: 'success',
  FULLY_ORDERED: 'success', QC_PASSED: 'success', ACCEPTED_WITH_DEVIATION: 'success', NORMAL: 'success', FIFO_FOLLOWED: 'success',
  FULLY_RETURNED: 'success', WITHIN_LIMIT: 'success', FAST_MOVING: 'success',
  OPEN: 'info', DRAFT: 'neutral', NOT_APPLICABLE: 'neutral',
  PENDING_APPROVAL: 'warning', PENDING_QC: 'warning', QC_IN_PROGRESS: 'warning', ON_HOLD: 'warning', PARTIALLY_RECEIVED: 'warning',
  PARTIALLY_ORDERED: 'warning', PARTIALLY_ISSUED: 'warning', AWAITING_HOD: 'warning', AWAITING_ISSUE: 'warning', AWAITING_RECEIPT: 'warning',
  PENDING: 'warning', BELOW_REORDER: 'warning', AT_OR_BELOW_REORDER: 'warning', APPROACHING: 'warning', SLOW_MOVING: 'warning',
  EXCESS: 'warning', SHORT_CLOSED: 'warning',
  REJECTED: 'danger', CANCELLED: 'danger', REVERSED: 'danger', QC_FAILED: 'danger', OVERDUE: 'danger', EXCEEDED: 'danger',
  CRITICAL: 'danger', NEGATIVE_STOCK: 'danger', ZERO_STOCK: 'danger', BELOW_MINIMUM: 'danger', OLDER_LOT_AVAILABLE: 'danger',
  UNKNOWN_LOT: 'danger', CLOSED_WITH_SHORTFALL: 'danger', NON_MOVING: 'neutral',
};

export function statusTone(value: unknown): StatusTone {
  if (isBlank(value)) return 'neutral';
  return TONES[String(value).trim().toUpperCase().replace(/[\s-]+/g, '_')] ?? 'neutral';
}

export interface ReportFilterState {
  fromDate: string;
  toDate: string;
  search: string;
  options: Record<string, string>;
  /** Typed dimension filters by param (owner, 2-Dec: the common filters on every tab). */
  dims?: Record<string, string>;
}

type QueryEntry = Pick<ReportCatalogEntry, 'date' | 'filters'> & Partial<Pick<ReportCatalogEntry, 'dimensions'>>;

/**
 * The query the page, its totals and the export all send: only what this register takes
 * (dates only on a dated register, option filters only among the ones it offers).
 */
export function reportQuery(entry: QueryEntry, f: ReportFilterState): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (entry.date) {
    out.fromDate = f.fromDate || undefined;
    out.toDate = f.toDate || undefined;
  }
  out.search = f.search.trim() || undefined;
  for (const filter of entry.filters) {
    const v = f.options[filter.param];
    if (v && filter.options.some((o) => o.value === v)) out[filter.param] = v;
  }
  // Only the dimensions this register offers: the server refuses one its rows cannot answer.
  for (const d of entry.dimensions ?? []) {
    const v = f.dims?.[d.param]?.trim();
    if (v) out[d.param] = v;
  }
  return out;
}

/** True when the reader narrowed the register (dates, search or an option). */
export function hasUserFilters(entry: QueryEntry, f: ReportFilterState): boolean {
  const q = reportQuery(entry, f);
  return Object.values(q).some((v) => v !== undefined);
}
