/**
 * Fitting a figure into a KPI card or stat tile (Release 1, WP-UI1; maps/shared-ui.md section 4).
 *
 * The owner: "cards me data/value overflow ho rha h ... by default me size rkh dena h but
 * auto adjustable". A card keeps its compact default size; the figure adjusts to it:
 *   1. the full value at the card's font size, stepping the size down to a floor;
 *   2. then the compact form (₹86.99 Cr, 2.04 Cr), with the exact value kept for the tooltip;
 *   3. then, if even that is too wide, the smallest size and the text wraps - never cut
 *      with "…" and never spilling into the next card.
 * A missing value reads "—", never 0.
 *
 * Pure: widths are estimated from per-character metrics of the UI font (Inter, bold,
 * tabular figures), rounded UP so an estimate that fits really fits. The component also
 * checks the real width after layout (KpiCard.tsx FitText) and falls back to wrapping.
 */

export const MISSING_VALUE = '—';

/** Width of one character in em for the UI font at bold weight (conservative). */
function charEm(ch: string): number {
  if (/[0-9]/.test(ch)) return 0.64;          // tabular figures
  if (ch === ',' || ch === '.' || ch === ':') return 0.34;
  if (ch === ' ') return 0.3;
  if (ch === '₹' || ch === '$') return 0.66;
  if (ch === '-' || ch === '−' || ch === '–') return 0.46;
  if (ch === '—') return 1.0;
  if (ch === '%') return 0.9;
  if (/[MW]/.test(ch)) return 0.95;
  if (/[A-Z]/.test(ch)) return 0.74;
  if (/[mw]/.test(ch)) return 0.9;
  if (/[ijlI!|']/.test(ch)) return 0.32;
  if (/[a-z]/.test(ch)) return 0.6;
  return 0.75;                                 // anything else: assume wide
}

/** Estimated rendered width of `text` in px at `fontPx`. */
export function estimateTextWidth(text: string, fontPx: number): number {
  let em = 0;
  for (const ch of text) em += charEm(ch);
  return Math.ceil(em * fontPx);
}

/**
 * The words of `text` laid out in lines no wider than `availablePx`; a word that is
 * itself too wide is broken (CSS overflow-wrap: anywhere). Nothing is dropped:
 * the lines joined give back every character.
 */
export function wrapLines(text: string, availablePx: number, fontPx: number): string[] {
  const lines: string[] = [];
  let line = '';
  const push = () => { const t = line.trimEnd(); if (t !== '') lines.push(t); line = ''; };
  for (const word of text.split(/(\s+)/)) {
    if (word === '') continue;
    const candidate = line + word;
    if (estimateTextWidth(candidate.trimEnd(), fontPx) <= availablePx) { line = candidate; continue; }
    if (/^\s+$/.test(word)) { push(); continue; }
    push();
    // The word alone: break it where it must.
    let part = '';
    for (const ch of word) {
      if (part !== '' && estimateTextWidth(part + ch, fontPx) > availablePx) { lines.push(part); part = ''; }
      part += ch;
    }
    line = part;
  }
  push();
  return lines.length ? lines : [''];
}

const toNumber = (formatted: string): number | null => {
  const cleaned = formatted.replace(/[₹,\s]/g, '').replace('−', '-');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
};

/** Indian-scale compact form: ₹1.24 Cr / 8.40 L / 12.5 K. */
function compactNumber(n: number, currency: boolean): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  const cur = currency ? '₹' : '';
  if (abs >= 1e7) return `${sign}${cur}${(abs / 1e7).toFixed(2)} Cr`;
  if (abs >= 1e5) return `${sign}${cur}${(abs / 1e5).toFixed(2)} L`;
  if (abs >= 1e3) return `${sign}${cur}${(abs / 1e3).toFixed(1)} K`;
  return `${sign}${cur}${currency ? abs.toFixed(0) : String(abs)}`;
}

/**
 * The compact form of an already formatted figure ("₹86,99,37,906.77" -> "₹86.99 Cr",
 * "2,04,20,251.079" -> "2.04 Cr"), or null when the text is not a plain number (a date,
 * a word, a figure with a unit) and cannot be compacted.
 */
export function compactOf(formatted: string): string | null {
  const t = formatted.trim();
  const n = toNumber(t);
  if (n === null) return null;
  const out = compactNumber(n, t.includes('₹'));
  return out === t ? null : out;
}

export interface FitResult {
  /** What to show. */
  text: string;
  /** The font size to show it at, px. */
  fontPx: number;
  /** The exact value, when `text` is its compact form. */
  exact: string | null;
  /** Too wide even compact at the floor size: the text wraps (CSS overflow-wrap). */
  wrap: boolean;
  /** No value: shows "—". */
  missing: boolean;
}

export interface FitOptions {
  /** Width available to the figure, px. */
  availablePx: number;
  /** The card's normal font size, px. */
  maxFontPx: number;
  /** The smallest size it may step down to, px. */
  minFontPx: number;
  /** Compact form, when the caller knows a better one than compactOf(). */
  compact?: string | null;
}

/** Sizes tried, largest first, in 2 px steps. */
function sizes(max: number, min: number): number[] {
  const out: number[] = [];
  for (let s = max; s > min; s -= 2) out.push(s);
  out.push(min);
  return out;
}

/** Picks how a figure is shown so that it fits (see the file comment). */
export function chooseDisplay(value: string | number | null | undefined, opts: FitOptions): FitResult {
  const text = value === null || value === undefined ? '' : String(value).trim();
  if (text === '' || text === 'NaN' || text === MISSING_VALUE) {
    return { text: MISSING_VALUE, fontPx: opts.maxFontPx, exact: null, wrap: false, missing: true };
  }
  const avail = Math.max(0, opts.availablePx);
  const tries = sizes(opts.maxFontPx, opts.minFontPx);
  for (const s of tries) {
    if (estimateTextWidth(text, s) <= avail) return { text, fontPx: s, exact: null, wrap: false, missing: false };
  }
  const compact = opts.compact === undefined ? compactOf(text) : opts.compact;
  if (compact && compact !== text) {
    for (const s of tries) {
      if (estimateTextWidth(compact, s) <= avail) return { text: compact, fontPx: s, exact: text, wrap: false, missing: false };
    }
    return { text: compact, fontPx: opts.minFontPx, exact: text, wrap: true, missing: false };
  }
  return { text, fontPx: opts.minFontPx, exact: null, wrap: true, missing: false };
}

/** Font ranges of the card types (px): the CSS sizes fs-28 / fs-22 / fs-18 and their floors. */
export const FIT_RANGES = {
  kpi: { maxFontPx: 28, minFontPx: 18 },
  kpiCompact: { maxFontPx: 22, minFontPx: 16 },
  stat: { maxFontPx: 18, minFontPx: 14 },
} as const;
