/**
 * Purchase orders on unapproved indent lines (owner rule 1, 2026-11-30).
 *
 * A purchase order the business sheet records is imported even when the indent line it
 * draws on has no valid HOD approval: the order exists in reality, so its data is kept.
 * It is listed here as an exception for the purchase team, with what the line's approval
 * actually is, until the HOD decides the line or the order is corrected. Nothing on this
 * screen changes a record.
 */
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useFilters } from '../../lib/useFilters';
import { PageHeader } from '../../layout/AppShell';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { Button, StatusBadge, Badge } from '../../components/ui';
import { HelpStrip } from '../../components/simple';
import { qty, formatDate, text } from '../../lib/format';

interface ExceptionRow {
  source_id: number;
  po_id: number;
  po_no: string;
  po_date: string;
  po_status: string;
  supplier_name: string | null;
  from_sheet: boolean;
  indent_id: number;
  indent_no: string;
  indent_line_id: number;
  line_no: number;
  item_code: string;
  item_description: string;
  consumed_qty: string;
  indent_qty: string;
  approved_qty: string;
  live_stock_qty?: string | number | null;
  uom_code?: string | null;
  approval_state: string;
  exception_code: 'INDENT_LINE_NOT_APPROVED' | 'EXCEEDS_APPROVED_QTY' | string;
}

const EXCEPTION_LABEL: Record<string, string> = {
  INDENT_LINE_NOT_APPROVED: 'Indent line not HOD-approved',
  EXCEEDS_APPROVED_QTY: 'More ordered than approved',
};

export default function PoIndentExceptions() {
  const navigate = useNavigate();
  const { filters, setFilters, clearFilters, activeCount } = useFilters({ pageSize: 50 });
  const query = qs({
    page: filters.page, pageSize: filters.pageSize, search: filters.search,
    sortBy: filters.sortBy, sortDir: filters.sortDir,
    dateFrom: filters.dateFrom, dateTo: filters.dateTo, supplierId: filters.supplierId,
    exceptionCode: filters.exceptionCode, fromSheet: filters.fromSheet,
  });

  const list = useQuery({
    queryKey: ['po-indent-exceptions', query],
    queryFn: () => api.getWithMeta<ExceptionRow[], PageMeta>(`/purchase-orders/exceptions/unapproved-indent${query}`),
    staleTime: 0,
  });

  const columns: Column<ExceptionRow>[] = [
    {
      key: 'po', header: 'PO No', sortKey: 'poNo', width: '150px',
      render: (r) => (
        <div>
          <span className="cell-code cell-link" onClick={(e) => { e.stopPropagation(); navigate(`/purchase-orders/${r.po_id}`); }}>{r.po_no}</span>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{formatDate(r.po_date)}</div>
        </div>
      ),
    },
    { key: 'status', header: 'PO Status', align: 'center', render: (r) => <StatusBadge status={r.po_status} /> },
    { key: 'supplier', header: 'Supplier', sortKey: 'supplierName', render: (r) => <span className="cell-wrap" style={{ maxWidth: 200 }}>{text(r.supplier_name)}</span> },
    {
      key: 'source', header: 'Source', align: 'center',
      render: (r) => (r.from_sheet ? <Badge tone="info" plain>Business sheet</Badge> : <Badge tone="neutral" plain>ERP</Badge>),
    },
    {
      key: 'indent', header: 'Indent / Line', sortKey: 'indentNo',
      render: (r) => (
        <span className="cell-code cell-link" onClick={(e) => { e.stopPropagation(); navigate(`/indents/${r.indent_id}`); }}>
          {r.indent_no} · L{r.line_no}
        </span>
      ),
    },
    {
      key: 'item', header: 'Item', sortKey: 'itemCode',
      render: (r) => (
        <div style={{ minWidth: 160, maxWidth: 300 }}>
          <div className="cell-code">{r.item_code}</div>
          <div className="cell-wrap" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.item_description}</div>
        </div>
      ),
    },
    { key: 'consumed', header: 'Qty on PO', sortKey: 'consumedQty', align: 'right', render: (r) => <span className="num">{qty(r.consumed_qty)}</span> },
    { key: 'iqty', header: 'Indent Qty', align: 'right', render: (r) => <span className="num">{qty(r.indent_qty)}</span> },
    { key: 'aqty', header: 'Approved Qty', align: 'right', render: (r) => <span className="num">{qty(r.approved_qty)}</span> },
    {
      key: 'liveStock', header: 'Live Stock', align: 'right',
      render: (r) => <span className="num cell-muted">{r.live_stock_qty != null ? `${qty(r.live_stock_qty)} ${text(r.uom_code)}`.trim() : '—'}</span>,
    },
    { key: 'approval', header: 'Line Approval', align: 'center', render: (r) => <StatusBadge status={r.approval_state} /> },
    {
      key: 'exception', header: 'Exception',
      render: (r) => <Badge tone="attention">{EXCEPTION_LABEL[r.exception_code] ?? r.exception_code}</Badge>,
    },
    {
      key: 'open', header: '', align: 'right', locked: true, width: '48px',
      render: (r) => (
        <Button variant="ghost" size="sm" title="Open purchase order" onClick={(e) => { e.stopPropagation(); navigate(`/purchase-orders/${r.po_id}`); }}>
          <ExternalLink size={13} />
        </Button>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="POs on unapproved indent lines"
        subtitle="Purchase orders (mostly from the business sheet) that draw on indent lines with no valid HOD approval"
        breadcrumbs={[{ label: 'Purchase Order', to: '/purchase-orders' }, { label: 'Indent approval exceptions' }]}
      />
      <div style={{ marginBottom: 'var(--sp-4)' }}>
        <HelpStrip tone="warning">
          These orders exist and are kept as they are. Each one draws on an indent line that an authorised HOD has not
          approved (or more than the HOD approved). Ask the department HOD to decide the line on
          the <strong>Indent lines pending for PO</strong> screen, or correct the order.
        </HelpStrip>
      </div>
      <FilterBar
        filters={filters}
        setFilters={setFilters}
        clearFilters={clearFilters}
        activeCount={activeCount}
        show={['dateRange', 'supplier']}
        search={{
          value: filters.search as string | undefined,
          onChange: (v) => setFilters({ search: v }),
          placeholder: 'Search PO, indent, item, supplier…',
          width: 250,
        }}
        sort={{
          options: [
            { value: 'poDate', label: 'PO Date' },
            { value: 'poNo', label: 'PO No' },
            { value: 'indentNo', label: 'Indent No' },
            { value: 'itemCode', label: 'Item Code' },
            { value: 'supplierName', label: 'Supplier' },
            { value: 'consumedQty', label: 'Qty on PO' },
          ],
          sortBy: filters.sortBy as string | undefined,
          sortDir: filters.sortDir as 'asc' | 'desc' | undefined,
          onChange: (sortBy, sortDir) => setFilters({ sortBy, sortDir }),
        }}
      >
        <select
          className="select select-sm"
          style={{ height: 'var(--control-h-sm)', width: 'auto' }}
          value={(filters.exceptionCode as string) ?? ''}
          onChange={(e) => setFilters({ exceptionCode: e.target.value || undefined })}
          aria-label="Filter by exception reason"
        >
          <option value="">All exception types</option>
          <option value="INDENT_LINE_NOT_APPROVED">Not HOD-approved</option>
          <option value="EXCEEDS_APPROVED_QTY">Exceeds approved qty</option>
        </select>
        <select
          className="select select-sm"
          style={{ height: 'var(--control-h-sm)', width: 'auto' }}
          value={(filters.fromSheet as string) ?? ''}
          onChange={(e) => setFilters({ fromSheet: e.target.value || undefined })}
          aria-label="Filter by source"
        >
          <option value="">All sources</option>
          <option value="true">Business sheet</option>
          <option value="false">ERP only</option>
        </select>
      </FilterBar>
      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.source_id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="po-indent-exceptions"
        sortBy={filters.sortBy as string}
        sortDir={filters.sortDir as 'asc' | 'desc'}
        onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
        meta={list.data?.meta}
        onPageChange={(page) => setFilters({ page }, { resetPage: false })}
        onPageSizeChange={(pageSize) => setFilters({ pageSize })}
        onRowClick={(r) => navigate(`/purchase-orders/${r.po_id}`)}
        emptyTitle="No exceptions"
        emptyMessage={activeCount > 0 ? 'No exceptions match these filters.' : 'Every purchase order draws only on HOD-approved indent quantity.'}
      />
    </>
  );
}
