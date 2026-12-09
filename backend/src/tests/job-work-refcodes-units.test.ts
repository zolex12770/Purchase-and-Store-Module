/**
 * Job Work package p3-jw (migration 066): reference codes, base units + conversion factors,
 * Annexure-II / supplier linking, close / reopen, the reference-code exporter.
 *
 *   1. Units: KG->Qty, Qty->KG, same unit, partial and multiple receipts, missing / invalid
 *      factor (the owner's example: 100 Qty out at 2 KG per Qty = 200 KG; 50 KG in leaves
 *      150 KG = 75 Qty); a sheet receipt in another unit is never subtracted without a factor.
 *   2. Reference codes: reused when valid and unique across Job Work, minted otherwise (check
 *      digit), backfill dry run first + hash + confirmation, never altered or re-used.
 *   3. Lookup: invalid, mistyped, unknown, duplicate, other module / job worker, cancelled and
 *      fully received codes are refused with their reason.
 *   4. Supplier linking (exact verified names only), Annexure-II missing fields + link,
 *      DC Type, Requested By user id, close / reopen / cancel, the exporter (mock client).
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
const ids: Record<string, number> = {};
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const FY_DATE = '2026-11-20';

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

async function signInAndRotate(employeeId: string, initial: string, next: string): Promise<string> {
  let token = await signIn(employeeId, [initial, next]);
  const me = await request(app).get('/api/v1/auth/me').set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(token)).send({ currentPassword: initial, newPassword: next });
    token = await signIn(employeeId, [next]);
  }
  return token;
}

const post = (path: string, body: unknown) => request(app).post(`/api/v1/job-work${path}`).set(auth(adminToken)).send(body as object);
const get = (path: string) => request(app).get(`/api/v1/job-work${path}`).set(auth(adminToken));
const errOf = (res: request.Response) => (res.body.error ?? res.body) as { message?: string; details?: Record<string, unknown> };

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
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');

  // Units of the master (codes as the live master has them).
  const uom = async (code: string, name: string) => {
    const found = await query<{ id: number }>("SELECT id FROM lookups WHERE category = 'UOM' AND upper(code) = $1", [code]);
    if (found[0]) return Number(found[0].id);
    return Number((await query<{ id: number }>("INSERT INTO lookups (category, code, name) VALUES ('UOM', $1, $2) RETURNING id", [code, name]))[0].id);
  };
  ids.kg = await uom('KG', 'Kilogram');
  ids.pcs = await uom('PCS', 'Pieces');
  ids.nos = await uom('NOS', 'Numbers');
  for (const [key, supplierName] of [['full', 'KEN PLAST MOULD'], ['bare', 'HYLITE ELECTROPLATERS PVT LTD'], ['other', 'RAJ INDUSTRIES']] as const) {
    const res = await request(app).post('/api/v1/suppliers').set(auth(adminToken)).send({ supplierName, city: 'Rajkot', state: 'Gujarat' });
    expect(res.status).toBe(201);
    ids[key] = res.body.data.id;
  }
  await query("UPDATE suppliers SET gst_no = '24ABCDE1234F1Z5', address = 'Plot 7, GIDC', state = 'GUJARAT' WHERE id = $1", [ids.full]);
  await query("UPDATE suppliers SET gst_no = '', address = '', state = 'GUJARAT' WHERE id = $1", [ids.bare]);
  await query("UPDATE suppliers SET gst_no = '24AAACR1234A1Z1', address = 'Shed 3', state = 'GUJARAT' WHERE id = $1", [ids.other]);
  const item = async (code: string, desc: string, uomId: number) => {
    const r = await request(app).post('/api/v1/items').set(auth(adminToken)).send({ itemCode: code, itemDescription: desc, uomId, standardRate: '1' });
    expect(r.status).toBe(201);
    return r.body.data.id as number;
  };
  ids.granule = await item('PLRM005', 'Zytel 7331J NC010 (B) Dupont Nylon-66', ids.kg); // base KG
  ids.sleeve = await item('JWSLPIKBLSPM', 'Sleev PIK Blank Small , Plastic Molding', ids.pcs); // base PCS (= NOS)
  ids.part = await item('JW-PART-01', 'Plated terminal', ids.nos); // base NOS
  ids.noFactor = await item('JW-PART-02', 'Terminal without factor', ids.nos);
  await query('UPDATE items SET live_stock_qty = 100 WHERE id = ANY($1::bigint[])', [[ids.part, ids.noFactor]]);

  // Sheet rows (source SHEET), shaped like the live registers: a moulding challan sent in Kg and
  // received as pieces of another item (the 15 live receipts that mixed Kg and Qty).
  ids.sheetConv = (await query<{ id: number }>(
    `INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, category, item_code, item_name, outward_qty, uom, status, custom_ref)
     VALUES ('JW-019/26-27', '2026-07-01', 'KEN PLAST MOULD', 'Plastic Job Work', 'PLRM005', 'Zytel 7331J', 125, 'Kg', 'Pending', 'JW-019/26-27PLRM005') RETURNING id`,
  ))[0].id;
  await query(
    `INSERT INTO jw_conversion_inward (outward_id, challan_no, received_sr_no, receipt_no, receipt_date, vendor_name, item_code, item_name, received_qty, uom)
     VALUES ($1, 'JW-019/26-27', 1, 'MGPI010001', '2026-07-20', 'KEN PLAST MOULD', 'JWSLPIKBLSPM', 'Sleev PIK Blank Small', 28000, 'Qty'),
            ($1, 'JW-019/26-27', 2, 'MGPI010002', '2026-07-25', 'KEN PLAST MOULD', 'PLRM005', 'Zytel 7331J', 5, 'Kg')`,
    [ids.sheetConv],
  );
  ids.sheetFms = (await query<{ id: number }>(
    `INSERT INTO jw_fms_outward (dc_no, unique_code, sr_no, entry_date, department, process_name, vendor_name, item_name, qty_nos, weight_kg)
     VALUES ('DC-273', 'DC-273-533', 533, '2026-11-01', 'Production', 'Plating', '  hylite  electroplaters pvt ltd ', 'ZFS25G', 24769, 322) RETURNING id`,
  ))[0].id;
  ids.sheetRgp = (await query<{ id: number }>(
    `INSERT INTO jw_gate_pass_outward (gate_pass_no, sr_no, unique_code, item_entry_date, item_description, issue_qty, uom, supplier_name, closure_status)
     VALUES ('RGO-277', 519, 'RGO-277-519', '2026-11-02', 'ITCHING PLATE', 2, 'Nos', 'NEXUS ENTERPRISE', 'Open') RETURNING id`,
  ))[0].id;
  // A code typed twice in different sheets: not unique across Job Work.
  ids.dupFms = (await query<{ id: number }>(
    `INSERT INTO jw_fms_outward (dc_no, unique_code, sr_no, entry_date, department, process_name, vendor_name, item_name, qty_nos)
     VALUES ('DC-900', 'X-1', 1, '2026-11-03', 'Production', 'Plating', 'NOBODY', 'Dup line', 10) RETURNING id`,
  ))[0].id;
  ids.dupRgp = (await query<{ id: number }>(
    `INSERT INTO jw_gate_pass_outward (gate_pass_no, sr_no, unique_code, item_entry_date, item_description, issue_qty, uom, supplier_name)
     VALUES ('RGO-900', 1, 'X-1', '2026-11-03', 'Dup tool', 1, 'Nos', 'NOBODY') RETURNING id`,
  ))[0].id;
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('units: pure conversion', () => {
  it('normalises spellings only and converts only through an item factor', async () => {
    const u = await import('../modules/job-work/units.js');
    expect(u.normUom('Kgs')).toBe('KG');
    expect(u.normUom('Qty')).toBe('NOS');
    expect(u.normUom('No.')).toBe('NOS');
    expect(u.normUom('PCS')).toBe('NOS');
    expect(u.normUom('Set')).toBe('SET');
    expect(u.normUom('31-12-99')).toBeNull();
    const units = { itemId: 1, itemCode: 'X', description: 'x', itemUom: 'NOS', baseUom: 'NOS', baseSource: 'ITEM_UOM' as const, factors: [{ id: 1, uom: 'KG', factor: 2, baseUom: 'NOS', remarks: null, updatedAt: null }], staleFactors: [] };
    // Owner's example: 100 Qty = 200 KG; 50 KG = 25 Qty; 150 KG = 75 Qty.
    expect(u.convertQty(units, 100, 'Qty', 'KG').qty).toBe(200);
    expect(u.convertQty(units, 50, 'KG', 'NOS').qty).toBe(25);
    expect(u.convertQty(units, 75, 'NOS', 'Kg').qty).toBe(150);
    expect(u.convertQty(units, 50, 'KG', 'NOS').fromPerTo).toBe(2);
    expect(u.convertQty(null, 7, 'Nos', 'PCS').qty).toBe(7);
    expect(() => u.convertQty(null, 7, 'KG', 'NOS')).toThrow(/not linked to an item/);
    expect(() => u.convertQty({ ...units, factors: [] }, 7, 'KG', 'NOS')).toThrow(/No conversion factor between KG and NOS/);
    expect(() => u.convertQty({ ...units, baseUom: null }, 7, 'KG', 'NOS')).toThrow(/no base unit/);
    expect(() => u.validFactor('0')).toThrow();
    expect(() => u.validFactor('-2')).toThrow();
    expect(() => u.validFactor('abc')).toThrow();
    expect(() => u.validFactor('2.1234567')).toThrow();
    expect(u.validFactor('0.0045')).toBe(0.0045);
  });
});

describe('units: factors maintained with validation and history', () => {
  it('refuses invalid factors, records every change and its history', async () => {
    const bad = await post('/units/factors', { item_id: ids.part, uom: 'KG', factor: '0', reason: 'weighing slip' });
    expect(bad.status).toBe(422);
    const sameUnit = await post('/units/factors', { item_id: ids.part, uom: 'Nos', factor: '2', reason: 'weighing slip' });
    expect(sameUnit.status).toBe(422);
    const notUnit = await post('/units/factors', { item_id: ids.part, uom: '12', factor: '2', reason: 'weighing slip' });
    expect(notUnit.status).toBe(422);
    const noReason = await post('/units/factors', { item_id: ids.part, uom: 'KG', factor: '2', reason: '' });
    expect(noReason.status).toBe(422);
    const wrong = await post('/units/factors', { item_id: ids.part, uom: 'KG', factor: '3', reason: 'first weighing' });
    expect(wrong.status).toBe(200);
    expect(wrong.body.data.action).toBe('CREATE');
    const fixed = await post('/units/factors', { item_id: ids.part, uom: 'Kgs', factor: '2', reason: 'reweighed 100 pcs = 200 kg' });
    expect(fixed.body.data.action).toBe('UPDATE');
    const it = await get(`/units/items/${ids.part}`);
    expect(it.body.data.baseUom).toBe('NOS');
    expect(it.body.data.factors).toEqual([expect.objectContaining({ uom: 'KG', factor: 2 })]);
    expect(it.body.data.history.map((h: { action: string }) => h.action)).toEqual(['UPDATE', 'CREATE']);
    expect(Number(it.body.data.history[0].old_factor)).toBe(3);
    const audit = await query("SELECT * FROM audit_logs WHERE entity = 'item_uom_conversions'");
    expect(audit.length).toBe(2);
    // The moulded sleeve weighs 0.0045 KG a piece (a test value, not a live factor).
    expect((await post('/units/factors', { item_id: ids.sleeve, uom: 'KG', factor: '0.0045', reason: 'test factor' })).status).toBe(200);
  });
});

describe('a sheet receipt in another unit is never subtracted without a factor', () => {
  it('counts the 28000 Qty receipt against 125 Kg only through the sleeve factor', async () => {
    // Before the factor existed the receipt was reported as unconverted: run the view without it.
    await query("UPDATE item_uom_conversions SET active = FALSE WHERE item_id = $1", [ids.sleeve]);
    const [before] = await query<Record<string, unknown>>('SELECT * FROM v_jw_conversion_balance WHERE id = $1', [ids.sheetConv]);
    expect(Number(before.unconverted_receipts)).toBe(1);
    expect(Number(before.total_received_qty)).toBe(5);
    expect(Number(before.pending_qty)).toBe(120);
    expect(before.computed_status).toBe('Partially Received');
    expect(String(before.unconverted_detail)).toMatch(/MGPI010001: 28000 Qty/);
    await query("UPDATE item_uom_conversions SET active = TRUE WHERE item_id = $1", [ids.sleeve]);
    const [after] = await query<Record<string, unknown>>('SELECT * FROM v_jw_conversion_balance WHERE id = $1', [ids.sheetConv]);
    expect(Number(after.unconverted_receipts)).toBe(0);
    // 28000 PCS x 0.0045 KG = 126 KG + 5 KG = 131 KG >= 125 KG: complete, loss 0.
    expect(Number(after.total_received_qty)).toBe(131);
    expect(after.computed_status).toBe('Completed');
    expect(Number(after.pending_qty)).toBe(0);
  });
});

describe('reference codes: backfill dry run first', () => {
  let hash = '';
  it('reuses valid unique identifiers, mints for duplicates, and changes nothing in the dry run', async () => {
    const dry = await post('/admin/ref-codes/backfill', { dryRun: true });
    expect(dry.status).toBe(200);
    hash = dry.body.data.selectionHash;
    const t = dry.body.data.totals;
    expect(t.lines).toBe(5);
    expect(t.reuse).toBe(3);
    expect(t.mint).toBe(2);
    expect(dry.body.data.mint.map((r: { recordId: number }) => r.recordId).sort()).toEqual([ids.dupFms, ids.dupRgp].sort());
    expect((await query('SELECT * FROM jw_ref_codes')).length).toBe(0);
  });

  it('refuses without the confirmation or with another hash, then applies once, audited', async () => {
    expect((await post('/admin/ref-codes/backfill', { dryRun: false, expectedHash: hash })).status).toBe(422);
    const drift = await post('/admin/ref-codes/backfill', { dryRun: false, confirm: 'ASSIGN JOB WORK REFERENCE CODES', expectedHash: '0'.repeat(64) });
    expect(drift.status).toBe(409);
    const ok = await post('/admin/ref-codes/backfill', { dryRun: false, confirm: 'ASSIGN JOB WORK REFERENCE CODES', expectedHash: hash });
    expect(ok.status).toBe(200);
    expect(ok.body.data.assigned).toBe(5);
    expect(ok.body.data.minted).toBe(2);
    const codes = await query<{ code: string; module: string; record_id: string; origin: string }>('SELECT code, module, record_id::text, origin FROM jw_ref_codes ORDER BY id');
    const byRec = new Map(codes.map((c) => [`${c.module}:${c.record_id}`, c]));
    expect(byRec.get(`conversion:${ids.sheetConv}`)?.code).toBe('JW-019/26-27');
    expect(byRec.get(`fms:${ids.sheetFms}`)?.code).toBe('DC-273-533');
    expect(byRec.get(`rgp:${ids.sheetRgp}`)?.code).toBe('RGO-277-519');
    const minted = [byRec.get(`fms:${ids.dupFms}`)!.code, byRec.get(`rgp:${ids.dupRgp}`)!.code];
    const { mintedCheck } = await import('../modules/job-work/refcodes.js');
    for (const m of minted) { expect(m).toMatch(/^JWREF-\d{7}$/); expect(mintedCheck(m)).toBe(true); }
    // The sheet's own identifiers are untouched.
    expect((await query<{ unique_code: string }>('SELECT unique_code FROM jw_fms_outward WHERE id = $1', [ids.dupFms]))[0].unique_code).toBe('X-1');
    expect((await query("SELECT * FROM audit_logs WHERE entity IN ('jw_conversion_outward','jw_fms_outward','jw_gate_pass_outward') AND action = 'UPDATE'")).length).toBe(5);
    const again = await post('/admin/ref-codes/backfill', { dryRun: true });
    expect(again.body.data.totals.lines).toBe(0);
  });
});

describe('reference-code lookup refuses what it must not load', () => {
  it('fetches the outward with base unit, receipts and pending', async () => {
    const inward = await get(`/ref-codes/lookup?code=${encodeURIComponent('jw-019/26-27')}`);
    expect(inward.status).toBe(422);
    expect(errOf(inward).message).toMatch(/fully received/);
    const r = await get(`/ref-codes/lookup?code=${encodeURIComponent('jw-019/26-27')}&purpose=view`);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.module).toBe('conversion');
    expect(d.refCode).toBe('JW-019/26-27');
    expect(d.original).toEqual({ qty: 125, uom: 'Kg' });
    expect(d.base.uom).toBe('KG');
    expect(d.received.receipts.length).toBe(2);
    expect(d.status.computed).toBe('Completed');
  });

  it('gives the reason for invalid, mistyped, unknown, duplicate and other-module codes', async () => {
    expect((await get('/ref-codes/lookup?code=%3Dcmd()')).status).toBe(422);
    expect(errOf(await get('/ref-codes/lookup?code=JWREF-0000011')).message).toMatch(/check digit/);
    expect((await get('/ref-codes/lookup?code=NOPE-1')).status).toBe(404);
    const wrongModule = await get('/ref-codes/lookup?code=DC-273-533&module=rgp');
    expect(wrongModule.status).toBe(422);
    expect(errOf(wrongModule).message).toMatch(/not a Returnable gate pass line/);
    // An unregistered code typed in two registers is a duplicate.
    await query("INSERT INTO jw_fms_outward (dc_no, unique_code, sr_no, entry_date, department, process_name, vendor_name, item_name, qty_nos) VALUES ('DC-901', 'Y-1', 1, '2026-11-03', 'P', 'P', 'NOBODY', 'y', 1)");
    await query("INSERT INTO jw_gate_pass_outward (gate_pass_no, sr_no, unique_code, item_entry_date, item_description, issue_qty, uom, supplier_name) VALUES ('RGO-901', 1, 'Y-1', '2026-11-03', 'y', 1, 'Nos', 'NOBODY')");
    const dup = await get('/ref-codes/lookup?code=Y-1');
    expect(dup.status).toBe(409);
    expect(errOf(dup).message).toMatch(/duplicate/);
  });
});

describe('inward by reference code in another unit', () => {
  let code = '';
  let id = 0;
  it('creates the outward in its base unit, with DC Type and Requested By', async () => {
    const users = await query<{ id: number; employee_name: string }>('SELECT id, employee_name FROM users ORDER BY id LIMIT 1');
    const res = await post('/conversion/outward', {
      outward_date: FY_DATE, supplier_id: ids.full, category: 'Plating', item_id: ids.part, outward_qty: 100, uom: 'Qty',
      dc_type: 'JOB_WORK_DC', requested_by_user_id: users[0].id,
    });
    expect(res.status).toBe(201);
    id = res.body.data.id;
    code = res.body.data.ref_code;
    expect(code).toBe(res.body.data.challan_no);
    expect(res.body.data.base_uom).toBe('NOS');
    expect(Number(res.body.data.base_qty)).toBe(100);
    expect(res.body.data.dc_type).toBe('JOB_WORK_DC');
    expect(Number(res.body.data.requested_by_user_id)).toBe(Number(users[0].id));
    expect(res.body.data.requested_by).toBe(users[0].employee_name);
    const badDc = await post('/conversion/outward', { outward_date: FY_DATE, supplier_id: ids.full, category: 'Plating', item_id: ids.part, outward_qty: 1, uom: 'Nos', dc_type: 'RETURNABLE_GATE_PASS' });
    expect(badDc.status).toBe(422);
  });

  it('100 Qty out at 2 KG/Qty; 50 KG in leaves 75 Qty = 150 KG; a second receipt and an excess', async () => {
    const r1 = await post('/conversion/inward', { ref_code: code, receipt_date: FY_DATE, received_qty: 50, uom: 'KG' });
    expect(r1.status).toBe(201);
    expect(Number(r1.body.data.base_qty)).toBe(25);
    expect(r1.body.data.uom).toBe('KG');
    expect(Number(r1.body.data.received_qty)).toBe(50);
    expect(Number(r1.body.data.pending_base_after)).toBe(75);
    const look = await get(`/ref-codes/lookup?code=${encodeURIComponent(code)}`);
    expect(look.body.data.pending.baseQty).toBe(75);
    expect(look.body.data.pending.alternatives).toEqual(expect.arrayContaining([{ uom: 'NOS', qty: 75 }, { uom: 'KG', qty: 150 }]));
    const r2 = await post('/conversion/inward', { ref_code: code, receipt_date: FY_DATE, received_qty: 30, uom: 'Nos' });
    expect(r2.status).toBe(201);
    const excess = await post('/conversion/inward', { ref_code: code, receipt_date: FY_DATE, received_qty: 100, uom: 'KG' });
    expect(excess.status).toBe(422);
    expect(errOf(excess).message).toMatch(/exceed/);
    const [v] = await query<Record<string, unknown>>('SELECT * FROM v_jw_conversion_balance WHERE id = $1', [id]);
    expect(Number(v.pending_qty)).toBe(45);
    expect(v.computed_status).toBe('Partially Received');
    const audit = await query<{ message: string }>("SELECT message FROM audit_logs WHERE entity = 'jw_conversion_inward' ORDER BY id");
    expect(audit[0].message).toMatch(/50 KG = 25 NOS/);
  });

  it('refuses a unit without a factor, and a code of another job worker', async () => {
    const out = await post('/conversion/outward', { outward_date: FY_DATE, supplier_id: ids.full, category: 'Plating', item_id: ids.noFactor, outward_qty: 10, uom: 'Nos' });
    expect(out.status).toBe(201);
    const noFactor = await post('/conversion/inward', { ref_code: out.body.data.ref_code, receipt_date: FY_DATE, received_qty: 5, uom: 'KG' });
    expect(noFactor.status).toBe(422);
    expect(errOf(noFactor).message).toMatch(/No conversion factor between KG and NOS/);
    const outKg = await post('/conversion/outward', { outward_date: FY_DATE, supplier_id: ids.full, category: 'Plating', item_id: ids.noFactor, outward_qty: 10, uom: 'KG' });
    expect(outKg.status).toBe(422);
    const wrongSupplier = await post('/conversion/inward', { ref_code: code, receipt_date: FY_DATE, received_qty: 1, uom: 'Nos', supplier_id: ids.other });
    expect(wrongSupplier.status).toBe(422);
    expect(errOf(wrongSupplier).message).toMatch(/was sent to KEN PLAST MOULD/);
  });

  it('KG out, pieces of the moulded item in (item override with reason)', async () => {
    const out = await post('/conversion/outward', { outward_date: FY_DATE, supplier_id: ids.full, category: 'Plastic Job Work', item_id: ids.granule, outward_qty: 125, uom: 'Kg' });
    expect(out.status).toBe(201);
    const noReason = await post('/conversion/inward', { ref_code: out.body.data.ref_code, receipt_date: FY_DATE, received_qty: 20000, uom: 'PCS', item_id: ids.sleeve });
    expect(noReason.status).toBe(422);
    const r = await post('/conversion/inward', {
      ref_code: out.body.data.ref_code, receipt_date: FY_DATE, received_qty: 20000, uom: 'PCS', item_id: ids.sleeve, override_reason: 'moulded sleeves from the granules sent',
    });
    expect(r.status).toBe(201);
    expect(Number(r.body.data.base_qty)).toBe(90); // 20000 x 0.0045
    expect(r.body.data.item_code).toBe('JWSLPIKBLSPM');
    expect(r.body.data.override_note).toMatch(/Received item JWSLPIKBLSPM/);
    const [v] = await query<Record<string, unknown>>('SELECT * FROM v_jw_conversion_balance WHERE id = $1', [out.body.data.id]);
    expect(Number(v.pending_qty)).toBe(35);
  });

  it('an FMS line sent in Nos and Kg: a Kg receipt moves both measures through the factor', async () => {
    const res = await post('/fms/outward', {
      entry_date: FY_DATE, department: 'Production', process_name: 'Plating', supplier_id: ids.full,
      lines: [{ item_id: ids.part, qty_nos: 100, weight_kg: 200 }],
    });
    expect(res.status).toBe(201);
    const line = res.body.data.lines[0];
    expect(line.ref_code).toBe(line.unique_code);
    const r = await post('/fms/inward', { ref_code: line.ref_code, receipt_date: FY_DATE, net_weight: 50 });
    expect(r.status).toBe(201);
    expect(Number(r.body.data.received_qty)).toBe(25);
    expect(r.body.data.entered_uom).toBe('KG');
    const [v] = await query<Record<string, unknown>>('SELECT * FROM v_jw_fms_balance WHERE id = $1', [line.id]);
    expect(Number(v.pending_qty)).toBe(75);
    expect(Number(v.pending_weight)).toBe(150);
  });

  it('an RGP return entered in another unit needs the factor', async () => {
    const gp = await post('/gate-pass/outward', { item_entry_date: FY_DATE, department_name: 'Maintenance', supplier_id: ids.other, lines: [{ item_id: ids.part, issue_qty: 4, uom: 'Nos' }] });
    expect(gp.status).toBe(201);
    const line = gp.body.data.lines[0];
    const r = await post('/gate-pass/inward', { ref_code: line.ref_code, receive_date: FY_DATE, receive_qty: 4, uom: 'KG' });
    expect(r.status).toBe(201);
    expect(Number(r.body.data.receive_qty)).toBe(2);
    expect(Number(r.body.data.entered_qty)).toBe(4);
  });
});

describe('an ERP receipt is corrected with a reason, re-converted and re-checked', () => {
  it('corrects a KG receipt, refuses past the balance, refuses a sheet receipt, and audits', async () => {
    const out = await post('/conversion/outward', { outward_date: FY_DATE, supplier_id: ids.full, category: 'Plating', item_id: ids.part, outward_qty: 100, uom: 'Nos' });
    const r = await post('/conversion/inward', { ref_code: out.body.data.ref_code, receipt_date: FY_DATE, received_qty: 50, uom: 'KG' });
    expect(Number(r.body.data.base_qty)).toBe(25);
    expect((await post(`/conversion/inward/${r.body.data.id}/correct`, { qty: 40, uom: 'KG', reason: 'no' })).status).toBe(422);
    const fixed = await post(`/conversion/inward/${r.body.data.id}/correct`, { qty: 40, uom: 'KG', reason: 'weighbridge slip re-read' });
    expect(fixed.status).toBe(200);
    expect(Number(fixed.body.data.base_qty)).toBe(20);
    expect(fixed.body.data.receipt_no).toBe(r.body.data.receipt_no);
    const [v] = await query<Record<string, unknown>>('SELECT * FROM v_jw_conversion_balance WHERE id = $1', [out.body.data.id]);
    expect(Number(v.pending_qty)).toBe(80);
    const past = await post(`/conversion/inward/${r.body.data.id}/correct`, { qty: 101, uom: 'Nos', reason: 'too much on purpose' });
    expect(past.status).toBe(422);
    const sheetReceipt = await query<{ id: number }>("SELECT id FROM jw_conversion_inward WHERE source = 'SHEET' LIMIT 1");
    expect((await post(`/conversion/inward/${sheetReceipt[0].id}/correct`, { qty: 1, reason: 'not allowed here' })).status).toBe(422);
    const audit = await query<{ message: string }>("SELECT message FROM audit_logs WHERE entity = 'jw_conversion_inward' AND action = 'UPDATE' ORDER BY id DESC LIMIT 1");
    expect(audit[0].message).toMatch(/corrected: 50 KG -> 40 KG \(= 20 NOS\)\. Reason: weighbridge slip re-read/);
  });
});

describe('close, reopen and cancel need a reason; codes are never re-used', () => {
  it('closes with pending visible, refuses receipts, reopens, and refuses reopening a fully received line', async () => {
    const out = await post('/conversion/outward', { outward_date: FY_DATE, supplier_id: ids.full, category: 'Plating', item_id: ids.part, outward_qty: 10, uom: 'Nos' });
    const id = out.body.data.id;
    expect((await post(`/conversion/outward/${id}/status`, { action: 'CLOSE', reason: 'no' })).status).toBe(422);
    const closed = await post(`/conversion/outward/${id}/status`, { action: 'CLOSE', reason: 'short closed by owner' });
    expect(closed.status).toBe(200);
    expect(closed.body.data.status.computed).toBe('Closed');
    const refused = await post('/conversion/inward', { ref_code: out.body.data.ref_code, receipt_date: FY_DATE, received_qty: 1 });
    expect(refused.status).toBe(422);
    expect(errOf(refused).message).toMatch(/reopens it/);
    const reopened = await post(`/conversion/outward/${id}/status`, { action: 'REOPEN', reason: 'material still at job worker' });
    expect(reopened.body.data.status.computed).toBe('Open');
    expect((await post('/conversion/inward', { ref_code: out.body.data.ref_code, receipt_date: FY_DATE, received_qty: 10 })).status).toBe(201);
    const full = await post(`/conversion/outward/${id}/status`, { action: 'REOPEN', reason: 'try again please' });
    expect(full.status).toBe(422);
    const events = await get(`/conversion/outward/${id}/events`);
    expect(events.body.data.map((e: { action: string }) => e.action)).toEqual(['REOPEN', 'CLOSE']);
    const exhausted = await get(`/ref-codes/lookup?code=${encodeURIComponent(out.body.data.ref_code)}`);
    expect(exhausted.status).toBe(422);
    expect(errOf(exhausted).message).toMatch(/fully received/);
  });

  it('cancels an ERP line without receipts; its code is refused and never minted again', async () => {
    const gp = await post('/gate-pass/outward', { item_entry_date: FY_DATE, department_name: 'Maintenance', supplier_id: ids.other, lines: [{ item_id: ids.part, issue_qty: 1, uom: 'Nos' }] });
    const line = gp.body.data.lines[0];
    expect((await post(`/rgp/outward/${line.id}/status`, { action: 'CANCEL', reason: 'raised by mistake' })).status).toBe(200);
    const look = await get(`/ref-codes/lookup?code=${encodeURIComponent(line.ref_code)}`);
    expect(look.status).toBe(422);
    expect(errOf(look).message).toMatch(/cancelled/);
    expect((await query<{ status: string }>('SELECT status FROM jw_ref_codes WHERE code = $1', [line.ref_code]))[0].status).toBe('CANCELLED');
    const sheet = await post(`/fms/outward/${ids.sheetFms}/status`, { action: 'CANCEL', reason: 'not allowed on sheet rows' });
    expect(sheet.status).toBe(422);
    const { mintCode } = await import('../modules/job-work/refcodes.js');
    const { withTransaction } = await import('../db/index.js');
    const next = await withTransaction((tx) => mintCode(tx));
    const all = await query<{ code: string }>('SELECT code FROM jw_ref_codes');
    expect(all.map((c) => c.code)).not.toContain(next);
  });
});

describe('supplier linking and Annexure-II', () => {
  it('proposes only exact verified names, lists the rest, applies with the hash', async () => {
    const dry = await post('/admin/supplier-links', { dryRun: true });
    expect(dry.status).toBe(200);
    const rows = dry.body.data.rows as { nameKey: string; status: string; supplier: { id: number; missing: string[] } | null }[];
    const hylite = rows.find((r) => r.nameKey === 'HYLITE ELECTROPLATERS PVT LTD')!;
    expect(hylite.status).toBe('PROPOSE');
    expect(hylite.supplier!.id).toBe(ids.bare);
    expect(hylite.supplier!.missing).toEqual(['GSTIN', 'address']);
    expect(rows.find((r) => r.nameKey === 'NEXUS ENTERPRISE')!.status).toBe('UNMATCHED');
    expect((await post('/admin/supplier-links', { dryRun: false, confirm: 'LINK JOB WORKERS', expectedHash: 'f'.repeat(64) })).status).toBe(409);
    const ok = await post('/admin/supplier-links', { dryRun: false, confirm: 'LINK JOB WORKERS', expectedHash: dry.body.data.selectionHash });
    expect(ok.status).toBe(200);
    const linked = await query<{ supplier_id: string; supplier_link_method: string }>('SELECT supplier_id::text, supplier_link_method FROM jw_fms_outward WHERE id = $1', [ids.sheetFms]);
    expect(Number(linked[0].supplier_id)).toBe(ids.bare);
    expect(linked[0].supplier_link_method).toBe('EXACT_NAME');
    expect((await query<{ supplier_id: string | null }>('SELECT supplier_id FROM jw_gate_pass_outward WHERE id = $1', [ids.sheetRgp]))[0].supplier_id).toBeNull();
  });

  it('Annexure-II prints blanks when linked supplier lacks optional GSTIN/address, refuses unlinked, prints code when complete', async () => {
    const incomplete = await get(`/documents/annexure-ii/fms/${ids.sheetFms}`);
    expect(incomplete.status).toBe(200);
    expect(incomplete.text).toContain('HYLITE ELECTROPLATERS PVT LTD');
    expect(incomplete.text).toContain('class="blank"');
    const unlinked = await get(`/documents/annexure-ii/fms/${ids.dupFms}`);
    expect(unlinked.status).toBe(422);
    expect(errOf(unlinked).details?.code).toBe('SUPPLIER_NOT_LINKED');
    // A sheet RGP line travels under a returnable gate pass (its DC Type): no Annexure-II for it.
    const rgp = await get(`/documents/annexure-ii/rgp/${ids.sheetRgp}`);
    expect(rgp.status).toBe(422);
    expect(errOf(rgp).details?.code).toBe('DC_TYPE_MISMATCH');
    expect((await get(`/documents/gate-pass/${ids.sheetRgp}`)).status).toBe(200);
    // The conversion sheet row of KEN PLAST MOULD was linked to the complete supplier record.
    const html = await get(`/documents/annexure-ii/conversion/${ids.sheetConv}`);
    expect(html.status).toBe(200);
    expect(html.text).toContain('JW-019/26-27');
    expect(html.text).toContain('Ref. Code');
    expect(html.text).toContain('24ABCDE1234F1Z5');
  });
});

describe('DC types and the exporter', () => {
  it('lists the DC types per module', async () => {
    const r = await get('/dc-types');
    expect(r.body.data.byModule.rgp).toEqual(['RETURNABLE_GATE_PASS', 'JOB_WORK_ANNEXURE_II']);
    expect(r.body.data.defaults.conversion).toBe('JOB_WORK_ANNEXURE_II');
  });

  it('is OFF by default, refuses the working sheets, and appends each code once', async () => {
    const off = await post('/admin/ref-codes/export', { dryRun: false });
    expect(off.status).toBe(409);
    const dry = await post('/admin/ref-codes/export', { dryRun: true });
    expect(dry.status).toBe(200);
    const pending = dry.body.data.rows as number;
    expect(pending).toBeGreaterThan(5);
    for (const key of ['jobwork.ref_code_export.enabled', 'google_sync.enabled']) {
      await query("INSERT INTO app_settings (key, value, description) VALUES ($1, 'true'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [key]);
    }
    await query("UPDATE app_settings SET value = to_jsonb('1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8'::text) WHERE key = 'jobwork.ref_code_export.spreadsheet_id'");
    const live = await post('/admin/ref-codes/export', { dryRun: false });
    expect(live.status).toBe(409);
    expect(errOf(live).message).toMatch(/working spreadsheets/);
    await query("UPDATE app_settings SET value = to_jsonb('15qRmFY4rKenp40Nk4h_MQND3na2aqdaSCvpAr5jy0uM'::text) WHERE key = 'jobwork.ref_code_export.spreadsheet_id'");
    const calls: { kind: string; id: string; range?: string; rows?: number }[] = [];
    const exp = await import('../modules/job-work/refcode-export.js');
    exp.__setRefCodeExportClientForTests({
      spreadsheets: {
        get: async (p: { spreadsheetId: string }) => { calls.push({ kind: 'get', id: p.spreadsheetId }); return { data: { sheets: [{ properties: { title: 'Sheet1' } }] } }; },
        batchUpdate: async (p: { spreadsheetId: string }) => { calls.push({ kind: 'addSheet', id: p.spreadsheetId }); return {}; },
        values: {
          update: async (p: { spreadsheetId: string; range: string }) => { calls.push({ kind: 'header', id: p.spreadsheetId, range: p.range }); return {}; },
          append: async (p: { spreadsheetId: string; range: string; insertDataOption: string; requestBody: { values: unknown[][] } }) => {
            calls.push({ kind: `append:${p.insertDataOption}`, id: p.spreadsheetId, range: p.range, rows: p.requestBody.values.length });
            return { data: { updates: { updatedRange: `'ERP JW Reference Codes'!A2:P${p.requestBody.values.length + 1}`, updatedRows: p.requestBody.values.length } } };
          },
        },
      },
    });
    const run = await post('/admin/ref-codes/export', { dryRun: false });
    expect(run.status).toBe(200);
    expect(run.body.data.rows).toBe(pending);
    expect(run.body.data.createdTab).toBe(true);
    expect(calls.every((c) => c.id === '15qRmFY4rKenp40Nk4h_MQND3na2aqdaSCvpAr5jy0uM')).toBe(true);
    expect(calls.map((c) => c.kind)).toEqual(['get', 'addSheet', 'header', 'append:INSERT_ROWS']);
    const second = await post('/admin/ref-codes/export', { dryRun: false });
    expect(second.body.data.rows).toBe(0);
    exp.__setRefCodeExportClientForTests(null);
  });
});

describe('the ingest keeps links and codes', () => {
  it('keeps a supplier link and the code while the name is unchanged, unlinks a renamed job worker', async () => {
    const engine = await import('../modules/job-work/sync-engine.js');
    const row = (vendor: string) => ['DC-273', 'DC-273-533', '533', '01-11-2026', 'x', 'Production', '', 'Plating', 'ZFS25G', '', '24769', '322', '', '', '', '', '', '', '', '', vendor];
    const reader = (vendor: string) => async (_id: string, range: string) => (range.includes("'FMS'") ? [row(vendor)] : []);
    await engine.ingestFmsSheet({ reader: reader('HYLITE ELECTROPLATERS PVT LTD') });
    let r = (await query<{ supplier_id: string | null; ref_code: string }>('SELECT supplier_id::text, ref_code FROM jw_fms_outward WHERE id = $1', [ids.sheetFms]))[0];
    expect(Number(r.supplier_id)).toBe(ids.bare);
    expect(r.ref_code).toBe('DC-273-533');
    await engine.ingestFmsSheet({ reader: reader('ANOTHER PLATER') });
    r = (await query<{ supplier_id: string | null; ref_code: string }>('SELECT supplier_id::text, ref_code FROM jw_fms_outward WHERE id = $1', [ids.sheetFms]))[0];
    expect(r.supplier_id).toBeNull();
    expect(r.ref_code).toBe('DC-273-533');
  });
});

describe('migration 066 is idempotent', () => {
  it('runs again over itself without error and changes no code', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(__dirname, '../db/migrations/066_job_work_ref_codes_units.sql'), 'utf8');
    const { getDatabase } = await import('../db/driver.js');
    const { splitStatements } = await import('../db/migrate.js');
    const conn = await getDatabase();
    const before = await query<{ code: string }>('SELECT code FROM jw_ref_codes ORDER BY id');
    await conn.transaction(async (tx) => { for (const stmt of splitStatements(sql)) await tx.query(stmt); });
    expect(await query<{ code: string }>('SELECT code FROM jw_ref_codes ORDER BY id')).toEqual(before);
    const [v] = await query<Record<string, unknown>>('SELECT COUNT(*)::int AS n FROM v_jw_conversion_balance');
    expect(Number(v.n)).toBeGreaterThan(0);
  });
});
