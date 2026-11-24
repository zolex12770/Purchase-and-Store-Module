/**
 * GST determination and Support Master tax settings for Purchase Orders (WP-PO).
 *
 * Rules:
 *   - tax_type: 'INTRA' (CGST + SGST) when supplier state code matches place of supply state code;
 *               'INTER' (IGST) when they differ.
 *               null when either state code cannot be determined (no GSTIN set).
 *   - Support Master setting: 'tax.default_gst_pct' (default 18%).
 */
import { txQueryOne, type Queryable } from '../db/index.js';

export interface GstTaxTypeResolution {
  taxType: 'INTRA' | 'INTER' | null;
  supplierStateCode: string | null;
  placeOfSupplyStateCode: string | null;
}

export const DEFAULT_GST_SETTING = 'tax.default_gst_pct';
export const DEFAULT_GST_RATE = 18;

/**
 * Resolves tax_type (INTRA vs INTER) and 2-digit state codes from supplier GSTIN and company GSTIN.
 */
export function resolvePoTaxType(
  supplierGst: string | null | undefined,
  companyGst: string | null | undefined,
): GstTaxTypeResolution {
  const sGst = (supplierGst ?? '').trim();
  const cGst = (companyGst ?? '').trim();
  const sMatch = /^[0-9]{2}/.exec(sGst);
  const cMatch = /^[0-9]{2}/.exec(cGst);

  if (!sMatch || !cMatch) {
    return { taxType: null, supplierStateCode: null, placeOfSupplyStateCode: null };
  }

  const supplierStateCode = sMatch[0];
  const placeOfSupplyStateCode = cMatch[0];

  return {
    taxType: supplierStateCode === placeOfSupplyStateCode ? 'INTRA' : 'INTER',
    supplierStateCode,
    placeOfSupplyStateCode,
  };
}

/**
 * Loads the Support Master default GST % (app_settings 'tax.default_gst_pct').
 * Defaults to 18 if not set or invalid.
 */
export async function getDefaultGstPct(q: Queryable): Promise<number> {
  const row = await txQueryOne<{ value: unknown }>(
    q,
    'SELECT value FROM app_settings WHERE key = $1',
    [DEFAULT_GST_SETTING],
  );
  if (!row || row.value == null) return DEFAULT_GST_RATE;

  const raw = typeof row.value === 'string' ? row.value.replace(/"/g, '') : row.value;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 && num <= 100 ? num : DEFAULT_GST_RATE;
}
