/**
 * Item Master tab <-> ERP: the reconciliation report and the audited Indent Type backfill
 * (p3-items, owner brief 2026-11-29).
 *
 * The tab is read READ-ONLY: in production through the sync's own reader (engine.readSheet,
 * spreadsheets.readonly scope, the configured GOOGLE_SHEET_ID). Two other sources exist so
 * the report can be checked where this server holds no Google key, and neither can ever
 * write anywhere:
 *   - an injected reader (tests: setItemSheetReaderForTests);
 *   - an uploaded extract of the tab (JSON grid), accepted ONLY when the server is started
 *     with ITEM_MASTER_SNAPSHOT_UPLOAD=true — a bench switch production does not set.
 * Every report names its source, so an extract is never mistaken for the live tab.
 *
 * The backfill (domain/item-master-sheet.ts planIndentTypeBackfill) is a dry run first: its
 * preview returns a fingerprint of the planned changes. The apply re-reads the tab, plans
 * again and refuses unless the plan is unchanged, takes a typed confirmation, writes every
 * change with its before and after value (item_indent_type_backfill_lines, migration 068)
 * and an audit entry, and can be reverted. It never deletes an item and changes nothing but
 * indent_type_id and indent_type_source.
 */
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { query, queryOne, txQuery, txQueryOne, withTransaction, type Queryable } from '../../db/index.js';
import { auditIn, type AuditActor } from '../../core/audit.js';
import { BusinessRuleError, ConflictError, NotConfiguredError, NotFoundError, ValidationError } from '../../core/errors.js';
import { invalidateItemCache } from '../../core/cache.js';
import { readSheet, syncConfig } from '../google-sync/engine.js';
import {
  parseItemMasterGrid, compareItemMaster, planIndentTypeBackfill, fieldLabel,
  type ErpItem, type IndentTypeLookup, type SheetColumnSpec, type ParsedItemSheet,
  type ItemMasterComparison, type BackfillPlan, type BackfillLine,
} from '../../domain/item-master-sheet.js';

export const DEFAULT_ITEM_TAB = 'Item Master';
export const APPLY_CONFIRMATION = 'APPLY INDENT TYPES';
export const REVERT_CONFIRMATION = 'REVERT INDENT TYPES';
/** Rows of each list the summary carries; the rest are paged (GET .../rows) or exported. */
export const SUMMARY_LIST_LIMIT = 200;
const SHEET_CACHE_MS = 60_000;

export type SourceKind = 'GOOGLE_SHEET' | 'SNAPSHOT' | 'INJECTED';

export interface SourceRead {
  kind: SourceKind;
  label: string;
  tab: string;
  readAt: string;
  sha256: string;
  grid: string[][];
}

/* ── Sources ────────────────────────────────────────────────────────────────── */

type Reader = (tab: string) => Promise<string[][]>;
let testReader: Reader | null = null;
let snapshot: SourceRead | null = null;
let cached: { read: SourceRead; at: number } | null = null;
let inFlight: Promise<SourceRead> | null = null;

const normaliseGrid = (grid: unknown[][]): string[][] =>
  grid.map((row) => (Array.isArray(row) ? row : []).map((c) => (c === null || c === undefined ? '' : String(c).trim())));
const sha256 = (grid: string[][]): string => crypto.createHash('sha256').update(JSON.stringify(grid)).digest('hex');

/** Tests: read the tab through this function instead of Google (null restores the default). */
export function setItemSheetReaderForTests(reader: Reader | null): void {
  testReader = reader;
  cached = null;
}

export function snapshotUploadAllowed(): boolean {
  return process.env.ITEM_MASTER_SNAPSHOT_UPLOAD === 'true';
}

/** The Item Master tab the sync reads, and its column map (google_sheet_mappings). */
export async function itemTabMapping(q?: Queryable): Promise<{ tab: string; columns: SheetColumnSpec[] }> {
  const sql = `SELECT sheet_name, column_map FROM google_sheet_mappings WHERE target_entity = 'items' ORDER BY is_enabled DESC, sync_order LIMIT 1`;
  const row = q
    ? await txQueryOne<{ sheet_name: string; column_map: SheetColumnSpec[] }>(q, sql)
    : await queryOne<{ sheet_name: string; column_map: SheetColumnSpec[] }>(sql);
  if (!row || !Array.isArray(row.column_map) || row.column_map.length === 0) {
    throw BusinessRuleError('The Item Master sheet mapping is missing (google_sheet_mappings), so the tab cannot be read the way the sync reads it.');
  }
  return { tab: row.sheet_name || DEFAULT_ITEM_TAB, columns: row.column_map };
}

export function sourceStatus(): {
  googleConfigured: boolean; googleReason: string | null; snapshotUploadAllowed: boolean;
  snapshot: { label: string; readAt: string; rows: number; sha256: string } | null; injected: boolean;
} {
  const cfg = syncConfig();
  return {
    googleConfigured: cfg.configured,
    googleReason: cfg.configured ? null : cfg.reason ?? 'Google Sheets is not configured.',
    snapshotUploadAllowed: snapshotUploadAllowed(),
    snapshot: snapshot ? { label: snapshot.label, readAt: snapshot.readAt, rows: Math.max(0, snapshot.grid.length - 1), sha256: snapshot.sha256 } : null,
    injected: testReader !== null,
  };
}

/** Bench only: an extract of the tab (the JSON grid sheet-read tools write), used instead of Google. */
export function setSnapshot(raw: unknown, fileName: string, actor: AuditActor, tab: string): SourceRead {
  if (!snapshotUploadAllowed()) {
    throw BusinessRuleError('Uploading an Item Master extract is switched off on this server (ITEM_MASTER_SNAPSHOT_UPLOAD). The report reads the live tab.');
  }
  const grid = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray((raw as { values?: unknown }).values) ? (raw as { values: unknown[] }).values : null);
  if (!grid || !grid.every((r) => Array.isArray(r))) {
    throw ValidationError('The extract must be a JSON array of rows (each an array of cells), header row first.');
  }
  if (grid.length > 200_000) throw ValidationError('The extract has more than 200,000 rows.');
  const norm = normaliseGrid(grid as unknown[][]);
  if (!(norm[0] ?? []).some((h) => h.toLowerCase() === 'item code')) {
    throw ValidationError('The extract\'s first row has no "Item Code" heading: it is not the Item Master tab.');
  }
  const readAt = new Date().toISOString();
  snapshot = {
    kind: 'SNAPSHOT', tab,
    label: `Uploaded extract "${fileName}" (${norm.length - 1} rows) by ${actor.employeeId ?? actor.name ?? 'unknown'}`,
    readAt, sha256: sha256(norm), grid: norm,
  };
  cached = null;
  return snapshot;
}

export function clearSnapshot(): void {
  snapshot = null;
  cached = null;
}

/** Reads the tab (cached for a minute unless `fresh`); refuses when there is nothing to read it with. */
export async function readItemTab(tab: string, fresh = false): Promise<SourceRead> {
  if (testReader) {
    const grid = normaliseGrid(await testReader(tab));
    return { kind: 'INJECTED', label: 'Injected reader (tests)', tab, readAt: new Date().toISOString(), sha256: sha256(grid), grid };
  }
  if (snapshot) return snapshot;
  if (!fresh && cached && cached.read.tab === tab && Date.now() - cached.at < SHEET_CACHE_MS) return cached.read;
  if (inFlight) return inFlight;
  const cfg = syncConfig();
  if (!cfg.configured) {
    throw NotConfiguredError(
      `This server cannot read Google Sheets (${cfg.reason ?? 'not configured'}), so the "${tab}" tab cannot be compared with the ERP.`,
    );
  }
  inFlight = (async () => {
    const grid = normaliseGrid(await readSheet(tab));
    const read: SourceRead = { kind: 'GOOGLE_SHEET', label: `Google Sheet tab "${tab}" (read-only)`, tab, readAt: new Date().toISOString(), sha256: sha256(grid), grid };
    cached = { read, at: Date.now() };
    return read;
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

/* ── ERP side ───────────────────────────────────────────────────────────────── */

const ERP_ITEMS_SQL = `
  SELECT i.id, i.item_code, i.item_name, i.item_description, i.item_specification, i.hsn_code, i.rack_id,
         i.is_active, i.indent_type_id, ind.name AS indent_type_name, i.indent_type_source,
         it.name AS item_type_name, d.name AS department_name, cc.name AS cost_centre_name,
         mg.name AS main_group_name, smg.name AS sub_main_group_name, u.code AS uom_code, u.name AS uom_name,
         i.min_stock::text AS min_stock, i.max_stock::text AS max_stock,
         i.reorder_level::text AS reorder_level, i.reorder_qty::text AS reorder_qty,
         i.standard_rate::text AS standard_rate, i.gst_rate::text AS gst_rate, i.qc_required, i.lead_time_days
    FROM items i
    LEFT JOIN lookups ind ON ind.id = i.indent_type_id
    LEFT JOIN lookups it  ON it.id  = i.item_type_id
    LEFT JOIN lookups d   ON d.id   = i.department_id
    LEFT JOIN lookups cc  ON cc.id  = i.cost_centre_id
    LEFT JOIN lookups mg  ON mg.id  = i.main_group_id
    LEFT JOIN lookups smg ON smg.id = i.sub_main_group_id
    LEFT JOIN lookups u   ON u.id   = i.uom_id
   WHERE i.deleted_at IS NULL
   ORDER BY i.id`;

const toErpItem = (r: Record<string, unknown>): ErpItem => ({
  id: Number(r.id),
  item_code: String(r.item_code ?? ''),
  item_name: String(r.item_name ?? ''),
  item_description: String(r.item_description ?? ''),
  item_specification: String(r.item_specification ?? ''),
  hsn_code: String(r.hsn_code ?? ''),
  rack_id: String(r.rack_id ?? ''),
  is_active: Boolean(r.is_active),
  indent_type_id: r.indent_type_id === null || r.indent_type_id === undefined ? null : Number(r.indent_type_id),
  indent_type_name: (r.indent_type_name as string | null) ?? null,
  indent_type_source: (r.indent_type_source as ErpItem['indent_type_source']) ?? null,
  item_type_name: (r.item_type_name as string | null) ?? null,
  department_name: (r.department_name as string | null) ?? null,
  cost_centre_name: (r.cost_centre_name as string | null) ?? null,
  main_group_name: (r.main_group_name as string | null) ?? null,
  sub_main_group_name: (r.sub_main_group_name as string | null) ?? null,
  uom_code: (r.uom_code as string | null) ?? null,
  uom_name: (r.uom_name as string | null) ?? null,
  min_stock: (r.min_stock as string | null) ?? null,
  max_stock: (r.max_stock as string | null) ?? null,
  reorder_level: (r.reorder_level as string | null) ?? null,
  reorder_qty: (r.reorder_qty as string | null) ?? null,
  standard_rate: (r.standard_rate as string | null) ?? null,
  gst_rate: (r.gst_rate as string | null) ?? null,
  qc_required: Boolean(r.qc_required),
  lead_time_days: r.lead_time_days === null || r.lead_time_days === undefined ? null : Number(r.lead_time_days),
});

async function loadErp(q?: Queryable): Promise<{ items: ErpItem[]; indentTypes: IndentTypeLookup[] }> {
  const run = <T>(sql: string, params?: unknown[]) => (q ? txQuery<T>(q, sql, params) : query<T>(sql, params));
  const items = (await run<Record<string, unknown>>(ERP_ITEMS_SQL)).map(toErpItem);
  const indentTypes = (await run<{ id: number; code: string; name: string; is_active: boolean }>(
    `SELECT id, code, name, is_active FROM lookups WHERE category = 'INDENT_TYPE' AND deleted_at IS NULL ORDER BY id`,
  )).map((l) => ({ id: Number(l.id), code: l.code, name: l.name, is_active: Boolean(l.is_active) }));
  return { items, indentTypes };
}

/* ── The report ─────────────────────────────────────────────────────────────── */

export interface ReconciliationReport {
  generatedAt: string;
  source: Omit<SourceRead, 'grid'>;
  sheet: {
    tab: string;
    header: string[];
    dataRows: number;
    blankRows: number;
    rowsWithoutCode: number;
    uniqueCodes: number;
    duplicateCodes: number;
    duplicateExtraRows: number;
    conflictingDuplicates: number;
    dateLikeCodes: number;
    columns: ParsedItemSheet['columns'];
    unmappedHeaders: string[];
    missingRequired: string[];
  };
  erp: ItemMasterComparison['erp'] & { extraInactiveReferenced: number };
  match: ItemMasterComparison['match'];
  fields: ItemMasterComparison['fields'];
  indentTypes: ItemMasterComparison['indentTypes'];
  backfill: Omit<BackfillPlan, 'lines'> & { lineCount: number };
  lists: {
    missing: { total: number; rows: ItemMasterComparison['missing'] };
    extra: { total: number; rows: ItemMasterComparison['extra'] };
    duplicates: { total: number; rows: ParsedItemSheet['duplicates'] };
    rowsWithoutCode: { total: number; rows: ParsedItemSheet['rowsWithoutCode'] };
    dateLikeCodes: { total: number; rows: ParsedItemSheet['dateLikeCodes'] };
    mismatches: { total: number; rows: ItemMasterComparison['mismatches'] };
  };
}

export interface FullReconciliation {
  report: ReconciliationReport;
  comparison: ItemMasterComparison;
  sheet: ParsedItemSheet;
  plan: BackfillPlan;
  read: SourceRead;
}

let lastFull: { full: FullReconciliation; at: number } | null = null;
const REPORT_CACHE_MS = 30_000;

/** Forgets the computed report (after the backfill, a revert or a new extract). */
export function forgetReport(): void {
  lastFull = null;
}

/**
 * The report. `fresh` reads the tab again (otherwise a read under a minute old is reused);
 * `reuse: false` compares again with the ERP as it is now (the backfill preview, whose
 * fingerprint must describe the current items), otherwise a report under 30 s old of the
 * same tab content is reused, so paging through a list does not recompute it per page.
 */
export async function buildReconciliation(opts: { fresh?: boolean; reuse?: boolean; clearUnsourced?: boolean } = {}): Promise<FullReconciliation> {
  const { tab, columns } = await itemTabMapping();
  const read = await readItemTab(tab, opts.fresh === true);
  if (!opts.fresh && opts.reuse !== false && !opts.clearUnsourced && lastFull && lastFull.full.read.sha256 === read.sha256 && Date.now() - lastFull.at < REPORT_CACHE_MS) {
    return lastFull.full;
  }
  const sheet = parseItemMasterGrid(read.grid, columns);
  const { items, indentTypes } = await loadErp();

  // Codes held only by removed (soft-deleted) rows: read for the codes the ERP has no live item for.
  const liveKeys = new Set(items.map((e) => e.item_code.trim().toUpperCase()));
  const missingKeys = [...sheet.firstByKey.keys()].filter((k) => !liveKeys.has(k));
  const softDeleted = new Set(missingKeys.length === 0 ? [] : (await query<{ k: string }>(
    `SELECT DISTINCT upper(btrim(item_code)) AS k FROM items WHERE deleted_at IS NOT NULL AND upper(btrim(item_code)) = ANY($1::text[])`,
    [missingKeys],
  )).map((r) => r.k));

  const comparison = compareItemMaster(sheet, items, indentTypes, softDeleted);

  // Which ERP-only items documents name (only those items are looked up).
  const extraIds = comparison.extra.map((x) => x.itemId);
  const referenced = new Set(extraIds.length === 0 ? [] : (await query<{ id: string }>(
    `SELECT x.id FROM unnest($1::bigint[]) AS x(id)
      WHERE EXISTS (SELECT 1 FROM purchase_indent_lines l WHERE l.item_id = x.id)
         OR EXISTS (SELECT 1 FROM purchase_order_lines l WHERE l.item_id = x.id)
         OR EXISTS (SELECT 1 FROM grn_lines l WHERE l.item_id = x.id)
         OR EXISTS (SELECT 1 FROM requisition_lines l WHERE l.item_id = x.id)`,
    [extraIds],
  )).map((r) => Number(r.id)));
  for (const x of comparison.extra) x.referenced = referenced.has(x.itemId);

  const plan = planIndentTypeBackfill(sheet, items, indentTypes, { clearUnsourced: opts.clearUnsourced === true });
  const { lines, ...planSummary } = plan;
  const head = <T>(list: T[]) => ({ total: list.length, rows: list.slice(0, SUMMARY_LIST_LIMIT) });

  const report: ReconciliationReport = {
    generatedAt: new Date().toISOString(),
    source: { kind: read.kind, label: read.label, tab: read.tab, readAt: read.readAt, sha256: read.sha256 },
    sheet: {
      tab,
      header: sheet.header,
      dataRows: sheet.dataRows,
      blankRows: sheet.blankRows,
      rowsWithoutCode: sheet.rowsWithoutCode.length,
      uniqueCodes: sheet.uniqueCodes,
      duplicateCodes: sheet.duplicates.length,
      duplicateExtraRows: sheet.duplicates.reduce((n, d) => n + d.rows.length - 1, 0),
      conflictingDuplicates: sheet.duplicates.filter((d) => d.conflictingFields.length > 0).length,
      dateLikeCodes: sheet.dateLikeCodes.length,
      columns: sheet.columns,
      unmappedHeaders: sheet.unmappedHeaders,
      missingRequired: sheet.missingRequired,
    },
    erp: { ...comparison.erp, extraInactiveReferenced: comparison.extra.filter((x) => !x.isActive && x.referenced).length },
    match: comparison.match,
    fields: comparison.fields,
    indentTypes: comparison.indentTypes,
    backfill: { ...planSummary, lineCount: lines.length },
    lists: {
      missing: head(comparison.missing),
      extra: head(comparison.extra),
      duplicates: head(sheet.duplicates),
      rowsWithoutCode: head(sheet.rowsWithoutCode),
      dateLikeCodes: head(sheet.dateLikeCodes),
      mismatches: head(comparison.mismatches),
    },
  };
  const full = { report, comparison, sheet, plan, read };
  if (!opts.clearUnsourced) lastFull = { full, at: Date.now() };
  return full;
}

export const REPORT_LISTS = ['missing', 'extra', 'duplicates', 'rowsWithoutCode', 'dateLikeCodes', 'mismatches', 'backfill'] as const;
export type ReportList = (typeof REPORT_LISTS)[number];

/** One page of a list of the report, filtered, so nothing is ever cut off unseen. */
export function pageOf(
  full: FullReconciliation, list: ReportList,
  opts: { page: number; pageSize: number; field?: string; kind?: string; action?: string; search?: string; active?: 'true' | 'false' },
): { rows: unknown[]; total: number; page: number; pageSize: number } {
  const s = opts.search?.trim().toLowerCase();
  let rows: unknown[];
  switch (list) {
    case 'missing': rows = full.comparison.missing; break;
    case 'extra': rows = full.comparison.extra.filter((x) => !opts.active || String(x.isActive) === opts.active); break;
    case 'duplicates': rows = full.sheet.duplicates; break;
    case 'rowsWithoutCode': rows = full.sheet.rowsWithoutCode; break;
    case 'dateLikeCodes': rows = full.sheet.dateLikeCodes; break;
    case 'mismatches':
      rows = full.comparison.mismatches.filter((m) => (!opts.field || m.field === opts.field) && (!opts.kind || m.kind === opts.kind));
      break;
    case 'backfill': rows = full.plan.lines.filter((l) => !opts.action || l.action === opts.action); break;
    default: rows = [];
  }
  if (s) rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(s));
  const start = (opts.page - 1) * opts.pageSize;
  return { rows: rows.slice(start, start + opts.pageSize), total: rows.length, page: opts.page, pageSize: opts.pageSize };
}

/* ── Export ─────────────────────────────────────────────────────────────────── */

const KIND_LABEL: Record<string, string> = {
  DIFFERENT: 'Different', MISSING_IN_ERP: 'In sheet, not in ERP', NOT_IN_SHEET: 'In ERP, not in sheet',
  INVALID_IN_SHEET: 'Invalid in sheet', CASE_ONLY: 'Capitals only',
};
const ACTION_LABEL: Record<string, string> = {
  SET_FROM_SHEET: 'Set from sheet', CONFIRM_SHEET: 'Confirm (already the sheet value)', CLEAR_UNSOURCED: 'Clear (not from the sheet)',
};

/** Every finding as one flat table: the CSV export, and the "Findings" sheet of the workbook. */
function findingRows(full: FullReconciliation): Array<Record<string, string | number>> {
  const out: Array<Record<string, string | number>> = [];
  for (const m of full.comparison.missing) {
    out.push({ category: 'Missing in ERP', code: m.code, sheetRow: m.sheetRow, field: '', kind: m.state === 'SOFT_DELETED' ? 'Only soft-deleted ERP rows' : 'No ERP item', sheetValue: m.description, erpValue: '', note: '' });
  }
  for (const x of full.comparison.extra) {
    out.push({ category: x.isActive ? 'Active in ERP, not in sheet' : 'Inactive in ERP, not in sheet', code: x.code, sheetRow: '', field: '', kind: x.referenced ? 'Named by documents' : '', sheetValue: '', erpValue: x.description, note: '' });
  }
  for (const d of full.sheet.duplicates) {
    out.push({ category: 'Duplicate code in sheet', code: d.code, sheetRow: d.rows.join(', '), field: d.conflictingFields.join(', '), kind: d.conflictingFields.length ? 'Rows differ' : 'Rows identical', sheetValue: '', erpValue: '', note: `Row ${d.rows[0]} is used` });
  }
  for (const r of full.sheet.rowsWithoutCode) {
    out.push({ category: 'Sheet row without item code', code: '', sheetRow: r.rowNumber, field: 'Item Code', kind: '', sheetValue: r.preview, erpValue: '', note: 'Not imported' });
  }
  for (const r of full.sheet.dateLikeCodes) {
    out.push({ category: 'Item code shown as a date', code: r.code, sheetRow: r.rowNumber, field: 'Item Code', kind: '', sheetValue: r.code, erpValue: '', note: 'Google turned the typed code into a date; format the column as plain text and retype it' });
  }
  for (const m of full.comparison.mismatches) {
    out.push({ category: 'Field mismatch', code: m.code, sheetRow: m.sheetRow, field: m.label, kind: KIND_LABEL[m.kind] ?? m.kind, sheetValue: m.sheetValue, erpValue: m.erpValue, note: m.note ?? '' });
  }
  return out;
}

const FINDING_COLUMNS = [
  { key: 'category', header: 'Category', width: 30 }, { key: 'code', header: 'Item Code', width: 20 },
  { key: 'sheetRow', header: 'Sheet Row', width: 12 }, { key: 'field', header: 'Field', width: 18 },
  { key: 'kind', header: 'Kind', width: 24 }, { key: 'sheetValue', header: 'Sheet Value', width: 40 },
  { key: 'erpValue', header: 'ERP Value', width: 40 }, { key: 'note', header: 'Note', width: 60 },
];

const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? '' : String(v);
  // A cell starting with = + - @ would run as a formula in a spreadsheet: neutralised.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function reconciliationCsv(full: FullReconciliation): string {
  const lines = [FINDING_COLUMNS.map((c) => csvCell(c.header)).join(',')];
  for (const r of findingRows(full)) lines.push(FINDING_COLUMNS.map((c) => csvCell(r[c.key])).join(','));
  return `﻿${lines.join('\r\n')}\r\n`;
}

export async function reconciliationWorkbook(full: FullReconciliation): Promise<Buffer> {
  const { report } = full;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'ZOLEX ERP';
  wb.created = new Date();
  const bold = (ws: ExcelJS.Worksheet) => { ws.getRow(1).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1 }]; };

  const sum = wb.addWorksheet('Summary');
  sum.columns = [{ header: 'Measure', key: 'k', width: 52 }, { header: 'Value', key: 'v', width: 70 }];
  const kv: Array<[string, string | number]> = [
    ['Source', report.source.label], ['Tab', report.source.tab], ['Read at', report.source.readAt],
    ['Generated at', report.generatedAt], ['Sheet content hash (SHA-256)', report.source.sha256],
    ['Sheet data rows (below the header)', report.sheet.dataRows], ['Blank rows', report.sheet.blankRows],
    ['Rows without an item code', report.sheet.rowsWithoutCode], ['Unique item codes', report.sheet.uniqueCodes],
    ['Duplicate codes', report.sheet.duplicateCodes], ['Extra rows of duplicate codes', report.sheet.duplicateExtraRows],
    ['Duplicate codes whose rows differ', report.sheet.conflictingDuplicates], ['Item codes shown as a date', report.sheet.dateLikeCodes],
    ['Sheet columns not read by the sync', report.sheet.unmappedHeaders.join(', ') || '—'],
    ['ERP items (not deleted)', report.erp.nonDeleted], ['ERP active items', report.erp.active], ['ERP inactive items', report.erp.inactive],
    ['Sheet codes matched to an ERP item', report.match.matched], ['… of which active', report.match.matchedActive],
    ['Sheet codes missing in the ERP', report.match.missingInErp], ['Active ERP items not in the sheet', report.match.extraActive],
    ['Inactive ERP items not in the sheet', report.match.extraInactive], ['… of which named by documents', report.erp.extraInactiveReferenced],
    ['Matched items with every compared field equal', report.match.fullyMatching],
    ['Indent Type backfill: set from sheet', report.backfill.counts.setFromSheet],
    ['Indent Type backfill: confirm (already the sheet value)', report.backfill.counts.confirmSheet],
    ['Indent Type backfill: clear (type not from the sheet)', report.backfill.counts.clearUnsourced],
    ['Indent Type backfill: kept (set by an ERP user)', report.backfill.counts.keptManual],
    ['Indent Type backfill blocked', report.backfill.blockedReason ?? 'No'],
  ];
  for (const [k, v] of kv) sum.addRow({ k, v });
  bold(sum);

  const fields = wb.addWorksheet('Fields');
  fields.columns = [
    { header: 'Field', key: 'label', width: 22 }, { header: 'Sheet column', key: 'header', width: 22 },
    { header: 'Compared', key: 'compared', width: 11 }, { header: 'Mismatches', key: 'mismatches', width: 12 },
    ...['DIFFERENT', 'MISSING_IN_ERP', 'NOT_IN_SHEET', 'INVALID_IN_SHEET', 'CASE_ONLY'].map((k) => ({ header: KIND_LABEL[k], key: k, width: 18 })),
  ];
  for (const f of report.fields) fields.addRow({ label: f.label, header: f.header ?? 'not in the tab', compared: f.compared, mismatches: f.mismatches, ...f.byKind });
  bold(fields);

  const types = wb.addWorksheet('Indent Types');
  types.columns = [
    { header: 'Indent Type', key: 'name', width: 40 }, { header: 'Sheet items', key: 'sheetItems', width: 12 },
    { header: 'ERP active items', key: 'erpActive', width: 16 }, { header: 'Same as sheet', key: 'erpMatchesSheet', width: 14 },
    { header: 'Sheet blank, set by ERP user', key: 'erpManual', width: 24 }, { header: 'Sheet blank, no source (guess)', key: 'erpUnsourced', width: 26 },
    { header: 'Sheet gives another type', key: 'erpSheetDiffers', width: 22 }, { header: 'Not in sheet', key: 'erpNotInSheet', width: 12 },
    { header: 'After backfill', key: 'after', width: 14 },
  ];
  const after = new Map(report.backfill.perType.map((t) => [t.id === null ? 'none' : String(t.id), t.after]));
  for (const t of report.indentTypes) types.addRow({ ...t, after: t.id === null && t.name !== 'Not classified' ? '' : after.get(t.id === null ? 'none' : String(t.id)) ?? 0 });
  bold(types);

  const findings = wb.addWorksheet('Findings');
  findings.columns = FINDING_COLUMNS;
  for (const r of findingRows(full)) findings.addRow(r);
  bold(findings);
  findings.autoFilter = { from: 'A1', to: 'H1' };

  const plan = wb.addWorksheet('Indent Type plan');
  plan.columns = [
    { header: 'Item Code', key: 'itemCode', width: 20 }, { header: 'Sheet Row', key: 'sheetRow', width: 11 },
    { header: 'Action', key: 'action', width: 32 }, { header: 'Indent Type now', key: 'beforeName', width: 40 },
    { header: 'Source now', key: 'beforeSource', width: 12 }, { header: 'Indent Type after', key: 'afterName', width: 40 },
  ];
  for (const l of full.plan.lines) plan.addRow({ ...l, action: ACTION_LABEL[l.action] ?? l.action, beforeName: l.beforeName ?? 'Not classified', beforeSource: l.beforeSource ?? 'none recorded', afterName: l.afterName ?? 'Not classified' });
  bold(plan);
  plan.autoFilter = { from: 'A1', to: 'F1' };

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* ── The backfill ───────────────────────────────────────────────────────────── */

export interface ApplyResult {
  backfillId: number;
  applied: number;
  counts: BackfillPlan['counts'];
  perType: BackfillPlan['perType'];
  source: Omit<SourceRead, 'grid'>;
}

/**
 * Applies the plan the caller previewed. The tab is read again and the plan worked out again
 * inside the transaction; anything different from the preview (the tab or the ERP changed)
 * refuses the whole apply, as does a single item that changed between planning and writing.
 */
export async function applyIndentTypeBackfill(fingerprint: string, actor: AuditActor, opts: { clearUnsourced?: boolean } = {}): Promise<ApplyResult> {
  const { tab, columns } = await itemTabMapping();
  const read = await readItemTab(tab, true);
  const sheet = parseItemMasterGrid(read.grid, columns);

  const result = await withTransaction(async (tx) => {
    const { items, indentTypes } = await loadErp(tx);
    const plan = planIndentTypeBackfill(sheet, items, indentTypes, { clearUnsourced: opts.clearUnsourced === true });
    if (plan.blockedReason) throw BusinessRuleError(`Nothing was changed. ${plan.blockedReason}`);
    if (plan.fingerprint !== fingerprint) {
      throw ConflictError('Nothing was changed: the Item Master tab or the ERP items changed since the preview. Preview the backfill again and check it before applying.');
    }
    if (plan.lines.length === 0) throw BusinessRuleError('Nothing to apply: every item already holds the Indent Type the sheet gives it.');

    const run = await txQueryOne<{ id: string }>(
      tx,
      `INSERT INTO item_indent_type_backfills
         (actor_user_id, actor_employee_id, actor_name, source_kind, source_label, source_sha256, sheet_rows,
          fingerprint, set_from_sheet, cleared, confirmed, summary)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) RETURNING id`,
      [actor.userId ?? null, actor.employeeId ?? null, actor.name ?? null, read.kind,
       read.label, read.sha256, sheet.dataRows, plan.fingerprint, plan.counts.setFromSheet, plan.counts.clearUnsourced,
       plan.counts.confirmSheet, JSON.stringify({ counts: plan.counts, perType: plan.perType, unresolvedValues: plan.unresolvedValues })],
    );
    const backfillId = Number(run!.id);
    const L = plan.lines;
    const changed = await txQuery<{ id: string }>(
      tx,
      `UPDATE items i
          SET indent_type_id = v.after_id, indent_type_source = v.after_source,
              updated_by = $6, updated_at = now()
         FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::bigint[], $5::text[])
              AS v(id, before_id, before_source, after_id, after_source)
        WHERE i.id = v.id AND i.deleted_at IS NULL
          AND i.indent_type_id IS NOT DISTINCT FROM v.before_id
          AND i.indent_type_source IS NOT DISTINCT FROM v.before_source
        RETURNING i.id`,
      [L.map((l) => l.itemId), L.map((l) => l.beforeId), L.map((l) => l.beforeSource), L.map((l) => l.afterId), L.map((l) => l.afterSource), actor.userId ?? null],
    );
    if (changed.length !== L.length) {
      throw ConflictError(`Nothing was changed: ${L.length - changed.length} item(s) changed while the backfill was being written. Preview it again.`);
    }
    await insertLines(tx, backfillId, L);
    // One audit row per changed item (owner rule for changes to existing records), besides
    // the run's summary row below and the before/after lines of item_indent_type_backfill_lines.
    for (const l of L) {
      await auditIn(tx, {
        actor, action: 'UPDATE', entity: 'items', entityId: l.itemId, entityLabel: l.itemCode,
        before: { indentTypeId: l.beforeId, indentType: l.beforeName, indentTypeSource: l.beforeSource },
        after: { indentTypeId: l.afterId, indentType: l.afterName, indentTypeSource: l.afterSource },
        message: `Indent Type backfill #${backfillId} (${ACTION_LABEL[l.action] ?? l.action}, sheet row ${l.sheetRow}): `
          + `${l.beforeName ?? 'Not classified'} -> ${l.afterName ?? 'Not classified'}.`,
      });
    }
    await auditIn(tx, {
      actor, action: 'UPDATE', entity: 'items', entityId: backfillId, entityLabel: `Indent Type backfill #${backfillId}`,
      before: { perType: plan.perType.map((t) => ({ indentType: t.name, items: t.before })) },
      after: { perType: plan.perType.map((t) => ({ indentType: t.name, items: t.after })) },
      message: `Indent Types replaced with the Item Master sheet's own (${read.label}): ${plan.counts.setFromSheet} set from the sheet, `
        + `${plan.counts.clearUnsourced} cleared (no type in the sheet and none recorded as set by a user), ${plan.counts.confirmSheet} confirmed as the sheet's. `
        + `Kept: ${plan.counts.keptManual} set by an ERP user, ${plan.counts.keptUnsourced} not from the sheet (not cleared). Every change is listed in backfill #${backfillId}.`,
    });
    return { backfillId, applied: changed.length, counts: plan.counts, perType: plan.perType };
  });

  invalidateItemCache();
  forgetReport();
  const { grid: _grid, ...source } = read;
  return { ...result, source };
}

async function insertLines(tx: Queryable, backfillId: number, L: BackfillLine[]): Promise<void> {
  await txQuery(
    tx,
    `INSERT INTO item_indent_type_backfill_lines
       (backfill_id, item_id, item_code, action, before_indent_type_id, before_indent_type, before_source,
        after_indent_type_id, after_indent_type, after_source, sheet_row)
     SELECT $1, v.item_id, v.item_code, v.action, v.before_id, v.before_name, v.before_source,
            v.after_id, v.after_name, v.after_source, v.sheet_row
       FROM unnest($2::bigint[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::bigint[], $9::text[], $10::text[], $11::int[])
            AS v(item_id, item_code, action, before_id, before_name, before_source, after_id, after_name, after_source, sheet_row)`,
    [backfillId, L.map((l) => l.itemId), L.map((l) => l.itemCode), L.map((l) => l.action), L.map((l) => l.beforeId),
     L.map((l) => l.beforeName), L.map((l) => l.beforeSource), L.map((l) => l.afterId), L.map((l) => l.afterName),
     L.map((l) => l.afterSource), L.map((l) => l.sheetRow)],
  );
}

export async function listBackfills(): Promise<unknown[]> {
  return query(
    `SELECT b.id, b.applied_at, b.actor_employee_id, b.actor_name, b.source_kind, b.source_label, b.sheet_rows,
            b.set_from_sheet, b.cleared, b.confirmed, b.summary, b.reverted_at, b.reverted_items,
            ru.employee_id AS reverted_by_employee_id, ru.employee_name AS reverted_by_name,
            (SELECT COUNT(*)::int FROM item_indent_type_backfill_lines l WHERE l.backfill_id = b.id) AS line_count
       FROM item_indent_type_backfills b
       LEFT JOIN users ru ON ru.id = b.reverted_by
      ORDER BY b.id DESC
      LIMIT 50`,
  );
}

export async function backfillLines(id: number, page: number, pageSize: number, action?: string): Promise<{ rows: unknown[]; total: number }> {
  const exists = await queryOne('SELECT id FROM item_indent_type_backfills WHERE id = $1', [id]);
  if (!exists) throw NotFoundError('Indent Type backfill');
  const filter = action ? 'AND action = $2' : '';
  const params: unknown[] = action ? [id, action] : [id];
  const total = await queryOne<{ n: string }>(`SELECT COUNT(*) AS n FROM item_indent_type_backfill_lines WHERE backfill_id = $1 ${filter}`, params);
  const rows = await query(
    `SELECT item_id, item_code, action, before_indent_type_id, before_indent_type, before_source,
            after_indent_type_id, after_indent_type, after_source, sheet_row
       FROM item_indent_type_backfill_lines WHERE backfill_id = $1 ${filter}
      ORDER BY item_code LIMIT ${Number(pageSize)} OFFSET ${Number((page - 1) * pageSize)}`,
    params,
  );
  return { rows, total: Number(total?.n ?? 0) };
}

/**
 * Puts back what a backfill changed. An item changed since (by the sync, a user or a later
 * backfill) keeps its current value and is counted as skipped.
 */
export async function revertBackfill(id: number, actor: AuditActor): Promise<{ reverted: number; skipped: number }> {
  const out = await withTransaction(async (tx) => {
    const run = await txQueryOne<{ id: string; reverted_at: string | null }>(
      tx, 'SELECT id, reverted_at FROM item_indent_type_backfills WHERE id = $1 FOR UPDATE', [id],
    );
    if (!run) throw NotFoundError('Indent Type backfill');
    if (run.reverted_at) throw ConflictError(`Backfill #${id} was already reverted.`);
    const total = await txQueryOne<{ n: string }>(tx, 'SELECT COUNT(*) AS n FROM item_indent_type_backfill_lines WHERE backfill_id = $1', [id]);
    const back = await txQuery<{ id: string }>(
      tx,
      `UPDATE items i
          SET indent_type_id = l.before_indent_type_id, indent_type_source = l.before_source,
              updated_by = $2, updated_at = now()
         FROM item_indent_type_backfill_lines l
        WHERE l.backfill_id = $1 AND i.id = l.item_id AND i.deleted_at IS NULL
          AND i.indent_type_id IS NOT DISTINCT FROM l.after_indent_type_id
          AND i.indent_type_source IS NOT DISTINCT FROM l.after_source
        RETURNING i.id`,
      [id, actor.userId ?? null],
    );
    await tx.query('UPDATE item_indent_type_backfills SET reverted_at = now(), reverted_by = $2, reverted_items = $3 WHERE id = $1', [id, actor.userId ?? null, back.length]);
    const skipped = Number(total?.n ?? 0) - back.length;
    await auditIn(tx, {
      actor, action: 'RESTORE', entity: 'items', entityId: id, entityLabel: `Indent Type backfill #${id} reverted`,
      message: `Indent Type backfill #${id} reverted: ${back.length} item(s) put back to their earlier Indent Type; ${skipped} item(s) had changed since and kept their current value.`,
    });
    return { reverted: back.length, skipped };
  });
  invalidateItemCache();
  forgetReport();
  return out;
}

export { fieldLabel };
