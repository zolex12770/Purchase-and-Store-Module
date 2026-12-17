/**
 * The live stock the ERP's Inventory & stock screens show (owner, 3-Dec-2026: "requisition issue -> live
 * stock updated ... 100% of updates visible in the application").
 *
 * inventory_items.live_stock_qty is the workbook's own figure, written only by the inventory sync. An ERP
 * requisition issue, direct issue, GRN, adjustment or their reversal moves items.live_stock_qty at once, but
 * the workbook (and so inventory_items) only after the sheet shows it and the next sync reads it. Every
 * screen that shows a workbook's live stock therefore shows
 *
 *     sheet live stock + the ERP movements the sheets do not show yet (erp-pending.ts)
 *
 * — the same pending figure the inventory sync keeps on items.live_stock_qty, so the two agree: for an
 * item counted by its workbooks, Σ (sheet + pending) over those workbooks = items.live_stock_qty (unless the
 * sync held a negative result at zero, which it reports). Stock-ledger semantics are unchanged; nothing is
 * written here.
 *
 * Which workbook a pending document belongs to (an item listed in several):
 *   1. the workbook its inventory sheet outbox entry was routed to (or the person chose);
 *   2. else the only workbook that counts the item in its Item Master unit (countsTowardsStock);
 *   3. else the counted workbook of the item's own inventory category;
 *   4. else the first counted workbook (RM, FG, TRADING, WIP, GENERAL order of the category code).
 * An item that no workbook counts in its unit gets nothing added (the sync leaves such an item alone too).
 */
import { getDatabase, txQuery, type Queryable } from '../../db/index.js';
import { countsTowardsStock } from '../../domain/uom.js';
import { pendingErpMovements, type PendingErpDocument } from './erp-pending.js';

export interface ListingPending {
  /** inventory_items.id of the workbook row the movements are added to. */
  inventoryItemId: number;
  itemId: number;
  itemCode: string;
  category: string;
  /** Signed: + adds to the sheet figure, − takes off. */
  qty: number;
  documents: PendingErpDocument[];
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

/**
 * The ERP movements not on the sheets, per workbook row (inventory_items.id). `itemIds`: only these Purchase
 * items (null: all).
 */
export async function erpPendingByListing(tx: Queryable, itemIds: number[] | null = null): Promise<Map<number, ListingPending>> {
  const out = new Map<number, ListingPending>();
  const pending = await pendingErpMovements(tx, itemIds);
  if (pending.size === 0) return out;
  const ids = [...pending.keys()];
  const rows = await txQuery<{
    ii_id: string; item_id: string; item_code: string; category: string; sheet_uom: string | null; item_uom: string | null;
    inventory_category: string | null; item_type_name: string | null; indent_type_name: string | null;
  }>(
    tx,
    `SELECT ii.id AS ii_id, i.id AS item_id, i.item_code, ii.category, ii.primary_uom AS sheet_uom, u.code AS item_uom,
            i.inventory_category, it.name AS item_type_name, indt.name AS indent_type_name
       FROM items i
       JOIN inventory_items ii ON upper(ii.item_code) = upper(i.item_code)
                              AND ii.deleted_at IS NULL AND ii.source_tab IS NOT NULL AND ii.source_row_index IS NOT NULL
       LEFT JOIN lookups u ON u.id = i.uom_id
       LEFT JOIN lookups it ON it.id = i.item_type_id
       LEFT JOIN lookups indt ON indt.id = i.indent_type_id
      WHERE i.id = ANY($1::bigint[]) AND i.deleted_at IS NULL
      ORDER BY i.id, ii.category, ii.id`,
    [ids],
  );
  const routed = await txQuery<{ code: string; doc_no: string; category: string }>(
    tx,
    `SELECT DISTINCT ON (upper(o.item_code), o.doc_no) upper(o.item_code) AS code, o.doc_no, o.category
       FROM inventory_sheet_outbox o
      WHERE o.item_id = ANY($1::bigint[]) AND o.category IS NOT NULL
      ORDER BY upper(o.item_code), o.doc_no, o.id`,
    [ids],
  );
  const routedCategory = new Map(routed.map((r) => [`${r.code}\u0000${r.doc_no}`, r.category]));

  const byItem = new Map<number, typeof rows>();
  for (const r of rows) {
    const list = byItem.get(Number(r.item_id)) ?? [];
    list.push(r);
    byItem.set(Number(r.item_id), list);
  }
  for (const [itemId, p] of pending) {
    const listings = byItem.get(itemId);
    if (!listings || listings.length === 0) continue;
    // One host row per (workbook, unit), as the sync sums a code's rows per workbook and unit.
    const groups = new Map<string, (typeof rows)[number]>();
    for (const l of listings) {
      const k = `${l.category}\u0000${l.sheet_uom ?? ''}`;
      if (!groups.has(k)) groups.set(k, l);
    }
    const all = [...groups.values()];
    const counted = all.filter((l) => countsTowardsStock(l.item_uom, l.sheet_uom, all.map((x) => x.sheet_uom)));
    if (counted.length === 0) continue;
    const code = listings[0]!.item_code.toUpperCase();
    const itemIsTrading = listings[0]!.inventory_category === 'TRADING'
      || /\bTRADING\b/i.test(listings[0]!.item_type_name ?? '')
      || /\bTRADING\b/i.test(listings[0]!.indent_type_name ?? '');
    for (const d of p.documents) {
      const want = routedCategory.get(`${code}\u0000${d.ref}`);
      const tradingDoc = itemIsTrading || want === 'TRADING' || /^Z[GI]?\/TM\//i.test(d.ref);
      const eligible = tradingDoc ? counted.filter((l) => l.category !== 'WIP') : counted;
      if (eligible.length === 0) continue;
      const host = (want ? eligible.find((l) => l.category === want) : undefined)
        ?? (eligible.length === 1 ? eligible[0] : undefined)
        ?? eligible.find((l) => l.category === l.inventory_category)
        ?? eligible[0]!;
      const id = Number(host.ii_id);
      const cur = out.get(id) ?? {
        inventoryItemId: id, itemId, itemCode: listings[0]!.item_code, category: host.category, qty: 0, documents: [],
      };
      cur.qty = round4(cur.qty + d.qty);
      cur.documents.push(d);
      out.set(id, cur);
    }
  }
  for (const [id, l] of out) if (Math.abs(l.qty) < 0.00005) out.delete(id);
  return out;
}

let columnsCache: string[] | null = null;

/** inventory_items' columns, read once per process (the derived table below repeats them by name). */
async function inventoryItemColumns(tx: Queryable): Promise<string[]> {
  if (columnsCache) return columnsCache;
  const cols = await txQuery<{ column_name: string }>(
    tx,
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'inventory_items' ORDER BY ordinal_position`,
  );
  columnsCache = cols.map((c) => c.column_name);
  return columnsCache;
}

const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/;

/**
 * A derived table to use in place of `inventory_items` in a screen's SQL (`FROM ${sql} ii`): the same
 * columns, with
 *   live_stock_qty        = sheet live stock + ERP movements not on the sheet,
 *   available_qty         = recomputed from it the way the sync computes it (live − allocated, not below 0)
 *                           for a row that has pending movements,
 * and two more: sheet_live_stock_qty (the workbook's own figure) and erp_pending_qty. Built from numbers
 * only (ids and quantities; the documents are attached by the caller from the map, never put in SQL).
 */
export async function liveInventoryItemsSql(tx?: Queryable, pending?: Map<number, ListingPending>): Promise<string> {
  const q = tx ?? await getDatabase();
  const map = pending ?? await erpPendingByListing(q);
  const cols = (await inventoryItemColumns(q)).filter((c) => SAFE_IDENT.test(c));
  const select = cols.map((c) => {
    if (c === 'live_stock_qty') {
      return '(ii0.live_stock_qty - COALESCE(ii0.qc_excluded_qty, 0) + COALESCE(ep.qty, 0))::numeric(18, 4) AS live_stock_qty';
    }
    if (c === 'available_qty') {
      return `CASE WHEN ep.qty IS NULL AND COALESCE(ii0.qc_excluded_qty, 0) = 0 THEN ii0.available_qty
                   ELSE GREATEST(ii0.live_stock_qty - COALESCE(ii0.qc_excluded_qty, 0) + COALESCE(ep.qty, 0) - COALESCE(ii0.allocated_qty, 0), 0) END AS available_qty`;
    }
    return `ii0.${c}`;
  });
  const values = [...map.values()]
    .filter((l) => Number.isFinite(Number(l.inventoryItemId)) && Number.isFinite(Number(l.qty)))
    .map((l) => `(${Math.trunc(Number(l.inventoryItemId))}::bigint, ${Number(l.qty)}::numeric)`);
  const ep = values.length > 0
    ? `(VALUES ${values.join(', ')}) AS ep(id, qty)`
    : '(SELECT NULL::bigint AS id, NULL::numeric AS qty WHERE FALSE) AS ep';
  return `(SELECT ${select.join(', ')},
            ii0.live_stock_qty AS sheet_live_stock_qty,
            COALESCE(ep.qty, 0)::numeric(18, 4) AS erp_pending_qty
       FROM inventory_items ii0
       LEFT JOIN ${ep} ON ep.id = ii0.id)`;
}

/** "ISS-20261201-0001 (REQUISITION_ISSUE) -100; ...": what a row's pending figure is made of. */
export function describeListingPending(l: ListingPending | undefined): string | null {
  if (!l) return null;
  return l.documents.slice(0, 5).map((d) => `${d.ref} (${d.types}) ${d.qty > 0 ? '+' : ''}${d.qty}`).join('; ')
    + (l.documents.length > 5 ? `; and ${l.documents.length - 5} more` : '');
}

/** For tests: forget the cached column list (a migration in the same process added a column). */
export function resetLiveStockColumns(): void {
  columnsCache = null;
}
