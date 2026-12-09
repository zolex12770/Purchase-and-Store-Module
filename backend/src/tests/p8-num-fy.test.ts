/**
 * p8/num (owner directive 3-Dec-2026, P0): Indent / PO / GRN numbers restart every 1 April, so a
 * document is (financial_year, number) (migration 120). This file proves, on a fresh database:
 *
 *  1. Numbering per FY: the counter, the highest number and the "already taken" check are per FY
 *     (a number held only by another FY is free); the register width is kept across FYs; the FY is
 *     the FY of the DOCUMENT date in local time; reservations serialise; daily series unchanged.
 *     The 3-Dec data shapes: FY 2026-27 max ZI/RM/0241 with FY 2025-26 holding ZI/RM/0242..0277 ->
 *     ZI/RM/0242; PO FY 2026-27 max 00319 -> Z/RM/00320; dated 2027-04-01 -> ZI/RM/0001, Z/RM/00001,
 *     ZG/RM/0001. Admin repair-sequences counts per FY and never lowers a counter.
 *  2. A date edit across 1 April on the indent / PO / GRN (draft and posted) edit routes is a
 *     readable 422 naming the FY; a date moved inside the FY saves.
 *  3. Permanent delete and the test-document void never pick one of several FYs' documents by number:
 *     422 / 409 listing id, FY and date; financialYear (or id) chooses; the tombstone records the FY;
 *     a PO's foreign stock movements are matched to its GRNs by reference_id, never by number.
 *  4. Exports: a Financial Year column right after the number; a PO's source indent of another FY
 *     reads ZI/OM/0168 (FY 2025-26).
 *  5. Prints: an indent reference on a PO, and a PO reference on a GRN, of another FY carry the FY.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';

/** p12 review: a date later than today in India, from the clock (fixed calendar dates stop being "future"). */
const istDate = (ms: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const TOMORROW_IST = istDate(Date.now() + 86_400_000);
const MONTH_AHEAD_IST = istDate(Date.now() + 31 * 86_400_000);

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let withTransaction: <T>(fn: (tx: never) => Promise<T>) => Promise<T>;
let numbering: typeof import('../domain/numbering.js');
let adminToken = '';
let adminId = 0;
let uomId = 0;
let supplierId = 0;
let deptId = 0;
let ccId = 0;
let rmTypeId = 0;
let rmItemId = 0;
let plainItemId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const uid = () => crypto.randomBytes(3).toString('hex').toUpperCase();

async function lookup(category: string, name: string): Promise<number> {
  const [row] = await query<Json>(
    'INSERT INTO lookups (category, code, name, is_active) VALUES ($1, $2, $3, true) RETURNING id',
    [category, `${category}_${uid()}`, name],
  );
  return Number(row!.id);
}

async function item(label: string, indentTypeId: number | null): Promise<number> {
  const [row] = await query<Json>(
    `INSERT INTO items (item_code, item_description, indent_type_id, indent_type_source, uom_id, is_active, qc_required)
     VALUES ($1, $2, $3, 'SHEET', $4, true, false) RETURNING id`,
    [`P8N-${label}-${uid()}`, `P8 numbering ${label}`, indentTypeId, uomId],
  );
  return Number(row!.id);
}

/** A header inserted as the sheet import would; the trigger fills financial_year from the date. */
async function indentHeader(no: string, date: string, status = 'APPROVED'): Promise<number> {
  const [r] = await query<Json>(
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, approved_at) VALUES ($1, $2, $3, now()) RETURNING id`,
    [no, date, status],
  );
  return Number(r!.id);
}
async function indentLine(indentId: number, itemId: number, qty = 10): Promise<number> {
  const [r] = await query<Json>(
    `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
     SELECT $1, 1, i.id, i.item_code, i.item_description, $3, $4 FROM items i WHERE i.id = $2 RETURNING id`,
    [indentId, itemId, qty, uomId],
  );
  return Number(r!.id);
}
async function poHeader(no: string, date: string, status = 'OPEN'): Promise<number> {
  const [r] = await query<Json>(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status) VALUES ($1, $2, $3, 'INDENT', $4) RETURNING id`,
    [no, date, supplierId, status],
  );
  return Number(r!.id);
}
async function poLine(poId: number, itemId: number, qty = 10): Promise<number> {
  const [r] = await query<Json>(
    `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate)
     SELECT $1, 1, i.id, i.item_code, i.item_description, $3, $4, 100 FROM items i WHERE i.id = $2 RETURNING id`,
    [poId, itemId, qty, uomId],
  );
  return Number(r!.id);
}
async function grnHeader(no: string, date: string, status = 'DRAFT', poId: number | null = null): Promise<number> {
  const [r] = await query<Json>(
    `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, po_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [no, date, supplierId, status, poId],
  );
  return Number(r!.id);
}
const fyOf = async (table: string, id: number) =>
  String((await query<Json>(`SELECT financial_year FROM ${table} WHERE id = $1`, [id]))[0]!.financial_year);

const next = (docType: 'INDENT' | 'PO' | 'GRN', date: Date, prefix: string) =>
  withTransaction((tx) => numbering.nextDocumentNumber(tx, docType, date, { prefix }));
const peek = (docType: 'INDENT' | 'PO' | 'GRN', date: Date, prefix: string) =>
  withTransaction((tx) => numbering.peekDocumentNumber(tx, docType, date, { prefix }));
/** A local calendar date (the server's own time zone), midnight. */
const local = (y: number, m: number, d: number) => new Date(y, m - 1, d, 0, 0, 0);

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
  // A fresh schema: the real RM series below must hold only this file's documents.
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  withTransaction = db.withTransaction as never;
  numbering = await import('../domain/numbering.js');
  app = await createApp();

  const lr = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = lr.body.data.accessToken as string;
  adminId = Number((await query<Json>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  uomId = Number((await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1"))[0]!.id);
  deptId = await lookup('DEPARTMENT', `P8 Dept ${uid()}`);
  ccId = await lookup('COST_CENTRE', `P8 CC ${uid()}`);
  rmTypeId = await lookup('INDENT_TYPE', 'Raw Material Purchase Indent');
  rmItemId = await item('RM', rmTypeId);
  plainItemId = await item('PLAIN', null);
  const [s] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no, city, state)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z5', 'Pune', 'Maharashtra') RETURNING id`,
    [`S-${uid()}`, `P8 Supplier ${uid()}`],
  );
  supplierId = Number(s!.id);
}, 180_000);

afterAll(async () => { await closeDb?.(); });

/* ── 1. Numbering per financial year ─────────────────────────────────────────── */

describe('numbering per financial year (3-Dec data shapes)', () => {
  let rmIndentId = 0;
  let poId = 0;
  let poLineId = 0;

  it('the next RM indent dated 2026-12-03 is ZI/RM/0242: FY 2025-26\'s ZI/RM/0242..0277 do not count', async () => {
    // FY 2026-27 holds up to ZI/RM/0241; FY 2025-26 (the carried-forward register) ZI/RM/0242..0277.
    await indentHeader('ZI/RM/0240', '2026-11-13');
    await indentHeader('ZI/RM/0241', '2026-11-20');
    for (let n = 242; n <= 277; n += 1) await indentHeader(`ZI/RM/0${n}`, '2026-02-25');
    // The FY 2025-26 counter as an older build left it (next 280): another FY's counter is never read.
    await query(`INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value) VALUES ('INDENT', 'ZI/RM/|2025-26', 'ZI/RM/', 4, 280)`);

    expect(await peek('INDENT', local(2026, 12, 3), 'ZI/RM/')).toBe('ZI/RM/0242');
    const res = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentDate: '2026-12-03', indentTypeId: rmTypeId, departmentId: deptId, costCentreId: ccId,
      requiredByDate: '2027-01-31', lines: [{ itemId: rmItemId, indentQty: 5 }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.indent_no).toBe('ZI/RM/0242');
    rmIndentId = Number(res.body.data.id);
    expect(await fyOf('purchase_indent_headers', rmIndentId)).toBe('2026-27');
    // Two headers carry ZI/RM/0242 now, one per FY.
    expect((await query<Json>(`SELECT financial_year FROM purchase_indent_headers WHERE indent_no = 'ZI/RM/0242' ORDER BY 1`))
      .map((r) => r.financial_year)).toEqual(['2025-26', '2026-27']);
    // The counter is per FY; the FY 2025-26 counter is untouched; no counter keyed by the bare prefix.
    const seq = await query<Json>(`SELECT period_key, next_value FROM document_sequences WHERE doc_type = 'INDENT' AND prefix = 'ZI/RM/' ORDER BY period_key`);
    expect(seq).toEqual([{ period_key: 'ZI/RM/|2025-26', next_value: 280 }, { period_key: 'ZI/RM/|2026-27', next_value: 243 }]);
  });

  it('an indent dated 2027-04-01 starts FY 2027-28 at ZI/RM/0001 with the register\'s 4 digits', async () => {
    // p12: an indent may not be dated after today, so the API refuses a future date (422)...
    const res = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentDate: TOMORROW_IST, indentTypeId: rmTypeId, departmentId: deptId, costCentreId: ccId,
      requiredByDate: MONTH_AHEAD_IST, lines: [{ itemId: rmItemId, indentQty: 5 }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.issues).toEqual([expect.objectContaining({ field: 'indentDate' })]);
    // ...and the numbering itself starts FY 2027-28 at ZI/RM/0001.
    expect(await next('INDENT', local(2027, 4, 1), 'ZI/RM/')).toBe('ZI/RM/0001');
    // 31 March is still FY 2026-27; local midnight of 1 April is FY 2027-28 (never the UTC date).
    expect(await next('INDENT', local(2027, 3, 31), 'ZI/RM/')).toBe('ZI/RM/0243');
    expect(await next('INDENT', local(2027, 4, 1), 'ZI/RM/')).toBe('ZI/RM/0002');
    expect(await next('INDENT', new Date(2027, 2, 31, 23, 59, 59), 'ZI/RM/')).toBe('ZI/RM/0244');
  });

  it('a PO series with FY 2026-27 max Z/RM/00319 gives Z/RM/00320, whatever FY 2025-26 holds', async () => {
    await poHeader('Z/RM/00319', '2026-11-28');
    for (let n = 320; n <= 325; n += 1) await poHeader(`Z/RM/00${n}`, '2026-03-10');
    const src = await indentHeader('ZI/RM/0100', '2026-11-01');
    const srcLine = await indentLine(src, rmItemId, 20);
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
      supplierId, deliveryDate: '2027-02-28', poDate: '2026-12-03', issue: true,
      lines: [{ itemId: rmItemId, poQty: 10, rate: 100, sources: [{ indentLineId: srcLine, consumedQty: 10 }] }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.po_no).toBe('Z/RM/00320');
    poId = Number(res.body.data.id);
    expect(res.body.data.financial_year).toBe('2026-27');
    poLineId = Number((await query<Json>('SELECT id FROM purchase_order_lines WHERE po_id = $1', [poId]))[0]!.id);
  });

  it('a number this FY already holds in another padding is stepped over; one held only by another FY is not', async () => {
    await poHeader('Z/RM/0321', '2026-12-01'); // a 4-digit ERP number of FY 2026-27
    expect(await peek('PO', local(2026, 12, 3), 'Z/RM/')).toBe('Z/RM/00322');
    expect(await next('PO', local(2026, 12, 3), 'Z/RM/')).toBe('Z/RM/00322');
    // FY 2025-26 holds Z/RM/00323..00325: FY 2026-27 still issues them.
    expect(await next('PO', local(2026, 12, 3), 'Z/RM/')).toBe('Z/RM/00323');
  });

  it('the GRN of that PO is numbered in FY 2026-27\'s ZG/RM register; FY 2027-28 starts PO Z/RM/00001 and GRN ZG/RM/0001', async () => {
    await grnHeader('ZG/RM/0417', '2026-11-30');
    await grnHeader('ZG/RM/0418', '2026-03-15'); // held only by FY 2025-26
    const g = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO', grnDate: '2026-12-03', invoiceNo: `INV-${uid()}`, invoiceDate: '2026-12-01', post: false,
      lines: [{ poLineId, grnQty: 1, packageCount: '1' }],
    });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect(g.body.data.grn_no).toBe('ZG/RM/0418');
    expect(await fyOf('grn_headers', Number(g.body.data.id))).toBe('2026-27');

    expect(await next('PO', local(2027, 4, 1), 'Z/RM/')).toBe('Z/RM/00001');
    expect(await next('GRN', local(2027, 4, 1), 'ZG/RM/')).toBe('ZG/RM/0001');
    // The FY 2026-27 counters went on where they were.
    expect(await peek('PO', local(2026, 12, 3), 'Z/RM/')).toBe('Z/RM/00324');
    expect(await peek('GRN', local(2027, 3, 31), 'ZG/RM/')).toBe('ZG/RM/0419');
  });

  it('a counter seeded lazily for an older FY starts above that FY\'s highest number', async () => {
    // No ZI/RM/|2025-26 counter for PO: the first use seeds it from FY 2025-26's highest (00325).
    expect(await next('PO', local(2026, 3, 31), 'Z/RM/')).toBe('Z/RM/00326');
    expect((await query<Json>(`SELECT next_value FROM document_sequences WHERE doc_type = 'PO' AND period_key = 'Z/RM/|2025-26'`))[0]!.next_value).toBe(327);
  });

  it('concurrent reservations in one FY serialise on the counter row: all distinct and consecutive', async () => {
    const got = await Promise.all(Array.from({ length: 6 }, () => next('INDENT', local(2026, 12, 3), 'ZI/CG/')));
    expect(new Set(got).size).toBe(6);
    expect([...got].sort()).toEqual(['ZI/CG/0001', 'ZI/CG/0002', 'ZI/CG/0003', 'ZI/CG/0004', 'ZI/CG/0005', 'ZI/CG/0006']);
  });

  it('daily series keep their date-embedded numbers (no FY)', async () => {
    expect(await withTransaction((tx) => numbering.nextDocumentNumber(tx, 'REQUISITION', local(2026, 12, 3))))
      .toMatch(/^REQ-20261203-\d{4}$/);
  });

  it('period-key helpers', () => {
    expect(numbering.permanentPeriodKey('ZI/RM/', '2026-27')).toBe('ZI/RM/|2026-27');
    expect(numbering.financialYearOfPeriodKey('ZI/RM/|2026-27')).toBe('2026-27');
    expect(numbering.financialYearOfPeriodKey('ZI/RM/')).toBeNull();
    expect(numbering.financialYearOfPeriodKey('20261203')).toBeNull();
  });

  it('repair-sequences counts the highest number within the counter\'s FY and never lowers a counter', async () => {
    await indentHeader('ZI/PM/0009', '2026-10-01');
    await indentHeader('ZI/PM/0400', '2026-01-10'); // FY 2025-26
    await query(`INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value) VALUES ('INDENT', 'ZI/PM/|2026-27', 'ZI/PM/', 4, 5)`);
    await query(`INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value) VALUES ('INDENT', 'ZI/PM/|2025-26', 'ZI/PM/', 4, 401)`);
    const repair = (body: Json) => request(app).post(api('/admin/data-management/test-records/repair-sequences')).set(auth(adminToken)).send(body);
    const dry = await repair({ dryRun: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    const rows = dry.body.data.sequences as Json[];
    expect(rows.find((r) => r.periodKey === 'ZI/PM/|2026-27')).toMatchObject({ financialYear: '2026-27', currentNext: 5, maxExisting: 9, recommendedNext: 10 });
    expect(rows.find((r) => r.periodKey === 'ZI/PM/|2025-26')).toMatchObject({ financialYear: '2025-26', currentNext: 401, maxExisting: 400, recommendedNext: 401 });
    // ZI/RM/|2026-27 (next 245: 0243 and 0244 were reserved above) is above its FY's highest document
    // (0242), though FY 2025-26 holds up to 0277: it is kept, not raised to 278.
    expect(rows.find((r) => r.periodKey === 'ZI/RM/|2026-27')).toMatchObject({ currentNext: 245, maxExisting: 242, recommendedNext: 245 });
    const r = await repair({ dryRun: false, confirm: 'REPAIR SEQUENCES', reason: 'p8 FY test' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const nv = async (key: string) => Number((await query<Json>(`SELECT next_value FROM document_sequences WHERE doc_type = 'INDENT' AND period_key = $1`, [key]))[0]!.next_value);
    expect(await nv('ZI/PM/|2026-27')).toBe(10);
    expect(await nv('ZI/PM/|2025-26')).toBe(401);
    expect(await nv('ZI/RM/|2026-27')).toBe(245);
  });

  /* ── 2. Date edits stay inside the number's FY ─────────────────────────────── */

  it('indent edit: a date across 1 April is a readable 422; inside the FY it saves', async () => {
    const body = (indentDate: string) => ({
      indentDate, departmentId: deptId, costCentreId: ccId, requiredByDate: MONTH_AHEAD_IST > '2027-05-31' ? MONTH_AHEAD_IST : '2027-05-31', lines: [{ itemId: rmItemId, indentQty: 5 }],
    });
    const across = await request(app).put(api(`/indents/${rmIndentId}`)).set(auth(adminToken)).send(body('2026-03-31'));
    expect(across.status, JSON.stringify(across.body)).toBe(422);
    expect(across.body.error.message).toContain('FY 2026-27');
    expect(across.body.error.issues).toEqual([expect.objectContaining({ field: 'indentDate' })]);
    const later = await request(app).put(api(`/indents/${rmIndentId}`)).set(auth(adminToken)).send(body('2027-04-01'));
    expect(later.status).toBe(422);
    // p12: a changed date later than today is refused too.
    const future = await request(app).put(api(`/indents/${rmIndentId}`)).set(auth(adminToken)).send(body(TOMORROW_IST));
    expect(future.status, JSON.stringify(future.body)).toBe(422);
    expect(future.body.error.message).toContain('future');
    const inside = await request(app).put(api(`/indents/${rmIndentId}`)).set(auth(adminToken)).send(body('2026-11-30'));
    expect(inside.status, JSON.stringify(inside.body)).toBe(200);
    expect((await query<Json>('SELECT indent_date::text AS d FROM purchase_indent_headers WHERE id = $1', [rmIndentId]))[0]!.d).toBe('2026-11-30');
  });

  it('PO edit: a date across 1 April is a readable 422; inside the FY it saves', async () => {
    const src = await indentHeader('ZI/RM/0101', '2026-11-02');
    const srcLine = await indentLine(src, rmItemId, 20);
    const draft = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
      supplierId, deliveryDate: '2027-02-28', poDate: '2026-12-03', issue: false,
      lines: [{ itemId: rmItemId, poQty: 4, rate: 100, sources: [{ indentLineId: srcLine, consumedQty: 4 }] }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = Number(draft.body.data.id);
    const line = Number((await query<Json>('SELECT id FROM purchase_order_lines WHERE po_id = $1', [id]))[0]!.id);
    const body = (poDate: string) => ({
      supplierId, deliveryDate: '2027-04-30', poDate,
      lines: [{ id: line, itemId: rmItemId, poQty: 4, uomId, rate: 100, sources: [{ indentLineId: srcLine, consumedQty: 4 }] }],
    });
    const across = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(adminToken)).send(body('2027-04-02'));
    expect(across.status, JSON.stringify(across.body)).toBe(422);
    expect(across.body.error.message).toContain('FY 2026-27');
    expect(across.body.error.issues).toEqual([expect.objectContaining({ field: 'poDate' })]);
    const inside = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(adminToken)).send(body('2026-12-02'));
    expect(inside.status, JSON.stringify(inside.body)).toBe(200);
    expect((await query<Json>('SELECT po_date::text AS d FROM purchase_order_headers WHERE id = $1', [id]))[0]!.d).toBe('2026-12-02');
  });

  it('GRN edit (draft and posted): a date across 1 April is a readable 422; inside the FY it saves', async () => {
    const mk = async (post: boolean) => {
      const r = await request(app).post(api('/grn')).set(auth(adminToken)).send({
        mode: 'DIRECT', supplierId, grnDate: '2026-12-03', post, lines: [{ itemId: plainItemId, grnQty: '1', rate: '10' }],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return Number(r.body.data.id);
    };
    const put = (id: number, grnDate: string, post: boolean) => request(app).put(api(`/grn/${id}`)).set(auth(adminToken))
      .send({ mode: 'DIRECT', supplierId, grnDate, post, lines: [{ itemId: plainItemId, grnQty: '1', rate: '10' }] });
    const dateOf = async (id: number) => (await query<Json>('SELECT grn_date::text AS d FROM grn_headers WHERE id = $1', [id]))[0]!.d;

    const draft = await mk(false);
    const across = await put(draft, '2026-03-31', false);
    expect(across.status, JSON.stringify(across.body)).toBe(422);
    expect(across.body.error.message).toContain('FY 2026-27');
    expect(across.body.error.issues).toEqual([expect.objectContaining({ field: 'grnDate' })]);
    expect(await dateOf(draft)).toBe('2026-12-03');
    const inside = await put(draft, '2026-12-01', false);
    expect(inside.status, JSON.stringify(inside.body)).toBe(200);
    expect(await dateOf(draft)).toBe('2026-12-01');

    const posted = await mk(true);
    const postedAcross = await put(posted, '2026-03-31', true);
    expect(postedAcross.status, JSON.stringify(postedAcross.body)).toBe(422);
    expect(postedAcross.body.error.message).toContain('FY 2026-27');
    expect(await dateOf(posted)).toBe('2026-12-03');
  });
});

/* ── 3. Permanent delete and the test-document void: never one of several FYs silently ── */

describe('permanent delete by number across financial years', () => {
  const batch = (body: Json) => request(app).post(api('/admin/permanent-delete/batch')).set(auth(adminToken)).send(body);

  it('two indents ZI/SM/0007 (FY 2025-26 and 2026-27): 422 listing both; financialYear chooses; the tombstone records the FY', async () => {
    const old = await indentHeader('ZI/SM/0007', '2026-02-10', 'DRAFT');
    const cur = await indentHeader('ZI/SM/0007', '2026-10-10', 'DRAFT');
    const amb = await batch({ documents: [{ type: 'indent', docNo: 'ZI/SM/0007' }], reason: 'FY test' });
    expect(amb.status, JSON.stringify(amb.body)).toBe(422);
    expect(amb.body.error.message).toContain('FY 2025-26');
    expect(amb.body.error.message).toContain('FY 2026-27');
    expect(amb.body.error.details.matches).toEqual([
      { id: old, financialYear: '2025-26', date: '2026-02-10' },
      { id: cur, financialYear: '2026-27', date: '2026-10-10' },
    ]);

    const dry = await batch({ documents: [{ type: 'indent', docNo: 'ZI/SM/0007', financialYear: '2025-26' }], reason: 'FY test' });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body.data.deleted.map((d: Json) => d.id)).toEqual([old]);

    expect((await batch({ documents: [{ type: 'indent', docNo: 'ZI/SM/0007', financialYear: '2024-25' }], reason: 'FY test' })).status).toBe(404);
    expect((await batch({ documents: [{ type: 'requisition', docNo: 'REQ-20261203-0001', financialYear: '2026-27' }], reason: 'FY test' })).status).toBe(422);

    const real = await batch({
      documents: [{ type: 'indent', docNo: 'ZI/SM/0007', financialYear: '2025-26' }], reason: 'FY test', dryRun: false, confirm: 'DELETE 1 DOCUMENTS',
    });
    expect(real.status, JSON.stringify(real.body)).toBe(200);
    expect((await query<Json>('SELECT id FROM purchase_indent_headers WHERE indent_no = $1', ['ZI/SM/0007'])).map((r) => Number(r.id))).toEqual([cur]);
    const [t] = await query<Json>('SELECT doc_no, financial_year FROM deleted_document_tombstones WHERE id = $1', [real.body.data.deleted[0].tombstoneId]);
    expect(t).toEqual({ doc_no: 'ZI/SM/0007', financial_year: '2025-26' });

    // Now one is left: the number alone names it.
    const single = await batch({ documents: [{ type: 'indent', docNo: 'ZI/SM/0007' }], reason: 'FY test' });
    expect(single.status).toBe(200);
    expect(single.body.data.deleted.map((d: Json) => d.id)).toEqual([cur]);
  });

  it('a purchase order\'s stock movements are matched to its own GRNs by id: another FY\'s GRN of the same number still blocks', async () => {
    const po = await poHeader('Z/SM/00050', '2026-10-05');
    const pl = await poLine(po, plainItemId);
    await grnHeader('ZG/SM/0005', '2026-10-06', 'DRAFT', po); // this PO's GRN, FY 2026-27
    const other = await grnHeader('ZG/SM/0005', '2026-03-05', 'DRAFT'); // FY 2025-26, not this PO's
    await query(
      `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, po_line_id, inward_qty, outward_qty, balance_qty, txn_date)
       VALUES ($1, 'GRN_INWARD', 'GRN', $2, 'ZG/SM/0005', $3, 0, 0, 0, '2026-03-05')`,
      [plainItemId, other, pl],
    );
    const plan = await request(app).get(api(`/admin/permanent-delete/po/${po}`)).set(auth(adminToken));
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const blockers = (plan.body.data.blockers as string[]).join(' ');
    expect(blockers).toContain('1 GRN(s) are recorded against this purchase order');
    expect(blockers).toContain('Stock movements of GRN ZG/SM/0005');
  });

  it('the stock movements of the order\'s own GRN (same id) are not listed again', async () => {
    const po = await poHeader('Z/SM/00051', '2026-10-05');
    const pl = await poLine(po, plainItemId);
    const own = await grnHeader('ZG/SM/0006', '2026-10-06', 'DRAFT', po);
    await query(
      `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, po_line_id, inward_qty, outward_qty, balance_qty, txn_date)
       VALUES ($1, 'GRN_INWARD', 'GRN', $2, 'ZG/SM/0006', $3, 0, 0, 0, '2026-10-06')`,
      [plainItemId, own, pl],
    );
    const plan = await request(app).get(api(`/admin/permanent-delete/po/${po}`)).set(auth(adminToken));
    expect(plan.status).toBe(200);
    expect((plan.body.data.blockers as string[]).join(' ')).not.toContain('Stock movements of');
  });
});

describe('void of test documents by number across financial years', () => {
  const url = api('/admin/data-management/repair/void-test-documents');
  const send = (documents: Json[]) => request(app).post(url).set(auth(adminToken)).send({ documents, reason: 'FY ambiguity test', dryRun: true });

  it('two posted GRNs ZG/TM/0003: 409 listing both; financialYear or id chooses; the same GRN named twice is refused', async () => {
    const old = await grnHeader('ZG/TM/0003', '2026-03-20', 'POSTED');
    const cur = await grnHeader('ZG/TM/0003', '2026-09-20', 'POSTED');
    const amb = await send([{ type: 'GRN', number: 'ZG/TM/0003' }]);
    expect(amb.status, JSON.stringify(amb.body)).toBe(409);
    expect(amb.body.error.message).toContain('FY 2025-26');
    expect(amb.body.error.details.matches.map((m: Json) => [m.id, m.financialYear, m.date])).toEqual([
      [old, '2025-26', '2026-03-20'], [cur, '2026-27', '2026-09-20'],
    ]);

    const byFy = await send([{ type: 'GRN', number: 'ZG/TM/0003', financialYear: '2026-27' }]);
    expect(byFy.status, JSON.stringify(byFy.body)).toBe(200);
    expect(byFy.body.data.documents.map((d: Json) => d.id)).toEqual([cur]);
    const byId = await send([{ type: 'GRN', number: 'ZG/TM/0003', id: old }]);
    expect(byId.status).toBe(200);
    expect(byId.body.data.documents.map((d: Json) => d.id)).toEqual([old]);

    const twice = await send([{ type: 'GRN', number: 'ZG/TM/0003', financialYear: '2026-27' }, { type: 'GRN', number: 'ZG/TM/0003', id: cur }]);
    expect(twice.status).toBe(200);
    expect(twice.body.data.canApply).toBe(false);
    expect(twice.body.data.blockers).toContain('ZG/TM/0003 is listed more than once.');
    const missing = await send([{ type: 'GRN', number: 'ZG/TM/0003', financialYear: '2024-25' }]);
    expect(missing.status).toBe(200);
    expect(missing.body.data.blockers.join(' ')).toContain('ZG/TM/0003 of FY 2024-25 was not found.');
  });
});

/* ── 4/5. Exports and prints name the FY ─────────────────────────────────────── */

/** RFC 4180 records: quoted cells may hold commas, quotes and line breaks. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

async function exportCsv(path: string): Promise<{ header: string[]; rows: Record<string, string>[] }> {
  const res = await request(app).get(api(path)).set(auth(adminToken)).buffer(true).parse((r, cb) => {
    let data = '';
    r.setEncoding('utf8');
    r.on('data', (c: string) => { data += c; });
    r.on('end', () => cb(null, data));
  });
  expect(res.status, String(res.body)).toBe(200);
  const records = parseCsv(String(res.body).replace(/^﻿/, ''));
  const header = records[5]!;
  const rows = records.slice(6).filter((r) => r.length > 1 || r[0] !== '')
    .map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
  return { header, rows };
}

describe('exports and prints carry the financial year', () => {
  let poId = 0;
  let oldIndent = 0;
  let oldPo = 0;
  let grnId = 0;

  beforeAll(async () => {
    // A FY 2026-27 PO drawing on a FY 2025-26 indent (the merged Z/RM/00275 shape) and a same-FY indent.
    oldIndent = await indentHeader('ZI/OM/0168', '2026-02-20');
    const oldLine = await indentLine(oldIndent, plainItemId, 10);
    const curIndent = await indentHeader('ZI/OM/0200', '2026-11-01');
    const curLine = await indentLine(curIndent, plainItemId, 10);
    poId = await poHeader('Z/OM/00187', '2026-11-13');
    const l1 = await poLine(poId, plainItemId, 10);
    await query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 4), ($1, $4, $5, 6)',
      [l1, oldLine, oldIndent, curLine, curIndent]);
    // A FY 2026-27 GRN received against a FY 2025-26 PO.
    oldPo = await poHeader('Z/OM/00100', '2026-03-10');
    const opl = await poLine(oldPo, plainItemId, 10);
    grnId = await grnHeader('ZG/OM/0050', '2026-11-20', 'DRAFT', oldPo);
    await query(
      `INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, uom_id)
       SELECT $1, 1, $2, i.id, i.item_code, i.item_description, 3, $4 FROM items i WHERE i.id = $3`,
      [grnId, opl, plainItemId, uomId],
    );
  });

  it('indent, PO and GRN header and line exports have Financial Year right after the number', async () => {
    const cases: Array<[string, string, number]> = [
      ['indents', 'Indent No', oldIndent], ['indent-lines', 'Indent No', oldIndent],
      ['purchase-orders', 'PO No', poId], ['po-lines', 'PO No', poId],
      ['grn', 'GRN No', grnId], ['grn-lines', 'GRN No', grnId],
    ];
    for (const [dataset, numberHeader, id] of cases) {
      const { header, rows } = await exportCsv(`/io/export/${dataset}?format=csv&ids=${id}`);
      expect(header.slice(0, 3), dataset).toEqual([numberHeader, 'Financial Year', 'Date']);
      expect(rows.length, dataset).toBeGreaterThan(0);
      expect(rows.every((r) => r['Financial Year'] === (dataset.startsWith('indent') ? '2025-26' : '2026-27')), dataset).toBe(true);
      // 2026-12-04: a DATE column was written from String(Date) ("Thu Dec 03") and lost its year.
      expect(rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r['Date'] ?? '')), `${dataset} Date: ${rows[0]?.['Date']}`).toBe(true);
    }
  });

  it('a PO export lists a source indent of another FY as ZI/OM/0168 (FY 2025-26), a same-FY one plainly', async () => {
    const orders = await exportCsv(`/io/export/purchase-orders?format=csv&ids=${poId}`);
    expect(orders.rows.map((r) => r['Source Indents'])).toEqual(['ZI/OM/0168 (FY 2025-26), ZI/OM/0200']);
    const lines = await exportCsv(`/io/export/po-lines?format=csv&ids=${poId}`);
    expect(lines.rows.map((r) => r['Indent No'])).toEqual(['ZI/OM/0168 (FY 2025-26), ZI/OM/0200']);
  });

  it('GRN item-wise (p11): detail lines, the grn-lines export and the GRN register name the same indents, in date order', async () => {
    const [pl] = await query<Json>('SELECT id FROM purchase_order_lines WHERE po_id = $1 ORDER BY line_no LIMIT 1', [poId]);
    await query('UPDATE purchase_order_lines SET gst_pct = 18 WHERE id = $1', [pl!.id]); // rate 100; final_rate is generated
    const g = await grnHeader('ZG/OM/0051', '2026-11-21', 'POSTED', poId);
    await query(
      `INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, uom_id)
       SELECT $1, 1, $2, i.id, i.item_code, i.item_description, 4, $4 FROM items i WHERE i.id = $3`,
      [g, pl!.id, plainItemId, uomId],
    );
    const nos = 'ZI/OM/0168 (FY 2025-26), ZI/OM/0200';
    const dates = '20-Feb-2026, 01-Nov-2026'; // the n-th date is the n-th indent's
    const d = await request(app).get(api(`/grn/${g}`)).set(auth(adminToken));
    expect(d.status).toBe(200);
    const line = (d.body.data.lines as Json[])[0]!;
    expect(line).toMatchObject({ indent_refs: nos, indent_dates: dates });
    expect(Number(line.indent_qty)).toBe(20);
    expect(Number(line.po_qty)).toBe(10);
    expect(Number(line.rate)).toBe(100);
    expect(Number(line.gst_pct)).toBe(18);
    expect(String(line.po_date).slice(0, 10)).toBe('2026-11-13');

    const file = await exportCsv(`/io/export/grn-lines?format=csv&ids=${g}`);
    expect(file.rows.map((r) => [r['Indent No'], r['Indent Date']])).toEqual([[nos, dates]]);

    const reg = await request(app).get(api('/reports/grn-register?fromDate=2026-11-01&toDate=2026-11-30&pageSize=200')).set(auth(adminToken));
    expect(reg.status).toBe(200);
    const row = (reg.body.data as Json[]).find((r) => r.grn_no === 'ZG/OM/0051')!;
    expect(row).toMatchObject({ indent_nos: nos, indent_dates: dates });
    expect(Number(row.indent_qty)).toBe(20);
    expect(Number(row.po_qty)).toBe(10);
    expect(Number(row.po_rate)).toBe(100);
    expect(Number(row.gst_amount)).toBe(72);  // 4 received x 100 x 18%
    expect(Number(row.value)).toBe(472);      // received qty x PO rate + GST, not the PO's 10 x 100
  });

  it('the PO print names an indent of another FY with its FY; the GRN print a PO of another FY', async () => {
    const { loadDocumentModel, refWithFy } = await import('../modules/documents/loaders.js');
    const po = await loadDocumentModel('po', poId);
    const fields = po.boxes.flatMap((b) => b.fields);
    expect(fields).toContainEqual(['Reference Indent(s)', 'ZI/OM/0168 (FY 2025-26), ZI/OM/0200']);
    expect(po.poMeta?.indentNos).toBe('ZI/OM/0168 (FY 2025-26), ZI/OM/0200');
    expect(po.lines.rows[0]?.indent_refs).toBe('ZI/OM/0168 (FY 2025-26) (4), ZI/OM/0200 (6)');
    expect(String(po.lines.rows[0]?.detail ?? '')).not.toContain('Indent :');

    const grn = await loadDocumentModel('grn', grnId);
    expect(grn.boxes.flatMap((b) => b.fields)).toContainEqual(['PO Reference', 'Z/OM/00100 (FY 2025-26)']);
    expect(JSON.stringify(grn.lines)).toContain('"po_no":"Z/OM/00100 (FY 2025-26)"');

    expect(refWithFy('Z/RM/00275', '2026-27', '2026-27')).toBe('Z/RM/00275');
    expect(refWithFy('Z/RM/00275', '2025-26', '2026-27')).toBe('Z/RM/00275 (FY 2025-26)');
    expect(refWithFy('Z/RM/00275', null, '2026-27')).toBe('Z/RM/00275');
  });
});

describe('p12: an indent is dated today or earlier', () => {
  it('today (India time) is accepted; tomorrow is refused with a readable 422 on indentDate', async () => {
    const ist = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const send = (indentDate: string) => request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentDate, indentTypeId: rmTypeId, departmentId: deptId, costCentreId: ccId, requiredByDate: '2099-12-31',
      lines: [{ itemId: rmItemId, indentQty: 5 }],
    });
    const later = await send(ist(new Date(Date.now() + 86_400_000)));
    expect(later.status, JSON.stringify(later.body)).toBe(422);
    expect(later.body.error.issues).toEqual([expect.objectContaining({ field: 'indentDate' })]);
    const today = ist(new Date());
    const now = await send(today);
    expect(now.status, JSON.stringify(now.body)).toBe(201);
    expect(String(now.body.data.indent_date).slice(0, 10)).toBe(today);
  });
});
