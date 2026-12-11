/**
 * Rack Management quantity synchronization helper.
 * Keeps `item_rack_allocations` and `rack_movements` synchronized whenever store stock changes
 * (GRN inward/reversal, Requisition issue/reversal, Direct Issue/reversal, NRGP outward/reversal,
 * Loss & Destruction approval/reversal) without ever creating duplicate item-rack allocations.
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { dec, toQty } from '../../domain/money.js';

export interface SyncRackStockInput {
  itemId: number;
  /** Signed quantity change: positive for inward/reversal, negative for outward/deduction. */
  deltaQty: string | number;
  rackId?: number | null;
  referenceType: string;
  referenceId?: number | null;
  referenceNo?: string | null;
  userId?: number | null;
  notes?: string;
}

export async function syncItemRackStock(tx: Queryable, input: SyncRackStockInput): Promise<void> {
  const delta = dec(input.deltaQty);
  if (delta.isZero()) return;

  // Guard gracefully when migration 157 tables are absent (should never happen after boot, safe for partial test fixtures).
  const hasTable = await txQueryOne<{ ok: string | null }>(tx, `SELECT to_regclass('public.item_rack_allocations') AS ok`);
  if (!hasTable?.ok) return;

  if (input.rackId) {
    const existing = await txQueryOne<{ id: number; allocated_qty: string }>(
      tx,
      `SELECT id, allocated_qty FROM item_rack_allocations WHERE rack_id = $1 AND item_id = $2 FOR UPDATE`,
      [input.rackId, input.itemId],
    );
    const current = dec(existing?.allocated_qty ?? 0);
    const nextRaw = current.plus(delta);
    const nextQty = nextRaw.lessThan(0) ? dec(0) : nextRaw;
    const nextStr = toQty(nextQty);
    if (existing) {
      await tx.query(
        `UPDATE item_rack_allocations SET allocated_qty = $2, updated_by = $3, updated_at = now() WHERE id = $1`,
        [existing.id, nextStr, input.userId ?? null],
      );
    } else if (delta.greaterThan(0)) {
      await tx.query(
        `INSERT INTO item_rack_allocations (rack_id, item_id, allocated_qty, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (rack_id, item_id) DO UPDATE
           SET allocated_qty = EXCLUDED.allocated_qty, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [input.rackId, input.itemId, nextStr, input.userId ?? null],
      );
    } else {
      return;
    }
    await tx.query(
      `INSERT INTO rack_movements
         (rack_id, item_id, delta_qty, balance_after, reference_type, reference_id, reference_no, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        input.rackId, input.itemId, toQty(delta), nextStr,
        input.referenceType, input.referenceId ?? null, input.referenceNo ?? null,
        input.notes ?? '', input.userId ?? null,
      ],
    );
    return;
  }

  // No explicit rack specified: load item's existing allocations (primary rack first).
  const allocs = await txQuery<{ id: number; rack_id: number; allocated_qty: string; is_primary: boolean }>(
    tx,
    `SELECT id, rack_id, allocated_qty, is_primary
       FROM item_rack_allocations
      WHERE item_id = $1
      ORDER BY is_primary DESC, allocated_qty DESC, id ASC
      FOR UPDATE`,
    [input.itemId],
  );
  if (allocs.length === 0) return;

  if (delta.greaterThan(0)) {
    const target = allocs[0]!;
    const nextStr = toQty(dec(target.allocated_qty).plus(delta));
    await tx.query(
      `UPDATE item_rack_allocations SET allocated_qty = $2, updated_by = $3, updated_at = now() WHERE id = $1`,
      [target.id, nextStr, input.userId ?? null],
    );
    await tx.query(
      `INSERT INTO rack_movements
         (rack_id, item_id, delta_qty, balance_after, reference_type, reference_id, reference_no, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        target.rack_id, input.itemId, toQty(delta), nextStr,
        input.referenceType, input.referenceId ?? null, input.referenceNo ?? null,
        input.notes ?? '', input.userId ?? null,
      ],
    );
    return;
  }

  // Outward deduction across allocated racks (primary/highest balance first), clamped at 0.
  let remaining = delta.abs();
  for (const a of allocs) {
    if (remaining.lessThanOrEqualTo(0)) break;
    const avail = dec(a.allocated_qty);
    if (avail.lessThanOrEqualTo(0)) continue;
    const take = remaining.lessThanOrEqualTo(avail) ? remaining : avail;
    const nextStr = toQty(avail.minus(take));
    await tx.query(
      `UPDATE item_rack_allocations SET allocated_qty = $2, updated_by = $3, updated_at = now() WHERE id = $1`,
      [a.id, nextStr, input.userId ?? null],
    );
    await tx.query(
      `INSERT INTO rack_movements
         (rack_id, item_id, delta_qty, balance_after, reference_type, reference_id, reference_no, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        a.rack_id, input.itemId, `-${toQty(take)}`, nextStr,
        input.referenceType, input.referenceId ?? null, input.referenceNo ?? null,
        input.notes ?? '', input.userId ?? null,
      ],
    );
    remaining = remaining.minus(take);
  }
}
