/**
 * "Completely new item" (owner directive 5-Dec-2026): an item the business has never asked for,
 * ordered or received. Such an item needs a URS before its indent goes for approval, or before a
 * Direct PO for it is issued (setting urs.required_for_new_items).
 *
 * History that counts:
 *   - a line on ANOTHER indent that went for approval (PENDING_APPROVAL / APPROVED / CLOSED) and was
 *     not rejected - a draft or a rejected request is not purchase history;
 *   - a line on ANOTHER purchase order that is not cancelled (drafts count: the item is being bought);
 *   - a POSTED, not removed GRN line (most store receipts have no PO line, so receipts count too).
 * Sheet-imported indents, POs and GRNs are in the same tables, so their history counts as well.
 */
import type { Queryable } from '../../db/driver.js';
import { txQuery, txQueryOne } from '../../db/index.js';

export const URS_REQUIRED_SETTING = 'urs.required_for_new_items';

export async function ursRequiredForNewItems(q: Queryable): Promise<boolean> {
  const row = await txQueryOne<{ value: unknown }>(q, 'SELECT value FROM app_settings WHERE key = $1', [URS_REQUIRED_SETTING]);
  // Migration 148 inserts the row (true) only into a database that already holds indents (the live ERP).
  // No row = OFF: a fresh empty database starts without the rule.
  return row?.value === true || row?.value === 'true';
}

/** The ids among `itemIds` that have no purchase history outside the given indent / PO. */
export async function itemsWithoutHistory(
  q: Queryable,
  itemIds: readonly number[],
  exclude: { indentId?: number | null; poId?: number | null } = {},
): Promise<Set<number>> {
  const ids = [...new Set(itemIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) return new Set();
  const rows = await txQuery<{ id: string | number }>(
    q,
    `SELECT i.id
       FROM unnest($1::bigint[]) AS i(id)
      WHERE NOT EXISTS (
              SELECT 1 FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id
               WHERE l.item_id = i.id AND h.id IS DISTINCT FROM $2::bigint
                 AND h.status IN ('PENDING_APPROVAL', 'APPROVED', 'CLOSED')
                 AND l.approval_status IS DISTINCT FROM 'REJECTED')
        AND NOT EXISTS (
              SELECT 1 FROM purchase_order_lines pl JOIN purchase_order_headers ph ON ph.id = pl.po_id
               WHERE pl.item_id = i.id AND ph.id IS DISTINCT FROM $3::bigint AND ph.status NOT IN ('CANCELLED', 'DRAFT'))
        AND NOT EXISTS (
              SELECT 1 FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
               WHERE gl.item_id = i.id AND gh.status = 'POSTED' AND gl.voided_at IS NULL)`,
    [ids, exclude.indentId ?? null, exclude.poId ?? null],
  );
  return new Set(rows.map((r) => Number(r.id)));
}
