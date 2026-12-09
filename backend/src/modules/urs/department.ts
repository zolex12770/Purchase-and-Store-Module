/**
 * URS Applicability — Item Master Column V (`items.urs_require`) across ALL departments.
 *
 * Replaces the previous Maintenance-department-only restriction:
 * - If Item Master Column V = YES (`items.urs_require = TRUE`), URS is enabled & required
 *   on Indent lines and Direct PO lines across ALL departments (existing or new items).
 * - If Column V = NO or blank (`items.urs_require = FALSE`), URS is not required.
 * - PO lines sourced from an indent keep their URS on the indent line.
 * - Existing saved URS records stay viewable and printable regardless.
 */
import type { Queryable } from '../../db/driver.js';
import { txQuery } from '../../db/index.js';
import { AppError } from '../../core/errors.js';

export const URS_ITEM_REQUIRED_MESSAGE = 'URS is not enabled for this item (Item Master Column V: URS Require is No).';

/**
 * SQL predicate (`TRUE` when Item Master `urs_require` is enabled for table alias `itemAlias`).
 */
export function ursItemSql(itemAlias: string): string {
  return `COALESCE(${itemAlias}.urs_require, FALSE)`;
}

/** Kept as compatibility export; URS is no longer gated by department. */
export const URS_DEPARTMENT_CODES: readonly string[] = [];
export const URS_MAINTENANCE_ONLY = URS_ITEM_REQUIRED_MESSAGE;
export function ursDepartmentSql(_alias: string): string {
  return 'TRUE';
}

export interface UrsDepartment {
  id: number;
  name: string;
}

/** No department filter applies to URS anymore; all departments follow Item Master `urs_require`. */
export async function ursDepartments(_q: Queryable): Promise<UrsDepartment[]> {
  return [];
}

/** Per line of an indent: does its item have `items.urs_require = TRUE`? */
export async function indentLinesUrsApplies(q: Queryable, indentId: number): Promise<Map<number, boolean>> {
  const rows = await txQuery<{ id: string | number; applies: boolean }>(
    q,
    `SELECT l.id, ${ursItemSql('i')} AS applies
       FROM purchase_indent_lines l
       LEFT JOIN items i ON i.id = l.item_id
      WHERE l.indent_id = $1`,
    [indentId],
  );
  return new Map(rows.map((r) => [Number(r.id), r.applies === true]));
}

/**
 * Per line of a purchase order: TRUE when it is a Direct PO line (not sourced from an indent)
 * whose item has `items.urs_require = TRUE`.
 */
export async function poLinesUrsApplies(
  q: Queryable, poId: number,
): Promise<{ lines: Map<number, boolean>; requesterDepartmentId: number | null }> {
  const rows = await txQuery<{ id: string | number | null; applies: boolean | null; requester_department_id: string | number | null }>(
    q,
    `SELECT l.id,
            (NOT EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.po_line_id = l.id) AND ${ursItemSql('i')}) AS applies,
            ru.department_id AS requester_department_id
       FROM purchase_order_headers h
       LEFT JOIN users ru ON ru.id = h.requester_user_id
       LEFT JOIN purchase_order_lines l ON l.po_id = h.id
       LEFT JOIN items i ON i.id = l.item_id
      WHERE h.id = $1`,
    [poId],
  );
  const requester = rows[0]?.requester_department_id;
  return {
    lines: new Map(rows.filter((r) => r.id != null).map((r) => [Number(r.id), r.applies === true])),
    requesterDepartmentId: requester == null ? null : Number(requester),
  };
}

/**
 * 422 when trying to create a URS on an item whose Item Master `urs_require` is FALSE.
 */
export function ursOutsideMaintenanceError(o: {
  what: string; department: string | null; field: string; directPo?: boolean; ursNo?: string | null;
}): AppError {
  const message = `${URS_ITEM_REQUIRED_MESSAGE} ${o.what} has URS disabled in Item Master`
    + `${o.ursNo ? ` (${o.ursNo} stays as a historical record: it can still be viewed and printed).` : '.'}`;
  return new AppError('BUSINESS_RULE_VIOLATION', 422, message, {
    issues: [{ field: o.field, message }],
    details: { rule: 'URS_ITEM_NOT_REQUIRED', department: o.department },
  });
}
