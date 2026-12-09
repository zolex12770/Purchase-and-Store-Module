/**
 * Admin Settings → Exchange Rates (owner directive 8-Dec-2026, migration 150).
 *
 * Sets INR per 1 unit of foreign currency (e.g. 1 USD = ₹95.00). Changing or removing a rate
 * applies only to purchase orders created afterwards; earlier POs keep their fixed snapshot.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Coins, Pencil, Plus, Trash2 } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useToast } from '../../components/Toast';
import {
  Badge, Button, Card, CardBody, CardHeader, ConfirmDialog, Field, Input, LoadingBlock, Modal, SearchSelect,
} from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { BASE_CURRENCY, CURRENCIES, currencyLabel, rateLabel } from '../../lib/currencies';
import { CURRENCY_RATES_KEY, useCurrencyRates, type CurrencyRateView } from '../../lib/currencyRates';

export function ExchangeRatesCard() {
  const toast = useToast();
  const qc = useQueryClient();
  const { data, isLoading } = useCurrencyRates(true);

  const [editing, setEditing] = useState<{ code: string; rate: string; isNew: boolean } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<CurrencyRateView | null>(null);
  const [fieldError, setFieldError] = useState<string | undefined>(undefined);

  const saveRate = useMutation({
    mutationFn: ({ code, rateToInr }: { code: string; rateToInr: string }) =>
      api.put<CurrencyRateView>(`/admin/currency-rates/${encodeURIComponent(code)}`, { rateToInr }),
    onSuccess: (_, vars) => {
      toast.success('Exchange rate saved', rateLabel(vars.code, vars.rateToInr));
      setEditing(null);
      setFieldError(undefined);
      void qc.invalidateQueries({ queryKey: CURRENCY_RATES_KEY });
    },
    onError: (err) => {
      const msg = err instanceof ApiError ? (err.fieldErrors.rateToInr ?? err.fieldErrors.currencyCode ?? err.message) : String(err);
      setFieldError(msg);
      toast.fromError(err);
    },
  });

  const removeRate = useMutation({
    mutationFn: (code: string) => api.del<{ currencyCode: string; removed: boolean }>(`/admin/currency-rates/${encodeURIComponent(code)}`),
    onSuccess: (_, code) => {
      toast.success('Exchange rate removed', `${code} removed. Existing POs keep their original rate.`);
      setConfirmRemove(null);
      void qc.invalidateQueries({ queryKey: CURRENCY_RATES_KEY });
    },
    onError: (err) => { toast.fromError(err); setConfirmRemove(null); },
  });

  const rates = data?.rates ?? [];
  const history = data?.history ?? [];
  const existingCodes = useMemo(() => new Set(rates.map((r) => r.currencyCode)), [rates]);
  const addableOptions = useMemo(
    () => CURRENCIES
      .filter((c) => c.code !== BASE_CURRENCY && !existingCodes.has(c.code))
      .map((c) => ({ value: c.code, label: `${c.code} - ${c.name}` })),
    [existingCodes],
  );

  return (
    <>
      <Card>
        <CardHeader
          icon={<Coins size={16} />}
          title="Exchange Rates"
          subtitle="Conversion rates to INR for foreign-currency purchase orders. Changes apply only to POs created afterwards; existing POs keep their snapshot rate permanently."
          actions={
            data?.canEdit ? (
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                onClick={() => { setFieldError(undefined); setEditing({ code: addableOptions[0]?.value ?? 'USD', rate: '', isNew: true }); }}
              >
                Add currency rate
              </Button>
            ) : undefined
          }
        />
        <CardBody>
          {isLoading ? (
            <LoadingBlock label="Loading exchange rates…" />
          ) : rates.length === 0 ? (
            <div className="cell-muted" style={{ fontSize: 'var(--text-sm)' }}>
              No foreign exchange rates set yet. Add a rate (for example USD = ₹95.00 or EUR = ₹100.00) before creating a foreign-currency PO.
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>Currency</th>
                    <th>Rate (to INR)</th>
                    <th>Last changed by</th>
                    <th>Last changed at</th>
                    {data?.canEdit && <th className="right" style={{ width: 100 }} />}
                  </tr>
                </thead>
                <tbody>
                  {rates.map((r) => (
                    <tr key={r.currencyCode}>
                      <td>
                        <span className="cell-code">{r.currencyCode}</span>{' '}
                        <span className="cell-muted">{currencyLabel(r.currencyCode).replace(`${r.currencyCode} - `, '')}</span>
                      </td>
                      <td className="num cell-strong">{rateLabel(r.currencyCode, r.rateToInr)}</td>
                      <td>{r.updatedByName ?? '—'}</td>
                      <td className="cell-muted">{formatDateTime(r.updatedAt)}</td>
                      {data?.canEdit && (
                        <td className="right">
                          <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                            <Button
                              variant="ghost"
                              size="sm"
                              title={`Edit ${r.currencyCode} rate`}
                              icon={<Pencil size={13} />}
                              onClick={() => { setFieldError(undefined); setEditing({ code: r.currencyCode, rate: String(Number(r.rateToInr)), isNew: false }); }}
                            />
                            <Button
                              variant="ghost"
                              size="sm"
                              title={`Remove ${r.currencyCode} rate`}
                              icon={<Trash2 size={13} />}
                              onClick={() => setConfirmRemove(r)}
                            />
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {history.length > 0 && (
            <div style={{ marginTop: 'var(--sp-4)' }}>
              <div style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)', marginBottom: 6 }}>
                Recent rate changes
              </div>
              <div className="table-wrap">
                <table className="table table-compact">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Currency</th>
                      <th>Old rate</th>
                      <th>New rate</th>
                      <th>Changed by</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.slice(0, 15).map((h) => (
                      <tr key={h.id}>
                        <td className="cell-muted">{formatDateTime(h.changedAt)}</td>
                        <td className="cell-code">{h.currencyCode}</td>
                        <td className="num cell-muted">{h.oldRate ? rateLabel(h.currencyCode, h.oldRate) : '—'}</td>
                        <td className="num">
                          {h.newRate ? rateLabel(h.currencyCode, h.newRate) : <Badge tone="neutral" plain>Removed</Badge>}
                        </td>
                        <td>{h.changedByName ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </CardBody>
      </Card>

      <Modal
        open={editing !== null}
        onClose={() => { setEditing(null); setFieldError(undefined); }}
        title={editing?.isNew ? 'Add exchange rate' : `Update ${editing?.code ?? ''} exchange rate`}
        subtitle="Applies only to Purchase Orders created after this change. Earlier POs keep their original rate."
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            <Button
              variant="primary"
              loading={saveRate.isPending}
              disabled={!editing?.code || !editing.rate.trim()}
              onClick={() => editing && saveRate.mutate({ code: editing.code, rateToInr: editing.rate.trim() })}
            >
              Save rate
            </Button>
          </>
        }
      >
        {editing && (
          <div className="stack" style={{ gap: 'var(--sp-3)' }}>
            <Field label="Currency">
              {editing.isNew ? (
                <SearchSelect
                  value={editing.code}
                  options={addableOptions}
                  placeholder="Select currency…"
                  onChange={(val) => setEditing({ ...editing, code: val ? String(val) : '' })}
                />
              ) : (
                <Input value={currencyLabel(editing.code)} disabled />
              )}
            </Field>
            <Field
              label={`1 ${editing.code || 'unit'} = INR`}
              required
              error={fieldError}
              hint="Positive rate, up to 6 decimals (e.g. 95 or 95.25)"
            >
              <Input
                numeric
                type="number"
                step="0.000001"
                min="0.000001"
                autoFocus
                placeholder="e.g. 95.00"
                value={editing.rate}
                invalid={Boolean(fieldError)}
                onChange={(e) => { setFieldError(undefined); setEditing({ ...editing, rate: e.target.value }); }}
              />
            </Field>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={confirmRemove !== null}
        onClose={() => setConfirmRemove(null)}
        onConfirm={() => confirmRemove && removeRate.mutate(confirmRemove.currencyCode)}
        title={`Remove ${confirmRemove?.currencyCode ?? ''} exchange rate?`}
        confirmLabel="Remove rate"
        loading={removeRate.isPending}
        message={
          <>
            Existing purchase orders in <strong>{confirmRemove?.currencyCode}</strong> keep their saved rate.
            New <strong>{confirmRemove?.currencyCode}</strong> purchase orders cannot be created until an admin sets a rate again.
          </>
        }
      />
    </>
  );
}
