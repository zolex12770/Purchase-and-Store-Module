/**
 * Item Master (SRS §7.1).
 *
 * `GET /items/:id/profile` is the auto-population endpoint required by SRS §10 and
 * §29: choosing an Item Code on an indent or PO line returns description, type,
 * department, cost centre, groups, HSN, UOM and specification in a single call, so
 * the user never retypes information the master already holds.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, resolveSort, offsetOf, idParam, csvIdArray,
} from '../../core/http.js';
import { NotFoundError } from '../../core/errors.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { toRate, dec, toQty } from '../../domain/money.js';
import { getEligibleMlnsForItem } from '../../domain/stock.js';
import { isIntegerUom } from '../../domain/uom.js';
import { getDatabase } from '../../db/index.js';
import { appCache, CACHE_NS, invalidateItemCache, invalidateLookupCache } from '../../core/cache.js';
import { propagateItemToOpenDocuments } from '../../domain/item-propagation.js';
import { listSubMainGroupsForMainGroup, linkSubMainGroupParent } from '../../domain/item-groups.js';
import { resolveItemInventoryCategory } from '../../domain/inventory.js';
import { kickReorderIndentCheck } from '../../domain/reorder-indent.js';
import { classifyAndUpdateImportedItems, fetchImportedMasterCodesFromSheet, syncImportedItemsColXToSheet } from '../../domain/imported-items-classifier.js';
import sheetReconciliationRoutes from './item-sheet-reconciliation.routes.js';

const router = Router();

// p3-items: the Item Master tab against the ERP (report, export, audited Indent Type backfill).
// Mounted first, so "/sheet-reconciliation" is never read as an item id by "/:id".
router.use('/sheet-reconciliation', sheetReconciliationRoutes);

const subMainGroupQuerySchema = z.object({
  mainGroupId: z.coerce.number().int().positive('Main group ID must be positive.'),
  includeUnlinked: z.enum(['true', 'false']).optional(),
  includeLookupId: z.coerce.number().int().positive().optional(),
});

/**
 * Mapped Sub Main Groups for a chosen Main Group, combining lookups.parent_id
 * and distinct Item Master usage (which preserves valid multi-parent sub-groups).
 * Mounted before "/:id" so Express does not treat "sub-main-groups" as an item id.
 */
router.get(
  '/sub-main-groups',
  requirePermission('item.view'),
  validateQuery(subMainGroupQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof subMainGroupQuerySchema>>(res);
    const result = await listSubMainGroupsForMainGroup(q.mainGroupId, {
      includeUnlinked: q.includeUnlinked === 'true',
      includeLookupId: q.includeLookupId ?? null,
    });
    sendOk(res, result.rows, {
      mainGroupId: q.mainGroupId,
      mappedCount: result.mappedCount,
      unlinkedCount: result.unlinkedCount,
    });
  }),
);

/**
 * Shared projection: an item plus every resolved master label. Its pending GRN quantity
 * is what issued, open orders still have to deliver (open_pending_qty, the Pending PO
 * list's rule): a draft was counted, though no supplier has seen it (2026-10-17 E2E run,
 * S2-D2).
 */
const ITEM_SELECT = `
  SELECT i.id, i.item_code, i.item_description, i.item_name, i.hsn_code, i.item_specification,
         i.rack_id, i.indent_type_source, i.lead_time_days,
         i.standard_rate, i.reorder_level, i.min_stock, i.max_stock, i.reorder_qty, i.gst_rate,
         i.live_stock_qty, i.qc_required, COALESCE(i.urs_require, FALSE) AS urs_require,
         COALESCE(i.is_imported, FALSE) AS is_imported,
         COALESCE(i.imported_status, 'NO') AS imported_status,
         COALESCE(i.imported_notes, '') AS imported_notes,
         COALESCE((SELECT SUM(plb.open_pending_qty) FROM v_po_line_balance plb WHERE plb.item_id = i.id), 0) AS pending_grn_qty,
         COALESCE(qc_s.qc_rejected_qty, 0) AS qc_rejected_qty,
         COALESCE(qc_s.qc_hold_qty, 0) AS qc_hold_qty,
         COALESCE(qc_s.qc_rework_qty, 0) AS qc_rework_qty,
         COALESCE(qc_s.qc_pending_qty, 0) AS qc_pending_qty,
         i.is_active, i.created_at, i.updated_at,
         i.item_type_id,      it.name  AS item_type_name,
         i.department_id,     d.name   AS department_name,
         i.cost_centre_id,    cc.name  AS cost_centre_name,
         i.main_group_id,     mg.name  AS main_group_name,
         i.sub_main_group_id, smg.name AS sub_main_group_name,
         i.indent_type_id,    ind.name AS indent_type_name,
         i.uom_id,            u.name   AS uom_name, u.code AS uom_code
    FROM items i
    LEFT JOIN lookups it  ON it.id  = i.item_type_id
    LEFT JOIN lookups d   ON d.id   = i.department_id
    LEFT JOIN lookups cc  ON cc.id  = i.cost_centre_id
    LEFT JOIN lookups mg  ON mg.id  = i.main_group_id
    LEFT JOIN lookups smg ON smg.id = i.sub_main_group_id
    LEFT JOIN lookups ind ON ind.id = i.indent_type_id
    LEFT JOIN lookups u   ON u.id   = i.uom_id
    LEFT JOIN (
      SELECT qi.item_id,
             SUM(CASE WHEN qi.status = 'QC_FAILED' THEN COALESCE(NULLIF(qi.rejected_qty, 0), qi.received_qty) WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION', 'ON_HOLD', 'REWORK') THEN COALESCE(qi.rejected_qty, 0) ELSE 0 END) AS qc_rejected_qty,
             SUM(CASE WHEN qi.status = 'ON_HOLD' THEN CASE WHEN COALESCE(qi.hold_qty, 0) > 0 THEN qi.hold_qty ELSE GREATEST(0, qi.received_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.rework_qty, 0)) END ELSE 0 END) AS qc_hold_qty,
             SUM(CASE WHEN qi.status = 'REWORK' THEN CASE WHEN COALESCE(qi.rework_qty, 0) > 0 THEN qi.rework_qty ELSE GREATEST(0, qi.received_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.hold_qty, 0)) END ELSE 0 END) AS qc_rework_qty,
             SUM(CASE WHEN qi.status IN ('PENDING_QC', 'QC_IN_PROGRESS') THEN qi.received_qty ELSE 0 END) AS qc_pending_qty
        FROM qc_inspections qi
        JOIN grn_headers gh ON gh.id = qi.grn_id AND gh.status = 'POSTED'
        LEFT JOIN grn_lines gl ON gl.id = qi.grn_line_id
       WHERE gl.voided_at IS NULL
       GROUP BY qi.item_id
    ) qc_s ON qc_s.item_id = i.id`;

/**
 * Purchase rates and values — an item's purchase value, its average, range and history of rates,
 * and what was bought from each supplier — are purchase-order figures. Item Master is open to every
 * item.view holder, the Viewer and Employee roles the User Master sync gives all staff included, and
 * those roles must not see purchase orders with their rates and amounts (auth/permissions.ts,
 * VIEWER). The figures go to whoever may read purchase orders, and to analysts (dashboard.analyze),
 * whose analysis screens already show them.
 */
const seesPurchaseValues = (permissions: Set<string>): boolean =>
  permissions.has('po.view') || permissions.has('dashboard.analyze');

const SORTABLE: Record<string, string> = {
  itemCode: 'i.item_code',
  itemDescription: 'i.item_description',
  standardRate: 'i.standard_rate',
  createdAt: 'i.created_at',
  updatedAt: 'i.updated_at',
  mainGroup: 'mg.name',
};

/** The list's query; its Export accepts exactly the same (io/datasets.ts). */
export const listSchema = listQuerySchema.extend({
  isActive: z.enum(['true', 'false']).optional(),
  qcRequired: z.enum(['true', 'false']).optional(),
  itemCode: z.string().trim().max(120).optional(),
  itemDescription: z.string().trim().max(240).optional(),
  itemTypeId: csvIdArray,
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  mainGroupId: csvIdArray,
  subMainGroupId: csvIdArray,
  uomId: csvIdArray,
  hodId: csvIdArray,
  // p3-items: the Indent Type an item is classified under, and where that came from.
  indentTypeId: csvIdArray,
  indentTypeSource: z.enum(['SHEET', 'MANUAL', 'UNSOURCED', 'NONE']).optional(),
  stockStatus: z.enum(['IN_STOCK', 'ZERO_STOCK', 'BELOW_REORDER', 'NEGATIVE_STOCK']).optional(),
  importedStatus: z.enum(['YES', 'NO', 'VERIFICATION_REQUIRED']).optional(),
});

/** The Item Master list's filter, shared with its export (the export searched fewer
    columns and ignored every filter but department and cost centre). */
export function buildItemFilter(q: z.infer<typeof listSchema>): SqlBuilder {
  const b = new SqlBuilder();
  b.addRaw('i.deleted_at IS NULL');
  if (q.isActive) b.addRaw(`i.is_active = ${q.isActive === 'true' ? 'TRUE' : 'FALSE'}`);
  if (q.qcRequired) b.addRaw(`i.qc_required = ${q.qcRequired === 'true' ? 'TRUE' : 'FALSE'}`);
  if (q.itemCode) {
    const p = b.push(`%${q.itemCode.toLowerCase()}%`);
    b.addRaw(`lower(i.item_code) LIKE ${p}`);
  }
  if (q.itemDescription) {
    const p = b.push(`%${q.itemDescription.toLowerCase()}%`);
    b.addRaw(`(lower(i.item_description) LIKE ${p} OR lower(COALESCE(i.item_specification, '')) LIKE ${p} OR lower(COALESCE(i.item_name, '')) LIKE ${p})`);
  }
  if (q.stockStatus === 'IN_STOCK') b.addRaw('COALESCE(i.live_stock_qty, 0) > 0');
  else if (q.stockStatus === 'ZERO_STOCK') b.addRaw('COALESCE(i.live_stock_qty, 0) = 0');
  else if (q.stockStatus === 'NEGATIVE_STOCK') b.addRaw('COALESCE(i.live_stock_qty, 0) < 0');
  else if (q.stockStatus === 'BELOW_REORDER') b.addRaw('COALESCE(i.reorder_level, 0) > 0 AND COALESCE(i.live_stock_qty, 0) <= i.reorder_level');
  if (q.importedStatus === 'YES') b.addRaw(`COALESCE(i.is_imported, FALSE) = TRUE`);
  else if (q.importedStatus === 'NO') b.addRaw(`COALESCE(i.is_imported, FALSE) = FALSE AND COALESCE(i.imported_status, 'NO') = 'NO'`);
  else if (q.importedStatus === 'VERIFICATION_REQUIRED') b.addRaw(`i.imported_status = 'VERIFICATION_REQUIRED'`);
  b.addIn('i.item_type_id', q.itemTypeId);
  b.addIn('i.department_id', q.departmentId);
  b.addIn('i.cost_centre_id', q.costCentreId);
  b.addIn('i.main_group_id', q.mainGroupId);
  b.addIn('i.sub_main_group_id', q.subMainGroupId);
  b.addIn('i.uom_id', q.uomId);
  b.addIn('i.indent_type_id', q.indentTypeId);
  // UNSOURCED: a type no sheet row or user is recorded as having given (the legacy guesses);
  // NONE: no Indent Type at all ("Not classified").
  if (q.indentTypeSource === 'SHEET') b.addRaw(`i.indent_type_id IS NOT NULL AND i.indent_type_source = 'SHEET'`);
  else if (q.indentTypeSource === 'MANUAL') b.addRaw(`i.indent_type_id IS NOT NULL AND i.indent_type_source = 'MANUAL'`);
  else if (q.indentTypeSource === 'UNSOURCED') b.addRaw('i.indent_type_id IS NOT NULL AND i.indent_type_source IS NULL');
  else if (q.indentTypeSource === 'NONE') b.addRaw('i.indent_type_id IS NULL');
  if (q.hodId && q.hodId.length > 0) {
    const p = b.push(q.hodId);
    b.addRaw(`EXISTS (SELECT 1 FROM lookups d WHERE d.id = i.department_id AND (d.extra->>'hodUserId')::bigint = ANY(${p}))`);
  }
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(i.item_code) LIKE ${p} OR lower(i.item_description) LIKE ${p} OR lower(i.item_name) LIKE ${p} ` +
      `OR lower(i.hsn_code) LIKE ${p} OR lower(i.item_specification) LIKE ${p} OR lower(i.rack_id) LIKE ${p})`,
    );
  }
  return b;
}

/* ── GET /items ─────────────────────────────────────────────────────────────── */

router.get(
  '/',
  requirePermission('item.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = buildItemFilter(q);

    // Counting needs no lookup joins: every filter above targets `items` itself,
    // and the joins only supply display labels for the page query.
    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM items i ${b.where()}`,
      b.params,
    );
    const total = Number(totalRow?.n ?? 0);

    const counts = await queryOne<{
      active_count: string; inactive_count: string; qc_count: string; imported_count: string; ambiguous_imported_count: string;
    }>(
      `SELECT COUNT(CASE WHEN i.is_active = TRUE THEN 1 END) AS active_count,
              COUNT(CASE WHEN i.is_active = FALSE THEN 1 END) AS inactive_count,
              COUNT(CASE WHEN i.qc_required = TRUE THEN 1 END) AS qc_count,
              COUNT(CASE WHEN i.is_imported = TRUE THEN 1 END) AS imported_count,
              COUNT(CASE WHEN i.imported_status = 'VERIFICATION_REQUIRED' THEN 1 END) AS ambiguous_imported_count
         FROM items i ${b.where()}`,
      b.params,
    );
    const statusFilter = buildItemFilter({ ...q, isActive: undefined });
    const statusCounts = await queryOne<{ all_count: string; active_count: string; inactive_count: string }>(
      `SELECT COUNT(*) AS all_count,
              COUNT(CASE WHEN i.is_active = TRUE THEN 1 END) AS active_count,
              COUNT(CASE WHEN i.is_active = FALSE THEN 1 END) AS inactive_count
         FROM items i ${statusFilter.where()}`,
      statusFilter.params,
    );

    const order = resolveSort(q, SORTABLE, 'itemCode');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const rows = await query(
      `${ITEM_SELECT} ${b.where()} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    sendPage(res, rows, total, q.page, q.pageSize, {
      totals: {
        totalItems: Number(statusCounts?.all_count ?? total),
        activeItems: Number(statusCounts?.active_count ?? counts?.active_count ?? 0),
        inactiveItems: Number(statusCounts?.inactive_count ?? counts?.inactive_count ?? 0),
        qcRequiredItems: Number(counts?.qc_count ?? 0),
        importedItems: Number(counts?.imported_count ?? 0),
        ambiguousImportedItems: Number(counts?.ambiguous_imported_count ?? 0),
      },
    });
  }),
);

/* ── POST /items/bulk-activate ──────────────────────────────────────────────── */

const bulkActivateSchema = z.object({
  ids: z.array(z.coerce.number().int().positive()).max(5000).optional(),
  activateAllInactive: z.boolean().optional(),
}).refine((v) => v.activateAllInactive || (v.ids && v.ids.length > 0), {
  message: 'Select at least one item to activate.',
});

router.post(
  '/bulk-activate',
  requirePermission('item.edit'),
  validateBody(bulkActivateSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof bulkActivateSchema>;
    const updated = await withTransaction(async (tx) => {
      const sql = body.activateAllInactive
        ? `UPDATE items
              SET is_active = TRUE, updated_at = now(), updated_by = $1
            WHERE deleted_at IS NULL AND is_active = FALSE
            RETURNING id, item_code`
        : `UPDATE items
              SET is_active = TRUE, updated_at = now(), updated_by = $2
            WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL AND is_active = FALSE
            RETURNING id, item_code`;
      const params = body.activateAllInactive ? [req.user!.id] : [body.ids, req.user!.id];
      const rows = (await tx.query(sql, params)).rows as { id: number; item_code: string }[];

      if (rows.length > 0) {
        await auditIn(tx, {
          actor: actorFrom(req),
          action: 'UPDATE',
          entity: 'item',
          entityId: Number(rows[0]!.id),
          entityLabel: `${rows.length} item(s)`,
          after: { is_active: true, activatedIds: rows.map((r) => Number(r.id)).slice(0, 100), totalActivated: rows.length },
          message: `Bulk activated ${rows.length} item(s)`,
        });
      }
      return rows;
    });

    if (updated.length > 0) invalidateItemCache();
    sendOk(res, {
      activatedCount: updated.length,
      requestedCount: body.activateAllInactive ? updated.length : (body.ids?.length ?? 0),
      message: updated.length > 0
        ? `Activated ${updated.length} item(s) without modifying any item details.`
        : 'All selected items are already active.',
    });
  }),
);

/* ── GET /items/search — typeahead & picker for indent/PO line entry ─────────── */

/**
 * With `indentTypeId`, exactly the items the Item Master classifies under that Indent Type
 * (items.indent_type_id) — never items guessed into it from their description, group or
 * inventory category (p3-items: the guesses of e74ad3c put "Bearing 32214 Taper Roller" under
 * PACKING for the "tape" in "Taper"). `unclassified=true` lists the items with no Indent Type
 * at all instead, so a form can offer them separately and say they are unclassified;
 * `includeUnclassified=true` (with indentTypeId) lists the type's items first, then the
 * unclassified ones (indent_type_id NULL: the indent form's "Unclassified items" toggle under
 * indent.item_type_rule MAPPED_ONLY_WARN). Items of another type are never listed.
 * Every row carries total_count (the full match count), so a caller pages with limit/offset
 * and can always say how many it is not showing.
 */
export const itemSearchSchema = z.object({
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  ids: csvIdArray,
  indentTypeId: z.coerce.number().int().positive().optional(),
  unclassified: z.enum(['true', 'false']).optional(),
  includeUnclassified: z.enum(['true', 'false']).optional(),
  category: z.string().trim().optional(),
});

/** The search's WHERE clause and parameters. */
export function buildItemSearchFilter(s: z.infer<typeof itemSearchSchema>): { conditions: string[]; params: unknown[] } {
  const params: unknown[] = [];
  const conditions: string[] = ['i.deleted_at IS NULL'];
  const next = (value: unknown): string => {
    params.push(value);
    return '$' + String(params.length);
  };
  if (s.ids && s.ids.length > 0) {
    conditions.push(`i.id = ANY(${next(s.ids)}::bigint[])`);
    return { conditions, params };
  }
  conditions.push('i.is_active = TRUE');
  if (s.q && s.q.trim()) {
    const p = next(`%${s.q.trim().toLowerCase()}%`);
    conditions.push(
      `(lower(i.item_code) LIKE ${p} OR lower(i.item_description) LIKE ${p} OR lower(i.item_name) LIKE ${p} ` +
      `OR lower(COALESCE(i.item_specification, '')) LIKE ${p})`,
    );
  }
  if (s.unclassified === 'true') {
    conditions.push('i.indent_type_id IS NULL');
  } else if (s.indentTypeId && s.includeUnclassified === 'true') {
    conditions.push(`(i.indent_type_id = ${next(s.indentTypeId)} OR i.indent_type_id IS NULL)`);
  } else if (s.indentTypeId) {
    conditions.push(`i.indent_type_id = ${next(s.indentTypeId)}`);
  }
  if (s.category && s.category.trim()) {
    const p = next(`%${s.category.trim().toLowerCase()}%`);
    conditions.push(`(lower(COALESCE(it.name, '')) LIKE ${p} OR lower(COALESCE(mg.name, '')) LIKE ${p})`);
  }
  return { conditions, params };
}

router.get(
  '/search',
  requirePermission('item.view'),
  validateQuery(itemSearchSchema),
  asyncHandler(async (_req, res) => {
    const s = parsedQuery<z.infer<typeof itemSearchSchema>>(res);
    const { q, limit, offset, ids, indentTypeId, category } = s;

    const unclassifiedKey = s.unclassified === 'true' ? 'unclassified' : s.includeUnclassified === 'true' ? 'with-unclassified' : '*';
    const cacheKey = `items:search:${q ? q.trim().toLowerCase() : '*'}:${indentTypeId ?? '*'}:${unclassifiedKey}:` +
      `${category ? category.trim().toLowerCase() : '*'}:${ids && ids.length > 0 ? ids.join(',') : '*'}:${limit}:${offset}`;

    const rows = await appCache.getOrSet(
      cacheKey,
      async () => {
        const { conditions, params } = buildItemSearchFilter(s);
        params.push(limit);
        const limitParam = `$${params.length}`;
        params.push(offset);
        const offsetParam = `$${params.length}`;

        return await query(
          `SELECT i.id, i.item_code, i.item_description, i.item_name, i.item_specification, i.standard_rate,
                  i.uom_id, u.code AS uom_code, u.name AS uom_name, i.hsn_code, i.rack_id,
                  COALESCE(i.live_stock_qty, 0)::numeric(18, 4) AS live_stock_qty,
                  i.department_id, i.cost_centre_id, i.min_stock, i.max_stock,
                  i.indent_type_id, ind.name AS indent_type_name, i.indent_type_source,
                  i.item_type_id, it.name AS item_type_name,
                  i.main_group_id, mg.name AS main_group_name,
                  COALESCE(i.urs_require, FALSE) AS urs_require,
                  COUNT(*) OVER()::int AS total_count
             FROM items i
             LEFT JOIN lookups u   ON u.id   = i.uom_id
             LEFT JOIN lookups ind ON ind.id = i.indent_type_id
             LEFT JOIN lookups it  ON it.id  = i.item_type_id
             LEFT JOIN lookups mg  ON mg.id  = i.main_group_id
            WHERE ${conditions.join(' AND ')}
            ORDER BY ${s.includeUnclassified === 'true' ? '(i.indent_type_id IS NULL), ' : ''}i.item_code, i.id
            LIMIT ${limitParam}
            OFFSET ${offsetParam}`,
          params,
        );
      },
      3 * 60 * 1000,
      CACHE_NS.ITEMS,
    );

    sendOk(res, rows);
  }),
);

/* ── GET /items/analysis/stock-reconciliation ─────────────────────────────────
   Opening + GRN Inward − Requisition Outward = Current Stock, computed purely
   from the SAME authoritative stock_ledger every inward/outward movement
   already posts to (GRN reconstruction Part 6/9; domain/stock.ts). There is
   no second, independently-maintained balance here — a mismatch means the
   ledger and items.live_stock_qty have drifted, and it is surfaced, never
   silently corrected. */

const reconciliationSchema = listQuerySchema.extend({
  mismatchOnly: z.enum(['true', 'false']).default('false'),
});

/**
 * The report's movement columns. Every stock_ledger txn_type (the CHECK of migration
 * 028) lands in exactly one column, netted over BOTH quantity columns of its rows, so
 * the columns always add up to the computed balance:
 *   computed = grn_inward − grn_reversal − requisition_issue + requisition_reversal + every *_net.
 * `outward` columns are shown as positive figures that reduce stock. The alignment column
 * is keyed on its txn_type like the others, not on a reference type another entry could share.
 */
export const RECONCILIATION_COLUMNS = [
  { key: 'grn_inward', outward: false, types: ['GRN_INWARD'] },
  { key: 'grn_reversal', outward: true, types: ['GRN_REVERSAL', 'SUPPLIER_RETURN'] },
  { key: 'requisition_issue', outward: true, types: ['REQUISITION_ISSUE'] },
  { key: 'requisition_reversal', outward: false, types: ['REQUISITION_REVERSAL'] },
  { key: 'direct_issue_net', outward: false, types: ['DIRECT_ISSUE', 'DIRECT_ISSUE_REVERSAL'] },
  { key: 'adjustment_net', outward: false, types: ['STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT_REVERSAL', 'NRGP_OUTWARD', 'NRGP_REVERSAL', 'LOSS_DESTRUCTION', 'LOSS_DESTRUCTION_REVERSAL', 'QC_REJECTION_CORRECTION'] },
  { key: 'inventory_net', outward: false, types: ['INVENTORY_IN', 'INVENTORY_OUT', 'INVENTORY_ADJUST', 'INVENTORY_REVERSAL'] },
  { key: 'sheet_sync_net', outward: false, types: ['SHEET_SYNC'] },
  { key: 'alignment_net', outward: false, types: ['STOCK_ALIGNMENT'] },
] as const;

const RECONCILIATION_SUMS = RECONCILIATION_COLUMNS.map((c) =>
  `SUM(${c.outward ? 'outward_qty - inward_qty' : 'inward_qty - outward_qty'}) ` +
  `FILTER (WHERE txn_type IN (${c.types.map((t) => `'${t}'`).join(', ')})) AS ${c.key}`).join(',\n                  ');

router.get(
  '/analysis/stock-reconciliation',
  requireAnyPermission('item.view', 'dashboard.analyze'),
  validateQuery(reconciliationSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof reconciliationSchema>>(res);
    const b = new SqlBuilder();
    b.addRaw('i.deleted_at IS NULL');
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(i.item_code) LIKE ${p} OR lower(i.item_description) LIKE ${p})`);
    }

    // The computed balance is EVERY ledger entry's inward minus outward — direct
    // issues, physical-count adjustments, inventory-screen movements, Google
    // Sheet alignments (SHEET_SYNC) and the one-time opening alignment included.
    // Counting only the GRN/requisition types flagged every item that had any
    // other entry as a false mismatch. The report covers inactive items too
    // (2026-10-16: 305 of the 2,769 mismatches were inactive items), so the meta
    // splits the count.
    // The mismatch rule is evaluated on the exact numerics: in floating point a
    // difference of exactly 0.0001 on a large figure (1,000,000.0001 vs 1,000,000)
    // reads as more than 0.0001.
    const rows = await query<Record<string, string> & { is_active: boolean; mismatch: boolean }>(
      `SELECT i.id, i.item_code, i.item_description, u.code AS uom_code, i.live_stock_qty, i.is_active,
              abs(COALESCE(l.balance, 0) - i.live_stock_qty) > 0.0001 AS mismatch,
              ${RECONCILIATION_COLUMNS.map((c) => `COALESCE(l.${c.key}, 0) AS ${c.key}`).join(', ')},
              COALESCE(l.balance, 0)                  AS computed_balance
         FROM items i
         LEFT JOIN lookups u ON u.id = i.uom_id
         LEFT JOIN (
           SELECT item_id,
                  ${RECONCILIATION_SUMS},
                  SUM(inward_qty - outward_qty) AS balance
             FROM stock_ledger
            GROUP BY item_id
         ) l ON l.item_id = i.id
         ${b.where()}
        ORDER BY i.item_code`,
      b.params,
    );

    const data = rows
      .map((r) => ({
        id: Number(r.id), item_code: r.item_code, item_description: r.item_description, uom_code: r.uom_code,
        is_active: r.is_active,
        grn_inward: r.grn_inward, grn_reversal: r.grn_reversal,
        requisition_issue: r.requisition_issue, requisition_reversal: r.requisition_reversal,
        direct_issue_net: r.direct_issue_net, adjustment_net: r.adjustment_net,
        inventory_net: r.inventory_net, sheet_sync_net: r.sheet_sync_net, alignment_net: r.alignment_net,
        computed_balance: r.computed_balance, current_stock: r.live_stock_qty,
        mismatch: r.mismatch,
      }))
      .filter((r) => q.mismatchOnly !== 'true' || r.mismatch);

    const order = resolveSort(q, { itemCode: 'item_code' }, 'itemCode');
    const dir = order.endsWith('DESC') ? -1 : 1;
    data.sort((a, b2) => dir * a.item_code.localeCompare(b2.item_code));

    const total = data.length;
    const offset = offsetOf(q);
    const page = data.slice(offset, offset + q.pageSize);

    const mismatched = data.filter((r) => r.mismatch);
    sendPage(res, page, total, q.page, q.pageSize, {
      mismatchCount: mismatched.length,
      activeMismatchCount: mismatched.filter((r) => r.is_active).length,
      inactiveMismatchCount: mismatched.filter((r) => !r.is_active).length,
    });
  }),
);

/* ── GET /items/:id/profile — AUTO-POPULATION (SRS §10, §29) ────────────────── */

router.get(
  '/:id/profile',
  requirePermission('item.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const item = await queryOne<Record<string, unknown>>(`${ITEM_SELECT} WHERE i.id = $1 AND i.deleted_at IS NULL`, [id]);
    if (!item) throw NotFoundError('Item');
    const purchaseValues = seesPurchaseValues(req.user!.permissions);

    // "Live quantity" and "pending GRN quantity" the indent screen shows for an item
    // (SRS §10) — derived from the authoritative balance views, never stored. Pending GRN
    // is what issued, open orders still have to deliver, as on the Pending PO list.
    const [live] = await query<Record<string, unknown>>(
      `SELECT
         COALESCE((SELECT SUM(pending_qty) FROM v_indent_line_balance
                    WHERE item_id = $1 AND is_eligible_for_po), 0)          AS open_indent_qty,
         COALESCE((SELECT SUM(open_pending_qty) FROM v_po_line_balance
                    WHERE item_id = $1), 0)                                 AS pending_grn_qty,
         COALESCE((SELECT SUM(received_qty) FROM v_po_line_balance
                    WHERE item_id = $1), 0)                                 AS total_received_qty,
         (SELECT final_rate FROM v_po_line_balance
           WHERE item_id = $1 AND po_status <> 'CANCELLED'
           ORDER BY po_date DESC, po_line_id DESC LIMIT 1)                  AS last_purchase_rate,
         (SELECT po_date FROM v_po_line_balance
           WHERE item_id = $1 AND po_status <> 'CANCELLED'
           ORDER BY po_date DESC, po_line_id DESC LIMIT 1)                  AS last_purchase_date`,
      [id],
    );

    sendOk(res, {
      id: item.id,
      itemCode: item.item_code,
      itemName: item.item_name ?? '',
      itemDescription: item.item_description,
      itemTypeId: item.item_type_id,
      itemTypeName: item.item_type_name,
      departmentId: item.department_id,
      departmentName: item.department_name,
      costCentreId: item.cost_centre_id,
      costCentreName: item.cost_centre_name,
      mainGroupId: item.main_group_id,
      mainGroupName: item.main_group_name,
      subMainGroupId: item.sub_main_group_id,
      subMainGroupName: item.sub_main_group_name,
      indentTypeId: item.indent_type_id,
      indentTypeName: item.indent_type_name,
      uomId: item.uom_id,
      uomCode: item.uom_code,
      uomName: item.uom_name,
      hsnCode: item.hsn_code,
      itemSpecification: item.item_specification,
      standardRate: item.standard_rate,
      reorderLevel: item.reorder_level,
      minStock: item.min_stock,
      maxStock: item.max_stock,
      reorderQty: item.reorder_qty,
      gstRate: item.gst_rate,
      isActive: item.is_active,
      qcRequired: Boolean(item.qc_required),
      ursRequire: Boolean(item.urs_require),
      isImported: Boolean(item.is_imported),
      importedStatus: (item.imported_status as string | null) ?? null,
      leadTimeDays: item.lead_time_days ?? null,
      live: {
        openIndentQty: live?.open_indent_qty ?? '0',
        pendingGrnQty: live?.pending_grn_qty ?? '0',
        totalReceivedQty: live?.total_received_qty ?? '0',
        // The genuine on-hand stock balance — moved ONLY by posted GRN
        // inward/reversal through stock_ledger (GRN reconstruction Part 6/9),
        // unlike the three figures above, which are always re-derived from
        // the balance views rather than stored.
        liveStockQty: item.live_stock_qty ?? '0',
        // A purchase-order rate (seesPurchaseValues): left out, not null — null reads as "never bought".
        ...(purchaseValues ? {
          lastPurchaseRate: live?.last_purchase_rate ?? null,
          lastPurchaseDate: live?.last_purchase_date ?? null,
        } : {}),
      },
    });
  }),
);

/* ── GET /items/:id/mlns — MLN-wise FIFO eligible lots ─────────────────────── */
router.get(
  '/:id/mlns',
  requireAnyPermission('item.view', 'inventory.view', 'requisition.issue', 'direct_issue.create', 'direct_issue.view', 'requisition.view'),
  asyncHandler(async (req, res) => {
    const itemId = idParam(req);
    const location = req.query.location ? String(req.query.location).trim() : undefined;

    const item = await queryOne<{
      id: number;
      item_code: string;
      item_description: string;
      uom_code: string | null;
      live_stock_qty: string;
    }>(
      `SELECT i.id, i.item_code, i.item_description, u.code AS uom_code, i.live_stock_qty
         FROM items i
         LEFT JOIN lookups u ON u.id = i.uom_id
        WHERE i.id = $1 AND i.deleted_at IS NULL`,
      [itemId],
    );
    if (!item) throw NotFoundError('Item');

    const db = await getDatabase();
    const mlns = await getEligibleMlnsForItem(db, itemId, location);
    const mlnTotal = mlns.reduce((acc, m) => acc.plus(dec(m.availableQty)), dec(0));
    const isInteger = isIntegerUom(item.uom_code);

    sendOk(res, {
      itemId: item.id,
      itemCode: item.item_code,
      itemDescription: item.item_description,
      uomCode: item.uom_code,
      isIntegerUom: isInteger,
      liveStockQty: toQty(item.live_stock_qty),
      mlnStockQty: toQty(mlnTotal),
      mlns,
    });
  }),
);

/* ── GET /items/:id — full record with purchase history ─────────────────────── */

const itemDetailQuerySchema = z.object({
  // Backs the Item History modal's "Latest 5/10/20/50/All" selector (Point 3)
  // — every history section below shares one limit rather than each needing
  // its own control. "All" is passed as 500: genuinely unbounded would let one
  // very old, very active item load thousands of rows into a modal.
  historyLimit: z.coerce.number().int().min(1).max(500).default(10),
});

router.get(
  '/:id',
  requirePermission('item.view'),
  validateQuery(itemDetailQuerySchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { historyLimit } = parsedQuery<z.infer<typeof itemDetailQuerySchema>>(res);
    const item = await queryOne(`${ITEM_SELECT} WHERE i.id = $1 AND i.deleted_at IS NULL`, [id]);
    if (!item) throw NotFoundError('Item');
    const purchaseValues = seesPurchaseValues(req.user!.permissions);

    // pending_qty is the drawers' 'Pending GRN qty': what issued, open orders still have
    // to deliver on their open lines (open_pending_qty, the Pending PO list's rule,
    // migration 031). The raw pending_grn_qty counted a draft, a short-closed order's
    // balance and a closed line's (T3 review follow-up).
    const [totals] = await query(
      `SELECT COUNT(DISTINCT po_id)::int        AS po_count,
              COALESCE(SUM(po_qty), 0)          AS total_ordered_qty,
              COALESCE(SUM(received_qty), 0)    AS total_received_qty,
              COALESCE(SUM(open_pending_qty), 0) AS pending_qty,
              COALESCE(SUM(amount), 0)          AS total_value,
              COALESCE(AVG(final_rate), 0)      AS avg_rate,
              MIN(final_rate)                   AS min_rate,
              MAX(final_rate)                   AS max_rate
         FROM v_po_line_balance
        WHERE item_id = $1 AND po_status <> 'CANCELLED'`,
      [id],
    );
    // Without the right (seesPurchaseValues) the quantities stay and the value and rates are
    // left out: absent, never a 0 that would read as "bought for nothing".
    const { total_value: _value, avg_rate: _avg, min_rate: _min, max_rate: _max, ...quantities } = totals ?? {};
    const summary = purchaseValues ? totals : quantities;

    // Rate history drives the item's price-trend chart and rate-variance analysis,
    // and is also the PO side of the Item History modal (Indent -> PO -> GRN). Each
    // row's pending is open_pending_qty (0 unless the order is OPEN or PARTIALLY_RECEIVED
    // and the line open), the summary's rule, so with every order listed the rows add up
    // to its pending_qty; the raw balance is not offered, so no drawer can show a draft's
    // quantity as pending. It and the supplier totals are purchase-order rates and amounts:
    // empty without the right, as the requisition lists below are without theirs.
    let rateHistory: unknown[] = [];
    let suppliers: unknown[] = [];
    if (purchaseValues) {
      rateHistory = await query(
        `SELECT b.po_date, b.po_no, b.po_id, b.final_rate, b.rate, b.discount_pct, b.po_qty,
                b.received_qty, b.open_pending_qty, b.po_status,
                s.supplier_name, b.supplier_id
           FROM v_po_line_balance b
           JOIN suppliers s ON s.id = b.supplier_id
          WHERE b.item_id = $1 AND b.po_status <> 'CANCELLED'
          ORDER BY b.po_date DESC, b.po_line_id DESC
          LIMIT $2`,
        [id, historyLimit],
      );

      suppliers = await query(
        `SELECT b.supplier_id, s.supplier_name,
                COUNT(DISTINCT b.po_id)::int AS po_count,
                SUM(b.po_qty)  AS total_qty,
                SUM(b.amount)  AS total_value,
                AVG(b.final_rate) AS avg_rate
           FROM v_po_line_balance b
           JOIN suppliers s ON s.id = b.supplier_id
          WHERE b.item_id = $1 AND b.po_status <> 'CANCELLED'
          GROUP BY b.supplier_id, s.supplier_name
          ORDER BY SUM(b.amount) DESC`,
        [id],
      );
    }

    // The indent side of Indent -> PO -> GRN: every indent line this item is
    // still (or was ever) requested on, not only the currently-eligible ones —
    // the History modal must be able to show "this indent's 10 became one PO
    // line of 6" even after the indent line is no longer selectable for a PO.
    const indentHistory = await query(
      `SELECT v.indent_line_id, v.indent_id, v.indent_no, v.indent_date,
              v.indent_qty, v.ordered_qty, v.pending_qty, v.is_eligible_for_po,
              v.indent_status
         FROM v_indent_line_balance v
        WHERE v.item_id = $1
        ORDER BY v.indent_date DESC, v.indent_line_id DESC
        LIMIT $2`,
      [id, historyLimit],
    );
    const openIndents = indentHistory.filter((l) => (l as { is_eligible_for_po: boolean }).is_eligible_for_po);

    // Full material lifecycle for this item: Indent -> PO -> GRN -> Stock ->
    // Requisition -> Issue, and the complete stock ledger reconciling it, so
    // the drill-down never needs a second, invented traceability model — it
    // is built entirely from the tables/views the operational screens already
    // read from (Item Master, Requisition, GRN reconstruction Part 6/9).
    //
    // GRN is deliberately NOT read from `grn_headers.po_id` — a GRN can carry
    // lines from several POs, so attributing this item's receipts to "the"
    // header PO would misattribute quantity whenever that happens. The
    // authoritative link is line-level: grn_lines.po_line_id -> the exact PO
    // line this receipt actually reduced (GRN reconstruction Part 6/9).
    const grnHistory = await query(
      `SELECT gl.id AS grn_line_id, gh.id AS grn_id, gh.grn_no, gh.grn_date, gh.status AS grn_status,
              gl.grn_qty, gl.po_line_id, pol.po_id, poh.po_no, poh.supplier_id, s.supplier_name
         FROM grn_lines gl
         JOIN grn_headers gh ON gh.id = gl.grn_id
         JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
         JOIN purchase_order_headers poh ON poh.id = pol.po_id
         JOIN suppliers s ON s.id = poh.supplier_id
        WHERE gl.item_id = $1 AND gh.status <> 'CANCELLED'
          AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not a receipt
        ORDER BY gh.grn_date DESC, gl.id DESC
        LIMIT $2`,
      [id, historyLimit],
    );

    let requisitions: unknown[] = [];
    let issueHistory: unknown[] = [];
    if (req.user!.permissions.has('requisition.view')) {
      requisitions = await query(
        `SELECT v.requisition_line_id, v.requisition_id, v.requisition_no, v.requisition_date,
                v.requested_qty, v.issued_qty, v.pending_qty, v.line_status,
                rh.employee_name, rh.department_name, rh.hod_name, hb.hod_status, hb.store_status
           FROM v_requisition_line_balance v
           JOIN requisition_headers rh ON rh.id = v.requisition_id
           JOIN v_requisition_header_balance hb ON hb.requisition_id = rh.id
          WHERE v.item_id = $1 AND v.requisition_status <> 'CANCELLED'
          ORDER BY v.requisition_date DESC
          LIMIT $2`,
        [id, historyLimit],
      );
      issueHistory = await query(
        `SELECT ril.id, ri.issue_slip_no, ri.issue_date, ri.requisition_id, rh.requisition_no,
                ril.issue_qty, ril.previously_issued_qty, su.employee_name AS store_user_name
           FROM requisition_issue_lines ril
           JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
           JOIN requisition_headers rh ON rh.id = ri.requisition_id
           LEFT JOIN users su ON su.id = ri.store_user_id
          WHERE ril.item_id = $1 AND ri.status = 'POSTED'   -- a reversed slip issued nothing; the ledger keeps both entries
          ORDER BY ri.issue_date DESC, ril.id DESC
          LIMIT $2`,
        [id, historyLimit],
      );
    }

    const stockLedger = await query(
      `SELECT l.id, l.txn_type, l.reference_type, l.reference_no, l.inward_qty, l.outward_qty,
              l.balance_qty, l.txn_date, l.mln_no, u.employee_name AS created_by_name
         FROM stock_ledger l
         LEFT JOIN users u ON u.id = l.created_by
        WHERE l.item_id = $1
        ORDER BY l.txn_date DESC, l.id DESC
        LIMIT $2`,
      [id, historyLimit],
    );

    sendOk(res, {
      ...item, summary, rateHistory, suppliers, openIndents, indentHistory, grnHistory,
      requisitions, issueHistory, stockLedger, historyLimit,
    });
  }),
);

/* ── Create / update ────────────────────────────────────────────────────────── */

const itemSchema = z.object({
  itemCode: z.string().trim().min(1, 'Item code is required.').max(60),
  itemName: z.string().trim().max(300).optional(),
  itemDescription: z.string().trim().max(300).default(''),
  itemTypeId: z.coerce.number().int().positive().nullable().optional(),
  departmentId: z.coerce.number().int().positive().nullable().optional(),
  costCentreId: z.coerce.number().int().positive().nullable().optional(),
  mainGroupId: z.coerce.number().int().positive().nullable().optional(),
  subMainGroupId: z.coerce.number().int().positive().nullable().optional(),
  indentTypeId: z.coerce.number().int().positive().nullable().optional(),
  uomId: z.coerce.number().int().positive().nullable().optional(),
  hsnCode: z.string().trim().max(20).default('')
    .refine((v) => v === '' || /^[0-9]{4,8}$/.test(v), 'HSN code must be 4 to 8 digits.'),
  itemSpecification: z.string().trim().max(1000).default(''),
  standardRate: z.union([z.number(), z.string()]).nullable().optional(),
  reorderLevel: z.union([z.number(), z.string()]).nullable().optional(),
  minStock: z.union([z.number(), z.string()]).nullable().optional(),
  maxStock: z.union([z.number(), z.string()]).nullable().optional(),
  reorderQty: z.union([z.number(), z.string()]).nullable().optional(),
  gstRate: z.union([z.number(), z.string()]).nullable().optional(),
  isActive: z.boolean().default(true),
  // p3-items: left out = unchanged on an edit (the Item Master form did not send it, and the
  // old default false switched QC off on every edit); a new item without it has no QC.
  qcRequired: z.boolean().optional(),
  ursRequire: z.boolean().optional(),
  isImported: z.boolean().optional(),
  leadTimeDays: z.number().int().min(0, 'Lead time cannot be negative.').max(3650, 'Lead time is at most 3,650 days.').nullable().optional(),
}).refine((data) => Boolean(data.itemDescription.trim() || (data.itemName ?? '').trim()), {
  message: 'Item description is required.',
  path: ['itemDescription'],
}).refine((data) => {
  if (data.minStock != null && data.minStock !== '' && data.maxStock != null && data.maxStock !== '') {
    return Number(data.minStock) <= Number(data.maxStock);
  }
  return true;
}, {
  message: 'Minimum stock cannot exceed maximum stock.',
  path: ['minStock'],
});

type ItemBody = z.infer<typeof itemSchema>;

const numOrNull = (v: number | string | null | undefined) =>
  v === null || v === undefined || v === '' ? null : toRate(v);

const resolvedItemDescription = (b: ItemBody) => b.itemDescription.trim() || (b.itemName ?? '').trim();

const itemParams = (b: ItemBody, userId: number) => [
  b.itemCode, resolvedItemDescription(b), b.itemTypeId ?? null, b.departmentId ?? null,
  b.costCentreId ?? null, b.mainGroupId ?? null, b.subMainGroupId ?? null,
  b.indentTypeId ?? null, b.uomId ?? null, b.hsnCode, b.itemSpecification,
  numOrNull(b.standardRate), numOrNull(b.reorderLevel),
  numOrNull(b.minStock), numOrNull(b.maxStock), numOrNull(b.reorderQty), numOrNull(b.gstRate),
  b.isActive, b.qcRequired ?? null, userId,
];

router.post(
  '/',
  requirePermission('item.create'),
  validateBody(itemSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as ItemBody;
    const itemName = (body.itemName ?? '').trim();
    const itemDesc = resolvedItemDescription(body);

    const { created, linked } = await withTransaction(async (tx) => {
      const invCat = await resolveItemInventoryCategory(tx, {
        itemTypeId: body.itemTypeId ?? null,
        indentTypeId: body.indentTypeId ?? null,
      });
      const row = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO items
           (item_code, item_description, item_type_id, department_id, cost_centre_id,
            main_group_id, sub_main_group_id, indent_type_id, uom_id, hsn_code,
            item_specification, standard_rate, reorder_level, min_stock, max_stock,
            reorder_qty, gst_rate, is_active, qc_required, created_by, updated_by, source_date, source_time,
            indent_type_source, lead_time_days, item_name, urs_require, urs_require_source, inventory_category,
            is_imported, imported_status, imported_source, imported_notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,COALESCE($19::boolean, FALSE),$20,$20,
                 CURRENT_DATE, to_char(now(),'HH24:MI:SS'),
                 CASE WHEN $8::bigint IS NULL THEN NULL ELSE 'MANUAL' END, $21::int, $22::text, COALESCE($23::boolean, FALSE),
                 CASE WHEN $23::boolean IS NOT NULL THEN 'MANUAL' ELSE NULL END,
                 COALESCE($24::text, 'GENERAL'),
                 COALESCE($25::boolean, FALSE),
                 CASE WHEN COALESCE($25::boolean, FALSE) THEN 'YES' ELSE 'NO' END,
                 CASE WHEN $25::boolean IS NOT NULL THEN 'MANUAL' ELSE NULL END,
                 CASE WHEN $25::boolean IS TRUE THEN 'Marked Imported on creation'
                      WHEN $25::boolean IS FALSE THEN 'Marked Domestic on creation' ELSE '' END)
         -- qc_required: $19 is null when the request leaves it out (no QC for a new item).
         RETURNING id`,
        [...itemParams(body, req.user!.id), body.leadTimeDays ?? null, itemName, body.ursRequire ?? false, invCat, body.isImported ?? null],
      );
      const didLink = await linkSubMainGroupParent(tx, body.mainGroupId ?? null, body.subMainGroupId ?? null);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'item', entityId: row?.id,
        entityLabel: `${body.itemCode} — ${itemDesc}`, after: body,
      });
      return { created: row, linked: didLink };
    });

    invalidateItemCache();
    if (linked) invalidateLookupCache();
    if (created?.id && Number(body.reorderLevel ?? 0) > 0) {
      kickReorderIndentCheck('REORDER_LEVEL_CHANGE', [Number(created.id)], req.user!.id);
    }
    sendCreated(res, await queryOne(`${ITEM_SELECT} WHERE i.id = $1`, [created?.id]));
  }),
);

router.put(
  '/:id',
  requirePermission('item.edit'),
  validateBody(itemSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as ItemBody;
    const hasItemName = body.itemName !== undefined;
    const itemName = (body.itemName ?? '').trim();
    const itemDesc = resolvedItemDescription(body);

    const before = await queryOne('SELECT * FROM items WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!before) throw NotFoundError('Item');

    const linked = await withTransaction(async (tx) => {
      const invCat = await resolveItemInventoryCategory(tx, {
        itemTypeId: body.itemTypeId ?? (before.item_type_id as number | null) ?? null,
        indentTypeId: body.indentTypeId !== undefined ? body.indentTypeId : ((before.indent_type_id as number | null) ?? null),
        currentCategory: (before.inventory_category as string | null) ?? null,
      });
      await tx.query(
        `UPDATE items
            SET item_code = $1, item_description = $2,
                item_name = CASE WHEN $25::boolean THEN $26::text ELSE item_name END,
                item_type_id = $3, department_id = $4,
                cost_centre_id = $5, main_group_id = $6, sub_main_group_id = $7,
                -- p10 (owner, 2026-12-04): the form sends an Indent Type only when the user changed
                -- it; left out, it is kept. A chosen type is MANUAL and the sync keeps it; no type
                -- (null) hands the item back to Item Master column L.
                indent_type_id = CASE WHEN $24::boolean THEN $8::bigint ELSE indent_type_id END,
                uom_id = $9, hsn_code = $10, item_specification = $11,
                -- p3-items: a type a user changes here is theirs (MANUAL); an unchanged one keeps its source.
                indent_type_source = CASE WHEN NOT $24::boolean OR indent_type_id IS NOT DISTINCT FROM $8::bigint THEN indent_type_source
                                          WHEN $8::bigint IS NULL THEN NULL ELSE 'MANUAL' END,
                standard_rate = $12, reorder_level = $13, min_stock = $14, max_stock = $15,
                reorder_qty = $16, gst_rate = $17, is_active = $18, qc_required = COALESCE($19::boolean, qc_required),
                urs_require = CASE WHEN $27::boolean THEN $28::boolean ELSE urs_require END,
                urs_require_source = CASE WHEN $27::boolean AND (urs_require IS DISTINCT FROM $28::boolean OR $28::boolean IS TRUE) THEN 'MANUAL' ELSE urs_require_source END,
                lead_time_days = CASE WHEN $22::boolean THEN $23::int ELSE lead_time_days END,
                inventory_category = COALESCE($29::text, inventory_category),
                is_imported = CASE WHEN $30::boolean THEN $31::boolean ELSE is_imported END,
                imported_status = CASE WHEN $30::boolean AND (is_imported IS DISTINCT FROM $31::boolean OR $31::boolean IS TRUE OR imported_status IS DISTINCT FROM 'VERIFICATION_REQUIRED')
                                       THEN (CASE WHEN $31::boolean THEN 'YES' ELSE 'NO' END) ELSE imported_status END,
                imported_source = CASE WHEN $30::boolean AND (is_imported IS DISTINCT FROM $31::boolean OR $31::boolean IS TRUE) THEN 'MANUAL' ELSE imported_source END,
                imported_notes = CASE WHEN $30::boolean AND (is_imported IS DISTINCT FROM $31::boolean OR $31::boolean IS TRUE)
                                      THEN (CASE WHEN $31::boolean THEN 'Manually marked Imported in ERP' ELSE 'Manually marked Domestic in ERP' END) ELSE imported_notes END,
                updated_by = $20, updated_at = now()
          WHERE id = $21`,
        [...itemParams(body, req.user!.id), id, body.leadTimeDays !== undefined, body.leadTimeDays ?? null,
         body.indentTypeId !== undefined, hasItemName, itemName, body.ursRequire !== undefined, body.ursRequire ?? false, invCat,
         body.isImported !== undefined, body.isImported ?? false],
      );
      const didLink = await linkSubMainGroupParent(tx, body.mainGroupId ?? null, body.subMainGroupId ?? null);
      const propagated = await propagateItemToOpenDocuments(tx, id, {
        itemCode: body.itemCode,
        itemDescription: itemDesc,
        itemSpecification: body.itemSpecification,
        itemName: hasItemName ? itemName : null,
        uomId: body.uomId ?? null,
        mainGroupId: body.mainGroupId ?? null,
      });
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'item', entityId: id,
        entityLabel: `${body.itemCode} — ${itemDesc}`, before, after: { ...body, propagated },
      });
      return didLink;
    });

    invalidateItemCache();
    if (linked) invalidateLookupCache();
    kickReorderIndentCheck('REORDER_LEVEL_CHANGE', [id], req.user!.id);
    sendOk(res, await queryOne(`${ITEM_SELECT} WHERE i.id = $1`, [id]));
  }),
);

/* ── PATCH /items/:id/planning — update planning thresholds ─────────────────── */

const planningSchema = z.object({
  minStock: z.union([z.number(), z.string()]).nullable().optional(),
  maxStock: z.union([z.number(), z.string()]).nullable().optional(),
  reorderLevel: z.union([z.number(), z.string()]).nullable().optional(),
  reorderQty: z.union([z.number(), z.string()]).nullable().optional(),
}).refine((data) => {
  if (data.minStock != null && data.minStock !== '' && data.maxStock != null && data.maxStock !== '') {
    return Number(data.minStock) <= Number(data.maxStock);
  }
  return true;
}, {
  message: 'Minimum stock cannot exceed maximum stock.',
  path: ['minStock'],
});

router.patch(
  '/:id/planning',
  requirePermission('item.edit'),
  validateBody(planningSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as z.infer<typeof planningSchema>;
    const before = await queryOne<Record<string, unknown>>('SELECT * FROM items WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!before) throw NotFoundError('Item');

    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE items
            SET min_stock = CASE WHEN $1::boolean THEN $2 ELSE min_stock END,
                max_stock = CASE WHEN $3::boolean THEN $4 ELSE max_stock END,
                reorder_level = CASE WHEN $5::boolean THEN $6 ELSE reorder_level END,
                reorder_qty = CASE WHEN $7::boolean THEN $8 ELSE reorder_qty END,
                updated_by = $9, updated_at = now()
          WHERE id = $10`,
        [
          body.minStock !== undefined, numOrNull(body.minStock),
          body.maxStock !== undefined, numOrNull(body.maxStock),
          body.reorderLevel !== undefined, numOrNull(body.reorderLevel),
          body.reorderQty !== undefined, numOrNull(body.reorderQty),
          req.user!.id,
          id,
        ],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'item', entityId: id,
        entityLabel: `${before.item_code} planning thresholds`, before, after: body,
      });
    });

    invalidateItemCache();
    kickReorderIndentCheck('REORDER_LEVEL_CHANGE', [id], req.user!.id);
    sendOk(res, await queryOne(`${ITEM_SELECT} WHERE i.id = $1`, [id]));
  }),
);

/* ── POST /items/classify-imported — historical audit & Col X sheet sync ────── */
router.post(
  '/classify-imported',
  requirePermission('item.edit'),
  asyncHandler(async (req, res) => {
    const syncSheet = req.body?.syncSheet !== false;
    const importedCodesMap = await fetchImportedMasterCodesFromSheet().catch(() => undefined);
    const classification = await classifyAndUpdateImportedItems({ importedCodesMap, applyToDb: true });
    let sheetSync = null;
    if (syncSheet) {
      sheetSync = await syncImportedItemsColXToSheet();
    }
    invalidateItemCache();
    sendOk(res, { classification, sheetSync });
  }),
);

/* ── DELETE /items/:id ──────────────────────────────────────────────────────── */

router.delete(
  '/:id',
  requirePermission('item.delete'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const before = await queryOne<{ item_code: string; item_description: string }>(
      'SELECT * FROM items WHERE id = $1 AND deleted_at IS NULL', [id],
    );
    if (!before) throw NotFoundError('Item');

    const usage = await queryOne<{ indent_lines: string; po_lines: string; grn_lines: string }>(
      `SELECT (SELECT COUNT(*) FROM purchase_indent_lines WHERE item_id = $1) AS indent_lines,
              (SELECT COUNT(*) FROM purchase_order_lines  WHERE item_id = $1) AS po_lines,
              (SELECT COUNT(*) FROM grn_lines             WHERE item_id = $1) AS grn_lines`,
      [id],
    );
    const refs =
      Number(usage?.indent_lines ?? 0) + Number(usage?.po_lines ?? 0) + Number(usage?.grn_lines ?? 0);

    const result = await withTransaction(async (tx) => {
      if (refs > 0) {
        await tx.query(
          'UPDATE items SET is_active = FALSE, updated_at = now(), updated_by = $2 WHERE id = $1',
          [id, req.user!.id],
        );
        await auditIn(tx, {
          actor: actorFrom(req), action: 'UPDATE', entity: 'item', entityId: id,
          entityLabel: before.item_code, before,
          message: `Deactivated instead of deleted — ${refs} linked transaction line(s)`,
        });
        return {
          deleted: false,
          message:
            `${before.item_code} appears on ${usage?.indent_lines} indent line(s), ${usage?.po_lines} PO line(s) ` +
            `and ${usage?.grn_lines} GRN line(s), so it has been deactivated rather than deleted. ` +
            `Transaction history is preserved and the item no longer appears in dropdowns.`,
        };
      }
      await tx.query(
        'UPDATE items SET deleted_at = now(), is_active = FALSE, updated_by = $2 WHERE id = $1',
        [id, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'DELETE', entity: 'item', entityId: id,
        entityLabel: before.item_code, before,
      });
      return { deleted: true, message: `${before.item_code} has been deleted.` };
    });

    invalidateItemCache();
    sendOk(res, result);
  }),
);

export default router;
