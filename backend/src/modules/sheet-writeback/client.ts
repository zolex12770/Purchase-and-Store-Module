/**
 * Google Sheets access for the ERP -> business-sheet write-back (migration 073).
 *
 * Target spreadsheet:
 *   - SHEET_WRITEBACK_SPREADSHEET_ID when set (a test copy on a bench);
 *   - otherwise GOOGLE_SHEET_ID, but ONLY when NODE_ENV=production. GOOGLE_SHEET_ID defaults to the live
 *     business sheet, so a development or test process without an explicit target never writes.
 * Refused: ids that start with TEST_, the replica spreadsheet and the Inventory Database spreadsheet.
 *
 * Tests inject an in-memory implementation with setSheetsClientForTests().
 */
import { env } from '../../config/env.js';
import { googleKeyFile, googleKeyFileProblem } from '../../config/google.js';

/** A cell as read: raw value (number/boolean/string) or '' for an empty cell. */
export type Cell = string | number | boolean;

export interface TabRead {
  /** valueRenderOption UNFORMATTED_VALUE, dates as serial numbers. */
  values: Cell[][];
  /** valueRenderOption FORMULA: '=...' for formula cells. */
  formulas: Cell[][];
  /** Rows the tab's grid has (a write past it needs the grid extended first). */
  rowCount: number;
}

export interface SheetsClient {
  readTab(tab: string): Promise<TabRead>;
  /** Single-column read (A1 column letter), unformatted. */
  readColumn(tab: string, column: string): Promise<Cell[]>;
  /** USER_ENTERED writes of single cells / row ranges. */
  write(updates: Array<{ range: string; values: string[][] }>): Promise<void>;
  /** Read back exactly the ranges written (unformatted, dates as serials). */
  readRanges(ranges: string[]): Promise<Cell[][][]>;
  /** Adds rows at the bottom of the grid. */
  extendRows(tab: string, count: number): Promise<void>;
}

let testClient: SheetsClient | null = null;
let testTarget: string | null = null;

export function setSheetsClientForTests(client: SheetsClient | null, spreadsheetId = 'TEST_CLIENT'): void {
  testClient = client;
  testTarget = client ? spreadsheetId : null;
}

export interface WritebackTarget {
  configured: boolean;
  spreadsheetId: string | null;
  reason?: string;
}

export function writebackTarget(): WritebackTarget {
  if (testClient) return { configured: true, spreadsheetId: testTarget };
  const explicit = (process.env.SHEET_WRITEBACK_SPREADSHEET_ID ?? '').trim();
  const id = explicit || (env.NODE_ENV === 'production' ? (env.GOOGLE_SHEET_ID ?? '').trim() : '');
  if (!id) return { configured: false, spreadsheetId: null, reason: 'No spreadsheet to write to (production uses GOOGLE_SHEET_ID).' };
  if (/^TEST_/i.test(id)) return { configured: false, spreadsheetId: null, reason: 'The business sheet is a test placeholder here.' };
  const forbidden = [env.GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID, env.GOOGLE_INV_DB_SPREADSHEET_ID]
    .map((v) => (v ?? '').trim()).filter(Boolean);
  if (forbidden.includes(id)) {
    return { configured: false, spreadsheetId: null, reason: 'Refused: that spreadsheet is the ERP replica or the Inventory Database, not the business sheet.' };
  }
  const problem = googleKeyFileProblem();
  if (problem) return { configured: false, spreadsheetId: null, reason: problem };
  return { configured: true, spreadsheetId: id };
}

const a1Tab = (tab: string) => `'${tab.replace(/'/g, "''")}'`;
const TIMEOUT_MS = 60_000;

async function googleClient(): Promise<SheetsClient> {
  const target = writebackTarget();
  if (!target.configured || !target.spreadsheetId) throw new Error(target.reason ?? 'Write-back is not configured.');
  const spreadsheetId = target.spreadsheetId;
  const { google } = await import('googleapis');
  const { GoogleAuth } = await import('google-auth-library');
  const auth = new GoogleAuth({ keyFile: googleKeyFile()!, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const sheets = google.sheets({ version: 'v4', auth: auth as never });
  const sheetIdOf = async (tab: string): Promise<{ sheetId: number; rowCount: number }> => {
    const meta = await sheets.spreadsheets.get(
      { spreadsheetId, fields: 'sheets.properties(title,sheetId,gridProperties(rowCount))' },
      { timeout: TIMEOUT_MS },
    );
    const s = (meta.data.sheets ?? []).find((x) => x.properties?.title === tab);
    if (!s?.properties) throw new Error(`The tab "${tab}" was not found in the spreadsheet.`);
    return { sheetId: Number(s.properties.sheetId), rowCount: Number(s.properties.gridProperties?.rowCount ?? 0) };
  };
  return {
    async readTab(tab) {
      // ONE read request (the service account's read quota is shared with every other sync): the
      // computed value, the formula and the grid size of every cell, from the grid data.
      const r = await sheets.spreadsheets.get(
        {
          spreadsheetId, ranges: [`${a1Tab(tab)}!A1:ZZ`], includeGridData: true,
          fields: 'sheets(properties(title,gridProperties(rowCount)),data(rowData(values(userEnteredValue,effectiveValue))))',
        },
        { timeout: TIMEOUT_MS },
      );
      const sheet = r.data.sheets?.[0];
      if (!sheet) throw new Error(`The tab "${tab}" was not found in the spreadsheet.`);
      type V = { numberValue?: number | null; stringValue?: string | null; boolValue?: boolean | null; formulaValue?: string | null; errorValue?: { type?: string | null } | null } | null | undefined;
      const plain = (v: V): Cell => (v?.numberValue ?? v?.stringValue ?? v?.boolValue ?? (v?.errorValue ? `#${v.errorValue.type ?? 'ERROR'}` : '')) as Cell;
      const rows = sheet.data?.[0]?.rowData ?? [];
      return {
        values: rows.map((rd) => (rd.values ?? []).map((c) => plain(c.effectiveValue as V))),
        formulas: rows.map((rd) => (rd.values ?? []).map((c) => (c.userEnteredValue?.formulaValue ?? plain(c.userEnteredValue as V)) as Cell)),
        rowCount: Number(sheet.properties?.gridProperties?.rowCount ?? 0),
      };
    },
    async readColumn(tab, column) {
      const r = await sheets.spreadsheets.values.get(
        { spreadsheetId, range: `${a1Tab(tab)}!${column}1:${column}`, valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' },
        { timeout: TIMEOUT_MS },
      );
      return ((r.data.values ?? []) as Cell[][]).map((row) => row?.[0] ?? '');
    },
    async write(updates) {
      if (updates.length === 0) return;
      await sheets.spreadsheets.values.batchUpdate(
        { spreadsheetId, requestBody: { valueInputOption: 'USER_ENTERED', data: updates } },
        { timeout: TIMEOUT_MS },
      );
    },
    async readRanges(ranges) {
      if (ranges.length === 0) return [];
      const r = await sheets.spreadsheets.values.batchGet(
        { spreadsheetId, ranges, valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' },
        { timeout: TIMEOUT_MS },
      );
      return (r.data.valueRanges ?? []).map((vr) => (vr.values ?? []) as Cell[][]);
    },
    async extendRows(tab, count) {
      const { sheetId } = await sheetIdOf(tab);
      await sheets.spreadsheets.batchUpdate(
        { spreadsheetId, requestBody: { requests: [{ appendDimension: { sheetId, dimension: 'ROWS', length: count } }] } },
        { timeout: TIMEOUT_MS },
      );
    },
  };
}

export async function sheetsClient(): Promise<SheetsClient> {
  return testClient ?? googleClient();
}

export { a1Tab };
