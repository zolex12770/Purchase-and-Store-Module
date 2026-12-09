/**
 * Single source of truth for GRN line and receipt value calculations.
 *
 * For PO-linked lines (`gl.po_line_id` present), the authoritative unit rate is the
 * corresponding PO line's net rate (`pol.final_rate = round(rate * (1 - discount_pct/100), 4)`),
 * falling back to `gl.rate` only when the PO line has no price (`0`, legacy unpriced sheet POs)
 * or on Direct GRNs (`pol IS NULL`). GST is applied proportionally to the actual received
 * quantity using `pol.gst_pct`, matching `purchase_order_lines.gst_amount` in 008_po_charges.sql:
 *   subtotal   = round(grn_qty * effective_rate, 2)
 *   gst_amount = round(grn_qty * effective_rate * gst_pct / 100, 2)
 *   total      = subtotal + gst_amount
 *
 * Therefore:
 *   - Partial GRNs show only the proportional received value (+ applicable discount & GST).
 *   - Multiple GRNs against one PO each show their own received value and sum to PO value once complete.
 *   - Mixed GST/discount lines and excess receipt quantities scale linearly with `grn_qty`.
 */
import { dec } from './money.js';

/** Authoritative net unit rate SQL expression for a GRN line `gl` with optional PO line `pol`. */
export const grnEffectiveRateSql = (gl = 'gl', pol = 'pol'): string =>
  `COALESCE(NULLIF(${pol}.final_rate, 0), ${gl}.rate)`;

/** Received taxable subtotal (after line discount, before GST) SQL expression. */
export const grnLineSubtotalSql = (gl = 'gl', pol = 'pol'): string =>
  `round(${gl}.grn_qty * ${grnEffectiveRateSql(gl, pol)}, 2)`;

/** Proportional line GST amount SQL expression matching `purchase_order_lines.gst_amount`. */
export const grnLineGstAmountSql = (gl = 'gl', pol = 'pol'): string =>
  `round(${gl}.grn_qty * ${grnEffectiveRateSql(gl, pol)} * COALESCE(${pol}.gst_pct, 0) / 100, 2)`;

/** Total GRN line value (received qty * discounted PO rate + proportional GST) SQL expression. */
export const grnLineTotalSql = (gl = 'gl', pol = 'pol'): string =>
  `(${grnLineSubtotalSql(gl, pol)} + ${grnLineGstAmountSql(gl, pol)})`;

export interface GrnLineValueBreakdown {
  effectiveRate: number;
  subtotal: number;
  gstPct: number;
  gstAmount: number;
  totalAmount: number;
}

/** In-memory equivalent of `grnLineTotalSql` using decimal arithmetic with HALF_UP rounding. */
export function computeGrnLineValue(params: {
  grnQty: string | number;
  grnRate: string | number;
  poFinalRate?: string | number | null;
  poGstPct?: string | number | null;
}): GrnLineValueBreakdown {
  const qtyD = dec(params.grnQty || 0);
  const poRateD = params.poFinalRate != null ? dec(params.poFinalRate) : dec(0);
  const effRateD = poRateD.gt(0) ? poRateD : dec(params.grnRate || 0);
  const gstPctD = dec(params.poGstPct ?? 0);

  const lineBase = qtyD.mul(effRateD);
  const subtotalD = lineBase.toDecimalPlaces(2);
  const gstAmountD = lineBase.mul(gstPctD).div(100).toDecimalPlaces(2);
  const totalAmountD = subtotalD.plus(gstAmountD);

  return {
    effectiveRate: effRateD.toDecimalPlaces(4).toNumber(),
    subtotal: subtotalD.toNumber(),
    gstPct: gstPctD.toDecimalPlaces(2).toNumber(),
    gstAmount: gstAmountD.toNumber(),
    totalAmount: totalAmountD.toNumber(),
  };
}
