/**
 * Imported Items Inventory Tracker — Orchestrator, DB persistence, Destination Google Sheet writer,
 * and reliable quota-friendly scheduler.
 */
import { env } from '../../config/env.js';
import { googleKeyFile, googleKeyFileProblem } from '../../config/google.js';
import { query, queryOne, withTransaction, type Queryable } from '../../db/index.js';
import {
  computeMonthlyTrendsAndPlanning,
  currentIstMonth,
  type ItemInventoryContext,
  type ItemPlanningSummary,
} from './calculations.js';
import {
  buildMasterMatcher,
  extractC1PurchaseReceipts,
  extractC2PurchaseFmsReceipts,
  IMPORTED_DEST_SPREADSHEET_ID,
  IMPORTED_MASTER_SPREADSHEET_ID,
  mergeInventoryAndErpFallbacks,
  normText,
  parseDateIso,
  parseImportedMasterRows,
  parseNum,
  PURCHASE_SOURCE_1_SPREADSHEET_ID,
  PURCHASE_SOURCE_2_SPREADSHEET_ID,
  strCell,
  type Cell,
  type ErpStockLedgerRow,
  type FallbackInventoryRow,
  type ImportedMasterRow,
  type TrackerExceptionInput,
  type TrackerTransactionInput,
} from './matcher.js';

export const DEST_TABS = {
  MASTER: 'Imported Items Master',
  HISTORY: 'Complete Transaction History',
  TREND: 'Monthly Item-Wise Trend',
  PLANNING: 'Imported Items Stock Planning',
  EXCEPTIONS: 'Data Verification & Exceptions',
} as const;

export interface ImportedItemsSheetsClient {
  batchGet(spreadsheetId: string, ranges: string[], render?: 'UNFORMATTED_VALUE' | 'FORMATTED_VALUE'): Promise<Map<string, Cell[][]>>;
  ensureTabs(spreadsheetId: string, specs: Array<{ title: string; minRows: number; minCols: number }>): Promise<void>;
  clearRanges(spreadsheetId: string, ranges: string[]): Promise<void>;
  batchUpdate(spreadsheetId: string, data: Array<{ range: string; values: Array<Array<string | number>> }>): Promise<void>;
}

let testSheetsClient: ImportedItemsSheetsClient | null = null;
export function setImportedItemsSheetsClientForTests(client: ImportedItemsSheetsClient | null): void {
  testSheetsClient = client;
}

function destSpreadsheetId(): string | null {
  if (testSheetsClient) return IMPORTED_DEST_SPREADSHEET_ID;
  const override = process.env.IMPORTED_ITEMS_DEST_SPREADSHEET_ID?.trim();
  if (override) return override;
  return env.NODE_ENV === 'production' ? IMPORTED_DEST_SPREADSHEET_ID : null;
}

const a1Tab = (tab: string) => `'${tab.replace(/'/g, "''")}'`;

function createGoogleImportedClient(): ImportedItemsSheetsClient {
  let apiPromise: Promise<import('googleapis').sheets_v4.Sheets> | null = null;
  const getApi = () => {
    if (!apiPromise) {
      apiPromise = (async () => {
        const problem = googleKeyFileProblem();
        if (problem) throw new Error(problem);
        const keyFile = googleKeyFile()!;
        const { google } = await import('googleapis');
        const { GoogleAuth } = await import('google-auth-library');
        const auth = new GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
        return google.sheets({ version: 'v4', auth: auth as never });
      })();
      apiPromise.catch(() => { apiPromise = null; });
    }
    return apiPromise;
  };

  async function withRetry429<T>(fn: () => Promise<T>): Promise<T> {
    let delay = 20_000;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        const code = Number((err as { code?: unknown; status?: unknown; response?: { status?: unknown } })?.response?.status ?? (err as { code?: unknown })?.code ?? (err as { status?: unknown })?.status);
        if (code === 429 && attempt < 2) {
          await new Promise((r) => setTimeout(r, delay));
          delay *= 2;
          continue;
        }
        throw err;
      }
    }
    throw new Error('Google Sheets retry exhausted');
  }

  return {
    async batchGet(spreadsheetId, ranges, render = 'UNFORMATTED_VALUE') {
      const api = await getApi();
      const res = await withRetry429(() =>
        api.spreadsheets.values.batchGet({
          spreadsheetId,
          ranges,
          valueRenderOption: render,
          dateTimeRenderOption: render === 'FORMATTED_VALUE' ? 'FORMATTED_STRING' : 'SERIAL_NUMBER',
        }),
      );
      const map = new Map<string, Cell[][]>();
      for (let i = 0; i < ranges.length; i += 1) {
        const vr = res.data.valueRanges?.[i];
        map.set(ranges[i]!, (vr?.values ?? []) as Cell[][]);
      }
      return map;
    },

    async ensureTabs(spreadsheetId, specs) {
      const api = await getApi();
      const meta = await withRetry429(() =>
        api.spreadsheets.get({
          spreadsheetId,
          fields: 'sheets.properties(sheetId,title,gridProperties)',
        }),
      );
      const byTitle = new Map(
        (meta.data.sheets ?? []).map((s) => [s.properties?.title ?? '', s.properties]),
      );
      const requests: import('googleapis').sheets_v4.Schema$Request[] = [];
      for (const spec of specs) {
        const existing = byTitle.get(spec.title);
        if (!existing) {
          requests.push({
            addSheet: {
              properties: {
                title: spec.title,
                gridProperties: {
                  rowCount: Math.max(500, spec.minRows + 50),
                  columnCount: Math.max(22, spec.minCols + 2),
                  frozenRowCount: 1,
                },
              },
            },
          });
        } else if (existing.sheetId != null) {
          const curR = Number(existing.gridProperties?.rowCount ?? 0);
          const curC = Number(existing.gridProperties?.columnCount ?? 0);
          if (spec.minRows + 10 > curR) {
            requests.push({
              appendDimension: {
                sheetId: existing.sheetId,
                dimension: 'ROWS',
                length: spec.minRows + 50 - curR,
              },
            });
          }
          if (spec.minCols > curC) {
            requests.push({
              appendDimension: {
                sheetId: existing.sheetId,
                dimension: 'COLUMNS',
                length: spec.minCols - curC,
              },
            });
          }
        }
      }
      if (requests.length > 0) {
        await withRetry429(() =>
          api.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: { requests },
          }),
        );
      }
    },

    async clearRanges(spreadsheetId, ranges) {
      if (ranges.length === 0) return;
      const api = await getApi();
      await withRetry429(() =>
        api.spreadsheets.values.batchClear({
          spreadsheetId,
          requestBody: { ranges },
        }),
      );
    },

    async batchUpdate(spreadsheetId, data) {
      if (data.length === 0) return;
      const api = await getApi();
      await withRetry429(() =>
        api.spreadsheets.values.batchUpdate({
          spreadsheetId,
          requestBody: {
            valueInputOption: 'USER_ENTERED',
            data,
          },
        }),
      );
    },
  };
}

let googleClient: ImportedItemsSheetsClient | null = null;
function activeClient(): ImportedItemsSheetsClient {
  if (testSheetsClient) return testSheetsClient;
  googleClient ??= createGoogleImportedClient();
  return googleClient;
}

// In-memory cache of the heavy read-only source spreadsheets so live ERP transaction kicks
// don't exhaust shared 60/min Google Sheets read quota on every GRN/Issue commit.
interface CachedSourceSheets {
  fetchedAt: number;
  masterRows: Cell[][];
  c2PurchaseFmsRows: Cell[][];
  c1GrnRows: Cell[][];
  c1PoDataRows: Cell[][];
}
let cachedSources: CachedSourceSheets | null = null;
const SOURCE_CACHE_TTL_MS = 15 * 60_000;

export function clearImportedItemsSourceCacheForTests(): void {
  cachedSources = null;
}

function safeSheetCell(v: string | number | null | undefined): string | number {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? v : '';
  const s = String(v);
  // Protect Google Sheets against accidental formula interpretation
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}

function istNowLabel(): string {
  const ist = new Date(Date.now() + 330 * 60_000);
  return `${ist.toISOString().slice(0, 10)} ${ist.toISOString().slice(11, 19)}`;
}

export interface ImportedSyncSummary {
  totalMasterRows: number;
  uniqueImportedItems: number;
  matchedInPurchase: number;
  matchedInInventory: number;
  usedInventoryFallback: number;
  totalInwardTxns: number;
  totalOutwardTxns: number;
  totalAdjustmentTxns: number;
  totalUniqueTxns: number;
  monthlyTrendRows: number;
  completeHistoryItems: number;
  incompleteHistoryItems: number;
  exceptionCount: number;
  destinationUpdated: boolean;
  lastSyncAt: string;
}

let inFlightSync: Promise<ImportedSyncSummary> | null = null;

export async function syncImportedItemsTracker(opts: {
  forceFreshSourceRead?: boolean;
  writeDestinationSheet?: boolean;
  spreadsheetOverride?: { destId?: string };
} = {}): Promise<ImportedSyncSummary> {
  if (inFlightSync) return inFlightSync;

  const exec = (async (): Promise<ImportedSyncSummary> => {
    const client = activeClient();
    await query(
      `UPDATE imported_item_sync_state SET last_sync_started_at = now(), last_sync_status = 'RUNNING', last_sync_error = NULL WHERE id = 1`,
      [],
    ).catch(() => undefined);

    try {
      const useCache =
        !opts.forceFreshSourceRead &&
        cachedSources &&
        Date.now() - cachedSources.fetchedAt < SOURCE_CACHE_TTL_MS;

      let sources: CachedSourceSheets;
      if (useCache && cachedSources) {
        sources = cachedSources;
      } else {
        const masterMap = await client.batchGet(IMPORTED_MASTER_SPREADSHEET_ID, [`'Imported items'!A4:AB`]);
        const c2Map = await client.batchGet(PURCHASE_SOURCE_2_SPREADSHEET_ID, [`'Purchase FMS'!A7:AZ`]);
        const c1Map = await client.batchGet(PURCHASE_SOURCE_1_SPREADSHEET_ID, [`'GRN'!A2:AQ`, `'P.O DATA'!A7:AX`]);
        sources = {
          fetchedAt: Date.now(),
          masterRows: masterMap.get(`'Imported items'!A4:AB`) ?? [],
          c2PurchaseFmsRows: c2Map.get(`'Purchase FMS'!A7:AZ`) ?? [],
          c1GrnRows: c1Map.get(`'GRN'!A2:AQ`) ?? [],
          c1PoDataRows: c1Map.get(`'P.O DATA'!A7:AX`) ?? [],
        };
        cachedSources = sources;
      }

      // 1. Parse Imported Items Master
      const parsedMaster = parseImportedMasterRows(sources.masterRows);

      // 2. Load ERP items, Inventory items, Inventory transactions, ERP stock ledger, Adjustments & Approved Loss/Destruction
      const erpItems = await query<{ id: number; item_code: string; item_specification: string }>(
        'SELECT id, item_code, COALESCE(item_specification, \'\') AS item_specification FROM items',
        [],
      );
      const matcher = buildMasterMatcher(parsedMaster, erpItems);
      const itemSpecByCode = new Map<string, string>();
      for (const e of erpItems) {
        const k = normText(e.item_code);
        if (k && e.item_specification) itemSpecByCode.set(k, e.item_specification.trim());
      }

      const codesUpper = parsedMaster.items.map((m) => m.itemCodeNorm);

      const invItemsRows = codesUpper.length > 0
        ? await query<{
            id: number;
            item_id: number;
            category: string;
            item_code: string;
            opening_stock_qty: string | number | null;
            opening_effective_date: unknown;
            live_stock_qty: string | number | null;
            sheet_adjustment_qty: string | number | null;
            source_spreadsheet_id: string | null;
            source_tab: string | null;
            recon_status: string | null;
          }>(
            `SELECT id, item_id, category, item_code, opening_stock_qty, opening_effective_date, live_stock_qty, sheet_adjustment_qty, source_spreadsheet_id, source_tab, recon_status
               FROM inventory_items
              WHERE UPPER(TRIM(item_code)) = ANY($1) AND deleted_at IS NULL
              ORDER BY CASE category WHEN 'TRADING' THEN 1 WHEN 'GENERAL' THEN 2 WHEN 'RM' THEN 3 WHEN 'FG' THEN 4 ELSE 5 END, id ASC`,
            [codesUpper],
          )
        : [];

      const invTxns = codesUpper.length > 0
        ? await query<FallbackInventoryRow>(
            `SELECT id, category, item_code, txn_type, direction, quantity, uom, rate, amount,
                    reference_doc_type, reference_doc_no, from_location, to_location, department,
                    source_spreadsheet_id, source_tab, source_row_index, txn_date, txn_no, notes
               FROM inventory_transactions
              WHERE UPPER(TRIM(item_code)) = ANY($1) AND reversed_at IS NULL AND status <> 'REVERSED'
              ORDER BY txn_date ASC NULLS LAST, id ASC`,
            [codesUpper],
          )
        : [];

      const erpLedgerRows = codesUpper.length > 0
        ? await query<ErpStockLedgerRow>(
            `SELECT sl.id, sl.item_id, i.item_code, sl.txn_type, sl.reference_type, sl.reference_no,
                    sl.inward_qty, sl.outward_qty, sl.txn_date, sl.remarks, uom.code AS uom_code,
                    s.supplier_name, poh.po_no, dept.name AS department_name
               FROM stock_ledger sl
               JOIN items i ON i.id = sl.item_id
               LEFT JOIN lookups uom ON uom.id = COALESCE(sl.uom_id, i.uom_id)
               LEFT JOIN suppliers s ON s.id = sl.supplier_id
               LEFT JOIN purchase_order_lines pol ON pol.id = sl.po_line_id
               LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
               LEFT JOIN requisition_headers rh ON sl.reference_type = 'REQUISITION' AND rh.id = sl.reference_id
               LEFT JOIN lookups dept ON dept.id = rh.department_id
              WHERE UPPER(TRIM(i.item_code)) = ANY($1) AND sl.txn_type <> 'SHEET_SYNC'
              ORDER BY sl.txn_date ASC, sl.id ASC`,
            [codesUpper],
          )
        : [];

      const lossRows = codesUpper.length > 0
        ? await query<{
            id: number;
            entry_no: string;
            entry_date: unknown;
            item_id: number;
            item_code: string;
            quantity: string | number;
            reason: string | null;
          }>(
            `SELECT l.id, h.entry_no, h.entry_date, l.item_id, l.item_code, l.quantity, l.reason
               FROM loss_destruction_lines l
               JOIN loss_destruction_headers h ON h.id = l.header_id
              WHERE h.status = 'APPROVED' AND UPPER(TRIM(l.item_code)) = ANY($1)
              ORDER BY h.entry_date ASC, l.id ASC`,
            [codesUpper],
          ).catch(() => [])
        : [];

      // 3. Priority 1 Extraction: C2 Purchase FMS -> C1 GRN + P.O DATA
      const c2Extracted = extractC2PurchaseFmsReceipts(sources.c2PurchaseFmsRows, matcher);
      const c1Extracted = extractC1PurchaseReceipts(
        sources.c1GrnRows,
        sources.c1PoDataRows,
        matcher,
        c2Extracted.txns,
      );
      const purchaseTxns: TrackerTransactionInput[] = [...c2Extracted.txns, ...c1Extracted.txns];
      const matchedInPurchase = new Set<string>([
        ...c2Extracted.matchedCodes,
        ...c1Extracted.matchedCodes,
      ]);

      // 4. Priority 2 Fallback + Outward + Adjustments
      const mergedInv = mergeInventoryAndErpFallbacks({
        purchaseTxns,
        invTxns,
        erpLedgerRows,
        stockAdjustmentRows: invItemsRows,
        lossRows,
        matcher,
      });

      const allTxns: TrackerTransactionInput[] = [...purchaseTxns, ...mergedInv.fallbackTxns];
      allTxns.sort((a, b) => (a.txnDate ?? '0000-00-00').localeCompare(b.txnDate ?? '0000-00-00'));

      // 5. Build Inventory Context per Imported Item
      const invByCode = new Map<string, (typeof invItemsRows)[number]>();
      for (const r of invItemsRows) {
        const k = normText(r.item_code);
        if (!invByCode.has(k)) invByCode.set(k, r);
      }

      const invContextByCode = new Map<string, ItemInventoryContext>();
      const baseExceptions: TrackerExceptionInput[] = [
        ...parsedMaster.exceptions,
        ...c2Extracted.exceptions,
        ...c1Extracted.exceptions,
        ...mergedInv.exceptions,
      ];

      for (const item of parsedMaster.items) {
        const invRow = invByCode.get(item.itemCodeNorm);
        const inPur = matchedInPurchase.has(item.itemCodeNorm);
        const inInv = Boolean(invRow) || mergedInv.matchedInInventory.has(item.itemCodeNorm);
        const usedFallback = mergedInv.usedInventoryFallback.has(item.itemCodeNorm);

        if (!inPur) {
          baseExceptions.push({
            exceptionType: 'UNMATCHED_IN_PURCHASE',
            severity: 'INFO',
            itemCode: item.itemCode,
            itemName: item.itemName,
            sourceSheet: 'Purchase FMS (C1/C2)',
            sourceTab: 'All Purchase Tabs',
            sourceRef: item.itemCode,
            details: 'Imported item has no matched Purchase record in C1 (2025-26) or C2 (2026-27) spreadsheets.',
          });
        }
        if (!inInv) {
          baseExceptions.push({
            exceptionType: 'UNMATCHED_IN_INVENTORY',
            severity: 'WARNING',
            itemCode: item.itemCode,
            itemName: item.itemName,
            sourceSheet: 'Inventory Workbooks / ERP',
            sourceTab: 'All Inventory Tabs',
            sourceRef: item.itemCode,
            details: 'Imported item not matched in Inventory spreadsheets or ERP store ledger.',
          });
        }

        const hasVerifiedOpening = Boolean(
          invRow && (
            invRow.opening_effective_date != null ||
            invRow.source_spreadsheet_id != null ||
            invRow.recon_status === 'MATCHED'
          ),
        );
        const opening = hasVerifiedOpening && invRow ? parseNum(invRow.opening_stock_qty) : null;
        const openingDt = invRow?.opening_effective_date
          ? parseDateIso(invRow.opening_effective_date)
          : opening != null
            ? '2026-04-01'
            : null;
        const live = invRow ? parseNum(invRow.live_stock_qty) : null;

        invContextByCode.set(item.itemCodeNorm, {
          invCategory: invRow?.category ?? null,
          openingStock: opening,
          openingEffectiveDate: openingDt,
          invLiveStock: live,
          matchedInInventory: inInv,
          matchedInPurchase: inPur,
          usedInventoryFallback: usedFallback,
        });
      }

      // 6. Compute Monthly Trends & Consumption Planning
      const computed = computeMonthlyTrendsAndPlanning({
        items: parsedMaster.items,
        txns: allTxns,
        invContextByCode,
      });

      const allExceptions = [...baseExceptions, ...computed.exceptions];

      // 7. Read existing Manual Planning Levels from Destination Sheet (if present) so sheet manual edits survive sync
      const targetDestId = opts.spreadsheetOverride?.destId ?? destSpreadsheetId();
      const shouldWriteDest = opts.writeDestinationSheet !== false && Boolean(targetDestId);
      const sheetManualByCode = new Map<
        string,
        { min: number | null; max: number | null; reorder: number | null; remarks: string }
      >();

      if (shouldWriteDest && targetDestId) {
        try {
          const destCheck = await client.batchGet(
            targetDestId,
            [`${a1Tab(DEST_TABS.PLANNING)}!A1:U`],
            'UNFORMATTED_VALUE',
          );
          const planRows = destCheck.get(`${a1Tab(DEST_TABS.PLANNING)}!A1:U`) ?? [];
          for (let r = 1; r < planRows.length; r += 1) {
            const row = planRows[r] ?? [];
            const k = normText(row[0]);
            if (!k) continue;
            const min = parseNum(row[16]);
            const max = parseNum(row[17]);
            const reo = parseNum(row[18]);
            const rem = strCell(row[19]);
            if (min != null || max != null || reo != null || rem !== '') {
              sheetManualByCode.set(k, { min, max, reorder: reo, remarks: rem });
            }
          }
        } catch {
          // Tab might not exist yet on first run — completely expected
        }
      }

      // 8. Persist into PostgreSQL atomically, preserving DB manual values (and importing sheet manual values only when DB manual is null)
      const persistedPlanning = await withTransaction(async (tx: Queryable) => {
        const existingManualRows = await tx.query<{
          item_code_norm: string;
          manual_min_level: string | number | null;
          manual_max_level: string | number | null;
          manual_reorder_level: string | number | null;
          manual_remarks: string;
          manual_updated_by_name: string | null;
        }>(
          `SELECT item_code_norm, manual_min_level, manual_max_level, manual_reorder_level, manual_remarks, manual_updated_by_name
             FROM imported_item_master`,
          [],
        );
        const existingManual = new Map(existingManualRows.rows.map((r) => [r.item_code_norm, r]));

        // Remove items no longer in master scope ONLY (master list strictly defines scope)
        if (codesUpper.length > 0) {
          await tx.query('DELETE FROM imported_item_master WHERE NOT (item_code_norm = ANY($1))', [codesUpper]);
        }

        const mergedManualMap = new Map<
          string,
          { min: number | null; max: number | null; reorder: number | null; remarks: string }
        >();

        const erpItemIdByCode = new Map(erpItems.map((e) => [normText(e.item_code), Number(e.id)]));
        for (const item of parsedMaster.items) {
          const erpItemId = erpItemIdByCode.get(item.itemCodeNorm) ?? null;
          const ctx = invContextByCode.get(item.itemCodeNorm)!;
          const plan = computed.planningByCode.get(item.itemCodeNorm)!;
          const prev = existingManual.get(item.itemCodeNorm);
          const sh = sheetManualByCode.get(item.itemCodeNorm);

          const mMin = parseNum(prev?.manual_min_level) ?? sh?.min ?? null;
          const mMax = parseNum(prev?.manual_max_level) ?? sh?.max ?? null;
          const mReo = parseNum(prev?.manual_reorder_level) ?? sh?.reorder ?? null;
          const mRem = (prev?.manual_remarks ?? '').trim() || sh?.remarks || '';
          mergedManualMap.set(item.itemCodeNorm, { min: mMin, max: mMax, reorder: mReo, remarks: mRem });

          await tx.query(
            `INSERT INTO imported_item_master (
               item_code_norm, item_code, item_name, item_specification, category, grn_type, uom,
               country, lead_time, source_row_number, source_live_stock, source_min_stock, source_reorder_level,
               erp_item_id, inv_category, opening_stock, opening_effective_date, inv_live_stock,
               latest_available_stock, stock_completeness_status, matched_in_purchase, matched_in_inventory,
               used_inventory_fallback, avg_monthly_consumption, last_3m_consumption, last_6m_consumption,
               last_12m_consumption, max_monthly_consumption, min_monthly_consumption, last_inward_date,
               last_outward_date, last_purchase_qty, suggested_min_level, suggested_max_level,
               suggested_reorder_level, suggestion_note, manual_min_level, manual_max_level,
               manual_reorder_level, manual_remarks, updated_at
             ) VALUES (
               $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,
               $24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,now()
             )
             ON CONFLICT (item_code_norm) DO UPDATE SET
               item_code = EXCLUDED.item_code,
               item_name = EXCLUDED.item_name,
               item_specification = EXCLUDED.item_specification,
               category = EXCLUDED.category,
               grn_type = EXCLUDED.grn_type,
               uom = EXCLUDED.uom,
               country = EXCLUDED.country,
               lead_time = EXCLUDED.lead_time,
               source_row_number = EXCLUDED.source_row_number,
               source_live_stock = EXCLUDED.source_live_stock,
               source_min_stock = EXCLUDED.source_min_stock,
               source_reorder_level = EXCLUDED.source_reorder_level,
               erp_item_id = EXCLUDED.erp_item_id,
               inv_category = EXCLUDED.inv_category,
               opening_stock = EXCLUDED.opening_stock,
               opening_effective_date = EXCLUDED.opening_effective_date,
               inv_live_stock = EXCLUDED.inv_live_stock,
               latest_available_stock = EXCLUDED.latest_available_stock,
               stock_completeness_status = EXCLUDED.stock_completeness_status,
               matched_in_purchase = EXCLUDED.matched_in_purchase,
               matched_in_inventory = EXCLUDED.matched_in_inventory,
               used_inventory_fallback = EXCLUDED.used_inventory_fallback,
               avg_monthly_consumption = EXCLUDED.avg_monthly_consumption,
               last_3m_consumption = EXCLUDED.last_3m_consumption,
               last_6m_consumption = EXCLUDED.last_6m_consumption,
               last_12m_consumption = EXCLUDED.last_12m_consumption,
               max_monthly_consumption = EXCLUDED.max_monthly_consumption,
               min_monthly_consumption = EXCLUDED.min_monthly_consumption,
               last_inward_date = EXCLUDED.last_inward_date,
               last_outward_date = EXCLUDED.last_outward_date,
               last_purchase_qty = EXCLUDED.last_purchase_qty,
               suggested_min_level = EXCLUDED.suggested_min_level,
               suggested_max_level = EXCLUDED.suggested_max_level,
               suggested_reorder_level = EXCLUDED.suggested_reorder_level,
               suggestion_note = EXCLUDED.suggestion_note,
               manual_min_level = COALESCE(imported_item_master.manual_min_level, EXCLUDED.manual_min_level),
               manual_max_level = COALESCE(imported_item_master.manual_max_level, EXCLUDED.manual_max_level),
               manual_reorder_level = COALESCE(imported_item_master.manual_reorder_level, EXCLUDED.manual_reorder_level),
               manual_remarks = CASE WHEN imported_item_master.manual_remarks <> '' THEN imported_item_master.manual_remarks ELSE EXCLUDED.manual_remarks END,
               updated_at = now()`,
            [
              item.itemCodeNorm,
              item.itemCode,
              item.itemName,
              itemSpecByCode.get(item.itemCodeNorm) ?? '',
              item.category,
              item.grnType,
              item.uom,
              item.country,
              item.leadTime,
              item.sourceRowNumber,
              item.sourceLiveStock,
              item.sourceMinStock,
              item.sourceReorderLevel,
              erpItemId,
              ctx.invCategory,
              ctx.openingStock,
              ctx.openingEffectiveDate,
              ctx.invLiveStock,
              plan.latestAvailableStock,
              plan.stockCompletenessStatus,
              ctx.matchedInPurchase,
              ctx.matchedInInventory,
              ctx.usedInventoryFallback,
              plan.avgMonthlyConsumption,
              plan.last3mConsumption,
              plan.last6mConsumption,
              plan.last12mConsumption,
              plan.maxMonthlyConsumption,
              plan.minMonthlyConsumption,
              plan.lastInwardDate,
              plan.lastOutwardDate,
              plan.lastPurchaseQty,
              plan.suggestedMinLevel,
              plan.suggestedMaxLevel,
              plan.suggestedReorderLevel,
              plan.suggestionNote,
              mMin,
              mMax,
              mReo,
              mRem,
            ],
          );
        }

        await tx.query('DELETE FROM imported_item_transactions', []);
        for (const t of allTxns) {
          await tx.query(
            `INSERT INTO imported_item_transactions (
               txn_key, item_code_norm, item_code, item_name, uom, txn_date, txn_month, txn_type,
               inward_qty, outward_qty, adjustment_qty, net_movement, po_no, grn_no, issue_ref,
               supplier_name, department_purpose, rate, purchase_value, source_sheet, source_tab,
               source_record_ref, priority_tier, data_quality_note
             ) VALUES (
               $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24
             ) ON CONFLICT (txn_key) DO NOTHING`,
            [
              t.txnKey, t.itemCodeNorm, t.itemCode, t.itemName, t.uom, t.txnDate, t.txnMonth, t.txnType,
              t.inwardQty, t.outwardQty, t.adjustmentQty, t.netMovement, t.poNo, t.grnNo, t.issueRef,
              t.supplierName, t.departmentPurpose, t.rate, t.purchaseValue, t.sourceSheet, t.sourceTab,
              t.sourceRecordRef, t.priorityTier, t.dataQualityNote,
            ],
          );
        }

        await tx.query('DELETE FROM imported_item_monthly_trends', []);
        for (const m of computed.trends) {
          await tx.query(
            `INSERT INTO imported_item_monthly_trends (
               item_code_norm, item_code, item_name, uom, month_key, opening_stock,
               total_inward, total_outward, total_adjustment, net_movement, closing_stock,
               inward_count, outward_count, purchase_value, avg_monthly_consumption, completeness_status
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
            [
              m.itemCodeNorm, m.itemCode, m.itemName, m.uom, m.monthKey, m.openingStock,
              m.totalInward, m.totalOutward, m.totalAdjustment, m.netMovement, m.closingStock,
              m.inwardCount, m.outwardCount, m.purchaseValue, m.avgMonthlyConsumption, m.completenessStatus,
            ],
          );
        }

        await tx.query('DELETE FROM imported_item_exceptions', []);
        for (const ex of allExceptions) {
          await tx.query(
            `INSERT INTO imported_item_exceptions (
               exception_type, severity, item_code, item_name, source_sheet, source_tab, source_ref, details
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              ex.exceptionType, ex.severity, ex.itemCode, ex.itemName,
              ex.sourceSheet, ex.sourceTab, ex.sourceRef, ex.details,
            ],
          );
        }

        return mergedManualMap;
      });

      // 9. Write all 5 structured tabs into Destination Spreadsheet cleanly (preserving existing Sheet1!)
      let destinationUpdated = false;
      if (shouldWriteDest && targetDestId) {
        await writeDestinationTabs({
          client,
          spreadsheetId: targetDestId,
          items: parsedMaster.items,
          itemSpecByCode,
          txns: allTxns,
          trends: computed.trends,
          planningByCode: computed.planningByCode,
          manualByCode: persistedPlanning,
          exceptions: allExceptions,
        });
        destinationUpdated = true;
      }

      const nowStr = new Date().toISOString();
      const summary: ImportedSyncSummary = {
        totalMasterRows: parsedMaster.items.length + parsedMaster.exceptions.filter((e) => e.exceptionType === 'MASTER_DUPLICATE').length,
        uniqueImportedItems: parsedMaster.items.length,
        matchedInPurchase: matchedInPurchase.size,
        matchedInInventory: Array.from(invContextByCode.values()).filter((c) => c.matchedInInventory).length,
        usedInventoryFallback: Array.from(invContextByCode.values()).filter((c) => c.usedInventoryFallback).length,
        totalInwardTxns: allTxns.filter((t) => t.txnType === 'INWARD').length,
        totalOutwardTxns: allTxns.filter((t) => t.txnType === 'OUTWARD').length,
        totalAdjustmentTxns: allTxns.filter((t) => t.txnType === 'ADJUSTMENT').length,
        totalUniqueTxns: allTxns.length,
        monthlyTrendRows: computed.trends.length,
        completeHistoryItems: computed.completeHistoryCount,
        incompleteHistoryItems: computed.incompleteHistoryCount,
        exceptionCount: allExceptions.length,
        destinationUpdated,
        lastSyncAt: nowStr,
      };

      await query(
        `UPDATE imported_item_sync_state
            SET last_sync_completed_at = now(),
                last_sync_status = 'SUCCESS',
                last_sync_error = NULL,
                last_sheet_write_at = CASE WHEN $2::boolean THEN now() ELSE last_sheet_write_at END,
                summary_json = $1::jsonb
          WHERE id = 1`,
        [JSON.stringify(summary), destinationUpdated],
      );

      return summary;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await query(
        `UPDATE imported_item_sync_state
            SET last_sync_status = 'FAILED',
                last_sync_error = $1
          WHERE id = 1`,
        [msg.slice(0, 500)],
      ).catch(() => undefined);
      throw err;
    }
  })().finally(() => {
    inFlightSync = null;
  });

  inFlightSync = exec;
  return exec;
}

async function writeDestinationTabs(opts: {
  client: ImportedItemsSheetsClient;
  spreadsheetId: string;
  items: ReadonlyArray<ImportedMasterRow>;
  itemSpecByCode: Map<string, string>;
  txns: ReadonlyArray<TrackerTransactionInput>;
  trends: ReturnType<typeof computeMonthlyTrendsAndPlanning>['trends'];
  planningByCode: Map<string, ItemPlanningSummary>;
  manualByCode: Map<string, { min: number | null; max: number | null; reorder: number | null; remarks: string }>;
  exceptions: ReadonlyArray<TrackerExceptionInput>;
}): Promise<void> {
  const { client, spreadsheetId, items, itemSpecByCode, txns, trends, planningByCode, manualByCode, exceptions } = opts;

  const masterHeaders = [
    'Sr. No.', 'Item Code', 'Item Name', 'Description / Specification', 'Category (Main Group)',
    'GRN Type', 'UOM', 'Country', 'Lead Time', 'Source Row',
  ];
  const masterRows = items.map((m, idx) => [
    idx + 1,
    safeSheetCell(m.itemCode),
    safeSheetCell(m.itemName),
    safeSheetCell(itemSpecByCode.get(m.itemCodeNorm) ?? ''),
    safeSheetCell(m.category),
    safeSheetCell(m.grnType),
    safeSheetCell(m.uom),
    safeSheetCell(m.country),
    safeSheetCell(m.leadTime),
    m.sourceRowNumber,
  ]);

  const histHeaders = [
    'Sr. No.', 'Transaction Date', 'Item Code', 'Item Name', 'UOM', 'Transaction Type',
    'Inward Quantity', 'Outward Quantity', 'Adjustment Qty', 'Net Movement',
    'PO Number', 'GRN Number', 'Issue / Requisition Number', 'Supplier / Vendor',
    'Department / Purpose', 'Rate', 'Value', 'Source Sheet', 'Source Tab', 'Source Record Reference', 'Data Notes',
  ];
  const histRows = txns.map((t, idx) => [
    idx + 1,
    safeSheetCell(t.txnDate ?? 'MISSING_DATE'),
    safeSheetCell(t.itemCode),
    safeSheetCell(t.itemName),
    safeSheetCell(t.uom),
    safeSheetCell(t.txnType),
    t.inwardQty,
    t.outwardQty,
    t.adjustmentQty,
    t.netMovement,
    safeSheetCell(t.poNo),
    safeSheetCell(t.grnNo),
    safeSheetCell(t.issueRef),
    safeSheetCell(t.supplierName),
    safeSheetCell(t.departmentPurpose),
    safeSheetCell(t.rate),
    safeSheetCell(t.purchaseValue),
    safeSheetCell(t.sourceSheet),
    safeSheetCell(t.sourceTab),
    safeSheetCell(t.sourceRecordRef),
    safeSheetCell(t.dataQualityNote),
  ]);

  const trendHeaders = [
    'Item Code', 'Item Name', 'UOM', 'Month', 'Opening Stock',
    'Total Inward Quantity', 'Total Outward Quantity', 'Adjustment Qty', 'Net Movement',
    'Closing Stock', 'Number of Inward Transactions', 'Number of Outward Transactions',
    'Purchase Value', 'Average Monthly Consumption', 'Source / Data Completeness Status',
  ];
  const trendRows = trends.map((m) => [
    safeSheetCell(m.itemCode),
    safeSheetCell(m.itemName),
    safeSheetCell(m.uom),
    safeSheetCell(m.monthKey),
    m.openingStock != null ? m.openingStock : 'Incomplete Stock History',
    m.totalInward,
    m.totalOutward,
    m.totalAdjustment,
    m.netMovement,
    m.closingStock != null ? m.closingStock : 'Incomplete Stock History',
    m.inwardCount,
    m.outwardCount,
    m.purchaseValue,
    m.avgMonthlyConsumption != null ? m.avgMonthlyConsumption : 'N/A',
    safeSheetCell(m.completenessStatus),
  ]);

  const syncStamp = istNowLabel();
  const planHeaders = [
    'Item Code', 'Item Name', 'UOM', 'Latest Available Stock',
    'Average Monthly Outward / Consumption', 'Last 3 Months Consumption',
    'Last 6 Months Consumption', 'Last 12 Months Consumption',
    'Maximum Monthly Consumption', 'Minimum Monthly Consumption',
    'Last Inward Date', 'Last Outward Date', 'Last Purchase Quantity',
    'Suggested Minimum Level', 'Suggested Maximum Level', 'Manual Minimum Level',
    'Manual Maximum Level', 'Manual Reorder Level', 'Remarks',
    'Suggested Reorder Level', 'Stock History / Suggestion Basis', `Synced At (${syncStamp})`,
  ];
  // Wait: check requested Tab 4 column order explicitly:
  // Item Code, Item Name, UOM, Latest Available Stock, Average Monthly Outward / Consumption,
  // Last 3 Months Consumption, Last 6 Months Consumption, Last 12 Months Consumption,
  // Maximum Monthly Consumption, Minimum Monthly Consumption, Last Inward Date, Last Outward Date,
  // Last Purchase Quantity, Suggested Minimum Level, Suggested Maximum Level, Suggested Reorder Level,
  // Manual Minimum Level, Manual Maximum Level, Manual Reorder Level, Remarks
  const planHeadersOrdered = [
    'Item Code', 'Item Name', 'UOM', 'Latest Available Stock',
    'Average Monthly Outward / Consumption', 'Last 3 Months Consumption',
    'Last 6 Months Consumption', 'Last 12 Months Consumption',
    'Maximum Monthly Consumption', 'Minimum Monthly Consumption',
    'Last Inward Date', 'Last Outward Date', 'Last Purchase Quantity',
    'Suggested Minimum Level', 'Suggested Maximum Level', 'Suggested Reorder Level',
    'Manual Minimum Level', 'Manual Maximum Level', 'Manual Reorder Level',
    'Remarks', 'Stock Status & Suggestion Basis', `Last Refreshed (${syncStamp})`,
  ];
  void planHeaders;
  const planRows = items.map((m) => {
    const p = planningByCode.get(m.itemCodeNorm)!;
    const man = manualByCode.get(m.itemCodeNorm);
    return [
      safeSheetCell(m.itemCode),
      safeSheetCell(m.itemName),
      safeSheetCell(m.uom),
      p.latestAvailableStock != null ? p.latestAvailableStock : safeSheetCell(p.stockCompletenessStatus),
      p.avgMonthlyConsumption != null ? p.avgMonthlyConsumption : 'Insufficient Data',
      p.last3mConsumption != null ? p.last3mConsumption : 'Insufficient Data',
      p.last6mConsumption != null ? p.last6mConsumption : 'Insufficient Data',
      p.last12mConsumption != null ? p.last12mConsumption : 'Insufficient Data',
      p.maxMonthlyConsumption != null ? p.maxMonthlyConsumption : 'Insufficient Data',
      p.minMonthlyConsumption != null ? p.minMonthlyConsumption : 'Insufficient Data',
      safeSheetCell(p.lastInwardDate ?? ''),
      safeSheetCell(p.lastOutwardDate ?? ''),
      p.lastPurchaseQty != null ? p.lastPurchaseQty : '',
      p.suggestedMinLevel != null ? p.suggestedMinLevel : '',
      p.suggestedMaxLevel != null ? p.suggestedMaxLevel : '',
      p.suggestedReorderLevel != null ? p.suggestedReorderLevel : '',
      man?.min != null ? man.min : '',
      man?.max != null ? man.max : '',
      man?.reorder != null ? man.reorder : '',
      safeSheetCell(man?.remarks ?? ''),
      safeSheetCell(`${p.stockCompletenessStatus} | ${p.suggestionNote}`),
      syncStamp,
    ];
  });

  const excHeaders = [
    'Sr. No.', 'Exception Type', 'Severity', 'Item Code', 'Item Name',
    'Source Sheet', 'Source Tab', 'Source Reference', 'Details',
  ];
  const excRows = exceptions.map((ex, idx) => [
    idx + 1,
    safeSheetCell(ex.exceptionType),
    safeSheetCell(ex.severity),
    safeSheetCell(ex.itemCode),
    safeSheetCell(ex.itemName),
    safeSheetCell(ex.sourceSheet),
    safeSheetCell(ex.sourceTab),
    safeSheetCell(ex.sourceRef),
    safeSheetCell(ex.details),
  ]);

  await client.ensureTabs(spreadsheetId, [
    { title: DEST_TABS.MASTER, minRows: masterRows.length + 5, minCols: masterHeaders.length },
    { title: DEST_TABS.HISTORY, minRows: histRows.length + 5, minCols: histHeaders.length },
    { title: DEST_TABS.TREND, minRows: trendRows.length + 5, minCols: trendHeaders.length },
    { title: DEST_TABS.PLANNING, minRows: planRows.length + 5, minCols: planHeadersOrdered.length },
    { title: DEST_TABS.EXCEPTIONS, minRows: excRows.length + 5, minCols: excHeaders.length },
  ]);

  await client.clearRanges(spreadsheetId, [
    `${a1Tab(DEST_TABS.MASTER)}!A1:Z`,
    `${a1Tab(DEST_TABS.HISTORY)}!A1:Z`,
    `${a1Tab(DEST_TABS.TREND)}!A1:Z`,
    `${a1Tab(DEST_TABS.PLANNING)}!A1:Z`,
    `${a1Tab(DEST_TABS.EXCEPTIONS)}!A1:Z`,
  ]);

  await client.batchUpdate(spreadsheetId, [
    { range: `${a1Tab(DEST_TABS.MASTER)}!A1`, values: [masterHeaders, ...masterRows] },
    { range: `${a1Tab(DEST_TABS.HISTORY)}!A1`, values: [histHeaders, ...histRows] },
    { range: `${a1Tab(DEST_TABS.TREND)}!A1`, values: [trendHeaders, ...trendRows] },
    { range: `${a1Tab(DEST_TABS.PLANNING)}!A1`, values: [planHeadersOrdered, ...planRows] },
    { range: `${a1Tab(DEST_TABS.EXCEPTIONS)}!A1`, values: [excHeaders, ...excRows] },
  ]);
}

/**
 * Syncs manual Min / Max / Reorder / Remarks changes back to the Destination Google Sheet
 * immediately when saved from ERP UI (without re-scraping C1/C2!).
 */
export async function pushManualPlanningToSheet(
  itemCodeNorm: string,
  values: { min: number | null; max: number | null; reorder: number | null; remarks: string },
  spreadsheetIdOverride?: string,
): Promise<boolean> {
  const spreadsheetId = spreadsheetIdOverride ?? destSpreadsheetId();
  if (!spreadsheetId) return false;
  if (!testSheetsClient && googleKeyFileProblem()) return false;

  const client = activeClient();
  const range = `${a1Tab(DEST_TABS.PLANNING)}!A1:T`;
  const grid = (await client.batchGet(spreadsheetId, [range], 'UNFORMATTED_VALUE')).get(range) ?? [];
  const rowIdx = grid.findIndex((r, idx) => idx > 0 && normText(r[0]) === itemCodeNorm);
  if (rowIdx <= 0) return false;

  const sheetRow = rowIdx + 1;
  await client.batchUpdate(spreadsheetId, [
    {
      range: `${a1Tab(DEST_TABS.PLANNING)}!Q${sheetRow}:T${sheetRow}`,
      values: [[
        values.min != null ? values.min : '',
        values.max != null ? values.max : '',
        values.reorder != null ? values.reorder : '',
        safeSheetCell(values.remarks),
      ]],
    },
  ]);
  return true;
}

const SYNC_INTERVAL_MS = 30 * 60_000;
const BOOT_SYNC_DELAY_MS = 20_000;
const KICK_DEBOUNCE_MS = 12_000;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let bootTimer: ReturnType<typeof setTimeout> | null = null;
let kickTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounced non-blocking refresh when an ERP GRN / Issue / Adjustment commits. Uses cached C1/C2 sheets + fresh ERP DB. */
export function kickImportedItemsSync(): void {
  if (kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void syncImportedItemsTracker({ forceFreshSourceRead: false }).catch((err) => {
      console.error('[imported-items] incremental sync error:', err instanceof Error ? err.message : err);
    });
  }, KICK_DEBOUNCE_MS);
  kickTimer.unref?.();
}

export function startImportedItemsScheduler(): void {
  if (pollTimer || bootTimer) return;
  bootTimer = setTimeout(() => {
    bootTimer = null;
    void (async () => {
      const cnt = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM imported_item_master', []);
      if (Number(cnt?.n ?? 0) === 0 || env.NODE_ENV === 'production') {
        await syncImportedItemsTracker({ forceFreshSourceRead: true });
      }
    })().catch((err) => {
      console.error('[imported-items] initial sync error:', err instanceof Error ? err.message : err);
    });
  }, BOOT_SYNC_DELAY_MS);
  bootTimer.unref?.();

  pollTimer = setInterval(() => {
    void syncImportedItemsTracker({ forceFreshSourceRead: true }).catch((err) => {
      console.error('[imported-items] scheduled sync error:', err instanceof Error ? err.message : err);
    });
  }, SYNC_INTERVAL_MS);
  pollTimer.unref?.();
}

export function stopImportedItemsScheduler(): void {
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
