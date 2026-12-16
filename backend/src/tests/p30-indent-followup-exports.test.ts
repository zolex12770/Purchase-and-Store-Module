/**
 * Integration & unit tests for P30 fixes:
 *   1. Indent Pending for PO (partial conversion, cancelled PO release, export, item_name)
 *   2. Automated Purchase Follow-Ups (4-day lead-time reminders, revise target date preserving original,
 *      append-only logs, alert acks + re-arming, Follow Up sheet sync preserving IMPORTRANGE/manual cells)
 *   3. Multi-line PO + Partial + QC Rejected ("Z/PM/00407" pattern) across PO -> GRN -> Pending -> Report -> Export
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';
import { computeFollowUpState } from '../modules/follow-ups/status.js';
import { parseFollowUpSheetDate, runFollowUpSheetSync, setFollowUpSheetsClientForTests, type FollowUpSheetsClient } from '../modules/follow-ups/sync.js';
import { typeLookup } from './type-lookups.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let uomId = 0;
let deptId = 0;
let costCentreId = 0;
let supplierId = 0;
let poTypeId = 0;

const auth = () => ({ Authorization: `Bearer ${adminToken}` });
const api = (p: string) => `/api/v1${p}`;

async function mkItem(code: string, name: string, opts: { qcRequired?: boolean; leadTimeDays?: number } = {}): Promise<number> {
  const r = await request(app).post(api('/items')).set(auth())
    .send({
      itemCode: code,
      itemName: name,
      itemDescription: `${name} Desc`,
      uomId,
      standardRate: '100',
      qcRequired: opts.qcRequired ?? true,
      ...(opts.leadTimeDays !== undefined ? { leadTimeDays: opts.leadTimeDays } : {}),
    });
  expect(r.status).toBe(201);
  return Number(r.body.data.id);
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
  await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
  app = createApp();

  const loginRes = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = loginRes.body.data.accessToken as string;

  const opts = (await request(app).get(api('/lookups/options')).set(auth())).body.data as Record<string, Array<{ id: number; code?: string; name?: string }>>;
  uomId = Number(opts.UOM?.find((x) => x.code === 'NOS')?.id ?? opts.UOM![0]!.id);
  const ensureLookup = async (category: 'DEPARTMENT' | 'COST_CENTRE', code: string, name: string): Promise<number> => {
    const existing = opts[category]?.[0]?.id;
    if (existing) return Number(existing);
    const created = await request(app).post(api(`/lookups/${category}`)).set(auth()).send({ code, name });
    expect(created.status).toBe(201);
    return Number(created.body.data.id);
  };
  deptId = await ensureLookup('DEPARTMENT', 'TP30-DEPT', 'P30 Test Department');
  costCentreId = await ensureLookup('COST_CENTRE', 'TP30-CC', 'P30 Test Cost Centre');
  poTypeId = await typeLookup('PO_TYPE', 'TP30-PT', 'P30 PO Type');

  const supRes = await request(app).post(api('/suppliers')).set(auth()).send({
    supplierCode: 'SUP-P30', supplierName: 'P30 Test Supplier Pvt Ltd', city: 'Ahmedabad', state: 'Gujarat', paymentTerms: 'NET30',
  });
  expect(supRes.status).toBe(201);
  supplierId = Number(supRes.body.data.id);
});

afterAll(async () => {
  setFollowUpSheetsClientForTests(null);
  if (closeDb) await closeDb();
});

describe('Unit: Follow-up 4-day reminder & status state machine', () => {
  it('triggers Follow-up Today exactly 4 days before target delivery date (PO 1 Dec + 15d -> 12 Dec)', () => {
    const dec12 = computeFollowUpState({
      today: '2026-12-12',
      poDate: '2026-12-01',
      poStatus: 'OPEN',
      isClosed: false,
      poQty: 100,
      receivedQty: 0,
      pendingQty: 100,
      leadTimeDays: 15,
      explicitLineDueDate: null,
      explicitPoDueDate: null,
      storedOriginalExpectedDate: null,
      storedCurrentTargetDate: null,
      nextFollowupDate: null,
    });
    expect(dec12.originalExpectedDate).toBe('2026-12-16');
    expect(dec12.currentTargetDate).toBe('2026-12-16');
    expect(dec12.reminderDate).toBe('2026-12-12');
    expect(dec12.daysRemaining).toBe(4);
    expect(dec12.followupStatus).toBe('FOLLOWUP_TODAY');
    expect(dec12.isAlertEligible).toBe(true);

    const dec14 = computeFollowUpState({
      today: '2026-12-14', poDate: '2026-12-01', poStatus: 'OPEN', isClosed: false,
      poQty: 100, receivedQty: 0, pendingQty: 100, leadTimeDays: 15,
      explicitLineDueDate: null, explicitPoDueDate: null, storedOriginalExpectedDate: null, storedCurrentTargetDate: null, nextFollowupDate: null,
    });
    expect(dec14.daysRemaining).toBe(2);
    expect(dec14.followupStatus).toBe('DUE_FOR_FOLLOWUP');

    const dec16 = computeFollowUpState({
      today: '2026-12-16', poDate: '2026-12-01', poStatus: 'OPEN', isClosed: false,
      poQty: 100, receivedQty: 0, pendingQty: 100, leadTimeDays: 15,
      explicitLineDueDate: null, explicitPoDueDate: null, storedOriginalExpectedDate: null, storedCurrentTargetDate: null, nextFollowupDate: null,
    });
    expect(dec16.followupStatus).toBe('DELIVERY_DUE');

    const dec18 = computeFollowUpState({
      today: '2026-12-18', poDate: '2026-12-01', poStatus: 'PARTIALLY_RECEIVED', isClosed: false,
      poQty: 100, receivedQty: 40, pendingQty: 60, leadTimeDays: 15,
      explicitLineDueDate: null, explicitPoDueDate: null, storedOriginalExpectedDate: null, storedCurrentTargetDate: null, nextFollowupDate: null,
    });
    expect(dec18.followupStatus).toBe('OVERDUE');
    expect(dec18.isPartiallyReceived).toBe(true);

    const closed = computeFollowUpState({
      today: '2026-12-18', poDate: '2026-12-01', poStatus: 'COMPLETED', isClosed: false,
      poQty: 100, receivedQty: 100, pendingQty: 0, leadTimeDays: 15,
      explicitLineDueDate: null, explicitPoDueDate: null, storedOriginalExpectedDate: null, storedCurrentTargetDate: null, nextFollowupDate: null,
    });
    expect(closed.followupStatus).toBe('FULLY_RECEIVED');
    expect(closed.isAlertEligible).toBe(false);

    expect(parseFollowUpSheetDate('11/28/2026')).toBe('2026-11-28');
    expect(parseFollowUpSheetDate('12/11/2026')).toBe('2026-12-11');
    expect(parseFollowUpSheetDate('99/99/2026')).toBeNull();
    expect(parseFollowUpSheetDate('#REF!')).toBeNull();
  });
});

describe('Priority 1 — Indent Pending for PO & Partial Conversion', () => {
  it('lists approved & partially PO-converted indent lines with item_name and exports valid Excel', async () => {
    const itemA = await mkItem('P30-IND-A', 'Copper Flat 10x2', { qcRequired: false });
    const itemB = await mkItem('P30-IND-B', 'Brass Terminal M6', { qcRequired: false });

    const indRes = await request(app).post(api('/indents')).set(auth()).send({
      indentTypeId: poTypeId,
      departmentId: deptId,
      costCentreId,
      indentDate: '2026-12-10',
      requiredByDate: '2026-12-20',
      submit: true,
      lines: [
        { itemId: itemA, indentQty: '100', requiredByDate: '2026-12-20' },
        { itemId: itemB, indentQty: '50', requiredByDate: '2026-12-20' },
      ],
    });
    expect(indRes.status).toBe(201);
    const indentId = Number(indRes.body.data.id);

    const apRes = await request(app).post(api(`/indents/${indentId}/approve`)).set(auth()).send({});
    expect(apRes.status).toBe(200);

    const detail = await request(app).get(api(`/indents/${indentId}`)).set(auth());
    const lineA = detail.body.data.lines.find((l: { item_code: string }) => l.item_code === 'P30-IND-A');
    const lineB = detail.body.data.lines.find((l: { item_code: string }) => l.item_code === 'P30-IND-B');
    const lineAId = Number(lineA.indent_line_id ?? lineA.id);
    const lineBId = Number(lineB.indent_line_id ?? lineB.id);

    // Convert 40 of 100 on line A -> remaining 60 still pending for PO
    const poRes = await request(app).post(api('/purchase-orders')).set(auth()).send({
      supplierId,
      poTypeId,
      poDate: '2026-12-11',
      deliveryDate: '2026-12-21',
      issue: true,
      lines: [{
        itemId: itemA,
        poQty: '40',
        rate: '10',
        discountPct: '0',
        sources: [{ indentLineId: lineAId, consumedQty: '40' }],
      }],
    });
    expect(poRes.status, JSON.stringify(poRes.body)).toBe(201);

    const listRes = await request(app).get(api(`/indents/pending-lines?scope=po&indentId=${indentId}`)).set(auth());
    expect(listRes.status).toBe(200);
    const rows = listRes.body.data as Array<{
      indent_line_id: number; item_code: string; item_name: string;
      indent_qty: string; ordered_qty: string; pending_po_qty: string;
    }>;
    expect(rows).toHaveLength(2);
    const rowA = rows.find((r) => r.indent_line_id === lineAId)!;
    const rowB = rows.find((r) => r.indent_line_id === lineBId)!;
    expect(rowA.item_name).toBe('Copper Flat 10x2');
    expect(Number(rowA.ordered_qty)).toBe(40);
    expect(Number(rowA.pending_po_qty)).toBe(60);
    expect(Number(rowB.pending_po_qty)).toBe(50);

    // Export Excel and validate headers & numbers via ExcelJS
    const expRes = await request(app)
      .get(api(`/indents/pending-lines/export?scope=po&indentId=${indentId}`))
      .set(auth())
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(expRes.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(expRes.body);
    const ws = wb.worksheets[0]!;
    const headers = ws.getRow(1).values as unknown[];
    expect(headers).toContain('Sr. No.');
    expect(headers).toContain('Item Name');
    expect(headers).toContain('Already PO Created Qty');
    expect(headers).toContain('Pending for PO Qty');
    expect(ws.getRow(2).getCell(1).value).toBe(1);
  });
});

describe('Priority 3 — Multi-line Partial + QC Rejection PO trace (Z/PM/00407 pattern)', () => {
  it('shows all 4 pending items in PO Pending / Material to Receive / PO Outstanding / Export & excludes completed item', async () => {
    const itPartial = await mkItem('P30-407-L1', 'Line1 Partial', { qcRequired: true, leadTimeDays: 10 });
    const itOpen1 = await mkItem('P30-407-L2', 'Line2 Unreceived', { qcRequired: false, leadTimeDays: 10 });
    const itRejected = await mkItem('P30-407-L3', 'Line3 QC Rejected', { qcRequired: true, leadTimeDays: 10 });
    const itDone = await mkItem('P30-407-L4', 'Line4 Completed', { qcRequired: false, leadTimeDays: 10 });
    const itOpen2 = await mkItem('P30-407-L5', 'Line5 Unreceived', { qcRequired: false, leadTimeDays: 10 });

    const poRes = await request(app).post(api('/purchase-orders')).set(auth()).send({
      supplierId,
      poTypeId,
      poDate: '2026-10-31',
      deliveryDate: '2026-11-15',
      issue: true,
      lines: [
        { itemId: itPartial, poQty: '5000', rate: '10', discountPct: '0', sources: [] },
        { itemId: itOpen1, poQty: '5000', rate: '10', discountPct: '0', sources: [] },
        { itemId: itRejected, poQty: '5000', rate: '10', discountPct: '0', sources: [] },
        { itemId: itDone, poQty: '5000', rate: '10', discountPct: '0', sources: [] },
        { itemId: itOpen2, poQty: '2000', rate: '10', discountPct: '0', sources: [] },
      ],
    });
    expect(poRes.status, JSON.stringify(poRes.body)).toBe(201);
    const poId = Number(poRes.body.data.id);
    const poDetail = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth());
    const poNo = poDetail.body.data.po_no as string;
    const lines = poDetail.body.data.lines as Array<{ po_line_id: number; item_code: string }>;
    const byCode = new Map(lines.map((l) => [l.item_code, Number(l.po_line_id)]));

    // GRN 1: Line 4 completed (5000 accepted, no QC)
    const g1 = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'PO', supplierId, grnDate: '2026-11-26', invoiceNo: 'INV-407-1', post: true,
      lines: [{ poLineId: byCode.get('P30-407-L4'), grnQty: '5000' }],
    });
    expect(g1.status, JSON.stringify(g1.body)).toBe(201);

    // GRN 2: Line 1 partial 1200 -> QC PASS
    const g2 = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'PO', supplierId, grnDate: '2026-12-02', invoiceNo: 'INV-407-2', post: true,
      lines: [{ poLineId: byCode.get('P30-407-L1'), grnQty: '1200' }],
    });
    expect(g2.status, JSON.stringify(g2.body)).toBe(201);
    const q2 = await query<{ id: number }>('SELECT id FROM qc_inspections WHERE grn_id = $1', [Number(g2.body.data.id)]);
    const d2 = await request(app).post(api(`/qc/inspections/${q2[0]!.id}/decide`)).set(auth()).send({
      status: 'QC_PASSED', acceptedQty: 1200, rejectedQty: 0, remarks: 'ok',
    });
    expect(d2.status).toBe(200);

    // GRN 3: Line 3 received 4500 -> QC FAILED (all 4500 rejected, returns full 5000 back to pending)
    const g3 = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'PO', supplierId, grnDate: '2026-12-03', invoiceNo: 'INV-407-3', post: true,
      lines: [{ poLineId: byCode.get('P30-407-L3'), grnQty: '4500' }],
    });
    expect(g3.status, JSON.stringify(g3.body)).toBe(201);
    const q3 = await query<{ id: number }>('SELECT id FROM qc_inspections WHERE grn_id = $1', [Number(g3.body.data.id)]);
    const d3 = await request(app).post(api(`/qc/inspections/${q3[0]!.id}/decide`)).set(auth()).send({
      status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 4500, remarks: 'fail',
    });
    expect(d3.status).toBe(200);

    // 1) Material Pending to Receive (/grn/po-items?view=pending) shows exactly the 4 pending items
    const pendingRes = await request(app).get(api(`/grn/po-items?view=pending&docNo=${encodeURIComponent(poNo)}`)).set(auth());
    expect(pendingRes.status).toBe(200);
    const pRows = pendingRes.body.data as Array<{ item_code: string; open_pending_qty: string }>;
    expect(pRows.map((r) => r.item_code).sort()).toEqual(['P30-407-L1', 'P30-407-L2', 'P30-407-L3', 'P30-407-L5']);
    expect(Number(pRows.find((r) => r.item_code === 'P30-407-L1')!.open_pending_qty)).toBe(3800);
    expect(Number(pRows.find((r) => r.item_code === 'P30-407-L3')!.open_pending_qty)).toBe(5000);

    // 2) Reports -> po-outstanding matches all 4 pending items + shows UNRECEIVED_LINES filter accurately
    const repRes = await request(app).get(api(`/reports/po-outstanding?docNo=${encodeURIComponent(poNo)}`)).set(auth());
    expect(repRes.status).toBe(200);
    const repRows = repRes.body.data as Array<{ item_code: string; pending_qty: string; qc_rejected_qty: string }>;
    expect(repRows).toHaveLength(4);
    expect(Number(repRows.find((r) => r.item_code === 'P30-407-L3')!.qc_rejected_qty)).toBe(4500);

    const unrecvLinesRep = await request(app).get(api(`/reports/po-outstanding?docNo=${encodeURIComponent(poNo)}&status=UNRECEIVED_LINES`)).set(auth());
    expect(unrecvLinesRep.status).toBe(200);
    expect((unrecvLinesRep.body.data as Array<{ item_code: string }>).map((r) => r.item_code).sort())
      .toEqual(['P30-407-L2', 'P30-407-L3', 'P30-407-L5']);

    // 3) /io/export/po-lines?view=pending&pendingOnly=true includes all 4 pending items and excludes Line 4
    const ioExp = await request(app)
      .get(api(`/io/export/po-lines?format=xlsx&view=pending&pendingOnly=true&docNo=${encodeURIComponent(poNo)}`))
      .set(auth())
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(ioExp.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(ioExp.body);
    const sheet = wb.worksheets[0]!;
    const exportedCodes: string[] = [];
    let headerRow = 0;
    let codeCol = 0;
    sheet.eachRow((row, rn) => {
      const vals = row.values as unknown[];
      if (headerRow === 0 && vals.includes('Item Code')) {
        headerRow = rn;
        codeCol = vals.indexOf('Item Code');
      } else if (headerRow > 0 && rn > headerRow) {
        const val = String(row.getCell(codeCol).value ?? '');
        if (val.startsWith('P30-407-')) exportedCodes.push(val);
      }
    });
    expect(exportedCodes.sort()).toEqual(['P30-407-L1', 'P30-407-L2', 'P30-407-L3', 'P30-407-L5']);
  });
});

describe('Priority 2 — Automated Purchase Follow-Ups & Follow Up Sheet Sync', () => {
  it('supports target revision preserving original date, follow-up logs, alert ack + re-arm, and idempotent sheet sync', async () => {
    // Expected delivery date = today + 3 days -> DUE_FOR_FOLLOWUP alert right away
    const todayIso = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const addDays = (iso: string, d: number) => {
      const [y, m, day] = iso.split('-').map(Number);
      return new Date(Date.UTC(y!, m! - 1, day! + d)).toISOString().slice(0, 10);
    };
    const poDate = addDays(todayIso, -12); // with 15d lead time -> target = today + 3d
    const itemFu = await mkItem('P30-FU-1', 'Followup Copper Coil', { qcRequired: false, leadTimeDays: 15 });

    const poRes = await request(app).post(api('/purchase-orders')).set(auth()).send({
      supplierId,
      poTypeId,
      poDate,
      deliveryDate: addDays(poDate, 15),
      issue: true,
      lines: [{ itemId: itemFu, poQty: '250', rate: '12', discountPct: '0', sources: [] }],
    });
    expect(poRes.status, JSON.stringify(poRes.body)).toBe(201);
    const poDetail = await request(app).get(api(`/purchase-orders/${poRes.body.data.id}`)).set(auth());
    const poNo = poDetail.body.data.po_no as string;
    const poLineId = Number(poDetail.body.data.lines[0].po_line_id);

    // List endpoint with status=ALL and Excel export must succeed cleanly on initial open
    const listAllRes = await request(app).get(api('/purchase-followups?page=1&pageSize=50&status=ALL')).set(auth());
    expect(listAllRes.status, JSON.stringify(listAllRes.body)).toBe(200);
    expect((listAllRes.body.data as Array<{ po_line_id: number }>).some((r) => r.po_line_id === poLineId)).toBe(true);
    expect(listAllRes.body.meta.summary.totalCount).toBeGreaterThanOrEqual(1);

    const fuExp = await request(app).get(api('/purchase-followups/export?format=xlsx&status=ALL')).set(auth());
    expect(fuExp.status).toBe(200);

    // Alerts include this line before acknowledgement
    const al1 = await request(app).get(api('/purchase-followups/alerts')).set(auth());
    expect(al1.status).toBe(200);
    expect((al1.body.data.alerts as Array<{ po_line_id: number }>).some((a) => a.po_line_id === poLineId)).toBe(true);

    // Acknowledge removes alert popup without hiding record from Follow-ups register
    const ackRes = await request(app).post(api(`/purchase-followups/${poLineId}/acknowledge`)).set(auth()).send({});
    expect(ackRes.status).toBe(200);

    const al2 = await request(app).get(api('/purchase-followups/alerts')).set(auth());
    expect((al2.body.data.alerts as Array<{ po_line_id: number }>).some((a) => a.po_line_id === poLineId)).toBe(false);

    // Record supplier follow-up (append-only)
    const recRes = await request(app).post(api(`/purchase-followups/${poLineId}/record`)).set(auth()).send({
      contacted: true,
      followupDate: todayIso,
      supplierResponse: 'Dispatch scheduled in 2 days',
      remarks: 'Spoke with sales coordinator',
      nextFollowupDate: addDays(todayIso, 2),
      ownerName: 'Saurabh',
    });
    expect(recRes.status).toBe(200);
    expect(recRes.body.data.log_count).toBe(1);

    // Revise target date -> original_expected_date stays poDate + 15d, current_target_date changes to today + 4d
    // Since new target date is 4 days away, a new alert (FOLLOWUP_TODAY) automatically re-arms!
    const newTarget = addDays(todayIso, 4);
    const revRes = await request(app).post(api(`/purchase-followups/${poLineId}/revise-target`)).set(auth()).send({
      newTargetDate: newTarget,
      reason: 'Supplier revised vehicle schedule',
    });
    expect(revRes.status).toBe(200);
    expect(revRes.body.data.original_expected_date).toBe(addDays(poDate, 15));
    expect(revRes.body.data.current_target_date).toBe(newTarget);
    expect(revRes.body.data.revision_count).toBe(1);
    expect(revRes.body.data.followup_status).toBe('FOLLOWUP_TODAY');

    const detRes = await request(app).get(api(`/purchase-followups/${poLineId}`)).set(auth());
    expect(detRes.status).toBe(200);
    expect(detRes.body.data.logs).toHaveLength(1);
    expect(detRes.body.data.revisions).toHaveLength(1);

    const al3 = await request(app).get(api('/purchase-followups/alerts')).set(auth());
    expect((al3.body.data.alerts as Array<{ po_line_id: number }>).some((a) => a.po_line_id === poLineId)).toBe(true);

    // Mock Google Sheets Follow Up tab with existing IMPORTRANGE cols (A..K, N) + manual R + matching row
    const gridRows: string[][] = Array.from({ length: 4 }, () => Array(40).fill(''));
    // Row 2 matches our PO item + has manual col R that must NEVER be overwritten!
    gridRows[1]![0] = 'P30-FU-1';
    gridRows[1]![6] = poNo;
    gridRows[1]![13] = '15';
    gridRows[1]![17] = 'MANUAL SHEET NOTE DO NOT TOUCH';
    const writeCalls: Array<Array<{ range: string; values: string[][] }>> = [];

    const mockClient: FollowUpSheetsClient = {
      async getTabMetadata() { return { sheetId: 0, rowCount: 100, columnCount: 40 }; },
      async expandColumns() { /* no-op */ },
      async getRange(_sid, range) {
        if (range.includes('AI1:AN1')) return [gridRows[0]!.slice(34, 40)];
        return gridRows.slice(1);
      },
      async batchUpdate(_sid, data) {
        writeCalls.push(data);
        for (const item of data) {
          const m = /!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(item.range);
          if (!m) continue;
          const colIdx = (col: string) => col.split('').reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
          const startC = colIdx(m[1]!);
          const rowIdx = Number(m[2]!) - 1;
          for (let r = 0; r < item.values.length; r++) {
            for (let c = 0; c < item.values[r]!.length; c++) {
              gridRows[rowIdx + r]![startC + c] = item.values[r]![c]!;
            }
          }
        }
      },
    };
    setFollowUpSheetsClientForTests(mockClient);

    const sync1 = await runFollowUpSheetSync({ mode: 'MANUAL' });
    expect(sync1.status).toBe('SUCCEEDED');
    expect(sync1.reconciledCount).toBeGreaterThanOrEqual(1);
    expect(gridRows[1]![0]).toBe('P30-FU-1');
    expect(gridRows[1]![17]).toBe('MANUAL SHEET NOTE DO NOT TOUCH');
    expect(gridRows[1]![34]).toBe(`FU:${poLineId}`);

    // Re-running sync is idempotent and does not duplicate rows or rewrite unchanged values
    const beforeCalls = writeCalls.length;
    const sync2 = await runFollowUpSheetSync({ mode: 'MANUAL' });
    expect(sync2.status).toBe('SUCCEEDED');
    expect(sync2.updatedCount).toBe(0);
    expect(writeCalls.length).toBe(beforeCalls);
  });
});
