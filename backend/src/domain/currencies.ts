/**
 * Currencies (owner directive 8-Dec-2026, migration 150).
 *
 * The ONE list of currency codes the server accepts for a supplier's currency, an order currency and an
 * admin's exchange rate: every current ISO 4217 currency a country or a currency union issues (funds,
 * precious metals, test and "no currency" codes are left out, and so are withdrawn ones such as HRK,
 * BGN, ANG, SLL and ZWL). The web client's list with the names is frontend/src/lib/currencies.ts; both
 * hold exactly these codes (each side's test checks the count and the same sample).
 *
 * Money stays in INR wherever it is stored. An exchange rate is "INR for one unit of the currency"
 * (currency_rates.rate_to_inr, purchase_order_headers.exchange_rate), NUMERIC(18,6).
 */

/** The ERP's own currency: every stored amount is in it. */
export const BASE_CURRENCY = 'INR';

export const ISO_CURRENCY_CODES: ReadonlySet<string> = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL', 'BSD', 'BTN', 'BWP', 'BYN', 'BZD',
  'CAD', 'CDF', 'CHF', 'CLP', 'CNY', 'COP', 'CRC', 'CUP', 'CVE', 'CZK',
  'DJF', 'DKK', 'DOP', 'DZD',
  'EGP', 'ERN', 'ETB', 'EUR',
  'FJD', 'FKP',
  'GBP', 'GEL', 'GHS', 'GIP', 'GMD', 'GNF', 'GTQ', 'GYD',
  'HKD', 'HNL', 'HTG', 'HUF',
  'IDR', 'ILS', 'INR', 'IQD', 'IRR', 'ISK',
  'JMD', 'JOD', 'JPY',
  'KES', 'KGS', 'KHR', 'KMF', 'KPW', 'KRW', 'KWD', 'KYD', 'KZT',
  'LAK', 'LBP', 'LKR', 'LRD', 'LSL', 'LYD',
  'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR', 'MVR', 'MWK', 'MXN', 'MYR', 'MZN',
  'NAD', 'NGN', 'NIO', 'NOK', 'NPR', 'NZD',
  'OMR',
  'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG',
  'QAR',
  'RON', 'RSD', 'RUB', 'RWF',
  'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD', 'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN', 'SVC', 'SYP', 'SZL',
  'THB', 'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS',
  'UAH', 'UGX', 'USD', 'UYU', 'UZS',
  'VED', 'VES', 'VND', 'VUV',
  'WST',
  'XAF', 'XCD', 'XCG', 'XOF', 'XPF',
  'YER',
  'ZAR', 'ZMW', 'ZWG',
]);

/** A currency code as typed or stored, compared and saved in capitals ('' for nothing). */
export function normalizeCurrencyCode(raw: unknown): string {
  return raw == null ? '' : String(raw).trim().toUpperCase();
}

export function isIsoCurrency(code: unknown): boolean {
  return ISO_CURRENCY_CODES.has(normalizeCurrencyCode(code));
}

/** Decimals an exchange rate keeps (NUMERIC(18,6)). */
export const EXCHANGE_RATE_DP = 6;

/**
 * An admin's exchange rate (INR for one unit) as the exact text to store: a number greater than 0 with at
 * most 6 decimals and at most 12 whole digits. A JS number is read through its shortest text form, so
 * 95.25 stays 95.25; anything else (blank, negative, 1e-7, '95,5', too many decimals) is refused.
 */
export function parseExchangeRate(raw: unknown): { ok: true; value: string } | { ok: false; message: string } {
  const text = typeof raw === 'number' ? (Number.isFinite(raw) ? String(raw) : '') : typeof raw === 'string' ? raw.trim() : '';
  const fail = (message: string) => ({ ok: false as const, message });
  if (text === '') return fail('Enter the rate: how many rupees one unit of the currency costs (for example 95.25).');
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(text)) {
    return fail(/^\d+\.\d{7,}$/.test(text)
      ? 'The rate can have at most 6 decimals.'
      : 'Enter the rate as a plain number greater than 0, with at most 6 decimals (for example 95.25).');
  }
  if (!(Number(text) > 0)) return fail('The rate must be greater than 0.');
  // Stored and compared as NUMERIC(18,6): 95.25 -> "95.250000".
  const [whole, frac = ''] = text.split('.');
  return { ok: true, value: `${BigInt(whole!).toString()}.${frac.padEnd(EXCHANGE_RATE_DP, '0')}` };
}

/** "95.25" for 95.250000: two decimals at least, then only the ones that are not 0 (up to 6). */
export function formatExchangeRate(rate: unknown): string {
  const n = Number(rate);
  if (!Number.isFinite(n)) return String(rate ?? '');
  const fixed = n.toFixed(EXCHANGE_RATE_DP);
  const [whole, frac = ''] = fixed.split('.');
  const kept = frac.replace(/0+$/, '');
  return `${whole}.${kept.length >= 2 ? kept : kept.padEnd(2, '0')}`;
}

/** "1 USD = Rs 95.25": how messages and the audit trail state a rate. */
export function rateSentence(code: string, rate: unknown): string {
  return `1 ${code} = Rs ${formatExchangeRate(rate)}`;
}
