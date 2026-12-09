/**
 * Integration tests — Indent -> Purchase Order and Direct PO (track W1, the owner's
 * requirements A-D of 2026-10-18).
 *
 *   A/D  one or several indents onto one PO, only the ticked lines drawn, part of a
 *        line ordered, and the indent closed only once every line is fully ordered;
 *   B    one supplier per PO: lines whose indents name DIFFERENT suppliers are refused
 *        together, with the suppliers and their indents named, and nothing saved, on
 *        create and on edit. An indent that names no supplier joins any PO, and a PO
 *        may go to another supplier than the one an indent names (a suggestion): both
 *        are today's behaviour, kept;
 *   C    a Direct PO is named "Direct PO" on the printed order and in the export;
 *        the Ready-for-PO list's supplier filter takes one supplier or several.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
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
let indentTypeId = 0;
let departmentId = 0;
let costCentreId = 0;
const sup = { A: 0, B: 0, C: 0 };
const item = { X: 0, Y: 0, Z: 0 };
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

interface IndentLine { indent_line_id: number; item_id: number; indent_qty: string; ordered_qty: string; pending_qty: string; line_status: string }
interface Indent { id: number; indent_no: string; status: string; lines: IndentLine[] }

/** An approved indent naming `supplierId` (or no supplier), its lines as [item, quantity]. */
async function approvedIndent(supplierId: number | null, lines: [number, number][], typeId = indentTypeId): Promise<Indent> {
  const created = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId: typeId, departmentId, costCentreId, suggestedSupplierId: supplierId, requiredByDate: '2027-01-31', submit: true,
    lines: lines.map(([itemId, qty]) => ({ itemId, indentQty: String(qty), estimatedRate: '10' })),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  // The admin is a Super Admin, who may approve an indent of their own (indent/routes.ts).
  const approved = await request(app).post(api(`/indents/${created.body.data.id}/approve`)).set(auth(adminToken)).send({});
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  return indentOf(created.body.data.id as number);
}

async function indentOf(id: number): Promise<Indent> {
  const r = await request(app).get(api(`/indents/${id}`)).set(auth(adminToken));
  expect(r.status).toBe(200);
  return r.body.data as Indent;
}

const lineOf = (indent: Indent, itemId: number) => indent.lines.find((l) => Number(l.item_id) === itemId)!;
const src = (indent: Indent, itemId: number, qty: number) => ({ indentLineId: lineOf(indent, itemId).indent_line_id, consumedQty: String(qty) });
const poCount = async (remarks: string) =>
  Number((await query<{ n: string }>('SELECT COUNT(*) AS n FROM purchase_order_headers WHERE remarks = $1', [remarks]))[0]!.n);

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
  adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken as string;
  uomId = (await request(app).get(api('/lookups/options')).set(auth(adminToken))).body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status).toBe(201);
    return r.body.data.id as number;
  };
  indentTypeId = await typeLookup('INDENT_TYPE', 'W1-IT', 'W1 Regular');
  departmentId = await mk('DEPARTMENT', 'W1-D', 'W1 Dept');
  costCentreId = await mk('COST_CENTRE', 'W1-CC', 'W1 Cost Centre');
  for (const k of ['A', 'B', 'C'] as const) {
    const s = await request(app).post(api('/suppliers')).set(auth(adminToken))
      .send({ supplierName: `W1 Supplier ${k}`, city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
    expect(s.status).toBe(201);
    sup[k] = s.body.data.id as number;
  }
  for (const k of ['X', 'Y', 'Z'] as const) {
    const i = await request(app).post(api('/items')).set(auth(adminToken))
      .send({ itemCode: `W1-${k}`, itemDescription: `W1 item ${k}`, uomId, standardRate: '10' });
    expect(i.status).toBe(201);
    item[k] = i.body.data.id as number;
  }
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('one supplier per purchase order (requirement B)', () => {
  it('refuses one PO drawing from indents that name different suppliers, names them, and saves nothing', async () => {
    const i1 = await approvedIndent(sup.A, [[item.X, 10]]);
    const i3 = await approvedIndent(sup.B, [[item.Y, 6]]);
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.A, remarks: 'W1 mixed', lines: [
        { itemId: item.X, poQty: '10', rate: '10', sources: [src(i1, item.X, 10)] },
        { itemId: item.Y, poQty: '6', rate: '10', sources: [src(i3, item.Y, 6)] },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('BUSINESS_RULE_VIOLATION');
    const message = res.body.error.message as string;
    expect(message).toMatch(/only one supplier/i);
    expect(message).toContain('W1 Supplier A');
    expect(message).toContain('W1 Supplier B');
    expect(message).toContain(i1.indent_no);
    expect(message).toContain(i3.indent_no);
    expect(message).toMatch(/Nothing was saved/);
    const named = res.body.error.details.suppliers as { supplierId: number; supplierName: string; indentNos: string[] }[];
    expect(named.map((s) => s.supplierId).sort((a, b) => a - b)).toEqual([sup.A, sup.B].sort((a, b) => a - b));
    expect(named.find((s) => s.supplierId === sup.B)!.indentNos).toEqual([i3.indent_no]);

    expect(await poCount('W1 mixed')).toBe(0);
    expect(Number(lineOf(await indentOf(i1.id), item.X).pending_qty)).toBe(10);
    expect(Number(lineOf(await indentOf(i3.id), item.Y).pending_qty)).toBe(6);
  });

  it('refuses it when the two suppliers meet on ONE consolidated line too', async () => {
    const a = await approvedIndent(sup.A, [[item.Z, 2]]);
    const b = await approvedIndent(sup.B, [[item.Z, 3]]);
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.B, remarks: 'W1 mixed one line',
      lines: [{ itemId: item.Z, poQty: '5', rate: '10', sources: [src(a, item.Z, 2), src(b, item.Z, 3)] }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.message).toMatch(/only one supplier/i);
    expect(await poCount('W1 mixed one line')).toBe(0);
  });

  it('lets indents that name no supplier join a PO with one named supplier, as today', async () => {
    const named = await approvedIndent(sup.A, [[item.Y, 4]]);
    const none = await approvedIndent(null, [[item.Z, 2]]);
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.A, remarks: 'W1 named plus none', lines: [
        { itemId: item.Y, poQty: '4', rate: '10', sources: [src(named, item.Y, 4)] },
        { itemId: item.Z, poQty: '2', rate: '10', sources: [src(none, item.Z, 2)] },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await indentOf(none.id)).status).toBe('CLOSED');
  });

  it('keeps the named supplier a suggestion: the PO may go to another supplier', async () => {
    const i = await approvedIndent(sup.A, [[item.X, 3]]);
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, remarks: 'W1 other supplier',
      lines: [{ itemId: item.X, poQty: '3', rate: '10', sources: [src(i, item.X, 3)] }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.supplier_id).toBe(sup.C);
  });

  it('refuses an edit that brings a second named supplier onto a draft, and leaves the draft as it was', async () => {
    const a = await approvedIndent(sup.A, [[item.X, 2]]);
    const b = await approvedIndent(sup.B, [[item.Y, 1]]);
    const draft = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.A, remarks: 'W1 draft edit',
      lines: [{ itemId: item.X, poQty: '2', rate: '10', sources: [src(a, item.X, 2)] }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.data.id as number;
    const edit = await request(app).put(api(`/purchase-orders/${id}`)).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.A, remarks: 'W1 draft edit', lines: [
        { itemId: item.X, poQty: '2', rate: '10', sources: [src(a, item.X, 2)] },
        { itemId: item.Y, poQty: '1', rate: '10', sources: [src(b, item.Y, 1)] },
      ],
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(422);
    expect(edit.body.error.message).toMatch(/only one supplier/i);
    const after = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth(adminToken))).body.data;
    expect(after.lines).toHaveLength(1);
    expect(Number(lineOf(await indentOf(b.id), item.Y).pending_qty)).toBe(1);
    expect(Number(lineOf(await indentOf(a.id), item.X).ordered_qty)).toBe(2);
  });
});

describe('only the ticked lines and quantities are drawn (requirements A and D)', () => {
  it('puts two same-supplier indents on one PO, one item consolidated, one line part-ordered, one left out', async () => {
    const i1 = await approvedIndent(sup.A, [[item.X, 10], [item.Y, 5]]);
    const i2 = await approvedIndent(sup.A, [[item.X, 4], [item.Z, 3]]);
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.A, remarks: 'W1 two indents', lines: [
        { itemId: item.X, poQty: '14', rate: '10', sources: [src(i1, item.X, 10), src(i2, item.X, 4)] },
        { itemId: item.Z, poQty: '2', rate: '10', sources: [src(i2, item.Z, 2)] },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const po = (await request(app).get(api(`/purchase-orders/${res.body.data.id}`)).set(auth(adminToken))).body.data;
    expect(po.lines.map((l: { item_id: number; po_qty: string }) => [Number(l.item_id), Number(l.po_qty)])).toEqual([[item.X, 14], [item.Z, 2]]);
    expect(po.lines[0].sources.map((s: { indent_no: string; consumed_qty: string }) => [s.indent_no, Number(s.consumed_qty)]))
      .toEqual([[i1.indent_no, 10], [i2.indent_no, 4]]);
    const sources = await query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM po_indent_sources s JOIN purchase_order_lines l ON l.id = s.po_line_id WHERE l.po_id = $1`, [res.body.data.id],
    );
    expect(Number(sources[0]!.n)).toBe(3);

    // Indent 1: X fully ordered, Y untouched, so the indent stays open (not completed).
    const a = await indentOf(i1.id);
    expect(a.status).toBe('APPROVED');
    expect([Number(lineOf(a, item.X).ordered_qty), Number(lineOf(a, item.X).pending_qty), lineOf(a, item.X).line_status]).toEqual([10, 0, 'FULLY_ORDERED']);
    expect([Number(lineOf(a, item.Y).ordered_qty), Number(lineOf(a, item.Y).pending_qty), lineOf(a, item.Y).line_status]).toEqual([0, 5, 'OPEN']);
    // Indent 2: X fully ordered, Z 2 of 3.
    const b = await indentOf(i2.id);
    expect(b.status).toBe('APPROVED');
    expect([Number(lineOf(b, item.Z).ordered_qty), Number(lineOf(b, item.Z).pending_qty), lineOf(b, item.Z).line_status]).toEqual([2, 1, 'PARTIALLY_ORDERED']);

    // The rest of indent 1 on a second PO closes it; indent 2 still waits for 1 of Z.
    const rest = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.A, remarks: 'W1 rest', lines: [{ itemId: item.Y, poQty: '5', rate: '10', sources: [src(i1, item.Y, 5)] }],
    });
    expect(rest.status, JSON.stringify(rest.body)).toBe(201);
    expect((await indentOf(i1.id)).status).toBe('CLOSED');
    expect((await indentOf(i2.id)).status).toBe('APPROVED');

    // More than is left is refused unless the excess is confirmed (owner rule 3-Dec-2026), and changes nothing.
    const over = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.A, remarks: 'W1 over', lines: [{ itemId: item.Z, poQty: '2', rate: '10', sources: [src(i2, item.Z, 2)] }],
    });
    expect(over.status).toBe(409);
    expect(over.body.error.details.rule).toBe('EXCESS_CONFIRMATION_REQUIRED');
    expect(Number(lineOf(await indentOf(i2.id), item.Z).pending_qty)).toBe(1);
  });
});

describe('the Ready-for-PO supplier filter (eligible-lines)', () => {
  it('keeps the indents naming one supplier, or several, and leaves the list whole without matchSupplier', async () => {
    const a = await approvedIndent(sup.A, [[item.X, 1]]);
    const b = await approvedIndent(sup.B, [[item.X, 1]]);
    const c = await approvedIndent(sup.C, [[item.X, 1]]);
    const listed = async (params: string) => {
      const r = await request(app).get(api(`/indents/eligible-lines?pageSize=500&${params}`)).set(auth(adminToken));
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return new Set((r.body.data as { indent_no: string }[]).map((l) => l.indent_no));
    };
    const one = await listed(`matchSupplier=true&supplierId=${sup.A}`);
    expect(one.has(a.indent_no)).toBe(true);
    expect(one.has(b.indent_no)).toBe(false);
    const two = await listed(`matchSupplier=true&supplierId=${sup.A},${sup.B}`);
    expect([two.has(a.indent_no), two.has(b.indent_no), two.has(c.indent_no)]).toEqual([true, true, false]);
    const all = await listed(`supplierId=${sup.A}`);
    expect([all.has(a.indent_no), all.has(b.indent_no), all.has(c.indent_no)]).toEqual([true, true, true]);
  });
});

describe('a Direct PO keeps its origin (requirement C)', () => {
  it('is named "Direct PO" on the printed order and in the export, and an indent PO "From Indent"', async () => {
    await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
    const direct = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, remarks: 'W1 direct', lines: [{ itemId: item.Y, poQty: '1', rate: '10', sources: [] }],
    });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);
    expect(direct.body.data.source_mode).toBe('DIRECT');
    const print = await request(app).get(api(`/purchase-orders/${direct.body.data.id}/print-view`)).set(auth(adminToken));
    expect(print.status).toBe(200);
    expect(print.text).toContain('Direct PO');

    const i = await approvedIndent(sup.C, [[item.Z, 1]]);
    const fromIndent = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, remarks: 'W1 from indent', lines: [{ itemId: item.Z, poQty: '1', rate: '10', sources: [src(i, item.Z, 1)] }],
    });
    expect(fromIndent.status).toBe(201);
    const printIndent = await request(app).get(api(`/purchase-orders/${fromIndent.body.data.id}/print-view`)).set(auth(adminToken));
    expect(printIndent.text).not.toContain('Direct PO');
    expect(printIndent.text).toContain(i.indent_no);

    const csv = await request(app).get(api(`/io/export/purchase-orders?format=csv&supplierId=${sup.C}`)).set(auth(adminToken));
    expect(csv.status).toBe(200);
    const rows = csv.text.split(/\r?\n/);
    const directRow = rows.find((r) => r.includes(direct.body.data.po_no))!;
    const indentRow = rows.find((r) => r.includes(fromIndent.body.data.po_no))!;
    expect(directRow).toContain('Direct PO');
    expect(indentRow).toContain('From Indent');
    expect(indentRow).not.toContain('Direct PO');

    // The list's "Made from" filter: the export keeps the same orders and says the filter in words.
    const onlyDirect = await request(app).get(api(`/io/export/purchase-orders?format=csv&supplierId=${sup.C}&sourceMode=DIRECT`)).set(auth(adminToken));
    expect(onlyDirect.status).toBe(200);
    expect(onlyDirect.text).toContain('Source: Direct PO');
    expect(onlyDirect.text).toContain(direct.body.data.po_no);
    expect(onlyDirect.text).not.toContain(fromIndent.body.data.po_no);

    // Restore REQUIRED
    await query(`UPDATE app_settings SET value = '"REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
  });
});

/* ── Owner directive 2026-12-01 evening: a PO's type IS its indents' Indent Type ─────────── */

describe('a purchase order and its GRNs take the Indent Type of its indents', () => {
  type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const T: Record<string, number> = {};
  let rawSource: { indentLineId: number; consumedQty: string };
  const RAW = 'W1 Raw Material Purchase Indent';
  const PACK = 'W1 Packing Material Purchase Indent';
  const header = async (table: string, id: number) => (await query<Json>(`SELECT * FROM ${table} WHERE id = $1`, [id]))[0]!;
  const issuedPo = async (indent: Indent, itemId: number, qty: number) => {
    const r = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, issue: true, lines: [{ itemId, poQty: String(qty), rate: '10', sources: [src(indent, itemId, qty)] }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const [line] = await query<{ id: number }>('SELECT id FROM purchase_order_lines WHERE po_id = $1', [r.body.data.id]);
    return { id: Number(r.body.data.id), lineId: Number(line!.id) };
  };

  beforeAll(async () => {
    T.raw = await typeLookup('INDENT_TYPE', 'W1-RM', RAW);
    T.pack = await typeLookup('INDENT_TYPE', 'W1-PM', PACK);
    T.legacyPo = await typeLookup('PO_TYPE', 'W1-STD', 'W1 Standard');
    const grnType = async (code: string, name: string) => {
      const r = await request(app).post(api('/lookups/GRN_TYPE')).set(auth(adminToken)).send({ code, name });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.data.id as number;
    };
    T.grnRaw = await grnType('W1-GRN-RM', 'W1 RAW MATERIAL GOODS RECEIPT NOTE');
    T.grnPack = await grnType('W1-GRN-PM', 'W1 PACKING MATERIALS GOODS RECEIPT NOTE');
  });

  it('stores the indents\' Indent Type (the PO type sent is ignored), no PO type, and numbers it in that type\'s series', async () => {
    const i = await approvedIndent(sup.C, [[item.X, 4]], T.raw);
    rawSource = src(i, item.X, 4);
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, poTypeId: T.legacyPo, remarks: 'W1 typed', lines: [{ itemId: item.X, poQty: '4', rate: '10', sources: [rawSource] }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    T.po = Number(res.body.data.id);
    expect(res.body.data).toMatchObject({ indent_type_id: T.raw, po_type_id: null });
    expect(res.body.data.po_no).toMatch(/^Z\/RM\//);
    const detail = await request(app).get(api(`/purchase-orders/${T.po}`)).set(auth(adminToken));
    expect(detail.body.data).toMatchObject({ po_type_name: RAW, indent_type_name: RAW });
    const list = await request(app).get(api(`/purchase-orders?poTypeId=${T.raw}&pageSize=100`)).set(auth(adminToken));
    expect((list.body.data as Json[]).map((p) => [Number(p.id), p.po_type_name])).toContainEqual([T.po, RAW]);
  });

  it('refuses indents of two Indent Types on one PO, naming the types and their indents, and saves nothing', async () => {
    const a = await approvedIndent(sup.C, [[item.X, 2]], T.raw);
    const b = await approvedIndent(sup.C, [[item.Y, 2]], T.pack);
    const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, remarks: 'W1 mixed types', lines: [
        { itemId: item.X, poQty: '2', rate: '10', sources: [src(a, item.X, 2)] },
        { itemId: item.Y, poQty: '2', rate: '10', sources: [src(b, item.Y, 2)] },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.details.rule).toBe('PO_MIXED_INDENT_TYPES');
    for (const text of [RAW, PACK, a.indent_no, b.indent_no, 'Nothing was saved']) expect(res.body.error.message).toContain(text);
    expect(await poCount('W1 mixed types')).toBe(0);
  });

  it('never changes a PO\'s Indent Type on edit, and refuses an edit that brings indents of another type', async () => {
    const [line] = await query<{ id: number }>('SELECT id FROM purchase_order_lines WHERE po_id = $1', [T.po]);
    const edited = await request(app).put(api(`/purchase-orders/${T.po}`)).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, poTypeId: T.legacyPo, indentTypeId: T.pack,
      lines: [{ id: line!.id, itemId: item.X, poQty: '4', rate: '11', sources: [rawSource] }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await header('purchase_order_headers', T.po)).toMatchObject({ indent_type_id: T.raw, po_type_id: null });

    const other = await approvedIndent(sup.C, [[item.Y, 2]], T.pack);
    const swapped = await request(app).put(api(`/purchase-orders/${T.po}`)).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, lines: [{ itemId: item.Y, poQty: '2', rate: '10', sources: [src(other, item.Y, 2)] }],
    });
    expect(swapped.status, JSON.stringify(swapped.body)).toBe(422);
    expect(swapped.body.error.details.rule).toBe('PO_INDENT_TYPE_MISMATCH');
    expect(Number(lineOf(await indentOf(other.id), item.Y).pending_qty)).toBe(2);
    expect(await header('purchase_order_headers', T.po)).toMatchObject({ indent_type_id: T.raw });
  });

  it('gives a PO-based GRN its POs\' Indent Type and the matching GRN Type, locked; refuses POs of two types on one GRN', async () => {
    const raw = await issuedPo(await approvedIndent(sup.C, [[item.X, 3]], T.raw), item.X, 3);
    const pack = await issuedPo(await approvedIndent(sup.C, [[item.Y, 3]], T.pack), item.Y, 3);
    const created = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO', grnTypeId: T.grnPack, lines: [{ poLineId: raw.lineId, grnQty: '1' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const grnId = Number(created.body.data.id);
    expect(created.body.data).toMatchObject({ indent_type_id: T.raw, grn_type_id: T.grnRaw });
    expect(created.body.data.grn_no).toMatch(/^ZG\/RM\//);
    const detail = await request(app).get(api(`/grn/${grnId}`)).set(auth(adminToken));
    expect(detail.body.data).toMatchObject({ po_type_name: RAW, grn_type_name: 'W1 RAW MATERIAL GOODS RECEIPT NOTE' });

    const mixed = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO', lines: [{ poLineId: raw.lineId, grnQty: '1' }, { poLineId: pack.lineId, grnQty: '1' }],
    });
    expect(mixed.status, JSON.stringify(mixed.body)).toBe(422);
    expect(mixed.body.error.details.rule).toBe('GRN_MIXED_INDENT_TYPES');
    expect(mixed.body.error.message).toContain(PACK);

    // An edit keeps both values, whatever it sends, and refuses lines of another Indent Type.
    const edited = await request(app).put(api(`/grn/${grnId}`)).set(auth(adminToken)).send({
      mode: 'PO', grnTypeId: T.grnPack, lines: [{ poLineId: raw.lineId, grnQty: '2' }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await header('grn_headers', grnId)).toMatchObject({ indent_type_id: T.raw, grn_type_id: T.grnRaw });
    const swapped = await request(app).put(api(`/grn/${grnId}`)).set(auth(adminToken)).send({
      mode: 'PO', lines: [{ poLineId: pack.lineId, grnQty: '1' }],
    });
    expect(swapped.status, JSON.stringify(swapped.body)).toBe(422);
    expect(swapped.body.error.details.rule).toBe('GRN_INDENT_TYPE_MISMATCH');
    expect(await header('grn_headers', grnId)).toMatchObject({ indent_type_id: T.raw, grn_type_id: T.grnRaw });
  });

  it('keeps an older PO and GRN whose indents already mix two types editable, and still refuses a new type', async () => {
    // A sheet PO drawing from indents of two types (67 in production): no Indent Type of its own.
    const a = await approvedIndent(sup.C, [[item.X, 2]], T.raw);
    const b = await approvedIndent(sup.C, [[item.Y, 2]], T.pack);
    const made = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, lines: [{ itemId: item.X, poQty: '2', rate: '10', sources: [src(a, item.X, 2)] }],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const poId = Number(made.body.data.id);
    const [lineA] = await query<{ id: number }>('SELECT id FROM purchase_order_lines WHERE po_id = $1', [poId]);
    const [lineB] = await query<{ id: number }>(
      "INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, 2, $2, 'W1-Y', 'W1 item Y', 2, 10) RETURNING id",
      [poId, item.Y],
    );
    await query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 2)',
      [lineB!.id, lineOf(b, item.Y).indent_line_id, b.id]);
    await query('UPDATE purchase_order_headers SET indent_type_id = NULL WHERE id = $1', [poId]);
    const both = [
      { id: lineA!.id, itemId: item.X, poQty: '2', rate: '11', sources: [src(a, item.X, 2)] },
      { id: lineB!.id, itemId: item.Y, poQty: '2', rate: '11', sources: [src(b, item.Y, 2)] },
    ];
    const edited = await request(app).put(api(`/purchase-orders/${poId}`)).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, lines: both,
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await header('purchase_order_headers', poId)).toMatchObject({ indent_type_id: null });
    T.third = await typeLookup('INDENT_TYPE', 'W1-TM', 'W1 Trading Material Purchase Indent');
    const c = await approvedIndent(sup.C, [[item.Z, 1]], T.third);
    const third = await request(app).put(api(`/purchase-orders/${poId}`)).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, lines: [...both, { itemId: item.Z, poQty: '1', rate: '10', sources: [src(c, item.Z, 1)] }],
    });
    expect(third.status, JSON.stringify(third.body)).toBe(422);
    expect(third.body.error.details.rule).toBe('PO_MIXED_INDENT_TYPES');

    // A GRN receiving against POs of two types (a sheet GRN): its edit is not refused either.
    const raw = await issuedPo(await approvedIndent(sup.C, [[item.X, 2]], T.raw), item.X, 2);
    const pack = await issuedPo(await approvedIndent(sup.C, [[item.Y, 2]], T.pack), item.Y, 2);
    const grn = await request(app).post(api('/grn')).set(auth(adminToken)).send({ mode: 'PO', lines: [{ poLineId: raw.lineId, grnQty: '1' }] });
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    const grnId = Number(grn.body.data.id);
    await query(
      "INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty) VALUES ($1, 2, $2, $3, 'W1-Y', 'W1 item Y', 1)",
      [grnId, pack.lineId, item.Y],
    );
    await query('UPDATE grn_headers SET indent_type_id = NULL WHERE id = $1', [grnId]);
    const grnEdit = await request(app).put(api(`/grn/${grnId}`)).set(auth(adminToken)).send({
      mode: 'PO', lines: [{ poLineId: raw.lineId, grnQty: '1' }, { poLineId: pack.lineId, grnQty: '1' }],
    });
    expect(grnEdit.status, JSON.stringify(grnEdit.body)).toBe(200);
    expect(await header('grn_headers', grnId)).toMatchObject({ indent_type_id: null });
  });

  it('keeps a Direct GRN\'s GRN Type selectable, and an edit that does not send it keeps it', async () => {
    const created = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'DIRECT', supplierId: sup.C, grnTypeId: T.grnPack, lines: [{ itemId: item.Z, grnQty: '1', rate: '10' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ indent_type_id: null, grn_type_id: T.grnPack });
    const edited = await request(app).put(api(`/grn/${created.body.data.id}`)).set(auth(adminToken)).send({
      mode: 'DIRECT', supplierId: sup.C, lines: [{ itemId: item.Z, grnQty: '2', rate: '10' }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await header('grn_headers', Number(created.body.data.id))).toMatchObject({ grn_type_id: T.grnPack });
  });

  it('shows and filters the Indent Type, or an older PO\'s legacy PO type, in the PO list, export, register and analytics', async () => {
    // An older PO (sheet history): no Indent Type, only its legacy PO type.
    const i = await approvedIndent(sup.C, [[item.Z, 1]]);
    const made = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({ deliveryDate: '2099-12-31',
      supplierId: sup.C, lines: [{ itemId: item.Z, poQty: '1', rate: '10', sources: [src(i, item.Z, 1)] }],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const legacy = Number(made.body.data.id);
    await query('UPDATE purchase_order_headers SET indent_type_id = NULL, po_type_id = $2 WHERE id = $1', [legacy, T.legacyPo]);

    const listed = async (typeId: number) => {
      const r = await request(app).get(api(`/purchase-orders?poTypeId=${typeId}&supplierId=${sup.C}&pageSize=100`)).set(auth(adminToken));
      expect(r.status).toBe(200);
      return new Map((r.body.data as Json[]).map((p) => [Number(p.id), p.po_type_name]));
    };
    const byRaw = await listed(T.raw);
    expect(byRaw.get(T.po)).toBe(RAW);
    expect(byRaw.has(legacy)).toBe(false);
    expect((await listed(T.legacyPo)).get(legacy)).toBe('W1 Standard');

    const csv = await request(app).get(api(`/io/export/purchase-orders?format=csv&supplierId=${sup.C}`)).set(auth(adminToken));
    expect(csv.status).toBe(200);
    const rows = csv.text.split(/\r?\n/);
    expect(rows.find((r) => r.includes('PO No'))).toContain('Indent Type');
    const typedNo = (await header('purchase_order_headers', T.po)).po_no as string;
    expect(rows.find((r) => r.includes(made.body.data.po_no))).toContain('W1 Standard');
    expect(rows.find((r) => r.includes(typedNo))).toContain(RAW);

    const register = await request(app).get(api(`/reports/po-register?search=${encodeURIComponent('W1 Supplier C')}&pageSize=200`)).set(auth(adminToken));
    expect(register.status, JSON.stringify(register.body)).toBe(200);
    expect((register.body.data as Json[]).map((r) => r.po_type)).toEqual(expect.arrayContaining([RAW, 'W1 Standard']));

    const bars = await request(app).get(api(`/analytics/breakdown/poType?supplierId=${sup.C}&limit=100`)).set(auth(adminToken));
    expect(bars.status, JSON.stringify(bars.body)).toBe(200);
    expect((bars.body.data as Json[]).map((b) => b.label)).toEqual(expect.arrayContaining([RAW, 'W1 Standard']));
  });

  it('lets a Direct PO name its Indent Type — one of Item Master column L only', async () => {
    await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
    // Column L classifies item Z under the raw type: from now on only column L's types are accepted.
    await query("UPDATE items SET indent_type_id = $1, indent_type_source = 'SHEET' WHERE id = $2", [T.raw, item.Z]);
    try {
      const direct = (indentTypeId: number) => request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
        deliveryDate: '2099-12-31', supplierId: sup.C, indentTypeId, lines: [{ itemId: item.Z, poQty: '1', rate: '10', sources: [] }],
      });
      const refused = await direct(T.pack);
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.error.issues?.[0]).toMatchObject({ field: 'indentTypeId' });
      const ok = await direct(T.raw);
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body.data).toMatchObject({ indent_type_id: T.raw, po_type_id: null, source_mode: 'DIRECT' });
      expect(ok.body.data.po_no).toMatch(/^Z\/RM\//);
    } finally {
      await query('UPDATE items SET indent_type_id = NULL, indent_type_source = NULL WHERE id = $1', [item.Z]);
      await query(`UPDATE app_settings SET value = '"REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
    }
  });
});
