/**
 * "Large KPI values never overflow" (Release 1, WP-UI1; maps/shared-ui.md section 4).
 *
 * The figures measured on production (2026-11-24): total PO value ₹86,99,37,906.77, total
 * GRN qty 2,04,20,251.079, largest stock 31,01,700, stock down to -40; plus 1e12 and
 * long labels. Each is fitted into the narrowest card of each kind at 1280, 1024 and
 * 390 px, and the shown text must fit (or wrap with every line fitting) - never cut.
 */
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  chooseDisplay, compactOf, estimateTextWidth, wrapLines, FIT_RANGES, MISSING_VALUE, type FitResult,
} from './kpiFit';
import { money, qty, count, moneyCompact, numberCompact } from './format';
import { StatTile, StatStrip, KpiCard } from '../components/KpiCard';

/** Content width of the page at a viewport width (sidebar 248 px + 2 x 24 px padding; phone 2 x 16 px). */
const contentWidth = (viewport: number) => (viewport <= 480 ? viewport - 32 : viewport - 248 - 48);

/** auto-fit minmax(min, 1fr) track width, minus the card's padding and border. */
function narrowestInner(container: number, minTrack: number, gap: number, chrome: number): number {
  const cols = Math.max(1, Math.floor((container + gap) / (minTrack + gap)));
  const track = cols === 1 ? container : (container - gap * (cols - 1)) / cols;
  return Math.floor(Math.min(track, container) - chrome);
}

const VIEWPORTS = [1280, 1024, 390];
/** Every card kind: its grid minimum, padding + border, and its font range. */
const CARDS = [
  { kind: 'StatTile (inline 150 px grid)', min: 150, gap: 12, chrome: 34, range: FIT_RANGES.stat },
  { kind: 'StatGrid tile (168 px)', min: 168, gap: 12, chrome: 34, range: FIT_RANGES.stat },
  { kind: 'FilterTiles (150 px)', min: 150, gap: 8, chrome: 34, range: FIT_RANGES.stat },
  { kind: 'KpiCard (210 px)', min: 210, gap: 12, chrome: 34, range: FIT_RANGES.kpi },
  { kind: 'KpiCard compact (210 px)', min: 210, gap: 12, chrome: 34, range: FIT_RANGES.kpiCompact },
];

const LARGE = [
  money(869937906.77),          // ₹86,99,37,906.77 - total PO value
  money(7475000),               // largest PO line
  money(1e12),
  money(-1234567.89),
  qty(20420251.079),            // total GRN qty
  qty(3101700),                 // largest live stock
  qty(-40),
  qty(1e12),
  count(1e12),
  moneyCompact(1e12),           // what a KPI card shows: ₹100000.00 Cr
  numberCompact(-1e12),
  '100.0%',
  '12,345.6 d',
];

/** The shown text fits: on one line, or wrapped with every line fitting, at no less than the floor. */
function expectFits(r: FitResult, avail: number, minFont: number, label: string) {
  expect(r.fontPx, label).toBeGreaterThanOrEqual(minFont);
  if (!r.wrap) {
    expect(estimateTextWidth(r.text, r.fontPx), `${label}: "${r.text}" at ${r.fontPx}px in ${avail}px`).toBeLessThanOrEqual(avail);
  } else {
    for (const line of wrapLines(r.text, avail, r.fontPx)) {
      expect(estimateTextWidth(line, r.fontPx), `${label}: line "${line}"`).toBeLessThanOrEqual(avail);
    }
  }
}

describe('Large KPI values never overflow', () => {
  for (const vw of VIEWPORTS) {
    for (const card of CARDS) {
      const avail = narrowestInner(contentWidth(vw), card.min, card.gap, card.chrome);
      it(`${card.kind} at ${vw} px (${avail} px for the figure)`, () => {
        expect(avail).toBeGreaterThan(60);
        for (const v of LARGE) {
          const r = chooseDisplay(v, { availablePx: avail, ...card.range });
          expectFits(r, avail, card.range.minFontPx, v);
          // A compacted figure keeps the exact value for the tooltip.
          if (r.text !== v) expect(r.exact, v).toBe(v);
        }
      });
    }
  }

  it('a StatStrip cell grows with its figure up to 22rem, then wraps', () => {
    const maxInner = 22 * 16 - 32;
    for (const v of LARGE) expectFits(chooseDisplay(v, { availablePx: maxInner, ...FIT_RANGES.stat }), maxInner, FIT_RANGES.stat.minFontPx, v);
  });

  it('keeps the default size when the figure fits (compact default, not shrunk for nothing)', () => {
    const r = chooseDisplay('₹8,40,000', { availablePx: 140, ...FIT_RANGES.stat });
    expect(r).toEqual({ text: '₹8,40,000', fontPx: 18, exact: null, wrap: false, missing: false });
  });

  it('steps the size down before compacting, and compacts before wrapping', () => {
    const total = money(869937906.77);
    const smaller = chooseDisplay(total, { availablePx: estimateTextWidth(total, 15), ...FIT_RANGES.stat });
    expect(smaller.text).toBe(total);
    expect(smaller.fontPx).toBeLessThan(18);
    const compact = chooseDisplay(total, { availablePx: 116, ...FIT_RANGES.stat });
    expect(compact.text).toBe('₹86.99 Cr');
    expect(compact.exact).toBe(total);
    expect(compact.wrap).toBe(false);
  });

  it('a missing value shows "—", never 0', () => {
    for (const v of [null, undefined, '', '   ']) {
      const r = chooseDisplay(v, { availablePx: 116, ...FIT_RANGES.stat });
      expect(r.text).toBe(MISSING_VALUE);
      expect(r.missing).toBe(true);
    }
    const tile = renderToStaticMarkup(createElement(StatTile, { label: 'Total PO Value', value: null }));
    expect(tile).toContain('—');
    expect(tile).toContain('Not available');
    expect(tile).not.toMatch(/>0</);
    const strip = renderToStaticMarkup(createElement(StatStrip, { items: [{ label: 'Pending', value: null }] }));
    expect(strip).toContain('—');
    const kpi = renderToStaticMarkup(createElement(KpiCard, {
      metric: {
        key: 'po_value', label: 'PO value', description: 'd', formula: 'f', unit: 'currency', source: 's', drilldown: '',
        value: null as unknown as string,
      },
    }));
    expect(kpi).toContain('—');
    expect(kpi).not.toContain('₹0');
  });

  it('compacts formatted figures in Indian scale, keeping the sign and the rupee', () => {
    expect(compactOf('₹86,99,37,906.77')).toBe('₹86.99 Cr');
    expect(compactOf('₹-12,34,567.89')).toBe('-₹12.35 L');
    expect(compactOf('2,04,20,251.079')).toBe('2.04 Cr');
    expect(compactOf('31,01,700')).toBe('31.02 L');
    expect(compactOf('15 Oct 2026')).toBeNull();
    expect(compactOf('₹100000.00 Cr')).toBeNull();
    expect(compactOf('840')).toBeNull();
  });

  it('a long label wraps, and every character is kept', () => {
    const label = 'Pending value of issued purchase orders awaiting receipt from suppliers this month';
    expect(label.length).toBeGreaterThanOrEqual(80);
    for (const avail of [100, 116, 176]) {
      const lines = wrapLines(label, avail, 12);
      expect(lines.length).toBeGreaterThan(1);
      for (const l of lines) expect(estimateTextWidth(l, 12), l).toBeLessThanOrEqual(avail);
      expect(lines.join('').replace(/\s/g, '')).toBe(label.replace(/\s/g, ''));
    }
    const unbroken = 'X'.repeat(40);
    for (const l of wrapLines(unbroken, 100, 12)) expect(estimateTextWidth(l, 12)).toBeLessThanOrEqual(100);
  });
});

describe('the card styles never clip', () => {
  // Read from disk: vitest replaces CSS imports (even ?raw) with an empty module.
  const fs = (globalThis as unknown as { process: { getBuiltinModule(id: string): unknown } }).process
    .getBuiltinModule('node:fs') as { readFileSync(path: URL, encoding: 'utf8'): string };
  const baseCss = fs.readFileSync(new URL('../styles/base.css', import.meta.url), 'utf8');
  const css = baseCss.replace(/\r\n/g, '\n');
  const stats = css.slice(css.indexOf('STATS (spec §3.4)'), css.indexOf('FEEDBACK & STATES'));

  it('no ellipsis, line clamp or hidden overflow on any KPI or stat rule', () => {
    expect(stats.length).toBeGreaterThan(500);
    expect(stats).not.toMatch(/text-overflow:\s*ellipsis/);
    expect(stats).not.toMatch(/line-clamp/);
    expect(stats).not.toMatch(/overflow:\s*hidden/);
  });

  it('strip cells grow with their figure; tile grids never exceed their container', () => {
    expect(stats).toMatch(/\.stat-strip > \* \{ flex: 1 0 auto; min-width: 132px; max-width: 22rem; \}/);
    expect(stats).toMatch(/\.stat-grid \{[^}]*minmax\(min\(100%, var\(--tile-min, 168px\)\), 1fr\)/);
    expect(stats).toMatch(/\.filter-tiles \{[^}]*minmax\(min\(100%, 150px\), 1fr\)/);
  });
});
