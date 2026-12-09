/**
 * Excess quantities (owner rule 3-Dec-2026): a PO quantity above what its indent lines still
 * have pending, and a GRN quantity above what its PO line still has outstanding, are ACCEPTED,
 * but only after a clear warning and an explicit confirmation with a reason. The entered
 * quantity is never reduced or changed.
 *
 *   · the form shows an amber warning on every line as soon as its quantity exceeds the
 *     reference (poExcessLines / grnExcessLines);
 *   · on save, a dialog lists the excess lines and asks for a reason (EXCESS_REASON_MIN
 *     characters at least); the request is then sent again with excessConfirmed/excessReason
 *     (withExcess);
 *   · the server is the authority: its 409 EXCESS_CONFIRMATION_REQUIRED (excessLinesFromError)
 *     opens the same dialog with the lines it found.
 *
 * Backend: domain/quantities.ts (settleExcess), settings po.allow_over_order and
 * grn.allow_over_receipt (migration 121). With a setting OFF the server refuses the excess
 * outright (422), as before 3-Dec.
 */
import { ApiError } from './api';
import { compareQty, minusQty, plainQty, sumQty } from './quantity';

export const EXCESS_RULE = 'EXCESS_CONFIRMATION_REQUIRED';
/** The shortest reason the server accepts. */
export const EXCESS_REASON_MIN = 3;
export const EXCESS_REASON_MAX = 500;

/** One line that exceeds its reference, as the server's 409 details carry it. */
export interface ExcessLine {
  /** The line number as the form numbers it (1-based). */
  line: number;
  itemCode: string;
  /** The reference document: the indent (PO form) or the purchase order (GRN form). */
  docNo: string;
  financialYear: string | null;
  /** Approved indent quantity (PO) or PO quantity (GRN). */
  referenceQty: string;
  /** Already ordered on other POs (PO) or already received on other GRNs (GRN). */
  alreadyQty: string;
  /** What this document asks for. */
  requestedQty: string;
  /** requested - what was still pending / outstanding. */
  excessQty: string;
}

export interface ExcessConfirmation {
  excessConfirmed: true;
  excessReason: string;
}

/** The excess of `qty` over `reference`, as plain text, or null when there is none. */
export function excessOf(qty: string | number | null | undefined, reference: string | number | null | undefined): string | null {
  if (reference == null || reference === '') return null;
  return compareQty(qty, reference) > 0 ? plainQty(minusQty(qty, reference)) : null;
}

/** The PO form's line, as far as the excess check reads it. */
export interface PoExcessInput {
  itemCode: string;
  poQty: string;
  /** What the line's indent lines still have pending (null: a direct line, no reference). */
  pendingQty: string | null;
  /** The indents behind the line, for the warning. */
  indentNos: readonly string[];
  /** The indent lines' approved quantity, when known. */
  approvedQty?: string | null;
}

/** PO lines whose quantity exceeds what their indents still have pending. Line numbers count the lines given, from 1. */
export function poExcessLines(lines: readonly PoExcessInput[]): ExcessLine[] {
  const out: ExcessLine[] = [];
  lines.forEach((l, i) => {
    const excess = excessOf(l.poQty, l.pendingQty);
    if (excess == null) return;
    const reference = l.approvedQty ?? l.pendingQty!;
    out.push({
      line: i + 1, itemCode: l.itemCode, docNo: [...new Set(l.indentNos)].join(', '), financialYear: null,
      referenceQty: plainQty(reference), alreadyQty: plainQty(minusQty(reference, l.pendingQty)),
      requestedQty: plainQty(l.poQty), excessQty: excess,
    });
  });
  return out;
}

/** The GRN form's line, as far as the excess check reads it. */
export interface GrnExcessInput {
  poLineId: number | null;
  itemCode: string;
  poNo: string | null;
  financialYear?: string | null;
  grnQty: string;
  /** Ordered on the PO line. */
  orderQty: string | null;
  /** What the PO line still has outstanding for this GRN (its own saved quantity included on an edit). */
  pendingGrnQty: string | null;
}

/**
 * GRN lines over what their PO line has outstanding. Several lines of one PO line (two lots)
 * count together, as the server counts them: 6 + 6 of 10 outstanding is 2 in excess, reported
 * once, on the first of those lines.
 */
export function grnExcessLines(lines: readonly GrnExcessInput[]): ExcessLine[] {
  const byPoLine = new Map<number, { first: number; l: GrnExcessInput; qtys: string[] }>();
  lines.forEach((l, i) => {
    if (l.poLineId == null || l.pendingGrnQty == null) return;
    const g = byPoLine.get(l.poLineId);
    if (g) g.qtys.push(l.grnQty);
    else byPoLine.set(l.poLineId, { first: i + 1, l, qtys: [l.grnQty] });
  });
  const out: ExcessLine[] = [];
  for (const { first, l, qtys } of byPoLine.values()) {
    const total = sumQty(qtys);
    const excess = excessOf(total, l.pendingGrnQty);
    if (excess == null) continue;
    const ordered = l.orderQty ?? l.pendingGrnQty!;
    const already = compareQty(ordered, l.pendingGrnQty) > 0 ? minusQty(ordered, l.pendingGrnQty) : '0';
    out.push({
      line: first, itemCode: l.itemCode, docNo: l.poNo ?? '', financialYear: l.financialYear ?? null,
      referenceQty: plainQty(ordered), alreadyQty: plainQty(already), requestedQty: plainQty(total), excessQty: excess,
    });
  }
  return out.sort((a, b) => a.line - b.line);
}

/** The excess lines of the server's 409 EXCESS_CONFIRMATION_REQUIRED, or null for any other answer. */
export function excessLinesFromError(err: unknown): ExcessLine[] | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const d = err.details as { rule?: unknown; lines?: unknown } | undefined;
  if (d?.rule !== EXCESS_RULE || !Array.isArray(d.lines)) return null;
  return (d.lines as Record<string, unknown>[]).map((r) => ({
    line: Number(r.line ?? 0),
    itemCode: String(r.itemCode ?? ''),
    docNo: String(r.docNo ?? ''),
    financialYear: r.financialYear == null ? null : String(r.financialYear),
    referenceQty: String(r.referenceQty ?? '0'),
    alreadyQty: String(r.alreadyQty ?? '0'),
    requestedQty: String(r.requestedQty ?? '0'),
    excessQty: String(r.excessQty ?? '0'),
  }));
}

/** What is wrong with a reason, or null when the server will accept it. */
export function excessReasonProblem(reason: string): string | null {
  const n = reason.trim().length;
  if (n > EXCESS_REASON_MAX) return `Keep the reason within ${EXCESS_REASON_MAX} characters.`;
  return null;
}

/** The payload with the confirmation added; unchanged without one. The quantities are never touched. */
export function withExcess<P extends object>(payload: P, confirmation: ExcessConfirmation | null): P | (P & ExcessConfirmation) {
  return confirmation ? { ...payload, excessConfirmed: true, excessReason: confirmation.excessReason.trim() } : payload;
}

/** "15 over (ordered 120 against 100 pending)" style wording for one line's warning. */
export function excessWarning(excessQty: string, pendingQty: string, what: 'indent' | 'po'): string {
  return what === 'indent'
    ? `${plainQty(excessQty)} more than the ${plainQty(pendingQty)} pending on the indent. Saving asks you to confirm the excess with a reason.`
    : `${plainQty(excessQty)} more than the ${plainQty(pendingQty)} outstanding on the PO. Saving asks you to confirm the excess with a reason.`;
}
