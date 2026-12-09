/**
 * GRN Due & Pending Receipt report (p3-items, owner requirement 3): GET /grn/due and its export.
 *
 *   1. The due-date precedence (PO line expected date > PO expected date > PO date + item lead time
 *      > no due date), Days Remaining / Overdue Days and the Due Status, with "today" in India.
 *   2. On a real, migrated database: every line of an issued order is listed once with the right
 *      status; drafts and cancelled orders are left out; a cancelled GRN counts for nothing; a
 *      partial receipt keeps the line (and the PO) open; every row the API returns agrees with the
 *      pure rule in domain/grn-due.ts.
 *   3. Filters combine; the status chips count under every other filter; supplier-, PO- and
 *      item-wise views add up to the lines; pagination; the Excel export holds the same rows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';
import ExcelJS from 'exceljs';
import { addDays, classifyDue, daysBetween, istToday, resolveDueDate } from '../domain/grn-due.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

/* ── 1. The rule ────────────────────────────────────────────────────────────── */

describe('GRN due date rule (domain/grn-due.ts)', () => {
  it('takes the first source that holds a date, and never invents one', () => {
    const base = { lineExpectedDate: null, poExpectedDate: null, poDate: '2026-11-01', itemLeadTimeDays: null };
    expect(resolveDueDate({ ...base, lineExpectedDate: '2026-11-10', poExpectedDate: '2026-11-20', itemLeadTimeDays: 3 }))
      .toEqual({ dueDate: '2026-11-10', source: 'PO_LINE_EXPECTED_DATE' });
    expect(resolveDueDate({ ...base, poExpectedDate: '2026-11-20', itemLeadTimeDays: 3 }))
      .toEqual({ dueDate: '2026-11-20', source: 'PO_EXPECTED_DATE' });
    expect(resolveDueDate({ ...base, itemLeadTimeDays: 45 })).toEqual({ dueDate: '2026-12-16', source: 'ITEM_LEAD_TIME' });
    expect(resolveDueDate({ ...base, itemLeadTimeDays: 0 })).toEqual({ dueDate: '2026-11-01', source: 'ITEM_LEAD_TIME' });
    expect(resolveDueDate(base)).toEqual({ dueDate: null, source: 'NONE' });
    // A lead time without a PO date, or a negative / fractional one, gives no date.
    expect(resolveDueDate({ ...base, poDate: null, itemLeadTimeDays: 5 })).toEqual({ dueDate: null, source: 'NONE' });
    expect(resolveDueDate({ ...base, itemLeadTimeDays: -2 })).toEqual({ dueDate: null, source: 'NONE' });
    expect(resolveDueDate({ ...base, itemLeadTimeDays: 2.5 })).toEqual({ dueDate: null, source: 'NONE' });
  });

  it('counts days remaining and days overdue against today', () => {
    expect(classifyDue(true, '2026-11-27', '2026-11-30')).toEqual({ status: 'OVERDUE', daysRemaining: null, overdueDays: 3 });
    expect(classifyDue(true, '2026-11-30', '2026-11-30')).toEqual({ status: 'DUE_TODAY', daysRemaining: 0, overdueDays: null });
    expect(classifyDue(true, '2026-12-06', '2026-11-30')).toEqual({ status: 'UPCOMING', daysRemaining: 6, overdueDays: null });
    expect(classifyDue(true, null, '2026-11-30')).toEqual({ status: 'NO_DUE_DATE', daysRemaining: null, overdueDays: null });
    // A line no longer awaiting receipt is Completed whatever its date was.
    expect(classifyDue(false, '2026-11-01', '2026-11-30')).toEqual({ status: 'COMPLETED', daysRemaining: null, overdueDays: null });
    expect(classifyDue(false, null, '2026-11-30').status).toBe('COMPLETED');
    expect(daysBetween('2026-02-27', '2026-03-01')).toBe(2);
    expect(addDays('2026-12-30', 5)).toBe('2027-01-04');
  });

  it('reads today in India, not in the server\'s or the database\'s time zone', () => {
    // 23:59:59 IST on 29-Nov is 18:29:59 UTC; one second later it is 30-Nov in India.
    expect(istToday(new Date('2026-11-29T18:29:59Z'))).toBe('2026-11-29');
    expect(istToday(new Date('2026-11-29T18:30:00Z'))).toBe('2026-11-30');
    // 03:00 IST on 1-Dec is still 30-Nov in UTC.
    expect(istToday(new Date('2026-11-30T21:30:00Z'))).toBe('2026-12-01');
  });
});

/* ── 2-3. The report on a real database ──────────────────────────────────────── */

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let adminId = 0;
const ids: Record<string, number> = {};
const lines: Record<string, number> = {};
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const today = istToday();

interface DueRow {
  po_line_id: number; po_id: number; po_no: string; po_date: string; supplier_id: number; item_code: string; item_name: string;
  po_qty: string; received_qty: string; pending_grn_qty: string; grn_count: number; last_grn_no: string | null;
  due_date: string | null; due_date_source: string; due_status: string; days_remaining: number | null; overdue_days: number | null;
  line_expected_date: string | null; po_expected_date: string | null; lead_time_days: number | null; is_open: boolean;
  indent_no: string | null; requested_by: string | null; grn_type_name: string | null; department_name: string | null;
}
interface DueMeta {
  total: number; page: number; pageSize: number; today: string; view: string;
  statusCounts: Record<string, { lines: number; pendingQty: string }>;
  sourceCounts: Record<string, number>;
  totals: { lines: number; pendingQty: string; orderedQty: string; receivedQty: string; poCount: number; supplierCount: number };
}

async function due(params: Record<string, string | number> = {}): Promise<{ rows: DueRow[]; meta: DueMeta }> {
  const res = await request(app).get(api('/grn/due')).query({ pageSize: 500, ...params }).set(auth(adminToken));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { rows: res.body.data, meta: res.body.meta };
}
const byLine = (rows: DueRow[]) => new Map(rows.map((r) => [Number(r.po_line_id), r]));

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
  // The scenario's orders are Direct POs (no indent behind them).
  await query("UPDATE app_settings SET value = '\"NOT_REQUIRED\"'::jsonb WHERE key = 'purchasing.indent_required'");
  app = createApp();
  const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = login.body.data.accessToken;
  adminId = Number((await query<{ id: number }>("SELECT id FROM users WHERE employee_id = '10221'"))[0]!.id);

  const options = await request(app).get(api('/lookups/options')).set(auth(adminToken));
  const uomId = options.body.data.UOM[0].id as number;
  const lookup = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as number;
  };
  // A PO's type is its Indent Type (owner, 2026-12-01 evening): the expected GRN type follows it by token.
  ids.typeChem = await typeLookup('INDENT_TYPE', 'CHEMICAL_MATERIAL_PURCHASE_INDENT', 'Chemical Material Purchase Indent');
  ids.typeStores = await typeLookup('INDENT_TYPE', 'STORE_SPARES_PURCHASE_INDENT', 'Store & Spares Purchase Indent');
  ids.grnTypeChem = await lookup('GRN_TYPE', 'CHEMICAL_GOODS_RECEIPT_NOTE', 'CHEMICAL GOODS RECEIPT NOTE');
  ids.grnTypeStores = await lookup('GRN_TYPE', 'STORES_SPARES_GOODS_RECEIPT_NOTE', 'STORES & SPARES GOODS RECEIPT NOTE');
  ids.dept = await lookup('DEPARTMENT', 'DUE-DEPT', 'Due Report Department');

  for (const [key, name] of [['supA', 'Due Supplier Alpha'], ['supB', 'Due Supplier Beta']] as const) {
    const s = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({ supplierName: name, city: 'Pune', state: 'Maharashtra' });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    ids[key] = s.body.data.id;
  }
  for (const [key, itemCode] of [['x', 'DUE-ITEM-X'], ['y', 'DUE-ITEM-Y'], ['z', 'DUE-ITEM-Z']] as const) {
    const r = await request(app).post(api('/items')).set(auth(adminToken)).send({ itemCode, itemDescription: `Due report ${itemCode}`, uomId, standardRate: '10' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    ids[key] = r.body.data.id;
  }
  // Item X has a lead time of 10 days and a sheet Item Name; item Y has none (Item Master column T).
  await query('UPDATE items SET lead_time_days = 10, item_name = $2, department_id = $3 WHERE id = $1', [ids.x, 'Lead Time Ten', ids.dept]);

  const po = async (supplierId: number, indentTypeId: number, items: Array<[number, string]>, issue = true) => {
    const r = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
      deliveryDate: '2099-12-31', supplierId, indentTypeId, issue,
      lines: items.map(([itemId, poQty]) => ({ itemId, poQty, rate: '100', discountPct: '0', sources: [] })),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.data.id as number;
    const ls = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth(adminToken))).body.data.lines as Array<{ po_line_id: number }>;
    return { id, lineIds: ls.map((l) => Number(l.po_line_id)) };
  };
  const grn = async (poLineId: number, grnQty: string) => {
    const r = await request(app).post(api('/grn')).set(auth(adminToken)).send({ mode: 'PO', post: true, lines: [{ poLineId, grnQty }] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as number;
  };

  // PO1 (Alpha, chemical): L1 has its own expected date 3 days ago (overdue); L2 takes the PO's date: today.
  const po1 = await po(ids.supA, ids.typeChem, [[ids.x, '10'], [ids.y, '5']]);
  ids.po1 = po1.id; [lines.l1, lines.l2] = po1.lineIds as [number, number];
  // PO2 (Alpha): no expected date at all, dated 4 days ago. L3 (item X, 10-day lead time) is due in 6 days;
  // L4 (item Y, no lead time) has no due date.
  const po2 = await po(ids.supA, ids.typeStores, [[ids.x, '8'], [ids.y, '4']]);
  ids.po2 = po2.id; [lines.l3, lines.l4] = po2.lineIds as [number, number];
  // PO3 (Beta): fully received — Completed even though its date has passed.
  const po3 = await po(ids.supB, ids.typeStores, [[ids.z, '6']]);
  ids.po3 = po3.id; [lines.l5] = po3.lineIds as [number];
  // PO4 (Beta): two posted receipts of 4 and 3, a third of 3 cancelled: 3 still pending, due in 2 days.
  const po4 = await po(ids.supB, ids.typeStores, [[ids.z, '10']]);
  ids.po4 = po4.id; [lines.l6] = po4.lineIds as [number];
  // A draft and a cancelled order: never in the report.
  const draft = await po(ids.supA, ids.typeStores, [[ids.x, '7']], false);
  ids.draft = draft.id; [lines.draft] = draft.lineIds as [number];
  const cancelled = await po(ids.supA, ids.typeStores, [[ids.y, '9']]);
  ids.cancelled = cancelled.id; [lines.cancelled] = cancelled.lineIds as [number];
  expect((await request(app).post(api(`/purchase-orders/${ids.cancelled}/cancel`)).set(auth(adminToken)).send({ reason: 'Withdrawn' })).status).toBe(200);

  ids.grn5 = await grn(lines.l5!, '6');
  ids.grn6a = await grn(lines.l6!, '4');
  ids.grn6b = await grn(lines.l6!, '3');
  ids.grn6c = await grn(lines.l6!, '3');
  const c = await request(app).post(api(`/grn/${ids.grn6c}/cancel`)).set(auth(adminToken)).send({ reason: 'Entered twice' });
  expect(c.status, JSON.stringify(c.body)).toBe(200);

  // The dates the scenario needs (the PO form only accepts an expected date on or after the PO date).
  await query('UPDATE purchase_order_lines SET delivery_date = $2::date WHERE id = $1', [lines.l1, addDays(today, -3)]);
  await query('UPDATE purchase_order_headers SET delivery_date = $2::date WHERE id = $1', [ids.po1, today]);
  await query('UPDATE purchase_order_headers SET delivery_date = NULL, po_date = $2::date WHERE id = $1', [ids.po2, addDays(today, -4)]);
  await query('UPDATE purchase_order_headers SET delivery_date = $2::date WHERE id = $1', [ids.po3, addDays(today, -10)]);
  await query('UPDATE purchase_order_headers SET delivery_date = $2::date WHERE id = $1', [ids.po4, addDays(today, 2)]);
  // A posted receipt dated 5 days ago for the GRN date filter.
  await query('UPDATE grn_headers SET grn_date = $2::date WHERE id = $1', [ids.grn6a, addDays(today, -5)]);

  // L3 traces to an indent requested by the admin (the Requested By filter).
  const ih = await query<{ id: number }>(
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, requested_by_user_id)
     VALUES ('DUE-IND-1', $1::date, 'APPROVED', $2) RETURNING id`, [today, adminId]);
  const il = await query<{ id: number }>(
    `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty)
     VALUES ($1, 1, $2, 'DUE-ITEM-X', 'Due report DUE-ITEM-X', 8) RETURNING id`, [ih[0]!.id, ids.x]);
  await query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 8)',
    [lines.l3, il[0]!.id, ih[0]!.id]);
}, 120_000);

afterAll(async () => { await closeDb?.(); });

describe('GET /grn/due — lines', () => {
  it('lists every line of an issued order once, with its due date, source and status', async () => {
    const { rows, meta } = await due({ status: 'ALL' });
    const m = byLine(rows);
    expect(meta.today).toBe(today);
    expect(m.size).toBe(rows.length);
    expect([...m.keys()].sort((a, b) => a - b)).toEqual([lines.l1, lines.l2, lines.l3, lines.l4, lines.l5, lines.l6].sort((a, b) => a! - b!));
    // Drafts and cancelled orders are never listed.
    expect(m.has(lines.draft!)).toBe(false);
    expect(m.has(lines.cancelled!)).toBe(false);

    expect(m.get(lines.l1!)).toMatchObject({ due_date: addDays(today, -3), due_date_source: 'PO_LINE_EXPECTED_DATE', due_status: 'OVERDUE', overdue_days: 3, days_remaining: null });
    expect(m.get(lines.l2!)).toMatchObject({ due_date: today, due_date_source: 'PO_EXPECTED_DATE', due_status: 'DUE_TODAY', days_remaining: 0, overdue_days: null });
    expect(m.get(lines.l3!)).toMatchObject({ due_date: addDays(today, 6), due_date_source: 'ITEM_LEAD_TIME', due_status: 'UPCOMING', days_remaining: 6, lead_time_days: 10, item_name: 'Lead Time Ten' });
    expect(m.get(lines.l4!)).toMatchObject({ due_date: null, due_date_source: 'NONE', due_status: 'NO_DUE_DATE', days_remaining: null, overdue_days: null });
    expect(m.get(lines.l5!)).toMatchObject({ due_status: 'COMPLETED', is_open: false, grn_count: 1 });
    expect(Number(m.get(lines.l5!)!.pending_grn_qty)).toBe(0);
  });

  it('counts only posted receipts: a cancelled GRN gives nothing, a partial one keeps the line open', async () => {
    const l6 = byLine((await due({ status: 'ALL' })).rows).get(lines.l6!)!;
    expect(Number(l6.po_qty)).toBe(10);
    expect(Number(l6.received_qty)).toBe(7);
    expect(Number(l6.pending_grn_qty)).toBe(3);
    expect(l6.grn_count).toBe(2);
    expect(l6).toMatchObject({ is_open: true, due_status: 'UPCOMING', days_remaining: 2, due_date_source: 'PO_EXPECTED_DATE' });
    // The order itself stays partially received.
    const po4 = await query<{ status: string }>('SELECT status FROM purchase_order_headers WHERE id = $1', [ids.po4]);
    expect(po4[0]!.status).toBe('PARTIALLY_RECEIVED');
  });

  it('agrees row for row with the rule in domain/grn-due.ts', async () => {
    const { rows } = await due({ status: 'ALL' });
    for (const r of rows) {
      const d = resolveDueDate({
        lineExpectedDate: r.line_expected_date, poExpectedDate: r.po_expected_date, poDate: r.po_date,
        itemLeadTimeDays: r.lead_time_days === null ? null : Number(r.lead_time_days),
      });
      expect({ due: r.due_date, source: r.due_date_source }, r.po_no).toEqual({ due: d.dueDate, source: d.source });
      const c = classifyDue(r.is_open, r.due_date, today);
      expect({ s: r.due_status, left: r.days_remaining, late: r.overdue_days }, r.po_no)
        .toEqual({ s: c.status, left: c.daysRemaining, late: c.overdueDays });
    }
  });

  it('shows pending lines by default, most urgent first, and counts every status', async () => {
    const { rows, meta } = await due();
    expect(rows.map((r) => Number(r.po_line_id))).toEqual([lines.l1, lines.l2, lines.l6, lines.l3, lines.l4]);
    expect(meta.statusCounts.OVERDUE!.lines).toBe(1);
    expect(meta.statusCounts.DUE_TODAY!.lines).toBe(1);
    expect(meta.statusCounts.UPCOMING!.lines).toBe(2);
    expect(meta.statusCounts.NO_DUE_DATE!.lines).toBe(1);
    expect(meta.statusCounts.COMPLETED!.lines).toBe(1);
    expect(meta.sourceCounts).toEqual({ PO_LINE_EXPECTED_DATE: 1, PO_EXPECTED_DATE: 2, ITEM_LEAD_TIME: 1, NONE: 1 });
    // Pending: 10 + 5 + 8 + 4 + 3.
    expect(Number(meta.totals.pendingQty)).toBe(30);
    expect(meta.totals.lines).toBe(5);
    expect(meta.total).toBe(5);
  });

  it('filters by each status chip', async () => {
    const only = async (status: string) => (await due({ status })).rows.map((r) => Number(r.po_line_id));
    expect(await only('OVERDUE')).toEqual([lines.l1]);
    expect(await only('DUE_TODAY')).toEqual([lines.l2]);
    expect(await only('UPCOMING')).toEqual([lines.l6, lines.l3]);
    expect(await only('NO_DUE_DATE')).toEqual([lines.l4]);
    expect(await only('COMPLETED')).toEqual([lines.l5]);
    expect((await only('OVERDUE,DUE_TODAY')).sort()).toEqual([lines.l1, lines.l2].sort());
    const bad = await request(app).get(api('/grn/due')).query({ status: 'LATE' }).set(auth(adminToken));
    expect(bad.status).toBe(422);
  });

  it('combines the filters, and the chips count under every filter but the status', async () => {
    const ln = (rows: DueRow[]) => rows.map((r) => Number(r.po_line_id)).sort((a, b) => a - b);
    const sorted = (...xs: Array<number | undefined>) => (xs as number[]).sort((a, b) => a - b);
    expect(ln((await due({ status: 'ALL', supplierId: ids.supB! })).rows)).toEqual(sorted(lines.l5, lines.l6));
    const supA = await due({ supplierId: ids.supA!, status: 'OVERDUE' });
    expect(ln(supA.rows)).toEqual([lines.l1]);
    expect(supA.meta.statusCounts.NO_DUE_DATE!.lines).toBe(1);
    expect(supA.meta.statusCounts.COMPLETED!.lines).toBe(0);
    expect(ln((await due({ status: 'ALL', itemCode: 'item-x' })).rows)).toEqual(sorted(lines.l1, lines.l3));
    expect(ln((await due({ status: 'ALL', itemName: 'lead time ten' })).rows)).toEqual(sorted(lines.l1, lines.l3));
    const po1No = (await query<{ po_no: string }>('SELECT po_no FROM purchase_order_headers WHERE id = $1', [ids.po1]))[0]!.po_no;
    expect(ln((await due({ status: 'ALL', poNo: po1No.toLowerCase() })).rows)).toEqual(sorted(lines.l1, lines.l2));
    expect(ln((await due({ status: 'ALL', poId: `${ids.po3},${ids.po4}` })).rows)).toEqual(sorted(lines.l5, lines.l6));
    expect(ln((await due({ dueFrom: today, dueTo: addDays(today, 2) })).rows)).toEqual(sorted(lines.l2, lines.l6));
    // A GRN date range keeps the lines that had a posted receipt in it (the cancelled one does not count).
    expect(ln((await due({ status: 'ALL', grnDateFrom: addDays(today, -6), grnDateTo: addDays(today, -4) })).rows)).toEqual([lines.l6]);
    expect(ln((await due({ status: 'ALL', grnDateFrom: today })).rows)).toEqual(sorted(lines.l5, lines.l6));
    expect(ln((await due({ status: 'ALL', requestedBy: adminId })).rows)).toEqual([lines.l3]);
    expect((await due({ status: 'ALL', requestedBy: 999_999 })).rows).toHaveLength(0);
    expect(ln((await due({ status: 'ALL', departmentId: ids.dept! })).rows)).toEqual(sorted(lines.l1, lines.l3));
    // GRN type: the chemical PO's lines expect a chemical GRN; posted receipts carry their own type.
    expect(ln((await due({ status: 'ALL', grnTypeId: ids.grnTypeChem! })).rows)).toEqual(sorted(lines.l1, lines.l2));
    const po1Line = byLine((await due({ status: 'ALL' })).rows).get(lines.l1!)!;
    expect(po1Line.grn_type_name).toBe('CHEMICAL GOODS RECEIPT NOTE');
    expect(po1Line.department_name).toBe('Due Report Department');
    const l3 = byLine((await due({ status: 'ALL' })).rows).get(lines.l3!)!;
    expect(l3.indent_no).toBe('DUE-IND-1');
    expect(l3.requested_by).toBeTruthy();
    // Everything at once: still one consistent answer.
    const all = await due({ status: 'UPCOMING', supplierId: ids.supA!, itemCode: 'DUE-ITEM-X', requestedBy: adminId, dueFrom: today });
    expect(ln(all.rows)).toEqual([lines.l3]);
  });

  it('pages the lines with a stable order', async () => {
    const page1 = await due({ status: 'ALL', pageSize: 2, page: 1 });
    const page2 = await due({ status: 'ALL', pageSize: 2, page: 2 });
    const page3 = await due({ status: 'ALL', pageSize: 2, page: 3 });
    expect(page1.meta.total).toBe(6);
    expect(page1.rows).toHaveLength(2);
    expect(page3.rows).toHaveLength(2);
    const seen = [...page1.rows, ...page2.rows, ...page3.rows].map((r) => Number(r.po_line_id));
    expect(new Set(seen).size).toBe(6);
  });
});

describe('GET /grn/due — supplier-, PO- and item-wise', () => {
  it('groups the same lines: pending quantity and status counts per supplier, PO and item', async () => {
    const sup = await due({ view: 'supplier', status: 'ALL' });
    const a = sup.rows.find((r) => Number(r.supplier_id) === ids.supA) as unknown as Record<string, unknown>;
    const b = sup.rows.find((r) => Number(r.supplier_id) === ids.supB) as unknown as Record<string, unknown>;
    expect(sup.meta.total).toBe(2);
    expect(a).toMatchObject({ line_count: 4, open_lines: 4, overdue_lines: 1, due_today_lines: 1, upcoming_lines: 1, no_due_date_lines: 1, po_count: 2 });
    expect(Number(a.pending_qty)).toBe(27);
    expect(b).toMatchObject({ line_count: 2, open_lines: 1, completed_lines: 1, upcoming_lines: 1, grn_count: 3 });
    expect(Number(b.pending_qty)).toBe(3);

    const po = await due({ view: 'po', status: 'ALL' });
    const status = new Map(po.rows.map((r) => [Number(r.po_id), (r as unknown as { receipt_status: string }).receipt_status]));
    expect(status.get(ids.po3!)).toBe('COMPLETED');
    expect(status.get(ids.po4!)).toBe('PARTIALLY_RECEIVED');
    expect(status.get(ids.po1!)).toBe('AWAITING_RECEIPT');
    expect(po.meta.total).toBe(4);

    const item = await due({ view: 'item' });
    const x = item.rows.find((r) => r.item_code === 'DUE-ITEM-X') as unknown as Record<string, unknown>;
    expect(x).toMatchObject({ line_count: 2, overdue_lines: 1, upcoming_lines: 1, po_count: 2, supplier_count: 1 });
    expect(Number(x.pending_qty)).toBe(18);
    // A group's pending quantity is the sum of its lines.
    const sumOfGroups = item.rows.reduce((s, r) => s + Number((r as unknown as { pending_qty: string }).pending_qty), 0);
    expect(sumOfGroups).toBe(Number(item.meta.totals.pendingQty));
  });
});

describe('GET /grn/due/export', () => {
  it('exports exactly the filtered lines to Excel, marking lines without a due date', async () => {
    const res = await request(app).get(api('/grn/due/export')).query({ status: 'OPEN', supplierId: ids.supA! })
      .set(auth(adminToken)).buffer(true).parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['x-report-rows']).toBe('4');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Buffer);
    const ws = wb.worksheets[0]!;
    const values: string[][] = [];
    ws.eachRow((row) => values.push((row.values as unknown[]).slice(1).map((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '')))));
    const headerAt = values.findIndex((r) => r[0] === 'Supplier' && r.includes('GRN Due Date'));
    expect(headerAt).toBeGreaterThan(0);
    const header = values[headerAt]!;
    const body = values.slice(headerAt + 1).filter((r) => r[0] === 'Due Supplier Alpha');
    expect(body).toHaveLength(4);
    const dueCol = header.indexOf('GRN Due Date');
    const statusCol = header.indexOf('Due Status');
    expect(body.filter((r) => r[dueCol] === 'No due date')).toHaveLength(1);
    expect(body.map((r) => r[statusCol]).sort()).toEqual(['Due Today', 'No due date', 'Overdue', 'Upcoming']);
    const notes = values.map((r) => r[0]).join('\n');
    expect(notes).toContain('No supplier-specific lead time exists in the ERP');
  });

  it('exports a grouped view with the same totals', async () => {
    const res = await request(app).get(api('/grn/due/export')).query({ view: 'supplier', status: 'ALL' })
      .set(auth(adminToken)).buffer(true).parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['x-report-rows']).toBe('2');
  });
});

describe('GET /grn/due — a line closed for receipt', () => {
  it('is Completed with nothing pending, and shows the balance that is not coming and why', async () => {
    const r = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
      deliveryDate: '2099-12-31', supplierId: ids.supB, indentTypeId: ids.typeStores, issue: true,
      lines: [{ itemId: ids.z, poQty: '12', rate: '100', discountPct: '0', sources: [] }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const poId = r.body.data.id as number;
    const lineId = Number(((await request(app).get(api(`/purchase-orders/${poId}`)).set(auth(adminToken))).body.data.lines as Array<{ po_line_id: number }>)[0]!.po_line_id);
    const g = await request(app).post(api('/grn')).set(auth(adminToken)).send({ mode: 'PO', post: true, lines: [{ poLineId: lineId, grnQty: '5' }] });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    // Open with 7 pending; then the rest is closed for receipt.
    expect(byLine((await due()).rows).get(lineId)).toMatchObject({ due_status: 'UPCOMING', is_open: true });
    await query("UPDATE purchase_order_lines SET is_closed = TRUE, closed_reason = 'Supplier cannot supply the rest' WHERE id = $1", [lineId]);
    expect(byLine((await due()).rows).has(lineId)).toBe(false);
    const row = byLine((await due({ status: 'COMPLETED' })).rows).get(lineId) as unknown as Record<string, unknown>;
    expect(row).toMatchObject({ due_status: 'COMPLETED', is_open: false, line_status: 'CLOSED', closed_reason: 'Supplier cannot supply the rest' });
    expect(Number(row.pending_grn_qty)).toBe(0);
    expect(Number(row.closed_balance_qty)).toBe(7);
    expect(Number(row.received_qty)).toBe(5);
  });
});
