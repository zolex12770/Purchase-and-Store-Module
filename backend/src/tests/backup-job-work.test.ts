/**
 * p2-sec: the Job Work registers are in every backup (audit JW-D01, DB-01; 2026-11-28).
 *
 *   1. The six jw_* tables are in BACKUP_TABLES after every table they reference, each receipt
 *      table after its outward table.
 *   2. A round trip puts back every Job Work row exactly; the id counters and the Job Work number
 *      sequences (migration 054) move past what was restored, so no id or number is handed out twice.
 *   3. Restoring a backup taken before the registers were backed up (every production backup until
 *      now) keeps the live rows: a supplier, item or user the backup does not hold is no longer
 *      linked (the names written on the row stay), and a receipt naming no outward entry is kept.
 *
 * Restores replace every backed-up table, so each test restores data read in this file.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let query: Q;
let closeDb: () => Promise<void>;
let adminId = 0;
const RUN = crypto.randomBytes(3).toString('hex').toUpperCase();
const JW_TABLES = [
  'jw_conversion_outward', 'jw_conversion_inward', 'jw_fms_outward', 'jw_fms_inward',
  'jw_gate_pass_outward', 'jw_gate_pass_inward',
] as const;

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
  adminId = Number((await query<{ id: number }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
});

afterAll(async () => {
  await closeDb?.();
});

const all = async () => Object.fromEntries(
  await Promise.all(JW_TABLES.map(async (t) => [t, await query<Json>(`SELECT * FROM ${t} ORDER BY id`)] as const)),
) as Record<(typeof JW_TABLES)[number], Json[]>;

/** The next free number of a series, so the shared test database never sees one twice. */
async function nextNumber(table: string, column: string, prefix: string): Promise<number> {
  const [r] = await query<{ n: string }>(
    `SELECT COALESCE(MAX(substring(${column} FROM '^${prefix}-(\\d{1,15})$')::bigint), 0) + 500 AS n FROM ${table}`,
  );
  return Number(r!.n);
}

let supplierSeq = 0;
async function newSupplier(name: string): Promise<number> {
  supplierSeq += 1;
  const [r] = await query<{ id: number }>(
    `INSERT INTO suppliers (supplier_code, supplier_name) VALUES ($1, $2) RETURNING id`, [`TJW-${RUN}-${supplierSeq}`, name],
  );
  return Number(r!.id);
}
async function newItem(code: string): Promise<number> {
  const [r] = await query<{ id: number }>(
    `INSERT INTO items (item_code, item_description, live_stock_qty) VALUES ($1, $2, 0) RETURNING id`, [code, `JW backup item ${code}`],
  );
  return Number(r!.id);
}

/** One row in each Job Work table, linked to the supplier, item and user given; numbers from the ERP series. */
async function jobWorkSet(tag: string, link: { supplierId: number | null; itemId: number | null; userId: number | null }) {
  const challan = `JW-${String(await nextNumber('jw_conversion_outward', 'challan_no', 'JW')).padStart(4, '0')}`;
  const dc = `DC-${String(await nextNumber('jw_fms_outward', 'dc_no', 'DC')).padStart(3, '0')}`;
  const rgo = `RGO-${String(await nextNumber('jw_gate_pass_outward', 'gate_pass_no', 'RGO')).padStart(4, '0')}`;
  const rgi = `RGI-${String(await nextNumber('jw_gate_pass_inward', 'receipt_no', 'RGI')).padStart(3, '0')}`;
  const { supplierId, itemId, userId } = link;
  const [conv] = await query<{ id: number }>(
    `INSERT INTO jw_conversion_outward (challan_no, outward_date, supplier_id, vendor_name, item_id, item_code, item_name, outward_qty, uom, created_by)
     VALUES ($1, DATE '2026-11-20', $2, $3, $4, $5, 'Copper scrap', 120.5, 'Kg', $6) RETURNING id`,
    [challan, supplierId, `Vendor ${tag}`, itemId, `IT-${tag}`, userId],
  );
  await query(
    `INSERT INTO jw_conversion_inward (outward_id, challan_no, received_sr_no, receipt_no, receipt_date, supplier_id, vendor_name, item_id, item_name, received_qty, created_by)
     VALUES ($1, $2, 1, $3, DATE '2026-11-25', $4, $5, $6, 'Copper rod', 100.25, $7)`,
    [conv!.id, challan, `IN-${challan}-1`, supplierId, `Vendor ${tag}`, itemId, userId],
  );
  const [fms] = await query<{ id: number }>(
    `INSERT INTO jw_fms_outward (dc_no, unique_code, entry_date, item_id, item_name, qty_nos, supplier_id, vendor_name, created_by)
     VALUES ($1, $2, DATE '2026-11-21', $3, 'Shaft', 10, $4, $5, $6) RETURNING id`,
    [dc, `FMS-${tag}-${RUN}`, itemId, supplierId, `Vendor ${tag}`, userId],
  );
  await query(
    `INSERT INTO jw_fms_inward (fms_outward_id, unique_code, received_sr_no, receipt_no, receipt_date, supplier_id, item_id, item_name, received_qty, created_by)
     VALUES ($1, $2, 1, $3, DATE '2026-11-26', $4, $5, 'Shaft', 4, $6)`,
    [fms!.id, `FMS-${tag}-${RUN}`, `JW-${dc}-1`, supplierId, itemId, userId],
  );
  const [gp] = await query<{ id: number }>(
    `INSERT INTO jw_gate_pass_outward (gate_pass_no, unique_code, item_entry_date, item_id, item_description, issue_qty, supplier_id, supplier_name, created_by)
     VALUES ($1, $2, DATE '2026-11-22', $3, 'Gauge', 2, $4, $5, $6) RETURNING id`,
    [rgo, `RGP-${tag}-${RUN}`, itemId, supplierId, `Vendor ${tag}`, userId],
  );
  await query(
    `INSERT INTO jw_gate_pass_inward (gate_pass_outward_id, unique_code, receipt_no, receive_date, supplier_id, supplier_name, gate_pass_no, receive_qty, created_by)
     VALUES ($1, $2, $3, DATE '2026-11-27', $4, $5, $6, 1, $7)`,
    [gp!.id, `RGP-${tag}-${RUN}`, rgi, supplierId, `Vendor ${tag}`, rgo, userId],
  );
  return { challan, dc, rgo, rgi, convId: Number(conv!.id), fmsId: Number(fms!.id), gpId: Number(gp!.id) };
}

const num = (s: string) => Number(/(\d+)$/.exec(s)![1]);

describe('the Job Work registers are in the backup set', () => {
  it('each jw table comes after every table it references, receipts after their outward table', async () => {
    const { BACKUP_TABLES, NOT_BACKED_UP, KEPT_WHEN_NOT_IN_BACKUP } = await import('../db/restore.js');
    const at = (t: string) => (BACKUP_TABLES as readonly string[]).indexOf(t);
    for (const t of JW_TABLES) {
      expect([t, at(t) >= 0]).toEqual([t, true]);
      expect(NOT_BACKED_UP[t]).toBeUndefined();
      expect(KEPT_WHEN_NOT_IN_BACKUP[t]).toBeDefined();
    }
    const links = await query<{ child: string; parent: string }>(
      `SELECT DISTINCT tc.table_name AS child, ccu.table_name AS parent
         FROM information_schema.table_constraints tc
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
        WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY' AND tc.table_name LIKE 'jw\\_%'`,
    );
    expect(links.length).toBeGreaterThanOrEqual(15);
    for (const l of links) expect([l.child, l.parent, at(l.parent) < at(l.child)]).toEqual([l.child, l.parent, true]);
    // Nothing outside Job Work references a jw table, so clearing them first breaks no link.
    const into = await query<{ child: string }>(
      `SELECT DISTINCT tc.table_name AS child
         FROM information_schema.table_constraints tc
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
        WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'
          AND ccu.table_name LIKE 'jw\\_%' AND tc.table_name NOT LIKE 'jw\\_%'`,
    );
    expect(into).toEqual([]);
  });

  it('a backup file holds every Job Work row', async () => {
    await jobWorkSet(`FILE${RUN}`, { supplierId: null, itemId: null, userId: adminId });
    const svc = await import('../modules/admin/backup-service.js');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { paths } = await import('../config/env.js');
    const r = await svc.createBackup({ kind: 'MANUAL', notes: 'job work backup test', userId: null });
    expect(r.status).toBe('VERIFIED');
    const file = JSON.parse(fs.readFileSync(path.join(paths.backups, r.filename), 'utf8')) as Json;
    const now = await all();
    for (const t of JW_TABLES) {
      expect([t, file.data[t]?.length]).toEqual([t, now[t].length]);
      expect([t, r.tableCounts[t]]).toEqual([t, now[t].length]);
    }
  });
});

describe('a round trip', () => {
  it('puts back every Job Work row, and moves the id counters and the number sequences past them', async () => {
    const { collectBackupSnapshot, restoreFromPayload } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const supplierId = await newSupplier(`JW round trip supplier ${RUN}`);
    const itemId = await newItem(`JWRT${RUN}`);
    const set = await jobWorkSet(`RT${RUN}`, { supplierId, itemId, userId: adminId });
    const before = await all();
    const data = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;
    for (const t of JW_TABLES) expect([t, (data[t] as Json[]).length]).toEqual([t, before[t].length]);

    // As in a database rebuilt for the restore: every counter would start again.
    for (const t of JW_TABLES) await query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), 1, false)`);
    for (const s of ['jw_conversion_challan_seq', 'jw_fms_dc_seq', 'jw_gate_pass_seq', 'jw_gate_pass_inward_seq']) {
      await query(`SELECT setval('${s}', 100, false)`);
    }
    const annexureBefore = (await query<{ last_value: string; is_called: boolean }>('SELECT last_value, is_called FROM jw_annexure_ii_seq'))[0]!;

    const result = await withTransaction((tx) => restoreFromPayload(tx, { data }));

    expect(result.notInBackup).toEqual([]);
    expect(result.keptAsTheyWere).toEqual([]);
    for (const t of JW_TABLES) expect([t, result.restored[t]]).toEqual([t, before[t].length]);
    expect(await all()).toEqual(before);
    const linked = (await query<Json>('SELECT supplier_id, item_id, created_by FROM jw_conversion_outward WHERE id = $1', [set.convId]))[0];
    expect(linked).toEqual({ supplier_id: expect.anything(), item_id: expect.anything(), created_by: expect.anything() });
    expect(Number(linked!.supplier_id)).toBe(supplierId);

    // Numbers: the next one of each series is past the highest restored.
    const next = async (s: string) => Number((await query<{ n: string }>(`SELECT nextval('${s}') AS n`))[0]!.n);
    expect(await next('jw_conversion_challan_seq')).toBeGreaterThan(num(set.challan));
    expect(await next('jw_fms_dc_seq')).toBeGreaterThan(num(set.dc));
    expect(await next('jw_gate_pass_seq')).toBeGreaterThan(num(set.rgo));
    expect(await next('jw_gate_pass_inward_seq')).toBeGreaterThan(num(set.rgi));
    // The Annexure-II sequence has no stored series: it is never moved back.
    expect((await query<{ last_value: string; is_called: boolean }>('SELECT last_value, is_called FROM jw_annexure_ii_seq'))[0]).toEqual(annexureBefore);

    // Ids: a new row after the restore gets a new id.
    const after = await jobWorkSet(`RT2${RUN}`, { supplierId, itemId, userId: adminId });
    expect(after.convId).toBeGreaterThan(Math.max(...before.jw_conversion_outward.map((r) => Number(r.id))));
    expect(after.fmsId).toBeGreaterThan(Math.max(...before.jw_fms_outward.map((r) => Number(r.id))));
    expect(after.gpId).toBeGreaterThan(Math.max(...before.jw_gate_pass_outward.map((r) => Number(r.id))));
  });

  it('a restore never moves a number sequence back', async () => {
    const { collectBackupSnapshot, restoreFromPayload } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const data = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;
    const far = 9_000_000 + Math.floor(Math.random() * 1000);
    await query(`SELECT setval('jw_conversion_challan_seq', $1)`, [far]);
    await withTransaction((tx) => restoreFromPayload(tx, { data }));
    expect(Number((await query<{ n: string }>(`SELECT nextval('jw_conversion_challan_seq') AS n`))[0]!.n)).toBe(far + 1);
  });
});

describe('restoring a backup taken before the Job Work registers were backed up', () => {
  it('keeps every live Job Work row; links to a supplier, item or user the backup lacks are cleared, names kept', async () => {
    const { collectBackupSnapshot, restoreFromPayload, keptNote } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const keptSupplier = await newSupplier(`JW older kept supplier ${RUN}`);
    const keptItem = await newItem(`JWOK${RUN}`);
    const older = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;
    for (const t of JW_TABLES) delete older[t]; // as in every backup taken before 2026-11-28

    // After that backup: a supplier, an item and a user it does not hold, and Job Work naming them.
    const lateSupplier = await newSupplier(`JW late supplier ${RUN}`);
    const lateItem = await newItem(`JWLATE${RUN}`);
    const [late] = await query<{ id: number }>(
      `INSERT INTO users (employee_id, employee_name, password_hash) VALUES ($1, $2, '!') RETURNING id`,
      [`TJWLATE${RUN}`.slice(0, 20), `JW late user ${RUN}`],
    );
    const lateSet = await jobWorkSet(`LATE${RUN}`, { supplierId: lateSupplier, itemId: lateItem, userId: Number(late!.id) });
    const keptSet = await jobWorkSet(`KEEP${RUN}`, { supplierId: keptSupplier, itemId: keptItem, userId: adminId });
    // A receipt that names no outward entry (as the sheet ingest leaves one it cannot match).
    await query(
      `INSERT INTO jw_conversion_inward (outward_id, challan_no, received_sr_no, receipt_no, receipt_date, vendor_name, item_name, received_qty)
       VALUES (NULL, $1, 1, $2, DATE '2026-11-27', 'Unmatched vendor', 'Copper rod', 3)`,
      [`JW-UNMATCHED-${RUN}`, `IN-UNMATCHED-${RUN}`],
    );
    const before = await all();

    const result = await withTransaction((tx) => restoreFromPayload(tx, { data: older }));

    expect(result.notInBackup).toEqual([]);
    const kept = Object.fromEntries(result.keptAsTheyWere.map((k) => [k.table, k]));
    for (const t of JW_TABLES) {
      // Each table: this run's late set lost its user, and its supplier and item links.
      expect(kept[t]).toMatchObject({ table: t, rows: before[t].length, usersCleared: expect.any(Number), linksCleared: expect.any(Number) });
      expect(kept[t]!.usersCleared).toBeGreaterThanOrEqual(1);
      expect(kept[t]!.linksCleared).toBeGreaterThanOrEqual(1);
      if (t.endsWith('_inward')) expect(kept[t]!.dropped).toBe(0);
    }
    const after = await all();
    for (const t of JW_TABLES) expect([t, after[t].map((r) => Number(r.id))]).toEqual([t, before[t].map((r) => Number(r.id))]);

    // The late set: kept, the names on it unchanged, no longer linked to what the backup lacks.
    const lateConv = after.jw_conversion_outward.find((r) => Number(r.id) === lateSet.convId)!;
    expect(lateConv).toEqual({
      ...before.jw_conversion_outward.find((r) => Number(r.id) === lateSet.convId), supplier_id: null, item_id: null, created_by: null,
    });
    expect(lateConv.vendor_name).toBe(`Vendor LATE${RUN}`);
    // The kept set: exactly as it was (its supplier, item and user are in the backup).
    for (const [t, id] of [['jw_conversion_outward', keptSet.convId], ['jw_fms_outward', keptSet.fmsId], ['jw_gate_pass_outward', keptSet.gpId]] as const) {
      expect(after[t].find((r) => Number(r.id) === id)).toEqual(before[t].find((r) => Number(r.id) === id));
    }
    // The receipts of the kept set still belong to their outward rows; the unmatched one is kept.
    expect(after.jw_conversion_inward.filter((r) => Number(r.outward_id) === keptSet.convId)).toHaveLength(1);
    expect(after.jw_conversion_inward.find((r) => r.receipt_no === `IN-UNMATCHED-${RUN}`)).toMatchObject({ outward_id: null });
    expect(await query('SELECT id FROM suppliers WHERE id = $1', [lateSupplier])).toEqual([]);
    expect(await query('SELECT id FROM items WHERE id = $1', [lateItem])).toEqual([]);

    const note = keptNote(result.keptAsTheyWere);
    expect(note).toContain('This backup does not hold the Job Work conversion outward register (it was taken before that was backed up)');
    expect(note).toMatch(/no longer linked to a supplier or item record \(not in this backup\)\./);
  });
});
