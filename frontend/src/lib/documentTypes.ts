/**
 * Automatic Document Type Propagation & Category Token Resolution.
 *
 * Supports the 8 core material groups across Indent, PO and GRN:
 * CG — Capital Goods
 * CM — Chemical Material
 * OM — Other Materials
 * PM — Packing Material
 * RM — Raw Material
 * SM — Semi Finished Material
 * SS — Store & Spares
 * TM — Trading Material
 */

export type CategoryToken = 'CG' | 'CM' | 'OM' | 'PM' | 'RM' | 'SM' | 'SS' | 'TM';

export function categoryTokenFromText(text: string | null | undefined): CategoryToken {
  if (!text) return 'SS';
  const s = text.toUpperCase();
  if (s.includes('CAPITAL') || s.includes('/CG/')) return 'CG';
  if (s.includes('CHEM') || s.includes('/CM/')) return 'CM';
  if (s.includes('PACK') || s.includes('/PM/')) return 'PM';
  if (s.includes('RAW') || s.includes('/RM/')) return 'RM';
  if (s.includes('SEMI') || s.includes('/SM/')) return 'SM';
  if (s.includes('STORE') || s.includes('SPARE') || s.includes('/SS/')) return 'SS';
  if (s.includes('TRAD') || s.includes('/TM/')) return 'TM';
  if (s.includes('OTHER') || s.includes('/OM/')) return 'OM';
  return 'SS';
}

export function matchLookupByToken(
  token: CategoryToken,
  options: Array<{ value: number; label: string }>,
): number | null {
  for (const opt of options) {
    if (categoryTokenFromText(opt.label) === token) {
      return opt.value;
    }
  }
  return null;
}
