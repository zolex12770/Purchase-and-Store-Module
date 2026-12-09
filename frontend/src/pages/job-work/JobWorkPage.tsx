/**
 * Job Work Management (package p2-jw, 2026-11-28).
 *
 * Tabs: Dashboard (KPI cards that open their exact records, charts), Conversion & Moulding,
 * Outsourced process (FMS), Returnable gate pass, Annexure-II register. Each register keeps
 * its own search / filter / sort / page state, reads the server's balance views (fields as the
 * API names them), sorts and paginates on the server, exports CSV / XLSX, and opens a record
 * drawer listing every inward entry of the row. Create / receive buttons follow the user's
 * rights; the server enforces them.
 */
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Layers, Factory, Truck, LayoutDashboard, RefreshCw, HardDriveDownload, Plus, Printer, ArrowDownLeft, FileText, ClipboardCheck,
} from 'lucide-react';
import { api, qs, downloadFile, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useFilters } from '../../lib/useFilters';
import { FilterBar } from '../../components/FilterBar';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import { Button, Tabs, Input, Select, Drawer, DetailGrid, DetailItem, LoadingBlock, ErrorState, ConfirmDialog } from '../../components/ui';
import { qty, formatDate } from '../../lib/format';
import { useDebounced } from '../../components/simple';
import { JobWorkPrintModal } from './JobWorkPrintModal';
import { NewConversionOutwardModal, NewConversionInwardModal, type ConversionChallanRow } from './ConversionModals';
import { NewFmsOutwardModal, NewFmsInwardModal, type FmsLineRow } from './FmsModals';
import { NewGatePassOutwardModal, NewGatePassInwardModal, type GatePassLineRow } from './GatePassModals';
import { JobWorkDashboard } from './JobWorkDashboard';
import { AnnexureRegister } from './AnnexureRegister';
import { RefCodeInwardModal, type RefModule } from './RefCodeInward';
import { StatusActionDialog, UnitsPanel, CorrectReceiptDialog, type StatusTarget, type CorrectionTarget } from './JobWorkUnits';
import { JwStatusBadge, SourceBadge } from './jobWorkShared';

type Row = Record<string, any>;
type Module = 'conversion' | 'fms' | 'rgp';

interface PrintTarget { title: string; url: string; filename: string }

const safeName = (s: string) => s.replace(/[/\\?%*:|"<>]/g, '_');
const mono = (v: unknown) => <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{v ? String(v) : '—'}</span>;

/** One register list: its own search, status filter, sort and page; `extra` carries its filters (page 1 when they change). */
function useRegister(path: string, extra: Record<string, unknown>, enabled: boolean) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [sortBy, setSortBy] = useState<string | undefined>();
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const debounced = useDebounced(search.trim(), 300);
  const extraKey = JSON.stringify(extra);
  useEffect(() => { setPage(1); }, [extraKey]);
  /** What the register shows, paging aside: its export asks for exactly these rows. */
  const filterParams = { ...extra, search: debounced || undefined };
  const params = { ...filterParams, page, pageSize, sortBy, sortDir };
  const query = useQuery({
    queryKey: ['jw-register', path, params],
    queryFn: () => api.getWithMeta<Row[], PageMeta>(`${path}${qs(params)}`),
    enabled,
    placeholderData: (prev) => prev,
  });
  return {
    query, search, setSearch: (v: string) => { setSearch(v); setPage(1); }, setPage, filterParams,
    tableProps: {
      meta: query.data?.meta, onPageChange: setPage, onPageSizeChange: (n: number) => { setPageSize(n); setPage(1); },
      sortBy, sortDir, onSortChange: (k: string, d: 'asc' | 'desc') => { setSortBy(k); setSortDir(d); setPage(1); },
      loading: query.isLoading, error: query.error, onRetry: () => void query.refetch(),
    },
  };
}

function RecordDrawer({ target, onClose }: { target: { module: Module; id: number } | null; onClose: () => void }) {
  const path = target ? `/job-work/${target.module === 'rgp' ? 'gate-pass' : target.module}/outward/${target.id}` : '';
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['jw-record', path],
    queryFn: () => api.get<{ outward: Row; inwards: Row[] }>(path),
    enabled: Boolean(target),
  });
  const o = data?.outward;
  const inwards = data?.inwards ?? [];
  const m = target?.module;
  const title = !o ? 'Record' : m === 'conversion' ? o.challan_no : o.unique_code;
  return (
    <Drawer open={Boolean(target)} onClose={onClose} wide title={title} subtitle={o ? (m === 'rgp' ? o.supplier_name : o.vendor_name) : undefined}>
      {isLoading && <LoadingBlock />}
      {error ? <ErrorState error={error} onRetry={() => void refetch()} /> : null}
      {o && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <DetailGrid cols={3}>
            {m === 'conversion' && <>
              <DetailItem label="Outward date">{formatDate(o.outward_date)}</DetailItem>
              <DetailItem label="Item">{o.item_name}</DetailItem>
              <DetailItem label="Category / process">{[o.category, o.process_category].filter(Boolean).join(' / ') || '—'}</DetailItem>
              <DetailItem label="Sent">{qty(o.outward_qty)} {o.uom}</DetailItem>
              <DetailItem label="Received">{qty(o.total_received_qty)} {o.uom}</DetailItem>
              <DetailItem label="Pending">{qty(o.pending_qty)} {o.uom}</DetailItem>
              <DetailItem label="Process loss">{qty(o.process_loss)} {o.uom}</DetailItem>
              <DetailItem label="Status"><JwStatusBadge status={o.computed_status} /></DetailItem>
              <DetailItem label="Sheet status">{o.sheet_status || '—'}</DetailItem>
            </>}
            {m === 'fms' && <>
              <DetailItem label="DC">{o.dc_no}</DetailItem>
              <DetailItem label="Entry / dispatch">{formatDate(o.entry_date)} / {formatDate(o.issue_actual_date)}</DetailItem>
              <DetailItem label="Process">{o.process_name || '—'}</DetailItem>
              <DetailItem label="Item">{o.item_name}</DetailItem>
              <DetailItem label="Sent">{qty(o.qty_nos)} Nos / {qty(o.weight_kg)} Kg</DetailItem>
              <DetailItem label="Received">{qty(o.total_received_qty)} Nos / {qty(o.total_received_weight)} Kg</DetailItem>
              <DetailItem label="Outstanding">{qty(o.outstanding)} {o.basis_uom}</DetailItem>
              <DetailItem label="Status"><JwStatusBadge status={o.computed_status} /></DetailItem>
              <DetailItem label="Stages (drawing / vendor / issue)">{[o.drawing_status, o.vendor_status, o.issue_status].map((x: string | null) => x || '—').join(' / ')}</DetailItem>
            </>}
            {m === 'rgp' && <>
              <DetailItem label="Gate pass">{o.gate_pass_no}</DetailItem>
              <DetailItem label="Date">{formatDate(o.item_entry_date)}</DetailItem>
              <DetailItem label="Department">{o.department_name || '—'}</DetailItem>
              <DetailItem label="Item">{o.item_description}</DetailItem>
              <DetailItem label="Issued">{qty(o.issue_qty)} {o.uom}</DetailItem>
              <DetailItem label="Returned">{qty(o.inward_qty)} {o.uom}</DetailItem>
              <DetailItem label="Pending">{qty(o.pending_qty)} {o.uom}</DetailItem>
              <DetailItem label="Status"><JwStatusBadge status={o.computed_closure_status} /></DetailItem>
              <DetailItem label="Expected return">{formatDate(o.expected_return_date)}</DetailItem>
              <DetailItem label="Transport">{o.transport_details || '—'}</DetailItem>
              <DetailItem label="Purpose">{o.purpose_remarks || '—'}</DetailItem>
            </>}
            <DetailItem label="Source"><SourceBadge source={o.source} /></DetailItem>
          </DetailGrid>
          <div style={{ fontWeight: 600 }}>Inward entries ({inwards.length})</div>
          {inwards.length === 0 ? (
            <div style={{ color: 'var(--text-3)', fontSize: 'var(--fs-13)' }}>Nothing received against this record yet.</div>
          ) : (
            <table className="table" style={{ width: '100%' }}>
              <thead><tr><th>Receipt</th><th>Date</th><th>Invoice</th><th style={{ textAlign: 'right' }}>Qty</th>{m === 'fms' && <th style={{ textAlign: 'right' }}>Net Kg</th>}<th>Remarks</th><th>Source</th></tr></thead>
              <tbody>
                {inwards.map((i) => (
                  <tr key={i.id}>
                    <td>{mono(i.receipt_no)}</td>
                    <td>{formatDate(m === 'rgp' ? i.receive_date : i.receipt_date)}</td>
                    <td>{i.invoice_no || '—'}</td>
                    <td style={{ textAlign: 'right' }}>{qty(m === 'rgp' ? i.receive_qty : i.received_qty)}</td>
                    {m === 'fms' && <td style={{ textAlign: 'right' }}>{qty(i.net_weight)}</td>}
                    <td>{i.remarks || '—'}</td>
                    <td><SourceBadge source={i.source} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </Drawer>
  );
}

export default function JobWorkPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const { can } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') || 'dashboard';

  const [convView, setConvView] = useState<'outward' | 'inward'>('outward');
  const [fmsView, setFmsView] = useState<'outward' | 'inward'>('outward');
  const [gpView, setGpView] = useState<'outward' | 'inward'>('outward');
  const [convStatus, setConvStatus] = useState('');
  const [fmsStatus, setFmsStatus] = useState('');
  const [fmsProcess, setFmsProcess] = useState('');
  const [gpStatus, setGpStatus] = useState('');

  const [print, setPrint] = useState<PrintTarget | null>(null);
  const [record, setRecord] = useState<{ module: Module; id: number } | null>(null);
  const [newConv, setNewConv] = useState(false);
  const [recvConv, setRecvConv] = useState<ConversionChallanRow | null>(null);
  const [newFms, setNewFms] = useState(false);
  const [recvFms, setRecvFms] = useState<FmsLineRow | null>(null);
  const [newGp, setNewGp] = useState(false);
  const [recvGp, setRecvGp] = useState<GatePassLineRow | null>(null);
  const [confirmSync, setConfirmSync] = useState<'ingest' | 'replica' | null>(null);
  // p3-jw: receipt by reference code (scan), and close / reopen of a line.
  const [byCode, setByCode] = useState<RefModule | null>(null);
  const [statusTarget, setStatusTarget] = useState<StatusTarget | null>(null);
  const [correction, setCorrection] = useState<CorrectionTarget | null>(null);
  const [syncing, setSyncing] = useState(false);

  // Owner, 2-Dec: every register takes the common filters (dates, document no, job worker, item,
  // and on the outward registers the requester), kept in the address; the server and the export
  // apply them (backend job-work/list-filters.ts). A tab change starts from none.
  const { filters, setFilters, clearFilters, activeCount } = useFilters();
  const common = {
    dateFrom: filters.dateFrom, dateTo: filters.dateTo, docNo: filters.docNo,
    jobWorker: filters.jobWorker, itemText: filters.itemText,
  };
  const outwardCommon = { ...common, requesterUserId: filters.requesterUserId };
  const filterBar = (outward: boolean) => (
    <FilterBar
      filters={filters} setFilters={setFilters} clearFilters={clearFilters} activeCount={activeCount}
      show={outward ? ['dateRange', 'docNo', 'jobWorker', 'itemText', 'requester'] : ['dateRange', 'docNo', 'jobWorker', 'itemText']}
      primary={['docNo', 'jobWorker']}
    />
  );

  const convOut = useRegister('/job-work/conversion/outward', { status: convStatus || undefined, ...outwardCommon }, activeTab === 'conversion' && convView === 'outward');
  const convIn = useRegister('/job-work/conversion/inward', common, activeTab === 'conversion' && convView === 'inward');
  const fmsOut = useRegister('/job-work/fms/outward', { status: fmsStatus || undefined, process: fmsProcess || undefined, ...outwardCommon }, activeTab === 'fms' && fmsView === 'outward');
  const fmsIn = useRegister('/job-work/fms/inward', common, activeTab === 'fms' && fmsView === 'inward');
  const gpOut = useRegister('/job-work/gate-pass/outward', { status: gpStatus || undefined, ...outwardCommon }, activeTab === 'gate-pass' && gpView === 'outward');
  const gpIn = useRegister('/job-work/gate-pass/inward', common, activeTab === 'gate-pass' && gpView === 'inward');
  const fmsFilters = useQuery({
    queryKey: ['jw-fms-filters'],
    queryFn: () => api.get<{ processes: string[]; departments: string[] }>('/job-work/fms/filters'),
    enabled: activeTab === 'fms',
    staleTime: 300_000,
  });

  const refreshAll = () => {
    for (const key of ['jw-register', 'job-work-kpis', 'job-work-charts', 'jw-drill', 'jw-annexure', 'jw-record']) {
      void qc.invalidateQueries({ queryKey: [key] });
    }
  };

  const runSync = async (kind: 'ingest' | 'replica') => {
    setSyncing(true);
    try {
      const res = await api.post<{ message?: string }>(kind === 'ingest' ? '/job-work/sync/ingest' : '/job-work/sync/replica');
      toast.success(res?.message || (kind === 'ingest' ? 'Google Sheets ingested' : 'Replica mirrored'));
      refreshAll();
    } catch (err) {
      toast.fromError(err, kind === 'ingest' ? 'The sheet ingest failed' : 'The replica mirror failed');
    } finally {
      setSyncing(false);
      setConfirmSync(null);
    }
  };

  /** The register's export: the rows its search, status and filters show (`params`). */
  const exportRegister = (type: string, params: Record<string, unknown>) => async (format: 'xlsx' | 'csv' | 'pdf') => {
    try {
      await downloadFile(`/job-work/export/${type}${qs({ ...params, format })}`, `job-work-${type}.${format}`);
    } catch (err) {
      toast.fromError(err, 'The export failed');
    }
  };

  const printDoc = (kind: 'annexure' | 'challan' | 'gate-pass', module: 'conversion' | 'fms' | 'rgp' | null, id: number, ref: string) => {
    if (kind === 'annexure') setPrint({ title: `Annexure-II · ${ref}`, url: `/job-work/documents/annexure-ii/${module}/${id}`, filename: `ANNEXURE-II-${safeName(ref)}.html` });
    else if (kind === 'challan') setPrint({ title: `Delivery challan · ${ref}`, url: `/job-work/documents/challan/${module}/${id}`, filename: `Delivery-Challan-${safeName(ref)}.html` });
    else setPrint({ title: `Returnable gate pass · ${ref}`, url: `/job-work/documents/gate-pass/${id}`, filename: `Gate-Pass-${safeName(ref)}.html` });
  };

  const statusButton = (module: RefModule, r: Row, status: string, received: number) => (can('job_work.adjust') ? (
    <Button size="xs" variant="ghost" data-testid={`jw-status-${r.id}`} onClick={(e) => { e.stopPropagation(); setStatusTarget({ module, id: r.id, ref: r.ref_code || r.challan_no || r.unique_code, status, source: r.source, received }); }}>
      {['Completed', 'Closed', 'Close', 'Cancelled'].includes(status) ? 'Reopen' : 'Close'}
    </Button>
  ) : null);
  const refCell = (r: Row, fallback: string) => (
    <span style={{ display: 'inline-flex', flexDirection: 'column' }}>
      {mono(r.ref_code || fallback)}
      {r.ref_code && r.ref_code !== fallback ? <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>{fallback}</span> : null}
    </span>
  );
  const docStatus = (r: Row) => (Number(r.doc_lines) > 1 ? <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>Doc: {r.doc_status} ({r.doc_closed_lines}/{r.doc_lines})</span> : null);

  const printButtons = (module: 'conversion' | 'fms', r: Row, ref: string) => (can('job_work.print') ? (
    <>
      <Button size="xs" variant="ghost" icon={<FileText size={13} />} onClick={(e) => { e.stopPropagation(); printDoc('annexure', module, r.id, ref); }}>Annexure-II</Button>
      <Button size="xs" variant="ghost" icon={<Printer size={13} />} onClick={(e) => { e.stopPropagation(); printDoc('challan', module, r.id, ref); }}>DC</Button>
    </>
  ) : null);

  const convColumns: Column<Row>[] = useMemo(() => [
    { key: 'ref', header: 'Ref. code / challan', sortKey: 'ref', render: (r) => refCell(r, r.challan_no) },
    { key: 'date', header: 'Date', sortKey: 'date', render: (r) => formatDate(r.outward_date) },
    { key: 'vendor', header: 'Job worker', sortKey: 'vendor', render: (r) => r.vendor_name },
    { key: 'item', header: 'Item', sortKey: 'item', render: (r) => r.item_name },
    { key: 'qty', header: 'Sent', sortKey: 'qty', align: 'right', render: (r) => `${qty(r.outward_qty)} ${r.uom}` },
    { key: 'received', header: 'Received', sortKey: 'received', align: 'right', render: (r) => qty(r.total_received_qty) },
    {
      key: 'pending', header: 'Pending', sortKey: 'pending', align: 'right', render: (r) => (
        <span title={Number(r.unconverted_receipts) > 0 ? `Not converted (no factor): ${r.unconverted_detail}` : undefined}>
          {qty(r.pending_qty)} {r.uom}{Number(r.unconverted_receipts) > 0 ? <span style={{ color: 'var(--text-warning)' }}> · {r.unconverted_receipts} receipt(s) need a factor</span> : null}
        </span>
      ),
    },
    { key: 'loss', header: 'Process loss', sortKey: 'loss', align: 'right', render: (r) => qty(r.process_loss) },
    { key: 'status', header: 'Status', sortKey: 'status', render: (r) => <JwStatusBadge status={r.computed_status} /> },
    { key: 'source', header: 'Source', render: (r) => <SourceBadge source={r.source} /> },
    {
      key: 'actions', header: '', locked: true, render: (r) => (
        <div style={{ display: 'flex', gap: 4 }}>
          {can('job_work.issue') && !['Completed', 'Closed', 'Cancelled'].includes(r.computed_status) && (
            <Button size="xs" variant="secondary" icon={<ArrowDownLeft size={13} />} onClick={(e) => { e.stopPropagation(); setRecvConv(r as ConversionChallanRow); }}>Receive</Button>
          )}
          {printButtons('conversion', r, r.challan_no)}
          {statusButton('conversion', r, r.computed_status, Number(r.total_received_qty))}
        </div>
      ),
    },
  ], [can]); // eslint-disable-line react-hooks/exhaustive-deps

  const fmsColumns: Column<Row>[] = useMemo(() => [
    { key: 'ref', header: 'Ref. code', sortKey: 'ref', render: (r) => refCell(r, r.unique_code) },
    { key: 'date', header: 'Entry date', sortKey: 'date', render: (r) => formatDate(r.entry_date) },
    { key: 'vendor', header: 'Job worker', sortKey: 'vendor', render: (r) => r.vendor_name || '—' },
    { key: 'process', header: 'Process', render: (r) => r.process_name || '—' },
    { key: 'item', header: 'Item', sortKey: 'item', render: (r) => r.item_name },
    { key: 'qty', header: 'Sent', sortKey: 'qty', align: 'right', render: (r) => `${qty(r.qty_nos)} Nos / ${qty(r.weight_kg)} Kg` },
    { key: 'received', header: 'Received', sortKey: 'received', align: 'right', render: (r) => `${qty(r.total_received_qty)} Nos / ${qty(r.total_received_weight)} Kg` },
    { key: 'pending', header: 'Outstanding', sortKey: 'pending', align: 'right', render: (r) => `${qty(r.outstanding)} ${r.basis_uom}` },
    { key: 'status', header: 'Status', sortKey: 'status', render: (r) => <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 2 }}><JwStatusBadge status={r.computed_status} />{docStatus(r)}</span> },
    { key: 'source', header: 'Source', render: (r) => <SourceBadge source={r.source} /> },
    {
      key: 'actions', header: '', locked: true, render: (r) => (
        <div style={{ display: 'flex', gap: 4 }}>
          {can('job_work.issue') && !['Completed', 'Closed', 'Cancelled'].includes(r.computed_status) && (
            <Button size="xs" variant="secondary" icon={<ArrowDownLeft size={13} />} onClick={(e) => { e.stopPropagation(); setRecvFms(r as FmsLineRow); }}>Receive</Button>
          )}
          {printButtons('fms', r, r.dc_no)}
          {statusButton('fms', r, r.computed_status, Number(r.total_received_qty) + Number(r.total_received_weight))}
        </div>
      ),
    },
  ], [can]); // eslint-disable-line react-hooks/exhaustive-deps

  const gpColumns: Column<Row>[] = useMemo(() => [
    { key: 'ref', header: 'Ref. code', sortKey: 'ref', render: (r) => refCell(r, r.unique_code) },
    { key: 'date', header: 'Date', sortKey: 'date', render: (r) => formatDate(r.item_entry_date) },
    { key: 'vendor', header: 'Party', sortKey: 'vendor', render: (r) => r.supplier_name || '—' },
    { key: 'item', header: 'Item', sortKey: 'item', render: (r) => r.item_description },
    { key: 'transport', header: 'Transport', render: (r) => r.transport_details || '—' },
    { key: 'qty', header: 'Issued', sortKey: 'qty', align: 'right', render: (r) => `${qty(r.issue_qty)} ${r.uom}` },
    { key: 'received', header: 'Returned', sortKey: 'received', align: 'right', render: (r) => qty(r.inward_qty) },
    { key: 'pending', header: 'Pending', sortKey: 'pending', align: 'right', render: (r) => qty(r.pending_qty) },
    { key: 'status', header: 'Status', sortKey: 'status', render: (r) => <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 2 }}><JwStatusBadge status={r.computed_status || r.computed_closure_status} />{docStatus(r)}</span> },
    { key: 'source', header: 'Source', render: (r) => <SourceBadge source={r.source} /> },
    {
      key: 'actions', header: '', locked: true, render: (r) => (
        <div style={{ display: 'flex', gap: 4 }}>
          {can('job_work.issue') && r.computed_closure_status !== 'Close' && (
            <Button size="xs" variant="secondary" icon={<ArrowDownLeft size={13} />} onClick={(e) => { e.stopPropagation(); setRecvGp(r as GatePassLineRow); }}>Receive</Button>
          )}
          {can('job_work.print') && (
            <Button size="xs" variant="ghost" icon={<Printer size={13} />} onClick={(e) => { e.stopPropagation(); printDoc('gate-pass', null, r.id, r.gate_pass_no); }}>Gate pass</Button>
          )}
          {can('job_work.print') && r.dc_type === 'JOB_WORK_ANNEXURE_II' && (
            <Button size="xs" variant="ghost" icon={<FileText size={13} />} onClick={(e) => { e.stopPropagation(); printDoc('annexure', 'rgp', r.id, r.gate_pass_no); }}>Annexure-II</Button>
          )}
          {statusButton('rgp', r, r.computed_status || r.computed_closure_status, Number(r.inward_qty))}
        </div>
      ),
    },
  ], [can]); // eslint-disable-line react-hooks/exhaustive-deps

  const inwardColumns = (m: Module): Column<Row>[] => [
    { key: 'receipt', header: 'Receipt', render: (r) => mono(r.receipt_no) },
    { key: 'date', header: 'Date', render: (r) => formatDate(m === 'rgp' ? r.receive_date : r.receipt_date) },
    { key: 'ref', header: m === 'conversion' ? 'Challan' : 'Line', render: (r) => mono(m === 'conversion' ? r.challan_no : r.unique_code) },
    { key: 'party', header: m === 'rgp' ? 'Party' : 'Job worker', render: (r) => (m === 'rgp' ? r.supplier_name : r.vendor_name) || '—' },
    { key: 'item', header: 'Item', render: (r) => (m === 'rgp' ? r.item_description : r.item_name) || '—' },
    { key: 'invoice', header: 'Invoice', render: (r) => r.invoice_no || '—' },
    {
      key: 'qty', header: 'Qty', align: 'right', render: (r) => {
        const entered = r.entered_qty !== null && r.entered_qty !== undefined ? `${qty(r.entered_qty)} ${r.entered_uom ?? ''}` : null;
        const base = m === 'conversion' && r.base_qty !== null && r.base_qty !== undefined && r.base_uom && String(r.base_uom).toUpperCase() !== String(r.uom ?? '').toUpperCase()
          ? ` = ${qty(r.base_qty)} ${r.base_uom}` : '';
        return <span>{qty(m === 'rgp' ? r.receive_qty : r.received_qty)}{m === 'conversion' ? ` ${r.uom ?? ''}` : ''}{base}{entered && m !== 'conversion' ? <span style={{ color: 'var(--text-3)' }}> (entered {entered})</span> : null}</span>;
      },
    },
    ...(m === 'fms' ? [{ key: 'kg', header: 'Net Kg', align: 'right' as const, render: (r: Row) => qty(r.net_weight) }] : []),
    { key: 'source', header: 'Source', render: (r) => <SourceBadge source={r.source} /> },
    {
      key: 'actions', header: '', locked: true, render: (r) => (r.source === 'ERP' && can('job_work.edit') ? (
        <Button size="xs" variant="ghost" onClick={(e) => {
          e.stopPropagation();
          setCorrection(m === 'fms'
            ? { module: 'fms', id: r.id, receiptNo: r.receipt_no, qty: Number(r.received_qty), uom: 'NOS', kg: Number(r.net_weight) }
            : { module: m, id: r.id, receiptNo: r.receipt_no, qty: Number(m === 'rgp' ? (r.entered_qty ?? r.receive_qty) : r.received_qty), uom: String(m === 'rgp' ? (r.entered_uom ?? '') : (r.uom ?? '')) });
        }}>Correct</Button>
      ) : null),
    },
  ];

  const subNav = (view: 'outward' | 'inward', set: (v: 'outward' | 'inward') => void, labels: [string, string]) => (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      <Button size="sm" variant={view === 'outward' ? 'primary' : 'secondary'} onClick={() => set('outward')}>{labels[0]}</Button>
      <Button size="sm" variant={view === 'inward' ? 'primary' : 'secondary'} onClick={() => set('inward')}>{labels[1]}</Button>
    </div>
  );
  const searchBox = (value: string, set: (v: string) => void, placeholder: string) => (
    <div style={{ width: 240, maxWidth: '100%' }}><Input value={value} onChange={(e) => set(e.target.value)} placeholder={placeholder} /></div>
  );
  const bar = (children: React.ReactNode) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>{children}</div>
  );
  const canExport = can('job_work.export');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <PageHeader
        title="Job Work Management"
        subtitle="Conversion & Moulding · Outsourced Process (FMS) · Returnable Gate Pass · Annexure-II"
        actions={can('job_work.admin') ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button variant="secondary" icon={<RefreshCw size={14} />} loading={syncing && confirmSync === 'ingest'} onClick={() => setConfirmSync('ingest')}>Sync Google Sheets</Button>
            <Button variant="secondary" icon={<HardDriveDownload size={14} />} loading={syncing && confirmSync === 'replica'} onClick={() => setConfirmSync('replica')}>Mirror to replica</Button>
          </div>
        ) : undefined}
      />

      <Tabs
        active={activeTab}
        onChange={(key) => setSearchParams({ tab: key })}
        tabs={[
          { key: 'dashboard', label: 'Dashboard', icon: <LayoutDashboard size={15} /> },
          { key: 'conversion', label: 'Conversion & Moulding', icon: <Layers size={15} /> },
          { key: 'fms', label: 'Outsourced Process (FMS)', icon: <Factory size={15} /> },
          { key: 'gate-pass', label: 'Returnable Gate Pass', icon: <Truck size={15} /> },
          { key: 'annexure', label: 'Annexure-II', icon: <ClipboardCheck size={15} /> },
          { key: 'units', label: 'Units & Conversions', icon: <Layers size={15} /> },
        ]}
      />

      {activeTab === 'dashboard' && <JobWorkDashboard />}

      {activeTab === 'conversion' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {bar(<>
            {subNav(convView, setConvView, ['Outward challans & balance', 'Receipt register'])}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {convView === 'outward'
                ? searchBox(convOut.search, convOut.setSearch, 'Search challan, job worker, item…')
                : searchBox(convIn.search, convIn.setSearch, 'Search receipt, challan, invoice…')}
              {convView === 'outward' && (
                <div style={{ width: 170 }}>
                  <Select value={convStatus} onChange={(e) => { setConvStatus(e.target.value); convOut.setPage(1); }}>
                    <option value="">All statuses</option><option value="Open">Not received</option>
                    <option value="Partially Received">Partially received</option><option value="Completed">Completed / closed</option>
                  </Select>
                </div>
              )}
              {can('job_work.issue') && <Button variant="secondary" icon={<ArrowDownLeft size={14} />} data-testid="jw-by-code-conversion" onClick={() => setByCode('conversion')}>Receive by code</Button>}
              {can('job_work.create') && <Button variant="primary" icon={<Plus size={14} />} onClick={() => setNewConv(true)}>New outward challan</Button>}
            </div>
          </>)}
          {filterBar(convView === 'outward')}
          {convView === 'outward' ? (
            <DataTable<Row> columns={convColumns} rows={convOut.query.data?.data ?? []} rowKey={(r) => r.id} {...convOut.tableProps}
              onRowClick={(r) => setRecord({ module: 'conversion', id: r.id })} onExport={canExport ? exportRegister('conversion-outward', convOut.filterParams) : undefined}
              emptyTitle="No challans" emptyMessage="No conversion challan matches these filters." />
          ) : (
            <DataTable<Row> columns={inwardColumns('conversion')} rows={convIn.query.data?.data ?? []} rowKey={(r) => r.id} {...convIn.tableProps}
              onExport={canExport ? exportRegister('conversion-inward', convIn.filterParams) : undefined} emptyTitle="No receipts" emptyMessage="No receipt matches this search." />
          )}
        </div>
      )}

      {activeTab === 'fms' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {bar(<>
            {subNav(fmsView, setFmsView, ['Delivery challans & balance', 'Receipt register'])}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {fmsView === 'outward'
                ? searchBox(fmsOut.search, fmsOut.setSearch, 'Search DC, line, job worker, item…')
                : searchBox(fmsIn.search, fmsIn.setSearch, 'Search receipt, DC, invoice…')}
              {fmsView === 'outward' && <>
                <div style={{ width: 170 }}>
                  <Select value={fmsStatus} onChange={(e) => { setFmsStatus(e.target.value); fmsOut.setPage(1); }}>
                    <option value="">All statuses</option><option value="Open">Not received</option>
                    <option value="Partially Received">Partially received</option><option value="Completed">Completed / closed</option>
                  </Select>
                </div>
                <div style={{ width: 190 }}>
                  <Select value={fmsProcess} onChange={(e) => { setFmsProcess(e.target.value); fmsOut.setPage(1); }}>
                    <option value="">All processes</option>
                    {(fmsFilters.data?.processes ?? []).map((p) => <option key={p} value={p}>{p}</option>)}
                  </Select>
                </div>
              </>}
              {can('job_work.issue') && <Button variant="secondary" icon={<ArrowDownLeft size={14} />} data-testid="jw-by-code-fms" onClick={() => setByCode('fms')}>Receive by code</Button>}
              {can('job_work.create') && <Button variant="primary" icon={<Plus size={14} />} onClick={() => setNewFms(true)}>New delivery challan</Button>}
            </div>
          </>)}
          {filterBar(fmsView === 'outward')}
          {fmsView === 'outward' ? (
            <DataTable<Row> columns={fmsColumns} rows={fmsOut.query.data?.data ?? []} rowKey={(r) => r.id} {...fmsOut.tableProps}
              onRowClick={(r) => setRecord({ module: 'fms', id: r.id })} onExport={canExport ? exportRegister('fms-outward', fmsOut.filterParams) : undefined}
              emptyTitle="No FMS lines" emptyMessage="No outsourced process line matches these filters." />
          ) : (
            <DataTable<Row> columns={inwardColumns('fms')} rows={fmsIn.query.data?.data ?? []} rowKey={(r) => r.id} {...fmsIn.tableProps}
              onExport={canExport ? exportRegister('fms-inward', fmsIn.filterParams) : undefined} emptyTitle="No receipts" emptyMessage="No receipt matches this search." />
          )}
        </div>
      )}

      {activeTab === 'gate-pass' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {bar(<>
            {subNav(gpView, setGpView, ['Gate passes & balance', 'Return register'])}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {gpView === 'outward'
                ? searchBox(gpOut.search, gpOut.setSearch, 'Search gate pass, line, party, item…')
                : searchBox(gpIn.search, gpIn.setSearch, 'Search receipt, gate pass, party…')}
              {gpView === 'outward' && (
                <div style={{ width: 150 }}>
                  <Select value={gpStatus} onChange={(e) => { setGpStatus(e.target.value); gpOut.setPage(1); }}>
                    <option value="">All statuses</option><option value="Open">Open</option><option value="Close">Closed</option>
                  </Select>
                </div>
              )}
              {can('job_work.issue') && <Button variant="secondary" icon={<ArrowDownLeft size={14} />} data-testid="jw-by-code-rgp" onClick={() => setByCode('rgp')}>Receive by code</Button>}
              {can('job_work.create') && <Button variant="primary" icon={<Plus size={14} />} onClick={() => setNewGp(true)}>New gate pass</Button>}
            </div>
          </>)}
          {filterBar(gpView === 'outward')}
          {gpView === 'outward' ? (
            <DataTable<Row> columns={gpColumns} rows={gpOut.query.data?.data ?? []} rowKey={(r) => r.id} {...gpOut.tableProps}
              onRowClick={(r) => setRecord({ module: 'rgp', id: r.id })} onExport={canExport ? exportRegister('gate-pass-outward', gpOut.filterParams) : undefined}
              emptyTitle="No gate pass lines" emptyMessage="No gate pass line matches these filters." />
          ) : (
            <DataTable<Row> columns={inwardColumns('rgp')} rows={gpIn.query.data?.data ?? []} rowKey={(r) => r.id} {...gpIn.tableProps}
              onExport={canExport ? exportRegister('gate-pass-inward', gpIn.filterParams) : undefined} emptyTitle="No returns" emptyMessage="No return matches this search." />
          )}
        </div>
      )}

      {activeTab === 'annexure' && <AnnexureRegister onPrint={(m, id, ref) => printDoc('annexure', m, id, ref)} />}

      {activeTab === 'units' && <UnitsPanel />}

      <RecordDrawer target={record} onClose={() => setRecord(null)} />
      <JobWorkPrintModal open={Boolean(print)} onClose={() => setPrint(null)} title={print?.title ?? ''} documentUrl={print?.url ?? null} downloadFilename={print?.filename} />
      <NewConversionOutwardModal open={newConv} onClose={() => setNewConv(false)} onSuccess={refreshAll} />
      <NewConversionInwardModal open={Boolean(recvConv)} challan={recvConv} onClose={() => setRecvConv(null)} onSuccess={refreshAll} />
      <NewFmsOutwardModal open={newFms} onClose={() => setNewFms(false)} onSuccess={refreshAll} />
      <NewFmsInwardModal open={Boolean(recvFms)} line={recvFms} onClose={() => setRecvFms(null)} onSuccess={refreshAll} />
      <NewGatePassOutwardModal open={newGp} onClose={() => setNewGp(false)} onSuccess={refreshAll} />
      <NewGatePassInwardModal open={Boolean(recvGp)} line={recvGp} onClose={() => setRecvGp(null)} onSuccess={refreshAll} />
      <RefCodeInwardModal open={Boolean(byCode)} module={byCode ?? 'conversion'} onClose={() => setByCode(null)} onSuccess={refreshAll} />
      <StatusActionDialog target={statusTarget} onClose={() => setStatusTarget(null)} onDone={refreshAll} />
      <CorrectReceiptDialog target={correction} onClose={() => setCorrection(null)} onDone={refreshAll} />
      <ConfirmDialog
        open={Boolean(confirmSync)}
        onClose={() => { if (!syncing) setConfirmSync(null); }}
        onConfirm={() => confirmSync && void runSync(confirmSync)}
        title={confirmSync === 'ingest' ? 'Ingest the Job Work Google Sheets?' : 'Mirror Job Work to the replica sheet?'}
        message={confirmSync === 'ingest'
          ? 'Sheet rows are written over the Job Work registers (rows created in the ERP are not part of the sheets).'
          : 'The replica spreadsheet tabs are overwritten with the current registers.'}
        confirmLabel={confirmSync === 'ingest' ? 'Ingest now' : 'Mirror now'}
        variant="primary"
        loading={syncing}
      />
    </div>
  );
}
