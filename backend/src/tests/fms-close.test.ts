/**
 * Purchase FMS column BE "Pending Order" = CLOSE (owner directive 3-Dec-2026, p7/close, migrations 115-116).
 * Synthetic grids through the injected reader: close, default HOD approval, idempotency, reopen, sanity guard,
 * zero-padding match, duplicate item lines, the per-run cap, and the admin API.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>;
type Row = [indentNo: string, qty: number | string, itemCode: string, be: string];

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let svc: typeof import('../modules/fms-close/service.js');
let rdr: typeof import('../modules/fms-close/reader.js');

let departmentId = 0;
let indentTypeId = 0;
let supplierId = 0;
const items: Record<string, number> = {};
const P = `T${crypto.randomBytes(2).toString('hex').toUpperCase()}`; // series unique to this run
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

function grid(rows: Row[], header = 'Pending Purchase Order') {
  return {
    indentCols: rows.map((r) => [r[0], String(r[1]), r[2], `Desc ${r[2]}`]),
    beCol: [[''], [''], [''], [''], [''], [header], ...rows.map((r) => [r[3]])],
  };
}
const reader = (rows: Row[], header?: string) => ({ read: async () => grid(rows, header) });
const run = (rows: Row[], extra: Record<string, unknown> = {}) =>
  svc.runFmsClose({ reader: reader(rows), spreadsheetId: 'TEST', trigger: 'BENCH', ...extra });

async function indent(no: string, status: 'APPROVED' | 'PENDING_APPROVAL', lines: Array<[code: string, qty: number]>): Promise<{ id: number; lines: number[] }> {
  const [h] = await query<Json>(
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, status, approved_at, department_id, indent_type_id, required_by_date)
     VALUES ($1, '2026-11-01', $2, $3, $4, $5, '2026-12-31') RETURNING id`,
    [no, status, status === 'APPROVED' ? '2026-11-01' : null, departmentId, indentTypeId],
  );
  const ids: number[] = [];
  let n = 0;
  for (const [code, qty] of lines) {
    n += 1;
    const [l] = await query<Json>(
      `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, department_id, required_by_date)
       SELECT $1, $2, i.id, i.item_code, i.item_description, $3, $4, '2026-12-31' FROM items i WHERE i.id = $5 RETURNING id`,
      [Number(h.id), n, qty, departmentId, items[code]],
    );
    ids.push(Number(l.id));
  }
  return { id: Number(h.id), lines: ids };
}

async function order(indentId: number, lineId: number, code: string, qty: number): Promise<void> {
  const [po] = await query<Json>(
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status, delivery_date)
     VALUES ($1, '2026-11-05', $2, 'INDENT', 'OPEN', '2026-11-20') RETURNING id`,
    [`Z/${P}/${crypto.randomBytes(3).toString('hex')}`, supplierId],
  );
  const [l] = await query<Json>(
    `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, rate)
     SELECT $1, 1, i.id, i.item_code, i.item_description, $2, 10 FROM items i WHERE i.id = $3 RETURNING id`,
    [Number(po.id), qty, items[code]],
  );
  await query('INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, $4)',
    [Number(l.id), lineId, indentId, qty]);
}

const line = async (id: number) => (await query<Json>(
  `SELECT v.*, il.closed_reason, il.closed_by, il.closed_at, il.approval_status, il.approval_authority, il.approval_reason,
          il.approval_decided_by, il.approval_source, h.status AS header_status
     FROM v_indent_line_balance v JOIN purchase_indent_lines il ON il.id = v.indent_line_id
     JOIN purchase_indent_headers h ON h.id = v.indent_id WHERE v.indent_line_id = $1`, [id]))[0]!;

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  app = await createApp();
  svc = await import('../modules/fms-close/service.js');
  rdr = await import('../modules/fms-close/reader.js');
  const r = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  adminToken = r.body.data.accessToken as string;

  const [dept] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', $1, $2, true) RETURNING id", [`D-${P}`, `Dept ${P}`]);
  departmentId = Number(dept.id);
  const [it] = await query<Json>("INSERT INTO lookups (category, code, name, is_active) VALUES ('INDENT_TYPE', $1, $2, true) RETURNING id", [`IT-${P}`, `Type ${P}`]);
  indentTypeId = Number(it.id);
  const [uom] = await query<Json>("SELECT id FROM lookups WHERE category = 'UOM' LIMIT 1");
  const [s] = await query<Json>(
    `INSERT INTO suppliers (supplier_code, supplier_name, verification_status, origin, is_active, gst_no)
     VALUES ($1, $2, 'VERIFIED', 'MASTER', true, '24ABCDE1234F1Z5') RETURNING id`, [`S-${P}`, `Supplier ${P}`]);
  supplierId = Number(s.id);
  for (const code of ['A', 'B', 'C', 'D']) {
    const [i] = await query<Json>(
      `INSERT INTO items (item_code, item_description, indent_type_id, indent_type_source, uom_id, is_active) VALUES ($1, $2, $3, 'SHEET', $4, true) RETURNING id`,
      [`${P}-${code}`, `Item ${code}`, indentTypeId, Number(uom.id)],
    );
    items[code] = Number(i.id);
  }
}, 120_000);

afterAll(async () => { await closeDb?.(); });

const code = (c: string) => `${P}-${c}`;

describe('migration 115-116', () => {
  it('ships the worker switched OFF and allows the SYSTEM_DEFAULT authority', async () => {
    const [s] = await query<Json>("SELECT value FROM app_settings WHERE key = 'fms_close.enabled'");
    expect(s.value).toBe(false);
    const defs = await query<Json>(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname IN ('chk_indent_line_approval_authority', 'chk_indent_approval_authority')`,
    );
    expect(defs).toHaveLength(2);
    for (const d of defs) {
      expect(d.d).toContain('SYSTEM_DEFAULT');
      expect(d.d).toContain('DEPARTMENT_HOD');
    }
  });
});

describe('Purchase FMS column BE = CLOSE', () => {
  it('a dry run changes nothing; the run closes an approved open line like the ERP short-close and it leaves Pending for PO', async () => {
    const ind = await indent(`ZI/${P}/0001`, 'APPROVED', [['A', 10], ['B', 5]]);
    expect((await line(ind.lines[0]!)).is_eligible_for_po).toBe(true);
    const rows: Row[] = [[`ZI/${P}/0001`, 10, code('A'), 'CLOSE'], [`ZI/${P}/0001`, 5, code('B'), '']];
    const dry = await run(rows, { dryRun: true });
    expect(dry.status).toBe('OK');
    expect(dry.counts.closedNow).toBe(1);
    expect(dry.changes.map((c) => c.indentLineId)).toEqual([ind.lines[0]]);
    expect((await line(ind.lines[0]!)).is_closed).toBe(false);

    const r = await run(rows);
    expect(r.counts).toMatchObject({ closeRows: 1, matched: 1, closedNow: 1, approvedNow: 0, reopenedNow: 0 });
    const a = await line(ind.lines[0]!);
    expect(a.is_closed).toBe(true);
    expect(a.closed_reason).toBe(svc.FMS_CLOSE_REASON);
    expect(a.closed_by).toBeNull();
    expect(a.closed_at).not.toBeNull();
    expect(a.is_eligible_for_po).toBe(false);
    expect(a.line_status).toBe('CLOSED');
    const b = await line(ind.lines[1]!);
    expect(b.is_closed).toBe(false);
    expect(b.is_eligible_for_po).toBe(true);
    expect(b.header_status).toBe('APPROVED');

    const hist = await query<Json>('SELECT action, actor_user_id, source, run_id, qty FROM indent_line_approvals WHERE indent_line_id = $1', [ind.lines[0]]);
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ action: 'SHORT_CLOSE', actor_user_id: null, source: 'GOOGLE_SYNC' });
    expect(Number(hist[0]!.qty)).toBe(10);
    expect(String(hist[0]!.run_id)).toMatch(/^FMS_CLOSE:/);
    const audits = await query<Json>("SELECT action, source FROM audit_logs WHERE entity = 'purchase_indent_line' AND entity_id = $1", [String(ind.lines[0])]);
    expect(audits).toEqual([{ action: 'CLOSE', source: 'SYSTEM' }]);
    // The pending-for-PO list (indent routes) reads v_indent_line_balance.is_eligible_for_po.
    const pending = await request(app).get(api(`/indents/eligible-lines?indentId=${ind.id}`)).set(auth(adminToken));
    expect(pending.status, JSON.stringify(pending.body)).toBe(200);
    expect((pending.body.data as Json[]).map((x) => Number(x.indent_line_id))).toEqual([ind.lines[1]]);
  });

  it('closing the last awaiting line of an indent approves it by default (no user, SYSTEM_DEFAULT)', async () => {
    const one = await indent(`ZI/${P}/0002`, 'PENDING_APPROVAL', [['A', 4]]);
    const two = await indent(`ZI/${P}/0003`, 'PENDING_APPROVAL', [['A', 3], ['B', 6]]);
    const r = await run([
      [`ZI/${P}/0002`, 4, code('A'), 'CLOSE'],
      [`ZI/${P}/0003`, 3, code('A'), 'Close'],
      [`ZI/${P}/0003`, 6, code('B'), ''],
    ]);
    expect(r.counts).toMatchObject({ closedNow: 2, approvedNow: 2 });
    const a = await line(one.lines[0]!);
    expect(a).toMatchObject({
      is_closed: true, approval_status: 'APPROVED', approval_authority: 'SYSTEM_DEFAULT', approval_decided_by: null,
      approval_reason: svc.FMS_APPROVAL_REASON, approval_source: 'FMS_CLOSE', approval_state: 'APPROVED', approval_evidence: 'LINE_DECISION',
    });
    // Every line decided -> the indent is APPROVED by the system, then complete -> CLOSED (as the ERP settles it).
    expect(a.header_status).toBe('CLOSED');
    const [ap] = await query<Json>('SELECT action, actor_user_id, authority, reason FROM indent_approvals WHERE indent_id = $1', [one.id]);
    expect(ap).toMatchObject({ action: 'APPROVE', actor_user_id: null, authority: 'SYSTEM_DEFAULT', reason: svc.FMS_APPROVAL_REASON });
    // A second line still awaits its HOD: the indent stays PENDING_APPROVAL and that line is not approved.
    const t1 = await line(two.lines[0]!);
    const t2 = await line(two.lines[1]!);
    expect(t1).toMatchObject({ is_closed: true, approval_status: 'APPROVED', header_status: 'PENDING_APPROVAL' });
    expect(t2).toMatchObject({ is_closed: false, approval_status: null, approval_state: 'PENDING_HOD' });
    expect(await query('SELECT 1 FROM indent_approvals WHERE indent_id = $1', [two.id])).toHaveLength(0);
  });

  it('is idempotent: the same sheet again changes nothing', async () => {
    const rows: Row[] = [
      [`ZI/${P}/0001`, 10, code('A'), 'CLOSE'], [`ZI/${P}/0001`, 5, code('B'), ''],
      [`ZI/${P}/0002`, 4, code('A'), 'CLOSE'], [`ZI/${P}/0003`, 3, code('A'), 'CLOSE'], [`ZI/${P}/0003`, 6, code('B'), ''],
    ];
    const before = await query<Json>('SELECT COUNT(*)::int AS n FROM indent_line_approvals');
    const r = await run(rows);
    expect(r.counts).toMatchObject({ closedNow: 0, approvedNow: 0, reopenedNow: 0, alreadyClosed: 3, alreadyClosedByFms: 3 });
    expect(r.changes).toHaveLength(0);
    expect(await query<Json>('SELECT COUNT(*)::int AS n FROM indent_line_approvals')).toEqual(before);
  });

  it('reopens a line it closed once CLOSE is removed (approval stays); never a line a person closed', async () => {
    const ind = await indent(`ZI/${P}/0004`, 'APPROVED', [['A', 8], ['B', 2]]);
    await query(`UPDATE purchase_indent_lines SET is_closed = TRUE, closed_reason = 'Not needed', closed_at = now(), closed_by = 1 WHERE id = $1`, [ind.lines[1]]);
    await run([[`ZI/${P}/0004`, 8, code('A'), 'CLOSE'], [`ZI/${P}/0004`, 2, code('B'), 'CLOSE']]);
    expect((await line(ind.lines[0]!)).is_closed).toBe(true);
    expect(await line(ind.lines[1]!)).toMatchObject({ closed_reason: 'Not needed' });

    const r = await run([[`ZI/${P}/0004`, 8, code('A'), ''], [`ZI/${P}/0004`, 2, code('B'), '']]);
    expect(r.counts.reopenedNow).toBe(1);
    const a = await line(ind.lines[0]!);
    expect(a).toMatchObject({ is_closed: false, closed_reason: null, closed_by: null, closed_at: null, is_eligible_for_po: true, header_status: 'APPROVED' });
    expect(await line(ind.lines[1]!)).toMatchObject({ is_closed: true, closed_reason: 'Not needed' });
    const audits = await query<Json>("SELECT action FROM audit_logs WHERE entity = 'purchase_indent_line' AND entity_id = $1 ORDER BY id", [String(ind.lines[0])]);
    expect(audits.map((x) => x.action)).toEqual(['CLOSE', 'REOPEN']);

    // The approval given by default stays when the line reopens.
    const one = await indent(`ZI/${P}/0005`, 'PENDING_APPROVAL', [['C', 4], ['D', 1]]);
    await run([[`ZI/${P}/0005`, 4, code('C'), 'CLOSE'], [`ZI/${P}/0005`, 1, code('D'), '']]);
    await run([[`ZI/${P}/0005`, 4, code('C'), ''], [`ZI/${P}/0005`, 1, code('D'), '']]);
    expect(await line(one.lines[0]!)).toMatchObject({ is_closed: false, approval_status: 'APPROVED', approval_authority: 'SYSTEM_DEFAULT' });

    // A partial sheet (row missing altogether) never reopens anything.
    await run([[`ZI/${P}/0004`, 8, code('A'), 'CLOSE']]);
    const r2 = await run([[`ZI/${P}/0001`, 5, code('B'), '']]);
    expect(r2.counts.reopenedNow).toBe(0);
    expect(r2.counts.fmsClosedNotInSheet).toBeGreaterThan(0);
    expect((await line(ind.lines[0]!)).is_closed).toBe(true);
  });

  it('counts fully ordered, not found and not-open rows without changing them', async () => {
    const ind = await indent(`ZI/${P}/0006`, 'APPROVED', [['A', 5], ['B', 5]]);
    await order(ind.id, ind.lines[0]!, 'A', 5);
    const can = await indent(`ZI/${P}/0007`, 'APPROVED', [['A', 1]]);
    await query(`UPDATE purchase_indent_headers SET status = 'CANCELLED' WHERE id = $1`, [can.id]);
    const r = await run([
      [`ZI/${P}/0006`, 5, code('A'), 'CLOSE'],
      [`ZI/${P}/0006`, 5, code('C'), 'CLOSE'],
      [`ZI/${P}/9999`, 5, code('A'), 'CLOSE'],
      [`ZI/${P}/0007`, 1, code('A'), 'CLOSE'],
    ]);
    expect(r.counts).toMatchObject({ closedNow: 0, fullyOrdered: 1, lineNotFound: 1, indentNotFound: 1, notOpen: 1 });
    expect((await line(ind.lines[0]!)).is_closed).toBe(false);
  });

  it('an indent closed automatically: the CLOSE line is closed and the indent status stays; a person-closed indent is untouched', async () => {
    const auto = await indent(`ZI/${P}/0010`, 'APPROVED', [['A', 6], ['B', 2]]);
    await query(`UPDATE purchase_indent_headers SET status = 'CLOSED', closed_at = now(), close_reason = 'All lines complete' WHERE id = $1`, [auto.id]);
    const byUser = await indent(`ZI/${P}/0011`, 'APPROVED', [['A', 6]]);
    await query(`UPDATE purchase_indent_headers SET status = 'CLOSED', closed_at = now(), closed_by = 1, close_reason = 'Done' WHERE id = $1`, [byUser.id]);
    const rows: Row[] = [[`ZI/${P}/0010`, 6, code('A'), 'CLOSE'], [`ZI/${P}/0010`, 2, code('B'), ''], [`ZI/${P}/0011`, 6, code('A'), 'CLOSE']];
    const r = await run(rows);
    expect(r.counts).toMatchObject({ closedNow: 1, closedInClosedIndent: 1, notOpen: 1 });
    expect(await line(auto.lines[0]!)).toMatchObject({ is_closed: true, closed_reason: svc.FMS_CLOSE_REASON_CLOSED_INDENT, header_status: 'CLOSED' });
    expect(await line(auto.lines[1]!)).toMatchObject({ is_closed: false, header_status: 'CLOSED', is_eligible_for_po: false });
    expect(await line(byUser.lines[0]!)).toMatchObject({ is_closed: false, header_status: 'CLOSED' });
    // Reopen: the line opens again, the indent stays CLOSED exactly as before the close.
    const r2 = await run([[`ZI/${P}/0010`, 6, code('A'), ''], [`ZI/${P}/0010`, 2, code('B'), '']]);
    expect(r2.counts.reopenedNow).toBe(1);
    expect(await line(auto.lines[0]!)).toMatchObject({ is_closed: false, header_status: 'CLOSED' });
  });

  it('matches indent numbers whatever their zero padding', async () => {
    const ind = await indent(`ZI/${P}/1070`, 'APPROVED', [['A', 2]]);
    const r = await run([[`ZI/${P}/01070`, 2, code('A'), 'close']]);
    expect(r.counts.closedNow).toBe(1);
    expect((await line(ind.lines[0]!)).is_closed).toBe(true);
    expect(rdr.normalizeDocNo('zi/ai/01070')).toBe(rdr.normalizeDocNo('ZI/AI/1070'));
  });

  it('several lines of one item: equal indent quantity first, then order of occurrence', async () => {
    const ind = await indent(`ZI/${P}/0008`, 'APPROVED', [['A', 5], ['A', 7], ['A', 9]]);
    const r = await run([
      [`ZI/${P}/0008`, 9, code('A'), ''],
      [`ZI/${P}/0008`, 7, code('A'), 'CLOSE'],
      [`ZI/${P}/0008`, 4, code('A'), ''], // no equal qty left -> the first unassigned line (qty 5)
    ]);
    expect(r.counts.closedNow).toBe(1);
    expect((await line(ind.lines[1]!)).is_closed).toBe(true);
    expect((await line(ind.lines[0]!)).is_closed).toBe(false);
    expect((await line(ind.lines[2]!)).is_closed).toBe(false);
  });

  it('a duplicated sheet row of one ERP line: the extra row is "line not found" and a CLOSE on either keeps the line closed', async () => {
    const ind = await indent(`ZI/${P}/0012`, 'APPROVED', [['B', 1]]);
    const r = await run([[`ZI/${P}/0012`, 1, code('B'), 'CLOSE'], [`ZI/${P}/0012`, 1, code('B'), '']]);
    expect(r.counts).toMatchObject({ closedNow: 1, lineNotFound: 0 });
    const r2 = await run([[`ZI/${P}/0012`, 1, code('B'), ''], [`ZI/${P}/0012`, 1, code('B'), 'CLOSE']]);
    expect(r2.counts).toMatchObject({ reopenedNow: 0, lineNotFound: 1 });
    expect((await line(ind.lines[0]!)).is_closed).toBe(true);
  });

  it('does at most the cap per run and the rest on the next run', async () => {
    const ind = await indent(`ZI/${P}/0009`, 'APPROVED', [['A', 1], ['B', 1], ['C', 1]]);
    const rows: Row[] = [[`ZI/${P}/0009`, 1, code('A'), 'CLOSE'], [`ZI/${P}/0009`, 1, code('B'), 'CLOSE'], [`ZI/${P}/0009`, 1, code('C'), 'CLOSE']];
    const r = await run(rows, { maxChanges: 2 });
    expect(r.capped).toBe(true);
    expect(r.counts).toMatchObject({ closedNow: 2, deferredByCap: 1 });
    const r2 = await run(rows, { maxChanges: 2 });
    expect(r2.capped).toBe(false);
    expect(r2.counts.closedNow).toBe(1);
    for (const id of ind.lines) expect((await line(id)).is_closed).toBe(true);
    expect(svc.MAX_CHANGES).toBe(300);
  });
});

describe('sanity guard: a doubtful read changes nothing', () => {
  let seq = 500;
  const guarded = async (make: (no: string) => ReturnType<typeof grid>) => {
    seq += 1;
    const no = `ZI/${P}/0${seq}`;
    const ind = await indent(no, 'APPROVED', [['D', 3]]);
    const r = await svc.runFmsClose({ reader: { read: async () => make(no) }, spreadsheetId: 'TEST', trigger: 'BENCH' });
    expect(r.status).toBe('BLOCKED');
    expect(r.warning).toBeTruthy();
    expect(r.changes).toHaveLength(0);
    expect((await line(ind.lines[0]!)).is_closed).toBe(false);
  };
  it('column BE header does not say Pending', async () => {
    await guarded((no) => grid([[no, 3, code('D'), 'CLOSE']], 'Remarks'));
  });
  it('#REF! / Loading... cells', async () => {
    await guarded((no) => grid([[no, 3, code('D'), 'CLOSE'], ['#REF!', 1, code('A'), '']]));
    await guarded((no) => grid([[no, 3, code('D'), 'CLOSE'], ['x', 1, code('A'), 'Loading...']]));
  });
  it('column D mostly empty', async () => {
    await guarded((no) => grid([[no, 3, code('D'), 'CLOSE'], ['', 1, code('A'), ''], ['', 1, code('B'), ''], ['', 1, code('C'), '']]));
  });
  it('parses the saved full-tab layout (A1:BE) the same way', () => {
    const rows: unknown[][] = Array.from({ length: 8 }, () => Array(57).fill(''));
    rows[5]![56] = 'Pending Purchase Order';
    rows[6]!.splice(3, 4, 'ZI/X/0001', '4', 'ITM', 'Item');
    rows[6]![56] = 'CLOSE';
    rows[7]!.splice(3, 4, 'ZI/X/0002', '1', 'ITM2', 'Item 2');
    const p = rdr.parseFmsGrid(rdr.gridFromFullSheet(rows as never));
    expect(p.warning).toBeNull();
    expect(p.rows.map((r) => [r.row, r.indentNo, r.indentQty, r.itemCode, r.close])).toEqual([
      [7, 'ZI/X/0001', 4, 'ITM', true], [8, 'ZI/X/0002', 1, 'ITM2', false],
    ]);
    expect(p.distinctBe).toEqual({ CLOSE: 1 });
    expect(rdr.isCloseMark(' Closed ')).toBe(true);
    expect(rdr.isCloseMark('Closing')).toBe(false);
  });
});

describe('admin API', () => {
  it('status, dry run, enable / disable (sync.admin), audited', async () => {
    rdr.setFmsCloseReaderForTests(reader([[`ZI/${P}/0001`, 5, code('B'), 'CLOSE']]));
    try {
      const st = await request(app).get(api('/google-sync/fms-close/status')).set(auth(adminToken));
      expect(st.status, JSON.stringify(st.body)).toBe(200);
      expect(st.body.data.enabled).toBe(false);
      expect(Array.isArray(st.body.data.recentChanges)).toBe(true);
      expect(st.body.data.closedByFmsNow).toBeGreaterThan(0);

      const dry = await request(app).post(api('/google-sync/fms-close/run-now')).set(auth(adminToken)).send({ dryRun: true });
      expect(dry.status, JSON.stringify(dry.body)).toBe(200);
      expect(dry.body.data.dryRun).toBe(true);
      expect(dry.body.data.counts.closedNow).toBe(1);
      const [b] = await query<Json>(`SELECT il.is_closed FROM purchase_indent_lines il JOIN purchase_indent_headers h ON h.id = il.indent_id
                                      WHERE h.indent_no = $1 AND il.item_code = $2`, [`ZI/${P}/0001`, code('B')]);
      expect(b!.is_closed).toBe(false);

      const on = await request(app).post(api('/google-sync/fms-close/enable')).set(auth(adminToken)).send({});
      expect(on.status).toBe(200);
      expect((await query<Json>("SELECT value FROM app_settings WHERE key = 'fms_close.enabled'"))[0]!.value).toBe(true);
      const off = await request(app).post(api('/google-sync/fms-close/disable')).set(auth(adminToken)).send({});
      expect(off.status).toBe(200);
      expect((await query<Json>("SELECT value FROM app_settings WHERE key = 'fms_close.enabled'"))[0]!.value).toBe(false);
      const logs = await query<Json>("SELECT action FROM audit_logs WHERE entity_label = 'fms_close.enabled'");
      expect(logs.length).toBeGreaterThanOrEqual(2);
      const anon = await request(app).get(api('/google-sync/fms-close/status'));
      expect(anon.status).toBe(401);
    } finally {
      rdr.setFmsCloseReaderForTests(null);
    }
  });
});
