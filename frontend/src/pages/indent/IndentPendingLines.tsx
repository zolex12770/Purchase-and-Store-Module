/**
 * Indent Pending for PO — every indent LINE with its HOD approval, order and close state
 * (owner rules 1-3, 2026-11-30).
 *
 * Backend-driven (GET /indents/pending-lines): the view chips, every filter, the totals,
 * the counts on the chips, the paging and the Excel export (same query) are answered by the
 * server, so what the screen shows, counts and exports is one question. Pending PO Qty is
 * the approved quantity less what valid purchase orders already hold, never below zero.
 *
 * HOD queue: in "Pending for HOD Approval" the lines the viewer may decide (their
 * department, or a Purchase HOD) can be approved (whole or a smaller approved quantity) or
 * rejected with a reason. The server re-checks the authority of every line (403) and the
 * state and quantity (422); its message is shown as it is.
 */
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Download, CheckCircle2, XCircle, ExternalLink, RotateCcw,
  ChevronDown, ChevronRight, ShoppingCart, Lock, LockOpen, Layers, List,
} from 'lucide-react';
import { api, qs, ApiError, type PageMeta } from '../../lib/api';
import { useDownload } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { useFilters } from '../../lib/useFilters';
import { handleSelectableRowKeyDown } from '../../lib/keyboardNav';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { PoSubTabs } from '../../components/PoSubTabs';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { SpecCell } from '../../components/SpecModal';
import {
  Button, Tabs, StatusBadge, ConfirmDialog, Modal, Field, Input, Select, Checkbox,
  Card, CardBody, Banner, Badge, ErrorState, EmptyState, Skeleton,
} from '../../components/ui';
import { RequesterSelect } from '../../components/MasterSelect';
import { useLookups } from '../../lib/masters';
import { StatTile, StatGrid } from '../../components/KpiCard';
import { SelectionBar, TriCheck, useDebounced } from '../../components/simple';
import { groupRows, groupState, countWords } from '../../lib/pickSelection';
import { qty, formatDate, count, text } from '../../lib/format';
import { useFinancialYears, fyLabel, withFy } from '../../lib/financialYear';
import { FyBadge } from '../../components/FyBadge';
import {
  PENDING_VIEWS, APPROVAL_STATE_OPTIONS, ORDER_STATUS_OPTIONS, PO_STATUS_OPTIONS, ORDER_STATUS_LABEL, APPROVAL_EVIDENCE_LABEL, PANEL_KEYS,
  pendingLinesParams, pendingScreenControls, isDecidable, approvedQtyError,
  type PendingLineRow, type PendingLineTotals, type ViewCounts,
} from '../../lib/indentLines';

type PendingMeta = PageMeta & { totals?: PendingLineTotals; viewCounts?: ViewCounts };

/** A text filter that writes to the URL a moment after typing stops (one request, not one per key). */
function TextFilter({
  value, onCommit, placeholder, ariaLabel, type = 'text', numeric,
}: {
  value: string | undefined; onCommit: (v: string | undefined) => void; placeholder?: string; ariaLabel: string;
  type?: 'text' | 'date' | 'number'; numeric?: boolean;
}) {
  const [draft, setDraft] = useState(value ?? '');
  // The URL is the truth: a "Clear" or a back button replaces the draft.
  useEffect(() => { setDraft(value ?? ''); }, [value]);
  const settled = useDebounced(draft, type === 'date' ? 0 : 450);
  useEffect(() => {
    const next = settled.trim() || undefined;
    if (next !== (value || undefined)) onCommit(next);
    // onCommit is a fresh closure on every render; the settled value is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);
  return (
    <Input
      type={type} numeric={numeric} value={draft} placeholder={placeholder} aria-label={ariaLabel}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => { if (e.key === 'Enter') onCommit(draft.trim() || undefined); }}
    />
  );
}

export default function IndentPendingLines({ mode = 'indent' }: { mode?: 'indent' | 'po' }) {
  const navigate = useNavigate();
  const { can } = useAuth();
  const toast = useToast();
  const download = useDownload();
  const qc = useQueryClient();
  const { filters, setFilters, clearFilters, activeCount } = useFilters({ pageSize: 50 });
  const { data: lookups } = useLookups();
  const uomScope = { filters, lookups };
  const financialYears = useFinancialYears('indent');

  // p7-del: which controls this screen offers, by where it is shown and the viewer's rights. The PO
  // tab's subtab (mode 'po') lists only genuinely pending lines (server scope 'po'): no view chips,
  // no HOD decisions, no Reopen and no Cancel / Delete.
  const controls = pendingScreenControls(mode, can);
  const defaultView = mode === 'po' ? 'PENDING_PO' : 'ALL';
  const view = controls.showViews ? ((filters.view as string | undefined) ?? defaultView) : 'PENDING_PO';
  const decidableOnly = filters.decidableOnly === 'true';
  const params = pendingLinesParams(filters, true, defaultView, controls.scope);
  const query = qs(params);
  const exportQuery = qs(pendingLinesParams(filters, false, defaultView, controls.scope));

  const list = useQuery({
    queryKey: ['indent-pending-lines', query],
    queryFn: () => api.getWithMeta<PendingLineRow[], PendingMeta>(`/indents/pending-lines${query}`),
    staleTime: 0,
  });
  const rows = list.data?.data ?? [];
  const meta = list.data?.meta;
  const totals = meta?.totals;
  const viewCounts = meta?.viewCounts ?? {};

  /* ── Permissions & line eligibility ─────────────────────────────────────── */
  const canApprove = controls.hodActions && can('indent.approve');
  const canReject = controls.hodActions && can('indent.reject');
  const canCreatePo = controls.createPo;
  const canShortClose = controls.shortClose;
  const canReopen = controls.reopen;
  const hodMode = view === 'PENDING_HOD' && (canApprove || canReject);

  const isOrderable = (r: PendingLineRow) =>
    r.approval_state === 'APPROVED' && !r.is_closed && Number(r.pending_po_qty) > 0;
  const isClosable = (r: PendingLineRow) =>
    !r.is_closed && r.line_complete !== true
    && !['DRAFT', 'CANCELLED', 'REJECTED'].includes(r.indent_status)
    && !['DRAFT', 'CANCELLED', 'REJECTED'].includes(r.approval_state);
  const isSelectable = (r: PendingLineRow) =>
    hodMode ? isDecidable(r) : ((canShortClose && isClosable(r)) || (canCreatePo && isOrderable(r)));

  const [displayMode, setDisplayMode] = useState<'grouped' | 'flat'>(mode === 'po' ? 'flat' : 'grouped');
  const [expandedIndents, setExpandedIndents] = useState<Set<number>>(new Set());
  const toggleIndentExpand = (indentId: number) => setExpandedIndents((prev) => {
    const next = new Set(prev);
    if (next.has(indentId)) next.delete(indentId); else next.add(indentId);
    return next;
  });

  const indentGroups = useMemo(() => groupRows(rows, (r) => r.indent_id), [rows]);
  const expandAllIndents = () => setExpandedIndents(new Set(indentGroups.map((g) => g.key)));
  const collapseAllIndents = () => setExpandedIndents(new Set());

  const [selected, setSelected] = useState<Map<number, PendingLineRow>>(new Map());
  // A different question (filters, page, view) starts a new selection.
  useEffect(() => { setSelected(new Map()); }, [query]);
  const selectableRows = useMemo(() => rows.filter(isSelectable), [rows, hodMode, canShortClose, canCreatePo]);
  const allState: 'none' | 'some' | 'all' = selected.size === 0 ? 'none'
    : selectableRows.length > 0 && selectableRows.every((r) => selected.has(r.indent_line_id)) ? 'all' : 'some';
  const toggle = (r: PendingLineRow) => setSelected((prev) => {
    const next = new Map(prev);
    if (next.has(r.indent_line_id)) next.delete(r.indent_line_id); else next.set(r.indent_line_id, r);
    return next;
  });
  const toggleMany = (group: PendingLineRow[]) => {
    const elig = group.filter(isSelectable);
    if (elig.length === 0) return;
    setSelected((prev) => {
      const next = new Map(prev);
      const every = elig.every((r) => next.has(r.indent_line_id));
      for (const r of elig) {
        if (every) next.delete(r.indent_line_id); else next.set(r.indent_line_id, r);
      }
      return next;
    });
  };
  const toggleAll = () => setSelected(allState === 'all' ? new Map() : new Map(selectableRows.map((r) => [r.indent_line_id, r])));

  const goCreatePo = (poLines: PendingLineRow[]) => {
    const orderable = poLines.filter(isOrderable);
    if (orderable.length === 0) return;
    const indentIds = [...new Set(orderable.map((r) => r.indent_id))].join(',');
    const lineIds = orderable.map((r) => r.indent_line_id).join(',');
    navigate(`/purchase-orders/new?from=indent&indentId=${indentIds}&lines=${lineIds}`);
  };

  const [approveOpen, setApproveOpen] = useState(false);
  const [approveQty, setApproveQty] = useState<Record<number, string>>({});
  const [approveRemarks, setApproveRemarks] = useState('');
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [decisionError, setDecisionError] = useState<string | null>(null);

  type CloseDialogState =
    | { kind: 'selected'; lines: PendingLineRow[] }
    | { kind: 'filtered' }
    | { kind: 'reopen'; line: PendingLineRow }
    | null;
  const [closeDialog, setCloseDialog] = useState<CloseDialogState>(null);
  const [closeReason, setCloseReason] = useState('');

  const openApprove = () => {
    setApproveQty(Object.fromEntries([...selected.values()].map((r) => [r.indent_line_id, String(Number(r.indent_qty))])));
    setApproveRemarks('');
    setDecisionError(null);
    setApproveOpen(true);
  };

  const afterDecision = (message: string) => {
    toast.success('Indent lines updated', message);
    setSelected(new Map());
    setApproveOpen(false); setRejectOpen(false); setRejectReason(''); setCloseDialog(null); setCloseReason(''); setDecisionError(null);
    void qc.invalidateQueries({ queryKey: ['indent-pending-lines'] });
    void qc.invalidateQueries({ queryKey: ['indents'] });
    void qc.invalidateQueries({ queryKey: ['indent'] });
    void qc.invalidateQueries({ queryKey: ['indents-eligible-lines'] });
  };
  const onDecisionError = (err: unknown) => {
    setDecisionError(err instanceof ApiError || err instanceof Error ? err.message : 'The decision could not be saved.');
    toast.fromError(err);
  };

  const approve = useMutation({
    mutationFn: () => api.post<{ approved: number; message: string }>('/indents/lines/approve', {
      lines: [...selected.values()].map((r) => {
        const v = (approveQty[r.indent_line_id] ?? '').trim();
        // Whole line: the server's default (the indent quantity). Only a smaller quantity is sent.
        return Number(v) === Number(r.indent_qty) ? { indentLineId: r.indent_line_id } : { indentLineId: r.indent_line_id, approvedQty: v };
      }),
      remarks: approveRemarks.trim() || undefined,
    }),
    onSuccess: (res) => afterDecision(res.message ?? `${count(res.approved)} line(s) approved.`),
    onError: onDecisionError,
  });
  const reject = useMutation({
    mutationFn: () => api.post<{ rejected: number; message: string }>('/indents/lines/reject', {
      indentLineIds: [...selected.keys()],
      reason: rejectReason.trim(),
    }),
    onSuccess: (res) => afterDecision(res.message ?? `${count(res.rejected)} line(s) rejected.`),
    onError: onDecisionError,
  });

  const bulkClose = useMutation({
    mutationFn: async () => {
      if (!closeDialog) throw new Error('No action target');
      if (closeDialog.kind === 'reopen') {
        const { line } = closeDialog;
        return api.post<{ message: string }>(`/indents/${line.indent_id}/lines/${line.indent_line_id}/reopen`, {
          reason: closeReason.trim(),
        });
      }
      if (closeDialog.kind === 'filtered') {
        return api.post<{ closed: number; indents: number; message: string }>('/indents/lines/short-close', {
          applyToFiltered: true,
          // exactly the lines this screen lists: its view (or the PO subtab's scope), every page
          filter: pendingLinesParams(filters, false, defaultView, controls.scope),
          reason: closeReason.trim(),
        });
      }
      return api.post<{ closed: number; indents: number; message: string }>('/indents/lines/short-close', {
        indentLineIds: closeDialog.lines.map((l) => l.indent_line_id),
        reason: closeReason.trim(),
      });
    },
    onSuccess: (res) => afterDecision(res.message ?? 'Short-close updated.'),
    onError: onDecisionError,
  });

  const qtyErrors = useMemo(() => Object.fromEntries([...selected.values()].map((r) => [
    r.indent_line_id, approvedQtyError(approveQty[r.indent_line_id] ?? '', r.indent_qty),
  ])), [selected, approveQty]);
  const approveBlocked = Object.values(qtyErrors).some(Boolean);

  const selectedList = [...selected.values()];
  const selectedOrderable = selectedList.filter(isOrderable);
  const selectedClosable = selectedList.filter(isClosable);

  /* ── Columns (Flat mode) ─────────────────────────────────────────────────── */
  const columns: Column<PendingLineRow>[] = [
    ...(hodMode || canShortClose || canCreatePo ? [{
      key: 'pick', header: '', width: '36px', locked: true,
      render: (r: PendingLineRow) => (isSelectable(r) ? (
        <span onClick={(e) => e.stopPropagation()}>
          <TriCheck
            state={selected.has(r.indent_line_id) ? 'all' : 'none'}
            onChange={() => toggle(r)}
            label={`Select ${r.indent_no} line ${r.line_no}`}
          />
        </span>
      ) : null),
    } satisfies Column<PendingLineRow>] : []),
    {
      key: 'srNo', header: 'Sr. No.', width: '64px', align: 'center',
      render: (_r, idx) => {
        const pg = Number(meta?.page ?? 1);
        const ps = Number(meta?.pageSize ?? 50);
        return <span className="num cell-muted">{(pg - 1) * ps + idx + 1}</span>;
      },
    },
    {
      key: 'no', header: 'Indent Number', sortKey: 'indentNo', width: '150px',
      render: (r) => (
        <div>
          <span className="cell-code cell-link" onClick={(e) => { e.stopPropagation(); navigate(`/indents/${r.indent_id}`); }}>
            {r.indent_no}
          </span>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>Line {r.line_no}</div>
        </div>
      ),
    },
    {
      key: 'fy', header: 'FY', sortKey: 'financialYear', width: '88px',
      render: (r) => <span className="cell-muted">{text(fyLabel(r.financial_year))}</span>,
    },
    {
      key: 'date', header: 'Indent Date', sortKey: 'indentDate', width: '110px',
      render: (r) => (
        <div>
          <div>{formatDate(r.indent_date)}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{r.age_days}d ago</div>
        </div>
      ),
    },
    { key: 'dept', header: 'Department', sortKey: 'department', render: (r) => text(r.department_name) },
    {
      key: 'itemCode', header: 'Item Code', sortKey: 'itemCode', width: '130px',
      render: (r) => <span className="cell-code">{r.item_code}</span>,
    },
    {
      key: 'item', header: 'Item Name',
      render: (r) => (
        <div style={{ minWidth: 180, maxWidth: 320 }}>
          <div style={{ fontWeight: 500 }}>{r.item_name || r.item_description}</div>
          {r.item_name && r.item_description && r.item_name !== r.item_description && (
            <div className="cell-wrap" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.item_description}</div>
          )}
          <SpecCell spec={r.item_specification} itemCode={r.item_code} itemName={r.item_name || r.item_description} />
        </div>
      ),
    },
    { key: 'uom', header: 'UOM', width: '74px', align: 'center', render: (r) => text(r.uom_code) },
    { key: 'type', header: 'Indent Type', optional: true, render: (r) => text(r.indent_type_name) },
    {
      key: 'required', header: 'Required By', sortKey: 'requiredDate', width: '110px',
      render: (r) => (
        <span style={r.overdue ? { color: 'var(--danger-600)', fontWeight: 600 } : undefined}
              title={r.overdue ? 'Required date has passed with quantity still pending' : undefined}>
          {r.required_by_date ? formatDate(r.required_by_date) : '—'}
          {r.overdue && <div style={{ fontSize: 'var(--text-2xs)' }}>Overdue</div>}
        </span>
      ),
    },
    { key: 'raised', header: 'Employee', optional: true, render: (r) => text(r.raised_by_name) },
    { key: 'requester', header: 'Requested By', sortKey: 'requester', render: (r) => text(r.requester_name ?? r.raised_by_name) },
    { key: 'iqty', header: 'Indent Qty', align: 'right', sortKey: 'indentQty', render: (r) => <span className="num">{qty(r.indent_qty)}</span> },
    { key: 'aqty', header: 'Approved Qty', align: 'right', optional: mode === 'po', render: (r) => <span className="num">{qty(r.approved_qty)}</span> },
    { key: 'oqty', header: 'Already PO Created Qty', align: 'right', sortKey: 'orderedQty', render: (r) => <span className="num">{qty(r.ordered_qty)}</span> },
    {
      key: 'pqty', header: 'Pending for PO Qty', align: 'right', sortKey: 'pendingPoQty',
      render: (r) => (
        <span className="num" style={{ color: Number(r.pending_po_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)', fontWeight: 600 }}>
          {qty(r.pending_po_qty)}
        </span>
      ),
    },
    {
      key: 'liveStock', header: 'Live Stock', align: 'right',
      render: (r) => <span className="num cell-muted">{r.live_stock_qty != null ? qty(r.live_stock_qty) : '—'}</span>,
    },
    {
      key: 'pendingGrn', header: 'Pending GRN', align: 'right',
      render: (r) => (
        <span className="num" style={{ color: Number(r.pending_grn_qty ?? 0) > 0 ? 'var(--info-700, var(--ink-700))' : 'var(--text-faint)', fontWeight: Number(r.pending_grn_qty ?? 0) > 0 ? 600 : 400 }}>
          {r.pending_grn_qty != null ? qty(r.pending_grn_qty) : '—'}
        </span>
      ),
    },
    {
      key: 'wqty', header: 'Awaiting Approval', align: 'right', optional: true,
      render: (r) => <span className="num">{qty(r.awaiting_approval_qty)}</span>,
    },
    {
      key: 'approval', header: 'Approval', align: 'center',
      render: (r) => (
        <div title={r.approval_evidence ? APPROVAL_EVIDENCE_LABEL[r.approval_evidence] ?? r.approval_evidence : undefined}>
          <StatusBadge status={r.approval_state} />
          {r.approval_evidence === 'UNVERIFIED_IMPORT' && (
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>No approval evidence</div>
          )}
        </div>
      ),
    },
    {
      key: 'order', header: 'Order Status', sortKey: 'orderStatus', align: 'center',
      render: (r) => (
        <div>
          <StatusBadge status={r.order_status} label={ORDER_STATUS_LABEL[r.order_status as keyof typeof ORDER_STATUS_LABEL]} />
          {r.is_closed && (
            <div title={[r.closed_reason, r.closed_by_name ? `by ${r.closed_by_name}` : null].filter(Boolean).join(' · ') || undefined}>
              <Badge tone="closed" plain>Line closed</Badge>
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'pos', header: 'Linked POs', optional: true,
      render: (r) => (
        <div className="cell-wrap" style={{ maxWidth: 220, fontSize: 'var(--text-xs)' }}>
          <div className="cell-code">{text(r.linked_po_nos)}</div>
          {r.linked_suppliers && <div style={{ color: 'var(--text-muted)' }}>{r.linked_suppliers}</div>}
        </div>
      ),
    },
    {
      key: 'postatus', header: 'PO Status', optional: true,
      render: (r) => {
        // text[] from the server; tolerate a comma list too.
        const raw: unknown = r.po_statuses;
        const statuses = Array.isArray(raw) ? (raw as string[])
          : typeof raw === 'string' && raw.trim() ? raw.replace(/[{}]/g, '').split(',').map((s) => s.trim()).filter(Boolean) : [];
        return (
          <div className="row" style={{ gap: 2, flexWrap: 'wrap' }}>
            {statuses.length === 0 ? '—' : [...new Set(statuses)].map((s) => <StatusBadge key={s} status={s} plain />)}
          </div>
        );
      },
    },
    { key: 'indentStatus', header: 'Indent Status', optional: true, align: 'center', render: (r) => <StatusBadge status={r.indent_status} /> },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: '170px',
      render: (r) => (
        <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          {canCreatePo && isOrderable(r) && (
            <Button variant="secondary" size="sm" icon={<ShoppingCart size={12} />} onClick={() => goCreatePo([r])}>
              Create PO
            </Button>
          )}
          {canShortClose && isClosable(r) && (
            <Button variant="ghost" size="sm" icon={<Lock size={12} />} title="Short-close this line"
                    onClick={() => { setCloseReason(''); setDecisionError(null); setCloseDialog({ kind: 'selected', lines: [r] }); }}>
              Short close
            </Button>
          )}
          {canReopen && r.is_closed && !['DRAFT', 'CANCELLED', 'REJECTED'].includes(r.indent_status) && (
            <Button variant="ghost" size="sm" icon={<LockOpen size={12} />} title="Reopen this closed line"
                    onClick={() => { setCloseReason(''); setDecisionError(null); setCloseDialog({ kind: 'reopen', line: r }); }}>
              Reopen
            </Button>
          )}
          <Button variant="ghost" size="sm" title="Open indent & short-close history" onClick={() => navigate(`/indents/${r.indent_id}`)}>
            <ExternalLink size={13} />
          </Button>
        </div>
      ),
    },
  ];

  const set = (key: string) => (v: string | undefined) => setFilters({ [key]: v });
  const panelCount = PANEL_KEYS.filter((k) => {
    const v = filters[k];
    return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== '';
  }).length;
  const panelActive = panelCount > 0;
  const [advOpen, setAdvOpen] = useState(() => panelActive);

  const activeChips: { key: string; label: string; onRemove: () => void }[] = [];
  if (filters.indentNo) activeChips.push({ key: 'indentNo', label: `Indent: ${filters.indentNo}`, onRemove: () => setFilters({ indentNo: undefined }) });
  if (filters.indentId) {
    // p8: the indent page links here by id; the chip names it by number and FY once the rows say so.
    const head = rows.find((r) => String(r.indent_id) === String(filters.indentId));
    activeChips.push({
      key: 'indentId',
      label: `Indent: ${head ? withFy(head.indent_no, head.financial_year) : `#${String(filters.indentId)}`}`,
      onRemove: () => setFilters({ indentId: undefined }),
    });
  }
  if (filters.itemCode) activeChips.push({ key: 'itemCode', label: `Item code: ${filters.itemCode}`, onRemove: () => setFilters({ itemCode: undefined }) });
  if (filters.itemName) activeChips.push({ key: 'itemName', label: `Item name: ${filters.itemName}`, onRemove: () => setFilters({ itemName: undefined }) });
  if (filters.requestedByName) activeChips.push({ key: 'requestedByName', label: `Requested by: ${filters.requestedByName}`, onRemove: () => setFilters({ requestedByName: undefined }) });
  if (filters.requiredDateFrom || filters.requiredDateTo) {
    activeChips.push({
      key: 'reqDate',
      label: `Required: ${filters.requiredDateFrom ?? '…'} → ${filters.requiredDateTo ?? '…'}`,
      onRemove: () => setFilters({ requiredDateFrom: undefined, requiredDateTo: undefined }),
    });
  }
  if (filters.approvalStatus && String(filters.approvalStatus).trim()) {
    activeChips.push({ key: 'approvalStatus', label: `Approval: ${String(filters.approvalStatus)}`, onRemove: () => setFilters({ approvalStatus: undefined }) });
  }
  if (filters.orderStatus && (Array.isArray(filters.orderStatus) ? filters.orderStatus.length > 0 : String(filters.orderStatus).trim())) {
    const val = Array.isArray(filters.orderStatus) ? filters.orderStatus.join(', ') : String(filters.orderStatus);
    activeChips.push({ key: 'orderStatus', label: `Order status: ${val}`, onRemove: () => setFilters({ orderStatus: undefined }) });
  }
  if (filters.poStatus && String(filters.poStatus).trim()) {
    activeChips.push({ key: 'poStatus', label: `PO status: ${String(filters.poStatus)}`, onRemove: () => setFilters({ poStatus: undefined }) });
  }
  if (filters.pendingQtyMin || filters.pendingQtyMax) {
    activeChips.push({
      key: 'pendingQty',
      label: `Pending qty: ${filters.pendingQtyMin ?? '0'}–${filters.pendingQtyMax ?? '∞'}`,
      onRemove: () => setFilters({ pendingQtyMin: undefined, pendingQtyMax: undefined }),
    });
  }

  return (
    <>
      <PageHeader
        title={mode === 'po' ? 'Indent Pending For PO' : 'Indent Pending for PO'}
        subtitle={mode === 'po'
          ? 'Only lines still pending for a purchase order: approved, open, pending quantity above zero. Closed, short-closed, cancelled and rejected lines are not listed.'
          : 'Every indent line with its HOD approval, what is ordered, and what is still pending for a purchase order'}
        breadcrumbs={mode === 'po'
          ? [{ label: 'Purchase Order', to: '/purchase-orders' }, { label: 'Indent Pending For PO' }]
          : [{ label: 'Purchase Indent', to: '/indents' }, { label: 'Pending for PO' }]}
        actions={
          <>
            {mode === 'po' && canCreatePo && (
              <Button variant="primary" size="sm" icon={<ShoppingCart size={14} />} onClick={() => navigate('/purchase-orders/new')}>
                Create Purchase Order
              </Button>
            )}
            {(can('indent.export') || (mode === 'po' && can('po.export'))) && (
              <Button variant="secondary" size="sm" icon={<Download size={13} />}
                      onClick={() => void download(`/indents/pending-lines/export${exportQuery}`, 'indent-pending-for-po.xlsx')}>
                Export to Excel
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => navigate(mode === 'po' ? '/purchase-orders' : '/indents')}>
              {mode === 'po' ? 'All purchase orders' : 'All indents'}
            </Button>
          </>
        }
      />

      {totals && (
        <StatGrid min={180} style={{ marginBottom: 'var(--sp-4)' }}>
          <StatTile label="Lines" value={count(totals.lineCount)} sub={`${count(totals.indentCount)} indent(s)`} />
          <StatTile label="Indent Qty" value={qty(totals.totalIndentQty)} uomRows={totals.byUom} uomMeasure="indentQty" uomScope={uomScope} />
          <StatTile label="Approved Qty" value={qty(totals.totalApprovedQty)} uomRows={totals.byUom} uomMeasure="approvedQty" uomScope={uomScope} tone="success" />
          <StatTile label="Ordered Qty" value={qty(totals.totalOrderedQty)} uomRows={totals.byUom} uomMeasure="orderedQty" uomScope={uomScope} tone="info" />
          <StatTile label="Pending PO Qty" value={qty(totals.totalPendingPoQty)} uomRows={totals.byUom} uomMeasure="pendingPoQty" uomScope={uomScope} tone={Number(totals.totalPendingPoQty) > 0 ? 'warning' : 'default'} />
          <StatTile label="Awaiting HOD Approval" value={qty(totals.totalAwaitingApprovalQty)} uomRows={totals.byUom} uomMeasure="awaitingApprovalQty" uomScope={uomScope} tone={Number(totals.totalAwaitingApprovalQty) > 0 ? 'warning' : 'default'} />
        </StatGrid>
      )}

      {controls.showViews && (
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <Tabs
            ariaLabel="Indent line views"
            tabs={PENDING_VIEWS.map((v) => ({ key: v.key, label: v.label, count: viewCounts[v.key] ?? (meta ? 0 : undefined) }))}
            active={view}
            onChange={(k) => setFilters({ view: k === defaultView ? undefined : k, decidableOnly: k === 'PENDING_HOD' ? filters.decidableOnly as string | undefined : undefined })}
          />
        </div>
      )}
      {mode === 'po' && <PoSubTabs active="awaiting" counts={{ awaiting: meta?.total }} />}

      {/* Global search, date presets, department, indent type, supplier, order status, sort, and collapsible advanced panel */}
      <FilterBar
        filters={filters} setFilters={setFilters} activeCount={activeCount}
        clearKeep={['view', 'decidableOnly', 'pageSize']}
        clearFilters={(keep = []) => clearFilters([...keep, 'view', 'decidableOnly', 'pageSize'])}
        show={['dateRange', 'financialYear', 'department', 'indentType', 'supplier', 'uom', 'orderStatus']}
        orderStatusOptions={ORDER_STATUS_OPTIONS}
        financialYearOptions={financialYears.options}
        search={{
          value: filters.search as string | undefined,
          onChange: (v) => setFilters({ search: v }),
          placeholder: 'Search indent, item, PO, supplier, requester…',
          width: 260,
        }}
        sort={{
          options: [
            { value: 'indentDate', label: 'Indent Date' },
            { value: 'indentNo', label: 'Indent No' },
            { value: 'financialYear', label: 'Financial Year' },
            { value: 'requiredDate', label: 'Required Date' },
            { value: 'pendingPoQty', label: 'Pending PO Qty' },
            { value: 'indentQty', label: 'Indent Qty' },
            { value: 'orderedQty', label: 'Ordered Qty' },
            { value: 'itemCode', label: 'Item Code' },
            { value: 'department', label: 'Department' },
            { value: 'requester', label: 'Requester' },
            { value: 'orderStatus', label: 'Order Status' },
          ],
          sortBy: filters.sortBy as string | undefined,
          sortDir: filters.sortDir as 'asc' | 'desc' | undefined,
          onChange: (sortBy, sortDir) => setFilters({ sortBy, sortDir }),
        }}
        advanced={{
          open: advOpen,
          onToggle: () => setAdvOpen((o) => !o),
          count: panelCount,
        }}
        activeChips={activeChips}
      />

      {advOpen && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <CardBody>
            <div className="form-grid">
              <Field label="Indent No">
                <TextFilter value={filters.indentNo as string | undefined} onCommit={set('indentNo')} placeholder="e.g. ZI/RM/0005" ariaLabel="Indent number" />
              </Field>
              <Field label="Required date from">
                <TextFilter type="date" value={filters.requiredDateFrom as string | undefined} onCommit={set('requiredDateFrom')} ariaLabel="Required date from" />
              </Field>
              <Field label="Required date to">
                <TextFilter type="date" value={filters.requiredDateTo as string | undefined} onCommit={set('requiredDateTo')} ariaLabel="Required date to" />
              </Field>
              <Field label="Item code">
                <TextFilter value={filters.itemCode as string | undefined} onCommit={set('itemCode')} placeholder="Contains…" ariaLabel="Item code" />
              </Field>
              <Field label="Item name">
                <TextFilter value={filters.itemName as string | undefined} onCommit={set('itemName')} placeholder="Contains…" ariaLabel="Item name" />
              </Field>
              <Field label="Employee" hint="Raised by (the indent's ERP user)">
                <RequesterSelect
                  value={filters.userId?.[0] ? Number(filters.userId[0]) : null}
                  onChange={(id) => setFilters({ userId: id != null ? [String(id)] : undefined })}
                  placeholder="Any employee"
                />
              </Field>
              <Field label="Requested By" hint="A person in the employee list">
                <RequesterSelect
                  value={filters.requesterId?.[0] ? Number(filters.requesterId[0]) : null}
                  onChange={(id) => setFilters({ requesterId: id != null ? [String(id)] : undefined })}
                  placeholder="Any requester"
                />
              </Field>
              <Field label="Requested By (name)" hint="Also finds names imported from the sheet">
                <TextFilter value={filters.requestedByName as string | undefined} onCommit={set('requestedByName')} placeholder="Contains…" ariaLabel="Requested by name" />
              </Field>
              <Field label="Approval status">
                <Select
                  value={(filters.approvalStatus as string | undefined) ?? ''}
                  placeholder="Any approval status"
                  options={APPROVAL_STATE_OPTIONS}
                  onChange={(e) => setFilters({ approvalStatus: e.target.value || undefined })}
                />
              </Field>
              <Field label="Order status">
                <Select
                  value={Array.isArray(filters.orderStatus) ? (filters.orderStatus[0] ?? '') : ((filters.orderStatus as string | undefined) ?? '')}
                  placeholder="Any order status"
                  options={ORDER_STATUS_OPTIONS}
                  onChange={(e) => setFilters({ orderStatus: e.target.value ? [e.target.value] : undefined })}
                />
              </Field>
              <Field label="PO status">
                <Select
                  value={(filters.poStatus as string | undefined) ?? ''}
                  placeholder="Any PO status"
                  options={PO_STATUS_OPTIONS}
                  onChange={(e) => setFilters({ poStatus: e.target.value || undefined })}
                />
              </Field>
              <Field label="Pending PO Qty from">
                <TextFilter type="number" numeric value={filters.pendingQtyMin as string | undefined} onCommit={set('pendingQtyMin')} placeholder="Min" ariaLabel="Pending PO quantity minimum" />
              </Field>
              <Field label="Pending PO Qty to">
                <TextFilter type="number" numeric value={filters.pendingQtyMax as string | undefined} onCommit={set('pendingQtyMax')} placeholder="Max" ariaLabel="Pending PO quantity maximum" />
              </Field>
              <Field label=" ">
                <Button variant="ghost" size="sm" icon={<RotateCcw size={13} />} disabled={!panelActive}
                        onClick={() => setFilters(Object.fromEntries(PANEL_KEYS.map((k) => [k, undefined])))}>
                  Clear these filters
                </Button>
              </Field>
            </div>
          </CardBody>
        </Card>
      )}

      {/* ── Mode switch + selection action bar ───────────────────────────────── */}
      <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'center', marginBottom: 'var(--sp-2)' }}>
        <div className="row" style={{ gap: 4 }}>
          <Button variant={displayMode === 'grouped' ? 'primary' : 'secondary'} size="sm" icon={<Layers size={13} />}
                  onClick={() => setDisplayMode('grouped')}>
            Grouped by Indent
          </Button>
          <Button variant={displayMode === 'flat' ? 'primary' : 'secondary'} size="sm" icon={<List size={13} />}
                  onClick={() => setDisplayMode('flat')}>
            Flat Lines
          </Button>
        </div>
        {displayMode === 'grouped' && indentGroups.length > 0 && (
          <div className="row" style={{ gap: 4 }}>
            <Button variant="ghost" size="sm" onClick={expandAllIndents}>Expand all</Button>
            <Button variant="ghost" size="sm" onClick={collapseAllIndents}>Collapse all</Button>
          </div>
        )}
        {hodMode && (
          <Checkbox
            label="Only lines I can approve"
            checked={decidableOnly}
            onChange={(v) => setFilters({ decidableOnly: v ? 'true' : undefined })}
          />
        )}
        {selectableRows.length > 0 && (
          <span className="row" style={{ gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
            <TriCheck state={allState} onChange={toggleAll} label="Select every eligible line on this page" />
            Select all {count(selectableRows.length)} on this page
          </span>
        )}
      </div>

      {(hodMode || canCreatePo || canShortClose) && (
        <div style={{ marginBottom: 'var(--sp-3)' }}>
          <SelectionBar
            empty={selected.size === 0}
            text={selected.size === 0
              ? (hodMode ? 'Tick the lines to approve, reject or short-close' : canShortClose ? 'Tick lines or indents to Create PO or Short-Close' : 'Tick lines or indents to Create PO')
              : `${count(selected.size)} line(s) selected`}
            sub={hodMode
              ? 'Only an authorised HOD of the indent department, or a Purchase HOD, can decide.'
              : 'Every indent line keeps its own identity (repeated item lines stay separate).'}
          >
            {hodMode && canApprove && (
              <Button variant="success" size="sm" icon={<CheckCircle2 size={13} />} disabled={selected.size === 0} onClick={openApprove}>
                Approve…
              </Button>
            )}
            {hodMode && canReject && (
              <Button variant="danger" size="sm" icon={<XCircle size={13} />} disabled={selected.size === 0}
                      onClick={() => { setRejectReason(''); setDecisionError(null); setRejectOpen(true); }}>
                Reject…
              </Button>
            )}
            {canCreatePo && (
              <Button variant="primary" size="sm" icon={<ShoppingCart size={13} />} disabled={selectedOrderable.length === 0}
                      onClick={() => goCreatePo(selectedOrderable)}>
                Create PO{selectedOrderable.length > 0 ? ` (${selectedOrderable.length})` : ''}
              </Button>
            )}
            {canShortClose && (
              <Button variant="danger" size="sm" icon={<Lock size={13} />} disabled={selectedClosable.length === 0}
                      onClick={() => { setCloseReason(''); setDecisionError(null); setCloseDialog({ kind: 'selected', lines: selectedClosable }); }}>
                Short close selected{selectedClosable.length > 0 ? ` (${selectedClosable.length})` : ''}…
              </Button>
            )}
            {controls.shortCloseAllFiltered && canShortClose && (meta?.total ?? rows.length) > 0 && (
              <Button variant="secondary" size="sm" icon={<Lock size={13} />}
                      onClick={() => { setCloseReason(''); setDecisionError(null); setCloseDialog({ kind: 'filtered' }); }}>
                Short close all filtered ({count(meta?.total ?? rows.length)})…
              </Button>
            )}
          </SelectionBar>
        </div>
      )}

      {displayMode === 'grouped' ? (
        <Card>
          {list.isLoading ? (
            <CardBody><Skeleton h={220} /></CardBody>
          ) : list.error ? (
            <CardBody><ErrorState error={list.error} onRetry={() => void list.refetch()} /></CardBody>
          ) : indentGroups.length === 0 ? (
            <CardBody>
              <EmptyState
                title="No indent lines found"
                message={activeCount > 0 || view !== 'ALL' ? 'No indent lines match this view and these filters.' : 'No indent lines yet.'}
              />
            </CardBody>
          ) : (
            <>
              <div className="table-wrap">
                <table className="table table-compact pick-table">
                  <thead>
                    <tr>
                      <th style={{ width: 38 }}>
                        {selectableRows.length > 0 && (
                          <TriCheck state={allState} onChange={toggleAll} label="Select all eligible lines on page" />
                        )}
                      </th>
                      <th style={{ width: 34 }} />
                      <th>Indent / Line &amp; Item</th>
                      <th>Department / Requester</th>
                      <th className="right">Indent Qty</th>
                      <th className="right">Approved</th>
                      <th className="right">Ordered</th>
                      <th className="right">Pending PO</th>
                      <th className="right">Live Stock</th>
                      <th className="right">Pending GRN</th>
                      <th style={{ textAlign: 'center' }}>Status</th>
                      <th className="right">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {indentGroups.map((g) => {
                      const head = g.rows[0]!;
                      const isExpanded = expandedIndents.has(head.indent_id);
                      const groupClosable = g.rows.filter(isClosable);
                      const groupOrderable = g.rows.filter(isOrderable);
                      const groupStateVal = groupState(selected, g.rows, (r) => r.indent_line_id, isSelectable);
                      const groupPickable = g.rows.some((r) => isSelectable(r) || selected.has(r.indent_line_id));
                      const sumIndent = g.rows.reduce((s, r) => s + Number(r.indent_qty || 0), 0);
                      const sumApproved = g.rows.reduce((s, r) => s + Number(r.approved_qty || 0), 0);
                      const sumOrdered = g.rows.reduce((s, r) => s + Number(r.ordered_qty || 0), 0);
                      const sumPending = g.rows.reduce((s, r) => s + Number(r.pending_po_qty || 0), 0);
                      const anyOverdue = g.rows.some((r) => r.overdue);
                      return [
                        <tr
                          key={`grp-${head.indent_id}`}
                          className="pick-group"
                          style={{ cursor: 'pointer' }}
                          tabIndex={0}
                          onClick={() => toggleIndentExpand(head.indent_id)}
                          onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                            onToggle: groupPickable ? () => toggleMany(g.rows) : undefined,
                            onEnter: () => toggleIndentExpand(head.indent_id),
                          })}
                        >
                          <td onClick={(e) => e.stopPropagation()}>
                            {groupPickable && (
                              <TriCheck state={groupStateVal} onChange={() => toggleMany(g.rows)}
                                        label={`Select eligible lines of indent ${head.indent_no}`} />
                            )}
                          </td>
                          <td>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              style={{ padding: '2px 4px' }}
                              aria-label={isExpanded ? `Collapse ${head.indent_no}` : `Expand ${head.indent_no}`}
                              onClick={(e) => { e.stopPropagation(); toggleIndentExpand(head.indent_id); }}
                            >
                              {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                            </button>
                          </td>
                          <td>
                            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                              <span className="cell-code cell-link" style={{ fontSize: 'var(--text-md)' }}
                                    onClick={(e) => { e.stopPropagation(); navigate(`/indents/${head.indent_id}`); }}>
                                {head.indent_no}
                              </span>
                              <FyBadge fy={head.financial_year} />
                              <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>
                                {formatDate(head.indent_date)} ({head.age_days}d ago)
                                {head.indent_type_name ? ` · ${head.indent_type_name}` : ''}
                                {head.suggested_supplier_name ? ` · Supplier: ${head.suggested_supplier_name}` : ''}
                              </span>
                              <Badge tone="neutral" plain>{countWords(g.rows.length, 'line')}</Badge>
                              {anyOverdue && <Badge tone="danger" plain>Overdue</Badge>}
                            </div>
                          </td>
                          <td style={{ fontWeight: 400, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                            <div>{text(head.department_name)}</div>
                            <div>Req: {text(head.requester_name ?? head.raised_by_name)}</div>
                          </td>
                          <td className="right num">{qty(sumIndent)}</td>
                          <td className="right num">{qty(sumApproved)}</td>
                          <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(sumOrdered)}</td>
                          <td className="right num" style={{ fontWeight: 700, color: sumPending > 0 ? 'var(--warning-700)' : 'var(--text-faint)' }}>
                            {qty(sumPending)}
                          </td>
                          <td className="right num cell-muted">—</td>
                          <td className="right num cell-muted">—</td>
                          <td style={{ textAlign: 'center' }}>
                            <StatusBadge status={head.indent_status} />
                          </td>
                          <td className="right" onClick={(e) => e.stopPropagation()}>
                            <div className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                              {canCreatePo && groupOrderable.length > 0 && (
                                <Button variant="primary" size="sm" icon={<ShoppingCart size={12} />}
                                        onClick={() => goCreatePo(groupOrderable)}>
                                  Create PO
                                </Button>
                              )}
                              {canShortClose && groupClosable.length > 0 && (
                                <Button variant="danger" size="sm" icon={<Lock size={12} />}
                                        onClick={() => { setCloseReason(''); setDecisionError(null); setCloseDialog({ kind: 'selected', lines: groupClosable }); }}>
                                  Short close
                                </Button>
                              )}
                              <Button variant="ghost" size="sm" title="Open indent & short-close history"
                                      onClick={() => navigate(`/indents/${head.indent_id}`)}>
                                <ExternalLink size={13} />
                              </Button>
                            </div>
                          </td>
                        </tr>,
                        ...(isExpanded ? g.rows.map((r) => {
                          const on = selected.has(r.indent_line_id);
                          const selectable = isSelectable(r);
                          return (
                            <tr
                              key={r.indent_line_id}
                              className={`pick-line ${on ? 'is-picked' : ''}`}
                              style={{ background: 'var(--surface-zebra, #f8fafc)' }}
                              tabIndex={0}
                              onClick={() => { if (selectable) toggle(r); }}
                              onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                                onToggle: selectable ? () => toggle(r) : undefined,
                                disabled: !selectable,
                              })}
                            >
                              <td style={{ paddingLeft: 18 }} onClick={(e) => e.stopPropagation()}>
                                {selectable && (
                                  <TriCheck state={on ? 'all' : 'none'} onChange={() => toggle(r)}
                                            label={`Select ${r.indent_no} line ${r.line_no}`} />
                                )}
                              </td>
                              <td className="right" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-faint)' }}>
                                L{r.line_no}
                              </td>
                              <td>
                                <div className="cell-code">{r.item_code}</div>
                                <div style={{ fontWeight: 500 }}>{r.item_description}</div>
                                <SpecCell spec={r.item_specification} itemCode={r.item_code} itemName={r.item_description} />
                                {r.linked_po_nos && (
                                  <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>
                                    PO: <span className="cell-code">{r.linked_po_nos}</span>
                                    {r.linked_suppliers ? ` (${r.linked_suppliers})` : ''}
                                  </div>
                                )}
                              </td>
                              <td style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                                {r.required_by_date ? (
                                  <span style={r.overdue ? { color: 'var(--danger-600)', fontWeight: 600 } : undefined}>
                                    Req by: {formatDate(r.required_by_date)}{r.overdue ? ' · Overdue' : ''}
                                  </span>
                                ) : '—'}
                              </td>
                              <td className="right num">{qty(r.indent_qty)} {r.uom_code ?? ''}</td>
                              <td className="right num">{qty(r.approved_qty)}</td>
                              <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(r.ordered_qty)}</td>
                              <td className="right num" style={{ fontWeight: 600, color: Number(r.pending_po_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)' }}>
                                {qty(r.pending_po_qty)} {r.uom_code ?? ''}
                              </td>
                              <td className="right num cell-muted">{r.live_stock_qty != null ? qty(r.live_stock_qty) : '—'}</td>
                              <td className="right num" style={{ color: Number(r.pending_grn_qty ?? 0) > 0 ? 'var(--info-700, var(--ink-700))' : 'var(--text-faint)', fontWeight: Number(r.pending_grn_qty ?? 0) > 0 ? 600 : 400 }}>
                                {r.pending_grn_qty != null ? qty(r.pending_grn_qty) : '—'}
                              </td>
                              <td style={{ textAlign: 'center' }}>
                                <div className="row" style={{ gap: 4, justifyContent: 'center', flexWrap: 'wrap' }}>
                                  <StatusBadge status={r.approval_state} plain />
                                  <StatusBadge status={r.order_status} label={ORDER_STATUS_LABEL[r.order_status as keyof typeof ORDER_STATUS_LABEL]} plain />
                                  {r.is_closed && (
                                    <span title={[r.closed_reason, r.closed_by_name ? `by ${r.closed_by_name}` : null, r.closed_at ? formatDate(r.closed_at) : null].filter(Boolean).join(' · ') || undefined}>
                                      <Badge tone="closed" plain>Closed</Badge>
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="right" onClick={(e) => e.stopPropagation()}>
                                <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                                  {canCreatePo && isOrderable(r) && (
                                    <Button variant="secondary" size="sm" icon={<ShoppingCart size={12} />} onClick={() => goCreatePo([r])}>
                                      Create PO
                                    </Button>
                                  )}
                                  {canShortClose && isClosable(r) && (
                                    <Button variant="ghost" size="sm" icon={<Lock size={12} />}
                                            onClick={() => { setCloseReason(''); setDecisionError(null); setCloseDialog({ kind: 'selected', lines: [r] }); }}>
                                      Short close
                                    </Button>
                                  )}
                                  {canReopen && r.is_closed && !['DRAFT', 'CANCELLED', 'REJECTED'].includes(r.indent_status) && (
                                    <Button variant="ghost" size="sm" icon={<LockOpen size={12} />}
                                            onClick={() => { setCloseReason(''); setDecisionError(null); setCloseDialog({ kind: 'reopen', line: r }); }}>
                                      Reopen
                                    </Button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        }) : []),
                      ];
                    })}
                  </tbody>
                </table>
              </div>
              {meta && meta.total > 0 && (
                <div className="table-pager no-print">
                  <span className="num">
                    Showing{' '}
                    <strong style={{ color: 'var(--text-1)', fontWeight: 600 }}>
                      {((meta.page - 1) * meta.pageSize + 1).toLocaleString('en-IN')}–
                      {Math.min(meta.page * meta.pageSize, meta.total).toLocaleString('en-IN')}
                    </strong>{' '}
                    of <strong style={{ color: 'var(--text-1)', fontWeight: 600 }}>{meta.total.toLocaleString('en-IN')}</strong> lines
                    ({count(indentGroups.length)} indent(s) on this page)
                  </span>
                  <div className="divider-v" style={{ height: 18 }} />
                  <label className="row" style={{ gap: 6 }}>
                    Rows
                    <select
                      className="select input-sm"
                      style={{ width: 76 }}
                      value={meta.pageSize}
                      onChange={(e) => setFilters({ pageSize: Number(e.target.value) })}
                      aria-label="Rows per page"
                    >
                      {[25, 50, 100, 200, 500].map((s) => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </label>
                  <div className="spacer" />
                  {meta.totalPages > 1 && (
                    <div className="row" style={{ gap: 6 }}>
                      <Button variant="secondary" size="sm" disabled={!meta.hasPrev} onClick={() => setFilters({ page: meta.page - 1 }, { resetPage: false })}>
                        Prev
                      </Button>
                      <span className="num" style={{ fontSize: 'var(--text-xs)' }}>
                        Page {meta.page} / {meta.totalPages}
                      </span>
                      <Button variant="secondary" size="sm" disabled={!meta.hasNext} onClick={() => setFilters({ page: meta.page + 1 }, { resetPage: false })}>
                        Next
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </Card>
      ) : (
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(r) => r.indent_line_id}
          loading={list.isLoading}
          error={list.error}
          onRetry={() => void list.refetch()}
          storageKey="indent-pending-lines"
          sortBy={filters.sortBy as string}
          sortDir={filters.sortDir as 'asc' | 'desc'}
          onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
          meta={meta}
          onPageChange={(page) => setFilters({ page }, { resetPage: false })}
          onPageSizeChange={(pageSize) => setFilters({ pageSize })}
          onRowClick={(r) => { if (isSelectable(r)) toggle(r); else navigate(`/indents/${r.indent_id}`); }}
          emptyTitle="No indent lines found"
          emptyMessage={activeCount > 0 || view !== 'ALL' ? 'No indent lines match this view and these filters.' : 'No indent lines yet.'}
        />
      )}

      <Modal
        open={approveOpen}
        onClose={() => setApproveOpen(false)}
        busy={approve.isPending}
        size="lg"
        title={`Approve ${count(selected.size)} indent line(s)`}
        subtitle="The approved quantity defaults to the indent quantity; enter a smaller one to approve part of a line."
        footer={
          <>
            <Button variant="secondary" onClick={() => setApproveOpen(false)} disabled={approve.isPending}>Cancel</Button>
            <Button variant="success" loading={approve.isPending} disabled={approveBlocked || selected.size === 0} onClick={() => approve.mutate()}>
              Approve
            </Button>
          </>
        }
      >
        {decisionError && <div style={{ marginBottom: 'var(--sp-3)' }}><Banner tone="danger">{decisionError}</Banner></div>}
        <div className="table-wrap">
          <table className="table table-compact">
            <thead>
              <tr><th>Indent</th><th>Item</th><th className="right">Indent Qty</th><th className="right">Already ordered</th><th style={{ width: 150 }}>Approve Qty</th></tr>
            </thead>
            <tbody>
              {[...selected.values()].map((r) => (
                <tr key={r.indent_line_id}>
                  <td className="cell-code">{r.indent_no} · L{r.line_no}</td>
                  <td className="cell-wrap" style={{ maxWidth: 260 }}>{r.item_code} — {r.item_description}</td>
                  <td className="right num">{qty(r.indent_qty)}</td>
                  <td className="right num">{qty(r.ordered_qty)}</td>
                  <td>
                    <Input
                      numeric value={approveQty[r.indent_line_id] ?? ''} invalid={Boolean(qtyErrors[r.indent_line_id])}
                      aria-label={`Approved quantity for ${r.indent_no} line ${r.line_no}`}
                      onChange={(e) => setApproveQty((p) => ({ ...p, [r.indent_line_id]: e.target.value }))}
                    />
                    {qtyErrors[r.indent_line_id] && <div className="field-error" style={{ fontSize: 'var(--text-2xs)' }}>{qtyErrors[r.indent_line_id]}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div style={{ marginTop: 'var(--sp-3)' }}>
          <Field label="Remarks" hint="Optional; recorded with the approval">
            <Input value={approveRemarks} onChange={(e) => setApproveRemarks(e.target.value)} maxLength={500} />
          </Field>
        </div>
      </Modal>

      <ConfirmDialog
        open={rejectOpen}
        onClose={() => { setRejectOpen(false); setRejectReason(''); }}
        onConfirm={() => reject.mutate()}
        loading={reject.isPending}
        title={`Reject ${count(selected.size)} indent line(s)?`}
        confirmLabel="Reject"
        variant="danger"
        requireReason
        reasonLabel="Rejection reason"
        reasonValue={rejectReason}
        onReasonChange={setRejectReason}
        message={
          <>
            {decisionError && <div style={{ marginBottom: 'var(--sp-3)' }}><Banner tone="danger">{decisionError}</Banner></div>}
            The selected lines will not be offered for purchase orders. The reason is recorded on each line and in the audit trail.
          </>
        }
      />

      <ConfirmDialog
        open={Boolean(closeDialog)}
        onClose={() => { setCloseDialog(null); setCloseReason(''); setDecisionError(null); }}
        onConfirm={() => bulkClose.mutate()}
        loading={bulkClose.isPending}
        title={
          closeDialog?.kind === 'reopen'
            ? `Reopen ${closeDialog.line.indent_no} L${closeDialog.line.line_no}?`
            : closeDialog?.kind === 'filtered'
              ? `Short-close all open lines in filtered view?`
              : `Short-close ${count(closeDialog?.lines.length ?? 0)} indent line(s)?`
        }
        confirmLabel={closeDialog?.kind === 'reopen' ? 'Reopen line' : 'Short-close'}
        variant={closeDialog?.kind === 'reopen' ? 'primary' : 'danger'}
        requireReason
        reasonLabel={closeDialog?.kind === 'reopen' ? 'Reason for reopening' : 'Short-close reason'}
        reasonValue={closeReason}
        onReasonChange={setCloseReason}
        message={
          <>
            {decisionError && <div style={{ marginBottom: 'var(--sp-3)' }}><Banner tone="danger">{decisionError}</Banner></div>}
            {closeDialog?.kind === 'reopen' ? (
              <>The line&apos;s remaining approved quantity becomes pending for a purchase order again, and this action is recorded in the line history and audit trail.</>
            ) : closeDialog?.kind === 'filtered' ? (
              <>Every currently open line matching your active view and filters (up to 2,000 lines across all pages) will be short-closed, releasing remaining unordered quantities. History and audit entries are recorded per line.</>
            ) : (
              <>Remaining unordered quantity on the selected {count(closeDialog?.lines.length ?? 0)} line(s) will be released and marked complete in line history and the audit trail.</>
            )}
          </>
        }
      />
    </>
  );
}
