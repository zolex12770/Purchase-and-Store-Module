/**
 * Live Stock & Availability Validation for Requisitions (owner, 2026-12-01; upgraded 2026-12-16).
 *
 * While `requisition.restrict_zero_stock` is ON (the default):
 * 1) A requisition cannot be created, edited, submitted, or approved for an item whose
 *    Live Available Stock is zero or less.
 * 2) Requested Requisition Qty MUST NOT exceed Available Live Stock:
 *      Requested Qty <= Available Live Stock
 *    computed item-wise (summing multiple lines of the same item on the requisition) against
 *    `live_stock_qty - allocatedQty` (already held by other open PENDING_APPROVAL, APPROVED,
 *    or PARTIALLY_ISSUED requisition lines not short-closed).
 *
 * Concurrency safety: when `lock: true`, rows in `items` are locked in deterministic `ORDER BY id`
 * order `FOR UPDATE` so two simultaneous requisition creations/submissions/approvals cannot read the
 * same available balance and over-allocate stock.
 *
 * OFF: requisitions are allowed whatever the stock, subject to normal approvals and physical-stock
 * caps at Store Issue (which never allows negative stock).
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
  uomCode: string | null;
  liveStockQty: string;
  /** Balance held by other open (pending approval / approved / partially issued) requisition lines. */
  allocatedQty: string;
  /** Live stock less allocated: what a requisition can request right now. */
  availableQty: string;
  /** True when the rule is ON and the available quantity is zero or less. */
  blocked: boolean;
}

const fmt = (d: Decimal) => d.toFixed(4).replace(/\.?0+$/, '') || '0';

/** Live Available Stock per item, read now (FOR UPDATE when `lock`). */
export async function itemAvailability(
  q: Queryable,
  itemIds: readonly number[],
  opts: { lock?: boolean; ruleOn?: boolean; excludeRequisitionId?: number } = {},
): Promise<Map<number, ItemAvailability>> {
  const ids = [...new Set(itemIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Map<number, ItemAvailability>();
  if (ids.length === 0) return out;
  const ruleOn = opts.ruleOn ?? await zeroStockRestrictionOn(q);
  if (opts.lock) {
    // Deterministic lock order prevents deadlocks across concurrent multi-line requisitions.
    await txQuery(q, 'SELECT id FROM items WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [ids]);
  }
  const rows = await txQuery<{
    id: number;
    item_code: string;
    uom_code: string | null;
    live_stock_qty: string | null;
    allocated: string | null;
  }>(
    q,
    `SELECT i.id, i.item_code, u.code AS uom_code, i.live_stock_qty, a.allocated
       FROM items i
       LEFT JOIN lookups u ON u.id = i.uom_id
       LEFT JOIN (
         SELECT rl.item_id,
                SUM(CASE WHEN rl.short_closed_at IS NOT NULL THEN 0
                         ELSE GREATEST(0, rl.requested_qty - COALESCE(v.issued_qty, 0)) END) AS allocated
           FROM requisition_lines rl
           JOIN requisition_headers rh ON rh.id = rl.requisition_id
           JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
          WHERE rh.status IN ('PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_ISSUED')
            AND rl.item_id = ANY($1::bigint[])
            AND ($2::bigint IS NULL OR rh.id <> $2::bigint)
          GROUP BY rl.item_id
       ) a ON a.item_id = i.id
      WHERE i.id = ANY($1::bigint[])`,
    [ids, opts.excludeRequisitionId ?? null],
  );
  for (const r of rows) {
    const live = new Decimal(r.live_stock_qty ?? 0);
    const allocated = new Decimal(r.allocated ?? 0);
    const available = live.minus(allocated);
    out.set(Number(r.id), {
      itemId: Number(r.id),
      itemCode: r.item_code,
      uomCode: r.uom_code ?? null,
      liveStockQty: fmt(live),
      allocatedQty: fmt(allocated),
      availableQty: fmt(available),
      blocked: ruleOn && available.lessThanOrEqualTo(0),
    });
  }
  return out;
}

/**
 * Refuses (422) when `requisition.restrict_zero_stock` is ON and either:
 * - an item's Live Available Stock is <= 0 (field `lines.<index>.itemId`), OR
 * - an item's requested quantity (summed item-wise across lines on this requisition) exceeds
 *   its Live Available Stock (field `lines.<index>.requestedQty`).
 */
export async function assertRequisitionStock(
  q: Queryable,
  lines: ReadonlyArray<{ itemId: number; requestedQty?: number | string }>,
  opts: { excludeRequisitionId?: number } = {},
): Promise<void> {
  if (!(await zeroStockRestrictionOn(q))) return;
  const avail = await itemAvailability(q, lines.map((l) => l.itemId), {
    lock: true,
    ruleOn: true,
    excludeRequisitionId: opts.excludeRequisitionId,
  });

  const runningByItem = new Map<number, Decimal>();
  let hasZeroBlock = false;
  const issues: Array<{ field: string; message: string }> = [];

  lines.forEach((l, index) => {
    const itemId = Number(l.itemId);
    const a = avail.get(itemId);
    if (!a) return;

    if (a.blocked) {
      hasZeroBlock = true;
      issues.push({
        field: `lines.${index}.itemId`,
        message: `${ZERO_STOCK_MESSAGE} ${a.itemCode}: live stock ${a.liveStockQty}` +
          `${new Decimal(a.allocatedQty).greaterThan(0) ? `, already held by approved requisitions ${a.allocatedQty}` : ''}` +
          `, available ${a.availableQty}.`,
      });
      return;
    }

    if (l.requestedQty !== undefined && l.requestedQty !== null && String(l.requestedQty).trim() !== '') {
      const lineQty = new Decimal(l.requestedQty);
      const nextTotal = (runningByItem.get(itemId) ?? new Decimal(0)).plus(lineQty);
      runningByItem.set(itemId, nextTotal);
      const availableDec = new Decimal(a.availableQty);

      if (nextTotal.greaterThan(availableDec)) {
        const uomSuffix = a.uomCode ? ` ${a.uomCode}` : '';
        issues.push({
          field: `lines.${index}.requestedQty`,
          message: `Requested quantity (${fmt(nextTotal)}${uomSuffix}) exceeds available Live Stock (${a.availableQty}${uomSuffix}) for ${a.itemCode}.`,
        });
      }
    }
  });

  if (issues.length === 0) return;

  const message = hasZeroBlock
    ? `${ZERO_STOCK_MESSAGE} Remove the highlighted item(s) to continue.`
    : issues[0]!.message;
  throw ValidationError(message, issues);
}
