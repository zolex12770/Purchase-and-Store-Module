import { describe, expect, it } from 'vitest';
import {
  BASE_CURRENCY, CURRENCIES, currencyOptions, defaultOrderCurrency, foreignRateFromInr, foreignText,
  inrRateFromForeign, isIsoCurrency, rateLabel, toForeignAmount,
} from './currencies';
import { vendorsFromUrs, vendorsProblem } from './poVendors';

describe('currencies & conversion helpers', () => {
  it('offers INR first and includes all ISO currencies', () => {
    expect(isIsoCurrency('USD')).toBe(true);
    expect(isIsoCurrency('EUR')).toBe(true);
    expect(isIsoCurrency('INR')).toBe(true);
    expect(isIsoCurrency('XYZ')).toBe(false);
    const opts = currencyOptions();
    expect(opts[0]?.value).toBe(BASE_CURRENCY);
    expect(opts.length).toBe(CURRENCIES.length);
  });

  it('preserves unknown legacy supplier currency in options and defaults new PO to INR', () => {
    const opts = currencyOptions('LEGACY');
    expect(opts[0]?.value).toBe('LEGACY');
    expect(defaultOrderCurrency('usd')).toBe('USD');
    expect(defaultOrderCurrency('LEGACY')).toBe('INR');
  });

  it('converts INR <-> foreign currency accurately without floating point drift', () => {
    expect(toForeignAmount(9500, '95')).toBe(100);
    expect(foreignText(9500, 'USD', '95')).toBe('USD 100.00');
    expect(foreignText(9500, 'INR', '95')).toBe('');
    expect(inrRateFromForeign('10.5', '95')).toBe('997.5');
    expect(foreignRateFromInr('997.5', '95')).toBe('10.5');
    expect(rateLabel('USD', '95.250000')).toBe('1 USD = ₹95.25');
  });

  it('prefills vendors from URS and prevents Vendor 1 == Vendor 2', () => {
    const pre = vendorsFromUrs([{
      urs_supplier1_id: 10, urs_supplier1_name: 'Alpha',
      urs_supplier2_id: 20, urs_supplier2_name: 'Beta',
      urs_final_supplier_id: 10, urs_final_supplier_name: 'Alpha',
    }]);
    expect(pre.vendor1?.id).toBe(10);
    expect(pre.vendor2?.id).toBe(20);
    expect(pre.finalVendor?.id).toBe(10);
    expect(vendorsProblem(pre)).toBeNull();
    expect(vendorsProblem({ ...pre, vendor2: pre.vendor1 })).not.toBeNull();
  });
});
