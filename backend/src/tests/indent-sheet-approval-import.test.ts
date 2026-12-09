/**
 * Business-sheet import of NEW indent and PO rows under the owner's HOD-approval rule
 * (2026-11-30, migration 067):
 *   - an imported indent is never HOD-approved by being imported: empty / unverifiable
 *     "Indent Approval" = Pending HOD Approval; only a named, authorised HOD with an approval
 *     date on or after the indent date approves the line (SHEET_VERIFIED);
 *   - "Requested By" is kept as written and linked to a user only on an exact match;
 *   - a sheet PO links to the exact indent LINE (the sheet's Indent qty, then room left),
 *     never by indent number / item alone; a PO on an unapproved line is imported and flagged.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let query: Q;
let closeDb: () => Promise<void>;
let engine: typeof import('../modules/google-sync/engine.js');

const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;
const DEPT = `Sheet Dept ${T}`;
const hodName = `Sheet Hod ${T}`;
const requesterName = `Sheet Requester ${T}`;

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
  const [dept] = await query<{ id: string }>(
    "INSERT INTO lookups (category, code, name, is_active) VALUES ('DEPARTMENT', $1, $2, true) RETURNING id", [`SD-${T}`, DEPT]);
  const [hod] = await query<{ id: string }>(
    "INSERT INTO users (employee_id, employee_name, is_active, department_id, password_hash) VALUES ($1, $2, true, $3, 'not-a-login') RETURNING id", [`SH-${T}`, hodName, dept!.id]);
  await query("UPDATE lookups SET extra = jsonb_build_object('hodUserId', $1::text) WHERE id = $2", [hod!.id, dept!.id]);
  await query("INSERT INTO users (employee_id, employee_name, is_active, password_hash) VALUES ($1, $2, true, 'not-a-login')", [`SR-${T}`, requesterName]);
});

afterAll(async () => { await closeDb?.(); });

describe('sheet import of new indent and PO rows', () => {
  const X = `ZI/${T}X/0001`;
  const Y = `ZI/${T}Y/0001`;
  const HEAD = ['Indent No', 'Date', 'Indent Type', 'Item Code', 'Item Description', 'Indent Qty', 'UOM', 'Department ', 'Requested By', 'Indent Approval', 'Approved Date', 'Status'];
  const indentTab = [
    HEAD,
    [X, '20/11/2026', 'Consumable', `SA-${T}`, `Sheet item A ${T}`, '10', 'NOS', '', `Mr. ${requesterName}`, '', '20/11/2026', ''],
    [X, '20/11/2026', 'Consumable', `SB-${T}`, `Sheet item B ${T}`, '4', 'NOS', '', 'Mr. Nobody Known', 'Approved', '20/11/2026', ''],
    [X, '20/11/2026', 'Consumable', `SA-${T}`, `Sheet item A ${T}`, '10', 'NOS', '', `Mr. ${requesterName}`, '', '20/11/2026', ''],
    [Y, '21/11/2026', 'Consumable', `SC-${T}`, `Sheet item C ${T}`, '5', 'NOS', DEPT, 'Mr. Nobody Known', `Approved by ${hodName}`, '22/11/2026', 'Approved'],
  ];
  const PO_HEAD = ['Po no', 'Date', 'Po type', 'Item Code', 'Item Description', 'Po qty', 'Rate/pc', 'Supplier', 'Indent No', 'Indent qty'];
  const P1 = `Z/${T}P/00001`;
  const P2 = `Z/${T}P/00002`;
  const P3 = `Z/${T}P/00003`;
  const poTab = [
    PO_HEAD,
    [P1, '23/11/2026', 'Standard', `SA-${T}`, `Sheet item A ${T}`, '6', '10', `Sheet supplier ${T}`, X, '10'],
    [P2, '24/11/2026', 'Standard', `SA-${T}`, `Sheet item A ${T}`, '10', '10', `Sheet supplier ${T}`, X, '10'],
    [P3, '24/11/2026', 'Standard', `SC-${T}`, `Sheet item C ${T}`, '5', '10', `Sheet supplier ${T}`, Y, '5'],
  ];
  const reader = async (sheet: string) => (sheet === 'Purchase Indent' ? indentTab : sheet === 'Purchase Order' ? poTab : []);
  let jobId = 0;

  it('imports indents as Pending HOD Approval unless a named authorised HOD approved the line', async () => {
    const res = await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent', 'Purchase Order'], reader });
    jobId = res.jobId;
    const headers = await query<{ indent_no: string; status: string; approved_at: string | null; requester_name: string | null; requester_user_id: string | null }>(
      'SELECT indent_no, status, approved_at, requester_name, requester_user_id FROM purchase_indent_headers WHERE indent_no IN ($1, $2) ORDER BY indent_no', [X, Y]);
    expect(headers.map((h) => h.status)).toEqual(['PENDING_APPROVAL', 'PENDING_APPROVAL']);
    expect(headers.every((h) => h.approved_at === null)).toBe(true);
    expect(headers[0]!.requester_name).toBe(`Mr. ${requesterName}`);
    expect(headers[0]!.requester_user_id).not.toBeNull();
    expect(headers[1]!.requester_user_id).toBeNull(); // "Mr. Nobody Known" kept as written, not guessed
    const lines = await query<{ indent_no: string; line_no: number; approval_state: string; approval_evidence: string; approved_qty: string }>(
      `SELECT v.indent_no, v.line_no, v.approval_state, v.approval_evidence, v.approved_qty FROM v_indent_line_balance v
        WHERE v.indent_no IN ($1, $2) ORDER BY v.indent_no, v.line_no`, [X, Y]);
    expect(lines.map((l) => [l.indent_no, l.line_no, l.approval_state])).toEqual([
      [X, 1, 'PENDING_HOD'], [X, 2, 'PENDING_HOD'], [X, 3, 'PENDING_HOD'], [Y, 1, 'APPROVED'],
    ]);
    expect(lines[3]!.approval_evidence).toBe('SHEET_VERIFIED');
    expect(Number(lines[3]!.approved_qty)).toBe(5);
    const hist = await query<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM indent_line_approvals a JOIN purchase_indent_headers h ON h.id = a.indent_id WHERE h.indent_no IN ($1, $2) AND a.source = 'GOOGLE_SYNC'", [X, Y]);
    expect(hist[0]!.n).toBe('4');
  });

  it('links each sheet PO row to the exact indent line and flags POs on unapproved lines', async () => {
    const links = await query<{ po_no: string; indent_no: string; line_no: number; consumed: string }>(
      `SELECT s.po_no, s.indent_no, s.indent_line_no AS line_no, s.consumed_qty AS consumed FROM v_po_line_sources s
        WHERE s.po_no IN ($1, $2, $3) ORDER BY s.po_no`, [P1, P2, P3]);
    // P1 (6 of 10) takes line 1; P2 (10) no longer fits line 1 (4 left), so it takes the identical line 3.
    expect(links.map((l) => [l.po_no, l.indent_no, l.line_no, l.consumed])).toEqual([
      [P1, X, 1, '6.0000'], [P2, X, 3, '10.0000'], [P3, Y, 1, '5.0000'],
    ]);
    const flagged = await query<{ business_key: string }>(
      "SELECT business_key FROM google_sync_errors WHERE job_id = $1 AND error_code = 'PO_AGAINST_UNAPPROVED_INDENT' ORDER BY business_key", [jobId]);
    expect(flagged.map((f) => f.business_key.split(' / ')[0])).toEqual([P1, P2]);
    const exceptions = await query<{ po_no: string; exception_code: string }>(
      'SELECT po_no, exception_code FROM v_po_unapproved_indent_sources WHERE po_no IN ($1, $2, $3) ORDER BY po_no', [P1, P2, P3]);
    expect(exceptions).toEqual([
      { po_no: P1, exception_code: 'INDENT_LINE_NOT_APPROVED' },
      { po_no: P2, exception_code: 'INDENT_LINE_NOT_APPROVED' },
    ]);
    // The verified line is ordered in full and complete; the others wait for their HOD.
    const y = await query<{ pending_po_qty: string; line_complete: boolean }>(
      'SELECT pending_po_qty, line_complete FROM v_indent_line_balance WHERE indent_no = $1', [Y]);
    expect(Number(y[0]!.pending_po_qty)).toBe(0);
    expect(y[0]!.line_complete).toBe(true);
  });

  it('a second run imports nothing again', async () => {
    const count = async () => (await query<{ n: string }>(
      `SELECT (SELECT COUNT(*) FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id WHERE h.indent_no IN ($1, $2))
            + (SELECT COUNT(*) FROM po_indent_sources s JOIN purchase_order_lines pl ON pl.id = s.po_line_id JOIN purchase_order_headers p ON p.id = pl.po_id WHERE p.po_no LIKE $3) AS n`,
      [X, Y, `Z/${T}P/%`]))[0]!.n;
    const before = await count();
    await engine.runSync({ trigger: 'MANUAL', sheets: ['Purchase Indent', 'Purchase Order'], reader });
    expect(await count()).toBe(before);
  });
});
