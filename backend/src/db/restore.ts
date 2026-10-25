/**
 * Backup payload restore — the single implementation used by BOTH the Admin
 * Backup screen and the `db:restore` CLI (build brief §54: no duplicate logic).
 *
 * The subtlety this exists to get right: `jsonb` columns must be re-serialised on
 * the way back in. A jsonb value that happens to be a JSON *string* (for example
 * the sync sheet id) comes out of PostgreSQL as a plain JS string, and passing it
 * back raw makes the server try to parse it as JSON and fail. Column types are
 * therefore read from the catalogue rather than guessed from the JavaScript type.
 */
import type { Queryable } from './driver.js';
import { txQuery } from './index.js';

/**
 * Dump/restore order. Restoring walks it forwards and truncating walks it
 * backwards, so foreign keys hold at every step.
 */
export const BACKUP_TABLES = [
  'permissions', 'roles', 'role_permissions',
  'lookups', 'users', 'user_roles',
  'suppliers', 'items',
  // The GSTIN register (migrations 041–043). It references only users (ON DELETE SET NULL): left
  // out, backups lacked every saved taxpayer record, and a restore's DELETE FROM users blanked who
  // saved each one.
  'gstin_lookup_records',
  'purchase_indent_headers', 'purchase_indent_lines', 'indent_approvals', 'auto_indents',
  'purchase_order_headers', 'purchase_order_lines', 'po_indent_sources',
  'grn_headers', 'grn_lines', 'grn_line_mlns', 'qc_inspections', 'stock_ledger',
  // The store receipts the GRN link repair held back (migration 030). Left out, a
  // restore would show every PO with such a receipt as genuinely pending again.
  'store_grn_link_holds',
  'requisition_headers', 'requisition_lines', 'requisition_approvals',
  'requisition_issues', 'requisition_issue_lines',
  'direct_issue_headers', 'direct_issue_lines',
  // Inventory module (migrations 023–025). They reference items/users with
  // ON DELETE RESTRICT, so they must be listed here: left out, a restore's
  // DELETE FROM items fails on any database that holds inventory data, and a
  // backup silently lacks every inventory movement.
  'stock_adjustments', 'inventory_items', 'inventory_transactions',
  'inventory_sync_checkpoints', 'inventory_quarantine',
  'document_sequences', 'app_settings', 'google_sheet_mappings',
  'google_sync_jobs', 'google_sync_errors',
  'import_jobs', 'import_rows',
  'audit_logs', 'backup_metadata',
] as const;

export type BackupTable = (typeof BACKUP_TABLES)[number];

/**
 * Every other table, with why it is not in a backup. A test compares the database's tables with
 * BACKUP_TABLES plus this list, so a new table cannot be left out of backups without anyone noticing.
 */
export const NOT_BACKED_UP: Readonly<Record<string, string>> = {
  schema_migrations: 'the schema history of the database the backup is restored into',
  user_sessions: 'sign-in sessions; a restore signs everyone in again',
  idempotency_keys: 'short-lived request de-duplication keys',
  google_db_health: 'Google replica bookkeeping (operational state of the sheet mirror, not business records)',
  google_db_imports: 'Google replica bookkeeping (operational state of the sheet mirror, not business records)',
  google_db_jobs: 'Google replica bookkeeping (operational state of the sheet mirror, not business records)',
  google_db_outbox: 'Google replica bookkeeping (operational state of the sheet mirror, not business records)',
  google_db_rows: 'Google replica bookkeeping (operational state of the sheet mirror, not business records)',
  google_db_state: 'Google replica bookkeeping (operational state of the sheet mirror, not business records)',
};

/**
 * Tables that a restore of a backup NOT holding them keeps as they are, instead of emptying them:
 * every backup taken before they were backed up lacks them, so the live table is their only copy.
 * The GSTIN register (migration 041) joined the backup set on 2026-10-25. It references only users
 * (ON DELETE SET NULL): who saved a row is kept when that user is in the backup, blank otherwise.
 */
export const KEPT_WHEN_NOT_IN_BACKUP: Readonly<Record<string, { label: string; userColumns: readonly string[] }>> = {
  gstin_lookup_records: { label: 'the GSTIN register', userColumns: ['created_by', 'updated_by'] },
};

export interface BackupPayload {
  meta?: {
    product?: string;
    version?: string;
    createdAt?: string;
    schemaVersion?: string;
    tableCounts?: Record<string, number>;
  };
  data: Record<string, Record<string, unknown>[]>;
}

/**
 * `lookups.created_by`/`updated_by` reference `users`, and `users.department_id`
 * references `lookups` — a genuine circular foreign key. `lookups` must still
 * insert before `users` (department_id needs the row to already exist), so both
 * user-referencing columns are left NULL on the way in and backfilled once
 * `users` exists. `lookups.parent_id` is self-referential (Sub Main Group ->
 * Main Group) and `SELECT *` gives no ordering guarantee a child won't be read
 * before its parent, so it is deferred the same way. Only surfaces once a
 * lookup row actually carries one of these — a fresh/system-only database
 * never hits it, which is why this shipped unnoticed.
 */
const DEFERRED_COLUMNS: Record<string, string[]> = {
  lookups: ['created_by', 'updated_by', 'parent_id'],
};

/** table -> set of columns whose type is json/jsonb, read from the live catalogue. */
async function loadJsonColumns(tx: Queryable): Promise<Map<string, Set<string>>> {
  const rows = await txQuery<{ table_name: string; column_name: string }>(
    tx,
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type IN ('json', 'jsonb')`,
  );
  const map = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = map.get(r.table_name) ?? new Set<string>();
    set.add(r.column_name);
    map.set(r.table_name, set);
  }
  return map;
}

/**
 * table -> set of columns the database computes for itself (GENERATED ALWAYS
 * AS). Re-inserting one is an error, and omitting it is also how a restore
 * proves the stored figures were consistent: they are recomputed from the
 * inputs. Read from the live catalogue rather than hand-kept, so a later
 * migration that adds a generated column (as `gst_amount` once did) can never
 * silently break restore again the way a static list did.
 */
async function loadGeneratedColumns(tx: Queryable): Promise<Map<string, Set<string>>> {
  const rows = await txQuery<{ table_name: string; column_name: string }>(
    tx,
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND is_generated = 'ALWAYS'`,
  );
  const map = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = map.get(r.table_name) ?? new Set<string>();
    set.add(r.column_name);
    map.set(r.table_name, set);
  }
  return map;
}

export interface RestoreResult {
  restored: Record<string, number>;
  totalRows: number;
  /**
   * Tables the backup file does not contain at all (it predates them). They are
   * left empty, exactly as they were at the backup's point in time — reported
   * so the operator knows, e.g., to run the inventory sync again.
   */
  notInBackup: string[];
  /**
   * Tables the backup file does not contain whose rows were kept as they were
   * (KEPT_WHEN_NOT_IN_BACKUP), with how many rows, and how many of those no longer
   * name who saved them (users the backup does not hold). An empty table is not
   * "kept": it is in `notInBackup`.
   */
  keptAsTheyWere: { table: string; rows: number; usersCleared: number }[];
}

/**
 * Replaces the contents of every backup table with the payload.
 * MUST be called inside a transaction: either the database ends up exactly as the
 * backup described, or it is left completely untouched. Once that transaction has
 * committed, the caller analyses the database (statistics.ts analyseDatabase): the
 * restored rows have no planner statistics, and without them the receipt evidence
 * summary took 76.7 s on a copy restored from the 2026-10-17 backup.
 */
export async function restoreFromPayload(
  tx: Queryable,
  payload: BackupPayload,
): Promise<RestoreResult> {
  const jsonColumns = await loadJsonColumns(tx);
  const generatedColumns = await loadGeneratedColumns(tx);
  const inPayload = (t: string) => Object.prototype.hasOwnProperty.call(payload.data, t);

  // The rows of a table the backup lacks but that is kept as it is, read before anything is cleared.
  // An empty table (a fresh or rebuilt database) has nothing to keep: it is reported as not in the backup.
  const kept: Record<string, Record<string, unknown>[]> = {};
  for (const table of Object.keys(KEPT_WHEN_NOT_IN_BACKUP)) {
    if (inPayload(table)) continue;
    const rows = await txQuery<Record<string, unknown>>(tx, `SELECT * FROM ${table}`);
    if (rows.length) kept[table] = rows;
  }
  const restoredUsers = new Set((payload.data.users ?? []).map((u) => String(u.id)));
  const usersCleared: Record<string, number> = {};

  // Clear in reverse dependency order.
  for (const table of [...BACKUP_TABLES].reverse()) {
    await tx.query(`DELETE FROM ${table}`);
  }

  const restored: Record<string, number> = {};
  const deferred: { table: string; id: unknown; column: string; value: unknown }[] = [];

  for (const table of BACKUP_TABLES) {
    const userColumns = KEPT_WHEN_NOT_IN_BACKUP[table]?.userColumns ?? [];
    const gone = (r: Record<string, unknown>, c: string) => r[c] != null && !restoredUsers.has(String(r[c]));
    if (kept[table]) usersCleared[table] = kept[table]!.filter((r) => userColumns.some((c) => gone(r, c))).length;
    const rows = kept[table]
      // A user the backup does not hold no longer exists: who saved such a row is left blank.
      ? kept[table]!.map((r) => ({ ...r, ...Object.fromEntries(userColumns.map((c) => [c, gone(r, c) ? null : r[c]])) }))
      : payload.data[table] ?? [];
    if (rows.length === 0) {
      restored[table] = 0;
      continue;
    }

    const generated = generatedColumns.get(table) ?? new Set<string>();
    const deferredCols = new Set(DEFERRED_COLUMNS[table] ?? []);
    const jsonCols = jsonColumns.get(table) ?? new Set<string>();
    const columns = Object.keys(rows[0]!).filter((c) => !generated.has(c) && !deferredCols.has(c));
    const columnList = columns.map((c) => `"${c}"`).join(',');
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(',');

    for (const row of rows) {
      const r = row as Record<string, unknown>;
      for (const col of deferredCols) {
        if (r[col] !== null && r[col] !== undefined) {
          deferred.push({ table, id: r.id, column: col, value: r[col] });
        }
      }
      const values = columns.map((c) => {
        const v = r[c];
        if (v === null || v === undefined) return null;
        // A json/jsonb column is ALWAYS re-serialised — including plain strings,
        // numbers and booleans, which must arrive as valid JSON literals.
        if (jsonCols.has(c)) return JSON.stringify(v);
        // A non-json column holding an object can only be an array/composite.
        if (typeof v === 'object') return JSON.stringify(v);
        return v;
      });

      await tx.query(`INSERT INTO ${table} (${columnList}) VALUES (${placeholders})`, values);
    }

    restored[table] = rows.length;

    // Re-align identity sequences so new inserts cannot collide with restored ids.
    if (columns.includes('id')) {
      await tx.query(
        `SELECT setval(pg_get_serial_sequence('${table}', 'id'),
                       GREATEST((SELECT COALESCE(MAX(id), 0) FROM ${table}), 1))`,
      );
    }
  }

  // Every table now exists — safe to backfill the columns that were held back
  // to break the users <-> lookups circular reference.
  for (const d of deferred) {
    await tx.query(`UPDATE ${d.table} SET "${d.column}" = $1 WHERE id = $2`, [d.value, d.id]);
  }

  // The MLN number comes from its own sequence (`mln_number_seq`, migration
  // 012), not from a table's `id`, so the per-table realignment above never
  // touches it. Left alone, a restored database hands out MLN numbers that are
  // already in `grn_line_mlns`, and the first GRN posted after a restore fails
  // with "a record with these details already exists". Move it past the
  // highest MLN that was restored. A sequence value is never rolled back, so
  // this only ever moves it forward.
  await tx.query(
    `SELECT setval('mln_number_seq',
                   GREATEST(
                     (SELECT COALESCE(MAX(NULLIF(regexp_replace(mln_no, '\\D', '', 'g'), '')::bigint), 0)
                        FROM grn_line_mlns),
                     (SELECT last_value FROM mln_number_seq),
                     1))`,
  );

  return {
    restored,
    totalRows: Object.values(restored).reduce((a, b) => a + b, 0),
    notInBackup: BACKUP_TABLES.filter((t) => !inPayload(t) && !kept[t]),
    keptAsTheyWere: BACKUP_TABLES.filter((t) => Boolean(kept[t]))
      .map((t) => ({ table: t, rows: kept[t]!.length, usersCleared: usersCleared[t] ?? 0 })),
  };
}

/** The restore message's sentences about tables kept as they were (empty when there are none). */
export function keptNote(kept: RestoreResult['keptAsTheyWere']): string {
  return kept.map(({ table, rows, usersCleared }) => {
    const label = KEPT_WHEN_NOT_IN_BACKUP[table]?.label ?? table;
    const keptWords = rows === 1 ? 'its 1 record was kept as it was' : `its ${rows} records were kept as they were`;
    const clearedWords = !usersCleared ? '.'
      : `; ${usersCleared === 1 ? '1 of them no longer names who saved or last changed it' : `${usersCleared} of them no longer name who saved or last changed them`} (those users are not in this backup).`;
    return ` This backup does not hold ${label} (it was taken before that was backed up), so ${keptWords}${clearedWords}`;
  }).join('');
}

/** Reads every backup table for a dump. Shared so dump and restore stay in step. */
export async function collectBackupData(
  runQuery: <T = Record<string, unknown>>(sql: string) => Promise<T[]>,
): Promise<{ data: Record<string, Record<string, unknown>[]>; counts: Record<string, number> }> {
  const data: Record<string, Record<string, unknown>[]> = {};
  const counts: Record<string, number> = {};
  for (const table of BACKUP_TABLES) {
    const rows = await runQuery<Record<string, unknown>>(`SELECT * FROM ${table}`);
    data[table] = rows;
    counts[table] = rows.length;
  }
  return { data, counts };
}
