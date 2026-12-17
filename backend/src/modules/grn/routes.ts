/**
 * Goods Receipt Note — Store/Goods Receipt module (SRS §12; ADR-008; GRN reconstruction).
 *
 * TWO creation modes, matching the UI's two tabs exactly:
 *   PO      — every line traces to a purchase_order_lines row (po_line_id set).
 *             A single GRN may span MULTIPLE purchase orders; each line still
 *             resolves and locks its OWN po_line_id independently (ADR-005), so
 *             traceability is per-line, never lost by consolidation. All lines
 *             on one GRN must resolve to the SAME supplier — a GRN never mixes
 *             suppliers (see `assertSingleSupplier`).
 *   DIRECT  — no purchase order at all. Every line carries only item_id; the
 *             item's own Item Master snapshot (code/description/specification/
 *             UOM) is taken server-side, never trusted from the client.
 *
 * Quantities are validated against the outstanding PO balance under a row lock
 * exactly as before (`lockPoLineBalance` / `assertGrnReceiptAllowed` in
 * domain/quantities.ts — unchanged, reused as-is), so two concurrent receipts
 * against the same pending quantity still cannot both succeed. Posting a GRN
 * transactionally recomputes the status of EVERY purchase order the GRN
 * touched (there can be more than one now), not just a single `po.id`.
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { withPdfPage } from '../../core/pdf.js';
import { query, queryOne, execute, withTransaction, txQuery, txQueryOne, SqlBuilder, type Queryable } from '../../db/index.js';
import { sendDocumentHtml, sendDocumentPdf, sendDocumentXlsx } from '../documents/routes.js'; // p2-docs
import { renderLabelSheetHtml, type LabelData } from './label-document.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, resolveSort, offsetOf, idParam, csvArray, csvIdArray, attachmentDisposition,
} from '../../core/http.js';
import { NotFoundError, BusinessRuleError, ValidationError, AuthorizationError } from '../../core/errors.js';
import { assertDateInFinancialYear } from '../../domain/financial-year.js';
import { requireAnyPermission, requirePermission, hasPermission } from '../../auth/middleware.js';
import { audit, auditIn, actorFrom } from '../../core/audit.js';
import { syncGrnPostToLogbookAndFms } from '../qc/logbook-fms-sync.js';
import { kickImportedItemsSync } from '../imported-items/sync.js';
import { kickReorderIndentCheck } from '../../domain/reorder-indent.js';
import { setHistoryReason } from '../../core/actor-context.js';
import { amendReasonProblem, diffFields, diffLines } from '../../core/line-diff.js';
import {
  grnLineSnapshots, grnHeaderSnapshot, voidPostedGrnLine, assertLotKeepsIssued, GRN_LINE_FIELDS, GRN_HEADER_FIELDS,
  type VoidedLineEffect,
} from './amend.js';
import { idempotent } from '../../core/idempotency.js';
import {
  nextDocumentNumber, dateStamp, timeStamp, toDateOnly,
  findLookupIdByToken, CATEGORY_PREFIXES, purchaseOrderSeries, groupBySeries, describeSeriesGroup, inheritedTypeId,
  seriesOfDocumentNo, tryResolveCategoryToken, resolveCategoryTokenFromItems, type SeriesGroup, type CategoryToken,
} from '../../domain/numbering.js';
import { assertGrnTransition, assertGrnEditable, assertNotAlready, statusLabel, type GrnStatus } from '../../domain/status.js';
import {
  lockPoLineBalance, assertGrnReceiptAllowed, recomputePoStatus, type PoLineBalance,
  ExcessGate, excessAllowed, financialYearsOf, OVER_RECEIPT_SETTING, type ExcessLine, type ExcessRecord, type QtyExcess,
} from '../../domain/quantities.js';
import { toQty, toRate, dec, distributeQty } from '../../domain/money.js';
import {
  grnEffectiveRateSql, grnLineSubtotalSql, grnLineGstAmountSql, grnLineTotalSql,
} from '../../domain/grn-value.js';
import { grnLineIndentSourcesSql } from '../../domain/grn-indent-sources.js';
import { lineQtySchema, optionalQtySchema, itemUnitCodes, assertWholeUnitQuantities } from '../../domain/quantity-input.js';
import { expectedUpdatedAtSchema, assertUnchangedSince } from '../../domain/edit-version.js';
import {
  inwardGrnLine, reverseGrnLine, adjustGrnLineStock, hasRequisitionConsumption, usableQtyOf,
  stockReceivedByGrnLine, assertGrnCancelCovered, type GrnLineForStock,
} from '../../domain/stock.js';
import {
  OPEN_QC_STATUSES, PASSED_QC_STATUSES, isOpenQcStatus, qcStatusLabel, refreshGrnQcStatus, closeOpenInspections,
} from '../../domain/qc.js';
import { itemLineScope } from '../../domain/item-scope.js';
import { docTotalsByUom, openPendingGstSql, openPendingTotalSql, poLineOverdueSql, totalsByUom, type UomTotal } from '../../domain/pending.js';
import {
  decideLineQc, isRefusal, waiverKey, QC_WAIVER_PERMISSION, type LineQcDecision, type PriorWaiver,
} from '../../domain/grn-qc-rule.js';
import { closeLineReceipt, reopenLineReceipt, RECEIPT_CLOSE_PERMISSION } from '../../domain/grn-receipt-close.js';
import { addContains, containsText, fyFilter, addFyFilter } from '../../domain/list-filters.js';

const router = Router();

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const numLike = z.union([z.number(), z.string()]);
const nullableNum = numLike.nullable().optional();

/**
 * Upper bounds for physical label printing.
 *
 * "No. of labels" is typed by hand on a GRN line, and the label routes build
 * one label object per unit of it. A live line held 6,876,867,979 (a phone
 * number, by the look of it) — asking for that lot's labels made the server
 * try to build that many in memory, which freezes every user and then takes
 * the whole backend down with an out-of-memory crash. Nothing legitimate comes
 * near these limits (the largest real value is 15).
 */
const MAX_LABELS_PER_LOT = 500;
const MAX_LABELS_PER_PRINT = 2000;
const labelCountSchema = nullableNum.refine(
  (v) => v == null || v === '' || (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= MAX_LABELS_PER_LOT),
  `No. of labels must be a whole number from 0 to ${MAX_LABELS_PER_LOT}.`,
);

/* ── List ───────────────────────────────────────────────────────────────────── */

const SORTABLE: Record<string, string> = {
  grnNo: 'g.grn_no',
  grnDate: 'g.grn_date',
  financialYear: 'g.financial_year',
  status: 'g.status',
  supplier: 's.supplier_name',
  poNo: 'p.po_no',
  invoiceNo: 'g.invoice_no',
  invoiceDate: 'g.invoice_date',
  createdAt: 'g.created_at',
};

/** The list's query; its Export accepts exactly the same (io/datasets.ts). */
export const listSchema = listQuerySchema.extend({
  status: csvArray,
  qcStatus: csvArray,
  supplierId: csvIdArray,
  poId: csvIdArray,
  itemId: csvIdArray,
  userId: csvIdArray,
  requesterUserId: csvIdArray,
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  mainGroupId: csvIdArray,
  subMainGroupId: csvIdArray,
  itemTypeId: csvIdArray,
  hodId: csvIdArray,
  mode: z.enum(['PO', 'DIRECT']).optional(),
  grnTypeId: csvIdArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  /** Owner, 2-Dec (common filters): GRN number contains. */
  docNo: containsText,
  /** p8: financial year(s) of the GRN ('2026-27'); numbers restart every 1 April. */
  fy: fyFilter,
  /** p17: unit(s) of measure: receipts with a line in these units, their tiles those lines only. */
  uomId: csvIdArray,
});

/** The list's filters (paging and sort aside): what the GRN KPIs count by, too. */
export type GrnListFilter = Omit<z.infer<typeof listSchema>, 'page' | 'pageSize' | 'sortBy' | 'sortDir'>;

/**
 * The receipt lines the list's item-level filters select (item, department, cost centre,
 * groups, type, HOD), as a condition on `line`; '' when none is set (domain/item-scope.ts).
 * The list, its total tiles, its lines export and the GRN KPIs and charts all use it.
 */
export const grnLineScope = (q: GrnListFilter, b: SqlBuilder, line: string): string => itemLineScope(q, b, line);

// A GRN's PO reference is now nullable and possibly plural (multi-PO), so the
// list join is LEFT — an INNER join would silently drop every Direct GRN and
// every multi-PO GRN whose header `po_id` was left NULL.
export const GRN_FROM = `
  FROM grn_headers g
  LEFT JOIN purchase_order_headers p ON p.id = g.po_id
  JOIN suppliers s ON s.id = g.supplier_id
  LEFT JOIN lookups gt ON gt.id = g.grn_type_id`;

export function buildGrnFilter(q: GrnListFilter, opts?: { includeCancelled?: boolean }): SqlBuilder {
  const b = new SqlBuilder();
  b.addIn('g.status', q.status);
  // Cancelled GRNs belong strictly to the Cancelled tab/view, never active register lists, KPIs or default exports.
  if (!opts?.includeCancelled && !q.status?.length) {
    b.addRaw("g.status <> 'CANCELLED'");
  }
  b.addIn('g.qc_status', q.qcStatus);
  b.addIn('g.supplier_id', q.supplierId);
  // poId is matched below through the header OR the lines: a plain header match here
  // ANDed with it dropped every multi-PO GRN whose header po_id is NULL.
  b.addIn('g.received_by_user_id', q.userId);
  b.addIn('g.requester_user_id', q.requesterUserId);
  b.addIn('g.grn_type_id', q.grnTypeId);
  b.add('g.grn_date >= ?', q.dateFrom);
  b.add('g.grn_date <= ?', q.dateTo);
  addContains(b, 'g.grn_no', q.docNo);
  addFyFilter(b, 'g.financial_year', q.fy);
  // The item-level filters the dashboard and GRN Analysis pass name receipt lines: a
  // receipt is listed when one of its lines satisfies them all (grnLineScope).
  // A line removed by an amendment (migration 147, voided_at) is no receipt line: it never
  // selects its GRN by item, PO, mode or text.
  const scope = grnLineScope(q, b, 'l');
  if (scope) b.addRaw(`EXISTS (SELECT 1 FROM grn_lines l WHERE l.grn_id = g.id AND l.voided_at IS NULL AND ${scope})`);
  if (q.mode === 'DIRECT') {
    b.addRaw('NOT EXISTS (SELECT 1 FROM grn_lines l WHERE l.grn_id = g.id AND l.po_line_id IS NOT NULL AND l.voided_at IS NULL)');
  } else if (q.mode === 'PO') {
    b.addRaw('EXISTS (SELECT 1 FROM grn_lines l WHERE l.grn_id = g.id AND l.po_line_id IS NOT NULL AND l.voided_at IS NULL)');
  }
  if (q.poId && q.poId.length > 0) {
    // A multi-PO GRN's header po_id may be NULL even though one of its lines
    // belongs to the requested PO — search through the lines too.
    const p = b.push(q.poId);
    b.addRaw(
      `(g.po_id = ANY(${p}) OR EXISTS (SELECT 1 FROM grn_lines l JOIN purchase_order_lines pol ` +
      `ON pol.id = l.po_line_id WHERE l.grn_id = g.id AND l.voided_at IS NULL AND pol.po_id = ANY(${p})))`,
    );
  }
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(g.grn_no) LIKE ${p} OR lower(COALESCE(p.po_no,'')) LIKE ${p} OR lower(s.supplier_name) LIKE ${p} ` +
      `OR lower(g.challan_no) LIKE ${p} OR lower(g.invoice_no) LIKE ${p} OR lower(g.lr_no) LIKE ${p} ` +
      `OR EXISTS (SELECT 1 FROM grn_lines l WHERE l.grn_id = g.id AND l.voided_at IS NULL ` +
      `AND (lower(l.item_code) LIKE ${p} OR lower(l.item_description) LIKE ${p} OR lower(l.batch_no) LIKE ${p} ` +
      `OR lower(l.receipt_location) LIKE ${p})) ` +
      `OR EXISTS (SELECT 1 FROM grn_lines l JOIN purchase_order_lines pol ON pol.id = l.po_line_id ` +
      `JOIN purchase_order_headers poh ON poh.id = pol.po_id WHERE l.grn_id = g.id AND l.voided_at IS NULL AND lower(poh.po_no) LIKE ${p}) ` +
      `OR EXISTS (SELECT 1 FROM grn_lines l JOIN po_indent_sources pis ON pis.po_line_id = l.po_line_id ` +
      `JOIN purchase_indent_headers ih ON ih.id = pis.indent_id WHERE l.grn_id = g.id AND l.voided_at IS NULL AND lower(ih.indent_no) LIKE ${p}))`,
    );
  }
  return b;
}

export interface GrnListTotals {
  grn_count: string;
  line_count: string;
  total_qty: string;
  total_amount: string;
  pending_qc_count: string;
  qc_passed_count: string;
  qc_failed_count: string;
  /** p17: the received quantity per unit of measure (qty), largest first: total_qty adds every unit together. */
  byUom: UomTotal[];
  /** True when an item-level filter narrowed the sums to its lines (rows still show whole receipts). */
  lineScoped: boolean;
}

/**
 * The list's total tiles, which the GRN KPI cards read too (analytics), so a card shows
 * exactly the tile of the list it opens. Quantity and value add up the lines grnLineScope
 * selects: every line of the listed receipts, or under an item-level filter only its lines.
 */
/** A constant code list as SQL literals (only ever fed the fixed QC code lists). */
const sqlCodes = (codes: readonly string[]): string => codes.map((c) => `'${c.replace(/'/g, "''")}'`).join(', ');

export async function grnListTotals(q: GrnListFilter): Promise<GrnListTotals> {
  const b = buildGrnFilter(q);
  const scope = grnLineScope(q, b, 'gl');
  const row = await queryOne<Omit<GrnListTotals, 'lineScoped' | 'byUom'>>(
    `SELECT
       COUNT(DISTINCT g.id) AS grn_count,
       COUNT(gl.id) AS line_count,
       COALESCE(SUM(gl.grn_qty), 0) AS total_qty,
       COALESCE(SUM(${grnLineTotalSql('gl', 'pol')}), 0) AS total_amount,
       -- The real QC codes (migration 021's CHECK, domain/qc.ts): 'PENDING', 'PASSED' and
       -- 'FAILED' are never stored, so tiles counting them read 0 on every screen (A7 F10).
       COUNT(DISTINCT CASE WHEN g.qc_status IN (${sqlCodes(OPEN_QC_STATUSES)}) THEN g.id END) AS pending_qc_count,
       COUNT(DISTINCT CASE WHEN g.qc_status IN (${sqlCodes(PASSED_QC_STATUSES)}) THEN g.id END) AS qc_passed_count,
       COUNT(DISTINCT CASE WHEN g.qc_status = 'QC_FAILED' THEN g.id END) AS qc_failed_count
     ${GRN_FROM}
     LEFT JOIN grn_lines gl ON gl.grn_id = g.id AND gl.voided_at IS NULL${scope ? ` AND ${scope}` : ''}
     LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
     ${b.where()}`,
    b.params,
  );
  const byUom = await totalsByUom(
    'gl.uom_id', { qty: 'gl.grn_qty' },
    `${GRN_FROM} JOIN grn_lines gl ON gl.grn_id = g.id AND gl.voided_at IS NULL${scope ? ` AND ${scope}` : ''} ${b.where()}`,
    b.params,
  );
  return {
    grn_count: '0', line_count: '0', total_qty: '0', total_amount: '0',
    pending_qc_count: '0', qc_passed_count: '0', qc_failed_count: '0', ...row, byUom, lineScoped: Boolean(scope),
  };
}

router.get(
  '/',
  requirePermission('grn.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = buildGrnFilter(q);

    const totalRow = await queryOne<{ n: string }>(`SELECT COUNT(*) AS n ${GRN_FROM} ${b.where()}`, b.params);
    const total = Number(totalRow?.n ?? 0);

    const order = resolveSort(q, SORTABLE, 'grnDate');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const rows = await query(
      `SELECT g.id, g.grn_no, g.financial_year, g.grn_date, g.grn_time, g.status, g.qc_status, g.invoice_no, g.invoice_date,
              g.challan_no, g.challan_date, g.vehicle_no, g.transporter_name, g.lr_no, g.remarks, g.posted_at,
              g.cancelled_at, g.cancel_reason, uc.employee_name AS cancelled_by_name,
              g.grn_type_id, gt.name AS grn_type_name,
              g.po_id, p.po_no, p.financial_year AS po_financial_year, p.po_date, p.status AS po_status,
              g.supplier_id, s.supplier_name, s.supplier_code,
              u.employee_name AS received_by_name,
              g.requester_user_id,
              COALESCE(u_req.employee_name, g.requester_name) AS requester_name,
              agg.line_count, agg.total_qty,
              COALESCE(agg.total_qty, 0) AS physical_qty,
              COALESCE(agg.accepted_qty, 0) AS accepted_qty,
              COALESCE(agg.rejected_qty, 0) AS rejected_qty,
              COALESCE(agg.hold_qty, 0) AS hold_qty,
              COALESCE(agg.rework_qty, 0) AS rework_qty,
              COALESCE(agg.pending_qc_qty, 0) AS pending_qc_qty,
              COALESCE(agg.usable_qty, 0) AS usable_qty,
              agg.total_amount, agg.items_summary,
              (EXISTS (SELECT 1 FROM grn_lines l WHERE l.grn_id = g.id AND l.po_line_id IS NOT NULL)) AS is_po_based,
              -- p8: a PO of another FY than the GRN's carries its FY, so two POs with one number stay two.
              (SELECT string_agg(DISTINCT poh.po_no || CASE WHEN poh.financial_year <> g.financial_year
                                   THEN ' (FY ' || poh.financial_year || ')' ELSE '' END, ', ')
                 FROM grn_lines l JOIN purchase_order_lines pol ON pol.id = l.po_line_id
                 JOIN purchase_order_headers poh ON poh.id = pol.po_id
                WHERE l.grn_id = g.id AND l.voided_at IS NULL) AS po_numbers
         ${GRN_FROM}
         LEFT JOIN users u ON u.id = g.received_by_user_id
         LEFT JOIN users u_req ON u_req.id = g.requester_user_id
         LEFT JOIN users uc ON uc.id = g.cancelled_by
         LEFT JOIN (
           SELECT gl.grn_id, COUNT(*)::int AS line_count,
                  SUM(gl.grn_qty) AS total_qty,
                  SUM(
                    CASE
                      WHEN gh_inner.status <> 'POSTED' THEN 0
                      WHEN COALESCE(gl.qc_required, FALSE) = FALSE AND qi.id IS NULL THEN gl.grn_qty
                      WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.accepted_qty, qi.accepted_qty, 0)
                      ELSE 0
                    END
                  ) AS accepted_qty,
                  SUM(
                    CASE
                      WHEN gh_inner.status <> 'POSTED' THEN 0
                      WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.rejected_qty, qi.rejected_qty, 0)
                      WHEN qi.status = 'QC_FAILED' THEN COALESCE(NULLIF(gl.rejected_qty, 0), NULLIF(qi.rejected_qty, 0), gl.grn_qty)
                      WHEN qi.status IN ('REWORK', 'ON_HOLD') THEN COALESCE(qi.rejected_qty, 0)
                      ELSE 0
                    END
                  ) AS rejected_qty,
                  SUM(
                    CASE
                      WHEN gh_inner.status = 'POSTED' AND qi.status = 'ON_HOLD'
                      THEN CASE WHEN COALESCE(qi.hold_qty, 0) > 0 THEN qi.hold_qty ELSE GREATEST(0, gl.grn_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.rework_qty, 0)) END
                      ELSE 0
                    END
                  ) AS hold_qty,
                  SUM(
                    CASE
                      WHEN gh_inner.status = 'POSTED' AND qi.status = 'REWORK'
                      THEN CASE WHEN COALESCE(qi.rework_qty, 0) > 0 THEN qi.rework_qty ELSE GREATEST(0, gl.grn_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.hold_qty, 0)) END
                      ELSE 0
                    END
                  ) AS rework_qty,
                  SUM(
                    CASE
                      WHEN gh_inner.status = 'POSTED'
                       AND (COALESCE(gl.qc_required, FALSE) = TRUE OR qi.id IS NOT NULL)
                       AND COALESCE(qi.status, 'PENDING_QC') IN ('PENDING_QC', 'QC_IN_PROGRESS')
                      THEN gl.grn_qty
                      ELSE 0
                    END
                  ) AS pending_qc_qty,
                  SUM(
                    CASE
                      WHEN gh_inner.status <> 'POSTED' THEN 0
                      WHEN COALESCE(gl.qc_required, FALSE) = FALSE AND qi.id IS NULL THEN gl.grn_qty
                      WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.accepted_qty, qi.accepted_qty, 0)
                      ELSE 0
                    END
                  ) AS usable_qty,
                  SUM(${grnLineTotalSql('gl', 'pol')}) AS total_amount,
                  string_agg(gl.item_code || ' — ' || gl.item_description || ' (' || ROUND(gl.grn_qty, 4)::text || COALESCE(' ' || lu.code, '') || ')', '; ' ORDER BY gl.line_no, gl.id) AS items_summary
             FROM grn_lines gl
             JOIN grn_headers gh_inner ON gh_inner.id = gl.grn_id
             LEFT JOIN LATERAL (
               SELECT q.id, q.status, q.accepted_qty, q.rejected_qty, q.hold_qty, q.rework_qty
                 FROM qc_inspections q WHERE q.grn_line_id = gl.id ORDER BY q.id DESC LIMIT 1
             ) qi ON TRUE
             LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
             LEFT JOIN lookups lu ON lu.id = gl.uom_id
            WHERE gl.voided_at IS NULL
            GROUP BY gl.grn_id
         ) agg ON agg.grn_id = g.id
         ${b.where()}
        ORDER BY ${order}, g.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    // p17: each row's received quantity per unit of measure (uom_totals: qty); under a unit
    // filter only the lines in those units, as in the list's tiles.
    const ids = rows.map((r) => Number(r.id));
    const unit = q.uomId?.length ? ' AND gl.uom_id = ANY($2)' : '';
    const rowUom = ids.length === 0 ? new Map<number, UomTotal[]>() : await docTotalsByUom(
      'gl.grn_id', 'gl.uom_id', { qty: 'gl.grn_qty' },
      `FROM grn_lines gl WHERE gl.grn_id = ANY($1) AND gl.voided_at IS NULL${unit}`, unit ? [ids, q.uomId] : [ids],
    );
    for (const r of rows) r.uom_totals = rowUom.get(Number(r.id)) ?? [];

    const cb = buildGrnFilter({ ...q, status: undefined }, { includeCancelled: true });
    const counts = await query<{ status: string; n: string }>(
      `SELECT g.status, COUNT(*) AS n ${GRN_FROM} ${cb.where()} GROUP BY g.status`,
      cb.params,
    );

    const totalsRow = await grnListTotals(q);

    // The QC tiles count the codes the GRN really stores (migration 021's CHECK).
    // They counted 'PENDING', 'PASSED' and 'FAILED', which no row ever holds, so
    // all three read 0 on every screen (A7 F10). Pending QC is everything still
    // held for inspection, QC Passed includes acceptance with deviation.
    const qb = buildGrnFilter(q);
    const qcCounts = await query<{ qc_status: string; n: string }>(
      `SELECT g.qc_status, COUNT(*) AS n ${GRN_FROM} ${qb.where()} GROUP BY g.qc_status`,
      qb.params,
    );
    const qcStatusCounts: Record<string, number> = Object.fromEntries(qcCounts.map((c) => [c.qc_status, Number(c.n)]));
    const countOf = (codes: readonly string[]) => codes.reduce((n, code) => n + (qcStatusCounts[code] ?? 0), 0);

    sendPage(res, rows, total, q.page, q.pageSize, {
      statusCounts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
      totals: {
        grnCount: Number(totalsRow.grn_count ?? total),
        lineCount: Number(totalsRow.line_count),
        totalQty: Number(totalsRow.total_qty),
        totalAmount: Number(totalsRow.total_amount),
        pendingQcCount: countOf(OPEN_QC_STATUSES),
        qcPassedCount: countOf(PASSED_QC_STATUSES),
        qcFailedCount: countOf(['QC_FAILED']),
        qcStatusCounts,
        byUom: totalsRow.byUom,
        lineScoped: totalsRow.lineScoped,
      },
    });
  }),
);

/* ── GET /grn/po-items — the "PO ITEMS" picker (search across ALL open POs) ─── */

const poItemsQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  supplierId: csvIdArray,
  poId: csvIdArray,
  poTypeId: csvIdArray,
  itemId: csvIdArray,
  userId: csvIdArray,
  departmentId: csvIdArray,
  costCentreId: csvIdArray,
  hodId: csvIdArray,
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  view: z.enum(['pending', 'all']).default('pending'),
  limit: z.coerce.number().int().min(1).max(25000).default(200),
  /** Owner, 2-Dec (common filters, Material to receive): PO number and item code / description contain. */
  docNo: containsText,
  itemText: containsText,
  sortBy: z.enum(['poDate', 'poNo', 'supplierName', 'itemCode', 'pendingQty', 'ageDays']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
  /** p8: financial year(s) of the PO. */
  fy: fyFilter,
  /** p17: the line's unit(s) of measure (the UOM master's ids). */
  uomId: csvIdArray,
  /** p17: lines still to be received past their GRN due date (domain/pending.ts). */
  overdue: z.enum(['true', 'false']).optional(),
});

/** The WHERE of the PO ITEMS list and of its totals (same filters; v = v_po_line_balance, s = suppliers). */
function poItemsFilter(f: z.infer<typeof poItemsQuerySchema>): SqlBuilder {
    const b = new SqlBuilder();

    // A DRAFT PO has never been issued — it must not appear as receivable even
    // though its lines otherwise look "pending" (po_qty > received_qty).
    b.addRaw("v.po_status <> 'DRAFT'");
    // p17: pending is the Pending PO rule (open_pending_qty, migration 031): an issued, open
    // order (OPEN or PARTIALLY_RECEIVED), the line not closed, quantity outstanding. It read
    // is_receivable, which also took a line left open on a COMPLETED order.
    if (f.view === 'pending') b.addRaw('v.open_pending_qty > 0');
    if (f.overdue === 'true') b.addRaw(poLineOverdueSql('v'));
    b.addIn('v.uom_id', f.uomId);
    b.addIn('v.supplier_id', f.supplierId);
    b.addIn('v.po_id', f.poId);
    if (f.poTypeId && f.poTypeId.length > 0) {
      // The "Indent type" filter (param kept): the PO's Indent Type, else an older PO's legacy PO type.
      const p = b.push(f.poTypeId);
      b.addRaw(`(v.indent_type_id = ANY(${p}) OR (v.indent_type_id IS NULL AND v.po_type_id = ANY(${p})))`);
    }
    b.addIn('v.item_id', f.itemId);
    b.add('v.po_date >= ?', f.dateFrom);
    b.add('v.po_date <= ?', f.dateTo);
    addContains(b, 'v.po_no', f.docNo);
    addContains(b, ['v.item_code', 'v.item_description'], f.itemText);
    addFyFilter(b, 'zolex_fy_label(v.po_date)', f.fy);

    if (f.userId && f.userId.length > 0) {
      const p = b.push(f.userId);
      b.addRaw(`EXISTS (SELECT 1 FROM purchase_order_headers poh WHERE poh.id = v.po_id AND poh.created_by = ANY(${p}))`);
    }
    if (f.departmentId && f.departmentId.length > 0) {
      const p = b.push(f.departmentId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i WHERE i.id = v.item_id AND i.department_id = ANY(${p}))`);
    }
    if (f.costCentreId && f.costCentreId.length > 0) {
      const p = b.push(f.costCentreId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i WHERE i.id = v.item_id AND i.cost_centre_id = ANY(${p}))`);
    }
    if (f.hodId && f.hodId.length > 0) {
      const p = b.push(f.hodId);
      b.addRaw(`EXISTS (SELECT 1 FROM items i JOIN lookups d ON d.id = i.department_id WHERE i.id = v.item_id AND (d.extra->>'hodUserId')::bigint = ANY(${p}))`);
    }

    if (f.search) {
      const p = b.push(`%${f.search.toLowerCase()}%`);
      b.addRaw(
        `(lower(v.po_no) LIKE ${p} OR lower(s.supplier_name) LIKE ${p} ` +
        `OR lower(v.item_code) LIKE ${p} OR lower(v.item_description) LIKE ${p})`,
      );
    }
    return b;
}

router.get(
  '/po-items',
  requirePermission('grn.create'),
  validateQuery(poItemsQuerySchema),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<z.infer<typeof poItemsQuerySchema>>(res);
    const b = poItemsFilter(f);
    const lim = b.push(f.limit);

    const PO_ITEM_SORT: Record<NonNullable<typeof f.sortBy>, string> = {
      poDate: 'v.po_date',
      poNo: 'v.po_no',
      supplierName: 's.supplier_name',
      itemCode: 'v.item_code',
      pendingQty: 'v.pending_grn_qty',
      ageDays: 'v.age_days',
    };
    const poItemOrder = `${PO_ITEM_SORT[f.sortBy ?? 'poDate']} ${f.sortDir === 'asc' ? 'ASC' : 'DESC'}`;

    const rows = await query(
      `SELECT v.po_line_id, v.po_id, v.po_no, poh.financial_year AS po_financial_year, v.po_date, v.po_status,
              v.supplier_id, s.supplier_name, s.supplier_code,
              v.po_type_id, v.indent_type_id, COALESCE(pit.name, pt.name) AS po_type_name,
              v.item_id, v.item_code, v.item_description, v.item_specification,
              v.uom_id, u.code AS uom_code, u.name AS uom_name,
              -- The item's own unit decides whole-number entry (lines F15), not the PO line's copy.
              iu.code AS item_uom_code,
              v.po_qty, v.received_qty, v.pending_grn_qty, v.open_pending_qty, v.open_pending_amount,
              v.gross_received_qty, v.qc_accepted_qty, v.qc_rejected_qty, v.qc_hold_qty,
              v.qc_pending_qty, v.replacement_received_qty,
              ${openPendingGstSql('v')} AS open_pending_gst_amount,
              ${openPendingTotalSql('v')} AS open_pending_total_amount,
              v.rate, v.discount_pct, v.final_rate, v.amount,
              v.gst_pct, v.gst_amount,
              v.line_status, v.is_receivable, v.delivery_date, v.age_days,
              -- p17: the GRN due date (v_po_line_due) and whether the line is overdue against it.
              pd.due_date, pd.due_date_source, ${poLineOverdueSql('v')} AS overdue,
              v.is_closed, pol.closed_reason, pol.receipt_closed_at, rcu.employee_name AS receipt_closed_by_name,
              poh.remarks AS po_remarks,
              COALESCE(pol.remarks, '') AS line_remarks,
              COALESCE(i.qc_required, FALSE) AS qc_required,
              (SELECT string_agg(DISTINCT ih.indent_no, ', ' ORDER BY ih.indent_no)
                 FROM po_indent_sources pis JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
                WHERE pis.po_line_id = v.po_line_id) AS indent_no,
              poh.requester_user_id AS po_requester_user_id,
              COALESCE(
                (SELECT string_agg(DISTINCT ru.employee_name, ', ' ORDER BY ru.employee_name)
                   FROM po_indent_sources pis
                   JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
                   JOIN users ru ON ru.id = ih.requested_by_user_id
                  WHERE pis.po_line_id = v.po_line_id),
                poh.requester_name
              ) AS requested_by_name
         FROM v_po_line_balance v
         JOIN suppliers s ON s.id = v.supplier_id
         LEFT JOIN items i ON i.id = v.item_id
         LEFT JOIN purchase_order_headers poh ON poh.id = v.po_id
         LEFT JOIN purchase_order_lines pol ON pol.id = v.po_line_id
         LEFT JOIN users rcu ON rcu.id = pol.receipt_closed_by
         LEFT JOIN lookups pt ON pt.id = v.po_type_id
         LEFT JOIN lookups pit ON pit.id = v.indent_type_id
         LEFT JOIN lookups u ON u.id = v.uom_id
         LEFT JOIN lookups iu ON iu.id = i.uom_id
         LEFT JOIN v_po_line_due pd ON pd.po_line_id = v.po_line_id
         ${b.where()}
        ORDER BY ${poItemOrder}, v.po_no, v.line_no
        LIMIT ${lim}`,
      b.params,
    );
    sendOk(res, rows);
  }),
);

/* p12 (owner: correct Pending GRN everywhere): the totals of the PO ITEMS list over EVERY matching line (the list
 * itself returns at most 500): purchase orders, lines, pending quantity (v_po_line_balance), its estimated value
 * (pending x line amount / PO qty, as the page computed it) and suppliers. */
router.get(
  '/po-items/totals',
  requirePermission('grn.create'),
  validateQuery(poItemsQuerySchema),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<z.infer<typeof poItemsQuerySchema>>(res);
    const b = poItemsFilter(f);
    // p17: pending adds up open_pending_qty (a cancelled or short-closed order's line, a closed
    // line, pends nothing, even in view=all), per unit of measure too (by_uom).
    const fromWhere = `FROM v_po_line_balance v JOIN suppliers s ON s.id = v.supplier_id ${b.where()}`;
    const [t] = await query(
      `SELECT count(DISTINCT v.po_id)::int AS po_count, count(*)::int AS line_count,
              COALESCE(SUM(v.open_pending_qty), 0)::text AS pending_qty,
              COALESCE(SUM(v.open_pending_amount), 0)::text AS pending_value,
              COALESCE(SUM(${openPendingGstSql('v')}), 0)::text AS pending_gst_value,
              COALESCE(SUM(${openPendingTotalSql('v')}), 0)::text AS pending_total_value,
              count(DISTINCT v.supplier_id)::int AS supplier_count,
              (count(*) FILTER (WHERE ${poLineOverdueSql('v')}))::int AS overdue_line_count
         ${fromWhere}`,
      b.params,
    );
    const byUom = await totalsByUom('v.uom_id', {
      pendingQty: 'v.open_pending_qty',
      overdueQty: `CASE WHEN ${poLineOverdueSql('v')} THEN v.open_pending_qty ELSE 0 END`,
    }, fromWhere, b.params);
    sendOk(res, { ...t, by_uom: byUom });
  }),
);

/* ── POST /grn/po-lines/:id/close-receipt | /reopen-receipt ───────────────────
 * Line-level GRN close (docs/CLOSE_LOGIC_GRN.md, domain/grn-receipt-close.ts): the rest
 * of a PO line the supplier will not deliver is closed for receipt, with a reason, by a
 * user holding po.approve; it can be reopened the same way. The order's status follows
 * (recomputePoStatus): COMPLETED only once every line is received in full or closed.
 * ──────────────────────────────────────────────────────────────────────── */

const receiptCloseSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

router.post(
  '/po-lines/:id/close-receipt',
  requirePermission(RECEIPT_CLOSE_PERMISSION),
  idempotent(),
  validateBody(receiptCloseSchema),
  asyncHandler(async (req, res) => {
    const poLineId = idParam(req);
    const { reason } = req.body as z.infer<typeof receiptCloseSchema>;
    const result = await withTransaction(async (tx) => {
      const r = await closeLineReceipt(tx, poLineId, req.user!.id, reason);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CLOSE', entity: 'purchase_order_line', entityId: r.poLineId,
        entityLabel: `${r.poNo} line ${r.lineNo} · ${r.itemCode}`,
        before: { isClosed: false, pendingQty: r.balanceQty, poStatus: r.poStatusBefore },
        after: { isClosed: true, closedQty: r.balanceQty, receivedQty: r.receivedQty, orderedQty: r.orderedQty, reason, poStatus: r.poStatus },
        message: `Receipt closed: ${r.balanceQty} of ${r.itemCode} will not be received on PO ${r.poNo}. ${reason}`,
      });
      return r;
    });
    sendOk(res, {
      ...result,
      message: `Line ${result.lineNo} of PO ${result.poNo} (${result.itemCode}) is closed for receipt: ${result.balanceQty} will not be received. `
        + `Purchase order status: ${result.poStatus.replace(/_/g, ' ').toLowerCase()}.`,
    });
  }),
);

router.post(
  '/po-lines/:id/reopen-receipt',
  requirePermission(RECEIPT_CLOSE_PERMISSION),
  idempotent(),
  validateBody(receiptCloseSchema),
  asyncHandler(async (req, res) => {
    const poLineId = idParam(req);
    const { reason } = req.body as z.infer<typeof receiptCloseSchema>;
    const result = await withTransaction(async (tx) => {
      const r = await reopenLineReceipt(tx, poLineId);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'REOPEN', entity: 'purchase_order_line', entityId: r.poLineId,
        entityLabel: `${r.poNo} line ${r.lineNo} · ${r.itemCode}`,
        before: { isClosed: true, closedReason: r.closedReason, closedAt: r.closedAt, closedBy: r.closedBy, poStatus: r.poStatusBefore },
        after: { isClosed: false, pendingQty: r.balanceQty, reason, poStatus: r.poStatus },
        message: `Receipt reopened on PO ${r.poNo} for ${r.itemCode}: ${r.balanceQty} pending again. ${reason}`,
      });
      return r;
    });
    sendOk(res, {
      poLineId: result.poLineId, poId: result.poId, poNo: result.poNo, lineNo: result.lineNo, itemCode: result.itemCode,
      orderedQty: result.orderedQty, receivedQty: result.receivedQty, balanceQty: result.balanceQty,
      poStatusBefore: result.poStatusBefore, poStatus: result.poStatus,
      message: `Line ${result.lineNo} of PO ${result.poNo} (${result.itemCode}) is open for receipt again: ${result.balanceQty} pending. `
        + `Purchase order status: ${result.poStatus.replace(/_/g, ' ').toLowerCase()}.`,
    });
  }),
);

/* ── GET /grn/eligible-suppliers — suppliers with pending/receivable PO items (GRN smart selection) ─── */

const eligibleSuppliersQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
});

router.get(
  '/eligible-suppliers',
  requirePermission('grn.create'),
  validateQuery(eligibleSuppliersQuerySchema),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<z.infer<typeof eligibleSuppliersQuerySchema>>(res);
    const b = new SqlBuilder();

    b.addRaw("v.po_status <> 'DRAFT'");
    b.addRaw('v.is_receivable = TRUE');

    if (f.search) {
      const p = b.push(`%${f.search.toLowerCase()}%`);
      b.addRaw(
        `(lower(s.supplier_name) LIKE ${p} OR lower(COALESCE(s.supplier_code, '')) LIKE ${p} ` +
        `OR lower(v.po_no) LIKE ${p} OR lower(v.item_code) LIKE ${p} OR lower(v.item_description) LIKE ${p})`,
      );
    }

    const rows = await query(
      `SELECT s.id AS supplier_id, s.supplier_name, s.supplier_code, s.city AS supplier_city,
              COUNT(DISTINCT v.po_id)::int AS open_po_count,
              COUNT(v.po_line_id)::int AS pending_item_count,
              SUM(v.pending_grn_qty)::numeric AS total_pending_qty,
              -- p8: one entry per PO, with its FY when it is not the current one (numbers restart every 1 April).
              string_agg(DISTINCT v.po_no || CASE WHEN zolex_fy_label(v.po_date) <> zolex_fy_label(CURRENT_DATE)
                           THEN ' (FY ' || zolex_fy_label(v.po_date) || ')' ELSE '' END, ', ') AS open_po_nos
         FROM v_po_line_balance v
         JOIN suppliers s ON s.id = v.supplier_id
        ${b.where()}
        GROUP BY s.id, s.supplier_name, s.supplier_code, s.city
        ORDER BY s.supplier_name ASC`,
      b.params,
    );
    sendOk(res, rows);
  }),
);

/* ── Labels (GRN reconstruction Part 3/4/5) ──────────────────────────────────
 * MLN is the permanent, unique, server-issued identity of one received GRN
 * line (Part 2). This is the store-facing screen that finds an already-issued
 * MLN and prints its physical label — it never creates a new MLN, and
 * reprinting is always the SAME barcode (Part 5: SR. NO. is just the label's
 * position within its own print batch, not a second identity).
 *
 * IMPORTANT: every one of these routes MUST be registered before `GET /:id`
 * (and the other `/:id/...` routes) below. Express matches routes in
 * registration order, and `/:id` matches ANY single path segment — so
 * `/grn/labels` would otherwise be swallowed by `/:id` (id="labels") and
 * `/grn/labels/print-view` / `/grn/labels/pdf` would be swallowed by
 * `/:id/print-view` / `/:id/pdf`, both failing idParam's integer check with a
 * 422 before ever reaching the real handler below.
 * ──────────────────────────────────────────────────────────────────────── */

const labelSearchSchema = z.object({
  search: z.string().trim().max(200).optional(), // matches MLN, GRN no, item code/description
  mlnNo: z.string().trim().max(30).optional(),
  grnId: z.coerce.number().int().positive().optional(),
  itemId: csvIdArray,
  supplierId: csvIdArray,
  poId: csvIdArray,
  batchNo: z.string().trim().max(120).optional(),
  location: z.string().trim().max(120).optional(),
  dateFrom: dateStr.optional(),
  dateTo: dateStr.optional(),
  status: z.enum(['PENDING', 'PRINTED', 'CANCELLED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  sortBy: z.enum(['issuedAt', 'mlnNo', 'grnNo', 'grnDate', 'itemCode', 'printCount']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

const LABEL_FROM = `
  FROM grn_line_mlns m
  JOIN grn_lines gl ON gl.id = m.grn_line_id AND gl.voided_at IS NULL
  JOIN grn_headers g ON g.id = m.grn_id
  JOIN suppliers s ON s.id = g.supplier_id
  LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
  LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
  LEFT JOIN lookups u ON u.id = gl.uom_id`;

function buildLabelFilter(q: z.infer<typeof labelSearchSchema>): SqlBuilder {
  const b = new SqlBuilder();
  b.add('m.grn_id = ?', q.grnId);
  b.addIn('gl.item_id', q.itemId);
  b.addIn('g.supplier_id', q.supplierId);
  b.addIn('pol.po_id', q.poId);
  b.add('m.batch_no ILIKE ?', q.batchNo ? `%${q.batchNo}%` : undefined);
  b.add('m.location ILIKE ?', q.location ? `%${q.location}%` : undefined);
  b.add('g.grn_date >= ?', q.dateFrom);
  b.add('g.grn_date <= ?', q.dateTo);
  b.add('m.mln_no ILIKE ?', q.mlnNo ? `%${q.mlnNo}%` : undefined);
  // A label's usability tracks its parent GRN's live status (Part: "cancelled
  // GRN's labels become invalid but stay traceable") — never a stored flag on
  // grn_line_mlns itself, which is never mutated once issued.
  if (q.status === 'CANCELLED') {
    b.addRaw("g.status = 'CANCELLED'");
  } else if (q.status === 'PENDING') {
    b.addRaw("g.status <> 'CANCELLED' AND m.print_count = 0");
  } else if (q.status === 'PRINTED') {
    b.addRaw("g.status <> 'CANCELLED' AND m.print_count > 0");
  }
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(m.mln_no) LIKE ${p} OR lower(g.grn_no) LIKE ${p} OR lower(gl.item_code) LIKE ${p} ` +
      `OR lower(gl.item_description) LIKE ${p} OR lower(s.supplier_name) LIKE ${p} ` +
      `OR lower(COALESCE(poh.po_no,'')) LIKE ${p})`,
    );
  }
  return b;
}

router.get(
  '/labels',
  requirePermission('grn.view'),
  validateQuery(labelSearchSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof labelSearchSchema>>(res);
    const b = buildLabelFilter(q);

    const totalRow = await queryOne<{ n: string }>(`SELECT COUNT(*) AS n ${LABEL_FROM} ${b.where()}`, b.params);
    const limit = b.push(q.pageSize);
    const offset = b.push((q.page - 1) * q.pageSize);

    const LABEL_SORT: Record<NonNullable<typeof q.sortBy>, string> = {
      issuedAt: 'm.issued_at',
      mlnNo: 'm.mln_no',
      grnNo: 'g.grn_no',
      grnDate: 'g.grn_date',
      itemCode: 'gl.item_code',
      printCount: 'm.print_count',
    };
    const labelOrder = `${LABEL_SORT[q.sortBy ?? 'issuedAt']} ${q.sortDir === 'asc' ? 'ASC' : 'DESC'}`;

    const rows = await query(
      `SELECT m.id, m.mln_no, m.sr_no, m.qty, m.batch_no, m.location, m.issued_at,
              m.print_count, m.last_printed_at,
              g.id AS grn_id, g.grn_no, g.financial_year AS grn_financial_year, g.grn_date, g.status AS grn_status,
              gl.item_id, gl.item_code, gl.item_description, gl.label_count, gl.label_allocations,
              u.code AS uom_code,
              s.supplier_name, poh.po_no, poh.financial_year AS po_financial_year
         ${LABEL_FROM}
         ${b.where()}
        ORDER BY ${labelOrder}, m.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    sendPage(res, rows, Number(totalRow?.n ?? 0), q.page, q.pageSize);
  }),
);

export function parseAllocations(raw: unknown): string[] | null {
  if (!raw) return null;
  let parsed = raw;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (Array.isArray(parsed) && parsed.length > 0) {
    return parsed.map(String);
  }
  return null;
}

/**
 * Loads full label data for a set of MLNs, in the order given, EXPANDING each
 * MLN row into its GRN line's "No. of Label" physical labels (default 1 when
 * unset). All labels for one MLN share that MLN's barcode/number — it is the
 * receipt lot's identity, not a per-label identity — but each gets its own
 * SR. NO. (e.g. 3/14) and its own share of the lot's quantity, computed via
 * `distributeQty` so the shares always sum to exactly the lot's usable qty
 * (never a naive division that drops or duplicates a remainder).
 */
async function loadLabelData(mlnIds: number[]): Promise<LabelData[]> {
  if (mlnIds.length === 0) return [];
  const rows = await query<{
    id: number; mln_no: string; qty: string; item_code: string; item_description: string;
    supplier_name: string; grn_no: string; grn_date: string; uom_code: string | null;
    label_count: string | null; label_allocations: unknown | null;
  }>(
    `SELECT m.id, m.mln_no, m.qty, gl.item_code, gl.item_description,
            s.supplier_name, g.grn_no, g.grn_date, u.code AS uom_code, gl.label_count, gl.label_allocations
       ${LABEL_FROM}
      WHERE m.id = ANY($1)`,
    [mlnIds],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ordered = mlnIds.map((id) => byId.get(id)).filter((r): r is typeof rows[number] => Boolean(r));

  // Refuse BEFORE anything is built: every label below is an object in memory.
  // The check also covers values that did not come through the GRN form (old
  // rows, the spreadsheet import), which the form's own limit cannot.
  const labelCountOf = (r: typeof rows[number]) => {
    const custom = parseAllocations(r.label_allocations);
    if (custom && custom.length > 0) {
      return custom.length;
    }
    return Math.max(1, Math.trunc(Number(r.label_count ?? 1)) || 1);
  };
  const tooMany = ordered.find((r) => labelCountOf(r) > MAX_LABELS_PER_LOT);
  if (tooMany) {
    throw BusinessRuleError(
      `${tooMany.grn_no}: item ${tooMany.item_code} (lot ${tooMany.mln_no}) is set to print ` +
      `${labelCountOf(tooMany).toLocaleString('en-IN')} labels. At most ${MAX_LABELS_PER_LOT} labels can be printed for one lot — ` +
      `open that GRN, correct "No. of labels" on the line, and print again.`,
      { grnNo: tooMany.grn_no, mlnNo: tooMany.mln_no, labelCount: labelCountOf(tooMany), limit: MAX_LABELS_PER_LOT },
    );
  }
  const total = ordered.reduce((n, r) => n + labelCountOf(r), 0);
  if (total > MAX_LABELS_PER_PRINT) {
    throw BusinessRuleError(
      `That selection would print ${total.toLocaleString('en-IN')} labels. Print at most ` +
      `${MAX_LABELS_PER_PRINT.toLocaleString('en-IN')} at a time — select fewer lots.`,
      { labels: total, limit: MAX_LABELS_PER_PRINT },
    );
  }

  const out: LabelData[] = [];
  for (const r of ordered) {
    const customAllocations = parseAllocations(r.label_allocations);
    const count = customAllocations ? customAllocations.length : labelCountOf(r);
    const portions = customAllocations ?? distributeQty(r.qty, count);
    for (let i = 0; i < count; i++) {
      out.push({
        mlnNo: r.mln_no, srNo: i + 1, totalInBatch: count,
        itemName: r.item_description, itemCode: r.item_code, supplierName: r.supplier_name,
        grnNo: r.grn_no, qty: qtyStr(portions[i]!), uomCode: r.uom_code, date: toDateOnly(r.grn_date),
      });
    }
  }
  return out;
}

const qtyStr = (v: string) => toQty(v).replace(/\.0000$/, '');

const labelIdsSchema = z.object({
  ids: z.string().trim().min(1, 'Select at least one label.')
    .transform((v) => v.split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0)),
});

router.get(
  '/labels/print-view',
  requirePermission('grn.view'),
  validateQuery(labelIdsSchema),
  asyncHandler(async (_req, res) => {
    const { ids } = parsedQuery<z.infer<typeof labelIdsSchema>>(res);
    const labels = await loadLabelData(ids);
    if (labels.length === 0) throw NotFoundError('Label(s)');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderLabelSheetHtml(labels));
  }),
);

// Recording a print moves the lot's print_count, which is what tells the store a
// label is a reprint — so it needs the print right, not merely the view right.
router.post(
  '/labels/print',
  requirePermission('grn.print'),
  validateBody(z.object({ ids: z.array(z.number().int().positive()).min(1) })),
  asyncHandler(async (req, res) => {
    const { ids } = req.body as { ids: number[] };
    // Records the print/reprint event — never mints a new MLN (Part 5).
    await execute(
      'UPDATE grn_line_mlns SET print_count = print_count + 1, last_printed_at = now() WHERE id = ANY($1)',
      [ids],
    );
    await audit({
      actor: actorFrom(req), action: 'PRINT', entity: 'grn_label', entityLabel: `${ids.length} label(s)`,
      after: { mlnIds: ids },
    });
    sendOk(res, { printed: ids.length });
  }),
);

router.get(
  '/labels/pdf',
  // The PDF is the printable label set, so it needs the print right. It no
  // longer counts the print itself: a GET must not change data, and a refused
  // or abandoned download was counted as a print (A7 F16). The Labels screen
  // records the print through POST /labels/print once the PDF has arrived.
  requirePermission('grn.print'),
  validateQuery(labelIdsSchema),
  asyncHandler(async (_req, res) => {
    const { ids } = parsedQuery<z.infer<typeof labelIdsSchema>>(res);
    const labels = await loadLabelData(ids);
    if (labels.length === 0) throw NotFoundError('Label(s)');
    const html = renderLabelSheetHtml(labels);

    const pdf = await withPdfPage(async (page) => {
      await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
      await page.emulateMedia({ media: 'print' });
      return Buffer.from(await page.pdf({
        preferCSSPageSize: true, printBackground: true,
        margin: { top: '0mm', bottom: '0mm', left: '0mm', right: '0mm' },
      }));
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', attachmentDisposition(`labels-${Date.now()}`, 'pdf'));
    res.send(pdf);
  }),
);

/* ── GET /grn/:id ───────────────────────────────────────────────────────────── */

router.get(
  '/:id',
  requirePermission('grn.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const header = await queryOne<Record<string, unknown>>(
      `SELECT g.*, p.po_no, p.financial_year AS po_financial_year, p.po_date, p.status AS po_status, p.po_type_id,
              -- "Indent type": the GRN's (its POs') Indent Type, else the PO's legacy PO type.
              COALESCE(git.name, pit.name, pt.name) AS po_type_name, git.name AS indent_type_name,
              gt.name AS grn_type_name,
              s.supplier_name, s.supplier_code, s.address AS supplier_address,
              s.gst_no AS supplier_gst, s.city AS supplier_city, s.state AS supplier_state,
              s.mobile_no AS supplier_mobile, s.email AS supplier_email,
              u.employee_name AS received_by_name,
              COALESCE(u_req.employee_name, g.requester_name) AS requester_name,
              u_req.employee_name AS requester_employee_name,
              pu.employee_name AS posted_by_name,
              cu.employee_name AS created_by_name, xu.employee_name AS cancelled_by_name
         FROM grn_headers g
         LEFT JOIN purchase_order_headers p ON p.id = g.po_id
         JOIN suppliers s ON s.id = g.supplier_id
         LEFT JOIN lookups pt ON pt.id = p.po_type_id
         LEFT JOIN lookups pit ON pit.id = p.indent_type_id
         LEFT JOIN lookups git ON git.id = g.indent_type_id
         LEFT JOIN lookups gt ON gt.id = g.grn_type_id
         LEFT JOIN users u   ON u.id   = g.received_by_user_id
         LEFT JOIN users u_req ON u_req.id = g.requester_user_id
         LEFT JOIN users pu  ON pu.id  = g.posted_by
         LEFT JOIN users cu  ON cu.id  = g.created_by
         LEFT JOIN users xu  ON xu.id  = g.cancelled_by
        WHERE g.id = $1`,
      [id],
    );
    if (!header) throw NotFoundError('GRN');

    // Each line shows what it received AND the PO line's standing balance
    // (when PO-based), plus its own indent trace and MLN, so the document is
    // self-explanatory without opening the PO (SRS §12).
    const lines = await query(
      `SELECT gl.id, gl.line_no, gl.po_line_id, gl.item_id, gl.item_code, gl.item_description, itm.item_name,
              gl.item_specification, gl.grn_qty, gl.invoice_qty,
              ${grnEffectiveRateSql('gl', 'pl')} AS rate,
              COALESCE(pl.discount_pct, 0) AS discount_pct,
              COALESCE(pl.gst_pct, 0) AS gst_pct,
              ${grnLineSubtotalSql('gl', 'pl')} AS base_amount,
              ${grnLineGstAmountSql('gl', 'pl')} AS gst_amount,
              ${grnLineTotalSql('gl', 'pl')} AS amount,
              gl.accepted_qty, gl.rejected_qty, gl.receipt_location,
              gl.batch_no, gl.package_count, gl.packing_type, gl.expiry_date,
              gl.label_count, gl.label_qty, gl.label_allocations, gl.remarks, gl.uom_id,
              COALESCE(gl.qc_required, FALSE) AS qc_required,
              -- p3-items: the item's Item Master setting now (the line's own flag above is what
              -- it was received under), and a waiver given for it (domain/grn-qc-rule.ts).
              COALESCE(itm.qc_required, FALSE) AS item_qc_required,
              gl.qc_override_reason, ou.employee_name AS qc_override_by_name,
              (SELECT string_agg(DISTINCT ru.employee_name, ', ' ORDER BY ru.employee_name)
                 FROM po_indent_sources pis
                 JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
                 JOIN users ru ON ru.id = ih.requested_by_user_id
                WHERE pis.po_line_id = gl.po_line_id) AS requested_by_name,
              u.code AS uom_code, u.name AS uom_name, iu.code AS item_uom_code,
              b.po_id, poh.po_no, poh.financial_year AS po_financial_year, b.po_qty, b.received_qty, b.open_pending_qty AS pending_grn_qty, b.final_rate AS po_final_rate,
              b.line_no AS po_line_no,
              b.line_status AS po_line_status, b.is_closed AS po_line_is_closed, pl.closed_reason AS po_line_closed_reason,
              m.mln_no, m.sr_no AS mln_sr_no,
              -- The line's quality inspection, when its item needed one: while it is open the
              -- line is held out of stock and has no lot yet (receiveLines), which the GRN
              -- screen must say instead of 'added to stock' (2026-10-17 E2E run, S3-D1).
              qi.status AS qc_inspection_status,
              COALESCE(qi.hold_qty, 0) AS hold_qty,
              COALESCE(qi.rework_qty, 0) AS rework_qty,
              COALESCE(qi.returned_to_vendor_qty, 0) AS returned_to_vendor_qty,
              CASE
                WHEN gl.voided_at IS NOT NULL THEN 0
                WHEN COALESCE(gl.qc_required, FALSE) = FALSE AND qi.id IS NULL THEN gl.grn_qty
                WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.accepted_qty, qi.accepted_qty, 0)
                ELSE 0
              END AS usable_qty,
              (SELECT string_agg(DISTINCT ih.indent_no, ', ' ORDER BY ih.indent_no)
                 FROM po_indent_sources pis JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
                WHERE pis.po_line_id = gl.po_line_id) AS indent_no,
              -- p11 (owner, 2026-12-04): item-wise GRN tables show the source indent(s), their dates and
              -- quantity, the PO date and the PO's own rate and GST (domain/grn-indent-sources.ts).
              src.indent_nos AS indent_refs, src.indent_dates, src.indent_qty, poh.po_date AS po_date,
              -- Requisitions hold a net issued quantity of this item (Section 4) — the
              -- received quantity can no longer be corrected on this line. Same rule
              -- as hasRequisitionConsumption: reversed issues no longer count.
              COALESCE((SELECT SUM(sl.outward_qty - sl.inward_qty) FROM stock_ledger sl
                         WHERE sl.item_id = gl.item_id
                           AND sl.txn_type IN ('REQUISITION_ISSUE', 'REQUISITION_REVERSAL')), 0) > 0 AS qty_locked,
              -- Owner 5-Dec-2026 (amendments): a removed line (kept with quantity 0), and what has left
              -- this line's own lot (requisition, direct issue, job work): an amendment never takes the
              -- lot below it.
              gl.voided_at, gl.void_reason, vu.employee_name AS voided_by_name,
              COALESCE((SELECT SUM(sl.outward_qty - sl.inward_qty) FROM stock_ledger sl
                         WHERE m.mln_no IS NOT NULL AND m.mln_no <> '' AND sl.mln_no = m.mln_no
                           AND sl.txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL')), 0) AS lot_issued_qty,
              COALESCE((SELECT SUM(sl.inward_qty - sl.outward_qty) FROM stock_ledger sl
                         WHERE sl.reference_type = 'GRN' AND sl.reference_id = gl.grn_id AND sl.grn_line_id = gl.id), 0) AS line_stock_qty
         FROM grn_lines gl
         LEFT JOIN users vu ON vu.id = gl.voided_by
         LEFT JOIN lookups u ON u.id = gl.uom_id
         LEFT JOIN items itm ON itm.id = gl.item_id
         LEFT JOIN lookups iu ON iu.id = itm.uom_id
         LEFT JOIN users ou ON ou.id = gl.qc_override_by
         LEFT JOIN purchase_order_lines pl ON pl.id = gl.po_line_id
         LEFT JOIN v_po_line_balance b ON b.po_line_id = gl.po_line_id
         LEFT JOIN purchase_order_headers poh ON poh.id = b.po_id
         LEFT JOIN grn_line_mlns m ON m.grn_line_id = gl.id
         LEFT JOIN LATERAL (
           SELECT q.id, q.status, q.hold_qty, q.rework_qty, q.returned_to_vendor_qty, q.accepted_qty
             FROM qc_inspections q WHERE q.grn_line_id = gl.id ORDER BY q.id DESC LIMIT 1
         ) qi ON TRUE
         LEFT JOIN LATERAL ${grnLineIndentSourcesSql('gl', 'poh.financial_year')} src ON TRUE
        WHERE gl.grn_id = $1
        ORDER BY gl.line_no`,
      [id],
    );

    const isPoBased = lines.some((l) => l.po_line_id != null);
    // p8: one entry per PO (by id): two POs with one number in two FYs stay two, and a PO of
    // another FY than the GRN's shows that FY.
    const purchaseOrders = [...new Map(lines.filter((l) => l.po_id != null).map((l) => [Number(l.po_id), {
      id: Number(l.po_id), poNo: String(l.po_no), financialYear: (l.po_financial_year as string | null) ?? null,
    }])).values()];
    const poNumbers = purchaseOrders.map((p) => (p.financialYear && p.financialYear !== header.financial_year
      ? `${p.poNo} (FY ${p.financialYear})` : p.poNo));

    sendOk(res, { ...header, mode: isPoBased ? 'PO' : 'DIRECT', poNumbers, purchaseOrders, lines });
  }),
);

/* ── Create / update ────────────────────────────────────────────────────────── */

const packageCountSchema = z
  .union([z.string(), z.number()])
  .nullable()
  .optional()
  .transform((v) => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s === '' ? null : s;
  })
  .refine((s) => s === null || s.length <= 120, {
    message: 'No. of packages must be 120 characters or fewer.',
  })
  .refine((s) => {
    if (s === null) return true;
    const n = Number(s);
    return !(/^-?\d+(\.\d+)?$/.test(s) && Number.isFinite(n) && n < 0);
  }, {
    message: 'No. of packages cannot be negative.',
  });

const grnLineSchema = z.object({
  // Present (from GET /grn/:id) only when editing an already-POSTED GRN's
  // existing line — absent/null means "a new line being added on this edit".
  // Used to match submitted lines back to their real grn_lines row so a
  // POSTED line's stock-affecting fields can be corrected in place (its MLN
  // is never deleted/reissued) instead of the DRAFT-only wipe-and-reinsert.
  id: z.coerce.number().int().positive().nullable().optional(),
  poLineId: z.coerce.number().int().positive().nullable().optional(),
  itemId: z.coerce.number().int().positive().nullable().optional(),
  grnQty: lineQtySchema('Received quantity'),
  // The supplier's bill quantity follows the same digits rule; blank = not given, 0 allowed.
  invoiceQty: optionalQtySchema('Bill quantity', { allowZero: true }),
  rate: nullableNum, // Direct-mode only; PO-mode always snapshots the PO's own rate.
  acceptedQty: nullableNum,
  rejectedQty: nullableNum,
  batchNo: z.string().trim().max(120).default(''),
  packageCount: packageCountSchema,
  packingType: z.string().trim().max(120).default(''),
  expiryDate: dateStr.nullable().optional(),
  labelCount: labelCountSchema,
  labelQty: nullableNum,
  labelAllocations: z.array(numLike).nullable().optional(),
  location: z.string().trim().max(120).default(''),
  remarks: z.string().trim().max(500).default(''),
  qcRequired: z.boolean().optional(),
  /** Why a line whose item needs QC (Item Master) is received without it (domain/grn-qc-rule.ts). */
  qcOverrideReason: z.string().trim().max(300).nullable().optional(),
  replacementForQcId: z.coerce.number().int().positive().nullable().optional(),
  tcAvailability: z.string().trim().max(40).default(''),
}).refine(
  (l) => l.acceptedQty == null || l.rejectedQty == null
    || Math.abs(Number(l.acceptedQty) + Number(l.rejectedQty) - Number(l.grnQty)) < 0.0005,
  { message: 'Accepted Qty + Rejected Qty must equal Received Qty.', path: ['acceptedQty'] },
).superRefine((l, ctx) => {
  // Validate custom label allocations if configured
  if (l.labelAllocations && l.labelAllocations.length > 0) {
    let sum = 0;
    for (let i = 0; i < l.labelAllocations.length; i++) {
      const v = Number(l.labelAllocations[i]);
      if (!Number.isFinite(v) || v <= 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['labelAllocations', i], message: `Label ${i + 1} quantity must be greater than zero.` });
      } else {
        sum += v;
      }
    }
    if (Math.abs(sum - Number(l.grnQty)) > 0.0005) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['labelAllocations'],
        message: `Total allocated label quantity (${sum.toFixed(4)}) must equal Received Qty (${Number(l.grnQty).toFixed(4)}).`,
      });
    }
  }

  // The stock a line puts in is its accepted quantity when one is given, else all it
  // received (domain/stock.ts usableQtyOf). Only a pair was checked, so an accepted 15
  // of 10 received put 15 into stock, and a rejected quantity sent alone left all 10 to
  // go in, the rejected part too (W2, 2026-10-19). The GRN form sends neither; QC
  // records the split of the items it inspects.
  const given = (v: unknown) => v != null && v !== '';
  for (const [field, label] of [['acceptedQty', 'Accepted'], ['rejectedQty', 'Rejected']] as const) {
    if (!given(l[field])) continue;
    const n = Number(l[field]);
    if (!Number.isFinite(n) || n < 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${label} quantity cannot be negative.` });
    } else if (n > Number(l.grnQty) + 0.00005) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${label} quantity cannot be more than the received quantity.` });
    }
  }
  if (given(l.rejectedQty) && Number(l.rejectedQty) > 0 && !given(l.acceptedQty)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['acceptedQty'],
      message: 'Enter the accepted quantity too: accepted + rejected must equal the received quantity.',
    });
  }
});

const grnSchema = z.object({
  mode: z.enum(['PO', 'DIRECT']).default('PO'),
  supplierId: z.coerce.number().int().positive().nullable().optional(),
  // A Direct GRN's GRN Type. For a PO-based GRN it is derived from the purchase orders' Indent
  // Type and this field is ignored (grnNumbering, owner 2026-12-01 evening; series: directive 2-Dec-2026).
  grnTypeId: z.coerce.number().int().positive().nullable().optional(),
  grnDate: dateStr.optional(),
  invoiceNo: z.string().trim().max(60).default(''),
  invoiceDate: dateStr.nullable().optional(),
  challanNo: z.string().trim().max(60).default(''),
  challanDate: dateStr.nullable().optional(),
  transporterName: z.string().trim().max(200).default(''),
  vehicleNo: z.string().trim().max(30).default(''),
  driverName: z.string().trim().max(200).default(''),
  lrNo: z.string().trim().max(60).default(''),
  lrDate: dateStr.nullable().optional(),
  receivedByUserId: z.coerce.number().int().positive().nullable().optional(),
  requesterUserId: z.coerce.number().int().positive().nullable().optional(),
  requesterName: z.string().trim().max(120).nullable().optional(),
  remarks: z.string().trim().max(1000).default(''),
  lines: z.array(grnLineSchema).min(1, 'Enter at least one received line.'),
  /** When true the GRN is posted immediately (balances update on post, not on save). */
  post: z.boolean().default(false),
  /** PUT: the updated_at the edit form was filled from (domain/edit-version.ts). */
  expectedUpdatedAt: expectedUpdatedAtSchema,
  /**
   * Owner rule 3-Dec-2026: lines taking more than their PO line has outstanding (summed per PO
   * line) are saved only with excessConfirmed: true and the reason (grn.allow_over_receipt ON);
   * otherwise 409 EXCESS_CONFIRMATION_REQUIRED names every such line. The quantity is never changed.
   */
  excessConfirmed: z.boolean().optional(),
  excessReason: z.string().trim().max(500).nullable().optional(),
  /**
   * PUT of a POSTED GRN (an amendment, owner 5-Dec-2026): why it is changed (required, recorded with the
   * old and new values), and the posted lines to remove (grn.adjust; their stock is reversed, each line is
   * kept with quantity 0 and who/when/why).
   */
  amendReason: z.string().trim().max(1000).nullable().optional(),
  removeLineIds: z.array(z.coerce.number().int().positive()).max(500).default([]),
  /** Required with removeLineIds: the user has seen the stock each removed line takes back out. */
  confirmAmendment: z.boolean().optional(),
}).superRefine((body, ctx) => {
  body.lines.forEach((line, i) => {
    if (body.mode === 'PO' && !line.poLineId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lines', i, 'poLineId'], message: 'Select a purchase order line.' });
    }
    if (body.mode === 'DIRECT') {
      if (!line.itemId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lines', i, 'itemId'], message: 'Select an item.' });
      }
      if (line.rate != null && Number(line.rate) < 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lines', i, 'rate'], message: 'Rate cannot be negative.' });
      }
    }
  });
  if (body.mode === 'DIRECT' && !body.supplierId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['supplierId'], message: 'Select a supplier.' });
  }
  // Goods cannot be received before they arrive — a receipt dated in the
  // future is never legitimate and is almost always a data-entry slip (e.g. a
  // mistyped year). One day of grace absorbs timezone skew between the
  // browser and server. Backdating is deliberately NOT restricted here — a
  // GRN entered late for goods that already arrived is a normal, legitimate
  // catch-up entry, not a data integrity risk.
  const oneDayMs = 24 * 60 * 60 * 1000;
  const notFuture = (value: string | null | undefined, path: string, label: string) => {
    if (!value) return;
    const d = new Date(`${value}T00:00:00`);
    if (!Number.isNaN(d.getTime()) && d.getTime() > Date.now() + oneDayMs) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message: `${label} cannot be in the future.` });
    }
  };
  notFuture(body.grnDate, 'grnDate', 'GRN date');
  notFuture(body.invoiceDate, 'invoiceDate', 'Invoice date');
  notFuture(body.challanDate, 'challanDate', 'Challan date');
  notFuture(body.lrDate, 'lrDate', 'L.R. date');
});

type GrnBody = z.infer<typeof grnSchema>;

/**
 * What one GRN takes from each PO line in all. A PO line may be received on several
 * lines of one GRN (two lots, two batches), but each line used to be checked against
 * the outstanding balance on its own, so 6 + 6 of 10 outstanding was saved and posted
 * as 12 received (W2, 2026-10-19). assertGrnReceiptAllowed checks each line; this
 * checks the lines of one PO line together.
 */
class PoLineTakes {
  private readonly taken = new Map<number, {
    qty: ReturnType<typeof dec>; lines: number; balance: PoLineBalance; prior: string; first: number;
  }>();

  /** allowExcess: grn.allow_over_receipt is ON, so lines together above the outstanding quantity are collected, not refused. */
  constructor(private readonly allowExcess = false) {}

  /** Adds a line's quantity and refuses the GRN when its PO line's lines together exceed what is outstanding. */
  add(balance: PoLineBalance, lineQty: string, alreadyOnThisGrn = '0', formLine = 0): void {
    const key = Number(balance.po_line_id);
    const before = this.taken.get(key);
    const now = {
      qty: (before?.qty ?? dec(0)).plus(dec(lineQty)), lines: (before?.lines ?? 0) + 1,
      balance: before?.balance ?? balance, prior: before?.prior ?? alreadyOnThisGrn, first: before?.first ?? formLine,
    };
    this.taken.set(key, now);
    const outstanding = dec(balance.pending_grn_qty).plus(dec(alreadyOnThisGrn));
    if (!this.allowExcess && now.lines > 1 && now.qty.greaterThan(outstanding)) {
      throw BusinessRuleError(
        `${balance.item_code} of PO ${balance.po_no} (line ${balance.line_no}) is on this GRN more than once: ` +
        `together ${toQty(now.qty)}, but only ${toQty(outstanding)} is outstanding ` +
        `(ordered ${toQty(balance.po_qty)} − received ${toQty(balance.received_qty)}). ` +
        'Enter less on one of those lines, or remove one of them.',
        {
          itemCode: balance.item_code, poNo: balance.po_no, lineNo: balance.line_no,
          requested: toQty(now.qty), outstanding: toQty(outstanding), lines: now.lines,
        },
      );
    }
  }

  /**
   * Owner rule 3-Dec-2026: every PO line this GRN takes more of than it has outstanding (its
   * lines together), with the figures the warning shows. Outstanding = MAX(0, ordered − received)
   * plus what this GRN already had on the line (a posted GRN being edited).
   */
  async excessLines(tx: Queryable): Promise<ExcessLine[]> {
    const over = [...this.taken.values()].filter((t) =>
      t.qty.greaterThan(dec(t.balance.pending_grn_qty).plus(dec(t.prior))));
    if (over.length === 0) return [];
    const fy = await financialYearsOf(tx, 'purchase_order_headers', over.map((t) => Number(t.balance.po_id)));
    return over.map((t) => grnExcessLine(t.balance, t.qty, t.prior, t.first, t.lines, fy.get(Number(t.balance.po_id)) || null));
  }
}

/** One GRN excess line: the PO line's ordered, already-received (other GRNs) and requested quantities. */
function grnExcessLine(
  b: PoLineBalance, requested: ReturnType<typeof dec>, prior: string, formLine: number, lines: number, year: string | null,
): ExcessLine {
  const outstanding = dec(b.pending_grn_qty).plus(dec(prior));
  const excessQty = requested.minus(outstanding);
  const already = dec(b.received_qty).minus(dec(prior));
  return {
    line: formLine, itemCode: b.item_code, docNo: b.po_no, financialYear: year,
    referenceQty: toQty(b.po_qty), alreadyQty: toQty(already), requestedQty: toQty(requested), excessQty: toQty(excessQty),
    key: `po-line:${b.po_line_id}`,
    text: `Line ${formLine} (${b.item_code}${lines > 1 ? `, on this GRN more than once` : ''}): ${toQty(requested)} received against PO ${b.po_no}` +
      `${year ? ` (FY ${year})` : ''} line ${b.line_no}, but only ${toQty(outstanding)} is outstanding ` +
      `(ordered ${toQty(b.po_qty)} − received ${toQty(already)}): ${toQty(excessQty)} in excess.`,
  };
}

interface ResolvedLine {
  line: GrnBody['lines'][number];
  poLineBalance: PoLineBalance | null; // null for a Direct-mode line
  itemSnapshot: {
    id: number; item_code: string; item_description: string; item_specification: string;
    uom_id: number | null; rate: string; qc_required: boolean;
  };
  /** The line's quality check under the Item Master rule (applyItemQcRule). */
  qc?: LineQcDecision;
}

/**
 * Applies the Item Master QC rule (domain/grn-qc-rule.ts) to every resolved line, on the
 * server, whatever the form sent: the item's own qc_required is the default, a tick adds
 * an inspection, and unticking an item that needs QC is a waiver only a user holding
 * qc.approve may give, with a reason. Refusals name the line (lines.<index>.qcRequired,
 * the index in the submitted body) and nothing is written.
 */
function applyItemQcRule(
  req: Request, resolved: ResolvedLine[], submitted: GrnBody['lines'],
  priors: ReadonlyMap<string, PriorWaiver> = new Map(),
): void {
  const canWaive = req.user!.permissions.has(QC_WAIVER_PERMISSION);
  const problems: { field: string; message: string }[] = [];
  for (const r of resolved) {
    const index = submitted.indexOf(r.line);
    const d = decideLineQc({
      itemCode: r.itemSnapshot.item_code,
      itemQcRequired: Boolean(r.itemSnapshot.qc_required),
      requested: r.line.qcRequired,
      reason: r.line.qcOverrideReason ?? null,
      canWaive,
      userId: req.user!.id,
      prior: priors.get(waiverKey(r.poLineBalance ? r.line.poLineId : null, r.itemSnapshot.id)) ?? null,
    });
    if (isRefusal(d)) {
      problems.push({ field: `lines.${index >= 0 ? index : 0}.qcRequired`, message: d.message });
      continue;
    }
    r.qc = d;
  }
  if (problems.length > 0) {
    throw ValidationError(
      problems.length === 1 ? problems[0]!.message : `${problems.length} lines need quality inspection: ${problems.map((p) => p.message).join(' ')}`,
      problems,
    );
  }
}

/** One audit row per line received without the inspection its Item Master asks for. */
async function auditQcWaivers(
  tx: Queryable, req: Request, grnNo: string, resolved: ResolvedLine[], lineIds: number[],
): Promise<number> {
  let n = 0;
  for (const [i, r] of resolved.entries()) {
    if (r.qc?.source !== 'WAIVED') continue;
    n += 1;
    await auditIn(tx, {
      actor: actorFrom(req), action: 'UPDATE', entity: 'grn_line', entityId: lineIds[i] ?? null,
      entityLabel: `${grnNo} · ${r.itemSnapshot.item_code}`,
      before: { itemQcRequired: true, qcRequired: true },
      after: { qcRequired: false, qcWaived: true, reason: r.qc.waiverReason },
      message: `QC waived on GRN ${grnNo} for ${r.itemSnapshot.item_code} (Item Master: QC Required): ${r.qc.waiverReason}`,
    });
  }
  return n;
}

/** The waivers a draft's lines carry, read before the draft's lines are written again. */
async function draftWaivers(tx: Queryable, grnId: number): Promise<Map<string, PriorWaiver>> {
  const rows = await txQuery<{ po_line_id: number | null; item_id: number; qc_override_reason: string; qc_override_by: number | null }>(
    tx,
    `SELECT po_line_id, item_id, qc_override_reason, qc_override_by FROM grn_lines
      WHERE grn_id = $1 AND qc_override_reason IS NOT NULL AND trim(qc_override_reason) <> ''
        AND qc_required IS NOT TRUE`,
    [grnId],
  );
  return new Map(rows.map((r) => [waiverKey(r.po_line_id, r.item_id), { reason: r.qc_override_reason, by: r.qc_override_by }]));
}

/** "Received By (Employee)" must name a user the ERP knows (the shared RequesterSelect lists them). */
async function assertReceiverKnown(tx: Queryable, userId: number | null | undefined): Promise<void> {
  if (userId == null) return;
  const u = await txQueryOne<{ id: number }>(tx, 'SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL', [userId]);
  if (!u) {
    throw ValidationError('Choose the employee who received the material from the list.', [
      { field: 'receivedByUserId', message: 'This employee is not in the user list.' },
    ]);
  }
}

/**
 * Resolves and locks every line's source (PO line or Item Master row) WITHOUT
 * writing anything yet, so the whole GRN can be validated — including the
 * single-supplier rule — before a single row is inserted.
 */
async function resolveGrnLines(
  tx: Queryable,
  mode: 'PO' | 'DIRECT',
  lines: GrnBody['lines'],
  priorQtyByPoLine: Map<number, string>,
  /** Every line of the request, so a refusal names the line as the form numbers it. */
  allLines: GrnBody['lines'] = lines,
  /** grn.allow_over_receipt is ON: an excess is returned in `excess` (to be confirmed), not refused. */
  allowExcess = false,
): Promise<{ resolved: ResolvedLine[]; supplierId: number; poIdsTouched: Set<number>; excess: ExcessLine[] }> {
  const resolved: ResolvedLine[] = [];
  const poIdsTouched = new Set<number>();
  const supplierIdsSeen = new Map<number, string>(); // supplierId -> a PO/label naming it, for the error message
  const takes = new PoLineTakes(allowExcess);

  for (const [i, line] of lines.entries()) {
    if (mode === 'PO') {
      const balance = await lockPoLineBalance(tx, line.poLineId!);
      const prior = priorQtyByPoLine.get(line.poLineId!) ?? '0';
      assertGrnReceiptAllowed(balance, toQty(line.grnQty), prior, { allowExcess });
      takes.add(balance, toQty(line.grnQty), prior, Math.max(0, allLines.indexOf(line)) + 1);
      poIdsTouched.add(Number(balance.po_id));
      supplierIdsSeen.set(Number(balance.supplier_id), balance.po_no);
      if ((!line.remarks || line.remarks.trim() === '') && line.poLineId) {
        const pol = await txQueryOne<{ remarks: string }>(
          tx,
          'SELECT remarks FROM purchase_order_lines WHERE id = $1',
          [line.poLineId],
        );
        if (pol?.remarks) {
          line.remarks = pol.remarks.trim();
        }
      }
      const itemRow = await txQueryOne<{ qc_required: boolean }>(
        tx,
        'SELECT COALESCE(qc_required, FALSE) AS qc_required FROM items WHERE id = $1',
        [balance.item_id],
      );
      resolved.push({
        line, poLineBalance: balance,
        itemSnapshot: {
          id: balance.item_id, item_code: balance.item_code, item_description: balance.item_description,
          item_specification: balance.item_specification ?? '', uom_id: balance.uom_id, rate: balance.final_rate,
          qc_required: Boolean(itemRow?.qc_required),
        },
      });
    } else {
      const item = await txQueryOne<{
        id: number; item_code: string; item_description: string; item_specification: string;
        uom_id: number | null; standard_rate: string | null; is_active: boolean; qc_required: boolean;
      }>(
        tx,
        `SELECT id, item_code, item_description, item_specification, uom_id, standard_rate, is_active,
                COALESCE(qc_required, FALSE) AS qc_required
           FROM items WHERE id = $1 AND deleted_at IS NULL`,
        [line.itemId],
      );
      if (!item) {
        throw ValidationError(`Line ${i + 1}: the selected item does not exist.`, [
          { field: `lines.${i}.itemId`, message: 'Item not found.' },
        ]);
      }
      if (!item.is_active) {
        throw BusinessRuleError(`Item ${item.item_code} is inactive and cannot be received.`);
      }
      const rate = line.rate == null || line.rate === '' ? (item.standard_rate ?? '0') : line.rate;
      resolved.push({
        line, poLineBalance: null,
        itemSnapshot: {
          id: item.id, item_code: item.item_code, item_description: item.item_description,
          item_specification: item.item_specification ?? '', uom_id: item.uom_id, rate: toRate(rate),
          qc_required: Boolean(item.qc_required),
        },
      });
    }
  }

  // Whole-number units are received in whole numbers (domain/quantity-input.ts, lines F15): the
  // item's own unit decides, never the PO line's copy (the sheet import set NOS on every line).
  const units = await itemUnitCodes(tx, resolved.map((r) => r.itemSnapshot.id));
  assertWholeUnitQuantities(resolved.map((r) => {
    const at = Math.max(0, allLines.indexOf(r.line));
    return {
      field: `lines.${at}.grnQty`, lineNo: at + 1, itemCode: r.itemSnapshot.item_code,
      qty: r.line.grnQty, unitCode: units.get(Number(r.itemSnapshot.id)),
    };
  }));

  // A GRN never mixes suppliers — production-safe behaviour per the reference
  // spec: refuse rather than silently merging or guessing an attribution.
  let supplierId: number;
  if (mode === 'DIRECT') {
    supplierId = 0; // filled by the caller from body.supplierId — DIRECT has no per-line supplier to check
  } else if (supplierIdsSeen.size > 1) {
    const detail = [...supplierIdsSeen.entries()].map(([, poNo]) => poNo).join(', ');
    throw BusinessRuleError(
      `The selected purchase order lines belong to more than one supplier (from POs: ${detail}). ` +
      `A single GRN must be raised for one supplier — remove lines from the other supplier's PO(s), or create a separate GRN for them.`,
    );
  } else {
    supplierId = [...supplierIdsSeen.keys()][0]!;
  }

  return { resolved, supplierId, poIdsTouched, excess: allowExcess ? await takes.excessLines(tx) : [] };
}

/** The excess check of one GRN request: the switch, and the request's confirmation (owner rule 3-Dec-2026). */
async function grnExcessContext(tx: Queryable, request: { excessConfirmed?: boolean | null; excessReason?: string | null }) {
  return { allowed: await excessAllowed(tx, OVER_RECEIPT_SETTING), gate: new ExcessGate('GRN', request) };
}
type GrnExcessContext = Awaited<ReturnType<typeof grnExcessContext>>;

/** The audit trail's record of a confirmed excess: the lines, the reason and who confirmed it. */
function grnExcessAudit(rec: ExcessRecord | null, req: Request): { after: Record<string, unknown>; message?: string } {
  if (!rec) return { after: {} };
  const actor = actorFrom(req);
  return {
    after: { excess: { ...rec, confirmedBy: { userId: actor.userId ?? null, name: actor.name ?? null } } },
    message: `Excess quantity confirmed (${rec.lines.length} line(s)): ${rec.reason}`,
  };
}

let grnLinesQcEnsured = false;
async function ensureGrnLinesQcRequired(tx: Queryable) {
  if (grnLinesQcEnsured) return;
  try {
    await tx.query('ALTER TABLE grn_lines ADD COLUMN IF NOT EXISTS qc_required BOOLEAN');
    await tx.query('ALTER TABLE grn_lines ALTER COLUMN qc_required DROP NOT NULL');
    await tx.query('ALTER TABLE grn_lines ALTER COLUMN qc_required DROP DEFAULT');
    grnLinesQcEnsured = true;
  } catch {
    // Ignore error
  }
}

/** Inserts the lines, numbered from `firstLineNo`, and returns their ids in line order. */
async function insertGrnLines(tx: Queryable, grnId: number, resolved: ResolvedLine[], firstLineNo = 1): Promise<number[]> {
  await ensureGrnLinesQcRequired(tx);
  const ids: number[] = [];
  for (const [i, r] of resolved.entries()) {
    const { line, itemSnapshot: s } = r;
    const allocationsJson = line.labelAllocations && line.labelAllocations.length > 0
      ? JSON.stringify(line.labelAllocations)
      : null;
    // The Item Master rule's decision (applyItemQcRule); a caller that applied none gets
    // the item's own setting, never a bare client flag.
    const effectiveQcRequired = r.qc ? r.qc.qcRequired : Boolean(s.qc_required);
    const waived = r.qc && (r.qc.source === 'WAIVED' || r.qc.source === 'WAIVER_KEPT');
    const row = await txQueryOne<{ id: number }>(
      tx,
      `INSERT INTO grn_lines
         (grn_id, line_no, po_line_id, item_id, item_code, item_description, item_specification,
          grn_qty, invoice_qty, uom_id, rate, accepted_qty, rejected_qty, receipt_location,
          batch_no, package_count, packing_type, expiry_date, label_count, label_qty, remarks, label_allocations, qc_required,
          qc_override_reason, qc_override_by, replacement_for_qc_id, tc_availability)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
       RETURNING id`,
      [
        grnId, firstLineNo + i, r.poLineBalance ? line.poLineId : null, s.id, s.item_code, s.item_description, s.item_specification,
        toQty(line.grnQty),
        line.invoiceQty == null || line.invoiceQty === '' ? null : toQty(line.invoiceQty),
        s.uom_id, s.rate,
        line.acceptedQty == null || line.acceptedQty === '' ? null : toQty(line.acceptedQty),
        line.rejectedQty == null || line.rejectedQty === '' ? null : toQty(line.rejectedQty),
        line.location,
        line.batchNo,
        line.packageCount ?? null,
        line.packingType,
        line.expiryDate ?? null,
        line.labelCount == null || line.labelCount === '' ? null : toQty(line.labelCount),
        line.labelQty == null || line.labelQty === '' ? null : toQty(line.labelQty),
        line.remarks,
        allocationsJson,
        effectiveQcRequired,
        waived ? r.qc!.waiverReason : null,
        waived ? r.qc!.waivedBy : null,
        line.replacementForQcId ?? null,
        line.tcAvailability ?? '',
      ],
    );
    ids.push(row!.id);
  }
  return ids;
}

/* ── Posting: the one place a GRN line is received ────────────────────────────
 * POST /grn and PUT /grn/:id with post:true, POST /grn/:id/post, and a line
 * added to a GRN that is already posted all receive their lines here (A7 F03).
 * Only POST /grn/:id/post used to hold back an item that needs quality
 * inspection; the GRN form posts through POST /grn, so a qc_required item went
 * straight into stock and no inspection was ever raised.
 * ──────────────────────────────────────────────────────────────────────── */

interface LineToReceive extends GrnLineForStock {
  line_no: number;
  item_code: string;
  item_description: string;
  qc_required: boolean;
}

async function loadLinesToReceive(tx: Queryable, grnId: number, lineIds?: number[]): Promise<LineToReceive[]> {
  await ensureGrnLinesQcRequired(tx);
  return txQuery<LineToReceive>(
    tx,
    `SELECT gl.id, gl.line_no, gl.po_line_id, gl.item_id, gl.item_code, gl.item_description,
            gl.grn_qty, gl.accepted_qty, gl.uom_id, gl.batch_no, gl.receipt_location,
            COALESCE(gl.qc_required, i.qc_required, FALSE) AS qc_required
       FROM grn_lines gl
       LEFT JOIN items i ON i.id = gl.item_id
      WHERE gl.grn_id = $1 ${lineIds ? 'AND gl.id = ANY($2::bigint[])' : ''}
      ORDER BY gl.line_no`,
    lineIds ? [grnId, lineIds] : [grnId],
  );
}

interface GrnForReceipt { id: number; grnNo: string; grnDate: string; supplierId: number }

/**
 * Receives posted lines. A line whose item needs quality inspection
 * (items.qc_required) is held: no stock and no MLN, a PENDING_QC inspection
 * instead, and QC releases what it accepts (qc/routes.ts). Every other line goes
 * into stock with its MLN now. Each MLN's SR. NO. is its line's number.
 */
async function receiveLines(
  tx: Queryable, grn: GrnForReceipt, lines: LineToReceive[], userId: number,
): Promise<{ inwarded: number; heldForQc: number }> {
  let inwarded = 0;
  let heldForQc = 0;
  let supplierName: string | null = null;
  for (const line of lines) {
    if (!line.qc_required) {
      await inwardGrnLine(tx, line, {
        grnId: grn.id, grnNo: grn.grnNo, grnDate: grn.grnDate, supplierId: grn.supplierId, srNo: line.line_no, userId,
      });
      inwarded += 1;
      continue;
    }
    const existingQc = await txQueryOne<{ id: number }>(
      tx,
      `SELECT id FROM qc_inspections WHERE grn_line_id = $1 AND status <> 'CANCELLED' LIMIT 1`,
      [line.id],
    );
    if (existingQc) {
      await tx.query(
        'UPDATE qc_inspections SET received_qty = $2, updated_at = now() WHERE id = $1',
        [existingQc.id, line.grn_qty],
      );
      heldForQc += 1;
      continue;
    }
    supplierName ??= (await txQueryOne<{ supplier_name: string }>(
      tx, 'SELECT supplier_name FROM suppliers WHERE id = $1', [grn.supplierId],
    ))?.supplier_name ?? '';
    // The unit is the line's, as on the GRN: a literal '' made the QC queue show
    // '—' for every inspection's unit (2026-10-17 E2E run, S3-09b).
    await tx.query(
      `INSERT INTO qc_inspections
         (grn_id, grn_line_id, grn_no, item_id, item_code, item_name, supplier_id, supplier_name,
          received_qty, accepted_qty, rejected_qty, uom_id, uom_code, status, remarks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,$10,COALESCE((SELECT code FROM lookups WHERE id = $10), ''),
               'PENDING_QC','Awaiting quality inspection')`,
      [
        grn.id, line.id, grn.grnNo, line.item_id, line.item_code, line.item_description,
        grn.supplierId, supplierName, line.grn_qty, line.uom_id,
      ],
    );
    // The inspection decides the split: a held line carries none until QC records a
    // final decision (qc/routes.ts). It kept the accepted and rejected quantities the
    // client sent, so a line nobody had inspected read 'accepted 8 / rejected 2'.
    await tx.query(
      `UPDATE grn_lines SET accepted_qty = NULL, rejected_qty = NULL, updated_at = now()
        WHERE id = $1 AND (accepted_qty IS NOT NULL OR rejected_qty IS NOT NULL)`,
      [line.id],
    );
    heldForQc += 1;
  }
  return { inwarded, heldForQc };
}

/**
 * Posts a saved DRAFT GRN: re-checks every PO line against its live balance,
 * marks the GRN POSTED with its initial QC status, recomputes every purchase
 * order it touches (and `alsoRecompute`, e.g. the PO a draft edit moved away
 * from) and receives its lines. The caller holds the header's row lock. The
 * GRN is still DRAFT when the balances are read, so its own lines do not count
 * against them yet.
 */
async function postGrn(
  tx: Queryable, grnId: number, userId: number, alsoRecompute: (number | null)[], excess: GrnExcessContext,
): Promise<{ grnNo: string; poIds: number[]; poStatuses: string[]; qcStatus: string; inwarded: number; heldForQc: number }> {
  const header = await txQueryOne<{ grn_no: string; grn_date: string; supplier_id: number }>(
    tx, 'SELECT grn_no, grn_date, supplier_id FROM grn_headers WHERE id = $1', [grnId],
  );
  if (!header) throw NotFoundError('GRN');
  const lines = await loadLinesToReceive(tx, grnId);
  if (lines.length === 0) throw BusinessRuleError('Add at least one line before posting this GRN.');

  const poIds = new Set<number>();
  // A draft's lines of one PO line can fit when it is saved and no longer fit together
  // when it is posted, once another receipt has taken part of the line meanwhile.
  const takes = new PoLineTakes(excess.allowed);
  for (const line of lines) {
    if (line.po_line_id == null) continue;
    const balance = await lockPoLineBalance(tx, line.po_line_id);
    assertGrnReceiptAllowed(balance, line.grn_qty, '0', { allowExcess: excess.allowed });
    takes.add(balance, line.grn_qty, '0', Number(line.line_no));
    poIds.add(Number(balance.po_id));
  }
  // Owner rule 3-Dec-2026: an excess is posted only when this request confirmed it (409 otherwise).
  if (excess.allowed) await excess.gate.check(tx, await takes.excessLines(tx));

  const qcStatus = lines.some((l) => l.qc_required) ? 'PENDING_QC' : 'NOT_APPLICABLE';
  await tx.query(
    `UPDATE grn_headers
        SET status = 'POSTED', qc_status = $3, posted_at = now(), posted_by = $2, updated_at = now(), updated_by = $2
      WHERE id = $1`,
    [grnId, userId, qcStatus],
  );
  const poStatuses: string[] = [];
  for (const poId of poIds) poStatuses.push(await recomputePoStatus(tx, poId));
  for (const poId of new Set(alsoRecompute)) {
    if (poId != null && !poIds.has(Number(poId))) await recomputePoStatus(tx, Number(poId));
  }

  const received = await receiveLines(tx, {
    id: grnId, grnNo: header.grn_no, grnDate: toDateOnly(header.grn_date), supplierId: header.supplier_id,
  }, lines, userId);
  await syncGrnPostToLogbookAndFms(tx, grnId, userId);
  return { grnNo: header.grn_no, poIds: [...poIds], poStatuses, qcStatus, ...received };
}

/** " 2 line(s) are held for quality inspection …", or nothing when none is. */
const qcHoldNote = (heldForQc: number) => (heldForQc > 0
  ? ` ${heldForQc} line(s) are held for quality inspection and go into stock when QC passes them.`
  : '');

interface GrnClassification { indentTypeId: number | null; grnTypeId: number | null }

/**
 * Owner rule (2026-12-01 evening): a PO-based GRN's type follows its purchase orders. It carries
 * their Indent Type (grn_headers.indent_type_id) and its GRN Type is derived from them, never
 * chosen by hand.
 *
 * Directive 2-Dec-2026 (numbering by Indent Type): a GRN is numbered in its purchase orders'
 * SERIES — the PO number's (Z/RM/00318 -> ZG/RM/...), which is authoritative; else the PO's Indent
 * Type's; else its legacy PO type's (numbering.purchaseOrderSeries) — and its GRN Type is the
 * GRN_TYPE entry of that series. Purchase orders of different series may not share one GRN (422,
 * as one supplier per GRN); POs of one series with different (legacy) types may. A PO of no series
 * joins any GRN.
 */

/** "PM series (Packing Material Purchase Indent)". */
const seriesLabel = (g: SeriesGroup) => `${g.series} series${g.typeNames.length > 0 ? ` (${g.typeNames.join(' / ')})` : ''}`;

/** 422 GRN_MIXED_INDENT_TYPES: purchase orders of several numbering series on one GRN. */
function mixedGrnSeries(groups: readonly SeriesGroup[]): Error {
  return BusinessRuleError(
    `One GRN is numbered in one Indent Type series, but the purchase orders you chose belong to ${groups.length} different series: ` +
    `${groups.map(describeSeriesGroup).join('; ')}. Nothing was saved. ` +
    'Receive each series\' purchase orders on a separate GRN.',
    { rule: 'GRN_MIXED_INDENT_TYPES', series: groups },
  );
}

/**
 * A new GRN's series, Indent Type and GRN Type. PO-based: its purchase orders' series (several are
 * refused), the Indent Type they carry (numbering.inheritedTypeId) and the series' GRN Type (the
 * GRN Type sent is ignored). Direct: the chosen GRN Type and its series. When nothing names a
 * series: the items' Item Master column-L type's, else SS — and the GRN Type is that series'.
 */
async function grnNumbering(
  tx: Queryable, poIds: ReadonlySet<number>, chosenGrnTypeId: number | null | undefined, itemIds: readonly number[],
): Promise<GrnClassification & { token: CategoryToken }> {
  let token: CategoryToken | null;
  let indentTypeId: number | null = null;
  if (poIds.size > 0) {
    const sources = await purchaseOrderSeries(tx, poIds);
    const groups = groupBySeries(sources);
    if (groups.length > 1) throw mixedGrnSeries(groups);
    token = groups[0]?.series ?? null;
    indentTypeId = inheritedTypeId(sources, token);
  } else {
    token = await tryResolveCategoryToken(tx, chosenGrnTypeId);
  }
  token ??= (await resolveCategoryTokenFromItems(tx, itemIds)) ?? 'SS';
  const grnTypeId = poIds.size === 0 && chosenGrnTypeId ? chosenGrnTypeId : await findLookupIdByToken(tx, token, 'GRN_TYPE');
  return { token, indentTypeId, grnTypeId };
}

/**
 * The classification an edited GRN keeps (owner rule 3: an edit never changes it, nor its number).
 * A PO-based GRN keeps its Indent Type and GRN Type — filled once when it had none — and lines from
 * purchase orders of a series the GRN is not numbered in are refused; an older GRN whose POs already
 * span series stays editable (only a series that neither its number nor its earlier POs have is
 * refused). A Direct GRN's GRN Type stays selectable: the one sent, else the one stored.
 * `oldPoIds`: the POs of the GRN's lines before the edit.
 */
async function keptGrnClassification(
  tx: Queryable, grnNo: string, stored: GrnClassification, poIds: Set<number>, oldPoIds: Set<number>,
  bodyGrnTypeId: number | null | undefined,
): Promise<GrnClassification> {
  if (poIds.size === 0) {
    // A Direct GRN's number never changes: its GRN Type may change only within the number's series.
    const numberSeries = seriesOfDocumentNo(grnNo);
    if (bodyGrnTypeId && bodyGrnTypeId !== stored.grnTypeId && numberSeries) {
      const chosen = await tryResolveCategoryToken(tx, bodyGrnTypeId);
      if (chosen && chosen !== numberSeries) {
        const name = await txQueryOne<{ name: string }>(tx, 'SELECT btrim(name) AS name FROM lookups WHERE id = $1', [bodyGrnTypeId]);
        throw BusinessRuleError(
          `GRN ${grnNo} is numbered in the ${numberSeries} series, and a GRN number never changes. ` +
          `${name?.name ?? 'The chosen GRN Type'} belongs to the ${chosen} series, so it cannot be chosen for this GRN. ` +
          'Choose a GRN Type of the same series, or cancel this GRN and enter a new one. Nothing was saved.',
          { rule: 'GRN_TYPE_SERIES_CHANGE', grnNo, series: numberSeries, chosenSeries: chosen },
        );
      }
    }
    return { indentTypeId: stored.indentTypeId, grnTypeId: bodyGrnTypeId ?? stored.grnTypeId };
  }
  const sources = await purchaseOrderSeries(tx, poIds);
  const groups = groupBySeries(sources);
  const had = new Set<CategoryToken>(groupBySeries(await purchaseOrderSeries(tx, oldPoIds)).map((g) => g.series));
  const ownSeries = seriesOfDocumentNo(grnNo)
    ?? await tryResolveCategoryToken(tx, stored.grnTypeId) ?? await tryResolveCategoryToken(tx, stored.indentTypeId);
  if (ownSeries) had.add(ownSeries);
  const foreign = had.size === 0
    ? (groups.length > 1 ? groups.slice(1) : [])
    : groups.filter((g) => !had.has(g.series));
  if (foreign.length > 0 && stored.indentTypeId !== null) {
    const name = await txQueryOne<{ name: string }>(tx, 'SELECT btrim(name) AS name FROM lookups WHERE id = $1', [stored.indentTypeId]);
    throw BusinessRuleError(
      `GRN ${grnNo} is of Indent Type ${name?.name ?? `#${stored.indentTypeId}`} (series ${[...had].join(' / ')}), and a GRN's ` +
      `Indent Type and series never change. ${foreign.map((g) => `Purchase order(s) ${g.docNos.join(', ')} are of the ${seriesLabel(g)}`).join('; ')}: ` +
      'receive them on a separate GRN. Nothing was saved.',
      { rule: 'GRN_INDENT_TYPE_MISMATCH', indentTypeId: stored.indentTypeId, series: [...had], foreign },
    );
  }
  if (foreign.length > 0) throw mixedGrnSeries(groups);
  const series = ownSeries ?? (groups.length === 1 ? groups[0]!.series : null);
  return {
    indentTypeId: stored.indentTypeId ?? (groups.length <= 1 ? inheritedTypeId(sources, groups[0]?.series ?? null) : null),
    grnTypeId: stored.grnTypeId ?? (groups.length > 1 || series === null ? null : await findLookupIdByToken(tx, series, 'GRN_TYPE')),
  };
}

router.post(
  '/',
  requirePermission('grn.create'),
  idempotent(),
  validateBody(grnSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as GrnBody;
    const userId = req.user!.id;
    const when = body.grnDate ? new Date(`${body.grnDate}T00:00:00`) : new Date();

    if (body.post && !req.user!.permissions.has('grn.approve')) {
      throw ValidationError('You can save this GRN as a draft, but posting it requires the GRN approve permission.');
    }

    const id = await withTransaction(async (tx) => {
      const excess = await grnExcessContext(tx, body);
      const { resolved, supplierId: resolvedSupplierId, poIdsTouched, excess: overLines } =
        await resolveGrnLines(tx, body.mode, body.lines, new Map(), body.lines, excess.allowed);
      // Owner rule 3-Dec-2026: more than outstanding is saved only when confirmed with a reason (409 first).
      await excess.gate.check(tx, overLines);
      applyItemQcRule(req, resolved, body.lines);
      await assertReceiverKnown(tx, body.receivedByUserId);

      const supplierId = body.mode === 'DIRECT' ? body.supplierId! : resolvedSupplierId;
      // Header po_id is a convenience denormalisation for the common single-PO
      // case only — NULL when the GRN is Direct or spans several POs. Nothing
      // downstream may treat it as the complete picture (see file header).
      const headerPoId = poIdsTouched.size === 1 ? [...poIdsTouched][0]! : null;

      // Duplicate-invoice protection (Part 13): the same supplier's invoice
      // number should not be received twice. A cancelled GRN releases the
      // number for reuse (it was a mistake, not a real receipt).
      if (body.invoiceNo.trim()) {
        const dupe = await txQueryOne<{ grn_no: string }>(
          tx,
          `SELECT grn_no FROM grn_headers
            WHERE supplier_id = $1 AND lower(invoice_no) = lower($2) AND status <> 'CANCELLED'`,
          [supplierId, body.invoiceNo.trim()],
        );
        if (dupe) {
          throw BusinessRuleError(
            `Invoice ${body.invoiceNo.trim()} for this supplier has already been received on GRN ${dupe.grn_no}. ` +
            `If this is genuinely a different delivery, use a distinct invoice number.`,
          );
        }
      }

      // Directive 2-Dec-2026: a PO-based GRN is numbered in its purchase orders' series (the PO
      // NUMBER's first: Z/RM/00318 -> ZG/RM/...) and takes their Indent Type and that series' GRN
      // Type automatically (body.grnTypeId is ignored); a Direct GRN its chosen GRN Type's series.
      // Else the items' column-L type's series, else SS (grnNumbering).
      const fromPos = await grnNumbering(tx, poIdsTouched, body.grnTypeId, resolved.map((r) => Number(r.itemSnapshot.id)));
      const effectiveGrnTypeId = fromPos.grnTypeId;
      const grnNo = await nextDocumentNumber(tx, 'GRN', when, {
        prefix: CATEGORY_PREFIXES.GRN[fromPos.token],
      });
      const status: GrnStatus = body.post ? 'POSTED' : 'DRAFT';

      let resolvedRequesterName = body.requesterName ?? null;
      if (body.requesterUserId && !resolvedRequesterName) {
        const ru = await txQueryOne<{ employee_name: string }>(tx, 'SELECT employee_name FROM users WHERE id = $1', [body.requesterUserId]);
        if (ru) resolvedRequesterName = ru.employee_name;
      }

      // Saved as a draft first; posting it is postGrn's job, the same step as
      // every other posting route.
      const header = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO grn_headers
           (grn_no, grn_date, grn_time, po_id, supplier_id, grn_type_id,
            invoice_no, invoice_date, challan_no, challan_date, vehicle_no,
            transporter_name, driver_name, lr_no, lr_date,
            received_by_user_id, requester_user_id, requester_name, remarks, status, created_by, updated_by,
            indent_type_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'DRAFT',$20,$20,$21)
         RETURNING id`,
        [
          grnNo, dateStamp(when), timeStamp(), headerPoId, supplierId, effectiveGrnTypeId,
          body.invoiceNo, body.invoiceDate ?? null, body.challanNo, body.challanDate ?? null, body.vehicleNo,
          body.transporterName, body.driverName, body.lrNo, body.lrDate ?? null,
          body.receivedByUserId ?? userId, body.requesterUserId ?? null, resolvedRequesterName, body.remarks, userId,
          fromPos.indentTypeId,
        ],
      );
      if (!header) throw new Error('Failed to create GRN header.');

      const lineIds = await insertGrnLines(tx, header.id, resolved);
      const qcWaived = await auditQcWaivers(tx, req, grnNo, resolved, lineIds);

      // Posting is what moves the balance, assigns MLNs and inwards stock; a
      // draft leaves every PO, MLN and stock balance untouched.
      const posted = body.post ? await postGrn(tx, header.id, userId, [], excess) : null;
      const excessLog = grnExcessAudit(excess.gate.record(), req);

      await auditIn(tx, {
        actor: actorFrom(req), action: body.post ? 'POST' : 'CREATE', entity: 'grn',
        entityId: header.id, entityLabel: grnNo,
        after: {
          grnNo, status, mode: body.mode, lineCount: body.lines.length,
          poCount: poIdsTouched.size, poIds: [...poIdsTouched],
          ...(qcWaived > 0 ? { qcWaived } : {}),
          ...(posted ? { qcStatus: posted.qcStatus, heldForQc: posted.heldForQc } : {}),
          ...excessLog.after,
        },
        ...(excessLog.message ? { message: excessLog.message } : {}),
      });

      return header.id;
    });

    kickImportedItemsSync();
    kickReorderIndentCheck('GRN_COMPLETE', undefined, req.user?.id);
    sendCreated(res, await queryOne('SELECT * FROM grn_headers WHERE id = $1', [id]));
  }),
);

/**
 * Locks the GRN's header and refuses the save unless the GRN is still in the
 * status PUT /grn/:id chose its path by. That status is read before the
 * transaction, and while a long transaction (an inventory sheet sync) holds
 * the database, waiting requests take turns, so another user's post or cancel
 * can commit in between. A second Post of the same draft would rewrite the
 * lines of the GRN the first had just posted; an edit of a GRN cancelled
 * meanwhile put stock that never arrived on it and raised a quality inspection
 * no decision could close (review of 2026-10-17).
 */
async function lockGrnInStatus(
  tx: Queryable, id: number, grnNo: string, expected: GrnStatus,
): Promise<{ supplier_id: number; grn_date: string; updated_at: unknown; classification: GrnClassification; created_by: number | null }> {
  const locked = await txQueryOne<{
    status: GrnStatus; supplier_id: number; grn_date: string; updated_at: unknown; indent_type_id: number | null; grn_type_id: number | null;
    created_by: number | null;
  }>(
    tx, 'SELECT status, supplier_id, grn_date, updated_at, indent_type_id, grn_type_id, created_by FROM grn_headers WHERE id = $1 FOR UPDATE', [id],
  );
  if (!locked) throw NotFoundError('GRN');
  if (locked.status !== expected) {
    throw BusinessRuleError(
      `GRN ${grnNo} has just been ${statusLabel(locked.status).toLowerCase()} by someone else — reload it before saving.`,
      { status: locked.status },
    );
  }
  const typeId = (v: number | null) => (v == null ? null : Number(v));
  return {
    supplier_id: locked.supplier_id, grn_date: locked.grn_date, updated_at: locked.updated_at,
    classification: { indentTypeId: typeId(locked.indent_type_id), grnTypeId: typeId(locked.grn_type_id) },
    created_by: locked.created_by == null ? null : Number(locked.created_by),
  };
}

/**
 * PUT /grn/:id for an already-POSTED GRN (Section 4). Header fields (invoice/
 * challan/vehicle/transporter/driver/LR/dates/remarks/received-by) never
 * touch stock or an MLN, so they stay editable unconditionally. Lines are
 * updated IN PLACE — never deleted/reinserted, since every posted line
 * already owns an immutable MLN (`grn_line_mlns.grn_line_id` is `ON DELETE
 * RESTRICT`) — and a line's quantity fields are locked only once
 * `hasRequisitionConsumption` reports that a Requisition has actually issued
 * stock against that item; everything else on the line (batch, location,
 * packing, remarks, rate/invoice qty) stays editable regardless, since none
 * of it feeds the pooled balance a Requisition may already rely on.
 *
 * A line under quality inspection put into stock only what QC released, so
 * its quantities are QC's: while the inspection is open a corrected received
 * quantity moves no stock and becomes the inspection's received quantity;
 * once QC has decided, the received quantity is locked. Its accepted and
 * rejected quantities are the inspection's and are kept as QC recorded them.
 *
 * Owner 5-Dec-2026 (Part 2, "allow editing after approval"): posting is the
 * GRN's approval, so every save here is an AMENDMENT: it needs a reason, which
 * goes on every history row of the save and on one AMEND audit row holding the
 * lines before and after, each changed field, the stock moved and the lines
 * removed. With grn.adjust a posted line can be REMOVED (removeLineIds: its
 * stock is reversed and the line kept with quantity 0, modules/grn/amend.ts),
 * and the quantity of an item a requisition has drawn on can be corrected. No
 * reduction or removal may take a line's lot below what was already issued
 * from it, whoever saves it.
 */
async function updatePostedGrn(
  req: Request, res: Response, id: number,
  before: { grn_no: string; status: GrnStatus; po_id: number | null },
  body: GrnBody, userId: number,
): Promise<void> {
  const mayAdjust = hasPermission(req, 'grn.adjust');
  const removeIds = [...new Set(body.removeLineIds ?? [])];
  // A reason is required for what only grn.adjust allows (removing a line; correcting the quantity of an item a
  // requisition already drew on, checked per line below). An ordinary correction, allowed before 5-Dec-2026, may
  // give one (it is recorded) but does not have to: the AMEND audit row keeps the old and new values either way.
  const amendReason = String(body.amendReason ?? '').trim();
  if (removeIds.length > 0 || amendReason !== '') {
    const reasonProblem = amendReasonProblem(amendReason);
    if (reasonProblem) throw ValidationError(reasonProblem, [{ field: 'amendReason', message: reasonProblem }]);
  }
  const historyReason = amendReason ? `Amended after posting: ${amendReason}` : 'Corrected after posting';
  if (removeIds.length > 0 && !mayAdjust) {
    throw AuthorizationError(
      `Removing a line of posted GRN ${before.grn_no} is an amendment that needs the right "Amend a posted GRN" (grn.adjust).`,
    );
  }
  if (removeIds.length > 0 && body.confirmAmendment !== true) {
    throw ValidationError(
      'Confirm the removal: what each removed line put into stock is taken back out, and the line stays on the GRN with quantity 0. Nothing was saved.',
      [{ field: 'confirmAmendment', message: 'Confirm the removal of the marked lines.' }],
    );
  }

  await withTransaction(async (tx) => {
    const header = await lockGrnInStatus(tx, id, before.grn_no, 'POSTED');
    assertUnchangedSince(header.updated_at, body.expectedUpdatedAt, `GRN ${before.grn_no}`);
    const supplierId = header.supplier_id;
    await assertReceiverKnown(tx, body.receivedByUserId);
    // Every history row this save writes carries the reason (document_history trigger).
    await setHistoryReason(tx, historyReason);
    const linesBefore = await grnLineSnapshots(tx, id);
    const headerBefore = await grnHeaderSnapshot(tx, id);

    const existingLines = await txQuery<{
      id: number; line_no: number; po_line_id: number | null; item_id: number; item_code: string;
      grn_qty: string; accepted_qty: string | null; rejected_qty: string | null;
      uom_id: number | null; batch_no: string; receipt_location: string;
      qc_id: number | null; qc_status: string | null; qc_accepted: string | null; qc_rejected: string | null;
      qc_required: boolean; voided_at: unknown;
    }>(
      tx,
      `SELECT gl.id, gl.line_no, gl.po_line_id, gl.item_id, gl.item_code, gl.grn_qty, gl.accepted_qty, gl.rejected_qty,
              gl.uom_id, gl.batch_no, gl.receipt_location, COALESCE(gl.qc_required, FALSE) AS qc_required, gl.voided_at,
              qi.id AS qc_id, qi.status AS qc_status, qi.accepted_qty AS qc_accepted, qi.rejected_qty AS qc_rejected
         FROM grn_lines gl
         LEFT JOIN LATERAL (
           SELECT q.id, q.status, q.accepted_qty, q.rejected_qty FROM qc_inspections q
            WHERE q.grn_line_id = gl.id ORDER BY q.id DESC LIMIT 1
         ) qi ON TRUE
        WHERE gl.grn_id = $1 ORDER BY gl.line_no`,
      [id],
    );
    const byId = new Map(existingLines.map((l) => [Number(l.id), l]));
    // A line removed earlier (voided, migration 147) stays on the GRN with quantity 0: it is never sent back nor changed.
    const liveLines = existingLines.filter((l) => l.voided_at == null);

    const existingMode: 'PO' | 'DIRECT' = existingLines.some((l) => l.po_line_id != null) ? 'PO' : 'DIRECT';
    if (body.mode !== existingMode) {
      throw BusinessRuleError(`This GRN was posted in ${existingMode} mode and cannot switch to ${body.mode} mode on edit.`);
    }

    const submittedExisting = body.lines.filter((l) => l.id != null);
    const submittedNew = body.lines.filter((l) => l.id == null);
    const submittedIds = new Set(submittedExisting.map((l) => Number(l.id!)));
    for (const line of submittedExisting) {
      const existing = byId.get(Number(line.id!));
      if (existing && existing.voided_at != null) {
        throw BusinessRuleError(
          `Line ${existing.line_no} (${existing.item_code}) was removed from GRN ${before.grn_no} and can no longer be changed. ` +
          'Reload the GRN. Nothing was saved.',
          { rule: 'GRN_LINE_REMOVED', lineNo: existing.line_no, itemCode: existing.item_code },
        );
      }
    }

    // A posted line is never deleted (its lot number, inspection and ledger trail stay linked:
    // grn_line_mlns is ON DELETE RESTRICT). It is either kept, or removed through removeLineIds.
    const removeSet = new Set(removeIds);
    for (const rid of removeIds) {
      const existing = byId.get(rid);
      if (!existing) {
        throw ValidationError(`Line ${rid} does not belong to GRN ${before.grn_no}.`, [{ field: 'removeLineIds', message: `Line ${rid} is not on this GRN.` }]);
      }
      if (existing.voided_at != null) {
        throw BusinessRuleError(
          `Line ${existing.line_no} (${existing.item_code}) has already been removed from GRN ${before.grn_no}. Reload the GRN. Nothing was saved.`,
          { rule: 'GRN_LINE_REMOVED', lineNo: existing.line_no, itemCode: existing.item_code },
        );
      }
      if (submittedIds.has(rid)) {
        throw ValidationError(
          `Line ${existing.line_no} (${existing.item_code}) is both kept and removed in this save. Choose one.`,
          [{ field: 'removeLineIds', message: `Line ${existing.line_no} is also among the lines kept.` }],
        );
      }
    }
    if (removeIds.length > 0 && header.created_by == null) {
      throw BusinessRuleError(
        `GRN ${before.grn_no} was imported from the Store GRN sheet, which remains the record of its lines, so a line cannot be removed here. ` +
        'Correct the sheet. Quantities and details can still be corrected here. Nothing was saved.',
        { rule: 'GRN_AMEND_SHEET_OWNED', grnNo: before.grn_no },
      );
    }
    for (const existing of liveLines) {
      if (!submittedIds.has(Number(existing.id)) && !removeSet.has(Number(existing.id))) {
        throw BusinessRuleError(
          `Line ${existing.line_no} (${existing.item_code}) has already been posted and assigned a lot number. ` +
          (mayAdjust
            ? 'To take it off the GRN, mark it as removed: what it put into stock is then reversed. Nothing was saved.'
            : 'It cannot be removed without the right "Amend a posted GRN" (grn.adjust). Correct its quantity instead, or cancel this GRN and raise a fresh one.'),
          { rule: 'GRN_POSTED_LINE_MISSING', lineNo: existing.line_no, itemCode: existing.item_code },
        );
      }
    }
    if (liveLines.length - removeIds.length + submittedNew.length <= 0) {
      throw BusinessRuleError(
        `Removing every line would leave GRN ${before.grn_no} empty. Cancel the GRN instead (its stock is reversed the same way). Nothing was saved.`,
        { rule: 'GRN_AMEND_EMPTY', grnNo: before.grn_no },
      );
    }

    const poIdsTouched = new Set<number>();
    if (before.po_id) poIdsTouched.add(before.po_id);
    // Owner rule 3-Dec-2026: a corrected or added quantity above what is outstanding needs the confirmation.
    const excess = await grnExcessContext(tx, body);
    const overLines: ExcessLine[] = [];

    if (body.invoiceNo.trim()) {
      const dupe = await txQueryOne<{ grn_no: string }>(
        tx,
        `SELECT grn_no FROM grn_headers
          WHERE supplier_id = $1 AND lower(invoice_no) = lower($2) AND status <> 'CANCELLED' AND id <> $3`,
        [supplierId, body.invoiceNo.trim(), id],
      );
      if (dupe) {
        throw BusinessRuleError(
          `Invoice ${body.invoiceNo.trim()} for this supplier has already been received on GRN ${dupe.grn_no}. ` +
          `If this is genuinely a different delivery, use a distinct invoice number.`,
        );
      }
    }

    const maxLineNo = existingLines.reduce((m, l) => Math.max(m, l.line_no), 0);
    const grnDate = body.grnDate ?? toDateOnly(header.grn_date);

    // Removed lines first (grn.adjust): what each put into stock is reversed, its open inspections are
    // closed and it is kept with quantity 0, so its PO line's received quantity and Pending GRN follow.
    const removedLines: VoidedLineEffect[] = [];
    for (const rid of removeIds) {
      const existing = byId.get(rid)!;
      if (existing.po_line_id) {
        const balance = await lockPoLineBalance(tx, existing.po_line_id);
        poIdsTouched.add(Number(balance.po_id));
      }
      removedLines.push(await voidPostedGrnLine(
        tx,
        {
          id: Number(existing.id), line_no: existing.line_no, item_id: Number(existing.item_id), item_code: existing.item_code,
          po_line_id: existing.po_line_id == null ? null : Number(existing.po_line_id), grn_qty: existing.grn_qty,
          accepted_qty: existing.accepted_qty, uom_id: existing.uom_id, batch_no: existing.batch_no, receipt_location: existing.receipt_location,
        },
        { grnId: id, grnNo: before.grn_no, grnDate, supplierId, userId, reason: amendReason },
      ));
    }
    const stockMoves: { lineNo: number; itemCode: string; qty: string }[] = [];

    for (const line of submittedExisting) {
      const existing = byId.get(Number(line.id!));
      if (!existing) {
        throw ValidationError(`Line ${line.id} does not belong to this GRN.`);
      }
      if (body.mode === 'PO' && line.poLineId !== existing.po_line_id) {
        throw BusinessRuleError(
          `Line ${existing.line_no} (${existing.item_code}) has already been posted — its purchase order line cannot be changed. ` +
          `Remove the line item selection and add it as a new line instead.`,
        );
      }
      if (body.mode === 'DIRECT' && line.itemId !== existing.item_id) {
        throw BusinessRuleError(
          `Line ${existing.line_no} (${existing.item_code}) has already been posted — its item cannot be changed. ` +
          `Add the new item as a separate line instead.`,
        );
      }

      // A posted line was received under its QC requirement: held for inspection, or put
      // into stock. Flipping the flag now would describe a receipt that did not happen
      // (it used to be stored as sent, moving nothing).
      if (line.qcRequired !== undefined && Boolean(line.qcRequired) !== Boolean(existing.qc_required)) {
        throw BusinessRuleError(
          `Line ${existing.line_no} (${existing.item_code}) has been posted ${existing.qc_required ? 'and held for quality inspection' : 'into stock without inspection'} — ` +
          'its QC Required setting can no longer be changed. Other details on this line remain editable.',
          { itemCode: existing.item_code, lineNo: existing.line_no, qcRequired: Boolean(existing.qc_required) },
        );
      }

      const underQc = existing.qc_id != null;
      // While its inspection is open a held line carries no split: one posted before
      // 2026-10-18 may still hold the accepted and rejected quantities its client sent,
      // and keeping them showed a split nobody had decided and failed the line's own
      // CHECK (accepted + rejected = received) once the received quantity was corrected.
      const qcOpen = underQc && isOpenQcStatus(existing.qc_status!);
      const newGrnQty = toQty(line.grnQty);
      const newAccepted = qcOpen ? null : underQc ? existing.accepted_qty
        : line.acceptedQty == null || line.acceptedQty === '' ? null : toQty(line.acceptedQty);
      const newRejected = qcOpen ? null : underQc ? existing.rejected_qty
        : line.rejectedQty == null || line.rejectedQty === '' ? null : toQty(line.rejectedQty);
      const oldUsable = usableQtyOf(existing);
      const newUsable = usableQtyOf({ grn_qty: newGrnQty, accepted_qty: newAccepted });
      const receivedChanged = dec(newGrnQty).minus(dec(existing.grn_qty)).abs().greaterThan(0.00005);
      const qtyChanged = receivedChanged || (!underQc && dec(newUsable).minus(dec(oldUsable)).abs().greaterThan(0.00005));
      if (receivedChanged) {
        // A corrected received quantity follows the whole-number rule too (lines F15).
        const at = body.lines.indexOf(line);
        assertWholeUnitQuantities([{
          field: `lines.${at}.grnQty`, lineNo: at + 1, itemCode: existing.item_code, qty: line.grnQty,
          unitCode: (await itemUnitCodes(tx, [existing.item_id])).get(Number(existing.item_id)),
        }]);
      }

      if (qtyChanged) {
        if (underQc) {
          if (!isOpenQcStatus(existing.qc_status!)) {
            throw BusinessRuleError(
              `${existing.item_code} (line ${existing.line_no}) has been through quality inspection ` +
              `(${qcStatusLabel(existing.qc_status!)}) — its received quantity can no longer be corrected. ` +
              `Other details on this line remain editable.`,
              { itemCode: existing.item_code, lineNo: existing.line_no, qcStatus: existing.qc_status },
            );
          }
          const recorded = dec(existing.qc_accepted ?? '0').plus(dec(existing.qc_rejected ?? '0'));
          if (dec(newGrnQty).lessThan(recorded)) {
            throw BusinessRuleError(
              `${existing.item_code} (line ${existing.line_no}): QC has already recorded ${toQty(recorded)} as accepted ` +
              `or rejected, so the received quantity cannot go below that.`,
              { itemCode: existing.item_code, lineNo: existing.line_no, recordedByQc: toQty(recorded) },
            );
          }
        } else {
          // grn.adjust (owner 5-Dec-2026): the item-level lock gives way to the line's own lot (below),
          // which nobody may take under what was already issued from it.
          const consumed = await hasRequisitionConsumption(tx, existing.item_id);
          if (consumed && !mayAdjust) {
            throw BusinessRuleError(
              `${existing.item_code} (line ${existing.line_no}) has already been issued against a Requisition — ` +
              `its received quantity can no longer be corrected without the right "Amend a posted GRN" (grn.adjust). ` +
              `Other details on this line remain editable.`,
              { itemCode: existing.item_code, lineNo: existing.line_no },
            );
          }
          if (dec(newUsable).lessThan(dec(oldUsable))) {
            await assertLotKeepsIssued(tx, { id: Number(existing.id), line_no: existing.line_no, item_code: existing.item_code }, newUsable);
          }
        }
        if (body.mode === 'PO' && existing.po_line_id) {
          const balance = await lockPoLineBalance(tx, existing.po_line_id);
          // A reduction gives quantity back to its PO line, which no status of the order refuses (a
          // short-closed or completed order is re-derived below); only an increase is a receipt.
          if (dec(newGrnQty).greaterThan(dec(existing.grn_qty))) {
            const over: QtyExcess | null = assertGrnReceiptAllowed(balance, newGrnQty, existing.grn_qty, { allowExcess: excess.allowed });
            if (over) {
              const fy = await financialYearsOf(tx, 'purchase_order_headers', [Number(balance.po_id)]);
              overLines.push(grnExcessLine(balance, dec(newGrnQty), existing.grn_qty, body.lines.indexOf(line) + 1, 1, fy.get(Number(balance.po_id)) || null));
            }
          }
          poIdsTouched.add(Number(balance.po_id));
        }
      }

      // Rate is a DIRECT-mode-only correction — a PO-mode line's rate is a
      // locked snapshot of the purchase order's own price (never editable
      // from the GRN, on create or on edit) and stays untouched here.
      const newRate = body.mode === 'DIRECT' && line.rate != null && line.rate !== '' ? toRate(line.rate) : null;

      const allocationsJson = line.labelAllocations && line.labelAllocations.length > 0
        ? JSON.stringify(line.labelAllocations)
        : null;

      await tx.query(
        `UPDATE grn_lines
            SET grn_qty = $2, invoice_qty = $3, accepted_qty = $4, rejected_qty = $5,
                receipt_location = $6, batch_no = $7, package_count = $8, packing_type = $9,
                expiry_date = $10, label_count = $11, label_qty = $12, remarks = $13,
                rate = COALESCE($14, rate), label_allocations = $15,
                updated_at = now()
          WHERE id = $1`,
        [
          existing.id, newGrnQty,
          line.invoiceQty == null || line.invoiceQty === '' ? null : toQty(line.invoiceQty),
          newAccepted, newRejected,
          line.location, line.batchNo,
          line.packageCount ?? null,
          line.packingType, line.expiryDate ?? null,
          line.labelCount == null || line.labelCount === '' ? null : toQty(line.labelCount),
          line.labelQty == null || line.labelQty === '' ? null : toQty(line.labelQty),
          line.remarks, newRate, allocationsJson,
        ],
      );

      if (qtyChanged && underQc) {
        // The material is still held, so stock does not move: the inspection
        // now checks the corrected quantity.
        await tx.query(
          'UPDATE qc_inspections SET received_qty = $2, updated_at = now() WHERE id = $1',
          [existing.qc_id, newGrnQty],
        );
      } else if (qtyChanged) {
        const delta = dec(newUsable).minus(dec(oldUsable));
        await adjustGrnLineStock(
          tx,
          { id: existing.id, item_id: existing.item_id, po_line_id: existing.po_line_id, grn_qty: newGrnQty, accepted_qty: newAccepted, uom_id: existing.uom_id, batch_no: line.batchNo, receipt_location: line.location },
          toQty(delta),
          { grnId: id, grnNo: before.grn_no, grnDate, supplierId: supplierId, userId },
        );
        if (!delta.isZero()) stockMoves.push({ lineNo: existing.line_no, itemCode: existing.item_code, qty: toQty(delta) });
      }
    }

    // Brand-new lines added to an already-posted GRN are received at once,
    // through the same step as a posting — an item that needs inspection is
    // held for QC — and adding stock never conflicts with anything a
    // Requisition already relied on.
    let heldForQc = 0;
    let qcWaived = 0;
    if (submittedNew.length > 0) {
      const { resolved, supplierId: newSupplierId, poIdsTouched: newPoIds, excess: newOver } =
        await resolveGrnLines(tx, body.mode, submittedNew, new Map(), body.lines, excess.allowed);
      overLines.push(...newOver);
      await excess.gate.check(tx, overLines);
      applyItemQcRule(req, resolved, body.lines);
      // A GRN never mixes suppliers (existing invariant) — a brand-new line
      // must resolve to the SAME supplier this GRN was already posted under.
      if (body.mode === 'PO' && newSupplierId !== supplierId) {
        throw BusinessRuleError(
          `The new line(s) belong to a different supplier than this GRN's existing lines. ` +
          `A single GRN must be raised for one supplier — create a separate GRN for that supplier instead.`,
        );
      }
      if (body.mode === 'DIRECT' && body.supplierId != null && body.supplierId !== supplierId) {
        throw BusinessRuleError(
          `This GRN was posted for a different supplier — its supplier cannot be changed on edit. ` +
          `Create a separate GRN for the other supplier instead.`,
        );
      }
      const newLineIds = await insertGrnLines(tx, id, resolved, maxLineNo + 1);
      qcWaived = await auditQcWaivers(tx, req, before.grn_no, resolved, newLineIds);
      for (const poId of newPoIds) poIdsTouched.add(poId);
      const received = await receiveLines(
        tx, { id, grnNo: before.grn_no, grnDate, supplierId }, await loadLinesToReceive(tx, id, newLineIds), userId,
      );
      heldForQc = received.heldForQc;
    }
    // A removed line's inspections no longer count: the GRN's QC status follows its remaining lines.
    if (heldForQc > 0 || removedLines.length > 0) await refreshGrnQcStatus(tx, id);

    // All PO lines on this GRN (pre-existing + newly added) resolve their
    // own po_line_id independently either way — this is only the same
    // single-PO display convenience the create/draft path already computes.
    // A removed line no longer counts: its order is still re-derived (poIdsTouched).
    const oldPoIds = new Set<number>();
    for (const l of liveLines) if (l.po_line_id) {
      const b = await txQueryOne<{ po_id: number }>(tx, 'SELECT po_id FROM purchase_order_lines WHERE id = $1', [l.po_line_id]);
      if (b) oldPoIds.add(Number(b.po_id));
    }
    const allLinePoIds = new Set<number>(
      (await txQuery<{ po_id: number }>(
        tx,
        `SELECT DISTINCT pol.po_id FROM grn_lines gl JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
          WHERE gl.grn_id = $1 AND gl.voided_at IS NULL`,
        [id],
      )).map((r) => Number(r.po_id)),
    );
    // An older GRN whose header names its PO while no line links one keeps that PO, as before.
    if (allLinePoIds.size === 0 && oldPoIds.size === 0 && before.po_id) allLinePoIds.add(Number(before.po_id));
    const headerPoId = allLinePoIds.size === 1 ? [...allLinePoIds][0]! : null;
    const kept = await keptGrnClassification(tx, before.grn_no, header.classification, allLinePoIds, oldPoIds, body.grnTypeId);

    let resolvedRequesterName = body.requesterName ?? null;
    if (body.requesterUserId && !resolvedRequesterName) {
      const ru = await txQueryOne<{ employee_name: string }>(tx, 'SELECT employee_name FROM users WHERE id = $1', [body.requesterUserId]);
      if (ru) resolvedRequesterName = ru.employee_name;
    }

    await tx.query(
      `UPDATE grn_headers
          SET po_id = $2, grn_type_id = $3, grn_date = COALESCE($4, grn_date), invoice_no = $5, invoice_date = $6,
              challan_no = $7, challan_date = $8, vehicle_no = $9, transporter_name = $10, driver_name = $11,
              lr_no = $12, lr_date = $13, received_by_user_id = COALESCE($14::bigint, received_by_user_id),
              requester_user_id = CASE WHEN $15::text IS NOT NULL THEN $16::bigint ELSE requester_user_id END,
              requester_name = CASE WHEN $15::text IS NOT NULL THEN $17 ELSE requester_name END,
              remarks = $18,
              indent_type_id = $20,
              updated_at = now(), updated_by = $19
        WHERE id = $1`,
      [
        id, headerPoId, kept.grnTypeId, body.grnDate ?? null, body.invoiceNo, body.invoiceDate ?? null,
        body.challanNo, body.challanDate ?? null, body.vehicleNo, body.transporterName, body.driverName,
        // An edit that names no employee keeps the one recorded, or none (it used to become the editor).
        body.lrNo, body.lrDate ?? null, body.receivedByUserId ?? null,
        body.requesterUserId !== undefined ? 'SET' : null,
        body.requesterUserId ?? null,
        resolvedRequesterName,
        body.remarks, userId, kept.indentTypeId,
      ],
    );

    for (const poId of poIdsTouched) await recomputePoStatus(tx, poId);
    await syncGrnPostToLogbookAndFms(tx, id, userId);
    // Corrected quantities alone (no new line) are checked here; the whole edit rolls back on a 409.
    await excess.gate.check(tx, overLines);
    const excessLog = grnExcessAudit(excess.gate.record(), req);

    // One AMEND row: the lines and header before and after, each changed field, the stock moved and the lines removed.
    const linesAfter = await grnLineSnapshots(tx, id);
    const headerAfter = await grnHeaderSnapshot(tx, id);
    await auditIn(tx, {
      actor: actorFrom(req), action: 'AMEND', entity: 'grn', entityId: id, entityLabel: before.grn_no,
      before: { header: headerBefore, lines: linesBefore, lineCount: liveLines.length },
      after: {
        header: headerAfter, lines: linesAfter,
        changes: { header: diffFields(headerBefore, headerAfter, GRN_HEADER_FIELDS), lines: diffLines(linesBefore, linesAfter, GRN_LINE_FIELDS) },
        lineCount: liveLines.length - removedLines.length + submittedNew.length,
        newLines: submittedNew.length, removedLines, stockMoves, poIds: [...poIdsTouched], heldForQc,
        ...(qcWaived > 0 ? { qcWaived } : {}),
        amendedBy: { userId, mayAdjust },
        ...excessLog.after,
      },
      message: `${historyReason}${excessLog.message ? ` | ${excessLog.message}` : ''}`,
    });
  });

  sendOk(res, await queryOne('SELECT * FROM grn_headers WHERE id = $1', [id]));
}

router.put(
  '/:id',
  // 5-Dec-2026: an amendment of a posted GRN is also open to grn.adjust holders (the right that removes lines).
  requireAnyPermission('grn.edit', 'grn.adjust'),
  idempotent(),
  validateBody(grnSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as GrnBody;
    const userId = req.user!.id;

    // This status only picks the path: each path reads it again under the row
    // lock (lockGrnInStatus) before it writes anything.
    const before = await queryOne<{ grn_no: string; status: GrnStatus; po_id: number | null; financial_year: string }>(
      'SELECT grn_no, status, po_id, financial_year FROM grn_headers WHERE id = $1', [id],
    );
    if (!before) throw NotFoundError('GRN');
    assertGrnEditable(before.status, before.grn_no);
    // A draft and a posted GRN alike: the number belongs to its financial year's register (migration
    // 120, chk_grn_fy), so a readable 422 instead of the constraint error when the date crosses 1 April.
    if (body.grnDate) assertDateInFinancialYear(body.grnDate, before.financial_year, 'GRN', 'grnDate');

    // Posting is the approval step whichever route it arrives by — the same rule
    // POST /grn and POST /grn/:id/post already apply. Without it, a user with
    // edit but not approve rights could post a draft simply by saving it.
    if (body.post && before.status === 'DRAFT' && !req.user!.permissions.has('grn.approve')) {
      throw ValidationError('You can save this GRN as a draft, but posting it requires the GRN approve permission.');
    }

    // A POSTED GRN has already issued MLNs (immutable, never deleted/
    // reissued — Part 2), so it cannot go through the wipe-and-reinsert path
    // below. It stays genuinely editable in place instead, gated per item by
    // `hasRequisitionConsumption` rather than locked wholesale (Section 4).
    if (before.status === 'POSTED') {
      await updatePostedGrn(req, res, id, before, body, userId);
      return;
    }

    await withTransaction(async (tx) => {
      const locked = await lockGrnInStatus(tx, id, before.grn_no, 'DRAFT');
      assertUnchangedSince(locked.updated_at, body.expectedUpdatedAt, `GRN ${before.grn_no}`);
      // A waiver an authorised user gave on this draft survives an ordinary re-save.
      const priorWaivers = await draftWaivers(tx, id);
      const oldPoIds = new Set((await txQuery<{ po_id: number }>(
        tx,
        `SELECT DISTINCT pol.po_id FROM grn_lines gl JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
          WHERE gl.grn_id = $1`,
        [id],
      )).map((r) => Number(r.po_id)));
      await tx.query('DELETE FROM grn_lines WHERE grn_id = $1', [id]);

      // A DRAFT contributes nothing to any PO balance, so prior quantities are
      // zero — re-saving a draft can never fail against its own earlier entry.
      const excess = await grnExcessContext(tx, body);
      const { resolved, supplierId: resolvedSupplierId, poIdsTouched, excess: overLines } =
        await resolveGrnLines(tx, body.mode, body.lines, new Map(), body.lines, excess.allowed);
      await excess.gate.check(tx, overLines);
      applyItemQcRule(req, resolved, body.lines, priorWaivers);
      await assertReceiverKnown(tx, body.receivedByUserId);
      const supplierId = body.mode === 'DIRECT' ? body.supplierId! : resolvedSupplierId;
      const headerPoId = poIdsTouched.size === 1 ? [...poIdsTouched][0]! : null;
      const kept = await keptGrnClassification(tx, before.grn_no, locked.classification, poIdsTouched, oldPoIds, body.grnTypeId);

      if (body.invoiceNo.trim()) {
        const dupe = await txQueryOne<{ grn_no: string }>(
          tx,
          `SELECT grn_no FROM grn_headers
            WHERE supplier_id = $1 AND lower(invoice_no) = lower($2) AND status <> 'CANCELLED' AND id <> $3`,
          [supplierId, body.invoiceNo.trim(), id],
        );
        if (dupe) {
          throw BusinessRuleError(
            `Invoice ${body.invoiceNo.trim()} for this supplier has already been received on GRN ${dupe.grn_no}. ` +
            `If this is genuinely a different delivery, use a distinct invoice number.`,
          );
        }
      }

      const status: GrnStatus = body.post ? 'POSTED' : before.status;
      if (body.post) assertGrnTransition(before.status, 'POSTED');

      let resolvedRequesterName = body.requesterName ?? null;
      if (body.requesterUserId && !resolvedRequesterName) {
        const ru = await txQueryOne<{ employee_name: string }>(tx, 'SELECT employee_name FROM users WHERE id = $1', [body.requesterUserId]);
        if (ru) resolvedRequesterName = ru.employee_name;
      }

      await tx.query(
        `UPDATE grn_headers
            SET po_id = $2, supplier_id = $3, grn_type_id = $4,
                grn_date = COALESCE($5, grn_date), invoice_no = $6, invoice_date = $7,
                challan_no = $8, challan_date = $9, vehicle_no = $10,
                transporter_name = $11, driver_name = $12, lr_no = $13, lr_date = $14,
                received_by_user_id = COALESCE($15::bigint, received_by_user_id),
                requester_user_id = CASE WHEN $16::text IS NOT NULL THEN $17::bigint ELSE requester_user_id END,
                requester_name = CASE WHEN $16::text IS NOT NULL THEN $18 ELSE requester_name END,
                remarks = $19, indent_type_id = $21,
                updated_at = now(), updated_by = $20
          WHERE id = $1`,
        [
          id, headerPoId, supplierId, kept.grnTypeId,
          body.grnDate ?? null, body.invoiceNo, body.invoiceDate ?? null,
          body.challanNo, body.challanDate ?? null, body.vehicleNo,
          body.transporterName, body.driverName, body.lrNo, body.lrDate ?? null,
          // An edit that names no employee keeps the one recorded, or none (it used to become the editor).
          body.receivedByUserId ?? null,
          body.requesterUserId !== undefined ? 'SET' : null,
          body.requesterUserId ?? null,
          resolvedRequesterName,
          body.remarks, userId, kept.indentTypeId,
        ],
      );

      const lineIds = await insertGrnLines(tx, id, resolved);
      const qcWaived = await auditQcWaivers(tx, req, before.grn_no, resolved, lineIds);

      // Only a DRAFT reaches this path, so `body.post` here always means
      // "posting for the first time" — the same step as every other posting
      // route, never a second inward. The OLD PO is recomputed too when the
      // edit changed which PO(s) the GRN references.
      const posted = body.post ? await postGrn(tx, id, userId, [before.po_id], excess) : null;
      const excessLog = grnExcessAudit(excess.gate.record(), req);

      await auditIn(tx, {
        actor: actorFrom(req), action: body.post ? 'POST' : 'UPDATE', entity: 'grn',
        entityId: id, entityLabel: before.grn_no,
        before,
        after: {
          status, mode: body.mode, lineCount: body.lines.length, poIds: [...poIdsTouched],
          ...(qcWaived > 0 ? { qcWaived } : {}),
          ...(posted ? { qcStatus: posted.qcStatus, heldForQc: posted.heldForQc } : {}),
          ...excessLog.after,
        },
        ...(excessLog.message ? { message: excessLog.message } : {}),
      });
    });

    sendOk(res, await queryOne('SELECT * FROM grn_headers WHERE id = $1', [id]));
  }),
);

/* ── POST /grn/:id/post ─────────────────────────────────────────────────────── */

const postBodySchema = z.object({
  /** Owner rule 3-Dec-2026: posting lines above what is outstanding needs the confirmation and its reason. */
  excessConfirmed: z.boolean().optional(),
  excessReason: z.string().trim().max(500).nullable().optional(),
});

router.post(
  '/:id/post',
  requirePermission('grn.approve'),
  idempotent(),
  validateBody(postBodySchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as z.infer<typeof postBodySchema>;

    const result = await withTransaction(async (tx) => {
      const grn = await txQueryOne<{ grn_no: string; status: GrnStatus }>(
        tx, 'SELECT grn_no, status FROM grn_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!grn) throw NotFoundError('GRN');
      assertNotAlready('GRN', grn.grn_no, grn.status, 'POSTED');
      assertGrnTransition(grn.status, 'POSTED');

      const excess = await grnExcessContext(tx, body);
      const posted = await postGrn(tx, id, req.user!.id, [], excess);
      const excessLog = grnExcessAudit(excess.gate.record(), req);

      await auditIn(tx, {
        actor: actorFrom(req), action: 'POST', entity: 'grn', entityId: id,
        entityLabel: grn.grn_no, before: { status: grn.status },
        after: {
          status: 'POSTED', poIds: posted.poIds, poStatuses: posted.poStatuses,
          qcStatus: posted.qcStatus, heldForQc: posted.heldForQc,
          ...excessLog.after,
        },
        ...(excessLog.message ? { message: excessLog.message } : {}),
      });

      return { grnNo: grn.grn_no, poStatuses: posted.poStatuses, qcStatus: posted.qcStatus, heldForQc: posted.heldForQc };
    });

    kickImportedItemsSync();
    kickReorderIndentCheck('GRN_COMPLETE', undefined, req.user?.id);
    sendOk(res, {
      ...result,
      message: (result.poStatuses.length > 0
        ? `GRN ${result.grnNo} has been posted. Purchase order status: ${result.poStatuses.map((s) => s.replace(/_/g, ' ').toLowerCase()).join(', ')}.`
        : `GRN ${result.grnNo} has been posted.`) + qcHoldNote(result.heldForQc),
    });
  }),
);

/* ── POST /grn/:id/cancel ───────────────────────────────────────────────────── */

router.post(
  '/:id/cancel',
  requirePermission('grn.approve'),
  idempotent(),
  validateBody(z.object({ reason: z.string().trim().max(1000).optional() })),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { reason: rawReason } = req.body as { reason?: string };
    const reason = (rawReason ?? '').trim() || null;

    const result = await withTransaction(async (tx) => {
      const grn = await txQueryOne<{ grn_no: string; status: GrnStatus; grn_date: string; supplier_id: number }>(
        tx, 'SELECT grn_no, status, grn_date, supplier_id FROM grn_headers WHERE id = $1 FOR UPDATE', [id],
      );
      if (!grn) throw NotFoundError('GRN');
      // Without this a second cancel sailed through (same-state transitions are
      // allowed for saves) and replaced the original reason, time and person.
      assertNotAlready('GRN', grn.grn_no, grn.status, 'CANCELLED');
      assertGrnTransition(grn.status, 'CANCELLED');
      const wasPosted = grn.status === 'POSTED';

      const lines = await txQuery<{
        id: number; po_line_id: number | null; item_id: number; item_code: string; grn_qty: string;
        accepted_qty: string | null; uom_id: number | null; batch_no: string; receipt_location: string;
      }>(
        tx,
        `SELECT id, po_line_id, item_id, item_code, grn_qty, accepted_qty, uom_id, batch_no, receipt_location
           FROM grn_lines WHERE grn_id = $1 ORDER BY line_no`,
        [id],
      );
      const poIdsTouched = new Set<number>();
      for (const l of lines) {
        if (l.po_line_id == null) continue;
        const balance = await txQueryOne<{ po_id: number }>(
          tx, 'SELECT po_id FROM purchase_order_lines WHERE id = $1', [l.po_line_id],
        );
        if (balance) poIdsTouched.add(Number(balance.po_id));
      }

      // Only what the receipt actually put into stock comes back out. A line
      // held for quality inspection put in nothing, or only what QC released;
      // cancelling used to take every line's received quantity out, including
      // stock that had never come in (A7 F04). A DRAFT never moved stock or
      // issued an MLN at all (Part 2/6/8).
      const inStock = wasPosted ? await stockReceivedByGrnLine(tx, id) : new Map<number, string>();
      const toReverse = lines.filter((l) => inStock.has(Number(l.id))).map((l) => ({ line: l, qty: inStock.get(Number(l.id))! }));

      if (wasPosted) {
        // Same real relationship as the edit-lock (Section 4): reversing a
        // posted receipt whose item is still issued against a Requisition
        // would try to pull the pooled balance below what that Requisition
        // relies on — refuse cleanly instead of letting the item's own nonneg
        // stock constraint fail as a raw DB error. Issues that were reversed
        // gave their stock back and no longer count.
        for (const { line: l } of toReverse) {
          const consumed = await hasRequisitionConsumption(tx, l.item_id);
          if (consumed) {
            throw BusinessRuleError(
              `${grn.grn_no} cannot be cancelled — ${l.item_code} has already been issued against a Requisition ` +
              `and that issue still stands, so reversing this receipt could take its stock below zero. ` +
              `Reverse that issue slip first, or correct the GRN's other details instead of cancelling it.`,
              { itemCode: l.item_code },
            );
          }
        }
        // Stock that left another way (a direct issue, an adjustment, a sheet
        // sync) is checked here too, before anything is written.
        await assertGrnCancelCovered(tx, grn.grn_no, toReverse.map(({ line, qty }) => ({ item_id: line.item_id, qty })));
      }

      await tx.query(
        `UPDATE grn_headers
            SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = $2,
                cancel_reason = $3, updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [id, req.user!.id, reason],
      );

      // Reversing a posted receipt gives the quantity back on EVERY purchase
      // order this GRN touched; each may fall from COMPLETED to
      // PARTIALLY_RECEIVED or back to OPEN, which recompute handles (ADR-003).
      const poStatuses: string[] = [];
      for (const poId of poIdsTouched) poStatuses.push(await recomputePoStatus(tx, poId));

      // The MLN rows themselves are never deleted; their "cancelled" status is
      // answered by joining to grn_headers.status, not erased here.
      for (const { line, qty } of toReverse) {
        await reverseGrnLine(tx, line, qty, {
          grnId: id, grnNo: grn.grn_no, grnDate: toDateOnly(grn.grn_date),
          supplierId: grn.supplier_id, userId: req.user!.id,
        });
      }

      // Inspections still waiting for a decision are closed: none of their
      // material is in stock, and a pass would add the stock of a receipt that
      // no longer exists.
      const qcInspectionsClosed = await closeOpenInspections(tx, id, `GRN cancelled: ${reason}`);
      if (qcInspectionsClosed > 0) await refreshGrnQcStatus(tx, id);

      await auditIn(tx, {
        actor: actorFrom(req), action: 'CANCEL', entity: 'grn', entityId: id,
        entityLabel: grn.grn_no, before: { status: grn.status },
        after: {
          status: 'CANCELLED', poIds: [...poIdsTouched], poStatuses, stockReversed: toReverse.length > 0,
          linesReversed: toReverse.map(({ line, qty }) => ({ itemCode: line.item_code, qty })), qcInspectionsClosed,
        },
        message: reason,
      });

      return {
        grnNo: grn.grn_no, poStatuses, poCount: poIdsTouched.size, wasPosted, linesReversed: toReverse.length, qcInspectionsClosed,
      };
    });

    if (result.wasPosted) {
      kickReorderIndentCheck('GRN_CANCEL', undefined, req.user?.id);
    }

    const qcNote = result.qcInspectionsClosed > 0
      ? ` ${result.qcInspectionsClosed} open quality inspection(s) were closed.`
      : '';
    // A Direct GRN touched no purchase order, so nothing returned to a PO balance: its
    // cancel said so all the same (2026-10-17 E2E run, S3-D5).
    const poNote = result.poCount > 0 ? ' its quantities returned to the purchase order balance' : '';
    sendOk(res, {
      ...result,
      message: !result.wasPosted
        ? `Draft GRN ${result.grnNo} has been cancelled.`
        : result.linesReversed > 0
          ? `GRN ${result.grnNo} has been cancelled —${poNote}${poNote ? ' and' : ''} stock was reversed.${qcNote}`
          : `GRN ${result.grnNo} has been cancelled${poNote ? ` —${poNote}` : ''}. ` +
            `None of its material had entered stock, so stock is unchanged.${qcNote}`,
    });
  }),
);

/* ── DELETE (drafts only) ───────────────────────────────────────────────────── */

router.delete(
  '/:id',
  requirePermission('grn.delete'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const grn = await queryOne<{ grn_no: string; status: GrnStatus }>(
      'SELECT grn_no, status FROM grn_headers WHERE id = $1', [id],
    );
    if (!grn) throw NotFoundError('GRN');
    if (grn.status !== 'DRAFT') {
      throw BusinessRuleError(
        `Only draft GRNs can be deleted. GRN ${grn.grn_no} is ${grn.status.toLowerCase()} — cancel it instead so the receipt history is preserved.`,
      );
    }

    await withTransaction(async (tx) => {
      await auditIn(tx, {
        actor: actorFrom(req), action: 'DELETE', entity: 'grn', entityId: id,
        entityLabel: grn.grn_no, before: grn,
      });
      await tx.query('DELETE FROM grn_headers WHERE id = $1', [id]);
    });

    sendOk(res, { deleted: true, message: `Draft GRN ${grn.grn_no} has been deleted.` });
  }),
);

/* ── Print-view / PDF / Excel (p2-docs) ───────────────────────────────────────
   The final soft-copy Goods Receipt Note: one model from the database (modules/documents),
   rendered as the preview, the PDF and the Excel copy. Previewing needs the view
   right; the PDF and the Excel copy are printable copies and need the print right. */

router.get(
  '/:id/print-view',
  requirePermission('grn.view'),
  asyncHandler(async (req, res) => { await sendDocumentHtml(res, 'grn', idParam(req)); }),
);

router.get(
  '/:id/pdf',
  requirePermission('grn.view', 'grn.print'),
  asyncHandler(async (req, res) => { await sendDocumentPdf(req, res, 'grn', idParam(req)); }),
);

router.get(
  '/:id/xlsx',
  requirePermission('grn.view', 'grn.print'),
  asyncHandler(async (req, res) => { await sendDocumentXlsx(req, res, 'grn', idParam(req)); }),
);

/* ── Analysis (SRS §12 reporting) ────────────────────────────────────────────
 * Consolidated into a small number of genuinely distinct, filterable views
 * rather than one endpoint per named report in the reference spec — the same
 * "Item-wise" table answers Item Receipt Analysis / Item-wise GRN / Rate
 * Analysis at once by sorting/filtering, which is what the reference spec
 * itself asks for ("Do not create meaningless duplicate reports"). Dashboard
 * cards and date/supplier/item trend breakdowns are already served generically
 * by the existing /analytics endpoints (GrnAnalysis.tsx) and are not
 * duplicated here.
 *
 * These need the GRN analysis right, not just the view right: they consolidate
 * received value by supplier and item, which a view-only role had no business
 * reading in bulk. Every role that holds grn.analyze (Purchase Head, Store User,
 * Management) keeps them; the GRN Analysis screen itself draws from /analytics,
 * whose rights are unchanged.
 * ──────────────────────────────────────────────────────────────────────── */

router.get(
  '/analysis/po-wise',
  requirePermission('grn.analyze'),
  validateQuery(z.object({
    search: z.string().trim().max(200).optional(),
    supplierId: csvIdArray,
    status: csvArray,
    fy: fyFilter,
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(25),
  })),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<{ search?: string; supplierId?: number[]; status?: string[]; fy?: string[]; page: number; pageSize: number }>(res);
    const b = new SqlBuilder();
    b.addIn('h.supplier_id', f.supplierId);
    b.addIn('h.status', f.status);
    addFyFilter(b, 'h.financial_year', f.fy);
    if (f.search) {
      const p = b.push(`%${f.search.toLowerCase()}%`);
      b.addRaw(`(lower(h.po_no) LIKE ${p} OR lower(s.supplier_name) LIKE ${p})`);
    }
    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM purchase_order_headers h JOIN suppliers s ON s.id = h.supplier_id ${b.where()}`,
      b.params,
    );
    const limit = b.push(f.pageSize);
    const offset = b.push((f.page - 1) * f.pageSize);
    const rows = await query(
      `SELECT h.id AS po_id, h.po_no, h.financial_year, h.po_date, h.status, s.supplier_name,
              bal.total_po_qty, bal.total_received_qty, bal.total_pending_qty, bal.derived_status,
              (SELECT COUNT(DISTINCT gl.grn_id)::int FROM grn_lines gl
                 JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                 JOIN grn_headers gh ON gh.id = gl.grn_id
                WHERE pol.po_id = h.id AND gh.status = 'POSTED' AND gl.voided_at IS NULL) AS grn_count,
              (SELECT MIN(gh.grn_date) FROM grn_lines gl
                 JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                 JOIN grn_headers gh ON gh.id = gl.grn_id
                WHERE pol.po_id = h.id AND gh.status = 'POSTED' AND gl.voided_at IS NULL) AS first_grn_date,
              (SELECT MAX(gh.grn_date) FROM grn_lines gl
                 JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                 JOIN grn_headers gh ON gh.id = gl.grn_id
                WHERE pol.po_id = h.id AND gh.status = 'POSTED' AND gl.voided_at IS NULL) AS last_grn_date
         FROM purchase_order_headers h
         JOIN suppliers s ON s.id = h.supplier_id
         JOIN v_po_header_balance bal ON bal.po_id = h.id
         ${b.where()}
        ORDER BY h.po_date DESC, h.id DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    sendPage(res, rows, Number(totalRow?.n ?? 0), f.page, f.pageSize);
  }),
);

router.get(
  '/analysis/item-wise',
  requirePermission('grn.analyze'),
  validateQuery(z.object({
    search: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(25),
  })),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<{ search?: string; page: number; pageSize: number }>(res);

    const cb = new SqlBuilder();
    cb.addRaw('EXISTS (SELECT 1 FROM purchase_order_lines l WHERE l.item_id = i.id)');
    if (f.search) {
      const p = cb.push(`%${f.search.toLowerCase()}%`);
      cb.addRaw(`(lower(i.item_code) LIKE ${p} OR lower(i.item_description) LIKE ${p})`);
    }
    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM items i ${cb.where()}`, cb.params,
    );

    const b = new SqlBuilder();
    b.addRaw('EXISTS (SELECT 1 FROM purchase_order_lines l2 WHERE l2.item_id = i.id)');
    if (f.search) {
      const p = b.push(`%${f.search.toLowerCase()}%`);
      b.addRaw(`(lower(i.item_code) LIKE ${p} OR lower(i.item_description) LIKE ${p})`);
    }
    const limit = b.push(f.pageSize);
    const offset = b.push((f.page - 1) * f.pageSize);

    const rows = await query(
      `SELECT i.id AS item_id, i.item_code, i.item_description, u.code AS uom_code,
              COALESCE(SUM(l.po_qty) FILTER (WHERE h.status <> 'CANCELLED'), 0) AS total_po_qty,
              COALESCE(SUM(gl.grn_qty) FILTER (WHERE gh.status = 'POSTED'), 0) AS total_received_qty,
              GREATEST(COALESCE(SUM(l.po_qty) FILTER (WHERE h.status <> 'CANCELLED'), 0)
                - COALESCE(SUM(gl.grn_qty) FILTER (WHERE gh.status = 'POSTED'), 0), 0) AS pending_qty,
              COUNT(DISTINCT gh.id) FILTER (WHERE gh.status = 'POSTED')::int AS grn_count,
              COUNT(DISTINCT h.supplier_id)::int AS supplier_count,
              MAX(gh.grn_date) FILTER (WHERE gh.status = 'POSTED') AS last_receipt_date,
              AVG(gl.rate) FILTER (WHERE gh.status = 'POSTED') AS average_rate
         FROM items i
         LEFT JOIN lookups u ON u.id = i.uom_id
         LEFT JOIN purchase_order_lines l ON l.item_id = i.id
         LEFT JOIN purchase_order_headers h ON h.id = l.po_id
         LEFT JOIN grn_lines gl ON gl.po_line_id = l.id
         LEFT JOIN grn_headers gh ON gh.id = gl.grn_id
         ${b.where()}
        GROUP BY i.id, i.item_code, i.item_description, u.code
        ORDER BY total_received_qty DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    sendPage(res, rows, Number(totalRow?.n ?? rows.length), f.page, f.pageSize);
  }),
);

router.get(
  '/analysis/supplier-wise',
  requirePermission('grn.analyze'),
  validateQuery(z.object({
    search: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(25),
  })),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<{ search?: string; page: number; pageSize: number }>(res);

    const cb = new SqlBuilder();
    cb.addRaw('EXISTS (SELECT 1 FROM purchase_order_headers h WHERE h.supplier_id = s.id)');
    if (f.search) {
      const p = cb.push(`%${f.search.toLowerCase()}%`);
      cb.addRaw(`lower(s.supplier_name) LIKE ${p}`);
    }
    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM suppliers s ${cb.where()}`, cb.params,
    );

    const b = new SqlBuilder();
    b.addRaw('EXISTS (SELECT 1 FROM purchase_order_headers h2 WHERE h2.supplier_id = s.id)');
    if (f.search) {
      const p = b.push(`%${f.search.toLowerCase()}%`);
      b.addRaw(`lower(s.supplier_name) LIKE ${p}`);
    }
    const limit = b.push(f.pageSize);
    const offset = b.push((f.page - 1) * f.pageSize);

    const rows = await query(
      `SELECT s.id AS supplier_id, s.supplier_name, s.supplier_code,
              COALESCE(SUM(bal.total_po_qty), 0) AS total_po_qty,
              COALESCE(SUM(bal.total_received_qty), 0) AS total_received_qty,
              COALESCE(SUM(bal.total_pending_qty), 0) AS pending_qty,
              COUNT(DISTINCT h.id)::int AS po_count,
              COUNT(DISTINCT gh.id) FILTER (WHERE gh.status = 'POSTED')::int AS grn_count,
              COUNT(DISTINCT h.id) FILTER (WHERE h.status IN ('COMPLETED', 'SHORT_CLOSED'))::int AS completed_po_count,
              COUNT(DISTINCT h.id) FILTER (WHERE h.status IN ('OPEN', 'PARTIALLY_RECEIVED'))::int AS pending_po_count,
              COALESCE(SUM(bal.total_amount), 0) AS total_value,
              AVG(gl.rate) FILTER (WHERE gh.status = 'POSTED') AS average_rate,
              MAX(gh.grn_date) FILTER (WHERE gh.status = 'POSTED') AS last_receipt_date
         FROM suppliers s
         LEFT JOIN purchase_order_headers h ON h.supplier_id = s.id
         LEFT JOIN v_po_header_balance bal ON bal.po_id = h.id
         LEFT JOIN purchase_order_lines l ON l.po_id = h.id
         LEFT JOIN grn_lines gl ON gl.po_line_id = l.id
         LEFT JOIN grn_headers gh ON gh.id = gl.grn_id
         ${b.where()}
        GROUP BY s.id, s.supplier_name, s.supplier_code
        ORDER BY total_value DESC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    sendPage(res, rows, Number(totalRow?.n ?? rows.length), f.page, f.pageSize);
  }),
);

router.get(
  '/analysis/summary',
  requirePermission('grn.analyze'),
  asyncHandler(async (_req, res) => {
    const grnCounts = await query<{ status: string; n: string }>(
      "SELECT status, COUNT(*) AS n FROM grn_headers GROUP BY status",
    );
    const today = await queryOne<{ n: string }>(
      "SELECT COUNT(*) AS n FROM grn_headers WHERE grn_date = CURRENT_DATE",
    );
    const received = await queryOne<{ qty: string; value: string }>(
      `SELECT COALESCE(SUM(gl.grn_qty), 0) AS qty, COALESCE(SUM(gl.amount), 0) AS value
         FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id WHERE gh.status = 'POSTED'`,
    );
    const poCounts = await query<{ status: string; n: string }>(
      'SELECT status, COUNT(*) AS n FROM purchase_order_headers GROUP BY status',
    );
    const poPending = await queryOne<{ qty: string; value: string }>(
      "SELECT COALESCE(SUM(total_pending_qty),0) AS qty, COALESCE(SUM(pending_amount),0) AS value FROM v_po_header_balance WHERE status IN ('OPEN','PARTIALLY_RECEIVED')",
    );

    const byStatus = Object.fromEntries(grnCounts.map((r) => [r.status, Number(r.n)]));
    const poByStatus = Object.fromEntries(poCounts.map((r) => [r.status, Number(r.n)]));

    sendOk(res, {
      grn: {
        total: grnCounts.reduce((a, r) => a + Number(r.n), 0),
        today: Number(today?.n ?? 0),
        draft: byStatus.DRAFT ?? 0,
        posted: byStatus.POSTED ?? 0,
        cancelled: byStatus.CANCELLED ?? 0,
        totalReceivedQty: received?.qty ?? '0',
        totalReceivedValue: received?.value ?? '0',
      },
      po: {
        total: poCounts.reduce((a, r) => a + Number(r.n), 0),
        open: poByStatus.OPEN ?? 0,
        partiallyReceived: poByStatus.PARTIALLY_RECEIVED ?? 0,
        completed: poByStatus.COMPLETED ?? 0,
        pendingQty: poPending?.qty ?? '0',
        pendingValue: poPending?.value ?? '0',
      },
    });
  }),
);

export default router;
