import { describe, it, expect } from 'vitest';
import { defaultGstPctOf, lineGstFor } from './poCalc';

// Owner P0 (2026-12-01): a PO line's GST entered as 0 % was saved at 18 %, and the form showed a
// total without GST for lines the server saved with it.
describe('a PO line\'s GST before it is saved', () => {
  it('reads the default GST setting as the server does', () => {
    expect(defaultGstPctOf('"12"')).toBe(12);
    expect(defaultGstPctOf(5)).toBe(5);
    expect(defaultGstPctOf(undefined)).toBe(18);
    expect(defaultGstPctOf('abc')).toBe(18);
    expect(defaultGstPctOf(140)).toBe(18);
  });

  it('starts from the item\'s own GST when above 0, else from the default', () => {
    expect(lineGstFor('18.00', 12)).toEqual({ gstPct: '18', gstSource: 'ITEM_MASTER' });
    expect(lineGstFor(5, 12)).toEqual({ gstPct: '5', gstSource: 'ITEM_MASTER' });
    expect(lineGstFor('0', 12)).toEqual({ gstPct: '12', gstSource: 'SUPPORT_MASTER' });
    expect(lineGstFor(null, 18)).toEqual({ gstPct: '18', gstSource: 'SUPPORT_MASTER' });
  });
});
