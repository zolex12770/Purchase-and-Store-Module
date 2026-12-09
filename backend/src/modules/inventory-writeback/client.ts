/**
 * Google Sheets access of the inventory sheet write-back (migration 080).
 *
 * Every write passes the allowlist (guardedClient): the spreadsheet must be a workbook's write target and
 * every cell must be in a typed column the write model lists for that tab (writeback-model.ts). Calls
 * are at least 1.6 s apart (the service account's read quota is shared with every production sync) and
 * are never retried by the library: the worker retries with its own backoff.
 * Tests inject an in-memory implementation with setInventorySheetsClientForTests().
 */
import { googleKeyFile } from '../../config/google.js';
import type { InventoryCategory } from '../../domain/inventory.js';
import { writableCells } from '../inventory/writeback-model.js';

/** A cell as read: number, boolean, text, or '' for an empty cell. */
export type Cell = string | number | boolean;

export interface InventorySheetsClient {
  /** values.batchGet: FORMULA = formulas as typed; VALUES = unformatted values, dates as serial numbers. */
  read(spreadsheetId: string, ranges: string[], render: 'FORMULA' | 'VALUES'): Promise<Cell[][][]>;
  /** values.batchUpdate, USER_ENTERED, one cell per range ('<tab>'!<col><row>). */
  write(spreadsheetId: string, cells: Array<{ range: string; value: string }>): Promise<void>;
}

let testClient: InventorySheetsClient | null = null;

export function setInventorySheetsClientForTests(client: InventorySheetsClient | null): void {
  testClient = client;
}

export function hasTestClient(): boolean {
  return testClient !== null;
}

export const quoteTab = (tab: string) => `'${tab.replace(/'/g, "''")}'`;

const MIN_GAP_MS = 1600;
const TIMEOUT_MS = 60_000;
let lastCall = 0;
async function pace(): Promise<void> {
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
}

async function googleClient(): Promise<InventorySheetsClient> {
  const keyFile = googleKeyFile();
  if (!keyFile) throw new Error('Google Sheets access is not configured (GOOGLE_SERVICE_ACCOUNT_KEY_FILE).');
  const { google } = await import('googleapis');
  const { GoogleAuth } = await import('google-auth-library');
  const auth = new GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const sheets = google.sheets({ version: 'v4', auth: auth as never });
  return {
    async read(spreadsheetId, ranges, render) {
      await pace();
      const r = await sheets.spreadsheets.values.batchGet(
        {
          spreadsheetId, ranges,
          valueRenderOption: render === 'FORMULA' ? 'FORMULA' : 'UNFORMATTED_VALUE',
          dateTimeRenderOption: 'SERIAL_NUMBER',
        },
        { timeout: TIMEOUT_MS, retry: false },
      );
      return (r.data.valueRanges ?? []).map((v) => (v.values ?? []) as Cell[][]);
    },
    async write(spreadsheetId, cells) {
      if (cells.length === 0) return;
      await pace();
      await sheets.spreadsheets.values.batchUpdate(
        {
          spreadsheetId,
          requestBody: { valueInputOption: 'USER_ENTERED', data: cells.map((c) => ({ range: c.range, values: [[c.value]] })) },
        },
        { timeout: TIMEOUT_MS, retry: false },
      );
    },
  };
}

/** Refuses a write outside the allowlist: another spreadsheet, another tab, a column the ERP does not write. */
export function guardedClient(
  client: InventorySheetsClient,
  targets: Partial<Record<InventoryCategory, string>>,
): InventorySheetsClient {
  const categoryOf = (id: string) => (Object.entries(targets).find(([, t]) => t === id)?.[0] ?? null) as InventoryCategory | null;
  return {
    async read(spreadsheetId, ranges, render) {
      if (!categoryOf(spreadsheetId)) throw new Error(`Refused: ${spreadsheetId} is not an inventory workbook target.`);
      return client.read(spreadsheetId, ranges, render);
    },
    async write(spreadsheetId, cells) {
      const category = categoryOf(spreadsheetId);
      if (!category) throw new Error(`Refused: ${spreadsheetId} is not an inventory workbook target.`);
      const allowed = writableCells(category);
      for (const c of cells) {
        const m = /^'((?:[^']|'')+)'!([A-Z]{1,3})(\d+)$/.exec(c.range);
        const tab = m ? m[1]!.replace(/''/g, "'") : '';
        if (!m || !allowed.get(tab)?.has(m[2]!)) {
          throw new Error(`Refused: ${c.range} is not a typed column the ERP writes in the ${category} workbook.`);
        }
      }
      return client.write(spreadsheetId, cells);
    },
  };
}

export async function inventorySheetsClient(targets: Partial<Record<InventoryCategory, string>>): Promise<InventorySheetsClient> {
  return guardedClient(testClient ?? await googleClient(), targets);
}
