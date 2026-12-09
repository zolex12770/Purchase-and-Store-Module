/**
 * ERP -> Purchase FMS / Store GRN dual write (migration 105).
 *
 * The switch (OFF by default: jobs are kept and written once it is ON), the target spreadsheets and
 * why one is refused, queue counts per document type, the last errors, and actions: write now,
 * retry failed, queue every ERP-issued document (backfill, with a dry run first).
 * Migration 130: the financial year the two files hold, the files of earlier years (documents of any
 * other year are not written), and how many rows a pass may add at the bottom of a full 'PO DATA';
 * a sync admin changes them at the FY rollover (PUT /fms-writeback/config, validated by the server).
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileSpreadsheet, RefreshCw, RotateCcw, Upload, ListChecks } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { Badge, Button, Card, CardBody, CardHeader, Field, Input, LoadingBlock, Textarea } from '../../components/ui';
import { formatDateTime } from '../../lib/format';

interface FyFiles { financialYear: string; fmsSpreadsheetId: string; storeGrnSpreadsheetId: string }
interface Target { spreadsheetId: string; refusedBecause: string | null }
interface FmsStatus {
  enabled: boolean;
  config: {
    fmsSpreadsheetId: string; storeGrnSpreadsheetId: string;
    fmsTab: string; poDataTab: string; storeGrnTab: string; fmsStatusColumn: string; storeGrnStatusColumn: string; cancelMarker: string;
    financialYear?: string; previousFiles?: FyFiles[]; maxAppendRows?: number;
  };
  targets: { fms: Target; storeGrn: Target; previous?: Array<{ financialYear: string; fms: Target; storeGrn: Target }> };
  configProblems?: Array<{ field: string; message: string }>;
  skippedOtherFy?: number;
  ledgerRowsOutsideConfig?: number;
  googleProblem: string | null;
  maxAttempts: number;
  counts: Array<{ docType: string; status: string; n: number }>;
  lastErrors: Array<{ id: number; doc_type: string; doc_no: string | null; status: string; attempts: number; last_error: string; next_attempt_at: string }>;
  recent: Array<{
    id: number; doc_type: string; doc_no: string | null; status: string; done_at: string | null; enqueued_at: string;
    result: { tab?: string; rows?: number[]; cellsWritten?: number; rowsAdded?: number; reason?: string; message?: string } | null;
  }>;
}
interface Backfill { dryRun: boolean; indents: number; pos: number; grns: number; queued: number }

const DOC_TYPES = [['INDENT', 'Indent → Purchase FMS'], ['PO', 'PO → PO DATA'], ['GRN', 'GRN → Store GRN']] as const;
const TONE: Record<string, 'neutral' | 'success' | 'danger' | 'info'> = { PENDING: 'neutral', DONE: 'success', FAILED: 'danger', SKIPPED: 'info' };

/** One line per earlier year: "FY, Purchase FMS spreadsheet id, Store GRN spreadsheet id". */
const previousText = (files: FyFiles[] | undefined) =>
  (files ?? []).map((p) => `${p.financialYear}, ${p.fmsSpreadsheetId}, ${p.storeGrnSpreadsheetId}`).join('\n');
const parsePrevious = (text: string): FyFiles[] => text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
  const [financialYear = '', fmsSpreadsheetId = '', storeGrnSpreadsheetId = ''] = l.split(',').map((x) => x.trim());
  return { financialYear, fmsSpreadsheetId, storeGrnSpreadsheetId };
});

/** The FY rollover: this year's files, earlier years' files, rows a pass may add to a full 'PO DATA'. */
function FyFilesForm({ s, onDone }: { s: FmsStatus; onDone: () => void }) {
  const toast = useToast();
  const [fy, setFy] = useState(s.config.financialYear ?? '');
  const [fmsId, setFmsId] = useState(s.config.fmsSpreadsheetId);
  const [grnId, setGrnId] = useState(s.config.storeGrnSpreadsheetId);
  const [maxRows, setMaxRows] = useState(String(s.config.maxAppendRows ?? 50));
  const [previous, setPrevious] = useState(previousText(s.config.previousFiles));
  const save = useMutation({
    mutationFn: () => api.put<unknown>('/fms-writeback/config', {
      financialYear: fy.trim(), fmsSpreadsheetId: fmsId.trim(), storeGrnSpreadsheetId: grnId.trim(),
      maxAppendRows: maxRows.trim() === '' ? NaN : Number(maxRows), previousFiles: parsePrevious(previous),
    }),
    onSuccess: () => { toast.success('Write-back files saved', `Financial year ${fy.trim()}.`); onDone(); },
    onError: (e: unknown) => toast.error('Not saved', e instanceof ApiError ? e.message : String(e)),
  });
  return (
    <div style={{ marginTop: 'var(--sp-3)', padding: 'var(--sp-3)', border: '1px solid var(--border)', borderRadius: 6 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 'var(--sp-3)' }}>
        <Field label="Financial year of these files" hint="YYYY-YY, e.g. 2026-27">
          <Input value={fy} onChange={(e) => setFy(e.target.value)} placeholder="2026-27" />
        </Field>
        <Field label="Purchase FMS spreadsheet id">
          <Input value={fmsId} onChange={(e) => setFmsId(e.target.value)} />
        </Field>
        <Field label="Store GRN spreadsheet id">
          <Input value={grnId} onChange={(e) => setGrnId(e.target.value)} />
        </Field>
        <Field label="Rows a pass may add to a full 'PO DATA'" hint="0 = never (the PO fails as before)">
          <Input type="number" integerOnly min={0} max={1000} value={maxRows} onChange={(e) => setMaxRows(e.target.value)} />
        </Field>
      </div>
      <Field label="Earlier years' files" hint="One line per year: FY, Purchase FMS spreadsheet id, Store GRN spreadsheet id. Documents of those years keep updating their own files.">
        <Textarea rows={3} value={previous} onChange={(e) => setPrevious(e.target.value)} placeholder="2025-26, <Purchase FMS id>, <Store GRN id>" />
      </Field>
      <div style={{ display: 'flex', gap: 'var(--sp-2)', marginTop: 'var(--sp-2)' }}>
        <Button size="xs" disabled={save.isPending} onClick={() => save.mutate()}>Save</Button>
        <Button size="xs" variant="ghost" onClick={onDone}>Cancel</Button>
      </div>
    </div>
  );
}

export function FmsWritebackPanel() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const admin = can('sync.admin');
  const [editFiles, setEditFiles] = useState(false);
  const status = useQuery({
    queryKey: ['sync', 'fms-writeback', 'status'],
    queryFn: () => api.get<FmsStatus>('/fms-writeback/status'),
    refetchInterval: 20_000,
  });
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['sync', 'fms-writeback'] }); };
  const fail = (title: string) => (e: unknown) => toast.error(title, e instanceof ApiError ? e.message : String(e));

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.post<{ enabled: boolean }>('/fms-writeback/enabled', { enabled, confirmLive: enabled }),
    onSuccess: (r) => { toast.success('Write-back updated', `Purchase FMS / Store GRN write-back ${r.enabled ? 'ON' : 'OFF'}.`); refresh(); },
    onError: fail('Could not switch the write-back'),
  });
  const run = useMutation({
    mutationFn: () => api.post<{ done: number; failed: number; cellsWritten: number; skipped?: string }>('/fms-writeback/run'),
    onSuccess: (r) => { toast.success('Write-back pass', r.skipped ?? `${r.done} document(s) written (${r.cellsWritten} cells), ${r.failed} failed.`); refresh(); },
    onError: fail('Write-back pass failed'),
  });
  const retry = useMutation({
    mutationFn: () => api.post<{ retried: number }>('/fms-writeback/retry-failed'),
    onSuccess: (r) => { toast.success('Failed jobs queued again', `${r.retried} job(s).`); refresh(); },
    onError: fail('Retry not queued'),
  });
  const backfill = useMutation({
    mutationFn: (dryRun: boolean) => api.post<Backfill>('/fms-writeback/backfill', { dryRun }),
    onSuccess: (r) => {
      const what = `${r.indents} indent(s), ${r.pos} PO(s), ${r.grns} GRN(s) issued by the ERP`;
      toast.success(r.dryRun ? 'Backfill (dry run)' : 'Backfill queued', r.dryRun ? `${what} would be queued.` : `${r.queued} queued: ${what}. Written only while the write-back is ON.`);
      refresh();
    },
    onError: fail('Backfill failed'),
  });

  const s = status.data;
  const count = (docType: string, st: string) => s?.counts.find((c) => c.docType === docType && c.status === st)?.n ?? 0;
  return (
    <Card style={{ marginTop: 'var(--sp-4)' }}>
      <CardHeader
        icon={<FileSpreadsheet size={16} />}
        title="ERP → Purchase FMS / Store GRN write-back"
        subtitle="ERP-issued indents, POs and GRNs are written into the Purchase FMS and Store GRN spreadsheets (matched rows are updated, never duplicated; formula cells are never written)"
        actions={<Button variant="ghost" size="xs" icon={<RefreshCw size={12} />} onClick={refresh}>Refresh</Button>}
      />
      <CardBody>
        {status.isLoading ? <LoadingBlock /> : status.isError || !s ? (
          <div style={{ color: 'var(--danger-600)' }}>Could not load the write-back status.</div>
        ) : (
          <>
            <div style={{ display: 'flex', gap: 'var(--sp-3)', alignItems: 'center', flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
              <Button size="xs" variant={s.enabled ? 'primary' : 'secondary'} disabled={!admin || toggle.isPending}
                      onClick={() => {
                        if (!s.enabled && !window.confirm(
                          'Switch ON writing ERP Indents, POs and GRNs into these spreadsheets?\n\n'
                          + `Purchase FMS: ${s.targets.fms.spreadsheetId}\nStore GRN: ${s.targets.storeGrn.spreadsheetId}\n\n`
                          + 'If these are the LIVE files the purchase and store teams work in, the queued documents are written on the next pass.',
                        )) return;
                        toggle.mutate(!s.enabled);
                      }}
                      title={s.enabled ? 'Stop writing (changes are kept and written when switched on again)' : 'Start writing ERP documents to the spreadsheets'}>
                {s.enabled ? 'ON' : 'OFF'}
              </Button>
              <Button size="xs" variant="secondary" icon={<Upload size={12} />} disabled={!admin || !s.enabled || run.isPending} onClick={() => run.mutate()}>Write now</Button>
              <Button size="xs" variant="secondary" icon={<RotateCcw size={12} />} disabled={!admin || retry.isPending} onClick={() => retry.mutate()}>Retry failed</Button>
              <Button size="xs" variant="ghost" icon={<ListChecks size={12} />} disabled={!admin || backfill.isPending} onClick={() => backfill.mutate(true)}>Backfill (dry run)</Button>
              <Button size="xs" variant="ghost" disabled={!admin || backfill.isPending}
                      onClick={() => { if (window.confirm('Queue every ERP-issued indent, PO and GRN for the write-back?')) backfill.mutate(false); }}>Backfill (queue)</Button>
            </div>
            {[['Purchase FMS', s.targets.fms], ['Store GRN', s.targets.storeGrn]].map(([label, t]) => {
              const target = t as FmsStatus['targets']['fms'];
              return (
                <div key={label as string} style={{ fontSize: 'var(--text-xs)' }}>
                  <strong>{label as string}</strong>: <code>{target.spreadsheetId}</code>{' '}
                  {target.refusedBecause ? <span style={{ color: 'var(--warning-700)' }}>{target.refusedBecause}</span> : null}
                </div>
              );
            })}
            {s.googleProblem && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--warning-700)' }}>{s.googleProblem}</div>}
            <div style={{ fontSize: 'var(--text-xs)', marginTop: 'var(--sp-2)' }}>
              <strong>Financial year {s.config.financialYear ?? '—'}</strong>: documents of another year are not written
              {s.skippedOtherFy ? ` (${s.skippedOtherFy} skipped)` : ''}. A full '{s.config.poDataTab}' gets up to {s.config.maxAppendRows ?? 0} row(s)
              added at its bottom per pass{s.config.maxAppendRows === 0 ? ' (never: switched off)' : ''}.{' '}
              {admin && !editFiles && <Button size="xs" variant="ghost" onClick={() => setEditFiles(true)}>Change year / files</Button>}
            </div>
            {(s.targets.previous ?? []).map((p) => (
              <div key={p.financialYear} style={{ fontSize: 'var(--text-xs)' }}>
                FY {p.financialYear}: Purchase FMS <code>{p.fms.spreadsheetId}</code>
                {p.fms.refusedBecause ? <span style={{ color: 'var(--warning-700)' }}> {p.fms.refusedBecause}</span> : null}
                {' '}· Store GRN <code>{p.storeGrn.spreadsheetId}</code>
                {p.storeGrn.refusedBecause ? <span style={{ color: 'var(--warning-700)' }}> {p.storeGrn.refusedBecause}</span> : null}
              </div>
            ))}
            {(s.configProblems ?? []).map((p) => (
              <div key={p.field} style={{ fontSize: 'var(--text-xs)', color: 'var(--danger-600)' }}>{p.message}</div>
            ))}
            {(s.ledgerRowsOutsideConfig ?? 0) > 0 && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--warning-700)' }}>
                {s.ledgerRowsOutsideConfig} row(s) the ERP wrote are in spreadsheets no financial year above names: their documents fail
                (nothing written) until those files are listed again.
              </div>
            )}
            {editFiles && <FyFilesForm s={s} onDone={() => { setEditFiles(false); refresh(); }} />}
            <div style={{ fontSize: 'var(--text-xs)' }} className="cell-muted">
              Cancellation marker "{s.config.cancelMarker}" goes into {s.config.fmsTab} column {s.config.fmsStatusColumn} and {s.config.storeGrnTab} column {s.config.storeGrnStatusColumn}; a cancelled PO's {s.config.poDataTab} rows are cleared.
            </div>
            <div className="table-wrap" style={{ marginTop: 'var(--sp-3)' }}>
              <table className="table table-compact">
                <thead><tr><th>Documents</th><th className="num">Pending</th><th className="num">Failed</th><th className="num">Written</th><th className="num">Skipped</th></tr></thead>
                <tbody>
                  {DOC_TYPES.map(([t, label]) => (
                    <tr key={t}>
                      <td className="cell-strong">{label}</td>
                      <td className="num">{count(t, 'PENDING')}</td>
                      <td className="num" style={count(t, 'FAILED') ? { color: 'var(--danger-600)', fontWeight: 600 } : undefined}>{count(t, 'FAILED')}</td>
                      <td className="num">{count(t, 'DONE')}</td>
                      <td className="num">{count(t, 'SKIPPED')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {s.lastErrors.length > 0 && (
              <div style={{ marginTop: 'var(--sp-3)', fontSize: 'var(--text-xs)' }}>
                <strong>Last errors</strong>
                {s.lastErrors.map((e) => (
                  <div key={e.id} style={{ color: 'var(--danger-600)' }}>
                    {e.doc_type} {e.doc_no ?? ''} — {e.status} after {e.attempts}/{s.maxAttempts} attempt(s): {e.last_error.slice(0, 240)}
                  </div>
                ))}
              </div>
            )}
            {s.recent.length > 0 && (
              <div className="table-wrap" style={{ marginTop: 'var(--sp-3)' }}>
                <table className="table table-compact">
                  <thead><tr><th>Document</th><th>Status</th><th>Rows</th><th>Cells</th><th>When</th></tr></thead>
                  <tbody>
                    {s.recent.slice(0, 10).map((j) => (
                      <tr key={j.id}>
                        <td>{j.doc_type} {j.doc_no ?? ''}</td>
                        <td><Badge tone={TONE[j.status] ?? 'neutral'} plain>{j.status}</Badge></td>
                        <td className="cell-muted" title={j.result?.message ?? undefined}>
                          {j.result?.rows?.join(', ') ?? j.result?.reason ?? '—'}
                          {j.result?.rowsAdded ? ` (+${j.result.rowsAdded} added)` : ''}
                        </td>
                        <td className="num">{j.result?.cellsWritten ?? '—'}</td>
                        <td className="cell-muted">{formatDateTime(j.done_at ?? j.enqueued_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </CardBody>
    </Card>
  );
}
