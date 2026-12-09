/**
 * The owner's numbering cutover rule (2026-10-22): new indents and POs are made in the ERP,
 * which continues each register series with the register's own padding; the business-sheet
 * sync keeps importing the sheet's rows but refuses a row whose number the ERP already issued
 * (a conflict, never imported, merged or linked).
 *
 *   1. Padding: a PO series continues with 5 digits (the register's), an indent or GRN series
 *      with 4; a number already issued with other padding keeps it and is counted numerically.
 *   2. The next number never repeats one that exists, also one imported after the counter moved,
 *      and concurrent reservations never share a number.
 *   3. The sync refuses sheet rows whose number the ERP issued (padding ignored), refuses a sheet
 *      PO naming an ERP-numbered indent, imports the rest, and a second run changes nothing.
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
let withTransaction: <T>(fn: (tx: never) => Promise<T>) => Promise<T>;
let numbering: typeof import('../domain/numbering.js');
let engine: typeof import('../modules/google-sync/engine.js');
let adminId = 0;
let supplierId = 0;

// A two-letter series token unique to this run (letters only, like the real ones).
const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;

async function indent(no: string, erp: boolean) {
  await query(`INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by) VALUES ($1, CURRENT_DATE, 'APPROVED', $2)`, [no, erp ? adminId : null]);
}
async function po(no: string, erp: boolean) {
  await query(`INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, created_by) VALUES ($1, CURRENT_DATE, $2, 'OPEN', $3)`, [no, supplierId, erp ? adminId : null]);
}
const next = (type: 'INDENT' | 'PO' | 'GRN', prefix: string) =>
  withTransaction((tx) => numbering.nextPermanentDocumentNumber(tx, type, prefix));
const peek = (type: 'INDENT' | 'PO' | 'GRN', prefix: string) =>
  withTransaction((tx) => numbering.peekPermanentDocumentNumber(tx, type, prefix));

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
  withTransaction = db.withTransaction as never;
  numbering = await import('../domain/numbering.js');
  engine = await import('../modules/google-sync/engine.js');
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  supplierId = Number((await query<{ id: string }>(
    `INSERT INTO suppliers (supplier_code, supplier_name) VALUES ($1, $2) RETURNING id`, [`SUP-CUT-${T}`, `Cutover test supplier ${T}`]))[0]!.id);
});

afterAll(async () => { await closeDb?.(); });

describe('numbering continues each register series', () => {
  it('a PO series keeps the register\'s 5 digits after a 4-digit ERP number, counted numerically', async () => {
    const p = `Z/${T}/`;
    await po(`${p}00379`, false);
    await po(`${p}00380`, false);
    await po(`${p}0381`, true); // as production issued Z/PM/0381 on 2026-10-23
    expect(await peek('PO', p)).toBe(`${p}00382`);
    expect(await next('PO', p)).toBe(`${p}00382`);
    expect(await next('PO', p)).toBe(`${p}00383`);
    // The 4-digit number already issued is kept as it is.
    expect((await query(`SELECT 1 FROM purchase_order_headers WHERE po_no = $1`, [`${p}0381`])).length).toBe(1);
  });

  it('indent and GRN series keep 4 digits; a new series takes the type\'s register width', async () => {
    const ip = `ZI/${T}/`;
    await indent(`${ip}0322`, false);
    expect(await next('INDENT', ip)).toBe(`${ip}0323`);
    expect(await next('PO', `Z/${T}N/`)).toBe(`Z/${T}N/00001`);
    expect(await next('INDENT', `ZI/${T}N/`)).toBe(`ZI/${T}N/0001`);
    expect(await next('GRN', `ZG/${T}N/`)).toBe(`ZG/${T}N/0001`);
  });

  it('never repeats a number imported after the counter moved', async () => {
    const p = `Z/${T}I/`;
    expect(await next('PO', p)).toBe(`${p}00001`);
    await po(`${p}00007`, false); // the sheet imports a higher number afterwards
    expect(await peek('PO', p)).toBe(`${p}00008`);
    expect(await next('PO', p)).toBe(`${p}00008`);
  });

  it('concurrent reservations never share a number', async () => {
    const p = `ZI/${T}C/`;
    const got = await Promise.all(Array.from({ length: 8 }, () => next('INDENT', p)));
    expect(new Set(got).size).toBe(8);
    expect([...got].sort()).toEqual(Array.from({ length: 8 }, (_, i) => `${p}${String(i + 1).padStart(4, '0')}`));
  });
});

describe('the business-sheet sync refuses numbers the ERP issued', () => {
  const ip = `ZI/${T}S/`;
  const pp = `Z/${T}S/`;
  const INDENT_HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Department'];
  const PO_HEAD = ['Po no', 'Date', 'Po type', 'Item Code', 'Item Description', 'Po qty', 'Rate/pc', 'Supplier', 'Indent No'];
  const indentTab = [
    INDENT_HEAD,
    [`${ip}0010`, '24/10/2026', 'Packing Material', `CUT-${T}-A`, `Cutover item A ${T}`, '10', 'NOS', 'Stores'], // ERP-issued number: refused
    [`${ip}0011`, '24/10/2026', 'Packing Material', `CUT-${T}-B`, `Cutover item B ${T}`, '5', 'NOS', 'Stores'], // the sheet's own: imported
  ];
  const poTab = [
    PO_HEAD,
    [`${pp}00020`, '24/10/2026', 'Standard', `CUT-${T}-A`, `Cutover item A ${T}`, '4', '12.5', `Cutover test supplier ${T}`, ''], // ERP issued 0020: refused
    [`${pp}00021`, '24/10/2026', 'Standard', `CUT-${T}-A`, `Cutover item A ${T}`, '3', '12.5', `Cutover test supplier ${T}`, `${ip}10`], // names the ERP indent: refused
    [`${pp}00022`, '24/10/2026', 'Standard', `CUT-${T}-B`, `Cutover item B ${T}`, '5', '20', `Cutover test supplier ${T}`, `${ip}0011`], // its own: imported, linked
  ];
  const reader = async (sheet: string) => (sheet === 'Purchase Indent' ? indentTab : sheet === 'Purchase Order' ? poTab : []);
  const run = () => engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent', 'Purchase Order'], reader });
  const issues = async (jobId: number) => query<{ sheet_name: string; row_number: number; error_code: string; message: string }>(
    `SELECT sheet_name, row_number, error_code, error_message AS message FROM google_sync_errors WHERE job_id = $1 AND error_code LIKE '%ISSUED_BY_ERP' ORDER BY sheet_name, row_number`, [jobId]);

  beforeAll(async () => {
    await indent(`${ip}0010`, true);
    await po(`${pp}0020`, true);
  });

  it('refuses the colliding rows with their reason and imports the rest', async () => {
    const res = await run();
    const found = await issues(res.jobId);
    expect(found.map((e) => [e.sheet_name, e.row_number, e.error_code])).toEqual([
      ['Purchase Indent', 2, 'INDENT_NUMBER_ISSUED_BY_ERP'],
      ['Purchase Order', 2, 'PO_NUMBER_ISSUED_BY_ERP'],
      ['Purchase Order', 3, 'INDENT_NUMBER_ISSUED_BY_ERP'],
    ]);
    expect(found[1]!.message).toContain(`${pp}0020`);
    // The ERP documents gained nothing and no second document shares their numbers.
    expect((await query(`SELECT 1 FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no = $1`, [`${ip}0010`])).length).toBe(0);
    expect((await query(`SELECT po_no FROM purchase_order_headers WHERE po_no IN ($1, $2, $3)`, [`${pp}0020`, `${pp}00020`, `${pp}00021`])).map((r) => (r as { po_no: string }).po_no)).toEqual([`${pp}0020`]);
    // The sheet's own documents were imported and linked as before.
    const own = await query<{ indent_no: string; consumed: string }>(
      `SELECT h.indent_no, s.consumed_qty AS consumed
         FROM purchase_order_headers p JOIN purchase_order_lines pl ON pl.po_id = p.id
         JOIN po_indent_sources s ON s.po_line_id = pl.id JOIN purchase_indent_headers h ON h.id = s.indent_id
        WHERE p.po_no = $1`, [`${pp}00022`]);
    expect(own).toEqual([{ indent_no: `${ip}0011`, consumed: '5.0000' }]);
  });

  it('a second run refuses the same rows again and creates nothing new', async () => {
    const count = async () => (await query<{ n: string }>(
      `SELECT (SELECT COUNT(*) FROM purchase_indent_headers WHERE indent_no LIKE $1)
            + (SELECT COUNT(*) FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no LIKE $1)
            + (SELECT COUNT(*) FROM purchase_order_headers WHERE po_no LIKE $2)
            + (SELECT COUNT(*) FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id WHERE h.po_no LIKE $2) AS n`,
      [`${ip}%`, `${pp}%`]))[0]!.n;
    const before = await count();
    const res = await run();
    expect(res.status).not.toBe('FAILED');
    expect(await count()).toBe(before);
    // The sync keeps one open issue per row (it does not log it again every run): all three stay open.
    const open = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM google_sync_errors WHERE error_code LIKE '%ISSUED_BY_ERP' AND resolved_at IS NULL AND (business_key LIKE $1 OR business_key LIKE $2)`,
      [`${ip}%`, `${pp}%`]);
    expect(open[0]!.n).toBe('3');
  });

  it('normalises numbers without their zero padding', () => {
    expect(engine.normalizeDocNo('Z/PM/0381')).toBe(engine.normalizeDocNo(' z/pm/00381 '));
    expect(engine.normalizeDocNo('ZI/AI/01070')).toBe('ZI/AI/1070');
    expect(engine.normalizeDocNo('IND-20261022-0001')).toBe('IND-20261022-0001');
  });
});

describe('p12: the ERP\'s own documents mirrored back to the sheet are skipped, not refused', () => {
  it('a row with an ERP document\'s number, FY and one of its item codes is skipped; another item is still refused', async () => {
    const ino = `ZI/${T}M/0001`;
    const pno = `Z/${T}M/00001`;
    const code = `MIR-${T}`;
    const itemId = (await query<{ id: string }>(
      `INSERT INTO items (item_code, item_description) VALUES ($1, $2) RETURNING id`, [code, `Mirrored item ${T}`]))[0]!.id;
    const ih = (await query<{ id: string }>(
      `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by) VALUES ($1, CURRENT_DATE, 'APPROVED', $2) RETURNING id`, [ino, adminId]))[0]!.id;
    await query(`INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty) VALUES ($1, 1, $2, $3, 'Mirrored', 5)`, [ih, itemId, code]);
    const ph = (await query<{ id: string }>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, created_by) VALUES ($1, CURRENT_DATE, $2, 'OPEN', $3) RETURNING id`, [pno, supplierId, adminId]))[0]!.id;
    await query(`INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, 1, $2, $3, 'Mirrored', 5, 20)`, [ph, itemId, code]);
    const today = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date());
    const indentTab = [
      ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Department'],
      [ino, today, '', code, 'Mirrored', '5', 'NOS', ''], // the ERP indent's own line: skipped
      [ino, today, '', `OTHER-${T}`, 'Not on the ERP indent', '5', 'NOS', ''], // not its line: refused
    ];
    const poTab = [
      ['Po no', 'Date', 'Po type', 'Item Code', 'Item Description', 'Po qty', 'Rate/pc', 'Supplier', 'Indent No'],
      [pno, today, '', code, 'Mirrored', '5', '20', `Cutover test supplier ${T}`, ino], // the ERP PO's own line: skipped
    ];
    const reader = async (sheet: string) => (sheet === 'Purchase Indent' ? indentTab : sheet === 'Purchase Order' ? poTab : []);
    const res = await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent', 'Purchase Order'], reader });
    const found = await query<{ sheet_name: string; row_number: number; error_code: string }>(
      `SELECT sheet_name, row_number, error_code FROM google_sync_errors WHERE job_id = $1 AND (business_key LIKE $2 OR business_key LIKE $3) ORDER BY 1, 2`,
      [res.jobId, `${ino}%`, `${pno}%`]);
    expect(found.map((e) => [e.sheet_name, e.row_number, e.error_code])).toEqual([['Purchase Indent', 3, 'INDENT_NUMBER_ISSUED_BY_ERP']]);
    // Nothing was added to the ERP documents.
    expect((await query(`SELECT 1 FROM purchase_indent_lines WHERE indent_id = $1`, [ih])).length).toBe(1);
    expect((await query(`SELECT 1 FROM purchase_order_lines WHERE po_id = $1`, [ph])).length).toBe(1);
  });
});
