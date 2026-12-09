/**
 * p8/lists: every list, detail and search that shows or finds an Indent / PO / GRN is FY-aware.
 *
 * The company's registers restart their numbers every 1 April (migration 120: UNIQUE (financial_year,
 * number)). Two documents with ONE number in two FYs (headers inserted dated 2026-02-25 -> FY 2025-26
 * and 2026-11-13 -> FY 2026-27; the BEFORE INSERT trigger fills financial_year) must be listed
 * separately, each with its FY, and every list takes an optional `fy` filter.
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
let token = '';
const ids: Record<string, number> = {};
const auth = () => ({ Authorization: `Bearer ${token}` });
const api = (p: string) => `/api/v1${p}`;

const IND = 'ZI/FY/0275';
const PO = 'Z/FY/00275';
const GRN = 'ZG/FY/0011';

async function get(path: string, params: Record<string, string | number> = {}) {
  const res = await request(app).get(api(path)).query(params).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { data: unknown; meta?: Record<string, unknown> };
}
const rowsOf = <T = Record<string, unknown>>(b: { data: unknown }) => b.data as T[];
const fyById = (rows: Array<Record<string, unknown>>, idKey = 'id') =>
  Object.fromEntries(rows.map((r) => [Number(r[idKey]), r.financial_year]));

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
  const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  token = login.body.data.accessToken;
  const adminId = Number((await query<{ id: number }>("SELECT id FROM users WHERE employee_id = '10221'"))[0]!.id);

  const options = await request(app).get(api('/lookups/options')).set(auth());
  const uomId = options.body.data.UOM[0].id as number;
  for (const [key, name] of [['supOld', 'FY Rachna Metal'], ['supNew', 'FY New India Extrusions']] as const) {
    const s = await request(app).post(api('/suppliers')).set(auth()).send({ supplierName: name, city: 'Pune', state: 'Maharashtra' });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    ids[key] = s.body.data.id;
  }
  const item = await request(app).post(api('/items')).set(auth()).send({ itemCode: 'FYCU31', itemDescription: 'FY copper rod', uomId, standardRate: '10' });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  ids.item = item.body.data.id;

  // Two indents, two POs and two GRNs: one number each, one document per FY. financial_year is not
  // given: the trigger fills it from the date.
  const one = async <T = { id: number }>(sql: string, params: unknown[]) => (await query<T>(sql, params))[0]!;
  for (const [k, date, qty] of [['Old', '2026-02-25', 150], ['New', '2026-11-13', 5000]] as const) {
    ids[`ind${k}`] = (await one(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, requested_by_user_id)
       VALUES ($1, $2::date, 'APPROVED', $3) RETURNING id`, [IND, date, adminId])).id;
    ids[`indLine${k}`] = (await one(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, approval_status, approved_qty,
                                          approval_decided_at, approval_authority)
       VALUES ($1, 1, $2, 'FYCU31', 'FY copper rod', $3, 'APPROVED', $3, now(), 'SUPER_ADMIN') RETURNING id`, [ids[`ind${k}`], ids.item, qty])).id;
    ids[`po${k}`] = (await one(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, source_mode)
       VALUES ($1, $2::date, $3, 'OPEN', 'INDENT') RETURNING id`, [PO, date, k === 'Old' ? ids.supOld : ids.supNew])).id;
    ids[`poLine${k}`] = (await one(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate, uom_id)
       VALUES ($1, 1, $2, 'FYCU31', 'FY copper rod', $3, 10, $4) RETURNING id`, [ids[`po${k}`], ids.item, qty - 50, uomId])).id;
    await query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, $4)',
      [ids[`poLine${k}`], ids[`indLine${k}`], ids[`ind${k}`], qty - 50]);
    const grnDate = k === 'Old' ? '2026-03-01' : '2026-11-20';
    ids[`grn${k}`] = (await one(
      `INSERT INTO grn_headers (grn_no, grn_date, po_id, supplier_id, status)
       VALUES ($1, $2::date, $3, $4, 'DRAFT') RETURNING id`, [GRN, grnDate, ids[`po${k}`], k === 'Old' ? ids.supOld : ids.supNew])).id;
    await query(
      `INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, uom_id)
       VALUES ($1, 1, $2, $3, 'FYCU31', 'FY copper rod', 10, $4)`, [ids[`grn${k}`], ids[`poLine${k}`], ids.item, uomId]);
  }
  const fys = await query<{ t: string; fy: string }>(
    `SELECT 'i' || id AS t, financial_year AS fy FROM purchase_indent_headers WHERE indent_no = $1
     UNION ALL SELECT 'p' || id, financial_year FROM purchase_order_headers WHERE po_no = $2
     UNION ALL SELECT 'g' || id, financial_year FROM grn_headers WHERE grn_no = $3`, [IND, PO, GRN]);
  expect(Object.fromEntries(fys.map((r) => [r.t, r.fy]))).toEqual({
    [`i${ids.indOld}`]: '2025-26', [`i${ids.indNew}`]: '2026-27',
    [`p${ids.poOld}`]: '2025-26', [`p${ids.poNew}`]: '2026-27',
    [`g${ids.grnOld}`]: '2025-26', [`g${ids.grnNew}`]: '2026-27',
  });
}, 120_000);

afterAll(async () => { await closeDb?.(); });

const FY_BOTH = (oldId: number, newId: number) => ({ [oldId]: '2025-26', [newId]: '2026-27' });

describe('Indent lists', () => {
  it('GET /indents lists both same-number indents with their FY, and fy filters', async () => {
    const all = rowsOf(await get('/indents', { docNo: IND, pageSize: 50 }));
    expect(fyById(all)).toEqual(FY_BOTH(ids.indOld!, ids.indNew!));
    const old = rowsOf(await get('/indents', { docNo: IND, fy: '2025-26' }));
    expect(old.map((r) => Number(r.id))).toEqual([ids.indOld]);
    const both = rowsOf(await get('/indents', { docNo: IND, fy: '2025-26,2026-27' }));
    expect(both).toHaveLength(2);
    // The search box finds both too, and sorts by FY when asked.
    const found = rowsOf(await get('/indents', { search: IND.toLowerCase(), sortBy: 'financialYear', sortDir: 'asc' }));
    expect(found.map((r) => r.financial_year)).toEqual(['2025-26', '2026-27']);
  });

  it('refuses a malformed FY instead of ignoring it', async () => {
    for (const bad of ['2026', '2026-28', 'FY 2026-27']) {
      const res = await request(app).get(api('/indents')).query({ fy: bad }).set(auth());
      expect(res.status, bad).toBe(422);
    }
  });

  it('GET /indents/:id carries the FY; its linked POs carry theirs', async () => {
    const d = (await get(`/indents/${ids.indOld}`)).data as Record<string, unknown> & { linkedPurchaseOrders: Array<Record<string, unknown>> };
    expect(d.indent_no).toBe(IND);
    expect(d.financial_year).toBe('2025-26');
    expect(d.linkedPurchaseOrders.map((p) => [Number(p.po_id), p.financial_year])).toEqual([[ids.poOld, '2025-26']]);
  });

  it('pending-lines: FY per line, fy and indentId filters pick one of the two', async () => {
    const all = rowsOf(await get('/indents/pending-lines', { indentNo: IND, pageSize: 50 }));
    expect(fyById(all, 'indent_id')).toEqual(FY_BOTH(ids.indOld!, ids.indNew!));
    const byId = rowsOf(await get('/indents/pending-lines', { indentId: ids.indNew! }));
    expect(byId.map((r) => [Number(r.indent_id), r.financial_year])).toEqual([[ids.indNew, '2026-27']]);
    const byFy = rowsOf(await get('/indents/pending-lines', { indentNo: IND, fy: '2025-26' }));
    expect(byFy.map((r) => Number(r.indent_id))).toEqual([ids.indOld]);
    // Each line names its own PO (by id and FY), never the other year's PO with the same number.
    const linked = all.find((r) => Number(r.indent_id) === ids.indNew)!.linked_pos as Array<Record<string, unknown>>;
    expect(linked).toEqual([{ id: ids.poNew, poNo: PO, financialYear: '2026-27' }]);
  });

  it('pending-lines export has an FY column', async () => {
    const res = await request(app).get(api('/indents/pending-lines/export')).query({ indentNo: IND })
      .set(auth()).buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Buffer);
    const ws = wb.worksheets[0]!;
    const head = (ws.getRow(1).values as unknown[]).slice(1);
    expect(head.slice(0, 3)).toEqual(['Indent No', 'FY', 'Indent Date']);
    const fys = [2, 3].map((n) => ws.getRow(n).getCell(2).value).sort();
    expect(fys).toEqual(['2025-26', '2026-27']);
  });

  it('eligible-lines and eligible-items carry the FY and take the fy filter', async () => {
    const lines = rowsOf(await get('/indents/eligible-lines', { search: IND }));
    expect(fyById(lines, 'indent_id')).toEqual(FY_BOTH(ids.indOld!, ids.indNew!));
    const old = rowsOf(await get('/indents/eligible-lines', { search: IND, fy: '2025-26' }));
    expect(old.map((r) => Number(r.indent_id))).toEqual([ids.indOld]);
    const items = rowsOf<{ lines: Array<{ indentId: number; financialYear: string }> }>(await get('/indents/eligible-items', { search: IND }));
    expect(Object.fromEntries(items[0]!.lines.map((l) => [l.indentId, l.financialYear]))).toEqual(FY_BOTH(ids.indOld!, ids.indNew!));
  });
});

describe('Purchase order lists', () => {
  it('GET /purchase-orders lists both POs separately (nothing merged by number), with FY and fy filter', async () => {
    const all = rowsOf(await get('/purchase-orders', { docNo: PO, pageSize: 50 }));
    expect(fyById(all)).toEqual(FY_BOTH(ids.poOld!, ids.poNew!));
    // Each keeps its own supplier and quantities.
    const byId = new Map(all.map((r) => [Number(r.id), r]));
    expect(byId.get(ids.poOld!)!.supplier_name).toBe('FY Rachna Metal');
    expect(byId.get(ids.poNew!)!.supplier_name).toBe('FY New India Extrusions');
    expect(Number(byId.get(ids.poOld!)!.total_po_qty)).toBe(100);
    expect(Number(byId.get(ids.poNew!)!.total_po_qty)).toBe(4950);
    const fy = rowsOf(await get('/purchase-orders', { docNo: PO, fy: '2026-27' }));
    expect(fy.map((r) => Number(r.id))).toEqual([ids.poNew]);
    // The unfiltered "All Purchase Orders" list holds both, too.
    const plain = rowsOf(await get('/purchase-orders', { pageSize: 100 }));
    expect(plain.filter((r) => r.po_no === PO)).toHaveLength(2);
  });

  it('GET /purchase-orders/:id carries the FY, its source indents and GRNs carry theirs', async () => {
    const d = (await get(`/purchase-orders/${ids.poNew}`)).data as Record<string, unknown> & {
      sourceIndents: Array<Record<string, unknown>>; grns: Array<Record<string, unknown>>;
      lines: Array<{ sources: Array<Record<string, unknown>> }>;
    };
    expect(d.financial_year).toBe('2026-27');
    expect(d.sourceIndents.map((s) => [Number(s.indentId), s.financialYear])).toEqual([[ids.indNew, '2026-27']]);
    expect(d.lines[0]!.sources.map((s) => s.indent_financial_year)).toEqual(['2026-27']);
    expect(d.grns.map((g) => [Number(g.id), g.financial_year])).toEqual([[ids.grnNew, '2026-27']]);
  });
});

describe('GRN lists', () => {
  it('GET /grn lists both same-number GRNs with their FY and their own PO FY; fy filters', async () => {
    const all = rowsOf(await get('/grn', { docNo: GRN, pageSize: 50 }));
    expect(fyById(all)).toEqual(FY_BOTH(ids.grnOld!, ids.grnNew!));
    expect(Object.fromEntries(all.map((r) => [Number(r.id), r.po_financial_year]))).toEqual(FY_BOTH(ids.grnOld!, ids.grnNew!));
    const fy = rowsOf(await get('/grn', { docNo: GRN, fy: '2025-26' }));
    expect(fy.map((r) => Number(r.id))).toEqual([ids.grnOld]);
    // Searching the PO number finds both GRNs (each through its own PO).
    const byPo = rowsOf(await get('/grn', { search: PO }));
    expect(byPo.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual([ids.grnOld, ids.grnNew].sort((a, b) => a! - b!));
  });

  it('GET /grn/:id carries its FY and its PO by id with the PO FY', async () => {
    const d = (await get(`/grn/${ids.grnOld}`)).data as Record<string, unknown> & { purchaseOrders: unknown[]; lines: Array<Record<string, unknown>> };
    expect(d.financial_year).toBe('2025-26');
    expect(d.po_financial_year).toBe('2025-26');
    expect(d.purchaseOrders).toEqual([{ id: ids.poOld, poNo: PO, financialYear: '2025-26' }]);
    expect(d.poNumbers).toEqual([PO]);
    expect(d.lines[0]!.po_financial_year).toBe('2025-26');
  });

  it('GET /grn/po-items lists the lines of both POs with their FY; fy filters', async () => {
    const res = await get('/grn/po-items', { docNo: PO, view: 'all' });
    const rows = rowsOf(res);
    expect(Object.fromEntries(rows.map((r) => [Number(r.po_id), r.po_financial_year]))).toEqual(FY_BOTH(ids.poOld!, ids.poNew!));
    const fy = rowsOf(await get('/grn/po-items', { docNo: PO, view: 'all', fy: '2026-27' }));
    expect(fy.map((r) => Number(r.po_id))).toEqual([ids.poNew]);
  });
});

describe('Global search and reports', () => {
  it('search by number returns every FY\'s document, with its FY badge, exact matches first', async () => {
    const body = (await get('/search', { q: IND })).data as { groups: Array<{ entity: string; results: Array<Record<string, string>> }> };
    const of = (e: string) => body.groups.find((g) => g.entity === e)?.results ?? [];
    expect(Object.fromEntries(of('indent').map((r) => [Number(r.id), r.financialYear]))).toEqual(FY_BOTH(ids.indOld!, ids.indNew!));
    expect(of('indent').map((r) => r.route).sort()).toEqual([`/indents/${ids.indNew}`, `/indents/${ids.indOld}`].sort());
    const po = (await get('/search', { q: PO })).data as typeof body;
    const pos = po.groups.find((g) => g.entity === 'po')!.results;
    expect(Object.fromEntries(pos.map((r) => [Number(r.id), r.financialYear]))).toEqual(FY_BOTH(ids.poOld!, ids.poNew!));
    const grn = (await get('/search', { q: GRN })).data as typeof body;
    const grns = grn.groups.find((g) => g.entity === 'grn')!.results;
    expect(Object.fromEntries(grns.map((r) => [Number(r.id), r.financialYear]))).toEqual(FY_BOTH(ids.grnOld!, ids.grnNew!));
  });

  it('GET /search/financial-years lists the FYs each register holds, newest first', async () => {
    const d = (await get('/search/financial-years')).data as Record<string, unknown>;
    expect(d.indent).toEqual(['2026-27', '2025-26']);
    expect(d.po).toEqual(['2026-27', '2025-26']);
    expect(d.grn).toEqual(['2026-27', '2025-26']);
    expect(d.all).toEqual(['2026-27', '2025-26']);
    expect(d.current).toMatch(/^\d{4}-\d{2}$/);
  });

  it('GRN due report: one row per PO line with the PO FY; fy filters', async () => {
    const rows = rowsOf(await get('/grn/due', { status: 'ALL', poNo: PO, pageSize: 100 }));
    expect(Object.fromEntries(rows.map((r) => [Number(r.po_id), r.financial_year]))).toEqual(FY_BOTH(ids.poOld!, ids.poNew!));
    const fy = rowsOf(await get('/grn/due', { status: 'ALL', poNo: PO, fy: '2025-26' }));
    expect(fy.map((r) => Number(r.po_id))).toEqual([ids.poOld]);
    const byPo = rowsOf(await get('/grn/due', { status: 'ALL', poNo: PO, view: 'po' }));
    expect(byPo).toHaveLength(2);
  });

  it('history rows carry the FY by document id; the audit lookup goes by id, not by the shared number', async () => {
    const hist = rowsOf(await get('/history', { documentNo: IND, module: 'INDENT', level: 'DOCUMENT', pageSize: 100 }));
    const fyOfDoc = Object.fromEntries(hist.map((r) => [Number(r.document_id), r.financial_year]));
    expect(fyOfDoc).toEqual(FY_BOTH(ids.indOld!, ids.indNew!));
    for (const k of ['Old', 'New'] as const) {
      await query(`INSERT INTO audit_logs (action, entity, entity_id, entity_label, message) VALUES ('UPDATE', 'purchase_indent', $1, $2, $3)`,
        [String(ids[`ind${k}`]), IND, `edit ${k}`]);
    }
    const byLabel = rowsOf(await get('/history/audit', { documentNo: IND }));
    expect(byLabel.map((r) => r.message).sort()).toEqual(['edit New', 'edit Old']);
    const byId = rowsOf(await get('/history/audit', { documentNo: IND, module: 'INDENT', documentId: ids.indOld! }));
    expect(byId.map((r) => r.message)).toEqual(['edit Old']);
  });

  it('report registers carry an FY column and both documents', async () => {
    for (const [key, no] of [['indent-register', IND], ['po-register', PO], ['grn-register', GRN]] as const) {
      const res = await request(app).get(api(`/reports/${key}`)).query({ search: no, dateFrom: '2026-01-01', dateTo: '2026-12-31' }).set(auth());
      expect(res.status, `${key} ${JSON.stringify(res.body)}`).toBe(200);
      const fys = (res.body.data as Array<Record<string, string>>).map((r) => r.financial_year).sort();
      expect(fys, key).toEqual(['2025-26', '2026-27']);
      expect((res.body.meta.columns as Array<{ key: string }>).map((c) => c.key), key).toContain('financial_year');
    }
  });
});
