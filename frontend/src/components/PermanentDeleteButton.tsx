/**
 * Admin-only permanent delete of one document (owner directive 3-Dec-2026 item 7; p7-del).
 *
 * The same control on every document tab (Purchase Indent, Purchase Order, GRN, Quality Control,
 * Requisition and its issue slips, Direct Issue, Auto-Indent). It renders NOTHING for anyone
 * without system.admin; the server refuses them too (403). The dialog first asks the server what
 * a delete would remove and whether it may (documents that depend on it, the stock rule), and the
 * Delete button stays disabled until the Admin types the document number and gives a reason —
 * rules in lib/permanentDelete.ts.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from './Toast';
import { Banner, Button, Checkbox, Field, Input, Modal, Textarea } from './ui';
import {
  canPermanentlyDelete, deleteBlockedReason, permanentDeleteBody, permanentDeletePath, tableWords,
  type PermanentDeletePlan, type PermanentDeleteResult, type PermanentDeleteType,
} from '../lib/permanentDelete';

export interface PermanentDeleteButtonProps {
  type: PermanentDeleteType;
  id: number;
  /** For the button's tooltip only: the number to type comes from the server. */
  docNo?: string | null;
  /** Query keys to refresh after a delete (the list or page the button sits on). */
  invalidate?: readonly (readonly unknown[])[];
  onDeleted?: (result: PermanentDeleteResult) => void;
  size?: 'xs' | 'sm';
  /** Show the words "Delete permanently" next to the icon. */
  withLabel?: boolean;
}

/** Renders nothing unless the signed-in user holds system.admin (Admin / Super Admin). */
export function PermanentDeleteButton(props: PermanentDeleteButtonProps) {
  const { can } = useAuth();
  if (!canPermanentlyDelete(can)) return null;
  return <PermanentDeleteControl {...props} />;
}

function PermanentDeleteControl({ type, id, docNo, invalidate = [], onDeleted, size = 'xs', withLabel = false }: PermanentDeleteButtonProps) {
  const [open, setOpen] = useState(false);
  const title = `Delete ${docNo ? `${docNo} ` : ''}permanently (Admin only)`;
  return (
    <>
      <Button
        variant="ghost-danger" size={size} icon={<Trash2 size={13} />} title={title} aria-label={title}
        onClick={(e) => { e.stopPropagation(); setOpen(true); }}
      >
        {withLabel ? 'Delete permanently' : undefined}
      </Button>
      {open && (
        <PermanentDeleteDialog type={type} id={id} invalidate={invalidate} onDeleted={onDeleted} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

const errorText = (err: unknown, fallback: string): string =>
  err instanceof ApiError || err instanceof Error ? err.message : fallback;

function PermanentDeleteDialog({ type, id, invalidate, onDeleted, onClose }: {
  type: PermanentDeleteType; id: number; invalidate: readonly (readonly unknown[])[];
  onDeleted?: (result: PermanentDeleteResult) => void; onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [typed, setTyped] = useState('');
  const [reason, setReason] = useState('');
  const [allowReimport, setAllowReimport] = useState(false);

  const plan = useQuery({
    queryKey: ['permanent-delete-plan', type, id],
    queryFn: () => api.get<PermanentDeletePlan>(permanentDeletePath(type, id)),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const del = useMutation({
    mutationFn: () => api.post<PermanentDeleteResult>(permanentDeletePath(type, id), permanentDeleteBody(typed, reason, allowReimport)),
    onSuccess: (res) => {
      toast.success('Deleted permanently', res.message);
      for (const key of invalidate) void qc.invalidateQueries({ queryKey: [...key] });
      onDeleted?.(res);
      onClose();
    },
    // A refusal (a document now depends on it) re-reads the plan so the reasons show.
    onError: () => { void plan.refetch(); },
  });

  const p = plan.data;
  const blocked = deleteBlockedReason(p, typed, reason);

  return (
    <Modal
      open
      onClose={onClose}
      busy={del.isPending}
      role="alertdialog"
      size="md"
      title={p ? `Delete ${p.label} ${p.docNo} permanently?` : 'Delete permanently'}
      subtitle="Admin only. The rows are removed from the ERP; a full snapshot is kept in the audit log so they can be restored by hand."
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={del.isPending}>Cancel</Button>
          <Button variant="danger" icon={<Trash2 size={13} />} loading={del.isPending} disabled={blocked !== null}
                  title={blocked ?? undefined} onClick={() => del.mutate()}>
            Delete permanently
          </Button>
        </>
      )}
    >
      <div className="stack" style={{ gap: 'var(--space-3)' }}>
        {plan.isLoading && <span className="field-hint">Checking what would be deleted…</span>}
        {plan.isError && <Banner tone="danger">{errorText(plan.error, 'The document could not be checked.')}</Banner>}
        {p && (
          <>
            {p.blockers.length > 0 && (
              <Banner tone="danger">
                <strong>It cannot be deleted yet.</strong>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {p.blockers.map((b) => <li key={b}>{b}</li>)}
                </ul>
              </Banner>
            )}
            {p.dependents.length > 0 && (
              <div>
                <strong>Documents that depend on it</strong> (delete these first):
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {p.dependents.map((d) => (
                    <li key={`${d.label}-${d.docNo}`}>{d.label} <span className="mono">{d.docNo}</span>{d.status ? ` (${d.status})` : ''}</li>
                  ))}
                </ul>
              </div>
            )}
            <div>
              <strong>Will be removed:</strong>{' '}
              {/* the server's row counts, its stock ledger rows included */}
              {p.rows.filter((r) => r.count > 0).map((r) => `${r.count} ${tableWords(r.table)}`).join(', ') || 'nothing'}.
            </div>
            <div className="field-hint"><strong>Stock:</strong> {p.stock.rule}</div>
            {p.effects.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {p.effects.map((e) => <li key={e}>{e}</li>)}
              </ul>
            )}
            {p.warnings.map((w) => <Banner key={w} tone="warning">{w}</Banner>)}
            {p.canDelete && (
              <>
                <Field label={<>Type <span className="mono">{p.confirmText}</span> to confirm</>} required>
                  <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false}
                         placeholder={p.confirmText} disabled={del.isPending} />
                </Field>
                <Field label="Reason (optional)" hint="Optional — recorded in the audit log with the snapshot if entered.">
                  <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} disabled={del.isPending} />
                </Field>
                <Checkbox
                  checked={allowReimport} onChange={setAllowReimport} disabled={del.isPending}
                  label={<>Test data: let the sheet importer bring in a genuine document with this number
                    (otherwise the importer skips a sheet document with this number and any of these items)</>}
                />
              </>
            )}
          </>
        )}
        {del.isError && <Banner tone="danger">{errorText(del.error, 'The document could not be deleted.')}</Banner>}
      </div>
    </Modal>
  );
}
