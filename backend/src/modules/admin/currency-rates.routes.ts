/**
 * Exchange rates (owner directive 8-Dec-2026, migration 150): Admin > Settings > Exchange Rates.
 *
 *   GET    /admin/currency-rates          the current rates (any signed-in user: the PO form reads them),
 *                                         with the recent changes for those who may change them
 *   PUT    /admin/currency-rates/:code    { rateToInr }  set or change one rate      (system.admin)
 *   DELETE /admin/currency-rates/:code    remove one rate                            (system.admin)
 *
 * A rate is INR for one unit of the currency ("1 USD = Rs 95"). It applies to purchase orders created
 * afterwards: a PO keeps the rate it was created with (purchase_order_headers.exchange_rate, fixed by the
 * trigger po_exchange_rate_fixed), so changing or removing a rate never changes an earlier PO. Every change
 * is written to currency_rate_history and to the audit trail. Stored money stays in INR everywhere.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { query, withTransaction, txQueryOne, type Queryable } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody } from '../../core/http.js';
import { NotFoundError, ValidationError } from '../../core/errors.js';
import { requirePermission, hasPermission } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import {
  BASE_CURRENCY, isIsoCurrency, normalizeCurrencyCode, parseExchangeRate, rateSentence,
} from '../../domain/currencies.js';

const router = Router();

/** The right that changes settings on the Admin Settings page (settings.routes.ts); Super Admin holds every right. */
export const CURRENCY_RATE_ADMIN = 'system.admin';

interface RateRow {
  currency_code: string;
  rate_to_inr: string;
  updated_at: string;
  updated_by: number | string | null;
  updated_by_name: string | null;
}

export interface CurrencyRateView {
  currencyCode: string;
  /** INR for one unit, as stored (NUMERIC(18,6) text, e.g. "95.250000"). */
  rateToInr: string;
  updatedAt: string;
  updatedBy: number | null;
  updatedByName: string | null;
}

const viewOf = (r: RateRow): CurrencyRateView => ({
  currencyCode: r.currency_code,
  rateToInr: String(r.rate_to_inr),
  updatedAt: r.updated_at,
  updatedBy: r.updated_by == null ? null : Number(r.updated_by),
  updatedByName: r.updated_by_name,
});

const RATE_SELECT = `
  SELECT r.currency_code, r.rate_to_inr, r.updated_at, r.updated_by, u.employee_name AS updated_by_name
    FROM currency_rates r
    LEFT JOIN users u ON u.id = r.updated_by`;

async function rateOf(tx: Queryable, code: string): Promise<CurrencyRateView | null> {
  const row = await txQueryOne<RateRow>(tx, `${RATE_SELECT} WHERE r.currency_code = $1`, [code]);
  return row ? viewOf(row) : null;
}

/** The :code of the URL as a currency an exchange rate may be set for (an ISO code, not INR). */
function rateCurrencyOf(req: Request): string {
  const code = normalizeCurrencyCode(req.params.code);
  if (code === BASE_CURRENCY) {
    throw ValidationError('INR is the ERP\'s own currency: it has no exchange rate.', [
      { field: 'currencyCode', message: 'INR needs no exchange rate.' },
    ]);
  }
  if (!isIsoCurrency(code)) {
    const message = `${code || 'That'} is not a currency code. Choose the currency from the list.`;
    throw ValidationError(message, [{ field: 'currencyCode', message }]);
  }
  return code;
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const canEdit = hasPermission(req, CURRENCY_RATE_ADMIN);
    const rates = (await query<RateRow>(`${RATE_SELECT} ORDER BY r.currency_code`)).map(viewOf);
    const history = canEdit
      ? (await query<{
          id: number | string; currency_code: string; old_rate: string | null; new_rate: string | null;
          changed_at: string; changed_by: number | string | null; changed_by_name: string | null;
        }>(
          `SELECT h.id, h.currency_code, h.old_rate, h.new_rate, h.changed_at, h.changed_by, u.employee_name AS changed_by_name
             FROM currency_rate_history h
             LEFT JOIN users u ON u.id = h.changed_by
            ORDER BY h.changed_at DESC, h.id DESC
            LIMIT 50`,
        )).map((h) => ({
          id: Number(h.id),
          currencyCode: h.currency_code,
          oldRate: h.old_rate == null ? null : String(h.old_rate),
          newRate: h.new_rate == null ? null : String(h.new_rate),
          changedAt: h.changed_at,
          changedBy: h.changed_by == null ? null : Number(h.changed_by),
          changedByName: h.changed_by_name,
        }))
      : [];
    sendOk(res, { rates, history, canEdit });
  }),
);

const rateBody = z.object({ rateToInr: z.union([z.number(), z.string()]).optional() });

router.put(
  '/:code',
  requirePermission(CURRENCY_RATE_ADMIN),
  validateBody(rateBody),
  asyncHandler(async (req, res) => {
    const code = rateCurrencyOf(req);
    const parsed = parseExchangeRate((req.body as z.infer<typeof rateBody>).rateToInr);
    if (!parsed.ok) throw ValidationError(parsed.message, [{ field: 'rateToInr', message: parsed.message }]);
    const rate = parsed.value;

    const result = await withTransaction(async (tx) => {
      const before = await txQueryOne<{ rate_to_inr: string }>(
        tx, 'SELECT rate_to_inr FROM currency_rates WHERE currency_code = $1 FOR UPDATE', [code],
      );
      const old = before ? String(before.rate_to_inr) : null;
      if (old !== null && Number(old) === Number(rate)) return { changed: false, old };
      await tx.query(
        `INSERT INTO currency_rates (currency_code, rate_to_inr, updated_at, updated_by)
         VALUES ($1, $2, now(), $3)
         ON CONFLICT (currency_code) DO UPDATE
           SET rate_to_inr = EXCLUDED.rate_to_inr, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [code, rate, req.user!.id],
      );
      await tx.query(
        'INSERT INTO currency_rate_history (currency_code, old_rate, new_rate, changed_by) VALUES ($1, $2, $3, $4)',
        [code, old, rate, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'SETTING_CHANGE', entity: 'currency_rate', entityId: code,
        entityLabel: `Exchange rate ${code}`,
        before: old === null ? null : { currencyCode: code, rateToInr: old },
        after: { currencyCode: code, rateToInr: rate },
        message: `${old === null ? 'Exchange rate set' : `Exchange rate changed from ${rateSentence(code, old)}`}: ${rateSentence(code, rate)}. ` +
          'It applies to purchase orders created from now on; existing purchase orders keep their rate.',
      });
      return { changed: true, old };
    });

    const view = await withTransaction((tx) => rateOf(tx, code));
    sendOk(res, view, {
      changed: result.changed,
      message: result.changed
        ? `${rateSentence(code, rate)} is saved. It applies to purchase orders created from now on; purchase orders already made keep the rate they were created with.`
        : `${rateSentence(code, rate)} was already the rate: nothing changed.`,
    });
  }),
);

router.delete(
  '/:code',
  requirePermission(CURRENCY_RATE_ADMIN),
  asyncHandler(async (req, res) => {
    const code = rateCurrencyOf(req);
    await withTransaction(async (tx) => {
      const before = await txQueryOne<{ rate_to_inr: string }>(
        tx, 'SELECT rate_to_inr FROM currency_rates WHERE currency_code = $1 FOR UPDATE', [code],
      );
      if (!before) throw NotFoundError(`An exchange rate for ${code}`);
      const old = String(before.rate_to_inr);
      await tx.query('DELETE FROM currency_rates WHERE currency_code = $1', [code]);
      await tx.query(
        'INSERT INTO currency_rate_history (currency_code, old_rate, new_rate, changed_by) VALUES ($1, $2, NULL, $3)',
        [code, old, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'SETTING_CHANGE', entity: 'currency_rate', entityId: code,
        entityLabel: `Exchange rate ${code}`,
        before: { currencyCode: code, rateToInr: old }, after: null,
        message: `Exchange rate removed (was ${rateSentence(code, old)}). A ${code} purchase order cannot be created until a rate is set again; existing purchase orders keep their rate.`,
      });
    });
    sendOk(res, { currencyCode: code, removed: true }, {
      message: `The ${code} rate is removed. A ${code} purchase order cannot be created until an admin sets a rate again; purchase orders already made keep their rate.`,
    });
  }),
);

export default router;
