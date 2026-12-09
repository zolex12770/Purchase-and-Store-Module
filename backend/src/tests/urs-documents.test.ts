/**
 * URS documents (migration 148, URS spec "Documents"): the URS soft copy of an indent line and of a
 * Direct-PO line, and the Machine No and URS sections on the Purchase Indent print.
 *
 * The indent and the Direct PO are made through their APIs, the machine through the Machine Master
 * (lookups MACHINE under a DEPARTMENT). The line's machine and the URS rows are written by SQL, as the
 * indent / PO / URS APIs will write them (another change builds those APIs).
 *
 *   1. the indent print shows the line's Machine No under its item code and one URS section per URS
 *      line, after the lines and before the signatures; a line or an indent without them prints as before;
 *   2. the URS model: number URS/<5 digits>, the Reference and Item boxes, the sections of the paper form,
 *      the four signature boxes signed by hand (the HOD box shows the ERP approval as information only);
 *   3. the URS HTML ticks only what is ticked and escapes what was typed; the PDF is one A4 page; the
 *      Excel copy carries the same form;
 *   4. a Direct-PO URS prints its PO reference and the machine's department, and its print register
 *      follows the purchase-order rights;
 *   5. the Documents search finds a URS by its number, and its prints are counted and audited.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { typeLookup } from './type-lookups.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let storeToken = '';
let adminId = 0;
let adminName = '';
const PASSWORD = 'UrsDocs@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const RUN = crypto.randomBytes(2).toString('hex').toUpperCase();
const MACHINE_NO = `PPA-${RUN}`;

const F = {
  deptName: `URSD Maintenance ${RUN}`, machineDeptName: `URSD Press Shop ${RUN}`,
  departmentId: 0, machineDeptId: 0, costCentreId: 0, indentTypeId: 0,
  uomId: 0, uomCode: '', quoteUomId: 0, quoteUomCode: '',
  supplierA: { id: 0, name: `URSD Hydraulics Pvt Ltd ${RUN}` },
  supplierB: { id: 0, name: `URSD Fluid Power Works ${RUN}` },
  items: {} as Record<'urs' | 'plain' | 'other' | 'po', { id: number; code: string; description: string }>,
  machineId: 0, storeUserId: 0, storeName: 'URSD Store Keeper', storeCode: `T-URSD-ST-${RUN}`,
  indentId: 0, indentNo: '', ursLineId: 0, plainLineId: 0, plainIndentId: 0,
  ursId: 0, ursNo: '', poId: 0, poNo: '', poLineId: 0, poUrsId: 0, poUrsNo: '',
};

const TECH_SPEC = 'Hydraulic gear pump, 40 cc/rev\nShaft: keyed 22 mm\nMounting: SAE B 2-bolt';
const REMARKS = 'Needed before <b>shutdown</b> & audit';

const get = (path: string, token = adminToken) => request(app).get(api(path)).set(auth(token));

/** The rows of a worksheet as plain values (numbers stay numbers, an empty cell is null). */
async function sheetRows(buf: Buffer): Promise<(string | number | null)[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const out: (string | number | null)[][] = [];
  wb.worksheets[0]!.eachRow({ includeEmpty: true }, (r) => {
    // Array.from, not map: an empty cell is a hole in row.values, which map would leave as a hole.
    out.push(Array.from((r.values as unknown[]).slice(1), (v) => (v == null ? null : typeof v === 'number' ? v : String(v))));
  });
  return out;
}

/** The tick boxes of a printed form: label → ☑ / ☐. */
function ticks(html: string): Map<string, string> {
  return new Map([...html.matchAll(/<span class="check(?: on)?"><span class="tick">(☑|☐)<\/span> ([^<]+)<\/span>/g)].map((m) => [m[2]!, m[1]!]));
}

async function insertUrs(values: Record<string, unknown>): Promise<{ id: number; ursNo: string }> {
  const cols = Object.keys(values);
  const rows = await query<{ id: string; urs_no: string }>(
    `INSERT INTO urs_forms (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id, urs_no`,
    cols.map((c) => values[c]),
  );
  return { id: Number(rows[0]!.id), ursNo: rows[0]!.urs_no };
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
  // These items have no history, so with the URS rule ON their indent could not be submitted before
  // its URS exists, and the URS rows here are written after the indent (that rule is tested elsewhere).
  // A fresh test database has no setting row (rule off); this keeps it off should a row exist.
  await query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'urs.required_for_new_items'");
  app = createApp();
  const login = async (id: string, pw: string) => {
    const r = await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.accessToken as string;
  };
  adminToken = await login('10221', 'Admin@12345');
  const admin = (await query<{ id: string; n: string }>(`SELECT id, employee_name AS n FROM users WHERE employee_id = '10221'`))[0]!;
  adminId = Number(admin.id);
  adminName = admin.n;

  // The stored codes (the prints show lookups.code; /lookups/options gives the short display form).
  const uoms = await query<{ id: string; code: string }>("SELECT id, code FROM lookups WHERE category = 'UOM' AND is_active AND deleted_at IS NULL ORDER BY code");
  expect(uoms.length).toBeGreaterThanOrEqual(2);
  [F.uomId, F.uomCode, F.quoteUomId, F.quoteUomCode] = [Number(uoms[0]!.id), uoms[0]!.code, Number(uoms[1]!.id), uoms[1]!.code];
  const mk = async (category: string, body: Record<string, unknown>) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return Number(r.body.data.id);
  };
  F.departmentId = await mk('DEPARTMENT', { code: `URSD-D-${RUN}`, name: F.deptName });
  F.machineDeptId = await mk('DEPARTMENT', { code: `URSD-MD-${RUN}`, name: F.machineDeptName });
  F.costCentreId = await mk('COST_CENTRE', { code: `URSD-CC-${RUN}`, name: `URSD Cost Centre ${RUN}` });
  F.machineId = await mk('MACHINE', { code: `URSD-M-${RUN}`, name: MACHINE_NO, parentId: F.machineDeptId });
  F.indentTypeId = await typeLookup('INDENT_TYPE', `URSD-IT-${RUN}`, `URSD Maintenance Spares ${RUN}`);
  for (const s of [F.supplierA, F.supplierB]) {
    const r = await request(app).post(api('/suppliers')).set(auth(adminToken))
      .send({ supplierName: s.name, city: 'Vadodara', state: 'Gujarat', paymentTerms: 'NET30' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    s.id = Number(r.body.data.id);
  }
  for (const k of ['urs', 'plain', 'other', 'po'] as const) {
    const code = `URSD-${k.toUpperCase()}-${RUN}`;
    const description = `URSD ${k} item ${RUN}`;
    const r = await request(app).post(api('/items')).set(auth(adminToken))
      .send({ itemCode: code, itemDescription: description, uomId: F.uomId, standardRate: '10' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    F.items[k] = { id: Number(r.body.data.id), code, description };
  }
  const roles = (await get('/roles')).body.data as { id: number; code: string }[];
  const store = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: F.storeCode, employeeName: F.storeName, designation: 'test', password: PASSWORD, mustChangePassword: false,
    roleIds: [roles.find((x) => x.code === 'STORE_USER')!.id],
  });
  expect(store.status, JSON.stringify(store.body)).toBe(201);
  F.storeUserId = Number(store.body.data.id);
  storeToken = await login(F.storeCode, PASSWORD);

  // Indent: line 1 gets a machine and a URS, line 2 neither. Submitted and approved by the admin.
  const ind = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId: F.indentTypeId, departmentId: F.departmentId, costCentreId: F.costCentreId,
    requiredByDate: '2099-12-31', remarks: 'URSD pump for press line', submit: true,
    lines: [
      { itemId: F.items.urs.id, indentQty: '4', estimatedRate: '1300' },
      { itemId: F.items.plain.id, indentQty: '2', estimatedRate: '10' },
    ],
  });
  expect(ind.status, JSON.stringify(ind.body)).toBe(201);
  F.indentId = Number(ind.body.data.id);
  const ok = await request(app).post(api(`/indents/${F.indentId}/approve`)).set(auth(adminToken)).send({ reason: 'URSD approved' });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  const lines = await query<{ id: string; line_no: number; indent_no: string }>(
    `SELECT l.id, l.line_no, h.indent_no FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id
      WHERE l.indent_id = $1 ORDER BY l.line_no`, [F.indentId]);
  F.indentNo = lines[0]!.indent_no;
  F.ursLineId = Number(lines[0]!.id);
  F.plainLineId = Number(lines[1]!.id);
  await query('UPDATE purchase_indent_lines SET machine_id = $2, machine_no = $3, machine_department_id = $4 WHERE id = $1',
    [F.ursLineId, F.machineId, MACHINE_NO, F.machineDeptId]);
  ({ id: F.ursId, ursNo: F.ursNo } = await insertUrs({
    indent_id: F.indentId, indent_line_id: F.ursLineId,
    item_id: F.items.urs.id, item_code: F.items.urs.code, item_description: F.items.urs.description,
    supplier1_id: F.supplierA.id, supplier1_rate: '1250.5', supplier1_uom_id: F.quoteUomId, supplier1_quotation: 'QT-101 dated 01-Dec-2026\nValid 30 days',
    supplier2_id: F.supplierB.id, supplier2_rate: '1310.1234', supplier2_uom_id: F.quoteUomId, supplier2_quotation: 'Email quote of 02-Dec-2026',
    final_supplier_id: F.supplierA.id, final_rate: '1225',
    technical_specification: TECH_SPEC, required_specification: 'Max pressure 210 bar', technical_remarks: '',
    additional_details: 'Spare seal kit to be supplied',
    priority_breakdown: true, priority_improvement: true, purchase_type: 'NEW_PURCHASE',
    machine_id: F.machineId, machine_no: MACHINE_NO, machine_department_id: F.machineDeptId,
    remarks: REMARKS, pdf_url: 'http://localhost:8080/urs/1', created_by: adminId, updated_by: adminId,
  }));

  // An indent with no machine and no URS anywhere.
  const plain = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId: F.indentTypeId, departmentId: F.departmentId, costCentreId: F.costCentreId, requiredByDate: '2099-12-31',
    lines: [{ itemId: F.items.other.id, indentQty: '3', estimatedRate: '20' }],
  });
  expect(plain.status, JSON.stringify(plain.body)).toBe(201);
  F.plainIndentId = Number(plain.body.data.id);

  // A Direct PO (no indent) requested by the store keeper, whose line has a Job Work URS on the machine.
  const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    deliveryDate: '2099-12-31', supplierId: F.supplierB.id, requesterUserId: F.storeUserId,
    lines: [{ itemId: F.items.po.id, poQty: '3', rate: '250', discountPct: '0', sources: [] }],
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  F.poId = Number(po.body.data.id);
  const poLine = (await query<{ id: string; po_no: string }>(
    'SELECT l.id, h.po_no FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id WHERE l.po_id = $1', [F.poId]))[0]!;
  F.poLineId = Number(poLine.id);
  F.poNo = poLine.po_no;
  ({ id: F.poUrsId, ursNo: F.poUrsNo } = await insertUrs({
    po_id: F.poId, po_line_id: F.poLineId,
    item_id: F.items.po.id, item_code: F.items.po.code, item_description: F.items.po.description,
    supplier1_id: F.supplierB.id, supplier1_rate: '250', technical_specification: 'Re-machine the die face',
    priority_pm: true, purchase_type: 'JOB_WORK',
    machine_id: F.machineId, machine_no: MACHINE_NO, machine_department_id: F.machineDeptId, created_by: adminId,
  }));
}, 300_000);

afterAll(async () => {
  const { closePdfBrowser } = await import('../core/pdf.js');
  await closePdfBrowser();
  await closeDb?.();
});

describe('the Purchase Indent print with a machine and a URS', () => {
  it('shows the Machine No under the item code and one URS section after the lines, before the signatures', async () => {
    const res = await get(`/indents/${F.indentId}/print-view`);
    expect(res.status).toBe(200);
    const html = res.text;
    const tbody = /<table class="lines">[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/.exec(html)![1]!;
    const [row1, row2] = tbody.split(/<tr[^>]*>/).slice(1);
    expect(row1).toContain(`${F.items.urs.code}<div class="sub">Machine: ${MACHINE_NO}</div>`);
    expect(row2).toContain(F.items.plain.code);
    expect(row2).not.toContain('Machine'); // a line without a machine prints as before

    const title = `URS ${F.ursNo} — Line 1: ${F.items.urs.code}`;
    expect(html).toContain(`<h3>${title}</h3>`);
    const at = html.indexOf(title);
    expect(html.indexOf('Approval Details')).toBeLessThan(at);
    expect(at).toBeLessThan(html.indexOf('<div class="signatures">'));
    const section = html.slice(at, html.indexOf('</section>', at));
    for (const text of [
      MACHINE_NO, 'New Purchase', `${F.supplierA.name}`, `Rate 1,250.50 / ${F.quoteUomCode}`, `Rate 1,310.1234 / ${F.quoteUomCode}`,
      'Rate 1,225.00', 'Breakdown, Improvement', 'Needed before &lt;b&gt;shutdown&lt;/b&gt; &amp; audit', adminName,
      'Technical specification / description', TECH_SPEC, 'Max pressure 210 bar', 'Spare seal kit to be supplied',
    ]) expect(section, text).toContain(text);
    // The technical remarks were left blank: a dash, never an invented value.
    expect(section).toContain('<div class="k">Technical remarks</div><div class="v">—</div>');
    // Only the line with a URS gets a section.
    expect(html.match(/<h3>URS URS\/\d{5}/g)).toHaveLength(1);
  });

  it('the Excel copy has the Machine column and the URS section', async () => {
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const { renderDocumentXlsx } = await import('../modules/documents/render.js');
    const rows = await sheetRows(await renderDocumentXlsx(await loadDocumentModel('indent', F.indentId)));
    const at = rows.findIndex((r) => r[0] === 'Lines');
    const headers = rows[at + 1]!;
    expect(headers.slice(0, 3)).toEqual(['Sr', 'Item Code', 'Machine']);
    expect(rows[at + 2]![2]).toBe(MACHINE_NO);
    expect(rows[at + 3]![2]).toBeNull();
    expect(rows.some((r) => r[0] === `URS ${F.ursNo} — Line 1: ${F.items.urs.code}`)).toBe(true);
    expect(rows.find((r) => r[0] === 'Technical specification / description')?.[1]).toBe(TECH_SPEC);
  });

  it('an indent without a machine or a URS prints exactly as before', async () => {
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const { renderDocumentHtml, renderDocumentXlsx } = await import('../modules/documents/render.js');
    const model = await loadDocumentModel('indent', F.plainIndentId);
    expect(model.lines.columns.find((c) => c.key === 'item_code')).toEqual({ key: 'item_code', header: 'Item Code', mono: true, width: '78px' });
    expect(model.lines.rows.every((r) => !('machine' in r))).toBe(true);
    expect(model.sections.map((s) => s.title)).toEqual(['Approval Details']);
    const html = renderDocumentHtml(model);
    expect(html).not.toContain('Machine');
    expect(html).not.toMatch(/URS\/\d{5}/);
    const rows = await sheetRows(await renderDocumentXlsx(model));
    expect(rows[rows.findIndex((r) => r[0] === 'Lines') + 1]).toEqual(
      ['Sr', 'Item Code', 'Description', 'HSN/SAC', 'Specification', 'Dept', 'Unit', 'Quantity', 'Required By', 'Est. Rate', 'Est. Value', 'Purpose / Remarks']);
  });
});

describe('the URS of an indent line', () => {
  it('is numbered URS/<id> and carries the boxes, the sections of the form and four signature boxes', async () => {
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const m = await loadDocumentModel('urs', F.ursId);
    expect(m.kind).toBe('urs');
    expect(m.docNo).toBe(`URS/${String(F.ursId).padStart(5, '0')}`);
    expect(m.docNo).toBe(F.ursNo);
    expect(m.title).toBe('User Requirement Specification (URS)');
    expect(m.status).toBe('Indent APPROVED');
    expect(m.lines.columns).toEqual([]); // one item: no lines table
    const box = (title: string) => new Map(m.boxes.find((b) => b.title === title)!.fields);
    const ref = box('Reference');
    expect(ref.get('Indent No')).toBe(`${F.indentNo} (Line 1)`);
    expect(ref.get('Department')).toBe(F.deptName); // the indent's department
    expect(ref.get('Machine No')).toBe(MACHINE_NO);
    expect(ref.get('Requested By')).toBe(`${adminName} (10221)`);
    const item = box('Item');
    expect(item.get('Item Code')).toBe(F.items.urs.code);
    expect(item.get('Description')).toBe(F.items.urs.description);
    expect(item.get('Required Qty')).toBe(`4 ${F.uomCode}`);
    expect(item.get('Purchase Type')).toBe('New Purchase');

    expect(m.sections.map((s) => s.title)).toEqual(['Supplier Quotations', 'Technical Specifications', 'Purpose / Priority', 'Purchase Type', 'Remarks']);
    const quotes = m.sections[0]!.table!;
    expect(quotes.columns.map((c) => c.header)).toEqual(['Quotation', 'Supplier', 'Rate', 'UOM', 'Quotation Details']);
    expect(quotes.rows.map((r) => [r.quote, r.rate, r.uom])).toEqual([
      ['Supplier 1', '1250.5000', F.quoteUomCode], ['Supplier 2', '1310.1234', F.quoteUomCode], ['Final / Negotiated', '1225.0000', null],
    ]);
    expect(String(quotes.rows[0]!.supplier)).toContain(F.supplierA.name);
    expect(m.sections[1]!.paragraphs).toEqual([
      ['Technical specification / description', TECH_SPEC], ['Required specifications', 'Max pressure 210 bar'],
      ['Technical remarks', null], ['Additional details', 'Spare seal kit to be supplied'],
    ]);
    expect(m.sections[4]!.text).toBe(REMARKS);

    expect(m.signatures.map((s) => s.label)).toEqual(['Prepared By', 'HOD Approval', 'G.M Approval', 'M.D Approval']);
    expect(m.signatures[0]).toMatchObject({ name: adminName });
    // The HOD signs the paper; the ERP approval is printed under the box as information only.
    expect(m.signatures[1]!.name).toBeNull();
    expect(m.signatures[1]!.note).toMatch(new RegExp(`^Approved in ERP: ${adminName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, \\d{2} [A-Z][a-z]{2} \\d{4}, `));
    expect(m.signatures.slice(2).every((s) => s.name == null && !s.note)).toBe(true);
  });

  it('the HOD note follows the line\'s own decision first, else the indent\'s approval; a rejected line shows none', async () => {
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const note = async () => (await loadDocumentModel('urs', F.ursId)).signatures[1]!.note ?? null;
    const before = (await query<Json>(
      'SELECT approval_status, approved_qty, approval_decided_by, approval_decided_at, approval_reason, approval_authority, approval_source FROM purchase_indent_lines WHERE id = $1',
      [F.ursLineId]))[0]!;
    const approvedByAdmin = new RegExp(`^Approved in ERP: ${adminName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, `);
    try {
      // No line decision: the line follows its indent, whose APPROVE step names the approver.
      await query(`UPDATE purchase_indent_lines SET approval_status = NULL, approved_qty = NULL, approval_decided_by = NULL,
                          approval_decided_at = NULL, approval_authority = NULL, approval_source = NULL WHERE id = $1`, [F.ursLineId]);
      expect(await note()).toMatch(approvedByAdmin);
      // Approved from the Purchase FMS sheet by the sync: not an ERP decision.
      await query(`UPDATE purchase_indent_lines SET approval_status = 'APPROVED', approval_decided_at = now(),
                          approval_authority = 'DEPARTMENT_HOD', approval_source = 'SHEET_VERIFIED' WHERE id = $1`, [F.ursLineId]);
      expect(await note()).toBe('Approved in Purchase FMS (sheet)');
      // Rejected while the indent stays approved: no approval to show, and the status says so.
      await query(`UPDATE purchase_indent_lines SET approval_status = 'REJECTED', approved_qty = NULL, approval_reason = 'URSD not needed',
                          approval_source = 'HOD_DECISION' WHERE id = $1`, [F.ursLineId]);
      expect(await note()).toBeNull();
      expect((await loadDocumentModel('urs', F.ursId)).status).toBe('Indent APPROVED · line rejected');
    } finally {
      await query(
        `UPDATE purchase_indent_lines SET approval_status = $2, approved_qty = $3, approval_decided_by = $4, approval_decided_at = $5,
                approval_reason = $6, approval_authority = $7, approval_source = $8 WHERE id = $1`,
        [F.ursLineId, before.approval_status, before.approved_qty, before.approval_decided_by, before.approval_decided_at,
          before.approval_reason, before.approval_authority, before.approval_source],
      );
    }
  });

  it('the HTML ticks only the ticked options, escapes what was typed and leaves room to sign by hand', async () => {
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const { renderDocumentHtml } = await import('../modules/documents/render.js');
    const html = renderDocumentHtml(await loadDocumentModel('urs', F.ursId));
    expect(html).toContain('<body data-doc-kind="urs">');
    expect(html).toContain('<h1>User Requirement Specification (URS)</h1>');
    expect(html).toContain(F.ursNo);
    expect(html).not.toContain('<table class="lines">');
    const t = ticks(html);
    expect(Object.fromEntries(t)).toEqual({
      Breakdown: '☑', 'Preventive Maintenance (PM)': '☐', Stock: '☐', Improvement: '☑', 'Red Tag': '☐', Project: '☐',
      'New Purchase': '☑', 'Job Work': '☐',
    });
    expect(html.match(/☑/g)).toHaveLength(3); // nothing else is ticked anywhere
    // Rates as quoted (4 decimals kept, never rounded to 2), line breaks kept, typed markup escaped.
    for (const v of ['1,250.50', '1,310.1234', '1,225.00', TECH_SPEC, 'QT-101 dated 01-Dec-2026\nValid 30 days']) expect(html, v).toContain(v);
    expect(html).toContain('Needed before &lt;b&gt;shutdown&lt;/b&gt; &amp; audit');
    expect(html).not.toContain('<b>shutdown</b>');
    // Four hand-signature boxes, each with a blank space and a Date line; the HOD's ERP approval under its box.
    expect(html.match(/<div class="sig-space"><\/div>/g)).toHaveLength(4);
    expect(html.match(/<span>Date:<\/span>/g)).toHaveLength(4);
    for (const label of ['Prepared By', 'HOD Approval', 'G.M Approval', 'M.D Approval']) expect(html).toContain(`<div class="sig-title">${label}</div>`);
    expect(html).toMatch(/<div class="sig-title">HOD Approval<\/div>[\s\S]*?<\/div><div class="sig-note">Approved in ERP: /);
    expect(html).toContain('body[data-doc-kind="urs"] .sig-space');
    expect(html).toMatch(/@page \{ size: A4 portrait;/);
  });

  it('the PDF is a single A4 portrait page', async () => {
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const { renderDocumentPdf } = await import('../modules/documents/render.js');
    const pdf = await renderDocumentPdf(await loadDocumentModel('urs', F.ursId));
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const text = pdf.toString('latin1');
    expect((text.match(/\/Type\s*\/Page(?!s)/g) ?? []).length).toBe(1);
    // A4 portrait is 595.28 x 841.89 points (Chromium rounds the page to whole pixels: within a point).
    const box = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(text)!;
    expect(Math.abs(Number(box[1]) - 595.28)).toBeLessThan(2);
    expect(Math.abs(Number(box[2]) - 841.89)).toBeLessThan(2);
  }, 120_000);

  it('the Excel copy carries the same form', async () => {
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const { renderDocumentXlsx } = await import('../modules/documents/render.js');
    const rows = await sheetRows(await renderDocumentXlsx(await loadDocumentModel('urs', F.ursId)));
    expect(rows.some((r) => r[0] === 'Lines')).toBe(false);
    expect(rows.find((r) => r[0] === 'User Requirement Specification (URS)')?.[1]).toBe(F.ursNo);
    const q = rows.findIndex((r) => r[0] === 'Supplier Quotations');
    expect(rows[q + 1]).toEqual(['Quotation', 'Supplier', 'Rate', 'UOM', 'Quotation Details']);
    expect(rows[q + 2]!.slice(2, 4)).toEqual([1250.5, F.quoteUomCode]);
    expect(rows[q + 3]![2]).toBe(1310.1234);
    expect([rows[q + 4]![0], rows[q + 4]![2], rows[q + 4]![3] ?? null]).toEqual(['Final / Negotiated', 1225, null]);
    expect(rows.find((r) => r[0] === 'Breakdown')?.[1]).toBe('☑ Yes');
    expect(rows.find((r) => r[0] === 'Stock')?.[1]).toBe('☐ No');
    expect(rows.find((r) => r[0] === 'Technical specification / description')?.[1]).toBe(TECH_SPEC);
    const sig = rows.findIndex((r) => r[0] === 'Role');
    expect(rows[sig]).toEqual(['Role', 'Name', 'Date', 'Note']);
    expect(String(rows[sig + 2]![3])).toMatch(/^Approved in ERP: /);
  });
});

describe('the URS of a Direct-PO line', () => {
  it('prints the PO reference, the machine and its department, and the Job Work tick', async () => {
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const { renderDocumentHtml } = await import('../modules/documents/render.js');
    const m = await loadDocumentModel('urs', F.poUrsId);
    expect(m.docNo).toBe(F.poUrsNo);
    expect(m.status).toBe('PO DRAFT');
    const ref = new Map(m.boxes.find((b) => b.title === 'Reference')!.fields);
    expect(ref.get('Purchase Order')).toBe(`Direct PO ${F.poNo} (Line 1)`);
    expect(ref.get('Department')).toBe(F.machineDeptName); // a PO has no department: the machine's
    expect(ref.get('Machine No')).toBe(MACHINE_NO);
    expect(ref.get('Requested By')).toBe(`${F.storeName} (${F.storeCode})`);
    expect(new Map(m.boxes.find((b) => b.title === 'Item')!.fields).get('Required Qty')).toBe(`3 ${F.uomCode}`);
    expect(m.signatures[1]!.note ?? null).toBeNull(); // no HOD approval in the ERP for a Direct PO
    const html = renderDocumentHtml(m);
    expect(Object.fromEntries(ticks(html))).toMatchObject({ 'Preventive Maintenance (PM)': '☑', Breakdown: '☐', 'New Purchase': '☐', 'Job Work': '☑' });
    // Nothing stored prints as a dash: supplier 2 and the final choice are empty.
    const quotes = m.sections[0]!.table!.rows;
    expect(quotes.slice(1).every((r) => r.supplier == null && r.rate == null)).toBe(true);
    expect(html).toContain('<td class="l">Supplier 2</td><td class="l">—</td><td class="r">—</td>');
  });
});

describe('Documents search and print register for URS', () => {
  it('finds a URS by its number with the status of its document and its item', async () => {
    const res = await get(`/documents/search?kind=urs&q=${encodeURIComponent(F.ursNo)}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data[0]).toMatchObject({
      id: F.ursId, docNo: F.ursNo, status: 'APPROVED', party: `${F.items.urs.code} ${F.items.urs.description}`, printCount: 0,
    });
    const all = (await get('/documents/search?kind=urs&q=URS/')).body.data as Json[];
    expect(all.map((r) => r.docNo).sort()).toEqual([F.ursNo, F.poUrsNo].sort());
    expect(all.find((r) => r.id === F.poUrsId)!.status).toBe('DRAFT');
  });

  it('records and audits a URS print; a reprint says so', async () => {
    const rec = await request(app).post(api(`/documents/urs/${F.ursId}/prints`)).set(auth(adminToken)).send({ channel: 'PDF' });
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    expect(rec.body.data).toMatchObject({ kind: 'urs', id: F.ursId, docNo: F.ursNo, printCount: 1 });
    const row = (await query<Json>(`SELECT doc_no, print_count FROM document_prints WHERE doc_type = 'URS' AND doc_id = $1`, [F.ursId]))[0]!;
    expect([row.doc_no, Number(row.print_count)]).toEqual([F.ursNo, 1]);
    const audits = await query<Json>(`SELECT entity_label FROM audit_logs WHERE entity = 'urs_form' AND entity_id = $1 AND action = 'PRINT'`, [String(F.ursId)]);
    expect(audits.map((a) => a.entity_label)).toEqual([F.ursNo]);
    const { loadDocumentModel } = await import('../modules/documents/loaders.js');
    const { renderDocumentHtml } = await import('../modules/documents/render.js');
    expect(renderDocumentHtml(await loadDocumentModel('urs', F.ursId))).toContain('REPRINT — copy 2');
    expect((await request(app).post(api('/documents/urs/99999999/prints')).set(auth(adminToken)).send({})).status).toBe(404);
  });

  it('a URS print needs the rights of its document: indent.print for an indent URS, po.print for a Direct-PO URS', async () => {
    // A Store User holds indent.view, po.view and po.print, but not indent.print.
    expect((await request(app).post(api(`/documents/urs/${F.ursId}/prints`)).set(auth(storeToken)).send({})).status).toBe(403);
    const po = await request(app).post(api(`/documents/urs/${F.poUrsId}/prints`)).set(auth(storeToken)).send({});
    expect(po.status, JSON.stringify(po.body)).toBe(200);
    expect((await get(`/documents/urs/${F.poUrsId}/prints`, storeToken)).body.data).toMatchObject({ printCount: 1, firstPrintedBy: F.storeName });
  });
});
