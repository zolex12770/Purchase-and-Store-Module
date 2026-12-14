/**
 * The register engine: one compiled relation per request, read three ways (page, count and
 * totals, export) so the screen, its totals and the Excel / PDF copies always hold the same rows.
 *
 *   - Dates: From / To are inclusive calendar dates (IST); YYYY-MM-DD or DD/MM/YYYY.
 *   - Search: case-insensitive "contains" over the register's own columns (LIKE wildcards escaped).
 *   - Option filters: a value must be one the register offers (never interpolated).
 *   - Dimension filters (owner, 2-Dec: the common filters on every tab): document no, supplier,
 *     job worker, department, employee / requested by and item, each offered where the register's
 *     columns carry it and matched as "contains" over those columns; all filters combine with AND.
 *   - Totals: over every matching row; a quantity total only when the rows share one unit.
 */
import { query, queryOne } from '../../db/index.js';
import { ValidationError } from '../../core/errors.js';
import { kolkataToday } from '../../core/http.js';
import { loadCompanySettings } from '../../domain/company.js';
import { PURCHASE_REGISTERS } from './registers-purchase.js';
import { STORE_REGISTERS } from './registers-store.js';
import { JOBWORK_REGISTERS } from './registers-jobwork.js';
import { GROUP_LABELS, GROUP_ORDER, type BuildContext, type ReportColumn, type ReportDef, type ReportFacts, type ReportGroup } from './types.js';

export const REGISTERS: ReportDef[] = [...PURCHASE_REGISTERS, ...STORE_REGISTERS, ...JOBWORK_REGISTERS];
const BY_KEY = new Map(REGISTERS.map((d) => [d.key, d]));

export function registerByKey(key: string): ReportDef | undefined {
  return BY_KEY.get(key);
}

export const MAX_PAGE_SIZE = 200;
export const MAX_SEARCH_LENGTH = 100;

export const canView = (def: ReportDef, perms: ReadonlySet<string>): boolean => def.view.some((p) => perms.has(p));
export const canExport = (def: ReportDef, perms: ReadonlySet<string>): boolean =>
  canView(def, perms) && def.exportRights.some((p) => perms.has(p));

/* ── Catalog ───────────────────────────────────────────────────────────────── */

/**
 * The common dimensions and the register columns each reads. A register offers a dimension when
 * it has one of the columns (a fixed list from this module, never from input), so nothing is
 * offered that its rows cannot answer.
 */
export const REPORT_DIMENSIONS: readonly { param: string; label: string; keys: readonly string[] }[] = [
  {
    param: 'docNo', label: 'Document no',
    keys: ['indent_no', 'po_no', 'grn_no', 'requisition_no', 'issue_no', 'challan_no', 'dc_no', 'doc_no', 'gate_pass_no',
      'receipt_no', 'reference_no', 'mln_no', 'invoice_no', 'delivery_challan_no', 'against_doc', 'last_po_no', 'ref', 'unique_code'],
  },
  { param: 'supplier', label: 'Supplier', keys: ['supplier_name', 'supplier_code', 'last_supplier'] },
  { param: 'jobWorker', label: 'Job worker', keys: ['job_worker', 'vendor_name'] },
  { param: 'department', label: 'Department', keys: ['department', 'department_name'] },
  {
    param: 'employee', label: 'Employee / requested by',
    keys: ['requested_by', 'employee_code', 'issued_to', 'issued_by', 'entered_by', 'inspector_name', 'hod', 'verified_by_name'],
  },
  { param: 'item', label: 'Item code / description', keys: ['item_code', 'item_description', 'item_name'] },
];

/** The dimensions `def` offers, each with the columns of `def` it searches. */
export function reportDimensions(def: Pick<ReportDef, 'columns'>): { param: string; label: string; keys: string[] }[] {
  const have = new Set(def.columns.map((c) => c.key));
  return REPORT_DIMENSIONS
    .map((d) => ({ param: d.param, label: d.label, keys: d.keys.filter((k) => have.has(k)) }))
    .filter((d) => d.keys.length > 0);
}

export interface CatalogEntry {
  key: string;
  group: ReportGroup;
  groupLabel: string;
  title: string;
  description: string;
  source: string;
  date: { label: string; defaultMonthToDate: boolean } | null;
  searchHint: string;
  filters: { param: string; label: string; options: { value: string; label: string }[] }[];
  /** The typed "contains" filters this register offers (REPORT_DIMENSIONS). */
  dimensions: { param: string; label: string }[];
  columns: ReportColumn[];
  notes: string[];
  emptyNote: string | null;
  viewRights: string[];
  exportRights: string[];
  canExport: boolean;
}

export function catalogEntry(def: ReportDef, perms: ReadonlySet<string>): CatalogEntry {
  return {
    key: def.key,
    group: def.group,
    groupLabel: GROUP_LABELS[def.group],
    title: def.title,
    description: def.description,
    source: def.source,
    date: def.date ? { label: def.date.label, defaultMonthToDate: Boolean(def.date.defaultMonthToDate) } : null,
    searchHint: def.searchHint,
    filters: (def.filters ?? []).map((f) => ({ param: f.param, label: f.label, options: f.options.map(({ value, label }) => ({ value, label })) })),
    dimensions: reportDimensions(def).map(({ param, label }) => ({ param, label })),
    columns: def.columns,
    notes: def.notes ?? [],
    emptyNote: def.emptyNote ?? null,
    viewRights: def.view,
    exportRights: def.exportRights,
    canExport: canExport(def, perms),
  };
}

export function catalogFor(perms: ReadonlySet<string>) {
  const visible = REGISTERS.filter((d) => canView(d, perms));
  return {
    entries: visible.map((d) => catalogEntry(d, perms)),
    meta: {
      total: REGISTERS.length,
      visible: visible.length,
      groups: GROUP_ORDER.map((g) => ({
        key: g,
        label: GROUP_LABELS[g],
        total: REGISTERS.filter((d) => d.group === g).length,
        visible: visible.filter((d) => d.group === g).length,
      })),
    },
  };
}

/* ── Filters ───────────────────────────────────────────────────────────────── */

export interface ReportFilter {
  search?: string;
  from?: string;
  to?: string;
  /** True when the period is the register's default (month to date), not the user's choice. */
  defaultPeriod?: boolean;
  options: Record<string, string>;
  /** Typed dimension filters by param (docNo, supplier …), only those the register offers. */
  dims?: Record<string, string>;
  page: number;
  pageSize: number;
}

/** YYYY-MM-DD, DD/MM/YYYY or DD-MM-YYYY -> YYYY-MM-DD, or null when it is not a real date. */
export function parseReportDate(raw: string): string | null {
  const s = raw.trim();
  let y: number; let m: number; let d: number;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else {
    match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s);
    if (!match) return null;
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export const toDmy = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

const first = (v: unknown): string | undefined => {
  const x = Array.isArray(v) ? v[0] : v;
  if (x === undefined || x === null) return undefined;
  const s = String(x).trim();
  return s === '' ? undefined : s;
};

export function parseReportQuery(def: ReportDef, q: Record<string, unknown>, opts: { paged?: boolean; now?: Date } = {}): ReportFilter {
  const issues: { field: string; message: string }[] = [];

  const search = first(q.search);
  if (search && search.length > MAX_SEARCH_LENGTH) issues.push({ field: 'search', message: `At most ${MAX_SEARCH_LENGTH} characters.` });

  const date = (field: string, ...names: string[]): string | undefined => {
    const raw = names.map((n) => first(q[n])).find((v) => v !== undefined);
    if (raw === undefined) return undefined;
    const iso = parseReportDate(raw);
    if (!iso) issues.push({ field, message: `"${raw}" is not a date. Use dd/mm/yyyy.` });
    return iso ?? undefined;
  };
  let from = date('fromDate', 'fromDate', 'from', 'dateFrom');
  let to = date('toDate', 'toDate', 'to', 'dateTo');
  let defaultPeriod = false;

  if (!def.date && (from || to)) {
    issues.push({ field: 'fromDate', message: `${def.title} shows balances as of now and has no date filter.` });
  }
  if (def.date?.defaultMonthToDate && issues.length === 0) {
    // A period register needs both ends: none given = this month to date (IST); an open end
    // runs to today, or from the first of the To date's month.
    if (!from && !to) {
      to = kolkataToday(opts.now);
      from = `${to.slice(0, 8)}01`;
      defaultPeriod = true;
    } else if (from && !to) {
      to = kolkataToday(opts.now);
    } else if (to && !from) {
      from = `${to.slice(0, 8)}01`;
    }
  }
  if (from && to && from > to) issues.push({ field: 'toDate', message: `The To date (${toDmy(to)}) is before the From date (${toDmy(from)}).` });

  const dims: Record<string, string> = {};
  const offered = new Set(reportDimensions(def).map((d) => d.param));
  for (const d of REPORT_DIMENSIONS) {
    const v = first(q[d.param]);
    if (v === undefined) continue;
    // A filter the register's rows cannot answer is refused, never ignored (it would look applied).
    if (!offered.has(d.param)) issues.push({ field: d.param, message: `${def.title} has no ${d.label.toLowerCase()} to filter on.` });
    else if (v.length > MAX_SEARCH_LENGTH) issues.push({ field: d.param, message: `At most ${MAX_SEARCH_LENGTH} characters.` });
    else dims[d.param] = v;
  }

  const options: Record<string, string> = {};
  for (const f of def.filters ?? []) {
    const v = first(q[f.param]);
    if (v === undefined) continue;
    if (!f.options.some((o) => o.value === v)) {
      issues.push({ field: f.param, message: `"${v}" is not one of: ${f.options.map((o) => o.value).join(', ')}.` });
    } else {
      options[f.param] = v;
    }
  }

  let page = 1;
  let pageSize = 25;
  if (opts.paged !== false) {
    const p = first(q.page);
    const ps = first(q.pageSize);
    if (p !== undefined) {
      page = Number(p);
      if (!Number.isInteger(page) || page < 1) issues.push({ field: 'page', message: 'Must be a whole number from 1.' });
    }
    if (ps !== undefined) {
      pageSize = Number(ps);
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
        issues.push({ field: 'pageSize', message: `Must be a whole number from 1 to ${MAX_PAGE_SIZE}.` });
      }
    }
  }

  if (issues.length > 0) throw ValidationError(issues.map((i) => i.message).join(' '), issues);
  return { search, from, to, defaultPeriod, options, dims, page, pageSize };
}

/* ── Compilation ───────────────────────────────────────────────────────────── */

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const daysBetween = (from: string, to: string): number =>
  Math.round((Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10)) - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / 86_400_000) + 1;

function project(c: ReportColumn): string {
  if (c.type === 'date') return `to_char(r.${c.key}, 'YYYY-MM-DD') AS ${c.key}`;
  if (c.type === 'datetime') return `to_char(r.${c.key} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS ${c.key}`;
  return `r.${c.key}`;
}

export interface CompiledReport {
  sql: { base: string; where: string; projection: string; orderBy: string };
  params: unknown[];
}

export function compileReport(def: ReportDef, f: ReportFilter, perms: ReadonlySet<string>, overdueDays: number): CompiledReport {
  const params: unknown[] = [];
  const p = (value: unknown): string => { params.push(value); return `$${params.length}`; };
  const range = (expr: string): string => {
    const conds: string[] = [];
    if (f.from) conds.push(`${expr} >= ${p(f.from)}::date`);
    if (f.to) conds.push(`${expr} <= ${p(f.to)}::date`);
    return conds.length ? `(${conds.join(' AND ')})` : 'TRUE';
  };
  const ctx: BuildContext = {
    p, range, from: f.from, to: f.to, perms, overdueDays,
    periodDays: f.from && f.to ? daysBetween(f.from, f.to) : undefined,
    options: f.options,
  };
  const base = def.base(ctx);

  const conds: string[] = [];
  if (def.date && !def.date.inBase && def.date.column) {
    const c = range(`r.${def.date.column}`);
    if (c !== 'TRUE') conds.push(c);
  }
  if (f.search) {
    const ph = p(`%${escapeLike(f.search.toLowerCase())}%`);
    const any = def.search.map((c) => `lower(COALESCE(r.${c}::text, '')) LIKE ${ph}`);
    if (def.searchExists) any.push(def.searchExists(ph));
    conds.push(`(${any.join(' OR ')})`);
  }
  for (const filter of def.filters ?? []) {
    const v = f.options[filter.param];
    const opt = v ? filter.options.find((o) => o.value === v) : undefined;
    if (opt) conds.push(`(${opt.where})`);
  }
  for (const d of reportDimensions(def)) {
    const v = f.dims?.[d.param];
    if (!v) continue;
    const ph = p(`%${escapeLike(v.toLowerCase())}%`);
    conds.push(`(${d.keys.map((k) => `lower(COALESCE(r.${k}::text, '')) LIKE ${ph}`).join(' OR ')})`);
  }
  return {
    sql: {
      base,
      where: conds.length ? `WHERE ${conds.join(' AND ')}` : '',
      projection: [...def.columns.map(project), 'r.id::text AS row_id'].join(', '),
      orderBy: def.orderBy,
    },
    params,
  };
}

/* ── Execution ─────────────────────────────────────────────────────────────── */

export async function overdueDaysSetting(): Promise<number> {
  const row = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'jobwork.overdue_days'");
  const v = Number(row?.value);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : 30;
}

export interface ReportSummary {
  total: number;
  totals: Record<string, string | number | null>;
  notes: string[];
}

async function summarise(def: ReportDef, c: CompiledReport, overdueDays: number): Promise<ReportSummary> {
  const totalCols = def.columns.filter((col) => col.total);
  const units = [...new Set(totalCols.map((col) => col.unitKey).filter((k): k is string => Boolean(k)))];
  const select = [
    'count(*)::int AS "__n"',
    ...totalCols.map((col) => `sum(r.${col.key}) AS "t_${col.key}"`),
    ...units.map((u) => `count(DISTINCT upper(btrim(COALESCE(r.${u}::text, ''))))::int AS "u_${u}"`),
    ...Object.entries(def.facts ?? {}).map(([alias, expr]) => `${expr} AS "f_${alias}"`),
  ];
  const row = await queryOne<Record<string, unknown>>(
    `SELECT ${select.join(', ')} FROM (${c.sql.base}) r ${c.sql.where}`,
    c.params,
  );
  const total = Number(row?.__n ?? 0);
  const totals: Record<string, string | number | null> = {};
  const notes = [...(def.notes ?? [])];
  const mixed = new Set<string>();
  for (const u of units) if (Number(row?.[`u_${u}`] ?? 0) > 1) mixed.add(u);
  for (const col of totalCols) {
    const v = row?.[`t_${col.key}`];
    totals[col.key] = col.unitKey && mixed.has(col.unitKey) ? null : v === undefined || v === null ? null : (v as string | number);
  }
  if (mixed.size > 0 && total > 0) {
    notes.push('These rows are in more than one unit, so their quantities are not added up: filter to one item or unit to see quantity totals.');
  }
  const facts: ReportFacts = {};
  for (const alias of Object.keys(def.facts ?? {})) {
    const v = row?.[`f_${alias}`];
    facts[alias] = v === null || v === undefined ? null : Number(v);
  }
  if (def.globalFacts) {
    const g = await queryOne<Record<string, unknown>>(def.globalFacts);
    for (const [k, v] of Object.entries(g ?? {})) facts[k] = v === null || v === undefined ? null : Number(v);
  }
  if (def.factNotes) notes.push(...def.factNotes(facts, total, { overdueDays }));
  if (def.statutory) {
    const company = await loadCompanySettings();
    if (!company.gstNo.trim()) notes.push('The company GSTIN is not set in Settings > Company, so this register and its Excel / PDF copies carry none.');
  }
  return { total, totals, notes };
}

export interface ReportPage extends ReportSummary {
  rows: Record<string, unknown>[];
}

export async function runReportPage(def: ReportDef, f: ReportFilter, perms: ReadonlySet<string>): Promise<ReportPage> {
  const overdueDays = await overdueDaysSetting();
  const c = compileReport(def, f, perms, overdueDays);
  const summary = await summarise(def, c, overdueDays);
  const n = c.params.length;
  const rows = await query<Record<string, unknown>>(
    `SELECT ${c.sql.projection} FROM (${c.sql.base}) r ${c.sql.where} ORDER BY ${c.sql.orderBy} LIMIT $${n + 1} OFFSET $${n + 2}`,
    [...c.params, f.pageSize, (f.page - 1) * f.pageSize],
  );
  return { ...summary, rows };
}

/**
 * Every matching row, in the screen's order, or a refusal when there are more than `cap`
 * (an export is complete or not made: it never stops silently).
 */
export async function runReportExport(def: ReportDef, f: ReportFilter, perms: ReadonlySet<string>, cap: number, what: string): Promise<ReportPage> {
  const overdueDays = await overdueDaysSetting();
  const c = compileReport(def, f, perms, overdueDays);
  const summary = await summarise(def, c, overdueDays);
  if (summary.total > cap) {
    throw ValidationError(
      `${def.title}: ${summary.total.toLocaleString('en-IN')} rows match these filters, more than the ${cap.toLocaleString('en-IN')} a ${what} can hold. Narrow the dates or search and export again.`,
    );
  }
  const rows = await query<Record<string, unknown>>(
    `SELECT ${c.sql.projection} FROM (${c.sql.base}) r ${c.sql.where} ORDER BY ${c.sql.orderBy} LIMIT ${cap + 1}`,
    c.params,
  );
  if (rows.length !== summary.total) {
    // The data changed between the two reads (a sync ran): say so rather than send a copy whose
    // row count disagrees with its own header.
    throw ValidationError(`${def.title} changed while it was being exported (${summary.total} rows counted, ${rows.length} read). Export again.`);
  }
  return { ...summary, rows };
}

/** The filters as applied, in words, for the screen and the exported copies. */
export function describeFilters(def: ReportDef, f: ReportFilter): string[] {
  const out: string[] = [];
  if (def.date) {
    if (f.from || f.to) {
      out.push(`${def.date.label}: ${f.from ? toDmy(f.from) : 'start'} to ${f.to ? toDmy(f.to) : 'today'}${f.defaultPeriod ? ' (this month to date)' : ''}`);
    } else {
      out.push(`${def.date.label}: all dates`);
    }
  } else {
    out.push('As of now (current balances)');
  }
  for (const filter of def.filters ?? []) {
    const v = f.options[filter.param];
    const opt = v ? filter.options.find((o) => o.value === v) : undefined;
    if (opt) out.push(`${filter.label}: ${opt.label}`);
  }
  for (const d of reportDimensions(def)) {
    const v = f.dims?.[d.param];
    if (v) out.push(`${d.label} contains "${v}"`);
  }
  if (f.search) out.push(`Search: "${f.search}"`);
  return out;
}
