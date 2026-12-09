/**
 * Google Sheets access of the Purchase FMS / Store GRN dual write (migration 105).
 *
 * Two calls only, both batched (the service account's read quota is shared with every other sync):
 *   batchGet    values.batchGet of several ranges in ONE request;
 *   batchUpdate values.batchUpdate (USER_ENTERED) of every cell of a pass in ONE request.
 * And, only when an APPEND tab ('PO DATA') is full (migration 130):
 *   appendRows  spreadsheets.batchUpdate appendDimension (ROWS) on the tab's sheetId: empty rows at the
 *               bottom, never in the middle; the answer carries the tab's new row count, so the writer
 *               sees whether the grid changed meanwhile. The sheetId is looked up once (spreadsheets.get).
 * At most 10 requests in any minute (a sliding window, so the requests of one pass — read, check,
 * write, read back — follow each other without a gap the teams could type into); a 429 pauses the
 * client for a minute. A write gets a long timeout (a slow spreadsheet may still apply a write after
 * a short one gave up); reads time out after a minute.
 * Every request names its spreadsheet and is refused unless spreadsheetRefusal() allows it.
 *
 * The key file comes ONLY from GOOGLE_SERVICE_ACCOUNT_KEY_FILE (config/google.ts), or is handed to
 * createGoogleFmsClient() by a caller that owns its own process (the live-proof script).
 * Tests inject an in-memory client with setFmsClient().
 */
import { googleKeyFile, googleKeyFileProblem } from '../../config/google.js';
import { spreadsheetRefusal } from './config.js';

export type Cell = string | number | boolean;
export type Render = 'FORMULA' | 'UNFORMATTED_VALUE';
/** Values per range; `ranges` = the ranges as Google answers them (an open range ends at the grid's last row). */
export type BatchValues = Cell[][][] & { ranges?: string[] };

export interface FmsSheetsClient {
  /** Values of each range (rows trimmed as Google trims them). Dates as serial numbers. */
  batchGet(spreadsheetId: string, ranges: string[], render: Render): Promise<BatchValues>;
  /** USER_ENTERED writes. */
  batchUpdate(spreadsheetId: string, data: Array<{ range: string; values: string[][] }>): Promise<void>;
  /**
   * Waits until `n` requests can follow each other without a rate-limit wait (called before a pass's
   * first read, so its check-and-write never pauses between reading the free rows and writing them).
   */
  reserve?(n: number): Promise<void>;
  /**
   * Adds `n` empty rows at the bottom of `tab` (spreadsheets.batchUpdate appendDimension ROWS on its
   * sheetId); answers the tab's row count afterwards as Google reports it (null when it did not say).
   * Optional: a client without it never adds rows (a full APPEND tab then fails as before).
   */
  appendRows?(spreadsheetId: string, tab: string, n: number): Promise<{ rowCount: number | null }>;
}

let injected: FmsSheetsClient | null = null;

/** Tests and the live-proof script set the client; null restores the Google client. */
export function setFmsClient(client: FmsSheetsClient | null): void {
  injected = client;
}

export const a1Tab = (tab: string) => `'${tab.replace(/'/g, "''")}'`;

const READ_TIMEOUT_MS = 60_000;
const WRITE_TIMEOUT_MS = 300_000;
const MAX_PER_MINUTE = 10;
const PAUSE_AFTER_429_MS = 60_000;

/** A rate-limited Google client; `keyFile` defaults to GOOGLE_SERVICE_ACCOUNT_KEY_FILE. */
export function createGoogleFmsClient(opts: { keyFile?: string; maxPerMinute?: number; timeoutMs?: number; writeTimeoutMs?: number } = {}): FmsSheetsClient {
  const maxPerMinute = opts.maxPerMinute ?? MAX_PER_MINUTE;
  const timeout = opts.timeoutMs ?? READ_TIMEOUT_MS;
  const writeTimeout = opts.writeTimeoutMs ?? Math.max(timeout, WRITE_TIMEOUT_MS);
  const stamps: number[] = [];
  let pausedUntil = 0;
  let sheetsApi: Promise<import('googleapis').sheets_v4.Sheets> | null = null;
  const api = () => {
    if (!sheetsApi) {
      sheetsApi = (async () => {
        const keyFile = opts.keyFile ?? (() => {
          const problem = googleKeyFileProblem();
          if (problem) throw new Error(problem);
          return googleKeyFile()!;
        })();
        const { google } = await import('googleapis');
        const { GoogleAuth } = await import('google-auth-library');
        const auth = new GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
        return google.sheets({ version: 'v4', auth: auth as never });
      })();
      sheetsApi.catch(() => { sheetsApi = null; });
    }
    return sheetsApi;
  };
  /** Waits until `n` more requests fit into the last minute's budget (and any 429 pause is over). */
  const room = async (n: number) => {
    const need = Math.min(Math.max(1, n), maxPerMinute);
    for (;;) {
      const now = Date.now();
      while (stamps.length && stamps[0]! <= now - 60_000) stamps.shift();
      const over = stamps.length + need - maxPerMinute;
      const wait = Math.max(pausedUntil - now, over > 0 ? stamps[over - 1]! + 60_000 - now : 0);
      if (wait <= 0) return;
      await new Promise((r) => setTimeout(r, wait));
    }
  };
  const paced = async <T>(spreadsheetId: string, fn: (s: import('googleapis').sheets_v4.Sheets) => Promise<T>): Promise<T> => {
    const refusal = spreadsheetRefusal(spreadsheetId);
    if (refusal) throw new Error(refusal);
    await room(1);
    stamps.push(Date.now());
    try {
      return await fn(await api());
    } catch (err) {
      const status = Number((err as { code?: unknown; response?: { status?: unknown } })?.response?.status ?? (err as { code?: unknown })?.code);
      if (status === 429) pausedUntil = Date.now() + PAUSE_AFTER_429_MS;
      throw err;
    }
  };
  /** spreadsheet id + tab title -> sheetId (a tab keeps its sheetId for life). */
  const sheetIds = new Map<string, number>();
  const sheetIdOf = async (spreadsheetId: string, tab: string): Promise<number> => {
    const key = `${spreadsheetId}\u0000${tab}`;
    const known = sheetIds.get(key);
    if (known !== undefined) return known;
    const meta = await paced(spreadsheetId, (s) => s.spreadsheets.get(
      { spreadsheetId, fields: 'sheets.properties(sheetId,title)' },
      { timeout },
    ));
    const hit = (meta.data.sheets ?? []).find((sh) => sh.properties?.title === tab);
    const id = hit?.properties?.sheetId;
    if (id === undefined || id === null) throw new Error(`No tab '${tab}' in spreadsheet ${spreadsheetId}.`);
    sheetIds.set(key, id);
    return id;
  };
  return {
    reserve: (n) => room(n),
    appendRows: async (spreadsheetId, tab, n) => {
      if (!Number.isInteger(n) || n < 1) throw new Error(`appendRows: ${n} is not a number of rows.`);
      const sheetId = await sheetIdOf(spreadsheetId, tab);
      try {
        const r = await paced(spreadsheetId, (s) => s.spreadsheets.batchUpdate(
          {
            spreadsheetId,
            requestBody: {
              requests: [{ appendDimension: { sheetId, dimension: 'ROWS', length: n } }],
              includeSpreadsheetInResponse: true,
              responseIncludeGridData: false,
            },
          },
          { timeout: writeTimeout },
        ));
        const sheet = (r.data.updatedSpreadsheet?.sheets ?? []).find((sh) => sh.properties?.sheetId === sheetId);
        const rowCount = sheet?.properties?.gridProperties?.rowCount;
        return { rowCount: typeof rowCount === 'number' ? rowCount : null };
      } catch (err) {
        sheetIds.delete(`${spreadsheetId}\u0000${tab}`); // a tab re-created under the same title has a new sheetId
        throw err;
      }
    },
    batchGet: (spreadsheetId, ranges, render) => paced(spreadsheetId, async (s) => {
      const r = await s.spreadsheets.values.batchGet(
        { spreadsheetId, ranges, valueRenderOption: render, dateTimeRenderOption: 'SERIAL_NUMBER' },
        { timeout },
      );
      const out: BatchValues = (r.data.valueRanges ?? []).map((vr) => (vr.values ?? []) as Cell[][]);
      out.ranges = (r.data.valueRanges ?? []).map((vr) => vr.range ?? '');
      return out;
    }),
    batchUpdate: (spreadsheetId, data) => paced(spreadsheetId, async (s) => {
      if (data.length === 0) return;
      await s.spreadsheets.values.batchUpdate(
        { spreadsheetId, requestBody: { valueInputOption: 'USER_ENTERED', data } },
        { timeout: writeTimeout },
      );
    }),
  };
}

let googleClient: FmsSheetsClient | null = null;

export function fmsClient(): FmsSheetsClient {
  if (injected) return injected;
  googleClient ??= createGoogleFmsClient();
  return googleClient;
}

/** Whether the server could reach Google at all (key file configured), for the status page. */
export function clientProblem(): string | null {
  if (injected) return null;
  return googleKeyFileProblem();
}
