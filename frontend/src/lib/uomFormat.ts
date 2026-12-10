/**
 * p17-dash: UOM-aware quantity formatting.
 *
 * Quantities across different units (Kg, Nos, Mtr, Ltr) must never be blindly summed
 * into one unitless figure on dashboards or list totals. Backend endpoints return
 * `byUom` / `uom_totals` arrays; these helpers format them consistently with a
 * readable inline summary and full tooltip breakdown.
 */
import { numberCompact, qty, toShortUom } from './format';

export interface UomTotalRow {
  uomId?: number | null;
  uom?: string | null;
  [measure: string]: string | number | null | undefined;
}

export interface FormatUomOptions {
  /** Maximum number of units shown inline (defaults to Infinity — never hides UOMs behind "+N more"). */
  maxInline?: number;
  /** Compact numerals (12.5 K) for tight KPI tiles instead of exact Indian-grouped qty. */
  compact?: boolean;
  /** Value returned when all entries are 0 or empty (default '0'). */
  fallback?: string;
}

export interface UomBreakdownEntry {
  unit: string;
  value: number;
  raw: string | number;
  formatted: string;
}

function unitLabel(raw: string | null | undefined): string {
  const short = toShortUom(raw);
  return short === '—' ? 'Unspecified' : short;
}

function nonZeroEntries(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure: string,
): { unit: string; value: number; raw: string | number }[] {
  if (!rows || rows.length === 0) return [];
  const out: { unit: string; value: number; raw: string | number }[] = [];
  for (const row of rows) {
    const raw = row[measure];
    const num = Number(raw ?? 0);
    if (!Number.isFinite(num) || Math.abs(num) < 1e-9) continue;
    out.push({ unit: unitLabel(row.uom), value: num, raw: raw as string | number });
  }
  return out;
}

/** Structured per-UOM breakdown list for rendering separate UOM chips without mixing units. */
export function uomBreakdown(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure = 'qty',
  options?: { compact?: boolean },
): UomBreakdownEntry[] {
  const compact = options?.compact ?? false;
  const fmtNum = (raw: string | number) => (compact ? numberCompact(raw) : qty(raw));
  return nonZeroEntries(rows, measure).map((e) => ({
    ...e,
    formatted: fmtNum(e.raw),
  }));
}

/**
 * Formats an array of UOM buckets as e.g. `"150 Nos · 42.5 Kg · 40 Mtr"`.
 * Shows every non-zero unit clearly by default without hiding figures behind `+ more`.
 */
export function formatUomTotals(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure = 'qty',
  options?: FormatUomOptions,
): string {
  const maxInline = options?.maxInline ?? Infinity;
  const fallback = options?.fallback ?? '0';
  const entries = uomBreakdown(rows, measure, { compact: options?.compact });
  if (entries.length === 0) return fallback;

  const shown = entries.slice(0, maxInline).map((e) => `${e.formatted} ${e.unit}`);
  return shown.join(' · ');
}

/** Full multi-unit breakdown for tooltips / tile subtitles. */
export function formatUomTooltip(
  rows: ReadonlyArray<UomTotalRow> | null | undefined,
  measure = 'qty',
): string | undefined {
  const entries = nonZeroEntries(rows, measure);
  if (entries.length === 0) return undefined;
  return entries.map((e) => `${qty(e.raw)} ${e.unit}`).join(' · ');
}

/**
 * Filters out corrupt/junk sheet imports in lookup UOM lists (e.g. `#REF!`,
 * Excel serial/date artifacts like `09-01-00`, pure numbers like `1`, `12`)
 * while preserving every genuine unit of measure.
 */
export function isUsableUom(name: string | null | undefined): boolean {
  if (!name) return false;
  const s = name.trim();
  if (!s || s.length > 24) return false;
  if (s.startsWith('#')) return false;
  if (/^[\d\s./-]+$/.test(s)) return false;
  if (/^\d{2}-\d{2}-\d{2,4}$/.test(s)) return false;
  return /[a-zA-Z]/.test(s);
}

export interface PoCardQtyTotals {
  totalPoQty?: string | number | null;
  totalReceivedQty?: string | number | null;
  totalPendingQty?: string | number | null;
  byUom?: ReadonlyArray<UomTotalRow> | null;
}

export interface PoCardQtyContext {
  /** Selected explicit UOM IDs (if any, e.g. from filters.uomId). */
  uomIds?: ReadonlyArray<string>;
  /** Selected category/group/type names or codes resolved from ITEM_TYPE, MAIN_GROUP, SUB_MAIN_GROUP, INDENT_TYPE. */
  categoryLabels?: ReadonlyArray<string>;
  /** Whether a category, item type, material group, PO type, or item filter is active. */
  hasCategoryOrItemFilter?: boolean;
}

export interface PoCardQtyMetric {
  raw: number;
  text: string;
  exact: string;
  unit: string | null;
}

export interface PoCardQtyDisplay {
  selectedUnit: string | null;
  ordered: PoCardQtyMetric;
  received: PoCardQtyMetric;
  pending: PoCardQtyMetric;
}

function formatCardNumber(value: number, compactThreshold: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Math.abs(value) >= compactThreshold) return numberCompact(value);
  return qty(value);
}

function preferredUnitsForCategories(labels: ReadonlyArray<string>): string[] {
  const joined = labels.join(' ').trim().toLowerCase();
  if (!joined) return [];
  if (/\bchemical|\bchem\b|solvent|acid|alkali|oil|lubricant|coolant|liquid|paint|adhesive|glue|thinner/.test(joined)) {
    return ['LTR', 'ML', 'KG'];
  }
  if (/raw\s*material|\braw\b|\brm\b|copper|aluminium|aluminum|steel|brass|metal|iron|ingot|granule|polymer|resin|compound|powder|pvc|xlpe|wire\s*rod/.test(joined)) {
    return ['KG', 'TON', 'MT', 'GM'];
  }
  if (/\bcable|\bwire|\bpipe|\bhose|\bsleeve|\btape|\bstrip|\bfabric/.test(joined)) {
    return ['MTR', 'FT', 'ROLL', 'COIL', 'NOS', 'KG'];
  }
  if (/\bpack|carton|box|label|sticker|bag|pouch|spare|electrical|hardware|tool|dies|\bdie\b|consumable|trading|general|capital|maintenance|civil/.test(joined)) {
    return ['NOS', 'PCS', 'SET', 'BOX', 'PKT', 'PAIR', 'BAG', 'KG'];
  }
  return [];
}

interface NormalizedUomBucket {
  uomIds: number[];
  unit: string;
  unitKey: string;
  poQty: number;
  receivedQty: number;
  pendingQty: number;
  hasExplicitPending: boolean;
}

function normalizePoUomBuckets(rows: ReadonlyArray<UomTotalRow> | null | undefined): NormalizedUomBucket[] {
  if (!rows || rows.length === 0) return [];
  const byKey = new Map<string, NormalizedUomBucket>();
  for (const r of rows) {
    const rawName = r.uom?.trim();
    const short = toShortUom(rawName);
    if (!isUsableUom(rawName) || short === '—' || !isUsableUom(short)) continue;
    const poQty = Number(r.poQty ?? 0);
    const receivedQty = Number(r.receivedQty ?? 0);
    const hasPending = r.pendingQty !== undefined && r.pendingQty !== null && r.pendingQty !== '';
    const pendingQty = hasPending ? Number(r.pendingQty) : Math.max(0, poQty - receivedQty);
    if (!Number.isFinite(poQty) || !Number.isFinite(receivedQty) || !Number.isFinite(pendingQty)) continue;
    if (Math.abs(poQty) < 1e-9 && Math.abs(receivedQty) < 1e-9 && Math.abs(pendingQty) < 1e-9) continue;

    const unitKey = short.toUpperCase();
    const cur = byKey.get(unitKey);
    if (cur) {
      if (r.uomId != null) cur.uomIds.push(Number(r.uomId));
      cur.poQty += poQty;
      cur.receivedQty += receivedQty;
      cur.pendingQty += pendingQty;
      cur.hasExplicitPending = cur.hasExplicitPending && hasPending;
    } else {
      byKey.set(unitKey, {
        uomIds: r.uomId != null ? [Number(r.uomId)] : [],
        unit: short,
        unitKey,
        poQty,
        receivedQty,
        pendingQty,
        hasExplicitPending: hasPending,
      });
    }
  }
  return Array.from(byKey.values());
}

/**
 * Resolves the display figures for the three PO dashboard quantity cards
 * (Ordered Qty, Received Qty, Pending Qty):
 *   - Default (unfiltered / multi-UOM): returns a single compact total without a multi-UOM list.
 *   - Single UOM or Category/Item Type/Material Group filter: selects ONE relevant UOM
 *     (Raw Material -> Kg, Chemical -> Ltr, others -> applicable UOM) and uses that exact
 *     same UOM across all three cards without combining different units.
 */
export function resolvePoCardQtyDisplay(
  totals: PoCardQtyTotals | null | undefined,
  ctx: PoCardQtyContext = {},
): PoCardQtyDisplay {
  const rawTotalPo = Number(totals?.totalPoQty ?? 0);
  const rawTotalRecv = Number(totals?.totalReceivedQty ?? 0);
  const rawTotalPend =
    totals?.totalPendingQty !== undefined && totals?.totalPendingQty !== null && totals?.totalPendingQty !== ''
      ? Number(totals.totalPendingQty)
      : Math.max(0, rawTotalPo - rawTotalRecv);

  const buckets = normalizePoUomBuckets(totals?.byUom);
  const uomIds = (ctx.uomIds ?? []).map(String).filter(Boolean);
  const categoryLabels = (ctx.categoryLabels ?? []).filter(Boolean);
  const categoryFiltered = Boolean(ctx.hasCategoryOrItemFilter || categoryLabels.length > 0);

  let chosen: NormalizedUomBucket | null = null;

  if (uomIds.length === 1) {
    const targetId = Number(uomIds[0]);
    chosen = buckets.find((b) => b.uomIds.includes(targetId)) ?? null;
  } else if (categoryFiltered) {
    const preferred = preferredUnitsForCategories(categoryLabels);
    for (const unitKey of preferred) {
      const match = buckets.find((b) => b.unitKey === unitKey);
      if (match) {
        chosen = match;
        break;
      }
    }
    if (!chosen && buckets.length > 0) {
      chosen = [...buckets].sort(
        (a, b) => b.poQty - a.poQty || b.receivedQty - a.receivedQty || b.pendingQty - a.pendingQty,
      )[0]!;
    }
  } else if (buckets.length === 1) {
    chosen = buckets[0]!;
  }

  if (chosen) {
    const poVal = chosen.poQty;
    const recvVal = chosen.receivedQty;
    const pendVal = chosen.hasExplicitPending ? Math.max(0, chosen.pendingQty) : Math.max(0, poVal - recvVal);
    const unit = chosen.unit;
    return {
      selectedUnit: unit,
      ordered: { raw: poVal, text: formatCardNumber(poVal, 100_000), exact: `${qty(poVal)} ${unit}`, unit },
      received: { raw: recvVal, text: formatCardNumber(recvVal, 100_000), exact: `${qty(recvVal)} ${unit}`, unit },
      pending: { raw: pendVal, text: formatCardNumber(pendVal, 100_000), exact: `${qty(pendVal)} ${unit}`, unit },
    };
  }

  const poClean = Number.isFinite(rawTotalPo) ? rawTotalPo : 0;
  const recvClean = Number.isFinite(rawTotalRecv) ? rawTotalRecv : 0;
  const pendClean = Number.isFinite(rawTotalPend) ? Math.max(0, rawTotalPend) : Math.max(0, poClean - recvClean);

  return {
    selectedUnit: null,
    ordered: { raw: poClean, text: formatCardNumber(poClean, 1_000), exact: qty(poClean), unit: null },
    received: { raw: recvClean, text: formatCardNumber(recvClean, 1_000), exact: qty(recvClean), unit: null },
    pending: { raw: pendClean, text: formatCardNumber(pendClean, 1_000), exact: qty(pendClean), unit: null },
  };
}

export interface LookupLabelOption {
  id: number | string;
  name?: string | null;
  code?: string | null;
}

function toIdArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
  if (typeof v === 'number') return [String(v)];
  return [];
}

/** Convenience wrapper used by PO List to resolve card totals directly from URL filters & cached lookups. */
export function resolvePoCardQtyFromFilters(
  totals: PoCardQtyTotals | null | undefined,
  filters: Record<string, unknown>,
  lookups?: Partial<Record<'ITEM_TYPE' | 'MAIN_GROUP' | 'SUB_MAIN_GROUP' | 'INDENT_TYPE', ReadonlyArray<LookupLabelOption>>>,
): PoCardQtyDisplay {
  const uomIds = toIdArray(filters.uomId);
  const itemIds = toIdArray(filters.itemId);
  const pairs: Array<['ITEM_TYPE' | 'MAIN_GROUP' | 'SUB_MAIN_GROUP' | 'INDENT_TYPE', string[]]> = [
    ['ITEM_TYPE', toIdArray(filters.itemTypeId)],
    ['MAIN_GROUP', toIdArray(filters.mainGroupId)],
    ['SUB_MAIN_GROUP', toIdArray(filters.subMainGroupId)],
    ['INDENT_TYPE', toIdArray(filters.poTypeId)],
  ];
  const categoryLabels: string[] = [];
  let hasCategory = false;
  for (const [cat, ids] of pairs) {
    if (ids.length === 0) continue;
    hasCategory = true;
    const opts = lookups?.[cat] ?? [];
    const byId = new Map(opts.map((o) => [String(o.id), o]));
    for (const id of ids) {
      const hit = byId.get(id);
      if (hit?.name) categoryLabels.push(hit.name);
      if (hit?.code) categoryLabels.push(hit.code);
    }
  }
  const hasItemText = typeof filters.itemText === 'string' && filters.itemText.trim().length > 0;
  return resolvePoCardQtyDisplay(totals, {
    uomIds,
    categoryLabels,
    hasCategoryOrItemFilter: hasCategory || itemIds.length > 0 || hasItemText,
  });
}
