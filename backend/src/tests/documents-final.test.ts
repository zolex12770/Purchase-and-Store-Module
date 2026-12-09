/**
 * Final soft-copy formats (p2-docs): Purchase Indent, Purchase Order, GRN,
 * Requisition Slip and Material Issue Slip.
 *
 * A real chain is built through the APIs (indent → approval → PO → GRN with a
 * rejection → requisition → approval → issue) and each document is checked
 * against the database rows it prints:
 *
 *   1. every required field is printed with the value the database holds, and
 *      each printed line carries the record's quantities;
 *   2. the A4 print rules are there: repeated table headers, rows never split,
 *      page margin boxes with the document number and Page X of Y;
 *   3. nothing is printed that the database does not hold: no sample values, no
 *      company GSTIN while company.gst_no is blank, no invented PO clauses;
 *   4. the Excel copy carries the same lines and quantities;
 *   5. the PDF is a PDF, and a long document runs over several pages;
 *   6. printing is recorded (print right, audited, idempotent) and every later
 *      copy says REPRINT with its copy number;
 *   7. preview needs the view right; PDF, Excel and recording a print need the
 *      print right as well;
 *   8. the Documents page search finds a document by its number.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { secondApproverToken } from './second-approver.js';
import { typeLookup } from './type-lookups.js';
import ExcelJS from 'exceljs';
import crypto from 'node:crypto';
import type { Express } from 'express';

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
let adminName = '';
const PASSWORD = 'DocsFinal@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
const RUN = crypto.randomBytes(2).toString('hex').toUpperCase();

/* ── fixture ─────────────────────────────────────────────────────────────── */
const F = {
  indentTypeId: 0, departmentId: 0, costCentreId: 0, uomId: 0, uomCode: '', supplierId: 0,
  items: [] as { id: number; code: string; description: string; spec: string; hsn: string }[],
  indent: {} as Json, po: {} as Json, grn: {} as Json, requisition: {} as Json, issueId: 0, issueSlipNo: '',
  longRequisitionId: 0,
};

const binary = (res: NodeJS.ReadableStream & { setEncoding?: (e: string) => void }, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** The printed lines table: its headers and, per row, the main text of each cell (sub-lines left out). */
function linesTable(html: string): { headers: string[]; rows: string[][] } {
  const table = /<table class="[^"]*\blines\b[^"]*">([\s\S]*?)<\/table>/.exec(html);
  expect(table, 'lines table').not.toBeNull();
  const headers = [...table![1]!.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)]
    .map((m) => decode(m[1]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()));
  const body = /<tbody>([\s\S]*)<\/tbody>/.exec(table![1]!)![1]!;
  const rows = body
    .split(/<tr[^>]*>/)
    .slice(1)
    .filter((tr) => !tr.includes('&nbsp;</td>'))
    .map((tr) => tr.split(/<td[^>]*>/).slice(1).map((td) => decode(td.replace(/<div class="sub">[\s\S]*?<\/div>/g, '').replace(/<[^>]+>/g, '').trim())));
  return { headers, rows };
}

function cell(t: { headers: string[]; rows: string[][] }, row: number, header: string): string {
  const i = t.headers.indexOf(header);
  expect(i, `column ${header} in ${t.headers.join('|')}`).toBeGreaterThanOrEqual(0);
  return t.rows[row]![i]!;
}

/** The lines table of the Excel copy: the row after "Lines" holds the headers. */
async function excelLines(buf: Buffer): Promise<{ headers: string[]; rows: (string | number | null)[][] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const ws = wb.worksheets[0]!;
  const all: (string | number | null)[][] = [];
  ws.eachRow({ includeEmpty: true }, (r) => {
    const vals = (r.values as unknown[]).slice(1).map((v) => (v == null ? null : typeof v === 'number' ? v : String(v)));
    all.push(vals as (string | number | null)[]);
  });
  const at = all.findIndex((r) => r[0] === 'Lines');
  expect(at).toBeGreaterThanOrEqual(0);
  const headers = all[at + 1]!.map((v) => String(v ?? ''));
  const rows: (string | number | null)[][] = [];
  for (let i = at + 2; i < all.length; i++) {
    const r = all[i]!;
    if (!r.length || r.every((v) => v == null)) break;
    rows.push(r);
  }
  return { headers, rows };
}

const get = (path: string, token = adminToken) => request(app).get(api(path)).set(auth(token));
const getBinary = (path: string, token = adminToken) => request(app).get(api(path)).set(auth(token)).buffer(true).parse(binary);

const SAMPLE_VALUES = ['24AAACZ1234F1Z5', 'Bharat Copper', 'Rajesh Sharma', 'Sunil Patel', 'Lorem', 'Payment within 30 days',
  'Please acknowledge receipt', 'GIDC Industrial Estate', 'Plot No. 12'];

function assertNoInventedValues(html: string): void {
  for (const v of SAMPLE_VALUES) expect(html, v).not.toContain(v);
}

function assertA4PrintRules(html: string): void {
  expect(html).toMatch(/@page \{ size: A4 portrait;/);
  expect(html).toContain('display: table-header-group');
  expect(html).toMatch(/table tr \{ break-inside: avoid; page-break-inside: avoid; \}/);
  expect(html).toContain('counter(page) " of " counter(pages)');
  expect(html).toContain('<meta http-equiv="Content-Security-Policy"');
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
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");
  query = db.query as Q;
  app = createApp();
  const login = async (id: string, pw: string) => (await request(app).post(api('/auth/login')).send({ employeeId: id, password: pw })).body.data.accessToken as string;
  adminToken = await login('10221', 'Admin@12345');
  adminName = (await query<{ n: string }>(`SELECT employee_name AS n FROM users WHERE employee_id = '10221'`))[0]!.n;

  // Fractional quantities are printed, so the unit must allow them (not a counted unit such as NOS).
  const { isIntegerUom } = await import('../domain/uom.js');
  const uom = (await query<{ id: string; code: string }>("SELECT id, code FROM lookups WHERE category = 'UOM' AND is_active ORDER BY code")).find((u) => !isIntegerUom(u.code))!;
  F.uomId = Number(uom.id);
  F.uomCode = uom.code;
  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth(adminToken)).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as number;
  };
  F.indentTypeId = await typeLookup('INDENT_TYPE', `DF-IT-${RUN}`, `DF Maintenance Spares ${RUN}`);
  F.departmentId = await mk('DEPARTMENT', `DF-D-${RUN}`, `DF Utilities Department ${RUN}`);
  F.costCentreId = await mk('COST_CENTRE', `DF-CC-${RUN}`, `DF Compressor House ${RUN}`);
  const sup = await request(app).post(api('/suppliers')).set(auth(adminToken)).send({
    supplierName: `DF Precision Works ${RUN}`, address: '14 Ring Road Industrial Area', city: 'Rajkot', state: 'Gujarat',
    gstNo: '24AAKCD5512Q1ZM', paymentTerms: 'NET30',
  });
  expect(sup.status, JSON.stringify(sup.body)).toBe(201);
  F.supplierId = sup.body.data.id;

  const store = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId: `T-DF-ST-${RUN}`, employeeName: 'DF Store Keeper', designation: 'test', departmentId: F.departmentId,
    password: PASSWORD, mustChangePassword: false,
    roleIds: [((await get('/roles')).body.data as { id: number; code: string }[]).find((x) => x.code === 'STORE_USER')!.id],
  });
  expect(store.status, JSON.stringify(store.body)).toBe(201);
  storeToken = await login(`T-DF-ST-${RUN}`, PASSWORD);

  for (const [k, spec, hsn] of [['A', 'Ground shaft, EN8 steel, 40 mm', '84839000'], ['B', 'Viton seal kit for 2 inch valve', '40169320'], ['C', 'Copper lug 95 sq mm, tinned', '85369090']] as const) {
    const code = `DF-${k}-${RUN}`;
    const description = `DF item ${k} ${RUN}`;
    const r = await request(app).post(api('/items')).set(auth(adminToken))
      .send({ itemCode: code, itemDescription: description, uomId: F.uomId, standardRate: '10', itemSpecification: spec, hsnCode: hsn });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    F.items.push({ id: r.body.data.id, code, description, spec, hsn });
  }
  const [A, B, C] = F.items as [typeof F.items[0], typeof F.items[0], typeof F.items[0]];

  // Indent: three lines, submitted and approved (indent_approvals rows).
  const ind = await request(app).post(api('/indents')).set(auth(adminToken)).send({
    indentTypeId: F.indentTypeId, departmentId: F.departmentId, costCentreId: F.costCentreId, suggestedSupplierId: F.supplierId,
    requiredByDate: '2027-01-31', remarks: 'DF purpose annual shutdown of compressor 2', submit: true,
    lines: [
      { itemId: A.id, indentQty: '12', estimatedRate: '150', remarks: 'DF note for shaft' },
      { itemId: B.id, indentQty: '7.5', estimatedRate: '80' },
      { itemId: C.id, indentQty: '3', estimatedRate: '42.5', remarks: 'DF note for lugs' },
    ],
  });
  expect(ind.status, JSON.stringify(ind.body)).toBe(201);
  const approve = await request(app).post(api(`/indents/${ind.body.data.id}/approve`)).set(auth(adminToken)).send({ reason: 'DF approved for shutdown' });
  expect(approve.status, JSON.stringify(approve.body)).toBe(200);
  F.indent = (await get(`/indents/${ind.body.data.id}`)).body.data;

  // PO from the indent: a discount on one line, GST on every line, issued.
  const lineOf = (itemId: number) => (F.indent.lines as Json[]).find((l) => l.item_id === itemId)!;
  const po = await request(app).post(api('/purchase-orders')).set(auth(adminToken)).send({
    deliveryDate: '2099-12-31', supplierId: F.supplierId, paymentTerms: 'DF 45 days from receipt', deliveryAddress: 'DF Stores Gate 2',
    remarks: 'DF deliver with test certificates', issue: true,
    lines: [
      { itemId: A.id, poQty: '12', rate: '150', discountPct: '5', gstPct: '18', sources: [{ indentLineId: lineOf(A.id).indent_line_id, consumedQty: '12' }] },
      { itemId: B.id, poQty: '7.5', rate: '80', discountPct: '0', gstPct: '18', sources: [{ indentLineId: lineOf(B.id).indent_line_id, consumedQty: '7.5' }] },
      { itemId: C.id, poQty: '3', rate: '42.5', discountPct: '0', gstPct: '12', sources: [{ indentLineId: lineOf(C.id).indent_line_id, consumedQty: '3' }] },
    ],
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  F.po = (await get(`/purchase-orders/${po.body.data.id}`)).body.data;

  // GRN against the PO: line A partly rejected, line B in full, line C not yet received.
  const poLine = (itemId: number) => (F.po.lines as Json[]).find((l) => l.item_id === itemId)!;
  const grn = await request(app).post(api('/grn')).set(auth(adminToken)).send({
    mode: 'PO', post: true, invoiceNo: `DF-INV-${RUN}`, invoiceDate: '2026-11-20', challanNo: `DF-CH-${RUN}`, challanDate: '2026-11-20',
    remarks: 'DF received at gate 2',
    lines: [
      { poLineId: poLine(A.id).po_line_id, grnQty: '12', acceptedQty: '11', rejectedQty: '1', remarks: 'DF one shaft bent' },
      { poLineId: poLine(B.id).po_line_id, grnQty: '7.5' },
    ],
  });
  expect(grn.status, JSON.stringify(grn.body)).toBe(201);
  F.grn = (await get(`/grn/${grn.body.data.id}`)).body.data;

  // Requisition: two lines, approved, partly issued (MLNs allocated FIFO from the GRN lots).
  const req = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
    remarks: 'DF purpose breakdown of line 3', submit: true,
    lines: [{ itemId: A.id, requestedQty: '4', remarks: 'DF urgent' }, { itemId: B.id, requestedQty: '2.5' }],
  });
  expect(req.status, JSON.stringify(req.body)).toBe(201);
  expect((await request(app).post(api(`/requisitions/${req.body.data.id}/approve`)).set(auth(await secondApproverToken(app, adminToken))).send({})).status).toBe(200);
  let reqDetail = (await get(`/requisitions/${req.body.data.id}`)).body.data;
  const rl = (itemId: number) => (reqDetail.lines as Json[]).find((l) => l.item_id === itemId)!;
  const issued = await request(app).post(api(`/requisitions/${req.body.data.id}/issue`)).set(auth(adminToken)).send({
    lines: [{ requisitionLineId: rl(A.id).requisition_line_id, issueQty: '3' }, { requisitionLineId: rl(B.id).requisition_line_id, issueQty: '2.5' }],
  });
  expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  F.issueId = Number(issued.body.data.issueId);
  F.issueSlipNo = String(issued.body.data.issueSlipNo);
  reqDetail = (await get(`/requisitions/${req.body.data.id}`)).body.data;
  F.requisition = reqDetail;

  // A long requisition (36 lines) for the page-break checks.
  const many: number[] = [];
  for (let i = 1; i <= 36; i++) {
    const r = await request(app).post(api('/items')).set(auth(adminToken))
      .send({ itemCode: `DF-L${i}-${RUN}`, itemDescription: `DF long list item ${i}`, uomId: F.uomId, standardRate: '1' });
    expect(r.status).toBe(201);
    many.push(r.body.data.id);
  }
  const long = await request(app).post(api('/requisitions')).set(auth(adminToken)).send({
    remarks: 'DF long requisition', submit: false, lines: many.map((itemId, i) => ({ itemId, requestedQty: String(i + 1) })),
  });
  expect(long.status, JSON.stringify(long.body)).toBe(201);
  F.longRequisitionId = long.body.data.id;
}, 300_000);

afterAll(async () => { await closeDb?.(); });

describe('Purchase Indent soft copy', () => {
  it('prints every required field from the database, with the recorded quantities', async () => {
    const res = await get(`/indents/${F.indent.id}/print-view`);
    expect(res.status).toBe(200);
    // Indent, PO and GRN documents now go out under the print policy too (they had none).
    for (const path of [`/indents/${F.indent.id}/print-view`, `/purchase-orders/${F.po.id}/print-view`, `/grn/${F.grn.id}/print-view`]) {
      expect((await get(path)).headers['content-security-policy'], path).toMatch(/^default-src 'none'; style-src 'unsafe-inline'; img-src data:/);
    }
    const html = res.text;
    const company = await query<{ key: string; value: string }>(`SELECT key, value #>> '{}' AS value FROM app_settings WHERE key IN ('company.name', 'company.address')`);
    const { escapeHtml } = await import('../core/html.js');
    for (const c of company) expect(html).toContain(escapeHtml(c.value));
    expect(html).toContain('PURCHASE INDENT');
    expect(html).toContain(F.indent.indent_no);
    expect(html).toContain(`DF Utilities Department ${RUN}`);
    expect(html).toContain(`DF Compressor House ${RUN}`);
    expect(html).toContain(`DF Maintenance Spares ${RUN}`);
    expect(html).toContain(adminName); // requested, prepared and approved by
    expect(html).toContain('31 Jan 2027'); // required by
    expect(html).toContain('DF purpose annual shutdown of compressor 2');
    for (const label of ['Prepared By', 'Requested By', 'Approved By', 'Approval Details']) expect(html).toContain(label);

    // Approval details come from indent_approvals.
    const approvals = await query<{ action: string; reason: string | null }>('SELECT action, reason FROM indent_approvals WHERE indent_id = $1', [F.indent.id]);
    expect(approvals.length).toBeGreaterThan(0);
    for (const a of approvals) {
      expect(html).toContain(a.action.replace(/_/g, ' '));
      if (a.reason) expect(html).toContain(a.reason);
    }

    const t = linesTable(html);
    const dbLines = await query<{ item_code: string; item_description: string; item_specification: string; indent_qty: string; remarks: string }>(
      'SELECT item_code, item_description, item_specification, indent_qty, remarks FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no', [F.indent.id]);
    expect(t.rows.length).toBe(dbLines.length + 1); // + totals row
    dbLines.forEach((l, i) => {
      expect(cell(t, i, 'Item Code')).toBe(l.item_code);
      expect(cell(t, i, 'Description')).toBe(l.item_description);
      expect(cell(t, i, 'Specification')).toBe(l.item_specification);
      expect(cell(t, i, 'Unit')).toBe(F.uomCode);
      expect(Number(cell(t, i, 'Quantity').replace(/,/g, ''))).toBe(Number(l.indent_qty));
      expect(cell(t, i, 'Purpose / Remarks')).toBe(l.remarks || '—');
    });
    expect(Number(cell(t, dbLines.length, 'Quantity'))).toBe(22.5); // 12 + 7.5 + 3
    assertA4PrintRules(html);
    assertNoInventedValues(html);
  });

  it('the Excel copy carries the same lines and quantities', async () => {
    const res = await getBinary(`/indents/${F.indent.id}/xlsx`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const x = await excelLines(res.body as Buffer);
    const t = linesTable((await get(`/indents/${F.indent.id}/print-view`)).text);
    expect(x.rows.length).toBe(t.rows.length);
    const code = x.headers.indexOf('Item Code');
    const qty = x.headers.indexOf('Quantity');
    expect(x.rows.slice(0, 3).map((r) => r[code])).toEqual(F.items.map((i) => i.code));
    expect(x.rows.slice(0, 3).map((r) => r[qty])).toEqual([12, 7.5, 3]);
    expect(x.headers).toContain('Specification');
  });
});

describe('Purchase Order soft copy', () => {
  it('prints vendor, references, discount, tax as stored, totals in figures and words, and only stored terms', async () => {
    const html = (await get(`/purchase-orders/${F.po.id}/print-view`)).text;
    const h = (await query<Json>(
      `SELECT h.po_no, h.payment_terms, h.delivery_address, b.grand_total, b.cgst_amount, b.sgst_amount, b.igst_amount, b.total_gst_amount
         FROM purchase_order_headers h JOIN v_po_header_balance b ON b.po_id = h.id WHERE h.id = $1`, [F.po.id]))[0]!;
    expect(html).toContain('PURCHASE ORDER');
    expect(html).toContain('Doc No. : F-C-04-03');
    expect(html).toContain(h.po_no);
    expect(html.toUpperCase()).toContain(`DF Precision Works ${RUN}`.toUpperCase());
    expect(html).toContain('14 Ring Road Industrial Area');
    expect(html).toContain('24AAKCD5512Q1ZM'); // vendor GSTIN, as stored
    expect(html).toContain('DF Stores Gate 2');
    expect(html).toContain(F.indent.indent_no); // reference indent
    expect(html).toContain('DF 45 days from receipt');
    expect(html).toContain('DF deliver with test certificates');
    expect(html).toContain('Prepared By &amp; Checked By');
    expect(html).toContain('Approved by - Manager Purchase');
    expect(html).toContain('Amount in Words');
    const { formatIndian } = await import('../domain/money.js');
    expect(html).toContain(formatIndian(h.grand_total, 2));
    const { amountInWords } = await import('../domain/numberToWords.js');
    // As the reference prints it: "INR One Thousand Six Hundred Seventy Six Only".
    expect(html).toContain(`INR ${amountInWords(Number(h.grand_total)).replace(/^Rupees /, '')}`);
    // Tax rows as the view stores them: CGST/SGST or IGST, never both kinds invented.
    for (const [label, v] of [['CGST', h.cgst_amount], ['SGST', h.sgst_amount], ['IGST', h.igst_amount]] as const) {
      if (Number(v) > 0) expect(html).toContain(`<span class="k">${label}</span><span class="v">${formatIndian(v, 2)}</span>`);
      else expect(html).not.toContain(`<span class="k">${label}</span>`);
    }

    const t = linesTable(html);
    expect(t.headers).toEqual(['Sr. No.', 'Description of Materials', 'Qty', 'Unit', 'Rate INR', 'Disc. %', 'Net Rate', 'Amount INR']);
    const lines = await query<Json>(
      'SELECT item_code, po_qty, rate, discount_pct, amount FROM v_po_line_balance WHERE po_id = $1 ORDER BY line_no', [F.po.id]);
    lines.forEach((l, i) => {
      expect(cell(t, i, 'Description of Materials')).toContain(l.item_code);
      expect(Number(cell(t, i, 'Qty').replace(/,/g, ''))).toBe(Number(l.po_qty));
      expect(Number(cell(t, i, 'Rate INR').replace(/,/g, ''))).toBeCloseTo(Number(l.rate), 2);
      expect(Number(cell(t, i, 'Disc. %'))).toBe(Number(l.discount_pct));
      expect(Number(cell(t, i, 'Net Rate').replace(/,/g, ''))).toBeCloseTo(Number(l.rate) * (1 - Number(l.discount_pct) / 100), 2);
      expect(cell(t, i, 'Amount INR')).toBe(formatIndian(l.amount, 2));
    });
    expect(Number(lines[0]!.discount_pct)).toBe(5);
    assertA4PrintRules(html);
    assertNoInventedValues(html);
  });

  it('the Excel copy carries the same lines', async () => {
    const res = await getBinary(`/purchase-orders/${F.po.id}/xlsx`);
    expect(res.status).toBe(200);
    const x = await excelLines(res.body as Buffer);
    const qty = x.headers.indexOf('Qty');
    const netRate = x.headers.indexOf('Net Rate');
    const amount = x.headers.indexOf('Amount');
    expect(netRate).toBeGreaterThanOrEqual(0);
    const lines = await query<Json>('SELECT po_qty, amount FROM v_po_line_balance WHERE po_id = $1 ORDER BY line_no', [F.po.id]);
    lines.forEach((l, i) => {
      expect(x.rows[i]![qty]).toBe(Number(l.po_qty));
      expect(x.rows[i]![amount]).toBe(Number(l.amount));
    });
  });
});

describe('GRN soft copy', () => {
  it('prints PO/invoice/challan references, received/accepted/rejected quantities, MLNs, QC status and signature blocks', async () => {
    const html = (await get(`/grn/${F.grn.id}/print-view`)).text;
    expect(html).toContain('GOODS RECEIPT NOTE');
    expect(html).toContain(F.grn.grn_no);
    expect(html).toContain(F.po.po_no);
    expect(html).toContain(`DF-INV-${RUN}`);
    expect(html).toContain(`DF-CH-${RUN}`);
    expect(html).toContain('20 Nov 2026');
    expect(html).toContain('DF received at gate 2');
    expect(html).toContain(`HSN/SAC ${F.items[0]!.hsn}`);
    for (const label of ['Store In-charge', 'QC Verification', 'Authorised Signatory']) expect(html).toContain(label);

    const t = linesTable(html);
    const lines = await query<Json>(
      `SELECT gl.item_code, gl.grn_qty, gl.accepted_qty, gl.rejected_qty, gl.remarks,
              (SELECT string_agg(m.mln_no, ', ' ORDER BY m.sr_no, m.id) FROM grn_line_mlns m WHERE m.grn_line_id = gl.id) AS mlns
         FROM grn_lines gl WHERE gl.grn_id = $1 ORDER BY gl.line_no`, [F.grn.id]);
    expect(lines.length).toBe(2);
    lines.forEach((l, i) => {
      expect(cell(t, i, 'Item Code')).toBe(l.item_code);
      expect(Number(cell(t, i, 'Received'))).toBe(Number(l.grn_qty));
      // Outside QC a line is accepted in full unless a split was recorded (usableQtyOf).
      expect(Number(cell(t, i, 'Accepted'))).toBe(Number(l.accepted_qty ?? l.grn_qty));
      expect(Number(cell(t, i, 'Rejected'))).toBe(Number(l.rejected_qty ?? 0));
      expect(l.mlns, 'MLNs minted').toBeTruthy();
      expect(cell(t, i, 'MLN No.')).toBe(l.mlns);
      expect(cell(t, i, 'QC Status')).not.toBe('—');
    });
    expect(Number(cell(t, 0, 'Rejected'))).toBe(1);
    expect(cell(t, 0, 'Remarks')).toBe('DF one shaft bent');
    assertA4PrintRules(html);
    assertNoInventedValues(html);
  });

  it('the Excel copy carries the same lines', async () => {
    const res = await getBinary(`/grn/${F.grn.id}/xlsx`);
    expect(res.status).toBe(200);
    const x = await excelLines(res.body as Buffer);
    const acc = x.headers.indexOf('Accepted');
    const rej = x.headers.indexOf('Rejected');
    expect([x.rows[0]![acc], x.rows[0]![rej]]).toEqual([11, 1]);
    expect(x.rows[1]![acc]).toBe(7.5);
  });
});

describe('Requisition Slip and Material Issue Slip soft copies', () => {
  it('the requisition slip prints requested, approved, issued and balance quantities equal to the records, with MLN references', async () => {
    const html = (await get(`/requisitions/${F.requisition.id}/print-view`)).text;
    expect(html).toContain('Requisition Slip Report');
    expect(html).toContain(F.requisition.requisition_no);
    expect(html).toContain('DF purpose breakdown of line 3');
    for (const label of ['Prepared by', 'Issued By', 'Approved by HOD']) expect(html).toContain(label);
    expect(html).toContain(F.issueSlipNo);

    const t = linesTable(html);
    expect(t.headers).toEqual(['Sr. No', 'Item Code', 'Item', 'Quantity', 'Unit', 'Remarks']);
    const lines = await query<Json>(
      `SELECT v.item_code, v.requested_qty, v.approved_qty, v.issued_qty, v.pending_qty, l.id
         FROM requisition_lines l JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
        WHERE l.requisition_id = $1 ORDER BY l.line_no`, [F.requisition.id]);
    const allocs = await query<{ requisition_line_id: string; mln_allocations: unknown }>(
      'SELECT requisition_line_id, mln_allocations FROM requisition_issue_lines WHERE requisition_issue_id = $1', [F.issueId]);
    lines.forEach((l, i) => {
      expect(cell(t, i, 'Item Code')).toBe(l.item_code);
      expect(Number(cell(t, i, 'Quantity'))).toBe(Number(l.requested_qty));
      expect(html).toContain(`Appr: ${Number(l.approved_qty)}`);
      expect(html).toContain(`Iss: ${Number(l.issued_qty)}`);
      expect(html).toContain(`Bal: ${Number(l.pending_qty)}`);
      const a = allocs.find((x) => Number(x.requisition_line_id) === Number(l.id))!;
      const parsed = (typeof a.mln_allocations === 'string' ? JSON.parse(a.mln_allocations) : a.mln_allocations) as { mlnNo: string }[];
      expect(parsed.length).toBeGreaterThan(0);
      for (const m of parsed) expect(html).toContain(m.mlnNo);
    });
    // Totals row: 4 + 2.5 = 6.5 requested, 5.5 issued, 1 balance.
    expect(cell(t, 2, 'Quantity')).toBe('6.5');
    expect(html).toContain('Iss: 5.5 · Bal: 1');
    assertA4PrintRules(html);
    assertNoInventedValues(html);
  });

  it('the issue slip prints the slip quantities and the MLN lots it issued from', async () => {
    const html = (await get(`/requisitions/issues/${F.issueId}/print-view`)).text;
    expect(html).toContain('MATERIAL ISSUE SLIP');
    expect(html).toContain(F.issueSlipNo);
    expect(html).toContain(F.requisition.requisition_no);
    const t = linesTable(html);
    const lines = await query<Json>(
      `SELECT rl.item_code, ril.requested_qty_snapshot, ril.previously_issued_qty, ril.issue_qty, ril.mln_allocations
         FROM requisition_issue_lines ril JOIN requisition_lines rl ON rl.id = ril.requisition_line_id
        WHERE ril.requisition_issue_id = $1 ORDER BY rl.line_no, ril.id`, [F.issueId]);
    lines.forEach((l, i) => {
      expect(cell(t, i, 'Item Code')).toBe(l.item_code);
      expect(Number(cell(t, i, 'Requested'))).toBe(Number(l.requested_qty_snapshot));
      expect(Number(cell(t, i, 'Issued Before'))).toBe(Number(l.previously_issued_qty));
      expect(Number(cell(t, i, 'Issued Now'))).toBe(Number(l.issue_qty));
      const parsed = (typeof l.mln_allocations === 'string' ? JSON.parse(l.mln_allocations) : l.mln_allocations) as { mlnNo: string }[];
      for (const m of parsed) expect(cell(t, i, 'MLN (qty)')).toContain(m.mlnNo);
    });
    expect(cell(t, 0, 'Balance')).toBe('1');
    // The slip records the issue; it does not print today's stock as if it were part of it (D29).
    expect(html).not.toMatch(/Available/i);
    assertA4PrintRules(html);
    assertNoInventedValues(html);
  });

  it('the Excel copies of the requisition slip and the issue slip carry the same quantities', async () => {
    const req = await excelLines((await getBinary(`/requisitions/${F.requisition.id}/xlsx`)).body as Buffer);
    const col = (h: string) => req.headers.indexOf(h);
    expect(req.rows.slice(0, 2).map((r) => [r[col('Quantity')], String(r[col('Approved / Issued / Balance')])]))
      .toEqual([[4, 'Appr: 4 · Iss: 3 · Bal: 1'], [2.5, 'Appr: 2.5 · Iss: 2.5 · Bal: 0']]);
    expect(req.headers).toContain('Issue Slip / MLN');
    const slip = await excelLines((await getBinary(`/requisitions/issues/${F.issueId}/xlsx`)).body as Buffer);
    expect(slip.rows.slice(0, 2).map((r) => r[slip.headers.indexOf('Issued Now')])).toEqual([3, 2.5]);
  });

  it('a long requisition prints every line once with repeated headers, and its PDF runs over several pages', async () => {
    const html = (await get(`/requisitions/${F.longRequisitionId}/print-view`)).text;
    const t = linesTable(html);
    expect(t.rows.length).toBe(37); // 36 lines + totals
    expect(t.rows.slice(0, 36).map((r) => Number(r[t.headers.indexOf('Quantity')]))).toEqual(Array.from({ length: 36 }, (_, i) => i + 1));
    expect(cell(t, 36, 'Quantity')).toBe('666'); // 1 + 2 + ... + 36
    const pdf = await getBinary(`/requisitions/${F.longRequisitionId}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const body = pdf.body as Buffer;
    expect(body.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const pages = (body.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
    expect(pages).toBeGreaterThanOrEqual(2);
  }, 120_000);
});

describe('PDF downloads', () => {
  it('every document has a PDF', async () => {
    for (const path of [`/indents/${F.indent.id}/pdf`, `/purchase-orders/${F.po.id}/pdf`, `/grn/${F.grn.id}/pdf`, `/requisitions/issues/${F.issueId}/pdf`]) {
      const res = await getBinary(path);
      expect(res.status, path).toBe(200);
      expect(res.headers['content-type'], path).toContain('application/pdf');
      expect((res.body as Buffer).subarray(0, 5).toString('latin1'), path).toBe('%PDF-');
    }
  }, 180_000);
});

describe('print register and clean PO output', () => {
  it('records a print (audited, idempotent) in DB while keeping PO print output free of REPRINT/timestamp clutter', async () => {
    const first = (await get(`/purchase-orders/${F.po.id}/print-view`)).text;
    expect(first).not.toContain('REPRINT');
    expect(first).not.toContain('printed ');

    const key = crypto.randomUUID();
    const rec = await request(app).post(api(`/documents/po/${F.po.id}/prints`)).set(auth(adminToken)).set('Idempotency-Key', key).send({ channel: 'PRINT' });
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    expect(rec.body.data.printCount).toBe(1);
    const again = await request(app).post(api(`/documents/po/${F.po.id}/prints`)).set(auth(adminToken)).set('Idempotency-Key', key).send({ channel: 'PRINT' });
    expect(again.status).toBe(200);
    expect(again.body.data.printCount).toBe(1); // the same click sent twice counts once

    const row = (await query<Json>(`SELECT * FROM document_prints WHERE doc_type = 'PO' AND doc_id = $1`, [F.po.id]))[0]!;
    expect(Number(row.print_count)).toBe(1);
    expect(row.first_printed_by_name).toBe(adminName);
    const audits = await query<Json>(`SELECT action, entity_label, after_data FROM audit_logs WHERE entity = 'purchase_order' AND entity_id = $1 AND action = 'PRINT'`, [String(F.po.id)]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.entity_label).toBe(F.po.po_no);

    const reprint = (await get(`/purchase-orders/${F.po.id}/print-view`)).text;
    expect(reprint).not.toContain('REPRINT');
    expect(reprint).not.toContain(`by ${adminName}`);
    const status = await get(`/documents/po/${F.po.id}/prints`);
    expect(status.body.data).toMatchObject({ printCount: 1, firstPrintedBy: adminName });

    const pdfCopy = await request(app).post(api(`/documents/po/${F.po.id}/prints`)).set(auth(adminToken)).send({ channel: 'PDF' });
    expect(pdfCopy.body.data.printCount).toBe(2);
    expect((await get(`/purchase-orders/${F.po.id}/print-view`)).text).not.toContain('REPRINT');

    // Non-PO documents (e.g. Indent) keep REPRINT marking on subsequent copies.
    await request(app).post(api(`/documents/indent/${F.indent.id}/prints`)).set(auth(adminToken)).send({ channel: 'PRINT' });
    expect((await get(`/indents/${F.indent.id}/print-view`)).text).toContain('REPRINT — copy 2');
  });

  it('refuses an unknown document kind and a document that does not exist', async () => {
    expect((await request(app).post(api('/documents/invoice/1/prints')).set(auth(adminToken)).send({})).status).toBe(422);
    expect((await request(app).post(api('/documents/indent/99999999/prints')).set(auth(adminToken)).send({})).status).toBe(404);
  });
});

describe('rights', () => {
  it('preview needs the view right; PDF, Excel and recording a print need the print right too', async () => {
    // STORE_USER holds indent.view but not indent.print.
    expect((await get(`/indents/${F.indent.id}/print-view`, storeToken)).status).toBe(200);
    expect((await getBinary(`/indents/${F.indent.id}/pdf`, storeToken)).status).toBe(403);
    expect((await getBinary(`/indents/${F.indent.id}/xlsx`, storeToken)).status).toBe(403);
    expect((await request(app).post(api(`/documents/indent/${F.indent.id}/prints`)).set(auth(storeToken)).send({})).status).toBe(403);
    // It holds grn.print, so it may print a GRN.
    expect((await request(app).post(api(`/documents/grn/${F.grn.id}/prints`)).set(auth(storeToken)).send({})).status).toBe(200);
  });
});

describe('Documents page search', () => {
  it('finds a document by its number, exact match first, with its print count', async () => {
    const res = await get(`/documents/search?kind=po&q=${encodeURIComponent(F.po.po_no)}`);
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ id: F.po.id, docNo: F.po.po_no });
    expect(res.body.data[0].printCount).toBeGreaterThanOrEqual(1);
    const slips = await get(`/documents/search?kind=issue-slip&q=${encodeURIComponent(F.issueSlipNo)}`);
    expect(slips.body.data[0]).toMatchObject({ id: F.issueId, docNo: F.issueSlipNo });
    // A % typed in the box is matched literally, not as a wildcard.
    expect((await get('/documents/search?kind=indent&q=%25%25%25')).body.data).toEqual([]);
    expect((await get('/documents/search?kind=nope&q=1')).status).toBe(422);
  });
});
