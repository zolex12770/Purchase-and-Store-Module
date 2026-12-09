/**
 * Main Group -> Sub Main Group dependency helpers.
 *
 * Production master data maps Main Groups to Sub Main Groups in two ways:
 *   1. Direct parent FK on lookups (`lookups.parent_id` for `SUB_MAIN_GROUP`).
 *   2. Item Master usage (`items.main_group_id` + `items.sub_main_group_id`), which also
 *      captures valid shared Sub Main Groups that belong to more than one Main Group.
 */
import { query, txQueryOne, type Queryable } from '../db/index.js';

export interface MappedSubMainGroup {
  id: number;
  code: string;
  name: string;
  parentId: number | null;
  isMapped: boolean;
}

export interface SubMainGroupListResult {
  rows: MappedSubMainGroup[];
  mappedCount: number;
  unlinkedCount: number;
}

/**
 * Lists distinct Sub Main Groups mapped to `mainGroupId` from `lookups.parent_id`
 * and active `items`. Optionally appends unlinked Sub Main Groups (`parent_id IS NULL`
 * and not yet mapped to any Main Group in active items) when explicitly requested.
 */
export async function listSubMainGroupsForMainGroup(
  mainGroupId: number,
  options?: { includeUnlinked?: boolean; includeLookupId?: number | null },
): Promise<SubMainGroupListResult> {
  const includeLookupId = options?.includeLookupId ?? -1;

  const mapped = await query<MappedSubMainGroup>(
    `SELECT l.id,
            l.code,
            l.name,
            l.parent_id AS "parentId",
            TRUE AS "isMapped"
       FROM lookups l
      WHERE l.category = 'SUB_MAIN_GROUP'
        AND l.deleted_at IS NULL
        AND (l.is_active = TRUE OR l.id = $2)
        AND (
          l.parent_id = $1
          OR EXISTS (
            SELECT 1 FROM items i
             WHERE i.deleted_at IS NULL
               AND i.sub_main_group_id = l.id
               AND i.main_group_id = $1
          )
        )
      ORDER BY l.sort_order, l.name, l.id`,
    [mainGroupId, includeLookupId],
  );

  const unlinked = await query<MappedSubMainGroup>(
    `SELECT l.id,
            l.code,
            l.name,
            l.parent_id AS "parentId",
            FALSE AS "isMapped"
       FROM lookups l
      WHERE l.category = 'SUB_MAIN_GROUP'
        AND l.deleted_at IS NULL
        AND l.is_active = TRUE
        AND l.parent_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM items i
           WHERE i.deleted_at IS NULL
             AND i.sub_main_group_id = l.id
             AND i.main_group_id IS NOT NULL
        )
      ORDER BY l.sort_order, l.name, l.id`,
  );

  const rows = options?.includeUnlinked
    ? [...mapped, ...unlinked.filter((u) => !mapped.some((m) => m.id === u.id))]
    : mapped;

  return {
    rows,
    mappedCount: mapped.length,
    unlinkedCount: unlinked.length,
  };
}

/**
 * Sets `lookups.parent_id = mainGroupId` on an unparented `SUB_MAIN_GROUP` lookup
 * when that sub-group does not belong to any other `main_group_id` in active items.
 * Multi-parent sub-groups retain `parent_id = NULL` so shared mappings stay intact.
 */
export async function linkSubMainGroupParent(
  tx: Queryable,
  mainGroupId: number | null,
  subMainGroupId: number | null,
): Promise<boolean> {
  if (!mainGroupId || !subMainGroupId) return false;

  const lookup = await txQueryOne<{ parent_id: number | null }>(
    tx,
    `SELECT parent_id
       FROM lookups
      WHERE id = $1
        AND category = 'SUB_MAIN_GROUP'
        AND deleted_at IS NULL`,
    [subMainGroupId],
  );
  if (!lookup || lookup.parent_id !== null) return false;

  const otherMain = await txQueryOne<{ id: number }>(
    tx,
    `SELECT 1 AS id
       FROM items
      WHERE deleted_at IS NULL
        AND sub_main_group_id = $1
        AND main_group_id IS NOT NULL
        AND main_group_id <> $2
      LIMIT 1`,
    [subMainGroupId, mainGroupId],
  );
  if (otherMain) return false;

  const updated = await tx.query(
    `UPDATE lookups
        SET parent_id = $2,
            updated_at = now()
      WHERE id = $1
        AND category = 'SUB_MAIN_GROUP'
        AND deleted_at IS NULL
        AND parent_id IS NULL`,
    [subMainGroupId, mainGroupId],
  );
  return updated.rowCount > 0;
}
