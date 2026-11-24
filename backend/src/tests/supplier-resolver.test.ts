/**
 * The shared supplier resolver of the Google sync, and the exception register it writes
 * (Release 1, WP0; modules/google-sync/supplier-resolver.ts, r1-contract.md section 3).
 *
 *   1. The name keys: the TypeScript functions and their SQL twins (migration 047) agree.
 *   2. A match is only an exact normalised-name match to a VERIFIED, active, non-deleted supplier;
 *      a MERGED record is followed to its target; spacing and capitals never block a match, and a
 *      name the master holds twice (apart from spacing) is no match at all.
 *   3. A blank cell takes the PO's supplier when the caller names one, else it is BLANK.
 *   4. A name with no match is NO_MASTER_MATCH; candidates come from the loose key only and are
 *      never applied. With allowHolder, one UNVERIFIED holder (UNV-####) per normalised name is
 *      created once, audited, then reused - including the SUP_ records migration 047 classified -
 *      and never the 'General Supplier' or SUP-UNSPECIFIED placeholders.
 *   5. recordSupplierException keeps one OPEN row per document, refreshes it, never touches a
 *      resolved row, and refuses what the register cannot hold; the table's constraints back it.
 *
 * Real PGlite database, migrated and seeded from scratch; names are unique to the run.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Resolver = typeof import('../modules/google-sync/supplier-resolver.js');
type Tx = import('../db/index.js').Queryable;

let query: Q;
let closeDb: () => Promise<void>;
let withTx: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
let R: Resolver;
const RUN = crypto.randomBytes(3).toString('hex').toUpperCase();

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
  withTx = db.withTransaction;
  R = await import('../modules/google-sync/supplier-resolver.js');
});

afterAll(async () => {
  await closeDb?.();
});

interface Sup { origin?: string; verification?: string; active?: boolean; mergedInto?: number | null; deleted?: boolean }
async function mkSupplier(code: string, name: string, o: Sup = {}): Promise<number> {
  const [r] = await query<{ id: number }>(
    `INSERT INTO suppliers (supplier_code, supplier_name, origin, verification_status, is_active, merged_into_supplier_id, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [code, name, o.origin ?? 'MASTER', o.verification ?? 'VERIFIED', o.active ?? true, o.mergedInto ?? null,
      o.deleted ? new Date().toISOString() : null],
  );
  return Number(r!.id);
}
const resolve = (raw: string, opts: Parameters<Resolver['resolveSheetSupplier']>[2]) =>
  withTx((tx) => R.resolveSheetSupplier(tx, raw, opts));
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await query<T>(sql, params))[0]!;

/* ── 1. Name keys ─────────────────────────────────────────────────────────────────────────────── */

describe('supplier name keys', () => {
  const samples = [
    '  Global   Star  ', 'GLOBAL  STAR', 'global star', 'M/S. Global Star Pvt. Ltd.', 'M/S Global Star Private Limited',
    'GUJARAT COPPER ALLOYS LIMITED(1)', 'Shri Nagal Aluminium Co.Snalco', 'The India Company & Co. LLP', 'A.B.C. (2)', '', '   ',
    'Ratnachintamani Metalloys', 'ZEETA-ELECTRICALS / UNIT 2',
  ];

  it('normalises: trim, collapse inner whitespace (no-break spaces too), uppercase', () => {
    expect(R.normalizeSupplierName('  Global   Star  ')).toBe('GLOBAL STAR');
    expect(R.normalizeSupplierName('GLOBAL  STAR')).toBe('GLOBAL STAR');
    expect(R.normalizeSupplierName('\tglobal\nstar ')).toBe('GLOBAL STAR');
    expect(R.normalizeSupplierName('')).toBe('');
  });

  it('the loose key drops M/S, company-form words, a trailing (n) and punctuation', () => {
    expect(R.looseSupplierKey('M/S. Global Star Pvt. Ltd.')).toBe('GLOBALSTAR');
    expect(R.looseSupplierKey('Global Star Private Limited')).toBe('GLOBALSTAR');
    expect(R.looseSupplierKey('GUJARAT COPPER ALLOYS LIMITED(1)')).toBe('GUJARATCOPPERALLOYS');
    expect(R.looseSupplierKey('PVT LTD')).toBe('');
  });

  it('the SQL twins of migration 047 give the same keys', async () => {
    for (const s of samples) {
      const row = await one<{ k: string; l: string }>('SELECT supplier_name_key($1) AS k, supplier_loose_key($1) AS l', [s]);
      expect([s, row.k, row.l]).toEqual([s, R.normalizeSupplierName(s), R.looseSupplierKey(s)]);
    }
  });
});

/* ── 2. Matching ──────────────────────────────────────────────────────────────────────────────── */

describe('matching a sheet supplier cell', () => {
  it('matches a verified master supplier whatever the spacing and capitals', async () => {
    const id = await mkSupplier(`SUP-M1${RUN}`, `Global  Star ${RUN}`);
    const r = await resolve(`  global star   ${RUN.toLowerCase()} `, { allowHolder: true });
    expect(r).toMatchObject({ supplierId: id, verification: 'VERIFIED', matchedBy: 'EXACT', created: false, problem: null, candidates: [] });
    expect(r.sourceValue).toBe(`  global star   ${RUN.toLowerCase()} `);
  });

  it('never matches an unverified, inactive or deleted record, or a placeholder', async () => {
    const names = {
      unverified: `Unverified Only ${RUN}`, inactive: `Inactive Master ${RUN}`, deleted: `Deleted Master ${RUN}`,
      placeholder: `Unspecified Placeholder ${RUN}`,
    };
    await mkSupplier(`SUP-U1${RUN}`, names.unverified, { origin: 'SYNC_UNMATCHED', verification: 'UNVERIFIED' });
    await mkSupplier(`SUP-I1${RUN}`, names.inactive, { active: false });
    await mkSupplier(`SUP-D1${RUN}`, names.deleted, { deleted: true });
    await mkSupplier(`SUP-P1${RUN}`, names.placeholder, { origin: 'IMPORT_PLACEHOLDER', verification: 'UNVERIFIED' });
    for (const name of Object.values(names)) {
      const r = await resolve(name, { allowHolder: false });
      expect([name, r.supplierId, r.matchedBy, r.problem]).toEqual([name, null, null, 'NO_MASTER_MATCH']);
    }
  });

  it('follows a merged record to the master record it was merged into', async () => {
    const target = await mkSupplier(`SUP-T1${RUN}`, `Gujarat Copper ${RUN}`);
    await mkSupplier(`SUP_A${RUN}`, `Gujarat Copper ${RUN}(1)`, { origin: 'SYNC_UNMATCHED', verification: 'MERGED', active: false, mergedInto: target });
    const r = await resolve(`GUJARAT COPPER ${RUN}(1)`, { allowHolder: true });
    expect(r).toMatchObject({ supplierId: target, verification: 'VERIFIED', matchedBy: 'MERGED_ALIAS', created: false, problem: null });
  });

  it('a merged record whose target is no longer an active verified record is no match', async () => {
    const gone = await mkSupplier(`SUP-T2${RUN}`, `Closed Target ${RUN}`, { active: false });
    await mkSupplier(`SUP_B${RUN}`, `Old Alias ${RUN}`, { origin: 'SYNC_UNMATCHED', verification: 'MERGED', active: false, mergedInto: gone });
    const r = await resolve(`Old Alias ${RUN}`, { allowHolder: false });
    expect(r).toMatchObject({ supplierId: null, problem: 'NO_MASTER_MATCH' });
  });

  it('a name the master holds twice apart from spacing matches only the one spelt like the cell, else neither', async () => {
    const a = await mkSupplier(`SUP-W1${RUN}`, `Twin Name ${RUN}`);
    const b = await mkSupplier(`SUP-W2${RUN}`, `Twin  Name ${RUN}`);
    expect((await resolve(`twin  name ${RUN}`, { allowHolder: false })).supplierId).toBe(b);
    expect((await resolve(`TWIN NAME ${RUN}`, { allowHolder: false })).supplierId).toBe(a);
    const r = await resolve(`Twin   Name ${RUN}`, { allowHolder: false });
    expect(r).toMatchObject({ supplierId: null, problem: 'NO_MASTER_MATCH' });
    expect(r.candidates.map((c) => c.supplierId).sort()).toEqual([a, b].sort());
  });
});

/* ── 3. Blank cells ───────────────────────────────────────────────────────────────────────────── */

describe('a blank supplier cell', () => {
  it('takes the supplier of the PO the row names, with its verification', async () => {
    const master = await mkSupplier(`SUP-F1${RUN}`, `PO Supplier ${RUN}`);
    const holder = await mkSupplier(`SUP_C${RUN}`, `PO Holder ${RUN}`, { origin: 'SYNC_UNMATCHED', verification: 'UNVERIFIED' });
    expect(await resolve('  ', { fallbackSupplierId: master, allowHolder: true }))
      .toMatchObject({ supplierId: master, verification: 'VERIFIED', matchedBy: 'PO_SUPPLIER', problem: null, created: false });
    expect(await resolve('', { fallbackSupplierId: holder, allowHolder: true }))
      .toMatchObject({ supplierId: holder, verification: 'UNVERIFIED', matchedBy: 'PO_SUPPLIER', problem: null });
  });

  it('without a PO supplier is BLANK, and no record is made (never "General Supplier")', async () => {
    const before = await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM suppliers');
    expect(await resolve('', { allowHolder: true }))
      .toMatchObject({ supplierId: null, verification: null, matchedBy: null, problem: 'BLANK', created: false });
    expect(await resolve('   ', { fallbackSupplierId: null, allowHolder: true })).toMatchObject({ problem: 'BLANK' });
    expect(await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM suppliers')).toEqual(before);
  });
});

/* ── 4. Unmatched names ───────────────────────────────────────────────────────────────────────── */

describe('a name with no Supplier Master match', () => {
  it('without allowHolder: NO_MASTER_MATCH with loose candidates, nothing written', async () => {
    const near = await mkSupplier(`SUP-N1${RUN}`, `Near Match ${RUN} Private Limited`);
    const before = await one<{ s: number; a: number }>(
      `SELECT (SELECT COUNT(*)::int FROM suppliers) AS s, (SELECT COUNT(*)::int FROM audit_logs) AS a`,
    );
    const r = await resolve(`M/S. Near Match ${RUN} Pvt. Ltd.`, { allowHolder: false });
    expect(r).toMatchObject({ supplierId: null, verification: null, matchedBy: null, created: false, problem: 'NO_MASTER_MATCH' });
    expect(r.candidates).toEqual([expect.objectContaining({ supplierId: near, code: `SUP-N1${RUN}`, name: `Near Match ${RUN} Private Limited` })]);
    expect(r.candidates[0]!.why).toMatch(/company-form words/);
    expect(await one(`SELECT (SELECT COUNT(*)::int FROM suppliers) AS s, (SELECT COUNT(*)::int FROM audit_logs) AS a`)).toEqual(before);
  });

  it('with allowHolder: one UNVERIFIED holder per normalised name, created once, audited, then reused', async () => {
    const near = await mkSupplier(`SUP-N2${RUN}`, `Holder Firm ${RUN} Pvt Ltd`);
    const [job] = await query<{ id: number }>(`INSERT INTO google_sync_jobs (trigger_source, status) VALUES ('MANUAL', 'RUNNING') RETURNING id`);
    const jobId = Number(job!.id);
    const raw = `  Holder Firm ${RUN}  `;
    const first = await resolve(raw, { allowHolder: true, jobId, actorNote: 'GRN tab row 12, GRN ZG/SS/0001' });
    expect(first).toMatchObject({ verification: 'UNVERIFIED', matchedBy: 'UNVERIFIED_HOLDER', created: true, problem: 'NO_MASTER_MATCH', sourceValue: raw });
    expect(first.candidates.map((c) => c.supplierId)).toEqual([near]);
    const holder = await one<Record<string, unknown>>('SELECT * FROM suppliers WHERE id = $1', [first.supplierId]);
    expect(holder).toMatchObject({
      supplier_name: `Holder Firm ${RUN}`, origin: 'SYNC_UNMATCHED', verification_status: 'UNVERIFIED', is_active: true,
      merged_into_supplier_id: null, notes: `Created by the Google sync for the unmatched sheet name "${raw}"`,
    });
    expect(String(holder.supplier_code)).toMatch(/^UNV-\d{4,}$/);
    expect(Number(holder.source_job_id)).toBe(jobId);
    const audits = await query<Record<string, unknown>>(
      `SELECT * FROM audit_logs WHERE entity = 'supplier' AND entity_id = $1`, [String(first.supplierId)],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'SUPPLIER_HOLDER_CREATE', source: 'GOOGLE_SYNC', actor_employee_id: 'SYSTEM' });
    expect(String(audits[0]!.message)).toContain('GRN tab row 12, GRN ZG/SS/0001');
    expect(audits[0]!.after_data).toMatchObject({ sourceValue: raw, jobId, verificationStatus: 'UNVERIFIED' });

    // Same name, other spacing and capitals: the same holder, nothing new.
    const again = await resolve(`HOLDER   firm ${RUN}`, { allowHolder: true, jobId });
    expect(again).toMatchObject({ supplierId: first.supplierId, created: false, matchedBy: 'UNVERIFIED_HOLDER', problem: 'NO_MASTER_MATCH' });
    expect(await query(`SELECT id FROM audit_logs WHERE entity = 'supplier' AND entity_id = $1`, [String(first.supplierId)])).toHaveLength(1);

    // Another name: the next code.
    const other = await resolve(`Second Holder ${RUN}`, { allowHolder: true });
    const codes = await query<{ supplier_code: string }>('SELECT supplier_code FROM suppliers WHERE id = ANY($1::bigint[]) ORDER BY id', [[first.supplierId, other.supplierId]]);
    const n = codes.map((c) => Number(c.supplier_code.slice(4)));
    expect(n[1]).toBe(n[0]! + 1);
    // Without allowHolder an existing holder is not used either.
    expect(await resolve(`Holder Firm ${RUN}`, { allowHolder: false })).toMatchObject({ supplierId: null, problem: 'NO_MASTER_MATCH' });
  });

  it('reuses a record the old sync made (classified SYNC_UNMATCHED by migration 047)', async () => {
    const legacy = await mkSupplier(`SUP_D${RUN}`, `Legacy Sheet Name ${RUN}`, { origin: 'SYNC_UNMATCHED', verification: 'UNVERIFIED' });
    expect(await resolve(`legacy sheet name ${RUN}`, { allowHolder: true }))
      .toMatchObject({ supplierId: legacy, created: false, matchedBy: 'UNVERIFIED_HOLDER', verification: 'UNVERIFIED' });
  });

  it('a cell naming a placeholder or an inactive master gets its own holder, named apart', async () => {
    // The old sync's record for blank cells, as migration 047 classifies it (another test file may have made it).
    const general = (await query<{ id: number }>(`SELECT id FROM suppliers WHERE lower(supplier_name) = 'general supplier' AND deleted_at IS NULL`))[0]?.id
      ?? await mkSupplier('SUP_GENRL1', 'General Supplier', { origin: 'SYNC_BLANK', verification: 'UNVERIFIED' });
    await query(`UPDATE suppliers SET origin = 'SYNC_BLANK', verification_status = 'UNVERIFIED' WHERE id = $1`, [general]);
    const r = await resolve('General Supplier', { allowHolder: true });
    expect(r.supplierId).not.toBe(Number(general));
    expect(r).toMatchObject({ created: true, verification: 'UNVERIFIED', problem: 'NO_MASTER_MATCH' });
    const h = await one<{ supplier_name: string; supplier_code: string; origin: string }>('SELECT supplier_name, supplier_code, origin FROM suppliers WHERE id = $1', [r.supplierId]);
    expect(h.supplier_name).toBe(`General Supplier [${h.supplier_code}]`);
    expect(h.origin).toBe('SYNC_UNMATCHED');
    // ... and the next time the same cell comes, that holder is reused.
    expect((await resolve('general supplier', { allowHolder: true })).supplierId).toBe(r.supplierId);

    const inactive = await mkSupplier(`SUP-I2${RUN}`, `Dormant Master ${RUN}`, { active: false });
    const d = await resolve(`Dormant Master ${RUN}`, { allowHolder: true });
    expect(d.supplierId).not.toBe(inactive);
    expect(d).toMatchObject({ created: true, verification: 'UNVERIFIED' });
  });

  it('a holder made in a transaction that rolls back leaves nothing behind', async () => {
    const name = `Rolled Back ${RUN}`;
    await expect(withTx(async (tx) => {
      const r = await R.resolveSheetSupplier(tx, name, { allowHolder: true });
      expect(r.created).toBe(true);
      throw new Error('roll back');
    })).rejects.toThrow('roll back');
    expect(await query(`SELECT id FROM suppliers WHERE supplier_name = $1`, [name])).toHaveLength(0);
    expect(await query(`SELECT id FROM audit_logs WHERE action = 'SUPPLIER_HOLDER_CREATE' AND entity_label LIKE $1`, [`%${name}`])).toHaveLength(0);
  });
});

/* ── 5. The register ──────────────────────────────────────────────────────────────────────────── */

describe('recordSupplierException', () => {
  let holder = 0;
  let master = 0;
  let poId = 0;
  let grnId = 0;
  const record = (input: Partial<Parameters<Resolver['recordSupplierException']>[1]>) => withTx((tx) => R.recordSupplierException(tx, {
    documentType: 'PO', poId, documentNo: `Z/T/${RUN}`, originalSupplierId: holder, sourceValue: `Reg Holder ${RUN}`,
    reason: 'NO_MASTER_MATCH', assessment: 'SUPPLIER_MAPPING_UNVERIFIED', evidence: [], detectedBy: 'SYNC', ...input,
  } as Parameters<Resolver['recordSupplierException']>[1]));

  beforeAll(async () => {
    holder = await mkSupplier(`SUP_E${RUN}`, `Reg Holder ${RUN}`, { origin: 'SYNC_UNMATCHED', verification: 'UNVERIFIED' });
    master = await mkSupplier(`SUP-R1${RUN}`, `Reg Master ${RUN}`);
    poId = Number((await one<{ id: number }>(
      `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, status) VALUES ($1, '2026-11-01', $2, 'OPEN') RETURNING id`,
      [`Z/T/${RUN}`, holder],
    )).id);
    grnId = Number((await one<{ id: number }>(
      `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, status, remarks) VALUES ($1, '2026-11-02', $2, 'POSTED', 'test') RETURNING id`,
      [`ZG/T/${RUN}`, holder],
    )).id);
  });

  it('opens one row with the supplier snapshot, then refreshes that row', async () => {
    const first = await record({ sourceRef: { sheet: 'Purchase Order', rows: [5] }, evidence: [{ source: 'PO_TAB', row: 5 }] });
    expect(first.created).toBe(true);
    const row = await one<Record<string, unknown>>('SELECT * FROM supplier_mapping_exceptions WHERE id = $1', [first.id]);
    expect(row).toMatchObject({
      document_type: 'PO', document_no: `Z/T/${RUN}`, original_supplier_code: `SUP_E${RUN}`, original_supplier_name: `Reg Holder ${RUN}`,
      source_value: `Reg Holder ${RUN}`, reason: 'NO_MASTER_MATCH', assessment: 'SUPPLIER_MAPPING_UNVERIFIED', status: 'OPEN',
      detected_by: 'SYNC', proposed_supplier_id: null, resolved_at: null, grn_id: null,
      source_ref: { sheet: 'Purchase Order', rows: [5] }, evidence: [{ source: 'PO_TAB', row: 5 }],
    });

    const again = await record({ reason: 'SOURCE_CHANGED', assessment: 'PROPOSED_STRONG', proposedSupplierId: master,
      evidence: [{ source: 'PO_TAB', row: 6, supplierId: master }], detectedBy: 'SCAN' });
    expect(again).toEqual({ id: first.id, created: false });
    const after = await one<Record<string, unknown>>('SELECT * FROM supplier_mapping_exceptions WHERE id = $1', [first.id]);
    expect(after).toMatchObject({
      reason: 'SOURCE_CHANGED', assessment: 'PROPOSED_STRONG', proposed_supplier_id: master, detected_by: 'SYNC',
      evidence: [{ source: 'PO_TAB', row: 6, supplierId: master }],
    });
    expect(new Date(String(after.first_seen_at)).getTime()).toBe(new Date(String(row.first_seen_at)).getTime());
    expect(new Date(String(after.last_seen_at)).getTime()).toBeGreaterThanOrEqual(new Date(String(row.last_seen_at)).getTime());
    expect(await query('SELECT id FROM supplier_mapping_exceptions WHERE po_id = $1', [poId])).toHaveLength(1);
  });

  it('never reopens or edits a resolved row: a new finding opens a new row', async () => {
    const [open] = await query<{ id: number; evidence: unknown }>(`SELECT id, evidence FROM supplier_mapping_exceptions WHERE po_id = $1 AND status = 'OPEN'`, [poId]);
    await query(
      `UPDATE supplier_mapping_exceptions SET status = 'DISMISSED', resolution_note = 'ERP is right', resolved_at = now() WHERE id = $1`,
      [open!.id],
    );
    const next = await record({ evidence: [{ source: 'SCAN' }] });
    expect(next.created).toBe(true);
    expect(next.id).not.toBe(open!.id);
    const dismissed = await one<Record<string, unknown>>('SELECT * FROM supplier_mapping_exceptions WHERE id = $1', [open!.id]);
    expect(dismissed).toMatchObject({ status: 'DISMISSED', resolution_note: 'ERP is right', evidence: open!.evidence });
  });

  it('a GRN row names its GRN only', async () => {
    const r = await record({ documentType: 'GRN', poId: undefined, grnId, documentNo: `ZG/T/${RUN}`, sourceValue: '' });
    const row = await one<Record<string, unknown>>('SELECT * FROM supplier_mapping_exceptions WHERE id = $1', [r.id]);
    expect(row).toMatchObject({ document_type: 'GRN', po_id: null, source_value: '' });
    expect(Number(row.grn_id)).toBe(grnId);
  });

  it('refuses an input the register cannot hold', async () => {
    await expect(record({ reason: 'WHATEVER' })).rejects.toThrow(/Unknown supplier exception reason/);
    await expect(record({ assessment: 'MAYBE' })).rejects.toThrow(/Unknown supplier exception assessment/);
    await expect(record({ poId: undefined })).rejects.toThrow(/names exactly one PO/);
    await expect(record({ grnId })).rejects.toThrow(/names exactly one PO/);
    await expect(record({ originalSupplierId: 999999999 })).rejects.toThrow(/does not exist/);
  });

  it('the table itself allows one OPEN row per document and keeps resolved rows consistent', async () => {
    const insert = (extra = '', values = '') => query(
      `INSERT INTO supplier_mapping_exceptions (document_type, po_id, document_no, original_supplier_id, original_supplier_code,
         original_supplier_name, reason, assessment${extra}) VALUES ('PO', $1, 'x', $2, 'c', 'n', 'NO_MASTER_MATCH', 'SUPPLIER_MAPPING_UNVERIFIED'${values})`,
      [poId, holder],
    );
    await expect(insert()).rejects.toThrow(); // a second OPEN row for the PO
    await expect(insert(', status', `, 'DISMISSED'`)).rejects.toThrow(); // resolved without resolved_at
    await expect(insert(', status, resolved_at', `, 'DISMISSED', now()`)).rejects.toThrow(); // dismissed without a note
    await expect(insert(', status, resolved_at', `, 'CORRECTED', now()`)).rejects.toThrow(); // corrected without the supplier
    await expect(query(
      `INSERT INTO supplier_mapping_exceptions (document_type, po_id, grn_id, document_no, original_supplier_id, original_supplier_code,
         original_supplier_name, reason, assessment, status, resolved_at, resolution_note)
       VALUES ('PO', $1, $3, 'x', $2, 'c', 'n', 'NO_MASTER_MATCH', 'SUPPLIER_MAPPING_UNVERIFIED', 'DISMISSED', now(), 'n')`,
      [poId, holder, grnId],
    )).rejects.toThrow(); // names a PO and a GRN
    await insert(', status, resolved_at, resolution_note', `, 'DISMISSED', now(), 'kept as history'`);
  });

  it('the suppliers table keeps a merged record inactive and pointed at its target', async () => {
    await expect(mkSupplier(`SUP-X1${RUN}`, `Merged Active ${RUN}`, { verification: 'MERGED', mergedInto: master })).rejects.toThrow();
    await expect(mkSupplier(`SUP-X2${RUN}`, `Merged Nowhere ${RUN}`, { verification: 'MERGED', active: false })).rejects.toThrow();
    await expect(mkSupplier(`SUP-X3${RUN}`, `Pointer ${RUN}`, { mergedInto: master })).rejects.toThrow();
    await expect(mkSupplier(`SUP-X4${RUN}`, `Bad Origin ${RUN}`, { origin: 'SOMEWHERE' })).rejects.toThrow();
  });
});
