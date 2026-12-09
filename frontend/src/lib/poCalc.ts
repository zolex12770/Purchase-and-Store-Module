/**
 * Purchase Order charge calculations — mirrors, field for field,
 * `backend/src/db/migrations/008_po_charges.sql`'s v_po_header_balance
 * formula (the backend is authoritative; this is the live-preview copy a
 * form needs before anything is saved — same relationship `amountOf()` /
 * `finalRateOf()` already have with the `purchase_order_lines` generated
 * columns).
 *
 * Sequence: line amount -> line GST -> subtotal -> PO-level charges
 * (Discount/Freight/Packing/Insurance, each % of subtotal or a fixed ₹) ->
 * grand total. GST is per line (not one PO-wide %) because different items
 * legitimately carry different GST rates.
 */
export type ChargeMode = 'PERCENTAGE' | 'AMOUNT';

export interface Charge {
  mode: ChargeMode;
  value: string;
}

export const emptyCharge = (): Charge => ({ mode: 'PERCENTAGE', value: '' });

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** The charge's ₹ amount, regardless of which mode the user is currently editing. */
export function chargeAmount(charge: Charge, base: number): number {
  const v = Number(charge.value || 0);
  if (!Number.isFinite(v)) return 0;
  return charge.mode === 'PERCENTAGE' ? round2((base * v) / 100) : round2(v);
}

/** The charge's equivalent %, for the READ-ONLY side of the two-way display. */
export function chargePercentOf(charge: Charge, base: number): number {
  const v = Number(charge.value || 0);
  if (!Number.isFinite(v)) return 0;
  if (charge.mode === 'PERCENTAGE') return v;
  if (base <= 0) return 0;
  return round2((v / base) * 100);
}

export function lineGstAmount(amount: number, gstPct: number): number {
  const g = Number(gstPct || 0);
  if (!Number.isFinite(g)) return 0;
  return round2((amount * g) / 100);
}

export interface PoTotalsLine {
  amount: number;
  gstPct: number;
}

export interface PoTotalsInput {
  lines: PoTotalsLine[];
  discount: Charge;
  freight: Charge;
  packing: Charge;
  insurance: Charge;
  freightGstPct?: number;
  packingGstPct?: number;
  insuranceGstPct?: number;
}

export interface PoTotals {
  subtotal: number;
  totalGst: number;
  discountAmount: number;
  freightAmount: number;
  packingAmount: number;
  insuranceAmount: number;
  freightGstAmount: number;
  packingGstAmount: number;
  insuranceGstAmount: number;
  chargesGstAmount: number;
  taxableAmount: number;
  totalTaxAmount: number;
  grandTotal: number;
}

export function computePoTotals(input: PoTotalsInput): PoTotals {
  const subtotal = round2(input.lines.reduce((acc, l) => acc + l.amount, 0));
  const lineGst = round2(input.lines.reduce((acc, l) => acc + lineGstAmount(l.amount, l.gstPct), 0));
  const discountAmount = chargeAmount(input.discount, subtotal);
  const freightAmount = chargeAmount(input.freight, subtotal);
  const packingAmount = chargeAmount(input.packing, subtotal);
  const insuranceAmount = chargeAmount(input.insurance, subtotal);

  const freightGstAmount = round2((freightAmount * Number(input.freightGstPct ?? 18)) / 100);
  const packingGstAmount = round2((packingAmount * Number(input.packingGstPct ?? 18)) / 100);
  const insuranceGstAmount = round2((insuranceAmount * Number(input.insuranceGstPct ?? 18)) / 100);
  const chargesGstAmount = round2(freightGstAmount + packingGstAmount + insuranceGstAmount);

  const taxableAmount = round2(subtotal + freightAmount + packingAmount + insuranceAmount);
  const totalTaxAmount = round2(lineGst + chargesGstAmount);
  const grandTotal = round2(
    subtotal + lineGst - discountAmount + freightAmount + packingAmount + insuranceAmount + chargesGstAmount,
  );
  return {
    subtotal,
    totalGst: totalTaxAmount,
    discountAmount,
    freightAmount,
    packingAmount,
    insuranceAmount,
    freightGstAmount,
    packingGstAmount,
    insuranceGstAmount,
    chargesGstAmount,
    taxableAmount,
    totalTaxAmount,
    grandTotal,
  };
}

/* ── A line's GST before it is saved (owner P0 2026-12-01) ──────────────────── */

/** GST % the server falls back to (backend domain/gst.ts DEFAULT_GST_RATE). */
const DEFAULT_GST_RATE = 18;

/** Settings' tax.default_gst_pct as the server reads it (domain/gst.ts getDefaultGstPct). */
export function defaultGstPctOf(raw: unknown): number {
  if (raw == null) return DEFAULT_GST_RATE;
  const num = Number(typeof raw === 'string' ? raw.replace(/"/g, '') : raw);
  return Number.isFinite(num) && num >= 0 && num <= 100 ? num : DEFAULT_GST_RATE;
}

export type LineGstSource = 'ITEM_MASTER' | 'SUPPORT_MASTER' | 'MANUAL';

/**
 * The GST a PO line starts with once its item is known, exactly as the server resolves a GST that
 * is not given: the item's own GST when above 0, else the default. Every line used to start at
 * '0' and show a total without GST, while the server saved it at 18 %; and a 0 % the buyer
 * really meant was saved at 18 % too. Now the form shows, and sends, the GST it will save.
 */
export function lineGstFor(itemGstRate: unknown, defaultGstPct: number): { gstPct: string; gstSource: Exclude<LineGstSource, 'MANUAL'> } {
  const rate = Number(itemGstRate);
  return itemGstRate != null && itemGstRate !== '' && Number.isFinite(rate) && rate > 0
    ? { gstPct: String(rate), gstSource: 'ITEM_MASTER' }
    : { gstPct: String(defaultGstPct), gstSource: 'SUPPORT_MASTER' };
}
