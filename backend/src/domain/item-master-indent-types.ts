/**
 * Indent Types come from Item Master column L (owner, 2026-12-01 evening; supersedes the
 * Supporting Master rule of 41c5821).
 *
 * Column L ("Indent Type") of the business sheet's Item Master tab is authoritative:
 *  - The Indent Type dropdown offers exactly the distinct types ACTIVE items carry when their
 *    type came from the sheet (items.indent_type_source = 'SHEET'). Case and spacing variants
 *    are one lookup (the sync's ensureLookup), and a blank, a sheet error or "Loading..." is
 *    never a value. It never depends on lookups.is_active: an administrator cannot add a value,
 *    and a sync in progress cannot remove one.
 *  - At the end of every Item Master run (alignIndentTypesWithColumnL) a blank or #N/A cell
 *    clears a SHEET-sourced item type, the Supporting Master INDENT_TYPE list is aligned with
 *    column L (its types ON, every other entry OFF, admin-made ones included, nothing deleted)
 *    and sync-made entries take the majority spelling. Every change is audited. The clearing and
 *    the switch-off are held back when the run was partial, a "Loading..." cell was seen, the tab
 *    has no Indent Type column, or the valid column-L cells fell below 50 % of the previous
 *    applied run (before the first one: of the items already classified from column L), so a bad
 *    read can never empty the list.
 *  - Choosing a type offers exactly the items filed under it (items search ?indentTypeId=);
 *    unclassified items follow indent.item_type_rule (domain/indent-item-type.ts).
 *
 * Documents keep the type they were created with (owner rule 3): those values stay readable on
 * the documents and in list filters (lookup.routes ?withHistory=true), but a NEW indent, or an
 * indent whose type is changed, must use a column-L type.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { auditIn, type AuditActor } from '../core/audit.js';
import { unavailableCellKind, unavailableValueSql } from './sheet-values.js';

export interface ItemMasterIndentType {
  id: number;
  code: string;
  name: string;
  /** Active items whose column-L cell names this type. */
  itemCount: number;
}

export interface ItemMasterIndentTypeSummary {
  types: ItemMasterIndentType[];
  activeItems: number;
  classifiedItems: number;
  unclassifiedItems: number;
}

const VALID_NAME = `NOT ${unavailableValueSql('l.name')} AND btrim(l.name) <> ''`;
/** An active item whose Indent Type the sync read from Item Master column L. */
const COLUMN_L_ITEM = `i.deleted_at IS NULL AND i.is_active = TRUE AND i.indent_type_source = 'SHEET'`;
const INDENT_TYPE_ROW = `l.category = 'INDENT_TYPE' AND l.deleted_at IS NULL AND ${VALID_NAME}`;

/** The Indent Types of Item Master column L, with item counts, by name. */
export async function listItemMasterIndentTypes(q: Queryable): Promise<ItemMasterIndentTypeSummary> {
  const rows = await txQuery<{ id: number; code: string; name: string; item_count: string }>(
    q,
    `SELECT l.id, l.code, btrim(l.name) AS name, count(*) AS item_count
       FROM items i
       JOIN lookups l ON l.id = i.indent_type_id
      WHERE ${COLUMN_L_ITEM} AND ${INDENT_TYPE_ROW}
      GROUP BY l.id, l.code, l.name
      ORDER BY upper(btrim(l.name)), l.id`,
  );
  // "Classified" = the items a type's picker can offer (any source); the rest are the
  // unclassified items the indent form offers separately (indent.item_type_rule).
  const totals = await txQueryOne<{ active: string; classified: string }>(
    q,
    `SELECT count(*) AS active,
            count(*) FILTER (WHERE l.id IS NOT NULL) AS classified
       FROM items i
       LEFT JOIN lookups l ON l.id = i.indent_type_id AND ${INDENT_TYPE_ROW}
      WHERE i.deleted_at IS NULL AND i.is_active = TRUE`,
  );
  const activeItems = Number(totals?.active ?? 0);
  const classifiedItems = Number(totals?.classified ?? 0);
  return {
    types: rows.map((r) => ({ id: Number(r.id), code: r.code, name: r.name, itemCount: Number(r.item_count) })),
    activeItems,
    classifiedItems,
    unclassifiedItems: activeItems - classifiedItems,
  };
}

/**
 * Whether a new indent (or an indent whose type changes) may use `indentTypeId`: it must be a
 * type of Item Master column L. An installation whose column L classifies no item at all has no
 * types to choose from, so the rule cannot apply and any INDENT_TYPE value is accepted.
 */
export async function isItemMasterIndentType(q: Queryable, indentTypeId: number): Promise<boolean> {
  const row = await txQueryOne<{ used: boolean; any_classified: boolean }>(
    q,
    `SELECT EXISTS (
       SELECT 1 FROM items i JOIN lookups l ON l.id = i.indent_type_id
        WHERE i.indent_type_id = $1 AND ${COLUMN_L_ITEM} AND ${INDENT_TYPE_ROW}
     ) AS used,
     EXISTS (
       SELECT 1 FROM items i JOIN lookups l ON l.id = i.indent_type_id
        WHERE ${COLUMN_L_ITEM} AND ${INDENT_TYPE_ROW}
     ) AS any_classified`,
    [indentTypeId],
  );
  return row?.used === true || row?.any_classified !== true;
}

/** Whether column L offers any Indent Type at all (a new indent must then choose one). */
export async function columnLHasIndentTypes(q: Queryable): Promise<boolean> {
  const row = await txQueryOne<{ any: boolean }>(
    q,
    `SELECT EXISTS (SELECT 1 FROM items i JOIN lookups l ON l.id = i.indent_type_id
                     WHERE ${COLUMN_L_ITEM} AND ${INDENT_TYPE_ROW}) AS any`,
  );
  return row?.any === true;
}

/* ── The Item Master run's column-L reading and its end-of-tab alignment ─────────────────── */

export type ColumnLKind = 'VALID' | 'BLANK' | 'ERROR' | 'LOADING';

/** What one column-L cell holds: a value, nothing, a sheet error (#N/A, #REF!) or "Loading...". */
export function columnLKind(raw: string | null | undefined): ColumnLKind {
  const v = (raw ?? '').trim();
  if (!v) return 'BLANK';
  return unavailableCellKind(v) ?? 'VALID';
}

/** The display spelling of a column-L value: trimmed, inner whitespace collapsed. */
export const columnLSpelling = (raw: string): string => raw.trim().replace(/\s+/g, ' ');

/** One Item Master run's reading of column L (filled row by row by the google-sync engine). */
export interface ColumnLRun {
  /** Upper-case item code -> its cell's kind, for the rows the run applied. */
  cells: Map<string, ColumnLKind>;
  /** INDENT_TYPE id -> spelling -> rows naming it that way. */
  spellings: Map<number, Map<string, number>>;
}

export const newColumnLRun = (): ColumnLRun => ({ cells: new Map(), spellings: new Map() });

/** The guard's threshold: valid cells below this share of the baseline hold the run back. */
export const COLUMN_L_MIN_VALID_RATIO = 0.5;

/** What a run's valid column-L cells are compared with (see columnLBaseline). */
export interface ColumnLBaseline {
  valid: number;
  /** LAST_RUN: the last applied run's valid cells; ITEMS: active items holding a column-L type. */
  from: 'LAST_RUN' | 'ITEMS';
}

/**
 * The guard's baseline: the valid cells of the last applied run or, before there is one (the first
 * run after deploy), the active items that already hold a type from column L — so even a first run
 * that reads a broken column (#REF! / #N/A everywhere) cannot unclassify every item. Read before
 * the run applies its rows. Null for an installation with neither.
 */
export async function columnLBaseline(q: Queryable, lastRunValid: number | null): Promise<ColumnLBaseline | null> {
  if (lastRunValid !== null && lastRunValid > 0) return { valid: lastRunValid, from: 'LAST_RUN' };
  const row = await txQueryOne<{ n: string }>(
    q,
    `SELECT count(*) AS n FROM items i JOIN lookups l ON l.id = i.indent_type_id
      WHERE ${COLUMN_L_ITEM} AND ${INDENT_TYPE_ROW}`,
  );
  const n = Number(row?.n ?? 0);
  return n > 0 ? { valid: n, from: 'ITEMS' } : null;
}

export interface ColumnLAlignment {
  /** APPLIED: cleared + switched off as column L says; HELD: only switched on (see reasons). */
  status: 'APPLIED' | 'HELD';
  reasons: string[];
  valid: number;
  blank: number;
  error: number;
  loading: number;
  /** SHEET-sourced item types cleared because their cell was blank or an error. */
  cleared: number;
  inUse: number;
  activated: number;
  deactivated: number;
  renamed: number;
}

export interface ColumnLAlignmentInput {
  run: ColumnLRun;
  /** The tab has an "Indent Type" column at all. */
  hasColumn: boolean;
  /** A batch of the run failed (rows not applied). */
  partial: boolean;
  /** A "Loading..." cell was seen anywhere in the tab. */
  loadingSeen: boolean;
  /** What the run's valid cells are compared with (columnLBaseline), or null when there is nothing. */
  baseline: ColumnLBaseline | null;
  jobId: number;
  actor: AuditActor;
}

/**
 * Makes the ERP agree with Item Master column L at the end of an Item Master run, in this order:
 * clear SHEET-sourced types whose cell is blank or an error, switch INDENT_TYPE entries on and
 * off, take the majority spelling. "Loading..." never clears anything.
 */
export async function alignIndentTypesWithColumnL(tx: Queryable, input: ColumnLAlignmentInput): Promise<ColumnLAlignment> {
  const counts = { valid: 0, blank: 0, error: 0, loading: 0 };
  for (const kind of input.run.cells.values()) {
    if (kind === 'VALID') counts.valid += 1;
    else if (kind === 'BLANK') counts.blank += 1;
    else if (kind === 'ERROR') counts.error += 1;
    else counts.loading += 1;
  }
  const reasons: string[] = [];
  if (!input.hasColumn) reasons.push('the tab has no "Indent Type" column');
  if (input.partial) reasons.push('part of the tab was not applied (a batch failed)');
  if (counts.loading > 0 || input.loadingSeen) reasons.push('cells were still "Loading..." when the tab was read');
  const base = input.baseline;
  if (base && counts.valid < base.valid * COLUMN_L_MIN_VALID_RATIO) {
    reasons.push(`only ${counts.valid} column-L cells hold an Indent Type, under half of ` + (base.from === 'LAST_RUN'
      ? `the ${base.valid} of the last applied run`
      : `the ${base.valid} items the ERP holds classified from column L (no earlier run to compare with)`));
  }
  const held = reasons.length > 0;

  const cleared = held ? 0 : await clearStaleSheetIndentTypes(tx, input.run, input.jobId, input.actor);
  const switched = await reconcileIndentTypesFromItems(tx, { allowSwitchOff: !held, jobId: input.jobId, actor: input.actor });
  const renamed = held ? 0 : await applyMajoritySpelling(tx, input.run, input.jobId, input.actor);
  return {
    status: held ? 'HELD' : 'APPLIED', reasons, ...counts, cleared,
    inUse: switched.inUse.length, activated: switched.activated.length, deactivated: switched.deactivated.length, renamed,
  };
}

/**
 * Owner rule 3 (2026-12-01): a blank or #N/A column-L cell unclassifies an item whose type came
 * from the sheet. A type set by hand (MANUAL) is kept; it is offered only if column L has it.
 * One audit row keeps every before-value.
 */
export async function clearStaleSheetIndentTypes(tx: Queryable, run: ColumnLRun, jobId: number, actor: AuditActor): Promise<number> {
  const codes = [...run.cells].filter(([, kind]) => kind === 'BLANK' || kind === 'ERROR').map(([code]) => code);
  if (codes.length === 0) return 0;
  const hit = await txQuery<{ id: number; item_code: string; indent_type_id: number; type_name: string | null }>(
    tx,
    `WITH hit AS (
       SELECT i.id, i.item_code, i.indent_type_id, l.name AS type_name
         FROM items i LEFT JOIN lookups l ON l.id = i.indent_type_id
        WHERE i.deleted_at IS NULL AND i.is_active = TRUE AND i.indent_type_source = 'SHEET'
          AND i.indent_type_id IS NOT NULL AND upper(i.item_code) = ANY($1::text[])
     )
     UPDATE items i
        SET indent_type_id = NULL, indent_type_source = NULL, updated_at = now()
       FROM hit
      WHERE i.id = hit.id
     RETURNING hit.id, hit.item_code, hit.indent_type_id, hit.type_name`,
    [codes],
  );
  if (hit.length === 0) return 0;
  hit.sort((a, b) => (a.item_code < b.item_code ? -1 : a.item_code > b.item_code ? 1 : 0));
  await auditIn(tx, {
    actor, action: 'UPDATE', entity: 'items', entityLabel: 'Indent Type from Item Master column L', source: 'GOOGLE_SYNC',
    before: {
      items: hit.map((h) => ({
        id: Number(h.id), code: h.item_code, indentTypeId: Number(h.indent_type_id), indentType: h.type_name,
        cell: run.cells.get(h.item_code.toUpperCase()) ?? null,
      })),
    },
    after: { indentType: null, count: hit.length, jobId },
    message: `${hit.length} item(s) unclassified by sync run #${jobId}: their Item Master column L (Indent Type) cell is blank ` +
      'or shows a sheet error, and their type had come from that column.',
  });
  return hit.length;
}

export interface IndentTypeReconcileResult {
  inUse: number[];
  activated: number[];
  deactivated: number[];
}

/**
 * Supporting Master INDENT_TYPE follows Item Master column L (owner rule 2): every type column L
 * carries is switched ON; every other entry (admin-made ones too) is switched OFF unless
 * `allowSwitchOff` is false (the run was held back) or column L carries nothing. Nothing is
 * deleted: documents that carry an OFF type still show it. Each change is audited.
 */
export async function reconcileIndentTypesFromItems(
  tx: Queryable,
  opts: { allowSwitchOff: boolean; jobId?: number; actor?: AuditActor },
): Promise<IndentTypeReconcileResult> {
  const inUse = (await txQuery<{ id: number }>(
    tx,
    `SELECT DISTINCT l.id FROM items i JOIN lookups l ON l.id = i.indent_type_id
      WHERE ${COLUMN_L_ITEM} AND ${INDENT_TYPE_ROW}`,
  )).map((r) => Number(r.id));
  const activated = await txQuery<{ id: number; name: string }>(
    tx,
    `UPDATE lookups SET is_active = TRUE, updated_at = now()
      WHERE id = ANY($1::bigint[]) AND is_active = FALSE AND deleted_at IS NULL
      RETURNING id, name`,
    [inUse],
  );
  const deactivated = opts.allowSwitchOff && inUse.length > 0
    ? await txQuery<{ id: number; name: string }>(
      tx,
      `UPDATE lookups SET is_active = FALSE, updated_at = now()
        WHERE category = 'INDENT_TYPE' AND deleted_at IS NULL AND is_active = TRUE
          AND id <> ALL($1::bigint[])
        RETURNING id, name`,
      [inUse],
    )
    : [];
  const run = opts.jobId ? ` by sync run #${opts.jobId}` : '';
  for (const [rows, on] of [[activated, true], [deactivated, false]] as const) {
    for (const r of rows) {
      await auditIn(tx, {
        actor: opts.actor, action: 'UPDATE', entity: 'lookup', entityId: Number(r.id), entityLabel: `Indent Type: ${r.name}`,
        source: 'GOOGLE_SYNC', before: { is_active: !on }, after: { is_active: on },
        message: on
          ? `Indent Type "${r.name}" switched on${run}: Item Master column L lists it.`
          : `Indent Type "${r.name}" switched off${run}: Item Master column L does not list it (kept for the documents that carry it).`,
      });
    }
  }
  return { inUse, activated: activated.map((r) => Number(r.id)), deactivated: deactivated.map((r) => Number(r.id)) };
}

/**
 * A sync-made type takes the spelling most column-L rows use ("Tools & Dies Purchase Indent" 114
 * over "TOOLS & DIES PURCHASE INDENT" 2); a tie goes to the alphabetically first. The run counts
 * spellings per lookup id, so every variant that resolved to one entry is weighed together.
 */
export async function applyMajoritySpelling(tx: Queryable, run: ColumnLRun, jobId: number, actor: AuditActor): Promise<number> {
  let renamed = 0;
  for (const [id, spellings] of run.spellings) {
    const best = [...spellings].filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0]?.[0];
    if (!best) continue;
    const row = await txQueryOne<{ name: string }>(
      tx,
      `UPDATE lookups l SET name = $2, updated_at = now()
         FROM (SELECT name FROM lookups WHERE id = $1) old
        WHERE l.id = $1 AND l.category = 'INDENT_TYPE' AND l.deleted_at IS NULL AND l.name <> $2
          AND COALESCE(l.extra->>'seed', '') = 'google-sync'
          -- never onto another entry's name (unique per category, case-insensitive)
          AND NOT EXISTS (SELECT 1 FROM lookups o WHERE o.category = 'INDENT_TYPE' AND o.deleted_at IS NULL
                             AND o.id <> $1 AND lower(o.name) = lower($2))
        RETURNING old.name`,
      [id, best],
    );
    if (!row) continue;
    renamed += 1;
    await auditIn(tx, {
      actor, action: 'UPDATE', entity: 'lookup', entityId: id, entityLabel: `Indent Type: ${best}`, source: 'GOOGLE_SYNC',
      before: { name: row.name }, after: { name: best },
      message: `Indent Type "${row.name}" renamed to "${best}" by sync run #${jobId}: the spelling most Item Master column L rows use.`,
    });
  }
  return renamed;
}
