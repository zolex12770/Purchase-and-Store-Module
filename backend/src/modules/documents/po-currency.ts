/**
 * The currency a purchase order is printed in (owner directive 8-Dec-2026, migration 150).
 *
 * Money is stored in INR everywhere (lines, charges, taxes, totals, Google Sheets). A PO in a foreign
 * currency keeps the exchange rate fixed when it was created (purchase_order_headers.exchange_rate =
 * INR for one unit of its currency). Its print, PDF and Excel copy show every money figure in that
 * currency: each INR part (a line's rate and amount, a charge, a tax) divided by the rate, amounts
 * rounded to 2 decimals, and every total added up from those converted parts, so the printed figures
 * add up. Without a snapshot (an INR PO, or one created before order currencies had rates) the PO
 * prints in INR exactly as stored.
 */
import Decimal from 'decimal.js';
import { formatIndian } from '../../domain/money.js';

export interface PoPrintCurrency {
  /** The currency every printed money figure is in. */
  code: string;
  /** INR for one unit of `code`; null when the figures are printed in INR, as stored. */
  rate: Decimal | null;
}

export const INR_PRINT: Readonly<PoPrintCurrency> = Object.freeze({ code: 'INR', rate: null });

/** The print currency of a PO: its own currency at its snapshot rate, or INR when it has no snapshot. */
export function poPrintCurrency(currencyCode: unknown, exchangeRate: unknown): PoPrintCurrency {
  const code = typeof currencyCode === 'string' ? currencyCode.trim().toUpperCase() : '';
  if (!code || code === 'INR' || exchangeRate == null || String(exchangeRate).trim() === '') return INR_PRINT;
  let rate: Decimal;
  try {
    rate = new Decimal(String(exchangeRate).trim());
  } catch {
    return INR_PRINT;
  }
  return rate.isFinite() && rate.gt(0) ? { code, rate } : INR_PRINT;
}

function num(v: unknown): Decimal {
  if (v == null || String(v).trim() === '') return new Decimal(0);
  try {
    const d = new Decimal(String(v).trim());
    return d.isFinite() ? d : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

/** An INR amount in the print currency: INR / rate rounded to 2 decimals (half up); INR as stored otherwise. */
export function printMoney(inr: unknown, cur: PoPrintCurrency): Decimal {
  const d = num(inr);
  return (cur.rate ? d.div(cur.rate) : d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** A rate (INR per unit) in the print currency to 4 decimals, so a quoted 0.0525 USD does not print as 0.05. */
export function printRate(inr: unknown, cur: PoPrintCurrency): Decimal {
  const d = num(inr);
  return cur.rate ? d.div(cur.rate).toDecimalPlaces(4, Decimal.ROUND_HALF_UP) : d;
}

/** 1234567.5 -> "1,234,567.50": the thousands grouping foreign-currency figures are printed with. */
export function formatInternational(value: Decimal.Value, dp: number): string {
  const d = new Decimal(value).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP);
  const negative = d.isNegative() && !d.isZero();
  const [intPart, fracPart] = d.abs().toFixed(dp).split('.');
  const grouped = (intPart ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}${fracPart ? `.${fracPart}` : ''}`;
}

const blank = (v: unknown): boolean => v == null || (typeof v === 'string' && v.trim() === '');

/** A money figure as printed: Indian grouping in INR (1,23,456.00), thousands grouping otherwise (123,456.00). */
export function formatPrintMoney(value: unknown, cur: PoPrintCurrency): string {
  if (blank(value) || Number.isNaN(Number(value))) return '—';
  return cur.rate ? formatInternational(String(value).trim(), 2) : formatIndian(String(value).trim(), 2);
}

/** A foreign-currency rate with 2 to 4 decimals (trailing zeros past the second dropped): 12.5 -> "12.50", 0.0525 -> "0.0525". */
export function formatForeignRate(value: unknown): string {
  if (blank(value) || Number.isNaN(Number(value))) return '—';
  const fixed = new Decimal(String(value).trim()).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
  const dp = Math.max(2, fixed.replace(/0+$/, '').split('.')[1]?.length ?? 0);
  return formatInternational(fixed, dp);
}

/** The snapshot itself, "1 USD = INR 95.00": INR with 2 to 6 decimals; null for an INR print. */
export function exchangeRateText(cur: PoPrintCurrency): string | null {
  if (!cur.rate) return null;
  const fixed = cur.rate.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6);
  const dp = Math.max(2, fixed.replace(/0+$/, '').split('.')[1]?.length ?? 0);
  return `1 ${cur.code} = INR ${formatIndian(fixed, dp)}`;
}
