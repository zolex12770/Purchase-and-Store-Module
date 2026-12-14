/**
 * Pure matching, parsing, priority-resolution & deduplication rules for Imported Items Tracker.
 *
 * Source Priority:
 *  1. Priority 1 (Primary): Purchase Source spreadsheets C1 & C2 (`Purchase FMS`, `GRN`, `P.O DATA`)
 *  2. Priority 2 (Fallback & Outward): Inventory sources (`inventory_transactions` synced from Trading,
 *     General, RM, FG, WIP sheets) + ERP DB live GRNs, Requisition/Direct Issues, Adjustments
 *
 * Strict rule: Never count the same physical inward transaction twice across Purchase and Inventory sources.
 * When both sources exist for the same reference with conflicting quantities, keep Purchase priority and
 * record an explicit SOURCE_DISCREPANCY exception for review.
 */

export const IMPORTED_MASTER_SPREADSHEET_ID = '1VuzbT5gJ1_X9OdXcecEp8EcFYMioYAjUHCYUVNPlnL0';
export const IMPORTED_DEST_SPREADSHEET_ID = '1mlj05CJr7OQXd--lem9_8OSr2-z7Ukxs8P3-sAo_s8k';
export const PURCHASE_SOURCE_1_SPREADSHEET_ID = '1wywTB51TFrgj4ROrdBxyIanXw0VwXH9sQR3Bgqu20pE';
export const PURCHASE_SOURCE_2_SPREADSHEET_ID = '1JwwwW0zdlEjyQBBq6DOxIMgxEQf8MzUxtjJhuz0tNl4';

export type Cell = string | number | boolean | null | undefined;
export type TxnType = 'INWARD' | 'OUTWARD' | 'ADJUSTMENT';

export interface ImportedMasterRow {
  itemCodeNorm: string;
  itemCode: string;
  itemName: string;
  category: string;
  grnType: string;
  uom: string;
  country: string;
  leadTime: string;
  sourceRowNumber: number;
  sourceLiveStock: number | null;
  sourceMinStock: number | null;
  sourceReorderLevel: number | null;
}

export interface TrackerTransactionInput {
  txnKey: string;
  itemCodeNorm: string;
  itemCode: string;
  itemName: string;
  uom: string;
  txnDate: string | null; // YYYY-MM-DD or null
  txnMonth: string; // YYYY-MM or 'UNKNOWN'
  txnType: TxnType;
  inwardQty: number;
  outwardQty: number;
  adjustmentQty: number;
  netMovement: number;
  poNo: string;
  grnNo: string;
  issueRef: string;
  supplierName: string;
  departmentPurpose: string;
  rate: number | null;
  purchaseValue: number | null;
  sourceSheet: string;
  sourceTab: string;
  sourceRecordRef: string;
  priorityTier: 1 | 2 | 3;
  dataQualityNote: string;
}

export interface TrackerExceptionInput {
  exceptionType:
    | 'MASTER_DUPLICATE'
    | 'UNMATCHED_IN_PURCHASE'
    | 'UNMATCHED_IN_INVENTORY'
    | 'MISSING_DATE_OR_QTY'
    | 'POTENTIAL_DUPLICATE'
    | 'ITEM_CODE_MISMATCH'
    | 'STOCK_RECON_ISSUE'
    | 'FALLBACK_INVENTORY_ONLY'
    | 'INCOMPLETE_HISTORY'
    | 'SOURCE_DISCREPANCY';
  severity: 'INFO' | 'WARNING' | 'HIGH';
  itemCode: string;
  itemName: string;
  sourceSheet: string;
  sourceTab: string;
  sourceRef: string;
  details: string;
}

export function normText(v: unknown): string {
  return String(v ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

export function normAlnum(v: unknown): string {
  return String(v ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
}

export function normDocNo(v: unknown): string {
  return String(v ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function strCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

export function parseNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const cleaned = String(v)
    .replace(/,/g, '')
    .replace(/[^\d.-]/g, '')
    .trim();
  if (!cleaned || cleaned === '-' || cleaned === '.') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function fmtYmd(y: number, m: number, d: number): string | null {
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseDateIso(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const ist = new Date(v.getTime() + 330 * 60_000);
    return ist.toISOString().slice(0, 10);
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 20000 && v < 80000) {
    const ms = Math.round((v - 25569) * 86400 * 1000);
    return new Date(ms).toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  if (!s) return null;
  // Numeric string serial
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 20000 && serial < 80000) {
      return new Date(Math.round((serial - 25569) * 86400 * 1000)).toISOString().slice(0, 10);
    }
  }
  // YYYY-MM-DD
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
  if (m) return fmtYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  // DD/MM/YYYY or DD-MM-YYYY
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/.exec(s);
  if (m) {
    const y = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return fmtYmd(y, Number(m[2]), Number(m[1]));
  }
  // DD-MMM-YYYY or DD-MMM-YY (e.g. 06-Apr-26, 3-Apr-2026)
  m = /^(\d{1,2})[-\s]+([A-Za-z]{3,9})[-\s,]+(\d{2,4})/.exec(s);
  if (m) {
    const mon = MONTHS[m[2]!.toLowerCase()];
    if (mon) {
      const y = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      return fmtYmd(y, mon, Number(m[1]));
    }
  }
  // MMM DD YYYY ... (e.g. Apr 15 2026 00:00)
  m = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/.exec(s);
  if (m) {
    const mon = MONTHS[m[1]!.toLowerCase()];
    if (mon) return fmtYmd(Number(m[3]), mon, Number(m[2]));
  }
  return null;
}

/**
 * Parses A: Imported Items Master (`1VuzbT5gJ1_X9OdXcecEp8EcFYMioYAjUHCYUVNPlnL0` -> `'Imported items'` `A4:AB`).
 */
export function parseImportedMasterRows(rows: Cell[][]): {
  items: ImportedMasterRow[];
  masterByCode: Map<string, ImportedMasterRow>;
  masterByName: Map<string, ImportedMasterRow>;
  masterByAlnumName: Map<string, ImportedMasterRow>;
  exceptions: TrackerExceptionInput[];
} {
  const items: ImportedMasterRow[] = [];
  const masterByCode = new Map<string, ImportedMasterRow>();
  const masterByName = new Map<string, ImportedMasterRow>();
  const masterByAlnumName = new Map<string, ImportedMasterRow>();
  const alnumCollisions = new Set<string>();
  const exceptions: TrackerExceptionInput[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i] ?? [];
    const code = strCell(r[1]);
    const name = strCell(r[2]);
    if (!code && !name) continue;
    const sheetRow = i + 4;
    if (!code) {
      exceptions.push({
        exceptionType: 'ITEM_CODE_MISMATCH',
        severity: 'HIGH',
        itemCode: '',
        itemName: name,
        sourceSheet: IMPORTED_MASTER_SPREADSHEET_ID,
        sourceTab: 'Imported items',
        sourceRef: `Row ${sheetRow}`,
        details: `Master sheet row ${sheetRow} ("${name}") has no Item Code and cannot be matched by code.`,
      });
      continue;
    }

    const codeNorm = normText(code);
    if (masterByCode.has(codeNorm)) {
      const first = masterByCode.get(codeNorm)!;
      exceptions.push({
        exceptionType: 'MASTER_DUPLICATE',
        severity: 'WARNING',
        itemCode: code,
        itemName: name,
        sourceSheet: IMPORTED_MASTER_SPREADSHEET_ID,
        sourceTab: 'Imported items',
        sourceRef: `Row ${sheetRow}`,
        details: `Duplicate item row in Imported Items master (already defined at row ${first.sourceRowNumber}); deduplicated for tracking.`,
      });
      continue;
    }

    const item: ImportedMasterRow = {
      itemCodeNorm: codeNorm,
      itemCode: code,
      itemName: name,
      category: strCell(r[3]),
      country: strCell(r[0]),
      leadTime: strCell(r[4]),
      sourceLiveStock: parseNum(r[5]),
      uom: strCell(r[6]),
      sourceMinStock: parseNum(r[9]),
      sourceReorderLevel: parseNum(r[10]),
      grnType: strCell(r[21]),
      sourceRowNumber: sheetRow,
    };
    items.push(item);
    masterByCode.set(codeNorm, item);

    const nameNorm = normText(name);
    if (nameNorm && !masterByName.has(nameNorm)) masterByName.set(nameNorm, item);
    const alnumKey = normAlnum(name);
    if (alnumKey) {
      if (masterByAlnumName.has(alnumKey)) {
        alnumCollisions.add(alnumKey);
      } else {
        masterByAlnumName.set(alnumKey, item);
      }
    }
  }

  for (const k of alnumCollisions) masterByAlnumName.delete(k);

  return { items, masterByCode, masterByName, masterByAlnumName, exceptions };
}

export interface MasterMatcher {
  items: ImportedMasterRow[];
  masterByCode: Map<string, ImportedMasterRow>;
  masterByName: Map<string, ImportedMasterRow>;
  masterByAlnumName: Map<string, ImportedMasterRow>;
  erpItemIdToMaster: Map<number, ImportedMasterRow>;
  match(codeRaw: unknown, nameRaw: unknown): {
    item: ImportedMasterRow | null;
    matchedBy: 'CODE' | 'NAME_EXACT' | 'NAME_NORMALIZED' | null;
    codeMismatch?: string;
  };
}

export function buildMasterMatcher(
  parsed: ReturnType<typeof parseImportedMasterRows>,
  erpItems: ReadonlyArray<{ id: number; item_code: string }>,
): MasterMatcher {
  const erpItemIdToMaster = new Map<number, ImportedMasterRow>();
  for (const e of erpItems) {
    const m = parsed.masterByCode.get(normText(e.item_code));
    if (m) erpItemIdToMaster.set(Number(e.id), m);
  }

  return {
    ...parsed,
    erpItemIdToMaster,
    match(codeRaw: unknown, nameRaw: unknown) {
      const codeNorm = normText(codeRaw);
      const nameNorm = normText(nameRaw);
      if (codeNorm) {
        const byCode = parsed.masterByCode.get(codeNorm);
        if (byCode) return { item: byCode, matchedBy: 'CODE' };
      }
      if (nameNorm) {
        const byName = parsed.masterByName.get(nameNorm);
        if (byName) {
          return {
            item: byName,
            matchedBy: 'NAME_EXACT',
            ...(codeNorm && codeNorm !== byName.itemCodeNorm
              ? { codeMismatch: `Source Item Code "${strCell(codeRaw)}" differs from Master "${byName.itemCode}"` }
              : {}),
          };
        }
        const byAlnum = parsed.masterByAlnumName.get(normAlnum(nameRaw));
        if (byAlnum) {
          return {
            item: byAlnum,
            matchedBy: 'NAME_NORMALIZED',
            ...(codeNorm && codeNorm !== byAlnum.itemCodeNorm
              ? { codeMismatch: `Source Item Code "${strCell(codeRaw)}" differs from Master "${byAlnum.itemCode}"` }
              : {}),
          };
        }
      }
      return { item: null, matchedBy: null };
    },
  };
}

/** Extracts GRN receipts from C2 `'Purchase FMS'` (rows starting at row 7, range `A7:AZ`). */
export function extractC2PurchaseFmsReceipts(
  rows: Cell[][],
  matcher: MasterMatcher,
): {
  txns: TrackerTransactionInput[];
  matchedCodes: Set<string>;
  exceptions: TrackerExceptionInput[];
} {
  const txns: TrackerTransactionInput[] = [];
  const matchedCodes = new Set<string>();
  const exceptions: TrackerExceptionInput[] = [];
  const seenRowKeys = new Set<string>();

  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i] ?? [];
    const sheetRow = i + 7;
    const hit = matcher.match(r[5], r[6]);
    if (!hit.item) continue;
    matchedCodes.add(hit.item.itemCodeNorm);

    if (hit.codeMismatch) {
      exceptions.push({
        exceptionType: 'ITEM_CODE_MISMATCH',
        severity: 'WARNING',
        itemCode: hit.item.itemCode,
        itemName: hit.item.itemName,
        sourceSheet: 'Purchase FMS (2026-2027)',
        sourceTab: 'Purchase FMS',
        sourceRef: `Row ${sheetRow}`,
        details: hit.codeMismatch,
      });
    }

    const grnNo = strCell(r[30]);
    const grnQty = parseNum(r[31]);
    const grnDate = parseDateIso(r[29]);
    const poNo = strCell(r[25]);
    const indentNo = strCell(r[3]);
    const poDate = parseDateIso(r[24]);
    const invDate = parseDateIso(r[33]);

    // Only count rows representing an actual GRN receipt (GRN Qty > 0 or explicit GRN No with Qty)
    if ((grnQty == null || grnQty <= 0) && !grnNo) continue;

    if (grnQty == null || grnQty <= 0) {
      exceptions.push({
        exceptionType: 'MISSING_DATE_OR_QTY',
        severity: 'WARNING',
        itemCode: hit.item.itemCode,
        itemName: hit.item.itemName,
        sourceSheet: 'Purchase FMS (2026-2027)',
        sourceTab: 'Purchase FMS',
        sourceRef: `Row ${sheetRow} (${grnNo || poNo || indentNo})`,
        details: `GRN reference "${grnNo}" found without positive GRN Qty; excluded from Inward totals.`,
      });
      continue;
    }

    const effDate = grnDate ?? invDate ?? null;
    const qualityNotes: string[] = [];
    if (!grnDate) {
      const msg = effDate
        ? `GRN Actual Date missing; used Invoice Date (${effDate}).`
        : 'GRN Actual Date missing.';
      qualityNotes.push(msg);
      exceptions.push({
        exceptionType: 'MISSING_DATE_OR_QTY',
        severity: 'WARNING',
        itemCode: hit.item.itemCode,
        itemName: hit.item.itemName,
        sourceSheet: 'Purchase FMS (2026-2027)',
        sourceTab: 'Purchase FMS',
        sourceRef: `Row ${sheetRow} (${grnNo || poNo || indentNo})`,
        details: msg,
      });
    }

    const txnMonth = effDate ? effDate.slice(0, 7) : 'UNKNOWN';
    const rate = parseNum(r[35]) ?? parseNum(r[18]);
    const totalAmt = parseNum(r[37]);
    const supplierName = strCell(r[17]);
    const dept = [strCell(r[22]), strCell(r[21])].filter(Boolean).join(' / ');
    const uom = strCell(r[7]) || hit.item.uom;

    // Dedup inside C2 Purchase FMS by (item, docNo, date, qty)
    const dedupSig = `${hit.item.itemCodeNorm}|${normDocNo(grnNo || poNo || indentNo)}|${effDate ?? 'ND'}|${grnQty.toFixed(4)}`;
    if (seenRowKeys.has(dedupSig)) {
      exceptions.push({
        exceptionType: 'POTENTIAL_DUPLICATE',
        severity: 'INFO',
        itemCode: hit.item.itemCode,
        itemName: hit.item.itemName,
        sourceSheet: 'Purchase FMS (2026-2027)',
        sourceTab: 'Purchase FMS',
        sourceRef: `Row ${sheetRow}`,
        details: `Duplicate row skipped within Purchase FMS (${grnNo || poNo}, qty ${grnQty}, date ${effDate ?? 'N/A'}).`,
      });
      continue;
    }
    seenRowKeys.add(dedupSig);

    txns.push({
      txnKey: `C2:FMS:${sheetRow}:${hit.item.itemCodeNorm}:${normDocNo(grnNo || poNo || indentNo)}`,
      itemCodeNorm: hit.item.itemCodeNorm,
      itemCode: hit.item.itemCode,
      itemName: hit.item.itemName,
      uom,
      txnDate: effDate ?? poDate,
      txnMonth: (effDate ?? poDate)?.slice(0, 7) ?? txnMonth,
      txnType: 'INWARD',
      inwardQty: grnQty,
      outwardQty: 0,
      adjustmentQty: 0,
      netMovement: grnQty,
      poNo,
      grnNo,
      issueRef: indentNo,
      supplierName,
      departmentPurpose: dept,
      rate,
      purchaseValue: totalAmt ?? (rate != null ? Number((rate * grnQty).toFixed(2)) : null),
      sourceSheet: 'Purchase FMS (2026-2027)',
      sourceTab: 'Purchase FMS',
      sourceRecordRef: `Row ${sheetRow}${strCell(r[2]) ? ` (Sr ${strCell(r[2])})` : ''}`,
      priorityTier: 1,
      dataQualityNote: qualityNotes.join(' '),
    });
  }

  return { txns, matchedCodes, exceptions };
}

/** Extracts GRN receipts from C1 `'GRN'` (`A2:AQ`) and `'P.O DATA'` (`A7:AX`). */
export function extractC1PurchaseReceipts(
  grnRows: Cell[][],
  poDataRows: Cell[][],
  matcher: MasterMatcher,
  alreadyCaptured: ReadonlyArray<TrackerTransactionInput>,
): {
  txns: TrackerTransactionInput[];
  matchedCodes: Set<string>;
  exceptions: TrackerExceptionInput[];
} {
  const txns: TrackerTransactionInput[] = [];
  const matchedCodes = new Set<string>();
  const exceptions: TrackerExceptionInput[] = [];

  const knownGrnKeys = new Set<string>();
  const knownDateQtyKeys = new Set<string>();
  for (const t of alreadyCaptured) {
    if (t.grnNo) knownGrnKeys.add(`${t.itemCodeNorm}|${normDocNo(t.grnNo)}`);
    if (t.txnDate) knownDateQtyKeys.add(`${t.itemCodeNorm}|${t.txnDate}|${t.inwardQty.toFixed(4)}`);
  }

  const pushReceipt = (p: {
    tab: string;
    sheetRow: number;
    item: ImportedMasterRow;
    grnNo: string;
    poNo: string;
    indentNo: string;
    grnDate: string | null;
    fallbackDate: string | null;
    qty: number | null;
    uom: string;
    supplierName: string;
    dept: string;
    rate: number | null;
    amount: number | null;
  }) => {
    matchedCodes.add(p.item.itemCodeNorm);
    if (p.qty == null || p.qty <= 0) {
      if (p.grnNo) {
        exceptions.push({
          exceptionType: 'MISSING_DATE_OR_QTY',
          severity: 'WARNING',
          itemCode: p.item.itemCode,
          itemName: p.item.itemName,
          sourceSheet: 'Purchase Master Sheet- FMS (2025-2026)',
          sourceTab: p.tab,
          sourceRef: `Row ${p.sheetRow} (${p.grnNo})`,
          details: `GRN "${p.grnNo}" has missing or non-positive received qty.`,
        });
      }
      return;
    }

    const effDate = p.grnDate ?? p.fallbackDate;
    if (!effDate) {
      exceptions.push({
        exceptionType: 'MISSING_DATE_OR_QTY',
        severity: 'WARNING',
        itemCode: p.item.itemCode,
        itemName: p.item.itemName,
        sourceSheet: 'Purchase Master Sheet- FMS (2025-2026)',
        sourceTab: p.tab,
        sourceRef: `Row ${p.sheetRow}`,
        details: `Receipt (${p.grnNo || p.poNo || 'no doc'}, qty ${p.qty}) has no parseable GRN/Invoice date.`,
      });
    }

    const grnKey = p.grnNo ? `${p.item.itemCodeNorm}|${normDocNo(p.grnNo)}` : '';
    const dqKey = effDate ? `${p.item.itemCodeNorm}|${effDate}|${p.qty.toFixed(4)}` : '';
    if ((grnKey && knownGrnKeys.has(grnKey)) || (dqKey && knownDateQtyKeys.has(dqKey))) {
      return; // Already captured in C2 Purchase FMS or C1 GRN
    }
    if (grnKey) knownGrnKeys.add(grnKey);
    if (dqKey) knownDateQtyKeys.add(dqKey);

    txns.push({
      txnKey: `C1:${p.tab}:${p.sheetRow}:${p.item.itemCodeNorm}:${normDocNo(p.grnNo || p.poNo || p.indentNo)}`,
      itemCodeNorm: p.item.itemCodeNorm,
      itemCode: p.item.itemCode,
      itemName: p.item.itemName,
      uom: p.uom || p.item.uom,
      txnDate: effDate,
      txnMonth: effDate ? effDate.slice(0, 7) : 'UNKNOWN',
      txnType: 'INWARD',
      inwardQty: p.qty,
      outwardQty: 0,
      adjustmentQty: 0,
      netMovement: p.qty,
      poNo: p.poNo,
      grnNo: p.grnNo,
      issueRef: p.indentNo,
      supplierName: p.supplierName,
      departmentPurpose: p.dept,
      rate: p.rate,
      purchaseValue: p.amount ?? (p.rate != null ? Number((p.rate * p.qty).toFixed(2)) : null),
      sourceSheet: 'Purchase Master Sheet- FMS (2025-2026)',
      sourceTab: p.tab,
      sourceRecordRef: `Row ${p.sheetRow}`,
      priorityTier: 1,
      dataQualityNote: p.grnDate ? '' : (effDate ? `GRN Date missing; used Invoice Date (${effDate}).` : 'Missing GRN Date.'),
    });
  };

  // 1) C1 'GRN' tab (A2:AQ)
  for (let i = 0; i < grnRows.length; i += 1) {
    const r = grnRows[i] ?? [];
    const hit = matcher.match('', r[5]);
    if (!hit.item) continue;
    pushReceipt({
      tab: 'GRN',
      sheetRow: i + 2,
      item: hit.item,
      grnNo: strCell(r[23]),
      poNo: strCell(r[21]),
      indentNo: strCell(r[2]),
      grnDate: parseDateIso(r[22]),
      fallbackDate: parseDateIso(r[25]),
      qty: parseNum(r[27]),
      uom: strCell(r[29]),
      supplierName: strCell(r[18]),
      dept: [strCell(r[42]), strCell(r[41])].filter(Boolean).join(' / '),
      rate: parseNum(r[30]),
      amount: parseNum(r[33]) ?? parseNum(r[31]),
    });
  }

  // 2) C1 'P.O DATA' tab (A7:AX) for any receipt not already in 'GRN'
  for (let i = 0; i < poDataRows.length; i += 1) {
    const r = poDataRows[i] ?? [];
    const hit = matcher.match('', r[7]);
    if (!hit.item) continue;
    const grnNo = strCell(r[37]) || strCell(r[0]);
    const qty = parseNum(r[38]);
    if (!grnNo && (qty == null || qty <= 0)) {
      matchedCodes.add(hit.item.itemCodeNorm);
      continue;
    }
    pushReceipt({
      tab: 'P.O DATA',
      sheetRow: i + 7,
      item: hit.item,
      grnNo,
      poNo: strCell(r[30]),
      indentNo: strCell(r[5]),
      grnDate: parseDateIso(r[36]),
      fallbackDate: parseDateIso(r[39]),
      qty,
      uom: strCell(r[32]),
      supplierName: strCell(r[23]),
      dept: [strCell(r[13]), strCell(r[12])].filter(Boolean).join(' / '),
      rate: parseNum(r[42]) ?? parseNum(r[24]),
      amount: parseNum(r[44]),
    });
  }

  return { txns, matchedCodes, exceptions };
}

export interface FallbackInventoryRow {
  id: number;
  category: string;
  item_code: string;
  txn_type: string;
  direction: string; // 'IN' | 'OUT'
  quantity: string | number;
  uom: string;
  rate: string | number | null;
  amount: string | number | null;
  reference_doc_type: string | null;
  reference_doc_no: string | null;
  from_location: string | null;
  to_location: string | null;
  department: string | null;
  source_spreadsheet_id: string | null;
  source_tab: string | null;
  source_row_index: number | null;
  txn_date: unknown;
  txn_no: string;
  notes: string | null;
}

export interface ErpStockLedgerRow {
  id: number;
  item_id: number;
  item_code: string;
  txn_type: string;
  reference_type: string;
  reference_no: string | null;
  inward_qty: string | number;
  outward_qty: string | number;
  txn_date: unknown;
  remarks: string | null;
  uom_code: string | null;
  supplier_name: string | null;
  po_no: string | null;
  department_name: string | null;
}

/**
 * Merges Inventory Fallback + Outward + Adjustment records strictly after C1/C2 Purchase records.
 * Deduplicates Inward against C1/C2 on GRN No / Reference No and flags quantity disagreements.
 */
export function mergeInventoryAndErpFallbacks(opts: {
  purchaseTxns: TrackerTransactionInput[];
  invTxns: FallbackInventoryRow[];
  erpLedgerRows: ErpStockLedgerRow[];
  stockAdjustmentRows: ReadonlyArray<{
    id: number;
    item_id: number;
    item_code: string;
    category: string;
    sheet_adjustment_qty: string | number | null;
    source_tab: string | null;
  }>;
  lossRows: ReadonlyArray<{
    id: number;
    entry_no: string;
    entry_date: unknown;
    item_id: number;
    item_code: string;
    quantity: string | number;
    reason: string | null;
  }>;
  matcher: MasterMatcher;
}): {
  fallbackTxns: TrackerTransactionInput[];
  matchedInInventory: Set<string>;
  usedInventoryFallback: Set<string>;
  exceptions: TrackerExceptionInput[];
} {
  const { purchaseTxns, invTxns, erpLedgerRows, stockAdjustmentRows, lossRows, matcher } = opts;
  const fallbackTxns: TrackerTransactionInput[] = [];
  const matchedInInventory = new Set<string>();
  const usedInventoryFallback = new Set<string>();
  const exceptions: TrackerExceptionInput[] = [];

  // Index existing Purchase (C1/C2) Inward by (itemCodeNorm, normDocNo(grnNo)) and fuzzy (itemCodeNorm, date, qty)
  const pByGrn = new Map<string, TrackerTransactionInput[]>();
  const pByPo = new Map<string, TrackerTransactionInput[]>();
  for (const t of purchaseTxns) {
    if (t.grnNo) {
      const k = `${t.itemCodeNorm}|${normDocNo(t.grnNo)}`;
      if (!pByGrn.has(k)) pByGrn.set(k, []);
      pByGrn.get(k)!.push(t);
    }
    if (t.poNo) {
      const k = `${t.itemCodeNorm}|${normDocNo(t.poNo)}`;
      if (!pByPo.has(k)) pByPo.set(k, []);
      pByPo.get(k)!.push(t);
    }
  }

  const seenInvOutwardKey = new Set<string>();
  const seenFallbackInwardGrn = new Set<string>();

  for (const row of invTxns) {
    const hit = matcher.match(row.item_code, null);
    if (!hit.item) continue;
    const item = hit.item;
    matchedInInventory.add(item.itemCodeNorm);

    const qty = parseNum(row.quantity);
    const dt = parseDateIso(row.txn_date);
    if (qty == null || qty <= 0) continue;

    const docNo = strCell(row.reference_doc_no) || strCell(row.txn_no);
    const sheetLabel = `Inventory Workbook (${row.category})`;
    const tabLabel = strCell(row.source_tab) || row.txn_type;
    const refLabel = row.source_row_index ? `Row ${row.source_row_index} (${docNo})` : docNo;

    if (row.direction === 'IN') {
      const grnKey = docNo ? `${item.itemCodeNorm}|${normDocNo(docNo)}` : '';
      const existingList = grnKey ? (pByGrn.get(grnKey) ?? []) : [];

      if (existingList.length > 0) {
        const sumPurchaseQty = existingList.reduce((s, e) => s + e.inwardQty, 0);
        if (Math.abs(sumPurchaseQty - qty) > 0.05) {
          exceptions.push({
            exceptionType: 'SOURCE_DISCREPANCY',
            severity: 'WARNING',
            itemCode: item.itemCode,
            itemName: item.itemName,
            sourceSheet: sheetLabel,
            sourceTab: tabLabel,
            sourceRef: refLabel,
            details: `Inward GRN "${docNo}" qty differs between Purchase Source (${sumPurchaseQty}) and ${sheetLabel} (${qty}). Kept Purchase Source priority.`,
          });
        }
        continue; // Do not duplicate C1/C2 Purchase receipt!
      }

      // Check fuzzy match against Purchase source by PO No + near date (+-3 days) + equal qty
      const fuzzyMatch = purchaseTxns.find(
        (p) =>
          p.itemCodeNorm === item.itemCodeNorm &&
          Math.abs(p.inwardQty - qty) <= 0.01 &&
          dt &&
          p.txnDate &&
          Math.abs(Date.parse(p.txnDate) - Date.parse(dt)) <= 3 * 86400_000,
      );
      if (fuzzyMatch) continue;

      if (grnKey) seenFallbackInwardGrn.add(grnKey);
      usedInventoryFallback.add(item.itemCodeNorm);
      exceptions.push({
        exceptionType: 'FALLBACK_INVENTORY_ONLY',
        severity: 'INFO',
        itemCode: item.itemCode,
        itemName: item.itemName,
        sourceSheet: sheetLabel,
        sourceTab: tabLabel,
        sourceRef: refLabel,
        details: `Inward receipt (${docNo || dt || 'undated'}, qty ${qty}) missing from C1/C2 Purchase sheets; filled from ${sheetLabel}.`,
      });

      const rate = parseNum(row.rate);
      const val = parseNum(row.amount);
      fallbackTxns.push({
        txnKey: `INV:IN:${row.id}`,
        itemCodeNorm: item.itemCodeNorm,
        itemCode: item.itemCode,
        itemName: item.itemName,
        uom: strCell(row.uom) || item.uom,
        txnDate: dt,
        txnMonth: dt ? dt.slice(0, 7) : 'UNKNOWN',
        txnType: 'INWARD',
        inwardQty: qty,
        outwardQty: 0,
        adjustmentQty: 0,
        netMovement: qty,
        poNo: '',
        grnNo: docNo,
        issueRef: '',
        supplierName: strCell(row.from_location),
        departmentPurpose: strCell(row.department) || strCell(row.to_location),
        rate,
        purchaseValue: val ?? (rate != null ? Number((rate * qty).toFixed(2)) : null),
        sourceSheet: sheetLabel,
        sourceTab: tabLabel,
        sourceRecordRef: refLabel,
        priorityTier: 2,
        dataQualityNote: 'Fallback from Inventory source (missing in C1/C2 Purchase sheets).',
      });
    } else if (row.direction === 'OUT') {
      const outKey = `${item.itemCodeNorm}|${normDocNo(docNo)}|${dt ?? 'ND'}|${qty.toFixed(4)}`;
      seenInvOutwardKey.add(outKey);
      const purpose = [strCell(row.department), strCell(row.to_location), strCell(row.notes)]
        .filter(Boolean)
        .join(' — ');
      fallbackTxns.push({
        txnKey: `INV:OUT:${row.id}`,
        itemCodeNorm: item.itemCodeNorm,
        itemCode: item.itemCode,
        itemName: item.itemName,
        uom: strCell(row.uom) || item.uom,
        txnDate: dt,
        txnMonth: dt ? dt.slice(0, 7) : 'UNKNOWN',
        txnType: 'OUTWARD',
        inwardQty: 0,
        outwardQty: qty,
        adjustmentQty: 0,
        netMovement: -qty,
        poNo: '',
        grnNo: '',
        issueRef: docNo,
        supplierName: '',
        departmentPurpose: purpose,
        rate: parseNum(row.rate),
        purchaseValue: null,
        sourceSheet: sheetLabel,
        sourceTab: tabLabel,
        sourceRecordRef: refLabel,
        priorityTier: 2,
        dataQualityNote: '',
      });
    }
  }

  // Merge live ERP stock_ledger (GRN_INWARD, REQUISITION_ISSUE, DIRECT_ISSUE, GRN_REVERSAL) that haven't appeared in sheets yet
  for (const sl of erpLedgerRows) {
    if (sl.txn_type === 'SHEET_SYNC') continue;
    const hit = matcher.match(sl.item_code, null);
    if (!hit.item) continue;
    const item = hit.item;
    matchedInInventory.add(item.itemCodeNorm);

    const inQ = parseNum(sl.inward_qty) ?? 0;
    const outQ = parseNum(sl.outward_qty) ?? 0;
    const dt = parseDateIso(sl.txn_date);
    const refNo = strCell(sl.reference_no);

    if (sl.txn_type === 'GRN_INWARD' && inQ > 0) {
      const k = refNo ? `${item.itemCodeNorm}|${normDocNo(refNo)}` : '';
      if (k && (pByGrn.has(k) || seenFallbackInwardGrn.has(k))) continue;
      if (k) seenFallbackInwardGrn.add(k);
      usedInventoryFallback.add(item.itemCodeNorm);
      fallbackTxns.push({
        txnKey: `ERP:SL:${sl.id}`,
        itemCodeNorm: item.itemCodeNorm,
        itemCode: item.itemCode,
        itemName: item.itemName,
        uom: strCell(sl.uom_code) || item.uom,
        txnDate: dt,
        txnMonth: dt ? dt.slice(0, 7) : 'UNKNOWN',
        txnType: 'INWARD',
        inwardQty: inQ,
        outwardQty: 0,
        adjustmentQty: 0,
        netMovement: inQ,
        poNo: strCell(sl.po_no),
        grnNo: refNo,
        issueRef: '',
        supplierName: strCell(sl.supplier_name),
        departmentPurpose: '',
        rate: null,
        purchaseValue: null,
        sourceSheet: 'ERP Live Store Ledger',
        sourceTab: 'GRN Inward',
        sourceRecordRef: refNo || `SL#${sl.id}`,
        priorityTier: 3,
        dataQualityNote: 'Live ERP GRN inward not yet synced to C2 Purchase FMS.',
      });
    } else if ((sl.txn_type === 'REQUISITION_ISSUE' || sl.txn_type === 'DIRECT_ISSUE') && outQ > 0) {
      const ok = `${item.itemCodeNorm}|${normDocNo(refNo)}|${dt ?? 'ND'}|${outQ.toFixed(4)}`;
      if (seenInvOutwardKey.has(ok)) continue;
      seenInvOutwardKey.add(ok);
      fallbackTxns.push({
        txnKey: `ERP:SL:${sl.id}`,
        itemCodeNorm: item.itemCodeNorm,
        itemCode: item.itemCode,
        itemName: item.itemName,
        uom: strCell(sl.uom_code) || item.uom,
        txnDate: dt,
        txnMonth: dt ? dt.slice(0, 7) : 'UNKNOWN',
        txnType: 'OUTWARD',
        inwardQty: 0,
        outwardQty: outQ,
        adjustmentQty: 0,
        netMovement: -outQ,
        poNo: '',
        grnNo: '',
        issueRef: refNo,
        supplierName: '',
        departmentPurpose: [strCell(sl.department_name), strCell(sl.remarks)].filter(Boolean).join(' — '),
        rate: null,
        purchaseValue: null,
        sourceSheet: 'ERP Live Store Ledger',
        sourceTab: sl.txn_type === 'REQUISITION_ISSUE' ? 'Requisition Issue' : 'Direct Issue',
        sourceRecordRef: refNo || `SL#${sl.id}`,
        priorityTier: 3,
        dataQualityNote: '',
      });
    } else if (sl.txn_type === 'GRN_REVERSAL' && (outQ > 0 || inQ > 0)) {
      const adj = inQ - outQ;
      fallbackTxns.push({
        txnKey: `ERP:ADJ:SL:${sl.id}`,
        itemCodeNorm: item.itemCodeNorm,
        itemCode: item.itemCode,
        itemName: item.itemName,
        uom: strCell(sl.uom_code) || item.uom,
        txnDate: dt,
        txnMonth: dt ? dt.slice(0, 7) : 'UNKNOWN',
        txnType: 'ADJUSTMENT',
        inwardQty: 0,
        outwardQty: 0,
        adjustmentQty: adj,
        netMovement: adj,
        poNo: '',
        grnNo: refNo,
        issueRef: '',
        supplierName: '',
        departmentPurpose: strCell(sl.remarks) || 'GRN Reversal',
        rate: null,
        purchaseValue: null,
        sourceSheet: 'ERP Live Store Ledger',
        sourceTab: 'GRN Reversal',
        sourceRecordRef: refNo || `SL#${sl.id}`,
        priorityTier: 3,
        dataQualityNote: 'GRN Reversal adjustment.',
      });
    }
  }

  // Sheet Stock Adjustments (Inventory Workbook Stock Adjustment tab -> Net adjustment per item)
  for (const sa of stockAdjustmentRows) {
    const qty = parseNum(sa.sheet_adjustment_qty);
    if (qty == null || Math.abs(qty) <= 0.0001) continue;
    const hit = matcher.match(sa.item_code, null);
    if (!hit.item) continue;
    matchedInInventory.add(hit.item.itemCodeNorm);
    fallbackTxns.push({
      txnKey: `INV:ADJ:${sa.id}`,
      itemCodeNorm: hit.item.itemCodeNorm,
      itemCode: hit.item.itemCode,
      itemName: hit.item.itemName,
      uom: hit.item.uom,
      txnDate: '2026-04-01', // FY sheet adjustment column is aggregated across FY26-27; noted explicitly
      txnMonth: '2026-04',
      txnType: 'ADJUSTMENT',
      inwardQty: 0,
      outwardQty: 0,
      adjustmentQty: qty,
      netMovement: qty,
      poNo: '',
      grnNo: '',
      issueRef: '',
      supplierName: '',
      departmentPurpose: `Inventory Stock Adjustment (${sa.category})`,
      rate: null,
      purchaseValue: null,
      sourceSheet: `Inventory Workbook (${sa.category})`,
      sourceTab: 'Stock Adjustment',
      sourceRecordRef: `Item#${sa.id}`,
      priorityTier: 2,
      dataQualityNote: 'Aggregated sheet Stock Adjustment column.',
    });
  }

  // Approved Loss & Destruction records -> separately classified ADJUSTMENT
  for (const ls of lossRows) {
    const qty = parseNum(ls.quantity);
    if (qty == null || qty <= 0) continue;
    const hit = matcher.match(ls.item_code, null);
    if (!hit.item) continue;
    const dt = parseDateIso(ls.entry_date);
    fallbackTxns.push({
      txnKey: `ERP:LOSS:${ls.id}`,
      itemCodeNorm: hit.item.itemCodeNorm,
      itemCode: hit.item.itemCode,
      itemName: hit.item.itemName,
      uom: hit.item.uom,
      txnDate: dt,
      txnMonth: dt ? dt.slice(0, 7) : 'UNKNOWN',
      txnType: 'ADJUSTMENT',
      inwardQty: 0,
      outwardQty: 0,
      adjustmentQty: -qty,
      netMovement: -qty,
      poNo: '',
      grnNo: '',
      issueRef: strCell(ls.entry_no),
      supplierName: '',
      departmentPurpose: `Loss & Destruction: ${strCell(ls.reason)}`,
      rate: null,
      purchaseValue: null,
      sourceSheet: 'ERP Store Module',
      sourceTab: 'Loss & Destruction',
      sourceRecordRef: strCell(ls.entry_no),
      priorityTier: 3,
      dataQualityNote: 'Approved loss/destruction stock write-off.',
    });
  }

  return { fallbackTxns, matchedInInventory, usedInventoryFallback, exceptions };
}
