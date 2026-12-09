/**
 * Supplier Master: the supplier's own Terms & Conditions (migration 078). On a new PO for the
 * supplier they win over the defaults, type by type; the panel shows what a new PO starts with.
 * Assigning them needs terms.manage (or system.admin); every change is audited on the server.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Settings2 } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../Toast';
import { Badge, Button, Checkbox, ErrorState, LoadingBlock, Modal, SectionTitle, Input } from '../ui';
import { HelpStrip } from '../simple';
import { PoTermsEditor, IncompleteBadge } from './PoTermsEditor';
import { toDrafts, type PoTermRow, type TermsTypeOption } from '../../lib/poTerms';

interface SupplierTerms {
  supplierId: number;
  supplierName: string;
  paymentTerms: string;
  terms: { term_id: number; code: string; description: string; terms_type_id: number; type_name: string; is_active: boolean; is_incomplete: boolean }[];
  resolved: PoTermRow[];
}

export function SupplierTermsPanel({ supplierId }: { supplierId: number }) {
  const { canAny } = useAuth();
  const [managing, setManaging] = useState(false);
  const mayView = canAny('terms.view', 'supplier.view', 'terms.manage', 'system.admin');
  const data = useQuery({
    queryKey: ['terms', 'supplier', supplierId],
    queryFn: () => api.get<SupplierTerms>(`/terms/suppliers/${supplierId}`),
    enabled: mayView,
  });
  const mayManage = canAny('terms.manage', 'system.admin');
  const startsWith = useMemo(() => toDrafts(data.data?.resolved ?? []), [data.data]);
  if (!mayView) return null;

  return (
    <div>
      <SectionTitle
        action={mayManage && data.data ? (
          <Button variant="ghost" size="sm" icon={<Settings2 size={13} />} onClick={() => setManaging(true)}>Manage</Button>
        ) : undefined}
      >
        Terms &amp; Conditions
      </SectionTitle>
      {data.isLoading ? <LoadingBlock height={80} label="Loading the supplier's terms…" />
        : data.error ? <ErrorState error={data.error} onRetry={() => void data.refetch()} />
          : data.data ? (
            <div className="stack" style={{ gap: 'var(--sp-2)' }}>
              <div className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
                {data.data.terms.length === 0
                  ? 'No terms of its own: a new purchase order gets the default terms.'
                  : `${data.data.terms.length} term(s) of its own; for the other types a new purchase order gets the defaults.`}
                {' '}What a new purchase order for this supplier starts with:
              </div>
              <PoTermsEditor rows={startsWith} editable={false} emptyText="No terms: neither its own nor any default." />
              <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
                The terms themselves are maintained in Supporting Masters → Terms &amp; Conditions.
              </div>
            </div>
          ) : null}
      {managing && data.data && (
        <ManageSupplierTerms supplierId={supplierId} current={data.data} onClose={() => setManaging(false)} />
      )}
    </div>
  );
}

/** Ticks the supplier's own terms, type by type; a type that takes one term keeps one tick. */
function ManageSupplierTerms({ supplierId, current, onClose }: { supplierId: number; current: SupplierTerms; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [picked, setPicked] = useState<number[]>(current.terms.map((t) => Number(t.term_id)));
  const [search, setSearch] = useState('');
  const options = useQuery({
    queryKey: ['terms', 'options'],
    queryFn: () => api.get<TermsTypeOption[]>('/terms/options'),
    staleTime: 5 * 60_000,
  });
  const save = useMutation({
    mutationFn: () => api.put(`/terms/suppliers/${supplierId}`, { termIds: picked }),
    onSuccess: () => {
      toast.success('Supplier terms saved', `New purchase orders for ${current.supplierName} start with them.`);
      void qc.invalidateQueries({ queryKey: ['terms'] });
      onClose();
    },
    onError: (err) => toast.fromError(err),
  });

  const toggle = (type: TermsTypeOption, termId: number, on: boolean) => {
    setPicked((prev) => {
      const others = type.allowMultiple ? prev : prev.filter((id) => !type.terms.some((t) => t.id === id));
      return on ? [...others.filter((id) => id !== termId), termId] : prev.filter((id) => id !== termId);
    });
  };
  const term = search.trim().toLowerCase();
  // Inactive terms the supplier still has are shown, so they can be unticked.
  const inactive = current.terms.filter((t) => !t.is_active);

  return (
    <Modal
      open
      onClose={onClose}
      busy={save.isPending}
      size="xl"
      title={`Terms & Conditions of ${current.supplierName}`}
      subtitle="Ticked terms go on every new purchase order for this supplier, in place of the defaults of their type."
      footer={(
        <>
          <Button variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>Save</Button>
        </>
      )}
    >
      <div className="stack" style={{ gap: 'var(--sp-4)' }}>
        {current.paymentTerms && (
          <HelpStrip>
            Its payment terms in the Supplier Master are “{current.paymentTerms}”. Without a Payment Terms term ticked here, a new
            purchase order uses that text (the master term with the same text when there is one).
          </HelpStrip>
        )}
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search code or text…" aria-label="Search terms" />
        {inactive.length > 0 && (
          <HelpStrip tone="warning">
            {inactive.map((t) => t.code).join(', ')} {inactive.length === 1 ? 'is' : 'are'} inactive in the master and no longer
            filled in: untick {inactive.length === 1 ? 'it' : 'them'} before saving.
            <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap', marginTop: 'var(--sp-2)' }}>
              {inactive.map((t) => (
                <Checkbox key={t.term_id} label={`${t.code} — ${t.description}`} checked={picked.includes(Number(t.term_id))}
                          onChange={(on) => setPicked((prev) => (on ? [...prev, Number(t.term_id)] : prev.filter((id) => id !== Number(t.term_id))))} />
              ))}
            </div>
          </HelpStrip>
        )}
        {options.isLoading ? <LoadingBlock height={120} label="Loading the master…" />
          : options.error ? <ErrorState error={options.error} onRetry={() => void options.refetch()} />
            : (options.data ?? []).map((type) => {
              const shown = type.terms.filter((t) => !term || t.code.toLowerCase().includes(term) || t.text.toLowerCase().includes(term));
              if (shown.length === 0) return null;
              const count = type.terms.filter((t) => picked.includes(t.id)).length;
              return (
                <div key={type.id}>
                  <div className="row" style={{ gap: 'var(--sp-2)', marginBottom: 'var(--sp-2)' }}>
                    <strong style={{ fontSize: 'var(--text-sm)' }}>{type.name}</strong>
                    {!type.allowMultiple && <Badge tone="neutral" plain>One term</Badge>}
                    {count > 0 ? <Badge tone="info">{count} ticked</Badge> : <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>uses the default</span>}
                  </div>
                  <div className="stack" style={{ gap: 4, paddingLeft: 'var(--sp-3)' }}>
                    {shown.map((t) => (
                      <div key={t.id} className="row" style={{ gap: 'var(--sp-2)', alignItems: 'flex-start' }}>
                        <Checkbox
                          label={<><span className="cell-code">{t.code}</span> {t.text}</>}
                          checked={picked.includes(t.id)}
                          onChange={(on) => toggle(type, t.id, on)}
                        />
                        {t.isDefault && <Badge tone="neutral" plain>Default</Badge>}
                        {t.isIncomplete && <IncompleteBadge />}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
      </div>
    </Modal>
  );
}
