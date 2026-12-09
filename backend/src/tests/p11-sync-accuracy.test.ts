/**
 * p11 (owner addendum, 2026-12-04) — sheet sync accuracy, from the FMS check of 4-Dec:
 *  (a) a sheet line matches by EXACT item code; a same-description line of another code held from an
 *      earlier run is an ITEM_CODE_FOLDED conflict (nothing added); new documents keep both items;
 *  (b) a sheet-owned PO line at rate 0 takes the sheet's rate (never overwriting a non-zero rate);
 *  (c) the numbering never issues a number a Google Sheet already uses in that FY;
 *  (d) an item listed twice is matched row-for-line, so 20 + 20 vs 18 + 20 is not "present".
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let query: Q;
let closeDb: () => Promise<void>;
let engine: typeof import('../modules/google-sync/engine.js');
let db: typeof import('../db/index.js');

const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;
const DESC = `Hex bolt M8x40 ${T}`;

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  db = await import('../db/index.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  engine = await import('../modules/google-sync/engine.js');
  // Two Item Master rows with the same description and different codes (as HTHBM8 / SSHBM8).
  await query('INSERT INTO items (item_code, item_description) VALUES ($1, $3), ($2, $3)', [`FA-${T}`, `FB-${T}`, DESC]);
});

afterAll(async () => { await closeDb?.(); });

const HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM'];
const irow = (no: string, code: string, qty: string) => [no, '20/11/2026', 'Consumable', code, DESC, qty, 'NOS'];
const linesOf = (no: string) => query<{ item_code: string; indent_qty: string }>(
  `SELECT l.item_code, l.indent_qty FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id
    WHERE h.indent_no = $1 ORDER BY l.line_no`, [no]);
const openIssues = (key: string, code: string) => query<{ id: string }>(
  'SELECT id FROM google_sync_errors WHERE business_key LIKE $1 AND error_code = $2 AND resolved_at IS NULL', [`${key}%`, code]);

describe('p11 sheet sync accuracy', () => {
  it('(a) a same-description line of another code is never taken for this item', async () => {
    const X = `ZI/${T}X/0001`;
    const Y = `ZI/${T}Y/0001`;
    let tab = [HEAD, irow(X, `FA-${T}`, '5')];
    const reader = async (s: string) => (s === 'Purchase Indent' ? tab : []);
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    // Later the sheet also lists FB: the ERP's FA line (same description) must not absorb it.
    tab = [HEAD, irow(X, `FA-${T}`, '5'), irow(X, `FB-${T}`, '3'), irow(Y, `FA-${T}`, '2'), irow(Y, `FB-${T}`, '4')];
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    expect((await linesOf(X)).map((l) => [l.item_code, Number(l.indent_qty)])).toEqual([[`FA-${T}`, 5]]);
    expect(await openIssues(`${X} / FB-${T}`, 'ITEM_CODE_FOLDED')).toHaveLength(1);
    // A new document listing both items keeps both (they are siblings, not one folded item).
    expect((await linesOf(Y)).map((l) => [l.item_code, Number(l.indent_qty)])).toEqual([[`FA-${T}`, 2], [`FB-${T}`, 4]]);
  });

  it('(d) an item listed twice is matched row for line: 20 + 20 against 18 + 20 is reported or corrected', async () => {
    const Z = `ZI/${T}Z/0001`;
    const tab = [HEAD, irow(Z, `FA-${T}`, '20'), irow(Z, `FA-${T}`, '20')];
    const reader = async (s: string) => (s === 'Purchase Indent' ? tab : []);
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    expect((await linesOf(Z)).map((l) => Number(l.indent_qty))).toEqual([20, 20]);
    await query(
      `UPDATE purchase_indent_lines SET indent_qty = 18 WHERE id = (SELECT l.id FROM purchase_indent_lines l
         JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no = $1 ORDER BY l.line_no LIMIT 1)`, [Z]);
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    const qtys = (await linesOf(Z)).map((l) => Number(l.indent_qty)).sort();
    const reported = (await openIssues(`${Z} / FA-${T}`, 'QTY_MISMATCH')).length;
    // Before p11 both rows matched the one 20 line: 18 stayed and nothing was reported.
    expect(qtys.join(',') === '20,20' || reported > 0).toBe(true);
  });

  it('(b) a sheet PO line at rate 0 takes the sheet rate; a non-zero ERP rate is kept', async () => {
    const I = `ZI/${T}P/0001`;
    const P = `Z/${T}P/00001`;
    const PO_HEAD = ['Po no', 'Date', 'Po type', 'Item Code', 'Item Description', 'Po qty', 'Rate/pc', 'Supplier', 'Indent No', 'Indent qty', 'GST'];
    let poTab = [PO_HEAD, [P, '23/11/2026', 'Standard', `FA-${T}`, DESC, '6', '', `Supplier ${T}`, I, '6', '']];
    const indentTab = [HEAD, irow(I, `FA-${T}`, '6')];
    const reader = async (s: string) => (s === 'Purchase Indent' ? indentTab : s === 'Purchase Order' ? poTab : []);
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent', 'Purchase Order'], reader });
    const line = async () => (await query<{ id: string; rate: string; gst_pct: string }>(
      'SELECT l.id, l.rate, l.gst_pct FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id WHERE h.po_no = $1', [P]))[0]!;
    expect(Number((await line()).rate)).toBe(0);
    // A closed line used to keep 0 as "ERP value kept" (VALUE_MISMATCH).
    await query('UPDATE purchase_order_lines SET is_closed = true WHERE id = $1', [(await line()).id]);
    poTab = [PO_HEAD, [P, '23/11/2026', 'Standard', `FA-${T}`, DESC, '6', '350', `Supplier ${T}`, I, '6', '18']];
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent', 'Purchase Order'], reader });
    expect(Number((await line()).rate)).toBe(350);
    expect(Number((await line()).gst_pct)).toBe(18);
    expect(await openIssues(`${P} / FA-${T}`, 'VALUE_MISMATCH')).toHaveLength(0);
    const audit = await query<{ before_data: { rate: string }; after_data: { rate: number } }>(
      "SELECT before_data, after_data FROM audit_logs WHERE entity = 'purchase_order' AND entity_label = $1 AND source = 'GOOGLE_SYNC' ORDER BY id DESC LIMIT 1", [P]);
    expect(Number(audit[0]!.before_data.rate)).toBe(0);
    expect(audit[0]!.after_data.rate).toBe(350);
    // A non-zero ERP rate is never overwritten by this rule.
    poTab = [PO_HEAD, [P, '23/11/2026', 'Standard', `FA-${T}`, DESC, '6', '400', `Supplier ${T}`, I, '6', '18']];
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent', 'Purchase Order'], reader });
    expect(Number((await line()).rate)).toBe(350);
  });

  it('(c) the ERP never issues a number the sheet already uses in that FY', async () => {
    const N = `ZI/${T}N/0005`;
    const reader = async (s: string) => (s === 'Purchase Indent' ? [HEAD, irow(N, `FA-${T}`, '1')] : []);
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent'], reader });
    const rec = await query<{ financial_year: string }>(
      "SELECT financial_year FROM sheet_document_numbers WHERE doc_type = 'INDENT' AND doc_no = $1", [N.toUpperCase()]);
    expect(rec.map((r) => r.financial_year)).toEqual(['2026-27']);
    // A number the sheet holds but the ERP does not (a held-back row) is skipped too.
    const prefix = `Z/${T}Q/`;
    await query(
      "INSERT INTO sheet_document_numbers (doc_type, financial_year, doc_no) VALUES ('PO', '2026-27', $1)", [`${prefix}00001`]);
    const { nextPermanentDocumentNumber } = await import('../domain/numbering.js');
    const issued = await db.withTransaction((tx) => nextPermanentDocumentNumber(tx, 'PO', prefix, '2026-27'));
    expect(issued).toBe(`${prefix}00002`);
    // Another FY's sheet number does not block this FY.
    const other = await db.withTransaction((tx) => nextPermanentDocumentNumber(tx, 'PO', `Z/${T}R/`, '2025-26'));
    expect(other).toBe(`Z/${T}R/00001`);
  });
});
