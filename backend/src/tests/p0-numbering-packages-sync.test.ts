/**
 * Focused P0 regression tests:
 *  1. Document numbering prefixes across all 8 Item Types (including column U `item_type_id`
 *     and fallback when header type is legacy/non-category) + duplicate prevention.
 *  2. GRN `packageCount` accepting both numeric (`10`, `25`) and text (`10 BOXES`,
 *     `5 BUNDLES`, `2 PALLETS`, `AS PER PACKING`) while rejecting negative numbers.
 *  3. Google Sheets sync updating sheet-owned Indent/PO quantities (ZI/RM/0265: 565.7 -> 500),
 *     preserving repeated item lines independently, and keeping ERP-created docs locked.
 *  4. `/indents/pending-lines?view=PENDING_PO` shared by Purchase Indent and PO (`po.create`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';
import { hashPassword } from '../auth/tokens.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>;

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let withTransaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
let adminToken = '';
let uomId = 0;
let supplierId = 0;
let deptId = 0;
let ccId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const uid = () => crypto.randomBytes(3).toString('hex').toUpperCase();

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
  withTransaction = db.withTransaction;
  app = await createApp();

  const lr = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = lr.body.data.accessToken as string;

  const [u] = await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1");
  uomId = Number(u.id);
  const [d] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', $1, $2, true) RETURNING id", [`P0_DEPT_${uid()}`, `P0 Dept ${uid()}`]);
  deptId = Number(d.id);
  const [cc] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('COST_CENTRE', $1, $2, true) RETURNING id", [`P0_CC_${uid()}`, `P0 CC ${uid()}`]);
  ccId = Number(cc.id);
  const [s] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z5') RETURNING id`,
    [`P0SUP_${uid()}`, `P0 Verified Supplier ${uid()}`],
  );
  supplierId = Number(s.id);
});

afterAll(async () => {
  if (closeDb) await closeDb();
});

describe('1. Document numbering across all 8 Item Types + Column U + duplicate backstop', () => {
  const cases: Array<{ label: string; token: string; indent: string; po: string; grn: string }> = [
    { label: 'Packing Material', token: 'PM', indent: 'ZI/PM/', po: 'Z/PM/', grn: 'ZG/PM/' },
    { label: 'Maintenance Spares', token: 'SS', indent: 'ZI/SS/', po: 'Z/SS/', grn: 'ZG/SS/' },
    { label: 'Chemical Material', token: 'CM', indent: 'ZI/CM/', po: 'Z/CM/', grn: 'ZG/CM/' },
    { label: 'Tools & Dies', token: 'TD', indent: 'ZI/TD/', po: 'Z/TD/', grn: 'ZG/TD/' },
    { label: 'General Items', token: 'SS', indent: 'ZI/SS/', po: 'Z/SS/', grn: 'ZG/SS/' },
    { label: 'General Item', token: 'SS', indent: 'ZI/SS/', po: 'Z/SS/', grn: 'ZG/SS/' },
    { label: 'Electrical Material', token: 'SS', indent: 'ZI/SS/', po: 'Z/SS/', grn: 'ZG/SS/' },
    { label: 'Raw Material', token: 'RM', indent: 'ZI/RM/', po: 'Z/RM/', grn: 'ZG/RM/' },
    { label: 'Trading Material', token: 'TM', indent: 'ZI/TM/', po: 'Z/TM/', grn: 'ZG/TM/' },
    // p7 (directive 2-Dec-2026): owner's table + lead decisions (Tools & Dies TD, General/Electrical SS, Trading TM).
    { label: 'Semi Finished Material', token: 'SM', indent: 'ZI/SM/', po: 'Z/SM/', grn: 'ZG/SM/' },
  ];

  it('maps every Item Type / column U label to exact Indent (ZI/), PO (Z/), GRN (ZG/) tokens', async () => {
    const numbering = await import('../domain/numbering.js');
    for (const c of cases) {
      expect(numbering.tryCategoryTokenFromText(c.label)).toBe(c.token);
      expect(numbering.CATEGORY_PREFIXES.INDENT[c.token as keyof typeof numbering.CATEGORY_PREFIXES.INDENT]).toBe(c.indent);
      expect(numbering.CATEGORY_PREFIXES.PO[c.token as keyof typeof numbering.CATEGORY_PREFIXES.PO]).toBe(c.po);
      expect(numbering.CATEGORY_PREFIXES.GRN[c.token as keyof typeof numbering.CATEGORY_PREFIXES.GRN]).toBe(c.grn);
    }
    expect(numbering.tryCategoryTokenFromText('Non Consumable')).toBeNull();
    expect(numbering.tryCategoryTokenFromText('Consumable')).toBeNull();
  });

  it('p7: indent of Tools & Dies -> ZI/TD/; a legacy indent NUMBER (ZI/TM/, type Non Consumable) decides its PO (Z/TM/) and GRN (ZG/TM/) series', async () => {
    const tag = uid();
    const upsertLookup = async (category: string, code: string, name: string) => {
      const existing = await query<Json>('SELECT id FROM lookups WHERE category = $1 AND lower(name) = lower($2) LIMIT 1', [category, name]);
      if (existing.length > 0) return Number(existing[0]!.id);
      const [row] = await query<Json>(
        'INSERT INTO lookups (category, code, name, is_active) VALUES ($1, $2, $3, true) RETURNING id',
        [category, code, name],
      );
      return Number(row.id);
    };
    const legacyIndentTypeId = await upsertLookup('INDENT_TYPE', `NON_CONS_${tag}`, `Non Consumable ${tag}`);
    const colUItemTypeId = await upsertLookup('ITEM_TYPE', `TOOLS_DIES_${tag}`, 'Tools & Dies');
    const sheetIndentTypeId = await upsertLookup('INDENT_TYPE', `TOOLS_DIES_PURCHASE_INDENT_${tag}`, `Tools & Dies Purchase Indent ${tag}`);
    const [item] = await query<Json>(
      `INSERT INTO items (item_code, item_description, item_type_id, indent_type_id, indent_type_source, uom_id, is_active, qc_required)
       VALUES ($1, 'Die Tool 001', $2, $3, 'SHEET', $4, true, false) RETURNING id`,
      [`TD-${tag}`, colUItemTypeId, sheetIndentTypeId, uomId],
    );

    // 1. ERP Indent with Tools & Dies -> ZI/TD/ (directive 2-Dec-2026: TD series)
    const indRes = await request(app).post(api('/indents')).set(auth(adminToken)).send({
      indentTypeId: sheetIndentTypeId, departmentId: deptId, costCentreId: ccId, requiredByDate: '2027-01-31', submit: true,
      lines: [{ itemId: Number(item.id), indentQty: 10 }],
    });
    expect(indRes.status, JSON.stringify(indRes.body)).toBe(201);
    expect(String(indRes.body.data.indent_no)).toMatch(/^ZI\/TD\//);

    // 2. Legacy sheet indent ZI/TM/.. with a 'Non Consumable' header and column L = Tools & Dies: the indent NUMBER is
    //    authoritative -> PO Z/TM/ -> GRN ZG/TM/ (column U / column L never override a source number's series).
    const [legInd] = await query<Json>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, indent_type_id, status)
       VALUES ($1, '2026-03-01', $2, 'APPROVED') RETURNING id`,
      [`ZI/TM/${tag}`, legacyIndentTypeId],
    );
    const [legLine] = await query<Json>(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
       VALUES ($1, 1, $2, $3, 'Die Tool 001', 5, $4) RETURNING id`,
      [Number(legInd.id), Number(item.id), `TD-${tag}`, uomId],
    );

    const poRes = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
      supplierId, deliveryDate: '2027-02-28', issue: true,
      lines: [{ itemId: Number(item.id), poQty: 5, rate: 100, sources: [{ indentLineId: Number(legLine.id), consumedQty: 5 }] }],
    });
    expect(poRes.status, JSON.stringify(poRes.body)).toBe(201);
    expect(String(poRes.body.data.po_no)).toMatch(/^Z\/TM\//);

    const poDetail = await request(app).get(api(`/purchase-orders/${poRes.body.data.id}`)).set(auth(adminToken));
    const poLineId = Number(poDetail.body.data.lines[0].po_line_id ?? poDetail.body.data.lines[0].id);

    const grnRes = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'PO', invoiceNo: `INV-${uid()}`, invoiceDate: '2026-12-01', post: true,
      lines: [{ poLineId, grnQty: 5, packageCount: '10 BOXES' }],
    });
    expect(grnRes.status, JSON.stringify(grnRes.body)).toBe(201);
    expect(String(grnRes.body.data.grn_no)).toMatch(/^ZG\/TM\//);
  });

  it('skips any pre-existing colliding document number instead of generating duplicates', async () => {
    const numbering = await import('../domain/numbering.js');
    const peek = await withTransaction((tx) => numbering.peekPermanentDocumentNumber(tx, 'GRN', 'ZG/CG/'));
    await query(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status) VALUES ($1, '2026-12-01', $2, 'DRAFT')`,
      [peek, supplierId],
    );
    const issued = await withTransaction((tx) => numbering.nextPermanentDocumentNumber(tx, 'GRN', 'ZG/CG/'));
    expect(issued).not.toBe(peek);
    expect(issued).toMatch(/^ZG\/CG\//);
  });
});

describe('2. No. of Packages text + numeric support', () => {
  it('accepts numeric (10, 25) and text (10 BOXES, 5 BUNDLES, AS PER PACKING) and rejects negative numbers', async () => {
    const tag = uid();
    const exGen = await query<Json>("SELECT id FROM lookups WHERE category = 'ITEM_TYPE' AND lower(name) = 'general items' LIMIT 1");
    const colUItemTypeId = exGen.length > 0 ? Number(exGen[0]!.id) : Number((await query<Json>(
      "INSERT INTO lookups (category, code, name, is_active) VALUES ('ITEM_TYPE', $1, 'General Items', true) RETURNING id",
      [`GEN_PKG_${tag}`],
    ))[0]!.id);
    const [it] = await query<Json>(
      `INSERT INTO items (item_code, item_description, item_type_id, uom_id, is_active, qc_required)
       VALUES ($1, 'Package Test Item', $2, $3, true, false) RETURNING id`,
      [`PKG-${tag}`, colUItemTypeId, uomId],
    );

    const createGrn = async (pkg: unknown) => request(app).post(api('/grn')).set(auth(adminToken)).send({
      mode: 'DIRECT', supplierId, invoiceNo: `PKG-${uid()}`, invoiceDate: '2026-12-01', post: false,
      lines: [{ itemId: Number(it.id), grnQty: 5, rate: 10, packageCount: pkg }],
    });

    const bad = await createGrn('-5');
    expect(bad.status).toBe(422);

    for (const pkg of [10, '25', '10 BOXES', '5 BUNDLES', '2 PALLETS', 'AS PER PACKING']) {
      const r = await createGrn(pkg);
      expect(r.status, `pkg=${String(pkg)} -> ${JSON.stringify(r.body)}`).toBe(201);
      // p7: column U (Item Type) is not the Indent Type and is never read; no column L -> SS.
      expect(String(r.body.data.grn_no)).toMatch(/^ZG\/SS\//);
      const det = await request(app).get(api(`/grn/${r.body.data.id}`)).set(auth(adminToken));
      expect(det.body.data.lines[0].package_count).toBe(String(pkg));
    }
  });
});

describe('3. Google Sheets sync for updated indent/PO quantities + repeated line preservation', () => {
  it('updates sheet-owned indent qty (ZI/RM/0265: 565.7 -> 500), preserves repeated lines, and protects ERP docs', async () => {
    const tag = uid();
    const itemCode = `FRDCUETP21-${tag}`;
    const ind0265No = `ZI/RM/0265-${tag}`;
    const ind0005No = `ZI/RM/0005-${tag}`;
    const poNo = `Z/RM/00305-${tag}`;
    const [rawItem] = await query<Json>(
      `INSERT INTO items (item_code, item_description, uom_id, is_active)
       VALUES ($1, 'Copper Finish Rod Test', $2, true) RETURNING id`,
      [itemCode, uomId],
    );
    const [ih] = await query<Json>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, approved_at)
       VALUES ($1, '2026-03-12', 'APPROVED', now()) RETURNING id`,
      [ind0265No],
    );
    const [il] = await query<Json>(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
       VALUES ($1, 1, $2, $3, 'Copper Finish Rod Test', 565.7, $4) RETURNING id`,
      [Number(ih.id), Number(rawItem.id), itemCode, uomId],
    );
    const [poh] = await query<Json>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status)
       VALUES ($1, '2026-03-13', $2, 'INDENT', 'COMPLETED') RETURNING id`,
      [poNo, supplierId],
    );
    const [pol] = await query<Json>(
      `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate)
       VALUES ($1, 1, $2, $3, 'Copper Finish Rod Test', 500, $4, 1260) RETURNING id`,
      [Number(poh.id), Number(rawItem.id), itemCode, uomId],
    );
    await query(
      `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 500)`,
      [Number(pol.id), Number(il.id), Number(ih.id)],
    );

    // Repeated item lines indent: 150 + 300 -> 150 + 250
    const [repIh] = await query<Json>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, approved_at)
       VALUES ($1, '2026-03-12', 'APPROVED', now()) RETURNING id`,
      [ind0005No],
    );
    const [rep1] = await query<Json>(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
       VALUES ($1, 1, $2, $3, 'Copper Finish Rod Test', 150, $4) RETURNING id`,
      [Number(repIh.id), Number(rawItem.id), itemCode, uomId],
    );
    const [rep2] = await query<Json>(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
       VALUES ($1, 2, $2, $3, 'Copper Finish Rod Test', 300, $4) RETURNING id`,
      [Number(repIh.id), Number(rawItem.id), itemCode, uomId],
    );

    const { runSync } = await import('../modules/google-sync/engine.js');
    const piGrid = [
      ['Indent No', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Requested By'],
      [ind0265No, itemCode, 'Copper Finish Rod Test', '500', 'KG', 'Bhumeshwar Mulchand Dhekwar'],
      [ind0005No, itemCode, 'Copper Finish Rod Test', '150', 'KG', ''],
      [ind0005No, itemCode, 'Copper Finish Rod Test', '250', 'KG', ''],
    ];
    const res = await runSync({
      trigger: 'MANUAL',
      sheets: ['Purchase Indent'],
      reader: async (s) => (s === 'Purchase Indent' ? piGrid : []),
    });
    expect(res.sheets[0]!.conflicts).toBe(0);

    const [bal0265] = await query<Json>('SELECT * FROM v_indent_line_balance WHERE indent_line_id = $1', [Number(il.id)]);
    expect(Number(bal0265.indent_qty)).toBe(500);
    expect(Number(bal0265.ordered_qty)).toBe(500);
    expect(Number(bal0265.pending_qty)).toBe(0);
    expect(Number(bal0265.pending_po_qty)).toBe(0);
    expect(bal0265.order_status).toBe('FULLY_ORDERED');
    expect(bal0265.is_eligible_for_po).toBe(false);

    // Repeated lines stayed 2 separate lines (150 preserved, 300 -> 250)
    const [b1] = await query<Json>('SELECT indent_qty FROM purchase_indent_lines WHERE id = $1', [Number(rep1.id)]);
    const [b2] = await query<Json>('SELECT indent_qty FROM purchase_indent_lines WHERE id = $1', [Number(rep2.id)]);
    expect(Number(b1.indent_qty)).toBe(150);
    expect(Number(b2.indent_qty)).toBe(250);

    // Buyer with only po.create can query PENDING_PO view and ind0265No is gone while ind0005No shows
    const hash = await hashPassword('Password@123');
    const empId = `POONLY_${tag}`;
    const [bu] = await query<Json>(
      `INSERT INTO users (employee_id, employee_name, password_hash, is_active) VALUES ($1, 'PO Buyer', $2, true) RETURNING id`,
      [empId, hash],
    );
    const [poRole] = await query<Json>(
      `INSERT INTO roles (code, name, description, is_system, is_active) VALUES ($1, $2, 'PO', false, true) RETURNING id`,
      [`PO_ONLY_${tag}`, `PO Create Only ${tag}`],
    );
    await query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT $1, id FROM permissions WHERE code = 'po.create'`,
      [Number(poRole.id)],
    );
    await query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [Number(bu.id), Number(poRole.id)]);
    const bLogin = await request(app).post(api('/auth/login')).send({ employeeId: empId, password: 'Password@123' });
    const poRes = await request(app).get(api('/indents/pending-lines?view=PENDING_PO&indentNo=ZI/RM/'))
      .set(auth(bLogin.body.data.accessToken));
    expect(poRes.status).toBe(200);
    const nos = (poRes.body.data as Json[]).map((r) => r.indent_no);
    expect(nos).not.toContain(ind0265No);
    expect(nos).toContain(ind0005No);
  });
});
