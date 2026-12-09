/**
 * Job Work reference-code exporter against the TEST spreadsheet ONLY (package p3-jw).
 *
 * Skipped unless JW_EXPORT_TEST_KEY_FILE names a service-account key file. The real Google
 * client is wrapped in a guard that exposes exactly five calls (spreadsheets.get, batchUpdate,
 * values.get/append/update) and refuses every spreadsheet id except the TEST spreadsheet
 * 15qRmFY4rKenp40Nk4h_MQND3na2aqdaSCvpAr5jy0uM, so by construction nothing else can be written.
 * GOOGLE_SERVICE_ACCOUNT_KEY_FILE is not set: no other module of the ERP gets a Google key.
 *
 *   JW_EXPORT_TEST_KEY_FILE=<key path> npx vitest run src/tests/job-work-export-testsheet.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { google } from 'googleapis';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE;

const TEST_ID = '15qRmFY4rKenp40Nk4h_MQND3na2aqdaSCvpAr5jy0uM';
const KEY = process.env.JW_EXPORT_TEST_KEY_FILE;
const TAB = `ERP JW Reference Codes (p3-jw proof ${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')})`;

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let query: Q;
let closeDb: () => Promise<void>;
const calls: string[] = [];

function guarded(real: ReturnType<typeof google.sheets>) {
  const check = (p: { spreadsheetId?: string }, what: string) => {
    if (!p || p.spreadsheetId !== TEST_ID) throw new Error(`GUARD: ${what} refused for spreadsheet ${p?.spreadsheetId}`);
    calls.push(what);
  };
  return {
    spreadsheets: {
      get: (p: { spreadsheetId: string; fields?: string }) => { check(p, 'get'); return real.spreadsheets.get(p); },
      batchUpdate: (p: { spreadsheetId: string; requestBody: unknown }) => { check(p, 'batchUpdate'); return real.spreadsheets.batchUpdate(p as never); },
      values: {
        get: (p: { spreadsheetId: string; range: string }) => { check(p, 'values.get'); return real.spreadsheets.values.get(p); },
        append: (p: { spreadsheetId: string; range: string; valueInputOption: string; insertDataOption: string; requestBody: { values: unknown[][] } }) => { check(p, 'values.append'); return real.spreadsheets.values.append(p); },
        update: (p: { spreadsheetId: string; range: string; valueInputOption: string; requestBody: { values: unknown[][] } }) => { check(p, 'values.update'); return real.spreadsheets.values.update(p); },
      },
    },
  };
}

describe.skipIf(!KEY)('reference-code exporter on the TEST spreadsheet', () => {
  let client: ReturnType<typeof guarded>;
  beforeAll(async () => {
    const { ensureStorageDirs } = await import('../config/env.js');
    const { runMigrations } = await import('../db/migrate.js');
    const { seedSystem } = await import('../db/seed.js');
    const { getDatabase, closeDatabase } = await import('../db/driver.js');
    const db = await import('../db/index.js');
    ensureStorageDirs();
    const conn = await getDatabase();
    closeDb = closeDatabase;
    query = db.query as Q;
    await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
    await conn.query('CREATE SCHEMA public');
    await runMigrations({ silent: true });
    await seedSystem();
    await query(`INSERT INTO jw_fms_outward (dc_no, unique_code, sr_no, entry_date, department, process_name, vendor_name, item_name, qty_nos, weight_kg)
                 VALUES ('DC-TEST', 'DC-TEST-1', 1, '2026-11-30', 'Production', 'Plating', 'TEST PLATER', 'Test terminal', 100, 200)`);
    await query(`INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, category, item_name, outward_qty, uom)
                 VALUES ('JW-TEST/26-27', '2026-11-30', 'TEST MOULDER', 'Plastic Job Work', 'Test granules', 125, 'Kg')`);
    const { planRefCodeBackfill, applyRefCodeBackfill } = await import('../modules/job-work/refcodes.js');
    await db.withTransaction(async (tx) => applyRefCodeBackfill(tx, { name: 'test' }, (await planRefCodeBackfill(tx)).selectionHash));
    for (const [key, value] of [['jobwork.ref_code_export.enabled', true], ['google_sync.enabled', true], ['jobwork.ref_code_export.spreadsheet_id', TEST_ID], ['jobwork.ref_code_export.tab', TAB]] as const) {
      await query("INSERT INTO app_settings (key, value, description) VALUES ($1, $2::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [key, JSON.stringify(value)]);
    }
    const auth = new google.auth.GoogleAuth({ keyFile: KEY, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    client = guarded(google.sheets({ version: 'v4', auth }));
    const exp = await import('../modules/job-work/refcode-export.js');
    exp.__setRefCodeExportClientForTests(client);
  }, 180_000);

  afterAll(async () => { await closeDb?.(); });

  it('the guard refuses any other spreadsheet before reaching Google', async () => {
    expect(() => client.spreadsheets.values.append({ spreadsheetId: '1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8', range: 'A1', valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: [] } }))
      .toThrow(/GUARD/);
  });

  it('creates its own tab, appends each code once, and a second run appends nothing', async () => {
    const exp = await import('../modules/job-work/refcode-export.js');
    const first = await exp.exportRefCodes({ name: 'test' }, { dryRun: false });
    expect(first.rows).toBe(2);
    expect(first.createdTab).toBe(true);
    const second = await exp.exportRefCodes({ name: 'test' }, { dryRun: false });
    expect(second.rows).toBe(0);
    const read = await client.spreadsheets.values.get({ spreadsheetId: TEST_ID, range: `'${TAB}'!A1:P10` });
    const values = (read.data.values ?? []) as string[][];
    expect(values[0]![0]).toBe('Reference Code');
    expect(values.slice(1).map((r) => r[0]).sort()).toEqual(['DC-TEST-1', 'JW-TEST/26-27']);
    const marked = await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM jw_ref_codes WHERE exported_at IS NOT NULL');
    expect(marked[0]!.n).toBe(2);
    expect(calls.every((c) => ['get', 'batchUpdate', 'values.update', 'values.append', 'values.get'].includes(c))).toBe(true);
    console.log(`TEST spreadsheet tab written: "${TAB}"; calls: ${calls.join(', ')}; range ${first.updatedRange}`);
  }, 120_000);
});
