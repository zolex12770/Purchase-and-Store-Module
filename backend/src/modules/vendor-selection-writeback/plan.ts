/**
 * Pure sheet layout & diff planner for Google Sheets tab:
 *   "Item-Wise Vendor Selection Register"
 *
 * Key guarantees:
 *  - Keys strictly on `ERP Reference ID` (never merges different requests with the same item code).
 *  - Supports Vendor 1..5 by default and dynamically extends to Vendor 6..N when any record has >5 vendors,
 *    shifting trailing columns cleanly without losing existing data.
 *  - Assigns deterministic sequential `Sr. No.` and never leaves duplicates on retry.
 *  - Writes plain text/numbers only (never formulas, never fabricated vendor slots).
 */

export const VENDOR_SELECTION_TAB = 'Item-Wise Vendor Selection Register';
export const DEFAULT_VENDOR_SLOTS = 5;

export type SheetCell = string | number | boolean;

export interface VendorEntry {
  supplierId: number;
  supplierName: string;
  role?: string;
  selectedAt?: string | null;
  selectedBy?: string | null;
}

export interface RegisterSyncRow {
  id: number;
  erpRefId: string;
  selectionDate: string;
  itemCode: string;
  itemName: string;
  itemSpecification: string;
  uomCode: string;
  requestRef: string;
  vendors: VendorEntry[];
  selectedByName: string;
  selectionStatus: string;
  lastUpdatedLabel: string;
}

export interface PlannedSheetWrite {
  range: string;
  values: string[][];
}

export interface PlannedRowAssignment {
  id: number;
  erpRefId: string;
  sheetRow: number;
  srNo: number;
}

export interface VendorSelectionPlan {
  vendorSlots: number;
  headers: string[];
  writes: PlannedSheetWrite[];
  rowAssignments: PlannedRowAssignment[];
  highestTargetRow: number;
  duplicateRefsInSheet: string[];
}

export function a1Tab(tab: string): string {
  return `'${tab.replace(/'/g, "''")}'`;
}

/** 1-based column index -> A1 letters (1->A, 26->Z, 27->AA). */
export function colLetters(col1Based: number): string {
  let n = col1Based;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

export function buildRegisterHeaders(vendorSlots: number): string[] {
  const slots = Math.max(DEFAULT_VENDOR_SLOTS, vendorSlots);
  const vendorCols: string[] = [];
  for (let i = 1; i <= slots; i += 1) vendorCols.push(`Vendor ${i}`);
  return [
    'Sr. No.',
    'Selection Date',
    'Item Code',
    'Item Name',
    'Item Specification',
    'UOM',
    'Request / Indent No.',
    ...vendorCols,
    'Selected By',
    'Selection Status',
    'ERP Reference ID',
    'Last Updated',
  ];
}

function cellStr(v: SheetCell | undefined): string {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

export function inspectSheetLayout(rows: SheetCell[][]): {
  hasHeader: boolean;
  existingHeaders: string[];
  existingVendorSlots: number;
  refColIdx: number;
  srColIdx: number;
  maxSrNo: number;
  lastNonEmptyRow: number;
  byRef: Map<string, { sheetRow: number; srNo: number; values: string[] }>;
  duplicateRefs: string[];
} {
  if (rows.length === 0 || (rows[0]?.length ?? 0) === 0) {
    return {
      hasHeader: false,
      existingHeaders: [],
      existingVendorSlots: DEFAULT_VENDOR_SLOTS,
      refColIdx: 14,
      srColIdx: 0,
      maxSrNo: 0,
      lastNonEmptyRow: 0,
      byRef: new Map(),
      duplicateRefs: [],
    };
  }

  const headerRow = rows[0]!.map((c) => cellStr(c));
  const refColIdx = headerRow.findIndex((h) => h.toLowerCase() === 'erp reference id');
  const srColIdx = headerRow.findIndex((h) => h.toLowerCase() === 'sr. no.');
  let maxVendorSlotInHeader = DEFAULT_VENDOR_SLOTS;
  for (const h of headerRow) {
    const m = /^vendor\s+(\d+)$/i.exec(h);
    if (m) maxVendorSlotInHeader = Math.max(maxVendorSlotInHeader, Number(m[1]));
  }

  const effectiveRefCol = refColIdx >= 0 ? refColIdx : 14;
  const effectiveSrCol = srColIdx >= 0 ? srColIdx : 0;

  let maxSrNo = 0;
  let lastNonEmptyRow = 1;
  const byRef = new Map<string, { sheetRow: number; srNo: number; values: string[] }>();
  const duplicateRefs: string[] = [];

  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r] ?? [];
    const hasAny = row.some((c) => cellStr(c) !== '');
    if (!hasAny) continue;
    const sheetRow = r + 1;
    lastNonEmptyRow = sheetRow;
    const rawSr = Number(cellStr(row[effectiveSrCol]));
    const srNo = Number.isFinite(rawSr) && rawSr > 0 ? Math.floor(rawSr) : 0;
    if (srNo > maxSrNo) maxSrNo = srNo;
    const refId = cellStr(row[effectiveRefCol]);
    if (!refId) continue;
    if (byRef.has(refId)) {
      duplicateRefs.push(refId);
      continue;
    }
    byRef.set(refId, {
      sheetRow,
      srNo,
      values: row.map((c) => (c === undefined || c === null ? '' : String(c))),
    });
  }

  return {
    hasHeader: headerRow.some((h) => h !== ''),
    existingHeaders: headerRow,
    existingVendorSlots: maxVendorSlotInHeader,
    refColIdx: effectiveRefCol,
    srColIdx: effectiveSrCol,
    maxSrNo,
    lastNonEmptyRow,
    byRef,
    duplicateRefs,
  };
}

function formatRowValues(
  row: RegisterSyncRow,
  srNo: number,
  vendorSlots: number,
): string[] {
  const vendorCols: string[] = [];
  for (let i = 0; i < vendorSlots; i += 1) {
    vendorCols.push(row.vendors[i]?.supplierName?.trim() ?? '');
  }
  return [
    String(srNo),
    row.selectionDate,
    row.itemCode,
    row.itemName,
    row.itemSpecification,
    row.uomCode,
    row.requestRef,
    ...vendorCols,
    row.selectedByName,
    row.selectionStatus,
    row.erpRefId,
    row.lastUpdatedLabel,
  ];
}

function rowsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length < b.length) return false;
  for (let i = 0; i < b.length; i += 1) {
    if ((a[i] ?? '').trim() !== (b[i] ?? '').trim()) return false;
  }
  return true;
}

/**
 * Plans minimal idempotent Google Sheets updates for `targetRows`.
 * If `vendorSlots` expands beyond what the existing sheet header had, shifts trailing
 * columns for already-existing sheet rows using `allKnownRows` (if provided) or existing cell values
 * so no sheet row loses alignment.
 */
export function planVendorSelectionSync(
  sheetRows: SheetCell[][],
  targetRows: RegisterSyncRow[],
  allKnownRowsByRef?: Map<string, RegisterSyncRow>,
): VendorSelectionPlan {
  const layout = inspectSheetLayout(sheetRows);
  const maxRowVendors = targetRows.reduce((m, r) => Math.max(m, r.vendors.length), 0);
  const maxAllVendors = allKnownRowsByRef
    ? Array.from(allKnownRowsByRef.values()).reduce((m, r) => Math.max(m, r.vendors.length), 0)
    : 0;
  const vendorSlots = Math.max(DEFAULT_VENDOR_SLOTS, layout.existingVendorSlots, maxRowVendors, maxAllVendors);
  const headers = buildRegisterHeaders(vendorSlots);
  const lastCol = colLetters(headers.length);
  const tabRef = a1Tab(VENDOR_SELECTION_TAB);

  const writes: PlannedSheetWrite[] = [];
  const headerChanged =
    !layout.hasHeader ||
    layout.existingHeaders.length !== headers.length ||
    headers.some((h, i) => (layout.existingHeaders[i] ?? '') !== h);

  if (headerChanged) {
    writes.push({ range: `${tabRef}!A1:${lastCol}1`, values: [headers] });
  }

  // If the vendor slot count expanded relative to the previous sheet header, shift trailing columns
  // on any already-written rows whose records weren't already in `targetRows`.
  const targetRefSet = new Set(targetRows.map((r) => r.erpRefId));
  if (layout.hasHeader && vendorSlots > layout.existingVendorSlots) {
    const oldTailStart = 7 + layout.existingVendorSlots; // 'Selected By' column index previously
    for (const [refId, existing] of layout.byRef.entries()) {
      if (targetRefSet.has(refId)) continue;
      const known = allKnownRowsByRef?.get(refId);
      let migrated: string[];
      if (known) {
        const srNo = existing.srNo > 0 ? existing.srNo : 1;
        migrated = formatRowValues(known, srNo, vendorSlots);
      } else {
        const head = existing.values.slice(0, 7);
        while (head.length < 7) head.push('');
        const vendors = existing.values.slice(7, oldTailStart);
        while (vendors.length < vendorSlots) vendors.push('');
        const tail = existing.values.slice(oldTailStart, oldTailStart + 4);
        while (tail.length < 4) tail.push('');
        migrated = [...head, ...vendors.slice(0, vendorSlots), ...tail];
      }
      writes.push({
        range: `${tabRef}!A${existing.sheetRow}:${lastCol}${existing.sheetRow}`,
        values: [migrated],
      });
    }
  }

  let nextSrNo = layout.maxSrNo;
  let nextAppendRow = Math.max(2, layout.lastNonEmptyRow + 1);
  let highestTargetRow = Math.max(1, layout.lastNonEmptyRow);
  const rowAssignments: PlannedRowAssignment[] = [];

  for (const item of targetRows) {
    const existing = layout.byRef.get(item.erpRefId);
    if (existing) {
      const srNo = existing.srNo > 0 ? existing.srNo : ++nextSrNo;
      const formatted = formatRowValues(item, srNo, vendorSlots);
      const changed = headerChanged || !rowsEqual(existing.values, formatted);
      if (changed) {
        writes.push({
          range: `${tabRef}!A${existing.sheetRow}:${lastCol}${existing.sheetRow}`,
          values: [formatted],
        });
      }
      rowAssignments.push({ id: item.id, erpRefId: item.erpRefId, sheetRow: existing.sheetRow, srNo });
      if (existing.sheetRow > highestTargetRow) highestTargetRow = existing.sheetRow;
    } else {
      const srNo = ++nextSrNo;
      const sheetRow = nextAppendRow++;
      const formatted = formatRowValues(item, srNo, vendorSlots);
      writes.push({
        range: `${tabRef}!A${sheetRow}:${lastCol}${sheetRow}`,
        values: [formatted],
      });
      // Remember inside byRef just in case two entries in `targetRows` share erpRefId unexpectedly.
      layout.byRef.set(item.erpRefId, { sheetRow, srNo, values: formatted });
      rowAssignments.push({ id: item.id, erpRefId: item.erpRefId, sheetRow, srNo });
      if (sheetRow > highestTargetRow) highestTargetRow = sheetRow;
    }
  }

  return {
    vendorSlots,
    headers,
    writes,
    rowAssignments,
    highestTargetRow,
    duplicateRefsInSheet: layout.duplicateRefs,
  };
}
