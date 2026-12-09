/**
 * Owner directive 2026-12-03, items 4 and 5.
 *
 *   4. The business sheet's 'Terms' tab (Code | Description | 3 blank columns | Terms Type in column
 *      F) loads the Terms & Conditions master through the sheet sync: upserted by Code, a changed
 *      description or Terms Type is taken, a new Terms Type name becomes a new type, and a term the
 *      tab no longer lists is deactivated, never deleted (purchase orders keep their own copy).
 *   5. A purchase order carries any number of terms of every type, in the order chosen, and prints
 *      every one of them under its Terms Type.
 *
 * The tab is the saved grid of 3-Dec 08:27 (fixtures/terms-sheet-2026-12-03.json: 97 terms, 11
 * types). Every read of the tab goes through an injected reader: nothing here reads Google.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const TAB = 'Terms';
const FIXTURE = JSON.parse(fs.readFileSync(new URL('./fixtures/terms-sheet-2026-12-03.json', import.meta.url), 'utf8')) as string[][];
const HEADER = FIXTURE[0]!;
const PER_TYPE = {
  'Delivery Terms': 14, Inspection: 1, 'Payment Terms': 55, 'Freight Charges': 4,
  'Documents Required Along With Material (Domestic)': 2, 'Special Conditions': 2, 'Order Acknowledgement': 1,
  'General Terms': 7, Warranty: 9, 'P&F Charges': 1, 'Insurance Scope': 1,
};

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let engine: typeof import('../modules/google-sync/engine.js');
let token = '';
let adminId = 0;
let departmentId = 0;
let costCentreId = 0;
let itemId = 0;
let supplierId = 0;
let seq = 0;
const auth = () => ({ Authorization: `Bearer ${token}` });
const api = (p: string) => `/api/v1${p}`;

/** A Terms tab row as the sheet has it: Code, Description, three blank columns, Terms Type. */
const row = (code: string, text: string, type: string) => [code, text, '', '', '', type];
const tabTerms = (g: string[][]) => g.slice(1).map((r) => ({ code: r[0]!.trim(), text: (r[1] ?? '').trim(), type: (r[5] ?? '').trim() }));
const copy = (g: string[][] = FIXTURE) => g.map((r) => [...r]);
const at = (g: string[][], code: string) => {
  const i = g.findIndex((r, n) => n > 0 && r[0]!.trim() === code);
  expect(i, code).toBeGreaterThan(0);
  return g[i]!;
};
const without = (g: string[][], codes: string[]) => g.filter((r, n) => n === 0 || !codes.includes(r[0]!.trim()));

const sync = async (g: string[][]) => {
  const res = await engine.runSync({
    trigger: 'MANUAL', sheets: [TAB], reader: async (name) => (name === TAB ? g : []),
    actor: { userId: adminId, employeeId: '10221', name: 'Test Admin' },
  });
  const o = res.sheets.find((s) => s.sheet === TAB);
  expect(o, JSON.stringify(res)).toBeDefined();
  return o!;
};

const TERM_SQL = `SELECT c.id, c.code, c.description, c.is_active, c.is_default, c.is_incomplete, c.version, c.sort_order,
                         c.created_by, t.name AS type_name
                    FROM terms_conditions c JOIN terms_types t ON t.id = c.terms_type_id`;
const master = () => query<Json>(`${TERM_SQL} ORDER BY c.id`);
const term = async (code: string) => (await query<Json>(`${TERM_SQL} WHERE upper(c.code) = upper($1)`, [code]))[0]!;
const activeCount = async () => Number((await query<{ n: number }>('SELECT count(*)::int AS n FROM terms_conditions WHERE is_active'))[0]!.n);
const options = async (): Promise<Json[]> => {
  const res = await request(app).get(api('/terms/options')).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as Json[];
};
const issues = (code: string) =>
  query<Json>('SELECT business_key, severity, column_name, row_number FROM google_sync_errors WHERE error_code = $1 ORDER BY id', [code]);

/* ── A purchase order (as po-terms.test.ts makes one) ───────────────────────────────────────── */

async function approvedIndentLine(): Promise<number> {
  const created = await request(app).post(api('/indents')).set(auth()).send({
    departmentId, costCentreId, requiredByDate: '2027-01-31', submit: true,
    lines: [{ itemId, indentQty: '1', estimatedRate: '10' }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const approved = await request(app).post(api(`/indents/${created.body.data.id}/approve`)).set(auth()).send({});
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  const indent = await request(app).get(api(`/indents/${created.body.data.id}`)).set(auth());
  return Number(indent.body.data.lines[0].indent_line_id);
}

async function createPo(terms: Json[]): Promise<number> {
  const indentLineId = await approvedIndentLine();
  const res = await request(app).post(api('/purchase-orders')).set(auth()).send({
    deliveryDate: '2099-12-31', supplierId, remarks: `Terms sheet test ${++seq}`,
    lines: [{ itemId, poQty: '1', rate: '10', sources: [{ indentLineId, consumedQty: '1' }] }],
    terms,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return Number(res.body.data.id);
}

async function editPo(id: number, terms: Json[]) {
  const po = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth())).body.data;
  return request(app).put(api(`/purchase-orders/${id}`)).set(auth()).send({
    deliveryDate: '2099-12-31', supplierId, remarks: po.remarks,
    lines: (po.lines as Json[]).map((l) => ({
      id: Number(l.po_line_id), itemId: Number(l.item_id), poQty: String(l.po_qty), rate: String(l.rate),
      sources: (l.sources as Json[]).map((s) => ({ indentLineId: Number(s.indent_line_id), consumedQty: String(s.consumed_qty) })),
    })),
    terms,
  });
}

const poTerms = async (id: number): Promise<Json[]> => {
  const res = await request(app).get(api(`/purchase-orders/${id}/terms`)).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.rows as Json[];
};

const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** The Terms & Condition block of a PO print: [Terms Type, text] per printed row, in print order. */
function printedTerms(html: string): [string, string][] {
  const block = /<table class="po-terms-table"><tbody>([\s\S]*?)<\/tbody><\/table>/.exec(html);
  expect(block, 'terms table').not.toBeNull();
  // A row names its type in its first cell, or not at all (a short group's label spans its rows).
  let label = '';
  return [...block![1]!.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((tr) => {
    const k = /<td class="po-terms-k"[^>]*>([\s\S]*?)<\/td>/.exec(tr[1]!);
    if (k && k[1]!.trim()) label = decode(k[1]!.trim());
    const v = /<td class="po-terms-v">([\s\S]*?)<\/td>/.exec(tr[1]!);
    expect(v, tr[1]).not.toBeNull();
    return [label, decode(v![1]!)] as [string, string];
  });
}

/** How many times the print names a Terms Type as a group's label. */
const labelCount = (html: string, name: string) =>
  html.split('<td class="po-terms-k"').slice(1).filter((cell) => cell.replace(/^[^>]*>/, '').startsWith(`${name.replace(/&/g, '&amp;')}</td>`)).length;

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
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  token = login.body.data.accessToken;
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);

  const mk = async (category: string, code: string, name: string) => {
    const r = await request(app).post(api(`/lookups/${category}`)).set(auth()).send({ code, name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return Number(r.body.data.id);
  };
  departmentId = await mk('DEPARTMENT', 'TSS-D', 'Terms Sheet Dept');
  costCentreId = await mk('COST_CENTRE', 'TSS-CC', 'Terms Sheet Cost Centre');
  const uomId = (await request(app).get(api('/lookups/options')).set(auth())).body.data.UOM[0].id;
  const item = await request(app).post(api('/items')).set(auth())
    .send({ itemCode: 'TSS-X', itemDescription: 'Terms sheet test item', uomId, standardRate: '10' });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  itemId = Number(item.body.data.id);
  const s = await request(app).post(api('/suppliers')).set(auth())
    .send({ supplierName: 'Terms Sheet Supplier', city: 'Pune', state: 'Maharashtra' });
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  supplierId = Number(s.body.data.id);
}, 240_000);

afterAll(async () => { await closeDb?.(); });

/* ── 4. The Terms tab ─────────────────────────────────────────────────────────────────────────── */

describe('the Terms tab loads the Terms & Conditions master', () => {
  it('is a sync tab of its own: Terms -> terms_conditions, keyed by Code', async () => {
    const [m] = await query<Json>("SELECT target_entity, key_fields, is_enabled, column_map FROM google_sheet_mappings WHERE sheet_name = 'Terms'");
    expect(m).toMatchObject({ target_entity: 'terms_conditions', is_enabled: true, key_fields: ['code'] });
    expect((m!.column_map as Json[]).map((c) => c.headers[0])).toEqual(['Code', 'Description', 'Terms Type']);
  });

  it('loads all 97 terms of the tab exactly: code, full text and Terms Type, in the tab\'s order', async () => {
    const before = await master();
    const o = await sync(FIXTURE);
    const tab = tabTerms(FIXTURE);
    expect(tab).toHaveLength(97);
    expect(o).toMatchObject({ rowsRead: 97, rejected: 0, conflicts: 0 });
    // Only what differs from the list loaded by migrations 078/084 changes (e.g. PT26, PT46: longer in the tab).
    const differs = tab.filter((s) => {
      const b = before.find((x) => x.code.toUpperCase() === s.code.toUpperCase());
      return !b || b.description !== s.text || b.type_name !== s.type || !b.is_active;
    });
    expect(differs.length).toBeGreaterThan(0);
    expect(o.inserted + o.updated).toBe(differs.length);
    expect(o.skipped).toBe(97 - differs.length);

    const after = await master();
    expect(after.length).toBeGreaterThanOrEqual(before.length); // nothing deleted
    const active = after.filter((t) => t.is_active);
    expect(active).toHaveLength(97);
    for (const s of tab) {
      const t = active.find((x) => x.code.toUpperCase() === s.code.toUpperCase());
      expect(t, s.code).toBeDefined();
      expect([t!.code, t!.description, t!.type_name], s.code).toEqual([s.code, s.text, s.type]);
    }
    const counts: Record<string, number> = {};
    for (const t of active) counts[t.type_name] = (counts[t.type_name] ?? 0) + 1;
    expect(counts).toEqual(PER_TYPE);
    expect(await query('SELECT count(*)::int AS n FROM terms_types WHERE is_active')).toEqual([{ n: 11 }]);

    // A changed text is a new version of the term, audited as a sync change.
    for (const s of differs) {
      const b = before.find((x) => x.code.toUpperCase() === s.code.toUpperCase())!;
      expect(Number((await term(s.code)).version), s.code).toBe(Number(b.version) + 1);
    }
    const audit = await query<Json>(
      "SELECT entity_label FROM audit_logs WHERE entity = 'terms_condition' AND source = 'GOOGLE_SYNC' AND action = 'UPDATE'");
    expect(audit.map((a) => String(a.entity_label).split(':')[0]).sort()).toEqual(differs.map((s) => s.code).sort());
    // The review flags and defaults are the master's own: the sync leaves them (PT26's text is cut in the tab too).
    expect(await term('PT26')).toMatchObject({ is_incomplete: true, description: tab.find((s) => s.code === 'PT26')!.text });
    expect(active.filter((t) => t.is_default).map((t) => t.code).sort()).toEqual(['GT1', 'HSN', 'Invoice', 'ODA']);

    // The PO form's lists: every active type, its terms in the tab's order.
    const opts = await options();
    expect(opts.map((t) => t.name)).toEqual([
      'Delivery Terms', 'Freight Charges', 'P&F Charges', 'Insurance Scope', 'Payment Terms', 'Inspection', 'Warranty',
      'Documents Required Along With Material (Domestic)', 'Special Conditions', 'General Terms', 'Order Acknowledgement',
    ]);
    for (const t of opts) {
      expect(t.terms.map((c: Json) => c.code), t.name).toEqual(tab.filter((s) => s.type === t.name).map((s) => s.code));
    }
  });

  it('a second run of the same tab changes nothing', async () => {
    const before = await master();
    const o = await sync(FIXTURE);
    expect(o).toMatchObject({ inserted: 0, updated: 0, skipped: 97, rejected: 0, conflicts: 0 });
    expect(await master()).toEqual(before);
  });
});

/* ── 5. A purchase order with terms of every type ────────────────────────────────────────────── */

describe('a purchase order carries any number of terms of every type to its print', () => {
  let poId = 0;
  let chosen: Json[] = [];
  /** The rows as the PO keeps them: types in print order, each type's terms in the order chosen. */
  let expected: [string, string][] = [];

  it('saves 25+ terms over all 11 types in the order chosen and reads them back', async () => {
    const opts = await options();
    // Up to four terms of each type, each type's in reverse tab order, the types sent last first.
    chosen = [...opts].reverse().flatMap((t) => [...t.terms].reverse().slice(0, 4).map((c: Json) => ({
      termId: c.id, termsTypeId: t.id, text: c.text, code: c.code, typeName: t.name,
    })));
    expect(chosen.length).toBeGreaterThanOrEqual(25);
    expect(new Set(chosen.map((c) => c.termsTypeId)).size).toBe(11);
    poId = await createPo(chosen.map(({ termId, termsTypeId, text }) => ({ termId, termsTypeId, text })));
    expected = opts.flatMap((t) => chosen.filter((c) => c.termsTypeId === t.id).map((c) => [t.name, c.code] as [string, string]));
    const rows = await poTerms(poId);
    expect(rows.map((r) => [r.typeName, r.termCode])).toEqual(expected);
    // Picked from the master (a default picked again keeps its DEFAULT mark).
    expect(rows.every((r) => r.source === 'MANUAL_PICK' || r.source === 'DEFAULT')).toBe(true);
    for (const r of rows) expect(r.text).toBe(chosen.find((c) => c.code === r.termCode)!.text);
  });

  it('prints every term under its Terms Type, nothing cut (preview, print and PDF are this HTML)', async () => {
    const { withTransaction } = await import('../db/index.js');
    const { loadPoTermsForPrint } = await import('../modules/terms/po-terms.js');
    const forPrint = await withTransaction((tx) => loadPoTermsForPrint(tx, poId));
    expect(forPrint.map((t) => [t.typeName, t.code])).toEqual(expected);

    const res = await request(app).get(api(`/purchase-orders/${poId}/print-view`)).set(auth());
    expect(res.status).toBe(200);
    const printed = printedTerms(res.text).filter(([label]) => label !== 'Delivery Address' && label !== 'Currency');
    expect(printed).toEqual(forPrint.map((t) => [t.typeName, t.text]));
    // Each type's label printed once, its terms numbered when there is more than one.
    for (const name of Object.keys(PER_TYPE)) expect(labelCount(res.text, name), name).toBe(1);
    expect(res.text).toMatch(/<td class="po-terms-n">4\.<\/td>/);
    // A group of two or three keeps its label beside all its rows; a longer one can run on to the next page.
    expect(res.text).toMatch(/<td class="po-terms-k" rowspan="2">Documents Required Along With Material \(Domestic\)<\/td>/);
    expect(res.text).not.toMatch(/<td class="po-terms-k" rowspan="4">/);
  });

  it('takes every term of the master on one order (97 > the former cap of 60), and an edit replaces the selection', async () => {
    const opts = await options();
    const all = opts.flatMap((t) => t.terms.map((c: Json) => ({ termId: c.id, termsTypeId: t.id, text: c.text })));
    expect(all).toHaveLength(97);
    const id = await createPo(all);
    expect(await poTerms(id)).toHaveLength(97);
    const html = (await request(app).get(api(`/purchase-orders/${id}/print-view`)).set(auth())).text;
    expect(printedTerms(html).filter(([label]) => label !== 'Delivery Address')).toHaveLength(97);

    // The draft edited down to one Payment Term and two Warranty terms, the second first.
    const pay = opts.find((t) => t.name === 'Payment Terms')!;
    const war = opts.find((t) => t.name === 'Warranty')!;
    const edit = await editPo(id, [
      { termId: war.terms[1].id, termsTypeId: war.id, text: war.terms[1].text },
      { termId: pay.terms[2].id, termsTypeId: pay.id, text: pay.terms[2].text },
      { termId: war.terms[0].id, termsTypeId: war.id, text: war.terms[0].text },
    ]);
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect((await poTerms(id)).map((r) => r.termCode)).toEqual([pay.terms[2].code, war.terms[1].code, war.terms[0].code]);
    const po = (await request(app).get(api(`/purchase-orders/${id}`)).set(auth())).body.data;
    expect(po.payment_terms).toBe(pay.terms[2].text);

    const tooMany = await editPo(id, Array.from({ length: 301 }, () => all[0]));
    expect(tooMany.status).toBe(422);
    expect(JSON.stringify(tooMany.body)).toContain('At most 300 terms on one purchase order.');
  });

  it('the GST breakup sums each rate: CGST/SGST within the state, IGST between states', async () => {
    const { poGstBreakup } = await import('../modules/documents/loaders.js');
    const lines = [
      { amount: '1000', gst_pct: '18', gst_amount: '180' },
      { amount: '500', gst_pct: '5', gst_amount: '25' },
      { amount: '200.5', gst_pct: '18.00', gst_amount: '36.09' },
    ];
    const charges = [['100', '18', '18'], ['0', '12', '0'], [null, null, null]] as const;
    expect(poGstBreakup('INTRA', lines, charges)).toEqual([
      { rate: '5', taxable: '500.00', cgst: '12.50', sgst: '12.50', igst: null, tax: '25.00' },
      { rate: '18', taxable: '1300.50', cgst: '117.05', sgst: '117.04', igst: null, tax: '234.09' },
    ]);
    expect(poGstBreakup('INTER', lines, charges)).toEqual([
      { rate: '5', taxable: '500.00', cgst: null, sgst: null, igst: '25.00', tax: '25.00' },
      { rate: '18', taxable: '1300.50', cgst: null, sgst: null, igst: '234.09', tax: '234.09' },
    ]);
    expect(poGstBreakup(null, [{ amount: '10', gst_pct: '0', gst_amount: '0' }])).toEqual([]);
  });

  /* ── 4 (cont.). Changes in the tab ─────────────────────────────────────────────────────────── */

  describe('the tab changes', () => {
    it('takes a new text, another Terms Type, a new code and a new Terms Type', async () => {
      const g = copy();
      at(g, 'DT1')[1] = 'Within Two Weeks.';
      at(g, 'INS')[5] = 'General Terms';
      g.push(row('PT99', '90 Days After Receiving Material At Our Premises.', 'Payment Terms'));
      g.push(row('BNK1', 'Payment by RTGS to our bank account only.', 'Bank Details'));
      const was = { DT1: await term('DT1'), INS: await term('INS') };
      const o = await sync(g);
      expect(o).toMatchObject({ inserted: 2, updated: 2, rejected: 0, skipped: 95 });
      expect(await term('DT1')).toMatchObject({ description: 'Within Two Weeks.', type_name: 'Delivery Terms', is_active: true, version: was.DT1.version + 1 });
      expect(await term('INS')).toMatchObject({ description: was.INS.description, type_name: 'General Terms', version: was.INS.version + 1 });
      expect(await term('PT99')).toMatchObject({ type_name: 'Payment Terms', is_active: true, is_default: false, created_by: null });
      expect(await term('BNK1')).toMatchObject({ type_name: 'Bank Details', is_active: true });
      const [bank] = await query<Json>("SELECT * FROM terms_types WHERE name = 'Bank Details'");
      expect(bank).toMatchObject({ is_active: true, is_system: false });
      expect(Number(bank!.sort_order)).toBeGreaterThan(110); // prints after the existing types
      expect((await options()).at(-1)).toMatchObject({ name: 'Bank Details', terms: [expect.objectContaining({ code: 'BNK1' })] });
      // A PO that holds DT1 keeps its own copy.
      const kept = (await poTerms(poId)).find((r) => r.termCode === 'DT1');
      if (kept) expect(kept.text).toBe('Within One Week.');
    });

    it('deactivates a term the tab no longer lists, never deletes it, and a PO that uses it keeps it', async () => {
      const used = chosen.find((c) => c.typeName === 'Payment Terms')!;
      const g = without(copy(), [used.code, 'ODA']);
      const o = await sync(g); // PT99 and BNK1 (last run only) are gone too
      expect(o).toMatchObject({ inserted: 0, rejected: 0 });
      expect(o.updated).toBeGreaterThanOrEqual(4);
      for (const code of [used.code, 'ODA', 'PT99', 'BNK1']) {
        expect(await term(code), code).toMatchObject({ is_active: false, is_default: false });
      }
      const listed = (await options()).flatMap((t) => t.terms.map((c: Json) => c.code));
      expect(listed).not.toContain(used.code);
      expect(listed).not.toContain('ODA');
      // The order keeps it, on screen and in print, and its unchanged terms can be saved again.
      expect((await poTerms(poId)).map((r) => r.termCode)).toContain(used.code);
      const html = (await request(app).get(api(`/purchase-orders/${poId}/print-view`)).set(auth())).text;
      expect(printedTerms(html).map(([, text]) => text)).toContain(used.text);
      const rows = await poTerms(poId);
      const again = await editPo(poId, rows.map((r) => ({ termId: r.termId, termsTypeId: r.termsTypeId, text: r.text })));
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect((await poTerms(poId)).map((r) => r.termCode)).toEqual(rows.map((r) => r.termCode));
      // ...but a new order cannot pick it.
      const refused = await request(app).post(api('/purchase-orders')).set(auth()).send({
        deliveryDate: '2099-12-31', supplierId, remarks: 'inactive term',
        lines: [{ itemId, poQty: '1', rate: '10', sources: [{ indentLineId: await approvedIndentLine(), consumedQty: '1' }] }],
        terms: [{ termId: used.termId, termsTypeId: used.termsTypeId, text: used.text }],
      });
      expect(refused.status).toBe(422);
    });

    it('switches a term on again when the tab lists it again', async () => {
      const used = chosen.find((c) => c.typeName === 'Payment Terms')!;
      const v = (await term(used.code)).version;
      const o = await sync(FIXTURE);
      expect(o).toMatchObject({ inserted: 0, rejected: 0 });
      expect(await term(used.code)).toMatchObject({ is_active: true, version: v });
      expect(await term('ODA')).toMatchObject({ is_active: true, is_default: false });
      expect(await term('INS')).toMatchObject({ type_name: 'Inspection' });
      expect(await activeCount()).toBe(97);
    });

    it('refuses a bad row, reports it, and keeps the term it names', async () => {
      const g = copy();
      const pt2 = await term('PT2');
      const pt3 = await term('PT3');
      at(g, 'PT2')[5] = '';
      at(g, 'PT3')[1] = '';
      g.push(row('', 'A term without a code.', 'Payment Terms'));
      g.push(row('BAD CODE', 'A code with a space.', 'Payment Terms'));
      g.push(row('PT', 'The same code again.', 'Payment Terms'));
      g.push(row('LONG1', 'x'.repeat(2001), 'General Terms'));
      const o = await sync(g);
      expect(o).toMatchObject({ inserted: 0, updated: 0, rejected: 6 });
      expect((await issues('TERMS_TYPE_MISSING')).map((i) => i.business_key)).toContain('PT2');
      expect((await issues('TERMS_TEXT_MISSING')).map((i) => i.business_key)).toContain('PT3');
      expect(await issues('TERMS_CODE_MISSING')).not.toHaveLength(0);
      expect((await issues('TERMS_CODE_INVALID')).map((i) => i.business_key)).toContain('BAD CODE');
      expect((await issues('TERMS_CODE_DUPLICATE')).map((i) => i.business_key)).toContain('PT');
      expect((await issues('TERMS_TEXT_TOO_LONG')).map((i) => i.business_key)).toContain('LONG1');
      // Still listed by the tab: kept as they were, not switched off.
      expect(await term('PT2')).toMatchObject({ is_active: true, description: pt2.description, type_name: pt2.type_name });
      expect(await term('PT3')).toMatchObject({ is_active: true, description: pt3.description });
      expect(await term('PT')).toMatchObject({ is_active: true, description: '30 Days After Receiving Material At Our Premises.' });
      expect(await query("SELECT 1 FROM terms_conditions WHERE code IN ('BAD CODE', 'LONG1')")).toHaveLength(0);
      expect(await activeCount()).toBe(97);
    });

    it('holds back switching off more than half of the terms at once, and an empty tab switches off nothing', async () => {
      const o = await sync(FIXTURE.slice(0, 11));
      expect(o.rejected).toBe(0);
      expect(await issues('TERMS_DEACTIVATION_HELD')).not.toHaveLength(0);
      expect(await activeCount()).toBe(97);
      await sync([HEADER]);
      expect(await activeCount()).toBe(97);
    });

    it('leaves a term created in the ERP alone', async () => {
      const general = (await options()).find((t) => t.name === 'General Terms')!;
      const res = await request(app).post(api('/terms')).set(auth())
        .send({ code: 'ERP1', termsTypeId: general.id, description: 'Created in the ERP, not in the tab.' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await sync(FIXTURE);
      expect(await term('ERP1')).toMatchObject({ is_active: true });
      expect(await activeCount()).toBe(98);
    });
  });
});
