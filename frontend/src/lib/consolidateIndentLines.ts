/**
 * Item-wise Indent -> PO consolidation.
 *
 * When several APPROVED indents are checked for one purchase order, the same
 * item can appear on more than one of them (e.g. Pen requested on IND-001,
 * IND-002 and IND-004). The PO must carry that item as ONE line with a
 * summed quantity — never one PO line per source indent — while still
 * keeping every contributing indent traceable via `sources`.
 *
 * The item ID is the consolidation key, not the description text: two
 * different items that happen to read the same in free text must never
 * merge, and the same item ID always merges regardless of wording.
 */
import { compareQty, minusQty, plainQty, sumQty, takeInOrder } from './quantity';

export interface EligibleIndentLine {
  indent_line_id: number;
  indent_id: number;
  indent_no: string;
  line_no: number;
  item_id: number;
  item_code: string;
  item_description: string;
  item_specification: string;
  /** Originally requested quantity on this one indent line. */
  indent_qty: string;
  /** Still-available-to-order quantity on this one indent line (already nets out prior POs). */
  pending_qty: string;
  estimated_rate: string | null;
  uom_id: number | null;
  line_remarks?: string | null;
  remarks?: string | null;
}

export interface ConsolidatedSource {
  indentLineId: number;
  indentId: number;
  indentNo: string;
  indentLineNo: number;
  consumedQty: string;
}

export interface ConsolidatedLine {
  itemId: number;
  itemCode: string;
  itemDescription: string;
  itemSpecification: string;
  remarks?: string;
  /** Sum of `indent_qty` across every contributing indent line. */
  indentQty: string;
  /** Sum of `pending_qty` across every contributing indent line — the default PO quantity. */
  poQty: string;
  uomId: number | null;
  estimatedRate: string | null;
  sources: ConsolidatedSource[];
}

/** Exact, in ten-thousandths (lib/quantity.ts): 10.7 + 1.7 is 12.4, not 12.399999999999999 (lines F7). */
const addQty = (a: string, b: string): string => plainQty(sumQty([a, b]));

/**
 * Ordering a PART of a consolidated line's available quantity (e.g. 4 of a
 * possible 6) still has to say exactly which indents that 4 came from — the
 * backend rejects any line whose sources don't sum to precisely its PO Qty
 * (every ordered unit must be traceable). Consumes each source in order up
 * to the new quantity, dropping any left at zero. Always call this against
 * the ORIGINAL full source breakdown, never against an already-trimmed one,
 * so repeated edits never compound a rounding/ordering error. The split is
 * exact (owner P0 2026-12-01, lines F7): in floating point 12.4 from 10.7 + 5.35
 * left 1.700000000000001 for the second indent and the server refused the PO.
 */
export function reallocateSources(fullSources: ConsolidatedSource[], newQty: number | string): ConsolidatedSource[] {
  const takes = takeInOrder(fullSources.map((s) => s.consumedQty), newQty);
  return fullSources.flatMap((s, i) => (compareQty(takes[i], 0) > 0 ? [{ ...s, consumedQty: plainQty(takes[i]) }] : []));
}

/**
 * reallocateSources, and a quantity above what the indents have pending (owner rule 3-Dec-2026:
 * accepted with a confirmed reason): every source takes its full pending quantity and the excess
 * goes on the LAST source, so the sources still add up exactly to the PO quantity, as the server
 * requires, and the excess is drawn from one named indent line. The quantity is never cut.
 */
export function allocateSources(fullSources: ConsolidatedSource[], newQty: number | string): ConsolidatedSource[] {
  const total = sumQty(fullSources.map((s) => s.consumedQty));
  if (fullSources.length === 0 || compareQty(newQty, total) <= 0) return reallocateSources(fullSources, newQty);
  const extra = minusQty(newQty, total);
  return fullSources.map((s, i) => (i === fullSources.length - 1
    ? { ...s, consumedQty: plainQty(sumQty([s.consumedQty, extra])) }
    : { ...s, consumedQty: plainQty(s.consumedQty) }));
}

/** A saved PO line's source as GET /purchase-orders/:id returns it (v_po_line_sources). */
export interface SavedSource {
  indent_line_id: number | string;
  indent_qty: number | string | null;
}

/**
 * The indent quantity behind a saved PO line: the indent quantity of each indent line it
 * draws from, each counted once, as consolidateEligibleLines adds it up when the PO is
 * made. Null for a line no indent is behind. The edit form showed '—' for every line,
 * though the PO carries its sources (2026-10-17 E2E run, S2-D4). Summed in
 * ten-thousandths, as stored, so 0.1 + 0.2 stays 0.3.
 */
export function indentQtyOfSources(sources: readonly SavedSource[]): string | null {
  if (sources.length === 0) return null;
  const byLine = new Map<string, number | string | null>();
  for (const s of sources) byLine.set(String(s.indent_line_id), s.indent_qty);
  return plainQty(sumQty(byLine.values()));
}

export function consolidateEligibleLines(rows: EligibleIndentLine[]): ConsolidatedLine[] {
  const byItem = new Map<number, ConsolidatedLine>();
  for (const e of rows) {
    const source: ConsolidatedSource = {
      indentLineId: e.indent_line_id, indentId: e.indent_id, indentNo: e.indent_no,
      indentLineNo: e.line_no, consumedQty: e.pending_qty,
    };
    const line = byItem.get(e.item_id);
    const itemRemarks = (e.line_remarks || e.remarks || '').trim();
    if (line) {
      line.indentQty = addQty(line.indentQty, e.indent_qty);
      line.poQty = addQty(line.poQty, e.pending_qty);
      line.sources.push(source);
      if (itemRemarks && !line.remarks?.includes(itemRemarks)) {
        line.remarks = line.remarks ? `${line.remarks}; ${itemRemarks}` : itemRemarks;
      }
    } else {
      byItem.set(e.item_id, {
        itemId: e.item_id,
        itemCode: e.item_code,
        itemDescription: e.item_description,
        itemSpecification: e.item_specification,
        remarks: itemRemarks,
        indentQty: e.indent_qty,
        poQty: e.pending_qty,
        uomId: e.uom_id,
        estimatedRate: e.estimated_rate,
        sources: [source],
      });
    }
  }
  return [...byItem.values()];
}
