/**
 * GRN Due & Pending Receipt (owner requirement 3, p3-items 30-Nov).
 *
 * Every purchase-order line of an issued order with its GRN due date, days remaining or overdue,
 * and its pending receivable quantity — line by line, or supplier-, PO- or item-wise. The due
 * date and status come from the server (GET /grn/due, backend domain/grn-due.ts): the PO line's
 * expected date, else the PO's expected delivery date, else PO date + the item's lead time; a line
 * none of them dates is shown as "No due date" and is never given one. Filters live in the URL and
 * combine; the Excel export takes exactly the same filters.
 */
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { Download, Truck, CalendarClock } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useFilters } from '../../lib/useFilters';
import { useDownload } from '../../lib/useDownload';
import { useLookupOptions } from '../../lib/masters';
import { PageHeader } from '../../layout/AppShell';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { RequesterSelect } from '../../components/MasterSelect';
import { Badge, Button, Card, ConfirmDialog, Field, Input, Segmented, Select } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { StatTile } from '../../components/KpiCard';
import { HelpStrip, useDebounced } from '../../components/simple';
import { qty, money, formatDate, text, count } from '../../lib/format';
import { formatUomTotals, formatUomTooltip, type UomTotalRow } from '../../lib/uomFormat';
import {
  CHIPS, DUE_SOURCE_LABEL, DUE_STATUS_LABEL, DUE_STATUS_TONE, RECEIPT_STATUS_LABEL, VIEW_LABEL,
  chipCount, chipLabel, chipOf, dueQueryParams, dueWords,
  type DueSource, type DueStatus, type DueView, type StatusCount,
} from '../../lib/grnDue';
import { FyBadge } from '../../components/FyBadge';

interface DueLine {
  po_line_id: number; po_id: number; po_no: string; financial_year?: string | null; po_date: string; po_status: string; line_no: number;
  supplier_id: number; supplier_name: string; supplier_code: string | null;
  item_id: number; item_code: string; item_name: string; item_description: string; uom_code: string | null;
  po_qty: string; received_qty: string; accepted_qty: string | null; rejected_qty: string | null;
  pending_grn_qty: string; pending_amount: string; closed_balance_qty: string; closed_reason: string | null;
  grn_count: number; last_grn_no: string | null; last_grn_date: string | null;
  due_date: string | null; due_date_source: DueSource; due_status: DueStatus;
  days_remaining: number | null; overdue_days: number | null; revised_expected_date: string | null;
  lead_time_days: number | null; is_open: boolean; line_status: string;
  department_name: string | null; indent_no: string | null; requested_by: string | null; grn_type_name: string | null;
}

interface DueGroup {
  supplier_id?: number; supplier_name?: string; supplier_code?: string | null;
  po_id?: number; po_no?: string; financial_year?: string | null; po_date?: string; po_status?: string; receipt_status?: string;
  item_id?: number; item_code?: string; item_name?: string; item_description?: string; uom_code?: string | null;
  item_count?: number; supplier_count?: number;
  line_count: number; open_lines: number; overdue_lines: number; due_today_lines: number; upcoming_lines: number;
  no_due_date_lines: number; completed_lines: number; ordered_qty: string; received_qty: string;
  pending_qty: string; pending_amount: string; next_due_date: string | null; max_overdue_days: number | null;
  po_count: number; grn_count: number; last_grn_date: string | null;
}

interface DueMeta extends PageMeta {
  today: string;
  view: DueView;
  statusCounts: Record<DueStatus, StatusCount>;
  sourceCounts: Record<DueSource, number>;
  totals: { lines: number; orderedQty: string; receivedQty: string; pendingQty: string; pendingAmount: string; poCount: number; supplierCount: number; itemCount: number; byUom?: UomTotalRow[] };
}

const VIEWS: DueView[] = ['line', 'supplier', 'po', 'item'];

/** A text filter that writes to the URL once typing settles. */
function TextFilter({ value, onCommit, placeholder, label }: { value: string; onCommit: (v: string) => void; placeholder: string; label: string }) {
  const [draft, setDraft] = useState(value);
  const settled = useDebounced(draft.trim(), 400);
  useEffect(() => { setDraft(value); }, [value]);
  useEffect(() => { if (settled !== value) onCommit(settled); }, [settled]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Field label={label}>
      <Input value={draft} placeholder={placeholder} onChange={(e) => setDraft(e.target.value)} />
    </Field>
  );
}

function DueBadge({ status }: { status: DueStatus }) {
  return <Badge tone={DUE_STATUS_TONE[status]}>{DUE_STATUS_LABEL[status]}</Badge>;
}

export default function GrnDue() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const download = useDownload();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { filters, setFilters, clearFilters, activeCount } = useFilters({ pageSize: 50 });
  // Close the rest of a PO line for receipt / reopen it (po.approve + reason, audited on the
  // server; docs/CLOSE_LOGIC_GRN.md). Here too, so a line with no GRN yet can be closed.
  const [receiptAction, setReceiptAction] = useState<{ kind: 'close' | 'reopen'; line: DueLine } | null>(null);
  const [receiptReason, setReceiptReason] = useState('');
  const receiptMutation = useMutation({
    mutationFn: (a: { kind: 'close' | 'reopen'; poLineId: number; reason: string }) =>
      api.post<{ message: string }>(`/grn/po-lines/${a.poLineId}/${a.kind === 'close' ? 'close-receipt' : 'reopen-receipt'}`, { reason: a.reason }),
    onSuccess: (res, a) => {
      toast.success(a.kind === 'close' ? 'Closed for receipt' : 'Open for receipt again', res.message);
      setReceiptAction(null); setReceiptReason('');
      void queryClient.invalidateQueries({ queryKey: ['grn-due'] });
    },
    onError: (err) => toast.fromError(err),
  });
  const view: DueView = VIEWS.includes(filters.view as DueView) ? (filters.view as DueView) : 'line';
  const chip = chipOf(filters.status);
  const grnTypes = useLookupOptions('GRN_TYPE');
  const str = (k: string) => (typeof filters[k] === 'string' ? (filters[k] as string) : '');
  const duePanelKeys = ['poNo', 'itemCode', 'itemName', 'requestedBy', 'grnTypeId', 'dueFrom', 'dueTo', 'grnDateFrom', 'grnDateTo'] as const;
  const duePanelCount = duePanelKeys.filter((k) => Boolean(str(k))).length;
  const [advOpen, setAdvOpen] = useState(() => duePanelCount > 0);
  const dueChips: { key: string; label: string; onRemove: () => void }[] = [];
  if (str('poNo')) dueChips.push({ key: 'poNo', label: `PO: ${str('poNo')}`, onRemove: () => setFilters({ poNo: undefined }) });
  if (str('itemCode')) dueChips.push({ key: 'itemCode', label: `Item code: ${str('itemCode')}`, onRemove: () => setFilters({ itemCode: undefined }) });
  if (str('itemName')) dueChips.push({ key: 'itemName', label: `Item name: ${str('itemName')}`, onRemove: () => setFilters({ itemName: undefined }) });
  if (str('requestedBy')) dueChips.push({ key: 'requestedBy', label: `Requested by #${str('requestedBy')}`, onRemove: () => setFilters({ requestedBy: undefined }) });
  if (str('grnTypeId')) dueChips.push({ key: 'grnTypeId', label: `GRN type: ${grnTypes.options.find((o) => String(o.value) === str('grnTypeId'))?.label ?? str('grnTypeId')}`, onRemove: () => setFilters({ grnTypeId: undefined }) });
  if (str('dueFrom') || str('dueTo')) dueChips.push({ key: 'dueRange', label: `Due: ${str('dueFrom') || '…'} → ${str('dueTo') || '…'}`, onRemove: () => setFilters({ dueFrom: undefined, dueTo: undefined }) });
  if (str('grnDateFrom') || str('grnDateTo')) dueChips.push({ key: 'grnRange', label: `GRN: ${str('grnDateFrom') || '…'} → ${str('grnDateTo') || '…'}`, onRemove: () => setFilters({ grnDateFrom: undefined, grnDateTo: undefined }) });

  const params = dueQueryParams(filters as Record<string, unknown>, view, chip);
  const query = qs({ ...params, page: filters.page, pageSize: filters.pageSize });
  const list = useQuery({
    queryKey: ['grn-due', query],
    queryFn: () => api.getWithMeta<Array<DueLine & DueGroup>, DueMeta>(`/grn/due${query}`),
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
  const meta = list.data?.meta;
  const rows = list.data?.data ?? [];
  const canExport = can('grn.export') || can('po.export');

  const lineColumns: Column<DueLine>[] = useMemo(() => [
    {
      key: 'po', header: 'PO', sortKey: 'po_no',
      render: (r) => (
        <div>
          <div className="cell-code">{r.po_no} <FyBadge fy={r.financial_year} /></div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{formatDate(r.po_date)} · line {r.line_no}</div>
        </div>
      ),
      footer: () => <strong>{count(meta?.totals.lines ?? 0)} line(s)</strong>,
    },
    { key: 'supplier', header: 'Supplier', sortKey: 'supplier', render: (r) => r.supplier_name },
    {
      key: 'item', header: 'Item', sortKey: 'item',
      render: (r) => (
        <div>
          <div className="cell-code">{r.item_code}</div>
          <div style={{ fontWeight: 600 }}>{r.item_name || r.item_description}</div>
          {r.item_name && r.item_name !== r.item_description && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.item_description}</div>
          )}
        </div>
      ),
    },
    { key: 'ordered', header: 'Ordered', align: 'right', render: (r) => `${qty(r.po_qty)} ${text(r.uom_code)}`, footer: () => qty(meta?.totals.orderedQty ?? 0) },
    { key: 'received', header: 'Received (posted GRNs)', align: 'right', render: (r) => qty(r.received_qty), footer: () => qty(meta?.totals.receivedQty ?? 0) },
    {
      key: 'pending', header: 'Pending to receive', align: 'right', sortKey: 'pending_qty',
      render: (r) => (
        <div>
          <strong style={{ color: r.is_open ? 'var(--warning-700)' : undefined }}>{qty(r.pending_grn_qty)} {text(r.uom_code)}</strong>
          {!r.is_open && Number(r.closed_balance_qty) > 0 && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }} title={r.closed_reason ?? undefined}>
              {qty(r.closed_balance_qty)} not coming ({RECEIPT_STATUS_LABEL[r.line_status] ?? r.line_status})
            </div>
          )}
        </div>
      ),
      footer: () => <strong>{qty(meta?.totals.pendingQty ?? 0)}</strong>,
    },
    { key: 'value', header: 'Pending value', align: 'right', optional: true, render: (r) => money(r.pending_amount), footer: () => money(meta?.totals.pendingAmount ?? 0) },
    {
      key: 'grns', header: 'GRNs',
      render: (r) => (r.grn_count > 0 ? (
        <div>
          <div>{count(r.grn_count)} · {r.last_grn_no}</div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>last {formatDate(r.last_grn_date)}</div>
        </div>
      ) : <span style={{ color: 'var(--text-muted)' }}>None yet</span>),
    },
    {
      key: 'due', header: 'GRN due date', sortKey: 'due',
      render: (r) => (r.due_date ? (
        <div>
          <div>{formatDate(r.due_date)}</div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{DUE_SOURCE_LABEL[r.due_date_source]}</div>
          {r.revised_expected_date && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Additional date {formatDate(r.revised_expected_date)}</div>
          )}
        </div>
      ) : <Badge tone="neutral" title="No PO line date, no PO expected date and no item lead time">No due date</Badge>),
    },
    {
      key: 'when', header: 'Days', sortKey: 'overdue_days',
      render: (r) => (r.is_open ? <span style={{ fontWeight: r.due_status === 'OVERDUE' ? 700 : 400 }}>{dueWords(r)}</span> : '—'),
    },
    { key: 'status', header: 'Due status', render: (r) => <DueBadge status={r.due_status} /> },
    { key: 'receipt', header: 'Receipt', optional: true, render: (r) => RECEIPT_STATUS_LABEL[r.line_status] ?? r.line_status },
    { key: 'accepted', header: 'Accepted / Rejected', optional: true, align: 'right', render: (r) => (r.accepted_qty === null && r.rejected_qty === null ? '—' : `${qty(r.accepted_qty ?? 0)} / ${qty(r.rejected_qty ?? 0)}`) },
    { key: 'requested', header: 'Requested by', optional: true, render: (r) => text(r.requested_by) },
    { key: 'indent', header: 'Indent', optional: true, render: (r) => text(r.indent_no) },
    { key: 'department', header: 'Department', optional: true, render: (r) => text(r.department_name) },
    { key: 'grnType', header: 'GRN type', optional: true, render: (r) => text(r.grn_type_name) },
    {
      key: 'actions', header: '', locked: true,
      render: (r) => (
        <div className="row" style={{ gap: 2, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
          {r.is_open && can('grn.create') && (
            <Button variant="ghost" size="sm" icon={<Truck size={13} />} onClick={(e) => { e.stopPropagation(); navigate(`/grn/new?poId=${r.po_id}`); }}>
              Receive
            </Button>
          )}
          {r.is_open && can('po.approve') && (
            <Button variant="ghost" size="sm" title="Close the rest of this PO line for receipt"
                    onClick={(e) => { e.stopPropagation(); setReceiptReason(''); setReceiptAction({ kind: 'close', line: r }); }}>
              Close rest
            </Button>
          )}
          {!r.is_open && r.line_status === 'CLOSED' && can('po.approve') && (
            <Button variant="ghost" size="sm" title="Open this PO line for receipt again"
                    onClick={(e) => { e.stopPropagation(); setReceiptReason(''); setReceiptAction({ kind: 'reopen', line: r }); }}>
              Reopen
            </Button>
          )}
        </div>
      ),
    },
  ], [meta, can, navigate]);

  const groupColumns: Column<DueGroup>[] = useMemo(() => {
    const name: Column<DueGroup> = view === 'supplier'
      ? { key: 'name', header: 'Supplier', render: (g) => <div><div style={{ fontWeight: 600 }}>{g.supplier_name}</div><div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{count(g.po_count)} PO(s) · {count(g.item_count ?? 0)} item(s)</div></div>, footer: () => <strong>{count(meta?.total ?? 0)} supplier(s)</strong> }
      : view === 'po'
        ? { key: 'name', header: 'PO', render: (g) => <div><div className="cell-code">{g.po_no} <FyBadge fy={g.financial_year} /></div><div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{formatDate(g.po_date)} · {g.supplier_name}</div></div>, footer: () => <strong>{count(meta?.total ?? 0)} PO(s)</strong> }
        : { key: 'name', header: 'Item', render: (g) => <div><div className="cell-code">{g.item_code}</div><div style={{ fontWeight: 600 }}>{g.item_name || g.item_description}</div><div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{count(g.supplier_count ?? 0)} supplier(s) · {count(g.po_count)} PO(s)</div></div>, footer: () => <strong>{count(meta?.total ?? 0)} item(s)</strong> };
    const cols: Column<DueGroup>[] = [
      name,
      ...(view === 'po' ? [{ key: 'receipt', header: 'Receipt', render: (g: DueGroup) => RECEIPT_STATUS_LABEL[g.receipt_status ?? ''] ?? g.receipt_status } as Column<DueGroup>] : []),
      { key: 'lines', header: 'Lines', align: 'right', render: (g) => `${count(g.open_lines)} pending / ${count(g.line_count)}`, footer: () => count(meta?.totals.lines ?? 0) },
      { key: 'overdue', header: 'Overdue', align: 'right', render: (g) => (g.overdue_lines ? <Badge tone="danger">{count(g.overdue_lines)}</Badge> : '0') },
      { key: 'today', header: 'Due today', align: 'right', render: (g) => (g.due_today_lines ? <Badge tone="warning">{count(g.due_today_lines)}</Badge> : '0') },
      { key: 'upcoming', header: 'Upcoming', align: 'right', render: (g) => count(g.upcoming_lines) },
      { key: 'nodate', header: 'No due date', align: 'right', render: (g) => count(g.no_due_date_lines) },
      { key: 'completed', header: 'Completed', align: 'right', render: (g) => count(g.completed_lines) },
      { key: 'ordered', header: 'Ordered', align: 'right', optional: true, render: (g) => qty(g.ordered_qty), footer: () => qty(meta?.totals.orderedQty ?? 0) },
      { key: 'received', header: 'Received', align: 'right', optional: true, render: (g) => qty(g.received_qty), footer: () => qty(meta?.totals.receivedQty ?? 0) },
      { key: 'pending', header: 'Pending to receive', align: 'right', render: (g) => <strong>{qty(g.pending_qty)}{view === 'item' && g.uom_code ? ` ${g.uom_code}` : ''}</strong>, footer: () => <strong>{qty(meta?.totals.pendingQty ?? 0)}</strong> },
      { key: 'value', header: 'Pending value', align: 'right', optional: true, render: (g) => money(g.pending_amount), footer: () => money(meta?.totals.pendingAmount ?? 0) },
      { key: 'next', header: 'Next due', render: (g) => (g.next_due_date ? formatDate(g.next_due_date) : (g.open_lines ? 'No due date' : '—')) },
      { key: 'late', header: 'Most overdue', align: 'right', render: (g) => (g.max_overdue_days ? `${g.max_overdue_days} day(s)` : '—') },
      { key: 'grns', header: 'GRNs', align: 'right', render: (g) => count(g.grn_count) },
      { key: 'lastGrn', header: 'Last GRN', optional: true, render: (g) => formatDate(g.last_grn_date) },
    ];
    return cols;
  }, [view, meta]);

  const drill = (g: DueGroup) => {
    if (view === 'supplier' && g.supplier_id) setFilters({ view: 'line', supplierId: [String(g.supplier_id)] });
    else if (view === 'po' && g.po_id) setFilters({ view: 'line', poId: String(g.po_id) });
    else if (view === 'item' && g.item_id) setFilters({ view: 'line', itemId: [String(g.item_id)] });
  };

  const sc = meta?.sourceCounts;
  const openLines = chipCount('OPEN', meta?.statusCounts) ?? 0;
  const exportPath = `/grn/due/export${qs(params)}`;

  return (
    <>
      <PageHeader
        title="GRN Due & Pending Receipt"
        subtitle={meta ? `As of ${formatDate(meta.today)} · pending quantity per PO line, by due date` : 'Pending quantity per PO line, by due date'}
        breadcrumbs={[{ label: 'GRN', to: '/grn' }, { label: 'Due & pending' }]}
        actions={canExport ? (
          <Button variant="secondary" size="sm" icon={<Download size={14} />} onClick={() => void download(exportPath, `GRN Due ${view}.xlsx`, 'Could not export the report')}>
            Export Excel
          </Button>
        ) : undefined}
      />

      <HelpStrip>
        <CalendarClock size={14} style={{ verticalAlign: -2 }} /> The GRN due date is the PO line&apos;s expected date, else the PO&apos;s
        expected delivery date, else the PO date plus the item&apos;s lead time (Item Master). A line none of these dates shows
        <strong> No due date</strong> — no date is assumed.
        {sc && openLines > 0 && (
          <> Of {count(openLines)} pending line(s): {count(sc.PO_LINE_EXPECTED_DATE)} dated by the PO line, {count(sc.PO_EXPECTED_DATE)} by the
            PO&apos;s expected date, {count(sc.ITEM_LEAD_TIME)} by item lead time, <strong>{count(sc.NONE)} without a due date</strong>.</>
        )}
      </HelpStrip>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 'var(--sp-3)', margin: 'var(--sp-3) 0' }}>
        <StatTile label="Overdue lines" value={meta ? count(meta.statusCounts.OVERDUE.lines) : null} tone={meta && meta.statusCounts.OVERDUE.lines > 0 ? 'danger' : 'default'} loading={list.isLoading} onClick={() => setFilters({ status: ['OVERDUE'] })} />
        <StatTile label="Due today" value={meta ? count(meta.statusCounts.DUE_TODAY.lines) : null} tone={meta && meta.statusCounts.DUE_TODAY.lines > 0 ? 'warning' : 'default'} loading={list.isLoading} onClick={() => setFilters({ status: ['DUE_TODAY'] })} />
        <StatTile label="No due date" value={meta ? count(meta.statusCounts.NO_DUE_DATE.lines) : null} loading={list.isLoading} onClick={() => setFilters({ status: ['NO_DUE_DATE'] })} />
        <StatTile
          label="Pending quantity"
          value={meta ? (meta.totals.byUom?.length && Number(meta.totals.pendingQty) > 0 ? formatUomTotals(meta.totals.byUom, 'pendingQty') : qty(meta.totals.pendingQty)) : null}
          sub={meta ? (formatUomTooltip(meta.totals.byUom, 'pendingQty') ?? 'in the rows below') : 'in the rows below'}
          loading={list.isLoading}
        />
        <StatTile label="Pending value" value={meta ? money(meta.totals.pendingAmount) : null} loading={list.isLoading} />
        <StatTile label="POs · suppliers" value={meta ? `${count(meta.totals.poCount)} · ${count(meta.totals.supplierCount)}` : null} loading={list.isLoading} />
      </div>

      <Card>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-3)', alignItems: 'center', justifyContent: 'space-between', padding: 'var(--sp-3) var(--sp-4) 0' }}>
          <Segmented
            ariaLabel="Due status"
            size="sm"
            value={chip}
            onChange={(v) => setFilters({ status: v === 'OPEN' ? undefined : [v] })}
            options={CHIPS.map((c) => ({ value: c, label: chipLabel(c), count: meta ? count(chipCount(c, meta.statusCounts) ?? 0) : undefined }))}
          />
          <Segmented
            ariaLabel="View"
            size="sm"
            value={view}
            onChange={(v) => setFilters({ view: v === 'line' ? undefined : v })}
            options={VIEWS.map((v) => ({ value: v, label: VIEW_LABEL[v] }))}
          />
        </div>

        <div style={{ padding: 'var(--sp-3) var(--sp-4) 0' }}>
          <FilterBar
            filters={filters}
            setFilters={setFilters}
            clearFilters={clearFilters}
            activeCount={activeCount}
            show={['supplier', 'department', 'item', 'uom']}
            search={{
              value: filters.search as string | undefined,
              onChange: (v) => setFilters({ search: v }),
              placeholder: 'Search PO, supplier, item, indent…',
              width: 240,
            }}
            sort={view === 'line' ? {
              options: [
                { value: 'due', label: 'Due Date' },
                { value: 'overdue_days', label: 'Overdue Days' },
                { value: 'po_no', label: 'PO No' },
                { value: 'supplier', label: 'Supplier' },
                { value: 'item', label: 'Item Code' },
                { value: 'pending_qty', label: 'Pending Qty' },
              ],
              sortBy: (filters.sortBy as string | undefined) ?? 'due',
              sortDir: (filters.sortDir as 'asc' | 'desc' | undefined) ?? 'asc',
              onChange: (sortBy, sortDir) => setFilters({ sortBy, sortDir }),
            } : undefined}
            advanced={{
              open: advOpen,
              onToggle: () => setAdvOpen((o) => !o),
              count: duePanelCount,
            }}
            activeChips={dueChips}
          />
          {advOpen && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-3)' }}>
              <TextFilter label="PO No" placeholder="PO number contains…" value={str('poNo')} onCommit={(v) => setFilters({ poNo: v || undefined })} />
              <TextFilter label="Item Code" placeholder="Item code contains…" value={str('itemCode')} onCommit={(v) => setFilters({ itemCode: v || undefined })} />
              <TextFilter label="Item Name" placeholder="Item name contains…" value={str('itemName')} onCommit={(v) => setFilters({ itemName: v || undefined })} />
              <Field label="Requested By">
                <RequesterSelect
                  value={str('requestedBy') ? Number(str('requestedBy')) : null}
                  onChange={(id) => setFilters({ requestedBy: id ? String(id) : undefined })}
                  placeholder="Any employee"
                />
              </Field>
              <Field label="GRN Type">
                <Select value={str('grnTypeId')} onChange={(e) => setFilters({ grnTypeId: e.target.value || undefined })} placeholder="Any GRN type"
                  options={grnTypes.options.map((o) => ({ value: String(o.value), label: o.label }))} />
              </Field>
              <Field label="Due date from"><Input type="date" value={str('dueFrom')} onChange={(e) => setFilters({ dueFrom: e.target.value || undefined })} /></Field>
              <Field label="Due date to"><Input type="date" value={str('dueTo')} onChange={(e) => setFilters({ dueTo: e.target.value || undefined })} /></Field>
              <Field label="GRN date from"><Input type="date" value={str('grnDateFrom')} onChange={(e) => setFilters({ grnDateFrom: e.target.value || undefined })} /></Field>
              <Field label="GRN date to"><Input type="date" value={str('grnDateTo')} onChange={(e) => setFilters({ grnDateTo: e.target.value || undefined })} /></Field>
            </div>
          )}
        </div>

        <div style={{ paddingTop: 'var(--sp-3)' }}>
          {view === 'line' ? (
            <DataTable<DueLine>
              columns={lineColumns}
              rows={rows as DueLine[]}
              rowKey={(r) => r.po_line_id}
              loading={list.isLoading}
              error={list.error}
              onRetry={() => void list.refetch()}
              search={filters.search ?? ''}
              onSearchChange={(v) => setFilters({ search: v || undefined })}
              searchPlaceholder="PO, supplier, item or indent…"
              sortBy={filters.sortBy ?? 'due'}
              sortDir={filters.sortDir ?? 'asc'}
              onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
              meta={meta}
              onPageChange={(page) => setFilters({ page }, { resetPage: false })}
              onPageSizeChange={(pageSize) => setFilters({ pageSize })}
              onRowClick={(r) => navigate(`/purchase-orders/${r.po_id}`)}
              footerLabel="Total (all matching lines)"
              storageKey="grn-due-lines"
              emptyTitle={chip === 'OPEN' ? 'Nothing is pending' : 'No lines match'}
              emptyMessage="Try another status, or clear the filters."
            />
          ) : (
            <DataTable<DueGroup>
              columns={groupColumns}
              rows={rows as DueGroup[]}
              rowKey={(g) => String(view === 'supplier' ? g.supplier_id : view === 'po' ? g.po_id : g.item_id)}
              loading={list.isLoading}
              error={list.error}
              onRetry={() => void list.refetch()}
              meta={meta}
              onPageChange={(page) => setFilters({ page }, { resetPage: false })}
              onPageSizeChange={(pageSize) => setFilters({ pageSize })}
              onRowClick={drill}
              footerLabel="Total"
              storageKey={`grn-due-${view}`}
              emptyTitle="No lines match"
              emptyMessage="Try another status, or clear the filters."
            />
          )}
        </div>
      </Card>

      <ConfirmDialog
        open={receiptAction !== null}
        onClose={() => { if (!receiptMutation.isPending) { setReceiptAction(null); setReceiptReason(''); } }}
        onConfirm={() => {
          if (receiptAction) receiptMutation.mutate({ kind: receiptAction.kind, poLineId: receiptAction.line.po_line_id, reason: receiptReason.trim() });
        }}
        loading={receiptMutation.isPending}
        title={receiptAction?.kind === 'reopen' ? 'Reopen this PO line for receipt?' : 'Close the rest of this PO line?'}
        confirmLabel={receiptAction?.kind === 'reopen' ? 'Reopen' : 'Close rest'}
        variant={receiptAction?.kind === 'reopen' ? 'primary' : 'danger'}
        requireReason
        reasonLabel={receiptAction?.kind === 'reopen' ? 'Reason for reopening' : 'Reason for closing the rest'}
        reasonValue={receiptReason}
        onReasonChange={setReceiptReason}
        message={receiptAction ? (
          receiptAction.kind === 'reopen'
            ? <>{receiptAction.line.item_code} on PO <strong>{receiptAction.line.po_no}</strong> will be open for receipt again: what was not received becomes pending.</>
            : <>{qty(receiptAction.line.pending_grn_qty)} of {receiptAction.line.item_code} still pending on PO <strong>{receiptAction.line.po_no}</strong> will not be received.
                The PO is completed only once every line is received in full or closed; a partial receipt keeps it open.</>
        ) : null}
      />
    </>
  );
}
