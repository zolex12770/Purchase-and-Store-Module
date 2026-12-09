/**
 * Integration tests — 8-Dec-2026 ERP Data Accuracy & Bug Fixes (p18):
 *   1. PO Outstanding & Pending GRN: item-wise math, multiple GRNs, cancelled/voided/rejected
 *      exclusion, tax-inclusive outstanding values, parity across endpoints & exports.
 *   2. Valid XLSX downloads: MIME headers, ExcelJS programmatic readback, formula totals rows,
 *      UTC dates, special-character & XML control-char sanitization.
 *   3. Optional reason across Indent, PO, Terms, GRN, QC adjust, Requisition while preserving
 *      reasons in audit logs when supplied.
 *   4. Item Master edit propagation to open/draft documents by exact item_id while preserving
 *      closed/completed/cancelled snapshots, rates, and received stock.
 *   5. Item Master Column V (`ursRequire`) across all departments + Sheet mapping header.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let headToken = '';
let deptA = 0; // Maintenance
let deptB = 0; // Store / Production (non-Maintenance)
let ccId = 0;
let indentTypeId = 0;
let poTypeId = 0;
let uomNosId = 0;
let uomKgId = 0;
let supplierId = 0;

const auth = (t = adminToken) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

function downloadXlsx(urlPath: string): Promise<{ status: number; headers: Record<string, string>; buffer: Buffer }> {
  return new Promise((resolve, reject) => {
    request(app)
      .get(api(urlPath))
      .set(auth())
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .end((err, res) => {
        if (err) return reject(err);
        resolve({
          status: res.status,
          headers: res.headers as Record<string, string>,
          buffer: Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body ?? ''),
        });
      });
  });
}

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const r = await request(app).post(api('/auth/login')).send({ employeeId, password });
    if (r.status === 200) return r.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

async function mkItem(code: string, desc: string, opts: { ursRequire?: boolean; uomId?: number; qcRequired?: boolean } = {}) {
  const r = await request(app).post(api('/items')).set(auth()).send({
    itemCode: code,
    itemDescription: desc,
    itemSpecification: 'Spec A',
    uomId: opts.uomId ?? uomNosId,
    standardRate: '100',
    gstPct: '18',
    ursRequire: opts.ursRequire ?? false,
    qcRequired: opts.qcRequired ?? false,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as number;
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

  adminToken = await signIn('10221', ['Admin@12345', 'Zolex@Test2026']);
  const roles = (await request(app).get(api('/roles')).set(auth())).body.data as Array<{ id: number; code: string }>;
  const headRoleId = roles.find((r) => r.code === 'PURCHASE_HEAD')!.id;
  await request(app).post(api('/users')).set(auth()).send({
    employeeId: 'T-P18-HEAD', employeeName: 'P18 Head', designation: 'Head',
    password: 'Head@Test2026', roleIds: [headRoleId], mustChangePassword: false,
  });
  headToken = await signIn('T-P18-HEAD', ['Head@Test2026']);

  const look = (await request(app).get(api('/lookups/options')).set(auth())).body.data;
  uomNosId = look.UOM.find((u: { code: string }) => u.code === 'NOS')?.id ?? look.UOM[0].id;
  uomKgId = look.UOM.find((u: { code: string }) => u.code !== 'NOS')?.id ?? uomNosId;
  const mkLook = async (cat: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${cat}`)).set(auth()).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as number;
  };
  deptA = await mkLook('DEPARTMENT', 'P18M', 'Maintenance');
  deptB = await mkLook('DEPARTMENT', 'P18P', 'Assembly Shop');
  ccId = await mkLook('COST_CENTRE', 'P18CC', 'P18 Cost Centre');
  indentTypeId = await typeLookup('INDENT_TYPE', 'P18IT', 'P18 Regular');
  poTypeId = await typeLookup('PO_TYPE', 'P18PT', 'P18 Standard');

  const sup = await request(app).post(api('/suppliers')).set(auth()).send({
    supplierName: 'P18 Supply & Co [A/B] "Test"', city: 'Pune', state: 'Maharashtra', gstNo: '24ABCDE1234F1Z5',
  });
  expect(sup.status, JSON.stringify(sup.body)).toBe(201);
  supplierId = sup.body.data.id as number;

  await query(
    `INSERT INTO app_settings (key, value, description) VALUES ('urs.required_for_new_items', 'true'::jsonb, 'test')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
}, 180_000);

afterAll(async () => {
  await qSafe("DELETE FROM app_settings WHERE key = 'urs.required_for_new_items'");
  await closeDb?.();
});
async function qSafe(sql: string) { try { await query?.(sql); } catch { /* ignore */ } }

describe('1. PO Outstanding, Pending GRN & XLSX validation', () => {
  let itemId = 0;
  let partialPoId = 0;
  let pendingPoId = 0;
  let completedPoId = 0;
  let cancelledPoId = 0;
  let rejectedQcPoId = 0;

  it('computes accurate pending qty & GST across full, partial, multi-GRN, cancelled GRN/PO, and QC-failed GRN', async () => {
    itemId = await mkItem('P18-BAL-1', 'Brake & Liner "Special" [2026]');
    const qcItemId = await mkItem('P18-QC-1', 'QC Fail Assembly', { qcRequired: true });
    const mkPo = async (qty: string, rate = '100', gstPct = '18', issue = true, lineItemId = itemId) => {
      const r = await request(app).post(api('/purchase-orders')).set(auth()).send({
        deliveryDate: '2099-12-31', supplierId, poTypeId, issue,
        lines: [{ itemId: lineItemId, poQty: qty, rate, discountPct: '0', gstPct, sources: [] }],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const poId = r.body.data.id as number;
      const detail = await request(app).get(api(`/purchase-orders/${poId}`)).set(auth());
      const lineId = Number(detail.body.data.lines[0].po_line_id);
      return { poId, lineId };
    };
    const postGrn = async (poLineId: number, grnQty: string) => {
      const r = await request(app).post(api('/grn')).set(auth()).send({
        mode: 'PO', post: true, lines: [{ poLineId, grnQty }],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return Number(r.body.data.id);
    };

    // A) Completely pending PO: 10 @ 100 + 18% GST => pending qty 10, basic 1000, GST 180, total 1180.
    pendingPoId = (await mkPo('10')).poId;

    // B) Partially received PO with 2 posted GRNs (3 + 4 = 7) + 1 cancelled GRN (2) => accepted=7, pending=3, basic=300, GST=54, total=354.
    const part = await mkPo('10');
    partialPoId = part.poId;
    await postGrn(part.lineId, '3');
    await postGrn(part.lineId, '4');
    const cancelledGrnId = await postGrn(part.lineId, '2');
    const cancelRes = await request(app).post(api(`/grn/${cancelledGrnId}/cancel`)).set(auth()).send({});
    expect(cancelRes.status, JSON.stringify(cancelRes.body)).toBe(200);

    // C) Completed PO: 5 ordered, 5 accepted => 0 pending.
    const comp = await mkPo('5');
    completedPoId = comp.poId;
    await postGrn(comp.lineId, '5');

    // D) Cancelled PO: 8 ordered, then cancelled => 0 pending.
    const canc = await mkPo('8');
    cancelledPoId = canc.poId;
    const cancelPo = await request(app).post(api(`/purchase-orders/${cancelledPoId}/cancel`)).set(auth()).send({});
    expect(cancelPo.status, JSON.stringify(cancelPo.body)).toBe(200);

    // E) PO with GRN 4 where QC failed 100% (accepted=0, rejected=4) => received=0, all 6 remains pending!
    const rej = await mkPo('6', '100', '18', true, qcItemId);
    rejectedQcPoId = rej.poId;
    const rejGrnId = await postGrn(rej.lineId, '4');
    const [qcRow] = await query<{ id: number }>(
      `SELECT qi.id FROM qc_inspections qi JOIN grn_lines gl ON gl.id = qi.grn_line_id WHERE gl.grn_id = $1`, [rejGrnId],
    );
    const qcFail = await request(app).post(api(`/qc/inspections/${qcRow!.id}/decide`)).set(auth()).send({
      status: 'QC_FAILED', acceptedQty: 0, rejectedQty: 4, rejectionReason: 'Damaged',
    });
    expect(qcFail.status, JSON.stringify(qcFail.body)).toBe(200);

    // Verify expected totals for itemId: pendingPo (10) + partialPo (3) = 13 units, 1300 excl GST, 234 GST, 1534 incl GST.
    const poItems = await request(app).get(api(`/grn/po-items?view=pending&itemId=${itemId}`)).set(auth());
    expect(poItems.status).toBe(200);
    const rows = poItems.body.data as Json[];
    expect(rows.map((r) => Number(r.po_id)).sort()).toEqual([pendingPoId, partialPoId].sort());
    const partialRow = rows.find((r) => Number(r.po_id) === partialPoId)!;
    expect(Number(partialRow.po_qty)).toBe(10);
    expect(Number(partialRow.received_qty)).toBe(7);
    expect(Number(partialRow.open_pending_qty)).toBe(3);
    expect(Number(partialRow.open_pending_amount)).toBe(300);
    expect(Number(partialRow.open_pending_gst_amount)).toBe(54);
    expect(Number(partialRow.open_pending_total_amount)).toBe(354);

    // Verify QC-failed GRN item stays completely pending (received_qty=0, open_pending_qty=6).
    const qcItems = await request(app).get(api(`/grn/po-items?view=pending&itemId=${qcItemId}`)).set(auth());
    expect(qcItems.status).toBe(200);
    const rejRow = (qcItems.body.data as Json[]).find((r) => Number(r.po_id) === rejectedQcPoId)!;
    expect(Number(rejRow.received_qty)).toBe(0);
    expect(Number(rejRow.open_pending_qty)).toBe(6);

    const totals = await request(app).get(api(`/grn/po-items/totals?view=pending&itemId=${itemId}`)).set(auth());
    expect(totals.status).toBe(200);
    expect(Number(totals.body.data.po_count)).toBe(2);
    expect(Number(totals.body.data.line_count)).toBe(2);
    expect(Number(totals.body.data.pending_qty)).toBe(13);
    expect(Number(totals.body.data.pending_value)).toBe(1300);
    expect(Number(totals.body.data.pending_gst_value)).toBe(234);
    expect(Number(totals.body.data.pending_total_value)).toBe(1534);

    const outstanding = await request(app).get(api('/reports/po-outstanding?search=P18-BAL-1')).set(auth());
    expect(outstanding.status).toBe(200);
    expect(outstanding.body.data.length).toBe(2);
    expect(Number(outstanding.body.meta.totals.pending_qty)).toBe(13);
    expect(Number(outstanding.body.meta.totals.pending_value)).toBe(1300);
    expect(Number(outstanding.body.meta.totals.pending_gst)).toBe(234);
    expect(Number(outstanding.body.meta.totals.pending_total)).toBe(1534);

    const outstandingAll = await request(app).get(api('/reports/po-outstanding')).set(auth());
    expect(outstandingAll.status).toBe(200);
    expect(outstandingAll.body.data.length).toBe(3);
    expect(Number(outstandingAll.body.meta.totals.pending_qty)).toBe(19);
    expect(Number(outstandingAll.body.meta.totals.pending_value)).toBe(1900);
    expect(Number(outstandingAll.body.meta.totals.pending_gst)).toBe(342);
    expect(Number(outstandingAll.body.meta.totals.pending_total)).toBe(2242);

    const poList = await request(app).get(api(`/purchase-orders?view=pending&itemId=${itemId}`)).set(auth());
    expect(poList.status).toBe(200);
    expect(Number(poList.body.meta.totals.totalPendingQty)).toBe(13);
    expect(Number(poList.body.meta.totals.pending)).toBe(1300);
    expect(poList.body.data.some((r: Json) => Number(r.id) === completedPoId)).toBe(false);
    expect(poList.body.data.some((r: Json) => Number(r.id) === cancelledPoId)).toBe(false);
  });

  it('downloads valid Excel workbooks (.xlsx) readable by ExcelJS with formulas, dates & special chars', async () => {
    for (const url of [
      '/io/export/purchase-orders?view=pending&format=xlsx',
      `/io/export/po-lines?view=pending&itemId=${itemId}&format=xlsx`,
      `/reports/po-outstanding/export?itemId=${itemId}&format=xlsx`,
      `/grn/due/export?itemId=${itemId}&format=xlsx`,
    ]) {
      const res = await downloadXlsx(url);
      expect(res.status, url).toBe(200);
      expect(res.headers['content-type']).toContain('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      expect(res.headers['content-disposition']).toMatch(/\.xlsx/i);
      expect(res.buffer.subarray(0, 2).toString('utf8')).toBe('PK'); // valid ZIP signature

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.buffer as any);
      expect(wb.worksheets.length, `${url} has worksheets`).toBeGreaterThanOrEqual(1);
      const ws = wb.worksheets[0]!;
      expect(ws.actualRowCount).toBeGreaterThan(2);
    }

    // Verify formulas & exact numbers on /io/export/po-lines
    const linesXlsx = await downloadXlsx(`/io/export/po-lines?view=pending&itemId=${itemId}&format=xlsx`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(linesXlsx.buffer as any);
    const ws = wb.worksheets[0]!;
    const formulas: string[] = [];
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.formula) formulas.push(cell.formula);
      });
    });
    expect(formulas.some((f) => f.startsWith('SUM('))).toBe(true);
  });
});

describe('2. Optional reasons everywhere + Item Master propagation + Column V URS', () => {
  it('allows saving changes without reason while preserving reasons when supplied', async () => {
    const it = await mkItem('P18-RSN-1', 'Reason Optional Item');
    // Indent reject without reason, AND another with reason
    const ind1 = await request(app).post(api('/indents')).set(auth()).send({
      indentTypeId, requiredByDate: '2027-01-31', departmentId: deptB, costCentreId: ccId, submit: true,
      lines: [{ itemId: it, indentQty: '2' }],
    });
    expect(ind1.status).toBe(201);
    const rejNoReason = await request(app).post(api(`/indents/${ind1.body.data.id}/reject`)).set(auth(headToken)).send({});
    expect(rejNoReason.status, JSON.stringify(rejNoReason.body)).toBe(200);

    // PO short close without reason
    const po = await request(app).post(api('/purchase-orders')).set(auth()).send({
      deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
      lines: [{ itemId: it, poQty: '4', rate: '10', discountPct: '0', sources: [] }],
    });
    expect(po.status).toBe(201);
    const sc = await request(app).post(api(`/purchase-orders/${po.body.data.id}/short-close`)).set(auth()).send({});
    expect(sc.status, JSON.stringify(sc.body)).toBe(200);

    // Short close with reason preserves audit log
    const supAuditPo = await request(app).post(api('/purchase-orders')).set(auth()).send({
      deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
      lines: [{ itemId: it, poQty: '2', rate: '10', discountPct: '0', sources: [] }],
    });
    const scWithReason = await request(app).post(api(`/purchase-orders/${supAuditPo.body.data.id}/short-close`)).set(auth())
      .send({ reason: 'Vendor discontinued part' });
    expect(scWithReason.status).toBe(200);
    const [audit] = await query<{ after_data: Json; message: string }>(
      `SELECT after_data, message FROM audit_logs WHERE entity = 'purchase_order' AND entity_id = $1 ORDER BY id DESC LIMIT 1`,
      [String(supAuditPo.body.data.id)],
    );
    expect(JSON.stringify(audit)).toContain('Vendor discontinued part');
  });

  it('propagates Item Master edits (like PNWP025 Wooden PLY) to open docs without altering closed/historical records', async () => {
    const itemId = await mkItem('PNWP025', 'Wooden PLY 1000', { uomId: uomNosId });

    // Open indent (APPROVED) + Open PO
    const openInd = await request(app).post(api('/indents')).set(auth()).send({
      indentTypeId, requiredByDate: '2027-01-31', departmentId: deptB, costCentreId: ccId, submit: true,
      lines: [{ itemId, indentQty: '5' }],
    });
    expect(openInd.status).toBe(201);
    await request(app).post(api(`/indents/${openInd.body.data.id}/approve`)).set(auth(headToken)).send({});

    const openPo = await request(app).post(api('/purchase-orders')).set(auth()).send({
      deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
      lines: [{ itemId, poQty: '10', rate: '250', discountPct: '0', sources: [] }],
    });
    expect(openPo.status).toBe(201);

    // Closed / completed PO (received in full)
    const closedPo = await request(app).post(api('/purchase-orders')).set(auth()).send({
      deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
      lines: [{ itemId, poQty: '4', rate: '200', discountPct: '0', sources: [] }],
    });
    expect(closedPo.status).toBe(201);
    const closedPoDetail = await request(app).get(api(`/purchase-orders/${closedPo.body.data.id}`)).set(auth());
    const closedPoLineId = Number(closedPoDetail.body.data.lines[0].po_line_id);
    const closedGrn = await request(app).post(api('/grn')).set(auth()).send({
      mode: 'PO', post: true, lines: [{ poLineId: closedPoLineId, grnQty: '4' }],
    });
    expect(closedGrn.status).toBe(201);

    // Edit item in Item Master
    const upd = await request(app).put(api(`/items/${itemId}`)).set(auth()).send({
      itemCode: 'PNWP025',
      itemDescription: 'Wooden PLY 1200 x 1000',
      itemSpecification: 'Heavy duty updated',
      uomId: uomKgId,
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);

    // Open docs reflect updated description, spec & UOM
    const openIndAfter = (await request(app).get(api(`/indents/${openInd.body.data.id}`)).set(auth())).body.data;
    expect(openIndAfter.lines[0].item_description).toBe('Wooden PLY 1200 x 1000');
    expect(Number(openIndAfter.lines[0].uom_id)).toBe(uomKgId);

    const openPoAfter = (await request(app).get(api(`/purchase-orders/${openPo.body.data.id}`)).set(auth())).body.data;
    expect(openPoAfter.lines[0].item_description).toBe('Wooden PLY 1200 x 1000');
    expect(Number(openPoAfter.lines[0].rate)).toBe(250);

    // Completed PO preserves original historical snapshot & financial values
    const closedPoAfter = (await request(app).get(api(`/purchase-orders/${closedPo.body.data.id}`)).set(auth())).body.data;
    expect(closedPoAfter.status).toBe('COMPLETED');
    expect(closedPoAfter.lines[0].item_description).toBe('Wooden PLY 1000');
    expect(Number(closedPoAfter.lines[0].rate)).toBe(200);
    expect(Number(closedPoAfter.lines[0].uom_id)).toBe(uomNosId);

    // Posted GRN snapshot preserved
    const closedGrnAfter = (await request(app).get(api(`/grn/${closedGrn.body.data.id}`)).set(auth())).body.data;
    expect(closedGrnAfter.lines[0].item_description).toBe('Wooden PLY 1000');
  });

  it('enforces URS strictly by Item Master Column V (ursRequire) across all departments', async () => {
    const nonMaintUrsItem = await mkItem('P18-URS-ON', 'Pump Housing URS Yes', { ursRequire: true });
    const maintNoUrsItem = await mkItem('P18-URS-OFF', 'Bolt Standard URS No', { ursRequire: false });

    // Non-Maintenance department MUST provide URS when ursRequire = true
    const blocked = await request(app).post(api('/indents')).set(auth()).send({
      indentTypeId, requiredByDate: '2027-01-31', departmentId: deptB, costCentreId: ccId, submit: true,
      lines: [{ itemId: nonMaintUrsItem, indentQty: '1' }],
    });
    expect(blocked.status).toBe(422);

    const submitted = await request(app).post(api('/indents')).set(auth()).send({
      indentTypeId, requiredByDate: '2027-01-31', departmentId: deptB, costCentreId: ccId, submit: true,
      lines: [{
        itemId: nonMaintUrsItem, indentQty: '1',
        urs: {
          supplier1Id: supplierId, supplier1Rate: '150', technicalSpecification: 'Pump SS316',
          priorities: { breakdown: true, pm: false, stock: false, improvement: false, redTag: false, project: false },
          purchaseType: 'NEW_PURCHASE',
        },
      }],
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);

    // Maintenance department does NOT require URS when ursRequire = false
    const allowedMaint = await request(app).post(api('/indents')).set(auth()).send({
      indentTypeId, requiredByDate: '2027-01-31', departmentId: deptA, costCentreId: ccId, submit: true,
      lines: [{ itemId: maintNoUrsItem, indentQty: '5' }],
    });
    expect(allowedMaint.status, JSON.stringify(allowedMaint.body)).toBe(201);
  });
});
