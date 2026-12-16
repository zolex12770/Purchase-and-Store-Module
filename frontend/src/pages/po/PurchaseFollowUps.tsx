/**
 * Purchase -> Follow-ups
 * Automated 4-day lead-time follow-up reminders, target delivery date revisions with history,
 * append-only supplier communication logs, Excel/CSV exports, and Follow Up Google Sheet sync.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CalendarClock, CheckCircle2, Download, ExternalLink, History, PhoneCall, RefreshCw,
} from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useFilters } from '../../lib/useFilters';
import { useDownload } from '../../lib/useDownload';
import { useLookups } from '../../lib/masters';
import { useFinancialYears } from '../../lib/financialYear';
import { PageHeader } from '../../layout/AppShell';
import { PoSubTabs } from '../../components/PoSubTabs';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile, StatGrid } from '../../components/KpiCard';
import { Badge, Button, Card, CardBody, Checkbox, Field, Input, Modal, Textarea } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { count, formatDate, qty, text } from '../../lib/format';
import type { UomTotalRow } from '../../lib/uomFormat';

interface FollowUpRow {
  po_followup_id: number | null;
  po_line_id: number;
  po_id: number;
  po_no: string;
  financial_year: string;
  po_date: string;
  po_status: string;
  line_no: number;
  supplier_id: number;
  supplier_name: string;
  item_code: string;
  item_name: string;
  item_description: string;
  uom_code: string | null;
  department_name: string | null;
  po_qty: string;
  received_qty: string;
  pending_qty: string;
  lead_time_days: number | null;
  lead_time_source: string | null;
  original_expected_date: string | null;
  current_target_date: string | null;
  reminder_date: string | null;
  days_remaining: number | null;
  followup_status: string;
  followup_status_label: string;
  is_partially_received: boolean;
  last_followup_date: string | null;
  next_followup_date: string | null;
  last_contacted: boolean | null;
  last_supplier_response: string | null;
  last_remarks: string | null;
  followup_owner_name: string | null;
  manual_sheet_remarks: string | null;
  manual_sheet_tentative_date: string | null;
  sheet_row_number: number | null;
  sheet_sync_status: string | null;
  sheet_last_synced_at: string | null;
  revision_count: number;
  log_count: number;
}

interface FollowUpSummary {
  today: string;
  totalCount: number;
  overdueCount: number;
  deliveryDueCount: number;
  followupTodayCount: number;
  dueForFollowupCount: number;
  partiallyReceivedCount: number;
  scheduledCount: number;
  noTargetDateCount: number;
  fullyReceivedCount: number;
  alertCount: number;
  byUom?: UomTotalRow[];
  lastSyncRun?: {
    id: number;
    mode: string;
    status: string;
    finished_at: string | null;
    reconciled_count: number;
    backfilled_count: number;
    updated_count: number;
    unmatched_count: number;
    error_message: string | null;
  } | null;
}

interface FollowUpDetailResponse {
  item: FollowUpRow;
  revisions: Array<{
    id: number;
    old_target_date: string | null;
    new_target_date: string;
    reason: string;
    source: string;
    changed_by_name: string | null;
    changed_at: string;
  }>;
  logs: Array<{
    id: number;
    followup_date: string;
    contacted: boolean;
    supplier_response: string | null;
    revised_commitment_date: string | null;
    remarks: string | null;
    next_followup_date: string | null;
    owner_name: string | null;
    created_at: string;
  }>;
}

const STATUS_TABS = [
  { key: 'ALL', label: 'All Follow-ups' },
  { key: 'ALERTS', label: 'Action / Alerts' },
  { key: 'DUE_FOR_FOLLOWUP', label: 'Due for Follow-up (4d)' },
  { key: 'FOLLOWUP_TODAY', label: 'Follow-up Today' },
  { key: 'DELIVERY_DUE', label: 'Delivery Due' },
  { key: 'OVERDUE', label: 'Overdue' },
  { key: 'PARTIALLY_RECEIVED', label: 'Partially Received' },
  { key: 'FULLY_RECEIVED', label: 'Fully Received / Closed' },
] as const;

function toneOf(status: string): 'danger' | 'warning' | 'success' | 'info' | 'neutral' {
  if (status === 'OVERDUE' || status === 'DELIVERY_DUE') return 'danger';
  if (status === 'FOLLOWUP_TODAY' || status === 'DUE_FOR_FOLLOWUP') return 'warning';
  if (status === 'FULLY_RECEIVED') return 'success';
  if (status === 'PARTIALLY_RECEIVED' || status === 'SCHEDULED') return 'info';
  return 'neutral';
}

function daysLabel(days: number | null, status: string): string {
  if (status === 'FULLY_RECEIVED') return 'Closed / Received';
  if (days === null) return '—';
  if (days < 0) return `${Math.abs(days)}d overdue`;
  if (days === 0) return 'Due today';
  return `${days}d remaining`;
}

export default function PurchaseFollowUps() {
  const navigate = useNavigate();
  const { user, can } = useAuth();
  const toast = useToast();
  const download = useDownload();
  const qc = useQueryClient();
  const { filters, setFilters, clearFilters, activeCount } = useFilters({ pageSize: 50 });
  const { data: lookups } = useLookups();
  const uomScope = { filters, lookups };
  const financialYears = useFinancialYears('po');

  const statusTab = (filters.followUpStatus as string | undefined) || 'ALL';
  const canEdit = can('po.edit') || can('po.create') || can('po.adjust');

  const queryParams = {
    page: filters.page,
    pageSize: filters.pageSize,
    search: filters.search,
    poNo: filters.docNo || filters.poNo,
    supplierId: filters.supplierId,
    departmentId: filters.departmentId,
    uomId: filters.uomId,
    fy: filters.fy,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    status: statusTab,
    pendingOnly: filters.pendingOnly,
    sortBy: filters.sortBy,
    sortDir: filters.sortDir,
  };
  const queryStr = qs(queryParams);
  const exportQueryStr = qs({ ...queryParams, page: undefined, pageSize: undefined });

  const listQ = useQuery({
    queryKey: ['purchase-followups', 'list', queryStr],
    queryFn: () => api.getWithMeta<FollowUpRow[], PageMeta & { summary: FollowUpSummary }>(`/purchase-followups${queryStr}`),
    staleTime: 0,
  });

  const rows = listQ.data?.data ?? [];
  const meta = listQ.data?.meta;
  const summary = meta?.summary;

  // Modals: Revise Target Date · Record Follow-up · View History
  const [reviseRow, setReviseRow] = useState<FollowUpRow | null>(null);
  const [revDate, setRevDate] = useState('');
  const [revReason, setRevReason] = useState('');
  const [revLeadTime, setRevLeadTime] = useState('');

  const [recordRow, setRecordRow] = useState<FollowUpRow | null>(null);
  const [recContacted, setRecContacted] = useState(true);
  const [recDate, setRecDate] = useState('');
  const [recResponse, setRecResponse] = useState('');
  const [recCommittedDate, setRecCommittedDate] = useState('');
  const [recNextDate, setRecNextDate] = useState('');
  const [recRemarks, setRecRemarks] = useState('');
  const [recOwner, setRecOwner] = useState('');

  const [historyLineId, setHistoryLineId] = useState<number | null>(null);

  const detailQ = useQuery({
    queryKey: ['purchase-followups', 'detail', historyLineId],
    queryFn: () => api.get<FollowUpDetailResponse>(`/purchase-followups/${historyLineId}`),
    enabled: historyLineId !== null,
  });

  const reviseMut = useMutation({
    mutationFn: async () => {
      if (!reviseRow) throw new Error('No row selected');
      return api.post(`/purchase-followups/${reviseRow.po_line_id}/revise-target`, {
        newTargetDate: revDate,
        reason: revReason.trim(),
        ...(revLeadTime.trim() ? { leadTimeDays: Number(revLeadTime.trim()) } : {}),
      });
    },
    onSuccess: () => {
      toast.success('Target delivery date revised', 'Original expected date preserved and revision history logged.');
      setReviseRow(null);
      void qc.invalidateQueries({ queryKey: ['purchase-followups'] });
    },
    onError: (e) => toast.fromError(e),
  });

  const recordMut = useMutation({
    mutationFn: async () => {
      if (!recordRow) throw new Error('No row selected');
      return api.post(`/purchase-followups/${recordRow.po_line_id}/record`, {
        contacted: recContacted,
        followupDate: recDate || summary?.today,
        supplierResponse: recResponse.trim(),
        revisedCommitmentDate: recCommittedDate.trim() || undefined,
        remarks: recRemarks.trim(),
        nextFollowupDate: recNextDate.trim() || undefined,
        ownerName: recOwner.trim() || undefined,
      });
    },
    onSuccess: () => {
      toast.success('Follow-up recorded', 'Follow-up log entry added.');
      setRecordRow(null);
      void qc.invalidateQueries({ queryKey: ['purchase-followups'] });
    },
    onError: (e) => toast.fromError(e),
  });

  const syncMut = useMutation({
    mutationFn: (mode: 'MANUAL' | 'BACKFILL') => api.post<{
      status: string;
      reconciledCount: number;
      backfilledCount: number;
      updatedCount: number;
      unmatchedCount: number;
      errorMessage: string | null;
    }>('/purchase-followups/sync/run', { mode }),
    onSuccess: (res) => {
      if (res.status === 'SKIPPED') {
        toast.info('Follow Up Sync Skipped', res.errorMessage ?? 'Not enabled in non-production environment.');
      } else {
        toast.success(
          'Follow Up Sheet Synchronized',
          `${res.reconciledCount} reconciled, ${res.backfilledCount} backfilled, ${res.updatedCount} sheet updates, ${res.unmatchedCount} unmatched.`,
        );
      }
      void qc.invalidateQueries({ queryKey: ['purchase-followups'] });
    },
    onError: (e) => toast.fromError(e),
  });

  const openRevise = (r: FollowUpRow) => {
    setReviseRow(r);
    setRevDate(r.current_target_date ?? summary?.today ?? '');
    setRevReason('');
    setRevLeadTime(r.lead_time_days != null ? String(r.lead_time_days) : '');
  };

  const openRecord = (r: FollowUpRow) => {
    setRecordRow(r);
    setRecContacted(true);
    setRecDate(summary?.today ?? new Date().toISOString().slice(0, 10));
    setRecResponse('');
    setRecCommittedDate('');
    setRecNextDate('');
    setRecRemarks('');
    setRecOwner(r.followup_owner_name || user?.employeeName || '');
  };

  const tabCount = (k: string): number | undefined => {
    if (!summary) return undefined;
    switch (k) {
      case 'ALL': return summary.totalCount;
      case 'ALERTS': return summary.alertCount;
      case 'DUE_FOR_FOLLOWUP': return summary.dueForFollowupCount;
      case 'FOLLOWUP_TODAY': return summary.followupTodayCount;
      case 'DELIVERY_DUE': return summary.deliveryDueCount;
      case 'OVERDUE': return summary.overdueCount;
      case 'PARTIALLY_RECEIVED': return summary.partiallyReceivedCount;
      case 'FULLY_RECEIVED': return summary.fullyReceivedCount;
      default: return undefined;
    }
  };

  const columns: Column<FollowUpRow>[] = [
    {
      key: 'srNo', header: 'Sr. No.', width: '60px', align: 'center',
      render: (_r, idx) => {
        const pg = Number(meta?.page ?? 1);
        const ps = Number(meta?.pageSize ?? 50);
        return <span className="num cell-muted">{(pg - 1) * ps + idx + 1}</span>;
      },
    },
    {
      key: 'poNo', header: 'PO Number', sortKey: 'poNo', width: '130px',
      render: (r) => (
        <div>
          <span className="cell-code cell-link" onClick={(e) => { e.stopPropagation(); navigate(`/purchase-orders/${r.po_id}`); }}>
            {r.po_no}
          </span>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>Line {r.line_no}</div>
        </div>
      ),
    },
    {
      key: 'poDate', header: 'PO Date', sortKey: 'poDate', width: '100px',
      render: (r) => formatDate(r.po_date),
    },
    {
      key: 'supplier', header: 'Supplier Name', sortKey: 'supplier',
      render: (r) => <div className="cell-wrap" style={{ minWidth: 160, maxWidth: 240 }}>{r.supplier_name}</div>,
    },
    {
      key: 'itemCode', header: 'Item Code', sortKey: 'itemCode', width: '125px',
      render: (r) => <span className="cell-code">{r.item_code}</span>,
    },
    {
      key: 'itemName', header: 'Item Name',
      render: (r) => (
        <div style={{ minWidth: 180, maxWidth: 280 }}>
          <div style={{ fontWeight: 500 }}>{r.item_name}</div>
          {r.item_description && r.item_name !== r.item_description && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.item_description}</div>
          )}
        </div>
      ),
    },
    { key: 'poQty', header: 'PO Qty', align: 'right', render: (r) => <span className="num">{qty(r.po_qty)} {r.uom_code ?? ''}</span> },
    { key: 'recvQty', header: 'Received Qty', align: 'right', render: (r) => <span className="num">{qty(r.received_qty)}</span> },
    {
      key: 'pendQty', header: 'Pending to Receive', sortKey: 'pendingQty', align: 'right',
      render: (r) => (
        <span className="num" style={{ fontWeight: 700, color: Number(r.pending_qty) > 0 ? 'var(--warning-700)' : 'var(--text-faint)' }}>
          {qty(r.pending_qty)}
        </span>
      ),
    },
    {
      key: 'leadTime', header: 'Lead Time', align: 'center', width: '88px',
      render: (r) => <span className="num">{r.lead_time_days != null ? `${r.lead_time_days}d` : '—'}</span>,
    },
    {
      key: 'origDate', header: 'Original Expected', width: '112px',
      render: (r) => (r.original_expected_date ? formatDate(r.original_expected_date) : '—'),
    },
    {
      key: 'targetDate', header: 'Current Target Date', sortKey: 'targetDate', width: '125px',
      render: (r) => (
        <div>
          <span style={{ fontWeight: r.current_target_date && r.current_target_date !== r.original_expected_date ? 700 : 500 }}>
            {r.current_target_date ? formatDate(r.current_target_date) : '—'}
          </span>
          {r.revision_count > 0 && (
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--info-700)' }}>{r.revision_count} revision(s)</div>
          )}
        </div>
      ),
    },
    {
      key: 'daysRem', header: 'Days Remaining', sortKey: 'daysRemaining', width: '110px',
      render: (r) => (
        <span style={{ fontWeight: 600, color: (r.days_remaining ?? 99) < 0 ? 'var(--danger-700)' : (r.days_remaining ?? 99) <= 4 ? 'var(--warning-700)' : 'var(--text-muted)' }}>
          {daysLabel(r.days_remaining, r.followup_status)}
        </span>
      ),
    },
    {
      key: 'fuStatus', header: 'Follow-up Status', width: '180px',
      render: (r) => (
        <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
          <Badge tone={toneOf(r.followup_status)}>{r.followup_status_label}</Badge>
          {r.is_partially_received && r.followup_status !== 'PARTIALLY_RECEIVED' && (
            <Badge tone="info" plain>Partially Received</Badge>
          )}
        </div>
      ),
    },
    {
      key: 'lastFu', header: 'Last Follow-up', width: '108px',
      render: (r) => (r.last_followup_date ? formatDate(r.last_followup_date) : '—'),
    },
    {
      key: 'nextFu', header: 'Next Follow-up', width: '108px',
      render: (r) => (r.next_followup_date ? formatDate(r.next_followup_date) : '—'),
    },
    {
      key: 'remarks', header: 'Follow-up Remarks',
      render: (r) => (
        <div style={{ minWidth: 140, maxWidth: 240, fontSize: 'var(--text-xs)' }}>
          <div>{text(r.last_remarks || r.last_supplier_response || r.manual_sheet_remarks)}</div>
        </div>
      ),
    },
    {
      key: 'owner', header: 'Owner', width: '120px',
      render: (r) => text(r.followup_owner_name),
    },
    {
      key: 'actions', header: 'Action', align: 'right', locked: true, width: '220px',
      render: (r) => (
        <div className="row" style={{ gap: 4, justifyContent: 'flex-end', flexWrap: 'nowrap' }} onClick={(e) => e.stopPropagation()}>
          {canEdit && r.followup_status !== 'FULLY_RECEIVED' && (
            <>
              <Button variant="secondary" size="sm" icon={<PhoneCall size={12} />} onClick={() => openRecord(r)}>
                Follow up
              </Button>
              <Button variant="ghost" size="sm" title="Revise Target Date" icon={<CalendarClock size={12} />} onClick={() => openRevise(r)}>
                Revise
              </Button>
            </>
          )}
          <Button variant="ghost" size="sm" title="View History" onClick={() => setHistoryLineId(r.po_line_id)}>
            <History size={13} />
          </Button>
          <Button variant="ghost" size="sm" title="Open PO" onClick={() => navigate(`/purchase-orders/${r.po_id}`)}>
            <ExternalLink size={13} />
          </Button>
        </div>
      ),
    },
  ];

  const syncInfo = summary?.lastSyncRun;

  return (
    <>
      <PageHeader
        title="Purchase Follow-Ups"
        subtitle="4-day lead-time follow-up reminders, revised supplier commitments & Follow Up Google Sheet sync"
        breadcrumbs={[{ label: 'Purchase Order', to: '/purchase-orders' }, { label: 'Follow-ups' }]}
        actions={
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {can('po.export') && (
              <>
                <Button variant="secondary" size="sm" icon={<Download size={13} />}
                        onClick={() => void download(`/purchase-followups/export?format=xlsx${exportQueryStr.replace('?', '&')}`, 'purchase-followups.xlsx')}>
                  Export Excel
                </Button>
                <Button variant="secondary" size="sm" icon={<Download size={13} />}
                        onClick={() => void download(`/purchase-followups/export?format=csv${exportQueryStr.replace('?', '&')}`, 'purchase-followups.csv')}>
                  Export CSV
                </Button>
              </>
            )}
            {canEdit && (
              <Button variant="primary" size="sm" icon={<RefreshCw size={13} />} loading={syncMut.isPending}
                      onClick={() => syncMut.mutate('MANUAL')}>
                Sync Follow Up Sheet
              </Button>
            )}
          </div>
        }
      />

      <PoSubTabs active="followups" counts={{ followups: summary?.alertCount }} />

      {summary && (
        <StatGrid min={165} style={{ marginBottom: 'var(--sp-4)' }}>
          <StatTile label="Action / Alerts" value={count(summary.alertCount)} tone={summary.alertCount > 0 ? 'warning' : 'default'} onClick={() => setFilters({ followUpStatus: 'ALERTS' })} />
          <StatTile label="Due for Follow-up (4d)" value={count(summary.dueForFollowupCount + summary.followupTodayCount)} tone="warning" onClick={() => setFilters({ followUpStatus: 'DUE_FOR_FOLLOWUP' })} />
          <StatTile label="Delivery Due Today" value={count(summary.deliveryDueCount)} tone={summary.deliveryDueCount > 0 ? 'danger' : 'default'} onClick={() => setFilters({ followUpStatus: 'DELIVERY_DUE' })} />
          <StatTile label="Overdue" value={count(summary.overdueCount)} tone={summary.overdueCount > 0 ? 'danger' : 'default'} onClick={() => setFilters({ followUpStatus: 'OVERDUE' })} />
          <StatTile label="Partially Received" value={count(summary.partiallyReceivedCount)} tone="info" onClick={() => setFilters({ followUpStatus: 'PARTIALLY_RECEIVED' })} />
          <StatTile label="Pending Qty" value={qty(summary.byUom?.reduce((s, r) => s + Number(r.pendingQty ?? 0), 0) ?? 0)} uomRows={summary.byUom} uomMeasure="pendingQty" uomScope={uomScope} />
        </StatGrid>
      )}

      {syncInfo && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <CardBody style={{ padding: 'var(--sp-2) var(--sp-4)' }}>
            <div className="row" style={{ gap: 10, flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              <CheckCircle2 size={14} style={{ color: syncInfo.status === 'SUCCEEDED' ? 'var(--success-600)' : 'var(--warning-600)' }} />
              <span>
                Follow Up Sheet sync: <strong>{syncInfo.status}</strong>
                {syncInfo.finished_at ? ` · Last run ${formatDate(syncInfo.finished_at)}` : ''}
                {` · Reconciled: ${count(syncInfo.reconciled_count)}, Backfilled: ${count(syncInfo.backfilled_count)}, Updated: ${count(syncInfo.updated_count)}, Unmatched: ${count(syncInfo.unmatched_count)}`}
                {syncInfo.error_message ? ` · Error: ${syncInfo.error_message}` : ''}
              </span>
            </div>
          </CardBody>
        </Card>
      )}

      <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
        {STATUS_TABS.map((t) => (
          <Button
            key={t.key}
            size="sm"
            variant={statusTab === t.key ? 'primary' : 'secondary'}
            onClick={() => setFilters({ followUpStatus: t.key === 'ALL' ? undefined : t.key })}
          >
            {t.label}
            {tabCount(t.key) !== undefined ? ` (${count(tabCount(t.key)!)})` : ''}
          </Button>
        ))}
      </div>

      <FilterBar
        filters={filters}
        setFilters={setFilters}
        clearFilters={clearFilters}
        activeCount={activeCount}
        show={['dateRange', 'docNo', 'financialYear', 'department', 'supplier', 'uom']}
        labels={{ docNo: 'PO no' }}
        financialYearOptions={financialYears.options}
        toggles={[{ param: 'pendingOnly', label: 'Pending only', title: 'Hide completed / fully received lines' }]}
        search={{
          value: filters.search as string | undefined,
          onChange: (v) => setFilters({ search: v }),
          placeholder: 'Search PO, supplier, item, remarks…',
          width: 260,
        }}
        sort={{
          options: [
            { value: 'urgency', label: 'Urgency & Days Left' },
            { value: 'targetDate', label: 'Target Delivery Date' },
            { value: 'daysRemaining', label: 'Days Remaining' },
            { value: 'poDate', label: 'PO Date' },
            { value: 'poNo', label: 'PO No' },
            { value: 'supplier', label: 'Supplier' },
            { value: 'pendingQty', label: 'Pending Qty' },
          ],
          sortBy: (filters.sortBy as string | undefined) ?? 'urgency',
          sortDir: (filters.sortDir as 'asc' | 'desc' | undefined) ?? 'asc',
          onChange: (sortBy, sortDir) => setFilters({ sortBy, sortDir }),
        }}
      />

      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.po_line_id}
        loading={listQ.isLoading}
        error={listQ.error}
        onRetry={() => void listQ.refetch()}
        storageKey="purchase-followups"
        meta={meta}
        onPageChange={(page) => setFilters({ page }, { resetPage: false })}
        onPageSizeChange={(pageSize) => setFilters({ pageSize })}
        onRowClick={(r) => setHistoryLineId(r.po_line_id)}
        emptyTitle="No follow-up records found"
        emptyMessage="Adjust the status tabs or filters to view other PO lines."
      />

      {/* Revise Target Date Modal */}
      <Modal
        open={reviseRow !== null}
        onClose={() => !reviseMut.isPending && setReviseRow(null)}
        title={reviseRow ? `Revise Target Delivery Date — ${reviseRow.po_no} (${reviseRow.item_code})` : 'Revise Target Date'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setReviseRow(null)} disabled={reviseMut.isPending}>Cancel</Button>
            <Button variant="primary" loading={reviseMut.isPending} disabled={!revDate} onClick={() => reviseMut.mutate()}>
              Save Revised Target Date
            </Button>
          </>
        }
      >
        {reviseRow && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Supplier: <strong>{reviseRow.supplier_name}</strong> · Original Expected Date:{' '}
              <strong>{reviseRow.original_expected_date ? formatDate(reviseRow.original_expected_date) : '—'}</strong> (preserved)
            </div>
            <Field label="New Target Delivery Date" required>
              <Input type="date" value={revDate} onChange={(e) => setRevDate(e.target.value)} />
            </Field>
            <Field label="Supplier Lead Time (days, optional)">
              <Input type="number" value={revLeadTime} onChange={(e) => setRevLeadTime(e.target.value)} placeholder="e.g. 15" />
            </Field>
            <Field label="Reason / Supplier Commitment Remarks">
              <Textarea value={revReason} onChange={(e) => setRevReason(e.target.value)} placeholder="Optional supplier commitment note or delay reason" rows={3} />
            </Field>
          </div>
        )}
      </Modal>

      {/* Record Supplier Follow-up Modal */}
      <Modal
        open={recordRow !== null}
        onClose={() => !recordMut.isPending && setRecordRow(null)}
        title={recordRow ? `Record Supplier Follow-up — ${recordRow.po_no} (${recordRow.item_code})` : 'Record Follow-up'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRecordRow(null)} disabled={recordMut.isPending}>Cancel</Button>
            <Button variant="primary" loading={recordMut.isPending} onClick={() => recordMut.mutate()}>
              Save Follow-up Log
            </Button>
          </>
        }
      >
        {recordRow && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Supplier: <strong>{recordRow.supplier_name}</strong> · Pending: <strong>{qty(recordRow.pending_qty)} {recordRow.uom_code ?? ''}</strong>
            </div>
            <Checkbox label="Contacted supplier (Yes / No)" checked={recContacted} onChange={setRecContacted} />
            <div className="form-grid">
              <Field label="Follow-up Date" required>
                <Input type="date" value={recDate} onChange={(e) => setRecDate(e.target.value)} />
              </Field>
              <Field label="Next Follow-up Date">
                <Input type="date" value={recNextDate} onChange={(e) => setRecNextDate(e.target.value)} />
              </Field>
              <Field label="Revised Commitment Date (optional)">
                <Input type="date" value={recCommittedDate} onChange={(e) => setRecCommittedDate(e.target.value)} />
              </Field>
              <Field label="Follow-up Owner">
                <Input value={recOwner} onChange={(e) => setRecOwner(e.target.value)} placeholder="Owner name" />
              </Field>
            </div>
            <Field label="Supplier Response">
              <Input value={recResponse} onChange={(e) => setRecResponse(e.target.value)} placeholder="e.g. Dispatched via transport / dispatch planned tomorrow" />
            </Field>
            <Field label="Remarks">
              <Textarea value={recRemarks} onChange={(e) => setRecRemarks(e.target.value)} placeholder="Detailed notes from call/email" rows={3} />
            </Field>
          </div>
        )}
      </Modal>

      {/* Follow-up & Revision History Modal */}
      <Modal
        open={historyLineId !== null}
        onClose={() => setHistoryLineId(null)}
        title={detailQ.data ? `Follow-up History — ${detailQ.data.item.po_no} · ${detailQ.data.item.item_code}` : 'Follow-up History'}
        size="lg"
        footer={<Button variant="secondary" onClick={() => setHistoryLineId(null)}>Close</Button>}
      >
        {detailQ.isLoading ? (
          <div>Loading follow-up history…</div>
        ) : detailQ.data ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
            <div className="row" style={{ gap: 16, flexWrap: 'wrap', fontSize: 'var(--text-sm)' }}>
              <span>Supplier: <strong>{detailQ.data.item.supplier_name}</strong></span>
              <span>Original Expected: <strong>{detailQ.data.item.original_expected_date ? formatDate(detailQ.data.item.original_expected_date) : '—'}</strong></span>
              <span>Current Target: <strong>{detailQ.data.item.current_target_date ? formatDate(detailQ.data.item.current_target_date) : '—'}</strong></span>
              <Badge tone={toneOf(detailQ.data.item.followup_status)}>{detailQ.data.item.followup_status_label}</Badge>
            </div>

            <div>
              <h4 style={{ marginBottom: 6 }}>Follow-up Communication Log ({detailQ.data.logs.length})</h4>
              {detailQ.data.logs.length === 0 ? (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>No follow-up calls recorded yet.</div>
              ) : (
                <div className="table-wrap" style={{ maxHeight: 220 }}>
                  <table className="table table-compact" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Contacted</th>
                        <th>Response</th>
                        <th>Revised Commitment</th>
                        <th>Next Follow-up</th>
                        <th>Remarks</th>
                        <th>Owner</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detailQ.data.logs.map((l) => (
                        <tr key={l.id}>
                          <td>{formatDate(l.followup_date)}</td>
                          <td>{l.contacted ? 'Yes' : 'No'}</td>
                          <td>{text(l.supplier_response)}</td>
                          <td>{l.revised_commitment_date ? formatDate(l.revised_commitment_date) : '—'}</td>
                          <td>{l.next_followup_date ? formatDate(l.next_followup_date) : '—'}</td>
                          <td>{text(l.remarks)}</td>
                          <td>{text(l.owner_name)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div>
              <h4 style={{ marginBottom: 6 }}>Target Date Revision History ({detailQ.data.revisions.length})</h4>
              {detailQ.data.revisions.length === 0 ? (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Target delivery date has not been revised.</div>
              ) : (
                <div className="table-wrap" style={{ maxHeight: 200 }}>
                  <table className="table table-compact" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th>Changed On</th>
                        <th>Old Target Date</th>
                        <th>New Target Date</th>
                        <th>Reason</th>
                        <th>Changed By</th>
                        <th>Source</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detailQ.data.revisions.map((rv) => (
                        <tr key={rv.id}>
                          <td>{formatDate(rv.changed_at)}</td>
                          <td>{rv.old_target_date ? formatDate(rv.old_target_date) : '—'}</td>
                          <td><strong>{formatDate(rv.new_target_date)}</strong></td>
                          <td>{text(rv.reason)}</td>
                          <td>{text(rv.changed_by_name)}</td>
                          <td>{rv.source}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        ) : null}
      </Modal>
    </>
  );
}
