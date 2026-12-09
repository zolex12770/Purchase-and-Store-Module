/**
 * Owner, 2-Dec: "comprehensive filters throughout all tabs and subtabs" and one Employee / Requested
 * By list. Verifies:
 * - GET /lookups/employees: each employee once (id, name, code), active first, inactive flagged;
 *   /lookups/users its active part; a user created a moment ago is in both at once;
 * - the document-number filter (docNo) on the Indent, PO, GRN and Requisition lists, combined with
 *   the other filters (AND), and the same rows in the list's export;
 * - the indent approval-status filter and the PO "GRN pending" filter;
 * - the PDF copy of a list export (selected records via ids).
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
let deptId = 0;
let costCentreId = 0;
let uomId = 0;
let itemId = 0;
let supplierId = 0;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const qs = (params: Record<string, unknown>) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : '';
};

async function signIn(employeeId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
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
  const { query } = await import('../db/index.js');

  ensureStorageDirs();
  const db = await getDatabase();
  closeDb = closeDatabase;
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  // Direct POs and requisitions of items without stock: the indent rule and the Zero Live Stock
  // rule have their own tests (po-from-indent, requisition-zero-stock).
  await query(`UPDATE app_settings SET value = '"NOT_REQUIRED"'::jsonb WHERE key = 'purchasing.indent_required'`);
  await query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");

  app = createApp();

  let token = await signIn('10221', ['Admin@12345', 'Zolex@Test2026']);
  const me = await request(app).get(api('/auth/me')).set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post(api('/auth/change-password')).set(auth(token))
      .send({ currentPassword: 'Admin@12345', newPassword: 'Zolex@Test2026' });
    token = await signIn('10221', ['Zolex@Test2026']);
  }
  adminToken = token;

  const lookups = await request(app).get(api('/lookups/options')).set(auth(adminToken));
  uomId = lookups.body.data.UOM[0].id;
  const mk = async (category: string, code: string, name: string) => {
    const res = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(res.status).toBe(201);
    return res.body.data.id as number;
  };
  deptId = await mk('DEPARTMENT', 'CF-DEPT', 'Common Filters Dept');
  costCentreId = await mk('COST_CENTRE', 'CF-CC', 'Common Filters CC');

  const supplier = await request(app).post(api('/suppliers')).set(auth(adminToken))
    .send({ supplierName: 'Common Filters Supplier', gstNo: '24AAACC1234A1Z5' });
  expect(supplier.status).toBe(201);
  supplierId = supplier.body.data.id;

  const item = await request(app).post(api('/items')).set(auth(adminToken)).send({
    itemCode: 'CF-ITEM-01', itemDescription: 'Common filters item', uomId, departmentId: deptId, costCentreId, standardRate: '10.00',
  });
  expect(item.status).toBe(201);
  itemId = item.body.data.id;
});

afterAll(async () => {
  if (closeDb) await closeDb();
});

describe('the shared employee list (GET /lookups/employees)', () => {
  it('lists each employee once with id, name and code, active first, inactive flagged; /lookups/users is the active part', async () => {
    const roles = await request(app).get(api('/roles')).set(auth(adminToken));
    const employeeRole = roles.body.data.find((r: { code: string }) => r.code === 'EMPLOYEE')?.id ?? roles.body.data[0].id;
    const mkUser = async (employeeId: string, employeeName: string) => {
      const res = await request(app).post(api('/users')).set(auth(adminToken)).send({
        employeeId, employeeName, designation: 'Staff', password: 'Zolex@Test2026', mustChangePassword: false,
        roleIds: [employeeRole], departmentId: deptId,
      });
      expect(res.status).toBe(201);
      return res.body.data.id as number;
    };
    // Read once, so a stale cache would show up below.
    expect((await request(app).get(api('/lookups/employees')).set(auth(adminToken))).status).toBe(200);

    const active = await mkUser('CF100', 'Rohit Kumar');
    const sameName = await mkUser('CF200', 'Rohit  Kumar');
    const leaver = await mkUser('CF050', 'Aaron Leaver');
    expect((await request(app).delete(api(`/users/${leaver}`)).set(auth(adminToken))).status).toBe(200);

    const all = await request(app).get(api('/lookups/employees')).set(auth(adminToken));
    expect(all.status).toBe(200);
    const list = all.body.data as { id: number; employeeId: string; employeeName: string; isActive: boolean; departmentName: string | null }[];
    // Created a moment ago and listed at once: the user routes clear the cached list.
    const mine = list.filter((e) => [active, sameName, leaver].includes(e.id));
    expect(mine.map((e) => [e.employeeId, e.employeeName, e.isActive])).toEqual([
      ['CF100', 'Rohit Kumar', true],
      ['CF200', 'Rohit Kumar', true], // spaces collapsed; told apart by the code
      ['CF050', 'Aaron Leaver', false], // inactive after every active employee, though first by name
    ]);
    expect(mine[0]!.departmentName).toBe('Common Filters Dept');
    expect(new Set(list.map((e) => e.id)).size).toBe(list.length);
    const firstInactive = list.findIndex((e) => !e.isActive);
    expect(list.slice(firstInactive).every((e) => !e.isActive)).toBe(true);

    const users = await request(app).get(api('/lookups/users')).set(auth(adminToken));
    expect(users.status).toBe(200);
    const ids = (users.body.data as { id: number; isActive: boolean }[]).map((u) => u.id);
    expect(ids).toContain(active);
    expect(ids).not.toContain(leaver);
  });
});

describe('document-number and status filters on the document lists', () => {
  it('Indent: docNo and approval status, each combined with the others (AND), and the export holds the same rows', async () => {
    const mkIndent = async (submit: boolean, indentDate: string) => {
      const res = await request(app).post(api('/indents')).set(auth(adminToken)).send({
        indentDate, departmentId: deptId, costCentreId, requiredByDate: '2026-12-31',
        lines: [{ itemId, indentQty: '5' }], submit,
      });
      expect(res.status).toBe(201);
      return { id: res.body.data.id as number, no: res.body.data.indent_no as string };
    };
    const draft = await mkIndent(false, '2026-11-02');
    const submitted = await mkIndent(true, '2026-11-03');

    const ids = async (params: Record<string, unknown>) => {
      const res = await request(app).get(api(`/indents${qs(params)}`)).set(auth(adminToken));
      expect(res.status).toBe(200);
      return (res.body.data as { id: number }[]).map((r) => r.id);
    };
    // Part of the number, in any case, finds exactly that indent.
    const tail = submitted.no.slice(-6).toLowerCase();
    expect(await ids({ docNo: tail })).toEqual([submitted.id]);
    // AND with the date range: the right number outside the dates finds nothing.
    expect(await ids({ docNo: submitted.no, dateFrom: '2026-11-04' })).toEqual([]);
    // A typed % is matched as itself, not as "anything".
    expect(await ids({ docNo: '%' })).toEqual([]);

    const pending = await ids({ approvalStatus: 'PENDING_HOD' });
    expect(pending).toContain(submitted.id);
    expect(pending).not.toContain(draft.id);
    expect(await ids({ approvalStatus: 'DRAFT', docNo: draft.no })).toEqual([draft.id]);
    expect(await ids({ approvalStatus: 'PENDING_HOD,DRAFT', docNo: draft.no })).toEqual([draft.id]);

    const csv = await request(app).get(api(`/io/export/indents${qs({ format: 'csv', docNo: submitted.no })}`)).set(auth(adminToken));
    expect(csv.status).toBe(200);
    expect(csv.text).toContain(submitted.no);
    expect(csv.text).not.toContain(draft.no);
    expect(csv.text).toContain('Document no contains');
  });

  it('PO: docNo, and "GRN pending" lists only orders with quantity still to receive', async () => {
    const mkPo = async (issue: boolean) => {
      const res = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
        poDate: '2026-11-05', deliveryDate: '2026-12-31', supplierId, issue,
        lines: [{ itemId, poQty: '4', rate: '10', sources: [] }],
      });
      expect(res.status).toBe(201);
      return { id: res.body.data.id as number, no: res.body.data.po_no as string };
    };
    const draft = await mkPo(false);
    const issued = await mkPo(true);

    const ids = async (params: Record<string, unknown>) => {
      const res = await request(app).get(api(`/purchase-orders${qs(params)}`)).set(auth(adminToken));
      expect(res.status).toBe(200);
      return (res.body.data as { id: number }[]).map((r) => r.id);
    };
    expect(await ids({ docNo: issued.no })).toEqual([issued.id]);
    const pending = await ids({ grnPending: 'true' });
    expect(pending).toContain(issued.id);
    expect(pending).not.toContain(draft.id); // a draft was never sent to the supplier
    expect(await ids({ grnPending: 'true', docNo: draft.no })).toEqual([]);
    expect(await ids({ grnPending: 'false', docNo: draft.no })).toEqual([draft.id]);

    // Material to receive (GET /grn/po-items): the PO number and the item, typed.
    const lines = async (params: Record<string, unknown>) => {
      const res = await request(app).get(api(`/grn/po-items${qs({ view: 'pending', ...params })}`)).set(auth(adminToken));
      expect(res.status).toBe(200);
      return [...new Set((res.body.data as { po_no: string }[]).map((r) => r.po_no))];
    };
    expect(await lines({ docNo: issued.no.toLowerCase() })).toEqual([issued.no]);
    expect(await lines({ docNo: issued.no, itemText: 'cf-item' })).toEqual([issued.no]);
    expect(await lines({ docNo: issued.no, itemText: 'no such item' })).toEqual([]);
  });

  it('GRN and Requisition: docNo', async () => {
    const grn = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      grnDate: '2026-11-06', supplierId, mode: 'DIRECT', post: true, lines: [{ itemId, grnQty: '2', rate: '10' }],
    });
    expect(grn.status).toBe(201);
    const grnNo = grn.body.data.grn_no as string;
    const grns = await request(app).get(api(`/grn${qs({ docNo: grnNo.toLowerCase() })}`)).set(auth(adminToken));
    expect(grns.status).toBe(200);
    expect((grns.body.data as { grn_no: string }[]).map((g) => g.grn_no)).toEqual([grnNo]);

    const req = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
      requisitionDate: '2026-11-07', departmentId: deptId, costCentreId, lines: [{ itemId, requestedQty: '1' }],
    });
    expect(req.status).toBe(201);
    const reqNo = req.body.data.requisition_no as string;
    const reqs = await request(app).get(api(`/requisitions${qs({ docNo: reqNo })}`)).set(auth(adminToken));
    expect(reqs.status).toBe(200);
    expect((reqs.body.data as { requisition_no: string }[]).map((r) => r.requisition_no)).toEqual([reqNo]);
    const none = await request(app).get(api(`/requisitions${qs({ docNo: `${reqNo}-X` })}`)).set(auth(adminToken));
    expect(none.body.data).toEqual([]);
  });
});

describe('QC inspections: several suppliers, items or inspectors at once, and the GRN number', () => {
  it('accepts the filter bar\'s "12,15" lists (a second pick was refused with 422) and filters by GRN number', async () => {
    const other = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({ supplierName: 'Common Filters Other Supplier' });
    expect(other.status).toBe(201);
    const qcItem = await request(app).post(api('/items')).set(auth(adminToken)).send({
      itemCode: 'CF-QC-01', itemDescription: 'Common filters QC item', uomId, standardRate: '5.00', qcRequired: true,
    });
    expect(qcItem.status).toBe(201);
    const grn = await request(app).post(api('/grn')).set(auth(adminToken)).send({
      grnDate: '2026-11-08', supplierId, mode: 'DIRECT', post: true, lines: [{ itemId: qcItem.body.data.id, grnQty: '3', rate: '5' }],
    });
    expect(grn.status).toBe(201);
    const grnNo = grn.body.data.grn_no as string;

    const both = await request(app).get(api(`/qc/inspections${qs({ supplierId: `${supplierId},${other.body.data.id}` })}`)).set(auth(adminToken));
    expect(both.status).toBe(200);
    expect((both.body.data as { grn_no: string }[]).map((r) => r.grn_no)).toContain(grnNo);
    const onlyOther = await request(app).get(api(`/qc/inspections${qs({ supplierId: other.body.data.id })}`)).set(auth(adminToken));
    expect((onlyOther.body.data as { grn_no: string }[]).map((r) => r.grn_no)).not.toContain(grnNo);
    const byNo = await request(app).get(api(`/qc/inspections${qs({ grnNo: grnNo.slice(-5) })}`)).set(auth(adminToken));
    expect((byNo.body.data as { grn_no: string }[]).map((r) => r.grn_no)).toEqual([grnNo]);
    const stats = await request(app).get(api(`/qc/stats${qs({ supplierId: `${supplierId},${other.body.data.id}`, itemId: `${qcItem.body.data.id},${itemId}` })}`)).set(auth(adminToken));
    expect(stats.status).toBe(200);
    expect(stats.body.data.total).toBeGreaterThanOrEqual(1);
  });
});

describe('list export as PDF (owner: "Excel/PDF export" where a page lists documents)', () => {
  it('writes the chosen records as a PDF', async () => {
    const list = await request(app).get(api('/indents?pageSize=1')).set(auth(adminToken));
    const id = list.body.data[0].id as number;
    const pdf = await request(app).get(api(`/io/export/indents${qs({ format: 'pdf', ids: id })}`)).set(auth(adminToken))
      .buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.headers['content-disposition']).toMatch(/\.pdf"/);
    expect((pdf.body as Buffer).subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 60_000);

  it('refuses an unknown format', async () => {
    const res = await request(app).get(api('/io/export/indents?format=docx')).set(auth(adminToken));
    expect(res.status).toBe(422);
  });
});
