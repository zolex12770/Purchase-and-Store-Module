/**
 * Integration tests — relink correction for the 2026-11-29 waterfall re-linking.
 *
 * POST /admin/data-management/repair/relink-correction restores reviewed PO-to-indent
 * links. Pinned here:
 *   1. Super Admin only; a dry run (the default) writes nothing and shows each change with
 *      its references and the pending quantity of each indent line before and after.
 *   2. Apply needs the typed confirmation and the dry run's selectionHash; a link that moved
 *      after the dry run gives 409 and nothing is written.
 *   3. Apply writes only APPLY rows (re-creating a removed link with its original id and
 *      created_at, updating a changed one, deleting an added one), one audit row each with
 *      before/after values, plus one summary row. DRIFTED / INVALID rows are left untouched.
 *   4. A re-run changes nothing (ALREADY_DONE).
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
let stewardToken = '';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const URL = '/api/v1/admin/data-management/repair/relink-correction';
const id = async (sql: string, params: unknown[] = []) => Number((await query<{ id: string }>(sql, params))[0].id);

let indentId = 0;
let line1 = 0;
let line2 = 0;
let poA = 0;
let poB = 0;
let poOther = 0;

const links = async () =>
  (await query<{ id: string; po_line_id: string; indent_line_id: string; qty: string; created_at: string }>(
    `SELECT id, po_line_id, indent_line_id, consumed_qty::text AS qty, created_at::text AS created_at
       FROM po_indent_sources WHERE indent_id = $1 ORDER BY po_line_id, indent_line_id`,
    [indentId],
  )).map((r) => `${r.po_line_id}>${r.indent_line_id}:${Number(r.qty)}`);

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
  adminToken = (await request(app).post('/api/v1/auth/login').send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken;
  const permission = (await query<{ id: string }>(`SELECT id FROM permissions WHERE code = 'system.admin'`))[0].id;
  const role = await request(app).post('/api/v1/roles').set(auth(adminToken))
    .send({ code: 'RELINK_STEWARD', name: 'Relink Steward', permissionIds: [Number(permission)] });
  expect(role.status).toBe(201);
  const user = await request(app).post('/api/v1/users').set(auth(adminToken))
    .send({ employeeId: 'RLK-STEWARD', employeeName: 'Relink Steward', password: 'Steward@2026x', roleIds: [role.body.data.id] });
  expect(user.status).toBe(201);
  stewardToken = (await request(app).post('/api/v1/auth/login').send({ employeeId: 'RLK-STEWARD', password: 'Steward@2026x' })).body.data.accessToken;

  // One indent with two lines of the same item (10 + 5), one PO with two lines of 10 and 5.
  const item = await id(`INSERT INTO items (item_code, item_description) VALUES ('RLK-1', 'Relink item') RETURNING id`);
  const supplier = await id(`INSERT INTO suppliers (supplier_code, supplier_name) VALUES ('RLK-S', 'Relink Supplier') RETURNING id`);
  indentId = await id(`INSERT INTO purchase_indent_headers (indent_no, indent_date, status) VALUES ('ZI/RLK/0001', '2026-11-01', 'APPROVED') RETURNING id`);
  line1 = await id(`INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty) VALUES ($1, 1, $2, 'RLK-1', 'Relink item', 10) RETURNING id`, [indentId, item]);
  line2 = await id(`INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty) VALUES ($1, 2, $2, 'RLK-1', 'Relink item', 5) RETURNING id`, [indentId, item]);
  const po = await id(`INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status) VALUES ('Z/RLK/0001', '2026-11-02', $1, 'OPEN') RETURNING id`, [supplier]);
  poA = await id(`INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, 1, $2, 'RLK-1', 'Relink item', 10, 1) RETURNING id`, [po, item]);
  poB = await id(`INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, 2, $2, 'RLK-1', 'Relink item', 5, 1) RETURNING id`, [po, item]);
  const other = await id(`INSERT INTO items (item_code, item_description) VALUES ('RLK-2', 'Other item') RETURNING id`);
  poOther = await id(`INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, 3, $2, 'RLK-2', 'Other item', 1, 1) RETURNING id`, [po, other]);
  // State "after the waterfall": A split 5 + 5 over both lines (its original link A>line1:10 was deleted),
  // B on line 2 with the full 5 (it was B>line1:5 before) -- here only A is reverted.
  await query(`INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 5), ($4, $5, $3, 5), ($6, $5, $3, 5)`,
    [poA, line1, indentId, poA, line2, poB]);
});

afterAll(async () => {
  await closeDb?.();
});

const changes = () => [
  // A>line1: 5 -> 10 (restore the previous quantity)
  { poLineId: poA, indentLineId: line1, indentId, expectedQty: '5', targetQty: '10', evidence: 'sheet row 2 names line 1; previous A>line1:10' },
  // A>line2: 5 -> removed (the waterfall's split)
  { poLineId: poA, indentLineId: line2, indentId, expectedQty: '5', targetQty: null, evidence: 'split unsupported' },
  // a removed link re-created with its original id and created_at
  { poLineId: poB, indentLineId: line1, indentId, expectedQty: null, targetQty: '5', restoreId: 777001, restoreCreatedAt: '2026-11-24T11:48:20.581Z', evidence: 'previous B>line1:5' },
  // drifted: the link is not at the expected value
  { poLineId: poB, indentLineId: line2, indentId, expectedQty: '4', targetQty: null, evidence: 'drift check' },
  // invalid: PO line of another item
  { poLineId: poOther, indentLineId: line1, indentId, expectedQty: null, targetQty: '1', evidence: 'invalid check' },
];

describe('Relink correction', () => {
  it('refuses anyone but a Super Admin', async () => {
    const res = await request(app).post(URL).set(auth(stewardToken)).send({ changes: changes() });
    expect(res.status).toBe(403);
  });

  let hash = '';
  it('dry run writes nothing and previews every change with pending before/after', async () => {
    const before = await links();
    const res = await request(app).post(URL).set(auth(adminToken)).send({ changes: changes() });
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.dryRun).toBe(true);
    expect(d.rows.map((r: { status: string; action: string | null }) => `${r.status}:${r.action}`)).toEqual([
      'APPLY:UPDATE', 'APPLY:DELETE', 'APPLY:INSERT', 'DRIFTED:null', 'INVALID:null',
    ]);
    expect(d.rows[0]).toMatchObject({ poNo: 'Z/RLK/0001', poLineNo: 1, indentNo: 'ZI/RLK/0001', indentLineNo: 1, currentQty: '5.0000', targetQty: '10.0000' });
    // line 1: ordered 5 -> 15 (pending 5 -> 0); line 2: ordered 10 -> 5 (pending 0 -> 0)
    expect(d.lines).toEqual([
      expect.objectContaining({ indentLineId: line1, orderedNow: '5.0000', pendingNow: '5.0000', orderedAfter: '15.0000', pendingAfter: '0.0000' }),
      expect.objectContaining({ indentLineId: line2, orderedNow: '10.0000', pendingNow: '0.0000', orderedAfter: '5.0000', pendingAfter: '0.0000' }),
    ]);
    expect(d.totals).toMatchObject({ APPLY: 3, DRIFTED: 1, INVALID: 1, pendingNow: '5.0000', pendingAfter: '0.0000' });
    expect(d.selectionHash).toMatch(/^[0-9a-f]{64}$/);
    hash = d.selectionHash;
    expect(await links()).toEqual(before);
  });

  it('apply needs the confirmation and the dry run hash; a moved link gives 409 and nothing is written', async () => {
    const noConfirm = await request(app).post(URL).set(auth(adminToken)).send({ changes: changes(), dryRun: false, expectedHash: hash });
    expect(noConfirm.status).toBe(422);
    const noHash = await request(app).post(URL).set(auth(adminToken)).send({ changes: changes(), dryRun: false, confirm: 'RESTORE INDENT LINKS' });
    expect(noHash.status).toBe(422);
    await query(`UPDATE po_indent_sources SET consumed_qty = 6 WHERE po_line_id = $1 AND indent_line_id = $2`, [poA, line2]);
    const before = await links();
    const moved = await request(app).post(URL).set(auth(adminToken)).send({ changes: changes(), dryRun: false, confirm: 'RESTORE INDENT LINKS', expectedHash: hash });
    expect(moved.status).toBe(409);
    expect(await links()).toEqual(before);
    await query(`UPDATE po_indent_sources SET consumed_qty = 5 WHERE po_line_id = $1 AND indent_line_id = $2`, [poA, line2]);
  });

  it('apply writes the APPLY rows only, with one audit row each, and a re-run changes nothing', async () => {
    const res = await request(app).post(URL).set(auth(adminToken)).send({ changes: changes(), dryRun: false, confirm: 'RESTORE INDENT LINKS', expectedHash: hash });
    expect(res.status).toBe(200);
    expect(res.body.data.written).toBe(3);
    expect(await links()).toEqual([`${poA}>${line1}:10`, `${poB}>${line1}:5`, `${poB}>${line2}:5`].sort());
    const restored = await query<{ id: string; created_at: string }>(
      `SELECT id, created_at FROM po_indent_sources WHERE po_line_id = $1 AND indent_line_id = $2`, [poB, line1]);
    expect(Number(restored[0].id)).toBe(777001);
    expect(new Date(restored[0].created_at).toISOString()).toBe('2026-11-24T11:48:20.581Z');
    const audits = await query<{ action: string; before_data: unknown; after_data: unknown }>(
      `SELECT action, before_data, after_data FROM audit_logs WHERE entity = 'po_indent_sources' ORDER BY id`);
    expect(audits.map((a) => a.action)).toEqual(['UPDATE', 'DELETE', 'RESTORE']);
    expect(audits[0].before_data).toMatchObject({ consumedQty: '5.0000', poNo: 'Z/RLK/0001', indentNo: 'ZI/RLK/0001' });
    expect(audits[0].after_data).toMatchObject({ consumedQty: '10.0000' });
    expect(audits[1].after_data).toBeNull();
    expect(audits[2].before_data).toBeNull();
    const summary = await query(`SELECT 1 FROM audit_logs WHERE entity = 'relink_correction'`);
    expect(summary).toHaveLength(1);

    const again = await request(app).post(URL).set(auth(adminToken)).send({ changes: changes() });
    expect(again.body.data.totals).toMatchObject({ APPLY: 0, ALREADY_DONE: 3, DRIFTED: 1, INVALID: 1 });
  });
});
