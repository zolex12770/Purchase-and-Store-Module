/**
 * ERP -> business Google Sheet write-back (p4-writeback, migration 073).
 *
 * Per tab: its write-back switch, what blocks it (Live Sync OFF, the tab OFF, not configured),
 * Pending / Syncing / Failed counts, what was written and verified in the last 24 hours, the last
 * error, and actions (write now, retry failed, re-send all requisitions). Below: the latest
 * entries with their status, and the tabs that are never written (mirrors of other spreadsheets).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpFromLine, RefreshCw, RotateCcw, Upload } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { Badge, Button, Card, CardBody, CardHeader, LoadingBlock } from '../../components/ui';
import { formatDateTime, relativeTime } from '../../lib/format';

interface WritebackTab {
  tab: string;
  ownership: 'ERP_OWNED' | 'SHARED';
  liveSyncTab: boolean;
  writebackEnabled: boolean;
  blockedBecause: string | null;
  pending: number;
  syncing: number;
  failed: number;
  oldestPendingAt: string | null;
  lastWrittenAt: string | null;
  writtenLast24h: number;
  conflictsLast24h: number;
  lastError: { last_error: string; record_label: string | null; at: string } | null;
}
interface WritebackStatus {
  configured: boolean;
  reason: string | null;
  spreadsheetId: string | null;
  liveSync: boolean;
  notWritten: Array<{ tab: string; reason: string }>;
  tabs: WritebackTab[];
}
interface WritebackEntry {
  id: number; tab: string; record_key: string; record_label: string | null; changed_fields: string[];
  status: 'PENDING' | 'SYNCING' | 'SYNCED' | 'FAILED'; attempts: number; last_error: string | null;
  enqueued_at: string; synced_at: string | null; next_attempt_at: string; sheet_rows: number[] | null;
  cells_written: number | null; verified: boolean | null; conflicts: unknown[] | null;
}

const TONE: Record<WritebackEntry['status'], 'neutral' | 'info' | 'success' | 'danger'> = {
  PENDING: 'neutral', SYNCING: 'info', SYNCED: 'success', FAILED: 'danger',
};
const LABEL: Record<WritebackEntry['status'], string> = {
  PENDING: 'Pending', SYNCING: 'Syncing', SYNCED: 'Synced (verified)', FAILED: 'Failed',
};

export function WritebackPanel() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const admin = can('sync.admin');

  const status = useQuery({
    queryKey: ['sync', 'writeback', 'status'],
    queryFn: () => api.get<WritebackStatus>('/google-sync/writeback/status'),
    refetchInterval: 15_000,
  });
  const entries = useQuery({
    queryKey: ['sync', 'writeback', 'entries'],
    queryFn: () => api.get<WritebackEntry[]>('/google-sync/writeback/entries?limit=50'),
    refetchInterval: 15_000,
  });
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['sync', 'writeback'] }); };
  const fail = (title: string) => (e: unknown) => toast.error(title, e instanceof ApiError ? e.message : String(e));

  const toggle = useMutation({
    mutationFn: (tab: string) => api.patch<{ tab: string; writebackEnabled: boolean }>(`/google-sync/writeback/${encodeURIComponent(tab)}/toggle`),
    onSuccess: (r) => { toast.success('Write-back updated', `${r.tab}: write-back ${r.writebackEnabled ? 'ON' : 'OFF'}.`); refresh(); },
    onError: fail('Could not switch write-back'),
  });
  const run = useMutation({
    mutationFn: (tab: string) => api.post<{ synced: number; failed: number; rowsUpdated: number; rowsAppended: number }>(`/google-sync/writeback/${encodeURIComponent(tab)}/run`),
    onSuccess: (r, tab) => {
      (r.failed ? toast.error : toast.success)(
        `${tab}: write-back`,
        `${r.synced} record(s) written and verified (${r.rowsUpdated} row(s) updated, ${r.rowsAppended} appended)${r.failed ? `, ${r.failed} failed` : ''}.`,
      );
      refresh();
    },
    onError: fail('Write-back not run'),
  });
  const retry = useMutation({
    mutationFn: (tab: string) => api.post<{ retried: number }>(`/google-sync/writeback/${encodeURIComponent(tab)}/retry-failed`),
    onSuccess: (r, tab) => { toast.success('Retry queued', `${tab}: ${r.retried} failed write(s) will be retried.`); refresh(); },
    onError: fail('Retry not queued'),
  });
  const resend = useMutation({
    mutationFn: () => api.post<{ queued: number }>('/google-sync/writeback/Requisition/resend-all'),
    onSuccess: (r) => { toast.success('Requisitions queued', `${r.queued} requisition(s) will be written (matched rows are updated, never duplicated).`); refresh(); },
    onError: fail('Re-send not queued'),
  });

  const s = status.data;
  return (
    <Card style={{ marginTop: 'var(--sp-4)' }}>
      <CardHeader
        icon={<ArrowUpFromLine size={16} />}
        title="ERP → Google Sheet write-back"
        subtitle="Changes made in the ERP are written to the business sheet row by row, read back and only then marked Synced"
        actions={<Button variant="ghost" size="xs" icon={<RefreshCw size={12} />} onClick={refresh}>Refresh</Button>}
      />
      <CardBody flush>
        {status.isLoading ? <LoadingBlock /> : status.isError || !s ? (
          <div style={{ padding: 'var(--sp-4)', color: 'var(--danger-600)' }}>
            Could not load the write-back status. <Button variant="ghost" size="xs" onClick={() => void status.refetch()}>Retry</Button>
          </div>
        ) : (
          <>
            {!s.configured && (
              <div style={{ padding: 'var(--sp-3) var(--sp-4)', color: 'var(--warning-700)', fontSize: 'var(--text-sm)' }}>
                Not active on this server: {s.reason}
              </div>
            )}
            <div className="table-wrap">
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>Tab</th>
                    <th>Ownership</th>
                    <th className="center">Write-back</th>
                    <th>State</th>
                    <th className="num">Pending</th>
                    <th className="num">Failed</th>
                    <th className="num">Written 24 h</th>
                    <th>Last written</th>
                    <th>Last error</th>
                    <th className="center">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {s.tabs.map((t) => (
                    <tr key={t.tab}>
                      <td className="cell-strong">{t.tab}</td>
                      <td>
                        {t.ownership === 'ERP_OWNED'
                          ? <Badge tone="info" plain title="Created in the ERP; the ERP writes the whole row">ERP-owned rows</Badge>
                          : <Badge tone="warning" plain title="People edit the sheet too: only the fields changed in the ERP are written; a field changed on both sides is recorded as a conflict">Shared (changed fields only)</Badge>}
                      </td>
                      <td className="center">
                        <Button
                          size="xs" variant={t.writebackEnabled ? 'primary' : 'secondary'}
                          disabled={!admin || toggle.isPending}
                          onClick={() => toggle.mutate(t.tab)}
                          title={t.writebackEnabled ? 'Stop writing ERP changes to this tab (they are kept and written when switched on)' : 'Write ERP changes to this tab'}
                        >
                          {t.writebackEnabled ? 'ON' : 'OFF'}
                        </Button>
                      </td>
                      <td style={{ maxWidth: 260 }}>
                        {t.blockedBecause
                          ? <span style={{ color: 'var(--warning-700)', fontSize: 'var(--text-xs)' }}>{t.blockedBecause}</span>
                          : <Badge tone="success" plain>Active</Badge>}
                        {t.oldestPendingAt && (
                          <div className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>oldest pending {relativeTime(t.oldestPendingAt)}</div>
                        )}
                      </td>
                      <td className="num">{t.pending + t.syncing}</td>
                      <td className="num" style={t.failed ? { color: 'var(--danger-600)', fontWeight: 600 } : undefined}>{t.failed}</td>
                      <td className="num" title={t.conflictsLast24h ? `${t.conflictsLast24h} with a field also changed in the sheet` : undefined}>
                        {t.writtenLast24h}{t.conflictsLast24h ? ` (${t.conflictsLast24h} conflict)` : ''}
                      </td>
                      <td className="cell-muted">{t.lastWrittenAt ? formatDateTime(t.lastWrittenAt) : '—'}</td>
                      <td style={{ maxWidth: 280, fontSize: 'var(--text-xs)', color: t.lastError ? 'var(--danger-600)' : undefined }}>
                        {t.lastError ? `${t.lastError.record_label ?? ''} ${t.lastError.last_error}`.trim().slice(0, 220) : '—'}
                      </td>
                      <td className="center" style={{ whiteSpace: 'nowrap' }}>
                        <Button size="xs" variant="secondary" icon={<Upload size={12} />} disabled={!admin || run.isPending || Boolean(t.blockedBecause)}
                                onClick={() => run.mutate(t.tab)} title="Write this tab's pending ERP changes now">Write now</Button>{' '}
                        <Button size="xs" variant="ghost" icon={<RotateCcw size={12} />} disabled={!admin || retry.isPending || t.failed === 0}
                                onClick={() => retry.mutate(t.tab)}>Retry failed</Button>
                        {t.tab === 'Requisition' && (
                          <>{' '}<Button size="xs" variant="ghost" disabled={!admin || resend.isPending} onClick={() => resend.mutate()}
                                           title="Write every ERP requisition again (rows are matched, never duplicated)">Re-send all</Button></>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ padding: 'var(--sp-3) var(--sp-4)', fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              <strong>Never written</strong> (each is a live mirror of another spreadsheet; writing a cell would break it):{' '}
              {s.notWritten.map((n) => <span key={n.tab} title={n.reason}><span className="cell-strong">{n.tab}</span>{' '}</span>)}
              — those records are kept in the ERP and in its replica spreadsheet.
            </div>
          </>
        )}
        <div style={{ borderTop: '1px solid var(--border-subtle)' }}>
          <div style={{ padding: 'var(--sp-3) var(--sp-4)', fontWeight: 600, fontSize: 'var(--text-sm)' }}>Latest write-back entries</div>
          {entries.isLoading ? <LoadingBlock /> : (
            <div className="table-wrap">
              <table className="table table-compact">
                <thead>
                  <tr><th>Tab</th><th>Record</th><th>Changed</th><th>Status</th><th>Sheet rows</th><th>When</th><th>Detail</th></tr>
                </thead>
                <tbody>
                  {(entries.data ?? []).length === 0 && (
                    <tr><td colSpan={7} className="cell-muted" style={{ padding: 'var(--sp-3) var(--sp-4)' }}>No write-back yet.</td></tr>
                  )}
                  {(entries.data ?? []).map((e) => (
                    <tr key={e.id}>
                      <td>{e.tab}</td>
                      <td className="cell-code">{e.record_label ?? e.record_key}</td>
                      <td className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>{e.changed_fields.includes('*') ? 'whole record' : e.changed_fields.join(', ')}</td>
                      <td><Badge tone={TONE[e.status]}>{LABEL[e.status]}</Badge>{e.attempts > 0 && <span className="cell-muted"> ×{e.attempts}</span>}</td>
                      <td className="cell-muted">{e.sheet_rows?.length ? e.sheet_rows.join(', ') : '—'}</td>
                      <td className="cell-muted">{formatDateTime(e.synced_at ?? e.enqueued_at)}</td>
                      <td style={{ fontSize: 'var(--text-xs)', maxWidth: 320, color: e.status === 'FAILED' ? 'var(--danger-600)' : undefined }}>
                        {e.status === 'FAILED'
                          ? `${(e.last_error ?? '').slice(0, 200)} — next try ${relativeTime(e.next_attempt_at)}`
                          : e.conflicts?.length ? `${e.conflicts.length} field(s) were also changed in the sheet; the ERP value was written` : e.cells_written != null ? `${e.cells_written} cell(s) written` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </CardBody>
    </Card>
  );
}
