/**
 * Settings of the ERP -> Purchase FMS / Store GRN dual write (migration 105).
 *
 *   fms_writeback.enabled  false by default: the worker writes nothing, jobs stay PENDING.
 *   fms_writeback.config   spreadsheet ids (defaults: the LIVE files), tab names, the column that
 *                          receives the cancellation marker per tab, and the marker text.
 *
 * Outside NODE_ENV=production a spreadsheet is written only when its id is listed in
 * FMS_WRITEBACK_ALLOWED_IDS (comma separated): a bench or test copy of production data, whose
 * settings name the live files, can therefore never write to them.
 *
 * Financial year (migration 130, p8/writers): the two spreadsheets are per-FY files ("Purchase FMS
 * (2026-2027)", "Store GRN 2026-27"). `financialYear` names the FY they hold; `previousFiles` the files
 * of earlier FYs, so the documents of an older FY keep updating their own year's files after a
 * rollover. A document of any other FY is never written (fy.ts). `maxAppendRows`: how many rows one
 * pass may add at the bottom of an APPEND tab ('PO DATA') whose grid is full (0 = never).
 */
import { z } from 'zod';
import { query, queryOne } from '../../db/index.js';
import { env } from '../../config/env.js';
import { isFinancialYearLabel } from '../../domain/financial-year.js';

export const LIVE_FMS_SPREADSHEET_ID = '1JwwwW0zdlEjyQBBq6DOxIMgxEQf8MzUxtjJhuz0tNl4';
export const LIVE_STORE_GRN_SPREADSHEET_ID = '1Lu8YKP4I6V1hPwTsyoS03_xUV2D83ol3QkXlr9uiS9Y';
export const LIVE_SPREADSHEET_IDS = [LIVE_FMS_SPREADSHEET_ID, LIVE_STORE_GRN_SPREADSHEET_ID];
/** The FY of the live files above ("Purchase FMS (2026-2027)", "Store GRN 2026-27"). */
export const DEFAULT_FINANCIAL_YEAR = '2026-27';
export const DEFAULT_MAX_APPEND_ROWS = 50;

const columnLetters = z.string().trim().toUpperCase().regex(/^[A-Z]{1,3}$/, 'A column letter (e.g. BE).');
const spreadsheetId = z.string().trim().min(10).max(100);
const financialYear = z.string().trim().refine((v) => isFinancialYearLabel(v), 'A financial year as YYYY-YY, e.g. 2026-27.');

export const previousFilesSchema = z.object({
  financialYear,
  fmsSpreadsheetId: spreadsheetId,
  storeGrnSpreadsheetId: spreadsheetId,
});
export type PreviousFiles = z.infer<typeof previousFilesSchema>;

export const fmsConfigSchema = z.object({
  fmsSpreadsheetId: spreadsheetId,
  storeGrnSpreadsheetId: spreadsheetId,
  fmsTab: z.string().trim().min(1).max(100),
  poDataTab: z.string().trim().min(1).max(100),
  storeGrnTab: z.string().trim().min(1).max(100),
  fmsStatusColumn: columnLetters,
  storeGrnStatusColumn: columnLetters,
  cancelMarker: z.string().trim().min(1).max(60),
  /** The FY the two spreadsheets above hold. */
  financialYear,
  /** The files of earlier FYs (each FY once, each file in one FY only: configProblems()). */
  previousFiles: z.array(previousFilesSchema).max(10),
  /** Rows one pass may add at the bottom of a full APPEND tab; 0 = never (the job fails as before). */
  maxAppendRows: z.number().int().min(0).max(1000),
});
export type FmsConfig = z.infer<typeof fmsConfigSchema>;

export const DEFAULT_CONFIG: FmsConfig = {
  fmsSpreadsheetId: LIVE_FMS_SPREADSHEET_ID,
  storeGrnSpreadsheetId: LIVE_STORE_GRN_SPREADSHEET_ID,
  fmsTab: 'Purchase FMS',
  poDataTab: 'PO DATA',
  storeGrnTab: 'GRN',
  fmsStatusColumn: 'BE',
  // Store GRN: the first column after AD 'Live Entry Date' (empty and unused on 2-Dec-2026).
  storeGrnStatusColumn: 'AE',
  cancelMarker: 'CANCELLED IN ERP',
  financialYear: DEFAULT_FINANCIAL_YEAR,
  previousFiles: [],
  maxAppendRows: DEFAULT_MAX_APPEND_ROWS,
};

/** Which of the two spreadsheets of a FY a tab lives in. */
export type SheetKind = 'FMS' | 'STORE_GRN';

/** One FY's files: the current FY first, then previousFiles in their order. */
export interface FyFiles { financialYear: string; fmsSpreadsheetId: string; storeGrnSpreadsheetId: string; current: boolean }

export function fyFiles(cfg: FmsConfig): FyFiles[] {
  return [
    { financialYear: cfg.financialYear, fmsSpreadsheetId: cfg.fmsSpreadsheetId, storeGrnSpreadsheetId: cfg.storeGrnSpreadsheetId, current: true },
    ...cfg.previousFiles.map((p) => ({ ...p, current: false })),
  ];
}

const idOf = (f: FyFiles, kind: SheetKind) => (kind === 'FMS' ? f.fmsSpreadsheetId : f.storeGrnSpreadsheetId).trim();

/** The spreadsheet of `kind` that holds FY `fy`, or null when no configured file holds that FY. */
export function fileOfFy(cfg: FmsConfig, kind: SheetKind, fy: string | null): { financialYear: string; spreadsheetId: string; current: boolean } | null {
  const f = fy ? fyFiles(cfg).find((x) => x.financialYear === fy) : undefined;
  return f ? { financialYear: f.financialYear, spreadsheetId: idOf(f, kind), current: f.current } : null;
}

/** The configured FY whose spreadsheet of `kind` is `spreadsheetId`, or null. */
export function fyOfFile(cfg: FmsConfig, kind: SheetKind, spreadsheetId: string): { financialYear: string; spreadsheetId: string; current: boolean } | null {
  const id = spreadsheetId.trim();
  const f = fyFiles(cfg).find((x) => idOf(x, kind) === id);
  return f ? { financialYear: f.financialYear, spreadsheetId: id, current: f.current } : null;
}

/** Every spreadsheet the config names (current FY first). */
export function configuredSpreadsheetIds(cfg: FmsConfig): string[] {
  return [...new Set(fyFiles(cfg).flatMap((f) => [idOf(f, 'FMS'), idOf(f, 'STORE_GRN')]))];
}

/**
 * What the schema cannot see: each FY is listed once, and a spreadsheet belongs to one FY only
 * (document numbers restart every 1 April, so two years in one file would collide).
 */
export function configProblems(cfg: FmsConfig): Array<{ field: string; message: string }> {
  const out: Array<{ field: string; message: string }> = [];
  const years = new Set<string>([cfg.financialYear]);
  const owner = new Map<string, string>([[cfg.fmsSpreadsheetId.trim(), cfg.financialYear], [cfg.storeGrnSpreadsheetId.trim(), cfg.financialYear]]);
  cfg.previousFiles.forEach((p, i) => {
    if (years.has(p.financialYear)) {
      out.push({ field: `previousFiles.${i}.financialYear`, message: `FY ${p.financialYear} is listed twice (the current files are FY ${cfg.financialYear}).` });
    }
    years.add(p.financialYear);
    for (const k of ['fmsSpreadsheetId', 'storeGrnSpreadsheetId'] as const) {
      const id = p[k].trim();
      const used = owner.get(id);
      if (used !== undefined && used !== p.financialYear) {
        out.push({ field: `previousFiles.${i}.${k}`, message: `Spreadsheet ${id} is already the file of FY ${used}: each financial year has its own files.` });
      } else owner.set(id, p.financialYear);
    }
  });
  return out;
}

/**
 * The ERP writes inside these columns only; a status column there would overwrite an input.
 * Purchase FMS: K is the sheet's per-row formula (Indent Type lookup); L/M are the URS link and status
 * the ERP writes for lines with a URS (migration 148).
 */
export const FORBIDDEN_STATUS_COLUMNS: Record<'fmsStatusColumn' | 'storeGrnStatusColumn', string[]> = {
  fmsStatusColumn: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M'],
  storeGrnStatusColumn: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U'],
};

export async function readConfig(): Promise<FmsConfig> {
  const row = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'fms_writeback.config'");
  const parsed = fmsConfigSchema.partial().safeParse(row?.value ?? {});
  return { ...DEFAULT_CONFIG, ...(parsed.success ? parsed.data : {}) };
}

export async function writeConfig(next: FmsConfig, userId: number | null): Promise<void> {
  await query(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ('fms_writeback.config', $1::jsonb, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [JSON.stringify(next), userId],
  );
}

export async function isEnabled(): Promise<boolean> {
  const row = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'fms_writeback.enabled'");
  return row?.value === true || row?.value === 'true';
}

export async function setEnabled(on: boolean, userId: number | null): Promise<void> {
  await query(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ('fms_writeback.enabled', $1::jsonb, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [JSON.stringify(on), userId],
  );
}

/** Why `spreadsheetId` may not be written from this process, or null. */
export function spreadsheetRefusal(spreadsheetId: string): string | null {
  const id = spreadsheetId.trim();
  if (!id || /^TEST_/i.test(id)) return 'No spreadsheet configured.';
  const forbidden = [env.GOOGLE_SHEET_ID, env.GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID, env.GOOGLE_INV_DB_SPREADSHEET_ID]
    .map((v) => (v ?? '').trim()).filter(Boolean);
  if (forbidden.includes(id)) {
    return 'Refused: that spreadsheet is the business sheet, the ERP replica or the Inventory Database, not Purchase FMS / Store GRN.';
  }
  if (env.NODE_ENV !== 'production') {
    const allowed = (process.env.FMS_WRITEBACK_ALLOWED_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!allowed.includes(id)) {
      return `Refused outside production: spreadsheet ${id} is not listed in FMS_WRITEBACK_ALLOWED_IDS.`;
    }
  }
  return null;
}
