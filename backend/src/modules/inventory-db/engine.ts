/**
 * The Inventory Database export: ERP -> the ERP-owned spreadsheet, verified by read-back.
 *
 * One run:
 *   1. Adopt the spreadsheet on first use: it must hold no tab the ERP did not create except
 *      an empty default 'Sheet1' (removed once the ERP's tabs exist). A spreadsheet holding
 *      anything else is refused, so a mistyped id can never overwrite someone's workbook.
 *   2. Create any missing tab in workbook order and give it the source tab's format
 *      (template captured read-only from the workbooks).
 *   3. For each group of tabs whose ERP fingerprint changed (a category, the MLNs, the
 *      ledger, the reconciliation): build the rows from the ERP, compare them with the row
 *      index (what the sheet holds), and write only the difference — deletions, rewrites of
 *      changed rows, appends (plan.ts). A full export clears each tab's data area and writes
 *      every row again.
 *   4. Read back the hidden ERP-key column of every tab written: the keys must sit on the
 *      rows the index says, once each. A tab that drifted (sorted or edited by hand) is
 *      rewritten on the next run. A deep verification compares every cell.
 *
 * Nothing here reads the spreadsheet back INTO the ERP: stock is never changed by it.
 */
import { query, execute, withTransaction, txQuery } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { ConflictError } from '../../core/errors.js';
import { INVENTORY_CATEGORIES, type InventoryCategory } from '../../domain/inventory.js';
import { invDbConfig, forbiddenTarget } from './config.js';
import {
  spreadsheetInfo, batchUpdate, writeValues, clearRanges, readRanges, apiCalls, resetApiCalls, isQuota,
  type SheetTab, type SpreadsheetInfo,
} from './client.js';
import { type Cell, a1, colIndex, colLetter, rowDigest, sameCell, canonical } from './format.js';
import {
  TABS, TAB_BY_KEY, KEY_HEADER, ERP_HEADERS, templates, keyCol, withKey,
  stockRow, movementRow, adjustmentRow, mlnRow, ledgerRow, reconRow,
  type TabSpec, type TabTemplate, type TemplateCell,
} from './layout.js';
import { planTab, runs, type DesiredRow, type IndexEntry } from './plan.js';
import { loadCategory, loadMlns, loadLedger, loadReconciliation, fingerprints } from './data.js';

/* ── Result shapes ──────────────────────────────────────────────────────────── */

export interface TabRunReport {
  key: string;
  title: string;
  erpRows: number;
  sheetRows: number;
  appended: number;
  updated: number;
  deleted: number;
  unchanged: number;
  readBack: 'OK' | 'DRIFT' | 'NOT_CHECKED';
  note?: string;
}

export interface VerifyReport {
  key: string;
  title: string;
  rows: number;
  cellsCompared: number;
  mismatchedRows: number;
  missingKeys: number;
  unexpectedKeys: number;
  examples: string[];
}

export interface RunReport {
  status: 'SUCCESS' | 'FAILED' | 'BLOCKED';
  full: boolean;
  startedAt: string;
  durationMs: number;
  apiCalls: { reads: number; writes: number };
  tabs: TabRunReport[];
  verify: VerifyReport[];
  ruleMismatches: { category: string; code: string; live: number; computed: number }[];
  unplaced: string[];
  removedDefaultTab: boolean;
  message: string;
}

/* ── Format requests (from the captured templates) ─────────────────────────── */

const HEADER_FILL = { rgbColor: { red: 0.7137255, green: 0.84313726, blue: 0.65882355 } };
const SOLID = { style: 'SOLID', colorStyle: { rgbColor: {} } };
const ERP_HEADER_FORMAT = {
  backgroundColorStyle: HEADER_FILL,
  textFormat: { fontFamily: 'Calibri', fontSize: 11, bold: true },
  horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP',
  borders: { top: SOLID, bottom: SOLID, left: SOLID, right: SOLID },
};
const ERP_DATA_FORMAT = { textFormat: { fontFamily: 'Calibri', fontSize: 11 }, verticalAlignment: 'MIDDLE' };
const DATE_FORMAT = { type: 'DATE', pattern: 'dd"-"mm"-"yy' };

function erpTemplate(spec: TabSpec): TabTemplate {
  const headers = ERP_HEADERS[spec.key as keyof typeof ERP_HEADERS] ?? [];
  const wide = new Set(['Item Name', 'Supplier', 'Remarks', 'Status', 'Note', 'Tab']);
  return {
    key: spec.key, category: 'GENERAL', title: spec.title,
    source: { spreadsheetId: '', title: '', gid: 0, capturedAt: '' },
    headerRows: 1, width: spec.width, frozenRows: 1, frozenCols: 0, tabColor: null,
    filter: spec.kind === 'STATUS' ? null : { startRow: 0, startCol: 0, endCol: spec.width },
    widths: headers.map((h) => (h === 'Sr No' ? 60 : wide.has(h) ? 280 : 115)).concat(Array(Math.max(0, spec.width - headers.length)).fill(100)),
    heights: [42],
    cells: [headers.map((h) => (h ? { s: h, x: -1 } : { x: -1 }))],
    merges: [], dataFormats: Array(spec.width).fill(-2), validations: [],
  };
}

export function templateFor(spec: TabSpec): TabTemplate {
  return templates().templates[spec.key] ?? erpTemplate(spec);
}

function formatOf(index: number | null | undefined): Record<string, unknown> | null {
  if (index === -1) return ERP_HEADER_FORMAT;
  if (index === -2) return ERP_DATA_FORMAT;
  if (index === null || index === undefined) return null;
  return (templates().formats[index] as Record<string, unknown>) ?? null;
}

function cellData(c: TemplateCell | 0 | undefined): Record<string, unknown> {
  if (!c) return {};
  const out: Record<string, unknown> = {};
  if (c.f !== undefined) out.userEnteredValue = { formulaValue: c.f };
  else if (c.s !== undefined) out.userEnteredValue = { stringValue: c.s };
  else if (c.n !== undefined) out.userEnteredValue = { numberValue: c.n };
  else if (c.b !== undefined) out.userEnteredValue = { boolValue: c.b };
  const f = formatOf(c.x);
  if (f) out.userEnteredFormat = f;
  return out;
}

/**
 * A captured validation as a Sheets rule. A date rule captured without its operand (the
 * source's "date is …" with an empty value, WIP 'Inward WIP' C) is sent as "is a valid date",
 * which is what it enforces; a rule Sheets cannot hold (a list or range rule without values)
 * is left out rather than failing the tab's formatting.
 */
export function validationRule(v: TabTemplate['validations'][number]): Record<string, unknown> | null {
  const values = v.values.filter((x) => x !== undefined && x !== null && String(x) !== '');
  let type = v.type;
  if (type.startsWith('DATE_') && type !== 'DATE_IS_VALID' && values.length === 0) type = 'DATE_IS_VALID';
  if ((type === 'ONE_OF_LIST' || type === 'ONE_OF_RANGE') && values.length === 0) return null;
  return {
    condition: type === 'DATE_IS_VALID' ? { type } : { type, values: values.map((x) => ({ userEnteredValue: x })) },
    strict: v.strict, showCustomUi: v.ui,
  };
}

/** Number format, alignment and dropdowns of the data rows [fromRow, toRow) (zero-based). */
export function dataRowRequests(spec: TabSpec, sheetId: number, fromRow: number, toRow: number): unknown[] {
  if (toRow <= fromRow) return [];
  const t = templateFor(spec);
  const dates = new Set((spec.dateCols ?? []).map(colIndex));
  const reqs: unknown[] = [];
  for (let c = 0; c < spec.width; c += 1) {
    let f = formatOf(t.dataFormats[c]);
    if (dates.has(c)) {
      const nf = (f?.numberFormat as { type?: string } | undefined)?.type;
      if (nf !== 'DATE' && nf !== 'DATE_TIME') f = { ...(f ?? {}), numberFormat: DATE_FORMAT };
    }
    if (!f) continue;
    reqs.push({
      repeatCell: {
        range: { sheetId, startRowIndex: fromRow, endRowIndex: toRow, startColumnIndex: c, endColumnIndex: c + 1 },
        cell: { userEnteredFormat: f }, fields: 'userEnteredFormat',
      },
    });
  }
  for (const v of t.validations) {
    const rule = validationRule(v);
    if (!rule) continue;
    reqs.push({
      setDataValidation: {
        range: { sheetId, startRowIndex: fromRow, endRowIndex: toRow, startColumnIndex: v.col, endColumnIndex: v.col + 1 },
        rule,
      },
    });
  }
  return reqs;
}

/** Every format request of a tab: panes, widths, header block, data rows, filter, protection. */
export function formatRequests(spec: TabSpec, tab: SheetTab, rowCount: number): unknown[] {
  const t = templateFor(spec);
  const sheetId = tab.sheetId;
  const total = spec.width + 1; // + the hidden key column
  const reqs: unknown[] = [];
  reqs.push({
    updateSheetProperties: {
      properties: {
        sheetId,
        gridProperties: { frozenRowCount: t.frozenRows, frozenColumnCount: t.frozenCols },
        ...(t.tabColor ? { tabColorStyle: t.tabColor } : {}),
      },
      fields: `gridProperties.frozenRowCount,gridProperties.frozenColumnCount${t.tabColor ? ',tabColorStyle' : ''}`,
    },
  });
  for (let c = 0; c < spec.width; c += 1) {
    const w = t.widths[c] ?? 100;
    reqs.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: 'COLUMNS', startIndex: c, endIndex: c + 1 },
        properties: { pixelSize: Math.abs(w), hiddenByUser: w < 0 }, fields: 'pixelSize,hiddenByUser',
      },
    });
  }
  reqs.push({
    updateDimensionProperties: {
      range: { sheetId, dimension: 'COLUMNS', startIndex: spec.width, endIndex: spec.width + 1 },
      properties: { pixelSize: 120, hiddenByUser: true }, fields: 'pixelSize,hiddenByUser',
    },
  });
  t.heights.forEach((h, r) => reqs.push({
    updateDimensionProperties: {
      range: { sheetId, dimension: 'ROWS', startIndex: r, endIndex: r + 1 }, properties: { pixelSize: h }, fields: 'pixelSize',
    },
  }));
  reqs.push({ unmergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: spec.headerRows, startColumnIndex: 0, endColumnIndex: total } } });
  for (const [r0, r1, c0, c1] of t.merges) {
    reqs.push({ mergeCells: { range: { sheetId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 }, mergeType: 'MERGE_ALL' } });
  }
  const rows = [];
  for (let r = 0; r < spec.headerRows; r += 1) {
    const values = [];
    for (let c = 0; c < spec.width; c += 1) values.push(cellData(t.cells[r]?.[c]));
    values.push(r === spec.headerRows - 1 ? { userEnteredValue: { stringValue: KEY_HEADER } } : {});
    rows.push({ values });
  }
  reqs.push({ updateCells: { start: { sheetId, rowIndex: 0, columnIndex: 0 }, rows, fields: 'userEnteredValue,userEnteredFormat' } });
  reqs.push(...dataRowRequests(spec, sheetId, spec.headerRows, rowCount));
  if (t.filter) {
    reqs.push({
      setBasicFilter: {
        filter: { range: { sheetId, startRowIndex: t.filter.startRow, endRowIndex: rowCount, startColumnIndex: t.filter.startCol, endColumnIndex: t.filter.endCol } },
      },
    });
  }
  if (tab.protectedRangeIds.length === 0) {
    reqs.push({
      addProtectedRange: {
        protectedRange: {
          range: { sheetId },
          description: 'Maintained by the ZOLEX ERP (Inventory Database export). Changes made here are overwritten; record movements in the ERP.',
          warningOnly: true,
        },
      },
    });
  }
  return reqs;
}

/* ── Row index (SQL) ───────────────────────────────────────────────────────── */

async function loadIndex(tabKey: string): Promise<IndexEntry[]> {
  const rows = await query<{ row_key: string; row_no: number; digest: string }>(
    'SELECT row_key, row_no, digest FROM inventory_db_rows WHERE tab_key = $1 ORDER BY row_no', [tabKey],
  );
  return rows.map((r) => ({ key: r.row_key, rowNo: Number(r.row_no), digest: r.digest }));
}

/** Replaces the whole index of a tab (after deletions, or a full rewrite). */
async function replaceIndex(tabKey: string, entries: IndexEntry[]): Promise<void> {
  await withTransaction(async (tx) => {
    await txQuery(tx, 'DELETE FROM inventory_db_rows WHERE tab_key = $1', [tabKey]);
    for (let i = 0; i < entries.length; i += 2_000) {
      const chunk = entries.slice(i, i + 2_000).map((e) => ({ k: e.key, r: e.rowNo, d: e.digest }));
      await txQuery(
        tx,
        `INSERT INTO inventory_db_rows (tab_key, row_key, row_no, digest)
         SELECT $1, v.k, v.r, v.d FROM jsonb_to_recordset($2::jsonb) AS v(k text, r int, d text)`,
        [tabKey, JSON.stringify(chunk)],
      );
    }
  });
}

/** Records rows just written (upsert by key). */
async function upsertIndex(tabKey: string, entries: IndexEntry[]): Promise<void> {
  for (let i = 0; i < entries.length; i += 2_000) {
    const chunk = entries.slice(i, i + 2_000).map((e) => ({ k: e.key, r: e.rowNo, d: e.digest }));
    await execute(
      `INSERT INTO inventory_db_rows (tab_key, row_key, row_no, digest)
       SELECT $1, v.k, v.r, v.d FROM jsonb_to_recordset($2::jsonb) AS v(k text, r int, d text)
       ON CONFLICT (tab_key, row_key) DO UPDATE SET row_no = EXCLUDED.row_no, digest = EXCLUDED.digest`,
      [tabKey, JSON.stringify(chunk)],
    );
  }
}

/* ── Failures (dead letters) ───────────────────────────────────────────────── */

async function recordTabFailure(tabKey: string | null, operation: string, message: string): Promise<void> {
  const open = await query<{ id: string }>(
    `SELECT id::text AS id FROM inventory_db_failures
      WHERE resolved_at IS NULL AND COALESCE(tab_key, '') = COALESCE($1, '') AND operation = $2 LIMIT 1`,
    [tabKey, operation],
  );
  if (open[0]) {
    await execute(
      'UPDATE inventory_db_failures SET attempts = attempts + 1, last_failed_at = now(), error = $2 WHERE id = $1',
      [open[0].id, message.slice(0, 2000)],
    );
  } else {
    await execute(
      'INSERT INTO inventory_db_failures (tab_key, operation, error) VALUES ($1, $2, $3)',
      [tabKey, operation, message.slice(0, 2000)],
    );
  }
  if (tabKey) {
    await execute(
      `INSERT INTO inventory_db_tabs (tab_key, title, last_error) VALUES ($1, $2, $3)
       ON CONFLICT (tab_key) DO UPDATE SET last_error = EXCLUDED.last_error, updated_at = now()`,
      [tabKey, TAB_BY_KEY.get(tabKey)?.title ?? tabKey, message.slice(0, 2000)],
    );
  }
}

async function resolveFailures(tabKey: string | null): Promise<void> {
  await execute(
    `UPDATE inventory_db_failures SET resolved_at = now(), resolution = 'Succeeded on a later run'
      WHERE resolved_at IS NULL AND ($1::text IS NULL OR tab_key = $1 OR tab_key IS NULL)`,
    [tabKey],
  );
}

/* ── Writing one tab ───────────────────────────────────────────────────────── */

const MAX_CELLS_PER_CALL = 50_000;
const GROW_BY = 1_000;

interface TabState { tab: SheetTab; rowCount: number }

function desiredFor(spec: TabSpec, rows: { key: string; cells: Cell[] }[]): DesiredRow[] {
  return rows.map((r) => {
    const cells = withKey(spec, r.cells, r.key);
    if (spec.srNoCol !== undefined) cells[spec.srNoCol] = '';
    return { key: r.key, cells, digest: rowDigest(cells) };
  });
}

/** One row as sent: the position-numbered column is left out (null = leave the cell). */
function asSent(spec: TabSpec, cells: Cell[]): (Cell | null)[] {
  if (spec.srNoCol === undefined) return cells;
  return cells.map((c, i) => (i === spec.srNoCol ? null : c));
}

async function ensureRows(spec: TabSpec, state: TabState, lastRow: number): Promise<void> {
  if (lastRow < state.rowCount) return;
  const target = lastRow + GROW_BY;
  const add = target - state.rowCount;
  const filter = templateFor(spec).filter;
  await batchUpdate([
    { appendDimension: { sheetId: state.tab.sheetId, dimension: 'ROWS', length: add } },
    ...headerFormulaRequests(spec, state.tab.sheetId),
    ...dataRowRequests(spec, state.tab.sheetId, state.rowCount, target),
    // A basic filter does not grow with the grid: set again over every row.
    ...(filter ? [{
      setBasicFilter: {
        filter: { range: { sheetId: state.tab.sheetId, startRowIndex: filter.startRow, endRowIndex: target, startColumnIndex: filter.startCol, endColumnIndex: filter.endCol } },
      },
    }] : []),
  ], `grow ${spec.title} to ${target} rows`);
  state.rowCount = target;
  state.tab.rowCount = target;
}

export async function writeTab(
  spec: TabSpec, state: TabState, rows: { key: string; cells: Cell[] }[], full: boolean,
): Promise<{ report: TabRunReport; desired: DesiredRow[]; index: IndexEntry[] }> {
  const firstDataRow = spec.headerRows + 1;
  const lastColumn = colLetter(keyCol(spec));
  const desired = desiredFor(spec, rows);
  if (full) {
    await clearRanges([a1(spec.title, `A${firstDataRow}:${lastColumn}`)], `clear ${spec.title}`);
    await replaceIndex(spec.key, []);
  }
  const index = full ? [] : await loadIndex(spec.key);
  const plan = planTab(index, desired, firstDataRow);
  const report: TabRunReport = {
    key: spec.key, title: spec.title, erpRows: desired.length, sheetRows: plan.dataRows,
    appended: plan.appends.length, updated: plan.updates.length, deleted: plan.deletes.length, unchanged: plan.unchanged,
    readBack: 'NOT_CHECKED',
  };

  if (plan.deletes.length > 0) {
    // Bottom-up, so every row number stays valid while the others go.
    const requests = plan.deletes.map((r) => ({
      deleteDimension: { range: { sheetId: state.tab.sheetId, dimension: 'ROWS', startIndex: r - 1, endIndex: r } },
    }));
    for (let i = 0; i < requests.length; i += 500) await batchUpdate(requests.slice(i, i + 500), `remove ${requests.length} row(s) from ${spec.title}`);
    state.rowCount -= plan.deletes.length;
    state.tab.rowCount = state.rowCount;
    // Recorded at once: the rows below moved up, whatever happens next.
    const deletedKeys = new Set(index.filter((e) => plan.deletes.includes(e.rowNo)).map((e) => e.key));
    const asc = [...plan.deletes].sort((a, b) => a - b);
    const shifted = index.filter((e) => !deletedKeys.has(e.key)).map((e) => {
      let below = 0;
      for (const d of asc) if (d < e.rowNo) below += 1;
      return { ...e, rowNo: e.rowNo - below };
    });
    await replaceIndex(spec.key, shifted);
  }

  const lastRow = Math.max(firstDataRow - 1, ...plan.index.map((e) => e.rowNo));
  await ensureRows(spec, state, lastRow + 1);

  const writes = [...plan.updates, ...plan.appends];
  const width = spec.width + 1;
  const perCall = Math.max(1, Math.floor(MAX_CELLS_PER_CALL / width));
  const blocks = runs(writes).flatMap((run) => {
    const out: typeof run[] = [];
    for (let i = 0; i < run.length; i += perCall) out.push(run.slice(i, i + perCall));
    return out;
  });
  let batch: { range: string; values: (Cell | null)[][] }[] = [];
  let batchEntries: IndexEntry[] = [];
  let batchCells = 0;
  const digestOf = new Map(desired.map((d) => [d.key, d.digest]));
  const flush = async () => {
    if (batch.length === 0) return;
    await writeValues(batch, `write ${batchEntries.length} row(s) to ${spec.title}`);
    await upsertIndex(spec.key, batchEntries);
    batch = []; batchEntries = []; batchCells = 0;
  };
  for (const block of blocks) {
    if (batchCells + block.length * width > MAX_CELLS_PER_CALL) await flush();
    const r0 = block[0]!.rowNo;
    const r1 = block[block.length - 1]!.rowNo;
    batch.push({ range: a1(spec.title, `A${r0}:${lastColumn}${r1}`), values: block.map((b) => asSent(spec, b.cells)) });
    batchEntries.push(...block.map((b) => ({ key: b.key, rowNo: b.rowNo, digest: digestOf.get(b.key)! })));
    batchCells += block.length * width;
  }
  await flush();

  if (spec.srNoCol !== undefined && plan.renumberFrom !== null && plan.dataRows > 0) {
    const col = colLetter(spec.srNoCol);
    const last = firstDataRow + plan.dataRows - 1;
    if (plan.renumberFrom <= last) {
      const values: Cell[][] = [];
      for (let r = plan.renumberFrom; r <= last; r += 1) values.push([r - firstDataRow + 1]);
      for (let i = 0; i < values.length; i += 40_000) {
        const from = plan.renumberFrom + i;
        const part = values.slice(i, i + 40_000);
        await writeValues([{ range: a1(spec.title, `${col}${from}:${col}${from + part.length - 1}`), values: part }], `number rows of ${spec.title}`);
      }
    }
  }
  // The index is already current: deletions were recorded at once, each write as it landed.
  return { report, desired, index: plan.index };
}

/* ── Read-back verification ────────────────────────────────────────────────── */

/** The hidden key column of each tab must list the index's keys, in row order, once each. */
export async function verifyKeys(specs: TabSpec[]): Promise<Map<string, { ok: boolean; sheetRows: number; note: string }>> {
  const out = new Map<string, { ok: boolean; sheetRows: number; note: string }>();
  if (specs.length === 0) return out;
  const ranges = specs.map((s) => a1(s.title, `${colLetter(keyCol(s))}${s.headerRows + 1}:${colLetter(keyCol(s))}`));
  const values = await readRanges(ranges, `read back the ERP keys of ${specs.length} tab(s)`);
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const keys = (values[i] ?? []).map((r) => canonical((r as unknown[])[0]));
    while (keys.length && keys[keys.length - 1] === '') keys.pop();
    const index = await loadIndex(spec.key);
    const expected = index.map((e) => e.key);
    let ok = keys.length === expected.length;
    let note = ok ? '' : `the sheet holds ${keys.length} row(s), the ERP wrote ${expected.length}`;
    if (ok) {
      for (let r = 0; r < expected.length; r += 1) {
        if (keys[r] !== expected[r]) { ok = false; note = `row ${spec.headerRows + 1 + r} holds ${String(keys[r]) || 'nothing'}, the ERP wrote ${expected[r]} there`; break; }
      }
    }
    if (ok && new Set(keys).size !== keys.length) { ok = false; note = 'a record appears on more than one row'; }
    out.set(spec.key, { ok, sheetRows: keys.length, note });
  }
  return out;
}

/** Every cell of every row, against what the ERP holds now. */
export async function deepVerify(spec: TabSpec, desired: DesiredRow[]): Promise<VerifyReport> {
  const firstDataRow = spec.headerRows + 1;
  const lastColumn = colLetter(keyCol(spec));
  const report: VerifyReport = {
    key: spec.key, title: spec.title, rows: 0, cellsCompared: 0, mismatchedRows: 0, missingKeys: 0, unexpectedKeys: 0, examples: [],
  };
  const byKey = new Map(desired.map((d) => [d.key, d]));
  const seen = new Set<string>();
  const pageRows = Math.max(500, Math.floor(80_000 / (spec.width + 1)));
  const total = Math.max(desired.length, 1);
  for (let start = firstDataRow; start < firstDataRow + total + pageRows; start += pageRows) {
    const end = start + pageRows - 1;
    const [page] = await readRanges([a1(spec.title, `A${start}:${lastColumn}${end}`)], `verify ${spec.title} rows ${start}-${end}`);
    const rows = (page ?? []) as unknown[][];
    if (rows.length === 0) break;
    rows.forEach((row, i) => {
      const rowNo = start + i;
      const key = String(canonical(row[spec.width]));
      if (!key) {
        if (row.some((c) => canonical(c) !== '')) { report.unexpectedKeys += 1; if (report.examples.length < 5) report.examples.push(`row ${rowNo}: cells without an ERP key`); }
        return;
      }
      report.rows += 1;
      const d = byKey.get(key);
      if (!d) { report.unexpectedKeys += 1; if (report.examples.length < 5) report.examples.push(`row ${rowNo}: ${key} is not an ERP record now`); return; }
      if (seen.has(key)) { report.unexpectedKeys += 1; if (report.examples.length < 5) report.examples.push(`row ${rowNo}: ${key} appears twice`); return; }
      seen.add(key);
      let bad = '';
      for (let c = 0; c <= spec.width; c += 1) {
        const want: Cell = c === spec.srNoCol ? rowNo - firstDataRow + 1 : d.cells[c] ?? '';
        report.cellsCompared += 1;
        if (!sameCell(want, row[c])) { bad = `${colLetter(c)}${rowNo}: wrote ${JSON.stringify(want)}, reads ${JSON.stringify(row[c] ?? '')}`; break; }
      }
      if (bad) { report.mismatchedRows += 1; if (report.examples.length < 5) report.examples.push(bad); }
    });
    if (rows.length < pageRows) break;
  }
  report.missingKeys = desired.filter((d) => !seen.has(d.key)).length;
  return report;
}

/* ── Building a group's rows ───────────────────────────────────────────────── */

export interface GroupRows { specs: TabSpec[]; rows: Map<string, { key: string; cells: Cell[] }[]>; ruleMismatches: RunReport['ruleMismatches']; unplaced: string[] }

export async function buildGroup(group: string): Promise<GroupRows> {
  const rows = new Map<string, { key: string; cells: Cell[] }[]>();
  if (group.startsWith('CAT.')) {
    const category = group.slice(4) as InventoryCategory;
    const data = await loadCategory(category);
    const specs = TABS.filter((t) => t.category === category);
    for (const spec of specs) {
      if (spec.kind === 'STOCK') rows.set(spec.key, data.stock.map((s) => ({ key: s.key, cells: stockRow(spec, s) })));
      else if (spec.kind === 'ADJUSTMENT') rows.set(spec.key, (data.movements.get(spec.key) ?? []).map((m) => ({ key: m.key, cells: adjustmentRow(spec, m) })));
      else rows.set(spec.key, (data.movements.get(spec.key) ?? []).map((m) => ({ key: m.key, cells: movementRow(spec, m) })));
    }
    return {
      specs, rows,
      ruleMismatches: data.ruleMismatches.map((m) => ({ category, ...m })),
      unplaced: data.unplaced,
    };
  }
  const spec = TAB_BY_KEY.get(group)!;
  if (group === 'ERP.MLN') rows.set(group, (await loadMlns()).map((r) => ({ key: r.key, cells: mlnRow(spec, r) })));
  else if (group === 'ERP.LEDGER') rows.set(group, (await loadLedger()).map((r) => ({ key: r.key, cells: ledgerRow(spec, r) })));
  else if (group === 'ERP.RECON') rows.set(group, (await loadReconciliation()).map((r) => ({ key: r.key, cells: reconRow(spec, r) })));
  return { specs: [spec], rows, ruleMismatches: [], unplaced: [] };
}

export const GROUPS = [...INVENTORY_CATEGORIES.map((c) => `CAT.${c}`), 'ERP.MLN', 'ERP.LEDGER', 'ERP.RECON'];

function groupOf(spec: TabSpec): string {
  return spec.category ? `CAT.${spec.category}` : spec.key;
}

/* ── Structure: adopt, create tabs, format, remove the empty default tab ──── */

const DEFAULT_TAB = /^Sheet1$/;

async function adopt(info: SpreadsheetInfo, spreadsheetId: string): Promise<void> {
  const mine = new Set(TABS.map((t) => t.title));
  const foreign = info.tabs.filter((t) => !mine.has(t.title));
  if (foreign.length > 0) {
    const values = await readRanges(foreign.map((t) => a1(t.title, 'A1:ZZ')), 'check the tabs already in the spreadsheet');
    const used = foreign.filter((t, i) => (values[i] ?? []).some((row) => (row as unknown[]).some((c) => canonical(c) !== '')));
    const named = foreign.filter((t) => !DEFAULT_TAB.test(t.title));
    if (used.length > 0 || named.length > 0) {
      throw ConflictError(
        `The spreadsheet already holds tab(s) the ERP did not create (${[...new Set([...used, ...named].map((t) => t.title))].join(', ')}). `
        + 'The Inventory Database must be its own, new spreadsheet: nothing was written.',
      );
    }
  }
  await withTransaction(async (tx) => {
    await txQuery(tx, 'DELETE FROM inventory_db_rows');
    await txQuery(tx, 'DELETE FROM inventory_db_tabs');
    await txQuery(
      tx,
      `UPDATE inventory_db_state SET spreadsheet_id = $1, full_export_requested_at = COALESCE(full_export_requested_at, now()),
              last_full_export_at = NULL, updated_at = now() WHERE id = 1`,
      [spreadsheetId],
    );
  });
  logger.info(`Inventory DB sheet: adopted spreadsheet ${spreadsheetId}; a full export follows.`);
}

/**
 * The last sheet row a header formula of the tab refers to ("SUMIFS($I$12:$I$6611 …)" -> 6611).
 * The grid must reach it BEFORE the header is written: Sheets moves the end of a range that
 * lies past the grid each time rows are appended, so a header written into a short grid
 * would no longer read the rows the workbook's formula reads.
 */
export function headerRowReach(t: TabTemplate): number {
  let reach = 0;
  for (const row of t.cells) {
    for (const c of row) {
      if (!c || !c.f) continue;
      for (const m of c.f.matchAll(/\$?[A-Z]{1,3}\$?(\d{1,7})(?![\d(])/g)) reach = Math.max(reach, Number(m[1]));
    }
  }
  return reach;
}

/** A formula range ending further down than this is open-ended in the workbook ("H8:H1049604"), not a grid size. */
const REACH_CAP = 100_000;

/** Rows a tab's grid needs before its header is written (header + growth room, and every row a header formula reads). */
export function minimumRows(spec: TabSpec): number {
  const reach = headerRowReach(templateFor(spec));
  return Math.max(spec.headerRows + GROW_BY, reach <= REACH_CAP ? reach + 1 : 0);
}

/**
 * The header formulas of a tab, written again exactly as the workbook has them. Sent in the
 * same call as every row growth: a range ending past the grid (a workbook's open-ended
 * "COUNTA(H8:H1049604)") is moved by Sheets when rows are appended, and this puts it back.
 */
export function headerFormulaRequests(spec: TabSpec, sheetId: number): unknown[] {
  const reqs: unknown[] = [];
  templateFor(spec).cells.forEach((row, r) => row.forEach((c, col) => {
    if (!c || !c.f || r >= spec.headerRows || col >= spec.width) return;
    reqs.push({
      updateCells: {
        start: { sheetId, rowIndex: r, columnIndex: col },
        rows: [{ values: [{ userEnteredValue: { formulaValue: c.f } }] }],
        fields: 'userEnteredValue',
      },
    });
  }));
  return reqs;
}

async function ensureTabs(info: SpreadsheetInfo, forceFormat: boolean): Promise<{ tabs: Map<string, TabState>; removedDefaultTab: boolean }> {
  const byTitle = new Map(info.tabs.map((t) => [t.title, t]));
  const missing = TABS.filter((t) => !byTitle.has(t.title));
  if (missing.length > 0) {
    const res = await batchUpdate(missing.map((spec) => ({
      addSheet: {
        properties: {
          title: spec.title, index: TABS.indexOf(spec),
          gridProperties: { rowCount: minimumRows(spec), columnCount: spec.width + 1 },
        },
      },
    })), `create ${missing.length} tab(s)`);
    for (const reply of res?.replies ?? []) {
      const p = reply?.addSheet?.properties;
      if (p) byTitle.set(String(p.title), {
        sheetId: Number(p.sheetId), title: String(p.title), index: Number(p.index ?? 0),
        rowCount: Number(p.gridProperties?.rowCount ?? 0), columnCount: Number(p.gridProperties?.columnCount ?? 0),
        protectedRangeIds: [], hasFilter: false,
      });
    }
  }
  const tabs = new Map<string, TabState>();
  const created = new Set(missing.map((m) => m.title));
  for (const spec of TABS) {
    const tab = byTitle.get(spec.title);
    if (!tab) throw new Error(`Tab ${spec.title} could not be created.`);
    // Grid wide enough for the table and its key column.
    if (tab.columnCount < spec.width + 1) {
      await batchUpdate([{ appendDimension: { sheetId: tab.sheetId, dimension: 'COLUMNS', length: spec.width + 1 - tab.columnCount } }], `widen ${spec.title}`);
      tab.columnCount = spec.width + 1;
    }
    // Rows every header formula reads exist before the header is (re)written.
    if ((created.has(spec.title) || forceFormat) && tab.rowCount < minimumRows(spec)) {
      await batchUpdate([
        { appendDimension: { sheetId: tab.sheetId, dimension: 'ROWS', length: minimumRows(spec) - tab.rowCount } },
        ...headerFormulaRequests(spec, tab.sheetId),
      ], `lengthen ${spec.title}`);
      tab.rowCount = minimumRows(spec);
    }
    tabs.set(spec.key, { tab, rowCount: tab.rowCount });
    if (created.has(spec.title) || forceFormat) {
      await batchUpdate(formatRequests(spec, tab, tab.rowCount), `format ${spec.title}`);
      tab.protectedRangeIds = [1];
      await execute(
        `INSERT INTO inventory_db_tabs (tab_key, title, sheet_id, formatted_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (tab_key) DO UPDATE SET title = EXCLUDED.title, sheet_id = EXCLUDED.sheet_id, formatted_at = now(), updated_at = now()`,
        [spec.key, spec.title, tab.sheetId],
      );
    }
  }
  // The default tab of a new spreadsheet goes once the ERP's tabs exist — only when empty.
  let removedDefaultTab = false;
  const defaults = info.tabs.filter((t) => DEFAULT_TAB.test(t.title) && !TABS.some((s) => s.title === t.title));
  if (defaults.length > 0) {
    const values = await readRanges(defaults.map((t) => a1(t.title, 'A1:ZZ')), 'check the default tab is empty');
    const empty = defaults.filter((t, i) => !(values[i] ?? []).some((row) => (row as unknown[]).some((c) => canonical(c) !== '')));
    if (empty.length > 0) {
      await batchUpdate(empty.map((t) => ({ deleteSheet: { sheetId: t.sheetId } })), 'remove the empty default tab');
      removedDefaultTab = true;
    }
  }
  return { tabs, removedDefaultTab };
}

/* ── The status tab ────────────────────────────────────────────────────────── */

async function writeStatusTab(state: TabState, reports: TabRunReport[], verify: VerifyReport[], run: Pick<RunReport, 'full' | 'startedAt' | 'ruleMismatches'>): Promise<void> {
  const spec = TAB_BY_KEY.get('ERP.STATUS')!;
  const rows = await query<{ tab_key: string; title: string; erp_rows: number | null; sheet_rows: number | null; last_written_at: string | null; verify_status: string | null; verified_at: string | null; verify_note: string | null }>(
    `SELECT tab_key, title, erp_rows, sheet_rows,
            to_char(last_written_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS last_written_at,
            verify_status, to_char(verified_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS verified_at, verify_note
       FROM inventory_db_tabs`,
  );
  const byKey = new Map(rows.map((r) => [r.tab_key, r]));
  const values: Cell[][] = [];
  for (const t of TABS) {
    if (t.kind === 'STATUS') continue;
    const r = byKey.get(t.key);
    values.push([t.title, r?.erp_rows ?? '', r?.sheet_rows ?? '', r?.last_written_at ?? '', r?.verify_status ?? '', r?.verified_at ?? '', r?.verify_note ?? '', '', '', '']);
  }
  values.push(Array(10).fill(''));
  const when = new Date(run.startedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  values.push([`Last export run: ${when} IST (${run.full ? 'full export' : 'changes only'})`, '', '', '', '', '', '', '', '', '']);
  values.push(['Written by the ZOLEX ERP. The ERP never reads this spreadsheet back into stock.', '', '', '', '', '', '', '', '', '']);
  values.push([`Category stock rule mismatches (opening + inward − outward + adjustment ≠ live stock): ${run.ruleMismatches.length}`, '', '', '', '', '', '', '', '', '']);
  for (const m of run.ruleMismatches.slice(0, 20)) values.push([`  ${m.category} ${m.code}: live ${m.live}, rule ${m.computed}`, '', '', '', '', '', '', '', '', '']);
  while (values.length < 60) values.push(Array(10).fill(''));
  void reports; void verify;
  await ensureRows(spec, state, values.length + 2);
  await writeValues([{ range: a1(spec.title, `A2:J${values.length + 1}`), values }], 'write the export status');
}

/** Spreadsheet ids other syncs are configured with in app_settings (the business sheet id override). */
async function configuredSheetIds(): Promise<string[]> {
  const rows = await query<{ value: unknown }>(
    `SELECT value FROM app_settings WHERE key IN ('google_sync.sheet_id', 'google_db.spreadsheet_id', 'inventory_sync.spreadsheet_id')`,
  ).catch(() => [] as { value: unknown }[]);
  return rows.map((r) => String(typeof r.value === 'string' ? r.value : JSON.stringify(r.value ?? '')).replace(/^"|"$/g, '').trim()).filter(Boolean);
}

/* ── One run ───────────────────────────────────────────────────────────────── */

let running = false;
export function isRunning(): boolean { return running; }

export interface RunOptions { full?: boolean; deepVerify?: boolean; reason?: string }

export async function runExport(opts: RunOptions = {}): Promise<RunReport> {
  if (running) throw ConflictError('An Inventory Database export is already running.');
  running = true;
  const started = Date.now();
  resetApiCalls();
  const report: RunReport = {
    status: 'SUCCESS', full: Boolean(opts.full), startedAt: new Date(started).toISOString(), durationMs: 0,
    apiCalls: { reads: 0, writes: 0 }, tabs: [], verify: [], ruleMismatches: [], unplaced: [], removedDefaultTab: false, message: '',
  };
  let currentTab: string | null = null;
  try {
    const cfg = invDbConfig();
    if (!cfg.configured) throw ConflictError(cfg.reason ?? 'The Inventory Database spreadsheet is not configured.');
    const forbidden = forbiddenTarget(cfg.spreadsheetId, await configuredSheetIds());
    if (forbidden) throw ConflictError(`GOOGLE_INV_DB_SPREADSHEET_ID names ${forbidden}; the Inventory Database must be its own spreadsheet. Nothing was written.`);
    await execute('UPDATE inventory_db_state SET last_attempt_at = now(), updated_at = now() WHERE id = 1');
    const [state] = await query<{ spreadsheet_id: string | null; full_export_requested_at: string | null; deep_verify_requested_at: string | null; last_full_export_at: string | null }>(
      'SELECT spreadsheet_id, full_export_requested_at, deep_verify_requested_at, last_full_export_at FROM inventory_db_state WHERE id = 1',
    );
    let info = await spreadsheetInfo();
    if (!state || state.spreadsheet_id !== cfg.spreadsheetId) {
      await adopt(info, cfg.spreadsheetId);
      info = await spreadsheetInfo();
    }
    const [st] = await query<{ full_export_requested_at: string | null; deep_verify_requested_at: string | null; last_full_export_at: string | null }>(
      'SELECT full_export_requested_at, deep_verify_requested_at, last_full_export_at FROM inventory_db_state WHERE id = 1',
    );
    const full = Boolean(opts.full || st?.full_export_requested_at || !st?.last_full_export_at);
    const deep = Boolean(opts.deepVerify || st?.deep_verify_requested_at || full);
    report.full = full;
    if (full) await execute('UPDATE inventory_db_state SET full_export_started_at = now() WHERE id = 1');

    const { tabs, removedDefaultTab } = await ensureTabs(info, full);
    report.removedDefaultTab = removedDefaultTab;

    const prints = await fingerprints();
    const stored = new Map((await query<{ tab_key: string; fingerprint: string | null; needs_rewrite: boolean }>(
      'SELECT tab_key, fingerprint, needs_rewrite FROM inventory_db_tabs',
    )).map((r) => [r.tab_key, r]));

    const written: TabSpec[] = [];
    const desiredByTab = new Map<string, DesiredRow[]>();
    for (const group of GROUPS) {
      const specs = TABS.filter((t) => groupOf(t) === group && t.kind !== 'STATUS');
      const fp = prints.get(group) ?? '';
      const rewrite = specs.filter((s) => stored.get(s.key)?.needs_rewrite);
      const changed = full || rewrite.length > 0 || deep || specs.some((s) => stored.get(s.key)?.fingerprint !== fp);
      if (!changed) continue;
      const built = await buildGroup(group);
      report.ruleMismatches.push(...built.ruleMismatches);
      report.unplaced.push(...built.unplaced);
      for (const spec of built.specs) {
        currentTab = spec.key;
        const state = tabs.get(spec.key)!;
        const tabFull = full || rewrite.includes(spec);
        const { report: r, desired } = await writeTab(spec, state, built.rows.get(spec.key) ?? [], tabFull);
        report.tabs.push(r);
        desiredByTab.set(spec.key, desired);
        if (tabFull || r.appended + r.updated + r.deleted > 0) written.push(spec);
        await execute(
          `INSERT INTO inventory_db_tabs (tab_key, title, sheet_id, data_rows, fingerprint, erp_rows, last_written_at, rows_written, needs_rewrite, last_error)
           VALUES ($1, $2, $3, $4, $5, $6, now(), $7, FALSE, NULL)
           ON CONFLICT (tab_key) DO UPDATE SET title = EXCLUDED.title, sheet_id = EXCLUDED.sheet_id, data_rows = EXCLUDED.data_rows,
                 fingerprint = EXCLUDED.fingerprint, erp_rows = EXCLUDED.erp_rows,
                 last_written_at = CASE WHEN $7 > 0 THEN now() ELSE inventory_db_tabs.last_written_at END,
                 rows_written = inventory_db_tabs.rows_written + $7, needs_rewrite = FALSE, last_error = NULL, updated_at = now()`,
          [spec.key, spec.title, state.tab.sheetId, r.sheetRows, fp, r.erpRows, r.appended + r.updated + r.deleted],
        );
        await resolveFailures(spec.key);
      }
      currentTab = null;
    }

    // Every tab is written: a full export is done. Its verification (reads, on the quota other
    // syncs share) is kept as a request of its own, so a 429 while verifying retries only the
    // verification, never the whole export again.
    if (full) {
      await execute(
        `UPDATE inventory_db_state SET full_export_requested_at = NULL, last_full_export_at = now(),
                deep_verify_requested_at = COALESCE(deep_verify_requested_at, now()), updated_at = now() WHERE id = 1`,
      );
    }

    // Read-back: the keys of every tab written in this run sit where the ERP put them.
    const keyCheck = await verifyKeys(written.length > 0 || deep ? (deep ? TABS.filter((t) => t.kind !== 'STATUS') : written) : []);
    for (const [key, v] of keyCheck) {
      const r = report.tabs.find((t) => t.key === key);
      if (r) { r.readBack = v.ok ? 'OK' : 'DRIFT'; r.sheetRows = v.sheetRows; if (!v.ok) r.note = v.note; }
      await execute(
        `UPDATE inventory_db_tabs SET sheet_rows = $2, verify_status = $3, verify_note = $4, verified_at = now(),
                needs_rewrite = $5, updated_at = now() WHERE tab_key = $1`,
        [key, v.sheetRows, v.ok ? 'KEYS_OK' : 'DRIFT', v.ok ? null : v.note, !v.ok],
      );
    }
    if (deep) {
      for (const spec of TABS.filter((t) => t.kind !== 'STATUS')) {
        let desired = desiredByTab.get(spec.key);
        if (!desired) {
          const built = await buildGroup(groupOf(spec));
          desired = desiredFor(spec, built.rows.get(spec.key) ?? []);
        }
        const v = await deepVerify(spec, desired);
        report.verify.push(v);
        const ok = v.mismatchedRows === 0 && v.missingKeys === 0 && v.unexpectedKeys === 0;
        await execute(
          `UPDATE inventory_db_tabs SET verify_status = $2, verify_note = $3, verified_at = now(), needs_rewrite = needs_rewrite OR $4, updated_at = now()
            WHERE tab_key = $1`,
          [spec.key, ok ? 'CELLS_OK' : 'MISMATCH', ok ? `${v.rows} rows, ${v.cellsCompared} cells equal the ERP` : v.examples.join(' | ').slice(0, 1000), !ok],
        );
      }
      await execute('UPDATE inventory_db_state SET deep_verify_requested_at = NULL, last_verified_at = now() WHERE id = 1');
    }

    const statusState = tabs.get('ERP.STATUS')!;
    if (written.length > 0 || deep || full) await writeStatusTab(statusState, report.tabs, report.verify, report);

    const drift = report.tabs.filter((t) => t.readBack === 'DRIFT').length + report.verify.filter((v) => v.mismatchedRows + v.missingKeys + v.unexpectedKeys > 0).length;
    report.message = drift > 0
      ? `${drift} tab(s) did not read back as written; they are rewritten on the next run.`
      : `${report.tabs.reduce((s, t) => s + t.appended + t.updated + t.deleted, 0)} row change(s) written to ${written.length} tab(s); read-back matched.`;
    await execute(
      `UPDATE inventory_db_state SET last_success_at = now(), last_error = NULL, consecutive_failures = 0, next_attempt_at = now(),
              full_export_requested_at = CASE WHEN $1 THEN NULL ELSE full_export_requested_at END,
              last_full_export_at = CASE WHEN $1 THEN now() ELSE last_full_export_at END,
              run_requested_at = NULL, updated_at = now() WHERE id = 1`,
      [full],
    );
    await resolveFailures(null);
  } catch (err) {
    report.status = err instanceof Error && /did not create|must be its own/.test(err.message) ? 'BLOCKED' : 'FAILED';
    report.message = err instanceof Error ? err.message : String(err);
    await recordTabFailure(currentTab, isQuota(err) ? 'QUOTA' : currentTab ? 'WRITE_TAB' : 'RUN', report.message).catch(() => undefined);
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { runReport: report });
  } finally {
    report.apiCalls = apiCalls();
    report.durationMs = Date.now() - started;
    running = false;
    await execute('UPDATE inventory_db_state SET last_run = $1::jsonb, updated_at = now() WHERE id = 1', [JSON.stringify({
      ...report, tabs: report.tabs, verify: report.verify.map((v) => ({ ...v, examples: v.examples.slice(0, 3) })),
    })]).catch(() => undefined);
  }
  return report;
}

/* ── Status (for the admin screen) ─────────────────────────────────────────── */

export async function exportStatus(): Promise<Record<string, unknown>> {
  const cfg = invDbConfig();
  const [state] = await query<Record<string, unknown>>(
    `SELECT spreadsheet_id, full_export_requested_at, full_export_started_at, last_full_export_at, deep_verify_requested_at,
            run_requested_at, last_attempt_at, last_success_at, last_verified_at, last_error, consecutive_failures, next_attempt_at, last_run
       FROM inventory_db_state WHERE id = 1`,
  );
  const tabs = await query<Record<string, unknown>>(
    `SELECT tab_key, title, sheet_id, data_rows, erp_rows, sheet_rows, verify_status, verify_note, verified_at, last_written_at,
            rows_written, needs_rewrite, last_error, formatted_at FROM inventory_db_tabs`,
  );
  const byKey = new Map(tabs.map((t) => [String(t.tab_key), t]));
  const failures = await query<Record<string, unknown>>(
    `SELECT id, tab_key, operation, error, attempts, first_failed_at, last_failed_at FROM inventory_db_failures
      WHERE resolved_at IS NULL ORDER BY last_failed_at DESC LIMIT 50`,
  );
  return {
    configured: cfg.configured,
    enabled: cfg.enabled,
    reason: cfg.reason ?? null,
    spreadsheetId: cfg.spreadsheetId || null,
    spreadsheetUrl: cfg.spreadsheetId ? `https://docs.google.com/spreadsheets/d/${cfg.spreadsheetId}` : null,
    keySource: cfg.keySource,
    intervalMinutes: cfg.intervalMinutes,
    running,
    adopted: Boolean(state?.spreadsheet_id) && state?.spreadsheet_id === cfg.spreadsheetId,
    state: state ? { ...state, last_run: undefined } : null,
    lastRun: state?.last_run ?? null,
    tabs: TABS.filter((t) => t.kind !== 'STATUS').map((t) => ({ key: t.key, title: t.title, category: t.category ?? null, ...(byKey.get(t.key) ?? {}) })),
    failures,
  };
}
