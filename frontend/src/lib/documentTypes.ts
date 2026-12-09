/**
 * Document numbering series by Indent Type (owner directive 2-Dec-2026, "Final Critical Fixes").
 * The same mapping as the server (backend/src/domain/numbering.ts tryCategoryTokenFromText):
 *
 * CG — Capital Material / Capital Goods      SS — Stores & Spares (also General, General Item,
 * TM — Trading Material                           Electrical Material, Maintenance Spares)
 * CM — Chemical Material                     PM — Packing Material / Packaging Item
 * RM — Raw Material                          OM — Other Material
 * SM — Semi Finished Material                TD — Tools & Dies
 *
 * Indent ZI/<T>/NNNN, PO Z/<T>/NNNNN, GRN ZG/<T>/NNNN. A PO inherits its indents' series (the indent
 * NUMBER's), a GRN its purchase orders'. A legacy type (Consumable, Non Consumable, New Requirement)
 * names no series: it is never guessed.
 */

export type CategoryToken = 'CG' | 'CM' | 'OM' | 'PM' | 'RM' | 'SM' | 'SS' | 'TM' | 'TD';

export const CATEGORY_TOKENS: readonly CategoryToken[] = ['CG', 'SS', 'TM', 'CM', 'PM', 'RM', 'OM', 'SM', 'TD'];

const isCategoryToken = (s: string): s is CategoryToken => (CATEGORY_TOKENS as readonly string[]).includes(s);

/** Whole words, the most specific first (Semi Finished; Tools & Dies before Spares; DIES never DIESEL). */
const SERIES_WORDS: ReadonlyArray<readonly [RegExp, CategoryToken]> = [
  [/\bSEMI ?FINISHED\b/, 'SM'],
  [/\b(?:TOOLS?|DIES?)\b/, 'TD'],
  [/\bTRAD(?:ING|E|ED)\b/, 'TM'],
  [/\bCAPITAL\b/, 'CG'],
  [/\bCHEM(?:ICALS?)?\b/, 'CM'],
  [/\bPACK(?:ING|AGING)\b/, 'PM'],
  [/\bRAW\b/, 'RM'],
  [/\b(?:STORES?|SPARES?|MAINT(?:ENANCE)?|GENERAL|ELECTRICALS?)\b/, 'SS'],
  [/\bOTHERS?\b/, 'OM'],
];

/** The series of a document number (ZI/RM/0156, Z/RM/00318, ZG/RM/0417 -> RM); null for ZI/AI/... and others. */
export function seriesOfDocumentNo(docNo: string | null | undefined): CategoryToken | null {
  const m = /^\s*Z[IG]?\/([A-Za-z]{2})\//.exec(docNo ?? '');
  if (!m) return null;
  const token = m[1]!.toUpperCase();
  return isCategoryToken(token) ? token : null;
}

/** The series a type name, a code or a document number names; null when none. */
export function tryCategoryTokenFromText(text: string | null | undefined): CategoryToken | null {
  if (!text) return null;
  const s = text.trim().toUpperCase();
  if (!s) return null;
  const segment = /\/(CG|CM|OM|PM|RM|SM|SS|TM|TD)\//.exec(s);
  if (segment) return segment[1] as CategoryToken;
  const words = s.replace(/[^A-Z0-9]+/g, ' ').trim();
  if (isCategoryToken(words)) return words;
  for (const [pattern, token] of SERIES_WORDS) if (pattern.test(words)) return token;
  return null;
}

/** As tryCategoryTokenFromText, SS when the text names no series (the server's fallback). */
export function categoryTokenFromText(text: string | null | undefined): CategoryToken {
  return tryCategoryTokenFromText(text) ?? 'SS';
}

/** The first option whose label names the series `token`, or null. */
export function matchLookupByToken(
  token: CategoryToken,
  options: Array<{ value: number; label: string }>,
): number | null {
  for (const opt of options) {
    if (tryCategoryTokenFromText(opt.label) === token) {
      return opt.value;
    }
  }
  return null;
}
