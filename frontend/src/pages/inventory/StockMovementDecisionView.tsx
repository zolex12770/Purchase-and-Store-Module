/**
 * Stock Movement & Decision Management Workspace
 *
 * Implements:
 * - Ageing calculations from real inventory ledger movements vs unverified source sheet records
 * - Complete decision lifecycle: Keep in Stock, Booked in Open Order, Use / Consume / Transfer,
 *   Scrap Proposal (stock untouched), Review Required, Pending
 * - Demand reservation tracking with linked SO and booked quantity validation
 * - Excel export matching source spreadsheet column conventions (including duplicate Live stock Qty)
 * - Controlled decision import with preview, dry-run, conflict detection and stale overwrite protection
 * - Audit history timeline for all decision changes
 *
 * Setting and importing decisions needs inventory.adjust; approving or rejecting a scrap proposal
 * needs system.admin. The server enforces both; the buttons only follow them.
 */
import { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeftRight, Download, Upload, RefreshCw, FileSpreadsheet, History,
  Edit3, ChevronDown, Search, ExternalLink, CheckCircle2, XCircle,
} from 'lucide-react';
import { api, qs, uploadFile } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useDownload } from '../../lib/useDownload';
import { useToast } from '../../components/Toast';
import {
  Button, Card, CardBody, Badge, Modal, Field, Banner, ConfirmDialog,
  Input, Select, Textarea, LoadingBlock, EmptyState, ErrorState,
} from '../../components/ui';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile } from '../../components/KpiCard';
import { qty, money, formatDate, formatDateTime, today } from '../../lib/format';
import { categoryIdentity, movementMeta } from '../../lib/status';
import {
  ageSource, approvalNote, awaitsScrapApproval, decisionRequest, exportPath, historyAction,
  importCommitBody, importOutcome, importProblems, initialDecisionForm, scrapVerdictBody,
  type DecisionStatus, type ImportPreview, type ImportResult,
} from './movementDecision';

/* ── Types ─────────────────────────────────────────────────────────────────── */

export interface MovementDecisionRow {
  record_id: number;
  item_id: number;
  item_code: string;
  item_description: string;
  category: 'RM' | 'FG' | 'TRADING' | 'WIP' | 'GENERAL';
  series: string;
  primary_uom: string;
  live_stock_qty: string | number;
  live_stock_kg: string | number;
  valuation_rate: string | number;
  stock_valuation: string | number;
  last_movement_date: string | null;
  last_movement_type: string | null;
  last_movement_qty: string | number | null;
  last_movement_direction: 'IN' | 'OUT' | null;
  ledger_age_days: number | null;
  source_stock_present_days: number | null;
  age_days: number;
  age_weeks: number;
  age_months: number;
  ageing_verification_status: 'LEDGER_VERIFIED' | 'SOURCE_UNVERIFIED' | 'NO_HISTORY';
  movement_status: 'FAST' | 'NORMAL' | 'SLOW' | 'NON_MOVING' | 'NO_HISTORY';
  decision_id: number | null;
  decision_status: DecisionStatus;
  review_week: string;
  plan_date: string | null;
  actual_decision_date: string | null;
  linked_so_no: string;
  booked_qty: string | number;
  demand_status: 'BOOKED' | 'UNBOOKED';
  remarks: string;
  decision_owner_name: string;
  approval_status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'NOT_REQUIRED';
  approved_by_name: string | null;
  approved_at: string | null;
  decision_updated_at: string | null;
}

export interface SummaryKpis {
  totalItems: number;
  totalValuation: number;
  totalLiveStockQty: number;
  totalLiveStockKg: number;
  ageBands: {
    band30Plus: number;
    band60Plus: number;
    band90Plus: number;
    band120Plus: number;
    band180Plus: number;
    band365Plus: number;
  };
  decisions: {
    pending: number;
    keepInStock: number;
    bookedInOrder: number;
    consumeTransfer: number;
    scrapProposal: number;
    reviewRequired: number;
  };
  demand: {
    bookedItemsCount: number;
    totalBookedQty: number;
    unbookedItemsCount: number;
  };
  movementStatuses: {
    fast: number;
    normal: number;
    slow: number;
    nonMoving: number;
    noHistory: number;
  };
  categories: {
    RM: number;
    FG: number;
    TRADING: number;
    WIP: number;
    GENERAL: number;
  };
}

export interface DecisionAuditRow {
  id: number;
  decision_id: number;
  item_code: string;
  category: string;
  previous_status: string | null;
  new_status: string;
  previous_remarks: string | null;
  new_remarks: string | null;
  previous_so_no: string | null;
  new_so_no: string | null;
  previous_booked_qty: string | number | null;
  new_booked_qty: string | number | null;
  previous_plan_date: string | null;
  new_plan_date: string | null;
  action_type: string;
  reason: string | null;
  changed_by_name: string | null;
  created_at: string;
}

/* ── Constants & Helpers ───────────────────────────────────────────────────── */

const DECISION_META: Record<string, { label: string; tone: 'success' | 'warning' | 'info' | 'danger' | 'neutral' }> = {
  PENDING: { label: 'Pending Review', tone: 'neutral' },
  KEEP_IN_STOCK: { label: 'Keep in Stock', tone: 'success' },
  BOOKED_IN_ORDER: { label: 'Booked in Open Order', tone: 'info' },
  CONSUME_TRANSFER: { label: 'Use / Consume / Transfer', tone: 'warning' },
  SCRAP_PROPOSAL: { label: 'Scrap Proposal', tone: 'danger' },
  REVIEW_REQUIRED: { label: 'Review Required', tone: 'warning' },
};

const MOVEMENT_META: Record<string, { label: string; tone: 'success' | 'info' | 'warning' | 'danger' | 'neutral' }> = {
  FAST: { label: 'Fast Moving (≤30d)', tone: 'success' },
  NORMAL: { label: 'Normal (31–90d)', tone: 'info' },
  SLOW: { label: 'Slow (91–180d)', tone: 'warning' },
  NON_MOVING: { label: 'Non-Moving (>180d)', tone: 'danger' },
  NO_HISTORY: { label: 'No Ledger History', tone: 'neutral' },
};

const CATEGORY_TONES: Record<string, 'neutral' | 'success' | 'warning' | 'info'> = {
  GENERAL: 'neutral',
  RM: 'info',
  FG: 'success',
  TRADING: 'warning',
  WIP: 'neutral',
};

/* ── Component ─────────────────────────────────────────────────────────────── */

export function StockMovementDecisionView({ onSelectCategory }: { onSelectCategory?: (cat: string) => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const download = useDownload();
  const canDecide = can('inventory.adjust');
  const canApproveScrap = can('system.admin');

  // Filter States
  const [category, setCategory] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [series, setSeries] = useState('');
  const [ageBand, setAgeBand] = useState<string>('ALL');
  const [minDays, setMinDays] = useState<string>('');
  const [maxDays, setMaxDays] = useState<string>('');
  const [movementStatus, setMovementStatus] = useState<string>('ALL');
  const [demandStatus, setDemandStatus] = useState<string>('ALL');
  const [decisionStatus, setDecisionStatus] = useState<string>('ALL');
  const [approvalStatus, setApprovalStatus] = useState<string>('ALL');
  const [week, setWeek] = useState('');
  const [month, setMonth] = useState('');
  // Today in India: toISOString() gave yesterday's date before 05:30 IST.
  const [asOfDate, setAsOfDate] = useState<string>(today());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [sortBy, setSortBy] = useState('age_days');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // Modal States
  const [editingRow, setEditingRow] = useState<MovementDecisionRow | null>(null);
  const [auditingRow, setAuditingRow] = useState<MovementDecisionRow | null>(null);
  const [isExportOpen, setIsExportOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);

  // Edit Form Fields
  const [editDecision, setEditDecision] = useState<DecisionStatus | ''>('');
  const [editLinkedSo, setEditLinkedSo] = useState('');
  const [editBookedQty, setEditBookedQty] = useState('');
  const [editReviewWeek, setEditReviewWeek] = useState('');
  const [editPlanDate, setEditPlanDate] = useState('');
  const [editActualDate, setEditActualDate] = useState('');
  const [editRemarks, setEditRemarks] = useState('');
  const [editReason, setEditReason] = useState('');

  // Controlled Import States
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importPreviewData, setImportPreviewData] = useState<ImportPreview | null>(null);
  const [importReason, setImportReason] = useState('');
  const [importErrors, setImportErrors] = useState<string[]>([]);

  // A System Admin's verdict on a scrap proposal
  const [verdict, setVerdict] = useState<{ row: MovementDecisionRow; action: 'approve' | 'reject' } | null>(null);
  const [verdictReason, setVerdictReason] = useState('');

  /* ── Queries ── */

  const queryParams = useMemo(() => {
    return qs({
      category: category !== 'ALL' ? category : undefined,
      search: search || undefined,
      series: series || undefined,
      ageBand: ageBand !== 'ALL' ? ageBand : undefined,
      minDays: ageBand === 'CUSTOM' && minDays ? Number(minDays) : undefined,
      maxDays: ageBand === 'CUSTOM' && maxDays ? Number(maxDays) : undefined,
      movementStatus: movementStatus !== 'ALL' ? movementStatus : undefined,
      demandStatus: demandStatus !== 'ALL' ? demandStatus : undefined,
      decisionStatus: decisionStatus !== 'ALL' ? decisionStatus : undefined,
      approvalStatus: approvalStatus !== 'ALL' ? approvalStatus : undefined,
      week: week || undefined,
      month: month || undefined,
      asOfDate: asOfDate || undefined,
      page,
      pageSize,
      sortBy,
      sortDir,
    });
  }, [category, search, series, ageBand, minDays, maxDays, movementStatus, demandStatus, decisionStatus, approvalStatus, week, month, asOfDate, page, pageSize, sortBy, sortDir]);

  const listQuery = useQuery({
    queryKey: ['movement-decisions-list', queryParams],
    queryFn: () => api.getWithMeta<MovementDecisionRow[], { total: number; page: number; pageSize: number; asOfDate: string }>(`/inventory/movement-decisions${queryParams}`),
    staleTime: 10_000,
  });

  const summaryQuery = useQuery({
    queryKey: ['movement-decisions-summary', queryParams],
    queryFn: () => api.get<{ asOfDate: string; kpis: SummaryKpis }>(`/inventory/movement-decisions/summary${queryParams}`),
    staleTime: 10_000,
  });

  const auditQuery = useQuery({
    queryKey: ['movement-decisions-audits', auditingRow?.item_code, auditingRow?.category],
    queryFn: () => api.get<DecisionAuditRow[]>(`/inventory/movement-decisions/audits/${encodeURIComponent(auditingRow!.item_code)}?category=${auditingRow!.category}`),
    enabled: Boolean(auditingRow),
  });

  /* ── Mutations ── */

  const refreshWorkspace = () => {
    void qc.invalidateQueries({ queryKey: ['movement-decisions-list'] });
    void qc.invalidateQueries({ queryKey: ['movement-decisions-summary'] });
    void qc.invalidateQueries({ queryKey: ['movement-decisions-audits'] });
  };

  const updateMutation = useMutation({
    mutationFn: (body: object) => api.post(`/inventory/movement-decisions/${encodeURIComponent(editingRow!.item_code)}`, body),
    onSuccess: () => {
      toast.success(`Stock decision saved for ${editingRow!.item_code}.`);
      setEditingRow(null);
      refreshWorkspace();
    },
    onError: (err) => {
      toast.fromError(err, 'The stock decision was not saved');
    },
  });

  // Through the app's upload helper, which carries the sign-in (the screen read a token from
  // localStorage that is never stored there, so every preview was refused).
  const importPreviewMutation = useMutation({
    mutationFn: (file: File) => uploadFile<ImportPreview>('/inventory/movement-decisions/import-preview', file),
    onSuccess: (data) => {
      setImportPreviewData(data);
      setImportErrors([]);
    },
    onError: (err) => {
      toast.fromError(err, 'The file could not be checked');
    },
  });

  const importCommitMutation = useMutation({
    mutationFn: (payload: ReturnType<typeof importCommitBody>) =>
      api.post<ImportResult>('/inventory/movement-decisions/import-commit', payload),
    onSuccess: (data) => {
      toast.success('Import finished', importOutcome(data));
      setIsImportOpen(false);
      setImportFile(null);
      setImportPreviewData(null);
      setImportReason('');
      setImportErrors([]);
      refreshWorkspace();
    },
    onError: (err) => {
      setImportErrors(importProblems(err));
      toast.fromError(err, 'The import was not saved');
    },
  });

  const verdictMutation = useMutation({
    mutationFn: ({ row, action, reason }: { row: MovementDecisionRow; action: 'approve' | 'reject'; reason: string }) =>
      api.post(`/inventory/movement-decisions/${encodeURIComponent(row.item_code)}/${action}`, scrapVerdictBody(row, reason)),
    onSuccess: (_data, v) => {
      toast.success(`Scrap proposal ${v.action === 'approve' ? 'approved' : 'rejected'} for ${v.row.item_code}. No stock was moved.`);
      setVerdict(null);
      setVerdictReason('');
      refreshWorkspace();
    },
    onError: (err) => {
      toast.fromError(err, 'The scrap proposal was not decided');
      // A proposal changed or decided meanwhile: show the list as it now is.
      refreshWorkspace();
    },
  });

  /* ── Handlers ── */

  const openEditModal = (row: MovementDecisionRow) => {
    const form = initialDecisionForm(row, today());
    setEditingRow(row);
    setEditDecision(form.decision);
    setEditLinkedSo(form.linkedSo);
    setEditBookedQty(form.bookedQty);
    setEditReviewWeek(form.reviewWeek);
    setEditPlanDate(form.planDate);
    setEditActualDate(form.actualDate);
    setEditRemarks(form.remarks);
    setEditReason(form.reason);
  };

  const submitEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRow) return;
    const request = decisionRequest({
      decision: editDecision, linkedSo: editLinkedSo, bookedQty: editBookedQty, reviewWeek: editReviewWeek,
      planDate: editPlanDate, actualDate: editActualDate, remarks: editRemarks, reason: editReason,
    }, editingRow);
    if ('error' in request) {
      toast.error(request.error);
      return;
    }
    updateMutation.mutate(request.body);
  };

  // An authenticated download: window.open sent no sign-in, so every export was refused.
  const handleExport = (format: 'xlsx' | 'csv', preset: string = 'FILTERED') => {
    setIsExportOpen(false);
    void download(exportPath(queryParams, format, preset), `Stock_Movement_Decisions_${today()}.${format}`, 'The export could not be downloaded');
  };

  const resetFilters = () => {
    setCategory('ALL');
    setSearch('');
    setSeries('');
    setAgeBand('ALL');
    setMinDays('');
    setMaxDays('');
    setMovementStatus('ALL');
    setDemandStatus('ALL');
    setDecisionStatus('ALL');
    setApprovalStatus('ALL');
    setWeek('');
    setMonth('');
    setPage(1);
  };

  /* ── Columns ── */

  const columns: Column<MovementDecisionRow>[] = [
    {
      key: 'category',
      header: 'Category',
      width: '100px',
      render: (r) => (
        <Badge tone={CATEGORY_TONES[r.category] || 'neutral'} plain title={categoryIdentity(r.category).label}>
          {categoryIdentity(r.category).code}
        </Badge>
      ),
    },
    {
      key: 'item_code',
      header: 'Item Code & Description',
      render: (r) => (
        <div>
          <div className="row" style={{ gap: 6, alignItems: 'center' }}>
            <span className="cell-code" style={{ fontWeight: 'var(--fw-semibold)' }}>{r.item_code}</span>
            {r.series && (
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                ({r.series})
              </span>
            )}
          </div>
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-2)', marginTop: 2 }}>
            {r.item_description}
          </div>
        </div>
      ),
    },
    {
      key: 'live_stock_qty',
      header: 'Live Stock Qty (UOM)',
      align: 'right',
      render: (r) => (
        <div style={{ textAlign: 'right' }}>
          <div style={{ fontWeight: 600 }}>{qty(r.live_stock_qty)} <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.primary_uom}</span></div>
          {Number(r.live_stock_kg) > 0 && r.primary_uom !== 'Kg' && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              {qty(r.live_stock_kg)} kg
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'stock_valuation',
      header: 'Stock Value (₹)',
      align: 'right',
      render: (r) => (
        <div style={{ textAlign: 'right' }}>
          <div style={{ fontWeight: 600 }}>{money(r.stock_valuation)}</div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
            @ ₹{Number(r.valuation_rate).toFixed(2)}
          </div>
        </div>
      ),
    },
    {
      key: 'age_days',
      header: 'Stock Age & Status',
      render: (r) => {
        const mMeta = MOVEMENT_META[r.movement_status] || MOVEMENT_META.NO_HISTORY;
        const source = ageSource(r.ageing_verification_status);
        return (
          <div>
            <div className="row" style={{ gap: 6, alignItems: 'center' }}>
              <span style={{ fontWeight: 700, fontSize: 'var(--text-md)' }}>
                {r.age_days} <span style={{ fontSize: 'var(--text-xs)', fontWeight: 400 }}>days</span>
              </span>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                ({r.age_weeks}w / {r.age_months}m)
              </span>
            </div>
            <div className="row" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
              <Badge tone={mMeta.tone} plain>
                {mMeta.label}
              </Badge>
              <Badge tone={source.tone} title={source.hint} dot={false}>
                {source.label}
              </Badge>
            </div>
          </div>
        );
      },
    },
    {
      key: 'last_movement_date',
      header: 'Last Verified Movement',
      render: (r) => (
        <div>
          {r.last_movement_date ? (
            <>
              <div style={{ fontWeight: 500 }}>{formatDate(r.last_movement_date)}</div>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                {r.last_movement_direction === 'IN' ? '▲ Inward: ' : '▼ Outward: '}
                {movementMeta(r.last_movement_type, r.last_movement_direction).label} ({qty(r.last_movement_qty)})
              </div>
            </>
          ) : (
            <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>
              No ledger transactions
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'demand_status',
      header: 'Open SO / Demand',
      render: (r) => (
        <div>
          {r.demand_status === 'BOOKED' ? (
            <div>
              <Badge tone="info" plain>
                Booked in SO
              </Badge>
              <div style={{ fontSize: 'var(--text-xs)', marginTop: 2, fontWeight: 500 }}>
                SO: <span className="cell-code">{r.linked_so_no}</span>
              </div>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--tone-info-fg)' }}>
                Booked: {qty(r.booked_qty)} {r.primary_uom}
              </div>
            </div>
          ) : (
            <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>
              Unbooked
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'decision_status',
      header: 'Management Decision',
      render: (r) => {
        const dMeta = DECISION_META[r.decision_status] || DECISION_META.PENDING;
        const approval = approvalNote(r);
        return (
          <div>
            <Badge tone={dMeta.tone}>
              {dMeta.label}
            </Badge>
            {approval && (
              <div style={{ marginTop: 4 }}>
                <Badge tone={approval.tone} plain>
                  {approval.label}
                </Badge>
              </div>
            )}
            {r.review_week && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 2 }}>
                Week: {r.review_week}
              </div>
            )}
            {r.plan_date && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                Plan: {formatDate(r.plan_date)}
              </div>
            )}
            {r.remarks && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-2)', marginTop: 2, maxWidth: 200, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={r.remarks}>
                {r.remarks}
              </div>
            )}
          </div>
        );
      },
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
          <Button
            variant="ghost"
            size="sm"
            icon={<History size={13} />}
            onClick={() => setAuditingRow(r)}
            title="View Decision Audit Trail"
          >
            Audit
          </Button>
          {canDecide && (
            <Button
              variant="secondary"
              size="sm"
              icon={<Edit3 size={13} />}
              onClick={() => openEditModal(r)}
            >
              Set Decision
            </Button>
          )}
          {canApproveScrap && awaitsScrapApproval(r) && (
            <>
              <Button
                variant="primary"
                size="sm"
                icon={<CheckCircle2 size={13} />}
                onClick={() => { setVerdictReason(''); setVerdict({ row: r, action: 'approve' }); }}
              >
                Approve Scrap
              </Button>
              <Button
                variant="ghost-danger"
                size="sm"
                icon={<XCircle size={13} />}
                onClick={() => { setVerdictReason(''); setVerdict({ row: r, action: 'reject' }); }}
              >
                Reject
              </Button>
            </>
          )}
        </div>
      ),
    },
  ];

  const kpis = summaryQuery.data?.kpis;
  const rows = listQuery.data?.data || [];
  const meta = listQuery.data?.meta;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
      {/* ── Top Control & Action Bar ── */}
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--sp-3)' }}>
        <div className="row" style={{ gap: 'var(--sp-2)', alignItems: 'center' }}>
          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', fontWeight: 500 }}>
            As-of Date:
          </span>
          <input
            type="date"
            className="input"
            style={{ width: 140, height: 32, fontSize: 'var(--text-sm)' }}
            value={asOfDate}
            onChange={(e) => setAsOfDate(e.target.value)}
          />
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw size={14} className={listQuery.isFetching ? 'spin' : ''} />}
            onClick={() => {
              void listQuery.refetch();
              void summaryQuery.refetch();
            }}
            title="Refresh Stock Data"
          >
            Refresh
          </Button>
        </div>

        <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
          {canDecide && (
            <Button
              variant="secondary"
              size="sm"
              icon={<Upload size={14} />}
              onClick={() => {
                setImportFile(null);
                setImportPreviewData(null);
                setImportReason('');
                setImportErrors([]);
                setIsImportOpen(true);
              }}
            >
              Import Decisions
            </Button>
          )}

          {can('inventory.export') && (
            <div style={{ position: 'relative' }}>
              <Button
                variant="primary"
                size="sm"
                icon={<Download size={14} />}
                onClick={() => setIsExportOpen(!isExportOpen)}
              >
                Export Excel / CSV <ChevronDown size={14} />
              </Button>

              {isExportOpen && (
                <div
                  className="menu"
                  style={{ position: 'absolute', right: 0, top: '100%', marginTop: 4, zIndex: 100, minWidth: 220 }}
                >
                  <button type="button" className="menu-item" onClick={() => handleExport('xlsx', 'FILTERED')}>
                    <FileSpreadsheet size={14} /> Export Filtered (Excel .xlsx)
                  </button>
                  <button type="button" className="menu-item" onClick={() => handleExport('csv', 'FILTERED')}>
                    <Download size={14} /> Export Filtered (CSV)
                  </button>
                  <div style={{ height: 1, background: 'var(--border-subtle)', margin: '4px 0' }} />
                  <div style={{ padding: '4px 8px', fontSize: '11px', color: 'var(--text-muted)', fontWeight: 600 }}>PRESETS</div>
                  <button type="button" className="menu-item" onClick={() => handleExport('xlsx', 'NON_MOVING')}>
                    Non-Moving Items (&gt;180d)
                  </button>
                  <button type="button" className="menu-item" onClick={() => handleExport('xlsx', 'PENDING_DECISION')}>
                    Pending Decisions
                  </button>
                  <button type="button" className="menu-item" onClick={() => handleExport('xlsx', 'SCRAP_PROPOSALS')}>
                    Scrap Proposals
                  </button>
                  <button type="button" className="menu-item" onClick={() => handleExport('xlsx', 'ALL')}>
                    All Categories (Master)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ── KPI Summary Tiles ── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 'var(--sp-3)' }}>
        <StatTile
          label="Total Active Items"
          value={kpis ? String(kpis.totalItems) : '—'}
          tone="info"
        />
        <StatTile
          label="Live Stock Valuation"
          value={kpis ? money(kpis.totalValuation) : '—'}
          tone="success"
        />
        <StatTile
          label="Stagnant (>180 Days)"
          value={kpis ? String(kpis.ageBands.band180Plus) : '—'}
          tone={kpis && kpis.ageBands.band180Plus > 0 ? 'warning' : undefined}
          onClick={() => setAgeBand('180_PLUS')}
        />
        <StatTile
          label="Critical Age (>365 Days)"
          value={kpis ? String(kpis.ageBands.band365Plus) : '—'}
          tone={kpis && kpis.ageBands.band365Plus > 0 ? 'danger' : undefined}
          onClick={() => setAgeBand('365_PLUS')}
        />
        <StatTile
          label="Pending Review"
          value={kpis ? String(kpis.decisions.pending) : '—'}
          tone={kpis && kpis.decisions.pending > 0 ? 'warning' : undefined}
          onClick={() => setDecisionStatus('PENDING')}
        />
        <StatTile
          label="Scrap Proposals"
          value={kpis ? String(kpis.decisions.scrapProposal) : '—'}
          tone={kpis && kpis.decisions.scrapProposal > 0 ? 'danger' : undefined}
          onClick={() => setDecisionStatus('SCRAP_PROPOSAL')}
        />
        <StatTile
          label="Booked in Open Orders"
          value={kpis ? `${kpis.demand.bookedItemsCount} items (${qty(kpis.demand.totalBookedQty)})` : '—'}
          tone="info"
          onClick={() => setDemandStatus('BOOKED')}
        />
      </div>

      {/* ── Prominent Category Switcher (Visually Highlighted) ── */}
      <Card>
        <CardBody style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--sp-2)' }}>
            <div className="row" style={{ gap: 'var(--sp-2)', alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--brand-700)', textTransform: 'uppercase', letterSpacing: '0.05em', marginRight: 4 }}>
                Stock by Category:
              </span>

              {[
                { key: 'ALL', label: 'All Items', count: kpis?.totalItems },
                { key: 'RM', label: 'Raw Material (RM)', count: kpis?.categories?.RM },
                { key: 'FG', label: 'Finished Goods (FG)', count: kpis?.categories?.FG },
                { key: 'WIP', label: 'Work in Progress (WIP)', count: kpis?.categories?.WIP },
                { key: 'TRADING', label: 'Trading Materials', count: kpis?.categories?.TRADING },
                { key: 'GENERAL', label: 'General Stores & Spares', count: kpis?.categories?.GENERAL },
              ].map((c) => {
                const isSelected = category === c.key;
                return (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => {
                      setCategory(c.key);
                      setPage(1);
                    }}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 6,
                      padding: '4px 10px', borderRadius: 'var(--radius-full)',
                      border: isSelected ? '1px solid var(--brand-600)' : '1px solid var(--border)',
                      background: isSelected ? 'var(--brand-50)' : 'var(--bg-surface)',
                      color: isSelected ? 'var(--brand-800)' : 'var(--text-2)',
                      fontWeight: isSelected ? 600 : 400,
                      fontSize: 'var(--text-xs)',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <span>{c.label}</span>
                    {c.count !== undefined && (
                      <span
                        style={{
                          background: isSelected ? 'var(--brand-600)' : 'var(--bg-inset)',
                          color: isSelected ? '#fff' : 'var(--text-muted)',
                          borderRadius: 10, padding: '0 6px', fontSize: '10px', fontWeight: 600,
                        }}
                      >
                        {c.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {category !== 'ALL' && onSelectCategory && (
              <Button
                variant="ghost"
                size="sm"
                icon={<ExternalLink size={12} />}
                onClick={() => onSelectCategory(category)}
                style={{ fontSize: '11px', padding: '2px 8px' }}
              >
                Jump to {category} Register
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      {/* ── Multi-Filter Bar ── */}
      <Card>
        <CardBody style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 'var(--sp-3)' }}>
            <Field label="Search Item / SO / Remarks">
              <Input
                placeholder="Code, name, series, SO..."
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              />
            </Field>

            <Field label="Age Band">
              <Select
                value={ageBand}
                onChange={(e) => { setAgeBand(e.target.value); setPage(1); }}
              >
                <option value="ALL">All Age Bands</option>
                <option value="30_PLUS">30+ Days</option>
                <option value="60_PLUS">60+ Days</option>
                <option value="90_PLUS">90+ Days</option>
                <option value="120_PLUS">120+ Days</option>
                <option value="180_PLUS">180+ Days (Non-Moving)</option>
                <option value="365_PLUS">365+ Days (Critical Stagnant)</option>
                <option value="CUSTOM">Custom Day Range</option>
              </Select>
            </Field>

            {ageBand === 'CUSTOM' && (
              <div className="row" style={{ gap: 6 }}>
                <Field label="Min Days">
                  <Input
                    type="number"
                    placeholder="Min"
                    value={minDays}
                    onChange={(e) => { setMinDays(e.target.value); setPage(1); }}
                  />
                </Field>
                <Field label="Max Days">
                  <Input
                    type="number"
                    placeholder="Max"
                    value={maxDays}
                    onChange={(e) => { setMaxDays(e.target.value); setPage(1); }}
                  />
                </Field>
              </div>
            )}

            <Field label="Movement Speed">
              <Select
                value={movementStatus}
                onChange={(e) => { setMovementStatus(e.target.value); setPage(1); }}
              >
                <option value="ALL">All Movement Statuses</option>
                <option value="FAST">Fast Moving (≤30d)</option>
                <option value="NORMAL">Normal (31–90d)</option>
                <option value="SLOW">Slow (91–180d)</option>
                <option value="NON_MOVING">Non-Moving (&gt;180d)</option>
                <option value="NO_HISTORY">No Ledger History</option>
              </Select>
            </Field>

            <Field label="Decision Status">
              <Select
                value={decisionStatus}
                onChange={(e) => { setDecisionStatus(e.target.value); setPage(1); }}
              >
                <option value="ALL">All Decisions</option>
                <option value="PENDING">Pending Review</option>
                <option value="KEEP_IN_STOCK">Keep in Stock</option>
                <option value="BOOKED_IN_ORDER">Booked in Open Order</option>
                <option value="CONSUME_TRANSFER">Use / Consume / Transfer</option>
                <option value="SCRAP_PROPOSAL">Scrap Proposal</option>
                <option value="REVIEW_REQUIRED">Review Required</option>
              </Select>
            </Field>

            <Field label="Open Order Demand">
              <Select
                value={demandStatus}
                onChange={(e) => { setDemandStatus(e.target.value); setPage(1); }}
              >
                <option value="ALL">All Demand</option>
                <option value="BOOKED">Booked in Open SO</option>
                <option value="UNBOOKED">Unbooked</option>
              </Select>
            </Field>

            <Field label="Sort By">
              <div className="row" style={{ gap: 4 }}>
                <Select
                  value={sortBy}
                  onChange={(e) => { setSortBy(e.target.value); setPage(1); }}
                >
                  <option value="age_days">Age (Days)</option>
                  <option value="stock_valuation">Stock Value</option>
                  <option value="live_stock_qty">Live Qty</option>
                  <option value="item_code">Item Code</option>
                </Select>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
                  title={`Direction: ${sortDir.toUpperCase()}`}
                >
                  {sortDir === 'asc' ? '↑' : '↓'}
                </Button>
              </div>
            </Field>

            <div className="row" style={{ alignItems: 'flex-end' }}>
              <Button variant="ghost" size="sm" onClick={resetFilters}>
                Clear Filters
              </Button>
            </div>
          </div>
        </CardBody>
      </Card>

      {/* ── Main Data Table ── */}
      <Card>
        {listQuery.isLoading ? (
          <LoadingBlock height={320} label="Calculating stock movements & ageing balances…" />
        ) : listQuery.error ? (
          <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<ArrowLeftRight />}
            title="No inventory records match filter"
            message="Try broadening your category, age band or search criteria to view matching material balances."
          />
        ) : (
          <>
            <DataTable
              columns={columns}
              rows={rows}
              rowKey={(r) => `${r.item_code}-${r.category}`}
            />

            {meta && meta.total > pageSize && (
              <div
                className="row"
                style={{
                  justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8,
                  padding: 'var(--sp-3) var(--sp-4)', borderTop: '1px solid var(--border)',
                }}
              >
                <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                  Showing {((page - 1) * pageSize) + 1}–{Math.min(page * pageSize, meta.total)} of {meta.total} items
                </span>
                <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                    style={{ fontSize: 'var(--text-xs)', padding: '3px 6px', borderRadius: 4, border: '1px solid var(--border)' }}
                  >
                    <option value={25}>25 / page</option>
                    <option value={50}>50 / page</option>
                    <option value={100}>100 / page</option>
                  </select>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={page * pageSize >= meta.total}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>

      {/* ── Edit Decision Modal ── */}
      {editingRow && (
        <Modal
          open={Boolean(editingRow)}
          onClose={() => setEditingRow(null)}
          title={`Review & Decision: ${editingRow.item_code}`}
          busy={updateMutation.isPending}
        >
          <form onSubmit={submitEdit}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
              {/* Item summary banner */}
              <div
                style={{
                  background: 'var(--bg-inset)', padding: 'var(--sp-3)', borderRadius: 'var(--radius-md)',
                  display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8, fontSize: 'var(--text-sm)',
                }}
              >
                <div><strong>Description:</strong> {editingRow.item_description}</div>
                <div><strong>Category:</strong> {categoryIdentity(editingRow.category).label} ({editingRow.series || 'No series'})</div>
                <div><strong>Live Stock:</strong> {qty(editingRow.live_stock_qty)} {editingRow.primary_uom} {Number(editingRow.live_stock_kg) > 0 ? `(${qty(editingRow.live_stock_kg)} kg)` : ''}</div>
                <div><strong>Valuation:</strong> {money(editingRow.stock_valuation)} (@ ₹{Number(editingRow.valuation_rate).toFixed(2)})</div>
                <div><strong>Stock Age:</strong> {editingRow.age_days} days ({ageSource(editingRow.ageing_verification_status).label.toLowerCase()})</div>
                <div><strong>Movement:</strong> {(MOVEMENT_META[editingRow.movement_status] || MOVEMENT_META.NO_HISTORY).label}</div>
              </div>

              <Field label="Decision Action" required>
                <Select
                  value={editDecision}
                  onChange={(e) => setEditDecision(e.target.value as DecisionStatus | '')}
                  required
                >
                  {/* A pending item has no decision until one is chosen (it opened as Keep in Stock). */}
                  <option value="" disabled>Choose a decision</option>
                  <option value="KEEP_IN_STOCK">Keep in Stock — Retain for regular production/sales</option>
                  <option value="BOOKED_IN_ORDER">Booked in Open Order — Reserved for active sales order demand</option>
                  <option value="CONSUME_TRANSFER">Use / Consume / Transfer — Plan for consumption or internal transfer</option>
                  <option value="SCRAP_PROPOSAL">Scrap Proposal — Propose for scrap committee review</option>
                  <option value="REVIEW_REQUIRED">Review Required — Escalated for technical / HOD inspection</option>
                </Select>
              </Field>

              {/* Conditional warning for SCRAP_PROPOSAL */}
              {editDecision === 'SCRAP_PROPOSAL' && (
                <Banner tone="danger" block>
                  <div className="banner-title">Stock stays as it is</div>
                  <div className="banner-text">
                    A Scrap Proposal records a recommendation only. It does <strong>not</strong> delete stock, change quantities or post to the stock ledger.
                    It waits for a System Admin&apos;s approval, and approval does not move stock either: a physical write-off is entered as its own approved stock adjustment.
                  </div>
                </Banner>
              )}

              {/* Conditional fields for BOOKED_IN_ORDER */}
              {editDecision === 'BOOKED_IN_ORDER' && (
                <div
                  style={{
                    background: 'var(--info-50)', border: '1px solid var(--info-200)',
                    padding: 'var(--sp-3)', borderRadius: 'var(--radius-md)', display: 'grid',
                    gridTemplateColumns: 'repeat(2, 1fr)', gap: 'var(--sp-3)',
                  }}
                >
                  <Field label="Linked Sales Order No." required>
                    <Input
                      placeholder="e.g. SO/0683/26-27"
                      value={editLinkedSo}
                      onChange={(e) => setEditLinkedSo(e.target.value)}
                      required
                    />
                  </Field>

                  <Field label={`Booked Quantity (${editingRow.primary_uom})`} required>
                    <Input
                      type="number"
                      step="any"
                      placeholder="Qty to reserve"
                      value={editBookedQty}
                      onChange={(e) => setEditBookedQty(e.target.value)}
                      required
                    />
                  </Field>
                </div>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 'var(--sp-3)' }}>
                <Field label="Review Week">
                  <Input
                    placeholder="e.g. W44-2026"
                    value={editReviewWeek}
                    onChange={(e) => setEditReviewWeek(e.target.value)}
                  />
                </Field>

                <Field label="Plan Date">
                  <Input
                    type="date"
                    value={editPlanDate}
                    onChange={(e) => setEditPlanDate(e.target.value)}
                  />
                </Field>

                <Field label="Actual Decision Date">
                  <Input
                    type="date"
                    value={editActualDate}
                    onChange={(e) => setEditActualDate(e.target.value)}
                  />
                </Field>
              </div>

              <Field label="Remarks (SO No., Quantity, Action details)">
                <Input
                  placeholder="e.g. Reserved for export dispatch, batch 4"
                  value={editRemarks}
                  onChange={(e) => setEditRemarks(e.target.value)}
                />
              </Field>

              <Field label="Reason for this decision (optional)" hint="Optional — kept in the item’s decision history when entered.">
                <Textarea
                  placeholder="Optional — commercial or technical justification..."
                  rows={2}
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                />
              </Field>

              <div className="row" style={{ justifyContent: 'flex-end', gap: 'var(--sp-2)', marginTop: 'var(--sp-2)' }}>
                <Button variant="secondary" onClick={() => setEditingRow(null)}>
                  Cancel
                </Button>
                <Button variant="primary" type="submit" loading={updateMutation.isPending}>
                  Save Decision
                </Button>
              </div>
            </div>
          </form>
        </Modal>
      )}

      {/* ── Decision Audit Trail Modal ── */}
      {auditingRow && (
        <Modal
          open={Boolean(auditingRow)}
          onClose={() => setAuditingRow(null)}
          title={`Audit History: ${auditingRow.item_code} (${auditingRow.category})`}
        >
          <div style={{ maxHeight: 420, overflowY: 'auto' }}>
            {auditQuery.isLoading ? (
              <LoadingBlock height={180} label="Loading audit trail…" />
            ) : (auditQuery.data || []).length === 0 ? (
              <EmptyState
                icon={<History />}
                title="No prior changes recorded"
                message="This item is currently on its initial system state with no recorded decision modifications."
              />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {auditQuery.data?.map((a) => (
                  <div
                    key={a.id}
                    style={{
                      borderLeft: '3px solid var(--brand-600)',
                      padding: '8px 12px',
                      background: 'var(--bg-inset)',
                      borderRadius: '0 var(--radius-sm) var(--radius-sm) 0',
                    }}
                  >
                    <div className="row" style={{ justifyContent: 'space-between', fontSize: 'var(--text-xs)' }}>
                      <span style={{ fontWeight: 600, color: 'var(--brand-800)' }}>
                        {historyAction(a.action_type)} · {a.changed_by_name || 'System'}
                      </span>
                      <span style={{ color: 'var(--text-muted)' }}>
                        {formatDateTime(a.created_at)}
                      </span>
                    </div>
                    <div style={{ fontSize: 'var(--text-sm)', marginTop: 4 }}>
                      Status: <Badge tone={DECISION_META[a.new_status]?.tone || 'neutral'} plain>{DECISION_META[a.new_status]?.label || a.new_status}</Badge>
                      {a.previous_status && a.previous_status !== a.new_status && (
                        <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)', marginLeft: 6 }}>
                          (previously: {DECISION_META[a.previous_status]?.label || a.previous_status})
                        </span>
                      )}
                    </div>
                    {a.new_so_no && (
                      <div style={{ fontSize: 'var(--text-xs)', marginTop: 2, color: 'var(--tone-info-fg)' }}>
                        SO: {a.new_so_no} · Booked: {qty(a.new_booked_qty)}
                      </div>
                    )}
                    {a.new_remarks && (
                      <div style={{ fontSize: 'var(--text-xs)', marginTop: 2, color: 'var(--text-2)' }}>
                        Remarks: {a.new_remarks}
                      </div>
                    )}
                    {a.reason && (
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontStyle: 'italic', marginTop: 2 }}>
                        Reason: {a.reason}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="row" style={{ justifyContent: 'flex-end', marginTop: 'var(--sp-3)' }}>
            <Button variant="secondary" onClick={() => setAuditingRow(null)}>
              Close
            </Button>
          </div>
        </Modal>
      )}

      {/* ── Controlled Import Modal ── */}
      {isImportOpen && (
        <Modal
          open={isImportOpen}
          onClose={() => setIsImportOpen(false)}
          title="Controlled Stock Decision Import"
          busy={importCommitMutation.isPending || importPreviewMutation.isPending}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            <Banner tone="info" block>
              <div className="banner-title">Decisions only</div>
              <div className="banner-text">
                This import updates review decisions, planning dates and remarks only. It matches each row by Item Code and Category
                (or Record ID), and never changes live stock or any stock balance. Every row is checked again when you import.
              </div>
            </Banner>

            <Field label="Choose Excel (.xlsx) or CSV file">
              <input
                type="file"
                accept=".xlsx,.csv"
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  setImportFile(f);
                  setImportPreviewData(null);
                  setImportErrors([]);
                }}
              />
            </Field>

            {importFile && !importPreviewData && (
              <Button
                variant="primary"
                icon={<Search size={14} />}
                loading={importPreviewMutation.isPending}
                onClick={() => importPreviewMutation.mutate(importFile)}
              >
                Check the File
              </Button>
            )}

            {importErrors.length > 0 && (
              <Banner tone="danger" block>
                <div className="banner-title">Nothing was imported</div>
                {importErrors.map((msg, i) => (
                  <div key={i} className="banner-text">{msg}</div>
                ))}
              </Banner>
            )}

            {/* The preview: what the import saves, and every row it does not, with the reason */}
            {importPreviewData && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="row" style={{ gap: 8, fontSize: 'var(--text-sm)', flexWrap: 'wrap' }}>
                  <Badge tone="success">{importPreviewData.changedRowsCount} to import</Badge>
                  {importPreviewData.unchangedRowsCount > 0 && (
                    <Badge tone="neutral">{importPreviewData.unchangedRowsCount} already as saved</Badge>
                  )}
                  {importPreviewData.rejectedRowsCount > 0 && (
                    <Badge tone="danger">{importPreviewData.rejectedRowsCount} refused</Badge>
                  )}
                  {importPreviewData.skippedRowsCount > 0 && (
                    <Badge tone="warning">{importPreviewData.skippedRowsCount} left out</Badge>
                  )}
                </div>

                {importPreviewData.rejectedRowsCount > 0 && (
                  <div style={{ maxHeight: 140, overflowY: 'auto', border: '1px solid var(--danger-200)', background: 'var(--danger-50)', padding: 8, borderRadius: 4, fontSize: 'var(--text-xs)' }}>
                    <strong>Refused rows (correct them in the file and check it again):</strong>
                    {importPreviewData.rejectedRows.map((rej) => (
                      <div key={rej.rowNumber} style={{ color: 'var(--danger-800)', marginTop: 2 }}>
                        Row {rej.rowNumber} ({rej.itemCode || 'no item code'}): {rej.reason}
                      </div>
                    ))}
                  </div>
                )}

                {importPreviewData.skippedRowsCount > 0 && (
                  <div style={{ maxHeight: 120, overflowY: 'auto', border: '1px solid var(--warning-200)', background: 'var(--warning-50)', padding: 8, borderRadius: 4, fontSize: 'var(--text-xs)' }}>
                    <strong>Left out (the rest of the file is still imported):</strong>
                    {importPreviewData.skippedRows.map((s) => (
                      <div key={s.rowNumber} style={{ color: 'var(--warning-800)', marginTop: 2 }}>
                        Row {s.rowNumber} ({s.itemCode}): {s.reason}
                      </div>
                    ))}
                  </div>
                )}

                <Field label="Reason for this import (optional)" hint="Optional — kept in the decision history of every item it changes when entered.">
                  <Input
                    value={importReason}
                    onChange={(e) => setImportReason(e.target.value)}
                    placeholder="Optional — e.g. Monthly stock committee review"
                  />
                </Field>

                <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                  <Button variant="secondary" onClick={() => setIsImportOpen(false)}>
                    Cancel
                  </Button>
                  {importErrors.length > 0 && importFile && (
                    <Button
                      variant="secondary"
                      icon={<Search size={14} />}
                      loading={importPreviewMutation.isPending}
                      onClick={() => importPreviewMutation.mutate(importFile)}
                    >
                      Check the File Again
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    disabled={importPreviewData.changedRowsCount === 0 || !importReason.trim()}
                    loading={importCommitMutation.isPending}
                    onClick={() => importCommitMutation.mutate(importCommitBody(importPreviewData, importReason))}
                  >
                    Import {importPreviewData.changedRowsCount} Decision{importPreviewData.changedRowsCount === 1 ? '' : 's'}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* ── A System Admin's verdict on a scrap proposal ── */}
      {verdict && (
        <ConfirmDialog
          open={Boolean(verdict)}
          onClose={() => setVerdict(null)}
          onConfirm={() => verdictMutation.mutate({ row: verdict.row, action: verdict.action, reason: verdictReason })}
          title={verdict.action === 'approve' ? 'Approve scrap proposal' : 'Reject scrap proposal'}
          message={verdict.action === 'approve'
            ? `Approve the scrap proposal for ${verdict.row.item_code} (${categoryIdentity(verdict.row.category).label})? Approval records the decision only: no stock is moved. A physical write-off is entered as its own approved stock adjustment.`
            : `Reject the scrap proposal for ${verdict.row.item_code} (${categoryIdentity(verdict.row.category).label})? It stays a rejected proposal until someone sets a new decision.`}
          confirmLabel={verdict.action === 'approve' ? 'Approve' : 'Reject'}
          variant={verdict.action === 'approve' ? 'primary' : 'danger'}
          loading={verdictMutation.isPending}
          requireReason={verdict.action === 'reject'}
          reasonLabel="Reason for rejecting"
          reasonValue={verdictReason}
          onReasonChange={setVerdictReason}
        />
      )}
    </div>
  );
}
