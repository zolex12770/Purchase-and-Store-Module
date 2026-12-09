/**
 * p11 (owner, 2026-12-04): the indent(s) a GRN line's purchase-order line was raised from, for every
 * item-wise GRN table, register and export - one source of truth so the screens and the files agree.
 *
 * One row per GRN line: the PO line's own sources (po_indent_sources), several indents joined ", ";
 * an indent of another financial year than the PO carries " (FY 2025-26)" (numbers restart every
 * 1 April, migration 120); a Direct GRN line or a PO line without an indent has none (all NULL).
 *
 * Use: `LEFT JOIN LATERAL ${grnLineIndentSourcesSql('gl', 'p.financial_year')} src ON TRUE`, then
 * src.indent_nos, src.indent_dates, src.indent_types, src.indent_qty. Numbers and dates are listed in the
 * same order (indent date, then number), so the n-th date is the n-th indent's; the qty counts each
 * indent line once.
 */
export const grnLineIndentSourcesSql = (gl: string, poFy: string): string => `(
  SELECT string_agg(x.no, ', ' ORDER BY x.d, x.no) AS indent_nos,
         string_agg(to_char(x.d, 'DD-Mon-YYYY'), ', ' ORDER BY x.d, x.no) AS indent_dates,
         string_agg(DISTINCT x.t, ', ') AS indent_types,
         (SELECT SUM(pil.indent_qty) FROM purchase_indent_lines pil
           WHERE pil.id IN (SELECT pis.indent_line_id FROM po_indent_sources pis WHERE pis.po_line_id = ${gl}.po_line_id)) AS indent_qty
    FROM (SELECT sih.indent_no || CASE WHEN sih.financial_year IS DISTINCT FROM ${poFy}
                                       THEN ' (FY ' || sih.financial_year || ')' ELSE '' END AS no,
                 sih.indent_date AS d, itl.name AS t
            FROM purchase_indent_headers sih
            LEFT JOIN lookups itl ON itl.id = sih.indent_type_id
           WHERE sih.id IN (SELECT pis.indent_id FROM po_indent_sources pis WHERE pis.po_line_id = ${gl}.po_line_id)) x
)`;
