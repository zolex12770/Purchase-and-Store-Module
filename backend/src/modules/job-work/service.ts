/**
 * Job Work: the rules shared by the routes (package p2-jw, 2026-11-28).
 *
 *  - Numbering: ERP documents are numbered server-side, inside the insert transaction, from
 *    document_sequences (FOR UPDATE on the counter row), one series per document type and
 *    Indian financial year: `<prefix>/<FY>/<0001>`, e.g. JWC-E/2026-27/0001. The prefixes
 *    come from app_settings jobwork.numbering.* and can never produce the sheets' own series
 *    (JW-0001.., DC-001.., RGO-0001.., RGI-001..): a number is refused if it would.
 *  - Settings: overdue days (default 30) and receipt tolerance (default 0 %).
 *  - KPI definitions: ONE registry; the dashboard card and the drill list read the same
 *    WHERE clause, so a card's count always equals the total of the list it opens.
 */
import { txQueryOne, query, queryOne, type Queryable } from '../../db/index.js';
import { BusinessRuleError, ValidationError } from '../../core/errors.js';
import { findFreeNumber } from '../../domain/numbering.js';

/* ── Numbering ─────────────────────────────────────────────────────────────── */

export type JwDocType = 'JW_CONV' | 'JW_CONV_IN' | 'JW_FMS' | 'JW_FMS_IN' | 'JW_RGP' | 'JW_RGP_IN';

const PREFIX_SETTING: Record<JwDocType, { key: string; fallback: string }> = {
  JW_CONV: { key: 'jobwork.numbering.conversion', fallback: 'JWC-E' },
  JW_CONV_IN: { key: 'jobwork.numbering.conversion_inward', fallback: 'JWR-E' },
  JW_FMS: { key: 'jobwork.numbering.fms', fallback: 'FMS-E' },
  JW_FMS_IN: { key: 'jobwork.numbering.fms_inward', fallback: 'FMR-E' },
  JW_RGP: { key: 'jobwork.numbering.rgp', fallback: 'RGP-E' },
  JW_RGP_IN: { key: 'jobwork.numbering.rgp_inward', fallback: 'RGR-E' },
};

/** The table and column that hold each document type's number (the existence check below). */
const JW_NUMBER_COLUMNS: Record<JwDocType, { table: string; column: string }> = {
  JW_CONV: { table: 'jw_conversion_outward', column: 'challan_no' },
  JW_CONV_IN: { table: 'jw_conversion_inward', column: 'receipt_no' },
  JW_FMS: { table: 'jw_fms_outward', column: 'dc_no' },
  JW_FMS_IN: { table: 'jw_fms_inward', column: 'receipt_no' },
  JW_RGP: { table: 'jw_gate_pass_outward', column: 'gate_pass_no' },
  JW_RGP_IN: { table: 'jw_gate_pass_inward', column: 'receipt_no' },
};

/** The sheets' own series. An ERP number must never look like one of them. */
const SHEET_SERIES = /^(JW|DC|RGO|RGI)-\d+/i;
const PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,15}$/;

/** Indian financial year of a YYYY-MM-DD date: 2026-11-28 -> '2026-27', 2027-03-31 -> '2026-27'. */
export function financialYearOf(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr);
  if (!m) throw ValidationError('Invalid date.', [{ field: 'date', message: 'Use YYYY-MM-DD.' }]);
  const y = Number(m[1]);
  const month = Number(m[2]);
  const start = month >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

async function settingIn(tx: Queryable, key: string): Promise<unknown> {
  const row = await txQueryOne<{ value: unknown }>(tx, 'SELECT value FROM app_settings WHERE key = $1', [key]);
  return row?.value;
}

/**
 * Reserves the next number of `docType` for a document dated `dateStr`. MUST run inside the
 * transaction that inserts the document: the counter row is locked until it commits.
 */
export async function nextJobWorkNumber(tx: Queryable, docType: JwDocType, dateStr: string): Promise<string> {
  const def = PREFIX_SETTING[docType];
  const configured = await settingIn(tx, def.key);
  const prefix = typeof configured === 'string' && configured.trim() ? configured.trim() : def.fallback;
  if (!PREFIX_PATTERN.test(prefix)) {
    throw BusinessRuleError(`The numbering prefix set in ${def.key} ("${prefix}") is not valid. Use letters, digits and hyphens (up to 16).`);
  }
  const fy = financialYearOf(dateStr);
  await tx.query(
    `INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value)
     VALUES ($1, $2, $3, 4, 1)
     ON CONFLICT (doc_type, period_key) DO NOTHING`,
    [docType, fy, prefix],
  );
  const row = await txQueryOne<{ padding: number; next_value: number }>(
    tx,
    'SELECT padding, next_value FROM document_sequences WHERE doc_type = $1 AND period_key = $2 FOR UPDATE',
    [docType, fy],
  );
  const start = Number(row?.next_value ?? 1);
  const padding = Number(row?.padding ?? 4);
  // Under the counter's lock, step over a number a document already holds (a counter deleted
  // or reset below existing numbers must never repeat one; p7 numbering safety, 3-Dec-2026).
  const owner = JW_NUMBER_COLUMNS[docType];
  const format = (v: number) => `${prefix}/${fy}/${String(v).padStart(padding, '0')}`;
  const value = await findFreeNumber({
    docType, series: `${prefix}/${fy}/`, start, format,
    taken: async (v) => Boolean(await txQueryOne(tx, `SELECT 1 AS one FROM ${owner.table} WHERE ${owner.column} = $1 LIMIT 1`, [format(v)])),
    // A reset counter below many existing numbers: one scan for the highest (the prefix and the
    // FY hold letters, digits and hyphens only, so the series is a literal regex).
    jumpPast: async () => Number((await txQueryOne<{ m: string | null }>(
      tx,
      `SELECT MAX(CASE WHEN ${owner.column} ~ $1 THEN CAST(substring(${owner.column} from ${prefix.length + fy.length + 3}) AS NUMERIC) END) AS m
         FROM ${owner.table}`,
      [`^${prefix}/${fy}/[0-9]+$`],
    ))?.m ?? 0),
  });
  await tx.query(
    'UPDATE document_sequences SET next_value = $3, prefix = $4, updated_at = now() WHERE doc_type = $1 AND period_key = $2',
    [docType, fy, value + 1, prefix],
  );
  const number = format(value);
  if (SHEET_SERIES.test(number)) {
    throw BusinessRuleError(`The number ${number} would collide with the Google Sheet series. Change ${def.key}.`);
  }
  return number;
}

/* ── Settings ──────────────────────────────────────────────────────────────── */

function toNumber(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export async function overdueDays(): Promise<number> {
  const row = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'jobwork.overdue_days'");
  return Math.round(toNumber(row?.value, 30)) || 30;
}

export async function receiptTolerancePct(tx: Queryable): Promise<number> {
  return toNumber(await settingIn(tx, 'jobwork.receipt_tolerance_pct'), 0);
}

/* ── Masters ───────────────────────────────────────────────────────────────── */

export interface SupplierRow {
  id: number;
  supplier_name: string;
  gst_no: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  pin_code: string | null;
  mobile_no: string | null;
  email: string | null;
}

export async function loadSupplier(tx: Queryable, id: number): Promise<SupplierRow> {
  const s = await txQueryOne<SupplierRow>(
    tx,
    `SELECT id, supplier_name, gst_no, address, city, state, pin_code, mobile_no, email
       FROM suppliers WHERE id = $1`,
    [id],
  );
  if (!s) throw ValidationError('The selected job worker was not found.', [{ field: 'supplier_id', message: 'Pick a supplier from the master.' }]);
  return s;
}

export interface ItemRow { id: number; item_code: string; description: string; live_stock_qty: string | null; hsn_code: string | null; uom_code: string | null }

export async function loadItem(tx: Queryable, id: number, lock = false): Promise<ItemRow> {
  const it = await txQueryOne<ItemRow>(
    tx,
    `SELECT i.id, i.item_code, i.item_description AS description, i.live_stock_qty::text AS live_stock_qty,
            i.hsn_code, u.code AS uom_code
       FROM items i LEFT JOIN lookups u ON u.id = i.uom_id
      WHERE i.id = $1${lock ? ' FOR UPDATE OF i' : ''}`,
    [id],
  );
  if (!it) throw ValidationError('The selected item was not found.', [{ field: 'item_id', message: 'Pick an item from the master.' }]);
  return it;
}

/* ── KPI registry ──────────────────────────────────────────────────────────── */

export type JwModule = 'conversion' | 'fms' | 'rgp' | 'annexure';

export const MODULE_VIEW: Record<JwModule, string> = {
  conversion: 'v_jw_conversion_balance',
  fms: 'v_jw_fms_balance',
  rgp: 'v_jw_gate_pass_balance',
  annexure: 'v_jw_annexure_register',
};

/** Searchable text columns per module (server-side search of the drill list). */
export const MODULE_SEARCH: Record<JwModule, string[]> = {
  conversion: ['challan_no', 'vendor_name', 'item_name', 'item_code', 'category', 'ref_code'],
  fms: ['dc_no', 'unique_code', 'vendor_name', 'item_name', 'process_name', 'department', 'ref_code'],
  rgp: ['gate_pass_no', 'unique_code', 'supplier_name', 'item_description', 'department_name', 'ref_code'],
  annexure: ['ref', 'doc_no', 'job_worker', 'job_worker_gstin', 'item_name', 'item_code', 'ref_code'],
};

/** Sortable columns per module (whitelist: a sort column can never come from the client). */
export const MODULE_SORT: Record<JwModule, Record<string, string>> = {
  conversion: {
    ref: 'challan_no', date: 'outward_date', vendor: 'vendor_name', item: 'item_name',
    qty: 'outward_qty', received: 'total_received_qty', pending: 'pending_qty', loss: 'process_loss',
    status: 'computed_status', age: 'elapsed_days',
  },
  fms: {
    ref: 'unique_code', date: 'entry_date', vendor: 'vendor_name', item: 'item_name',
    qty: 'qty_nos', received: 'total_received_qty', pending: 'outstanding', status: 'computed_status', age: 'elapsed_days',
  },
  rgp: {
    ref: 'unique_code', date: 'item_entry_date', vendor: 'supplier_name', item: 'item_description',
    qty: 'issue_qty', received: 'inward_qty', pending: 'pending_qty', status: 'computed_closure_status', age: 'elapsed_days',
  },
  annexure: {
    ref: 'ref', date: 'dispatch_date', vendor: 'job_worker', item: 'item_name', qty: 'qty_sent',
    received: 'qty_received', pending: 'outstanding', status: 'status', age: 'elapsed_days', receipt: 'receipt_date',
  },
};

export const DEFAULT_SORT: Record<JwModule, string> = { conversion: 'outward_date', fms: 'entry_date', rgp: 'item_entry_date', annexure: 'dispatch_date' };

export interface KpiDef {
  key: string;
  label: string;
  module: JwModule;
  /** WHERE clause over the module's view. `$OVERDUE` is replaced by the overdue-days setting. */
  where: string;
  /** Optional per-UOM measure shown on the card next to the count. */
  measure?: { column: string; uom: string; label: string };
}

const OPEN_WITH_BALANCE = {
  conversion: 'NOT is_closed AND pending_qty > 0',
  fms: 'NOT is_closed AND outstanding > 0',
  rgp: 'NOT is_closed AND pending_qty > 0',
};

export const KPI_DEFS: KpiDef[] = [
  { key: 'conv_total', label: 'Conversion challans', module: 'conversion', where: 'TRUE', measure: { column: 'outward_qty', uom: 'uom', label: 'Sent' } },
  { key: 'conv_open', label: 'Conversion - not yet received', module: 'conversion', where: "computed_status = 'Open'", measure: { column: 'pending_qty', uom: 'uom', label: 'Pending' } },
  { key: 'conv_partial', label: 'Conversion - partially received', module: 'conversion', where: "computed_status = 'Partially Received'", measure: { column: 'pending_qty', uom: 'uom', label: 'In process' } },
  { key: 'conv_completed', label: 'Conversion - completed / closed', module: 'conversion', where: 'is_closed' },
  { key: 'conv_loss', label: 'Process loss (completed challans)', module: 'conversion', where: 'is_closed AND process_loss > 0', measure: { column: 'process_loss', uom: 'uom', label: 'Loss' } },
  { key: 'conv_overdue', label: 'Conversion overdue', module: 'conversion', where: `${OPEN_WITH_BALANCE.conversion} AND elapsed_days > $OVERDUE`, measure: { column: 'pending_qty', uom: 'uom', label: 'Pending' } },
  { key: 'fms_total', label: 'Outsourced process lines', module: 'fms', where: 'TRUE' },
  { key: 'fms_open', label: 'FMS - not yet received', module: 'fms', where: "computed_status = 'Open'", measure: { column: 'outstanding', uom: 'basis_uom', label: 'Pending' } },
  { key: 'fms_partial', label: 'FMS - partially received', module: 'fms', where: "computed_status = 'Partially Received'", measure: { column: 'outstanding', uom: 'basis_uom', label: 'Pending' } },
  { key: 'fms_completed', label: 'FMS - completed / closed', module: 'fms', where: 'is_closed' },
  { key: 'fms_overdue', label: 'FMS overdue', module: 'fms', where: `${OPEN_WITH_BALANCE.fms} AND elapsed_days > $OVERDUE`, measure: { column: 'outstanding', uom: 'basis_uom', label: 'Pending' } },
  { key: 'rgp_total', label: 'Returnable gate pass lines', module: 'rgp', where: 'TRUE' },
  { key: 'rgp_open', label: 'RGP - open (pending return)', module: 'rgp', where: OPEN_WITH_BALANCE.rgp, measure: { column: 'pending_qty', uom: 'uom', label: 'Pending' } },
  { key: 'rgp_closed', label: 'RGP - closed', module: 'rgp', where: 'is_closed' },
  { key: 'rgp_overdue', label: 'RGP overdue', module: 'rgp', where: `${OPEN_WITH_BALANCE.rgp} AND elapsed_days > $OVERDUE`, measure: { column: 'pending_qty', uom: 'uom', label: 'Pending' } },
  { key: 'annex_unverified', label: 'Annexure-II not yet verified', module: 'annexure', where: 'NOT verified' },
  { key: 'annex_no_gstin', label: 'Annexure-II rows without job worker GSTIN', module: 'annexure', where: 'job_worker_gstin IS NULL' },
];

export function kpiDef(key: string): KpiDef {
  const def = KPI_DEFS.find((k) => k.key === key);
  if (!def) {
    throw ValidationError(`Unknown KPI "${key}".`, [{ field: 'kpi', message: `Use one of: ${KPI_DEFS.map((k) => k.key).join(', ')}.` }]);
  }
  return def;
}

export function kpiWhere(def: KpiDef, days: number): string {
  return def.where.replace(/\$OVERDUE/g, String(Math.max(0, Math.round(days))));
}

export interface KpiValue {
  key: string;
  label: string;
  module: JwModule;
  count: number;
  byUom: { uom: string; value: number }[];
  measureLabel: string | null;
}

/** Every KPI card: count plus (when the KPI has a measure) its sum per unit, never across units. */
export async function computeKpis(days: number): Promise<KpiValue[]> {
  const out: KpiValue[] = [];
  for (const def of KPI_DEFS) {
    const view = MODULE_VIEW[def.module];
    const where = kpiWhere(def, days);
    const c = await queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${view} WHERE ${where}`);
    let byUom: { uom: string; value: number }[] = [];
    if (def.measure) {
      byUom = (await query<{ uom: string; value: string }>(
        `SELECT COALESCE(NULLIF(TRIM(${def.measure.uom}), ''), '-') AS uom, SUM(${def.measure.column})::text AS value
           FROM ${view} WHERE ${where}
          GROUP BY 1 ORDER BY 1`,
      )).map((r) => ({ uom: r.uom, value: Number(r.value) || 0 }));
    }
    out.push({
      key: def.key, label: def.label, module: def.module, count: c?.n ?? 0, byUom,
      measureLabel: def.measure?.label ?? null,
    });
  }
  return out;
}

/* ── CSV / XLSX ────────────────────────────────────────────────────────────── */

export interface ExportColumn { key: string; header: string; type?: 'number' | 'date' | 'text' }

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportValue(value: unknown, col: ExportColumn): unknown {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (col.type === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (col.type === 'date') return String(value).slice(0, 10);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return value;
}

export function toCsv(columns: ExportColumn[], rows: Record<string, unknown>[]): string {
  const lines = [columns.map((c) => csvCell(c.header)).join(',')];
  for (const r of rows) lines.push(columns.map((c) => csvCell(exportValue(r[c.key], c))).join(','));
  return `﻿${lines.join('\r\n')}`;
}

export async function toXlsx(title: string, columns: ExportColumn[], rows: Record<string, unknown>[]): Promise<Buffer> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(title.slice(0, 31).replace(/[\\/?*[\]:]/g, '-'));
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: Math.max(12, c.header.length + 2) }));
  for (const r of rows) {
    const rec: Record<string, unknown> = {};
    for (const c of columns) {
      const v = exportValue(r[c.key], c);
      rec[c.key] = typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v;
    }
    ws.addRow(rec);
  }
  ws.getRow(1).font = { bold: true };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const MODULE_EXPORT_COLUMNS: Record<JwModule, ExportColumn[]> = {
  conversion: [
    { key: 'ref_code', header: 'Reference Code' },
    { key: 'challan_no', header: 'Challan No' }, { key: 'outward_date', header: 'Outward Date', type: 'date' },
    { key: 'vendor_name', header: 'Job Worker' }, { key: 'category', header: 'Category' },
    { key: 'process_category', header: 'Process' }, { key: 'item_code', header: 'Item Code' },
    { key: 'item_name', header: 'Item' }, { key: 'outward_qty', header: 'Sent Qty', type: 'number' },
    { key: 'uom', header: 'UOM' }, { key: 'total_received_qty', header: 'Received Qty', type: 'number' },
    { key: 'pending_qty', header: 'Pending Qty', type: 'number' }, { key: 'process_loss', header: 'Process Loss', type: 'number' },
    { key: 'base_uom', header: 'Base Unit' }, { key: 'pending_base_qty', header: 'Pending (Base Unit)', type: 'number' },
    { key: 'unconverted_receipts', header: 'Receipts Without Factor', type: 'number' },
    { key: 'computed_status', header: 'Status' }, { key: 'sheet_status', header: 'Sheet Status' },
    { key: 'elapsed_days', header: 'Age (days)', type: 'number' }, { key: 'source', header: 'Source' },
  ],
  fms: [
    { key: 'ref_code', header: 'Reference Code' },
    { key: 'dc_no', header: 'DC No' }, { key: 'unique_code', header: 'Line Code' },
    { key: 'entry_date', header: 'Entry Date', type: 'date' }, { key: 'issue_actual_date', header: 'Dispatched', type: 'date' },
    { key: 'department', header: 'Department' }, { key: 'process_name', header: 'Process' },
    { key: 'vendor_name', header: 'Job Worker' }, { key: 'item_code', header: 'Item Code' }, { key: 'item_name', header: 'Item' },
    { key: 'qty_nos', header: 'Sent Nos', type: 'number' }, { key: 'weight_kg', header: 'Sent Kg', type: 'number' },
    { key: 'total_received_qty', header: 'Received Nos', type: 'number' }, { key: 'total_received_weight', header: 'Received Kg', type: 'number' },
    { key: 'basis_uom', header: 'Reconciled In' }, { key: 'outstanding', header: 'Outstanding', type: 'number' },
    { key: 'computed_status', header: 'Status' }, { key: 'elapsed_days', header: 'Age (days)', type: 'number' }, { key: 'source', header: 'Source' },
  ],
  rgp: [
    { key: 'ref_code', header: 'Reference Code' },
    { key: 'gate_pass_no', header: 'Gate Pass No' }, { key: 'unique_code', header: 'Line Code' },
    { key: 'item_entry_date', header: 'Entry Date', type: 'date' }, { key: 'department_name', header: 'Department' },
    { key: 'supplier_name', header: 'Party' }, { key: 'item_description', header: 'Item' },
    { key: 'issue_qty', header: 'Issued Qty', type: 'number' }, { key: 'uom', header: 'UOM' },
    { key: 'inward_qty', header: 'Returned Qty', type: 'number' }, { key: 'pending_qty', header: 'Pending Qty', type: 'number' },
    { key: 'computed_closure_status', header: 'Status' }, { key: 'expected_return_date', header: 'Expected Return', type: 'date' },
    { key: 'elapsed_days', header: 'Age (days)', type: 'number' }, { key: 'source', header: 'Source' },
  ],
  annexure: [
    { key: 'module', header: 'Type' }, { key: 'doc_no', header: 'Challan / RGP No' }, { key: 'ref', header: 'Line Ref' },
    { key: 'job_worker', header: 'Job Worker' }, { key: 'job_worker_gstin', header: 'Job Worker GSTIN' },
    { key: 'item_code', header: 'Item Code' }, { key: 'item_name', header: 'Item' }, { key: 'uom', header: 'UOM' },
    { key: 'qty_sent', header: 'Qty Sent', type: 'number' }, { key: 'qty_received', header: 'Qty Received', type: 'number' },
    { key: 'outstanding', header: 'Outstanding', type: 'number' }, { key: 'dispatch_date', header: 'Dispatch Date', type: 'date' },
    { key: 'receipt_date', header: 'Last Receipt Date', type: 'date' }, { key: 'status', header: 'Status' },
    { key: 'verified', header: 'Verified' }, { key: 'verified_by_name', header: 'Verified By' },
    { key: 'verification_remarks', header: 'Verification Remarks' }, { key: 'source', header: 'Source' },
  ],
};
