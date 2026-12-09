/**
 * Purchase Order from indents, and Direct PO: the supplier rule, the step and the
 * words the PO screens share (track W1, the owner's requirements A-D, 2026-10-18).
 *
 * The owner's rule B: one purchase order is for one supplier, and suppliers are never
 * mixed without a word. An indent may name a supplier (the indent form calls it the
 * suggested supplier). So:
 *
 *   · lines of indents that name DIFFERENT suppliers never go on one PO. Once a line of
 *     an indent naming a supplier is ticked, the PO is held to that supplier and the
 *     indents naming another one are greyed out with the reason (heldSupplier,
 *     otherSupplierReason); Select All skips them and says so. The server refuses the
 *     mix too (purchase-order routes, assertOneNamedSupplier);
 *   · an indent that names NO supplier joins any PO, as it always has, and the screen
 *     says so (most indents name none);
 *   · the PO's own supplier may still differ from the one the indents name: that name
 *     is a suggestion today, so it stays allowed and is shown plainly before saving
 *     (supplierCheck).
 *
 * Which lines are eligible and how much of each may be ordered is decided by the
 * server (v_indent_line_balance) and checked again there under a lock on save.
 */

import { seriesOfDocumentNo, tryCategoryTokenFromText, type CategoryToken } from './documentTypes';

/** The part of an eligible indent line (GET /indents/eligible-lines) these rules read. */
export interface SupplierNamedLine {
  indent_id: number;
  indent_no: string;
  suggested_supplier_id: number | null;
  suggested_supplier_name: string | null;
}

export interface NamedSupplier {
  supplierId: number;
  supplierName: string;
  /** How many of the lines name it. */
  lineCount: number;
  /** Their indents, in the order met. */
  indentNos: string[];
}

export interface SupplierSplit {
  /** The suppliers the lines' indents name, in the order first met. */
  named: NamedSupplier[];
  /** Lines whose indent names no supplier. */
  unnamedLines: number;
  unnamedIndentNos: string[];
}

/** Splits lines by the supplier their indent names. */
export function splitBySupplier<T extends SupplierNamedLine>(rows: Iterable<T>): SupplierSplit {
  const named = new Map<number, NamedSupplier>();
  const unnamed = new Set<string>();
  let unnamedLines = 0;
  for (const r of rows) {
    if (r.suggested_supplier_id == null) {
      unnamedLines += 1;
      unnamed.add(r.indent_no);
      continue;
    }
    const id = Number(r.suggested_supplier_id);
    const entry = named.get(id) ?? { supplierId: id, supplierName: r.suggested_supplier_name ?? `Supplier ${id}`, lineCount: 0, indentNos: [] };
    entry.lineCount += 1;
    if (!entry.indentNos.includes(r.indent_no)) entry.indentNos.push(r.indent_no);
    named.set(id, entry);
  }
  return { named: [...named.values()], unnamedLines, unnamedIndentNos: [...unnamed] };
}

/**
 * The supplier a PO from indents is held to: the one named by the first ticked line
 * whose indent names one, or null while none does (nothing ticked, or only indents
 * naming no supplier).
 */
export function heldSupplier<T extends SupplierNamedLine>(picked: ReadonlyMap<number, T>): { id: number; name: string } | null {
  for (const r of picked.values()) {
    if (r.suggested_supplier_id != null) {
      return { id: Number(r.suggested_supplier_id), name: r.suggested_supplier_name ?? `Supplier ${r.suggested_supplier_id}` };
    }
  }
  return null;
}

/** The start of every "another supplier" reason, so a screen can tell it from others. */
export const OTHER_SUPPLIER = 'Another supplier';

/**
 * Why a line cannot join the ticked ones: its indent names another supplier than the
 * one the PO is held to ("Another supplier: <name>"). Null when it can: its indent
 * names no supplier, the same one, or nothing is held yet. A line already ticked is
 * never blocked, so it can always be unticked. Fits selectAll's `whyNot`.
 */
export function otherSupplierReason<T extends SupplierNamedLine>(row: T, picked: ReadonlyMap<number, T>, idOf: (row: T) => number): string | null {
  if (picked.has(idOf(row)) || row.suggested_supplier_id == null) return null;
  const held = heldSupplier(picked);
  if (!held || held.id === Number(row.suggested_supplier_id)) return null;
  return `${OTHER_SUPPLIER}: ${row.suggested_supplier_name ?? `Supplier ${row.suggested_supplier_id}`}`;
}

/**
 * "Keep only <supplier> items": the ticked lines of that supplier's indents and of the
 * indents naming no supplier. The others stay waiting for their own PO.
 */
export function keepOnlySupplier<T extends SupplierNamedLine>(picked: ReadonlyMap<number, T>, supplierId: number): Map<number, T> {
  return new Map([...picked].filter(([, r]) => r.suggested_supplier_id == null || Number(r.suggested_supplier_id) === supplierId));
}

export type NoteTone = 'info' | 'warning' | 'danger' | 'success';

/**
 * What the PO screen says about its supplier against the suppliers the indents name,
 * before anything is saved. Null when there is nothing to say (a Direct PO, nothing
 * ticked).
 */
export function supplierCheck(split: SupplierSplit, po: { id: number | null; name?: string | null }): { tone: NoteTone; text: string } | null {
  const { named, unnamedLines } = split;
  const noneText = unnamedLines === 0 ? ''
    : named.length === 0
      ? (po.id == null
        ? 'These indents do not name a supplier. Choose the supplier for this purchase order.'
        : `These indents do not name a supplier, so the items are ordered from the supplier you chose${po.name ? `: ${po.name}` : ''}.`)
      : unnamedLines === 1
        ? '1 item comes from an indent that names no supplier: it will be ordered from the supplier of this purchase order.'
        : `${unnamedLines} items come from indents that name no supplier: they will be ordered from the supplier of this purchase order.`;
  if (named.length > 1) {
    return {
      tone: 'danger',
      text: `These items are for ${named.length} different suppliers (${named.map((s) => s.supplierName).join(', ')}). `
        + 'One purchase order can have only one supplier. Keep one supplier\'s items, and make a separate purchase order for the others.',
    };
  }
  const only = named[0];
  if (!only) return noneText ? { tone: 'info', text: noneText } : null;
  const indents = only.indentNos.length === 1 ? `The indent names ${only.supplierName}` : `The indents name ${only.supplierName}`;
  if (po.id == null) return { tone: 'info', text: `${indents} as the supplier. ${noneText}`.trim() };
  if (po.id === only.supplierId) return { tone: 'success', text: `${indents}: this purchase order is for the same supplier. ${noneText}`.trim() };
  return {
    tone: 'warning',
    text: `${indents}, but this purchase order is for ${po.name ?? 'another supplier'}. That is allowed. Check that it is right before you save. ${noneText}`.trim(),
  };
}

/* ── One Indent Type series per purchase order (owner, 2026-12-01 evening; directive 2-Dec-2026) ──
 * A PO's type IS the Indent Type of the indents it is raised from, and it is numbered in their
 * series (Z/<T>/): the indent NUMBER's series (ZI/RM/0156 -> RM), else the indent's Indent Type's.
 * Indents of different series never share a PO: once a line of an indent with a series is ticked,
 * lines of indents of another series are greyed out with the reason, and Select All skips them.
 * Two indents of ONE series with different (legacy) types may share a PO. An indent of no series
 * (a ZI/AI/ number with a legacy type) joins any PO. The server refuses the mix too
 * (PO_MIXED_INDENT_TYPES, backend/src/domain/numbering.ts indentLineSeries). */

/** The part of an eligible indent line (GET /indents/eligible-lines) the series rule reads. */
export interface TypedIndentLine {
  indent_no: string;
  indent_type_id?: number | null;
  indent_type_name: string | null;
  /** The item's Item Master column-L Indent Type (name, code): the last fallback, as on the server. */
  item_indent_type_name?: string | null;
  item_indent_type_code?: string | null;
}

export interface IndentTypeGroup {
  series: CategoryToken;
  /** "RM series (Raw Material Purchase Indent / Consumable)". */
  indentTypeName: string;
  lineCount: number;
  indentNos: string[];
}

/** The numbering series of an indent line: its indent number's, else its Indent Type's, else its item's
 * Item Master column-L type's (numbering.indentLineSeries on the server); null for none. */
export function seriesOfIndentLine(r: TypedIndentLine): CategoryToken | null {
  return seriesOfDocumentNo(r.indent_no) ?? tryCategoryTokenFromText(r.indent_type_name)
    ?? tryCategoryTokenFromText(r.item_indent_type_name) ?? tryCategoryTokenFromText(r.item_indent_type_code);
}

const seriesLabel = (series: CategoryToken, typeNames: readonly string[]) =>
  `${series} series${typeNames.length > 0 ? ` (${typeNames.join(' / ')})` : ''}`;

/** Splits lines by their indent's series, in the order first met (lines of indents of no series apart). */
export function splitByIndentType<T extends TypedIndentLine>(rows: Iterable<T>): { types: IndentTypeGroup[]; untypedLines: number } {
  const groups = new Map<CategoryToken, IndentTypeGroup & { typeNames: string[] }>();
  let untypedLines = 0;
  for (const r of rows) {
    const series = seriesOfIndentLine(r);
    if (series === null) { untypedLines += 1; continue; }
    const entry = groups.get(series) ?? { series, indentTypeName: '', typeNames: [], lineCount: 0, indentNos: [] };
    entry.lineCount += 1;
    if (!entry.indentNos.includes(r.indent_no)) entry.indentNos.push(r.indent_no);
    if (r.indent_type_name && !entry.typeNames.includes(r.indent_type_name)) entry.typeNames.push(r.indent_type_name);
    groups.set(series, entry);
  }
  return {
    types: [...groups.values()].map(({ typeNames, ...g }) => ({ ...g, indentTypeName: seriesLabel(g.series, typeNames) })),
    untypedLines,
  };
}

/** The series a PO from indents is held to: the first ticked line's that has one, or null. */
export function heldIndentType<T extends TypedIndentLine>(picked: ReadonlyMap<number, T>): { series: CategoryToken; name: string } | null {
  for (const r of picked.values()) {
    const series = seriesOfIndentLine(r);
    if (series !== null) return { series, name: seriesLabel(series, r.indent_type_name ? [r.indent_type_name] : []) };
  }
  return null;
}

/** The start of every "another Indent Type" reason. */
export const OTHER_INDENT_TYPE = 'Another Indent Type series';

/**
 * Why a line cannot join the ticked ones: its indent is of another series than the one the PO is
 * held to ("Another Indent Type series: TM series (Trading Material Purchase Indent)"). Null when it
 * can. A ticked line is never blocked.
 */
export function otherIndentTypeReason<T extends TypedIndentLine>(row: T, picked: ReadonlyMap<number, T>, idOf: (row: T) => number): string | null {
  if (picked.has(idOf(row))) return null;
  const series = seriesOfIndentLine(row);
  if (series === null) return null;
  const held = heldIndentType(picked);
  if (!held || held.series === series) return null;
  return `${OTHER_INDENT_TYPE}: ${seriesLabel(series, row.indent_type_name ? [row.indent_type_name] : [])}`;
}

/** "Keep only <series> items": the ticked lines of that series and of indents of no series. */
export function keepOnlyIndentType<T extends TypedIndentLine>(picked: ReadonlyMap<number, T>, series: CategoryToken): Map<number, T> {
  return new Map([...picked].filter(([, r]) => { const s = seriesOfIndentLine(r); return s === null || s === series; }));
}

/**
 * What Create Purchase Order hands the saved PO's screen (router state) so its next-step
 * message can say that other suppliers' items are still waiting for their own PO.
 */
export interface SavedPoState {
  justSaved: 'issued' | 'draft';
  otherSupplierWaiting?: { items: number; suppliers: string[] };
}

/** How the screens name where an order came from: "Direct PO" (no indent) or "From Indent". */
export function sourceModeLabel(mode: string | null | undefined): string {
  return (mode ?? '').toUpperCase() === 'INDENT' ? 'From Indent' : 'Direct PO';
}

/**
 * Which of the owner's four steps (1. Select Items -> 2. Check Quantity -> 3. Confirm ->
 * 4. Print/View) the Create Purchase Order screen is on, 0-based. Step 4 is the PO's
 * own screen after saving. From Indent: ticking items is step 1, the PO details with
 * quantities and rates step 2. A Direct PO picks its items on the same form, so it is
 * on step 1 until a line has an item and step 2 after.
 */
export function poFormStep(s: { mode: 'indent' | 'direct'; selecting: boolean; reviewing: boolean; hasItems: boolean }): number {
  if (s.reviewing) return 2;
  if (s.mode === 'indent') return s.selecting ? 0 : 1;
  return s.hasItems ? 1 : 0;
}

/** What stays waiting on the indents once this PO orders `poQty` of the `waiting` quantity. Never below 0. */
export function waitingAfter(waiting: number | string, poQty: number | string): number {
  const left = Math.round((Number(waiting || 0) - Number(poQty || 0)) * 10_000) / 10_000;
  return left > 0 ? left : 0;
}
