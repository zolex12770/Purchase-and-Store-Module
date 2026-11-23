/**
 * Integration tests — the master-data import (Admin > Import/Export), P0 audit 2026-11.
 *
 *   1. A blank cell, or a column the file leaves out, keeps the saved value on update: it
 *      wrote '' (or no lookup) over it, and '' into Standard Rate, which a number refuses,
 *      so the whole import failed. A new record takes the column's default (no rate; a
 *      supplier's country India and currency INR).
 *   2. New suppliers are imported with the next SUP-#### code, as the supplier screen gives
 *      one: supplier_code is required and has no default, so every new supplier failed. A
 *      code already in use in another letter case is passed over.
 *   3. Two commits of one preview: the preview is claimed inside the commit, so the second
 *      is refused with a plain message and nothing is imported twice.
 *   4. The error report shows the value a file had under another name of the column
 *      (Cost Center, Rate): its Original Value was blank.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Set to a job id, the commit's status check (before its transaction) reads that job as
 * still a preview, as a commit does that read it before another commit of it finished.
 * PGlite runs one statement or transaction at a time, so two requests sent together in a
 * test seldom both pass that check before either commits; under real load, or on a
 * PostgreSQL server, they can.
 */
const staleRead = vi.hoisted(() => ({ jobId: 0 }));
vi.mock('../db/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db/index.js')>();
  const queryOne = (async (sql: string, params?: unknown[]) => {
    const row = await real.queryOne<Record<string, unknown>>(sql, params);
    if (row && staleRead.jobId && sql === 'SELECT * FROM import_jobs WHERE id = $1' && Number(params?.[0]) === staleRead.jobId) {
      return { ...row, status: 'PREVIEW' };
    }
    return row;
  }) as typeof real.queryOne;
  return { ...real, queryOne };
});

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_API_KEY = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';

const PASSWORD = 'Import@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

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

  let token = await signIn('10221', ['Admin@12345', PASSWORD]);
  const me = await request(app).get(api('/auth/me')).set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post(api('/auth/change-password')).set(auth(token)).send({ currentPassword: 'Admin@12345', newPassword: PASSWORD });
    token = await signIn('10221', [PASSWORD]);
  }
  adminToken = token;
});

afterAll(async () => {
  await closeDb?.();
});

const csv = (lines: string[]) => Buffer.from(lines.join('\r\n'), 'utf8');
const preview = (entity: string, lines: string[]) =>
  request(app).post(api(`/io/import/${entity}/preview`)).set(auth(adminToken)).attach('file', csv(lines), `${entity}.csv`);
const commit = (jobId: number, mode: 'STRICT' | 'PARTIAL' = 'STRICT') =>
  request(app).post(api(`/io/import/${jobId}/commit`)).set(auth(adminToken)).send({ mode });

/** Previews and commits a file that must import cleanly; answers the commit's counts. */
async function importFile(entity: string, lines: string[]): Promise<{ inserted: number; updated: number }> {
  const job = await preview(entity, lines);
  expect(job.status, JSON.stringify(job.body)).toBe(201);
  expect(job.body.data.invalidRows, JSON.stringify(job.body.data.preview)).toBe(0);
  const done = await commit(job.body.data.jobId as number);
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return { inserted: done.body.data.inserted, updated: done.body.data.updated };
}

/* ── 1. A blank cell never clears a saved value ─────────────────────────────── */

describe('a blank cell or a missing column in an import', () => {
  const itemOf = async (code: string) => {
    const [row] = await query<{ item_description: string; hsn_code: string; item_specification: string; standard_rate: string | null; uom: string | null }>(
      `SELECT i.item_description, i.hsn_code, i.item_specification, i.standard_rate, u.code AS uom
         FROM items i LEFT JOIN lookups u ON u.id = i.uom_id
        WHERE i.item_code = $1 AND i.deleted_at IS NULL`,
      [code],
    );
    return row ? { ...row, standard_rate: row.standard_rate === null ? null : Number(row.standard_rate) } : row;
  };
  const header = 'Item Code,Item Description,HSN Code,Item Specification,Standard Rate,UOM';

  it('says so where the import is explained', async () => {
    const catalogue = await request(app).get(api('/io/import')).set(auth(adminToken));
    expect(catalogue.status).toBe(200);
    expect(catalogue.body.data.note).toContain('A blank cell, or a column left out of the file, never clears a saved value');
  });

  it('items: keeps the saved value on update; a new item with no rate is saved without one', async () => {
    expect(await importFile('items', [
      header,
      'IMP-BLANK-1,Brass terminal,8536,Tin plated,12.5,NOS',
      // A blank rate on a new item: '' into the number column failed the whole import.
      'IMP-BLANK-2,Copper lug,,,,',
    ])).toEqual({ inserted: 2, updated: 0 });
    expect(await itemOf('IMP-BLANK-1')).toEqual({
      item_description: 'Brass terminal', hsn_code: '8536', item_specification: 'Tin plated', standard_rate: 12.5, uom: 'NOS',
    });
    expect(await itemOf('IMP-BLANK-2')).toEqual({
      item_description: 'Copper lug', hsn_code: '', item_specification: '', standard_rate: null, uom: null,
    });

    // Blank cells: only the description changes (the HSN code, specification, rate and
    // unit were wiped, and the blank rate failed the import).
    expect(await importFile('items', [header, 'IMP-BLANK-1,Brass terminal 6 mm,,,,'])).toEqual({ inserted: 0, updated: 1 });
    expect(await itemOf('IMP-BLANK-1')).toEqual({
      item_description: 'Brass terminal 6 mm', hsn_code: '8536', item_specification: 'Tin plated', standard_rate: 12.5, uom: 'NOS',
    });

    // Columns left out of the file: the same.
    expect(await importFile('items', ['Item Code,Item Description', 'IMP-BLANK-1,Brass terminal 8 mm'])).toEqual({ inserted: 0, updated: 1 });
    expect(await itemOf('IMP-BLANK-1')).toEqual({
      item_description: 'Brass terminal 8 mm', hsn_code: '8536', item_specification: 'Tin plated', standard_rate: 12.5, uom: 'NOS',
    });

    // A filled cell still changes its value.
    expect(await importFile('items', ['Item Code,Item Description,Standard Rate,UOM', 'IMP-BLANK-1,Brass terminal 8 mm,14,KG']))
      .toEqual({ inserted: 0, updated: 1 });
    expect(await itemOf('IMP-BLANK-1')).toMatchObject({ hsn_code: '8536', standard_rate: 14, uom: 'KG' });
  });

  it('users: a blank designation keeps the saved one', async () => {
    const head = 'Employee ID,Employee Name,Designation';
    expect(await importFile('users', [head, 'IMP-USER-1,Import user,Store keeper'])).toEqual({ inserted: 1, updated: 0 });
    expect(await importFile('users', [head, 'IMP-USER-1,Import user renamed,'])).toEqual({ inserted: 0, updated: 1 });
    expect(await query(`SELECT employee_name, designation, is_active FROM users WHERE employee_id = 'IMP-USER-1'`))
      .toEqual([{ employee_name: 'Import user renamed', designation: 'Store keeper', is_active: false }]);
  });
});

/* ── 2. New suppliers are given the next supplier code ──────────────────────── */

describe('new suppliers in an import', () => {
  it('are given the next supplier code, passing over one in use in another letter case; a blank cell keeps a saved detail', async () => {
    const [top] = await query<{ n: string | null }>(
      `SELECT MAX(CAST(substring(supplier_code FROM 'SUP-([0-9]+)$') AS INTEGER)) AS n
         FROM suppliers WHERE supplier_code ~ '^SUP-[0-9]+$'`,
    );
    const base = Number(top?.n ?? 0);
    const code = (n: number) => `SUP-${String(base + n).padStart(4, '0')}`;

    // One supplier saved on the screen, which numbers it, and one whose code is the next
    // number in lower case.
    const saved = await request(app).post(api('/suppliers')).set(auth(adminToken))
      .send({ supplierName: 'Import Existing Traders', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body.data.supplier_code).toBe(code(1));
    const lower = await request(app).post(api('/suppliers')).set(auth(adminToken))
      .send({ supplierCode: code(2).toLowerCase(), supplierName: 'Import Lower Case Code Co' });
    expect(lower.status, JSON.stringify(lower.body)).toBe(201);

    expect(await importFile('suppliers', [
      'Supplier Name,City,Country,Currency,Payment Terms',
      'Import Existing Traders,,,,',
      'Import New Supplier A,Mumbai,,,NET45',
      'Import New Supplier B,,,,',
    ])).toEqual({ inserted: 2, updated: 1 });

    expect(await query(
      `SELECT supplier_name, supplier_code, city, country, currency_code, payment_terms
         FROM suppliers WHERE supplier_name LIKE 'Import %' AND deleted_at IS NULL ORDER BY id`,
    )).toEqual([
      { supplier_name: 'Import Existing Traders', supplier_code: code(1), city: 'Pune', country: 'India', currency_code: 'INR', payment_terms: 'NET30' },
      { supplier_name: 'Import Lower Case Code Co', supplier_code: code(2).toLowerCase(), city: '', country: 'India', currency_code: 'INR', payment_terms: '' },
      { supplier_name: 'Import New Supplier A', supplier_code: code(3), city: 'Mumbai', country: 'India', currency_code: 'INR', payment_terms: 'NET45' },
      { supplier_name: 'Import New Supplier B', supplier_code: code(4), city: '', country: 'India', currency_code: 'INR', payment_terms: '' },
    ]);

    // The screen numbers the next supplier after them.
    const next = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({ supplierName: 'Import After Traders' });
    expect(next.status).toBe(201);
    expect(next.body.data.supplier_code).toBe(code(5));
  });
});

/* ── 3. Two commits of one preview ──────────────────────────────────────────── */

describe('two commits of one preview', () => {
  const header = 'Item Code,Item Description';
  const ALREADY = 'This import has already been committed, so it was not imported a second time.';
  const importsLogged = async (jobId: number) =>
    (await query(`SELECT id FROM audit_logs WHERE action = 'IMPORT' AND entity = 'items' AND entity_id::text = $1`, [String(jobId)])).length;

  beforeAll(async () => {
    expect(await importFile('items', [header, 'IMP-RACE-1,Race item one', 'IMP-RACE-2,Race item two'])).toEqual({ inserted: 2, updated: 0 });
  });

  it('sent together (a double click, two tabs): one imports the file and the other is refused', async () => {
    const job = await preview('items', [header, 'IMP-RACE-1,Race item one renamed', 'IMP-RACE-2,Race item two renamed']);
    expect(job.status).toBe(201);
    const jobId = job.body.data.jobId as number;

    const both = await Promise.all([commit(jobId), commit(jobId)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 422]);
    expect(both.find((r) => r.status === 422)!.body.error.message).toBe(ALREADY);
    // A later commit is refused the same way.
    const again = await commit(jobId);
    expect(again.status).toBe(422);
    expect(again.body.error.message).toBe(ALREADY);

    expect(await query('SELECT status, inserted_rows, updated_rows FROM import_jobs WHERE id = $1', [jobId]))
      .toEqual([{ status: 'COMMITTED', inserted_rows: 0, updated_rows: 2 }]);
    expect(await importsLogged(jobId)).toBe(1);
    expect(await query(`SELECT item_description FROM items WHERE item_code LIKE 'IMP-RACE-%' ORDER BY item_code`))
      .toEqual([{ item_description: 'Race item one renamed' }, { item_description: 'Race item two renamed' }]);
  });

  it('one that read the preview before the other had finished is refused where the rows are written, and writes nothing', async () => {
    const job = await preview('items', [header, 'IMP-RACE-1,Race item one again']);
    expect(job.status).toBe(201);
    const jobId = job.body.data.jobId as number;
    expect((await commit(jobId)).status).toBe(200);
    await query(`UPDATE items SET item_description = 'Changed after the import' WHERE item_code = 'IMP-RACE-1'`);

    // Its status check saw a preview, so it went on to the transaction; it wrote the rows
    // again (over the later change) and logged a second import.
    staleRead.jobId = jobId;
    try {
      const second = await commit(jobId);
      expect(second.status).toBe(422);
      expect(second.body.error.message).toBe(ALREADY);
    } finally {
      staleRead.jobId = 0;
    }
    expect(await query(`SELECT item_description FROM items WHERE item_code = 'IMP-RACE-1'`))
      .toEqual([{ item_description: 'Changed after the import' }]);
    expect(await query('SELECT status, updated_rows FROM import_jobs WHERE id = $1', [jobId])).toEqual([{ status: 'COMMITTED', updated_rows: 1 }]);
    expect(await importsLogged(jobId)).toBe(1);
  });
});

/* ── 4. The error report ────────────────────────────────────────────────────── */

describe('the import error report', () => {
  it("shows the value a file had under another of the column's names", async () => {
    const job = await preview('items', [
      'Item Code,item Description,Cost Center,Rate,Uom',
      'IMP-ERR-1,Alias header item,No Such Centre,abc,NOS',
    ]);
    expect(job.status).toBe(201);
    expect(job.body.data).toMatchObject({ validRows: 0, invalidRows: 1 });

    const report = await request(app).get(api(`/io/import/${job.body.data.jobId}/errors.csv`)).set(auth(adminToken));
    expect(report.status).toBe(200);
    expect(report.text.replace(/^﻿/, '').split('\r\n')).toEqual([
      'Row,Column,Problem,Original Value',
      '2,Cost Centre,"""No Such Centre"" does not exist in the cost centre master. Create it first, or correct the spelling.",No Such Centre',
      '2,Standard Rate,"""abc"" is not a valid number.",abc',
    ]);
  });
});
