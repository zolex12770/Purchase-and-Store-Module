/**
 * Integration tests — a GRN number used for two different receipts, and a Live Data
 * Verify whose statuses, counts and notes are worked out rather than written in.
 *
 *  1. Verify: Purchase Indent, Purchase Order and GRN rows are matched with the ERP as the
 *     sync matches them; a tab with an open sync conflict is DISCREPANCY; Requisition is
 *     reported for information; a tab that cannot be read is not compared, and its error
 *     never carries a spreadsheet id; the formula rows carry a check result.
 *  2. Reconcile: a blank QC cell, or no QC column, keeps the item's own QC setting.
 *  3. Sync: a sheet GRN number the ERP holds for other items is GRN_NUMBER_REUSED, recorded
 *     once, replacing the MISSING_IN_ERP it was reported as, and closed once the sheet
 *     gives the receipt its own number; a GRN sharing an item with the sheet is not.
 *
 * No network: googleapis is replaced by a fake that serves grids per spreadsheet and tab.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
// Set before config/env.js is first imported; dotenv leaves a variable that is already set alone.
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_API_KEY = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';
process.env.GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID = 'TEST_REFERENCE_SHEET_NOT_REAL';

const SOURCE = 'TEST_INBOUND_SHEET_NOT_REAL';
const REFERENCE = 'TEST_REFERENCE_SHEET_NOT_REAL';

const fake = vi.hoisted(() => {
  const state = {
    grids: {} as Record<string, Record<string, unknown[][]>>,
    failures: {} as Record<string, string>,
  };
  class FakeGoogleAuth {
    constructor(readonly options: unknown) {}
  }
  const tabOf = (range: string): string => {
    const quoted = /^'((?:[^']|'')*)'!/.exec(range);
    return quoted ? quoted[1]!.replace(/''/g, "'") : range.split('!')[0]!;
  };
  const sheets = () => ({
    spreadsheets: {
      values: {
        get: async (req: { spreadsheetId: string; range: string }) => {
          const tab = tabOf(req.range);
          const failure = state.failures[`${req.spreadsheetId}|${tab}`];
          if (failure) throw new Error(failure);
          return { data: { values: state.grids[req.spreadsheetId]?.[tab] ?? [] } };
        },
      },
    },
  });
  return { state, FakeGoogleAuth, sheets };
});

vi.mock('googleapis', () => ({ google: { auth: { GoogleAuth: fake.FakeGoogleAuth }, sheets: fake.sheets } }));
vi.mock('google-auth-library', () => ({ GoogleAuth: fake.FakeGoogleAuth }));

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let closeDb: () => Promise<void>;
let query: Q;
let engine: typeof import('../modules/google-sync/engine.js');
let verify: typeof import('../modules/google-sync/verify.js');
let issueText: typeof import('../modules/system-health/issue-texts.js').issueText;
let envRef: { GOOGLE_SERVICE_ACCOUNT_KEY_FILE?: string };
let keyFile = '';
let adminId = 0;
let supplierId = 0;
let uomId = 0;
const itemIds = new Map<string, number>();

const SYSTEM = { userId: null, employeeId: 'SYSTEM', name: 'System' };

async function item(code: string, description: string, extra: { qc?: boolean } = {}): Promise<number> {
  const row = (await query<{ id: number }>(
    `INSERT INTO items (item_code, item_description, uom_id, is_active, live_stock_qty, qc_required)
     VALUES ($1, $2, $3, TRUE, 0, $4) RETURNING id`,
    [code, description, uomId, extra.qc ?? false],
  ))[0]!;
  itemIds.set(code, Number(row.id));
  return Number(row.id);
}

async function indent(no: string, lines: Array<[string, number]>): Promise<void> {
  const h = (await query<{ id: number }>(
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, approved_at)
     VALUES ($1, '2026-11-01', 'APPROVED', '2026-11-01') RETURNING id`,
    [no],
  ))[0]!;
  for (const [i, [code, qty]] of lines.entries()) {
    const desc = (await query<{ item_description: string }>('SELECT item_description FROM items WHERE item_code = $1', [code]))[0]!;
    await query(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [h.id, i + 1, itemIds.get(code), code, desc.item_description, qty, uomId],
    );
  }
}

async function po(no: string, lines: Array<[string, number]>, madeInErp = false): Promise<void> {
  const h = (await query<{ id: number }>(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, created_by)
     VALUES ($1, '2026-11-01', $2, 'OPEN', $3) RETURNING id`,
    [no, supplierId, madeInErp ? adminId : null],
  ))[0]!;
  for (const [i, [code, qty]] of lines.entries()) {
    const desc = (await query<{ item_description: string }>('SELECT item_description FROM items WHERE item_code = $1', [code]))[0]!;
    await query(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 10)`,
      [h.id, i + 1, itemIds.get(code), code, desc.item_description, qty, uomId],
    );
  }
}

async function grn(no: string, lines: Array<[string, number]>, madeInErp = false): Promise<void> {
  const g = (await query<{ id: number }>(
    `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, created_by)
     VALUES ($1, '2026-11-01', $2, 'POSTED', $3) RETURNING id`,
    [no, supplierId, madeInErp ? adminId : null],
  ))[0]!;
  for (const [i, [code, qty]] of lines.entries()) {
    const desc = (await query<{ item_description: string }>('SELECT item_description FROM items WHERE item_code = $1', [code]))[0]!;
    await query(
      `INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty, uom_id, rate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 10)`,
      [g.id, i + 1, itemIds.get(code), code, desc.item_description, qty, uomId],
    );
  }
}

beforeAll(async () => {
  const { ensureStorageDirs, env } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  engine = await import('../modules/google-sync/engine.js');
  verify = await import('../modules/google-sync/verify.js');
  issueText = (await import('../modules/system-health/issue-texts.js')).issueText;

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;
  envRef = env as unknown as typeof envRef;

  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");

  // The verify reads through a configured key; the fake never opens it.
  keyFile = path.join(process.env.ZOLEX_DATA_ROOT || os.tmpdir(), `zolex-test-key-${process.pid}-grn-reuse.json`);
  fs.writeFileSync(keyFile, '{}');
  envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = keyFile;

  adminId = Number((await query<{ id: number }>("SELECT id FROM users WHERE employee_id = '10221'"))[0]!.id);
  const uom = await query<{ id: number }>("SELECT id FROM lookups WHERE category = 'UOM' AND deleted_at IS NULL ORDER BY id LIMIT 1");
  uomId = uom.length > 0 ? Number(uom[0]!.id) : Number((await query<{ id: number }>(
    "INSERT INTO lookups (category, code, name, is_system) VALUES ('UOM', 'NOS', 'Numbers', FALSE) RETURNING id",
  ))[0]!.id);
  supplierId = Number((await query<{ id: number }>(
    "INSERT INTO suppliers (supplier_code, supplier_name, is_active) VALUES ('TV-SUP', 'Verify Supplier', TRUE) RETURNING id",
  ))[0]!.id);
});

afterAll(async () => {
  if (envRef) envRef.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
  if (keyFile) fs.rmSync(keyFile, { force: true });
  if (closeDb) await closeDb();
});

describe('Live Data Verify works its statuses out from the sheet, the ERP and the open sync issues', () => {
  const indentGrid = [
    ['Indent No', 'Date', 'Item Code', 'Item Description', 'Indent Qty', 'UOM'],
    ['TV/IND/0001', '2026-11-01', 'TV-ITEM-A', 'Verify item A', 5, 'NOS'],
    // Zero padding and a purchase code of its own: matched by number and description, as the sync matches it.
    ['TV/IND/00002', '2026-11-01', 'PURCHASE-CODE-B', 'Verify item B', 3, 'NOS'],
  ];
  const poGrid = [
    ['Indent No.', 'PO No', 'Item Code', 'Item Description', 'PO Qty', 'Rate/pc'],
    ['', 'TV/PO/0001', 'TV-ITEM-A', 'Verify item A', 5, 10],
    // An indent line still waiting for its PO.
    ['TV/IND/0003', '', 'TV-ITEM-C', '', '', ''],
  ];
  const grnHeader = ['GRN No', 'Item Code', 'Item Description', 'Recieved Qty', 'Po No'];

  it('reports each transactional tab from its own rows: a tab with an open conflict is DISCREPANCY', async () => {
    await item('TV-ITEM-A', 'Verify item A');
    await item('TV-ITEM-B', 'Verify item B');
    await item('TV-ITEM-C', 'Verify item C');
    await indent('TV/IND/0001', [['TV-ITEM-A', 5]]);
    await indent('TV/IND/0002', [['TV-ITEM-B', 3]]);
    await po('TV/PO/0001', [['TV-ITEM-A', 5]]);
    await po('TV/PO/0009', [['TV-ITEM-B', 2]], true);
    await grn('TV/ZG/0001', [['TV-ITEM-A', 5]]);
    await grn('TV/ZG/0002', [['TV-ITEM-A', 2]]);
    await grn('TV/ZG/0003', [['TV-ITEM-C', 1]]);
    const requester = adminId;
    const req = (await query<{ id: number }>(
      "INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, status) VALUES ('TV/RN/0001', '2026-11-01', $1, 'APPROVED') RETURNING id",
      [requester],
    ))[0]!;
    await query(
      "INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, requested_qty, uom_id) VALUES ($1, 1, $2, 'TV-ITEM-A', 'Verify item A', 4, $3)",
      [req.id, itemIds.get('TV-ITEM-A'), uomId],
    );

    const job = (await query<{ id: number }>(
      "INSERT INTO google_sync_jobs (status, trigger_source, sheet_id) VALUES ('SUCCESS', 'MANUAL', 'TEST') RETURNING id",
    ))[0]!;
    await query(
      `INSERT INTO google_sync_errors (job_id, sheet_name, row_number, column_name, business_key, severity, error_code, error_message)
       VALUES ($1, 'Purchase Order', 2, 'Po qty', 'TV/PO/0001 / TV-ITEM-A', 'CONFLICT', 'VALUE_MISMATCH', 'PO TV/PO/0001 line TV-ITEM-A differs from the sheet.')`,
      [job.id],
    );

    fake.state.grids[SOURCE] = {
      'Item Master': [
        ['Item Code', 'Item Description', 'Live Stock (Qty)'],
        ['TV-ITEM-A', 'Verify item A', 0], ['TV-ITEM-B', 'Verify item B', 0], ['TV-ITEM-C', 'Verify item C', 0],
      ],
      'Purchase Indent': indentGrid,
      'Purchase Order': poGrid,
      GRN: [
        grnHeader,
        ['TV/ZG/0001', 'TV-ITEM-A', 'Verify item A', 5, '-'],
        ['TV/ZG/0002', 'TV-ITEM-B', 'Verify item B', 2, '-'],
        ['TV/ZG/0404', 'TV-ITEM-A', 'Verify item A', 1, '-'],
        // No GRN number: matched by PO and item, as the sync does; the ERP has no such receipt.
        ['', 'TV-ITEM-B', '', 2, 'TV/PO/0001'],
        ['', 'TV-ITEM-B', '', '', 'TV/PO/0001'],
      ],
      Requisition: [['Requisition No', 'Item code', 'Requisition Qty'], ['TV/RN/0099', 'TV-ITEM-A', 1]],
    };
    fake.state.grids[REFERENCE] = {};
    // The read error names the spreadsheet, as Google's own messages can.
    fake.state.failures[`${SOURCE}|Supplier Master`] = `Requested entity was not found: spreadsheet ${SOURCE}`;

    const report = await verify.verifyLiveParity();
    const t = report.tabSummaries;

    expect(t.purchaseIndent!.status).toBe('MATCHED');
    expect(t.purchaseIndent!.rowCheck).toMatchObject({ matched: 2, documentMissing: 0, lineMissing: 0, erpDocumentsNotInSheet: 0 });

    expect(t.purchaseOrder!.status).toBe('DISCREPANCY');
    expect(t.purchaseOrder!.discrepanciesCount).toBe(0);
    expect(t.purchaseOrder!.rowCheck).toMatchObject({
      matched: 1, notCompared: 1, erpDocumentsNotInSheet: 0, erpMadeNotInSheet: 1,
      openIssues: { ERROR: 0, WARNING: 0, CONFLICT: 1 },
    });
    expect(t.purchaseOrder!.notes).toMatch(/1 conflict/);

    expect(t.grn!.status).toBe('DISCREPANCY');
    expect(t.grn!.sourceRows).toBe(5);
    expect(t.grn!.dbRows).toBe(3);
    expect(t.grn!.rowCheck).toMatchObject({
      matched: 1, documentMissing: 2, lineMissing: 1, notCompared: 1, erpDocumentsNotInSheet: 1, erpMadeNotInSheet: 0,
    });
    expect(t.grn!.discrepanciesCount).toBe(4);

    expect(t.requisition!.status).toBe('INFO');
    expect(t.requisition!.sourceRows).toBe(1);
    expect(t.requisition!.dbRows).toBe(1);
    // p2-sec: since 02fe392 the Requisition tab IS synchronised into the ERP, and the note says so
    // (it used to say the tab was not used). Same facts pinned: 1 requisition, 1 line, 1 sheet row.
    expect(t.requisition!.notes).toMatch(/synchronized from Google Sheets into the ERP, which holds 1 requisition with 1 line/);
    expect(t.requisition!.notes).toMatch(/Source sheet holds 1 row\./);

    expect(t.itemMaster!.status).toBe('MATCHED');
    expect(t.supplierMaster!.status).toBe('INFO');
    expect(t.supplierMaster!.notes).toMatch(/could not be read/);
    expect(report.overallStatus).toBe('DISCREPANCIES_FOUND');
    expect(report.stats.openIssues).toBe(1);

    // Nothing hard-coded is left, and no note or message names a spreadsheet.
    const all = JSON.stringify(Object.values(t));
    expect(all).not.toMatch(/headers only|24 validated|ledger-backed/);
    const { sourceSheetId, referenceSheetId, ...rest } = report;
    expect(sourceSheetId).toBe(SOURCE);
    expect(referenceSheetId).toBe(REFERENCE);
    expect(JSON.stringify(rest)).not.toContain(SOURCE);
    expect(JSON.stringify(rest)).not.toContain(REFERENCE);

    // Every formula row carries the result of its own check.
    for (const f of report.formulaAudit) expect(['FORMULA_CHECK_OK', 'FORMULA_CHECK_FAILED', 'NOT_CHECKED']).toContain(f.status);
    const issued = report.formulaAudit.find((f) => f.formulaField === 'issued_qty')!;
    expect(issued).toMatchObject({ status: 'FORMULA_CHECK_OK', checked: 1, differ: 0 });
    expect(report.formulaAudit.find((f) => f.formulaField === 'store_status')).toMatchObject({ status: 'FORMULA_CHECK_OK', checked: 1 });
    expect(report.formulaAudit.find((f) => f.formulaField === 'available_stock_qty')!.status).toBe('NOT_CHECKED');
  });

  it('is MATCHED only once nothing is missing and no issue is open', async () => {
    await query("UPDATE google_sync_errors SET resolved_at = now(), resolution = 'test' WHERE sheet_name = 'Purchase Order'");
    delete fake.state.failures[`${SOURCE}|Supplier Master`];
    fake.state.grids[SOURCE]!['Supplier Master'] = [['Supplier Name'], ['Verify Supplier']];
    fake.state.grids[SOURCE]!.GRN = [
      grnHeader,
      ['TV/ZG/0001', 'TV-ITEM-A', 'Verify item A', 5, '-'],
      ['TV/ZG/0002', 'TV-ITEM-A', 'Verify item A', 2, '-'],
      ['tv/zg/3', 'TV-ITEM-C', 'Verify item C', 1, '-'],
    ];

    const report = await verify.verifyLiveParity();
    const t = report.tabSummaries;
    expect(t.purchaseOrder!.status).toBe('MATCHED');
    expect(t.grn!.status).toBe('MATCHED');
    expect(t.supplierMaster!.status).toBe('MATCHED');
    expect(report.overallStatus).toBe('MATCHED');
    // 3 items, 1 supplier, 2 indent rows, 1 PO row, 3 GRN rows.
    expect(report.stats).toMatchObject({ totalChecked: 10, totalMatched: 10, totalDiscrepancies: 0, parityPercentage: 100, openIssues: 0 });
  });
});

describe('Master data reconcile keeps the QC setting a sheet does not give', () => {
  it('a blank QC cell or a missing QC column keeps qc_required; a filled one sets it', async () => {
    await item('TQC-KEEP', 'Keep my QC', { qc: true });
    await item('TQC-OFF', 'QC off', { qc: true });
    await item('TQC-BOOL', 'Checkbox off', { qc: true });
    await item('TQC-ON', 'QC on', { qc: false });
    const qc = async (code: string) =>
      (await query<{ qc_required: boolean; item_description: string }>(
        'SELECT qc_required, item_description FROM items WHERE item_code = $1', [code],
      ))[0];

    fake.state.grids[SOURCE]!['Item Master'] = [
      ['Item Code', 'Item Description', 'QC Required'],
      ['TQC-KEEP', '', ''],
      ['TQC-OFF', 'QC off', 'No'],
      ['TQC-BOOL', 'Checkbox off', false],
      ['TQC-ON', 'QC on', 'Yes'],
      ['TQC-NEW', 'New item', ''],
    ];
    const result = await verify.reconcileMasterData({ dryRun: false, actor: SYSTEM });
    expect(await qc('TQC-KEEP')).toEqual({ qc_required: true, item_description: 'Keep my QC' });
    expect((await qc('TQC-OFF'))!.qc_required).toBe(false);
    expect((await qc('TQC-BOOL'))!.qc_required).toBe(false);
    expect((await qc('TQC-ON'))!.qc_required).toBe(true);
    expect((await qc('TQC-NEW'))!.qc_required).toBe(false);
    expect(result).toMatchObject({ itemsProcessed: 5, itemsInserted: 1, itemsUpdated: 3, itemsUnchanged: 1 });
    const backup = (await query<{ filename: string; status: string }>(
      'SELECT filename, status FROM backup_metadata ORDER BY id DESC LIMIT 1',
    ))[0]!;
    expect(backup).toEqual({ filename: result.backupFile, status: 'VERIFIED' });

    fake.state.grids[SOURCE]!['Item Master'] = [['Item Code', 'Item Description'], ['TQC-ON', 'QC on']];
    const again = await verify.reconcileMasterData({ dryRun: false, actor: SYSTEM });
    expect((await qc('TQC-ON'))!.qc_required).toBe(true);
    expect(again).toMatchObject({ itemsUpdated: 0, itemsUnchanged: 1 });
  });
});

describe('Google sync — a GRN number the ERP gave a different receipt is GRN_NUMBER_REUSED', () => {
  const header = ['GRN No', 'GRN Date', 'Supplier Name', 'Item Code', 'Item Description', 'Recieved Qty', 'Po No'];
  const row = (no: string, code: string, desc: string, qty: string) => [no, '01-Nov-2026', 'Verify Supplier', code, desc, qty, '-'];
  let grid: string[][] = [header];
  const sync = () => engine.runSync({ trigger: 'MANUAL', sheets: ['GRN'], grnMode: 'RECONCILE', reader: async (s) => (s === 'GRN' ? grid : []) });
  const open = () => query<{ row_number: number; error_code: string; business_key: string; error_message: string; incoming_value: Record<string, unknown> }>(
    `SELECT row_number, error_code, business_key, error_message, incoming_value FROM google_sync_errors
      WHERE sheet_name = 'GRN' AND resolved_at IS NULL AND business_key LIKE 'TR/ZG/%' ORDER BY row_number, error_code`,
  );

  it('tells a reused number from a receipt the ERP lacks, records it once, and closes it once renumbered', async () => {
    await item('TR-ITEM-A', 'Reuse item A');
    await item('TR-ITEM-B', 'Reuse item B');
    await item('TR-ITEM-C', 'Reuse item C');
    await item('TR-ITEM-D', 'Reuse item D');
    await item('TR-ITEM-E', 'Reuse item E');
    await item('TR-ITEM-F', 'Copper strip 20 mm');
    await item('TR-ITEM-G', 'Reuse item G');
    await grn('TR/ZG/0231', [['TR-ITEM-A', 5]]);
    await grn('TR/ZG/0240', [['TR-ITEM-F', 7]]);

    grid = [
      header,
      row('TR/ZG/0230', 'TR-ITEM-B', 'Reuse item B', '4'),
      row('TR/ZG/0230', 'TR-ITEM-C', 'Reuse item C', '2'),
      row('TR/ZG/0231', 'TR-ITEM-A', 'Reuse item A', '5'),
      // The same receipt as the ERP's TR/ZG/0231 (it shares TR-ITEM-A): a line the ERP lacks.
      row('TR/ZG/0231', 'TR-ITEM-D', 'Reuse item D', '1'),
      // Shares an item with the ERP's TR/ZG/0240 through its description only.
      row('TR/ZG/0240', 'CU-STRIP-20', 'Copper strip 20 mm', '7'),
      row('TR/ZG/0240', 'TR-ITEM-G', 'Reuse item G', '3'),
      row('TR/ZG/0999', 'TR-ITEM-A', 'Reuse item A', '3'),
    ];
    await sync();
    expect((await open()).map((i) => [i.row_number, i.error_code])).toEqual([
      [2, 'MISSING_IN_ERP'], [3, 'MISSING_IN_ERP'], [5, 'MISSING_IN_ERP'], [7, 'MISSING_IN_ERP'], [8, 'MISSING_IN_ERP'],
    ]);

    // The ERP's GRN screen then issues TR/ZG/0230 for another receipt altogether.
    await grn('TR/ZG/0230', [['TR-ITEM-E', 9]], true);
    const run = await sync();
    expect(run.sheets[0]!.conflicts).toBe(5);
    const issues = await open();
    expect(issues.map((i) => [i.row_number, i.error_code])).toEqual([
      [2, 'GRN_NUMBER_REUSED'], [3, 'GRN_NUMBER_REUSED'], [5, 'MISSING_IN_ERP'], [7, 'MISSING_IN_ERP'], [8, 'MISSING_IN_ERP'],
    ]);
    const reused = issues.find((i) => i.row_number === 2)!;
    expect(reused.business_key).toBe('TR/ZG/0230 / TR-ITEM-B');
    expect(reused.error_message).toMatch(/^GRN TR\/ZG\/0230 in the store sheet is a different receipt from the ERP's TR\/ZG\/0230 \(different items: this row lists TR-ITEM-B, the ERP's GRN holds TR-ITEM-E\)\. One of them needs its own number\.$/);
    expect(reused.incoming_value).toMatchObject({ grnNo: 'TR/ZG/0230', itemCode: 'TR-ITEM-B', grnQty: 4 });
    const replaced = await query<{ resolution: string }>(
      `SELECT resolution FROM google_sync_errors
        WHERE sheet_name = 'GRN' AND error_code = 'MISSING_IN_ERP' AND business_key = 'TR/ZG/0230 / TR-ITEM-B'`,
    );
    expect(replaced[0]!.resolution).toMatch(/^Replaced by a GRN_NUMBER_REUSED issue from sync run #\d+\.$/);

    // An unchanged sheet records nothing again.
    await sync();
    const recorded = await query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM google_sync_errors WHERE sheet_name = 'GRN' AND error_code = 'GRN_NUMBER_REUSED'",
    );
    expect(recorded[0]!.n).toBe(2);

    // The store gives its receipt a number of its own: the reused-number issues close.
    grid = grid.map((r) => (r[0] === 'TR/ZG/0230' ? ['TR/ZG/0232', ...r.slice(1)] : r));
    const fixed = await sync();
    expect(fixed.sheets[0]!.issuesResolved).toBeGreaterThanOrEqual(2);
    expect((await open()).filter((i) => i.error_code === 'GRN_NUMBER_REUSED')).toEqual([]);
    expect((await open()).filter((i) => i.business_key.startsWith('TR/ZG/0232')).map((i) => i.error_code))
      .toEqual(['MISSING_IN_ERP', 'MISSING_IN_ERP']);
  });

  it('explains the new code on the System Health screen', () => {
    const unknown = issueText('NO_SUCH_CODE', 'GRN');
    const text = issueText('GRN_NUMBER_REUSED', 'GRN');
    expect(text.meaning).not.toBe(unknown.meaning);
    expect(text.meaning).toMatch(/different receipt/);
    expect(text.action).toMatch(/own/);
    expect(issueText('REQUIRED_FIELD_MISSING', 'Purchase Order').meaning).toMatch(/quantity/);
  });
});

describe('Google sync — a sheet row of a GRN line the ERP removed by an amendment (migration 147)', () => {
  const header = ['GRN No', 'GRN Date', 'Supplier Name', 'Item Code', 'Item Description', 'Recieved Qty', 'Po No'];
  const row = (no: string, code: string, desc: string, qty: string) => [no, '01-Nov-2026', 'Verify Supplier', code, desc, qty, '-'];
  const open = () => query<{ row_number: number; error_code: string; error_message: string }>(
    `SELECT row_number, error_code, error_message FROM google_sync_errors
      WHERE sheet_name = 'GRN' AND resolved_at IS NULL AND business_key LIKE 'TRM/ZG/%' ORDER BY row_number, error_code`,
  );

  it('is reported as removed in the ERP (never as a number to give the receipt again), and nothing changes', async () => {
    await item('TRM-ITEM-A', 'Removed test item A');
    await item('TRM-ITEM-B', 'Removed test item B');
    await grn('TRM/ZG/0001', [['TRM-ITEM-A', 4], ['TRM-ITEM-B', 5]], true);
    await query(
      `UPDATE grn_lines SET grn_qty = 0, voided_at = now(), voided_by = $1, void_reason = 'Wrong item received'
        WHERE item_code = 'TRM-ITEM-B'`, [adminId],
    );
    const grid = [
      header,
      row('TRM/ZG/0001', 'TRM-ITEM-A', 'Removed test item A', '4'),
      row('TRM/ZG/0001', 'TRM-ITEM-B', 'Removed test item B', '5'),
    ];
    for (const grnMode of ['RECONCILE', 'INGEST'] as const) {
      await engine.runSync({ trigger: 'MANUAL', sheets: ['GRN'], grnMode, reader: async (s) => (s === 'GRN' ? grid : []) });
      const issues = await open();
      expect(issues.map((i) => [i.row_number, i.error_code]), grnMode).toEqual([[3, 'GRN_LINE_REMOVED_IN_ERP']]);
      expect(issues[0]!.error_message).toMatch(/Wrong item received/);
    }
    expect((await query<{ item_code: string; grn_qty: string }>(
      "SELECT item_code, grn_qty FROM grn_lines WHERE item_code LIKE 'TRM-ITEM-%' ORDER BY item_code",
    )).map((l) => [l.item_code, Number(l.grn_qty)])).toEqual([['TRM-ITEM-A', 4], ['TRM-ITEM-B', 0]]);
    expect(Number((await query<{ n: number }>("SELECT count(*)::int AS n FROM grn_headers WHERE grn_no LIKE 'TRM/ZG/%'"))[0]!.n)).toBe(1);
    expect(issueText('GRN_LINE_REMOVED_IN_ERP', 'GRN').action).toMatch(/not enter the receipt again/i);
  });
});
