/**
 * Automatic & idempotent Google Sheet register sync for:
 *   Purchase & Store -> Inventory -> Loss & Destroy
 *
 * Target spreadsheet: `GOOGLE_SHEET_ID` (`1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I`)
 * Exact tab created/updated: `Loss & Destroy` ONLY.
 *
 * Strictly guarantees:
 * - Never modifies or deletes any existing tab in the workbook.
 * - Never syncs Draft / Rejected / unposted records.
 * - Uses `ERP Transaction ID` (Col Q) as the idempotent key so retries never create duplicates.
 */
import { env } from '../../config/env.js';
import { googleKeyFile, googleKeyFileProblem } from '../../config/google.js';
import { logger } from '../../core/logger.js';
import { query } from '../../db/index.js';

export const LOSS_DESTROY_TAB = 'Loss & Destroy';
export const DEFAULT_LOSS_DESTROY_SHEET_ID = '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';

export const LOSS_DESTROY_HEADERS = [
  'Sr. No.',
  'Loss & Destroy No.',
  'Date',
  'Item Code',
  'Item Name',
  'Specification',
  'Category',
  'UOM',
  'Available Stock Before Scrap',
  'Scrap Quantity',
  'Balance Stock After Scrap',
  'Reason',
  'Remarks',
  'Created By',
  'Approved By',
  'Status',
  'ERP Transaction ID',
  'Last Updated',
] as const;

export type SheetCell = string | number | boolean | null | undefined;

export interface LossDestroySheetsClient {
  ensureTab(spreadsheetId: string, tabTitle: string, minRows: number, minCols: number): Promise<{ created: boolean; rowCount: number }>;
  getRange(spreadsheetId: string, range: string): Promise<SheetCell[][]>;
  batchUpdate(spreadsheetId: string, data: Array<{ range: string; values: string[][] }>): Promise<void>;
}

let testClient: LossDestroySheetsClient | null = null;

/** Injects an in-memory/mock client in Vitest suites; pass null to restore real Google client. */
export function setLossDestroySheetsClientForTests(client: LossDestroySheetsClient | null): void {
  testClient = client;
}

function a1Tab(tab: string, range: string): string {
  return `'${tab.replace(/'/g, "''")}'!${range}`;
}

export function resolveLossDestroySpreadsheetId(): string | null {
  const override = process.env.LOSS_DESTROY_SPREADSHEET_ID?.trim();
  const raw = override || (env.NODE_ENV === 'production' ? (env.GOOGLE_SHEET_ID?.trim() || DEFAULT_LOSS_DESTROY_SHEET_ID) : '');
  if (!raw) return null;

  const forbidden = [
    process.env.TEST_GOOGLE_SHEET_ID?.trim(),
    env.GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID?.trim(),
    env.GOOGLE_INV_DB_SPREADSHEET_ID?.trim(),
  ].filter(Boolean);
  if (forbidden.includes(raw)) {
    throw new Error(`Refusing to target forbidden spreadsheet ${raw} for ${LOSS_DESTROY_TAB}.`);
  }
  return raw;
}

function createGoogleLossDestroyClient(): LossDestroySheetsClient {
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
        const created = (res.data.updatedSpreadsheet?.sheets ?? []).find((s) => s.properties?.title === tabTitle);
        return {
          created: true,
          rowCount: Number(created?.properties?.gridProperties?.rowCount ?? 1000),
        };
      }

      const sheetId = existing.properties!.sheetId!;
      const curRows = Number(existing.properties?.gridProperties?.rowCount ?? 0);
      const curCols = Number(existing.properties?.gridProperties?.columnCount ?? 0);
      const requests: import('googleapis').sheets_v4.Schema$Request[] = [];
      if (minRows > curRows) {
        requests.push({ appendDimension: { sheetId, dimension: 'ROWS', length: Math.max(200, minRows - curRows + 100) } });
      }
      if (minCols > curCols) {
        requests.push({ appendDimension: { sheetId, dimension: 'COLUMNS', length: minCols - curCols } });
      }
      if (requests.length > 0) {
        await api.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
      }
      return { created: false, rowCount: Math.max(curRows, minRows) };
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

let googleClient: LossDestroySheetsClient | null = null;
function activeClient(): LossDestroySheetsClient {
  if (testClient) return testClient;
  googleClient ??= createGoogleLossDestroyClient();
  return googleClient;
}

interface SyncableLossLine {
  line_id: number;
  loss_id: number;
  loss_no: string;
  entry_date: string | Date;
  status: string;
  stock_deducted: boolean;
  header_reason: string;
  line_reason: string;
  remarks: string;
  line_no: number;
  item_code: string;
  item_name: string;
  item_description: string;
  item_specification: string;
  item_category: string;
  uom_code: string | null;
  before_stock_qty: string | null;
  qty: string;
  balance_after_qty: string | null;
  erp_txn_id: string | null;
  sheet_row_number: number | null;
  sheet_sync_status: string;
  created_by_name: string | null;
  approved_by_name: string | null;
  completed_by_name: string | null;
}

function formatDateStr(d: string | Date | null): string {
  if (!d) return '';
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

function formatQtyStr(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return n.toFixed(4).replace(/\.?0+$/, '') || '0';
}

function formatIstNow(): string {
  const ist = new Date(Date.now() + 330 * 60_000);
  return ist.toISOString().replace('T', ' ').slice(0, 19) + ' IST';
}

function displayStatus(status: string): string {
  switch (status) {
    case 'COMPLETED':
    case 'APPROVED':
      return 'Completed';
    case 'CANCELLED':
      return 'Cancelled';
    case 'DRAFT':
      return 'Draft';
    case 'PENDING_APPROVAL':
      return 'Pending Approval';
    case 'REJECTED':
      return 'Rejected';
    default:
      return status;
  }
}

export interface LossDestroySyncResult {
  skipped?: string;
  tabCreated: boolean;
  syncedCount: number;
  failedCount: number;
  duplicateIdsInSheet: string[];
  lastSyncedAt: string | null;
}

let inFlightPass: Promise<LossDestroySyncResult> | null = null;
let lastAttemptedAt: string | null = null;
let kickTimer: ReturnType<typeof setTimeout> | null = null;
let retryInterval: ReturnType<typeof setInterval> | null = null;

export function getLossDestroySyncMeta(): { lastAttemptedAt: string | null } {
  return { lastAttemptedAt };
}

export async function runLossDestroySheetSyncOnce(opts: { forceAll?: boolean } = {}): Promise<LossDestroySyncResult> {
  if (inFlightPass) return inFlightPass;
  inFlightPass = (async () => {
    const spreadsheetId = resolveLossDestroySpreadsheetId();
    if (!spreadsheetId) {
      return { skipped: 'NO_SPREADSHEET_CONFIGURED', tabCreated: false, syncedCount: 0, failedCount: 0, duplicateIdsInSheet: [], lastSyncedAt: null };
    }

    const rows = await query<SyncableLossLine>(
      `SELECT l.id AS line_id,
              h.id AS loss_id,
              h.loss_no,
              h.entry_date,
              h.status,
              h.stock_deducted,
              h.reason AS header_reason,
              l.reason AS line_reason,
              h.remarks,
              l.line_no,
              COALESCE(i.item_code, l.item_code) AS item_code,
              COALESCE(NULLIF(l.item_name, ''), NULLIF(i.item_name, ''), l.item_description, i.item_description) AS item_name,
              COALESCE(NULLIF(l.item_specification, ''), i.item_specification, '') AS item_specification,
              COALESCE(NULLIF(l.item_category, ''), NULLIF(it.name, ''), mg.name, '') AS item_category,
              COALESCE(l.uom_code, u.code, '') AS uom_code,
              l.before_stock_qty,
              l.qty,
              l.balance_after_qty,
              COALESCE(NULLIF(l.erp_txn_id, ''), 'LOSS-TXN-' || h.id || '-' || l.line_no) AS erp_txn_id,
              l.sheet_row_number,
              l.sheet_sync_status,
              cu.employee_name AS created_by_name,
              au.employee_name AS approved_by_name,
              cmp.employee_name AS completed_by_name
         FROM loss_destruction_lines l
         JOIN loss_destruction_headers h ON h.id = l.loss_id
         LEFT JOIN items i ON i.id = l.item_id
         LEFT JOIN lookups it ON it.id = i.item_type_id
         LEFT JOIN lookups mg ON mg.id = i.main_group_id
         LEFT JOIN lookups u ON u.id = COALESCE(l.uom_id, i.uom_id)
         LEFT JOIN users cu ON cu.id = h.created_by
         LEFT JOIN users au ON au.id = h.approved_by
         LEFT JOIN users cmp ON cmp.id = h.completed_by
        WHERE (
                (h.status IN ('COMPLETED', 'APPROVED') AND h.stock_deducted = TRUE)
                OR (h.status = 'CANCELLED' AND l.sheet_row_number IS NOT NULL)
              )
          ${opts.forceAll ? '' : `AND l.sheet_sync_status IN ('PENDING', 'FAILED')`}
        ORDER BY h.entry_date ASC, h.id ASC, l.line_no ASC`,
    );

    if (rows.length === 0 && !opts.forceAll) {
      return { tabCreated: false, syncedCount: 0, failedCount: 0, duplicateIdsInSheet: [], lastSyncedAt: null };
    }

    const client = activeClient();
    const ensure = await client.ensureTab(spreadsheetId, LOSS_DESTROY_TAB, rows.length + 50, LOSS_DESTROY_HEADERS.length);
    const existing = await client.getRange(spreadsheetId, a1Tab(LOSS_DESTROY_TAB, 'A1:R'));

    const writes: Array<{ range: string; values: string[][] }> = [];
    const headerRow = existing[0] ?? [];
    const hasHeader = LOSS_DESTROY_HEADERS.every((h, idx) => String(headerRow[idx] ?? '').trim() === h);
    if (!hasHeader) {
      writes.push({
        range: a1Tab(LOSS_DESTROY_TAB, 'A1:R1'),
        values: [[...LOSS_DESTROY_HEADERS]],
      });
    }

    const txnIndex = LOSS_DESTROY_HEADERS.indexOf('ERP Transaction ID');
    const rowByTxn = new Map<string, { rowNumber: number; srNo: number }>();
    const duplicates = new Set<string>();
    let maxSrNo = 0;

    for (let r = 1; r < existing.length; r++) {
      const cells = existing[r] ?? [];
      const rowNum = r + 1;
      const sr = Number(cells[0] ?? 0);
      if (Number.isFinite(sr) && sr > maxSrNo) maxSrNo = sr;
      const key = String(cells[txnIndex] ?? '').trim();
      if (!key) continue;
      if (rowByTxn.has(key)) duplicates.add(key);
      else rowByTxn.set(key, { rowNumber: rowNum, srNo: Number.isFinite(sr) && sr > 0 ? sr : r });
    }

    let nextFreeRow = Math.max(existing.length + 1, 2);
    const syncedAtStr = formatIstNow();
    const plannedUpdates: Array<{ lineId: number; erpTxnId: string; rowNumber: number }> = [];

    for (const r of rows) {
      const erpTxnId = r.erp_txn_id || `LOSS-TXN-${r.loss_id}-${r.line_no}`;
      const existingLoc = rowByTxn.get(erpTxnId);
      const rowNumber = existingLoc ? existingLoc.rowNumber : nextFreeRow++;
      const srNo = existingLoc ? existingLoc.srNo : ++maxSrNo;
      if (!existingLoc) {
        rowByTxn.set(erpTxnId, { rowNumber, srNo });
      }

      const approver = r.approved_by_name || r.completed_by_name || r.created_by_name || '';
      const reasonText = [r.header_reason, r.line_reason].filter((x, idx, arr) => x && arr.indexOf(x) === idx).join(' — ');
      const rowValues = [
        String(srNo),
        r.loss_no,
        formatDateStr(r.entry_date),
        r.item_code,
        r.item_name || '',
        r.item_specification || '',
        r.item_category || '',
        r.uom_code || '',
        formatQtyStr(r.before_stock_qty),
        formatQtyStr(r.qty),
        formatQtyStr(r.balance_after_qty),
        reasonText,
        r.remarks || '',
        r.created_by_name || '',
        approver,
        displayStatus(r.status),
        erpTxnId,
        syncedAtStr,
      ];

      writes.push({
        range: a1Tab(LOSS_DESTROY_TAB, `A${rowNumber}:R${rowNumber}`),
        values: [rowValues],
      });
      plannedUpdates.push({ lineId: r.line_id, erpTxnId, rowNumber });
    }

    lastAttemptedAt = new Date().toISOString();
    if (writes.length > 0) {
      try {
        await client.batchUpdate(spreadsheetId, writes);
        for (const p of plannedUpdates) {
          await query(
            `UPDATE loss_destruction_lines
                SET erp_txn_id = $2,
                    sheet_sync_status = 'SYNCED',
                    sheet_last_synced_at = now(),
                    sheet_last_error = '',
                    sheet_row_number = $3
              WHERE id = $1`,
            [p.lineId, p.erpTxnId, p.rowNumber],
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        for (const p of plannedUpdates) {
          await query(
            `UPDATE loss_destruction_lines
                SET erp_txn_id = $2,
                    sheet_sync_status = 'FAILED',
                    sheet_last_error = $3
              WHERE id = $1`,
            [p.lineId, p.erpTxnId, msg.slice(0, 500)],
          );
        }
        logger.warn('Loss & Destroy sheet sync failed', { error: msg });
        return {
          tabCreated: ensure.created,
          syncedCount: 0,
          failedCount: plannedUpdates.length,
          duplicateIdsInSheet: [...duplicates],
          lastSyncedAt: null,
        };
      }
    }

    return {
      tabCreated: ensure.created,
      syncedCount: plannedUpdates.length,
      failedCount: 0,
      duplicateIdsInSheet: [...duplicates],
      lastSyncedAt: lastAttemptedAt,
    };
  })().finally(() => {
    inFlightPass = null;
  });
  return inFlightPass;
}

export function kickLossDestroySheetSync(): void {
  if (env.NODE_ENV === 'test' && !testClient) return;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void runLossDestroySheetSyncOnce().catch((err) => {
      logger.warn('Loss & Destroy sheet sync pass failed', { error: err instanceof Error ? err.message : String(err) });
    });
  }, 500);
}

export function startLossDestroySheetScheduler(): void {
  if (env.NODE_ENV === 'test' || retryInterval) return;
  setTimeout(() => {
    void runLossDestroySheetSyncOnce().catch(() => undefined);
  }, 8000);
  retryInterval = setInterval(() => {
    void runLossDestroySheetSyncOnce().catch(() => undefined);
  }, 120_000);
}

export function stopLossDestroySheetScheduler(): void {
  if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
  if (retryInterval) { clearInterval(retryInterval); retryInterval = null; }
}
