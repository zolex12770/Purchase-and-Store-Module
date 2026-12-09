/**
 * Management Analysis (SRS §13, §14, §38; ADR-009).
 *
 * Every figure here is computed from the SAME balance views the operational
 * screens read (`v_po_line_balance`, `v_indent_line_balance`, `v_po_header_balance`).
 * That is what makes the dashboard reconcile with the transaction lists by
 * construction — there is no second definition of "pending" anywhere.
 *
 * Every response carries `filters` and `generatedAt` so the UI can show active
 * filter context and data freshness (SRS §38, §44).
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, validateQuery, parsedQuery, universalFilterSchema,
  type UniversalFilter,
} from '../../core/http.js';
import { requirePermission, requireAnyPermission } from '../../auth/middleware.js';
import { METRICS, METRIC_BY_KEY, AGEING_BUCKETS, ageingCase } from '../../domain/metrics.js';
import { dec, shareOf, pctChange } from '../../domain/money.js';
import { grnLineTotalSql } from '../../domain/grn-value.js';
import { ValidationError } from '../../core/errors.js';
import {
  buildPoFilter, poLineScope, poListTotals, pendingLineSql, PO_ROWS_FROM, type PoListFilter,
} from '../purchase-order/routes.js';
import { buildGrnFilter, grnLineScope, grnListTotals, GRN_FROM, type GrnListFilter } from '../grn/routes.js';
import {
  buildIndentFilter, indentLineScope, indentListTotals, type IndentListFilter,
} from '../indent/routes.js';
import { poLineOverdueSql, totalsByUom } from '../../domain/pending.js';

const router = Router();

/** A PO line still to be received (issued, open, not closed): the Pending PO list's rule. */
const PENDING = pendingLineSql('v');

/* ── Filter plumbing ────────────────────────────────────────────────────────── */
// Every figure is counted through the filter of the list it drills into, with the drill
// target's own parameters on top, as the screen merges them (frontend drilldownLink): the
// list ignores a dashboard filter it does not offer, and so does the figure. Item-level
// filters (item, department, cost centre, groups, type, HOD) select lines, so a figure and
// its list's tiles add up the same lines (domain/item-scope.ts).

/** The PO list's query for the dashboard filter `f` and a drill target's own parameters. */
const poQuery = (f: UniversalFilter, own: Partial<PoListFilter> = {}): PoListFilter => ({ ...f, view: 'all', ...own });
const grnQuery = (f: UniversalFilter, own: Partial<GrnListFilter> = {}): GrnListFilter => ({ ...f, ...own });
const indentQuery = (f: UniversalFilter, own: Partial<IndentListFilter> = {}): IndentListFilter => ({ ...f, ...own });

/**
 * Lines of the documents a list shows (`member(where)`: the line's document IN the list's
 * row query) that its line scope selects, as one builder carrying the list's parameters,
 * for the queries that group or rank lines.
 */
function linesOf(list: SqlBuilder, member: (where: string) => string, scopeOf: (b: SqlBuilder) => string): SqlBuilder {
  const b = new SqlBuilder();
  b.params.push(...list.params);
  b.addRaw(member(list.where()));
  const scope = scopeOf(b);
  if (scope) b.addRaw(scope);
  return b;
}

/**
 * PO lines (alias `v` = v_po_line_balance) the dashboard's PO charts and line figures count:
 * on the orders the PO list shows under the same filter, cancelled ones left out, the lines
 * its item-level filters select — the lines the list's total tiles add up (poListTotals).
 * This filter kept a copy of its own that counted an order's HOD on any of its lines.
 */
function poLineFilter(f: UniversalFilter): SqlBuilder {
  const q = poQuery(f, { excludeCancelled: 'true' });
  return linesOf(buildPoFilter(q), (where) => `v.po_id IN (SELECT h.id ${PO_ROWS_FROM} ${where})`, (b) => poLineScope(q, b, 'v'));
}

const PO_LINE_FROM = 'FROM v_po_line_balance v';

/**
 * Indent lines (alias `v` = v_indent_line_balance) of the indents the indent list shows
 * under the same filter, cancelled ones left out, narrowed by its item filter. Department,
 * cost centre and HOD are the indent's own, as on the list: this filter read each line's
 * copy of its item's department, and an approved indent of department D2 for a D1 item
 * showed Approved Qty Awaiting PO 10 under D1 and opened an empty list (2026-10-17 review).
 */
function indentLineFilter(f: UniversalFilter): SqlBuilder {
  const q = indentQuery(f, { excludeCancelled: 'true' });
  return linesOf(buildIndentFilter(q), (where) => `v.indent_id IN (SELECT h.id FROM purchase_indent_headers h ${where})`, (b) => indentLineScope(q, b, 'v'));
}

/**
 * Indent HEADER filter (alias `h`), for count-based indent metrics: the indent list's own
 * filter, cancelled indents left out — so "Total Indents" is exactly what its drill-down
 * ('/indents?excludeCancelled=true') lists. This filter kept a copy of its own that
 * ignored the item and status filters the list applies.
 */
function indentHeaderFilter(f: UniversalFilter): SqlBuilder {
  return buildIndentFilter(indentQuery(f, { excludeCancelled: 'true' }));
}

/**
 * POSTED GRN lines (alias `gl`): the receipts the GRN list shows with status POSTED, and of
 * those the lines its item-level filters select — the lines its total tiles add up
 * (grnListTotals). Direct (store) receipts count: 2,716 of the 2,718 GRNs carry no purchase
 * order, and the received figures counted PO receipts only — 267 against the list's
 * 17,051,110.899 (2026-10-16 audit, F09).
 */
function grnLineFilter(f: UniversalFilter): SqlBuilder {
  const q = grnQuery(f, { status: ['POSTED'] });
  return linesOf(buildGrnFilter(q), (where) => `gl.grn_id IN (SELECT g.id ${GRN_FROM} ${where})`, (b) => grnLineScope(q, b, 'gl'))
    // A line removed from its GRN (migration 147) is not a receipt; grnListTotals leaves it out too.
    .addRaw('gl.voided_at IS NULL');
}

/** Requisition HEADER filter (alias `h`, joined to `b` = v_requisition_header_balance where needed). */
function requisitionHeaderFilter(f: UniversalFilter): SqlBuilder {
  const b = new SqlBuilder();
  b.addRaw("h.status <> 'CANCELLED'");
  b.add('h.requisition_date >= ?', f.dateFrom);
  b.add('h.requisition_date <= ?', f.dateTo);
  b.addIn('h.department_id', f.departmentId);
  b.addIn('h.cost_centre_id', f.costCentreId);
  b.addIn('h.status', f.status);
  b.addIn('h.requester_user_id', f.userId);
  b.addIn('h.hod_user_id', f.hodId);
  // The machine is the requisition's own (the requisition list filters h.machine_id);
  // purchase documents carry none, so no other figure reads it.
  b.addIn('h.machine_id', f.machineId);
  if (f.itemId?.length) {
    const p = b.push(f.itemId);
    b.addRaw(`EXISTS (SELECT 1 FROM requisition_lines l WHERE l.requisition_id = h.id AND l.item_id = ANY(${p}))`);
  }
  if (f.uomId?.length) {
    const p = b.push(f.uomId);
    b.addRaw(`EXISTS (SELECT 1 FROM requisition_lines l WHERE l.requisition_id = h.id AND l.uom_id = ANY(${p}))`);
  }
  return b;
}

const meta = (f: UniversalFilter, extra: Record<string, unknown> = {}) => ({
  filters: Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)),
  generatedAt: new Date().toISOString(),
  ...extra,
});

/* ── GET /analytics/metrics — the metric catalogue (ADR-009) ────────────────── */

router.get(
  '/metrics',
  requirePermission('dashboard.view'),
  asyncHandler(async (req, res) => {
    // A user only sees definitions for metrics they are allowed to read.
    const visible = METRICS.filter((m) => req.user!.permissions.has(m.permission));
    sendOk(res, {
      metrics: visible,
      ageingBuckets: AGEING_BUCKETS,
    });
  }),
);

/* ── GET /analytics/kpis ────────────────────────────────────────────────────── */

const kpiSchema = universalFilterSchema.extend({
  /** When true, also computes the previous equal-length period for trend arrows. */
  compare: z.enum(['true', 'false']).default('true'),
});

router.get(
  '/kpis',
  requirePermission('dashboard.view'),
  validateQuery(kpiSchema),
  asyncHandler(async (req, res) => {
    const f = parsedQuery<z.infer<typeof kpiSchema>>(res);
    const can = (code: string) => req.user!.permissions.has(code);

    /* A card's figure is a figure of the list it opens (domain/metrics.ts drilldown): that
       list's row count or one of its total tiles, under the dashboard filter with the
       card's own drill parameters on top. Under an item-level filter the tiles add up only
       that filter's lines, and so do the cards: a Pending POs card counted an order only
       when its filtered line was pending, while the list it opened kept any order with a
       filtered line and any pending line (2026-10-17 review). */
    const poAll = await poListTotals(poQuery(f, { excludeCancelled: 'true' }));    // /purchase-orders?excludeCancelled=true
    const poPending = await poListTotals(poQuery(f, { view: 'pending' }));         // /purchase-orders/pending
    const poOverdue = await poListTotals(poQuery(f, { view: 'pending', overdue: 'true' }));
    const poCompleted = await poListTotals(poQuery(f, { status: ['COMPLETED'] }));

    /* Line figures no list tile holds, over the lines poAll adds up. */
    const pb = poLineFilter(f);
    const [po] = await query<Record<string, string>>(
      `SELECT COALESCE(SUM(v.po_qty * v.rate), 0)  AS gross_value,
              COUNT(DISTINCT v.supplier_id)::int    AS supplier_count,
              COUNT(DISTINCT v.item_id)::int        AS item_count
         ${PO_LINE_FROM} ${pb.where()}`,
      pb.params,
    );

    /* Indent-side aggregates: the rates and averages over the indent list's own rows. */
    const ib = indentHeaderFilter(f);
    const [indent] = await query<Record<string, string>>(
      `SELECT
         COUNT(*) FILTER (WHERE h.status = 'APPROVED')::int              AS approved_count,
         COUNT(*) FILTER (WHERE h.status = 'REJECTED')::int              AS rejected_count,
         COALESCE(AVG(EXTRACT(EPOCH FROM (h.approved_at - h.submitted_at)) / 86400)
                  FILTER (WHERE h.approved_at IS NOT NULL AND h.submitted_at IS NOT NULL), 0)
                                                                          AS avg_approval_days
       FROM purchase_indent_headers h ${ib.where()}`,
      ib.params,
    );
    const indentAll = await indentListTotals(indentQuery(f, { excludeCancelled: 'true' }));
    const indentPending = await indentListTotals(indentQuery(f, { status: ['PENDING_APPROVAL'] }));
    const indentAwaitingPo = await indentListTotals(indentQuery(f, { eligibleOnly: 'true' }));
    const iov = indentLineFilter(f);
    iov.addRaw('v.overdue = TRUE');
    const [indentOverdueRow] = await query<{ n: string }>(
      `SELECT COUNT(DISTINCT v.indent_id)::int AS n FROM v_indent_line_balance v ${iov.where()}`,
      iov.params,
    );
    const indentOverdueByUom = await totalsByUom(
      'v.uom_id', { qty: 'v.open_pending_qty' },
      `FROM v_indent_line_balance v ${iov.where()}`, iov.params,
    );

    /* GRN KPIs: '/grn?status=POSTED', purchase-order and direct receipts alike. */
    const grn = await grnListTotals(grnQuery(f, { status: ['POSTED'] }));

    /* Supplier concentration — top 5 share of the filtered PO value. */
    const sb = poLineFilter(f);
    const topSuppliers = await query<{ supplier_id: number; value: string }>(
      `SELECT v.supplier_id, SUM(v.amount) AS value ${PO_LINE_FROM} ${sb.where()}
        GROUP BY v.supplier_id ORDER BY SUM(v.amount) DESC LIMIT 5`,
      sb.params,
    );
    const top5Value = topSuppliers.reduce((acc, s) => acc.plus(dec(s.value)), dec(0));

    /* Purchase cycle time: indent submission → first receipt, over indent-sourced POs. */
    const [cycle] = await query<{ days: string }>(
      `SELECT COALESCE(AVG(EXTRACT(EPOCH FROM (first_grn - submitted)) / 86400), 0) AS days
         FROM (
           SELECT ih.submitted_at AS submitted, MIN(g.grn_date)::timestamptz AS first_grn
             FROM po_indent_sources pis
             JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
             JOIN purchase_order_lines pol   ON pol.id = pis.po_line_id
             -- a line removed from its GRN (migration 147) is not a receipt
             JOIN grn_lines gl               ON gl.po_line_id = pol.id AND gl.voided_at IS NULL
             JOIN grn_headers g              ON g.id = gl.grn_id AND g.status = 'POSTED'
            WHERE ih.submitted_at IS NOT NULL
              ${f.dateFrom ? 'AND g.grn_date >= $1' : ''}
              ${f.dateTo ? `AND g.grn_date <= $${f.dateFrom ? 2 : 1}` : ''}
            GROUP BY ih.id, ih.submitted_at
         ) t
        WHERE first_grn >= submitted`,
      [f.dateFrom, f.dateTo].filter((v) => v !== undefined) as unknown[],
    );

    /* Requisition-side aggregates (independent of the PO/Indent purchase chain). */
    const rb = requisitionHeaderFilter(f);
    const reqUnit = f.uomId?.length ? ` AND lb.uom_id = ANY(${rb.push(f.uomId)})` : '';
    const [requisition] = await query<Record<string, string>>(
      `SELECT
         COUNT(DISTINCT h.id)::int                                            AS requisition_count,
         COUNT(DISTINCT h.id) FILTER (WHERE h.status = 'PENDING_APPROVAL')::int AS pending_hod,
         COUNT(DISTINCT h.id) FILTER (WHERE b.hod_status = 'APPROVED')::int   AS hod_approved,
         COUNT(DISTINCT h.id) FILTER (WHERE b.hod_status = 'REJECTED')::int   AS hod_rejected,
         COUNT(DISTINCT h.id) FILTER (WHERE h.status = 'APPROVED')::int       AS awaiting_issue,
         COALESCE(SUM(lb.requested_qty), 0)                                   AS requested_qty,
         COALESCE(SUM(lb.issued_qty), 0)                                      AS issued_qty,
         COALESCE(SUM(lb.pending_qty), 0)                                     AS pending_qty,
         COALESCE(SUM(lb.excess_qty), 0)                                      AS excess_qty,
         COALESCE(AVG(EXTRACT(EPOCH FROM (h.hod_decided_at - h.submitted_at)) / 86400)
                  FILTER (WHERE h.hod_decided_at IS NOT NULL AND h.submitted_at IS NOT NULL), 0)
                                                                              AS avg_approval_days
       FROM requisition_headers h
       JOIN v_requisition_header_balance b ON b.requisition_id = h.id
       LEFT JOIN v_requisition_line_balance lb ON lb.requisition_id = h.id${reqUnit}
       ${rb.where()}`,
      rb.params,
    );
    const rub = requisitionHeaderFilter(f);
    const reqUnitFilter = f.uomId?.length ? ` AND lb.uom_id = ANY(${rub.push(f.uomId)})` : '';
    const reqByUom = await totalsByUom(
      'lb.uom_id',
      {
        requestedQty: 'lb.requested_qty', issuedQty: 'lb.issued_qty',
        pendingQty: 'lb.pending_qty', excessQty: 'lb.excess_qty',
      },
      `FROM requisition_headers h JOIN v_requisition_line_balance lb ON lb.requisition_id = h.id${reqUnitFilter} ${rub.where()}`,
      rub.params,
    );
    // A reversed slip handed nothing out in the end, so it is not an issue transaction.
    const [requisitionIssues] = await query<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM requisition_issues i
         JOIN requisition_headers h ON h.id = i.requisition_id
        WHERE h.status <> 'CANCELLED' AND i.status = 'POSTED'
          ${f.dateFrom ? "AND i.issue_date >= $1" : ''}
          ${f.dateTo ? `AND i.issue_date <= $${f.dateFrom ? 2 : 1}` : ''}`,
      [f.dateFrom, f.dateTo].filter((v) => v !== undefined) as unknown[],
    );

    /* Previous period for trend arrows. */
    let previous: Record<string, string> | null = null;
    if (f.compare === 'true' && f.dateFrom && f.dateTo) {
      const from = new Date(`${f.dateFrom}T00:00:00`);
      const to = new Date(`${f.dateTo}T00:00:00`);
      const span = Math.max(1, Math.round((to.getTime() - from.getTime()) / 86400000) + 1);
      const prevTo = new Date(from.getTime() - 86400000);
      const prevFrom = new Date(prevTo.getTime() - (span - 1) * 86400000);
      const iso = (d: Date) => d.toISOString().slice(0, 10);

      const prevFilter = { ...f, dateFrom: iso(prevFrom), dateTo: iso(prevTo) };
      const prev = await poListTotals(poQuery(prevFilter, { excludeCancelled: 'true' }));
      // Received value is compared like for like: posted GRN lines in the previous period.
      const prevGrn = await grnListTotals(grnQuery(prevFilter, { status: ['POSTED'] }));
      previous = {
        po_count: String(prev.poCount), po_value: prev.value, po_qty: prev.totalPoQty,
        received_value: prevGrn.total_amount,
      };
    }

    const grossValue = dec(po?.gross_value ?? 0);
    const netValue = dec(poAll.value);
    const discountSavings = grossValue.minus(netValue);

    /* Assemble against the catalogue — a KPI is emitted only if it is declared in
       `domain/metrics.ts` AND the caller holds its permission. */
    const uomSlice = (rows: typeof poAll.byUom, field: string) =>
      rows.map((u) => ({ uomId: u.uomId, uom: u.uom, qty: String(u[field] ?? '0') })).filter((u) => Number(u.qty) !== 0);
    const values: Record<string, { value: string | number; previous?: string | number | null; changePct?: number | null; byUom?: { uomId: number | null; uom: string | null; qty: string }[] }> = {
      po_value_total: { value: poAll.value, previous: previous?.po_value ?? null, changePct: previous ? pctChange(poAll.value, previous.po_value ?? 0) : null },
      po_count: { value: poAll.poCount, previous: previous ? Number(previous.po_count) : null, changePct: previous ? pctChange(poAll.poCount, previous.po_count ?? 0) : null },
      po_qty_total: { value: poAll.totalPoQty, previous: previous?.po_qty ?? null, changePct: previous ? pctChange(poAll.totalPoQty, previous.po_qty ?? 0) : null, byUom: uomSlice(poAll.byUom, 'poQty') },
      po_avg_value: { value: poAll.poCount > 0 ? netValue.div(poAll.poCount).toFixed(2) : '0.00' },
      po_pending_value: { value: poPending.pending },
      po_pending_count: { value: poPending.poCount },
      po_completed_count: { value: poCompleted.poCount },
      po_overdue_count: { value: poOverdue.poCount, byUom: uomSlice(poOverdue.byUom, 'pendingQty') },
      indent_count: { value: indentAll.indentCount },
      indent_pending_approval: { value: indentPending.indentCount },
      indent_pending_value: { value: indentPending.totalEstimatedValue },
      indent_approved_open_qty: { value: indentAwaitingPo.totalPendingQty, byUom: uomSlice(indentAwaitingPo.byUom, 'pendingQty') },
      indent_overdue_count: { value: Number(indentOverdueRow?.n ?? 0), byUom: uomSlice(indentOverdueByUom, 'qty') },
      indent_rejection_rate: {
        value: Number(indent?.approved_count ?? 0) + Number(indent?.rejected_count ?? 0) > 0
          ? shareOf(indent?.rejected_count ?? 0, Number(indent?.approved_count ?? 0) + Number(indent?.rejected_count ?? 0))
          : 0,
      },
      indent_avg_approval_days: { value: dec(indent?.avg_approval_days ?? 0).toDecimalPlaces(1).toNumber() },
      grn_count: { value: Number(grn.grn_count) },
      grn_qty_total: { value: grn.total_qty, byUom: uomSlice(grn.byUom, 'qty') },
      grn_value_total: { value: grn.total_amount, previous: previous?.received_value ?? null, changePct: previous ? pctChange(grn.total_amount, previous.received_value ?? 0) : null },
      grn_pending_qty: { value: poPending.totalPendingQty, byUom: uomSlice(poPending.byUom, 'pendingQty') },
      grn_fulfilment_rate: { value: shareOf(poAll.totalReceivedQty, poAll.totalPoQty) },
      purchase_cycle_days: { value: dec(cycle?.days ?? 0).toDecimalPlaces(1).toNumber() },
      avg_discount_pct: { value: grossValue.isZero() ? 0 : shareOf(discountSavings, grossValue) },
      discount_savings: { value: discountSavings.toFixed(2) },
      supplier_count: { value: Number(po?.supplier_count ?? 0) },
      supplier_concentration: { value: shareOf(top5Value, netValue) },
      item_count: { value: Number(po?.item_count ?? 0) },
      requisition_count: { value: Number(requisition?.requisition_count ?? 0) },
      requisition_pending_hod: { value: Number(requisition?.pending_hod ?? 0) },
      requisition_hod_approved: { value: Number(requisition?.hod_approved ?? 0) },
      requisition_hod_rejected: { value: Number(requisition?.hod_rejected ?? 0) },
      requisition_awaiting_issue: { value: Number(requisition?.awaiting_issue ?? 0) },
      requisition_requested_qty: { value: requisition?.requested_qty ?? '0', byUom: uomSlice(reqByUom, 'requestedQty') },
      requisition_issued_qty: { value: requisition?.issued_qty ?? '0', byUom: uomSlice(reqByUom, 'issuedQty') },
      requisition_pending_qty: { value: requisition?.pending_qty ?? '0', byUom: uomSlice(reqByUom, 'pendingQty') },
      requisition_excess_qty: { value: requisition?.excess_qty ?? '0', byUom: uomSlice(reqByUom, 'excessQty') },
      requisition_avg_approval_days: { value: dec(requisition?.avg_approval_days ?? 0).toDecimalPlaces(1).toNumber() },
      requisition_issue_transaction_count: { value: Number(requisitionIssues?.n ?? 0) },
    };

    const kpis = METRICS
      .filter((m) => can(m.permission) && values[m.key] !== undefined)
      .map((m) => ({ ...m, ...values[m.key]! }));

    sendOk(res, { kpis }, meta(f));
  }),
);

/* ── GET /analytics/trends ──────────────────────────────────────────────────── */

const trendSchema = universalFilterSchema.extend({
  granularity: z.enum(['day', 'week', 'month', 'quarter', 'year']).default('month'),
  series: z.enum(['po', 'indent', 'grn', 'all']).default('all'),
});

const TRUNC: Record<string, string> = {
  day: 'day', week: 'week', month: 'month', quarter: 'quarter', year: 'year',
};

router.get(
  '/trends',
  requireAnyPermission('dashboard.analyze', 'po.analyze', 'indent.analyze', 'grn.analyze', 'requisition.analyze'),
  validateQuery(trendSchema),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<z.infer<typeof trendSchema>>(res);
    const bucket = TRUNC[f.granularity]!;

    const pb = poLineFilter(f);
    const poSeries = await query(
      `SELECT to_char(date_trunc('${bucket}', v.po_date), 'YYYY-MM-DD') AS period,
              COUNT(DISTINCT v.po_id)::int      AS po_count,
              SUM(v.amount)                     AS po_value,
              SUM(v.po_qty)                     AS po_qty,
              SUM(v.received_amount)            AS received_value,
              SUM(v.open_pending_amount)        AS pending_value
         ${PO_LINE_FROM} ${pb.where()}
        GROUP BY 1 ORDER BY 1`,
      pb.params,
    );

    const ib = indentHeaderFilter(f);
    const indentSeries = await query(
      `SELECT to_char(date_trunc('${bucket}', h.indent_date), 'YYYY-MM-DD') AS period,
              COUNT(*)::int                                            AS indent_count,
              COUNT(*) FILTER (WHERE h.status = 'APPROVED')::int        AS approved_count,
              COUNT(*) FILTER (WHERE h.status = 'REJECTED')::int        AS rejected_count,
              COUNT(*) FILTER (WHERE h.status = 'PENDING_APPROVAL')::int AS pending_count
         FROM purchase_indent_headers h ${ib.where()}
        GROUP BY 1 ORDER BY 1`,
      ib.params,
    );

    // The same receipt lines as the GRN KPIs (grnLineFilter), period by period.
    const gs = grnLineFilter(f);
    const grnSeries = await query(
      `SELECT to_char(date_trunc('${bucket}', g.grn_date), 'YYYY-MM-DD') AS period,
              COUNT(DISTINCT g.id)::int AS grn_count,
              SUM(gl.grn_qty)           AS grn_qty,
              SUM(${grnLineTotalSql('gl', 'pol_v')}) AS grn_value
         FROM grn_lines gl
         JOIN grn_headers g ON g.id = gl.grn_id
         LEFT JOIN purchase_order_lines pol_v ON pol_v.id = gl.po_line_id
         ${gs.where()}
        GROUP BY 1 ORDER BY 1`,
      gs.params,
    );

    const rb = requisitionHeaderFilter(f);
    const requisitionSeries = await query(
      `SELECT to_char(date_trunc('${bucket}', h.requisition_date), 'YYYY-MM-DD') AS period,
              COUNT(*)::int                                             AS requisition_count,
              COALESCE(SUM(b.total_requested_qty), 0)                   AS requested_qty,
              COALESCE(SUM(b.total_issued_qty), 0)                      AS issued_qty,
              COUNT(*) FILTER (WHERE b.hod_status = 'APPROVED')::int    AS approved_count,
              COUNT(*) FILTER (WHERE b.hod_status = 'REJECTED')::int    AS rejected_count,
              COUNT(*) FILTER (WHERE h.status = 'PENDING_APPROVAL')::int AS pending_count
         FROM requisition_headers h JOIN v_requisition_header_balance b ON b.requisition_id = h.id
         ${rb.where()}
        GROUP BY 1 ORDER BY 1`,
      rb.params,
    );

    // Merge into one dense series so the chart has no gaps.
    const periods = [...new Set([
      ...poSeries.map((r) => r.period as string),
      ...indentSeries.map((r) => r.period as string),
      ...grnSeries.map((r) => r.period as string),
      ...requisitionSeries.map((r) => r.period as string),
    ])].sort();

    const poMap = new Map(poSeries.map((r) => [r.period as string, r]));
    const inMap = new Map(indentSeries.map((r) => [r.period as string, r]));
    const grMap = new Map(grnSeries.map((r) => [r.period as string, r]));
    const reqMap = new Map(requisitionSeries.map((r) => [r.period as string, r]));

    const data = periods.map((p) => ({
      period: p,
      poCount: Number(poMap.get(p)?.po_count ?? 0),
      poValue: String(poMap.get(p)?.po_value ?? '0'),
      poQty: String(poMap.get(p)?.po_qty ?? '0'),
      receivedValue: String(poMap.get(p)?.received_value ?? '0'),
      pendingValue: String(poMap.get(p)?.pending_value ?? '0'),
      indentCount: Number(inMap.get(p)?.indent_count ?? 0),
      approvedCount: Number(inMap.get(p)?.approved_count ?? 0),
      rejectedCount: Number(inMap.get(p)?.rejected_count ?? 0),
      pendingCount: Number(inMap.get(p)?.pending_count ?? 0),
      grnCount: Number(grMap.get(p)?.grn_count ?? 0),
      grnQty: String(grMap.get(p)?.grn_qty ?? '0'),
      grnValue: String(grMap.get(p)?.grn_value ?? '0'),
      requisitionCount: Number(reqMap.get(p)?.requisition_count ?? 0),
      requisitionRequestedQty: String(reqMap.get(p)?.requested_qty ?? '0'),
      requisitionIssuedQty: String(reqMap.get(p)?.issued_qty ?? '0'),
      requisitionApprovedCount: Number(reqMap.get(p)?.approved_count ?? 0),
      requisitionRejectedCount: Number(reqMap.get(p)?.rejected_count ?? 0),
      requisitionPendingCount: Number(reqMap.get(p)?.pending_count ?? 0),
    }));

    sendOk(res, data, meta(f, { granularity: f.granularity }));
  }),
);

/* ── GET /analytics/breakdown/:dimension ────────────────────────────────────── */

/**
 * A breakdown dimension: the group-by column (`id`), its label, the joins both need, and
 * the parameter of the drilled list that selects one group. Every bar opens that list
 * (the breakdown's `drilldown`) with `drill` set to its key and shows exactly its rows and
 * totals, so a dimension is offered only where the list filters it the same way.
 */
interface BreakdownDimension { id: string; label: string; join: string; title: string; drill: string }

/**
 * Groups counted under one key, the 'Unassigned' group (a NULL key) included: COUNT
 * (DISTINCT key) leaves NULL out, and the screen said 'top 12 of 12' with 13 groups.
 */
const groupCountSql = (id: string) => `COUNT(DISTINCT COALESCE((${id})::text, ''))::int`;

/** Server-controlled dimension map — the ONLY place a group-by column is chosen. */
const DIMENSIONS: Record<string, BreakdownDimension> = {
  supplier: {
    id: 'v.supplier_id', label: 's.supplier_name',
    join: 'JOIN suppliers s ON s.id = v.supplier_id',
    title: 'Supplier', drill: 'supplierId',
  },
  // Labelled from the Item Master: one item's lines carry different code and description
  // snapshots (the PO register wrote descriptions into the code column), and grouping by
  // the snapshot split one item into several bars, each opening the same list of all.
  item: {
    id: 'v.item_id', label: "mi.item_code || ' — ' || mi.item_description",
    join: 'JOIN items mi ON mi.id = v.item_id', title: 'Item', drill: 'itemId',
  },
  department: {
    id: 'i.department_id', label: "COALESCE(d.name, 'Unassigned')",
    join: 'JOIN items i ON i.id = v.item_id LEFT JOIN lookups d ON d.id = i.department_id',
    title: 'Department', drill: 'departmentId',
  },
  costCentre: {
    id: 'i.cost_centre_id', label: "COALESCE(cc.name, 'Unassigned')",
    join: 'JOIN items i ON i.id = v.item_id LEFT JOIN lookups cc ON cc.id = i.cost_centre_id',
    title: 'Cost Centre', drill: 'costCentreId',
  },
  mainGroup: {
    id: 'i.main_group_id', label: "COALESCE(mg.name, 'Ungrouped')",
    join: 'JOIN items i ON i.id = v.item_id LEFT JOIN lookups mg ON mg.id = i.main_group_id',
    title: 'Main Group', drill: 'mainGroupId',
  },
  subMainGroup: {
    id: 'i.sub_main_group_id', label: "COALESCE(smg.name, 'Ungrouped')",
    join: 'JOIN items i ON i.id = v.item_id LEFT JOIN lookups smg ON smg.id = i.sub_main_group_id',
    title: 'Sub Main Group', drill: 'subMainGroupId',
  },
  itemType: {
    id: 'i.item_type_id', label: "COALESCE(it.name, 'Unclassified')",
    join: 'JOIN items i ON i.id = v.item_id LEFT JOIN lookups it ON it.id = i.item_type_id',
    title: 'Item Type', drill: 'itemTypeId',
  },
  // A PO's type is its indents' Indent Type, else an older PO's legacy PO type (owner,
  // 2026-12-01 evening); the drill param keeps its name (the PO list filters both the same way).
  poType: {
    id: 'COALESCE(v.indent_type_id, v.po_type_id)', label: "COALESCE(pit.name, pt.name, 'Unspecified')",
    join: 'LEFT JOIN lookups pt ON pt.id = v.po_type_id LEFT JOIN lookups pit ON pit.id = v.indent_type_id',
    title: 'Indent Type', drill: 'poTypeId',
  },
  status: {
    id: 'v.po_status', label: 'v.po_status',
    join: '', title: 'Status', drill: 'status',
  },
  user: {
    id: 'poh.created_by', label: "COALESCE(u.employee_name, 'Unassigned')",
    join: 'JOIN purchase_order_headers poh ON poh.id = v.po_id LEFT JOIN users u ON u.id = poh.created_by',
    title: 'Created By / User', drill: 'userId',
  },
  hod: {
    id: "d.extra->>'hodUserId'", label: "COALESCE(hod_u.employee_name, 'Unassigned')",
    join: "JOIN items i ON i.id = v.item_id LEFT JOIN lookups d ON d.id = i.department_id LEFT JOIN users hod_u ON hod_u.id = (d.extra->>'hodUserId')::bigint",
    title: 'HOD', drill: 'hodId',
  },
};

const breakdownSchema = universalFilterSchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(15),
  sortBy: z.enum(['value', 'qty', 'count', 'pending']).default('value'),
});

router.get(
  '/breakdown/:dimension',
  // The dashboard draws this chart for every analyse right (Dashboard.tsx canBreakdown):
  // with only the dashboard / PO rights listed, a store user's screen showed a
  // permission error in place of the breakdown. The Indent and GRN Analysis screens
  // draw their own module's breakdown (/indent-breakdown, /grn-breakdown).
  requireAnyPermission('dashboard.analyze', 'po.analyze', 'indent.analyze', 'grn.analyze'),
  validateQuery(breakdownSchema),
  asyncHandler(async (req, res) => {
    const key = req.params.dimension ?? '';
    const dim = DIMENSIONS[key];
    if (!dim) {
      throw ValidationError(
        `Unknown analysis dimension "${key}".`,
        [{ field: 'dimension', message: `Supported: ${Object.keys(DIMENSIONS).join(', ')}.` }],
      );
    }
    const f = parsedQuery<z.infer<typeof breakdownSchema>>(res);

    const b = poLineFilter(f);
    const from = `FROM v_po_line_balance v ${dim.join}`;

    const sortColumn = {
      value: 'SUM(v.amount)', qty: 'SUM(v.po_qty)',
      count: 'COUNT(DISTINCT v.po_id)', pending: 'SUM(v.open_pending_amount)',
    }[f.sortBy];

    const limit = b.push(f.limit);

    const rows = await query<Record<string, string>>(
      `SELECT ${dim.id}::text                     AS key,
              ${dim.label}                        AS label,
              COUNT(DISTINCT v.po_id)::int        AS po_count,
              COUNT(*)::int                       AS line_count,
              SUM(v.po_qty)                       AS total_qty,
              SUM(v.amount)                       AS total_value,
              SUM(v.received_qty)                 AS received_qty,
              SUM(v.received_amount)              AS received_value,
              SUM(v.open_pending_qty)             AS pending_qty,
              SUM(v.open_pending_amount)          AS pending_value,
              AVG(v.final_rate)                   AS avg_rate,
              AVG(v.discount_pct)                 AS avg_discount
         ${from} ${b.where()}
        GROUP BY ${dim.id}, ${dim.label}
        ORDER BY ${sortColumn} DESC NULLS LAST
        LIMIT ${limit}`,
      b.params,
    );

    // Grand total over the SAME filter, so shares add up honestly even when the
    // list is truncated to `limit`.
    const tb = poLineFilter(f);
    const [totals] = await query<Record<string, string>>(
      `SELECT SUM(v.amount) AS total_value, SUM(v.po_qty) AS total_qty,
              COUNT(DISTINCT v.po_id)::int AS po_count, ${groupCountSql(dim.id)} AS group_count
         ${from} ${tb.where()}`,
      tb.params,
    );

    const grandTotal = totals?.total_value ?? '0';
    const data = rows.map((r) => ({
      key: r.key,
      label: r.label,
      poCount: Number(r.po_count),
      documentCount: Number(r.po_count),
      lineCount: Number(r.line_count),
      totalQty: r.total_qty ?? '0',
      totalValue: r.total_value ?? '0',
      receivedQty: r.received_qty ?? '0',
      receivedValue: r.received_value ?? '0',
      pendingQty: r.pending_qty ?? '0',
      pendingValue: r.pending_value ?? '0',
      avgRate: r.avg_rate ?? '0',
      avgDiscount: r.avg_discount ?? '0',
      sharePct: shareOf(r.total_value ?? 0, grandTotal),
    }));

    sendOk(res, data, meta(f, {
      dimension: key,
      dimensionTitle: dim.title,
      drilldownParam: dim.drill,
      // The list a bar opens: the orders these lines are on, cancelled ones left out as
      // poLineFilter leaves them out. The screens opened '/purchase-orders', which lists
      // cancelled orders too (2026-10-17 E2E run, S1-D3).
      drilldown: '/purchase-orders?excludeCancelled=true',
      grandTotalValue: grandTotal,
      grandTotalQty: totals?.total_qty ?? '0',
      documentCount: Number(totals?.po_count ?? 0),
      groupCount: Number(totals?.group_count ?? 0),
      shown: data.length,
      truncated: Number(totals?.group_count ?? 0) > data.length,
    }));
  }),
);

/**
 * One grouped breakdown of a module's own lines (indent, GRN), modelled on the
 * requisition breakdown: `lines` selects the lines its list's tiles add up, `from` names
 * them with the joins every dimension needs, and `measures` are the sums per group. The
 * grand totals are taken over the lines once, without the dimension's joins, so a line
 * that counts under two groups (an indent's two HODs) is still counted once in them.
 */
async function groupedBreakdown(opts: {
  dim: BreakdownDimension;
  lines: () => SqlBuilder;
  /** A condition on the dimension's own joins, when the screen filters by the dimension itself. */
  scope?: (b: SqlBuilder) => string;
  from: string;
  document: string;
  measures: Record<string, string>;
  valueSql: string;
  qtySql: string;
  sortSql: string;
  limit: number;
}): Promise<{ rows: Record<string, string>[]; totals: Record<string, string> }> {
  const { dim } = opts;
  const grouped = () => {
    const b = opts.lines();
    const scope = opts.scope?.(b);
    if (scope) b.addRaw(scope);
    return b;
  };
  const b = grouped();
  const limit = b.push(opts.limit);
  const measures = Object.entries(opts.measures).map(([alias, sql]) => `${sql} AS ${alias}`).join(',\n              ');
  const rows = await query<Record<string, string>>(
    `SELECT ${dim.id}::text AS key,
            ${dim.label} AS label,
            COUNT(DISTINCT ${opts.document})::int AS document_count,
            COUNT(*)::int AS line_count,
            ${measures}
       ${opts.from} ${dim.join} ${b.where()}
      GROUP BY ${dim.id}, ${dim.label}
      ORDER BY ${opts.sortSql} DESC NULLS LAST, ${dim.label}
      LIMIT ${limit}`,
    b.params,
  );
  const tb = opts.lines();
  const [totals] = await query<Record<string, string>>(
    `SELECT ${opts.valueSql} AS total_value, ${opts.qtySql} AS total_qty, COUNT(DISTINCT ${opts.document})::int AS document_count
       ${opts.from} ${tb.where()}`,
    tb.params,
  );
  const gb = grouped();
  const [groups] = await query<{ group_count: number }>(
    `SELECT ${groupCountSql(dim.id)} AS group_count ${opts.from} ${dim.join} ${gb.where()}`,
    gb.params,
  );
  return { rows, totals: { ...totals, group_count: String(groups?.group_count ?? 0) } };
}

const moduleBreakdownSchema = universalFilterSchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(15),
  sortBy: z.enum(['value', 'qty', 'count']).default('value'),
});

function dimensionOf(map: Record<string, BreakdownDimension>, key: string, what: string): BreakdownDimension {
  const dim = map[key];
  if (!dim) {
    throw ValidationError(
      `Unknown ${what} analysis dimension "${key}".`,
      [{ field: 'dimension', message: `Supported: ${Object.keys(map).join(', ')}.` }],
    );
  }
  return dim;
}

/* ── GET /analytics/indent-breakdown/:dimension ─────────────────────────────────
   The Indent Analysis breakdown grouped purchase order lines (/breakdown) while its
   bars opened the indent list, so a department's bar counted POs and the list showed
   its indents (2026-10-17 E2E run, S1-D2). This groups the indent list's own lines
   (indentLineFilter), and a bar opens '/indents?excludeCancelled=true' showing exactly
   its indents and tile totals. Each dimension is a filter that list applies, read as
   the list reads it: the department and cost centre are the indent's own, not its
   items' (2026-10-17 review). */

const INDENT_DIMENSIONS: Record<string, BreakdownDimension> = {
  department: {
    id: 'ih.department_id', label: "COALESCE(d.name, 'Unassigned')",
    join: 'LEFT JOIN lookups d ON d.id = ih.department_id', title: 'Department', drill: 'departmentId',
  },
  costCentre: {
    id: 'ih.cost_centre_id', label: "COALESCE(cc.name, 'Unassigned')",
    join: 'LEFT JOIN lookups cc ON cc.id = ih.cost_centre_id', title: 'Cost Centre', drill: 'costCentreId',
  },
  item: {
    id: 'v.item_id', label: "mi.item_code || ' — ' || mi.item_description",
    join: 'JOIN items mi ON mi.id = v.item_id', title: 'Item', drill: 'itemId',
  },
  indentType: {
    id: 'ih.indent_type_id', label: "COALESCE(it.name, 'Unspecified')",
    join: 'LEFT JOIN lookups it ON it.id = ih.indent_type_id', title: 'Indent Type', drill: 'indentTypeId',
  },
  supplier: {
    id: 'ih.suggested_supplier_id', label: "COALESCE(s.supplier_name, 'No supplier suggested')",
    join: 'LEFT JOIN suppliers s ON s.id = ih.suggested_supplier_id', title: 'Suggested Supplier', drill: 'supplierId',
  },
  status: { id: 'ih.status', label: 'ih.status', join: '', title: 'Status', drill: 'status' },
  user: {
    id: 'ih.requested_by_user_id', label: "COALESCE(u.employee_name, 'Unknown')",
    join: 'LEFT JOIN users u ON u.id = ih.requested_by_user_id', title: 'Requested By / User', drill: 'userId',
  },
  // The list keeps an indent for an HOD who approved it OR who heads its department, so
  // an indent counts under each of its two (buildIndentFilter); the shares may then add
  // up to more than 100 %.
  hod: {
    id: 'hk.hod_id', label: "COALESCE(hu.employee_name, 'Unassigned')",
    join: `LEFT JOIN lookups hd ON hd.id = ih.department_id
           LEFT JOIN LATERAL (
             SELECT DISTINCT x AS hod_id FROM unnest(ARRAY[ih.approved_by, (hd.extra->>'hodUserId')::bigint]) AS x WHERE x IS NOT NULL
           ) hk ON TRUE
           LEFT JOIN users hu ON hu.id = hk.hod_id`,
    title: 'HOD', drill: 'hodId',
  },
};

router.get(
  '/indent-breakdown/:dimension',
  requireAnyPermission('dashboard.analyze', 'indent.analyze'),
  validateQuery(moduleBreakdownSchema),
  asyncHandler(async (req, res) => {
    const key = req.params.dimension ?? '';
    const dim = dimensionOf(INDENT_DIMENSIONS, key, 'indent');
    const f = parsedQuery<z.infer<typeof moduleBreakdownSchema>>(res);
    const { rows, totals } = await groupedBreakdown({
      dim,
      lines: () => indentLineFilter(f),
      // Filtered to an HOD, an indent that HOD approved also counts under its department's
      // HOD, whose bar would open that HOD's list instead of this one: only the HODs
      // filtered to have bars.
      scope: key === 'hod' && f.hodId?.length ? (b) => `hk.hod_id = ANY(${b.push(f.hodId)})` : undefined,
      from: 'FROM v_indent_line_balance v JOIN purchase_indent_headers ih ON ih.id = v.indent_id',
      document: 'v.indent_id',
      // The indent list's tiles (indentListTotals) over the same lines.
      measures: {
        total_qty: 'SUM(v.indent_qty)', total_value: 'SUM(v.estimated_value)',
        ordered_qty: 'SUM(v.ordered_qty)', pending_qty: 'SUM(v.open_pending_qty)',
      },
      valueSql: 'SUM(v.estimated_value)',
      qtySql: 'SUM(v.indent_qty)',
      sortSql: { value: 'SUM(v.estimated_value)', qty: 'SUM(v.indent_qty)', count: 'COUNT(DISTINCT v.indent_id)' }[f.sortBy],
      limit: f.limit,
    });
    const grandTotal = totals.total_value ?? '0';
    const data = rows.map((r) => ({
      key: r.key,
      label: r.label,
      documentCount: Number(r.document_count),
      lineCount: Number(r.line_count),
      totalQty: r.total_qty ?? '0',
      totalValue: r.total_value ?? '0',
      orderedQty: r.ordered_qty ?? '0',
      pendingQty: r.pending_qty ?? '0',
      sharePct: shareOf(r.total_value ?? 0, grandTotal),
    }));
    sendOk(res, data, meta(f, {
      dimension: key,
      dimensionTitle: dim.title,
      drilldownParam: dim.drill,
      drilldown: '/indents?excludeCancelled=true',
      grandTotalValue: grandTotal,
      grandTotalQty: totals.total_qty ?? '0',
      documentCount: Number(totals.document_count ?? 0),
      groupCount: Number(totals.group_count ?? 0),
      shown: data.length,
      truncated: Number(totals.group_count ?? 0) > data.length,
    }));
  }),
);

/* ── GET /analytics/grn-breakdown/:dimension ────────────────────────────────────
   The GRN Analysis breakdown grouped purchase order lines too, so its bars left out
   every direct receipt (2,716 of the 2,718 GRNs) and opened a GRN list that held them
   (2026-10-17 E2E run, S1-D2). This groups the posted receipt lines the GRN KPIs count
   (grnLineFilter), and a bar opens '/grn?status=POSTED' showing exactly its receipts
   and tile totals. Item-level dimensions are read from the Item Master, as the list's
   item-level filters read them (domain/item-scope.ts). */

const GRN_DIMENSIONS: Record<string, BreakdownDimension> = {
  supplier: {
    id: 'g.supplier_id', label: 's.supplier_name',
    join: 'JOIN suppliers s ON s.id = g.supplier_id', title: 'Supplier', drill: 'supplierId',
  },
  item: {
    id: 'gl.item_id', label: "mi.item_code || ' — ' || mi.item_description",
    join: 'JOIN items mi ON mi.id = gl.item_id', title: 'Item', drill: 'itemId',
  },
  department: {
    id: 'mi.department_id', label: "COALESCE(d.name, 'Unassigned')",
    join: 'JOIN items mi ON mi.id = gl.item_id LEFT JOIN lookups d ON d.id = mi.department_id',
    title: 'Department', drill: 'departmentId',
  },
  costCentre: {
    id: 'mi.cost_centre_id', label: "COALESCE(cc.name, 'Unassigned')",
    join: 'JOIN items mi ON mi.id = gl.item_id LEFT JOIN lookups cc ON cc.id = mi.cost_centre_id',
    title: 'Cost Centre', drill: 'costCentreId',
  },
  mainGroup: {
    id: 'mi.main_group_id', label: "COALESCE(mg.name, 'Ungrouped')",
    join: 'JOIN items mi ON mi.id = gl.item_id LEFT JOIN lookups mg ON mg.id = mi.main_group_id',
    title: 'Main Group', drill: 'mainGroupId',
  },
  itemType: {
    id: 'mi.item_type_id', label: "COALESCE(it.name, 'Unclassified')",
    join: 'JOIN items mi ON mi.id = gl.item_id LEFT JOIN lookups it ON it.id = mi.item_type_id',
    title: 'Item Type', drill: 'itemTypeId',
  },
  grnType: {
    id: 'g.grn_type_id', label: "COALESCE(gt.name, 'Unspecified')",
    join: 'LEFT JOIN lookups gt ON gt.id = g.grn_type_id', title: 'GRN Type', drill: 'grnTypeId',
  },
  user: {
    id: 'g.received_by_user_id', label: "COALESCE(u.employee_name, 'Unassigned')",
    join: 'LEFT JOIN users u ON u.id = g.received_by_user_id', title: 'Received By / User', drill: 'userId',
  },
  hod: {
    id: "d.extra->>'hodUserId'", label: "COALESCE(hod_u.employee_name, 'Unassigned')",
    join: "JOIN items mi ON mi.id = gl.item_id LEFT JOIN lookups d ON d.id = mi.department_id LEFT JOIN users hod_u ON hod_u.id = (d.extra->>'hodUserId')::bigint",
    title: 'HOD', drill: 'hodId',
  },
};

router.get(
  '/grn-breakdown/:dimension',
  requireAnyPermission('dashboard.analyze', 'grn.analyze'),
  validateQuery(moduleBreakdownSchema),
  asyncHandler(async (req, res) => {
    const key = req.params.dimension ?? '';
    const dim = dimensionOf(GRN_DIMENSIONS, key, 'GRN');
    const f = parsedQuery<z.infer<typeof moduleBreakdownSchema>>(res);
    const grnTotalValueSql = `SUM(${grnLineTotalSql('gl', 'pol_v')})`;
    const { rows, totals } = await groupedBreakdown({
      dim,
      lines: () => grnLineFilter(f),
      from: 'FROM grn_lines gl JOIN grn_headers g ON g.id = gl.grn_id LEFT JOIN purchase_order_lines pol_v ON pol_v.id = gl.po_line_id',
      document: 'gl.grn_id',
      // The GRN list's tiles (grnListTotals) over the same lines.
      measures: { total_qty: 'SUM(gl.grn_qty)', total_value: grnTotalValueSql },
      valueSql: grnTotalValueSql,
      qtySql: 'SUM(gl.grn_qty)',
      sortSql: { value: grnTotalValueSql, qty: 'SUM(gl.grn_qty)', count: 'COUNT(DISTINCT gl.grn_id)' }[f.sortBy],
      limit: f.limit,
    });
    const grandTotal = totals.total_value ?? '0';
    const data = rows.map((r) => ({
      key: r.key,
      label: r.label,
      documentCount: Number(r.document_count),
      lineCount: Number(r.line_count),
      totalQty: r.total_qty ?? '0',
      totalValue: r.total_value ?? '0',
      sharePct: shareOf(r.total_value ?? 0, grandTotal),
    }));
    sendOk(res, data, meta(f, {
      dimension: key,
      dimensionTitle: dim.title,
      drilldownParam: dim.drill,
      drilldown: '/grn?status=POSTED',
      grandTotalValue: grandTotal,
      grandTotalQty: totals.total_qty ?? '0',
      documentCount: Number(totals.document_count ?? 0),
      groupCount: Number(totals.group_count ?? 0),
      shown: data.length,
      truncated: Number(totals.group_count ?? 0) > data.length,
    }));
  }),
);

/* ── GET /analytics/requisition-breakdown/:dimension ─────────────────────────
   Requisition has NO monetary value (it is a material request, not a purchase
   document — Rate is informational only), so this is a SEPARATE endpoint from
   /breakdown/:dimension rather than forcing quantity-only data through the
   PO's money-shaped (Value/Received/Pending ₹) response contract. Same
   architecture — server-controlled dimension map, one query, a grand total
   computed over the same filter — just a quantity vocabulary instead of a
   currency one. */

// Labels come from the masters, keyed as the group is: the header's copies of a name
// (department_name, employee_name, hod_name) and a line's item snapshot can differ
// between requisitions of one key, and each spelling made a bar of its own.
const REQUISITION_DIMENSIONS: Record<string, BreakdownDimension> = {
  item: {
    id: 'l.item_id', label: "mi.item_code || ' — ' || mi.item_description",
    join: 'JOIN requisition_lines l ON l.requisition_id = h.id JOIN items mi ON mi.id = l.item_id', title: 'Item', drill: 'itemId',
  },
  department: {
    id: 'h.department_id', label: "COALESCE(d.name, 'Unassigned')",
    join: 'LEFT JOIN lookups d ON d.id = h.department_id', title: 'Department', drill: 'departmentId',
  },
  requester: {
    id: 'h.requester_user_id', label: "COALESCE(ru.employee_name, 'Unknown')",
    join: 'LEFT JOIN users ru ON ru.id = h.requester_user_id', title: 'Requester', drill: 'requesterId',
  },
  hod: {
    id: 'h.hod_user_id', label: "COALESCE(hu.employee_name, 'Unassigned')",
    join: 'LEFT JOIN users hu ON hu.id = h.hod_user_id', title: 'HOD', drill: 'hodId',
  },
  machine: {
    id: 'h.machine_id', label: "COALESCE(m.name, 'Unspecified')",
    join: 'LEFT JOIN lookups m ON m.id = h.machine_id', title: 'Machine', drill: 'machineId',
  },
  costCentre: {
    id: 'h.cost_centre_id', label: "COALESCE(cc.name, 'Unspecified')",
    join: 'LEFT JOIN lookups cc ON cc.id = h.cost_centre_id', title: 'Cost Centre', drill: 'costCentreId',
  },
  user: {
    id: 'h.created_by', label: "COALESCE(cu.employee_name, 'Unknown')",
    join: 'LEFT JOIN users cu ON cu.id = h.created_by', title: 'User / Created By', drill: 'userId',
  },
};

const requisitionBreakdownSchema = universalFilterSchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(15),
  sortBy: z.enum(['requestedQty', 'issuedQty', 'count', 'pending']).default('requestedQty'),
});

router.get(
  '/requisition-breakdown/:dimension',
  requireAnyPermission('dashboard.analyze', 'requisition.analyze'),
  validateQuery(requisitionBreakdownSchema),
  asyncHandler(async (req, res) => {
    const key = req.params.dimension ?? '';
    const dim = REQUISITION_DIMENSIONS[key];
    if (!dim) {
      throw ValidationError(
        `Unknown requisition analysis dimension "${key}".`,
        [{ field: 'dimension', message: `Supported: ${Object.keys(REQUISITION_DIMENSIONS).join(', ')}.` }],
      );
    }
    const f = parsedQuery<z.infer<typeof requisitionBreakdownSchema>>(res);

    // One row per requisition and key, then the requisition's own totals: joined to its
    // lines, a requisition holding the item twice counted its totals twice, and under an
    // item filter its other items got bars of their own whose rows opened another list.
    // The grand total counts each requisition once.
    const pairs = (b: SqlBuilder) => {
      if (key === 'item' && f.itemId?.length) b.addRaw(`l.item_id = ANY(${b.push(f.itemId)})`);
      return `SELECT DISTINCT h.id AS requisition_id, ${dim.id} AS key, ${dim.label} AS label
                FROM requisition_headers h ${dim.join} ${b.where()}`;
    };

    const sortColumn = {
      requestedQty: 'SUM(bal.total_requested_qty)', issuedQty: 'SUM(bal.total_issued_qty)',
      count: 'COUNT(*)', pending: 'SUM(bal.total_pending_qty)',
    }[f.sortBy];
    const b = requisitionHeaderFilter(f);
    const pairSql = pairs(b);
    const limit = b.push(f.limit);

    const rows = await query<Record<string, string>>(
      `SELECT k.key::text                             AS key,
              k.label                                  AS label,
              COUNT(*)::int                            AS requisition_count,
              SUM(bal.total_requested_qty)             AS total_requested_qty,
              SUM(bal.total_issued_qty)                AS total_issued_qty,
              SUM(bal.total_pending_qty)                AS total_pending_qty,
              SUM(bal.total_excess_qty)                 AS total_excess_qty
         FROM (${pairSql}) k
         JOIN v_requisition_header_balance bal ON bal.requisition_id = k.requisition_id
        GROUP BY k.key, k.label
        ORDER BY ${sortColumn} DESC NULLS LAST, k.label
        LIMIT ${limit}`,
      b.params,
    );

    const tb = requisitionHeaderFilter(f);
    const [totals] = await query<Record<string, string>>(
      `SELECT SUM(bal.total_requested_qty) AS total_requested_qty, COUNT(*)::int AS requisition_count
         FROM requisition_headers h JOIN v_requisition_header_balance bal ON bal.requisition_id = h.id
         ${tb.where()}`,
      tb.params,
    );
    const gb = requisitionHeaderFilter(f);
    const [groups] = await query<{ group_count: number }>(
      `SELECT ${groupCountSql('k.key')} AS group_count FROM (${pairs(gb)}) k`, gb.params,
    );
    const groupCount = Number(groups?.group_count ?? 0);

    const grandTotalQty = totals?.total_requested_qty ?? '0';
    const data = rows.map((r) => ({
      key: r.key,
      label: r.label,
      requisitionCount: Number(r.requisition_count),
      totalRequestedQty: r.total_requested_qty ?? '0',
      totalIssuedQty: r.total_issued_qty ?? '0',
      totalPendingQty: r.total_pending_qty ?? '0',
      totalExcessQty: r.total_excess_qty ?? '0',
      sharePct: shareOf(r.total_requested_qty ?? 0, grandTotalQty),
    }));

    sendOk(res, data, meta(f, {
      dimension: key,
      dimensionTitle: dim.title,
      drilldownParam: dim.drill,
      // requisitionHeaderFilter leaves cancelled requisitions out, and so must the list a row opens.
      drilldown: '/requisitions?excludeCancelled=true',
      grandTotalRequestedQty: grandTotalQty,
      requisitionCount: Number(totals?.requisition_count ?? 0),
      groupCount,
      shown: data.length,
      truncated: groupCount > data.length,
    }));
  }),
);

/* ── GET /analytics/ageing ──────────────────────────────────────────────────── */

const ageingSchema = universalFilterSchema.extend({
  basis: z.enum(['po', 'indent', 'requisition']).default('po'),
});

router.get(
  '/ageing',
  // 'grn.analyze' included for the same reason as on /breakdown: GRN Analysis shows this panel.
  requireAnyPermission('dashboard.analyze', 'po.analyze', 'indent.analyze', 'grn.analyze', 'requisition.analyze'),
  validateQuery(ageingSchema),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<z.infer<typeof ageingSchema>>(res);

    if (f.basis === 'requisition') {
      // HOD-approved but not yet fully issued — Store Status still PENDING —
      // aged by how long it has sat in the store queue.
      const b = requisitionHeaderFilter(f);
      b.addRaw("h.status IN ('APPROVED','PARTIALLY_ISSUED')");
      const rows = await query<Record<string, string>>(
        `SELECT ${ageingCase('(CURRENT_DATE - h.requisition_date)::int')} AS bucket,
                COUNT(*)::int                          AS line_count,
                COUNT(DISTINCT h.id)::int               AS doc_count,
                SUM(bal.total_pending_qty)              AS pending_qty
           FROM requisition_headers h
           JOIN v_requisition_header_balance bal ON bal.requisition_id = h.id
           ${b.where()}
          GROUP BY 1`,
        b.params,
      );
      const map = new Map(rows.map((r) => [r.bucket, r]));
      sendOk(
        res,
        AGEING_BUCKETS.map((bk) => ({
          bucket: bk.key, label: bk.label,
          lineCount: Number(map.get(bk.key)?.line_count ?? 0),
          docCount: Number(map.get(bk.key)?.doc_count ?? 0),
          pendingQty: map.get(bk.key)?.pending_qty ?? '0',
          pendingValue: '0',
        })),
        meta(f, { basis: 'requisition', title: 'HOD-approved requisitions awaiting store issue' }),
      );
      return;
    }

    if (f.basis === 'indent') {
      const b = indentLineFilter(f);
      b.addRaw('v.is_eligible_for_po = TRUE');
      const rows = await query<Record<string, string>>(
        `SELECT ${ageingCase('(CURRENT_DATE - v.indent_date)::int')} AS bucket,
                COUNT(*)::int                  AS line_count,
                COUNT(DISTINCT v.indent_id)::int AS doc_count,
                SUM(v.open_pending_qty)        AS pending_qty,
                SUM(v.open_pending_qty * COALESCE(v.estimated_rate, 0)) AS pending_value
           FROM v_indent_line_balance v ${b.where()}
          GROUP BY 1`,
        b.params,
      );
      const map = new Map(rows.map((r) => [r.bucket, r]));
      sendOk(
        res,
        AGEING_BUCKETS.map((bk) => ({
          bucket: bk.key, label: bk.label,
          lineCount: Number(map.get(bk.key)?.line_count ?? 0),
          docCount: Number(map.get(bk.key)?.doc_count ?? 0),
          pendingQty: map.get(bk.key)?.pending_qty ?? '0',
          pendingValue: map.get(bk.key)?.pending_value ?? '0',
        })),
        meta(f, { basis: 'indent', title: 'Approved indent quantity awaiting purchase order' }),
      );
      return;
    }

    const b = poLineFilter(f);
    b.addRaw(PENDING);
    const rows = await query<Record<string, string>>(
      `SELECT ${ageingCase('(CURRENT_DATE - v.po_date)::int')} AS bucket,
              COUNT(*)::int                AS line_count,
              COUNT(DISTINCT v.po_id)::int AS doc_count,
              SUM(v.open_pending_qty)      AS pending_qty,
              SUM(v.open_pending_amount)   AS pending_value
         ${PO_LINE_FROM} ${b.where()}
        GROUP BY 1`,
      b.params,
    );
    const map = new Map(rows.map((r) => [r.bucket, r]));
    sendOk(
      res,
      AGEING_BUCKETS.map((bk) => ({
        bucket: bk.key, label: bk.label,
        lineCount: Number(map.get(bk.key)?.line_count ?? 0),
        docCount: Number(map.get(bk.key)?.doc_count ?? 0),
        pendingQty: map.get(bk.key)?.pending_qty ?? '0',
        pendingValue: map.get(bk.key)?.pending_value ?? '0',
      })),
      meta(f, { basis: 'po', title: 'Ordered quantity awaiting goods receipt' }),
    );
  }),
);

/* ── GET /analytics/supplier-performance ────────────────────────────────────── */

router.get(
  '/supplier-performance',
  requireAnyPermission('dashboard.analyze', 'po.analyze'),
  validateQuery(universalFilterSchema.extend({ limit: z.coerce.number().int().min(1).max(50).default(20) })),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<UniversalFilter & { limit: number }>(res);
    const b = poLineFilter(f);
    const limit = b.push(f.limit);

    const rows = await query<Record<string, string>>(
      `SELECT v.supplier_id::text AS key, s.supplier_name AS label,
              s.city, s.state,
              COUNT(DISTINCT v.po_id)::int  AS po_count,
              SUM(v.amount)                 AS total_value,
              SUM(v.po_qty)                 AS ordered_qty,
              SUM(v.received_qty)           AS received_qty,
              SUM(v.open_pending_amount)    AS pending_value,
              AVG(v.discount_pct)           AS avg_discount,
              COUNT(*) FILTER (WHERE ${poLineOverdueSql('v')})::int AS overdue_lines,
              COUNT(*)::int                 AS total_lines,
              MAX(v.po_date)                AS last_po_date
         FROM v_po_line_balance v
         JOIN suppliers s ON s.id = v.supplier_id
         ${b.where()}
        GROUP BY v.supplier_id, s.supplier_name, s.city, s.state
        ORDER BY SUM(v.amount) DESC
        LIMIT ${limit}`,
      b.params,
    );

    const data = rows.map((r) => ({
      key: r.key,
      label: r.label,
      city: r.city,
      state: r.state,
      poCount: Number(r.po_count),
      totalValue: r.total_value ?? '0',
      orderedQty: r.ordered_qty ?? '0',
      receivedQty: r.received_qty ?? '0',
      pendingValue: r.pending_value ?? '0',
      avgDiscount: dec(r.avg_discount ?? 0).toDecimalPlaces(2).toNumber(),
      // Fulfilment: how much of what was ordered has actually arrived.
      fulfilmentRate: shareOf(r.received_qty ?? 0, r.ordered_qty ?? 0),
      // On-time: share of open lines NOT past their promised delivery date.
      onTimeRate: Number(r.total_lines) > 0
        ? Number((100 - shareOf(r.overdue_lines ?? 0, r.total_lines)).toFixed(2))
        : 100,
      overdueLines: Number(r.overdue_lines),
      lastPoDate: r.last_po_date,
    }));

    sendOk(res, data, meta(f));
  }),
);

/* ── GET /analytics/exceptions ──────────────────────────────────────────────── */
/* Things management should look at, each with a drill-down target (SRS §13).    */

router.get(
  '/exceptions',
  requirePermission('dashboard.analyze'),
  validateQuery(universalFilterSchema),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<UniversalFilter>(res);

    const [overdue] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(v.open_pending_amount), 0) AS value
         FROM v_po_line_balance v
        WHERE ${poLineOverdueSql('v')}`,
    );
    const [stale] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(v.open_pending_amount), 0) AS value
         FROM v_po_line_balance v
        WHERE ${PENDING} AND (CURRENT_DATE - v.po_date) > 60`,
    );
    const [oldPending] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n FROM purchase_indent_headers
        WHERE status = 'PENDING_APPROVAL' AND (CURRENT_DATE - indent_date) > 7`,
    );
    const [unordered] = await query<Record<string, string>>(
      `SELECT COUNT(DISTINCT indent_id)::int AS n, COALESCE(SUM(open_pending_qty * COALESCE(estimated_rate,0)), 0) AS value
         FROM v_indent_line_balance
        WHERE is_eligible_for_po AND (CURRENT_DATE - indent_date) > 30`,
    );
    const [draftPo] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n FROM purchase_order_headers
        WHERE status = 'DRAFT' AND (CURRENT_DATE - po_date) > 3`,
    );
    const [draftGrn] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n FROM grn_headers
        WHERE status = 'DRAFT' AND (CURRENT_DATE - grn_date) > 2`,
    );
    // A genuine data-integrity alarm: persisted status disagreeing with receipts.
    const [statusDrift] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n FROM v_po_header_balance WHERE status <> derived_status`,
    );
    const [reqPending] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n FROM requisition_headers
        WHERE status = 'PENDING_APPROVAL' AND (CURRENT_DATE - requisition_date) > 7`,
    );
    const [reqAwaitingIssue] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n FROM requisition_headers
        WHERE status IN ('APPROVED','PARTIALLY_ISSUED') AND (CURRENT_DATE - requisition_date) > 14`,
    );
    const [rateSpike] = await query<Record<string, string>>(
      `SELECT COUNT(*)::int AS n FROM (
         SELECT v.item_id, MIN(v.final_rate) AS lo, MAX(v.final_rate) AS hi
           FROM v_po_line_balance v
          WHERE v.po_status <> 'CANCELLED' AND v.po_date >= CURRENT_DATE - 180
          GROUP BY v.item_id
         HAVING MIN(v.final_rate) > 0 AND MAX(v.final_rate) > MIN(v.final_rate) * 1.25
       ) t`,
    );

    sendOk(res, [
      { key: 'overdue_deliveries', label: 'Overdue deliveries', count: Number(overdue?.n ?? 0), value: overdue?.value ?? '0', severity: 'high', description: 'Purchase order lines past their promised delivery date with quantity outstanding.', drilldown: '/purchase-orders/pending?overdue=true' },
      { key: 'stale_pos', label: 'Purchase orders open over 60 days', count: Number(stale?.n ?? 0), value: stale?.value ?? '0', severity: 'high', description: 'Long-outstanding commitments that may never be delivered.', drilldown: '/purchase-orders/pending' },
      { key: 'ageing_approvals', label: 'Indents awaiting approval over 7 days', count: Number(oldPending?.n ?? 0), value: null, severity: 'medium', description: 'Requisitions blocked at the approval step.', drilldown: '/indents?status=PENDING_APPROVAL' },
      { key: 'unordered_indents', label: 'Approved indents unordered over 30 days', count: Number(unordered?.n ?? 0), value: unordered?.value ?? '0', severity: 'medium', description: 'Approved demand that has not been converted into a purchase order.', drilldown: '/indents?status=APPROVED' },
      { key: 'stale_draft_pos', label: 'Draft purchase orders over 3 days old', count: Number(draftPo?.n ?? 0), value: null, severity: 'low', description: 'Unissued drafts holding indent quantity in reserve.', drilldown: '/purchase-orders?status=DRAFT' },
      { key: 'stale_draft_grns', label: 'Unposted GRNs over 2 days old', count: Number(draftGrn?.n ?? 0), value: null, severity: 'medium', description: 'Received goods not yet reflected in purchase order balances.', drilldown: '/grn?status=DRAFT' },
      { key: 'rate_variance', label: 'Items with over 25% rate variance', count: Number(rateSpike?.n ?? 0), value: null, severity: 'low', description: 'Items whose purchase rate has moved sharply in the last 180 days.', drilldown: '/masters/items' },
      { key: 'status_drift', label: 'Documents with inconsistent status', count: Number(statusDrift?.n ?? 0), value: null, severity: Number(statusDrift?.n ?? 0) > 0 ? 'high' : 'low', description: 'Purchase orders whose stored status disagrees with their receipts. Expected to be zero.', drilldown: '/purchase-orders' },
      { key: 'requisition_pending_hod', label: 'Requisitions awaiting HOD approval over 7 days', count: Number(reqPending?.n ?? 0), value: null, severity: 'medium', description: 'Material requisitions blocked at the HOD approval step.', drilldown: '/requisitions?status=PENDING_APPROVAL' },
      { key: 'requisition_awaiting_issue', label: 'Approved requisitions awaiting store issue over 14 days', count: Number(reqAwaitingIssue?.n ?? 0), value: null, severity: 'medium', description: 'HOD-approved requisitions Store has not yet acted on.', drilldown: '/requisitions/store-queue' },
    ], meta(f));
  }),
);

/* ── GET /analytics/top-movers ──────────────────────────────────────────────── */

router.get(
  '/top-movers',
  requireAnyPermission('dashboard.analyze', 'po.analyze'),
  validateQuery(universalFilterSchema.extend({ limit: z.coerce.number().int().min(1).max(20).default(5) })),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<UniversalFilter & { limit: number }>(res);

    const topB = poLineFilter(f);
    const topLimit = topB.push(f.limit);
    const topItems = await query(
      `SELECT v.item_id::text AS key, v.item_code, v.item_description AS label,
              SUM(v.amount) AS total_value, SUM(v.po_qty) AS total_qty,
              COUNT(DISTINCT v.po_id)::int AS po_count
         ${PO_LINE_FROM} ${topB.where()}
        GROUP BY v.item_id, v.item_code, v.item_description
        ORDER BY SUM(v.amount) DESC LIMIT ${topLimit}`,
      topB.params,
    );

    const botB = poLineFilter(f);
    const botLimit = botB.push(f.limit);
    const bottomItems = await query(
      `SELECT v.item_id::text AS key, v.item_code, v.item_description AS label,
              SUM(v.amount) AS total_value, SUM(v.po_qty) AS total_qty,
              COUNT(DISTINCT v.po_id)::int AS po_count
         ${PO_LINE_FROM} ${botB.where()}
        GROUP BY v.item_id, v.item_code, v.item_description
        ORDER BY SUM(v.amount) ASC LIMIT ${botLimit}`,
      botB.params,
    );

    const supB = poLineFilter(f);
    const supLimit = supB.push(f.limit);
    const topSuppliers = await query(
      `SELECT v.supplier_id::text AS key, s.supplier_name AS label,
              SUM(v.amount) AS total_value, COUNT(DISTINCT v.po_id)::int AS po_count
         FROM v_po_line_balance v JOIN suppliers s ON s.id = v.supplier_id
         ${supB.where()}
        GROUP BY v.supplier_id, s.supplier_name
        ORDER BY SUM(v.amount) DESC LIMIT ${supLimit}`,
      supB.params,
    );

    sendOk(res, { topItems, bottomItems, topSuppliers }, meta(f));
  }),
);

export default router;
