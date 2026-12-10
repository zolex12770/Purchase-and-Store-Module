import { describe, it, expect } from 'vitest';
import {
  formatSingleOrCompactTotal, formatUomTotals, formatUomTooltip, isUsableUom,
  resolveCardQtyMetric, resolvePoCardQtyDisplay, resolvePoCardQtyFromFilters, uomBreakdown,
} from './uomFormat';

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

  it('applies consistent category UOM and compact default totals across Indents, GRN and Requisitions', () => {
    const indentRows = [
      { uomId: 4, uom: 'Kilogram', indentQty: '8000', orderedQty: '5000', pendingQty: '3000' },
      { uomId: 1, uom: 'Numbers', indentQty: '2000', orderedQty: '2000', pendingQty: '0' },
      { uomId: 9, uom: 'Litre', indentQty: '1200', orderedQty: '400', pendingQty: '800' },
    ];
    const lookups = {
      ITEM_TYPE: [
        { id: 10, name: 'Raw Material' },
        { id: 11, name: 'Chemical Material' },
        { id: 12, name: 'Electrical Material' },
      ],
    };

    // Default (no filter): clean single compact figure without UOM chip list
    const defIndent = resolveCardQtyMetric('11,200', indentRows, 'indentQty');
    expect(defIndent).toMatchObject({ unit: null, text: '11.2 K' });

    // Raw Material filter -> Kg across Indent, Ordered, Pending
    const rmScope = { filters: { itemTypeId: ['10'] }, lookups };
    expect(resolveCardQtyMetric('11,200', indentRows, 'indentQty', rmScope)).toMatchObject({ unit: 'Kg', text: '8,000' });
    expect(resolveCardQtyMetric('7,400', indentRows, 'orderedQty', rmScope)).toMatchObject({ unit: 'Kg', text: '5,000' });
    expect(resolveCardQtyMetric('3,800', indentRows, 'pendingQty', rmScope)).toMatchObject({ unit: 'Kg', text: '3,000' });

    // Chemical filter -> Ltr across Indent, Ordered, Pending
    const chemScope = { filters: { itemTypeId: ['11'] }, lookups };
    expect(resolveCardQtyMetric('11,200', indentRows, 'indentQty', chemScope)).toMatchObject({ unit: 'Ltr', text: '1,200' });
    expect(resolveCardQtyMetric('3,800', indentRows, 'pendingQty', chemScope)).toMatchObject({ unit: 'Ltr', text: '800' });

    // Other category with 0 Pending retains exact selected UOM (Nos) instead of switching UOM
    const otherScope = { filters: { itemTypeId: ['12'] }, lookups };
    expect(resolveCardQtyMetric('11,200', indentRows, 'indentQty', otherScope)).toMatchObject({ unit: 'Nos', text: '2,000' });
    expect(resolveCardQtyMetric('3,800', indentRows, 'pendingQty', otherScope)).toMatchObject({ unit: 'Nos', text: '0' });

    // Inline summary: compact total for multi-UOM, single unit when only 1 UOM
    expect(formatSingleOrCompactTotal('11200', indentRows, 'indentQty')).toBe('11.2 K');
    expect(formatSingleOrCompactTotal('500', [{ uomId: 9, uom: 'LTR', qty: '500' }], 'qty')).toBe('500 Ltr');
  });
});
