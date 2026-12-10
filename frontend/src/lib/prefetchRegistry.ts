/**
 * What the login prefetch warms (lib/bootstrap.ts): the queries each screen asks for when it
 * opens with nothing in its address, for every screen the signed-in user may open.
 *
 * Each entry is the SAME queryKey and the SAME fetch as the screen's own useQuery, so the
 * screen renders from the cache instead of asking again. The masters come from the hooks'
 * own builders (lib/masters.ts); a screen that builds its key inline is mirrored here, and
 * `mirrors` names the text of that screen's source the entry depends on —
 * prefetchRegistry.test.ts fails when a screen's key or fetch changes and this file was not
 * changed with it.
 *
 * Only first pages (25–100 rows), aggregates and catalogues: never a whole register. Left
 * out on purpose:
 *   · /inventory/requisition-queue — the whole open queue in one answer (3.5 MB on the
 *     29-Nov copy, ~5,850 lines);
 *   · stock movement & decision (the screen keeps its data 10 s, so a prefetch would be
 *     fetched again on arrival anyway), FMS reconciliation (two 0.2–0.3 s queries);
 *   · GSTIN lookup (it may call the GSTIN provider), the admin screens, sync and health
 *     panels (no Google Sheets request is ever started by the prefetch);
 *   · anything the user's rights do not open (no 403 noise).
 */
import type { QueryKey } from '@tanstack/react-query';
import { api, qs } from './api';
import { STALE, type DataClass } from './queryPolicy';
import { employeesQuery, itemSearchQuery, lookupsQuery, settingsQuery, supplierSearchQuery } from './masters';
import { SCREEN_ACCESS, navAllowed } from '../layout/navModel';

export type Can = (permission: string) => boolean;

export interface PrefetchEntry {
  /** Stable id: the status line and the tests name entries by it. */
  id: string;
  /** What the entry warms, in words, for the status tooltip. */
  label: string;
  klass: DataClass;
  /** The screen's route guard AND the endpoint's own permission: nothing is asked that would be refused. */
  allowed: (can: Can) => boolean;
  queryKey: QueryKey;
  queryFn: (ctx: { signal?: AbortSignal }) => Promise<unknown>;
  staleTime: number;
  /** The screen source this entry copies, and the text in it the copy depends on (tests). */
  mirrors?: { file: string; contains: string[] };
}

export interface ChunkEntry {
  id: string;
  allowed: (can: Can) => boolean;
  /** The same module App.tsx lazy-loads, so the route opens without waiting for its code. */
  load: () => Promise<unknown>;
}

const anyOf = (...ps: string[]) => (can: Can) => ps.some((p) => can(p));
const allOf = (...ps: string[]) => (can: Can) => ps.every((p) => can(p));
const always = () => true;
const screen = (path: keyof typeof SCREEN_ACCESS) => (can: Can) => navAllowed(SCREEN_ACCESS[path], can);

/** A list's first page as its screen asks for it: `get` or `getWithMeta` of one URL. */
const getWithMeta = (path: string) => ({ signal }: { signal?: AbortSignal }) => api.getWithMeta(path, signal);
const get = (path: string) => ({ signal }: { signal?: AbortSignal }) => api.get(path, signal);

/** The address-less filter state every useFilters screen starts from (lib/useFilters.ts). */
const FIRST_PAGE = qs({ page: 1, pageSize: 25 });

/* ── Masters: every dropdown, filter bar and picker ─────────────────────────────────── */

const master = (id: string, label: string, allowed: (can: Can) => boolean,
  q: { queryKey: QueryKey; queryFn: () => Promise<unknown>; staleTime: number }): PrefetchEntry =>
  ({ id, label, klass: q.staleTime === STALE.master ? 'master' : 'picker', allowed, queryKey: q.queryKey, queryFn: () => q.queryFn(), staleTime: q.staleTime });

const MASTERS: PrefetchEntry[] = [
  master('lookups', 'Departments, cost centres, indent types, UOMs', always, lookupsQuery()),
  master('users', 'People (requested by, HOD)', always, employeesQuery()),
  master('settings', 'Company settings', always, settingsQuery()),
  master('item-picker', 'Item picker', anyOf('item.view'), itemSearchQuery('', undefined, 250, 0)),
  master('supplier-picker', 'Supplier picker', anyOf('supplier.view'), supplierSearchQuery('')),
];

/* ── First pages of the registers ────────────────────────────────────────────────────── */

const list = (e: Omit<PrefetchEntry, 'klass' | 'staleTime'> & { klass?: DataClass }): PrefetchEntry =>
  ({ klass: 'list', staleTime: STALE[e.klass ?? 'list'], ...e } as PrefetchEntry);

const PRIMARY: PrefetchEntry[] = [
  list({
    id: 'indents', label: 'All indents', allowed: anyOf('indent.view'),
    queryKey: ['indents', FIRST_PAGE], queryFn: getWithMeta(`/indents${FIRST_PAGE}`),
    mirrors: { file: 'pages/indent/IndentList.tsx', contains: ['page: filters.page, pageSize: filters.pageSize, search: filters.search,', "queryKey: ['indents', query]", '}>(`/indents${query}`)'] },
  }),
  list({
    id: 'po-all', label: 'All purchase orders', allowed: anyOf('po.view'),
    queryKey: ['purchase-orders', qs({ page: 1, pageSize: 25, view: 'all' })], queryFn: getWithMeta(`/purchase-orders${qs({ page: 1, pageSize: 25, view: 'all' })}`),
    mirrors: { file: 'pages/po/PoList.tsx', contains: ['page: filters.page, pageSize: filters.pageSize, sortBy: filters.sortBy, sortDir: filters.sortDir,', "queryKey: ['purchase-orders', query]", '}>(`/purchase-orders${query}`)', 'hodId: filters.hodId, view, overdue: filters.overdue,'] },
  }),
  list({
    id: 'grn', label: 'All GRNs', allowed: anyOf('grn.view'),
    queryKey: ['grn', FIRST_PAGE], queryFn: getWithMeta(`/grn${FIRST_PAGE}`),
    mirrors: { file: 'pages/grn/GrnList.tsx', contains: ['page: filters.page, pageSize: filters.pageSize, search: filters.search,', "queryKey: ['grn', query]", '}>(`/grn${query}`)'] },
  }),
  list({
    id: 'requisitions', label: 'All requisitions', allowed: anyOf('requisition.view'),
    queryKey: ['requisitions', undefined, FIRST_PAGE], queryFn: getWithMeta(`/requisitions${FIRST_PAGE}`),
    mirrors: { file: 'pages/requisition/RequisitionList.tsx', contains: ['page: filters.page, pageSize: filters.pageSize, search: filters.search,', "queryKey: ['requisitions', scope, query]", '}>(`/requisitions${query}`)', 'view: scope,'] },
  }),
  list({
    id: 'inventory-overview', label: 'Inventory overview', klass: 'dashboard', allowed: allOf('inventory.view'),
    queryKey: ['inventory-overview'], queryFn: get('/inventory/overview'),
    mirrors: { file: 'pages/inventory/InventoryStockPage.tsx', contains: ["queryKey: ['inventory-overview'],", "api.get<OverviewData>('/inventory/overview')"] },
  }),
  list({
    id: 'inventory-stock', label: 'Stock register', allowed: allOf('inventory.view'),
    queryKey: ['inventory-stock', { page: 1, pageSize: 25 }], queryFn: getWithMeta(`/inventory/stock${FIRST_PAGE}`),
    mirrors: { file: 'pages/inventory/InventoryStockPage.tsx', contains: ['const [stockPage, setStockPage] = useState(1);', 'const [stockPageSize, setStockPageSize] = useState(25);', "queryKey: ['inventory-stock', stockParams],", '>(`/inventory/stock${qs(stockParams)}`)'] },
  }),
  list({
    id: 'jw-kpis', label: 'Job work dashboard', klass: 'dashboard', allowed: anyOf('job_work.view'),
    queryKey: ['job-work-kpis'], queryFn: get('/job-work/dashboard/kpis'),
    mirrors: { file: 'pages/job-work/JobWorkDashboard.tsx', contains: ["queryKey: ['job-work-kpis'],", "api.get<KpiPayload>('/job-work/dashboard/kpis')"] },
  }),
  list({
    id: 'jw-charts', label: 'Job work charts', klass: 'dashboard', allowed: anyOf('job_work.view'),
    queryKey: ['job-work-charts'], queryFn: get('/job-work/dashboard/charts'),
    mirrors: { file: 'pages/job-work/JobWorkDashboard.tsx', contains: ["queryKey: ['job-work-charts'],", "api.get<ChartsPayload>('/job-work/dashboard/charts')"] },
  }),
  list({
    id: 'reports-catalog', label: 'Reports catalogue', klass: 'master', allowed: screen('/reports'),
    // p3 integration: the Reports page (p3-reports) reads the catalog with its meta ({ data, meta }),
    // so the prefetch must cache the same shape under the same key.
    queryKey: ['reports-catalog'], queryFn: getWithMeta('/reports/catalog'),
    mirrors: { file: 'pages/ReportsPage.tsx', contains: ["queryKey: ['reports-catalog'],", "api.getWithMeta<ReportCatalogEntry[], ReportCatalogMeta>('/reports/catalog')"] },
  }),
  list({
    id: 'notifications', label: 'Notifications', allowed: always,
    queryKey: ['notifs-list', 'ALL'], queryFn: get(`/notifications${qs({ category: undefined })}`),
    mirrors: { file: 'layout/AppShell.tsx', contains: ["queryKey: ['notifs-list', categoryFilter],", "api.get<any>(`/notifications${qs({ category: categoryFilter !== 'ALL' ? categoryFilter : undefined })}`)", "useState<string>('ALL')"] },
  }),
];

/* ── Dashboards ──────────────────────────────────────────────────────────────────────── */

/** The dashboard's universal filter with nothing chosen: qs({}) is ''. */
const NO_FILTER = '';
const canTrends = anyOf('dashboard.analyze', 'po.analyze', 'indent.analyze', 'grn.analyze', 'requisition.analyze');
const canBreakdown = anyOf('dashboard.analyze', 'po.analyze', 'indent.analyze', 'grn.analyze');
const dashboardMirror = (...contains: string[]) => ({ file: 'pages/Dashboard.tsx', contains });

const DASHBOARDS: PrefetchEntry[] = [
  list({
    id: 'dash-kpis', label: 'Management analysis: KPIs', klass: 'dashboard', allowed: anyOf('dashboard.view'),
    queryKey: ['analytics', 'kpis', NO_FILTER], queryFn: getWithMeta('/analytics/kpis'),
    mirrors: dashboardMirror("queryKey: ['analytics', 'kpis', query],", '`/analytics/kpis${query}`'),
  }),
  list({
    id: 'dash-trends', label: 'Management analysis: trends', klass: 'dashboard', allowed: (can) => can('dashboard.view') && canTrends(can),
    queryKey: ['analytics', 'trends', NO_FILTER, 'month'], queryFn: get('/analytics/trends?granularity=month'),
    mirrors: dashboardMirror("queryKey: ['analytics', 'trends', query, granularity],", "useState<'day' | 'week' | 'month'>('month')", "`/analytics/trends${query}${query ? '&' : '?'}granularity=${granularity}`"),
  }),
  list({
    id: 'dash-breakdown', label: 'Management analysis: by supplier', klass: 'dashboard', allowed: (can) => can('dashboard.view') && canBreakdown(can),
    queryKey: ['analytics', 'breakdown', 'supplier', NO_FILTER], queryFn: getWithMeta('/analytics/breakdown/supplier?limit=12'),
    mirrors: dashboardMirror("queryKey: ['analytics', 'breakdown', dimension, query],", "useState<Dimension>('supplier')", "`/analytics/breakdown/${dimension}${query}${query ? '&' : '?'}limit=12`"),
  }),
  list({
    id: 'dash-ageing', label: 'Management analysis: ageing', klass: 'dashboard', allowed: (can) => can('dashboard.view') && canTrends(can),
    queryKey: ['analytics', 'ageing', 'po', NO_FILTER], queryFn: get('/analytics/ageing?basis=po'),
    mirrors: dashboardMirror("queryKey: ['analytics', 'ageing', ageBasis, query],", "useState<'po' | 'indent'>('po')", "`/analytics/ageing${query}${query ? '&' : '?'}basis=${ageBasis}`"),
  }),
  list({
    id: 'dash-exceptions', label: 'Management analysis: exceptions', klass: 'dashboard', allowed: allOf('dashboard.view', 'dashboard.analyze'),
    queryKey: ['analytics', 'exceptions', NO_FILTER], queryFn: get('/analytics/exceptions'),
    mirrors: dashboardMirror("queryKey: ['analytics', 'exceptions', query],", '`/analytics/exceptions${query}`'),
  }),
  list({
    id: 'dash-suppliers', label: 'Management analysis: supplier performance', klass: 'dashboard',
    allowed: (can) => can('dashboard.view') && (can('po.analyze') || can('dashboard.analyze')),
    queryKey: ['analytics', 'supplier-performance', NO_FILTER], queryFn: get('/analytics/supplier-performance?limit=10'),
    mirrors: dashboardMirror("queryKey: ['analytics', 'supplier-performance', query],", "`/analytics/supplier-performance${query}${query ? '&' : '?'}limit=10`"),
  }),
  list({
    id: 'req-summary', label: 'Requisition dashboard', klass: 'dashboard', allowed: allOf('requisition.view', 'requisition.analyze'),
    queryKey: ['requisitions', 'analysis', 'summary', NO_FILTER], queryFn: get('/requisitions/analysis/summary'),
    mirrors: { file: 'pages/requisition/RequisitionList.tsx', contains: ["queryKey: ['requisitions', 'analysis', 'summary', summaryQuery],", 'api.get<DashboardSummary>(`/requisitions/analysis/summary${summaryQuery}`)'] },
  }),
];

/* ── The other views of each module ──────────────────────────────────────────────────── */

const poView = (view: 'pending' | 'complete') => qs({ page: 1, pageSize: 25, view });
const reqScope = (scope: 'mine' | 'store-queue' | 'hod-pending') => qs({ page: 1, pageSize: 25, view: scope });
const reqMirror = { file: 'pages/requisition/RequisitionList.tsx', contains: ["queryKey: ['requisitions', scope, query]", 'view: scope,'] };
const category = (cat: 'RM' | 'FG' | 'WIP' | 'TRADING' | 'GENERAL'): PrefetchEntry[] => [
  list({
    id: `inv-${cat.toLowerCase()}-summary`, label: `${cat} workspace`, klass: 'dashboard', allowed: allOf('inventory.view'),
    queryKey: ['inventory-category-summary', cat], queryFn: get(`/inventory/categories/${cat}/summary`),
    mirrors: { file: 'pages/inventory/CategoryWorkspaceView.tsx', contains: ["queryKey: ['inventory-category-summary', category],", 'api.get<CategorySummary>(`/inventory/categories/${category}/summary`)'] },
  }),
  list({
    id: `inv-${cat.toLowerCase()}-items`, label: `${cat} stock`, allowed: allOf('inventory.view'),
    queryKey: ['inventory-category-items', cat, { page: 1, pageSize: 25 }], queryFn: getWithMeta(`/inventory/categories/${cat}${FIRST_PAGE}`),
    mirrors: { file: 'pages/inventory/CategoryWorkspaceView.tsx', contains: ["queryKey: ['inventory-category-items', category, stockParams],", 'api.getWithMeta<CategoryItemRow[], PageMeta>(`/inventory/categories/${category}${qs(stockParams)}`)', 'const [stockPage, setStockPage] = useState(1);', 'const [stockPageSize, setStockPageSize] = useState(25);'] },
  }),
];
const jwRegister = (path: string, label: string): PrefetchEntry => list({
  id: `jw-${path.split('/')[2]}`, label, allowed: anyOf('job_work.view'),
  queryKey: ['jw-register', path, { page: 1, pageSize: 25, sortDir: 'desc' }],
  queryFn: getWithMeta(`${path}${qs({ page: 1, pageSize: 25, sortDir: 'desc' })}`),
  mirrors: { file: 'pages/job-work/JobWorkPage.tsx', contains: ["queryKey: ['jw-register', path, params],", 'api.getWithMeta<Row[], PageMeta>(`${path}${qs(params)}`)', "useState<'asc' | 'desc'>('desc')", `useRegister('${path}'`] },
});
const docs = (kind: 'indent' | 'po' | 'grn' | 'requisition', right: string, label: string): PrefetchEntry => list({
  id: `docs-${kind}`, label, allowed: anyOf(right),
  queryKey: ['documents-search', kind, ''], queryFn: get(`/documents/search${qs({ kind, q: '', limit: 25 })}`),
  mirrors: { file: 'pages/documents/DocumentsPage.tsx', contains: ["queryKey: ['documents-search', searchKind, q],", 'api.get<Hit[]>(`/documents/search${qs({ kind: searchKind, q, limit: 25 })}`, signal)', "useState<'requisition' | 'issue-slip'>('requisition')"] },
});

const SECONDARY: PrefetchEntry[] = [
  list({
    id: 'po-pending', label: 'Open POs', allowed: anyOf('po.view'),
    queryKey: ['purchase-orders', poView('pending')], queryFn: getWithMeta(`/purchase-orders${poView('pending')}`),
    mirrors: { file: 'pages/po/PoList.tsx', contains: ["location.pathname.endsWith('/pending')"] },
  }),
  list({
    id: 'po-pending-evidence', label: 'Open POs: receipt evidence', allowed: anyOf('po.view'),
    queryKey: ['purchase-orders', 'receipt-evidence', 'summary', qs({ view: 'pending' })],
    queryFn: get(`/purchase-orders/receipt-evidence/summary${qs({ view: 'pending' })}`),
    mirrors: { file: 'pages/po/PoList.tsx', contains: ["queryKey: ['purchase-orders', 'receipt-evidence', 'summary', summaryQuery],", 'const summaryQuery = qs(listFilters);', "enabled: view === 'pending' || view === 'unreceived',"] },
  }),
  list({
    id: 'po-complete', label: 'Completed POs', allowed: anyOf('po.view'),
    queryKey: ['purchase-orders', poView('complete')], queryFn: getWithMeta(`/purchase-orders${poView('complete')}`),
    mirrors: { file: 'pages/po/PoList.tsx', contains: ["location.pathname.endsWith('/complete')"] },
  }),
  list({
    id: 'po-awaiting', label: 'Indent pending for PO', allowed: anyOf('po.create'),
    // The PO subtab asks with scope 'po' (pendingScreenControls) and no view chip: ?scope=po&page=1&pageSize=50.
    queryKey: ['indent-pending-lines', qs({ scope: 'po', page: 1, pageSize: 50 })],
    queryFn: getWithMeta(`/indents/pending-lines${qs({ scope: 'po', page: 1, pageSize: 50 })}`),
    mirrors: {
      file: 'pages/indent/IndentPendingLines.tsx',
      contains: [
        "const defaultView = mode === 'po' ? 'PENDING_PO' : 'ALL';",
        'const params = pendingLinesParams(filters, true, defaultView, controls.scope);',
        "queryKey: ['indent-pending-lines', query],",
        'api.getWithMeta<PendingLineRow[], PendingMeta>(`/indents/pending-lines${query}`)',
      ],
    },
  }),
  list({
    id: 'grn-pending', label: 'Material to receive', allowed: anyOf('grn.create'),
    queryKey: ['grn-po-items-pending', qs({ view: 'pending', limit: 5000 })], queryFn: get(`/grn/po-items${qs({ view: 'pending', limit: 5000 })}`),
    mirrors: { file: 'pages/grn/GrnPending.tsx', contains: ["view: 'pending',", 'limit: 5000,', "queryKey: ['grn-po-items-pending', query],", 'api.get<PendingLine[]>(`/grn/po-items${query}`)'] },
  }),
  list({
    id: 'grn-labels', label: 'GRN labels', allowed: anyOf('grn.view'),
    queryKey: ['grn-labels', qs({ page: 1, pageSize: 50 })], queryFn: getWithMeta(`/grn/labels${qs({ page: 1, pageSize: 50 })}`),
    mirrors: { file: 'pages/grn/GrnLabels.tsx', contains: ["queryKey: ['grn-labels', query],", 'api.getWithMeta<LabelRow[], PageMeta>(`/grn/labels${query}`)', 'status: status || undefined, page, pageSize,', 'const [page, setPage] = useState(1);\n  const pageSize = 50;'] },
  }),
  list({
    id: 'qc', label: 'Quality control', allowed: anyOf('qc.view'),
    queryKey: ['qc-inspections', { page: 1, pageSize: 25 }], queryFn: getWithMeta(`/qc/inspections${FIRST_PAGE}`),
    mirrors: { file: 'pages/qc/QcPage.tsx', contains: ["queryKey: ['qc-inspections', params],", '}>(`/qc/inspections${qs(params)}`)', 'page: filters.page ?? page,', 'pageSize: filters.pageSize ?? pageSize,'] },
  }),
  list({
    id: 'qc-stats', label: 'Quality control: totals', klass: 'dashboard', allowed: anyOf('qc.view'),
    queryKey: ['qc-stats', {}], queryFn: get('/qc/stats'),
    mirrors: { file: 'pages/qc/QcPage.tsx', contains: ["queryKey: ['qc-stats', statsParams],", 'api.get<QcStats>(`/qc/stats${qs(statsParams)}`)'] },
  }),
  list({ id: 'req-mine', label: 'My requisitions', allowed: anyOf('requisition.view'), queryKey: ['requisitions', 'mine', reqScope('mine')], queryFn: getWithMeta(`/requisitions${reqScope('mine')}`), mirrors: reqMirror }),
  list({ id: 'req-store-queue', label: 'Material to issue', allowed: allOf('requisition.view', 'requisition.issue'), queryKey: ['requisitions', 'store-queue', reqScope('store-queue')], queryFn: getWithMeta(`/requisitions${reqScope('store-queue')}`), mirrors: reqMirror }),
  list({ id: 'req-hod-queue', label: 'Waiting for my approval', allowed: allOf('requisition.view', 'requisition.approve'), queryKey: ['requisitions', 'hod-pending', reqScope('hod-pending')], queryFn: getWithMeta(`/requisitions${reqScope('hod-pending')}`), mirrors: reqMirror }),
  list({
    id: 'inventory-ledger', label: 'Movement ledger', allowed: allOf('inventory.view'),
    queryKey: ['inventory-ledger', { page: 1, pageSize: 25 }], queryFn: getWithMeta(`/inventory/ledger${FIRST_PAGE}`),
    mirrors: { file: 'pages/inventory/InventoryStockPage.tsx', contains: ["queryKey: ['inventory-ledger', ledgerParams],", '>(`/inventory/ledger${qs(ledgerParams)}`)', 'const [ledgerPage, setLedgerPage] = useState(1);', 'const [ledgerPageSize, setLedgerPageSize] = useState(25);'] },
  }),
  list({
    id: 'inventory-adjustments', label: 'Count adjustments', allowed: allOf('inventory.view'),
    queryKey: ['inventory-adjustments', { page: 1, pageSize: 25 }], queryFn: getWithMeta(`/inventory/adjustments${FIRST_PAGE}`),
    mirrors: { file: 'pages/inventory/InventoryStockPage.tsx', contains: ["queryKey: ['inventory-adjustments', adjParams],", 'api.getWithMeta<AdjustmentRow[], PageMeta>(`/inventory/adjustments${qs(adjParams)}`)', 'const [adjPage, setAdjPage] = useState(1);', 'const [adjPageSize, setAdjPageSize] = useState(25);'] },
  }),
  list({
    id: 'auto-indents-stats', label: 'Auto-indent totals', klass: 'dashboard', allowed: anyOf('auto_indent.view'),
    queryKey: ['auto-indents-stats'], queryFn: get('/inventory/auto-indents/stats'),
    mirrors: { file: 'pages/inventory/InventoryStockPage.tsx', contains: ["queryKey: ['auto-indents-stats'],", "api.get<AutoIndentStats>('/inventory/auto-indents/stats')"] },
  }),
  list({
    id: 'auto-indents', label: 'Auto-indent', allowed: anyOf('auto_indent.view'),
    queryKey: ['auto-indents', { page: 1, pageSize: 25 }], queryFn: getWithMeta(`/inventory/auto-indents${FIRST_PAGE}`),
    mirrors: { file: 'pages/inventory/InventoryStockPage.tsx', contains: ["queryKey: ['auto-indents', indentParams],", '}>(`/inventory/auto-indents${qs(indentParams)}`)', 'page: filters.page ?? indentPage,', 'pageSize: filters.pageSize ?? indentPageSize,'] },
  }),
  list({
    id: 'direct-issues', label: 'Direct issue register', allowed: anyOf('direct_issue.view'),
    queryKey: ['direct-issues', { page: 1, pageSize: 20 }], queryFn: getWithMeta(`/inventory/direct-issues${qs({ page: 1, pageSize: 20 })}`),
    mirrors: { file: 'pages/inventory/DirectIssuePage.tsx', contains: ["queryKey: ['direct-issues', queryParams],", '}>(`/inventory/direct-issues${qs(queryParams)}`)', 'const [page, setPage] = useState(1);\n  const pageSize = 20;'] },
  }),
  ...category('RM'), ...category('FG'), ...category('WIP'), ...category('TRADING'), ...category('GENERAL'),
  jwRegister('/job-work/conversion/outward', 'Conversion & moulding'),
  jwRegister('/job-work/fms/outward', 'Outsourced FMS'),
  jwRegister('/job-work/gate-pass/outward', 'Returnable gate pass'),
  list({
    id: 'jw-fms-filters', label: 'Outsourced FMS filters', klass: 'master', allowed: anyOf('job_work.view'),
    queryKey: ['jw-fms-filters'], queryFn: get('/job-work/fms/filters'),
    mirrors: { file: 'pages/job-work/JobWorkPage.tsx', contains: ["queryKey: ['jw-fms-filters'],", "api.get<{ processes: string[]; departments: string[] }>('/job-work/fms/filters')"] },
  }),
  list({
    id: 'jw-annexure', label: 'Annexure-II register', allowed: anyOf('job_work.view'),
    queryKey: ['jw-annexure', { page: 1, pageSize: 25, sortDir: 'desc' }], queryFn: getWithMeta(`/job-work/annexure${qs({ page: 1, pageSize: 25, sortDir: 'desc' })}`),
    mirrors: { file: 'pages/job-work/AnnexureRegister.tsx', contains: ["queryKey: ['jw-annexure', params],", 'api.getWithMeta<AnnexRow[], PageMeta>(`/job-work/annexure${qs(params)}`)', 'const params = { ...filters, page, pageSize, sortBy, sortDir };'] },
  }),
  docs('indent', 'indent.view', 'Indent soft copies'),
  docs('po', 'po.view', 'PO soft copies'),
  docs('grn', 'grn.view', 'GRN soft copies'),
  docs('requisition', 'requisition.view', 'Requisition slip soft copies'),
  list({
    id: 'suppliers', label: 'Supplier master', allowed: anyOf('supplier.view'),
    queryKey: ['suppliers', FIRST_PAGE], queryFn: getWithMeta(`/suppliers${FIRST_PAGE}`),
    mirrors: { file: 'pages/masters/Suppliers.tsx', contains: ['page: filters.page, pageSize: filters.pageSize, search: filters.search,', "queryKey: ['suppliers', query],", '}>(`/suppliers${query}`)'] },
  }),
  list({
    id: 'items', label: 'Item master', allowed: anyOf('item.view'),
    queryKey: ['items', FIRST_PAGE], queryFn: getWithMeta(`/items${FIRST_PAGE}`),
    mirrors: { file: 'pages/masters/Items.tsx', contains: ['page: filters.page, pageSize: filters.pageSize, search: filters.search,', "queryKey: ['items', query],", '}>(`/items${query}`)'] },
  }),
  list({
    id: 'lookup-categories', label: 'Supporting masters', klass: 'master', allowed: anyOf('lookup.view'),
    queryKey: ['lookups', 'categories'], queryFn: get('/lookups/categories'),
    mirrors: { file: 'pages/masters/Lookups.tsx', contains: ["queryKey: ['lookups', 'categories'],", "api.get<CategoryInfo[]>('/lookups/categories')"] },
  }),
  list({
    // Supporting Masters opens on Indent Type (PO Type is retired, owner 2026-12-01 evening).
    id: 'lookup-first', label: 'Supporting masters: Indent types', klass: 'master', allowed: anyOf('lookup.view'),
    queryKey: ['lookups', 'INDENT_TYPE', FIRST_PAGE], queryFn: getWithMeta(`/lookups/INDENT_TYPE${FIRST_PAGE}`),
    mirrors: {
      file: 'pages/masters/Lookups.tsx',
      contains: [
        "const DEFAULT_CATEGORY = 'INDENT_TYPE';", 'const requested = (filters.category as string) ?? DEFAULT_CATEGORY;',
        "queryKey: ['lookups', category, query],", 'api.getWithMeta<LookupRow[], PageMeta>(`/lookups/${category}${query}`)',
      ],
    },
  }),
];

/** Every entry, in the order they are fetched: masters, each module's first screen, dashboards, the other views. */
export const PREFETCH_REGISTRY: readonly PrefetchEntry[] = [...MASTERS, ...PRIMARY, ...DASHBOARDS, ...SECONDARY];

/** The entries this user may open, in fetch order. */
export function prefetchPlan(can: Can): PrefetchEntry[] {
  return PREFETCH_REGISTRY.filter((e) => e.allowed(can));
}

/* ── Route code ──────────────────────────────────────────────────────────────────────── */

/** The lazily loaded code of each screen (App.tsx), fetched after the data, for the screens the user may open. */
export const CHUNK_REGISTRY: readonly ChunkEntry[] = [
  { id: 'dashboard', allowed: anyOf('dashboard.view'), load: () => import('../pages/Dashboard') },
  { id: 'indents', allowed: anyOf('indent.view'), load: () => import('../pages/indent/IndentList') },
  { id: 'po', allowed: anyOf('po.view'), load: () => import('../pages/po/PoList') },
  { id: 'po-awaiting', allowed: anyOf('po.create'), load: () => import('../pages/po/PoAwaitingIndent') },
  { id: 'grn', allowed: anyOf('grn.view'), load: () => import('../pages/grn/GrnList') },
  { id: 'grn-pending', allowed: anyOf('grn.create'), load: () => import('../pages/grn/GrnPending') },
  { id: 'grn-labels', allowed: anyOf('grn.view'), load: () => import('../pages/grn/GrnLabels') },
  { id: 'qc', allowed: anyOf('qc.view'), load: () => import('../pages/qc/QcPage') },
  { id: 'requisitions', allowed: anyOf('requisition.view'), load: () => import('../pages/requisition/RequisitionList') },
  { id: 'inventory', allowed: screen('/inventory'), load: () => import('../pages/inventory/InventoryStockPage') },
  { id: 'direct-issue', allowed: anyOf('direct_issue.view'), load: () => import('../pages/inventory/DirectIssuePage') },
  { id: 'job-work', allowed: anyOf('job_work.view'), load: () => import('../pages/job-work/JobWorkPage') },
  { id: 'documents', allowed: anyOf('indent.view', 'po.view', 'grn.view', 'requisition.view'), load: () => import('../pages/documents/DocumentsPage') },
  { id: 'reports', allowed: screen('/reports'), load: () => import('../pages/ReportsPage') },
  { id: 'suppliers', allowed: anyOf('supplier.view'), load: () => import('../pages/masters/Suppliers') },
  { id: 'items', allowed: anyOf('item.view'), load: () => import('../pages/masters/Items') },
  { id: 'lookups', allowed: anyOf('lookup.view'), load: () => import('../pages/masters/Lookups') },
];

export function chunkPlan(can: Can): ChunkEntry[] {
  return CHUNK_REGISTRY.filter((c) => c.allowed(can));
}
