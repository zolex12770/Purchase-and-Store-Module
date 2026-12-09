/**
 * Zero Live Stock Requisition restriction (owner, 2026-12-01).
 *
 * While the setting `requisition.restrict_zero_stock` is ON (the default), a requisition cannot be
 * created, saved or submitted with an item whose Live Available Stock is zero or less. Only the
 * affected lines are refused; the others are fine. OFF: requisitions are allowed whatever the stock,
 * subject to the normal permissions and approval workflow.
 *
 * Live Available Stock is the ERP's own figure (the Inventory register's "Available", and the
 * store queue's): the item's live stock less what open requisitions already hold — the balance still
 * to issue on every APPROVED or PARTIALLY_ISSUED requisition line that is not short-closed. It is read
 * from the database in the same transaction as the requisition is written (never from a cache), and
 * the items are read FOR SHARE so a concurrent issue cannot change them under the check.
 *
 * Enforced in the API (create, edit, submit) and, as a backstop for every other path (sheet import,
 * scripts), by migration 074's triggers. A database restore is never blocked.
 */
import Decimal from 'decimal.js';
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { ValidationError } from '../core/errors.js';

export const ZERO_STOCK_SETTING = 'requisition.restrict_zero_stock';
export const ZERO_STOCK_MESSAGE = 'Requisition cannot be created because Live Available Stock is zero.';

/** The rule in force, read fresh from the database. A missing or unreadable value means ON. */
export async function zeroStockRestrictionOn(q: Queryable): Promise<boolean> {
  const row = await txQueryOne<{ value: unknown }>(q, 'SELECT value FROM app_settings WHERE key = $1', [ZERO_STOCK_SETTING]);
  return row?.value !== false && row?.value !== 'false';
}

export interface ItemAvailability {
  itemId: number;
  itemCode: string;
  liveStockQty: string;
  /** Balance still to issue on open (approved / partially issued) requisition lines. */
  allocatedQty: string;
  /** Live stock less allocated: what a new requisition could still get. */
  availableQty: string;
  /** True when the rule is ON and the available quantity is zero or less. */
  blocked: boolean;
}

const fmt = (d: Decimal) => d.toFixed(4).replace(/\.?0+$/, '') || '0';

/** Live Available Stock per item, read now (FOR SHARE when `lock`). */
export async function itemAvailability(
  q: Queryable, itemIds: readonly number[], opts: { lock?: boolean; ruleOn?: boolean } = {},
): Promise<Map<number, ItemAvailability>> {
  const ids = [...new Set(itemIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Map<number, ItemAvailability>();
  if (ids.length === 0) return out;
  const ruleOn = opts.ruleOn ?? await zeroStockRestrictionOn(q);
  if (opts.lock) await txQuery(q, 'SELECT id FROM items WHERE id = ANY($1::bigint[]) ORDER BY id FOR SHARE', [ids]);
  const rows = await txQuery<{ id: number; item_code: string; live_stock_qty: string | null; allocated: string | null }>(
    q,
    `SELECT i.id, i.item_code, i.live_stock_qty, a.allocated
       FROM items i
       LEFT JOIN (
         SELECT rl.item_id,
                SUM(CASE WHEN rl.short_closed_at IS NOT NULL THEN 0
                         ELSE GREATEST(0, rl.requested_qty - COALESCE(v.issued_qty, 0)) END) AS allocated
           FROM requisition_lines rl
           JOIN requisition_headers rh ON rh.id = rl.requisition_id
           JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
          WHERE rh.status IN ('APPROVED', 'PARTIALLY_ISSUED') AND rl.item_id = ANY($1::bigint[])
          GROUP BY rl.item_id
       ) a ON a.item_id = i.id
      WHERE i.id = ANY($1::bigint[])`,
    [ids],
  );
  for (const r of rows) {
    const live = new Decimal(r.live_stock_qty ?? 0);
    const allocated = new Decimal(r.allocated ?? 0);
    const available = live.minus(allocated);
    out.set(Number(r.id), {
      itemId: Number(r.id),
      itemCode: r.item_code,
      liveStockQty: fmt(live),
      allocatedQty: fmt(allocated),
      availableQty: fmt(available),
      blocked: ruleOn && available.lessThanOrEqualTo(0),
    });
  }
  return out;
}

/**
 * Refuses (422, one issue per affected line: field `lines.<index>.itemId`) when the rule is ON and any
 * line's item has zero or negative Live Available Stock. Lines with stock are not affected.
 */
export async function assertRequisitionStock(q: Queryable, lines: ReadonlyArray<{ itemId: number }>): Promise<void> {
  if (!(await zeroStockRestrictionOn(q))) return;
  const avail = await itemAvailability(q, lines.map((l) => l.itemId), { lock: true, ruleOn: true });
  const issues = lines.flatMap((l, index) => {
    const a = avail.get(Number(l.itemId));
    if (!a || !a.blocked) return [];
    return [{
      field: `lines.${index}.itemId`,
      message: `${ZERO_STOCK_MESSAGE} ${a.itemCode}: live stock ${a.liveStockQty}` +
        `${new Decimal(a.allocatedQty).greaterThan(0) ? `, already held by approved requisitions ${a.allocatedQty}` : ''}` +
        `, available ${a.availableQty}.`,
    }];
  });
  if (issues.length > 0) {
    const codes = lines.map((l) => avail.get(Number(l.itemId))).filter((a) => a?.blocked).map((a) => a!.itemCode);
    throw ValidationError(
      `${ZERO_STOCK_MESSAGE} Remove or change the line(s) for ${[...new Set(codes)].join(', ')}.`,
      issues,
    );
  }
}
