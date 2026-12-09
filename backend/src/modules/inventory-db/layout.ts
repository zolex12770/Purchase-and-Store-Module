/**
 * What the Inventory Database spreadsheet holds, tab by tab, column by column — pure.
 *
 * Twenty-one tabs reproduce the data tabs of the five inventory workbooks: the same tab
 * names, header rows (the SOP rows included, so every column keeps its letter and data
 * starts on the same row), column order, widths, frozen panes, header formatting, number
 * formats and dropdowns (captured read-only from the workbooks into
 * assets/inventory-db-templates.json). The only rename:
 * each workbook has a 'Stock Adjustment' tab and one spreadsheet cannot hold five, so they
 * are '<Category> Stock Adjustment', named as the stock tabs already name their category.
 *
 * Four more tabs hold what only the ERP knows — MLN-wise stock, the ERP stock ledger (GRN
 * inward, requisition and direct issues with the MLN they took, adjustments, sheet
 * alignment), a per-item reconciliation of the stock figures, and the export's own status.
 *
 * Every cell is the ERP's own figure. A column the ERP does not hold (an Item Master
 * lookup the sync never imports, an IMPORTRANGE from another spreadsheet, a typed status)
 * is left empty: nothing is invented. Each data row carries its ERP key in one hidden
 * column after the table, so a read-back can prove which record sits on which row.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InventoryCategory } from '../../domain/inventory.js';
import { financialYearMonths } from '../inventory/sheet-model.js';
import {
  type Cell, type MovementNotes, colIndex, dateSerial, num, str, times, weekOfMonthByDay, weekOfMonthMonday,
} from './format.js';

/* ── Templates (captured format of the source tabs) ─────────────────────────── */

export interface TemplateCell { s?: string; n?: number; b?: boolean; f?: string; x?: number }
export interface TabTemplate {
  key: string;
  category: InventoryCategory;
  title: string;
  source: { spreadsheetId: string; title: string; gid: number; capturedAt: string };
  headerRows: number;
  width: number;
  frozenRows: number;
  frozenCols: number;
  tabColor: Record<string, unknown> | null;
  filter: { startRow: number; startCol: number; endCol: number } | null;
  /** Column widths in pixels; negative = hidden in the source. */
  widths: number[];
  heights: number[];
  /** Header block, row by row (0 = an empty cell). */
  cells: (TemplateCell | 0)[][];
  /** [startRow, endRow, startCol, endCol), zero-based. */
  merges: [number, number, number, number][];
  /** Index into `formats` of each data column's cell format, or null. */
  dataFormats: (number | null)[];
  validations: { col: number; type: string; values: string[]; strict: boolean; ui: boolean; note?: string }[];
}
export interface TemplateFile { capturedFrom: string; formats: Record<string, unknown>[]; templates: Record<string, TabTemplate> }

let templateFile: TemplateFile | null = null;

/** assets/inventory-db-templates.json — resolves from src/ (tests) and dist/ (build) alike. */
export function templates(): TemplateFile {
  if (templateFile) return templateFile;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = path.join(here, '..', '..', 'assets', 'inventory-db-templates.json');
  templateFile = JSON.parse(fs.readFileSync(file, 'utf8')) as TemplateFile;
  return templateFile;
}

/* ── ERP records the rows are built from ─────────────────────────────────────── */

export interface MonthFigures { inQty: number; inKg: number; inAmt: number; outQty: number; outKg: number; outAmt: number }

export interface StockRecord {
  key: string;
  code: string;
  description: string;
  mainGroup: string;
  uom: string;
  rack: string;
  rate: number;
  weight1000: number;
  opening: number;
  openingWeight: number;
  live: number;
  liveWeight: number | null;
  /** Σ of the category's posted adjustment rows (signed). */
  adjustment: number;
  /** The Purchase item master code this inventory item is linked to, '' when none. */
  purchaseCode: string;
  months: Record<string, MonthFigures>;
}

export interface MovementRecord {
  key: string;
  origin: 'SHEET' | 'ERP';
  txnType: string;
  direction: 'IN' | 'OUT' | 'ADJUST';
  code: string;
  qty: number;
  /** Adjustment rows: + for an increase, − for a decrease. Others: = qty. */
  signedQty: number;
  weight: number | null;
  uom: string;
  rate: number;
  amount: number;
  refNo: string;
  fromLoc: string;
  toLoc: string;
  dept: string;
  date: string;
  month: string;
  notes: MovementNotes;
  /** From the category's inventory item. */
  itemDescription: string;
  mainGroup: string;
  rack: string;
  weight1000: number;
}

export interface MlnRecord {
  key: string;
  mlnNo: string;
  grnNo: string;
  grnDate: string;
  grnStatus: string;
  qcStatus: string;
  supplier: string;
  itemCode: string;
  itemName: string;
  category: string;
  uom: string;
  receivedQty: number;
  acceptedQty: number | null;
  rejectedQty: number | null;
  mlnQty: number;
  issuedQty: number;
  availableQty: number;
  location: string;
  batchNo: string;
  poNo: string;
  invoiceNo: string;
}

export interface LedgerRecord {
  key: string;
  date: string;
  txnType: string;
  referenceType: string;
  referenceNo: string;
  mlnNo: string;
  itemCode: string;
  itemName: string;
  category: string;
  uom: string;
  inwardQty: number;
  outwardQty: number;
  balanceQty: number;
  location: string;
  batchNo: string;
  supplier: string;
  remarks: string;
  enteredAt: string;
}

export interface ReconRecord {
  key: string;
  itemCode: string;
  itemName: string;
  category: string;
  uom: string;
  sheetStock: number | null;
  sheetCategories: string;
  erpStock: number;
  ledgerBalance: number;
  mlnAvailable: number;
  status: string;
  /** A workbook anomaly (not an item comparison): only the item, category and status are shown. */
  anomaly?: boolean;
}

/* ── Tab registry ────────────────────────────────────────────────────────────── */

export type TabKind = 'STOCK' | 'MOVEMENT' | 'ADJUSTMENT' | 'MLN' | 'LEDGER' | 'RECON' | 'STATUS';

export interface TabSpec {
  key: string;
  title: string;
  kind: TabKind;
  category?: InventoryCategory;
  /** The source workbook tab whose movements this tab holds (inventory_transactions.source_tab). */
  sourceTab?: string;
  /** Rows above the data (the header block). */
  headerRows: number;
  /** Table columns (A …); the hidden ERP key column is the next one. */
  width: number;
  /** A serial-number column numbered by position (written apart from the row content), or undefined. */
  srNoCol?: number;
  /** ERP txn_type values (origin ERP) that belong on this tab, besides its own source rows. */
  erpTxnTypes?: string[];
  /** ERP-origin rows of this direction that name no tab of their own land here. */
  erpDirection?: 'IN' | 'OUT' | 'ADJUST';
  /** Columns holding dates (written as serial days under a date format). */
  dateCols?: string[];
}

/** The hidden column after each table that carries the ERP key of its row. */
export const KEY_HEADER = 'ERP Ref';

type TabExtra = Omit<Partial<TabSpec>, 'width' | 'headerRows'> & { headerRows: number; width: string };
const T = (key: string, title: string, kind: TabKind, extra: TabExtra): TabSpec => ({
  ...extra, key, title, kind, width: colIndex(extra.width) + 1,
});

export const TABS: TabSpec[] = [
  T('RM.STOCK', 'RM Stock Live', 'STOCK', { category: 'RM', headerRows: 9, width: 'BR', srNoCol: 0 }),
  T('RM.GRN', 'GRN Inward', 'MOVEMENT', { category: 'RM', sourceTab: 'GRN Inward', headerRows: 7, width: 'W', srNoCol: 1, erpTxnTypes: ['GRN_INWARD'], erpDirection: 'IN', dateCols: ['F'] }),
  T('RM.OUT', 'RM Outward', 'MOVEMENT', { category: 'RM', sourceTab: 'RM Outward', headerRows: 7, width: 'Q', erpTxnTypes: ['RM_OUTWARD'], erpDirection: 'OUT', dateCols: ['E'] }),
  T('RM.PROD', 'Production Inward', 'MOVEMENT', { category: 'RM', sourceTab: 'Production Inward', headerRows: 7, width: 'P', srNoCol: 1, erpTxnTypes: ['PRODUCTION_INWARD'], dateCols: ['E'] }),
  T('RM.ADJ', 'RM Stock Adjustment', 'ADJUSTMENT', { category: 'RM', sourceTab: 'Stock Adjustment', headerRows: 1, width: 'K', srNoCol: 0, erpDirection: 'ADJUST', dateCols: ['B'] }),
  T('FG.STOCK', 'FG  Stock Live', 'STOCK', { category: 'FG', headerRows: 11, width: 'BH', srNoCol: 0 }),
  T('FG.IN', 'Inward FG ', 'MOVEMENT', { category: 'FG', sourceTab: 'Inward FG ', headerRows: 6, width: 'X', erpTxnTypes: ['PACKING_INWARD'], erpDirection: 'IN', dateCols: ['C'] }),
  T('FG.OUT', 'Outward FG', 'MOVEMENT', { category: 'FG', sourceTab: 'Outward FG', headerRows: 6, width: 'Q', erpTxnTypes: ['DISPATCH_OUTWARD'], erpDirection: 'OUT', dateCols: ['C'] }),
  T('FG.ADJ', 'FG Stock Adjustment', 'ADJUSTMENT', { category: 'FG', sourceTab: 'Stock Adjustment', headerRows: 1, width: 'K', srNoCol: 0, erpDirection: 'ADJUST', dateCols: ['B'] }),
  T('TRADING.STOCK', 'Trading Live Stock', 'STOCK', { category: 'TRADING', headerRows: 9, width: 'BI', srNoCol: 0 }),
  T('TRADING.IN', 'Inward Trading', 'MOVEMENT', { category: 'TRADING', sourceTab: 'Inward Trading', headerRows: 7, width: 'L', erpTxnTypes: ['PURCHASE_INWARD'], erpDirection: 'IN', dateCols: ['C'] }),
  T('TRADING.OUT', 'Outward Trading ', 'MOVEMENT', { category: 'TRADING', sourceTab: 'Outward Trading ', headerRows: 6, width: 'N', erpTxnTypes: ['TRADING_ISSUE'], erpDirection: 'OUT', dateCols: ['C'] }),
  T('TRADING.ADJ', 'Trading Stock Adjustment', 'ADJUSTMENT', { category: 'TRADING', sourceTab: 'Stock Adjustment', headerRows: 1, width: 'K', srNoCol: 0, erpDirection: 'ADJUST', dateCols: ['B'] }),
  T('WIP.STOCK', 'WIP  Stock Live', 'STOCK', { category: 'WIP', headerRows: 10, width: 'CD' }),
  T('WIP.IN', 'Inward WIP', 'MOVEMENT', { category: 'WIP', sourceTab: 'Inward WIP', headerRows: 7, width: 'P', erpTxnTypes: ['WIP_STAGE_INWARD'], erpDirection: 'IN', dateCols: ['C'] }),
  T('WIP.OUT', 'Outward WIP', 'MOVEMENT', { category: 'WIP', sourceTab: 'Outward WIP', headerRows: 7, width: 'X', erpTxnTypes: ['WIP_STAGE_OUTWARD'], erpDirection: 'OUT', dateCols: ['C'] }),
  T('WIP.ADJ', 'WIP Stock Adjustment', 'ADJUSTMENT', { category: 'WIP', sourceTab: 'Stock Adjustment', headerRows: 1, width: 'K', srNoCol: 0, erpDirection: 'ADJUST', dateCols: ['B'] }),
  T('GENERAL.STOCK', 'General Item Live Stock', 'STOCK', { category: 'GENERAL', headerRows: 7, width: 'BK', srNoCol: 0 }),
  T('GENERAL.GRN', 'GRN Register (Store Inward Entry)', 'MOVEMENT', { category: 'GENERAL', sourceTab: 'GRN Register (Store Inward Entry)', headerRows: 7, width: 'W', srNoCol: 1, erpTxnTypes: ['GRN_INWARD'], erpDirection: 'IN', dateCols: ['F'] }),
  T('GENERAL.ISS', 'Issue Register (Store Outward Entry)', 'MOVEMENT', { category: 'GENERAL', sourceTab: 'Issue Register (Store Outward Entry)', headerRows: 6, width: 'T', srNoCol: 0, erpTxnTypes: ['STORE_ISSUE'], erpDirection: 'OUT', dateCols: ['D'] }),
  T('GENERAL.ADJ', 'General Stock Adjustment', 'ADJUSTMENT', { category: 'GENERAL', sourceTab: 'Stock Adjustment', headerRows: 1, width: 'K', srNoCol: 0, erpDirection: 'ADJUST', dateCols: ['B'] }),
  T('ERP.MLN', 'MLN Stock', 'MLN', { headerRows: 1, width: 'V', srNoCol: 0, dateCols: ['E'] }),
  T('ERP.LEDGER', 'ERP Stock Ledger', 'LEDGER', { headerRows: 1, width: 'S', srNoCol: 0, dateCols: ['C'] }),
  T('ERP.RECON', 'Stock Reconciliation', 'RECON', { headerRows: 1, width: 'N', srNoCol: 0 }),
  T('ERP.STATUS', 'ERP Export Status', 'STATUS', { headerRows: 1, width: 'J' }),
];

export const TAB_BY_KEY = new Map(TABS.map((t) => [t.key, t]));

/** Tabs whose rows are ERP records (all but the status tab). */
export const DATA_TABS = TABS.filter((t) => t.kind !== 'STATUS');

/** The movement/adjustment tabs of one category, in workbook order. */
export function categoryTabs(category: InventoryCategory): TabSpec[] {
  return TABS.filter((t) => t.category === category);
}

/**
 * The tab an ERP-origin movement (entered on the ERP inventory screens) belongs on: the tab
 * whose own movements carry its txn_type, else the category's tab for its direction.
 */
export function tabForErpMovement(category: InventoryCategory, txnType: string, direction: 'IN' | 'OUT' | 'ADJUST'): TabSpec | null {
  const tabs = categoryTabs(category).filter((t) => t.kind === 'MOVEMENT' || t.kind === 'ADJUSTMENT');
  return tabs.find((t) => t.erpTxnTypes?.includes(txnType))
    ?? tabs.find((t) => t.erpDirection === direction)
    ?? null;
}

/* ── ERP tab headers (no workbook has these; they follow the workbooks' header style) ── */

export const ERP_HEADERS: Record<'ERP.MLN' | 'ERP.LEDGER' | 'ERP.RECON' | 'ERP.STATUS', string[]> = {
  'ERP.MLN': [
    'Sr No', 'Month', 'MLN No', 'GRN No', 'GRN Date', 'Supplier', 'Item Code', 'Item Name', 'Category', 'Unit',
    'Received Qty', 'Accepted Qty', 'Rejected Qty', 'MLN Qty (Stock In)', 'Issued Qty', 'Available Qty',
    'QC Status', 'GRN Status', 'Location', 'Batch No', 'P.O. No.', 'Invoice No',
  ],
  'ERP.LEDGER': [
    'Sr No', 'Month', 'Date', 'Txn Type', 'Reference Type', 'Reference No', 'MLN No', 'Item Code', 'Item Name',
    'Category', 'Unit', 'Inward Qty', 'Outward Qty', 'Balance Qty', 'Location', 'Batch No', 'Supplier', 'Remarks', 'Entered At',
  ],
  'ERP.RECON': [
    'Sr No', 'Item Code', 'Item Name', 'Category', 'Unit', 'Inventory Sheet Stock', 'Sheet Categories',
    'ERP Stock (Item Master)', 'ERP Ledger Balance', 'MLN Available', 'Ledger − ERP Stock', 'MLN − ERP Stock',
    'Sheet − ERP Stock', 'Status',
  ],
  'ERP.STATUS': ['Tab', 'ERP Rows', 'Sheet Rows', 'Last Written', 'Read-back', 'Verified At', 'Note', '', '', ''],
};

/* ── Row builders ────────────────────────────────────────────────────────────── */

const MONTHS = financialYearMonths();

function blankRow(width: number): Cell[] {
  return Array.from({ length: width }, () => '' as Cell);
}

function monthOf(r: StockRecord, label: string): MonthFigures {
  return r.months[label] ?? { inQty: 0, inKg: 0, inAmt: 0, outQty: 0, outKg: 0, outAmt: 0 };
}

/** Writes the twelve month blocks: `cols` are the block's four columns, from `start`. */
function months(row: Cell[], start: string, cell: (m: MonthFigures, r: StockRecord) => [Cell, Cell, Cell, Cell], r: StockRecord): void {
  const s = colIndex(start);
  MONTHS.forEach((label, i) => {
    const v = cell(monthOf(r, label), r);
    for (let k = 0; k < 4; k += 1) row[s + i * 4 + k] = v[k];
  });
}

const set = (row: Cell[], letters: string, v: Cell) => { row[colIndex(letters)] = v; };

export function stockRow(spec: TabSpec, r: StockRecord): Cell[] {
  const row = blankRow(spec.width);
  switch (spec.category) {
    case 'RM':
      // G = Opening + Σ inward (GRN + Production) − Σ outward + adjustment; values at the avg rate (BF).
      set(row, 'B', str(r.code)); set(row, 'C', str(r.description)); set(row, 'E', str(r.mainGroup)); set(row, 'F', str(r.rack));
      set(row, 'G', num(r.live)); set(row, 'H', times(r.live, r.rate));
      months(row, 'I', (m) => [num(m.inQty, true), times(m.inQty, r.rate, true), num(m.outQty, true), times(m.outQty, r.rate, true)], r);
      set(row, 'BF', num(r.rate, true)); set(row, 'BG', num(r.opening)); set(row, 'BH', times(r.opening, r.rate));
      set(row, 'BM', num(r.adjustment)); set(row, 'BN', times(r.adjustment, r.rate));
      set(row, 'BO', str(r.purchaseCode)); set(row, 'BQ', str(r.purchaseCode)); set(row, 'BR', r.purchaseCode ? '' : str(r.code));
      break;
    case 'FG':
      set(row, 'B', str(r.code)); set(row, 'D', num(r.weight1000, true)); set(row, 'F', str(r.description)); set(row, 'G', str(r.rack));
      set(row, 'H', num(r.live)); set(row, 'I', num(r.liveWeight));
      months(row, 'J', (m) => [num(m.inQty), num(m.inKg), num(m.outQty), num(m.outKg)], r);
      set(row, 'BF', num(r.opening)); set(row, 'BG', num(r.openingWeight)); set(row, 'BH', num(r.adjustment));
      break;
    case 'TRADING':
      set(row, 'B', str(r.code)); set(row, 'C', str(r.description)); set(row, 'D', str(r.mainGroup)); set(row, 'E', str(r.uom));
      set(row, 'F', str(r.rack)); set(row, 'G', num(r.rate, true)); set(row, 'H', num(r.live)); set(row, 'I', times(r.live, r.rate));
      months(row, 'J', (m) => [num(m.inQty), times(m.inQty, r.rate), num(m.outQty), times(m.outQty, r.rate)], r);
      set(row, 'BG', num(r.opening)); set(row, 'BH', times(r.opening, r.rate)); set(row, 'BI', num(r.adjustment));
      break;
    case 'WIP':
      set(row, 'A', str(r.code)); set(row, 'G', num(r.weight1000, true)); set(row, 'I', str(r.description)); set(row, 'J', str(r.rack));
      set(row, 'K', num(r.live)); set(row, 'L', num(r.liveWeight));
      months(row, 'M', (m) => [num(m.inQty), num(m.inKg), num(m.outQty), num(m.outKg)], r);
      set(row, 'BI', num(r.rate, true));
      set(row, 'BZ', num(r.opening)); set(row, 'CA', num(r.openingWeight)); set(row, 'CD', num(r.adjustment));
      break;
    case 'GENERAL':
      set(row, 'B', str(r.code)); set(row, 'C', str(r.description)); set(row, 'D', str(r.mainGroup)); set(row, 'E', str(r.uom));
      set(row, 'G', str(r.rack)); set(row, 'H', num(r.live)); set(row, 'I', times(r.live, r.rate));
      // Inward/Outward (Rs) are SUMIFS of the registers' Amount column, not quantity × rate.
      months(row, 'J', (m) => [num(m.inQty), num(m.inAmt), num(m.outQty), num(m.outAmt)], r);
      // BG "Stock>1": =if(OR(H=0,H=""), ,1)
      set(row, 'BG', Math.abs(r.live) > 1e-9 ? 1 : '');
      set(row, 'BH', num(r.rate, true)); set(row, 'BI', num(r.opening)); set(row, 'BJ', times(r.opening, r.rate)); set(row, 'BK', num(r.adjustment));
      break;
    default:
      break;
  }
  return row;
}

/**
 * The document numbers of a movement, as the register showed them. The sync keeps
 * reference_doc_no = docNo || refDoc || PO and, in the notes, "Ref:" only when it differs
 * from docNo and "PO:" — so docNo is reference_doc_no unless that is the Ref or the PO.
 */
export function documentNumbers(m: MovementRecord): { docNo: string; refDoc: string; po: string } {
  const refNo = m.refNo;
  const refDoc = m.notes.ref;
  const po = m.notes.po;
  let docNo = refNo;
  if (refNo && (refNo === refDoc || (refNo === po && !refDoc))) docNo = '';
  if (m.origin === 'ERP') return { docNo: refNo, refDoc: '', po: '' };
  return { docNo, refDoc, po };
}

function itemName(m: MovementRecord): string {
  return m.notes.description || m.itemDescription;
}

function typeOf(m: MovementRecord): string {
  return m.origin === 'ERP' ? m.txnType : m.notes.type;
}

export function movementRow(spec: TabSpec, m: MovementRecord): Cell[] {
  const row = blankRow(spec.width);
  const { docNo, refDoc, po } = documentNumbers(m);
  const date = dateSerial(m.date);
  switch (spec.key) {
    case 'RM.GRN':
    case 'GENERAL.GRN':
      set(row, 'C', m.month); set(row, 'D', weekOfMonthByDay(m.date)); set(row, 'E', docNo); set(row, 'F', date);
      set(row, 'G', m.notes.supplier); set(row, 'H', refDoc); set(row, 'J', m.code); set(row, 'K', itemName(m)); set(row, 'L', po);
      if (spec.key === 'GENERAL.GRN') set(row, 'N', m.mainGroup); else set(row, 'T', m.mainGroup);
      set(row, 'P', m.uom); set(row, 'R', num(m.rate, true)); set(row, 'S', num(m.qty)); set(row, 'U', num(m.amount, true));
      set(row, 'V', m.code);
      break;
    case 'RM.OUT':
      set(row, 'C', m.month); set(row, 'D', weekOfMonthByDay(m.date)); set(row, 'E', date); set(row, 'F', typeOf(m));
      set(row, 'G', m.code); set(row, 'H', itemName(m)); set(row, 'I', num(m.qty)); set(row, 'J', refDoc); set(row, 'K', docNo);
      set(row, 'O', num(m.rate, true)); set(row, 'P', num(m.amount, true)); set(row, 'Q', m.mainGroup);
      break;
    case 'RM.PROD':
      set(row, 'C', m.month); set(row, 'D', weekOfMonthByDay(m.date)); set(row, 'E', date); set(row, 'F', typeOf(m));
      set(row, 'G', m.code); set(row, 'H', itemName(m)); set(row, 'I', num(m.qty)); set(row, 'J', refDoc); set(row, 'K', docNo);
      set(row, 'N', m.mainGroup); set(row, 'O', num(m.rate, true)); set(row, 'P', num(m.amount, true));
      break;
    case 'FG.IN':
      set(row, 'B', m.month); set(row, 'C', date); set(row, 'D', docNo); set(row, 'E', m.code); set(row, 'H', refDoc);
      set(row, 'K', m.rack); set(row, 'L', m.code); set(row, 'M', num(m.qty)); set(row, 'O', num(m.weight1000, true));
      set(row, 'P', num(m.weight)); set(row, 'Q', m.itemDescription); set(row, 'S', weekOfMonthMonday(m.date));
      set(row, 'U', `${refDoc}${m.code}`); set(row, 'W', weekOfMonthMonday(m.date));
      break;
    case 'FG.OUT':
      set(row, 'B', m.month); set(row, 'C', date); set(row, 'D', typeOf(m)); set(row, 'E', m.code); set(row, 'G', num(m.qty));
      set(row, 'H', refDoc || docNo); set(row, 'J', num(m.weight1000, true)); set(row, 'K', num(m.weight)); set(row, 'L', m.itemDescription);
      set(row, 'Q', weekOfMonthMonday(m.date));
      break;
    case 'TRADING.IN':
      set(row, 'B', m.month); set(row, 'C', date); set(row, 'D', typeOf(m)); set(row, 'E', m.code); set(row, 'F', itemName(m));
      set(row, 'G', m.mainGroup); set(row, 'H', m.uom); set(row, 'J', num(m.qty)); set(row, 'L', num(m.rate, true));
      break;
    case 'TRADING.OUT':
      set(row, 'B', m.month); set(row, 'C', date); set(row, 'D', typeOf(m)); set(row, 'E', m.code); set(row, 'F', itemName(m));
      set(row, 'G', m.mainGroup); set(row, 'H', m.uom); set(row, 'I', num(m.qty)); set(row, 'J', refDoc || docNo);
      set(row, 'M', num(m.rate, true)); set(row, 'N', num(m.amount, true));
      break;
    case 'WIP.IN':
      set(row, 'B', m.month); set(row, 'C', date); set(row, 'D', m.dept); set(row, 'E', docNo); set(row, 'F', m.code);
      set(row, 'I', refDoc); set(row, 'J', num(m.qty)); set(row, 'L', num(m.weight1000, true)); set(row, 'M', num(m.weight));
      set(row, 'N', m.itemDescription); set(row, 'P', weekOfMonthMonday(m.date));
      break;
    case 'WIP.OUT':
      set(row, 'B', m.month); set(row, 'C', date); set(row, 'D', typeOf(m)); set(row, 'E', m.code); set(row, 'G', num(m.qty));
      set(row, 'H', refDoc || docNo); set(row, 'J', num(m.weight1000, true)); set(row, 'K', num(m.weight)); set(row, 'L', m.itemDescription);
      set(row, 'R', weekOfMonthMonday(m.date));
      break;
    case 'GENERAL.ISS':
      set(row, 'B', docNo); set(row, 'D', date); set(row, 'E', typeOf(m)); set(row, 'G', m.code); set(row, 'H', itemName(m));
      set(row, 'I', m.mainGroup); set(row, 'J', m.fromLoc); set(row, 'L', m.toLoc); set(row, 'N', num(m.qty)); set(row, 'O', m.uom);
      set(row, 'P', num(m.rate, true)); set(row, 'Q', num(m.amount, true)); set(row, 'R', m.month);
      // S "Status": =if(L="",, if(L="Scrap Store","Inventory FMS","General consumption"))
      set(row, 'S', m.toLoc ? (m.toLoc === 'Scrap Store' ? 'Inventory FMS' : 'General consumption') : '');
      break;
    default:
      break;
  }
  return row;
}

export function adjustmentRow(spec: TabSpec, m: MovementRecord): Cell[] {
  const row = blankRow(spec.width);
  set(row, 'B', dateSerial(m.date)); set(row, 'C', m.notes.findings || (m.origin === 'ERP' ? m.txnType : ''));
  set(row, 'D', m.code); set(row, 'E', itemName(m)); set(row, 'H', num(m.signedQty));
  set(row, 'I', m.notes.approval); set(row, 'J', m.notes.reason); set(row, 'K', m.notes.remarks);
  return row;
}

export function mlnRow(spec: TabSpec, r: MlnRecord): Cell[] {
  const row = blankRow(spec.width);
  const v: Cell[] = [
    '', monthLabelOf(r.grnDate), r.mlnNo, r.grnNo, dateSerial(r.grnDate), r.supplier, r.itemCode, r.itemName, r.category, r.uom,
    num(r.receivedQty), num(r.acceptedQty), num(r.rejectedQty), num(r.mlnQty), num(r.issuedQty), num(r.availableQty),
    r.qcStatus, r.grnStatus, r.location, r.batchNo, r.poNo, r.invoiceNo,
  ];
  v.forEach((c, i) => { row[i] = c; });
  return row;
}

export function ledgerRow(spec: TabSpec, r: LedgerRecord): Cell[] {
  const row = blankRow(spec.width);
  const v: Cell[] = [
    '', monthLabelOf(r.date), dateSerial(r.date), r.txnType, r.referenceType, r.referenceNo, r.mlnNo, r.itemCode, r.itemName,
    r.category, r.uom, num(r.inwardQty, true), num(r.outwardQty, true), num(r.balanceQty), r.location, r.batchNo, r.supplier,
    r.remarks, r.enteredAt,
  ];
  v.forEach((c, i) => { row[i] = c; });
  return row;
}

export function reconRow(spec: TabSpec, r: ReconRecord): Cell[] {
  const row = blankRow(spec.width);
  const diff = (a: number | null, b: number) => (a === null ? '' : num(a - b));
  if (r.anomaly) {
    const a: Cell[] = ['', r.itemCode, r.itemName, r.category, r.uom, r.sheetStock === null ? '' : num(r.sheetStock), r.sheetCategories, '', '', '', '', '', '', r.status];
    a.forEach((c, i) => { row[i] = c; });
    return row;
  }
  const v: Cell[] = [
    '', r.itemCode, r.itemName, r.category, r.uom, r.sheetStock === null ? '' : num(r.sheetStock), r.sheetCategories,
    num(r.erpStock), num(r.ledgerBalance), num(r.mlnAvailable), diff(r.ledgerBalance, r.erpStock), diff(r.mlnAvailable, r.erpStock),
    diff(r.sheetStock, r.erpStock), r.status,
  ];
  v.forEach((c, i) => { row[i] = c; });
  return row;
}

function monthLabelOf(iso: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(iso ?? '');
  if (!m) return '';
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1]}-${m[1].slice(2)}`;
}

/** The hidden key column's index for a tab (right after its table). */
export function keyCol(spec: TabSpec): number {
  return spec.width;
}

/** A row as written: the table cells plus the ERP key in the hidden column. */
export function withKey(spec: TabSpec, cells: Cell[], key: string): Cell[] {
  const out = cells.slice(0, spec.width);
  while (out.length < spec.width) out.push('');
  out.push(key);
  return out;
}
