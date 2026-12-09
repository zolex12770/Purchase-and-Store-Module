/**
 * p8 (owner directive 3-Dec-2026, P0): the lookups outside the sheet sync's own import that
 * identified an Indent / PO / GRN by its number alone, now by (financial year, number)
 * (fy-design.md Appendix B item 10):
 *
 *  - the store GRN link repair (admin/store-grn-links.ts): a GRN tab row names the PO of the FY
 *    its 'P.o Date' tells (rule R2) before SEVERAL_POS; tab rows go to the GRN of their own FY;
 *  - the receipt evidence (purchase-order/receipt-evidence.ts): a store-sheet receipt counts on
 *    the PO of its 'P.o Date' FY only;
 *  - the supplier-mapping scan (masters/supplier-mapping.ts): the PO / GRN tab rows of a document
 *    are those of its FY; a GRN tab row names its PO by rule R2;
 *  - the FMS reconciliation (inventory/fms-recon.routes.ts): an FMS row names the GRN of the FY
 *    of its txn date (else the only FY the ERP holds the number in);
 *  - the PO / indent reconcile (google-sync/sheet-po-indent-reconcile.ts): each FY's PO is
 *    reconciled with its own FY's rows; a merged document is left for the split tool.
 *
 * Real PGlite database, migrated and seeded from scratch.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;
const code = (s: string) => `P8L${T}-${s}`;

const GRN_HEAD = ['GRN No', 'GRN Date', 'Supplier Name', 'Item Code', 'Item Name', 'Unit', 'Recieved Qty', 'Po No', 'P.o Date'];
const grnRow = (no: string, date: string, c: string, qty: number, poNo: string, poDate: string, sup = '') =>
  [no, date, sup, c, `Item ${c}`, 'NOS', String(qty), poNo, poDate];
const PO_HEAD = ['Indent No.', 'Date', 'PO No', 'Item Code', 'Item Description', 'Indent Qty ', 'PO Qty', 'UOM', 'Rate/pc', 'Supplier Name'];
const poRow = (date: string, no: string, c: string, qty: number, sup: string) =>
  ['', date, no, c, `Item ${c}`, '', String(qty), 'NOS', '10', sup];
const INDENT_HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Department'];

let uomId = 0;
const items = new Map<string, number>();
async function item(c: string, category = 'GENERAL'): Promise<number> {
  const got = items.get(c);
  if (got) return got;
  const id = Number((await query<{ id: string }>(
    `INSERT INTO items (item_code, item_description, uom_id, inventory_category, is_active, live_stock_qty)
     VALUES ($1, $2, $3, $4, TRUE, 0) RETURNING id`, [c, `Item ${c}`, uomId, category]))[0]!.id);
  items.set(c, id);
  return id;
}
async function supplier(name: string, verification = 'VERIFIED', origin = 'MASTER'): Promise<number> {
  return Number((await query<{ id: string }>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active)
     VALUES ($1, $2, $3, $4, TRUE) RETURNING id`, [`SUP-${name.replace(/\W+/g, '-')}`, name, verification, origin]))[0]!.id);
}
/** A PO as the register import left it (sheet-owned: created_by NULL), its lines [code, qty]. */
async function mkPo(no: string, date: string, supplierId: number, lines: Array<[string, number]>): Promise<{ id: number; lines: number[] }> {
  const id = Number((await query<{ id: string }>(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status) VALUES ($1, $2, $3, 'OPEN') RETURNING id`,
    [no, date, supplierId]))[0]!.id);
  const ids: number[] = [];
  for (const [i, [c, q]] of lines.entries()) {
    ids.push(Number((await query<{ id: string }>(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 10) RETURNING id`, [id, i + 1, await item(c), c, `Item ${c}`, q, uomId]))[0]!.id));
  }
  return { id, lines: ids };
}
/** A GRN as the store import left it: POSTED, no PO on the header or the lines. */
async function mkGrn(no: string, date: string, supplierId: number, lines: Array<[string, number]>): Promise<{ id: number; lines: number[] }> {
  const id = Number((await query<{ id: string }>(
    `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, remarks) VALUES ($1, $2, $3, 'POSTED', 'Live import from Google Sheets source') RETURNING id`,
    [no, date, supplierId]))[0]!.id);
  const ids: number[] = [];
  for (const [i, [c, q]] of lines.entries()) {
    ids.push(Number((await query<{ id: string }>(
      `INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty, accepted_qty, rejected_qty, uom_id, rate)
       VALUES ($1, $2, $3, $4, $5, $6, $6, 0, $7, 10) RETURNING id`, [id, i + 1, await item(c), c, `Item ${c}`, q, uomId]))[0]!.id));
  }
  return { id, lines: ids };
}

let grnTab: string[][] = [GRN_HEAD];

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
  app.locals.storeGrnTabReader = async (sheet: string) => (sheet === 'GRN' ? grnTab : []);
  adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken;
  uomId = Number((await query<{ id: number }>(`SELECT id FROM lookups WHERE category = 'UOM' AND code = 'NOS'`))[0]!.id);
}, 120_000);

afterAll(async () => { await closeDb?.(); });

/* ── Store GRN links + receipt evidence ───────────────────────────────────────────────────── */

describe('store GRN links: rule R2 before SEVERAL_POS, tab rows by (FY, GRN)', () => {
  const PO = `Z/${T}L/00001`;
  const A = code('A');
  let sup = 0;
  let po25: { id: number; lines: number[] };
  let po26: { id: number; lines: number[] };
  const g: Record<string, { id: number; lines: number[] }> = {};

  beforeAll(async () => {
    sup = await supplier(`P8 Link Supplier ${T}`);
    po25 = await mkPo(PO, '2026-02-10', sup, [[A, 10]]);
    po26 = await mkPo(PO, '2026-11-10', sup, [[A, 10]]);
    g.byDate = await mkGrn(`ZG/${T}L/0001`, '2026-11-20', sup, [[A, 4]]);
    g.blank = await mkGrn(`ZG/${T}L/0002`, '2026-11-21', sup, [[A, 3]]);
    // One GRN number in two FYs, each with its own tab row.
    g.old = await mkGrn(`ZG/${T}L/0003`, '2026-03-05', sup, [[A, 2]]);
    g.new = await mkGrn(`ZG/${T}L/0003`, '2026-11-22', sup, [[A, 1]]);
    grnTab = [
      GRN_HEAD,
      // P.o Date 10-Feb-2026: the FY 2025-26 PO, though the GRN is of FY 2026-27.
      grnRow(`ZG/${T}L/0001`, '20-Nov-2026', A, 4, PO, '10-Feb-2026'),
      // No P.o Date: the latest PO dated no later than the GRN + 30 days holding the item.
      grnRow(`ZG/${T}L/0002`, '21-Nov-2026', A, 3, PO, ''),
      grnRow(`ZG/${T}L/0003`, '05-Mar-2026', A, 2, PO, '10-Feb-2026'),
      grnRow(`ZG/${T}L/0003`, '22-Nov-2026', A, 1, PO, '10-Nov-2026'),
    ];
  });

  it('links each receipt to the PO of the FY its P.o Date names, and each GRN to its own FY\'s tab row', async () => {
    const res = await request(app).post(api('/admin/data-management/repair/link-store-grns')).set(auth(adminToken)).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = res.body.data;
    const linkOf = (grn: { lines: number[] }) => d.links.find((l: { grnLineId: number }) => l.grnLineId === grn.lines[0]);
    expect(d.held.filter((h: { grnNo: string }) => h.grnNo.includes(`${T}L/`))).toEqual([]);
    expect(linkOf(g.byDate)).toMatchObject({ poId: po25.id, poLineId: po25.lines[0], tabRows: [2] });
    expect(linkOf(g.blank)).toMatchObject({ poId: po26.id, poLineId: po26.lines[0], tabRows: [3] });
    expect(linkOf(g.old)).toMatchObject({ poId: po25.id, poLineId: po25.lines[0], tabRows: [4], grnQty: '2.0000' });
    expect(linkOf(g.new)).toMatchObject({ poId: po26.id, poLineId: po26.lines[0], tabRows: [5], grnQty: '1.0000' });
  });

  it('holds SEVERAL_POS only when neither the P.o Date nor the dates tell which', async () => {
    const PO2 = `Z/${T}L/00002`;
    const B = code('B');
    await mkPo(PO2, '2026-03-01', sup, [[B, 5]]);
    await mkPo(PO2, '2026-11-01', sup, [[B, 5]]);
    // Dated 31 days and more before both POs: no PO qualifies by date, and the P.o Date is blank.
    const early = await mkGrn(`ZG/${T}L/0009`, '2026-01-01', sup, [[B, 1]]);
    const saved = grnTab;
    grnTab = [GRN_HEAD, grnRow(`ZG/${T}L/0009`, '01-Jan-2026', B, 1, PO2, '')];
    try {
      const d = (await request(app).post(api('/admin/data-management/repair/link-store-grns')).set(auth(adminToken)).send({})).body.data;
      const held = d.held.find((h: { grnLineId: number }) => h.grnLineId === early.lines[0]);
      expect(held).toMatchObject({ reason: 'SEVERAL_POS' });
      expect(d.links.some((l: { grnLineId: number }) => l.grnLineId === early.lines[0])).toBe(false);
    } finally {
      grnTab = saved;
    }
  });

  it('counts a store-sheet receipt on the PO of its P.o Date FY only (receipt evidence)', async () => {
    const { runSync } = await import('../modules/google-sync/engine.js');
    const tab = [
      GRN_HEAD,
      grnRow(`ZG/${T}E/0101`, '20-Nov-2026', A, 2, PO, '10-Feb-2026'), // FY 2025-26's PO
      grnRow(`ZG/${T}E/0102`, '20-Nov-2026', A, 1, PO, ''), // no P.o Date: either FY's PO of the number
    ];
    const run = await runSync({ trigger: 'SCHEDULED', sheets: ['GRN'], grnMode: 'RECONCILE', reader: async (s: string) => (s === 'GRN' ? tab : []) });
    expect(run.status).not.toBe('FAILED');
    const issues = await query<{ business_key: string; incoming_value: Record<string, unknown> }>(
      `SELECT business_key, incoming_value FROM google_sync_errors
        WHERE sheet_name = 'GRN' AND error_code = 'MISSING_IN_ERP' AND resolved_at IS NULL AND business_key LIKE $1 ORDER BY business_key`,
      [`ZG/${T}E/%`]);
    expect(issues.map((i) => [i.business_key, i.incoming_value.poFy ?? null])).toEqual([
      [`ZG/${T}E/0101 / ${A}`, '2025-26'], [`ZG/${T}E/0102 / ${A}`, null],
    ]);
    const list = await request(app).get(api('/purchase-orders')).query({ search: PO, pageSize: 50 }).set(auth(adminToken));
    expect(list.status).toBe(200);
    const counts = Object.fromEntries((list.body.data as Array<{ id: number; store_sheet_receipts: number }>)
      .map((r) => [r.id, r.store_sheet_receipts]));
    expect(counts).toEqual({ [po25.id]: 2, [po26.id]: 1 });
    const doc = await request(app).get(api(`/purchase-orders/${po26.id}`)).set(auth(adminToken));
    expect(doc.body.data.storeSheetReceipts.map((r: { grnNo: string }) => r.grnNo)).toEqual([`ZG/${T}E/0102`]);
  });
});

/* ── Supplier mapping ─────────────────────────────────────────────────────────────────────── */

describe('supplier-mapping scan: tab rows of the document\'s own FY; GRN rows name their PO by R2', () => {
  it('proposes each FY\'s PO its own FY\'s supplier, and a GRN the supplier of the PO its P.o Date names', async () => {
    const alpha = await supplier(`P8 Alpha Metals ${T}`);
    const beta = await supplier(`P8 Beta Extrusions ${T}`);
    const holder = await supplier(`P8 Placeholder ${T}`, 'UNVERIFIED', 'SYNC_BLANK');
    const PO = `Z/${T}M/00001`;
    const PO2 = `Z/${T}M/00002`;
    const C = code('C');
    const old = await mkPo(PO, '2026-02-25', holder, [[C, 150]]);
    const cur = await mkPo(PO, '2026-11-13', holder, [[C, 5000]]);
    await mkPo(PO2, '2026-03-01', alpha, [[C, 1]]);
    const po2New = await mkPo(PO2, '2026-11-01', beta, [[C, 1]]);
    const grn = await mkGrn(`ZG/${T}M/0001`, '2026-11-20', holder, [[C, 1]]);
    const tabs: Record<string, string[][]> = {
      'Purchase Order': [PO_HEAD, poRow('25-Feb-2026', PO, C, 150, `P8 Alpha Metals ${T}`), poRow('13-Nov-2026', PO, C, 5000, `P8 Beta Extrusions ${T}`)],
      GRN: [GRN_HEAD, grnRow(`ZG/${T}M/0001`, '20-Nov-2026', C, 1, PO2, '01-Nov-2026')],
    };
    const { buildFindings } = await import('../modules/masters/supplier-mapping.js');
    const { findings } = await buildFindings(async (s: string) => tabs[s] ?? []);
    const of = (type: string, id: number) => findings.find((f) => f.type === type && f.documentId === id)!;
    expect(of('PO', old.id)).toMatchObject({ proposedSupplierId: alpha, assessment: 'PROPOSED_STRONG', sourceValue: `P8 Alpha Metals ${T}` });
    expect(of('PO', cur.id)).toMatchObject({ proposedSupplierId: beta, assessment: 'PROPOSED_STRONG', sourceValue: `P8 Beta Extrusions ${T}` });
    expect(of('PO', old.id).sourceRef).toMatchObject({ rows: [2] });
    expect(of('PO', cur.id).sourceRef).toMatchObject({ rows: [3] });
    const g = of('GRN', grn.id);
    expect(g.proposedSupplierId).toBe(beta);
    expect(g.evidence.find((e) => e.source === 'GRN_TAB' && e.ref === PO2)).toMatchObject({ supplierId: beta });
    expect(po2New.id).toBeGreaterThan(0);
  });
});

/* ── FMS reconciliation ───────────────────────────────────────────────────────────────────── */

describe('FMS reconciliation: an FMS row names the GRN of the FY of its txn date', () => {
  let txnSeq = 0;
  const fmsRow = async (c: string, qty: number, ref: string, date: string) => {
    txnSeq += 1;
    await query(
      `INSERT INTO inventory_transactions
         (txn_no, category, item_id, item_code, txn_type, direction, quantity, uom, balance_qty_after,
          reference_doc_type, reference_doc_no, source_spreadsheet_id, source_tab, source_row_index, source_key,
          status, txn_date, origin, created_by_name)
       VALUES ($1, 'RM', $2, $3, 'GRN_INWARD', 'IN', $4, 'Nos', 0, 'GRN', $5, 'P8-SHEET', 'GRN Inward', $6, $7,
               'POSTED', $8, 'SHEET', 'Google Sheet Sync')`,
      [`P8F-${T}-${txnSeq}`, await item(c, 'RM'), c, qty, ref, 100 + txnSeq, `p8f-${T}-${txnSeq}`, date],
    );
  };

  it('matches each FY\'s GRN with its own FMS row, a number held in one FY by that FY, and keys sync errors by their FY', async () => {
    const sup = await supplier(`P8 FMS Supplier ${T}`);
    const X = code('X');
    await item(X, 'RM');
    const G1 = `TF${T}/GRN/0001`;
    const G2 = `TF${T}/GRN/0002`;
    await mkGrn(G1, '2026-03-10', sup, [[X, 5]]);
    await mkGrn(G1, '2026-11-10', sup, [[X, 7]]);
    await mkGrn(G2, '2026-03-30', sup, [[X, 9]]);
    await fmsRow(X, 5, G1, '2026-03-11');
    await fmsRow(X, 7, G1, '2026-11-10');
    // Entered on 3 April: the ERP holds G2 in FY 2025-26 only.
    await fmsRow(X, 9, G2, '2026-04-03');
    const [job] = await query<{ id: number }>("INSERT INTO google_sync_jobs (status, trigger_source, sheet_id) VALUES ('SUCCESS', 'MANUAL', 'TEST') RETURNING id");
    await query(
      `INSERT INTO google_sync_errors (job_id, sheet_name, row_number, business_key, severity, error_code, error_message)
       VALUES ($1, 'GRN', 77, $2, 'CONFLICT', 'QTY_MISMATCH', 'test')`, [job!.id, `${G1} / ${X} [FY 2025-26]`]);

    const res = await request(app).get(api('/inventory/fms-reconciliation/summary')).query({ search: `TF${T}` }).set(auth(adminToken));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const b = res.body.data.buckets;
    expect([b.matched.count, b.qty_mismatch.count, b.missing_erp.count, b.missing_fms.count, b.duplicates.count])
      .toEqual([3, 0, 0, 0, 0]);
    expect(b.matched).toMatchObject({ erpQty: 21, fmsQty: 21 });

    const rec = await request(app).get(api('/inventory/fms-reconciliation/records'))
      .query({ bucket: 'matched', search: `TF${T}`, pageSize: 10 }).set(auth(adminToken));
    expect(rec.status).toBe(200);
    expect(rec.body.data.map((r: { grn_no: string; grn_date: string; erp_grn_qty: string | number; fms_qty: string | number }) =>
      [r.grn_no, String(r.grn_date).slice(0, 10), Number(r.erp_grn_qty), Number(r.fms_qty)])
      .sort((a: unknown[], b: unknown[]) => String(a[1]).localeCompare(String(b[1])))).toEqual([
      [G1, '2026-03-10', 5, 5], [G2, '2026-03-30', 9, 9], [G1, '2026-11-10', 7, 7],
    ]);

    const failed = await request(app).get(api('/inventory/fms-reconciliation/records'))
      .query({ bucket: 'failed', search: `TF${T}`, pageSize: 10 }).set(auth(adminToken));
    expect(failed.body.data).toMatchObject([{ grn_no: G1, item_code: X, grn_date: expect.stringMatching(/^2026-03-10/) }]);
  });
});

/* ── PO / indent reconcile ────────────────────────────────────────────────────────────────── */

describe('PO / indent reconcile: each FY\'s PO with its own FY\'s rows', () => {
  it('leaves two FYs\' POs of one number each with its own line, and a merged PO for the split tool', async () => {
    const sup = await supplier(`P8 Reconcile Supplier ${T}`);
    const R1 = code('R1');
    const R2 = code('R2');
    const PO = `Z/${T}R/00001`;
    const MERGED = `Z/${T}R/00002`;
    const old = await mkPo(PO, '2026-02-25', sup, [[R1, 150]]);
    const cur = await mkPo(PO, '2026-11-13', sup, [[R2, 5000]]);
    // Merged before p8: one FY 2026-27 header holding both years' lines.
    const merged = await mkPo(MERGED, '2026-11-13', sup, [[R1, 150], [R2, 5000]]);
    const tabs: Record<string, string[][]> = {
      'Purchase Indent': [INDENT_HEAD],
      'Purchase Order': [
        PO_HEAD,
        poRow('25-Feb-2026', PO, R1, 150, `P8 Reconcile Supplier ${T}`),
        poRow('13-Nov-2026', PO, R2, 5000, `P8 Reconcile Supplier ${T}`),
        poRow('25-Feb-2026', MERGED, R1, 150, `P8 Reconcile Supplier ${T}`),
        poRow('13-Nov-2026', MERGED, R2, 5000, `P8 Reconcile Supplier ${T}`),
      ],
    };
    const { reconcileSheetPosAndIndents } = await import('../modules/google-sync/sheet-po-indent-reconcile.js');
    const report = await reconcileSheetPosAndIndents(undefined, async (s: string) => tabs[s] ?? []);
    const lines = (id: number) => query<{ item_code: string; po_qty: string }>(
      'SELECT item_code, po_qty::text AS po_qty FROM purchase_order_lines WHERE po_id = $1 ORDER BY line_no', [id]);
    expect(await lines(old.id)).toEqual([{ item_code: R1, po_qty: '150.0000' }]);
    expect(await lines(cur.id)).toEqual([{ item_code: R2, po_qty: '5000.0000' }]);
    expect(await lines(merged.id)).toEqual([{ item_code: R1, po_qty: '150.0000' }, { item_code: R2, po_qty: '5000.0000' }]);
    expect(report.notes.filter((n) => n.includes(`${T}R/`))).toEqual([
      `PO ${MERGED} (FY 2026-27): the sheet also lists it in a financial year the ERP does not hold; left for the FY split tool.`,
    ]);
  });
});

describe('the date a row\'s FY is read from', () => {
  it('reads every format the document date is stored from, and never falls back to today', async () => {
    const { parseSheetDateOrNull, parseSheetDate } = await import('../modules/google-sync/engine.js');
    // '15 October 2026' (the live PO sheet) is stored as 15-Oct-2026: its FY is 2026-27, not unknown.
    for (const [cell, iso] of [['15 October 2026', '2026-10-15'], ['25-Feb-2026', '2026-02-25'], ['05/03/2026', '2026-03-05'],
      ['2026-04-01', '2026-04-01'], ['46000', '2025-12-09']] as const) {
      expect([cell, parseSheetDateOrNull(cell)]).toEqual([cell, iso]);
      expect(parseSheetDate(cell)).toBe(iso);
    }
    for (const cell of ['', '   ', 'not a date', null, undefined]) expect(parseSheetDateOrNull(cell)).toBeNull();
  });
});
