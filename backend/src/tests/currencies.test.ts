/**
 * domain/currencies.ts (owner directive 8-Dec-2026): the ONE list of currency codes the server accepts, and
 * the exchange-rate text an admin may save. frontend/src/lib/currencies.test.ts checks the same count and
 * sample on the web client's list.
 */
import { describe, it, expect } from 'vitest';
import {
  ISO_CURRENCY_CODES, isIsoCurrency, normalizeCurrencyCode, parseExchangeRate, formatExchangeRate, rateSentence,
} from '../domain/currencies.js';

describe('ISO currency codes', () => {
  it('holds every current ISO 4217 currency, no funds, metals or withdrawn codes', () => {
    expect(ISO_CURRENCY_CODES.size).toBe(155);
    for (const code of ['INR', 'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'AED', 'SGD', 'CHF', 'XCG', 'ZWG', 'VED', 'SLE']) {
      expect(isIsoCurrency(code), code).toBe(true);
    }
    for (const code of ['HRK', 'BGN', 'ANG', 'SLL', 'ZWL', 'XAU', 'XDR', 'XXX', 'USN', 'Rs', '', 'INR1']) {
      expect(isIsoCurrency(code), code).toBe(false);
    }
    expect([...ISO_CURRENCY_CODES].every((c) => /^[A-Z]{3}$/.test(c))).toBe(true);
  });

  it('compares codes in capitals, trimmed', () => {
    expect(normalizeCurrencyCode(' usd ')).toBe('USD');
    expect(normalizeCurrencyCode(null)).toBe('');
    expect(isIsoCurrency(' eur')).toBe(true);
  });
});

describe('exchange rate text', () => {
  it('accepts a number greater than 0 with at most 6 decimals, as NUMERIC(18,6) text', () => {
    expect(parseExchangeRate('95')).toEqual({ ok: true, value: '95.000000' });
    expect(parseExchangeRate(95.25)).toEqual({ ok: true, value: '95.250000' });
    expect(parseExchangeRate(' 0.012345 ')).toEqual({ ok: true, value: '0.012345' });
    expect(parseExchangeRate('007.5')).toEqual({ ok: true, value: '7.500000' });
  });

  it('refuses blanks, 0, negatives, other notations and more than 6 decimals', () => {
    for (const raw of ['', '  ', null, undefined, '0', '0.000000', '-1', '1e3', '95,5', 'abc', Number.NaN, Infinity, '1234567890123']) {
      expect(parseExchangeRate(raw).ok, String(raw)).toBe(false);
    }
    const tooFine = parseExchangeRate('1.1234567');
    expect(tooFine.ok).toBe(false);
    if (!tooFine.ok) expect(tooFine.message).toMatch(/at most 6 decimals/);
  });

  it('states a rate as "1 USD = Rs 95.25"', () => {
    expect(formatExchangeRate('95.250000')).toBe('95.25');
    expect(formatExchangeRate('95.000000')).toBe('95.00');
    expect(formatExchangeRate('0.012345')).toBe('0.012345');
    expect(rateSentence('USD', '95.000000')).toBe('1 USD = Rs 95.00');
  });
});
