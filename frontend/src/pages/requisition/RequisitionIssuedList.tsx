/**
 * Requisition -> Issue subtab (Purchase & Store -> Requisition -> Issue).
 *
 * Strictly shows ONLY actual physical material issue transactions
 * (posted issue slips with issue_qty > 0). Never shows requested-only,
 * pending-approval, approved-but-unissued, or cancelled requisitions.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Download, ExternalLink, PackageCheck, FileSpreadsheet, Printer } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useDownload } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import { Button, Card, CardBody, Input, Select, StatusBadge } from '../../components/ui';
import { StatTile, StatGrid } from '../../components/KpiCard';
import { useLookupOptions } from '../../lib/masters';
import { qty, formatDate, count, text, toShortUom } from '../../lib/format';
import { DocumentSoftCopyModal } from '../../components/DocumentSoftCopyModal';

interface IssuedItemRow {
  issue_line_id: number;
  issue_id: number;
  requisition_id: number;
  requisition_line_id: number;
  issue_slip_no: string;
  requisition_no: string;
  issue_date: string;
  issue_time: string;
  department_name: string;
  requested_by: string;
  requested_by_code: string;
  item_id: number;
  item_code: string;
  item_name: string;
  uom_code: string | null;
  requisition_qty: string;
  approved_qty: string;
  actual_issued_qty: string;
  pending_issue_qty: string;
  live_stock_qty: string;
  issued_by: string;
  status: 'Issued' | 'Partially Issued' | 'Completed';
}

interface IssuedSummary {
  txn_count: string;
  slip_count: string;
  req_count: string;
  total_issued_qty: string;
  total_pending_qty: string;
  completed_cnt: string;
  partial_cnt: string;
}

const SUBTABS = [
  { to: '/requisitions', label: 'All Requisitions' },
  { to: '/requisitions/mine', label: 'My Requisitions' },
  { to: '/requisitions/hod-queue', label: 'Waiting Approval' },
  { to: '/requisitions/store-queue', label: 'Material to Issue' },
  { to: '/requisitions/issued', label: 'Issue', active: true },
];

export default function RequisitionIssuedList() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const download = useDownload();
  const { options: departments } = useLookupOptions('DEPARTMENT');

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [softCopy, setSoftCopy] = useState<{ id: number; docNo: string } | null>(null);

  const query = qs({
    page,
    pageSize,
    search: search || undefined,
    status: statusFilter || undefined,
    departmentId: departmentId || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
  });

  const exportQuery = qs({
    search: search || undefined,
    status: statusFilter || undefined,
    departmentId: departmentId || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
  });

  const list = useQuery({
    queryKey: ['requisitions', 'issued-items', query],
    queryFn: () =>
      api.getWithMeta<IssuedItemRow[], PageMeta & { summary?: IssuedSummary }>(`/requisitions/issued-items${query}`),
  });

  const summary = list.data?.meta.summary;

  const columns: Column<IssuedItemRow>[] = [
    {
      key: 'srNo',
      header: 'Sr. No.',
      width: '65px',
      render: (_r, idx) => <span className="num cell-muted">{((page - 1) * pageSize) + idx + 1}</span>,
    },
    {
      key: 'issueSlipNo',
      header: 'Issue Slip No.',
      sortKey: 'issueSlipNo',
      render: (r) => <span className="cell-code">{r.issue_slip_no}</span>,
    },
    {
      key: 'requisitionNo',
      header: 'Requisition No.',
      sortKey: 'requisitionNo',
      render: (r) => <span className="cell-code">{r.requisition_no}</span>,
    },
    {
      key: 'issueDate',
      header: 'Issue Date',
      sortKey: 'issueDate',
      render: (r) => formatDate(r.issue_date),
    },
    {
      key: 'dept',
      header: 'Department',
      render: (r) => text(r.department_name),
    },
    {
      key: 'requestedBy',
      header: 'Requested By',
      render: (r) => (
        <div>
          <div>{text(r.requested_by)}</div>
          {r.requested_by_code && <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{r.requested_by_code}</div>}
        </div>
      ),
    },
    {
      key: 'itemCode',
      header: 'Item Code',
      sortKey: 'itemCode',
      render: (r) => <span className="cell-code">{r.item_code}</span>,
    },
    {
      key: 'itemName',
      header: 'Item Name',
      render: (r) => <div className="cell-strong" style={{ maxWidth: 240 }}>{text(r.item_name)}</div>,
    },
    {
      key: 'uom',
      header: 'UOM',
      render: (r) => toShortUom(r.uom_code),
    },
    {
      key: 'reqQty',
      header: 'Requisition Qty',
      align: 'right',
      render: (r) => <span className="num">{qty(r.requisition_qty)}</span>,
    },
    {
      key: 'appQty',
      header: 'Approved Qty',
      align: 'right',
      render: (r) => <span className="num">{qty(r.approved_qty)}</span>,
    },
    {
      key: 'issuedQty',
      header: 'Actual Issued Qty',
      align: 'right',
      sortKey: 'actualIssuedQty',
      render: (r) => <span className="num cell-strong" style={{ color: 'var(--success-700)' }}>{qty(r.actual_issued_qty)}</span>,
    },
    {
      key: 'pendingQty',
      header: 'Pending Issue Qty',
      align: 'right',
      render: (r) => (
        <span className="num" style={{ color: Number(r.pending_issue_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)', fontWeight: 600 }}>
          {qty(r.pending_issue_qty)}
        </span>
      ),
    },
    {
      key: 'liveStock',
      header: 'Live Stock',
      align: 'right',
      render: (r) => <span className="num cell-muted">{qty(r.live_stock_qty)}</span>,
    },
    {
      key: 'issuedBy',
      header: 'Issued By',
      render: (r) => text(r.issued_by),
    },
    {
      key: 'status',
      header: 'Status',
      align: 'center',
      render: (r) => (
        <StatusBadge
          status={r.status === 'Completed' ? 'FULLY_ISSUED' : r.status === 'Partially Issued' ? 'PARTIALLY_ISSUED' : 'POSTED'}
          label={r.status}
        />
      ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      locked: true,
      width: '84px',
      render: (r) => (
        <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          <Button
            variant="ghost"
            size="sm"
            title="Issue Slip PDF / Print"
            onClick={() => setSoftCopy({ id: r.issue_id, docNo: r.issue_slip_no })}
          >
            <Printer size={13} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            title="Open Requisition"
            onClick={() => navigate(`/requisitions/${r.requisition_id}`)}
          >
            <ExternalLink size={13} />
          </Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Requisition — Issued Material Register"
        subtitle="Item-wise actual store issue transactions linked to approved requisitions"
        breadcrumbs={[{ label: 'Requisition', to: '/requisitions' }, { label: 'Issue' }]}
        actions={
          <>
            {can('requisition.export') && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<FileSpreadsheet size={13} />}
                  onClick={() => {
                    const sep = exportQuery ? '&' : '?';
                    void download(`/requisitions/issued-items/export${exportQuery}${sep}format=xlsx`, 'requisition-issued-items.xlsx');
                  }}
                >
                  Export Excel
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Download size={13} />}
                  onClick={() => {
                    const sep = exportQuery ? '&' : '?';
                    void download(`/requisitions/issued-items/export${exportQuery}${sep}format=csv`, 'requisition-issued-items.csv');
                  }}
                >
                  Export CSV
                </Button>
              </>
            )}
          </>
        }
      />

      <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
        {SUBTABS.map((t) => (
          <Button
            key={t.to}
            size="sm"
            variant={t.active ? 'primary' : 'secondary'}
            icon={t.active ? <PackageCheck size={13} /> : undefined}
            onClick={() => navigate(t.to)}
          >
            {t.label}
          </Button>
        ))}
      </div>

      {summary && (
        <StatGrid min={165} style={{ marginBottom: 'var(--sp-4)' }}>
          <StatTile label="Issue Line Txns" value={count(Number(summary.txn_count ?? 0))} />
          <StatTile label="Issue Slips" value={count(Number(summary.slip_count ?? 0))} />
          <StatTile label="Requisitions Issued" value={count(Number(summary.req_count ?? 0))} />
          <StatTile label="Actual Issued Qty" value={qty(summary.total_issued_qty ?? 0)} tone="success" />
          <StatTile label="Pending Issue Qty" value={qty(summary.total_pending_qty ?? 0)} tone={Number(summary.total_pending_qty ?? 0) > 0 ? 'warning' : 'default'} />
          <StatTile label="Completed" value={count(Number(summary.completed_cnt ?? 0))} tone="success" />
          <StatTile label="Partially Issued" value={count(Number(summary.partial_cnt ?? 0))} tone="warning" />
        </StatGrid>
      )}

      <Card style={{ marginBottom: 'var(--sp-3)' }}>
        <CardBody style={{ padding: 'var(--sp-3)' }}>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <Input
              className="input-sm"
              style={{ maxWidth: 280 }}
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              placeholder="Search item, issue slip, req no, dept…"
            />
            <Select
              className="input-sm"
              style={{ width: 170 }}
              value={departmentId}
              onChange={(e) => { setDepartmentId(e.target.value); setPage(1); }}
              options={departments}
              placeholder="All departments"
            />
            <Select
              className="input-sm"
              style={{ width: 170 }}
              value={statusFilter}
              onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
              options={[
                { value: 'Issued', label: 'Issued' },
                { value: 'Partially Issued', label: 'Partially Issued' },
                { value: 'Completed', label: 'Completed' },
              ]}
              placeholder="All issue statuses"
            />
            <Input
              className="input-sm"
              type="date"
              style={{ width: 145 }}
              value={dateFrom}
              onChange={(e) => { setDateFrom(e.target.value); setPage(1); }}
              title="Issue date from"
            />
            <Input
              className="input-sm"
              type="date"
              style={{ width: 145 }}
              value={dateTo}
              onChange={(e) => { setDateTo(e.target.value); setPage(1); }}
              title="Issue date to"
            />
            {(search || statusFilter || departmentId || dateFrom || dateTo) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearch(''); setStatusFilter(''); setDepartmentId(''); setDateFrom(''); setDateTo(''); setPage(1);
                }}
              >
                Reset filters
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.issue_line_id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="requisition-issued-items"
        meta={list.data?.meta}
        onPageChange={(p) => setPage(p)}
        onPageSizeChange={(ps) => { setPageSize(ps); setPage(1); }}
        onRowClick={(r) => navigate(`/requisitions/${r.requisition_id}`)}
        selectable={can('requisition.export')}
        exportFormats={['xlsx', 'csv']}
        onExport={can('requisition.export') ? (fmt, ids) => {
          const params = qs({
            format: fmt,
            search: search || undefined,
            status: statusFilter || undefined,
            departmentId: departmentId || undefined,
            dateFrom: dateFrom || undefined,
            dateTo: dateTo || undefined,
            ids: ids && ids.length > 0 ? ids.join(',') : undefined,
          });
          void download(`/requisitions/issued-items/export${params}`, `requisition-issued-items.${fmt}`);
        } : undefined}
        emptyTitle="No issued material transactions"
        emptyMessage="Only actually issued requisition items appear here. Pending or un-issued requests remain in Material to Issue."
      />

      <DocumentSoftCopyModal
        kind="issue-slip"
        id={softCopy?.id ?? null}
        docNo={softCopy?.docNo ?? ''}
        open={softCopy !== null}
        onClose={() => setSoftCopy(null)}
      />
    </>
  );
}
