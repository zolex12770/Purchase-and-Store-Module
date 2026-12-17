/**
 * Quality Control (QC) Inspection Management (Purchase Module / Requirement 10).
 *
 * Post-GRN QC Workflow:
 * - Items with `qc_required = true` in Item Master are quarantined upon receipt.
 * - Material cannot enter usable store ledger until QC inspection is completed.
 * - Inspectors record accepted/rejected quantities, test findings, and disposition.
 * - Passing inspection releases accepted stock into the live usable inventory ledger.
 * - Rejected stock remains isolated for Return to Vendor (RTV) or scrap.
 */
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { InwardLogbookTab } from './InwardLogbookTab';
import { InwardFmsTab } from './InwardFmsTab';
import {
  ShieldCheck, CheckCircle2, XCircle, AlertTriangle, Clock, RotateCcw,
} from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { PermanentDeleteButton } from '../../components/PermanentDeleteButton';
import { useFilters } from '../../lib/useFilters';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile } from '../../components/KpiCard';
import {
  Button, Card, CardBody, CardHeader, Badge, Tabs,
  Modal, Field, Input, Textarea, Select, ConfirmDialog,
} from '../../components/ui';
import { qty, formatDate, count, toShortUom } from '../../lib/format';
import { fyLabel } from '../../lib/financialYear';
import {
  qcDecisionToast, qcDecisionSplit, qcDecisionProblem, qcSplitOnDecisionChange, qcRemainder, QC_FAILED_SPLIT_HINT,
  type QcDecisionResult,
} from '../../lib/grnQc';
import { refreshAfterGrnChange } from '../../lib/grnRefresh';

interface InspectionRow {
  id: number;
  grn_id: number;
  grn_line_id: number;
  grn_no: string;
  /** p8: the GRN's financial year (GRN numbers restart every 1 April). */
  grn_financial_year?: string | null;
  item_id: number;
  item_code: string;
  item_name: string;
  supplier_id: number;
  supplier_name: string;
  received_qty: string;
  accepted_qty: string;
  rejected_qty: string;
  uom_id: number | null;
  uom_code: string;
  // CANCELLED: closed without a decision because its GRN was cancelled.
  status: 'PENDING_QC' | 'QC_IN_PROGRESS' | 'QC_PASSED' | 'ACCEPTED_WITH_DEVIATION' | 'QC_FAILED' | 'ON_HOLD' | 'REWORK' | 'CANCELLED';
  inspector_id: number | null;
  inspector_name: string | null;
  inspection_date: string | null;
  remarks: string | null;
  rejection_reason: string | null;
  next_action: string | null;
  created_at: string;
  grn_status: 'DRAFT' | 'POSTED' | 'CANCELLED';
  /** Addendum 2026-12-04: the last change of a recorded decision (qc.adjust). */
  decision_changed_at?: string | null;
  decision_changed_by_name?: string | null;
  decision_change_reason?: string | null;
  decision_change_count?: number | null;
  po_id?: number | null;
  po_no?: string | null;
  po_qty?: string | null;
  po_pending_qty?: string | null;
  hold_qty?: string | null;
  rework_qty?: string | null;
  returned_to_vendor_qty?: string | null;
  rtv_reference?: string | null;
}

interface QcStats {
  total: number;
  pending: number;
  inProgress: number;
  passed: number;
  failed: number;
  onHold: number;
  rework?: number;
  closed: number;
}

/**
 * The server records a decision only on a posted GRN, and never changes a pass:
 * the button is not offered where it would be refused.
 */
const canDecide = (r: InspectionRow) =>
  r.grn_status === 'POSTED' && !['QC_PASSED', 'ACCEPTED_WITH_DEVIATION', 'CANCELLED'].includes(r.status);

/**
 * Owner addendum 2026-12-04: a recorded decision (a pass included) may be changed by a holder of
 * qc.adjust (Super Admin and system admins by default; assignable on the Roles screen), with a
 * reason and a confirmation. The server re-posts the line's stock and refuses to take out stock
 * that has already been issued.
 */
const canChangeDecision = (r: InspectionRow) =>
  r.grn_status === 'POSTED' && !['PENDING_QC', 'CANCELLED'].includes(r.status);

const QC_STATUS_LABEL: Record<string, string> = {
  PENDING_QC: 'Pending QC',
  QC_IN_PROGRESS: 'In Progress',
  QC_PASSED: 'Passed',
  ACCEPTED_WITH_DEVIATION: 'Deviation Pass',
  QC_FAILED: 'Rejected',
  ON_HOLD: 'On Hold',
  REWORK: 'Rework',
  CANCELLED: 'Closed',
};
const isPassStatus = (s: string) => s === 'QC_PASSED' || s === 'ACCEPTED_WITH_DEVIATION';

export default function QcPage() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const sectionTab = (searchParams.get('tab') === 'logbook' ? 'logbook' : searchParams.get('tab') === 'fms' ? 'fms' : 'queue') as 'queue' | 'logbook' | 'fms';
  const setSectionTab = (tab: 'queue' | 'logbook' | 'fms') => {
    const next = new URLSearchParams(searchParams);
    if (tab === 'queue') next.delete('tab');
    else next.set('tab', tab);
    setSearchParams(next, { replace: true });
  };
  const { filters, setFilters, clearFilters, activeCount } = useFilters();

  const [activeTab, setActiveTab] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [search, setSearch] = useState('');

  /* ── Inspection Modal State ────────────────────────────────────────────── */
  const [inspectingItem, setInspectingItem] = useState<InspectionRow | null>(null);
  const [decisionStatus, setDecisionStatus] = useState<InspectionRow['status']>('QC_PASSED');
  const [acceptedQty, setAcceptedQty] = useState('');
  const [rejectedQty, setRejectedQty] = useState('0');
  const [rejectionReason, setRejectionReason] = useState('');
  const [nextAction, setNextAction] = useState('RELEASE_TO_STORE');
  const [remarks, setRemarks] = useState('');
  /* Change of a recorded decision (qc.adjust): the same form, then a confirmation with a reason. */
  const [changeMode, setChangeMode] = useState(false);
  const [confirmChange, setConfirmChange] = useState(false);
  const [changeReason, setChangeReason] = useState('');
  /* Supplier Return (RTV) modal for rejected quantities */
  const [rtvItem, setRtvItem] = useState<InspectionRow | null>(null);
  const [rtvQty, setRtvQty] = useState('');
  const [rtvRef, setRtvRef] = useState('');
  const [rtvNotes, setRtvNotes] = useState('');

  // What the form shows and sends: a failed inspection is fixed at nothing accepted and
  // everything received rejected ('Full Rejection / RTV'), the only split the server takes.
  const split = qcDecisionSplit(decisionStatus, acceptedQty, rejectedQty, inspectingItem?.received_qty ?? '0');

  /* ── Queries ───────────────────────────────────────────────────────────── */
  const params = {
    page: filters.page ?? page,
    pageSize: filters.pageSize ?? pageSize,
    search: (filters.search as string) || search || undefined,
    status: activeTab || undefined,
    // Owner, 2-Dec (common filters): the GRN number (the server's grnNo, "contains").
    grnNo: filters.docNo,
    itemText: filters.itemText,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    supplierId: filters.supplierId,
    itemId: filters.itemId,
    userId: filters.userId,
    inspectorId: filters.userId,
    departmentId: filters.departmentId,
    costCentreId: filters.costCentreId,
    hodId: filters.hodId,
    sortBy: filters.sortBy,
    sortDir: filters.sortDir,
  };

  const statsParams = {
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    supplierId: filters.supplierId,
    itemId: filters.itemId,
    userId: filters.userId,
    inspectorId: filters.userId,
    departmentId: filters.departmentId,
    costCentreId: filters.costCentreId,
    hodId: filters.hodId,
  };

  const { data, isLoading } = useQuery({
    queryKey: ['qc-inspections', params],
    queryFn: () => api.getWithMeta<InspectionRow[], PageMeta & {
      totals?: {
        totalInspections: number;
        lineCount: number;
        totalReceivedQty: number;
        totalAcceptedQty: number;
        totalRejectedQty: number;
      };
    }>(`/qc/inspections${qs(params)}`),
  });

  const { data: stats } = useQuery({
    queryKey: ['qc-stats', statsParams],
    queryFn: () => api.get<QcStats>(`/qc/stats${qs(statsParams)}`),
  });

  /* ── Mutations ─────────────────────────────────────────────────────────── */
  const decideMutation = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Record<string, unknown> }) =>
      api.post<QcDecisionResult>(`/qc/inspections/${id}/decide`, payload),
    onSuccess: (res) => {
      // Said 'stock updated' for every decision, a hold or a failure included, which
      // moved no stock at all (2026-10-17 E2E run, S3-D7).
      const t = qcDecisionToast(res);
      toast.success(t.title, t.detail);
      setInspectingItem(null);
      // The GRN screen shows the line's QC state and lot, the PO and stock screens what came in.
      void refreshAfterGrnChange(qc);
    },
    onError: (err) => toast.fromError(err, 'Failed to record inspection decision'),
  });

  const changeMutation = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Record<string, unknown> }) =>
      api.post<QcDecisionResult>(`/qc/inspections/${id}/change-decision`, payload),
    onSuccess: (res) => {
      const t = qcDecisionToast(res);
      toast.success(t.title, t.detail);
      setConfirmChange(false);
      setChangeReason('');
      setInspectingItem(null);
      void refreshAfterGrnChange(qc);
    },
    onError: (err) => toast.fromError(err, 'Failed to change the QC decision'),
  });

  const rtvMutation = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: { returnQty: number; rtvReference: string; notes: string } }) =>
      api.post<{ message?: string; usableLiveStockQty: string; returnedQty: string }>(`/qc/inspections/${id}/return-to-vendor`, payload),
    onSuccess: (res) => {
      toast.success('Supplier Return (RTV) recorded', `${qty(res.returnedQty)} returned to vendor without double-deducting usable stock (${qty(res.usableLiveStockQty)}).`);
      setRtvItem(null);
      setRtvQty('');
      setRtvRef('');
      setRtvNotes('');
      void refreshAfterGrnChange(qc);
    },
    onError: (err) => toast.fromError(err, 'Failed to record supplier return'),
  });

  const openInspection = (row: InspectionRow, change = false) => {
    setChangeMode(change);
    setConfirmChange(false);
    setChangeReason('');
    setInspectingItem(row);
    setDecisionStatus(row.status === 'PENDING_QC' ? 'QC_PASSED' : row.status);
    // Updating a failed inspection opened with everything accepted and everything
    // rejected, a split that cannot be sent; a failed one accepted nothing.
    const failed = row.status === 'QC_FAILED';
    setAcceptedQty(failed ? '0' : row.accepted_qty && Number(row.accepted_qty) > 0 ? row.accepted_qty : row.received_qty);
    setRejectedQty(failed ? row.received_qty : row.rejected_qty ?? '0');
    setRejectionReason(row.rejection_reason ?? '');
    setNextAction(row.next_action ?? 'RELEASE_TO_STORE');
    setRemarks(row.remarks ?? '');
  };

  const submitDecision = () => {
    if (!inspectingItem) return;
    const acc = Number(split.accepted || 0);
    const rej = Number(split.rejected || 0);

    // Compared as the server compares them, in stored units: as floats 0.1 + 0.2 of a
    // 0.3 receipt exceeded it, and the split never reached the server. A pass that
    // accepts nothing is not sent either (T3 follow-up review).
    const problem = qcDecisionProblem(decisionStatus, split, inspectingItem.received_qty);
    if (problem) {
      toast.error(problem);
      return;
    }

    if (changeMode) {
      const same = decisionStatus === inspectingItem.status
        && acc === Number(inspectingItem.accepted_qty || 0) && rej === Number(inspectingItem.rejected_qty || 0);
      if (same) {
        toast.error('This is the decision already recorded. Choose a different decision or split.');
        return;
      }
      setConfirmChange(true);
      return;
    }

    decideMutation.mutate({
      id: inspectingItem.id,
      payload: {
        status: decisionStatus,
        acceptedQty: acc,
        rejectedQty: rej,
        rejectionReason: rejectionReason.trim(),
        nextAction: nextAction.trim(),
        remarks: remarks.trim(),
      },
    });
  };

  const submitChange = () => {
    if (!inspectingItem) return;
    changeMutation.mutate({
      id: inspectingItem.id,
      payload: {
        status: decisionStatus,
        acceptedQty: Number(split.accepted || 0),
        rejectedQty: Number(split.rejected || 0),
        rejectionReason: rejectionReason.trim(),
        nextAction: nextAction.trim(),
        remarks: remarks.trim(),
        reason: changeReason.trim(),
        confirm: true,
      },
    });
  };

  // What the line puts in usable stock now and after the change (the server re-posts the difference).
  const usableNow = inspectingItem && isPassStatus(inspectingItem.status) ? Number(inspectingItem.accepted_qty || 0) : 0;
  const usableAfter = isPassStatus(decisionStatus) ? Number(split.accepted || 0) : 0;

  /* ── Columns ───────────────────────────────────────────────────────────── */
  const columns: Column<InspectionRow>[] = [
    {
      key: 'grn_no',
      header: 'GRN No',
      sortKey: 'grnNo',
      width: '120px',
      render: (r) => (
        <div>
          <Link to={`/grn/${r.grn_id}`} className="cell-code font-medium" style={{ textDecoration: 'none' }}>
            {r.grn_no}
          </Link>
          {r.po_no && (
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>
              PO: {r.po_no}
            </div>
          )}
          {r.grn_financial_year && <div className="cell-muted">{fyLabel(r.grn_financial_year)}</div>}
        </div>
      ),
    },
    {
      key: 'item',
      header: 'Item & Supplier',
      sortKey: 'itemCode',
      render: (r) => (
        <div>
          <span className="cell-code" style={{ fontSize: 'var(--text-xs)' }}>{r.item_code}</span>
          <div className="cell-strong">{r.item_name}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>
            Supplier: {r.supplier_name}
          </div>
        </div>
      ),
    },
    {
      key: 'received_qty',
      header: 'Received Qty',
      sortKey: 'receivedQty',
      align: 'right',
      render: (r) => (
        <span className="num cell-strong">
          {qty(r.received_qty)} <span style={{ fontSize: 'var(--text-xs)' }}>{toShortUom(r.uom_code)}</span>
        </span>
      ),
    },
    {
      key: 'inspection_results',
      header: 'Accepted / Rejected',
      sortKey: 'acceptedQty',
      align: 'right',
      render: (r) => {
        if (r.status === 'PENDING_QC') {
          return <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>Awaiting Test</span>;
        }
        if (r.status === 'CANCELLED') {
          return <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>Nothing released</span>;
        }
        return (
          <div className="num" style={{ fontSize: 'var(--text-xs)' }}>
            <div style={{ color: 'var(--success-600)', fontWeight: 600 }}>{qty(r.accepted_qty)} pass</div>
            {Number(r.rejected_qty) > 0 && (
              <div style={{ color: 'var(--danger-600)' }}>
                {qty(r.rejected_qty)} rejected
                {Number(r.returned_to_vendor_qty ?? 0) > 0 && (
                  <span className="cell-muted"> ({qty(r.returned_to_vendor_qty)} RTV)</span>
                )}
              </div>
            )}
            {Number(r.hold_qty ?? 0) > 0 && (
              <div style={{ color: 'var(--warning-700)' }}>{qty(r.hold_qty)} hold</div>
            )}
            {Number(r.rework_qty ?? 0) > 0 && (
              <div style={{ color: 'var(--warning-700)' }}>{qty(r.rework_qty)} rework</div>
            )}
          </div>
        );
      },
    },
    {
      key: 'status',
      header: 'QC Status',
      sortKey: 'status',
      align: 'center',
      render: (r) => {
        switch (r.status) {
          case 'QC_PASSED':
            return <Badge tone="success"><CheckCircle2 size={11} style={{ marginRight: 3 }} /> Passed</Badge>;
          case 'ACCEPTED_WITH_DEVIATION':
            return <Badge tone="warning"><AlertTriangle size={11} style={{ marginRight: 3 }} /> Deviation Pass</Badge>;
          case 'QC_FAILED':
            return <Badge tone="danger"><XCircle size={11} style={{ marginRight: 3 }} /> Rejected</Badge>;
          case 'ON_HOLD':
            return <Badge tone="neutral"><Clock size={11} style={{ marginRight: 3 }} /> On Hold</Badge>;
          case 'REWORK':
            return <Badge tone="warning"><RotateCcw size={11} style={{ marginRight: 3 }} /> Rework</Badge>;
          case 'QC_IN_PROGRESS':
            return <Badge tone="info"><Clock size={11} style={{ marginRight: 3 }} /> Testing</Badge>;
          case 'CANCELLED':
            return <Badge tone="neutral">Closed: GRN cancelled</Badge>;
          default:
            return <Badge tone="neutral">Pending QC</Badge>;
        }
      },
    },
    {
      key: 'inspector',
      header: 'Inspector & Findings',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          {r.inspector_name ? (
            <div>
              <span className="cell-strong">{r.inspector_name}</span>
              {r.inspection_date && <div className="cell-muted">{formatDate(r.inspection_date)}</div>}
            </div>
          ) : (
            <span className="cell-muted">Unassigned</span>
          )}
          {r.rejection_reason && (
            <div style={{ color: 'var(--danger-600)', marginTop: 2 }}>{r.rejection_reason}</div>
          )}
          {Number(r.decision_change_count ?? 0) > 0 && (
            <div className="cell-muted" style={{ marginTop: 2 }} title={r.decision_change_reason ?? undefined}>
              Decision changed{Number(r.decision_change_count) > 1 ? ` ${r.decision_change_count}×` : ''}
              {r.decision_changed_by_name ? ` by ${r.decision_changed_by_name}` : ''}
              {r.decision_changed_at ? ` on ${formatDate(r.decision_changed_at)}` : ''}
              {r.decision_change_reason ? `: ${r.decision_change_reason}` : ''}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      locked: true,
      render: (r) => {
        const canInspect = (can('qc.inspect') || can('qc.approve')) && canDecide(r);
        // An undecided-or-reopenable row keeps the inspector's Update; a pass (or a row this user
        // cannot Update) offers the admin change, which needs a reason and re-posts the stock.
        const canChange = !canInspect && can('qc.adjust') && canChangeDecision(r);
        const remRejected = Math.max(0, Number(r.rejected_qty || 0) - Number(r.returned_to_vendor_qty || 0));
        const canRtv = remRejected > 0 && (can('qc.inspect') || can('qc.approve') || can('qc.adjust')) && r.grn_status === 'POSTED';
        return (
          <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
            {canInspect && (
              <Button
                variant={r.status === 'PENDING_QC' ? 'primary' : 'secondary'}
                size="sm"
                icon={<ShieldCheck size={13} />}
                onClick={() => openInspection(r)}
              >
                {r.status === 'PENDING_QC' ? 'Inspect' : 'Update'}
              </Button>
            )}
            {canRtv && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setRtvItem(r);
                  setRtvQty(String(remRejected));
                  setRtvRef(r.rtv_reference ?? '');
                  setRtvNotes('');
                }}
              >
                RTV
              </Button>
            )}
            {canChange && (
              <Button
                variant="secondary"
                size="sm"
                icon={<RotateCcw size={13} />}
                onClick={() => openInspection(r, true)}
              >
                Change decision
              </Button>
            )}
            {/* p7-del: Admin only; the server allows it once the GRN is a draft or cancelled. */}
            <PermanentDeleteButton type="qc" id={r.id} docNo={`QC-${r.id}`} invalidate={[['qc-inspections'], ['qc-stats']]} size="sm" />
          </div>
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="Quality Control (QC)"
        subtitle="Inspection queue, New Inward Material Logbook (QC), and 11-step Inward Material FMS"
        breadcrumbs={[
          { label: 'Quality Control', to: '/qc' },
          { label: sectionTab === 'logbook' ? 'New Inward Material Logbook (QC)' : sectionTab === 'fms' ? 'Inward Material FMS' : 'Inspection Queue' },
        ]}
      />

      <div style={{ marginBottom: 'var(--sp-4)' }}>
        <Tabs
          tabs={[
            { key: 'queue', label: 'Inspection Queue', count: stats?.pending ?? undefined },
            { key: 'logbook', label: 'New Inward Material Logbook (QC)' },
            { key: 'fms', label: 'Inward Material FMS' },
          ]}
          active={sectionTab}
          onChange={(k) => setSectionTab(k as 'queue' | 'logbook' | 'fms')}
        />
      </div>

      {sectionTab === 'logbook' ? (
        <InwardLogbookTab />
      ) : sectionTab === 'fms' ? (
        <InwardFmsTab />
      ) : (
        <>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 'var(--sp-3)',
          marginBottom: 'var(--sp-4)',
        }}
      >
        <StatTile label="Total Inspections" value={count(stats?.total ?? 0)} />
        <StatTile label="Pending Inspection" value={count(stats?.pending ?? 0)} tone="warning" />
        <StatTile label="In Progress" value={count(stats?.inProgress ?? 0)} tone="info" />
        <StatTile label="Passed & Released" value={count(stats?.passed ?? 0)} tone="success" />
        <StatTile label="Rejected / Failed" value={count(stats?.failed ?? 0)} tone="danger" />
        <StatTile label="On Hold" value={count(stats?.onHold ?? 0)} tone="default" />
        {(stats?.closed ?? 0) > 0 && (
          <StatTile label="Closed: GRN Cancelled" value={count(stats?.closed ?? 0)} tone="default" />
        )}
      </div>

      <div style={{ marginBottom: 'var(--sp-4)' }}>
        <Tabs
          tabs={[
            { key: '', label: 'All Inspections' },
            { key: 'PENDING_QC', label: 'Pending Inspection', count: stats?.pending ?? undefined },
            { key: 'QC_IN_PROGRESS', label: 'In Progress', count: stats?.inProgress ?? undefined },
            { key: 'QC_PASSED,ACCEPTED_WITH_DEVIATION', label: 'Passed & Released', count: stats?.passed ?? undefined },
            { key: 'QC_FAILED', label: 'Rejected', count: stats?.failed ?? undefined },
            { key: 'ON_HOLD', label: 'On Hold', count: stats?.onHold ?? undefined },
            { key: 'REWORK', label: 'Rework', count: stats?.rework ?? undefined },
          ]}
          active={activeTab}
          onChange={(t) => {
            setActiveTab(t);
            setPage(1);
          }}
        />
      </div>

      <div style={{ marginBottom: 'var(--sp-4)' }}>
        <FilterBar
          filters={filters}
          setFilters={setFilters}
          clearFilters={clearFilters}
          activeCount={activeCount}
          show={['dateRange', 'docNo', 'itemText', 'user', 'hod', 'department', 'costCentre', 'supplier', 'item']}
          labels={{ docNo: 'GRN no', user: 'Inspector' }}
          sort={{
            options: [
              { value: 'createdAt', label: 'Inspection Date' },
              { value: 'grnNo', label: 'GRN No' },
              { value: 'itemCode', label: 'Item Code' },
              { value: 'supplierName', label: 'Supplier' },
              { value: 'status', label: 'QC Status' },
              { value: 'receivedQty', label: 'Received Qty' },
              { value: 'acceptedQty', label: 'Accepted Qty' },
            ],
            sortBy: filters.sortBy as string | undefined,
            sortDir: filters.sortDir as 'asc' | 'desc' | undefined,
            onChange: (sortBy, sortDir) => setFilters({ sortBy, sortDir }),
          }}
        />
      </div>

      <Card>
        <CardHeader
          title="Material Inward Quality Records"
          subtitle="Materials held in Quarantine until passed by Quality Inspector"
        />
        <CardBody flush>
          <DataTable
            columns={columns}
            rows={data?.data ?? []}
            rowKey={(r) => r.id}
            loading={isLoading}
            search={(filters.search as string) ?? search}
            onSearchChange={(s) => {
              setSearch(s);
              setFilters({ search: s || undefined });
              setPage(1);
            }}
            searchPlaceholder="Search GRN no, item code, supplier name…"
            sortBy={filters.sortBy as string}
            sortDir={filters.sortDir as 'asc' | 'desc'}
            onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
            meta={data?.meta}
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
            emptyTitle="No QC inspections match the current filter"
            emptyMessage="New inspections will appear here when goods receipt notes with QC-controlled items are posted."
          />
        </CardBody>
      </Card>

      {/* ── Inspection Decision Modal ────────────────────────────────────── */}
      <Modal
        open={Boolean(inspectingItem)}
        onClose={() => setInspectingItem(null)}
        title={changeMode ? 'Change Recorded QC Decision' : 'Record Quality Inspection Findings'}
        subtitle={`GRN: ${inspectingItem?.grn_no} • Item: ${inspectingItem?.item_code} (${qty(inspectingItem?.received_qty ?? 0)} ${toShortUom(inspectingItem?.uom_code)})`}
        size="md"
        footer={
          <div className="row" style={{ gap: 'var(--sp-2)', justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setInspectingItem(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={decideMutation.isPending || changeMutation.isPending}
              onClick={submitDecision}
            >
              {changeMode ? 'Review Change…' : 'Submit QC Decision'}
            </Button>
          </div>
        }
      >
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          {changeMode && inspectingItem && (
            <div
              role="note"
              style={{
                fontSize: 'var(--text-xs)', padding: 'var(--sp-3)', borderRadius: 8,
                background: 'var(--warning-50, rgba(245,158,11,0.08))', border: '1px solid var(--warning-200, rgba(245,158,11,0.35))',
              }}
            >
              <div>
                <strong>Recorded decision:</strong> {QC_STATUS_LABEL[inspectingItem.status] ?? inspectingItem.status}
                {' '}({qty(inspectingItem.accepted_qty ?? 0)} accepted / {qty(inspectingItem.rejected_qty ?? 0)} rejected)
              </div>
              <div style={{ marginTop: 4 }}>
                Changing it re-posts this line&apos;s stock and is recorded in the audit trail with your reason.
                Stock already issued from this lot cannot be taken back out.
              </div>
            </div>
          )}
          <Field label="Inspection Decision Status" required>
            <Select
              value={decisionStatus}
              onChange={(e) => {
                const s = e.target.value as InspectionRow['status'];
                // A failed split is not carried into another decision: Update on a failed
                // inspection, then Accepted with Deviation, sent a pass of 0 accepted (T3
                // follow-up review). The quantities start empty there instead.
                if (inspectingItem) {
                  const next = qcSplitOnDecisionChange(
                    decisionStatus, s, { accepted: acceptedQty, rejected: rejectedQty }, inspectingItem.received_qty,
                  );
                  setAcceptedQty(next.accepted);
                  setRejectedQty(next.rejected);
                }
                setDecisionStatus(s);
              }}
            >
              <option value="QC_PASSED">QC Passed (Full Acceptance into Store)</option>
              <option value="ACCEPTED_WITH_DEVIATION">Accepted with Deviation (Conditional Pass)</option>
              <option value="QC_FAILED">QC Failed (Full Rejection / RTV)</option>
              <option value="ON_HOLD">On Hold (Quarantine for Re-Testing)</option>
              <option value="REWORK">Rework (Hold for Correction & Re-Inspect)</option>
              <option value="QC_IN_PROGRESS">QC In Progress (Under Testing)</option>
            </Select>
          </Field>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
            <Field label="Accepted Quantity" required hint={split.fixed ? QC_FAILED_SPLIT_HINT : undefined}>
              <Input
                type="number"
                step="any"
                min="0"
                value={split.accepted}
                disabled={split.fixed}
                onChange={(e) => {
                  setAcceptedQty(e.target.value);
                  if (inspectingItem) {
                    const left = qcRemainder(inspectingItem.received_qty, e.target.value);
                    if (left !== null) setRejectedQty(left);
                  }
                }}
              />
            </Field>

            <Field label="Rejected Quantity">
              <Input
                type="number"
                step="any"
                min="0"
                value={split.rejected}
                disabled={split.fixed}
                onChange={(e) => setRejectedQty(e.target.value)}
              />
            </Field>
          </div>

          {(decisionStatus === 'QC_FAILED' || Number(rejectedQty) > 0) && (
            <Field label="Rejection Reason (optional)">
              <Input
                value={rejectionReason}
                onChange={(e) => setRejectionReason(e.target.value)}
                placeholder="Optional — rejection defect or parameter failure…"
              />
            </Field>
          )}

          <Field label="Next Action / Material Disposition">
            <Select value={nextAction} onChange={(e) => setNextAction(e.target.value)}>
              <option value="RELEASE_TO_STORE">Release Accepted Material to Main Store</option>
              <option value="RETURN_TO_VENDOR">Return to Vendor (RTV)</option>
              <option value="REWORK">Internal Rework</option>
              <option value="SCRAP">Move to Scrap Yard</option>
              <option value="QUARANTINE">Hold in Quarantine Bay</option>
            </Select>
          </Field>

          <Field label="Inspection Notes & Remarks">
            <Textarea
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="Record test measurements, certificate numbers, lab findings or visual notes…"
              rows={3}
            />
          </Field>
        </div>
      </Modal>

      {/* ── Change of a recorded decision: confirmation with a mandatory reason ── */}
      <ConfirmDialog
        open={confirmChange && Boolean(inspectingItem)}
        onClose={() => setConfirmChange(false)}
        onConfirm={submitChange}
        title="Confirm QC decision change"
        variant={usableAfter < usableNow ? 'danger' : 'primary'}
        confirmLabel="Change decision"
        loading={changeMutation.isPending}
        requireReason
        reasonLabel="Reason for the change (optional)"
        reasonValue={changeReason}
        onReasonChange={setChangeReason}
        message={
          inspectingItem ? (
            <>
              <div>
                {inspectingItem.item_code} on GRN {inspectingItem.grn_no}:{' '}
                <strong>{QC_STATUS_LABEL[inspectingItem.status] ?? inspectingItem.status}</strong> →{' '}
                <strong>{QC_STATUS_LABEL[decisionStatus] ?? decisionStatus}</strong>
              </div>
              <div style={{ marginTop: 6 }}>
                Usable stock from this line: {qty(usableNow)} → {qty(usableAfter)} {toShortUom(inspectingItem.uom_code)}
                {usableAfter !== usableNow && (usableAfter > usableNow ? ' (stock added)' : ' (stock taken out)')}
              </div>
            </>
          ) : ''
        }
      />

      <Modal
        open={Boolean(rtvItem)}
        onClose={() => setRtvItem(null)}
        title="Return Rejected Material to Vendor (RTV)"
        subtitle={rtvItem ? `${rtvItem.grn_no} · ${rtvItem.item_code} — ${rtvItem.item_name}` : ''}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRtvItem(null)}>Cancel</Button>
            <Button
              variant="primary"
              loading={rtvMutation.isPending}
              onClick={() => {
                if (!rtvItem) return;
                const val = Number(rtvQty || 0);
                if (val <= 0) { toast.error('Return quantity must be greater than zero.'); return; }
                rtvMutation.mutate({
                  id: rtvItem.id,
                  payload: { returnQty: val, rtvReference: rtvRef.trim(), notes: rtvNotes.trim() },
                });
              }}
            >
              Confirm RTV
            </Button>
          </>
        }
      >
        {rtvItem && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Rejected Qty: <strong>{qty(rtvItem.rejected_qty)}</strong> · Already Returned: <strong>{qty(rtvItem.returned_to_vendor_qty ?? 0)}</strong>.
              Recording RTV tracks supplier return without reducing usable stock (rejected qty was never added to usable stock).
            </div>
            <Field label={`Return Quantity (${toShortUom(rtvItem.uom_code)})`} required>
              <Input type="number" step="any" min="0" value={rtvQty} onChange={(e) => setRtvQty(e.target.value)} />
            </Field>
            <Field label="RTV / Debit Note / Challan Reference">
              <Input value={rtvRef} onChange={(e) => setRtvRef(e.target.value)} placeholder="Optional reference no…" />
            </Field>
            <Field label="Notes">
              <Textarea rows={2} value={rtvNotes} onChange={(e) => setRtvNotes(e.target.value)} placeholder="Optional return remarks…" />
            </Field>
          </div>
        )}
      </Modal>
        </>
      )}
    </>
  );
}
