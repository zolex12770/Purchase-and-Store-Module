/**
 * Item Master tab <-> ERP item master: reconciliation and the Indent Type backfill plan.
 *
 * Pure functions over (a) the tab as read — a grid of trimmed strings, header first, the
 * shape the sync's readSheet returns — with the sync's own column map, and (b) the ERP's
 * non-deleted items. Nothing here reads Google or the database, so every number in the
 * report is computed from what was actually read, and the tests drive it directly.
 *
 * Rules taken from the sync (google-sync/engine.ts syncItemRow), so the report describes
 * what the sync does, not a second interpretation of the sheet:
 *   - an item is keyed by its code, trimmed and upper-cased;
 *   - the FIRST row of a code wins; a later row with the same code is a duplicate;
 *   - the description is the "Item Description" cell, else the "Item Name" cell;
 *   - lookup values (groups, unit, indent type ...) match an ERP value by name or code,
 *     case-insensitively;
 *   - a unit that is not a word (a cell Google re-rendered as a date: "31-12-99") is refused.
 *
 * Indent Type truth (owner, 2026-11-29): an item's Indent Type is the tab's "Indent Type"
 * cell. A blank cell means the sheet does not classify the item — it is never derived from
 * the description, the group or the inventory category.
 */
import crypto from 'node:crypto';
import Decimal from 'decimal.js';
import { parseNumericInput } from './money.js';

/* ── Input shapes ───────────────────────────────────────────────────────────── */

/** One column of the sync mapping (google_sheet_mappings.column_map). */
export interface SheetColumnSpec {
  field: string;
  headers: string[];
  required?: boolean;
  lookup?: string;
  numeric?: boolean;
}

export type IndentTypeSource = 'SHEET' | 'MANUAL' | null;

/** An ERP item (deleted_at IS NULL) with its resolved labels, as the routes read it. */
export interface ErpItem {
  id: number;
  item_code: string;
  item_name: string;
  item_description: string;
  item_specification: string;
  hsn_code: string;
  rack_id: string;
  is_active: boolean;
  indent_type_id: number | null;
  indent_type_name: string | null;
  indent_type_source: IndentTypeSource;
  item_type_name: string | null;
  department_name: string | null;
  cost_centre_name: string | null;
  main_group_name: string | null;
  sub_main_group_name: string | null;
  uom_code: string | null;
  uom_name: string | null;
  min_stock: string | null;
  max_stock: string | null;
  reorder_level: string | null;
  reorder_qty: string | null;
  standard_rate: string | null;
  gst_rate: string | null;
  qc_required: boolean;
  /** items.lead_time_days (migration 068); null = none recorded. */
  lead_time_days?: number | null;
}

export interface IndentTypeLookup {
  id: number;
  code: string;
  name: string;
  is_active: boolean;
}

/* ── Parsing the tab ────────────────────────────────────────────────────────── */

export interface SheetItemRow {
  /** 1-based row number in the tab (the header is row 1). */
  rowNumber: number;
  code: string;
  /** Upper-case code: the key the sync matches items by. */
  key: string;
  /** Trimmed cell per mapped field; '' for a blank cell or a column the tab lacks. */
  values: Record<string, string>;
}

export interface SheetColumnInfo {
  field: string;
  label: string;
  /** The tab's header this field is read from, or null when the tab has none of its headers. */
  header: string | null;
  index: number | null;
  /** Rows (with an item code) whose cell is not blank. */
  filled: number;
  required: boolean;
}

export interface DuplicateCode {
  code: string;
  rows: number[];
  /** Mapped fields whose cells differ between the rows (the first row is the one used). */
  conflictingFields: string[];
}

export interface ParsedItemSheet {
  header: string[];
  /** Rows below the header, up to the last row with any content. */
  dataRows: number;
  blankRows: number;
  rowsWithoutCode: Array<{ rowNumber: number; preview: string }>;
  /** Every row that has an item code, repeats included, in sheet order. */
  rows: SheetItemRow[];
  /** The row the sync applies for each code (the first). */
  firstByKey: Map<string, SheetItemRow>;
  uniqueCodes: number;
  duplicates: DuplicateCode[];
  /** Codes Google rendered as a date (a typed "4-8-3" becomes 04-08-03): almost always a slip. */
  dateLikeCodes: Array<{ rowNumber: number; code: string }>;
  columns: SheetColumnInfo[];
  /** Headers of the tab that no field of the mapping reads (informational: never imported). */
  unmappedHeaders: string[];
  /** Required fields whose column is missing: the sync refuses the tab. */
  missingRequired: string[];
  present: Set<string>;
}

const FIELD_LABELS: Record<string, string> = {
  item_code: 'Item Code', item_name: 'Item Name', item_description: 'Item Description',
  item_specification: 'Item Specification', item_type: 'Item Type', department: 'Department',
  cost_centre: 'Cost Centre', main_group: 'Main Group', sub_main_group: 'Sub Main Group',
  hsn_code: 'HSN Code', source_date: 'Date', source_time: 'Time', indent_type: 'Indent Type',
  uom: 'Unit', min_stock: 'Min', max_stock: 'Max', reorder_level: 'Reorder Level',
  reorder_qty: 'Reorder Qty', is_active: 'Is Active', standard_rate: 'Rate', gst_rate: 'GST %',
  qc_required: 'QC Required', rack_id: 'Rack ID', lead_time_days: 'Lead Time (days)', status: 'Status',
};

export const fieldLabel = (field: string): string => FIELD_LABELS[field] ?? field;

const cellText = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());

/** The sync's column resolution (engine.resolveColumns): first header alias found, case-insensitive. */
export function resolveSheetColumns(header: string[], columns: SheetColumnSpec[]): Map<string, number> {
  const normalised = new Map<string, number>();
  header.forEach((h, i) => {
    const key = cellText(h).toLowerCase();
    if (key && !normalised.has(key)) normalised.set(key, i);
  });
  const map = new Map<string, number>();
  for (const col of columns) {
    for (const alias of col.headers) {
      const idx = normalised.get(alias.toLowerCase().trim());
      if (idx !== undefined) { map.set(col.field, idx); break; }
    }
  }
  return map;
}

export function parseItemMasterGrid(grid: unknown[][], columns: SheetColumnSpec[]): ParsedItemSheet {
  const header = (grid[0] ?? []).map(cellText);
  const colIndex = resolveSheetColumns(header, columns);
  const codeIdx = colIndex.get('item_code');

  // A trailing run of empty rows is grid padding, not data.
  let last = grid.length - 1;
  while (last >= 1 && !(grid[last] ?? []).some((c) => cellText(c) !== '')) last -= 1;
  const body = grid.slice(1, last + 1);

  const rows: SheetItemRow[] = [];
  const rowsWithoutCode: ParsedItemSheet['rowsWithoutCode'] = [];
  let blankRows = 0;
  const filled = new Map<string, number>();

  body.forEach((raw, i) => {
    const r = raw ?? [];
    const rowNumber = i + 2;
    if (!r.some((c) => cellText(c) !== '')) { blankRows += 1; return; }
    const code = codeIdx === undefined ? '' : cellText(r[codeIdx]);
    if (!code) {
      rowsWithoutCode.push({ rowNumber, preview: r.map(cellText).filter(Boolean).slice(0, 4).join(' | ').slice(0, 160) });
      return;
    }
    const values: Record<string, string> = {};
    for (const col of columns) {
      const idx = colIndex.get(col.field);
      values[col.field] = idx === undefined ? '' : cellText(r[idx]);
      if (values[col.field] !== '') filled.set(col.field, (filled.get(col.field) ?? 0) + 1);
    }
    rows.push({ rowNumber, code, key: code.toUpperCase(), values });
  });

  const firstByKey = new Map<string, SheetItemRow>();
  const repeats = new Map<string, SheetItemRow[]>();
  for (const row of rows) {
    const first = firstByKey.get(row.key);
    if (!first) { firstByKey.set(row.key, row); continue; }
    const list = repeats.get(row.key) ?? [first];
    list.push(row);
    repeats.set(row.key, list);
  }
  const duplicates: DuplicateCode[] = [...repeats.values()].map((list) => {
    const fields = columns.map((c) => c.field).filter((f) => f !== 'item_code');
    const conflictingFields = fields.filter((f) => new Set(list.map((r) => r.values[f] ?? '')).size > 1).map(fieldLabel);
    return { code: list[0]!.code, rows: list.map((r) => r.rowNumber), conflictingFields };
  });

  const dateLikeCodes = rows
    .filter((r) => /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(r.code))
    .map((r) => ({ rowNumber: r.rowNumber, code: r.code }));

  const mappedIdx = new Set(colIndex.values());
  const unmappedHeaders = header.filter((h, i) => h !== '' && !mappedIdx.has(i));

  return {
    header,
    dataRows: body.length,
    blankRows,
    rowsWithoutCode,
    rows,
    firstByKey,
    uniqueCodes: firstByKey.size,
    duplicates,
    dateLikeCodes,
    columns: columns.map((c) => {
      const idx = colIndex.get(c.field);
      return {
        field: c.field, label: fieldLabel(c.field), header: idx === undefined ? null : header[idx] ?? null,
        index: idx ?? null, filled: filled.get(c.field) ?? 0, required: Boolean(c.required),
      };
    }),
    unmappedHeaders,
    missingRequired: columns.filter((c) => c.required && !colIndex.has(c.field)).map((c) => fieldLabel(c.field)),
    present: new Set(colIndex.keys()),
  };
}

/* ── Value rules shared with the sync ───────────────────────────────────────── */

/** engine.looksLikeUnit: a unit of measure is a short word, never a date or a bare number. */
export function looksLikeUnit(value: string): boolean {
  return /^[A-Za-z][A-Za-z .\/-]{0,14}$/.test(value.trim());
}

/** The GST rates (percent) an item can carry. */
export const GST_SLABS = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40] as const;

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/**
 * A GST cell as a percentage. The tab's "GST% By HSN Code" column is formatted as a
 * percentage, so the sheet API's unformatted value of "18%" is 0.18: a fraction whose
 * hundredfold is a GST slab is that slab (0.1 and 0.25 stay: 10 % and 25 % are no slab).
 * A value that is no GST slab is refused (invalid), never rounded to one.
 */
export function parseGstPercent(raw: string): { value: number | null; invalid: boolean } {
  const text = raw.trim();
  if (text === '' || text === '-') return { value: null, invalid: false };
  const n = parseNumericInput(text);
  if (n === null) return { value: null, invalid: true };
  let v = round4(Number(n));
  if (!text.includes('%') && v > 0 && v < 1 && (GST_SLABS as readonly number[]).includes(round4(v * 100))) v = round4(v * 100);
  if (!(GST_SLABS as readonly number[]).includes(v)) return { value: null, invalid: true };
  return { value: v, invalid: false };
}

/** The longest lead time a cell may give (items_lead_time_days_chk, migration 068). */
export const MAX_LEAD_TIME_DAYS = 3650;

/**
 * The "Lead Time" cell (column T) as whole days. Accepted: a whole number ("7", 7 read
 * unformatted, "7.0") optionally followed by d / day / days ("7 days"). Everything else —
 * "2 weeks", "7-10", "ASAP", a fraction, a negative number, more than 3,650 — is refused
 * (invalid) and never converted or guessed: the item keeps its lead time and the cell is
 * reported. A blank cell (or "-") gives nothing (value null, not invalid).
 */
export function parseLeadTimeDays(raw: string): { value: number | null; invalid: boolean } {
  const text = raw.trim();
  if (text === '' || text === '-') return { value: null, invalid: false };
  const m = /^(\d+(?:\.0+)?)\s*(?:d|day|days)?$/i.exec(text);
  if (!m) return { value: null, invalid: true };
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 0 || n > MAX_LEAD_TIME_DAYS) return { value: null, invalid: true };
  return { value: n, invalid: false };
}

/**
 * The "QC Required" cell (column M). Yes / Y / True / 1 -> true; No / N / False / 0 -> false;
 * a blank cell gives nothing (null: the item keeps its setting); any other text is invalid
 * (reported, the item keeps its setting) — never read as "No".
 */
export function parseQcFlag(raw: string): { value: boolean | null; invalid: boolean } {
  const v = raw.trim().toLowerCase();
  if (v === '' || v === '-') return { value: null, invalid: false };
  if (['yes', 'y', 'true', '1', 'required'].includes(v)) return { value: true, invalid: false };
  if (['no', 'n', 'false', '0', 'not required'].includes(v)) return { value: false, invalid: false };
  return { value: null, invalid: true };
}

/* ── Reconciliation ─────────────────────────────────────────────────────────── */

export type MismatchKind =
  /** Both hold a value and they differ. */
  | 'DIFFERENT'
  /** The sheet holds a value the ERP does not have. */
  | 'MISSING_IN_ERP'
  /** The ERP holds a value the sheet's cell does not give (blank in the sheet). */
  | 'NOT_IN_SHEET'
  /** The sheet's cell cannot be imported (a date in Unit, a GST rate that is no slab, ...). */
  | 'INVALID_IN_SHEET'
  /** Same value, different capitals: the sync matches case-insensitively and keeps the ERP's spelling. */
  | 'CASE_ONLY';

export const MISMATCH_KINDS: readonly MismatchKind[] = ['DIFFERENT', 'MISSING_IN_ERP', 'NOT_IN_SHEET', 'INVALID_IN_SHEET', 'CASE_ONLY'];

export interface FieldMismatch {
  itemId: number;
  code: string;
  sheetRow: number;
  field: string;
  label: string;
  kind: MismatchKind;
  sheetValue: string;
  erpValue: string;
  note?: string;
}

interface FieldRule {
  field: string;
  kind: 'text' | 'lookup' | 'unit' | 'number' | 'gst' | 'flag' | 'leadtime' | 'status';
  erp: (e: ErpItem) => string;
  /** The sheet's value for the comparison (default: the field's own cell). */
  sheet?: (row: SheetItemRow) => string;
  /** A planning threshold: the ERP's 0 is "none set", the same as a blank cell. */
  zeroIsBlank?: boolean;
  /** Compared for every matched item, whether or not the tab has a column for it. */
  always?: boolean;
}

const num = (v: string | null): string => (v === null || v === undefined ? '' : String(v));

const FIELD_RULES: FieldRule[] = [
  { field: 'item_name', kind: 'text', erp: (e) => e.item_name ?? '' },
  {
    field: 'item_description', kind: 'text', erp: (e) => e.item_description ?? '',
    // The sync's description: the "Item Description" cell, else the "Item Name" cell.
    sheet: (r) => r.values.item_description || r.values.item_name || '',
  },
  { field: 'item_specification', kind: 'text', erp: (e) => e.item_specification ?? '' },
  { field: 'item_type', kind: 'lookup', erp: (e) => e.item_type_name ?? '' },
  { field: 'main_group', kind: 'lookup', erp: (e) => e.main_group_name ?? '' },
  { field: 'sub_main_group', kind: 'lookup', erp: (e) => e.sub_main_group_name ?? '' },
  { field: 'department', kind: 'lookup', erp: (e) => e.department_name ?? '' },
  { field: 'cost_centre', kind: 'lookup', erp: (e) => e.cost_centre_name ?? '' },
  { field: 'uom', kind: 'unit', erp: (e) => e.uom_code ?? '' },
  { field: 'hsn_code', kind: 'text', erp: (e) => e.hsn_code ?? '' },
  { field: 'indent_type', kind: 'lookup', erp: (e) => e.indent_type_name ?? '' },
  { field: 'rack_id', kind: 'text', erp: (e) => e.rack_id ?? '' },
  { field: 'gst_rate', kind: 'gst', erp: (e) => num(e.gst_rate) },
  { field: 'standard_rate', kind: 'number', erp: (e) => num(e.standard_rate) },
  { field: 'min_stock', kind: 'number', erp: (e) => num(e.min_stock), zeroIsBlank: true },
  { field: 'max_stock', kind: 'number', erp: (e) => num(e.max_stock), zeroIsBlank: true },
  { field: 'reorder_level', kind: 'number', erp: (e) => num(e.reorder_level), zeroIsBlank: true },
  { field: 'reorder_qty', kind: 'number', erp: (e) => num(e.reorder_qty), zeroIsBlank: true },
  { field: 'qc_required', kind: 'flag', erp: (e) => (e.qc_required ? 'Yes' : '') },
  { field: 'lead_time_days', kind: 'leadtime', erp: (e) => (e.lead_time_days === null || e.lead_time_days === undefined ? '' : String(e.lead_time_days)) },
  // Status: a code the tab lists is a live item of the Item Master. The tab has no
  // "Is Active" column, so the sync never switches an item back on: an ERP item that is
  // inactive while the tab lists it is reported here (never reactivated by this report).
  { field: 'status', kind: 'status', always: true, erp: (e) => (e.is_active ? 'Active' : 'Inactive') },
];

const sameNumber = (a: string, b: string): boolean => {
  try { return new Decimal(a).equals(new Decimal(b)); } catch { return false; }
};

/** One field of one item: the mismatch, or null when the sheet and the ERP agree. */
function compareField(rule: FieldRule, row: SheetItemRow, e: ErpItem): Omit<FieldMismatch, 'itemId' | 'code' | 'sheetRow' | 'field' | 'label'> | null {
  const sheetValue = (rule.sheet ? rule.sheet(row) : row.values[rule.field] ?? '').trim();
  const erpRaw = rule.erp(e).trim();

  switch (rule.kind) {
    case 'text':
    case 'lookup': {
      if (sheetValue === erpRaw) return null;
      if (!sheetValue) return { kind: 'NOT_IN_SHEET', sheetValue, erpValue: erpRaw };
      if (!erpRaw) return { kind: 'MISSING_IN_ERP', sheetValue, erpValue: erpRaw };
      if (sheetValue.toLowerCase() === erpRaw.toLowerCase()) {
        return rule.kind === 'lookup' ? { kind: 'CASE_ONLY', sheetValue, erpValue: erpRaw } : { kind: 'DIFFERENT', sheetValue, erpValue: erpRaw };
      }
      return { kind: 'DIFFERENT', sheetValue, erpValue: erpRaw };
    }
    case 'unit': {
      const erpName = (e.uom_name ?? '').trim();
      if (sheetValue && !looksLikeUnit(sheetValue)) {
        return { kind: 'INVALID_IN_SHEET', sheetValue, erpValue: erpRaw, note: 'Not a unit of measure (the cell holds a date or a number); the sync keeps the item\'s unit.' };
      }
      if (!sheetValue && !erpRaw) return null;
      if (!sheetValue) return { kind: 'NOT_IN_SHEET', sheetValue, erpValue: erpRaw };
      if (!erpRaw) return { kind: 'MISSING_IN_ERP', sheetValue, erpValue: erpRaw };
      // A unit is a code: "Nos" is the unit NOS (the sync resolves it so), not a difference.
      const s = sheetValue.toLowerCase();
      if (s === erpRaw.toLowerCase() || (erpName && s === erpName.toLowerCase())) return null;
      if (!looksLikeUnit(erpRaw)) {
        return { kind: 'DIFFERENT', sheetValue, erpValue: erpRaw, note: 'The ERP unit is not a unit of measure (an earlier import stored a date or a number).' };
      }
      return { kind: 'DIFFERENT', sheetValue, erpValue: erpRaw };
    }
    case 'number': {
      if (!sheetValue && !erpRaw) return null;
      if (!sheetValue && rule.zeroIsBlank && sameNumber(erpRaw, '0')) return null;
      const s = sheetValue ? parseNumericInput(sheetValue) : null;
      if (sheetValue && s === null) return { kind: 'INVALID_IN_SHEET', sheetValue, erpValue: erpRaw, note: 'Not a number.' };
      if (s === null) return { kind: 'NOT_IN_SHEET', sheetValue, erpValue: erpRaw };
      if (!erpRaw) return { kind: 'MISSING_IN_ERP', sheetValue, erpValue: erpRaw };
      return sameNumber(s, erpRaw) ? null : { kind: 'DIFFERENT', sheetValue, erpValue: erpRaw };
    }
    case 'gst': {
      const g = parseGstPercent(sheetValue);
      if (g.invalid) return { kind: 'INVALID_IN_SHEET', sheetValue, erpValue: erpRaw, note: `Not a GST rate (${GST_SLABS.join(', ')} %).` };
      if (g.value === null && !erpRaw) return null;
      if (g.value === null) return { kind: 'NOT_IN_SHEET', sheetValue, erpValue: erpRaw };
      if (!erpRaw) return { kind: 'MISSING_IN_ERP', sheetValue: `${g.value}`, erpValue: erpRaw };
      return sameNumber(String(g.value), erpRaw) ? null : { kind: 'DIFFERENT', sheetValue: `${g.value}`, erpValue: erpRaw };
    }
    case 'flag': {
      if (!sheetValue) return e.qc_required ? { kind: 'NOT_IN_SHEET', sheetValue, erpValue: 'Yes', note: 'The sheet cell is blank; the sync keeps the ERP setting.' } : null;
      const q = parseQcFlag(sheetValue);
      if (q.invalid) return { kind: 'INVALID_IN_SHEET', sheetValue, erpValue: e.qc_required ? 'Yes' : 'No', note: 'Not Yes or No; the sync keeps the ERP setting.' };
      return q.value === e.qc_required ? null : { kind: 'DIFFERENT', sheetValue, erpValue: e.qc_required ? 'Yes' : 'No' };
    }
    case 'leadtime': {
      const lt = parseLeadTimeDays(sheetValue);
      if (lt.invalid) return { kind: 'INVALID_IN_SHEET', sheetValue, erpValue: erpRaw, note: `Not a whole number of days (0-${MAX_LEAD_TIME_DAYS}); the sync keeps the ERP value.` };
      if (lt.value === null && !erpRaw) return null;
      if (lt.value === null) return { kind: 'NOT_IN_SHEET', sheetValue, erpValue: erpRaw, note: 'The sheet cell is blank; the sync keeps the ERP value.' };
      if (!erpRaw) return { kind: 'MISSING_IN_ERP', sheetValue: String(lt.value), erpValue: erpRaw };
      return Number(erpRaw) === lt.value ? null : { kind: 'DIFFERENT', sheetValue: String(lt.value), erpValue: erpRaw };
    }
    case 'status': {
      if (e.is_active) return null;
      return { kind: 'DIFFERENT', sheetValue: 'Listed in the sheet', erpValue: 'Inactive', note: 'The item is switched off in the ERP although the tab lists it; the sync does not switch it back on.' };
    }
    default:
      return null;
  }
}

export interface FieldSummary {
  field: string;
  label: string;
  /** The tab's header the field is read from; null when the tab has no such column (not compared). */
  header: string | null;
  compared: number;
  mismatches: number;
  byKind: Record<MismatchKind, number>;
}

export interface IndentTypeSummary {
  /** Lookup id; null for "Not classified". */
  id: number | null;
  name: string;
  isActive: boolean;
  /** Unique sheet codes (first rows) whose Indent Type cell names this type. */
  sheetItems: number;
  /** Active ERP items holding this type: what the indent form lists for it today. */
  erpActive: number;
  /** ... of which the sheet gives the same type. */
  erpMatchesSheet: number;
  /** ... of which the sheet row is blank and the type was set in the ERP by a user (MANUAL). */
  erpManual: number;
  /** ... of which the sheet row is blank and no source is recorded (the legacy guesses). */
  erpUnsourced: number;
  /** ... of which the sheet gives another type. */
  erpSheetDiffers: number;
  /** ... of which the item is not in the sheet. */
  erpNotInSheet: number;
}

export interface ErpOnlyItem {
  itemId: number;
  code: string;
  description: string;
  isActive: boolean;
  /** Indent, PO, GRN or requisition lines name it (filled in by the caller for these items only). */
  referenced?: boolean;
}

export interface MissingInErp {
  code: string;
  sheetRow: number;
  description: string;
  /** NOT_IN_ERP: no row at all; SOFT_DELETED: only removed (soft-deleted) rows carry the code. */
  state: 'NOT_IN_ERP' | 'SOFT_DELETED';
}

export interface ItemMasterComparison {
  erp: { nonDeleted: number; active: number; inactive: number; duplicateCodes: string[] };
  match: {
    /** Unique sheet codes with a non-deleted ERP item. */
    matched: number;
    matchedActive: number;
    matchedInactive: number;
    /** Unique sheet codes the ERP has no live item for. */
    missingInErp: number;
    /** Active ERP items whose code the sheet does not list. */
    extraActive: number;
    /** Inactive (switched-off, not deleted) ERP items whose code the sheet does not list. */
    extraInactive: number;
    /** Matched items whose every compared field agrees. */
    fullyMatching: number;
  };
  fields: FieldSummary[];
  indentTypes: IndentTypeSummary[];
  missing: MissingInErp[];
  extra: ErpOnlyItem[];
  mismatches: FieldMismatch[];
}

const emptyKinds = (): Record<MismatchKind, number> => ({
  DIFFERENT: 0, MISSING_IN_ERP: 0, NOT_IN_SHEET: 0, INVALID_IN_SHEET: 0, CASE_ONLY: 0,
});

/**
 * Compares the tab with the ERP. `softDeletedKeys` are the upper-case codes held only by
 * removed (soft-deleted) items — the caller reads them for the missing codes only.
 */
export function compareItemMaster(
  sheet: ParsedItemSheet,
  items: readonly ErpItem[],
  indentTypes: readonly IndentTypeLookup[],
  softDeletedKeys: ReadonlySet<string> = new Set(),
): ItemMasterComparison {
  const byKey = new Map<string, ErpItem[]>();
  for (const e of items) {
    const key = e.item_code.trim().toUpperCase();
    const list = byKey.get(key) ?? [];
    list.push(e);
    byKey.set(key, list);
  }
  const duplicateCodes = [...byKey.entries()].filter(([, l]) => l.length > 1).map(([, l]) => l[0]!.item_code);

  const rules = FIELD_RULES.filter((r) => r.always || sheet.present.has(r.field) || (r.field === 'item_description' && sheet.present.has('item_name')));
  const fields: FieldSummary[] = FIELD_RULES.map((r) => ({
    field: r.field, label: fieldLabel(r.field),
    header: r.always ? '(listed in the tab)' : sheet.columns.find((c) => c.field === r.field)?.header ?? null,
    compared: 0, mismatches: 0, byKind: emptyKinds(),
  }));
  const fieldOf = new Map(fields.map((f) => [f.field, f]));

  const mismatches: FieldMismatch[] = [];
  const missing: MissingInErp[] = [];
  let matchedActive = 0;
  let matchedInactive = 0;
  let fullyMatching = 0;

  for (const row of sheet.firstByKey.values()) {
    const live = byKey.get(row.key);
    if (!live || live.length === 0) {
      missing.push({
        code: row.code, sheetRow: row.rowNumber,
        description: row.values.item_description || row.values.item_name || '',
        state: softDeletedKeys.has(row.key) ? 'SOFT_DELETED' : 'NOT_IN_ERP',
      });
      continue;
    }
    // Two live ERP rows with one code: the sync updates one of them; both are compared.
    let clean = true;
    for (const e of live) {
      if (e.is_active) matchedActive += 1; else matchedInactive += 1;
      for (const rule of rules) {
        const f = fieldOf.get(rule.field)!;
        f.compared += 1;
        const m = compareField(rule, row, e);
        if (!m) continue;
        clean = false;
        f.mismatches += 1;
        f.byKind[m.kind] += 1;
        let note = m.note;
        if (rule.field === 'indent_type' && m.kind === 'NOT_IN_SHEET') {
          note = e.indent_type_source === 'MANUAL'
            ? 'Set in the ERP by a user; the sheet row has no Indent Type.'
            : e.indent_type_source === 'SHEET'
              ? 'Taken from the sheet earlier; the sheet row no longer gives it.'
              : 'Not from the sheet: set before the ERP recorded the source (guessed by migration 052).';
        }
        mismatches.push({
          itemId: Number(e.id), code: e.item_code, sheetRow: row.rowNumber, field: rule.field,
          label: fieldLabel(rule.field), ...m, ...(note ? { note } : {}),
        });
      }
    }
    if (clean) fullyMatching += 1;
  }

  const extra: ErpOnlyItem[] = items
    .filter((e) => !sheet.firstByKey.has(e.item_code.trim().toUpperCase()))
    .map((e) => ({ itemId: Number(e.id), code: e.item_code, description: e.item_description, isActive: e.is_active }));

  // Indent types: every lookup that the sheet or an active item names, plus "Not classified".
  const typeRows = new Map<string, IndentTypeSummary>();
  const typeKey = (id: number | null) => (id === null ? 'none' : String(id));
  const ensureType = (id: number | null, name: string, isActive: boolean): IndentTypeSummary => {
    const k = typeKey(id);
    let t = typeRows.get(k);
    if (!t) {
      t = { id, name, isActive, sheetItems: 0, erpActive: 0, erpMatchesSheet: 0, erpManual: 0, erpUnsourced: 0, erpSheetDiffers: 0, erpNotInSheet: 0 };
      typeRows.set(k, t);
    }
    return t;
  };
  const resolve = indentTypeResolver(indentTypes);
  for (const lk of indentTypes) if (lk.is_active) ensureType(Number(lk.id), lk.name, true);
  const unresolvedSheetTypes = new Map<string, number>();
  for (const row of sheet.firstByKey.values()) {
    const v = row.values.indent_type ?? '';
    if (!v) { ensureType(null, 'Not classified', true).sheetItems += 1; continue; }
    const lk = resolve(v);
    if (lk) ensureType(Number(lk.id), lk.name, lk.is_active).sheetItems += 1;
    else unresolvedSheetTypes.set(v, (unresolvedSheetTypes.get(v) ?? 0) + 1);
  }
  for (const e of items) {
    if (!e.is_active) continue;
    const t = ensureType(e.indent_type_id === null ? null : Number(e.indent_type_id), e.indent_type_name ?? 'Not classified', true);
    t.erpActive += 1;
    const row = sheet.firstByKey.get(e.item_code.trim().toUpperCase());
    if (!row) { t.erpNotInSheet += 1; continue; }
    const v = row.values.indent_type ?? '';
    const lk = v ? resolve(v) : null;
    if (e.indent_type_id === null) {
      if (!v) t.erpMatchesSheet += 1; else t.erpSheetDiffers += 1;
      continue;
    }
    if (!v) {
      if (e.indent_type_source === 'MANUAL') t.erpManual += 1; else t.erpUnsourced += 1;
    } else if (lk && Number(lk.id) === Number(e.indent_type_id)) {
      t.erpMatchesSheet += 1;
    } else {
      t.erpSheetDiffers += 1;
    }
  }
  for (const [value, n] of unresolvedSheetTypes) {
    const t: IndentTypeSummary = {
      id: null, name: `${value} (not an Indent Type the ERP knows)`, isActive: false, sheetItems: n,
      erpActive: 0, erpMatchesSheet: 0, erpManual: 0, erpUnsourced: 0, erpSheetDiffers: 0, erpNotInSheet: 0,
    };
    typeRows.set(`unresolved:${value}`, t);
  }
  const indentTypeList = [...typeRows.values()].sort((a, b) =>
    (a.id === null ? 1 : 0) - (b.id === null ? 1 : 0) || b.erpActive - a.erpActive || a.name.localeCompare(b.name));

  const active = items.filter((e) => e.is_active).length;
  return {
    erp: { nonDeleted: items.length, active, inactive: items.length - active, duplicateCodes },
    match: {
      matched: sheet.firstByKey.size - missing.length,
      matchedActive, matchedInactive,
      missingInErp: missing.length,
      extraActive: extra.filter((x) => x.isActive).length,
      extraInactive: extra.filter((x) => !x.isActive).length,
      fullyMatching,
    },
    fields: fields.filter((f) => rules.some((r) => r.field === f.field) || f.header !== null),
    indentTypes: indentTypeList,
    missing,
    extra,
    mismatches,
  };
}

/* ── Indent Type backfill plan ──────────────────────────────────────────────── */

/** Resolves a sheet value to an INDENT_TYPE lookup as the sync does: by name or code, case-insensitive. */
export function indentTypeResolver(lookups: readonly IndentTypeLookup[]): (value: string) => IndentTypeLookup | null {
  const idx = new Map<string, IndentTypeLookup>();
  // An active value wins over a switched-off one of the same name.
  const ordered = [...lookups].sort((a, b) => Number(a.is_active) - Number(b.is_active) || Number(b.id) - Number(a.id));
  for (const lk of ordered) {
    idx.set(lk.name.toLowerCase().trim(), lk);
    idx.set(lk.code.toLowerCase().trim(), lk);
  }
  return (value) => idx.get(value.toLowerCase().trim()) ?? null;
}

export type BackfillAction = 'SET_FROM_SHEET' | 'CONFIRM_SHEET' | 'CLEAR_UNSOURCED';

export interface BackfillLine {
  itemId: number;
  itemCode: string;
  sheetRow: number;
  action: BackfillAction;
  beforeId: number | null;
  beforeName: string | null;
  beforeSource: IndentTypeSource;
  afterId: number | null;
  afterName: string | null;
  afterSource: IndentTypeSource;
}

export interface BackfillPlan {
  /** Why nothing may be applied (the tab cannot be trusted for this), or null. */
  blockedReason: string | null;
  lines: BackfillLine[];
  counts: {
    /** Items given the sheet's type (they held another, or none). */
    setFromSheet: number;
    /** Items whose type already equals the sheet's: only the source is recorded. */
    confirmSheet: number;
    /** Items whose type the sheet does not give and whose type has no recorded source: cleared. */
    clearUnsourced: number;
    /** Items whose type the sheet does not give but a user set in the ERP: kept. */
    keptManual: number;
    /**
     * Items whose type the sheet does not give and has no recorded source, kept because the
     * plan was made without clearUnsourced (the default: an item without a type drops out of
     * the indent form's typed item list, so clearing is the deployer's explicit choice).
     */
    keptUnsourced: number;
    /** Items already matching the sheet with the source recorded. */
    unchanged: number;
    /** Items whose sheet value names no Indent Type the ERP knows: left as they are. */
    unresolved: number;
    /** Non-deleted ERP items whose code the sheet does not list: left as they are. */
    notInSheet: number;
    /** Items sharing a code with another live item: left as they are. */
    ambiguous: number;
  };
  unresolvedValues: Array<{ value: string; items: number; similarTo: string | null }>;
  /** Active items per Indent Type now and after the plan ("Not classified" has id null). */
  perType: Array<{ id: number | null; name: string; before: number; after: number }>;
  /** Hash of the planned changes: the apply refuses a plan that changed since its preview. */
  fingerprint: string;
  /** Whether types without a recorded source are cleared where the sheet gives none. */
  clearUnsourced: boolean;
}

/**
 * Plans the one-time replacement of guessed Indent Types with the sheet's own.
 *   - the sheet names a type the ERP knows -> the item takes it (source SHEET);
 *   - the sheet's cell is blank -> a type without a recorded source (a guess) is cleared, a
 *     type a user set in the ERP (MANUAL) is kept;
 *   - an item the sheet does not list, or whose sheet value is unknown, is not touched;
 *   - nothing is deleted, and no other field changes.
 */
export function planIndentTypeBackfill(
  sheet: ParsedItemSheet,
  items: readonly ErpItem[],
  lookups: readonly IndentTypeLookup[],
  opts: { clearUnsourced?: boolean } = {},
): BackfillPlan {
  const clearUnsourced = opts.clearUnsourced === true;
  const counts: BackfillPlan['counts'] = {
    setFromSheet: 0, confirmSheet: 0, clearUnsourced: 0, keptManual: 0, keptUnsourced: 0, unchanged: 0, unresolved: 0, notInSheet: 0, ambiguous: 0,
  };
  const lines: BackfillLine[] = [];
  const unresolved = new Map<string, number>();

  let blockedReason: string | null = null;
  if (!sheet.present.has('item_code')) blockedReason = 'The tab has no "Item Code" column.';
  else if (!sheet.present.has('indent_type')) {
    blockedReason = 'The tab has no "Indent Type" column, so it gives no item a type: nothing would be taken from it.';
  } else {
    const activeKeys = new Set(items.filter((e) => e.is_active).map((e) => e.item_code.trim().toUpperCase()));
    const listed = [...activeKeys].filter((k) => sheet.firstByKey.has(k)).length;
    // A read that lists far fewer codes than the ERP holds is not the whole tab (a wrong tab,
    // a truncated read): clearing types on its strength would clear them for the wrong reason.
    if (activeKeys.size >= 20 && listed < Math.ceil(activeKeys.size * 0.9)) {
      blockedReason = `The tab lists ${listed} of the ${activeKeys.size} active ERP item codes (under 90 %): it does not look like the whole Item Master, so nothing is planned from it.`;
    }
  }

  const resolve = indentTypeResolver(lookups);
  const byKey = new Map<string, ErpItem[]>();
  for (const e of items) {
    const k = e.item_code.trim().toUpperCase();
    byKey.set(k, [...(byKey.get(k) ?? []), e]);
  }

  if (!blockedReason) {
    for (const e of items) {
      const key = e.item_code.trim().toUpperCase();
      const row = sheet.firstByKey.get(key);
      if (!row) { counts.notInSheet += 1; continue; }
      if ((byKey.get(key)?.length ?? 0) > 1) { counts.ambiguous += 1; continue; }
      const value = row.values.indent_type ?? '';
      const before = {
        beforeId: e.indent_type_id === null ? null : Number(e.indent_type_id),
        beforeName: e.indent_type_name ?? null,
        beforeSource: e.indent_type_source ?? null,
      };
      if (value) {
        const lk = resolve(value);
        if (!lk) {
          counts.unresolved += 1;
          unresolved.set(value, (unresolved.get(value) ?? 0) + 1);
          continue;
        }
        if (before.beforeId === Number(lk.id)) {
          if (before.beforeSource === 'SHEET') { counts.unchanged += 1; continue; }
          counts.confirmSheet += 1;
          lines.push({ itemId: Number(e.id), itemCode: e.item_code, sheetRow: row.rowNumber, action: 'CONFIRM_SHEET', ...before, afterId: Number(lk.id), afterName: lk.name, afterSource: 'SHEET' });
          continue;
        }
        counts.setFromSheet += 1;
        lines.push({ itemId: Number(e.id), itemCode: e.item_code, sheetRow: row.rowNumber, action: 'SET_FROM_SHEET', ...before, afterId: Number(lk.id), afterName: lk.name, afterSource: 'SHEET' });
        continue;
      }
      if (before.beforeId === null) { counts.unchanged += 1; continue; }
      if (before.beforeSource === 'MANUAL') { counts.keptManual += 1; continue; }
      if (before.beforeSource === 'SHEET' || !clearUnsourced) { counts.keptUnsourced += 1; continue; }
      counts.clearUnsourced += 1;
      lines.push({ itemId: Number(e.id), itemCode: e.item_code, sheetRow: row.rowNumber, action: 'CLEAR_UNSOURCED', ...before, afterId: null, afterName: null, afterSource: null });
    }
  }

  // Active items per type, now and after.
  const names = new Map<string, string>();
  const tally = (m: Map<string, number>, id: number | null, name: string | null) => {
    const k = id === null ? 'none' : String(id);
    if (!names.has(k)) names.set(k, id === null ? 'Not classified' : (name ?? `#${id}`));
    m.set(k, (m.get(k) ?? 0) + 1);
  };
  const beforeMap = new Map<string, number>();
  const afterMap = new Map<string, number>();
  const change = new Map(lines.map((l) => [l.itemId, l]));
  for (const e of items) {
    if (!e.is_active) continue;
    const id = e.indent_type_id === null ? null : Number(e.indent_type_id);
    tally(beforeMap, id, e.indent_type_name);
    const l = change.get(Number(e.id));
    if (l) tally(afterMap, l.afterId, l.afterName); else tally(afterMap, id, e.indent_type_name);
  }
  for (const lk of lookups) if (lk.is_active && !names.has(String(lk.id))) names.set(String(lk.id), lk.name);
  const perType = [...names.entries()].map(([k, name]) => ({
    id: k === 'none' ? null : Number(k), name, before: beforeMap.get(k) ?? 0, after: afterMap.get(k) ?? 0,
  })).sort((a, b) => (a.id === null ? 1 : 0) - (b.id === null ? 1 : 0) || b.after - a.after || a.name.localeCompare(b.name));

  const compact = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const unresolvedValues = [...unresolved.entries()].map(([value, n]) => ({
    value, items: n,
    similarTo: lookups.find((lk) => compact(lk.name) === compact(value))?.name ?? null,
  }));

  const fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify({ clearUnsourced, lines: lines.map((l) => [l.itemId, l.action, l.beforeId, l.beforeSource, l.afterId, l.afterSource]) }))
    .digest('hex');

  return { blockedReason, lines, counts, unresolvedValues, perType, fingerprint, clearUnsourced };
}
