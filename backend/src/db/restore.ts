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
import { txQuery, withSnapshot } from './index.js';
import {
  BACKFILL_047_SUPPLIER_CLASSIFICATION, BACKFILL_047_PO_SOURCE_VALUE, BACKFILL_047_GRN_SOURCE_VALUE,
  BACKFILL_047_REGISTER_SEED, BACKFILL_048_RUN_4856, BACKFILL_048_GRN_MODE,
} from './schema-backfills.js';

/**
 * Dump/restore order. Restoring walks it forwards and truncating walks it
 * backwards, so foreign keys hold at every step.
 */
export const BACKUP_TABLES = [
  'permissions', 'roles', 'role_permissions',
  'lookups', 'users', 'user_roles', 'user_table_preferences',
  // Sync runs reference only users. Suppliers, items and GRN headers name the run that made them
  // (migration 048, source_job_id), so the runs are restored before them.
  'google_sync_jobs',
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
  // The supplier mapping exception register (migration 047). It references suppliers, users, PO
  // and GRN headers, so it comes after all of them and is cleared before them.
  'supplier_mapping_exceptions',
  'requisition_headers', 'requisition_lines', 'requisition_approvals',
  'requisition_issues', 'requisition_issue_lines',
  'direct_issue_headers', 'direct_issue_lines',
  // Inventory module (migrations 023–025). They reference items/users with
  // ON DELETE RESTRICT, so they must be listed here: left out, a restore's
  // DELETE FROM items fails on any database that holds inventory data, and a
  // backup silently lacks every inventory movement.
  'stock_adjustments', 'inventory_items', 'inventory_transactions',
  'inventory_sync_checkpoints', 'inventory_quarantine',
  // Stock movement decisions and their history (migration 044), after items and users, which they
  // reference. A decision references its item with ON DELETE RESTRICT: left out, backups lacked
  // every decision, and once one existed every restore failed at DELETE FROM items.
  'inventory_stock_decisions', 'inventory_stock_decision_audits',
  'document_sequences', 'app_settings', 'google_sheet_mappings',
  'google_sync_errors',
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
  // Migration 051 (WP-COLS). A restore's DELETE FROM users removes the rows through ON DELETE CASCADE.
  user_table_preferences: 'per-user table layouts (UI state); a restore resets table layouts to their defaults',
};

/** How a restore keeps a table that the backup does not hold (KEPT_WHEN_NOT_IN_BACKUP). */
export interface KeptTable {
  /** What the table holds, as the restore message names it. */
  label: string;
  /** Columns naming a user. A user the backup does not hold no longer exists: the column is left blank. */
  userColumns: readonly string[];
  /** What the message says of a row left blank in a user column: for one row, then for several. */
  usersWords: readonly [string, string];
  /**
   * A row is kept only while the row it belongs to (its `column` holds that row's id in `table`, which
   * comes earlier in BACKUP_TABLES) is there after the restore. The others are removed and counted;
   * `words` (one row, then several) says why.
   */
  belongsTo?: { column: string; table: string; words: readonly [string, string] };
}

/**
 * Tables that a restore of a backup NOT holding them keeps as they are, instead of emptying them:
 * every backup taken before they were backed up lacks them, so the live table is their only copy.
 * The GSTIN register (migration 041) joined the backup set on 2026-10-25. It references only users
 * (ON DELETE SET NULL): who saved a row is kept when that user is in the backup, blank otherwise.
 * The stock movement decisions and their history (migration 044) joined it on 2026-11-22. A decision
 * also names its item, so it is kept only while the restored item list still has that item, and a
 * history row only while its decision was kept. The names written on them are kept either way.
 */
export const KEPT_WHEN_NOT_IN_BACKUP: Readonly<Record<string, KeptTable>> = {
  gstin_lookup_records: {
    label: 'the GSTIN register',
    userColumns: ['created_by', 'updated_by'],
    usersWords: ['no longer names who saved or last changed it', 'no longer name who saved or last changed them'],
  },
  inventory_stock_decisions: {
    label: 'the list of stock movement decisions',
    userColumns: ['decision_owner_id', 'approved_by', 'created_by', 'updated_by'],
    usersWords: [
      'keeps the names shown on it but is no longer linked to the user account of its owner, approver or editor',
      'keep the names shown on them but are no longer linked to the user accounts of their owners, approvers or editors',
    ],
    belongsTo: {
      column: 'item_id', table: 'items',
      words: ['the item it was for is not in this backup', 'the items they were for are not in this backup'],
    },
  },
  inventory_stock_decision_audits: {
    label: 'the history of stock movement decisions',
    userColumns: ['changed_by'],
    usersWords: [
      'keeps the name shown on it but is no longer linked to the user account of who made the change',
      'keep the names shown on them but are no longer linked to the user accounts of who made the changes',
    ],
    belongsTo: {
      column: 'decision_id', table: 'inventory_stock_decisions',
      words: ['the decision it belongs to was not kept', 'the decisions they belong to were not kept'],
    },
  },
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

/**
 * Columns that reference a row of their own table, where the referenced row must be inserted first.
 * A merged supplier (migration 047) points at the supplier it was merged into; that column cannot be
 * held back and filled in later like the lookups' columns above, because a CHECK ties it to the
 * record's verification status (MERGED exactly when it names a target). The rows are put in order
 * instead: every record after the record it points at.
 */
const SELF_REFERENCES: Record<string, string> = {
  suppliers: 'merged_into_supplier_id',
};

/**
 * Orders `rows` so that a row whose `column` names another row of the same list comes after that
 * row; the order is otherwise kept. A reference to a row not in the list is left to the foreign key
 * (it fails, as it should). A loop of references cannot be restored and is refused by name.
 */
export function orderSelfReferences<T extends Record<string, unknown>>(table: string, rows: T[], column: string): T[] {
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const placed = new Set<string>();
  const out: T[] = [];
  for (const start of rows) {
    // Walk up the chain of references from this row, then place the chain from the top down.
    const chain: T[] = [];
    const onChain = new Set<string>();
    let row: T | undefined = start;
    while (row && !placed.has(String(row.id))) {
      const id = String(row.id);
      if (onChain.has(id)) {
        throw new Error(`${table} ${id} is part of a loop of ${column} references; this backup cannot be restored as it is.`);
      }
      onChain.add(id);
      chain.push(row);
      const ref: unknown = row[column];
      row = ref === null || ref === undefined ? undefined : byId.get(String(ref));
    }
    for (const r of chain.reverse()) {
      placed.add(String(r.id));
      out.push(r);
    }
  }
  return out;
}

/** table -> set of columns whose type is json/jsonb, read from the live catalogue. */
async function loadJsonColumns(tx: Queryable): Promise<Map<string, Set<string>>> {
  const rows = await txQuery<{ table_name: string; column_name: string }>(
    tx,
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND (data_type IN ('json', 'jsonb') OR udt_name IN ('json', 'jsonb'))`,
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
   * "kept": it is in `notInBackup`. For a table whose rows belong to another's
   * (KeptTable.belongsTo), `dropped` counts the rows removed because what they
   * belong to is not there after the restore; `rows` is then what remains, 0 when
   * none could be kept.
   */
  keptAsTheyWere: { table: string; rows: number; usersCleared: number; dropped?: number }[];
  /**
   * The data steps of later migrations that were run again because the backup predates them
   * (db/schema-backfills.ts), with the rows each one changed or added. A table such a step fills
   * from the restored data (the supplier exception register) is not reported in `notInBackup`.
   */
  backfilled: { step: string; table: string; rows: number; kind: 'updated' | 'added' }[];
}

/**
 * Runs again the data steps of migrations 047 and 048 that a backup taken before them lacks, on the
 * rows just restored. Without this, a restore of any backup made before 047 would bring every
 * record the Google sync made back as a VERIFIED supplier (the column default), with no document
 * on the exception register. Each step runs only when the backup lacks what it fills in.
 */
async function rerunSchemaBackfills(
  tx: Queryable,
  payload: BackupPayload,
): Promise<{ step: string; table: string; rows: number; kind: 'updated' | 'added'; rebuildsTable?: boolean }[]> {
  const inPayload = (t: string) => Object.prototype.hasOwnProperty.call(payload.data, t);
  // A table the backup holds rows of, whose rows lack the column (it was dumped before the column existed).
  const lacks = (table: string, column: string) => {
    const first = payload.data[table]?.[0];
    return Boolean(first) && !Object.prototype.hasOwnProperty.call(first, column);
  };
  const done: { step: string; table: string; rows: number; kind: 'updated' | 'added'; rebuildsTable?: boolean }[] = [];
  // How many rows a statement changed or added (the embedded driver reports only returned rows).
  const changed = async (sql: string) => Number((await txQuery<{ n: number }>(
    tx, `WITH changed AS (${sql} RETURNING 1) SELECT COUNT(*)::int AS n FROM changed`,
  ))[0]?.n ?? 0);
  const run = async (step: string, table: string, statements: readonly string[], rebuildsTable = false) => {
    let rows = 0;
    for (const sql of statements) rows += await changed(sql);
    done.push({ step, table, rows, kind: rebuildsTable ? 'added' : 'updated', ...(rebuildsTable ? { rebuildsTable } : {}) });
  };

  if (lacks('suppliers', 'verification_status')) {
    await run('047 supplier classification', 'suppliers', BACKFILL_047_SUPPLIER_CLASSIFICATION);
  }
  if (lacks('purchase_order_headers', 'supplier_source_value')) {
    await run('047 PO supplier source value', 'purchase_order_headers', [BACKFILL_047_PO_SOURCE_VALUE]);
  }
  if (lacks('grn_headers', 'supplier_source_value')) {
    await run('047 GRN supplier source value', 'grn_headers', [BACKFILL_047_GRN_SOURCE_VALUE]);
  }
  if (!inPayload('supplier_mapping_exceptions')) {
    await run('047 supplier exception register', 'supplier_mapping_exceptions', BACKFILL_047_REGISTER_SEED, true);
  }
  if (lacks('grn_headers', 'source_job_id')) {
    await run('048 run #4856 GRN headers', 'grn_headers', [BACKFILL_048_RUN_4856.grn_headers]);
  }
  if (lacks('items', 'source_job_id')) {
    await run('048 run #4856 items', 'items', [BACKFILL_048_RUN_4856.items]);
  }
  if (lacks('suppliers', 'source_job_id')) {
    await run('048 run #4856 suppliers', 'suppliers', [BACKFILL_048_RUN_4856.suppliers]);
  }
  // A setting the restored settings lack would be missing until the next start's seed.
  const mode = await changed(BACKFILL_048_GRN_MODE);
  if (mode > 0) done.push({ step: '048 GRN tab mode setting', table: 'app_settings', rows: mode, kind: 'added' });
  return done;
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
  const dropped: Record<string, number> = {};
  // The ids a kept row may belong to (KeptTable.belongsTo), as the restore leaves each such table.
  const parentTables = new Set(Object.values(KEPT_WHEN_NOT_IN_BACKUP).flatMap((k) => (k.belongsTo ? [k.belongsTo.table] : [])));
  const idsAfter: Record<string, Set<string>> = {};

  // Clear in reverse dependency order.
  for (const table of [...BACKUP_TABLES].reverse()) {
    await tx.query(`DELETE FROM ${table}`);
  }

  const restored: Record<string, number> = {};
  const deferred: { table: string; id: unknown; column: string; value: unknown }[] = [];

  for (const table of BACKUP_TABLES) {
    let rows = payload.data[table] ?? [];
    const rule = KEPT_WHEN_NOT_IN_BACKUP[table];
    if (kept[table] && rule) {
      const parent = rule.belongsTo;
      const parentIds = parent ? idsAfter[parent.table] : undefined;
      if (parent && !parentIds) throw new Error(`${parent.table} must come before ${table} in BACKUP_TABLES.`);
      // A row whose item (or decision) the restore did not leave in place cannot be kept: it is removed.
      const keep = parent ? kept[table]!.filter((r) => parentIds!.has(String(r[parent.column]))) : kept[table]!;
      dropped[table] = kept[table]!.length - keep.length;
      const gone = (r: Record<string, unknown>, c: string) => r[c] != null && !restoredUsers.has(String(r[c]));
      usersCleared[table] = keep.filter((r) => rule.userColumns.some((c) => gone(r, c))).length;
      // A user the backup does not hold no longer exists: who saved such a row is left blank.
      rows = keep.map((r) => ({ ...r, ...Object.fromEntries(rule.userColumns.map((c) => [c, gone(r, c) ? null : r[c]])) }));
    }
    if (parentTables.has(table)) idsAfter[table] = new Set(rows.map((r) => String(r.id)));
    const selfRef = SELF_REFERENCES[table];
    if (selfRef && rows.length > 0) rows = orderSelfReferences(table, rows, selfRef);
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
        if (jsonCols.has(c)) {
          if (v === undefined) return null;
          if (v === null && table === 'app_settings') return 'null';
          if (v === null) return null;
          return JSON.stringify(v);
        }
        if (v === null || v === undefined) return null;
        // Non-json array columns (e.g. TEXT[] on indent_approvals, migration 050)
        // must be formatted as PostgreSQL array literals: JSON.stringify produces "[]",
        // which Postgres refuses as "malformed array literal: \"[]\"".
        if (Array.isArray(v)) return '{' + v.map((x) => JSON.stringify(String(x))).join(',') + '}';
        // A non-json column holding an object can only be a composite/record.
        if (typeof v === 'object') return JSON.stringify(v);
        return v;
      });

      await tx.query(`INSERT INTO ${table} (${columnList}) VALUES (${placeholders})`, values);
    }

    restored[table] = rows.length;

    // Re-align identity sequences so new inserts cannot collide with restored ids.
    // Only ever forward, as for the MLN sequence below: a sequence value is not rolled
    // back with a restore that fails part-way, and one moved back would then hand out
    // ids that the rows still there already have.
    if (columns.includes('id')) {
      await tx.query(
        `SELECT setval(pg_get_serial_sequence('${table}', 'id'),
                       GREATEST((SELECT COALESCE(MAX(id), 0) FROM ${table}),
                                COALESCE(pg_sequence_last_value(pg_get_serial_sequence('${table}', 'id')::regclass), 0),
                                1))`,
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

  const backfilled = await rerunSchemaBackfills(tx, payload);
  const rebuiltTables = new Set(backfilled.filter((b) => b.rebuildsTable).map((b) => b.table));

  return {
    restored,
    totalRows: Object.values(restored).reduce((a, b) => a + b, 0),
    notInBackup: BACKUP_TABLES.filter((t) => !inPayload(t) && !kept[t] && !rebuiltTables.has(t)),
    backfilled: backfilled.map(({ step, table, rows, kind }) => ({ step, table, rows, kind })),
    keptAsTheyWere: BACKUP_TABLES.filter((t) => Boolean(kept[t])).map((t) => ({
      table: t, rows: restored[t] ?? 0, usersCleared: usersCleared[t] ?? 0,
      ...(KEPT_WHEN_NOT_IN_BACKUP[t]?.belongsTo ? { dropped: dropped[t] ?? 0 } : {}),
    })),
  };
}

/** The restore message's sentences about tables kept as they were (empty when there are none). */
export function keptNote(kept: RestoreResult['keptAsTheyWere']): string {
  return kept.map(({ table, rows, usersCleared, dropped = 0 }) => {
    const rule = KEPT_WHEN_NOT_IN_BACKUP[table];
    const said = ` This backup does not hold ${rule?.label ?? table} (it was taken before that was backed up)`;
    const why = (n: number) => (rule?.belongsTo?.words ?? ['what it belongs to is gone', 'what they belong to is gone'])[n === 1 ? 0 : 1];
    if (rows === 0) {
      return `${said}, and ${dropped === 1 ? 'its 1 record could not be kept' : `none of its ${dropped} records could be kept`}: ${why(dropped)}.`;
    }
    const keptWords = rows === 1 ? 'its 1 record was kept as it was' : `its ${rows} records were kept as they were`;
    const users = rule?.usersWords ?? ['no longer names who saved it', 'no longer name who saved them'];
    const clearedWords = !usersCleared ? '.'
      : `; ${usersCleared === 1 ? `1 of them ${users[0]}` : `${usersCleared} of them ${users[1]}`} (those users are not in this backup).`;
    const droppedWords = !dropped ? ''
      : ` ${dropped === 1 ? '1 other record was' : `${dropped} other records were`} removed: ${why(dropped)}.`;
    return `${said}, so ${keptWords}${clearedWords}${droppedWords}`;
  }).join('');
}

/**
 * Reads every backup table for a dump, from the live database, inside ONE snapshot
 * (db/index.ts withSnapshot). Read table by table, a backup taken while people work
 * could hold a GRN line whose GRN, or a decision whose item, was saved between two
 * of the reads, and such a file fails to restore. On a PostgreSQL server the snapshot
 * is REPEATABLE READ; PGlite runs one statement at a time anyway, and there the other
 * requests wait for the whole read instead of slipping in between two tables. Never
 * call it inside a transaction: on PGlite it would wait for that transaction forever.
 */
export function collectBackupSnapshot(): ReturnType<typeof collectBackupData> {
  return withSnapshot((tx) => collectBackupData((sql) => txQuery(tx, sql)));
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
