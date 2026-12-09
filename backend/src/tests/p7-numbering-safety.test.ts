/**
 * Numbering safety (owner directive 2/3-Dec-2026, "Final Critical Fixes": numbers must be
 * generated without any problem). Formats and widths are unchanged; what is tested:
 *
 *   1. Daily series (REQ-/ISS-/DIR-/ADJ-/ITXN-YYYYMMDD-NNNN): the counter row is not the only
 *      record of what was issued. A counter deleted or reset below numbers that documents hold
 *      (migration 071 deleted requisitions with their counters; REQ-20261130-0001 was then
 *      issued twice) skips every number that exists, in any zero padding.
 *   2. Permanent series (ZI/<T>/, Z/<T>/, ZG/<T>/): existence and the highest number are
 *      compared the way the sheet sync compares numbers (trimmed, upper case, digits counted
 *      numerically), the register's width is kept for the new number.
 *   3. A search that finds only taken numbers throws a clear 409 instead of returning one.
 *   4. Parallel reservations get distinct numbers.
 *
 * The integration files share one database: every series and date here is unique to the run.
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
let adminId = 0;

const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const stamp = Date.now();
const T = `${L[stamp % 26]}${L[Math.floor(stamp / 26) % 26]}${L[Math.floor(stamp / 676) % 26]}`;

/** A local date far from real data, unique to this run; `k` days apart from the base. */
const base = new Date(2080 + (Math.floor(stamp / 1000) % 40), Math.floor(stamp / 7) % 12, 1 + (stamp % 20));
const day = (k: number) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + k);
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const pk = (d: Date) => ymd(d).replace(/-/g, '');

type Daily = 'REQUISITION' | 'ISSUE_SLIP' | 'DIRECT_ISSUE' | 'STOCK_ADJUSTMENT' | 'INVENTORY_TXN';
const nextDaily = (type: Daily, d: Date) => withTransaction((tx) => numbering.nextDocumentNumber(tx, type, d));
const peekDaily = (type: Daily, d: Date) => withTransaction((tx) => numbering.peekDocumentNumber(tx, type, d));
const nextPerm = (type: 'INDENT' | 'PO' | 'GRN', prefix: string) =>
  withTransaction((tx) => numbering.nextPermanentDocumentNumber(tx, type, prefix));

async function requisition(no: string, d: Date): Promise<number> {
  const rows = await query<{ id: string }>(
    `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, created_by)
     VALUES ($1, $2, $3, $3) RETURNING id`,
    [no, ymd(d), adminId],
  );
  return Number(rows[0]!.id);
}
async function setCounter(type: string, d: Date, nextValue: number | null) {
  if (nextValue === null) {
    await query(`DELETE FROM document_sequences WHERE doc_type = $1 AND period_key = $2`, [type, pk(d)]);
  } else {
    await query(`UPDATE document_sequences SET next_value = $3 WHERE doc_type = $1 AND period_key = $2`, [type, pk(d), nextValue]);
  }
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
  withTransaction = db.withTransaction as never;
  numbering = await import('../domain/numbering.js');
  adminId = Number((await query<{ id: string }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
});

afterAll(async () => { await closeDb?.(); });

describe('daily series never repeat a number a document holds', () => {
  it('a counter deleted below existing requisitions skips them (the REQ-20261130-0001 incident)', async () => {
    const d = day(0);
    const p = `REQ-${pk(d)}-`;
    for (const n of ['0001', '0002', '0003']) await requisition(`${p}${n}`, d);
    await setCounter('REQUISITION', d, null); // as migration 071 deleted the counters
    expect(await peekDaily('REQUISITION', d)).toBe(`${p}0004`);
    expect(await nextDaily('REQUISITION', d)).toBe(`${p}0004`);
    expect(await nextDaily('REQUISITION', d)).toBe(`${p}0005`);
  });

  it('a counter reset below an existing number steps over it, and over a gap-holder further on', async () => {
    const d = day(1);
    const p = `REQ-${pk(d)}-`;
    expect(await nextDaily('REQUISITION', d)).toBe(`${p}0001`);
    await requisition(`${p}0001`, d);
    await requisition(`${p}0002`, d); // e.g. imported from the sheet after the counter moved
    await requisition(`${p}0004`, d);
    // Counter at 2 (below 0002 and 0004): the first collision jumps past the highest (0004).
    expect(await nextDaily('REQUISITION', d)).toBe(`${p}0005`);
    await requisition(`${p}0005`, d);
    await requisition(`${p}0007`, d);
    await setCounter('REQUISITION', d, 6); // 0006 is free: a free number below the highest is still used
    expect(await nextDaily('REQUISITION', d)).toBe(`${p}0006`);
    await requisition(`${p}0006`, d);
    expect(await nextDaily('REQUISITION', d)).toBe(`${p}0008`); // counter now 7, which exists
  });

  it('a number held with other zero padding is skipped; the new number keeps the 4-digit format', async () => {
    const d = day(2);
    const p = `REQ-${pk(d)}-`;
    await requisition(`${p}1`, d);
    await requisition(`${p}00002`, d);
    expect(await nextDaily('REQUISITION', d)).toBe(`${p}0003`);
  });

  it('issue slips are checked against requisition_issues', async () => {
    const d = day(3);
    const reqId = await requisition(`REQ-${pk(d)}-0001`, d);
    const p = `ISS-${pk(d)}-`;
    await query(`INSERT INTO requisition_issues (issue_slip_no, requisition_id, issue_date) VALUES ($1, $2, $3)`, [`${p}0001`, reqId, ymd(d)]);
    expect(await nextDaily('ISSUE_SLIP', d)).toBe(`${p}0002`);
  });

  it('every daily kind reads its owning table (a new day starts at 0001)', async () => {
    const d = day(4);
    expect(await nextDaily('DIRECT_ISSUE', d)).toBe(`DIR-${pk(d)}-0001`);
    expect(await nextDaily('STOCK_ADJUSTMENT', d)).toBe(`ADJ-${pk(d)}-0001`);
    expect(await nextDaily('INVENTORY_TXN', d)).toBe(`ITXN-${pk(d)}-0001`);
    expect(await nextDaily('ISSUE_SLIP', d)).toBe(`ISS-${pk(d)}-0001`);
    expect(await nextDaily('REQUISITION', d)).toBe(`REQ-${pk(d)}-0001`);
  });

  it('parallel creates get distinct numbers, also after the counter was deleted below existing ones', async () => {
    const d = day(5);
    const p = `REQ-${pk(d)}-`;
    for (const n of ['0001', '0002']) await requisition(`${p}${n}`, d);
    await setCounter('REQUISITION', d, null);
    const create = () => withTransaction(async (tx) => {
      const no = await numbering.nextDocumentNumber(tx as never, 'REQUISITION', d);
      await (tx as unknown as { query: (s: string, p: unknown[]) => Promise<unknown> }).query(
        `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, created_by) VALUES ($1, $2, $3, $3)`,
        [no, ymd(d), adminId],
      );
      return no;
    });
    const got = await Promise.all(Array.from({ length: 6 }, create));
    expect(new Set(got).size).toBe(6);
    expect([...got].sort()).toEqual(['0003', '0004', '0005', '0006', '0007', '0008'].map((n) => `${p}${n}`));
  });
});

describe('job-work numbers (FY series) never repeat a number a document holds', () => {
  it('a counter behind or deleted below existing challans steps over them', async () => {
    const { nextJobWorkNumber, financialYearOf } = await import('../modules/job-work/service.js');
    const d = ymd(day(6));
    const fy = financialYearOf(d);
    const next = () => withTransaction((tx) => nextJobWorkNumber(tx as never, 'JW_CONV', d));
    const held: string[] = [];
    const challan = async (no: string) => {
      await query(`INSERT INTO jw_conversion_outward (challan_no, outward_date, vendor_name, item_name) VALUES ($1, $2, 'Test vendor', 'Test item')`, [no, d]);
      held.push(no);
    };
    const first = await next();
    const m = /^(.*\/)(\d+)$/.exec(first)!;
    const fmt = (v: number) => `${m[1]}${String(v).padStart(m[2]!.length, '0')}`;
    const k = Number(m[2]);
    await challan(first);
    await challan(fmt(k + 1)); // held by a document the counter does not know about
    expect(await next()).toBe(fmt(k + 2));
    await challan(fmt(k + 2));
    await query(`DELETE FROM document_sequences WHERE doc_type = 'JW_CONV' AND period_key = $1`, [fy]);
    const again = await next();
    expect(again).toMatch(/^.+\/\d{4}-\d{2}\/\d{4,}$/);
    expect(held).not.toContain(again);
  });
});

describe('permanent series compare numbers as the sheet sync does', () => {
  async function indent(no: string) {
    await query(`INSERT INTO purchase_indent_headers (indent_no, indent_date, status, created_by) VALUES ($1, CURRENT_DATE, 'APPROVED', $2)`, [no, adminId]);
  }

  it('a number held with other padding, letter case or stray spaces is never issued again; the register width is kept', async () => {
    const p = `ZI/${T}W/`;
    await indent(`${p}0001`);
    await indent(`${p}0002`);
    await indent(`${p}00003`); // other padding (as ZI/AI/1070 vs ZI/AI/01070)
    expect(await nextPerm('INDENT', p)).toBe(`${p}0004`);
    await indent(` ${p.toLowerCase()}0005 `); // as typed into the sheet; the sync reads it as ${p}5
    expect(await nextPerm('INDENT', p)).toBe(`${p}0006`);
  });

  it('a counter behind the series continues above its highest number (numeric, not string order)', async () => {
    const p = `ZI/${T}V/`;
    await indent(`${p}0997`);
    await indent(`${p}0998`); // the register's width (most common) stays 4 digits
    await indent(`${p}01000`); // string order would put this below 0998
    expect(await nextPerm('INDENT', p)).toBe(`${p}1001`);
  });

  it('parallel reservations in one permanent series get distinct numbers', async () => {
    const p = `ZG/${T}X/`;
    const got = await Promise.all(Array.from({ length: 5 }, () => nextPerm('GRN', p)));
    expect(new Set(got).size).toBe(5);
  });
});

describe('an exhausted search throws a clear error instead of returning a taken number', () => {
  it('stops after the limit with a 409 naming the series and the range tried', async () => {
    let calls = 0;
    const err = await numbering.findFreeNumber({
      docType: 'REQUISITION', series: 'REQ-20991231-', start: 1,
      format: (v) => `REQ-20991231-${String(v).padStart(4, '0')}`,
      taken: async () => { calls += 1; return true; },
    }).then(() => null, (e: unknown) => e as { status?: number; statusCode?: number; message: string; code?: string });
    expect(err).not.toBeNull();
    expect(calls).toBe(numbering.NUMBER_SEARCH_LIMIT);
    expect(err!.message).toMatch(/Could not find a free REQUISITION number in the series REQ-20991231-: REQ-20991231-0001 to REQ-20991231-0200 all exist already/);
    expect(err!.code).toBe('CONFLICT');
  });

  it('after a jump past the highest number, the error names the range searched from there', async () => {
    const err = await numbering.findFreeNumber({
      docType: 'PO', series: 'Z/QQ/', start: 3, limit: 5,
      format: (v) => `Z/QQ/${String(v).padStart(5, '0')}`,
      taken: async () => true,
      jumpPast: async () => 40,
    }).then(() => null, (e: unknown) => e as { message: string });
    expect(err!.message).toMatch(/Z\/QQ\/00041 to Z\/QQ\/00044 all exist already/);
  });

  it('returns the first free value and never one that is taken', async () => {
    const taken = new Set([5, 6, 7]);
    expect(await numbering.findFreeNumber({
      docType: 'GRN', series: 'ZG/QQ/', start: 5, format: String, taken: async (v) => taken.has(v),
    })).toBe(8);
  });
});
