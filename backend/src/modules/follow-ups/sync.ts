/**
 * Idempotent Google Sheets synchronization & historical reconciliation for:
 *   Spreadsheet: "Purchase Followup" (1flZaYSl5seIh229HEpe0FPzFOeRv3WMWED5Z5A5K33M)
 *   Tab        : "Follow Up" (gid=0)
 *
 * CRITICAL SAFETY GUARANTEES:
 *   - Columns A..K & N are driven by Row 1 =IMPORTRANGE formulas from Purchase FMS, and
 *     L, M, O, T..AC carry sheet formulas. We NEVER write into any formula/IMPORTRANGE range
 *     (writing there would cause #REF! across the sheet).
 *   - Human-maintained columns P (Remarks), Q (Tentative Date), R (REMARKS) are read first,
 *     reconciled into ERP (`manual_sheet_remarks`, `manual_sheet_tentative_date`, and revised
 *     target date when Q holds a manual date not set by ERP), and NEVER overwritten if
 *     edited manually outside ERP (`erp_written_p/q/r` tracking ledger).
 *   - ERP idempotent tracking lives in dedicated writable columns AI..AN:
 *       AI: ERP Reference ID (`FU:<po_line_id>`)
 *       AJ: ERP Follow-up Status
 *       AK: Current Target Delivery Date
 *       AL: Last Follow-up Date & Owner
 *       AM: Next Follow-up Date
 *       AN: Last Synced (IST)
 *   - Non-production runs never touch live Google Sheets unless `FOLLOWUP_SHEET_ID` is set
 *     explicitly or a test client is injected via `setFollowUpSheetsClientForTests`.
 */
import { env } from '../../config/env.js';
import { googleKeyFile, googleKeyFileProblem } from '../../config/google.js';
import { query, queryOne, withTransaction } from '../../db/index.js';
import { kolkataToday } from '../../core/http.js';
import { logger } from '../../core/logger.js';
import { parseDateRobust } from '../google-sync/engine.js';
import { computeFollowUpState, FOLLOWUP_STATUS_LABELS } from './status.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Validated ISO YYYY-MM-DD check (UTC calendar roundtrip). */
function isValidIsoDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [y, m, d] = iso.split('-').map(Number);
  if (y! < 1900 || y! > 2100 || m! < 1 || m! > 12 || d! < 1 || d! > 31) return false;
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

/**
 * Parses Follow Up sheet Column Q ("Tentative Date"): the Follow Up workbook uses US
 * MM/DD/YYYY formatting (e.g. "11/28/2026", "12/11/2026"), alongside "dd-MMM-yyyy" or ISO.
 * Always validates calendar bounds before returning so invalid sheet strings never hit SQL.
 */
export function parseFollowUpSheetDate(raw: unknown): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s || /^#(REF|N\/A|VALUE|NAME|ERROR)/i.test(s)) return null;

  const slashMdy = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (slashMdy) {
    const a = Number(slashMdy[1]);
    const b = Number(slashMdy[2]);
    let y = Number(slashMdy[3]);
    if (slashMdy[3]!.length === 2) y += 2000;
    // Sheet locale is US MM/DD/YYYY; fall back to DD/MM/YYYY only when month > 12.
    const candidates: Array<[number, number]> = a > 12 ? [[b, a]] : [[a, b], [b, a]];
    for (const [m, d] of candidates) {
      const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (isValidIsoDate(iso)) return iso;
    }
    return null;
  }

  const fallback = parseDateRobust(s);
  return fallback && isValidIsoDate(fallback) ? fallback : null;
}

export const LIVE_FOLLOWUP_SPREADSHEET_ID = '1flZaYSl5seIh229HEpe0FPzFOeRv3WMWED5Z5A5K33M';
export const FOLLOWUP_TAB_NAME = 'Follow Up';

const SYNC_HEADERS = [
  'ERP Reference ID',
  'ERP Follow-up Status',
  'Current Target Delivery Date',
  'Last Follow-up & Owner',
  'Next Follow-up Date',
  'Last Synced (IST)',
];

export interface FollowUpSheetsClient {
  getTabMetadata(spreadsheetId: string, tabName: string): Promise<{ sheetId: number; rowCount: number; columnCount: number } | null>;
  expandColumns(spreadsheetId: string, sheetId: number, minCols: number): Promise<void>;
  getRange(spreadsheetId: string, range: string): Promise<string[][]>;
  batchUpdate(spreadsheetId: string, data: Array<{ range: string; values: string[][] }>): Promise<void>;
}

let testClient: FollowUpSheetsClient | null = null;

/** Injects a deterministic mock client in Vitest suites; pass null to restore Google client. */
export function setFollowUpSheetsClientForTests(client: FollowUpSheetsClient | null): void {
  testClient = client;
}

export function resolveFollowUpSpreadsheetId(): string | null {
  const override = process.env.FOLLOWUP_SHEET_ID?.trim();
  if (override) return override;
  if (env.NODE_ENV === 'production') return LIVE_FOLLOWUP_SPREADSHEET_ID;
  return null;
}

function createGoogleClient(): FollowUpSheetsClient {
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
    async getTabMetadata(spreadsheetId, tabName) {
      const api = await getApi();
      const meta = await api.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties(sheetId,title,gridProperties)',
      });
      const hit = (meta.data.sheets ?? []).find((s) => s.properties?.title === tabName);
      if (!hit?.properties) return null;
      return {
        sheetId: Number(hit.properties.sheetId ?? 0),
        rowCount: Number(hit.properties.gridProperties?.rowCount ?? 0),
        columnCount: Number(hit.properties.gridProperties?.columnCount ?? 0),
      };
    },
    async expandColumns(spreadsheetId, sheetId, minCols) {
      const api = await getApi();
      await api.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              updateSheetProperties: {
                properties: {
                  sheetId,
                  gridProperties: { columnCount: minCols },
                },
                fields: 'gridProperties.columnCount',
              },
            },
          ],
        },
      });
    },
    async getRange(spreadsheetId, range) {
      const api = await getApi();
      const res = await api.spreadsheets.values.get({
        spreadsheetId,
        range,
        valueRenderOption: 'FORMATTED_VALUE',
      });
      return (res.data.values ?? []).map((row) => (row ?? []).map((c) => (c == null ? '' : String(c))));
    },
    async batchUpdate(spreadsheetId, data) {
      const api = await getApi();
      // Chunk large batch updates to keep Google Sheets API payloads well under limits.
      const CHUNK = 500;
      for (let i = 0; i < data.length; i += CHUNK) {
        const slice = data.slice(i, i + CHUNK);
        await api.spreadsheets.values.batchUpdate({
          spreadsheetId,
          requestBody: {
            valueInputOption: 'USER_ENTERED',
            data: slice,
          },
        });
      }
    },
  };
}

function normKey(poNo: string, itemCode: string): string {
  return `${poNo.trim().toUpperCase()}|${itemCode.trim().toUpperCase()}`;
}

function formatDmy(iso: string | null): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return '';
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

/** Unambiguous DD-MMM-YYYY for Google Sheets USER_ENTERED writes (immune to MM/DD locale). */
function formatSheetDate(iso: string | null): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return '';
  const mon = MONTHS[Number(iso.slice(5, 7)) - 1];
  if (!mon) return '';
  return `${iso.slice(8, 10)}-${mon}-${iso.slice(0, 4)}`;
}

function formatIstStamp(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + 330 * 60_000).toISOString();
  return `${formatDmy(ist.slice(0, 10))} ${ist.slice(11, 16)}`;
}

function isErrorText(v: string): boolean {
  return /^#(REF|N\/A|VALUE|NAME|ERROR)!?$/i.test(v.trim());
}

function parsePositiveInt(v: string): number | null {
  const s = v.trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : null;
}

export interface SyncRunSummary {
  status: 'SUCCEEDED' | 'SKIPPED' | 'FAILED';
  reconciledCount: number;
  backfilledCount: number;
  updatedCount: number;
  unmatchedCount: number;
  errorCount: number;
  errorMessage: string | null;
  unmatchedSample: Array<{ poLineId: number; poNo: string; itemCode: string; reason: string }>;
}

let activeSyncPromise: Promise<SyncRunSummary> | null = null;

export function runFollowUpSheetSync(options: { mode?: 'AUTO' | 'MANUAL' | 'BACKFILL'; limit?: number } = {}): Promise<SyncRunSummary> {
  if (activeSyncPromise) return activeSyncPromise;
  activeSyncPromise = executeFollowUpSheetSync(options).finally(() => {
    activeSyncPromise = null;
  });
  return activeSyncPromise;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (i === attempts || !/\b(429|500|502|503|504)\b|ETIMEDOUT|ECONNRESET|socket hang up/i.test(msg)) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, i * 750));
    }
  }
  throw lastErr;
}

async function executeFollowUpSheetSync(options: { mode?: 'AUTO' | 'MANUAL' | 'BACKFILL'; limit?: number }): Promise<SyncRunSummary> {
  const mode = options.mode ?? 'MANUAL';
  const spreadsheetId = testClient ? 'mock-sheet' : resolveFollowUpSpreadsheetId();
  if (!spreadsheetId) {
    return {
      status: 'SKIPPED',
      reconciledCount: 0,
      backfilledCount: 0,
      updatedCount: 0,
      unmatchedCount: 0,
      errorCount: 0,
      errorMessage: 'Follow Up Google Sheet sync skipped outside production (set FOLLOWUP_SHEET_ID to enable).',
      unmatchedSample: [],
    };
  }

  const client = testClient ?? createGoogleClient();
  const runRow = await queryOne<{ id: number }>(
    `INSERT INTO po_followup_sync_runs (mode, status) VALUES ($1, 'RUNNING') RETURNING id`,
    [mode],
  );
  const runId = Number(runRow!.id);

  let reconciledCount = 0;
  let backfilledCount = 0;
  let updatedCount = 0;
  let unmatchedCount = 0;
  const unmatchedSample: Array<{ poLineId: number; poNo: string; itemCode: string; reason: string }> = [];

  try {
    const tabMeta = await withRetry(() => client.getTabMetadata(spreadsheetId, FOLLOWUP_TAB_NAME));
    if (!tabMeta) {
      throw new Error(`Tab "${FOLLOWUP_TAB_NAME}" not found in spreadsheet ${spreadsheetId}.`);
    }
    if (tabMeta.columnCount < 40) {
      await withRetry(() => client.expandColumns(spreadsheetId, tabMeta.sheetId, 40));
    }

    const headerRange = `'${FOLLOWUP_TAB_NAME}'!AI1:AN1`;
    const existingHeaders = await withRetry(() => client.getRange(spreadsheetId, headerRange));
    const currentH = existingHeaders[0] ?? [];
    const headerMismatch = SYNC_HEADERS.some((h, idx) => String(currentH[idx] ?? '').trim() !== h);

    // Read columns A..AN up to grid height (or 20000 rows max cleanly)
    const sheetRows = await withRetry(() => client.getRange(spreadsheetId, `'${FOLLOWUP_TAB_NAME}'!A2:AN`));

    interface ParsedSheetRow {
      rowNum: number;
      itemCode: string;
      poNo: string;
      leadTimeDays: number | null;
      colP: string;
      colQ: string;
      colR: string;
      colAI: string;
      colAJ: string;
      colAK: string;
      colAL: string;
      colAM: string;
    }

    const byRefId = new Map<number, ParsedSheetRow>();
    const byComposite = new Map<string, ParsedSheetRow[]>();

    for (let i = 0; i < sheetRows.length; i++) {
      const r = sheetRows[i] ?? [];
      const rowNum = i + 2;
      const itemCode = String(r[0] ?? '').trim(); // A
      const poNo = String(r[6] ?? '').trim(); // G
      const refStr = String(r[34] ?? '').trim(); // AI (index 34 = col 35)
      if (!itemCode && !poNo && !refStr) continue;

      const parsed: ParsedSheetRow = {
        rowNum,
        itemCode,
        poNo,
        leadTimeDays: parsePositiveInt(String(r[13] ?? '')), // N
        colP: String(r[15] ?? '').trim(),
        colQ: String(r[16] ?? '').trim(),
        colR: String(r[17] ?? '').trim(),
        colAI: refStr,
        colAJ: String(r[35] ?? '').trim(),
        colAK: String(r[36] ?? '').trim(),
        colAL: String(r[37] ?? '').trim(),
        colAM: String(r[38] ?? '').trim(),
      };

      const m = /^FU:(\d+)$/.exec(refStr);
      if (m) byRefId.set(Number(m[1]), parsed);

      if (poNo && itemCode && !isErrorText(poNo) && !isErrorText(itemCode)) {
        const k = normKey(poNo, itemCode);
        const bucket = byComposite.get(k) ?? [];
        bucket.push(parsed);
        byComposite.set(k, bucket);
      }
    }

    // Load issued ERP PO lines (all open/partially received + any line already tracked in po_followups or completed recently)
    const today = kolkataToday();
    const stampIst = formatIstStamp();

    interface ErpLine {
      po_line_id: number;
      po_id: number;
      po_no: string;
      po_date: string;
      po_status: string;
      is_closed: boolean;
      item_code: string;
      po_qty: string;
      received_qty: string;
      open_pending_qty: string;
      line_delivery_date: unknown;
      po_delivery_date: unknown;
      item_lead_time_days: number | null;
      supplier_lead_time_days: number | null;
      followup_id: number | null;
      lead_time_days: number | null;
      original_expected_date: unknown;
      current_target_date: unknown;
      last_followup_date: unknown;
      next_followup_date: unknown;
      last_contacted: boolean | null;
      last_supplier_response: string | null;
      last_remarks: string | null;
      followup_owner_name: string | null;
      erp_written_p: string | null;
      erp_written_q: string | null;
      erp_written_r: string | null;
    }

    const erpLines = await query<ErpLine>(
      `SELECT v.po_line_id, v.po_id, v.po_no, to_char(v.po_date, 'YYYY-MM-DD') AS po_date, v.po_status, v.is_closed,
              v.item_code, v.po_qty, v.received_qty, v.open_pending_qty,
              pol.delivery_date AS line_delivery_date, poh.delivery_date AS po_delivery_date,
              itm.lead_time_days AS item_lead_time_days, s.default_lead_time_days AS supplier_lead_time_days,
              pf.id AS followup_id, pf.lead_time_days, pf.original_expected_date, pf.current_target_date,
              pf.last_followup_date, pf.next_followup_date, pf.last_contacted, pf.last_supplier_response,
              pf.last_remarks, pf.followup_owner_name, pf.erp_written_p, pf.erp_written_q, pf.erp_written_r
         FROM v_po_line_balance v
         JOIN purchase_order_headers poh ON poh.id = v.po_id
         JOIN purchase_order_lines pol ON pol.id = v.po_line_id
         JOIN suppliers s ON s.id = v.supplier_id
         LEFT JOIN items itm ON itm.id = v.item_id
         LEFT JOIN po_followups pf ON pf.po_line_id = v.po_line_id
        WHERE v.po_status NOT IN ('DRAFT', 'CANCELLED')
          AND (
            (v.po_status IN ('OPEN', 'PARTIALLY_RECEIVED') AND NOT v.is_closed AND v.open_pending_qty > 0)
            OR pf.id IS NOT NULL
          )
        ORDER BY v.po_date DESC, v.po_line_id ASC`,
    );

    const cellWrites: Array<{ range: string; values: string[][] }> = [];
    if (headerMismatch) {
      cellWrites.push({ range: headerRange, values: [SYNC_HEADERS] });
    }

    const dateStr = (v: unknown): string | null => {
      if (!v) return null;
      if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v).trim());
      return m ? m[1]! : null;
    };

    const usedRows = new Set<number>();

    await withTransaction(async (tx) => {
      for (const line of erpLines) {
        const lineId = Number(line.po_line_id);
        let sheetMatch = byRefId.get(lineId);
        if (!sheetMatch) {
          const candidates = byComposite.get(normKey(line.po_no, line.item_code)) ?? [];
          sheetMatch = candidates.find((c) => !usedRows.has(c.rowNum));
        }

        if (!sheetMatch) {
          unmatchedCount += 1;
          if (unmatchedSample.length < 25) {
            unmatchedSample.push({
              poLineId: lineId,
              poNo: line.po_no,
              itemCode: line.item_code,
              reason: 'Matching (PO No, Item Code) row not found in Follow Up sheet IMPORTRANGE',
            });
          }
          if (line.followup_id) {
            await tx.query(
              `UPDATE po_followups
                  SET sheet_sync_status = 'UNMATCHED',
                      sheet_last_error  = 'Matching (PO No, Item Code) row not found in Follow Up tab',
                      updated_at        = now()
                WHERE id = $1`,
              [line.followup_id],
            );
          }
          continue;
        }

        usedRows.add(sheetMatch.rowNum);

        // Reconcile Lead Time & manual Q (Tentative Date) from sheet if ERP lacks them.
        const effectiveLeadTime =
          line.lead_time_days
          ?? line.item_lead_time_days
          ?? line.supplier_lead_time_days
          ?? sheetMatch.leadTimeDays
          ?? null;
        const leadSource =
          line.lead_time_days != null ? undefined
            : line.item_lead_time_days != null ? 'ITEM_MASTER'
              : line.supplier_lead_time_days != null ? 'SUPPLIER_MASTER'
                : sheetMatch.leadTimeDays != null ? 'FOLLOW_UP_SHEET'
                  : undefined;

        const sheetQClean = isErrorText(sheetMatch.colQ) ? '' : sheetMatch.colQ;
        const sheetPClean = isErrorText(sheetMatch.colP) ? '' : sheetMatch.colP;
        const sheetRClean = isErrorText(sheetMatch.colR) ? '' : sheetMatch.colR;

        const manualTentativeIso = sheetQClean && sheetQClean !== (line.erp_written_q ?? '')
          ? parseFollowUpSheetDate(sheetQClean)
          : null;

        const computed = computeFollowUpState({
          today,
          poDate: line.po_date,
          poStatus: line.po_status,
          isClosed: Boolean(line.is_closed),
          poQty: Number(line.po_qty ?? 0),
          receivedQty: Number(line.received_qty ?? 0),
          pendingQty: Number(line.open_pending_qty ?? 0),
          leadTimeDays: effectiveLeadTime,
          explicitLineDueDate: dateStr(line.line_delivery_date),
          explicitPoDueDate: dateStr(line.po_delivery_date),
          storedOriginalExpectedDate: dateStr(line.original_expected_date),
          storedCurrentTargetDate: dateStr(line.current_target_date) ?? manualTentativeIso,
          nextFollowupDate: dateStr(line.next_followup_date),
        });

        const nextFollowupIso = dateStr(line.next_followup_date);
        const lastFollowupIso = dateStr(line.last_followup_date);

        const isNewFollowUpRecord = line.followup_id == null;
        let followupId = line.followup_id;
        if (!followupId) {
          const ins = await tx.query<{ id: number }>(
            `INSERT INTO po_followups (
               po_id, po_line_id, lead_time_days, lead_time_source, original_expected_date, current_target_date,
               sheet_row_number, sheet_key, manual_sheet_remarks, manual_sheet_tentative_date, sheet_sync_status
             ) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, $8, $9, $10, 'SYNCED')
             RETURNING id`,
            [
              line.po_id,
              lineId,
              effectiveLeadTime,
              leadSource ?? null,
              computed.originalExpectedDate,
              computed.currentTargetDate,
              sheetMatch.rowNum,
              normKey(line.po_no, line.item_code),
              [sheetPClean, sheetRClean].filter(Boolean).join(' | ') || null,
              sheetQClean || null,
            ],
          );
          followupId = Number(ins.rows[0]!.id);
          backfilledCount += 1;
        } else {
          reconciledCount += 1;
        }

        if (manualTentativeIso && !dateStr(line.current_target_date)) {
          await tx.query(
            `INSERT INTO po_followup_target_revisions (
               followup_id, po_id, po_line_id, old_target_date, new_target_date, reason, source, changed_by_name
             ) VALUES ($1, $2, $3, $4::date, $5::date, 'Reconciled from Follow Up sheet Tentative Date', 'SHEET_RECONCILE', 'Google Sheet Reconcile')`,
            [followupId, line.po_id, lineId, computed.originalExpectedDate, manualTentativeIso],
          );
        }

        // Prepare idempotent writes to AI..AN (ERP-owned columns)
        const refVal = `FU:${lineId}`;
        const statusVal = computed.followupStatusLabel || FOLLOWUP_STATUS_LABELS[computed.followupStatus];
        const targetVal = formatSheetDate(computed.currentTargetDate);
        const lastFuVal = lastFollowupIso
          ? `${formatSheetDate(lastFollowupIso)}${line.followup_owner_name ? ` (${line.followup_owner_name})` : ''}`
          : '';
        const nextFuVal = formatSheetDate(nextFollowupIso);

        const aiAnChanged =
          sheetMatch.colAI !== refVal
          || sheetMatch.colAJ !== statusVal
          || sheetMatch.colAK !== targetVal
          || sheetMatch.colAL !== lastFuVal
          || sheetMatch.colAM !== nextFuVal;

        if (aiAnChanged) {
          cellWrites.push({
            range: `'${FOLLOWUP_TAB_NAME}'!AI${sheetMatch.rowNum}:AN${sheetMatch.rowNum}`,
            values: [[refVal, statusVal, targetVal, lastFuVal, nextFuVal, stampIst]],
          });
          updatedCount += 1;
        }

        // Carefully update P (Remarks) / Q (Tentative Date) ONLY when blank or previously written by ERP.
        const erpSummaryP = [line.last_supplier_response, line.last_remarks].filter(Boolean).join(' — ');
        const canWriteP = Boolean(erpSummaryP) && (sheetMatch.colP === '' || sheetMatch.colP === (line.erp_written_p ?? ''));
        const erpQ = targetVal && computed.currentTargetDate !== computed.originalExpectedDate ? targetVal : '';
        const canWriteQ = Boolean(erpQ) && (sheetMatch.colQ === '' || sheetMatch.colQ === (line.erp_written_q ?? ''));

        let newWrittenP = line.erp_written_p;
        let newWrittenQ = line.erp_written_q;
        if (canWriteP && sheetMatch.colP !== erpSummaryP) {
          cellWrites.push({ range: `'${FOLLOWUP_TAB_NAME}'!P${sheetMatch.rowNum}`, values: [[erpSummaryP]] });
          newWrittenP = erpSummaryP;
          if (!aiAnChanged) updatedCount += 1;
        }
        if (canWriteQ && sheetMatch.colQ !== erpQ) {
          cellWrites.push({ range: `'${FOLLOWUP_TAB_NAME}'!Q${sheetMatch.rowNum}`, values: [[erpQ]] });
          newWrittenQ = erpQ;
          if (!aiAnChanged && !canWriteP) updatedCount += 1;
        }

        await tx.query(
          `UPDATE po_followups
              SET lead_time_days              = COALESCE(lead_time_days, $2::int),
                  lead_time_source            = COALESCE(lead_time_source, $3),
                  original_expected_date      = COALESCE(original_expected_date, $4::date),
                  current_target_date         = COALESCE(current_target_date, $5::date),
                  sheet_row_number            = $6,
                  sheet_key                   = $7,
                  manual_sheet_remarks        = COALESCE(NULLIF($8, ''), manual_sheet_remarks),
                  manual_sheet_tentative_date = COALESCE(NULLIF($9, ''), manual_sheet_tentative_date),
                  erp_written_p               = $10,
                  erp_written_q               = $11,
                  sheet_sync_status           = 'SYNCED',
                  sheet_last_synced_at        = now(),
                  sheet_last_error            = NULL
            WHERE id = $1`,
          [
            followupId,
            effectiveLeadTime,
            leadSource ?? null,
            computed.originalExpectedDate,
            computed.currentTargetDate,
            sheetMatch.rowNum,
            normKey(line.po_no, line.item_code),
            !canWriteP ? [sheetPClean, sheetRClean].filter(Boolean).join(' | ') : '',
            !canWriteQ ? sheetQClean : '',
            newWrittenP,
            newWrittenQ,
          ],
        );

        if (!isNewFollowUpRecord && isErrorText(sheetMatch.colR)) {
          // Leave existing sheet R intact (never overwrite sheet cells holding errors or user text).
        }
      }
    });

    if (cellWrites.length > 0) {
      await withRetry(() => client.batchUpdate(spreadsheetId, cellWrites));
    }

    await query(
      `UPDATE po_followup_sync_runs
          SET status = 'SUCCEEDED',
              finished_at = now(),
              reconciled_count = $2,
              backfilled_count = $3,
              updated_count = $4,
              unmatched_count = $5,
              error_count = 0,
              details_json = $6::jsonb
        WHERE id = $1`,
      [runId, reconciledCount, backfilledCount, updatedCount, unmatchedCount, JSON.stringify({ unmatchedSample })],
    );

    return {
      status: 'SUCCEEDED',
      reconciledCount,
      backfilledCount,
      updatedCount,
      unmatchedCount,
      errorCount: 0,
      errorMessage: null,
      unmatchedSample,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Purchase Follow-up Google Sheet sync failed', { error: message, mode });
    await query(
      `UPDATE po_followup_sync_runs
          SET status = 'FAILED',
              finished_at = now(),
              reconciled_count = $2,
              backfilled_count = $3,
              updated_count = $4,
              unmatched_count = $5,
              error_count = 1,
              error_message = $6
        WHERE id = $1`,
      [runId, reconciledCount, backfilledCount, updatedCount, unmatchedCount, message],
    );
    await query(
      `UPDATE po_followups
          SET sheet_sync_status = 'FAILED',
              sheet_last_error  = $1,
              sheet_retry_count = sheet_retry_count + 1
        WHERE sheet_sync_status = 'PENDING'`,
      [message],
    );
    return {
      status: 'FAILED',
      reconciledCount,
      backfilledCount,
      updatedCount,
      unmatchedCount,
      errorCount: 1,
      errorMessage: message,
      unmatchedSample,
    };
  }
}

let schedulerTimer: NodeJS.Timeout | null = null;
let bootTimer: NodeJS.Timeout | null = null;

export function kickFollowUpSync(): void {
  if (!testClient && !resolveFollowUpSpreadsheetId()) return;
  void runFollowUpSheetSync({ mode: 'AUTO' }).catch(() => { /* logged in runFollowUpSheetSync */ });
}

export function startFollowUpScheduler(): void {
  if (schedulerTimer || !resolveFollowUpSpreadsheetId()) return;
  const intervalMs = Math.max(5, Number(env.GOOGLE_SYNC_INTERVAL_MINUTES || 15)) * 60_000;
  // Gentle delay after boot so startup traffic finishes first.
  bootTimer = setTimeout(() => {
    void runFollowUpSheetSync({ mode: 'AUTO' }).catch(() => { /* logged */ });
  }, 45_000);
  bootTimer.unref?.();
  schedulerTimer = setInterval(() => {
    void runFollowUpSheetSync({ mode: 'AUTO' }).catch(() => { /* logged */ });
  }, intervalMs);
  schedulerTimer.unref?.();
}

export function stopFollowUpScheduler(): void {
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  if (schedulerTimer) { clearInterval(schedulerTimer); schedulerTimer = null; }
}
