/**
 * Integration tests — Item Master Main Group -> Sub Main Group dependency:
 *   1. GET /items/sub-main-groups combines lookups.parent_id and existing items usage.
 *   2. Multi-parent Sub Main Groups (shared across 2+ Main Groups) appear under every mapped Main Group.
 *   3. Main Groups with zero mapped sub-groups return [] by default and unlinked options only when includeUnlinked=true.
 *   4. POST/PUT /items saves mainGroupId & subMainGroupId, auto-links unambiguous parent_id, and leaves multi-parent shared sub-groups unpinned.
 *   5. Migration 154 backfills unambiguous parent_id and rollback-154 restores NULL cleanly without altering items.
 */
import fs from 'node:fs';
import path from 'node:path';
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

const auth = () => ({ Authorization: `Bearer ${adminToken}` });
const api = (p: string) => `/api/v1${p}`;

async function insertLookup(category: string, code: string, name: string, parentId: number | null = null): Promise<number> {
  const rows = await query<{ id: number }>(
    `INSERT INTO lookups (category, code, name, parent_id, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [category, code, name, parentId],
  );
  return rows[0]!.id;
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

  for (const password of ['Admin@12345', 'Zolex@Test2026']) {
    const loginRes = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password });
    if (loginRes.status === 200) {
      adminToken = loginRes.body.data.accessToken as string;
      break;
    }
  }
  expect(adminToken.length).toBeGreaterThan(0);
});

afterAll(async () => {
  await closeDb();
});

describe('Item Master Main Group -> Sub Main Group mapping', () => {
  let mgCopper = 0;
  let mgAluminium = 0;
  let mgUnmapped = 0;
  let subCopperOnly = 0;
  let subDirectParent = 0;
  let subSharedEtp = 0;
  let subUnlinked = 0;

  beforeAll(async () => {
    mgCopper = await insertLookup('MAIN_GROUP', 'MG_COPPER', 'Copper');
    mgAluminium = await insertLookup('MAIN_GROUP', 'MG_ALUM', 'Aluminium');
    mgUnmapped = await insertLookup('MAIN_GROUP', 'MG_EMPTY', 'Empty Main Group');

    // Direct parent_id mapping (lookups.parent_id = mgCopper)
    subDirectParent = await insertLookup('SUB_MAIN_GROUP', 'SMG_CU_DIRECT', 'Copper Rod Direct', mgCopper);
    // Unparented in lookups (simulating sheet import), mapped via items only
    subCopperOnly = await insertLookup('SUB_MAIN_GROUP', 'SMG_CU_ITEM', 'Copper Strip', null);
    // Shared across BOTH Copper & Aluminium (null parent_id)
    subSharedEtp = await insertLookup('SUB_MAIN_GROUP', 'SMG_SHARED_ETP', 'ETP', null);
    // Unlinked in lookups with parent_id = null and no items referencing it
    subUnlinked = await insertLookup('SUB_MAIN_GROUP', 'SMG_ORPHAN', 'Unused Sub Group', null);

    const [uom] = await query<{ id: number }>(`SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1`);
    const uomId = uom?.id ?? await insertLookup('UOM', 'NOS', 'Numbers');

    const cuItem1 = await request(app).post(api('/items')).set(auth()).send({
      itemCode: 'CU-001',
      itemDescription: 'Copper Strip 1',
      mainGroupId: mgCopper,
      subMainGroupId: subCopperOnly,
      uomId,
    });
    expect(cuItem1.status).toBe(201);

    const cuItem2 = await request(app).post(api('/items')).set(auth()).send({
      itemCode: 'CU-002',
      itemDescription: 'Copper ETP Bar',
      mainGroupId: mgCopper,
      subMainGroupId: subSharedEtp,
      uomId,
    });
    expect(cuItem2.status).toBe(201);

    // Aluminium also uses shared ETP
    const alItem1 = await request(app).post(api('/items')).set(auth()).send({
      itemCode: 'AL-001',
      itemDescription: 'Aluminium ETP Wire',
      mainGroupId: mgAluminium,
      subMainGroupId: subSharedEtp,
      uomId,
    });
    expect(alItem1.status).toBe(201);
  });

  it('auto-links unambiguous parent_id while keeping shared sub-groups unpinned across multiple main groups', async () => {
    const [cuOnly] = await query<{ parent_id: number | null }>(`SELECT parent_id FROM lookups WHERE id = $1`, [subCopperOnly]);
    expect(cuOnly?.parent_id).toBe(mgCopper);

    // ETP was linked on CU-002 first when no conflict existed, so verify a fresh multi-parent backfill case stays NULL
    const subMulti2 = await insertLookup('SUB_MAIN_GROUP', 'SMG_MULTI2', 'Chemicals Shared', null);
    await query(
      `INSERT INTO items (item_code, item_description, main_group_id, sub_main_group_id)
       VALUES ('CH-1', 'Chem 1', $1, $3), ('CH-2', 'Chem 2', $2, $3)`,
      [mgCopper, mgAluminium, subMulti2],
    );
    const { withTransaction } = await import('../db/index.js');
    const { linkSubMainGroupParent } = await import('../domain/item-groups.js');
    const linked = await withTransaction((tx) => linkSubMainGroupParent(tx, mgCopper, subMulti2));
    expect(linked).toBe(false);

    const [multiRow] = await query<{ parent_id: number | null }>(`SELECT parent_id FROM lookups WHERE id = $1`, [subMulti2]);
    expect(multiRow?.parent_id).toBeNull();
  });

  it('returns exact mapped Sub Main Groups for each Main Group without leaking unrelated ones', async () => {
    const resCu = await request(app).get(api(`/items/sub-main-groups?mainGroupId=${mgCopper}`)).set(auth());
    expect(resCu.status).toBe(200);
    const cuIds = (resCu.body.data as Array<{ id: number }>).map((r) => r.id);
    expect(cuIds).toContain(subDirectParent);
    expect(cuIds).toContain(subCopperOnly);
    expect(cuIds).toContain(subSharedEtp);
    expect(cuIds).not.toContain(subUnlinked);

    const resAl = await request(app).get(api(`/items/sub-main-groups?mainGroupId=${mgAluminium}`)).set(auth());
    expect(resAl.status).toBe(200);
    const alIds = (resAl.body.data as Array<{ id: number }>).map((r) => r.id);
    expect(alIds).toContain(subSharedEtp);
    expect(alIds).not.toContain(subDirectParent);
    expect(alIds).not.toContain(subCopperOnly);
    expect(alIds).not.toContain(subUnlinked);
  });

  it('returns empty mapped list and optional unlinked fallback for Main Groups with no mapped sub-groups', async () => {
    const defRes = await request(app).get(api(`/items/sub-main-groups?mainGroupId=${mgUnmapped}`)).set(auth());
    expect(defRes.status).toBe(200);
    expect(defRes.body.data).toEqual([]);
    expect(defRes.body.meta.mappedCount).toBe(0);
    expect(defRes.body.meta.unlinkedCount).toBeGreaterThanOrEqual(1);

    const unlinkedRes = await request(app)
      .get(api(`/items/sub-main-groups?mainGroupId=${mgUnmapped}&includeUnlinked=true`))
      .set(auth());
    expect(unlinkedRes.status).toBe(200);
    const ids = (unlinkedRes.body.data as Array<{ id: number }>).map((r) => r.id);
    expect(ids).toContain(subUnlinked);
  });

  it('saves and updates mainGroupId & subMainGroupId cleanly and preserves item data', async () => {
    const created = await request(app).post(api('/items')).set(auth()).send({
      itemCode: 'CU-EDIT-1',
      itemDescription: 'Editable Copper Item',
      mainGroupId: mgCopper,
      subMainGroupId: subDirectParent,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.main_group_id).toBe(mgCopper);
    expect(created.body.data.sub_main_group_id).toBe(subDirectParent);

    const itemId = created.body.data.id as number;
    const updated = await request(app).put(api(`/items/${itemId}`)).set(auth()).send({
      itemCode: 'CU-EDIT-1',
      itemDescription: 'Editable Copper Item',
      mainGroupId: mgAluminium,
      subMainGroupId: subSharedEtp,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.main_group_id).toBe(mgAluminium);
    expect(updated.body.data.main_group_name).toBe('Aluminium');
    expect(updated.body.data.sub_main_group_id).toBe(subSharedEtp);
    expect(updated.body.data.sub_main_group_name).toBe('ETP');
  });

  it('runs migration 154 and rollback-154 cleanly while preserving items and multi-parent groups', async () => {
    const mg1 = await insertLookup('MAIN_GROUP', 'MG_MIG_1', 'Mig Main 1');
    const mg2 = await insertLookup('MAIN_GROUP', 'MG_MIG_2', 'Mig Main 2');
    const subSingle = await insertLookup('SUB_MAIN_GROUP', 'SMG_MIG_SINGLE', 'Mig Single', null);
    const subMulti = await insertLookup('SUB_MAIN_GROUP', 'SMG_MIG_MULTI', 'Mig Multi', null);

    await query(
      `INSERT INTO items (item_code, item_description, main_group_id, sub_main_group_id)
       VALUES ('MIG-1', 'Mig Item 1', $1, $3),
              ('MIG-2', 'Mig Item 2', $1, $4),
              ('MIG-3', 'Mig Item 3', $2, $4)`,
      [mg1, mg2, subSingle, subMulti],
    );

    const rootDir = path.resolve(process.cwd(), '..');
    const migSql = fs.readFileSync(
      path.join(rootDir, 'backend', 'src', 'db', 'migrations', '154_sub_main_group_parent_backfill.sql'),
      'utf8',
    );
    const rollbackSql = fs.readFileSync(
      path.join(rootDir, 'deploy', 'windows', 'rollback-154.sql'),
      'utf8',
    );

    const { getDatabase } = await import('../db/driver.js');
    const { splitStatements } = await import('../db/migrate.js');
    const db = await getDatabase();
    const runSql = async (sql: string) => {
      for (const stmt of splitStatements(sql)) await db.query(stmt);
    };
    await runSql(migSql);

    const [singleAfter] = await query<{ parent_id: number | null }>(`SELECT parent_id FROM lookups WHERE id = $1`, [subSingle]);
    const [multiAfter] = await query<{ parent_id: number | null }>(`SELECT parent_id FROM lookups WHERE id = $1`, [subMulti]);
    expect(singleAfter?.parent_id).toBe(mg1);
    expect(multiAfter?.parent_id).toBeNull();

    // Rollback restores parent_id to NULL and leaves items untouched
    await runSql(rollbackSql);
    const [singleRolledBack] = await query<{ parent_id: number | null }>(`SELECT parent_id FROM lookups WHERE id = $1`, [subSingle]);
    expect(singleRolledBack?.parent_id).toBeNull();
    const itemCount = await query<{ n: string }>(`SELECT COUNT(*) AS n FROM items WHERE item_code LIKE 'MIG-%' AND deleted_at IS NULL`);
    expect(Number(itemCount[0]?.n)).toBe(3);

    // Re-apply cleanly
    await runSql(migSql);
    const [singleReapplied] = await query<{ parent_id: number | null }>(`SELECT parent_id FROM lookups WHERE id = $1`, [subSingle]);
    expect(singleReapplied?.parent_id).toBe(mg1);
  });
});
