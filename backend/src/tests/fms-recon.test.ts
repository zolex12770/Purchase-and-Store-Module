/**
 * Inventory FMS Reconciliation (read-only): GET /inventory/fms-reconciliation/summary|records|export.
 *
 * One fixture per bucket on a fresh schema, so every count is exact:
 *   K1  TFR/GRN/0001 | TFR-RM-A   ERP 100 (ledger row, MLN)  FMS 100        matched, completed, double posted
 *   K2  TFR/GRN/0001 | TFR-GEN-B  ERP 50 (ledger row)        FMS 40         qty mismatch, double posted
 *   K3  TFR/GRN/0002 | TFR-GEN-C  ERP 30                     (reversed row) missing in FMS
 *   K4  TFR/GRN/0002 | TFR-FG-G   ERP 5 (FG: no GRN tab)     -              untracked, in no bucket
 *   K5  TFR/GRN/0002 | TFR-GEN-D  ERP 20                     FMS 10 + 10    matched, duplicate (FMS), completed
 *   K6  TFR/GRN/0099 | TFR-GEN-E  -                          FMS 7          missing in ERP
 *   K7  TFR/GRN/0003 | TFR-GEN-E  ERP 12 (PENDING_QC)        FMS 12         matched, pending
 *   K8  TFR/GRN/0004 | TFR-GEN-H  ERP 3 (DRAFT)              -              missing in FMS, pending
 *   K9  TFR/TM/0005  | TFR-TR-F   ERP 960 (TRADING)          -              untracked (the candidate of N1)
 *   K10 TFR/GRN/0007 | TFR-RM-A   ERP 5 + 5 (two lines)      FMS 10         matched, duplicate (ERP), completed
 *   N1  Inward Trading, no GRN no, TFR-TR-F 960 on 2026-11-18  -> no reference, candidate TFR/TM/0005
 *   N2  Inward Trading, no GRN no, TFR-TR-F 5                  -> no reference, no candidate
 *   Q1  open PENDING_VERIFICATION on Inward Trading            -> pending
 *   Q2  open ITEM_NOT_IN_STOCK_SHEET on the General GRN tab     -> failed
 *   S1  open sync error on the business GRN tab                 -> failed
 * Left out: a cancelled GRN, a reversed FMS row, a resolved quarantine row, an open quarantine
 * row of an outward tab, a resolved GRN sync error and an open error of another sheet.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import ExcelJS from 'exceljs';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let viewerToken = '';
let buyerToken = '';
const PASSWORD = 'FmsRecon@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const get = (path: string, token = adminToken) => request(app).get(api(path)).set(auth(token));
const post = (path: string, body: object = {}, token = adminToken) => request(app).post(api(path)).set(auth(token)).send(body);
const BASE = '/inventory/fms-reconciliation';

const ids: Record<string, number> = {};
const GEN_TAB = 'GRN Register (Store Inward Entry)';
const RM_TAB = 'GRN Inward';
const TR_TAB = 'Inward Trading';

const EXPECTED = {
  matched: 4, qty_mismatch: 1, missing_erp: 1, missing_fms: 2, duplicates: 2, no_reference: 2,
  double_posted: 2, pending: 3, completed: 3, failed: 2,
} as const;

let txnSeq = 0;
async function fmsRow(o: {
  category: string; code: string; qty: number; ref: string | null; tab: string; row: number;
  date: string; type?: string; reversed?: boolean;
}): Promise<number> {
  txnSeq += 1;
  const [r] = await query<{ id: number }>(
    `INSERT INTO inventory_transactions
       (txn_no, category, item_id, item_code, txn_type, direction, quantity, uom, balance_qty_after,
        reference_doc_type, reference_doc_no, source_spreadsheet_id, source_tab, source_row_index, source_key,
        status, txn_date, origin, created_by_name, reversed_at, reversal_reason)
     VALUES ($1, $2, (SELECT id FROM items WHERE upper(item_code) = upper(btrim($3)) LIMIT 1), $3, $4, 'IN', $5, 'Nos', 0,
             $6, $7, 'TFR-SHEET', $8, $9, $10, $11, $12, 'SHEET', 'Google Sheet Sync', $13, $14)
     RETURNING id`,
    [`TFR-TXN-${txnSeq}`, o.category, o.code, o.type ?? 'GRN_INWARD', o.qty, o.ref ? 'GRN' : null, o.ref, o.tab, o.row,
      `tfr-key-${txnSeq}`, o.reversed ? 'REVERSED' : 'POSTED', o.date, o.reversed ? new Date().toISOString() : null,
      o.reversed ? 'test reversal' : null],
  );
  return Number(r!.id);
}

async function grn(no: string, date: string, supplierId: number, status = 'POSTED', qc = 'NOT_APPLICABLE'): Promise<number> {
  const [r] = await query<{ id: number }>(
    `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, qc_status, cancelled_at, cancel_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [no, date, supplierId, status, qc, status === 'CANCELLED' ? new Date().toISOString() : null, status === 'CANCELLED' ? 'Test cancellation' : null],
  );
  return Number(r!.id);
}

let lineSeq = 0;
async function grnLine(grnId: number, code: string, qty: number, o: { ledger?: boolean; mln?: string } = {}): Promise<number> {
  lineSeq += 1;
  const itemId = ids[code]!;
  const [r] = await query<{ id: number }>(
    `INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty, accepted_qty, rejected_qty, source_row_number)
     VALUES ($1, $2, $3, $4, $5, $6, $6, 0, $7) RETURNING id`,
    [grnId, lineSeq, itemId, code, `Item ${code}`, qty, 100 + lineSeq],
  );
  const lineId = Number(r!.id);
  if (o.ledger) {
    await query(
      `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, grn_line_id, inward_qty, outward_qty, balance_qty, txn_date)
       VALUES ($1, 'GRN_INWARD', 'GRN', $2, $3, $4, 0, $4, '2026-11-10')`,
      [itemId, grnId, lineId, qty],
    );
  }
  if (o.mln) {
    await query(
      `INSERT INTO grn_line_mlns (mln_no, grn_line_id, grn_id, item_id, sr_no, qty) VALUES ($1, $2, $3, $4, 1, $5)`,
      [o.mln, lineId, grnId, itemId, qty],
    );
  }
  return lineId;
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  app = createApp();
  const login = async (id: string, pw: string) =>
    (await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw })).body.data.accessToken as string;
  adminToken = await login('10221', 'Admin@12345');
  const roles = (await get('/roles')).body.data as { id: number; code: string }[];
  const dept = await post('/lookups/DEPARTMENT', { code: 'TFR-D', name: 'FMS Recon Dept' });
  expect(dept.status).toBe(201);
  const mkUser = async (employeeId: string, role: string) => {
    const r = await post('/users', {
      employeeId, employeeName: `FmsRecon ${role}`, designation: 'test', departmentId: Number(dept.body.data.id),
      password: PASSWORD, mustChangePassword: false, roleIds: [roles.find((x) => x.code === role)!.id],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return login(employeeId, PASSWORD);
  };
  viewerToken = await mkUser('T-FMSR-VIEW', 'VIEWER');
  buyerToken = await mkUser('T-FMSR-BUY', 'PURCHASE_USER');

  const supplier = await post('/suppliers', { supplierName: 'FMS Recon Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  expect(supplier.status).toBe(201);
  const supplierId = Number(supplier.body.data.id);

  for (const [code, category] of [
    ['TFR-RM-A', 'RM'], ['TFR-GEN-B', 'GENERAL'], ['TFR-GEN-C', 'GENERAL'], ['TFR-GEN-D', 'GENERAL'],
    ['TFR-GEN-E', 'GENERAL'], ['TFR-TR-F', 'TRADING'], ['TFR-FG-G', 'FG'], ['TFR-GEN-H', 'GENERAL'],
  ] as const) {
    const [r] = await query<{ id: number }>(
      `INSERT INTO items (item_code, item_description, inventory_category, live_stock_qty, min_stock, reorder_level, standard_rate, is_active)
       VALUES ($1, $2, $3, 0, 0, 0, 0, TRUE) RETURNING id`,
      [code, `Item ${code}`, category],
    );
    ids[code] = Number(r!.id);
  }

  // ERP side
  ids.G1 = await grn('TFR/GRN/0001', '2026-11-10', supplierId);
  ids.L1 = await grnLine(ids.G1, 'TFR-RM-A', 100, { ledger: true, mln: 'TFR-MLN-0001' });
  ids.L2 = await grnLine(ids.G1, 'TFR-GEN-B', 50, { ledger: true, mln: 'TFR-MLN-0002' });
  ids.G2 = await grn('TFR/GRN/0002', '2026-11-12', supplierId);
  await grnLine(ids.G2, 'TFR-GEN-C', 30);
  await grnLine(ids.G2, 'TFR-FG-G', 5);
  await grnLine(ids.G2, 'TFR-GEN-D', 20);
  ids.G3 = await grn('TFR/GRN/0003', '2026-11-14', supplierId, 'POSTED', 'PENDING_QC');
  await grnLine(ids.G3, 'TFR-GEN-E', 12);
  ids.G4 = await grn('TFR/GRN/0004', '2026-11-15', supplierId, 'DRAFT');
  await grnLine(ids.G4, 'TFR-GEN-H', 3);
  ids.G5 = await grn('TFR/TM/0005', '2026-11-16', supplierId);
  await grnLine(ids.G5, 'TFR-TR-F', 960);
  ids.G6 = await grn('TFR/GRN/0006', '2026-11-16', supplierId, 'CANCELLED');
  await grnLine(ids.G6, 'TFR-GEN-C', 1);
  ids.G7 = await grn('TFR/GRN/0007', '2026-11-17', supplierId);
  await grnLine(ids.G7, 'TFR-RM-A', 5);
  await grnLine(ids.G7, 'TFR-RM-A', 5);

  // FMS side (GRN numbers and codes as a sheet holds them: case and spacing differ)
  await fmsRow({ category: 'RM', code: 'tfr-rm-a ', qty: 100, ref: ' TFR/GRN/0001', tab: RM_TAB, row: 8, date: '2026-11-10' });
  await fmsRow({ category: 'GENERAL', code: 'TFR-GEN-B', qty: 40, ref: 'TFR/GRN/0001', tab: GEN_TAB, row: 9, date: '2026-11-10' });
  await fmsRow({ category: 'GENERAL', code: 'TFR-GEN-C', qty: 30, ref: 'TFR/GRN/0002', tab: GEN_TAB, row: 10, date: '2026-11-12', reversed: true });
  await fmsRow({ category: 'GENERAL', code: 'TFR-GEN-D', qty: 10, ref: 'TFR/GRN/0002', tab: GEN_TAB, row: 11, date: '2026-11-12' });
  await fmsRow({ category: 'GENERAL', code: 'TFR-GEN-D', qty: 10, ref: 'TFR/GRN/0002', tab: GEN_TAB, row: 12, date: '2026-11-12' });
  await fmsRow({ category: 'GENERAL', code: 'TFR-GEN-E', qty: 7, ref: 'TFR/GRN/0099', tab: GEN_TAB, row: 13, date: '2026-11-20' });
  await fmsRow({ category: 'GENERAL', code: 'TFR-GEN-E', qty: 12, ref: 'TFR/GRN/0003', tab: GEN_TAB, row: 14, date: '2026-11-14' });
  await fmsRow({ category: 'RM', code: 'TFR-RM-A', qty: 10, ref: 'TFR/GRN/0007', tab: RM_TAB, row: 15, date: '2026-11-17' });
  ids.N1 = await fmsRow({ category: 'TRADING', code: 'TFR-TR-F', qty: 960, ref: null, tab: TR_TAB, row: 20, date: '2026-11-18', type: 'PURCHASE_INWARD' });
  ids.N2 = await fmsRow({ category: 'TRADING', code: 'TFR-TR-F', qty: 5, ref: null, tab: TR_TAB, row: 21, date: '2026-11-18', type: 'PURCHASE_INWARD' });

  // Quarantine: the cells as the sheet holds them (column A first)
  const quarantine = async (category: string, tab: string, row: number, reason: string, status: string, cells: string[]) => {
    await query(
      `INSERT INTO inventory_quarantine (category, source_tab, source_row_index, raw_data, quarantine_reason, resolution_status, reason_code, source_key)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
      [category, tab, row, JSON.stringify(cells), `Test ${reason}`, status, reason, `tfr-q-${tab}-${row}`],
    );
  };
  await quarantine('TRADING', TR_TAB, 30, 'PENDING_VERIFICATION', 'PENDING',
    ['', 'Nov-26', '22-11-26', 'Packing Inward', 'TFR-TR-F', 'Item TFR-TR-F', 'Nos', '', '300', '', '0']);
  const genCells = ['', '1', 'Nov-26', 'Nov - Wk4', 'TFR/GRN/0002', '12-11-26', 'Supplier', 'BILL-1', '12-11-26', 'TFR-GEN-C', 'Item TFR-GEN-C', 'PO-1', '', '', '', 'Nos', '', '1', '30'];
  await quarantine('GENERAL', GEN_TAB, 31, 'ITEM_NOT_IN_STOCK_SHEET', 'PENDING', genCells);
  await quarantine('GENERAL', GEN_TAB, 32, 'ITEM_NOT_IN_STOCK_SHEET', 'RESOLVED', genCells);
  await quarantine('GENERAL', 'Issue Register (Store Outward Entry)', 33, 'ITEM_NOT_IN_STOCK_SHEET', 'PENDING', genCells);

  // Sync errors of the business sheet
  const [job] = await query<{ id: number }>("INSERT INTO google_sync_jobs (status, trigger_source, sheet_id) VALUES ('SUCCESS', 'MANUAL', 'TEST') RETURNING id");
  const syncError = async (sheet: string, key: string, resolved: boolean) => {
    await query(
      `INSERT INTO google_sync_errors (job_id, sheet_name, row_number, business_key, severity, error_code, error_message, resolved_at)
       VALUES ($1, $2, 395, $3, 'CONFLICT', 'QTY_MISMATCH', $4, ${resolved ? 'now()' : 'NULL'})`,
      [job!.id, sheet, key, `GRN ${key}: the sheet records 60 received but the ERP holds 50.`],
    );
  };
  await syncError('GRN', 'TFR/GRN/0001 / TFR-GEN-B', false);
  await syncError('GRN', 'TFR/GRN/0002 / TFR-GEN-D', true);
  await syncError('Purchase Order', 'TFR/PO/0001 / TFR-GEN-B', false);
}, 120_000);

afterAll(async () => { await closeDb?.(); });

describe('Inventory FMS reconciliation', () => {
  it('summary counts every bucket exactly', async () => {
    const res = await get(`${BASE}/summary`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = res.body.data;
    for (const [bucket, count] of Object.entries(EXPECTED)) expect(d.buckets[bucket].count, bucket).toBe(count);
    expect(d.buckets.matched).toMatchObject({ erpQty: 142, fmsQty: 142 });
    expect(d.buckets.qty_mismatch).toMatchObject({ erpQty: 50, fmsQty: 40 });
    expect(d.erpRecords).toEqual({ lines: 10, keys: 9, qty: 1190 });
    expect(d.fmsRecords).toEqual({ rows: 9, keys: 6, qty: 1154 });
    expect(d.detail).toMatchObject({
      erpDuplicateKeys: 1, fmsDuplicateKeys: 1, untrackedErpOnlyKeys: 2, noReferenceWithCandidate: 1,
      pendingQuarantine: 1, pendingErp: 2, failedSyncErrors: 1, failedQuarantine: 1, totalRows: 15,
    });
    expect(d.scope.grnTabCategories.sort()).toEqual(['GENERAL', 'RM']);
  });

  it('records: each bucket pages to the summary count, both sides side by side', async () => {
    const summary = (await get(`${BASE}/summary`)).body.data;
    for (const bucket of Object.keys(EXPECTED)) {
      const seen = new Set<string>();
      let total = -1;
      for (let page = 1; page <= 10; page++) {
        const res = await get(`${BASE}/records?bucket=${bucket}&page=${page}&pageSize=2`);
        expect(res.status, `${bucket} ${JSON.stringify(res.body)}`).toBe(200);
        total = res.body.meta.total;
        for (const r of res.body.data) {
          expect(seen.has(r.row_id), `${bucket} repeats ${r.row_id}`).toBe(false);
          seen.add(r.row_id);
          expect(r.buckets).toContain(bucket);
        }
        if (!res.body.meta.hasNext) break;
      }
      expect(total, bucket).toBe(summary.buckets[bucket].count);
      expect(seen.size, bucket).toBe(summary.buckets[bucket].count);
    }

    const mismatch = (await get(`${BASE}/records?bucket=qty_mismatch`)).body.data[0];
    expect(mismatch).toMatchObject({
      grn_no: 'TFR/GRN/0001', grn_date: '2026-11-10', item_code: 'TFR-GEN-B', category: 'GENERAL',
      erp_grn_id: ids.G1, erp_grn_qty: 50, erp_accepted_qty: 50, erp_rejected_qty: 0, mln_nos: 'TFR-MLN-0002',
      erp_status: 'POSTED', fms_qty: 40, fms_tab: GEN_TAB, fms_sheet_rows: '9', fms_status: 'POSTED', difference: 10,
    });
    expect(mismatch.buckets.sort()).toEqual(['double_posted', 'qty_mismatch']);

    const noref = (await get(`${BASE}/records?bucket=no_reference&sort=fms_qty:desc`)).body.data;
    expect(noref.map((r: { fms_qty: number }) => r.fms_qty)).toEqual([960, 5]);
    expect(noref[0]).toMatchObject({
      grn_no: null, fms_txn_id: ids.N1, candidate_grn_id: ids.G5, candidate_grn_no: 'TFR/TM/0005',
      candidate_grn_date: '2026-11-16', candidate_count: 1,
    });
    expect(noref[1]).toMatchObject({ fms_txn_id: ids.N2, candidate_grn_id: null, candidate_count: 0 });

    const failed = (await get(`${BASE}/records?bucket=failed&sort=issue_code`)).body.data;
    expect(failed.map((r: { row_kind: string }) => r.row_kind).sort()).toEqual(['QUARANTINE', 'SYNC_ERROR']);
    const q = failed.find((r: { row_kind: string }) => r.row_kind === 'QUARANTINE');
    expect(q).toMatchObject({ grn_no: 'TFR/GRN/0002', item_code: 'TFR-GEN-C', erp_grn_id: ids.G2, fms_qty: 30, issue_code: 'ITEM_NOT_IN_STOCK_SHEET' });
    const s = failed.find((r: { row_kind: string }) => r.row_kind === 'SYNC_ERROR');
    expect(s).toMatchObject({ grn_no: 'TFR/GRN/0001', item_code: 'TFR-GEN-B', erp_grn_id: ids.G1, erp_sheet_rows: '395', category: 'GENERAL' });

    const pendingQ = (await get(`${BASE}/records?bucket=pending`)).body.data.find((r: { row_kind: string }) => r.row_kind === 'QUARANTINE');
    expect(pendingQ).toMatchObject({ item_code: 'TFR-TR-F', fms_qty: 300, issue_code: 'PENDING_VERIFICATION', fms_tab: TR_TAB });

    // Past the last page: no rows, the total still told.
    const past = await get(`${BASE}/records?bucket=matched&page=5&pageSize=2`);
    expect(past.status).toBe(200);
    expect(past.body.data).toEqual([]);
    expect(past.body.meta.total).toBe(EXPECTED.matched);
  });

  it('filters: category, dates and search narrow summary and records alike', async () => {
    const rm = (await get(`${BASE}/summary?category=RM`)).body.data;
    expect(rm.buckets.matched.count).toBe(2);
    expect(rm.buckets.missing_fms.count).toBe(0);
    expect(rm.erpRecords.lines).toBe(3);
    expect((await get(`${BASE}/records?bucket=matched&category=RM`)).body.meta.total).toBe(2);

    const late = (await get(`${BASE}/summary?from=2026-11-15&to=2026-11-30`)).body.data;
    expect(late.buckets.matched.count).toBe(1);       // K10
    expect(late.buckets.missing_fms.count).toBe(1);   // K8
    expect(late.buckets.missing_erp.count).toBe(1);   // K6 (FMS date 2026-11-20)
    expect(late.buckets.no_reference.count).toBe(2);
    expect(late.buckets.failed.count).toBe(2);        // open issues ignore the dates

    const found = (await get(`${BASE}/summary?search=tfr/grn/0001`)).body.data;
    expect(found.detail.totalRows).toBe(3);           // K1, K2, S1
    expect((await get(`${BASE}/records?bucket=failed&search=TFR%2FGRN%2F0001`)).body.meta.total).toBe(1);

    expect((await get(`${BASE}/summary?category=NOPE`)).status).toBe(422); // ValidationError
    expect((await get(`${BASE}/records?bucket=unknown`)).status).toBe(422);
    expect((await get(`${BASE}/summary?from=2026-13-45`)).status).toBe(422);
  });

  it('export: XLSX and CSV hold the bucket\'s rows', async () => {
    const xlsx = await get(`${BASE}/export?bucket=matched&format=xlsx`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body as Buffer);
    const ws = wb.worksheets[0]!;
    expect(ws.rowCount - 1).toBe(EXPECTED.matched);
    const headers = (ws.getRow(1).values as unknown[]).slice(1);
    expect(headers).toContain('ERP GRN Qty');
    expect(headers).toContain('FMS Qty');

    const csv = await get(`${BASE}/export?bucket=no_reference&format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    const lines = csv.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines.length - 1).toBe(EXPECTED.no_reference);
    expect(lines[0]).toContain('Candidate GRN (not linked)');
    expect(csv.text).toContain('TFR/TM/0005');

    const all = await get(`${BASE}/export?format=csv`);
    expect(all.text.replace(/^﻿/, '').trim().split(/\r?\n/).length - 1).toBe(15);
  });

  it('refuses a user without inventory.view, and export without inventory.export', async () => {
    for (const path of ['/summary', '/records?bucket=matched', '/export?bucket=matched']) {
      expect((await get(`${BASE}${path}`, viewerToken)).status, path).toBe(403);
    }
    expect((await get(`${BASE}/summary`, buyerToken)).status).toBe(200);
    expect((await get(`${BASE}/export?bucket=matched`, buyerToken)).status).toBe(403);
    expect((await request(app).get(api(`${BASE}/summary`))).status).toBe(401);
  });

  it('writes nothing', async () => {
    const tables = ['grn_headers', 'grn_lines', 'grn_line_mlns', 'stock_ledger', 'inventory_transactions', 'inventory_quarantine', 'google_sync_errors', 'items'];
    const count = async () => Promise.all(tables.map(async (t) => Number((await query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${t}`))[0]!.n)));
    const before = await count();
    await get(`${BASE}/summary`);
    await get(`${BASE}/records?bucket=no_reference`);
    await get(`${BASE}/export?format=xlsx`);
    expect(await count()).toEqual(before);
  });
});
