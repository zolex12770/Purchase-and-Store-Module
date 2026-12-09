/**
 * Job Work (package p2-jw, 2026-11-28): the ERP forms, the corrected balances, the dashboard
 * and the documents.
 *
 *   1. Create and receive each type through the API: numbers are issued by the server, unique,
 *      sequential per financial year, and never in the sheets' own series (JW-0001.., DC-001..,
 *      RGO-0001.., RGI-001..). Ids are positive integers; a UUID or a client number is refused.
 *   2. A receipt can never take the received total past what was sent; an RGP line of a linked
 *      item can never go out beyond its live stock. Posting twice with one Idempotency-Key saves once.
 *   3. Documents print none of the sample values the earlier renderers carried, escape what users
 *      typed, run no script, and a statutory print without the job worker's GSTIN is refused (422).
 *   4. Every KPI card's count equals the total of the drill list it opens; the chart series add up
 *      to the registers; the sheet's Completed / Closed status is honoured.
 *   5. The Annexure-II register lists the movements and stores a verification flag (audited).
 *
 * Real PGlite database, migrated and seeded from scratch.
 */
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
const ids: Record<string, number> = {};
/** p3-jw: an ERP outward of a linked item is entered in the item's base unit unless a factor exists. */
let itemUom = 'Kg';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const FY_DATE = '2026-11-20';
const FY = '2026-27';
const SHEET_SERIES = /^(JW|DC|RGO|RGI)-\d+/i;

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

const post = (path: string, body: unknown, key?: string) => {
  const r = request(app).post(`/api/v1/job-work${path}`).set(auth(adminToken));
  if (key) r.set('Idempotency-Key', key);
  return r.send(body as object);
};
const get = (path: string) => request(app).get(`/api/v1/job-work${path}`).set(auth(adminToken));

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
  query = db.query as Q;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');

  const options = await request(app).get('/api/v1/lookups/options').set(auth(adminToken));
  const uomId = options.body.data.UOM[0].id as number;
  itemUom = String(options.body.data.UOM[0].code ?? options.body.data.UOM[0].name);
  for (const [key, supplierName] of [['full', 'JW Full Processor'], ['bare', 'JW Bare Vendor']] as const) {
    const res = await request(app).post('/api/v1/suppliers').set(auth(adminToken)).send({ supplierName, city: 'Rajkot', state: 'Gujarat' });
    expect(res.status).toBe(201);
    ids[key] = res.body.data.id;
  }
  // The full processor has the GST details a statutory challan needs; the bare vendor has none.
  await query("UPDATE suppliers SET gst_no = '24ABCDE1234F1Z5', address = 'Plot 7, Test Estate', state = 'GUJARAT' WHERE id = $1", [ids.full]);
  await query("UPDATE suppliers SET gst_no = '', address = '', state = '' WHERE id = $1", [ids.bare]);
  const item = await request(app).post('/api/v1/items').set(auth(adminToken)).send({ itemCode: 'JW-TEST-01', itemDescription: 'Brass terminal', uomId, standardRate: '10' });
  expect(item.status).toBe(201);
  ids.item = item.body.data.id;
  await query("UPDATE items SET live_stock_qty = 50, hsn_code = '853690' WHERE id = $1", [ids.item]);

  // Sheet rows (source defaults to SHEET), shaped like the live registers.
  const conv = async (challan: string, date: string, qty: number, uom: string, status: string) =>
    (await query<{ id: number }>(
      `INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, category, item_name, outward_qty, uom, status)
       VALUES ($1, $2, 'SHEET VENDOR', 'Copper Conversion', 'Copper scrap', $3, $4, $5) RETURNING id`,
      [challan, date, qty, uom, status],
    ))[0].id;
  ids.sheetCompleted = await conv('JW-0001', day(-60), 100, 'Kg', 'Completed');
  ids.sheetOpenOld = await conv('JW-0002', day(-40), 80, 'Kg', 'Open');
  ids.sheetPartial = await conv('JW-0003', day(-10), 200, 'Nos', 'Open');
  await query(
    `INSERT INTO jw_conversion_inward (outward_id, challan_no, received_sr_no, receipt_no, receipt_date, vendor_name, item_name, received_qty, uom)
     VALUES ($1, 'JW-0001', 1, 'IN-1', $3, 'SHEET VENDOR', 'Copper scrap', 95, 'Kg'),
            ($2, 'JW-0003', 1, 'IN-2', $4, 'SHEET VENDOR', 'Copper scrap', 50, 'Nos')`,
    [ids.sheetCompleted, ids.sheetPartial, day(-50), day(-5)],
  );
  // FMS DC-001-1: 1,054 Nos and 24.95 Kg sent, returned by weight only.
  ids.fmsSheet = (await query<{ id: number }>(
    `INSERT INTO jw_fms_outward (dc_no, unique_code, sr_no, entry_date, department, process_name, vendor_name, item_name, qty_nos, weight_kg)
     VALUES ('DC-001', 'DC-001-1', 1, $1, 'Production', 'Nickel Plating', 'PLATER', 'Bus bar', 1054, 24.95) RETURNING id`, [day(-45)],
  ))[0].id;
  await query(
    `INSERT INTO jw_fms_inward (fms_outward_id, unique_code, received_sr_no, receipt_no, receipt_date, item_name, received_qty, net_weight)
     VALUES ($1, 'DC-001-1', 1, 'JW-001', $2, 'Bus bar', 0, 24.95)`, [ids.fmsSheet, day(-30)],
  );
  // RGP: one closed in the sheet with a residual of 1, one old and open.
  const gp = async (no: string, date: string, qty: number, closure: string) =>
    (await query<{ id: number }>(
      `INSERT INTO jw_gate_pass_outward (gate_pass_no, sr_no, unique_code, item_entry_date, item_description, issue_qty, uom, supplier_name, closure_status)
       VALUES ($1, 1, $5, $2, 'Test gauge', $3, 'Nos', 'GAUGE LAB', $4) RETURNING id`, [no, date, qty, closure, `${no}-1`],
    ))[0].id;
  ids.gpClosed = await gp('RGO-0001', day(-90), 10, 'Close');
  ids.gpOpenOld = await gp('RGO-0002', day(-35), 4, 'Open');
  await query(
    `INSERT INTO jw_gate_pass_inward (gate_pass_outward_id, unique_code, receipt_no, receive_date, receive_qty)
     VALUES ($1, 'RGO-0001-1', 'RGI-001', $2, 9)`, [ids.gpClosed, day(-80)],
  );
}, 180_000);

afterAll(async () => {
  await closeDb?.();
});

describe('balances honour the sheet status and never mix units', () => {
  it('a sheet Completed challan has no pending balance, its shortfall is process loss, and it is not overdue', async () => {
    const [r] = await query<Record<string, unknown>>('SELECT * FROM v_jw_conversion_balance WHERE id = $1', [ids.sheetCompleted]);
    expect(r.computed_status).toBe('Completed');
    expect(Number(r.pending_qty)).toBe(0);
    expect(Number(r.process_loss)).toBe(5);
    const [p] = await query<Record<string, unknown>>('SELECT * FROM v_jw_conversion_balance WHERE id = $1', [ids.sheetPartial]);
    expect(p.computed_status).toBe('Partially Received');
    expect(Number(p.pending_qty)).toBe(150);
    expect(Number(p.process_loss)).toBe(0);
  });

  it('an FMS job returned by weight completes on weight', async () => {
    const [f] = await query<Record<string, unknown>>('SELECT * FROM v_jw_fms_balance WHERE id = $1', [ids.fmsSheet]);
    expect(f.computed_status).toBe('Completed');
    expect(f.basis_uom).toBe('Kg');
    expect(Number(f.outstanding)).toBe(0);
  });

  it('an RGP closed in the sheet has no pending balance and is not overdue', async () => {
    const [g] = await query<Record<string, unknown>>('SELECT * FROM v_jw_gate_pass_balance WHERE id = $1', [ids.gpClosed]);
    expect(g.computed_closure_status).toBe('Close');
    expect(Number(g.pending_qty)).toBe(0);
  });
});

describe('create and receive through the API', () => {
  let convId = 0;
  let convNo = '';

  it('refuses a UUID supplier id and a client-supplied number', async () => {
    const uuid = await post('/conversion/outward', {
      outward_date: FY_DATE, supplier_id: '6f1c1c1e-1111-4111-8111-111111111111', category: 'Copper Conversion',
      item_name: 'Copper scrap', outward_qty: 10, uom: 'Kg',
    });
    expect(uuid.status).toBe(422);
    const clientNo = await post('/conversion/outward', {
      challan_no: 'JW-0100', outward_date: FY_DATE, supplier_id: ids.full, category: 'Copper Conversion',
      item_name: 'Copper scrap', outward_qty: 10, uom: 'Kg',
    });
    expect(clientNo.status).toBe(422);
  });

  it('numbers conversion challans server-side, sequentially, outside the sheet series, and audits them', async () => {
    const first = await post('/conversion/outward', {
      outward_date: FY_DATE, supplier_id: ids.full, category: 'Copper Conversion', item_name: 'Copper scrap',
      outward_qty: 100, uom: 'Kg', remarks: 'first',
    });
    expect(first.status).toBe(201);
    const second = await post('/conversion/outward', {
      outward_date: FY_DATE, supplier_id: String(ids.bare), category: 'Plastic Moulding', item_id: ids.item,
      outward_qty: '12.5', uom: itemUom,
    });
    expect(second.status).toBe(201);
    expect(first.body.data.challan_no).toBe(`JWC-E/${FY}/0001`);
    expect(second.body.data.challan_no).toBe(`JWC-E/${FY}/0002`);
    expect(first.body.data.source).toBe('ERP');
    expect(first.body.data.vendor_name).toBe('JW Full Processor');
    expect(second.body.data.item_name).toBe('Brass terminal');
    expect(SHEET_SERIES.test(first.body.data.challan_no)).toBe(false);
    convId = first.body.data.id;
    convNo = first.body.data.challan_no;
    const logs = await query('SELECT * FROM audit_logs WHERE entity = $1 AND entity_label = $2', ['jw_conversion_outward', convNo]);
    expect(logs.length).toBe(1);
    // A challan dated in the next financial year starts that year's series.
    const nextFy = await post('/conversion/outward', {
      outward_date: '2027-04-02', supplier_id: ids.full, category: 'Copper Conversion', item_name: 'Copper scrap', outward_qty: 1, uom: 'Kg',
    });
    expect(nextFy.body.data.challan_no).toBe('JWC-E/2027-28/0001');
  });

  it('receives partially, refuses an over-receipt, and completes the challan', async () => {
    const a = await post('/conversion/inward', { outward_id: convId, receipt_date: FY_DATE, received_qty: 60 });
    expect(a.status).toBe(201);
    expect(a.body.data.receipt_no).toBe(`JWR-E/${FY}/0001`);
    const over = await post('/conversion/inward', { outward_id: convId, receipt_date: FY_DATE, received_qty: 41 });
    expect(over.status).toBe(422);
    expect(over.body.error?.message ?? over.body.message).toMatch(/exceed/i);
    const b = await post('/conversion/inward', { outward_id: convId, receipt_date: FY_DATE, received_qty: 40 });
    expect(b.status).toBe(201);
    expect(b.body.data.receipt_no).toBe(`JWR-E/${FY}/0002`);
    const detail = await get(`/conversion/outward/${convId}`);
    expect(detail.body.data.outward.computed_status).toBe('Completed');
    expect(detail.body.data.inwards.length).toBe(2);
    const done = await post('/conversion/inward', { outward_id: convId, receipt_date: FY_DATE, received_qty: 1 });
    expect(done.status).toBe(422);
  });

  it('posting twice with one idempotency key saves one receipt', async () => {
    const out = await post('/conversion/outward', {
      outward_date: FY_DATE, supplier_id: ids.full, category: 'Copper Conversion', item_name: 'Copper rod', outward_qty: 10, uom: 'Kg',
    }, 'jw-test-key-outward-0001');
    const again = await post('/conversion/outward', {
      outward_date: FY_DATE, supplier_id: ids.full, category: 'Copper Conversion', item_name: 'Copper rod', outward_qty: 10, uom: 'Kg',
    }, 'jw-test-key-outward-0001');
    expect(out.status).toBe(201);
    expect(again.body.data.challan_no).toBe(out.body.data.challan_no);
    const rows = await query('SELECT id FROM jw_conversion_outward WHERE challan_no = $1', [out.body.data.challan_no]);
    expect(rows.length).toBe(1);
  });

  it('creates a multi-line FMS challan and receives by weight within the balance', async () => {
    const res = await post('/fms/outward', {
      entry_date: FY_DATE, department: 'Production', process_name: 'Nickel Plating', supplier_id: ids.full,
      lines: [{ item_id: ids.item, qty_nos: 100, weight_kg: 5 }, { item_name: 'Copper flat', weight_kg: 20 }],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.dc_no).toBe(`FMS-E/${FY}/0001`);
    expect(res.body.data.lines.map((l: { unique_code: string }) => l.unique_code)).toEqual([`FMS-E/${FY}/0001-1`, `FMS-E/${FY}/0001-2`]);
    const line2 = res.body.data.lines[1].unique_code as string;
    const nosOnKgLine = await post('/fms/inward', { unique_code: line2, receipt_date: FY_DATE, received_qty: 3 });
    expect(nosOnKgLine.status).toBe(422);
    const ok = await post('/fms/inward', { unique_code: line2, receipt_date: FY_DATE, net_weight: 19.5 });
    expect(ok.status).toBe(201);
    expect(ok.body.data.receipt_no).toBe(`FMR-E/${FY}/0001`);
    expect(ok.body.data.received_sr_no).toBe(1);
    const over = await post('/fms/inward', { unique_code: line2, receipt_date: FY_DATE, net_weight: 0.6 });
    expect(over.status).toBe(422);
  });

  it('creates an RGP within live stock, refuses beyond it, and refuses an over-return', async () => {
    const tooMuch = await post('/gate-pass/outward', {
      item_entry_date: FY_DATE, department_name: 'Maintenance', supplier_id: ids.bare,
      lines: [{ item_id: ids.item, issue_qty: 30 }, { item_id: ids.item, issue_qty: 21 }],
    });
    expect(tooMuch.status).toBe(422);
    expect(JSON.stringify(tooMuch.body)).toMatch(/in stock/);
    const res = await post('/gate-pass/outward', {
      item_entry_date: FY_DATE, department_name: 'Maintenance', supplier_id: ids.bare, expected_return_date: day(10),
      purpose_remarks: 'Calibration', lines: [{ item_id: ids.item, issue_qty: 5 }, { item_description: 'Torque wrench', issue_qty: 1 }],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.gate_pass_no).toBe(`RGP-E/${FY}/0001`);
    const code = res.body.data.lines[0].unique_code as string;
    const ret = await post('/gate-pass/inward', { unique_code: code, receive_date: FY_DATE, receive_qty: 3 });
    expect(ret.status).toBe(201);
    expect(ret.body.data.receipt_no).toBe(`RGR-E/${FY}/0001`);
    const over = await post('/gate-pass/inward', { unique_code: code, receive_date: FY_DATE, receive_qty: 3 });
    expect(over.status).toBe(422);
    ids.rgpErp = res.body.data.lines[0].id;
    // The register maps the view's own fields; the status filter uses Open / Close.
    const open = await get('/gate-pass/outward?status=Open&pageSize=200');
    expect(open.status).toBe(200);
    const row = open.body.data.find((r: { unique_code: string }) => r.unique_code === code);
    expect(Number(row.issue_qty)).toBe(5);
    expect(Number(row.inward_qty)).toBe(3);
    expect(Number(row.pending_qty)).toBe(2);
    expect(row.computed_closure_status).toBe('Open');
    const closed = await get('/gate-pass/outward?status=Close&pageSize=200');
    expect(closed.body.data.some((r: { unique_code: string }) => r.unique_code === 'RGO-0001-1')).toBe(true);
    const detail = await get(`/gate-pass/outward/${ids.rgpErp}`);
    expect(detail.body.data.inwards.length).toBe(1);
  });
});

describe('documents', () => {
  const FABRICATED = [
    'GJ19Y2270', '14:51', 'Jitendra', 'Naresh', 'GST STATUTORY QR', '24AAECR0497F1ZG', '24ARPPP3585M1ZZ',
    '24BDLPB2291K1ZK', '24AAACZ2958F1ZA', 'AAACZ2958F', 'nexusenterprise999', 'Palgam', 'Rameshwar', 'Jamnagar Transport',
    'MAHADEV INDUSTRIAL', '9427746903', '9998651353', 'U31300GJ2007PTC051368', 'synvesin', 'RAJ INDUSTRIES',
    'SHREEJI INDUSTRIES', 'NEXUS ENTERPRISE', 'Sample', '7404', '8544', 'Connecting Electrical World',
  ];

  it('Annexure-II and the challan print blanks for optional GSTIN/state/address, while refusing unlinked rows', async () => {
    const bare = await query<{ id: number }>("SELECT id FROM jw_conversion_outward WHERE supplier_id = $1 LIMIT 1", [ids.bare]);
    const res = await get(`/documents/annexure-ii/conversion/${bare[0].id}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('JW Bare Vendor');
    expect(res.text).toContain('class="blank"');
    const dc = await get(`/documents/challan/conversion/${bare[0].id}`);
    expect(dc.status).toBe(200);
    expect(dc.text).toContain('JW Bare Vendor');
    // A sheet row not linked to any supplier of Supplier Master is still refused with SUPPLIER_NOT_LINKED.
    const sheet = await get(`/documents/annexure-ii/conversion/${ids.sheetCompleted}`);
    expect(sheet.status).toBe(422);
  });

  it('prints no fabricated literal, escapes typed values and carries no script', async () => {
    await query("UPDATE app_settings SET value = to_jsonb('Test & <Co>'::text) WHERE key = 'company.name'");
    const xss = await post('/conversion/outward', {
      outward_date: FY_DATE, supplier_id: ids.full, category: 'Copper Conversion',
      item_name: '"><img src=x onerror=alert(1)>', outward_qty: 3, uom: 'Kg', remarks: "<script>alert('x')</script>",
    });
    expect(xss.status).toBe(201);
    const fms = await query<{ id: number }>('SELECT id FROM jw_fms_outward WHERE source = $1 ORDER BY id LIMIT 1', ['ERP']);
    const docs = [
      await get(`/documents/annexure-ii/conversion/${xss.body.data.id}?copy=duplicate`),
      await get(`/documents/challan/conversion/${xss.body.data.id}`),
      await get(`/documents/annexure-ii/fms/${fms[0].id}`),
      await get(`/documents/challan/fms/${fms[0].id}`),
      await get(`/documents/gate-pass/${ids.rgpErp}`),
      await get(`/documents/gate-pass/${ids.gpOpenOld}`),
    ];
    for (const d of docs) {
      expect(d.status).toBe(200);
      expect(d.headers['content-security-policy']).toMatch(/default-src 'none'/);
      const html = d.text;
      for (const literal of FABRICATED) expect(html, literal).not.toContain(literal);
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/onclick=/i);
      expect(html).toContain('Test &amp; &lt;Co&gt;');
    }
    const annex = docs[0].text;
    expect(annex).toContain('&lt;script&gt;');
    expect(annex).not.toContain('<img src=x');
    expect(annex).toContain('24ABCDE1234F1Z5');
    expect(annex).toMatch(/&#10003;<\/span>Duplicate/);
    // HSN only from the linked item.
    expect(docs[2].text).toContain('853690');
  });
});

describe('dashboard', () => {
  it('every KPI card count equals the total of its drill list', async () => {
    const res = await get('/dashboard/kpis');
    expect(res.status).toBe(200);
    expect(res.body.data.overdueDays).toBe(30);
    const cards = res.body.data.cards as Array<{ key: string; count: number; byUom: Array<{ uom: string; value: number }> }>;
    expect(cards.length).toBeGreaterThan(10);
    for (const card of cards) {
      const drill = await get(`/dashboard/drill?kpi=${card.key}&pageSize=200`);
      expect(drill.status, card.key).toBe(200);
      expect(drill.body.meta.total, card.key).toBe(card.count);
    }
    const byKey = new Map(cards.map((c) => [c.key, c]));
    // Overdue: open with a balance and older than 30 days; closed rows never count.
    const overdue = await get('/dashboard/drill?kpi=conv_overdue&pageSize=200');
    expect(overdue.body.data.map((r: { challan_no: string }) => r.challan_no)).toEqual(['JW-0002']);
    const rgpOverdue = await get('/dashboard/drill?kpi=rgp_overdue&pageSize=200');
    expect(rgpOverdue.body.data.map((r: { unique_code: string }) => r.unique_code)).toEqual(['RGO-0002-1']);
    // Totals per unit, never across units.
    const sent = byKey.get('conv_total')!.byUom;
    expect(sent.map((u) => u.uom).sort()).toEqual(['Kg', 'Nos']);
    const loss = byKey.get('conv_loss')!;
    expect(loss.byUom).toEqual([{ uom: 'Kg', value: 5 }]);
    // Search, sort, CSV and XLSX of a drill list.
    const searched = await get('/dashboard/drill?kpi=conv_total&search=JW-000&sortBy=ref&sortDir=asc');
    expect(searched.body.data.map((r: { challan_no: string }) => r.challan_no)).toEqual(['JW-0001', 'JW-0002', 'JW-0003']);
    const csv = await get('/dashboard/drill?kpi=conv_total&format=csv');
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text.trim().split(/\r?\n/).length).toBe(byKey.get('conv_total')!.count + 1);
    const xlsx = await get('/dashboard/drill?kpi=rgp_open&format=xlsx').buffer(true);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toMatch(/spreadsheetml/);
    const bad = await get('/dashboard/drill?kpi=nope');
    expect(bad.status).toBe(422);
  });

  it('chart series reconcile with the registers', async () => {
    const res = await get('/dashboard/charts');
    expect(res.status).toBe(200);
    const c = res.body.data;
    const [counts] = await query<{ o: number; i: number; conv: number; fms: number; rgp: number }>(`
      SELECT (SELECT COUNT(*) FROM jw_conversion_outward) + (SELECT COUNT(*) FROM jw_fms_outward) + (SELECT COUNT(*) FROM jw_gate_pass_outward) AS o,
             (SELECT COUNT(*) FROM jw_conversion_inward) + (SELECT COUNT(*) FROM jw_fms_inward) + (SELECT COUNT(*) FROM jw_gate_pass_inward) AS i,
             (SELECT COUNT(*) FROM jw_conversion_outward) AS conv, (SELECT COUNT(*) FROM jw_fms_outward) AS fms,
             (SELECT COUNT(*) FROM jw_gate_pass_outward) AS rgp`);
    const sum = (rows: Array<Record<string, number>>, k: string) => rows.reduce((s, r) => s + Number(r[k]), 0);
    expect(sum(c.monthly, 'outward')).toBe(Number(counts.o));
    expect(sum(c.monthly, 'inward')).toBe(Number(counts.i));
    const status = new Map((c.status as Array<{ module: string; open: number; partial: number; completed: number }>).map((s) => [s.module, s]));
    for (const [m, total] of [['conversion', counts.conv], ['fms', counts.fms], ['rgp', counts.rgp]] as const) {
      const s = status.get(m)!;
      expect(s.open + s.partial + s.completed, m).toBe(Number(total));
    }
    expect(c.rgpStatus.open + c.rgpStatus.closed).toBe(Number(counts.rgp));
    const register = await get('/gate-pass/outward?status=Open&pageSize=1');
    expect(register.body.meta.total).toBe(c.rgpStatus.open);
    expect(sum(c.vendors, 'total')).toBeLessThanOrEqual(Number(counts.o));
  });
});

describe('Annexure-II register', () => {
  it('lists the movements with the linked GSTIN and stores an audited verification flag', async () => {
    const list = await get('/annexure?module=conversion&pageSize=200');
    expect(list.status).toBe(200);
    const total = list.body.meta.total as number;
    const [count] = await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM jw_conversion_outward');
    expect(total).toBe(count.n);
    const linked = list.body.data.find((r: { supplier_id: number | null }) => r.supplier_id === ids.full);
    expect(linked.job_worker_gstin).toBe('24ABCDE1234F1Z5');
    const before = (await get('/dashboard/kpis')).body.data.cards.find((k: { key: string }) => k.key === 'annex_unverified').count;
    const v = await post('/annexure/verify', { module: 'conversion', record_id: linked.record_id, verified: true, remarks: 'Checked with challan copy' });
    expect(v.status).toBe(200);
    expect(v.body.data.verified).toBe(true);
    const after = (await get('/dashboard/kpis')).body.data.cards.find((k: { key: string }) => k.key === 'annex_unverified').count;
    expect(after).toBe(before - 1);
    const verified = await get('/annexure?verified=yes');
    expect(verified.body.meta.total).toBe(1);
    expect(verified.body.data[0].verified_by_name).toBeTruthy();
    const logs = await query("SELECT * FROM audit_logs WHERE entity = 'jw_annexure_verifications'");
    expect(logs.length).toBe(1);
    const csv = await get('/annexure?format=csv');
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('Job Worker GSTIN');
  });
});

describe('rules around the forms', () => {
  it('numbers follow the Indian financial year (1 April to 31 March)', async () => {
    const { financialYearOf } = await import('../modules/job-work/service.js');
    expect(financialYearOf('2026-03-31')).toBe('2025-26');
    expect(financialYearOf('2026-04-01')).toBe('2026-27');
    expect(financialYearOf('2099-12-31')).toBe('2099-00');
  });

  it('a receipt tolerance set by the owner allows that much over the outward balance, and no more', async () => {
    const out = await post('/conversion/outward', {
      outward_date: FY_DATE, supplier_id: ids.full, category: 'Copper Conversion', item_name: 'Copper tolerance test', outward_qty: 100, uom: 'Kg',
    });
    expect(out.status).toBe(201);
    await query("UPDATE app_settings SET value = '2'::jsonb WHERE key = 'jobwork.receipt_tolerance_pct'");
    try {
      const within = await post('/conversion/inward', { outward_id: out.body.data.id, receipt_date: FY_DATE, received_qty: 102 });
      expect(within.status).toBe(201);
      const beyond = await post('/conversion/inward', { outward_id: out.body.data.id, receipt_date: FY_DATE, received_qty: 0.5 });
      expect(beyond.status).toBe(422);
    } finally {
      await query("UPDATE app_settings SET value = '0'::jsonb WHERE key = 'jobwork.receipt_tolerance_pct'");
    }
  });

  it('register exports are CSV or XLSX for every register, with formula-looking text neutralised', async () => {
    await post('/gate-pass/outward', {
      item_entry_date: FY_DATE, department_name: 'Stores', supplier_id: ids.bare, lines: [{ item_description: '=HYPERLINK("x")', issue_qty: 1 }],
    });
    for (const type of ['conversion-outward', 'conversion-inward', 'fms-outward', 'fms-inward', 'gate-pass-outward', 'gate-pass-inward']) {
      const csv = await get(`/export/${type}?format=csv`);
      expect(csv.status, type).toBe(200);
      expect(csv.headers['content-type'], type).toMatch(/text\/csv/);
    }
    const gp = await get('/export/gate-pass-outward?format=csv');
    expect(gp.text).toContain(`"'=HYPERLINK(""x"")"`);
    const xlsx = await get('/export/fms-outward?format=xlsx').buffer(true);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toMatch(/spreadsheetml/);
    const bad = await get('/export/outward');
    expect(bad.status).toBe(422);
  });

  it('the server enforces the rights: no Job Work right, no create, no verify, no list', async () => {
    const roles = await request(app).get('/api/v1/roles').set(auth(adminToken));
    const employee = roles.body.data.find((r: { code: string }) => r.code === 'EMPLOYEE').id as number;
    const created = await request(app).post('/api/v1/users').set(auth(adminToken)).send({
      employeeId: 'JW-EMP', employeeName: 'JW Employee', designation: 'Staff', password: 'JwTest@2026xq', mustChangePassword: false, roleIds: [employee],
    });
    expect(created.status).toBe(201);
    const token = await signIn('JW-EMP', ['JwTest@2026xq']);
    const create = await request(app).post('/api/v1/job-work/conversion/outward').set(auth(token)).send({
      outward_date: FY_DATE, supplier_id: ids.full, category: 'X', item_name: 'Y', outward_qty: 1, uom: 'Kg',
    });
    expect(create.status).toBe(403);
    const verify = await request(app).post('/api/v1/job-work/annexure/verify').set(auth(token)).send({ module: 'conversion', record_id: 1, verified: true });
    expect(verify.status).toBe(403);
    const list = await request(app).get('/api/v1/job-work/dashboard/drill?kpi=conv_total').set(auth(token));
    expect(list.status).toBe(403);
  });
});
