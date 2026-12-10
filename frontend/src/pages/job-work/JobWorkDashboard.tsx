/**
 * Job Work dashboard (package p2-jw, 2026-11-28).
 *
 * Every card is one entry of the server's KPI registry (GET /job-work/dashboard/kpis): its
 * count, and for quantity cards the sum per unit (never one figure across units). A card
 * opens the exact records it counts (GET /job-work/dashboard/drill?kpi=...), with server-side
 * search, sort, pagination and CSV / XLSX export: the list total is the card's count.
 * Charts come from GET /job-work/dashboard/charts (SQL over the same registers).
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs, downloadFile, type PageMeta } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { useAuth } from '../../lib/auth';
import { StatTile } from '../../components/KpiCard';
import { DataTable, type Column } from '../../components/DataTable';
import { Modal, Input, ErrorState, LoadingBlock } from '../../components/ui';
import { ChartFrame, TrendChart, DonutChart, RankBarChart, type BreakdownRow } from '../../components/charts';
import { useDebounced } from '../../components/simple';
import { qty, count, formatDate } from '../../lib/format';
import { formatSingleOrCompactTotal } from '../../lib/uomFormat';
import { JwStatusBadge, SourceBadge } from './jobWorkShared';

type JwModule = 'conversion' | 'fms' | 'rgp' | 'annexure';
interface KpiCardData { key: string; label: string; module: JwModule; count: number; byUom: { uom: string; value: number }[]; measureLabel: string | null }
interface KpiPayload { overdueDays: number; cards: KpiCardData[] }
interface ChartsPayload {
  overdueDays: number;
  monthly: { month: string; outward: number; inward: number }[];
  vendors: { vendor: string; total: number; open: number }[];
  processes: { process: string; module: string; total: number; open: number }[];
  status: { module: string; open: number; partial: number; completed: number }[];
  rgpStatus: { open: number; closed: number; overdue: number };
}
type Row = Record<string, unknown>;

const MODULE_TITLES: Record<JwModule, string> = {
  conversion: 'Conversion & Moulding', fms: 'Outsourced process (FMS)', rgp: 'Returnable gate pass', annexure: 'Annexure-II',
};
const TONES: Record<string, 'default' | 'success' | 'warning' | 'danger' | 'info'> = {
  total: 'info', open: 'default', partial: 'warning', completed: 'success', closed: 'success', loss: 'danger', overdue: 'danger', unverified: 'warning', no: 'danger',
};
function toneOf(key: string): 'default' | 'success' | 'warning' | 'danger' | 'info' {
  const suffix = key.split('_').slice(1).join('_');
  return TONES[suffix] ?? TONES[suffix.split('_')[0]] ?? 'default';
}

const s = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v));
const mono = (v: unknown) => <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{s(v)}</span>;

/** Columns of the drill list, per register (sort keys are the server's whitelist). */
function drillColumns(module: JwModule, overdueDays: number): Column<Row>[] {
  const age: Column<Row> = {
    key: 'age', header: 'Age (days)', sortKey: 'age', align: 'right',
    render: (r) => <span style={{ color: Number(r.elapsed_days) > overdueDays && !r.is_closed ? 'var(--text-danger)' : undefined }}>{s(r.elapsed_days)}</span>,
  };
  if (module === 'conversion') {
    return [
      { key: 'ref', header: 'Challan', sortKey: 'ref', render: (r) => mono(r.challan_no) },
      { key: 'date', header: 'Date', sortKey: 'date', render: (r) => formatDate(r.outward_date as string) },
      { key: 'vendor', header: 'Job worker', sortKey: 'vendor', render: (r) => s(r.vendor_name) },
      { key: 'item', header: 'Item', sortKey: 'item', render: (r) => s(r.item_name) },
      { key: 'qty', header: 'Sent', sortKey: 'qty', align: 'right', render: (r) => `${qty(r.outward_qty as string)} ${s(r.uom)}` },
      { key: 'received', header: 'Received', sortKey: 'received', align: 'right', render: (r) => qty(r.total_received_qty as string) },
      { key: 'pending', header: 'Pending', sortKey: 'pending', align: 'right', render: (r) => qty(r.pending_qty as string) },
      { key: 'loss', header: 'Process loss', sortKey: 'loss', align: 'right', render: (r) => qty(r.process_loss as string) },
      { key: 'status', header: 'Status', sortKey: 'status', render: (r) => <JwStatusBadge status={r.computed_status as string} /> },
      age,
      { key: 'source', header: 'Source', render: (r) => <SourceBadge source={r.source as string} /> },
    ];
  }
  if (module === 'fms') {
    return [
      { key: 'ref', header: 'Line', sortKey: 'ref', render: (r) => mono(r.unique_code) },
      { key: 'date', header: 'Entry date', sortKey: 'date', render: (r) => formatDate(r.entry_date as string) },
      { key: 'vendor', header: 'Job worker', sortKey: 'vendor', render: (r) => s(r.vendor_name) },
      { key: 'process', header: 'Process', render: (r) => s(r.process_name) },
      { key: 'item', header: 'Item', sortKey: 'item', render: (r) => s(r.item_name) },
      { key: 'qty', header: 'Sent', sortKey: 'qty', align: 'right', render: (r) => `${qty(r.qty_nos as string)} Nos / ${qty(r.weight_kg as string)} Kg` },
      { key: 'received', header: 'Received', sortKey: 'received', align: 'right', render: (r) => `${qty(r.total_received_qty as string)} Nos / ${qty(r.total_received_weight as string)} Kg` },
      { key: 'pending', header: 'Outstanding', sortKey: 'pending', align: 'right', render: (r) => `${qty(r.outstanding as string)} ${s(r.basis_uom)}` },
      { key: 'status', header: 'Status', sortKey: 'status', render: (r) => <JwStatusBadge status={r.computed_status as string} /> },
      age,
      { key: 'source', header: 'Source', render: (r) => <SourceBadge source={r.source as string} /> },
    ];
  }
  if (module === 'rgp') {
    return [
      { key: 'ref', header: 'Line', sortKey: 'ref', render: (r) => mono(r.unique_code) },
      { key: 'date', header: 'Date', sortKey: 'date', render: (r) => formatDate(r.item_entry_date as string) },
      { key: 'vendor', header: 'Party', sortKey: 'vendor', render: (r) => s(r.supplier_name) },
      { key: 'item', header: 'Item', sortKey: 'item', render: (r) => s(r.item_description) },
      { key: 'qty', header: 'Issued', sortKey: 'qty', align: 'right', render: (r) => `${qty(r.issue_qty as string)} ${s(r.uom)}` },
      { key: 'received', header: 'Returned', sortKey: 'received', align: 'right', render: (r) => qty(r.inward_qty as string) },
      { key: 'pending', header: 'Pending', sortKey: 'pending', align: 'right', render: (r) => qty(r.pending_qty as string) },
      { key: 'status', header: 'Status', sortKey: 'status', render: (r) => <JwStatusBadge status={r.computed_closure_status as string} /> },
      age,
      { key: 'source', header: 'Source', render: (r) => <SourceBadge source={r.source as string} /> },
    ];
  }
  return [
    { key: 'ref', header: 'Ref', sortKey: 'ref', render: (r) => mono(r.ref) },
    { key: 'module', header: 'Type', render: (r) => s(r.module) },
    { key: 'vendor', header: 'Job worker', sortKey: 'vendor', render: (r) => s(r.job_worker) },
    { key: 'gstin', header: 'GSTIN', render: (r) => (r.job_worker_gstin ? mono(r.job_worker_gstin) : <span style={{ color: 'var(--text-danger)' }}>missing</span>) },
    { key: 'item', header: 'Item', sortKey: 'item', render: (r) => s(r.item_name) },
    { key: 'qty', header: 'Sent', sortKey: 'qty', align: 'right', render: (r) => `${qty(r.qty_sent as string)} ${s(r.uom)}` },
    { key: 'received', header: 'Received', sortKey: 'received', align: 'right', render: (r) => qty(r.qty_received as string) },
    { key: 'pending', header: 'Outstanding', sortKey: 'pending', align: 'right', render: (r) => qty(r.outstanding as string) },
    { key: 'date', header: 'Dispatched', sortKey: 'date', render: (r) => formatDate(r.dispatch_date as string) },
    { key: 'verified', header: 'Verified', render: (r) => (r.verified ? 'Yes' : 'No') },
  ];
}

export function KpiDrillModal({ card, overdueDays, onClose }: { card: KpiCardData | null; overdueDays: number; onClose: () => void }) {
  const toast = useToast();
  const { can } = useAuth();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [sortBy, setSortBy] = useState<string | undefined>(undefined);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const debounced = useDebounced(search.trim(), 300);
  const params = { kpi: card?.key, search: debounced || undefined, page, pageSize, sortBy, sortDir };
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['jw-drill', params],
    queryFn: () => api.getWithMeta<Row[], PageMeta>(`/job-work/dashboard/drill${qs(params)}`),
    enabled: Boolean(card),
    placeholderData: (prev) => prev,
  });
  const columns = useMemo(() => drillColumns(card?.module ?? 'conversion', overdueDays), [card?.module, overdueDays]);

  const exportAs = async (format: 'xlsx' | 'csv') => {
    if (!card) return;
    try {
      await downloadFile(`/job-work/dashboard/drill${qs({ kpi: card.key, search: debounced || undefined, sortBy, sortDir, format })}`, `job-work-${card.key}.${format}`);
    } catch (err) {
      toast.fromError(err, 'The export failed');
    }
  };

  return (
    <Modal
      open={Boolean(card)}
      onClose={() => { setSearch(''); setPage(1); setSortBy(undefined); onClose(); }}
      size="xl"
      title={card?.label ?? ''}
      subtitle={card ? `${count(card.count)} record(s) · ${MODULE_TITLES[card.module]}` : undefined}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '70vh', minHeight: 320 }}>
        <div style={{ width: 280 }}>
          <Input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Search number, party, item…" />
        </div>
        <div style={{ overflow: 'auto', minHeight: 0, flex: 1 }}>
          <DataTable<Row>
            columns={columns}
            rows={data?.data ?? []}
            rowKey={(r) => `${String(r.module ?? '')}-${String(r.id ?? r.record_id)}`}
            loading={isLoading}
            error={error}
            onRetry={() => void refetch()}
            meta={data?.meta}
            onPageChange={setPage}
            onPageSizeChange={(n) => { setPageSize(n); setPage(1); }}
            sortBy={sortBy}
            sortDir={sortDir}
            onSortChange={(k, d) => { setSortBy(k); setSortDir(d); setPage(1); }}
            onExport={can('job_work.export') ? exportAs : undefined}
            emptyTitle="No records"
            emptyMessage="Nothing matches this card and search."
            compact
          />
        </div>
      </div>
    </Modal>
  );
}

function uomLine(card: KpiCardData): string | undefined {
  if (!card.measureLabel || card.byUom.length === 0) return undefined;
  const total = card.byUom.reduce((s, u) => s + Number(u.value || 0), 0);
  const summary = formatSingleOrCompactTotal(total, card.byUom.map((u) => ({ uom: u.uom, qty: u.value })), 'qty');
  return `${card.measureLabel}: ${summary}`;
}

export function JobWorkDashboard() {
  const [drill, setDrill] = useState<KpiCardData | null>(null);
  const kpis = useQuery({
    queryKey: ['job-work-kpis'],
    queryFn: () => api.get<KpiPayload>('/job-work/dashboard/kpis'),
    staleTime: 30_000,
  });
  const charts = useQuery({
    queryKey: ['job-work-charts'],
    queryFn: () => api.get<ChartsPayload>('/job-work/dashboard/charts'),
    staleTime: 60_000,
  });
  const overdueDays = kpis.data?.overdueDays ?? 30;
  const byModule = useMemo(() => {
    const m = new Map<JwModule, KpiCardData[]>();
    for (const c of kpis.data?.cards ?? []) m.set(c.module, [...(m.get(c.module) ?? []), c]);
    return m;
  }, [kpis.data]);

  const rank = (rows: { label: string; total: number; open: number }[]): BreakdownRow[] => {
    const sum = rows.reduce((a, r) => a + r.total, 0) || 1;
    return rows.map((r) => ({
      key: r.label, label: r.label, lineCount: r.total, totalQty: String(r.total), totalValue: String(r.total),
      pendingQty: String(r.open), sharePct: (r.total / sum) * 100,
    }));
  };

  if (kpis.isLoading) return <LoadingBlock label="Loading Job Work figures…" />;
  if (kpis.error) return <ErrorState error={kpis.error} onRetry={() => void kpis.refetch()} />;

  const c = charts.data;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {(['conversion', 'fms', 'rgp', 'annexure'] as JwModule[]).map((m) => (
        <div key={m}>
          <div style={{ fontWeight: 600, fontSize: 'var(--fs-13)', margin: '0 0 6px', color: 'var(--text-2)' }}>{MODULE_TITLES[m]}</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(190px, 100%), 1fr))', gap: 10 }}>
            {(byModule.get(m) ?? []).map((card) => (
              <StatTile
                key={card.key}
                label={card.key.endsWith('_overdue') ? `${card.label} (> ${overdueDays} days)` : card.label}
                value={count(card.count)}
                sub={uomLine(card)}
                tone={toneOf(card.key)}
                onClick={() => setDrill(card)}
              />
            ))}
          </div>
        </div>
      ))}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(420px, 100%), 1fr))', gap: 12 }}>
        <ChartFrame title="Monthly movements" subtitle="Outward lines vs inward receipts, all three registers" loading={charts.isLoading} error={charts.error}
          isEmpty={!c?.monthly.length} onRetry={() => void charts.refetch()}>
          <TrendChart valueKind="count" data={(c?.monthly ?? []).map((r) => ({ period: r.month, outward: r.outward, inward: r.inward }))}
            series={[{ key: 'outward', name: 'Outward', type: 'bar' }, { key: 'inward', name: 'Inward', type: 'bar' }]} />
        </ChartFrame>
        <ChartFrame title="Pending vs completed" subtitle="Lines per register" loading={charts.isLoading} error={charts.error}
          isEmpty={!c?.status.length} onRetry={() => void charts.refetch()}>
          <TrendChart valueKind="count" data={(c?.status ?? []).map((r) => ({ period: MODULE_TITLES[r.module as JwModule] ?? r.module, open: r.open, partial: r.partial, completed: r.completed }))}
            series={[{ key: 'open', name: 'Not received', type: 'bar' }, { key: 'partial', name: 'Partly received', type: 'bar' }, { key: 'completed', name: 'Completed / closed', type: 'bar' }]} />
        </ChartFrame>
        <ChartFrame title="Top job workers" subtitle="Lines sent (top 10)" loading={charts.isLoading} error={charts.error}
          isEmpty={!c?.vendors.length} onRetry={() => void charts.refetch()}>
          <RankBarChart valueKey="totalQty" documentsLabel="Lines" data={rank((c?.vendors ?? []).map((v) => ({ label: v.vendor, total: v.total, open: v.open })))} />
        </ChartFrame>
        <ChartFrame title="By process" subtitle="Conversion and FMS lines" loading={charts.isLoading} error={charts.error}
          isEmpty={!c?.processes.length} onRetry={() => void charts.refetch()}>
          <RankBarChart valueKey="totalQty" documentsLabel="Lines" data={rank((c?.processes ?? []).map((p) => ({ label: `${p.process} (${p.module === 'fms' ? 'FMS' : 'Conv.'})`, total: p.total, open: p.open })))} />
        </ChartFrame>
        <ChartFrame title="Returnable gate pass status" subtitle={`Overdue: open lines older than ${overdueDays} days`} loading={charts.isLoading} error={charts.error}
          isEmpty={!c || c.rgpStatus.open + c.rgpStatus.closed === 0} onRetry={() => void charts.refetch()}>
          <DonutChart valueKind="count" centerLabel="Lines" centerValue={c ? count(c.rgpStatus.open + c.rgpStatus.closed) : ''}
            data={c ? [
              { key: 'open', label: 'Open (within time)', value: c.rgpStatus.open - c.rgpStatus.overdue },
              { key: 'overdue', label: 'Overdue', value: c.rgpStatus.overdue },
              { key: 'closed', label: 'Closed', value: c.rgpStatus.closed },
            ] : []} />
        </ChartFrame>
      </div>

      <KpiDrillModal card={drill} overdueDays={overdueDays} onClose={() => setDrill(null)} />
    </div>
  );
}
