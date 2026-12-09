/**
 * The admins' exchange rates (owner directive 8-Dec-2026, migration 150): GET /admin/currency-rates, read by
 * Settings > Exchange Rates and by the PO form (a new foreign-currency PO keeps the rate shown here).
 */
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { normalizeCurrencyCode } from './currencies';

export interface CurrencyRateView {
  currencyCode: string;
  /** INR for one unit, as stored (e.g. "95.250000"). */
  rateToInr: string;
  updatedAt: string;
  updatedBy: number | null;
  updatedByName: string | null;
}

export interface CurrencyRateChange {
  id: number;
  currencyCode: string;
  oldRate: string | null;
  /** null: the rate was removed. */
  newRate: string | null;
  changedAt: string;
  changedBy: number | null;
  changedByName: string | null;
}

export interface CurrencyRatesData {
  rates: CurrencyRateView[];
  /** The latest changes (for those who may change rates; empty for others). */
  history: CurrencyRateChange[];
  canEdit: boolean;
}

export const CURRENCY_RATES_KEY = ['currency-rates'] as const;

export function useCurrencyRates(enabled = true) {
  return useQuery({
    queryKey: CURRENCY_RATES_KEY,
    queryFn: () => api.get<CurrencyRatesData>('/admin/currency-rates'),
    enabled,
    staleTime: 30_000,
  });
}

/** The current rate of a currency (INR for one unit), or null when none is set. */
export function currentRateOf(data: CurrencyRatesData | undefined, code: string): string | null {
  const c = normalizeCurrencyCode(code);
  return data?.rates.find((r) => r.currencyCode === c)?.rateToInr ?? null;
}
