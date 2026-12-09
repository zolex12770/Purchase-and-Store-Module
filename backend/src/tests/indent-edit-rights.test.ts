/**
 * Owner 2026-12-04 — indent edit permissions (strict approval control).
 *   Case A: once created, only a Super Admin edits an indent.
 *   Case B: a purchase order draws on it: an HOD/Admin unapproves the PO, then the indent, then edits;
 *           re-approval and re-issue follow the normal workflow.
 * Every unapproval and edit is in the audit trail with the original values.
 * Owner 5-Dec-2026 (Part 2): an APPROVED indent is AMENDED instead (indent.adjust + approval authority + a reason;
 * document-amend.test.ts): the approval stands and only what changes is decided again. Without a reason it is refused.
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
let adminToken = '';
let headToken = '';
let userToken = '';
let supplierId = 0;
let itemAId = 0;
let itemBId = 0;
let indentTypeId = 0;
let poTypeId = 0;
let departmentId = 0;
let costCentreId = 0;
let uomId = 0;
const requiredByDate = '2027-01-31';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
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
  app = createApp();

  let token = await signIn('10221', ['Admin@12345', 'Zolex@Test2026']);
  const me = await request(app).get('/api/v1/auth/me').set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(token)).send({ currentPassword: 'Admin@12345', newPassword: 'Zolex@Test2026' });
    token = await signIn('10221', ['Zolex@Test2026']);
  }
  adminToken = token;

  const lookups = await request(app).get('/api/v1/lookups/options').set(auth(adminToken));
  uomId = lookups.body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) =>
    (await request(app).post(`/api/v1/lookups/${category}`).set(auth(adminToken)).send({ code, name })).body.data.id as number;
  indentTypeId = await typeLookup('INDENT_TYPE', 'TREG', 'Test Regular');
  poTypeId = await typeLookup('PO_TYPE', 'TSTD', 'Test Standard');
  departmentId = await mk('DEPARTMENT', 'TDEPT', 'Test Department');
  costCentreId = await mk('COST_CENTRE', 'TCC', 'Test Cost Centre');
  supplierId = (await request(app).post('/api/v1/suppliers').set(auth(adminToken))
    .send({ supplierName: 'Edit Rights Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' })).body.data.id;
  itemAId = (await request(app).post('/api/v1/items').set(auth(adminToken))
    .send({ itemCode: 'ER-ITEM-A', itemDescription: 'Edit Rights Item A', uomId, standardRate: '100' })).body.data.id;
  itemBId = (await request(app).post('/api/v1/items').set(auth(adminToken))
    .send({ itemCode: 'ER-ITEM-B', itemDescription: 'Edit Rights Item B', uomId, standardRate: '250' })).body.data.id;

  const roles = await request(app).get('/api/v1/roles').set(auth(adminToken));
  const roleId = (code: string) => roles.body.data.find((r: { code: string }) => r.code === code).id;
  await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'ER-HEAD', employeeName: 'Edit Rights Purchase Head', designation: 'Head',
    password: 'Head@Test2026', roleIds: [roleId('PURCHASE_HEAD')], mustChangePassword: false,
  });
  await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'ER-USER', employeeName: 'Edit Rights Purchase User', designation: 'Buyer',
    password: 'User@Test2026', roleIds: [roleId('PURCHASE_USER')], mustChangePassword: false,
  });
  headToken = await signIn('ER-HEAD', ['Head@Test2026']);
  userToken = await signIn('ER-USER', ['User@Test2026']);
}, 180_000);

afterAll(async () => { await closeDb?.(); });

async function createIndent(token: string, qty: number, submit: boolean) {
  const res = await request(app).post('/api/v1/indents').set(auth(token)).send({
    indentTypeId, requiredByDate, departmentId, costCentreId, suggestedSupplierId: supplierId, submit,
    lines: [{ itemId: itemAId, indentQty: String(qty), estimatedRate: '100' }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as number;
}
const getIndent = async (id: number, token = adminToken) => (await request(app).get(`/api/v1/indents/${id}`).set(auth(token))).body.data;
async function editIndent(token: string, id: number, lines: { id?: number; itemId: number; indentQty: string }[]) {
  return request(app).put(`/api/v1/indents/${id}`).set(auth(token)).send({
    indentTypeId, requiredByDate, departmentId, costCentreId, suggestedSupplierId: supplierId, remarks: 'corrected',
    lines: lines.map((l) => ({ ...l, estimatedRate: '100' })),
  });
}
async function auditRows(entity: string, entityId: number) {
  const { query } = await import('../db/index.js');
  return query<{ action: string; before_data: Record<string, unknown> | null; after_data: Record<string, unknown> | null; message: string | null }>(
    'SELECT action, before_data, after_data, message FROM audit_logs WHERE entity = $1 AND entity_id = $2 ORDER BY id', [entity, String(entityId)],
  );
}

describe('Case A: once created, only a Super Admin edits an indent', () => {
  it('refuses the raiser and an approver, lets the Super Admin edit, and records the original values', async () => {
    const id = await createIndent(userToken, 10, false);
    const line = (await getIndent(id)).lines[0];

    const byUser = await editIndent(userToken, id, [{ id: line.indent_line_id ?? line.id, itemId: itemAId, indentQty: '12' }]);
    expect(byUser.status).toBe(403);
    expect(byUser.body.error.message).toMatch(/only a Super Admin can edit/i);
    expect((await getIndent(id, userToken)).viewer_edit_block).toMatch(/only a Super Admin/i);

    const byHead = await editIndent(headToken, id, [{ id: line.indent_line_id ?? line.id, itemId: itemAId, indentQty: '12' }]);
    expect(byHead.status).toBe(403);

    expect((await getIndent(id, adminToken)).viewer_edit_block).toBeNull();
    const bySuper = await editIndent(adminToken, id, [{ id: line.indent_line_id ?? line.id, itemId: itemAId, indentQty: '12' }]);
    expect(bySuper.status, JSON.stringify(bySuper.body)).toBe(200);
    expect(Number(bySuper.body.data.lines[0].indent_qty)).toBe(12);

    const update = (await auditRows('purchase_indent', id)).find((r) => r.action === 'UPDATE')!;
    expect((update.before_data!.lines as { qty: string }[])[0]!.qty).toMatch(/^10(\.0+)?$/);
    expect((update.after_data!.lines as { qty: string }[])[0]!.qty).toBe('12');
    expect(update.before_data!.remarks).toBe('');
  });

  it('a Super Admin edit of an approved indent is an amendment: it needs a reason and the approval stands (owner 5-Dec-2026)', async () => {
    const id = await createIndent(adminToken, 5, true);
    expect((await request(app).post(`/api/v1/indents/${id}/approve`).set(auth(headToken)).send({})).status).toBe(200);
    const doc = await getIndent(id);
    expect(doc.viewer_edit_mode).toBe('AMEND');
    expect(doc.viewer_edit_resets_approval).toBe(false);
    const lineRef = { id: doc.lines[0].indent_line_id ?? doc.lines[0].id, itemId: itemAId, indentQty: '7' };
    const noReason = await editIndent(adminToken, id, [lineRef]);
    expect(noReason.status).toBe(422);
    expect(JSON.stringify(noReason.body.error)).toContain('amendReason');
    const res = await request(app).put(`/api/v1/indents/${id}`).set(auth(adminToken)).send({
      indentTypeId, requiredByDate, departmentId, costCentreId, suggestedSupplierId: supplierId, remarks: 'corrected',
      lines: [{ ...lineRef, estimatedRate: '100' }], amendReason: 'quantity corrected after approval',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.status).toBe('APPROVED');
    const actions = (await auditRows('purchase_indent', id)).map((r) => r.action);
    expect(actions).toContain('AMEND');
    expect(actions).not.toContain('UNAPPROVE');
  });
});

describe('Case B: a purchase order draws on the indent', () => {
  it('PO unapprove, then indent unapprove, then the HOD/Admin edits; re-approval and re-issue as normal', async () => {
    const indentId = await createIndent(adminToken, 10, true);
    expect((await request(app).post(`/api/v1/indents/${indentId}/approve`).set(auth(headToken)).send({})).status).toBe(200);
    const lineId = Number((await getIndent(indentId)).lines[0].indent_line_id ?? (await getIndent(indentId)).lines[0].id);
    const po = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken)).send({
      deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
      lines: [{ itemId: itemAId, poQty: '6', rate: '100', discountPct: '0', sources: [{ indentLineId: lineId, consumedQty: '6' }] }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const poId = po.body.data.id as number;
    const poNo = po.body.data.po_no as string;

    // Editing it while approved is an amendment (owner 2026-12-05): without a reason it is refused, even for the Super Admin.
    const superEdit = await editIndent(adminToken, indentId, [{ id: lineId, itemId: itemAId, indentQty: '12' }]);
    expect(superEdit.status).toBe(422);
    expect(JSON.stringify(superEdit.body.error)).toContain('amendReason');
    expect((await editIndent(headToken, indentId, [{ id: lineId, itemId: itemAId, indentQty: '12' }])).status).toBe(422);

    // The indent cannot be unapproved before its PO, and the message names the PO.
    const early = await request(app).post(`/api/v1/indents/${indentId}/unapprove`).set(auth(headToken)).send({ reason: 'qty wrong' });
    expect(early.status).toBe(422);
    expect(early.body.error.message).toContain(poNo);

    // PO unapprove: HOD/Admin only (a Purchase User lacks the right), with a reason.
    expect((await request(app).post(`/api/v1/purchase-orders/${poId}/unapprove`).set(auth(userToken)).send({ reason: 'x' })).status).toBe(403);
    expect((await request(app).post(`/api/v1/purchase-orders/${poId}/unapprove`).set(auth(headToken)).send({})).status).toBe(422);
    const poBack = await request(app).post(`/api/v1/purchase-orders/${poId}/unapprove`).set(auth(headToken)).send({ reason: 'indent qty wrong' });
    expect(poBack.status, JSON.stringify(poBack.body)).toBe(200);
    expect((await request(app).get(`/api/v1/purchase-orders/${poId}`).set(auth(adminToken))).body.data.status).toBe('DRAFT');
    const poAudit = (await auditRows('purchase_order', poId)).find((r) => r.action === 'UNAPPROVE')!;
    expect(poAudit.before_data!.status).toBe('OPEN');
    expect(poAudit.message).toBe('indent qty wrong');

    // Still approved: an edit without a reason is still refused.
    expect((await editIndent(headToken, indentId, [{ id: lineId, itemId: itemAId, indentQty: '12' }])).status).toBe(422);
    const unapproved = await request(app).post(`/api/v1/indents/${indentId}/unapprove`).set(auth(headToken)).send({ reason: 'qty wrong' });
    expect(unapproved.status, JSON.stringify(unapproved.body)).toBe(200);

    // A Purchase User still may not edit; the HOD/Admin may, within what the draft PO holds.
    expect((await editIndent(userToken, indentId, [{ id: lineId, itemId: itemAId, indentQty: '12' }])).status).toBe(403);
    const below = await editIndent(headToken, indentId, [{ id: lineId, itemId: itemAId, indentQty: '4' }]);
    expect(below.status).toBe(422);
    expect(below.body.error.message).toContain(poNo);
    const otherItem = await editIndent(headToken, indentId, [{ id: lineId, itemId: itemBId, indentQty: '12' }]);
    expect(otherItem.status).toBe(422);
    const edited = await editIndent(headToken, indentId, [{ id: lineId, itemId: itemAId, indentQty: '12' }, { itemId: itemBId, indentQty: '3' }]);
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data.lines).toHaveLength(2);

    // The PO is not issued again before the indent is approved again.
    const reissueEarly = await request(app).post(`/api/v1/purchase-orders/${poId}/issue`).set(auth(headToken)).send({});
    expect(reissueEarly.status).toBe(422);
    expect(reissueEarly.body.error.message).toMatch(/approve the indent again/i);

    expect((await request(app).post(`/api/v1/indents/${indentId}/submit`).set(auth(headToken)).send({})).status).toBe(200);
    expect((await request(app).post(`/api/v1/indents/${indentId}/approve`).set(auth(headToken)).send({})).status).toBe(200);
    const reissued = await request(app).post(`/api/v1/purchase-orders/${poId}/issue`).set(auth(headToken)).send({});
    expect(reissued.status, JSON.stringify(reissued.body)).toBe(200);

    const indentAudit = await auditRows('purchase_indent', indentId);
    const upd = indentAudit.filter((r) => r.action === 'UPDATE').at(-1)!;
    expect((upd.before_data!.lines as { qty: string }[])[0]!.qty).toMatch(/^10(\.0+)?$/);
    expect(indentAudit.map((r) => r.action)).toEqual(expect.arrayContaining(['UNAPPROVE', 'UPDATE', 'SUBMIT', 'APPROVE']));
    expect(indentAudit.find((r) => r.action === 'UNAPPROVE')!.message).toBe('qty wrong');
  });

  it('a received PO cannot be unapproved', async () => {
    const indentId = await createIndent(adminToken, 4, true);
    expect((await request(app).post(`/api/v1/indents/${indentId}/approve`).set(auth(headToken)).send({})).status).toBe(200);
    const doc = await getIndent(indentId);
    const lineId = Number(doc.lines[0].indent_line_id ?? doc.lines[0].id);
    const po = await request(app).post('/api/v1/purchase-orders').set(auth(adminToken)).send({
      deliveryDate: '2099-12-31', supplierId, poTypeId, issue: true,
      lines: [{ itemId: itemAId, poQty: '4', rate: '100', discountPct: '0', sources: [{ indentLineId: lineId, consumedQty: '4' }] }],
    });
    expect(po.status).toBe(201);
    const pol = (await request(app).get(`/api/v1/purchase-orders/${po.body.data.id}`).set(auth(adminToken))).body.data.lines[0];
    const grn = await request(app).post('/api/v1/grn').set(auth(adminToken)).send({
      poId: po.body.data.id, invoiceNo: 'INV-ER-1', invoiceDate: '2026-12-04',
      lines: [{ poLineId: pol.po_line_id ?? pol.id, grnQty: '2' }],
    });
    expect(grn.status, JSON.stringify(grn.body)).toBe(201);
    const res = await request(app).post(`/api/v1/purchase-orders/${po.body.data.id}/unapprove`).set(auth(headToken)).send({ reason: 'x' });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/already received/i);
  });
});
