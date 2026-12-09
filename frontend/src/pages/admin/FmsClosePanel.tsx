/**
 * Purchase FMS column BE "Pending Order" = CLOSE (owner directive 3-Dec-2026, migrations 115-116).
 *
 * A Purchase FMS row marked CLOSE closes its ERP indent line (never shown in Indent Pending for PO) and the
 * line counts as HOD-approved by default (no user; authority "System default"). Nothing is deleted and the
 * sheet is only read. The worker runs every 15 minutes while its switch and Live Sync are ON; this panel
 * shows the switch, the last run, the lines changed, and offers a dry run / run now (sync.admin).
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Play, Eye, Lock } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { Badge, Button, Card, CardBody, CardHeader, LoadingBlock } from '../../components/ui';
import { formatDateTime } from '../../lib/format';

interface Counts {
  fmsRows: number; closeRows: number; matched: number; closedNow: number; approvedNow: number; reopenedNow: number;
  alreadyClosed: number; alreadyClosedByFms: number; fullyOrdered: number; notOpen: number; indentNotFound: number;
  lineNotFound: number; ambiguousIndent: number; changedSinceRead: number; fmsClosedNotInSheet: number; deferredByCap: number;
}
interface Change { action: 'CLOSE' | 'REOPEN'; indentNo: string; lineNo: number; itemCode: string; fmsRow: number; qty: string; approve: boolean }
interface RunResult {
  runId: string; dryRun: boolean; trigger: string; startedAt: string; finishedAt: string; status: 'OK' | 'BLOCKED' | 'FAILED';
  warning: string | null; error: string | null; counts: Counts; capped: boolean; changes: Change[];
  distinctBe: Record<string, number>;
}
interface RecentChange {
  id: number; created_at: string; action: 'SHORT_CLOSE' | 'REOPEN'; qty: string; indent_no: string; line_no: number;
  item_code: string; item_description: string | null; is_closed: boolean;
}
interface Status {
  enabled: boolean; liveSync: boolean; spreadsheetId: string; maxChangesPerRun: number; closedByFmsNow: number;
  lastRun: RunResult | null; lastDryRun: RunResult | null; recentChanges: RecentChange[];
  scheduler: { started: boolean; lastTickAt: string | null; nextTickAt: string | null; running: boolean };
}

const BASE = '/google-sync/fms-close';

function CountsLine({ r }: { r: RunResult }) {
  const c = r.counts;
  const notFound = c.indentNotFound + c.lineNotFound + c.ambiguousIndent;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
      <Badge tone={r.status === 'OK' ? 'success' : r.status === 'BLOCKED' ? 'warning' : 'danger'}>{r.dryRun ? 'Dry run' : 'Run'} {r.status}</Badge>
      <span className="cell-muted">{formatDateTime(r.finishedAt)}</span>
      <Badge tone="neutral" plain>{c.closeRows} CLOSE rows</Badge>
      <Badge tone="neutral" plain>{c.matched} matched</Badge>
      <Badge tone={c.closedNow ? 'info' : 'neutral'} plain>{c.closedNow} {r.dryRun ? 'would close' : 'closed'}</Badge>
      <Badge tone="neutral" plain>{c.approvedNow} approved by default</Badge>
      <Badge tone={c.reopenedNow ? 'info' : 'neutral'} plain>{c.reopenedNow} {r.dryRun ? 'would reopen' : 'reopened'}</Badge>
      <Badge tone="neutral" plain>{c.alreadyClosed} already closed</Badge>
      <Badge tone="neutral" plain>{c.fullyOrdered} fully ordered</Badge>
      <Badge tone="neutral" plain>{c.notOpen} cancelled / rejected / closed indent</Badge>
      <Badge tone={notFound ? 'warning' : 'neutral'} plain>{notFound} not in the ERP</Badge>
      {r.capped && <Badge tone="warning" plain>{c.deferredByCap} left for the next run</Badge>}
      {(r.warning || r.error) && <span style={{ color: 'var(--danger-600)' }}>{r.warning ?? r.error}</span>}
    </div>
  );
}

export function FmsClosePanel() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const admin = can('sync.admin');
  const [preview, setPreview] = useState<RunResult | null>(null);
  const status = useQuery({ queryKey: ['sync', 'fms-close', 'status'], queryFn: () => api.get<Status>(`${BASE}/status`) });
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['sync', 'fms-close'] }); };
  const fail = (title: string) => (e: unknown) => toast.error(title, e instanceof ApiError ? e.message : String(e));

  const run = useMutation({
    mutationFn: (dryRun: boolean) => api.post<RunResult>(`${BASE}/run-now`, { dryRun }),
    onSuccess: (r) => {
      if (r.dryRun) setPreview(r); else setPreview(null);
      (r.status === 'OK' ? toast.success : toast.error)(
        r.dryRun ? 'Dry run finished' : 'Purchase FMS CLOSE run finished',
        r.status === 'OK'
          ? `${r.counts.closedNow} line(s) ${r.dryRun ? 'would be closed' : 'closed'}, ${r.counts.reopenedNow} ${r.dryRun ? 'would be reopened' : 'reopened'}.`
          : (r.warning ?? r.error ?? r.status),
      );
      refresh();
    },
    onError: fail('Purchase FMS CLOSE run failed'),
  });
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.post<{ message: string }>(`${BASE}/${on ? 'enable' : 'disable'}`, {}),
    onSuccess: (r) => { toast.success('Saved', r.message); refresh(); },
    onError: fail('Could not change the switch'),
  });

  const s = status.data;
  return (
    <Card style={{ marginTop: 'var(--sp-4)' }}>
      <CardHeader
        icon={<Lock size={16} />}
        title="Purchase FMS column BE = CLOSE → indent line closed"
        subtitle="A Purchase FMS row whose column BE (Pending Order) says CLOSE closes its indent line (never shown in Pending for PO) and counts as HOD-approved by default. The sheet is only read; nothing is deleted; removing CLOSE reopens a line closed this way."
        actions={(
          <>
            <Button variant="ghost" size="xs" icon={<RefreshCw size={12} />} onClick={refresh}>Refresh</Button>{' '}
            <Button size="xs" variant="ghost" icon={<Eye size={12} />} disabled={!admin || run.isPending} onClick={() => run.mutate(true)}
                    title="Read the sheet and show what would change, changing nothing">Dry run</Button>{' '}
            <Button size="xs" variant="secondary" icon={<Play size={12} />} disabled={!admin || run.isPending} onClick={() => run.mutate(false)}
                    title="Read the sheet and close / reopen the lines now">Run now</Button>{' '}
            {s && (
              <Button size="xs" variant={s.enabled ? 'secondary' : 'primary'} disabled={!admin || toggle.isPending}
                      onClick={() => toggle.mutate(!s.enabled)}>{s.enabled ? 'Switch off' : 'Switch on'}</Button>
            )}
          </>
        )}
      />
      <CardBody>
        {status.isLoading ? <LoadingBlock /> : status.isError || !s ? (
          <div style={{ color: 'var(--danger-600)' }}>
            Could not load the Purchase FMS CLOSE status. <Button variant="ghost" size="xs" onClick={() => void status.refetch()}>Retry</Button>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 'var(--sp-3)', fontSize: 'var(--text-sm)' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <Badge tone={s.enabled ? 'success' : 'neutral'}>Every 15 min {s.enabled ? 'ON' : 'OFF'}</Badge>
              <Badge tone={s.liveSync ? 'success' : 'neutral'} plain>Live Sync {s.liveSync ? 'ON' : 'OFF'}</Badge>
              <Badge tone="info" plain>{s.closedByFmsNow} line(s) closed by Purchase FMS</Badge>
              <span className="cell-muted">At most {s.maxChangesPerRun} changes per run · sheet {s.spreadsheetId}</span>
              {s.scheduler.nextTickAt && s.enabled && <span className="cell-muted">next check {formatDateTime(s.scheduler.nextTickAt)}</span>}
            </div>
            {s.lastRun ? <CountsLine r={s.lastRun} /> : <span className="cell-muted">No run yet.</span>}
            {preview && (
              <div>
                <CountsLine r={preview} />
                {preview.changes.length > 0 && (
                  <div className="table-wrap" style={{ maxHeight: 260, overflow: 'auto', marginTop: 6 }}>
                    <table className="table table-compact">
                      <thead><tr><th>Would</th><th>Indent</th><th>Item</th><th className="num">FMS row</th><th className="num">Qty released</th><th>Approve by default</th></tr></thead>
                      <tbody>
                        {preview.changes.map((c) => (
                          <tr key={`${c.action}-${c.indentNo}-${c.lineNo}`}>
                            <td>{c.action === 'CLOSE' ? 'Close' : 'Reopen'}</td>
                            <td className="cell-code">{c.indentNo} L{c.lineNo}</td>
                            <td className="cell-code">{c.itemCode}</td>
                            <td className="num">{c.fmsRow}</td>
                            <td className="num">{c.qty}</td>
                            <td>{c.approve ? 'Yes' : ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
            <div className="table-wrap" style={{ maxHeight: 320, overflow: 'auto' }}>
              <table className="table table-compact">
                <thead><tr><th>When</th><th>Action</th><th>Indent</th><th>Item</th><th className="num">Qty</th><th>Line now</th></tr></thead>
                <tbody>
                  {s.recentChanges.length === 0 && (
                    <tr><td colSpan={6} className="cell-muted">No line changed by Purchase FMS CLOSE yet.</td></tr>
                  )}
                  {s.recentChanges.map((c) => (
                    <tr key={c.id}>
                      <td>{formatDateTime(c.created_at)}</td>
                      <td>{c.action === 'SHORT_CLOSE' ? 'Closed' : 'Reopened'}</td>
                      <td className="cell-code">{c.indent_no} L{c.line_no}</td>
                      <td><span className="cell-code">{c.item_code}</span> <span className="cell-muted">{c.item_description ?? ''}</span></td>
                      <td className="num">{c.qty}</td>
                      <td>{c.is_closed ? 'Closed' : 'Open'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
