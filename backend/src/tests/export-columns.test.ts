/**
 * Export of the chosen columns (Release 2, WP-COLS): GET /io/export/:dataset?columns=a,b
 *
 * A table's Export menu offers "visible columns" (the columns the user shows, in their order) and
 * "all columns" (the complete dataset, as every export wrote before). The server writes exactly
 * the columns asked for, in the order asked; an unknown column key is refused (422) naming the
 * allowed keys, before any file is written; without `columns` the export is complete.
 *
 * Real PGlite database, migrated and seeded from scratch (the seeded Super Admin is one user row).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let adminToken = '';
let DATASETS: Record<string, { columns: { key: string; header: string }[] }> = {};
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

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
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

/** The header row and data rows of an exported CSV (after the four context lines and the blank one). */
async function exportCsv(path: string): Promise<{ header: string[]; rows: string[][] }> {
  const res = await request(app).get(api(path)).set(auth(adminToken)).buffer(true).parse((r, cb) => {
    let data = '';
    r.setEncoding('utf8');
    r.on('data', (c: string) => { data += c; });
    r.on('end', () => cb(null, data));
  });
  expect(res.status, String(res.body)).toBe(200);
  const records = parseCsv(String(res.body).replace(/^﻿/, ''));
  const header = records[5]!;
  const rows = records.slice(6).filter((r) => r.length > 1 || r[0] !== '');
  return { header, rows };
}

const headersOf = (dataset: string, keys: string[]) =>
  keys.map((k) => DATASETS[dataset]!.columns.find((c) => c.key === k)!.header);

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  DATASETS = (await import('../modules/io/datasets.js')).DATASETS as typeof DATASETS;
  adminToken = (await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' })).body.data.accessToken as string;
}, 240_000);

afterAll(async () => { await closeDb?.(); });

describe('export: chosen columns', () => {
  it('po-lines with columns=po_no,item_code has a header of exactly those two', async () => {
    const { header } = await exportCsv('/io/export/po-lines?format=csv&columns=po_no,item_code');
    expect(header).toEqual(headersOf('po-lines', ['po_no', 'item_code']));
  });

  it("writes the columns in the order asked (the user's column order) with each row's values under them", async () => {
    const { header, rows } = await exportCsv('/io/export/users?format=csv&columns=employee_name,employee_id');
    expect(header).toEqual(headersOf('users', ['employee_name', 'employee_id']));
    const admin = rows.find((r) => r[1] === '10221');
    expect(admin, JSON.stringify(rows)).toBeDefined();
    expect(admin).toHaveLength(2);
    expect(admin![0]).not.toBe('');
  });

  it('a key named twice is written once', async () => {
    const { header } = await exportCsv('/io/export/users?format=csv&columns=employee_id,employee_id,designation');
    expect(header).toEqual(headersOf('users', ['employee_id', 'designation']));
  });

  it('without columns the header is the complete dataset, in dataset order (as before)', async () => {
    for (const dataset of ['po-lines', 'users', 'items']) {
      const { header } = await exportCsv(`/io/export/${dataset}?format=csv`);
      expect(header).toEqual(DATASETS[dataset]!.columns.map((c) => c.header));
    }
    // An empty value is the same as leaving it out.
    const { header } = await exportCsv('/io/export/users?format=csv&columns=');
    expect(header).toEqual(DATASETS.users!.columns.map((c) => c.header));
  });

  it('refuses an unknown column key with 422, naming it and the allowed keys', async () => {
    const res = await request(app).get(api('/io/export/po-lines?format=csv&columns=po_no,password_hash')).set(auth(adminToken));
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toContain('password_hash');
    const issue = (res.body.error.issues as { field: string; message: string }[]).find((i) => i.field === 'columns');
    expect(issue?.message).toContain('po_no');
    expect(issue?.message).toContain('item_code');
  });

  it('an Excel export of one chosen column is a valid workbook', async () => {
    const res = await request(app).get(api('/io/export/users?format=xlsx&columns=employee_id')).set(auth(adminToken))
      .buffer(true).parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Buffer);
    const ws = wb.worksheets[0]!;
    expect(ws.getRow(6).getCell(1).value).toBe(headersOf('users', ['employee_id'])[0]);
    expect(ws.getRow(6).getCell(2).value ?? null).toBeNull();
  });
});
