/**
 * Reads Purchase FMS column BE ("Pending Order") for the FMS CLOSE worker (owner directive 3-Dec-2026).
 *
 * ONE values.batchGet per run, read only: 'Purchase FMS'!D7:G (Indent No, Indent Qty, Item Code,
 * Item Description; one row per indent line) and 'Purchase FMS'!BE1:BE (rows 1-6 hold the header,
 * "Pending Purchase Order"). FORMATTED_VALUE, as a person sees the sheet. Nothing is ever written.
 *
 * Spreadsheet: FMS_CLOSE_SPREADSHEET_ID (a test copy / bench) overrides the setting
 * fms_close.spreadsheet_id, whose default is the live "Purchase FMS (2026-2027)".
 * Tests and the production-copy bench inject a reader (setFmsCloseReaderForTests / run option).
 */
import { googleKeyFile } from '../../config/google.js';
import { queryOne } from '../../db/index.js';

export const FMS_TAB = 'Purchase FMS';
export const LIVE_FMS_SPREADSHEET_ID = '1JwwwW0zdlEjyQBBq6DOxIMgxEQf8MzUxtjJhuz0tNl4';
/** First data row of the tab (rows 1-6 are the frozen header block). */
export const FIRST_DATA_ROW = 7;

export type Cell = string | number | boolean | null | undefined;

/** What one batchGet returns: D7:G rows (sheet row 7 + i) and BE1:BE rows (sheet row 1 + j). */
export interface FmsGrid {
  indentCols: Cell[][];
  beCol: Cell[][];
}

export interface FmsReader {
  read(spreadsheetId: string): Promise<FmsGrid>;
}

let testReader: FmsReader | null = null;
export function setFmsCloseReaderForTests(reader: FmsReader | null): void {
  testReader = reader;
}

/** A saved full-tab grid (A1:BE, row 0 = sheet row 1) as the batchGet would return it. */
export function gridFromFullSheet(rows: Cell[][]): FmsGrid {
  return {
    indentCols: rows.slice(FIRST_DATA_ROW - 1).map((r) => (r ?? []).slice(3, 7)),
    beCol: rows.map((r) => [(r ?? [])[56] ?? '']),
  };
}

export async function fmsSpreadsheetId(): Promise<string> {
  const fromEnv = (process.env.FMS_CLOSE_SPREADSHEET_ID ?? '').trim();
  if (fromEnv) return fromEnv;
  const row = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'fms_close.spreadsheet_id'");
  const v = typeof row?.value === 'string' ? row.value.trim() : '';
  return v || LIVE_FMS_SPREADSHEET_ID;
}

const quoteTab = (tab: string) => `'${tab.replace(/'/g, "''")}'`;

async function googleReader(): Promise<FmsReader> {
  const keyFile = googleKeyFile();
  if (!keyFile) throw new Error('Google Sheets access is not configured (GOOGLE_SERVICE_ACCOUNT_KEY_FILE).');
  const { google } = await import('googleapis');
  const { GoogleAuth } = await import('google-auth-library');
  const auth = new GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
  const sheets = google.sheets({ version: 'v4', auth: auth as never });
  return {
    async read(spreadsheetId) {
      const r = await sheets.spreadsheets.values.batchGet(
        {
          spreadsheetId,
          ranges: [`${quoteTab(FMS_TAB)}!D${FIRST_DATA_ROW}:G`, `${quoteTab(FMS_TAB)}!BE1:BE`],
          valueRenderOption: 'FORMATTED_VALUE',
        },
        { timeout: 60_000, retry: false },
      );
      const vr = r.data.valueRanges ?? [];
      return {
        indentCols: (vr[0]?.values ?? []) as Cell[][],
        beCol: (vr[1]?.values ?? []) as Cell[][],
      };
    },
  };
}

export async function fmsReader(injected?: FmsReader): Promise<FmsReader> {
  if (injected) return injected;
  if (testReader) return testReader;
  if (process.env.NODE_ENV === 'test') throw new Error('No Purchase FMS reader is injected in a test run (Google is never read by tests).');
  return googleReader();
}

/* ── Parsing and the sanity guard ─────────────────────────────────────────── */

export interface FmsRow {
  /** Sheet row number. */
  row: number;
  indentNo: string;
  indentQty: number | null;
  itemCode: string;
  itemDescription: string;
  /** Column BE as read (trimmed). */
  be: string;
  close: boolean;
}

const text = (c: Cell) => (c == null ? '' : String(c)).trim();

/** Column BE values that mean CLOSE (trimmed, case-insensitive). The live sheet had only "CLOSE" (3-Dec). */
export function isCloseMark(be: string): boolean {
  return /^CLOSED?$/i.test(be.trim());
}

export function parseQty(c: Cell): number | null {
  if (typeof c === 'number') return Number.isFinite(c) ? c : null;
  const s = text(c).replace(/,/g, '');
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

/**
 * Sheet and ERP indent numbers may differ in zero padding: ZI/AI/1070 == ZI/AI/01070
 * (the same rule as google-sync/engine.ts normalizeDocNo, copied so this module does not load the engine).
 */
export function normalizeDocNo(no: string): string {
  const s = no.trim().toUpperCase();
  const m = /^(.*\/)0*(\d+)$/.exec(s);
  return m ? `${m[1]}${Number(m[2])}` : s;
}

const BROKEN = /^(Loading\.\.\.|#REF!|#N\/A|#ERROR!|#VALUE!|#NAME\?|#DIV\/0!|#NUM!|#NULL!)/i;

export interface ParsedFms {
  rows: FmsRow[];
  /** Why nothing may be changed from this read (null = the read looks sound). */
  warning: string | null;
  distinctBe: Record<string, number>;
}

export function parseFmsGrid(grid: FmsGrid): ParsedFms {
  const header = grid.beCol.slice(0, FIRST_DATA_ROW - 1).map((r) => text((r ?? [])[0])).join(' ');
  const rows: FmsRow[] = [];
  const distinctBe: Record<string, number> = {};
  let withData = 0;
  let withIndent = 0;
  const broken: string[] = [];
  const n = Math.max(grid.indentCols.length, grid.beCol.length - (FIRST_DATA_ROW - 1));
  for (let i = 0; i < n; i += 1) {
    const r = grid.indentCols[i] ?? [];
    const rowNo = FIRST_DATA_ROW + i;
    const indentNo = text(r[0]);
    const be = text((grid.beCol[rowNo - 1] ?? [])[0]);
    const qtyCell = text(r[1]);
    const itemCode = text(r[2]);
    for (const [col, v] of [['D', indentNo], ['E', qtyCell], ['F', itemCode], ['BE', be]] as const) {
      if (BROKEN.test(v) && broken.length < 5) broken.push(`${col}${rowNo} reads "${v}"`);
    }
    const any = indentNo || qtyCell || itemCode || text(r[3]);
    if (!any && !be) continue;
    if (any) withData += 1;
    if (indentNo) withIndent += 1;
    if (be) distinctBe[be] = (distinctBe[be] ?? 0) + 1;
    rows.push({
      row: rowNo, indentNo, indentQty: parseQty(r[1]), itemCode, itemDescription: text(r[3]),
      be, close: isCloseMark(be),
    });
  }
  let warning: string | null = null;
  if (!/pending/i.test(header)) {
    warning = `Column BE header (rows 1-6) does not read "Pending ..." (found "${header.slice(0, 80)}"): the sheet layout may have changed.`;
  } else if (broken.length > 0) {
    warning = `The sheet was not fully calculated or has errors (${broken.join('; ')}).`;
  } else if (withData === 0 || withIndent < withData * 0.5) {
    warning = `Column D (Indent No) is mostly empty (${withIndent} of ${withData} rows with data have an indent number).`;
  }
  return { rows, warning, distinctBe };
}
