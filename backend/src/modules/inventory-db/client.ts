/**
 * Google Sheets transport for the Inventory Database spreadsheet — the ONE spreadsheet this
 * module writes (config.ts). Patterns from google-db/client.ts (the replica), on a budget of
 * its own:
 *
 *  · The service account's quota (60 reads and 60 writes a minute) is shared with the
 *    business-sheet sync, the inventory sync, the replica and Job Work, so this exporter paces
 *    itself to 25 writes and 10 reads a minute (a 429 on reads was seen on the bench at 15 while
 *    other processes shared the account) and never retries a 429 in place: the run stops
 *    and the scheduler backs off.
 *  · 5xx and network errors are retried briefly (3 attempts).
 *  · Every call is counted, so the cost of a run is a measured number.
 *  · Values are written RAW (format.ts).
 */
import { logger } from '../../core/logger.js';
import { env } from '../../config/env.js';
import { IntegrationError, NotConfiguredError } from '../../core/errors.js';
import { keyFileReadFailure } from '../../config/google.js';
import { invDbConfig } from './config.js';
import type { Cell } from './format.js';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

/* eslint-disable @typescript-eslint/no-explicit-any */
type SheetsApi = any;

let cached: SheetsApi | null = null;
let cachedFor = '';

async function api(): Promise<{ sheets: SheetsApi; spreadsheetId: string }> {
  const cfg = invDbConfig();
  if (!cfg.configured) throw NotConfiguredError(cfg.reason ?? 'The Inventory Database spreadsheet is not configured.');
  if (cached && cachedFor === cfg.spreadsheetId) return { sheets: cached, spreadsheetId: cfg.spreadsheetId };
  const { google } = await import('googleapis');
  const { GoogleAuth } = await import('google-auth-library');
  const auth = new GoogleAuth({ keyFile: cfg.keyFile!, scopes: [SCOPE] });
  cached = google.sheets({ version: 'v4', auth: auth as never, retry: false } as never);
  cachedFor = cfg.spreadsheetId;
  return { sheets: cached, spreadsheetId: cfg.spreadsheetId };
}

/** Test seam: a fake Sheets API, no network. */
export function __setClientForTests(fake: SheetsApi | null): void {
  cached = fake;
  cachedFor = fake ? invDbConfig().spreadsheetId : '';
}

/* ── Accounting and pacing ──────────────────────────────────────────────────── */

const counts = { reads: 0, writes: 0 };
export function apiCalls(): { reads: number; writes: number } { return { ...counts }; }
export function resetApiCalls(): void { counts.reads = 0; counts.writes = 0; }

const WINDOW_MS = 60_000;
const WRITE_LIMIT = 25;
const READ_LIMIT = 10;
const writeTimes: number[] = [];
const readTimes: number[] = [];

async function pace(kind: 'read' | 'write', what: string): Promise<void> {
  if (env.isTest) return;
  const times = kind === 'write' ? writeTimes : readTimes;
  const limit = kind === 'write' ? WRITE_LIMIT : READ_LIMIT;
  for (;;) {
    const cutoff = Date.now() - WINDOW_MS;
    while (times.length > 0 && times[0]! < cutoff) times.shift();
    if (times.length < limit) { times.push(Date.now()); return; }
    const waitMs = Math.max(times[0]! + WINDOW_MS - Date.now() + 250, 500);
    logger.debug(`Inventory DB sheet: pacing ${what} ${Math.ceil(waitMs / 1000)}s (${kind} budget ${limit}/min).`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

function statusOf(err: unknown): number {
  const e = err as { code?: number; status?: number; response?: { status?: number } };
  const s = e?.response?.status ?? e?.status ?? e?.code;
  return typeof s === 'number' ? s : 0;
}

export function isQuota(err: unknown): boolean {
  return statusOf(err) === 429 || /quota|rate limit/i.test(err instanceof Error ? err.message : String(err));
}

async function call<T>(kind: 'read' | 'write', what: string, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 3; i += 1) {
    await pace(kind, what);
    try {
      counts[kind === 'read' ? 'reads' : 'writes'] += 1;
      return await fn();
    } catch (err) {
      last = err;
      const s = statusOf(err);
      const transient = (s >= 500 && s < 600) || /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(String((err as Error)?.message));
      if (!transient || i === 2) break;
      const delay = Math.min(2 ** i * 500, 4_000);
      logger.warn(`Inventory DB sheet: ${what} failed (${s || 'network'}) — retrying in ${delay} ms.`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  const unreadable = keyFileReadFailure(last);
  if (unreadable) throw NotConfiguredError(`Inventory DB sheet: ${what} failed — the Google key file could not be read (${unreadable}).`);
  const s = statusOf(last);
  const message = last instanceof Error ? last.message : String(last);
  if (s === 403) throw IntegrationError(`Google refused access to the Inventory Database spreadsheet: share it as an EDITOR with the service account. (${message})`);
  if (s === 404) throw IntegrationError(`The Inventory Database spreadsheet was not found — check GOOGLE_INV_DB_SPREADSHEET_ID. (${message})`);
  if (s === 429) throw IntegrationError(`Google quota reached during ${what}; the run stops and resumes later. (${message})`);
  throw IntegrationError(`Inventory DB sheet: ${what} failed — ${message}`);
}

/* ── Operations ─────────────────────────────────────────────────────────────── */

export interface SheetTab {
  sheetId: number;
  title: string;
  index: number;
  rowCount: number;
  columnCount: number;
  protectedRangeIds: number[];
  hasFilter: boolean;
}

export interface SpreadsheetInfo { title: string; tabs: SheetTab[] }

export async function spreadsheetInfo(): Promise<SpreadsheetInfo> {
  const { sheets, spreadsheetId } = await api();
  const res = await call<any>('read', 'list tabs', () => sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'properties.title,sheets(properties(sheetId,title,index,gridProperties(rowCount,columnCount)),protectedRanges(protectedRangeId),basicFilter(range))',
  }));
  return {
    title: String(res.data?.properties?.title ?? ''),
    tabs: (res.data?.sheets ?? []).map((s: any) => ({
      sheetId: Number(s.properties?.sheetId ?? 0),
      title: String(s.properties?.title ?? ''),
      index: Number(s.properties?.index ?? 0),
      rowCount: Number(s.properties?.gridProperties?.rowCount ?? 0),
      columnCount: Number(s.properties?.gridProperties?.columnCount ?? 0),
      protectedRangeIds: (s.protectedRanges ?? []).map((p: any) => Number(p.protectedRangeId)),
      hasFilter: Boolean(s.basicFilter),
    })),
  };
}

/** Structural/format requests in one call (addSheet, updateCells, merges, widths …). */
export async function batchUpdate(requests: unknown[], what: string): Promise<any> {
  if (requests.length === 0) return null;
  const { sheets, spreadsheetId } = await api();
  const res = await call<any>('write', what, () => sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } }));
  return res?.data ?? null;
}

/** Cells by explicit ranges, RAW, one call. `null` leaves a cell as it is. */
export async function writeValues(data: { range: string; values: (Cell | null)[][] }[], what: string): Promise<void> {
  if (data.length === 0) return;
  const { sheets, spreadsheetId } = await api();
  await call('write', what, () => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId, requestBody: { valueInputOption: 'RAW', data },
  }));
}

export async function clearRanges(ranges: string[], what: string): Promise<void> {
  if (ranges.length === 0) return;
  const { sheets, spreadsheetId } = await api();
  await call('write', what, () => sheets.spreadsheets.values.batchClear({ spreadsheetId, requestBody: { ranges } }));
}

/** Several ranges, UNFORMATTED (numbers as numbers, dates as serial days), one call. */
export async function readRanges(ranges: string[], what: string): Promise<unknown[][][]> {
  if (ranges.length === 0) return [];
  const { sheets, spreadsheetId } = await api();
  const res = await call<any>('read', what, () => sheets.spreadsheets.values.batchGet({
    spreadsheetId, ranges, valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER',
  }));
  return (res.data?.valueRanges ?? []).map((vr: any) => (vr.values ?? []) as unknown[][]);
}
