/**
 * Receive Material (GRN) against purchase orders: which PO lines may be ticked, Select
 * All over the listed POs and what it left out, the selection count, and which of the
 * owner's four steps the user is on (1. Select Items → 2. Check Quantity → 3. Confirm
 * → 4. Print/View).
 *
 * Built on the shared selection helpers (lib/pickSelection.ts), which every picker uses.
 * Only WHICH lines are ticked is decided here: what may be received, and how much, is
 * the server's (GET /grn/po-items, v_po_line_balance), checked again on save and on post.
 */
import {
  selectAll, selectionText, skippedText, lockedSupplier, type RowGroup, type SelectAllResult,
} from './pickSelection';

/** The fields of a GET /grn/po-items row the pick rules read. */
export interface GrnPickRow {
  po_line_id: number;
  po_id: number;
  supplier_id: number;
  supplier_name: string;
  is_receivable: boolean;
}

/** Why a line cannot be ticked, in the words the list shows beside it. */
export const GRN_BLOCK = {
  ALREADY_ON_GRN: 'Already on this GRN',
  NOTHING_PENDING: 'Nothing pending to receive',
  OTHER_SUPPLIER: 'Different supplier',
} as const;

export interface GrnPickContext {
  /** PO lines already on the GRN being edited (none while creating). */
  onGrnAlready: ReadonlySet<number>;
  /** The supplier of the lines already on the GRN being edited, or null. */
  grnSupplierId: number | null;
}

/** The one supplier a GRN is for: what is ticked, else the supplier of its existing lines. */
export function grnSupplierOf<T extends GrnPickRow>(picked: ReadonlyMap<number, T>, ctx: GrnPickContext): number | null {
  return lockedSupplier(picked, (r) => r.supplier_id) ?? ctx.grnSupplierId;
}

/** Why `row` cannot be ticked with `picked` already ticked, or null when it can. */
export function grnBlockReason<T extends GrnPickRow>(row: T, picked: ReadonlyMap<number, T>, ctx: GrnPickContext): string | null {
  if (ctx.onGrnAlready.has(row.po_line_id)) return GRN_BLOCK.ALREADY_ON_GRN;
  if (!row.is_receivable) return GRN_BLOCK.NOTHING_PENDING;
  const supplier = grnSupplierOf(picked, ctx);
  if (supplier != null && row.supplier_id !== supplier) return GRN_BLOCK.OTHER_SUPPLIER;
  return null;
}

/**
 * Select All over the listed POs: every line that may be received is ticked. One GRN is
 * for one supplier, so the supplier of what is already ticked (or of the GRN being
 * edited) decides; with nothing ticked, the first listed line's supplier does, and the
 * other suppliers' lines are left out with the reason.
 */
export function selectAllPoLines<T extends GrnPickRow>(
  picked: ReadonlyMap<number, T>, groups: readonly RowGroup<T>[], ctx: GrnPickContext,
): SelectAllResult<T> {
  return selectAll(picked, groups, (r) => r.po_line_id, (row, soFar) => grnBlockReason(row, soFar, ctx));
}

/**
 * What a Select All did, for the line under the list: what it left out and why, then
 * what to do about it. Null when it ticked every listed line.
 */
export function selectAllNote<T extends GrnPickRow>(
  result: SelectAllResult<T>, supplierName: string,
): { tone: 'info' | 'warning'; text: string } | null {
  if (result.skipped.length === 0) {
    return result.added === 0 ? { tone: 'info', text: 'Every item in the list is already selected.' } : null;
  }
  const reasons = new Set(result.skipped.map((s) => s.reason));
  const next: string[] = [];
  if (reasons.has(GRN_BLOCK.OTHER_SUPPLIER)) {
    next.push(`One GRN is for one supplier${supplierName ? ` (${supplierName})` : ''}: receive the other supplier’s items on a separate GRN. `
      + 'To list one supplier only, use More filters and choose the supplier.');
  }
  if (reasons.has(GRN_BLOCK.NOTHING_PENDING)) next.push('Items with nothing pending have been received in full already.');
  if (reasons.has(GRN_BLOCK.ALREADY_ON_GRN)) next.push('Items already on this GRN are not added twice.');
  return { tone: 'warning', text: `${skippedText(result.skipped)} ${next.join(' ')}`.trim() };
}

/** The selection count in the owner's words: "2 POs selected, 5 items selected". */
export function grnSelectionText<T extends GrnPickRow>(picked: ReadonlyMap<number, T>): string {
  return selectionText(picked, (r) => r.po_id, 'PO');
}

/**
 * The step (0-based) of the owner's four the form is on. Against a PO: ticking items is
 * step 1, entering the quantities step 2. A Direct GRN picks its items on the same page
 * as their quantities: step 1 until an item is added. The check before saving is step 3,
 * whichever the mode; step 4 is the GRN screen the save opens.
 */
export function grnFormStep(args: { mode: 'PO' | 'DIRECT'; selecting: boolean; reviewing: boolean; lineCount: number }): number {
  if (args.reviewing) return 2;
  if (args.mode === 'PO') return args.selecting ? 0 : 1;
  return args.lineCount === 0 ? 0 : 1;
}

/**
 * The step the GRN screen shows when the GRN form has just saved it: a posted GRN is
 * done (4. Print/View); a draft still waits to be confirmed by posting (3. Confirm).
 */
export function grnSavedStep(status: string): number {
  return status === 'DRAFT' ? 2 : 3;
}
