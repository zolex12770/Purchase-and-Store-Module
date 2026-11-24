/**
 * Admin > Data Management: Data integrity (read-only).
 *
 * Runs the shared integrity checks (backend domain/integrity-checks.ts, the same ones
 * `npm run db:doctor` runs) on request and shows, per area, each check's count, up to
 * five document numbers that open their screens, the likely cause and who decides.
 * Every check's rows can be paged here or downloaded as CSV. Nothing on this panel
 * changes data. Checks that need the Google sheets are shown as "Not verified" with
 * the reason, never as clean.
 *
 * The report is run on a click, not on page load: it reads every document table
 * (about three seconds on production's volume), and the embedded database answers
 * one statement at a time.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck, Play, RefreshCw, Download, ChevronDown, ChevronRight } from 'lucide-react';
import { api, requestWithMeta, type PageMeta } from '../../lib/api';
import { useDownload } from '../../lib/useDownload';
import {
  Badge, Banner, Button, Card, CardBody, CardHeader, Checkbox, ErrorState, LoadingBlock, Select,
} from '../../components/ui';
import { StatStrip } from '../../components/KpiCard';
import { formatDateTime } from '../../lib/format';
import {
  AREA_LABEL, AREA_ORDER, INTEGRITY_URL, SEVERITY_LABEL, countText, entityLink, groupChecks, severityTone,
  statusMeta, summaryLine, type IntegrityArea, type IntegrityCheckResult, type IntegrityReport, type IntegritySample,
} from '../../lib/integrity';

function SampleLinks({ samples }: { samples: IntegritySample[] }) {
  if (samples.length === 0) return <span className="cell-muted">—</span>;
  return (
    <div className="stack" style={{ gap: 2 }}>
      {samples.map((s, i) => {
        const to = entityLink(s.entity, s.entityId);
        return (
          <div key={`${s.docNo}-${s.entityId ?? ''}-${i}`} className="cell-wrap" title={s.detail}>
            {to ? <Link to={to} className="cell-code">{s.docNo}</Link> : <span className="cell-code">{s.docNo}</span>}
            {s.detail && <span className="cell-muted"> — {s.detail}</span>}
          </div>
        );
      })}
    </div>
  );
}

const ROWS_PAGE_SIZE = 50;

/** Every violation of one check, paged from the server. */
function CheckRows({ check }: { check: IntegrityCheckResult }) {
  const [page, setPage] = useState(1);
  const rows = useQuery({
    queryKey: ['integrity', 'rows', check.code, page],
    queryFn: () => requestWithMeta<IntegritySample[], PageMeta>(
      `${INTEGRITY_URL}/${encodeURIComponent(check.code)}/rows?page=${page}&pageSize=${ROWS_PAGE_SIZE}`),
  });
  if (rows.isLoading) return <LoadingBlock label="Loading rows…" height={80} />;
  if (rows.error) return <ErrorState error={rows.error} onRetry={() => void rows.refetch()} />;
  const meta = rows.data!.meta;
  return (
    <div style={{ padding: 'var(--space-2) 0' }}>
      <SampleLinks samples={rows.data!.data} />
      {meta.totalPages > 1 && (
        <div className="row" style={{ gap: 'var(--space-2)', alignItems: 'center', marginTop: 'var(--space-2)' }}>
          <Button size="xs" variant="secondary" disabled={!meta.hasPrev} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
          <span className="cell-muted">Page {meta.page} of {meta.totalPages} ({countText({ count: meta.total })} rows)</span>
          <Button size="xs" variant="secondary" disabled={!meta.hasNext} onClick={() => setPage((p) => p + 1)}>Next</Button>
        </div>
      )}
    </div>
  );
}

function CheckRow({ check, open, onToggle }: { check: IntegrityCheckResult; open: boolean; onToggle: () => void }) {
  const download = useDownload();
  const st = statusMeta(check);
  const runs = check.status === 'FINDINGS';
  return (
    <>
      <tr>
        <td className="cell-wrap" style={{ minWidth: 220 }}>
          <div>{check.label}</div>
          <div className="cell-muted">
            {check.code}{check.ref ? ` · audit ${check.ref}` : ''}{check.invariant ? ' · invariant' : ''}
          </div>
        </td>
        <td><Badge tone={severityTone(check.severity)}>{SEVERITY_LABEL[check.severity]}</Badge></td>
        <td className="right num" style={{ whiteSpace: 'nowrap' }}>
          <div>{countText(check)}</div>
          <div className="cell-muted">{check.count === null ? '' : check.unit}</div>
        </td>
        <td><Badge tone={st.tone}>{st.label}</Badge></td>
        <td className="cell-wrap" style={{ minWidth: 240 }}>
          {check.status === 'NOT_VERIFIED' || check.status === 'ERROR'
            ? <span className="cell-muted">{check.note}</span>
            : <SampleLinks samples={check.samples} />}
        </td>
        <td className="cell-wrap" style={{ minWidth: 220 }}>
          <div>{check.cause}</div>
          <div className="cell-muted">Decides: {check.decides}</div>
        </td>
        <td style={{ whiteSpace: 'nowrap' }}>
          {runs && (
            <div className="row" style={{ gap: 'var(--space-1)' }}>
              <Button size="xs" variant="ghost" icon={open ? <ChevronDown size={14} /> : <ChevronRight size={14} />} onClick={onToggle}>
                {open ? 'Hide rows' : 'All rows'}
              </Button>
              <Button
                size="xs" variant="ghost" icon={<Download size={14} />}
                onClick={() => void download(`${INTEGRITY_URL}/${encodeURIComponent(check.code)}/rows?format=csv`,
                  `Integrity_${check.code}.csv`, 'Could not download the rows')}
              >
                CSV
              </Button>
            </div>
          )}
        </td>
      </tr>
      {open && runs && (
        <tr>
          <td colSpan={7}><CheckRows check={check} /></td>
        </tr>
      )}
    </>
  );
}

export function IntegrityPanel() {
  const [requested, setRequested] = useState(false);
  const [showClean, setShowClean] = useState(false);
  const [area, setArea] = useState<IntegrityArea | ''>('');
  const [openCode, setOpenCode] = useState<string | null>(null);

  const report = useQuery({
    queryKey: ['integrity', 'report'],
    queryFn: () => api.get<IntegrityReport>(INTEGRITY_URL),
    enabled: requested,
    staleTime: Infinity,
    retry: false,
  });

  const r = report.data;
  const groups = r ? groupChecks(r.checks, { showClean, area }) : [];

  return (
    <Card>
      <CardHeader
        icon={<ShieldCheck size={18} />}
        title="Data integrity (read-only)"
        subtitle="Counts measured in the ERP's own tables. Nothing here changes data; checks that need the Google sheets are listed as not verified."
        actions={(
          <Button
            size="sm"
            variant={r ? 'secondary' : 'primary'}
            icon={r ? <RefreshCw size={14} /> : <Play size={14} />}
            loading={report.isFetching}
            onClick={() => { if (!requested) setRequested(true); else void report.refetch(); }}
          >
            {r ? 'Run again' : 'Run checks'}
          </Button>
        )}
      />
      <CardBody>
        {!requested && (
          <p className="cell-muted" style={{ margin: 0 }}>
            Runs every integrity check of the data audit (items, indents, purchase orders, GRNs, requisitions, stock and the
            Google sync) and lists what each one found, with up to five document numbers, the likely cause and who decides.
          </p>
        )}
        {requested && report.isLoading && <LoadingBlock label="Running the integrity checks…" height={120} />}
        {report.error && <ErrorState error={report.error} onRetry={() => void report.refetch()} />}
        {r && (
          <div className="stack" style={{ gap: 'var(--space-3)' }}>
            <StatStrip
              label="Integrity summary"
              items={[
                { label: 'Checks run', value: `${r.summary.verified} / ${r.summary.checks}` },
                { label: 'With findings', value: r.summary.withFindings, tone: r.summary.withFindings > 0 ? 'warning' : 'success' },
                { label: 'Clean', value: r.summary.clean, tone: 'success' },
                { label: 'Not verified', value: r.summary.notVerified, sub: 'need the Google sheets' },
                ...(r.summary.failed > 0 ? [{ label: 'Could not run', value: r.summary.failed, tone: 'danger' as const }] : []),
                { label: 'Invariants failing', value: r.summary.invariantFailures, tone: r.summary.invariantFailures > 0 ? 'danger' : 'success' },
              ]}
            />
            <div className="cell-muted">
              {summaryLine(r)} Generated {formatDateTime(r.generatedAt)}{r.schemaVersion ? ` · schema ${r.schemaVersion}` : ''}.
            </div>
            {r.summary.failed > 0 && (
              <Banner tone="danger">
                {r.summary.failed} check(s) could not run; their counts are unknown, not zero. The reason is shown on each.
              </Banner>
            )}
            <div className="row" style={{ gap: 'var(--space-3)', alignItems: 'center', flexWrap: 'wrap' }}>
              <Select
                value={area}
                onChange={(e) => setArea(e.target.value as IntegrityArea | '')}
                aria-label="Area"
                style={{ maxWidth: 240 }}
                placeholder="All areas"
                options={AREA_ORDER.map((a) => ({ value: a, label: AREA_LABEL[a] }))}
              />
              <Checkbox label="Show clean checks" checked={showClean} onChange={setShowClean} />
            </div>
            <div className="table-wrap">
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>Check</th><th>Severity</th><th className="right">Count</th><th>State</th>
                    <th>Examples</th><th>Likely cause / who decides</th><th />
                  </tr>
                </thead>
                <tbody>
                  {groups.map((g) => (
                    <GroupRows key={g.area} label={g.label} hiddenClean={g.hiddenClean} checks={g.checks}
                               openCode={openCode} setOpenCode={setOpenCode} />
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

function GroupRows({ label, checks, hiddenClean, openCode, setOpenCode }: {
  label: string; checks: IntegrityCheckResult[]; hiddenClean: number;
  openCode: string | null; setOpenCode: (c: string | null) => void;
}) {
  return (
    <>
      <tr>
        <td colSpan={7} style={{ fontWeight: 600, background: 'var(--surface-2)' }}>
          {label}
          {hiddenClean > 0 && <span className="cell-muted" style={{ fontWeight: 400 }}> · {hiddenClean} clean check(s) hidden</span>}
        </td>
      </tr>
      {checks.map((c) => (
        <CheckRow key={c.code} check={c} open={openCode === c.code}
                  onToggle={() => setOpenCode(openCode === c.code ? null : c.code)} />
      ))}
    </>
  );
}
