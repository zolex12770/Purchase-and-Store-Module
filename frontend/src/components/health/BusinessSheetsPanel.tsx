/**
 * System Health › Business sheets: the masters, indent and PO sheets the Live Sync
 * reads (backend google-sync), its last attempt, last finished run and last success,
 * the last finished run sheet by sheet, and the open issues: grouped with what they
 * mean and what to do, then listed one by one with a resolve that needs a note.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileSpreadsheet, Play, RefreshCw } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useToast } from '../Toast';
import { DataTable, type Column } from '../DataTable';
import { StatStrip } from '../KpiCard';
import {
  Badge, Button, Card, CardBody, CardHeader, DetailGrid, DetailItem, EmptyState, SectionTitle, Select, StatusBadge,
} from '../ui';
import { useDebounced } from '../simple';
import { count, text } from '../../lib/format';
import {
  CONNECTION_LABEL, SEVERITY_TONE, everyMinutes, formatIst, sheetNeedsLook,
  type Diagnostics, type HealthIssue, type IssueSeverity, type JobSummary,
} from './healthModel';
import { NoteDialog } from './NoteDialog';

type Business = Diagnostics['businessSync'];

interface IssueFilter {
  page: number;
  sheet: string;
  severity: '' | IssueSeverity;
  code: string;
  state: 'open' | 'resolved' | 'all';
  search: string;
}
const OPEN_ISSUES: IssueFilter = { page: 1, sheet: '', severity: '', code: '', state: 'open', search: '' };
const ISSUE_LIST_ID = 'system-health-issues';

const SEVERITY_LABEL: Record<IssueSeverity, string> = { CONFLICT: 'Conflict', ERROR: 'Error', WARNING: 'Warning' };

/** One job of the three the panel names: its status, when, how it was started and how long it took. */
function JobLine({ job, empty }: { job: JobSummary | null; empty: string }) {
  if (!job) return <span className="cell-muted">{empty}</span>;
  return (
    <div>
      <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <StatusBadge status={job.status} />
        <span>{job.finishedAt ? formatIst(job.finishedAt) : `Started ${formatIst(job.startedAt)}`}</span>
      </span>
      <div className="cell-muted">
        Run #{job.id} · {job.trigger.toLowerCase()}
        {job.durationMs ? ` · ${(job.durationMs / 1000).toFixed(1)} s` : ''}
      </div>
    </div>
  );
}

const prettyJson = (v: unknown) => (v === null || v === undefined ? '—' : JSON.stringify(v, null, 1));

export function BusinessSheetsPanel({ data, canRun }: { data: Business; canRun: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [filter, setFilter] = useState<IssueFilter>(OPEN_ISSUES);

  const run = useMutation({
    mutationFn: (dryRun: boolean) => api.post<{ status: string; message: string }>('/google-sync/run', { dryRun }),
    onSuccess: (res, dryRun) => {
      // A dry run reads the sheets and writes nothing (backend engine.ts), whatever it reports.
      const message = dryRun ? `Nothing was written. ${res.message}` : res.message;
      if (res.status === 'SUCCESS') toast.success(dryRun ? 'Dry run finished' : 'Business sheets updated', message);
      else if (res.status === 'PARTIAL') toast.warning(dryRun ? 'Dry run finished with issues' : 'Updated, with issues to review', message);
      else toast.error(dryRun ? 'Dry run failed' : 'The update failed', message);
      void qc.invalidateQueries({ queryKey: ['system-health'] });
      void qc.invalidateQueries({ queryKey: ['sync'] });
      if (!dryRun) {
        void qc.invalidateQueries({ queryKey: ['items'] });
        void qc.invalidateQueries({ queryKey: ['suppliers'] });
        void qc.invalidateQueries({ queryKey: ['lookups'] });
      }
    },
    onError: (err) => toast.fromError(err),
  });

  const runBlocked = data.connection === 'NOT_CONFIGURED' || data.running || run.isPending;
  const runTitle = data.connection === 'NOT_CONFIGURED' ? 'No Google connection is configured on this server.'
    : data.running ? 'A run is in progress.' : undefined;

  const showGroup = (g: Business['issueGroups'][number]) => {
    setFilter({ ...OPEN_ISSUES, sheet: g.sheet, severity: g.severity, code: g.code });
    document.getElementById(ISSUE_LIST_ID)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const sheetOptions = [...new Set([...data.sheets.map((s) => s.sheet), ...data.issueGroups.map((g) => g.sheet), filter.sheet].filter(Boolean))].sort();
  const codeOptions = [...new Set([...data.issueGroups.map((g) => g.code), filter.code].filter(Boolean))].sort();

  return (
    <Card>
      <CardHeader
        icon={<FileSpreadsheet size={16} />}
        title="Business sheets"
        subtitle="Masters, purchase indents and purchase orders read from the Google Sheet by Live Sync"
        actions={canRun ? (
          <>
            <Button variant="secondary" size="sm" icon={<Play size={13} />} disabled={runBlocked} title={runTitle}
                    loading={run.isPending && run.variables === true} onClick={() => run.mutate(true)}>
              Dry run
            </Button>
            <Button variant="primary" size="sm" icon={<RefreshCw size={13} />} disabled={runBlocked} title={runTitle}
                    loading={run.isPending && run.variables === false} onClick={() => run.mutate(false)}>
              Run now
            </Button>
          </>
        ) : undefined}
      />
      <CardBody>
        <div className="stack" style={{ gap: 'var(--space-5)' }}>
          <DetailGrid cols={4}>
            <DetailItem label="Live Sync">
              <Badge tone={data.enabled ? 'success' : 'neutral'}>{data.enabled ? 'On' : 'Off'}</Badge>
              <div className="cell-muted">The switch is in <Link to="/admin/sync">Admin › Google Sheets sync</Link>.</div>
            </DetailItem>
            <DetailItem label="Connection">
              <Badge tone={data.connection === 'NOT_CONFIGURED' ? 'warning' : 'success'}>{CONNECTION_LABEL[data.connection] ?? data.connection}</Badge>
              {data.connectionNote && <div className="cell-muted cell-wrap">{data.connectionNote}</div>}
            </DetailItem>
            <DetailItem label="Interval">{everyMinutes(data.intervalMinutes)}</DetailItem>
            <DetailItem label="Running now">
              {data.running ? <Badge tone="info">Running</Badge> : 'No'}
            </DetailItem>
          </DetailGrid>

          <DetailGrid cols={3}>
            <DetailItem label="Last attempt">
              <JobLine job={data.lastAttempt} empty="No run has started yet" />
              {data.lastAttempt?.message && <div className="cell-muted cell-wrap" style={{ marginTop: 4 }}>{data.lastAttempt.message}</div>}
            </DetailItem>
            <DetailItem label="Last finished run"><JobLine job={data.lastCompleted} empty="No run has finished yet" /></DetailItem>
            <DetailItem label="Last successful run"><JobLine job={data.lastSuccess} empty="No run has succeeded yet" /></DetailItem>
          </DetailGrid>

          <div>
            <SectionTitle>Last finished run, sheet by sheet</SectionTitle>
            {!data.lastCompleted ? (
              <EmptyState title="No run has finished yet" message="A dry run reads every sheet without writing anything." />
            ) : data.sheets.length === 0 ? (
              <EmptyState title="That run reported no sheet" message={data.lastCompleted.message ?? undefined} />
            ) : (
              <div className="table-wrap">
                <table className="table table-compact">
                  <thead>
                    <tr>
                      <th>Sheet</th><th>Target</th><th className="right">Read</th><th className="right">Created</th>
                      <th className="right">Updated</th>
                      <th className="right" title="Rows already up to date, blank or incomplete: nothing was written">Skipped</th>
                      <th className="right">Rejected</th><th className="right">Conflicts</th><th>Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.sheets.map((s) => (
                      <tr key={s.sheet}>
                        <td className="cell-strong">{s.sheet}</td>
                        <td className="cell-code">{s.entity}</td>
                        <td className="right num">{s.rowsRead === null ? '—' : count(s.rowsRead)}</td>
                        <td className="right num">{count(s.inserted)}</td>
                        <td className="right num">{count(s.updated)}</td>
                        <td className="right num">{count(s.unchanged)}</td>
                        <td className="right num" style={{ color: s.rejected > 0 ? 'var(--tone-danger-fg)' : undefined }}>{count(s.rejected)}</td>
                        <td className="right num" style={{ color: s.conflicts > 0 ? 'var(--tone-pending-fg)' : undefined }}>{count(s.conflicts)}</td>
                        <td className="cell-wrap" style={{ minWidth: 200, color: sheetNeedsLook(s) ? 'var(--text-1)' : 'var(--text-3)' }}>{text(s.message)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div>
            <SectionTitle>Open issues</SectionTitle>
            <StatStrip
              label="Open business-sheet issues"
              items={[
                { label: 'Open issues', value: count(data.openIssues.total), tone: data.openIssues.total > 0 ? 'warning' : 'success' },
                { label: 'Conflicts', value: count(data.openIssues.conflicts), tone: data.openIssues.conflicts > 0 ? 'warning' : 'default', title: 'The sheet disagrees with an ERP record; the ERP record was kept.' },
                { label: 'Errors', value: count(data.openIssues.errors), tone: data.openIssues.errors > 0 ? 'danger' : 'default', title: 'A row that could not be read or applied.' },
                { label: 'Warnings', value: count(data.openIssues.warnings), tone: 'default', title: 'Applied, but worth correcting on the sheet.' },
              ]}
            />
            {data.issueGroups.length > 0 && (
              <div className="table-wrap" style={{ marginTop: 'var(--space-3)' }}>
                <table className="table table-compact">
                  <thead>
                    <tr>
                      <th>Sheet</th><th className="center">Severity</th><th>Code</th><th className="right">Issues</th>
                      <th>First seen</th><th>Last seen</th><th>What it means</th><th>What to do</th><th />
                    </tr>
                  </thead>
                  <tbody>
                    {data.issueGroups.map((g) => (
                      <tr key={`${g.sheet}|${g.severity}|${g.code}`}>
                        <td className="cell-strong">{g.sheet}</td>
                        <td className="center"><Badge tone={SEVERITY_TONE[g.severity] ?? 'neutral'}>{SEVERITY_LABEL[g.severity] ?? g.severity}</Badge></td>
                        <td><Badge tone="neutral" plain>{g.code}</Badge></td>
                        <td className="right num">{count(g.count)}</td>
                        <td className="cell-muted">{formatIst(g.firstSeen)}</td>
                        <td className="cell-muted">{formatIst(g.lastSeen)}</td>
                        <td className="cell-wrap" style={{ minWidth: 220 }}>{g.meaning}</td>
                        <td className="cell-wrap" style={{ minWidth: 220 }}>{g.action}</td>
                        <td className="right">
                          <Button variant="ghost" size="sm" onClick={() => showGroup(g)}>Show issues</Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div id={ISSUE_LIST_ID}>
            <SectionTitle>Issue list</SectionTitle>
            <IssueList filter={filter} onFilterChange={setFilter} sheetOptions={sheetOptions} codeOptions={codeOptions} />
          </div>
        </div>
      </CardBody>
    </Card>
  );
}

/** GET /system-health/issues, paged and filtered; an open issue resolves with a note (audited). */
function IssueList({
  filter, onFilterChange, sheetOptions, codeOptions,
}: {
  filter: IssueFilter;
  onFilterChange: (f: IssueFilter) => void;
  sheetOptions: string[];
  codeOptions: string[];
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [pageSize, setPageSize] = useState(25);
  const [resolving, setResolving] = useState<HealthIssue | null>(null);
  const search = useDebounced(filter.search.trim(), 300);
  // Any new filter starts again at the first page.
  const set = (patch: Partial<Omit<IssueFilter, 'page'>>) => onFilterChange({ ...filter, ...patch, page: 1 });

  const params = {
    page: filter.page, pageSize, state: filter.state,
    sheet: filter.sheet || undefined, severity: filter.severity || undefined, code: filter.code || undefined, search: search || undefined,
  };
  const issues = useQuery({
    queryKey: ['system-health', 'issues', params],
    queryFn: () => api.getWithMeta<HealthIssue[], PageMeta>(`/system-health/issues${qs(params)}`),
  });

  const resolve = useMutation({
    mutationFn: ({ id, note }: { id: number; note: string }) => api.post<{ message?: string }>(`/system-health/issues/${id}/resolve`, { note }),
    onSuccess: (res) => {
      toast.success('Issue resolved', res?.message);
      setResolving(null);
      void qc.invalidateQueries({ queryKey: ['system-health'] });
      void qc.invalidateQueries({ queryKey: ['sync'] });
    },
    onError: (err) => toast.fromError(err),
  });

  const filtered = Boolean(filter.sheet || filter.severity || filter.code || filter.search.trim()) || filter.state !== 'open';

  const columns: Column<HealthIssue>[] = [
    {
      key: 'severity', header: 'Severity', align: 'center', width: '104px',
      render: (i) => <Badge tone={SEVERITY_TONE[i.severity] ?? 'neutral'}>{SEVERITY_LABEL[i.severity] ?? i.severity}</Badge>,
    },
    {
      key: 'sheet', header: 'Sheet',
      render: (i) => (
        <div>
          <span className="cell-strong">{i.sheet}</span>
          {(i.row !== null || i.column) && (
            <div className="cell-muted">{[i.row !== null ? `Row ${i.row}` : null, i.column].filter(Boolean).join(' · ')}</div>
          )}
        </div>
      ),
    },
    { key: 'record', header: 'Record', render: (i) => <span className="cell-code">{text(i.businessKey)}</span> },
    { key: 'code', header: 'Code', render: (i) => <Badge tone="neutral" plain>{i.code}</Badge> },
    {
      key: 'message', header: 'What happened',
      render: (i) => (
        <div className="cell-wrap" style={{ maxWidth: 460, lineHeight: 1.5 }}>
          {i.message}
          {i.rawValue && <div className="cell-muted">Sheet value: {i.rawValue}</div>}
        </div>
      ),
    },
    { key: 'first', header: 'First seen', render: (i) => <span className="cell-muted">{formatIst(i.firstSeen)}</span> },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: '120px',
      render: (i) => (i.resolvedAt ? (
        <span title={i.resolution ?? undefined}><StatusBadge status="RESOLVED" /></span>
      ) : (
        <Button variant="ghost" size="sm" onClick={(e) => { e.stopPropagation(); setResolving(i); }}>Resolve</Button>
      )),
    },
  ];

  return (
    <>
      <DataTable
        columns={columns}
        rows={issues.data?.data ?? []}
        rowKey={(i) => i.id}
        loading={issues.isLoading}
        error={issues.error}
        onRetry={() => void issues.refetch()}
        meta={issues.data?.meta}
        onPageChange={(page) => onFilterChange({ ...filter, page })}
        onPageSizeChange={(size) => { setPageSize(size); onFilterChange({ ...filter, page: 1 }); }}
        search={filter.search}
        onSearchChange={(v) => set({ search: v })}
        searchPlaceholder="Search record, message or value"
        compact
        emptyTitle={filtered ? 'No issue matches these filters' : 'No open issues'}
        emptyMessage={filtered ? 'Change or clear the filters.' : 'Every sheet row either applied cleanly or matched the ERP.'}
        toolbar={
          <div className="row" style={{ gap: 'var(--space-2)', flexWrap: 'wrap' }}>
            <Select aria-label="Issue state" value={filter.state} onChange={(e) => set({ state: e.target.value as IssueFilter['state'] })}
                    options={[{ value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }, { value: 'all', label: 'Open and resolved' }]} />
            <Select aria-label="Sheet" value={filter.sheet} onChange={(e) => set({ sheet: e.target.value })} placeholder="Every sheet"
                    options={sheetOptions.map((s) => ({ value: s, label: s }))} />
            <Select aria-label="Severity" value={filter.severity} onChange={(e) => set({ severity: e.target.value as IssueFilter['severity'] })} placeholder="Every severity"
                    options={(Object.keys(SEVERITY_LABEL) as IssueSeverity[]).map((s) => ({ value: s, label: SEVERITY_LABEL[s] }))} />
            <Select aria-label="Code" value={filter.code} onChange={(e) => set({ code: e.target.value })} placeholder="Every code"
                    options={codeOptions.map((c) => ({ value: c, label: c }))} />
            {filtered && <Button variant="ghost" size="sm" onClick={() => onFilterChange(OPEN_ISSUES)}>Clear filters</Button>}
          </div>
        }
      />

      <NoteDialog
        open={resolving !== null}
        title="Resolve sheet issue"
        subtitle={resolving ? `${resolving.sheet} · ${resolving.businessKey ?? (resolving.row !== null ? `row ${resolving.row}` : resolving.code)}` : undefined}
        label="How was this resolved?"
        placeholder="e.g. The sheet row was a duplicate and has been deleted on the sheet."
        confirmLabel="Mark resolved"
        busy={resolve.isPending}
        onClose={() => { if (!resolve.isPending) setResolving(null); }}
        onConfirm={(note) => resolving && resolve.mutate({ id: resolving.id, note })}
      >
        {resolving && (
          <div className="stack" style={{ gap: 'var(--space-3)', marginBottom: 'var(--space-4)' }}>
            <div className="cell-wrap" style={{ fontSize: 'var(--fs-14)', color: 'var(--text-2)', lineHeight: 1.55 }}>{resolving.message}</div>
            {(resolving.existingValue != null || resolving.incomingValue != null) && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--space-3)' }}>
                {([['In the ERP', resolving.existingValue], ['In the sheet', resolving.incomingValue]] as const).map(([label, value]) => (
                  <div key={label} style={{ padding: 'var(--space-3)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', minWidth: 0 }}>
                    <div style={{ fontSize: 'var(--fs-12)', fontWeight: 600, color: 'var(--text-3)', marginBottom: 4 }}>{label}</div>
                    <pre style={{ fontSize: 'var(--fs-12)', fontFamily: 'var(--font-mono)', whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0 }}>
                      {prettyJson(value)}
                    </pre>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </NoteDialog>
    </>
  );
}
