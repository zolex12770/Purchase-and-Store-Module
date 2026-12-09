/**
 * Machine-wise / department-wise purchase cost (owner directive 5-Dec-2026, point 9), from the machine stored on
 * indent and PO lines (migration 148).
 *
 * Basis (no double counting):
 *   - ordered value = purchase_order_lines.amount (quantity x final rate, before GST and header charges) of POs that
 *     are issued (not DRAFT, not CANCELLED);
 *   - received value = v_po_line_balance.received_amount (received quantity x final rate);
 *   - a PO line made from indent lines is split by po_indent_sources.consumed_qty: each source's share goes to the
 *     machine of ITS indent line; what the sources do not cover goes to the PO line's own machine. The shares of a
 *     line add up to exactly 1, so each rupee is counted once;
 *   - purpose columns (Breakdown, PM, ...) come from the URS of the line the value is allocated to; one URS may tick
 *     several purposes, so the purpose columns may overlap each other, never the total.
 */
import type { Queryable } from '../../db/driver.js';
import { txQuery } from '../../db/index.js';

export interface CostFilter {
  from?: string | null;
  to?: string | null;
  departmentId?: number | null;
  machineId?: number | null;
  groupBy: 'machine' | 'department';
}

export interface CostRow {
  key: string;
  machineId: number | null;
  machineNo: string | null;
  departmentId: number | null;
  departmentName: string | null;
  poLines: number;
  orderedValue: string;
  receivedValue: string;
  byPurpose: { breakdown: string; pm: string; stock: string; improvement: string; redTag: string; project: string };
}

export async function machineCost(q: Queryable, f: CostFilter): Promise<{ rows: CostRow[]; totals: { orderedValue: string; receivedValue: string } }> {
  const byMachine = f.groupBy === 'machine';
  const rows = await txQuery<{
    machine_id: string | null; machine_no: string | null; department_id: string | null; department_name: string | null;
    po_lines: string; ordered: string; received: string;
    p_breakdown: string; p_pm: string; p_stock: string; p_improvement: string; p_red_tag: string; p_project: string;
  }>(
    q,
    `WITH pol AS (
       SELECT pl.id, pl.po_qty, pl.amount, COALESCE(b.received_amount, 0) AS received_amount,
              pl.machine_id, pl.machine_no, pl.machine_department_id,
              COALESCE((SELECT sum(s.consumed_qty) FROM po_indent_sources s WHERE s.po_line_id = pl.id), 0) AS sourced_qty
         FROM purchase_order_lines pl
         JOIN purchase_order_headers ph ON ph.id = pl.po_id
         LEFT JOIN v_po_line_balance b ON b.po_line_id = pl.id
        WHERE ph.status NOT IN ('DRAFT', 'CANCELLED')
          AND ($1::date IS NULL OR ph.po_date >= $1::date) AND ($2::date IS NULL OR ph.po_date <= $2::date)
     ),
     alloc AS (
       SELECT pol.id AS po_line_id, il.machine_id, il.machine_no,
              COALESCE(il.machine_department_id, il.department_id, ih.department_id) AS department_id,
              s.consumed_qty / NULLIF(GREATEST(pol.po_qty, pol.sourced_qty), 0) AS share,
              pol.amount, pol.received_amount, u.id AS urs_id
         FROM pol
         JOIN po_indent_sources s ON s.po_line_id = pol.id
         JOIN purchase_indent_lines il ON il.id = s.indent_line_id
         JOIN purchase_indent_headers ih ON ih.id = il.indent_id
         LEFT JOIN urs_forms u ON u.indent_line_id = il.id
       UNION ALL
       SELECT pol.id, pol.machine_id, pol.machine_no, pol.machine_department_id,
              GREATEST(pol.po_qty - pol.sourced_qty, 0) / NULLIF(GREATEST(pol.po_qty, pol.sourced_qty), 0),
              pol.amount, pol.received_amount, u.id
         FROM pol LEFT JOIN urs_forms u ON u.po_line_id = pol.id
        WHERE pol.po_qty > pol.sourced_qty
     ),
     valued AS (
       SELECT a.*, a.amount * a.share AS ordered, a.received_amount * a.share AS received
         FROM alloc a
        WHERE a.share > 0
          AND ($3::bigint IS NULL OR a.department_id = $3::bigint)
          AND ($4::bigint IS NULL OR a.machine_id = $4::bigint)
     )
     SELECT ${byMachine ? 'v.machine_id, max(v.machine_no) AS machine_no,' : 'NULL::bigint AS machine_id, NULL::text AS machine_no,'}
            ${byMachine ? 'CASE WHEN v.machine_id IS NULL THEN NULL ELSE max(v.department_id) END' : 'v.department_id'} AS department_id,
            ${byMachine ? 'CASE WHEN v.machine_id IS NULL THEN NULL ELSE max(d.name) END' : 'max(d.name)'} AS department_name,
            count(DISTINCT v.po_line_id) AS po_lines,
            round(sum(v.ordered), 2)::text AS ordered,
            round(sum(v.received), 2)::text AS received,
            round(COALESCE(sum(v.ordered) FILTER (WHERE u.priority_breakdown), 0), 2)::text AS p_breakdown,
            round(COALESCE(sum(v.ordered) FILTER (WHERE u.priority_pm), 0), 2)::text AS p_pm,
            round(COALESCE(sum(v.ordered) FILTER (WHERE u.priority_stock), 0), 2)::text AS p_stock,
            round(COALESCE(sum(v.ordered) FILTER (WHERE u.priority_improvement), 0), 2)::text AS p_improvement,
            round(COALESCE(sum(v.ordered) FILTER (WHERE u.priority_red_tag), 0), 2)::text AS p_red_tag,
            round(COALESCE(sum(v.ordered) FILTER (WHERE u.priority_project), 0), 2)::text AS p_project
       FROM valued v
       LEFT JOIN urs_forms u ON u.id = v.urs_id
       LEFT JOIN lookups d ON d.id = v.department_id
      GROUP BY ${byMachine ? 'v.machine_id' : 'v.department_id'}
      ORDER BY sum(v.ordered) DESC NULLS LAST`,
    [f.from ?? null, f.to ?? null, f.departmentId ?? null, f.machineId ?? null],
  );
  let ordered = 0;
  let received = 0;
  const out = rows.map((r) => {
    ordered += Number(r.ordered);
    received += Number(r.received);
    return {
      key: byMachine ? `M${r.machine_id ?? '-'}` : `D${r.department_id ?? '-'}`,
      machineId: r.machine_id == null ? null : Number(r.machine_id),
      machineNo: r.machine_no,
      departmentId: r.department_id == null ? null : Number(r.department_id),
      departmentName: r.department_name,
      poLines: Number(r.po_lines),
      orderedValue: r.ordered,
      receivedValue: r.received,
      byPurpose: {
        breakdown: r.p_breakdown, pm: r.p_pm, stock: r.p_stock, improvement: r.p_improvement, redTag: r.p_red_tag, project: r.p_project,
      },
    };
  });
  return { rows: out, totals: { orderedValue: ordered.toFixed(2), receivedValue: received.toFixed(2) } };
}
