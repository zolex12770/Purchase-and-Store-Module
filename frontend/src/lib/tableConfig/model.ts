/**
 * Table configuration — the pure rules (WP-COLS; maps/shared-ui.md §3.4).
 *
 * One model for every customisable table: the list tables (DataTable) and the item-line tables
 * (LineTable). A table declares its columns as ColumnSpec; the signed-in user's saved layout is a
 * TablePrefs document; resolveColumns() combines the two into what is drawn. Every edit (toggle,
 * move, setWidth, setDensity, showAll, reset) is a pure function returning the next TablePrefs,
 * which the hook (useTableConfig) saves for the user.
 *
 * Rules:
 *  - A required column is never hidden, whatever a saved layout says, and its checkbox is locked.
 *  - A locked column (row actions) is never offered, never hidden, and keeps its default place.
 *  - A saved key that no longer names a column is dropped.
 *  - A column added after the layout was saved appears at its default index, with its default
 *    visibility (a column is "known" to a layout when the layout's order or hidden list names it).
 *  - A width is clamped to [minWidth (default 60, never under 40), 800] px.
 */

export interface ColumnSpec {
  key: string;
  header: string;
  /** Always shown; the column picker shows it with a lock. */
  required?: boolean;
  /** Hidden until the user shows it. */
  defaultHidden?: boolean;
  /** Width in px when the user has not resized it (undefined = the table decides). */
  defaultWidth?: number;
  /** Narrowest width a resize may set (px). */
  minWidth?: number;
  /** false = no resize handle. */
  resizable?: boolean;
  /** The export dataset's column key, when this column is exported. */
  exportKey?: string;
  /** Row actions and similar: not offered in the picker, always shown, fixed in its default place. */
  locked?: boolean;
}

export type Density = 'compact' | 'comfortable';

export interface TablePrefs {
  v: 1;
  /** Column keys in the user's order (locked columns are not listed). */
  order: string[];
  /** Columns the user hid. */
  hidden: string[];
  /** User-set widths in px. */
  widths: Record<string, number>;
  density?: Density;
}

export interface ResolvedColumn {
  key: string;
  spec: ColumnSpec;
  hidden: boolean;
  /** px, when set by the user or the spec. */
  width?: number;
}

export const ABS_MIN_WIDTH = 40;
export const DEFAULT_MIN_WIDTH = 60;
export const MAX_WIDTH = 800;
/** The server's limits (backend modules/me/routes.ts). */
export const MAX_KEYS = 100;
const KEY_RE = /^[a-zA-Z0-9_.-]{1,60}$/;

export function clampWidth(spec: Pick<ColumnSpec, 'minWidth'> | undefined, width: number): number {
  const min = Math.max(ABS_MIN_WIDTH, Math.round(spec?.minWidth ?? DEFAULT_MIN_WIDTH));
  return Math.min(MAX_WIDTH, Math.max(min, Math.round(width)));
}

const isRequired = (s: ColumnSpec) => Boolean(s.required || s.locked);

/** The default layout: spec order, default visibility, no widths. */
export function defaultPrefs(specs: ColumnSpec[]): TablePrefs {
  return {
    v: 1,
    order: specs.filter((s) => !s.locked).map((s) => s.key),
    hidden: specs.filter((s) => !s.locked && !s.required && s.defaultHidden).map((s) => s.key),
    widths: {},
  };
}

/**
 * The columns to draw, in the user's order, each with its visibility and width.
 * `prefs` null/undefined = the default layout.
 */
export function resolveColumns(specs: ColumnSpec[], prefs?: TablePrefs | null): ResolvedColumn[] {
  const byKey = new Map(specs.map((s) => [s.key, s]));
  const movable = specs.filter((s) => !s.locked);
  const p = prefs ?? null;

  // 1. The user's order, unknown and duplicate keys dropped.
  const seen = new Set<string>();
  const order: string[] = [];
  for (const k of p?.order ?? []) {
    const s = byKey.get(k);
    if (!s || s.locked || seen.has(k)) continue;
    seen.add(k);
    order.push(k);
  }
  // 2. Columns the layout does not order go in at their default index (among the movable ones).
  movable.forEach((s, i) => {
    if (seen.has(s.key)) return;
    seen.add(s.key);
    order.splice(Math.min(i, order.length), 0, s.key);
  });
  // 3. Locked columns keep their default place in the full list.
  const full = [...order];
  specs.forEach((s, i) => { if (s.locked) full.splice(Math.min(i, full.length), 0, s.key); });

  const hiddenSet = new Set(p?.hidden ?? []);
  const known = new Set([...(p?.order ?? []), ...(p?.hidden ?? [])]);
  return full.map((key) => {
    const spec = byKey.get(key)!;
    let hidden: boolean;
    if (isRequired(spec)) hidden = false;
    else if (hiddenSet.has(key)) hidden = true;
    else if (known.has(key)) hidden = false;
    else hidden = Boolean(spec.defaultHidden);
    const saved = p?.widths?.[key];
    const width = typeof saved === 'number' && Number.isFinite(saved)
      ? clampWidth(spec, saved)
      : spec.defaultWidth;
    return { key, spec, hidden, width };
  });
}

export const visibleColumns = (resolved: ResolvedColumn[]) => resolved.filter((c) => !c.hidden);

/** The layout document for what is on screen now: every movable column ordered, hidden ones listed. */
function normalise(specs: ColumnSpec[], prefs?: TablePrefs | null): TablePrefs {
  const resolved = resolveColumns(specs, prefs);
  const widths: Record<string, number> = {};
  for (const [k, w] of Object.entries(prefs?.widths ?? {})) {
    const s = specs.find((x) => x.key === k);
    if (s && typeof w === 'number' && Number.isFinite(w)) widths[k] = clampWidth(s, w);
  }
  const out: TablePrefs = {
    v: 1,
    order: resolved.filter((c) => !c.spec.locked).map((c) => c.key),
    hidden: resolved.filter((c) => c.hidden).map((c) => c.key),
    widths,
  };
  if (prefs?.density) out.density = prefs.density;
  return out;
}

/** Show or hide a column. A required or locked column stays shown. */
export function toggle(specs: ColumnSpec[], prefs: TablePrefs | null | undefined, key: string): TablePrefs {
  const base = normalise(specs, prefs);
  const spec = specs.find((s) => s.key === key);
  if (!spec || isRequired(spec)) return base;
  const hidden = new Set(base.hidden);
  if (hidden.has(key)) hidden.delete(key); else hidden.add(key);
  return { ...base, hidden: base.order.filter((k) => hidden.has(k)) };
}

/** Move a column to `toIndex` in the order of the movable (non-locked) columns. */
export function move(specs: ColumnSpec[], prefs: TablePrefs | null | undefined, key: string, toIndex: number): TablePrefs {
  const base = normalise(specs, prefs);
  const from = base.order.indexOf(key);
  if (from < 0) return base;
  const order = [...base.order];
  order.splice(from, 1);
  const to = Math.max(0, Math.min(order.length, Math.round(toIndex)));
  order.splice(to, 0, key);
  return { ...base, order, hidden: order.filter((k) => base.hidden.includes(k)) };
}

/** Set a column's width (clamped). */
export function setWidth(specs: ColumnSpec[], prefs: TablePrefs | null | undefined, key: string, width: number): TablePrefs {
  const base = normalise(specs, prefs);
  const spec = specs.find((s) => s.key === key);
  if (!spec || spec.resizable === false || !Number.isFinite(width)) return base;
  return { ...base, widths: { ...base.widths, [key]: clampWidth(spec, width) } };
}

export function setDensity(specs: ColumnSpec[], prefs: TablePrefs | null | undefined, density: Density): TablePrefs {
  return { ...normalise(specs, prefs), density };
}

/** Every column shown; order, widths and density kept. */
export function showAll(specs: ColumnSpec[], prefs: TablePrefs | null | undefined): TablePrefs {
  return { ...normalise(specs, prefs), hidden: [] };
}

/** The default layout (what the table looks like with nothing saved). */
export function reset(specs: ColumnSpec[]): TablePrefs {
  return defaultPrefs(specs);
}

/** True when `prefs` draws the table differently from its default. */
export function isCustomised(specs: ColumnSpec[], prefs: TablePrefs | null | undefined): boolean {
  if (!prefs) return false;
  const a = resolveColumns(specs, prefs);
  const b = resolveColumns(specs, null);
  if ((prefs.density ?? 'compact') !== 'compact') return true;
  return a.some((c, i) => c.key !== b[i]!.key || c.hidden !== b[i]!.hidden || c.width !== b[i]!.width);
}

/**
 * The export's column keys for "visible columns": the visible columns' exportKeys in the user's
 * order. Columns without an exportKey are not exported. null when no visible column is exportable
 * (the caller then offers only the complete export).
 */
export function exportKeys(resolved: ResolvedColumn[]): string[] | null {
  const keys: string[] = [];
  for (const c of resolved) {
    if (c.hidden || !c.spec.exportKey) continue;
    for (const k of c.spec.exportKey.split(',')) {
      const key = k.trim();
      if (key && !keys.includes(key)) keys.push(key);
    }
  }
  return keys.length > 0 ? keys : null;
}

/**
 * A stored or received document made safe to use: wrong shapes dropped, keys and widths within
 * the server's limits. null when nothing usable is left.
 */
export function sanitizePrefs(raw: unknown): TablePrefs | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const keys = (v: unknown) => (Array.isArray(v) ? v : [])
    .filter((k): k is string => typeof k === 'string' && KEY_RE.test(k))
    .filter((k, i, a) => a.indexOf(k) === i)
    .slice(0, MAX_KEYS);
  const widths: Record<string, number> = {};
  if (r.widths && typeof r.widths === 'object' && !Array.isArray(r.widths)) {
    for (const [k, w] of Object.entries(r.widths as Record<string, unknown>)) {
      if (Object.keys(widths).length >= MAX_KEYS) break;
      if (KEY_RE.test(k) && typeof w === 'number' && Number.isFinite(w)) {
        widths[k] = Math.min(MAX_WIDTH, Math.max(ABS_MIN_WIDTH, Math.round(w)));
      }
    }
  }
  const out: TablePrefs = { v: 1, order: keys(r.order), hidden: keys(r.hidden), widths };
  if (r.density === 'compact' || r.density === 'comfortable') out.density = r.density;
  return out;
}

/**
 * The layout a browser kept before layouts were saved per user (DataTable's localStorage keys
 * zx.cols.<key> = hidden keys, zx.widths.<key> = widths, zx.density.<key>), as a TablePrefs for
 * these columns. null when the browser kept nothing for the table.
 */
export function fromLegacy(
  specs: ColumnSpec[],
  legacy: { cols?: string | null; widths?: string | null; density?: string | null },
): TablePrefs | null {
  if (!legacy.cols && !legacy.widths && !legacy.density) return null;
  const parse = (s: string | null | undefined): unknown => {
    if (!s) return undefined;
    try { return JSON.parse(s); } catch { return undefined; }
  };
  const hiddenRaw = parse(legacy.cols);
  const widthsRaw = parse(legacy.widths);
  const base = defaultPrefs(specs);
  const movable = new Set(base.order);
  const known = new Set(specs.map((s) => s.key));
  const hidden = Array.isArray(hiddenRaw)
    ? base.order.filter((k) => (hiddenRaw as unknown[]).includes(k) && !specs.find((s) => s.key === k)?.required)
    : base.hidden;
  const widths: Record<string, number> = {};
  if (widthsRaw && typeof widthsRaw === 'object' && !Array.isArray(widthsRaw)) {
    for (const [k, w] of Object.entries(widthsRaw as Record<string, unknown>)) {
      const s = specs.find((x) => x.key === k);
      if (s && known.has(k) && typeof w === 'number' && Number.isFinite(w)) widths[k] = clampWidth(s, w);
    }
  }
  const out: TablePrefs = { v: 1, order: base.order.filter((k) => movable.has(k)), hidden, widths };
  if (legacy.density === 'comfortable' || legacy.density === 'compact') out.density = legacy.density;
  return out;
}
