/**
 * Imported Items Classification & Google Sheets Column X Synchronization.
 *
 * Rules:
 *  - Authoritative sources for YES classification:
 *      1) Explicit ERP user choice (`imported_source = 'MANUAL'`)
 *      2) Authoritative Imported Items master reference sheet (`1VuzbT5gJ1_X9OdXcecEp8EcFYMioYAjUHCYUVNPlnL0` / `imported_items_master`) matched by exact Item Code
 *      3) Non-INR Purchase Orders from non-Indian suppliers (`currency_code <> 'INR'`)
 *  - Ambiguous cases (e.g. INR PO to a foreign-country supplier where item is NOT listed in the Imported Items sheet,
 *    or mixed/unverified import indicators): NEVER guessed -> flagged as `VERIFICATION_REQUIRED` with reason note!
 *  - Everything else with no import signal -> `NO` (confirmed domestic).
 *  - Syncing to Google Sheets updates ONLY Column X (`Imported Items`) matched strictly by exact Item Code;
 *    Column W (`Reorder Level`) and all other columns are NEVER modified or overwritten.
 */
import { env } from '../config/env.js';
import { googleKeyFile, googleKeyFileProblem } from '../config/google.js';
import { query, withTransaction } from '../db/index.js';
import { IMPORTED_MASTER_SPREADSHEET_ID, parseImportedMasterRows, type Cell } from '../modules/imported-items/matcher.js';

export type ImportedStatus = 'YES' | 'NO' | 'VERIFICATION_REQUIRED';

export interface ClassifiedItemRecord {
  itemId: number;
  itemCode: string;
  itemName: string;
  status: ImportedStatus;
  isImported: boolean;
  notes: string;
  source: string;
}

export interface ImportedClassificationSummary {
  totalActiveChecked: number;
  yesCount: number;
  noCount: number;
  ambiguousCount: number;
  updatedDbCount: number;
  sampleYes: ClassifiedItemRecord[];
  sampleNo: ClassifiedItemRecord[];
  ambiguousItems: ClassifiedItemRecord[];
}

export interface ItemMasterColXClient {
  getRange(spreadsheetId: string, range: string): Promise<Cell[][]>;
  batchUpdate(spreadsheetId: string, data: Array<{ range: string; values: string[][] }>): Promise<void>;
}

let testClient: ItemMasterColXClient | null = null;
export function setImportedItemsColXClientForTests(client: ItemMasterColXClient | null): void {
  testClient = client;
}

function createGoogleColXClient(): ItemMasterColXClient {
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
  return {
    async getRange(spreadsheetId, range) {
      const api = await getApi();
      const res = await api.spreadsheets.values.get({
        spreadsheetId,
        range,
        valueRenderOption: 'UNFORMATTED_VALUE',
        dateTimeRenderOption: 'FORMATTED_STRING',
      });
      return (res.data.values ?? []) as Cell[][];
    },
    async batchUpdate(spreadsheetId, data) {
      if (data.length === 0) return;
      const api = await getApi();
      await api.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: { valueInputOption: 'USER_ENTERED', data },
      });
    },
  };
}

function activeClient(): ItemMasterColXClient {
  return testClient ?? createGoogleColXClient();
}

function colLetter(zeroBasedIndex: number): string {
  let n = zeroBasedIndex + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function isIndiaCountry(country: string | null | undefined): boolean {
  const c = String(country ?? '').trim().toUpperCase();
  return !c || c === 'INDIA' || c === 'IN';
}

export async function fetchImportedMasterCodesFromSheet(): Promise<Map<string, { country: string; itemName: string }>> {
  const client = activeClient();
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const rows = await client.getRange(IMPORTED_MASTER_SPREADSHEET_ID, "'Imported items'!A4:W");
      const parsed = parseImportedMasterRows(rows);
      const out = new Map<string, { country: string; itemName: string }>();
      for (const r of parsed.items) {
        out.set(r.itemCodeNorm, { country: r.country, itemName: r.itemName });
      }
      if (out.size === 0) {
        throw new Error('Imported items reference sheet returned 0 items.');
      }
      return out;
    } catch (err) {
      lastErr = err;
      if (attempt < 3 && env.NODE_ENV !== 'test') {
        await new Promise((r) => setTimeout(r, attempt * 15_000));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Audits all non-deleted active items and classifies them deterministically into YES / NO / VERIFICATION_REQUIRED.
 * Preserves MANUAL classifications and never mutates item_code, description, UOM, spec, or Reorder Level.
 */
export async function classifyAndUpdateImportedItems(opts: {
  importedCodesMap?: Map<string, { country: string; itemName: string }>;
  applyToDb?: boolean;
} = {}): Promise<ImportedClassificationSummary> {
  const importedCodes = opts.importedCodesMap ?? new Map<string, { country: string; itemName: string }>();

  // Also include DB imported_items_master table rows if populated
  const dbImported = await query<{ item_code_norm: string; country: string; item_name: string }>(
    `SELECT upper(trim(item_code)) AS item_code_norm, country, item_name FROM imported_items_master`,
  ).catch(() => []);
  for (const d of dbImported) {
    if (d.item_code_norm && !importedCodes.has(d.item_code_norm)) {
      importedCodes.set(d.item_code_norm, { country: d.country || '', itemName: d.item_name || '' });
    }
  }

  const items = await query<{
    id: number;
    item_code: string;
    item_name: string | null;
    item_description: string;
    is_active: boolean;
    is_imported: boolean;
    imported_status: ImportedStatus | null;
    imported_source: string | null;
    imported_notes: string | null;
  }>(
    `SELECT id, item_code, item_name, item_description, is_active,
            COALESCE(is_imported, FALSE) AS is_imported,
            COALESCE(imported_status, 'NO') AS imported_status,
            imported_source,
            COALESCE(imported_notes, '') AS imported_notes
       FROM items
      WHERE deleted_at IS NULL
      ORDER BY id`,
  );

  // Inspect PO & supplier signals per item (excluding CANCELLED POs)
  const poSignals = await query<{
    item_id: number;
    currency_code: string | null;
    supplier_country: string | null;
    supplier_name: string | null;
  }>(
    `SELECT DISTINCT pol.item_id, poh.currency_code, s.country AS supplier_country, s.supplier_name
       FROM purchase_order_lines pol
       JOIN purchase_order_headers poh ON poh.id = pol.po_id
       JOIN suppliers s ON s.id = poh.supplier_id
      WHERE poh.status <> 'CANCELLED'`,
  );

  const signalsByItem = new Map<number, Array<{ currency: string; country: string; supName: string }>>();
  for (const p of poSignals) {
    const arr = signalsByItem.get(Number(p.item_id)) ?? [];
    arr.push({
      currency: String(p.currency_code ?? 'INR').trim().toUpperCase(),
      country: String(p.supplier_country ?? '').trim(),
      supName: String(p.supplier_name ?? '').trim(),
    });
    signalsByItem.set(Number(p.item_id), arr);
  }

  const results: ClassifiedItemRecord[] = [];
  const updates: Array<{ id: number; isImported: boolean; status: ImportedStatus; notes: string; source: string }> = [];

  let activeChecked = 0;
  let yesCount = 0;
  let noCount = 0;
  let ambiguousCount = 0;

  for (const it of items) {
    if (!it.is_active) continue;
    activeChecked += 1;

    const codeNorm = String(it.item_code || '').trim().toUpperCase();
    const label = it.item_name || it.item_description || it.item_code;

    // Never override an explicit manual ERP or sheet selection
    if (it.imported_source === 'MANUAL') {
      const st: ImportedStatus = it.is_imported ? 'YES' : 'NO';
      if (st === 'YES') yesCount += 1;
      else noCount += 1;
      results.push({
        itemId: Number(it.id),
        itemCode: it.item_code,
        itemName: label,
        status: st,
        isImported: Boolean(it.is_imported),
        notes: it.imported_notes || 'Manual ERP setting',
        source: 'MANUAL',
      });
      continue;
    }

    const sheetMatch = importedCodes.get(codeNorm);
    const pos = signalsByItem.get(Number(it.id)) ?? [];
    const hasForeignCurrencyPo = pos.some((p) => p.currency && p.currency !== 'INR');
    const foreignCountryInrPos = pos.filter((p) => p.currency === 'INR' && !isIndiaCountry(p.country));

    let nextStatus: ImportedStatus = 'NO';
    let nextIsImported = false;
    let notes = 'Domestic supplier / no import record';
    let source = 'CLASSIFIER';

    if (sheetMatch) {
      nextStatus = 'YES';
      nextIsImported = true;
      notes = `Confirmed in Imported Items Master sheet${sheetMatch.country ? ` (${sheetMatch.country})` : ''}`;
    } else if (hasForeignCurrencyPo) {
      nextStatus = 'YES';
      nextIsImported = true;
      const cur = pos.find((p) => p.currency !== 'INR')!;
      notes = `Confirmed via foreign-currency PO (${cur.currency} / ${cur.supName})`;
    } else if (foreignCountryInrPos.length > 0) {
      nextStatus = 'VERIFICATION_REQUIRED';
      nextIsImported = false;
      const fc = foreignCountryInrPos[0]!;
      notes = `Ambiguous: PO raised in INR to non-Indian supplier "${fc.supName}" (${fc.country}) and not in Imported Items sheet`;
    }

    if (nextStatus === 'YES') yesCount += 1;
    else if (nextStatus === 'NO') noCount += 1;
    else ambiguousCount += 1;

    results.push({
      itemId: Number(it.id),
      itemCode: it.item_code,
      itemName: label,
      status: nextStatus,
      isImported: nextIsImported,
      notes,
      source,
    });

    if (
      it.is_imported !== nextIsImported ||
      it.imported_status !== nextStatus ||
      it.imported_notes !== notes
    ) {
      updates.push({ id: Number(it.id), isImported: nextIsImported, status: nextStatus, notes, source });
    }
  }

  let updatedDbCount = 0;
  if (opts.applyToDb !== false && updates.length > 0) {
    await withTransaction(async (tx) => {
      // Do not echo classification back through sheet-writeback trigger; Col X is synced directly per column.
      await tx.query("SELECT set_config('zolex.business_import', 'on', true)");
      for (const u of updates) {
        await tx.query(
          `UPDATE items
              SET is_imported = $2,
                  imported_status = $3,
                  imported_notes = $4,
                  imported_source = $5,
                  updated_at = now()
            WHERE id = $1`,
          [u.id, u.isImported, u.status, u.notes, u.source],
        );
        updatedDbCount += 1;
      }
    });
  }

  return {
    totalActiveChecked: activeChecked,
    yesCount,
    noCount,
    ambiguousCount,
    updatedDbCount,
    sampleYes: results.filter((r) => r.status === 'YES').slice(0, 15),
    sampleNo: results.filter((r) => r.status === 'NO').slice(0, 10),
    ambiguousItems: results.filter((r) => r.status === 'VERIFICATION_REQUIRED'),
  };
}

export interface SheetColXSyncResult {
  spreadsheetId: string;
  totalSheetRows: number;
  matchedRows: number;
  cellsUpdated: number;
  yesWritten: number;
  noWritten: number;
  verifyWritten: number;
  colWUntouched: boolean;
}

/**
 * Populates ONLY Column X (`Imported Items`) on `'Item Master'` tab in `GOOGLE_SHEET_ID`
 * without touching Column W (`Reorder Level`) or any other column/row.
 */
export async function syncImportedItemsColXToSheet(opts: {
  spreadsheetId?: string;
} = {}): Promise<SheetColXSyncResult> {
  const spreadsheetId = opts.spreadsheetId || env.GOOGLE_SHEET_ID || '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';
  const client = activeClient();
  const grid = await client.getRange(spreadsheetId, "'Item Master'!A1:Z");
  if (grid.length === 0) {
    throw new Error('Item Master sheet returned no header row.');
  }

  const headerRow = (grid[0] ?? []).map((h) => String(h ?? '').trim());
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const codeCol = headerRow.findIndex((h) => norm(h) === 'item code');
  const colX = headerRow.findIndex((h) => ['imported items', 'imported item', 'imported'].includes(norm(h)));
  if (codeCol < 0 || colX < 0) {
    throw new Error(`Required Item Master columns not found (codeCol=${codeCol}, colX=${colX}).`);
  }

  const dbItems = await query<{ item_code: string; is_imported: boolean; imported_status: ImportedStatus }>(
    `SELECT item_code, COALESCE(is_imported, FALSE) AS is_imported, COALESCE(imported_status, 'NO') AS imported_status
       FROM items WHERE deleted_at IS NULL`,
  );
  const statusByCode = new Map<string, string>();
  for (const it of dbItems) {
    const key = String(it.item_code || '').trim().toUpperCase();
    if (!key) continue;
    const sheetVal = it.imported_status === 'VERIFICATION_REQUIRED'
      ? 'VERIFY'
      : (it.is_imported || it.imported_status === 'YES' ? 'YES' : 'NO');
    statusByCode.set(key, sheetVal);
  }

  const colLetterX = colLetter(colX);
  const writes: Array<{ range: string; values: string[][] }> = [];
  let matchedRows = 0;
  let yesWritten = 0;
  let noWritten = 0;
  let verifyWritten = 0;
  const seenCodes = new Set<string>();

  for (let i = 1; i < grid.length; i++) {
    const row = grid[i] ?? [];
    const code = String(row[codeCol] ?? '').trim().toUpperCase();
    if (!code) continue;
    if (seenCodes.has(code)) continue;
    seenCodes.add(code);

    const desired = statusByCode.get(code);
    if (!desired) continue;
    matchedRows += 1;

    const current = String(row[colX] ?? '').trim().toUpperCase();
    if (current !== desired) {
      const sheetRowNum = i + 1;
      writes.push({
        range: `'Item Master'!${colLetterX}${sheetRowNum}`,
        values: [[desired]],
      });
      if (desired === 'YES') yesWritten += 1;
      else if (desired === 'NO') noWritten += 1;
      else verifyWritten += 1;
    }
  }

  if (writes.length > 0) {
    // Batch updates in chunks of 400 cell ranges
    for (let i = 0; i < writes.length; i += 400) {
      await client.batchUpdate(spreadsheetId, writes.slice(i, i + 400));
    }
  }

  return {
    spreadsheetId,
    totalSheetRows: Math.max(0, grid.length - 1),
    matchedRows,
    cellsUpdated: writes.length,
    yesWritten,
    noWritten,
    verifyWritten,
    colWUntouched: true,
  };
}
