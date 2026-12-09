/**
 * A GRN line's quality check, from the Item Master (p3-items, owner requirement 4, 2026-11-30).
 *
 * A line's "QC Required" starts as its item's Item Master setting, items.qc_required (the
 * Item Master sync fills it from the sheet's "QC Required" column M: Yes -> required, No ->
 * not required, a blank or unreadable cell keeps what the item has). The SERVER applies the
 * rule on every save that writes lines: POST /grn, PUT /grn/:id of a draft (its lines are
 * written again, so the item's CURRENT setting is read again) and a line added to a posted
 * GRN. The form's checkbox is only what the user asks for:
 *
 *   nothing sent                        -> the item's setting;
 *   ticked                              -> inspected (anyone may ask for more inspection);
 *   unticked, the item needs no QC      -> not inspected;
 *   unticked, the item needs QC         -> a WAIVER: refused unless the user may release QC
 *     (qc.approve, "Pass, Fail, or Hold GRN inspection release") and gives a reason. The
 *     waiver is kept on the line (grn_lines.qc_override_reason / qc_override_by, migration
 *     068) and audited. A draft re-saved by someone without that right keeps a waiver an
 *     authorised user gave earlier (same item, same PO line, still unticked), so an
 *     authorised manual change is never lost by an ordinary edit.
 *
 * A POSTED line's requirement is fixed (grn/routes.ts updatePostedGrn): its material is
 * already held for inspection or already in stock, and changing the flag afterwards would
 * describe a receipt that did not happen.
 */

/** The existing right to release a GRN inspection is the right to receive without one. */
export const QC_WAIVER_PERMISSION = 'qc.approve';

export type LineQcSource = 'ITEM_MASTER' | 'ADDED_BY_USER' | 'WAIVED' | 'WAIVER_KEPT';

export interface LineQcDecision {
  qcRequired: boolean;
  source: LineQcSource;
  /** Set for a waiver (an item that needs QC received without it). */
  waiverReason: string | null;
  /** Who gave the waiver: the saving user, or for WAIVER_KEPT the user who gave it first. */
  waivedBy: number | null;
}

export interface LineQcRefusal {
  refused: true;
  code: 'QC_WAIVER_NOT_PERMITTED' | 'QC_WAIVER_REASON_REQUIRED';
  message: string;
}

export interface PriorWaiver { reason: string; by: number | null }

export const isRefusal = (d: LineQcDecision | LineQcRefusal): d is LineQcRefusal => 'refused' in d;

/** Where a draft line's earlier waiver is looked up: the same PO line (or none) and the same item. */
export const waiverKey = (poLineId: number | null | undefined, itemId: number | null | undefined): string =>
  `${poLineId == null ? '-' : Number(poLineId)}|${itemId == null ? '-' : Number(itemId)}`;

export function decideLineQc(args: {
  itemCode: string;
  /** items.qc_required now. */
  itemQcRequired: boolean;
  /** The line's checkbox as sent; undefined when the client sent none. */
  requested: boolean | undefined;
  reason?: string | null;
  canWaive: boolean;
  userId: number;
  /** The waiver this line carried in the draft being re-saved, if any. */
  prior?: PriorWaiver | null;
}): LineQcDecision | LineQcRefusal {
  const { itemCode, itemQcRequired, requested, canWaive, userId, prior } = args;
  const reason = (args.reason ?? '').trim();
  if (requested === undefined) {
    return { qcRequired: itemQcRequired, source: 'ITEM_MASTER', waiverReason: null, waivedBy: null };
  }
  if (requested) {
    return { qcRequired: true, source: itemQcRequired ? 'ITEM_MASTER' : 'ADDED_BY_USER', waiverReason: null, waivedBy: null };
  }
  if (!itemQcRequired) return { qcRequired: false, source: 'ITEM_MASTER', waiverReason: null, waivedBy: null };

  // Unticked although the Item Master asks for inspection.
  if (!canWaive) {
    if (prior && prior.reason.trim() && (!reason || reason === prior.reason.trim())) {
      return { qcRequired: false, source: 'WAIVER_KEPT', waiverReason: prior.reason.trim(), waivedBy: prior.by };
    }
    return {
      refused: true,
      code: 'QC_WAIVER_NOT_PERMITTED',
      message: `${itemCode} needs quality inspection (Item Master: QC Required). Only a user who may release `
        + 'QC inspections can receive it without inspection — keep QC Required ticked.',
    };
  }
  if (!reason) {
    if (prior && prior.reason.trim()) {
      return { qcRequired: false, source: 'WAIVER_KEPT', waiverReason: prior.reason.trim(), waivedBy: prior.by };
    }
    return { qcRequired: false, source: 'WAIVED', waiverReason: '', waivedBy: userId };
  }
  return { qcRequired: false, source: 'WAIVED', waiverReason: reason.slice(0, 300), waivedBy: userId };
}
