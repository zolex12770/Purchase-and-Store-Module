/**
 * Currencies (owner directive 8-Dec-2026, migration 150).
 *
 * The ONE list the web client offers for a supplier's currency, an order currency and an admin's exchange
 * rate: every current ISO 4217 currency a country or a currency union issues, with its name. The server
 * accepts exactly these codes (backend/src/domain/currencies.ts; both sides' tests check the count).
 *
 * Money stays in INR wherever it is stored. An exchange rate is INR for one unit of the currency
 * ("1 USD = ₹95.00"); a foreign-currency purchase order keeps the rate it was created with, and the
 * figures in its currency are the INR figures divided by that rate.
 */
import { formatIndian } from './format';

export interface Currency {
  code: string;
  name: string;
}

/** The ERP's own currency: every stored amount is in it. */
export const BASE_CURRENCY = 'INR';

export const CURRENCIES: readonly Currency[] = [
  { code: 'AED', name: 'UAE Dirham' },
  { code: 'AFN', name: 'Afghan Afghani' },
  { code: 'ALL', name: 'Albanian Lek' },
  { code: 'AMD', name: 'Armenian Dram' },
  { code: 'AOA', name: 'Angolan Kwanza' },
  { code: 'ARS', name: 'Argentine Peso' },
  { code: 'AUD', name: 'Australian Dollar' },
  { code: 'AWG', name: 'Aruban Florin' },
  { code: 'AZN', name: 'Azerbaijani Manat' },
  { code: 'BAM', name: 'Bosnia and Herzegovina Convertible Mark' },
  { code: 'BBD', name: 'Barbados Dollar' },
  { code: 'BDT', name: 'Bangladeshi Taka' },
  { code: 'BHD', name: 'Bahraini Dinar' },
  { code: 'BIF', name: 'Burundian Franc' },
  { code: 'BMD', name: 'Bermudian Dollar' },
  { code: 'BND', name: 'Brunei Dollar' },
  { code: 'BOB', name: 'Bolivian Boliviano' },
  { code: 'BRL', name: 'Brazilian Real' },
  { code: 'BSD', name: 'Bahamian Dollar' },
  { code: 'BTN', name: 'Bhutanese Ngultrum' },
  { code: 'BWP', name: 'Botswana Pula' },
  { code: 'BYN', name: 'Belarusian Ruble' },
  { code: 'BZD', name: 'Belize Dollar' },
  { code: 'CAD', name: 'Canadian Dollar' },
  { code: 'CDF', name: 'Congolese Franc' },
  { code: 'CHF', name: 'Swiss Franc' },
  { code: 'CLP', name: 'Chilean Peso' },
  { code: 'CNY', name: 'Chinese Yuan Renminbi' },
  { code: 'COP', name: 'Colombian Peso' },
  { code: 'CRC', name: 'Costa Rican Colon' },
  { code: 'CUP', name: 'Cuban Peso' },
  { code: 'CVE', name: 'Cape Verdean Escudo' },
  { code: 'CZK', name: 'Czech Koruna' },
  { code: 'DJF', name: 'Djiboutian Franc' },
  { code: 'DKK', name: 'Danish Krone' },
  { code: 'DOP', name: 'Dominican Peso' },
  { code: 'DZD', name: 'Algerian Dinar' },
  { code: 'EGP', name: 'Egyptian Pound' },
  { code: 'ERN', name: 'Eritrean Nakfa' },
  { code: 'ETB', name: 'Ethiopian Birr' },
  { code: 'EUR', name: 'Euro' },
  { code: 'FJD', name: 'Fiji Dollar' },
  { code: 'FKP', name: 'Falkland Islands Pound' },
  { code: 'GBP', name: 'Pound Sterling' },
  { code: 'GEL', name: 'Georgian Lari' },
  { code: 'GHS', name: 'Ghanaian Cedi' },
  { code: 'GIP', name: 'Gibraltar Pound' },
  { code: 'GMD', name: 'Gambian Dalasi' },
  { code: 'GNF', name: 'Guinean Franc' },
  { code: 'GTQ', name: 'Guatemalan Quetzal' },
  { code: 'GYD', name: 'Guyanese Dollar' },
  { code: 'HKD', name: 'Hong Kong Dollar' },
  { code: 'HNL', name: 'Honduran Lempira' },
  { code: 'HTG', name: 'Haitian Gourde' },
  { code: 'HUF', name: 'Hungarian Forint' },
  { code: 'IDR', name: 'Indonesian Rupiah' },
  { code: 'ILS', name: 'Israeli New Shekel' },
  { code: 'INR', name: 'Indian Rupee' },
  { code: 'IQD', name: 'Iraqi Dinar' },
  { code: 'IRR', name: 'Iranian Rial' },
  { code: 'ISK', name: 'Icelandic Krona' },
  { code: 'JMD', name: 'Jamaican Dollar' },
  { code: 'JOD', name: 'Jordanian Dinar' },
  { code: 'JPY', name: 'Japanese Yen' },
  { code: 'KES', name: 'Kenyan Shilling' },
  { code: 'KGS', name: 'Kyrgyzstani Som' },
  { code: 'KHR', name: 'Cambodian Riel' },
  { code: 'KMF', name: 'Comorian Franc' },
  { code: 'KPW', name: 'North Korean Won' },
  { code: 'KRW', name: 'South Korean Won' },
  { code: 'KWD', name: 'Kuwaiti Dinar' },
  { code: 'KYD', name: 'Cayman Islands Dollar' },
  { code: 'KZT', name: 'Kazakhstani Tenge' },
  { code: 'LAK', name: 'Lao Kip' },
  { code: 'LBP', name: 'Lebanese Pound' },
  { code: 'LKR', name: 'Sri Lankan Rupee' },
  { code: 'LRD', name: 'Liberian Dollar' },
  { code: 'LSL', name: 'Lesotho Loti' },
  { code: 'LYD', name: 'Libyan Dinar' },
  { code: 'MAD', name: 'Moroccan Dirham' },
  { code: 'MDL', name: 'Moldovan Leu' },
  { code: 'MGA', name: 'Malagasy Ariary' },
  { code: 'MKD', name: 'Macedonian Denar' },
  { code: 'MMK', name: 'Myanmar Kyat' },
  { code: 'MNT', name: 'Mongolian Tugrik' },
  { code: 'MOP', name: 'Macanese Pataca' },
  { code: 'MRU', name: 'Mauritanian Ouguiya' },
  { code: 'MUR', name: 'Mauritian Rupee' },
  { code: 'MVR', name: 'Maldivian Rufiyaa' },
  { code: 'MWK', name: 'Malawian Kwacha' },
  { code: 'MXN', name: 'Mexican Peso' },
  { code: 'MYR', name: 'Malaysian Ringgit' },
  { code: 'MZN', name: 'Mozambican Metical' },
  { code: 'NAD', name: 'Namibian Dollar' },
  { code: 'NGN', name: 'Nigerian Naira' },
  { code: 'NIO', name: 'Nicaraguan Cordoba' },
  { code: 'NOK', name: 'Norwegian Krone' },
  { code: 'NPR', name: 'Nepalese Rupee' },
  { code: 'NZD', name: 'New Zealand Dollar' },
  { code: 'OMR', name: 'Omani Rial' },
  { code: 'PAB', name: 'Panamanian Balboa' },
  { code: 'PEN', name: 'Peruvian Sol' },
  { code: 'PGK', name: 'Papua New Guinean Kina' },
  { code: 'PHP', name: 'Philippine Peso' },
  { code: 'PKR', name: 'Pakistani Rupee' },
  { code: 'PLN', name: 'Polish Zloty' },
  { code: 'PYG', name: 'Paraguayan Guarani' },
  { code: 'QAR', name: 'Qatari Riyal' },
  { code: 'RON', name: 'Romanian Leu' },
  { code: 'RSD', name: 'Serbian Dinar' },
  { code: 'RUB', name: 'Russian Ruble' },
  { code: 'RWF', name: 'Rwandan Franc' },
  { code: 'SAR', name: 'Saudi Riyal' },
  { code: 'SBD', name: 'Solomon Islands Dollar' },
  { code: 'SCR', name: 'Seychellois Rupee' },
  { code: 'SDG', name: 'Sudanese Pound' },
  { code: 'SEK', name: 'Swedish Krona' },
  { code: 'SGD', name: 'Singapore Dollar' },
  { code: 'SHP', name: 'Saint Helena Pound' },
  { code: 'SLE', name: 'Sierra Leonean Leone' },
  { code: 'SOS', name: 'Somali Shilling' },
  { code: 'SRD', name: 'Surinamese Dollar' },
  { code: 'SSP', name: 'South Sudanese Pound' },
  { code: 'STN', name: 'Sao Tome and Principe Dobra' },
  { code: 'SVC', name: 'Salvadoran Colon' },
  { code: 'SYP', name: 'Syrian Pound' },
  { code: 'SZL', name: 'Eswatini Lilangeni' },
  { code: 'THB', name: 'Thai Baht' },
  { code: 'TJS', name: 'Tajikistani Somoni' },
  { code: 'TMT', name: 'Turkmenistan Manat' },
  { code: 'TND', name: 'Tunisian Dinar' },
  { code: 'TOP', name: 'Tongan Paanga' },
  { code: 'TRY', name: 'Turkish Lira' },
  { code: 'TTD', name: 'Trinidad and Tobago Dollar' },
  { code: 'TWD', name: 'New Taiwan Dollar' },
  { code: 'TZS', name: 'Tanzanian Shilling' },
  { code: 'UAH', name: 'Ukrainian Hryvnia' },
  { code: 'UGX', name: 'Ugandan Shilling' },
  { code: 'USD', name: 'US Dollar' },
  { code: 'UYU', name: 'Uruguayan Peso' },
  { code: 'UZS', name: 'Uzbekistani Som' },
  { code: 'VED', name: 'Venezuelan Bolivar Digital' },
  { code: 'VES', name: 'Venezuelan Bolivar Soberano' },
  { code: 'VND', name: 'Vietnamese Dong' },
  { code: 'VUV', name: 'Vanuatu Vatu' },
  { code: 'WST', name: 'Samoan Tala' },
  { code: 'XAF', name: 'Central African CFA Franc' },
  { code: 'XCD', name: 'East Caribbean Dollar' },
  { code: 'XCG', name: 'Caribbean Guilder' },
  { code: 'XOF', name: 'West African CFA Franc' },
  { code: 'XPF', name: 'CFP Franc' },
  { code: 'YER', name: 'Yemeni Rial' },
  { code: 'ZAR', name: 'South African Rand' },
  { code: 'ZMW', name: 'Zambian Kwacha' },
  { code: 'ZWG', name: 'Zimbabwe Gold' },
];

const BY_CODE = new Map(CURRENCIES.map((c) => [c.code, c]));

/** A currency code as typed or stored, compared in capitals ('' for nothing). */
export function normalizeCurrencyCode(raw: unknown): string {
  return raw == null ? '' : String(raw).trim().toUpperCase();
}

export function isIsoCurrency(code: unknown): boolean {
  return BY_CODE.has(normalizeCurrencyCode(code));
}

/** "USD - US Dollar"; a code the list does not have, as it is. */
export function currencyLabel(code: unknown): string {
  const c = normalizeCurrencyCode(code);
  const known = BY_CODE.get(c);
  return known ? `${known.code} - ${known.name}` : String(code ?? '').trim();
}

/**
 * The options of a currency dropdown: INR first, then every currency by code. A stored value the list does
 * not have (an older free-text currency) is offered too, marked, so an unrelated edit keeps it.
 */
export function currencyOptions(current?: string | null): { value: string; label: string }[] {
  const options = [
    { value: BASE_CURRENCY, label: currencyLabel(BASE_CURRENCY) },
    ...CURRENCIES.filter((c) => c.code !== BASE_CURRENCY).map((c) => ({ value: c.code, label: `${c.code} - ${c.name}` })),
  ];
  const kept = String(current ?? '').trim();
  if (kept && !isIsoCurrency(kept)) options.unshift({ value: kept, label: `${kept} (current, not a currency code)` });
  return options;
}

/** The order currency a supplier's currency gives a new purchase order: its ISO code, else INR. */
export function defaultOrderCurrency(supplierCurrency: unknown): string {
  const c = normalizeCurrencyCode(supplierCurrency);
  return isIsoCurrency(c) ? c : BASE_CURRENCY;
}

/* ── Exchange rates and conversion ───────────────────────────────────────── */

/** Decimals an exchange rate keeps (NUMERIC(18,6)); a PO line's INR rate keeps 4 (the database's RATE_DP). */
export const EXCHANGE_RATE_DP = 6;
export const LINE_RATE_DP = 4;

/** `n` rounded half away from zero to `dp` decimals, without binary-float surprises (1.005 -> 1.01). */
export function roundTo(n: number, dp: number): number {
  if (!Number.isFinite(n) || n === 0) return n;
  const sign = n < 0 ? -1 : 1;
  // Shift the decimal point in the number's text, not by multiplying: 1.005 * 100 is 100.49999999999999.
  const [mantissa, exp = '0'] = Math.abs(n).toExponential().split('e');
  const rounded = Math.round(Number(`${mantissa}e${Number(exp) + dp}`));
  const [m2, e2 = '0'] = rounded.toExponential().split('e');
  return sign * Number(`${m2}e${Number(e2) - dp}`);
}

/** A usable exchange rate (INR for one unit, greater than 0), else null. */
export function rateValue(rate: unknown): number | null {
  if (rate == null || rate === '') return null;
  const r = Number(rate);
  return Number.isFinite(r) && r > 0 ? r : null;
}

/** "95.25" for 95.250000: two decimals at least, then only the ones that are not 0 (up to 6). */
export function formatExchangeRate(rate: unknown): string {
  const r = Number(rate);
  if (!Number.isFinite(r)) return String(rate ?? '');
  const [whole, frac = ''] = r.toFixed(EXCHANGE_RATE_DP).split('.');
  const kept = frac.replace(/0+$/, '');
  return `${whole}.${kept.length >= 2 ? kept : kept.padEnd(2, '0')}`;
}

/** "1 USD = ₹95.25": how the screens state a rate. */
export function rateLabel(code: string, rate: unknown): string {
  return `1 ${code} = ₹${formatExchangeRate(rate)}`;
}

/** An INR amount in the order currency: INR divided by the rate, 2 decimals; null without a usable rate. */
export function toForeignAmount(inr: unknown, rate: unknown): number | null {
  const r = rateValue(rate);
  const a = Number(inr);
  if (r == null || !Number.isFinite(a)) return null;
  return roundTo(a / r, 2);
}

/** "USD 1,052.63" (international grouping); '' without an amount. */
export function formatForeign(amount: number | null | undefined, code: string): string {
  if (amount == null || !Number.isFinite(amount)) return '';
  const negative = amount < 0;
  const [whole, frac] = Math.abs(amount).toFixed(2).split('.');
  const grouped = (whole ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${code} ${negative ? '-' : ''}${grouped}.${frac}`;
}

/** An INR amount stated in the order currency ("USD 1,052.63"); '' for INR or without a usable rate. */
export function foreignText(inr: unknown, code: string, rate: unknown): string {
  if (!code || code === BASE_CURRENCY) return '';
  return formatForeign(toForeignAmount(inr, rate), code);
}

/** A number as the text a rate box holds: at most `dp` decimals, no trailing zeros ("190", "9.5238"). */
function rateText(n: number, dp: number): string {
  if (!Number.isFinite(n)) return '';
  return String(roundTo(n, dp));
}

/**
 * The INR rate a line saves (4 decimals) for a rate typed in the order currency: foreign × exchange rate.
 * '' while the typed rate is blank or not a number.
 */
export function inrRateFromForeign(foreignRate: string, rate: unknown): string {
  const r = rateValue(rate);
  const t = foreignRate.trim();
  if (r == null || t === '' || !Number.isFinite(Number(t))) return '';
  return rateText(Number(t) * r, LINE_RATE_DP);
}

/** A line's rate in the order currency (4 decimals) for its INR rate: INR ÷ exchange rate. '' when blank. */
export function foreignRateFromInr(inrRate: string, rate: unknown): string {
  const r = rateValue(rate);
  const t = inrRate.trim();
  if (r == null || t === '' || !Number.isFinite(Number(t))) return '';
  return rateText(Number(t) / r, LINE_RATE_DP);
}

/** The INR amount in Indian grouping, for messages next to a foreign figure ("₹1,00,000.00"). */
export function inrText(inr: unknown): string {
  return `₹${formatIndian(Number(inr) || 0, 2)}`;
}
