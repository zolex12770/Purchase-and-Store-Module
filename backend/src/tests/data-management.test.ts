/**
 * Integration tests — Admin Data Management & Requisition On-Behalf Capability.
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
let employeeId = 0;
let itemId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function signIn(empId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId: empId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${empId}`);
}

async function signInAndRotate(empId: string, initial: string, next: string): Promise<string> {
  let token = await signIn(empId, [initial, next]);
  const me = await request(app).get('/api/v1/auth/me').set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(token))
      .send({ currentPassword: initial, newPassword: next });
    token = await signIn(empId, [next]);
  }
  return token;
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');

  ensureStorageDirs();
  const db = await getDatabase();
  closeDb = closeDatabase;

  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");

  app = createApp();
  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');

  const rolesRes = await request(app).get('/api/v1/roles').set(auth(adminToken));
  const employeeRole = rolesRes.body.data.find((r: any) => r.code === 'EMPLOYEE');

  // Create an employee
  const uRes = await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'EMP-9999',
    employeeName: 'Test Target Employee',
    designation: 'Staff',
    password: 'Password123!@',
    roleIds: [employeeRole.id],
  });
  expect(uRes.status).toBe(201);
  employeeId = uRes.body.data.id;

  // Create an item
  const lookups = await request(app).get('/api/v1/lookups/options').set(auth(adminToken));
  const uomId = lookups.body.data.UOM[0].id;
  const iRes = await request(app).post('/api/v1/items').set(auth(adminToken)).send({
    itemCode: 'TEST-ITEM-99',
    itemDescription: 'Test Item for Data Management',
    uomId,
    standardRate: '150.00',
    hsnCode: '8501',
  });
  expect(iRes.status).toBe(201);
  itemId = iRes.body.data.id;
});

afterAll(async () => {
  if (closeDb) await closeDb();
});

describe('Admin Data Management & Audit API', () => {
  it('GET /api/v1/admin/data-management/summary returns entity totals', async () => {
    const res = await request(app).get('/api/v1/admin/data-management/summary').set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data.masters).toBeDefined();
    expect(res.body.data.masters.users.total).toBeGreaterThanOrEqual(2);
    expect(res.body.data.masters.items.total).toBeGreaterThanOrEqual(1);
    expect(res.body.data.transactions).toBeDefined();
  });

  it('GET /api/v1/admin/data-management/records returns paginated records with protected status', async () => {
    const res = await request(app).get('/api/v1/admin/data-management/records?entity=users&pageSize=10').set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data.items).toBeInstanceOf(Array);
    const adminRow = res.body.data.items.find((i: any) => i.code === '10221');
    expect(adminRow).toBeDefined();
    expect(adminRow.isProtected).toBe(true);
  });

  it('GET /api/v1/admin/data-management/inspect/users/:id audits dependencies and blocks super admin deletion', async () => {
    const res = await request(app).get('/api/v1/admin/data-management/inspect/users/1').set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data.canHardDelete).toBe(false);
    expect(res.body.data.blockingReasons.some((r: string) => r.includes('Super Admin'))).toBe(true);
  });

  it('POST /api/v1/admin/data-management/bulk-toggle-active refuses deactivating super admin', async () => {
    const res = await request(app).post('/api/v1/admin/data-management/bulk-toggle-active')
      .set(auth(adminToken))
      .send({ entity: 'users', ids: [1], isActive: false });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain('Super Admin accounts');
  });

  it('POST /api/v1/admin/data-management/hard-delete requires confirm string', async () => {
    const res = await request(app).post('/api/v1/admin/data-management/hard-delete')
      .set(auth(adminToken))
      .send({ entity: 'items', id: itemId, confirm: 'INVALID' });
    expect(res.status).toBe(422);
  });

  it('POST /api/v1/requisitions allows admin to create on behalf of employee and auto-resolves info', async () => {
    const res = await request(app).post('/api/v1/requisitions')
      .set(auth(adminToken))
      .send({
        requesterUserId: employeeId,
        requisitionDate: '2026-10-14',
        remarks: 'Test on behalf of employee',
        submit: false,
        lines: [{ itemId, requestedQty: '10', remarks: 'Test line' }],
      });
    expect(res.status).toBe(201);
    expect(res.body.data.id).toBeDefined();

    const detail = await request(app).get(`/api/v1/requisitions/${res.body.data.id}`).set(auth(adminToken));
    expect(detail.status).toBe(200);
    expect(detail.body.data.employee_name).toBe('Test Target Employee');
    expect(detail.body.data.employee_code).toBe('EMP-9999');

    // Test safe hard delete of this draft requisition
    const del = await request(app).post('/api/v1/admin/data-management/hard-delete')
      .set(auth(adminToken))
      .send({ entity: 'requisitions', id: res.body.data.id, confirm: 'DELETE' });
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(true);
  });

  it('supports /notifications/mark-all-read, /admin/audit, bulk indent short-close, and test-record cleanup + sequence repair', async () => {
    const markAll = await request(app).post('/api/v1/notifications/mark-all-read').set(auth(adminToken)).send({});
    expect(markAll.status).toBe(200);
    expect(markAll.body.data.success).toBe(true);

    const adminAudit = await request(app).get('/api/v1/admin/audit?pageSize=5').set(auth(adminToken));
    expect(adminAudit.status).toBe(200);
    expect(Array.isArray(adminAudit.body.data)).toBe(true);

    const { query } = await import('../db/index.js');
    const { typeLookup } = await import('./type-lookups.js');
    const [uom] = await query<{ id: number }>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1");
    const indentTypeId = await typeLookup('INDENT_TYPE', 'SS_TEST', 'Stores & Spares Purchase Indent');
    const [dept] = await query<{ id: number }>(
      `INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', 'DM_DEPT', 'Test Dept', TRUE)
       ON CONFLICT (category, upper(code)) WHERE deleted_at IS NULL DO UPDATE SET is_active = TRUE RETURNING id`,
    );
    const [cc] = await query<{ id: number }>(
      `INSERT INTO lookups (category, code, name, is_active) VALUES ('COST_CENTRE', 'DM_CC', 'Test CC', TRUE)
       ON CONFLICT (category, upper(code)) WHERE deleted_at IS NULL DO UPDATE SET is_active = TRUE RETURNING id`,
    );

    // Genuine sheet-imported indent (created_by IS NULL, no test marker) must NEVER be flagged for cleanup
    await query(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, indent_type_id, status, remarks)
       VALUES ('ZI/SS/0001', '2026-10-01', $1, 'APPROVED', 'Production bearing requirement')`,
      [indentTypeId],
    );

    // Create two AI/test indents via ERP (one to test bulk short-close, then bulk-cancel + bulk-delete + sequence repair)
    const ind1 = await request(app).post('/api/v1/indents').set(auth(adminToken)).send({
      indentDate: '2026-12-02',
      indentTypeId,
      departmentId: Number(dept!.id),
      costCentreId: Number(cc!.id),
      requiredByDate: '2026-12-10',
      remarks: 'E2E Scenario 1 Split Test',
      submit: true,
      lines: [
        { itemId, indentQty: '5', uomId: uom!.id },
        { itemId, indentQty: '7', uomId: uom!.id },
      ],
    });
    expect(ind1.status, JSON.stringify(ind1.body)).toBe(201);
    const indId = ind1.body.data.id as number;
    const indNo = ind1.body.data.indent_no as string;

    const lines = await query<{ id: number }>('SELECT id FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no', [indId]);
    expect(lines).toHaveLength(2);

    // Bulk short-close line 1, then remaining filtered open lines
    const sc1 = await request(app).post('/api/v1/indents/lines/short-close').set(auth(adminToken)).send({
      indentLineIds: [Number(lines[0]!.id)],
      reason: 'Closing duplicate test line',
    });
    expect(sc1.status, JSON.stringify(sc1.body)).toBe(200);
    expect(sc1.body.data.closed).toBe(1);

    const scFilt = await request(app).post('/api/v1/indents/lines/short-close').set(auth(adminToken)).send({
      applyToFiltered: true,
      filter: { indentNo: indNo, view: 'ALL' },
      reason: 'Closing remaining filtered test lines',
    });
    expect(scFilt.status, JSON.stringify(scFilt.body)).toBe(200);
    expect(scFilt.body.data.closed).toBe(1);

    // Detect test records: finds the E2E indent, never the sheet indent
    const scan = await request(app).get('/api/v1/admin/data-management/test-records?entity=indents').set(auth(adminToken));
    expect(scan.status).toBe(200);
    const recs = scan.body.data.records as { id: number; docNo: string; entity: string }[];
    expect(recs.some((r) => r.docNo === indNo)).toBe(true);
    expect(recs.some((r) => r.docNo === 'ZI/SS/0001')).toBe(false);

    // Bulk cancel then permanently delete the flagged test indent
    const cancelRes = await request(app).post('/api/v1/admin/data-management/test-records/bulk-cancel')
      .set(auth(adminToken))
      .send({ items: [{ entity: 'indents', id: indId }], reason: 'Cleaning E2E test indent' });
    expect(cancelRes.status, JSON.stringify(cancelRes.body)).toBe(200);

    const delRes = await request(app).post('/api/v1/admin/data-management/test-records/bulk-delete')
      .set(auth(adminToken))
      .send({ items: [{ entity: 'indents', id: indId }], reason: 'Purging E2E test indent', confirm: 'DELETE TEST RECORDS' });
    expect(delRes.status, JSON.stringify(delRes.body)).toBe(200);
    expect(delRes.body.data.deleted).toBe(1);

    // Repair occupied sequences: counter drops back from 2 -> 2 (since 0001 exists) or aligns cleanly
    const repairDry = await request(app).post('/api/v1/admin/data-management/test-records/repair-sequences')
      .set(auth(adminToken))
      .send({ dryRun: true });
    expect(repairDry.status).toBe(200);

    const repairApply = await request(app).post('/api/v1/admin/data-management/test-records/repair-sequences')
      .set(auth(adminToken))
      .send({ dryRun: false, confirm: 'REPAIR SEQUENCES', reason: 'Post test-cleanup align' });
    expect(repairApply.status).toBe(200);
  });
});
