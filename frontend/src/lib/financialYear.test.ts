import { describe, it, expect } from 'vitest';
import {
  isFinancialYearLabel, financialYearOf, fyLabel, withFy, fyOptions, indentPendingLinesHref,
} from './financialYear';
import { pendingLinesParams, PENDING_SORT_KEYS } from './indentLines';
import { qs } from './api';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FyBadge } from '../components/FyBadge';

const SOURCES = import.meta.glob<string>(
  ['../pages/**/*.tsx', '../components/FilterBar.tsx', '../layout/AppShell.tsx', './useFilters.ts'],
  { query: '?raw', import: 'default', eager: true },
);
const src = (rel: string): string => {
  const text = SOURCES[rel];
  if (text === undefined) throw new Error(`source ${rel} not loaded`);
  return text;
};

describe('financial year helpers (p8: numbers restart every 1 April)', () => {
  it('labels and validates FYs', () => {
    expect(isFinancialYearLabel('2026-27')).toBe(true);
    expect(isFinancialYearLabel('2099-00')).toBe(true);
    for (const bad of ['2026-28', '2026', 'FY 2026-27', '', null, undefined]) expect(isFinancialYearLabel(bad)).toBe(false);
    expect(financialYearOf('2026-02-25')).toBe('2025-26');
    expect(financialYearOf('2026-11-13')).toBe('2026-27');
    expect(financialYearOf('2027-03-31')).toBe('2026-27');
    expect(financialYearOf('2027-04-01')).toBe('2027-28');
    expect(financialYearOf('not a date')).toBeNull();
  });

  it('shows the FY next to the number, never invents one', () => {
    expect(fyLabel('2026-27')).toBe('FY 2026-27');
    expect(fyLabel(null)).toBe('');
    expect(withFy('Z/RM/00275', '2026-27')).toBe('Z/RM/00275 · FY 2026-27');
    expect(withFy('Z/RM/00275', '2025-26')).toBe('Z/RM/00275 · FY 2025-26');
    expect(withFy('Z/RM/00275', null)).toBe('Z/RM/00275');
  });

  it('builds the FY filter options newest first, de-duplicated, malformed dropped', () => {
    expect(fyOptions(['2025-26', '2026-27', '2025-26', 'bad', null])).toEqual([
      { value: '2026-27', label: 'FY 2026-27' },
      { value: '2025-26', label: 'FY 2025-26' },
    ]);
    expect(fyOptions(undefined)).toEqual([]);
  });

  it('links the indent page to its HOD lines by id, not by number', () => {
    expect(indentPendingLinesHref(4512)).toBe('/indents/pending-lines?view=PENDING_HOD&indentId=4512');
    // IndentDetail uses it; no screen navigates by an indent / PO / GRN number any more.
    expect(src('../pages/indent/IndentDetail.tsx')).toContain('indentPendingLinesHref(data.id)');
    for (const page of ['../pages/indent/IndentDetail.tsx', '../pages/indent/IndentPendingLines.tsx', '../pages/po/PoDetail.tsx', '../pages/grn/GrnDetail.tsx']) {
      expect(src(page), page).not.toMatch(/[?&](indentNo|poNo|grnNo)=\$\{/);
    }
  });
});

describe('FY on the lists (column, filter, badge)', () => {
  it('the pending-lines query carries the indent id and the FY filter', () => {
    const p = pendingLinesParams({ indentId: '4512', fy: ['2025-26', '2026-27'], page: 1, pageSize: 50 });
    expect(p).toMatchObject({ indentId: '4512', fy: '2025-26,2026-27' });
    expect(qs(pendingLinesParams({ fy: ['2026-27'], page: 1, pageSize: 50 }))).toContain('fy=2026-27');
    expect(PENDING_SORT_KEYS).toContain('financialYear');
    expect(pendingLinesParams({ sortBy: 'financialYear', sortDir: 'asc', page: 1, pageSize: 25 })).toMatchObject({ sortBy: 'financialYear' });
  });

  it('Indent / PO / GRN lists and the pending lines register an FY column and the FY filter, and send fy', () => {
    for (const page of ['../pages/indent/IndentList.tsx', '../pages/po/PoList.tsx', '../pages/grn/GrnList.tsx', '../pages/indent/IndentPendingLines.tsx']) {
      const s = src(page);
      expect(s, page).toMatch(/key: 'fy', header: 'FY', sortKey: 'financialYear'/);
      expect(s, page).toMatch(/show=\{\['dateRange', ('docNo', )?'financialYear'/);
      expect(s, page).toContain('financialYearOptions={financialYears.options}');
    }
    for (const page of ['../pages/indent/IndentList.tsx', '../pages/po/PoList.tsx', '../pages/grn/GrnList.tsx']) {
      expect(src(page), page).toContain('fy: filters.fy');
    }
  });

  it('the FilterBar knows the FY dimension (param fy) and useFilters keeps it a list', () => {
    const bar = src('../components/FilterBar.tsx');
    expect(bar).toContain("financialYear: 'fy'");
    expect(bar).toContain("case 'financialYear':");
    expect(src('./useFilters.ts')).toMatch(/'fy',\r?\n\]\);/);
  });

  it('the FY badge reads "FY 2026-27" and renders nothing without an FY', () => {
    const html = renderToStaticMarkup(createElement(FyBadge, { fy: '2026-27' }));
    expect(html).toContain('FY 2026-27');
    expect(html).toContain('title="Financial year 2026-27"');
    expect(renderToStaticMarkup(createElement(FyBadge, { fy: null }))).toBe('');
  });

  it('global search results and detail headers show the FY', () => {
    expect(src('../layout/AppShell.tsx')).toContain('<FyBadge fy={r.financialYear} />');
    expect(src('../pages/indent/IndentDetail.tsx')).toContain('withFy(data.indent_no, data.financial_year)');
    expect(src('../pages/po/PoDetail.tsx')).toContain('withFy(data.po_no, data.financial_year)');
    expect(src('../pages/grn/GrnDetail.tsx')).toContain('withFy(data.grn_no, data.financial_year)');
  });
});
