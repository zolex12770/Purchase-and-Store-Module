/**
 * Pure reconciliation planner for ERP -> 'Job Work' tab in
 * "Final Supplier Sheet 26-27" (spreadsheetId 1i6EpG-XYGHDnAw3Vdg-tF3QQmL9iYvXAtGwspStxV5E).
 *
 * Strictly preserves existing manual rows, non-blank supplier names, Accounts columns
 * (Rate, GST, payment date, L.R No., etc.), and pre-filled sheet formulas (Bill Amt.,
 * Total, Credit Terms, Due Date, Month, Job work status, Week, Helper).
 *
 * Zero external I/O so it runs directly inside unit tests and dry-run previews.
 */
import { asText, colLetter, shiftFormula, sheetDate, updateRanges, type Cell, type CellUpdate } from '../po-data-writeback/plan.js';

export type { Cell, CellUpdate };
export { colLetter, updateRanges };

export interface ErpJobWorkRow {
  sourceModule: 'CONVERSION' | 'FMS' | 'GATE_PASS';
  recordId: number;
  receiptNo: string;
  gatePassRef: string;
  supplierName: string;
  invoiceDate: string;
  invoiceNo: string | null;
  material: string;
  qty: number;
  uom: string | null;
  groupName: string | null;
  departmentName: string | null;
  source: string;
}

export const JW_H = {
  supplier: 'Supplier Name',
  invoiceDate: 'Invoice Date',
  invoiceNo: 'Invoice',
  material: 'Material',
  qty: 'Qty',
  uom: 'UOM',
  rate: 'Rate',
  billAmt: 'Bill Amt.',
  gst: 'GST',
  total: 'Total',
  creditTerms: 'Credit Terms',
  dueDate: 'Due Date',
  group: 'Group',
  department: 'Department',
  gatePass: 'Returnable Gate pass',
} as const;

type JwHKey = keyof typeof JW_H;
const FORMULA_KEYS: JwHKey[] = ['billAmt', 'total', 'creditTerms', 'dueDate'];
const REGISTER_GAP = 50;

const norm = (v: Cell): string => String(v ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
const isBlank = (v: Cell): boolean => norm(v) === '';
const isFormula = (v: Cell): boolean => typeof v === 'string' && v.startsWith('=');

/**
 * Normalizes Job Work challan / gate pass numbers so historical manual formats match ERP:
 * 'JW-043/26-27' -> 'JW-43', 'JW-0043' -> 'JW-43', 'DC-0280' -> 'DC-280', 'NA'/'-' -> ''.
 */
export function normJwRef(v: Cell): string {
  const s = norm(v);
  if (!s || s === 'NA' || s === 'N/A' || s === '-') return '';
  const stripped = s.replace(/\/\d{2}-\d{2,4}$/, '').trim();
  const m = /^([A-Z]+)-0*(\d+)$/.exec(stripped);
  if (m) return `${m[1]}-${m[2]}`;
  return stripped.replace(/[^A-Z0-9-]/g, '');
}

export function normJwInv(v: Cell): string {
  const s = norm(v);
  if (!s || s === '0' || s === '-' || s === 'NA' || s === 'N/A') return '';
  return s.replace(/[^A-Z0-9]/g, '');
}

export function normSupplierKey(v: Cell): string {
  return norm(v)
    .replace(/\b(PVT|PRIVATE|LTD|LIMITED|CO|CORP|INC|LLP)\b/g, ' ')
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

function normMatKey(v: Cell): string {
  return norm(v).replace(/[^A-Z0-9]/g, '').slice(0, 18);
}

export interface JobWorkPlan {
  headerProblems: string[];
  lastRow: number;
  appendAt: number;
  matched: number;
  updates: CellUpdate[];
  appendUpdates: CellUpdate[];
  appendedCount: number;
  appendedKeys: string[];
  sheetOnly: number;
}

export function planJobWorkTab(values: Cell[][], formulas: Cell[][], erp: ErpJobWorkRow[], tabName = 'Job Work'): JobWorkPlan {
  const header = (values[0] ?? []).map((h) => String(h ?? '').replace(/\s+/g, ' ').trim().toLowerCase());
  const col = {} as Record<JwHKey, number>;
  const headerProblems: string[] = [];
  for (const [k, name] of Object.entries(JW_H) as Array<[JwHKey, string]>) {
    const idx = header.indexOf(name.toLowerCase());
    if (idx < 0) headerProblems.push(`Header "${name}" not found in '${tabName}' row 1.`);
    col[k] = idx;
  }
  if (headerProblems.length) {
    return { headerProblems, lastRow: 1, appendAt: 2, matched: 0, updates: [], appendUpdates: [], appendedCount: 0, appendedKeys: [], sheetOnly: 0 };
  }

  const dataKeys: JwHKey[] = ['supplier', 'invoiceDate', 'invoiceNo', 'material', 'qty', 'uom', 'rate', 'group', 'department', 'gatePass'];
  const dataCols = dataKeys.map((k) => col[k]).filter((c) => c >= 0);

  const cell = (r: number, c: number): Cell => (values[r - 1] ?? [])[c];
  const fcell = (r: number, c: number): Cell => (formulas[r - 1] ?? [])[c];
  const filled = (r: number) => dataCols.some((c) => {
    const v = cell(r, c);
    return !isBlank(v) && !isFormula(fcell(r, c) ?? v);
  });

  let lastRow = 1;
  let gap = 0;
  for (let r = 2; r <= values.length; r += 1) {
    if (filled(r)) {
      if (gap >= REGISTER_GAP) break;
      lastRow = r;
      gap = 0;
    } else {
      gap += 1;
    }
  }

  const byRefInv = new Map<string, number[]>();
  const byInvSup = new Map<string, number[]>();
  const byRefSup = new Map<string, number[]>();

  for (let r = 2; r <= lastRow; r += 1) {
    if (!filled(r)) continue;
    const ref = normJwRef(cell(r, col.gatePass));
    const inv = normJwInv(cell(r, col.invoiceNo));
    const sup = normSupplierKey(cell(r, col.supplier));
    if (ref && inv) {
      const k = `${ref}|${inv}`;
      (byRefInv.get(k) ?? byRefInv.set(k, []).get(k)!).push(r);
    }
    if (inv && sup) {
      const k = `${inv}|${sup}`;
      (byInvSup.get(k) ?? byInvSup.set(k, []).get(k)!).push(r);
    }
    if (ref && sup) {
      const k = `${ref}|${sup}`;
      (byRefSup.get(k) ?? byRefSup.set(k, []).get(k)!).push(r);
    }
  }

  const usedRows = new Set<number>();
  const updates: CellUpdate[] = [];
  const unmatched: ErpJobWorkRow[] = [];
  let matched = 0;

  const scoreCandidate = (r: number, e: ErpJobWorkRow): number => {
    let score = 0;
    const sMat = normMatKey(cell(r, col.material));
    const eMat = normMatKey(e.material);
    if (sMat && eMat && (sMat.includes(eMat.slice(0, 8)) || eMat.includes(sMat.slice(0, 8)))) score += 4;
    const sQty = Number(cell(r, col.qty));
    if (Number.isFinite(sQty) && Math.abs(sQty - e.qty) < 1e-4) score += 2;
    const sSup = normSupplierKey(cell(r, col.supplier));
    const eSup = normSupplierKey(e.supplierName);
    if (sSup && eSup && sSup === eSup) score += 2;
    return score;
  };

  for (const e of erp) {
    const ref = normJwRef(e.gatePassRef);
    const inv = normJwInv(e.invoiceNo ?? '');
    const sup = normSupplierKey(e.supplierName);

    const pools: number[][] = [];
    if (ref && inv) pools.push(byRefInv.get(`${ref}|${inv}`) ?? []);
    if (inv && sup) pools.push(byInvSup.get(`${inv}|${sup}`) ?? []);
    if (!inv && ref && sup) pools.push(byRefSup.get(`${ref}|${sup}`) ?? []);

    let chosen: number | undefined;
    for (const cands of pools) {
      let best = -1;
      for (const r of cands) {
        if (usedRows.has(r)) continue;
        const sc = scoreCandidate(r, e);
        if (sc > best) { best = sc; chosen = r; }
      }
      if (chosen !== undefined) break;
    }

    if (chosen === undefined) {
      unmatched.push(e);
      continue;
    }

    usedRows.add(chosen);
    matched += 1;

    // Auto-fill Final Supplier on an existing row ONLY if Supplier Name is blank and not a formula.
    if (isBlank(cell(chosen, col.supplier)) && !isFormula(fcell(chosen, col.supplier)) && e.supplierName.trim()) {
      updates.push({ row: chosen, col: col.supplier, value: e.supplierName.trim(), header: JW_H.supplier });
    }
  }

  // Template formulas above appendAt for rows extending past pre-filled formula range
  const template = new Map<JwHKey, { row: number; formula: string }>();
  for (const k of FORMULA_KEYS) {
    for (let r = lastRow; r >= 2; r -= 1) {
      const f = fcell(r, col[k]);
      if (isFormula(f)) { template.set(k, { row: r, formula: String(f) }); break; }
    }
  }

  const appendAt = lastRow + 1;
  const appendUpdates: CellUpdate[] = [];
  const appendedKeys: string[] = [];

  unmatched.forEach((e, i) => {
    const r = appendAt + i;
    const putCell = (k: JwHKey, v: Cell) => {
      const c = col[k];
      if (c < 0 || v === null || v === undefined || v === '') return;
      if (isFormula(fcell(r, c))) return; // Never overwrite pre-filled sheet formulas
      appendUpdates.push({ row: r, col: c, value: v, header: JW_H[k] });
    };

    putCell('supplier', e.supplierName.trim());
    putCell('invoiceDate', sheetDate(e.invoiceDate) ?? '');
    putCell('invoiceNo', asText(e.invoiceNo) ?? '');
    putCell('material', e.material.trim());
    putCell('qty', e.qty);
    putCell('uom', (e.uom ?? '').trim().toUpperCase() || 'NOS');
    if (e.groupName?.trim()) putCell('group', e.groupName.trim().toUpperCase());
    if (e.departmentName?.trim()) putCell('department', e.departmentName.trim().toUpperCase());
    if (e.gatePassRef.trim()) putCell('gatePass', asText(e.gatePassRef.trim()) ?? '');

    for (const k of FORMULA_KEYS) {
      const c = col[k];
      if (c >= 0 && !isFormula(fcell(r, c)) && isBlank(cell(r, c))) {
        const t = template.get(k);
        if (t) putCell(k, shiftFormula(t.formula, t.row, r));
      }
    }
    appendedKeys.push(`${e.sourceModule}:${e.recordId}|${normJwRef(e.gatePassRef)}|${normJwInv(e.invoiceNo ?? '')}`);
  });

  const sheetOnly = Math.max(0, lastRow - 1 - matched);

  return {
    headerProblems,
    lastRow,
    appendAt,
    matched,
    updates,
    appendUpdates,
    appendedCount: unmatched.length,
    appendedKeys,
    sheetOnly,
  };
}
