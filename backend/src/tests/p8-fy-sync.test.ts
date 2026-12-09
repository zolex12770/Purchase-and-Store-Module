/**
 * p8 (owner directive 3-Dec-2026, P0): the business-sheet sync identifies Indent / PO / GRN
 * documents by (financial year, number), never by number alone (registers restart every
 * 1 April; migration 120). Design: fy-design.md 3.1-3.5, Appendix B 6-8.
 *
 *  - Z/RM/00275 (FY 2025-26 RACHNA 150 + FY 2026-27 NEW INDIA EXTRUSIONS 5000) on an ERP without
 *    either becomes two POs with their own suppliers; a second run is a no-op.
 *  - FY of a row = its date; blank / unparseable dates; the 1-15 April straddle; header date =
 *    earliest row; DOCUMENT_DATE_CROSSES_FY; FY_SPLIT_REQUIRED (the safety net: an ERP header of
 *    another FY already holds the bucket's lines) and a no-op once the split has run.
 *  - ERP-issued numbers, number release (-VOID-) and tombstones count within their FY only.
 *  - Rule R1 (PO -> indent of which FY) and rule R2 (GRN -> PO by the GRN tab's 'P.o Date').
 *
 * The integration files share one database: apart from the Z/RM/00275 fixture (whose numbers the
 * directive names) every series here is unique to the run.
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
const IP = `ZI/${T}F/`;
const PP = `Z/${T}F/`;
const GP = `ZG/${T}F/`;
const code = (s: string) => `P8${T}-${s}`;

const INDENT_HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Department'];
const PO_HEAD = ['Indent No.', 'Date', 'PO No', 'Item Code', 'Item Description', 'Indent Qty ', 'PO Qty', 'UOM', 'Rate/pc', 'Supplier Name'];
const GRN_HEAD = ['GRN No', 'GRN Date', 'Supplier Name', 'Item Code', 'Item Name', 'Unit ', 'Recieved Qty', 'Rate ', 'Po No', 'P.o Date'];

const ind = (no: string, date: string, c: string, qty: number) => [no, date, 'Stores', c, `P8 item ${c}`, String(qty), 'NOS', 'Stores'];
const po = (indentNo: string, date: string, no: string, c: string, qty: number, sup: string, rate = 10) =>
  [indentNo, date, no, c, `P8 item ${c}`, indentNo ? String(qty) : '', String(qty), 'NOS', String(rate), sup];
const grn = (no: string, date: string, c: string, qty: number, poNo: string, poDate: string, sup = `P8 supplier ${T}`) =>
  [no, date, sup, c, `P8 item ${c}`, 'NOS', String(qty), '10', poNo, poDate];

const ALL = ['Purchase Indent', 'Purchase Order', 'GRN'];
function runner(tabs: { indent?: string[][]; po?: string[][]; grn?: string[][] }) {
  const reader = async (sheet: string) => (sheet === 'Purchase Indent' ? tabs.indent ?? [INDENT_HEAD]
    : sheet === 'Purchase Order' ? tabs.po ?? [PO_HEAD] : sheet === 'GRN' ? tabs.grn ?? [GRN_HEAD] : []);
  return (sheets = ALL) => engine.runSync({ trigger: 'MANUAL', sheets, reader });
}
const totals = (r: Awaited<ReturnType<typeof engine.runSync>>) =>
  r.sheets.reduce((a, s) => ({ inserted: a.inserted + s.inserted, updated: a.updated + s.updated }), { inserted: 0, updated: 0 });
const openIssues = (like: string) => query<{ error_code: string; business_key: string; severity: string; error_message: string; row_number: number | null }>(
  `SELECT error_code, business_key, severity, error_message, row_number FROM google_sync_errors
    WHERE resolved_at IS NULL AND business_key LIKE $1 AND error_code <> 'PO_TYPE_UNCLASSIFIED' ORDER BY business_key, error_code, row_number`, [like]);
const headers = (table: 'purchase_indent_headers' | 'purchase_order_headers' | 'grn_headers', col: string, no: string) =>
  query<{ id: string; fy: string; date: string; created_by: string | null }>(
    `SELECT id::text, financial_year AS fy, to_char(${col.replace('_no', '_date')}, 'YYYY-MM-DD') AS date, created_by::text
       FROM ${table} WHERE ${col} = $1 ORDER BY financial_year`, [no]);

async function sheetPoHeader(no: string, date: string, items: Array<[string, number]>, erp = false, status = 'OPEN', reason: string | null = null): Promise<number> {
  const id = Number((await query<{ id: string }>(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, created_by, close_reason)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [no, date, supplierId, status, erp ? adminId : null, reason]))[0]!.id);
  let n = 1;
  for (const [c, q] of items) {
    const it = await item(c);
    await query(`INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate)
                 VALUES ($1, $2, $3, $4, $5, $6, 10)`, [id, n++, it, c, `P8 item ${c}`, q]);
  }
  return id;
}
async function erpIndentHeader(no: string, date: string, items: string[], status = 'APPROVED', reason: string | null = null, erp = true): Promise<number> {
  const id = Number((await query<{ id: string }>(
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by, close_reason)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`, [no, date, status, erp ? adminId : null, reason]))[0]!.id);
  let n = 1;
  for (const c of items) {
    await query(`INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty)
                 VALUES ($1, $2, $3, $4, $5, 5)`, [id, n++, await item(c), c, `P8 item ${c}`]);
  }
  return id;
}
const itemIds = new Map<string, number>();
async function item(c: string): Promise<number> {
  const got = itemIds.get(c);
  if (got) return got;
  const found = await query<{ id: string }>('SELECT id FROM items WHERE upper(item_code) = upper($1)', [c]);
  const id = Number(found[0]?.id ?? (await query<{ id: string }>(
    'INSERT INTO items (item_code, item_description, is_active, live_stock_qty) VALUES ($1, $2, TRUE, 0) RETURNING id', [c, `P8 item ${c}`]))[0]!.id);
  itemIds.set(c, id);
  return id;
}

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
    'INSERT INTO suppliers (supplier_code, supplier_name) VALUES ($1, $2) RETURNING id', [`SUP-P8-${T}`, `P8 supplier ${T}`]))[0]!.id);
});

afterAll(async () => { await closeDb?.(); });

describe('Z/RM/00275: one number, two financial years -> two POs (fresh ERP)', () => {
  const tabs = {
    po: [
      PO_HEAD,
      ['', '25-Feb-2026', 'Z/RM/00275', 'CCETP31095', 'CU ETP 31 X 0.95', '', '150', 'KG', '780', 'RACHNA METAL'],
      ['', '13-Nov-2026', 'Z/RM/00275', 'RMCUETP38X46', 'CU ETP 38 X 4.6', '', '5000', 'KG', '812', 'NEW INDIA EXTRUSIONS'],
    ],
  };
  const run = runner(tabs);

  it('creates one PO per FY, each with its own supplier, date and line', async () => {
    expect(await headers('purchase_order_headers', 'po_no', 'Z/RM/00275')).toEqual([]);
    const res = await run(['Purchase Order']);
    expect(res.status).not.toBe('FAILED');
    const pos = await query<{ fy: string; po_date: string; supplier: string; lines: string; qty: string; item_code: string }>(
      `SELECT h.financial_year AS fy, to_char(h.po_date, 'YYYY-MM-DD') AS po_date, s.supplier_name AS supplier,
              COUNT(l.id)::text AS lines, SUM(l.po_qty)::text AS qty, MIN(l.item_code) AS item_code
         FROM purchase_order_headers h JOIN suppliers s ON s.id = h.supplier_id JOIN purchase_order_lines l ON l.po_id = h.id
        WHERE h.po_no = 'Z/RM/00275' GROUP BY h.id, s.supplier_name ORDER BY h.financial_year`);
    expect(pos).toEqual([
      { fy: '2025-26', po_date: '2026-02-25', supplier: 'RACHNA METAL', lines: '1', qty: '150.0000', item_code: 'CCETP31095' },
      { fy: '2026-27', po_date: '2026-11-13', supplier: 'NEW INDIA EXTRUSIONS', lines: '1', qty: '5000.0000', item_code: 'RMCUETP38X46' },
    ]);
    // Neither is a conflict: the two years' documents simply share a number.
    expect((await openIssues('Z/RM/00275%')).filter((i) => i.severity !== 'WARNING')).toEqual([]);
  });

  it('a second run is a no-op', async () => {
    const res = await run(['Purchase Order']);
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    expect((await query(`SELECT 1 FROM purchase_order_headers WHERE po_no = 'Z/RM/00275'`)).length).toBe(2);
    expect((await query(`SELECT 1 FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id WHERE h.po_no = 'Z/RM/00275'`)).length).toBe(2);
  });
});

describe('row FY: dates, blank dates, straddle, header date', () => {
  const N = `${IP}0168`;
  const B1 = `${IP}0301`; const B2 = `${IP}0302`; const B3 = `${IP}0303`; const S = `${IP}0304`;
  const tabs = {
    indent: [
      INDENT_HEAD,
      ind(N, '27-Nov-2025', code('A'), 10),
      ind(N, '14-Sep-26', code('B'), 20), // two-digit year
      // Blank date, the number's other rows agree on FY 2025-26: joins that document.
      ind(B1, '10-Jan-2026', code('A'), 1),
      ind(B1, '', code('B'), 2),
      // Blank date only, the ERP holds exactly one B2 (FY 2025-26): that FY.
      ind(B2, '', code('Z'), 5),
      // Blank date only, nothing to tell: FY_UNKNOWN, nothing created.
      ind(B3, 'not a date', code('D'), 4),
      // Straddle: 25-Mar-2026 and 05-Apr-2026 are ONE FY 2025-26 document; its header is dated the earliest row.
      ind(S, '05-Apr-2026', code('E'), 5),
      ind(S, '25-Mar-2026', code('F'), 6),
    ],
  };
  const run = runner(tabs);
  beforeAll(async () => { await erpIndentHeader(B2, '2026-02-01', [code('Z')], 'APPROVED', null, false); });

  it('puts every row in its FY and dates each new header by its earliest row', async () => {
    await run(['Purchase Indent']);
    expect((await headers('purchase_indent_headers', 'indent_no', N)).map((h) => [h.fy, h.date])).toEqual([['2025-26', '2025-11-27'], ['2026-27', '2026-09-14']]);
    expect((await headers('purchase_indent_headers', 'indent_no', B1)).map((h) => [h.fy, h.date])).toEqual([['2025-26', '2026-01-10']]);
    const b1Lines = await query(`SELECT 1 FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no = $1`, [B1]);
    expect(b1Lines.length).toBe(2);
    // B2: the row went onto the ERP's only B2 (FY 2025-26).
    expect((await headers('purchase_indent_headers', 'indent_no', B2)).map((h) => h.fy)).toEqual(['2025-26']);
    expect((await query(`SELECT 1 FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no = $1`, [B2])).length).toBe(1);
    expect(await openIssues(`${B2}%`)).toEqual([]);
    expect(await headers('purchase_indent_headers', 'indent_no', B3)).toEqual([]);
    expect((await openIssues(`${B3}%`)).map((i) => [i.error_code, i.severity])).toEqual([['FY_UNKNOWN', 'ERROR']]);
    expect((await headers('purchase_indent_headers', 'indent_no', S)).map((h) => [h.fy, h.date])).toEqual([['2025-26', '2026-03-25']]);
    expect((await openIssues(`${S}%`)).map((i) => [i.error_code, i.business_key])).toEqual([['DOC_ROWS_STRADDLE_FY', `${S} / ${code('E')} [FY 2025-26]`]]);
  });

  it('a second run is a no-op', async () => {
    const res = await run(['Purchase Indent']);
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    expect((await headers('purchase_indent_headers', 'indent_no', N)).length).toBe(2);
  });
});

describe('a sheet document of an FY the ERP does not hold, while another FY header holds its lines', () => {
  const X = `${PP}00401`; // date edited across 1 April
  const M = `${PP}00402`; // merged before p8 (the safety net), then split
  const tabs = {
    po: [
      PO_HEAD,
      po('', '10-Apr-2026', X, code('X'), 10, `P8 supplier ${T}`),
      po('', '25-Feb-2026', M, code('M1'), 150, `P8 supplier ${T}`),
      po('', '13-Nov-2026', M, code('M2'), 5000, `P8 supplier ${T}`),
    ],
  };
  const run = runner(tabs);
  let xId = 0; let mId = 0;
  beforeAll(async () => {
    xId = await sheetPoHeader(X, '2026-03-20', [[code('X'), 10]]);
    mId = await sheetPoHeader(M, '2026-02-25', [[code('M1'), 150], [code('M2'), 5000]]);
  });

  it('DOCUMENT_DATE_CROSSES_FY / FY_SPLIT_REQUIRED: nothing is created, the ERP document is unchanged', async () => {
    await run(['Purchase Order']);
    expect((await headers('purchase_order_headers', 'po_no', X)).map((h) => [h.id, h.fy, h.date])).toEqual([[String(xId), '2025-26', '2026-03-20']]);
    const xi = await openIssues(`${X}%`);
    expect(xi.map((i) => [i.error_code, i.severity])).toEqual([['DOCUMENT_DATE_CROSSES_FY', 'CONFLICT']]);
    expect(xi[0]!.error_message).toContain('FY 2026-27');
    expect(xi[0]!.error_message).toContain('FY 2025-26');

    expect((await headers('purchase_order_headers', 'po_no', M)).map((h) => h.id)).toEqual([String(mId)]);
    expect((await query(`SELECT 1 FROM purchase_order_lines WHERE po_id = $1`, [mId])).length).toBe(2);
    const m2Line = (await query<{ id: string }>(`SELECT id::text FROM purchase_order_lines WHERE po_id = $1 AND item_code = $2`, [mId, code('M2')]))[0]!.id;
    const mi = await openIssues(`${M}%`);
    expect(mi.map((i) => [i.error_code, i.business_key])).toEqual([['FY_SPLIT_REQUIRED', `${M} / ${code('M2')}`]]);
    expect(mi[0]!.error_message).toContain('FY 2026-27');
    expect(mi[0]!.error_message).toContain('FY 2025-26');
    expect(mi[0]!.error_message).toContain(m2Line);
  });

  it('once the split has moved the FY 2026-27 line to its own header, the sync is a no-op for it', async () => {
    const newId = Number((await query<{ id: string }>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status) VALUES ($1, '2026-11-13', $2, 'OPEN') RETURNING id`, [M, supplierId]))[0]!.id);
    await query(`UPDATE purchase_order_lines SET po_id = $1, line_no = 1 WHERE po_id = $2 AND item_code = $3`, [newId, mId, code('M2')]);
    const res = await run(['Purchase Order']);
    expect(res.sheets[0]!.inserted).toBe(0);
    expect(res.sheets[0]!.updated).toBe(0);
    expect((await headers('purchase_order_headers', 'po_no', M)).map((h) => h.fy)).toEqual(['2025-26', '2026-27']);
    expect((await openIssues(`${M}%`)).map((i) => i.error_code)).toEqual([]);
  });
});

describe('ERP-issued numbers, release and tombstones count within their FY', () => {
  const E = `${IP}0242`;
  const V = `${IP}0250`;
  const D = `${PP}00500`;
  const MARK = 'Reversal of unauthorised automated E2E test document (script run as 10221, test)';
  let erpE = 0; let erpV = 0;
  const tabs = {
    indent: [
      INDENT_HEAD,
      ind(E, '27-Feb-2026', code('E1'), 7), // FY 2025-26: the ERP's FY 2026-27 E does not refuse it
      ind(E, '02-Dec-2026', code('E2'), 8), // FY 2026-27: refused (the ERP issued E in this FY)
      ind(V, '20-Mar-2026', code('V1'), 1), // FY 2025-26: imported, the ERP's FY 2026-27 V is not released
    ],
    po: [
      PO_HEAD,
      po('', '15-Mar-2026', D, code('D1'), 4, `P8 supplier ${T}`), // tombstone of FY 2025-26: skipped
      po('', '15-Oct-2026', D, code('D1'), 4, `P8 supplier ${T}`), // FY 2026-27: imported
    ],
  };
  const run = runner(tabs);
  beforeAll(async () => {
    erpE = await erpIndentHeader(E, '2026-12-01', [code('E9')]);
    erpV = await erpIndentHeader(V, '2026-11-01', [code('V9')], 'CANCELLED', MARK);
    await query(`INSERT INTO deleted_document_tombstones (doc_type, doc_no, doc_no_norm, item_codes, was_sheet_owned, financial_year)
                 VALUES ('PO', $1, upper($1), $2::text[], TRUE, '2025-26')`, [D, [code('D1').toUpperCase()]]);
  });

  it('imports the other FY rows, refuses only the ERP FY, releases nothing across FYs, skips only the tombstoned FY', async () => {
    await run(['Purchase Indent', 'Purchase Order']);
    expect((await headers('purchase_indent_headers', 'indent_no', E)).map((h) => [h.fy, h.created_by === null ? 'sheet' : 'erp'])).toEqual([
      ['2025-26', 'sheet'], ['2026-27', 'erp'],
    ]);
    expect((await query(`SELECT 1 FROM purchase_indent_lines WHERE indent_id = $1`, [erpE])).length).toBe(1);
    const ei = await openIssues(`${E}%`);
    expect(ei.map((i) => [i.error_code, i.business_key])).toEqual([['INDENT_NUMBER_ISSUED_BY_ERP', `${E} / ${code('E2')}`]]);
    // V: the cancelled ERP test document of FY 2026-27 keeps its number; the FY 2025-26 sheet document is its own.
    expect((await query<{ indent_no: string }>(`SELECT indent_no FROM purchase_indent_headers WHERE id = $1`, [erpV]))[0]!.indent_no).toBe(V);
    expect((await headers('purchase_indent_headers', 'indent_no', V)).map((h) => h.fy)).toEqual(['2025-26', '2026-27']);
    // D: the FY 2025-26 PO was deleted (tombstone of FY 2025-26); the FY 2026-27 one imports.
    expect((await headers('purchase_order_headers', 'po_no', D)).map((h) => h.fy)).toEqual(['2026-27']);
    expect((await openIssues(`${D}%`)).map((i) => [i.error_code, i.business_key])).toEqual([['DELETED_IN_ERP', `${D} / ${code('D1')} [FY 2025-26]`]]);
  });

  it('a tombstone without FY (written before migration 120) matches every FY', async () => {
    const D2 = `${PP}00501`;
    await query(`INSERT INTO deleted_document_tombstones (doc_type, doc_no, doc_no_norm, item_codes, was_sheet_owned)
                 VALUES ('PO', $1, upper($1), $2::text[], TRUE)`, [D2, [code('D2').toUpperCase()]]);
    await runner({ po: [PO_HEAD, po('', '15-Mar-2026', D2, code('D2'), 4, `P8 supplier ${T}`), po('', '15-Oct-2026', D2, code('D2'), 4, `P8 supplier ${T}`)] })(['Purchase Order']);
    expect(await headers('purchase_order_headers', 'po_no', D2)).toEqual([]);
  });

  it('a release (-VOID-) happens within the FY of the sheet document', async () => {
    const R = `${IP}0251`;
    const held = await erpIndentHeader(R, '2026-11-02', [code('R9')], 'CANCELLED', MARK);
    await runner({ indent: [INDENT_HEAD, ind(R, '03-Nov-2026', code('R1'), 2)] })(['Purchase Indent']);
    expect((await query<{ indent_no: string; fy: string }>(`SELECT indent_no, financial_year AS fy FROM purchase_indent_headers WHERE id = $1`, [held]))[0])
      .toEqual({ indent_no: `${R}-VOID-${held}`, fy: '2026-27' });
    expect((await headers('purchase_indent_headers', 'indent_no', R)).map((h) => [h.fy, h.created_by])).toEqual([['2026-27', null]]);
  });
});

describe('rule R1: a PO row names the indent of which FY', () => {
  const DUAL = `${IP}0179`; const OLD = `${IP}0190`; const NEW = `${IP}0191`;
  const tabs = {
    indent: [
      INDENT_HEAD,
      ind(DUAL, '10-Jan-2026', code('R1'), 100),
      ind(DUAL, '05-Sep-2026', code('R1'), 200),
      ind(OLD, '12-Feb-2026', code('R2'), 30),
      ind(NEW, '01-Oct-2026', code('R3'), 40),
    ],
    po: [
      PO_HEAD,
      po(DUAL, '20-Jan-2026', `${PP}00187`, code('R1'), 100, `P8 supplier ${T}`), // -> FY 2025-26 indent
      po(DUAL, '10-Sep-2026', `${PP}00188`, code('R1'), 200, `P8 supplier ${T}`), // -> FY 2026-27 indent (own FY)
      po(OLD, '05-Jun-2026', `${PP}00189`, code('R2'), 30, `P8 supplier ${T}`), // FY 2026-27 PO on a FY 2025-26-only indent
      po(NEW, '15-Mar-2026', `${PP}00190`, code('R3'), 40, `P8 supplier ${T}`), // FY 2025-26 PO: never a later-FY indent
    ],
  };
  const run = runner(tabs);
  const linked = (poNo: string) => query<{ indent_fy: string; consumed: string }>(
    `SELECT ih.financial_year AS indent_fy, pis.consumed_qty::text AS consumed
       FROM po_indent_sources pis JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
       JOIN purchase_order_lines pol ON pol.id = pis.po_line_id JOIN purchase_order_headers poh ON poh.id = pol.po_id
      WHERE poh.po_no = $1`, [poNo]);

  it('links each PO to the indent of the FY the rule picks', async () => {
    await run(['Purchase Indent', 'Purchase Order']);
    expect(await linked(`${PP}00187`)).toEqual([{ indent_fy: '2025-26', consumed: '100.0000' }]);
    expect(await linked(`${PP}00188`)).toEqual([{ indent_fy: '2026-27', consumed: '200.0000' }]);
    expect(await linked(`${PP}00189`)).toEqual([{ indent_fy: '2025-26', consumed: '30.0000' }]);
    expect(await linked(`${PP}00190`)).toEqual([]);
    expect((await openIssues(`${PP}00190%`)).map((i) => i.error_code)).toEqual(['PO_INDENT_LINE_NOT_FOUND']);
    const bal = await query<{ fy: string; pending: string }>(
      `SELECT h.financial_year AS fy, v.pending_po_qty::text AS pending FROM v_indent_line_balance v JOIN purchase_indent_headers h ON h.id = v.indent_id
        WHERE v.indent_no = $1 ORDER BY h.financial_year`, [DUAL]);
    expect(bal).toEqual([{ fy: '2025-26', pending: '0.0000' }, { fy: '2026-27', pending: '0.0000' }]);
  });

  it('a second run is a no-op', async () => {
    expect(totals(await run(['Purchase Indent', 'Purchase Order']))).toEqual({ inserted: 0, updated: 0 });
  });
});

describe('rule R2: a GRN row names the PO of the FY its P.o Date gives', () => {
  const DUAL = `${PP}00211`; const ONLY = `${PP}00047`; const TYPO = `${PP}00600`;
  const tabs = {
    grn: [
      GRN_HEAD,
      grn(`${GP}0320`, '25-Feb-2026', code('G1'), 50, DUAL, '20-Feb-2026'), // -> FY 2025-26 PO
      grn(`${GP}0356`, '01-Oct-2026', code('G1'), 70, DUAL, '19-Sep-2026'), // -> FY 2026-27 PO
      grn(`${GP}0001`, '03-Apr-2026', code('G2'), 5, ONLY, '16-Mar-2026'), // FY 2025-26 PO not in the ERP: held
      grn(`${GP}0002`, '20-Aug-2026', code('G3'), 9, TYPO, '20-Aug-2024'), // typo year, one candidate: linked
      grn(`${GP}0003`, '22-Aug-2026', code('G3'), 900, TYPO, '15-Aug-2026'), // more than the PO ordered: linked (owner 3-Dec)
    ],
  };
  const run = runner(tabs);
  const poOf = (grnNo: string) => query<{ po_fy: string | null; po_no: string | null }>(
    `SELECT poh.financial_year AS po_fy, poh.po_no FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
       LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
      WHERE gh.grn_no = $1`, [grnNo]);
  beforeAll(async () => {
    await sheetPoHeader(DUAL, '2026-02-20', [[code('G1'), 5000]]);
    await sheetPoHeader(DUAL, '2026-09-19', [[code('G1'), 4000]]);
    await sheetPoHeader(ONLY, '2026-10-05', [[code('G2'), 50]]);
    await sheetPoHeader(TYPO, '2026-08-15', [[code('G3'), 10]]);
  });

  it('links by the P.o Date FY, holds a receipt naming another FY PO, tolerates a typo year', async () => {
    await run(['GRN']);
    expect(await poOf(`${GP}0320`)).toEqual([{ po_fy: '2025-26', po_no: DUAL }]);
    expect(await poOf(`${GP}0356`)).toEqual([{ po_fy: '2026-27', po_no: DUAL }]);
    expect(await poOf(`${GP}0001`)).toEqual([{ po_fy: null, po_no: null }]);
    const held = await openIssues(`${GP}0001%`);
    expect(held.map((i) => [i.error_code, i.severity])).toEqual([['GRN_PO_IN_OTHER_FY', 'CONFLICT']]);
    expect(held[0]!.error_message).toContain('FY 2025-26');
    expect(held[0]!.error_message).toContain('FY 2026-27');
    expect(await poOf(`${GP}0002`)).toEqual([{ po_fy: '2026-27', po_no: TYPO }]);
    expect(await poOf(`${GP}0003`)).toEqual([{ po_fy: '2026-27', po_no: TYPO }]);
  });

  it('the end-of-tab re-link never links the held receipt; a second run changes nothing and keeps the hold open', async () => {
    const res = await run(['GRN']);
    expect(totals(res)).toEqual({ inserted: 0, updated: 0 });
    expect(await poOf(`${GP}0001`)).toEqual([{ po_fy: null, po_no: null }]);
    expect((await openIssues(`${GP}0001%`)).map((i) => i.error_code)).toEqual(['GRN_PO_IN_OTHER_FY']);
  });
});

describe('fy-rules (pure)', () => {
  let rules: typeof import('../modules/google-sync/fy-rules.js');
  beforeAll(async () => { rules = await import('../modules/google-sync/fy-rules.js'); });

  it('planFinancialYears: dated, blank, straddle, unknown, bucket dates', () => {
    const p = rules.planFinancialYears([
      { no: 'A', date: '2025-11-27' }, { no: 'A', date: '2026-09-14' },
      { no: 'B', date: '2026-03-30' }, { no: 'B', date: '2026-04-10' }, // straddle (11 days, 1-15 April)
      { no: 'C', date: '2026-03-01' }, { no: 'C', date: '2026-04-20' }, // not a straddle (after 15 April)
      { no: 'D', date: null }, { no: 'E', date: null }, { no: '', date: null },
    ], new Map([['D', new Set(['2025-26'])], ['E', new Set(['2025-26', '2026-27'])]]));
    expect(p.fy).toEqual(['2025-26', '2026-27', '2025-26', '2025-26', '2025-26', '2026-27', '2025-26', null, null]);
    expect(p.issue).toEqual([null, null, null, 'STRADDLE', null, null, null, 'FY_UNKNOWN', null]);
    expect(p.bucketDate.get('2025-26|B')).toBe('2026-03-30');
    expect(p.bucketDate.get('2026-27|A')).toBe('2026-09-14');
  });

  it('chooseIndentFy: one FY, own FY, latest earlier FY, never later, ambiguous', () => {
    const c = (fy: string, d: string, s = 'APPROVED') => ({ fy, indentDate: d, status: s });
    expect(rules.chooseIndentFy([c('2025-26', '2026-01-10')], '2026-27', '2026-06-01')).toEqual({ fy: '2025-26' });
    expect(rules.chooseIndentFy([c('2026-27', '2026-10-01')], '2025-26', '2026-03-15')).toEqual({ none: true });
    expect(rules.chooseIndentFy([c('2025-26', '2026-01-10'), c('2026-27', '2026-09-05')], '2026-27', '2026-09-10')).toEqual({ fy: '2026-27' });
    expect(rules.chooseIndentFy([c('2025-26', '2026-01-10'), c('2026-27', '2026-09-05')], '2026-27', '2026-06-10')).toEqual({ fy: '2025-26' });
    expect(rules.chooseIndentFy([c('2024-25', '2025-01-10'), c('2025-26', '2026-01-05')], '2026-27', '2026-06-10')).toEqual({ fy: '2025-26' });
    expect(rules.chooseIndentFy([c('2024-25', '2025-01-10'), c('2025-26', '2026-01-05', 'CANCELLED')], '2026-27', '2026-06-10')).toEqual({ fy: '2024-25' });
    expect(rules.chooseIndentFy([c('2024-25', '2025-01-10'), c('2025-26', '2026-01-05')], null, null)).toEqual({ ambiguous: ['2024-25', '2025-26'] });
  });

  it('choosePoForGrn: single, other FY hold, typo tolerated, by FY, latest, tie', () => {
    const p = (id: number, fy: string, d: string, holds = true) => ({ id, poNo: 'Z/SM/00047', fy, poDate: d, holdsItem: holds });
    expect(rules.choosePoForGrn([p(1, '2026-27', '2026-10-05')], '16-Mar-2026', '2025-26', '2026-04-03')).toMatchObject({ hold: 'GRN_PO_IN_OTHER_FY' });
    expect(rules.choosePoForGrn([p(1, '2026-27', '2026-08-15')], '20-Aug-2024', '2024-25', '2026-08-20')).toMatchObject({ po: { id: 1 } });
    expect(rules.choosePoForGrn([p(1, '2025-26', '2026-02-20'), p(2, '2026-27', '2026-09-19')], '19-Sep-2026', '2026-27', '2026-10-01')).toMatchObject({ po: { id: 2 } });
    expect(rules.choosePoForGrn([p(1, '2025-26', '2026-02-20'), p(2, '2026-27', '2026-09-19')], null, null, '2026-10-01')).toMatchObject({ po: { id: 2 } });
    expect(rules.choosePoForGrn([p(1, '2025-26', '2026-02-20'), p(2, '2026-27', '2026-09-19', false)], null, null, '2026-10-01')).toMatchObject({ po: { id: 1 } });
    expect(rules.choosePoForGrn([p(1, '2025-26', '2026-02-20', false), p(2, '2026-27', '2026-09-19', false)], null, null, '2026-10-01')).toMatchObject({ hold: 'SEVERAL_POS' });
    expect(rules.choosePoForGrn([], null, null, null)).toEqual({ none: true });
  });

  it('fyBusinessKey leaves FY 2026-27 keys unchanged', () => {
    expect(rules.fyBusinessKey('ZI/RM/0168 / A', '2026-27')).toBe('ZI/RM/0168 / A');
    expect(rules.fyBusinessKey('ZI/RM/0168 / A', '2025-26')).toBe('ZI/RM/0168 / A [FY 2025-26]');
  });
});
