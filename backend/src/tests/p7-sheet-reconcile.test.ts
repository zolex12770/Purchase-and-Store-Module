/**
 * p7 (owner directive 2-Dec-2026, priority 2): the Google Sheets are the accurate source for
 * historical Indent / PO / GRN. Synthetic grids for the three repairs in the business-sheet sync:
 *
 *   1. Number release: a cancelled / rejected ERP document that holds a number the purchase team
 *      also issued in the FMS gives it up ('<no>-VOID-<id>') when it is a different transaction
 *      (no shared item) or an automated test document; the sheet document is then imported.
 *      A live ERP document, or the ERP's own document coming back (same items), stays refused,
 *      with one open issue however many runs.
 *   2. GRN re-link: a sheet GRN line imported before its PO existed is linked once the PO arrives;
 *      linked lines, ERP GRNs and stock-ledger rows are never changed.
 *   3. PO rows for several indents: one PO + item listed on several rows (one per indent line,
 *      rate often blank on the extra rows) is ONE PO line with a source per indent line; an
 *      existing line keeps its id; a blank rate is never a VALUE_MISMATCH.
 *
 * The integration files share one database: every series and number here is unique to the run.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let query: Q;
let closeDb: () => Promise<void>;
let engine: typeof import('../modules/google-sync/engine.js');
let adminId = 0;
let supplierId = 0;

const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;
const IP = `ZI/${T}R/`;
const PP = `Z/${T}R/`;
const GP = `ZG/${T}R/`;
const MARK = 'Reversal of unauthorised automated E2E test document (script run as 10221, test)';

const INDENT_HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Department'];
const PO_HEAD = ['Indent No.', 'Date', 'PO No', 'Item Code', 'Item Description', 'Indent Qty ', 'PO Qty', 'UOM', 'Rate/pc', 'Supplier Name'];
const GRN_HEAD = ['GRN No', 'GRN Date', 'Supplier Name', 'Item Code', 'Item Name', 'Unit ', 'Recieved Qty', 'Rate ', 'Po No'];

const itemIds = new Map<string, number>();
async function item(code: string): Promise<number> {
  const got = itemIds.get(code);
  if (got) return got;
  const found = await query<{ id: string }>('SELECT id FROM items WHERE upper(item_code) = upper($1)', [code]);
  const id = Number(found[0]?.id ?? (await query<{ id: string }>(
    `INSERT INTO items (item_code, item_description, is_active, live_stock_qty) VALUES ($1, $2, TRUE, 0) RETURNING id`,
    [code, `P7 item ${code}`]))[0]!.id);
  itemIds.set(code, id);
  return id;
}
const code = (s: string) => `P7${T}-${s}`;

async function erpIndent(no: string, status: string, reason: string | null, items: string[]): Promise<number> {
  const id = Number((await query<{ id: string }>(
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by, close_reason, rejection_reason)
     VALUES ($1, CURRENT_DATE, $2, $3, $4, $5) RETURNING id`,
    [no, status, adminId, status === 'CANCELLED' ? reason : null, status === 'REJECTED' ? reason : null]))[0]!.id);
  let n = 1;
  for (const c of items) {
    await query(`INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty)
                 VALUES ($1, $2, $3, $4, $5, 5)`, [id, n++, await item(c), c, `P7 item ${c}`]);
  }
  return id;
}

async function poHeader(no: string, erp: boolean, status = 'OPEN', reason: string | null = null): Promise<number> {
  return Number((await query<{ id: string }>(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, created_by, close_reason)
     VALUES ($1, CURRENT_DATE, $2, $3, $4, $5) RETURNING id`, [no, supplierId, status, erp ? adminId : null, reason]))[0]!.id);
}
async function poLine(poId: number, lineNo: number, c: string, qty: number, rate: number): Promise<number> {
  return Number((await query<{ id: string }>(
    `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [poId, lineNo, await item(c), c, `P7 item ${c}`, qty, rate]))[0]!.id);
}

const ALL = ['Purchase Indent', 'Purchase Order', 'GRN'];
function runner(tabs: { indent?: string[][]; po?: string[][]; grn?: string[][] }) {
  const reader = async (sheet: string) => (sheet === 'Purchase Indent' ? tabs.indent ?? [INDENT_HEAD]
    : sheet === 'Purchase Order' ? tabs.po ?? [PO_HEAD] : sheet === 'GRN' ? tabs.grn ?? [GRN_HEAD] : []);
  return (sheets = ALL) => engine.runSync({ trigger: 'MANUAL', sheets, reader });
}
const totals = (r: Awaited<ReturnType<typeof engine.runSync>>) =>
  r.sheets.reduce((a, s) => ({ inserted: a.inserted + s.inserted, updated: a.updated + s.updated }), { inserted: 0, updated: 0 });
const openIssues = (like: string) => query<{ sheet_name: string; error_code: string; business_key: string }>(
  `SELECT sheet_name, error_code, business_key FROM google_sync_errors WHERE resolved_at IS NULL AND business_key LIKE $1
    ORDER BY sheet_name, business_key, error_code`, [like]);
const balance = (indentNo: string) => query<{ item_code: string; ordered_qty: string; pending_po_qty: string; order_status: string }>(
  `SELECT item_code, ordered_qty::text AS ordered_qty, pending_po_qty::text AS pending_po_qty, order_status
     FROM v_indent_line_balance WHERE indent_no = $1 ORDER BY line_no`, [indentNo]);

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  engine = await import('../modules/google-sync/engine.js');
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  supplierId = Number((await query<{ id: string }>(
    `INSERT INTO suppliers (supplier_code, supplier_name) VALUES ($1, $2) RETURNING id`, [`SUP-P7-${T}`, `P7 supplier ${T}`]))[0]!.id);
});

afterAll(async () => { await closeDb?.(); });

describe('1. an ERP number held by a cancelled test / different document is released to the sheet', () => {
  const SUP = `P7 supplier ${T}`;
  let testIndentId = 0; let rejectedId = 0; let sameId = 0; let liveId = 0; let testPoId = 0; let testGrnId = 0;
  const tabs = {
    indent: [
      INDENT_HEAD,
      // ERP test indent with the SAME item: released (automated test marker).
      [`${IP}0050`, '28/11/2026', 'Stores', code('A'), `P7 item ${code('A')}`, '4', 'NOS', 'Stores'],
      // ERP indent REJECTED ("Test", no marker) for another item: released (different transaction).
      [`${IP}0051`, '28/11/2026', 'Stores', code('Z'), `P7 item ${code('Z')}`, '6', 'NOS', 'Stores'],
      // ERP indent REJECTED for the same item, no marker: the ERP's own document: refused.
      [`${IP}0052`, '28/11/2026', 'Stores', code('W'), `P7 item ${code('W')}`, '2', 'NOS', 'Stores'],
      // ERP indent still live (APPROVED): refused.
      [`${IP}0053`, '28/11/2026', 'Stores', code('Q'), `P7 item ${code('Q')}`, '3', 'NOS', 'Stores'],
    ],
    po: [
      PO_HEAD,
      [`${IP}0050`, '29/11/2026', `${PP}00060`, code('A'), `P7 item ${code('A')}`, '4', '4', 'NOS', '350', SUP],
    ],
    grn: [
      GRN_HEAD,
      [`${GP}0070`, '01/12/2026', SUP, code('A'), `P7 item ${code('A')}`, 'NOS', '4', '350', `${PP}00060`],
    ],
  };
  const run = runner(tabs);

  beforeAll(async () => {
    testIndentId = await erpIndent(`${IP}0050`, 'CANCELLED', MARK, [code('A'), code('T')]);
    rejectedId = await erpIndent(`${IP}0051`, 'REJECTED', 'Test', [code('Y')]);
    sameId = await erpIndent(`${IP}0052`, 'REJECTED', 'Not needed', [code('W')]);
    liveId = await erpIndent(`${IP}0053`, 'APPROVED', null, [code('V')]);
    testPoId = await poHeader(`${PP}00060`, true, 'CANCELLED', MARK);
    await poLine(testPoId, 1, code('T'), 400, 1);
    testGrnId = Number((await query<{ id: string }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, created_by, cancel_reason, cancelled_at)
       VALUES ($1, CURRENT_DATE, $2, 'CANCELLED', $3, $4, now()) RETURNING id`, [`${GP}0070`, supplierId, adminId, MARK]))[0]!.id);
    const gl = Number((await query<{ id: string }>(
      `INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty) VALUES ($1, 1, $2, $3, 'x', 200) RETURNING id`,
      [testGrnId, await item(code('T')), code('T')]))[0]!.id);
    for (const [t, i, o] of [['GRN_INWARD', 200, 0], ['GRN_REVERSAL', 0, 200]] as const) {
      await query(`INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, inward_qty, outward_qty, balance_qty, txn_date)
                   VALUES ($1, $2, 'GRN', $3, $4, $5, $6, $7, 0, CURRENT_DATE)`, [await item(code('T')), t, testGrnId, `${GP}0070`, gl, i, o]);
    }
  });

  it('renames only the terminal test / different documents, imports the sheet documents and links them', async () => {
    const res = await run();
    expect(res.status).not.toBe('FAILED');
    const no = async (table: string, col: string, id: number) =>
      (await query<{ no: string }>(`SELECT ${col} AS no FROM ${table} WHERE id = $1`, [id]))[0]!.no;
    expect(await no('purchase_indent_headers', 'indent_no', testIndentId)).toBe(`${IP}0050-VOID-${testIndentId}`);
    expect(await no('purchase_indent_headers', 'indent_no', rejectedId)).toBe(`${IP}0051-VOID-${rejectedId}`);
    expect(await no('purchase_indent_headers', 'indent_no', sameId)).toBe(`${IP}0052`);
    expect(await no('purchase_indent_headers', 'indent_no', liveId)).toBe(`${IP}0053`);
    expect(await no('purchase_order_headers', 'po_no', testPoId)).toBe(`${PP}00060-VOID-${testPoId}`);
    expect(await no('grn_headers', 'grn_no', testGrnId)).toBe(`${GP}0070-VOID-${testGrnId}`);
    // The test GRN's stock-ledger rows follow its number (they stay where they are, net 0).
    const ledger = await query<{ reference_no: string }>(`SELECT DISTINCT reference_no FROM stock_ledger WHERE reference_type = 'GRN' AND reference_id = $1`, [testGrnId]);
    expect(ledger).toEqual([{ reference_no: `${GP}0070-VOID-${testGrnId}` }]);
    // Each release is audited with the old and the new number.
    const audits = await query<{ entity: string; entity_label: string; message: string }>(
      `SELECT entity, entity_label, message FROM audit_logs WHERE entity_label LIKE '%-VOID-%' AND (entity_label LIKE $1 OR entity_label LIKE $2 OR entity_label LIKE $3) ORDER BY id`,
      [`${IP}%`, `${PP}%`, `${GP}%`]);
    expect(audits.map((a) => a.entity)).toEqual(['purchase_indent', 'purchase_indent', 'purchase_order', 'grn']);
    expect(audits[0]!.message).toContain(`${IP}0050`);
    // The sheet documents now exist under their numbers and the chain is linked.
    expect(await balance(`${IP}0050`)).toEqual([{ item_code: code('A'), ordered_qty: '4.0000', pending_po_qty: '0.0000', order_status: expect.any(String) }]);
    const recv = await query<{ received_qty: string }>(
      `SELECT b.received_qty::text AS received_qty FROM v_po_line_balance b WHERE b.po_no = $1`, [`${PP}00060`]);
    expect(recv).toEqual([{ received_qty: '4.0000' }]);
    expect((await query(`SELECT 1 FROM purchase_indent_headers WHERE indent_no = $1 AND created_by IS NULL`, [`${IP}0051`])).length).toBe(1);
    // The refused rows keep their reason.
    const issues = await openIssues(`${IP}005%`);
    expect(issues.map((i) => [i.error_code, i.business_key])).toEqual([
      ['INDENT_NUMBER_ISSUED_BY_ERP', `${IP}0052 / ${code('W')}`],
      ['INDENT_NUMBER_ISSUED_BY_ERP', `${IP}0053 / ${code('Q')}`],
    ]);
  });

  it('a second run releases nothing, changes nothing and opens no new issue', async () => {
    const before = await query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM google_sync_errors WHERE business_key LIKE $1`, [`%${T}R%`]);
    const res = await run();
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    const after = await query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM google_sync_errors WHERE business_key LIKE $1`, [`%${T}R%`]);
    expect(after[0]!.n).toBe(before[0]!.n);
    expect((await query(`SELECT 1 FROM purchase_indent_headers WHERE indent_no LIKE $1`, [`${IP}%-VOID-%-VOID-%`])).length).toBe(0);
  });
});

describe('2. a sheet GRN line imported before its PO is linked once the PO exists', () => {
  const SUP = `P7 supplier ${T}`;
  const po = [
    PO_HEAD,
    ['', '01/11/2026', `${PP}00080`, code('G'), `P7 item ${code('G')}`, '', '10', 'NOS', '5', SUP],
  ];
  const grn = [
    GRN_HEAD,
    [`${GP}0080`, '05/11/2026', SUP, code('G'), `P7 item ${code('G')}`, 'NOS', '6', '5', `${PP}00080`],
  ];
  let erpGrnLine = 0;

  it('links the line, recomputes the PO status and leaves ERP GRNs and the stock ledger alone', async () => {
    // The store sheet's GRN arrives first: its PO is not in the ERP yet.
    await runner({ grn })(['GRN']);
    const line = async () => (await query<{ id: string; po_line_id: string | null }>(
      `SELECT gl.id, gl.po_line_id FROM grn_lines gl JOIN grn_headers g ON g.id = gl.grn_id WHERE g.grn_no = $1`, [`${GP}0080`]))[0]!;
    expect((await line()).po_line_id).toBeNull();
    // An ERP GRN line naming nothing stays unlinked whatever happens.
    const erpGrn = Number((await query<{ id: string }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, created_by) VALUES ($1, CURRENT_DATE, $2, 'POSTED', $3) RETURNING id`,
      [`${GP}0081`, supplierId, adminId]))[0]!.id);
    erpGrnLine = Number((await query<{ id: string }>(
      `INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty) VALUES ($1, 1, $2, $3, 'x', 6) RETURNING id`,
      [erpGrn, await item(code('G')), code('G')]))[0]!.id);
    const ledgerBefore = await query(`SELECT id, po_line_id, reference_no FROM stock_ledger WHERE grn_line_id = $1`, [(await line()).id]);

    const run = runner({ po, grn });
    const res = await run(['Purchase Order', 'GRN']);
    const grnTab = res.sheets.find((s) => s.sheet === 'GRN')!;
    expect(grnTab.grnLinesRelinked).toBe(1);
    const linked = await line();
    expect(linked.po_line_id).not.toBeNull();
    const st = await query<{ status: string; received: string }>(
      `SELECT h.status, b.received_qty::text AS received FROM purchase_order_headers h JOIN v_po_line_balance b ON b.po_id = h.id WHERE h.po_no = $1`, [`${PP}00080`]);
    expect(st).toEqual([{ status: 'PARTIALLY_RECEIVED', received: '6.0000' }]);
    expect((await query<{ po_line_id: string | null }>(`SELECT po_line_id FROM grn_lines WHERE id = $1`, [erpGrnLine]))[0]!.po_line_id).toBeNull();
    expect(await query(`SELECT id, po_line_id, reference_no FROM stock_ledger WHERE grn_line_id = $1`, [linked.id])).toEqual(ledgerBefore);

    // A second run changes nothing.
    const again = await run(['Purchase Order', 'GRN']);
    expect(totals(again)).toEqual({ inserted: 0, updated: 0 });
  });

  it('prefers the PO line whose open quantity covers the receipt', async () => {
    const poId = await poHeader(`${PP}00082`, false);
    const full = await poLine(poId, 1, code('H'), 5, 2);
    const open = await poLine(poId, 2, code('H'), 20, 2);
    // Line 1 is already fully received by another sheet GRN.
    const g1 = Number((await query<{ id: string }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status) VALUES ($1, CURRENT_DATE, $2, 'POSTED') RETURNING id`, [`${GP}0082`, supplierId]))[0]!.id);
    await query(`INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty, po_line_id) VALUES ($1, 1, $2, $3, 'x', 5, $4)`,
      [g1, await item(code('H')), code('H'), full]);
    const g2 = Number((await query<{ id: string }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status) VALUES ($1, CURRENT_DATE, $2, 'POSTED') RETURNING id`, [`${GP}0083`, supplierId]))[0]!.id);
    const l2 = Number((await query<{ id: string }>(
      `INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty) VALUES ($1, 1, $2, $3, 'x', 8) RETURNING id`,
      [g2, await item(code('H')), code('H')]))[0]!.id);
    const grn2 = [
      GRN_HEAD,
      [`${GP}0082`, '05/11/2026', SUP, code('H'), `P7 item ${code('H')}`, 'NOS', '5', '2', `${PP}00082`],
      [`${GP}0083`, '06/11/2026', SUP, code('H'), `P7 item ${code('H')}`, 'NOS', '8', '2', `${PP}00082`],
    ];
    await runner({ grn: grn2 })(['GRN']);
    expect(Number((await query<{ po_line_id: string }>(`SELECT po_line_id FROM grn_lines WHERE id = $1`, [l2]))[0]!.po_line_id)).toBe(open);
  });
});

describe('3. one PO + item on several rows (one per indent line) is one PO line', () => {
  const SUP = `P7 supplier ${T}`;
  const indent = [
    INDENT_HEAD,
    [`${IP}0090`, '01/10/2026', 'Stores', code('M'), `P7 item ${code('M')}`, '50', 'KG', 'Stores'],
    [`${IP}0091`, '02/10/2026', 'Stores', code('M'), `P7 item ${code('M')}`, '60', 'KG', 'Stores'],
    [`${IP}0092`, '03/10/2026', 'Stores', code('N'), `P7 item ${code('N')}`, '90', 'LTR', 'Stores'],
    [`${IP}0093`, '04/10/2026', 'Stores', code('N'), `P7 item ${code('N')}`, '120', 'LTR', 'Stores'],
    [`${IP}0094`, '05/10/2026', 'Stores', code('K'), `P7 item ${code('K')}`, '50', 'NOS', 'Stores'],
    [`${IP}0095`, '06/10/2026', 'Stores', code('K'), `P7 item ${code('K')}`, '60', 'NOS', 'Stores'],
    [`${IP}0096`, '07/10/2026', 'Stores', code('B'), `P7 item ${code('B')}`, '10', 'NOS', 'Stores'],
    [`${IP}0097`, '08/10/2026', 'Stores', code('C'), `P7 item ${code('C')}`, '1', 'NOS', 'Stores'],
  ];
  const po = [
    PO_HEAD,
    // New to the ERP: one line of 110 @ 540, two sources.
    [`${IP}0090`, '10/10/2026', `${PP}00090`, code('M'), `P7 item ${code('M')}`, '50', '50', 'KG', '540', SUP],
    [`${IP}0091`, '10/10/2026', `${PP}00090`, code('M'), `P7 item ${code('M')}`, '60', '60', 'KG', '', SUP],
    // Held as ONE line of 90 (the second row arrived later): the line grows to 210, same id.
    [`${IP}0092`, '10/10/2026', `${PP}00091`, code('N'), `P7 item ${code('N')}`, '90', '90', 'LTR', '68', SUP],
    [`${IP}0093`, '10/10/2026', `${PP}00091`, code('N'), `P7 item ${code('N')}`, '120', '120', 'LTR', '', SUP],
    // Held as one line per row (as the importer made them until p7): left as it is.
    [`${IP}0094`, '10/10/2026', `${PP}00092`, code('K'), `P7 item ${code('K')}`, '50', '50', 'NOS', '7', SUP],
    [`${IP}0095`, '10/10/2026', `${PP}00092`, code('K'), `P7 item ${code('K')}`, '60', '60', 'NOS', '', SUP],
    // One row with a blank rate for a stored line of 10 @ 25: nothing changes, no conflict.
    [`${IP}0096`, '10/10/2026', `${PP}00093`, code('B'), `P7 item ${code('B')}`, '10', '10', 'NOS', '', SUP],
    // Two rows for an indent line the ERP holds once (ZI/SS/0308 MDEDI0013): the held line is not raised.
    [`${IP}0097`, '10/10/2026', `${PP}00094`, code('C'), `P7 item ${code('C')}`, '1', '1', 'NOS', '500', SUP],
    [`${IP}0097`, '10/10/2026', `${PP}00094`, code('C'), `P7 item ${code('C')}`, '1', '1', 'NOS', '500', SUP],
  ];
  const run = runner({ indent, po });
  let heldLine = 0; let kLines: number[] = []; let bLine = 0; let cLine = 0;

  beforeAll(async () => {
    await runner({ indent })(['Purchase Indent']);
    const lineOf = async (indentNo: string) => Number((await query<{ id: string; indent_id: string }>(
      `SELECT l.id FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no = $1`, [indentNo]))[0]!.id);
    const src = async (poLineId: number, indentNo: string, q: number) => query(
      `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
       SELECT $1, l.id, l.indent_id, $3 FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no = $2`,
      [poLineId, indentNo, q]);
    const p91 = await poHeader(`${PP}00091`, false);
    heldLine = await poLine(p91, 1, code('N'), 90, 68);
    await src(heldLine, `${IP}0092`, 90);
    const p92 = await poHeader(`${PP}00092`, false);
    kLines = [await poLine(p92, 1, code('K'), 50, 7), await poLine(p92, 2, code('K'), 60, 0)];
    await src(kLines[0]!, `${IP}0094`, 50);
    await src(kLines[1]!, `${IP}0095`, 60);
    const p93 = await poHeader(`${PP}00093`, false);
    bLine = await poLine(p93, 1, code('B'), 10, 25);
    await src(bLine, `${IP}0096`, 10);
    const p94 = await poHeader(`${PP}00094`, false);
    cLine = await poLine(p94, 1, code('C'), 1, 500);
    await src(cLine, `${IP}0097`, 1);
    expect(await lineOf(`${IP}0096`)).toBeGreaterThan(0);
  });

  const lines = (poNo: string) => query<{ id: string; po_qty: string; rate: string; sources: string }>(
    `SELECT l.id::text AS id, l.po_qty::text AS po_qty, l.rate::text AS rate,
            (SELECT string_agg(ih.indent_no || ':' || s.consumed_qty::text, ',' ORDER BY ih.indent_no)
               FROM po_indent_sources s JOIN purchase_indent_headers ih ON ih.id = s.indent_id WHERE s.po_line_id = l.id) AS sources
       FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id WHERE h.po_no = $1 ORDER BY l.line_no`, [poNo]);

  it('converges to one line per PO + item with a source per indent line, keeping line ids', async () => {
    const res = await run(['Purchase Indent', 'Purchase Order']);
    expect(res.status).not.toBe('FAILED');
    expect(await lines(`${PP}00090`)).toEqual([
      { id: expect.any(String), po_qty: '110.0000', rate: '540.0000', sources: `${IP}0090:50.0000,${IP}0091:60.0000` },
    ]);
    expect(await lines(`${PP}00091`)).toEqual([
      { id: String(heldLine), po_qty: '210.0000', rate: '68.0000', sources: `${IP}0092:90.0000,${IP}0093:120.0000` },
    ]);
    const k = await lines(`${PP}00092`);
    expect(k.map((l) => [l.id, l.po_qty, l.sources])).toEqual([
      [String(kLines[0]), '50.0000', `${IP}0094:50.0000`],
      [String(kLines[1]), '60.0000', `${IP}0095:60.0000`],
    ]);
    expect(await lines(`${PP}00093`)).toEqual([{ id: String(bLine), po_qty: '10.0000', rate: '25.0000', sources: `${IP}0096:10.0000` }]);
    expect(await lines(`${PP}00094`)).toEqual([{ id: String(cLine), po_qty: '1.0000', rate: '500.0000', sources: `${IP}0097:1.0000` }]);
    for (const n of ['0090', '0091', '0092', '0093']) {
      const b = await balance(`${IP}${n}`);
      expect(Number(b[0]!.pending_po_qty)).toBe(0);
    }
    // Only the group listing one indent line twice is reported (kept, never silently skipped).
    const mismatch = await query<{ business_key: string }>(`SELECT business_key FROM google_sync_errors WHERE resolved_at IS NULL AND error_code = 'VALUE_MISMATCH' AND business_key LIKE $1`, [`${PP}%`]);
    expect(mismatch.map((m) => m.business_key)).toEqual([`${PP}00094 / ${code('C')}`]);
  });

  it('a second run is a no-op', async () => {
    const before = await lines(`${PP}00091`);
    const res = await run(['Purchase Indent', 'Purchase Order']);
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    expect(await lines(`${PP}00091`)).toEqual(before);
    const n = await query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id WHERE h.po_no LIKE $1`, [`${PP}0009%`]);
    expect(n[0]!.n).toBe('6');
  });

  // Review 3-Dec: a sheet correction of a multi-row group must reach the ERP (it did before p7).
  const edit = (grid: string[][], changes: Array<[number, number, string]>) => {
    const g = grid.map((r) => [...r]);
    for (const [r, c, v] of changes) g[r]![c] = v;
    return g;
  };
  const issueCount = async () => Number((await query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM google_sync_errors WHERE resolved_at IS NULL AND business_key LIKE $1`, [`${PP}%`]))[0]!.n);

  it('a merged line takes quantity corrections, redistributions and a rate change, keeping its id', async () => {
    const [m] = await lines(`${PP}00090`);
    // Row 1 (indent 0090) 50 -> 70: the line becomes 130, its source 70.
    let res = await runner({ indent, po: edit(po, [[1, 6, '70']]) })(['Purchase Order']);
    expect(res.sheets[0]!.conflicts).toBe(1); // the duplicate-row group only
    expect(await lines(`${PP}00090`)).toEqual([
      { id: m!.id, po_qty: '130.0000', rate: '540.0000', sources: `${IP}0090:70.0000,${IP}0091:60.0000` },
    ]);
    // Same total, redistributed (70/60 -> 40/90): sources follow, the line stays 130.
    res = await runner({ indent, po: edit(po, [[1, 6, '40'], [2, 6, '90']]) })(['Purchase Order']);
    expect(await lines(`${PP}00090`)).toEqual([
      { id: m!.id, po_qty: '130.0000', rate: '540.0000', sources: `${IP}0090:40.0000,${IP}0091:90.0000` },
    ]);
    // Rate 540 -> 600 on the row that states it (the other row's rate is blank): applied, no conflict.
    const changed = edit(po, [[1, 6, '40'], [2, 6, '90'], [1, 8, '600']]);
    res = await runner({ indent, po: changed })(['Purchase Order']);
    expect(await lines(`${PP}00090`)).toEqual([
      { id: m!.id, po_qty: '130.0000', rate: '600.0000', sources: `${IP}0090:40.0000,${IP}0091:90.0000` },
    ]);
    expect(Number((await balance(`${IP}0091`))[0]!.ordered_qty)).toBe(90);
    const before = await issueCount();
    res = await runner({ indent, po: changed })(['Purchase Order']);
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    expect(await issueCount()).toBe(before);
  });

  it('one line per row takes a quantity and a rate change row by row, as before p7', async () => {
    // K rows: 50 @ 7 and 60 @ blank (stored 50 @ 7, 60 @ 7). Row 2 60 -> 55, then both rates 7 -> 8.
    await runner({ indent, po: edit(po, [[6, 6, '55']]) })(['Purchase Order']);
    let k = await lines(`${PP}00092`);
    expect(k.map((l) => [l.id, l.po_qty, l.rate, l.sources])).toEqual([
      [String(kLines[0]), '50.0000', '7.0000', `${IP}0094:50.0000`],
      [String(kLines[1]), '55.0000', '7.0000', `${IP}0095:55.0000`],
    ]);
    const changed = edit(po, [[6, 6, '55'], [5, 8, '8'], [6, 8, '8']]);
    await runner({ indent, po: changed })(['Purchase Order']);
    k = await lines(`${PP}00092`);
    expect(k.map((l) => [l.id, l.po_qty, l.rate])).toEqual([
      [String(kLines[0]), '50.0000', '8.0000'],
      [String(kLines[1]), '55.0000', '8.0000'],
    ]);
    const before = await issueCount();
    const res = await runner({ indent, po: changed })(['Purchase Order']);
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    expect(await issueCount()).toBe(before);
  });

  it('a closed merged line keeps its values and the change is reported, once', async () => {
    await query('UPDATE purchase_order_lines SET is_closed = TRUE WHERE id = $1', [heldLine]);
    // The grid as the previous test left it (its K edits; M back as in the original grid); indent 0093's row 120 -> 100.
    const changed = edit(po, [[6, 6, '55'], [5, 8, '8'], [6, 8, '8'], [4, 6, '100']]);
    const res = await runner({ indent, po: changed })(['Purchase Order']);
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    expect(await lines(`${PP}00091`)).toEqual([
      { id: String(heldLine), po_qty: '210.0000', rate: '68.0000', sources: `${IP}0092:90.0000,${IP}0093:120.0000` },
    ]);
    expect((await openIssues(`${PP}00091 /%`)).filter((i) => i.error_code === 'VALUE_MISMATCH').length).toBe(1);
    await runner({ indent, po: changed })(['Purchase Order']);
    expect((await openIssues(`${PP}00091 /%`)).filter((i) => i.error_code === 'VALUE_MISMATCH').length).toBe(1);
    await query('UPDATE purchase_order_lines SET is_closed = FALSE WHERE id = $1', [heldLine]);
  });
});

describe('4. release limits and order (review 3-Dec)', () => {
  const SUP = `P7 supplier ${T}`;
  it('a PO number is not released for a row that names a live ERP indent (the row would not import)', async () => {
    await erpIndent(`${IP}0098`, 'APPROVED', null, [code('X')]);
    const testPo = await poHeader(`${PP}00098`, true, 'CANCELLED', MARK);
    await poLine(testPo, 1, code('T'), 1, 1);
    const po = [PO_HEAD, [`${IP}0098`, '29/11/2026', `${PP}00098`, code('X'), `P7 item ${code('X')}`, '5', '5', 'NOS', '10', SUP]];
    const res = await runner({ po })(['Purchase Order']);
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    const h = await query<{ po_no: string }>('SELECT po_no FROM purchase_order_headers WHERE id = $1', [testPo]);
    expect(h[0]!.po_no).toBe(`${PP}00098`);
    expect((await openIssues(`${PP}00098 /%`)).map((i) => i.error_code)).toContain('PO_NUMBER_ISSUED_BY_ERP');
  });

  it('releases at most 60 numbers per run, reports the limit once, and the next run releases the rest', async () => {
    const LP = `ZI/${T}L/`;
    const nos = Array.from({ length: 62 }, (_, i) => `${LP}${String(i + 1).padStart(4, '0')}`);
    for (const n of nos) await erpIndent(n, 'CANCELLED', MARK, [code('L')]);
    const indent = [INDENT_HEAD, ...nos.map((n) => [n, '28/11/2026', 'Stores', code('L'), `P7 item ${code('L')}`, '3', 'NOS', 'Stores'])];
    const voided = async () => Number((await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM purchase_indent_headers WHERE indent_no LIKE $1 AND indent_no LIKE '%-VOID-%'`, [`${LP}%`]))[0]!.n);
    let res = await runner({ indent })(['Purchase Indent']);
    expect(await voided()).toBe(60);
    const limit = await query(`SELECT 1 FROM google_sync_errors WHERE resolved_at IS NULL AND error_code = 'ERP_NUMBER_RELEASE_LIMIT'`);
    expect(limit.length).toBe(1);
    expect((await openIssues(`${LP}%`)).filter((i) => i.error_code === 'INDENT_NUMBER_ISSUED_BY_ERP').length).toBe(2);
    res = await runner({ indent })(['Purchase Indent']);
    expect(res.status).not.toBe('FAILED');
    expect(await voided()).toBe(62);
    const imported = await query(`SELECT 1 FROM purchase_indent_headers WHERE indent_no LIKE $1 AND indent_no NOT LIKE '%-VOID-%' AND created_by IS NULL`, [`${LP}%`]);
    expect(imported.length).toBe(62);
  });
});
