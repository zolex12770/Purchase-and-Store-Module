/**
 * The one quantity rule of the line forms, and exact quantity arithmetic (owner P0, 2026-12-01:
 * "the quantity does not save at all"; lines F3/F7/F8/F14/F15). The browser half of backend
 * domain/quantity-input.ts: the forms refuse what the server would refuse, before saving.
 *
 * A quantity box holds the text typed (type="text" inputMode="decimal"). A number box handed the
 * form an empty value for half-typed input such as "8." or "1,000" while still showing it, and
 * the save then left that line out without a word.
 *
 * Every split or sum of quantities works in whole ten-thousandths (the register's 4 decimals), as
 * BigInt so even 14-digit quantities stay exact. In binary floating point 10.7 + 1.7 is
 * 12.399999999999999 and 12.4 − 10.7 is 1.700000000000001, which the server's exact checks refused
 * ("total 12.4000 but the PO quantity is 12.4000").
 */

/** Digits only: at most 14 before the decimal point and 4 after it (NUMERIC(18,4)). */
export const QTY_PATTERN = /^\d{1,14}(\.\d{1,4})?$/;

const SCALE = 10_000n;

type QtyValue = string | number | null | undefined;

/** A JS number as decimal text, never in exponent form (1e-7 -> '0.00000010'). */
const numberText = (n: number): string => {
  const s = String(n);
  return /e/i.test(s) ? n.toFixed(8) : s;
};

/**
 * A quantity as an exact whole number of ten-thousandths, rounded half up to the register's
 * 4 decimals: 12.4 -> 124000n, '1.700000000000001' -> 17000n. Null for a blank or a non-number.
 */
export function qtyUnits(value: QtyValue): bigint | null {
  if (value == null) return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  const text = typeof value === 'number' ? numberText(value) : value.trim();
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) return null;
  const frac = m[3] ?? '';
  let units = BigInt(m[2] || '0') * SCALE + BigInt((frac + '0000').slice(0, 4));
  if (frac.length > 4 && frac[4]! >= '5') units += 1n;
  return m[1] === '-' ? -units : units;
}

/** Ten-thousandths back to the register's text: 124000n -> '12.4000'. */
export function unitsText(units: bigint): string {
  const abs = units < 0n ? -units : units;
  const text = `${abs / SCALE}.${String(abs % SCALE).padStart(4, '0')}`;
  return units < 0n ? `-${text}` : text;
}

const unitsOr0 = (v: QtyValue): bigint => qtyUnits(v) ?? 0n;

/** The shortest exact text of a quantity at 4 decimals: '12.4000' -> '12.4', 6 -> '6'. */
export function plainQty(value: QtyValue): string {
  return unitsText(unitsOr0(value)).replace(/\.?0+$/, '');
}

/** The exact sum of quantities as the register's text; a blank or unreadable value counts as 0. */
export function sumQty(values: Iterable<QtyValue>): string {
  let total = 0n;
  for (const v of values) total += unitsOr0(v);
  return unitsText(total);
}

/** a − b, exact. */
export function minusQty(a: QtyValue, b: QtyValue): string {
  return unitsText(unitsOr0(a) - unitsOr0(b));
}

/** −1, 0 or 1 as a is less than, equal to or more than b, compared exactly at 4 decimals. */
export function compareQty(a: QtyValue, b: QtyValue): -1 | 0 | 1 {
  const d = unitsOr0(a) - unitsOr0(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

/**
 * Takes `wanted` from `available` in order (oldest first), each part at most what it holds: the
 * exact take of every part as the register's text ('0.0000' for a part not drawn on). The takes
 * always add up to exactly `wanted`, or to everything available when that is less.
 */
export function takeInOrder(available: readonly QtyValue[], wanted: QtyValue): string[] {
  let left = unitsOr0(wanted);
  return available.map((a) => {
    const has = unitsOr0(a);
    const take = left <= 0n || has <= 0n ? 0n : has < left ? has : left;
    left -= take;
    return unitsText(take);
  });
}

/**
 * takeInOrder over named lots (the MLN dialog's FIFO, oldest lot first): what is taken from each
 * lot drawn on, by its key, as the shortest exact text ('1.7'). In floating point 12.4 from lots of
 * 10.7 and 5.35 left 1.700000000000001 for the second lot and the server refused the issue (F8).
 */
export function takeFromLots(lots: readonly { key: string; available: QtyValue }[], wanted: QtyValue): Record<string, string> {
  const takes = takeInOrder(lots.map((l) => l.available), wanted);
  const out: Record<string, string> = {};
  lots.forEach((l, i) => { if (compareQty(takes[i], 0) > 0) out[l.key] = plainQty(takes[i]); });
  return out;
}

/**
 * Splits `total` over `count` parts as evenly as whole units allow, the first parts taking one
 * more unit, the last one any fraction: 10 over 3 -> 4, 3, 3; 10.5 over 2 -> 5, 5.5. Exact: the
 * parts always add up to `total` (the server checks label quantities against the received one).
 */
export function distributeEvenly(total: QtyValue, count: number): string[] {
  const n = Math.max(1, Math.trunc(count) || 1);
  const units = unitsOr0(total);
  const whole = units / SCALE;
  const fraction = units % SCALE;
  const base = whole / BigInt(n);
  const extra = Number(whole - base * BigInt(n));
  return Array.from({ length: n }, (_, i) => {
    const part = (base + (i < extra ? 1n : 0n)) * SCALE + (i === n - 1 ? fraction : 0n);
    return unitsText(part);
  });
}

/* ── The rule ───────────────────────────────────────────────────────────────── */

export interface QtyRule {
  /** The item is counted in whole units (Nos, Pcs, Set …: lib/format isIntegerUom): whole numbers only. */
  wholeUnits?: boolean;
  /** The unit's short name, for the message ('Nos'). */
  unitLabel?: string;
}

/** What is wrong with a quantity typed on a line, as the server would refuse it; null when it is fine. */
export function quantityProblem(text: string, rule: QtyRule = {}): string | null {
  const t = text.trim();
  if (t === '') return 'Enter the quantity.';
  if (!QTY_PATTERN.test(t)) return 'Use digits only, at most 14 before the decimal point and 4 after it (for example 12 or 12.5).';
  const units = qtyUnits(t)!;
  if (units <= 0n) return 'The quantity must be more than zero.';
  if (rule.wholeUnits && units % SCALE !== 0n) {
    return `Enter a whole number: this item is counted in ${rule.unitLabel || 'whole units'}.`;
  }
  return null;
}

/** One line of a form, as the check reads it. */
export interface LineQtyInput extends QtyRule {
  /** The line's uid (lib/lineUid). */
  key: string;
  itemId: number | null;
  itemCode: string;
  qty: string;
  /** Anything else typed on the line that would be lost if it were left out. */
  otherInput?: string;
}

export interface LineQtyCheck {
  /** What is wrong with each line at fault, by its key. */
  problems: Map<string, string>;
  /** One sentence for the form, naming the first line at fault; null when every line is fine. */
  message: string | null;
}

/** A line nothing has been typed on: an empty placeholder, never sent and never a problem. */
export const isBlankLine = (l: Pick<LineQtyInput, 'itemId' | 'qty' | 'otherInput'>): boolean =>
  l.itemId == null && l.qty.trim() === '' && !(l.otherInput ?? '').trim();

/**
 * Every line the user started is saved as typed, or the save is stopped with the line named:
 * an item without a valid quantity, or a quantity without an item, is never left out of the save
 * silently (the old forms sent only the lines with a quantity above zero, and on an edit the
 * server then deleted the others).
 */
export function checkLineQuantities(lines: readonly LineQtyInput[]): LineQtyCheck {
  const problems = new Map<string, string>();
  const sentences: string[] = [];
  lines.forEach((l, i) => {
    if (isBlankLine(l)) return;
    const problem = l.itemId == null ? 'Choose the item, or remove the line.' : quantityProblem(l.qty, l);
    if (!problem) return;
    problems.set(l.key, problem);
    sentences.push(`Line ${i + 1}${l.itemId == null ? '' : ` (${l.itemCode})`}: ${problem}`);
  });
  if (sentences.length === 0) return { problems, message: null };
  const more = sentences.length - 1;
  return {
    problems,
    message: `${sentences[0]}${more > 0 ? ` ${more} more line${more === 1 ? '' : 's'} also need${more === 1 ? 's' : ''} correcting.` : ''}`,
  };
}
