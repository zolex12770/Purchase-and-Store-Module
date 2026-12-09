/**
 * A purchase order's Terms & Conditions on its page (migration 078): its latest revision as it
 * prints, the earlier revisions with who changed them and why, and — for an issued order still open,
 * to a holder of po_terms.adjust — "Amend terms", which adds a revision with a mandatory reason
 * (owner 2026-12-01). The earlier revisions are never changed.
 */
import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { History, PenLine } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../Toast';
import { useSubmitOnce } from '../../lib/submission';
import { formatDate, formatDateTime } from '../../lib/format';
import {
  Badge, Button, Card, CardBody, CardHeader, ErrorState, Field, LoadingBlock, Modal, Textarea,
} from '../ui';
import { HelpStrip } from '../simple';
import { PoTermsEditor } from './PoTermsEditor';
import {
  toDrafts, sameTerms, termsPayload, incompleteTerms,
  type PoTermDraft, type PoTermsRevision, type PoTermsView, type TermsTypeOption,
} from '../../lib/poTerms';

const KIND_LABEL: Record<string, string> = {
  ISSUED: 'As issued', AMENDMENT: 'Amendment', LEGACY: 'As issued before the Terms & Conditions master',
};

export function PoTermsCard({ poId, poNo, status }: { poId: number; poNo: string; status: string }) {
  const { can } = useAuth();
  const [amending, setAmending] = useState(false);
  const [showRevisions, setShowRevisions] = useState(false);
  const view = useQuery({
    queryKey: ['purchase-order', String(poId), 'terms'],
    queryFn: () => api.get<PoTermsView>(`/purchase-orders/${poId}/terms`),
  });
  const revisions = useQuery({
    queryKey: ['purchase-order', String(poId), 'terms', 'revisions'],
    queryFn: () => api.get<PoTermsRevision[]>(`/purchase-orders/${poId}/terms/revisions`),
    enabled: showRevisions,
  });
  const canAmend = can('po_terms.adjust') && (status === 'OPEN' || status === 'PARTIALLY_RECEIVED');
  const v = view.data;
  const rows = useMemo(() => (v ? toDrafts(v.rows) : []), [v]);

  return (
    <Card style={{ marginBottom: 'var(--sp-4)' }}>
      <CardHeader
        title="Terms & Conditions"
        subtitle={!v ? undefined
          : v.legacy ? 'Issued before the Terms & Conditions master: it carries its payment terms text'
            : v.lastAmendment
              ? `Revision ${v.revision} · amended ${formatDate(v.lastAmendment.at)}${v.lastAmendment.byName ? ` by ${v.lastAmendment.byName}` : ''}`
              : v.frozen ? 'As issued (revision 0)' : 'Saved with the draft · fixed when the order is issued'}
        actions={(
          <>
            {v?.lastAmendment && <Badge tone="attention">Rev {v.revision}</Badge>}
            {v?.frozen && (
              <Button variant="ghost" size="sm" icon={<History size={13} />} onClick={() => setShowRevisions((s) => !s)}>
                {showRevisions ? 'Hide revisions' : 'Revisions'}
              </Button>
            )}
            {canAmend && v && (
              <Button variant="secondary" size="sm" icon={<PenLine size={13} />} onClick={() => setAmending(true)}>Amend terms</Button>
            )}
          </>
        )}
      />
      <CardBody>
        {view.isLoading ? <LoadingBlock height={100} label="Loading the terms…" />
          : view.error ? <ErrorState error={view.error} onRetry={() => void view.refetch()} />
            : (
              <div className="stack" style={{ gap: 'var(--sp-3)' }}>
                {v?.lastAmendment && (
                  <HelpStrip>
                    <strong>Amended (revision {v.lastAmendment.revision}):</strong> {v.lastAmendment.reason}
                  </HelpStrip>
                )}
                <PoTermsEditor rows={rows} editable={false} emptyText="No terms on this purchase order." />
              </div>
            )}
        {showRevisions && (
          <div style={{ marginTop: 'var(--sp-4)' }}>
            {revisions.isLoading ? <LoadingBlock height={80} label="Loading revisions…" />
              : revisions.error ? <ErrorState error={revisions.error} onRetry={() => void revisions.refetch()} />
                : (revisions.data ?? []).length === 0 ? (
                  <div className="cell-muted" style={{ fontSize: 'var(--text-sm)' }}>No revisions yet: the terms are fixed when the order is issued.</div>
                ) : (
                  <div className="stack" style={{ gap: 'var(--sp-4)' }}>
                    {(revisions.data ?? []).map((r) => (
                      <div key={r.revision}>
                        <div className="row" style={{ gap: 'var(--sp-2)', marginBottom: 'var(--sp-2)', flexWrap: 'wrap' }}>
                          <Badge tone={r.kind === 'AMENDMENT' ? 'attention' : 'neutral'}>Rev {r.revision}</Badge>
                          <strong style={{ fontSize: 'var(--text-sm)' }}>{KIND_LABEL[r.kind] ?? r.kind}</strong>
                          <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
                            {formatDateTime(r.createdAt)}{r.createdByName ? ` · ${r.createdByName}` : ''}
                          </span>
                        </div>
                        {r.reason && <div style={{ fontSize: 'var(--text-sm)', marginBottom: 'var(--sp-2)' }}>Reason: {r.reason}</div>}
                        <PoTermsEditor rows={toDrafts(r.rows)} editable={false} />
                      </div>
                    ))}
                  </div>
                )}
          </div>
        )}
      </CardBody>
      {amending && v && (
        // An order issued before 078 has no revision yet: its first amendment is revision 1 (0 records it as it was).
        <AmendPoTermsDialog poId={poId} poNo={poNo} current={rows} nextRevision={(v.revision ?? 0) + 1} onClose={() => setAmending(false)} />
      )}
    </Card>
  );
}

/** Amend an issued order's terms: the same editor, plus the reason the amendment is recorded with. */
function AmendPoTermsDialog({
  poId, poNo, current, nextRevision, onClose,
}: { poId: number; poNo: string; current: PoTermDraft[]; nextRevision: number; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [rows, setRows] = useState<PoTermDraft[]>(current);
  const [reason, setReason] = useState('');
  const options = useQuery({
    queryKey: ['terms', 'options'],
    queryFn: () => api.get<TermsTypeOption[]>('/terms/options'),
    staleTime: 5 * 60_000,
  });
  const amend = useSubmitOnce({
    send: (payload: { terms: ReturnType<typeof termsPayload>; reason: string }, key) =>
      api.post<{ revision: number; message: string }>(`/purchase-orders/${poId}/terms/amend`, payload, { idempotencyKey: key }),
    onSuccess: (res) => {
      toast.success('Terms amended', res.message);
      void qc.invalidateQueries({ queryKey: ['purchase-order'] });
      void qc.invalidateQueries({ queryKey: ['purchase-orders'] });
      onClose();
    },
    onError: (err) => toast.fromError(err),
  });
  const changed = !sameTerms(rows, current);
  const reasonOk = true;
  const incomplete = incompleteTerms(rows);

  return (
    <Modal
      open
      onClose={onClose}
      busy={amend.isPending}
      size="xl"
      title={`Amend the terms of ${poNo}`}
      subtitle={`Saved as revision ${nextRevision}. The terms as they are now stay on record.`}
      footer={(
        <>
          <Button variant="ghost" disabled={amend.isPending} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={amend.isPending} disabled={!changed || !reasonOk}
                  onClick={() => amend.submit({ terms: termsPayload(rows), reason: reason.trim() })}>
            Save amendment
          </Button>
        </>
      )}
    >
      <div className="stack" style={{ gap: 'var(--sp-4)' }}>
        {!changed && <HelpStrip>Change the terms below: add, remove or edit a term, or change their order within a type.</HelpStrip>}
        {incomplete.length > 0 && (
          <HelpStrip tone="warning">
            The text of {incomplete.map((r) => r.termCode || r.typeName).join(', ')} was cut off in the source list. Check it before saving.
          </HelpStrip>
        )}
        <PoTermsEditor rows={rows} onChange={setRows} editable options={options.data} />
        <Field label="Reason for the amendment (optional)"
               hint={`${reason.trim().length} characters · recorded with the revision and in the audit trail when entered`}>
          <Textarea value={reason} rows={3} maxLength={1000} onChange={(e) => setReason(e.target.value)}
                    placeholder="Optional — why the terms of this issued order change." />
        </Field>
      </div>
    </Modal>
  );
}
