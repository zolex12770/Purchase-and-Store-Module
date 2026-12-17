/**
 * GRN — Data (SRS §12).
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Plus, Download, Printer, Truck, ExternalLink } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useDownload, listExportPath } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { PermanentDeleteButton } from '../../components/PermanentDeleteButton';
import { canPermanentlyDelete } from '../../lib/permanentDelete';
import { useFilters, filterIdentity } from '../../lib/useFilters';
import { PageHeader } from '../../layout/AppShell';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { Button, Tabs, StatusBadge } from '../../components/ui';
import { DocumentQuickViewModal } from '../../components/DocumentQuickViewModal';
import { DocumentSoftCopyModal } from '../../components/DocumentSoftCopyModal';
import { GrnSubRow } from '../../components/DocumentSubRows';
import { StatTile, StatGrid, LineScopeNote } from '../../components/KpiCard';
import { money, qty, formatDate, formatDateTime, count, text } from '../../lib/format';
import { formatUomTotals, formatUomTooltip, type UomTotalRow } from '../../lib/uomFormat';
import { useLookups } from '../../lib/masters';
import { useFinancialYears, fyLabel } from '../../lib/financialYear';

interface GrnRow {
  id: number;
  grn_no: string;
  /** p8: the GRN's financial year ('2026-27'): numbers restart every 1 April. */
  financial_year?: string | null;
  grn_date: string;
  grn_time: string;
  status: string;
  invoice_no: string | null;
  invoice_date: string | null;
  challan_no: string;
  challan_date: string | null;
  vehicle_no: string;
  grn_type_name: string | null;
  po_id: number | null;
  po_no: string | null;
  po_date: string | null;
  po_status: string | null;
  po_numbers: string | null;
  is_po_based: boolean;
  supplier_id: number;
  supplier_name: string;
  supplier_code: string;
  received_by_name: string | null;
  line_count: number | null;
  total_qty: string | null;
  physical_qty?: string | null;
  accepted_qty?: string | null;
  rejected_qty?: string | null;
  hold_qty?: string | null;
  rework_qty?: string | null;
  pending_qc_qty?: string | null;
  usable_qty?: string | null;
  total_amount: string | null;
  items_summary?: string | null;
  cancelled_at?: string | null;
  cancel_reason?: string | null;
  cancelled_by_name?: string | null;
  remarks: string;
  uom_totals?: UomTotalRow[];
}

const STATUS_TABS = [
  { key: '', label: 'All Active' },
  { key: 'DRAFT', label: 'Draft' },
  { key: 'POSTED', label: 'Posted' },
  { key: 'CANCELLED', label: 'Cancelled' },
];

export default function GrnList() {
  const download = useDownload();
  const navigate = useNavigate();
  const { can } = useAuth();
  // p7-del: Admin / Super Admin see the permanent delete (lib/permanentDelete.ts).
  const isAdmin = canPermanentlyDelete(can);
  const { filters, setFilters, clearFilters, activeCount } = useFilters();
  const { data: lookups } = useLookups();
  const uomScope = { filters, lookups };
  const financialYears = useFinancialYears('grn');
  const [quickViewId, setQuickViewId] = useState<number | null>(null);
  const [softCopy, setSoftCopy] = useState<{ id: number; docNo: string } | null>(null);

  const activeStatus = (filters.status as string[] | undefined)?.[0] ?? '';

  const query = qs({
    page: filters.page, pageSize: filters.pageSize, search: filters.search,
    sortBy: filters.sortBy, sortDir: filters.sortDir,
    status: filters.status, qcStatus: filters.qcStatus, dateFrom: filters.dateFrom, dateTo: filters.dateTo,
    supplierId: filters.supplierId, itemId: filters.itemId, uomId: filters.uomId, poId: filters.poId,
    userId: filters.userId, requesterUserId: filters.requesterUserId, departmentId: filters.departmentId, costCentreId: filters.costCentreId, hodId: filters.hodId,
    // The item dimensions the dashboard's received-quantity KPIs drill with.
    mainGroupId: filters.mainGroupId, subMainGroupId: filters.subMainGroupId, itemTypeId: filters.itemTypeId,
    // Owner, 2-Dec (common filters): GRN number.
    docNo: filters.docNo,
    // p8: financial year(s).
    fy: filters.fy,
  });

  const list = useQuery({
    queryKey: ['grn', query],
    queryFn: () => api.getWithMeta<GrnRow[], PageMeta & {
      statusCounts: Record<string, number>;
      totals?: {
        grnCount: number;
        lineCount: number;
        totalQty: number;
        totalAmount: number;
        pendingQcCount: number;
        qcPassedCount: number;
        qcFailedCount: number;
        qcStatusCounts?: Record<string, number>;
        byUom?: UomTotalRow[];
        /** An item-level filter narrowed the tiles to its lines. */
        lineScoped?: boolean;
      };
    }>(`/grn${query}`),
  });

  const counts = list.data?.meta.statusCounts ?? {};
  // All Active excludes CANCELLED GRNs so the active register badge reflects valid Draft + Posted GRNs only.
  const totalAll = Object.entries(counts).filter(([k]) => k !== 'CANCELLED').reduce((a, [, b]) => a + b, 0);
  const totals = list.data?.meta.totals;
  const qcCount = (code: string) => totals?.qcStatusCounts?.[code] ?? 0;
  const pendingQcDetail = [
    qcCount('QC_IN_PROGRESS') > 0 ? `${count(qcCount('QC_IN_PROGRESS'))} under testing` : '',
    qcCount('ON_HOLD') > 0 ? `${count(qcCount('ON_HOLD'))} on hold` : '',
  ].filter(Boolean).join(' · ') || undefined;
  const passedQcDetail = qcCount('ACCEPTED_WITH_DEVIATION') > 0
    ? `${count(qcCount('ACCEPTED_WITH_DEVIATION'))} with deviation` : undefined;

  const columns: Column<GrnRow>[] = [
    {
      key: 'no', header: 'GRN No', sortKey: 'grnNo', width: '160px',
      render: (r) => (
        <span className="cell-code cell-link" onClick={(e) => { e.stopPropagation(); setQuickViewId(r.id); }}>
          {r.grn_no}
        </span>
      ),
    },
    {
      key: 'fy', header: 'FY', sortKey: 'financialYear', width: '88px',
      render: (r) => <span className="cell-muted">{text(fyLabel(r.financial_year))}</span>,
    },
    {
      key: 'date', header: 'Date', sortKey: 'grnDate', width: '110px',
      render: (r) => (
        <div>
          <div>{formatDate(r.grn_date)}</div>
          <div className="mono" style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{r.grn_time}</div>
        </div>
      ),
    },
    {
      key: 'po', header: 'PO No', sortKey: 'poNo',
      render: (r) => (
        <div>
          {r.is_po_based ? (
            <>
              <span className="cell-code">{r.po_numbers ?? r.po_no}</span>
              {r.po_date && <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{formatDate(r.po_date)}</div>}
            </>
          ) : (
            <span className="cell-muted">Direct (no PO)</span>
          )}
        </div>
      ),
    },
    {
      key: 'supplier', header: 'Supplier', sortKey: 'supplier',
      render: (r) => (
        <div style={{ maxWidth: 220 }}>
          <div className="cell-strong truncate">{r.supplier_name}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{r.supplier_code}</div>
        </div>
      ),
    },
    { key: 'challan', header: 'Challan No', optional: true, render: (r) => <span className="cell-muted">{text(r.challan_no)}</span> },
    { key: 'billNo', header: 'Bill No.', sortKey: 'invoiceNo', render: (r) => <span className="cell-code">{text(r.invoice_no)}</span> },
    { key: 'billDate', header: 'Bill Date', sortKey: 'invoiceDate', render: (r) => <span className="cell-muted">{r.invoice_date ? formatDate(r.invoice_date) : '—'}</span> },
    { key: 'grntype', header: 'GRN Type', optional: true, render: (r) => <span className="cell-muted">{text(r.grn_type_name)}</span> },
    { key: 'receiver', header: 'Received By', optional: true, render: (r) => text(r.received_by_name) },
    { key: 'lines', header: 'Lines', align: 'right', render: (r) => <span className="num">{count(r.line_count ?? 0)}</span> },
    {
      key: 'qty',
      header: 'GRN Qty (Phys / Usable)',
      align: 'right',
      render: (r) => {
        const acc = Number(r.accepted_qty ?? 0);
        const rej = Number(r.rejected_qty ?? 0);
        const hold = Number(r.hold_qty ?? 0);
        const rw = Number(r.rework_qty ?? 0);
        const pend = Number(r.pending_qc_qty ?? 0);
        const hasSplit = rej > 0 || hold > 0 || rw > 0 || pend > 0;
        return (
          <div>
            <span className="num cell-strong" title={formatUomTooltip(r.uom_totals, 'qty')}>
              {r.uom_totals?.length ? formatUomTotals(r.uom_totals, 'qty') : qty(r.total_qty ?? 0)}
            </span>
            {hasSplit && (
              <div style={{ fontSize: '10px', marginTop: 2 }}>
                <span style={{ color: 'var(--success-700)' }}>{qty(acc)} acc</span>
                {rej > 0 && <span style={{ color: 'var(--danger-600)', marginLeft: 4 }}>· {qty(rej)} rej</span>}
                {hold > 0 && <span style={{ color: 'var(--warning-700)', marginLeft: 4 }}>· {qty(hold)} hold</span>}
                {rw > 0 && <span style={{ color: 'var(--warning-700)', marginLeft: 4 }}>· {qty(rw)} rework</span>}
                {pend > 0 && <span className="cell-muted" style={{ marginLeft: 4 }}>· {qty(pend)} pend QC</span>}
              </div>
            )}
          </div>
        );
      },
    },
    { key: 'value', header: 'Value', align: 'right', render: (r) => <span className="num">{money(r.total_amount ?? 0)}</span> },
    ...(activeStatus === 'CANCELLED' ? [
      { key: 'itemsSummary', header: 'Item Details', render: (r: GrnRow) => <div style={{ maxWidth: 280 }} className="cell-muted truncate" title={r.items_summary ?? ''}>{text(r.items_summary)}</div> },
      { key: 'cancelledAt', header: 'Cancellation Date', render: (r: GrnRow) => <span className="cell-muted">{r.cancelled_at ? formatDateTime(r.cancelled_at) : '—'}</span> },
      { key: 'cancelledBy', header: 'Cancelled By', render: (r: GrnRow) => <span className="cell-muted">{text(r.cancelled_by_name)}</span> },
      { key: 'cancelReason', header: 'Cancellation Reason', render: (r: GrnRow) => <div style={{ maxWidth: 240 }} title={r.cancel_reason ?? ''}>{text(r.cancel_reason)}</div> },
    ] as Column<GrnRow>[] : []),
    { key: 'status', header: 'Status', sortKey: 'status', align: 'center', render: (r) => <StatusBadge status={r.status} /> },
    { key: 'postatus', header: 'PO Status', align: 'center', optional: true, render: (r) => (r.po_status ? <StatusBadge status={r.po_status} /> : <span className="cell-faint">—</span>) },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: isAdmin ? '108px' : '76px',
      render: (r) => (
        <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          <Button variant="ghost" size="sm" title="Preview / Print / Download PDF" onClick={() => setSoftCopy({ id: r.id, docNo: r.grn_no })}>
            <Printer size={13} />
          </Button>
          <PermanentDeleteButton type="grn" id={r.id} docNo={r.grn_no} invalidate={[['grn']]} size="sm" />
          <Button variant="ghost" size="sm" title="Open GRN" onClick={() => navigate(`/grn/${r.id}`)}>
            <ExternalLink size={13} />
          </Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Goods Receipt Note"
        subtitle="Receipts against purchase orders — partial or final"
        breadcrumbs={[{ label: 'GRN', to: '/grn' }, { label: 'Data' }]}
        actions={
          <>
            <Button variant="secondary" size="sm" icon={<Printer size={13} />} onClick={() => window.print()}>Print</Button>
            {can('grn.export') && (
              <Button variant="secondary" size="sm" icon={<Download size={13} />}
                      title="Item-wise register: one row per GRN item, all pages of the current filter"
                      onClick={() => void download(`/io/export/grn-lines?format=xlsx${query.replace('?', '&')}`, 'grn-items.xlsx')}>
                Export
              </Button>
            )}
            {can('grn.create') && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => navigate('/grn/new')}>
                Receive Material
              </Button>
            )}
          </>
        }
      />

      {totals && (
        <StatGrid min={180} style={{ marginBottom: totals.lineScoped ? 'var(--sp-2)' : 'var(--sp-4)' }}>
          <StatTile label="Total GRNs" value={count(totals.grnCount)} sub={`${count(totals.lineCount)} line item(s)`} />
          <StatTile label="Total Received Qty" value={qty(totals.totalQty)} uomRows={totals.byUom} uomMeasure="qty" uomScope={uomScope} />
          <StatTile label="Total Value" value={money(totals.totalAmount)} />
          {/* Each QC tile opens the list filtered by exactly the codes it counts. */}
          <StatTile label="Pending QC" value={count(totals.pendingQcCount)} sub={pendingQcDetail}
                    tone={totals.pendingQcCount > 0 ? 'warning' : 'default'}
                    onClick={() => setFilters({ qcStatus: ['PENDING_QC', 'QC_IN_PROGRESS', 'ON_HOLD'] })} />
          <StatTile label="QC Passed" value={count(totals.qcPassedCount)} sub={passedQcDetail} tone="success"
                    onClick={() => setFilters({ qcStatus: ['QC_PASSED', 'ACCEPTED_WITH_DEVIATION'] })} />
          {totals.qcFailedCount > 0 && (
            <StatTile label="QC Failed" value={count(totals.qcFailedCount)} tone="danger"
                      onClick={() => setFilters({ qcStatus: ['QC_FAILED'] })} />
          )}
        </StatGrid>
      )}
      {totals?.lineScoped && <LineScopeNote document="receipt" />}

      <div style={{ marginBottom: 'var(--sp-4)' }}>
        <Tabs
          tabs={STATUS_TABS.map((t) => ({ key: t.key, label: t.label, count: t.key === '' ? totalAll : (counts[t.key] ?? 0) }))}
          active={activeStatus}
          onChange={(k) => setFilters({ status: k ? [k] : undefined })}
        />
      </div>

      <FilterBar
        filters={filters} setFilters={setFilters} clearFilters={clearFilters} activeCount={activeCount}
        show={['dateRange', 'docNo', 'financialYear', 'user', 'requester', 'hod', 'department', 'costCentre', 'supplier', 'qcStatus', 'mainGroup', 'itemType', 'item', 'uom']}
        labels={{ docNo: 'GRN no', user: 'Received by' }}
        financialYearOptions={financialYears.options}
      />

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="grn"
        search={filters.search as string}
        onSearchChange={(v) => setFilters({ search: v || undefined })}
        searchPlaceholder="Search GRN, PO, supplier, challan…"
        sortBy={filters.sortBy as string}
        sortDir={filters.sortDir as 'asc' | 'desc'}
        onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
        meta={list.data?.meta}
        onPageChange={(p) => setFilters({ page: p }, { resetPage: false })}
        onPageSizeChange={(pageSize) => setFilters({ pageSize })}
        onRowClick={(r) => navigate(`/grn/${r.id}`)}
        renderSubRow={(r) => <GrnSubRow grnId={r.id} />}
        selectable={can('grn.export')}
        selectionResetKey={filterIdentity(filters)}
        exportFormats={['xlsx', 'pdf', 'csv']}
        // Excel / CSV: the item-wise register (one row per GRN item, owner 2026-12-04); PDF stays the
        // one-row-per-receipt summary, which fits a printed page.
        onExport={can('grn.export') ? (format, ids) => {
          const dataset = format === 'pdf' ? 'grn' : 'grn-lines';
          void download(listExportPath(dataset, format, query, ids), `${format === 'pdf' ? 'grn' : 'grn-items'}.${format}`);
        } : undefined}
        onPrint={() => window.print()}
        emptyTitle="No goods receipts found"
        emptyMessage={activeCount > 0 ? 'No receipts match the current filters.' : 'Receive goods against an issued purchase order to create your first GRN.'}
        emptyAction={can('grn.create') ? <Button variant="primary" icon={<Truck size={14} />} onClick={() => navigate('/grn/new')}>Receive Material</Button> : undefined}
      />

      <DocumentQuickViewModal type="grn" id={quickViewId} onClose={() => setQuickViewId(null)} />
      <DocumentSoftCopyModal kind="grn" id={softCopy?.id ?? null} docNo={softCopy?.docNo ?? ''} open={softCopy !== null} onClose={() => setSoftCopy(null)} />
    </>
  );
}
