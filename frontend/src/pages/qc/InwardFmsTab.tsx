import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2, Circle, Clock, AlertTriangle, XCircle, FileSpreadsheet,
  SlidersHorizontal, ChevronRight, Settings2,
} from 'lucide-react';
import { api, qs, downloadFile, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile } from '../../components/KpiCard';
import {
  Button, Badge, Modal, Field, Input, Textarea, Select, Card, CardBody,
} from '../../components/ui';
import { qty, formatDate, formatDateTime, count, toShortUom } from '../../lib/format';

export interface FmsRow {
  id: number;
  source_origin: 'ERP' | 'GOOGLE_SHEET';
  grn_no: string;
  grn_date: string | null;
  po_no: string;
  po_date: string | null;
  supplier_name: string;
  bill_no: string;
  item_code: string;
  item_name: string;
  material_type: string;
  order_qty: string;
  received_qty: string;
  uom_code: string;
  tc_availability: string;
  sample_submitted_at: string | null;
  sample_submitted_by_name: string;
  sample_received_by_qc_name: string;
  step2_status: string;
  tc_received_separately_at: string | null;
  tc_verification_status: string;
  tc_abnormality_desc: string;
  qc_inspected_at: string | null;
  inspection_report_url: string;
  qc_result: string;
  qc_accepted_qty: string;
  qc_rejected_qty: string;
  qc_hold_qty: string;
  abnormality_status: string;
  abnormality_desc: string;
  deviation_status: string;
  deviation_submitted_at: string | null;
  deviation_decided_at: string | null;
  deviation_reject_reason: string;
  deviation_doc_url: string;
  erp_final_status: string;
  erp_final_updated_at: string | null;
  erp_final_by_name: string;
  vehicle_status: string;
  vehicle_no: string;
  vehicle_expected_arrival_at: string | null;
  return_invoice_no: string;
  return_invoice_at: string | null;
  invoice_shared_to_store_status: string;
  material_returned_at: string | null;
  return_dispatch_status: string;
  returned_qty: string;
  return_challan_no: string;
  sample_retention_date: string | null;
  actual_disposal_date: string | null;
  disposal_status: string;
  disposal_remarks: string;
  current_step: number;
  pending_with_role: string;
  overall_status: string;
  is_overdue?: boolean;
  live_qc_status?: string;
  updated_at: string;
}

interface FmsMeta extends PageMeta {
  summary?: {
    totalAll: number;
    pendingCount: number;
    holdCount: number;
    rejectedCount: number;
    completedCount: number;
    overdueCount: number;
    byDepartment: Record<string, number>;
    retentionDays: number;
  };
}

interface FmsHistoryRow {
  id: number;
  step_no: number;
  action: string;
  actor_name: string;
  actor_role: string;
  remarks: string;
  created_at: string;
}

const STEP_META = [
  { step: 1, title: 'Store Inward & GRN + TC Check', dept: 'Store', optional: false },
  { step: 2, title: 'Submit Sample to QC', dept: 'Store -> SQD', optional: false },
  { step: 3, title: 'Test Certificate Verification', dept: 'Quality / SQD', optional: true },
  { step: 4, title: 'QC Sample Testing & Inspection', dept: 'Quality / SQD', optional: false },
  { step: 5, title: 'Abnormality Recording', dept: 'Quality / SQD', optional: true },
  { step: 6, title: 'Deviation Management', dept: 'SQD -> Quality Manager', optional: true },
  { step: 7, title: 'Final Material Status in ERP', dept: 'Quality / SQD', optional: false },
  { step: 8, title: 'Vehicle Arrangement for Rejected Material', dept: 'Purchase', optional: true },
  { step: 9, title: 'Return Invoice & Copy to Store', dept: 'Purchase / Accounts', optional: true },
  { step: 10, title: 'Material Return Dispatch to Supplier', dept: 'Store', optional: true },
  { step: 11, title: 'Sample Retention / Disposal', dept: 'Quality / SQD', optional: true },
] as const;

const ROLE_LABELS: Record<string, string> = {
  STORE: 'Store Team',
  QC: 'Quality / SQD',
  QUALITY_MANAGER: 'Quality Manager',
  PURCHASE: 'Purchase Team',
  ACCOUNTS: 'Accounts Team',
  COMPLETED: 'Completed',
};

function stepDone(r: FmsRow, step: number): 'done' | 'na' | 'hold' | 'rejected' | 'active' | 'pending' {
  switch (step) {
    case 1:
      return r.tc_availability && r.tc_availability !== 'PENDING' ? 'done' : 'active';
    case 2:
      return r.step2_status === 'COMPLETED' ? 'done' : r.step2_status === 'NOT_APPLICABLE' ? 'na' : r.current_step === 2 ? 'active' : 'pending';
    case 3:
      return r.tc_verification_status === 'NOT_APPLICABLE' ? 'na' : r.tc_verification_status !== 'PENDING' ? 'done' : r.current_step === 3 ? 'active' : 'pending';
    case 4:
      return r.qc_result === 'ACCEPTED' ? 'done' : r.qc_result === 'REJECTED' ? 'rejected' : r.qc_result === 'HOLD' ? 'hold' : r.qc_result === 'NOT_APPLICABLE' ? 'na' : r.current_step === 4 ? 'active' : 'pending';
    case 5:
      return r.abnormality_status === 'RECORDED' ? 'done' : r.abnormality_status === 'NOT_APPLICABLE' ? 'na' : r.current_step === 5 ? 'active' : 'pending';
    case 6:
      return r.deviation_status === 'APPROVED' ? 'done' : r.deviation_status === 'REJECTED' ? 'rejected' : r.deviation_status === 'NOT_APPLICABLE' ? 'na' : r.current_step === 6 ? 'active' : 'pending';
    case 7:
      return r.erp_final_status === 'ACCEPT' ? 'done' : r.erp_final_status === 'REJECT' ? 'rejected' : r.erp_final_status === 'HOLD' ? 'hold' : r.current_step === 7 ? 'active' : 'pending';
    case 8:
      return r.erp_final_status !== 'REJECT' ? 'na' : r.vehicle_status === 'ARRANGED' ? 'done' : r.vehicle_status === 'NOT_APPLICABLE' ? 'na' : r.current_step === 8 ? 'active' : 'pending';
    case 9:
      return r.erp_final_status !== 'REJECT' ? 'na' : r.invoice_shared_to_store_status === 'SHARED' ? 'done' : r.invoice_shared_to_store_status === 'NOT_APPLICABLE' ? 'na' : r.current_step === 9 ? 'active' : 'pending';
    case 10:
      return r.erp_final_status !== 'REJECT' ? 'na' : r.return_dispatch_status === 'RETURNED' ? 'done' : r.return_dispatch_status === 'NOT_APPLICABLE' ? 'na' : r.current_step === 10 ? 'active' : 'pending';
    case 11:
      return r.disposal_status === 'DISPOSED' ? 'done' : r.disposal_status === 'NOT_APPLICABLE' ? 'na' : r.current_step === 11 ? 'active' : 'pending';
    default:
      return 'pending';
  }
}

export function InwardFmsTab() {
  const { canAny } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();

  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'PENDING' | 'HOLD' | 'REJECTED' | 'OVERDUE' | 'COMPLETED'>('ALL');
  const [roleFilter, setRoleFilter] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [openId, setOpenId] = useState<number | null>(null);
  const [activeEditStep, setActiveEditStep] = useState<number | null>(null);
  const [formState, setFormState] = useState<Record<string, string>>({});
  const [exporting, setExporting] = useState(false);
  const [retentionEditOpen, setRetentionEditOpen] = useState(false);
  const [retentionInput, setRetentionInput] = useState('90');

  const queryParams = {
    page,
    pageSize: 25,
    status: statusFilter,
    pendingWithRole: roleFilter !== 'ALL' ? roleFilter : undefined,
    search: search.trim() || undefined,
  };

  const { data, isLoading } = useQuery({
    queryKey: ['qc-fms', queryParams],
    queryFn: () => api.getWithMeta<FmsRow[], FmsMeta>(`/qc/fms${qs(queryParams)}`),
  });

  const detailQuery = useQuery({
    queryKey: ['qc-fms-detail', openId],
    enabled: openId != null,
    queryFn: () => api.get<{
      record: FmsRow;
      history: FmsHistoryRow[];
      allowedSteps: Record<number, boolean>;
    }>(`/qc/fms/${openId}`),
  });

  const stepMutation = useMutation({
    mutationFn: ({ id, stepNo, payload }: { id: number; stepNo: number; payload: Record<string, unknown> }) =>
      api.post<{ message: string }>(`/qc/fms/${id}/step/${stepNo}`, payload),
    onSuccess: (res) => {
      toast.success('Step updated', res.message);
      setActiveEditStep(null);
      setFormState({});
      void queryClient.invalidateQueries({ queryKey: ['qc-fms'] });
      void queryClient.invalidateQueries({ queryKey: ['qc-fms-detail', openId] });
      void queryClient.invalidateQueries({ queryKey: ['qc-inspections'] });
      void queryClient.invalidateQueries({ queryKey: ['qc-logbook'] });
    },
    onError: (err) => toast.fromError(err, 'Failed to update workflow step'),
  });

  const retentionMutation = useMutation({
    mutationFn: (days: number) => api.put<{ message: string }>('/qc/fms/config', { sampleRetentionDays: days }),
    onSuccess: (res) => {
      toast.success('Retention updated', res.message);
      setRetentionEditOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['qc-fms'] });
    },
    onError: (err) => toast.fromError(err, 'Failed to update retention setting'),
  });

  const handleExport = async () => {
    setExporting(true);
    try {
      await downloadFile(
        `/qc/fms/export${qs({ ...queryParams, page: undefined, pageSize: undefined })}`,
        `Inward-Material-FMS-${new Date().toISOString().slice(0, 10)}.xlsx`,
      );
      toast.success('Excel exported');
    } catch (err) {
      toast.fromError(err, 'Failed to export Inward FMS Excel');
    } finally {
      setExporting(false);
    }
  };

  const summary = data?.meta?.summary;
  const canConfig = canAny('qc.approve', 'qc.adjust', 'system.admin');

  const columns: Column<FmsRow>[] = [
    {
      key: 'grn_no',
      header: 'GRN & PO No',
      width: '165px',
      render: (r) => (
        <div>
          <div className="cell-code font-medium">{r.grn_no || '—'}</div>
          <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
            PO: {r.po_no || '—'} {r.grn_date ? `· ${formatDate(r.grn_date)}` : ''}
          </div>
        </div>
      ),
    },
    {
      key: 'item',
      header: 'Supplier & Item',
      render: (r) => (
        <div>
          <span className="cell-code" style={{ fontSize: 'var(--text-xs)' }}>{r.item_code}</span>
          <div className="cell-strong">{r.item_name}</div>
          <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{r.supplier_name}</div>
        </div>
      ),
    },
    {
      key: 'received_qty',
      header: 'Received Qty',
      align: 'right',
      render: (r) => (
        <div className="num">
          <div className="cell-strong">{qty(r.received_qty)} {toShortUom(r.uom_code)}</div>
          {(Number(r.qc_accepted_qty) > 0 || Number(r.qc_rejected_qty) > 0) && (
            <div style={{ fontSize: 'var(--text-2xs)' }}>
              <span style={{ color: 'var(--success-600)' }}>{qty(r.qc_accepted_qty)} OK</span>
              {Number(r.qc_rejected_qty) > 0 && (
                <span style={{ color: 'var(--danger-600)', marginLeft: 4 }}>· {qty(r.qc_rejected_qty)} Rej</span>
              )}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'qc_result',
      header: 'QC Status',
      align: 'center',
      render: (r) => {
        if (r.erp_final_status === 'ACCEPT' || r.qc_result === 'ACCEPTED') return <Badge tone="success">Accepted</Badge>;
        if (r.erp_final_status === 'REJECT' || r.qc_result === 'REJECTED') return <Badge tone="danger">Rejected</Badge>;
        if (r.erp_final_status === 'HOLD' || r.qc_result === 'HOLD') return <Badge tone="warning">Hold</Badge>;
        return <Badge tone="neutral">Pending QC</Badge>;
      },
    },
    {
      key: 'current_step',
      header: 'Current Process Step',
      render: (r) => {
        const meta = STEP_META.find((m) => m.step === r.current_step);
        return (
          <div>
            <div className="row" style={{ gap: 6 }}>
              <Badge tone={r.overall_status === 'COMPLETED' ? 'success' : r.is_overdue ? 'danger' : 'info'}>
                Step {String(r.current_step).padStart(2, '0')} / 11
              </Badge>
              {r.is_overdue && <Badge tone="danger">Overdue</Badge>}
            </div>
            <div style={{ fontSize: 'var(--text-xs)', marginTop: 2 }}>{meta?.title ?? ''}</div>
          </div>
        );
      },
    },
    {
      key: 'pending_with_role',
      header: 'Pending With',
      render: (r) => (
        <Badge tone={r.pending_with_role === 'COMPLETED' ? 'success' : 'warning'}>
          {ROLE_LABELS[r.pending_with_role] ?? r.pending_with_role}
        </Badge>
      ),
    },
    {
      key: 'updated_at',
      header: 'Last Updated',
      render: (r) => (
        <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
          {r.updated_at ? formatDate(r.updated_at) : '—'}
        </span>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      align: 'right',
      locked: true,
      render: (r) => (
        <Button
          size="sm"
          variant={r.overall_status === 'COMPLETED' ? 'secondary' : 'primary'}
          icon={<ChevronRight size={14} />}
          onClick={() => {
            setOpenId(r.id);
            setActiveEditStep(r.overall_status === 'COMPLETED' ? null : r.current_step);
            setFormState({
              acceptedQty: String(r.received_qty ?? '0'),
              rejectedQty: '0',
              tcAvailability: r.tc_availability === 'PENDING' ? 'RECEIVED' : r.tc_availability,
            });
          }}
        >
          {r.overall_status === 'COMPLETED' ? 'History' : 'Update Step'}
        </Button>
      ),
    },
  ];

  const rec = detailQuery.data?.record;
  const allowed = detailQuery.data?.allowedSteps ?? {};

  const submitStepAction = (stepNo: number, notApplicable = false) => {
    if (!rec) return;
    const payload: Record<string, unknown> = { notApplicable };
    if (!notApplicable) {
      if (stepNo === 1) payload.tcAvailability = formState.tcAvailability || 'RECEIVED';
      if (stepNo === 2) {
        payload.sampleSubmittedByName = formState.sampleSubmittedByName || '';
        payload.sampleReceivedByQcName = formState.sampleReceivedByQcName || '';
      }
      if (stepNo === 3) {
        payload.tcVerificationStatus = formState.tcVerificationStatus || 'ACCEPTED';
        payload.tcAbnormalityDesc = formState.tcAbnormalityDesc || '';
      }
      if (stepNo === 4) {
        payload.qcResult = formState.qcResult || 'ACCEPTED';
        payload.acceptedQty = Number(formState.acceptedQty ?? rec.received_qty);
        payload.rejectedQty = Number(formState.rejectedQty ?? 0);
        payload.inspectionReportUrl = formState.inspectionReportUrl || '';
      }
      if (stepNo === 5) payload.abnormalityDesc = formState.abnormalityDesc || '';
      if (stepNo === 6) {
        payload.deviationStatus = formState.deviationStatus || 'SUBMITTED';
        payload.deviationRejectReason = formState.deviationRejectReason || '';
        payload.deviationDocUrl = formState.deviationDocUrl || '';
      }
      if (stepNo === 7) {
        payload.erpFinalStatus = formState.erpFinalStatus || 'ACCEPT';
        payload.acceptedQty = Number(formState.acceptedQty ?? (payload.erpFinalStatus === 'ACCEPT' ? rec.received_qty : 0));
        payload.rejectedQty = Number(formState.rejectedQty ?? (payload.erpFinalStatus === 'REJECT' ? rec.received_qty : 0));
      }
      if (stepNo === 8) {
        payload.vehicleStatus = formState.vehicleStatus || 'ARRANGED';
        payload.vehicleNo = formState.vehicleNo || '';
        payload.vehicleExpectedArrivalAt = formState.vehicleExpectedArrivalAt || undefined;
      }
      if (stepNo === 9) {
        payload.returnInvoiceNo = formState.returnInvoiceNo || '';
        payload.invoiceSharedToStoreStatus = formState.invoiceSharedToStoreStatus || 'SHARED';
      }
      if (stepNo === 10) {
        payload.returnDispatchStatus = formState.returnDispatchStatus || 'RETURNED';
        payload.returnedQty = Number(formState.returnedQty ?? rec.qc_rejected_qty ?? 0);
        payload.returnChallanNo = formState.returnChallanNo || '';
      }
      if (stepNo === 11) {
        payload.disposalStatus = formState.disposalStatus || 'DISPOSED';
        payload.actualDisposalDate = formState.actualDisposalDate || new Date().toISOString().slice(0, 10);
        payload.disposalRemarks = formState.disposalRemarks || '';
      }
    }
    if (formState.remarks) payload.remarks = formState.remarks;
    stepMutation.mutate({ id: rec.id, stepNo, payload });
  };

  return (
    <>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))',
          gap: 'var(--sp-3)',
          marginBottom: 'var(--sp-4)',
        }}
      >
        <StatTile label="Total Inward Records" value={count(summary?.totalAll ?? 0)} />
        <StatTile label="Pending Workflow" value={count(summary?.pendingCount ?? 0)} tone="warning" />
        <StatTile label="On Hold" value={count(summary?.holdCount ?? 0)} tone="default" />
        <StatTile label="Rejected (RTV Flow)" value={count(summary?.rejectedCount ?? 0)} tone="danger" />
        <StatTile label="Overdue SLA" value={count(summary?.overdueCount ?? 0)} tone="danger" />
        <StatTile label="Completed" value={count(summary?.completedCount ?? 0)} tone="success" />
      </div>

      {summary?.byDepartment && Object.keys(summary.byDepartment).length > 0 && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <SlidersHorizontal size={12} /> Pending by Dept:
          </span>
          {Object.entries(summary.byDepartment).map(([dept, n]) => (
            <button
              key={dept}
              type="button"
              onClick={() => { setRoleFilter(roleFilter === dept ? 'ALL' : dept); setPage(1); }}
              style={{
                padding: '3px 10px',
                borderRadius: 999,
                fontSize: 'var(--text-xs)',
                border: '1px solid var(--border)',
                cursor: 'pointer',
                background: roleFilter === dept ? 'var(--primary-600)' : 'var(--bg-surface)',
                color: roleFilter === dept ? '#fff' : 'var(--ink-700)',
              }}
            >
              {ROLE_LABELS[dept] ?? dept}: <strong>{n}</strong>
            </button>
          ))}
        </div>
      )}

      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardBody style={{ padding: 'var(--sp-3)' }}>
          <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div style={{ flex: '1 1 220px' }}>
              <label style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', display: 'block', marginBottom: 4 }}>Search GRN / PO / Item / Supplier</label>
              <Input
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                placeholder="Search GRN no, PO no, item, bill no, supplier..."
              />
            </div>
            <div style={{ width: 170 }}>
              <label style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', display: 'block', marginBottom: 4 }}>Workflow Status</label>
              <Select value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value as typeof statusFilter); setPage(1); }}>
                <option value="ALL">All Statuses</option>
                <option value="PENDING">Pending / Active</option>
                <option value="HOLD">On Hold</option>
                <option value="REJECTED">Rejected (Return Flow)</option>
                <option value="OVERDUE">Overdue SLA</option>
                <option value="COMPLETED">Completed</option>
              </Select>
            </div>
            <div style={{ width: 170 }}>
              <label style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', display: 'block', marginBottom: 4 }}>Pending With</label>
              <Select value={roleFilter} onChange={(e) => { setRoleFilter(e.target.value); setPage(1); }}>
                <option value="ALL">All Departments</option>
                <option value="STORE">Store Team</option>
                <option value="QC">Quality / SQD</option>
                <option value="QUALITY_MANAGER">Quality Manager</option>
                <option value="PURCHASE">Purchase Team</option>
                <option value="ACCOUNTS">Accounts Team</option>
                <option value="COMPLETED">Completed</option>
              </Select>
            </div>
            <div className="row" style={{ gap: 'var(--sp-2)' }}>
              {canConfig && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Settings2 size={14} />}
                  onClick={() => {
                    setRetentionInput(String(summary?.retentionDays ?? 90));
                    setRetentionEditOpen(true);
                  }}
                >
                  Retention ({summary?.retentionDays ?? 90}d)
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                icon={<FileSpreadsheet size={14} />}
                loading={exporting}
                onClick={handleExport}
              >
                Export Excel
              </Button>
            </div>
          </div>
        </CardBody>
      </Card>

      <DataTable
        rows={data?.data ?? []}
        columns={columns}
        rowKey={(r) => r.id}
        loading={isLoading}
        meta={data?.meta}
        onPageChange={setPage}
        onRowClick={(r) => {
          setOpenId(r.id);
          setActiveEditStep(r.overall_status === 'COMPLETED' ? null : r.current_step);
          setFormState({ acceptedQty: String(r.received_qty ?? '0'), rejectedQty: '0' });
        }}
        emptyTitle="No Inward FMS records found"
        emptyMessage="Posted GRNs for QC-required materials automatically create an 11-step Inward Material FMS record here."
      />

      {/* ── Step-by-Step Progress Timeline Modal ──────────────────────────────── */}
      <Modal
        open={openId != null}
        onClose={() => { setOpenId(null); setActiveEditStep(null); }}
        title={rec ? `Inward Material Timeline · GRN ${rec.grn_no} (${rec.item_code})` : 'Loading Timeline...'}
        size="lg"
      >
        {detailQuery.isLoading ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>Loading workflow steps...</div>
        ) : rec ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
            <div style={{ padding: '10px 14px', borderRadius: 8, background: 'var(--bg-subtle)', fontSize: 'var(--text-xs)' }}>
              <div>
                <strong>{rec.item_code}</strong> — {rec.item_name} · Supplier: <strong>{rec.supplier_name}</strong>
              </div>
              <div style={{ marginTop: 4 }}>
                PO: <strong>{rec.po_no || '—'}</strong> · Received: <strong>{qty(rec.received_qty)} {toShortUom(rec.uom_code)}</strong> ·{' '}
                Current Pending With: <Badge tone="warning">{ROLE_LABELS[rec.pending_with_role] ?? rec.pending_with_role}</Badge>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {STEP_META.map((s) => {
                const st = stepDone(rec, s.step);
                const isEditing = activeEditStep === s.step;
                const userCanAct = Boolean(allowed[s.step]);
                return (
                  <div
                    key={s.step}
                    style={{
                      border: isEditing ? '1.5px solid var(--primary-500)' : '1px solid var(--border)',
                      borderRadius: 8,
                      padding: '10px 12px',
                      background: st === 'na' ? 'var(--bg-subtle)' : 'var(--bg-surface)',
                    }}
                  >
                    <div className="row" style={{ gap: 10, justifyContent: 'space-between', alignItems: 'center' }}>
                      <div className="row" style={{ gap: 8 }}>
                        {st === 'done' && <CheckCircle2 size={16} color="var(--success-600)" />}
                        {st === 'rejected' && <XCircle size={16} color="var(--danger-600)" />}
                        {st === 'hold' && <AlertTriangle size={16} color="var(--warning-600)" />}
                        {st === 'active' && <Clock size={16} color="var(--primary-600)" />}
                        {(st === 'pending' || st === 'na') && <Circle size={15} color="var(--text-faint)" />}
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>
                            Step {String(s.step).padStart(2, '0')} — {s.title}
                          </div>
                          <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
                            Responsible: {s.dept}
                            {s.step === 1 && rec.tc_availability ? ` · TC: ${rec.tc_availability}` : ''}
                            {s.step === 2 && rec.sample_submitted_at ? ` · Submitted: ${formatDateTime(rec.sample_submitted_at)}` : ''}
                            {s.step === 3 && rec.tc_verification_status !== 'PENDING' ? ` · TC Verif: ${rec.tc_verification_status}` : ''}
                            {s.step === 4 && rec.qc_result !== 'PENDING' ? ` · Result: ${rec.qc_result} (Accept ${qty(rec.qc_accepted_qty)}, Rej ${qty(rec.qc_rejected_qty)})` : ''}
                            {s.step === 5 && rec.abnormality_desc ? ` · ${rec.abnormality_desc}` : ''}
                            {s.step === 6 && rec.deviation_status !== 'PENDING' ? ` · Deviation: ${rec.deviation_status}` : ''}
                            {s.step === 7 && rec.erp_final_status !== 'PENDING' ? ` · ERP Final: ${rec.erp_final_status}` : ''}
                            {s.step === 8 && rec.vehicle_no ? ` · Vehicle: ${rec.vehicle_no} (${rec.vehicle_status})` : ''}
                            {s.step === 9 && rec.return_invoice_no ? ` · Return Inv: ${rec.return_invoice_no}` : ''}
                            {s.step === 10 && rec.return_dispatch_status === 'RETURNED' ? ` · Returned: ${qty(rec.returned_qty)} (${rec.return_challan_no || 'dispatched'})` : ''}
                            {s.step === 11 && rec.sample_retention_date ? ` · Retain Until: ${formatDate(rec.sample_retention_date)}${rec.actual_disposal_date ? ` · Disposed: ${formatDate(rec.actual_disposal_date)}` : ''}` : ''}
                          </div>
                        </div>
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        {st === 'na' && <Badge tone="neutral">Not Applicable</Badge>}
                        {userCanAct && !isEditing && (
                          <Button
                            size="sm"
                            variant={s.step === rec.current_step ? 'primary' : 'ghost'}
                            onClick={() => { setActiveEditStep(s.step); setFormState({}); }}
                          >
                            {s.step === rec.current_step ? 'Take Action' : 'Edit'}
                          </Button>
                        )}
                      </div>
                    </div>

                    {isEditing && userCanAct && (
                      <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                        {s.step === 1 && (
                          <Field label="Test Certificate (TC) Availability">
                            <Select value={formState.tcAvailability || rec.tc_availability || 'RECEIVED'} onChange={(e) => setFormState({ ...formState, tcAvailability: e.target.value })}>
                              <option value="RECEIVED">RECEIVED (With Material)</option>
                              <option value="NOT RECEIVED">NOT RECEIVED</option>
                              <option value="NOT APPLICABLE">NOT APPLICABLE</option>
                            </Select>
                          </Field>
                        )}
                        {s.step === 2 && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <Field label="Submitted By (Store)">
                              <Input value={formState.sampleSubmittedByName ?? ''} onChange={(e) => setFormState({ ...formState, sampleSubmittedByName: e.target.value })} placeholder="Auto-filled from login" />
                            </Field>
                            <Field label="Received By (QC Engineer)">
                              <Input value={formState.sampleReceivedByQcName ?? ''} onChange={(e) => setFormState({ ...formState, sampleReceivedByQcName: e.target.value })} placeholder="SQD Engineer name" />
                            </Field>
                          </div>
                        )}
                        {s.step === 3 && (
                          <>
                            <Field label="TC Verification Status">
                              <Select value={formState.tcVerificationStatus || 'ACCEPTED'} onChange={(e) => setFormState({ ...formState, tcVerificationStatus: e.target.value })}>
                                <option value="ACCEPTED">Accepted</option>
                                <option value="REJECTED">Rejected</option>
                                <option value="NOT_APPLICABLE">Not Applicable</option>
                              </Select>
                            </Field>
                            <Field label="TC Abnormality / Remarks (optional)">
                              <Input value={formState.tcAbnormalityDesc ?? ''} onChange={(e) => setFormState({ ...formState, tcAbnormalityDesc: e.target.value })} />
                            </Field>
                          </>
                        )}
                        {s.step === 4 && (
                          <>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                              <Field label="Inspection Result">
                                <Select value={formState.qcResult || 'ACCEPTED'} onChange={(e) => setFormState({ ...formState, qcResult: e.target.value })}>
                                  <option value="ACCEPTED">Accepted</option>
                                  <option value="REJECTED">Rejected</option>
                                  <option value="HOLD">Hold</option>
                                </Select>
                              </Field>
                              <Field label="Accepted Qty">
                                <Input type="number" step="any" value={formState.acceptedQty ?? rec.received_qty} onChange={(e) => setFormState({ ...formState, acceptedQty: e.target.value })} />
                              </Field>
                              <Field label="Rejected Qty">
                                <Input type="number" step="any" value={formState.rejectedQty ?? '0'} onChange={(e) => setFormState({ ...formState, rejectedQty: e.target.value })} />
                              </Field>
                            </div>
                            <Field label="Inspection Report Link (optional)">
                              <Input value={formState.inspectionReportUrl ?? ''} onChange={(e) => setFormState({ ...formState, inspectionReportUrl: e.target.value })} placeholder="https://..." />
                            </Field>
                          </>
                        )}
                        {s.step === 5 && (
                          <Field label="Abnormality / Defect Description">
                            <Textarea value={formState.abnormalityDesc ?? ''} onChange={(e) => setFormState({ ...formState, abnormalityDesc: e.target.value })} rows={2} />
                          </Field>
                        )}
                        {s.step === 6 && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <Field label="Deviation Status">
                              <Select value={formState.deviationStatus || 'SUBMITTED'} onChange={(e) => setFormState({ ...formState, deviationStatus: e.target.value })}>
                                <option value="SUBMITTED">Submitted to Quality Manager</option>
                                <option value="APPROVED">Approved on Deviation</option>
                                <option value="REJECTED">Rejected</option>
                                <option value="NOT_APPLICABLE">Not Applicable</option>
                              </Select>
                            </Field>
                            <Field label="Rejection Reason / Notes (optional)">
                              <Input value={formState.deviationRejectReason ?? ''} onChange={(e) => setFormState({ ...formState, deviationRejectReason: e.target.value })} />
                            </Field>
                          </div>
                        )}
                        {s.step === 7 && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                            <Field label="Final Material Status in ERP">
                              <Select
                                value={formState.erpFinalStatus || 'ACCEPT'}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setFormState({
                                    ...formState,
                                    erpFinalStatus: v,
                                    acceptedQty: v === 'ACCEPT' ? rec.received_qty : '0',
                                    rejectedQty: v === 'REJECT' ? rec.received_qty : '0',
                                  });
                                }}
                              >
                                <option value="ACCEPT">ACCEPT (Release to Usable Stock)</option>
                                <option value="HOLD">HOLD (Isolate & Return to Pending PO)</option>
                                <option value="REJECT">REJECT (Return to Pending PO & RTV)</option>
                              </Select>
                            </Field>
                            <Field label="Accepted Qty">
                              <Input type="number" step="any" value={formState.acceptedQty ?? rec.received_qty} onChange={(e) => setFormState({ ...formState, acceptedQty: e.target.value })} />
                            </Field>
                            <Field label="Rejected Qty">
                              <Input type="number" step="any" value={formState.rejectedQty ?? '0'} onChange={(e) => setFormState({ ...formState, rejectedQty: e.target.value })} />
                            </Field>
                          </div>
                        )}
                        {s.step === 8 && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <Field label="Vehicle Arrangement Status">
                              <Select value={formState.vehicleStatus || 'ARRANGED'} onChange={(e) => setFormState({ ...formState, vehicleStatus: e.target.value })}>
                                <option value="PENDING">Pending</option>
                                <option value="ARRANGED">Arranged</option>
                              </Select>
                            </Field>
                            <Field label="Vehicle Number">
                              <Input value={formState.vehicleNo ?? ''} onChange={(e) => setFormState({ ...formState, vehicleNo: e.target.value })} placeholder="GJ38TA..." />
                            </Field>
                          </div>
                        )}
                        {s.step === 9 && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <Field label="Return Invoice No">
                              <Input value={formState.returnInvoiceNo ?? ''} onChange={(e) => setFormState({ ...formState, returnInvoiceNo: e.target.value })} placeholder="ZR/26-27/..." />
                            </Field>
                            <Field label="Invoice Copy Shared with Store?">
                              <Select value={formState.invoiceSharedToStoreStatus || 'SHARED'} onChange={(e) => setFormState({ ...formState, invoiceSharedToStoreStatus: e.target.value })}>
                                <option value="PENDING">Pending</option>
                                <option value="SHARED">Shared by Accounts</option>
                              </Select>
                            </Field>
                          </div>
                        )}
                        {s.step === 10 && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <Field label="Return Challan / Dispatch Reference">
                              <Input value={formState.returnChallanNo ?? ''} onChange={(e) => setFormState({ ...formState, returnChallanNo: e.target.value })} placeholder="Challan no..." />
                            </Field>
                            <Field label="Returned Qty">
                              <Input type="number" step="any" value={formState.returnedQty ?? rec.qc_rejected_qty} onChange={(e) => setFormState({ ...formState, returnedQty: e.target.value })} />
                            </Field>
                          </div>
                        )}
                        {s.step === 11 && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <Field label="Disposal Status">
                              <Select value={formState.disposalStatus || 'DISPOSED'} onChange={(e) => setFormState({ ...formState, disposalStatus: e.target.value })}>
                                <option value="RETAINED">Retained in Sample Room</option>
                                <option value="DISPOSED">Disposed</option>
                              </Select>
                            </Field>
                            <Field label="Actual Disposal Date">
                              <Input type="date" value={formState.actualDisposalDate ?? new Date().toISOString().slice(0, 10)} onChange={(e) => setFormState({ ...formState, actualDisposalDate: e.target.value })} />
                            </Field>
                          </div>
                        )}

                        <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                          {s.optional && (
                            <Button
                              size="sm"
                              variant="ghost"
                              loading={stepMutation.isPending}
                              onClick={() => submitStepAction(s.step, true)}
                            >
                              Mark Not Applicable
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="primary"
                            loading={stepMutation.isPending}
                            onClick={() => submitStepAction(s.step, false)}
                          >
                            Save Step {String(s.step).padStart(2, '0')}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {detailQuery.data?.history && detailQuery.data.history.length > 0 && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                <strong>Recent Activity:</strong>
                {detailQuery.data.history.slice(0, 5).map((h) => (
                  <div key={h.id}>
                    Step {h.step_no} · {h.action} · {h.actor_name || 'System'} · {formatDateTime(h.created_at)}
                    {h.remarks ? ` (${h.remarks})` : ''}
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </Modal>

      {/* ── Retention period config modal ─────────────────────────────────────── */}
      <Modal
        open={retentionEditOpen}
        onClose={() => setRetentionEditOpen(false)}
        title="Configure Sample Retention Period"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRetentionEditOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              loading={retentionMutation.isPending}
              onClick={() => retentionMutation.mutate(Number(retentionInput || 90))}
            >
              Save
            </Button>
          </>
        }
      >
        <Field label="Default Sample Retention Period (Days)" hint="Default 90 days (3 months) after final QC decision.">
          <Input type="number" min={1} max={3650} value={retentionInput} onChange={(e) => setRetentionInput(e.target.value)} />
        </Field>
      </Modal>
    </>
  );
}
