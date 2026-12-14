/**
 * Reliable idempotent scheduler & Google Sheets sync worker for:
 *   "Item-Wise Vendor Selection Register" in Master ERP workbook (`GOOGLE_SHEET_ID`).
 *
 * Strictly isolated to creating/maintaining ONLY the `Item-Wise Vendor Selection Register` tab.
 * Existing workbook tabs and external sheets (`GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID`,
 * `GOOGLE_INV_DB_SPREADSHEET_ID`, `TEST_*`) are never modified or targeted.
 */
import { env } from '../../config/env.js';
import { googleKeyFile, googleKeyFileProblem } from '../../config/google.js';
import {
  a1Tab,
  colLetters,
  inspectSheetLayout,
  planVendorSelectionSync,
  VENDOR_SELECTION_TAB,
  type SheetCell,
} from './plan.js';
import {
  backfillVendorSelectionRegister,
  formatIstTimestamp,
  loadAllRegisterRows,
  loadDueRegisterRows,
  markRegisterRowsFailed,
  markRegisterRowsSynced,
  type BackfillStats,
} from './service.js';

export interface VendorSelectionSheetsClient {
  ensureTab(spreadsheetId: string, tabTitle: string, minRows: number, minCols: number): Promise<{ created: boolean; rowCount: number }>;
  getRange(spreadsheetId: string, range: string): Promise<SheetCell[][]>;
  batchUpdate(spreadsheetId: string, data: Array<{ range: string; values: string[][] }>): Promise<void>;
}

let testClient: VendorSelectionSheetsClient | null = null;

/** Injects an in-memory/mock client in Vitest suites; pass null to restore Google client. */
export function setVendorSelectionClientForTests(client: VendorSelectionSheetsClient | null): void {
  testClient = client;
}

function resolveTargetSpreadsheetId(): string | null {
  const override = process.env.VENDOR_SELECTION_SPREADSHEET_ID?.trim();
  const raw = override || (env.NODE_ENV === 'production' ? env.GOOGLE_SHEET_ID?.trim() : '');
  if (!raw) return null;

  // Hard safety guard: never touch FMS / Inventory DB / Test sheets from this worker.
  const forbidden = [
    process.env.TEST_GOOGLE_SHEET_ID?.trim(),
    env.GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID?.trim(),
    env.GOOGLE_INV_DB_SPREADSHEET_ID?.trim(),
  ].filter(Boolean);
  if (forbidden.includes(raw)) {
    throw new Error(`Refusing to target forbidden spreadsheet ${raw} for ${VENDOR_SELECTION_TAB}.`);
  }
  return raw;
}

function createGoogleRegisterClient(): VendorSelectionSheetsClient {
  let sheetsPromise: Promise<import('googleapis').sheets_v4.Sheets> | null = null;
  const getApi = () => {
    if (!sheetsPromise) {
      sheetsPromise = (async () => {
        const problem = googleKeyFileProblem();
        if (problem) throw new Error(problem);
        const keyFile = googleKeyFile()!;
        const { google } = await import('googleapis');
        const { GoogleAuth } = await import('google-auth-library');
        const auth = new GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
        return google.sheets({ version: 'v4', auth: auth as never });
      })();
      sheetsPromise.catch(() => { sheetsPromise = null; });
    }
    return sheetsPromise;
  };

  return {
    async ensureTab(spreadsheetId, tabTitle, minRows, minCols) {
      const api = await getApi();
      const meta = await api.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties(sheetId,title,gridProperties)',
      });
      const existing = (meta.data.sheets ?? []).find((s) => s.properties?.title === tabTitle);
      if (!existing) {
        const res = await api.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: {
            requests: [
              {
                addSheet: {
                  properties: {
                    title: tabTitle,
                    gridProperties: {
                      rowCount: Math.max(1000, minRows + 100),
                      columnCount: Math.max(20, minCols),
                      frozenRowCount: 1,
                    },
                  },
                },
              },
            ],
            includeSpreadsheetInResponse: true,
            responseIncludeGridData: false,
          },
        });
        const createdSheet = (res.data.updatedSpreadsheet?.sheets ?? []).find(
          (s) => s.properties?.title === tabTitle,
        );
        return {
          created: true,
          rowCount: Number(createdSheet?.properties?.gridProperties?.rowCount ?? 1000),
        };
      }

      const sheetId = existing.properties!.sheetId!;
      const curRows = Number(existing.properties?.gridProperties?.rowCount ?? 0);
      const curCols = Number(existing.properties?.gridProperties?.columnCount ?? 0);
      const requests: import('googleapis').sheets_v4.Schema$Request[] = [];
      if (minRows > curRows) {
        requests.push({
          appendDimension: {
            sheetId,
            dimension: 'ROWS',
            length: Math.max(200, minRows - curRows + 100),
          },
        });
      }
      if (minCols > curCols) {
        requests.push({
          appendDimension: {
            sheetId,
            dimension: 'COLUMNS',
            length: minCols - curCols,
          },
        });
      }
      if (requests.length > 0) {
        await api.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: { requests },
        });
      }
      return {
        created: false,
        rowCount: Math.max(curRows, minRows),
      };
    },

    async getRange(spreadsheetId, range) {
      const api = await getApi();
      const r = await api.spreadsheets.values.get({
        spreadsheetId,
        range,
        valueRenderOption: 'UNFORMATTED_VALUE',
        dateTimeRenderOption: 'FORMATTED_STRING',
      });
      return (r.data.values ?? []) as SheetCell[][];
    },

    async batchUpdate(spreadsheetId, data) {
      if (data.length === 0) return;
      const api = await getApi();
      await api.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: 'USER_ENTERED',
          data,
        },
      });
    },
  };
}

let googleRegisterClient: VendorSelectionSheetsClient | null = null;
function activeClient(): VendorSelectionSheetsClient {
  if (testClient) return testClient;
  googleRegisterClient ??= createGoogleRegisterClient();
  return googleRegisterClient;
}

export interface VendorSelectionPassResult {
  skipped?: string;
  backfill?: BackfillStats;
  tabCreated: boolean;
  plannedWrites: number;
  syncedCount: number;
  verifiedCount: number;
  duplicateRefsInSheet: string[];
  failedIds: number[];
}

let inFlightPass: Promise<VendorSelectionPassResult> | null = null;
let backfillInitialized = false;

/** For tests: resets the one-time boot backfill flag. */
export function resetVendorSelectionWorkerStateForTests(): void {
  backfillInitialized = false;
}

export async function runVendorSelectionPass(opts: {
  ensureBackfill?: boolean;
  maxRows?: number;
  spreadsheetIdOverride?: string;
} = {}): Promise<VendorSelectionPassResult> {
  if (inFlightPass) return inFlightPass;

  const exec = (async (): Promise<VendorSelectionPassResult> => {
    const spreadsheetId = opts.spreadsheetIdOverride ?? (testClient ? 'test-sheet-id' : resolveTargetSpreadsheetId());
    if (!spreadsheetId) {
      return {
        skipped: 'Vendor selection writeback inactive outside production without test/override target.',
        tabCreated: false,
        plannedWrites: 0,
        syncedCount: 0,
        verifiedCount: 0,
        duplicateRefsInSheet: [],
        failedIds: [],
      };
    }

    if (!testClient) {
      const keyProblem = googleKeyFileProblem();
      if (keyProblem) {
        return {
          skipped: keyProblem,
          tabCreated: false,
          plannedWrites: 0,
          syncedCount: 0,
          verifiedCount: 0,
          duplicateRefsInSheet: [],
          failedIds: [],
        };
      }
    }

    let backfill: BackfillStats | undefined;
    if (opts.ensureBackfill || !backfillInitialized) {
      backfill = await backfillVendorSelectionRegister();
      backfillInitialized = true;
    }

    const nowLabel = formatIstTimestamp();
    const dueRows = await loadDueRegisterRows(opts.maxRows ?? 500, nowLabel);
    if (dueRows.length === 0) {
      return {
        backfill,
        tabCreated: false,
        plannedWrites: 0,
        syncedCount: 0,
        verifiedCount: 0,
        duplicateRefsInSheet: [],
        failedIds: [],
      };
    }

    const client = activeClient();
    const tabRef = a1Tab(VENDOR_SELECTION_TAB);
    const maxDueVendors = dueRows.reduce((m, r) => Math.max(m, r.vendors.length), 5);
    const minCols = 7 + Math.max(5, maxDueVendors) + 4;

    try {
      const ensured = await client.ensureTab(spreadsheetId, VENDOR_SELECTION_TAB, dueRows.length + 10, minCols);
      const sheetRows = await client.getRange(spreadsheetId, `${tabRef}!A1:ZZ`);

      // If column count expands on an existing populated sheet, load all register rows so shifting preserves exact values.
      const existingLayout = inspectSheetLayout(sheetRows);
      let allKnownByRef: Map<string, (typeof dueRows)[number]> | undefined;
      if (existingLayout.hasHeader && maxDueVendors > existingLayout.existingVendorSlots) {
        const allRows = await loadAllRegisterRows(nowLabel);
        allKnownByRef = new Map(allRows.map((r) => [r.erpRefId, r]));
      }

      const plan = planVendorSelectionSync(sheetRows, dueRows, allKnownByRef);
      if (plan.highestTargetRow > ensured.rowCount) {
        await client.ensureTab(spreadsheetId, VENDOR_SELECTION_TAB, plan.highestTargetRow + 50, plan.headers.length);
      }

      if (plan.writes.length > 0) {
        await client.batchUpdate(spreadsheetId, plan.writes);
      }

      // Mandatory read-back verification before marking rows SYNCED.
      const lastCol = colLetters(plan.headers.length);
      const readBack = await client.getRange(
        spreadsheetId,
        `${tabRef}!A1:${lastCol}${Math.max(1, plan.highestTargetRow)}`,
      );
      const verifiedLayout = inspectSheetLayout(readBack);
      const verifiedAssignments: Array<{ id: number; sheetRow: number }> = [];
      const unverifiedIds: number[] = [];

      for (const a of plan.rowAssignments) {
        const found = verifiedLayout.byRef.get(a.erpRefId);
        if (found && found.sheetRow === a.sheetRow) {
          verifiedAssignments.push({ id: a.id, sheetRow: a.sheetRow });
        } else {
          unverifiedIds.push(a.id);
        }
      }

      await markRegisterRowsSynced(verifiedAssignments);
      if (unverifiedIds.length > 0) {
        await markRegisterRowsFailed(
          unverifiedIds,
          `Read-back verification mismatch on ${unverifiedIds.length} row(s).`,
        );
      }

      return {
        backfill,
        tabCreated: ensured.created,
        plannedWrites: plan.writes.length,
        syncedCount: verifiedAssignments.length,
        verifiedCount: verifiedAssignments.length,
        duplicateRefsInSheet: plan.duplicateRefsInSheet,
        failedIds: unverifiedIds,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const ids = dueRows.map((r) => r.id);
      await markRegisterRowsFailed(ids, msg).catch(() => undefined);
      console.error(`[vendor-selection-writeback] sync failed (${ids.length} row(s)): ${msg}`);
      return {
        backfill,
        tabCreated: false,
        plannedWrites: 0,
        syncedCount: 0,
        verifiedCount: 0,
        duplicateRefsInSheet: [],
        failedIds: ids,
      };
    }
  })().finally(() => {
    inFlightPass = null;
  });

  inFlightPass = exec;
  return exec;
}

const POLL_INTERVAL_MS = 30_000;
const BOOT_DELAY_MS = 5_000;
const KICK_DEBOUNCE_MS = 1_500;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let bootTimer: ReturnType<typeof setTimeout> | null = null;
let kickTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounced non-blocking kick called right after URS / PO commit. */
export function kickVendorSelectionWriteback(): void {
  if (kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void runVendorSelectionPass().catch((err) => {
      console.error('[vendor-selection-writeback] kick pass error:', err instanceof Error ? err.message : err);
    });
  }, KICK_DEBOUNCE_MS);
  kickTimer.unref?.();
}

export function startVendorSelectionScheduler(): void {
  if (pollTimer || bootTimer) return;
  bootTimer = setTimeout(() => {
    bootTimer = null;
    void runVendorSelectionPass({ ensureBackfill: true }).catch((err) => {
      console.error('[vendor-selection-writeback] boot backfill/sync error:', err instanceof Error ? err.message : err);
    });
  }, BOOT_DELAY_MS);
  bootTimer.unref?.();

  pollTimer = setInterval(() => {
    void runVendorSelectionPass().catch((err) => {
      console.error('[vendor-selection-writeback] poll error:', err instanceof Error ? err.message : err);
    });
  }, POLL_INTERVAL_MS);
  pollTimer.unref?.();
}

export function stopVendorSelectionScheduler(): void {
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
