/**
 * Purchase Follow-Ups service:
 *   - Item-wise & PO-wise follow-up tracking over open/closed issued PO lines
 *   - Original Expected Delivery Date preservation + Target Date revisions history
 *   - Append-only Supplier Follow-up logs
 *   - User-specific Alert acknowledgment state (re-arms automatically on new target date)
 */
import { query, queryOne, withTransaction, txQueryOne, SqlBuilder, type Queryable } from '../../db/index.js';
import { NotFoundError, BusinessRuleError } from '../../core/errors.js';
import { kolkataToday } from '../../core/http.js';
import { addContains, addFyFilter } from '../../domain/list-filters.js';
import { totalsByUom, type UomTotal } from '../../domain/pending.js';
import {
  computeFollowUpState,
  FOLLOWUP_REMINDER_WINDOW_DAYS,
  type FollowUpStatus,
} from './status.js';

export const FOLLOWUP_STATUSES: FollowUpStatus[] = [
  'OVERDUE',
  'DELIVERY_DUE',
  'FOLLOWUP_TODAY',
  'DUE_FOR_FOLLOWUP',
  'PARTIALLY_RECEIVED',
  'SCHEDULED',
  'NO_TARGET_DATE',
  'FULLY_RECEIVED',
];

export interface FollowUpActor {
  userId: number;
  employeeName: string;
}

export interface FollowUpListQuery {
  page: number;
  pageSize: number;
  search?: string;
  poNo?: string;
  itemCode?: string;
  itemName?: string;
  supplierId?: number[];
  departmentId?: number[];
  fy?: string[];
  uomId?: number[];
  status?: FollowUpStatus | 'ALL' | 'ALERTS' | 'PENDING';
  poStatus?: string[];
  dateFrom?: string;
  dateTo?: string;
  sortBy?: 'urgency' | 'poDate' | 'poNo' | 'supplier' | 'itemCode' | 'targetDate' | 'daysRemaining' | 'pendingQty';
  sortDir?: 'asc' | 'desc';
  pendingOnly?: 'true' | 'false';
}

export interface FollowUpRowDto {
  po_followup_id: number | null;
  po_line_id: number;
  po_id: number;
  po_no: string;
  financial_year: string;
  po_date: string;
  po_status: string;
  line_no: number;
  supplier_id: number;
  supplier_code: string | null;
  supplier_name: string;
  item_id: number | null;
  item_code: string;
  item_name: string;
  item_description: string;
  uom_id: number | null;
  uom_code: string | null;
  department_id: number | null;
  department_name: string | null;
  po_qty: string;
  received_qty: string;
  pending_qty: string;
  qc_rejected_qty: string;
  lead_time_days: number | null;
  lead_time_source: string | null;
  original_expected_date: string | null;
  current_target_date: string | null;
  reminder_date: string | null;
  days_remaining: number | null;
  followup_status: FollowUpStatus;
  followup_status_label: string;
  is_partially_received: boolean;
  is_alert_eligible: boolean;
  is_acknowledged: boolean;
  last_followup_date: string | null;
  next_followup_date: string | null;
  last_contacted: boolean | null;
  last_supplier_response: string | null;
  last_remarks: string | null;
  followup_owner_user_id: number | null;
  followup_owner_name: string | null;
  manual_sheet_remarks: string | null;
  manual_sheet_tentative_date: string | null;
  sheet_row_number: number | null;
  sheet_sync_status: string | null;
  sheet_last_synced_at: string | null;
  sheet_last_error: string | null;
  revision_count: number;
  log_count: number;
}

const EFFECTIVE_LEAD_TIME_SQL = 'COALESCE(pf.lead_time_days, itm.lead_time_days, s.default_lead_time_days)';
const ORIG_EXPECTED_DATE_SQL = `COALESCE(
  pf.original_expected_date,
  pol.delivery_date,
  poh.delivery_date,
  CASE WHEN ${EFFECTIVE_LEAD_TIME_SQL} IS NOT NULL THEN (poh.po_date + (${EFFECTIVE_LEAD_TIME_SQL})::int) END
)`;
const TARGET_DATE_SQL = `COALESCE(pf.current_target_date, ${ORIG_EXPECTED_DATE_SQL})`;

function isoDateOrNull(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1]! : null;
}

interface RawFollowUpRow {
  po_followup_id: number | null;
  po_line_id: number;
  po_id: number;
  po_no: string;
  financial_year: string;
  po_date: unknown;
  po_status: string;
  line_no: number;
  is_closed: boolean;
  supplier_id: number;
  supplier_code: string | null;
  supplier_name: string;
  item_id: number | null;
  item_code: string;
  item_name: string;
  item_description: string;
  uom_id: number | null;
  uom_code: string | null;
  department_id: number | null;
  department_name: string | null;
  po_qty: string;
  received_qty: string;
  open_pending_qty: string;
  qc_rejected_qty: string;
  line_delivery_date: unknown;
  po_delivery_date: unknown;
  effective_lead_time_days: number | null;
  lead_time_source: string | null;
  stored_original_expected_date: unknown;
  stored_current_target_date: unknown;
  last_followup_date: unknown;
  next_followup_date: unknown;
  last_contacted: boolean | null;
  last_supplier_response: string | null;
  last_remarks: string | null;
  followup_owner_user_id: number | null;
  followup_owner_name: string | null;
  manual_sheet_remarks: string | null;
  manual_sheet_tentative_date: string | null;
  sheet_row_number: number | null;
  sheet_sync_status: string | null;
  sheet_last_synced_at: unknown;
  sheet_last_error: string | null;
  revision_count: number;
  log_count: number;
  is_acknowledged?: boolean;
}

function hydrateFollowUpRow(r: RawFollowUpRow, today: string): FollowUpRowDto {
  const poDate = isoDateOrNull(r.po_date) ?? today;
  const lineDue = isoDateOrNull(r.line_delivery_date);
  const poDue = isoDateOrNull(r.po_delivery_date);
  const storedOrig = isoDateOrNull(r.stored_original_expected_date);
  const storedTarget = isoDateOrNull(r.stored_current_target_date);
  const nextFollowup = isoDateOrNull(r.next_followup_date);
  const lastFollowup = isoDateOrNull(r.last_followup_date);
  const leadTimeDays = r.effective_lead_time_days != null ? Number(r.effective_lead_time_days) : null;
  const pendingQty = Number(r.open_pending_qty ?? 0);
  const receivedQty = Number(r.received_qty ?? 0);
  const poQty = Number(r.po_qty ?? 0);

  const computed = computeFollowUpState({
    today,
    poDate,
    poStatus: r.po_status,
    isClosed: Boolean(r.is_closed),
    poQty,
    receivedQty,
    pendingQty,
    leadTimeDays,
    explicitLineDueDate: lineDue,
    explicitPoDueDate: poDue,
    storedOriginalExpectedDate: storedOrig,
    storedCurrentTargetDate: storedTarget,
    nextFollowupDate: nextFollowup,
  });

  return {
    po_followup_id: r.po_followup_id ? Number(r.po_followup_id) : null,
    po_line_id: Number(r.po_line_id),
    po_id: Number(r.po_id),
    po_no: r.po_no,
    financial_year: r.financial_year,
    po_date: poDate,
    po_status: r.po_status,
    line_no: Number(r.line_no),
    supplier_id: Number(r.supplier_id),
    supplier_code: r.supplier_code,
    supplier_name: r.supplier_name,
    item_id: r.item_id ? Number(r.item_id) : null,
    item_code: r.item_code,
    item_name: r.item_name || r.item_description,
    item_description: r.item_description,
    uom_id: r.uom_id ? Number(r.uom_id) : null,
    uom_code: r.uom_code,
    department_id: r.department_id ? Number(r.department_id) : null,
    department_name: r.department_name,
    po_qty: r.po_qty,
    received_qty: r.received_qty,
    pending_qty: r.open_pending_qty,
    qc_rejected_qty: r.qc_rejected_qty,
    lead_time_days: leadTimeDays,
    lead_time_source: r.lead_time_source ?? (leadTimeDays != null ? 'ITEM_OR_SUPPLIER_MASTER' : null),
    original_expected_date: computed.originalExpectedDate,
    current_target_date: computed.currentTargetDate,
    reminder_date: computed.reminderDate,
    days_remaining: computed.daysRemaining,
    followup_status: computed.followupStatus,
    followup_status_label: computed.followupStatusLabel,
    is_partially_received: computed.isPartiallyReceived,
    is_alert_eligible: computed.isAlertEligible,
    is_acknowledged: Boolean(r.is_acknowledged),
    last_followup_date: lastFollowup,
    next_followup_date: nextFollowup,
    last_contacted: r.last_contacted,
    last_supplier_response: r.last_supplier_response,
    last_remarks: r.last_remarks,
    followup_owner_user_id: r.followup_owner_user_id ? Number(r.followup_owner_user_id) : null,
    followup_owner_name: r.followup_owner_name,
    manual_sheet_remarks: r.manual_sheet_remarks,
    manual_sheet_tentative_date: r.manual_sheet_tentative_date,
    sheet_row_number: r.sheet_row_number ? Number(r.sheet_row_number) : null,
    sheet_sync_status: r.sheet_sync_status,
    sheet_last_synced_at: r.sheet_last_synced_at ? new Date(String(r.sheet_last_synced_at)).toISOString() : null,
    sheet_last_error: r.sheet_last_error,
    revision_count: Number(r.revision_count ?? 0),
    log_count: Number(r.log_count ?? 0),
  };
}

function sqlStatusExpression(todayParam: string): string {
  const isOpenSql = `(v.po_status IN ('OPEN', 'PARTIALLY_RECEIVED') AND NOT v.is_closed AND v.open_pending_qty > 0)`;
  const daysRemSql = `(${TARGET_DATE_SQL} - ${todayParam}::date)`;
  return `
    CASE
      WHEN NOT ${isOpenSql} THEN 'FULLY_RECEIVED'
      WHEN ${TARGET_DATE_SQL} IS NOT NULL AND ${daysRemSql} < 0 THEN 'OVERDUE'
      WHEN ${TARGET_DATE_SQL} IS NOT NULL AND ${daysRemSql} = 0 THEN 'DELIVERY_DUE'
      WHEN (${TARGET_DATE_SQL} IS NOT NULL AND ${daysRemSql} = ${FOLLOWUP_REMINDER_WINDOW_DAYS})
           OR (pf.next_followup_date IS NOT NULL AND pf.next_followup_date <= ${todayParam}::date) THEN 'FOLLOWUP_TODAY'
      WHEN ${TARGET_DATE_SQL} IS NOT NULL AND ${daysRemSql} BETWEEN 1 AND ${FOLLOWUP_REMINDER_WINDOW_DAYS - 1} THEN 'DUE_FOR_FOLLOWUP'
      WHEN v.received_qty > 0 AND v.open_pending_qty > 0 THEN 'PARTIALLY_RECEIVED'
      WHEN ${TARGET_DATE_SQL} IS NOT NULL THEN 'SCHEDULED'
      ELSE 'NO_TARGET_DATE'
    END
  `;
}

function buildFollowUpBaseFilter(q: FollowUpListQuery, today: string): { b: SqlBuilder; todayParam: string; statusExpr: string } {
  const b = new SqlBuilder();
  const todayParam = b.push(today);
  const statusExpr = sqlStatusExpression(todayParam);

  // Follow-ups cover issued orders (never drafts or cancelled POs).
  b.addRaw("v.po_status NOT IN ('DRAFT', 'CANCELLED')");

  if (q.pendingOnly === 'true') {
    b.addRaw("v.po_status IN ('OPEN', 'PARTIALLY_RECEIVED') AND NOT v.is_closed AND v.open_pending_qty > 0");
  }
  b.addIn('v.supplier_id', q.supplierId);
  b.addIn('v.uom_id', q.uomId);
  b.addIn('v.po_status', q.poStatus);
  addContains(b, 'v.po_no', q.poNo);
  addContains(b, 'v.item_code', q.itemCode);
  addContains(b, ['v.item_description', "COALESCE(itm.item_name, '')"], q.itemName);
  addFyFilter(b, 'poh.financial_year', q.fy);
  b.add('v.po_date >= ?', q.dateFrom);
  b.add('v.po_date <= ?', q.dateTo);

  if (q.departmentId?.length) {
    const p = b.push(q.departmentId);
    b.addRaw(`itm.department_id = ANY(${p})`);
  }

  if (q.search?.trim()) {
    const p = b.push(`%${q.search.trim().toLowerCase()}%`);
    b.addRaw(
      `(lower(v.po_no) LIKE ${p} OR lower(s.supplier_name) LIKE ${p} ` +
      `OR lower(v.item_code) LIKE ${p} OR lower(COALESCE(itm.item_name, '')) LIKE ${p} ` +
      `OR lower(v.item_description) LIKE ${p} OR lower(COALESCE(pf.last_remarks, '')) LIKE ${p})`,
    );
  }

  if (q.status && q.status !== 'ALL') {
    if (q.status === 'PENDING') {
      b.addRaw("v.po_status IN ('OPEN', 'PARTIALLY_RECEIVED') AND NOT v.is_closed AND v.open_pending_qty > 0");
    } else if (q.status === 'ALERTS') {
      b.addRaw(`(${statusExpr}) IN ('OVERDUE', 'DELIVERY_DUE', 'FOLLOWUP_TODAY', 'DUE_FOR_FOLLOWUP')`);
    } else if (q.status === 'PARTIALLY_RECEIVED') {
      b.addRaw("(v.po_status IN ('OPEN', 'PARTIALLY_RECEIVED') AND NOT v.is_closed AND v.received_qty > 0 AND v.open_pending_qty > 0)");
    } else {
      const sp = b.push(q.status);
      b.addRaw(`(${statusExpr}) = ${sp}`);
    }
  }

  return { b, todayParam, statusExpr };
}

const FOLLOWUP_FROM = `
  FROM v_po_line_balance v
  JOIN purchase_order_headers poh ON poh.id = v.po_id
  JOIN purchase_order_lines pol ON pol.id = v.po_line_id
  JOIN suppliers s ON s.id = v.supplier_id
  LEFT JOIN items itm ON itm.id = v.item_id
  LEFT JOIN lookups u ON u.id = v.uom_id
  LEFT JOIN lookups d ON d.id = itm.department_id
  LEFT JOIN po_followups pf ON pf.po_line_id = v.po_line_id
`;

function followUpSelectCols(userParam: string | null, statusExpr: string): string {
  const ackSelect = userParam
    ? `EXISTS (
         SELECT 1 FROM po_followup_alert_acks ack
          WHERE ack.user_id = ${userParam}
            AND ack.followup_id = pf.id
            AND COALESCE(ack.target_date, DATE '1900-01-01') = COALESCE(${TARGET_DATE_SQL}, DATE '1900-01-01')
            AND ack.reminder_stage = (${statusExpr})
       ) AS is_acknowledged`
    : 'FALSE AS is_acknowledged';
  return `
    pf.id AS po_followup_id,
    v.po_line_id,
    v.po_id,
    v.po_no,
    poh.financial_year,
    v.po_date,
    v.po_status,
    v.line_no,
    v.is_closed,
    v.supplier_id,
    s.supplier_code,
    s.supplier_name,
    v.item_id,
    v.item_code,
    COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
    v.item_description,
    v.uom_id,
    u.code AS uom_code,
    itm.department_id,
    d.name AS department_name,
    v.po_qty,
    v.received_qty,
    v.open_pending_qty,
    v.qc_rejected_qty,
    pol.delivery_date AS line_delivery_date,
    poh.delivery_date AS po_delivery_date,
    ${EFFECTIVE_LEAD_TIME_SQL}::int AS effective_lead_time_days,
    pf.lead_time_source,
    pf.original_expected_date AS stored_original_expected_date,
    pf.current_target_date AS stored_current_target_date,
    pf.last_followup_date,
    pf.next_followup_date,
    pf.last_contacted,
    pf.last_supplier_response,
    pf.last_remarks,
    pf.followup_owner_user_id,
    pf.followup_owner_name,
    pf.manual_sheet_remarks,
    pf.manual_sheet_tentative_date,
    pf.sheet_row_number,
    pf.sheet_sync_status,
    pf.sheet_last_synced_at,
    pf.sheet_last_error,
    (SELECT COUNT(*)::int FROM po_followup_target_revisions rv WHERE rv.po_line_id = v.po_line_id) AS revision_count,
    (SELECT COUNT(*)::int FROM po_followup_logs lg WHERE lg.po_line_id = v.po_line_id) AS log_count,
    ${ackSelect}
  `;
}

function orderByFollowUp(q: FollowUpListQuery, todayParam: string, statusExpr: string): string {
  const dir = q.sortDir === 'desc' ? 'DESC' : 'ASC';
  const urgencyRank = `CASE (${statusExpr})
    WHEN 'OVERDUE' THEN 0
    WHEN 'DELIVERY_DUE' THEN 1
    WHEN 'FOLLOWUP_TODAY' THEN 2
    WHEN 'DUE_FOR_FOLLOWUP' THEN 3
    WHEN 'PARTIALLY_RECEIVED' THEN 4
    WHEN 'SCHEDULED' THEN 5
    WHEN 'NO_TARGET_DATE' THEN 6
    ELSE 7
  END`;
  switch (q.sortBy) {
    case 'poDate': return `v.po_date ${dir}, v.po_no DESC, v.line_no ASC`;
    case 'poNo': return `v.po_no ${dir}, v.line_no ASC`;
    case 'supplier': return `s.supplier_name ${dir}, v.po_date DESC, v.line_no ASC`;
    case 'itemCode': return `v.item_code ${dir}, v.po_date DESC`;
    case 'targetDate': return `${TARGET_DATE_SQL} ${dir} NULLS LAST, v.po_date DESC`;
    case 'daysRemaining': return `(${TARGET_DATE_SQL} - ${todayParam}::date) ${dir} NULLS LAST, v.po_date DESC`;
    case 'pendingQty': return `v.open_pending_qty ${dir}, v.po_date DESC`;
    default:
      return `${urgencyRank} ASC, (${TARGET_DATE_SQL} - ${todayParam}::date) ASC NULLS LAST, v.po_date DESC, v.line_no ASC`;
  }
}

export interface FollowUpSummary {
  today: string;
  totalCount: number;
  overdueCount: number;
  deliveryDueCount: number;
  followupTodayCount: number;
  dueForFollowupCount: number;
  partiallyReceivedCount: number;
  scheduledCount: number;
  noTargetDateCount: number;
  fullyReceivedCount: number;
  alertCount: number;
  byUom: UomTotal[];
  lastSyncRun: Record<string, unknown> | null;
}

export async function listFollowUps(
  q: FollowUpListQuery,
  userId: number | null,
  all = false,
): Promise<{ rows: FollowUpRowDto[]; total: number; summary: FollowUpSummary }> {
  const today = kolkataToday();
  const { b, todayParam, statusExpr } = buildFollowUpBaseFilter(q, today);

  // Summary counts use all filters EXCEPT q.status so filter tabs always display live counts.
  const sumBase = buildFollowUpBaseFilter({ ...q, status: 'ALL' }, today);
  const sumRow = await queryOne<Record<string, number | string>>(
    `SELECT COUNT(*)::int AS total_count,
            COUNT(*) FILTER (WHERE (${sumBase.statusExpr}) = 'OVERDUE')::int AS overdue_count,
            COUNT(*) FILTER (WHERE (${sumBase.statusExpr}) = 'DELIVERY_DUE')::int AS delivery_due_count,
            COUNT(*) FILTER (WHERE (${sumBase.statusExpr}) = 'FOLLOWUP_TODAY')::int AS followup_today_count,
            COUNT(*) FILTER (WHERE (${sumBase.statusExpr}) = 'DUE_FOR_FOLLOWUP')::int AS due_for_followup_count,
            COUNT(*) FILTER (WHERE v.po_status IN ('OPEN', 'PARTIALLY_RECEIVED') AND NOT v.is_closed AND v.received_qty > 0 AND v.open_pending_qty > 0)::int AS partially_received_count,
            COUNT(*) FILTER (WHERE (${sumBase.statusExpr}) = 'SCHEDULED')::int AS scheduled_count,
            COUNT(*) FILTER (WHERE (${sumBase.statusExpr}) = 'NO_TARGET_DATE')::int AS no_target_date_count,
            COUNT(*) FILTER (WHERE (${sumBase.statusExpr}) = 'FULLY_RECEIVED')::int AS fully_received_count
       ${FOLLOWUP_FROM} ${sumBase.b.where()}`,
    sumBase.b.params,
  );

  const countRow = await queryOne<{ n: number }>(
    `SELECT COUNT(*)::int AS n ${FOLLOWUP_FROM} ${b.where()}`,
    b.params,
  );
  const total = Number(countRow?.n ?? 0);

  const byUom = await totalsByUom('v.uom_id', {
    poQty: 'v.po_qty',
    receivedQty: 'v.received_qty',
    pendingQty: 'v.open_pending_qty',
  }, `${FOLLOWUP_FROM} ${b.where()}`, b.params);

  const userParam = userId ? b.push(userId) : null;
  const orderSql = orderByFollowUp(q, todayParam, statusExpr);
  const limitSql = all ? '' : `LIMIT ${b.push(q.pageSize)} OFFSET ${b.push((q.page - 1) * q.pageSize)}`;

  const rawRows = await query<RawFollowUpRow>(
    `SELECT ${followUpSelectCols(userParam, statusExpr)}
       ${FOLLOWUP_FROM}
       ${b.where()}
      ORDER BY ${orderSql}
      ${limitSql}`,
    b.params,
  );

  const lastSyncRun = await queryOne<Record<string, unknown>>(
    `SELECT id, mode, status, started_at, finished_at, reconciled_count, backfilled_count,
            updated_count, unmatched_count, error_count, error_message
       FROM po_followup_sync_runs
      ORDER BY id DESC
      LIMIT 1`,
  );

  const overdueCount = Number(sumRow?.overdue_count ?? 0);
  const deliveryDueCount = Number(sumRow?.delivery_due_count ?? 0);
  const followupTodayCount = Number(sumRow?.followup_today_count ?? 0);
  const dueForFollowupCount = Number(sumRow?.due_for_followup_count ?? 0);

  return {
    rows: rawRows.map((r) => hydrateFollowUpRow(r, today)),
    total,
    summary: {
      today,
      totalCount: Number(sumRow?.total_count ?? 0),
      overdueCount,
      deliveryDueCount,
      followupTodayCount,
      dueForFollowupCount,
      partiallyReceivedCount: Number(sumRow?.partially_received_count ?? 0),
      scheduledCount: Number(sumRow?.scheduled_count ?? 0),
      noTargetDateCount: Number(sumRow?.no_target_date_count ?? 0),
      fullyReceivedCount: Number(sumRow?.fully_received_count ?? 0),
      alertCount: overdueCount + deliveryDueCount + followupTodayCount + dueForFollowupCount,
      byUom,
      lastSyncRun: lastSyncRun ?? null,
    },
  };
}

/** Ensures a persistent `po_followups` row exists for the PO line and returns it locked inside `tx`. */
export async function ensureFollowUpRow(
  tx: Queryable,
  poLineId: number,
  today: string,
): Promise<{
  id: number;
  po_id: number;
  po_line_id: number;
  lead_time_days: number | null;
  original_expected_date: string | null;
  current_target_date: string | null;
}> {
  const src = await txQueryOne<RawFollowUpRow>(
    tx,
    `SELECT NULL::bigint AS po_followup_id, v.po_line_id, v.po_id, v.po_no, poh.financial_year, v.po_date, v.po_status,
            v.line_no, v.is_closed, v.supplier_id, s.supplier_code, s.supplier_name,
            v.item_id, v.item_code, COALESCE(NULLIF(btrim(itm.item_name), ''), v.item_description) AS item_name,
            v.item_description, v.uom_id, u.code AS uom_code, itm.department_id, d.name AS department_name,
            v.po_qty, v.received_qty, v.open_pending_qty, v.qc_rejected_qty,
            pol.delivery_date AS line_delivery_date, poh.delivery_date AS po_delivery_date,
            ${EFFECTIVE_LEAD_TIME_SQL}::int AS effective_lead_time_days,
            pf.lead_time_source, pf.original_expected_date AS stored_original_expected_date,
            pf.current_target_date AS stored_current_target_date,
            pf.last_followup_date, pf.next_followup_date, pf.last_contacted,
            pf.last_supplier_response, pf.last_remarks, pf.followup_owner_user_id, pf.followup_owner_name,
            pf.manual_sheet_remarks, pf.manual_sheet_tentative_date, pf.sheet_row_number,
            pf.sheet_sync_status, pf.sheet_last_synced_at, pf.sheet_last_error,
            0 AS revision_count, 0 AS log_count
       ${FOLLOWUP_FROM}
      WHERE v.po_line_id = $1`,
    [poLineId],
  );
  if (!src) throw NotFoundError('Purchase order line');

  const computed = computeFollowUpState({
    today,
    poDate: isoDateOrNull(src.po_date) ?? today,
    poStatus: src.po_status,
    isClosed: Boolean(src.is_closed),
    poQty: Number(src.po_qty ?? 0),
    receivedQty: Number(src.received_qty ?? 0),
    pendingQty: Number(src.open_pending_qty ?? 0),
    leadTimeDays: src.effective_lead_time_days != null ? Number(src.effective_lead_time_days) : null,
    explicitLineDueDate: isoDateOrNull(src.line_delivery_date),
    explicitPoDueDate: isoDateOrNull(src.po_delivery_date),
    storedOriginalExpectedDate: isoDateOrNull(src.stored_original_expected_date),
    storedCurrentTargetDate: isoDateOrNull(src.stored_current_target_date),
    nextFollowupDate: isoDateOrNull(src.next_followup_date),
  });

  const existing = await txQueryOne<{
    id: number;
    po_id: number;
    po_line_id: number;
    lead_time_days: number | null;
    original_expected_date: unknown;
    current_target_date: unknown;
  }>(
    tx,
    'SELECT id, po_id, po_line_id, lead_time_days, original_expected_date, current_target_date FROM po_followups WHERE po_line_id = $1 FOR UPDATE',
    [poLineId],
  );
  if (existing) {
    // Preserve stored original_expected_date once set; fill only if previously NULL.
    const orig = isoDateOrNull(existing.original_expected_date) ?? computed.originalExpectedDate;
    const curr = isoDateOrNull(existing.current_target_date) ?? computed.currentTargetDate;
    if (
      (!isoDateOrNull(existing.original_expected_date) && orig)
      || (!isoDateOrNull(existing.current_target_date) && curr)
      || (existing.lead_time_days == null && src.effective_lead_time_days != null)
    ) {
      await tx.query(
        `UPDATE po_followups
            SET original_expected_date = COALESCE(original_expected_date, $2::date),
                current_target_date    = COALESCE(current_target_date, $3::date),
                lead_time_days         = COALESCE(lead_time_days, $4::int),
                updated_at             = now()
          WHERE id = $1`,
        [existing.id, orig, curr, src.effective_lead_time_days],
      );
    }
    return {
      id: Number(existing.id),
      po_id: Number(existing.po_id),
      po_line_id: Number(existing.po_line_id),
      lead_time_days: existing.lead_time_days != null ? Number(existing.lead_time_days) : src.effective_lead_time_days,
      original_expected_date: orig,
      current_target_date: curr,
    };
  }

  const inserted = await txQueryOne<{ id: number }>(
    tx,
    `INSERT INTO po_followups (
       po_id, po_line_id, lead_time_days, lead_time_source, original_expected_date, current_target_date
     ) VALUES ($1, $2, $3, $4, $5::date, $6::date)
     RETURNING id`,
    [
      src.po_id,
      poLineId,
      src.effective_lead_time_days,
      src.effective_lead_time_days != null ? 'ITEM_OR_SUPPLIER_MASTER' : null,
      computed.originalExpectedDate,
      computed.currentTargetDate,
    ],
  );
  return {
    id: Number(inserted!.id),
    po_id: Number(src.po_id),
    po_line_id: poLineId,
    lead_time_days: src.effective_lead_time_days,
    original_expected_date: computed.originalExpectedDate,
    current_target_date: computed.currentTargetDate,
  };
}

export async function getFollowUpDetail(poLineId: number, userId: number | null) {
  const today = kolkataToday();
  const b = new SqlBuilder();
  const todayParam = b.push(today);
  const statusExpr = sqlStatusExpression(todayParam);
  const userParam = userId ? b.push(userId) : null;
  const lineParam = b.push(poLineId);

  const raw = await queryOne<RawFollowUpRow>(
    `SELECT ${followUpSelectCols(userParam, statusExpr)}
       ${FOLLOWUP_FROM}
      WHERE v.po_line_id = ${lineParam}`,
    b.params,
  );
  if (!raw) throw NotFoundError('Purchase order line');

  const revisions = await query<Record<string, unknown>>(
    `SELECT id, to_char(old_target_date, 'YYYY-MM-DD') AS old_target_date,
            to_char(new_target_date, 'YYYY-MM-DD') AS new_target_date,
            reason, source, changed_by, changed_by_name, changed_at
       FROM po_followup_target_revisions
      WHERE po_line_id = $1
      ORDER BY id DESC`,
    [poLineId],
  );
  const logs = await query<Record<string, unknown>>(
    `SELECT id, to_char(followup_date, 'YYYY-MM-DD') AS followup_date,
            contacted, supplier_response,
            to_char(revised_commitment_date, 'YYYY-MM-DD') AS revised_commitment_date,
            remarks,
            to_char(next_followup_date, 'YYYY-MM-DD') AS next_followup_date,
            owner_user_id, owner_name, created_at
       FROM po_followup_logs
      WHERE po_line_id = $1
      ORDER BY followup_date DESC, id DESC`,
    [poLineId],
  );

  return {
    item: hydrateFollowUpRow(raw, today),
    revisions,
    logs,
  };
}

export async function reviseTargetDate(
  poLineId: number,
  input: { newTargetDate: string; reason: string; leadTimeDays?: number },
  actor: FollowUpActor,
): Promise<FollowUpRowDto> {
  const today = kolkataToday();
  await withTransaction(async (tx) => {
    const fu = await ensureFollowUpRow(tx, poLineId, today);
    const poInfo = await txQueryOne<{ po_status: string; is_closed: boolean }>(
      tx,
      `SELECT poh.status AS po_status, pol.is_closed
         FROM purchase_order_lines pol
         JOIN purchase_order_headers poh ON poh.id = pol.po_id
        WHERE pol.id = $1`,
      [poLineId],
    );
    if (!poInfo) throw NotFoundError('Purchase order line');
    if (poInfo.po_status === 'CANCELLED') {
      throw BusinessRuleError('Cancelled purchase orders cannot revise delivery target dates.');
    }

    const oldTargetDate = fu.current_target_date;
    await tx.query(
      `INSERT INTO po_followup_target_revisions (
         followup_id, po_id, po_line_id, old_target_date, new_target_date, reason, source, changed_by, changed_by_name
       ) VALUES ($1, $2, $3, $4::date, $5::date, $6, 'ERP', $7, $8)`,
      [fu.id, fu.po_id, poLineId, oldTargetDate, input.newTargetDate, input.reason.trim(), actor.userId, actor.employeeName],
    );

    await tx.query(
      `UPDATE po_followups
          SET current_target_date = $2::date,
              lead_time_days      = COALESCE($3::int, lead_time_days),
              lead_time_source    = CASE WHEN $3::int IS NOT NULL THEN 'MANUAL' ELSE lead_time_source END,
              followup_owner_user_id = COALESCE(followup_owner_user_id, $4),
              followup_owner_name = COALESCE(NULLIF(followup_owner_name, ''), $5),
              sheet_sync_status   = 'PENDING',
              updated_at          = now()
        WHERE id = $1`,
      [fu.id, input.newTargetDate, input.leadTimeDays ?? null, actor.userId, actor.employeeName],
    );
  });

  const detail = await getFollowUpDetail(poLineId, actor.userId);
  return detail.item;
}

export async function recordFollowUp(
  poLineId: number,
  input: {
    contacted: boolean;
    followupDate: string;
    supplierResponse?: string;
    revisedCommitmentDate?: string | null;
    remarks?: string;
    nextFollowupDate?: string | null;
    ownerUserId?: number | null;
    ownerName?: string | null;
    leadTimeDays?: number | null;
  },
  actor: FollowUpActor,
): Promise<FollowUpRowDto> {
  const today = kolkataToday();
  await withTransaction(async (tx) => {
    const fu = await ensureFollowUpRow(tx, poLineId, today);
    const ownerId = input.ownerUserId ?? actor.userId;
    const ownerName = (input.ownerName ?? actor.employeeName).trim() || actor.employeeName;
    const revDate = input.revisedCommitmentDate || null;

    await tx.query(
      `INSERT INTO po_followup_logs (
         followup_id, po_id, po_line_id, followup_date, contacted, supplier_response,
         revised_commitment_date, remarks, next_followup_date, owner_user_id, owner_name, created_by
       ) VALUES ($1, $2, $3, $4::date, $5, $6, $7::date, $8, $9::date, $10, $11, $12)`,
      [
        fu.id,
        fu.po_id,
        poLineId,
        input.followupDate,
        input.contacted,
        input.supplierResponse?.trim() || null,
        revDate,
        input.remarks?.trim() || null,
        input.nextFollowupDate || null,
        ownerId,
        ownerName,
        actor.userId,
      ],
    );

    if (revDate && revDate !== fu.current_target_date) {
      await tx.query(
        `INSERT INTO po_followup_target_revisions (
           followup_id, po_id, po_line_id, old_target_date, new_target_date, reason, source, changed_by, changed_by_name
         ) VALUES ($1, $2, $3, $4::date, $5::date, $6, 'ERP', $7, $8)`,
        [
          fu.id,
          fu.po_id,
          poLineId,
          fu.current_target_date,
          revDate,
          input.supplierResponse?.trim() || input.remarks?.trim() || 'Supplier revised commitment during follow-up',
          actor.userId,
          actor.employeeName,
        ],
      );
    }

    await tx.query(
      `UPDATE po_followups
          SET last_followup_date     = $2::date,
              last_contacted         = $3,
              last_supplier_response = COALESCE(NULLIF($4, ''), last_supplier_response),
              last_remarks           = COALESCE(NULLIF($5, ''), last_remarks),
              next_followup_date     = $6::date,
              current_target_date    = COALESCE($7::date, current_target_date),
              lead_time_days         = COALESCE($8::int, lead_time_days),
              lead_time_source       = CASE WHEN $8::int IS NOT NULL THEN 'MANUAL' ELSE lead_time_source END,
              followup_owner_user_id = $9,
              followup_owner_name    = $10,
              sheet_sync_status      = 'PENDING',
              updated_at             = now()
        WHERE id = $1`,
      [
        fu.id,
        input.followupDate,
        input.contacted,
        input.supplierResponse?.trim() ?? '',
        input.remarks?.trim() ?? '',
        input.nextFollowupDate || null,
        revDate,
        input.leadTimeDays ?? null,
        ownerId,
        ownerName,
      ],
    );
  });

  const detail = await getFollowUpDetail(poLineId, actor.userId);
  return detail.item;
}

/** Returns upcoming / due / overdue alerts that have not yet been acknowledged by this user for the current target date & stage. */
export async function getAlertsForUser(userId: number, limit = 50): Promise<{
  alerts: FollowUpRowDto[];
  totalUnacknowledged: number;
  today: string;
}> {
  const today = kolkataToday();
  const { rows } = await listFollowUps({ page: 1, pageSize: 200, status: 'ALERTS', pendingOnly: 'true' }, userId, false);
  const unack = rows.filter((r) => !r.is_acknowledged);
  return {
    alerts: unack.slice(0, limit),
    totalUnacknowledged: unack.length,
    today,
  };
}

export async function acknowledgeAlert(poLineId: number, userId: number): Promise<void> {
  const today = kolkataToday();
  await withTransaction(async (tx) => {
    const fu = await ensureFollowUpRow(tx, poLineId, today);
    const detailRow = await txQueryOne<RawFollowUpRow>(
      tx,
      `SELECT ${followUpSelectCols(null, sqlStatusExpression(`'${today}'`))}
         ${FOLLOWUP_FROM} WHERE v.po_line_id = $1`,
      [poLineId],
    );
    if (!detailRow) throw NotFoundError('Purchase order line');
    const hydrated = hydrateFollowUpRow(detailRow, today);

    await tx.query(
      `INSERT INTO po_followup_alert_acks (user_id, followup_id, target_date, reminder_stage)
       VALUES ($1, $2, $3::date, $4)
       ON CONFLICT (user_id, followup_id, (COALESCE(target_date, DATE '1900-01-01')), reminder_stage) DO NOTHING`,
      [userId, fu.id, hydrated.current_target_date, hydrated.followup_status],
    );
  });
}

export async function acknowledgeAlertsBatch(userId: number, poLineIds?: number[]): Promise<number> {
  const targetList = poLineIds && poLineIds.length > 0
    ? poLineIds
    : (await getAlertsForUser(userId, 200)).alerts.map((a) => a.po_line_id);
  for (const lineId of targetList) {
    await acknowledgeAlert(lineId, userId);
  }
  return targetList.length;
}
