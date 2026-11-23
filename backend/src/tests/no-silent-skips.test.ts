import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_API_KEY = 'TEST_KEY_NOT_REAL';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

vi.mock('googleapis', () => {
  class FakeGoogleAuth {
    constructor(readonly options: unknown) {}
  }
  const sheets = () => ({
    spreadsheets: { values: { get: async () => ({ data: { values: [] } }) } },
  });
  return { google: { auth: { GoogleAuth: FakeGoogleAuth }, sheets } };
});
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    constructor(readonly options: unknown) {}
  },
}));

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let closeDb: () => Promise<void>;
let query: Q;
let engine: Engine;

const sync = (sheet: string, grid: string[][]) =>
  engine.runSync({ trigger: 'MANUAL', sheets: [sheet], reader: async (name) => (name === sheet ? grid : []) });

const openIssues = (sheet: string) =>
  query<{ row_number: number; error_code: string; error_message: string; column_name: string; business_key: string }>(
    `SELECT row_number, error_code, error_message, column_name, business_key FROM google_sync_errors
      WHERE sheet_name = $1 AND resolved_at IS NULL ORDER BY row_number, error_code`,
    [sheet],
  );

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  engine = await import('../modules/google-sync/engine.js');

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;

  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
});

afterAll(async () => {
  if (closeDb) await closeDb();
});

describe('No-Silent-Skips: PO and Indent row validation', () => {
  it('does NOT silently skip a PO row with missing or zero PO quantity, but records REQUIRED_FIELD_MISSING', async () => {
    const grid = [
      ['Indent No.', 'Indent Type', 'Date', 'Time', 'PO No', 'PO Type', 'Item Code', 'Item Description', 'Item Specification', 'Indent Qty', 'PO Qty', 'UOM', 'Rate/pc', 'Discount %', 'Final Rate/pc', 'Amount', 'Supplier Name'],
      ['', '', '', '', 'Z/PO/TEST/001', 'Consumable', 'ITEM-BLK-QTY', 'Item with blank qty', '', '', '', 'NOS', '10.00', '0', '10.00', '0', 'Test Supplier'],
      ['', '', '', '', 'Z/PO/TEST/002', 'Consumable', 'ITEM-ZERO-QTY', 'Item with zero qty', '', '', '0', 'NOS', '10.00', '0', '10.00', '0', 'Test Supplier'],
    ];

    const result = await sync('Purchase Order', grid);
    const sheet = result.sheets.find((s) => s.sheet === 'Purchase Order')!;

    expect(sheet.rejected).toBe(2);
    expect(sheet.skipped).toBe(0);

    const errors = await openIssues('Purchase Order');
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors.some((e) => e.error_code === 'REQUIRED_FIELD_MISSING' && e.column_name === 'PO Qty' && e.business_key?.includes('Z/PO/TEST/001'))).toBe(true);
    expect(errors.some((e) => e.error_code === 'REQUIRED_FIELD_MISSING' && e.column_name === 'PO Qty' && e.business_key?.includes('Z/PO/TEST/002'))).toBe(true);
  });

  it('does NOT silently skip an Indent row with missing quantity, but records REQUIRED_FIELD_MISSING', async () => {
    const grid = [
      ['Indent No', 'Indent Type', 'Date', 'Time', 'Item Code', 'Item Description', 'Item Specification', 'Indent Qty', 'UOM', 'Department', 'Cost Centre', 'Remarks'],
      ['Z/IND/TEST/001', 'Consumable', '2026-11-20', '10:00:00', 'ITEM-IND-BLK', 'Test Item', '', '', 'NOS', '', '', ''],
    ];

    const result = await sync('Purchase Indent', grid);
    const sheet = result.sheets.find((s) => s.sheet === 'Purchase Indent')!;

    expect(sheet.rejected).toBe(1);
    expect(sheet.skipped).toBe(0);

    const errors = await openIssues('Purchase Indent');
    expect(errors.some((e) => e.error_code === 'REQUIRED_FIELD_MISSING' && e.column_name === 'Indent Qty')).toBe(true);
  });

  it('treats a PO-tab row with an indent number and no PO number as an indent line waiting for its PO, not an error', async () => {
    const grid = [
      ['Indent No.', 'Indent Type', 'Date', 'Time', 'PO No', 'PO Type', 'Item Code', 'Item Description', 'Item Specification', 'Indent Qty', 'PO Qty', 'UOM', 'Rate/pc', 'Discount %', 'Final Rate/pc', 'Amount', 'Supplier Name'],
      ['ZI/SS/9001', 'Consumable', '2026-11-20', '', '', '', 'ITEM-AWAITING-PO', 'Waiting for its PO', '', '5', '', 'NOS', '', '', '', '', ''],
      ['', '', '', '', '', '', 'ITEM-NO-DOCUMENT', 'Neither indent nor PO number', '', '', '3', 'NOS', '', '', '', '', ''],
    ];

    const result = await sync('Purchase Order', grid);
    const sheet = result.sheets.find((s) => s.sheet === 'Purchase Order')!;

    expect(sheet.skipped).toBe(1);
    expect(sheet.rejected).toBe(1);
    const errors = await openIssues('Purchase Order');
    expect(errors.some((e) => e.business_key === 'ITEM-AWAITING-PO')).toBe(false);
    expect(errors.some((e) => e.error_code === 'REQUIRED_FIELD_MISSING' && e.column_name === 'PO No' && e.business_key === 'ITEM-NO-DOCUMENT')).toBe(true);
  });

  it('cleanly skips completely unpopulated spreadsheet rows', async () => {
    const grid = [
      ['Indent No.', 'Indent Type', 'Date', 'Time', 'PO No', 'PO Type', 'Item Code', 'Item Description', 'Item Specification', 'Indent Qty', 'PO Qty', 'UOM', 'Rate/pc', 'Discount %', 'Final Rate/pc', 'Amount', 'Supplier Name'],
      ['', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
      ['', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
    ];

    const result = await sync('Purchase Order', grid);
    const sheet = result.sheets.find((s) => s.sheet === 'Purchase Order')!;

    expect(sheet.rejected).toBe(0);
    expect(sheet.skipped).toBe(2);
  });
});
