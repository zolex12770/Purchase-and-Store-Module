/**
 * Amount in words for the PO document: Indian numbering (thousand/lakh/crore) for rupees, and
 * international numbering (thousand/million/billion) for an order printed in a foreign currency.
 */
const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
  'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function twoDigits(n: number): string {
  if (n < 20) return ONES[n] ?? '';
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${TENS[tens]}${ones ? ` ${ONES[ones]}` : ''}`;
}

function threeDigits(n: number): string {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const parts: string[] = [];
  if (hundreds) parts.push(`${ONES[hundreds]} Hundred`);
  if (rest) parts.push(twoDigits(rest));
  return parts.join(' ');
}

/** Converts a non-negative integer (rupees, no decimals) to Indian-numbered words. */
function integerToWords(n: number): string {
  if (n === 0) return 'Zero';
  const crore = Math.floor(n / 10000000);
  const lakh = Math.floor((n % 10000000) / 100000);
  const thousand = Math.floor((n % 100000) / 1000);
  const hundred = n % 1000;

  const parts: string[] = [];
  if (crore) parts.push(`${threeDigits(crore)} Crore`);
  if (lakh) parts.push(`${threeDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${threeDigits(thousand)} Thousand`);
  if (hundred) parts.push(threeDigits(hundred));
  return parts.join(' ');
}

/** `2460.5` -> "Rupees Two Thousand Four Hundred Sixty and Fifty Paise Only" */
export function amountInWords(amount: number): string {
  const value = Math.abs(Math.round(amount * 100)) / 100;
  const rupees = Math.floor(value);
  const paise = Math.round((value - rupees) * 100);

  const rupeeWords = integerToWords(rupees);
  if (paise === 0) return `Rupees ${rupeeWords} Only`;
  return `Rupees ${rupeeWords} and ${integerToWords(paise)} Paise Only`;
}

/** International numbering: 1234567 -> "One Million Two Hundred Thirty Four Thousand Five Hundred Sixty Seven". */
function integerToWordsInternational(n: bigint): string {
  if (n === 0n) return 'Zero';
  const scales = ['', 'Thousand', 'Million', 'Billion', 'Trillion', 'Quadrillion'];
  const parts: string[] = [];
  let rest = n;
  for (let i = 0; rest > 0n && i < scales.length; i += 1) {
    const group = Number(rest % 1000n);
    rest /= 1000n;
    if (group) parts.unshift(`${threeDigits(group)}${scales[i] ? ` ${scales[i]}` : ''}`);
  }
  return parts.join(' ');
}

/** The major and minor unit names (singular, plural) of the common order currencies; null: none printed. */
const CURRENCY_UNITS: Readonly<Record<string, { major: [string, string]; minor: [string, string] | null }>> = {
  USD: { major: ['Dollar', 'Dollars'], minor: ['Cent', 'Cents'] },
  EUR: { major: ['Euro', 'Euros'], minor: ['Cent', 'Cents'] },
  GBP: { major: ['Pound', 'Pounds'], minor: ['Penny', 'Pence'] },
  AED: { major: ['Dirham', 'Dirhams'], minor: ['Fil', 'Fils'] },
  JPY: { major: ['Yen', 'Yen'], minor: null },
  CNY: { major: ['Yuan', 'Yuan'], minor: null },
  SGD: { major: ['Dollar', 'Dollars'], minor: ['Cent', 'Cents'] },
  AUD: { major: ['Dollar', 'Dollars'], minor: ['Cent', 'Cents'] },
  CAD: { major: ['Dollar', 'Dollars'], minor: ['Cent', 'Cents'] },
  CHF: { major: ['Franc', 'Francs'], minor: ['Centime', 'Centimes'] },
};

/**
 * An amount in a foreign currency in words, international numbering, led by the currency code:
 * (12345.5, 'USD') -> "USD Twelve Thousand Three Hundred Forty Five Dollars and Fifty Cents Only".
 * A currency without a minor unit name here (JPY, CNY, or any other code) gives its fraction as
 * "and 50/100"; a code not listed has no unit name after the figure in words.
 */
export function currencyAmountInWords(amount: string | number, currencyCode: string): string {
  const code = currencyCode.trim().toUpperCase();
  const units = CURRENCY_UNITS[code];
  const [whole = '0', frac = ''] = Math.abs(Number(amount)).toFixed(2).split('.');
  const major = BigInt(whole);
  const minor = Number(frac);
  const majorName = units ? ` ${units.major[major === 1n ? 0 : 1]}` : '';
  let fraction = '';
  if (minor > 0) {
    fraction = units?.minor
      ? ` and ${twoDigits(minor)} ${units.minor[minor === 1 ? 0 : 1]}`
      : ` and ${String(minor).padStart(2, '0')}/100`;
  }
  return `${code} ${integerToWordsInternational(major)}${majorName}${fraction} Only`;
}
