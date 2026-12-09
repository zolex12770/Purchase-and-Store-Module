/**
 * Integration tests - the one-off financial-year split (scripts/fy-split-plan.ts + fy-split-2026.ts,
 * lead's fy-design.md section 5 / Appendix B item 9).
 *
 * Synthetic fixture on a fresh database, shaped like the production merges (Z/RM/00211, Z/RM/00275):
 *   indent ZI/T/0001 dated 10-Feb-2026 (FY 2025-26) holding L1 (FY 2025-26 sheet row) plus L2 and L3
 *   (FY 2026-27 sheet rows; L3's ERP item code differs from the sheet's: matched by quantity);
 *   PO Z/T/00001 dated 12-Feb-2026 on supplier A holding P1 <- L1 (FY 2025-26) and P2 <- L2 (FY 2026-27,
 *   the sheet names supplier B); GRN G1 on P1 (stays), G2 linked to P1 although the GRN tab's P.o Date
 *   names the FY 2026-27 PO (relinked to P2, moves), G3 on P2 (moves).
 * Pinned: the plan; a dry run changes nothing; apply passes every check and lands the expected state
 * (ids kept, GRNs moved, relink with its stock ledger row and link hold, received per line, audit rows,
 * nothing queued for the Google Sheets write-back); a second run is a no-op ('already split'); the
 * abort paths (an extra line, a GRN moved elsewhere, PO terms on the original, an ambiguous supplier)
 * write nothing; the script refuses without migration 120 and an --apply while Live Sync is on.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Plan = import('../scripts/fy-split-common.js').SplitPlan;
type Grids = import('../scripts/fy-split-common.js').SheetGrids;

let closeDb: () => Promise<void>;
let query: Q;
let buildSplitPlan: typeof import('../scripts/fy-split-plan.js').buildSplitPlan;
let runFySplit: typeof import('../scripts/fy-split-2026.js').runFySplit;
let withTransaction: typeof import('../db/index.js').withTransaction;

const id = async (sql: string, params: unknown[] = []) => Number((await query<{ id: string }>(sql, params))[0]!.id);
const F: Record<string, number> = {};

const INDENT_HEAD = ['Indent No', 'Date', 'Time', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Item Specification', 'Live Qty', 'Pending GRN Qty', 'Department ', 'Cost Center', 'Requested By'];
const PO_HEAD = ['Indent No.', 'Indent Type', 'Date', 'Time', 'PO No', 'PO Type', 'Item Code', 'Item Description', 'Item Specification', 'Indent Qty ', 'PO Qty', 'UOM', 'Rate/pc', 'Discount %', 'Final Rate/pc', 'Amount', 'Supplier Name'];
const GRN_HEAD = ['GRN No', 'GRN Date', 'Supplier Name', 'Bill No', 'Bill Date', 'Item Code', 'Item Name', 'Unit ', 'Invoice Qty', 'Recieved Qty', 'Rate ', 'Amount', 'Ordered QTY', 'Pending Qty', 'Po No', 'P.o Date'];

const ind = (no: string, date: string, item: string, qty: number, by: string) => [no, date, '', 'Raw', item, item, String(qty), 'KG', '', '', '', '', '', by];
const po = (indent: string, date: string, no: string, item: string, qty: number, supplier: string) => [indent, 'Raw', date, '', no, 'Raw', item, item, '', String(qty), String(qty), 'KG', '10', '', '10', '', supplier];
const grn = (no: string, date: string, supplier: string, item: string, qty: number, poNo: string, poDate: string) =>
  [no, date, supplier, '', '', item, item, 'KG', '', String(qty), '10', '', '', '', poNo, poDate];

function grids(poSupplierB = 'FYS SUPPLIER B'): Grids {
  return {
    source: 'test grids',
    indent: [INDENT_HEAD,
      ind('ZI/T/0001', '10-Feb-2026', 'FYS-A', 100, 'Old Requester'),
      ind('ZI/T/0001', '15-Sep-2026', 'FYS-A', 60, 'Mr. Fy Split Requester'),
      ind('ZI/T/0001', '16-Sep-26', 'FYS-B-SHEET', 10, 'Mr. Fy Split Requester'),
      ind('ZI/T/0099', '01-Oct-2026', 'FYS-A', 1, 'x')],
    po: [PO_HEAD,
      po('ZI/T/0001', '12-Feb-2026', 'Z/T/00001', 'FYS-A', 100, 'FYS Supplier A'),
      po('ZI/T/0001', '20-Sep-2026', 'Z/T/00001', 'FYS-A', 60, poSupplierB)],
    grn: [GRN_HEAD,
      grn('ZG/T/0001', '10-Apr-2026', 'FYS Supplier A', 'FYS-A', 40, 'Z/T/00001', '12-Feb-2026'),
      grn('ZG/T/0002', '01-Oct-2026', 'FYS SUPPLIER B', 'FYS-A', 30, 'Z/T/00001', '20-Sep-2026'),
      grn('ZG/T/0003', '05-Oct-2026', 'FYS SUPPLIER B', 'FYS-A', 25, 'Z/T/00001', '20-Sep-2026')],
  };
}

/** Every row of the tables the split touches (plus queue/audit/history counts), as one hash. */
async function snapshot(): Promise<string> {
  const tables = ['purchase_indent_headers', 'purchase_indent_lines', 'purchase_order_headers', 'purchase_order_lines', 'po_indent_sources',
    'indent_line_approvals', 'grn_headers', 'grn_lines', 'stock_ledger', 'store_grn_link_holds'];
  const parts: string[] = [];
  for (const t of tables) parts.push(String((await query<{ h: string }>(`SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x.id), '')) AS h FROM ${t} x`))[0]!.h));
  for (const t of ['audit_logs', 'document_history', 'fms_writeback_queue', 'sheet_writeback_queue']) {
    parts.push(String((await query<{ n: string }>(`SELECT count(*)::text AS n FROM ${t}`))[0]!.n));
  }
  return parts.join(',');
}

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  ensureStorageDirs();
  const conn = await getDatabase();
  closeDb = closeDatabase;
  await conn.query('DROP SCHEMA IF EXISTS public CASCADE');
  await conn.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  withTransaction = db.withTransaction;
  ({ buildSplitPlan } = await import('../scripts/fy-split-plan.js'));
  ({ runFySplit } = await import('../scripts/fy-split-2026.js'));

  F.itemA = await id(`INSERT INTO items (item_code, item_description) VALUES ('FYS-A', 'Copper A') RETURNING id`);
  F.itemB = await id(`INSERT INTO items (item_code, item_description) VALUES ('FYS-B-ERP', 'Steel B') RETURNING id`);
  F.supA = await id(`INSERT INTO suppliers (supplier_code, supplier_name) VALUES ('FYS-A', 'FYS Supplier A') RETURNING id`);
  F.supB = await id(`INSERT INTO suppliers (supplier_code, supplier_name) VALUES ('FYS-B', 'FYS Supplier B') RETURNING id`);
  F.user = await id(`INSERT INTO users (employee_id, employee_name, password_hash) VALUES ('FYS-1', 'Fy Split Requester', 'x') RETURNING id`);

  F.indent = await id(`INSERT INTO purchase_indent_headers (indent_no, indent_date, status, requester_name) VALUES ('ZI/T/0001', '2026-02-10', 'APPROVED', 'Old Requester') RETURNING id`);
  const il = (no: number, item: number, code: string, qty: number) => id(
    `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, approval_status, approved_qty,
                                        approval_decided_at, approval_authority)
     VALUES ($1, $2, $3, $4, $4, $5, 'APPROVED', $5, '2026-09-16T10:00:00Z', 'DEPARTMENT_HOD') RETURNING id`, [F.indent, no, item, code, qty]);
  F.L1 = await il(1, F.itemA!, 'FYS-A', 100);
  F.L2 = await il(2, F.itemA!, 'FYS-A', 60);
  F.L3 = await il(3, F.itemB!, 'FYS-B-ERP', 10);
  await query(`INSERT INTO indent_line_approvals (indent_line_id, indent_id, action, to_state, qty, source) VALUES ($1, $2, 'APPROVE', 'APPROVED', 60, 'GOOGLE_SYNC')`, [F.L2, F.indent]);
  // an unrelated FY 2026-27 indent (one FY only on the sheet: never planned)
  await query(`INSERT INTO purchase_indent_headers (indent_no, indent_date, status) VALUES ('ZI/T/0099', '2026-10-01', 'APPROVED')`);

  F.po = await id(`INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status, source_mode, po_time, currency_code) VALUES ('Z/T/00001', '2026-02-12', $1, 'OPEN', 'INDENT', '', 'INR') RETURNING id`, [F.supA]);
  const pl = (no: number, qty: number) => id(
    `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, $2, $3, 'FYS-A', 'Copper A', $4, 10) RETURNING id`,
    [F.po, no, F.itemA, qty]);
  F.P1 = await pl(1, 100);
  F.P2 = await pl(2, 60);
  await query(`INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 100), ($4, $5, $3, 60)`, [F.P1, F.L1, F.indent, F.P2, F.L2]);

  const g = async (no: string, date: string, sup: number, poLine: number, qty: number) => {
    const gid = await id(`INSERT INTO grn_headers (grn_no, grn_date, po_id, supplier_id, status) VALUES ($1, $2, $3, $4, 'POSTED') RETURNING id`, [no, date, F.po, sup]);
    const lid = await id(`INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, accepted_qty, rate) VALUES ($1, 1, $2, $3, 'FYS-A', 'Copper A', $4, $4, 10) RETURNING id`, [gid, poLine, F.itemA, qty]);
    await query(`INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, po_line_id, supplier_id, inward_qty, balance_qty, txn_date)
                 VALUES ($1, 'GRN_INWARD', 'GRN', $2, $3, $4, $5, $6, $7, $7, $8)`, [F.itemA, gid, no, lid, poLine, sup, qty, date]);
    return [gid, lid] as const;
  };
  [F.G1, F.G1L] = await g('ZG/T/0001', '2026-04-10', F.supA!, F.P1!, 40);
  [F.G2, F.G2L] = await g('ZG/T/0002', '2026-10-01', F.supB!, F.P1!, 30); // wrongly on the FY 2025-26 line
  [F.G3, F.G3L] = await g('ZG/T/0003', '2026-10-05', F.supB!, F.P2!, 25);
  await query(`INSERT INTO store_grn_link_holds (run_id, grn_line_id, grn_id, grn_no, item_code, grn_qty, po_id, po_line_id, po_no, reason)
               VALUES ('t', $1, $2, 'ZG/T/0002', 'FYS-A', 30, $3, $4, 'Z/T/00001', 'SUPPLIER_MISMATCH')`, [F.G2L, F.G2, F.po, F.P1]);
});

afterAll(async () => {
  await closeDb?.();
});

let plan: Plan;

describe('FY split: plan', () => {
  it('derives keep/move lines, the new headers, GRN moves and the R2 relink from the database and the grids', async () => {
    plan = await withTransaction((tx) => buildSplitPlan(tx, grids(), 'test'));
    expect(plan.aborted).toEqual([]);
    expect(plan.indents).toHaveLength(1);
    expect(plan.pos).toHaveLength(1);
    const i = plan.indents[0]!;
    expect(i).toMatchObject({ no: 'ZI/T/0001', erpId: F.indent, erpFy: '2025-26' });
    expect(i.keep.map((x) => x.lineId)).toEqual([F.L1]);
    expect(i.move.map((x) => x.lineId)).toEqual([F.L2, F.L3]);
    expect(i.move.find((x) => x.lineId === F.L3)).toMatchObject({ matchedBy: 'QTY', sheetItem: 'FYS-B-SHEET', sheetDate: '2026-09-16' });
    expect(i.newHeader).toMatchObject({ financialYear: '2026-27', indentDate: '2026-09-15', status: 'APPROVED', requesterName: 'Mr. Fy Split Requester', requesterUserId: F.user });
    const p = plan.pos[0]!;
    expect(p).toMatchObject({ no: 'Z/T/00001', erpId: F.po, supplierId: F.supA });
    expect(p.keep.map((x) => x.lineId)).toEqual([F.P1]);
    expect(p.move.map((x) => x.lineId)).toEqual([F.P2]);
    expect(p.newHeader).toMatchObject({ poDate: '2026-09-20', supplierId: F.supB, supplierMatchedBy: 'EXACT' });
    expect(p.relinks).toEqual([expect.objectContaining({ grnLineId: F.G2L, fromPoLine: F.P1, toPoLine: F.P2, toFy: '2026-27' })]);
    expect(p.grnMoves.map((g) => g.grnId).sort()).toEqual([F.G2, F.G3].sort());
    expect(p.grnStays.map((g) => g.grnId)).toEqual([F.G1]);
  });

  it('aborts a PO whose sheet supplier is ambiguous, and the indent whose moved line it orders', async () => {
    await query(`INSERT INTO suppliers (supplier_code, supplier_name) VALUES ('FYS-D1', 'FYS  Dup Supplier'), ('FYS-D2', 'FYS Dup  Supplier')`);
    try {
      const p2 = await withTransaction((tx) => buildSplitPlan(tx, grids('FYS DUP SUPPLIER'), 'test'));
      expect(p2.pos).toEqual([]);
      expect(p2.indents).toEqual([]);
      expect(p2.aborted).toEqual([
        expect.objectContaining({ kind: 'PO', no: 'Z/T/00001', reason: expect.stringContaining('does not resolve to exactly one verified ERP supplier') }),
        expect.objectContaining({ kind: 'INDENT', no: 'ZI/T/0001', reason: expect.stringContaining('later-FY indent to an earlier-FY PO') }),
      ]);
    } finally {
      await query(`DELETE FROM suppliers WHERE supplier_code IN ('FYS-D1', 'FYS-D2')`);
    }
  });
});

describe('FY split: apply', () => {
  it('a dry run reports the split, passes every check and changes nothing', async () => {
    const before = await snapshot();
    const r = await runFySplit(plan, { apply: false });
    expect(r.outcome).toBe('DRY_RUN');
    expect(r.checks.length).toBeGreaterThan(10);
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.documents.map((d) => `${d.kind}:${d.state}`)).toEqual(['INDENT:SPLIT', 'PO:SPLIT']);
    expect(await snapshot()).toBe(before);
  });

  it('aborts, writing nothing, when a line was added to the original since the plan', async () => {
    const extra = await id(`INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate) VALUES ($1, 3, $2, 'FYS-A', 'Copper A', 1, 1) RETURNING id`, [F.po, F.itemA]);
    const before = await snapshot();
    const r = await runFySplit(plan, { apply: true });
    expect(r.outcome).toBe('ABORTED');
    expect(r.abortReason).toMatch(/PO Z\/T\/00001 .*holds lines .*a line was added/);
    expect(await snapshot()).toBe(before);
    await query('DELETE FROM purchase_order_lines WHERE id = $1', [extra]);
  });

  it('aborts, writing nothing, when a GRN was moved to another PO since the plan', async () => {
    const other = await id(`INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status) VALUES ('Z/T/00777', '2026-10-01', $1, 'OPEN') RETURNING id`, [F.supB]);
    await query('UPDATE grn_headers SET po_id = $2 WHERE id = $1', [F.G3, other]);
    const before = await snapshot();
    const r = await runFySplit(plan, { apply: true });
    expect(r.outcome).toBe('ABORTED');
    expect(r.abortReason).toContain(`GRN ZG/T/0003 (${F.G3}) is now on PO ${other}`);
    expect(await snapshot()).toBe(before);
    await query('UPDATE grn_headers SET po_id = $2 WHERE id = $1', [F.G3, F.po]);
    // a GRN received on a moved line after the plan: the planned GRN lines no longer cover it
    const [gid] = [await id(`INSERT INTO grn_headers (grn_no, grn_date, po_id, supplier_id, status) VALUES ('ZG/T/0004', '2026-11-01', $1, $2, 'POSTED') RETURNING id`, [F.po, F.supB])];
    await query(`INSERT INTO grn_lines (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, rate) VALUES ($1, 1, $2, $3, 'FYS-A', 'Copper A', 1, 10)`, [gid, F.P2, F.itemA]);
    const r2 = await runFySplit(plan, { apply: true });
    expect(r2.outcome).toBe('ABORTED');
    expect(r2.abortReason).toMatch(/would end on the moved lines/);
    await query('DELETE FROM grn_headers WHERE id = $1', [gid]);
    await query(`DELETE FROM purchase_order_headers WHERE id = $1`, [other]);
  });

  it('aborts, writing nothing, when PO terms are recorded on the original', async () => {
    await query(`INSERT INTO purchase_order_terms_revisions (po_id, revision, kind) VALUES ($1, 0, 'ISSUED')`, [F.po]);
    const before = await snapshot();
    const r = await runFySplit(plan, { apply: true });
    expect(r.outcome).toBe('ABORTED');
    expect(r.abortReason).toContain('PO terms are recorded on the original');
    expect(await snapshot()).toBe(before);
    await withTransaction(async (tx) => {
      await tx.query(`SELECT set_config('zolex.history_restore', 'on', true)`);
      await tx.query('DELETE FROM purchase_order_terms_revisions WHERE po_id = $1', [F.po]);
    });
  });

  it('refuses to --apply while Live Sync is on (unless allowed for a test copy) and without migration 120', async () => {
    await query(`UPDATE app_settings SET value = 'true'::jsonb WHERE key = 'google_sync.enabled'`);
    await expect(runFySplit(plan, { apply: true })).rejects.toThrow(/Live Sync/);
    await query(`UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'google_sync.enabled'`);
    const row = (await query<{ checksum: string }>(`SELECT checksum FROM schema_migrations WHERE version = '120_financial_year'`))[0]!;
    await query(`DELETE FROM schema_migrations WHERE version = '120_financial_year'`);
    try {
      await expect(runFySplit(plan, { apply: false })).rejects.toThrow(/Migration 120/);
    } finally {
      await query(`INSERT INTO schema_migrations (version, checksum) VALUES ('120_financial_year', $1)`, [row.checksum]);
    }
  });

  it('applies: every check passes, line ids are kept, GRNs move with the relink, nothing is queued for the sheets', async () => {
    const fmsBefore = (await query<{ n: string }>('SELECT count(*)::text AS n FROM fms_writeback_queue'))[0]!.n;
    const r = await runFySplit(plan, { apply: true, evidence: 'unit test' });
    expect(r.outcome).toBe('COMMITTED');
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    const newIndent = r.documents.find((d) => d.kind === 'INDENT')!.newId!;
    const newPo = r.documents.find((d) => d.kind === 'PO')!.newId!;

    const ih = await query<{ id: string; indent_no: string; financial_year: string; d: string; status: string; requester_name: string; requester_user_id: string; created_by: string | null }>(
      `SELECT id, indent_no, financial_year, indent_date::text AS d, status, requester_name, requester_user_id, created_by FROM purchase_indent_headers WHERE indent_no = 'ZI/T/0001' ORDER BY financial_year`);
    expect(ih.map((h) => [Number(h.id), h.financial_year, h.d])).toEqual([[F.indent, '2025-26', '2026-02-10'], [newIndent, '2026-27', '2026-09-15']]);
    expect(ih[1]).toMatchObject({ requester_name: 'Mr. Fy Split Requester', created_by: null });
    expect(Number(ih[1]!.requester_user_id)).toBe(F.user);
    const lines = await query<{ id: string; indent_id: string; line_no: number }>(`SELECT id, indent_id, line_no FROM purchase_indent_lines WHERE id = ANY($1::bigint[]) ORDER BY id`, [[F.L1, F.L2, F.L3]]);
    expect(lines.map((l) => [Number(l.id), Number(l.indent_id), l.line_no])).toEqual([[F.L1, F.indent, 1], [F.L2, newIndent, 1], [F.L3, newIndent, 2]]);
    const src = await query<{ indent_id: string }>(`SELECT indent_id FROM po_indent_sources WHERE po_line_id = $1`, [F.P2]);
    expect(Number(src[0]!.indent_id)).toBe(newIndent);
    const appr = await query<{ indent_id: string }>(`SELECT indent_id FROM indent_line_approvals WHERE indent_line_id = $1`, [F.L2]);
    expect(Number(appr[0]!.indent_id)).toBe(newIndent);

    const ph = await query<{ id: string; financial_year: string; d: string; supplier_id: string; supplier_source_value: string; status: string; created_by: string | null }>(
      `SELECT id, financial_year, po_date::text AS d, supplier_id, supplier_source_value, status, created_by FROM purchase_order_headers WHERE po_no = 'Z/T/00001' ORDER BY financial_year`);
    expect(ph.map((h) => [Number(h.id), h.financial_year, h.d, Number(h.supplier_id)])).toEqual([[F.po, '2025-26', '2026-02-12', F.supA], [newPo, '2026-27', '2026-09-20', F.supB]]);
    expect(ph[1]).toMatchObject({ supplier_source_value: 'FYS SUPPLIER B', created_by: null, status: 'PARTIALLY_RECEIVED' });
    expect(ph[0]!.status).toBe('PARTIALLY_RECEIVED');
    const pl = await query<{ id: string; po_id: string; line_no: number }>(`SELECT id, po_id, line_no FROM purchase_order_lines WHERE id = ANY($1::bigint[]) ORDER BY id`, [[F.P1, F.P2]]);
    expect(pl.map((l) => [Number(l.id), Number(l.po_id), l.line_no])).toEqual([[F.P1, F.po, 1], [F.P2, newPo, 1]]);

    const gh = await query<{ id: string; po_id: string }>(`SELECT id, po_id FROM grn_headers WHERE id = ANY($1::bigint[]) ORDER BY id`, [[F.G1, F.G2, F.G3]]);
    expect(gh.map((g) => [Number(g.id), Number(g.po_id)])).toEqual([[F.G1, F.po], [F.G2, newPo], [F.G3, newPo]]);
    const gl = await query<{ id: string; po_line_id: string }>(`SELECT id, po_line_id FROM grn_lines WHERE id = ANY($1::bigint[]) ORDER BY id`, [[F.G1L, F.G2L, F.G3L]]);
    expect(gl.map((g) => [Number(g.id), Number(g.po_line_id)])).toEqual([[F.G1L, F.P1], [F.G2L, F.P2], [F.G3L, F.P2]]);
    const sl = await query<{ po_line_id: string }>(`SELECT po_line_id FROM stock_ledger WHERE grn_line_id = $1`, [F.G2L]);
    expect(Number(sl[0]!.po_line_id)).toBe(F.P2);
    const hold = await query<{ po_id: string; po_line_id: string }>(`SELECT po_id, po_line_id FROM store_grn_link_holds WHERE grn_line_id = $1`, [F.G2L]);
    expect([Number(hold[0]!.po_id), Number(hold[0]!.po_line_id)]).toEqual([newPo, F.P2]);

    // received per line: P1 70 -> 40, P2 25 -> 55 (the relinked 30 follows its GRN tab's P.o Date)
    const rec = (rs: typeof r.receiptsBefore) => rs.map((x) => [x.poLineId, x.poId, x.received]);
    expect(rec(r.receiptsBefore)).toEqual([[F.P1, F.po, 70], [F.P2, F.po, 25]]);
    expect(rec(r.receiptsAfter)).toEqual([[F.P1, F.po, 40], [F.P2, newPo, 55]]);

    const audit = await query<{ entity: string; entity_id: string; entity_label: string; after_data: Record<string, unknown> }>(
      `SELECT entity, entity_id, entity_label, after_data FROM audit_logs WHERE actor_name = 'FY split 2026 (script)' ORDER BY id`);
    expect(audit.map((a) => [a.entity, Number(a.entity_id), a.entity_label])).toEqual([['purchase_indent', F.indent, 'ZI/T/0001'], ['purchase_order', F.po, 'Z/T/00001']]);
    expect(audit[1]!.after_data).toMatchObject({ splitFrom: F.po, newId: newPo, financialYear: '2026-27', movedLineIds: [F.P2], movedGrnIds: expect.arrayContaining([F.G2, F.G3]) });
    expect((audit[1]!.after_data as { relinkedGrnLineIds: unknown[] }).relinkedGrnLineIds).toEqual([{ grnLineId: F.G2L, grnNo: 'ZG/T/0002', from: F.P1, to: F.P2 }]);
    expect((audit[1]!.after_data as { evidence: { note: string } }).evidence.note).toBe('unit test');

    expect((await query<{ n: string }>('SELECT count(*)::text AS n FROM fms_writeback_queue'))[0]!.n).toBe(fmsBefore);
  });

  it('a second run reports every document "already split" and changes nothing', async () => {
    const before = await snapshot();
    const r = await runFySplit(plan, { apply: true });
    expect(r.outcome).toBe('NOTHING_TO_DO');
    expect(r.documents.map((d) => `${d.kind}:${d.state}`)).toEqual(['INDENT:ALREADY_SPLIT', 'PO:ALREADY_SPLIT']);
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(await snapshot()).toBe(before);
    // and the plan generator now finds nothing to split
    const again = await withTransaction((tx) => buildSplitPlan(tx, grids(), 'test'));
    expect([again.indents.length, again.pos.length, again.aborted.length]).toEqual([0, 0, 0]);
    expect(again.skipped.map((s) => s.reason)).toEqual(['already one ERP header per FY (2025-26, 2026-27)', 'already one ERP header per FY (2025-26, 2026-27)']);
  });
});
