/**
 * The one rule for a quantity typed on a document line (owner P0, 2026-12-01: "the quantity does
 * not save at all"; lines F14/F15).
 *
 * Every route had its own `Number(v) > 0` check: '1e20' passed and overflowed NUMERIC(18,4) with a
 * 500, '0.00004' was rounded to 0.0000 and refused with a generic "data rule" message, 0.33335 was
 * silently stored as 0.3334, and 2.5 Nos was accepted although no issue could ever take it out.
 * Now a line quantity is digits only, at most 14 before the decimal point (what NUMERIC(18,4)
 * holds) and 4 after it, greater than zero; anything else is a 422 naming the field. It is kept as
 * the exact text typed, never passed through a float. The frontend checks the same rule as the
 * user types (frontend/src/lib/quantity.ts).
 */
import { z } from 'zod';
import Decimal from 'decimal.js';
import { txQuery, type Queryable } from '../db/index.js';
import { ValidationError, type FieldIssue } from '../core/errors.js';
import { dec } from './money.js';
import { isIntegerUom, toShortUom } from './uom.js';

/** Digits only: at most 14 before the decimal point and 4 after it. */
export const QTY_INPUT_PATTERN = /^\d{1,14}(\.\d{1,4})?$/;

const QTY_FORMAT = 'digits only, at most 14 before the decimal point and 4 after it (for example 12 or 12.5)';

const numberOrText = z.union([z.number(), z.string()], {
  errorMap: () => ({ message: 'Enter a quantity.' }),
});

/** A JS number keeps its shortest exact text (12.5, 0.1); exponent forms (1e+21, 1e-7) fail the pattern. */
const asText = (v: number | string): string => (typeof v === 'number' ? String(v) : v.trim());

/** The single message for a quantity text, or null when the rule accepts it. */
export function quantityProblem(text: string, label: string, opts: { allowZero?: boolean } = {}): string | null {
  if (text === '') return `${label} is required.`;
  if (!QTY_INPUT_PATTERN.test(text)) return `${label}: ${QTY_FORMAT}.`;
  if (!opts.allowZero && !dec(text).greaterThan(0)) return `${label} must be greater than zero.`;
  return null;
}

/** A quantity typed on a document line, as the exact text typed (e.g. "100001", "0.5"). */
export function lineQtySchema(label = 'Quantity') {
  return numberOrText.transform((v, ctx) => {
    const text = asText(v);
    const problem = quantityProblem(text, label);
    if (problem) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
      return z.NEVER;
    }
    return text;
  });
}

/**
 * An optional line quantity (an HOD's approved quantity, a supplier's invoice quantity): absent,
 * null or blank is null; anything else follows the line rule.
 */
export function optionalQtySchema(label = 'Quantity', opts: { allowZero?: boolean } = {}) {
  return numberOrText.nullable().optional().transform((v, ctx) => {
    if (v == null) return null;
    const text = asText(v);
    if (text === '') return null;
    const problem = quantityProblem(text, label, opts);
    if (problem) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
      return z.NEVER;
    }
    return text;
  });
}

/**
 * A part of a line's quantity that the form computed by splitting it: an indent source's consumed
 * quantity, an MLN allocation. Older forms split in binary floating point and sent
 * 1.700000000000001 for 1.7, which the exact sum check then refused ("total 12.4000 but the PO
 * quantity is 12.4000", lines F7/F8). Such a value is rounded half-up to the register's 4 decimals
 * here, so every sum is checked on, and stores, the rounded values.
 */
export function splitQtySchema(label = 'Quantity') {
  return numberOrText.transform((v, ctx) => {
    const text = asText(v);
    let d: Decimal | null = null;
    try { d = text === '' ? null : new Decimal(text); } catch { d = null; }
    const rounded = d && d.isFinite() ? d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP) : null;
    if (!rounded) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label}: enter a number.` });
      return z.NEVER;
    }
    if (!rounded.greaterThan(0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} must be greater than zero.` });
      return z.NEVER;
    }
    if (rounded.greaterThanOrEqualTo('1e14')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label}: ${QTY_FORMAT}.` });
      return z.NEVER;
    }
    return rounded.toFixed(4);
  });
}

/**
 * A quantity typed on a job-work document, as the number those routes work with: the same rule,
 * bounded by their NUMERIC(14,4) columns (10 digits before the decimal point). Where zero is
 * allowed (Nos or Kg may be left out), a blank is 0, as before.
 */
export function jobWorkQtySchema(label = 'Quantity', opts: { allowZero?: boolean } = {}) {
  return numberOrText.nullable().transform((v, ctx) => {
    const text = v == null ? '' : asText(v);
    if (opts.allowZero && text === '') return 0;
    const problem = quantityProblem(text, label, opts)
      ?? (dec(text).greaterThanOrEqualTo('1e10') ? `${label}: at most 10 digits before the decimal point.` : null);
    if (problem) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
      return z.NEVER;
    }
    return Number(text);
  });
}

/* ── Whole-number units (lines F15) ───────────────────────────────────────── */

/** The Item Master unit of each item (the unit its stock is counted, received and issued in). */
export async function itemUnitCodes(q: Queryable, itemIds: readonly number[]): Promise<Map<number, string | null>> {
  const ids = [...new Set(itemIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) return new Map();
  const rows = await txQuery<{ id: number; code: string | null }>(
    q,
    'SELECT i.id, u.code FROM items i LEFT JOIN lookups u ON u.id = i.uom_id WHERE i.id = ANY($1::bigint[])',
    [ids],
  );
  return new Map(rows.map((r) => [Number(r.id), r.code ?? null]));
}

export interface UnitCheckedQty {
  /** The body field the quantity came from, e.g. `lines.3.indentQty`. */
  field: string;
  /** 1-based line number, for the message. */
  lineNo: number;
  itemCode: string;
  qty: string;
  /** The item's Item Master unit code. */
  unitCode: string | null | undefined;
}

/**
 * A whole-number unit (Nos, Pcs, Set …: domain/uom.ts isIntegerUom) takes whole quantities when it
 * is entered, not only when it is issued: a GRN of 2.5 Nos put stock in that the issue path then
 * refused as "whole numbers only". The unit is the item's Item Master unit, the one stock is issued
 * in (domain/stock.ts) — not a line's copy, which the sheet import sets to NOS for every PO line.
 * Refuses with one issue per line, each naming the line and the item.
 */
export function assertWholeUnitQuantities(entries: readonly UnitCheckedQty[]): void {
  const issues: FieldIssue[] = entries
    .filter((e) => isIntegerUom(e.unitCode) && !dec(e.qty).isInteger())
    .map((e) => ({
      field: e.field,
      message: `Line ${e.lineNo} (${e.itemCode}): ${e.itemCode} is counted in ${toShortUom(e.unitCode)} — enter a whole number (not ${e.qty}).`,
    }));
  if (issues.length === 0) return;
  throw ValidationError(
    issues.length === 1 ? issues[0]!.message : `${issues.length} lines are counted in whole units: ${issues.map((i) => i.message).join(' ')}`,
    issues,
  );
}

/* ── Document totals ──────────────────────────────────────────────────────── */

/** The line tables whose header balance views sum quantities into NUMERIC(18,4) and values into NUMERIC(18,2). */
const DOCUMENT_TOTALS = {
  indent: {
    table: 'purchase_indent_lines', key: 'indent_id',
    sums: [
      { sql: 'indent_qty', label: 'quantities', limit: '1e14' },
      { sql: 'indent_qty * COALESCE(estimated_rate, 0)', label: 'estimated values', limit: '1e16' },
    ],
  },
  po: {
    table: 'purchase_order_lines', key: 'po_id',
    sums: [
      { sql: 'po_qty', label: 'quantities', limit: '1e14' },
      { sql: 'amount', label: 'amounts', limit: '1e16' },
    ],
  },
  requisition: {
    table: 'requisition_lines', key: 'requisition_id',
    sums: [{ sql: 'requested_qty', label: 'quantities', limit: '1e14' }],
  },
} as const;

/**
 * Every line quantity fitting its column is not enough: the header balance views
 * (v_indent_header_balance, v_po_header_balance, v_requisition_header_balance) add a document's
 * lines up into the same NUMERIC(18,4) (values NUMERIC(18,2)), and one document past that limit
 * made every list and screen that shows it fail to load. Checked on the lines just written, inside
 * the saving transaction, so a refused save writes nothing (lines F14).
 */
export async function assertDocumentTotalsFit(q: Queryable, doc: keyof typeof DOCUMENT_TOTALS, id: number): Promise<void> {
  const spec = DOCUMENT_TOTALS[doc];
  const [row] = await txQuery<Record<string, string | null>>(
    q,
    `SELECT ${spec.sums.map((s, i) => `COALESCE(SUM(${s.sql}), 0)::TEXT AS s${i}`).join(', ')}
       FROM ${spec.table} WHERE ${spec.key} = $1`,
    [id],
  );
  spec.sums.forEach((s, i) => {
    const total = dec(row?.[`s${i}`] ?? 0);
    if (total.lessThan(s.limit)) return;
    const message = `The line ${s.label} of this document add up to ${total.toFixed(2)}, more than the register can hold `
      + `(it must stay below ${new Decimal(s.limit).toFixed(0)}). Check the quantities: nothing was saved.`;
    throw ValidationError(message, [{ field: 'lines', message }]);
  });
}
