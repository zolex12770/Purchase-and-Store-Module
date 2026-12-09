/**
 * URS (User Requirement Specification) API and machine selection rules (migration 148, owner directive 5-Dec-2026).
 * The indent / PO form integration (lines[].machineId, lines[].urs, submit / issue rule) is covered by
 * urs-indent-po.test.ts; this file covers /api/v1/urs itself.
 *
 * Owner 8-Dec-2026: the URS applies to the Maintenance department only (urs/department.ts), so the URS of
 * department A (Maintenance) is filled here; department B is another department.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let q: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

let adminToken = '';
let headToken = '';
let raiserToken = '';
let outsiderToken = '';
let raiserUserId = 0;

let deptA = 0;
let deptB = 0;
let deptMaint2 = 0;
let deptLookalike = 0;
let machineA = 0;
let machineB = 0;
let machineNoDept = 0;
let machineInactive = 0;
let supplier1 = 0;
let supplier2 = 0;
let supplierInactive = 0;
let uomId = 0;
let newItemId = 0;
let oldItemId = 0;
let indentTypeId = 0;
let poTypeId = 0;
let costCentreId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const requiredByDate = '2027-01-31';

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
    await request(app).post('/api/v1/auth/change-password').set(auth(token))
      .send({ currentPassword: initial, newPassword: next });
    token = await signIn(employeeId, [next]);
  }
  return token;
}

async function draftIndent(token: string, itemId: number, departmentId = deptA): Promise<{ indentId: number; lineId: number }> {
  const res = await request(app).post('/api/v1/indents').set(auth(token)).send({
    indentTypeId, requiredByDate, departmentId, costCentreId, lines: [{ itemId, indentQty: '4' }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const indentId = res.body.data.id as number;
  const [line] = await q<{ id: string }>('SELECT id FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no', [indentId]);
  return { indentId, lineId: Number(line!.id) };
}

const validUrs = () => ({
  supplier1Id: supplier1, supplier1Rate: '125.50', supplier1UomId: uomId, supplier1Quotation: 'Q-101 dated 1-Dec',
  supplier2Id: supplier2, supplier2Rate: 130, supplier2Quotation: 'Q-77',
  finalSupplierId: supplier1, finalRate: '120',
  technicalSpecification: 'SS304, 2 mm, mirror finish',
  requiredSpecification: 'Fits PPA-11 guard', technicalRemarks: 'Tolerance 0.1', additionalDetails: 'Urgent',
  priorities: { breakdown: true, pm: false, stock: false, improvement: true, redTag: false, project: false },
  purchaseType: 'JOB_WORK',
  remarks: 'Sample approved',
});

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  const db = await import('../db/index.js');
  q = db.query as typeof q;

  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();

  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');

  const lookups = await request(app).get('/api/v1/lookups/options').set(auth(adminToken));
  uomId = lookups.body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string, parentId?: number) => {
    const res = await request(app).post(`/api/v1/lookups/${category}`).set(auth(adminToken)).send({ code, name, parentId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data.id as number;
  };
  indentTypeId = await typeLookup('INDENT_TYPE', 'TREG', 'Test Regular');
  poTypeId = await typeLookup('PO_TYPE', 'TSTD', 'Test Standard');
  // The two Maintenance departments of production (8-Dec-2026): by code MAINT, and as the sheet sync named one.
  deptA = await mk('DEPARTMENT', 'MAINT', 'Maintenance');
  deptB = await mk('DEPARTMENT', 'UDB', 'URS Dept B');
  deptMaint2 = await mk('DEPARTMENT', 'MAINTENANCE_DEPARTMENT', 'Maintenance Department');
  deptLookalike = await mk('DEPARTMENT', 'UMLAB', 'Maintainability Lab');
  costCentreId = await mk('COST_CENTRE', 'UCC', 'URS Cost Centre');
  machineA = await mk('MACHINE', 'PPA11', 'PPA-11', deptA);
  machineB = await mk('MACHINE', 'PPB22', 'PPB-22', deptB);
  machineNoDept = await mk('MACHINE', 'LOOSE1', 'LOOSE-1');
  machineInactive = await mk('MACHINE', 'OLDA9', 'OLD-A9', deptA);
  await q('UPDATE lookups SET is_active = FALSE WHERE id = $1', [machineInactive]);

  const sup = async (name: string) => {
    const res = await request(app).post('/api/v1/suppliers').set(auth(adminToken)).send({ supplierName: name, city: 'Pune', state: 'Maharashtra' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data.id as number;
  };
  supplier1 = await sup('URS Supplier One');
  supplier2 = await sup('URS Supplier Two');
  supplierInactive = await sup('URS Supplier Gone');
  await q('UPDATE suppliers SET is_active = FALSE WHERE id = $1', [supplierInactive]);

  const item = async (code: string, ursRequire = false) => {
    const res = await request(app).post('/api/v1/items').set(auth(adminToken)).send({ itemCode: code, itemDescription: `Item ${code}`, uomId, standardRate: '10', ursRequire });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data.id as number;
  };
  newItemId = await item('URS-NEW-1', true);
  oldItemId = await item('URS-OLD-1', false);

  const roles = await request(app).get('/api/v1/roles').set(auth(adminToken));
  const roleId = (code: string) => roles.body.data.find((r: { code: string }) => r.code === code).id;
  // Production's EMPLOYEE role raises indents (granted there by an administrator): do the same here.
  await q(
    `INSERT INTO role_permissions (role_id, permission_id)
     SELECT $1, p.id FROM permissions p WHERE p.code IN ('indent.view', 'indent.create', 'indent.print')
     ON CONFLICT DO NOTHING`,
    [roleId('EMPLOYEE')],
  );
  const user = async (employeeId: string, role: string, departmentId: number | null, password: string) => {
    const res = await request(app).post('/api/v1/users').set(auth(adminToken)).send({
      employeeId, employeeName: `User ${employeeId}`, designation: 'Staff', password, roleIds: [roleId(role)],
      mustChangePassword: false, departmentId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data.id as number;
  };
  raiserUserId = await user('T-URS-EMP', 'EMPLOYEE', deptA, 'Emp@Test2026');
  await user('T-URS-HEAD', 'PURCHASE_HEAD', null, 'Head@Test2026');
  await user('T-URS-OUT', 'VIEWER', deptB, 'View@Test2026');
  raiserToken = await signIn('T-URS-EMP', ['Emp@Test2026']);
  headToken = await signIn('T-URS-HEAD', ['Head@Test2026']);
  outsiderToken = await signIn('T-URS-OUT', ['View@Test2026']);

  // History for the "old" item: an approved indent (admin raises, the purchase head approves).
  const hist = await request(app).post('/api/v1/indents').set(auth(adminToken)).send({
    indentTypeId, requiredByDate, departmentId: deptA, costCentreId, submit: true, lines: [{ itemId: oldItemId, indentQty: '3' }],
  });
  expect(hist.status, JSON.stringify(hist.body)).toBe(201);
  const approved = await request(app).post(`/api/v1/indents/${hist.body.data.id}/approve`).set(auth(headToken)).send({});
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
}, 180_000);

afterAll(async () => {
  // The rule is switched on below; suites that keep this database must not inherit it.
  await q?.(`DELETE FROM app_settings WHERE key = 'urs.required_for_new_items'`).catch(() => undefined);
  await closeDb?.();
});

describe('machine selection scope', () => {
  it('gives full-scope roles every active machine', async () => {
    const res = await request(app).get('/api/v1/urs/machines').set(auth(adminToken));
    expect(res.status).toBe(200);
    const ids = res.body.data.map((m: { id: number }) => m.id);
    expect(ids).toEqual(expect.arrayContaining([machineA, machineB, machineNoDept]));
    expect(ids).not.toContain(machineInactive);
    expect(res.body.meta.all).toBe(true);
    const a = res.body.data.find((m: { id: number }) => m.id === machineA);
    expect(a).toMatchObject({ name: 'PPA-11', departmentId: deptA, departmentName: 'Maintenance' });
  });

  it("limits a department user to the department's machines, plus those of departments the user heads", async () => {
    const own = await request(app).get('/api/v1/urs/machines').set(auth(raiserToken));
    expect(own.status).toBe(200);
    expect(own.body.meta).toMatchObject({ all: false, departmentIds: [deptA] });
    expect(own.body.data.map((m: { id: number }) => m.id)).toEqual([machineA]);

    await q(`UPDATE lookups SET extra = COALESCE(extra, '{}'::jsonb) || jsonb_build_object('hodUserId', $2::text) WHERE id = $1`, [deptB, raiserUserId]);
    const headed = await request(app).get('/api/v1/urs/machines').set(auth(raiserToken));
    expect(headed.body.data.map((m: { id: number }) => m.id).sort()).toEqual([machineA, machineB].sort());
    await q(`UPDATE lookups SET extra = extra - 'hodUserId' WHERE id = $1`, [deptB]);
  });

  it('refuses the list to a user who cannot raise indents or POs', async () => {
    const res = await request(app).get('/api/v1/urs/machines').set(auth(outsiderToken));
    expect(res.status).toBe(403);
  });
});

describe('new items and the URS rule switch', () => {
  it('marks items based on Item Master Column V (ursRequire)', async () => {
    const res = await request(app).get(`/api/v1/urs/new-items?itemIds=${newItemId},${oldItemId}`).set(auth(raiserToken));
    expect(res.status).toBe(200);
    expect(res.body.data.required).toBe(true);
    expect(res.body.data.items[String(newItemId)]).toEqual({ isNew: true, ursRequire: true });
    expect(res.body.data.items[String(oldItemId)]).toEqual({ isNew: false, ursRequire: false });

    await q(`INSERT INTO app_settings (key, value, description) VALUES ('urs.required_for_new_items', 'true'::jsonb, 't')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    const on = await request(app).get(`/api/v1/urs/new-items?itemIds=${newItemId}`).set(auth(raiserToken));
    expect(on.body.data.required).toBe(true);
  });

  it('lists suppliers by name for indent raisers (who have no supplier master right), never inactive ones', async () => {
    const res = await request(app).get('/api/v1/urs/suppliers?q=URS%20Supplier').set(auth(raiserToken));
    expect(res.status).toBe(200);
    const ids = res.body.data.map((s: { id: number }) => s.id);
    expect(ids).toEqual(expect.arrayContaining([supplier1, supplier2]));
    expect(ids).not.toContain(supplierInactive);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(['city', 'id', 'supplierCode', 'supplierName', 'verificationStatus']);
  });
});

describe('URS of an indent line', () => {
  let indentId = 0;
  let lineId = 0;
  let ursId = 0;
  let updatedAt = '';

  it('validates the form', async () => {
    ({ indentId, lineId } = await draftIndent(raiserToken, newItemId));
    const noSpec = await request(app).post('/api/v1/urs').set(auth(raiserToken)).send({ indentLineId: lineId, ...validUrs(), technicalSpecification: '  ' });
    expect(noSpec.status).toBe(422);
    expect(noSpec.body.error.issues.map((i: { field: string }) => i.field)).toContain('technicalSpecification');

    const rateNoSupplier = await request(app).post('/api/v1/urs').set(auth(raiserToken))
      .send({ indentLineId: lineId, ...validUrs(), supplier2Id: null });
    expect(rateNoSupplier.status).toBe(422);
    expect(rateNoSupplier.body.error.issues.map((i: { field: string }) => i.field)).toContain('supplier2Id');

    const sameTwice = await request(app).post('/api/v1/urs').set(auth(raiserToken))
      .send({ indentLineId: lineId, ...validUrs(), supplier2Id: supplier1 });
    expect(sameTwice.status).toBe(422);

    const inactive = await request(app).post('/api/v1/urs').set(auth(raiserToken))
      .send({ indentLineId: lineId, ...validUrs(), supplier2Id: supplierInactive });
    expect(inactive.status).toBe(422);
    expect(inactive.body.error.issues.map((i: { field: string }) => i.field)).toContain('supplier2Id');

    const badRate = await request(app).post('/api/v1/urs').set(auth(raiserToken))
      .send({ indentLineId: lineId, ...validUrs(), supplier1Rate: '-4' });
    expect(badRate.status).toBe(422);

    const otherDept = await request(app).post('/api/v1/urs').set(auth(raiserToken))
      .send({ indentLineId: lineId, ...validUrs(), machineId: machineB });
    expect(otherDept.status).toBe(422);
    expect(otherDept.body.error.issues.map((i: { field: string }) => i.field)).toContain('machineId');

    const retired = await request(app).post('/api/v1/urs').set(auth(raiserToken))
      .send({ indentLineId: lineId, ...validUrs(), machineId: machineInactive });
    expect(retired.status).toBe(422);
    const rows = await q('SELECT id FROM urs_forms');
    expect(rows).toHaveLength(0);
  });

  it('creates it with every section, the URS number and its ERP link', async () => {
    const res = await request(app).post('/api/v1/urs').set(auth(raiserToken)).send({ indentLineId: lineId, ...validUrs(), machineId: machineA });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const v = res.body.data;
    ursId = v.id;
    updatedAt = v.updatedAt;
    expect(v.ursNo).toBe(`URS/${String(v.id).padStart(5, '0')}`);
    expect(v.pdfUrl).toMatch(new RegExp(`/urs/${v.id}$`));
    expect(v).toMatchObject({
      linkType: 'INDENT', indentId, indentLineId: lineId, lineNo: 1, documentStatus: 'DRAFT', sheetOwned: false,
      itemId: newItemId, itemCode: 'URS-NEW-1', requiredQty: '4', departmentName: 'Maintenance', ursApplies: true,
      supplier1Id: supplier1, supplier1Name: 'URS Supplier One', supplier1Rate: '125.5', supplier1UomId: uomId,
      supplier1Quotation: 'Q-101 dated 1-Dec', supplier2Id: supplier2, supplier2Rate: '130',
      finalSupplierId: supplier1, finalSupplierName: 'URS Supplier One', finalRate: '120',
      technicalSpecification: 'SS304, 2 mm, mirror finish', purchaseType: 'JOB_WORK',
      priorities: { breakdown: true, pm: false, stock: false, improvement: true, redTag: false, project: false },
      machineId: machineA, machineNo: 'PPA-11', machineDepartmentId: deptA, machineDepartmentName: 'Maintenance',
      createdBy: raiserUserId, mayEdit: true,
    });
    expect(v.sheet.applicable).toBe(true);
    expect(v.sheet.written).toBe(false);
    const audit = await q<{ action: string }>(`SELECT action FROM audit_logs WHERE entity = 'urs_form' AND entity_id = $1`, [String(ursId)]);
    expect(audit.map((a) => a.action)).toEqual(['CREATE']);
  });

  it('refuses a second URS for the same line (409)', async () => {
    const res = await request(app).post('/api/v1/urs').set(auth(raiserToken)).send({ indentLineId: lineId, ...validUrs() });
    expect(res.status).toBe(409);
  });

  it('changes only the fields sent, records the change, and refuses a stale form', async () => {
    const res = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(raiserToken)).send({ remarks: 'Two samples', expectedUpdatedAt: updatedAt });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.remarks).toBe('Two samples');
    expect(res.body.data.supplier2Rate).toBe('130');
    expect(res.body.data.machineNo).toBe('PPA-11');
    const stale = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(raiserToken)).send({ remarks: 'x', expectedUpdatedAt: updatedAt });
    expect(stale.status).toBe(409);
    const same = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(raiserToken)).send({ remarks: 'Two samples' });
    expect(same.status).toBe(200);
    const audit = await q<{ action: string; before_data: Record<string, unknown> | null }>(
      `SELECT action, before_data FROM audit_logs WHERE entity = 'urs_form' AND entity_id = $1 ORDER BY id`, [String(ursId)],
    );
    expect(audit.map((a) => a.action)).toEqual(['CREATE', 'UPDATE']);
    expect(audit[1]!.before_data).toMatchObject({ remarks: 'Sample approved' });
  });

  it("accepts a machine the URS already has even when it is outside the user's department", async () => {
    const byAdmin = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(adminToken)).send({ machineId: machineB });
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
    expect(byAdmin.body.data.machineNo).toBe('PPB-22');
    const keep = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(raiserToken)).send({ machineId: machineB, technicalRemarks: 'kept' });
    expect(keep.status, JSON.stringify(keep.body)).toBe(200);
    const back = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(raiserToken)).send({ machineId: machineA });
    expect(back.status).toBe(200);
    const again = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(raiserToken)).send({ machineId: machineB });
    expect(again.status).toBe(422);
  });

  it('is listed with its indent and readable by indent viewers only', async () => {
    const list = await request(app).get(`/api/v1/urs?indentId=${indentId}`).set(auth(adminToken));
    expect(list.status).toBe(200);
    expect(list.body.data.map((v: { id: number }) => v.id)).toEqual([ursId]);
    const one = await request(app).get(`/api/v1/urs/${ursId}`).set(auth(adminToken));
    expect(one.status).toBe(200);
    expect(one.body.data.mayEdit).toBe(true);
    const outsider = await request(app).get(`/api/v1/urs/${ursId}`).set(auth(outsiderToken));
    expect(outsider.status).toBe(403);
  });

  it('stops the raiser from editing once the indent has left draft / pending approval', async () => {
    await q(`UPDATE purchase_indent_headers SET status = 'APPROVED' WHERE id = $1`, [indentId]);
    const view = await request(app).get(`/api/v1/urs/${ursId}`).set(auth(raiserToken));
    expect(view.body.data.mayEdit).toBe(false);
    const put = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(raiserToken)).send({ remarks: 'late' });
    expect(put.status).toBe(403);
    const head = await request(app).put(`/api/v1/urs/${ursId}`).set(auth(headToken)).send({ finalRate: '118' });
    expect(head.status, JSON.stringify(head.body)).toBe(200);
    expect(head.body.data.finalRate).toBe('118');
    expect(head.body.data.supplier1Rate).toBe('125.5');
    await q(`UPDATE purchase_indent_headers SET status = 'DRAFT' WHERE id = $1`, [indentId]);
  });

  it('prints as a document of its own', async () => {
    const html = await request(app).get(`/api/v1/urs/${ursId}/print-view`).set(auth(adminToken));
    expect(html.status).toBe(200);
    expect(html.text).toContain(`URS/${String(ursId).padStart(5, '0')}`);
    const outsider = await request(app).get(`/api/v1/urs/${ursId}/pdf`).set(auth(outsiderToken));
    expect(outsider.status).toBe(403);
  });

  it('is listed in the URS register with its HOD status, print count and sheet state; new-item lines without one are pending', async () => {
    const other = await draftIndent(raiserToken, newItemId);
    const res = await request(app).get('/api/v1/urs/register').set(auth(adminToken));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rec = res.body.data.records.find((r: { id: number }) => r.id === ursId);
    expect(rec).toMatchObject({ registerStatus: 'IMPLEMENTED', hodApproval: { status: 'NOT_SUBMITTED' }, linkType: 'INDENT' });
    expect(rec.sheet.state).toBe('NOT_YET');
    expect(rec.printCount).toBeGreaterThanOrEqual(0);
    const pend = res.body.data.pending.map((p: { lineId: number }) => p.lineId);
    expect(pend).toContain(other.lineId);
    expect(pend).not.toContain(lineId);
    expect(res.body.meta.counts.pending).toBe(res.body.data.pending.length);
    const outsider = await request(app).get('/api/v1/urs/register').set(auth(outsiderToken));
    expect(outsider.status).toBe(403);
  });

  it('goes with its line', async () => {
    await q('DELETE FROM purchase_indent_lines WHERE id = $1', [lineId]);
    const rows = await q('SELECT id FROM urs_forms WHERE id = $1', [ursId]);
    expect(rows).toHaveLength(0);
  });
});

describe('URS of a purchase order line', () => {
  it('belongs to Direct-PO lines only', async () => {
    // A Maintenance machine makes it a Maintenance line (owner 8-Dec-2026).
    const po = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken)).send({
      deliveryDate: '2099-12-31', supplierId: supplier1, poTypeId,
      lines: [{ itemId: newItemId, poQty: '2', rate: '50', discountPct: '0', sources: [], machineId: machineA }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const [line] = await q<{ id: string }>('SELECT id FROM purchase_order_lines WHERE po_id = $1', [po.body.data.id]);
    const res = await request(app).post('/api/v1/urs').set(auth(adminToken)).send({ poLineId: Number(line!.id), ...validUrs() });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({
      linkType: 'PO', poId: po.body.data.id, itemId: newItemId, requiredQty: '2', departmentName: 'Maintenance', ursApplies: true,
    });
    expect(res.body.data.sheet.applicable).toBe(false);
    const raiser = await request(app).post('/api/v1/urs').set(auth(raiserToken)).send({ poLineId: Number(line!.id), ...validUrs() });
    expect(raiser.status).toBe(403);

    // A line that comes from an indent takes its URS from the indent line.
    await q(
      `INSERT INTO po_indent_sources (po_line_id, indent_line_id, consumed_qty)
       SELECT $1, l.id, 1 FROM purchase_indent_lines l WHERE l.item_id = $2 ORDER BY l.id LIMIT 1`,
      [Number(line!.id), oldItemId],
    ).catch(() => undefined);
    const sourced = await q('SELECT 1 FROM po_indent_sources WHERE po_line_id = $1', [Number(line!.id)]);
    if (sourced.length > 0) {
      const put = await request(app).put(`/api/v1/urs/${res.body.data.id}`).set(auth(adminToken)).send({ remarks: 'x' });
      expect(put.status).toBe(403);
    }
  });
});

describe('Item Master Column V (ursRequire) controls URS across all departments', () => {
  const fields = (body: { error?: { issues?: { field: string }[] } }) => (body.error?.issues ?? []).map((i) => i.field);
  const indentNo = async (id: number) =>
    (await q<{ indent_no: string }>('SELECT indent_no FROM purchase_indent_headers WHERE id = $1', [id]))[0]!.indent_no;
  let offItemId = 0;

  beforeAll(async () => {
    const r = await request(app).post('/api/v1/items').set(auth(adminToken)).send({
      itemCode: 'URS-OFF-1', itemDescription: 'Item URS Off', uomId, standardRate: '10', ursRequire: false,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    offItemId = r.body.data.id as number;
  });

  it('allows URS for any department when ursRequire=true and refuses when ursRequire=false', async () => {
    const { lineId: offLine } = await draftIndent(adminToken, offItemId, deptA);
    const refused = await request(app).post('/api/v1/urs').set(auth(adminToken)).send({ indentLineId: offLine, ...validUrs() });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.details).toMatchObject({ rule: 'URS_ITEM_NOT_REQUIRED' });
    expect(fields(refused.body)).toEqual(['indentLineId']);
    expect(await q('SELECT id FROM urs_forms WHERE indent_line_id = $1', [offLine])).toHaveLength(0);

    const { lineId: otherDeptOnLine } = await draftIndent(adminToken, newItemId, deptB);
    const ok = await request(app).post('/api/v1/urs').set(auth(adminToken)).send({ indentLineId: otherDeptOnLine, ...validUrs() });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({ departmentName: 'URS Dept B', ursApplies: true, mayEdit: true });
  });

  it('keeps an existing URS when ursRequire is turned OFF: listed, viewed and printed, never changed', async () => {
    const toggleItem = (await request(app).post('/api/v1/items').set(auth(adminToken)).send({
      itemCode: 'URS-TOGGLE-1', itemDescription: 'Item URS Toggle', uomId, standardRate: '10', ursRequire: true,
    })).body.data.id as number;
    const { indentId, lineId } = await draftIndent(raiserToken, toggleItem, deptB);
    const made = await request(app).post('/api/v1/urs').set(auth(raiserToken)).send({ indentLineId: lineId, ...validUrs() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.data.id as number;

    await q('UPDATE items SET urs_require = FALSE WHERE id = $1', [toggleItem]);

    const view = await request(app).get(`/api/v1/urs/${id}`).set(auth(raiserToken));
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body.data).toMatchObject({ ursApplies: false, mayEdit: false, remarks: 'Sample approved' });
    const put = await request(app).put(`/api/v1/urs/${id}`).set(auth(adminToken)).send({ remarks: 'changed' });
    expect(put.status, JSON.stringify(put.body)).toBe(422);
    expect(put.body.error.message).toContain(await indentNo(indentId));
    expect((await q<{ remarks: string }>('SELECT remarks FROM urs_forms WHERE id = $1', [id]))[0]!.remarks).toBe('Sample approved');

    const html = await request(app).get(`/api/v1/urs/${id}/print-view`).set(auth(adminToken));
    expect(html.status).toBe(200);
    expect(html.text).toContain(made.body.data.ursNo);
    const list = await request(app).get(`/api/v1/urs?indentId=${indentId}`).set(auth(adminToken));
    expect(list.body.data.map((v: { id: number }) => v.id)).toEqual([id]);
    const reg = await request(app).get('/api/v1/urs/register').set(auth(adminToken));
    expect(reg.body.data.records.find((r: { id: number }) => r.id === id)).toMatchObject({ ursApplies: false, mayEdit: false });
  });

  it('lists only ursRequire=true lines (across all departments) as pending in the register', async () => {
    const offMaint = await draftIndent(adminToken, offItemId, deptA);
    const onOther = await draftIndent(adminToken, newItemId, deptB);
    const res = await request(app).get('/api/v1/urs/register').set(auth(adminToken));
    expect(res.status).toBe(200);
    const pend = res.body.data.pending.map((p: { lineId: number }) => p.lineId);
    expect(pend).toContain(onOther.lineId);
    expect(pend).not.toContain(offMaint.lineId);
  });

  it('allows Direct PO URS when ursRequire=true regardless of machine/requester, and blocks when ursRequire=false', async () => {
    const directLine = async (itemId: number, line: Record<string, unknown> = {}, header: Record<string, unknown> = {}) => {
      const po = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken)).send({
        deliveryDate: '2099-12-31', supplierId: supplier1, poTypeId, ...header,
        lines: [{ itemId, poQty: '2', rate: '50', discountPct: '0', sources: [], ...line }],
      });
      expect(po.status, JSON.stringify(po.body)).toBe(201);
      const [l] = await q<{ id: string }>('SELECT id FROM purchase_order_lines WHERE po_id = $1', [po.body.data.id]);
      return { poId: po.body.data.id as number, poNo: po.body.data.po_no as string, lineId: Number(l!.id) };
    };
    const fill = (poLineId: number) => request(app).post('/api/v1/urs').set(auth(adminToken)).send({ poLineId, ...validUrs() });

    const offPo = await directLine(offItemId, { machineId: machineA }, { requesterUserId: raiserUserId });
    const refused = await fill(offPo.lineId);
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.details).toMatchObject({ rule: 'URS_ITEM_NOT_REQUIRED' });
    expect(fields(refused.body)).toEqual(['poLineId']);

    const onPo = await directLine(newItemId, { machineId: machineB });
    const filled = await fill(onPo.lineId);
    expect(filled.status, JSON.stringify(filled.body)).toBe(201);
    expect(filled.body.data).toMatchObject({ ursApplies: true, mayEdit: true });

    const docOn = await request(app).get(`/api/v1/purchase-orders/${onPo.poId}`).set(auth(adminToken));
    expect(docOn.body.data.lines[0].urs_applies).toBe(true);
    const docOff = await request(app).get(`/api/v1/purchase-orders/${offPo.poId}`).set(auth(adminToken));
    expect(docOff.body.data.lines[0].urs_applies).toBe(false);
  });
});
