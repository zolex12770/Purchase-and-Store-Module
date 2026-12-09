/**
 * Live data verification (Priority 1 & 2): the source spreadsheet the sync reads, the ERP
 * database and the reference replica, side by side.
 *
 *  - Item Master and Supplier Master: each sheet row against the ERP record of the same
 *    item code or supplier name.
 *  - Purchase Indent, Purchase Order and GRN: each sheet row against the ERP document of
 *    the same number, its item matched the way the sync matches it, together with the
 *    sync's own open issues for the tab (compareDocumentTab).
 *  - Requisition: for information only; requisitions are kept in the ERP.
 *  - Stock Ledger: the ERP's row count against the replica's.
 *
 * Every status, count and note is worked out from what was read. Until 2026-11 several were
 * written into this file: Purchase Indent and Purchase Order were reported MATCHED ("source
 * sheet contains headers only") over 6,659 rows and dozens of open conflicts, the GRN note
 * named 24 GRNs while the ERP held 2,728, and Requisition was MATCHED over 1 sheet row and
 * 1,262 ERP requisitions.
 *
 * Rules:
 *  - Read-only by default. The reconciliation below changes Item Master only, and only
 *    after a safety backup that passed its check.
 *  - Never overwrites approved/posted transactional documents.
 *  - ERP-to-Sheets write-back is strictly disabled.
 *  - The spreadsheet ids travel only in sourceSheetId / referenceSheetId, which the route
 *    clears for users without sync.admin or system.admin; no note or message names them.
 */
import { google } from 'googleapis';
import { query, queryOne, withTransaction } from '../../db/index.js';
import { env } from '../../config/env.js';
import { requireGoogleKeyFile } from '../../config/google.js';
import { logger } from '../../core/logger.js';
import { type AuditActor, audit } from '../../core/audit.js';
import { BusinessRuleError, ConflictError, IntegrationError } from '../../core/errors.js';
import { parseNumericInput } from '../../domain/money.js';
import { createBackup, type BackupResult } from '../admin/backup-service.js';
import { normalizeDocNo, parseSheetDate, parseSheetDateOrNull, resolveColumns, withImplicitColumns, type ColumnMap } from './engine.js';
import { fyKey, planFinancialYears } from './fy-rules.js';
import { tryFinancialYearOf } from '../../domain/financial-year.js';

export interface TabSummary {
  tabName: string;
  sourceRows: number;
  dbRows: number;
  refRows: number;
  status: 'MATCHED' | 'DISCREPANCY' | 'INFO';
  discrepanciesCount: number;
  notes?: string;
  /** Purchase Indent, Purchase Order and GRN: the sheet rows compared with the ERP (compareDocumentTab). */
  rowCheck?: DocumentRowCheck;
}

export interface DocumentRowCheck {
  /** Sheet rows that match a line of the ERP document of the same number. */
  matched: number;
  /** Sheet rows naming a document the ERP does not have (GRN tab: or a PO + item without an ERP receipt). */
  documentMissing: number;
  /** Sheet rows naming a document the ERP has, none of whose lines is the row's item. */
  lineMissing: number;
  /** Sheet rows without a document number or item code: nothing to match them by. */
  notCompared: number;
  /** ERP documents taken from the sheet (not made in the ERP) that no sheet row names any more. */
  erpDocumentsNotInSheet: number;
  /** ERP documents made in the ERP itself that no sheet row names; the sheet is not expected to list them. */
  erpMadeNotInSheet: number;
  /** The sync's open issues for the tab (google_sync_errors), by severity. */
  openIssues: IssueCounts;
}

export interface IssueCounts {
  ERROR: number;
  WARNING: number;
  CONFLICT: number;
}

export interface DiscrepancyItem {
  tab: string;
  key: string;
  field: string;
  sourceValue: unknown;
  erpValue: unknown;
  refValue?: unknown;
  type: 'MISSING_IN_DB' | 'EXTRA_IN_DB' | 'VALUE_MISMATCH' | 'STOCK_DIFFERENCE' | 'DUPLICATE_IN_SHEET';
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  recommendation: string;
}

export interface FormulaAuditItem {
  entity: string;
  formulaField: string;
  /**
   * FORMULA_CHECK_OK: recomputed from the source records and every row agrees;
   * FORMULA_CHECK_FAILED: some rows differ; NOT_CHECKED: the rule is not recomputed here
   * (or there is nothing to recompute yet).
   */
  status: 'FORMULA_CHECK_OK' | 'FORMULA_CHECK_FAILED' | 'NOT_CHECKED';
  rule: string;
  /** Rows recomputed, and how many of them differ. */
  checked?: number;
  differ?: number;
}

export interface VerificationReport {
  overallStatus: 'MATCHED' | 'DISCREPANCIES_FOUND';
  timestamp: string;
  sourceSheetId: string;
  referenceSheetId: string;
  tabSummaries: Record<string, TabSummary>;
  discrepancies: DiscrepancyItem[];
  formulaAudit: FormulaAuditItem[];
  stats: {
    /** Sheet rows compared with an ERP record. */
    totalChecked: number;
    /** Of those, the rows that matched with no difference. */
    totalMatched: number;
    /** The differences of the compared tabs (their discrepanciesCount). */
    totalDiscrepancies: number;
    /** totalMatched as a share of totalChecked, rounded down; 0 when nothing was compared. */
    parityPercentage: number;
    /** The sync's open issues for the Purchase Indent, Purchase Order and GRN tabs. */
    openIssues: number;
  };
}

/**
 * Only the configured key: the fixed fallback path let a staging copy started without
 * the variable read the live sheets (2026-10-16 audit, F02). Checked before anything
 * else, so an unconfigured server neither reads Google nor writes a safety backup; a
 * named key file that is not on disk is refused by the same check (config/google.ts).
 */
function getGoogleSheetsClient(consequence: string) {
  const keyFile = requireGoogleKeyFile(consequence);
  const auth = new google.auth.GoogleAuth({
    keyFile,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
  return google.sheets({ version: 'v4', auth: auth as any });
}

type Grid = unknown[][];

/** A tab as read, or why it could not be read. */
interface TabRead {
  rows: Grid;
  error: string | null;
}

/**
 * Reads a whole tab, as the sync does (readSheet: A1:ZZ). The range used to stop at row
 * 12,000, which would have cut a longer tab short without a word. A failed read is
 * returned, not hidden: it used to come back as an empty tab, and an empty tab compared
 * as "matched".
 */
async function readTab(sheets: any, spreadsheetId: string, tab: string): Promise<TabRead> {
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `'${tab.replace(/'/g, "''")}'!A1:ZZ`,
      valueRenderOption: 'UNFORMATTED_VALUE',
      dateTimeRenderOption: 'FORMATTED_STRING',
    });
    return { rows: res.data.values || [], error: null };
  } catch (err: any) {
    logger.warn(`Failed to read tab ${tab} from ${spreadsheetId}: ${err?.message ?? err}`);
    return { rows: [], error: String(err?.message ?? err) };
  }
}

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());
const fmt = (v: number): string => v.toLocaleString('en-IN');
const count = (v: number, one: string, many = `${one}s`): string => `${fmt(v)} ${v === 1 ? one : many}`;

/** The data rows of a tab that hold anything: the header and blank padding rows are left out. */
function dataRows(grid: Grid): string[][] {
  return grid.slice(1)
    .map((r) => (Array.isArray(r) ? r.map(text) : []))
    .filter((r) => r.some((c) => c !== ''));
}

function issueText(issues: IssueCounts): string {
  const parts = [
    issues.ERROR > 0 ? count(issues.ERROR, 'error') : '',
    issues.WARNING > 0 ? count(issues.WARNING, 'warning') : '',
    issues.CONFLICT > 0 ? count(issues.CONFLICT, 'conflict') : '',
  ].filter(Boolean);
  return parts.length === 0 ? 'none' : parts.join(', ');
}

const issueTotal = (issues: IssueCounts): number => issues.ERROR + issues.WARNING + issues.CONFLICT;

/* ── Purchase Indent, Purchase Order and GRN ─────────────────────────────────── */

interface ErpLine {
  itemId: number | null;
  code: string;
  desc: string;
}

/** The ERP documents whose numbers normalise alike (normalizeDocNo), with all their lines. */
interface ErpDocuments {
  lines: ErpLine[];
  /** Each document number, and whether the document was made in the ERP (created_by set). */
  numbers: Map<string, boolean>;
}

interface DocumentTab {
  key: 'purchaseIndent' | 'purchaseOrder' | 'grn';
  entity: 'purchase_indents' | 'purchase_orders' | 'grns';
  tab: string;
  docField: 'indent_no' | 'po_no' | 'grn_no';
  /** What a row needs for a comparison, in the words a row not compared is described by. */
  notComparedWhy: string;
  words: {
    matched: string;
    documentMissing: string;
    lineMissing: string;
    notInSheet: [string, string];
    erpMade: [string, string];
  };
  sql: string;
}

/**
 * Created_by marks a document made in the ERP: the sync and the store-GRN import never set
 * it (engine.ts, erpIssuedNumber). Documents without it were taken from the sheet.
 */
const DOCUMENT_TABS: DocumentTab[] = [
  {
    key: 'purchaseIndent', entity: 'purchase_indents', tab: 'Purchase Indent', docField: 'indent_no',
    notComparedWhy: 'no indent number or item code',
    words: {
      matched: 'matched to a line of the ERP indent of the same number',
      documentMissing: 'naming an indent the ERP does not have',
      lineMissing: "listing an item the ERP's indent does not have",
      notInSheet: ['indent taken from the sheet is no longer in it', 'indents taken from the sheet are no longer in it'],
      erpMade: ['indent made in the ERP is not in the sheet; it is not counted as a difference', 'indents made in the ERP are not in the sheet; they are not counted as differences'],
    },
    sql: `SELECT h.indent_no AS doc_no, h.financial_year AS fy, h.created_by IS NOT NULL AS erp_made, l.item_id, l.item_code, l.item_description
            FROM purchase_indent_headers h
            LEFT JOIN purchase_indent_lines l ON l.indent_id = h.id`,
  },
  {
    key: 'purchaseOrder', entity: 'purchase_orders', tab: 'Purchase Order', docField: 'po_no',
    notComparedWhy: 'no PO number or item code; an indent line still waiting for its PO has no PO number',
    words: {
      matched: 'matched to a line of the ERP PO of the same number',
      documentMissing: 'naming a PO the ERP does not have',
      lineMissing: "listing an item the ERP's PO does not have",
      notInSheet: ['PO taken from the sheet is no longer in it', 'POs taken from the sheet are no longer in it'],
      erpMade: ['PO made in the ERP is not in the sheet; it is not counted as a difference', 'POs made in the ERP are not in the sheet; they are not counted as differences'],
    },
    sql: `SELECT h.po_no AS doc_no, h.financial_year AS fy, h.created_by IS NOT NULL AS erp_made, l.item_id, l.item_code, l.item_description
            FROM purchase_order_headers h
            LEFT JOIN purchase_order_lines l ON l.po_id = h.id`,
  },
  {
    key: 'grn', entity: 'grns', tab: 'GRN', docField: 'grn_no',
    notComparedWhy: 'no item code, or neither a GRN number nor a PO and a received quantity',
    words: {
      matched: 'matched to a line of the ERP GRN of the same number',
      documentMissing: 'naming a GRN the ERP does not have',
      lineMissing: "listing an item the ERP's GRN does not have",
      notInSheet: ['GRN taken from the sheet is no longer in it', 'GRNs taken from the sheet are no longer in it'],
      erpMade: ['GRN made in the ERP is not in the sheet; it is not counted as a difference', 'GRNs made in the ERP are not in the sheet; they are not counted as differences'],
    },
    sql: `SELECT g.grn_no AS doc_no, g.financial_year AS fy, g.created_by IS NOT NULL AS erp_made, gl.item_id, gl.item_code, gl.item_description
            FROM grn_headers g
            -- a line removed from its GRN (migration 147) is not a line a sheet row can match
            LEFT JOIN grn_lines gl ON gl.grn_id = g.id AND gl.voided_at IS NULL`,
  },
];

/**
 * p8: keyed '<FY>|<normalised number>' (fyKey): numbers restart every 1 April, so a sheet row is
 * compared with the ERP document of its own FY only. fysOfNo: the FYs the ERP holds each number in.
 */
async function erpDocuments(sql: string): Promise<Map<string, ErpDocuments> & { fysOfNo?: Map<string, Set<string>> }> {
  const rows = await query<{ doc_no: string; fy: string; erp_made: boolean; item_id: number | null; item_code: string | null; item_description: string | null }>(sql);
  const docs: Map<string, ErpDocuments> & { fysOfNo?: Map<string, Set<string>> } = new Map<string, ErpDocuments>();
  const fysOfNo = new Map<string, Set<string>>();
  docs.fysOfNo = fysOfNo;
  for (const r of rows) {
    const norm = normalizeDocNo(r.doc_no);
    const set = fysOfNo.get(norm) ?? new Set<string>();
    set.add(r.fy);
    fysOfNo.set(norm, set);
    const key = fyKey(r.fy, norm);
    const doc = docs.get(key) ?? { lines: [], numbers: new Map<string, boolean>() };
    doc.numbers.set(r.doc_no, r.erp_made === true);
    if (r.item_code !== null) {
      doc.lines.push({ itemId: r.item_id === null ? null : Number(r.item_id), code: r.item_code, desc: r.item_description ?? '' });
    }
    docs.set(key, doc);
  }
  return docs;
}

/**
 * The sync's item lookup (engine.ts findItem) over the item master in memory: the item of
 * that code, else the item of that description.
 */
function itemResolver(items: Array<{ id: number; item_code: string; item_description: string | null }>) {
  const byCode = new Map<string, number>();
  const byDesc = new Map<string, number>();
  for (const it of [...items].sort((a, b) => Number(a.id) - Number(b.id))) {
    const code = it.item_code.toUpperCase();
    if (!byCode.has(code)) byCode.set(code, Number(it.id));
    const desc = (it.item_description ?? '').toLowerCase();
    if (desc && !byDesc.has(desc)) byDesc.set(desc, Number(it.id));
  }
  return (code: string, description: string): number | null =>
    byCode.get(code.toUpperCase()) ?? (description ? byDesc.get(description.toLowerCase()) : undefined) ?? null;
}

/**
 * A sheet row's item against a document line, as the sync matches them: the resolved item,
 * the code, the code written where the description belongs, or the description.
 */
function lineMatches(line: ErpLine, itemId: number | null, code: string, desc: string): boolean {
  const lineCode = line.code.toUpperCase();
  const lineDesc = line.desc.toLowerCase();
  return (itemId !== null && line.itemId === itemId)
    || lineCode === code.toUpperCase()
    || lineDesc === code.toLowerCase()
    || (desc !== '' && lineDesc === desc.toLowerCase());
}

interface TabResult {
  summary: TabSummary;
  /** Rows compared with an ERP record, and of those the rows that matched. */
  compared: number;
  matched: number;
  /** The tab could not be read, so it was not compared. */
  unread: boolean;
}

/**
 * One transactional tab against the ERP: every sheet row is matched to the ERP document of
 * the same number (normalizeDocNo, so Z/PM/00381 is Z/PM/0381) and to a line of it for the
 * row's item, as the sync matches rows; the ERP documents no row names are counted; and the
 * sync's open issues for the tab are added, since quantities and rates are compared there.
 * MATCHED only when nothing is missing either way and no issue is open.
 */
async function compareDocumentTab(
  spec: DocumentTab,
  tabName: string,
  source: TabRead,
  refRows: number,
  columns: ColumnMap[],
  resolveItem: (code: string, description: string) => number | null,
  issues: IssueCounts,
  problem: (message: string) => string,
): Promise<TabResult> {
  const docs = await erpDocuments(spec.sql);
  let dbRows = 0;
  for (const d of docs.values()) dbRows += d.numbers.size;
  const open = issueTotal(issues);
  const openSentence = `Open sync issues for the tab: ${issueText(issues)}.`;
  const base = { tabName, dbRows, refRows };

  if (source.error) {
    return {
      summary: {
        ...base, sourceRows: 0, status: 'INFO', discrepanciesCount: 0,
        notes: `Not compared: the tab could not be read (${problem(source.error)}). ${openSentence}`,
      },
      compared: 0, matched: 0, unread: true,
    };
  }

  const rows = dataRows(source.rows);
  const colIndex = resolveColumns((source.rows[0] ?? []).map(text), columns);
  const cell = (row: string[], field: string) => {
    const idx = colIndex.get(field);
    return idx === undefined ? '' : (row[idx] ?? '');
  };
  // A GRN row without a GRN number is still compared, by PO and item, so only the item is
  // indispensable on that tab.
  const needed = spec.entity === 'grns' ? ['item_code'] : [spec.docField, 'item_code'];
  const lacking = needed.filter((f) => !colIndex.has(f));
  if (rows.length > 0 && lacking.length > 0) {
    const headings = lacking.map((f) => `"${columns.find((c) => c.field === f)?.headers[0] ?? f}"`).join(' and ');
    return {
      summary: {
        ...base, sourceRows: rows.length, status: 'DISCREPANCY', discrepanciesCount: rows.length,
        notes: `Not compared: the tab has no ${headings} column, so none of its ${count(rows.length, 'row')} can be matched. ${openSentence}`,
      },
      compared: 0, matched: 0, unread: false,
    };
  }

  // The GRN tab's rows without a GRN number are matched as the sync matches them: by PO and
  // item, against the receipts posted for that PO (reconcileTransactionalSheet).
  // p8: also per '<PO FY>|<PO>|<item>' for a row whose 'P.o Date' names the PO's FY (rule R2).
  const receiptRows = spec.entity !== 'grns' ? [] : await query<{ po_no: string; fy: string; item_code: string }>(
    `SELECT DISTINCT h.po_no, h.financial_year AS fy, upper(gl.item_code) AS item_code
       FROM grn_lines gl
       JOIN grn_headers g ON g.id = gl.grn_id AND g.status = 'POSTED'
       JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       JOIN purchase_order_headers h ON h.id = pol.po_id
      -- a line removed from its GRN (migration 147) is not a receipt
      WHERE gl.voided_at IS NULL`,
  );
  const receipts = spec.entity !== 'grns' ? null : new Set([
    ...receiptRows.map((r) => `${normalizeDocNo(r.po_no)}|${r.item_code}`),
    ...receiptRows.map((r) => `${fyKey(r.fy, normalizeDocNo(r.po_no))}|${r.item_code}`),
  ]);
  // p8: every row's document is (FY of its date, number), as the sync assigns it (fy-rules.ts).
  const noDateColumn = !colIndex.has('date') && !colIndex.has('source_date');
  const fyPlan = planFinancialYears(
    rows.map((row) => ({ no: cell(row, spec.docField) ? normalizeDocNo(cell(row, spec.docField)) : '', date: parseSheetDateOrNull(cell(row, 'date') || cell(row, 'source_date')) })),
    docs.fysOfNo ?? new Map(), noDateColumn ? tryFinancialYearOf(parseSheetDate('')) : null,
  );

  const named = new Set<string>();
  let matched = 0;
  let documentMissing = 0;
  let lineMissing = 0;
  let notCompared = 0;
  let byPo = 0;
  let byPoMissing = 0;
  for (const [rowIdx, row] of rows.entries()) {
    const docNo = cell(row, spec.docField);
    const code = cell(row, 'item_code');
    const desc = cell(row, 'item_description');
    const rowFy = fyPlan.fy[rowIdx] ?? null;
    if (docNo && rowFy) named.add(fyKey(rowFy, normalizeDocNo(docNo)));
    if (!code) { notCompared += 1; continue; }
    if (!docNo) {
      const poNo = cell(row, 'po_no');
      const qty = parseNumericInput(cell(row, 'grn_qty'));
      if (!receipts || !poNo || qty === null || Number(qty) <= 0) { notCompared += 1; continue; }
      byPo += 1;
      const poFy = tryFinancialYearOf(parseSheetDateOrNull(cell(row, 'po_date')));
      const rk = poFy ? `${fyKey(poFy, normalizeDocNo(poNo))}|${code.toUpperCase()}` : `${normalizeDocNo(poNo)}|${code.toUpperCase()}`;
      if (receipts.has(rk)) matched += 1;
      else { documentMissing += 1; byPoMissing += 1; }
      continue;
    }
    // A row whose FY nothing tells (blank date, number in several FYs or none) is not compared (FY_UNKNOWN in the sync).
    if (!rowFy) { notCompared += 1; continue; }
    const doc = docs.get(fyKey(rowFy, normalizeDocNo(docNo)));
    if (!doc) { documentMissing += 1; continue; }
    const itemId = resolveItem(code, desc || code);
    if (doc.lines.some((l) => lineMatches(l, itemId, code, desc))) matched += 1;
    else lineMissing += 1;
  }

  let erpDocumentsNotInSheet = 0;
  let erpMadeNotInSheet = 0;
  for (const [key, doc] of docs) {
    if (named.has(key)) continue;
    for (const erpMade of doc.numbers.values()) {
      if (erpMade) erpMadeNotInSheet += 1;
      else erpDocumentsNotInSheet += 1;
    }
  }

  const differences = documentMissing + lineMissing + erpDocumentsNotInSheet;
  const { words } = spec;
  const rowParts = [`${fmt(matched)} ${words.matched}`];
  if (documentMissing > 0) rowParts.push(`${fmt(documentMissing)} ${words.documentMissing}`);
  if (lineMissing > 0) rowParts.push(`${fmt(lineMissing)} ${words.lineMissing}`);
  if (notCompared > 0) rowParts.push(`${fmt(notCompared)} not compared (${spec.notComparedWhy})`);
  const sentences = [rows.length === 0 ? 'The tab holds no rows.' : `${count(rows.length, 'sheet row')}: ${rowParts.join('; ')}.`];
  if (byPo > 0) {
    sentences.push(`${count(byPo, 'row')} without a GRN number ${byPo === 1 ? 'was' : 'were'} compared by PO and item instead, as the sync does; `
      + `${fmt(byPoMissing)} of them ${byPoMissing === 1 ? 'has' : 'have'} no receipt in the ERP.`);
  }
  if (erpDocumentsNotInSheet > 0) {
    sentences.push(`${fmt(erpDocumentsNotInSheet)} ${erpDocumentsNotInSheet === 1 ? words.notInSheet[0] : words.notInSheet[1]}.`);
  }
  if (erpMadeNotInSheet > 0) {
    sentences.push(`${fmt(erpMadeNotInSheet)} ${erpMadeNotInSheet === 1 ? words.erpMade[0] : words.erpMade[1]}.`);
  }
  sentences.push(openSentence);
  sentences.push('Quantities and rates are compared by the sync, not here: a difference shows as one of its open issues.');

  // No sheet rows, nothing missing and nothing open: there was nothing to compare, which is not a match.
  const nothing = rows.length === 0 && differences === 0 && open === 0;
  return {
    summary: {
      ...base,
      sourceRows: rows.length,
      status: nothing ? 'INFO' : differences === 0 && open === 0 ? 'MATCHED' : 'DISCREPANCY',
      discrepanciesCount: differences,
      notes: sentences.join(' '),
      rowCheck: {
        matched, documentMissing, lineMissing, notCompared, erpDocumentsNotInSheet, erpMadeNotInSheet,
        openIssues: issues,
      },
    },
    compared: matched + documentMissing + lineMissing,
    matched,
    unread: false,
  };
}

/* ── Formula audit ───────────────────────────────────────────────────────────── */

// p3-invsync (migration 069): CLOSED is in the approved family, and a short-closed line has nothing pending.
const APPROVED_STATUSES = `('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED')`;
const POSTED_ISSUE_QTY = `SELECT ril.requisition_line_id, SUM(ril.issue_qty) AS qty
     FROM requisition_issue_lines ril
     JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
    WHERE ri.status = 'POSTED'
    GROUP BY ril.requisition_line_id`;

function checkedRule(entity: string, formulaField: string, rule: string, checked: number, differ: number, what: string): FormulaAuditItem {
  if (checked === 0) {
    return { entity, formulaField, status: 'NOT_CHECKED', rule: `${rule} There are no ${what} to check yet.`, checked, differ };
  }
  return { entity, formulaField, status: differ === 0 ? 'FORMULA_CHECK_OK' : 'FORMULA_CHECK_FAILED', rule, checked, differ };
}

/**
 * The requisition balances are recomputed here from the issue slips themselves and set
 * against what the balance views give: a view that no longer follows its rule shows as
 * FORMULA_CHECK_FAILED. The stock and pipeline rules are described, not recomputed, and
 * say so. Every entry used to be reported "verified" without any check being run.
 */
async function auditFormulas(): Promise<FormulaAuditItem[]> {
  const lines = await queryOne<{ checked: number; issued_differ: number; pending_differ: number }>(
    `WITH posted AS (${POSTED_ISSUE_QTY})
     SELECT COUNT(*)::int AS checked,
            COUNT(*) FILTER (WHERE v.issued_qty IS DISTINCT FROM COALESCE(p.qty, 0))::int AS issued_differ,
            COUNT(*) FILTER (WHERE v.pending_qty IS DISTINCT FROM
              CASE WHEN rh.status IN ${APPROVED_STATUSES} AND rl.short_closed_at IS NULL
                   THEN GREATEST(COALESCE(rl.approved_qty, rl.requested_qty) - COALESCE(p.qty, 0), 0)
                   ELSE 0 END)::int AS pending_differ
       FROM requisition_lines rl
       JOIN requisition_headers rh ON rh.id = rl.requisition_id
       LEFT JOIN posted p ON p.requisition_line_id = rl.id
       LEFT JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id`,
  );
  const headers = await queryOne<{ checked: number; differ: number }>(
    `WITH posted AS (${POSTED_ISSUE_QTY}),
     per_requisition AS (
       SELECT rh.id, rh.status, COUNT(rl.id) AS lines,
              COALESCE(SUM(CASE WHEN rh.status IN ${APPROVED_STATUSES} AND rl.short_closed_at IS NULL
                                THEN GREATEST(COALESCE(rl.approved_qty, rl.requested_qty) - COALESCE(p.qty, 0), 0)
                                ELSE 0 END), 0) AS pending
         FROM requisition_headers rh
         LEFT JOIN requisition_lines rl ON rl.requisition_id = rh.id
         LEFT JOIN posted p ON p.requisition_line_id = rl.id
        GROUP BY rh.id, rh.status)
     SELECT COUNT(*)::int AS checked,
            COUNT(*) FILTER (WHERE hb.store_status IS DISTINCT FROM
              CASE WHEN r.status NOT IN ${APPROVED_STATUSES} THEN 'NOTHING_TO_ISSUE'
                   WHEN r.status = 'CLOSED' THEN 'CLOSED'
                   WHEN r.lines > 0 AND r.pending <= 0 THEN 'ISSUED'
                   ELSE 'PENDING' END)::int AS differ
       FROM per_requisition r
       LEFT JOIN v_requisition_header_balance hb ON hb.requisition_id = r.id`,
  );
  const lineCount = Number(lines?.checked ?? 0);
  return [
    checkedRule(
      'Requisition Balance', 'issued_qty',
      'The quantity issued on a requisition line is the sum of that line on posted issue slips (v_requisition_line_balance). '
        + 'Checked by adding up the posted issue slips again for every line.',
      lineCount, Number(lines?.issued_differ ?? 0), 'requisition lines',
    ),
    checkedRule(
      'Requisition Balance', 'pending_qty',
      'Still to issue on a line of an approved or partly issued requisition: its approved quantity (the requested quantity when none '
        + 'was set) less the quantity issued, never below 0; nothing on any other requisition. Checked for every line.',
      lineCount, Number(lines?.pending_differ ?? 0), 'requisition lines',
    ),
    checkedRule(
      'Requisition Status', 'store_status',
      'ISSUED once nothing is left to issue on any line of an approved requisition (an over-issue on one line does not cover '
        + 'another), PENDING while something is, NOTHING_TO_ISSUE before approval (v_requisition_header_balance). Checked for every requisition.',
      Number(headers?.checked ?? 0), Number(headers?.differ ?? 0), 'requisitions',
    ),
    {
      entity: 'Stock & Reorder',
      formulaField: 'available_stock_qty',
      status: 'NOT_CHECKED',
      rule: 'Derived as GREATEST(0, live_stock_qty - allocated_stock_qty) when the stock screens are read. Allocated stock is the balance '
        + 'still to issue on approved and partly issued requisitions, each line counted at zero or more: an over-issued line holds none. '
        + 'Not recomputed by this check.',
    },
    {
      entity: 'Stock & Reorder',
      formulaField: 'pipeline_quantities',
      status: 'NOT_CHECKED',
      rule: 'Pending indent and pending PO quantities are derived each time they are read, from v_indent_line_balance and '
        + 'v_po_line_balance. Not recomputed by this check.',
    },
  ];
}

/* ── The report ──────────────────────────────────────────────────────────────── */

/**
 * Compares the source sheet, the ERP database and the reference replica, and reports what
 * was found. Nothing is written.
 */
export async function verifyLiveParity(): Promise<VerificationReport> {
  const sourceId = env.GOOGLE_SHEET_ID;
  const refId = env.GOOGLE_DB_SPREADSHEET_ID || '1v-r7cdHsnWBPJhe7RgaNYgnl5T7kPhvAIIf58-q770g';
  const sheets = getGoogleSheetsClient('The live sheets were not read, so nothing could be verified.');
  // A read error is shown to anyone who may run the check: never with a spreadsheet id in it.
  const problem = (message: string): string => {
    let m = message;
    for (const id of [sourceId, refId]) if (id) m = m.split(id).join('the spreadsheet');
    m = m.replace(/\s+/g, ' ').trim();
    return m.length > 200 ? `${m.slice(0, 197)}...` : m;
  };

  const mappings = await query<{ sheet_name: string; target_entity: string; column_map: ColumnMap[] }>(
    `SELECT sheet_name, target_entity, column_map FROM google_sheet_mappings
      WHERE target_entity IN ('purchase_indents', 'purchase_orders', 'grns') ORDER BY sync_order, sheet_name`,
  );
  const docTabs = DOCUMENT_TABS.map((spec) => {
    const m = mappings.find((x) => x.target_entity === spec.entity);
    // p8: the GRN tab's implicit 'P.o Date' (rule R2) is read as the sync reads it.
  return { spec, tab: m?.sheet_name ?? spec.tab, columns: withImplicitColumns(spec.entity, Array.isArray(m?.column_map) ? m!.column_map : []) };
  });

  const sourceTabs = ['Item Master', 'Supplier Master', ...docTabs.map((d) => d.tab), 'Requisition'];
  const refTabs = [...sourceTabs, 'Stock Ledger'];
  const [sourceReads, refReads] = await Promise.all([
    Promise.all(sourceTabs.map((t) => readTab(sheets, sourceId, t))),
    Promise.all(refTabs.map((t) => readTab(sheets, refId, t))),
  ]);
  const source = new Map(sourceTabs.map((t, i) => [t, sourceReads[i]!]));
  const ref = new Map(refTabs.map((t, i) => [t, refReads[i]!]));
  const refRowsOf = (tab: string): number => {
    const r = ref.get(tab);
    return !r || r.error ? 0 : Math.max(0, r.rows.length - 1);
  };
  const refNote = (tab: string): string => {
    const r = ref.get(tab);
    return r?.error ? ` The reference replica's tab could not be read (${problem(r.error)}).` : '';
  };

  const discrepancies: DiscrepancyItem[] = [];
  const tabSummaries: Record<string, TabSummary> = {};
  const unread: string[] = [];
  let totalChecked = 0;
  let totalMatched = 0;

  // 1. ITEM MASTER
  const dbItems = await query<{
    id: number;
    item_code: string;
    item_description: string;
    live_stock_qty: string;
  }>(
    `SELECT i.id, i.item_code, i.item_description, i.live_stock_qty
       FROM items i
      WHERE i.deleted_at IS NULL`,
  );
  const dbItemMap = new Map<string, typeof dbItems[0]>();
  for (const it of dbItems) {
    const key = it.item_code.trim().toUpperCase();
    if (!dbItemMap.has(key)) dbItemMap.set(key, it);
  }

  const itemRead = source.get('Item Master')!;
  if (itemRead.error) {
    unread.push('Item Master');
    tabSummaries['itemMaster'] = {
      tabName: 'Item Master', sourceRows: 0, dbRows: dbItems.length, refRows: refRowsOf('Item Master'),
      status: 'INFO', discrepanciesCount: 0,
      notes: `Not compared: the tab could not be read (${problem(itemRead.error)}).${refNote('Item Master')}`,
    };
  } else {
    const header = (itemRead.rows[0] || []).map((h) => text(h).toLowerCase());
    const codeIdx = header.findIndex((h) => h === 'item code');
    const descIdx = header.findIndex((h) => h === 'item description');
    const nameIdx = header.findIndex((h) => h === 'item name');
    const stockIdx = header.findIndex((h) => h.includes('live stock'));
    const rows = dataRows(itemRead.rows);

    if (rows.length > 0 && codeIdx < 0) {
      tabSummaries['itemMaster'] = {
        tabName: 'Item Master', sourceRows: rows.length, dbRows: dbItems.length, refRows: refRowsOf('Item Master'),
        status: 'DISCREPANCY', discrepanciesCount: rows.length,
        notes: `Not compared: the tab has no "Item Code" column, so none of its ${count(rows.length, 'row')} can be matched.${refNote('Item Master')}`,
      };
    } else {
      let compared = 0;
      let clean = 0;
      let missing = 0;
      let descDiffer = 0;
      let stockDiffer = 0;
      let repeated = 0;
      const seenSourceCodes = new Set<string>();

      for (const row of rows) {
        const code = row[codeIdx] ?? '';
        if (!code) continue;
        compared++;

        const codeUpper = code.toUpperCase();
        if (seenSourceCodes.has(codeUpper)) {
          discrepancies.push({
            tab: 'Item Master',
            key: code,
            field: 'Item Code',
            sourceValue: code,
            erpValue: 'DUPLICATE_ROW',
            type: 'DUPLICATE_IN_SHEET',
            severity: 'MEDIUM',
            recommendation: 'Duplicate row in sheet. ERP preserves the first occurrence.',
          });
          repeated++;
          continue;
        }
        seenSourceCodes.add(codeUpper);

        const dbItem = dbItemMap.get(codeUpper);
        if (!dbItem) {
          discrepancies.push({
            tab: 'Item Master',
            key: code,
            field: 'Item Code',
            sourceValue: code,
            erpValue: null,
            type: 'MISSING_IN_DB',
            severity: 'MEDIUM',
            recommendation: 'Item exists in Source Sheet but missing in ERP database. Can be imported.',
          });
          missing++;
          continue;
        }

        let differs = false;
        const sheetDesc = (descIdx >= 0 ? row[descIdx] ?? '' : '') || (nameIdx >= 0 ? row[nameIdx] ?? '' : '');
        if (sheetDesc && dbItem.item_description && sheetDesc.toLowerCase() !== dbItem.item_description.toLowerCase()) {
          discrepancies.push({
            tab: 'Item Master',
            key: code,
            field: 'Item Description',
            sourceValue: sheetDesc,
            erpValue: dbItem.item_description,
            type: 'VALUE_MISMATCH',
            severity: 'LOW',
            recommendation: 'Minor wording difference between spreadsheet and ERP item description.',
          });
          descDiffer++;
          differs = true;
        }

        const stockCell = stockIdx >= 0 ? row[stockIdx] ?? '' : '';
        if (stockCell !== '') {
          const sheetStock = Number(stockCell);
          const dbStock = Number(dbItem.live_stock_qty);
          if (!isNaN(sheetStock) && Math.abs(sheetStock - dbStock) > 0.001) {
            discrepancies.push({
              tab: 'Item Master',
              key: code,
              field: 'Live Stock (Qty)',
              sourceValue: sheetStock,
              erpValue: dbStock,
              type: 'STOCK_DIFFERENCE',
              severity: 'HIGH',
              recommendation: 'ERP ledger balance differs from sheet. ERP stock is calculated from audited GRN/Issue ledger movements.',
            });
            stockDiffer++;
            differs = true;
          }
        }
        if (!differs) clean++;
      }

      const found = [
        missing > 0 ? `${fmt(missing)} not in the ERP` : '',
        descDiffer > 0 ? `${fmt(descDiffer)} with a different description` : '',
        stockDiffer > 0 ? `${fmt(stockDiffer)} with a different live stock` : '',
        repeated > 0 ? `${fmt(repeated)} repeating a code listed above` : '',
      ].filter(Boolean);
      const itemDiscrepancies = missing + descDiffer + stockDiffer + repeated;
      totalChecked += compared;
      totalMatched += clean;
      tabSummaries['itemMaster'] = {
        tabName: 'Item Master',
        sourceRows: compared,
        dbRows: dbItems.length,
        refRows: refRowsOf('Item Master'),
        status: compared === 0 ? 'INFO' : itemDiscrepancies === 0 ? 'MATCHED' : 'DISCREPANCY',
        discrepanciesCount: itemDiscrepancies,
        notes: (compared === 0
          ? 'The tab holds no item codes, so nothing was compared.'
          : `${count(compared, 'sheet row')} compared by item code: `
            + (found.length > 0 ? `${found.join(', ')}.` : `all in the ERP with the same description${stockIdx >= 0 ? ' and live stock' : ''}.`)
            + (stockIdx < 0 ? ' The tab has no live stock column, so stock was not compared.' : ''))
          + refNote('Item Master'),
      };
    }
  }

  // 2. SUPPLIER MASTER
  const dbSuppliers = await query<{ id: number; supplier_name: string }>(
    'SELECT id, supplier_name FROM suppliers WHERE deleted_at IS NULL',
  );
  const dbSupplierNames = new Set(dbSuppliers.map((s) => s.supplier_name.trim().toLowerCase()));
  const supplierRead = source.get('Supplier Master')!;
  if (supplierRead.error) {
    unread.push('Supplier Master');
    tabSummaries['supplierMaster'] = {
      tabName: 'Supplier Master', sourceRows: 0, dbRows: dbSuppliers.length, refRows: refRowsOf('Supplier Master'),
      status: 'INFO', discrepanciesCount: 0,
      notes: `Not compared: the tab could not be read (${problem(supplierRead.error)}).${refNote('Supplier Master')}`,
    };
  } else {
    let compared = 0;
    let missing = 0;
    for (const row of dataRows(supplierRead.rows)) {
      const name = row[0] ?? '';
      if (!name) continue;
      compared++;
      if (!dbSupplierNames.has(name.toLowerCase())) {
        discrepancies.push({
          tab: 'Supplier Master',
          key: name,
          field: 'Supplier Name',
          sourceValue: name,
          erpValue: null,
          type: 'MISSING_IN_DB',
          severity: 'LOW',
          recommendation: 'Supplier present in Source Sheet but not in ERP.',
        });
        missing++;
      }
    }
    totalChecked += compared;
    totalMatched += compared - missing;
    tabSummaries['supplierMaster'] = {
      tabName: 'Supplier Master',
      sourceRows: compared,
      dbRows: dbSuppliers.length,
      refRows: refRowsOf('Supplier Master'),
      status: compared === 0 ? 'INFO' : missing === 0 ? 'MATCHED' : 'DISCREPANCY',
      discrepanciesCount: missing,
      notes: (compared === 0
        ? 'The tab holds no supplier names, so nothing was compared.'
        : `${count(compared, 'sheet row')} compared by supplier name: ${missing > 0 ? `${fmt(missing)} not in the ERP.` : 'all in the ERP.'}`)
        + refNote('Supplier Master'),
    };
  }

  // 3. PURCHASE INDENT, PURCHASE ORDER AND GRN
  const issueRows = await query<{ sheet_name: string; severity: string; n: number }>(
    `SELECT sheet_name, severity, COUNT(*)::int AS n
       FROM google_sync_errors WHERE resolved_at IS NULL
      GROUP BY sheet_name, severity`,
  );
  const issuesOf = (tab: string): IssueCounts => {
    const counts: IssueCounts = { ERROR: 0, WARNING: 0, CONFLICT: 0 };
    for (const r of issueRows) {
      if (r.sheet_name === tab && (r.severity === 'ERROR' || r.severity === 'WARNING' || r.severity === 'CONFLICT')) {
        counts[r.severity] += Number(r.n);
      }
    }
    return counts;
  };
  const resolveItem = itemResolver(dbItems);
  let openIssues = 0;
  for (const { spec, tab, columns } of docTabs) {
    const issues = issuesOf(tab);
    openIssues += issueTotal(issues);
    const result = await compareDocumentTab(
      spec, tab, source.get(tab)!, refRowsOf(tab), columns, resolveItem, issues, problem,
    );
    if (result.unread) unread.push(tab);
    if (result.summary.notes) result.summary.notes += refNote(tab);
    totalChecked += result.compared;
    totalMatched += result.matched;
    tabSummaries[spec.key] = result.summary;
  }

  // 4. REQUISITION: kept in the ERP; the sheet tab is not where requisitions live.
  const req = await queryOne<{ requisitions: number; lines: number; slips: number }>(
    `SELECT (SELECT COUNT(*)::int FROM requisition_headers) AS requisitions,
            (SELECT COUNT(*)::int FROM requisition_lines) AS lines,
            (SELECT COUNT(*)::int FROM requisition_issues WHERE status = 'POSTED') AS slips`,
  );
  const reqRead = source.get('Requisition')!;
  const reqRows = reqRead.error ? 0 : dataRows(reqRead.rows).length;
  const reqIssues = issueTotal(issuesOf('Requisition'));
  tabSummaries['requisition'] = {
    tabName: 'Requisition',
    sourceRows: reqRows,
    dbRows: Number(req?.requisitions ?? 0),
    refRows: refRowsOf('Requisition'),
    status: 'INFO',
    discrepanciesCount: 0,
    notes: `Requisitions are synchronized from Google Sheets into the ERP, which holds ${count(Number(req?.requisitions ?? 0), 'requisition')} `
      + `with ${count(Number(req?.lines ?? 0), 'line')} and ${count(Number(req?.slips ?? 0), 'posted issue slip')}. `
      + (reqRead.error
        ? `The sheet's Requisition tab could not be read (${problem(reqRead.error)}).`
        : `Source sheet holds ${count(reqRows, 'row')}.`)
      + (reqIssues > 0 ? ` The sync has ${count(reqIssues, 'open issue')} for the tab.` : '')
      + refNote('Requisition'),
  };

  // 5. STOCK LEDGER: the source sheet has none; the replica copies the ERP's.
  const ledger = await query<{ txn_type: string; n: number }>(
    'SELECT txn_type, COUNT(*)::int AS n FROM stock_ledger GROUP BY txn_type ORDER BY txn_type',
  );
  const dbLedgerRows = ledger.reduce((a, r) => a + Number(r.n), 0);
  const ledgerRef = ref.get('Stock Ledger')!;
  const types = ledger.map((r) => `${r.txn_type} ${fmt(Number(r.n))}`).join(', ');
  const ledgerHeld = `The ERP holds ${count(dbLedgerRows, 'stock movement')}${types ? ` (${types})` : ''}`;
  if (ledgerRef.error) {
    unread.push('Stock Ledger');
    tabSummaries['stockLedger'] = {
      tabName: 'Stock Ledger', sourceRows: 0, dbRows: dbLedgerRows, refRows: 0, status: 'INFO', discrepanciesCount: 0,
      notes: `${ledgerHeld}. Not compared: the reference replica's tab could not be read (${problem(ledgerRef.error)}).`,
    };
  } else {
    const refLedgerRows = Math.max(0, ledgerRef.rows.length - 1);
    tabSummaries['stockLedger'] = {
      tabName: 'Stock Ledger',
      sourceRows: 0,
      dbRows: dbLedgerRows,
      refRows: refLedgerRows,
      status: dbLedgerRows === 0 && refLedgerRows === 0 ? 'INFO' : dbLedgerRows === refLedgerRows ? 'MATCHED' : 'DISCREPANCY',
      discrepanciesCount: Math.abs(dbLedgerRows - refLedgerRows),
      notes: `${ledgerHeld}; the reference replica ${count(refLedgerRows, 'row')}. Only the row counts are compared; the source sheet has no stock ledger.`,
    };
  }

  // 6. FORMULA AUDIT
  const formulaAudit = await auditFormulas();

  const compared = Object.values(tabSummaries).filter((s) => s.status !== 'INFO');
  const totalDiscrepancies = compared.reduce((a, s) => a + s.discrepanciesCount, 0);
  // MATCHED needs rows that were compared and matched: a tab not read, or nothing compared
  // at all, is not a match.
  const allMatched = unread.length === 0 && totalChecked > 0 && compared.every((s) => s.status === 'MATCHED');

  return {
    overallStatus: allMatched ? 'MATCHED' : 'DISCREPANCIES_FOUND',
    timestamp: new Date().toISOString(),
    sourceSheetId: sourceId,
    referenceSheetId: refId,
    tabSummaries,
    discrepancies,
    formulaAudit,
    stats: {
      totalChecked,
      totalMatched,
      totalDiscrepancies,
      parityPercentage: totalChecked > 0 ? Math.floor((totalMatched / totalChecked) * 100) : 0,
      openIssues,
    },
  };
}

/**
 * Reconciles master data from Source Spreadsheet to ERP with automatic safety backup.
 * Never touches approved or in-flight transactional documents.
 */
export async function reconcileMasterData(options: {
  dryRun?: boolean;
  confirmBackup?: boolean;
  actor: AuditActor;
}): Promise<{
  dryRun: boolean;
  backupFile?: string;
  itemsProcessed: number;
  itemsInserted: number;
  itemsUpdated: number;
  itemsUnchanged: number;
  suppliersProcessed: number;
  message: string;
}> {
  const { dryRun = true, actor } = options;
  // Before the safety backup: without credentials nothing is read, written or backed up.
  const sheets = getGoogleSheetsClient('The Item Master sheet was not read and nothing was changed.');

  // 1. Read the Item Master first: a tab that cannot be read, or has no item codes, changes
  //    nothing. A failed read used to be taken for an empty tab, after the backup, and
  //    reported as a completed reconciliation.
  const sourceId = env.GOOGLE_SHEET_ID;
  const read = await readTab(sheets, sourceId, 'Item Master');
  if (read.error) {
    throw IntegrationError(`The Item Master tab could not be read, so nothing was changed: ${read.error.split(sourceId).join('the spreadsheet')}`);
  }
  const itemRows = read.rows;
  const header = (itemRows[0] || []).map((h) => text(h).toLowerCase());
  const codeIdx = header.findIndex((h) => h === 'item code');
  const descIdx = header.findIndex((h) => h === 'item description');
  const nameIdx = header.findIndex((h) => h === 'item name');
  const hsnIdx = header.findIndex((h) => h === 'hsn code');
  const qcIdx = header.findIndex((h) => h.includes('qc required'));
  if (codeIdx < 0) {
    throw BusinessRuleError('The Item Master tab has no "Item Code" column, so nothing was changed.');
  }

  let itemsProcessed = 0;
  let itemsInserted = 0;
  let itemsUpdated = 0;
  let itemsUnchanged = 0;
  let backupFilename: string | undefined;

  if (dryRun) {
    const existingCodes = new Set(
      (await query<{ item_code: string }>('SELECT upper(item_code) as item_code FROM items WHERE deleted_at IS NULL'))
        .map((r) => r.item_code),
    );

    for (let r = 1; r < itemRows.length; r++) {
      const row = itemRows[r];
      if (!Array.isArray(row)) continue;
      const code = text(row[codeIdx]);
      if (!code) continue;
      itemsProcessed++;
      if (existingCodes.has(code.toUpperCase())) {
        itemsUpdated++;
      } else {
        itemsInserted++;
      }
    }
  } else {
    // 2. The safety backup, written and read back by the backup service: without one that
    //    passed its check nothing is reconciled. It used to be recorded VERIFIED unchecked.
    let backup: BackupResult;
    try {
      backup = await createBackup({
        kind: 'MANUAL', userId: actor.userId ?? null, actor,
        notes: 'Automatic safety backup before master data reconciliation',
      });
    } catch (err) {
      throw ConflictError(
        'Nothing was reconciled. The current data has to be backed up first, and that backup '
          + `could not be taken: ${(err as Error).message}`,
      );
    }
    if (backup.status !== 'VERIFIED') {
      throw ConflictError(`Nothing was reconciled. The safety backup taken first (${backup.filename}) failed its check. Try again.`);
    }
    backupFilename = backup.filename;

    // 3. Live update inside transaction
    await withTransaction(async (tx) => {
      // p4-writeback: these rows come FROM the sheet; they are not written back to it.
      await tx.query("SELECT set_config('zolex.business_import', 'on', true)");
      for (let r = 1; r < itemRows.length; r++) {
        const row = itemRows[r];
        if (!Array.isArray(row)) continue;
        const code = text(row[codeIdx]);
        if (!code) continue;
        // A blank description keeps the ERP's own; only a new item falls back to its code.
        const desc = (descIdx >= 0 ? text(row[descIdx]) : '') || (nameIdx >= 0 ? text(row[nameIdx]) : '');
        const hsn = hsnIdx >= 0 ? text(row[hsnIdx]) : '';
        // A blank QC cell, or no QC column, says nothing about QC: the item keeps its own
        // setting (null), as in the sync (syncItemRow). It used to be read as "no QC" and
        // switched QC off on every item whose cell was empty.
        const qcCell = qcIdx >= 0 ? text(row[qcIdx]) : '';
        const qcReq = qcCell ? /^(true|1|yes|y)$/i.test(qcCell) : null;

        itemsProcessed++;
        const existing = await tx.query('SELECT id FROM items WHERE upper(item_code) = upper($1) AND deleted_at IS NULL', [code]);
        if (existing.rows.length > 0) {
          const changed = await tx.query(
            `UPDATE items
                SET item_description = COALESCE(NULLIF($2, ''), item_description),
                    hsn_code = COALESCE(NULLIF($3, ''), hsn_code),
                    qc_required = COALESCE($4::boolean, qc_required),
                    updated_at = now()
              WHERE id = $1
                AND (item_description, hsn_code, qc_required) IS DISTINCT FROM
                    (COALESCE(NULLIF($2::text, ''), item_description), COALESCE(NULLIF($3::text, ''), hsn_code),
                     COALESCE($4::boolean, qc_required))
              RETURNING id`,
            [(existing.rows[0] as { id: number }).id, desc, hsn, qcReq],
          );
          if (changed.rows.length > 0) itemsUpdated++;
          else itemsUnchanged++;
        } else {
          await tx.query(
            `INSERT INTO items (item_code, item_description, hsn_code, qc_required, live_stock_qty, is_active)
             VALUES ($1, $2, $3, $4, 0, TRUE)`,
            [code, desc || code, hsn, qcReq ?? false],
          );
          itemsInserted++;
        }
      }
    });

    await audit({
      actor,
      action: 'SYNC',
      entity: 'master_data',
      message: `Master data reconciled from Source Sheet. Backup: ${backupFilename}. Inserted: ${itemsInserted}, Updated: ${itemsUpdated}, Unchanged: ${itemsUnchanged}.`,
    });
  }

  return {
    dryRun,
    backupFile: backupFilename,
    itemsProcessed,
    itemsInserted,
    itemsUpdated,
    itemsUnchanged,
    suppliersProcessed: 0,
    message: dryRun
      ? `Dry run complete. Ready to reconcile ${itemsProcessed} items (${itemsInserted} new, ${itemsUpdated} existing).`
      : `Reconciliation complete. ${itemsInserted} items added, ${itemsUpdated} updated, ${itemsUnchanged} already matched the sheet. `
        + `The safety backup ${backupFilename} was written and checked first.`,
  };
}
