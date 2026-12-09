/**
 * URS + machine on the indent and purchase order forms (migration 148, owner directive 5-Dec-2026):
 * lines[].machineId and lines[].urs saved with the document, the machine scope check, the submit / issue
 * rule for new items (setting urs.required_for_new_items), the machine a sourced PO line derives from its
 * indent lines, and the GET payloads. The URS API itself is covered by urs.test.ts.
 *
 * Owner 8-Dec-2026: the URS applies to the Maintenance department only (urs/department.ts). Department A is
 * Maintenance, so the rule above is exercised there; department B is another department, whose new items go
 * without a URS (last block).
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

let deptA = 0;
let deptB = 0;
let raiserUserId = 0;
let machineA = 0;
let machineB = 0;
let supplierId = 0;
let uomId = 0;
let oldItemId = 0;
let indentTypeId = 0;
let poTypeId = 0;
let costCentreId = 0;
let itemSeq = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const requiredByDate = '2027-01-31';
const fieldsOf = (body: { error?: { issues?: { field: string }[] } }) => (body.error?.issues ?? []).map((i) => i.field);
const urs = (spec = 'SS304, 2 mm, mirror finish') => ({
  supplier1Id: supplierId, supplier1Rate: '120.50', technicalSpecification: spec,
  priorities: { breakdown: true, pm: false, stock: false, improvement: false, redTag: false, project: false },
  purchaseType: 'NEW_PURCHASE',
});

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

/** An item whose Item Master Column V ("URS Require") flag defaults to `true`. */
async function newItem(ursRequire = true): Promise<number> {
  itemSeq += 1;
  const res = await request(app).post('/api/v1/items').set(auth(adminToken))
    .send({ itemCode: `UIP-NEW-${itemSeq}`, itemDescription: `New item ${itemSeq}`, uomId, standardRate: '10', ursRequire });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as number;
}

const indentBody = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  indentTypeId, requiredByDate, departmentId: deptA, costCentreId, ...extra,
  lines: lines.map((l) => ({ indentQty: '4', ...l })),
});

const poBody = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  deliveryDate: '2099-12-31', supplierId, poTypeId, ...extra,
  lines: lines.map((l) => ({ poQty: '2', rate: '50', discountPct: '0', sources: [], ...l })),
});

async function getIndent(id: number, token = adminToken) {
  const res = await request(app).get(`/api/v1/indents/${id}`).set(auth(token));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as Record<string, unknown> & { lines: Record<string, any>[]; updated_at: string };
}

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
  deptA = await mk('DEPARTMENT', 'MAINT', 'Maintenance');
  deptB = await mk('DEPARTMENT', 'UIB', 'UIP Dept B');
  costCentreId = await mk('COST_CENTRE', 'UICC', 'UIP Cost Centre');
  machineA = await mk('MACHINE', 'PPA11', 'PPA-11', deptA);
  machineB = await mk('MACHINE', 'PPB22', 'PPB-22', deptB);

  const sup = await request(app).post('/api/v1/suppliers').set(auth(adminToken))
    .send({ supplierName: 'UIP Supplier', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  expect(sup.status, JSON.stringify(sup.body)).toBe(201);
  supplierId = sup.body.data.id as number;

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
  raiserUserId = await user('T-UIP-EMP', 'EMPLOYEE', deptA, 'Emp@Test2026');
  await user('T-UIP-HEAD', 'PURCHASE_HEAD', null, 'Head@Test2026');
  raiserToken = await signIn('T-UIP-EMP', ['Emp@Test2026']);
  headToken = await signIn('T-UIP-HEAD', ['Head@Test2026']);

  // An item with purchase history (an approved indent) and ursRequire=false BEFORE the rule is switched on.
  oldItemId = await newItem(false);
  const hist = await request(app).post('/api/v1/indents').set(auth(adminToken))
    .send(indentBody([{ itemId: oldItemId }], { submit: true }));
  expect(hist.status, JSON.stringify(hist.body)).toBe(201);
  const approved = await request(app).post(`/api/v1/indents/${hist.body.data.id}/approve`).set(auth(headToken)).send({});
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);

  // The rule is OFF on a fresh database (migration 148): switch it on for this suite.
  await q(
    `INSERT INTO app_settings (key, value, description) VALUES ('urs.required_for_new_items', 'true'::jsonb, 't')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
}, 180_000);

afterAll(async () => {
  // Suites that keep the database (they do not drop the schema) must not inherit the rule from this one.
  await q?.("DELETE FROM app_settings WHERE key = 'urs.required_for_new_items'");
  await closeDb?.();
});

describe('indent lines: machine and URS', () => {
  it('saves the machine and the URS with the indent in one POST, and GET carries them', async () => {
    const itemId = await newItem();
    const res = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId, machineId: machineA, urs: urs() }]));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data.id as number;

    const doc = await getIndent(id);
    const line = doc.lines[0]!;
    expect(Number(line.machine_id)).toBe(machineA);
    expect(line.machine_no).toBe('PPA-11');
    expect(Number(line.machine_department_id)).toBe(deptA);
    expect(line.machine_department_name).toBe('Maintenance');
    expect(line.urs_applies).toBe(true);
    expect(line.is_new_item).toBe(true);
    expect(line.urs).toMatchObject({
      linkType: 'INDENT', indentId: id, itemId, technicalSpecification: 'SS304, 2 mm, mirror finish',
      machineId: machineA, machineNo: 'PPA-11', supplier1Id: supplierId,
    });
    expect(line.urs.ursNo).toMatch(/^URS\/\d{5}$/);
    // The POST response carries the same lines.
    expect(res.body.data.lines[0].urs?.id).toBe(line.urs.id);
  });

  it('refuses to submit a new item without a URS (lines.<i>.urs), and submits it once the URS is filled', async () => {
    const itemId = await newItem();
    const refused = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: oldItemId }, { itemId }], { submit: true }));
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(fieldsOf(refused.body)).toEqual(['lines.1.urs']);
    expect(refused.body.error.message).toContain('UIP-NEW-');
    // Nothing was saved.
    const saved = await q<{ n: string }>('SELECT COUNT(*) AS n FROM purchase_indent_lines WHERE item_id = $1', [itemId]);
    expect(Number(saved[0]!.n)).toBe(0);

    // A draft is never held back.
    const draft = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: oldItemId }, { itemId }]));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.data.id as number;

    // POST /:id/submit names the rule on the 'urs' field.
    const viaSubmit = await request(app).post(`/api/v1/indents/${id}/submit`).set(auth(adminToken)).send({});
    expect(viaSubmit.status, JSON.stringify(viaSubmit.body)).toBe(422);
    expect(fieldsOf(viaSubmit.body)).toEqual(['urs']);

    // PUT with submit and no URS: refused on the request's line index.
    const doc = await getIndent(id);
    const lines = doc.lines.map((l) => ({ id: l.indent_line_id, itemId: Number(l.item_id), indentQty: String(l.indent_qty) }));
    const putRefused = await request(app).put(`/api/v1/indents/${id}`).set(auth(adminToken))
      .send(indentBody([lines[1]!, lines[0]!], { submit: true, expectedUpdatedAt: doc.updated_at }));
    expect(putRefused.status, JSON.stringify(putRefused.body)).toBe(422);
    expect(fieldsOf(putRefused.body)).toEqual(['lines.0.urs']);

    // With the URS: submitted.
    const ok = await request(app).put(`/api/v1/indents/${id}`).set(auth(adminToken))
      .send(indentBody([lines[0]!, { ...lines[1]!, urs: urs('Bore 40 mm') }], { submit: true, expectedUpdatedAt: doc.updated_at }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const after = await getIndent(id);
    expect(after.status).toBe('PENDING_APPROVAL');
    expect(after.lines[1]!.urs).toMatchObject({ technicalSpecification: 'Bore 40 mm', itemId });
    expect(after.lines[0]!.urs).toBeNull();
    expect(after.lines[0]!.is_new_item).toBe(false);
  });

  it('lets POST /:id/submit through once the URS exists, and an item with history needs none', async () => {
    const itemId = await newItem();
    const draft = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId, urs: urs() }]));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const submitted = await request(app).post(`/api/v1/indents/${draft.body.data.id}/submit`).set(auth(adminToken)).send({});
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);

    const old = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: oldItemId }], { submit: true }));
    expect(old.status, JSON.stringify(old.body)).toBe(201);
    const doc = await getIndent(old.body.data.id);
    expect(doc.lines[0]!.urs).toBeNull();
    expect(doc.lines[0]!.machine_id).toBeNull();
  });

  it("keeps a department user to the department's machines (lines.<i>.machineId)", async () => {
    const refused = await request(app).post('/api/v1/indents').set(auth(raiserToken))
      .send(indentBody([{ itemId: oldItemId, machineId: machineB }]));
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(fieldsOf(refused.body)).toEqual(['lines.0.machineId']);

    const own = await request(app).post('/api/v1/indents').set(auth(raiserToken))
      .send(indentBody([{ itemId: oldItemId, machineId: String(machineA) }]));
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const doc = await getIndent(own.body.data.id, raiserToken);
    expect(doc.lines[0]!.machine_no).toBe('PPA-11');

    // An empty choice (a cleared select) is "no machine".
    const none = await request(app).post('/api/v1/indents').set(auth(raiserToken))
      .send(indentBody([{ itemId: oldItemId, machineId: '' }]));
    expect(none.status, JSON.stringify(none.body)).toBe(201);
    expect((await getIndent(none.body.data.id, raiserToken)).lines[0]!.machine_id).toBeNull();
  });

  it('keeps a saved machine on edit (even one retired since), and null clears it', async () => {
    const created = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: oldItemId, machineId: machineB }]));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.data.id as number;
    await q('UPDATE lookups SET is_active = FALSE WHERE id = $1', [machineB]);
    try {
      let doc = await getIndent(id);
      const lineId = doc.lines[0]!.indent_line_id;
      // Sent again unchanged: accepted although the machine is inactive now.
      const kept = await request(app).put(`/api/v1/indents/${id}`).set(auth(adminToken))
        .send(indentBody([{ id: lineId, itemId: oldItemId, machineId: machineB, remarks: 'kept' }], { expectedUpdatedAt: doc.updated_at }));
      expect(kept.status, JSON.stringify(kept.body)).toBe(200);
      doc = await getIndent(id);
      expect(Number(doc.lines[0]!.machine_id)).toBe(machineB);

      // Not sent: kept as well.
      const absent = await request(app).put(`/api/v1/indents/${id}`).set(auth(adminToken))
        .send(indentBody([{ id: lineId, itemId: oldItemId, remarks: 'absent' }], { expectedUpdatedAt: doc.updated_at }));
      expect(absent.status, JSON.stringify(absent.body)).toBe(200);
      doc = await getIndent(id);
      expect(doc.lines[0]!.machine_no).toBe('PPB-22');

      // Choosing the retired machine anew is refused (a new line).
      const fresh = await request(app).put(`/api/v1/indents/${id}`).set(auth(adminToken))
        .send(indentBody([{ id: lineId, itemId: oldItemId }, { itemId: oldItemId, machineId: machineB }], { expectedUpdatedAt: doc.updated_at }));
      expect(fresh.status, JSON.stringify(fresh.body)).toBe(422);
      expect(fieldsOf(fresh.body)).toEqual(['lines.1.machineId']);

      // null clears it.
      const cleared = await request(app).put(`/api/v1/indents/${id}`).set(auth(adminToken))
        .send(indentBody([{ id: lineId, itemId: oldItemId, machineId: null }], { expectedUpdatedAt: doc.updated_at }));
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
      doc = await getIndent(id);
      expect(doc.lines[0]!.machine_id).toBeNull();
      expect(doc.lines[0]!.machine_no).toBeNull();
    } finally {
      await q('UPDATE lookups SET is_active = TRUE WHERE id = $1', [machineB]);
    }
  });

  it('records a machine change of an approved indent in the amendment audit', async () => {
    const created = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: oldItemId, machineId: machineA }], { submit: true }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.data.id as number;
    const approved = await request(app).post(`/api/v1/indents/${id}/approve`).set(auth(headToken)).send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const doc = await getIndent(id);
    const amended = await request(app).put(`/api/v1/indents/${id}`).set(auth(adminToken)).send(indentBody(
      [{ id: doc.lines[0]!.indent_line_id, itemId: oldItemId, indentQty: String(doc.lines[0]!.indent_qty), machineId: machineB }],
      { expectedUpdatedAt: doc.updated_at, amendReason: 'Machine corrected by the department' },
    ));
    expect(amended.status, JSON.stringify(amended.body)).toBe(200);
    const after = await getIndent(id);
    expect(after.lines[0]!.machine_no).toBe('PPB-22');
    const audit = await q<{ after_data: { changes: { lines: { changed: { fields: Record<string, { from: unknown; to: unknown }> }[] } } } }>(
      `SELECT after_data FROM audit_logs WHERE entity = 'purchase_indent' AND entity_id = $1 AND action = 'AMEND' ORDER BY id DESC LIMIT 1`,
      [String(id)],
    );
    expect(audit[0]?.after_data.changes.lines.changed[0]?.fields.machineNo).toEqual({ from: 'PPA-11', to: 'PPB-22' });
  });
});

describe('purchase order lines: machine and URS', () => {
  it('blocks issuing a Direct PO with a new item without a URS, and issues it with one', async () => {
    const itemId = await newItem();
    const refused = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId: oldItemId }, { itemId, machineId: machineA }], { issue: true }));
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(fieldsOf(refused.body)).toEqual(['lines.1.urs']);

    const ok = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId: oldItemId }, { itemId, machineId: machineA, urs: urs('Direct spec') }], { issue: true }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.status).toBe('OPEN');

    const po = await request(app).get(`/api/v1/purchase-orders/${ok.body.data.id}`).set(auth(adminToken));
    expect(po.status).toBe(200);
    const line = po.body.data.lines.find((l: { item_id: number }) => Number(l.item_id) === itemId);
    expect(line).toMatchObject({ machine_no: 'PPA-11', machine_department_name: 'Maintenance', source_machine_nos: null, urs_applies: true });
    expect(Number(line.machine_id)).toBe(machineA);
    expect(line.urs).toMatchObject({ linkType: 'PO', poId: ok.body.data.id, technicalSpecification: 'Direct spec', machineNo: 'PPA-11' });
    expect(line.is_new_item).toBe(true);
    const oldLine = po.body.data.lines.find((l: { item_id: number }) => Number(l.item_id) === oldItemId);
    expect(oldLine.urs).toBeNull();
    expect(oldLine.is_new_item).toBe(false);
  });

  it('blocks POST /:id/issue of a draft Direct PO until its new item has a URS', async () => {
    const itemId = await newItem();
    // Requested By an employee of Maintenance (no machine): a Maintenance line (owner 8-Dec-2026).
    const draft = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId }], { requesterUserId: raiserUserId }));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const poId = draft.body.data.id as number;
    const refused = await request(app).post(`/api/v1/purchase-orders/${poId}/issue`).set(auth(adminToken)).send({});
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(fieldsOf(refused.body)).toEqual(['urs']);

    // PUT with the URS and issue: issued.
    const po = await request(app).get(`/api/v1/purchase-orders/${poId}`).set(auth(adminToken));
    const ok = await request(app).put(`/api/v1/purchase-orders/${poId}`).set(auth(adminToken)).send(poBody(
      [{ id: po.body.data.lines[0].po_line_id, itemId, urs: urs('Issued with URS') }],
      { issue: true, expectedUpdatedAt: po.body.data.updated_at },
    ));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.status).toBe('OPEN');
  });

  it('derives the machine of a sourced line from its indent lines and ignores machineId / urs sent for it', async () => {
    const mkApproved = async (machineId: number | null) => {
      const created = await request(app).post('/api/v1/indents').set(auth(adminToken))
        .send(indentBody([{ itemId: oldItemId, indentQty: '5', machineId }], { submit: true }));
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const approved = await request(app).post(`/api/v1/indents/${created.body.data.id}/approve`).set(auth(headToken)).send({});
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      const doc = await getIndent(created.body.data.id);
      return Number(doc.lines[0]!.indent_line_id);
    };
    const lineA1 = await mkApproved(machineA);
    const lineA2 = await mkApproved(machineA);
    const lineB = await mkApproved(machineB);

    const eligible = await request(app).get(`/api/v1/indents/eligible-lines?itemId=${oldItemId}&pageSize=500`).set(auth(adminToken));
    expect(eligible.status).toBe(200);
    const row = eligible.body.data.find((r: { indent_line_id: number }) => Number(r.indent_line_id) === lineA1);
    expect(row).toMatchObject({ machine_no: 'PPA-11' });
    expect(Number(row.machine_id)).toBe(machineA);

    const created = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken)).send(poBody([
      { itemId: oldItemId, poQty: '10', sources: [{ indentLineId: lineA1, consumedQty: '5' }, { indentLineId: lineA2, consumedQty: '5' }],
        machineId: machineB, urs: urs('ignored') },
      { itemId: oldItemId, poQty: '5', sources: [{ indentLineId: lineB, consumedQty: '5' }] },
    ], { issue: true }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const po = await request(app).get(`/api/v1/purchase-orders/${created.body.data.id}`).set(auth(adminToken));
    const [shared, single] = po.body.data.lines;
    expect(Number(shared.machine_id)).toBe(machineA);
    expect(shared.machine_no).toBe('PPA-11');
    expect(shared.source_machine_nos).toBe('PPA-11');
    expect(shared.urs).toBeNull();
    expect(Number(single.machine_id)).toBe(machineB);
    const ursRows = await q<{ n: string }>('SELECT COUNT(*) AS n FROM urs_forms WHERE po_id = $1', [created.body.data.id]);
    expect(Number(ursRows[0]!.n)).toBe(0);
  });

  it('gives a sourced line drawing on different machines no machine', async () => {
    const mk = async (machineId: number) => {
      const created = await request(app).post('/api/v1/indents').set(auth(adminToken))
        .send(indentBody([{ itemId: oldItemId, indentQty: '3', machineId }], { submit: true }));
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      await request(app).post(`/api/v1/indents/${created.body.data.id}/approve`).set(auth(headToken)).send({});
      const doc = await getIndent(created.body.data.id);
      return Number(doc.lines[0]!.indent_line_id);
    };
    const a = await mk(machineA);
    const b = await mk(machineB);
    const created = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken)).send(poBody([
      { itemId: oldItemId, poQty: '6', sources: [{ indentLineId: a, consumedQty: '3' }, { indentLineId: b, consumedQty: '3' }] },
    ]));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const po = await request(app).get(`/api/v1/purchase-orders/${created.body.data.id}`).set(auth(adminToken));
    expect(po.body.data.lines[0].machine_id).toBeNull();
    expect(po.body.data.lines[0].source_machine_nos).toBe('PPA-11, PPB-22');
  });

  it('keeps the URS of a permanently deleted indent and Direct PO in the delete snapshot', async () => {
    type Json = Record<string, any>;
    const itemId = await newItem();
    const indent = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId, machineId: machineA, urs: urs('Snapshot indent spec') }]));
    expect(indent.status, JSON.stringify(indent.body)).toBe(201);
    const delIndent = await request(app).post(`/api/v1/admin/permanent-delete/indent/${indent.body.data.id}`).set(auth(adminToken))
      .send({ confirmNo: indent.body.data.indent_no, reason: 'Test document entered by mistake' });
    expect(delIndent.status, JSON.stringify(delIndent.body)).toBe(200);
    const [ia] = await q<Json>('SELECT before_data FROM audit_logs WHERE id = $1', [delIndent.body.data.auditLogId]);
    expect(ia!.before_data.tables.urs_forms).toHaveLength(1);
    expect(ia!.before_data.tables.urs_forms[0].technical_specification).toBe('Snapshot indent spec');
    expect(await q('SELECT 1 FROM urs_forms WHERE indent_id = $1', [indent.body.data.id])).toHaveLength(0);

    const po = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId, machineId: machineA, urs: urs('Snapshot PO spec') }]));
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const delPo = await request(app).post(`/api/v1/admin/permanent-delete/po/${po.body.data.id}`).set(auth(adminToken))
      .send({ confirmNo: po.body.data.po_no, reason: 'Test document entered by mistake' });
    expect(delPo.status, JSON.stringify(delPo.body)).toBe(200);
    const [pa] = await q<Json>('SELECT before_data FROM audit_logs WHERE id = $1', [delPo.body.data.auditLogId]);
    expect(pa!.before_data.tables.urs_forms).toHaveLength(1);
    expect(pa!.before_data.tables.urs_forms[0].technical_specification).toBe('Snapshot PO spec');
  });

  it('leaves an order of items with history as it was (no URS asked, no machine)', async () => {
    const ok = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId: oldItemId }], { issue: true }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const po = await request(app).get(`/api/v1/purchase-orders/${ok.body.data.id}`).set(auth(adminToken));
    expect(po.body.data.lines[0]).toMatchObject({ machine_id: null, machine_no: null, urs: null, is_new_item: false });
  });
});

describe('Item Master Column V (ursRequire) applies across all departments', () => {
  it('submits an indent with ursRequire=false without a URS (even in Maintenance), while ursRequire=true requires URS in every department', async () => {
    const offItem = await newItem(false);
    const okMaint = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: offItem }], { submit: true, departmentId: deptA }));
    expect(okMaint.status, JSON.stringify(okMaint.body)).toBe(201);
    expect((await getIndent(okMaint.body.data.id)).lines[0]).toMatchObject({ urs: null, urs_applies: false });

    const reqItem = await newItem(true);
    const refusedOther = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: reqItem }], { submit: true, departmentId: deptB }));
    expect(refusedOther.status, JSON.stringify(refusedOther.body)).toBe(422);
    expect(fieldsOf(refusedOther.body)).toEqual(['lines.0.urs']);

    const okOther = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: reqItem, urs: urs('Other dept spec') }], { submit: true, departmentId: deptB }));
    expect(okOther.status, JSON.stringify(okOther.body)).toBe(201);
    const doc = await getIndent(okOther.body.data.id);
    expect(doc.status).toBe('PENDING_APPROVAL');
    expect(doc.lines[0]).toMatchObject({ urs_applies: true });
    expect(doc.lines[0]!.urs).toMatchObject({ technicalSpecification: 'Other dept spec' });
  });

  it('toggling ursRequire on an existing item immediately controls draft submit requirement', async () => {
    const itemId = await newItem(true);
    const draft = await request(app).post('/api/v1/indents').set(auth(adminToken)).send(indentBody([{ itemId }], { departmentId: deptB }));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.data.id as number;
    expect((await getIndent(id)).lines[0]!.urs_applies).toBe(true);
    const blocked = await request(app).post(`/api/v1/indents/${id}/submit`).set(auth(adminToken)).send({});
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);

    const cur = (await request(app).get(`/api/v1/items/${itemId}`).set(auth(adminToken))).body.data;
    const toggled = await request(app).put(`/api/v1/items/${itemId}`).set(auth(adminToken)).send({
      itemCode: cur.item_code, itemDescription: cur.item_description, uomId: Number(cur.uom_id), ursRequire: false,
    });
    expect(toggled.status, JSON.stringify(toggled.body)).toBe(200);
    const allowed = await request(app).post(`/api/v1/indents/${id}/submit`).set(auth(adminToken)).send({});
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect((await getIndent(id)).lines[0]).toMatchObject({ urs: null, urs_applies: false });
  });

  it('refuses a URS sent when Item Master Column V (ursRequire) is false (422) and saves nothing', async () => {
    const itemId = await newItem(false);
    const res = await request(app).post('/api/v1/indents').set(auth(adminToken))
      .send(indentBody([{ itemId: oldItemId }, { itemId, urs: urs() }], { departmentId: deptA }));
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(fieldsOf(res.body)).toEqual(['lines.1.urs']);
    expect(res.body.error.details).toMatchObject({ rule: 'URS_ITEM_NOT_REQUIRED' });
    const saved = await q<{ n: string }>('SELECT COUNT(*) AS n FROM purchase_indent_lines WHERE item_id = $1', [itemId]);
    expect(Number(saved[0]!.n)).toBe(0);
    expect(await q('SELECT 1 FROM urs_forms WHERE item_id = $1', [itemId])).toHaveLength(0);

    const po = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId, urs: urs('Direct spec') }]));
    expect(po.status, JSON.stringify(po.body)).toBe(422);
    expect(fieldsOf(po.body)).toEqual(['lines.0.urs']);
    expect(await q('SELECT 1 FROM urs_forms WHERE item_id = $1', [itemId])).toHaveLength(0);
  });

  it('applies ursRequire on Direct PO regardless of machine or requester department', async () => {
    const offItem = await newItem(false);
    const offPo = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId: offItem, machineId: machineA }], { issue: true, requesterUserId: raiserUserId }));
    expect(offPo.status, JSON.stringify(offPo.body)).toBe(201);
    expect(offPo.body.data.status).toBe('OPEN');

    const onItem = await newItem(true);
    const blocked = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId: onItem, machineId: machineB }], { issue: true }));
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
    expect(fieldsOf(blocked.body)).toEqual(['lines.0.urs']);

    const ok = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken))
      .send(poBody([{ itemId: onItem, machineId: machineB, urs: urs('Direct B spec') }], { issue: true }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const doc = await request(app).get(`/api/v1/purchase-orders/${ok.body.data.id}`).set(auth(adminToken));
    expect(doc.body.data.lines[0]).toMatchObject({ urs_applies: true });
    expect(doc.body.data.lines[0].urs).toMatchObject({ technicalSpecification: 'Direct B spec' });
  });
});
