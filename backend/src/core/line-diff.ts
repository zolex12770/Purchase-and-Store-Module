/**
 * Old and new values of an amended document (owner directive 5-Dec-2026, Part 2: "maintain complete
 * old/new value history"). Pure functions: the audit row of an amendment stores what they return.
 *
 * Lines are matched by their row id: a line only in `before` was removed, one only in `after` was
 * added, and for every other line each listed field whose value differs is given as { from, to }.
 * Numbers are compared as numbers ('10.0000' equals 10), blanks as null.
 */
export interface LineSnapshot {
  id: number;
  lineNo: number;
  itemCode: string;
  [field: string]: unknown;
}

export interface FieldChange { from: unknown; to: unknown }

export interface LineChange {
  id: number;
  lineNo: number;
  itemCode: string;
  fields: Record<string, FieldChange>;
}

export interface LineDiff {
  added: LineSnapshot[];
  removed: LineSnapshot[];
  changed: LineChange[];
}

const NUMERIC = /^-?\d+(\.\d+)?$/;

/** The comparable form of a value: null for blanks, a number for numeric text, an ISO string for a date. */
export function normalizeValue(v: unknown): unknown {
  if (v == null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return null;
    return NUMERIC.test(t) ? Number(t) : t;
  }
  return v;
}

function same(a: unknown, b: unknown): boolean {
  const x = normalizeValue(a);
  const y = normalizeValue(b);
  if (typeof x === 'number' && typeof y === 'number') return Math.abs(x - y) < 0.00005;
  if (x !== null && typeof x === 'object') return JSON.stringify(x) === JSON.stringify(y);
  return x === y;
}

/** The fields of `fields` whose value differs between the two records. */
export function diffFields(
  before: Record<string, unknown>, after: Record<string, unknown>, fields: readonly string[],
): Record<string, FieldChange> {
  const out: Record<string, FieldChange> = {};
  for (const f of fields) {
    if (!same(before[f], after[f])) out[f] = { from: normalizeValue(before[f]), to: normalizeValue(after[f]) };
  }
  return out;
}

export function diffLines(before: readonly LineSnapshot[], after: readonly LineSnapshot[], fields: readonly string[]): LineDiff {
  const beforeById = new Map(before.map((l) => [Number(l.id), l]));
  const afterById = new Map(after.map((l) => [Number(l.id), l]));
  const added = after.filter((l) => !beforeById.has(Number(l.id)));
  const removed = before.filter((l) => !afterById.has(Number(l.id)));
  const changed: LineChange[] = [];
  for (const a of after) {
    const b = beforeById.get(Number(a.id));
    if (!b) continue;
    const fieldsChanged = diffFields(b, a, fields);
    if (Object.keys(fieldsChanged).length > 0) {
      changed.push({ id: Number(a.id), lineNo: Number(a.lineNo), itemCode: String(a.itemCode), fields: fieldsChanged });
    }
  }
  return { added, removed, changed };
}

/** True when the diff holds no change at all. */
export function isEmptyDiff(d: LineDiff): boolean {
  return d.added.length === 0 && d.removed.length === 0 && d.changed.length === 0;
}

/** Reason on document amendments is optional (preserved in audit history when entered). */
export function amendReasonProblem(_reason: string | null | undefined, _min = 5): string | null {
  return null;
}
