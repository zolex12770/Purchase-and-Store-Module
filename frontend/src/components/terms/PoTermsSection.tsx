/**
 * The PO form's Terms & Conditions (migration 078; owner 2026-12-02: "supplier-wise terms and
 * conditions are still not added automatically").
 *
 * Choosing the supplier fills the terms in, type by type, from the server (GET /terms/resolve: the
 * supplier's own terms, else its payment terms, else the defaults). A user with po_terms.edit may
 * change them on a new or draft PO; changing the supplier afterwards asks before replacing hand-made
 * changes. Without the right the terms are shown and not sent, so the server fills them in itself.
 * An issued PO's terms are read-only here: they change only by "Amend terms" on its page.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { api } from '../../lib/api';
import { useToast } from '../Toast';
import { Button, Card, CardBody, CardHeader, ConfirmDialog, ErrorState, LoadingBlock } from '../ui';
import { HelpStrip } from '../simple';
import { PoTermsEditor } from './PoTermsEditor';
import {
  toDrafts, termsPayload, paymentTermsSummary, onSupplierChange, incompleteTerms,
  type PoTermDraft, type PoTermRow, type PoTermsView, type TermsTypeOption,
} from '../../lib/poTerms';

export interface PoTermsState {
  rows: PoTermDraft[];
  /** A change made by the user (marks the terms as changed by hand). */
  setRows: (rows: PoTermDraft[]) => void;
  /** po_terms.edit on a new or draft PO. */
  editable: boolean;
  /** An issued PO being edited: its terms are not sent. */
  frozen: boolean;
  mayEdit: boolean;
  loading: boolean;
  /** The edited PO's terms could not be loaded (they are then not sent: the server keeps them). */
  error: unknown;
  retry: () => void;
  /** The terms are on the form (filled in or loaded), so they may be sent. */
  ready: boolean;
  /** The Payment Terms rows, as the PO's payment terms. */
  paymentSummary: string;
  /** What the save adds to its payload: the terms, only when this user may set them. */
  payload: () => { terms?: ReturnType<typeof termsPayload> };
  /** The new supplier's terms, waiting for the user to agree to replace hand-made changes. */
  pending: PoTermDraft[] | null;
  acceptPending: () => void;
  keepCurrent: () => void;
  reset: () => void;
}

const resolveUrl = (supplierId: number | null) => `/terms/resolve${supplierId ? `?supplierId=${supplierId}` : ''}`;

export function usePoTerms(o: {
  /** The PO being edited, or null for a new one. */
  poId: number | null;
  supplierId: number | null;
  /** The edited PO's saved supplier (null until it is loaded). */
  savedSupplierId: number | null;
  frozen: boolean;
  mayEdit: boolean;
}): PoTermsState {
  const toast = useToast();
  const isEdit = o.poId != null;
  const [rows, setRowsState] = useState<PoTermDraft[]>([]);
  const [ready, setReady] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [pending, setPending] = useState<PoTermDraft[] | null>(null);
  const rowsRef = useRef<PoTermDraft[]>([]);
  rowsRef.current = rows;
  const touched = useRef(false);
  /** The terms as last filled in (resolved or loaded): a change back to them is no change. */
  const filledIn = useRef<PoTermRow[] | null>(null);
  /** The supplier the terms on the form were filled in for; undefined until they first are. */
  const lastSupplier = useRef<number | null | undefined>(undefined);
  /** Only the latest request's answer is used (effects run twice under StrictMode). */
  const requestSeq = useRef(0);

  const saved = useQuery({
    queryKey: ['purchase-order', String(o.poId), 'terms'],
    queryFn: () => api.get<PoTermsView>(`/purchase-orders/${o.poId}/terms`),
    enabled: isEdit,
    staleTime: 0,
  });

  const fill = (drafts: PoTermDraft[], from: PoTermRow[]) => {
    setRowsState(drafts);
    filledIn.current = from;
    touched.current = false;
    setReady(true);
  };

  const prevPoId = useRef<number | null>(o.poId);
  useEffect(() => {
    if (prevPoId.current === o.poId) return;
    prevPoId.current = o.poId;
    lastSupplier.current = undefined;
    filledIn.current = null;
    touched.current = false;
    setReady(false);
  }, [o.poId]);

  // Editing: wait until BOTH saved terms and PoForm's supplierId have initialized to savedSupplierId,
  // otherwise Effect 2 sees supplierId === null during initial hydration and overwrites saved terms with defaults.
  useEffect(() => {
    if (!isEdit || !saved.data || o.savedSupplierId == null || o.supplierId !== o.savedSupplierId) return;
    if (lastSupplier.current !== undefined) return;
    lastSupplier.current = o.savedSupplierId;
    fill(toDrafts(saved.data.rows), saved.data.rows);
  }, [isEdit, saved.data, o.savedSupplierId, o.supplierId]);

  const resolveFor = (supplierId: number | null, ask: boolean) => {
    const seq = ++requestSeq.current;
    setResolving(true);
    api.get<PoTermRow[]>(resolveUrl(supplierId))
      .then((resolved) => {
        if (seq !== requestSeq.current) return;
        const drafts = toDrafts(resolved);
        if (!ask || onSupplierChange(touched.current, rowsRef.current, filledIn.current) === 'replace') fill(drafts, resolved);
        else { setPending(drafts); filledIn.current = resolved; }
      })
      .catch((err) => { if (seq === requestSeq.current) toast.fromError(err, 'The terms could not be filled in'); })
      .finally(() => { if (seq === requestSeq.current) setResolving(false); });
  };

  // A new PO starts with the defaults; choosing or changing the supplier fills in its terms.
  useEffect(() => {
    if (o.frozen) return;
    if (isEdit && (lastSupplier.current === undefined || o.supplierId == null)) return;
    if (o.supplierId === lastSupplier.current) return;
    lastSupplier.current = o.supplierId;
    resolveFor(o.supplierId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.supplierId, o.frozen, isEdit, ready]);

  const editable = o.mayEdit && !o.frozen;
  return {
    rows,
    setRows: (next) => { touched.current = true; setRowsState(next); },
    editable,
    frozen: o.frozen,
    mayEdit: o.mayEdit,
    loading: (isEdit && saved.isLoading) || (resolving && !ready),
    error: saved.error ?? null,
    retry: () => { void saved.refetch(); },
    ready,
    paymentSummary: paymentTermsSummary(rows),
    payload: () => (editable && ready ? { terms: termsPayload(rows) } : {}),
    pending,
    acceptPending: () => { if (pending) { setRowsState(pending); touched.current = false; } setPending(null); },
    keepCurrent: () => setPending(null),
    reset: () => resolveFor(o.supplierId, false),
  };
}

export function PoTermsSection({ state, supplierName }: { state: PoTermsState; supplierName: string | null }) {
  const options = useQuery({
    queryKey: ['terms', 'options'],
    queryFn: () => api.get<TermsTypeOption[]>('/terms/options'),
    enabled: state.editable,
    staleTime: 5 * 60_000,
  });
  const incomplete = incompleteTerms(state.rows);

  return (
    <Card style={{ marginTop: 'var(--sp-4)' }}>
      <CardHeader
        title="Terms & Conditions"
        subtitle={supplierName
          ? `Filled in from ${supplierName}'s own terms, then the defaults · printed on the PO in this order`
          : 'The default terms · choose the supplier to fill in its own'}
        actions={state.editable ? (
          <Button variant="ghost" size="sm" icon={<RotateCcw size={13} />} onClick={state.reset}
                  title="Fill the terms in again from the supplier's terms and the defaults">
            Reset to supplier / default terms
          </Button>
        ) : undefined}
      />
      <CardBody>
        {state.frozen ? (
          <HelpStrip>
            The terms of an issued purchase order are changed with <strong>Amend terms</strong> on its page
            (needs the po_terms.adjust right and a reason); the earlier terms are kept.
          </HelpStrip>
        ) : !state.mayEdit ? (
          <HelpStrip>
            These terms come from the Terms &amp; Conditions master and the supplier&apos;s own terms.
            Changing them needs the po_terms.edit right.
          </HelpStrip>
        ) : null}
        {incomplete.length > 0 && (
          <HelpStrip tone="warning">
            The text of {incomplete.map((r) => r.termCode || r.typeName).join(', ')} was cut off in the source list.
            Check it against the original, or edit it for this PO, before the PO goes to the supplier.
          </HelpStrip>
        )}
        {state.error ? (
          <ErrorState error={state.error} onRetry={state.retry} />
        ) : state.loading ? (
          <LoadingBlock height={120} label="Filling in the terms…" />
        ) : (
          <PoTermsEditor rows={state.rows} onChange={state.setRows} editable={state.editable} options={options.data}
                         emptyText="No terms: nothing will print under Terms & Condition." />
        )}
      </CardBody>
      <ConfirmDialog
        open={state.pending !== null}
        onClose={state.keepCurrent}
        onConfirm={state.acceptPending}
        title="Replace the terms?"
        variant="primary"
        confirmLabel="Replace with the supplier's terms"
        message={(
          <>
            You changed the terms by hand. Replace them with {supplierName ? <strong>{supplierName}</strong> : 'this supplier'}&apos;s
            terms and the defaults? Cancel keeps the terms as they are.
          </>
        )}
      />
    </Card>
  );
}
