/**
 * PENDING, OVERDUE and per-unit quantities, each defined once (owner directive 8-Dec-2026).
 *
 * PENDING never holds cancelled or closed work. Every pending figure adds up one of these:
 *   - indent lines   v_indent_line_balance.open_pending_qty (migration 151): a submitted or
 *                    approved indent, the line neither closed nor rejected; the indent's
 *                    total_pending_qty adds up only these;
 *   - PO lines       v_po_line_balance.open_pending_qty (migration 031): an issued, open order
 *                    (OPEN or PARTIALLY_RECEIVED), the line not closed — never a cancelled,
 *                    short-closed, completed or draft order;
 *   - receipts       a cancelled GRN, a draft GRN and a voided GRN line (migration 147) receive
 *                    nothing, so they never reduce a PO line's pending quantity;
 *   - requisitions   v_requisition_line_balance.pending_qty, 0 unless approved and not short-closed.
 *
 * OVERDUE is pending work whose target date is before today in India (zolex_ist_today(),
 * migration 151; the database session runs in Etc/GMT-5, not IST):
 *   - an indent line: v_indent_line_balance.overdue — its required-by date, else the
 *     indent's expected date (indents waiting for approval or for a purchase order);
 *   - a PO line: poLineOverdueSql — its GRN due date (v_po_line_due: the line's expected
 *     date, else the PO's, else PO date + item lead time; domain/grn-due.ts).
 *   Requisitions record no required date, so none is ever overdue.
 *
 * QUANTITIES are never added across units of measure: totalsByUom / docTotalsByUom sum
 * per unit (the line's own unit, the UOM master's id); counts and rupee values may be summed.
 */
import { query, txQuery, type Queryable } from '../db/index.js';

/** Today's business date in India, as SQL (migration 151). */
export const IST_TODAY_SQL = 'zolex_ist_today()';

/**
 * A purchase-order line (alias `v`: a v_po_line_balance row) still to be received and past
 * its GRN due date. `v.open_pending_qty > 0` is the pending rule (pendingLineSql).
 */
export function poLineOverdueSql(v: string): string {
  return `(${v}.open_pending_qty > 0 AND EXISTS (SELECT 1 FROM v_po_line_due pd WHERE pd.po_line_id = ${v}.po_line_id AND pd.due_date < ${IST_TODAY_SQL}))`;
}

/** Proportional line GST on the still-open pending quantity of a PO line (alias `v`). */
export function openPendingGstSql(v = 'v'): string {
  return `round(${v}.open_pending_amount * COALESCE(${v}.gst_pct, 0) / 100, 2)`;
}

/** Tax-inclusive pending exposure of a PO line (basic open pending value + proportional GST). */
export function openPendingTotalSql(v = 'v'): string {
  return `(${v}.open_pending_amount + ${openPendingGstSql(v)})`;
}

/** One unit's figures: the unit (the UOM master's id and code, null when a line records none) and its sums. */
export interface UomTotal {
  uomId: number | null;
  uom: string | null;
  [measure: string]: string | number | null;
}

const measureSql = (measures: Record<string, string>): string =>
  Object.entries(measures).map(([key, sql]) => `COALESCE(SUM(${sql}), 0)::text AS "${key}"`).join(', ');

/** Largest first by `measure` (the first measure when none is named), then by unit code. */
export function sortUomTotals(rows: UomTotal[], measure?: string): UomTotal[] {
  const key = measure ?? Object.keys(rows[0] ?? {}).find((k) => k !== 'uomId' && k !== 'uom');
  return [...rows].sort((a, b) => {
    const d = key ? Number(b[key] ?? 0) - Number(a[key] ?? 0) : 0;
    return d !== 0 ? d : String(a.uom ?? '').localeCompare(String(b.uom ?? ''));
  });
}

/**
 * `measures` (alias -> SQL summed per row) added up per unit of measure over `fromWhere`
 * (a `FROM … JOIN … WHERE …` clause using `params`); `uomCol` is the rows' own unit column.
 * One row per unit, largest first by the first measure.
 */
export async function totalsByUom(
  uomCol: string, measures: Record<string, string>, fromWhere: string, params: unknown[], db?: Queryable,
): Promise<UomTotal[]> {
  const sql = `SELECT x.*, (SELECT lu.code FROM lookups lu WHERE lu.id = x."uomId") AS uom
                 FROM (SELECT ${uomCol} AS "uomId", ${measureSql(measures)} ${fromWhere} GROUP BY ${uomCol}) x`;
  const rows = db ? await txQuery<UomTotal>(db, sql, params) : await query<UomTotal>(sql, params);
  return sortUomTotals(rows.map((r) => ({ ...r, uomId: r.uomId == null ? null : Number(r.uomId) })));
}

/**
 * The same per unit and per document: `docCol` names the document of each row. A map from
 * document id to its units, largest first, for the rows a list page shows.
 */
export async function docTotalsByUom(
  docCol: string, uomCol: string, measures: Record<string, string>, fromWhere: string, params: unknown[],
): Promise<Map<number, UomTotal[]>> {
  const rows = await query<UomTotal & { docId: string | number }>(
    `SELECT x.*, (SELECT lu.code FROM lookups lu WHERE lu.id = x."uomId") AS uom
       FROM (SELECT ${docCol} AS "docId", ${uomCol} AS "uomId", ${measureSql(measures)} ${fromWhere}
              GROUP BY ${docCol}, ${uomCol}) x`,
    params,
  );
  const out = new Map<number, UomTotal[]>();
  for (const r of rows) {
    const { docId, ...rest } = r;
    const id = Number(docId);
    const list = out.get(id) ?? [];
    list.push({ ...rest, uomId: rest.uomId == null ? null : Number(rest.uomId) });
    out.set(id, list);
  }
  for (const [id, list] of out) out.set(id, sortUomTotals(list));
  return out;
}

/** The sum of one measure over the units (for a figure that is one unit when a unit filter is set). */
export function sumMeasure(rows: UomTotal[], measure: string): string {
  let total = 0;
  for (const r of rows) total += Number(r[measure] ?? 0);
  return String(Math.round(total * 10_000) / 10_000);
}
