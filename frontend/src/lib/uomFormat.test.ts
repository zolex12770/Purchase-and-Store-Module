import { describe, it, expect } from 'vitest';
import { formatUomTotals, formatUomTooltip, isUsableUom, uomBreakdown } from './uomFormat';

describe('uomFormat', () => {
  it('formats single and multiple UOM buckets without blending them', () => {
    expect(formatUomTotals([{ uomId: 1, uom: 'NUMBERS', qty: '150' }])).toBe('150 Nos');
    expect(
      formatUomTotals([
        { uomId: 1, uom: 'NOS', qty: '150' },
        { uomId: 2, uom: 'KILOGRAM', qty: '42.5' },
      ]),
    ).toBe('150 Nos · 42.5 Kg');
  });

  it('shows all non-zero UOMs clearly without +N more truncation and keeps structured breakdown', () => {
    const rows = [
      { uomId: 1, uom: 'NOS', qty: '1200' },
      { uomId: 2, uom: 'KG', qty: '85' },
      { uomId: 3, uom: 'MTR', qty: '40' },
      { uomId: 4, uom: 'LTR', qty: '0' },
    ];
    expect(formatUomTotals(rows, 'qty')).toBe('1,200 Nos · 85 Kg · 40 Mtr');
    expect(formatUomTotals(rows, 'qty')).not.toContain('more');
    expect(formatUomTooltip(rows, 'qty')).toBe('1,200 Nos · 85 Kg · 40 Mtr');
    expect(uomBreakdown(rows, 'qty').map((e) => `${e.formatted} ${e.unit}`)).toEqual(['1,200 Nos', '85 Kg', '40 Mtr']);
  });

  it('supports named measures and compact formatting', () => {
    const rows = [{ uomId: 1, uom: 'PCS', pendingQty: '12500' }];
    expect(formatUomTotals(rows, 'pendingQty', { compact: true })).toBe('12.5 K Pcs');
    expect(formatUomTotals([], 'pendingQty', { fallback: '—' })).toBe('—');
  });

  it('filters spreadsheet junk out of UOM picker options', () => {
    expect(isUsableUom('NOS')).toBe(true);
    expect(isUsableUom('SQ. MTR')).toBe(true);
    expect(isUsableUom('#REF!')).toBe(false);
    expect(isUsableUom('09-01-00')).toBe(false);
    expect(isUsableUom('12')).toBe(false);
    expect(isUsableUom('')).toBe(false);
  });
});
