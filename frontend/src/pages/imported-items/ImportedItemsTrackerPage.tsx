import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle, ArrowDownRight, ArrowUpRight, CheckCircle2, Database,
  Download, ExternalLink, Eye, FileSpreadsheet, Globe, Printer, RefreshCw, Save, SlidersHorizontal,
} from 'lucide-react';
import { api, qs } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useDownload } from '../../lib/useDownload';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { SpecCell } from '../../components/SpecModal';
import { StatGrid, StatTile } from '../../components/KpiCard';
import { Button, Card, CardBody, Input, LoadingBlock, Modal, Select, Field } from '../../components/ui';
import { count, formatDate, formatDateTime, qty } from '../../lib/format';

type SubTab = 'planning' | 'master' | 'history' | 'trends' | 'exceptions';

interface ImportedSummaryResponse {
  syncState: {
    last_sync_started_at: string | null;
    last_sync_completed_at: string | null;
    last_sync_status: string;
    last_sync_error: string | null;
    last_sheet_write_at: string | null;
    summary_json?: Record<string, unknown>;
  } | null;
  counts: {
    total_items: number;
    matched_purchase: number;
    matched_inventory: number;
    used_fallback: number;
    with_manual_levels: number;
    inward_cnt: number;
    outward_cnt: number;
    adj_cnt: number;
    total_cnt: number;
    exceptionsByType: Array<{ exception_type: string; cnt: number }>;
  };
  availableMonths: string[];
  availableCategories: string[];
  spreadsheets: {
    masterId: string;
    destinationId: string;
    purchaseSource1Id: string;
    purchaseSource2Id: string;
  };
}

interface ImportedItemRow {
  id: number;
  item_code_norm: string;
  item_code: string;
  item_name: string;
  item_specification: string;
  category: string;
  grn_type: string;
  uom: string;
  country: string;
  lead_time: string;
  source_row_number: number | null;
  inv_category: string | null;
  opening_stock: string | null;
  inv_live_stock: string | null;
  latest_available_stock: string | null;
  stock_completeness_status: string;
  matched_in_purchase: boolean;
  matched_in_inventory: boolean;
  used_inventory_fallback: boolean;
  avg_monthly_consumption: string | null;
  last_3m_consumption: string | null;
  last_6m_consumption: string | null;
  last_12m_consumption: string | null;
  max_monthly_consumption: string | null;
  min_monthly_consumption: string | null;
  last_inward_date: string | null;
  last_outward_date: string | null;
  last_purchase_qty: string | null;
  suggested_min_level: string | null;
  suggested_max_level: string | null;
  suggested_reorder_level: string | null;
  suggestion_note: string;
  manual_min_level: string | null;
  manual_max_level: string | null;
  manual_reorder_level: string | null;
  manual_remarks: string;
  manual_updated_by_name: string | null;
  manual_updated_at: string | null;
}

interface ImportedTxnRow {
  id: number;
  txn_key: string;
  item_code: string;
  item_name: string;
  uom: string;
  txn_date: string | null;
  txn_month: string;
  txn_type: 'INWARD' | 'OUTWARD' | 'ADJUSTMENT';
  inward_qty: string;
  outward_qty: string;
  adjustment_qty: string;
  net_movement: string;
  po_no: string;
  grn_no: string;
  issue_ref: string;
  supplier_name: string;
  department_purpose: string;
  rate: string | null;
  purchase_value: string | null;
  source_sheet: string;
  source_tab: string;
  source_record_ref: string;
  priority_tier: number;
  data_quality_note: string;
}

interface ImportedTrendRow {
  id: number;
  item_code: string;
  item_name: string;
  uom: string;
  month_key: string;
  opening_stock: string | null;
  total_inward: string;
  total_outward: string;
  total_adjustment: string;
  net_movement: string;
  closing_stock: string | null;
  inward_count: number;
  outward_count: number;
  purchase_value: string;
  avg_monthly_consumption: string | null;
  completeness_status: string;
}

interface ImportedExceptionRow {
  id: number;
  exception_type: string;
  severity: string;
  item_code: string;
  item_name: string;
  source_sheet: string;
  source_tab: string;
  source_ref: string;
  details: string;
}

interface ManualEditDraft {
  min: string;
  max: string;
  reorder: string;
  remarks: string;
}

const EDIT_RIGHTS = ['item.edit', 'inventory.adjust', 'grn.create', 'requisition.issue', 'po.create', 'system.admin'];
const SYNC_RIGHTS = ['item.edit', 'inventory.adjust', 'sync.admin', 'system.admin'];

const numFmt = (v: string | number | null | undefined): string => {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  return Number.isFinite(n) ? qty(n) : String(v);
};

export default function ImportedItemsTrackerPage() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const download = useDownload();
  const [exporting, setExporting] = useState(false);

  const canEdit = EDIT_RIGHTS.some((r) => can(r));
  const canSync = SYNC_RIGHTS.some((r) => can(r));

  const [tab, setTab] = useState<SubTab>('planning');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('ALL');
  const [sourceFilter, setSourceFilter] = useState<'ALL' | 'PURCHASE' | 'FALLBACK' | 'UNMATCHED'>('ALL');
  const [selectedItemCode, setSelectedItemCode] = useState('');
  const [monthFilter, setMonthFilter] = useState('ALL');
  const [txnTypeFilter, setTxnTypeFilter] = useState<'ALL' | 'INWARD' | 'OUTWARD' | 'ADJUSTMENT'>('ALL');
  const [excTypeFilter, setExcTypeFilter] = useState('ALL');
  const [drafts, setDrafts] = useState<Record<string, ManualEditDraft>>({});
  const [detailCode, setDetailCode] = useState<string | null>(null);

  const summaryQ = useQuery({
    queryKey: ['imported-items-summary'],
    queryFn: () => api.get<ImportedSummaryResponse>('/imported-items/summary'),
  });

  const itemsQ = useQuery({
    queryKey: ['imported-items-list', search, category, sourceFilter],
    queryFn: () =>
      api.get<ImportedItemRow[]>(
        `/imported-items/items${qs({ search: search || undefined, category: category !== 'ALL' ? category : undefined, sourceFilter })}`,
      ),
  });

  const txnsQ = useQuery({
    queryKey: ['imported-items-txns', search, selectedItemCode, monthFilter, txnTypeFilter],
    enabled: tab === 'history',
    queryFn: () =>
      api.get<ImportedTxnRow[]>(
        `/imported-items/transactions${qs({
          search: search || undefined,
          itemCode: selectedItemCode || undefined,
          month: monthFilter !== 'ALL' ? monthFilter : undefined,
          txnType: txnTypeFilter,
          limit: 1000,
        })}`,
      ),
  });

  const trendsQ = useQuery({
    queryKey: ['imported-items-trends', search, selectedItemCode, monthFilter],
    enabled: tab === 'trends',
    queryFn: () =>
      api.get<ImportedTrendRow[]>(
        `/imported-items/trends${qs({
          search: search || undefined,
          itemCode: selectedItemCode || undefined,
          month: monthFilter !== 'ALL' ? monthFilter : undefined,
        })}`,
      ),
  });

  const exceptionsQ = useQuery({
    queryKey: ['imported-items-exceptions', search, excTypeFilter],
    enabled: tab === 'exceptions',
    queryFn: () =>
      api.get<ImportedExceptionRow[]>(
        `/imported-items/exceptions${qs({
          search: search || undefined,
          exceptionType: excTypeFilter !== 'ALL' ? excTypeFilter : undefined,
        })}`,
      ),
  });

  const detailQ = useQuery({
    queryKey: ['imported-item-detail', detailCode],
    enabled: Boolean(detailCode),
    queryFn: () =>
      api.get<{
        item: ImportedItemRow;
        transactions: ImportedTxnRow[];
        trends: ImportedTrendRow[];
        exceptions: ImportedExceptionRow[];
      }>(`/imported-items/items/${encodeURIComponent(detailCode!)}`),
  });

  const syncMut = useMutation({
    mutationFn: () => api.post<{ totalUniqueTxns: number; uniqueImportedItems: number; destinationUpdated: boolean }>('/imported-items/sync', {}),
    onSuccess: (res) => {
      toast.success('Sync completed', `Synced ${res.uniqueImportedItems} imported items & ${res.totalUniqueTxns} verified transactions.`);
      void qc.invalidateQueries({ queryKey: ['imported-items-summary'] });
      void qc.invalidateQueries({ queryKey: ['imported-items-list'] });
      void qc.invalidateQueries({ queryKey: ['imported-items-txns'] });
      void qc.invalidateQueries({ queryKey: ['imported-items-trends'] });
      void qc.invalidateQueries({ queryKey: ['imported-items-exceptions'] });
    },
    onError: (e: Error) => toast.fromError(e, 'Imported items sync failed'),
  });

  const savePlanningMut = useMutation({
    mutationFn: (vars: { code: string; payload: { manualMinLevel: string | null; manualMaxLevel: string | null; manualReorderLevel: string | null; remarks: string } }) =>
      api.put<{ item: ImportedItemRow; sheetSynced: boolean }>(`/imported-items/planning/${encodeURIComponent(vars.code)}`, vars.payload),
    onSuccess: (res, vars) => {
      toast.success(
        'Saved stock planning levels',
        res.sheetSynced
          ? `Saved manual levels for ${vars.code} (synced to Google Sheet).`
          : `Saved manual levels for ${vars.code} in ERP.`,
      );
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[vars.code];
        return next;
      });
      void qc.invalidateQueries({ queryKey: ['imported-items-list'] });
      void qc.invalidateQueries({ queryKey: ['imported-items-summary'] });
      if (detailCode === vars.code) void qc.invalidateQueries({ queryKey: ['imported-item-detail', detailCode] });
    },
    onError: (e: Error) => toast.fromError(e, 'Could not save manual levels'),
  });

  const draftFor = (row: ImportedItemRow): ManualEditDraft => {
    const d = drafts[row.item_code];
    if (d) return d;
    return {
      min: row.manual_min_level ?? '',
      max: row.manual_max_level ?? '',
      reorder: row.manual_reorder_level ?? '',
      remarks: row.manual_remarks ?? '',
    };
  };

  const setDraftField = (row: ImportedItemRow, key: keyof ManualEditDraft, val: string) => {
    const base = draftFor(row);
    setDrafts((prev) => ({ ...prev, [row.item_code]: { ...base, [key]: val } }));
  };

  const summary = summaryQ.data;
  const items = itemsQ.data ?? [];
  const totalExceptions = useMemo(
    () => (summary?.counts.exceptionsByType ?? []).reduce((s, r) => s + r.cnt, 0),
    [summary],
  );

  const exportUrl = `/imported-items/export.xlsx${qs({
    itemCode: selectedItemCode || undefined,
    month: monthFilter !== 'ALL' ? monthFilter : undefined,
  })}`;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Imported Items Tracker"
        subtitle="Master-scoped imported items inward/outward history, monthly consumption trends, honest stock completeness & manual planning levels."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {summary?.spreadsheets.destinationId && (
              <a
                href={`https://docs.google.com/spreadsheets/d/${summary.spreadsheets.destinationId}/edit`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <FileSpreadsheet size={14} className="text-emerald-600" />
                Destination Sheet
                <ExternalLink size={12} />
              </a>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={async () => {
                setExporting(true);
                try {
                  await download(exportUrl, 'Imported_Items_Tracker.xlsx');
                } finally {
                  setExporting(false);
                }
              }}
              disabled={exporting}
            >
              <Download size={14} />
              {exporting ? 'Exporting…' : 'Export Excel'}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => window.print()}>
              <Printer size={14} />
              Print
            </Button>
            {canSync && (
              <Button size="sm" onClick={() => syncMut.mutate()} disabled={syncMut.isPending}>
                <RefreshCw size={14} className={syncMut.isPending ? 'animate-spin' : ''} />
                {syncMut.isPending ? 'Syncing Sheets…' : 'Sync Now'}
              </Button>
            )}
          </div>
        }
      />

      {/* Sync status bar */}
      <Card>
        <CardBody className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-700">
              <Database size={14} className="text-indigo-600" />
              Last Sync:
              <span className="font-semibold text-slate-900">
                {summary?.syncState?.last_sync_completed_at ? formatDateTime(summary.syncState.last_sync_completed_at) : 'Pending initial sync'}
              </span>
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-semibold ${
                summary?.syncState?.last_sync_status === 'SUCCESS'
                  ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                  : summary?.syncState?.last_sync_status === 'FAILED'
                    ? 'bg-rose-50 text-rose-700 ring-1 ring-rose-200'
                    : 'bg-amber-50 text-amber-700 ring-1 ring-amber-200'
              }`}
            >
              {summary?.syncState?.last_sync_status === 'SUCCESS' ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
              {summary?.syncState?.last_sync_status ?? 'NEVER'}
            </span>
            {summary?.syncState?.last_sync_error && (
              <span className="text-rose-700">{summary.syncState.last_sync_error}</span>
            )}
          </div>
          <div className="text-slate-500">
            Priority: Purchase FMS (C1/C2) → Inventory Fallback & Outward (Trading / General / RM / ERP)
          </div>
        </CardBody>
      </Card>

      {/* KPI Cards */}
      <StatGrid>
        <StatTile
          label="Imported Items Master"
          value={count(summary?.counts.total_items ?? 0)}
          sub={`${summary?.counts.with_manual_levels ?? 0} with manual levels`}
          icon={<Globe size={16} />}
        />
        <StatTile
          label="Matched in Purchase (C1/C2)"
          value={count(summary?.counts.matched_purchase ?? 0)}
          sub={`${summary?.counts.used_fallback ?? 0} needed inventory fallback`}
          tone="success"
          icon={<ArrowDownRight size={16} />}
        />
        <StatTile
          label="Captured Transactions"
          value={count(summary?.counts.total_cnt ?? 0)}
          sub={`${summary?.counts.inward_cnt ?? 0} In · ${summary?.counts.outward_cnt ?? 0} Out · ${summary?.counts.adj_cnt ?? 0} Adj`}
          tone="info"
          icon={<ArrowUpRight size={16} />}
        />
        <StatTile
          label="Verification & Exceptions"
          value={count(totalExceptions)}
          sub="Incomplete history / unmatched / recon"
          tone={totalExceptions > 0 ? 'warning' : 'success'}
          icon={<AlertTriangle size={16} />}
        />
      </StatGrid>

      {/* Subtab strip + shared filter controls */}
      <Card>
        <CardBody className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ['planning', 'Stock Planning & Consumption'],
                  ['master', 'Imported Items Master'],
                  ['history', 'Complete Transaction History'],
                  ['trends', 'Monthly Item-Wise Trend'],
                  ['exceptions', 'Verification & Exceptions'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    tab === key
                      ? 'bg-slate-900 text-white shadow-sm'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[220px] flex-1">
              <Field label="Search Item Code / Name / Ref">
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="e.g. OL057, BL002PET, ZSFI512..."
                />
              </Field>
            </div>
            {(tab === 'planning' || tab === 'master') && (
              <>
                <div className="w-48">
                  <Field label="Category (Main Group)">
                    <Select value={category} onChange={(e) => setCategory(e.target.value)}>
                      <option value="ALL">All Categories</option>
                      {(summary?.availableCategories ?? []).map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </Select>
                  </Field>
                </div>
                <div className="w-48">
                  <Field label="Source Coverage">
                    <Select value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value as typeof sourceFilter)}>
                      <option value="ALL">All Sources</option>
                      <option value="PURCHASE">Matched in Purchase</option>
                      <option value="FALLBACK">Used Inventory Fallback</option>
                      <option value="UNMATCHED">Unmatched in Both</option>
                    </Select>
                  </Field>
                </div>
              </>
            )}
            {(tab === 'history' || tab === 'trends') && (
              <>
                <div className="w-52">
                  <Field label="Item Code">
                    <Select value={selectedItemCode} onChange={(e) => setSelectedItemCode(e.target.value)}>
                      <option value="">All Imported Items</option>
                      {items.map((it) => (
                        <option key={it.item_code} value={it.item_code}>
                          {it.item_code} — {it.item_name.slice(0, 28)}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                <div className="w-40">
                  <Field label="Month">
                    <Select value={monthFilter} onChange={(e) => setMonthFilter(e.target.value)}>
                      <option value="ALL">All Months</option>
                      {(summary?.availableMonths ?? []).map((m) => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </Select>
                  </Field>
                </div>
              </>
            )}
            {tab === 'history' && (
              <div className="w-40">
                <Field label="Transaction Type">
                  <Select value={txnTypeFilter} onChange={(e) => setTxnTypeFilter(e.target.value as typeof txnTypeFilter)}>
                    <option value="ALL">All Types</option>
                    <option value="INWARD">Inward</option>
                    <option value="OUTWARD">Outward</option>
                    <option value="ADJUSTMENT">Adjustment</option>
                  </Select>
                </Field>
              </div>
            )}
            {tab === 'exceptions' && (
              <div className="w-56">
                <Field label="Exception Type">
                  <Select value={excTypeFilter} onChange={(e) => setExcTypeFilter(e.target.value)}>
                    <option value="ALL">All Exceptions</option>
                    {(summary?.counts.exceptionsByType ?? []).map((e) => (
                      <option key={e.exception_type} value={e.exception_type}>
                        {e.exception_type} ({e.cnt})
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            )}
          </div>
        </CardBody>
      </Card>

      {/* Tab Content */}
      {tab === 'planning' && (
        <Card>
          <CardBody className="overflow-x-auto p-0">
            {itemsQ.isLoading ? (
              <LoadingBlock />
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[11px] uppercase text-slate-600">
                  <tr>
                    <th className="px-3 py-2">Item Code</th>
                    <th className="px-3 py-2">Item Name</th>
                    <th className="px-2 py-2">UOM</th>
                    <th className="px-2 py-2 text-right">Latest Stock</th>
                    <th className="px-2 py-2 text-right">Avg/Mo Out</th>
                    <th className="px-2 py-2 text-right">3M / 6M / 12M Out</th>
                    <th className="px-2 py-2 text-right">Min / Max Mo</th>
                    <th className="px-2 py-2">Last In / Out</th>
                    <th className="px-2 py-2 text-right">Sugg. Min / Reorder / Max</th>
                    <th className="px-2 py-2">Manual Min</th>
                    <th className="px-2 py-2">Manual Reorder</th>
                    <th className="px-2 py-2">Manual Max</th>
                    <th className="px-2 py-2">Remarks</th>
                    <th className="px-2 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((row) => {
                    const d = draftFor(row);
                    const dirty = Boolean(drafts[row.item_code]);
                    const belowManualMin =
                      row.latest_available_stock != null &&
                      row.manual_min_level != null &&
                      Number(row.latest_available_stock) < Number(row.manual_min_level);
                    return (
                      <tr key={row.item_code_norm} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2 font-mono font-semibold text-slate-900">{row.item_code}</td>
                        <td className="max-w-[220px] px-3 py-2">
                          <div className="truncate font-medium text-slate-800" title={row.item_name}>{row.item_name}</div>
                          <div className="text-[10px] text-slate-500">{row.stock_completeness_status}</div>
                        </td>
                        <td className="px-2 py-2 text-slate-600">{row.uom || '—'}</td>
                        <td className={`px-2 py-2 text-right font-semibold ${belowManualMin ? 'text-rose-600' : 'text-slate-900'}`}>
                          {row.latest_available_stock != null ? qty(row.latest_available_stock) : 'Incomplete'}
                        </td>
                        <td className="px-2 py-2 text-right font-medium text-indigo-700">{numFmt(row.avg_monthly_consumption)}</td>
                        <td className="whitespace-nowrap px-2 py-2 text-right text-slate-700">
                          {numFmt(row.last_3m_consumption)} / {numFmt(row.last_6m_consumption)} / {numFmt(row.last_12m_consumption)}
                        </td>
                        <td className="whitespace-nowrap px-2 py-2 text-right text-slate-600">
                          {numFmt(row.min_monthly_consumption)} / {numFmt(row.max_monthly_consumption)}
                        </td>
                        <td className="whitespace-nowrap px-2 py-2 text-[11px] text-slate-600">
                          <div>In: {row.last_inward_date ? formatDate(row.last_inward_date) : '—'}</div>
                          <div>Out: {row.last_outward_date ? formatDate(row.last_outward_date) : '—'}</div>
                        </td>
                        <td className="whitespace-nowrap px-2 py-2 text-right text-[11px] text-slate-600" title={row.suggestion_note}>
                          {numFmt(row.suggested_min_level)} / {numFmt(row.suggested_reorder_level)} / {numFmt(row.suggested_max_level)}
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            disabled={!canEdit}
                            value={d.min}
                            onChange={(e) => setDraftField(row, 'min', e.target.value)}
                            className="w-20 rounded border border-slate-300 px-1.5 py-1 text-right text-xs focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                            placeholder="Min"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            disabled={!canEdit}
                            value={d.reorder}
                            onChange={(e) => setDraftField(row, 'reorder', e.target.value)}
                            className="w-20 rounded border border-slate-300 px-1.5 py-1 text-right text-xs focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                            placeholder="Reorder"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            disabled={!canEdit}
                            value={d.max}
                            onChange={(e) => setDraftField(row, 'max', e.target.value)}
                            className="w-20 rounded border border-slate-300 px-1.5 py-1 text-right text-xs focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                            placeholder="Max"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            disabled={!canEdit}
                            value={d.remarks}
                            onChange={(e) => setDraftField(row, 'remarks', e.target.value)}
                            className="w-28 rounded border border-slate-300 px-1.5 py-1 text-xs focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                            placeholder="Remarks"
                          />
                        </td>
                        <td className="whitespace-nowrap px-2 py-2 text-right">
                          <div className="inline-flex items-center gap-1">
                            {canEdit && dirty && (
                              <Button
                                size="sm"
                                onClick={() =>
                                  savePlanningMut.mutate({
                                    code: row.item_code,
                                    payload: {
                                      manualMinLevel: d.min || null,
                                      manualMaxLevel: d.max || null,
                                      manualReorderLevel: d.reorder || null,
                                      remarks: d.remarks,
                                    },
                                  })
                                }
                                disabled={savePlanningMut.isPending}
                              >
                                <Save size={12} />
                                Save
                              </Button>
                            )}
                            <Button size="sm" variant="secondary" onClick={() => setDetailCode(row.item_code)}>
                              <Eye size={12} />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {items.length === 0 && (
                    <tr>
                      <td colSpan={14} className="py-8 text-center text-slate-500">
                        No imported items found matching the active filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
      )}

      {tab === 'master' && (
        <Card>
          <CardBody className="overflow-x-auto p-0">
            {itemsQ.isLoading ? (
              <LoadingBlock />
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[11px] uppercase text-slate-600">
                  <tr>
                    <th className="px-3 py-2">#</th>
                    <th className="px-3 py-2">Item Code</th>
                    <th className="px-3 py-2">Item Name</th>
                    <th className="px-3 py-2">Specification</th>
                    <th className="px-2 py-2">Category</th>
                    <th className="px-2 py-2">GRN Type</th>
                    <th className="px-2 py-2">UOM</th>
                    <th className="px-2 py-2">Country / Lead</th>
                    <th className="px-2 py-2">Sources & Status</th>
                    <th className="px-2 py-2 text-right">Inspect</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((row, idx) => (
                    <tr key={row.item_code_norm} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2 text-slate-400">{idx + 1}</td>
                      <td className="px-3 py-2 font-mono font-semibold">{row.item_code}</td>
                      <td className="px-3 py-2 font-medium text-slate-800">{row.item_name}</td>
                      <td className="px-3 py-2">
                        <SpecCell spec={row.item_specification || row.item_name} itemCode={row.item_code} itemName={row.item_name} />
                      </td>
                      <td className="px-2 py-2">{row.category || '—'}</td>
                      <td className="px-2 py-2">{row.grn_type || row.inv_category || '—'}</td>
                      <td className="px-2 py-2">{row.uom || '—'}</td>
                      <td className="px-2 py-2 text-slate-600">{[row.country, row.lead_time].filter(Boolean).join(' · ') || '—'}</td>
                      <td className="px-2 py-2">
                        <div className="flex flex-wrap gap-1">
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${row.matched_in_purchase ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                            {row.matched_in_purchase ? 'Purchase Matched' : 'No Purchase Match'}
                          </span>
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${row.matched_in_inventory ? 'bg-indigo-50 text-indigo-700' : 'bg-amber-50 text-amber-700'}`}>
                            {row.matched_in_inventory ? 'Inv Matched' : 'No Inv Match'}
                          </span>
                          {row.used_inventory_fallback && (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                              Inv Fallback
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-2 text-right">
                        <Button size="sm" variant="secondary" onClick={() => setDetailCode(row.item_code)}>
                          <Eye size={12} />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
      )}

      {tab === 'history' && (
        <Card>
          <CardBody className="overflow-x-auto p-0">
            {txnsQ.isLoading ? (
              <LoadingBlock />
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[11px] uppercase text-slate-600">
                  <tr>
                    <th className="px-3 py-2">#</th>
                    <th className="px-2 py-2">Date</th>
                    <th className="px-2 py-2">Item Code</th>
                    <th className="px-2 py-2">Item Name</th>
                    <th className="px-2 py-2">Type</th>
                    <th className="px-2 py-2 text-right">Inward</th>
                    <th className="px-2 py-2 text-right">Outward</th>
                    <th className="px-2 py-2 text-right">Adj</th>
                    <th className="px-2 py-2 text-right">Net</th>
                    <th className="px-2 py-2">PO / GRN / Issue Ref</th>
                    <th className="px-2 py-2">Supplier / Dept & Purpose</th>
                    <th className="px-2 py-2">Source Sheet · Tab · Ref</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(txnsQ.data ?? []).map((t, i) => (
                    <tr key={t.id} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2 text-slate-400">{i + 1}</td>
                      <td className="whitespace-nowrap px-2 py-2">{t.txn_date ? formatDate(t.txn_date) : 'Missing Date'}</td>
                      <td className="px-2 py-2 font-mono font-semibold">{t.item_code}</td>
                      <td className="max-w-[200px] truncate px-2 py-2" title={t.item_name}>{t.item_name}</td>
                      <td className="px-2 py-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            t.txn_type === 'INWARD'
                              ? 'bg-emerald-50 text-emerald-700'
                              : t.txn_type === 'OUTWARD'
                                ? 'bg-amber-50 text-amber-800'
                                : 'bg-indigo-50 text-indigo-700'
                          }`}
                        >
                          {t.txn_type}
                        </span>
                      </td>
                      <td className="px-2 py-2 text-right font-medium text-emerald-700">{Number(t.inward_qty) > 0 ? qty(t.inward_qty) : '—'}</td>
                      <td className="px-2 py-2 text-right font-medium text-amber-700">{Number(t.outward_qty) > 0 ? qty(t.outward_qty) : '—'}</td>
                      <td className="px-2 py-2 text-right text-indigo-700">{Number(t.adjustment_qty) !== 0 ? qty(t.adjustment_qty) : '—'}</td>
                      <td className="px-2 py-2 text-right font-semibold">{qty(t.net_movement)} {t.uom}</td>
                      <td className="px-2 py-2 text-[11px] text-slate-600">
                        {[t.po_no && `PO: ${t.po_no}`, t.grn_no && `GRN: ${t.grn_no}`, t.issue_ref && `Ref: ${t.issue_ref}`].filter(Boolean).join(' · ') || '—'}
                      </td>
                      <td className="max-w-[180px] truncate px-2 py-2 text-slate-600" title={t.supplier_name || t.department_purpose}>
                        {t.supplier_name || t.department_purpose || '—'}
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-[11px] text-slate-500">
                        {t.source_sheet} · {t.source_tab} · {t.source_record_ref}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
      )}

      {tab === 'trends' && (
        <Card>
          <CardBody className="overflow-x-auto p-0">
            {trendsQ.isLoading ? (
              <LoadingBlock />
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[11px] uppercase text-slate-600">
                  <tr>
                    <th className="px-3 py-2">Month</th>
                    <th className="px-2 py-2">Item Code</th>
                    <th className="px-2 py-2">Item Name</th>
                    <th className="px-2 py-2">UOM</th>
                    <th className="px-2 py-2 text-right">Opening Stock</th>
                    <th className="px-2 py-2 text-right">Total Inward</th>
                    <th className="px-2 py-2 text-right">Total Outward</th>
                    <th className="px-2 py-2 text-right">Net Movement</th>
                    <th className="px-2 py-2 text-right">Closing Stock</th>
                    <th className="px-2 py-2 text-right">In / Out Txns</th>
                    <th className="px-2 py-2 text-right">Purchase Value</th>
                    <th className="px-2 py-2 text-right">Avg Consumption</th>
                    <th className="px-2 py-2">Data Completeness</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(trendsQ.data ?? []).map((m) => (
                    <tr key={`${m.item_code}:${m.month_key}`} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2 font-mono font-semibold text-slate-800">{m.month_key}</td>
                      <td className="px-2 py-2 font-mono">{m.item_code}</td>
                      <td className="max-w-[200px] truncate px-2 py-2" title={m.item_name}>{m.item_name}</td>
                      <td className="px-2 py-2 text-slate-500">{m.uom || '—'}</td>
                      <td className="px-2 py-2 text-right text-slate-600">{m.opening_stock != null ? qty(m.opening_stock) : 'Incomplete'}</td>
                      <td className="px-2 py-2 text-right font-medium text-emerald-700">{qty(m.total_inward)}</td>
                      <td className="px-2 py-2 text-right font-medium text-amber-700">{qty(m.total_outward)}</td>
                      <td className="px-2 py-2 text-right font-semibold">{qty(m.net_movement)}</td>
                      <td className="px-2 py-2 text-right font-semibold text-slate-900">{m.closing_stock != null ? qty(m.closing_stock) : 'Incomplete'}</td>
                      <td className="px-2 py-2 text-right text-slate-600">{m.inward_count} / {m.outward_count}</td>
                      <td className="px-2 py-2 text-right text-slate-600">{Number(m.purchase_value) > 0 ? Number(m.purchase_value).toLocaleString('en-IN') : '—'}</td>
                      <td className="px-2 py-2 text-right text-indigo-700">{numFmt(m.avg_monthly_consumption)}</td>
                      <td className="px-2 py-2 text-[11px] text-slate-500">{m.completeness_status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
      )}

      {tab === 'exceptions' && (
        <Card>
          <CardBody className="overflow-x-auto p-0">
            {exceptionsQ.isLoading ? (
              <LoadingBlock />
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-[11px] uppercase text-slate-600">
                  <tr>
                    <th className="px-3 py-2">#</th>
                    <th className="px-2 py-2">Type</th>
                    <th className="px-2 py-2">Severity</th>
                    <th className="px-2 py-2">Item Code</th>
                    <th className="px-2 py-2">Item Name</th>
                    <th className="px-2 py-2">Source</th>
                    <th className="px-2 py-2">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(exceptionsQ.data ?? []).map((ex, i) => (
                    <tr key={ex.id} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2 text-slate-400">{i + 1}</td>
                      <td className="px-2 py-2 font-mono text-[11px] font-semibold">{ex.exception_type}</td>
                      <td className="px-2 py-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            ex.severity === 'HIGH'
                              ? 'bg-rose-100 text-rose-800'
                              : ex.severity === 'WARNING'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          {ex.severity}
                        </span>
                      </td>
                      <td className="px-2 py-2 font-mono">{ex.item_code || '—'}</td>
                      <td className="max-w-[180px] truncate px-2 py-2">{ex.item_name || '—'}</td>
                      <td className="whitespace-nowrap px-2 py-2 text-[11px] text-slate-500">
                        {ex.source_sheet} · {ex.source_tab} · {ex.source_ref}
                      </td>
                      <td className="px-2 py-2 text-slate-700">{ex.details}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
      )}

      {/* Single Item Inspector Modal */}
      {detailCode && (
        <Modal open onClose={() => setDetailCode(null)} title={`Imported Item Details — ${detailCode}`} size="xl">
          {detailQ.isLoading || !detailQ.data ? (
            <LoadingBlock />
          ) : (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3 rounded-lg bg-slate-50 p-3 md:grid-cols-4">
                <div>
                  <div className="text-slate-500">Item Name</div>
                  <div className="font-semibold text-slate-900">{detailQ.data.item.item_name}</div>
                </div>
                <div>
                  <div className="text-slate-500">Category / UOM / Lead Time</div>
                  <div className="font-semibold">{detailQ.data.item.category} · {detailQ.data.item.uom} · {detailQ.data.item.lead_time || 'N/A'}</div>
                </div>
                <div>
                  <div className="text-slate-500">Latest Stock</div>
                  <div className="font-semibold text-slate-900">
                    {detailQ.data.item.latest_available_stock != null ? `${qty(detailQ.data.item.latest_available_stock)} ${detailQ.data.item.uom}` : detailQ.data.item.stock_completeness_status}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Avg Monthly Outward</div>
                  <div className="font-semibold text-indigo-700">
                    {numFmt(detailQ.data.item.avg_monthly_consumption)} {detailQ.data.item.uom}
                  </div>
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 p-3">
                <div className="mb-1 flex items-center gap-1.5 font-semibold text-slate-800">
                  <SlidersHorizontal size={13} />
                  Stock Level Suggestion Basis
                </div>
                <div className="text-slate-600">{detailQ.data.item.suggestion_note}</div>
              </div>

              <div>
                <h4 className="mb-1.5 font-semibold text-slate-800">Monthly Movement Trend ({detailQ.data.trends.length} months)</h4>
                <div className="max-h-56 overflow-y-auto rounded border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase text-slate-600">
                      <tr>
                        <th className="px-2 py-1.5">Month</th>
                        <th className="px-2 py-1.5 text-right">Opening</th>
                        <th className="px-2 py-1.5 text-right">Inward</th>
                        <th className="px-2 py-1.5 text-right">Outward</th>
                        <th className="px-2 py-1.5 text-right">Closing</th>
                        <th className="px-2 py-1.5">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detailQ.data.trends.map((m) => (
                        <tr key={m.month_key}>
                          <td className="px-2 py-1.5 font-mono font-semibold">{m.month_key}</td>
                          <td className="px-2 py-1.5 text-right">{m.opening_stock != null ? qty(m.opening_stock) : 'Incomplete'}</td>
                          <td className="px-2 py-1.5 text-right text-emerald-700">{qty(m.total_inward)}</td>
                          <td className="px-2 py-1.5 text-right text-amber-700">{qty(m.total_outward)}</td>
                          <td className="px-2 py-1.5 text-right font-semibold">{m.closing_stock != null ? qty(m.closing_stock) : 'Incomplete'}</td>
                          <td className="px-2 py-1.5 text-slate-500">{m.completeness_status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <h4 className="mb-1.5 font-semibold text-slate-800">Transaction Ledger ({detailQ.data.transactions.length})</h4>
                <div className="max-h-56 overflow-y-auto rounded border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase text-slate-600">
                      <tr>
                        <th className="px-2 py-1.5">Date</th>
                        <th className="px-2 py-1.5">Type</th>
                        <th className="px-2 py-1.5 text-right">Qty</th>
                        <th className="px-2 py-1.5">Reference</th>
                        <th className="px-2 py-1.5">Source</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detailQ.data.transactions.map((t) => (
                        <tr key={t.id}>
                          <td className="px-2 py-1.5">{t.txn_date ? formatDate(t.txn_date) : 'Missing'}</td>
                          <td className="px-2 py-1.5 font-semibold">{t.txn_type}</td>
                          <td className="px-2 py-1.5 text-right font-mono">{qty(t.net_movement)}</td>
                          <td className="px-2 py-1.5">{[t.po_no, t.grn_no, t.issue_ref, t.supplier_name || t.department_purpose].filter(Boolean).join(' · ') || '—'}</td>
                          <td className="px-2 py-1.5 text-slate-500">{t.source_sheet} · {t.source_tab}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
