/**
 * Purchase Indent — Data (SRS §10).
 *
 * Status tabs with live counts, universal filters, and one-click approve/reject
 * for users holding the approval permission.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Download, CheckCircle2, XCircle, RotateCcw, Printer, ExternalLink, ListChecks } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useDownload, listExportPath } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { PermanentDeleteButton } from '../../components/PermanentDeleteButton';
import { canPermanentlyDelete } from '../../lib/permanentDelete';
import { useFilters, filterIdentity } from '../../lib/useFilters';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { Button, Tabs, Badge, StatusBadge, ConfirmDialog, Select } from '../../components/ui';
import { DocumentQuickViewModal } from '../../components/DocumentQuickViewModal';
import { DocumentSoftCopyModal } from '../../components/DocumentSoftCopyModal';
import { IndentSubRow } from '../../components/DocumentSubRows';
import { StatTile, StatGrid, LineScopeNote } from '../../components/KpiCard';
import { qty, formatDate, count, text, money } from '../../lib/format';
import { formatUomTotals, formatUomTooltip, type UomTotalRow } from '../../lib/uomFormat';
import { useLookups } from '../../lib/masters';
import { useFinancialYears, fyLabel } from '../../lib/financialYear';

interface IndentRow {
  id: number;
  indent_no: string;
  /** p8: the indent's financial year ('2026-27'): numbers restart every 1 April. */
  financial_year?: string | null;
  indent_date: string;
  status: string;
  indent_type_name: string | null;
  department_name: string | null;
  cost_centre_name: string | null;
  suggested_supplier_name: string | null;
  requested_by_name: string | null;
  /** p3-flow: Requested By (requester_name), else who raised it. */
  requester_display?: string | null;
  approved_by_name: string | null;
  rejection_reason: string | null;
  line_count: number;
  total_indent_qty: string;
  total_ordered_qty: string;
  total_pending_qty: string;
  total_estimated_value: string;
  eligible_line_count: number;
  age_days: number;
  remarks: string;
  live_stock_qty?: string | null;
  pending_grn_qty?: string | null;
  stock_uom_code?: string | null;
  uom_totals?: UomTotalRow[];
  indent_source?: 'MANUAL' | 'AUTO_REORDER' | string | null;
  auto_trigger_event?: string | null;
}

/** The indent's HOD line-approval roll-up (backend v_indent_header_balance.approval_state). */
const APPROVAL_OPTIONS = [
  { value: 'PENDING_HOD', label: 'Pending HOD approval' },
  { value: 'PARTIALLY_PENDING', label: 'Partly approved' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'DRAFT', label: 'Draft' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

const STATUS_TABS = [
  { key: '', label: 'All' },
  { key: 'DRAFT', label: 'Draft' },
  { key: 'PENDING_APPROVAL', label: 'Pending Approval' },
  { key: 'APPROVED', label: 'Approved' },
  { key: 'REJECTED', label: 'Rejected' },
  { key: 'CLOSED', label: 'Closed' },
  { key: 'CANCELLED', label: 'Cancelled' },
];

export default function IndentList() {
  const navigate = useNavigate();
  const { can } = useAuth();
  // p7-del: Admin / Super Admin see the permanent delete (lib/permanentDelete.ts).
  const isAdmin = canPermanentlyDelete(can);
  const toast = useToast();
  const download = useDownload();
  const qc = useQueryClient();
  const { filters, setFilters, clearFilters, activeCount } = useFilters();
  const { data: lookups } = useLookups();
  const uomScope = { filters, lookups };
  const financialYears = useFinancialYears('indent');

  const [action, setAction] = useState<{ row: IndentRow; kind: 'approve' | 'reject' | 'unapprove' } | null>(null);
  const [reason, setReason] = useState('');
  const [quickViewId, setQuickViewId] = useState<number | null>(null);
  const [softCopy, setSoftCopy] = useState<{ id: number; docNo: string } | null>(null);

  const activeStatus = (filters.status as string[] | undefined)?.[0] ?? '';

  const query = qs({
    page: filters.page, pageSize: filters.pageSize, search: filters.search,
    sortBy: filters.sortBy, sortDir: filters.sortDir,
    status: filters.status, dateFrom: filters.dateFrom, dateTo: filters.dateTo,
    indentTypeId: filters.indentTypeId, departmentId: filters.departmentId,
    costCentreId: filters.costCentreId, supplierId: filters.supplierId,
    itemId: filters.itemId, uomId: filters.uomId, userId: filters.userId, requesterUserId: filters.requesterUserId, hodId: filters.hodId,
    // KPI card scopes: Total Indents (every one but cancelled), Approved Qty Awaiting PO.
    excludeCancelled: filters.excludeCancelled, eligibleOnly: filters.eligibleOnly,
    // Owner, 2-Dec (common filters): indent number, HOD approval status.
    docNo: filters.docNo, approvalStatus: filters.approvalStatus,
    // p8: financial year(s).
    fy: filters.fy,
    indentSource: filters.indentSource,
  });

  const list = useQuery({
    queryKey: ['indents', query],
    queryFn: () => api.getWithMeta<IndentRow[], PageMeta & {
      statusCounts: Record<string, number>;
      totals?: {
        indentCount: number;
        lineCount: number;
        totalIndentQty: number;
        totalOrderedQty: number;
        totalPendingQty: number;
        totalEstimatedValue: number;
        byUom?: UomTotalRow[];
        /** The item filter narrowed the tiles to that item's lines. */
        lineScoped?: boolean;
      };
    }>(`/indents${query}`),
  });

  const decide = useMutation({
    mutationFn: ({ row, kind }: { row: IndentRow; kind: 'approve' | 'reject' | 'unapprove' }) =>
      api.post<{ message: string }>(`/indents/${row.id}/${kind}`, { reason: reason || undefined }),
    onSuccess: (res) => {
      toast.success('Indent updated', res.message);
      setAction(null); setReason('');
      void qc.invalidateQueries({ queryKey: ['indents'] });
    },
    onError: (err) => toast.fromError(err),
  });

  const counts = list.data?.meta.statusCounts ?? {};
  const totalAll = Object.values(counts).reduce((a, b) => a + b, 0);
  const totals = list.data?.meta.totals;

  const columns: Column<IndentRow>[] = [
    {
      key: 'no', header: 'Indent No', sortKey: 'indentNo', width: '160px',
      render: (r) => (
        <div>
          <span
            className="cell-code cell-link"
            onClick={(e) => { e.stopPropagation(); setQuickViewId(r.id); }}
          >
            {r.indent_no}
          </span>
          <div style={{ marginTop: 2 }}>
            {r.indent_source === 'AUTO_REORDER'
              ? <Badge tone="info" plain title={r.auto_trigger_event ? `Trigger: ${r.auto_trigger_event}` : 'Automatically generated on Reorder Level'}>AUTO REORDER INDENT</Badge>
              : <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>MANUAL INDENT</span>}
          </div>
        </div>
      ),
    },
    {
      key: 'fy', header: 'FY', sortKey: 'financialYear', width: '88px',
      render: (r) => <span className="cell-muted">{text(fyLabel(r.financial_year))}</span>,
    },
    {
      key: 'date', header: 'Date', sortKey: 'indentDate', width: '110px',
      render: (r) => (
        <div>
          <div>{formatDate(r.indent_date)}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{r.age_days}d ago</div>
        </div>
      ),
    },
    { key: 'type', header: 'Indent Type', render: (r) => text(r.indent_type_name) },
    { key: 'dept', header: 'Department', render: (r) => text(r.department_name) },
    { key: 'cc', header: 'Cost Centre', optional: true, render: (r) => text(r.cost_centre_name) },
    { key: 'requester', header: 'Requested By', render: (r) => text(r.requester_display ?? r.requested_by_name) },
    { key: 'lines', header: 'Lines', align: 'right', render: (r) => <span className="num">{count(r.line_count)}</span> },
    { key: 'qty', header: 'Indent Qty', align: 'right', render: (r) => <span className="num" title={formatUomTooltip(r.uom_totals, 'indentQty')}>{r.uom_totals?.length ? formatUomTotals(r.uom_totals, 'indentQty') : qty(r.total_indent_qty)}</span> },
    {
      key: 'ordered', header: 'Ordered Qty', align: 'right', optional: true,
      render: (r) => <span className="num">{qty(r.total_ordered_qty)}</span>,
    },
    {
      key: 'pending', header: 'Pending Qty', align: 'right',
      render: (r) => (
        <span className="num" title={formatUomTooltip(r.uom_totals, 'pendingQty')} style={{ color: Number(r.total_pending_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)', fontWeight: 600 }}>
          {r.uom_totals?.length && Number(r.total_pending_qty) > 0 ? formatUomTotals(r.uom_totals, 'pendingQty') : qty(r.total_pending_qty)}
        </span>
      ),
    },
    {
      key: 'liveStock', header: 'Live Stock', align: 'right',
      render: (r) => r.live_stock_qty != null
        ? <span className="num cell-muted">{qty(r.live_stock_qty)}{r.stock_uom_code ? ` ${r.stock_uom_code}` : ''}</span>
        : <span className="cell-faint" title="Multiple units on this indent — expand row for line-wise Live Stock">By line</span>,
    },
    {
      key: 'pendingGrn', header: 'Pending GRN', align: 'right',
      render: (r) => r.pending_grn_qty != null
        ? <span className="num" style={{ color: Number(r.pending_grn_qty) > 0 ? 'var(--info-700, var(--ink-700))' : 'var(--text-faint)', fontWeight: Number(r.pending_grn_qty) > 0 ? 600 : 400 }}>{qty(r.pending_grn_qty)}{r.stock_uom_code ? ` ${r.stock_uom_code}` : ''}</span>
        : <span className="cell-faint" title="Multiple units on this indent — expand row for line-wise Pending GRN">By line</span>,
    },
    {
      key: 'status', header: 'Status', sortKey: 'status', align: 'center',
      render: (r) => (
        <div title={r.status === 'REJECTED' && r.rejection_reason ? `Reason: ${r.rejection_reason}` : undefined}>
          <StatusBadge status={r.status} />
        </div>
      ),
    },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: isAdmin ? '128px' : '96px',
      render: (r) => (
        <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          {r.status === 'PENDING_APPROVAL' && can('indent.approve') && (
            <Button variant="ghost" size="sm" title="Approve"
                    onClick={() => { setAction({ row: r, kind: 'approve' }); setReason(''); }}>
              <CheckCircle2 size={14} style={{ color: 'var(--success-600)' }} />
            </Button>
          )}
          {r.status === 'PENDING_APPROVAL' && can('indent.reject') && (
            <Button variant="ghost" size="sm" title="Reject"
                    onClick={() => { setAction({ row: r, kind: 'reject' }); setReason(''); }}>
              <XCircle size={14} style={{ color: 'var(--danger-600)' }} />
            </Button>
          )}
          {r.status === 'APPROVED' && can('indent.approve') && (
            <Button
              variant="ghost" size="sm"
              title={Number(r.total_ordered_qty) > 0
                ? 'On a purchase order: unapprove that PO first (on the purchase order), then this indent'
                : 'Unapprove'}
              onClick={() => { setAction({ row: r, kind: 'unapprove' }); setReason(''); }}
            >
              <RotateCcw size={14} style={{ color: 'var(--danger-600)' }} />
            </Button>
          )}
          <Button variant="ghost" size="sm" title="Preview / Print / Download PDF" onClick={() => setSoftCopy({ id: r.id, docNo: r.indent_no })}>
            <Printer size={13} />
          </Button>
          <PermanentDeleteButton type="indent" id={r.id} docNo={r.indent_no} invalidate={[['indents']]} size="sm" />
          <Button variant="ghost" size="sm" title="Open Indent" onClick={() => navigate(`/indents/${r.id}`)}>
            <ExternalLink size={13} />
          </Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Purchase Indent"
        subtitle="Requisitions from departments, and their approval status"
        breadcrumbs={[{ label: 'Purchase Indent', to: '/indents' }, { label: 'Data' }]}
        actions={
          <>
            {/* p3-flow: the line-level view (HOD approval, Pending PO Qty) with its own filters and export. */}
            <Button variant="secondary" size="sm" icon={<ListChecks size={13} />} onClick={() => navigate('/indents/pending-lines')}>
              Lines pending for PO
            </Button>
            <Button variant="secondary" size="sm" icon={<Printer size={13} />} onClick={() => window.print()}>Print</Button>
            {can('indent.export') && (
              <Button variant="secondary" size="sm" icon={<Download size={13} />}
                      onClick={() => void download(`/io/export/indents?format=xlsx${query.replace('?', '&')}`, 'indents.xlsx')}>
                Export
              </Button>
            )}
            {can('indent.create') && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => navigate('/indents/new')}>
                Create Indent
              </Button>
            )}
          </>
        }
      />

      {totals && (
        <StatGrid min={185} style={{ marginBottom: totals.lineScoped ? 'var(--sp-2)' : 'var(--sp-4)' }}>
          <StatTile label="Total Indents" value={count(totals.indentCount)} sub={`${count(totals.lineCount)} line item(s)`} />
          <StatTile label="Total Indent Qty" value={qty(totals.totalIndentQty)} uomRows={totals.byUom} uomMeasure="indentQty" uomScope={uomScope} />
          <StatTile label="Ordered Qty" value={qty(totals.totalOrderedQty)} uomRows={totals.byUom} uomMeasure="orderedQty" uomScope={uomScope} tone="success" />
          <StatTile label="Pending Qty" value={qty(totals.totalPendingQty)} uomRows={totals.byUom} uomMeasure="pendingQty" uomScope={uomScope} tone={totals.totalPendingQty > 0 ? 'warning' : 'default'} />
          <StatTile label="Estimated Value" value={money(totals.totalEstimatedValue)} />
        </StatGrid>
      )}
      {totals?.lineScoped && <LineScopeNote document="indent" />}

      <div style={{ marginBottom: 'var(--sp-4)' }}>
        <Tabs
          tabs={STATUS_TABS.map((t) => ({
            key: t.key,
            label: t.label,
            count: t.key === '' ? totalAll : (counts[t.key] ?? 0),
          }))}
          active={activeStatus}
          onChange={(k) => setFilters({ status: k ? [k] : undefined })}
        />
      </div>

      <FilterBar
        filters={filters} setFilters={setFilters} clearFilters={clearFilters} activeCount={activeCount}
        show={['dateRange', 'docNo', 'financialYear', 'user', 'requester', 'hod', 'department', 'costCentre', 'supplier', 'indentType', 'item', 'uom', 'approvalStatus']}
        labels={{ docNo: 'Indent no' }}
        approvalStatusOptions={APPROVAL_OPTIONS}
        financialYearOptions={financialYears.options}
        toggles={[{ param: 'eligibleOnly', label: 'Pending for PO', title: 'Indents with approved quantity still waiting for a purchase order' }]}
        extra={
          <Select
            aria-label="Filter by Indent source"
            value={(filters.indentSource as string) ?? ''}
            onChange={(e) => setFilters({ indentSource: e.target.value || undefined })}
            style={{ width: 185, height: 32, fontSize: 'var(--text-xs)' }}
          >
            <option value="">Source: All Indents</option>
            <option value="MANUAL">MANUAL INDENT</option>
            <option value="AUTO_REORDER">AUTO REORDER INDENT</option>
          </Select>
        }
      />

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="indents"
        search={filters.search as string}
        onSearchChange={(v) => setFilters({ search: v || undefined })}
        searchPlaceholder="Search indent number, item, remarks…"
        sortBy={filters.sortBy as string}
        sortDir={filters.sortDir as 'asc' | 'desc'}
        onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
        meta={list.data?.meta}
        onPageChange={(page) => setFilters({ page }, { resetPage: false })}
        onPageSizeChange={(pageSize) => setFilters({ pageSize })}
        onRowClick={(r) => navigate(`/indents/${r.id}`)}
        renderSubRow={(r) => <IndentSubRow indentId={r.id} />}
        selectable={can('indent.export')}
        selectionResetKey={filterIdentity(filters)}
        exportFormats={['xlsx', 'pdf', 'csv']}
        onExport={can('indent.export') ? (format, ids) => void download(listExportPath('indents', format, query, ids), `indents.${format}`) : undefined}
        onPrint={() => window.print()}
        emptyTitle="No indents found"
        emptyMessage={activeCount > 0 ? 'No indents match the current filters.' : 'Raise your first purchase indent to start the procurement cycle.'}
        emptyAction={can('indent.create') ? <Button variant="primary" icon={<Plus size={14} />} onClick={() => navigate('/indents/new')}>Create Indent</Button> : undefined}
      />

      <ConfirmDialog
        open={action !== null}
        onClose={() => { setAction(null); setReason(''); }}
        onConfirm={() => action && decide.mutate(action)}
        title={
          action?.kind === 'approve' ? 'Approve this indent?'
            : action?.kind === 'unapprove' ? 'Unapprove this indent?' : 'Reject this indent?'
        }
        confirmLabel={action?.kind === 'approve' ? 'Approve' : action?.kind === 'unapprove' ? 'Unapprove' : 'Reject'}
        variant={action?.kind === 'approve' ? 'success' : action?.kind === 'unapprove' ? 'primary' : 'danger'}
        loading={decide.isPending}
        // The API enforces this too; the dialog simply makes it obvious up front.
        requireReason={action?.kind === 'reject' || action?.kind === 'unapprove'}
        reasonLabel={action?.kind === 'unapprove' ? 'Unapprove reason' : 'Rejection reason'}
        reasonValue={reason}
        onReasonChange={setReason}
        message={
          action?.kind === 'approve' ? (
            <>
              <strong>{action.row.indent_no}</strong> will be approved and its{' '}
              {count(action.row.line_count)} line(s) become available for purchase orders.
              <br /><br />
              You cannot approve an indent you raised yourself.
            </>
          ) : action?.kind === 'unapprove' ? (
            <>
              <strong>{action.row.indent_no}</strong> returns directly to <strong>Draft</strong>, not rejected.
              An HOD/Admin can then correct it, and it is approved again as normal. If it is on an issued
              purchase order, unapprove that order first.
            </>
          ) : (
            <>
              <strong>{action?.row.indent_no}</strong> will be rejected. The reason is recorded on the
              document and in the audit trail, and the requester can correct and resubmit it.
            </>
          )
        }
      />

      <DocumentQuickViewModal type="indent" id={quickViewId} onClose={() => setQuickViewId(null)} />
      <DocumentSoftCopyModal kind="indent" id={softCopy?.id ?? null} docNo={softCopy?.docNo ?? ''} open={softCopy !== null} onClose={() => setSoftCopy(null)} />
    </>
  );
}
