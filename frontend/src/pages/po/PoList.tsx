/**
 * Purchase Order — Data / Pending PO / Complete PO (SRS §11.4).
 *
 * The same list serves all three sub-tabs; "pending" and "complete" are decided
 * by the authoritative balance on the server, not by a status string.
 */
import { useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Plus, Download, Printer, AlertTriangle, GitMerge, ExternalLink } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useDownload, listExportPath } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { PermanentDeleteButton } from '../../components/PermanentDeleteButton';
import { canPermanentlyDelete } from '../../lib/permanentDelete';
import { useFilters, filterIdentity } from '../../lib/useFilters';
import { PageHeader } from '../../layout/AppShell';
import { PoSubTabs } from '../../components/PoSubTabs';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { Button, StatusBadge, Badge, Card, CardBody, Segmented } from '../../components/ui';
import { DocumentQuickViewModal } from '../../components/DocumentQuickViewModal';
import { DocumentSoftCopyModal } from '../../components/DocumentSoftCopyModal';
import { PoSubRow } from '../../components/DocumentSubRows';
import { StatTile, StatGrid, LineScopeNote } from '../../components/KpiCard';
import { ReceiptEvidenceBadges, ReceiptEvidenceTiles } from '../../components/ReceiptEvidence';
import { money, qty, formatDate, count, text, ageLabel } from '../../lib/format';
import { formatUomTotals, formatUomTooltip, type UomTotalRow } from '../../lib/uomFormat';
import { useLookups } from '../../lib/masters';
import { isReceiptEvidence, type ReceiptEvidenceSummary } from '../../lib/receiptEvidence';
import { sourceModeLabel } from '../../lib/poFromIndent';
import { useFinancialYears, fyLabel } from '../../lib/financialYear';

interface PoRow {
  id: number;
  po_no: string;
  /** p8: the PO's financial year ('2026-27'): numbers restart every 1 April. */
  financial_year?: string | null;
  po_date: string;
  status: string;
  source_mode: string;
  po_type_name: string | null;
  supplier_id: number;
  supplier_name: string;
  supplier_code: string;
  supplier_city: string;
  payment_terms: string;
  delivery_date: string | null;
  line_count: number;
  total_po_qty: string;
  total_received_qty: string;
  total_pending_qty: string;
  live_stock_qty?: string;
  live_stock_summary?: string;
  total_amount: string;
  received_amount: string;
  pending_amount: string;
  age_days: number;
  source_indent_count: number;
  grn_count: number;
  created_by_name: string | null;
  remarks: string;
  /** Store receipt lines the link repair held back that name this PO (receipt evidence). */
  store_receipts_awaiting_link: number;
  /** Receipt lines on the store's GRN sheet that no ERP GRN holds, naming this PO. */
  store_sheet_receipts: number;
  uom_totals?: UomTotalRow[];
}

const VIEW_TABS = new Set(['all', 'unreceived', 'partial', 'complete']);

/** Where an order came from: every one, from an indent, or a Direct PO (the list's sourceMode filter). */
const SOURCE_OPTIONS = [
  { value: '', label: 'All' },
  { value: 'INDENT', label: sourceModeLabel('INDENT') },
  { value: 'DIRECT', label: sourceModeLabel('DIRECT') },
];

export default function PoList() {
  const download = useDownload();
  const navigate = useNavigate();
  const location = useLocation();
  const { can } = useAuth();
  // p7-del: Admin / Super Admin see the permanent delete (lib/permanentDelete.ts).
  const isAdmin = canPermanentlyDelete(can);
  const { filters, setFilters, clearFilters, activeCount } = useFilters();
  const { data: lookups } = useLookups();
  const financialYears = useFinancialYears('po');
  const [quickViewId, setQuickViewId] = useState<number | null>(null);
  const [softCopy, setSoftCopy] = useState<{ id: number; docNo: string } | null>(null);
  // p3-flow: how many PO lines draw on indent lines with no HOD approval (kept, flagged).
  // Only the count (one row); a server without the endpoint simply shows nothing.
  const indentExceptions = useQuery({
    queryKey: ['po-indent-exceptions', 'count'],
    queryFn: () => api.getWithMeta<unknown[], PageMeta>('/purchase-orders/exceptions/unapproved-indent?page=1&pageSize=1'),
    enabled: can('po.view'),
    retry: false,
    staleTime: 60_000,
  });
  const exceptionCount = indentExceptions.data?.meta.total ?? 0;

  const view = location.pathname.endsWith('/to-receive')
    ? 'unreceived'
    : location.pathname.endsWith('/partial')
      ? 'partial'
      : location.pathname.endsWith('/pending')
        ? 'pending'
        : location.pathname.endsWith('/complete')
          ? 'complete'
          : 'all';

  // What the store has recorded against the order: shown on unreceived / pending views.
  const receiptEvidence = (view === 'pending' || view === 'unreceived') && isReceiptEvidence(filters.receiptEvidence) ? filters.receiptEvidence : null;

  // The list's filters without paging and sort: the receipt evidence summary counts by them too.
  const listFilters = {
    search: filters.search,
    status: filters.status, dateFrom: filters.dateFrom, dateTo: filters.dateTo,
    supplierId: filters.supplierId, poTypeId: filters.poTypeId, itemId: filters.itemId, uomId: filters.uomId,
    userId: filters.userId, requesterUserId: filters.requesterUserId, departmentId: filters.departmentId, costCentreId: filters.costCentreId,
    mainGroupId: filters.mainGroupId, subMainGroupId: filters.subMainGroupId, itemTypeId: filters.itemTypeId,
    hodId: filters.hodId, view, overdue: filters.overdue,
    // Direct PO or From Indent: the list, its tiles and its export count the same orders.
    sourceMode: filters.sourceMode === 'DIRECT' || filters.sourceMode === 'INDENT' ? filters.sourceMode : undefined,
    // A KPI card's scope (Purchase Orders, Total PO Value …): every order but cancelled.
    excludeCancelled: filters.excludeCancelled,
    // Owner, 2-Dec (common filters): PO number; "GRN pending" on All (Open POs is that view already).
    docNo: filters.docNo, grnPending: view === 'all' ? filters.grnPending : undefined,
    // p8: financial year(s).
    fy: filters.fy,
  };
  const query = qs({
    page: filters.page, pageSize: filters.pageSize, sortBy: filters.sortBy, sortDir: filters.sortDir,
    ...listFilters, receiptEvidence: receiptEvidence ?? undefined,
  });

  // On the pending view, how the pending orders split by receipt evidence: each tile's
  // POs and value under the same filters, adding up to the Pending Value tile.
  const summaryQuery = qs(listFilters);
  const evidence = useQuery({
    queryKey: ['purchase-orders', 'receipt-evidence', 'summary', summaryQuery],
    queryFn: () => api.get<ReceiptEvidenceSummary>(`/purchase-orders/receipt-evidence/summary${summaryQuery}`),
    enabled: view === 'pending' || view === 'unreceived',
  });

  const list = useQuery({
    queryKey: ['purchase-orders', query],
    queryFn: () => api.getWithMeta<PoRow[], PageMeta & {
      statusCounts: Record<string, number>;
      categoryCounts?: { all: number; unreceived: number; partial: number; complete: number };
      totals: {
        poCount?: number | string;
        lineCount?: number | string;
        totalPoQty?: number | string;
        totalReceivedQty?: number | string;
        totalPendingQty?: number | string;
        value: string;
        pending: string;
        received: string;
        cancelledValue: string;
        byUom?: UomTotalRow[];
        /** An item-level filter narrowed the tiles to its lines. */
        lineScoped?: boolean;
      };
    }>(`/purchase-orders${query}`),
  });

  const counts = list.data?.meta.statusCounts ?? {};
  const categoryCounts = list.data?.meta.categoryCounts;
  const totalAll = categoryCounts?.all ?? Object.values(counts).reduce((a, b) => a + b, 0);
  const totals = list.data?.meta.totals;
  const uomScope = { filters, lookups };

  const columns: Column<PoRow>[] = [
    {
      key: 'no', header: 'PO No', sortKey: 'poNo', width: '160px',
      render: (r) => (
        <div>
          <span className="cell-code cell-link" onClick={(e) => { e.stopPropagation(); setQuickViewId(r.id); }}>{r.po_no}</span>
          <div className="row" style={{ gap: 4, marginTop: 2 }}>
            <Badge tone={r.source_mode === 'INDENT' ? 'info' : 'neutral'} plain>
              {sourceModeLabel(r.source_mode)}
            </Badge>
            {r.source_indent_count > 1 && (
              <span title={`Consolidated from ${r.source_indent_count} indents`}>
                <Badge tone="progress" plain>×{r.source_indent_count}</Badge>
              </span>
            )}
          </div>
        </div>
      ),
    },
    {
      key: 'fy', header: 'FY', sortKey: 'financialYear', width: '88px',
      render: (r) => <span className="cell-muted">{text(fyLabel(r.financial_year))}</span>,
    },
    {
      key: 'date', header: 'Date', sortKey: 'poDate', width: '108px',
      render: (r) => (
        <div>
          <div>{formatDate(r.po_date)}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{ageLabel(r.age_days)}</div>
        </div>
      ),
    },
    {
      key: 'supplier', header: 'Supplier', sortKey: 'supplier',
      render: (r) => (
        <div style={{ minWidth: 160, maxWidth: 240 }}>
          <div className="cell-strong cell-wrap">{r.supplier_name}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>
            {[r.supplier_code, r.supplier_city].filter(Boolean).join(' · ')}
          </div>
        </div>
      ),
    },
    { key: 'type', header: 'Indent Type', render: (r) => text(r.po_type_name) },
    { key: 'terms', header: 'Payment Terms', optional: true, render: (r) => text(r.payment_terms) },
    { key: 'lines', header: 'Lines', align: 'right', render: (r) => <span className="num">{count(r.line_count)}</span> },
    { key: 'poqty', header: 'PO Qty', align: 'right', render: (r) => <span className="num" title={formatUomTooltip(r.uom_totals, 'poQty')}>{r.uom_totals?.length ? formatUomTotals(r.uom_totals, 'poQty') : qty(r.total_po_qty)}</span> },
    { key: 'recvqty', header: 'Received Qty', align: 'right', optional: true, render: (r) => <span className="num">{qty(r.total_received_qty)}</span> },
    {
      key: 'pendqty', header: 'Pending GRN Qty', align: 'right',
      render: (r) => (
        <span className="num" title={formatUomTooltip(r.uom_totals, 'pendingQty')} style={{ color: Number(r.total_pending_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)', fontWeight: 600 }}>
          {r.uom_totals?.length && Number(r.total_pending_qty) > 0 ? formatUomTotals(r.uom_totals, 'pendingQty') : qty(r.total_pending_qty)}
        </span>
      ),
    },
    {
      key: 'liveStock', header: 'Live Stock', align: 'right',
      render: (r) => (
        <span className="num" style={{ color: 'var(--text-muted)' }} title="Current available item stock in store">
          {r.live_stock_summary ?? (r.live_stock_qty != null ? qty(r.live_stock_qty) : '—')}
        </span>
      ),
    },
    { key: 'amount', header: 'Amount', sortKey: 'totalAmount', align: 'right', render: (r) => <span className="num cell-strong">{money(r.total_amount)}</span> },
    { key: 'received', header: 'Received Value', align: 'right', optional: true, render: (r) => <span className="num" style={{ color: 'var(--success-600)' }}>{money(r.received_amount)}</span> },
    {
      key: 'pending', header: 'Pending Value', sortKey: 'pendingAmount', align: 'right',
      render: (r) => <span className="num" style={{ color: Number(r.pending_amount) > 0 ? 'var(--warning-600)' : 'var(--text-faint)' }}>{money(r.pending_amount)}</span>,
    },
    { key: 'grns', header: 'GRNs', align: 'right', optional: true, render: (r) => <span className="num">{count(r.grn_count)}</span> },
    {
      key: 'status', header: 'Status', sortKey: 'status', align: 'center',
      render: (r) => (
        <div>
          <StatusBadge status={r.status} />
          <ReceiptEvidenceBadges
            awaiting={Number(r.store_receipts_awaiting_link ?? 0)} sheet={Number(r.store_sheet_receipts ?? 0)} status={r.status}
          />
        </div>
      ),
    },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: isAdmin ? '108px' : '76px',
      render: (r) => (
        <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          <Button variant="ghost" size="sm" title="Preview / Print / Download PDF" onClick={() => setSoftCopy({ id: r.id, docNo: r.po_no })}>
            <Printer size={13} />
          </Button>
          <PermanentDeleteButton type="po" id={r.id} docNo={r.po_no} invalidate={[['purchase-orders']]} size="sm" />
          <Button variant="ghost" size="sm" title="Open PO" onClick={() => navigate(`/purchase-orders/${r.id}`)}>
            <ExternalLink size={13} />
          </Button>
        </div>
      ),
    },
  ];

  const titles: Record<string, { title: string; subtitle: string; crumb: string }> = {
    all: { title: 'All Purchase Orders', subtitle: 'Orders raised on suppliers, direct or from approved indents', crumb: 'All PO' },
    unreceived: { title: 'Pending to be Received', subtitle: 'Open purchase orders with zero GRN quantity received yet', crumb: 'Pending to be Received' },
    partial: { title: 'Partially Received', subtitle: 'Open purchase orders with partial GRN receipt and balance pending', crumb: 'Partially Received' },
    pending: { title: 'Open POs Pending Receipt', subtitle: 'Open commitments with quantity still to be received', crumb: 'Pending Receipt' },
    complete: { title: 'Fully Received', subtitle: 'Purchase orders whose full required quantity has been received or closed', crumb: 'Fully Received' },
  };
  const page = titles[view]!;

  return (
    <>
      <PageHeader
        title={page.title}
        subtitle={page.subtitle}
        breadcrumbs={[{ label: 'Purchase Order', to: '/purchase-orders' }, { label: page.crumb }]}
        actions={
          <>
            <Button variant="secondary" size="sm" icon={<Printer size={13} />} onClick={() => window.print()}>Print</Button>
            {can('po.export') && (
              <>
                <Button variant="secondary" size="sm" icon={<Download size={13} />}
                        onClick={() => void download(`/io/export/purchase-orders?format=xlsx${query.replace('?', '&')}`, view === 'pending' ? 'pending-purchase-orders.xlsx' : 'purchase-orders.xlsx')}>
                  Export
                </Button>
                <Button variant="secondary" size="sm" icon={<Download size={13} />}
                        onClick={() => void download(`/io/export/po-lines?format=xlsx${query.replace('?', '&')}${view === 'partial' || view === 'pending' || filters.grnPending === 'true' ? '&pendingOnly=true' : ''}`, view === 'pending' ? 'pending-po-items.xlsx' : 'purchase-order-items.xlsx')}>
                  {view === 'partial' || view === 'pending' || filters.grnPending === 'true' ? 'Export Pending Items' : 'Export Items'}
                </Button>
              </>
            )}
            {can('po.create') && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => navigate('/purchase-orders/new')}>
                Create Purchase Order
              </Button>
            )}
          </>
        }
      />

      {totals && (
        <StatGrid min={180} style={{ marginBottom: totals.lineScoped ? 'var(--sp-2)' : 'var(--sp-4)' }}>
          <StatTile label="Purchase Orders" value={count(totals.poCount ?? list.data?.meta.total ?? 0)} />
          <StatTile label="Line Items" value={count(totals.lineCount ?? 0)} />
          <StatTile label="Ordered Qty" value={qty(totals.totalPoQty ?? 0)} uomRows={totals.byUom} uomMeasure="poQty" uomScope={uomScope} />
          <StatTile label="Received Qty" value={qty(totals.totalReceivedQty ?? 0)} uomRows={totals.byUom} uomMeasure="receivedQty" uomScope={uomScope} tone="success" />
          <StatTile label="Pending Qty" value={qty(totals.totalPendingQty ?? 0)} uomRows={totals.byUom} uomMeasure="pendingQty" uomScope={uomScope} tone={Number(totals.totalPendingQty) > 0 ? 'warning' : 'default'} />
          <StatTile label="Total PO Value" value={money(totals.value)} sub="Excludes cancelled" />
          <StatTile label="Received Value" value={money(totals.received)} tone="success" />
          <StatTile label="Pending Value" value={money(totals.pending)} tone={Number(totals.pending) > 0 ? 'warning' : 'default'} sub="Committed pending receipt" />
          {Number(totals.cancelledValue) > 0 && (
            <StatTile label="Cancelled Value" value={money(totals.cancelledValue)} tone="danger" sub="Excluded from totals" />
          )}
        </StatGrid>
      )}
      {totals?.lineScoped && <LineScopeNote document="order" />}

      {exceptionCount > 0 && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <CardBody style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
            <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
              <AlertTriangle size={16} style={{ color: 'var(--warning-600)' }} />
              <span className="grow" style={{ fontSize: 'var(--text-sm)' }}>
                <strong>{count(exceptionCount)}</strong> purchase-order line(s) draw on indent lines without HOD approval
                (orders from the business sheet are kept as they are and flagged).
              </span>
              <Button variant="secondary" size="sm" onClick={() => navigate('/purchase-orders/indent-exceptions')}>View exceptions</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {(view === 'pending' || view === 'unreceived') && (
        <ReceiptEvidenceTiles
          summary={evidence.data}
          loading={evidence.isLoading}
          error={evidence.error}
          value={receiptEvidence}
          onChange={(v) => setFilters({ receiptEvidence: v ?? undefined })}
        />
      )}

      {view === 'unreceived' && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <CardBody style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
            <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
              <AlertTriangle size={16} style={{ color: 'var(--warning-600)', flexShrink: 0 }} />
              <span className="grow" style={{ fontSize: 'var(--text-sm)' }}>
                Showing open POs with zero GRN received yet. Partially received orders that still have unreceived or QC-rejected pending items
                are in <strong>Partially Received</strong> and <strong>Material Pending to Receive</strong>.
              </span>
              {can('po.export') && (
                <Button variant="secondary" size="sm" icon={<Download size={13} />}
                        onClick={() => void download(`/io/export/po-lines?format=xlsx${qs({ ...listFilters, view: 'pending', pendingOnly: 'true' }).replace('?', '&')}`, 'all-pending-po-items.xlsx')}>
                  Export All Pending Items (Excel)
                </Button>
              )}
              {can('grn.create') && (
                <Button variant="secondary" size="sm" onClick={() => navigate('/grn/pending')}>
                  View All Pending Items
                </Button>
              )}
            </div>
          </CardBody>
        </Card>
      )}
      <PoSubTabs
        active={view === 'pending' || !VIEW_TABS.has(view) ? 'unreceived' : (view as 'all' | 'unreceived' | 'partial' | 'complete')}
        counts={{ ...categoryCounts, all: totalAll }}
      />

      <FilterBar
        filters={filters} setFilters={setFilters} clearFilters={clearFilters} activeCount={activeCount}
        show={['dateRange', 'docNo', 'financialYear', 'user', 'requester', 'hod', 'department', 'costCentre', 'supplier', 'poType', 'mainGroup', 'itemType', 'item', 'uom']}
        labels={{ docNo: 'PO no' }}
        financialYearOptions={financialYears.options}
        toggles={view === 'all' ? [{ param: 'grnPending', label: 'GRN pending', title: 'Issued orders with quantity still to be received' }] : undefined}
        extra={
          <>
            <Segmented
              ariaLabel="Made from" size="sm" options={SOURCE_OPTIONS}
              value={listFilters.sourceMode ?? ''}
              onChange={(v) => setFilters({ sourceMode: v || undefined })}
            />
            {view === 'unreceived' || view === 'partial' || view === 'pending' ? (
              <Button
                variant={filters.overdue === 'true' ? 'danger' : 'secondary'}
                size="sm" icon={<AlertTriangle size={13} />}
                onClick={() => setFilters({ overdue: filters.overdue === 'true' ? undefined : 'true' })}
              >
                Overdue only
              </Button>
            ) : null}
          </>
        }
      />

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="purchase-orders"
        search={filters.search as string}
        onSearchChange={(v) => setFilters({ search: v || undefined })}
        searchPlaceholder="Search PO number, supplier, item…"
        sortBy={filters.sortBy as string}
        sortDir={filters.sortDir as 'asc' | 'desc'}
        onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
        meta={list.data?.meta}
        onPageChange={(p) => setFilters({ page: p }, { resetPage: false })}
        onPageSizeChange={(pageSize) => setFilters({ pageSize })}
        onRowClick={(r) => navigate(`/purchase-orders/${r.id}`)}
        renderSubRow={(r) => <PoSubRow poId={r.id} />}
        selectable={can('po.export')}
        selectionResetKey={`${view}|${filterIdentity(filters)}`}
        exportFormats={['xlsx', 'pdf', 'csv']}
        onExport={can('po.export') ? (format, ids) => void download(listExportPath('purchase-orders', format, query, ids), `purchase-orders.${format}`) : undefined}
        onPrint={() => window.print()}
        emptyTitle={receiptEvidence ? 'No purchase orders in this group'
          : view === 'unreceived' ? 'No POs pending initial receipt'
          : view === 'partial' ? 'No partially received POs'
          : view === 'pending' ? 'Nothing pending' : view === 'complete' ? 'No fully received POs yet' : 'No purchase orders found'}
        emptyMessage={
          receiptEvidence
            ? 'No purchase order matches this receipt evidence under the current filters.'
            : view === 'unreceived' || view === 'pending'
            ? 'Every issued purchase order has at least a partial or full GRN receipt.'
            : view === 'partial'
            ? 'No open purchase orders currently have partial GRN receipts.'
            : activeCount > 0
              ? 'No purchase orders match the current filters.'
              : 'Raise a direct purchase order, or convert an approved indent.'
        }
        emptyAction={can('po.create') && view === 'all' ? <Button variant="primary" icon={<Plus size={14} />} onClick={() => navigate('/purchase-orders/new')}>Create Purchase Order</Button> : undefined}
        footer={
          totals && (list.data?.data.length ?? 0) > 0 ? (
            <tr>
              <td colSpan={7}>Page totals</td>
              <td className="right num">{qty((list.data?.data ?? []).reduce((s, r) => s + Number(r.total_po_qty), 0))}</td>
              <td className="right num">{qty((list.data?.data ?? []).reduce((s, r) => s + Number(r.total_pending_qty), 0))}</td>
              <td />
              <td className="right num">{money((list.data?.data ?? []).reduce((s, r) => s + Number(r.total_amount), 0))}</td>
              <td className="right num">{money((list.data?.data ?? []).reduce((s, r) => s + Number(r.pending_amount), 0))}</td>
              <td />
            </tr>
          ) : undefined
        }
      />

      {view === 'all' && (
        <Card style={{ marginTop: 'var(--sp-4)' }}>
          <CardBody style={{ padding: 'var(--sp-4)' }}>
            <div className="row" style={{ gap: 10, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              <GitMerge size={15} style={{ color: 'var(--brand-500)', flexShrink: 0 }} />
              <span>
                A <strong>×N</strong> badge means the order consolidates several approved indents onto
                one document. Open the PO to see exactly which indent line each quantity came from.
              </span>
            </div>
          </CardBody>
        </Card>
      )}

      <DocumentQuickViewModal type="po" id={quickViewId} onClose={() => setQuickViewId(null)} />
      <DocumentSoftCopyModal kind="po" id={softCopy?.id ?? null} docNo={softCopy?.docNo ?? ''} open={softCopy !== null} onClose={() => setSoftCopy(null)} />
    </>
  );
}
