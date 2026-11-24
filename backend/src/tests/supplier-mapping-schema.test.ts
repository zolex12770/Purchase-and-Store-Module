/**
 * Migrations 047 (supplier mapping) and 048 (GRN sync provenance), the supplier.approve right, the
 * GRN tab mode setting, and how a restore treats all of them (Release 1, WP0).
 *
 *   1. The right supplier.approve exists; SUPER_ADMIN and PURCHASE_HEAD hold it, PURCHASE_USER does
 *      not; the start-up seed grants it to an existing Purchase Head role that lacks the new code.
 *   2. google_sync.grn_mode is seeded INGEST and only INGEST or RECONCILE can be saved.
 *   3. The backfill statements a restore runs again (db/schema-backfills.ts) are the migrations'
 *      own, word for word.
 *   4. Restoring a backup taken before 047/048 classifies the records the sync made (never VERIFIED),
 *      records the sheet value on their documents, rebuilds the exception register, ties run #4856's
 *      rows to it (only that run), restores the grn_mode setting and says what it did.
 *   5. A restore never fails on the new self-reference (a merged supplier listed before its target)
 *      or on rows naming the sync run that made them; a loop of merges is refused by name.
 *
 * Restores replace every backed-up table, so they come last; the final one puts back the data as
 * it was before them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Tx = import('../db/index.js').Queryable;

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let withTx: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
let seedSystem: () => Promise<void>;
const RUN = crypto.randomBytes(3).toString('hex').toUpperCase();
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const one = async <T = Json>(sql: string, params: unknown[] = []) => (await query<T>(sql, params))[0]!;
const here = path.dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const seed = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seed.seedSystem();
  seedSystem = seed.seedSystem;
  query = db.query as Q;
  withTx = db.withTransaction;
  app = createApp();
});

afterAll(async () => {
  await closeDb?.();
});

const holds = async (role: string, code: string) => (await query(
  `SELECT 1 FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
    WHERE r.code = $1 AND p.code = $2`, [role, code],
)).length === 1;

/* ── 1-2. Right and setting ─────────────────────────────────────────────────────────────────── */

describe('the supplier.approve right', () => {
  it('is in the catalogue and held by Super Admin and Purchase Head only among the default roles', async () => {
    expect(await one(`SELECT code, module, action FROM permissions WHERE code = 'supplier.approve'`))
      .toEqual({ code: 'supplier.approve', module: 'supplier', action: 'approve' });
    expect(await holds('SUPER_ADMIN', 'supplier.approve')).toBe(true);
    expect(await holds('PURCHASE_HEAD', 'supplier.approve')).toBe(true);
    for (const role of ['PURCHASE_USER', 'STORE_USER', 'MANAGEMENT', 'VIEWER', 'EMPLOYEE']) {
      expect([role, await holds(role, 'supplier.approve')]).toEqual([role, false]);
    }
  });

  it('reaches an existing Purchase Head role at the next start, as a code new to the catalogue', async () => {
    // As production before this release: the roles exist, the code does not.
    await query(`DELETE FROM permissions WHERE code = 'supplier.approve'`);
    expect(await holds('PURCHASE_HEAD', 'supplier.approve')).toBe(false);
    await seedSystem();
    expect(await holds('PURCHASE_HEAD', 'supplier.approve')).toBe(true);
    expect(await holds('SUPER_ADMIN', 'supplier.approve')).toBe(true);
    expect(await holds('PURCHASE_USER', 'supplier.approve')).toBe(false);
  });
});

describe('the GRN tab mode setting', () => {
  it('is seeded INGEST, and only INGEST or RECONCILE can be saved', async () => {
    expect((await one<{ value: unknown }>(`SELECT value FROM app_settings WHERE key = 'google_sync.grn_mode'`)).value).toBe('INGEST');
    const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
    const token = login.body.data.accessToken as string;
    const bad = await request(app).put(api('/settings')).set(auth(token)).send({ 'google_sync.grn_mode': 'CREATE' });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain('google_sync.grn_mode must be INGEST or RECONCILE');
    const ok = await request(app).put(api('/settings')).set(auth(token)).send({ 'google_sync.grn_mode': 'RECONCILE' });
    expect(ok.status).toBe(200);
    expect(ok.body.data['google_sync.grn_mode']).toBe('RECONCILE');
    await seedSystem(); // the seed never overwrites the value an administrator chose
    expect((await one<{ value: unknown }>(`SELECT value FROM app_settings WHERE key = 'google_sync.grn_mode'`)).value).toBe('RECONCILE');
    expect((await request(app).put(api('/settings')).set(auth(token)).send({ 'google_sync.grn_mode': 'INGEST' })).status).toBe(200);
  });
});

/* ── 3. The restore's copy of the backfills ─────────────────────────────────────────────────── */

describe('the backfills a restore runs again', () => {
  it('are, word for word, statements of their migrations', async () => {
    const { ALL_BACKFILLS } = await import('../db/schema-backfills.js');
    const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
    const files: Record<string, string> = {};
    for (const b of ALL_BACKFILLS) {
      files[b.migration] ??= squash(fs.readFileSync(path.join(here, '..', 'db', 'migrations', `${b.migration}.sql`), 'utf8'));
      expect([b.migration, files[b.migration]!.includes(`${squash(b.sql)};`)]).toEqual([b.migration, true]);
    }
    expect(ALL_BACKFILLS.length).toBe(10);
  });

  it('do nothing for run #4856 unless it is the MANUAL run of 2026-11-23 that inserted rows', async () => {
    const { BACKFILL_048_RUN_4856 } = await import('../db/schema-backfills.js');
    const count = (tx: Tx, sql: string) => tx.query<{ n: number }>(`WITH c AS (${sql} RETURNING 1) SELECT COUNT(*)::int AS n FROM c`)
      .then((r) => Number(r.rows[0]!.n));
    const ROLLBACK = new Error('rollback');
    await expect(withTx(async (tx) => {
      await tx.query(`INSERT INTO google_sync_jobs (id, trigger_source, status, started_at, finished_at, rows_inserted)
                      VALUES (4856, 'SCHEDULED', 'PARTIAL', '2026-11-23T06:21:58Z', '2026-11-23T06:22:36Z', 5)`);
      const [s] = (await tx.query<{ id: number }>(`INSERT INTO suppliers (supplier_code, supplier_name, created_at)
                      VALUES ($1, $2, '2026-11-23T06:22:00Z') RETURNING id`, [`SUP-G${RUN}`, `Guard ${RUN}`])).rows;
      expect(await count(tx, BACKFILL_048_RUN_4856.suppliers)).toBe(0); // a scheduled run
      await tx.query(`UPDATE google_sync_jobs SET trigger_source = 'MANUAL', rows_inserted = 0 WHERE id = 4856`);
      expect(await count(tx, BACKFILL_048_RUN_4856.suppliers)).toBe(0); // inserted nothing
      await tx.query(`UPDATE google_sync_jobs SET rows_inserted = 5, started_at = '2026-11-22T06:21:58Z' WHERE id = 4856`);
      expect(await count(tx, BACKFILL_048_RUN_4856.suppliers)).toBe(0); // another day
      await tx.query(`UPDATE google_sync_jobs SET started_at = '2026-11-23T06:21:58Z' WHERE id = 4856`);
      expect(await count(tx, BACKFILL_048_RUN_4856.suppliers)).toBe(1);
      expect(Number((await tx.query<{ j: number }>('SELECT source_job_id AS j FROM suppliers WHERE id = $1', [s!.id])).rows[0]!.j)).toBe(4856);
      throw ROLLBACK;
    })).rejects.toBe(ROLLBACK);
  });
});

/* ── 4-5. Restores ──────────────────────────────────────────────────────────────────────────── */

describe('restoring backups taken before and after migrations 047/048', () => {
  const fx: Record<string, number> = {};
  let current: Json = {};

  beforeAll(async () => {
    const mk = async (sql: string, params: unknown[]) => Number((await one<{ id: number }>(sql, params)).id);
    const sup = (code: string, name: string) => mk(`INSERT INTO suppliers (supplier_code, supplier_name) VALUES ($1, $2) RETURNING id`, [code, name]);
    // As the old sync and the store re-import left them (MASTER/VERIFIED by default until classified).
    const tag = RUN.slice(0, 5);
    fx.syncMade = await sup(`SUP_Q${tag}`, `Sheet Only Supplier ${RUN}`);
    fx.general = Number((await query<{ id: number }>(`SELECT id FROM suppliers WHERE lower(supplier_name) = 'general supplier' AND deleted_at IS NULL`))[0]?.id ?? 0)
      || await sup(`SUP_W${tag}`, 'General Supplier');
    fx.unspecified = Number((await query<{ id: number }>(`SELECT id FROM suppliers WHERE supplier_code = 'SUP-UNSPECIFIED'`))[0]?.id ?? 0)
      || await sup('SUP-UNSPECIFIED', 'Unspecified / Direct Store Inward');
    fx.master = await sup(`SUP-K${RUN}`, `Real Master ${RUN}`);
    fx.lookalike = await sup(`SUP_${tag}X`, `Lookalike Code ${RUN}`); // SUP_ + 6: classified, as 047 does
    fx.notSync = await sup(`SUP_${RUN}Z`, `Seven Char Code ${RUN}`); // SUP_ + 7: a master record
    const po = (no: string, s: number) => mk(`INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status) VALUES ($1, '2026-10-01', $2, 'OPEN') RETURNING id`, [no, s]);
    const grn = (no: string, s: number, createdAt = new Date().toISOString(), createdBy: number | null = null) => mk(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, remarks, created_at, created_by)
       VALUES ($1, '2026-10-02', $2, 'POSTED', 'Imported from Google Sheets source', $3, $4) RETURNING id`, [no, s, createdAt, createdBy]);
    fx.poSync = await po(`Z/RS/${RUN}1`, fx.syncMade);
    fx.poGeneral = await po(`Z/RS/${RUN}2`, fx.general);
    fx.poMaster = await po(`Z/RS/${RUN}3`, fx.master);
    fx.grnSync = await grn(`ZG/RS/${RUN}1`, fx.syncMade);
    fx.grnUnspec = await grn(`ZG/RS/${RUN}2`, fx.unspecified);
    fx.grnMaster = await grn(`ZG/RS/${RUN}3`, fx.master);
    // Run #4856: two GRNs, an item and a supplier made inside its window, one GRN outside, one made by a user.
    if (!(await query(`SELECT 1 FROM google_sync_jobs WHERE id = 4856`)).length) {
      await query(`INSERT INTO google_sync_jobs (id, trigger_source, status, started_at, finished_at, rows_inserted, sheets_processed)
                   VALUES (4856, 'MANUAL', 'PARTIAL', '2026-11-23T06:21:58.345Z', '2026-11-23T06:22:36.097Z', 1402, 1)`);
    }
    const admin = Number((await one<{ id: number }>(`SELECT id FROM users WHERE employee_id = '10221'`)).id);
    fx.grnRun1 = await grn(`ZG/RN/${RUN}1`, fx.master, '2026-11-23T06:21:59.682Z');
    fx.grnRun2 = await grn(`ZG/RN/${RUN}2`, fx.master, '2026-11-23T06:22:30.000Z');
    fx.grnLater = await grn(`ZG/RN/${RUN}3`, fx.master, '2026-11-23T06:40:00.000Z');
    fx.grnByUser = await grn(`ZG/RN/${RUN}4`, fx.master, '2026-11-23T06:22:00.000Z', admin);
    fx.itemRun = await mk(`INSERT INTO items (item_code, item_description, created_at) VALUES ($1, $1, '2026-11-23T06:22:01Z') RETURNING id`, [`RUNITEM${RUN}`]);
    fx.supRun = await mk(`INSERT INTO suppliers (supplier_code, supplier_name, created_at) VALUES ($1, $2, '2026-11-23T06:22:02Z') RETURNING id`,
      [`SUP_V${tag}`, `Run Supplier ${RUN}`]);

    // The database as migration 047 leaves it: these records were made after it ran, so its
    // classification and register seed are run over them here.
    const { BACKFILL_047_SUPPLIER_CLASSIFICATION, BACKFILL_047_PO_SOURCE_VALUE, BACKFILL_047_GRN_SOURCE_VALUE, BACKFILL_047_REGISTER_SEED } =
      await import('../db/schema-backfills.js');
    for (const sql of [...BACKFILL_047_SUPPLIER_CLASSIFICATION, BACKFILL_047_PO_SOURCE_VALUE, BACKFILL_047_GRN_SOURCE_VALUE, ...BACKFILL_047_REGISTER_SEED]) {
      await query(sql);
    }

    const { collectBackupSnapshot } = await import('../db/restore.js');
    current = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;
  });

  /** The data as a backup taken at schema 046 holds it: without the columns and the table of 047/048. */
  function pre047(data: Json): Json {
    const d = JSON.parse(JSON.stringify(data)) as Json;
    const drop = (table: string, cols: string[]) => { for (const r of d[table]) for (const c of cols) delete r[c]; };
    // Rows only a release with 047 could make (UNV- holders, merged records) simply come back as plain records.
    drop('suppliers', ['origin', 'verification_status', 'merged_into_supplier_id', 'verified_at', 'verified_by', 'source_job_id']);
    drop('purchase_order_headers', ['supplier_source_value']);
    drop('grn_headers', ['supplier_source_value', 'source_job_id']);
    drop('grn_lines', ['source_row_number']);
    drop('items', ['source_job_id']);
    delete d.supplier_mapping_exceptions;
    d.app_settings = d.app_settings.filter((s: Json) => s.key !== 'google_sync.grn_mode');
    return d;
  }

  const supplier = (id: number) => one<Json>('SELECT origin, verification_status, source_job_id FROM suppliers WHERE id = $1', [id]);
  const register = (col: 'po_id' | 'grn_id', id: number) => query<Json>(
    `SELECT reason, assessment, status, detected_by, source_value, original_supplier_id FROM supplier_mapping_exceptions WHERE ${col} = $1`, [id],
  );

  it('a backup from before 047/048: sync-made records come back UNVERIFIED, on the register, tied to run #4856', async () => {
    const { restoreFromPayload } = await import('../db/restore.js');
    const result = await withTx((tx) => restoreFromPayload(tx, { data: pre047(current) }));

    expect(await supplier(fx.syncMade)).toMatchObject({ origin: 'SYNC_UNMATCHED', verification_status: 'UNVERIFIED' });
    expect(await supplier(fx.general)).toMatchObject({ origin: 'SYNC_BLANK', verification_status: 'UNVERIFIED' });
    expect(await supplier(fx.unspecified)).toMatchObject({ origin: 'IMPORT_PLACEHOLDER', verification_status: 'UNVERIFIED' });
    expect(await supplier(fx.lookalike)).toMatchObject({ origin: 'SYNC_UNMATCHED', verification_status: 'UNVERIFIED' });
    expect(await supplier(fx.master)).toMatchObject({ origin: 'MASTER', verification_status: 'VERIFIED' });
    expect(await supplier(fx.notSync)).toMatchObject({ origin: 'MASTER', verification_status: 'VERIFIED' });

    const src = (t: string, id: number) => one<{ v: string | null }>(`SELECT supplier_source_value AS v FROM ${t} WHERE id = $1`, [id]).then((r) => r.v);
    expect(await src('purchase_order_headers', fx.poSync)).toBe(`Sheet Only Supplier ${RUN}`);
    expect(await src('purchase_order_headers', fx.poGeneral)).toBe('');
    expect(await src('purchase_order_headers', fx.poMaster)).toBeNull();
    expect(await src('grn_headers', fx.grnSync)).toBe(`Sheet Only Supplier ${RUN}`);
    expect(await src('grn_headers', fx.grnUnspec)).toBeNull(); // not recorded by the re-import
    expect(await src('grn_headers', fx.grnMaster)).toBeNull();

    const base = { assessment: 'SUPPLIER_MAPPING_UNVERIFIED', status: 'OPEN', detected_by: 'MIGRATION' };
    expect(await register('po_id', fx.poSync)).toEqual([{ ...base, reason: 'NO_MASTER_MATCH', source_value: `Sheet Only Supplier ${RUN}`, original_supplier_id: expect.anything() }]);
    expect(await register('po_id', fx.poGeneral)).toEqual([{ ...base, reason: 'PLACEHOLDER_SUPPLIER', source_value: '', original_supplier_id: expect.anything() }]);
    expect(await register('grn_id', fx.grnUnspec)).toEqual([{ ...base, reason: 'PLACEHOLDER_SUPPLIER', source_value: null, original_supplier_id: expect.anything() }]);
    expect(await register('grn_id', fx.grnSync)).toHaveLength(1);
    expect(await register('po_id', fx.poMaster)).toEqual([]);
    expect(await register('grn_id', fx.grnMaster)).toEqual([]);
    // Every document on an unverified supplier has exactly one OPEN row, and no other document has one.
    const c = await one<Json>(`SELECT
        (SELECT COUNT(*)::int FROM purchase_order_headers h JOIN suppliers s ON s.id = h.supplier_id WHERE s.verification_status = 'UNVERIFIED') AS pos,
        (SELECT COUNT(*)::int FROM grn_headers h JOIN suppliers s ON s.id = h.supplier_id WHERE s.verification_status = 'UNVERIFIED') AS grns,
        (SELECT COUNT(*)::int FROM supplier_mapping_exceptions WHERE status = 'OPEN' AND document_type = 'PO') AS po_rows,
        (SELECT COUNT(*)::int FROM supplier_mapping_exceptions WHERE status = 'OPEN' AND document_type = 'GRN') AS grn_rows`);
    expect([c.po_rows, c.grn_rows]).toEqual([c.pos, c.grns]);

    const job = (t: string, id: number) => one<{ j: number | null }>(`SELECT source_job_id AS j FROM ${t} WHERE id = $1`, [id]).then((r) => (r.j == null ? null : Number(r.j)));
    expect(await job('grn_headers', fx.grnRun1)).toBe(4856);
    expect(await job('grn_headers', fx.grnRun2)).toBe(4856);
    expect(await job('grn_headers', fx.grnLater)).toBeNull();
    expect(await job('grn_headers', fx.grnByUser)).toBeNull();
    expect(await job('items', fx.itemRun)).toBe(4856);
    expect(await job('suppliers', fx.supRun)).toBe(4856);
    expect(await supplier(fx.supRun)).toMatchObject({ origin: 'SYNC_UNMATCHED', verification_status: 'UNVERIFIED' });
    expect((await one<{ value: unknown }>(`SELECT value FROM app_settings WHERE key = 'google_sync.grn_mode'`)).value).toBe('INGEST');

    // The restore says what it did, and does not call the rebuilt register "now empty".
    expect(result.notInBackup).not.toContain('supplier_mapping_exceptions');
    expect(result.backfilled.map((b) => b.step)).toEqual([
      '047 supplier classification', '047 PO supplier source value', '047 GRN supplier source value',
      '047 supplier exception register', '048 run #4856 GRN headers', '048 run #4856 items', '048 run #4856 suppliers',
      '048 GRN tab mode setting',
    ]);
    const added = result.backfilled.find((b) => b.step === '047 supplier exception register')!;
    expect(added).toMatchObject({ table: 'supplier_mapping_exceptions', kind: 'added' });
    expect(added.rows).toBe(Number(c.po_rows) + Number(c.grn_rows));
    expect(result.backfilled.find((b) => b.step === '048 run #4856 GRN headers')!.rows).toBe(2);
  });

  it('a backup from after 047/048 restores as it is: no step runs again, a merged supplier listed before its target is fine', async () => {
    const { restoreFromPayload, collectBackupSnapshot } = await import('../db/restore.js');
    // A correction merged the sync-made record into a master record made after it (a higher id).
    const target = Number((await one<{ id: number }>(`INSERT INTO suppliers (supplier_code, supplier_name) VALUES ($1, $2) RETURNING id`,
      [`SUP-L${RUN}`, `Merge Target ${RUN}`])).id);
    const alias = Number((await one<{ id: number }>(
      `INSERT INTO suppliers (supplier_code, supplier_name, origin, verification_status) VALUES ($1, $2, 'SYNC_UNMATCHED', 'UNVERIFIED') RETURNING id`,
      [`SUP_M${RUN.slice(0, 5)}`, `Merged Alias ${RUN}`])).id);
    await query(`UPDATE suppliers SET verification_status = 'MERGED', is_active = FALSE, merged_into_supplier_id = $2 WHERE id = $1`, [alias, target]);
    const data = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;
    // The dump order puts the merged record first.
    data.suppliers.sort((a: Json, b: Json) => (String(a.id) === String(alias) ? -1 : String(b.id) === String(alias) ? 1 : 0));
    expect(String(data.suppliers[0].id)).toBe(String(alias));
    const register = data.supplier_mapping_exceptions.length;
    const result = await withTx((tx) => restoreFromPayload(tx, { data }));
    expect(result.backfilled).toEqual([]);
    expect(result.notInBackup).toEqual([]);
    expect(await one(`SELECT verification_status, merged_into_supplier_id::int AS m FROM suppliers WHERE id = $1`, [alias]))
      .toEqual({ verification_status: 'MERGED', m: target });
    expect(Number((await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM supplier_mapping_exceptions')).n)).toBe(register);
    expect(Number((await one<{ j: number }>('SELECT source_job_id AS j FROM grn_headers WHERE id = $1', [fx.grnRun1])).j)).toBe(4856);
  });

  it('orders a chain of merges parent first, and refuses a loop by name', async () => {
    const { orderSelfReferences } = await import('../db/restore.js');
    const rows = [{ id: 3, m: 2 }, { id: 1, m: null }, { id: 2, m: 1 }, { id: 4, m: 99 }];
    expect(orderSelfReferences('suppliers', rows, 'm').map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(() => orderSelfReferences('suppliers', [{ id: 1, m: 2 }, { id: 2, m: 1 }], 'm'))
      .toThrow('suppliers 1 is part of a loop of m references; this backup cannot be restored as it is.');
  });

  it('a restore that fails part-way leaves the database as it was', async () => {
    const { restoreFromPayload } = await import('../db/restore.js');
    const before = await one('SELECT (SELECT COUNT(*)::int FROM suppliers) AS s, (SELECT COUNT(*)::int FROM supplier_mapping_exceptions) AS e');
    const data = pre047(current);
    data.suppliers.push({ ...data.suppliers[0], id: 987654321, supplier_code: data.suppliers[0].supplier_code }); // duplicate code
    await expect(withTx((tx) => restoreFromPayload(tx, { data }))).rejects.toThrow();
    expect(await one('SELECT (SELECT COUNT(*)::int FROM suppliers) AS s, (SELECT COUNT(*)::int FROM supplier_mapping_exceptions) AS e')).toEqual(before);
  });

  it('finally puts back the data as it was before these restores', async () => {
    const { restoreFromPayload } = await import('../db/restore.js');
    const result = await withTx((tx) => restoreFromPayload(tx, { data: current }));
    expect(result.backfilled).toEqual([]);
    expect(await supplier(fx.syncMade)).toMatchObject({ origin: 'SYNC_UNMATCHED', verification_status: 'UNVERIFIED', source_job_id: null });
    expect(await register('po_id', fx.poSync)).toHaveLength(1);
  });
});
