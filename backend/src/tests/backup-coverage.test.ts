/**
 * Backups cover every table, and an Admin restore can always be undone (2026-11-22).
 *
 *   1. Every table is in the backup set or named as left out on purpose. The stock movement
 *      decisions and their history (migration 044) were in neither, so backups silently lacked
 *      them, and once one decision existed every restore failed at DELETE FROM items.
 *   2. A backup reads every table inside one snapshot: a save made while it is being read is not
 *      half in the file.
 *   3. A backup holds both decision tables; a round trip puts back every decision and history row,
 *      and the id counters move past them. A restore that fails part-way moves no id counter back
 *      (a sequence is not rolled back with the transaction).
 *   4. Restoring a backup taken before the decisions were backed up (every production backup until
 *      now) keeps the decisions whose item is still there, with their history, removes the others,
 *      and says how many of each.
 *   5. Only those who may restore a backup may download one (it holds every password hash); a check
 *      takes the right to make backups, not only to see them.
 *   6. An Admin restore first saves the data it replaces in a checked backup, which stays listed
 *      afterwards; when that backup cannot be written or fails its check, nothing is restored.
 *
 * Restores replace every backed-up table and sign everyone out, so they come last, and each one
 * restores data read in this file.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: Express;
let query: Q;
let closeDb: () => Promise<void>;
let backupsDir = '';
let adminId = 0;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;
// The test database may persist between runs: every code and employee id here is unique to the run.
const RUN = crypto.randomBytes(3).toString('hex').toUpperCase();
const PASSWORD = 'Secur@Test2026';

const DECISIONS = 'SELECT * FROM inventory_stock_decisions ORDER BY id';
const AUDITS = 'SELECT * FROM inventory_stock_decision_audits ORDER BY id';

beforeAll(async () => {
  const { ensureStorageDirs, paths } = await import('../config/env.js');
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
  app = createApp();
  backupsDir = paths.backups;
  adminId = Number((await query<{ id: number }>(`SELECT id FROM users WHERE employee_id = '10221'`))[0]!.id);
  // The database is shared with the files that run before this one; recover-admin.test.ts changes and locks this
  // account's password. Give it the credential this file signs in with, whatever ran first.
  const { hashPassword } = await import('../auth/tokens.js');
  await query(
    `UPDATE users SET password_hash = $1, must_change_password = FALSE, failed_login_count = 0, locked_until = NULL, is_active = TRUE
      WHERE id = $2`,
    [await hashPassword('Admin@12345'), adminId],
  );
});

afterAll(async () => {
  await closeDb?.();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function signIn(employeeId: string, password: string): Promise<string> {
  const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
  expect(res.status).toBe(200);
  return res.body.data.accessToken as string;
}
const signInAdmin = () => signIn('10221', 'Admin@12345');

/** A user holding exactly `codes`, through a role made for them. */
async function userWith(token: string, tag: string, codes: string[]): Promise<{ id: number; employeeId: string }> {
  const perms = (await request(app).get(api('/roles/permissions')).set(auth(token))).body.data
    .flatMap((grp: { permissions: { id: number; code: string }[] }) => grp.permissions);
  const role = await request(app).post(api('/roles')).set(auth(token)).send({
    code: `T_BKP_${tag}_${RUN}`, name: `Backup test ${tag} ${RUN}`,
    permissionIds: codes.map((c) => perms.find((p: { code: string }) => p.code === c).id),
  });
  expect(role.status).toBe(201);
  const employeeId = `TBKP${tag}${RUN}`.slice(0, 20);
  const user = await request(app).post(api('/users')).set(auth(token)).send({
    employeeId, employeeName: `Backup test ${tag} ${RUN}`, designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: [role.body.data.id],
  });
  expect(user.status).toBe(201);
  return { id: Number(user.body.data.id), employeeId };
}

async function newItem(code: string): Promise<number> {
  const [r] = await query<{ id: number }>(
    `INSERT INTO items (item_code, item_description, live_stock_qty) VALUES ($1, $2, 0) RETURNING id`,
    [code, `Backup test item ${code}`],
  );
  return Number(r!.id);
}

/** A decision on the item, and one history row for it, both saved by `userId`. */
async function newDecision(itemId: number, code: string, userId: number | null, userName: string): Promise<number> {
  const [d] = await query<{ id: number }>(
    `INSERT INTO inventory_stock_decisions
       (item_id, item_code, category, decision_status, plan_date, remarks, booked_qty,
        decision_owner_id, decision_owner_name, approved_by, approved_by_name, created_by, updated_by)
     VALUES ($1, $2, 'GENERAL', 'KEEP_IN_STOCK', DATE '2026-12-01', 'backup test', 2.5, $3, $4, $3, $4, $3, $3)
     RETURNING id`,
    [itemId, code, userId, userName],
  );
  await query(
    `INSERT INTO inventory_stock_decision_audits
       (decision_id, item_id, item_code, category, previous_status, new_status, action_type, reason, changed_by, changed_by_name)
     VALUES ($1, $2, $3, 'GENERAL', 'PENDING', 'KEEP_IN_STOCK', 'UPDATE', 'backup test', $4, $5)`,
    [d!.id, itemId, code, userId, userName],
  );
  return Number(d!.id);
}

/** Writes `data` as a backup file and lists it, as a backup taken at that moment would be. */
async function listBackupFile(filename: string, data: Json): Promise<number> {
  const { sha256 } = await import('../modules/admin/backup-service.js');
  const counts = Object.fromEntries(Object.entries(data).map(([t, rows]) => [t, (rows as unknown[]).length]));
  const json = JSON.stringify({
    meta: { product: 'ZOLEX Purchase-to-Store ERP', version: '1.0.0', createdAt: new Date().toISOString(), schemaVersion: '044', tableCounts: counts },
    data,
  });
  const filePath = path.join(backupsDir, filename);
  fs.writeFileSync(filePath, json, 'utf8');
  const [r] = await query<{ id: number }>(
    `INSERT INTO backup_metadata (filename, file_path, kind, status, size_bytes, checksum_sha256, table_counts, schema_version, notes, verified_at)
     VALUES ($1, $2, 'MANUAL', 'VERIFIED', $3, $4, $5::jsonb, '044', 'backup coverage test', now()) RETURNING id`,
    [filename, filePath, Buffer.byteLength(json), sha256(json), JSON.stringify(counts)],
  );
  return Number(r!.id);
}

/** The backup data as a backup file holds it (dates and numbers as JSON text), without the decision tables. */
async function olderBackupData(): Promise<Json> {
  const { collectBackupSnapshot } = await import('../db/restore.js');
  const older = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;
  // As in every backup taken before the decisions were backed up (all production backups so far).
  delete older.inventory_stock_decisions;
  delete older.inventory_stock_decision_audits;
  return older;
}

/* ── 1. The backup set ───────────────────────────────────────────────────────────────────────── */

describe('every table is in a backup, or left out on purpose', () => {
  it('the database tables are exactly the backup set plus the tables named as left out', async () => {
    const { BACKUP_TABLES, NOT_BACKED_UP } = await import('../db/restore.js');
    const tables = (await query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    )).map((r) => r.t).sort();
    expect(tables).toEqual([...BACKUP_TABLES, ...Object.keys(NOT_BACKED_UP)].sort());
    expect(new Set(BACKUP_TABLES).size).toBe(BACKUP_TABLES.length);
    expect(BACKUP_TABLES).toEqual(expect.arrayContaining(['inventory_stock_decisions', 'inventory_stock_decision_audits']));
  });

  it('the decision tables come after every table they reference, so a restore and its clear-down keep each link', async () => {
    const { BACKUP_TABLES, KEPT_WHEN_NOT_IN_BACKUP } = await import('../db/restore.js');
    const at = (t: string) => (BACKUP_TABLES as readonly string[]).indexOf(t);
    const links = await query<{ child: string; parent: string }>(
      `SELECT DISTINCT tc.table_name AS child, ccu.table_name AS parent
         FROM information_schema.table_constraints tc
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
        WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_name IN ('inventory_stock_decisions', 'inventory_stock_decision_audits')`,
    );
    expect(links.map((l) => `${l.child} -> ${l.parent}`).sort()).toEqual([
      'inventory_stock_decision_audits -> inventory_stock_decisions',
      'inventory_stock_decision_audits -> users',
      'inventory_stock_decisions -> items',
      'inventory_stock_decisions -> users',
    ]);
    for (const l of links) expect([l.child, l.parent, at(l.parent) < at(l.child)]).toEqual([l.child, l.parent, true]);
    for (const [table, rule] of Object.entries(KEPT_WHEN_NOT_IN_BACKUP)) {
      if (rule.belongsTo) expect([table, at(rule.belongsTo.table) < at(table)]).toEqual([table, true]);
    }
  });
});

/* ── 2-3. What a backup holds ────────────────────────────────────────────────────────────────── */

describe('a backup is of one moment and holds the stock decisions', () => {
  it('a save made while a backup is being read waits for it, so the file never holds half of it', async () => {
    const { collectBackupSnapshot, BACKUP_TABLES } = await import('../db/restore.js');
    const { getDatabase } = await import('../db/index.js');
    const db = await getDatabase();
    const realTransaction = db.transaction.bind(db);
    const code = `BKPSNAP${RUN}`;
    let write: Promise<unknown> | null = null;
    // Once the backup has read its first table, a new item is saved (not awaited: it must wait its turn).
    vi.spyOn(db, 'transaction').mockImplementation(((fn: (tx: Json) => Promise<unknown>) => realTransaction((tx) => fn({
      async query(sql: string, params?: unknown[]) {
        const res = await tx.query(sql, params);
        if (!write && sql === `SELECT * FROM ${BACKUP_TABLES[0]}`) write = newItem(code);
        return res;
      },
    }))) as typeof db.transaction);
    const { data, counts } = await collectBackupSnapshot();
    vi.restoreAllMocks();
    expect(write).not.toBeNull();
    await write;
    expect((data.items as Json[]).some((i) => i.item_code === code)).toBe(false);
    expect(counts.items).toBe((data.items as Json[]).length);
    expect(await query(`SELECT id FROM items WHERE item_code = $1`, [code])).toHaveLength(1); // saved once the read was done
  });

  it('a backup file holds both decision tables with every row, and is verified with them', async () => {
    const code = `BKPFILE${RUN}`;
    await newDecision(await newItem(code), code, adminId, 'Admin');
    const svc = await import('../modules/admin/backup-service.js');
    const r = await svc.createBackup({ kind: 'MANUAL', notes: 'backup coverage test', userId: null });
    expect(r.status).toBe('VERIFIED');
    const file = JSON.parse(fs.readFileSync(path.join(backupsDir, r.filename), 'utf8')) as Json;
    const decisions = await query<Json>(DECISIONS);
    const audits = await query<Json>(AUDITS);
    expect(file.data.inventory_stock_decisions).toHaveLength(decisions.length);
    expect(file.data.inventory_stock_decision_audits).toHaveLength(audits.length);
    expect(r.tableCounts).toMatchObject({ inventory_stock_decisions: decisions.length, inventory_stock_decision_audits: audits.length });
    expect(file.data.inventory_stock_decisions.map((d: Json) => d.item_code)).toContain(code);
    // The file check counts them too: a file without them is not a good backup.
    expect(svc.verifyBackupFile(r.filename, { checksum: r.checksum, counts: { ...r.tableCounts, inventory_stock_decisions: decisions.length + 1 } }))
      .toEqual([`table inventory_stock_decisions has ${decisions.length} rows, ${decisions.length + 1} were dumped`]);
  });

  it('a round trip puts back every decision and history row, and new ones after it get new ids', async () => {
    const { collectBackupSnapshot, restoreFromPayload } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const before = { d: await query<Json>(DECISIONS), a: await query<Json>(AUDITS) };
    expect(before.d.length).toBeGreaterThan(0);
    const data = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;
    // As in a database rebuilt for the restore: the id counters would hand out 1 again.
    await query(`SELECT setval(pg_get_serial_sequence('inventory_stock_decisions', 'id'), 1, false)`);
    await query(`SELECT setval(pg_get_serial_sequence('inventory_stock_decision_audits', 'id'), 1, false)`);
    const result = await withTransaction((tx) => restoreFromPayload(tx, { data }));
    expect(result.notInBackup).toEqual([]);
    expect(result.keptAsTheyWere).toEqual([]);
    expect(result.restored).toMatchObject({ inventory_stock_decisions: before.d.length, inventory_stock_decision_audits: before.a.length });
    expect(await query<Json>(DECISIONS)).toEqual(before.d);
    expect(await query<Json>(AUDITS)).toEqual(before.a);
    const code = `BKPNEXT${RUN}`;
    const next = await newDecision(await newItem(code), code, adminId, 'Admin');
    expect(next).toBeGreaterThan(Math.max(...before.d.map((d) => Number(d.id))));
    const [audit] = await query<{ id: number }>(`SELECT id FROM inventory_stock_decision_audits WHERE decision_id = $1`, [next]);
    expect(Number(audit!.id)).toBeGreaterThan(Math.max(...before.a.map((a) => Number(a.id))));
  });

  it('a restore that fails part-way leaves the data and every id counter as they were', async () => {
    const { collectBackupSnapshot, restoreFromPayload } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const code = `BKPFAIL${RUN}`;
    await newDecision(await newItem(code), code, adminId, 'Admin');
    const data = JSON.parse(JSON.stringify((await collectBackupSnapshot()).data)) as Json;
    const savedAfter = await newItem(`BKPLATE${RUN}`); // a restore would remove it; a failed one must not
    // A history row whose decision is not in the file: the restore fails there, after items were put back.
    const audits = data.inventory_stock_decision_audits as Json[];
    data.inventory_stock_decision_audits = [...audits, { ...audits[audits.length - 1], id: 999_999_999, decision_id: 999_999_999 }];
    await expect(withTransaction((tx) => restoreFromPayload(tx, { data }))).rejects.toThrow(/foreign key/);
    expect(await query(`SELECT id FROM items WHERE id = $1`, [savedAfter])).toHaveLength(1);
    // The items counter is not moved back to the file's highest id: the next item does not collide.
    expect(await newItem(`BKPNEXTLATE${RUN}`)).toBeGreaterThan(savedAfter);
  });
});

/* ── 4. A backup taken before the decisions were backed up ───────────────────────────────────── */

describe('restoring a backup that does not hold the stock decisions', () => {
  it('keeps the decisions whose item is still there, with their history, removes the rest, and says so', async () => {
    const { restoreFromPayload, keptNote } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const [kept1, kept2] = [`BKPK1${RUN}`, `BKPK2${RUN}`];
    const kept1Id = await newItem(kept1);
    const kept2Id = await newItem(kept2);
    const older = await olderBackupData();
    // After the backup: a user, an item and decisions it does not hold.
    const [late] = await query<{ id: number }>(
      `INSERT INTO users (employee_id, employee_name, password_hash) VALUES ($1, $2, '!') RETURNING id`,
      [`TBKPLATE${RUN}`, `Late user ${RUN}`],
    );
    const goneCode = `BKPGONE${RUN}`;
    const goneItem = await newItem(goneCode);
    const byLateUser = await newDecision(kept1Id, kept1, Number(late!.id), 'Late User'); // kept, no longer linked to the user
    const byAdmin = await newDecision(kept2Id, kept2, adminId, 'Admin'); // kept exactly
    const gone = await newDecision(goneItem, goneCode, adminId, 'Admin'); // its item is not in the backup
    const before = { d: await query<Json>(DECISIONS), a: await query<Json>(AUDITS) };

    const result = await withTransaction((tx) => restoreFromPayload(tx, { data: older }));

    expect(result.notInBackup).toEqual([]);
    expect(result.keptAsTheyWere).toEqual([
      { table: 'inventory_stock_decisions', rows: before.d.length - 1, usersCleared: 1, dropped: 1 },
      { table: 'inventory_stock_decision_audits', rows: before.a.length - 1, usersCleared: 1, dropped: 1 },
    ]);
    expect(result.restored).toMatchObject({ inventory_stock_decisions: before.d.length - 1, inventory_stock_decision_audits: before.a.length - 1 });
    const after = { d: await query<Json>(DECISIONS), a: await query<Json>(AUDITS) };
    expect(after.d.map((d) => Number(d.id))).toEqual(before.d.map((d) => Number(d.id)).filter((id) => id !== gone));
    expect(after.a.map((a) => Number(a.id))).toEqual(before.a.filter((a) => Number(a.decision_id) !== gone).map((a) => Number(a.id)));
    expect(after.d.find((d) => Number(d.id) === byAdmin)).toEqual(before.d.find((d) => Number(d.id) === byAdmin));
    expect(after.d.find((d) => Number(d.id) === byLateUser)).toEqual({
      ...before.d.find((d) => Number(d.id) === byLateUser), decision_owner_id: null, approved_by: null, created_by: null, updated_by: null,
    });
    expect(after.d.find((d) => Number(d.id) === byLateUser)).toMatchObject({ decision_owner_name: 'Late User', approved_by_name: 'Late User' });
    expect(after.a.find((a) => Number(a.decision_id) === byLateUser)).toMatchObject({ changed_by: null, changed_by_name: 'Late User' });
    expect(await query(`SELECT id FROM items WHERE id = $1`, [goneItem])).toEqual([]);
    expect(await query(`SELECT id FROM users WHERE id = $1`, [late!.id])).toEqual([]);

    expect(keptNote(result.keptAsTheyWere)).toBe(
      ' This backup does not hold the list of stock movement decisions (it was taken before that was backed up),' +
      ` so its ${before.d.length - 1} records were kept as they were; 1 of them keeps the names shown on it but is no longer` +
      ' linked to the user account of its owner, approver or editor (those users are not in this backup).' +
      ' 1 other record was removed: the item it was for is not in this backup.' +
      ' This backup does not hold the history of stock movement decisions (it was taken before that was backed up),' +
      ` so its ${before.a.length - 1} records were kept as they were; 1 of them keeps the name shown on it but is no longer` +
      ' linked to the user account of who made the change (those users are not in this backup).' +
      ' 1 other record was removed: the decision it belongs to was not kept.',
    );
    expect(keptNote([{ table: 'inventory_stock_decisions', rows: 0, usersCleared: 0, dropped: 3 }])).toBe(
      ' This backup does not hold the list of stock movement decisions (it was taken before that was backed up),' +
      ' and none of its 3 records could be kept: the items they were for are not in this backup.',
    );
    expect(keptNote([{ table: 'inventory_stock_decision_audits', rows: 2, usersCleared: 2, dropped: 0 }])).toMatch(
      /so its 2 records were kept as they were; 2 of them keep the names shown on them but are no longer linked to the user accounts of who made the changes \(those users are not in this backup\)\.$/,
    );
  });
});

/* ── 5. Who may download and check a backup ──────────────────────────────────────────────────── */

describe('downloading a backup takes backup.admin; checking one takes backup.create or backup.admin', () => {
  it('each right gets exactly what it should', async () => {
    const adminToken = await signInAdmin();
    const viewer = await userWith(adminToken, 'VIEW', ['backup.view']);
    const maker = await userWith(adminToken, 'MAKE', ['backup.view', 'backup.create']);
    const restorer = await userWith(adminToken, 'ADMIN', ['backup.admin']);
    const backup = await request(app).post(api('/backup')).set(auth(adminToken)).send({ notes: 'permission test' });
    expect(backup.status).toBe(201);
    const id = backup.body.data.id as number;
    const as = {
      viewer: await signIn(viewer.employeeId, PASSWORD),
      maker: await signIn(maker.employeeId, PASSWORD),
      restorer: await signIn(restorer.employeeId, PASSWORD),
      admin: adminToken,
    };
    const download = async (t: string) => (await request(app).get(api(`/backup/${id}/download`)).set(auth(t))).status;
    const verify = async (t: string) => request(app).post(api(`/backup/${id}/verify`)).set(auth(t)).send({});

    // Seeing the list is all backup.view gives: no file (it holds every password hash), no check (it writes).
    expect((await request(app).get(api('/backup')).set(auth(as.viewer))).status).toBe(200);
    expect(await download(as.viewer)).toBe(403);
    const refused = await verify(as.viewer);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toMatch(/permission/i);
    expect(await download(as.maker)).toBe(403);
    expect(await download(as.restorer)).toBe(200);
    expect(await download(as.admin)).toBe(200);
    for (const t of [as.maker, as.restorer, as.admin]) {
      const ok = await verify(t);
      expect(ok.status).toBe(200);
      expect(ok.body.data.valid).toBe(true);
    }
    const [meta] = await query<{ status: string; verified_at: string | null }>('SELECT status, verified_at FROM backup_metadata WHERE id = $1', [id]);
    expect(meta).toMatchObject({ status: 'VERIFIED' });
    expect(meta!.verified_at).not.toBeNull();
    const file = await request(app).get(api(`/backup/${id}/download`)).set(auth(as.admin));
    expect(file.headers['content-type']).toMatch(/application\/json/);
    expect(Array.isArray(file.body.data.inventory_stock_decisions)).toBe(true);
  });
});

/* ── 6. An Admin restore (last: each one replaces every backed-up table) ─────────────────────── */

describe('an Admin restore first saves the data it replaces', () => {
  /** A backup taken now through the screen, and a supplier saved after it that a restore would erase. */
  async function backupThenChange(token: string, tag: string): Promise<{ id: number; filename: string; supplier: string }> {
    const backup = await request(app).post(api('/backup')).set(auth(token)).send({ notes: `restore test ${tag}` });
    expect(backup.status).toBe(201);
    const supplier = `Saved after backup ${tag} ${RUN}`;
    expect((await request(app).post(api('/suppliers')).set(auth(token)).send({ supplierName: supplier })).status).toBe(201);
    return { id: backup.body.data.id as number, filename: backup.body.data.filename as string, supplier };
  }
  const supplierCount = async (name: string) =>
    (await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM suppliers WHERE supplier_name = $1`, [name]))[0]!.n;
  const backupsListed = async () => (await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM backup_metadata`))[0]!.n;
  const inBackups = (file: unknown) => typeof file === 'string' && path.resolve(path.dirname(file)) === path.resolve(backupsDir);

  it('when the safety backup cannot be written, nothing is restored', async () => {
    const token = await signInAdmin();
    const b = await backupThenChange(token, 'WRITE');
    const listed = await backupsListed();
    const realWrite = fs.writeFileSync;
    // The disk is full the moment the safety backup is written (and only then).
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (inBackups(file)) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      return (realWrite as (...args: unknown[]) => void)(file, ...rest);
    }) as typeof fs.writeFileSync);

    const res = await request(app).post(api(`/backup/${b.id}/restore`)).set(auth(token)).send({ confirm: 'RESTORE' });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(
      'Nothing was restored. The current data has to be backed up first, and that backup could not be taken: ENOSPC: no space left on device, write',
    );
    expect(await supplierCount(b.supplier)).toBe(1);
    expect(await backupsListed()).toBe(listed);
    expect(await query(`SELECT id FROM audit_logs WHERE action = 'RESTORE_BACKUP' AND entity_id = $1`, [String(b.id)])).toEqual([]);
    expect((await request(app).get(api('/backup')).set(auth(token))).status).toBe(200); // still signed in: nothing was replaced
  });

  it('when the safety backup fails its check, nothing is restored', async () => {
    const token = await signInAdmin();
    const b = await backupThenChange(token, 'CHECK');
    const realRead = fs.readFileSync;
    // The safety backup reads back different from what was written (the file being restored reads fine).
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      const out = (realRead as (...args: unknown[]) => string | Buffer)(file, ...rest);
      return inBackups(file) && path.basename(String(file)) !== b.filename && typeof out === 'string' ? `${out} ` : out;
    }) as typeof fs.readFileSync);

    const res = await request(app).post(api(`/backup/${b.id}/restore`)).set(auth(token)).send({ confirm: 'RESTORE' });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(
      /^Nothing was restored\. The backup of the current data taken first \(zolex-backup-[^)]+\.json\) failed its check\. Try again\.$/,
    );
    const safety = /\((zolex-backup-[^)]+\.json)\)/.exec(res.body.error.message)![1];
    expect((await query<{ status: string }>('SELECT status FROM backup_metadata WHERE filename = $1', [safety]))[0]).toEqual({ status: 'CORRUPT' });
    expect(await supplierCount(b.supplier)).toBe(1);
    expect((await query<{ restored_at: unknown }>('SELECT restored_at FROM backup_metadata WHERE id = $1', [b.id]))[0]!.restored_at).toBeNull();
  });

  it('a restore of a backup without the stock decisions, by an Admin it does not hold: safety backup kept and listed, decisions kept, audit row named', async () => {
    let adminToken = await signInAdmin();
    const keepCode = `BKPRK${RUN}`;
    const keepItem = await newItem(keepCode);
    const older = await olderBackupData();
    const olderId = await listBackupFile(`zolex-backup-older-format-${RUN}.json`, older);
    const supplier = `Saved after the older backup ${RUN}`;
    expect((await request(app).post(api('/suppliers')).set(auth(adminToken)).send({ supplierName: supplier })).status).toBe(201);
    // After that backup: an Admin, and decisions it does not hold (one on an item it does not hold).
    const lateAdmin = await userWith(adminToken, 'LATE', ['backup.view', 'backup.admin']);
    const byLateAdmin = await newDecision(keepItem, keepCode, lateAdmin.id, 'Late Admin');
    const goneCode = `BKPRG${RUN}`;
    const gone = await newDecision(await newItem(goneCode), goneCode, adminId, 'Admin');
    const before = { d: await query<Json>(DECISIONS), a: await query<Json>(AUDITS) };
    const lateToken = await signIn(lateAdmin.employeeId, PASSWORD);

    const res = await request(app).post(api(`/backup/${olderId}/restore`)).set(auth(lateToken)).send({ confirm: 'RESTORE' });

    expect(res.status).toBe(200);
    const { keptNote } = await import('../db/restore.js');
    const safety = res.body.data.safetyBackup as { id: number; filename: string };
    expect(safety.filename).toMatch(/^zolex-backup-.+\.json$/);
    expect(res.body.data.keptAsTheyWere).toEqual([
      { table: 'inventory_stock_decisions', rows: before.d.length - 1, usersCleared: 1, dropped: 1 },
      { table: 'inventory_stock_decision_audits', rows: before.a.length - 1, usersCleared: 1, dropped: 1 },
    ]);
    expect(res.body.data.notInBackup).toEqual([]);
    expect(res.body.data.message).toBe(
      `Database restored from zolex-backup-older-format-${RUN}.json. The data it replaced was saved first in the backup ` +
      `${safety.filename}. All users have been signed out — sign in again to continue.${keptNote(res.body.data.keptAsTheyWere)}`,
    );

    // The restore went through: what came after the backup is gone, the decisions on items it holds are not.
    expect(await supplierCount(supplier)).toBe(0);
    expect(await query(`SELECT id FROM users WHERE id = $1`, [lateAdmin.id])).toEqual([]);
    expect((await query<Json>(DECISIONS)).map((d) => Number(d.id))).toEqual(before.d.map((d) => Number(d.id)).filter((id) => id !== gone));
    expect((await query<Json>(DECISIONS)).find((d) => Number(d.id) === byLateAdmin)).toMatchObject({ decision_owner_id: null, decision_owner_name: 'Late Admin' });

    // The safety backup holds the data as it was just before, passed its check, and is still listed (as is the restored one).
    const file = JSON.parse(fs.readFileSync(path.join(backupsDir, safety.filename), 'utf8')) as Json;
    expect(file.data.suppliers.some((s: Json) => s.supplier_name === supplier)).toBe(true);
    expect(file.data.users.some((u: Json) => Number(u.id) === lateAdmin.id)).toBe(true);
    expect(file.data.inventory_stock_decisions.map((d: Json) => Number(d.id))).toContain(gone);
    adminToken = await signInAdmin(); // the restore signed everyone out
    const list = (await request(app).get(api('/backup')).set(auth(adminToken))).body.data as Json[];
    expect(list.find((b) => b.filename === safety.filename)).toMatchObject({ id: safety.id, status: 'VERIFIED', fileExists: true, kind: 'MANUAL' });
    expect(list.find((b) => Number(b.id) === olderId)?.restored_at).toBeTruthy();
    const [row] = await query<{ created_by: unknown; restored_by: unknown }>(
      'SELECT created_by, (SELECT restored_by FROM backup_metadata WHERE id = $2) AS restored_by FROM backup_metadata WHERE id = $1', [safety.id, olderId],
    );
    expect(row).toEqual({ created_by: null, restored_by: null }); // the late Admin is not in the backup

    // The audit row names the safety backup, and who restored (by name: that account is not in the backup).
    const [audit] = await query<Json>(
      `SELECT actor_user_id, actor_employee_id, message, after_data FROM audit_logs WHERE action = 'RESTORE_BACKUP' AND entity_id = $1`, [String(olderId)],
    );
    expect(audit).toMatchObject({ actor_user_id: null, actor_employee_id: lateAdmin.employeeId });
    expect(audit!.message).toBe(`Database restored from zolex-backup-older-format-${RUN}.json. The data it replaced is in the safety backup ${safety.filename}.`);
    expect(audit!.after_data.safetyBackup).toEqual({ id: safety.id, filename: safety.filename });
    expect(audit!.after_data.keptAsTheyWere).toEqual(res.body.data.keptAsTheyWere);

    // The backup list's id counter moved past the rows put back: the next backup is recorded normally.
    const next = await request(app).post(api('/backup')).set(auth(adminToken)).send({ notes: 'after the restore' });
    expect(next.status).toBe(201);
    expect(next.body.data.id).toBeGreaterThan(safety.id);
  });
});
