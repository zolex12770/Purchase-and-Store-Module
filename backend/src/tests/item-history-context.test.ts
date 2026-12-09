/**
 * Item history by context (Release 1, WP-UI1): GET /items/:id/history?context=...
 *
 * The owner: "indent me sirf indent rkhna h or PO me sab kuchh" - the history opened from
 * an Indent shows ONLY indent records; opened from a PO it shows everything relevant to
 * the item. The server picks the sections, and each keeps its own permission gate.
 *
 * Fixture: one item with
 *   - an approved indent line (10),
 *   - an issued PO line drawn from it (10 at 100),
 *   - a GRN against that PO line (6, posted: MLN + stock),
 *   - a DIRECT GRN with no PO link (5, posted: MLN + stock),
 *   - a store-sheet GRN with no PO link anywhere (4, inserted as the store import left it,
 *     accepted 3 / rejected 1),
 *   - a requisition (approved 2) issued in full,
 *   - a direct issue of 1.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { secondApproverToken } from './second-approver.js';
import { typeLookup } from './type-lookups.js';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let viewerToken = '';
let itemId = 0;
let otherItemId = 0;
let supplierId = 0;
let adminUserId = 0;
const docs = {
  indentNo: '', indentLineId: 0, poNo: '', poLineId: 0, poGrnNo: '', directGrnNo: '', storeGrnNo: 'ZG/IHC/0001',
  storeGrnLineId: 0, requisitionNo: '', requisitionLineId: 0, issueSlipNo: '', directIssueNo: '',
};

const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
/** Any key that carries a purchase rate or value. */
const RATE_KEYS = /"(final_rate|rate|last_rate|amount|total_value|avg_rate|min_rate|max_rate|estimated_rate|estimated_value)"/;

async function history(token: string, context: string, extra = ''): Promise<Json> {
  const res = await request(app).get(api(`/items/${itemId}/history?context=${context}${extra}`)).set(auth(token));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as Json;
}
const keys = (d: Json) => (d.sections as Json[]).map((s) => s.key);
const section = (d: Json, key: string) => (d.sections as Json[]).find((s) => s.key === key)!;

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
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
  query = db.query as Q;
  app = createApp();
  adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken as string;
  adminUserId = Number((await query<{ id: number }>('SELECT id FROM users WHERE employee_id = $1', ['10221']))[0]!.id);

  const options = await request(app).get(api('/lookups/options')).set(auth(adminToken));
  const uoms = options.body.data.UOM as { id: number; code: string }[];
  const uomId = (uoms.find((u) => u.code === 'NOS') ?? uoms[0]!).id;
  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as number;
  };
  const indentTypeId = await typeLookup('INDENT_TYPE', 'IHC-IT', 'IHC Regular');
  const departmentId = await mk('DEPARTMENT', 'IHC-D', 'IHC Dept');
  const costCentreId = await mk('COST_CENTRE', 'IHC-CC', 'IHC Cost Centre');
  const sup = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'IHC Supplier', city: 'Pune', state: 'Maharashtra' });
  expect(sup.status).toBe(201);
  supplierId = sup.body.data.id as number;
  for (const code of ['IHC-ITEM', 'IHC-OTHER']) {
    const it = await request(app).post(api('/items')).set(auth(adminToken))
      .send({ itemCode: code, itemDescription: `History item ${code}`, uomId, standardRate: '90' });
    expect(it.status).toBe(201);
    if (code === 'IHC-ITEM') itemId = it.body.data.id as number; else otherItemId = it.body.data.id as number;
  }

  // Indent (approved) -> PO (issued) drawn from it.
  const indent = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId, departmentId, costCentreId, requiredByDate: '2027-01-31', submit: true,
    lines: [{ itemId, indentQty: '10', estimatedRate: '95' }, { itemId: otherItemId, indentQty: '3', estimatedRate: '95' }],
  });
  expect(indent.status, JSON.stringify(indent.body)).toBe(201);
  expect((await request(app).post(api(`/indents/${indent.body.data.id}/approve`)).set(auth(adminToken)).send({})).status).toBe(200);
  const indentDetail = (await request(app).get(api(`/indents/${indent.body.data.id}`)).set(auth(adminToken))).body.data as Json;
  docs.indentNo = indentDetail.indent_no;
  docs.indentLineId = (indentDetail.lines as Json[]).find((l) => l.item_id === itemId)!.indent_line_id;

  const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
    supplierId, issue: true,
    lines: [{ itemId, poQty: '10', rate: '100', discountPct: '0', sources: [{ indentLineId: docs.indentLineId, consumedQty: '10' }] }],
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  const poDetail = (await request(app).get(api(`/purchase-orders/${po.body.data.id}`)).set(auth(adminToken))).body.data as Json;
  docs.poNo = poDetail.po_no;
  docs.poLineId = (poDetail.lines as Json[])[0]!.id ?? (poDetail.lines as Json[])[0]!.po_line_id;

  // GRN against the PO line, and a DIRECT GRN with no PO link: both posted (MLN + stock).
  const poGrn = await request(app).post(api('/grn')).set(auth(adminToken))
    .send({ mode: 'PO', post: true, lines: [{ poLineId: docs.poLineId, grnQty: '6' }] });
  expect(poGrn.status, JSON.stringify(poGrn.body)).toBe(201);
  const direct = await request(app).post(api('/grn')).set(auth(adminToken)).send({
    mode: 'DIRECT', supplierId, post: true, challanNo: 'IHC-CH',
    lines: [{ itemId, grnQty: '5', rate: '100', batchNo: 'IHC-B', receiptLocation: 'BIN-IHC', qcRequired: false }],
  });
  expect(direct.status, JSON.stringify(direct.body)).toBe(201);
  const grnNos = await query<{ id: number; grn_no: string }>('SELECT id, grn_no FROM grn_headers WHERE id IN ($1, $2)', [poGrn.body.data.id, direct.body.data.id]);
  docs.poGrnNo = grnNos.find((g) => Number(g.id) === Number(poGrn.body.data.id))!.grn_no;
  docs.directGrnNo = grnNos.find((g) => Number(g.id) === Number(direct.body.data.id))!.grn_no;

  // A store-sheet GRN as the store import left it: posted, no PO on header or line, no creator.
  const storeId = Number((await query<{ id: number }>(
    `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, remarks, po_id)
     VALUES ($1, '2026-10-01', $2, 'POSTED', 'Live import from Google Sheets source', NULL) RETURNING id`,
    [docs.storeGrnNo, supplierId],
  ))[0]!.id);
  docs.storeGrnLineId = Number((await query<{ id: number }>(
    `INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, accepted_qty, rejected_qty, uom_id, rate)
     VALUES ($1, 1, NULL, $2, 'IHC-ITEM', 'History item IHC-ITEM', 4, 3, 1, $3, 100) RETURNING id`,
    [storeId, itemId, uomId],
  ))[0]!.id);

  // Requisition (approved 2) issued in full, then a direct issue of 1.
  const reqCreate = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
    departmentId, costCentreId, purpose: 'History test', lines: [{ itemId, requestedQty: 2 }], submit: true,
  });
  expect(reqCreate.status, JSON.stringify(reqCreate.body)).toBe(201);
  const reqId = reqCreate.body.data.id as number;
  const reqDetail = (await request(app).get(api(`/requisitions/${reqId}`)).set(auth(adminToken))).body.data as Json;
  docs.requisitionNo = reqDetail.requisition_no;
  docs.requisitionLineId = (reqDetail.lines as Json[])[0]!.requisition_line_id;
  expect((await request(app).post(api(`/requisitions/${reqId}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({})).status).toBe(200);
  const issue = await request(app).post(api(`/requisitions/${reqId}/issue`)).set(auth(adminToken))
    .send({ lines: [{ requisitionLineId: docs.requisitionLineId, issueQty: 2 }] });
  expect(issue.status, JSON.stringify(issue.body)).toBe(201);
  docs.issueSlipNo = issue.body.data.issueSlipNo;
  const di = await request(app).post(api('/inventory/direct-issues')).set(auth(adminToken)).send({
    recipientUserId: adminUserId, departmentId, costCentreId, purpose: 'History direct issue',
    lines: [{ itemId, issueQty: 1 }],
  });
  expect(di.status, JSON.stringify(di.body)).toBe(201);
  docs.directIssueNo = di.body.data.issueNo;

  // A Viewer: item.view and requisition.view, no po.view / grn.view / dashboard.analyze.
  const roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data as { id: number; code: string }[];
  const viewer = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: 'TIHCVIEW', employeeName: 'History viewer', designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: [roles.find((r) => r.code === 'VIEWER')!.id],
  });
  expect(viewer.status, JSON.stringify(viewer.body)).toBe(201);
  viewerToken = (await request(app).post(api('/auth/login')).send({ employeeId: 'TIHCVIEW', password: PASSWORD })).body.data.accessToken as string;
}, 240_000);

afterAll(async () => { await closeDb?.(); });

describe('item history by context', () => {
  it('Indent history displays only Indent records', async () => {
    const d = await history(adminToken, 'indent');
    expect(d.context).toBe('indent');
    expect(keys(d)).toEqual(['indent']);
    const rows = section(d, 'indent').rows as Json[];
    const indentLines = await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM purchase_indent_lines WHERE item_id = $1', [itemId]);
    expect(rows.length).toBe(Number(indentLines[0]!.n));
    expect(section(d, 'indent').total).toBe(Number(indentLines[0]!.n));
    expect(rows.map((r) => r.indent_line_id)).toEqual([docs.indentLineId]);
    expect(rows[0]!.indent_no).toBe(docs.indentNo);
    expect(Number(rows[0]!.ordered_qty)).toBe(10);
    // Nothing from any other module, and no purchase rate anywhere in the answer.
    const body = JSON.stringify(d);
    expect(body).not.toMatch(RATE_KEYS);
    for (const other of [docs.poNo, docs.poGrnNo, docs.directGrnNo, docs.storeGrnNo, docs.requisitionNo, docs.issueSlipNo, docs.directIssueNo]) {
      expect(body, other).not.toContain(other);
    }
    expect((d.summary as Json[]).map((s) => s.key)).toEqual(['indented_qty', 'ordered_qty', 'pending_indent_qty']);
    expect(Number((d.summary as Json[])[0]!.value)).toBe(10);
  });

  it('PO history displays the complete relevant item history', async () => {
    const d = await history(adminToken, 'po');
    expect(keys(d)).toEqual(['indent', 'po', 'grn', 'qc', 'requisition', 'issue', 'stock', 'movement']);
    expect((section(d, 'indent').rows as Json[]).map((r) => r.indent_no)).toEqual([docs.indentNo]);
    const po = section(d, 'po').rows as Json[];
    expect(po.map((r) => r.po_line_id)).toEqual([docs.poLineId]);
    expect(Number(po[0]!.final_rate)).toBe(100);
    expect(Number(po[0]!.received_qty)).toBe(6);
    expect(Number(po[0]!.open_pending_qty)).toBe(4);

    // Every GRN line of the item, with or without a PO link.
    const grn = section(d, 'grn').rows as Json[];
    expect(grn.map((r) => r.grn_no).sort()).toEqual([docs.poGrnNo, docs.directGrnNo, docs.storeGrnNo].sort());
    expect(section(d, 'grn').total).toBe(3);
    expect(grn.find((r) => r.grn_no === docs.poGrnNo)!.po_no).toBe(docs.poNo);
    for (const no of [docs.directGrnNo, docs.storeGrnNo]) {
      const r = grn.find((x) => x.grn_no === no)!;
      expect(r.po_no, no).toBeNull();
      expect(r.supplier_name, no).toBe('IHC Supplier');
    }
    expect(grn.find((r) => r.grn_no === docs.directGrnNo)!.mln_no).toBeTruthy();

    // QC: the store receipt that recorded a rejection.
    const qc = section(d, 'qc').rows as Json[];
    expect(qc.map((r) => r.grn_line_id)).toContain(docs.storeGrnLineId);
    expect(Number(qc.find((r) => r.grn_line_id === docs.storeGrnLineId)!.rejected_qty)).toBe(1);

    const req = section(d, 'requisition').rows as Json[];
    expect(req.map((r) => r.requisition_no)).toEqual([docs.requisitionNo]);

    // Issues: the requisition slip AND the direct issue.
    const issues = section(d, 'issue').rows as Json[];
    expect(issues.map((r) => r.issue_no).sort()).toEqual([docs.issueSlipNo, docs.directIssueNo].sort());
    expect(issues.find((r) => r.issue_no === docs.directIssueNo)!.issue_kind).toBe('DIRECT');
    expect(new Set(issues.map((r) => r.row_key)).size).toBe(issues.length);

    // Stock lots: 6 + 5 received with MLNs, 3 issued -> 8 available.
    const stock = section(d, 'stock').rows as Json[];
    expect(stock.reduce((a, r) => a + Number(r.availableQty), 0)).toBe(8);

    // Movement: two inwards, the requisition issue and the direct issue.
    const movement = section(d, 'movement').rows as Json[];
    expect(movement.map((r) => r.txn_type).sort()).toEqual(['DIRECT_ISSUE', 'GRN_INWARD', 'GRN_INWARD', 'REQUISITION_ISSUE']);

    const summary = Object.fromEntries((d.summary as Json[]).map((s) => [s.key, Number(s.value)]));
    expect(summary).toEqual({ live_stock: 8, po_qty: 10, grn_qty: 15, pending_grn_qty: 4 });
  });

  it('a store GRN without a PO link appears in the GRN context too', async () => {
    const d = await history(adminToken, 'grn');
    expect(keys(d)).toEqual(['po', 'grn', 'qc', 'receipt']);
    const grn = section(d, 'grn').rows as Json[];
    const store = grn.find((r) => r.grn_no === docs.storeGrnNo)!;
    expect(store).toBeTruthy();
    expect(store.po_no).toBeNull();
    expect(store.supplier_name).toBe('IHC Supplier');
    expect(Number(store.accepted_qty)).toBe(3);
    // Receipt lots: one MLN per posted ERP GRN line (the store import made none).
    const receipt = section(d, 'receipt').rows as Json[];
    expect(receipt.map((r) => r.grn_no).sort()).toEqual([docs.poGrnNo, docs.directGrnNo].sort());
    expect((d.summary as Json[]).map((s) => s.key)).toEqual(['pending_grn_qty', 'last_receipt_date', 'last_rate']);
  });

  it('VIEWER gets no PO section and no purchase rate', async () => {
    for (const context of ['po', 'grn']) {
      const d = await history(viewerToken, context);
      expect(keys(d), context).not.toContain('po');
      expect(JSON.stringify(d), context).not.toMatch(RATE_KEYS);
    }
    const po = await history(viewerToken, 'po');
    // What the Viewer may see stays: indent, receipts, requisitions and their issue slips.
    expect(keys(po)).toEqual(['indent', 'grn', 'qc', 'requisition', 'issue', 'stock', 'movement']);
    // No direct_issue.view: the direct issue is not listed, the requisition slip is.
    expect((section(po, 'issue').rows as Json[]).map((r) => r.issue_no)).toEqual([docs.issueSlipNo]);
    const grnCtx = await history(viewerToken, 'grn');
    expect((grnCtx.summary as Json[]).map((s) => s.key)).toEqual(['pending_grn_qty', 'last_receipt_date']);
  });

  it('the requisition context leads with requested / approved / issued / pending, then issues', async () => {
    const d = await history(adminToken, 'requisition');
    expect(keys(d)).toEqual(['requisition', 'issue']);
    const r = (section(d, 'requisition').rows as Json[])[0]!;
    expect(r.requisition_line_id).toBe(docs.requisitionLineId);
    expect(Number(r.requested_qty)).toBe(2);
    expect(Number(r.approved_qty)).toBe(2);
    expect(Number(r.issued_qty)).toBe(2);
    expect(Number(r.pending_qty)).toBe(0);
    expect(JSON.stringify(d)).not.toMatch(RATE_KEYS);
  });

  it('the direct-issue context shows the lots the issue screen offers, then issues', async () => {
    const d = await history(adminToken, 'direct_issue');
    expect(keys(d)).toEqual(['stock', 'issue']);
    const mlns = await request(app).get(api(`/items/${itemId}/mlns`)).set(auth(adminToken));
    expect(mlns.status).toBe(200);
    expect(section(d, 'stock').rows).toEqual(mlns.body.data.mlns);
    const available = (d.summary as Json[]).find((s) => s.key === 'mln_available_qty')!;
    expect(Number(available.value)).toBe(Number(mlns.body.data.mlnStockQty));
  });

  it('limit caps the rows; total still counts every record', async () => {
    const d = await history(adminToken, 'po', '&limit=2');
    expect(d.limit).toBe(2);
    expect(section(d, 'grn').rows).toHaveLength(2);
    expect(section(d, 'grn').total).toBe(3);
    expect(section(d, 'movement').rows).toHaveLength(2);
    expect(section(d, 'movement').total).toBe(4);
  });

  it('stock-alignment entries are hidden from the movement by default and can be shown', async () => {
    await query(
      `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_no, inward_qty, outward_qty, balance_qty, txn_date)
       VALUES ($1, 'SHEET_SYNC', 'SHEET', 'IHC-SHEET', 0, 0, 8, '2026-11-01')`,
      [itemId],
    );
    const hidden = section(await history(adminToken, 'po'), 'movement');
    expect(hidden.total).toBe(4);
    expect(hidden.note).toMatch(/1 entry written by the Google sheet stock alignment is hidden/);
    const shown = section(await history(adminToken, 'po', '&hideAlignment=false'), 'movement');
    expect(shown.total).toBe(5);
    expect((shown.rows as Json[]).map((r) => r.txn_type)).toContain('SHEET_SYNC');
  });

  it('refuses an unknown context and a missing one, and an unknown item', async () => {
    for (const q of ['?context=everything', '']) {
      const res = await request(app).get(api(`/items/${itemId}/history${q}`)).set(auth(adminToken));
      expect(res.status, q).toBe(422);
    }
    const missing = await request(app).get(api('/items/99999999/history?context=po')).set(auth(adminToken));
    expect(missing.status).toBe(404);
  });

  it('GET /items/:id keeps its contract for the Item Master', async () => {
    const res = await request(app).get(api(`/items/${itemId}`)).set(auth(adminToken));
    expect(res.status).toBe(200);
    for (const k of ['summary', 'rateHistory', 'suppliers', 'openIndents', 'indentHistory', 'grnHistory', 'requisitions', 'issueHistory', 'stockLedger', 'historyLimit']) {
      expect(res.body.data, k).toHaveProperty(k);
    }
  });
});
