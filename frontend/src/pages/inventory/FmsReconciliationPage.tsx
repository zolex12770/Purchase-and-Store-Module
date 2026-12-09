/**
 * Inventory FMS Reconciliation (read-only).
 *
 * Compares the ERP's GRN lines (imported from the business sheet's GRN tab) with the inventory
 * sheets' purchase inward rows (RM 'GRN Inward', General 'GRN Register', Trading 'Inward
 * Trading'), keyed on GRN no + item code. Both reach the ERP from the store's master GRN sheet,
 * which the ERP itself cannot read. Nothing on this page writes: a candidate GRN shown for a row
 * without a GRN number is a suggestion, never a link the system makes.
 *
 * API: GET /inventory/fms-reconciliation/summary | records | export (inventory.view; export
 * inventory.export).
 */
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { FileSearch, RefreshCw, Search } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useDownload } from '../../lib/useDownload';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile } from '../../components/KpiCard';
import { Badge, Banner, Button, Card, CardBody, ErrorState } from '../../components/ui';
import { count, formatDate, qty, today } from '../../lib/format';
import {
  BUCKET_META, CATEGORY_OPTIONS, KIND_LABEL, RECON_BUCKETS, apiFilters, bucketSub,
  type ReconBucket, type ReconRow, type ReconSummary,
} from './fmsReconciliation';

const num = (v: number | null | undefined) => (v === null || v === undefined ? '—' : qty(v));

/* ── Page ───────────────────────────────────────────────────────────────────── */

export default function FmsReconciliationPage() {
  const { can } = useAuth();
  // The GRN detail page needs grn.view; without it the GRN no is shown as text.
  const canOpenGrn = can('grn.view');
  const download = useDownload();
  const [bucket, setBucket] = useState<ReconBucket>('qty_mismatch');
  const [category, setCategory] = useState('ALL');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [sortBy, setSortBy] = useState('grn_date');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // Search waits for a pause in typing, so each key press does not run the reconciliation.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 350);
    return () => clearTimeout(t);
  }, [searchInput]);
  useEffect(() => { setPage(1); }, [bucket, category, from, to, search, pageSize]);

  const filters = useMemo(() => apiFilters({ category, from, to, search }), [category, from, to, search]);

  const summaryQuery = useQuery({
    queryKey: ['fms-recon-summary', filters],
    queryFn: () => api.get<ReconSummary>(`/inventory/fms-reconciliation/summary${qs(filters)}`),
    staleTime: 30_000,
  });

  const recordsParams = qs({ ...filters, bucket, page, pageSize, sortBy, sortDir });
  const recordsQuery = useQuery({
    queryKey: ['fms-recon-records', recordsParams],
    queryFn: () => api.getWithMeta<ReconRow[], PageMeta>(`/inventory/fms-reconciliation/records${recordsParams}`),
    staleTime: 30_000,
  });

  const summary = summaryQuery.data;
  const rows = recordsQuery.data?.data ?? [];
  const meta = recordsQuery.data?.meta;
  const hasFilters = category !== 'ALL' || Boolean(from) || Boolean(to) || Boolean(searchInput);

  const exportFile = (format: 'xlsx' | 'csv') => {
    void download(
      `/inventory/fms-reconciliation/export${qs({ ...filters, bucket, format, sortBy, sortDir })}`,
      `FMS_Reconciliation_${bucket}_${today()}.${format}`,
      'The reconciliation could not be exported',
    );
  };

  const columns: Column<ReconRow>[] = [
    {
      key: 'grn_no', header: 'GRN No', sortKey: 'grn_no', locked: true,
      render: (r) => {
        if (r.row_kind === 'NO_REFERENCE') {
          return r.candidate_grn_id ? (
            <span title="Suggested only: same item, same quantity, GRN date within 7 days. Not linked.">
              <Badge tone="attention" dot={false}>Candidate</Badge>{' '}
              {canOpenGrn
                ? <Link to={`/grn/${r.candidate_grn_id}`} className="cell-code hover:underline">{r.candidate_grn_no}</Link>
                : <span className="cell-code">{r.candidate_grn_no}</span>}
              {r.candidate_count && r.candidate_count > 1 ? <span className="text-muted"> (+{r.candidate_count - 1})</span> : null}
            </span>
          ) : <span className="text-muted">No GRN no · no candidate</span>;
        }
        if (!r.grn_no) return <span className="text-muted">—</span>;
        return r.erp_grn_id && canOpenGrn
          ? <Link to={`/grn/${r.erp_grn_id}`} className="cell-code font-medium hover:underline">{r.grn_no}</Link>
          : <span className="cell-code">{r.grn_no}</span>;
      },
    },
    { key: 'grn_date', header: 'GRN Date', sortKey: 'grn_date', render: (r) => (r.grn_date ? formatDate(r.grn_date) : '—') },
    { key: 'item_code', header: 'Item Code', sortKey: 'item_code', render: (r) => <span className="cell-code">{r.item_code ?? '—'}</span> },
    { key: 'item_description', header: 'Item Description', render: (r) => r.item_description ?? '—' },
    { key: 'category', header: 'Category', sortKey: 'category', optional: true, render: (r) => r.category ?? '—' },
    { key: 'row_kind', header: 'Row', optional: true, render: (r) => KIND_LABEL[r.row_kind] },
    { key: 'erp_grn_qty', header: 'ERP GRN Qty', sortKey: 'erp_grn_qty', align: 'right', render: (r) => num(r.erp_grn_qty) },
    { key: 'erp_accepted_qty', header: 'Accepted', align: 'right', optional: true, render: (r) => num(r.erp_accepted_qty) },
    { key: 'erp_rejected_qty', header: 'Rejected', align: 'right', optional: true, render: (r) => num(r.erp_rejected_qty) },
    { key: 'mln_nos', header: 'MLN Nos', optional: true, render: (r) => <span className="cell-code">{r.mln_nos ?? '—'}</span> },
    {
      key: 'erp_status', header: 'ERP Status',
      render: (r) => (r.erp_status
        ? <>{r.erp_status}{r.erp_qc_status && r.erp_qc_status !== 'NOT_APPLICABLE' ? <span className="text-muted"> · {r.erp_qc_status}</span> : null}</>
        : '—'),
    },
    { key: 'fms_qty', header: 'FMS Qty', sortKey: 'fms_qty', align: 'right', render: (r) => num(r.fms_qty) },
    { key: 'fms_tab', header: 'FMS Tab', sortKey: 'fms_tab', render: (r) => r.fms_tab ?? '—' },
    {
      key: 'fms_sheet_rows', header: 'Sheet Row',
      render: (r) => r.fms_sheet_rows ?? (r.erp_sheet_rows ? <span title="Row of the business sheet's GRN tab">GRN tab {r.erp_sheet_rows}</span> : '—'),
    },
    { key: 'fms_status', header: 'FMS Status', optional: true, render: (r) => r.fms_status ?? '—' },
    {
      key: 'difference', header: 'Difference', sortKey: 'difference', align: 'right',
      render: (r) => (r.difference === null
        ? '—'
        : <span style={{ color: Math.abs(r.difference) > 0.001 ? 'var(--danger, #b42318)' : undefined, fontWeight: 600 }}>{qty(r.difference)}</span>),
    },
    {
      key: 'issue', header: 'Issue', sortKey: 'issue_code',
      render: (r) => (r.issue_code
        ? <span title={r.issue_message ?? undefined}><Badge tone={r.issue_code === 'PENDING_VERIFICATION' ? 'pending' : 'danger'}>{r.issue_code}</Badge></span>
        : r.buckets.filter((b) => b !== bucket).map((b) => BUCKET_META[b].label).join(', ') || '—'),
    },
  ];

  return (
    <div className="page-shell">
      <PageHeader
        title="Inventory FMS Reconciliation"
        subtitle="ERP GRN lines against the inventory sheets' inward rows, by GRN no + item code."
        freshness={summary?.generatedAt ?? null}
        actions={
          <Button
            variant="secondary"
            icon={<RefreshCw size={15} />}
            loading={summaryQuery.isFetching || recordsQuery.isFetching}
            onClick={() => { void summaryQuery.refetch(); void recordsQuery.refetch(); }}
          >
            Refresh
          </Button>
        }
      />

      <Banner tone="info">
        This page compares the ERP's GRN lines (imported from the business sheet's GRN tab) with the purchase inward rows
        the inventory sync imported from the RM, General and Trading inventory sheets. Both are copies of the store's master
        GRN sheet, which the ERP's service account cannot read, so differences are shown here for the store to correct at the
        source. It is read-only: nothing here changes ERP stock, GRNs or any sheet.
      </Banner>
      {summary && (
        <div style={{ marginTop: 'var(--sp-2)', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          FMS tabs compared: {summary.scope.fmsTabs.map((t) => `${t.category} · ${t.tab.trim()}`).join('; ')}.
          {' '}Missing in FMS covers items of {summary.scope.grnTabCategories.join(' and ')}.
          {' '}Computed in {count(summary.elapsedMs)} ms.
        </div>
      )}

      <Card style={{ margin: 'var(--sp-4) 0' }}>
        <CardBody style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <div style={{ position: 'relative', minWidth: 200, flex: '1 1 220px' }}>
              <Search size={14} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
              <input
                className="input"
                aria-label="Search GRN no, item, MLN"
                style={{ paddingLeft: 28, height: 32, fontSize: 'var(--text-xs)' }}
                placeholder="Search GRN no, item code or name, MLN…"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
              />
            </div>
            <select
              className="select"
              aria-label="Category"
              style={{ height: 32, fontSize: 'var(--text-xs)', width: 180 }}
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              {CATEGORY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>GRN date from</span>
              <input type="date" className="input" aria-label="From date" style={{ height: 32, fontSize: 'var(--text-xs)', width: 140 }} value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>to</span>
              <input type="date" className="input" aria-label="To date" style={{ height: 32, fontSize: 'var(--text-xs)', width: 140 }} value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
            </div>
            {hasFilters && (
              <Button size="sm" variant="ghost" onClick={() => { setCategory('ALL'); setFrom(''); setTo(''); setSearchInput(''); }}>
                Clear filters
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      {summaryQuery.error ? (
        <ErrorState error={summaryQuery.error} onRetry={() => void summaryQuery.refetch()} title="Could not load the reconciliation summary" />
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-3)' }}>
            <StatTile
              label="ERP records"
              value={summary ? count(summary.erpRecords.lines) : null}
              sub={summary ? `GRN lines · ${count(summary.erpRecords.keys)} keys` : undefined}
              loading={summaryQuery.isLoading}
            />
            <StatTile
              label="FMS records"
              value={summary ? count(summary.fmsRecords.rows) : null}
              sub={summary ? `Inward rows · ${count(summary.fmsRecords.keys)} keys` : undefined}
              loading={summaryQuery.isLoading}
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)' }}>
            {RECON_BUCKETS.map((k) => {
              const n = summary?.buckets[k].count;
              const meta = BUCKET_META[k];
              return (
                <StatTile
                  key={k}
                  label={meta.label}
                  value={n === undefined ? null : count(n)}
                  tone={n ? meta.tone : 'default'}
                  sub={bucketSub(summary, k, count, qty)}
                  loading={summaryQuery.isLoading}
                  selected={bucket === k}
                  onClick={() => setBucket(k)}
                />
              );
            })}
          </div>
        </>
      )}

      <Card>
        <CardBody style={{ padding: 0 }}>
          <div style={{ padding: 'var(--sp-3) var(--sp-4)', borderBottom: '1px solid var(--border)' }}>
            <div style={{ fontWeight: 600 }}>{BUCKET_META[bucket].label}</div>
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>{BUCKET_META[bucket].explain}</div>
          </div>
          {recordsQuery.error ? (
            <ErrorState error={recordsQuery.error} onRetry={() => void recordsQuery.refetch()} title="Could not load these rows" />
          ) : (
            <DataTable<ReconRow>
              columns={columns}
              rows={rows}
              rowKey={(r) => r.row_id}
              loading={recordsQuery.isLoading}
              meta={meta}
              onPageChange={setPage}
              onPageSizeChange={setPageSize}
              sortBy={sortBy}
              sortDir={sortDir}
              onSortChange={(by, dir) => { setSortBy(by); setSortDir(dir); setPage(1); }}
              onExport={can('inventory.export') ? exportFile : undefined}
              storageKey="inventory.fms-reconciliation"
              emptyTitle={`No rows: ${BUCKET_META[bucket].label.toLowerCase()}`}
              emptyMessage={hasFilters ? 'Nothing in this bucket matches the filters. Clear them to see every row.' : 'Nothing falls in this bucket.'}
            />
          )}
        </CardBody>
      </Card>
      {!summaryQuery.error && summary && summary.detail.totalRows === 0 && (
        <div style={{ marginTop: 'var(--sp-4)', display: 'flex', gap: 8, alignItems: 'center', color: 'var(--text-muted)' }}>
          <FileSearch size={16} /> No GRN lines or inventory inward rows are in the ERP yet.
        </div>
      )}
    </div>
  );
}
