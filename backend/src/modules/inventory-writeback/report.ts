/**
 * Inventory reconciliation (migration 080): per item, the ERP's live stock against each workbook's live
 * figure (as last read by the inventory sync) and the ERP movements the sheets do not show yet.
 *
 *   expected = sheet total (the workbooks that count the item in its Item Master unit)
 *            + ERP movements not yet confirmed on a sheet (erp-pending.ts, the sync's own rule)
 *   difference = ERP live - expected: what the next inventory sync would change (0 when in step).
 */
import { withSnapshot, txQuery } from '../../db/index.js';
import { countsTowardsStock } from '../../domain/uom.js';
import type { InventoryCategory } from '../../domain/inventory.js';
import { pendingErpMovements, describePending } from '../inventory/erp-pending.js';

export type ReconStatus = 'MATCHED' | 'WAITING_FOR_SHEET' | 'DIFFERENT' | 'NOT_IN_SHEETS' | 'UNIT_MISMATCH';

export interface ReconRow {
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  erpLive: number;
  workbooks: Array<{ category: InventoryCategory; uom: string | null; live: number; counted: boolean; syncedAt: string | null }>;
  sheetTotal: number;
  /** ERP movements the sheets do not show yet (signed), and which. */
  erpPending: number;
  pendingDocuments: string;
  expected: number;
  difference: number;
  /** Outbox entries of the item not confirmed yet, by status. */
  outbox: { pending: number; written: number; failed: number; needsDecision: number };
  status: ReconStatus;
}

export interface ReconQuery {
  search?: string;
  category?: InventoryCategory;
  onlyDifferences?: boolean;
  limit: number;
  offset: number;
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export async function inventoryReconciliation(q: ReconQuery): Promise<{
  rows: ReconRow[]; total: number; summary: Record<ReconStatus, number>; sheetsReadAt: Record<string, string | null>;
}> {
  return withSnapshot(async (tx) => {
    const items = await txQuery<{
      id: string; item_code: string; item_name: string; uom: string | null; erp_live: number;
      workbooks: Array<{ category: InventoryCategory; uom: string | null; live: number; synced_at: string | null }>;
      pending: number; written: number; failed: number; decision: number;
    }>(
      tx,
      `WITH sheet AS (
         SELECT upper(item_code) AS code, category, primary_uom, SUM(live_stock_qty)::float8 AS live, MAX(last_sync_at) AS synced_at
           FROM inventory_items
          WHERE deleted_at IS NULL AND source_tab IS NOT NULL AND source_row_index IS NOT NULL
          GROUP BY upper(item_code), category, primary_uom),
       ob AS (
         SELECT upper(item_code) AS code,
                COUNT(*) FILTER (WHERE status IN ('PENDING', 'COVERED_BY_STORE_GRN') OR (status = 'SYNCING' AND written_at IS NULL))::int AS pending,
                COUNT(*) FILTER (WHERE status = 'SYNCING' AND written_at IS NOT NULL)::int AS written,
                COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed,
                COUNT(*) FILTER (WHERE status = 'NEEDS_DECISION')::int AS decision
           FROM inventory_sheet_outbox WHERE status <> 'CONFIRMED' GROUP BY upper(item_code))
       SELECT i.id, i.item_code, i.item_description AS item_name, u.code AS uom, i.live_stock_qty::float8 AS erp_live,
              COALESCE(json_agg(json_build_object('category', s.category, 'uom', s.primary_uom, 'live', s.live, 'synced_at', s.synced_at)
                                ORDER BY s.category) FILTER (WHERE s.category IS NOT NULL), '[]'::json) AS workbooks,
              COALESCE(MAX(ob.pending), 0) AS pending, COALESCE(MAX(ob.written), 0) AS written,
              COALESCE(MAX(ob.failed), 0) AS failed, COALESCE(MAX(ob.decision), 0) AS decision
         FROM items i
         LEFT JOIN lookups u ON u.id = i.uom_id
         LEFT JOIN sheet s ON s.code = upper(i.item_code)
         LEFT JOIN ob ON ob.code = upper(i.item_code)
        WHERE i.deleted_at IS NULL AND (s.code IS NOT NULL OR ob.code IS NOT NULL)
          AND ($1::text IS NULL OR i.item_code ILIKE '%' || $1 || '%' OR i.item_description ILIKE '%' || $1 || '%')
          AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM sheet s2 WHERE s2.code = upper(i.item_code) AND s2.category = $2))
        GROUP BY i.id, u.code
        ORDER BY i.item_code`,
      [q.search?.trim() || null, q.category ?? null],
    );
    const pending = await pendingErpMovements(tx, items.map((i) => Number(i.id)));
    const summary: Record<ReconStatus, number> = { MATCHED: 0, WAITING_FOR_SHEET: 0, DIFFERENT: 0, NOT_IN_SHEETS: 0, UNIT_MISMATCH: 0 };
    const rows: ReconRow[] = items.map((i) => {
      const units = i.workbooks.map((w) => w.uom);
      const workbooks = i.workbooks.map((w) => ({
        category: w.category, uom: w.uom, live: round4(Number(w.live)), counted: countsTowardsStock(i.uom, w.uom, units),
        syncedAt: w.synced_at,
      }));
      const counted = workbooks.filter((w) => w.counted);
      const p = pending.get(Number(i.id));
      const sheetTotal = round4(counted.reduce((a, w) => a + w.live, 0));
      const erpPending = p?.net ?? 0;
      const expected = Math.max(0, round4(sheetTotal + erpPending));
      const erpLive = round4(Number(i.erp_live));
      const difference = round4(erpLive - expected);
      const status: ReconStatus = workbooks.length === 0 ? 'NOT_IN_SHEETS'
        : counted.length === 0 ? 'UNIT_MISMATCH'
          : Math.abs(difference) >= 0.001 ? 'DIFFERENT'
            : erpPending !== 0 || i.pending + i.written + i.failed + i.decision > 0 ? 'WAITING_FOR_SHEET' : 'MATCHED';
      summary[status] += 1;
      return {
        itemId: Number(i.id), itemCode: i.item_code, itemName: i.item_name, uom: i.uom, erpLive, workbooks, sheetTotal,
        erpPending, pendingDocuments: p ? describePending(p) : '', expected, difference,
        outbox: { pending: i.pending, written: i.written, failed: i.failed, needsDecision: i.decision },
        status,
      };
    });
    const filtered = q.onlyDifferences ? rows.filter((r) => r.status !== 'MATCHED') : rows;
    const readAt = await txQuery<{ category: string; at: string | null }>(
      tx,
      `SELECT DISTINCT ON (category) category, created_at::text AS at FROM inventory_sync_checkpoints
        WHERE tab_name = '(all tabs)' AND status IN ('SUCCESS', 'PARTIAL') ORDER BY category, id DESC`,
    );
    return {
      rows: filtered.slice(q.offset, q.offset + q.limit),
      total: filtered.length,
      summary,
      sheetsReadAt: Object.fromEntries(readAt.map((r) => [r.category, r.at])),
    };
  });
}
