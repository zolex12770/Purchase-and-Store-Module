/**
 * p9: the live management Dashboard (owner, 4-Dec).
 *
 * The whole purchase-to-store cycle on one screen, live: the sequential flow from indent
 * to completion, every module's figures, trends, department-wise pending work and
 * performance. Every figure is read from the ERP as it is now:
 *
 *   • a card's number is the total (or status count) of a list endpoint under the
 *     screen's filters, and pressing the card opens EXACTLY those records in a popup
 *     (components/premium/DrillDialog.tsx); a record there opens its own screen;
 *   • "open now" figures (approvals, queues, pending receipts) count everything still
 *     open, whatever its date; flow figures (raised, posted, completed) follow the period;
 *   • nothing is sampled or made up: a figure that cannot load says so.
 *
 * Every panel is asked for only when the user's rights can load it, and a department-
 * bound user (HOD, employee) is held to their own department (lib/workScope.ts).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useIsFetching, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  Activity, ArrowDownToLine, ArrowUpFromLine, BadgeCheck, Boxes, Building2, CalendarRange, CircleCheck, CircleX,
  ClipboardCheck, ClipboardList, FilePenLine, FileText, Gauge, Hourglass, IndianRupee, Layers, PackageCheck,
  PackageOpen, RefreshCw, ShieldCheck, ShoppingCart, Siren, Sparkles, Timer, TrendingUp, TriangleAlert, Truck,
  Undo2, Warehouse, Workflow,
} from 'lucide-react';
import { api, qs, type PageMeta } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useLookupOptions } from '../lib/masters';
import { PageHeader } from '../layout/AppShell';
import { Button, Select } from '../components/ui';
import { useDebounced } from '../components/simple';
import { TrendChart, type TrendPoint } from '../components/charts';
import type { MetricValue } from '../components/KpiCard';
import { LuxBars, LuxFlow, LuxGrid, LuxKpi, LuxPanelState as PanelState, LuxRibbon, LuxRing, LuxSection, type BarDatum, type FlowStage, type LuxTone } from '../components/premium/Lux';
import { useDrill } from '../components/premium/DrillDialog';
import {
  grnSource, indentLineSource, indentSource, ledgerSource, poSource, qcSource, receiptLineSource, requisitionSource, stockSource,
  type DrillSource,
} from '../lib/drillSources';
import { LIVE_REFRESH_MS, countText, useListMeta, useSourceCount, type SourceCount } from '../lib/liveCounts';
import { customRangeError, dashboardDepartmentLock, financialYearStart } from '../lib/workScope';
import { periodRange } from '../lib/analysis';
import { daysAgo, formatDateTime, money, moneyCompact, qty, startOfMonth, today } from '../lib/format';
import { formatUomTotals, isUsableUom, type UomTotalRow } from '../lib/uomFormat';

/* ── Period ───────────────────────────────────────────────────────────────── */

type PeriodKey = 'fy' | 'month' | '30d' | 'today' | 'all' | 'custom';

const PERIODS: { key: Exclude<PeriodKey, 'custom'>; label: string; range: () => { dateFrom: string; dateTo: string } }[] = [
  { key: 'fy', label: 'This financial year', range: () => ({ dateFrom: financialYearStart(), dateTo: today() }) },
  { key: 'month', label: 'This month', range: () => ({ dateFrom: startOfMonth(0), dateTo: today() }) },
  { key: '30d', label: 'Last 30 days', range: () => ({ dateFrom: daysAgo(30), dateTo: today() }) },
  { key: 'today', label: 'Today', range: () => ({ dateFrom: today(), dateTo: today() }) },
  { key: 'all', label: 'All dates', range: () => ({ dateFrom: '', dateTo: '' }) },
];

/* ── Figures ──────────────────────────────────────────────────────────────── */

/** The query keys this screen's figures live under (Refresh re-asks them all). */
const LIVE_KEYS = new Set(['live-count', 'live-meta', 'live-dash', 'drill', 'drill-all', 'grn-po-items-pending']);

type StatusMeta = PageMeta & { statusCounts?: Record<string, number> };

/** A figure as a card shows it: its value (undefined while unknown), load state and error. */
interface Fig { value: number | undefined; loading: boolean; error: unknown; capped?: boolean }

/** A requisition is complete when FULLY_ISSUED, or CLOSED (issued with a line short-closed). */
const REQ_COMPLETED = ['FULLY_ISSUED', 'CLOSED'];

/** The list's total, or the sum of the named statuses in its status counts (same filters). */
function fromMeta(q: UseQueryResult<StatusMeta>, statuses?: string[]): Fig {
  const d = q.data;
  const value = d == null ? undefined
    : statuses ? statuses.reduce((s, k) => s + Number(d.statusCounts?.[k] ?? 0), 0)
    : Number(d.total ?? 0);
  return { value, loading: q.isLoading, error: q.isError && !d ? q.error : null };
}

function fromCount(q: UseQueryResult<SourceCount>): Fig {
  return { value: q.data?.total, capped: q.data?.capped, loading: q.isLoading, error: q.isError && !q.data ? q.error : null };
}

const figText = (f: Fig): string | null => (f.value == null ? null : countText({ total: f.value, capped: Boolean(f.capped) }));

/** A KPI tile: the figure, and the records behind it (one source for the count and the popup). */
interface Tile {
  key: string; label: string; fig: Fig; source: DrillSource | null; icon: ReactNode; tone?: LuxTone;
  sub?: ReactNode; text?: string | null; show: boolean; open?: boolean;
}

/* ── The screen ───────────────────────────────────────────────────────────── */

export default function LiveDashboard() {
  const navigate = useNavigate();
  const drill = useDrill();
  const queryClient = useQueryClient();
  const { user, can, canAny } = useAuth();

  // Rights, mirroring the endpoints' own guards (backend */routes.ts).
  const canIndent = can('indent.view');
  const canPo = can('po.view');
  const canGrn = can('grn.view');
  const canGrnLines = can('grn.create');
  const canQc = can('qc.view');
  const canReq = can('requisition.view');
  const canInv = canAny('inventory.view', 'auto_indent.view');
  const canKpis = can('dashboard.view');
  const canTrends = canAny('dashboard.analyze', 'po.analyze', 'indent.analyze', 'grn.analyze', 'requisition.analyze');
  const canReqBreakdown = canAny('dashboard.analyze', 'requisition.analyze');
  const canIndentBreakdown = canAny('dashboard.analyze', 'indent.analyze');
  const canSuppliers = canAny('dashboard.analyze', 'po.analyze');

  /* Period and department. */
  const [periodKey, setPeriodKey] = useState<PeriodKey>('fy');
  // F12: what the user types is a draft; the queries take it only once it settles and is a
  // valid range (both dates complete, year 2000 or later, From on or before To), so partly
  // typed years and reversed ranges never become requests.
  const [customDraft, setCustomDraft] = useState({ dateFrom: financialYearStart(), dateTo: today() });
  const [custom, setCustom] = useState(customDraft);
  const settledDraft = useDebounced(customDraft, 500);
  const customError = customRangeError(customDraft);
  useEffect(() => {
    if (!customRangeError(settledDraft)) setCustom(settledDraft);
  }, [settledDraft]);
  const range = periodKey === 'custom' ? custom : PERIODS.find((p) => p.key === periodKey)!.range();
  const periodLabel = periodKey === 'custom'
    ? `${custom.dateFrom || 'start'} to ${custom.dateTo || 'today'}`
    : PERIODS.find((p) => p.key === periodKey)!.label;

  const departments = useLookupOptions('DEPARTMENT');
  const lock = user ? dashboardDepartmentLock(user, departments.raw) : [];
  // The lock is decided without the Department master for organisation / purchase / store
  // users; a department-bound user waits for it (it names the departments they head).
  const lockDecided = Boolean(user) && (dashboardDepartmentLock(user!, []) === null || !departments.isLoading);
  const [deptChoice, setDeptChoice] = useState('');
  const deptIds: number[] | undefined = lock
    ? (deptChoice && lock.some((d) => String(d.id) === deptChoice) ? [Number(deptChoice)] : lock.map((d) => d.id))
    : (deptChoice ? [Number(deptChoice)] : undefined);
  const noDepartment = lock != null && lock.length === 0;
  const ready = lockDecided && !noDepartment;
  const deptKey = deptIds?.join(',') ?? '';
  const deptOptions = lock ? lock.map((d) => ({ value: d.id, label: d.name })) : departments.options;
  const deptLabel = deptIds
    ? deptIds.map((id) => deptOptions.find((o) => o.value === id)?.label ?? `#${id}`).join(', ')
    : 'All departments';

  const uoms = useLookupOptions('UOM');
  const usableUoms = useMemo(() => {
    const rawNames = new Map(uoms.raw.map((r) => [r.id, r.name || r.code]));
    return uoms.options.filter((o) => isUsableUom(rawNames.get(o.value) ?? o.label));
  }, [uoms.options, uoms.raw]);
  const [uomChoice, setUomChoice] = useState('');
  const uomIds: number[] | undefined = uomChoice ? [Number(uomChoice)] : undefined;
  const uomKey = uomChoice;
  const uomLabel = uomChoice ? (usableUoms.find((o) => String(o.value) === uomChoice)?.label ?? `#${uomChoice}`) : 'All units';

  /** Open now: whatever its date. */
  const fo = useMemo(() => ({ departmentId: deptIds, uomId: uomIds }), [deptKey, uomKey]); // eslint-disable-line react-hooks/exhaustive-deps
  /** In the period. */
  const fp = useMemo(
    () => ({ departmentId: deptIds, uomId: uomIds, dateFrom: range.dateFrom || undefined, dateTo: range.dateTo || undefined }),
    [deptKey, uomKey, range.dateFrom, range.dateTo], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const todayIso = today();

  /* The records behind every figure: one source per card, shared by its count and its popup. */
  const src = useMemo(() => ({
    indentsRaised: indentSource('Purchase indents raised', { ...fp, excludeCancelled: true }),
    indentsAwaiting: indentSource('Indents waiting for approval', { ...fo, status: ['PENDING_APPROVAL'] }),
    indentsForPo: indentSource('Indents pending for purchase order', { ...fo, eligibleOnly: true, excludeCancelled: true }),
    indentsOverdue: indentLineSource('Overdue indent lines', { ...fo, view: 'OVERDUE' }),
    indentsRejected: indentSource('Rejected indents', { ...fp, excludeCancelled: true, status: ['REJECTED'] }),
    poRaised: poSource('Purchase orders raised', { ...fp, excludeCancelled: true }),
    poOpen: poSource('Open purchase orders', { ...fo, status: ['OPEN'] }),
    poPartial: poSource('Partially received purchase orders', { ...fo, status: ['PARTIALLY_RECEIVED'] }),
    poCompleted: poSource('Completed purchase orders', { ...fp, excludeCancelled: true, status: ['COMPLETED', 'SHORT_CLOSED'] }),
    poDraft: poSource('Draft purchase orders (not issued)', { ...fo, status: ['DRAFT'] }),
    poAwaiting: poSource('Purchase orders waiting for material (pending GRN)', { ...fo, view: 'pending', excludeCancelled: true }),
    poOverdue: poSource('Overdue purchase orders', { ...fo, overdue: true, excludeCancelled: true }),
    poLinesAwaiting: receiptLineSource('PO lines waiting for material (pending GRN)', uomIds ? { uomId: uomIds } : {}),
    grnPosted: grnSource('Goods receipts posted', { ...fp, status: ['POSTED'] }),
    grnDraft: grnSource('Goods receipts not posted yet (draft)', { ...fo, status: ['DRAFT'] }),
    qcPending: qcSource('Waiting for quality control', { ...fo, status: 'PENDING_QC,QC_IN_PROGRESS,ON_HOLD' }),
    qcRejected: qcSource('Material rejected in quality control', { ...fp, status: 'QC_FAILED' }),
    reqRaised: requisitionSource('Requisitions raised', { ...fp, excludeCancelled: true }),
    reqAwaiting: requisitionSource('Requisitions waiting for HOD approval', { ...fo, status: ['PENDING_APPROVAL'] }),
    reqToIssue: requisitionSource('Material waiting to be issued', { ...fo, status: ['APPROVED', 'PARTIALLY_ISSUED'] }),
    // F9: CLOSED is complete too (every line issued or short-closed, backend domain/status.ts).
    reqIssued: requisitionSource('Requisitions completed (fully issued or closed)', { ...fp, excludeCancelled: true, status: REQ_COMPLETED }),
    reqRejected: requisitionSource('Requisitions rejected or returned', { ...fp, excludeCancelled: true, status: ['REJECTED', 'RETURNED'] }),
    inwardToday: ledgerSource("Today's inward movements", { direction: 'IN', dateFrom: todayIso, dateTo: todayIso, uomId: uomIds }),
    outwardToday: ledgerSource("Today's outward movements", { direction: 'OUT', dateFrom: todayIso, dateTo: todayIso, uomId: uomIds }),
    movements: ledgerSource('Stock movements posted', { dateFrom: fp.dateFrom, dateTo: fp.dateTo, uomId: uomIds }),
    inStock: stockSource('Items in stock', { stockStatus: 'AVAILABLE', uomId: uomIds }),
    lowStock: stockSource('Items below reorder level', { stockStatus: 'BELOW_REORDER', uomId: uomIds }),
    critical: stockSource('Critical stock alerts', { stockStatus: 'CRITICAL', uomId: uomIds }),
  }), [fo, fp, todayIso, uomKey]); // eslint-disable-line react-hooks/exhaustive-deps

  /* One request per register and filter set gives every status count (the list's own meta). */
  const indP = useListMeta<StatusMeta>('/indents', { ...fp, excludeCancelled: true }, ready && canIndent);
  const indO = useListMeta<StatusMeta>('/indents', fo, ready && canIndent);
  const poP = useListMeta<StatusMeta>('/purchase-orders', { ...fp, excludeCancelled: true }, ready && canPo);
  const poO = useListMeta<StatusMeta>('/purchase-orders', fo, ready && canPo);
  const grnP = useListMeta<StatusMeta>('/grn', fp, ready && canGrn);
  const grnO = useListMeta<StatusMeta>('/grn', fo, ready && canGrn);
  const reqP = useListMeta<StatusMeta>('/requisitions', { ...fp, excludeCancelled: true }, ready && canReq);
  const reqO = useListMeta<StatusMeta>('/requisitions', fo, ready && canReq);

  const cForPo = useSourceCount(src.indentsForPo, ready && canIndent);
  const cIndOverdue = useSourceCount(src.indentsOverdue, ready && canIndent);
  // F7: the Pending GRNs count and the Pending PO Value come from this one list request (the
  // popup's own records and filter), so the value is the total of exactly what the popup lists.
  const poAw = useListMeta<StatusMeta & { totals?: { pending?: string | number; byUom?: UomTotalRow[] } }>('/purchase-orders', { ...fo, view: 'pending', excludeCancelled: true }, ready && canPo);
  const cOverdue = useSourceCount(src.poOverdue, ready && canPo);
  // The lines list has no department filter: it is shown for the whole organisation only.
  const showLines = canGrnLines && !deptIds;
  const cLines = useSourceCount(src.poLinesAwaiting, ready && showLines);
  const cQcPending = useSourceCount(src.qcPending, ready && canQc);
  const cQcRejected = useSourceCount(src.qcRejected, ready && canQc);
  const cMovements = useSourceCount(src.movements, ready && canInv);
  const cLow = useSourceCount(src.lowStock, ready && canInv);
  const cCritical = useSourceCount(src.critical, ready && canInv);

  const overview = useQuery({
    queryKey: ['live-dash', 'inventory-overview', uomKey],
    queryFn: () => api.get<{
      kpis: Record<string, number> & {
        todayInwardByUom?: UomTotalRow[];
        todayOutwardByUom?: UomTotalRow[];
      };
    }>(`/inventory/overview${qs({ uomId: uomIds })}`),
    enabled: ready && canInv,
    staleTime: 20_000,
    refetchInterval: LIVE_REFRESH_MS,
  });
  const inv = overview.data?.kpis;

  const filterQs = qs(fp);
  const kpis = useQuery({
    queryKey: ['live-dash', 'kpis', filterQs],
    // compare=false: the page shows no previous-period comparison (F12: half the KPI work).
    queryFn: () => api.get<{ kpis: MetricValue[] }>(`/analytics/kpis${qs({ ...fp, compare: 'false' })}`),
    enabled: ready && canKpis,
    staleTime: 30_000,
    refetchInterval: LIVE_REFRESH_MS,
  });
  const metric = useMemo(() => Object.fromEntries((kpis.data?.kpis ?? []).map((m) => [m.key, m])), [kpis.data]);

  const trends = useQuery({
    queryKey: ['live-dash', 'trends', filterQs],
    queryFn: () => api.get<TrendPoint[]>(`/analytics/trends${qs({ ...fp, granularity: 'month' })}`),
    enabled: ready && canTrends,
    staleTime: 30_000,
    refetchInterval: LIVE_REFRESH_MS,
  });

  /* Department-wise pending work: what is open in each department now. */
  const [deptView, setDeptView] = useState<'req' | 'indent'>(canReqBreakdown ? 'req' : 'indent');
  const OPEN_REQ = ['PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_ISSUED'];
  const reqByDept = useQuery({
    queryKey: ['live-dash', 'req-dept', deptKey],
    queryFn: () => api.get<{ key: string | null; label: string; requisitionCount: number; totalPendingQty: string }[]>(
      `/analytics/requisition-breakdown/department${qs({ ...fo, status: OPEN_REQ, sortBy: 'count', limit: 12 })}`),
    enabled: ready && canReqBreakdown && deptView === 'req',
    staleTime: 30_000,
    refetchInterval: LIVE_REFRESH_MS,
  });
  const indentByDept = useQuery({
    queryKey: ['live-dash', 'indent-dept', deptKey],
    queryFn: () => api.get<{ key: string | null; label: string; documentCount: number; pendingQty: string }[]>(
      `/analytics/indent-breakdown/department${qs({ ...fo, status: ['PENDING_APPROVAL'], sortBy: 'count', limit: 12 })}`),
    enabled: ready && canIndentBreakdown && deptView === 'indent',
    staleTime: 30_000,
    refetchInterval: LIVE_REFRESH_MS,
  });

  const suppliers = useQuery({
    queryKey: ['live-dash', 'suppliers', filterQs],
    queryFn: () => api.get<{ key: string; label: string; poCount: number; totalValue: string; fulfilmentRate: number; onTimeRate: number; pendingValue: string }[]>(
      `/analytics/supplier-performance${qs({ ...fp, limit: 6 })}`),
    enabled: ready && canSuppliers,
    staleTime: 30_000,
    refetchInterval: LIVE_REFRESH_MS,
  });

  /* Figures. */
  const f = {
    indentsRaised: fromMeta(indP),
    indentsAwaiting: fromMeta(indO, ['PENDING_APPROVAL']),
    indentsForPo: fromCount(cForPo),
    indentsOverdue: fromCount(cIndOverdue),
    indentsRejected: fromMeta(indP, ['REJECTED']),
    poRaised: fromMeta(poP),
    poOpen: fromMeta(poO, ['OPEN']),
    poPartial: fromMeta(poO, ['PARTIALLY_RECEIVED']),
    poCompleted: fromMeta(poP, ['COMPLETED', 'SHORT_CLOSED']),
    poDraft: fromMeta(poO, ['DRAFT']),
    poAwaiting: fromMeta(poAw),
    poOverdue: fromCount(cOverdue),
    poLines: fromCount(cLines),
    grnPosted: fromMeta(grnP, ['POSTED']),
    grnDraft: fromMeta(grnO, ['DRAFT']),
    qcPending: fromCount(cQcPending),
    qcRejected: fromCount(cQcRejected),
    reqRaised: fromMeta(reqP),
    reqAwaiting: fromMeta(reqO, ['PENDING_APPROVAL']),
    reqToIssue: fromMeta(reqO, ['APPROVED', 'PARTIALLY_ISSUED']),
    reqIssued: fromMeta(reqP, REQ_COMPLETED),
    reqRejected: fromMeta(reqP, ['REJECTED', 'RETURNED']),
    movements: fromCount(cMovements),
    lowStock: fromCount(cLow),
    critical: fromCount(cCritical),
  };
  const invFig = (k: string): Fig => ({ value: inv ? Number(inv[k] ?? 0) : undefined, loading: overview.isLoading, error: overview.isError && !inv ? overview.error : null });
  const pct = (part: number | undefined, whole: number | undefined): number | null =>
    part == null || whole == null || whole === 0 ? null : (part / whole) * 100;

  /* Sections of tiles. */
  const sections: { key: string; icon: ReactNode; title: string; sub: string; tiles: Tile[] }[] = [
    {
      key: 'indents', icon: <FileText size={15} />, title: 'Purchase indents', sub: 'raised → approved → ordered',
      tiles: [
        { key: 'raised', label: 'Total purchase indents', fig: f.indentsRaised, source: src.indentsRaised, icon: <FileText size={16} />, sub: `Raised · ${periodLabel}`, show: canIndent },
        { key: 'awaiting', label: 'Pending indent approvals', fig: f.indentsAwaiting, source: src.indentsAwaiting, icon: <Hourglass size={16} />, tone: 'warn', sub: 'Open now · waiting for the HOD', show: canIndent },
        { key: 'forpo', label: 'Indents pending for PO', fig: f.indentsForPo, source: src.indentsForPo, icon: <ShoppingCart size={16} />, tone: 'info', sub: 'Open now · approved, quantity still to order', show: canIndent },
        { key: 'ind-overdue', label: 'Overdue indent lines', fig: f.indentsOverdue, source: src.indentsOverdue, icon: <Siren size={16} />, tone: 'danger', sub: 'Open now · required-by date passed', show: canIndent },
        { key: 'rejected', label: 'Rejected indents', fig: f.indentsRejected, source: src.indentsRejected, icon: <CircleX size={16} />, tone: 'danger', sub: periodLabel, show: canIndent },
      ],
    },
    {
      key: 'po', icon: <ShoppingCart size={15} />, title: 'Purchase orders', sub: 'issued → received → completed',
      tiles: [
        { key: 'raised', label: 'Total POs', fig: f.poRaised, source: src.poRaised, icon: <ShoppingCart size={16} />, sub: `Raised · ${periodLabel}`, show: canPo },
        { key: 'open', label: 'Open POs', fig: f.poOpen, source: src.poOpen, icon: <PackageOpen size={16} />, tone: 'info', sub: 'Open now · nothing received yet', show: canPo },
        { key: 'partial', label: 'Partially received POs', fig: f.poPartial, source: src.poPartial, icon: <Truck size={16} />, tone: 'warn', sub: 'Open now · part of the material came', show: canPo },
        { key: 'done', label: 'Completed POs', fig: f.poCompleted, source: src.poCompleted, icon: <CircleCheck size={16} />, tone: 'ok', sub: `Fully received or closed · ${periodLabel}`, show: canPo },
        { key: 'overdue', label: 'Overdue POs', fig: f.poOverdue, source: src.poOverdue, icon: <Siren size={16} />, tone: 'danger', sub: 'Open now · delivery date passed', show: canPo },
        { key: 'draft', label: 'Draft POs', fig: f.poDraft, source: src.poDraft, icon: <FilePenLine size={16} />, tone: 'plum', sub: 'Saved, not issued to the supplier', show: canPo },
      ],
    },
    {
      key: 'grn', icon: <Truck size={15} />, title: 'Goods receipt & quality', sub: 'received → inspected → stocked',
      tiles: [
        { key: 'pending', label: 'Pending GRNs', fig: f.poAwaiting, source: src.poAwaiting, icon: <Truck size={16} />, tone: 'warn', sub: 'Open now · POs waiting for material', show: canPo },
        { key: 'lines', label: 'PO lines to receive', fig: f.poLines, source: src.poLinesAwaiting, icon: <ClipboardList size={16} />, tone: 'warn', sub: 'Open now · each pending PO line', show: showLines },
        { key: 'posted', label: 'Total GRNs', fig: f.grnPosted, source: src.grnPosted, icon: <PackageCheck size={16} />, tone: 'ok', sub: `Posted · ${periodLabel}`, show: canGrn },
        { key: 'draft', label: 'GRNs not posted', fig: f.grnDraft, source: src.grnDraft, icon: <FilePenLine size={16} />, tone: 'plum', sub: 'Open now · stock moves only after posting', show: canGrn },
        { key: 'qc', label: 'QC pending', fig: f.qcPending, source: src.qcPending, icon: <ShieldCheck size={16} />, tone: 'info', sub: 'Open now · waiting, in progress or on hold', show: canQc },
        { key: 'rejected', label: 'Rejected material', fig: f.qcRejected, source: src.qcRejected, icon: <CircleX size={16} />, tone: 'danger', sub: `Failed inspections · ${periodLabel}`, show: canQc },
      ],
    },
    {
      key: 'req', icon: <ClipboardList size={15} />, title: 'Requisition & issue', sub: 'requested → approved → issued',
      tiles: [
        { key: 'raised', label: 'Total requisitions', fig: f.reqRaised, source: src.reqRaised, icon: <ClipboardList size={16} />, sub: `Raised · ${periodLabel}`, show: canReq },
        { key: 'awaiting', label: 'Pending requisition approvals', fig: f.reqAwaiting, source: src.reqAwaiting, icon: <Hourglass size={16} />, tone: 'warn', sub: 'Open now · waiting for the HOD', show: canReq },
        { key: 'issue', label: 'Pending material issues', fig: f.reqToIssue, source: src.reqToIssue, icon: <ArrowUpFromLine size={16} />, tone: 'info', sub: 'Open now · approved, store to issue', show: canReq },
        { key: 'issued', label: 'Completed issues', fig: f.reqIssued, source: src.reqIssued, icon: <BadgeCheck size={16} />, tone: 'ok', sub: `Fully issued or closed · ${periodLabel}`, show: canReq },
        { key: 'rejected', label: 'Rejected / returned', fig: f.reqRejected, source: src.reqRejected, icon: <Undo2 size={16} />, tone: 'danger', sub: periodLabel, show: canReq },
      ],
    },
    {
      key: 'inv', icon: <Warehouse size={15} />, title: 'Inventory', sub: 'company-wide, live stock',
      tiles: [
        {
          key: 'in', label: "Today's inward", fig: invFig('todayInwardQty'),
          text: inv ? (inv.todayInwardByUom?.length ? formatUomTotals(inv.todayInwardByUom, 'qty') : qty(inv.todayInwardQty ?? 0)) : null,
          source: src.inwardToday, icon: <ArrowDownToLine size={16} />, tone: 'ok', sub: 'Quantity received today · press for the movements', show: canInv,
        },
        {
          key: 'out', label: "Today's outward", fig: invFig('todayOutwardQty'),
          text: inv ? (inv.todayOutwardByUom?.length ? formatUomTotals(inv.todayOutwardByUom, 'qty') : qty(inv.todayOutwardQty ?? 0)) : null,
          source: src.outwardToday, icon: <ArrowUpFromLine size={16} />, tone: 'rose', sub: 'Quantity issued today · press for the movements', show: canInv,
        },
        { key: 'value', label: 'Current inventory value', fig: invFig('totalValuation'), text: inv ? moneyCompact(inv.totalValuation ?? 0) : null, source: src.inStock, icon: <IndianRupee size={16} />, tone: 'gold', sub: inv ? `${Number(inv.positiveStockCount ?? 0).toLocaleString('en-IN')} items in stock` : undefined, show: canInv },
        { key: 'low', label: 'Low stock items', fig: f.lowStock, source: src.lowStock, icon: <TriangleAlert size={16} />, tone: 'warn', sub: 'Below the reorder level', show: canInv },
        { key: 'critical', label: 'Critical stock alerts', fig: f.critical, source: src.critical, icon: <Siren size={16} />, tone: 'danger', sub: 'Below the minimum stock', show: canInv },
      ],
    },
  ];

  /* The sequential flow, indent to completion. */
  const stage = (key: string, label: string, owner: string, icon: ReactNode, fig: Fig, source: DrillSource, allowed: boolean, hot = false): FlowStage => ({
    key, label, owner, icon, hot,
    count: allowed ? fig.value ?? null : null,
    loading: allowed && fig.loading,
    onOpen: allowed ? () => drill.open(source) : undefined,
  });
  const flow: FlowStage[] = [
    stage('indent', 'Purchase indent', 'Requester', <FileText size={18} />, f.indentsRaised, src.indentsRaised, canIndent),
    stage('indent-approval', 'Indent approval', 'HOD', <Hourglass size={18} />, f.indentsAwaiting, src.indentsAwaiting, canIndent, true),
    stage('for-po', 'Pending for PO', 'Purchase', <ShoppingCart size={18} />, f.indentsForPo, src.indentsForPo, canIndent, true),
    stage('po', 'Purchase order', 'Purchase', <ClipboardCheck size={18} />, f.poRaised, src.poRaised, canPo),
    stage('grn', 'Goods receipt', 'Store', <Truck size={18} />, f.poAwaiting, src.poAwaiting, canPo, true),
    stage('qc', 'Quality control', 'Quality', <ShieldCheck size={18} />, f.qcPending, src.qcPending, canQc, true),
    stage('inward', 'Inward to stock', 'Store', <PackageCheck size={18} />, f.grnPosted, src.grnPosted, canGrn),
    stage('req', 'Requisition', 'Employee', <ClipboardList size={18} />, f.reqRaised, src.reqRaised, canReq),
    stage('req-approval', 'Requisition approval', 'HOD', <Hourglass size={18} />, f.reqAwaiting, src.reqAwaiting, canReq, true),
    stage('issue', 'Issue / outward', 'Store', <ArrowUpFromLine size={18} />, f.reqToIssue, src.reqToIssue, canReq, true),
    stage('stock', 'Stock update', 'Store', <Boxes size={18} />, f.movements, src.movements, canInv),
    stage('done', 'Completion', 'Done', <BadgeCheck size={18} />, f.reqIssued, src.reqIssued, canReq),
  ];

  /* The live ribbon: headline figures that loaded. */
  const ribbon = [
    metric.po_value_total && { key: 'pov', icon: <IndianRupee size={13} />, label: 'Purchase value', value: moneyCompact(metric.po_value_total.value) },
    f.poAwaiting.value != null && { key: 'grn', icon: <Truck size={13} />, label: 'POs waiting for material', value: figText(f.poAwaiting)! },
    f.indentsAwaiting.value != null && { key: 'ia', icon: <Hourglass size={13} />, label: 'Indent approvals pending', value: figText(f.indentsAwaiting)! },
    f.reqAwaiting.value != null && { key: 'ra', icon: <Hourglass size={13} />, label: 'Requisition approvals pending', value: figText(f.reqAwaiting)! },
    f.reqToIssue.value != null && { key: 'ri', icon: <ArrowUpFromLine size={13} />, label: 'Material to issue', value: figText(f.reqToIssue)! },
    inv && {
      key: 'in', icon: <ArrowDownToLine size={13} />, label: "Today's inward",
      value: inv.todayInwardByUom?.length ? formatUomTotals(inv.todayInwardByUom, 'qty') : qty(inv.todayInwardQty ?? 0),
    },
    inv && {
      key: 'out', icon: <ArrowUpFromLine size={13} />, label: "Today's outward",
      value: inv.todayOutwardByUom?.length ? formatUomTotals(inv.todayOutwardByUom, 'qty') : qty(inv.todayOutwardQty ?? 0),
    },
    inv && { key: 'val', icon: <Warehouse size={13} />, label: 'Inventory value', value: moneyCompact(inv.totalValuation ?? 0) },
    f.lowStock.value != null && { key: 'low', icon: <TriangleAlert size={13} />, label: 'Low stock items', value: figText(f.lowStock)! },
  ].filter(Boolean) as { key: string; icon: ReactNode; label: string; value: string }[];

  /* Department-wise pending work. */
  const deptBars: BarDatum[] = deptView === 'req'
    ? (reqByDept.data ?? []).map((r) => ({
        key: r.key ?? 'none', label: r.label,
        parts: [{ value: Number(r.requisitionCount), color: 'var(--chart-1)', name: 'Open requisitions' }],
        onOpen: r.key ? () => drill.open(requisitionSource(`Open requisitions · ${r.label}`, { departmentId: [Number(r.key)], status: OPEN_REQ })) : undefined,
      }))
    : (indentByDept.data ?? []).map((r) => ({
        key: r.key ?? 'none', label: r.label,
        parts: [{ value: Number(r.documentCount), color: 'var(--chart-4)', name: 'Indents waiting for approval' }],
        onOpen: r.key ? () => drill.open(indentSource(`Indents waiting for approval · ${r.label}`, { departmentId: [Number(r.key)], status: ['PENDING_APPROVAL'] })) : undefined,
      }));
  const deptQuery = deptView === 'req' ? reqByDept : indentByDept;

  /* Performance. */
  const reqSubmitted = reqP.data ? Number(reqP.data.total ?? 0) - Number(reqP.data.statusCounts?.DRAFT ?? 0) : undefined;
  const poCount = metric.po_count ? Number(metric.po_count.value) : undefined;
  const poDone = metric.po_completed_count ? Number(metric.po_completed_count.value) : undefined;
  const rings = [
    { key: 'fulfil', label: 'Received vs ordered', word: 'received', value: metric.grn_fulfilment_rate ? Number(metric.grn_fulfilment_rate.value) : null, show: Boolean(metric.grn_fulfilment_rate) },
    { key: 'po-done', label: 'POs completed', word: 'completed', value: pct(poDone, poCount), show: poCount != null && poDone != null },
    // Of the requisitions submitted in the period: drafts are left out, as on My Work.
    { key: 'req-issued', label: 'Requisitions issued', word: 'issued', value: pct(f.reqIssued.value, reqSubmitted), show: canReq && reqSubmitted != null },
  ].filter((r) => r.show);
  const statTiles = [
    { key: 'po_value_total', icon: <IndianRupee size={16} />, tone: 'gold' as LuxTone, source: src.poRaised },
    { key: 'po_pending_value', icon: <Hourglass size={16} />, tone: 'warn' as LuxTone, source: src.poAwaiting },
    { key: 'grn_value_total', icon: <PackageCheck size={16} />, tone: 'ok' as LuxTone, source: src.grnPosted },
    { key: 'purchase_cycle_days', icon: <Timer size={16} />, tone: 'plum' as LuxTone, source: null },
    { key: 'indent_avg_approval_days', icon: <Gauge size={16} />, tone: 'info' as LuxTone, source: null },
    { key: 'requisition_avg_approval_days', icon: <Gauge size={16} />, tone: 'info' as LuxTone, source: null },
  ].filter((t) => metric[t.key]);
  const metricText = (m: MetricValue): string => {
    switch (m.unit) {
      case 'currency': return moneyCompact(m.value);
      case 'percent': return `${Number(m.value).toFixed(1)}%`;
      case 'days': return `${Number(m.value).toFixed(1)} days`;
      case 'quantity': return m.byUom?.length ? formatUomTotals(m.byUom, 'qty') : qty(m.value);
      default: return Number(m.value).toLocaleString('en-IN');
    }
  };

  /* Freshness and refresh. */
  const isLive = (k: unknown) => typeof k === 'string' && LIVE_KEYS.has(k);
  const fetching = useIsFetching({ predicate: (q) => isLive(q.queryKey[0]) });
  const updatedAt = Math.max(0, ...[indP, indO, poP, poO, grnP, reqP, reqO, overview, kpis].map((q) => q.dataUpdatedAt || 0));
  const refresh = () => void queryClient.invalidateQueries({ predicate: (q) => isLive(q.queryKey[0]) });

  const anyModule = canIndent || canPo || canGrn || canQc || canReq || canInv;

  return (
    <>
      <PageHeader
        title="Purchase & Store Dashboard"
        subtitle="The whole purchase-to-store cycle, live from the ERP. Press any figure to see its records."
        breadcrumbs={[{ label: 'Zolex', to: '/home' }, { label: 'Dashboard' }]}
        freshness={updatedAt ? new Date(updatedAt).toISOString() : null}
        actions={
          <>
            {canTrends && (
              <Button variant="secondary" size="sm" icon={<Activity size={13} />} onClick={() => navigate('/dashboard')}>
                Management analysis
              </Button>
            )}
            <Button variant="secondary" size="sm" icon={<RefreshCw size={13} />} loading={fetching > 0} onClick={refresh}>
              Refresh
            </Button>
          </>
        }
      />

      <div className="stack" style={{ gap: 18 }}>
        <LuxRibbon items={ribbon} />

        {/* Period and department */}
        <div className="card lux-filters" role="group" aria-label="Dashboard filters">
          <div className="field" style={{ flex: '1 1 420px', minWidth: 0 }}>
            <span className="field-label"><CalendarRange size={12} style={{ verticalAlign: -2, marginRight: 4 }} aria-hidden />Period</span>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {PERIODS.map((p) => (
                <button key={p.key} type="button" className={`lux-chip ${periodKey === p.key ? 'is-on' : ''}`} aria-pressed={periodKey === p.key} onClick={() => setPeriodKey(p.key)}>
                  {p.label}
                </button>
              ))}
              <button type="button" className={`lux-chip ${periodKey === 'custom' ? 'is-on' : ''}`} aria-pressed={periodKey === 'custom'} onClick={() => setPeriodKey('custom')}>
                Custom
              </button>
            </div>
          </div>
          {periodKey === 'custom' && (
            <>
              <label className="field">
                <span className="field-label">From</span>
                <input className={`input ${customError ? 'input-error' : ''}`} type="date" value={customDraft.dateFrom} min="2000-01-01" max={customDraft.dateTo || undefined} aria-invalid={customError ? true : undefined} onChange={(e) => setCustomDraft((c) => ({ ...c, dateFrom: e.target.value }))} />
              </label>
              <label className="field">
                <span className="field-label">To</span>
                <input className={`input ${customError ? 'input-error' : ''}`} type="date" value={customDraft.dateTo} min={customDraft.dateFrom || '2000-01-01'} aria-invalid={customError ? true : undefined} onChange={(e) => setCustomDraft((c) => ({ ...c, dateTo: e.target.value }))} />
              </label>
              {customError && (
                <div role="alert" className="field-error" style={{ alignSelf: 'center', fontSize: 12, color: 'var(--coral-600)' }}>
                  {customError} Showing {custom.dateFrom} to {custom.dateTo}.
                </div>
              )}
            </>
          )}
          <label className="field">
            <span className="field-label"><Building2 size={12} style={{ verticalAlign: -2, marginRight: 4 }} aria-hidden />Department</span>
            <Select value={deptChoice} onChange={(e) => setDeptChoice(e.target.value)} aria-label="Department" disabled={lock != null && lock.length <= 1}>
              {(!lock || lock.length > 1) && <option value="">{lock ? 'All my departments' : 'All departments'}</option>}
              {deptOptions.map((o) => <option key={o.value} value={String(o.value)}>{o.label}</option>)}
            </Select>
          </label>
          <label className="field">
            <span className="field-label"><Boxes size={12} style={{ verticalAlign: -2, marginRight: 4 }} aria-hidden />UOM</span>
            <Select value={uomChoice} onChange={(e) => setUomChoice(e.target.value)} aria-label="Unit of Measure">
              <option value="">All units</option>
              {usableUoms.map((o) => <option key={o.value} value={String(o.value)}>{o.label}</option>)}
            </Select>
          </label>
          <div className="lux-muted" style={{ marginLeft: 'auto', alignSelf: 'center', fontSize: 12 }}>
            <Sparkles size={12} style={{ verticalAlign: -2, marginRight: 4, color: 'var(--accent)' }} aria-hidden />
            {updatedAt ? `Updated ${formatDateTime(new Date(updatedAt))} · refreshes every 2 minutes` : 'Loading live figures…'}
          </div>
        </div>

        {lock && lock.length > 0 && (
          <div className="lux-note is-info">
            <Building2 size={14} aria-hidden /> Showing {deptLabel} only: your role sees the departments you belong to or head.
          </div>
        )}
        {noDepartment && lockDecided && (
          <div className="lux-note is-warn">
            <TriangleAlert size={14} aria-hidden /> Your account has no department, so there is nothing to show here. Ask the administrator to set your department.
          </div>
        )}
        {!anyModule && (
          <div className="lux-note is-warn">
            <TriangleAlert size={14} aria-hidden /> Your role does not open any purchase or store register, so the dashboard has no figures to show.
          </div>
        )}
        <div className="lux-note is-info">
          <Layers size={14} aria-hidden />
          "Open now" figures count everything still open whatever its date; raised, posted and completed figures follow the period ({periodLabel}). {deptIds ? `Department: ${deptLabel}. ` : ''}{uomIds ? `UOM: ${uomLabel}. ` : ''}Inventory is company-wide.
        </div>

        {/* The sequential flow */}
        {ready && anyModule && (
          <section className="card lux-panel" aria-label="Purchase-to-store flow">
            <LuxSection icon={<Workflow size={15} />} title="Purchase-to-store flow" sub="12 steps, indent to completion · glowing steps have work waiting" />
            <LuxFlow stages={flow} label="Purchase-to-store flow, step by step" />
          </section>
        )}

        {/* KPI sections */}
        {ready && sections.map((s) => {
          const tiles = s.tiles.filter((t) => t.show);
          if (tiles.length === 0) return null;
          return (
            <section key={s.key} aria-label={s.title}>
              <LuxSection icon={s.icon} title={s.title} sub={s.sub} />
              <LuxGrid min={200}>
                {tiles.map((t, i) => (
                  <LuxKpi
                    key={t.key}
                    index={i}
                    label={t.label}
                    value={t.text !== undefined ? t.text : figText(t.fig)}
                    loading={t.fig.loading}
                    error={t.fig.error}
                    zero={t.fig.value === 0}
                    tone={t.tone}
                    icon={t.icon}
                    sub={t.sub}
                    onOpen={t.source ? () => drill.open(t.source!) : undefined}
                  />
                ))}
              </LuxGrid>
            </section>
          );
        })}

        {/* Trends */}
        {ready && canTrends && (
          <section aria-label="Trends">
            <LuxSection icon={<TrendingUp size={15} />} title="Purchase & receipt trends" sub={`monthly · ${periodLabel}`} />
            <div className="lux-two">
              <TrendPanel
                title="Purchase vs material received"
                sub="PO value raised and value received, by month · press a month to see its POs"
                q={trends}
                series={[
                  { key: 'poValue', name: 'PO value', type: 'bar', color: 'var(--chart-1)' },
                  { key: 'receivedValue', name: 'Received value', type: 'area', color: 'var(--chart-4)' },
                ]}
                valueKind="currency"
                onPoint={(p) => {
                  const r = periodRange(String(p.period), 'month', { dateFrom: fp.dateFrom, dateTo: fp.dateTo });
                  drill.open(poSource(`Purchase orders · ${String(p.period).slice(0, 7)}`, { ...fo, ...r, excludeCancelled: true }));
                }}
              />
              <TrendPanel
                title="Documents per month"
                sub="Indents, POs, GRNs and requisitions raised · press a month to see its GRNs"
                q={trends}
                series={[
                  { key: 'indentCount', name: 'Indents', type: 'line', color: 'var(--chart-5)' },
                  { key: 'poCount', name: 'POs', type: 'bar', color: 'var(--chart-1)' },
                  { key: 'grnCount', name: 'GRNs', type: 'bar', color: 'var(--chart-3)' },
                  { key: 'requisitionCount', name: 'Requisitions', type: 'line', color: 'var(--chart-2)' },
                ]}
                valueKind="count"
                onPoint={(p) => {
                  const r = periodRange(String(p.period), 'month', { dateFrom: fp.dateFrom, dateTo: fp.dateTo });
                  drill.open(grnSource(`Goods receipts · ${String(p.period).slice(0, 7)}`, { ...fo, ...r, status: ['POSTED'] }));
                }}
              />
            </div>
          </section>
        )}

        {/* Department-wise pending work and performance */}
        {ready && (canReqBreakdown || canIndentBreakdown || rings.length > 0 || statTiles.length > 0 || canSuppliers) && (
          <section aria-label="Departments and performance">
            <LuxSection icon={<Gauge size={15} />} title="Department work & performance" sub="what is open where, and how the cycle performs" />
            <div className="lux-two">
              {(canReqBreakdown || canIndentBreakdown) && (
                <div className="card lux-panel">
                  <div className="lux-panel-head">
                    <div className="grow">
                      <div className="lux-panel-title">Department-wise pending work</div>
                      <div className="lux-panel-sub">Open now · press a department to see its records</div>
                    </div>
                    <div className="row" style={{ gap: 6 }} role="group" aria-label="Pending work shown">
                      {canReqBreakdown && (
                        <button type="button" className={`lux-chip ${deptView === 'req' ? 'is-on' : ''}`} aria-pressed={deptView === 'req'} onClick={() => setDeptView('req')}>Requisitions</button>
                      )}
                      {canIndentBreakdown && (
                        <button type="button" className={`lux-chip ${deptView === 'indent' ? 'is-on' : ''}`} aria-pressed={deptView === 'indent'} onClick={() => setDeptView('indent')}>Indent approvals</button>
                      )}
                    </div>
                  </div>
                  <PanelState q={deptQuery}>
                    <LuxBars data={deptBars} empty="No open work in any department." />
                  </PanelState>
                </div>
              )}

              {(rings.length > 0 || statTiles.length > 0) && (
                <div className="card lux-panel">
                  <div className="lux-panel-head">
                    <div className="grow">
                      <div className="lux-panel-title">Purchase performance</div>
                      <div className="lux-panel-sub">{periodLabel}{deptIds ? ` · ${deptLabel}` : ''}</div>
                    </div>
                  </div>
                  <PanelState q={kpis}>
                    {rings.length > 0 && (
                      <div className="row" style={{ gap: 18, flexWrap: 'wrap', justifyContent: 'space-around', marginBottom: 14 }}>
                        {rings.map((r) => (
                          <div key={r.key} style={{ display: 'grid', justifyItems: 'center', gap: 6 }}>
                            <LuxRing value={r.value} label={r.label} sub={r.word} />
                            <span className="lux-muted" style={{ fontSize: 12, fontWeight: 600 }}>{r.label}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    <LuxGrid min={150}>
                      {statTiles.map((t, i) => {
                        const m = metric[t.key]!;
                        // F7: open now, from the popup's own list (not the KPI's period-dated figure).
                        const openNow = t.key === 'po_pending_value';
                        const pendingNow = poAw.data?.totals?.pending;
                        return (
                          <LuxKpi
                            key={t.key} index={i} label={m.label}
                            value={openNow ? (pendingNow != null ? moneyCompact(pendingNow) : null) : metricText(m)}
                            loading={openNow ? poAw.isLoading : undefined}
                            sub={openNow ? 'Open now · every PO waiting for material' : undefined}
                            tone={t.tone} icon={t.icon}
                            title={openNow ? 'Pending value of every open purchase order still waiting for material, whatever its date: the total of the records the card opens.' : m.description}
                            onOpen={t.source ? () => drill.open(t.source!) : undefined}
                          />
                        );
                      })}
                    </LuxGrid>
                  </PanelState>
                </div>
              )}

              {canSuppliers && (
                <div className="card lux-panel">
                  <div className="lux-panel-head">
                    <div className="grow">
                      <div className="lux-panel-title">Top suppliers</div>
                      <div className="lux-panel-sub">By PO value · {periodLabel} · press a supplier for its POs</div>
                    </div>
                  </div>
                  <PanelState q={suppliers}>
                    {(suppliers.data ?? []).length === 0 ? (
                      <div className="lux-muted" style={{ padding: 12 }}>No purchase orders in this period.</div>
                    ) : (
                      <div className="lux-lane-list">
                        {(suppliers.data ?? []).map((s) => (
                          <button
                            key={s.key} type="button" className="lux-row-btn"
                            onClick={() => drill.open(poSource(`Purchase orders · ${s.label}`, { ...fp, supplierId: [Number(s.key)], excludeCancelled: true }))}
                          >
                            <span className="grow">
                              <span className="lux-row-label" style={{ display: 'block' }}>{s.label}</span>
                              <span className="lux-row-hint">
                                {s.poCount} PO{s.poCount === 1 ? '' : 's'} · received {Number(s.fulfilmentRate ?? 0).toFixed(0)}% · on time {Number(s.onTimeRate ?? 0).toFixed(0)}%
                              </span>
                            </span>
                            <span className="lux-row-count">{moneyCompact(s.totalValue)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </PanelState>
                </div>
              )}
            </div>
          </section>
        )}

        {ready && canKpis && metric.po_value_total && (
          <div className="lux-muted" style={{ fontSize: 12, textAlign: 'center' }}>
            Purchase value {money(metric.po_value_total.value)} in {periodLabel.toLowerCase()} · figures from the live ERP registers
          </div>
        )}
      </div>
    </>
  );
}

/* ── Panels ───────────────────────────────────────────────────────────────── */

function TrendPanel({
  title, sub, q, series, valueKind, onPoint,
}: {
  title: string; sub: string; q: UseQueryResult<TrendPoint[]>;
  series: { key: string; name: string; type: 'bar' | 'line' | 'area'; color: string }[];
  valueKind: 'currency' | 'count'; onPoint: (p: TrendPoint) => void;
}) {
  const data = q.data ?? [];
  const empty = data.length === 0 || data.every((p) => series.every((s) => !Number(p[s.key] ?? 0)));
  return (
    <div className="card lux-panel">
      <div className="lux-panel-head">
        <div className="grow">
          <div className="lux-panel-title">{title}</div>
          <div className="lux-panel-sub">{sub}</div>
        </div>
      </div>
      <PanelState q={q}>
        {empty ? (
          <div className="lux-muted" style={{ padding: 24, textAlign: 'center' }}>Nothing in this period.</div>
        ) : (
          <TrendChart
            data={data.map((p) => ({ ...p, period: String(p.period).slice(0, 7) }))}
            series={series}
            height={260}
            valueKind={valueKind}
            onPointClick={(p) => {
              const full = data.find((d) => String(d.period).slice(0, 7) === p.period);
              if (full) onPoint(full);
            }}
          />
        )}
      </PanelState>
    </div>
  );
}
