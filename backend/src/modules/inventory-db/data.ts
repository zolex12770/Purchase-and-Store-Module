/**
 * The ERP records each tab is built from — read-only SQL, in bounded pages.
 *
 * PGlite runs inside the ERP's own process, so a long query stalls every user: movements are
 * read 4,000 rows at a time by id (keyset, no OFFSET re-sort) with a yield between pages.
 *
 * The category tabs come from the ERP's category inventory (inventory_items +
 * inventory_transactions, status POSTED, both origins) — the ERP's own ledger of the five
 * workbooks, which proves opening + Σ inward − Σ outward + Σ adjustments = live stock for
 * every item. The ERP tabs come from the Purchase-side stock: grn_line_mlns, stock_ledger
 * and items.live_stock_qty. Neither is summed into the other anywhere in the spreadsheet: they
 * are two views of stock, compared side by side on 'Stock Reconciliation'.
 */
import { query } from '../../db/index.js';
import type { InventoryCategory } from '../../domain/inventory.js';
import { parseNotes, monthLabel } from './format.js';
import { liveInventoryItemsSql } from '../inventory/live-stock.js';
import {
  type LedgerRecord, type MlnRecord, type MovementRecord, type ReconRecord, type StockRecord, type MonthFigures,
  type TabSpec, categoryTabs, tabForErpMovement,
} from './layout.js';

const PAGE = 4_000;
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

const n = (v: unknown): number => (v === null || v === undefined || v === '' ? 0 : Number(v));

/* ── Category inventory ─────────────────────────────────────────────────────── */

interface TxnRow {
  id: string; txn_no: string; origin: 'SHEET' | 'ERP'; txn_type: string; direction: 'IN' | 'OUT' | 'ADJUST';
  item_code: string; quantity: string; weight_kg: string | null; uom: string; rate: string | null; amount: string | null;
  reference_doc_no: string | null; from_location: string | null; to_location: string | null; department: string | null;
  notes: string | null; txn_date: string; source_month: string | null; source_tab: string | null;
  source_row_index: number | null; adjust_delta: string | null;
}

interface ItemRow {
  id: string; item_code: string; item_description: string; main_group: string | null; primary_uom: string | null;
  rack_id: string | null; unit_price: string | null; weight_per_1000pc_kg: string | null; opening_stock_qty: string;
  opening_weight_kg: string | null; live_stock_qty: string; live_weight_kg: string | null; purchase_code: string | null;
  /** The workbook's own figure (live_stock_qty adds the ERP movements it does not show yet, live-stock.ts). */
  sheet_live_stock_qty: string;
}

export interface CategoryData {
  category: InventoryCategory;
  stock: StockRecord[];
  /** Movement and adjustment rows by tab key, in sheet order (ERP-origin rows last). */
  movements: Map<string, MovementRecord[]>;
  /** ERP-origin movements no tab of the category takes (reported, never dropped silently). */
  unplaced: string[];
  /** Items whose opening + Σ inward − Σ outward + Σ adjustments differs from their live stock. */
  ruleMismatches: { code: string; live: number; computed: number }[];
}

async function categoryTransactions(category: InventoryCategory): Promise<TxnRow[]> {
  const out: TxnRow[] = [];
  let after = 0;
  for (;;) {
    const page = await query<TxnRow>(
      `SELECT t.id::text AS id, t.txn_no, t.origin, t.txn_type, t.direction, t.item_code, t.quantity::text AS quantity,
              t.weight_kg::text AS weight_kg, t.uom, t.rate::text AS rate, t.amount::text AS amount, t.reference_doc_no,
              t.from_location, t.to_location, t.department, t.notes, t.txn_date::text AS txn_date, t.source_month,
              t.source_tab, t.source_row_index,
              CASE WHEN t.origin = 'ERP' AND t.direction = 'ADJUST' THEN (
                SELECT SUM(sl.inward_qty - sl.outward_qty)::text FROM stock_ledger sl
                 WHERE sl.reference_type = 'INVENTORY' AND sl.reference_no = t.txn_no AND sl.txn_type <> 'INVENTORY_REVERSAL'
              ) END AS adjust_delta
         FROM inventory_transactions t
        WHERE t.category = $1 AND t.status = 'POSTED' AND t.id > $2
        ORDER BY t.id
        LIMIT ${PAGE}`,
      [category, after],
    );
    out.push(...page);
    if (page.length < PAGE) break;
    after = Number(page[page.length - 1]!.id);
    await yieldLoop();
  }
  return out;
}

export async function loadCategory(category: InventoryCategory): Promise<CategoryData> {
  // p7-inv (owner, 3-Dec): the Live Stock tab shows the live stock the ERP's screens show: the workbook's figure
  // plus the ERP movements (requisition/direct issues, ERP GRNs, adjustments, reversals) it does not show yet.
  const liveItems = await liveInventoryItemsSql();
  const items = await query<ItemRow>(
    `SELECT ii.id::text AS id, ii.item_code, ii.item_description, ii.main_group, ii.primary_uom, ii.rack_id,
            ii.unit_price::text AS unit_price, ii.weight_per_1000pc_kg::text AS weight_per_1000pc_kg,
            ii.opening_stock_qty::text AS opening_stock_qty, ii.opening_weight_kg::text AS opening_weight_kg,
            ii.live_stock_qty::text AS live_stock_qty, ii.live_weight_kg::text AS live_weight_kg,
            i.item_code AS purchase_code, ii.sheet_live_stock_qty::text AS sheet_live_stock_qty
       FROM ${liveItems} ii
       LEFT JOIN items i ON i.id = ii.item_id AND i.deleted_at IS NULL
      WHERE ii.category = $1 AND ii.deleted_at IS NULL
      ORDER BY ii.source_row_index NULLS LAST, ii.id`,
    [category],
  );
  await yieldLoop();
  const txns = await categoryTransactions(category);

  const tabs = categoryTabs(category);
  const stockSpec = tabs.find((t) => t.kind === 'STOCK')!;
  const bySourceTab = new Map(tabs.filter((t) => t.sourceTab).map((t) => [t.sourceTab!, t]));
  const itemByCode = new Map(items.map((i) => [i.item_code.toUpperCase(), i]));

  const movements = new Map<string, MovementRecord[]>();
  for (const t of tabs) if (t.kind !== 'STOCK') movements.set(t.key, []);
  const unplaced: string[] = [];
  const sortKey = new Map<string, [number, number, number]>();

  for (const t of txns) {
    const spec: TabSpec | null | undefined = t.origin === 'SHEET'
      ? bySourceTab.get(t.source_tab ?? '')
      : tabForErpMovement(category, t.txn_type, t.direction);
    if (!spec) { unplaced.push(t.txn_no); continue; }
    const item = itemByCode.get(t.item_code.toUpperCase());
    const qty = n(t.quantity);
    let signed = qty;
    if (spec.kind === 'ADJUSTMENT') {
      if (t.origin === 'ERP' && t.direction === 'ADJUST') signed = n(t.adjust_delta);
      else signed = t.direction === 'OUT' ? -qty : qty;
    }
    const rec: MovementRecord = {
      key: t.txn_no,
      origin: t.origin,
      txnType: t.txn_type,
      direction: t.direction,
      code: t.item_code,
      qty,
      signedQty: signed,
      weight: t.weight_kg === null ? null : n(t.weight_kg),
      uom: t.uom ?? '',
      rate: n(t.rate),
      amount: n(t.amount),
      refNo: (t.reference_doc_no ?? '').trim(),
      fromLoc: (t.from_location ?? '').trim(),
      toLoc: (t.to_location ?? '').trim(),
      dept: (t.department ?? '').trim(),
      date: t.txn_date,
      month: t.origin === 'SHEET' && t.source_month ? t.source_month : monthLabel(t.txn_date),
      notes: t.origin === 'SHEET' ? parseNotes(t.notes) : { ...parseNotes(null), description: '' },
      itemDescription: item?.item_description ?? '',
      mainGroup: item?.main_group ?? '',
      rack: item?.rack_id ?? '',
      weight1000: n(item?.weight_per_1000pc_kg),
    };
    movements.get(spec.key)!.push(rec);
    sortKey.set(rec.key, [t.origin === 'ERP' ? 1 : 0, t.source_row_index ?? Number.MAX_SAFE_INTEGER, Number(t.id)]);
  }
  for (const list of movements.values()) {
    list.sort((a, b) => {
      const x = sortKey.get(a.key)!; const y = sortKey.get(b.key)!;
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    });
  }

  // Month figures and adjustment totals per item, from the same rows the tabs show.
  const empty = (): MonthFigures => ({ inQty: 0, inKg: 0, inAmt: 0, outQty: 0, outKg: 0, outAmt: 0 });
  const months = new Map<string, Record<string, MonthFigures>>();
  const adjust = new Map<string, number>();
  for (const spec of tabs) {
    if (spec.kind === 'STOCK') continue;
    for (const m of movements.get(spec.key) ?? []) {
      const k = m.code.toUpperCase();
      if (spec.kind === 'ADJUSTMENT') { adjust.set(k, (adjust.get(k) ?? 0) + m.signedQty); continue; }
      const byMonth = months.get(k) ?? {};
      const f = byMonth[m.month] ?? empty();
      const kg = m.weight ?? 0;
      if (m.direction === 'IN') { f.inQty += m.qty; f.inKg += kg; f.inAmt += m.amount; }
      else { f.outQty += m.qty; f.outKg += kg; f.outAmt += m.amount; }
      byMonth[m.month] = f;
      months.set(k, byMonth);
    }
  }

  const ruleMismatches: CategoryData['ruleMismatches'] = [];
  const stock: StockRecord[] = items.map((i) => {
    const k = i.item_code.toUpperCase();
    const byMonth = months.get(k) ?? {};
    const rec: StockRecord = {
      key: `II-${i.id}`,
      code: i.item_code,
      description: i.item_description ?? '',
      mainGroup: i.main_group ?? '',
      uom: i.primary_uom ?? '',
      rack: i.rack_id ?? '',
      rate: n(i.unit_price),
      weight1000: n(i.weight_per_1000pc_kg),
      opening: n(i.opening_stock_qty),
      openingWeight: n(i.opening_weight_kg),
      live: n(i.live_stock_qty),
      liveWeight: i.live_weight_kg === null ? null : n(i.live_weight_kg),
      adjustment: Math.round((adjust.get(k) ?? 0) * 10000) / 10000,
      purchaseCode: i.purchase_code ?? '',
      months: byMonth,
    };
    const inward = Object.values(byMonth).reduce((s, f) => s + f.inQty, 0);
    const outward = Object.values(byMonth).reduce((s, f) => s + f.outQty, 0);
    const computed = Math.round((rec.opening + inward - outward + rec.adjustment) * 10000) / 10000;
    // The sheet's rule explains the sheet's own figure; the ERP movements added to it are not register rows.
    const sheetLive = n(i.sheet_live_stock_qty);
    if (Math.abs(computed - sheetLive) >= 0.001) ruleMismatches.push({ code: rec.code, live: sheetLive, computed });
    return rec;
  });
  void stockSpec;
  return { category, stock, movements, unplaced, ruleMismatches };
}

/* ── Purchase-side stock: MLNs, ledger, reconciliation ──────────────────────── */

const ISSUED_BY_MLN = `SELECT mln_no, SUM(outward_qty - inward_qty) AS issued
                         FROM stock_ledger
                        WHERE mln_no IS NOT NULL AND mln_no <> '' AND txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL')
                        GROUP BY mln_no`;

export async function loadMlns(): Promise<MlnRecord[]> {
  const out: MlnRecord[] = [];
  let after = 0;
  for (;;) {
    const page = await query<Record<string, string | null>>(
      `SELECT m.id::text AS id, m.mln_no, gh.grn_no, gh.grn_date::text AS grn_date, gh.status AS grn_status,
              COALESCE(gh.qc_status, '') AS qc_status, COALESCE(s.supplier_name, '') AS supplier,
              i.item_code, COALESCE(NULLIF(gl.item_description, ''), i.item_description) AS item_name,
              i.inventory_category AS category, COALESCE(u.code, '') AS uom,
              gl.grn_qty::text AS grn_qty, gl.accepted_qty::text AS accepted_qty, gl.rejected_qty::text AS rejected_qty,
              m.qty::text AS mln_qty, COALESCE(o.issued, 0)::text AS issued, COALESCE(m.location, '') AS location,
              COALESCE(m.batch_no, '') AS batch_no, COALESCE(poh.po_no, '') AS po_no, COALESCE(gh.invoice_no, '') AS invoice_no
         FROM grn_line_mlns m
         JOIN grn_lines gl ON gl.id = m.grn_line_id AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not a receipt
         JOIN grn_headers gh ON gh.id = m.grn_id
         JOIN items i ON i.id = m.item_id
         LEFT JOIN suppliers s ON s.id = gh.supplier_id
         LEFT JOIN lookups u ON u.id = COALESCE(m.uom_id, gl.uom_id, i.uom_id)
         LEFT JOIN purchase_order_headers poh ON poh.id = gh.po_id
         LEFT JOIN (${ISSUED_BY_MLN}) o ON o.mln_no = m.mln_no
        WHERE m.id > $1
        ORDER BY m.id
        LIMIT ${PAGE}`,
      [after],
    );
    for (const r of page) {
      const mlnQty = n(r.mln_qty);
      const issued = n(r.issued);
      out.push({
        key: String(r.mln_no),
        mlnNo: String(r.mln_no),
        grnNo: String(r.grn_no ?? ''),
        grnDate: String(r.grn_date ?? ''),
        grnStatus: String(r.grn_status ?? ''),
        qcStatus: String(r.qc_status ?? ''),
        supplier: String(r.supplier ?? ''),
        itemCode: String(r.item_code ?? ''),
        itemName: String(r.item_name ?? ''),
        category: String(r.category ?? ''),
        uom: String(r.uom ?? ''),
        receivedQty: n(r.grn_qty),
        acceptedQty: r.accepted_qty === null ? null : n(r.accepted_qty),
        rejectedQty: r.rejected_qty === null ? null : n(r.rejected_qty),
        mlnQty,
        issuedQty: issued,
        // What an issue may still take: getEligibleMlnsForItem's rule (posted GRNs only).
        availableQty: r.grn_status === 'POSTED' ? Math.round((mlnQty - issued) * 10000) / 10000 : 0,
        location: String(r.location ?? ''),
        batchNo: String(r.batch_no ?? ''),
        poNo: String(r.po_no ?? ''),
        invoiceNo: String(r.invoice_no ?? ''),
      });
    }
    if (page.length < PAGE) break;
    after = Number(page[page.length - 1]!.id);
    await yieldLoop();
  }
  return out;
}

export async function loadLedger(): Promise<LedgerRecord[]> {
  const out: LedgerRecord[] = [];
  let after = 0;
  for (;;) {
    const page = await query<Record<string, string | null>>(
      `SELECT sl.id::text AS id, sl.txn_date::text AS txn_date, sl.txn_type, sl.reference_type, sl.reference_no, sl.mln_no,
              i.item_code, i.item_description, i.inventory_category, COALESCE(u.code, '') AS uom,
              sl.inward_qty::text AS inward_qty, sl.outward_qty::text AS outward_qty, sl.balance_qty::text AS balance_qty,
              sl.location, sl.batch_no, COALESCE(s.supplier_name, '') AS supplier, COALESCE(sl.remarks, '') AS remarks,
              to_char(sl.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS entered_at
         FROM stock_ledger sl
         JOIN items i ON i.id = sl.item_id
         LEFT JOIN lookups u ON u.id = COALESCE(sl.uom_id, i.uom_id)
         LEFT JOIN suppliers s ON s.id = sl.supplier_id
        WHERE sl.id > $1
        ORDER BY sl.id
        LIMIT ${PAGE}`,
      [after],
    );
    for (const r of page) {
      out.push({
        key: `SL-${r.id}`,
        date: String(r.txn_date ?? ''),
        txnType: String(r.txn_type ?? ''),
        referenceType: String(r.reference_type ?? ''),
        referenceNo: String(r.reference_no ?? ''),
        mlnNo: String(r.mln_no ?? ''),
        itemCode: String(r.item_code ?? ''),
        itemName: String(r.item_description ?? ''),
        category: String(r.inventory_category ?? ''),
        uom: String(r.uom ?? ''),
        inwardQty: n(r.inward_qty),
        outwardQty: n(r.outward_qty),
        balanceQty: n(r.balance_qty),
        location: String(r.location ?? ''),
        batchNo: String(r.batch_no ?? ''),
        supplier: String(r.supplier ?? ''),
        remarks: String(r.remarks ?? ''),
        enteredAt: String(r.entered_at ?? ''),
      });
    }
    if (page.length < PAGE) break;
    after = Number(page[page.length - 1]!.id);
    await yieldLoop();
  }
  return out;
}

export async function loadReconciliation(): Promise<ReconRecord[]> {
  const rows = await query<Record<string, string | null>>(
    `WITH l AS (SELECT item_id, SUM(inward_qty - outward_qty) AS bal FROM stock_ledger GROUP BY item_id),
          o AS (${ISSUED_BY_MLN}),
          m AS (SELECT m.item_id, SUM(GREATEST(m.qty - COALESCE(o.issued, 0), 0)) AS avail
                  FROM grn_line_mlns m
                  JOIN grn_headers gh ON gh.id = m.grn_id AND gh.status = 'POSTED'
                  LEFT JOIN o ON o.mln_no = m.mln_no
                 GROUP BY m.item_id),
          c AS (SELECT item_id, SUM(live_stock_qty) AS stock, string_agg(DISTINCT category, ', ' ORDER BY category) AS cats
                  FROM inventory_items WHERE deleted_at IS NULL AND item_id IS NOT NULL GROUP BY item_id)
     SELECT i.id::text AS id, i.item_code, i.item_description, i.inventory_category, COALESCE(u.code, '') AS uom,
            c.stock::text AS sheet_stock, COALESCE(c.cats, '') AS cats, i.live_stock_qty::text AS erp_stock,
            COALESCE(l.bal, 0)::text AS ledger, COALESCE(m.avail, 0)::text AS mln
       FROM items i
       LEFT JOIN l ON l.item_id = i.id
       LEFT JOIN m ON m.item_id = i.id
       LEFT JOIN c ON c.item_id = i.id
       LEFT JOIN lookups u ON u.id = i.uom_id
      WHERE i.deleted_at IS NULL
        AND (i.live_stock_qty <> 0 OR l.item_id IS NOT NULL OR m.item_id IS NOT NULL OR c.item_id IS NOT NULL)
      ORDER BY i.item_code, i.id`,
  );
  const items: ReconRecord[] = rows.map((r) => {
    const erp = n(r.erp_stock);
    const ledger = n(r.ledger);
    const mln = n(r.mln);
    const sheet = r.sheet_stock === null ? null : n(r.sheet_stock);
    const flags: string[] = [];
    if (Math.abs(ledger - erp) >= 0.001) flags.push('Ledger does not explain the ERP stock');
    if (sheet !== null && Math.abs(sheet - erp) >= 0.001) flags.push('Inventory sheet stock differs');
    if (Math.abs(mln - erp) >= 0.001) flags.push(mln > erp ? 'MLN balance above stock (issues/sync without MLN)' : 'Stock not held on MLNs');
    return {
      key: `IT-${r.id}`,
      itemCode: String(r.item_code ?? ''),
      itemName: String(r.item_description ?? ''),
      category: String(r.inventory_category ?? ''),
      uom: String(r.uom ?? ''),
      sheetStock: sheet,
      sheetCategories: String(r.cats ?? ''),
      erpStock: erp,
      ledgerBalance: ledger,
      mlnAvailable: mln,
      status: flags.length ? flags.join('; ') : 'Matched',
    };
  });
  return [...items, ...(await loadSheetAnomalies())];
}

/**
 * What the five workbooks hold that their own formulas do not count, flagged on the
 * reconciliation tab rather than hidden: an item code listed on more than one row of a
 * stock tab (inventory_items.sheet_row_count), every open quarantine row of the inventory sync
 * (a movement whose code has no live-stock row, a month the stock tab does not count, an
 * unreadable quantity …), and every item whose live stock is not opening + Σ inward −
 * Σ outward + Σ adjustments of the rows the ERP holds (a typed month cell on the stock tab).
 */
export async function loadSheetAnomalies(): Promise<ReconRecord[]> {
  const q = await query<Record<string, string | null>>(
    `SELECT id::text AS id, category, COALESCE(source_tab, '') AS source_tab, source_row_index::text AS row_no,
            COALESCE(reason_code, '') AS reason_code, COALESCE(quarantine_reason, '') AS reason
       FROM inventory_quarantine WHERE resolved_at IS NULL ORDER BY category, source_tab, source_row_index, id`,
  );
  const rule = await query<Record<string, string | null>>(
    `WITH t AS (
       SELECT t.category, upper(t.item_code) AS code,
              SUM(CASE WHEN t.origin = 'ERP' AND t.direction = 'ADJUST' THEN COALESCE((
                    SELECT SUM(sl.inward_qty - sl.outward_qty) FROM stock_ledger sl
                     WHERE sl.reference_type = 'INVENTORY' AND sl.reference_no = t.txn_no AND sl.txn_type <> 'INVENTORY_REVERSAL'), 0)
                       WHEN t.direction = 'OUT' THEN -t.quantity ELSE t.quantity END) AS net
         FROM inventory_transactions t WHERE t.status = 'POSTED' GROUP BY 1, 2)
     SELECT ii.id::text AS id, ii.category, ii.item_code, ii.item_description, COALESCE(ii.primary_uom, '') AS uom,
            ii.live_stock_qty::text AS live, (ii.opening_stock_qty + COALESCE(t.net, 0))::text AS computed
       FROM inventory_items ii
       LEFT JOIN t ON t.category = ii.category AND t.code = upper(ii.item_code)
      WHERE ii.deleted_at IS NULL AND abs(ii.live_stock_qty - (ii.opening_stock_qty + COALESCE(t.net, 0))) >= 0.001
      ORDER BY ii.category, ii.item_code`,
  );
  const dup = await query<Record<string, string | null>>(
    `SELECT id::text AS id, category, item_code, item_description, COALESCE(primary_uom, '') AS uom, live_stock_qty::text AS live,
            sheet_row_count::text AS rows, COALESCE(source_tab, '') AS source_tab, source_row_index::text AS row_no
       FROM inventory_items WHERE deleted_at IS NULL AND sheet_row_count > 1 ORDER BY category, item_code`,
  );
  const out: ReconRecord[] = [];
  for (const r of dup) {
    const live = n(r.live);
    out.push({
      key: `DUP-${r.id}`, itemCode: String(r.item_code ?? ''), itemName: String(r.item_description ?? ''),
      category: String(r.category ?? ''), uom: String(r.uom ?? ''), sheetStock: live, sheetCategories: String(r.category ?? ''),
      erpStock: live, ledgerBalance: 0, mlnAvailable: 0, anomaly: true,
      status: `Workbook anomaly: this item code is on ${r.rows} rows of '${r.source_tab}'; the stock tab here holds it once (the workbook's row ${r.row_no ?? '?'}).`,
    });
  }
  for (const r of rule) {
    const live = n(r.live);
    const computed = Math.round(n(r.computed) * 10000) / 10000;
    out.push({
      key: `RULE-${r.id}`, itemCode: String(r.item_code ?? ''), itemName: String(r.item_description ?? ''),
      category: String(r.category ?? ''), uom: String(r.uom ?? ''), sheetStock: live, sheetCategories: String(r.category ?? ''),
      erpStock: live, ledgerBalance: 0, mlnAvailable: 0, anomaly: true,
      status: `Workbook anomaly: the ${r.category} live stock (${live}) is not opening + inward − outward + adjustments of its register rows (${computed}); a stock-tab month cell does not equal its registers.`,
    });
  }
  for (const r of q) {
    out.push({
      key: `Q-${r.id}`, itemCode: '', itemName: `${r.source_tab} row ${r.row_no ?? '?'}`, category: String(r.category ?? ''), uom: '',
      sheetStock: null, sheetCategories: String(r.category ?? ''), erpStock: 0, ledgerBalance: 0, mlnAvailable: 0, anomaly: true,
      status: `Workbook row not counted (${r.reason_code}): ${r.reason}`,
    });
  }
  return out;
}

/* ── Fingerprints: has anything a tab shows changed since it was written? ───── */

export async function fingerprints(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const tx = await query<Record<string, string | null>>(
    `SELECT category, COUNT(*)::text AS n, COALESCE(MAX(id), 0)::text AS max_id, COALESCE(SUM(quantity), 0)::text AS q,
            COALESCE(MAX(reversed_at)::text, '') AS rev, COALESCE(SUM(source_row_index), 0)::text AS rows,
            COALESCE(MAX(source_seen_at)::text, '') AS seen
       FROM inventory_transactions GROUP BY category`,
  );
  // live = the Live Stock tab's figure (sheet + ERP movements not on it): an ERP issue changes the tab.
  const it = await query<Record<string, string | null>>(
    `SELECT category, COUNT(*)::text AS n, COALESCE(SUM(live_stock_qty), 0)::text AS live,
            COALESCE(SUM(opening_stock_qty), 0)::text AS opening, COALESCE(MAX(updated_at)::text, '') AS upd,
            COALESCE(SUM(COALESCE(item_id, 0)), 0)::text AS links
       FROM ${await liveInventoryItemsSql()} ii WHERE deleted_at IS NULL GROUP BY category`,
  );
  const [led] = await query<Record<string, string | null>>(
    `SELECT COUNT(*)::text AS n, COALESCE(MAX(id), 0)::text AS max_id FROM stock_ledger`,
  );
  const [mln] = await query<Record<string, string | null>>(
    `SELECT (SELECT COUNT(*) FROM grn_line_mlns)::text AS n, (SELECT COALESCE(SUM(qty), 0) FROM grn_line_mlns)::text AS q,
            (SELECT COALESCE(MAX(updated_at)::text, '') FROM grn_headers) AS grn_upd,
            (SELECT COALESCE(MAX(updated_at)::text, '') FROM grn_lines) AS line_upd`,
  );
  const [items] = await query<Record<string, string | null>>(
    `SELECT COUNT(*)::text AS n, COALESCE(SUM(live_stock_qty), 0)::text AS live, COALESCE(MAX(updated_at)::text, '') AS upd
       FROM items WHERE deleted_at IS NULL`,
  );
  const txBy = new Map(tx.map((r) => [r.category, JSON.stringify(r)]));
  const itBy = new Map(it.map((r) => [r.category, JSON.stringify(r)]));
  for (const c of ['RM', 'FG', 'TRADING', 'WIP', 'GENERAL']) out.set(`CAT.${c}`, `${txBy.get(c) ?? ''}|${itBy.get(c) ?? ''}`);
  out.set('ERP.LEDGER', JSON.stringify(led));
  out.set('ERP.MLN', `${JSON.stringify(mln)}|${JSON.stringify(led)}`);
  out.set('ERP.RECON', `${JSON.stringify(items)}|${JSON.stringify(led)}|${JSON.stringify(mln)}|${[...itBy.values()].join('|')}`);
  return out;
}
