/**
 * p2-sec: the Item Master prune safety valve (audit SYNC-01; job #4988 soft-deleted 1,862 items).
 *
 *   1. A small change is applied: an item the tab no longer lists is switched off when ERP
 *      records or stock refer to it (any table's foreign key, not only five), removed otherwise,
 *      and each one is audited.
 *   2. A run that would switch off or remove more than google_sync.item_prune_max_count items or
 *      more than google_sync.item_prune_max_pct percent of the active items, or whose tab lists
 *      fewer than 95 % of the codes the last applied run listed, changes nothing and records an
 *      ITEM_PRUNE_BLOCKED issue. A scheduled run never applies it.
 *   3. A sync administrator approves it explicitly (a manual run with approveItemPrune and the
 *      typed confirmation): it is applied, audited, and the issue is closed naming who approved.
 *   4. Items created in the ERP, and codes on rows that were not applied, are never removed.
 *
 * Every run passes its own reader: nothing here reads Google.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';
process.env.GOOGLE_SHEET_ID = 'TEST_INBOUND_SHEET_NOT_REAL';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Engine = typeof import('../modules/google-sync/engine.js');
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let engine: Engine;
let adminToken = '';
let adminId = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const SHEET = 'Item Master';
const HEADER = ['Item Code', 'Item Description', 'Unit'];
const code = (n: number) => `TPR-${String(n).padStart(3, '0')}`;
const rows = (codes: string[]) => [HEADER, ...codes.map((c) => [c, `Prune test item ${c}`, 'Nos'])];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => code(from + i));
const ALL = range(1, 100);

const ADMIN = () => ({ userId: adminId, employeeId: '10221', name: 'Test Admin' });
const sync = (grid: string[][], opts: Partial<Parameters<Engine['runSync']>[0]> = {}) =>
  engine.runSync({ trigger: 'MANUAL', sheets: [SHEET], reader: async (name) => (name === SHEET ? grid : []), actor: ADMIN(), ...opts });

const live = async () => (await query<{ item_code: string; is_active: boolean }>(
  `SELECT item_code, is_active FROM items WHERE item_code LIKE 'TPR-%' AND deleted_at IS NULL ORDER BY item_code`,
));
const activeCodes = async () => (await live()).filter((r) => r.is_active).map((r) => r.item_code);
const openBlocked = () => query<Json>(
  `SELECT * FROM google_sync_errors WHERE sheet_name = $1 AND error_code = 'ITEM_PRUNE_BLOCKED' AND resolved_at IS NULL`, [SHEET],
);
const itemId = async (c: string) => Number((await query<{ id: string }>(
  `SELECT id FROM items WHERE item_code = $1 AND deleted_at IS NULL`, [c],
))[0]!.id);
const setSetting = (key: string, value: unknown) => query(
  `INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  [key, JSON.stringify(value)],
);

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  engine = await import('../modules/google-sync/engine.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  query = db.query as Q;
  // A database of its own: the limits are shares of every active item.
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  const login = await request(app).post('/api/v1/auth/login').send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = login.body.data.accessToken;
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
});

afterAll(async () => {
  await closeDb?.();
});

describe('the Item Master prune', () => {
  it('seeds its limits: 5 % and 50 items', async () => {
    const s = await query<{ key: string; value: unknown }>(
      `SELECT key, value FROM app_settings WHERE key LIKE 'google_sync.item_prune_%' ORDER BY key`,
    );
    expect(s).toEqual([
      { key: 'google_sync.item_prune_max_count', value: 50 },
      { key: 'google_sync.item_prune_max_pct', value: 5 },
    ]);
  });

  it('a first run lists every code and removes nothing', async () => {
    const r = await sync(rows(ALL));
    expect(r.status).toBe('SUCCESS');
    expect(r.sheets[0]).toMatchObject({ inserted: 100, itemCodesListed: 100, itemPrune: { status: 'NONE', deactivated: 0, softDeleted: 0 } });
    expect(await activeCodes()).toEqual(ALL);
  });

  it('a small change is applied: referenced items (any foreign key, or stock) are switched off, the rest removed, each audited', async () => {
    // TPR-001 is named by a Job Work challan only (a table the old check did not look at),
    // TPR-002 holds stock, TPR-003 nothing.
    await query(
      `INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, item_id, item_name, outward_qty)
       VALUES ('JW-PRUNE-1', DATE '2026-11-20', 'Prune vendor', $1, 'Prune item', 5)`,
      [await itemId(code(1))],
    );
    await query(`UPDATE items SET live_stock_qty = 7 WHERE item_code = $1`, [code(2)]);
    const r = await sync(rows(range(4, 100)));
    expect(r.sheets[0]!.itemPrune).toMatchObject({ status: 'APPLIED', deactivated: 2, softDeleted: 1, activeBefore: 100 });
    expect(await live()).toEqual(expect.arrayContaining([
      { item_code: code(1), is_active: false }, { item_code: code(2), is_active: false },
    ]));
    expect((await live()).map((l) => l.item_code)).not.toContain(code(3));
    const audits = await query<{ action: string; entity_label: string; message: string }>(
      `SELECT action, entity_label, message FROM audit_logs WHERE entity = 'item' AND entity_label = ANY($1::text[]) ORDER BY entity_label`,
      [[code(1), code(2), code(3)]],
    );
    expect(audits.map((a) => `${a.action} ${a.entity_label}`)).toEqual([`UPDATE ${code(1)}`, `UPDATE ${code(2)}`, `DELETE ${code(3)}`]);
    expect(audits[0]!.message).toMatch(/switched off by sync run #\d+: the Item Master tab no longer lists it/);
    expect(await openBlocked()).toEqual([]);
    // Listed again: the two switched off come back; the removed one is created again (as before).
    const back = await sync(rows(ALL));
    expect(back.sheets[0]).toMatchObject({ inserted: 1, itemPrune: { status: 'NONE', reactivated: 2 } });
    expect(await activeCodes()).toEqual(ALL);
  });

  it('a truncated tab (10 of 100 codes) changes nothing and records one BLOCKED issue; a scheduled run never applies it', async () => {
    const truncated = rows(range(1, 10));
    const r = await sync(truncated);
    expect(r.sheets[0]!.itemPrune).toMatchObject({ status: 'BLOCKED', deactivated: 0, softDeleted: 0, activeBefore: 100 });
    const reasons = r.sheets[0]!.itemPrune!.reasons!.join(' | ');
    expect(reasons).toMatch(/90 items, more than the limit of 50/);
    expect(reasons).toMatch(/90% of the 100 active items, more than the limit of 5%/);
    expect(reasons).toMatch(/lists 10 item codes, fewer than 95% of the 100/);
    expect(await activeCodes()).toEqual(ALL);
    const [issue, ...more] = await openBlocked();
    expect(more).toEqual([]);
    expect(issue).toMatchObject({ severity: 'ERROR', business_key: 'ITEM_MASTER_PRUNE' });
    expect(issue!.error_message).toMatch(/nothing was changed/);
    expect(issue!.incoming_value.wouldRemove).toHaveLength(90);

    // Scheduled, even with the approval flag: held back again, still one open issue.
    const scheduled = await sync(truncated, { trigger: 'SCHEDULED', approveItemPrune: true });
    expect(scheduled.sheets[0]!.itemPrune!.status).toBe('BLOCKED');
    expect(await activeCodes()).toEqual(ALL);
    expect(await openBlocked()).toHaveLength(1);
  });

  it('the approval needs sync.admin and the typed confirmation', async () => {
    const res = await request(app).post('/api/v1/google-sync/run').set(auth(adminToken)).send({ sheets: [SHEET], approveItemPrune: true });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error)).toMatch(/APPROVE ITEM PRUNE/);
    const { ITEM_PRUNE_CONFIRMATION } = await import('../modules/google-sync/routes.js');
    expect(ITEM_PRUNE_CONFIRMATION).toBe('APPROVE ITEM PRUNE');
  });

  it('approved by a sync administrator, the held-back prune is applied, audited, and the issue closed naming them', async () => {
    const r = await sync(rows(range(1, 10)), { approveItemPrune: true });
    expect(r.sheets[0]!.itemPrune).toMatchObject({ status: 'APPROVED', softDeleted: 90, deactivated: 0 });
    expect(await activeCodes()).toEqual(range(1, 10));
    expect(await openBlocked()).toEqual([]);
    const [closed] = await query<{ resolution: string; resolved_by: string }>(
      `SELECT resolution, resolved_by FROM google_sync_errors WHERE error_code = 'ITEM_PRUNE_BLOCKED' ORDER BY id DESC LIMIT 1`,
    );
    expect(closed!.resolution).toMatch(/^Approved by Test Admin and applied by sync run #\d+: 0 switched off, 90 removed\.$/);
    expect(Number(closed!.resolved_by)).toBe(adminId);
    const [approval] = await query<Json>(
      `SELECT actor_user_id, message, after_data FROM audit_logs WHERE action = 'APPROVE' AND entity_label = 'Item Master prune' ORDER BY id DESC LIMIT 1`,
    );
    expect(Number(approval!.actor_user_id)).toBe(adminId);
    expect(approval!.after_data.removed).toHaveLength(90);
    // Back to all 100 for the next tests.
    await sync(rows(ALL));
    expect(await activeCodes()).toEqual(ALL);
  });

  it('each limit holds back on its own, and the settings are read at every run', async () => {
    const without3 = rows(range(4, 100)); // 97 of 100 codes: the 95 % rule passes
    try {
      await setSetting('google_sync.item_prune_max_pct', 2);
      let r = await sync(without3);
      expect(r.sheets[0]!.itemPrune).toMatchObject({ status: 'BLOCKED' });
      expect(r.sheets[0]!.itemPrune!.reasons).toEqual([expect.stringMatching(/3% of the 100 active items, more than the limit of 2%/)]);
      await setSetting('google_sync.item_prune_max_pct', 5);
      await setSetting('google_sync.item_prune_max_count', 2);
      r = await sync(without3);
      expect(r.sheets[0]!.itemPrune!.reasons).toEqual([expect.stringMatching(/3 items, more than the limit of 2 /)]);
      expect(await activeCodes()).toEqual(ALL);
      expect(await openBlocked()).toHaveLength(1);
      // The 95 % rule alone: limits out of the way, 94 of the 100 codes.
      await setSetting('google_sync.item_prune_max_count', 1000);
      await setSetting('google_sync.item_prune_max_pct', 100);
      r = await sync(rows(range(7, 100)));
      expect(r.sheets[0]!.itemPrune!.reasons).toEqual([expect.stringMatching(/lists 94 item codes, fewer than 95% of the 100/)]);
      // Back to the defaults: 3 of 100 is within them, applied; the open issue is closed (no longer reported).
      await setSetting('google_sync.item_prune_max_count', 50);
      await setSetting('google_sync.item_prune_max_pct', 5);
      r = await sync(without3);
      expect(r.sheets[0]!.itemPrune).toMatchObject({ status: 'APPLIED', deactivated: 2, softDeleted: 1 });
      expect(await openBlocked()).toEqual([]);
    } finally {
      await setSetting('google_sync.item_prune_max_count', 50);
      await setSetting('google_sync.item_prune_max_pct', 5);
      await sync(rows(ALL));
    }
    expect(await activeCodes()).toEqual(ALL);
  });

  it('items created in the ERP and codes on rows that were not applied are never removed', async () => {
    const [erp] = await query<{ id: string }>(
      `INSERT INTO items (item_code, item_description, live_stock_qty, created_by) VALUES ('TPR-ERP-1', 'Made in the ERP', 0, $1) RETURNING id`,
      [adminId],
    );
    // TPR-005's row lost its name and description (a typing error, or #REF!): the row is rejected.
    const grid = rows(ALL).map((row) => (row[0] === code(5) ? [code(5), '', 'Nos'] : row));
    const r = await sync(grid);
    expect(r.sheets[0]).toMatchObject({ rejected: 1, itemCodesListed: 100, itemPrune: { status: 'NONE', erpCreatedKept: 1 } });
    expect(await activeCodes()).toEqual([...ALL, 'TPR-ERP-1'].sort());
    expect(await query(`SELECT id FROM items WHERE id = $1 AND deleted_at IS NULL AND is_active`, [erp!.id])).toHaveLength(1);
  });
});
