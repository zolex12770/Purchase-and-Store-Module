/**
 * System Health › Inventory Database spreadsheet (p3-invsheet; backend /inventory-db).
 *
 * The ERP-owned "Inventory Database" spreadsheet the ERP writes in the format of the five
 * inventory workbooks: whether it is configured on this server, the last run, every tab's
 * ERP rows against the rows read back from the sheet, open failures, and the actions
 * (sync.admin). An action is only QUEUED by the server — the worker starts it within a
 * minute — so the screen says "queued" and shows the outcome when the next status arrives.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sheet } from 'lucide-react';
import { api } from '../../lib/api';
import { useToast } from '../Toast';
import { Badge, Banner, Button, Card, CardBody, CardHeader, DetailGrid, DetailItem } from '../ui';
import { formatIst } from './healthModel';
import { count, text } from '../../lib/format';

interface InvDbTab {
  key: string; title: string; category: string | null;
  erp_rows?: number | null; sheet_rows?: number | null; verify_status?: string | null; verify_note?: string | null;
  verified_at?: string | null; last_written_at?: string | null; needs_rewrite?: boolean; last_error?: string | null;
}
interface InvDbStatus {
  configured: boolean; enabled: boolean; reason: string | null; spreadsheetId: string | null; spreadsheetUrl: string | null;
  intervalMinutes: number; running: boolean; adopted: boolean;
  state: null | {
    last_success_at: string | null; last_full_export_at: string | null; last_verified_at: string | null; last_attempt_at: string | null;
    last_error: string | null; consecutive_failures: number; next_attempt_at: string | null;
    full_export_requested_at: string | null; run_requested_at: string | null; deep_verify_requested_at: string | null;
  };
  lastRun: null | { status: string; full: boolean; durationMs: number; apiCalls: { reads: number; writes: number }; message: string; startedAt: string };
  tabs: InvDbTab[];
  failures: { id: number; tab_key: string | null; operation: string; error: string; attempts: number; last_failed_at: string }[];
}

const VERIFY_TONE: Record<string, 'success' | 'warning' | 'danger' | 'neutral'> = {
  CELLS_OK: 'success', KEYS_OK: 'success', DRIFT: 'warning', MISMATCH: 'danger',
};

export function InventoryDbPanel({ canRun }: { canRun: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ['inventory-db', 'status'],
    queryFn: () => api.get<InvDbStatus>('/inventory-db/status'),
    refetchInterval: (q) => (q.state.data?.running ? 10_000 : 60_000),
  });
  const action = useMutation({
    mutationFn: (path: 'run' | 'full-export' | 'verify' | 'retry') => api.post<{ queued: string; message: string }>(`/inventory-db/${path}`),
    onSuccess: (r) => { toast.info('Queued', r.message); void qc.invalidateQueries({ queryKey: ['inventory-db', 'status'] }); },
    onError: (err) => toast.fromError(err, 'The request was not accepted.'),
  });
  const s = status.data;
  const active = Boolean(s?.configured && s?.enabled);

  return (
    <Card>
      <CardHeader
        icon={<Sheet size={16} />}
        title="Inventory Database spreadsheet"
        subtitle="The ERP-owned copy of all inventory data, in the format of the five inventory workbooks (written by the ERP, never read back into stock)"
        actions={canRun && active ? (
          <div className="row" style={{ gap: 'var(--space-2)', flexWrap: 'wrap' }}>
            <Button variant="secondary" size="sm" loading={action.isPending && action.variables === 'run'} onClick={() => action.mutate('run')}>Export changes now</Button>
            <Button variant="secondary" size="sm" loading={action.isPending && action.variables === 'verify'} onClick={() => action.mutate('verify')}>Verify every cell</Button>
            <Button variant="secondary" size="sm" loading={action.isPending && action.variables === 'full-export'} onClick={() => action.mutate('full-export')}>Full re-export</Button>
            {(s?.failures.length ?? 0) > 0 && (
              <Button variant="secondary" size="sm" loading={action.isPending && action.variables === 'retry'} onClick={() => action.mutate('retry')}>Retry failed</Button>
            )}
          </div>
        ) : undefined}
      />
      <CardBody>
        {status.isLoading ? (
          <div className="cell-muted">Checking…</div>
        ) : !s ? (
          <Banner tone="danger">The Inventory Database status could not be read ({status.error instanceof Error ? status.error.message : 'no answer'}).</Banner>
        ) : (
          <div className="stack" style={{ gap: 'var(--space-3)' }}>
            {!s.configured && <Banner tone="info">Not configured on this server: {text(s.reason)}</Banner>}
            {s.configured && !s.enabled && <Banner tone="info">Configured but switched off (GOOGLE_INV_DB_SYNC_ENABLED is not true): nothing is written.</Banner>}
            {s.state?.last_error && <Banner tone="danger">Last run failed: {s.state.last_error}</Banner>}
            <DetailGrid cols={3}>
              <DetailItem label="Export">
                <Badge tone={active ? 'success' : 'neutral'}>{active ? (s.running ? 'Running now' : 'On') : 'Off'}</Badge>
              </DetailItem>
              <DetailItem label="Spreadsheet">
                {s.spreadsheetUrl ? <a href={s.spreadsheetUrl} target="_blank" rel="noreferrer">Open the spreadsheet</a> : '—'}
              </DetailItem>
              <DetailItem label="Interval">{active ? `every ${s.intervalMinutes} min` : '—'}</DetailItem>
              <DetailItem label="Last success">{s.state?.last_success_at ? formatIst(s.state.last_success_at) : 'Never'}</DetailItem>
              <DetailItem label="Last full export">{s.state?.last_full_export_at ? formatIst(s.state.last_full_export_at) : 'Never'}</DetailItem>
              <DetailItem label="Last cell-by-cell verification">{s.state?.last_verified_at ? formatIst(s.state.last_verified_at) : 'Never'}</DetailItem>
              <DetailItem label="Failures in a row">
                <span style={{ color: (s.state?.consecutive_failures ?? 0) > 0 ? 'var(--tone-danger-fg)' : undefined }}>{count(s.state?.consecutive_failures ?? 0)}</span>
              </DetailItem>
              <DetailItem label="Waiting">
                {[s.state?.full_export_requested_at && 'full re-export', s.state?.deep_verify_requested_at && 'verification', s.state?.run_requested_at && 'export of changes']
                  .filter(Boolean).join(', ') || '—'}
              </DetailItem>
              <DetailItem label="Last run">
                {s.lastRun ? `${s.lastRun.status}${s.lastRun.full ? ' (full)' : ''}, ${Math.round(s.lastRun.durationMs / 1000)} s, ${s.lastRun.apiCalls.writes} write / ${s.lastRun.apiCalls.reads} read call(s)` : '—'}
              </DetailItem>
            </DetailGrid>
            {s.lastRun?.message && <div className="cell-muted">{s.lastRun.message}</div>}

            <div style={{ overflowX: 'auto' }}>
              <table className="table" style={{ width: '100%', fontSize: 'var(--fs-13)' }}>
                <thead>
                  <tr><th>Tab</th><th style={{ textAlign: 'right' }}>ERP rows</th><th style={{ textAlign: 'right' }}>Rows on the sheet</th><th>Read-back</th><th>Last written</th><th>Note</th></tr>
                </thead>
                <tbody>
                  {s.tabs.map((t) => {
                    const differs = t.erp_rows != null && t.sheet_rows != null && t.erp_rows !== t.sheet_rows;
                    return (
                      <tr key={t.key}>
                        <td>{t.title}</td>
                        <td style={{ textAlign: 'right' }}>{t.erp_rows == null ? '—' : count(t.erp_rows)}</td>
                        <td style={{ textAlign: 'right', color: differs ? 'var(--tone-danger-fg)' : undefined }}>{t.sheet_rows == null ? '—' : count(t.sheet_rows)}</td>
                        <td>{t.verify_status ? <Badge tone={VERIFY_TONE[t.verify_status] ?? 'neutral'}>{t.verify_status === 'CELLS_OK' ? 'Every cell matches' : t.verify_status === 'KEYS_OK' ? 'Rows match' : t.verify_status}</Badge> : '—'}</td>
                        <td>{t.last_written_at ? formatIst(t.last_written_at) : '—'}</td>
                        <td className="cell-muted">{text(t.last_error || (t.verify_status === 'CELLS_OK' || t.verify_status === 'KEYS_OK' ? '' : t.verify_note) || '')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {s.failures.length > 0 && (
              <div>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>Open failures</div>
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {s.failures.map((f) => (
                    <li key={f.id}>{f.tab_key ?? 'run'} · {f.operation} · {count(f.attempts)} attempt(s), last {formatIst(f.last_failed_at)}: {f.error}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
