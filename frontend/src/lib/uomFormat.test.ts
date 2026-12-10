import { describe, it, expect } from 'vitest';
import { formatUomTotals, formatUomTooltip, isUsableUom, resolvePoCardQtyDisplay, resolvePoCardQtyFromFilters, uomBreakdown } from './uomFormat';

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

  it('shows ONE compact total without multi-UOM list by default on PO cards', () => {
    const res = resolvePoCardQtyDisplay({
      totalPoQty: '234567',
      totalReceivedQty: '198000',
      totalPendingQty: '36567',
      byUom: [
        { uomId: 1, uom: 'NUMBERS', poQty: '100000', receivedQty: '90000', pendingQty: '10000' },
        { uomId: 4, uom: 'Kilogram', poQty: '120000', receivedQty: '100000', pendingQty: '20000' },
        { uomId: 9, uom: 'Litre', poQty: '14567', receivedQty: '8000', pendingQty: '6567' },
        { uomId: 99, uom: '#REF!', poQty: '50', receivedQty: '0', pendingQty: '50' },
      ],
    });
    expect(res.selectedUnit).toBeNull();
    expect(res.ordered.text).toBe('2.35 L');
    expect(res.received.text).toBe('1.98 L');
    expect(res.pending.text).toBe('36.6 K');
  });

  it('dynamically picks KG for Raw Material, LTR for Chemical Material, and consistent UOM across all 3 PO cards', () => {
    const totals = {
      totalPoQty: '15000',
      totalReceivedQty: '12000',
      totalPendingQty: '3000',
      byUom: [
        { uomId: 1, uom: 'NUMBERS', poQty: '10000', receivedQty: '9000', pendingQty: '1000' },
        { uomId: 4, uom: 'Kilogram', poQty: '3500', receivedQty: '2000', pendingQty: '1500' },
        { uomId: 9, uom: 'Litre', poQty: '1500', receivedQty: '1000', pendingQty: '500' },
      ],
    };
    const lookups = {
      ITEM_TYPE: [
        { id: 47676, code: 'RAW_MAT', name: 'Raw Material' },
        { id: 47674, code: 'CHEM', name: 'Chemical Material' },
        { id: 47686, code: 'ELEC', name: 'Electrical Material' },
      ],
    };

    const rm = resolvePoCardQtyFromFilters(totals, { itemTypeId: ['47676'] }, lookups);
    expect(rm.selectedUnit).toBe('Kg');
    expect(rm.ordered).toMatchObject({ raw: 3500, text: '3,500', unit: 'Kg' });
    expect(rm.received).toMatchObject({ raw: 2000, text: '2,000', unit: 'Kg' });
    expect(rm.pending).toMatchObject({ raw: 1500, text: '1,500', unit: 'Kg' });

    const chem = resolvePoCardQtyFromFilters(totals, { itemTypeId: ['47674'] }, lookups);
    expect(chem.selectedUnit).toBe('Ltr');
    expect(chem.ordered).toMatchObject({ raw: 1500, text: '1,500', unit: 'Ltr' });
    expect(chem.received).toMatchObject({ raw: 1000, text: '1,000', unit: 'Ltr' });
    expect(chem.pending).toMatchObject({ raw: 500, text: '500', unit: 'Ltr' });

    const elec = resolvePoCardQtyFromFilters(totals, { itemTypeId: ['47686'] }, lookups);
    expect(elec.selectedUnit).toBe('Nos');
    expect(elec.ordered).toMatchObject({ raw: 10000, text: '10,000', unit: 'Nos' });
    expect(elec.received).toMatchObject({ raw: 9000, text: '9,000', unit: 'Nos' });
    expect(elec.pending).toMatchObject({ raw: 1000, text: '1,000', unit: 'Nos' });
  });

  it('keeps the same selected UOM even when Received or Pending quantity is 0', () => {
    const res = resolvePoCardQtyFromFilters(
      {
        totalPoQty: '500',
        totalReceivedQty: '500',
        totalPendingQty: '0',
        byUom: [{ uomId: 9, uom: 'LTR', poQty: '500', receivedQty: '500', pendingQty: '0' }],
      },
      { itemTypeId: ['47674'] },
      { ITEM_TYPE: [{ id: 47674, name: 'Chemicals' }] },
    );
    expect(res.selectedUnit).toBe('Ltr');
    expect(res.ordered.exact).toBe('500 Ltr');
    expect(res.received.exact).toBe('500 Ltr');
    expect(res.pending.exact).toBe('0 Ltr');
  });
});
