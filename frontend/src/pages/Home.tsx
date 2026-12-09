/**
 * Home — "My Work" (p9, owner 4-Dec: by role).
 *
 * The first screen after sign-in. It shows the signed-in user what is waiting, what is moving,
 * what is done and what went wrong, for the scope their role covers:
 *
 *   • everyone — their own work: their requisitions and indents, the approvals assigned to
 *     them, and the queue their role works (store issues, indents for PO, material to receive,
 *     quality checks);
 *   • a department's HOD — the whole of their department, never another one, with the
 *     employee-wise distribution of its open requisitions;
 *   • Super Admin, administrators and Management — the whole organisation, department by
 *     department, and employee-wise work.
 *
 * Every number is the total (or status count) of the SAME list the row opens, under the same
 * filters: pressing a row opens those records in a popup (components/premium/DrillDialog.tsx),
 * and a record there opens its own screen, where the permitted action is taken. A row the
 * user's rights cannot load is neither asked for nor shown; a count that fails says so. The
 * server applies its own permissions to every list regardless of the scope chosen here.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useIsFetching, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpFromLine, BadgeCheck, Building2, CircleCheck, CircleX, ClipboardList, Clock, FilePenLine, FileText,
  Globe, Hourglass, Inbox, PackageCheck, RefreshCw, ShieldCheck, ShoppingCart, Siren, TrendingUp, Truck, Undo2,
  User as UserIcon, Users,
} from 'lucide-react';
import { api, qs, type PageMeta } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useLookupOptions } from '../lib/masters';
import { PageHeader } from '../layout/AppShell';
import { Badge, Button, Select } from '../components/ui';
import { ChoiceCards, type Choice } from '../components/simple';
import { LuxBars, LuxGrid, LuxKpi, LuxPanelState, LuxRing, LuxSection, type BarDatum, type LuxTone } from '../components/premium/Lux';
import { BreakdownPanel, type BreakdownOption } from '../components/premium/BreakdownPanel';
import { useDrill } from '../components/premium/DrillDialog';
import {
  grnSource, indentLineSource, indentSource, poSource, qcSource, receiptLineSource, requisitionSource, type DrillSource,
} from '../lib/drillSources';
import { LIVE_REFRESH_MS, countUrl } from '../lib/liveCounts';
import {
  SCOPE_LABEL, availableScopes, defaultScope, financialYearStart, headedDepartments, seesOrganisation, type WorkScope,
} from '../lib/workScope';
import { formatDate } from '../lib/format';
import { isUsableUom } from '../lib/uomFormat';

/**
 * How long a count may be shown before a remount fetches it again (F13): the poll interval,
 * so returning to My Work from a record does not refetch every figure. A save still marks
 * them stale (invalidateAfterWrite), the interval keeps polling, and Refresh fetches now.
 */
const FRESH_MS = LIVE_REFRESH_MS;

/** A requisition is complete when FULLY_ISSUED, or CLOSED (issued with a line short-closed): F9. */
const REQ_COMPLETED = ['FULLY_ISSUED', 'CLOSED'];

/** The scope last picked on this tab, so Back from a record returns to the same view (F13). */
const SCOPE_KEY = 'zolex.mywork.scope';
function storedScope(): WorkScope | null {
  try {
    const v = sessionStorage.getItem(SCOPE_KEY);
    return v === 'mine' || v === 'department' || v === 'organisation' ? v : null;
  } catch { return null; }
}

/** Requisitions still open: waiting for the HOD, or approved and waiting for (more) material. */
const OPEN_REQ = ['PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_ISSUED'];

type LaneKey = 'pending' | 'progress' | 'done' | 'overdue' | 'rejected';
const LANES: { key: LaneKey; title: string; sub: string; color: string; tone: LuxTone; icon: ReactNode }[] = [
  { key: 'pending', title: 'Pending', sub: 'waiting for an action', color: '#e8742c', tone: 'warn', icon: <Hourglass size={18} /> },
  { key: 'progress', title: 'In progress', sub: 'moving through the flow', color: '#2a78d6', tone: 'info', icon: <TrendingUp size={18} /> },
  { key: 'done', title: 'Completed', sub: 'this financial year', color: '#12a06e', tone: 'ok', icon: <CircleCheck size={18} /> },
  { key: 'overdue', title: 'Overdue', sub: 'past the date they were needed', color: '#e11d48', tone: 'danger', icon: <Siren size={18} /> },
  { key: 'rejected', title: 'Rejected / returned', sub: 'returned ones need correcting', color: '#8240b3', tone: 'plum', icon: <Undo2 size={18} /> },
];

type MetaKey = 'reqOpen' | 'reqFy' | 'indOpen' | 'indFy' | 'poOpen' | 'poFy' | 'grnOpen' | 'grnFy';
type StatusMeta = PageMeta & { statusCounts?: Record<string, number> };

interface WorkRow {
  key: string;
  lane: LaneKey;
  label: string;
  hint: string;
  icon: ReactNode;
  show: boolean;
  source: DrillSource;
  /** Counted from a register's status counts (one request serves several rows), else from the source. */
  meta?: { set: MetaKey; statuses: string[] };
  /** Assigned to this user personally (their approvals): left out of a department / organisation lane total, which already holds it. */
  assigned?: boolean;
}

interface OpenRequisition { id: number; requester_user_id: number | null; employee_name: string | null }

export default function Home() {
  const navigate = useNavigate();
  const drill = useDrill();
  const queryClient = useQueryClient();
  const { user, can, canAny } = useAuth();
  const me = user?.id ?? 0;
  const fy = financialYearStart();

  /* Scope: own work, the department(s) the user heads, or the organisation. */
  const departments = useLookupOptions('DEPARTMENT');
  const scopes = useMemo(() => (user ? availableScopes(user, departments.raw) : (['mine'] as WorkScope[])), [user, departments.raw]);
  const headed = useMemo(() => (user ? headedDepartments(user, departments.raw) : []), [user, departments.raw]);
  const [picked, setPickedState] = useState<WorkScope | null>(storedScope);
  const setPicked = (s: WorkScope) => {
    setPickedState(s);
    try { sessionStorage.setItem(SCOPE_KEY, s); } catch { /* private mode: the scope is not kept */ }
  };
  const scope: WorkScope = picked && scopes.includes(picked) ? picked : defaultScope(scopes);
  // A designated HOD is known only once the Department master has loaded; until then the scope waits.
  const scopeDecided = !departments.isLoading || (user != null && seesOrganisation(user));
  const [deptChoice, setDeptChoice] = useState('');
  const deptIds: number[] | undefined = scope === 'department'
    ? (deptChoice && headed.some((d) => String(d.id) === deptChoice) ? [Number(deptChoice)] : headed.map((d) => d.id))
    : scope === 'organisation' && deptChoice ? [Number(deptChoice)] : undefined;
  const deptOptions = scope === 'department' ? headed.map((d) => ({ value: d.id, label: d.name })) : departments.options;
  const deptName = deptIds
    ? deptIds.map((id) => deptOptions.find((o) => o.value === id)?.label ?? `#${id}`).join(', ')
    : 'All departments';

  const uoms = useLookupOptions('UOM');
  const usableUoms = useMemo(() => {
    const rawNames = new Map(uoms.raw.map((r) => [r.id, r.name || r.code]));
    return uoms.options.filter((o) => isUsableUom(rawNames.get(o.value) ?? o.label));
  }, [uoms.options, uoms.raw]);
  const [uomChoice, setUomChoice] = useState('');
  const uomFilter = uomChoice ? { uomId: [Number(uomChoice)] } : {};

  /* Rights (the endpoints' own guards). */
  const canReq = can('requisition.view');
  const canIndent = can('indent.view');
  const canPoView = can('po.view');
  const canGrnView = can('grn.view');
  const canQcView = can('qc.view');
  const canQcAct = canAny('qc.inspect', 'qc.approve');
  const mine = scope === 'mine';
  // Own purchase orders and receipts are the ones the user creates; the wider scopes show what they may view.
  const showPo = mine ? can('po.create') && canPoView : canPoView;
  const showGrn = mine ? can('grn.create') && canGrnView : canGrnView;
  const showQc = canQcView && (mine ? canQcAct : true);

  /* Each register's filter for the scope: whose records, or which department's. */
  const dept = deptIds ? { departmentId: deptIds } : {};
  const base = {
    req: mine ? { view: 'mine', ...uomFilter } : { ...dept, ...uomFilter },
    ind: mine ? { userId: [me], ...uomFilter } : { ...dept, ...uomFilter },
    line: mine ? { employeeId: [me], ...uomFilter } : { ...dept, ...uomFilter },
    po: mine ? { userId: [me], ...uomFilter } : { ...dept, ...uomFilter },
    grn: mine ? { userId: [me], ...uomFilter } : { ...dept, ...uomFilter },
    qc: mine ? { ...uomFilter } : { ...dept, ...uomFilter },
    qcDone: mine ? { inspectorId: [me], ...uomFilter } : { ...dept, ...uomFilter },
  };
  const metaParams: Record<MetaKey, Record<string, unknown>> = {
    reqOpen: base.req,
    reqFy: { ...base.req, excludeCancelled: true, dateFrom: fy },
    indOpen: base.ind,
    indFy: { ...base.ind, excludeCancelled: true, dateFrom: fy },
    poOpen: base.po,
    poFy: { ...base.po, excludeCancelled: true, dateFrom: fy },
    grnOpen: base.grn,
    grnFy: { ...base.grn, dateFrom: fy },
  };
  const metaPath: Record<MetaKey, string> = {
    reqOpen: '/requisitions', reqFy: '/requisitions', indOpen: '/indents', indFy: '/indents',
    poOpen: '/purchase-orders', poFy: '/purchase-orders', grnOpen: '/grn', grnFy: '/grn',
  };
  const metaEnabled: Record<MetaKey, boolean> = {
    reqOpen: canReq, reqFy: canReq, indOpen: canIndent, indFy: canIndent,
    poOpen: showPo, poFy: showPo, grnOpen: showGrn, grnFy: showGrn,
  };

  /** A row counted from status counts: its records are the register's under the same filter, with these statuses. */
  const viaMeta = (set: MetaKey, statuses: string[], make: (params: Record<string, unknown>) => DrillSource) => ({
    source: make({ ...metaParams[set], status: statuses }),
    meta: { set, statuses },
  });

  const who = mine ? 'My' : scope === 'department' ? 'Department' : deptIds ? 'Department' : 'All';
  const whose = (label: string) => (mine ? `My ${label}` : label.charAt(0).toUpperCase() + label.slice(1));
  const sinceFy = `since ${formatDate(fy)}`;

  const rows: WorkRow[] = [
    /* ── Pending ── */
    {
      key: 'req-approve', lane: 'pending', show: can('requisition.approve'), assigned: true, icon: <BadgeCheck size={16} />,
      label: 'Requisitions waiting for your approval', hint: 'You are the deciding HOD. Approve, return or reject.',
      source: requisitionSource('Requisitions waiting for your approval', { view: 'hod-pending' }),
    },
    {
      key: 'indent-approve', lane: 'pending', show: can('indent.approve') && canIndent, assigned: true, icon: <BadgeCheck size={16} />,
      label: 'Indent lines waiting for your approval', hint: 'Lines you may decide. Approve to send them for ordering.',
      source: indentLineSource('Indent lines waiting for your approval', { view: 'PENDING_HOD', decidableOnly: true }),
    },
    {
      key: 'store-issue', lane: 'pending', show: can('requisition.issue') && canReq, icon: <ArrowUpFromLine size={16} />,
      // F6: the store's own queue, every department's, in every scope.
      label: 'Material to issue', hint: 'Approved requisitions waiting for the store (every department).',
      source: requisitionSource('Material to issue (store queue)', { view: 'store-queue' }),
    },
    {
      key: 'for-po', lane: 'pending', show: can('po.create') && canIndent, icon: <ShoppingCart size={16} />,
      // F6: the purchase desk's own queue, every department's, in every scope.
      label: 'Indents pending for PO', hint: 'Approved indents with quantity still to order (every department).',
      source: indentSource('Indents pending for purchase order', { eligibleOnly: true, excludeCancelled: true, ...uomFilter }),
    },
    // The store's receiving queue, as PO lines (the Pending Receipt list's own request) for the
    // whole organisation, in every scope for whoever receives (F6); for anyone else a department
    // view counts that department's orders, which carry a department.
    mine || !deptIds || can('grn.create')
      ? {
          key: 'to-receive', lane: 'pending', show: can('grn.create'), icon: <Truck size={16} />,
          label: 'Material pending to receive', hint: 'PO lines waiting for material. Open a PO to receive it.',
          source: receiptLineSource('Material pending to receive (PO lines)', uomFilter),
        }
      : {
          key: 'to-receive', lane: 'pending', show: canPoView, icon: <Truck size={16} />,
          label: 'POs waiting for material', hint: 'Issued orders not fully received yet.',
          source: poSource('Purchase orders waiting for material', { ...dept, ...uomFilter, view: 'pending', excludeCancelled: true }),
        },
    {
      key: 'qc', lane: 'pending', show: showQc, icon: <ShieldCheck size={16} />,
      label: 'Waiting for quality control', hint: 'Received material to inspect, in progress or on hold.',
      // F6: an inspector's queue is every department's; a viewer's department view stays filtered.
      source: qcSource('Waiting for quality control', { ...(canQcAct ? {} : base.qc), status: 'PENDING_QC,QC_IN_PROGRESS,ON_HOLD' }),
    },
    {
      key: 'req-hod', lane: 'pending', show: canReq, icon: <Hourglass size={16} />,
      label: whose('requisitions waiting for HOD approval'), hint: mine ? 'Sent; the HOD has not decided yet.' : 'Every one the HOD has still to decide.',
      ...viaMeta('reqOpen', ['PENDING_APPROVAL'], (p) => requisitionSource(`${who} requisitions waiting for HOD approval`, p)),
    },
    {
      key: 'ind-approval', lane: 'pending', show: canIndent, icon: <Hourglass size={16} />,
      label: whose('indents waiting for approval'), hint: 'Submitted, not approved yet.',
      ...viaMeta('indOpen', ['PENDING_APPROVAL'], (p) => indentSource(`${who} indents waiting for approval`, p)),
    },
    {
      key: 'req-draft', lane: 'pending', show: canReq, icon: <FilePenLine size={16} />,
      label: whose('requisition drafts'), hint: 'Saved, not submitted yet.',
      ...viaMeta('reqOpen', ['DRAFT'], (p) => requisitionSource(`${who} requisition drafts`, p)),
    },
    {
      key: 'ind-draft', lane: 'pending', show: canIndent, icon: <FilePenLine size={16} />,
      label: whose('indent drafts'), hint: 'Saved, not submitted yet.',
      ...viaMeta('indOpen', ['DRAFT'], (p) => indentSource(`${who} indent drafts`, p)),
    },
    {
      key: 'po-draft', lane: 'pending', show: showPo, icon: <FilePenLine size={16} />,
      label: whose('draft purchase orders'), hint: 'Saved, not issued to the supplier.',
      ...viaMeta('poOpen', ['DRAFT'], (p) => poSource(`${who} draft purchase orders`, p)),
    },
    {
      key: 'grn-draft', lane: 'pending', show: showGrn, icon: <FilePenLine size={16} />,
      label: whose('GRNs not posted'), hint: 'Stock changes only after posting.',
      ...viaMeta('grnOpen', ['DRAFT'], (p) => grnSource(`${who} goods receipts not posted`, p)),
    },

    /* ── In progress ── */
    {
      key: 'req-approved', lane: 'progress', show: canReq, icon: <PackageCheck size={16} />,
      label: whose('requisitions approved, waiting for issue'), hint: 'Approved by the HOD; the store has not issued yet.',
      ...viaMeta('reqOpen', ['APPROVED'], (p) => requisitionSource(`${who} requisitions approved, waiting for issue`, p)),
    },
    {
      key: 'req-partial', lane: 'progress', show: canReq, icon: <ClipboardList size={16} />,
      label: whose('requisitions partly issued'), hint: 'Some material issued, the rest to come.',
      ...viaMeta('reqOpen', ['PARTIALLY_ISSUED'], (p) => requisitionSource(`${who} requisitions partly issued`, p)),
    },
    {
      key: 'ind-ordering', lane: 'progress', show: canIndent, icon: <ShoppingCart size={16} />,
      label: whose('indents being ordered'), hint: 'Approved; quantity still to be put on a purchase order.',
      source: indentSource(`${who} indents being ordered`, { ...base.ind, eligibleOnly: true, excludeCancelled: true }),
    },
    {
      key: 'po-open', lane: 'progress', show: showPo, icon: <Truck size={16} />,
      label: whose('purchase orders waiting for material'), hint: 'Issued; material not fully received.',
      source: poSource(`${who} purchase orders waiting for material`, { ...base.po, view: 'pending', excludeCancelled: true }),
    },

    /* ── Completed (this financial year) ── */
    {
      key: 'req-done', lane: 'done', show: canReq, icon: <CircleCheck size={16} />,
      label: whose('requisitions completed'), hint: `Fully issued or closed · ${sinceFy}`,
      ...viaMeta('reqFy', REQ_COMPLETED, (p) => requisitionSource(`${who} requisitions completed (fully issued or closed)`, p)),
    },
    {
      // F1: the lines list filters by the LINE's department (an item's department), not the
      // indent's, so under a department filter it would list other departments' indents: shown
      // for 'mine' (employee) and the whole organisation only.
      key: 'lines-ordered', lane: 'done', show: canIndent && (mine || !deptIds), icon: <FileText size={16} />,
      label: whose('indent lines fully ordered'), hint: `Raised ${sinceFy}`,
      source: indentLineSource(`${who} indent lines fully ordered`, { ...base.line, view: 'FULLY_ORDERED', indentDateFrom: fy }),
    },
    {
      key: 'po-done', lane: 'done', show: showPo, icon: <BadgeCheck size={16} />,
      label: whose('purchase orders completed'), hint: `Received or closed · raised ${sinceFy}`,
      ...viaMeta('poFy', ['COMPLETED', 'SHORT_CLOSED'], (p) => poSource(`${who} purchase orders completed`, p)),
    },
    {
      key: 'grn-done', lane: 'done', show: showGrn, icon: <PackageCheck size={16} />,
      label: whose('GRNs posted'), hint: sinceFy,
      ...viaMeta('grnFy', ['POSTED'], (p) => grnSource(`${who} goods receipts posted`, p)),
    },
    {
      key: 'qc-done', lane: 'done', show: showQc, icon: <ShieldCheck size={16} />,
      label: mine ? 'Quality checks I passed' : 'Quality checks passed', hint: sinceFy,
      source: qcSource(mine ? 'Quality checks I passed' : 'Quality checks passed', { ...base.qcDone, status: 'QC_PASSED,ACCEPTED_WITH_DEVIATION', dateFrom: fy }),
    },

    /* ── Overdue ── */
    {
      key: 'lines-overdue', lane: 'overdue', show: canIndent && (mine || !deptIds), icon: <Clock size={16} />,
      label: whose('indent lines overdue'), hint: 'Required-by date passed, not fully ordered.',
      source: indentLineSource(`${who} indent lines overdue`, { ...base.line, view: 'OVERDUE' }),
    },
    {
      key: 'po-overdue', lane: 'overdue', show: showPo, icon: <Siren size={16} />,
      label: whose('purchase orders overdue'), hint: 'Delivery date passed, material still pending.',
      source: poSource(`${who} purchase orders overdue`, { ...base.po, overdue: true, excludeCancelled: true }),
    },

    /* ── Rejected / returned ── */
    {
      key: 'req-returned', lane: 'rejected', show: canReq, icon: <Undo2 size={16} />,
      label: whose('requisitions returned for correction'), hint: 'Correct and submit again.',
      ...viaMeta('reqOpen', ['RETURNED'], (p) => requisitionSource(`${who} requisitions returned for correction`, p)),
    },
    {
      key: 'req-rejected', lane: 'rejected', show: canReq, icon: <CircleX size={16} />,
      label: whose('requisitions rejected'), hint: sinceFy,
      ...viaMeta('reqFy', ['REJECTED'], (p) => requisitionSource(`${who} requisitions rejected`, p)),
    },
    {
      key: 'ind-rejected', lane: 'rejected', show: canIndent, icon: <CircleX size={16} />,
      label: whose('indents rejected'), hint: sinceFy,
      ...viaMeta('indFy', ['REJECTED'], (p) => indentSource(`${who} indents rejected`, p)),
    },
    {
      key: 'qc-failed', lane: 'rejected', show: showQc, icon: <CircleX size={16} />,
      label: mine ? 'Material I rejected in QC' : 'Material rejected in QC', hint: sinceFy,
      source: qcSource(mine ? 'Material I rejected in QC' : 'Material rejected in QC', { ...base.qcDone, status: 'QC_FAILED', dateFrom: fy }),
    },
  ];
  const visible = rows.filter((r) => r.show);
  const ready = Boolean(user) && scopeDecided && !(scope === 'department' && headed.length === 0);

  /* One request per register and scope gives every status count. */
  const metaKeys = (Object.keys(metaParams) as MetaKey[]).filter((k) => metaEnabled[k] && visible.some((r) => r.meta?.set === k));
  const metaQueries = useQueries({
    queries: metaKeys.map((k) => {
      const url = `${metaPath[k]}${qs({ ...metaParams[k], page: 1, pageSize: 1 })}`;
      return {
        queryKey: ['live-meta', url],
        queryFn: async () => (await api.getWithMeta<unknown[], StatusMeta>(url)).meta,
        enabled: ready,
        staleTime: FRESH_MS,
        refetchInterval: LIVE_REFRESH_MS,
      };
    }),
  });
  const metaBy = Object.fromEntries(metaKeys.map((k, i) => [k, metaQueries[i]!])) as Partial<Record<MetaKey, (typeof metaQueries)[number]>>;

  /* Rows that count their own source (one-row page of the list, or the fetch-all request). */
  const sourceRows = visible.filter((r) => !r.meta);
  const sourceQueries = useQueries({
    queries: sourceRows.map((r) => {
      const url = countUrl(r.source);
      const all = r.source.kind === 'all';
      return {
        queryKey: all ? (r.source.queryKey ?? ['drill-all', url]) : ['live-count', url],
        queryFn: async (): Promise<unknown> => {
          if (all) return (await api.get<unknown[]>(url)) ?? [];
          return Number((await api.getWithMeta<unknown[], PageMeta>(url)).meta?.total ?? 0);
        },
        enabled: ready,
        staleTime: FRESH_MS,
        refetchInterval: LIVE_REFRESH_MS,
      };
    }),
  });

  // perf: the Home card counts the Pending Receipt list's own query (GrnPending.tsx, same key and
  // fetch): the purchase orders behind the PO lines waiting for material, from the same response.
  // p12: counted over EVERY pending line (/grn/po-items/totals), not the list's first 500.
  const toReceivePos = useQuery({
    queryKey: ['grn-po-items-pending', 'totals', qs({ view: 'pending', ...uomFilter })],
    queryFn: () => api.get<{ po_count: number }>(`/grn/po-items/totals${qs({ view: 'pending', ...uomFilter })}`),
    select: (t: { po_count: number }) => Number(t.po_count),
    enabled: ready && can('grn.create'),
    staleTime: FRESH_MS,
    refetchInterval: LIVE_REFRESH_MS,
  });

  interface Count { value: number | undefined; loading: boolean; failed: boolean; capped: boolean }
  const countOf = (r: WorkRow): Count => {
    if (r.meta) {
      const q = metaBy[r.meta.set];
      const d = q?.data as StatusMeta | undefined;
      return {
        value: d ? r.meta.statuses.reduce((s, k) => s + Number(d.statusCounts?.[k] ?? 0), 0) : undefined,
        loading: Boolean(q?.isLoading), failed: Boolean(q?.isError && !d), capped: false,
      };
    }
    const q = sourceQueries[sourceRows.indexOf(r)];
    const d = q?.data;
    const value = d == null ? undefined : Array.isArray(d) ? d.length : Number(d);
    return {
      value, loading: Boolean(q?.isLoading), failed: Boolean(q?.isError && d == null),
      capped: Boolean(r.source.cap && value != null && value >= r.source.cap),
    };
  };

  const laneTotal = (lane: LaneKey) => {
    let total = 0; let known = false; let loading = false; let capped = false;
    for (const r of visible) {
      if (r.lane !== lane || (r.assigned && !mine)) continue;
      const c = countOf(r);
      if (c.loading) loading = true;
      if (c.value != null) { total += c.value; known = true; }
      if (c.capped) capped = true;
    }
    return { total, known, loading, capped };
  };

  /* HOD: open requisitions of the department, employee by employee (the list's own rows, ≤ 200). */
  const openReqParams = { ...dept, status: OPEN_REQ, pageSize: 200, sortBy: 'requisitionDate', sortDir: 'desc' };
  const openReqs = useQuery({
    queryKey: ['live-dash', 'open-req-by-employee', qs(openReqParams)],
    queryFn: () => api.getWithMeta<OpenRequisition[], PageMeta>(`/requisitions${qs(openReqParams)}`),
    enabled: ready && scope === 'department' && canReq,
    staleTime: FRESH_MS,
    refetchInterval: LIVE_REFRESH_MS,
  });
  const employeeBars: BarDatum[] = useMemo(() => {
    const groups = new Map<string, { id: number | null; name: string; n: number }>();
    for (const r of openReqs.data?.data ?? []) {
      const k = r.requester_user_id != null ? `u${r.requester_user_id}` : `n${r.employee_name ?? ''}`;
      const g = groups.get(k) ?? { id: r.requester_user_id, name: r.employee_name || 'Not linked to a user', n: 0 };
      g.n += 1;
      groups.set(k, g);
    }
    return [...groups.entries()]
      .sort((a, b) => b[1].n - a[1].n)
      .slice(0, 12)
      .map(([k, g]) => ({
        key: k, label: g.name,
        parts: [{ value: g.n, color: 'var(--chart-1)', name: 'Open requisitions' }],
        onOpen: g.id != null
          ? () => drill.open(requisitionSource(`Open requisitions · ${g.name}`, { ...dept, status: OPEN_REQ, requesterId: [g.id] }))
          : undefined,
      }));
  }, [openReqs.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const openTotal = openReqs.data?.meta.total ?? 0;

  /* Performance: rates from the status counts the lanes already read (no extra request). */
  const sc = (set: MetaKey, statuses?: string[]) => {
    const d = metaBy[set]?.data as StatusMeta | undefined;
    if (!d) return undefined;
    return statuses ? statuses.reduce((s, k) => s + Number(d.statusCounts?.[k] ?? 0), 0) : Number(d.total ?? 0);
  };
  const ratio = (part: number | undefined, whole: number | undefined) => (part == null || whole == null || whole <= 0 ? null : (part / whole) * 100);
  const reqRaised = sc('reqFy') != null ? sc('reqFy')! - (sc('reqFy', ['DRAFT']) ?? 0) : undefined;
  const indDecided = sc('indFy', ['APPROVED', 'CLOSED', 'REJECTED']);
  const poIssued = sc('poFy') != null ? sc('poFy')! - (sc('poFy', ['DRAFT']) ?? 0) : undefined;
  const rings = [
    { key: 'req', label: 'Requisitions issued', word: 'issued', sub: 'fully issued or closed, of those raised', value: ratio(sc('reqFy', REQ_COMPLETED), reqRaised), show: canReq },
    { key: 'ind', label: 'Indents approved', word: 'approved', sub: 'approved, of those decided', value: ratio(sc('indFy', ['APPROVED', 'CLOSED']), indDecided), show: canIndent },
    { key: 'po', label: 'POs completed', word: 'completed', sub: 'completed, of those issued', value: ratio(sc('poFy', ['COMPLETED', 'SHORT_CLOSED']), poIssued), show: showPo },
  ].filter((r) => r.show);

  /* Organisation: department comparison and employee-wise work (analytics, by right). */
  const orgDept = deptIds ? { departmentId: deptIds } : {};
  const deptCompare: BreakdownOption[] = [
    {
      key: 'req-open', label: 'Open requisitions', show: canAny('dashboard.analyze', 'requisition.analyze'),
      path: '/analytics/requisition-breakdown/department', params: { status: OPEN_REQ, sortBy: 'count', limit: 15 },
      value: (r) => Number(r.requisitionCount ?? 0), name: 'Open requisitions', color: 'var(--chart-1)',
      source: (r) => requisitionSource(`Open requisitions · ${r.label}`, { departmentId: [Number(r.key)], status: OPEN_REQ }),
    },
    {
      key: 'ind-pending', label: 'Indent approvals', show: canAny('dashboard.analyze', 'indent.analyze'),
      path: '/analytics/indent-breakdown/department', params: { status: ['PENDING_APPROVAL'], sortBy: 'count', limit: 15 },
      value: (r) => Number(r.documentCount ?? 0), name: 'Indents waiting for approval', color: 'var(--chart-4)',
      source: (r) => indentSource(`Indents waiting for approval · ${r.label}`, { departmentId: [Number(r.key)], status: ['PENDING_APPROVAL'], excludeCancelled: true }),
    },
    {
      key: 'req-fy', label: `Requisitions ${sinceFy}`, show: canAny('dashboard.analyze', 'requisition.analyze'),
      path: '/analytics/requisition-breakdown/department', params: { dateFrom: fy, sortBy: 'count', limit: 15 },
      value: (r) => Number(r.requisitionCount ?? 0), name: 'Requisitions raised', color: 'var(--chart-6)',
      source: (r) => requisitionSource(`Requisitions raised · ${r.label}`, { departmentId: [Number(r.key)], dateFrom: fy, excludeCancelled: true }),
    },
  ];
  const employeeWork: BreakdownOption[] = [
    {
      key: 'po', label: 'POs raised', show: canAny('dashboard.analyze', 'po.analyze', 'indent.analyze', 'grn.analyze') && canPoView,
      path: '/analytics/breakdown/user', params: { ...orgDept, dateFrom: fy, sortBy: 'count', limit: 12 },
      value: (r) => Number(r.documentCount ?? r.poCount ?? 0), name: 'Purchase orders raised', color: 'var(--chart-1)',
      unassignedNote: (n) => `${n.toLocaleString('en-IN')} more came from the Google Sheets with no ERP user, so they are not shown by name.`,
      source: (r) => poSource(`Purchase orders raised by ${r.label}`, { ...orgDept, userId: [Number(r.key)], dateFrom: fy, excludeCancelled: true }),
    },
    {
      key: 'grn', label: 'GRNs received', show: canAny('dashboard.analyze', 'grn.analyze') && canGrnView,
      path: '/analytics/grn-breakdown/user', params: { ...orgDept, dateFrom: fy, sortBy: 'count', limit: 12 },
      value: (r) => Number(r.documentCount ?? 0), name: 'Goods receipts posted', color: 'var(--chart-3)',
      unassignedNote: (n) => `${n.toLocaleString('en-IN')} more came from the Google Sheets with no ERP user, so they are not shown by name.`,
      source: (r) => grnSource(`Goods receipts received by ${r.label}`, { ...orgDept, userId: [Number(r.key)], dateFrom: fy, status: ['POSTED'] }),
    },
    {
      key: 'ind', label: 'Indents raised', show: canAny('dashboard.analyze', 'indent.analyze') && canIndent,
      path: '/analytics/indent-breakdown/user', params: { ...orgDept, dateFrom: fy, sortBy: 'count', limit: 12 },
      value: (r) => Number(r.documentCount ?? 0), name: 'Indents raised', color: 'var(--chart-5)',
      unassignedNote: (n) => `${n.toLocaleString('en-IN')} more came from the Google Sheets with no ERP user, so they are not shown by name.`,
      source: (r) => indentSource(`Indents raised by ${r.label}`, { ...orgDept, userId: [Number(r.key)], dateFrom: fy, excludeCancelled: true }),
    },
    {
      key: 'req', label: 'Requisitions', show: canAny('dashboard.analyze', 'requisition.analyze') && canReq,
      path: '/analytics/requisition-breakdown/requester', params: { ...orgDept, dateFrom: fy, sortBy: 'count', limit: 12 },
      value: (r) => Number(r.requisitionCount ?? 0), name: 'Requisitions raised', color: 'var(--chart-2)',
      unassignedNote: (n) => `${n.toLocaleString('en-IN')} more came from the Google Sheets with no ERP user, so they are not shown by name.`,
      source: (r) => requisitionSource(`Requisitions of ${r.label}`, { ...orgDept, requesterId: [Number(r.key)], dateFrom: fy, excludeCancelled: true }),
    },
  ];

  /* Start new work. */
  const start: (Choice & { to: string; show: boolean })[] = [
    { key: 'req', show: can('requisition.create'), to: '/requisitions/new', title: 'Create Requisition', text: 'Ask the store for material you need for your work.', icon: <PackageCheck size={28} />, go: 'Create' },
    { key: 'indent', show: can('indent.create'), to: '/indents/new', title: 'Create Indent', text: 'Ask the purchase team to buy material.', icon: <FileText size={28} />, go: 'Create' },
    { key: 'po', show: can('po.create'), to: '/purchase-orders/new', title: 'Create Purchase Order', text: 'Order material from a supplier — from an indent, or directly.', icon: <ShoppingCart size={28} />, go: 'Create' },
    { key: 'grn', show: can('grn.create'), to: '/grn/new', title: 'Receive Material', text: 'Enter material that has arrived at the store.', icon: <Truck size={28} />, go: 'Receive' },
  ].filter((s) => s.show);

  /* Refresh. */
  const LIVE = new Set(['live-count', 'live-meta', 'live-dash', 'drill', 'drill-all', 'grn-po-items-pending']);
  const fetching = useIsFetching({ predicate: (q) => typeof q.queryKey[0] === 'string' && LIVE.has(q.queryKey[0]) });
  const refresh = () => void queryClient.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === 'string' && LIVE.has(q.queryKey[0]) });

  const laneRefs = useRef<Partial<Record<LaneKey, HTMLElement | null>>>({});
  const scopeIcon: Record<WorkScope, ReactNode> = { mine: <UserIcon size={14} />, department: <Users size={14} />, organisation: <Globe size={14} /> };
  const roleLine = [user?.designation, user?.department].filter(Boolean).join(' · ');

  return (
    <>
      <PageHeader
        title={`Welcome${user?.employeeName ? `, ${user.employeeName}` : ''}`}
        subtitle={
          mine ? 'Your work: what is waiting, what is moving and what you have completed. Press any line to see its records.'
            : scope === 'department' ? `Everything in ${deptName}: the department's work, approvals and people.`
            : 'The whole organisation: every department\'s work, side by side.'
        }
        meta={roleLine || undefined}
        actions={
          <Button variant="secondary" size="sm" icon={<RefreshCw size={13} />} loading={fetching > 0} onClick={refresh}>
            Refresh
          </Button>
        }
      />

      <div className="stack" style={{ gap: 16 }}>
        {(scopes.length > 1 || scope === 'organisation' || usableUoms.length > 0) && (
          <div className="card lux-filters" role="group" aria-label="Whose work is shown">
            {scopes.length > 1 && (
              <div className="field" style={{ flex: '0 1 auto' }}>
                <span className="field-label">Show</span>
                <div className="lux-scope" role="group" aria-label="Scope">
                  {scopes.map((s) => (
                    <button key={s} type="button" aria-pressed={scope === s} onClick={() => { setPicked(s); setDeptChoice(''); }}>
                      {scopeIcon[s]} {SCOPE_LABEL[s]}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {(scope === 'organisation' || (scope === 'department' && headed.length > 1)) && (
              <label className="field">
                <span className="field-label"><Building2 size={12} style={{ verticalAlign: -2, marginRight: 4 }} aria-hidden />Department</span>
                <Select value={deptChoice} onChange={(e) => setDeptChoice(e.target.value)} aria-label="Department">
                  <option value="">{scope === 'department' ? 'All my departments' : 'All departments'}</option>
                  {deptOptions.map((o) => <option key={o.value} value={String(o.value)}>{o.label}</option>)}
                </Select>
              </label>
            )}
            {usableUoms.length > 0 && (
              <label className="field">
                <span className="field-label"><ClipboardList size={12} style={{ verticalAlign: -2, marginRight: 4 }} aria-hidden />UOM</span>
                <Select value={uomChoice} onChange={(e) => setUomChoice(e.target.value)} aria-label="Unit of Measure">
                  <option value="">All units</option>
                  {usableUoms.map((o) => <option key={o.value} value={String(o.value)}>{o.label}</option>)}
                </Select>
              </label>
            )}
            {scope === 'department' && (
              <div className="lux-muted" style={{ alignSelf: 'center', fontSize: 12 }}>
                <Building2 size={12} style={{ verticalAlign: -2, marginRight: 4 }} aria-hidden />
                You head {headed.map((d) => d.name).join(', ')}; other departments are not shown.
              </div>
            )}
          </div>
        )}

        {!ready && user && scopeDecided === false && (
          <div className="lux-muted" style={{ fontSize: 13 }}>Loading your departments…</div>
        )}

        {/* Summary: one tile per section */}
        {ready && visible.length > 0 && (
          <LuxGrid min={170} fit>
            {LANES.map((l, i) => {
              const t = laneTotal(l.key);
              if (!visible.some((r) => r.lane === l.key)) return null;
              return (
                <LuxKpi
                  key={l.key} index={i} label={l.title} tone={l.tone} icon={l.icon} large
                  value={t.known ? `${t.total.toLocaleString('en-IN')}${t.capped ? '+' : ''}` : null}
                  loading={!t.known && t.loading}
                  zero={t.known && t.total === 0}
                  sub={l.sub}
                  action="Show the list"
                  onOpen={() => laneRefs.current[l.key]?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                />
              );
            })}
          </LuxGrid>
        )}

        {/* The lanes */}
        {ready && (
          <div className="lux-lanes">
            {LANES.map((l) => {
              const laneRows = visible.filter((r) => r.lane === l.key);
              if (laneRows.length === 0) return null;
              const t = laneTotal(l.key);
              return (
                <section
                  key={l.key} ref={(el) => { laneRefs.current[l.key] = el; }}
                  className="card lux-lane" aria-label={l.title} style={{ ['--lane' as string]: l.color, scrollMarginTop: 90 }}
                >
                  <div className="lux-lane-head">
                    <span className="lux-lane-dot" aria-hidden />
                    <span className="lux-lane-title">{l.title}</span>
                    <span className="lux-muted" style={{ fontSize: 12 }}>{l.sub}</span>
                    <span className="lux-lane-total">{t.known ? t.total.toLocaleString('en-IN') : '…'}</span>
                  </div>
                  <div className="lux-lane-list">
                    {laneRows.map((r) => {
                      const c = countOf(r);
                      const hint = r.key === 'to-receive' && toReceivePos.data != null && r.source.kind === 'all'
                        ? `In ${toReceivePos.data.toLocaleString('en-IN')} purchase order${toReceivePos.data === 1 ? '' : 's'}. Open a PO to receive it.`
                        : r.hint;
                      return (
                        <button key={r.key} type="button" className="lux-row-btn" onClick={() => drill.open(r.source)} aria-label={`${r.label}: ${c.loading ? 'loading' : c.failed ? 'could not load' : c.value ?? ''}. Open the records.`}>
                          <span className="lux-kpi-icon" aria-hidden style={{ width: 30, height: 30 }}>{r.icon}</span>
                          <span className="grow">
                            <span className="lux-row-label" style={{ display: 'block' }}>
                              {r.label}
                              {r.assigned && <span style={{ marginLeft: 8 }}><Badge tone="pending">Assigned to you</Badge></span>}
                            </span>
                            <span className="lux-row-hint">{c.failed ? 'Could not load this count. Press Refresh to try again.' : hint}</span>
                          </span>
                          <span className={`lux-row-count ${c.value === 0 ? 'is-zero' : ''}`}>
                            {c.loading ? '…' : c.failed ? '—' : c.value == null ? '—' : `${c.value.toLocaleString('en-IN')}${c.capped ? '+' : ''}`}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        )}

        {/* Department (HOD): employee-wise distribution and performance */}
        {ready && (scope !== 'mine' || rings.length > 0) && (
          <section aria-label="People and performance">
            <LuxSection
              icon={scope === 'organisation' ? <Globe size={15} /> : scope === 'department' ? <Users size={15} /> : <TrendingUp size={15} />}
              title={scope === 'organisation' ? 'Departments & people' : scope === 'department' ? 'Your department\'s people' : 'Your performance'}
              sub={sinceFy}
            />
            <div className="lux-two">
              {scope === 'department' && canReq && (
                <div className="card lux-panel">
                  <div className="lux-panel-head">
                    <span className="lux-section-icon" aria-hidden style={{ width: 30, height: 30 }}><Users size={15} /></span>
                    <div className="grow">
                      <div className="lux-panel-title">Open requisitions by employee</div>
                      <div className="lux-panel-sub">
                        Waiting for approval or material · press an employee to see theirs
                        {openTotal > 200 ? ` · the latest 200 of ${openTotal.toLocaleString('en-IN')}` : ''}
                      </div>
                    </div>
                  </div>
                  <LuxPanelState q={openReqs}>
                    <LuxBars data={employeeBars} empty="No open requisitions in the department." />
                  </LuxPanelState>
                </div>
              )}

              {scope === 'organisation' && (
                <BreakdownPanel
                  title="Department comparison"
                  sub="Press a department to see its records"
                  icon={<Building2 size={15} />}
                  options={deptCompare}
                  empty="Nothing open in any department."
                />
              )}
              {scope === 'organisation' && (
                <BreakdownPanel
                  title="Employee-wise work"
                  sub={`${sinceFy}${deptIds ? ` · ${deptName}` : ''} · press a name to see the documents`}
                  icon={<Users size={15} />}
                  options={employeeWork}
                  empty="No documents in this financial year."
                />
              )}

              {rings.length > 0 && (
                <div className="card lux-panel">
                  <div className="lux-panel-head">
                    <span className="lux-section-icon" aria-hidden style={{ width: 30, height: 30 }}><TrendingUp size={15} /></span>
                    <div className="grow">
                      <div className="lux-panel-title">{mine ? 'My performance' : scope === 'department' ? 'Department performance' : 'Performance'}</div>
                      <div className="lux-panel-sub">{sinceFy}{deptIds ? ` · ${deptName}` : ''}</div>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 18, flexWrap: 'wrap', justifyContent: 'space-around' }}>
                    {rings.map((r) => (
                      <div key={r.key} style={{ display: 'grid', justifyItems: 'center', gap: 6 }}>
                        <LuxRing value={r.value} label={r.label} sub={r.word} />
                        <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-2)' }}>{r.label}</span>
                        <span className="lux-muted" style={{ fontSize: 11 }}>{r.sub}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {start.length > 0 && (
          <section aria-label="Start new work">
            <LuxSection icon={<Inbox size={15} />} title="Start new work" />
            <ChoiceCards choices={start} onChoose={(k) => { const s = start.find((x) => x.key === k); if (s) navigate(s.to); }} />
          </section>
        )}

        {ready && visible.length === 0 && start.length === 0 && (
          <div className="card" style={{ padding: 'var(--sp-8)', textAlign: 'center', color: 'var(--text-muted)' }}>
            You do not have any work screens yet. Please ask your administrator to give you access.
          </div>
        )}
      </div>
    </>
  );
}
