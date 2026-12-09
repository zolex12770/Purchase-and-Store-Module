/**
 * A purchase order's currency and its fixed exchange rate (owner directive 8-Dec-2026, migration 150).
 *
 * Money stays in INR everywhere it is stored. A PO in a foreign currency keeps the admin's rate of that
 * currency as it was when the PO was created (purchase_order_headers.exchange_rate, INR for one unit, with
 * exchange_rate_at); the PO prints and downloads in its currency from that snapshot. A later change of the
 * admin's rate applies to POs created afterwards only: the trigger po_exchange_rate_fixed keeps a PO's
 * currency and rate once set, and the checks below refuse such an edit with a plain message first.
 * An INR PO, and every PO made before this change, has no rate (NULL) and keeps today's behaviour.
 */
import { txQueryOne, type Queryable } from '../../db/index.js';
import { ValidationError } from '../../core/errors.js';
import { BASE_CURRENCY, isIsoCurrency, normalizeCurrencyCode, rateSentence } from '../../domain/currencies.js';

export interface OrderCurrency {
  currencyCode: string;
  /** INR for one unit as stored (NUMERIC(18,6) text); null for an INR order. */
  exchangeRate: string | null;
}

/** The message (and issue on currencyCode) when no rate is set for a currency. */
export function missingRateMessage(code: string): string {
  return `No exchange rate is set for ${code}. An admin must set it in Settings > Exchange Rates before a ${code} purchase order can be created.`;
}

/**
 * The currency of a new purchase order and the rate it keeps: the currency the form sent, else the
 * supplier's, else INR. A foreign currency takes the admin's current rate; none set refuses the order.
 */
export async function newOrderCurrency(
  tx: Queryable, requested: string | null | undefined, supplierCurrency: string | null | undefined,
): Promise<OrderCurrency> {
  const asked = normalizeCurrencyCode(requested);
  const code = asked || normalizeCurrencyCode(supplierCurrency) || BASE_CURRENCY;
  if (!isIsoCurrency(code)) {
    const message = asked
      ? `${asked} is not a currency code. Choose the order currency from the list.`
      : `The supplier's currency "${String(supplierCurrency ?? '').trim()}" is not a currency code. ` +
        'Choose the supplier\'s currency in the Supplier master, or choose the order currency on the purchase order.';
    throw ValidationError(message, [{ field: 'currencyCode', message }]);
  }
  if (code === BASE_CURRENCY) return { currencyCode: code, exchangeRate: null };
  const row = await txQueryOne<{ rate_to_inr: string }>(
    tx, 'SELECT rate_to_inr FROM currency_rates WHERE currency_code = $1', [code],
  );
  if (!row) {
    const message = missingRateMessage(code);
    throw ValidationError(message, [{ field: 'currencyCode', message }]);
  }
  return { currencyCode: code, exchangeRate: String(row.rate_to_inr) };
}

/** What an edit needs to know of the stored order. */
export interface StoredOrderCurrency {
  po_no: string;
  currency_code: string | null;
  exchange_rate: string | null;
}

/**
 * The currency code an edit of a PO stores (null = keep the stored one, as the header update does with
 * COALESCE). A PO with a fixed rate keeps its currency and rate: a different currency, or a supplier whose
 * currency differs from the order's, is refused with a plain message. A PO without a rate (INR, or made
 * before 8-Dec-2026) keeps today's behaviour: the currency sent, if any, replaces the stored one.
 */
export function editedOrderCurrency(
  stored: StoredOrderCurrency,
  requested: string | null | undefined,
  supplier: { changed: boolean; name: string; currencyCode: string | null | undefined },
): string | null {
  if (stored.exchange_rate == null) return requested || null;
  const orderCode = normalizeCurrencyCode(stored.currency_code) || BASE_CURRENCY;
  const fixed = `${rateSentence(orderCode, stored.exchange_rate)}, fixed when it was created`;
  const asked = normalizeCurrencyCode(requested);
  if (asked && asked !== orderCode) {
    const message = `Purchase order ${stored.po_no} is in ${orderCode} (${fixed}): its currency cannot change. ` +
      `Make a new purchase order for ${asked}.`;
    throw ValidationError(message, [{ field: 'currencyCode', message }]);
  }
  if (supplier.changed) {
    const supplierCode = normalizeCurrencyCode(supplier.currencyCode) || BASE_CURRENCY;
    if (supplierCode !== orderCode) {
      const message = `Supplier "${supplier.name}" deals in ${supplierCode}, but purchase order ${stored.po_no} is in ${orderCode} ` +
        `(${fixed}) and its currency cannot change. Choose a supplier whose currency is ${orderCode}, or make a new purchase order.`;
      throw ValidationError(message, [{ field: 'supplierId', message }]);
    }
  }
  return null;
}
