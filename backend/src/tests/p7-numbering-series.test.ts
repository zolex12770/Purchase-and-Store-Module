/**
 * p7 (owner directive 2-Dec-2026, "Final Critical Fixes", priority 1): document numbering by Indent Type.
 *
 *  - Type name -> series table: every INDENT_TYPE / GRN_TYPE name of production, the owner's table,
 *    bare codes, legacy types (no series), DIESEL is not Tools & Dies.
 *  - Indent numbered in its Indent Type's series (ZI/TD/ for Tools & Dies, a new series of width 4).
 *  - PO from indents: the indent NUMBER's series (authoritative), the Indent Type inherited (the
 *    client's value ignored); several series refused; one series with two legacy types accepted;
 *    a legacy ZI/AI/ source uses its type, then its item's column L.
 *  - GRN against POs: the PO NUMBER's series, the series' GRN Type (TD: migration 100); mixed refused.
 *  - Auto-indent conversion numbered in the item's column-L series.
 *  - No duplicate numbers when many documents of one series are created at once.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let uomId = 0;
let supplierId = 0;
let deptId = 0;
let ccId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const uid = () => crypto.randomBytes(3).toString('hex').toUpperCase();

/** Production's Item Master column-L Indent Types (2-Dec-2026, names verbatim) and their series. */
const INDENT_TYPES: Array<[string, string | null]> = [
  ['CAPITAL GOODS PURCHASE INDENT', 'CG'],
  ['Chemical Material Purchase Indent', 'CM'],
  ['Electrical Material Purchase Indent', 'SS'],
  ['General', 'SS'],
  ['General Item Purchase Indent', 'SS'],
  ['Maintenance Spares Purchase Indent', 'SS'],
  ['OTHER MATERIAL PURCHASE INDENT', 'OM'],
  ['Packaging Item Purchase Indent', 'PM'],
  ['Packing Material Purchase Indent', 'PM'],
  ['Raw Material Purchase Indent', 'RM'],
  ['Tools & Dies Purchase Indent', 'TD'],
  ['Trading Material Purchase Indent', 'TM'],
];

const typeIds = new Map<string, number>();
const itemIds = new Map<string, number>();

async function upsertLookup(category: string, name: string): Promise<number> {
  const existing = await query<Json>(
    'SELECT id FROM lookups WHERE category = $1 AND lower(name) = lower($2) AND deleted_at IS NULL LIMIT 1', [category, name],
  );
  if (existing.length > 0) {
    await query('UPDATE lookups SET is_active = TRUE WHERE id = $1', [existing[0]!.id]);
    return Number(existing[0]!.id);
  }
  const [row] = await query<Json>(
    'INSERT INTO lookups (category, code, name, is_active) VALUES ($1, $2, $3, true) RETURNING id',
    [category, `${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${uid()}`, name],
  );
  return Number(row!.id);
}

/** An Item Master item classified (column L, SHEET) under `typeName`. */
async function itemOf(typeName: string): Promise<number> {
  const code = `P7-${uid()}`;
  const [row] = await query<Json>(
    `INSERT INTO items (item_code, item_description, indent_type_id, indent_type_source, uom_id, is_active, qc_required)
     VALUES ($1, $2, $3, 'SHEET', $4, true, false) RETURNING id`,
    [code, `P7 item ${typeName}`, typeIds.get(typeName), uomId],
  );
  return Number(row!.id);
}

/** An APPROVED indent inserted as the sheet import would (any number, any legacy type), with one line. */
async function sheetIndent(indentNo: string, typeId: number | null, itemId: number, qty = 10): Promise<number> {
  const [ih] = await query<Json>(
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, indent_type_id, status, approved_at)
     VALUES ($1, '2026-11-01', $2, 'APPROVED', now()) RETURNING id`,
    [indentNo, typeId],
  );
  const [il] = await query<Json>(
    `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
     SELECT $1, 1, i.id, i.item_code, i.item_description, $3, $4 FROM items i WHERE i.id = $2 RETURNING id`,
    [Number(ih!.id), itemId, qty, uomId],
  );
  return Number(il!.id);
}

const poFrom = (lines: Array<{ itemId: number; indentLineId: number; qty?: number }>, extra: Json = {}) =>
  request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    supplierId, deliveryDate: '2027-02-28', issue: true, ...extra,
    lines: lines.map((l) => ({
      itemId: l.itemId, poQty: l.qty ?? 5, rate: 100, sources: [{ indentLineId: l.indentLineId, consumedQty: l.qty ?? 5 }],
    })),
  });

async function poLineIds(poId: number): Promise<number[]> {
  const rows = await query<Json>('SELECT id FROM purchase_order_lines WHERE po_id = $1 ORDER BY id', [poId]);
  return rows.map((r) => Number(r.id));
}

const grnFor = (poLineIdList: number[]) => request(app).post(api('/grn')).set(auth(adminToken)).send({
  mode: 'PO', invoiceNo: `INV-${uid()}`, invoiceDate: '2026-12-01', post: false,
  lines: poLineIdList.map((poLineId) => ({ poLineId, grnQty: 1, packageCount: '1' })),
});

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');

  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  // This suite keeps the database an earlier suite left: the URS rule for new items (migration 148) is
  // switched on by the URS suites, and is off unless a suite switches it on itself.
  await (await import('../db/index.js')).query("DELETE FROM app_settings WHERE key = 'urs.required_for_new_items'");
  query = db.query as Q;
  app = await createApp();

  const lr = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = lr.body.data.accessToken as string;

  const [u] = await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1");
  uomId = Number(u!.id);
  deptId = await upsertLookup('DEPARTMENT', `P7 Dept ${uid()}`);
  ccId = await upsertLookup('COST_CENTRE', `P7 CC ${uid()}`);
  const [s] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z5') RETURNING id`,
    [`P7SUP_${uid()}`, `P7 Verified Supplier ${uid()}`],
  );
  supplierId = Number(s!.id);

  for (const [name] of INDENT_TYPES) typeIds.set(name, await upsertLookup('INDENT_TYPE', name));
  for (const legacy of ['Consumable', 'Non Consumable', 'New Requirement']) typeIds.set(legacy, await upsertLookup('INDENT_TYPE', legacy));
  // Every Indent Type is "of column L" once an item carries it.
  for (const [name] of INDENT_TYPES) itemIds.set(name, await itemOf(name));
  for (const g of [
    'CAPITAL GOODS RECEIPT NOTE', 'CHEMICAL GOODS RECEIPT NOTE', 'OTHER MATERIALS GOODS RECEIPT NOTE',
    'PACKING MATERIALS GOODS RECEIPT NOTE', 'RAW MATERIAL GOODS RECEIPT NOTE', 'SEMI FINISHED MATERIAL GRN',
    'STORES & SPARES GOODS RECEIPT NOTE', 'TRADING MATERIAL  GOODS RECEIPT NOTE',
  ]) await upsertLookup('GRN_TYPE', g);
}, 120_000);

afterAll(async () => {
  if (closeDb) await closeDb();
});

describe('1. type name -> series', () => {
  it('maps every production Indent Type, GRN Type and the owner\'s table; legacy types have none', async () => {
    const n = await import('../domain/numbering.js');
    const table: Array<[string, string | null]> = [
      ...INDENT_TYPES,
      // GRN_TYPE lookups (8) + migration 100's TD type.
      ['CAPITAL GOODS RECEIPT NOTE', 'CG'], ['CHEMICAL GOODS RECEIPT NOTE', 'CM'],
      ['OTHER MATERIALS GOODS RECEIPT NOTE', 'OM'], ['PACKING MATERIALS GOODS RECEIPT NOTE', 'PM'],
      ['RAW MATERIAL GOODS RECEIPT NOTE', 'RM'], ['SEMI FINISHED MATERIAL GRN', 'SM'],
      ['STORES & SPARES GOODS RECEIPT NOTE', 'SS'], ['TRADING MATERIAL  GOODS RECEIPT NOTE', 'TM'],
      ['TOOLS & DIES GOODS RECEIPT NOTE', 'TD'],
      // Owner's table.
      ['Capital Material Purchase Indent', 'CG'], ['Stores & Spares', 'SS'], ['Trading Material', 'TM'],
      ['Chemical Material', 'CM'], ['Packing Material', 'PM'], ['Raw Material', 'RM'], ['Other Material', 'OM'],
      ['Semi Finished Material', 'SM'], ['Semi-Finished Material', 'SM'], ['Tools & Dies', 'TD'], ['tools and dies', 'TD'],
      ['Tool', 'TD'], ['Dies', 'TD'], ['STORE', 'SS'], ['Spare Parts', 'SS'], ['Maintenance', 'SS'], ['Packaging', 'PM'],
      // Codes.
      ['CG', 'CG'], ['ss', 'SS'], ['TM', 'TM'], ['CM', 'CM'], ['PM', 'PM'], ['RM', 'RM'], ['OM', 'OM'], ['SM', 'SM'], ['TD', 'TD'],
      ['CAPITAL_GOODS_RECEIPT_NOTE', 'CG'], ['TOOLS_DIES_GOODS_RECEIPT_NOTE', 'TD'],
      // Never guessed.
      ['Consumable', null], ['Non Consumable', null], ['New Requirement', null], ['Standard', null], ['', null],
      ['Diesel Generator Spares', 'SS'], ['DIESEL', null], ['Studies', null],
    ];
    const wrong = table
      .map(([text, want]) => [text, want, n.tryCategoryTokenFromText(text)] as const)
      .filter(([, want, got]) => want !== got);
    expect(wrong).toEqual([]);
  });

  it('reads a document number\'s series; a legacy ZI/AI/ number has none', async () => {
    const n = await import('../domain/numbering.js');
    expect(n.seriesOfDocumentNo('ZI/RM/0156')).toBe('RM');
    expect(n.seriesOfDocumentNo('Z/RM/00318')).toBe('RM');
    expect(n.seriesOfDocumentNo('ZG/TD/0001')).toBe('TD');
    expect(n.seriesOfDocumentNo('ZI/TM/0132')).toBe('TM');
    expect(n.seriesOfDocumentNo('ZI/AI/00012')).toBeNull();
    expect(n.seriesOfDocumentNo('Z/SR/00024')).toBeNull();
    expect(n.seriesOfDocumentNo(null)).toBeNull();
    expect(n.CATEGORY_PREFIXES.INDENT.TD).toBe('ZI/TD/');
    expect(n.CATEGORY_PREFIXES.PO.TD).toBe('Z/TD/');
    expect(n.CATEGORY_PREFIXES.GRN.TD).toBe('ZG/TD/');
  });

  it('migration 100 adds the active TOOLS & DIES GRN type', async () => {
    const rows = await query<Json>(
      "SELECT is_active FROM lookups WHERE category = 'GRN_TYPE' AND name = 'TOOLS & DIES GOODS RECEIPT NOTE' AND deleted_at IS NULL",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.is_active).toBe(true);
  });
});

describe('2. indent -> PO -> GRN in the Indent Type\'s series', () => {
  it.each(INDENT_TYPES.filter(([name]) => ['Tools & Dies Purchase Indent', 'Raw Material Purchase Indent',
    'Trading Material Purchase Indent', 'CAPITAL GOODS PURCHASE INDENT', 'Maintenance Spares Purchase Indent'].includes(name)))(
    '%s -> %s for indent, PO and GRN, the types inherited', async (typeName, series) => {
      const typeId = typeIds.get(typeName)!;
      const itemId = itemIds.get(typeName)!;
      const ind = await request(app).post(api('/indents')).set(auth(adminToken)).send({
        indentTypeId: typeId, departmentId: deptId, costCentreId: ccId, requiredByDate: '2027-01-31', submit: true,
        lines: [{ itemId, indentQty: 10 }],
      });
      expect(ind.status, JSON.stringify(ind.body)).toBe(201);
      expect(String(ind.body.data.indent_no)).toMatch(new RegExp(`^ZI/${series}/\\d{4}$`));
      const ap = await request(app).post(api(`/indents/${ind.body.data.id}/approve`)).set(auth(adminToken)).send({});
      expect(ap.status, JSON.stringify(ap.body)).toBe(200);
      const [line] = await query<Json>('SELECT id FROM purchase_indent_lines WHERE indent_id = $1', [ind.body.data.id]);

      // The client's Indent Type is ignored: a PO from indents takes theirs.
      const otherType = typeIds.get(series === 'CM' ? 'Raw Material Purchase Indent' : 'Chemical Material Purchase Indent');
      const po = await poFrom([{ itemId, indentLineId: Number(line!.id) }], { indentTypeId: otherType });
      expect(po.status, JSON.stringify(po.body)).toBe(201);
      expect(String(po.body.data.po_no)).toMatch(new RegExp(`^Z/${series}/\\d{5}$`));
      const [poh] = await query<Json>('SELECT indent_type_id FROM purchase_order_headers WHERE id = $1', [po.body.data.id]);
      expect(Number(poh!.indent_type_id)).toBe(typeId);

      const grn = await grnFor(await poLineIds(Number(po.body.data.id)));
      expect(grn.status, JSON.stringify(grn.body)).toBe(201);
      expect(String(grn.body.data.grn_no)).toMatch(new RegExp(`^ZG/${series}/\\d{4}$`));
      const [gh] = await query<Json>(
        `SELECT g.indent_type_id, t.name AS grn_type FROM grn_headers g LEFT JOIN lookups t ON t.id = g.grn_type_id WHERE g.id = $1`,
        [grn.body.data.id],
      );
      expect(Number(gh!.indent_type_id)).toBe(typeId);
      const n = await import('../domain/numbering.js');
      expect(n.tryCategoryTokenFromText(String(gh!.grn_type ?? ''))).toBe(series);
    },
  );

  it('a new series starts at 1 with the register width (ZI/TD/0001, Z/TD/00001, ZG/TD/0001) when none exists', async () => {
    const n = await import('../domain/numbering.js');
    const db = await import('../db/index.js');
    // Peek on a series no test uses: the register's width, from 1.
    const peek = await db.withTransaction(async (tx) => ({
      i: await n.peekPermanentDocumentNumber(tx, 'INDENT', 'ZI/XQ/'),
      p: await n.peekPermanentDocumentNumber(tx, 'PO', 'Z/XQ/'),
      g: await n.peekPermanentDocumentNumber(tx, 'GRN', 'ZG/XQ/'),
    }));
    expect(peek).toEqual({ i: 'ZI/XQ/0001', p: 'Z/XQ/00001', g: 'ZG/XQ/0001' });
  });
});

describe('3. a PO takes its indents\' NUMBER series', () => {
  it('PO from ZI/TM/ (legacy type Consumable, item column L Raw Material) is Z/TM/, never SS or RM', async () => {
    const itemId = itemIds.get('Raw Material Purchase Indent')!;
    const lineId = await sheetIndent(`ZI/TM/T${uid()}`, typeIds.get('Consumable')!, itemId);
    const po = await poFrom([{ itemId, indentLineId: lineId }]);
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect(String(po.body.data.po_no)).toMatch(/^Z\/TM\/\d{5}$/);
  });

  it('two indents of one series with different legacy types share a PO', async () => {
    const itemId = itemIds.get('Raw Material Purchase Indent')!;
    const a = await sheetIndent(`ZI/RM/A${uid()}`, typeIds.get('Consumable')!, itemId);
    const b = await sheetIndent(`ZI/RM/B${uid()}`, typeIds.get('Non Consumable')!, itemId);
    const po = await poFrom([{ itemId, indentLineId: a }, { itemId, indentLineId: b }]);
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect(String(po.body.data.po_no)).toMatch(/^Z\/RM\/\d{5}$/);
  });

  it('indents of two series are refused (PO_MIXED_INDENT_TYPES), nothing saved', async () => {
    const rm = itemIds.get('Raw Material Purchase Indent')!;
    const cm = itemIds.get('Chemical Material Purchase Indent')!;
    const a = await sheetIndent(`ZI/RM/M${uid()}`, typeIds.get('Raw Material Purchase Indent')!, rm);
    const b = await sheetIndent(`ZI/CM/M${uid()}`, typeIds.get('Raw Material Purchase Indent')!, cm);
    const [{ n: before }] = await query<Json>('SELECT count(*)::int AS n FROM purchase_order_headers') as [Json];
    const po = await poFrom([{ itemId: rm, indentLineId: a }, { itemId: cm, indentLineId: b }]);
    expect(po.status, JSON.stringify(po.body)).toBe(422);
    expect(JSON.stringify(po.body)).toContain('PO_MIXED_INDENT_TYPES');
    const [{ n: after }] = await query<Json>('SELECT count(*)::int AS n FROM purchase_order_headers') as [Json];
    expect(after).toBe(before);
  });

  it('a legacy ZI/AI/ indent uses its Indent Type, then its item\'s column L', async () => {
    const pm = itemIds.get('Packing Material Purchase Indent')!;
    const byType = await sheetIndent(`ZI/AI/P${uid()}`, typeIds.get('Packing Material Purchase Indent')!, pm);
    const po1 = await poFrom([{ itemId: pm, indentLineId: byType }]);
    expect(po1.status, JSON.stringify(po1.body)).toBe(201);
    expect(String(po1.body.data.po_no)).toMatch(/^Z\/PM\/\d{5}$/);

    const cm = itemIds.get('Chemical Material Purchase Indent')!;
    const byItem = await sheetIndent(`ZI/AI/C${uid()}`, typeIds.get('Non Consumable')!, cm);
    const po2 = await poFrom([{ itemId: cm, indentLineId: byItem }]);
    expect(po2.status, JSON.stringify(po2.body)).toBe(201);
    expect(String(po2.body.data.po_no)).toMatch(/^Z\/CM\/\d{5}$/);
  });

  it('a Direct PO is numbered in its chosen Indent Type\'s series', async () => {
    const itemId = itemIds.get('Tools & Dies Purchase Indent')!;
    const [prev] = await query<Json>("SELECT value FROM app_settings WHERE key = 'purchasing.indent_required'");
    await query(
      `INSERT INTO app_settings (key, value) VALUES ('purchasing.indent_required', '"NOT_REQUIRED"'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    );
    const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
      supplierId, deliveryDate: '2027-02-28', issue: true, indentTypeId: typeIds.get('Tools & Dies Purchase Indent'),
      lines: [{ itemId, poQty: 2, rate: 50, sources: [] }],
    });
    if (prev) await query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'purchasing.indent_required'", [JSON.stringify(prev.value)]);
    else await query("DELETE FROM app_settings WHERE key = 'purchasing.indent_required'");
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect(String(po.body.data.po_no)).toMatch(/^Z\/TD\/\d{5}$/);
  });
});

describe('4. a GRN takes its POs\' NUMBER series', () => {
  async function sheetPo(poNo: string, itemId: number): Promise<number> {
    const [ph] = await query<Json>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status)
       VALUES ($1, '2026-11-02', $2, 'DIRECT', 'OPEN') RETURNING id`,
      [poNo, supplierId],
    );
    const [pl] = await query<Json>(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate, uom_id)
       SELECT $1, 1, i.id, i.item_code, i.item_description, 10, 10, $3 FROM items i WHERE i.id = $2 RETURNING id`,
      [Number(ph!.id), itemId, uomId],
    );
    return Number(pl!.id);
  }

  it('GRN against a sheet PO Z/RM/ without a type (item column L Chemical) is ZG/RM/ with the RAW MATERIAL GRN type', async () => {
    const line = await sheetPo(`Z/RM/R${uid()}`, itemIds.get('Chemical Material Purchase Indent')!);
    const grn = await grnFor([line]);
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    expect(String(grn.body.data.grn_no)).toMatch(/^ZG\/RM\/\d{4}$/);
    const [gh] = await query<Json>('SELECT t.name FROM grn_headers g JOIN lookups t ON t.id = g.grn_type_id WHERE g.id = $1', [grn.body.data.id]);
    expect(gh!.name).toBe('RAW MATERIAL GOODS RECEIPT NOTE');
  });

  it('POs of two series on one GRN are refused (GRN_MIXED_INDENT_TYPES)', async () => {
    const rm = await sheetPo(`Z/RM/X${uid()}`, itemIds.get('Raw Material Purchase Indent')!);
    const pm = await sheetPo(`Z/PM/X${uid()}`, itemIds.get('Packing Material Purchase Indent')!);
    const grn = await grnFor([rm, pm]);
    expect(grn.status, JSON.stringify(grn.body)).toBe(422);
    expect(JSON.stringify(grn.body)).toContain('GRN_MIXED_INDENT_TYPES');
  });
});

describe('5. auto-indent conversion and concurrency', () => {
  it('an auto indent converts into the item\'s column-L series (Trading -> ZI/TM/)', async () => {
    const itemId = itemIds.get('Trading Material Purchase Indent')!;
    await query('UPDATE items SET department_id = $2, cost_centre_id = $3 WHERE id = $1', [itemId, deptId, ccId]);
    const [ai] = await query<Json>(
      `INSERT INTO auto_indents (item_id, item_code, item_name, eligible_stock, min_stock, reorder_level, suggested_qty,
                                 department_id, cost_centre_id, status)
       SELECT i.id, i.item_code, i.item_description, 0, 5, 5, 10, $2, $3, 'APPROVED' FROM items i WHERE i.id = $1 RETURNING id`,
      [itemId, deptId, ccId],
    );
    const r = await request(app).post(api(`/inventory/auto-indents/${ai!.id}/convert`)).set(auth(adminToken)).send({});
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const [ih] = await query<Json>(
      'SELECT h.indent_no FROM auto_indents a JOIN purchase_indent_headers h ON h.id = a.indent_id WHERE a.id = $1', [ai!.id],
    );
    expect(String(ih!.indent_no)).toMatch(/^ZI\/TM\/\d{4}$/);
  });

  it('issues no duplicate number when indents of one series are created at once', async () => {
    const typeName = 'Tools & Dies Purchase Indent';
    const results = await Promise.all(Array.from({ length: 6 }, () => request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentTypeId: typeIds.get(typeName), departmentId: deptId, costCentreId: ccId, requiredByDate: '2027-01-31', submit: false,
      lines: [{ itemId: itemIds.get(typeName), indentQty: 1 }],
    })));
    for (const r of results) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const nos = results.map((r) => String(r.body.data.indent_no));
    expect(new Set(nos).size).toBe(nos.length);
    for (const no of nos) expect(no).toMatch(/^ZI\/TD\/\d{4}$/);
    const dup = await query<Json>(
      "SELECT indent_no FROM purchase_indent_headers WHERE indent_no LIKE 'ZI/TD/%' GROUP BY indent_no HAVING count(*) > 1",
    );
    expect(dup).toEqual([]);
  });
});

// Review findings (3-Dec): a numbered document's type may not move to another series, the due
// report's expected GRN type follows the PO number, and eligible lines carry the item's column L.
describe('6. a number fixes the series on edit; reports and pickers agree with it', () => {
  const indentBody = (typeName: string, extra: Json = {}) => ({
    indentTypeId: typeIds.get(typeName), departmentId: deptId, costCentreId: ccId, requiredByDate: '2027-01-31', submit: false,
    lines: [{ itemId: itemIds.get(typeName), indentQty: 3 }], ...extra,
  });

  it('an indent\'s type cannot change to another series (INDENT_TYPE_SERIES_CHANGE); within its series it can', async () => {
    const ind = await request(app).post(api('/indents')).set(auth(adminToken)).send(indentBody('Raw Material Purchase Indent'));
    expect(ind.status, JSON.stringify(ind.body)).toBe(201);
    expect(String(ind.body.data.indent_no)).toMatch(/^ZI\/RM\/\d{4}$/);
    const put = await request(app).put(api(`/indents/${ind.body.data.id}`)).set(auth(adminToken))
      .send(indentBody('Trading Material Purchase Indent'));
    expect(put.status, JSON.stringify(put.body)).toBe(422);
    expect(JSON.stringify(put.body)).toContain('INDENT_TYPE_SERIES_CHANGE');
    const [h] = await query<Json>('SELECT indent_no, indent_type_id FROM purchase_indent_headers WHERE id = $1', [ind.body.data.id]);
    expect(Number(h!.indent_type_id)).toBe(typeIds.get('Raw Material Purchase Indent'));

    // General Item and Maintenance Spares are both SS: the change is allowed and the number stays.
    const ss = await request(app).post(api('/indents')).set(auth(adminToken)).send(indentBody('General Item Purchase Indent'));
    expect(ss.status, JSON.stringify(ss.body)).toBe(201);
    const ok = await request(app).put(api(`/indents/${ss.body.data.id}`)).set(auth(adminToken))
      .send(indentBody('Maintenance Spares Purchase Indent'));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const [h2] = await query<Json>('SELECT indent_no, indent_type_id FROM purchase_indent_headers WHERE id = $1', [ss.body.data.id]);
    expect(h2!.indent_no).toBe(ss.body.data.indent_no);
    expect(Number(h2!.indent_type_id)).toBe(typeIds.get('Maintenance Spares Purchase Indent'));
  });

  it('a Direct GRN\'s GRN Type cannot change to another series (GRN_TYPE_SERIES_CHANGE)', async () => {
    const [cm] = await query<Json>("SELECT id FROM lookups WHERE category = 'GRN_TYPE' AND name = 'CHEMICAL GOODS RECEIPT NOTE'");
    const [rm] = await query<Json>("SELECT id FROM lookups WHERE category = 'GRN_TYPE' AND name = 'RAW MATERIAL GOODS RECEIPT NOTE'");
    const body = (grnTypeId: number) => ({
      mode: 'DIRECT', supplierId, grnTypeId, invoiceNo: `INV-D-${uid()}`, invoiceDate: '2026-12-01', post: false,
      lines: [{ itemId: itemIds.get('Chemical Material Purchase Indent'), grnQty: '1', rate: '10', packageCount: '1' }],
    });
    const grn = await request(app).post(api('/grn')).set(auth(adminToken)).send(body(Number(cm!.id)));
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    expect(String(grn.body.data.grn_no)).toMatch(/^ZG\/CM\/\d{4}$/);
    const put = await request(app).put(api(`/grn/${grn.body.data.id}`)).set(auth(adminToken)).send(body(Number(rm!.id)));
    expect(put.status, JSON.stringify(put.body)).toBe(422);
    expect(JSON.stringify(put.body)).toContain('GRN_TYPE_SERIES_CHANGE');
    const [gh] = await query<Json>('SELECT grn_type_id FROM grn_headers WHERE id = $1', [grn.body.data.id]);
    expect(Number(gh!.grn_type_id)).toBe(Number(cm!.id));
  });

  it('the GRN due report expects the GRN type of the PO number\'s series, not of its legacy type', async () => {
    const poNo = `Z/TM/D${uid()}`;
    const [ph] = await query<Json>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status, indent_type_id)
       VALUES ($1, '2026-11-02', $2, 'DIRECT', 'OPEN', $3) RETURNING id`,
      [poNo, supplierId, typeIds.get('Consumable')],
    );
    await query(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate, uom_id)
       SELECT $1, 1, i.id, i.item_code, i.item_description, 10, 10, $3 FROM items i WHERE i.id = $2`,
      [Number(ph!.id), itemIds.get('Trading Material Purchase Indent'), uomId],
    );
    const [tm] = await query<Json>("SELECT id FROM lookups WHERE category = 'GRN_TYPE' AND name = 'TRADING MATERIAL  GOODS RECEIPT NOTE'");
    const r = await request(app).get(api('/grn/due')).query({ poNo }).set(auth(adminToken));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.map((x: Json) => x.grn_type_name)).toEqual(['TRADING MATERIAL  GOODS RECEIPT NOTE']);
    const f = await request(app).get(api('/grn/due')).query({ poNo, grnTypeId: String(tm!.id) }).set(auth(adminToken));
    expect(f.body.data.map((x: Json) => x.po_no)).toEqual([poNo]);
  });

  it('eligible lines carry the item\'s column-L type, the last fallback of a ZI/AI/ line\'s series', async () => {
    const itemId = itemIds.get('Chemical Material Purchase Indent')!;
    const indentNo = `ZI/AI/E${uid()}`;
    await sheetIndent(indentNo, typeIds.get('Non Consumable')!, itemId);
    const r = await request(app).get(api('/indents/eligible-lines')).query({ search: indentNo, pageSize: 10 }).set(auth(adminToken));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const row = (r.body.data as Json[]).find((x) => x.indent_no === indentNo);
    expect(row?.item_indent_type_name).toBe('Chemical Material Purchase Indent');
  });
});
