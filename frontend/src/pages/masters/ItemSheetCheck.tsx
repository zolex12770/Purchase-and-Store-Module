/**
 * p3-items: the Item Master tab (business spreadsheet, read-only) against the ERP items.
 *
 * Shows what the server read and compared (GET /items/sheet-reconciliation): rows, codes,
 * duplicates, codes missing on either side and every compared field with its kinds of
 * difference. Nothing is cut off: the full list of findings is the Excel / CSV download.
 * The Indent Type backfill is an audited admin action: a dry run first (counts and a
 * fingerprint), then an apply that needs the confirmation phrase and refuses when the tab or
 * the items changed since the dry run. Clearing types the sheet does not give is opt-in.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import { useDownload } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { Button, Modal, Checkbox, Input, Badge, LoadingBlock } from '../../components/ui';
import { count, formatDate } from '../../lib/format';

type Kinds = { DIFFERENT: number; MISSING_IN_ERP: number; NOT_IN_SHEET: number; INVALID_IN_SHEET: number; CASE_ONLY: number };
interface FieldRow { field: string; label: string; header: string | null; compared: number; mismatches: number; byKind: Kinds }
interface Counts {
  setFromSheet: number; confirmSheet: number; clearUnsourced: number; keptManual: number; keptUnsourced: number;
  unchanged: number; unresolved: number; notInSheet: number; ambiguous: number;
}
interface Report {
  generatedAt: string;
  source: { kind: string; label: string; tab: string; readAt: string; sha256: string };
  sheet: { dataRows: number; uniqueCodes: number; duplicateCodes: number; duplicateExtraRows: number; conflictingDuplicates: number; dateLikeCodes: number; rowsWithoutCode: number; unmappedHeaders: string[]; missingRequired: string[] };
  erp: { nonDeleted: number; active: number; inactive: number; duplicateCodes: string[]; extraInactiveReferenced: number };
  match: { matched: number; matchedActive: number; matchedInactive: number; missingInErp: number; extraActive: number; extraInactive: number; fullyMatching: number };
  fields: FieldRow[];
  backfill: { blockedReason: string | null; counts: Counts; lineCount: number };
  lists: { mismatches: { total: number } };
}
interface Preview { blockedReason: string | null; counts: Counts; lineCount: number; fingerprint: string; confirmation: string; clearUnsourced: boolean }

const KIND_LABEL: Array<[keyof Kinds, string]> = [
  ['DIFFERENT', 'Different'], ['MISSING_IN_ERP', 'In sheet, not in ERP'], ['NOT_IN_SHEET', 'In ERP, blank in sheet'],
  ['INVALID_IN_SHEET', 'Invalid in sheet'], ['CASE_ONLY', 'Capitals only'],
];

export function ItemSheetCheck({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const download = useDownload();
  const qc = useQueryClient();
  const [clearUnsourced, setClearUnsourced] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirm, setConfirm] = useState('');
  const base = '/items/sheet-reconciliation';

  const report = useQuery({
    queryKey: ['item-sheet-reconciliation'],
    queryFn: () => api.get<Report>(base),
    enabled: open,
    staleTime: 30_000,
    retry: false,
  });

  const runPreview = useMutation({
    mutationFn: () => api.post<Preview>(`${base}/indent-type-backfill/preview`, { clearUnsourced }),
    onSuccess: (p) => { setPreview(p); setConfirm(''); },
    onError: (e) => toast.fromError(e, 'The dry run could not be made'),
  });
  const apply = useMutation({
    mutationFn: () => api.post<{ backfillId: number; applied: number }>(`${base}/indent-type-backfill/apply`, {
      fingerprint: preview!.fingerprint, confirm, clearUnsourced: preview!.clearUnsourced,
    }),
    onSuccess: (r) => {
      toast.success('Indent Types updated', `${count(r.applied)} item(s) changed — backfill #${r.backfillId}, every change audited.`);
      setPreview(null); setConfirm('');
      void qc.invalidateQueries({ queryKey: ['item-sheet-reconciliation'] });
      void qc.invalidateQueries({ queryKey: ['items'] });
    },
    onError: (e) => toast.fromError(e, 'Nothing was changed'),
  });

  const r = report.data;
  const canChange = can('item.edit') && can('sync.admin');
  return (
    <Modal open={open} onClose={onClose} size="xl" busy={apply.isPending}
      title="Item Master sheet check"
      subtitle="The business sheet's Item Master tab (read-only) compared with the ERP items. Nothing here changes an item unless you apply the Indent Type backfill."
      footer={<Button variant="ghost" onClick={onClose}>Close</Button>}
    >
      {report.isLoading && <LoadingBlock />}
      {report.error && <div role="alert" className="cell-muted">{(report.error as Error).message}</div>}
      {r && (
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--sp-2)', alignItems: 'center' }}>
            <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
              {r.source.label} · read {formatDate(r.source.readAt)} {new Date(r.source.readAt).toLocaleTimeString()}
            </span>
            <span className="grow" />
            <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void report.refetch()}>Compare again</Button>
            <Button variant="secondary" size="sm" icon={<Download size={13} />} onClick={() => void download(`${base}/export?format=xlsx`, 'item-master-sheet-check.xlsx')}>Excel (every finding)</Button>
            <Button variant="ghost" size="sm" icon={<Download size={13} />} onClick={() => void download(`${base}/export?format=csv`, 'item-master-sheet-check.csv')}>CSV</Button>
          </div>

          <table className="table" aria-label="Rows and codes">
            <tbody>
              <tr><td>Sheet rows / unique item codes</td><td className="num">{count(r.sheet.dataRows)} / {count(r.sheet.uniqueCodes)}</td>
                <td>Duplicate codes (extra rows)</td><td className="num">{count(r.sheet.duplicateCodes)} ({count(r.sheet.duplicateExtraRows)})</td></tr>
              <tr><td>Rows without a code / codes shown as a date</td><td className="num">{count(r.sheet.rowsWithoutCode)} / {count(r.sheet.dateLikeCodes)}</td>
                <td>Sheet columns not imported</td><td>{r.sheet.unmappedHeaders.join(', ') || '—'}</td></tr>
              <tr><td>Sheet codes matched to an ERP item</td><td className="num">{count(r.match.matched)} ({count(r.match.matchedInactive)} inactive in the ERP)</td>
                <td>Sheet codes missing in the ERP</td><td className="num">{count(r.match.missingInErp)}</td></tr>
              <tr><td>Active ERP items not in the sheet</td><td className="num">{count(r.match.extraActive)}</td>
                <td>Inactive ERP items not in the sheet (named by documents)</td><td className="num">{count(r.match.extraInactive)} ({count(r.erp.extraInactiveReferenced)})</td></tr>
              <tr><td>Matched items with every compared field equal</td><td className="num">{count(r.match.fullyMatching)}</td>
                <td>Field findings in total</td><td className="num">{count(r.lists.mismatches.total)}</td></tr>
            </tbody>
          </table>

          <table className="table" aria-label="Fields compared">
            <thead>
              <tr><th>Field</th><th>Sheet column</th><th className="right">Compared</th><th className="right">Differences</th>
                {KIND_LABEL.map(([k, l]) => <th key={k} className="right">{l}</th>)}</tr>
            </thead>
            <tbody>
              {r.fields.map((f) => (
                <tr key={f.field}>
                  <td>{f.label}</td><td className="cell-muted">{f.header ?? 'not in the tab'}</td>
                  <td className="num right">{count(f.compared)}</td>
                  <td className="num right">{f.mismatches ? <Badge tone="warning">{count(f.mismatches)}</Badge> : '0'}</td>
                  {KIND_LABEL.map(([k]) => <td key={k} className="num right">{f.byKind[k] ? count(f.byKind[k]) : ''}</td>)}
                </tr>
              ))}
            </tbody>
          </table>

          <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 'var(--sp-3)' }}>
            <strong>Indent Type from the sheet (column L) — audited backfill</strong>
            <p className="cell-muted" style={{ fontSize: 'var(--text-xs)', margin: '4px 0 8px' }}>
              Items take the Indent Type their sheet row gives. A type the sheet does not give is kept unless you also choose to clear it
              (an item without a type is no longer offered under any type in the indent form). Make the dry run, check the counts, then apply.
            </p>
            <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'center' }}>
              <Checkbox label={`Also clear types the sheet does not give (now ${count(r.backfill.counts.keptUnsourced)} item(s))`}
                        checked={clearUnsourced} onChange={(v) => { setClearUnsourced(v); setPreview(null); }} />
              <Button variant="secondary" size="sm" loading={runPreview.isPending} onClick={() => runPreview.mutate()}>Dry run</Button>
            </div>
            {preview && (
              <div style={{ marginTop: 'var(--sp-3)', display: 'grid', gap: 'var(--sp-2)' }}>
                {preview.blockedReason
                  ? <div role="alert">{preview.blockedReason}</div>
                  : (
                    <div className="cell-muted" style={{ fontSize: 'var(--text-sm)' }}>
                      Dry run: <strong>{count(preview.lineCount)}</strong> change(s) — {count(preview.counts.setFromSheet)} set from the sheet,{' '}
                      {count(preview.counts.confirmSheet)} confirmed as the sheet's, {count(preview.counts.clearUnsourced)} cleared;
                      kept: {count(preview.counts.keptManual)} set by an ERP user, {count(preview.counts.keptUnsourced)} not from the sheet;
                      {' '}{count(preview.counts.unresolved)} unknown sheet value(s), {count(preview.counts.notInSheet)} ERP item(s) not in the sheet.
                      <span className="mono" style={{ marginLeft: 6 }}>#{preview.fingerprint.slice(0, 12)}</span>
                    </div>
                  )}
                {!preview.blockedReason && preview.lineCount > 0 && canChange && (
                  <div className="row" style={{ gap: 'var(--sp-2)', alignItems: 'center', flexWrap: 'wrap' }}>
                    <Input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={`Type ${preview.confirmation}`} style={{ width: 260 }} />
                    <Button variant="primary" size="sm" disabled={confirm.trim() !== preview.confirmation} loading={apply.isPending}
                            onClick={() => apply.mutate()}>Apply {count(preview.lineCount)} change(s)</Button>
                  </div>
                )}
                {!canChange && <div className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>Applying needs the item.edit and sync.admin rights.</div>}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
