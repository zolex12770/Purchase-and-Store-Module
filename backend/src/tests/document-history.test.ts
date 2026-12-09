/**
 * Document History (migration 069) and the requisition close logic, end to end through the
 * real app on a fresh PGlite database: a requisition is created, approved, partly issued,
 * a line short-closed and reopened, the issue reversed and the requisition cancelled; every
 * step must leave exactly the document- and line-level history rows it should, with the
 * actor, requester, reason and source, and the table must refuse every edit.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let closeDb: () => Promise<void>;
let dbQuery: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

let adminToken = '';
let hodToken = '';
let storeToken = '';
let requesterToken = '';
let uomId = 0;
let costCentreId = 0;
let machineId = 0;
let deptId = 0;
let itemId = 0;
let item2Id = 0;
let supplierId = 0;
let hodUserId = 0;
let requesterId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${employeeId}`);
}

async function history(params: Record<string, string>, token = adminToken) {
  const qs = new URLSearchParams(params).toString();
  const res = await request(app).get(`/api/v1/history?${qs}`).set(auth(token));
  expect(res.status).toBe(200);
  return res.body as { data: Record<string, any>[]; meta: Record<string, any> };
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
  dbQuery = (sql, params) => db.query(sql, params) as Promise<{ rows: Record<string, unknown>[] }>;

  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
  app = createApp();

  adminToken = await signIn('10221', ['Admin@12345']);
  const me0 = await request(app).get('/api/v1/auth/me').set(auth(adminToken));
  if (me0.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(adminToken))
      .send({ currentPassword: 'Admin@12345', newPassword: 'Zolex@Test2026' });
    adminToken = await signIn('10221', ['Zolex@Test2026']);
  }

  const lookups = await request(app).get('/api/v1/lookups/options').set(auth(adminToken));
  uomId = lookups.body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) => {
    const res = await request(app).post(`/api/v1/lookups/${category}`).set(auth(adminToken)).send({ code, name });
    expect(res.status).toBe(201);
    return res.body.data.id as number;
  };
  costCentreId = await mk('COST_CENTRE', 'TDH-CC', 'History Cost Centre');
  deptId = await mk('DEPARTMENT', 'TDH-D', 'History Dept');
  machineId = await mk('MACHINE', 'TDH-M', 'History Machine');

  const supplier = await request(app).post('/api/v1/suppliers').set(auth(adminToken))
    .send({ supplierName: 'History Supplier Pvt Ltd', city: 'Pune', state: 'Maharashtra', paymentTerms: 'NET30' });
  supplierId = supplier.body.data.id;
  const item = await request(app).post('/api/v1/items').set(auth(adminToken))
    .send({ itemCode: 'TDH-ITEM-1', itemDescription: 'History Item One', uomId, standardRate: '10' });
  itemId = item.body.data.id;
  const item2 = await request(app).post('/api/v1/items').set(auth(adminToken))
    .send({ itemCode: 'TDH-ITEM-2', itemDescription: 'History Item Two', uomId, standardRate: '10' });
  item2Id = item2.body.data.id;

  const roles = await request(app).get('/api/v1/roles').set(auth(adminToken));
  const roleId = (code: string) => roles.body.data.find((r: { code: string }) => r.code === code).id;
  await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'T-DH-HOD', employeeName: 'History HOD', designation: 'HOD',
    password: 'DhHod@Test2026', roleIds: [roleId('EMPLOYEE')], mustChangePassword: false,
  });
  await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'T-DH-STORE', employeeName: 'History Store', designation: 'Store',
    password: 'DhStore@Test2026', roleIds: [roleId('STORE_USER')], mustChangePassword: false,
  });
  const reqUser = await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'T-DH-REQ', employeeName: 'History Requester', designation: 'Operator',
    password: 'DhReq@Test2026', roleIds: [roleId('EMPLOYEE')], mustChangePassword: false, departmentId: deptId,
  });
  expect(reqUser.status).toBe(201);
  hodToken = await signIn('T-DH-HOD', ['DhHod@Test2026']);
  storeToken = await signIn('T-DH-STORE', ['DhStore@Test2026']);
  requesterToken = await signIn('T-DH-REQ', ['DhReq@Test2026']);
  hodUserId = (await request(app).get('/api/v1/auth/me').set(auth(hodToken))).body.data.id;
  requesterId = (await request(app).get('/api/v1/auth/me').set(auth(requesterToken))).body.data.id;
  await request(app).put(`/api/v1/requisitions/departments/${deptId}/hod`).set(auth(adminToken)).send({ hodUserId });

  // Stock for the issues: a posted direct GRN.
  const grn = await request(app).post('/api/v1/grn').set(auth(adminToken)).send({
    mode: 'DIRECT', supplierId, post: true,
    lines: [{ itemId, grnQty: '100', rate: '10' }, { itemId: item2Id, grnQty: '100', rate: '10' }],
  });
  expect(grn.status).toBe(201);
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('Document History — a requisition from creation to cancellation', () => {
  let reqId = 0;
  let reqNo = '';
  let line1 = 0;
  let line2 = 0;
  let slipId = 0;

  it('records the GRN that put stock in (document RECEIVE + line RECEIVE, actor and source ERP)', async () => {
    const h = await history({ module: 'GRN', dateFrom: '2000-01-01' });
    const doc = h.data.find((r) => r.level === 'DOCUMENT');
    expect(doc?.action).toBe('RECEIVE');
    expect(doc?.source).toBe('ERP');
    expect(doc?.actor_user_id).toBeTruthy();
    expect(h.data.filter((r) => r.level === 'LINE' && r.action === 'RECEIVE').map((r) => Number(r.new_qty)).sort()).toEqual([100, 100]);
  });

  it('create + submit: one document CREATE and one line CREATE per line, by the requester, with Requested By', async () => {
    const res = await request(app).post('/api/v1/requisitions').set(auth(requesterToken)).send({
      machineId, costCentreId, remarks: 'history test',
      lines: [{ itemId, requestedQty: '10', remarks: '' }, { itemId: item2Id, requestedQty: '5', remarks: '' }],
      submit: true,
    });
    expect(res.status).toBe(201);
    reqId = res.body.data.id;
    reqNo = res.body.data.requisition_no;
    const detail = await request(app).get(`/api/v1/requisitions/${reqId}`).set(auth(adminToken));
    line1 = detail.body.data.lines.find((l: any) => l.item_id === itemId).requisition_line_id;
    line2 = detail.body.data.lines.find((l: any) => l.item_id === item2Id).requisition_line_id;

    const h = await history({ documentNo: reqNo });
    expect(h.data).toHaveLength(3);
    const doc = h.data.find((r) => r.level === 'DOCUMENT')!;
    expect(doc).toMatchObject({ module: 'REQUISITION', action: 'CREATE', new_status: 'PENDING_APPROVAL', source: 'ERP', actor_name: 'History Requester' });
    expect(doc.requested_by).toBe('History Requester (T-DH-REQ)');
    const lines = h.data.filter((r) => r.level === 'LINE');
    expect(lines.map((r) => r.item_code).sort()).toEqual(['TDH-ITEM-1', 'TDH-ITEM-2']);
    expect(lines.every((r) => r.action === 'CREATE' && r.qty_label === 'Requested Qty')).toBe(true);
  });

  it('approve: document APPROVE (PENDING_APPROVAL -> APPROVED) and line APPROVE with the approved quantity, by the HOD', async () => {
    const res = await request(app).post(`/api/v1/requisitions/${reqId}/approve`).set(auth(hodToken)).send({});
    expect(res.status).toBe(200);
    const h = await history({ documentNo: reqNo, action: 'APPROVE' });
    const doc = h.data.find((r) => r.level === 'DOCUMENT');
    expect(doc).toMatchObject({ previous_status: 'PENDING_APPROVAL', new_status: 'APPROVED', actor_name: 'History HOD' });
  });

  it('partial issue: the slip (document + line ISSUE with qty), and the requisition ISSUE to PARTIALLY_ISSUED; receiver recorded', async () => {
    const detail = await request(app).get(`/api/v1/requisitions/${reqId}`).set(auth(storeToken));
    expect(detail.status).toBe(200);
    const res = await request(app).post(`/api/v1/requisitions/${reqId}/issue`).set(auth(storeToken)).send({
      lines: [{ requisitionLineId: line1, issueQty: '4' }], remarks: 'part', receivedByUserId: requesterId,
    });
    expect(res.status).toBe(201);
    slipId = res.body.data.issueId;
    const slipNo = res.body.data.issueSlipNo as string;
    const h = await history({ documentNo: slipNo });
    expect(h.data.map((r) => `${r.level}:${r.action}`).sort()).toEqual(['DOCUMENT:ISSUE', 'LINE:ISSUE']);
    const line = h.data.find((r) => r.level === 'LINE')!;
    expect(Number(line.new_qty)).toBe(4);
    expect(line.related_document_no).toBe(reqNo);
    expect(line.item_code).toBe('TDH-ITEM-1');
    expect(h.data.find((r) => r.level === 'DOCUMENT')!).toMatchObject({ requested_by: 'History Requester (T-DH-REQ)', reason: 'Received by History Requester (T-DH-REQ)' });
    // The related document filter finds the slip from the requisition number too.
    const byReq = await history({ documentNo: reqNo, module: 'REQUISITION_ISSUE' });
    expect(byReq.data.length).toBe(2);
    const st = await history({ documentNo: reqNo, module: 'REQUISITION', action: 'ISSUE' });
    expect(st.data[0]).toMatchObject({ previous_status: 'APPROVED', new_status: 'PARTIALLY_ISSUED', actor_name: 'History Store' });
  });

  it('short-close needs a reason; closing the pending line 2 keeps line 1 pending (requisition stays open)', async () => {
    const noReason = await request(app).post(`/api/v1/requisitions/${reqId}/lines/${line2}/short-close`).set(auth(storeToken)).send({});
    expect(noReason.status).toBe(422);
    const outsider = await request(app).post(`/api/v1/requisitions/${reqId}/lines/${line2}/short-close`).set(auth(requesterToken)).send({ reason: 'not needed any more' });
    expect(outsider.status).toBe(403);
    const res = await request(app).post(`/api/v1/requisitions/${reqId}/lines/${line2}/short-close`).set(auth(storeToken)).send({ reason: 'Item obsolete, not issued' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('PARTIALLY_ISSUED');
    const detail = await request(app).get(`/api/v1/requisitions/${reqId}`).set(auth(adminToken));
    const l1 = detail.body.data.lines.find((l: any) => l.requisition_line_id === line1);
    const l2 = detail.body.data.lines.find((l: any) => l.requisition_line_id === line2);
    expect(Number(l1.pending_qty)).toBe(6);
    expect(l2.line_status).toBe('SHORT_CLOSED');
    expect(Number(l2.pending_qty)).toBe(0);
    expect(Number(l2.short_closed_qty)).toBe(5);
    const h = await history({ documentNo: reqNo, action: 'SHORT_CLOSE' });
    expect(h.data).toHaveLength(1);
    expect(h.data[0]).toMatchObject({ level: 'LINE', reason: 'Item obsolete, not issued', previous_status: 'OPEN', new_status: 'SHORT_CLOSED', actor_name: 'History Store' });
    // Issuing against a short-closed line is refused.
    const issue = await request(app).post(`/api/v1/requisitions/${reqId}/issue`).set(auth(storeToken)).send({ lines: [{ requisitionLineId: line2, issueQty: '1' }] });
    expect(issue.status).toBe(422);
  });

  it('short-closing the last pending line completes the requisition as CLOSED (document CLOSE with the reason)', async () => {
    const res = await request(app).post(`/api/v1/requisitions/${reqId}/lines/${line1}/short-close`).set(auth(storeToken)).send({ reason: 'Balance not required' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('CLOSED');
    const h = await history({ documentNo: reqNo, module: 'REQUISITION', action: 'CLOSE' });
    expect(h.data[0]).toMatchObject({ level: 'DOCUMENT', previous_status: 'PARTIALLY_ISSUED', new_status: 'CLOSED', reason: 'Balance not required' });
    const issue = await request(app).post(`/api/v1/requisitions/${reqId}/issue`).set(auth(storeToken)).send({ lines: [{ requisitionLineId: line1, issueQty: '1' }] });
    expect(issue.status).toBe(422);
  });

  it('reopening a line reopens the requisition (line REOPEN + document REOPEN, reason kept)', async () => {
    const res = await request(app).post(`/api/v1/requisitions/${reqId}/lines/${line1}/reopen`).set(auth(storeToken)).send({ reason: 'Required again by production' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('PARTIALLY_ISSUED');
    const h = await history({ documentNo: reqNo, action: 'REOPEN' });
    expect(h.data.map((r) => r.level).sort()).toEqual(['DOCUMENT', 'LINE']);
    expect(h.data.every((r) => r.reason === 'Required again by production')).toBe(true);
  });

  it('reversing the slip: slip REVERSE with its reason and the requisition back to APPROVED', async () => {
    const res = await request(app).post(`/api/v1/requisitions/${reqId}/issues/${slipId}/reverse`).set(auth(storeToken)).send({ reason: 'Wrong item issued' });
    expect(res.status).toBe(200);
    const h = await history({ documentNo: reqNo, action: 'REVERSE' });
    expect(h.data[0]).toMatchObject({ module: 'REQUISITION_ISSUE', previous_status: 'POSTED', new_status: 'REVERSED', reason: 'Wrong item issued' });
    const st = await history({ documentNo: reqNo, module: 'REQUISITION', action: 'STATUS_CHANGE' });
    expect(st.data[0]).toMatchObject({ previous_status: 'PARTIALLY_ISSUED', new_status: 'APPROVED' });
  });

  it('cancel: document CANCEL with the reason; a status recompute that changes nothing records nothing', async () => {
    const before = (await history({ documentNo: reqNo })).meta.total;
    const res = await request(app).post(`/api/v1/requisitions/${reqId}/cancel`).set(auth(requesterToken)).send({ reason: 'No longer needed' });
    expect(res.status).toBe(200);
    const h = await history({ documentNo: reqNo, action: 'CANCEL' });
    expect(h.data[0]).toMatchObject({ previous_status: 'APPROVED', new_status: 'CANCELLED', reason: 'No longer needed', actor_name: 'History Requester' });
    expect((await history({ documentNo: reqNo })).meta.total).toBe(before + 1);
  });

  it('filters combine (item + action + employee + level) and page with correct totals', async () => {
    const h = await history({ itemCode: 'TDH-ITEM-1', action: 'ISSUE', level: 'LINE' });
    expect(h.meta.total).toBe(1);
    const byEmployee = await history({ employee: 'History Store', documentNo: reqNo });
    expect(byEmployee.data.every((r) => r.actor_name === 'History Store')).toBe(true);
    const paged = await history({ documentNo: reqNo, pageSize: '2', page: '2' });
    expect(paged.data).toHaveLength(2);
    expect(paged.meta.total).toBeGreaterThan(4);
    const meta = await request(app).get('/api/v1/history/meta').set(auth(adminToken));
    expect(meta.body.data.historyStartedAt).toBeTruthy();
  });

  it('access follows the documents: an employee sees requisition history only, and cannot export it', async () => {
    const h = await history({ dateFrom: '2000-01-01' }, requesterToken);
    expect(h.meta.modules).toEqual(expect.arrayContaining(['REQUISITION']));
    expect(h.meta.modules).not.toContain('GRN');
    expect(h.data.every((r) => r.module !== 'GRN')).toBe(true);
    const exp = await request(app).get('/api/v1/history/export?module=REQUISITION').set(auth(requesterToken));
    expect(exp.status).toBe(403);
  });

  it('exports the filtered history as Excel', async () => {
    const res = await request(app).get(`/api/v1/history/export?documentNo=${encodeURIComponent(reqNo)}`).set(auth(adminToken))
      .buffer(true).parse((r, cb) => { const chunks: Buffer[] = []; r.on('data', (c: Buffer) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Buffer);
    const ws = wb.worksheets[0]!;
    const all: string[] = [];
    ws.eachRow((row) => all.push(String(row.getCell(4).value ?? '')));
    const total = (await history({ documentNo: reqNo })).meta.total as number;
    expect(all.filter((v) => v === reqNo).length + all.filter((v) => /^IS|^ISS|SLIP/i.test(v)).length).toBeGreaterThan(0);
    expect(ws.rowCount).toBeGreaterThanOrEqual(total + 6);
  });
});

describe('Document History is append-only, in the database', () => {
  it('refuses UPDATE, DELETE, TRUNCATE and a direct INSERT', async () => {
    await expect(dbQuery("UPDATE document_history SET reason = 'x'")).rejects.toThrow(/append-only/);
    await expect(dbQuery('DELETE FROM document_history')).rejects.toThrow(/append-only/);
    await expect(dbQuery('TRUNCATE document_history')).rejects.toThrow(/append-only/);
    await expect(dbQuery(
      "INSERT INTO document_history (module, document_type, level, action, actor_name, source, table_name) VALUES ('X','X','DOCUMENT','CREATE','me','ERP','x')",
    )).rejects.toThrow(/history triggers/);
  });

  it('a change made with no actor is recorded as SYSTEM, never as a user', async () => {
    const r = await dbQuery("SELECT id FROM requisition_headers ORDER BY id DESC LIMIT 1");
    await dbQuery("UPDATE requisition_headers SET remarks = 'changed by a script' WHERE id = $1", [r.rows[0]!.id]);
    const h = await dbQuery("SELECT action, actor_name, source, actor_user_id, changed_fields FROM document_history WHERE table_name = 'requisition_headers' ORDER BY id DESC LIMIT 1");
    expect(h.rows[0]).toMatchObject({ action: 'EDIT', actor_name: 'SYSTEM', source: 'SYSTEM', actor_user_id: null });
    expect(h.rows[0]!.changed_fields).toEqual(['remarks']);
  });

  it('records where a change came from: the Google replica import, the business-sheet import, a Job Work sheet row', async () => {
    const { getDatabase } = await import('../db/driver.js');
    const { withTransaction } = await import('../db/index.js');
    const { runWithActor } = await import('../core/actor-context.js');
    const d = await getDatabase();
    const id = (await dbQuery('SELECT id FROM requisition_headers ORDER BY id DESC LIMIT 1')).rows[0]!.id;
    const last = async () => (await dbQuery(
      "SELECT action, actor_name, source FROM document_history WHERE table_name = 'requisition_headers' ORDER BY id DESC LIMIT 1")).rows[0];

    // The replica's import marks its own transaction (google-db/import.ts), even when an administrator started it.
    await runWithActor({ userId: null, name: 'An administrator', source: 'ERP' }, () => withTransaction(async (tx) => {
      await tx.query("SET LOCAL zolex.sync_source = 'GOOGLE_IMPORT'");
      await tx.query("UPDATE requisition_headers SET remarks = 'from the replica sheet' WHERE id = $1", [id]);
    }));
    expect(await last()).toMatchObject({ action: 'EDIT', source: 'GOOGLE_DB', actor_name: 'An administrator' });

    // The business-sheet import runs as GOOGLE_SHEET (google-sync/engine.ts runSync).
    await runWithActor({ userId: null, name: 'Google Sheet import', source: 'GOOGLE_SHEET' }, () =>
      withTransaction((tx) => tx.query("UPDATE requisition_headers SET remarks = 'from the business sheet' WHERE id = $1", [id])));
    expect(await last()).toMatchObject({ source: 'GOOGLE_SHEET', actor_name: 'Google Sheet import' });

    // Job Work: one row per register, inserted as the sheet ingest does (source SHEET), then closed in the ERP.
    await d.query(`INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, item_name, item_code, outward_qty, status, source)
                   VALUES ('JW-T1', DATE '2026-11-30', 'Vendor', 'JW item', 'JWI-1', 10, 'Pending', 'SHEET')`);
    await d.query(`INSERT INTO jw_conversion_inward (challan_no, receipt_no, receipt_date, vendor_name, item_name, item_code, received_qty, source)
                   VALUES ('JW-T1', 'JWR-T1', DATE '2026-11-30', 'Vendor', 'JW item', 'JWI-1', 4, 'SHEET')`);
    await d.query(`INSERT INTO jw_fms_outward (dc_no, unique_code, entry_date, item_name, item_code, qty_nos, status, requested_by, source)
                   VALUES ('DC-T1', 'U-T1', DATE '2026-11-30', 'FMS item', 'FMS-1', 7, 'Open', 'Some Requester', 'SHEET')`);
    await d.query(`INSERT INTO jw_fms_inward (unique_code, receipt_no, receipt_date, item_name, item_code, received_qty, delivery_challan_no, source)
                   VALUES ('U-T1', 'FR-T1', DATE '2026-11-30', 'FMS item', 'FMS-1', 7, 'DC-T1', 'SHEET')`);
    await d.query(`INSERT INTO jw_gate_pass_outward (gate_pass_no, unique_code, item_entry_date, item_description, item_code, issue_qty, closure_status, source)
                   VALUES ('RGO-T1', 'G-T1', DATE '2026-11-30', 'Gate pass item', 'GP-1', 3, 'Open', 'SHEET')`);
    await d.query(`INSERT INTO jw_gate_pass_inward (unique_code, receipt_no, receive_date, gate_pass_no, receive_qty, source)
                   VALUES ('G-T1', 'RGI-T1', DATE '2026-11-30', 'RGO-T1', 3, 'SHEET')`);
    await runWithActor({ userId: null, name: 'Store Keeper', source: 'ERP' }, () =>
      withTransaction((tx) => tx.query("UPDATE jw_gate_pass_outward SET closure_status = 'Close' WHERE gate_pass_no = 'RGO-T1'")));
    const jw = (await dbQuery(
      `SELECT document_type, document_no, related_document_no, action, previous_status, new_status, new_qty::float AS qty, source, actor_name, requested_by
         FROM document_history WHERE module = 'JOB_WORK' ORDER BY id`)).rows;
    expect(jw.map((r) => `${r.document_no}:${r.action}:${r.source}`)).toEqual([
      'JW-T1:ISSUE:GOOGLE_SHEET', 'JWR-T1:RECEIVE:GOOGLE_SHEET', 'DC-T1:ISSUE:GOOGLE_SHEET', 'FR-T1:RECEIVE:GOOGLE_SHEET',
      'RGO-T1:ISSUE:GOOGLE_SHEET', 'RGI-T1:RECEIVE:GOOGLE_SHEET', 'RGO-T1:CLOSE:ERP',
    ]);
    expect(jw[2]).toMatchObject({ qty: 7, requested_by: 'Some Requester', related_document_no: 'U-T1' });
    expect(jw[6]).toMatchObject({ previous_status: 'Open', new_status: 'Close', actor_name: 'Store Keeper' });
  });

  it('a backup restore keeps the history and records no new events', async () => {
    const { collectBackupData, restoreFromPayload } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const before = await dbQuery('SELECT count(*)::int AS n, max(id) AS m FROM document_history');
    const { data } = await collectBackupData(async (sql) => (await dbQuery(sql)).rows as any);
    expect(data.document_history!.length).toBe(before.rows[0]!.n);
    await withTransaction((tx) => restoreFromPayload(tx, { data } as any));
    const after = await dbQuery('SELECT count(*)::int AS n, max(id) AS m FROM document_history');
    expect(after.rows[0]).toEqual(before.rows[0]);
    // And an old backup without the table keeps the live history as it was.
    const old = { ...data } as Record<string, unknown>;
    delete old.document_history;
    await withTransaction((tx) => restoreFromPayload(tx, { data: old } as any));
    const kept = await dbQuery('SELECT count(*)::int AS n FROM document_history');
    expect(kept.rows[0]!.n).toBe(before.rows[0]!.n);
    // The guard is back on once the restore's transaction ended.
    await expect(dbQuery('DELETE FROM document_history')).rejects.toThrow(/append-only/);
  });
});
