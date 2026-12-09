/**
 * SQL fragments shared by several registers.
 */
import { OPEN_QC_STATUSES } from '../../domain/qc.js';

/** Today's date in India. The database session's own time zone is not India's. */
export const IST_TODAY = "((now() AT TIME ZONE 'Asia/Kolkata')::date)";

export const OPEN_QC_LIST = OPEN_QC_STATUSES.map((s) => `'${s}'`).join(', ');

/** NULL for a blank text. */
export const blank = (expr: string): string => `NULLIF(btrim(${expr}), '')`;

/**
 * The Inventory register's rules (inventory/routes.ts), restated here so these registers show
 * the same figures as Inventory > Stock: the store's open requisitions hold stock
 * (REQUISITION_ALLOCATION_JOIN there), the rate is the Item Master's standard rate or else the
 * store's own rate from the inventory sheet the stock comes from (SHEET_RATE_JOIN), and the
 * stock status is CRITICAL / BELOW_REORDER / EXCESS / NORMAL on the available quantity
 * (STOCK_STATUS_SQL). Checked on the 29-Nov production copy against /inventory/stock: the same
 * 3,191 items and statuses; the value total differs only by rounding each row to the paisa.
 */
const ALLOCATION_JOIN = `LEFT JOIN (
        SELECT rl.item_id, SUM(GREATEST(0, rl.requested_qty - COALESCE(v.issued_qty, 0))) AS allocated_qty
          FROM requisition_lines rl
          JOIN requisition_headers rh ON rh.id = rl.requisition_id
          JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
         WHERE rh.status IN ('APPROVED', 'PARTIALLY_ISSUED')
         GROUP BY rl.item_id
      ) req ON req.item_id = i.id`;

const SHEET_RATE_JOIN = `LEFT JOIN LATERAL (
        SELECT ii.unit_price AS sheet_rate
          FROM inventory_items ii
         WHERE ii.item_id = i.id AND ii.deleted_at IS NULL AND COALESCE(ii.unit_price, 0) > 0
         ORDER BY (ii.category = i.inventory_category) DESC, ii.id
         LIMIT 1
      ) sr ON TRUE`;

const AVAILABLE = 'GREATEST(0, i.live_stock_qty - COALESCE(req.allocated_qty, 0))';

const STOCK_STATUS = `CASE
         WHEN ${AVAILABLE} < COALESCE(i.min_stock, 0) OR (COALESCE(i.min_stock, 0) > 0 AND ${AVAILABLE} = 0) THEN 'CRITICAL'
         WHEN ${AVAILABLE} <= COALESCE(i.reorder_level, 0) AND COALESCE(i.reorder_level, 0) > 0 THEN 'BELOW_REORDER'
         WHEN i.max_stock IS NOT NULL AND i.max_stock > 0 AND ${AVAILABLE} > i.max_stock THEN 'EXCESS'
         ELSE 'NORMAL'
       END`;

/**
 * One row per active item of the Item Master with its stock figures: the relation the stock
 * registers group or filter. Rate NULL = the item has no rate at all (value shown as -).
 */
export const STOCK_ROWS = `
  SELECT i.id, i.item_code, i.item_description, i.inventory_category AS category,
         i.department_id, i.cost_centre_id, mg.name AS main_group, u.code AS uom,
         i.live_stock_qty,
         COALESCE(req.allocated_qty, 0)::numeric(18,4) AS allocated_qty,
         ${AVAILABLE}::numeric(18,4) AS available_qty,
         NULLIF(i.min_stock, 0) AS min_stock, NULLIF(i.reorder_level, 0) AS reorder_level, NULLIF(i.max_stock, 0) AS max_stock,
         COALESCE(NULLIF(i.standard_rate, 0), sr.sheet_rate) AS valuation_rate,
         CASE WHEN COALESCE(i.standard_rate, 0) > 0 THEN 'Item Master standard rate'
              WHEN sr.sheet_rate IS NOT NULL THEN 'Inventory sheet rate'
              ELSE 'No rate recorded' END AS rate_basis,
         round(i.live_stock_qty * COALESCE(NULLIF(i.standard_rate, 0), sr.sheet_rate), 2) AS stock_value,
         ${STOCK_STATUS} AS stock_status
    FROM items i
    LEFT JOIN lookups u ON u.id = i.uom_id
    LEFT JOIN lookups mg ON mg.id = i.main_group_id
    ${ALLOCATION_JOIN}
    ${SHEET_RATE_JOIN}
   WHERE i.deleted_at IS NULL AND i.is_active = TRUE`;

/** Job work module labels (v_jw_annexure_register.module). */
export const JW_TYPE = (moduleExpr: string): string => `CASE ${moduleExpr}
           WHEN 'conversion' THEN 'Conversion & moulding'
           WHEN 'fms' THEN 'Outsourced process (FMS)'
           ELSE 'Returnable gate pass' END`;

/**
 * Every job work outward line of the three registers (Conversion, FMS, Returnable gate pass)
 * with the Job Work module's own balances (v_jw_annexure_register, migration 059: sent,
 * received, outstanding, closed rule, elapsed days), plus the process and the expected return
 * date from the outward rows. Owned by the Job Work module; read here, never changed.
 */
export const JW_LINES = `
  SELECT x.module || '-' || x.record_id AS id, x.module, x.record_id,
         ${JW_TYPE('x.module')} AS jw_type,
         x.doc_no, x.ref, x.dispatch_date,
         COALESCE(${blank('x.job_worker')}, 'Not recorded') AS job_worker,
         x.job_worker_gstin,
         CASE x.module
           WHEN 'conversion' THEN COALESCE(${blank('co.process_category')}, ${blank('co.category')})
           WHEN 'fms' THEN ${blank('fo.process_name')}
           ELSE 'Returnable gate pass' END AS process,
         x.item_code, x.item_name, COALESCE(${blank('x.uom')}, '') AS uom,
         x.qty_sent, x.qty_received, x.outstanding, x.receipt_date,
         CASE x.module WHEN 'fms' THEN fo.expected_return_date WHEN 'rgp' THEN go.expected_return_date END AS expected_return_date,
         x.elapsed_days, x.status, x.is_closed, x.source,
         x.verified, x.verified_by_name, x.verified_at, x.verification_remarks
    FROM v_jw_annexure_register x
    LEFT JOIN jw_conversion_outward co ON x.module = 'conversion' AND co.id = x.record_id
    LEFT JOIN jw_fms_outward fo ON x.module = 'fms' AND fo.id = x.record_id
    LEFT JOIN jw_gate_pass_outward go ON x.module = 'rgp' AND go.id = x.record_id`;

/** The Job Work module's "open with a balance" rule (job-work/service.ts OPEN_WITH_BALANCE). */
export const JW_OPEN = '(NOT u.is_closed AND u.outstanding > 0)';

export const JW_TYPE_FILTER = {
  param: 'type' as const,
  label: 'Type',
  options: [
    { value: 'conversion', label: 'Conversion & moulding', where: "r.module = 'conversion'" },
    { value: 'fms', label: 'Outsourced process (FMS)', where: "r.module = 'fms'" },
    { value: 'rgp', label: 'Returnable gate pass', where: "r.module = 'rgp'" },
  ],
};
