/**
 * Direct Issue from Store Page (Priority 4).
 *
 * Dedicated store issue screen distinct from requisition-linked issues:
 *  - Authorized recipient employee selection.
 *  - Live item lookup with real-time stock balance validation.
 *  - Prevents issuing more than physical available stock.
 *  - Exactly-once deduction from inventory ledger.
 *  - Printable issue slip generation and audit history.
 */
import { useState, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Plus, Printer, Eye, Search, Trash2, Layers, History,
} from 'lucide-react';
import { api, qs, fetchHtml, downloadFile, type PageMeta } from '../../lib/api';
import { latestOnly } from '../../lib/latestOnly';
import { useSubmitOnce } from '../../lib/submission';
import { useAuth } from '../../lib/auth';
import { PermanentDeleteButton } from '../../components/PermanentDeleteButton';
import { canPermanentlyDelete } from '../../lib/permanentDelete';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile } from '../../components/KpiCard';
import {
  Button, Card, CardBody, Badge, Modal, Field, Textarea, LoadingBlock, QtyInput,
} from '../../components/ui';
import { qty, formatDate, count, toShortUom, isIntegerUom, DATE_PRESETS, datePresetKeyFor, type DatePresetKey } from '../../lib/format';
import { useLookupOptions, useEmployees, employeeLabel, type ItemOption } from '../../lib/masters';
import { ItemSelect, RequesterSelect } from '../../components/MasterSelect';
import { AdvancedFilters, type AdvancedField, type AdvancedValues } from '../../components/AdvancedFilters';

/** p3-invsync: the Direct Issue register's advanced filters. */
const DIRECT_ISSUE_FIELDS: AdvancedField[] = [
  { key: 'issueNo', label: 'Issue no.', placeholder: 'Starts with…' },
  { key: 'itemCode', label: 'Item code', placeholder: 'Starts with…' },
  { key: 'status', label: 'Status', type: 'select', options: [{ value: 'ISSUED', label: 'Issued' }, { value: 'CANCELLED', label: 'Cancelled' }] },
  { key: 'location', label: 'Destination / location', placeholder: 'Location' },
];
import { MlnAllocationModal, type MlnAllocationSelection } from '../../components/MlnAllocationModal';
import { ItemHistoryModal } from '../../components/ItemHistoryModal';
import { newLineUid } from '../../lib/lineUid';
import { checkLineQuantities, compareQty } from '../../lib/quantity';

interface DirectIssueHeader {
  id: number;
  issue_no: string;
  issue_date: string;
  issue_time: string;
  recipient_user_id: number;
  recipient_name: string;
  recipient_employee_code: string;
  department_id: number | null;
  department_name: string;
  cost_centre_id: number | null;
  cost_centre_name: string;
  destination_location?: string | null;
  purpose: string;
  remarks: string;
  total_qty: string;
  item_count: number;
  created_by_name: string;
  created_at: string;
  status?: 'ISSUED' | 'CANCELLED';
  cancel_reason?: string;
  cancelled_at?: string | null;
}

interface DirectIssueDetail extends DirectIssueHeader {
  lines: {
    id: number;
    line_no: number;
    item_id: number;
    item_code: string;
    item_description: string;
    issue_qty: string;
    uom_code: string;
    remarks: string;
  }[];
}

/** What POST /inventory/direct-issues takes: only what the user entered. */
interface DirectIssuePayload {
  recipientUserId: number;
  departmentId: number | null;
  costCentreId: number | null;
  destinationLocation?: string;
  issueDate: string;
  purpose: string;
  remarks: string;
  /** Each line's quantity as typed (the server's quantity rule checks the text, never a float). */
  lines: { itemId: number; issueQty: string; remarks: string; mlnAllocations?: MlnAllocationSelection[] }[];
}

interface LineDraft {
  /** Stable row identity: rows were keyed by position, so removing a row showed the wrong item below it. */
  uid: string;
  itemId: number | null;
  itemCode: string;
  itemDescription: string;
  uomCode: string;
  /** The item's own unit ('' when the Item Master has none): it alone decides whole-number entry (lines F15). */
  itemUnit: string;
  availableStock: number;
  issueQty: string;
  remarks: string;
  mlnAllocations?: MlnAllocationSelection[];
}

// No quantity until an item is chosen (choosing one still proposes 1): an empty row is then a
// placeholder the save skips, never a line of 1 with no item.
const blankIssueLine = (): LineDraft => ({
  uid: newLineUid('D'), itemId: null, itemCode: '', itemDescription: '', uomCode: '', itemUnit: '', availableStock: 0, issueQty: '', remarks: '',
});

export default function DirectIssuePage() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();

  // Filters
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [recipientFilter, setRecipientFilter] = useState('');
  const [deptFilter, setDeptFilter] = useState('');
  const [costCentreFilter, setCostCentreFilter] = useState('');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState('issueDate');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const pageSize = 20;

  // Modals
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [historyItemId, setHistoryItemId] = useState<number | null>(null);
  const [viewDetailId, setViewDetailId] = useState<number | null>(null);

  // New Issue Draft Form
  const [recipientUserId, setRecipientUserId] = useState<number | null>(null);
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const [costCentreId, setCostCentreId] = useState<number | null>(null);
  const [destinationLocation, setDestinationLocation] = useState('');
  const [issueDate, setIssueDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [purpose, setPurpose] = useState('Machine maintenance & internal store issue');
  const [formRemarks, setFormRemarks] = useState('');
  const [lines, setLines] = useState<LineDraft[]>([
    blankIssueLine(),
  ]);
  // The row whose MLN dialog is open, by its uid: by position, removing a row moved the dialog's
  // allocation onto the next row's item (owner P0 2026-12-01, lines F2).
  const [activeMlnLineUid, setActiveMlnLineUid] = useState<string | null>(null);
  const activeMlnLine = lines.find((l) => l.uid === activeMlnLineUid) ?? null;
  const [issueAttempted, setIssueAttempted] = useState(false);

  // p3-invsync: advanced filters (status, item, issue no., destination) and the Excel copy of the filtered lines.
  const [advFilters, setAdvFilters] = useState<AdvancedValues>({});
  const exportXlsx = async () => {
    try {
      await downloadFile(`/inventory/direct-issues/export${qs({ ...queryParams, page: undefined, pageSize: undefined })}`, `direct_issues_${new Date().toISOString().slice(0, 10)}.xlsx`);
      toast.success('Direct issues exported with the active filters.');
    } catch (err) {
      toast.fromError(err, 'Could not export the direct issues');
    }
  };

  // Query: Direct Issues Register
  const queryParams = useMemo(() => ({
    page,
    pageSize,
    search: search.trim() || undefined,
    fromDate: fromDate || undefined,
    toDate: toDate || undefined,
    recipientId: recipientFilter || undefined,
    departmentId: deptFilter || undefined,
    costCentreId: costCentreFilter || undefined,
    sortBy: sortBy !== 'issueDate' ? sortBy : undefined,
    sortDir: sortDir !== 'desc' || sortBy !== 'issueDate' ? sortDir : undefined,
    ...advFilters,
  }), [page, pageSize, search, fromDate, toDate, recipientFilter, deptFilter, costCentreFilter, sortBy, sortDir, advFilters]);

  const { data: res, isLoading, refetch } = useQuery({
    queryKey: ['direct-issues', queryParams],
    queryFn: () => api.getWithMeta<DirectIssueHeader[], PageMeta & { summary?: { totalIssues: number; totalQuantity: number; totalItemsCount: number } }>(`/inventory/direct-issues${qs(queryParams)}`),
    staleTime: 30_000,
  });

  const items = res?.data ?? [];
  const meta = res?.meta;

  // The shared employee list (owner, 2-Dec): every recipient once, inactive ones too (older issues name them).
  const { data: users } = useEmployees({ includeInactive: true });

  // Supporting lookups from standard hook
  const { options: departments } = useLookupOptions('DEPARTMENT');
  const { options: costCentres } = useLookupOptions('COST_CENTRE');

  // Detail Modal Query
  const { data: detailData, isLoading: detailLoading } = useQuery({
    queryKey: ['direct-issue-detail', viewDetailId],
    queryFn: () => api.get<DirectIssueDetail>(`/inventory/direct-issues/${viewDetailId}`),
    enabled: viewDetailId != null,
  });

  // Mutation: Create Direct Issue
  // Posting deducts stock, and the button disabled itself only after the next
  // render, so a quick second click posted a second issue: the same hole as the
  // requisition issue (E2E S4-12). useSubmitOnce sends nothing while a press is out,
  // and the issue's key makes a retry of the same details (after a time-out, or a
  // reload and the same entry again) answer with the first issue instead of a second.
  const createIssue = useSubmitOnce({
    formId: 'direct-issue',
    send: (payload: DirectIssuePayload, key) =>
      api.post<{ id: number; issueNo: string; message: string }>('/inventory/direct-issues', payload, { idempotencyKey: key }),
    onSuccess: (res) => {
      toast.success(res.message);
      setNewModalOpen(false);
      resetDraftForm();
      void refetch();
      void qc.invalidateQueries({ queryKey: ['inventory-stock'] });
      void qc.invalidateQueries({ queryKey: ['direct-issues'] });
    },
    onError: (err) => toast.fromError(err, 'Failed to post direct issue'),
  });

  // The slip is fetched with the session's token and shown in a preview. Opened
  // as a new window it carried no token (the access token lives in memory only)
  // and showed a 401 page (E2E S4-24).
  const [slip, setSlip] = useState<{ id: number; issueNo: string; cancelled: boolean } | null>(null);
  const [slipHtml, setSlipHtml] = useState<string | null>(null);
  const [slipLoading, setSlipLoading] = useState(false);
  const slipFrameRef = useRef<HTMLIFrameElement>(null);
  // Only the latest slip asked for is shown: closed while one slip was loading and
  // opened on another, the preview showed the first slip's late answer under the
  // second's title, ready to print (review of track T1, 2026-10-18).
  const [slipLoads] = useState(latestOnly);

  const openSlip = async (issue: { id: number; issue_no: string; status?: string }) => {
    setSlip({ id: issue.id, issueNo: issue.issue_no, cancelled: issue.status === 'CANCELLED' });
    setSlipHtml(null);
    setSlipLoading(true);
    await slipLoads.run(() => fetchHtml(`/inventory/direct-issues/${issue.id}/print`), {
      done: setSlipHtml,
      failed: (err) => {
        toast.fromError(err, 'Could not load the issue slip');
        setSlip(null);
      },
      settled: () => setSlipLoading(false),
    });
  };

  const closeSlip = () => {
    slipLoads.cancel();
    setSlip(null); setSlipHtml(null); setSlipLoading(false);
  };

  const printSlip = () => {
    const win = slipFrameRef.current?.contentWindow;
    if (!win) return;
    win.focus();
    win.print();
  };

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  // Returns stock: sent once, and a repeat answers "cancelled" rather than "already cancelled".
  const cancelIssue = useSubmitOnce({
    formId: 'direct-issue-cancel',
    send: (p: { id: number; reason: string }, key) =>
      api.post<{ message: string }>(`/inventory/direct-issues/${p.id}/cancel`, { reason: p.reason }, { idempotencyKey: key }),
    onSuccess: (res) => {
      toast.success(res.message);
      setCancelOpen(false);
      void refetch();
      void qc.invalidateQueries({ queryKey: ['direct-issue-detail'] });
      void qc.invalidateQueries({ queryKey: ['inventory-stock'] });
    },
    onError: (err) => toast.fromError(err, 'Could not cancel the issue'),
  });

  const resetDraftForm = () => {
    setRecipientUserId(null);
    setDepartmentId(null);
    setCostCentreId(null);
    setDestinationLocation('');
    setIssueDate(new Date().toISOString().slice(0, 10));
    setPurpose('Machine maintenance & internal store issue');
    setFormRemarks('');
    setLines([blankIssueLine()]);
    setActiveMlnLineUid(null);
    setIssueAttempted(false);
    createIssue.reset();
  };

  /** Every row change goes to the row with that uid, never to a position (lines F2). */
  const patchLine = (uid: string, patch: (l: LineDraft) => LineDraft) =>
    setLines((prev) => prev.map((l) => (l.uid === uid ? patch(l) : l)));

  const handleLineItemSelect = (uid: string, selected: ItemOption | null) => {
    if (!selected) {
      patchLine(uid, (l) => ({ ...blankIssueLine(), uid: l.uid, remarks: l.remarks }));
      return;
    }

    patchLine(uid, (l) => ({
      ...l,
      itemId: selected.id,
      itemCode: selected.item_code,
      itemDescription: selected.item_description,
      uomCode: selected.uom_code || 'NOS',
      itemUnit: selected.uom_code ?? '',
      availableStock: Number(selected.live_stock_qty ?? 0),
      issueQty: '1',
      mlnAllocations: undefined,
    }));

    if (selected.department_id && !departmentId) {
      setDepartmentId(selected.department_id);
    }
    if (selected.cost_centre_id && !costCentreId) {
      setCostCentreId(selected.cost_centre_id);
    }
  };

  const handleLineQtyChange = (uid: string, val: string) => {
    patchLine(uid, (l) => ({ ...l, issueQty: val, mlnAllocations: undefined }));
  };

  const handleAddLine = () => {
    setLines((prev) => [
      ...prev,
      blankIssueLine(),
    ]);
  };

  const handleRemoveLine = (uid: string) => {
    if (lines.length <= 1) return;
    if (activeMlnLineUid === uid) setActiveMlnLineUid(null);
    setLines((prev) => prev.filter((l) => l.uid !== uid));
  };

  // Every row with an item is issued as typed, or the issue is stopped with the row named: a row
  // without a valid quantity was left out of the issue silently (owner P0 2026-12-01, lines F3).
  const qtyCheck = checkLineQuantities(lines.map((l) => ({
    key: l.uid, itemId: l.itemId, itemCode: l.itemCode, qty: l.issueQty, otherInput: l.remarks,
    wholeUnits: isIntegerUom(l.itemUnit), unitLabel: toShortUom(l.itemUnit),
  })));

  const handleSubmitNewIssue = () => {
    setIssueAttempted(true);
    if (!recipientUserId) {
      toast.error('Recipient is required', 'Please select an authorized employee recipient.');
      return;
    }

    const validLines = lines.filter((l) => l.itemId != null);
    if (validLines.length === 0) {
      toast.error('At least one item is required', 'Please choose an item and specify issue quantity.');
      return;
    }
    if (qtyCheck.message) {
      toast.error('Check the issue quantities', qtyCheck.message);
      return;
    }

    // Check insufficient stock
    for (const l of validLines) {
      if (compareQty(l.issueQty, l.availableStock) > 0) {
        toast.error(
          'Insufficient Stock',
          `Cannot issue ${l.issueQty} of ${l.itemCode}. Available physical stock is only ${l.availableStock}.`,
        );
        return;
      }
    }

    // Only what the user entered: the same entry pressed again carries the same key.
    createIssue.submit({
      recipientUserId,
      departmentId,
      costCentreId,
      destinationLocation: destinationLocation.trim(),
      issueDate,
      purpose,
      remarks: formRemarks,
      lines: validLines.map((l) => ({
        itemId: l.itemId!,
        issueQty: l.issueQty.trim(),
        remarks: l.remarks,
        mlnAllocations: l.mlnAllocations,
      })),
    });
  };

  const clearFilters = () => {
    setFromDate('');
    setToDate('');
    setRecipientFilter('');
    setDeptFilter('');
    setCostCentreFilter('');
    setSearch('');
    setAdvFilters({});
    setSortBy('issueDate');
    setSortDir('desc');
    setPage(1);
  };

  const hasActiveFilters = Boolean(
    fromDate || toDate || recipientFilter || deptFilter || costCentreFilter || search || Object.keys(advFilters).length > 0,
  );

  /* ── Register Columns ───────────────────────────────────────────────────── */
  const columns: Column<DirectIssueHeader>[] = [
    {
      key: 'issue_no',
      header: 'Issue Slip No',
      sortKey: 'issueNo',
      width: '150px',
      render: (r) => (
        <button
          className="cell-code font-medium hover:underline text-left text-brand-600"
          onClick={() => setViewDetailId(r.id)}
        >
          {r.issue_no}
        </button>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      sortKey: 'status',
      width: '110px',
      render: (r) => r.status === 'CANCELLED'
        ? <span title={r.cancel_reason || undefined}><Badge tone="danger">Cancelled</Badge></span>
        : <Badge tone="success" plain>Issued</Badge>,
    },
    {
      key: 'issue_date',
      header: 'Date & Time',
      sortKey: 'issueDate',
      width: '130px',
      render: (r) => (
        <div>
          <div className="cell-strong">{formatDate(r.issue_date)}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{r.issue_time}</div>
        </div>
      ),
    },
    {
      key: 'recipient',
      header: 'Recipient Employee',
      sortKey: 'recipientName',
      render: (r) => (
        <div>
          <div className="cell-strong">{r.recipient_name}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>ID: {r.recipient_employee_code || '—'}</div>
        </div>
      ),
    },
    {
      key: 'department',
      header: 'Department / Cost Centre',
      sortKey: 'departmentName',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          <div>{r.department_name || '—'}</div>
          <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-2xs)' }}>{r.cost_centre_name}</div>
        </div>
      ),
    },
    {
      key: 'item_count',
      header: 'Items',
      sortKey: 'itemCount',
      align: 'center',
      width: '80px',
      render: (r) => <Badge tone="neutral">{r.item_count} items</Badge>,
    },
    {
      key: 'total_qty',
      header: 'Total Qty',
      sortKey: 'totalQty',
      align: 'right',
      width: '110px',
      render: (r) => <span className="num cell-strong">{qty(r.total_qty)}</span>,
    },
    {
      key: 'destination_location',
      header: 'Destination',
      width: '130px',
      render: (r) => (
        <span style={{ fontSize: 'var(--text-xs)', color: r.destination_location ? 'inherit' : 'var(--text-muted)' }}>
          {r.destination_location || '—'}
        </span>
      ),
    },
    {
      key: 'purpose',
      header: 'Purpose / Remarks',
      render: (r) => (
        <div className="truncate" style={{ maxWidth: 220, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          {r.purpose || r.remarks || '—'}
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      width: canPermanentlyDelete(can) ? '176px' : '140px',
      render: (r) => (
        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
          <Button
            size="sm"
            variant="ghost"
            icon={<Eye size={13} />}
            onClick={() => setViewDetailId(r.id)}
          >
            View
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={<Printer size={13} />}
            onClick={() => void openSlip(r)}
          >
            Slip
          </Button>
          {/* p7-del: Admin only; the server allows it once the issue is cancelled (stock returned). */}
          <PermanentDeleteButton type="direct-issue" id={r.id} docNo={r.issue_no} invalidate={[['direct-issues'], ['inventory-stock']]} size="sm" />
        </div>
      ),
    },
  ];

  return (
    <div className="page-shell">
      <PageHeader
        title="Direct Issue from Store"
        subtitle="Issue materials directly from store with instant stock deduction and ledger audit."
        actions={
          can('direct_issue.create') ? (
            <Button
              variant="primary"
              icon={<Plus size={15} />}
              onClick={() => setNewModalOpen(true)}
            >
              New Direct Issue
            </Button>
          ) : undefined
        }
      />

      {/* KPI Tiles */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)' }}>
        <StatTile
          label="Total Direct Issues"
          value={String(meta?.summary?.totalIssues ?? 0)}
          tone="default"
        />
        <StatTile
          label="Total Quantity Issued"
          value={qty(meta?.summary?.totalQuantity ?? 0)}
          tone="success"
        />
        <StatTile
          label="Total Items Dispatched"
          value={count(meta?.summary?.totalItemsCount ?? 0)}
          tone="info"
        />
      </div>

      {/* Filter Toolbar */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardBody style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            {/* Search */}
            <div style={{ position: 'relative', minWidth: 200, flex: '1 1 200px' }}>
              <Search size={14} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
              <input
                className="input"
                style={{ paddingLeft: 28, height: 32, fontSize: 'var(--text-xs)' }}
                placeholder="Search Issue No, recipient, purpose…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            {/* Date Presets + Range */}
            <select
              className="select"
              style={{ height: 32, fontSize: 'var(--text-xs)', width: 150 }}
              aria-label="Date preset"
              value={datePresetKeyFor(fromDate, toDate)}
              onChange={(e) => {
                const key = e.target.value as DatePresetKey;
                const preset = DATE_PRESETS.find((p) => p.key === key);
                if (preset && key !== 'CUSTOM') {
                  const r = preset.getRange();
                  setFromDate(r.dateFrom);
                  setToDate(r.dateTo);
                  setPage(1);
                }
              }}
            >
              {DATE_PRESETS.filter((p) => p.key !== 'CUSTOM').map((p) => (
                <option key={p.key} value={p.key}>{p.label}</option>
              ))}
            </select>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>From:</span>
              <input
                type="date"
                className="input"
                style={{ height: 32, fontSize: 'var(--text-xs)', width: 130 }}
                value={fromDate}
                onChange={(e) => { setFromDate(e.target.value); setPage(1); }}
              />
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>To:</span>
              <input
                type="date"
                className="input"
                style={{ height: 32, fontSize: 'var(--text-xs)', width: 130 }}
                value={toDate}
                onChange={(e) => { setToDate(e.target.value); setPage(1); }}
              />
            </div>

            {/* Recipient User Filter */}
            <select
              className="select"
              style={{ height: 32, fontSize: 'var(--text-xs)', width: 160 }}
              value={recipientFilter}
              onChange={(e) => setRecipientFilter(e.target.value)}
            >
              <option value="">All Recipients</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>{employeeLabel(u)}{u.isActive === false ? ' · inactive' : ''}</option>
              ))}
            </select>

            {/* Department Filter */}
            <select
              className="select"
              style={{ height: 32, fontSize: 'var(--text-xs)', width: 150 }}
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
            >
              <option value="">All Departments</option>
              {departments.map((d) => (
                <option key={d.value} value={d.value}>{d.label}</option>
              ))}
            </select>

            {/* Cost Centre Filter */}
            <select
              className="select"
              style={{ height: 32, fontSize: 'var(--text-xs)', width: 150 }}
              value={costCentreFilter}
              onChange={(e) => { setCostCentreFilter(e.target.value); setPage(1); }}
            >
              <option value="">All Cost Centres</option>
              {costCentres.map((cc) => (
                <option key={cc.value} value={cc.value}>{cc.label}</option>
              ))}
            </select>

            <select
              className="select"
              style={{ height: 32, fontSize: 'var(--text-xs)', width: 140 }}
              aria-label="Sort direct issues"
              value={sortBy}
              onChange={(e) => { setSortBy(e.target.value); setPage(1); }}
            >
              <option value="issueDate">Sort: Date</option>
              <option value="issueNo">Sort: Issue No</option>
              <option value="recipientName">Sort: Recipient</option>
              <option value="departmentName">Sort: Department</option>
              <option value="totalQty">Sort: Total Qty</option>
              <option value="itemCount">Sort: Item Count</option>
              <option value="status">Sort: Status</option>
            </select>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => { setSortDir((d) => (d === 'asc' ? 'desc' : 'asc')); setPage(1); }}
            >
              {sortDir === 'asc' ? 'Asc' : 'Desc'}
            </Button>

            {hasActiveFilters && (
              <Button size="sm" variant="ghost" onClick={clearFilters}>
                Clear all
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      {/* History Table */}
      <Card>
        <CardBody style={{ padding: 0 }}>
          <AdvancedFilters
            fields={DIRECT_ISSUE_FIELDS}
            values={advFilters}
            onApply={(v) => { setAdvFilters(v); setPage(1); }}
            summary={(
              <span className="row" style={{ gap: 'var(--sp-2)', alignItems: 'center' }}>
                <span>Filtered: <strong>{count(meta?.total ?? 0)}</strong> issues · <strong>{qty(res?.meta?.summary?.totalQuantity ?? 0)}</strong> qty</span>
                {(can('direct_issue.export') || can('inventory.export')) && (
                  <Button variant="secondary" size="sm" onClick={() => void exportXlsx()}>Export Excel</Button>
                )}
              </span>
            )}
          />
          <DataTable<DirectIssueHeader>
            columns={columns}
            rows={items}
            rowKey={(r) => r.id}
            loading={isLoading}
            sortBy={sortBy}
            sortDir={sortDir}
            onSortChange={(sb, sd) => { setSortBy(sb || 'issueDate'); setSortDir(sd ?? 'desc'); setPage(1); }}
            meta={meta}
            onPageChange={setPage}
          />
        </CardBody>
      </Card>

      {/* ── Modal: New Direct Issue ────────────────────────────────────────── */}
      <Modal
        open={newModalOpen}
        onClose={() => setNewModalOpen(false)}
        busy={createIssue.isPending}
        title="New Direct Issue from Store"
        size="lg"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            {/* Recipient */}
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, display: 'block', marginBottom: 4 }}>
                Recipient Employee <span style={{ color: 'var(--danger-500)' }}>*</span>
              </label>
              {/* p3-invsync: the one shared Employee / Requested By picker (MasterSelect RequesterSelect). */}
              <RequesterSelect
                value={recipientUserId}
                placeholder="Select recipient employee…"
                onChange={(id, sel) => {
                  setRecipientUserId(id);
                  if (sel?.departmentId && !departmentId) setDepartmentId(sel.departmentId);
                }}
              />
            </div>

            {/* Department */}
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, display: 'block', marginBottom: 4 }}>
                Department
              </label>
              <select
                className="select"
                style={{ width: '100%', height: 34 }}
                value={departmentId ?? ''}
                onChange={(e) => setDepartmentId(e.target.value ? Number(e.target.value) : null)}
              >
                <option value="">Select department…</option>
                {departments.map((d) => (
                  <option key={d.value} value={d.value}>{d.label}</option>
                ))}
              </select>
            </div>

            {/* Cost Centre */}
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, display: 'block', marginBottom: 4 }}>
                Cost Centre
              </label>
              <select
                className="select"
                style={{ width: '100%', height: 34 }}
                value={costCentreId ?? ''}
                onChange={(e) => setCostCentreId(e.target.value ? Number(e.target.value) : null)}
              >
                <option value="">Select cost centre…</option>
                {costCentres.map((cc) => (
                  <option key={cc.value} value={cc.value}>{cc.label}</option>
                ))}
              </select>
            </div>

            {/* Issue Date */}
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, display: 'block', marginBottom: 4 }}>
                Issue Date <span style={{ color: 'var(--danger-500)' }}>*</span>
              </label>
              <input
                type="date"
                className="input"
                style={{ width: '100%', height: 34 }}
                value={issueDate}
                onChange={(e) => setIssueDate(e.target.value)}
              />
            </div>
          </div>

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, display: 'block', marginBottom: 4 }}>
              Purpose / Reason
            </label>
            <input
              className="input"
              style={{ width: '100%', height: 34 }}
              placeholder="e.g. Machine maintenance, plant consumption, urgent replacement"
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
            />
          </div>

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, display: 'block', marginBottom: 4 }}>
              Destination Location (Optional)
            </label>
            <input
              className="input"
              style={{ width: '100%', height: 34 }}
              placeholder="e.g. Shop Floor / Bay 3 / Assembly Line (optional)"
              value={destinationLocation}
              onChange={(e) => setDestinationLocation(e.target.value)}
              maxLength={200}
            />
          </div>

          {/* Line items table */}
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>Material to Issue</span>
              <Button size="sm" variant="secondary" icon={<Plus size={12} />} onClick={handleAddLine}>
                Add Item
              </Button>
            </div>

            <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 'var(--radius)' }}>
              <table className="table" style={{ width: '100%', fontSize: 'var(--text-xs)' }}>
                <thead>
                  <tr>
                    <th style={{ width: '38%' }}>Select Item</th>
                    <th style={{ width: '14%', textAlign: 'right' }}>Available</th>
                    <th style={{ width: '14%' }}>MLN Lot</th>
                    <th style={{ width: '16%', textAlign: 'right' }}>Issue Qty</th>
                    <th>Line Remarks</th>
                    <th style={{ width: '40px' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => {
                    const isInt = isIntegerUom(l.itemUnit);
                    const problem = issueAttempted ? qtyCheck.problems.get(l.uid) : undefined;
                    return (
                      <tr key={l.uid}>
                        <td style={{ minWidth: 220 }}>
                          <div className="row" style={{ gap: 4 }}>
                            <div className="grow" style={{ minWidth: 0 }}>
                              <ItemSelect
                                value={l.itemId}
                                selectedCode={l.itemCode}
                                selectedDescription={l.itemDescription}
                                onChange={(_id, it) => handleLineItemSelect(l.uid, it)}
                              />
                            </div>
                            {l.itemId != null && (
                              <Button variant="ghost" size="sm" title="Item history" icon={<History size={13} />}
                                      onClick={() => setHistoryItemId(l.itemId)} />
                            )}
                          </div>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {l.itemId != null ? (
                            <Badge tone={l.availableStock > 0 ? 'success' : 'danger'}>
                              {qty(l.availableStock)} {toShortUom(l.uomCode)}
                            </Badge>
                          ) : '—'}
                        </td>
                        <td>
                          {l.itemId != null ? (
                            l.mlnAllocations && l.mlnAllocations.length > 0 ? (
                              <Button
                                size="xs"
                                variant="secondary"
                                icon={<Layers size={12} />}
                                onClick={() => setActiveMlnLineUid(l.uid)}
                                title="Custom MLN allocation configured"
                              >
                                Manual ({l.mlnAllocations.length})
                              </Button>
                            ) : (
                              <Button
                                size="xs"
                                variant="ghost"
                                icon={<Layers size={12} />}
                                onClick={() => setActiveMlnLineUid(l.uid)}
                                title="Default: Oldest lots issued first (FIFO). Click to customize."
                              >
                                FIFO (Auto)
                              </Button>
                            )
                          ) : '—'}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <QtyInput
                            integerOnly={isInt}
                            className="input-sm"
                            style={{
                              width: '100%', height: 30, textAlign: 'right', fontSize: '12px',
                              borderColor: compareQty(l.issueQty, l.availableStock) > 0 ? 'var(--danger-500)' : undefined,
                            }}
                            value={l.issueQty}
                            invalid={Boolean(problem)}
                            title={problem}
                            aria-label={`Issue quantity for ${l.itemCode || 'this row'}`}
                            onChange={(e) => handleLineQtyChange(l.uid, e.target.value)}
                          />
                          {problem && (
                            <div role="alert" className="field-error" style={{ fontSize: '10px', textAlign: 'left', marginTop: 2 }}>{problem}</div>
                          )}
                        </td>
                        <td>
                          <input
                            className="input"
                            style={{ width: '100%', height: 30, fontSize: '11px' }}
                            placeholder="Optional remarks"
                            value={l.remarks}
                            onChange={(e) => {
                              const val = e.target.value;
                              patchLine(l.uid, (x) => ({ ...x, remarks: val }));
                            }}
                          />
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <button
                            onClick={() => handleRemoveLine(l.uid)}
                            disabled={lines.length <= 1}
                            style={{ color: 'var(--danger-500)', opacity: lines.length <= 1 ? 0.3 : 1 }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {activeMlnLine?.itemId != null && (
              <MlnAllocationModal
                open
                onClose={() => setActiveMlnLineUid(null)}
                itemId={activeMlnLine.itemId}
                itemCode={activeMlnLine.itemCode}
                itemDescription={activeMlnLine.itemDescription}
                uomCode={activeMlnLine.uomCode}
                targetIssueQty={activeMlnLine.issueQty || 0}
                initialAllocations={activeMlnLine.mlnAllocations}
                onConfirm={(allocs) => {
                  // Onto the row the dialog was opened for, and only while it still has that item.
                  const { uid, itemId } = activeMlnLine;
                  patchLine(uid, (l) => (l.itemId === itemId ? { ...l, mlnAllocations: allocs } : l));
                }}
              />
            )}
          </div>

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, display: 'block', marginBottom: 4 }}>
              General Remarks
            </label>
            <input
              className="input"
              style={{ width: '100%', height: 32 }}
              placeholder="Additional internal notes"
              value={formRemarks}
              onChange={(e) => setFormRemarks(e.target.value)}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
            <Button variant="ghost" onClick={() => setNewModalOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={handleSubmitNewIssue}
              disabled={createIssue.isPending}
            >
              {createIssue.isPending ? 'Posting Issue…' : 'Issue Material & Deduct Stock'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* ── Modal: View Issue Slip ─────────────────────────────────────────── */}
      <Modal
        open={viewDetailId != null}
        onClose={() => setViewDetailId(null)}
        title={`Store Direct Issue Slip — ${detailData?.issue_no ?? 'Loading…'}`}
        size="lg"
      >
        {detailLoading ? (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>Loading slip details…</div>
        ) : detailData ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10, background: 'var(--bg-inset)', padding: 12, borderRadius: 'var(--radius)' }}>
              <div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>Issue Slip No</div>
                <div style={{ fontWeight: 700, fontFamily: 'var(--font-mono)' }}>{detailData.issue_no}</div>
              </div>
              <div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>Date & Time</div>
                <div>{formatDate(detailData.issue_date)} {detailData.issue_time}</div>
              </div>
              <div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>Recipient</div>
                <div style={{ fontWeight: 600 }}>{detailData.recipient_name} ({detailData.recipient_employee_code || '—'})</div>
              </div>
              <div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>Department / Cost Centre</div>
                <div>{detailData.department_name || '—'} / {detailData.cost_centre_name || '—'}</div>
              </div>
              {detailData.destination_location && (
                <div>
                  <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>Destination Location</div>
                  <div style={{ fontWeight: 600 }}>{detailData.destination_location}</div>
                </div>
              )}
            </div>

            {detailData.purpose && (
              <div style={{ fontSize: 'var(--text-xs)' }}>
                <strong>Purpose:</strong> {detailData.purpose}
              </div>
            )}

            <table className="table" style={{ width: '100%', fontSize: 'var(--text-xs)' }}>
              <thead>
                <tr>
                  <th style={{ width: '40px', textAlign: 'center' }}>#</th>
                  <th>Item Code</th>
                  <th>Description</th>
                  <th style={{ textAlign: 'center', width: '70px' }}>UOM</th>
                  <th style={{ textAlign: 'right', width: '100px' }}>Issued Qty</th>
                  <th>Line Remarks</th>
                </tr>
              </thead>
              <tbody>
                {detailData.lines.map((l) => (
                  <tr key={l.id}>
                    <td style={{ textAlign: 'center' }}>{l.line_no}</td>
                    <td style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{l.item_code}</td>
                    <td>{l.item_description}</td>
                    <td style={{ textAlign: 'center' }}>{toShortUom(l.uom_code)}</td>
                    <td style={{ textAlign: 'right', fontWeight: 700 }} className="num">{qty(l.issue_qty)}</td>
                    <td style={{ color: 'var(--text-muted)' }}>{l.remarks || '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr style={{ background: 'var(--bg-inset)', fontWeight: 700 }}>
                  <td colSpan={4} style={{ textAlign: 'right' }}>Total Quantity Issued:</td>
                  <td style={{ textAlign: 'right' }} className="num">{qty(detailData.total_qty)}</td>
                  <td></td>
                </tr>
              </tfoot>
            </table>

            {detailData.status === 'CANCELLED' && (
              <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 'var(--radius-sm)', background: 'var(--danger-50)', color: 'var(--danger-700)', fontSize: 'var(--text-xs)' }}>
                <strong>Cancelled</strong>{detailData.cancelled_at ? ` on ${formatDate(detailData.cancelled_at)}` : ''} — stock returned. Reason: {detailData.cancel_reason || '—'}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
              {can('direct_issue.create') && detailData.status !== 'CANCELLED' && (
                <Button variant="danger" onClick={() => { setCancelReason(''); setCancelOpen(true); }}>
                  Cancel issue
                </Button>
              )}
              <Button
                variant="secondary"
                icon={<Printer size={14} />}
                onClick={() => void openSlip(detailData)}
              >
                Print Slip
              </Button>
              <Button variant="ghost" onClick={() => setViewDetailId(null)}>
                Close
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      {cancelOpen && detailData && (
        <Modal
          title={`Cancel ${detailData.issue_no}?`}
          subtitle="Every line goes back into stock. The issue stays in the register, marked Cancelled."
          open={cancelOpen}
          onClose={() => setCancelOpen(false)}
        >
          <Field label="Reason for cancellation (optional)">
            <Textarea rows={3} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="Optional — reason for cancelling this issue" />
          </Field>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
            <Button variant="ghost" onClick={() => setCancelOpen(false)}>Keep the issue</Button>
            <Button
              variant="danger"
              loading={cancelIssue.isPending}
              onClick={() => cancelIssue.submit({ id: detailData.id, reason: cancelReason.trim() })}
            >
              Cancel issue
            </Button>
          </div>
        </Modal>
      )}

      {/* ── Modal: Issue slip preview ──────────────────────────────────────── */}
      <Modal
        open={slip !== null}
        onClose={closeSlip}
        title={`Direct issue slip preview — ${slip?.issueNo ?? ''}${slip?.cancelled ? ' (cancelled)' : ''}`}
        subtitle="The slip exactly as it prints"
        size="xl"
        footer={
          <>
            <Button variant="ghost" onClick={closeSlip}>Close</Button>
            <Button variant="primary" icon={<Printer size={14} />} onClick={printSlip} disabled={!slipHtml}>Print</Button>
          </>
        }
      >
        {slipLoading ? (
          <LoadingBlock height={500} label="Loading the slip…" />
        ) : (
          <iframe
            ref={slipFrameRef}
            title={`Direct issue slip ${slip?.issueNo ?? ''}`}
            // No allow-scripts: the slip carries what users typed and never runs
            // anything (it was unescaped once, E2E S4-24b). Same origin so Print can
            // reach it; modals so it may open the print dialog.
            sandbox="allow-same-origin allow-modals"
            srcDoc={slipHtml ?? ''}
            style={{ width: '100%', height: '72vh', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', background: '#fff' }}
          />
        )}
      </Modal>

      <ItemHistoryModal itemId={historyItemId} context="direct_issue" onClose={() => setHistoryItemId(null)} />
    </div>
  );
}
