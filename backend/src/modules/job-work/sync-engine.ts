/**
 * Job Work Google Sheets Synchronization & Replica Engine
 * Ingests live data from the 3 source spreadsheets and mirrors to the separate replica database spreadsheet.
 *
 * p2-sec (audit JW-D11, 2026-11-28):
 *  - Each workflow's sheet (its outward and inward tabs) is read first and then applied in ONE
 *    transaction: a failure leaves that workflow exactly as it was (an aborted ingest used to leave
 *    the rows before the failure committed, and each retry re-inserted 263 receipts).
 *  - Dates are real calendar dates (2026-02-30, 31-04-2026, 31-Jun-26 are refused, never sent to
 *    PostgreSQL as a 500), and a required date is never defaulted to today: such a row is rejected
 *    into google_sync_errors with its tab, row and column; an impossible optional date is stored
 *    blank with a WARNING.
 *  - A re-run inserts no duplicate receipt: a blank sheet serial number is numbered within its
 *    receipt, not by its position among all rows.
 *  - The replica writer refuses while Live Sync is OFF; Google is reached only through the key
 *    named by GOOGLE_SERVICE_ACCOUNT_KEY_FILE (no fixed fallback path), and tests inject a reader.
 */
import { google } from 'googleapis';
import { query, txQuery, withTransaction, type Queryable } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { requireGoogleKeyFile } from '../../config/google.js';
import { ConflictError } from '../../core/errors.js';

export const SHEET_TARGETS = {
  conversion: {
    id: '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8',
    outwardTab: 'JW-Outward',
    inwardTab: 'Jw-Inward',
  },
  fms: {
    id: '1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4',
    outwardTab: 'FMS',
    inwardTab: 'New DC-Inward',
  },
  gatePass: {
    id: '1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs',
    outwardTab: 'Returnable Gate Pass FMS',
    inwardTab: 'Receive Item Entries',
  },
  replica: {
    id: '1LVJFBFlFLoJl4s0TOvrr5hPX522ZImiAGOAGAP2OiHw',
  },
};

/** p2-sec: the Sheets client of this module; tests replace it (no test reaches Google). */
type SheetsClient = ReturnType<typeof google.sheets>;
let clientForTests: unknown = null;
export function __setJobWorkSheetsClientForTests(client: unknown): void {
  clientForTests = client;
}

function getGoogleSheetsClient(): SheetsClient {
  if (clientForTests) return clientForTests as SheetsClient;
  // Only the configured key: a fixed fallback path let an isolated copy reach the live sheets (F02).
  const keyFile = requireGoogleKeyFile('The Job Work sheets were not read or written and nothing was changed.');
  const auth = new google.auth.GoogleAuth({
    keyFile,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

/** p2-sec: replaces the Google read (tests supply the rows of each range). */
export type JobWorkSheetReader = (spreadsheetId: string, range: string) => Promise<unknown[][]>;

export interface JobWorkIngestOptions {
  reader?: JobWorkSheetReader;
}

/** What one workflow's ingest did; `rejected` rows are in google_sync_errors. */
export interface JobWorkIngestResult {
  outwardCount: number;
  inwardCount: number;
  rejected: number;
  warnings: number;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  message?: string;
}

async function readRange(opts: JobWorkIngestOptions, spreadsheetId: string, range: string): Promise<unknown[][]> {
  if (opts.reader) return opts.reader(spreadsheetId, range);
  const res = await getGoogleSheetsClient().spreadsheets.values.get({ spreadsheetId, range });
  return (res.data.values || []) as unknown[][];
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** p2-sec: YYYY-MM-DD when y-m-d is a real calendar date (2026-02-30 is not), else null. */
function calendarDate(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  if (d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

export function parseJobWorkDate(raw: unknown): string | null {
  if (!raw) return null;
  // A time after the date ('20/02/2026 10:30:00') is not part of it.
  const s = String(raw).trim().replace(/[ T]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?(\s*[AaPp][Mm])?(Z|[+-]\d{2}:?\d{2})?$/, '').trim();
  if (!s || s.startsWith('#') || s === '—' || s === '-') return null;

  // 1. YYYY-MM-DD or YYYY-DD-MM
  const ymdMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (ymdMatch) {
    const y = Number(ymdMatch[1]);
    let m = Number(ymdMatch[2]);
    let d = Number(ymdMatch[3]);
    if (m > 12 && d <= 12) {
      const tmp = m;
      m = d;
      d = tmp;
    }
    return calendarDate(y, m, d);
  }

  // 2. DD-MM-YY or DD-MM-YYYY (India); MM-DD-YYYY only when the first part cannot be a month day order
  const dmyMatch = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);
  if (dmyMatch) {
    const p1 = Number(dmyMatch[1]);
    const p2 = Number(dmyMatch[2]);
    let year = dmyMatch[3]!;
    if (year.length === 2) year = `20${year}`;
    let day = p1;
    let month = p2;
    if (p1 <= 12 && p2 > 12) {
      day = p2;
      month = p1;
    }
    return calendarDate(Number(year), month, day);
  }

  // 3. DD-MMM-YYYY or DD-MMM-YY (e.g. 15-Mar-2025, 24-Jan-2026, 23-Jan-26)
  const MONTHS: Record<string, number> = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  };
  const mmmMatch = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3,9})[-/ ,]+(\d{2}|\d{4})$/);
  if (mmmMatch) {
    const mon = MONTHS[mmmMatch[2]!.slice(0, 3).toLowerCase()];
    if (!mon) return null;
    let year = mmmMatch[3]!;
    if (year.length === 2) year = `20${year}`;
    return calendarDate(Number(year), mon, Number(mmmMatch[1]));
  }

  // 4. A written-out date with a month name and a four-digit year ('January 24, 2026'). Nothing
  //    else: a bare number such as '5' used to become 2001-05-01. A day the month does not have
  //    is refused (the native parser would roll 'Feb 30 2026' over to 2 March).
  if (/[A-Za-z]{3,}/.test(s) && /\b\d{4}\b/.test(s)) {
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) {
      const dayToken = s.replace(/\b\d{4}\b/, '').match(/\b(\d{1,2})\b/);
      if (dayToken && Number(dayToken[1]) !== dt.getDate()) return null;
      return calendarDate(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
    }
  }

  return null;
}

export function parseJobWorkNum(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  const s = String(raw).trim().replace(/,/g, '');
  if (!s || s.startsWith('#') || s === '—' || s === '-') return 0;
  const n = Number(s);
  return Number.isNaN(n) ? 0 : n;
}

export function strVal(val: unknown): string {
  if (val === null || val === undefined) return '';
  const s = String(val).trim();
  return s.startsWith('#') ? '' : s;
}

/* ── p2-sec: rows refused or warned about, recorded in google_sync_errors ─────────────────────── */

interface JobWorkIssue {
  sheet: string; row: number | null; column: string | null; key: string | null;
  severity: 'ERROR' | 'WARNING'; code: string; message: string; raw?: string | null;
}

/** The sheet name a Job Work tab's issues are recorded under (distinct from the business sheets). */
export const jobWorkIssueSheet = (tab: string) => `Job Work: ${tab}`;

/** A row's date cells: required ones refuse the row when blank or impossible; optional ones warn. */
function dateReader(issues: JobWorkIssue[], sheet: string, row: number, key: string | null) {
  let ok = true;
  const read = (raw: unknown, column: string, required: boolean): string | null => {
    const text = raw === null || raw === undefined ? '' : String(raw).trim();
    const value = parseJobWorkDate(text);
    if (value) return value;
    const blank = !text || text.startsWith('#') || text === '—' || text === '-';
    if (required) {
      ok = false;
      issues.push({
        sheet, row, column, key, severity: 'ERROR', code: blank ? 'DATE_REQUIRED' : 'INVALID_DATE', raw: text || null,
        message: blank
          ? `${column} is required and is blank; the row was not imported.`
          : `${column} "${text}" is not a real calendar date; the row was not imported. Correct the cell in the sheet.`,
      });
    } else if (!blank) {
      issues.push({
        sheet, row, column, key, severity: 'WARNING', code: 'INVALID_DATE', raw: text,
        message: `${column} "${text}" is not a real calendar date; it was left blank. Correct the cell in the sheet.`,
      });
    }
    return null;
  };
  return { read, ok: () => ok };
}

/**
 * Records this run's issues for the given tabs: one open issue per tab, row, code and key (an issue
 * still open is not recorded again), and closes the open issues of those tabs that the run no longer
 * reports. Inside the workflow's transaction, so it commits with the rows it describes.
 */
async function recordJobWorkIssues(tx: Queryable, sheets: string[], issues: JobWorkIssue[], closeVanished = true): Promise<void> {
  const keyOf = (code: string, row: number | null, key: string | null) => `${code}|${row ?? ''}|${key ?? ''}`;
  const open = await txQuery<{ id: number; sheet_name: string; error_code: string; row_number: number | null; business_key: string | null }>(
    tx,
    `SELECT id, sheet_name, error_code, row_number, business_key FROM google_sync_errors
      WHERE sheet_name = ANY($1::text[]) AND resolved_at IS NULL`,
    [sheets],
  );
  const openKeys = new Set(open.map((o) => `${o.sheet_name}#${keyOf(o.error_code, o.row_number, o.business_key)}`));
  const current = new Set(issues.map((i) => `${i.sheet}#${keyOf(i.code, i.row, i.key)}`));
  for (const i of issues) {
    const k = `${i.sheet}#${keyOf(i.code, i.row, i.key)}`;
    if (openKeys.has(k)) continue;
    openKeys.add(k);
    await tx.query(
      `INSERT INTO google_sync_errors (job_id, sheet_name, row_number, column_name, business_key, severity, error_code, error_message, raw_value)
       VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8)`,
      [i.sheet, i.row, i.column, i.key, i.severity, i.code, i.message, i.raw ?? null],
    );
  }
  // A failed run evaluated no row: the issues it did not report stay open.
  if (!closeVanished) return;
  const gone = open.filter((o) => !current.has(`${o.sheet_name}#${keyOf(o.error_code, o.row_number, o.business_key)}`)).map((o) => Number(o.id));
  if (gone.length > 0) {
    await tx.query(
      `UPDATE google_sync_errors SET resolved_at = now(), resolution = 'No longer reported by the Job Work ingest: the sheet row has changed.'
        WHERE id = ANY($1::bigint[])`,
      [gone],
    );
  }
}

/**
 * Applies one workflow in a single transaction. A database failure rolls the whole workflow back
 * and is recorded as one SHEET_FAILED issue; it never leaves part of the sheet applied.
 */
async function applyWorkflow(
  name: string, sheets: string[], issues: JobWorkIssue[],
  apply: (tx: Queryable) => Promise<{ outwardCount: number; inwardCount: number }>,
): Promise<JobWorkIngestResult> {
  const rejected = issues.filter((i) => i.severity === 'ERROR').length;
  const warnings = issues.length - rejected;
  try {
    const counts = await withTransaction(async (tx) => {
      const c = await apply(tx);
      await recordJobWorkIssues(tx, sheets, issues);
      return c;
    });
    logger.info(`Ingested ${name}: ${counts.outwardCount} outward rows, ${counts.inwardCount} inward rows, ${rejected} rejected`);
    return { ...counts, rejected, warnings, status: rejected > 0 ? 'PARTIAL' : 'SUCCESS' };
  } catch (err) {
    const message = `${name}: nothing was changed, the ingest stopped at a database error: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(`Job Work ingest failed for ${name}`, { error: err instanceof Error ? err.message : String(err) });
    await withTransaction((tx) => recordJobWorkIssues(tx, [sheets[0]!], [{
      sheet: sheets[0]!, row: null, column: null, key: null, severity: 'ERROR', code: 'SHEET_FAILED', message,
    }], false)).catch(() => undefined);
    return { outwardCount: 0, inwardCount: 0, rejected, warnings, status: 'FAILED', message };
  }
}

/** Numbers a blank sheet serial number within its receipt: the same on every run, whatever moves around it. */
function serialWithin() {
  const seen = new Map<string, number>();
  return (key: string, fromSheet: number): number => {
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return fromSheet || n;
  };
}

/** 1. Ingest Conversion & Moulding */
export async function ingestConversionSheet(opts: JobWorkIngestOptions = {}): Promise<JobWorkIngestResult> {
  const spreadsheetId = SHEET_TARGETS.conversion.id;
  const outSheet = jobWorkIssueSheet(SHEET_TARGETS.conversion.outwardTab);
  const inSheet = jobWorkIssueSheet(SHEET_TARGETS.conversion.inwardTab);
  logger.info('Starting Ingest: Conversion & Moulding');

  // Outward: header at row 5, data from row 6. Inward: header at row 2, data from row 3.
  const outRows = await readRange(opts, spreadsheetId, `'${SHEET_TARGETS.conversion.outwardTab}'!A6:U2000`);
  const inRows = await readRange(opts, spreadsheetId, `'${SHEET_TARGETS.conversion.inwardTab}'!A3:Q2000`);
  const issues: JobWorkIssue[] = [];

  // Columns: 0 Custom Ref, 1 Outward Date, 2 Challan No, 3 Vendor, 4 Category, 5 Process Category,
  // 6 Item Code, 7 Item Name, 8 Outward Weight/Qty, 9 Units, 10 Status, 17 Month, 20 Email Sent.
  const outward = outRows.flatMap((row, i) => {
    const challanNo = strVal(row[2]);
    if (!challanNo) return [];
    const dates = dateReader(issues, outSheet, 6 + i, challanNo);
    const outDate = dates.read(row[1], 'Outward Date', true);
    if (!dates.ok()) return [];
    const itemCode = strVal(row[6]);
    return [[
      challanNo, outDate, strVal(row[3]) || 'Unknown Vendor', strVal(row[4]) || 'Conversion Job Work', strVal(row[5]),
      itemCode, strVal(row[7]) || itemCode || 'Job Work Item', parseJobWorkNum(row[8]), strVal(row[9]) || 'Kg',
      strVal(row[10]) || 'Open', strVal(row[17]), strVal(row[20]).toLowerCase() === 'email sent', strVal(row[0]),
    ]];
  });

  // Columns: 1 Received Sr No, 2 Receipt No, 3 Receipt Date, 4 Invoice No, 5 Vendor, 6 Challan No,
  // 7 Item Code, 8 Item Name, 9 Net Weight/Qty, 10 Units, 11 Outward Date ref, 12 Lead time, 13 Month,
  // 14 RM Test Certificate, 15 QC Required.
  const serial = serialWithin();
  const inward = inRows.flatMap((row, i) => {
    const receiptNo = strVal(row[2]);
    const challanNo = strVal(row[6]);
    if (!receiptNo || !challanNo) return [];
    const dates = dateReader(issues, inSheet, 3 + i, receiptNo);
    const receiptDate = dates.read(row[3], 'Receipt Date', true);
    if (!dates.ok()) return [];
    const itemCode = strVal(row[7]);
    return [{
      challanNo,
      values: [
        challanNo, serial(`${receiptNo}|${challanNo}`, parseJobWorkNum(row[1])), receiptNo, receiptDate,
        strVal(row[4]), strVal(row[5]) || 'Unknown Vendor', itemCode, strVal(row[8]) || itemCode || 'Inward Item',
        parseJobWorkNum(row[9]), strVal(row[10]) || 'Kg', strVal(row[11]), parseJobWorkNum(row[12]), strVal(row[13]),
        strVal(row[14]), strVal(row[15]).toLowerCase() === 'yes',
      ],
    }];
  });

  return applyWorkflow('Conversion & Moulding', [outSheet, inSheet], issues, async (tx) => {
    for (const v of outward) {
      await tx.query(
        `INSERT INTO jw_conversion_outward (
          challan_no, outward_date, vendor_name, category, process_category,
          item_code, item_name, outward_qty, uom, status, month,
          email_sent, custom_ref, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
        ON CONFLICT (challan_no) DO UPDATE SET
          outward_date = EXCLUDED.outward_date,
          -- p3-jw: a supplier link (set by the audited linking tool) stays while the sheet keeps the
          -- same job worker name; a renamed job worker is unlinked, never printed under the old record.
          supplier_id = CASE WHEN supplier_name_key(jw_conversion_outward.vendor_name) = supplier_name_key(EXCLUDED.vendor_name)
                             THEN jw_conversion_outward.supplier_id END,
          supplier_link_method = CASE WHEN supplier_name_key(jw_conversion_outward.vendor_name) = supplier_name_key(EXCLUDED.vendor_name)
                             THEN jw_conversion_outward.supplier_link_method END,
          vendor_name = EXCLUDED.vendor_name,
          category = EXCLUDED.category,
          process_category = EXCLUDED.process_category,
          item_code = EXCLUDED.item_code,
          item_name = EXCLUDED.item_name,
          outward_qty = EXCLUDED.outward_qty,
          uom = EXCLUDED.uom,
          status = EXCLUDED.status,
          month = EXCLUDED.month,
          email_sent = EXCLUDED.email_sent,
          custom_ref = EXCLUDED.custom_ref,
          updated_at = NOW()`,
        v,
      );
    }
    for (const r of inward) {
      // Linked to its outward challan when the ERP has it.
      const out = await txQuery<{ id: string }>(tx, 'SELECT id FROM jw_conversion_outward WHERE challan_no = $1 LIMIT 1', [r.challanNo]);
      await tx.query(
        `INSERT INTO jw_conversion_inward (
          outward_id, challan_no, received_sr_no, receipt_no, receipt_date,
          invoice_no, vendor_name, item_code, item_name, received_qty,
          uom, outward_date_ref, lead_time, month, rm_test_cert_status,
          qc_required, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW())
        ON CONFLICT (receipt_no, received_sr_no, challan_no) DO UPDATE SET
          outward_id = EXCLUDED.outward_id,
          receipt_date = EXCLUDED.receipt_date,
          invoice_no = EXCLUDED.invoice_no,
          vendor_name = EXCLUDED.vendor_name,
          item_code = EXCLUDED.item_code,
          item_name = EXCLUDED.item_name,
          received_qty = EXCLUDED.received_qty,
          uom = EXCLUDED.uom,
          outward_date_ref = EXCLUDED.outward_date_ref,
          lead_time = EXCLUDED.lead_time,
          month = EXCLUDED.month,
          rm_test_cert_status = EXCLUDED.rm_test_cert_status,
          qc_required = EXCLUDED.qc_required,
          updated_at = NOW()`,
        [out[0]?.id || null, ...r.values],
      );
    }
    return { outwardCount: outward.length, inwardCount: inward.length };
  });
}

/** 2. Ingest Outsourced Process Management (FMS) */
export async function ingestFmsSheet(opts: JobWorkIngestOptions = {}): Promise<JobWorkIngestResult> {
  const spreadsheetId = SHEET_TARGETS.fms.id;
  const outSheet = jobWorkIssueSheet(SHEET_TARGETS.fms.outwardTab);
  const inSheet = jobWorkIssueSheet(SHEET_TARGETS.fms.inwardTab);
  logger.info('Starting Ingest: Outsourced FMS');

  // FMS: header at row 7, data from row 8. New DC-Inward: header at row 2, data from row 3.
  const outRows = await readRange(opts, spreadsheetId, `'${SHEET_TARGETS.fms.outwardTab}'!A8:AK2000`);
  const inRows = await readRange(opts, spreadsheetId, `'${SHEET_TARGETS.fms.inwardTab}'!A3:N2000`);
  const issues: JobWorkIssue[] = [];

  // Columns: 0 DC No, 1 Unique Code, 2 Sr No, 3 Date, 4 Requested By, 5 Department, 6 Group, 7 Process,
  // 8 Item Name, 9 Item Details, 10 Qty (Nos), 11 Weight (Kg), 12 Material Type, 13 Drawing Required,
  // 14 Drawing Plan Date, 15 Drawing Actual Date, 16 Drawing Link, 17 Drawing Status, 18 Purchase Plan
  // Date, 19 Purchase Actual Date, 20 Vendor, 21 Vendor Status, 22 Transport, 23 Issue Plan Date,
  // 24 Issue Actual Date, 25 Physical Qty, 26 Physical Kg, 27 Issued By, 28 Delivery Challan No,
  // 29 Issue Remarks, 30 Issue Status, 31 Item Verification, 32 Verification Remarks.
  const outward = outRows.flatMap((row, i) => {
    const uniqueCode = strVal(row[1]);
    const dcNo = strVal(row[0]) || strVal(row[28]);
    const itemName = strVal(row[8]);
    if (!uniqueCode || uniqueCode.startsWith('-') || !dcNo || dcNo === 'DC-UNKNOWN' || !itemName) return [];
    const dates = dateReader(issues, outSheet, 8 + i, uniqueCode);
    const entryDate = dates.read(row[3], 'Date', true);
    const drawingPlanDate = dates.read(row[14], 'Drawing Approval Plan Date', false);
    const drawingActualDate = dates.read(row[15], 'Drawing Approval Actual Date', false);
    const purchasePlanDate = dates.read(row[18], 'Purchase Approval Plan Date', false);
    const purchaseActualDate = dates.read(row[19], 'Purchase Approval Actual Date', false);
    const issuePlanDate = dates.read(row[23], 'Issue Plan Date', false);
    const issueActualDate = dates.read(row[24], 'Issue Actual Date', false);
    if (!dates.ok()) return [];
    return [[
      dcNo, uniqueCode, parseJobWorkNum(row[2]) || 1, entryDate, strVal(row[4]),
      strVal(row[5]), strVal(row[6]), strVal(row[7]), itemName, strVal(row[9]),
      parseJobWorkNum(row[10]), parseJobWorkNum(row[11]), strVal(row[12]), strVal(row[13]).toLowerCase() === 'yes',
      drawingPlanDate, drawingActualDate, strVal(row[16]), strVal(row[17]) || 'Completed',
      purchasePlanDate, purchaseActualDate, strVal(row[20]), strVal(row[21]) || 'Completed',
      strVal(row[22]), issuePlanDate, issueActualDate, parseJobWorkNum(row[25]), parseJobWorkNum(row[26]),
      strVal(row[27]), strVal(row[28]) || dcNo, strVal(row[29]), strVal(row[30]) || 'Completed',
      strVal(row[31]) || 'Yes', strVal(row[32]),
    ]];
  });

  // Columns: 0 Unique Code, 1 Received Sr No, 2 Receipt No, 3 Receipt Date, 4 Invoice No, 5 Vendor,
  // 6 Delivery Challan No, 7 Item Code, 8 Item Name, 9 Qty, 10 Net Weight, 11 Units, 12 Amount, 13 Remarks.
  const serial = serialWithin();
  const inward = inRows.flatMap((row, i) => {
    const uniqueCode = strVal(row[0]);
    const receiptNo = strVal(row[2]);
    if (!uniqueCode || uniqueCode.startsWith('-') || !receiptNo) return [];
    const dates = dateReader(issues, inSheet, 3 + i, receiptNo);
    const receiptDate = dates.read(row[3], 'Receipt Date', true);
    if (!dates.ok()) return [];
    return [{
      uniqueCode,
      values: [
        uniqueCode, serial(`${receiptNo}|${uniqueCode}`, parseJobWorkNum(row[1])), receiptNo, receiptDate,
        strVal(row[4]), strVal(row[5]), strVal(row[6]), strVal(row[7]), strVal(row[8]) || uniqueCode,
        parseJobWorkNum(row[9]), parseJobWorkNum(row[10]), strVal(row[11]) || 'Qty', parseJobWorkNum(row[12]), strVal(row[13]),
      ],
    }];
  });

  return applyWorkflow('Outsourced FMS', [outSheet, inSheet], issues, async (tx) => {
    for (const v of outward) {
      await tx.query(
        `INSERT INTO jw_fms_outward (
          dc_no, unique_code, sr_no, entry_date, requested_by,
          department, group_name, process_name, item_name, item_details,
          qty_nos, weight_kg, material_type, drawing_required,
          drawing_plan_date, drawing_actual_date, drawing_link, drawing_status,
          purchase_plan_date, purchase_actual_date, vendor_name, vendor_status,
          transport_details, issue_plan_date, issue_actual_date, physical_qty, physical_kg,
          issued_by, delivery_challan_no, issue_remarks, issue_status,
          item_verification, verification_remarks, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23, $24, $25, $26, $27,
          $28, $29, $30, $31, $32, $33, NOW()
        )
        ON CONFLICT (unique_code) DO UPDATE SET
          dc_no = EXCLUDED.dc_no,
          sr_no = EXCLUDED.sr_no,
          entry_date = EXCLUDED.entry_date,
          requested_by = EXCLUDED.requested_by,
          department = EXCLUDED.department,
          group_name = EXCLUDED.group_name,
          process_name = EXCLUDED.process_name,
          item_name = EXCLUDED.item_name,
          item_details = EXCLUDED.item_details,
          qty_nos = EXCLUDED.qty_nos,
          weight_kg = EXCLUDED.weight_kg,
          material_type = EXCLUDED.material_type,
          drawing_required = EXCLUDED.drawing_required,
          drawing_plan_date = EXCLUDED.drawing_plan_date,
          drawing_actual_date = EXCLUDED.drawing_actual_date,
          drawing_link = EXCLUDED.drawing_link,
          drawing_status = EXCLUDED.drawing_status,
          purchase_plan_date = EXCLUDED.purchase_plan_date,
          purchase_actual_date = EXCLUDED.purchase_actual_date,
          supplier_id = CASE WHEN supplier_name_key(jw_fms_outward.vendor_name) = supplier_name_key(EXCLUDED.vendor_name)
                             THEN jw_fms_outward.supplier_id END,
          supplier_link_method = CASE WHEN supplier_name_key(jw_fms_outward.vendor_name) = supplier_name_key(EXCLUDED.vendor_name)
                             THEN jw_fms_outward.supplier_link_method END,
          vendor_name = EXCLUDED.vendor_name,
          vendor_status = EXCLUDED.vendor_status,
          transport_details = EXCLUDED.transport_details,
          issue_plan_date = EXCLUDED.issue_plan_date,
          issue_actual_date = EXCLUDED.issue_actual_date,
          physical_qty = EXCLUDED.physical_qty,
          physical_kg = EXCLUDED.physical_kg,
          issued_by = EXCLUDED.issued_by,
          delivery_challan_no = EXCLUDED.delivery_challan_no,
          issue_remarks = EXCLUDED.issue_remarks,
          issue_status = EXCLUDED.issue_status,
          item_verification = EXCLUDED.item_verification,
          verification_remarks = EXCLUDED.verification_remarks,
          updated_at = NOW()`,
        v,
      );
    }
    for (const r of inward) {
      const out = await txQuery<{ id: string }>(tx, 'SELECT id FROM jw_fms_outward WHERE unique_code = $1 LIMIT 1', [r.uniqueCode]);
      await tx.query(
        `INSERT INTO jw_fms_inward (
          fms_outward_id, unique_code, received_sr_no, receipt_no, receipt_date,
          invoice_no, vendor_name, delivery_challan_no, item_code, item_name,
          received_qty, net_weight, uom, amount, remarks, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
        ON CONFLICT (receipt_no, unique_code, received_sr_no) DO UPDATE SET
          fms_outward_id = EXCLUDED.fms_outward_id,
          receipt_date = EXCLUDED.receipt_date,
          invoice_no = EXCLUDED.invoice_no,
          vendor_name = EXCLUDED.vendor_name,
          delivery_challan_no = EXCLUDED.delivery_challan_no,
          item_code = EXCLUDED.item_code,
          item_name = EXCLUDED.item_name,
          received_qty = EXCLUDED.received_qty,
          net_weight = EXCLUDED.net_weight,
          uom = EXCLUDED.uom,
          amount = EXCLUDED.amount,
          remarks = EXCLUDED.remarks,
          updated_at = NOW()`,
        [out[0]?.id || null, ...r.values],
      );
    }
    return { outwardCount: outward.length, inwardCount: inward.length };
  });
}

/** 3. Ingest Returnable Gate Pass */
export async function ingestGatePassSheet(opts: JobWorkIngestOptions = {}): Promise<JobWorkIngestResult> {
  const spreadsheetId = SHEET_TARGETS.gatePass.id;
  const outSheet = jobWorkIssueSheet(SHEET_TARGETS.gatePass.outwardTab);
  const inSheet = jobWorkIssueSheet(SHEET_TARGETS.gatePass.inwardTab);
  logger.info('Starting Ingest: Returnable Gate Pass');

  // Gate passes: header at row 8, data from row 9. Receive Item Entries: header at row 1, data from row 2.
  const outRows = await readRange(opts, spreadsheetId, `'${SHEET_TARGETS.gatePass.outwardTab}'!A9:AF2000`);
  const inRows = await readRange(opts, spreadsheetId, `'${SHEET_TARGETS.gatePass.inwardTab}'!A2:I2000`);
  const issues: JobWorkIssue[] = [];

  // Columns: 0 Gate Pass No, 1 Sr No, 2 Unique Code, 3 Item Entry Date, 4 Item Description, 5 Item
  // Details, 6 Issue Qty, 7 Unit, 8 Department, 9 Purpose / Remarks, 10 Plan Date, 11 Actual Date,
  // 12 Supplier, 13 Transport, 14 Gate Pass No (verify), 15 Gate Pass Issue Date, 16 Qty Verification,
  // 17 Item Qty Verification, 18 Remarks, 26 Issue Status, 28 Closure Status, 30 Max Date, 31 Lead Time.
  const outward = outRows.flatMap((row, i) => {
    const uniqueCode = strVal(row[2]);
    const gatePassNo = strVal(row[0]) || strVal(row[14]);
    const itemDesc = strVal(row[4]);
    if (!uniqueCode || uniqueCode.startsWith('-') || uniqueCode === '-' || !gatePassNo || gatePassNo === 'RGO-UNKNOWN' || !itemDesc) return [];
    const dates = dateReader(issues, outSheet, 9 + i, uniqueCode);
    const entryDate = dates.read(row[3], 'Item Entry Date', true);
    const planDate = dates.read(row[10], 'Plan Date', false);
    const actualDate = dates.read(row[11], 'Actual Date', false);
    const issueDate = dates.read(row[15], 'Gate Pass Issue Date', false);
    const maxDate = dates.read(row[30], 'Max Date', false);
    if (!dates.ok()) return [];
    return [[
      gatePassNo, parseJobWorkNum(row[1]) || 1, uniqueCode, entryDate, itemDesc,
      strVal(row[5]), parseJobWorkNum(row[6]) || 1, strVal(row[7]) || 'Nos', strVal(row[8]), strVal(row[9]),
      planDate, actualDate, strVal(row[12]), strVal(row[13]), issueDate,
      parseJobWorkNum(row[16]), parseJobWorkNum(row[17]), strVal(row[18]), strVal(row[26]) || 'Open', strVal(row[28]) || 'Open',
      maxDate, parseJobWorkNum(row[31]),
    ]];
  });

  // Columns: 0 Unique Code, 1 Ref No (Receipt No), 2 Receive Date, 3 Invoice No, 4 Supplier,
  // 5 Gate Pass No, 6 Item Description, 7 Receive Qty, 8 Remarks.
  const inward = inRows.flatMap((row, i) => {
    const uniqueCode = strVal(row[0]);
    const receiptNo = strVal(row[1]);
    if (!uniqueCode || uniqueCode.startsWith('-') || uniqueCode === '-' || !receiptNo) return [];
    const dates = dateReader(issues, inSheet, 2 + i, receiptNo);
    const receiveDate = dates.read(row[2], 'Receive Date', true);
    if (!dates.ok()) return [];
    return [{
      uniqueCode,
      values: [
        uniqueCode, receiptNo, receiveDate, strVal(row[3]), strVal(row[4]),
        strVal(row[5]), strVal(row[6]), parseJobWorkNum(row[7]), strVal(row[8]),
      ],
    }];
  });

  return applyWorkflow('Returnable Gate Pass', [outSheet, inSheet], issues, async (tx) => {
    for (const v of outward) {
      await tx.query(
        `INSERT INTO jw_gate_pass_outward (
          gate_pass_no, sr_no, unique_code, item_entry_date, item_description,
          item_details, issue_qty, uom, department_name, purpose_remarks,
          plan_date, actual_date, supplier_name, transport_details, gate_pass_issue_date,
          qty_verification, item_qty_verification, remarks, issue_status, closure_status,
          max_date, lead_time, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
          $21, $22, NOW()
        )
        ON CONFLICT (unique_code) DO UPDATE SET
          gate_pass_no = EXCLUDED.gate_pass_no,
          sr_no = EXCLUDED.sr_no,
          item_entry_date = EXCLUDED.item_entry_date,
          item_description = EXCLUDED.item_description,
          item_details = EXCLUDED.item_details,
          issue_qty = EXCLUDED.issue_qty,
          uom = EXCLUDED.uom,
          department_name = EXCLUDED.department_name,
          purpose_remarks = EXCLUDED.purpose_remarks,
          plan_date = EXCLUDED.plan_date,
          actual_date = EXCLUDED.actual_date,
          supplier_id = CASE WHEN supplier_name_key(jw_gate_pass_outward.supplier_name) = supplier_name_key(EXCLUDED.supplier_name)
                             THEN jw_gate_pass_outward.supplier_id END,
          supplier_link_method = CASE WHEN supplier_name_key(jw_gate_pass_outward.supplier_name) = supplier_name_key(EXCLUDED.supplier_name)
                             THEN jw_gate_pass_outward.supplier_link_method END,
          supplier_name = EXCLUDED.supplier_name,
          transport_details = EXCLUDED.transport_details,
          gate_pass_issue_date = EXCLUDED.gate_pass_issue_date,
          qty_verification = EXCLUDED.qty_verification,
          item_qty_verification = EXCLUDED.item_qty_verification,
          remarks = EXCLUDED.remarks,
          issue_status = EXCLUDED.issue_status,
          closure_status = EXCLUDED.closure_status,
          max_date = EXCLUDED.max_date,
          lead_time = EXCLUDED.lead_time,
          updated_at = NOW()`,
        v,
      );
    }
    for (const r of inward) {
      const out = await txQuery<{ id: string }>(tx, 'SELECT id FROM jw_gate_pass_outward WHERE unique_code = $1 LIMIT 1', [r.uniqueCode]);
      await tx.query(
        `INSERT INTO jw_gate_pass_inward (
          gate_pass_outward_id, unique_code, receipt_no, receive_date, invoice_no,
          supplier_name, gate_pass_no, item_description, receive_qty, remarks, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
        ON CONFLICT (receipt_no, unique_code) DO UPDATE SET
          gate_pass_outward_id = EXCLUDED.gate_pass_outward_id,
          receive_date = EXCLUDED.receive_date,
          invoice_no = EXCLUDED.invoice_no,
          supplier_name = EXCLUDED.supplier_name,
          gate_pass_no = EXCLUDED.gate_pass_no,
          item_description = EXCLUDED.item_description,
          receive_qty = EXCLUDED.receive_qty,
          remarks = EXCLUDED.remarks,
          updated_at = NOW()`,
        [out[0]?.id || null, ...r.values],
      );
    }
    return { outwardCount: outward.length, inwardCount: inward.length };
  });
}

/** 4. Ingest All 3 Workflows (each in its own transaction). */
export async function ingestAllJobWorkSheets(opts: JobWorkIngestOptions = {}) {
  const conv = await ingestConversionSheet(opts);
  const fms = await ingestFmsSheet(opts);
  const gp = await ingestGatePassSheet(opts);
  return { conversion: conv, fms, gatePass: gp };
}

/** p2-sec: Live Sync (google_sync.enabled), the switch every Google write obeys. */
export async function isLiveSyncOn(): Promise<boolean> {
  const rows = await query<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'google_sync.enabled'");
  return rows[0]?.value === true || rows[0]?.value === 'true';
}

/** 5. Mirror / Sync ERP Data to Separate Database Sheet (Replica) */
export async function syncToReplicaSheet() {
  // p2-sec: a write to Google while Live Sync is OFF is refused (409), whoever asks.
  if (!(await isLiveSyncOn())) {
    throw ConflictError('Google Sheets Live Sync is switched OFF, so nothing is written to the Job Work replica spreadsheet. Switch Live Sync ON first.');
  }
  const sheets = getGoogleSheetsClient();
  const spreadsheetId = SHEET_TARGETS.replica.id;

  logger.info(`Mirroring Job Work to Replica Sheet: ${spreadsheetId}`);

  // Ensure tabs exist in replica spreadsheet
  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const existingSheetTitles = new Set(meta.data.sheets?.map((s) => s.properties?.title) || []);

  const requiredTabs = [
    'JW-Outward',
    'JW-Inward',
    'FMS',
    'New DC-Inward',
    'Returnable Gate Pass FMS',
    'Receive Item Entries',
  ];

  const addRequests: any[] = [];
  for (const tab of requiredTabs) {
    if (!existingSheetTitles.has(tab)) {
      addRequests.push({ addSheet: { properties: { title: tab } } });
    }
  }

  if (addRequests.length > 0) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: addRequests },
    });
    logger.info(`Added missing tabs to replica sheet: ${addRequests.map((r) => r.addSheet.properties.title).join(', ')}`);
  }

  // 1. Export JW-Outward
  const outRows = await query<any>('SELECT * FROM v_jw_conversion_balance ORDER BY outward_date DESC');
  const convOutHeaders = [
    'Outward Date', 'Job Work Out & Delivery Challan No.', 'Vendor Name.', 'Job Work Categories',
    'Process Categories', 'Item Code', 'Item Name', 'Outward Weight/Qty', 'Units',
    'Status', 'Total Quantity Received', 'Total Quantity Pending', 'Burning Loss (Auto-Calculated)', 'Elapsed Days', 'Remarks',
  ];
  const convOutData = [
    convOutHeaders,
    ...outRows.map((r: any) => [
      r.outward_date, r.challan_no, r.vendor_name, r.category,
      r.process_category, r.item_code, r.item_name, r.outward_qty, r.uom,
      r.computed_status, r.total_received_qty, r.pending_qty, r.burning_loss, r.elapsed_days, r.remarks,
    ]),
  ];
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'JW-Outward'!A1:O${convOutData.length}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: convOutData },
  });

  // 2. Export JW-Inward
  const inRows = await query<any>('SELECT * FROM jw_conversion_inward ORDER BY receipt_date DESC');
  const convInHeaders = [
    'Received Sr No.', 'Receipt No.', 'Receipt Date', 'Invoice No.', 'Vendor Name.',
    'Job Work Out & Delivery Challan No.', 'Item Code', 'Item Name', 'Net Weight/Qty',
    'Units', 'Outward Date Ref', 'Lead Time', 'RM Test Cert', 'QC Required', 'Remarks',
  ];
  const convInData = [
    convInHeaders,
    ...inRows.map((r: any) => [
      r.received_sr_no, r.receipt_no, r.receipt_date, r.invoice_no, r.vendor_name,
      r.challan_no, r.item_code, r.item_name, r.received_qty,
      r.uom, r.outward_date_ref, r.lead_time, r.rm_test_cert_status, r.qc_required ? 'Yes' : 'No', r.remarks,
    ]),
  ];
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'JW-Inward'!A1:O${convInData.length}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: convInData },
  });

  // 3. Export FMS Outward
  const fmsRows = await query<any>('SELECT * FROM v_jw_fms_balance ORDER BY entry_date DESC');
  const fmsHeaders = [
    'DC No', 'Unique Code', 'Sr No', 'Date', 'Requested By', 'Department', 'Group', 'Process',
    'Item Name', 'Item Details', 'Qty (Nos)', 'Weight (Kg)', 'Material Type', 'Vendor Name',
    'Drawing Status', 'Vendor Status', 'Issue Status', 'Physical Qty', 'Physical Kg',
    'Delivery Challan No', 'Total Received Qty', 'Total Received Weight', 'Pending Qty', 'Pending Weight', 'Status',
  ];
  const fmsData = [
    fmsHeaders,
    ...fmsRows.map((r: any) => [
      r.dc_no, r.unique_code, r.sr_no, r.entry_date, r.requested_by, r.department, r.group_name, r.process_name,
      r.item_name, r.item_details, r.qty_nos, r.weight_kg, r.material_type, r.vendor_name,
      r.drawing_status, r.vendor_status, r.issue_status, r.physical_qty, r.physical_kg,
      r.delivery_challan_no, r.total_received_qty, r.total_received_weight, r.pending_qty, r.pending_weight, r.computed_status,
    ]),
  ];
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'FMS'!A1:Y${fmsData.length}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: fmsData },
  });

  // 4. Export FMS Inward
  const fmsInRows = await query<any>('SELECT * FROM jw_fms_inward ORDER BY receipt_date DESC');
  const fmsInHeaders = [
    'Unique Code', 'Received Sr No.', 'Receipt No.', 'Receipt Date', 'Invoice No', 'Vendor Name',
    'Delivery Challan No', 'Item Code', 'Item Name', 'Qty (Nos)', 'Net Weight (Kg)', 'Units', 'Amount', 'Remarks',
  ];
  const fmsInData = [
    fmsInHeaders,
    ...fmsInRows.map((r: any) => [
      r.unique_code, r.received_sr_no, r.receipt_no, r.receipt_date, r.invoice_no, r.vendor_name,
      r.delivery_challan_no, r.item_code, r.item_name, r.received_qty, r.net_weight, r.uom, r.amount, r.remarks,
    ]),
  ];
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'New DC-Inward'!A1:N${fmsInData.length}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: fmsInData },
  });

  // 5. Export Gate Pass Outward
  const gpRows = await query<any>('SELECT * FROM v_jw_gate_pass_balance ORDER BY item_entry_date DESC');
  const gpHeaders = [
    'Gate Pass No', 'Sr No', 'Unique Code', 'Item Entry Date', 'Item Description', 'Issue Qty',
    'Unit', 'Department Name', 'Purpose / Remarks', 'Supplier Name', 'Transport Details',
    'Gate Pass Issue Date', 'Qty Verification', 'Inward Qty', 'Pending Qty', 'Closure Status', 'Lead Time',
  ];
  const gpData = [
    gpHeaders,
    ...gpRows.map((r: any) => [
      r.gate_pass_no, r.sr_no, r.unique_code, r.item_entry_date, r.item_description, r.issue_qty,
      r.uom, r.department_name, r.purpose_remarks, r.supplier_name, r.transport_details,
      r.gate_pass_issue_date, r.qty_verification, r.inward_qty, r.pending_qty, r.computed_closure_status, r.lead_time,
    ]),
  ];
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'Returnable Gate Pass FMS'!A1:Q${gpData.length}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: gpData },
  });

  // 6. Export Gate Pass Inward
  const gpInRows = await query<any>('SELECT * FROM jw_gate_pass_inward ORDER BY receive_date DESC');
  const gpInHeaders = [
    'Unique Code', 'Ref No (Receipt No)', 'Receive Date', 'Invoice No', 'Supplier Name',
    'Gate Pass No', 'Item Description', 'Receive Qty', 'Remarks',
  ];
  const gpInData = [
    gpInHeaders,
    ...gpInRows.map((r: any) => [
      r.unique_code, r.receipt_no, r.receive_date, r.invoice_no, r.supplier_name,
      r.gate_pass_no, r.item_description, r.receive_qty, r.remarks,
    ]),
  ];
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'Receive Item Entries'!A1:I${gpInData.length}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: gpInData },
  });

  logger.info('Replica sync to Google Sheet completed successfully!');
  return { success: true };
}
