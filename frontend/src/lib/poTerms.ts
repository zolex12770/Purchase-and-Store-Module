/**
 * A purchase order's Terms & Conditions on the screen (backend modules/terms, migration 078).
 *
 * The server fills a new PO in, type by type (the supplier's own terms, else its payment terms, else
 * the defaults), keeps each PO's own copy, and re-checks every row it is sent. This file holds the
 * pure rules the PO form, the amendment dialog and the master screens share: print order and
 * grouping, what is sent, whether two sets differ, and the edits a user with po_terms.edit makes.
 */
import { newLineUid } from './lineUid';

export type PoTermSource = 'SUPPLIER' | 'DEFAULT' | 'MANUAL_PICK' | 'MANUAL_TEXT' | 'LEGACY';

/** A term of a PO as the server gives it (GET /terms/resolve, GET /purchase-orders/:id/terms). */
export interface PoTermRow {
  termsTypeId: number;
  typeCode: string;
  typeName: string;
  typeSortOrder: number;
  termId: number | null;
  termCode: string;
  termVersion: number | null;
  text: string;
  source: PoTermSource;
  isIncomplete: boolean;
  /** On a PO's terms: the master term's text now (shows when the PO's copy differs). */
  masterText?: string | null;
  masterVersion?: number | null;
}

/** A row on the form: the server row with a stable key, the master's text, and what it came with. */
export interface PoTermDraft extends PoTermRow {
  uid: string;
  /** The master term's text (now, on a PO's terms); null for a text typed on the PO. */
  masterText: string | null;
  /** The text and incomplete flag the row had when it came onto the form. */
  originText: string;
  originIncomplete: boolean;
}

/** GET /purchase-orders/:id/terms. */
export interface PoTermsView {
  status: string;
  revision: number | null;
  frozen: boolean;
  legacy: boolean;
  legacyPaymentTerms: string;
  lastAmendment: { revision: number; reason: string; at: string; byName: string | null } | null;
  rows: PoTermRow[];
}

/** GET /purchase-orders/:id/terms/revisions (newest first). */
export interface PoTermsRevision {
  revision: number;
  kind: 'ISSUED' | 'AMENDMENT' | 'LEGACY';
  reason: string;
  createdAt: string;
  createdByName: string | null;
  rows: PoTermRow[];
}

/** One active master term, as GET /terms/options lists it under its type. */
export interface TermOption {
  id: number;
  code: string;
  text: string;
  isDefault: boolean;
  isIncomplete: boolean;
  needsReview: boolean;
  reviewNote: string;
  version: number;
}

/** An active terms type with its active terms (GET /terms/options), in print order. */
export interface TermsTypeOption {
  id: number;
  code: string;
  name: string;
  sortOrder: number;
  allowMultiple: boolean;
  isRequired: boolean;
  terms: TermOption[];
}

/** The seeded type whose rows make up the PO's payment terms (backend PAYMENT_TYPE_CODE). */
export const PAYMENT_TYPE_CODE = 'PAYMENT';

/** Form rows from server rows. A row filled in from the master carries the master's text. */
export function toDrafts(rows: readonly PoTermRow[]): PoTermDraft[] {
  return rows.map((r) => ({
    ...r,
    // Never time-based: rows made in one loop must not share a key (owner P0, 2026-12-01).
    uid: newLineUid('T'),
    masterText: r.masterText !== undefined ? r.masterText : (r.termId != null ? r.text : null),
    originText: r.text,
    originIncomplete: r.isIncomplete,
  }));
}

/** Print order: type by type (its order, then its name); within a type the order given. */
export function inPrintOrder<T extends Pick<PoTermRow, 'typeSortOrder' | 'typeName'>>(rows: readonly T[]): T[] {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.typeSortOrder - b.r.typeSortOrder || a.r.typeName.localeCompare(b.r.typeName) || a.i - b.i)
    .map((x) => x.r);
}

export interface TermsGroup<T> { termsTypeId: number; typeName: string; rows: T[] }

/** The rows grouped by type, in print order, as the PO prints them. */
export function groupTermsByType<T extends Pick<PoTermRow, 'termsTypeId' | 'typeName' | 'typeSortOrder'>>(rows: readonly T[]): TermsGroup<T>[] {
  const groups: TermsGroup<T>[] = [];
  for (const r of inPrintOrder(rows)) {
    const last = groups[groups.length - 1];
    if (last && last.termsTypeId === r.termsTypeId) last.rows.push(r);
    else groups.push({ termsTypeId: r.termsTypeId, typeName: r.typeName, rows: [r] });
  }
  return groups;
}

/** What a save or an amendment sends: the rows in order, as the server checks them. */
export function termsPayload(rows: readonly PoTermRow[]): { termId: number | null; termsTypeId: number; text: string }[] {
  return inPrintOrder(rows).map((r) => ({ termId: r.termId, termsTypeId: r.termsTypeId, text: r.text.trim() }));
}

const keyOf = (r: Pick<PoTermRow, 'termsTypeId' | 'termId' | 'text'>) => `${r.termsTypeId}|${r.termId ?? ''}|${r.text.trim()}`;

/** Same terms in the same order (what the PO would print does not change). */
export function sameTerms(a: readonly PoTermRow[], b: readonly PoTermRow[]): boolean {
  const x = inPrintOrder(a);
  const y = inPrintOrder(b);
  return x.length === y.length && x.every((r, i) => keyOf(r) === keyOf(y[i]!));
}

/** The PO's payment terms: its Payment Terms rows (the server stores the same in payment_terms). */
export function paymentTermsSummary(rows: readonly PoTermRow[]): string {
  return inPrintOrder(rows).filter((r) => r.typeCode === PAYMENT_TYPE_CODE).map((r) => r.text.trim()).join('; ');
}

/**
 * The row's text was changed on the PO: now, or when the PO was saved (MANUAL_TEXT). Its master's
 * own text again is not a change; a master text changed since the PO kept its copy is not either.
 */
export function isEdited(r: PoTermDraft): boolean {
  if (r.termId == null) return false;
  if (r.masterText != null && r.text.trim() === r.masterText.trim()) return false;
  return r.source === 'MANUAL_TEXT' || r.text.trim() !== r.originText.trim();
}

/** The PO keeps a master term's text that the master has since changed (information only). */
export const masterChangedSince = (r: PoTermDraft): boolean =>
  r.termId != null && r.masterText != null && r.source !== 'MANUAL_TEXT' && r.text.trim() === r.originText.trim()
  && r.masterText.trim() !== r.text.trim();

/** Rows whose text was cut off in the owner's source list (a warning, not a block). */
export const incompleteTerms = <T extends PoTermRow>(rows: readonly T[]): T[] => rows.filter((r) => r.isIncomplete);

/** Where a row came from, in words, for its badge. */
export function sourceLabel(r: PoTermDraft): string {
  if (isEdited(r)) return 'Edited';
  switch (r.source) {
    case 'SUPPLIER': return 'Supplier';
    case 'DEFAULT': return 'Default';
    case 'MANUAL_PICK': return 'Added';
    case 'LEGACY': return 'Before T&C master';
    default: return r.termId == null ? 'Typed' : 'Edited';
  }
}

/** Moves a row up (-1) or down (+1) among the rows of its own type. */
export function moveTerm(rows: readonly PoTermDraft[], uid: string, dir: -1 | 1): PoTermDraft[] {
  const ordered = inPrintOrder(rows);
  const i = ordered.findIndex((r) => r.uid === uid);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ordered.length || ordered[j]!.termsTypeId !== ordered[i]!.termsTypeId) return ordered;
  const out = [...ordered];
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}

/**
 * The row's text as typed. An edited text is the user's own (no longer the cut-off source text);
 * back to the text it came with, it is that row again.
 */
export function editTermText(rows: readonly PoTermDraft[], uid: string, text: string): PoTermDraft[] {
  return rows.map((r) => (r.uid === uid ? { ...r, text, isIncomplete: text.trim() === r.originText.trim() ? r.originIncomplete : false } : r));
}

export const removeTerm = (rows: readonly PoTermDraft[], uid: string): PoTermDraft[] => rows.filter((r) => r.uid !== uid);

/**
 * Adds a master term. A term already on the PO is not added twice ('duplicate'); a type that
 * takes one term has its row replaced ('replaced').
 */
export function addMasterTerm(
  rows: readonly PoTermDraft[], type: TermsTypeOption, term: TermOption,
): { rows: PoTermDraft[]; outcome: 'added' | 'replaced' | 'duplicate' } {
  if (rows.some((r) => r.termId === term.id)) return { rows: [...rows], outcome: 'duplicate' };
  const row: PoTermDraft = {
    uid: newLineUid('T'), termsTypeId: type.id, typeCode: type.code, typeName: type.name, typeSortOrder: type.sortOrder,
    termId: term.id, termCode: term.code, termVersion: term.version, text: term.text, source: 'MANUAL_PICK',
    isIncomplete: term.isIncomplete, masterText: term.text, originText: term.text, originIncomplete: term.isIncomplete,
  };
  const replaces = !type.allowMultiple && rows.some((r) => r.termsTypeId === type.id);
  const kept = replaces ? rows.filter((r) => r.termsTypeId !== type.id) : rows;
  return { rows: inPrintOrder([...kept, row]), outcome: replaces ? 'replaced' : 'added' };
}

/** Adds a text typed on the PO under a type (no master term). */
export function addTypedTerm(rows: readonly PoTermDraft[], type: TermsTypeOption, text: string): PoTermDraft[] {
  const row: PoTermDraft = {
    uid: newLineUid('T'), termsTypeId: type.id, typeCode: type.code, typeName: type.name, typeSortOrder: type.sortOrder,
    termId: null, termCode: '', termVersion: null, text: text.trim(), source: 'MANUAL_TEXT', isIncomplete: false, masterText: null,
    originText: text.trim(), originIncomplete: false,
  };
  const kept = !type.allowMultiple ? rows.filter((r) => r.termsTypeId !== type.id) : rows;
  return inPrintOrder([...kept, row]);
}

/* ── One multi-select per Terms Type (owner 2026-12-03) ─────────────────────────────────────── */

/**
 * The terms of a type that match a search: every word typed, in any order and any case, is found
 * in the term's code or its text. A blank search lists them all, in the master's order.
 */
export function filterTermOptions(terms: readonly TermOption[], query: string): TermOption[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...terms];
  return terms.filter((t) => {
    const hay = `${t.code} ${t.text}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * Ticks or unticks a master term in its type's list. Ticked, it goes after the terms of its type
 * already on the PO (the order they are chosen in is the order they print, until moved); unticked,
 * its row leaves the PO. A type that takes one term has its row replaced.
 */
export function toggleMasterTerm(
  rows: readonly PoTermDraft[], type: TermsTypeOption, term: TermOption,
): { rows: PoTermDraft[]; outcome: 'added' | 'replaced' | 'removed' } {
  if (rows.some((r) => r.termId === term.id)) return { rows: rows.filter((r) => r.termId !== term.id), outcome: 'removed' };
  const r = addMasterTerm(rows, type, term);
  return { rows: r.rows, outcome: r.outcome === 'replaced' ? 'replaced' : 'added' };
}

/** A Terms Type on the form: its list to pick from (null when it is no longer active) and its rows on the PO. */
export interface TermsBlock {
  termsTypeId: number;
  typeName: string;
  typeSortOrder: number;
  type: TermsTypeOption | null;
  rows: PoTermDraft[];
}

/**
 * One block per Terms Type, in print order: every active type of the master (each with its own
 * multi-select, even when none of its terms is on the PO yet), and any other type the PO's own
 * rows still carry (a type switched off since). Within a block the rows keep their order.
 */
export function termsBlocks(rows: readonly PoTermDraft[], options: readonly TermsTypeOption[] | undefined): TermsBlock[] {
  const blocks = new Map<number, TermsBlock>();
  for (const t of options ?? []) blocks.set(t.id, { termsTypeId: t.id, typeName: t.name, typeSortOrder: t.sortOrder, type: t, rows: [] });
  for (const r of inPrintOrder(rows)) {
    const b = blocks.get(r.termsTypeId);
    if (b) b.rows.push(r);
    else blocks.set(r.termsTypeId, { termsTypeId: r.termsTypeId, typeName: r.typeName, typeSortOrder: r.typeSortOrder, type: null, rows: [r] });
  }
  return inPrintOrder([...blocks.values()]);
}

/** The closed multi-select's words: how many of the type's terms are on the PO, and which. */
export function pickedSummary(rows: readonly PoTermRow[]): string {
  if (rows.length === 0) return '';
  return `${rows.length} selected: ${rows.map((r) => r.termCode || 'own text').join(', ')}`;
}

/** A row the PO keeps whose master term is no longer in its type's active list (switched off, or moved). */
export const notInMasterNow = (r: PoTermRow, type: TermsTypeOption | null): boolean =>
  r.termId != null && type !== null && !type.terms.some((t) => t.id === r.termId);

/**
 * What a change of supplier does to the terms on the form: nothing was changed by hand (or the
 * rows are still what was filled in) -> they are replaced with the new supplier's; otherwise the
 * user is asked first, so hand-made changes are never lost silently.
 */
export function onSupplierChange(touched: boolean, current: readonly PoTermRow[], filledIn: readonly PoTermRow[] | null): 'replace' | 'confirm' {
  if (!touched || (filledIn !== null && sameTerms(current, filledIn))) return 'replace';
  return 'confirm';
}
