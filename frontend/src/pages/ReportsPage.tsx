/**
 * Reports & Statutory Registers (p3/reports): the 37 registers the server lists in
 * /reports/catalog (only those this user's rights open), each read page by page from
 * /reports/:key with the same filters its Excel / PDF / CSV copy uses (/reports/:key/export).
 *
 * A failed request is shown as an error with the server's reason, never as "no records";
 * an empty register says whether nothing matches the filters or nothing is recorded at all.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { BarChart3, Boxes, Download, FileSpreadsheet, FileText, Layers, RefreshCw, ShoppingCart, X } from 'lucide-react';
import { api, qs } from '../lib/api';
import { useDownload } from '../lib/useDownload';
import { useToast } from '../components/Toast';
import { PageHeader } from '../layout/AppShell';
import {
  Badge, Banner, Button, Card, CardBody, EmptyState, ErrorState, Input, LoadingBlock, Select, Tabs,
} from '../components/ui';
import { count, DATE_PRESETS, datePresetKeyFor, type DatePresetKey } from '../lib/format';
import { useDebounced } from '../components/simple';
import {
  EXPORT_ROW_CAPS, hasUserFilters, isNumericColumn, reportCellText, reportQuery, statusTone,
  type ExportFormat, type ReportCatalogEntry, type ReportCatalogMeta, type ReportColumn, type ReportFilterState,
  type ReportPageMeta, type ReportRow,
} from '../lib/reportFormat';

const GROUP_ICONS: Record<string, ReactNode> = {
  purchase: <ShoppingCart size={15} />,
  store: <Boxes size={15} />,
  'job-work': <Layers size={15} />,
};

const PAGE_SIZES = [25, 50, 100, 200];
const EMPTY_FILTERS: ReportFilterState = { fromDate: '', toDate: '', search: '', options: {}, dims: {} };

const FORMAT_LABEL: Record<ExportFormat, string> = { xlsx: 'Excel', pdf: 'PDF', csv: 'CSV' };

function Cell({ value, column, words }: { value: unknown; column: ReportColumn; words: Record<string, string> }) {
  const text = reportCellText(value, column, words);
  if (column.type === 'status' && text !== '—') {
    return <Badge tone={statusTone(value)} dot>{text}</Badge>;
  }
  if (column.type === 'code' && text !== '—') {
    return <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{text}</span>;
  }
  return <>{text}</>;
}

export default function ReportsPage() {
  const toast = useToast();
  const download = useDownload();
  const [params, setParams] = useSearchParams();
  const [group, setGroup] = useState<string>('ALL');
  const [filters, setFilters] = useState<ReportFilterState>(EMPTY_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [exporting, setExporting] = useState<ExportFormat | null>(null);
  const debouncedSearch = useDebounced(filters.search.trim(), 300);
  // Typed dimension filters settle like the search: one request when the typing stops.
  const debouncedDims = useDebounced(filters.dims, 300);

  const catalogQ = useQuery({
    queryKey: ['reports-catalog'],
    queryFn: () => api.getWithMeta<ReportCatalogEntry[], ReportCatalogMeta>('/reports/catalog'),
    staleTime: 300_000,
  });
  const entries = useMemo(() => catalogQ.data?.data ?? [], [catalogQ.data]);
  const catalogMeta = catalogQ.data?.meta;
  const words = catalogMeta?.statusWords ?? {};

  const inGroup = useMemo(() => (group === 'ALL' ? entries : entries.filter((e) => e.group === group)), [entries, group]);
  const requestedKey = params.get('report') ?? '';
  const entry: ReportCatalogEntry | null = entries.find((e) => e.key === requestedKey) ?? inGroup[0] ?? null;

  const selectReport = (key: string) => {
    setParams((p) => { const next = new URLSearchParams(p); next.set('report', key); return next; }, { replace: true });
    setFilters(EMPTY_FILTERS);
    setPage(1);
  };
  const changeFilters = (patch: Partial<ReportFilterState>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };

  const query = useMemo(
    () => (entry ? reportQuery(entry, { ...filters, search: debouncedSearch, dims: debouncedDims }) : {}),
    [entry, filters, debouncedSearch, debouncedDims],
  );

  const reportQ = useQuery({
    queryKey: ['report', entry?.key ?? '', query, page, pageSize],
    queryFn: () => api.getWithMeta<ReportRow[], ReportPageMeta>(`/reports/${entry!.key}${qs({ ...query, page, pageSize })}`),
    enabled: Boolean(entry),
    staleTime: 30_000,
    // Keep the rows on screen while the next page of the SAME register loads; another
    // register's rows are never shown under this one's columns.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === (entry?.key ?? '') ? keepPreviousData(prev) : undefined),
  });

  const rows = reportQ.data?.data ?? [];
  const meta = reportQ.data?.meta;
  const columns = meta?.columns ?? entry?.columns ?? [];
  const total = meta?.total ?? 0;
  const totalPages = meta?.totalPages ?? 1;
  const hasTotals = columns.some((c) => c.total);
  const filtered = entry ? hasUserFilters(entry, { ...filters, search: debouncedSearch, dims: debouncedDims }) : false;
  // The period presets (owner, 2-Dec: Today, Yesterday, This Week, This Month, Custom).
  const preset = datePresetKeyFor(filters.fromDate, filters.toDate);
  const applyPreset = (key: DatePresetKey) => {
    if (key === 'CUSTOM') return;
    const range = DATE_PRESETS.find((p) => p.key === key)?.getRange();
    if (range) changeFilters({ fromDate: range.dateFrom, toDate: range.dateTo });
  };

  const runExport = async (format: ExportFormat) => {
    if (!entry) return;
    setExporting(format);
    const ext = format;
    const ok = await download(
      `/reports/${entry.key}/export${qs({ ...query, format })}`,
      `${entry.title}.${ext}`,
      `Could not export the ${entry.title}`,
    );
    setExporting(null);
    if (ok) toast.success(`${entry.title}: ${FORMAT_LABEL[format]} copy downloaded`);
  };

  const exportBlocked = (format: ExportFormat): string | null => {
    if (!entry) return 'Choose a register.';
    if (!entry.canExport) return `Exporting needs the ${entry.exportRights.join(' or ')} right.`;
    if (reportQ.isError) return 'The register could not be read, so there is nothing to export.';
    if (!meta) return 'Wait for the register to load.';
    if (total > EXPORT_ROW_CAPS[format]) {
      return `${count(total)} rows match: a ${FORMAT_LABEL[format]} copy holds at most ${count(EXPORT_ROW_CAPS[format])}. Narrow the dates or search.`;
    }
    return null;
  };

  const groupTabs = [
    { key: 'ALL', label: `All registers (${catalogMeta?.visible ?? entries.length})`, icon: <BarChart3 size={15} /> },
    ...(catalogMeta?.groups ?? []).map((g) => ({ key: g.key, label: `${g.label} (${g.visible})`, icon: GROUP_ICONS[g.key] })),
  ];

  const headerActions = (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <Button
        variant="secondary"
        size="sm"
        icon={<RefreshCw size={13} className={reportQ.isFetching ? 'animate-spin' : ''} />}
        onClick={() => { void catalogQ.refetch(); void reportQ.refetch(); }}
      >
        Refresh
      </Button>
      {(['xlsx', 'pdf', 'csv'] as ExportFormat[]).map((format) => {
        const blocked = exportBlocked(format);
        return (
          <Button
            key={format}
            variant={format === 'xlsx' ? 'primary' : 'secondary'}
            size="sm"
            icon={format === 'xlsx' ? <FileSpreadsheet size={13} /> : format === 'pdf' ? <FileText size={13} /> : <Download size={13} />}
            disabled={Boolean(blocked) || exporting !== null}
            title={blocked ?? `Download the ${count(total)} rows shown by these filters as ${FORMAT_LABEL[format]}`}
            onClick={() => void runExport(format)}
          >
            {exporting === format ? 'Exporting…' : FORMAT_LABEL[format]}
          </Button>
        );
      })}
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <PageHeader
        title="Reports & Statutory Registers"
        subtitle={catalogMeta
          ? `${catalogMeta.visible} of ${catalogMeta.total} registers open to you, read live from the ERP's records`
          : 'Registers read live from the ERP\'s records'}
        breadcrumbs={[{ label: 'Home', to: '/home' }, { label: 'Reports & Registers' }]}
        actions={headerActions}
      />

      {catalogQ.isLoading ? (
        <Card><LoadingBlock label="Loading the list of registers…" /></Card>
      ) : catalogQ.isError ? (
        <Card><ErrorState error={catalogQ.error} title="Could not load the list of registers" onRetry={() => void catalogQ.refetch()} /></Card>
      ) : entries.length === 0 ? (
        <Card>
          <EmptyState
            title="No register is open to you"
            message="Each register needs the view right of its module (indents, purchase orders, GRN, inventory, requisitions or job work). Ask an administrator for the rights you need."
          />
        </Card>
      ) : (
        <>
          <Tabs
            ariaLabel="Register groups"
            active={group}
            onChange={(g) => {
              setGroup(g);
              const first = entries.find((e) => g === 'ALL' || e.group === g);
              if (first) selectReport(first.key);
            }}
            tabs={groupTabs}
          />

          <Card>
            <CardBody>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                  <label style={{ flex: '1 1 320px', display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--fs-12)', fontWeight: 600, color: 'var(--text-2)' }}>
                    Register
                    <Select value={entry?.key ?? ''} onChange={(e) => selectReport(e.target.value)} aria-label="Register">
                      {inGroup.map((r) => (
                        <option key={r.key} value={r.key}>{group === 'ALL' ? `${r.groupLabel} · ${r.title}` : r.title}</option>
                      ))}
                    </Select>
                  </label>
                  {entry?.date && (
                    <>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--fs-12)', color: 'var(--text-3)', minWidth: 150 }}>
                        Period
                        <Select value={preset} onChange={(e) => applyPreset(e.target.value as DatePresetKey)} aria-label={`${entry.date.label} period`}>
                          {DATE_PRESETS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
                        </Select>
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
                        {entry.date.label} from
                        <input type="date" className="input" value={filters.fromDate} max={filters.toDate || undefined}
                          onChange={(e) => changeFilters({ fromDate: e.target.value })} style={{ width: 150 }} aria-label={`${entry.date.label} from`} />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
                        to
                        <input type="date" className="input" value={filters.toDate} min={filters.fromDate || undefined}
                          onChange={(e) => changeFilters({ toDate: e.target.value })} style={{ width: 150 }} aria-label={`${entry.date.label} to`} />
                      </label>
                    </>
                  )}
                  {entry?.filters.map((f) => (
                    <label key={f.param} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--fs-12)', color: 'var(--text-3)', minWidth: 170 }}>
                      {f.label}
                      <Select
                        value={filters.options[f.param] ?? ''}
                        onChange={(e) => changeFilters({ options: { ...filters.options, [f.param]: e.target.value } })}
                        aria-label={f.label}
                      >
                        <option value="">All</option>
                        {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </Select>
                    </label>
                  ))}
                  {(entry?.dimensions ?? []).map((d) => (
                    <label key={d.param} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--fs-12)', color: 'var(--text-3)', width: 170 }}>
                      {d.label}
                      <Input
                        value={filters.dims?.[d.param] ?? ''}
                        onChange={(e) => changeFilters({ dims: { ...filters.dims, [d.param]: e.target.value } })}
                        placeholder="Contains…" maxLength={100} aria-label={d.label}
                      />
                    </label>
                  ))}
                  <label style={{ flex: '1 1 220px', display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
                    Search
                    <Input value={filters.search} onChange={(e) => changeFilters({ search: e.target.value })}
                      placeholder={entry?.searchHint ?? 'Search'} maxLength={100} aria-label="Search" />
                  </label>
                  {filtered && (
                    <Button variant="ghost" size="sm" icon={<X size={13} />} onClick={() => { setFilters(EMPTY_FILTERS); setPage(1); }}>
                      Clear filters
                    </Button>
                  )}
                </div>

                {entry && (
                  <div style={{ fontSize: 'var(--fs-13)', color: 'var(--text-2)', display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span><strong>{entry.title}</strong> · {entry.description}</span>
                    <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
                      Source: {entry.source}
                      {meta?.appliedFilters?.length ? ` · ${meta.appliedFilters.join(' · ')}` : ''}
                    </span>
                  </div>
                )}
              </div>
            </CardBody>
          </Card>

          {meta && meta.notes.length > 0 && !reportQ.isError && (
            <Banner tone="info" block>
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {meta.notes.map((n) => <li key={n}>{n}</li>)}
              </ul>
            </Banner>
          )}

          <Card>
            {!entry ? null : reportQ.isLoading ? (
              <LoadingBlock label={`Reading the ${entry.title}…`} />
            ) : reportQ.isError ? (
              <ErrorState
                error={reportQ.error}
                title={`Could not read the ${entry.title} (this is an error, not an empty register)`}
                onRetry={() => void reportQ.refetch()}
              />
            ) : total === 0 ? (
              <EmptyState
                title={filtered ? 'No rows match these filters' : meta?.filters.defaultPeriod ? 'Nothing recorded this month to date' : 'No records in this register'}
                message={filtered
                  ? `The ${entry.title} has no rows for ${meta?.appliedFilters.join(' · ') || 'these filters'}. Clear or widen the filters to see more.`
                  : entry.emptyNote ?? `The ERP holds no records for the ${entry.title} yet.`}
                action={filtered ? <Button variant="secondary" size="sm" onClick={() => { setFilters(EMPTY_FILTERS); setPage(1); }}>Clear filters</Button> : undefined}
              />
            ) : (
              <>
                <div style={{ overflowX: 'auto', opacity: reportQ.isPlaceholderData ? 0.6 : 1 }}>
                  <table className="table" style={{ width: '100%', fontSize: 'var(--fs-13)', whiteSpace: 'nowrap' }}>
                    <thead>
                      <tr>
                        {columns.map((c) => (
                          <th key={c.key} style={{ textAlign: isNumericColumn(c) ? 'right' : 'left', padding: '8px 12px' }}>{c.label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row, i) => (
                        <tr key={String(row.row_id ?? i)}>
                          {columns.map((c) => (
                            <td key={c.key} style={{ textAlign: isNumericColumn(c) ? 'right' : 'left', padding: '7px 12px' }}>
                              <Cell value={row[c.key]} column={c} words={words} />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                    {hasTotals && meta && (
                      <tfoot>
                        <tr style={{ fontWeight: 700, background: 'var(--surface-sunken)' }}>
                          {columns.map((c, i) => (
                            <td key={c.key} style={{ textAlign: isNumericColumn(c) ? 'right' : 'left', padding: '8px 12px' }}
                              title={c.total && meta.totals[c.key] === null && c.unitKey ? 'These rows are in more than one unit, so the quantities are not added up.' : undefined}>
                              {i === 0 && !c.total
                                ? `Total of ${count(total)} rows`
                                : c.total ? reportCellText(meta.totals[c.key], c, words) : ''}
                            </td>
                          ))}
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
                <div style={{ padding: '10px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', borderTop: '1px solid var(--border-subtle)', fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
                  <span>
                    Rows {count((page - 1) * pageSize + 1)}–{count((page - 1) * pageSize + rows.length)} of {count(total)}
                    {hasTotals ? ' · totals are over all matching rows, not just this page' : ''}
                  </span>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <Select value={String(pageSize)} onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }} aria-label="Rows per page" style={{ width: 90 }}>
                      {PAGE_SIZES.map((n) => <option key={n} value={n}>{n} / page</option>)}
                    </Select>
                    <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
                    <span style={{ padding: '0 6px' }}>Page {count(page)} of {count(Math.max(1, totalPages))}</span>
                    <Button variant="secondary" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next</Button>
                  </div>
                </div>
              </>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
