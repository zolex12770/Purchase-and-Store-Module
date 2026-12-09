/**
 * Store & Inventory registers (12): stock, ledger, lots, requisitions and issues.
 */
import { REQUISITION_STATUSES, statusLabel } from '../../domain/status.js';
import { INVENTORY_CATEGORIES } from '../../domain/inventory.js';
import { blank, IST_TODAY, STOCK_ROWS } from './sql.js';
import type { OptionFilter, ReportDef, ReportFacts } from './types.js';

const INVENTORY = { view: ['inventory.view', 'auto_indent.view'], exportRights: ['inventory.export'] };
const REQUISITION = { view: ['requisition.view'], exportRights: ['requisition.export'] };

const categoryFilter = (column = 'category'): OptionFilter => ({
  param: 'type',
  label: 'Category',
  options: INVENTORY_CATEGORIES.map((c) => ({ value: c, label: c === 'GENERAL' ? 'General' : c === 'TRADING' ? 'Trading' : c, where: `r.${column} = '${c}'` })),
});

const n = (v: number | null | undefined): string => Number(v ?? 0).toLocaleString('en-IN');

/** Ledger transaction types (stock_ledger chk_stock_ledger_type, migration 028). */
const LEDGER_TYPES: Record<string, string> = {
  GRN_INWARD: 'GRN inward',
  GRN_REVERSAL: 'GRN reversal',
  REQUISITION_ISSUE: 'Requisition issue',
  REQUISITION_REVERSAL: 'Requisition issue reversal',
  DIRECT_ISSUE: 'Direct issue',
  DIRECT_ISSUE_REVERSAL: 'Direct issue reversal',
  STOCK_ADJUSTMENT: 'Stock adjustment',
  STOCK_ADJUSTMENT_REVERSAL: 'Stock adjustment reversal',
  INVENTORY_IN: 'Inventory inward',
  INVENTORY_OUT: 'Inventory outward',
  INVENTORY_ADJUST: 'Inventory adjustment',
  INVENTORY_REVERSAL: 'Inventory reversal',
  SHEET_SYNC: 'Inventory sheet sync (correction)',
  STOCK_ALIGNMENT: 'Stock alignment',
};

/** Issued quantity per MLN: the ledger's outward rows that name the MLN (domain/stock.ts getEligibleMlnsForItem). */
const MLN_ISSUED = `(
        SELECT mln_no, SUM(outward_qty - inward_qty) AS issued_qty
          FROM stock_ledger
         WHERE mln_no IS NOT NULL AND mln_no <> '' AND txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL')
         GROUP BY mln_no
      )`;

const groupedStock = (keyColumn: 'department_id' | 'cost_centre_id', label: string) => `
      SELECT COALESCE(g.id::text, 'none') AS id, COALESCE(g.name, 'Not assigned') AS ${label},
             count(*)::int AS item_count,
             count(*) FILTER (WHERE x.live_stock_qty > 0)::int AS items_in_stock,
             count(*) FILTER (WHERE x.live_stock_qty <= 0)::int AS items_without_stock,
             count(*) FILTER (WHERE x.live_stock_qty > 0 AND x.valuation_rate IS NULL)::int AS unvalued_items,
             COALESCE(sum(x.stock_value), 0)::numeric(18,2) AS stock_value,
             round(100 * COALESCE(sum(x.stock_value), 0) / NULLIF(sum(sum(x.stock_value)) OVER (), 0), 2) AS value_share_pct
        FROM (${STOCK_ROWS}) x
        LEFT JOIN lookups g ON g.id = x.${keyColumn}
       GROUP BY g.id, g.name`;

const unassignedNote = (what: string) => (facts: ReportFacts): string[] => {
  const none = Number(facts.unassigned ?? 0);
  const all = Number(facts.items ?? 0);
  if (!none) return [];
  return [none === all
    ? `No active item in the Item Master has a ${what} (0 of ${n(all)}), so every item is under "Not assigned". Set the ${what} in Masters → Items to split this register.`
    : `${n(none)} of ${n(all)} active items have no ${what} in the Item Master and are under "Not assigned".`];
};

const REQUISITION_LINES = `
  SELECT v.requisition_line_id AS id, v.requisition_no, v.requisition_date,
         COALESCE(d.name, ${blank('h.department_name')}) AS department,
         COALESCE(ru.employee_name, ${blank('h.employee_name')}) AS requested_by,
         COALESCE(ru.employee_id, ${blank('h.employee_code')}) AS employee_code,
         ${blank('h.hod_name')} AS hod, cc.name AS cost_centre,
         v.line_no, v.item_code, v.item_description,
         v.requested_qty, v.approved_qty, v.issued_qty, v.pending_qty, u.code AS uom,
         (${IST_TODAY} - v.requisition_date) AS age_days,
         h.status, v.line_status
    FROM v_requisition_line_balance v
    JOIN requisition_headers h ON h.id = v.requisition_id
    LEFT JOIN lookups d ON d.id = h.department_id
    LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
    LEFT JOIN users ru ON ru.id = h.requester_user_id
    LEFT JOIN lookups u ON u.id = v.uom_id`;

/** The MLNs an issue line drew on (mln_allocations: [{ mlnNo, qty, ... }]). */
const allocations = (column: string) =>
  `jsonb_array_elements(CASE WHEN jsonb_typeof(${column}) = 'array' THEN ${column} ELSE '[]'::jsonb END)`;

const REQ_ISSUE_RIGHTS = ['requisition.view', 'requisition.issue', 'inventory.view'];
const DIRECT_ISSUE_RIGHTS = ['direct_issue.view', 'inventory.view'];
const holds = (perms: ReadonlySet<string>, rights: string[]) => rights.some((r) => perms.has(r));

export const STORE_REGISTERS: ReportDef[] = [
  {
    key: 'stock-summary',
    group: 'store',
    title: 'Live Stock Summary',
    description: 'Every active item with its live stock, the quantity open requisitions hold, what is available, its stock levels, rate, value and stock status, as of now.',
    source: 'Item Master (items, active) with open requisitions and the inventory sheets\' rates: the same figures as Inventory › Stock.',
    ...INVENTORY,
    search: ['item_code', 'item_description', 'main_group', 'category'],
    searchHint: 'Item code or description, main group, category',
    filters: [
      {
        param: 'status',
        label: 'Stock status',
        options: [
          { value: 'CRITICAL', label: 'Critical', where: "r.stock_status = 'CRITICAL'" },
          { value: 'BELOW_REORDER', label: 'Below reorder level', where: "r.stock_status = 'BELOW_REORDER'" },
          { value: 'EXCESS', label: 'Excess', where: "r.stock_status = 'EXCESS'" },
          { value: 'NORMAL', label: 'Normal', where: "r.stock_status = 'NORMAL'" },
        ],
      },
      categoryFilter(),
    ],
    columns: [
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
      { key: 'main_group', label: 'Main Group', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'live_stock_qty', label: 'Live Stock', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'allocated_qty', label: 'Held by Requisitions', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'available_qty', label: 'Available', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'min_stock', label: 'Min Stock', type: 'qty' },
      { key: 'reorder_level', label: 'Reorder Level', type: 'qty' },
      { key: 'max_stock', label: 'Max Stock', type: 'qty' },
      { key: 'valuation_rate', label: 'Rate', type: 'rate' },
      { key: 'rate_basis', label: 'Rate Basis', type: 'text' },
      { key: 'stock_value', label: 'Stock Value', type: 'money', total: true },
      { key: 'stock_status', label: 'Stock Status', type: 'status' },
    ],
    orderBy: 'r.item_code ASC, r.id ASC',
    facts: { unvalued: 'count(*) FILTER (WHERE r.live_stock_qty > 0 AND r.valuation_rate IS NULL)' },
    factNotes: (f) => (f.unvalued
      ? [`${n(f.unvalued)} items with stock have no rate (no standard rate in the Item Master and none on the inventory sheet): their value shows as — and is not in the total.`]
      : []),
    base: () => STOCK_ROWS,
  },
  {
    key: 'stock-ledger',
    group: 'store',
    title: 'Stock Movement Ledger',
    description: 'Every movement the ERP posted to an item\'s stock, newest first: GRN inward, issues, reversals, adjustments and inventory-sheet corrections, with the balance after each.',
    source: 'stock_ledger (the ERP stock ledger behind Inventory › Ledger).',
    ...INVENTORY,
    date: { label: 'Movement date', column: 'txn_date' },
    search: ['item_code', 'item_description', 'reference_no', 'mln_no', 'supplier_name', 'remarks', 'category', 'location', 'entered_by'],
    searchHint: 'Item code or description, reference no, MLN, supplier, remarks, category, location, entered by',
    filters: [{
      param: 'type',
      label: 'Movement',
      options: Object.entries(LEDGER_TYPES).map(([v, label]) => ({ value: v, label, where: `r.txn_type = '${v}'` })),
    }],
    columns: [
      { key: 'txn_date', label: 'Date', type: 'date' },
      { key: 'txn_type', label: 'Movement', type: 'status' },
      { key: 'reference_no', label: 'Reference', type: 'code' },
      { key: 'mln_no', label: 'MLN', type: 'code' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
      { key: 'inward_qty', label: 'Inward', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'outward_qty', label: 'Outward', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'balance_qty', label: 'Balance After', type: 'qty' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'location', label: 'Location', type: 'text' },
      { key: 'entered_by', label: 'Entered By', type: 'text' },
      { key: 'created_at', label: 'Posted At', type: 'datetime' },
      { key: 'remarks', label: 'Remarks', type: 'text' },
    ],
    orderBy: 'r.txn_date DESC, r.id DESC',
    facts: { sheet_sync: "count(*) FILTER (WHERE r.txn_type = 'SHEET_SYNC')" },
    factNotes: (f, total) => (f.sheet_sync
      ? [`${n(f.sheet_sync)} of these ${n(total)} movements are inventory-sheet corrections (SHEET_SYNC): the inventory sync posts the difference that brings the ERP stock to the store's sheet, dated the day it ran, not the day the store issued the material.`]
      : []),
    base: () => `
      SELECT sl.id, sl.txn_date, sl.txn_type, sl.reference_type, ${blank('sl.reference_no')} AS reference_no, ${blank('sl.mln_no')} AS mln_no,
             i.item_code, i.item_description, i.inventory_category AS category,
             sl.inward_qty, sl.outward_qty, sl.balance_qty, COALESCE(u.code, iu.code) AS uom,
             s.supplier_name, ${blank('sl.location')} AS location, ${blank('sl.batch_no')} AS batch_no,
             usr.employee_name AS entered_by, sl.created_at, ${blank('sl.remarks')} AS remarks
        FROM stock_ledger sl
        JOIN items i ON i.id = sl.item_id
        LEFT JOIN lookups u ON u.id = sl.uom_id
        LEFT JOIN lookups iu ON iu.id = i.uom_id
        LEFT JOIN suppliers s ON s.id = sl.supplier_id
        LEFT JOIN users usr ON usr.id = sl.created_by`,
  },
  {
    key: 'mln-stock',
    group: 'store',
    title: 'MLN-wise Lot Traceability',
    description: 'Every Material Lot Number (MLN) of a posted GRN: its GRN, supplier, batch and location, the quantity received, issued against it, and its balance.',
    source: 'grn_line_mlns of posted GRNs, with the issues recorded against each MLN in stock_ledger.',
    view: ['inventory.view', 'requisition.issue', 'direct_issue.view'],
    exportRights: ['inventory.export'],
    date: { label: 'GRN date', column: 'inward_date' },
    search: ['mln_no', 'grn_no', 'supplier_name', 'item_code', 'item_description', 'batch_no', 'location'],
    searchHint: 'MLN, GRN no, supplier, item, batch, location',
    filters: [{
      param: 'status',
      label: 'Lot balance',
      options: [
        { value: 'IN_STOCK', label: 'Balance left', where: 'r.balance_qty > 0' },
        { value: 'ISSUED', label: 'Fully issued', where: 'r.balance_qty <= 0' },
      ],
    }],
    columns: [
      { key: 'mln_no', label: 'MLN', type: 'code' },
      { key: 'inward_date', label: 'GRN Date', type: 'date' },
      { key: 'grn_no', label: 'GRN No', type: 'code' },
      { key: 'supplier_name', label: 'Supplier', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'batch_no', label: 'Batch', type: 'code' },
      { key: 'location', label: 'Location', type: 'text' },
      { key: 'mln_qty', label: 'Lot Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'issued_qty', label: 'Issued', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'balance_qty', label: 'Balance', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'age_days', label: 'Age (days)', type: 'days' },
      { key: 'qc_status', label: 'GRN QC', type: 'status' },
    ],
    orderBy: 'r.inward_date DESC, r.mln_no DESC, r.id DESC',
    notes: ['Balance = the lot quantity less the issues recorded against this MLN. Corrections from the inventory sheets (SHEET_SYNC) are not lot-specific and are not deducted, so lot balances can add up to more than an item\'s live stock.'],
    base: () => `
      SELECT m.id, m.mln_no, g.grn_date AS inward_date, g.grn_no, s.supplier_name, i.item_code, i.item_description,
             COALESCE(${blank('m.batch_no')}, ${blank('gl.batch_no')}) AS batch_no,
             COALESCE(${blank('m.location')}, ${blank('gl.receipt_location')}) AS location,
             m.qty AS mln_qty, COALESCE(o.issued_qty, 0) AS issued_qty, (m.qty - COALESCE(o.issued_qty, 0)) AS balance_qty,
             u.code AS uom, (${IST_TODAY} - g.grn_date) AS age_days, COALESCE(g.qc_status, 'NOT_APPLICABLE') AS qc_status
        FROM grn_line_mlns m
        JOIN grn_headers g ON g.id = m.grn_id AND g.status = 'POSTED'
        -- the lot of a line removed from its GRN (migration 147) holds nothing and is not a receipt
        JOIN grn_lines gl ON gl.id = m.grn_line_id AND gl.voided_at IS NULL
        JOIN items i ON i.id = m.item_id
        LEFT JOIN suppliers s ON s.id = g.supplier_id
        LEFT JOIN lookups u ON u.id = COALESCE(m.uom_id, gl.uom_id)
        LEFT JOIN ${MLN_ISSUED} o ON o.mln_no = m.mln_no`,
  },
  {
    key: 'department-stock',
    group: 'store',
    title: 'Department-wise Stock',
    description: 'Active items and their stock value grouped by the department set on the item in the Item Master, as of now.',
    source: 'Item Master (items.department_id) with the Live Stock Summary\'s quantities and rates.',
    ...INVENTORY,
    search: ['department'],
    searchHint: 'Department',
    columns: [
      { key: 'department', label: 'Department', type: 'text' },
      { key: 'item_count', label: 'Items', type: 'int', total: true },
      { key: 'items_in_stock', label: 'Items in Stock', type: 'int', total: true },
      { key: 'items_without_stock', label: 'Items at Zero', type: 'int', total: true },
      { key: 'unvalued_items', label: 'In Stock without Rate', type: 'int', total: true },
      { key: 'stock_value', label: 'Stock Value', type: 'money', total: true },
      { key: 'value_share_pct', label: 'Share of Value', type: 'pct' },
    ],
    orderBy: 'r.stock_value DESC NULLS LAST, r.department ASC',
    globalFacts: 'SELECT count(*)::int AS items, count(*) FILTER (WHERE department_id IS NULL)::int AS unassigned FROM items WHERE deleted_at IS NULL AND is_active = TRUE',
    factNotes: unassignedNote('department'),
    base: () => groupedStock('department_id', 'department'),
  },
  {
    key: 'cost-centre-stock',
    group: 'store',
    title: 'Cost Centre-wise Stock',
    description: 'Active items and their stock value grouped by the cost centre set on the item in the Item Master, as of now.',
    source: 'Item Master (items.cost_centre_id) with the Live Stock Summary\'s quantities and rates.',
    ...INVENTORY,
    search: ['cost_centre'],
    searchHint: 'Cost centre',
    columns: [
      { key: 'cost_centre', label: 'Cost Centre', type: 'text' },
      { key: 'item_count', label: 'Items', type: 'int', total: true },
      { key: 'items_in_stock', label: 'Items in Stock', type: 'int', total: true },
      { key: 'items_without_stock', label: 'Items at Zero', type: 'int', total: true },
      { key: 'unvalued_items', label: 'In Stock without Rate', type: 'int', total: true },
      { key: 'stock_value', label: 'Stock Value', type: 'money', total: true },
      { key: 'value_share_pct', label: 'Share of Value', type: 'pct' },
    ],
    orderBy: 'r.stock_value DESC NULLS LAST, r.cost_centre ASC',
    globalFacts: 'SELECT count(*)::int AS items, count(*) FILTER (WHERE cost_centre_id IS NULL)::int AS unassigned FROM items WHERE deleted_at IS NULL AND is_active = TRUE',
    factNotes: unassignedNote('cost centre'),
    base: () => groupedStock('cost_centre_id', 'cost_centre'),
  },
  {
    key: 'stock-movement',
    group: 'store',
    title: 'Stock Velocity & Movement',
    description: 'Per item, the inward and outward movements of the period (this month to date unless dates are chosen) and how often it moves: fast (outward about weekly or more often: 4+ outward movements per 30 days), slow, or not moving.',
    source: 'inventory_transactions (the store\'s dated movements read from the five inventory sheets, reversed rows left out) with the inventory item list.',
    view: ['inventory.view'],
    exportRights: ['inventory.export'],
    date: { label: 'Movement date', inBase: true, defaultMonthToDate: true },
    search: ['item_code', 'item_description', 'category'],
    searchHint: 'Item code or description, category',
    filters: [
      {
        param: 'status',
        label: 'Movement',
        options: [
          { value: 'FAST_MOVING', label: 'Fast moving', where: "r.movement_class = 'FAST_MOVING'" },
          { value: 'SLOW_MOVING', label: 'Slow moving', where: "r.movement_class = 'SLOW_MOVING'" },
          { value: 'NON_MOVING', label: 'Not moving', where: "r.movement_class = 'NON_MOVING'" },
        ],
      },
      categoryFilter(),
    ],
    columns: [
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'inward_qty', label: 'Inward (period)', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'outward_qty', label: 'Outward (period)', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'inward_movements', label: 'Inward Movements', type: 'int', total: true },
      { key: 'outward_movements', label: 'Outward Movements', type: 'int', total: true },
      { key: 'current_stock', label: 'Current Stock (sheet)', type: 'qty' },
      { key: 'last_movement_date', label: 'Last Movement', type: 'date' },
      { key: 'movement_class', label: 'Movement', type: 'status' },
    ],
    orderBy: 'r.outward_movements DESC, r.outward_qty DESC NULLS LAST, r.item_code ASC, r.id ASC',
    notes: ['Movements are the store\'s own entries in the inventory sheets (store issue, dispatch, RM outward, GRN and production inward). Items listed: those with stock on the sheet or a movement in the period.'],
    base: (ctx) => {
      const to = ctx.p(ctx.to);
      const days = ctx.p(Math.max(1, ctx.periodDays ?? 1));
      return `
      WITH t AS (
        SELECT x.category, x.item_code,
               sum(x.quantity) FILTER (WHERE x.direction = 'IN') AS inward_qty,
               sum(x.quantity) FILTER (WHERE x.direction = 'OUT') AS outward_qty,
               count(*) FILTER (WHERE x.direction = 'IN')::int AS inward_movements,
               count(*) FILTER (WHERE x.direction = 'OUT')::int AS outward_movements
          FROM inventory_transactions x
         WHERE x.reversed_at IS NULL AND ${ctx.range('x.txn_date')}
         GROUP BY x.category, x.item_code
      ), last_mv AS (
        SELECT x.category, x.item_code, max(x.txn_date) AS last_movement_date
          FROM inventory_transactions x
         WHERE x.reversed_at IS NULL AND x.txn_date <= ${to}::date
         GROUP BY x.category, x.item_code
      ), ii AS (
        SELECT * FROM inventory_items WHERE deleted_at IS NULL
      )
      SELECT COALESCE(ii.category, t.category) || ':' || COALESCE(ii.item_code, t.item_code) AS id,
             COALESCE(ii.category, t.category) AS category, COALESCE(ii.item_code, t.item_code) AS item_code,
             COALESCE(ii.item_description, 'Not in the inventory item list') AS item_description,
             ii.primary_uom AS uom, ii.live_stock_qty AS current_stock,
             COALESCE(t.inward_qty, 0) AS inward_qty, COALESCE(t.outward_qty, 0) AS outward_qty,
             COALESCE(t.inward_movements, 0) AS inward_movements, COALESCE(t.outward_movements, 0) AS outward_movements,
             lm.last_movement_date,
             CASE WHEN COALESCE(t.outward_movements, 0) = 0 THEN 'NON_MOVING'
                  WHEN t.outward_movements * 30.0 / ${days}::numeric >= 4 THEN 'FAST_MOVING'
                  ELSE 'SLOW_MOVING' END AS movement_class
        FROM ii
        FULL OUTER JOIN t ON t.category = ii.category AND t.item_code = ii.item_code
        LEFT JOIN last_mv lm ON lm.category = COALESCE(ii.category, t.category) AND lm.item_code = COALESCE(ii.item_code, t.item_code)
       WHERE COALESCE(ii.live_stock_qty, 0) <> 0 OR t.item_code IS NOT NULL`;
    },
  },
  {
    key: 'stock-ageing',
    group: 'store',
    title: 'Stock Ageing Analysis',
    description: 'The stock on hand of each item split by age (0-30, 31-60, 61-90, over 90 days) from the GRN receipts it came in on, first in first out, as of today.',
    source: 'Item Master live stock with the GRN inward rows of stock_ledger (posted GRNs).',
    view: ['inventory.view'],
    exportRights: ['inventory.export'],
    search: ['item_code', 'item_description', 'category'],
    searchHint: 'Item code or description, category',
    filters: [
      {
        param: 'status',
        label: 'Age',
        options: [
          { value: 'OVER_90', label: 'Has stock over 90 days old', where: 'r.age_90_plus > 0' },
          { value: 'NO_RECEIPT', label: 'Has stock with no receipt record', where: 'r.no_receipt_record > 0' },
        ],
      },
      categoryFilter(),
    ],
    columns: [
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'stock_qty', label: 'Stock', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'age_0_30', label: '0-30 Days', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'age_31_60', label: '31-60 Days', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'age_61_90', label: '61-90 Days', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'age_90_plus', label: 'Over 90 Days', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'no_receipt_record', label: 'No Receipt Record', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'oldest_lot_date', label: 'Oldest Lot', type: 'date' },
      { key: 'stock_value', label: 'Stock Value', type: 'money', total: true },
    ],
    orderBy: 'r.stock_value DESC NULLS LAST, r.item_code ASC, r.id ASC',
    notes: ['First in first out: the stock on hand is taken to be from the most recent GRN receipts. Stock beyond what the ERP\'s GRNs account for (opening stock and inventory-sheet corrections) is under "No Receipt Record".'],
    base: () => `
      WITH st AS (
        SELECT x.id AS item_id, x.item_code, x.item_description, x.category, x.uom, x.live_stock_qty AS stock_qty, x.stock_value
          FROM (${STOCK_ROWS}) x
         WHERE x.live_stock_qty > 0
      ), lots AS (
        SELECT sl.item_id, sl.txn_date, sl.inward_qty,
               sum(sl.inward_qty) OVER (PARTITION BY sl.item_id ORDER BY sl.txn_date DESC, sl.id DESC) AS cum_newest
          FROM stock_ledger sl
          JOIN st ON st.item_id = sl.item_id
          JOIN grn_headers g ON g.id = sl.reference_id AND g.status = 'POSTED'
         WHERE sl.txn_type = 'GRN_INWARD' AND sl.reference_type = 'GRN' AND sl.inward_qty > 0
      ), alloc AS (
        SELECT l.item_id, l.txn_date, (${IST_TODAY} - l.txn_date) AS age,
               LEAST(l.inward_qty, st.stock_qty - (l.cum_newest - l.inward_qty)) AS qty
          FROM lots l
          JOIN st ON st.item_id = l.item_id
         WHERE l.cum_newest - l.inward_qty < st.stock_qty
      )
      SELECT st.item_id AS id, st.item_code, st.item_description, st.category, st.uom, st.stock_qty,
             COALESCE(sum(a.qty) FILTER (WHERE a.age <= 30), 0) AS age_0_30,
             COALESCE(sum(a.qty) FILTER (WHERE a.age BETWEEN 31 AND 60), 0) AS age_31_60,
             COALESCE(sum(a.qty) FILTER (WHERE a.age BETWEEN 61 AND 90), 0) AS age_61_90,
             COALESCE(sum(a.qty) FILTER (WHERE a.age > 90), 0) AS age_90_plus,
             (st.stock_qty - COALESCE(sum(a.qty), 0)) AS no_receipt_record,
             min(a.txn_date) AS oldest_lot_date, st.stock_value
        FROM st
        LEFT JOIN alloc a ON a.item_id = st.item_id
       GROUP BY st.item_id, st.item_code, st.item_description, st.category, st.uom, st.stock_qty, st.stock_value`,
  },
  {
    key: 'requisition-register',
    group: 'store',
    title: 'Requisition Register',
    description: 'Every internal material requisition line across departments: requester, HOD, item, quantity requested, approved, issued and pending, and status.',
    source: 'requisition_headers and requisition_lines with issued quantities from posted issue slips (v_requisition_line_balance).',
    ...REQUISITION,
    date: { label: 'Requisition date', column: 'requisition_date' },
    search: ['requisition_no', 'requested_by', 'employee_code', 'department', 'hod', 'item_code', 'item_description'],
    searchHint: 'Requisition no, requester or employee code, department, HOD, item',
    filters: [{
      param: 'status',
      label: 'Status',
      options: REQUISITION_STATUSES.map((s) => ({ value: s, label: statusLabel(s), where: `r.status = '${s}'` })),
    }],
    columns: [
      { key: 'requisition_no', label: 'Requisition No', type: 'code' },
      { key: 'requisition_date', label: 'Date', type: 'date' },
      { key: 'department', label: 'Department', type: 'text' },
      { key: 'requested_by', label: 'Requested By', type: 'text' },
      { key: 'employee_code', label: 'Emp. Code', type: 'code' },
      { key: 'hod', label: 'HOD', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'requested_qty', label: 'Requested', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'approved_qty', label: 'Approved', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'issued_qty', label: 'Issued', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'pending_qty', label: 'Pending Issue', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'status', label: 'Status', type: 'status' },
      { key: 'line_status', label: 'Line Status', type: 'status' },
    ],
    orderBy: 'r.requisition_date DESC, r.requisition_no DESC, r.line_no ASC, r.id DESC',
    facts: { future: `count(*) FILTER (WHERE r.requisition_date > ${IST_TODAY})` },
    factNotes: (f) => (f.future
      ? [`${n(f.future)} of these lines are dated after today (as entered in the requisition sheet).`]
      : []),
    base: () => REQUISITION_LINES,
  },
  {
    key: 'requisition-pending',
    group: 'store',
    title: 'Requisition Pending Queue',
    description: 'Requisition lines waiting for their HOD\'s approval, or approved and still to be issued by the store (quantity left to issue).',
    source: 'v_requisition_line_balance: requisitions Pending Approval, or Approved / Partially issued with a balance.',
    ...REQUISITION,
    date: { label: 'Requisition date', column: 'requisition_date' },
    search: ['requisition_no', 'requested_by', 'employee_code', 'department', 'hod', 'item_code', 'item_description'],
    searchHint: 'Requisition no, requester, department, HOD, item',
    filters: [{
      param: 'status',
      label: 'Waiting for',
      options: [
        { value: 'AWAITING_HOD', label: 'HOD approval', where: "r.stage = 'AWAITING_HOD'" },
        { value: 'AWAITING_ISSUE', label: 'Store issue', where: "r.stage = 'AWAITING_ISSUE'" },
      ],
    }],
    columns: [
      { key: 'requisition_no', label: 'Requisition No', type: 'code' },
      { key: 'requisition_date', label: 'Date', type: 'date' },
      { key: 'age_days', label: 'Age (days)', type: 'days' },
      { key: 'department', label: 'Department', type: 'text' },
      { key: 'requested_by', label: 'Requested By', type: 'text' },
      { key: 'hod', label: 'HOD', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'requested_qty', label: 'Requested', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'approved_qty', label: 'Approved', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'issued_qty', label: 'Issued', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'to_issue_qty', label: 'To Issue', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'stage', label: 'Waiting For', type: 'status' },
    ],
    orderBy: 'r.requisition_date ASC, r.requisition_no ASC, r.line_no ASC, r.id ASC',
    facts: { awaiting_issue: "count(*) FILTER (WHERE r.stage = 'AWAITING_ISSUE' AND COALESCE(r.issued_qty, 0) = 0)" },
    globalFacts: 'SELECT (SELECT count(*) FROM requisition_issue_lines)::int AS erp_issue_lines',
    factNotes: (f) => (f.awaiting_issue
      ? [`${n(f.awaiting_issue)} of these lines are approved with nothing issued against them in the ERP, which holds ${n(f.erp_issue_lines)} requisition issue slip line(s) in all. Material issued only through the inventory sheets is not recorded against a requisition, so such lines stay in this queue.`]
      : []),
    emptyNote: 'No requisition is waiting for approval or issue.',
    base: () => `
      SELECT q.*, CASE WHEN q.status = 'PENDING_APPROVAL' THEN 'AWAITING_HOD' ELSE 'AWAITING_ISSUE' END AS stage,
             CASE WHEN q.status = 'PENDING_APPROVAL' THEN NULL ELSE q.pending_qty END AS to_issue_qty
        FROM (${REQUISITION_LINES}) q
       WHERE q.status = 'PENDING_APPROVAL' OR (q.status IN ('APPROVED', 'PARTIALLY_ISSUED') AND q.pending_qty > 0)`,
  },
  {
    key: 'material-issue',
    group: 'store',
    title: 'Material Issue Register',
    description: 'Every line the store issued: against an approved requisition (issue slip) or as a direct issue, with the MLN lots drawn on and whether it was later reversed.',
    source: 'requisition_issues / requisition_issue_lines and direct_issue_headers / direct_issue_lines.',
    view: [...new Set([...REQ_ISSUE_RIGHTS, ...DIRECT_ISSUE_RIGHTS])],
    exportRights: ['requisition.export', 'direct_issue.export', 'inventory.export'],
    date: { label: 'Issue date', column: 'issue_date' },
    search: ['issue_no', 'requisition_no', 'department', 'issued_to', 'item_code', 'item_description', 'mln_nos', 'issued_by'],
    searchHint: 'Issue slip no, requisition no, department, issued to, item, MLN',
    filters: [
      {
        param: 'status',
        label: 'Status',
        options: [
          { value: 'ACTIVE', label: 'Issued (not reversed)', where: "r.status IN ('POSTED', 'ISSUED')" },
          { value: 'REVERSED', label: 'Reversed / cancelled', where: "r.status IN ('REVERSED', 'CANCELLED')" },
        ],
      },
      {
        param: 'type',
        label: 'Issue type',
        options: [
          { value: 'REQUISITION_ISSUE', label: 'Against requisition', where: "r.issue_type = 'REQUISITION_ISSUE'" },
          { value: 'DIRECT_ISSUE', label: 'Direct issue', where: "r.issue_type = 'DIRECT_ISSUE'" },
        ],
      },
    ],
    columns: [
      { key: 'issue_no', label: 'Issue No', type: 'code' },
      { key: 'issue_date', label: 'Issue Date', type: 'date' },
      { key: 'issue_type', label: 'Type', type: 'status' },
      { key: 'requisition_no', label: 'Requisition No', type: 'code' },
      { key: 'department', label: 'Department', type: 'text' },
      { key: 'issued_to', label: 'Issued To', type: 'text' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'issue_qty', label: 'Issued Qty', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'mln_nos', label: 'MLNs', type: 'code' },
      { key: 'issued_by', label: 'Issued By', type: 'text' },
      { key: 'status', label: 'Status', type: 'status' },
    ],
    orderBy: 'r.issue_date DESC, r.issue_no DESC, r.id DESC',
    emptyNote: 'The store has not issued any material through the ERP yet.',
    base: (ctx) => {
      const parts: string[] = [];
      if (holds(ctx.perms, REQ_ISSUE_RIGHTS)) {
        parts.push(`
        SELECT 'R' || ril.id AS id, 'REQUISITION_ISSUE' AS issue_type, ri.issue_slip_no AS issue_no, ri.issue_date,
               rh.requisition_no, COALESCE(d.name, ${blank('rh.department_name')}) AS department,
               COALESCE(ru.employee_name, ${blank('rh.employee_name')}) AS issued_to,
               rl.item_code, rl.item_description, ril.issue_qty, u.code AS uom,
               (SELECT string_agg(a->>'mlnNo', ', ') FROM ${allocations('ril.mln_allocations')} a) AS mln_nos,
               su.employee_name AS issued_by, ri.status
          FROM requisition_issue_lines ril
          JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
          JOIN requisition_headers rh ON rh.id = ri.requisition_id
          JOIN requisition_lines rl ON rl.id = ril.requisition_line_id
          LEFT JOIN lookups d ON d.id = rh.department_id
          LEFT JOIN users ru ON ru.id = rh.requester_user_id
          LEFT JOIN users su ON su.id = COALESCE(ri.store_user_id, ri.created_by)
          LEFT JOIN lookups u ON u.id = COALESCE(ril.uom_id, rl.uom_id)`);
      }
      if (holds(ctx.perms, DIRECT_ISSUE_RIGHTS)) {
        parts.push(`
        SELECT 'D' || dl.id AS id, 'DIRECT_ISSUE' AS issue_type, dh.issue_no, dh.issue_date,
               NULL::text AS requisition_no, COALESCE(${blank('dh.department_name')}, d.name) AS department,
               COALESCE(${blank('dh.recipient_name')}, ru.employee_name) AS issued_to,
               dl.item_code, dl.item_description, dl.issue_qty, COALESCE(${blank('dl.uom_code')}, u.code) AS uom,
               (SELECT string_agg(a->>'mlnNo', ', ') FROM ${allocations('dl.mln_allocations')} a) AS mln_nos,
               cu.employee_name AS issued_by, dh.status
          FROM direct_issue_lines dl
          JOIN direct_issue_headers dh ON dh.id = dl.direct_issue_id
          LEFT JOIN lookups d ON d.id = dh.department_id
          LEFT JOIN users ru ON ru.id = dh.recipient_user_id
          LEFT JOIN users cu ON cu.id = dh.created_by
          LEFT JOIN lookups u ON u.id = dl.uom_id`);
      }
      return parts.join('\n UNION ALL \n');
    },
  },
  {
    key: 'fifo-consumption',
    group: 'store',
    title: 'FIFO Consumption Audit',
    description: 'Every MLN lot a store issue drew on, the lot\'s age at issue, and whether an older lot of the same item (same location, cleared by QC) still had stock at that moment.',
    source: 'The MLN allocations recorded on requisition and direct issue lines, checked against grn_line_mlns and the MLN balances in stock_ledger.',
    view: ['inventory.view', 'requisition.issue', 'direct_issue.view'],
    exportRights: ['inventory.export'],
    date: { label: 'Issue date', column: 'issue_date' },
    search: ['issue_no', 'item_code', 'item_description', 'mln_no', 'grn_no', 'older_lot_in_stock'],
    searchHint: 'Issue no, item, MLN, GRN no',
    filters: [
      {
        param: 'status',
        label: 'FIFO check',
        options: [
          { value: 'FIFO_FOLLOWED', label: 'Oldest lot used', where: "r.fifo_check = 'FIFO_FOLLOWED'" },
          { value: 'OLDER_LOT_AVAILABLE', label: 'An older lot had stock', where: "r.fifo_check = 'OLDER_LOT_AVAILABLE'" },
          { value: 'UNKNOWN_LOT', label: 'MLN not found', where: "r.fifo_check = 'UNKNOWN_LOT'" },
        ],
      },
      {
        param: 'type',
        label: 'Issue type',
        options: [
          { value: 'REQUISITION_ISSUE', label: 'Against requisition', where: "r.issue_type = 'REQUISITION_ISSUE'" },
          { value: 'DIRECT_ISSUE', label: 'Direct issue', where: "r.issue_type = 'DIRECT_ISSUE'" },
        ],
      },
    ],
    columns: [
      { key: 'issue_no', label: 'Issue No', type: 'code' },
      { key: 'issue_date', label: 'Issue Date', type: 'date' },
      { key: 'issue_type', label: 'Type', type: 'status' },
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'mln_no', label: 'MLN Used', type: 'code' },
      { key: 'grn_no', label: 'Lot GRN', type: 'code' },
      { key: 'lot_date', label: 'Lot Date', type: 'date' },
      { key: 'lot_age_days', label: 'Lot Age at Issue (days)', type: 'days' },
      { key: 'qty', label: 'Qty from Lot', type: 'qty', total: true, unitKey: 'uom' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'older_lot_in_stock', label: 'Older Lot then in Stock', type: 'code' },
      { key: 'fifo_check', label: 'FIFO Check', type: 'status' },
      { key: 'status', label: 'Issue Status', type: 'status' },
    ],
    orderBy: 'r.issue_date DESC, r.issue_no DESC, r.id ASC',
    emptyNote: 'No store issue has recorded MLN lot allocations yet: requisition and direct issues record them when lots are picked.',
    base: (ctx) => {
      const parts: string[] = [];
      if (holds(ctx.perms, ['inventory.view', 'requisition.issue'])) {
        parts.push(`
          SELECT 'R' || ril.id || '-' || e.ord AS id, 'REQUISITION_ISSUE' AS issue_type, ri.issue_slip_no AS issue_no,
                 ri.issue_date, ri.created_at AS issued_at, ri.status, ril.item_id,
                 e.a->>'mlnNo' AS mln_no, NULLIF(e.a->>'location', '') AS location, NULLIF(e.a->>'qty', '')::numeric AS qty
            FROM requisition_issue_lines ril
            JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
            CROSS JOIN LATERAL ${allocations('ril.mln_allocations')} WITH ORDINALITY AS e(a, ord)`);
      }
      if (holds(ctx.perms, ['inventory.view', 'direct_issue.view'])) {
        parts.push(`
          SELECT 'D' || dl.id || '-' || e.ord AS id, 'DIRECT_ISSUE' AS issue_type, dh.issue_no,
                 dh.issue_date, dh.created_at AS issued_at, dh.status, dl.item_id,
                 e.a->>'mlnNo' AS mln_no, NULLIF(e.a->>'location', '') AS location, NULLIF(e.a->>'qty', '')::numeric AS qty
            FROM direct_issue_lines dl
            JOIN direct_issue_headers dh ON dh.id = dl.direct_issue_id
            CROSS JOIN LATERAL ${allocations('dl.mln_allocations')} WITH ORDINALITY AS e(a, ord)`);
      }
      return `
      WITH a AS (${parts.join('\n UNION ALL \n')})
      SELECT a.id, a.issue_type, a.issue_no, a.issue_date, i.item_code, i.item_description, a.mln_no,
             g.grn_no, g.grn_date AS lot_date, (a.issue_date - g.grn_date) AS lot_age_days, a.qty, u.code AS uom,
             older.mln_no AS older_lot_in_stock,
             CASE WHEN m.id IS NULL THEN 'UNKNOWN_LOT' WHEN older.mln_no IS NULL THEN 'FIFO_FOLLOWED' ELSE 'OLDER_LOT_AVAILABLE' END AS fifo_check,
             a.status
        FROM a
        JOIN items i ON i.id = a.item_id
        LEFT JOIN grn_line_mlns m ON m.mln_no = a.mln_no
        LEFT JOIN grn_headers g ON g.id = m.grn_id
        LEFT JOIN lookups u ON u.id = COALESCE(m.uom_id, i.uom_id)
        LEFT JOIN LATERAL (
          SELECT m2.mln_no
            FROM grn_line_mlns m2
            JOIN grn_headers g2 ON g2.id = m2.grn_id AND g2.status = 'POSTED'
            -- the lot of a line removed from its GRN (migration 147) is never an older lot in stock
            JOIN grn_lines gl2 ON gl2.id = m2.grn_line_id AND gl2.voided_at IS NULL
           WHERE m.id IS NOT NULL AND m2.item_id = a.item_id AND m2.id <> m.id
             AND (COALESCE(g2.grn_date, m2.issued_at::date), m2.issued_at, m2.id) < (COALESCE(g.grn_date, m.issued_at::date), m.issued_at, m.id)
             AND COALESCE(g2.posted_at, g2.created_at) <= a.issued_at
             AND COALESCE(g2.qc_status, 'NOT_APPLICABLE') NOT IN ('PENDING_QC', 'QC_IN_PROGRESS', 'ON_HOLD', 'QC_FAILED')
             AND (a.location IS NULL OR lower(COALESCE(${blank('m2.location')}, ${blank('gl2.receipt_location')}, '')) = lower(a.location))
             AND m2.qty - COALESCE((
                   SELECT sum(sl.outward_qty - sl.inward_qty) FROM stock_ledger sl
                    WHERE sl.mln_no = m2.mln_no AND sl.mln_no IS NOT NULL AND sl.mln_no <> ''
                      AND sl.txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL') AND sl.created_at < a.issued_at
                 ), 0) > 0
           ORDER BY COALESCE(g2.grn_date, m2.issued_at::date), m2.issued_at, m2.id
           LIMIT 1
        ) older ON TRUE`;
    },
  },
  {
    key: 'exception-stock',
    group: 'store',
    title: 'Stock Exceptions & Low Stock',
    description: 'Active items with a negative or zero balance, or available stock below the minimum or at / below the reorder level, with the last receipt and what is on order.',
    source: 'Item Master stock (Live Stock Summary rules), the last GRN inward in stock_ledger and open purchase order lines.',
    ...INVENTORY,
    search: ['item_code', 'item_description', 'category', 'main_group'],
    searchHint: 'Item code or description, category, main group',
    filters: [
      {
        param: 'status',
        label: 'Exception',
        options: [
          { value: 'NEGATIVE_STOCK', label: 'Negative stock', where: "r.exception = 'NEGATIVE_STOCK'" },
          { value: 'ZERO_STOCK', label: 'Zero stock', where: "r.exception = 'ZERO_STOCK'" },
          { value: 'BELOW_MINIMUM', label: 'Below minimum', where: "r.exception = 'BELOW_MINIMUM'" },
          { value: 'AT_OR_BELOW_REORDER', label: 'At / below reorder level', where: "r.exception = 'AT_OR_BELOW_REORDER'" },
        ],
      },
      categoryFilter(),
    ],
    columns: [
      { key: 'item_code', label: 'Item Code', type: 'code' },
      { key: 'item_description', label: 'Item Description', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
      { key: 'uom', label: 'UOM', type: 'uom' },
      { key: 'live_stock_qty', label: 'Live Stock', type: 'qty' },
      { key: 'available_qty', label: 'Available', type: 'qty' },
      { key: 'min_stock', label: 'Min Stock', type: 'qty' },
      { key: 'reorder_level', label: 'Reorder Level', type: 'qty' },
      { key: 'on_order_qty', label: 'On Order (open POs)', type: 'qty' },
      { key: 'last_receipt_date', label: 'Last Receipt', type: 'date' },
      { key: 'exception', label: 'Exception', type: 'status' },
    ],
    orderBy: `CASE r.exception WHEN 'NEGATIVE_STOCK' THEN 1 WHEN 'BELOW_MINIMUM' THEN 2 WHEN 'AT_OR_BELOW_REORDER' THEN 3 ELSE 4 END, r.item_code ASC, r.id ASC`,
    globalFacts: `SELECT count(*)::int AS items,
                         count(*) FILTER (WHERE COALESCE(min_stock, 0) > 0 OR COALESCE(reorder_level, 0) > 0)::int AS with_levels
                    FROM items WHERE deleted_at IS NULL AND is_active = TRUE`,
    factNotes: (f) => (Number(f.with_levels ?? 0) === 0
      ? [`No active item has a minimum stock or reorder level in the Item Master (0 of ${n(f.items)}), so only zero and negative balances can be listed. Set the levels in Masters → Items to flag low stock.`]
      : []),
    base: () => `
      SELECT * FROM (
        SELECT x.*,
               CASE WHEN x.live_stock_qty < 0 THEN 'NEGATIVE_STOCK'
                    WHEN x.live_stock_qty = 0 THEN 'ZERO_STOCK'
                    WHEN x.min_stock IS NOT NULL AND x.available_qty < x.min_stock THEN 'BELOW_MINIMUM'
                    WHEN x.reorder_level IS NOT NULL AND x.available_qty <= x.reorder_level THEN 'AT_OR_BELOW_REORDER'
               END AS exception,
               lr.last_receipt_date, po.on_order_qty
          FROM (${STOCK_ROWS}) x
          LEFT JOIN (SELECT item_id, max(txn_date) AS last_receipt_date FROM stock_ledger WHERE txn_type = 'GRN_INWARD' GROUP BY item_id) lr
                 ON lr.item_id = x.id
          LEFT JOIN (SELECT item_id, sum(open_pending_qty) AS on_order_qty FROM v_po_line_balance WHERE open_pending_qty > 0 GROUP BY item_id) po
                 ON po.item_id = x.id
      ) e
      WHERE e.exception IS NOT NULL`,
  },
];
